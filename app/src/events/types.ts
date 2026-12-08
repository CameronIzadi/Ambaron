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
  /**
   * Present, and true, only when the provider recovered this text late, after the buyer sent it
   * (Linq's `reconciled_at`, src/channels/linq.ts). Such a text is kept as history and not
   * answered, except a stop and the buyer's first text (handle in src/agent/runner.ts).
   */
  late: z.literal(true).optional(),
  /**
   * When the buyer sent the text, as the provider says, when that can be read and believed; on a
   * live text as on a late one. A gate that asks whether a reply was sent after its question reads
   * this and never the arrival (src/account/google-connect.ts), and with no time it ties nothing.
   */
  sentAt: z.iso.datetime().optional(),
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
  kind: z.enum(["still_looking", "pass_ending", "pass_ended"]),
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

/** The most characters of a dealer's email kept as its text. */
export const DEALER_TEXT_MAX = 20_000;
/** The most attachments of one dealer's email that are listed. */
export const DEALER_ATTACHMENTS_MAX = 20;
/** The most DKIM signatures of one dealer's email that are kept (src/dealers/ses-inbound.ts). */
export const DKIM_DOMAINS_MAX = 10;
/** The words a provider's verdict on a dealer's email is kept in. */
export const VERDICT_WORDS = ["pass", "fail", "gray", "unknown"] as const;

/**
 * An email in to one of our thread addresses, from a dealer or, later, a shipper (the dealer
 * channel, src/dealers/types.ts). Delivered by the email provider's webhook once its signature
 * is checked, so it is an ExternalEvent. It is outside content: its run is trusted as
 * "dealer", and nothing a dealer writes is an instruction.
 *
 * The dealer channel's webhook delivers one (POST /webhooks/dealer-email, docs/dealers.md), and
 * the router stores it for the buyer whose thread has the address it was sent to. Whatever reads
 * a provider's delivery into this shape makes the text fit to store, as readLinqEvent does for
 * a text, and replaces a text past the cap whole with a fixed marker rather than cutting it.
 * The buyer is found from the address it was sent to and from nothing in its words.
 */
export const DealerMessage = z.object({
  type: z.literal("dealer.message"),
  /** Which email provider delivered it. */
  source: z.string().min(1).max(40),
  /** The provider's own id for this email. A repeat with the same id is dropped. */
  externalId: z.string().min(1).max(200),
  /** Our address it was sent to, which names the thread. */
  to: z.string().min(3).max(254),
  /** The sender's address, as the provider reports it. */
  from: z.string().min(3).max(254),
  subject: z.string().max(200),
  /** The email's words, as plain text, cleaned and capped by the reader. */
  text: z.string().max(DEALER_TEXT_MAX),
  /** The attachments, by the provider's reference: fetched only when they are needed. */
  attachments: z
    .array(
      z.object({
        ref: z.string().min(1).max(200),
        name: z.string().max(200),
        contentType: z.string().max(100),
        bytes: z.number().int().nonnegative(),
      }),
    )
    .max(DEALER_ATTACHMENTS_MAX),
  /** The email's own Message-ID, when it has one. */
  messageId: z.string().min(1).max(500).optional(),
  /** The Message-ID it answers, and the thread's, oldest first. */
  inReplyTo: z.string().min(1).max(500).optional(),
  references: z.array(z.string().min(1).max(500)).max(50).optional(),
  /**
   * The provider's verdicts on the email, in fixed words, when it gives them: whether it reads
   * as spam, carries a virus, and passed SPF, DKIM and DMARC. Kept with the stored email, so a
   * quote that fails DMARC is never taken for the dealer's. Added by the dealer channel's
   * reader (src/dealers/ses-inbound.ts).
   */
  verdicts: z
    .object({
      spam: z.enum(VERDICT_WORDS),
      virus: z.enum(VERDICT_WORDS),
      spf: z.enum(VERDICT_WORDS),
      dkim: z.enum(VERDICT_WORDS),
      dmarc: z.enum(VERDICT_WORDS),
    })
    .optional(),
  /**
   * The domain of the envelope sender, lower case, as the provider's signed notice gives it (SES's
   * `mail.source`), when it gives one. With dkimDomains, what code holds the From domain against
   * when DMARC was gray or not reported (src/dealers/sender.ts).
   */
  envelopeDomain: z.string().min(1).max(253).optional(),
  /**
   * The `d=` domain of each DKIM-Signature header of the mail, lower case, "" for a header whose
   * domain could not be read, at most DKIM_DOMAINS_MAX; left out when the mail was not signed.
   */
  dkimDomains: z.array(z.string().max(253)).max(DKIM_DOMAINS_MAX).optional(),
});
export type DealerMessage = z.infer<typeof DealerMessage>;
export type DealerVerdicts = NonNullable<DealerMessage["verdicts"]>;

