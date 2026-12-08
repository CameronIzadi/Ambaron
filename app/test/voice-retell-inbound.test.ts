// Reading Retell's webhook (src/voice/retell-inbound.ts; docs/voice.md, "The provider: Retell").
// The signature is Retell's own scheme, checked here against a digest computed independently with
// node:crypto, as Retell's SDK computes it. Every key is made up.

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  RETELL_REASONS,
  RetellReports,
  readRetellPayload,
  SUMMARY_MAX_CHARACTERS,
  signRetellBody,
  verifyRetellSignature,
} from "../src/voice/retell-inbound.js";

const KEY = "key_made_up_webhook_badge";
const NOW = new Date("2026-12-08T15:00:00.000Z");
const KEY_OF_CALL = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

/** Retell's digest, worked out here without the code under test: HMAC(body + ms, key) in hex. */
function retellDigest(body: string, ms: number, key = KEY): string {
  return createHmac("sha256", key)
    .update(body + String(ms))
    .digest("hex");
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function headers(signature: string | null): Headers {
  return new Headers(signature === null ? {} : { "X-Retell-Signature": signature });
}

const FULL_ANALYSIS = {
  refused_ai: false,
  asked_not_to_call: false,
  wrong_number: false,
  closed: false,
  quoted_cents: 18_950,
  booked_for: "2026-12-09T09:00:00-05:00",
  car_available: true,
  written_quote_agreed: true,
  summary: "They quoted and booked.",
};

function body(event: string, call: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event,
    call: {
      call_id: "call_abc123",
      call_status: "ended",
      metadata: { callKey: KEY_OF_CALL },
      disconnection_reason: "agent_hangup",
      duration_ms: 95_400,
      call_cost: { combined_cost: 18.61, product_costs: [] },
      ...call,
    },
  });
}

async function read(rawBody: string, signature: string | null = null, now = NOW) {
  const header = signature ?? signRetellBody(rawBody, KEY, now.getTime());
  return new RetellReports({ apiKey: KEY }).read({
    rawBody: utf8(rawBody),
    headers: headers(header),
    now,
  });
}

