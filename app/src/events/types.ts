import { z } from "zod";

const E164 = /^\+[1-9]\d{6,14}$/;

/** A text from a customer, as delivered by the texting provider. */
export const MessageReceived = z.object({
  type: z.literal("message.received"),
  /** Which provider delivered it, such as "linq". */
  source: z.string().min(1).max(40),
  /** The provider's own id for this message. A repeat with the same id is dropped. */
  externalId: z.string().min(1).max(200),
  channel: z.enum(["imessage", "sms"]),
  from: z.string().regex(E164),
  body: z.string().min(1).max(10_000),
  /**
   * The provider's own id for the chat this text came in, when it gives one. The line's
   * contact card is shared into a chat by this id. Only a UUID is taken, because the id
   * goes into the path of a request.
   */
  chatId: z.uuid().optional(),
});

/**
 * Someone else's words about the buyer: a report that our own code received from outside and
 * hands to the router. Never delivered by a webhook, so it is not an ExternalEvent. It is
 * outside content and not trusted: its run may tell the buyer and take notes, and nothing more.
 * The id is supplied by whoever raises it, so that a second hand-over is dropped.
 */
export const OutsideReport = z.object({
  type: z.literal("outside.report"),
  /** A short label for where the report came from. */
  source: z.string().min(1).max(60),
  externalId: z.string().min(1).max(200),
  customerId: z.uuid(),
  /** What was said, in the other side's words. */
  summary: z.string().max(4000),
});

/** A scheduled check found something. Made by our own code, never by a webhook. */
export const TimerFired = z.object({
  type: z.literal("timer.fired"),
  source: z.literal("schedule"),
  externalId: z.string().min(1).max(200),
  customerId: z.uuid(),
  kind: z.enum(["still_looking"]),
  data: z.record(z.string(), z.unknown()),
});

/** The buyer tapped an approval link. Made by our own code, never by a webhook. */
export const ApprovalGranted = z.object({
  type: z.literal("approval.granted"),
  source: z.literal("approval"),
  externalId: z.string().min(1).max(200),
  customerId: z.uuid(),
  actionId: z.uuid(),
});

/** The most cars one check reports (docs/searches.md, "The check"). */
export const MOST_FOUND_ITEMS = 8;

/**
 * A scheduled check of a buyer's search found something worth judging (docs/searches.md,
 * docs/alerts.md). Raised only by the check, never by a webhook, a tool or a model. Its run
 * is trusted as "alert". The id is the search's id and its check count, so that a second
 * hand-over of the same check is dropped.
 */
export const SearchFound = z.object({
  type: z.literal("search.found"),
  source: z.literal("check"),
  externalId: z.string().min(1).max(200),
  customerId: z.uuid(),
  searchId: z.uuid(),
  checkCount: z.number().int().nonnegative(),
  items: z
    .array(
      z.object({
        listingId: z.uuid(),
        kind: z.enum(["new", "price_drop", "gone"]),
      }),
    )
    .min(1)
    .max(MOST_FOUND_ITEMS),
});
export type SearchFound = z.infer<typeof SearchFound>;

/**
 * The payment provider sent word about a buyer's customer of theirs (docs/billing.md). Raised
 * by our own code from a delivery whose signature was checked first, so it is not an
 * ExternalEvent. The id is the provider's id for its event, so that a repeat delivery is
 * dropped. It is only a prompt: code asks the provider for the buyer's plan now, applies that,
 * and sends fixed wording, with no model run. What the delivery itself said of a plan or a
 * state is not carried: nothing could rightly read it (rule 12 there). An event stored before
 * that has those fields still parses, and they are dropped.
 */
export const BillingChanged = z.object({
  type: z.literal("billing.changed"),
  source: z.literal("billing"),
  externalId: z.string().min(1).max(200),
  customerId: z.uuid(),
  /** Which payment provider, such as "stripe". */
  provider: z.string().min(1).max(40),
  providerCustomerId: z.string().min(1).max(200).nullable(),
  /** For the record only: the plan's subscription is the one the provider names when asked. */
  providerSubscriptionId: z.string().min(1).max(200).nullable(),
});
export type BillingChanged = z.infer<typeof BillingChanged>;

/** The only events a webhook may deliver. */
export const ExternalEvent = z.discriminatedUnion("type", [MessageReceived]);
export type ExternalEvent = z.infer<typeof ExternalEvent>;

export const InboundEvent = z.discriminatedUnion("type", [
  MessageReceived,
  OutsideReport,
  TimerFired,
  ApprovalGranted,
  SearchFound,
  BillingChanged,
]);
export type InboundEvent = z.infer<typeof InboundEvent>;
