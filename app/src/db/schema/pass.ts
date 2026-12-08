// Tables of the Buying Pass and the dealer channel: the pass and its payment, dealer threads,
// their emails and written quotes, and Ambaron's own list of dealers with their no.
//
// How a table is added here, the same for every file in this folder (README, "Layout"):
// - Declare it with pgTable, as src/db/schema.ts does. Import what it links to (customers and
//   the rest) from "../schema.js"; never import this file from there, so the two cannot load
//   each other.
// - Export it from here. src/db/client.ts hands every file of this folder to the database
//   handle, and drizzle.config.ts reads every file of it, so `npm run db:generate` writes the
//   table's migration and the run's typed queries know it.
// - Then, as for any table, write its grants and row-security policy in a hand-written
//   migration, named for the run role ambaron_app (AGENTS.md, "Schema change"):
//   test/architecture.test.ts reads every migration and fails on a table with a customer's data
//   and no policy.

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { QuoteLineKind } from "../../dealers/quotes.js";
import { actions, customers, events, listings, type PaidPlan } from "../schema.js";

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Where a pass stands (docs/pass.md). "offered": a checkout was made for it and is not known
 * to be paid. "live": the provider said it was paid. "ended": it is over, for the reason in
 * end_reason. A CHECK in drizzle/0009_pass_rights.sql holds the column to these words.
 */
export type PassStatus = "offered" | "live" | "ended";

/**
 * Why a pass ended (docs/pass.md, rules 7 to 13). "checkout_expired": its checkout expired
 * unpaid. "expired": it reached its end. "purchased": the buyer said they bought a car and
 * confirmed it. "cancelled": the buyer cancelled after outreach had begun, with no refund.
 * "refunded": it was refunded in full, by us (refund_case says which case) or at the provider.
 * "disputed": the buyer's bank was asked to reverse the payment.
 */
export type PassEndReason =
  | "expired"
  | "purchased"
  | "cancelled"
  | "refunded"
  | "disputed"
  | "checkout_expired";

/** What the buyer asked for with end_buying_pass, while their answer to its question is waited for. */
export type PassEndAsk = "cancel" | "bought_a_car";

/**
 * Why a pass was refunded in full. The two cases code refunds (docs/pass.md, rule 12):
 * "cancel_before_outreach", the buyer cancelled before any dealer email went out, and
 * "our_failure", a failure of ours kept outreach from starting. "at_provider": the provider
 * says the payment was refunded in full and no refund of ours was decided: one made by hand.
 */
export type PassRefundCase = "cancel_before_outreach" | "our_failure" | "at_provider";

/** A refund's status as Stripe's Refund object gives it ("The Refund object", 2026-11-30). */
export type ProviderRefundStatus =
  | "pending"
  | "requires_action"
  | "succeeded"
  | "failed"
  | "canceled";

/**
 * Where a pass's refund stands: owed (decided, not yet sent, waiting for the payment's present
 * state), requested (a send is recorded; Stripe's record says what became of it), gone_through
 * (Stripe says ours succeeded), stopped (no refund from us after all: the payment was disputed,
 * refunded in full by someone else, or paid another way by the owner), or needs_owner (an outcome
 * code does not settle by itself, listed by `npm run passes -- owed`). Only forward: a trigger in
 * the pass_end_rights migration holds the moves (docs/pass.md, rule 12).
 */
export type RefundState = "owed" | "requested" | "gone_through" | "stopped" | "needs_owner";

/** Why a refund stopped: only with the state stopped. */
export const STOPPED_REASONS = ["disputed", "refunded_elsewhere", "paid_another_way"] as const;

/**
 * Why a refund needs the owner: only with the state needs_owner (docs/pass.md, "Every outcome of
 * a refund"). balance_short: Stripe holds ours pending for the balance; balance_gave_up: it failed
 * for the balance after 45 days; requires_action, stopped_by_hand (cancelled in the Dashboard),
 * returned (the bank sent it back): Stripe's record of ours; mismatch: the payment or what was
 * captured is not what the pass recorded; unknown_after_a_day, unknown_after_replay: no refund
 * of ours is known and no more may be sent; refused: Stripe refused the request (its code in
 * refund_detail); found_other_refunds: the payment has refunds nobody here made, so code sends
 * nothing; ambiguous_refunds: more than one could be ours; provider_refund_failed: a refund made
 * at the provider that had closed the pass later failed.
 */
export const OWNER_REASONS = [
  "balance_short",
  "balance_gave_up",
  "requires_action",
  "returned",
  "stopped_by_hand",
  "mismatch",
  "unknown_after_a_day",
  "unknown_after_replay",
  "refused",
  "found_other_refunds",
  "ambiguous_refunds",
  "provider_refund_failed",
] as const;

/** Why a refund stopped or needs the owner, in the outcomes table's words (docs/pass.md). */
export type RefundReason = (typeof STOPPED_REASONS)[number] | (typeof OWNER_REASONS)[number];

/**
 * One row for each checkout Ambaron made for a Buying Pass (docs/pass.md). Written only by
 * owner-role code (src/billing/pass-store.ts), and only from what the payment provider says when
 * asked. The run role may read the columns a buyer's own run needs to say what the pass is, and
 * nothing of the provider's: not its ids, the promotion code or the amount.
 */
export const passes = pgTable(
  "passes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    status: text("status").$type<PassStatus>().notNull().default("offered"),
    endReason: text("end_reason").$type<PassEndReason>(),
    /** The adapter whose ids these are, as billing_accounts.provider: "stripe" or "stand-in". */
    provider: text("provider").notNull(),
    /** The provider's id for the checkout made for this pass. */
    providerSessionId: text("provider_session_id").notNull(),
    /** The provider's id for the payment, once the provider has named one. */
    providerPaymentId: text("provider_payment_id"),
    offeredAt: ts("offered_at").notNull(),
    /** The database's own clock when the provider's answer that it was paid was applied. */
    boughtAt: ts("bought_at"),
    startsAt: ts("starts_at"),
    /** starts_at plus PASS_DAYS. */
    endsAt: ts("ends_at"),
    endedAt: ts("ended_at"),
    /** The promotion code the provider says was used, cleaned and capped, or null. */
    promotionCode: text("promotion_code"),
    /** What the provider says was paid, in cents: 0 for a checkout a code made free. */
    amountPaidCents: integer("amount_paid_cents"),
    /**
     * Moved on by one each time anything starts to ask the provider about this pass. An answer
     * is applied only while the number is still the one its ask started with, as
     * billing_accounts.lookup_seq is for a plan (docs/billing.md, rule 12).
     */
    lookupSeq: integer("lookup_seq").notNull().default(0),
    /** When housekeeping is to ask the provider about this pass, or null when nothing is owed. */
    reconcileDueAt: ts("reconcile_due_at"),
    /**
     * What the buyer asked end_buying_pass for, while their YES or NO to its question is waited
     * for, and when it was asked. Both null, or both set, on a live pass only. The run role may
     * read both, so the note a run is given can say a question is waiting.
     */
    endAskedReason: text("end_asked_reason").$type<PassEndAsk>(),
    endAskedAt: ts("end_asked_at"),
    /** The key of the text that asked the question, so the YES can be matched to it. */
    endQuestionKey: text("end_question_key"),
    /**
     * The question's own action, paired with the customer id by a foreign key: the one the owner
     * recorded for this request, never one a run wrote under the same key.
     */
    endQuestionActionId: uuid("end_question_action_id"),
    /** Why the pass is refunded in full, once that is decided or found, or null. */
    refundCase: text("refund_case").$type<PassRefundCase>(),
    refundDecidedAt: ts("refund_decided_at"),
    /** When the provider was found to have refunded the payment in full. */
    refundMadeAt: ts("refund_made_at"),
    /** What the provider says has been refunded of the payment, in cents, when it has said. */
    refundedCents: integer("refunded_cents"),
    /** When the provider was first found to say the payment is disputed. */
    disputedAt: ts("disputed_at"),
    /**
     * A refund of ours is a stored obligation from the moment it is decided (docs/pass.md,
     * rule 12): its state, the reason when it is stopped or is the owner's to act on, what is owed
     * back in cents (fixed when it is decided), Stripe's own record of the one refund (its id and
     * status as Stripe gave them), and when its one request was first sent.
     */
    refundState: text("refund_state").$type<RefundState>(),
    refundReason: text("refund_reason").$type<RefundReason>(),
    refundAmountCents: integer("refund_amount_cents"),
    providerRefundId: text("provider_refund_id"),
    providerRefundStatus: text("provider_refund_status").$type<ProviderRefundStatus>(),
    /**
     * When the one request left, on the database's clock, written at the door immediately before
     * it (docs/pass.md, rule 12). Null while no request has left. The 24 hours a key is kept are
     * counted from it.
     */
    refundRequestedAt: ts("refund_requested_at"),
    /** When the one permitted replay of the same keyed request left, or null. */
    refundReplayedAt: ts("refund_replayed_at"),
    /**
     * What the owner's list shows beside a needs_owner reason: Stripe's code for a refusal, or what
     * the read of the payment's refunds showed (counts and statuses, in code's words).
     */
    refundDetail: text("refund_detail"),
    /**
     * For a refund the bank returned, that the owner paid the buyer another way: who, how, in
     * his own words, and when it was recorded (`npm run passes -- paid-another-way`). No money
     * moves with it; it closes the obligation.
     */
    paidAnotherWayBy: text("paid_another_way_by"),
    paidAnotherWayHow: text("paid_another_way_how"),
    paidAnotherWayAt: ts("paid_another_way_at"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("passes_provider_session").on(t.provider, t.providerSessionId),
    // At most one live pass, and one open checkout, for a buyer. Code holds both under the
    // buyer's lock; these are the database's backstop.
    uniqueIndex("passes_one_live").on(t.customerId).where(sql`${t.status} = 'live'`),
    uniqueIndex("passes_one_offered").on(t.customerId).where(sql`${t.status} = 'offered'`),
    index("passes_reconcile_due").on(t.reconcileDueAt),
    // A payment is one pass's: a delivery about it finds that pass and no other.
    uniqueIndex("passes_payment")
      .on(t.provider, t.providerPaymentId)
      .where(sql`${t.providerPaymentId} is not null`),
    index("passes_live_ends").on(t.endsAt).where(sql`${t.status} = 'live'`),
  ],
);

