// What code decides about a dealer's run, as the owner (src/dealers/dealer-runs.ts and
// src/dealers/news.ts): whether a dealer's email starts a run, an email's and a thread's class,
// and the buyer's news, sent now or kept, never to a buyer who said STOP, and sent by housekeeping
// once it may. Every buyer, dealer and car is invented; nothing reaches a network or a model.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { passOutreach } from "../src/billing/pass-outreach.js";
import type { Database } from "../src/db/client.js";
import { dealerEmails, dealerNews, dealerThreads } from "../src/db/schema/pass.js";
import { actions, customers, messages, runs } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  DEALER_RUN_NOT_STARTED,
  DealerRuns,
  THREAD_REPLY_ORDER,
  threadReplyOf,
} from "../src/dealers/dealer-runs.js";
import { DealerNewsDesk, NEWS_HELD, passThreadsForNote } from "../src/dealers/news.js";
import { NEWS_SENTENCES } from "../src/dealers/news-wording.js";
import { QuoteStore } from "../src/dealers/quote-store.js";
import { isSuppressed } from "../src/dealers/reach.js";
import { timerSettingsFrom } from "../src/timers/settings.js";
import { anotherEmail, type DealerBuyer, dealerBuyer } from "./dealer-run-fixtures.js";
import { freshDatabase, harness, refusal, replyOnce } from "./helpers.js";
import { NOW, PRINTED, PRINTED_TOTAL } from "./quote-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const CAR = "2023 Honda CR-V EX-L";

function setUp(over: { runsPerDay?: number; newsPerDay?: number } = {}) {
  const h = harness(database, { script: replyOnce("Hello.") });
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
  });
  return { h, desk, news };
}

const emailOf = (buyer: DealerBuyer, emailId = buyer.emailId) =>
  systemRun(database.db, async (tx) => {
    const [row] = await tx.select().from(dealerEmails).where(eq(dealerEmails.id, emailId));
    return row;
  });
const threadOf = (buyer: DealerBuyer) =>
  systemRun(database.db, async (tx) => {
    const [row] = await tx.select().from(dealerThreads).where(eq(dealerThreads.id, buyer.threadId));
    return row;
  });

