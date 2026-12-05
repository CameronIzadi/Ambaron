import { randomUUID } from "node:crypto";
import { isLinqOptOutKeyword } from "./linq.js";
import { WITHOUT_PICTURES_KEY_SUFFIX, withoutPictures } from "./pictures.js";
import {
  type ChatHealth,
  DefiniteFailure,
  type MessagingAdapter,
  type OutboundMessage,
  type OutboundPart,
  type ProviderRefusal,
  RecipientOptedOut,
  type SendResult,
} from "./types.js";

/** The status and code a provider refuses with once a recipient has opted out (Linq's). */
export const FAKE_OPTED_OUT = { status: 403, code: 2024 } as const;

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
  refusePictures: ProviderRefusal | undefined;
  /** The texts refused for their pictures, as they were offered. */
  readonly refusedForPictures: { message: OutboundMessage; idempotencyKey: string }[] = [];

  /**
   * The recipients the provider holds an opt-out for, as Linq does by its documentation as read
   * on 2026-11-30: it refuses every send to them with HTTP 403 and code 2024 before queuing,
   * except one that asks to override the opt-out (`confirmsOptOut`), until they send anything
   * that is not an opt-out keyword. Add to it with optOutAtProvider, or let `heard` add to it.
   */
  readonly optedOutAtProvider = new Set<string>();
  /**
   * Set, a recipient's text heard through `heard` that is one of Linq's opt-out keywords
   * (isLinqOptOutKeyword) puts them in `optedOutAtProvider`, as Linq would. Off unless a test
   * asks, so that tests about other things keep sending after a buyer's STOP.
   */
  readsOptOutKeywords = false;
  /**
   * Every request that asked to override an opt-out, refused or not, oldest first. For tests
   * that count them: one for each opt-out, and never a second try.
   */
  readonly overridesAsked: { to: string; idempotencyKey: string }[] = [];
  /** The sends refused because the recipient had opted out at the provider. */
  readonly refusedAsOptedOut: { message: OutboundMessage; idempotencyKey: string }[] = [];

  /**
   * The chat health the stand-in reports for each recipient, as Linq's answer to a send carries
   * it: set with setChatHealth, given in every send's result to that number from then on. A test
   * that needs the status to move with what was sent passes `chatHealthFor`, which wins.
   */
  readonly chatHealth = new Map<string, ChatHealth>();
  chatHealthFor: ((to: string) => ChatHealth | undefined) | undefined;

  /** Says the provider reports this status for the number's chat, changed at `updatedAt`. */
  setChatHealth(to: string, status: ChatHealth["status"], updatedAt: Date): void {
    this.chatHealth.set(to, { status, updatedAt });
  }

  /** Says the provider holds an opt-out for this number from now on. */
  optOutAtProvider(to: string): void {
    this.optedOutAtProvider.add(to);
  }

  /**
   * A text from a recipient, as the provider sees it before passing it on. Anything that is not
   * an opt-out keyword lifts the provider's block on them; with `readsOptOutKeywords`, a keyword
   * sets it.
   */
  heard(from: string, body: string): void {
    if (!isLinqOptOutKeyword(body)) {
      this.optedOutAtProvider.delete(from);
    } else if (this.readsOptOutKeywords) {
      this.optedOutAtProvider.add(from);
    }
  }

  async send(message: OutboundMessage, idempotencyKey: string): Promise<SendResult> {
    const parts = message.parts ?? [
      { type: "text" as const, value: message.body },
      ...(message.media ?? []).map((entry) => ({ type: "media" as const, url: entry.url })),
    ];
    // As the Linq adapter does: the override is for one request of words alone.
    if (message.confirmsOptOut === true && parts.some((part) => part.type === "media")) {
      throw new DefiniteFailure("a text that answers an opt-out may not carry a picture");
    }
    if (message.confirmsOptOut === true) {
      this.overridesAsked.push({ to: message.to, idempotencyKey });
    }
    if (this.optedOutAtProvider.has(message.to) && message.confirmsOptOut !== true) {
      this.attempts += 1;
      this.refusedAsOptedOut.push({ message, idempotencyKey });
      // Final: nothing is offered again, words alone or otherwise.
      throw new RecipientOptedOut(
        `the provider refused the text and nothing was queued: HTTP ${FAKE_OPTED_OUT.status}, code ${FAKE_OPTED_OUT.code}`,
        FAKE_OPTED_OUT.status,
        FAKE_OPTED_OUT.code,
      );
    }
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
    // Read after the text is counted as sent, so a test's own rule can count this one too.
    const health = this.chatHealthFor?.(message.to) ?? this.chatHealth.get(message.to);
    return { providerRef, ...(health ? { chatHealth: { ...health } } : {}) };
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
