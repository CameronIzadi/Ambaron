// The Buying Pass's sending step (docs/dealers.md, "Sending the first emails" and "Following up and
// no reply"): the first emails of a plan the buyer approved, in its order and in dealers' send
// hours, copied byte for byte from the approved action; the second wave only when
// secondWaveMayOpen says so, with its one piece of news; one follow-up on schedule, stopped by the
// dealership's own answer; and "no reply" after the last gap. Nothing reaches the network: the
// dealer channel is the stand-in.

import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEALER_EMAIL_HELD } from "../src/actions/outbox.js";
import { endLivePass } from "../src/billing/pass-store.js";
import { DefiniteFailure } from "../src/channels/types.js";
import type { Database } from "../src/db/client.js";
import { lockCustomer } from "../src/db/queries.js";
import {
  dealerEmails,
  dealerNews,
  dealerSuppressions,
  dealerThreads,
} from "../src/db/schema/pass.js";
import { actions, listings, messages } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { settleThreadReply } from "../src/dealers/dealer-runs.js";
import { recordDealerNo } from "../src/dealers/directory.js";
import type { FakeDealerEmail } from "../src/dealers/fake.js";
import { followUpEmail } from "../src/dealers/outreach-wording.js";
import { DEALER_STOP_MARKER } from "../src/dealers/reply-wording.js";
import { listApp, listedDealer } from "./dealer-list-fixtures.js";
import { freshDatabase, type Harness } from "./helpers.js";
import {
  clockTo,
  emailActions,
  endEarlierPasses,
  endPassNow,
  MIAMI,
  members,
  outgoingOf,
  type PlanBuyer,
  passBuyer,
  planCar,
  planNow,
  planRows,
  setReply,
  storePlan,
  threadOf,
} from "./pass-plan-fixtures.js";
import { addInbound } from "./quote-fixtures.js";
import { asSent, stopLinkOf } from "./stop-link-helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await endEarlierPasses(database);
});

function app(settings: Record<string, string> = {}): { h: Harness; fake: FakeDealerEmail } {
  return listApp(database, settings);
}

const send = (h: Harness) => h.ambaron.passSending.sendDealerEmails();

