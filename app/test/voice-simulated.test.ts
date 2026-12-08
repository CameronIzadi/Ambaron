// The voice engine's stand-in and its scripted businesses (src/voice/simulated.ts; docs/voice.md,
// "The simulated shop and dealer"). Every number is made up.

import { describe, expect, it } from "vitest";
import { DefiniteFailure } from "../src/channels/types.js";
import type { CallReport, OutgoingCall } from "../src/voice/provider.js";
import { RetellReports } from "../src/voice/retell-inbound.js";
import {
  SIMULATED_DEALER,
  SIMULATED_SHOP,
  SimulatedCalls,
  type SimulatedScript,
  script,
} from "../src/voice/simulated.js";

const NOW = new Date("2026-12-08T15:00:00.000Z");
const TO = "+13055550123";

function call(callKey = "key_00001", to = TO): OutgoingCall {
  return {
    callKey,
    to,
    maxSeconds: 600,
    brief: {
      opening: "Hi, this is Ambaron, an AI assistant calling for a customer.",
      businessName: "Example Auto Repair",
      purpose: "A price for brake pads.",
      mayShare: [],
      questions: ["What would it cost?"],
      closing: "Goodbye.",
      voicemail: null,
      callbackNumber: "+15553330000",
    },
  };
}

async function reportsFor(plan: SimulatedScript): Promise<CallReport[]> {
  const calls = new SimulatedCalls({ scripts: { [TO]: plan }, now: () => NOW });
  await calls.place(call());
  const reports: CallReport[] = [];
  await calls.drain((report) => {
    reports.push(report);
  });
  return reports;
}

describe("SimulatedCalls", () => {
  it("is the stand-in", () => {
    expect(new SimulatedCalls().name).toBe("stand-in");
  });

  it("places one call for a key and answers the same id again, queuing nothing more", async () => {
    const calls = new SimulatedCalls({ now: () => NOW });
    const first = await calls.place(call("key_00001"));
    const again = await calls.place(call("key_00001"));
    const other = await calls.place(call("key_00002"));
    expect(again).toEqual(first);
    expect(other.providerCallId).not.toBe(first.providerCallId);
    expect(calls.placed).toHaveLength(2);
    expect(calls.pending).toBe(6);
  });

  it("refuses a key not in our shape before placing anything", async () => {
    const calls = new SimulatedCalls();
    await expect(calls.place(call("abc"))).rejects.toBeInstanceOf(DefiniteFailure);
    expect(calls.placed).toHaveLength(0);
  });

  it("a refused script throws a DefiniteFailure and queues nothing", async () => {
    const calls = new SimulatedCalls({ scripts: { [TO]: { kind: "refused" } } });
    const error = await calls.place(call()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DefiniteFailure);
    expect((error as DefiniteFailure).failureCode).toBe("provider_refused");
    expect(calls.pending).toBe(0);
  });

  it("an unknown script throws an unknown outcome, and the call still reports with its key", async () => {
    const calls = new SimulatedCalls({ scripts: { [TO]: { kind: "unknown" } }, now: () => NOW });
    const error = await calls.place(call()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DefiniteFailure);
    const reports: CallReport[] = [];
    await calls.drain((report) => {
      reports.push(report);
    });
    expect(reports.map((r) => [r.stage, r.callKey])).toEqual([
      ["started", "key_00001"],
      ["ended", "key_00001"],
      ["analyzed", "key_00001"],
    ]);
  });

  it("drain hands each report once, in order", async () => {
    const calls = new SimulatedCalls({ now: () => NOW });
    await calls.place(call());
    expect(await calls.drain(() => {})).toBe(3);
    expect(await calls.drain(() => {})).toBe(0);
  });

  it("drainSigned hands bodies that Retell's reader takes as signed", async () => {
    const calls = new SimulatedCalls({ scripts: { [TO]: SIMULATED_SHOP }, now: () => NOW });
    await calls.place(call());
    const reader = new RetellReports({ apiKey: "key_made_up" });
    const read: (CallReport | undefined)[] = [];
    await calls.drainSigned("key_made_up", async ({ rawBody, signature }) => {
      read.push(
        await reader.read({
          rawBody: new TextEncoder().encode(rawBody),
          headers: new Headers({ "X-Retell-Signature": signature }),
          now: NOW,
        }),
      );
    });
    expect(read.map((r) => r?.stage)).toEqual(["started", "ended", "analyzed"]);
    expect(read[2]?.analysis?.quotedCents).toBe(18_950);
  });

  it("uses a script set later, and the default for a number with none", async () => {
    const calls = new SimulatedCalls({ otherwise: { kind: "busy" }, now: () => NOW });
    calls.setScript("+13055550199", { kind: "voicemail" });
    await calls.place(call("key_00001", "+13055550199"));
    await calls.place(call("key_00002", "+13055550100"));
    const endings: (string | null)[] = [];
    await calls.drain((report) => {
      if (report.stage === "ended") endings.push(report.ending);
    });
    expect(endings).toEqual(["voicemail", "busy"]);
  });
});

