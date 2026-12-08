// A call to a dealer for a Buying Pass through the whole app, with VOICE and LINE_LOOKUP on their
// stand-ins (docs/voice.md, "A call for the pass"): the model offers it with call_dealer, the buyer
// is shown whom it calls, what it asks and what it shares, their YES places it on the simulated
// provider, and its outcome reaches the buyer as code's news. Nothing reaches a network.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import type { Database } from "../src/db/client.js";
import { dealerEmails } from "../src/db/schema/pass.js";
import { dealerPhones, phoneSuppressions, voiceCalls } from "../src/db/schema/reaching.js";
import { actions } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { DEALER_CALL_NEWS } from "../src/dealers/news-wording.js";
import { FIRST_CALL_REFUSED } from "../src/reaching/first-call.js";
import { CALL_ANSWERS, formatPhone } from "../src/reaching/wording.js";
import { script } from "../src/voice/simulated.js";
import { dealerBuyer, finishEvent } from "./dealer-run-fixtures.js";
import { byBuyerText, freshDatabase, type Harness, harness } from "./helpers.js";
import { newNumber } from "./reaching-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

let next: { name: string; args: Record<string, unknown> } | undefined;
const outputs: unknown[] = [];
const scripted = byBuyerText({}, (_request, seen) => {
  if (seen.length > 0) {
    outputs.push(...seen);
    return undefined;
  }
  return next
    ? [call(next.name, next.args)]
    : [call("reply_to_customer", { text: "hi", finished: true })];
});

function app(): Harness {
  return harness(database, {
    script: scripted,
    settings: {
      DEALER_EMAIL: "stand-in",
      VOICE: "stand-in",
      LINE_LOOKUP: "stand-in",
      VOICE_CALLBACK_NUMBER: "+13055550100",
    },
    dealerOutreach: { mayContact: async () => contactable },
  });
}

/** Whether the pass allows outreach, as the dealer channel's seam answers; a test may end it. */
let contactable = true;
afterEach(() => {
  contactable = true;
});

/** A buyer with a live pass, an open thread whose first email has gone, and the dealer's sales line. */
async function ready(h: Harness, options: { emailed?: boolean } = {}) {
  const buyer = await dealerBuyer(h, database);
  await finishEvent(database, buyer.eventId);
  const phone = newNumber();
  await systemRun(database.db, async (tx) => {
    // The fixture's email from the dealer came before the call is offered, on the harness's clock
    // (its row took the database's own time, which the check would read as later).
    await tx
      .update(dealerEmails)
      .set({ createdAt: new Date(h.clock.now().getTime() - 60_000) })
      .where(eq(dealerEmails.threadId, buyer.threadId));
    await tx.insert(dealerPhones).values({
      dealerId: buyer.dealerId,
      phone,
      purpose: "sales",
      source: "site",
      sourceUrl: "https://dealer.example/contact",
    });
    if (options.emailed !== false) {
      await tx.insert(actions).values({
        customerId: buyer.customerId,
        kind: "email.send",
        idempotencyKey: `first-email-${randomUUID()}`,
        payload: { threadId: buyer.threadId, subject: "s", text: "t" },
        status: "sent",
        policyReason: "the first email of a test's thread",
      });
    }
  });
  h.ambaron.fakeLineLookup?.set(phone, "landline");
  return { buyer, phone };
}

async function offer(h: Harness, phone: string, threadId: string): Promise<string> {
  next = { name: "call_dealer", args: { thread: threadId } };
  await h.text(phone, "can you call them?");
  next = undefined;
  return h.messaging.bodies(phone).at(-1) ?? "";
}

