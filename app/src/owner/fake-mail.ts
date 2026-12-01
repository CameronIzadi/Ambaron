// The stand-in for the owner's mail provider (OWNER_ALERTS=stand-in): it sends nothing and keeps
// what it was asked to send. A test can tell it to refuse, or to fail with an unknown outcome.
// Never in production: loadConfig and createAmbaron refuse it there.

import {
  type OwnerEmail,
  type OwnerMail,
  type OwnerMailRefusal,
  OwnerMailRefused,
} from "./mail.js";

export class FakeOwnerMail implements OwnerMail {
  readonly name = "stand-in";
  /** Every email it was asked to send, in order, whatever it answered. */
  readonly asked: OwnerEmail[] = [];
  /** The emails it took. */
  readonly sent: OwnerEmail[] = [];
  /** What it answers next: took it, refused it for a word, or an outcome that is not known. */
  answer: { kind: "ok" } | { kind: "refuse"; word: OwnerMailRefusal } | { kind: "unknown" } = {
    kind: "ok",
  };

  async send(email: OwnerEmail): Promise<void> {
    this.asked.push({ ...email });
    if (this.answer.kind === "refuse") {
      // The stand-in's refusal: HTTP 400, and code 0, which no real provider's refusal has.
      throw new OwnerMailRefused(this.answer.word, { status: 400, code: 0 });
    }
    if (this.answer.kind === "unknown") {
      throw new Error("the stand-in does not say whether the owner's email went out");
    }
    this.sent.push({ ...email });
  }
}
