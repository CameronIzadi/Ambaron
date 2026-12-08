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
import {
  CENTS_PER_MINUTE_CEILING_DEFAULT,
  maxCostCents,
  outcomeOf,
  VoiceEngine,
  type VoiceSettings,
} from "../src/voice/engine.js";
import type { CallAnalysis, CallReport } from "../src/voice/provider.js";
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
  lineFreshHours: 24,
  centsPerMinuteCeiling: 31,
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

/** A report of the provider's, as the Retell reader would give it, for one stage of one call. */
function reportFor(
  callKey: string | null,
  providerCallId: string,
  over: Partial<CallReport> = {},
): CallReport {
  return {
    providerCallId,
    callKey,
    stage: "analyzed",
    connected: true,
    ending: "answered",
    durationSeconds: 60,
    costCents: 20,
    analysis: null,
    transcriptId: null,
    ...over,
  };
}

const ANALYSIS: CallAnalysis = {
  refusedAi: false,
  askedNotToCall: false,
  wrongNumber: false,
  closed: false,
  quotedCents: null,
  bookedFor: null,
  carAvailable: null,
  writtenQuoteAgreed: null,
  summary: "",
};

describe("the line type a call is placed on", () => {
  it("is looked up again once the stored reading is older than the setting, and a mobile found then is not called", async () => {
    const w = await world();
    const buyer = await customer();
    const at = w.shop("landline");
    expect(await w.caller.place(w.request(buyer, at))).toEqual({ accepted: true });
    // Ported to a mobile since: a reading 25 hours old is no reading.
    w.lookup.set(at.phone, "mobile");
    w.clock.advanceMinutes(25 * 60);
    expect(await w.caller.place(w.request(buyer, at))).toEqual({
      accepted: false,
      refusal: "mobile_number",
    });
    expect(w.lookup.asked.filter((phone) => phone === at.phone)).toHaveLength(2);
  });

  it("is looked up again when the stored reading is another lookup's", async () => {
    const w = await world();
    const at = w.shop("mobile");
    // A stand-in's "landline" would be read; another provider's is not.
    await systemRun(database.db, (tx) =>
      tx.insert(phoneLines).values({
        phone: at.phone,
        lineType: "landline",
        provider: "telnyx",
        checkedAt: w.clock.now(),
      }),
    );
    expect(await w.caller.place(w.request(await customer(), at))).toEqual({
      accepted: false,
      refusal: "mobile_number",
    });
    expect(w.lookup.asked).toContain(at.phone);
    expect(w.placer.placed).toHaveLength(0);
  });

  it("is looked up again before a call recorded earlier is placed, and a mobile found then is refused", async () => {
    const w = await world({ settings: { lineFreshHours: 1 } });
    const at = w.shop("landline");
    // 18:00 in New York: recorded now, placed when the business day opens.
    w.clock.advanceMinutes(8 * 60);
    const evening = w.request(await customer(), at);
    expect(await w.caller.place(evening)).toEqual({ accepted: true });
    w.lookup.set(at.phone, "mobile");
    w.clock.advanceMinutes(16 * 60);
    expect(await w.engine.housekeeping()).toMatchObject({ placed: 0 });
    expect(w.placer.placed).toHaveLength(0);
    expect(await callRow(evening.callId)).toMatchObject({
      status: "refused",
      refusal: "mobile_number",
    });
    expect(w.results.at(-1)).toMatchObject({
      callId: evening.callId,
      outcome: { kind: "failed", cause: "refused: mobile_number" },
    });
  });
});

describe("the claim", () => {
  it("places a call once when several workers claim it at the same moment", async () => {
    const w = await world();
    const at = w.shop("landline", SIMULATED_SHOP);
    w.clock.advanceMinutes(8 * 60);
    const evening = w.request(await customer(), at);
    await w.caller.place(evening);
    w.clock.advanceMinutes(16 * 60);
    const id = (await callRow(evening.callId))?.id ?? "";
    const [a, b, c, swept] = await Promise.all([
      w.engine.place(id),
      w.engine.place(id),
      w.engine.place(id),
      w.engine.housekeeping(),
    ]);
    expect([a, b, c].filter((answer) => answer === "placed").length + swept.placed).toBe(1);
    expect(w.placer.placed).toHaveLength(1);
    const row = await callRow(evening.callId);
    expect(row).toMatchObject({ status: "placed" });
    expect(row?.claimedAt).toEqual(w.clock.now());
  });
});

