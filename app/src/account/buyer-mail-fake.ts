// The stand-in for sign-in mail (BUYER_MAIL=stand-in): it sends nothing and keeps, in memory, what
// it was asked to send, for tests, the demo and a local walk of the website. A test can tell it to
// refuse, or to answer with an outcome nobody knows. Never in production: loadConfig and
// createAmbaron refuse it there.

import type { BuyerMail, BuyerMailMessage, BuyerMailOutcome } from "./buyer-mail.js";

export class FakeBuyerMail implements BuyerMail {
  readonly name = "stand-in";
  /** Every mail it was asked to send, in order, whatever it answered. */
  readonly asked: BuyerMailMessage[] = [];
  /** The mails it took. */
  readonly sent: BuyerMailMessage[] = [];
  /** What it answers next: took it, refused it or the whole account, or an outcome not known. */
  answer: "sent" | "failed" | "account_refused" | "unknown" = "sent";
  private count = 0;

  async send(mail: BuyerMailMessage): Promise<BuyerMailOutcome> {
    this.asked.push({ ...mail });
    if (this.answer === "failed" || this.answer === "account_refused") {
      // The stand-in's refusal: HTTP 400, and code 0, which no real provider's refusal has; of
      // this one mail, or of the whole account.
      return {
        status: "failed",
        httpStatus: 400,
        code: 0,
        account: this.answer === "account_refused",
      };
    }
    if (this.answer === "unknown") {
      return { status: "unknown" };
    }
    this.count += 1;
    this.sent.push({ ...mail });
    return { status: "sent", ref: `stand-in-${this.count}` };
  }

  /** The code in the last mail sent to an address, read as a person reads it. For tests. */
  lastCode(to: string): string | undefined {
    const mail = [...this.sent].reverse().find((sent) => sent.to === to);
    return mail ? /code is ([0-9]{6})/.exec(mail.text)?.[1] : undefined;
  }
}
