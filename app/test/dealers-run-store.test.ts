// What code decides about a dealer's run, as the owner (src/dealers/dealer-runs.ts and
// src/dealers/news.ts): whether a dealer's email starts a run, decided and reserved under the
// event's claim; an email's class, set once; a dealer's no, in one step; a no in plain words when
// no run starts; and the buyer's news, by kind and topic in code's words, never lost by being
// recorded, never sent to a buyer who said STOP, and held by pacing only on the provider's two
// statuses that hold everything. Every buyer, dealer and car is invented; nothing
// reaches a network or a model.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UNASKED_HELD } from "../src/actions/outbox.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { passOutreach } from "../src/billing/pass-outreach.js";
import type { Database } from "../src/db/client.js";
import { dealerEmails, dealerNews, dealers, dealerThreads } from "../src/db/schema/pass.js";
import {
  actions,
  conversations,
  customers,
  events,
  messages,
  type ProviderHealth,
} from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  DEALER_RUN_NOT_STARTED,
  DealerRuns,
  THREAD_REPLY_ORDER,
  threadReplyOf,
} from "../src/dealers/dealer-runs.js";
import {
  DealerNewsDesk,
  NEWS_HELD,
  NEWS_REFUSED,
  passThreadsForNote,
} from "../src/dealers/news.js";
import { NEWS_SENTENCES } from "../src/dealers/news-wording.js";
import { QuoteStore } from "../src/dealers/quote-store.js";
import { isSuppressed } from "../src/dealers/reach.js";
import { DEALER_STOP_MARKER, REPLY_OPT_OUT } from "../src/dealers/reply-wording.js";
import { pacingNow } from "../src/timers/pacing.js";
import { DEFAULT_TIMEZONE, timerSettingsFrom } from "../src/timers/settings.js";
import {
  anotherEmail,
  type DealerBuyer,
  dealerBuyer,
  finishEvent,
  givePass,
} from "./dealer-run-fixtures.js";
import { freshDatabase, harness, refusal, replyOnce } from "./helpers.js";
import { DEALER, NOW, PRINTED, PRINTED_TOTAL, unique } from "./quote-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const CAR = "2023 Honda CR-V EX-L";

function setUp(over: { runsPerDay?: number; newsPerDay?: number; outboxNewsPerDay?: number } = {}) {
  const h = harness(database, {
    script: replyOnce("Hello."),
    env: { PASS_NEWS_PER_DAY: String(over.outboxNewsPerDay ?? over.newsPerDay ?? 6) },
  });
  const desk = new DealerRuns({
    db: database.db,
    outreach: passOutreach(h.ambaron.config),
    runsPerDay: over.runsPerDay ?? 6,
  });
  const news = new DealerNewsDesk({
    db: database.db,
    clock: h.clock,
    outbox: h.ambaron.outbox,
    timerSettings: timerSettingsFrom(h.ambaron.config),
    newsPerDay: over.newsPerDay ?? 6,
    secondWaveMinQuotes: 2,
  });
  return { h, desk, news };
}

const quoteStore = () =>
  new QuoteStore({ db: database.db, clock: { now: () => NOW }, toleranceCents: 500 });

/** Records the contract's example quote from the email's own words; `off` makes it not add up. */
async function recordQuote(
  buyer: DealerBuyer,
  claim = buyer.claim,
  emailId = buyer.emailId,
  off = 0,
) {
  return quoteStore().record({
    customerId: buyer.customerId,
    claim,
    emailId,
    attachmentNumber: null,
    vinHint: null,
    statedTotalCents: PRINTED_TOTAL + off,
    lines: PRINTED,
  });
}

const emailOf = (buyer: DealerBuyer, emailId = buyer.emailId) =>
  systemRun(database.db, async (tx) => {
    const [row] = await tx.select().from(dealerEmails).where(eq(dealerEmails.id, emailId));
    return row;
  });
const threadOf = (buyer: DealerBuyer, threadId = buyer.threadId) =>
  systemRun(database.db, async (tx) => {
    const [row] = await tx.select().from(dealerThreads).where(eq(dealerThreads.id, threadId));
    return row;
  });
const newsOf = (buyer: DealerBuyer) =>
  systemRun(database.db, (tx) =>
    tx.select().from(dealerNews).where(eq(dealerNews.customerId, buyer.customerId)),
  );

