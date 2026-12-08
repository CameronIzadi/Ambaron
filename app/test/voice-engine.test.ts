// The voice engine and the shop-call port (docs/voice.md): calls to a simulated shop, placed once,
// only to a number the lookup says is not a mobile, never to a shop on the do-not-call list, inside
// the window, the business day and the caps; reports settle each call's outcome once, and it
// reaches the port's results once. Nothing reaches a network: the placer and the lookup are the
// stand-ins, and every number is in the 555 area code.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { phoneLines, phoneSuppressions, voiceCalls } from "../src/db/schema/reaching.js";
import { systemRun } from "../src/db/scope.js";
import { VoiceEngine, type VoiceSettings } from "../src/voice/engine.js";
import {
  type ShopCallOutcome,
  type ShopCallRequest,
  shopResultsDelivery,
  VoiceShopCaller,
} from "../src/voice/shop-caller.js";
import { SIMULATED_SHOP, SimulatedCalls, type SimulatedScript } from "../src/voice/simulated.js";
import { StandInLineLookup } from "../src/voice/stand-in-lookup.js";
import { CALL_CLOSING } from "../src/voice/wording.js";
import { freshDatabase, harness, newPhone } from "./helpers.js";
import { newNumber } from "./reaching-fixtures.js";

// Housekeeping works across every customer, so each test's world has a database of its own.
let database: Database;
const opened: Database[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((one) => one.close()));
});

const SETTINGS: VoiceSettings = {
  callVoip: false,
  perBusinessPerDay: 5,
  unreachedPerBusinessPerDay: 10,
  perCustomerPerDay: 50,
  dailySpendCents: 100_000,
  maxCallSeconds: 600,
  startHour: 9,
  endHour: 17,
};

async function customer(): Promise<string> {
  const h = harness(database);
  const phone = newPhone();
  await h.text(phone, "hi");
  return (await h.scopeFor(phone)).customerId;
}

async function world(
  options: { settings?: Partial<VoiceSettings>; failDelivery?: () => boolean } = {},
) {
  database = await freshDatabase();
  opened.push(database);
  // 10:00 in New York: inside the business day.
  const clock = new ManualClock("2026-12-08T15:00:00.000Z");
  const placer = new SimulatedCalls({ now: () => clock.now() });
  const lookup = new StandInLineLookup();
  const results: { callId: string; outcome: ShopCallOutcome }[] = [];
  const engine = new VoiceEngine({
    db: database.db,
    clock,
    placer,
    lookup,
    settings: { ...SETTINGS, ...options.settings },
    deliver: async (call, outcome) => {
      if (options.failDelivery?.()) {
        throw new Error("the receiver is down");
      }
      await shopResultsDelivery({
        record: async (callId, shopOutcome) => {
          results.push({ callId, outcome: shopOutcome });
        },
      })(call, outcome);
    },
  });
  const caller = new VoiceShopCaller({
    engine,
    shopNameOf: async () => "Westside Auto Repair",
    callbackNumber: "+15555550100",
  });
  /** A shop at a new number of the given line type, with the given script. */
  const shop = (line: "landline" | "mobile" | "voip" | "unknown", plan?: SimulatedScript) => {
    const phone = newNumber();
    lookup.set(phone, line);
    if (plan) {
      placer.setScript(phone, plan);
    }
    return { phone, shopId: `shop-${randomUUID()}` };
  };
  const request = (
    customerId: string,
    at: { phone: string; shopId: string },
    over: Partial<ShopCallRequest> = {},
  ): ShopCallRequest => ({
    callId: `call-${randomUUID()}`,
    customerId,
    shopId: at.shopId,
    phoneE164: at.phone,
    purpose: "quote",
    vehicle: { year: 2019, make: "Honda", model: "Civic", trim: "EX", mileage: 48_000 },
    job: "front brake pads and rotors",
    firstName: "Maria",
    window: {
      notBefore: new Date(clock.now().getTime() - 60_000).toISOString(),
      notAfter: new Date(clock.now().getTime() + 86_400_000).toISOString(),
    },
    ...over,
  });
  /** Hands every report the simulated provider would send to the engine, in order. */
  const reports = () => placer.drain((report) => engine.report(report));
  return { clock, placer, lookup, engine, caller, results, shop, request, reports };
}

async function callRow(callKey: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(voiceCalls).where(eq(voiceCalls.callKey, callKey)),
  );
  return row;
}