describe("each script", () => {
  const ALL_FALSE: Record<string, unknown> = {
    refusedAi: false,
    askedNotToCall: false,
    wrongNumber: false,
    closed: false,
    quotedCents: null,
    bookedFor: null,
    carAvailable: null,
    writtenQuoteAgreed: null,
  };

  const connected: [string, SimulatedScript, string, Record<string, unknown>][] = [
    ["answers", script.answers(), "answered", {}],
    ["voicemail", { kind: "voicemail" }, "voicemail", {}],
    ["phone_menu", { kind: "phone_menu" }, "phone_menu", {}],
    ["refuses_ai", { kind: "refuses_ai" }, "answered", { refusedAi: true }],
    [
      "asks_not_to_call",
      { kind: "asks_not_to_call" },
      "asked_not_to_call",
      { askedNotToCall: true },
    ],
    ["wrong_number", { kind: "wrong_number" }, "answered", { wrongNumber: true }],
    ["closed", { kind: "closed" }, "answered", { closed: true }],
    ["quotes", script.quotes(12_500), "answered", { quotedCents: 12_500 }],
    [
      "books",
      script.books("2026-12-10T08:30:00-05:00"),
      "answered",
      { bookedFor: "2026-12-10T08:30:00-05:00" },
    ],
    [
      "car_available",
      script.carAvailable(false, false),
      "answered",
      { carAvailable: false, writtenQuoteAgreed: false },
    ],
  ];
  for (const [name, plan, ending, reading] of connected) {
    it(`${name}: started, ended ${ending}, analyzed with its reading`, async () => {
      const reports = await reportsFor(plan);
      expect(reports.map((r) => r.stage)).toEqual(["started", "ended", "analyzed"]);
      expect(reports.every((r) => r.connected)).toBe(true);
      expect(reports.every((r) => r.callKey === "key_00001")).toBe(true);
      expect(reports[1]?.ending).toBe(ending);
      expect(reports[1]?.durationSeconds).toBeGreaterThan(0);
      expect(reports[1]?.costCents).toBeGreaterThan(0);
      expect(reports[1]?.analysis).toBeNull();
      expect(reports[2]?.analysis).toMatchObject({ ...ALL_FALSE, ...reading });
      expect(reports[2]?.analysis?.summary).not.toBe("");
    });
  }

  for (const [name, plan, ending] of [
    ["no_answer", { kind: "no_answer" }, "no_answer"],
    ["busy", { kind: "busy" }, "busy"],
  ] as [string, SimulatedScript, string][]) {
    it(`${name}: no start, ended ${ending}, analyzed with no reading`, async () => {
      const reports = await reportsFor(plan);
      expect(reports.map((r) => r.stage)).toEqual(["ended", "analyzed"]);
      expect(reports.every((r) => !r.connected && r.ending === ending)).toBe(true);
      expect(reports[1]?.analysis).toBeNull();
      expect(reports[0]?.costCents).toBe(0);
    });
  }

  it("the simulated shop quotes and books", async () => {
    const reports = await reportsFor(SIMULATED_SHOP);
    expect(reports[2]?.analysis).toMatchObject({
      quotedCents: 18_950,
      bookedFor: "2026-12-09T09:00:00-05:00",
      carAvailable: null,
    });
  });

  it("the simulated dealer has the car and agrees to write", async () => {
    const reports = await reportsFor(SIMULATED_DEALER);
    expect(reports[2]?.analysis).toMatchObject({
      carAvailable: true,
      writtenQuoteAgreed: true,
      quotedCents: null,
    });
  });
});
