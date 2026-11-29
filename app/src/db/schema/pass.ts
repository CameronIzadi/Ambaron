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
import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { customers } from "../schema.js";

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