describe("a call to a shop through the port", () => {
  it("is placed once to a landline with the opening and the brief, and its outcome reaches the results once", async () => {
    const w = await world();
    const buyer = await customer();
    const at = w.shop("landline", SIMULATED_SHOP);
    const asked = w.request(buyer, at, { purpose: "book" });
    expect(await w.caller.place(asked)).toEqual({ accepted: true });
    // The same request again places nothing more.
    expect(await w.caller.place(asked)).toEqual({ accepted: true });
    expect(w.placer.placed).toHaveLength(1);
    const brief = w.placer.placed[0]?.brief;
    expect(brief?.opening).toBe(
      "Hi, this is Ambaron, an AI assistant calling for Maria. I'm an AI, not Maria, and this call is transcribed for notes.",
    );
    expect(brief?.businessName).toBe("Westside Auto Repair");
    expect(brief?.closing).toBe(CALL_CLOSING);
    expect(brief?.callbackNumber).toBe("+15555550100");
    expect(brief?.mayShare.join(" ")).not.toContain(buyer);
    expect(w.placer.placed[0]?.maxSeconds).toBe(600);
    await w.reports();
    await w.reports();
    expect(w.results).toEqual([
      {
        callId: asked.callId,
        outcome: expect.objectContaining({ kind: "booked", when: "2026-12-09T09:00:00-05:00" }),
      },
    ]);
    const row = await callRow(asked.callId);
    expect(row).toMatchObject({ status: "ended", outcomeKind: "booked", connected: true });
    expect(row?.outcomeDeliveredAt).not.toBeNull();
  });

  it("quotes the amount the shop said", async () => {
    const w = await world();
    const at = w.shop("landline", { kind: "answers", quotedCents: 32_000, summary: "Quoted." });
    const asked = w.request(await customer(), at);
    await w.caller.place(asked);
    await w.reports();
    expect(w.results[0]?.outcome).toMatchObject({ kind: "quoted", amountCents: 32_000 });
  });

  it("never calls a mobile, a number the lookup cannot place, or a VoIP number while the setting is off", async () => {
    const w = await world();
    const buyer = await customer();
    for (const line of ["mobile", "unknown", "voip"] as const) {
      const answer = await w.caller.place(w.request(buyer, w.shop(line)));
      expect(answer, line).toEqual({ accepted: false, refusal: "mobile_number" });
    }
    const failing = w.shop("landline");
    w.lookup.failing.add(failing.phone);
    expect(await w.caller.place(w.request(buyer, failing))).toEqual({
      accepted: false,
      refusal: "mobile_number",
    });
    expect(w.placer.placed).toHaveLength(0);
    // A VoIP number is called only with VOICE_CALL_VOIP on.
    const voip = await world({ settings: { callVoip: true } });
    expect(await voip.caller.place(voip.request(await customer(), voip.shop("voip")))).toEqual({
      accepted: true,
    });
  });

  it("looks a number up once and keeps the answer", async () => {
    const w = await world();
    const buyer = await customer();
    const at = w.shop("landline");
    await w.caller.place(w.request(buyer, at));
    await w.caller.place(w.request(buyer, at));
    expect(w.lookup.asked.filter((phone) => phone === at.phone)).toHaveLength(1);
    const [stored] = await systemRun(database.db, (tx) =>
      tx.select().from(phoneLines).where(eq(phoneLines.phone, at.phone)),
    );
    expect(stored).toMatchObject({ lineType: "landline", provider: "stand-in" });
  });

  it("puts a shop that asks not to be called on the do-not-call list for every customer", async () => {
    const w = await world();
    const at = w.shop("landline", { kind: "asks_not_to_call" });
    const first = w.request(await customer(), at);
    await w.caller.place(first);
    await w.reports();
    expect(w.results[0]?.outcome).toMatchObject({ kind: "asked_not_to_call" });
    const stops = await systemRun(database.db, (tx) =>
      tx.select().from(phoneSuppressions).where(eq(phoneSuppressions.phone, at.phone)),
    );
    expect(stops.map((stop) => [stop.channel, stop.reason])).toEqual([
      ["call", "asked_not_to_call"],
    ]);
    // Another customer, the same shop at another number: still not called.
    const moved = { ...at, phone: newNumber() };
    w.lookup.set(moved.phone, "landline");
    expect(await w.caller.place(w.request(await customer(), moved))).toEqual({
      accepted: false,
      refusal: "do_not_call",
    });
  });

  it("ends a call a shop refuses as an AI's, records it, and does not call that shop again", async () => {
    const w = await world();
    const at = w.shop("landline", { kind: "refuses_ai" });
    await w.caller.place(w.request(await customer(), at));
    await w.reports();
    expect(w.results[0]?.outcome).toMatchObject({ kind: "refused_ai" });
    expect(await w.caller.place(w.request(await customer(), at))).toEqual({
      accepted: false,
      refusal: "do_not_call",
    });
  });

  it("caps calls that reached a business at five a day, and those that reached no one at ten", async () => {
    const w = await world();
    const buyer = await customer();
    const at = w.shop("landline", { kind: "no_answer" });
    for (let n = 0; n < 10; n++) {
      expect(await w.caller.place(w.request(buyer, at)), `unreached ${n}`).toEqual({
        accepted: true,
      });
      await w.reports();
    }
    expect(await w.caller.place(w.request(buyer, at))).toEqual({
      accepted: false,
      refusal: "cap_reached",
    });
    const reached = w.shop("landline", SIMULATED_SHOP);
    for (let n = 0; n < 5; n++) {
      expect(await w.caller.place(w.request(buyer, reached))).toEqual({ accepted: true });
      await w.reports();
    }
    expect(await w.caller.place(w.request(buyer, reached))).toEqual({
      accepted: false,
      refusal: "cap_reached",
    });
    // A day later the business may be called again.
    w.clock.advanceMinutes(24 * 60 + 1);
    expect(await w.caller.place(w.request(buyer, reached))).toEqual({ accepted: true });
  });

  it("caps a customer's calls and what all calls of a day cost", async () => {
    const perCustomer = await world({ settings: { perCustomerPerDay: 1 } });
    const buyer = await customer();
    expect(
      await perCustomer.caller.place(perCustomer.request(buyer, perCustomer.shop("landline"))),
    ).toEqual({
      accepted: true,
    });
    expect(
      await perCustomer.caller.place(perCustomer.request(buyer, perCustomer.shop("landline"))),
    ).toEqual({
      accepted: false,
      refusal: "cap_reached",
    });
    // A spend cap below one call's longest cost: recorded, then refused when it would be placed.
    const spend = await world({ settings: { dailySpendCents: 1 } });
    const asked = spend.request(await customer(), spend.shop("landline"));
    expect(await spend.caller.place(asked)).toEqual({ accepted: true });
    expect(spend.placer.placed).toHaveLength(0);
    expect(await callRow(asked.callId)).toMatchObject({
      status: "refused",
      refusal: "cap_reached",
    });
    expect(spend.results[0]?.outcome).toMatchObject({ kind: "failed" });
  });

  it("refuses a window that has passed, and places a call outside the business day only once it opens", async () => {
    const w = await world();
    const buyer = await customer();
    const at = w.shop("landline");
    const late = w.request(buyer, at, {
      window: { notBefore: "2026-12-01T15:00:00.000Z", notAfter: "2026-12-02T15:00:00.000Z" },
    });
    expect(await w.caller.place(late)).toEqual({ accepted: false, refusal: "outside_window" });
    // 18:00 in New York: after the business day.
    w.clock.advanceMinutes(8 * 60);
    const evening = w.request(buyer, at);
    expect(await w.caller.place(evening)).toEqual({ accepted: true });
    expect(w.placer.placed).toHaveLength(0);
    expect(await w.engine.housekeeping()).toMatchObject({ placed: 0 });
    // 10:00 the next morning.
    w.clock.advanceMinutes(16 * 60);
    expect(await w.engine.housekeeping()).toMatchObject({ placed: 1 });
    expect(await w.engine.housekeeping()).toMatchObject({ placed: 0 });
    expect(w.placer.placed).toHaveLength(1);
  });

  it("hands on a provider's refusal as failed, and never places an unknown call again", async () => {
    const w = await world();
    const buyer = await customer();
    const refused = w.request(buyer, w.shop("landline", { kind: "refused" }));
    await w.caller.place(refused);
    expect(w.results.at(-1)).toMatchObject({ callId: refused.callId, outcome: { kind: "failed" } });
    expect(await callRow(refused.callId)).toMatchObject({ status: "failed" });

    // The answer never came, but the call happened: its reports find it by its key.
    const lost = w.request(buyer, w.shop("landline", { kind: "unknown" }));
    expect(await w.caller.place(lost)).toEqual({ accepted: true });
    expect(await callRow(lost.callId)).toMatchObject({ status: "unknown" });
    await w.engine.housekeeping();
    expect(w.placer.placed.filter((call) => call.callKey === lost.callId)).toHaveLength(1);
    await w.reports();
    expect(await callRow(lost.callId)).toMatchObject({ status: "ended" });

    // No report at all: after two hours it is handed on as failed, never placed again.
    const silent = w.request(buyer, w.shop("landline", { kind: "unknown" }));
    await w.caller.place(silent);
    w.placer.drain(() => undefined);
    w.clock.advanceMinutes(121);
    await w.engine.housekeeping();
    expect(w.results.at(-1)).toMatchObject({
      callId: silent.callId,
      outcome: { kind: "failed", cause: "not known whether the call was placed" },
    });
  });

  it("hands an outcome on again when the receiver failed the first time", async () => {
    let down = true;
    const w = await world({ failDelivery: () => down });
    const asked = w.request(await customer(), w.shop("landline", SIMULATED_SHOP));
    await w.caller.place(asked);
    await w.reports();
    expect(w.results).toHaveLength(0);
    expect((await callRow(asked.callId))?.outcomeDeliveredAt).toBeNull();
    down = false;
    expect(await w.engine.housekeeping()).toMatchObject({ handed: 1 });
    expect(await w.engine.housekeeping()).toMatchObject({ handed: 0 });
    expect(w.results).toHaveLength(1);
  });

  it("refuses every call while no provider or no lookup is connected", async () => {
    const w = await world();
    const engine = new VoiceEngine({ db: database.db, clock: w.clock, settings: SETTINGS });
    const caller = new VoiceShopCaller({
      engine,
      shopNameOf: async () => "Westside Auto Repair",
      callbackNumber: "+15555550100",
    });
    expect(await caller.place(w.request(await customer(), w.shop("landline")))).toEqual({
      accepted: false,
      refusal: "not_configured",
    });
  });
});