describe("the first emails", () => {
  it("sends nothing before the plan is released", async () => {
    const { h, fake } = app();
    const buyer = await passBuyer(h);
    const plan = await storePlan(h, buyer, await members(h, buyer, 2), { released: false });
    const done = await send(h);
    expect(done.first).toBe(0);
    expect(fake.sent).toHaveLength(0);
    expect(await emailActions(h.ambaron.db, buyer.scope.customerId)).toEqual([]);
    expect((await planRows(h.ambaron.db, plan.planId)).map((row) => row.state)).toEqual([
      "planned",
      "planned",
    ]);
  });

  it("sends wave one in the plan's order, as the approved bytes, and leaves wave two planned", async () => {
    const { h, fake } = app();
    const buyer = await passBuyer(h);
    const planned = await members(h, buyer, 7);
    const plan = await storePlan(h, buyer, planned);
    const before = fake.sent.length;
    const done = await send(h);
    expect(done.first).toBe(5);
    const sent = fake.sent.slice(before);
    // In the plan's order, each to its own dealer's address.
    expect(sent.map((one) => one.email.to)).toEqual(
      plan.rows.slice(0, 5).map((row) => {
        const dealer = planned.find((one) => one.dealer.id === row.dealerId)?.dealer;
        return dealer?.publishedAddress;
      }),
    );
    for (const [index, one] of sent.entries()) {
      const entry = plan.payload.dealers[index];
      expect(one.email.subject).toBe(entry?.subject);
      // The approved bytes, with the stop link of the email's own dealer in the marker's place.
      expect(one.email.text).toBe(asSent(h.ambaron, entry?.dealerId ?? "", entry?.text ?? ""));
      expect(one.email.unsubscribeUrl).toBe(stopLinkOf(h.ambaron, entry?.dealerId ?? ""));
    }
    const rows = await planRows(h.ambaron.db, plan.planId);
    expect(rows.map((row) => row.state)).toEqual([
      "asked",
      "asked",
      "asked",
      "asked",
      "asked",
      "planned",
      "planned",
    ]);
    // The second wave's dealers have no thread: nothing was opened for them.
    expect(rows.slice(5).every((row) => row.threadId === null)).toBe(true);
    // Each first email is code's, of its row, in its row's own thread.
    const recorded = await emailActions(h.ambaron.db, buyer.scope.customerId);
    expect(recorded).toHaveLength(5);
    for (const row of rows.slice(0, 5)) {
      const action = recorded.find((one) => one.id === row.firstEmailActionId);
      expect(action?.status).toBe("sent");
      expect(action?.payload).toMatchObject({
        codeKind: "first",
        planDealerId: row.id,
        threadId: row.threadId,
      });
    }
  });

  it("writes the first email as Cameron approved it, with and without a stock number", async () => {
    const { h, fake } = app();
    const buyer = await passBuyer(h, "33139");
    const withStock = await listedDealer(h);
    const without = await listedDealer(h);
    const planned = [
      {
        dealer: withStock,
        listingId: await planCar(h, buyer, withStock, {
          stockNumber: "H12345",
          vin: "1HGRS4H79PA012345",
        }),
        wave: 1 as const,
      },
      {
        dealer: without,
        listingId: await planCar(h, buyer, without, {
          stockNumber: null,
          vin: "1HGRS4H79PA012346",
        }),
        wave: 1 as const,
      },
    ];
    await storePlan(h, buyer, planned, { zip: "33139" });
    const before = fake.sent.length;
    await send(h);
    const [first, second] = fake.sent.slice(before).map((one) => one.email);
    expect(first?.subject).toBe("Out-the-door price request: 2023 Honda CR-V EX-L, stock H12345");
    expect(first?.text).toBe(
      [
        "Hello,",
        "",
        "I'm Ambaron, an AI assistant writing for a buyer who is interested in the 2023 Honda CR-V EX-L you have listed (stock H12345, VIN 1HGRS4H79PA012345).",
        "",
        "Could you send an itemized out-the-door price for this car in writing, for registration in ZIP 33139? Please list the selling price, each dealer fee and add-on, tax, and the state title and registration fees, with the total.",
        "",
        "The buyer is ready to buy and is comparing written quotes from a few dealers. I work by email only, so please reply to this address. If the car has sold, a one-line reply saying so would help.",
        "",
        `To stop all email from Ambaron to your dealership, reply "stop" or open this link: ${stopLinkOf(h.ambaron, withStock.id)}`,
        "",
        "Thank you,\nAmbaron, the AI advocate for car buyers",
      ].join("\n"),
    );
    expect(second?.subject).toBe(
      "Out-the-door price request: 2023 Honda CR-V EX-L, VIN 1HGRS4H79PA012346",
    );
    expect(second?.text).toContain(
      "interested in the 2023 Honda CR-V EX-L you have listed (VIN 1HGRS4H79PA012346).",
    );
  });

  it("records a row only inside send hours: at 19:00 it waits in the plan, at 08:00 it goes", async () => {
    const { h, fake } = app();
    const buyer = await passBuyer(h);
    const plan = await storePlan(h, buyer, await members(h, buyer, 1), { released: false });
    clockTo(h, MIAMI.friday19);
    await systemRun(h.ambaron.db, (tx) =>
      tx.execute(sql`update actions set status = 'sent' where id = ${plan.actionId}`),
    );
    await systemRun(h.ambaron.db, (tx) =>
      tx.execute(
        sql`update pass_plans set state = 'released', released_at = now() where id = ${plan.planId}`,
      ),
    );
    const before = fake.sent.length;
    expect((await send(h)).first).toBe(0);
    expect(await emailActions(h.ambaron.db, buyer.scope.customerId)).toEqual([]);
    clockTo(h, MIAMI.saturday08);
    expect((await send(h)).first).toBe(1);
    expect(fake.sent.length - before).toBe(1);
  });

  it("never lets a waiting row meet the six hours: a weekend outside send hours fails nothing", async () => {
    const { h, fake } = app();
    clockTo(h, MIAMI.saturday19);
    const buyer = await passBuyer(h);
    await storePlan(h, buyer, await members(h, buyer, 2));
    const before = fake.sent.length;
    for (const moment of [MIAMI.saturday19, MIAMI.sunday07, MIAMI.sunday12, MIAMI.sunday23]) {
      clockTo(h, moment);
      await h.ambaron.housekeeping();
      expect(await emailActions(h.ambaron.db, buyer.scope.customerId)).toEqual([]);
    }
    clockTo(h, MIAMI.monday08);
    await h.ambaron.housekeeping();
    const recorded = await emailActions(h.ambaron.db, buyer.scope.customerId);
    expect(recorded.map((one) => one.status)).toEqual(["sent", "sent"]);
    expect(fake.sent.length - before).toBe(2);
  });

  it("settles a row whose car is gone, sold or not stored, and each refusal, once, as not asked", async () => {
    const { h } = app();
    const buyer = await passBuyer(h);
    const planned = await members(h, buyer, 4);
    const unreachable = await listedDealer(h, { address: null });
    planned.push({
      dealer: unreachable,
      listingId: await planCar(h, buyer, unreachable),
      wave: 1,
    });
    // Wave size 5: every one of the five is of the first wave.
    const plan = await storePlan(h, buyer, planned);
    const [sold, deleted, suppressed] = planned;
    await systemRun(h.ambaron.db, async (tx) => {
      await tx
        .update(listings)
        .set({ inventoryStatus: "sold" })
        .where(eq(listings.id, sold?.listingId ?? ""));
      await tx.delete(listings).where(eq(listings.id, deleted?.listingId ?? ""));
      await tx
        .insert(dealerSuppressions)
        .values({ scope: "dealer", dealerId: suppressed?.dealer.id ?? "", reason: "manual" });
    });
    const first = await send(h);
    expect(first).toMatchObject({ first: 1, notAsked: 4 });
    const rows = await planRows(h.ambaron.db, plan.planId);
    expect(rows.map((row) => [row.state, row.reason])).toEqual([
      ["not_asked", "car_gone"],
      ["not_asked", "car_not_stored"],
      ["not_asked", "suppressed"],
      ["asked", null],
      ["not_asked", "not_reachable"],
    ]);
    // Nothing loops: a second pass decides nothing and records nothing.
    const again = await send(h);
    expect(again).toMatchObject({ first: 0, notAsked: 0 });
    expect(await emailActions(h.ambaron.db, buyer.scope.customerId)).toHaveLength(1);
  });

  it("sends each first email once, whatever the number of passes", async () => {
    const { h, fake } = app();
    const buyer = await passBuyer(h);
    const plan = await storePlan(h, buyer, await members(h, buyer, 3));
    const before = fake.sent.length;
    await send(h);
    await send(h);
    await h.ambaron.housekeeping();
    expect(fake.sent.length - before).toBe(3);
    const recorded = await emailActions(h.ambaron.db, buyer.scope.customerId);
    expect(recorded).toHaveLength(3);
    expect(new Set(recorded.map((one) => one.key)).size).toBe(3);
    expect((await planRows(h.ambaron.db, plan.planId)).every((row) => row.state === "asked")).toBe(
      true,
    );
  });

  it("sends nothing for a pass that ended: its plan is void and its dealers not asked", async () => {
    const { h, fake } = app();
    const buyer = await passBuyer(h);
    const plan = await storePlan(h, buyer, await members(h, buyer, 2));
    expect(await endPassNow(h.ambaron.db, buyer, "cancelled")).toBe(true);
    const before = fake.sent.length;
    await send(h);
    expect(fake.sent.length).toBe(before);
    expect((await planNow(h.ambaron.db, plan.planId))?.state).toBe("void");
    expect(
      (await planRows(h.ambaron.db, plan.planId)).map((row) => [row.state, row.reason]),
    ).toEqual([
      ["not_asked", "pass_ended"],
      ["not_asked", "pass_ended"],
    ]);
  });

  it("cancels a plan still waiting for the tap when the pass ends, so no link can release it", async () => {
    const { h } = app();
    const buyer = await passBuyer(h);
    const plan = await storePlan(h, buyer, await members(h, buyer, 1), { released: false });
    await endPassNow(h.ambaron.db, buyer, "expired");
    expect((await planNow(h.ambaron.db, plan.planId))?.state).toBe("void");
    const [action] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(actions).where(eq(actions.id, plan.actionId)),
    );
    expect(action?.status).toBe("cancelled");
  });
});