/**
 * The texts about a pass the buyer did not ask for (docs/pass.md, rule 14): the money notices, the
 * text that a pass is live, and the two texts about its end.
 */
export type PassNoticeKind =
  | "refund_gone_through"
  | "disputed"
  | "refunded_elsewhere"
  | "our_failure"
  | "pass_live"
  | "pass_ending"
  | "pass_ended";

/**
 * One text about a pass the buyer did not ask for, kept so that nothing of it is lost to STOP or
 * the night (docs/pass.md, rule 14): its own action when one was recorded (null when it was kept
 * for a buyer who had said STOP before it was written), the catch-up text it was reserved for,
 * and when it was settled, told or dropped as no longer true. Written only by owner code
 * (src/billing/pass-store.ts); the run role has no right on it.
 */
export const passNotices = pgTable(
  "pass_notices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    passId: uuid("pass_id").notNull(),
    kind: text("kind").$type<PassNoticeKind>().notNull(),
    actionId: uuid("action_id"),
    reservedActionId: uuid("reserved_action_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
    doneAt: ts("done_at"),
    done: text("done").$type<"told" | "dropped">(),
  },
  (t) => [
    uniqueIndex("pass_notices_pass_kind").on(t.passId, t.kind),
    index("pass_notices_open").on(t.customerId).where(sql`${t.doneAt} is null`),
  ],
);

// The dealer channel (docs/dealers.md).

export type DealerThreadStatus = "open" | "closed";

/** How a thread's dealer was reached first: which of the addresses of reachOf (src/dealers/reach.ts). */
export type ReachedBy = "agreed_address" | "published_sales_address" | "internet_sales_person";

/**
 * What came back from a dealer written to, in addendum 2's words. Null until the piece that reads
 * a dealer's reply classifies it; this build sets only "opt_out" (docs/dealers.md, "A dealer's no").
 */
export type DealerReply =
  | "no_reply"
  | "full_quote"
  | "partial_price"
  | "asked_for_phone_or_call"
  | "asked_to_text"
  | "visit_required"
  | "car_gone"
  | "wrong_car"
  | "opt_out"
  | "quote_in_attachment"
  | "needs_free_text"
  | "asked_about_ambaron";

/**
 * What one inbound email was, as its dealer's run recorded it (docs/dealers.md, "A dealer's run"):
 * the thread's classes that a model may say, "other" for anything else, and "full_quote", which
 * only code sets. "no_reply" is a thread's, never an email's. "quote_in_attachment": the price is
 * only in an attachment, which this build cannot open; "needs_free_text": the email asks or says
 * something none of the fixed replies answers; "asked_about_ambaron": the dealer asks who or what
 * Ambaron is, whether the buyer is real, who pays, or whether the dealer is charged.
 */
export type DealerEmailClass =
  | "full_quote"
  | "partial_price"
  | "asked_for_phone_or_call"
  | "asked_to_text"
  | "visit_required"
  | "car_gone"
  | "wrong_car"
  | "opt_out"
  | "quote_in_attachment"
  | "needs_free_text"
  | "asked_about_ambaron"
  | "other";

/** Why code closed a thread, in fixed words (docs/dealers.md, "A dealer's no"). */
/**
 * Why code closed a thread, in fixed words (docs/dealers.md, "A dealer's no"). "stop_unverified":
 * a reply asked to stop from a sender code could not hold to the dealership, so only that one
 * thread was closed and nothing was suppressed.
 */
export type ThreadCloseReason = "opt_out" | "complaint" | "bounce" | "stop_unverified";

/**
 * One thread of email between one buyer and one dealer or shipper, on an address of its own
 * (src/dealers/threads.ts). The address is never reused: a closed thread keeps its row and its
 * address for good, and mail to it is still stored, marked as having come after the close. A run
 * may read a thread and never write one: a thread is opened only by owner-role code after its
 * checks (openDealerThread in src/dealers/open-thread.ts), and closed only by owner-role code. A
 * dealer's thread of a Buying Pass names the pass, the car and the dealer on Ambaron's list; one
 * thread for a buyer's pass and a dealer, whatever the car.
 */
export const dealerThreads = pgTable(
  "dealer_threads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    counterparty: text("counterparty").$type<"dealer" | "shipper">().notNull(),
    /** Our address for this thread, lower case. Unique for good. */
    ourAddress: text("our_address").notNull(),
    /** The dealer's or shipper's address, lower case. */
    theirAddress: text("their_address").notNull(),
    status: text("status").$type<DealerThreadStatus>().notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    /** The Buying Pass the thread was opened under, paired with the customer id. */
    passId: uuid("pass_id"),
    /** The car the thread was opened about, paired with the customer id; null once its row is swept. */
    listingId: uuid("listing_id"),
    /** The dealer on Ambaron's list (dealers). */
    dealerId: uuid("dealer_id").references(() => dealers.id),
    /** Which wave of the pass's outreach opened it: 1 or 2. */
    wave: integer("wave"),
    reachedBy: text("reached_by").$type<ReachedBy>(),
    /** What came back, once classified. */
    reply: text("reply").$type<DealerReply>(),
    /** Why code closed it, when code did. */
    closeReason: text("close_reason").$type<ThreadCloseReason>(),
  },
  (t) => [
    uniqueIndex("dealer_threads_our_address").on(t.ourAddress),
    index("dealer_threads_customer").on(t.customerId),
    uniqueIndex("dealer_threads_pass_dealer").on(t.customerId, t.passId, t.dealerId),
    index("dealer_threads_dealer").on(t.dealerId),
  ],
);

/** The words a provider's verdict on an inbound email is kept in (DealerMessage's verdicts). */
export type DealerEmailVerdicts = Record<
  "spam" | "virus" | "spf" | "dkim" | "dmarc",
  "pass" | "fail" | "gray" | "unknown"
>;

/** One attachment of an inbound email, by reference: its bytes are fetched only when needed. */
export type DealerEmailAttachment = {
  ref: string;
  name: string;
  contentType: string;
  bytes: number;
};

