// Tables of the Buying Pass and the dealer channel: the pass and its payment, dealer threads,
// their emails and written quotes.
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
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { actions, customers, events } from "../schema.js";

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Where a pass stands (docs/pass.md). "offered": a checkout was made for it and is not known
 * to be paid. "live": the provider said it was paid. "ended": it is over, for the reason in
 * end_reason. A CHECK in drizzle/0009_pass_rights.sql holds the column to these words.
 */
export type PassStatus = "offered" | "live" | "ended";

/**
 * Why a pass ended (docs/pass.md, "How a pass ends"). "checkout_expired": its checkout expired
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
 * Why a pass was refunded in full. The two cases code refunds (docs/pass.md, "Refunds"):
 * "cancel_before_outreach", the buyer cancelled before any dealer email went out, and
 * "our_failure", a failure of ours kept outreach from starting. "at_provider": the provider
 * says the payment was refunded in full and no refund of ours was decided: one made by hand.
 */
export type PassRefundCase = "cancel_before_outreach" | "our_failure" | "at_provider";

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
      .references(() => customers.id),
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
    /** Why the pass is refunded in full, once that is decided or found, or null. */
    refundCase: text("refund_case").$type<PassRefundCase>(),
    refundDecidedAt: ts("refund_decided_at"),
    /** When the provider was found to have refunded the payment in full. */
    refundMadeAt: ts("refund_made_at"),
    /** How many refund actions code has recorded for this pass: PASS_REFUND_ATTEMPTS at most. */
    refundAttempts: integer("refund_attempts").notNull().default(0),
    /** What the provider says has been refunded of the payment, in cents, when it has said. */
    refundedCents: integer("refunded_cents"),
    /** When the provider was first found to say the payment is disputed. */
    disputedAt: ts("disputed_at"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("passes_provider_session").on(t.provider, t.providerSessionId),
    // At most one live pass, and one open checkout, for a buyer. Code holds both under the
    // buyer's lock; these are the database's backstop.
    uniqueIndex("passes_one_live").on(t.customerId).where(sql`${t.status} = 'live'`),
    uniqueIndex("passes_one_offered").on(t.customerId).where(sql`${t.status} = 'offered'`),
    index("passes_reconcile_due").on(t.reconcileDueAt),
    index("passes_payment").on(t.provider, t.providerPaymentId),
    index("passes_live_ends").on(t.endsAt).where(sql`${t.status} = 'live'`),
  ],
);

// The dealer channel (docs/dealers.md).

export type DealerThreadStatus = "open" | "closed";

/**
 * One thread of email between one buyer and one dealer or shipper, on an address of its own
 * (src/dealers/threads.ts). The address is never reused: a closed thread keeps its row and its
 * address for good, and mail to it is still stored, marked as having come after the close. A run
 * may open a thread and read it; closing it is code's, as the owner role. What a thread is about
 * (the dealer, the car, the pass) is added by the pieces that need it.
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
  },
  (t) => [
    uniqueIndex("dealer_threads_our_address").on(t.ourAddress),
    index("dealer_threads_customer").on(t.customerId),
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
     * The order emails were stored in, given by the database. Two emails can share a time, never
     * a seq, so a thread's References are always in one order.
     */
    seq: bigint("seq", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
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
     * For an inbound email: whether its sender is the thread's other side. Mail to a thread's
     * address from anyone else is kept, and marked so. Null for an outgoing one.
     */
    senderMatches: boolean("sender_matches"),
    /** For an inbound email: true when it came after its thread was closed. Null for an outgoing one. */
    afterClose: boolean("after_close"),
    /** For an outgoing email: null, or "bounced" or "complained", as the provider reported. */
    delivery: text("delivery").$type<"bounced" | "complained">(),
    /** The outgoing email's action. */
    actionId: uuid("action_id").references(() => actions.id),
    /** The inbound email's event. */
    eventId: uuid("event_id").references(() => events.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("dealer_emails_action").on(t.actionId),
    uniqueIndex("dealer_emails_event").on(t.eventId),
    index("dealer_emails_thread").on(t.threadId, t.seq),
    index("dealer_emails_provider_ref").on(t.providerRef),
  ],
);