describe("the second wave", () => {
  it("opens only when secondWaveMayOpen says so, to the plan's own dealers, with one piece of news", async () => {
    const { h, fake } = app();
    const buyer = await passBuyer(h);
    const plan = await storePlan(h, buyer, await members(h, buyer, 7));
    await send(h);
    const waveTwo = plan.rows.slice(5);
    // Two business days after the first wave went out: not yet.
    clockTo(h, MIAMI.tuesday10);
    await send(h);
    let rows = await planRows(h.ambaron.db, plan.planId);
    expect(rows.slice(5).map((row) => row.state)).toEqual(["planned", "planned"]);
    // Three business days, and no full written quote: the second wave goes.
    clockTo(h, MIAMI.wednesday10);
    const before = fake.sent.length;
    const texts = h.messaging.bodies().length;
    await send(h);
    rows = await planRows(h.ambaron.db, plan.planId);
    expect(rows.slice(5).map((row) => row.state)).toEqual(["asked", "asked"]);
    const sent = fake.sent.slice(before).filter((one) => one.email.subject.startsWith("Out-the"));
    expect(sent.map((one) => one.email.subject)).toEqual(
      waveTwo.map(
        (row) => plan.payload.dealers.find((one) => one.planDealerId === row.id)?.subject,
      ),
    );
    const news = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(dealerNews)
        .where(
          and(
            eq(dealerNews.customerId, buyer.scope.customerId),
            eq(dealerNews.kind, "second_wave"),
          ),
        ),
    );
    expect(news).toHaveLength(1);
    expect(h.messaging.bodies().slice(texts)).toContain(
      "Fewer than 2 of the first 5 dealers have sent a full written price, so I'm now emailing the other 2, as you approved.",
    );
  });

  it("texts the buyer the second wave's news only once one of its emails went out, and once", async () => {
    const secondWaveNews = (h: Harness, buyer: PlanBuyer) =>
      systemRun(h.ambaron.db, (tx) =>
        tx
          .select()
          .from(dealerNews)
          .where(
            and(
              eq(dealerNews.customerId, buyer.scope.customerId),
              eq(dealerNews.kind, "second_wave"),
            ),
          ),
      );
    const NEWS =
      "Fewer than 2 of the first 5 dealers have sent a full written price, so I'm now emailing the other 2, as you approved.";
    // Every email of the second wave refused by the mail provider: no news.
    {
      const { h, fake } = app();
      const buyer = await passBuyer(h);
      const plan = await storePlan(h, buyer, await members(h, buyer, 7));
      await send(h);
      clockTo(h, MIAMI.wednesday10);
      fake.mode = "refuse";
      const texts = h.messaging.bodies().length;
      await send(h);
      const rows = await planRows(h.ambaron.db, plan.planId);
      expect(rows.slice(5).map((row) => row.state)).toEqual(["asked", "asked"]);
      expect(await secondWaveNews(h, buyer)).toEqual([]);
      expect(h.messaging.bodies().slice(texts)).not.toContain(NEWS);
    }
    // The first refused and the second sent: the news once, after the one that went.
    {
      const { h, fake } = app();
      const buyer = await passBuyer(h);
      await storePlan(h, buyer, await members(h, buyer, 7));
      await send(h);
      clockTo(h, MIAMI.wednesday10);
      const realSend = fake.send.bind(fake);
      let refused = 0;
      fake.send = async (email, key) => {
        if (refused === 0 && email.subject.startsWith("Out-the-door")) {
          refused += 1;
          throw new DefiniteFailure("refused", { failureCode: "provider_refused" });
        }
        return realSend(email, key);
      };
      const texts = h.messaging.bodies().length;
      await send(h);
      await send(h);
      expect(refused).toBe(1);
      expect(await secondWaveNews(h, buyer)).toHaveLength(1);
      expect(
        h.messaging
          .bodies()
          .slice(texts)
          .filter((body) => body === NEWS),
      ).toHaveLength(1);
    }
  });

  it("stays closed while enough of the first wave sent a full written quote", async () => {
    const { h } = app();
    const buyer = await passBuyer(h);
    const plan = await storePlan(h, buyer, await members(h, buyer, 6));
    await send(h);
    for (const row of plan.rows.slice(0, 2)) {
      await setReply(h, (await threadOf(h, row.id)).id, "full_quote");
    }
    clockTo(h, MIAMI.thursday10);
    await send(h);
    const rows = await planRows(h.ambaron.db, plan.planId);
    expect(rows[5]?.state).toBe("planned");
    expect(rows[5]?.threadId).toBeNull();
  });
});

