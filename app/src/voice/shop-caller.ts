// The shop-call port (restructure steps 3 and 4): step 4's owner side asks for a call to a repair
// shop through ShopCaller and hears what came of it through ShopCallResults. The types are the
// port as both briefs wrote it, word for word; step 3 implements it here and does not import
// src/shops/. The lead wires the two together at the merge: step 4 hands in the shop's name
// (shopNameOf) and its ShopCallResults, and gets a VoiceShopCaller.
//
// What the port promises, held by the engine (src/voice/engine.ts): a call is placed only to a
// number the line-type lookup says is not a mobile, never to a shop or a number on the do-not-call
// list, inside the request's window and the business day, under the caps; a shop that asks not to
// be called ("asked_not_to_call") goes on the do-not-call list for every customer, and one that
// does not take an AI's call ("refused_ai") is ended politely, recorded, and not called again.

import type { CallOutcome, CallRecord, VoiceEngine } from "./engine.js";
import { CALL_KEY } from "./retell.js";
import { CALL_CLOSING, callOpening, shopCallWords } from "./wording.js";

export type ShopCallPurpose = "quote" | "book" | "confirm_open";
export interface ShopCallRequest {
  callId: string;
  customerId: string;
  shopId: string;
  phoneE164: string;
  purpose: ShopCallPurpose;
  vehicle: {
    year: number;
    make: string;
    model: string;
    trim: string | null;
    mileage: number | null;
  };
  job: string;
  firstName: string | null;
  window: { notBefore: string; notAfter: string };
}
export type ShopCallRefusal =
  | "do_not_call"
  | "mobile_number"
  | "outside_window"
  | "cap_reached"
  | "not_configured";
export type ShopCallOutcome =
  | { kind: "quoted"; amountCents: number | null; summary: string; transcriptId: string }
  | { kind: "booked"; when: string; summary: string; transcriptId: string }
  | {
      kind:
        | "no_answer"
        | "voicemail"
        | "busy"
        | "wrong_number"
        | "closed"
        | "refused_ai"
        | "asked_not_to_call";
      transcriptId: string | null;
    }
  | { kind: "failed"; cause: string };
export interface ShopCaller {
  place(
    request: ShopCallRequest,
  ): Promise<{ accepted: true } | { accepted: false; refusal: ShopCallRefusal }>;
}
export interface ShopCallResults {
  record(callId: string, outcome: ShopCallOutcome): Promise<void>;
}

/** The longest a job's words may be, as said on the call. Longer is refused before anything. */
export const SHOP_JOB_MAX_CHARS = 200;

export interface VoiceShopCallerDeps {
  engine: VoiceEngine;
  /** The shop's name as step 4 stores it, said back when the call is answered. Undefined: not called. */
  shopNameOf: (shopId: string) => Promise<string | undefined>;
  /** VOICE_CALLBACK_NUMBER: the number the shop is given to reach Ambaron. */
  callbackNumber: string | undefined;
}

export class VoiceShopCaller implements ShopCaller {
  constructor(private readonly deps: VoiceShopCallerDeps) {}

