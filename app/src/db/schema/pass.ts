// Tables of the Buying Pass and the dealer channel: the pass and its payment, dealer threads,
// their emails, written quotes and financing offers.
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
import type { QuoteLineKind } from "../../dealers/quotes.js";
import { actions, customers, events, listings, messages } from "../schema.js";

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Where a pass stands (docs/pass.md). "offered": a checkout was made for it and is not known
 * to be paid. "live": the provider said it was paid. "ended": it is over, for the reason in
 * end_reason. A CHECK in drizzle/0009_pass_rights.sql holds the column to these words.
 */
export type PassStatus = "offered" | "live" | "ended";

/**
 * Why a pass ended. Only "checkout_expired" is written by this build: a checkout that the
 * provider says expired unpaid. The pass's end and its refunds (expired, purchased, refunded,
 * disputed) are the next piece's, and the CHECK already allows their words.
 */
export type PassEndReason = "expired" | "purchased" | "refunded" | "disputed" | "checkout_expired";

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
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("passes_provider_session").on(t.provider, t.providerSessionId),
    // At most one live pass, and one open checkout, for a buyer. Code holds both under the
    // buyer's lock; these are the database's backstop.
    uniqueIndex("passes_one_live").on(t.customerId).where(sql`${t.status} = 'live'`),
    uniqueIndex("passes_one_offered").on(t.customerId).where(sql`${t.status} = 'offered'`),
    index("passes_reconcile_due").on(t.reconcileDueAt),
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

// Financing offers (docs/pass.md, "The financing comparison").

/** Where an offer came from: the buyer told Ambaron of it, or it was read from a dealer's email. */
export type FinancingSource = "buyer" | "dealer";

/**
 * What code established about an offer's source. "in_buyer_words": every figure was found in the
 * buyer's own stored message. "amounts_in_text": every figure was found in the dealer's stored
 * email's own words. "not_checked": read from an attachment, whose contents code cannot read yet.
 */
export type FinancingSourceCheck = "in_buyer_words" | "amounts_in_text" | "not_checked";

/** An offer's stated monthly payment against the payment its own amount, rate and term give. */
export type FinancingPaymentCheck = "matches_rate" | "payment_above_rate" | "payment_below_rate";

/**
 * One loan offer the buyer has, as code read it (src/dealers/financing-store.ts, which alone writes
 * it, as the owner role): from the buyer's own words, or from a dealer's own email. Never a credit
 * score, an income or anything a credit application asks: there is no column for any of it. The
 * run role may read offers and write none. An offer is never changed: a corrected one is a new row,
 * and the earlier one becomes "withdrawn", the one change the database allows.
 */
export const financingOffers = pgTable(
  "financing_offers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    source: text("source").$type<FinancingSource>().notNull(),
    /**
     * The lender's name: as the buyer gave it, cleaned and capped; for a dealer's offer, the
     * dealer's name from the stored car, never from the email's words.
     */
    lender: text("lender").notNull(),
    /** The annual percentage rate in thousandths of a percent: 6.49% is 6490. */
    aprThousandths: integer("apr_thousandths").notNull(),
    termMonths: integer("term_months").notNull(),
    /** The amount financed the offer was stated for, in cents, or null when it gave none. */
    amountCents: integer("amount_cents"),
    /** The monthly payment the offer itself stated, in cents, or null. */
    monthlyCents: integer("monthly_cents"),
    /** Null when the offer states no payment, or no amount to work one out from. */
    paymentCheck: text("payment_check").$type<FinancingPaymentCheck>(),
    /** The stated payment less the computed one, in cents; set exactly when payment_check is. */
    paymentDifferenceCents: integer("payment_difference_cents"),
    /** A dealer's offer: its thread and the stored inbound email it was read from. */
    threadId: uuid("thread_id").references(() => dealerThreads.id),
    emailId: uuid("email_id").references(() => dealerEmails.id),
    /** The stored reference of the attachment a dealer's offer was read from; null for its words. */
    attachmentRef: text("attachment_ref"),
    /** A buyer's offer: the buyer's own stored message its figures were found in. */
    messageId: uuid("message_id").references(() => messages.id),
    sourceCheck: text("source_check").$type<FinancingSourceCheck>().notNull(),
    status: text("status").$type<"current" | "withdrawn">().notNull().default("current"),
    recordedAt: ts("recorded_at").notNull(),
  },
  (t) => [index("financing_offers_customer").on(t.customerId, t.status)],
);
