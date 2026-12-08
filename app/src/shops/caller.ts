// The shop-call port (docs/shops.md, "The shop-call port"): what this part asks of the voice engine
// step 3 builds, and how the outcome comes back. The types below are the lead's, word for word, and
// both steps build against them; the lead wires step 3's caller in place of the stand-in at merge.
//
// Who does what. This part decides that a call may be made (the owner's YES to one fixed question,
// the caps, the shop's own "do not call", a window inside its hours) and makes each call once, by
// its callId. The caller places it: it refuses a number on the do-not-call list, a mobile line
// (FCC 24-17 asks consent for an AI voice call to one, and libphonenumber cannot tell a US mobile,
// so step 3 asks a line-type lookup before every call), a time outside the window, or its own caps,
// and says why. It names Ambaron at the call's start. It reports each call's outcome through
// ShopCallResults.record, once; a repeat is a no-op (src/shops/results.ts).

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

/** Every refusal the port names, for the checks of the database and the words of each. */
export const SHOP_CALL_REFUSALS: readonly ShopCallRefusal[] = [
  "do_not_call",
  "mobile_number",
  "outside_window",
  "cap_reached",
  "not_configured",
];

/** Every outcome's kind. */
export const SHOP_CALL_OUTCOME_KINDS = [
  "quoted",
  "booked",
  "no_answer",
  "voicemail",
  "busy",
  "wrong_number",
  "closed",
  "refused_ai",
  "asked_not_to_call",
  "failed",
] as const;

/**
 * The caller when none is configured (SHOPS_CALLER=off): it refuses every call as not configured,
 * so an approved call is recorded as refused and the owner is told, never left waiting.
 */
export class NoShopCaller implements ShopCaller {
  async place(): Promise<{ accepted: false; refusal: ShopCallRefusal }> {
    return { accepted: false, refusal: "not_configured" };
  }
}

/**
 * The stand-in caller (SHOPS_CALLER=stand-in): it calls nobody. It accepts every call, or answers
 * what a test tells it to, and keeps each request for the test to read. Production refuses it.
 */
export class FakeShopCaller implements ShopCaller {
  readonly placed: ShopCallRequest[] = [];

  constructor(
    private readonly answer: (
      request: ShopCallRequest,
    ) => { accepted: true } | { accepted: false; refusal: ShopCallRefusal } = () => ({
      accepted: true,
    }),
  ) {}

  async place(
    request: ShopCallRequest,
  ): Promise<{ accepted: true } | { accepted: false; refusal: ShopCallRefusal }> {
    this.placed.push(request);
    return this.answer(request);
  }
}
