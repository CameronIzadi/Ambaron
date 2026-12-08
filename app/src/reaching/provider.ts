// What a texting provider for dealers must do (docs/reaching.md, "The provider"). Telnyx's adapter
// (src/reaching/telnyx.ts) and the stand-in (src/reaching/fake.ts) implement it; nothing else
// reaches a provider. Linq stays the buyers' channel and is not this.

import { DefiniteFailure } from "../channels/types.js";
import type { DealerText } from "../events/types.js";

/** One text to a dealer, as code wrote it: our number, theirs, the words and the action's key. */
export interface OutgoingDealerText {
  /** One of our numbers, in E.164, the line's. */
  from: string;
  /** The dealer's published number, in E.164, the line's. */
  to: string;
  text: string;
  /** The action's own key, sent as the provider's idempotency key. */
  idempotencyKey: string;
}

/**
 * The provider refused a text because the number opted out at the provider (Telnyx's 40300,
 * "Blocked due to STOP message"). Definite: nothing went out. Code records the stop for every
 * buyer, as it does for a STOP the dealer texted.
 */
export class DealerTextStopped extends DefiniteFailure {}

export interface DealerTextProvider {
  readonly name: "telnyx" | "stand-in";
  /**
   * Sends one text, one request, never again after any outcome. Answers the provider's id for the
   * message. Throws DealerTextStopped for an opt-out refusal, DefiniteFailure for any other
   * definite refusal, and anything else when the outcome is unknown.
   */
  send(text: OutgoingDealerText): Promise<{ providerRef: string }>;
}

/** What a verified delivery from the provider said, once read. */
export type DealerTextDelivery =
  | { kind: "text"; event: DealerText }
  | {
      kind: "status";
      /** The provider's id for the message, as send answered it. */
      providerRef: string;
      delivery: "delivered" | "failed";
      /** The provider's code for a failure, digits only, when it gave one. */
      failureCode: string | null;
    }
  | { kind: "ignored" };

/** Reads a delivery from the provider: its signature over the raw bytes first, then its body. */
export interface DealerTextInbound {
  /**
   * Undefined when the signature, the time or the shape is wrong: nothing of the body is read,
   * logged or kept then.
   */
  read(input: {
    /** The body as the bytes that came (a route), or a string (a test): never a re-encoding. */
    rawBody: Uint8Array | string;
    headers: Headers;
    now: Date;
  }): Promise<DealerTextDelivery | undefined>;
}
