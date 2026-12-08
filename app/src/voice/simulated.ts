// The voice engine's stand-in (VOICE=stand-in; docs/voice.md, "The simulated shop and dealer"). It
// places no call: for each number it follows a script and queues the webhook bodies Retell would
// send for that call (call_started when it connected, then call_ended and call_analyzed), in
// Retell's own shape, so that what it hands on has been read by the same code as Retell's
// (readRetellPayload), and route tests can be given the same bodies signed as Retell signs them.

import { DefiniteFailure } from "../channels/types.js";
import type { CallAnalysis, CallPlacer, CallReport, OutgoingCall } from "./provider.js";
import { CALL_KEY } from "./retell.js";
import { readRetellPayload, signRetellBody } from "./retell-inbound.js";

/** What the analysis may say on a call a person answered; the rest is false or not said. */
export interface AnsweredReading {
  quotedCents?: number | null;
  bookedFor?: string | null;
  carAvailable?: boolean | null;
  writtenQuoteAgreed?: boolean | null;
  summary?: string;
}

/** How the business at a number behaves when called. */
export type SimulatedScript =
  | ({ kind: "answers" } & AnsweredReading)
  | { kind: "voicemail" }
  | { kind: "no_answer" }
  | { kind: "busy" }
  | { kind: "phone_menu" }
  | { kind: "refuses_ai" }
  | { kind: "asks_not_to_call" }
  | { kind: "wrong_number" }
  | { kind: "closed" }
  /** The provider refuses the request: place throws a DefiniteFailure and nothing is queued. */
  | { kind: "refused" }
  /** The request's outcome is unknown: place throws, and the call happens anyway (answered). */
  | { kind: "unknown" };

/** The scripts that take an argument, by the names the brief of step 3 gives them. */
export const script = {
  answers: (): SimulatedScript => ({ kind: "answers" }),
  quotes: (cents: number): SimulatedScript => ({ kind: "answers", quotedCents: cents }),
  books: (iso: string): SimulatedScript => ({ kind: "answers", bookedFor: iso }),
  carAvailable: (available: boolean, agreesWritten: boolean): SimulatedScript => ({
    kind: "answers",
    carAvailable: available,
    writtenQuoteAgreed: agreesWritten,
  }),
} as const;

/** A repair shop that answers, quotes $189.50 and books the next morning. */
export const SIMULATED_SHOP: SimulatedScript = {
  kind: "answers",
  quotedCents: 18_950,
  bookedFor: "2026-12-09T09:00:00-05:00",
  summary: "The shop quoted $189.50 for the work and booked the car in for 9 am tomorrow.",
};

/** A car dealer that answers, says the car is for sale and agrees to send the price in writing. */
export const SIMULATED_DEALER: SimulatedScript = {
  kind: "answers",
  carAvailable: true,
  writtenQuoteAgreed: true,
  summary: "The dealer said the car is still for sale and agreed to email an itemized price.",
};

/** One delivery Retell would make: its body as sent, and the report it reads as. */
export interface SimulatedDelivery {
  rawBody: string;
  report: CallReport;
}

export interface SimulatedCallsOptions {
  /** The script for each number called, in E.164. */
  scripts?: Record<string, SimulatedScript>;
  /** For a number with no script. Defaults to answers, with nothing said. */
  otherwise?: SimulatedScript;
  /** The clock the bodies' times are read from. Defaults to the system's. */
  now?: () => Date;
}

/** How long each kind of call lasts, in milliseconds, and its reason. */
const SHAPES: Record<
  Exclude<SimulatedScript["kind"], "refused" | "unknown">,
  { reason: string; durationMs: number; connected: boolean }