describe("whether a dealer's email starts a run", () => {
  it("starts one for the dealership's own email in an open thread of the live pass, and reserves it once", async () => {
    const { h, desk } = setUp({ runsPerDay: 1 });
    const buyer = await dealerBuyer(h, database);
    const ask = () => desk.gate({ customerId: buyer.customerId, claim: buyer.claim, now: NOW });
    expect(await ask()).toEqual({ start: true, threadId: buyer.threadId, emailId: buyer.emailId });
    expect((await emailOf(buyer))?.runAt).toEqual(NOW);
    // The same email tried again keeps its reservation and uses no more of the day's one run.
    expect((await ask()).start).toBe(true);
    // Another email of the thread that day finds the day used.
    const next = await anotherEmail(database, buyer, "Any news?");
    expect(await desk.gate({ customerId: buyer.customerId, claim: next.claim, now: NOW })).toEqual({
      start: false,
      reason: DEALER_RUN_NOT_STARTED.dayCap,
    });
    expect((await emailOf(buyer, next.emailId))?.runAt).toBeNull();
  });

  it("writes nothing once the run has lost its event", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database);
    await expect(
      desk.gate({ customerId: buyer.customerId, claim: { ...buyer.claim, attempt: 7 }, now: NOW }),
    ).rejects.toThrow();
    expect((await emailOf(buyer))?.runAt).toBeNull();
  });

  it("starts none, and stores why, for each thing that is not so", async () => {
    const { h, desk } = setUp();
    const cases: [string, () => Promise<DealerBuyer>, string][] = [
      [
        "a closed thread",
        async () => {
          const buyer = await dealerBuyer(h, database);
          await systemRun(database.db, (tx) =>
            tx
              .update(dealerThreads)
              .set({ status: "closed", closedAt: sql`now()`, closeReason: "bounce" })
              .where(eq(dealerThreads.id, buyer.threadId)),
          );
          return buyer;
        },
        DEALER_RUN_NOT_STARTED.closed,
      ],
      [
        "a shipper's thread",
        () => dealerBuyer(h, database, { counterparty: "shipper" }),
        DEALER_RUN_NOT_STARTED.notDealer,
      ],
      [
        "a thread with no dealer on the list",
        () => dealerBuyer(h, database, { pass: "none", unlisted: true }),
        DEALER_RUN_NOT_STARTED.notListed,
      ],
      [
        "a stranger on another domain",
        () => dealerBuyer(h, database, { from: "someone@other-domain.example" }),
        DEALER_RUN_NOT_STARTED.notDealership,
      ],
      [
        "a sender DMARC failed",
        () =>
          dealerBuyer(h, database, {
            verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "fail" },
          }),
        DEALER_RUN_NOT_STARTED.notDealership,
      ],
      [
        "a virus verdict that did not pass",
        () =>
          dealerBuyer(h, database, {
            verdicts: { spam: "pass", virus: "gray", spf: "pass", dkim: "pass", dmarc: "pass" },
          }),
        DEALER_RUN_NOT_STARTED.virus,
      ],
      ["no pass", () => dealerBuyer(h, database, { pass: "none" }), DEALER_RUN_NOT_STARTED.noPass],
      [
        "a pass past its end",
        () => dealerBuyer(h, database, { pass: "past_end" }),
        DEALER_RUN_NOT_STARTED.noPass,
      ],
      [
        "an ended pass",
        () => dealerBuyer(h, database, { pass: "ended" }),
        DEALER_RUN_NOT_STARTED.noPass,
      ],
      [
        "a thread of an earlier pass while a new one is live",
        async () => {
          const buyer = await dealerBuyer(h, database, { pass: "ended" });
          await givePass(database, buyer.customerId, "live");
          return buyer;
        },
        DEALER_RUN_NOT_STARTED.notThisPass,
      ],
    ];
    for (const [name, make, reason] of cases) {
      const buyer = await make();
      const gate = await desk.gate({ customerId: buyer.customerId, claim: buyer.claim, now: NOW });
      expect(gate, name).toEqual({ start: false, reason });
      expect((await emailOf(buyer))?.noRunReason, name).toBe(reason);
      expect((await emailOf(buyer))?.runAt, name).toBeNull();
    }
  });

  it("keeps the first reason when the gate is asked again", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database, { pass: "none" });
    await desk.gate({ customerId: buyer.customerId, claim: buyer.claim, now: NOW });
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: sql`now()`, closeReason: "bounce" })
        .where(eq(dealerThreads.id, buyer.threadId)),
    );
    await desk.gate({ customerId: buyer.customerId, claim: buyer.claim, now: NOW });
    expect((await emailOf(buyer))?.noRunReason).toBe(DEALER_RUN_NOT_STARTED.noPass);
  });
});