/**
 * Every email of a thread, in and out, kept as stored: the run role may add one and never change
 * or delete one. An outgoing email is written in the step that records its action as sent, with
 * the Message-ID and the reference the provider reported; an inbound one by the run of its
 * dealer.message event, as the router cleaned it. Unique on the action and on the event, so a
 * second handling stores nothing twice. A bounce or a complaint is recorded on an outgoing one
 * in `delivery`, by the owner role only.
 */
export const dealerEmails = pgTable(
  "dealer_emails",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * The order emails were stored in, given by the database alone, as a written quote's is: a
     * trigger sets it from the sequence on every insert, whatever the insert named. Two emails can
     * share a time, never a seq, so a thread's References are always in one order. The 0 code
     * writes is only a placeholder the trigger replaces; the column has no default of its own.
     */
    seq: bigint("seq", { mode: "number" })
      .notNull()
      .$defaultFn(() => 0),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => dealerThreads.id),
    direction: text("direction").$type<"out" | "in">().notNull(),
    fromAddress: text("from_address").notNull(),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    text: text("text").notNull(),
    attachments: jsonb("attachments").$type<DealerEmailAttachment[]>().notNull().default([]),
    /** The email's Message-ID: for an outgoing one, the provider's, as it reported it. */
    messageId: text("message_id"),
    inReplyTo: text("in_reply_to"),
    /** The provider's own reference: for an outgoing one, its id for the send. */
    providerRef: text("provider_ref"),
    /** The provider's verdicts on an inbound email. Null for an outgoing one. */
    verdicts: jsonb("verdicts").$type<DealerEmailVerdicts>(),
    /**
     * For an inbound email: the domain of its envelope sender as the provider's signed notice gave
     * it (SES's `mail.source`), lower case; null when it gave none, for one stored before the
     * column, and for an outgoing one. Kept raw, beside the verdicts: who the dealership is is
     * worked out from it when asked (src/dealers/sender.ts).
     */
    envelopeDomain: text("envelope_domain"),
    /**
     * For an inbound email: the `d=` domain of each DKIM-Signature header, lower case, "" for one
     * that could not be read; empty when unsigned, for one stored before the column, and for an
     * outgoing one.
     */
    dkimDomains: text("dkim_domains").array().notNull().default([]),
    /**
     * For an inbound email: whether its sender is the thread's other side. Mail to a thread's
     * address from anyone else is kept, and marked so. Null for an outgoing one.
     */
    senderMatches: boolean("sender_matches"),
    /** For an inbound email: true when it came after its thread was closed. Null for an outgoing one. */
    afterClose: boolean("after_close"),
    /** For an outgoing email: null, or "bounced" or "complained", as the provider reported. */
    delivery: text("delivery").$type<"bounced" | "complained">(),
    /**
     * For an inbound email: what it was, as the dealer's run recorded it (record_dealer_reply),
     * or "full_quote" when code found a quote of it that passes checkQuote. Null until then.
     * Written by the owner only (src/dealers/reply-class.ts).
     */
    replyClass: text("reply_class").$type<DealerEmailClass>(),
    /**
     * For an inbound email that started no model run: why not, in fixed words
     * (DEALER_RUN_NOT_STARTED in src/dealers/run-gate.ts). Written by the owner only.
     */
    noRunReason: text("no_run_reason"),
    /**
     * For an inbound email that starts a model run: when code reserved that run, in the step that
     * decided it (src/dealers/dealer-runs.ts). A run tried again for the same email reserves
     * nothing more. Written by the owner only.
     */
    runAt: timestamp("run_at", { withTimezone: true }),
    /** The outgoing email's action. */
    actionId: uuid("action_id").references(() => actions.id),
    /** The inbound email's event. */
    eventId: uuid("event_id").references(() => events.id),
    /**
     * How it came: "email", by mail to the thread's address; "desk", typed by the dealership on
     * the thread's Desk page (docs/dealers.md, "The Desk link"), which holds no event, verdicts or
     * attachments: its words are code's own setting-out of what the dealership typed, and the
     * Desk link's token is what says it is the dealership's. Written as "desk" by the owner only.
     */
    via: text("via").$type<"email" | "desk">().notNull().default("email"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("dealer_emails_action").on(t.actionId),
    uniqueIndex("dealer_emails_event").on(t.eventId),
    index("dealer_emails_thread").on(t.threadId, t.seq),
    index("dealer_emails_provider_ref").on(t.providerRef),
  ],
);

// Ambaron's own list of dealers, and a dealer's no (docs/dealers.md, "The dealer list").

/** Where the reader of a dealer's site stopped when the site refused it (SiteReading.stoppedAt). */
export type SiteStep = "robots" | "home" | "later_page";

/** What one MX lookup said of a published address's domain (src/dealers/mail-servers.ts). */
export type MailServerCheck = "accepts" | "null_mx" | "no_mx" | "no_domain" | "not_known";

/** A field of a dealer's inquiry form, as the reader found it (FormField in src/dealers/site.ts). */
export type StoredFormField = {
  kind:
    | "first_name"
    | "last_name"
    | "full_name"
    | "email"
    | "phone"
    | "zip"
    | "message"
    | "consent"
    | "other";
  /** For a field of kind "other" only: its visible label, cleaned and cut. Null otherwise. */
  label: string | null;
  required: boolean;
};

/** How a dealer's agreed address came onto the list: its invite link, a reply Cameron logged, or a thread. */
export type OptInDoor = "invite" | "logged_reply" | "thread";

/**
 * One row a dealer: who it is as the listings provider knows it (its id, name and website, and
 * nothing more of the provider's), what Ambaron learned from the dealer's own site, and the
 * address the dealer agreed to, once that agreement is confirmed. No customer id: a dealer is the
 * same for every buyer. The run role may read it and write nothing; every write is owner-role code
 * in src/dealers/directory.ts. A dealer is stored only when a buyer's pass or a buyer's request
 * for the reach names it, or when Cameron invites it. Nothing deletes one.
 */
export const dealers = pgTable(
  "dealers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The listings provider whose id this is, as listings.provider: "visor" or "stand-in". */
    provider: text("provider").notNull(),
    /** The provider's own id for the dealer. */
    providerRef: text("provider_ref").notNull(),
    name: text("name").notNull(),
    /** The dealer's website as the provider gives it, held to the listings rule for an address. */
    website: text("website"),
    firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
    /** A sales address a visitor can see on the dealer's own site, lower case. */
    publishedAddress: text("published_address"),
    addressKind: text("address_kind").$type<"role" | "internet_sales_staff">(),
    addressSourceUrl: text("address_source_url"),
    /** True when a visitor could see it; the reader takes no other. */
    addressVisible: boolean("address_visible"),
    /** The words beside it, cleaned and capped: a title, never a person's name. */
    addressTitle: text("address_title"),
    addressFoundAt: ts("address_found_at"),
    /**
     * Whether the published address's domain accepts mail, as one MX lookup answered when the
     * address was taken (src/dealers/mail-servers.ts). Set exactly when an address is. Only
     * "accepts" lets the address be used.
     */
    addressMail: text("address_mail").$type<MailServerCheck>(),
    /** When that lookup was made. */
    addressMailCheckedAt: ts("address_mail_checked_at"),
    formUrl: text("form_url"),
    formFields: jsonb("form_fields").$type<StoredFormField[]>(),
    /** True when the form's page loads a known challenge script. Recorded, never acted on. */
    formChallenge: boolean("form_challenge"),
    /** False when the form had more fields than the reader reads: what it demands is then not known. */
    formComplete: boolean("form_complete"),
    /** True when a page seemed to build its form by script, so its HTML showed none. */
    formByScript: boolean("form_by_script").notNull().default(false),
    formFoundAt: ts("form_found_at"),
    siteMaker: text("site_maker"),
    siteState: text("site_state")
      .$type<"unread" | "read" | "refused" | "unreadable">()
      .notNull()
      .default("unread"),
    siteRefusedStep: text("site_refused_step").$type<SiteStep>(),
    siteReadAt: ts("site_read_at"),
    /** The address the dealer agreed to, set only when that agreement is confirmed. */
    agreedAddress: text("agreed_address"),
    agreedVia: text("agreed_via").$type<OptInDoor>(),
    agreedAt: ts("agreed_at"),
    /** The confirmed opt-in behind the agreed address (dealer_optins, which no run may read). */
    agreedOptinId: uuid("agreed_optin_id"),
    /** The one time the fixed question about future requests was put to this dealer. */
    askedAboutFutureAt: ts("asked_about_future_at"),
    /**
     * Until when a reach has claimed the reading of this dealer's site, so two reaches never read
     * it at once (docs/pass.md, "The reach shown before paying"). A lease: it lapses by itself.
     */
    siteClaimedUntil: ts("site_claimed_until"),
    /** Whose claim it is: storing the reading and letting the claim go both need it. */
    siteClaimToken: uuid("site_claim_token"),
  },
  (t) => [uniqueIndex("dealers_provider_ref").on(t.provider, t.providerRef)],
);