> = {
  answers: { reason: "agent_hangup", durationMs: 95_000, connected: true },
  voicemail: { reason: "voicemail_reached", durationMs: 21_000, connected: true },
  no_answer: { reason: "dial_no_answer", durationMs: 0, connected: false },
  busy: { reason: "dial_busy", durationMs: 0, connected: false },
  phone_menu: { reason: "ivr_reached", durationMs: 48_000, connected: true },
  refuses_ai: { reason: "user_hangup", durationMs: 14_000, connected: true },
  asks_not_to_call: { reason: "user_requested_dnc", durationMs: 19_000, connected: true },
  wrong_number: { reason: "agent_hangup", durationMs: 16_000, connected: true },
  closed: { reason: "agent_hangup", durationMs: 22_000, connected: true },
};

/** Retell's default price, about $0.117 a minute (docs/voice.md, "Costs"), in cents a second. */
const CENTS_PER_SECOND = 11.7 / 60;

/**
 * Places calls by script. One call key places one call: a second place with the same key answers
 * the same id and queues nothing, as Retell's idempotency key does within its hour.
 */
export class SimulatedCalls implements CallPlacer {
  readonly name = "stand-in";
  /** Every call placed, in order, as it was asked for. */
  readonly placed: OutgoingCall[] = [];
  private readonly scripts: Record<string, SimulatedScript>;
  private readonly otherwise: SimulatedScript;
  private readonly now: () => Date;
  private readonly byKey = new Map<string, string>();
  private queue: SimulatedDelivery[] = [];
  private count = 0;
  /** Each stand-in's ids are its own, as a provider's are unique: several share one database in tests. */
  private readonly prefix = Math.random().toString(36).slice(2, 8);

  constructor(options: SimulatedCallsOptions = {}) {
    this.scripts = { ...options.scripts };
    this.otherwise = options.otherwise ?? { kind: "answers" };
    this.now = options.now ?? (() => new Date());
  }

  /** Sets or replaces the script for a number. */
  setScript(to: string, value: SimulatedScript): void {
    this.scripts[to] = value;
  }

  async place(call: OutgoingCall): Promise<{ providerCallId: string }> {
    if (!CALL_KEY.test(call.callKey)) {
      throw new DefiniteFailure(
        "not sent to the stand-in: the call key must be 5 to 200 letters, digits, _ or -",
      );
    }
    const earlier = this.byKey.get(call.callKey);
    if (earlier !== undefined) {
      return { providerCallId: earlier };
    }
    const chosen = Object.hasOwn(this.scripts, call.to) ? this.scripts[call.to] : this.otherwise;
    const plan = chosen ?? this.otherwise;
    if (plan.kind === "refused") {
      throw new DefiniteFailure("the stand-in refused the call and placed nothing: HTTP 400", {
        failureCode: "provider_refused",
      });
    }
    this.count += 1;
    const id = `call_sim_${this.prefix}_${this.count.toString().padStart(6, "0")}`;
    this.byKey.set(call.callKey, id);
    this.placed.push(call);
    this.queue.push(...deliveries(id, call.callKey, plan, this.now()));
    if (plan.kind === "unknown") {
      throw new Error(
        "the stand-in did not answer, so it is not known whether the call was placed",
      );
    }
    return { providerCallId: id };
  }

  /** How many deliveries wait. */
  get pending(): number {
    return this.queue.length;
  }

  /** Hands every waiting report to `deliver`, in the order Retell would send them, and forgets them. */
  async drain(deliver: (report: CallReport) => Promise<void> | void): Promise<number> {
    const taken = this.takeAll();
    for (const delivery of taken) {
      await deliver(delivery.report);
    }
    return taken.length;
  }

  /**
   * Hands every waiting delivery as Retell would POST it: the raw body and its signature header,
   * signed with `apiKey` at the stand-in's clock. For route tests.
   */
  async drainSigned(
    apiKey: string,
    deliver: (delivery: { rawBody: string; signature: string }) => Promise<void> | void,
  ): Promise<number> {
    const taken = this.takeAll();
    for (const delivery of taken) {
      await deliver({
        rawBody: delivery.rawBody,
        signature: signRetellBody(delivery.rawBody, apiKey, this.now().getTime()),
      });
    }
    return taken.length;
  }