describe("an email's class and the thread's", () => {
  it("orders the thread's classes, the most informative first, and never moves down", () => {
    expect(THREAD_REPLY_ORDER).toEqual([
      "opt_out",
      "car_gone",
      "full_quote",
      "partial_price",
      "quote_in_attachment",
      "wrong_car",
      "visit_required",
      "asked_for_phone_or_call",
      "asked_to_text",
      "needs_free_text",
      "asked_about_ambaron",
      "no_reply",
    ]);
    expect(threadReplyOf(null, ["asked_to_text", "partial_price", "other"])).toBe("partial_price");
    // A dealer who only asked who Ambaron is outranks no answer and nothing that carries a price
    // or a request.
    expect(threadReplyOf("no_reply", ["asked_about_ambaron"])).toBe("asked_about_ambaron");
    expect(threadReplyOf("asked_about_ambaron", ["needs_free_text"])).toBe("needs_free_text");
    expect(threadReplyOf("partial_price", ["asked_about_ambaron"])).toBe("partial_price");
    expect(threadReplyOf("car_gone", ["partial_price"])).toBe("car_gone");
    expect(threadReplyOf("no_reply", ["needs_free_text"])).toBe("needs_free_text");
    expect(threadReplyOf(null, ["other"])).toBeNull();
  });

  it("records the run's own email's class once: a second call is told what stands", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database, { text: "Come in for a test drive!" });
    const record = (kind: "visit_required" | "other") =>
      desk.recordClass({ customerId: buyer.customerId, claim: buyer.claim, kind });
    expect(await record("visit_required")).toEqual({ status: "recorded", ended: false });
    expect(await record("other")).toEqual({ status: "kept", stored: "visit_required" });
    expect((await emailOf(buyer))?.replyClass).toBe("visit_required");
    expect((await threadOf(buyer))?.reply).toBe("visit_required");
    const later = await anotherEmail(database, buyer, "Sorry, that one sold.");
    await desk.recordClass({ customerId: buyer.customerId, claim: later.claim, kind: "car_gone" });
    const after = await anotherEmail(database, buyer, "Text me instead.");
    await desk.recordClass({
      customerId: buyer.customerId,
      claim: after.claim,
      kind: "asked_to_text",
    });
    expect((await threadOf(buyer))?.reply).toBe("car_gone");
  });

  it("raises a price to full_quote by code alone, from a quote read from the email's own words that passes", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database);
    await desk.recordClass({
      customerId: buyer.customerId,
      claim: buyer.claim,
      kind: "partial_price",
    });
    await recordQuote(buyer);
    const settle = (who: DealerBuyer) =>
      desk.settle({
        customerId: who.customerId,
        claim: who.claim,
        threadId: who.threadId,
        emailId: who.emailId,
      });
    expect(await settle(buyer)).toBe("full_quote");
    expect((await threadOf(buyer))?.reply).toBe("full_quote");
    // A quote that does not add up gives no full_quote.
    const other = await dealerBuyer(h, database);
    await desk.recordClass({
      customerId: other.customerId,
      claim: other.claim,
      kind: "partial_price",
    });
    await recordQuote(other, other.claim, other.emailId, 100);
    expect(await settle(other)).toBe("partial_price");
    // A sold car stays a sold car, whatever quote the email held.
    const sold = await dealerBuyer(h, database);
    await desk.recordClass({ customerId: sold.customerId, claim: sold.claim, kind: "car_gone" });
    await recordQuote(sold);
    expect(await settle(sold)).toBe("car_gone");
    expect((await threadOf(sold))?.reply).toBe("car_gone");
  });

  it("records an email the run left unclassed as other, by code, under the run's claim", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database, { text: "Hello there." });
    const input = {
      customerId: buyer.customerId,
      threadId: buyer.threadId,
      emailId: buyer.emailId,
    };
    await expect(
      desk.settle({ ...input, claim: { ...buyer.claim, attempt: 9 } }),
    ).rejects.toThrow();
    expect((await emailOf(buyer))?.replyClass).toBeNull();
    expect(await desk.settle({ ...input, claim: buyer.claim })).toBe("other");
  });

  it("takes an opt-out as the dealer's no for every buyer in the same step as its class", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database, { text: "Take us off your list." });
    // Another buyer's open thread with the same dealer, at its address.
    const other = await dealerBuyer(h, database);
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ dealerId: buyer.dealerId })
        .where(eq(dealerThreads.id, other.threadId)),
    );
    expect(
      await desk.recordClass({ customerId: buyer.customerId, claim: buyer.claim, kind: "opt_out" }),
    ).toEqual({ status: "recorded", ended: true });
    const thread = await threadOf(buyer);
    expect([thread?.status, thread?.closeReason, thread?.reply]).toEqual([
      "closed",
      "opt_out",
      "opt_out",
    ]);
    expect((await threadOf(other))?.status).toBe("closed");
    expect(
      await systemRun(database.db, (tx) => isSuppressed(tx, { dealerId: buyer.dealerId })),
    ).toBe(true);
  });

  it("records nothing of an opt-out once the run has lost its event", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database, { text: "Take us off your list." });
    await expect(
      desk.recordClass({
        customerId: buyer.customerId,
        claim: { ...buyer.claim, attempt: 5 },
        kind: "opt_out",
      }),
    ).rejects.toThrow();
    expect((await threadOf(buyer))?.status).toBe("open");
    expect(
      await systemRun(database.db, (tx) => isSuppressed(tx, { dealerId: buyer.dealerId })),
    ).toBe(false);
  });

  it("lets no run write an email's class, reason or reservation", async () => {
    const { h } = setUp();
    const buyer = await dealerBuyer(h, database);
    for (const set of [{ replyClass: "partial_price" as const }, { runAt: NOW }]) {
      expect(
        await refusal(
          buyer.scope.run((tx) =>
            tx.update(dealerEmails).set(set).where(eq(dealerEmails.id, buyer.emailId)),
          ),
        ),
      ).toContain("permission denied");
    }
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx
            .update(dealerEmails)
            .set({ replyClass: "no_reply" as "other" })
            .where(eq(dealerEmails.id, buyer.emailId)),
        ),
      ),
    ).toContain("dealer_emails_reply_class_check");
  });
});