/**
 * A dealer's no: an address, or a whole dealer, that is never written to again, for any buyer.
 * Shared, as the list is: the run role may read it, so the grant and the outbox's claim can ask,
 * and write nothing. What a suppression was read from (a buyer's email, a provider's report) is
 * in dealer_suppression_sources, which no run may read. Nothing deletes one.
 */
export const dealerSuppressions = pgTable(
  "dealer_suppressions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scope: text("scope").$type<"address" | "dealer">().notNull(),
    /** For scope "address": the address, lower case. */
    address: text("address"),
    /** For scope "dealer": the dealer. */
    dealerId: uuid("dealer_id").references(() => dealers.id),
    reason: text("reason").$type<"opt_out" | "complaint" | "bounce" | "manual">().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("dealer_suppressions_address").on(t.address).where(sql`${t.scope} = 'address'`),
    uniqueIndex("dealer_suppressions_dealer").on(t.dealerId).where(sql`${t.scope} = 'dealer'`),
  ],
);

/**
 * What each suppression was read from: a stored email of a buyer's (its id with its buyer's id),
 * a provider's report by its reference, or a note of Cameron's. Owner only: the run role has no
 * right here at all, so a buyer's run reading the do-not-contact record learns no other buyer's
 * id or email.
 */
export const dealerSuppressionSources = pgTable(
  "dealer_suppression_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    suppressionId: uuid("suppression_id")
      .notNull()
      .references(() => dealerSuppressions.id),
    customerId: uuid("customer_id").references(() => customers.id),
    emailId: uuid("email_id"),
    reportRef: text("report_ref"),
    note: text("note"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("dealer_suppression_sources_suppression").on(t.suppressionId)],
);

/**
 * An invite link Cameron made for one dealer, to paste into his own email. Only the token's hash
 * is kept. One live invite a dealer: making a new one withdraws the old. Owner only.
 */
export const dealerInvites = pgTable(
  "dealer_invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    dealerId: uuid("dealer_id")
      .notNull()
      .references(() => dealers.id),
    tokenHash: text("token_hash").notNull(),
    /** The address Cameron is writing to with this link (`invite --to`), lower case: evidence of who was invited. */
    invitedAddress: text("invited_address").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    withdrawnAt: ts("withdrawn_at"),
  },
  (t) => [
    uniqueIndex("dealer_invites_token").on(t.tokenHash),
    uniqueIndex("dealer_invites_one_live")
      .on(t.dealerId)
      .where(sql`${t.usedAt} is null and ${t.withdrawnAt} is null`),
  ],
);

/**
 * A dealer's yes to future requests at an address it names, by one of three doors, with who
 * agreed, when, and the evidence. Used for nobody until it is confirmed. Never deleted. Owner
 * only: it holds a person's name, a token's hash, and, for a yes given in a thread, the stored
 * email's id with its buyer's id (customer_id), which the run role must never read.
 */
export const dealerOptins = pgTable(
  "dealer_optins",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    dealerId: uuid("dealer_id")
      .notNull()
      .references(() => dealers.id),
    door: text("door").$type<OptInDoor>().notNull(),
    /** The invite it came through, for the invite door. */
    inviteId: uuid("invite_id").references(() => dealerInvites.id),
    designatedAddress: text("designated_address").notNull(),
    agreedByName: text("agreed_by_name"),
    agreedByRole: text("agreed_by_role"),
    agreedAt: ts("agreed_at").notNull(),
    /** The page's submitted fields as one text, or the reply's words, cleaned and capped. */
    evidence: text("evidence"),
    /** For a logged reply: the address the reply came from (`log-reply --from`). Evidence only: it decides nothing. */
    replyFrom: text("reply_from"),
    /**
     * True when the designated address is on neither the invited address's domain nor the dealer
     * website's. Set at every door that has an invite, whatever DEALER_CONFIRM_OTHER_DOMAIN says.
     */
    otherDomain: boolean("other_domain").notNull().default(false),
    /** For the thread door: the stored inbound email that said yes, and its buyer. */
    evidenceEmailId: uuid("evidence_email_id"),
    customerId: uuid("customer_id").references(() => customers.id),
    status: text("status").$type<"unconfirmed" | "confirmed" | "withdrawn">().notNull(),
    /** How it was confirmed: by the link in its email, by Cameron by hand, or on the record at once. */
    confirmedHow: text("confirmed_how").$type<"link" | "by_hand" | "on_record">(),
    confirmedAt: ts("confirmed_at"),
    /** The confirmation email, for the invite door only: null for the others. */
    /**
     * The confirmation email: pending (recorded, to be sent), held (waits for Cameron: nothing is
     * sent by itself), sending, sent, failed, unknown. For the invite and logged-reply doors only.
     */
    confirmation: text("confirmation").$type<
      "pending" | "held" | "sending" | "sent" | "failed" | "unknown"
    >(),
    confirmTokenHash: text("confirm_token_hash"),
    confirmExpiresAt: ts("confirm_expires_at"),
    confirmationClaimedAt: ts("confirmation_claimed_at"),
    confirmationSentAt: ts("confirmation_sent_at"),
    confirmationMessageId: text("confirmation_message_id"),
    /** The provider's reference for the confirmation email, so a report about it is matched exactly. */
    confirmationProviderRef: text("confirmation_provider_ref"),
    withdrawnAt: ts("withdrawn_at"),
    withdrawnReason: text("withdrawn_reason").$type<
      "opt_out" | "complaint" | "bounce" | "by_cameron" | "replaced"
    >(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("dealer_optins_dealer").on(t.dealerId),
    uniqueIndex("dealer_optins_confirm_token").on(t.confirmTokenHash),
    // One opt-in for one evidence email.
    uniqueIndex("dealer_optins_evidence_email").on(t.evidenceEmailId),
    index("dealer_optins_confirmation").on(t.confirmation),
  ],
);

/**
 * A provider's report of a bounce or a complaint that matched no stored outgoing email when it
 * came: before the email's row was stored, or about a send whose outcome was unknown. Kept for a
 * short while and applied when it matches (src/dealers/directory.ts). Owner only.
 */
export const dealerPendingReports = pgTable(
  "dealer_pending_reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: text("provider").notNull(),
    providerRef: text("provider_ref").notNull(),
    kind: text("kind").$type<"bounce" | "complaint">().notNull(),
    permanent: boolean("permanent").notNull(),
    /** The addresses the provider says bounced or complained, lower case, at most ten. */
    recipients: jsonb("recipients").$type<string[]>().notNull().default([]),
    receivedAt: ts("received_at").notNull(),
    expiresAt: ts("expires_at").notNull(),
    appliedAt: ts("applied_at"),
    /** When a worker claimed it to apply it; a claim older than a few minutes was cut off. */
    claimedAt: ts("claimed_at"),
    /** When it is next tried, so reports that match nothing yet cannot starve the rest. */
    nextTryAt: ts("next_try_at").notNull().defaultNow(),
    tries: integer("tries").notNull().default(0),
  },
  (t) => [
    // The processed key: a report is kept, applied or not, until it expires, so a replay of it
    // conflicts here and changes nothing.
    uniqueIndex("dealer_pending_reports_ref").on(t.provider, t.providerRef, t.kind),
    index("dealer_pending_reports_due").on(t.nextTryAt),
    index("dealer_pending_reports_expires").on(t.expiresAt),
  ],
);

