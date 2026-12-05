// A dealer's no, enforced by code for every buyer (docs/dealers.md, "A dealer's no"): the opt-out
// read from the router's stored event, only from the dealership's authenticated sender; a
// complaint, a permanent and a temporary bounce matched against what code recorded of the send;
// a report held back, replayed, or about a send whose outcome was unknown. Replies and reports come
// through the webhook as SES and SNS would deliver them, signed by the stand-in. Nothing reaches
// the network.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEALER_EMAIL_HELD } from "../src/actions/outbox.js";
import type { Database } from "../src/db/client.js";
import {
  dealerEmails,
  dealerOptins,
  dealerPendingReports,
  dealerSuppressionSources,
  dealerSuppressions,
  dealers,
} from "../src/db/schema/pass.js";
import { actions, events } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  addDealerNo,
  applyDeliveryReport,
  applyOptOutReply,
  applyPendingReports,
  logReply,
  reachCounts,
} from "../src/dealers/directory.js";
import { negotiationEmailText } from "../src/dealers/negotiation-wording.js";
import {
  firstLineOf,
  holdsOptOutPhrase,
  isOptOutReply,
  OPT_OUT_LINES,
  OPT_OUT_PHRASES,
} from "../src/dealers/no.js";
import { recordDealerEmail } from "../src/dealers/outgoing.js";
import { closingNote, firstEmail, followUpEmail } from "../src/dealers/outreach-wording.js";
import { reachOfDealer } from "../src/dealers/reach.js";
import {
  DEALER_REPLY_KINDS,
  DEALER_STOP_MARKER,
  dealerReplyText,
  FUTURE_REQUESTS_PARAGRAPH,
  REPLY_OPT_OUT,
  REPLY_OPT_OUT_NO_LINK,
} from "../src/dealers/reply-wording.js";
import {
  listApp,
  listedDealer,
  newBuyer,
  replyFromDealer,
  sendInThread,
  threadNow,
  threadWith,
  unique,
} from "./dealer-list-fixtures.js";
import { freshDatabase } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const YES = { mayContact: async () => true };

async function suppressionsOf(target: { address?: string; dealerId?: string }) {
  return systemRun(database.db, (tx) =>
    tx
      .select()
      .from(dealerSuppressions)
      .where(
        target.address
          ? eq(dealerSuppressions.address, target.address)
          : eq(dealerSuppressions.dealerId, target.dealerId ?? ""),
      ),
  );
}

async function dealerNow(id: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(dealers).where(eq(dealers.id, id)),
  );
  return row;
}

/** A stored outgoing email's row, by the action that sent it. */
async function sentEmail(actionId: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(dealerEmails).where(eq(dealerEmails.actionId, actionId)),
  );
  return row;
}

describe("the reply's own first line", () => {
  it("is the first line with words, trimmed, lower-cased and without trailing punctuation", () => {
    expect(firstLineOf("\n\n  STOP.  \nOn Monday Ambaron wrote:\n> Hello")).toBe("stop");
    expect(firstLineOf("Remove   Me!!\n")).toBe("remove me");
    expect(firstLineOf("> stop\nquoted only")).toBeUndefined();
    expect(firstLineOf("   \n\t\n")).toBeUndefined();
  });

  it("is a no only when it is one of the fixed lines, whole", () => {
    for (const line of OPT_OUT_LINES) {
      expect(isOptOutReply(`${line.toUpperCase()}.`), line).toBe(true);
    }
    for (const text of [
      "please stop by the showroom",
      "Stop by any time this week",
      "Don't stop: the price is $27,412",
      "Thanks!\nstop",
      "> STOP",
      "stopp",
      // A top-posted reply above a quoted original that asked to stop: the reply's own words count.
      "Here is the price: $27,412\n\nOn Monday Ambaron wrote:\n> stop",
      // A signature above a stop is the first line, and it is not a stop.
      "Pat Example | Sunfield Honda\nstop",
    ]) {
      expect(isOptOutReply(text), text).toBe(false);
    }
  });
});