describe("a dealer's no in plain words when no run starts", () => {
  async function closedThreadWith(text: string, over: Parameters<typeof dealerBuyer>[2] = {}) {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database, { text, ...over });
    await systemRun(database.db, async (tx) => {
      await tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: sql`now()`, closeReason: "bounce" })
        .where(eq(dealerThreads.id, buyer.threadId));
      // The router's own stored event, which the reader reads: what no run can change.
      await tx
        .update(events)
        .set({
          payload: {
            type: "dealer.message",
            source: "test",
            externalId: `ext-${buyer.eventId}`,
            to: buyer.ourAddress,
            from: over.from ?? DEALER,
            subject: "Re: 2023 Honda CR-V EX-L",
            text,
            attachments: [],
            verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "pass" },
          },
        })
        .where(eq(events.id, buyer.eventId));
    });
    return { desk, buyer };
  }

  it.each([
    "Please take us off your list.",
    "We'd ask you to remove us from these emails.",
    "Do NOT contact this store again",
    "Don\u2019t contact us.",
    "Kindly stop emailing our sales team.",
    "Please unsubscribe us.",
    "Unsubscribe me from this.",
  ])("suppresses the dealer for %j from the dealership's own sender", async (text) => {
    const { desk, buyer } = await closedThreadWith(text);
    expect(
      await desk.readNoWhenNoRun({ customerId: buyer.customerId, eventId: buyer.eventId }),
    ).toBe("suppressed");
    expect(
      await systemRun(database.db, (tx) => isSuppressed(tx, { dealerId: buyer.dealerId })),
    ).toBe(true);
  });

  it.each([
    ["prose outside the list", "We would prefer not to hear from you again.", {}],
    ["a phrase inside a longer word", "Our unsubscribed list is private.", {}],
    ["a phrase only in quoted history", "Thanks!\n> remove us from your list", {}],
    [
      "a mail program's footer",
      "Thanks, we'll send numbers.\n\nTo unsubscribe from these emails, click here.",
      {},
    ],
    ["a visit", "The buyer has to stop by the location.", {}],
    ["an invitation", "Stop in anytime this week.", {}],
    ["a sentence with stop in it", "We can't stop the sale for one customer.", {}],
    [
      "our own opt-out line quoted back with no marks, as Outlook quotes",
      `Numbers to follow.\n\nFrom: Ambaron\nSent: Friday\n\n${REPLY_OPT_OUT.replace(DEALER_STOP_MARKER, "https://ambaron.test/dealer-stop/x")}`,
      {},
    ],
    ["a stranger's sender", "Please take us off your list.", { from: "x@elsewhere.example" }],
  ] as const)("does nothing for %s", async (_name, text, over) => {
    const { desk, buyer } = await closedThreadWith(text, over);
    expect(
      await desk.readNoWhenNoRun({ customerId: buyer.customerId, eventId: buyer.eventId }),
    ).toBe("none");
    expect(
      await systemRun(database.db, (tx) => isSuppressed(tx, { dealerId: buyer.dealerId })),
    ).toBe(false);
  });
});

