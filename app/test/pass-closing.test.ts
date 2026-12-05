// The closing note when a Buying Pass ends (docs/dealers.md, "The closing note"): one to exactly the
// dealers in conversation, once, for every reason a pass ends, through the outbox's claim's one
// exception for a closed thread of a pass just ended, never to a dealer or an address that said no,
// and not after PASS_CLOSING_NOTE_HOURS; and, across every email code writes to a dealer, nothing of
// the buyer's but the ZIP code. Nothing reaches the network: the dealer channel is the stand-in.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEALER_EMAIL_HELD } from "../src/actions/outbox.js";
import { allowClosingNote, allowDealerEmail, allowDealerFollowUp } from "../src/agent/policy.js";
import { closingNotesSettled } from "../src/billing/pass-send.js";
import type { Database } from "../src/db/client.js";
import { dealerSuppressions, dealerThreads } from "../src/db/schema/pass.js";
import { listings } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import type { FakeDealerEmail } from "../src/dealers/fake.js";
import { closingNoteKey, IN_CONVERSATION } from "../src/dealers/outgoing.js";
import { closingNote } from "../src/dealers/outreach-wording.js";
import { listApp } from "./dealer-list-fixtures.js";
import { freshDatabase, type Harness, setCard } from "./helpers.js";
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