/** A fact the three pages may or may not show, as stored. */
export type StoredSiteFact = "yes" | "no" | "unknown";

/**
 * Every dealer with a comparable car that a buyer's pass, or a buyer's request for the reach,
 * looked at, and how reachOf answered for it then: the evidence for whether forms or texting are
 * ever added (addendum 2). One row for a pass and a dealer; before the buyer has a pass, one for
 * a search and a dealer. A buyer's own rows, under row security.
 */
export const passDealers = pgTable(
  "pass_dealers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    passId: uuid("pass_id"),
    searchId: uuid("search_id"),
    dealerId: uuid("dealer_id")
      .notNull()
      .references(() => dealers.id),
    listingId: uuid("listing_id"),
    reach: text("reach").notNull(),
    reachReason: text("reach_reason"),
    refusedStep: text("refused_step").$type<SiteStep>(),
    hasForm: text("has_form").$type<StoredSiteFact>().notNull(),
    formDemandsPhone: text("form_demands_phone").$type<StoredSiteFact>().notNull(),
    lookedAt: ts("looked_at").notNull(),
  },
  (t) => [
    uniqueIndex("pass_dealers_pass_dealer")
      .on(t.customerId, t.passId, t.dealerId)
      .where(sql`${t.passId} is not null`),
    uniqueIndex("pass_dealers_search_dealer")
      .on(t.customerId, t.searchId, t.dealerId)
      .where(sql`${t.passId} is null`),
    index("pass_dealers_customer").on(t.customerId),
  ],
);

/**
 * What owner-role code itself recorded about each email it sent to a dealer: a thread's, by its
 * action, and the confirmation to an opting-in dealer, by its opt-in. Recorded as "sending" before
 * the request goes to the provider, with the recipient, the thread and the dealer, and settled with
 * the provider's reference afterwards. A bounce or a complaint is matched against these rows and
 * nothing else: what decides for every buyer rests on what code itself recorded, never on a row a
 * run could have written. The run role has no right here.
 */
export const dealerSendReceipts = pgTable(
  "dealer_send_receipts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").$type<"email" | "confirmation">().notNull(),
    provider: text("provider").notNull(),
    providerRef: text("provider_ref"),
    /** The address it was sent to, lower case. */
    recipient: text("recipient").notNull(),
    /** For a thread's email: its buyer, thread and action. Null for a confirmation. */
    customerId: uuid("customer_id").references(() => customers.id),
    threadId: uuid("thread_id"),
    actionId: uuid("action_id"),
    /** For a confirmation: its opt-in. */
    optinId: uuid("optin_id").references(() => dealerOptins.id),
    dealerId: uuid("dealer_id").references(() => dealers.id),
    state: text("state").$type<"sending" | "sent" | "failed" | "unknown">().notNull(),
    recordedAt: ts("recorded_at").notNull().defaultNow(),
    settledAt: ts("settled_at"),
  },
  (t) => [
    uniqueIndex("dealer_send_receipts_ref")
      .on(t.provider, t.providerRef)
      .where(sql`${t.providerRef} is not null`),
    uniqueIndex("dealer_send_receipts_action").on(t.actionId).where(sql`${t.actionId} is not null`),
    uniqueIndex("dealer_send_receipts_optin").on(t.optinId).where(sql`${t.optinId} is not null`),
    index("dealer_send_receipts_recipient").on(t.recipient),
  ],
);

/**
 * The one outgoing email of a thread that put the fixed question to its dealer: whether future
 * requests may come to that address. The piece that writes the question marks the email here
 * (markFutureQuestion in src/dealers/directory.ts); a yes in that thread is taken only from an
 * email that came after it. Owner only.
 */
export const dealerFutureQuestions = pgTable(
  "dealer_future_questions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    threadId: uuid("thread_id").notNull(),
    emailId: uuid("email_id").notNull(),
    dealerId: uuid("dealer_id")
      .notNull()
      .references(() => dealers.id),
    askedAt: ts("asked_at").notNull(),
  },
  (t) => [uniqueIndex("dealer_future_questions_thread").on(t.threadId)],
);

// Written quotes (docs/dealers.md, "The written quote").

/**
 * One dealer's written quote, as code read and checked it: the lines the model proposed, read
 * into cents by code, with checkQuote's answer and the facts it was held against, all worked
 * out by code (src/dealers/quote-store.ts, which alone writes it, as the owner role). The run
 * role may read it and never write one. A quote is sealed: no role changes it or its lines. A
 * dealer's next quote is a new row; the thread's current quote is chosen by the order of the
 * source emails (currentQuote in src/dealers/quote-facts.ts), and every earlier one is kept,
 * because a saving is measured between them. A source (an email's own words, or one of its
 * attachments) has one reading, and at most one better established reading that supersedes it.
 */
export const dealerQuotes = pgTable(
  "dealer_quotes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * The order quotes were stored in, given by the database alone: a trigger sets it from the
     * sequence on every insert, whatever the insert named. The default only lets an insert
     * leave it out.
     */
    seq: bigint("seq", { mode: "number" }).notNull().default(0),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => dealerThreads.id),
    /**
     * The buyer's stored car the quote is for, matched by code from a VIN in the email's own
     * words; null when code could match none, or once the stored car's time is up and its row
     * is deleted.
     */
    listingId: uuid("listing_id").references(() => listings.id, { onDelete: "set null" }),
    /** The stored inbound email the quote was read from. */
    emailId: uuid("email_id")
      .notNull()
      .references(() => dealerEmails.id),
    /** The stored reference of the attachment it was read from; null for the email's own words. */
    attachmentRef: text("attachment_ref"),
    /**
     * An earlier reading of the same source this one replaces, when it is the better established
     * of the two (docs/dealers.md, "The written quote", rule 7). The earlier row is kept.
     */
    supersedesId: uuid("supersedes_id"),
    /**
     * What code established about the quote's source: "amounts_in_text" when it was read from the
     * email's own words and code found every amount there; "not_checked" otherwise.
     */
    sourceCheck: text("source_check").$type<"amounts_in_text" | "not_checked">().notNull(),
    /** The total the dealer stated, in cents, or null when it stated none. */
    statedTotalCents: integer("stated_total_cents"),
    itemised: boolean("itemised").notNull(),
    sums: boolean("sums").notNull(),
    differenceCents: bigint("difference_cents", { mode: "number" }),
    /** checkQuote's fixed codes, in its order. */
    problems: text("problems").array().notNull(),
    /** The facts' fixed codes (QUOTE_FLAGS), in their order. */
    flags: text("flags").array().notNull(),
    /** The tax expected on the quote's figures, in cents; both null when it was not judged. */
    expectedTaxLowCents: integer("expected_tax_low_cents"),
    expectedTaxHighCents: integer("expected_tax_high_cents"),
    /** Why the tax was not judged (TAX_REASONS); null when it was. */
    taxReason: text("tax_reason"),
    /** How many lines the quote has: they are all stored in the quote's own transaction. */
    lineCount: integer("line_count").notNull(),
    recordedAt: ts("recorded_at").notNull(),
  },
  (t) => [
    uniqueIndex("dealer_quotes_seq_unique").on(t.seq),
    index("dealer_quotes_thread").on(t.threadId, t.seq),
    index("dealer_quotes_email").on(t.emailId),
    index("dealer_quotes_listing").on(t.listingId),
  ],
);

/** One line of a stored quote, in the dealer's order: a fixed kind, its cleaned label, its cents. */
export const dealerQuoteLines = pgTable(
  "dealer_quote_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    quoteId: uuid("quote_id")
      .notNull()
      .references(() => dealerQuotes.id),
    position: integer("position").notNull(),
    kind: text("kind").$type<QuoteLineKind>().notNull(),
    label: text("label").notNull(),
    cents: integer("cents").notNull(),
  },
  (t) => [uniqueIndex("dealer_quote_lines_position").on(t.quoteId, t.position)],
);

// News for the buyer from a dealer's run (docs/dealers.md, "A dealer's run").