describe("both readers of a no", () => {
  it("take an ordinary sentence with stop or unsubscribe in it for no no", () => {
    for (const text of [
      "The buyer has to stop by the location.",
      "Stop in anytime this week.",
      "We can't stop the sale for one customer.",
      "To unsubscribe from these emails, click here.",
    ]) {
      expect(isOptOutReply(text), text).toBe(false);
      expect(holdsOptOutPhrase(text), text).toBe(false);
    }
  });

  it("still take a first line that is a no, and a phrase that is one", () => {
    for (const text of ["Stop", "STOP.", "unsubscribe", "Stop\n\nOn Monday Ambaron wrote:"]) {
      expect(isOptOutReply(text), text).toBe(true);
    }
    expect(holdsOptOutPhrase("Thanks. Please take us off your list.")).toBe(true);
    // The bare word is not a phrase: a whole first line "unsubscribe" is still a no.
    expect(OPT_OUT_PHRASES).not.toContain("unsubscribe");
    expect(OPT_OUT_PHRASES).toEqual(expect.arrayContaining(["unsubscribe me", "unsubscribe us"]));
  });

  it("find no no in any email code can send, with its stop link written in", () => {
    const facts = { car: "2023 Honda CR-V EX-L", vin: "1HGRS4H79PA012345", zip: "33139" };
    const first = { ...facts, stockNumber: "H12345" };
    const link =
      "https://ambaron.test/dealer-stop/0f8e6c2a-1b3d-4e5f-8a9b-0c1d2e3f4a5b.9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c";
    const texts = [
      firstEmail(first).text,
      firstEmail({ ...first, stockNumber: null }).text,
      followUpEmail({ ...first, firstSubject: "Out-the-door price request" }).text,
      closingNote({ ...first, firstSubject: "Out-the-door price request" }).text,
      ...DEALER_REPLY_KINDS.flatMap((kind) => [
        dealerReplyText(kind, facts),
        dealerReplyText(kind, facts, true),
      ]),
      FUTURE_REQUESTS_PARAGRAPH,
      REPLY_OPT_OUT,
      REPLY_OPT_OUT_NO_LINK,
      // The buyer's moves in a negotiation, every kind and shape.
      negotiationEmailText({ kind: "beat_best_quote", car: facts.car, otherTotalCents: 3_100_000 }),
      negotiationEmailText({
        kind: "remove_add_ons",
        car: facts.car,
        addOns: [{ label: "Protection package", cents: 49_500 }],
      }),
      negotiationEmailText({
        kind: "remove_add_ons",
        car: facts.car,
        addOns: [
          { label: "Protection package", cents: 49_500 },
          { label: "Nitrogen tires", cents: 19_900 },
        ],
      }),
      negotiationEmailText({
        kind: "lower_dealer_fee",
        car: facts.car,
        fees: [{ label: "Dealer fee", cents: 99_900 }],
      }),
      negotiationEmailText({
        kind: "lower_dealer_fee",
        car: facts.car,
        fees: [
          { label: "Dealer fee", cents: 99_900 },
          { label: "Electronic filing", cents: 19_900 },
        ],
      }),
      negotiationEmailText({ kind: "best_price", car: facts.car }),
      negotiationEmailText({
        kind: "answer",
        car: facts.car,
        payment: "cash",
        tradeIn: "no",
        programs: ["military", "owns_same_make"],
      }),
    ].map((text) => text.replaceAll(DEALER_STOP_MARKER, link));
    for (const text of texts) {
      expect(text).not.toContain(DEALER_STOP_MARKER);
      expect(holdsOptOutPhrase(text), text).toBe(false);
      // Quoted back with no marks, every line of it could be a reply's first line.
      for (const line of text.split("\n")) {
        expect(isOptOutReply(line), line).toBe(false);
      }
    }
  });
});

