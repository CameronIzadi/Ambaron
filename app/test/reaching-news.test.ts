// The buyer's news of a dealer's text and of a call to a dealer, through the whole app (docs/dealers.md,
// "News of a dealer's text or call"): both go through the news desk, so news held for quiet hours,
// STOP or the day's cap waits and goes once, never lost and never twice, and its words are written
// from stored rows. Every number is in the 555 area code and every name is invented; the providers
// are the stand-ins, and nothing reaches a network.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { dealerForModel, notYetTextedPhrase } from "../src/billing/pass-note.js";
import type { Database } from "../src/db/client.js";
import { dealerNews } from "../src/db/schema/pass.js";
import { voiceCalls } from "../src/db/schema/reaching.js";
import { systemRun } from "../src/db/scope.js";
import { passThreadsForNote } from "../src/dealers/news.js";
import { DEALER_CALL_NEWS, DEALER_TEXTED_NEWS } from "../src/dealers/news-wording.js";
import { passNewsToday } from "../src/timers/unasked.js";
import { type DealerBuyer, dealerBuyer, finishEvent } from "./dealer-run-fixtures.js";
import { byBuyerText, freshDatabase, type Harness, harness } from "./helpers.js";
import { lentLine, newNumber } from "./reaching-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const DEALER = "Coral Springs Honda";
const script = byBuyerText({}, (_request, outputs) =>
  outputs.length > 0 ? undefined : [call("reply_to_customer", { text: "ok", finished: true })],
);

function app(settings: Record<string, string> = {}): Harness {
  return harness(database, {
    script,
    settings: {
      DEALER_EMAIL: "stand-in",
      DEALER_TEXT: "stand-in",
      VOICE: "stand-in",
      LINE_LOOKUP: "stand-in",
      VOICE_CALLBACK_NUMBER: "+13055550100",
      ...settings,
    },
    dealerOutreach: { mayContact: async () => true },
  });
}

interface World {
  h: Harness;
  buyer: DealerBuyer;
  ours: string;
  theirs: string;
}

/** A buyer with a live pass and a dealer's thread, with one of our numbers lent to it. */
async function world(settings: Record<string, string> = {}): Promise<World> {
  const h = app(settings);
  const buyer = await dealerBuyer(h, database);
  await finishEvent(database, buyer.eventId);
  const line = await lentLine(database.db, {
    customerId: buyer.customerId,
    threadId: buyer.threadId,
    dealerId: buyer.dealerId,
    passId: buyer.passId ?? "",
  });
  return { h, buyer, ours: line.ours, theirs: line.theirs };
}

/** The dealer texts our number, through the router as Telnyx's webhook would hand it on. */
async function dealerTexts(w: World, text = "Yes it's here, when can they come in?") {
  const routed = await w.h.ambaron.router.ingestExternal({
    type: "dealer.text",
    source: "stand-in",
    externalId: `in-${randomUUID()}`,
    to: w.ours,
    from: w.theirs,
    text,
    media: 0,
    providerStop: false,
  });
  expect(routed.status).toBe("accepted");
}

/** The buyer's news rows, oldest first. */
async function newsOf(w: World) {
  return systemRun(database.db, (tx) =>
    tx
      .select()
      .from(dealerNews)
      .where(eq(dealerNews.customerId, w.buyer.customerId))
      .orderBy(dealerNews.createdAt, dealerNews.id),
  );
}

/** How many texts to the buyer carry these words. */
function told(w: World, words: string): number {
  return w.h.messaging.bodies(w.buyer.phone).filter((body) => body.includes(words)).length;
}

/**
 * A call to the thread's dealer as the voice engine leaves it once it has its outcome and before
 * it is handed on: housekeeping then hands it to the buyer's news.
 */
async function finishedCall(
  w: World,
  input: {
    status?: "ended" | "refused" | "failed";
    outcome?: Record<string, unknown> | null;
    refusal?: string;
    approved?: boolean;
  },
): Promise<string> {
  const now = w.h.clock.now();
  const outcome = input.outcome === undefined ? null : input.outcome;
  const status = input.status ?? "ended";
  // A call that went to the provider was claimed first (voice_calls_claimed_check, migration 0079).
  const wentToProvider = ["placing", "placed", "unknown", "ended"].includes(status);
  const [row] = await systemRun(database.db, (tx) =>
    tx
      .insert(voiceCalls)
      .values({
        customerId: w.buyer.customerId,
        callKey: randomUUID(),
        purpose: "dealer_car_and_quote",
        partyKind: "dealer",
        partyRef: w.buyer.dealerId,
        threadId: w.buyer.threadId,
        phone: newNumber(),
        status,
        claimedAt: wentToProvider ? now : null,
        refusal: input.refusal ?? null,
        brief: {},
        notBefore: new Date(now.getTime() - 3_600_000),
        notAfter: new Date(now.getTime() + 3_600_000),
        outcomeKind: outcome ? String(outcome.kind) : null,
        outcome,
        approvedAt: input.approved === false ? null : now,
        endedAt: now,
      })
      .returning({ id: voiceCalls.id }),
  );
  return row?.id ?? "";
}