/**
 * What a dealer's run may tell the buyer, each in code's fixed words (src/dealers/news-wording.ts).
 * "quote_arrived" is code's alone: it is written when a quote that passes is recorded.
 * "second_wave" is code's alone too: that the second group of dealers the buyer approved is now
 * being emailed, recorded once for a pass with its first wave-two thread and no email.
 * "reply_question" is code's alone too: the question that shows the buyer a reply the run drafted
 * (draft_reply), about the run's own email, sent alone and only while that draft's ask waits.
 * "dealer_texted" and "dealer_called" are code's too, and about no email: that the thread's dealer
 * texted Ambaron's number (once a thread a UTC day, its ref the day) and what a call to the dealer
 * came to (once a call, its ref the call's id), each worded from stored rows when its text is
 * queued (docs/dealers.md, "News of a dealer's text or call").
 */
export type DealerNewsKind =
  | "asked_to_talk"
  | "car_gone"
  | "wrong_car"
  | "visit_required"
  | "quote_arrived"
  | "quote_in_attachment"
  | "needs_buyer"
  | "second_wave"
  | "reply_question"
  | "dealer_texted"
  | "dealer_called";

/** What a dealer asked that only the buyer can answer (needs_buyer), each in code's words. */
export type DealerNewsTopic =
  | "payment"
  | "trade_in"
  | "contact"
  | "visit"
  | "deposit"
  | "car_choice"
  | "program"
  | "other";

/**
 * Where a piece of news stands: waiting for a text; queued, a text recorded to carry it; sent,
 * that text recorded as sent; unknown, that text's outcome could not be confirmed, so it is never
 * offered again. A text held, expired or refused puts its news back to waiting.
 */
export type DealerNewsState = "waiting" | "queued" | "sent" | "unknown";

/**
 * One piece of news for the buyer from a dealer's run: which thread, what kind, the email it is
 * about, a topic for a question only the buyer can answer, and for a quote the quote it is about.
 * No word of a model's is stored. Written by the owner only (src/dealers/news.ts), once for an
 * email and a kind. Never sent to a buyer who said STOP.
 */
export const dealerNews = pgTable(
  "dealer_news",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => dealerThreads.id),
    /**
     * The inbound email it is about. Null for "second_wave", "dealer_texted" and "dealer_called",
     * which are about no email: the second wave's is recorded with the first thread of the second
     * wave (a CHECK holds the two together).
     */
    emailId: uuid("email_id").references(() => dealerEmails.id),
    kind: text("kind").$type<DealerNewsKind>().notNull(),
    /** For needs_buyer: what the dealer asked about. Null for every other kind. */
    topic: text("topic").$type<DealerNewsTopic>(),
    /** For quote_arrived: the quote it tells of, whose card the text carries. */
    quoteId: uuid("quote_id").references(() => dealerQuotes.id),
    state: text("state").$type<DealerNewsState>().notNull().default("waiting"),
    /** How many texts have been recorded for it: each try has its own action key. */
    tries: integer("tries").notNull().default(0),
    createdAt: ts("created_at").notNull().defaultNow(),
    /** The latest text that carries it: set while queued, sent or unknown; null while waiting. */
    actionId: uuid("action_id").references(() => actions.id),
    /**
     * When the texting provider last refused a text of it (an opt-out held at the provider, or any
     * other definite refusal): it then waits for the buyer's next text and is not offered again by
     * itself before. Null otherwise.
     */
    refusedAt: ts("refused_at"),
    /**
     * What a piece of news about no email is recorded once for: the UTC day ("2026-12-08") for
     * "dealer_texted", the call's id for "dealer_called". Set for those two kinds exactly (a CHECK).
     */
    ref: text("ref"),
  },
  (t) => [
    uniqueIndex("dealer_news_email_kind").on(t.emailId, t.kind),
    // News of a dealer's text or call: once for its thread, kind and ref.
    uniqueIndex("dealer_news_thread_kind_ref")
      .on(t.threadId, t.kind, t.ref)
      .where(sql`${t.ref} is not null`),
    // The second wave's news is about a thread and no email: once for its thread. Code records it
    // once for a pass, under the buyer's lock, with the pass's first wave-two thread.
    uniqueIndex("dealer_news_second_wave_thread")
      .on(t.threadId)
      .where(sql`${t.kind} = 'second_wave'`),
    index("dealer_news_state").on(t.customerId, t.state),
  ],
);

// Emails to a dealer that wait for the buyer's YES (docs/dealers.md, "Negotiation").

/**
 * What an email waiting for the buyer's YES is: a counter the buyer chose (ask_dealer), an answer to
 * a dealer's question (answer_dealer), an acceptance of a quote, or a reply drafted in a model's
 * words. The same four words as DealerEmailPayload.askKind (src/actions/payloads.ts).
 */
export type ReplyAskKind = "counter" | "answer" | "accept" | "draft";

/**
 * Where an ask stands: waiting for the buyer's YES or NO; yes, the email approved; no, the email
 * withdrawn; void, withdrawn by code (replaced, or the dealer's side changed before the YES);
 * expired, unanswered for PASS_REPLY_APPROVAL_HOURS after its question went.
 */
export type ReplyAskState = "waiting" | "yes" | "no" | "void" | "expired";

/**
 * One email to a dealer that waits for the buyer's whole-message YES (docs/dealers.md,
 * "Negotiation"): the buyer's pass and thread, the email.send action that waits, its kind, the
 * dealer's latest email in the thread when it was written, every quote it names, and the text
 * that put the question to the buyer. Written by the owner only (src/dealers/reply-asks.ts); a
 * run may read its own and write none. At most one waits for a buyer at a time (the partial
 * unique index). It goes with its thread and with the buyer's customers row.
 */
export const dealerReplyAsks = pgTable(
  "dealer_reply_asks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    passId: uuid("pass_id")
      .notNull()
      .references(() => passes.id, { onDelete: "cascade" }),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => dealerThreads.id, { onDelete: "cascade" }),
    /** The email.send that waits, with its askKind. */
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    kind: text("kind").$type<ReplyAskKind>().notNull(),
    /** The latest email from the dealer in the thread when the email was written; null for none. */
    basisEmailId: uuid("basis_email_id").references(() => dealerEmails.id, { onDelete: "cascade" }),
    /** Every stored quote the email names: this thread's, and for a counter the other dealer's. */
    quoteIds: uuid("quote_ids").array().notNull().default(sql`'{}'::uuid[]`),
    /**
     * The text that asks the buyer YES or NO, showing the email word for word: the latest one, as
     * a question sent again replaces it. Null until one is recorded (a draft waits for news).
     */
    questionActionId: uuid("question_action_id").references(() => actions.id),
    state: text("state").$type<ReplyAskState>().notNull().default("waiting"),
    /** The buyer's event whose whole-message YES approved the email; set with "yes", and only then. */
    yesEventId: uuid("yes_event_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
    /** When it left "waiting". */
    settledAt: ts("settled_at"),
  },
  (t) => [
    uniqueIndex("dealer_reply_asks_action").on(t.actionId),
    uniqueIndex("dealer_reply_asks_one_waiting")
      .on(t.customerId)
      .where(sql`${t.state} = 'waiting'`),
    index("dealer_reply_asks_thread").on(t.threadId),
  ],
);

/**
 * One dealer's quote the buyer accepted with their Buying Pass (docs/dealers.md, "Negotiation"):
 * the pass and thread, the quote, the acceptance email (an email.send with askKind "accept"), its
 * place (1, or 2 after the one reopening), when the buyer's YES approved it, and when the buyer said
 * the deal fell through, with the text that asked them so. While a pass has an acceptance that has
 * not fallen through, it is locked: nothing new starts with a dealer (docs/pass.md). At most two a
 * pass, at most one not fallen through. Written by the owner only (src/dealers/reply-asks.ts); a run
 * may read its own and write none. It goes with its pass, its thread and the buyer's customers row.
 */