describe("the day's caps and spend", () => {
  it("count a call from its claim, so one recorded yesterday and placed today is today's", async () => {
    const w = await world({ settings: { perCustomerPerDay: 1 } });
    const buyer = await customer();
    const at = w.shop("landline", SIMULATED_SHOP);
    // Recorded at 10:00 to go after 09:00 the next morning.
    const tomorrow = w.request(buyer, at, {
      window: {
        notBefore: new Date(w.clock.now().getTime() + 23 * 3_600_000).toISOString(),
        notAfter: new Date(w.clock.now().getTime() + 48 * 3_600_000).toISOString(),
      },
    });
    expect(await w.caller.place(tomorrow)).toEqual({ accepted: true });
    w.clock.advanceMinutes(23 * 60 + 1);
    expect(await w.engine.housekeeping()).toMatchObject({ placed: 1 });
    await w.reports();
    expect(await callRow(tomorrow.callId)).toMatchObject({ status: "ended" });
    // 25 hours after it was recorded, two after it was placed: still today's.
    w.clock.advanceMinutes(2 * 60);
    expect(await w.caller.place(w.request(buyer, w.shop("landline")))).toEqual({
      accepted: false,
      refusal: "cap_reached",
    });
  });

  it("reserve each call on its way at the per-minute ceiling the setting names", async () => {
    // 600 seconds at 31 cents a minute is 310 cents: a cap of 310 lets one call go at a time.
    const tight = await world({ settings: { dailySpendCents: 310 } });
    const buyer = await customer();
    const first = tight.request(buyer, tight.shop("landline", SIMULATED_SHOP));
    const second = tight.request(buyer, tight.shop("landline", SIMULATED_SHOP));
    await tight.caller.place(first);
    await tight.caller.place(second);
    expect(tight.placer.placed.map((call) => call.callKey)).toEqual([first.callId]);
    expect(await callRow(second.callId)).toMatchObject({
      status: "refused",
      refusal: "cap_reached",
    });
    // At a ceiling of 15 cents a minute (150 cents a call), the same cap lets both go.
    const cheap = await world({ settings: { dailySpendCents: 310, centsPerMinuteCeiling: 15 } });
    const other = await customer();
    await cheap.caller.place(cheap.request(other, cheap.shop("landline", SIMULATED_SHOP)));
    await cheap.caller.place(cheap.request(other, cheap.shop("landline", SIMULATED_SHOP)));
    expect(cheap.placer.placed).toHaveLength(2);
  });

  it("works out a call's longest cost from the seconds and the ceiling, rounded up", () => {
    expect(maxCostCents(600, CENTS_PER_MINUTE_CEILING_DEFAULT)).toBe(310);
    expect(maxCostCents(90, 31)).toBe(47);
  });
});