describe("following up", () => {
  /** A buyer whose one dealer was sent its first email on Friday at 10:00. */
  async function oneAsked(settings: Record<string, string> = {}) {
    const { h, fake } = app(settings);
    const buyer = await passBuyer(h);
    const plan = await storePlan(h, buyer, await members(h, buyer, 1));
    await send(h);
    const thread = await threadOf(h, plan.rows[0]?.id ?? "");
    return { h, fake, buyer, plan, thread };
  }

  const followUps = async (h: Harness, buyer: PlanBuyer) =>
    (await emailActions(h.ambaron.db, buyer.scope.customerId)).filter(
      (one) => (one.payload as { codeKind?: string }).codeKind === "follow_up",
    );

  it("follows up once, after two business days, inside send hours, in code's words", async () => {
    const { h, fake, buyer, thread } = await oneAsked();
    clockTo(h, MIAMI.monday10);
    await send(h);
    clockTo(h, MIAMI.tuesday0959);
    await send(h);
    expect(await followUps(h, buyer)).toHaveLength(0);
    clockTo(h, MIAMI.tuesday10);
    const before = fake.sent.length;
    await send(h);
    const sent = fake.sent.slice(before);
    expect(sent).toHaveLength(1);
    const [car] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(listings)
        .where(eq(listings.id, thread.listingId ?? "")),
    );
    const first = (await outgoingOf(h.ambaron.db, thread.id))[0];
    const words = followUpEmail({
      car: "2023 Honda CR-V EX-L",
      stockNumber: car?.stockNumber ?? null,
      vin: car?.vin ?? "",
      zip: "33139",
      firstSubject: first?.subject ?? "",
    });
    expect(sent[0]?.email.subject).toBe(`Re: ${first?.subject}`);
    expect(sent[0]?.email.subject).toBe(words.subject);
    expect(sent[0]?.email.text).toBe(asSent(h.ambaron, thread.dealerId ?? "", words.text));
    // The stored email keeps the marker, and no link.
    expect(first?.text).toContain(DEALER_STOP_MARKER);
    expect(first?.text).not.toContain("/dealer-stop/");
    expect(sent[0]?.email.inReplyTo).toBe(first?.messageId);
    // One only, by default.
    clockTo(h, MIAMI.friday10);
    await send(h);
    expect(await followUps(h, buyer)).toHaveLength(1);
  });

  it("waits outside send hours, and goes at the next opening", async () => {
    const { h, buyer } = await oneAsked();
    clockTo(h, MIAMI.tuesday1830);
    await send(h);
    expect(await followUps(h, buyer)).toHaveLength(0);
    clockTo(h, MIAMI.wednesday08);
    await send(h);
    expect(await followUps(h, buyer)).toHaveLength(1);
  });

  it("sends none with DEALER_FOLLOW_UPS_MAX at 0", async () => {
    const { h, buyer } = await oneAsked({ DEALER_FOLLOW_UPS_MAX: "0" });
    clockTo(h, MIAMI.friday10);
    await send(h);
    expect(await followUps(h, buyer)).toHaveLength(0);
  });

  it("sends none once the dealership itself sent a full written quote, though no run answered it", async () => {
    const { h, buyer, thread } = await oneAsked();
    // The dealership's own authenticated sender, with a full quote; no run has classed it, and
    // none sent the dealer a reply.
    await addInbound(database, buyer.scope, thread.id, thread.ourAddress, {
      from: thread.theirAddress,
      theirAddress: thread.theirAddress,
    });
    clockTo(h, MIAMI.wednesday10);
    await send(h);
    expect(await followUps(h, buyer)).toHaveLength(0);
    // Nor once a run classed it a full quote.
    await setReply(h, thread.id, "full_quote");
    clockTo(h, MIAMI.friday10);
    await send(h);
    expect(await followUps(h, buyer)).toHaveLength(0);
  });

  it("is held at the claim when the dealership wrote in after it was recorded, or a run classed a reply", async () => {
    for (const answer of ["email", "reply"] as const) {
      const { h, fake, buyer, thread } = await oneAsked();
      clockTo(h, MIAMI.tuesday10);
      // The follow-up is recorded, and its dispatch does not happen now (a crash, say).
      const skipped = vi
        .spyOn(h.ambaron.outbox, "dispatch")
        .mockResolvedValueOnce({ status: "skipped" });
      await send(h);
      skipped.mockRestore();
      const [recorded] = await followUps(h, buyer);
      expect(recorded?.status, answer).toBe("approved");
      if (answer === "email") {
        // The dealership's own authenticated email, stored before the claim.
        await addInbound(database, buyer.scope, thread.id, thread.ourAddress, {
          from: thread.theirAddress,
          theirAddress: thread.theirAddress,
        });
      } else {
        await setReply(h, thread.id, "partial_price");
      }
      const before = fake.sent.length;
      h.clock.advanceMinutes(3);
      await h.ambaron.outbox.sweepApproved();
      expect(fake.sent.length, answer).toBe(before);
      const [held] = await followUps(h, buyer);
      expect(held, answer).toMatchObject({
        status: "failed",
        error: DEALER_EMAIL_HELD.answered,
        failureCode: null,
      });
    }
  });

  it("is not stopped by a stranger's email, nor by one the provider did not authenticate", async () => {
    const { h, buyer, thread } = await oneAsked();
    await addInbound(database, buyer.scope, thread.id, thread.ourAddress, {
      from: "someone@elsewhere.example",
      theirAddress: thread.theirAddress,
    });
    await addInbound(database, buyer.scope, thread.id, thread.ourAddress, {
      from: thread.theirAddress,
      theirAddress: thread.theirAddress,
      verdicts: { spam: "pass", virus: "pass", spf: "fail", dkim: "fail", dmarc: "fail" },
    });
    clockTo(h, MIAMI.tuesday10);
    await send(h);
    expect(await followUps(h, buyer)).toHaveLength(1);
  });

  it("is stopped by a bounce, a complaint, a no and the pass's end", async () => {
    for (const stop of ["bounce", "complaint", "opt_out", "end"] as const) {
      const { h, buyer, thread } = await oneAsked();
      if (stop === "end") {
        await endPassNow(h.ambaron.db, buyer);
      } else {
        await systemRun(h.ambaron.db, (tx) =>
          tx
            .update(dealerThreads)
            .set({ status: "closed", closedAt: sql`now()`, closeReason: stop })
            .where(eq(dealerThreads.id, thread.id)),
        );
      }
      clockTo(h, MIAMI.tuesday10);
      await send(h);
      expect(await followUps(h, buyer), stop).toHaveLength(0);
    }
  });
});