describe("the closing note", () => {
  const MANY = { PASS_DEALERS_MAX: "20", PASS_WAVE_SIZE: "20" };

  /** A buyer whose plan's dealers were all emailed, each thread then given one of these replies. */
  async function conversations(replies: readonly (string | null)[]) {
    const { h, fake } = app(MANY);
    const buyer = await passBuyer(h);
    const plan = await storePlan(h, buyer, await members(h, buyer, replies.length, 20));
    await send(h);
    const threads = [];
    for (const [index, row] of plan.rows.entries()) {
      const thread = await threadOf(h, row.id);
      await setReply(h, thread.id, replies[index] ?? null);
      threads.push({ ...thread, reply: replies[index] ?? null });
    }
    return { h, fake, buyer, plan, threads };
  }

  async function sweep(h: Harness) {
    h.clock.advanceMinutes(3);
    await h.ambaron.outbox.sweepApproved();
  }

  const closingActions = async (h: Harness, buyer: PlanBuyer) =>
    (await emailActions(h.ambaron.db, buyer.scope.customerId)).filter(
      (one) => (one.payload as { codeKind?: string }).codeKind === "closing",
    );

  it("goes once to exactly the dealers in conversation, through the claim, at any hour", async () => {
    const replies = [...IN_CONVERSATION, null, "no_reply", "opt_out", "car_gone"];
    const { h, fake, buyer, threads } = await conversations(replies);
    // At night in Miami: the closing note is not held to send hours.
    clockTo(h, MIAMI.friday19);
    await endPassNow(h.ambaron.db, buyer, "purchased");
    expect(await closingNotesSettled(h.ambaron.db, buyer.scope.customerId)).toBe(false);
    const before = fake.sent.length;
    await sweep(h);
    const sent = fake.sent.slice(before);
    const talking = threads.filter((one) => IN_CONVERSATION.includes(one.reply as never));
    expect(sent.map((one) => one.email.to).sort()).toEqual(
      talking.map((one) => one.theirAddress).sort(),
    );
    for (const one of sent) {
      const thread = talking.find((candidate) => candidate.theirAddress === one.email.to);
      const first = (await outgoingOf(h.ambaron.db, thread?.id ?? ""))[0];
      const [car] = await systemRun(h.ambaron.db, (tx) =>
        tx
          .select()
          .from(listings)
          .where(eq(listings.id, thread?.listingId ?? "")),
      );
      const note = closingNote({
        car: "2023 Honda CR-V EX-L",
        stockNumber: car?.stockNumber ?? null,
        vin: car?.vin ?? "",
        firstSubject: first?.subject ?? "",
      });
      // The note with its stop link, which every email of code's carries.
      expect(one.email).toMatchObject({
        subject: note.subject,
        text: asSent(h.ambaron, thread?.dealerId ?? "", note.text),
        unsubscribeUrl: stopLinkOf(h.ambaron, thread?.dealerId ?? ""),
      });
      expect(one.email.subject).toBe(`Re: ${first?.subject}`);
    }
    expect(await closingNotesSettled(h.ambaron.db, buyer.scope.customerId)).toBe(true);
    // Once: the pass ends once, and a second sweep sends nothing more.
    expect(await endPassNow(h.ambaron.db, buyer)).toBe(false);
    await sweep(h);
    expect(fake.sent.length - before).toBe(talking.length);
    expect(await closingActions(h, buyer)).toHaveLength(talking.length);
  });

  it("is recorded for every reason a pass ends", async () => {
    for (const reason of ["expired", "purchased", "cancelled", "refunded", "disputed"] as const) {
      const { h, fake, buyer } = await conversations(["partial_price"]);
      await endPassNow(h.ambaron.db, buyer, reason);
      const before = fake.sent.length;
      await sweep(h);
      expect(fake.sent.length - before, reason).toBe(1);
    }
  });

  it("never goes to a dealer or an address that said no, before the end or after it", async () => {
    const before = await conversations(["full_quote"]);
    await systemRun(before.h.ambaron.db, (tx) =>
      tx.insert(dealerSuppressions).values({
        scope: "address",
        address: before.threads[0]?.theirAddress ?? "",
        reason: "manual",
      }),
    );
    await endPassNow(before.h.ambaron.db, before.buyer);
    expect(await closingActions(before.h, before.buyer)).toHaveLength(0);

    const after = await conversations(["full_quote"]);
    await endPassNow(after.h.ambaron.db, after.buyer);
    await systemRun(after.h.ambaron.db, (tx) =>
      tx.insert(dealerSuppressions).values({
        scope: "dealer",
        dealerId: after.threads[0]?.dealerId ?? "",
        reason: "manual",
      }),
    );
    const sentBefore = after.fake.sent.length;
    await sweep(after.h);
    expect(after.fake.sent.length).toBe(sentBefore);
    const [held] = await closingActions(after.h, after.buyer);
    expect(held).toMatchObject({ status: "failed", error: DEALER_EMAIL_HELD.suppressed });
  });

  it("is not sent once PASS_CLOSING_NOTE_HOURS have passed since the end", async () => {
    const { h, fake, buyer } = await conversations(["visit_required"]);
    await endPassNow(h.ambaron.db, buyer);
    await systemRun(h.ambaron.db, (tx) =>
      tx.execute(
        sql`update passes set ended_at = now() - interval '25 hours' where id = ${buyer.passId}`,
      ),
    );
    const before = fake.sent.length;
    await sweep(h);
    expect(fake.sent.length).toBe(before);
    const [held] = await closingActions(h, buyer);
    expect(held).toMatchObject({ status: "failed", error: DEALER_EMAIL_HELD.closingNote });
  });

  it("is never recorded for a thread a no or a bounce closed before the end", async () => {
    const { h, buyer, threads } = await conversations(["full_quote", "partial_price"]);
    for (const [index, reason] of (["opt_out", "bounce"] as const).entries()) {
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .update(dealerThreads)
          .set({ status: "closed", closedAt: sql`now()`, closeReason: reason })
          .where(eq(dealerThreads.id, threads[index]?.id ?? "")),
      );
    }
    await endPassNow(h.ambaron.db, buyer);
    expect(await closingActions(h, buyer)).toHaveLength(0);
  });

  it("is the one email the claim lets into a closed thread: a reply or a follow-up is held", async () => {
    const { h, fake, buyer, threads } = await conversations(["full_quote"]);
    await endPassNow(h.ambaron.db, buyer);
    const thread = threads[0];
    const scope = customerScope(h.ambaron.db, buyer.scope.customerId);
    const six = {
      channelOn: true,
      ownThread: true,
      threadOpen: true,
      outreachAllowed: true,
      notSuppressed: true,
      underDailyCap: true,
    };
    const recordWith = (kind: "reply" | "follow_up" | "closing", key: string) =>
      systemRun(h.ambaron.db, async (tx) => {
        const grant =
          kind === "reply"
            ? allowDealerEmail(six)
            : kind === "follow_up"
              ? allowDealerFollowUp({
                  ...six,
                  released: true,
                  firstEmailSent: true,
                  noReplyYet: true,
                  followUpsLeft: true,
                  gapPassed: true,
                  inSendHours: true,
                  notLocked: true,
                })
              : allowClosingNote({
                  channelOn: true,
                  ownThread: true,
                  passEndedJustNow: true,
                  closedByThePassEnd: true,
                  inConversation: true,
                  notSuppressed: true,
                });
        if (!grant) {
          throw new Error("the grant should be made");
        }
        const { action } = await h.ambaron.outbox.record(tx, {
          customerId: buyer.scope.customerId,
          kind: "email.send",
          idempotencyKey: key,
          payload: {
            threadId: thread?.id,
            subject: "Re: a test",
            text: "Hello,\n\nA test.",
            ...(kind === "reply" ? {} : { codeKind: kind }),
          },
          status: "approved",
          grant,
        });
        return action.id;
      });
    const before = fake.sent.length;
    for (const kind of ["reply", "follow_up"] as const) {
      const id = await recordWith(kind, `${kind}-${thread?.id}`);
      expect(await h.ambaron.outbox.dispatch(scope, id), kind).toMatchObject({
        status: "failed",
        error: DEALER_EMAIL_HELD.closed,
      });
    }
    expect(fake.sent.length).toBe(before);
  });

  it("holds a closing note that is not the recorder's own: another key, or a thread not in conversation", async () => {
    const { h, fake, buyer, threads } = await conversations(["full_quote", null]);
    await endPassNow(h.ambaron.db, buyer);
    const scope = customerScope(h.ambaron.db, buyer.scope.customerId);
    const grant = allowClosingNote({
      channelOn: true,
      ownThread: true,
      passEndedJustNow: true,
      closedByThePassEnd: true,
      inConversation: true,
      notSuppressed: true,
    });
    if (!grant) {
      throw new Error("the grant should be made");
    }
    const recordClosing = (threadId: string, key: string) =>
      systemRun(h.ambaron.db, async (tx) => {
        const { action } = await h.ambaron.outbox.record(tx, {
          customerId: buyer.scope.customerId,
          kind: "email.send",
          idempotencyKey: key,
          payload: { threadId, subject: "Re: a test", text: "Hello.", codeKind: "closing" },
          status: "approved",
          grant,
        });
        return action.id;
      });
    const before = fake.sent.length;
    // A second note to the dealer in conversation, under a key that is not closingNoteKey's.
    const talking = threads[0]?.id ?? "";
    const otherKey = await recordClosing(talking, `another-closing-${talking}`);
    // A note under the thread's own key, to a dealer who never answered (not in conversation).
    const silent = threads[1]?.id ?? "";
    const notTalking = await recordClosing(silent, closingNoteKey(silent));
    for (const id of [otherKey, notTalking]) {
      expect(await h.ambaron.outbox.dispatch(scope, id)).toMatchObject({
        status: "failed",
        error: DEALER_EMAIL_HELD.closingNote,
      });
    }
    expect(fake.sent.length).toBe(before);
  });

  it("holds a closing note whose thread something other than the pass's end closed", async () => {
    const { h, fake, buyer, threads } = await conversations(["full_quote"]);
    await endPassNow(h.ambaron.db, buyer);
    // The thread's own close reason, written after the end: a bounce of its address.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ closeReason: "bounce" })
        .where(eq(dealerThreads.id, threads[0]?.id ?? "")),
    );
    const before = fake.sent.length;
    await sweep(h);
    expect(fake.sent.length).toBe(before);
    const [held] = await closingActions(h, buyer);
    expect(held).toMatchObject({ status: "failed", error: DEALER_EMAIL_HELD.closingNote });
  });
});

