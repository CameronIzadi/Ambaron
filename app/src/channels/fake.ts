import { randomUUID } from "node:crypto";
import { WITHOUT_PICTURES_KEY_SUFFIX, withoutPictures } from "./pictures.js";
import {
  DefiniteFailure,
  type MessagingAdapter,
  type OutboundMessage,
  type OutboundPart,
  type SendResult,
} from "./types.js";

export type FakeMode = "ok" | "refuse" | "unknown";

/** Stands in for the texting provider in tests and local development. Sends nothing. */
export class FakeMessaging implements MessagingAdapter {
  readonly name = "fake-messaging";
  readonly idempotent = false;
  mode: FakeMode = "ok";
  readonly sent: { message: OutboundMessage; idempotencyKey: string; providerRef: string }[] = [];
  /** Every attempt, including ones that then timed out or were refused. */
  attempts = 0;
  /** Runs while the "provider" is still handling the request, before it answers. For tests. */
  whileSending: ((message: OutboundMessage) => Promise<void>) | undefined;

  /**
   * Set, the provider refuses every text that has a picture, as Linq refused one on 2026-11-29,
   * with this HTTP status and code, and the stand-in then does what the Linq adapter does: one
   * more try with the words alone, under the suffixed key, which ends as `mode` says.
   *
   * It imitates only a refusal the adapter would act on. It falls back for any status and code
   * and any length of key, where the Linq adapter would not: 503 with 1005 is unknown there, and
   * a key too long for the suffix makes no second request. Give it a refusal the adapter acts on
   * (400 with 1005 or 5007, say). The boundary cases are tested against the Linq adapter with a
   * stubbed transport (test/linq-media.test.ts).
   */
  refusePictures: { status: number; code: number } | undefined;
  /** The texts refused for their pictures, as they were offered. */
  readonly refusedForPictures: { message: OutboundMessage; idempotencyKey: string }[] = [];

  async send(message: OutboundMessage, idempotencyKey: string): Promise<SendResult> {
    const parts = message.parts ?? [
      { type: "text" as const, value: message.body },
      ...(message.media ?? []).map((entry) => ({ type: "media" as const, url: entry.url })),
    ];
    const refusal = this.refusePictures;
    if (refusal && parts.some((part) => part.type === "media")) {
      this.attempts += 1;
      this.refusedForPictures.push({ message, idempotencyKey });
      const words = withoutPictures(parts);
      const sent = await this.sendOne(
        { to: message.to, channel: message.channel, body: message.body, parts: words },
        `${idempotencyKey}${WITHOUT_PICTURES_KEY_SUFFIX}`,
      );
      return { ...sent, picturesLeftOut: { ...refusal } };
    }
    return this.sendOne(message, idempotencyKey);
  }

  private async sendOne(message: OutboundMessage, idempotencyKey: string): Promise<SendResult> {
    this.attempts += 1;
    if (this.whileSending) {
      await this.whileSending(message);
    }
    if (this.mode === "refuse") {
      throw new DefiniteFailure("the provider refused the message");
    }
    if (this.mode === "unknown") {
      throw new Error("the request timed out");
    }
    const providerRef = `msg_${randomUUID()}`;
    // The parts as they were when sent, so a caller that changes its list later does not
    // change what was recorded.
    const kept = message.parts
      ? { ...message, parts: message.parts.map((part) => ({ ...part })) }
      : message;
    this.sent.push({ message: kept, idempotencyKey, providerRef });
    return { providerRef };
  }

  /** How a share of the contact card ends. Separate from `mode`, so a test can fail one alone. */
  cardMode: FakeMode = "ok";
  /** The chats the contact card was shared into, oldest first. */
  readonly cardsShared: string[] = [];
  /** Every try at sharing the card, including ones that then timed out or were refused. */
  cardAttempts = 0;

  async shareContactCard(chatId: string): Promise<void> {
    this.cardAttempts += 1;
    if (this.cardMode === "refuse") {
      throw new DefiniteFailure("the provider refused to share the contact card");
    }
    if (this.cardMode === "unknown") {
      throw new Error("the request timed out");
    }
    this.cardsShared.push(chatId);
  }

  /** The text of everything sent so far, oldest first. Pass a number to see one person's texts. */
  bodies(to?: string): string[] {
    return this.sent
      .filter((entry) => to === undefined || entry.message.to === to)
      .map((entry) => entry.message.body);
  }

  /**
   * The parts of each text sent so far, oldest first, as a real provider would get them:
   * the parts given, or else the body and then each picture. Pass a number to see one
   * person's texts.
   */
  partsSent(to?: string): OutboundPart[][] {
    return this.sent
      .filter((entry) => to === undefined || entry.message.to === to)
      .map(
        ({ message }): OutboundPart[] =>
          message.parts?.map((part) => ({ ...part })) ?? [
            { type: "text", value: message.body },
            ...(message.media ?? []).map((entry) => ({ type: "media" as const, url: entry.url })),
          ],
      );
  }
}