describe("a reply whose first line is a no", () => {
  async function setUp(options: { freeMail?: boolean } = {}) {
    const { h, fake } = listApp(database, {}, YES);
    const domain = options.freeMail ? "gmail.com" : `${unique("store")}.example`;
    const dealer = await listedDealer(h, { address: null });
    const theirs = options.freeMail ? `${unique("storesales")}@gmail.com` : `sales@${domain}`;
    const first = await newBuyer(h);
    const second = await newBuyer(h);
    const a = await threadWith(h, first.scope, dealer, theirs);
    const b = await threadWith(h, second.scope, dealer, theirs);
    return { h, fake, dealer, domain, theirs, first, second, a, b };
  }

  it("from the thread's own address with DMARC passed, suppresses for every buyer and closes every buyer's thread", async () => {
    const s = await setUp();
    await logReply(database.db, {
      dealerId: s.dealer.id,
      address: s.theirs,
      from: s.theirs,
      name: "Pat",
      role: "BDC",
      at: new Date(),
      words: "yes",
    });
    const response = await replyFromDealer(
      s.h,
      s.fake,
      s.a,
      "STOP.\n\nOn Monday Ambaron wrote:\n> Hello",
      `Pat <${s.theirs}>`,
    );
    expect(response.status).toBe(200);
    expect((await suppressionsOf({ address: s.theirs })).map((row) => row.reason)).toEqual([
      "opt_out",
    ]);
    expect((await suppressionsOf({ dealerId: s.dealer.id })).map((row) => row.reason)).toEqual([
      "opt_out",
    ]);
    expect(await threadNow(s.h, s.a.id)).toMatchObject({
      status: "closed",
      closeReason: "opt_out",
      reply: "opt_out",
    });
    expect(await threadNow(s.h, s.b.id)).toMatchObject({
      status: "closed",
      closeReason: "opt_out",
    });
    const [optin] = await systemRun(database.db, (tx) =>
      tx.select().from(dealerOptins).where(eq(dealerOptins.dealerId, s.dealer.id)),
    );
    expect(optin).toMatchObject({ status: "withdrawn", withdrawnReason: "opt_out" });
    // The no is the second buyer's too.
    const fresh = await dealerNow(s.dealer.id);
    expect(fresh && (await s.second.scope.run((tx) => reachOfDealer(tx, fresh)))).toEqual({
      kind: "suppressed",
    });
    // What it was read from is kept with the buyer's email, where no run may read it.
    const [source] = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(dealerSuppressionSources)
        .innerJoin(
          dealerSuppressions,
          eq(dealerSuppressions.id, dealerSuppressionSources.suppressionId),
        )
        .where(eq(dealerSuppressions.dealerId, s.dealer.id)),
    );
    expect(source?.dealer_suppression_sources.customerId).toBe(s.first.scope.customerId);
  });

  it('overtakes the "no reply" code marked on a thread whose dealer had not answered', async () => {
    const s = await setUp();
    await systemRun(database.db, (tx) =>
      tx.execute(sql`update dealer_threads set reply = 'no_reply' where id = ${s.a.id}`),
    );
    const response = await replyFromDealer(s.h, s.fake, s.a, "stop", `Pat <${s.theirs}>`);
    expect(response.status).toBe(200);
    expect(await threadNow(s.h, s.a.id)).toMatchObject({
      status: "closed",
      closeReason: "opt_out",
      reply: "opt_out",
    });
  });

  it("from a colleague on the dealership's domain suppresses the colleague's address, the thread's, and the dealer", async () => {
    const s = await setUp();
    const colleague = `pat@${s.domain}`;
    await replyFromDealer(s.h, s.fake, s.a, "Remove me", colleague);
    expect(await suppressionsOf({ address: colleague })).toHaveLength(1);
    expect(await suppressionsOf({ address: s.theirs })).toHaveLength(1);
    expect(await suppressionsOf({ dealerId: s.dealer.id })).toHaveLength(1);
  });

  it("from a stranger, or a colleague's address not authenticated, closes that one thread and suppresses nothing", async () => {
    for (const [what, local, dmarc] of [
      ["a stranger", undefined, undefined],
      ["a colleague, DMARC failed", "pat", "FAIL"],
      ["a colleague, DMARC gray and not aligned", "pat", "GRAY"],
    ] as const) {
      const s = await setUp();
      const address = local ? `${local}@${s.domain}` : "someone@stranger.example";
      await replyFromDealer(s.h, s.fake, s.a, "STOP", address, dmarc ? { dmarc } : {});
      expect(await suppressionsOf({ address }), what).toEqual([]);
      expect(await suppressionsOf({ address: s.theirs }), what).toEqual([]);
      expect(await suppressionsOf({ dealerId: s.dealer.id }), what).toEqual([]);
      expect(await threadNow(s.h, s.a.id), what).toMatchObject({
        status: "closed",
        closeReason: "stop_unverified",
      });
      // The other buyer's thread with the same dealer stays open.
      expect(await threadNow(s.h, s.b.id), what).toMatchObject({ status: "open" });
    }
    const counted = await reachCounts(database.db);
    expect(counted.unverifiedStops).toBeGreaterThanOrEqual(3);
  });

  it("from the thread's own address, not authenticated, suppresses that address for every buyer and not the dealer", async () => {
    for (const [what, dmarc] of [
      ["DMARC failed", "FAIL"],
      ["DMARC gray, the envelope sender another domain's", "GRAY"],
    ] as const) {
      const s = await setUp();
      await replyFromDealer(s.h, s.fake, s.a, "STOP", `Pat <${s.theirs}>`, { dmarc });
      expect(
        (await suppressionsOf({ address: s.theirs })).map((row) => row.reason),
        what,
      ).toEqual(["opt_out"]);
      expect(await suppressionsOf({ dealerId: s.dealer.id }), what).toEqual([]);
      // Every buyer's thread to that address closes, as a bounced address's do.
      for (const thread of [s.a, s.b]) {
        expect(await threadNow(s.h, thread.id), what).toMatchObject({
          status: "closed",
          closeReason: "stop_unverified",
        });
      }
      // What it was read from is kept with the buyer's email.
      const [source] = await systemRun(database.db, (tx) =>
        tx
          .select()
          .from(dealerSuppressionSources)
          .innerJoin(
            dealerSuppressions,
            eq(dealerSuppressions.id, dealerSuppressionSources.suppressionId),
          )
          .where(eq(dealerSuppressions.address, s.theirs)),
      );
      expect(source?.dealer_suppression_sources.customerId, what).toBe(s.first.scope.customerId);
      // The second buyer can no longer be routed to that address.
      const fresh = await dealerNow(s.dealer.id);
      const reach = fresh && (await s.second.scope.run((tx) => reachOfDealer(tx, fresh)));
      expect(JSON.stringify(reach), what).not.toContain(s.theirs);
    }
  });

  it("from the thread's own address, with DMARC gray and an aligned envelope sender, is the dealer's no", async () => {
    const s = await setUp();
    await replyFromDealer(s.h, s.fake, s.a, "STOP", `Pat <${s.theirs}>`, {
      dmarc: "GRAY",
      source: `bounce@mail.${s.domain}`,
    });
    expect(await suppressionsOf({ dealerId: s.dealer.id })).toHaveLength(1);
    expect(await threadNow(s.h, s.b.id)).toMatchObject({
      status: "closed",
      closeReason: "opt_out",
    });
  });

  it("from a colleague, with DMARC gray and every DKIM signature the dealer's own, is the dealer's no", async () => {
    const s = await setUp();
    await replyFromDealer(s.h, s.fake, s.a, "Remove me", `pat@${s.domain}`, {
      dmarc: "GRAY",
      dkim: [s.domain],
    });
    expect(await suppressionsOf({ dealerId: s.dealer.id })).toHaveLength(1);
    const vendor = await setUp();
    await replyFromDealer(vendor.h, vendor.fake, vendor.a, "Remove me", `pat@${vendor.domain}`, {
      dmarc: "GRAY",
      dkim: [vendor.domain, "dealer-crm.example"],
    });
    expect(await suppressionsOf({ dealerId: vendor.dealer.id })).toEqual([]);
  });

  it("on a dealer's free mail address, is a no for every buyer only from that exact address", async () => {
    const other = await setUp({ freeMail: true });
    const stranger = `${unique("someone")}@gmail.com`;
    await replyFromDealer(other.h, other.fake, other.a, "STOP", stranger);
    expect(await suppressionsOf({ address: stranger })).toEqual([]);
    expect(await suppressionsOf({ dealerId: other.dealer.id })).toEqual([]);
    expect(await threadNow(other.h, other.a.id)).toMatchObject({ closeReason: "stop_unverified" });
    expect(await threadNow(other.h, other.b.id)).toMatchObject({ status: "open" });
    const own = await setUp({ freeMail: true });
    await replyFromDealer(own.h, own.fake, own.a, "STOP", own.theirs);
    expect(await suppressionsOf({ dealerId: own.dealer.id })).toHaveLength(1);
    expect(await threadNow(own.h, own.b.id)).toMatchObject({ closeReason: "opt_out" });
  });

  it("is still a no when it arrives for a thread already closed", async () => {
    const s = await setUp();
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`update dealer_threads set status = 'closed', closed_at = now() where id = ${s.a.id}`,
      ),
    );
    await replyFromDealer(s.h, s.fake, s.a, "unsubscribe", s.theirs);
    expect(await suppressionsOf({ dealerId: s.dealer.id })).toHaveLength(1);
    expect(await threadNow(s.h, s.b.id)).toMatchObject({
      status: "closed",
      closeReason: "opt_out",
    });
  });

  it("changes nothing when the first line is an ordinary sentence, a quoted HTML stop, or a signature above a stop", async () => {
    for (const [text, html] of [
      ["Please stop by the showroom on Saturday.\nPat", undefined],
      [
        "",
        "<div>Thanks, here it is.</div><div class=gmail_quote><div>On Monday Ambaron wrote:</div><blockquote>stop</blockquote></div>",
      ],
      ["", "<blockquote><p>STOP</p></blockquote><p>Hi again</p>"],
      ["Pat Example\nSunfield Honda\nstop", undefined],
    ] as const) {
      const s = await setUp();
      await replyFromDealer(s.h, s.fake, s.a, text, s.theirs, html ? { html } : {});
      expect(await suppressionsOf({ address: s.theirs }), text || html).toEqual([]);
      expect(await threadNow(s.h, s.a.id), text || html).toMatchObject({
        status: "open",
        reply: null,
      });
    }
  });

  it("is read from the router's stored event and not from the email's row, and is safe to read again", async () => {
    const s = await setUp();
    await replyFromDealer(s.h, s.fake, s.a, "Thanks, the price is attached.", s.theirs);
    const [email] = await systemRun(database.db, (tx) =>
      tx.select().from(dealerEmails).where(eq(dealerEmails.threadId, s.a.id)),
    );
    // Were the stored email's words "stop", nothing would change: only the event decides.
    await systemRun(database.db, (tx) =>
      tx.execute(sql`update dealer_emails set text = 'stop' where id = ${email?.id ?? ""}`),
    );
    expect(
      await applyOptOutReply(database.db, {
        customerId: s.first.scope.customerId,
        eventId: email?.eventId ?? "",
      }),
    ).toBe("none");
    // And an event that does say stop, read twice, adds one no.
    await systemRun(database.db, (tx) =>
      tx
        .update(events)
        .set({ payload: sql`jsonb_set(${events.payload}, '{text}', '"stop"')` })
        .where(eq(events.id, email?.eventId ?? "")),
    );
    for (let read = 0; read < 2; read += 1) {
      expect(
        await applyOptOutReply(database.db, {
          customerId: s.first.scope.customerId,
          eventId: email?.eventId ?? "",
        }),
      ).toBe("suppressed");
    }
    expect(await suppressionsOf({ address: s.theirs })).toHaveLength(1);
  });

  it("holds an email approved before the no, unsent, at the claim", async () => {
    const s = await setUp();
    const recorded = await s.second.scope.run((tx) =>
      recordDealerEmail(
        tx,
        { outbox: s.h.ambaron.outbox, channelOn: true, outreach: YES },
        {
          customerId: s.second.scope.customerId,
          idempotencyKey: unique("key-").padEnd(40, "0").slice(0, 40),
          threadId: s.b.id,
          subject: "Out-the-door price request",
          text: "Hello",
        },
      ),
    );
    if (recorded.status !== "recorded") {
      throw new Error("the email should be recorded");
    }
    await replyFromDealer(s.h, s.fake, s.a, "STOP", s.theirs);
    const before = s.fake.sent.length;
    expect(await s.h.ambaron.outbox.dispatch(s.second.scope, recorded.action.id)).toMatchObject({
      status: "failed",
    });
    const [row] = await s.second.scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.id, recorded.action.id)),
    );
    expect([DEALER_EMAIL_HELD.closed, DEALER_EMAIL_HELD.suppressed]).toContain(row?.error);
    expect(s.fake.sent.length).toBe(before);
  });

  it("adds a suppression and nothing else when a dealer's run records a no in its own words", async () => {
    const { h } = listApp(database);
    const dealer = await listedDealer(h);
    await addDealerNo(database.db, {
      dealerId: dealer.id,
      address: "  Sales@Own-Words.example ",
      reason: "opt_out",
      source: { note: "asked in its own words" },
    });
    expect(await suppressionsOf({ dealerId: dealer.id })).toHaveLength(1);
    expect(await suppressionsOf({ address: "sales@own-words.example" })).toHaveLength(1);
    await addDealerNo(database.db, { dealerId: dealer.id, reason: "manual", source: {} });
    expect((await suppressionsOf({ dealerId: dealer.id })).map((row) => row.reason)).toEqual([
      "opt_out",
    ]);
  });
});