describe("a report", () => {
  it("reads a stop the business asked for before anything else, analysis or none", () => {
    const stop = reportFor("k", "p", { ending: "asked_not_to_call", analysis: null });
    expect(outcomeOf("quote", stop)).toMatchObject({ kind: "asked_not_to_call" });
    // An analysis that says nothing of it: the ending still does.
    expect(outcomeOf("quote", { ...stop, analysis: { ...ANALYSIS } })).toMatchObject({
      kind: "asked_not_to_call",
    });
    expect(
      outcomeOf("quote", reportFor("k", "p", { analysis: { ...ANALYSIS, askedNotToCall: true } })),
    ).toMatchObject({ kind: "asked_not_to_call" });
  });

  it("records a stop that comes after the call has its outcome, for every customer", async () => {
    const w = await world();
    const at = w.shop("landline", { kind: "no_answer" });
    const asked = w.request(await customer(), at);
    await w.caller.place(asked);
    await w.reports();
    const row = await callRow(asked.callId);
    expect(row).toMatchObject({ status: "ended", outcomeKind: "no_answer" });
    await w.engine.report(
      reportFor(asked.callId, row?.providerCallId ?? "", {
        analysis: { ...ANALYSIS, askedNotToCall: true },
      }),
    );
    // The call keeps its outcome; the stop is recorded.
    expect(await callRow(asked.callId)).toMatchObject({
      status: "ended",
      outcomeKind: "no_answer",
    });
    expect(await w.caller.place(w.request(await customer(), at))).toEqual({
      accepted: false,
      refusal: "do_not_call",
    });
  });

  it("changes nothing when it names another call of the provider's under this call's key", async () => {
    const w = await world();
    const at = w.shop("landline", SIMULATED_SHOP);
    const asked = w.request(await customer(), at);
    await w.caller.place(asked);
    const before = await callRow(asked.callId);
    expect(before).toMatchObject({ status: "placed" });
    await w.engine.report(
      reportFor(asked.callId, "call_someone_else", {
        ending: "asked_not_to_call",
        analysis: { ...ANALYSIS, askedNotToCall: true },
      }),
    );
    expect(await callRow(asked.callId)).toEqual(before);
    const stops = await systemRun(database.db, (tx) =>
      tx.select().from(phoneSuppressions).where(eq(phoneSuppressions.phone, at.phone)),
    );
    expect(stops).toEqual([]);
    expect(w.results).toEqual([]);
  });

  it("is applied to no call that has not gone to the provider", async () => {
    const w = await world();
    w.clock.advanceMinutes(8 * 60);
    const evening = w.request(await customer(), w.shop("landline"));
    await w.caller.place(evening);
    await w.engine.report(reportFor(evening.callId, "call_x", { analysis: { ...ANALYSIS } }));
    expect(await callRow(evening.callId)).toMatchObject({
      status: "approved",
      providerCallId: null,
    });
  });
});

describe("housekeeping of calls no answer settled", () => {
  it("marks unknown a call whose claim's worker stalled, then ends it two hours after the claim", async () => {
    const w = await world();
    w.clock.advanceMinutes(8 * 60);
    const evening = w.request(await customer(), w.shop("landline"));
    await w.caller.place(evening);
    w.clock.advanceMinutes(16 * 60);
    // A worker claimed it and then stopped before the provider's answer was recorded.
    await systemRun(database.db, (tx) =>
      tx
        .update(voiceCalls)
        .set({ status: "placing", provider: "stand-in", claimedAt: w.clock.now() })
        .where(eq(voiceCalls.callKey, evening.callId)),
    );
    w.clock.advanceMinutes(4);
    await w.engine.housekeeping();
    expect(await callRow(evening.callId)).toMatchObject({ status: "placing" });
    w.clock.advanceMinutes(2);
    await w.engine.housekeeping();
    expect(await callRow(evening.callId)).toMatchObject({ status: "unknown" });
    expect(w.placer.placed).toHaveLength(0);
    w.clock.advanceMinutes(2 * 60 - 7);
    expect(await w.engine.housekeeping()).toMatchObject({ settled: 0 });
    w.clock.advanceMinutes(2);
    expect(await w.engine.housekeeping()).toMatchObject({ settled: 1 });
    expect(w.results.at(-1)).toMatchObject({
      callId: evening.callId,
      outcome: { kind: "failed", cause: "not known whether the call was placed" },
    });
  });

  it("ends a placed call no report settled two hours after its claim", async () => {
    const w = await world();
    const asked = w.request(await customer(), w.shop("landline", SIMULATED_SHOP));
    await w.caller.place(asked);
    w.placer.drain(() => undefined);
    w.clock.advanceMinutes(119);
    expect(await w.engine.housekeeping()).toMatchObject({ settled: 0 });
    expect(await callRow(asked.callId)).toMatchObject({ status: "placed" });
    w.clock.advanceMinutes(2);
    expect(await w.engine.housekeeping()).toMatchObject({ settled: 1 });
    expect(await callRow(asked.callId)).toMatchObject({ status: "ended", outcomeKind: "failed" });
    expect(w.results.at(-1)).toMatchObject({
      callId: asked.callId,
      outcome: { kind: "failed", cause: "no report of the call came" },
    });
  });
});
