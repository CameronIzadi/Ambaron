// The stand-in for the dealer channel's email provider, for tests and local development. It
// sends nothing and reaches nothing: what it is asked to send is kept in memory. It is used
// only with DEALER_EMAIL=stand-in, which production refuses (src/config.ts, src/app.ts).

import { randomUUID } from "node:crypto";
import { DefiniteFailure } from "../channels/types.js";
import {
  ATTACHMENT_MAX_BYTES,
  type DealerEmailAdapter,
  DealerEmailError,
  type EmailSendResult,
  emailFault,
  type FetchedAttachment,
  type OutboundEmail,
} from "./types.js";

export type FakeEmailMode = "ok" | "refuse" | "unknown";

export class FakeDealerEmail implements DealerEmailAdapter {
  readonly name = "stand-in";
  readonly idempotent = false;
  mode: FakeEmailMode = "ok";
  /** Every email it took, oldest first, as it was when sent. */
  readonly sent: { email: OutboundEmail; idempotencyKey: string; result: EmailSendResult }[] = [];
  /** Every try, including ones that were refused or ended unknown. */
  attempts = 0;
  private readonly attachments = new Map<string, FetchedAttachment>();

  async send(email: OutboundEmail, idempotencyKey: string): Promise<EmailSendResult> {
    this.attempts += 1;
    const fault = emailFault(email);
    if (fault) {
      // Nothing was offered to a provider, so nothing went out.
      throw new DefiniteFailure(`the email was not sent: ${fault}`);
    }
    if (this.mode === "refuse") {
      throw new DefiniteFailure("the provider refused the email");
    }
    if (this.mode === "unknown") {
      throw new Error("the request timed out");
    }
    // The provider's own id, which is not the one a caller might have chosen: a real provider
    // reports the Message-ID it used, and the caller must store that one.
    const result = {
      providerRef: `email_${randomUUID()}`,
      messageId: `<${randomUUID()}@stand-in.invalid>`,
    };
    this.sent.push({
      email: { ...email, references: email.references ? [...email.references] : undefined },
      idempotencyKey,
      result,
    });
    return { ...result };
  }

  /** Puts an attachment where a test's inbound email can name it. */
  holdAttachment(ref: string, attachment: FetchedAttachment): void {
    this.attachments.set(ref, {
      bytes: new Uint8Array(attachment.bytes),
      contentType: attachment.contentType,
    });
  }

  async fetchAttachment(
    ref: string,
    maxBytes: number = ATTACHMENT_MAX_BYTES,
  ): Promise<FetchedAttachment> {
    const held = this.attachments.get(ref);
    if (!held) {
      throw new DealerEmailError("the provider has no attachment by that reference", {
        status: 404,
      });
    }
    if (held.bytes.byteLength > maxBytes) {
      throw new DealerEmailError("the attachment is larger than the most that is read", {
        status: 413,
      });
    }
    return { bytes: new Uint8Array(held.bytes), contentType: held.contentType };
  }
}