describe("news for the buyer", () => {
  async function conversationOf(buyer: DealerBuyer) {
    return systemRun(database.db, async (tx) => {
      const [row] = await tx
        .select({ id: messages.conversationId })
        .from(messages)
        .where(eq(messages.customerId, buyer.customerId))
        .limit(1);
      return row?.id ?? "";
    });
  }

  /** Classes the email, then records the run's news about it. */
  async function classAndNews(
    h: ReturnType<typeof setUp>,
    buyer: DealerBuyer,
    kind: Parameters<DealerNewsDesk["record"]>[0]["kind"],
    over: {
      emailClass?: Parameters<DealerRuns["recordClass"]>[0]["kind"] | null;
      topic?: Parameters<DealerNewsDesk["record"]>[0]["topic"];
      claim?: DealerBuyer["claim"];
    } = {},
  ) {
    const claim = over.claim ?? buyer.claim;
    const emailClass =
      over.emailClass === undefined
        ? kind === "asked_to_talk"
          ? "asked_to_text"
          : kind === "needs_buyer"
            ? "other"
            : kind
        : over.emailClass;
    if (emailClass !== null) {
      await h.desk.recordClass({ customerId: buyer.customerId, claim, kind: emailClass as never });
    }
    return h.news.record({
      customerId: buyer.customerId,
      claim,
      conversationId: await conversationOf(buyer),
      kind,
      topic: over.topic,
    });
  }

  it("refuses news before the email is classed, and a fact its class does not say", async () => {
    const set = setUp();
    const buyer = await dealerBuyer(set.h, database);
    expect(await classAndNews(set, buyer, "car_gone", { emailClass: null })).toEqual({
      status: "refused",
      reason: NEWS_REFUSED.unclassed,
    });
    expect(await classAndNews(set, buyer, "car_gone", { emailClass: "visit_required" })).toEqual({
      status: "refused",
      reason: NEWS_REFUSED.noFact,
    });
    for (const kind of ["wrong_car", "asked_to_talk", "quote_in_attachment"] as const) {
      expect((await classAndNews(set, buyer, kind, { emailClass: null })).status).toBe("refused");
    }
    expect(await newsOf(buyer)).toEqual([]);
  });

  it("refuses a question for the buyer about an email that asks who Ambaron is: the buyer is texted nothing", async () => {
    const set = setUp();
    const buyer = await dealerBuyer(set.h, database);
    for (const topic of ["other", "contact", "payment"] as const) {
      expect(
        await classAndNews(set, buyer, "needs_buyer", {
          emailClass: "asked_about_ambaron",
          topic,
        }),
      ).toEqual({ status: "refused", reason: NEWS_REFUSED.noFact });
    }
    expect(await newsOf(buyer)).toEqual([]);
    // The control: the same question about an email of another class is news.
    const other = await dealerBuyer(set.h, database);
    expect(
      (await classAndNews(set, other, "needs_buyer", { emailClass: "needs_free_text" })).status,
    ).toBe("texted");
  });

  it("texts a piece of news at once in code's words, as unasked news, once", async () => {
    const set = setUp();
    const buyer = await dealerBuyer(set.h, database);
    const answer = await classAndNews(set, buyer, "car_gone");
    if (answer.status !== "texted") throw new Error(`not texted: ${answer.status}`);
    expect(answer.action.payload).toMatchObject({
      body: NEWS_SENTENCES.carGone("Coral Springs Honda", CAR),
      unasked: true,
      passNews: true,
    });
    expect((await classAndNews(set, buyer, "car_gone", { emailClass: null })).status).toBe(
      "already",
    );
  });

  it("writes a question only the buyer can answer by its topic, and stores no words of a model's", async () => {
    const set = setUp();
    const buyer = await dealerBuyer(set.h, database);
    const answer = await classAndNews(set, buyer, "needs_buyer", { topic: "deposit" });
    if (answer.status !== "texted") throw new Error("not texted");
    expect(answer.action.payload.body).toBe(
      NEWS_SENTENCES.needsBuyer.deposit("Coral Springs Honda", CAR),
    );
    const [row] = await newsOf(buyer);
    expect(Object.keys(row ?? {}).sort()).toEqual(
      [
        "actionId",
        "createdAt",
        "customerId",
        "emailId",
        "id",
        "kind",
        "quoteId",
        "ref",
        "refusedAt",
        "state",
        "threadId",
        "topic",
        "tries",
      ].sort(),
    );
    expect(row?.topic).toBe("deposit");
  });

  it("keeps news for later in quiet hours, and housekeeping sends what waited in one text", async () => {
    const set = setUp();
    const buyer = await dealerBuyer(set.h, database);
    // 22:30 in Miami.
    set.h.clock.advanceMinutes(12 * 60 + 30);
    expect(await classAndNews(set, buyer, "car_gone")).toEqual({
      status: "held",
      reason: NEWS_HELD.quiet,
    });
    const later = await anotherEmail(database, buyer, "They only quote in person.");
    expect(await classAndNews(set, buyer, "visit_required", { claim: later.claim })).toEqual({
      status: "held",
      reason: NEWS_HELD.quiet,
    });
    expect(await set.news.sendWaiting()).toBe(0);
    const sentBefore = set.h.messaging.bodies(buyer.phone).length;
    // 09:30 the next morning, after quiet hours end at 9:00.
    set.h.clock.advanceMinutes(11 * 60);
    expect(await set.news.sendWaiting()).toBe(1);
    expect(set.h.messaging.bodies(buyer.phone).slice(sentBefore)).toEqual([
      [
        NEWS_SENTENCES.carGone("Coral Springs Honda", CAR),
        // No reply was sent, so nothing says one was.
        NEWS_SENTENCES.visitRequired("Coral Springs Honda"),
      ].join("\n\n"),
    ]);
    expect((await newsOf(buyer)).map((row) => row.state)).toEqual(["sent", "sent"]);
    expect(await set.news.sendWaiting()).toBe(0);
  });

  it("puts news back to waiting when its text is held at the claim, and offers it again under a new key", async () => {
    const set = setUp();
    const buyer = await dealerBuyer(set.h, database);
    const answer = await classAndNews(set, buyer, "car_gone");
    if (answer.status !== "texted") throw new Error("not texted");
    // STOP lands between the recording and the send: the outbox holds the text.
    await systemRun(database.db, (tx) =>
      tx.update(customers).set({ unaskedOffAt: NOW }).where(eq(customers.id, buyer.customerId)),
    );
    expect((await set.h.ambaron.outbox.dispatch(buyer.scope, answer.action.id)).status).toBe(
      "failed",
    );
    await set.news.settle(buyer.customerId);
    expect((await newsOf(buyer)).map((row) => [row.state, row.actionId, row.tries])).toEqual([
      ["waiting", null, 1],
    ]);
    // Never to a buyer who said STOP; the note still has it.
    expect(await set.news.sendWaiting()).toBe(0);
    const note = await buyer.scope.run((tx) => passThreadsForNote(tx, buyer.customerId));
    expect(note[0]?.unsentNews).toEqual([{ kind: "car_gone", topic: null, state: "waiting" }]);
    // Back on: it goes, as a new action.
    await systemRun(database.db, (tx) =>
      tx.update(customers).set({ unaskedOffAt: null }).where(eq(customers.id, buyer.customerId)),
    );
    expect(await set.news.sendWaiting()).toBe(1);
    const [row] = await newsOf(buyer);
    expect([row?.state, row?.tries]).toEqual(["sent", 2]);
    expect(row?.actionId).not.toBe(answer.action.id);
  });

  it("keeps news the provider refused for the buyer's next text, and never offers it again by itself", async () => {
    const set = setUp();
    const buyer = await dealerBuyer(set.h, database);
    // The provider holds an opt-out for the number that Ambaron's own switch does not know of.
    set.h.messaging.optOutAtProvider(buyer.phone);
    const answer = await classAndNews(set, buyer, "car_gone");
    if (answer.status !== "texted") throw new Error("not texted");
    expect(await set.h.ambaron.outbox.dispatch(buyer.scope, answer.action.id)).toMatchObject({
      status: "failed",
      optedOut: true,
    });
    await set.news.settle(buyer.customerId);
    const [held] = await newsOf(buyer);
    expect([held?.state, held?.actionId, held?.refusedAt === null]).toEqual([
      "waiting",
      null,
      false,
    ]);
    expect(await set.news.sendWaiting()).toBe(0);
    expect(await set.news.sendWaiting()).toBe(0);
    const note = await buyer.scope.run((tx) => passThreadsForNote(tx, buyer.customerId));
    expect(note[0]?.unsentNews).toEqual([{ kind: "car_gone", topic: null, state: "waiting" }]);
    // The buyer texts again, which lifts the provider's block: the news goes, once.
    await finishEvent(database, buyer.eventId);
    set.h.clock.advanceMinutes(5);
    await set.h.text(buyer.phone, "any news?");
    expect(await set.news.sendWaiting()).toBe(1);
    expect((await newsOf(buyer)).map((row) => [row.state, row.refusedAt])).toEqual([
      ["sent", null],
    ]);
  });

  it("never offers again news whose text's outcome is unknown", async () => {
    const set = setUp();
    const buyer = await dealerBuyer(set.h, database);
    const answer = await classAndNews(set, buyer, "car_gone");
    if (answer.status !== "texted") throw new Error("not texted");
    // The send was cut off, and the sweep marked it unknown.
    await systemRun(database.db, (tx) =>
      tx.update(actions).set({ status: "unknown" }).where(eq(actions.id, answer.action.id)),
    );
    expect(await set.news.sendWaiting()).toBe(0);
    expect((await newsOf(buyer)).map((row) => [row.state, row.actionId])).toEqual([
      ["unknown", answer.action.id],
    ]);
    const note = await buyer.scope.run((tx) => passThreadsForNote(tx, buyer.customerId));
    expect(note[0]?.unsentNews).toEqual([{ kind: "car_gone", topic: null, state: "unknown" }]);
  });

  it("holds news past the day's cap of its own, apart from the alerts' cap", async () => {
    const set = setUp({ newsPerDay: 1 });
    const buyer = await dealerBuyer(set.h, database);
    expect((await classAndNews(set, buyer, "car_gone")).status).toBe("texted");
    const later = await anotherEmail(database, buyer, "Different car, sorry.");
    expect(await classAndNews(set, buyer, "wrong_car", { claim: later.claim })).toEqual({
      status: "held",
      reason: NEWS_HELD.cap,
    });
  });

  it("holds a text of news at its claim once the day it is sent on has had its cap, and keeps the news", async () => {
    // The desk's own count lets the second through; the outbox's count at the claim does not.
    const set = setUp({ newsPerDay: 6, outboxNewsPerDay: 1 });
    const buyer = await dealerBuyer(set.h, database);
    const first = await classAndNews(set, buyer, "car_gone");
    if (first.status !== "texted") throw new Error("not texted");
    expect((await set.h.ambaron.outbox.dispatch(buyer.scope, first.action.id)).status).toBe("sent");
    const later = await anotherEmail(database, buyer, "Different car, sorry.");
    const second = await classAndNews(set, buyer, "wrong_car", { claim: later.claim });
    if (second.status !== "texted") throw new Error("not texted");
    expect(await set.h.ambaron.outbox.dispatch(buyer.scope, second.action.id)).toEqual({
      status: "failed",
      error: UNASKED_HELD.newsCap,
    });
    await set.news.settle(buyer.customerId);
    expect((await newsOf(buyer)).map((row) => row.state).sort()).toEqual(["sent", "waiting"]);
  });

  it("tells the buyer of a quote that passes once, bound to that quote, and nothing of one that does not", async () => {
    const set = setUp();
    const buyer = await dealerBuyer(set.h, database);
    const conversationId = await conversationOf(buyer);
    await set.desk.recordClass({
      customerId: buyer.customerId,
      claim: buyer.claim,
      kind: "partial_price",
    });
    await recordQuote(buyer);
    const tellAfterRun = () =>
      set.news.recordAfterRun({ customerId: buyer.customerId, claim: buyer.claim, conversationId });
    const texts = await tellAfterRun();
    expect(texts).toHaveLength(1);
    const body = String(texts[0]?.payload.body);
    expect(body.split("\n").slice(0, 4)).toEqual([
      NEWS_SENTENCES.quoteArrived("Coral Springs Honda"),
      "Coral Springs Honda",
      CAR,
      "Out the door: $32,181",
    ]);
    expect(await tellAfterRun()).toEqual([]);
    const [row] = await newsOf(buyer);
    expect(row?.quoteId).not.toBeNull();
    // A quote that does not add up: no news.
    const other = await dealerBuyer(set.h, database);
    await set.desk.recordClass({
      customerId: other.customerId,
      claim: other.claim,
      kind: "partial_price",
    });
    await recordQuote(other, other.claim, other.emailId, 100);
    expect(
      await set.news.recordAfterRun({
        customerId: other.customerId,
        claim: other.claim,
        conversationId: await conversationOf(other),
      }),
    ).toEqual([]);
  });

  it("tells the buyer of an email no fixed reply answers when the run told them nothing", async () => {
    const set = setUp();
    const buyer = await dealerBuyer(set.h, database, {
      text: "Is the buyer a veteran? We have a program.",
    });
    await set.desk.recordClass({
      customerId: buyer.customerId,
      claim: buyer.claim,
      kind: "needs_free_text",
    });
    const texts = await set.news.recordAfterRun({
      customerId: buyer.customerId,
      claim: buyer.claim,
      conversationId: await conversationOf(buyer),
    });
    expect(texts.map((text) => text.payload.body)).toEqual([
      NEWS_SENTENCES.needsBuyer.other("Coral Springs Honda", CAR),
    ]);
  });

  it("lets the run role read news and write none", async () => {
    const { h } = setUp();
    const buyer = await dealerBuyer(h, database);
    expect(
      await refusal(
        buyer.scope.run((tx) =>
          tx.insert(dealerNews).values({
            customerId: buyer.customerId,
            threadId: buyer.threadId,
            emailId: buyer.emailId,
            kind: "car_gone",
          }),
        ),
      ),
    ).toContain("permission denied");
    expect(await buyer.scope.run((tx) => tx.select().from(dealerNews))).toEqual([]);
  });

  it("holds news to its own email and thread on update as well as insert", async () => {
    const set = setUp();
    const buyer = await dealerBuyer(set.h, database);
    await classAndNews(set, buyer, "car_gone");
    const other = await dealerBuyer(set.h, database);
    const [row] = await newsOf(buyer);
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx
            .update(dealerNews)
            .set({ threadId: other.threadId })
            .where(eq(dealerNews.id, row?.id ?? "")),
        ),
      ),
    ).toMatch(/news is about an inbound email of its own thread|same_customer/);
  });

  it("goes with its buyer when the buyer's rows are deleted", async () => {
    const constraint = await systemRun(database.db, (tx) =>
      tx.execute(
        sql`select confdeltype from pg_constraint where conname = 'dealer_news_customer_id_customers_id_fk'`,
      ),
    );
    const rows = (
      Array.isArray(constraint) ? constraint : (constraint as { rows: unknown[] }).rows
    ) as {
      confdeltype: string;
    }[];
    expect(rows[0]?.confdeltype).toBe("c");
  });

  it("gives the buyer's note each thread of the live pass, and an ended pass's unsent news", async () => {
    const set = setUp();
    const buyer = await dealerBuyer(set.h, database);
    await set.desk.recordClass({
      customerId: buyer.customerId,
      claim: buyer.claim,
      kind: "partial_price",
    });
    await recordQuote(buyer);
    await set.desk.settle({
      customerId: buyer.customerId,
      claim: buyer.claim,
      threadId: buyer.threadId,
      emailId: buyer.emailId,
    });
    set.h.clock.advanceMinutes(12 * 60 + 30);
    await set.news.recordAfterRun({
      customerId: buyer.customerId,
      claim: buyer.claim,
      conversationId: await conversationOf(buyer),
    });
    expect(await buyer.scope.run((tx) => passThreadsForNote(tx, buyer.customerId))).toEqual([
      {
        threadId: buyer.threadId,
        dealer: "Coral Springs Honda",
        car: CAR,
        reply: "full_quote",
        status: "open",
        livePass: true,
        quote: {
          totalCents: PRINTED_TOTAL,
          itemised: true,
          addsUp: true,
          sourceCheck: "amounts_in_text",
        },
        unsentNews: [{ kind: "quote_arrived", topic: null, state: "waiting" }],
      },
    ]);
    // The pass ends: the thread is still there for its unsent news.
    await systemRun(database.db, (tx) =>
      tx.update(dealers).set({ name: "Coral Springs Honda" }).where(eq(dealers.id, buyer.dealerId)),
    );
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`update passes set status = 'ended', end_reason = 'expired', ended_at = now() where customer_id = ${buyer.customerId}`,
      ),
    );
    const ended = await buyer.scope.run((tx) => passThreadsForNote(tx, buyer.customerId));
    expect(ended.map((thread) => [thread.livePass, thread.unsentNews.length])).toEqual([
      [false, 1],
    ]);
    // A buyer with no news and no live pass: nothing.
    const none = await dealerBuyer(set.h, database, { pass: "ended" });
    expect(await none.scope.run((tx) => passThreadsForNote(tx, none.customerId))).toEqual([]);
  });
});