const confirmed = (carAvailable: boolean | null, writtenQuoteAgreed: boolean | null) => ({
  kind: "confirmed",
  carAvailable,
  writtenQuoteAgreed,
  summary: "s",
  transcriptId: null,
});

describe("the news that a dealer texted", () => {
  it("is told once a day, and says code asked for the price in writing when its answer went", async () => {
    const w = await world();
    await dealerTexts(w);
    expect(w.h.ambaron.fakeDealerTexts?.sent).toHaveLength(1);
    expect(told(w, DEALER_TEXTED_NEWS.answered(DEALER))).toBe(1);
    await dealerTexts(w, "Still here?");
    await w.h.ambaron.housekeeping();
    const rows = await newsOf(w);
    expect(rows.map((row) => [row.kind, row.state, row.emailId])).toEqual([
      ["dealer_texted", "sent", null],
    ]);
    expect(rows[0]?.ref).toBe("2026-11-13");
    expect(told(w, "texted back")).toBe(1);
  });

  it("says nothing of asking when the day's cap stopped code's answer", async () => {
    const w = await world({ DEALER_TEXTS_PER_THREAD_PER_DAY: "1" });
    await dealerTexts(w);
    expect(told(w, DEALER_TEXTED_NEWS.answered(DEALER))).toBe(1);
    // 00:30 UTC on the next UTC day, 19:30 in New York: a new day's news, the thread's cap still full.
    w.h.clock.advanceMinutes(9 * 60 + 30);
    await dealerTexts(w, "Hello?");
    expect(w.h.ambaron.fakeDealerTexts?.sent).toHaveLength(1);
    expect(told(w, DEALER_TEXTED_NEWS.notAnswered(DEALER))).toBe(1);
    expect(told(w, "I asked them")).toBe(1);
  });
});

describe("news held for quiet hours", () => {
  it("of a dealer's text and of a call waits, and goes once when quiet hours end", async () => {
    const w = await world();
    // 02:00 UTC, 21:00 in New York: the buyer's quiet hours.
    w.h.clock.advanceMinutes(11 * 60);
    await dealerTexts(w);
    await finishedCall(w, { outcome: confirmed(true, true) });
    await w.h.ambaron.housekeeping();
    expect((await newsOf(w)).map((row) => [row.kind, row.state])).toEqual([
      ["dealer_texted", "waiting"],
      ["dealer_called", "waiting"],
    ]);
    expect(told(w, "texted back")).toBe(0);
    expect(told(w, "I called")).toBe(0);

    // 14:30 UTC, 09:30 in New York.
    w.h.clock.advanceMinutes(12 * 60 + 30);
    await w.h.ambaron.housekeeping();
    await w.h.ambaron.housekeeping();
    expect((await newsOf(w)).map((row) => row.state)).toEqual(["sent", "sent"]);
    expect(told(w, DEALER_TEXTED_NEWS.answered(DEALER))).toBe(1);
    expect(told(w, DEALER_CALL_NEWS.confirmedWriting(DEALER))).toBe(1);
  });

  it("of a call whose row is gone by then is dropped unsent", async () => {
    const w = await world();
    w.h.clock.advanceMinutes(11 * 60);
    const callId = await finishedCall(w, { outcome: confirmed(true, true) });
    await w.h.ambaron.housekeeping();
    expect((await newsOf(w)).map((row) => [row.kind, row.ref])).toEqual([
      ["dealer_called", callId],
    ]);
    await systemRun(database.db, (tx) => tx.delete(voiceCalls).where(eq(voiceCalls.id, callId)));
    w.h.clock.advanceMinutes(12 * 60 + 30);
    await w.h.ambaron.housekeeping();
    expect(await newsOf(w)).toEqual([]);
    expect(told(w, "I called")).toBe(0);
  });
});

