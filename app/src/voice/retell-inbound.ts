// Reads Retell's webhook (docs/voice.md, "The provider: Retell"). The signature is checked over the
// raw body before a byte of it is parsed, exactly as Retell's own SDK checks it (retell-sdk 6.2.27,
// lib/webhook_auth.js, read 2026-12-08): header X-Retell-Signature "v=<ms>,d=<64 hex>", HMAC-SHA256
// keyed by the API key over the raw body followed by the timestamp's digits, 5 minutes either way.
// Then call_started, call_ended and call_analyzed are read into a CallReport; anything else is
// undefined. Repeats are expected (Retell retries up to 3 times): the caller applies a report by
// the call's own state. Nothing here has met Retell.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { CallAnalysis, CallReport, CallReportInbound } from "./provider.js";
import { CALL_KEY } from "./retell.js";

export const RETELL_SIGNATURE_HEADER = "x-retell-signature";

/** Retell's own window: "within 5 minutes of the current time". Refused the same either way. */
export const RETELL_SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

/**
 * The header's shape, stricter than the SDK's pattern only where the SDK refuses anyway: the
 * digest must be 64 hex characters (its hexToBytes), and the time at most 16 digits (a safe
 * integer in milliseconds for the next 250,000 years).
 */
const SIGNATURE = /^v=([0-9]{1,16}),d=([0-9a-fA-F]{64})$/;

/** Retell's id for a call, in the shape we keep. */
const CALL_ID = /^[A-Za-z0-9_-]{1,200}$/;

/** The longest summary kept: the rest is cut, never the reading voided. */
export const SUMMARY_MAX_CHARACTERS = 2000;

/** The most a quoted price may be, in cents: ten million dollars, past any car or repair. */
const QUOTED_CENTS_MAX = 1_000_000_000;

/** ISO 8601 with a time and an offset: a booked time without its offset names no instant. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

type Ending = Exclude<CallReport["ending"], null>;

/**
 * Every disconnection_reason Retell documents (Get Call's enum, 39 values, and "Debug call
 * disconnect", both read 2026-12-08), with our ending and whether anyone or anything picked up.
 * "by_status" reads connected from the call: an error that can come before or after the answer.
 * A reason not here is provider_error (readEnding).
 */
export const RETELL_REASONS: Readonly<
  Record<string, { ending: Ending; connected: boolean | "by_status" }>
> = {
  // Ended: the call connected.
  user_hangup: { ending: "answered", connected: true },
  agent_hangup: { ending: "answered", connected: true },
  user_requested_dnc: { ending: "asked_not_to_call", connected: true },
  // In the enum and on no page that explains it; by its name, the person asked to be called back.
  user_requested_callback: { ending: "answered", connected: true },
  voicemail_reached: { ending: "voicemail", connected: true },
  ivr_reached: { ending: "phone_menu", connected: true },
  // Silence after the agent spoke for end_call_after_silence_ms, or the longest call: it connected
  // and ran out. The analysis says what was got.
  inactivity: { ending: "answered", connected: true },
  max_duration_reached: { ending: "answered", connected: true },
  // Our agent has no transfer and nobody takes a call over: one of these means the agent is not
  // set up as RETELL_AGENT_SETUP says.
  call_transfer: { ending: "provider_error", connected: true },
  transfer_bridged: { ending: "provider_error", connected: true },
  transfer_cancelled: { ending: "provider_error", connected: true },
  call_take_over: { ending: "provider_error", connected: true },
  // Inbound only.
  no_concurrency_fallback: { ending: "provider_error", connected: false },
  // Not connected.
  dial_busy: { ending: "busy", connected: false },
  dial_no_answer: { ending: "no_answer", connected: false },
  user_declined: { ending: "no_answer", connected: false },
  dial_failed: { ending: "failed", connected: false },
  invalid_destination: { ending: "failed", connected: false },
  marked_as_spam: { ending: "failed", connected: false },
  network_blocked: { ending: "failed", connected: false },
  telephony_provider_permission_denied: { ending: "provider_error", connected: false },
  telephony_provider_unavailable: { ending: "provider_error", connected: false },
  sip_routing_error: { ending: "provider_error", connected: false },
  // Errors before the call is placed.
  concurrency_limit_reached: { ending: "provider_error", connected: false },
  no_valid_payment: { ending: "provider_error", connected: false },
  credit_exhausted: { ending: "provider_error", connected: false },
  budget_reached: { ending: "provider_error", connected: false },
  registered_call_timeout: { ending: "provider_error", connected: false },
  error_user_not_joined: { ending: "provider_error", connected: false },
  // Errors that can come before or after the answer.
  scam_detected: { ending: "provider_error", connected: "by_status" },
  error_llm_websocket_open: { ending: "provider_error", connected: "by_status" },
  error_llm_websocket_lost_connection: { ending: "provider_error", connected: "by_status" },
  error_llm_websocket_runtime: { ending: "provider_error", connected: "by_status" },
  error_llm_websocket_corrupt_payload: { ending: "provider_error", connected: "by_status" },
  error_no_audio_received: { ending: "provider_error", connected: "by_status" },
  error_asr: { ending: "provider_error", connected: "by_status" },
  error_retell: { ending: "provider_error", connected: "by_status" },
  error_unknown: { ending: "provider_error", connected: "by_status" },
  // A call stopped through Retell's stop-call, which this app never calls.
  manual_stopped: { ending: "provider_error", connected: "by_status" },
};