describe("no reply", () => {
  async function oneAsked(settings: Record<string, string> = {}, mode?: "unknown") {
    const { h, fake } = app(settings);
    const buyer = await passBuyer(h);
    const plan = await storePlan(h, buyer, await members(h, buyer, 1));
    if (mode) {
      fake.mode = mode;
    }
    await send(h);
    fake.mode = "ok";
    const thread = await threadOf(h, plan.rows[0]?.id ?? "");
    return { h, fake, buyer, plan, thread };
  }

  const replyOf = async (h: Harness, id: string) =>
    (
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(dealerThreads).where(eq(dealerThreads.id, id)),
      )
    )[0]?.reply;

  it("is set after the last gap, never while a follow-up is owed", async () => {
    const { h, thread } = await oneAsked();
    clockTo(h, MIAMI.tuesday10);
    await send(h);
    // The follow-up went just now: the dealer is given its own gap.
    expect(await replyOf(h, thread.id)).toBeNull();
    clockTo(h, MIAMI.wednesday10);
    await send(h);
    expect(await replyOf(h, thread.id)).toBeNull();
    clockTo(h, MIAMI.thursday10);
    await send(h);
    expect(await replyOf(h, thread.id)).toBe("no_reply");
  });

  it("follows the first email's gap when no follow-up is sent", async () => {
    const { h, thread } = await oneAsked({ DEALER_FOLLOW_UPS_MAX: "0" });
    clockTo(h, MIAMI.monday10);
    await send(h);
    expect(await replyOf(h, thread.id)).toBeNull();
    clockTo(h, MIAMI.tuesday10);
    await send(h);
    expect(await replyOf(h, thread.id)).toBe("no_reply");
  });

  it("gives a first email whose outcome is unknown one more gap, with no follow-up", async () => {
    const { h, buyer, thread } = await oneAsked({}, "unknown");
    const recorded = await emailActions(h.ambaron.db, buyer.scope.customerId);
    expect(recorded.map((one) => one.status)).toEqual(["unknown"]);
    clockTo(h, MIAMI.wednesday10);
    await send(h);
    expect(await replyOf(h, thread.id)).toBeNull();
    expect(await emailActions(h.ambaron.db, buyer.scope.customerId)).toHaveLength(1);
    clockTo(h, MIAMI.thursday10);
    await send(h);
    expect(await replyOf(h, thread.id)).toBe("no_reply");
  });

  it("is overtaken by a later classed reply, and by a no", async () => {
    const { h, buyer, thread } = await oneAsked({ DEALER_FOLLOW_UPS_MAX: "0" });
    clockTo(h, MIAMI.tuesday10);
    await send(h);
    expect(await replyOf(h, thread.id)).toBe("no_reply");
    const late = await addInbound(database, buyer.scope, thread.id, thread.ourAddress, {
      from: thread.theirAddress,
      theirAddress: thread.theirAddress,
      text: "We can do a good price, call us.",
    });
    await systemRun(h.ambaron.db, async (tx) => {
      await tx
        .update(dealerEmails)
        .set({ replyClass: "partial_price" })
        .where(eq(dealerEmails.id, late.emailId));
      await settleThreadReply(tx, buyer.scope.customerId, thread.id);
    });
    expect(await replyOf(h, thread.id)).toBe("partial_price");

    const other = await oneAsked({ DEALER_FOLLOW_UPS_MAX: "0" });
    clockTo(other.h, MIAMI.tuesday10);
    await send(other.h);
    expect(await replyOf(other.h, other.thread.id)).toBe("no_reply");
    const stop = await addInbound(
      database,
      other.buyer.scope,
      other.thread.id,
      other.thread.ourAddress,
      { from: other.thread.theirAddress, theirAddress: other.thread.theirAddress, text: "stop" },
    );
    await systemRun(other.h.ambaron.db, async (tx) => {
      await lockCustomer(tx, other.buyer.scope.customerId);
      await recordDealerNo(tx, {
        customerId: other.buyer.scope.customerId,
        eventId: stop.eventId,
        thread: other.thread,
        sender: other.thread.theirAddress,
      });
    });
    expect(await replyOf(other.h, other.thread.id)).toBe("opt_out");
  });
});

describe("what the buyer is texted", () => {
  it("is nothing for an email to a dealer: no text is written for a first email or a follow-up", async () => {
    const { h } = app();
    const buyer = await passBuyer(h);
    await storePlan(h, buyer, await members(h, buyer, 2));
    const texts = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.customerId, buyer.scope.customerId), eq(messages.direction, "out"))),
    );
    await send(h);
    const after = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.customerId, buyer.scope.customerId), eq(messages.direction, "out"))),
    );
    expect(after.length).toBe(texts.length);
  });
});

// The end of a pass is also reached by code that holds no plan: it must still close the threads.
describe("endLivePass", () => {
  it("still ends a pass with no plan", async () => {
    const { h } = app();
    const buyer = await passBuyer(h);
    const ended = await systemRun(h.ambaron.db, async (tx) => {
      await lockCustomer(tx, buyer.scope.customerId);
      return endLivePass(tx, {
        passId: buyer.passId,
        customerId: buyer.scope.customerId,
        reason: "expired",
      });
    });
    expect(ended).toBe(true);
  });
});