describe("a call to a dealer, through the app", () => {
  it("is shown to the buyer, placed on their YES, and its outcome told as news", async () => {
    const h = app();
    const { buyer, phone } = await ready(h);
    h.ambaron.fakeCalls?.setScript(phone, script.carAvailable(true, true));

    const question = await offer(h, buyer.phone, buyer.threadId);
    expect(question).toContain(`I can call Coral Springs Honda at ${formatPhone(phone)} for you.`);
    expect(question).toContain(
      "I'll say up front that I'm an AI assistant and that the call is recorded.",
    );
    expect(question).toContain(
      "- I can't agree to a price over the phone or share the buyer's name or number.",
    );
    expect(question).toContain("Reply YES to place the call, or NO.");
    // Every question the call asks, as stored, under "What I'll ask:".
    const [stored] = await systemRun(database.db, (tx) =>
      tx.select().from(voiceCalls).where(eq(voiceCalls.threadId, buyer.threadId)),
    );
    const questions = (stored?.brief as { questions?: string[] } | undefined)?.questions ?? [];
    expect(questions.length).toBeGreaterThan(0);
    expect(question).toContain(`What I'll ask:\n${questions.map((q) => `- ${q}`).join("\n")}`);
    // Every line it may share, as stored, one a line under "What I can tell them:".
    const shares = (stored?.brief as { mayShare?: string[] } | undefined)?.mayShare ?? [];
    expect(shares.length).toBeGreaterThan(0);
    expect(question).toContain(
      `What I can tell them:\n${shares.map((line) => `- ${line}`).join("\n")}`,
    );
    expect(h.ambaron.fakeCalls?.placed ?? []).toHaveLength(0);

    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "YES");
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(
      CALL_ANSWERS.placing("Coral Springs Honda"),
    );
    const placed = h.ambaron.fakeCalls?.placed ?? [];
    expect(placed).toHaveLength(1);
    expect(placed[0]?.to).toBe(phone);
    expect(placed[0]?.brief.opening).toContain("an AI assistant calling on behalf of a car buyer");
    expect(JSON.stringify(placed[0]?.brief)).not.toContain(buyer.phone);

    await h.ambaron.housekeeping();
    const [row] = await systemRun(database.db, (tx) =>
      tx.select().from(voiceCalls).where(eq(voiceCalls.threadId, buyer.threadId)),
    );
    expect(row?.status).toBe("ended");
    expect(row?.outcomeDeliveredAt).not.toBeNull();
    expect(h.messaging.bodies(buyer.phone)).toContain(
      DEALER_CALL_NEWS.confirmedWriting("Coral Springs Honda"),
    );
  });

  it("a NO places nothing", async () => {
    const h = app();
    const { buyer } = await ready(h);
    await offer(h, buyer.phone, buyer.threadId);
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "no");
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(CALL_ANSWERS.no("Coral Springs Honda"));
    expect(h.ambaron.fakeCalls?.placed ?? []).toHaveLength(0);
    const [row] = await systemRun(database.db, (tx) =>
      tx.select().from(voiceCalls).where(eq(voiceCalls.threadId, buyer.threadId)),
    );
    expect(row?.status).toBe("failed");
  });

  it("is not offered before the first email has gone, nor to a mobile", async () => {
    const h = app();
    const early = await ready(h, { emailed: false });
    await offer(h, early.buyer.phone, early.buyer.threadId);
    expect(JSON.stringify(outputs)).toContain(FIRST_CALL_REFUSED.noEmail);

    const mobile = await ready(h);
    h.ambaron.fakeLineLookup?.set(mobile.phone, "mobile");
    await offer(h, mobile.buyer.phone, mobile.buyer.threadId);
    expect(JSON.stringify(outputs)).toContain(FIRST_CALL_REFUSED.mobile_number);
    expect(h.ambaron.fakeCalls?.placed ?? []).toHaveLength(0);
  });

  it("a dealer that refuses an AI is told so, and never called again by anyone's request", async () => {
    const h = app();
    const { buyer, phone } = await ready(h);
    h.ambaron.fakeCalls?.setScript(phone, { kind: "refuses_ai" });
    await offer(h, buyer.phone, buyer.threadId);
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "yes");
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(buyer.phone)).toContain(
      DEALER_CALL_NEWS.refused("Coral Springs Honda", true),
    );
    const stops = await systemRun(database.db, (tx) =>
      tx.select().from(phoneSuppressions).where(eq(phoneSuppressions.phone, phone)),
    );
    expect(stops.some((stop) => stop.channel === "call")).toBe(true);
  });

  it("a YES outside the business day is answered once, and housekeeping places the call when they open", async () => {
    const h = app();
    const { buyer, phone } = await ready(h);
    await offer(h, buyer.phone, buyer.threadId);
    // 15:00 UTC is 10:00 in New York; ten hours on is 20:00, after the business day.
    h.clock.advanceMinutes(600);
    await h.text(buyer.phone, "YES");
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(CALL_ANSWERS.later("Coral Springs Honda"));
    expect(h.ambaron.fakeCalls?.placed ?? []).toHaveLength(0);
    await h.ambaron.housekeeping();
    expect(h.ambaron.fakeCalls?.placed ?? []).toHaveLength(0);
    // The next morning, 10:00 in New York.
    h.clock.advanceMinutes(14 * 60);
    await h.ambaron.housekeeping();
    expect(h.ambaron.fakeCalls?.placed.map((one) => one.to)).toEqual([phone]);
  });
});