describe("a complaint or a bounce", () => {
  async function sentThread() {
    const { h, fake } = listApp(database, {}, YES);
    const address = `${unique("sales")}@reported.example`;
    const dealer = await listedDealer(h, { address });
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, address);
    const sent = await sendInThread(h, buyer.scope, thread.id);
    expect(sent.status).toBe("sent");
    const ref = fake.sent.at(-1)?.result.providerRef ?? "";
    return { h, fake, dealer, buyer, thread, address, ref, actionId: sent.actionId ?? "" };
  }

  function post(h: ReturnType<typeof listApp>["h"], body: string) {
    return h.ambaron.http.request("/webhooks/dealer-email", {
      method: "POST",
      body,
      headers: { "content-type": "text/plain; charset=UTF-8" },
    });
  }

  it("suppresses the recorded address and its dealer for a complaint, and closes the thread with the reason", async () => {
    const s = await sentThread();
    const response = await post(
      s.h,
      s.fake.report(s.ref, "Complaint", {
        at: s.h.clock.now(),
        // A redacted complaint names everyone on the domain: only the recorded recipient is acted on.
        recipients: [s.address, "other@reported.example"],
      }),
    );
    expect(response.status).toBe(200);
    expect((await sentEmail(s.actionId))?.delivery).toBe("complained");
    expect((await suppressionsOf({ address: s.address })).map((row) => row.reason)).toEqual([
      "complaint",
    ]);
    expect(await suppressionsOf({ address: "other@reported.example" })).toEqual([]);
    expect((await suppressionsOf({ dealerId: s.dealer.id })).map((row) => row.reason)).toEqual([
      "complaint",
    ]);
    expect(await threadNow(s.h, s.thread.id)).toMatchObject({
      status: "closed",
      closeReason: "complaint",
    });
  });

  it("suppresses the address only for a permanent bounce, and a later complaint outranks it", async () => {
    const s = await sentThread();
    await post(s.h, s.fake.report(s.ref, "Bounce", { at: s.h.clock.now() }));
    expect((await sentEmail(s.actionId))?.delivery).toBe("bounced");
    expect((await suppressionsOf({ address: s.address })).map((row) => row.reason)).toEqual([
      "bounce",
    ]);
    expect(await suppressionsOf({ dealerId: s.dealer.id })).toEqual([]);
    expect((await dealerNow(s.dealer.id))?.publishedAddress).toBeNull();
    expect(await threadNow(s.h, s.thread.id)).toMatchObject({ closeReason: "bounce" });
    await post(s.h, s.fake.report(s.ref, "Complaint", { at: s.h.clock.now() }));
    expect((await sentEmail(s.actionId))?.delivery).toBe("complained");
    // A bounce after the complaint does not put it back.
    await applyDeliveryReport(database.db, s.fake.name, {
      providerRef: s.ref,
      kind: "bounce",
      permanent: true,
    });
    expect((await sentEmail(s.actionId))?.delivery).toBe("complained");
  });

  it("clears a permanent bounce's address from every dealer that published or agreed to it", async () => {
    const s = await sentThread();
    const other = await listedDealer(s.h, { address: s.address });
    await systemRun(database.db, (tx) =>
      tx.execute(sql`update dealers set agreed_address = ${s.address}, agreed_via = 'invite',
        agreed_at = now(), agreed_optin_id = gen_random_uuid() where id = ${other.id}`),
    );
    await post(s.h, s.fake.report(s.ref, "Bounce", { at: s.h.clock.now() }));
    expect((await dealerNow(s.dealer.id))?.publishedAddress).toBeNull();
    expect(await dealerNow(other.id)).toMatchObject({
      publishedAddress: null,
      agreedAddress: null,
    });
    expect(await suppressionsOf({ dealerId: other.id })).toEqual([]);
  });

  it("changes nothing for a temporary bounce", async () => {
    const s = await sentThread();
    await post(
      s.h,
      s.fake.report(s.ref, "Bounce", { bounceType: "Transient", at: s.h.clock.now() }),
    );
    expect((await sentEmail(s.actionId))?.delivery).toBeNull();
    expect(await suppressionsOf({ address: s.address })).toEqual([]);
    expect(await threadNow(s.h, s.thread.id)).toMatchObject({ status: "open" });
  });

  it("changes nothing the second time it is delivered", async () => {
    const s = await sentThread();
    expect(
      await applyDeliveryReport(database.db, s.fake.name, {
        providerRef: s.ref,
        kind: "complaint",
        permanent: false,
      }),
    ).toBe("applied");
    expect(
      await applyDeliveryReport(database.db, s.fake.name, {
        providerRef: s.ref,
        kind: "complaint",
        permanent: false,
      }),
    ).toBe("duplicate");
  });

  it("is never matched against a row a run could have written", async () => {
    const s = await sentThread();
    // A run stores an outgoing email of its own under a made-up provider reference.
    const [action] = await s.buyer.scope.run((tx) =>
      tx
        .insert(actions)
        .values({
          customerId: s.buyer.scope.customerId,
          kind: "email.send",
          idempotencyKey: unique("k").padEnd(40, "0").slice(0, 40),
          payload: { threadId: s.thread.id, subject: "x", text: "x" },
          status: "approved",
          policyReason: "for a test",
        })
        .returning({ id: actions.id }),
    );
    await s.buyer.scope.run((tx) =>
      tx.insert(dealerEmails).values({
        customerId: s.buyer.scope.customerId,
        threadId: s.thread.id,
        direction: "out",
        fromAddress: s.thread.ourAddress,
        toAddress: "victim@unrelated.example",
        subject: "x",
        text: "x",
        providerRef: `${s.fake.name}:stand-in-forged`,
        actionId: action?.id ?? "",
      }),
    );
    expect(
      await applyDeliveryReport(database.db, s.fake.name, {
        providerRef: "stand-in-forged",
        kind: "complaint",
        permanent: false,
      }),
    ).toBe("held");
    expect(await suppressionsOf({ address: "victim@unrelated.example" })).toEqual([]);
  });

  it("is held when it comes before its email's receipt, and applied when the receipt is settled", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const address = `${unique("sales")}@early.example`;
    const dealer = await listedDealer(h, { address });
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, address);
    const ref = `stand-in-${unique("early")}`;
    expect(
      await applyDeliveryReport(database.db, fake.name, {
        providerRef: ref,
        kind: "complaint",
        permanent: false,
      }),
    ).toBe("held");
    fake.nextRefs.push(ref);
    const sent = await sendInThread(h, buyer.scope, thread.id);
    expect(sent.status).toBe("sent");
    expect((await sentEmail(sent.actionId ?? ""))?.delivery).toBe("complained");
    expect(await suppressionsOf({ address })).toHaveLength(1);
    expect(await threadNow(h, thread.id)).toMatchObject({ closeReason: "complaint" });
  });

  it("is matched by its address only for a send whose outcome was unknown, only after it could settle, and never stops the dealer", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const address = `${unique("sales")}@unknown.example`;
    const dealer = await listedDealer(h, { address });
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, address);
    fake.mode = "unknown";
    const sent = await sendInThread(h, buyer.scope, thread.id);
    expect(sent.status).toBe("unknown");
    fake.mode = "ok";
    const ref = `stand-in-${unique("never-learned")}`;
    expect(
      await applyDeliveryReport(database.db, fake.name, {
        providerRef: ref,
        kind: "complaint",
        permanent: false,
        recipients: [address],
      }),
    ).toBe("held");
    // Not yet: the send could still settle.
    await applyPendingReports(database.db);
    expect(await suppressionsOf({ address })).toEqual([]);
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerPendingReports)
        .set({
          receivedAt: sql`now() - interval '16 minutes'`,
          nextTryAt: sql`now()`,
          claimedAt: null,
        })
        .where(eq(dealerPendingReports.providerRef, ref)),
    );
    // Through housekeeping's own entry.
    await h.ambaron.housekeeping();
    expect((await suppressionsOf({ address })).map((row) => row.reason)).toEqual(["complaint"]);
    expect(await suppressionsOf({ dealerId: dealer.id })).toEqual([]);
    expect(await threadNow(h, thread.id)).toMatchObject({ closeReason: "complaint" });
  });

  it("matches nothing, and is dropped once its time is up, when nothing it names is ours", async () => {
    const { fake } = listApp(database);
    const ref = `stand-in-${unique("stray")}`;
    expect(
      await applyDeliveryReport(database.db, fake.name, {
        providerRef: ref,
        kind: "bounce",
        permanent: true,
        recipients: ["nobody@stray.example"],
      }),
    ).toBe("held");
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerPendingReports)
        .set({
          receivedAt: sql`now() - interval '8 days'`,
          expiresAt: sql`now() - interval '1 day'`,
        })
        .where(eq(dealerPendingReports.providerRef, ref)),
    );
    await applyPendingReports(database.db);
    expect(
      await systemRun(database.db, (tx) =>
        tx.select().from(dealerPendingReports).where(eq(dealerPendingReports.providerRef, ref)),
      ),
    ).toEqual([]);
    expect(await suppressionsOf({ address: "nobody@stray.example" })).toEqual([]);
  });

  it("takes later reports in turn when a batch matches nothing, so none starves", async () => {
    const { fake } = listApp(database);
    for (let at = 0; at < 60; at += 1) {
      await applyDeliveryReport(database.db, fake.name, {
        providerRef: `stand-in-${unique("noise")}`,
        kind: "bounce",
        permanent: true,
      });
    }
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`update dealer_pending_reports set claimed_at = null, next_try_at = now() - interval '1 minute' where applied_at is null`,
      ),
    );
    await applyPendingReports(database.db);
    // Every one tried is put off, so the next pass takes the ones not yet tried.
    const due = await systemRun(database.db, (tx) =>
      tx.execute(
        sql`select count(*)::int as n from dealer_pending_reports where applied_at is null and next_try_at <= now()`,
      ),
    );
    const rows = (Array.isArray(due) ? due : (due as { rows: unknown[] }).rows) as { n: number }[];
    expect(rows[0]?.n ?? 0).toBeLessThan(60);
  });
});
