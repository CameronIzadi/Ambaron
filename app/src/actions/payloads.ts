import { z } from "zod";

/** A text to the customer. The body may hold {{secret:name}} placeholders, filled at send time. */
export const MessagePayload = z.object({
  conversationId: z.uuid(),
  body: z.string().min(1),
  /** Sealed values for the placeholders. Opened by code only when the message is sent. */
  sealed: z.record(z.string(), z.string()).optional(),
  /** True for "I could not confirm that went through" notices, which never raise another notice. */
  notice: z.boolean().optional(),
  /**
   * Set when this text carries an approval link. The link's clock starts when the text is
   * really sent, and the text is not sent at all once its request has stopped waiting. If
   * the text clearly fails to send, its link is ended, and the request stops waiting
   * unless the buyer holds another live link for it.
   */
  approval: z
    .object({ id: z.uuid(), actionId: z.uuid(), ttlMinutes: z.number().int().positive() })
    .optional(),
  /**
   * The pictures this text carries, each named by a stored row: a product a search found.
   * Never an address and never bytes. Code resolves each row at send time to the product's
   * stored picture address. A text whose pictures cannot all be resolved is not sent.
   */
  pictures: z
    .array(z.object({ product: z.uuid() }))
    .min(1)
    .max(10)
    .optional(),
  /**
   * The products whose lines this text holds, with or without a picture. They count as
   * shown to the buyer only once this text is recorded as sent.
   */
  shows: z.array(z.uuid()).max(10).optional(),
});
export type MessagePayload = z.infer<typeof MessagePayload>;

/**
 * The text that carries a sign-in link to the website. Its words are fixed and written by
 * code, with a placeholder where the link goes. The link is sealed, and is opened only at
 * the moment the text is sent.
 */
export const SignInPayload = z.object({
  conversationId: z.uuid(),
  body: z.string().min(1),
  sealed: z.record(z.string(), z.string()),
  /**
   * The last moment this text may still go out. A link's ten minutes run from when it was
   * asked for, so a text that is late would carry a link that is nearly dead.
   */
  sendBy: z.iso.datetime(),
});
export type SignInPayload = z.infer<typeof SignInPayload>;

/**
 * Sharing the line's contact card into the buyer's chat. It says nothing: the card is the line's
 * own name and picture, set up outside this code. The chat is named by the provider's id.
 */
export const ContactCardPayload = z.object({
  conversationId: z.uuid(),
  chatId: z.uuid(),
});
export type ContactCardPayload = z.infer<typeof ContactCardPayload>;

/**
 * A payment the buyer must approve on a page before any money moves. The payee is a name and
 * nothing more: no id, no account and no number. It is cleaned before it is stored.
 */
export const PaymentPayload = z.object({
  amountCents: z.number().int().positive(),
  payee: z.string().min(1).max(80),
  reason: z.string().min(1).max(200),
  /** Set by code when an earlier payment to this payee could not be confirmed. */
  repeatAfterUnknown: z.boolean().optional(),
});
export type PaymentPayload = z.infer<typeof PaymentPayload>;
