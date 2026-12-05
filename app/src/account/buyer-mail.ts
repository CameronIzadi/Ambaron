// The one mail Ambaron sends a person who asks to sign in by email (docs/account.md, "Signing in by
// email"), and the seam to the mail provider that carries it. The mail is built from the code alone,
// so nothing else can be in it: no link, no name, no address but the recipient's own, which the
// provider puts in its header. Plain text, as the design asks: one thing in the mail.
//
// This seam is its own. It never goes through the dealer channel's adapter (src/dealers/) or the
// owner's alerts (src/owner/), as the owner asked: each kind of mail has its own sender, and sign-in
// mail is meant to go from an address of its own (BUYER_MAIL_FROM).

import { EMAIL_CODE_DIGITS, EMAIL_CODE_LIFE_MINUTES } from "./email-codes.js";

/** One mail to a person: the address it goes to, a subject and a plain-text body. */
export interface BuyerMailMessage {
  to: string;
  subject: string;
  text: string;
}

/**
 * What the provider answered for one mail. "sent": it took the mail, with its id for it.
 * "failed": a refusal it documents as one, with nothing sent, as its HTTP status and our numeric
 * code (the dealer and owner adapters' codes for the same refusals), and whether it refused the
 * whole account rather than this one mail (the owner is then told: sign_in_mail_refused). "unknown": anything else, a
 * time-out and a server error among it: the mail may have gone, and it is never sent again by code.
 */
export type BuyerMailOutcome =
  | { status: "sent"; ref: string }
  | { status: "failed"; httpStatus: number; code: number; account: boolean }
  | { status: "unknown" };

/**
 * The seam to the mail provider for sign-in mail. One request a call, never a second. It never
 * throws: whatever goes wrong is "unknown" (or "failed" for a documented refusal).
 */
export interface BuyerMail {
  readonly name: string;
  send(mail: BuyerMailMessage): Promise<BuyerMailOutcome>;
}

/** The subject of every sign-in mail. Fixed words, for the owner to approve. */
export const SIGN_IN_MAIL_SUBJECT = "Your Ambaron sign-in code";

/** The body's three paragraphs after the code. Fixed words, for the owner to approve. */
export const SIGN_IN_MAIL_LIFE_LINE = `It works once, for ${EMAIL_CODE_LIFE_MINUTES} minutes, on the page where you asked for it.`;
export const SIGN_IN_MAIL_IGNORE_LINE =
  "If you did not ask for it, you can ignore this email. Nobody can sign in without the code, and Ambaron will never ask you for it.";

/**
 * The mail that carries one code: built from the code and from nothing else, so no caller can add
 * a word to it. Throws for anything that is not a code: that is a fault of ours, never a visitor's.
 */
export function signInCodeMail(code: string): { subject: string; text: string } {
  if (!new RegExp(`^[0-9]{${EMAIL_CODE_DIGITS}}$`).test(code)) {
    throw new Error("a sign-in mail is built only from a code");
  }
  return {
    subject: SIGN_IN_MAIL_SUBJECT,
    text: [
      `Your Ambaron sign-in code is ${code}`,
      "",
      SIGN_IN_MAIL_LIFE_LINE,
      "",
      SIGN_IN_MAIL_IGNORE_LINE,
    ].join("\n"),
  };
}
