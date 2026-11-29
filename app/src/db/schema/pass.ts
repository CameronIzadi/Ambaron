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

import {
  bigint,
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { actions, customers, events } from "../schema.js";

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