describe("news for the buyer, and pacing by the texting provider's word", () => {
  // newsWaitsOnPacing (src/dealers/news.ts): the lead's recommendation, waiting for Cameron's
  // answer. News does not wait on the ladder's rungs; it is held only while the stored status is
  // critical or opted out, when it is recorded and again at the outbox's claim.

  async function conversationOf(buyer: DealerBuyer) {
    return systemRun(database.db, async (tx) => {
      const [row] = await tx
        .select({ id: messages.conversationId })
        .from(messages)
        .where(eq(messages.customerId, buyer.customerId))
        .limit(1);
      return row?.id ?? "";
    });
  }

  /** Classes the email car_gone, then records the run's news of it. */
  async function carGoneNews(set: ReturnType<typeof setUp>, buyer: DealerBuyer) {
    await set.desk.recordClass({
      customerId: buyer.customerId,
      claim: buyer.claim,
      kind: "car_gone",
    });
    return set.news.record({
      customerId: buyer.customerId,
      claim: buyer.claim,
      conversationId: await conversationOf(buyer),
      kind: "car_gone",
    });
  }

  /** The provider's word on the buyer's chat as stored, and a stretch of pacing from `pacedSince`. */
  async function setHealth(
    buyer: DealerBuyer,
    status: ProviderHealth,
    at: Date,
    pacedSince: Date | null = null,
  ) {
    await systemRun(database.db, (tx) =>
      tx
        .update(conversations)
        .set({ providerHealth: status, providerHealthAt: at, pacedSince })
        .where(eq(conversations.customerId, buyer.customerId)),
    );
  }

  /** An unasked text of the buyer's (an alert), recorded as sent at a moment. */
  async function unaskedText(buyer: DealerBuyer, sentAt: Date) {
    const conversationId = await conversationOf(buyer);
    await systemRun(database.db, (tx) =>
      tx.insert(actions).values({
        customerId: buyer.customerId,
        kind: "message.send",
        idempotencyKey: unique("unasked"),
        payload: { conversationId, body: "An alert.", notice: true, unasked: true },
        status: "sent",
        sentAt,
        createdAt: sentAt,
        policyReason: allowMessageToCustomer().reason,
      }),
    );
  }

  const pacingOf = (set: ReturnType<typeof setUp>, buyer: DealerBuyer) =>
    buyer.scope.run((tx) =>
      pacingNow(tx, {
        customerId: buyer.customerId,
        timezone: DEFAULT_TIMEZONE,
        now: set.h.clock.now(),
      }),
    );

  it("records and sends news while the ladder says wait, question or silent, healthy or at risk", async () => {
    for (const status of ["healthy", "at_risk"] as const) {
      for (const [rung, texts] of [
        ["wait", 1],
        ["question", 2],
        ["silent", 3],
      ] as const) {
        const set = setUp();
        const buyer = await dealerBuyer(set.h, database);
        // A stretch that began after the buyer's last text, and `texts` alerts since it began.
        set.h.clock.advanceMinutes(10);
        const began = set.h.clock.now();
        set.h.clock.advanceMinutes(10);
        for (let n = 0; n < texts; n += 1) {
          await unaskedText(buyer, new Date(began.getTime() + (n + 1) * 60_000));
        }
        await setHealth(buyer, status, set.h.clock.now(), began);
        expect((await pacingOf(set, buyer)).state, `${status} ${rung}`).toBe(rung);
        const answer = await carGoneNews(set, buyer);
        if (answer.status !== "texted") {
          throw new Error(`${status} ${rung}: not texted, ${answer.status}`);
        }
        expect(
          (await set.h.ambaron.outbox.dispatch(buyer.scope, answer.action.id)).status,
          `${status} ${rung}`,
        ).toBe("sent");
        await set.news.settle(buyer.customerId);
        expect((await newsOf(buyer)).map((row) => row.state)).toEqual(["sent"]);
        // Counted by the ladder among the buyer's unasked texts, as every text tagged unasked is.
        expect((await pacingOf(set, buyer)).state, `${status} ${rung} after`).toBe(
          texts + 1 >= 3 ? "silent" : "question",
        );
      }
    }
  });

  it("holds news when it is recorded while the stored status is critical or opted out, and keeps it", async () => {
    for (const status of ["critical", "opted_out"] as const) {
      const set = setUp();
      const buyer = await dealerBuyer(set.h, database);
      set.h.clock.advanceMinutes(10);
      await setHealth(buyer, status, set.h.clock.now());
      expect(await carGoneNews(set, buyer)).toEqual({ status: "held", reason: NEWS_HELD.paced });
      expect((await newsOf(buyer)).map((row) => [row.state, row.actionId])).toEqual([
        ["waiting", null],
      ]);
      // Housekeeping does not offer it while the status stands. (The database is shared, so
      // other tests' buyers may be sent theirs: this buyer's rows say what happened.)
      await set.news.sendWaiting();
      expect((await newsOf(buyer)).map((row) => [row.state, row.tries])).toEqual([["waiting", 0]]);
    }
  });

  it("puts news back to waiting when the status turns critical or opted out before its claim", async () => {
    for (const status of ["critical", "opted_out"] as const) {
      const set = setUp();
      const buyer = await dealerBuyer(set.h, database);
      set.h.clock.advanceMinutes(10);
      const answer = await carGoneNews(set, buyer);
      if (answer.status !== "texted") throw new Error(`not texted: ${answer.status}`);
      await setHealth(buyer, status, set.h.clock.now());
      expect(await set.h.ambaron.outbox.dispatch(buyer.scope, answer.action.id)).toEqual({
        status: "failed",
        error: UNASKED_HELD.paced,
      });
      await set.news.settle(buyer.customerId);
      // Back to waiting at once, as for STOP and quiet hours: held before the provider, not refused.
      expect((await newsOf(buyer)).map((row) => [row.state, row.actionId, row.refusedAt])).toEqual([
        ["waiting", null, null],
      ]);
      await set.news.sendWaiting();
      expect((await newsOf(buyer)).map((row) => [row.state, row.tries])).toEqual([["waiting", 1]]);
      expect(set.h.messaging.bodies(buyer.phone)).not.toContain(
        NEWS_SENTENCES.carGone("Coral Springs Honda", CAR),
      );
    }
  });

  it("gives held news after the buyer's next text, once the answer's reading lifts the status", async () => {
    for (const status of ["critical", "opted_out"] as const) {
      const set = setUp();
      const buyer = await dealerBuyer(set.h, database);
      set.h.clock.advanceMinutes(10);
      await setHealth(buyer, status, set.h.clock.now());
      expect((await carGoneNews(set, buyer)).status).toBe("held");
      await set.news.sendWaiting();
      expect((await newsOf(buyer)).map((row) => row.state)).toEqual(["waiting"]);
      // The buyer texts; the provider's answer to our reply carries a healthy reading.
      await finishEvent(database, buyer.eventId);
      set.h.clock.advanceMinutes(5);
      set.h.messaging.setChatHealth(buyer.phone, "healthy", set.h.clock.now());
      await set.h.text(buyer.phone, "any news?");
      await set.news.sendWaiting();
      expect(set.h.messaging.bodies(buyer.phone)).toContain(
        NEWS_SENTENCES.carGone("Coral Springs Honda", CAR),
      );
      expect((await newsOf(buyer)).map((row) => [row.state, row.tries])).toEqual([["sent", 1]]);
    }
  });
});