describe("whether a dealer's email starts a run", () => {
  it("starts one for the dealership's own email in an open thread of a live pass", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database);
    expect(
      await desk.gate({ customerId: buyer.customerId, eventId: buyer.eventId, now: NOW }),
    ).toEqual({
      start: true,
      threadId: buyer.threadId,
      emailId: buyer.emailId,
    });
    expect((await emailOf(buyer))?.noRunReason).toBeNull();
  });

  it("starts none, and stores why, for each thing that is not so", async () => {
    const { h, desk } = setUp({ runsPerDay: 1 });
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
        "a thread at the day's runs",
        async () => {
          const buyer = await dealerBuyer(h, database);
          await systemRun(database.db, (tx) =>
            tx.insert(runs).values({
              customerId: buyer.customerId,
              eventId: buyer.eventId,
              model: "gpt-6.2-sol",
              trust: "dealer",
              startedAt: new Date(NOW.getTime() - 3_600_000),
            }),
          );
          return buyer;
        },
        DEALER_RUN_NOT_STARTED.dayCap,
      ],
    ];
    for (const [name, make, reason] of cases) {
      const buyer = await make();
      const gate = await desk.gate({
        customerId: buyer.customerId,
        eventId: buyer.eventId,
        now: NOW,
      });
      expect(gate, name).toEqual({ start: false, reason });
      expect((await emailOf(buyer))?.noRunReason, name).toBe(reason);
    }
  });

  it("keeps the first reason when the gate is asked again", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database, { pass: "none" });
    await desk.gate({ customerId: buyer.customerId, eventId: buyer.eventId, now: NOW });
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: sql`now()`, closeReason: "bounce" })
        .where(eq(dealerThreads.id, buyer.threadId)),
    );
    await desk.gate({ customerId: buyer.customerId, eventId: buyer.eventId, now: NOW });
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
      "wrong_car",
      "visit_required",
      "asked_for_phone_or_call",
      "asked_to_text",
      "no_reply",
    ]);
    expect(threadReplyOf(null, ["asked_to_text", "partial_price", "other"])).toBe("partial_price");
    expect(threadReplyOf("car_gone", ["partial_price"])).toBe("car_gone");
    expect(threadReplyOf("no_reply", ["other"])).toBe("no_reply");
    expect(threadReplyOf(null, ["other"])).toBeNull();
  });

  it("records the run's own email's class and the thread follows", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database, { text: "Come in for a test drive!" });
    expect(
      await desk.recordClass({
        customerId: buyer.customerId,
        claim: buyer.claim,
        kind: "visit_required",
      }),
    ).toEqual({
      status: "recorded",
      ended: false,
    });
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

  it("sets full_quote by code alone, from a quote that passes, and keeps it over a run's class", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database);
    const quotes = new QuoteStore({
      db: database.db,
      clock: { now: () => NOW },
      toleranceCents: 500,
    });
    await quotes.record({
      customerId: buyer.customerId,
      claim: buyer.claim,
      emailId: buyer.emailId,
      attachmentNumber: null,
      vinHint: null,
      statedTotalCents: PRINTED_TOTAL,
      lines: PRINTED,
    });
    await desk.settle({ customerId: buyer.customerId, threadId: buyer.threadId });
    expect((await emailOf(buyer))?.replyClass).toBe("full_quote");
    expect((await threadOf(buyer))?.reply).toBe("full_quote");
    expect(
      await desk.recordClass({
        customerId: buyer.customerId,
        claim: buyer.claim,
        kind: "partial_price",
      }),
    ).toEqual({
      status: "kept_full_quote",
    });
    // A quote that does not add up gives no full_quote.
    const other = await dealerBuyer(h, database);
    await quotes.record({
      customerId: other.customerId,
      claim: other.claim,
      emailId: other.emailId,
      attachmentNumber: null,
      vinHint: null,
      statedTotalCents: PRINTED_TOTAL + 100,
      lines: PRINTED,
    });
    await desk.settle({ customerId: other.customerId, threadId: other.threadId });
    expect((await threadOf(other))?.reply).toBeNull();
  });

  it("takes an opt-out as the dealer's no for every buyer, closes the thread and ends the run", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database, { text: "Take us off your list." });
    expect(
      await desk.recordClass({ customerId: buyer.customerId, claim: buyer.claim, kind: "opt_out" }),
    ).toEqual({
      status: "recorded",
      ended: true,
    });
    const thread = await threadOf(buyer);
    expect([thread?.status, thread?.closeReason, thread?.reply]).toEqual([
      "closed",
      "opt_out",
      "opt_out",
    ]);
    expect(
      await systemRun(database.db, (tx) => isSuppressed(tx, { dealerId: buyer.dealerId })),
    ).toBe(true);
  });

  it("lets no run write an email's class or reason", async () => {
    const { h } = setUp();
    const buyer = await dealerBuyer(h, database);
    expect(
      await refusal(
        buyer.scope.run((tx) =>
          tx
            .update(dealerEmails)
            .set({ replyClass: "partial_price" })
            .where(eq(dealerEmails.id, buyer.emailId)),
        ),
      ),
    ).toContain("permission denied");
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

  /** News about the run's own email, or about another email's run when a claim is given. */
  async function record(
    news: DealerNewsDesk,
    buyer: DealerBuyer,
    kind: Parameters<DealerNewsDesk["record"]>[0]["kind"],
    over: { message?: string | null; replied?: boolean; claim?: DealerBuyer["claim"] } = {},
  ) {
    return news.record({
      customerId: buyer.customerId,
      claim: over.claim ?? buyer.claim,
      conversationId: await conversationOf(buyer),
      kind,
      message: over.message ?? null,
      replied: over.replied ?? false,
    });
  }

  it("texts a piece of news at once in code's words, as unasked news", async () => {
    const { h, news } = setUp();
    const buyer = await dealerBuyer(h, database);
    const answer = await record(news, buyer, "car_gone");
    expect(answer.status).toBe("texted");
    if (answer.status !== "texted") throw new Error("not texted");
    expect(answer.action.payload).toMatchObject({
      body: NEWS_SENTENCES.carGone("Coral Springs Honda", CAR),
      unasked: true,
      passNews: true,
    });
    // The same email and kind again stores nothing more.
    expect((await record(news, buyer, "car_gone")).status).toBe("already");
  });

  it("keeps news for later in quiet hours, and housekeeping sends what waited in one text", async () => {
    const { h, news } = setUp();
    const buyer = await dealerBuyer(h, database);
    // 22:30 in Miami.
    h.clock.advanceMinutes(12 * 60 + 30);
    expect(await record(news, buyer, "car_gone")).toEqual({
      status: "held",
      reason: NEWS_HELD.quiet,
    });
    const later = await anotherEmail(database, buyer, "They only quote in person.");
    expect(
      await record(news, buyer, "visit_required", {
        claim: later.claim,
        message: null,
        replied: true,
      }),
    ).toEqual({ status: "held", reason: NEWS_HELD.quiet });
    expect(await news.sendWaiting()).toBe(0);
    const sentBefore = h.messaging.bodies(buyer.phone).length;
    // 08:30 the next morning.
    h.clock.advanceMinutes(10 * 60);
    expect(await news.sendWaiting()).toBe(1);
    expect(h.messaging.bodies(buyer.phone).slice(sentBefore)).toEqual([
      [
        NEWS_SENTENCES.carGone("Coral Springs Honda", CAR),
        `${NEWS_SENTENCES.visitRequired("Coral Springs Honda")} ${NEWS_SENTENCES.askedAgainInWriting}`,
      ].join("\n\n"),
    ]);
    expect(await news.sendWaiting()).toBe(0);
  });

  it("never texts a buyer who said STOP, and keeps the news for them", async () => {
    const { h, news } = setUp();
    const buyer = await dealerBuyer(h, database);
    await systemRun(database.db, (tx) =>
      tx.update(customers).set({ unaskedOffAt: NOW }).where(eq(customers.id, buyer.customerId)),
    );
    expect(await record(news, buyer, "wrong_car")).toEqual({
      status: "held",
      reason: NEWS_HELD.off,
    });
    expect(await news.sendWaiting()).toBe(0);
    const note = await buyer.scope.run((tx) => passThreadsForNote(tx, buyer.customerId));
    expect(note[0]?.unsentNews).toEqual([{ kind: "wrong_car", sentence: null }]);
  });

  it("holds news past the day's cap of its own, apart from the alerts' cap", async () => {
    const { h, news } = setUp({ newsPerDay: 1 });
    const buyer = await dealerBuyer(h, database);
    const first = await record(news, buyer, "car_gone");
    expect(first.status).toBe("texted");
    const later = await anotherEmail(database, buyer, "Different car, sorry.");
    expect(
      await record(news, buyer, "wrong_car", { claim: later.claim, message: null, replied: false }),
    ).toEqual({ status: "held", reason: NEWS_HELD.cap });
  });

  it("keeps the model's sentence only when the guard takes it", async () => {
    const { h, news } = setUp();
    const buyer = await dealerBuyer(h, database);
    await record(news, buyer, "needs_buyer", {
      message: "Call me at 305-555-0123 to confirm the color.",
    });
    const later = await anotherEmail(database, buyer, "Which color?");
    await record(news, buyer, "needs_buyer", {
      claim: later.claim,
      message: "They want to know which color you prefer.",
      replied: false,
    });
    const rows = await buyer.scope.run((tx) => tx.select().from(dealerNews));
    expect(rows.map((row) => row.sentence).sort()).toEqual(
      [null, "They want to know which color you prefer."].sort(),
    );
  });

  it("refuses news of a quote when the thread has none, and carries the quote's card when it has", async () => {
    const { h, news } = setUp();
    const buyer = await dealerBuyer(h, database);
    expect(await record(news, buyer, "quote_arrived")).toEqual({ status: "no_quote" });
    await new QuoteStore({
      db: database.db,
      clock: { now: () => NOW },
      toleranceCents: 500,
    }).record({
      customerId: buyer.customerId,
      claim: buyer.claim,
      emailId: buyer.emailId,
      attachmentNumber: null,
      vinHint: null,
      statedTotalCents: PRINTED_TOTAL,
      lines: PRINTED,
    });
    const answer = await record(news, buyer, "quote_arrived");
    if (answer.status !== "texted") throw new Error("not texted");
    const body = String(answer.action.payload.body);
    expect(body.split("\n").slice(0, 4)).toEqual([
      NEWS_SENTENCES.quoteArrived("Coral Springs Honda"),
      "Coral Springs Honda",
      CAR,
      "Out the door: $32,181",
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

  it("gives the buyer's note each thread of the live pass with its class, quote and unsent news", async () => {
    const { h, news, desk } = setUp();
    const buyer = await dealerBuyer(h, database);
    await new QuoteStore({
      db: database.db,
      clock: { now: () => NOW },
      toleranceCents: 500,
    }).record({
      customerId: buyer.customerId,
      claim: buyer.claim,
      emailId: buyer.emailId,
      attachmentNumber: null,
      vinHint: null,
      statedTotalCents: PRINTED_TOTAL,
      lines: PRINTED,
    });
    await desk.settle({ customerId: buyer.customerId, threadId: buyer.threadId });
    h.clock.advanceMinutes(12 * 60 + 30);
    await record(news, buyer, "quote_arrived");
    expect(await buyer.scope.run((tx) => passThreadsForNote(tx, buyer.customerId))).toEqual([
      {
        threadId: buyer.threadId,
        dealer: "Coral Springs Honda",
        car: CAR,
        reply: "full_quote",
        status: "open",
        quote: {
          totalCents: PRINTED_TOTAL,
          itemised: true,
          addsUp: true,
          sourceCheck: "amounts_in_text",
        },
        unsentNews: [{ kind: "quote_arrived", sentence: null }],
      },
    ]);
    // No live pass: nothing.
    const none = await dealerBuyer(h, database, { pass: "ended" });
    expect(await none.scope.run((tx) => passThreadsForNote(tx, none.customerId))).toEqual([]);
    // The news counted no alert: the actions carry the news mark only.
    const marked = await buyer.scope.run((tx) =>
      tx.select({ payload: actions.payload }).from(actions),
    );
    expect(
      marked.every((row) => row.payload.passNews !== true || row.payload.unasked === true),
    ).toBe(true);
  });
});