  private takeAll(): SimulatedDelivery[] {
    const taken = this.queue;
    this.queue = [];
    return taken;
  }
}

/** The bodies Retell would send for one call of this script, each with the report it reads as. */
export function deliveries(
  callId: string,
  callKey: string,
  plan: SimulatedScript,
  at: Date,
): SimulatedDelivery[] {
  const kind = plan.kind === "refused" || plan.kind === "unknown" ? "answers" : plan.kind;
  const shape = SHAPES[kind];
  const start = at.getTime();
  const base = {
    call_id: callId,
    call_type: "phone_call",
    direction: "outbound",
    agent_id: "agent_stand_in",
    metadata: { callKey },
  };
  const ended = {
    ...base,
    call_status: shape.connected ? "ended" : "not_connected",
    disconnection_reason: shape.reason,
    ...(shape.connected ? { start_timestamp: start, end_timestamp: start + shape.durationMs } : {}),
    duration_ms: shape.durationMs,
    call_cost: {
      product_costs: [],
      total_duration_seconds: shape.durationMs / 1000,
      total_duration_unit_price: CENTS_PER_SECOND,
      combined_cost: (shape.durationMs / 1000) * CENTS_PER_SECOND,
    },
  };
  const bodies: unknown[] = [];
  if (shape.connected) {
    bodies.push({
      event: "call_started",
      call: { ...base, call_status: "ongoing", start_timestamp: start },
    });
  }
  bodies.push({ event: "call_ended", call: ended });
  bodies.push({
    event: "call_analyzed",
    call: {
      ...ended,
      call_analysis: {
        call_summary: "",
        in_voicemail: kind === "voicemail",
        user_sentiment: "Neutral",
        call_successful: kind === "answers",
        // Retell fills no custom field for a call that did not connect.
        ...(shape.connected ? { custom_analysis_data: analysisData(plan) } : {}),
      },
    },
  });
  return bodies.map((body) => {
    const rawBody = JSON.stringify(body);
    const report = readRetellPayload(JSON.parse(rawBody));
    if (report === undefined) {
      throw new Error("the stand-in made a body its own reader does not read");
    }
    return { rawBody, report };
  });
}

/** The custom analysis Retell's agent would fill, by the names RETELL_AGENT_SETUP declares. */
function analysisData(plan: SimulatedScript): Record<string, unknown> {
  const reading: Partial<CallAnalysis> = plan.kind === "answers" ? plan : {};
  return {
    refused_ai: plan.kind === "refuses_ai",
    asked_not_to_call: plan.kind === "asks_not_to_call",
    wrong_number: plan.kind === "wrong_number",
    closed: plan.kind === "closed",
    // Fields set as not required are left out when not said, as Retell leaves them.
    ...(reading.quotedCents != null ? { quoted_cents: reading.quotedCents } : {}),
    ...(reading.bookedFor != null ? { booked_for: reading.bookedFor } : {}),
    ...(reading.carAvailable != null ? { car_available: reading.carAvailable } : {}),
    ...(reading.writtenQuoteAgreed != null
      ? { written_quote_agreed: reading.writtenQuoteAgreed }
      : {}),
    summary: summaryOf(plan),
  };
}

function summaryOf(plan: SimulatedScript): string {
  switch (plan.kind) {
    case "answers":
      return plan.summary ?? "The business answered the questions.";
    case "refuses_ai":
      return "The business said it does not take calls from an AI.";
    case "asks_not_to_call":
      return "The business asked not to be called again.";
    case "wrong_number":
      return "The person who answered said this is not the business.";
    case "closed":
      return "The business said it is closed today.";
    case "voicemail":
      return "Voicemail answered and the agent hung up.";
    case "phone_menu":
      return "A phone menu answered and the agent could not get through.";
    default:
      return "The call did not connect.";
  }
}