export const passAcceptances = pgTable(
  "pass_acceptances",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    passId: uuid("pass_id")
      .notNull()
      .references(() => passes.id, { onDelete: "cascade" }),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => dealerThreads.id, { onDelete: "cascade" }),
    quoteId: uuid("quote_id")
      .notNull()
      .references(() => dealerQuotes.id, { onDelete: "cascade" }),
    /** The acceptance email, approved by the buyer's YES in the same transaction. */
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    /** 1, or 2 for the acceptance after the pass was reopened once. */
    ordinal: smallint("ordinal").notNull(),
    acceptedAt: ts("accepted_at").notNull(),
    /** When the buyer answered YES to "did the deal fall through?"; null while it holds. */
    fellThroughAt: ts("fell_through_at"),
    /** The text that asked whether the deal fell through, while it waits; null otherwise. */
    fellQuestionActionId: uuid("fell_question_action_id").references(() => actions.id),
    fellQuestionAt: ts("fell_question_at"),
  },
  (t) => [
    uniqueIndex("pass_acceptances_pass_ordinal").on(t.passId, t.ordinal),
    uniqueIndex("pass_acceptances_one_live").on(t.passId).where(sql`${t.fellThroughAt} is null`),
    uniqueIndex("pass_acceptances_action").on(t.actionId),
    index("pass_acceptances_customer").on(t.customerId),
  ],
);

// Who asked for the pass (docs/pass.md, "Who asked, and the waitlist by state").

/** What came of a buyer's latest ask for the pass. */
export type PassAskOutcome = "not_on_sale" | "not_in_state" | "too_few_dealers" | "offered";

/** One dealer a reach looked at, as pass_asks keeps it. */
export interface ReachMember {
  /** The provider's id for the dealer. */
  providerRef: string;
  /** The dealer on Ambaron's list, or null when it could not be put on it. */
  dealerId: string | null;
  /** The car the reach kept at the dealer, or null. */
  listingId: string | null;
  /** Whether the reach settled this dealer; one not settled stays not known when counted again. */
  settled: boolean;
}

/**
 * One row for each buyer who asked start_buying_pass for the pass, of their latest ask: the search
 * it was about, the state and ZIP code of that search, what came of it, and the reach's numbers
 * when one was worked out. Read by state for not_in_state, it is the waitlist by state. Written
 * only by owner-role code (src/billing/pass-asks.ts); a buyer's run may read its own row and write
 * none. It goes with the buyer's customers row (ON DELETE CASCADE).
 */
export const passAsks = pgTable(
  "pass_asks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** The search of the latest ask; null only once that search's row is gone. */
    searchId: uuid("search_id"),
    /** The search's state, two letters, from its ZIP code; null when the ZIP code is not known. */
    state: text("state"),
    zip: text("zip").notNull(),
    outcome: text("outcome").$type<PassAskOutcome>().notNull(),
    /** The tool's key of the latest ask, so a second try of the same event is not counted twice. */
    lastAskKey: text("last_ask_key").notNull(),
    /**
     * The order of the latest ask's event (events.arrival): an older attempt never overwrites a
     * newer ask.
     */
    lastAskArrival: bigint("last_ask_arrival", { mode: "number" }).notNull(),
    firstAskedAt: ts("first_asked_at").notNull(),
    lastAskedAt: ts("last_asked_at").notNull(),
    asks: integer("asks").notNull().default(1),
    /** When the reach below was worked out, for the search named here; null when none was. */
    reachAt: ts("reach_at"),
    dealersWithCar: integer("dealers_with_car"),
    dealersLooked: integer("dealers_looked"),
    reachable: integer("reachable"),
    byAgreed: integer("by_agreed"),
    byPublished: integer("by_published"),
    notReachable: integer("not_reachable"),
    saidNo: integer("said_no"),
    notKnown: integer("not_known"),
    /** True when the provider's answer was cut at its page: dealers_with_car is then a floor. */
    dealersWithCarFloor: boolean("dealers_with_car_floor"),
    /**
     * The distinct Florida dealers with a matching car for sale in the provider's answer, before
     * dealers found to be one store were counted once: what dealers_with_car is counted again
     * from.
     */
    dealersFound: integer("dealers_found"),
    /**
     * The dealers the reach looked at, as owner code recorded them: each dealer on the list (or
     * none, when it could not be put on it), its car, and whether it was settled. A fresh reach
     * is counted again from these alone.
     */
    reachMembers: jsonb("reach_members").$type<ReachMember[]>(),
  },
  (t) => [
    uniqueIndex("pass_asks_customer").on(t.customerId),
    index("pass_asks_outcome_state").on(t.outcome, t.state),
  ],
);

// The plan of first emails the buyer approves by one tap (docs/pass.md, "The plan and the one
// approval").

/**
 * Where a plan stands. "waiting": made, its outreach.start action waiting for the buyer's tap.
 * "released": the tap was redeemed and the outbox released it; its rows are emailed in dealers'
 * hours. "replaced": a newer plan of the same pass took its place before any tap. "void": the
 * pass stopped being live. Only forward: waiting to released, replaced or void; released to void
 * (a trigger in the pass outreach rights migration, for every role).
 */
export type PassPlanState = "waiting" | "released" | "replaced" | "void";

/**
 * One plan of first emails for a live pass: the pass, its outreach.start action, the search it
 * was made from, and when it was made, released and ended. At most one plan of a pass is waiting
 * or released. Written only by owner-role code; a buyer's run may read its own and write none. It
 * goes with the buyer's customers row (ON DELETE CASCADE).
 */
export const passPlans = pgTable(
  "pass_plans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** The pass, paired with the customer id. */
    passId: uuid("pass_id").notNull(),
    /** The outreach.start action the buyer's tap releases, paired with the customer id. */
    actionId: uuid("action_id").notNull(),
    /** The search the plan was made from; null once that search's row is gone. */
    searchId: uuid("search_id"),
    state: text("state").$type<PassPlanState>().notNull().default("waiting"),
    /**
     * When it was made, on the app's clock (PassPlans.make writes it), as the approval link's time
     * is: send_dealer_plan compares the two. The column's default is the database's clock, which
     * no code relies on.
     */
    madeAt: ts("made_at").notNull().defaultNow(),
    /** The database's own clock when the outbox released it after the buyer's tap. */
    releasedAt: ts("released_at"),
    /** When it was replaced or made void. */
    endedAt: ts("ended_at"),
  },
  (t) => [
    // One plan of a pass in force at a time. Code holds it under the buyer's lock; this is the
    // database's backstop.
    uniqueIndex("pass_plans_one_in_force")
      .on(t.passId)
      .where(sql`${t.state} in ('waiting', 'released')`),
    uniqueIndex("pass_plans_action").on(t.actionId),
    index("pass_plans_customer").on(t.customerId),
  ],
);

/**
 * Where one dealer of a plan stands. "planned": not yet decided. "asked": its first email was
 * recorded, in the thread it names. "not_asked": it will not be emailed under this plan, for the
 * reason in `reason`. Only forward: planned to asked or not_asked, and both final.
 */
export type PassPlanDealerState = "planned" | "asked" | "not_asked";

/**
 * Why a dealer of a plan was not asked: each refusal of openDealerThread but the closed second
 * wave (which leaves the row planned), by a code of its own (planReasonOf in
 * src/dealers/open-thread.ts); "car_gone", its car is no longer for sale or has no VIN;
 * "car_not_stored", its car's row is gone; "pass_ended", the pass stopped being live;
 * "plan_replaced", a newer plan took this one's place.
 */
export const PASS_PLAN_REASONS = [
  "no_pass",
  "not_buyers_car",
  "dealer_not_in_florida",
  "buyer_not_in_florida",
  "not_on_list",
  "suppressed",
  "not_reachable",
  "dealers_max",
  "wave_full",
  "car_gone",
  "car_not_stored",
  "pass_ended",
  "plan_replaced",
] as const;

export type PassPlanReason = (typeof PASS_PLAN_REASONS)[number];

/**
 * One dealer of a plan, in its order: the dealer on Ambaron's list, the car the approved first
 * email is about, its wave (1 or 2) and position (from 1), where it stands, and once asked the
 * thread and the first email's action. Unique on the plan and the dealer. Written only by
 * owner-role code; a buyer's run may read its own and write none. It goes with the buyer's
 * customers row (ON DELETE CASCADE), and with its plan.
 */