/** An answer from the dealer in the buyer's thread, stored at the harness's time now. */
async function dealerWritesAgain(h: Harness, buyer: { customerId: string; threadId: string }) {
  await systemRun(database.db, (tx) =>
    tx.insert(dealerEmails).values({
      customerId: buyer.customerId,
      threadId: buyer.threadId,
      direction: "in",
      fromAddress: "sales@dealer.example",
      toAddress: "q-test@deals.ambaron.example",
      subject: "Re: your request",
      text: "Our price is on the Desk.",
      // A row of the Desk, where a dealership types its quote: the one kind a test can store
      // without an event of the router's, and an answer from the dealer all the same.
      via: "desk",
      senderMatches: true,
      afterClose: false,
      createdAt: h.clock.now(),
    }),
  );
}

async function callOf(threadId: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(voiceCalls).where(eq(voiceCalls.threadId, threadId)),
  );
  return row;
}

describe("a call to a dealer that no longer stands", () => {
  it("is not approved at the YES when the dealer wrote again after the buyer was asked", async () => {
    const h = app();
    const { buyer } = await ready(h);
    await offer(h, buyer.phone, buyer.threadId);
    h.clock.advanceMinutes(1);
    await dealerWritesAgain(h, buyer);
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "YES");
    expect(h.ambaron.fakeCalls?.placed ?? []).toHaveLength(0);
    expect(await callOf(buyer.threadId)).toMatchObject({
      status: "refused",
      refusal: "no_longer_stands",
    });
    // The dealership wrote since the call was recorded: the buyer is told it replied.
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(
      CALL_ANSWERS.dealerReplied("Coral Springs Honda"),
    );
  });

  it("is not placed when the pass stops allowing outreach between the YES and the claim, and the buyer is told something changed", async () => {
    const h = app();
    const { buyer } = await ready(h);
    await offer(h, buyer.phone, buyer.threadId);
    // The YES approves the call; the pass ends before its claim, which asks again.
    const engine = h.ambaron.voiceEngine;
    const place = engine.place.bind(engine);
    engine.place = async (callId) => {
      contactable = false;
      return place(callId);
    };
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "YES");
    expect(h.ambaron.fakeCalls?.placed ?? []).toHaveLength(0);
    expect(await callOf(buyer.threadId)).toMatchObject({
      status: "refused",
      refusal: "no_longer_stands",
    });
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(
      CALL_ANSWERS.changed("Coral Springs Honda"),
    );
  });

  it("is not placed in the morning when the dealer wrote again after a YES outside the business day", async () => {
    const h = app();
    const { buyer } = await ready(h);
    await offer(h, buyer.phone, buyer.threadId);
    // 20:00 in New York: approved, waiting for the business day.
    h.clock.advanceMinutes(600);
    await h.text(buyer.phone, "YES");
    expect(await callOf(buyer.threadId)).toMatchObject({ status: "approved" });
    h.clock.advanceMinutes(60);
    await dealerWritesAgain(h, buyer);
    h.clock.advanceMinutes(13 * 60);
    await h.ambaron.housekeeping();
    expect(h.ambaron.fakeCalls?.placed ?? []).toHaveLength(0);
    expect(await callOf(buyer.threadId)).toMatchObject({
      status: "refused",
      refusal: "no_longer_stands",
    });
  });

  it("is shown with the number and questions first recorded when a second try finds the dealer's number changed", async () => {
    const h = app();
    const { buyer, phone } = await ready(h);
    const earlier = newNumber();
    h.ambaron.fakeLineLookup?.set(earlier, "landline");
    const engine = h.ambaron.voiceEngine;
    const record = engine.record.bind(engine);
    engine.record = async (request) => {
      // An earlier try of the same event recorded the call while the dealer's number was another.
      await record({ ...request, phone: earlier });
      return record(request);
    };
    const question = await offer(h, buyer.phone, buyer.threadId);
    expect(question).toContain(
      `I can call Coral Springs Honda at ${formatPhone(earlier)} for you.`,
    );
    expect(question).not.toContain(formatPhone(phone));
    expect((await callOf(buyer.threadId))?.phone).toBe(earlier);
  });
});