/**
 * The payment provider sent word about a buyer's Buying Pass: a one-time payment, or its
 * refund. Shaped like BillingChanged and handled the same way: only a prompt for code to ask the
 * provider what is true now, with no model run. Raised by our own code from a delivery whose
 * signature was checked first, about a checkout a stored pass names (docs/pass.md, "The
 * webhook"). It names the buyer and not the pass: the checkout's id is carried nowhere.
 */
export const PassChanged = z.object({
  type: z.literal("pass.changed"),
  source: z.literal("pass"),
  /** The provider's id for its event, so that a repeat delivery is dropped. */
  externalId: z.string().min(1).max(200),
  customerId: z.uuid(),
  /** Which payment provider, such as "stripe". */
  provider: z.string().min(1).max(40),
  providerCustomerId: z.string().min(1).max(200).nullable(),
  /** For the record only: what the pass is is the provider's answer when asked. */
  providerPaymentId: z.string().min(1).max(200).nullable(),
});
export type PassChanged = z.infer<typeof PassChanged>;

/** The most of a dealer's text kept: longer ones are replaced whole by a marker. */
export const DEALER_TEXT_BODY_MAX = 2000;

/**
 * A text from a dealer to one of our numbers (docs/reaching.md, "A dealer's text"). The buyer is
 * found from the line the pair of numbers names, and from nothing in the text. Raised by our own
 * code from a delivery whose signature was checked first. Asks no model: code stores it, reads it
 * for a stop and answers in fixed words.
 */
export const DealerText = z.object({
  type: z.literal("dealer.text"),
  /** Which texting provider delivered it. */
  source: z.string().min(1).max(40),
  /** The provider's own id for its delivery. A repeat with the same id is dropped. */
  externalId: z.string().min(1).max(200),
  /** Our number it was sent to, in E.164. */
  to: z.string().regex(/^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/),
  /** The sender's number, in E.164. */
  from: z.string().regex(/^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/),
  /** The text's words, made fit to store by the reader, at most DEALER_TEXT_BODY_MAX. */
  text: z.string().min(1).max(DEALER_TEXT_BODY_MAX),
  /** How many pictures came with it. None is fetched or kept. */
  media: z.number().int().nonnegative().max(20),
  /** The provider's word that the text was one of its opt-out keywords, when it said so. */
  providerStop: z.boolean(),
});
export type DealerText = z.infer<typeof DealerText>;

/** The only events a webhook may deliver. */
export const ExternalEvent = z.discriminatedUnion("type", [
  MessageReceived,
  DealerMessage,
  DealerText,
]);
export type ExternalEvent = z.infer<typeof ExternalEvent>;

export const InboundEvent = z.discriminatedUnion("type", [
  MessageReceived,
  OutsideReport,
  TimerFired,
  ApprovalGranted,
  SearchFound,
  BillingChanged,
  DealerMessage,
  PassChanged,
  DealerText,
]);
export type InboundEvent = z.infer<typeof InboundEvent>;