export const passPlanDealers = pgTable(
  "pass_plan_dealers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** The plan, paired with the customer id and the pass. */
    planId: uuid("plan_id").notNull(),
    /** The plan's pass, the same as the plan's. */
    passId: uuid("pass_id").notNull(),
    dealerId: uuid("dealer_id")
      .notNull()
      .references(() => dealers.id),
    /** The car, paired with the customer id; null once its row is swept. */
    listingId: uuid("listing_id"),
    wave: integer("wave").notNull(),
    position: integer("position").notNull(),
    state: text("state").$type<PassPlanDealerState>().notNull().default("planned"),
    reason: text("reason").$type<PassPlanReason>(),
    /** Once asked: the thread the first email went into, paired with the customer id. */
    threadId: uuid("thread_id"),
    /** Once asked: the first email's email.send action, paired with the customer id. */
    firstEmailActionId: uuid("first_email_action_id"),
    /** When it was asked or not asked. */
    decidedAt: ts("decided_at"),
  },
  (t) => [
    uniqueIndex("pass_plan_dealers_plan_dealer").on(t.planId, t.dealerId),
    uniqueIndex("pass_plan_dealers_plan_position").on(t.planId, t.position),
    index("pass_plan_dealers_customer").on(t.customerId),
    index("pass_plan_dealers_pass").on(t.passId),
    index("pass_plan_dealers_thread").on(t.threadId),
  ],
);

/**
 * The Buying Pass's waitlist from the website (docs/pass-waitlist.md): a signed-in buyer, or a
 * visitor's email address, waiting for the pass to open in one state. One row for a buyer and a
 * state; for a visitor, one row for every submission, so an address may have several rows for a
 * state and the limits, which count rows, say nothing about whether an address was there before.
 * A buyer's row names the buyer and holds no address; a visitor's holds the address as
 * cleanSignUpEmail keeps it, unproved and never an identity. Written only by owner-role code
 * (src/billing/pass-waitlist.ts); no run may read or write it (drizzle/0042_pass_waitlist_rights.sql).
 * A buyer's rows go with their customers row (ON DELETE CASCADE).
 */
export const passWaitlist = pgTable(
  "pass_waitlist",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** A signed-in buyer's row; null for a visitor's. */
    customerId: uuid("customer_id").references(() => customers.id, { onDelete: "cascade" }),
    /**
     * A visitor's address as cleanSignUpEmail keeps it. Not proved. Null for a buyer's row, and
     * for a row a visitor's leave emptied, which is a counted place for a day and nobody's.
     */
    email: text("email"),
    /** The whole address in lower case, which a leave and the counts find an address's rows by. */
    emailKey: text("email_key"),
    /** Two capital letters, one of US_STATES (src/account/waitlist.ts). */
    state: text("state").notNull(),
    /** As signups.address_hash, for the limits. Null when the network address was not read. */
    addressHash: text("address_hash"),
    createdAt: ts("created_at").notNull().defaultNow(),
    /** When the address was proved. Nothing writes it yet: the column waits for a confirming click. */
    confirmedAt: ts("confirmed_at"),
    /** When the notice for the state was sent. Nothing writes it yet: the sending piece will. */
    notifiedAt: ts("notified_at"),
  },
  (t) => [
    uniqueIndex("pass_waitlist_customer_state")
      .on(t.customerId, t.state)
      .where(sql`${t.customerId} is not null`),
    // Not unique: a visitor's every submission is a row of its own (joinPassWaitlist says why).
    index("pass_waitlist_email").on(t.emailKey).where(sql`${t.emailKey} is not null`),
    index("pass_waitlist_state").on(t.state),
    index("pass_waitlist_address_created").on(t.addressHash, t.createdAt),
  ],
);

// --- The Buying Pass's free quarter (docs/billing.md, "The free quarter with a Buying Pass"). ---

/**
 * The one credit each Buying Pass carries (Cameron, 2026-12-06: "She gets a quarter owner plan
 * free (not the 49.99 one), and can redeem anytime within 6 months of getting the pass"): one
 * free quarter of the owner plan for fewer cars, whether or not a car is bought. Written by the
 * owner role when the pass goes live (`recordPassCredit` in src/billing/pass-credit.ts), with
 * `lapses_at` PASS_CREDIT_MONTHS later; redeemed once, by the buyer's press on the account page or
 * by the redeem_free_quarter tool, as a plan_grants row on a free account or as a credit on the
 * payment provider's balance for a buyer who already pays. A pass refunded in full, or disputed,
 * makes its credit unusable while unredeemed (read, never written: `openCreditIn`). The run role
 * reads its own, all but the provider's id. drizzle/0059_plan_grants_rights.sql holds its values,
 * links and rights.
 */
export const passCredits = pgTable(
  "pass_credits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** The pass that carries it. One credit for each pass. */
    passId: uuid("pass_id")
      .notNull()
      .references(() => passes.id, { onDelete: "cascade" }),
    /** When the pass went live, by the database's clock. */
    grantedAt: ts("granted_at").notNull(),
    /** After this it can no longer be redeemed. */
    lapsesAt: ts("lapses_at").notNull(),
    /**
     * Set when a credit on the provider's balance has been asked for and its outcome is not yet
     * recorded: the attempt in `balanceAttempts` is open, and it is settled only by reading the
     * provider, never by asking again.
     */
    redeemStartedAt: ts("redeem_started_at"),
    /**
     * How many requests for a balance credit have been recorded for it, each before it was sent:
     * the latest is attempt number `balanceAttempts`, sent under `creditKey(id, attempt)`. Never
     * goes down; a trigger holds that each start of an attempt adds exactly one.
     */
    balanceAttempts: integer("balance_attempts").notNull().default(0),
    /** When an open attempt was last read for at the provider, so housekeeping reads the least recent first. */
    balanceCheckedAt: ts("balance_checked_at"),
    /**
     * The event whose redeem_free_quarter call took this credit, when a tool took it: a second try
     * of the same event finds it here and takes no other credit. Kept once set.
     */
    redeemEventId: text("redeem_event_id"),
    /**
     * The plan checkout that carries this credit's one-time coupon, while it is set aside for it
     * (docs/billing.md, "The free quarter with a Buying Pass"): set with the checkout when it is
     * stored, cleared when a read of the checkout shows it expired, and kept once the credit is
     * redeemed as "checkout". Written by the owner only; the run role neither reads nor writes it.
     */
    checkoutSessionId: text("checkout_session_id"),
    /**
     * When it was redeemed, and as what: "grant" (a plan_grants row), "balance" (a credit on the
     * provider's balance) or "checkout" (the coupon came off the first bill of a plan's checkout).
     */
    redeemedAt: ts("redeemed_at"),
    redeemedAs: text("redeemed_as").$type<"grant" | "balance" | "checkout">(),
    /**
     * The provider's id of what the credit became: the balance transaction for one redeemed as
     * "balance", the checkout for one redeemed as "checkout".
     */
    providerRef: text("provider_ref"),
    /** When the email that it lapses soon was recorded (the reminder is piece C's to send). */
    remindedAt: ts("reminded_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("pass_credits_pass").on(t.passId),
    index("pass_credits_customer_lapses").on(t.customerId, t.lapsesAt),
    uniqueIndex("pass_credits_redeem_event").on(t.redeemEventId),
  ],
);

/**
 * A period of a paid plan given with no payment of its own: today the free quarter of a Buying
 * Pass redeemed on a free account (`passCredits`). Written only by the owner role, when the
 * credit is redeemed (`redeemPassCredit` in src/billing/pass-credit.ts); the run role reads its
 * own. A grant is live while the database's clock is inside it, and the plan a buyer has is the
 * higher of customers.plan and a live grant's (`effectivePlan` in src/billing/entitlements.ts). It
 * asks for no card and makes nothing at the payment provider: it ends by itself.
 * drizzle/0059_plan_grants_rights.sql holds its values, links and rights.
 */
export const planGrants = pgTable(
  "plan_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** One of the paid plans (`PaidPlan` in src/db/schema.ts). */
    plan: text("plan").$type<PaidPlan>().notNull(),
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at").notNull(),
    /** The pass whose credit gave it. One grant for each pass at most. */
    sourcePassId: uuid("source_pass_id")
      .notNull()
      .references(() => passes.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("plan_grants_source_pass").on(t.sourcePassId),
    index("plan_grants_customer_ends").on(t.customerId, t.endsAt),
  ],
);