  /**
   * The customer has approved this call on step 4's side (its button). Records it once by its
   * callId, refusing in the port's words; an accepted call is placed now when its window and the
   * business day allow, else by housekeeping. Its outcome reaches ShopCallResults, once.
   */
  async place(
    request: ShopCallRequest,
  ): Promise<{ accepted: true } | { accepted: false; refusal: ShopCallRefusal }> {
    if (!CALL_KEY.test(request.callId)) {
      throw new Error("a shop call's callId must be 5 to 200 letters, digits, _ or -");
    }
    const job = request.job.replace(/\s+/g, " ").trim();
    if (job.length === 0 || job.length > SHOP_JOB_MAX_CHARS) {
      throw new Error(`a shop call's job must be 1 to ${SHOP_JOB_MAX_CHARS} characters`);
    }
    if (holdsContactDetails(job)) {
      // The job is said to the shop word for word: no one's address, link or number is.
      throw new Error("a shop call's job must hold no email address, link or phone number");
    }
    const notBefore = new Date(request.window.notBefore);
    const notAfter = new Date(request.window.notAfter);
    if (Number.isNaN(notBefore.getTime()) || Number.isNaN(notAfter.getTime())) {
      return { accepted: false, refusal: "outside_window" };
    }
    const name = await this.deps.shopNameOf(request.shopId);
    if (!name || !this.deps.callbackNumber || !this.deps.engine.on) {
      return { accepted: false, refusal: "not_configured" };
    }
    const words = shopCallWords({
      purpose: request.purpose,
      car: request.vehicle,
      mileage: request.vehicle.mileage,
      job,
    });
    const recorded = await this.deps.engine.record({
      customerId: request.customerId,
      callKey: request.callId,
      purpose: request.purpose,
      party: { kind: "shop", ref: request.shopId },
      phone: request.phoneE164,
      brief: {
        opening: callOpening({ firstName: firstNameOnly(request.firstName), forWhom: "customer" }),
        businessName: name,
        ...words,
        closing: CALL_CLOSING,
        voicemail: null,
        callbackNumber: this.deps.callbackNumber,
      },
      window: { notBefore, notAfter },
      approved: true,
    });
    if (!recorded.recorded) {
      // "no_longer_stands" is a pass's call's alone, and the port has no word for it: a shop's
      // call is never refused so, and would read as not placed for want of a way to.
      return {
        accepted: false,
        refusal: recorded.refusal === "no_longer_stands" ? "not_configured" : recorded.refusal,
      };
    }
    if (!recorded.again) {
      // One request now; anything it could not do, housekeeping does. Never thrown to the caller:
      // the call is accepted, and what comes of it reaches the results.
      await this.deps.engine.place(recorded.callId).catch(() => {
        console.error("voice: a shop call could not be placed now, and housekeeping tries again");
      });
    }
    return { accepted: true };
  }
}

/**
 * Whether a job's words hold what would read out a person's contact details or send the shop
 * somewhere: an "@" (an email address or a handle), anything that reads as a link (a scheme, a
 * "www." or a name ending in a common top-level domain), or a run of seven or more digits with
 * spaces, dots, dashes or brackets between them (a phone number, with or without its area code).
 * A mileage, a part number or a year is shorter, or broken by a letter.
 */
export function holdsContactDetails(job: string): boolean {
  if (job.includes("@")) {
    return true;
  }
  if (
    /\b[a-z][a-z0-9+.-]*:\/\//i.test(job) ||
    /\bwww\./i.test(job) ||
    /\b[a-z0-9-]+\.(com|net|org|io|ai|co|us|info|biz|me|app|dev|link|ly)\b/i.test(job)
  ) {
    return true;
  }
  const digitRuns = job.match(/\d[\d\s.()-]*\d/g) ?? [];
  return digitRuns.some((run) => run.replace(/\D/g, "").length >= 7);
}

/**
 * A first name is said on the call as given, but only one word of plain letters: anything else is
 * no name, and the call says "a customer".
 */
export function firstNameOnly(name: string | null): string | null {
  const trimmed = name?.trim() ?? "";
  return /^[A-Za-z][A-Za-z'-]{0,29}$/.test(trimmed) ? trimmed : null;
}

/** The engine's outcome as the port's, for ShopCallResults. */
export function shopOutcome(call: CallRecord, outcome: CallOutcome): ShopCallOutcome {
  const transcript = (id: string | null) => id ?? call.providerCallId ?? "";
  switch (outcome.kind) {
    case "quoted":
      return {
        kind: "quoted",
        amountCents: outcome.amountCents,
        summary: outcome.summary,
        transcriptId: transcript(outcome.transcriptId),
      };
    case "booked":
      return {
        kind: "booked",
        when: outcome.when,
        summary: outcome.summary,
        transcriptId: transcript(outcome.transcriptId),
      };
    case "confirmed":
      // The port has no "open" outcome: a shop that answered a confirm_open call is reported as
      // quoted with no amount, its summary saying what it said (a choice for the lead).
      return {
        kind: "quoted",
        amountCents: null,
        summary: outcome.summary,
        transcriptId: transcript(outcome.transcriptId),
      };
    case "failed":
      return outcome;
    default:
      return { kind: outcome.kind, transcriptId: outcome.transcriptId };
  }
}

/** The engine's hand-off for a shop's call: to step 4's results, by the port's callId. */
export function shopResultsDelivery(
  results: ShopCallResults,
): (call: CallRecord, outcome: CallOutcome) => Promise<void> {
  return async (call, outcome) => {
    if (call.partyKind === "shop") {
      await results.record(call.callKey, shopOutcome(call, outcome));
    }
  };
}