describe("news held for STOP", () => {
  it("waits, is in the buyer's note, and goes once the buyer texts START", async () => {
    const w = await world();
    await w.h.text(w.buyer.phone, "STOP");
    await dealerTexts(w);
    await w.h.ambaron.housekeeping();
    expect(told(w, "texted back")).toBe(0);
    const [row] = await newsOf(w);
    expect(row?.state).toBe("waiting");
    const threads = await systemRun(database.db, (tx) =>
      passThreadsForNote(tx, w.buyer.customerId),
    );
    expect(threads.flatMap((thread) => thread.unsentNews)).toEqual([
      { kind: "dealer_texted", topic: null, state: "waiting" },
    ]);
    // The buyer's own run reads it in the note, in code's words.
    const [thread] = threads;
    if (!thread) throw new Error("no thread in the note");
    expect(dealerForModel(thread, false).not_yet_texted).toEqual([
      "the dealer texted Ambaron's number; its words are kept in the thread and not passed on",
    ]);
    expect(notYetTextedPhrase("dealer_called", null)).toBe(
      "a call to the dealer has ended, and what it came to has not been texted yet",
    );

    w.h.clock.advanceMinutes(5);
    await w.h.text(w.buyer.phone, "START");
    await w.h.ambaron.housekeeping();
    await w.h.ambaron.housekeeping();
    expect(told(w, DEALER_TEXTED_NEWS.answered(DEALER))).toBe(1);
    expect((await newsOf(w)).map((one) => one.state)).toEqual(["sent"]);
  });
});

describe("the news of a call to a dealer", () => {
  it("is recorded once for a call, however often its outcome is handed on", async () => {
    const w = await world();
    const callId = await finishedCall(w, { outcome: confirmed(null, true) });
    await w.h.ambaron.housekeeping();
    // A crash after the news was recorded and before the call was marked handed on.
    await systemRun(database.db, (tx) =>
      tx.update(voiceCalls).set({ outcomeDeliveredAt: null }).where(eq(voiceCalls.id, callId)),
    );
    await w.h.ambaron.housekeeping();
    const rows = await newsOf(w);
    expect(rows.map((row) => [row.kind, row.ref, row.state])).toEqual([
      ["dealer_called", callId, "sent"],
    ]);
    // The dealer answered and said nothing of the car: nothing is said of it.
    expect(told(w, DEALER_CALL_NEWS.answeredWriting(DEALER))).toBe(1);
    expect(told(w, "available")).toBe(0);
  });

  it("says a call refused at its claim was not placed, and nothing of one never approved", async () => {
    const w = await world();
    await finishedCall(w, { status: "refused", refusal: "do_not_call" });
    await finishedCall(w, { status: "refused", refusal: "mobile_number", approved: false });
    await finishedCall(w, { status: "failed", approved: false });
    await finishedCall(w, { outcome: { kind: "asked_not_to_call", transcriptId: null } });
    await w.h.ambaron.housekeeping();
    expect(told(w, DEALER_CALL_NEWS.failed(DEALER, true))).toBe(1);
    expect(told(w, DEALER_CALL_NEWS.askedNotToCall(DEALER))).toBe(1);
    expect(told(w, "take calls from AI")).toBe(0);
    expect((await newsOf(w)).map((row) => row.state)).toEqual(["sent", "sent"]);
  });

  it("counts against the day's news with a dealer's text, as pass news", async () => {
    const w = await world({ PASS_NEWS_PER_DAY: "1" });
    await dealerTexts(w);
    expect(told(w, "texted back")).toBe(1);
    await finishedCall(w, { outcome: confirmed(false, null) });
    await w.h.ambaron.housekeeping();
    const counted = await systemRun(database.db, (tx) =>
      passNewsToday(tx, {
        customerId: w.buyer.customerId,
        timezone: "America/New_York",
        now: w.h.clock.now(),
      }),
    );
    expect(counted).toBe(1);
    expect(told(w, DEALER_CALL_NEWS.sold(DEALER))).toBe(0);
    const [, called] = await newsOf(w);
    expect(called?.state).toBe("waiting");

    // The next day, 10:00 in New York: the call's news goes.
    w.h.clock.advanceMinutes(24 * 60);
    await w.h.ambaron.housekeeping();
    expect(told(w, DEALER_CALL_NEWS.sold(DEALER))).toBe(1);
  });
});

describe("the database", () => {
  it("records news of a text or a call once for its thread and ref, about no email", async () => {
    const w = await world();
    const insert = (values: Partial<typeof dealerNews.$inferInsert>) =>
      systemRun(database.db, (tx) =>
        tx.insert(dealerNews).values({
          customerId: w.buyer.customerId,
          threadId: w.buyer.threadId,
          kind: "dealer_texted",
          ...values,
        }),
      );
    await insert({ ref: "2026-11-13" });
    await expect(insert({ ref: "2026-11-13" })).rejects.toThrow();
    await expect(insert({ ref: null })).rejects.toThrow();
    await expect(insert({ ref: "2026-11-14", emailId: w.buyer.emailId })).rejects.toThrow();
    await expect(
      insert({ kind: "car_gone", ref: "x", emailId: w.buyer.emailId }),
    ).rejects.toThrow();
    const rows = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(dealerNews)
        .where(
          and(eq(dealerNews.threadId, w.buyer.threadId), eq(dealerNews.kind, "dealer_texted")),
        ),
    );
    expect(rows).toHaveLength(1);
  });
});