describe("the signature", () => {
  const raw = body("call_ended");
  const ms = NOW.getTime();

  it("is made exactly as Retell's SDK makes it", () => {
    expect(signRetellBody(raw, KEY, ms)).toBe(`v=${ms},d=${retellDigest(raw, ms)}`);
  });

  it("a valid one is read", async () => {
    const report = await read(raw, `v=${ms},d=${retellDigest(raw, ms)}`);
    expect(report?.providerCallId).toBe("call_abc123");
  });

  it("is read whatever the case of its hex", () => {
    expect(
      verifyRetellSignature({
        rawBody: raw,
        header: `v=${ms},d=${retellDigest(raw, ms).toUpperCase()}`,
        apiKey: KEY,
        now: NOW,
      }),
    ).toBe(true);
  });

  it("is checked over the raw bytes: a body parsed and written again is refused", async () => {
    const pretty = JSON.stringify(JSON.parse(raw), null, 2);
    expect(await read(pretty, `v=${ms},d=${retellDigest(raw, ms)}`)).toBeUndefined();
  });

  it("is checked over the bytes as they came, not over a decoding of them", async () => {
    const reader = new RetellReports({ apiKey: KEY });
    // A byte-order mark: a text decoding drops it, so a signature over the body without it would
    // have passed. Over the bytes it does not, and nothing is read.
    const withMark = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(raw)]);
    expect(
      await reader.read({
        rawBody: withMark,
        headers: headers(`v=${ms},d=${retellDigest(raw, ms)}`),
        now: NOW,
      }),
    ).toBeUndefined();
    // A byte that is not UTF-8, inside a string value: a decoding replaces it with U+FFFD, so a
    // signature over the decoded text would have passed. Over the bytes it does not.
    const at = raw.indexOf("agent_hangup");
    const bad = new Uint8Array([...utf8(raw.slice(0, at)), 0xff, ...utf8(raw.slice(at))]);
    const decoded = new TextDecoder().decode(bad);
    expect(
      await reader.read({
        rawBody: bad,
        headers: headers(`v=${ms},d=${retellDigest(decoded, ms)}`),
        now: NOW,
      }),
    ).toBeUndefined();
    // Signed over its own bytes, a body with a mark passes the signature and is then not JSON.
    expect(
      await reader.read({
        rawBody: withMark,
        headers: headers(signRetellBody(withMark, KEY, ms)),
        now: NOW,
      }),
    ).toBeUndefined();
    expect(
      verifyRetellSignature({
        rawBody: withMark,
        header: signRetellBody(withMark, KEY, ms),
        apiKey: KEY,
        now: NOW,
      }),
    ).toBe(true);
  });

  const refused: [string, string | null][] = [
    ["missing", null],
    ["signed with another key", `v=${ms},d=${retellDigest(raw, ms, "another_key")}`],
    ["over another body", `v=${ms},d=${retellDigest(`${raw} `, ms)}`],
    ["over another time", `v=${ms},d=${retellDigest(raw, ms - 1)}`],
    ["stale by more than 5 minutes", `v=${ms - 300_001},d=${retellDigest(raw, ms - 300_001)}`],
    ["from more than 5 minutes ahead", `v=${ms + 300_001},d=${retellDigest(raw, ms + 300_001)}`],
    ["in seconds, not milliseconds", `v=${ms / 1000},d=${retellDigest(raw, ms / 1000)}`],
    ["empty", ""],
    ["without v", `d=${retellDigest(raw, ms)}`],
    ["with a short digest", `v=${ms},d=${retellDigest(raw, ms).slice(0, 62)}`],
    ["with a long digest", `v=${ms},d=${retellDigest(raw, ms)}00`],
    ["with a digest not hex", `v=${ms},d=${"z".repeat(64)}`],
    ["with spaces", `v=${ms}, d=${retellDigest(raw, ms)}`],
    ["in the other order", `d=${retellDigest(raw, ms)},v=${ms}`],
    ["with a negative time", `v=-${ms},d=${retellDigest(raw, -ms)}`],
    ["with a time too long", `v=${"9".repeat(17)},d=${retellDigest(raw, ms)}`],
    ["twice", `v=${ms},d=${retellDigest(raw, ms)},v=${ms},d=${retellDigest(raw, ms)}`],
  ];
  for (const [name, header] of refused) {
    it(`${name} is refused, and nothing is read`, async () => {
      const report = await new RetellReports({ apiKey: KEY }).read({
        rawBody: utf8(raw),
        headers: headers(header),
        now: NOW,
      });
      expect(report).toBeUndefined();
    });
  }

  it("just inside 5 minutes either way is read", async () => {
    for (const at of [ms - 300_000, ms + 300_000]) {
      expect(await read(raw, `v=${at},d=${retellDigest(raw, at)}`)).toBeDefined();
    }
  });
});

describe("the body", () => {
  it("is not read when it is not JSON, even signed", async () => {
    expect(await read("not json")).toBeUndefined();
  });

  it("is not read for an event this app does not take", async () => {
    for (const event of [
      "transcript_updated",
      "transfer_started",
      "chat_ended",
      "",
      "CALL_ENDED",
    ]) {
      expect(await read(body(event))).toBeUndefined();
    }
  });

  it("is not read without a call id of a safe shape", async () => {
    for (const id of [undefined, "", "call id", 7, "x".repeat(201)]) {
      expect(await read(body("call_ended", { call_id: id }))).toBeUndefined();
    }
    expect(await read(JSON.stringify({ event: "call_ended" }))).toBeUndefined();
    expect(await read(JSON.stringify([{ event: "call_ended" }]))).toBeUndefined();
  });

  it("reads call_started as connected, with nothing else known yet", async () => {
    expect(await read(body("call_started", { call_status: "ongoing" }))).toEqual({
      providerCallId: "call_abc123",
      callKey: KEY_OF_CALL,
      stage: "started",
      connected: true,
      ending: null,
      durationSeconds: null,
      costCents: null,
      analysis: null,
      transcriptId: null,
    });
  });

  it("reads call_ended with its ending, duration and cost rounded up, and no analysis", async () => {
    expect(
      await read(body("call_ended", { call_analysis: { custom_analysis_data: FULL_ANALYSIS } })),
    ).toEqual({
      providerCallId: "call_abc123",
      callKey: KEY_OF_CALL,
      stage: "ended",
      connected: true,
      ending: "answered",
      durationSeconds: 96,
      costCents: 19,
      analysis: null,
      transcriptId: "call_abc123",
    });
  });

  it("reads call_analyzed with the whole analysis", async () => {
    const report = await read(
      body("call_analyzed", { call_analysis: { custom_analysis_data: FULL_ANALYSIS } }),
    );
    expect(report?.stage).toBe("analyzed");
    expect(report?.analysis).toEqual({
      refusedAi: false,
      askedNotToCall: false,
      wrongNumber: false,
      closed: false,
      quotedCents: 18_950,
      bookedFor: "2026-12-09T09:00:00-05:00",
      carAvailable: true,
      writtenQuoteAgreed: true,
      summary: "They quoted and booked.",
    });
  });

  it("keeps the call key only in its own shape", async () => {
    for (const metadata of [
      undefined,
      null,
      {},
      { callKey: "abc" },
      { callKey: "a:bcdef" },
      { callKey: 12345 },
    ]) {
      const report = await read(body("call_ended", { metadata }));
      expect(report?.callKey).toBeNull();
    }
  });

  it("leaves out a duration or cost that is missing, negative or not a number", async () => {
    for (const bad of [undefined, null, -1, "95", Number.NaN]) {
      const report = await read(
        body("call_ended", { duration_ms: bad, call_cost: { combined_cost: bad } }),
      );
      expect(report?.durationSeconds).toBeNull();
      expect(report?.costCents).toBeNull();
    }
    expect((await read(body("call_ended", { call_cost: null })))?.costCents).toBeNull();
  });
});

