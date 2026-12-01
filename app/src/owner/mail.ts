// The one email a fault sends to the owner (docs/owner.md), and the seam to the mail provider that
// carries it. The email is built from the fault's name and its one id and from nothing else, so
// nothing of a buyer or a dealer can be in it: no phone number, address, name, words they wrote,
// amount or provider's id. It never goes through the dealer channel's adapter, its outbox or a
// buyer's thread.

import { DefiniteFailure } from "../channels/types.js";
import { OWNER_FAULTS, type OwnerFault } from "./faults.js";

/** One email to the owner: a subject and a plain-text body, both code's fixed words. */
export interface OwnerEmail {
  subject: string;
  text: string;
}

/** The last line of every email: where the whole list is. */
export const OWNER_EMAIL_LAST_LINE = "Every stored fault is listed by npm run faults.";

/**
 * The email for one fault. Its signature takes the name and the id and nothing else, so no caller
 * can add a word to it. tellOwner has checked the id's kind before the fault was stored.
 */
export function ownerFaultEmail(fault: OwnerFault, about: string): OwnerEmail {
  const entry = OWNER_FAULTS[fault];
  const label = entry.about === "day" ? "Day" : "Id";
  return {
    subject: `Ambaron fault: ${fault}`,
    text: [
      entry.says,
      entry.toDo,
      "",
      `Fault: ${fault}`,
      `${label}: ${about}`,
      "",
      OWNER_EMAIL_LAST_LINE,
    ].join("\n"),
  };
}

/**
 * Our fixed words for why a provider refused an owner's email with nothing sent. Only these are
 * stored (owner_faults.refusal) or logged: never the provider's own words.
 */
export type OwnerMailRefusal =
  | "bad_request"
  | "message_rejected"
  | "mail_from_not_verified"
  | "account_suspended"
  | "sending_paused"
  | "limit_exceeded"
  | "not_found"
  | "validation_error"
  | "malformed_request"
  | "unknown_operation"
  | "not_authorized"
  | "access_denied"
  | "expired_token"
  | "incomplete_signature"
  | "unrecognized_client"
  | "opt_in_required"
  | "too_large"
  | "refused";

/**
 * A refusal the provider documents as one, with nothing sent. Any other error from `send` means
 * the outcome is unknown, and the email is never sent again. As every adapter's error, it carries
 * fixed wording, the HTTP status and our own numeric code (AGENTS.md, "Settings"), beside our
 * word for it, which is all that is stored or logged.
 */
export class OwnerMailRefused extends DefiniteFailure {
  override readonly name: string = "OwnerMailRefused";
  readonly status: number;
  readonly code: number;
  constructor(
    readonly reason: OwnerMailRefusal,
    details: { status: number; code: number },
  ) {
    super(
      `the mail provider refused the owner's email and nothing went out: HTTP ${details.status}, code ${details.code}`,
    );
    this.status = details.status;
    this.code = details.code;
  }
}

/**
 * The seam to the mail provider for the owner's alerts. One request a call, never a second. It
 * knows the owner's address and the address it sends from; a call gives it only the email.
 */
export interface OwnerMail {
  readonly name: string;
  /**
   * Resolves when the provider took the email. Throws OwnerMailRefused (a DefiniteFailure) only
   * for a refusal the provider documents with nothing sent; any other error means unknown.
   */
  send(email: OwnerEmail): Promise<void>;
}
