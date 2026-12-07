// The one mail Ambaron sends a person who asks to sign in by email (docs/account.md, "Signing in by
// email"), and the seam to the mail provider that carries it. The mail is built from the code alone,
// so nothing else can be in it: no link, no name, no address but the recipient's own, which the
// provider puts in its header. Plain text, as the design asks: one thing in the mail.
//
// This seam is its own. It never goes through the dealer channel's adapter (src/dealers/) or the
// owner's alerts (src/owner/), as the owner asked: each kind of mail has its own sender, and sign-in
// mail is meant to go from an address of its own (BUYER_MAIL_FROM).

import { EMAIL_CODE_DIGITS, EMAIL_CODE_LIFE_MINUTES } from "./email-codes.js";

/**
 * One mail to a person: the address it goes to, a subject and a plain-text body. A sign-in mail is
 * that alone. An alert email (docs/alerts.md, "Alerts by email") also has an HTML part beside the
 * text, and its own headers: the two of one-click unsubscribe (RFC 8058).
 */
export interface BuyerMailMessage {
  to: string;
  subject: string;
  text: string;
  /** The HTML part, sent beside the text. Left out, the mail is plain text alone. */
  html?: string | undefined;
  /** Headers added to the mail, each held to SES's rules for one (mailHeaderFault). */
  headers?: readonly BuyerMailHeader[] | undefined;
}

/** One header added to a mail. */
export interface BuyerMailHeader {
  name: string;
  value: string;
}

/**
 * The most headers one mail may add: SES's limit on `Message.Headers` ("Maximum number of 15
 * items", the SESv2 API reference's Message page, read 2026-12-06).
 */
export const MAIL_HEADERS_MAX = 15;

/**
 * Why a mail's headers would be refused, in fixed words, or undefined when SES takes them. SES's
 * rules for a MessageHeader (the SESv2 API reference's MessageHeader page, read 2026-12-06): a name
 * of 1 to 126 printable ASCII characters but the colon (`^[!-9;-@A-~]+$`), a value of 1 to 995
 * printable ASCII characters (`[ -~]*`), the two together at most 996. Checked before any request,
 * so a mail SES would refuse for its headers is never offered.
 */
export function mailHeaderFault(headers: readonly BuyerMailHeader[]): string | undefined {
  if (headers.length > MAIL_HEADERS_MAX) {
    return "the mail has more headers than the provider takes";
  }
  for (const header of headers) {
    if (!/^[!-9;-@A-~]{1,126}$/.test(header.name)) {
      return "a header's name is not one the provider takes";
    }
    if (!/^[ -~]{1,995}$/.test(header.value)) {
      return "a header's value is not one the provider takes";
    }
    if (header.name.length + header.value.length > 996) {
      return "a header is longer than the provider takes";
    }
  }
  return undefined;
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
 * The seam to the mail provider for buyer mail: sign-in codes and alert emails. One request a call,
 * never a second. It never throws: whatever goes wrong is "unknown" (or "failed" for a documented
 * refusal, and for headers that break the provider's rules, which are never offered).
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
