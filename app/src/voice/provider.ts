// What a voice provider and a line-type lookup must do (docs/voice.md, "The providers"). Retell's
// adapter (src/voice/retell.ts), Telnyx's Number Lookup (src/voice/telnyx-lookup.ts) and the
// stand-ins (src/voice/simulated.ts) implement them; nothing else reaches either provider.

/** What a number is, by the lookup. Only a landline, a toll-free number, and a VoIP number where the setting allows it, are called. */
export type LineType = "landline" | "mobile" | "voip" | "toll_free" | "unknown";

export interface LineLookup {
  readonly name: "telnyx" | "stand-in";
  /** The kind of line a number is, in E.164. Throws when the lookup could not say. */
  lineType(phone: string): Promise<LineType>;
}

/**
 * Everything a call is told, as code wrote it: the provider's agent says only this, in the order
 * docs/voice.md sets out. Each value is plain text with no number but the ones named here.
 */
export interface CallBrief {
  /** Code's fixed opening: Ambaron, an AI assistant, on behalf of whom, and that the call is recorded. */
  opening: string;
  /** The business's name as stored, said back when the call is answered. */
  businessName: string;
  /** What the call is for, in code's fixed words. */
  purpose: string;
  /** What the agent may share, each in code's words: never a price agreed, a name or a phone unless listed. */
  mayShare: string[];
  /** The questions to ask, in code's words, in order. */
  questions: string[];
  /** Said when the business says it does not take AI calls, or asks not to be called again. */
  closing: string;
  /** Said when voicemail answers: by default nothing, and the call hangs up. */
  voicemail: string | null;
  /** The number the business can call back on, in E.164 (47 CFR 64.1200(b)(2)). */
  callbackNumber: string;
}

/** One call to place. */
export interface OutgoingCall {
  /** Our key for the call, sent as the provider's idempotency key. 5 to 200 of [A-Za-z0-9_-]. */
  callKey: string;
  /** The business's number, in E.164. */
  to: string;
  brief: CallBrief;
  /** The longest the call may last, in seconds, hold and menus included. */
  maxSeconds: number;
}

/**
 * What the provider reported about a call, once read: when it ended (connected or not), and its
 * analysis. A report repeats; code applies it by the call's own state, never twice.
 */
export interface CallReport {
  /** The provider's id for the call, as place answered it. */
  providerCallId: string;
  /** Our key for it, as the provider echoes it back, when it does. */
  callKey: string | null;
  stage: "started" | "ended" | "analyzed";
  /** Whether anyone or anything picked up. */
  connected: boolean;
  /**
   * Why it ended, in our closed words: "answered" (a person talked), "voicemail", "phone_menu"
   * (a menu it could not get through), "no_answer", "busy", "failed" (the call never connected for
   * another reason), "asked_not_to_call", "provider_error". Null before it ended.
   */
  ending:
    | "answered"
    | "voicemail"
    | "phone_menu"
    | "no_answer"
    | "busy"
    | "failed"
    | "asked_not_to_call"
    | "provider_error"
    | null;
  durationSeconds: number | null;
  /** What it cost, in whole cents, when the provider said. */
  costCents: number | null;
  /** The analysis, on "analyzed" only. Every field is the provider's reading of the call. */
  analysis: CallAnalysis | null;
  /** The provider's id for the transcript, when there is one. */
  transcriptId: string | null;
}

/** The structured answer of a call, as the provider's post-call analysis filled it. */
export interface CallAnalysis {
  /** The business said it does not take calls from an AI. */
  refusedAi: boolean;
  /** The business asked not to be called again. */
  askedNotToCall: boolean;
  /** The number reached someone who said it was not the business. */
  wrongNumber: boolean;
  /** The business said it is closed for the day or for good. */
  closed: boolean;
  /** A price the business said, in whole cents, or null. */
  quotedCents: number | null;
  /** A time the business booked, as ISO 8601, or null. */
  bookedFor: string | null;
  /** For a dealer's call: whether the car is still available, or null when not said. */
  carAvailable: boolean | null;
  /** For a dealer's call: whether the dealer agreed to send the quote in writing. */
  writtenQuoteAgreed: boolean | null;
  /** A short summary, in the provider's words: kept for the record, never sent to anyone. */
  summary: string;
}

export interface CallPlacer {
  readonly name: "retell" | "stand-in";
  /**
   * Places one call, one request, never again after any outcome. Answers the provider's id.
   * Throws the outbox's DefiniteFailure for a definite refusal, anything else for an unknown one.
   */
  place(call: OutgoingCall): Promise<{ providerCallId: string }>;
}

/** Reads a report from the provider: its signature over the raw bytes first, then its body. */
export interface CallReportInbound {
  /**
   * Undefined when the signature, the time or the shape is wrong: nothing of the body is kept.
   * `rawBody` is the bytes as they came: the signature is checked over them, never a decoding.
   */
  read(input: {
    rawBody: Uint8Array;
    headers: Headers;
    now: Date;
  }): Promise<CallReport | undefined>;
}
