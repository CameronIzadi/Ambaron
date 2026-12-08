// Tables of the one-off repair job (docs/repair-job.md): the job a customer pays for from the free
// check's "Get me other quotes", and what each call to a shop came back with. How a table is added
// here is said at the top of pass.ts in this folder.
//
// Both belong to a customer and go with their customers row, by its cascade. Only owner-role code
// in src/repair-jobs/ writes them; the run role may read a customer's own rows and nothing more
// (drizzle/0093_repair_job_rights.sql).

import { sql } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { customers } from "../schema.js";

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Where a job stands. "offered": a checkout was made for it and is not known to be paid. "paid":
 * Stripe said it was paid; the shops are being found or wait for the customer's approval.
 * "working": the customer approved the calls. "ended": over, for the reason in end_reason. A
 * trigger in drizzle/0093 lets it move only forward, in this order.
 */
export type RepairJobStatus = "offered" | "paid" | "working" | "ended";

/**
 * Why a job ended:
 * - checkout_expired: never paid;
 * - saving_found: a shop quoted the same job below the estimate (the fee is kept);
 * - no_saving: none did within the job's days (the fee is refunded in full);
 * - cancelled: the customer cancelled before approving the calls (refunded in full);
 * - not_started: no shop could be found for it, a failure on our side (refunded in full);
 * - refunded_at_provider: the payment was refunded in full by hand in Stripe;
 * - disputed: the payment was disputed with the customer's bank.
 */
export type RepairJobEnd =
  | "checkout_expired"
  | "saving_found"
  | "no_saving"
  | "cancelled"
  | "not_started"
  | "refunded_at_provider"
  | "disputed";

/** The ends whose fee code refunds in full. */
export const REFUNDED_ENDS: readonly RepairJobEnd[] = ["no_saving", "cancelled", "not_started"];

/**
 * Where a job's refund stands, for an end in REFUNDED_ENDS only. "owed": decided and not yet
 * asked; "requested": asked, and Stripe's answer is pending or not known; "gone_through": Stripe
 * says it succeeded, or the payment is refunded in full; "needs_owner": code cannot settle it
 * (refund_reason says why) and the owner is told; "stopped": cancelled by hand at Stripe.
 */
export type RepairJobRefundState =
  | "owed"
  | "requested"
  | "gone_through"
  | "needs_owner"
  | "stopped";

/** One shop the work side found for a job, as the job page shows it for approval. */
export interface RepairJobShop {
  /** The shops side's own id of the shop. */
  shopId: string;
  name: string;
  /** As the shop will be called, in E.164. */
  phone: string;
  /** Its town and state, or the line the shops side gives, shown under the name. */
  place: string;
}

/**
 * One repair job. Its facts are copied from the check's reading by code when it is offered (the
 * vehicle, the job's lines in plain words, the estimate's total and the state) and from the
 * customer (ZIP code, mileage). Nothing of a person and no business name is copied: the check
 * row itself is not linked, so it can expire on its own day; only its id is kept, in check_id.
 */