/** The header Retell sends for a body: for the simulator and for route tests. */
export function signRetellBody(
  rawBody: Uint8Array | string,
  apiKey: string,
  timestampMs: number,
): string {
  return `v=${timestampMs},d=${retellDigest(rawBody, apiKey, timestampMs).toString("hex")}`;
}

/**
 * HMAC-SHA256 keyed by the API key over the body's bytes and then the timestamp's digits. Retell's
 * SDK hashes the body as a string followed by the digits, in UTF-8, which is the same bytes for any
 * body that is UTF-8; over the bytes as received, a body the route would have had to decode (a
 * byte-order mark, a byte that is not UTF-8) is checked as it came, not as a decoding changed it.
 * A string is taken as its UTF-8 bytes, for the simulator and the tests.
 */
function retellDigest(rawBody: Uint8Array | string, apiKey: string, timestampMs: number): Buffer {
  const bytes = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  return createHmac("sha256", apiKey).update(bytes).update(String(timestampMs), "utf8").digest();
}

/** Whether the header signs this body with this key, inside the window of `now`. */
export function verifyRetellSignature(input: {
  rawBody: Uint8Array | string;
  header: string | null;
  apiKey: string;
  now: Date;
}): boolean {
  const match = input.header === null ? null : SIGNATURE.exec(input.header);
  if (!match?.[1] || !match[2]) {
    return false;
  }
  const sentAt = Number(match[1]);
  const now = input.now.getTime();
  if (!Number.isSafeInteger(sentAt) || !Number.isFinite(now)) {
    return false;
  }
  if (Math.abs(now - sentAt) > RETELL_SIGNATURE_TOLERANCE_MS) {
    return false;
  }
  // As the SDK: the body, then the timestamp as the number's decimal digits.
  const expected = retellDigest(input.rawBody, input.apiKey, sentAt);
  const given = Buffer.from(match[2], "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Reads Retell's webhook deliveries, keyed by the API key that carries Retell's webhook badge. */
export class RetellReports implements CallReportInbound {
  constructor(private readonly options: { apiKey: string }) {}

  async read(input: {
    rawBody: Uint8Array;
    headers: Headers;
    now: Date;
  }): Promise<CallReport | undefined> {
    const signed = verifyRetellSignature({
      rawBody: input.rawBody,
      header: input.headers.get(RETELL_SIGNATURE_HEADER),
      apiKey: this.options.apiKey,
      now: input.now,
    });
    if (!signed) {
      return undefined;
    }
    let payload: unknown;
    try {
      // Decoded only once the signature passed, as the Stripe and Linq routes decode theirs: a
      // byte-order mark is kept, so such a body is not JSON and is refused.
      payload = JSON.parse(Buffer.from(input.rawBody).toString("utf8"));
    } catch {
      return undefined;
    }
    return readRetellPayload(payload);
  }
}

/**
 * A verified delivery's parsed body as a CallReport, or undefined for an event this app does not
 * read or a body not in Retell's shape. Exported for the simulator, which builds the same bodies.
 */
export function readRetellPayload(payload: unknown): CallReport | undefined {
  if (!isRecord(payload) || !isRecord(payload.call)) {
    return undefined;
  }
  const stage =
    payload.event === "call_started"
      ? "started"
      : payload.event === "call_ended"
        ? "ended"
        : payload.event === "call_analyzed"
          ? "analyzed"
          : undefined;
  if (stage === undefined) {
    return undefined;
  }
  const call = payload.call;
  if (typeof call.call_id !== "string" || !CALL_ID.test(call.call_id)) {
    return undefined;
  }
  const metadata = isRecord(call.metadata) ? call.metadata : undefined;
  const callKey =
    typeof metadata?.callKey === "string" && CALL_KEY.test(metadata.callKey)
      ? metadata.callKey
      : null;

  if (stage === "started") {
    return {
      providerCallId: call.call_id,
      callKey,
      stage,
      connected: true,
      ending: null,
      durationSeconds: null,
      costCents: null,
      analysis: null,
      transcriptId: null,
    };
  }

  const { ending, connected } = readEnding(call);
  return {
    providerCallId: call.call_id,
    callKey,
    stage,
    connected,
    ending,
    durationSeconds: wholeUp(call.duration_ms, 1000),
    costCents: isRecord(call.call_cost) ? wholeUp(call.call_cost.combined_cost, 1) : null,
    analysis: stage === "analyzed" ? readAnalysis(call.call_analysis) : null,
    // Retell has no transcript id: the transcript is read with the call, by its id.
    transcriptId: call.call_id,
  };
}

/** Our ending and whether it connected, from the call's disconnection_reason. */
function readEnding(call: Record<string, unknown>): { ending: Ending; connected: boolean } {
  const reason = typeof call.disconnection_reason === "string" ? call.disconnection_reason : "";
  const known = Object.hasOwn(RETELL_REASONS, reason) ? RETELL_REASONS[reason] : undefined;
  const byStatus =
    call.call_status !== "not_connected" &&
    typeof call.duration_ms === "number" &&
    call.duration_ms > 0;
  if (known === undefined) {
    return { ending: "provider_error", connected: byStatus };
  }
  return {
    ending: known.ending,
    connected: known.connected === "by_status" ? byStatus : known.connected,
  };
}

/** A non-negative number divided and rounded up to a whole one, or null. */
function wholeUp(value: unknown, per: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.ceil(value / per);
}

/**
 * The custom analysis, whole or not at all. The four flags and the summary must be there with
 * their types; the four readings set as not required on the agent may be absent or null, and are
 * null then; any value of the wrong type voids the whole reading.
 */
function readAnalysis(raw: unknown): CallAnalysis | null {
  if (!isRecord(raw) || !isRecord(raw.custom_analysis_data)) {
    return null;
  }
  const data = raw.custom_analysis_data;
  const flags = ["refused_ai", "asked_not_to_call", "wrong_number", "closed"] as const;
  if (flags.some((name) => typeof data[name] !== "boolean")) {
    return null;
  }
  if (typeof data.summary !== "string") {
    return null;
  }

  const quoted = data.quoted_cents;
  if (
    quoted != null &&
    !(
      typeof quoted === "number" &&
      Number.isInteger(quoted) &&
      quoted >= 0 &&
      quoted <= QUOTED_CENTS_MAX
    )
  ) {
    return null;
  }
  // A text field left unfilled may come back empty: that is "not said" too.
  const booked = data.booked_for === "" ? null : data.booked_for;
  if (
    booked != null &&
    !(typeof booked === "string" && ISO_INSTANT.test(booked) && Number.isFinite(Date.parse(booked)))
  ) {
    return null;
  }
  for (const name of ["car_available", "written_quote_agreed"] as const) {
    if (data[name] != null && typeof data[name] !== "boolean") {
      return null;
    }
  }

  return {
    refusedAi: data.refused_ai as boolean,
    askedNotToCall: data.asked_not_to_call as boolean,
    wrongNumber: data.wrong_number as boolean,
    closed: data.closed as boolean,
    quotedCents: (quoted as number | null | undefined) ?? null,
    bookedFor: (booked as string | null | undefined) ?? null,
    carAvailable: (data.car_available as boolean | null | undefined) ?? null,
    writtenQuoteAgreed: (data.written_quote_agreed as boolean | null | undefined) ?? null,
    summary: data.summary.slice(0, SUMMARY_MAX_CHARACTERS),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