describe("the analysis, whole or not at all", () => {
  async function analysisOf(data: unknown) {
    return (await read(body("call_analyzed", { call_analysis: { custom_analysis_data: data } })))
      ?.analysis;
  }

  it("takes the optional readings absent, null or an empty booking as not said", async () => {
    const { quoted_cents, booked_for, car_available, written_quote_agreed, ...required } =
      FULL_ANALYSIS;
    for (const data of [
      required,
      {
        ...required,
        quoted_cents: null,
        booked_for: null,
        car_available: null,
        written_quote_agreed: null,
      },
      { ...required, booked_for: "" },
    ]) {
      expect(await analysisOf(data)).toEqual({
        refusedAi: false,
        askedNotToCall: false,
        wrongNumber: false,
        closed: false,
        quotedCents: null,
        bookedFor: null,
        carAvailable: null,
        writtenQuoteAgreed: null,
        summary: "They quoted and booked.",
      });
    }
  });

  for (const name of ["refused_ai", "asked_not_to_call", "wrong_number", "closed", "summary"]) {
    it(`is null when ${name} is missing`, async () => {
      const data: Record<string, unknown> = { ...FULL_ANALYSIS };
      delete data[name];
      expect(await analysisOf(data)).toBeNull();
    });
  }

  const wrongTypes: [string, unknown][] = [
    ["refused_ai", "true"],
    ["closed", 0],
    ["summary", 5],
    ["quoted_cents", "18950"],
    ["quoted_cents", 189.5],
    ["quoted_cents", -1],
    ["quoted_cents", 1_000_000_001],
    ["booked_for", "tomorrow at 9"],
    ["booked_for", "2026-12-09T09:00:00"],
    ["booked_for", "2026-13-40T09:00:00Z"],
    ["booked_for", 20261209],
    ["car_available", "yes"],
    ["written_quote_agreed", 1],
  ];
  for (const [name, value] of wrongTypes) {
    it(`is null when ${name} is ${JSON.stringify(value)}`, async () => {
      expect(await analysisOf({ ...FULL_ANALYSIS, [name]: value })).toBeNull();
    });
  }

  it("is null when Retell filled no custom data", async () => {
    expect(await analysisOf(undefined)).toBeNull();
    expect(await analysisOf([])).toBeNull();
    expect((await read(body("call_analyzed", { call_analysis: null })))?.analysis).toBeNull();
  });

  it("cuts a long summary and keeps the reading", async () => {
    const analysis = await analysisOf({ ...FULL_ANALYSIS, summary: "x".repeat(5000) });
    expect(analysis?.summary).toHaveLength(SUMMARY_MAX_CHARACTERS);
  });
});