describe("what a dealer is told of the buyer", () => {
  it("is the ZIP code and nothing else of theirs, and no other dealer's name, in every email", async () => {
    const { h, fake } = app();
    const buyer = await passBuyer(h, "33139");
    const card = {
      name: "Dana Whitfield",
      phone: "+13055550147",
      email: "dana.whitfield@mail.example",
      address: "1450 Brickell Bay Drive, Apt 2204",
      budget: "31500",
    };
    await setCard(buyer.scope, card);
    const planned = await members(h, buyer, 3);
    const plan = await storePlan(h, buyer, planned, { zip: "33139" });
    const before = fake.sent.length;
    await send(h);
    // One follow-up for the first dealer; the second answers; the third is left.
    clockTo(h, MIAMI.monday10);
    const second = await threadOf(h, plan.rows[1]?.id ?? "");
    await setReply(h, second.id, "partial_price");
    await addInbound(database, buyer.scope, second.id, second.ourAddress, {
      from: second.theirAddress,
      theirAddress: second.theirAddress,
    });
    clockTo(h, MIAMI.tuesday10);
    await send(h);
    await endPassNow(h.ambaron.db, buyer, "purchased");
    h.clock.advanceMinutes(3);
    await h.ambaron.outbox.sweepApproved();
    const sent = fake.sent.slice(before);
    // Three first emails, follow-ups to the two that had not answered, one closing note.
    expect(sent.length).toBe(6);
    const names = planned.map((one) => one.dealer.name);
    for (const one of sent) {
      const words = `${one.email.subject}\n${one.email.text}`;
      for (const value of [
        card.name,
        "Dana",
        "Whitfield",
        card.phone,
        "305-555-0147",
        "5550147",
        card.email,
        "Brickell",
        "1450",
        card.budget,
        "31,500",
      ]) {
        expect(words, value).not.toContain(value);
      }
      for (const name of names) {
        expect(words).not.toContain(name);
      }
    }
    for (const one of sent.filter((email) => !email.email.text.includes("no longer looking"))) {
      expect(one.email.text).toContain("ZIP 33139");
    }
  });
});
