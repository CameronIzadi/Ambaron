// A call to a dealer for a Buying Pass through the whole app, with VOICE and LINE_LOOKUP on their
// stand-ins (docs/voice.md, "A call for the pass"): the model offers it with call_dealer, the buyer
// is shown whom it calls, what it asks and what it shares, their YES places it on the simulated
// provider, and its outcome reaches the buyer as code's news. Nothing reaches a network.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import type { Database } from "../src/db/client.js";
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
    dealerOutreach: { mayContact: async () => true },
  });
}

/** A buyer with a live pass, an open thread whose first email has gone, and the dealer's sales line. */
async function ready(h: Harness, options: { emailed?: boolean } = {}) {
  const buyer = await dealerBuyer(h, database);
  await finishEvent(database, buyer.eventId);
  const phone = newNumber();
  await systemRun(database.db, async (tx) => {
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
      "I'll say I'm an AI calling for you and that the call is transcribed.",
    );
    expect(question).toContain(
      "Ambaron can't agree a price on the phone or give out the buyer's name or number.",
    );
    expect(question).toContain("Reply YES to place the call, or NO.");
    expect(h.ambaron.fakeCalls?.placed ?? []).toHaveLength(0);

    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "YES");
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(
      CALL_ANSWERS.placing("Coral Springs Honda"),
    );
    const placed = h.ambaron.fakeCalls?.placed ?? [];
    expect(placed).toHaveLength(1);
    expect(placed[0]?.to).toBe(phone);
    expect(placed[0]?.brief.opening).toContain("an AI assistant calling for a car buyer");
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
      DEALER_CALL_NEWS.refused("Coral Springs Honda"),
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