describe("every disconnection reason Retell documents", () => {
  // Get Call's enum as read on 2026-12-08: 39 values.
  const DOCUMENTED = [
    "user_hangup",
    "agent_hangup",
    "user_requested_dnc",
    "user_requested_callback",
    "call_transfer",
    "voicemail_reached",
    "ivr_reached",
    "inactivity",
    "max_duration_reached",
    "concurrency_limit_reached",
    "no_concurrency_fallback",
    "no_valid_payment",
    "credit_exhausted",
    "budget_reached",
    "scam_detected",
    "dial_busy",
    "dial_failed",
    "dial_no_answer",
    "invalid_destination",
    "telephony_provider_permission_denied",
    "telephony_provider_unavailable",
    "sip_routing_error",
    "marked_as_spam",
    "network_blocked",
    "user_declined",
    "error_llm_websocket_open",
    "error_llm_websocket_lost_connection",
    "error_llm_websocket_runtime",
    "error_llm_websocket_corrupt_payload",
    "error_no_audio_received",
    "error_asr",
    "error_retell",
    "error_unknown",
    "error_user_not_joined",
    "registered_call_timeout",
    "transfer_bridged",
    "transfer_cancelled",
    "manual_stopped",
    "call_take_over",
  ];

  it("has an entry for each, and none other", () => {
    expect(DOCUMENTED).toHaveLength(39);
    expect(Object.keys(RETELL_REASONS).sort()).toEqual([...DOCUMENTED].sort());
  });

  const expected: Record<string, [string, boolean]> = {
    user_hangup: ["answered", true],
    agent_hangup: ["answered", true],
    user_requested_dnc: ["asked_not_to_call", true],
    user_requested_callback: ["answered", true],
    voicemail_reached: ["voicemail", true],
    ivr_reached: ["phone_menu", true],
    inactivity: ["answered", true],
    max_duration_reached: ["answered", true],
    call_transfer: ["provider_error", true],
    transfer_bridged: ["provider_error", true],
    transfer_cancelled: ["provider_error", true],
    call_take_over: ["provider_error", true],
    no_concurrency_fallback: ["provider_error", false],
    dial_busy: ["busy", false],
    dial_no_answer: ["no_answer", false],
    user_declined: ["no_answer", false],
    dial_failed: ["failed", false],
    invalid_destination: ["failed", false],
    marked_as_spam: ["failed", false],
    network_blocked: ["failed", false],
    telephony_provider_permission_denied: ["provider_error", false],
    telephony_provider_unavailable: ["provider_error", false],
    sip_routing_error: ["provider_error", false],
    concurrency_limit_reached: ["provider_error", false],
    no_valid_payment: ["provider_error", false],
    credit_exhausted: ["provider_error", false],
    budget_reached: ["provider_error", false],
    registered_call_timeout: ["provider_error", false],
    error_user_not_joined: ["provider_error", false],
  };

  for (const reason of DOCUMENTED) {
    it(`reads ${reason}`, async () => {
      const report = await read(
        body("call_ended", {
          disconnection_reason: reason,
          call_status: "ended",
          duration_ms: 30_000,
        }),
      );
      const fixed = expected[reason];
      if (fixed) {
        expect([report?.ending, report?.connected]).toEqual(fixed);
      } else {
        // An error that can come before or after the answer: connected by the call's own record.
        expect(report?.ending).toBe("provider_error");
        expect(report?.connected).toBe(true);
        const before = await read(
          body("call_ended", {
            disconnection_reason: reason,
            call_status: "not_connected",
            duration_ms: 0,
          }),
        );
        expect(before?.connected).toBe(false);
      }
    });
  }

  it("reads a reason it does not know as provider_error", async () => {
    for (const reason of ["something_new", "", undefined, 5, "toString", "__proto__"]) {
      const report = await read(
        body("call_ended", { disconnection_reason: reason, duration_ms: 0 }),
      );
      expect(report?.ending).toBe("provider_error");
      expect(report?.connected).toBe(false);
    }
  });
});

describe("readRetellPayload", () => {
  it("is the same reading as a verified delivery's", async () => {
    const raw = body("call_analyzed", { call_analysis: { custom_analysis_data: FULL_ANALYSIS } });
    expect(readRetellPayload(JSON.parse(raw))).toEqual(await read(raw));
  });
});