export const repairJobs = pgTable(
  "repair_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    status: text("status").$type<RepairJobStatus>().notNull().default("offered"),
    /**
     * The id of the check the job was offered from (drizzle/0096). Not a link: the check row
     * expires on its own day. One job that has not ended for a customer and a check.
     */
    checkId: uuid("check_id"),
    endReason: text("end_reason").$type<RepairJobEnd>(),
    vehicleYear: integer("vehicle_year"),
    vehicleMake: text("vehicle_make"),
    vehicleModel: text("vehicle_model"),
    /** The estimate's parts and labour lines, in the words the shop printed, cleaned: a string array. */
    jobLines: jsonb("job_lines").$type<string[]>().notNull(),
    /** The estimate's total, in cents. What a shop's quote must beat. */
    estimateTotalCents: integer("estimate_total_cents").notNull(),
    /** The estimate's state, two capital letters, when it was read. */
    state: text("state"),
    /** The customer's ZIP code, five digits: where the shops are looked for. */
    zip: text("zip").notNull(),
    mileage: integer("mileage"),
    /** What the job costs, in cents: REPAIR_JOB_PRICE_CENTS when it was offered. */
    priceCents: integer("price_cents").notNull(),
    provider: text("provider").notNull(),
    providerSessionId: text("provider_session_id"),
    providerPaymentId: text("provider_payment_id"),
    amountPaidCents: integer("amount_paid_cents"),
    /** Rule 12's latest ask: an answer is applied only while its number is still this one. */
    lookupSeq: integer("lookup_seq").notNull().default(0),
    /** When the provider is owed an ask about this job, or null when none is owed. */
    reconcileDueAt: ts("reconcile_due_at"),
    offeredAt: ts("offered_at").notNull().defaultNow(),
    paidAt: ts("paid_at"),
    /** When the work side was asked once for shops (RepairJobWork.start). */
    shopsAskedAt: ts("shops_asked_at"),
    /** The shops it found, for the customer's approval. */
    shops: jsonb("shops").$type<RepairJobShop[]>(),
    approvedAt: ts("approved_at"),
    /** When the job's days run out: paid_at plus REPAIR_JOB_DAYS. */
    endsBy: ts("ends_by"),
    /** When the shops side said every call it will make is done. */
    callsDoneAt: ts("calls_done_at"),
    endedAt: ts("ended_at"),
    bestQuoteCents: integer("best_quote_cents"),
    bestShopId: text("best_shop_id"),
    savingCents: integer("saving_cents"),
    refundState: text("refund_state").$type<RepairJobRefundState>(),
    /** Why a refund needs the owner, in fixed words. */
    refundReason: text("refund_reason"),
    /** Stripe's code beside a refusal, as it gave it. */
    refundDetail: text("refund_detail"),
    refundAmountCents: integer("refund_amount_cents"),
    providerRefundId: text("provider_refund_id"),
    refundRequestedAt: ts("refund_requested_at"),
    refundReplayedAt: ts("refund_replayed_at"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("repair_jobs_customer").on(t.customerId),
    uniqueIndex("repair_jobs_session").on(t.provider, t.providerSessionId),
    index("repair_jobs_payment").on(t.provider, t.providerPaymentId),
    index("repair_jobs_due").on(t.reconcileDueAt),
    // One open checkout for a customer at a time.
    uniqueIndex("repair_jobs_one_offered").on(t.customerId).where(sql`${t.status} = 'offered'`),
    // One job not ended for a customer and a check: a second offer of the same estimate answers
    // the first job, so its fee is never charged twice (drizzle/0096).
    uniqueIndex("repair_jobs_one_live_per_check")
      .on(t.customerId, t.checkId)
      .where(sql`${t.status} <> 'ended'`),
  ],
);

/** What a call to a shop for a job came back with (src/shops/caller.ts's ShopCallOutcome). */
export type RepairJobOutcomeKind =
  | "quoted"
  | "booked"
  | "no_answer"
  | "voicemail"
  | "busy"
  | "wrong_number"
  | "closed"
  | "refused_ai"
  | "asked_not_to_call"
  | "failed";

/**
 * One call's outcome for a job, recorded once by the shops side through recordJobOutcome, keyed
 * by the call's own id. A quote's amount is what the shop said for the whole job, in cents.
 */
export const repairJobOutcomes = pgTable(
  "repair_job_outcomes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => repairJobs.id, { onDelete: "cascade" }),
    shopId: text("shop_id").notNull(),
    callId: text("call_id").notNull(),
    kind: text("kind").$type<RepairJobOutcomeKind>().notNull(),
    amountCents: integer("amount_cents"),
    summary: text("summary"),
    transcriptId: text("transcript_id"),
    recordedAt: ts("recorded_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("repair_job_outcomes_call").on(t.jobId, t.callId)],
);
