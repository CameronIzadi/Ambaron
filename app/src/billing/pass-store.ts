// The owner role's reads and writes of the Buying Pass (docs/pass.md). The run role may read
// what a pass is and write nothing of it (drizzle/0009_pass_rights.sql), so every write of a
// pass, and every read of the provider's ids for one, happens here and nowhere else. Every query
// names the customer itself: row security does not apply to the owner.
//
// A pass changes only from what the payment provider says when asked, by the rule a plan follows
// (docs/billing.md, rule 12): each ask takes the next `lookup_seq` under the buyer's lock, and
// an answer is applied only while that number is still the latest.

import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  type SQL,
  sql,
} from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { cleanLabel } from "../core/clean.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import {
  dealerThreads,
  type PassEndReason,
  type PassNoticeKind,
  type PassRefundCase,
  type PassStatus,
  passes,
  passNotices,
  passPlanDealers,
  passPlans,
  type RefundReason,
} from "../db/schema/pass.js";
import {
  actions,
  approvals,
  billingAccounts,
  customers,
  events,
  OUR_FAILURE_CODES,
} from "../db/schema.js";
import { type Claim, renewClaimForBuyer, systemRun } from "../db/scope.js";
import { newsWaitsOnPacing } from "../dealers/news.js";
import type { PassChanged } from "../events/types.js";
import { tellOwner } from "../owner/tell.js";
import { DEFAULT_PACING, type PacingSettings } from "../timers/pacing.js";
import { DEFAULT_TIMEZONE } from "../timers/settings.js";
import type { BuyerPass } from "./entitlements.js";
import { openCreditOf, passCreditSettings, recordPassCredit } from "./pass-credit.js";
import { type PassNoticeFacts, passNoticeStillTrue } from "./pass-notice-truth.js";
import {
  keepPassNotice,
  openRefund,
  type PassAppliedBy,
  passNoticeKey,
  REFUND_KEY_HOURS,
  type RefundRow,
  recordPassNotice,
  refundsSeen,
  saidStop,
  settleRefund,
  succeededCents,
} from "./pass-refund-store.js";
import {
  cancelledWithRefundText,
  creditOfferText,
  type EndAsk,
  endQuestionText,
  HELD_NOTICES_OPENING,
  outreachFailureText,
  PASS_CANCELLED_TEXT,
  PASS_DISPUTED_TEXT,
  PASS_ENDED_ON_WORD_TEXT,
  PASS_ENDED_SINCE_CONTACTED_TEXT,
  PASS_ENDED_TEXT,
  PASS_LINK,
  PASS_REFUNDED_AT_PROVIDER_TEXT,
  PASS_STAYS_OPEN_TEXT,
  type PassSettings,
  passAlreadyEndedText,
  passEndingText,
  passLiveCatchUpText,
  passLiveText,
  refundGoneThroughText,
} from "./pass-wording.js";
import type { PassPresent, ProviderRefundRecord } from "./payments.js";
import { readBuyerPass } from "./standing.js";

/** The longest promotion code kept, after cleanLabel. The CHECK on the column says the same. */
const PROMOTION_CODE_MAX = 60;

// readBuyerPass is written in src/billing/standing.ts, beside the grant's read, so that what a
// buyer has can be read without this file's imports (the outbox reads it, and this file's imports
// reach the outbox). Re-exported here for the pass's own callers.
export { readBuyerPass } from "./standing.js";

/** readBuyerPass as the owner, for code that holds no scope of the buyer's. */
export function buyerPassOf(db: Db, customerId: string): Promise<BuyerPass> {
  return systemRun(db, (tx) => readBuyerPass(tx, customerId));
}

/** The most buyers whose pass has run out that one housekeeping pass ends. */
export const PASS_ENDS_PER_PASS = 100;

/** The reasons code itself ends a live pass for. A checkout that expired was never live. */
export type LiveEndReason = Exclude<PassEndReason, "checkout_expired">;

/** What records the dealers' closing notes of a pass that ends, in the transaction that ends it. */
export type ClosingNotes = (
  tx: Tx,
  input: { customerId: string; passId: string; threadIds: readonly string[] },
) => Promise<void>;

/** Records no closing note: the default, for code and tests that end a pass with no dealer channel. */
const NO_CLOSING_NOTES: ClosingNotes = async () => {};

let closingNotes: ClosingNotes = NO_CLOSING_NOTES;

/**
 * Sets what records the closing notes from now on, or puts back the default that records none. The
 * app wires closingNoteRecorder (src/dealers/outgoing.ts) when it is built: it is handed in, not
 * imported, because the recorder needs the outbox, which this file must not import (the outbox
 * reaches the pass's code through other paths, and a cycle would follow).
 */
export function useClosingNotes(recorder: ClosingNotes | undefined): void {
  closingNotes = recorder ?? NO_CLOSING_NOTES;
}

/**
 * Records each dealer's closing note when a pass ends, in the same transaction as the end
 * (docs/pass.md, rule 7; docs/dealers.md, "The closing note"). Cameron decided on 2026-11-29 that
 * each dealer still in conversation gets one short note that the buyer is no longer looking. Called
 * by endLivePass after every open thread is closed, with the threads it closed.
 */
export async function recordClosingNotes(
  tx: Tx,
  input: { customerId: string; passId: string; threadIds: readonly string[] },
): Promise<void> {
  await closingNotes(tx, input);
}

/**
 * Ends the plan of first emails of a pass that stops being live, in the same transaction (docs/
 * pass.md, "Asking dealers"): a plan waiting for the tap or released becomes void, every dealer of
 * it not yet decided is not asked (pass_ended), and a waiting outreach.start action is cancelled
 * with its links ended, so nothing can release it. A first email already recorded is held at its
 * claim, which asks whether outreach is allowed.
 */
async function voidPlans(tx: Tx, customerId: string, passId: string): Promise<void> {
  const voided = await tx
    .update(passPlans)
    .set({ state: "void", endedAt: sql`now()` })
    .where(
      and(
        eq(passPlans.customerId, customerId),
        eq(passPlans.passId, passId),
        inArray(passPlans.state, ["waiting", "released"]),
      ),
    )
    .returning({ id: passPlans.id, actionId: passPlans.actionId });
  for (const plan of voided) {
    await tx
      .update(passPlanDealers)
      .set({ state: "not_asked", reason: "pass_ended", decidedAt: sql`now()` })
      .where(
        and(
          eq(passPlanDealers.customerId, customerId),
          eq(passPlanDealers.planId, plan.id),
          eq(passPlanDealers.state, "planned"),
        ),
      );
    const [cancelled] = await tx
      .update(actions)
      .set({
        status: "cancelled",
        error: "the Buying Pass ended before the plan was approved",
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(actions.id, plan.actionId),
          eq(actions.customerId, customerId),
          eq(actions.status, "awaiting_approval"),
        ),
      )
      .returning({ id: actions.id });
    if (cancelled) {
      // Its links end on the database's clock; a tap on one is refused all the same, since the
      // action no longer waits (Approvals.redeem).
      await tx
        .update(approvals)
        .set({ expiresAt: sql`least(${approvals.expiresAt}, now())` })
        .where(and(eq(approvals.actionId, cancelled.id), isNull(approvals.usedAt)));
    }
  }
}

/**
 * Closes every open dealer thread of the buyer's, as the owner role: status and closed_at, and
 * nothing else. Mail that arrives later for a closed thread is still stored and marked as after
 * the close (docs/dealers.md), and nothing answers it. Returns the threads it closed.
 */
async function closeOpenThreads(tx: Tx, customerId: string): Promise<string[]> {
  const closed = await tx
    .update(dealerThreads)
    .set({ status: "closed", closedAt: sql`now()` })
    .where(and(eq(dealerThreads.customerId, customerId), eq(dealerThreads.status, "open")))
    .returning({ id: dealerThreads.id });
  return closed.map((row) => row.id);
}

/**
 * Ends one live pass of the buyer's, in the caller's owner-role transaction, which holds the
 * buyer's lock: the pass ends for `reason` at the database's own now(), any request to end it
 * stops waiting, a refund's case is recorded when one is decided, the buyer's open dealer
 * threads close, and the place for the dealers' closing notes is passed. The pass's free quarter
 * is not touched: it stays the buyer's to redeem whatever the end (src/billing/pass-credit.ts),
 * and a refund in full makes it unusable by being read. Every way a pass stops being live comes
 * through here
 * (docs/pass.md, rule 7). False when the pass was not live: nothing is changed then.
 */
export async function endLivePass(
  tx: Tx,
  input: {
    passId: string;
    customerId: string;
    reason: LiveEndReason;
    refundCase?: PassRefundCase | undefined;
  },
): Promise<boolean> {
  const [ended] = await tx
    .update(passes)
    .set({
      status: "ended",
      endReason: input.reason,
      endedAt: sql`now()`,
      endAskedReason: null,
      endAskedAt: null,
      endQuestionKey: null,
      endQuestionActionId: null,
      ...(input.refundCase ? { refundCase: input.refundCase, refundDecidedAt: sql`now()` } : {}),
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(passes.id, input.passId),
        eq(passes.customerId, input.customerId),
        eq(passes.status, "live"),
      ),
    )
    .returning({ id: passes.id });
  if (!ended) {
    return false;
  }
  await voidPlans(tx, input.customerId, input.passId);
  const threadIds = await closeOpenThreads(tx, input.customerId);
  await recordClosingNotes(tx, { customerId: input.customerId, passId: input.passId, threadIds });
  return true;
}

/**
 * Ends the buyer's live pass when the database's clock has reached its end, with the reason
 * expired, in the caller's owner-role transaction under the buyer's lock. readBuyerPass already
 * gives no outreach from that moment, whatever the row says: this is the bookkeeping. The text
 * that tells the buyer is the pass_ended timer's (src/billing/pass-timers.ts), so it is sent
 * under the limits on unasked texts. Returns how many passes it ended: one at most.
 */
export async function endExpiredIn(tx: Tx, customerId: string): Promise<number> {
  const over = await tx
    .select({ id: passes.id })
    .from(passes)
    .where(
      and(
        eq(passes.customerId, customerId),
        eq(passes.status, "live"),
        // Read fresh inside the buyer's lock, not at the transaction's start (Sol's finding 2).
        lte(passes.endsAt, sql`clock_timestamp()`),
      ),
    );
  let ended = 0;
  for (const pass of over) {
    if (await endLivePass(tx, { passId: pass.id, customerId, reason: "expired" })) {
      ended += 1;
    }
  }
  return ended;
}

/** endExpiredIn in a transaction of its own, as the owner, under the buyer's lock. */
export function endExpiredFor(db: Db, customerId: string): Promise<number> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, customerId);
    return endExpiredIn(tx, customerId);
  });
}

/**
 * Housekeeping's end of passes that have run out: up to PASS_ENDS_PER_PASS buyers whose live pass
 * has reached its end, each in its own transaction under their lock. Returns how many it ended.
 */
export async function endExpiredPasses(db: Db): Promise<number> {
  const due = await systemRun(db, (tx) =>
    tx
      .select({ customerId: passes.customerId })
      .from(passes)
      .where(and(eq(passes.status, "live"), lte(passes.endsAt, sql`now()`)))
      .orderBy(asc(passes.endsAt))
      .limit(PASS_ENDS_PER_PASS),
  );
  let ended = 0;
  for (const pass of due) {
    ended += await endExpiredFor(db, pass.customerId);
  }
  return ended;
}

export {
  type OurRefundCase,
  passRefundKey,
  passRefundProviderKey,
} from "./pass-refund-store.js";

/** What the refunder may refund for a pass: its one payment, while a send of ours is recorded. */
export async function refundTarget(
  db: Db,
  input: { customerId: string; passId: string },
): Promise<
  | {
      provider: string;
      providerPaymentId: string;
      sessionId: string;
      amountCents: number;
    }
  | undefined
> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({
        provider: passes.provider,
        providerPaymentId: passes.providerPaymentId,
        sessionId: passes.providerSessionId,
        status: passes.status,
        refundCase: passes.refundCase,
        refundState: passes.refundState,
        refundAmountCents: passes.refundAmountCents,
        providerRefundId: passes.providerRefundId,
      })
      .from(passes)
      .where(and(eq(passes.id, input.passId), eq(passes.customerId, input.customerId)))
      .limit(1),
  );
  if (
    !row?.providerPaymentId ||
    row.status !== "ended" ||
    (row.refundCase !== "cancel_before_outreach" && row.refundCase !== "our_failure") ||
    row.refundState !== "requested" ||
    row.providerRefundId ||
    !row.refundAmountCents
  ) {
    return undefined;
  }
  return {
    provider: row.provider,
    providerPaymentId: row.providerPaymentId,
    sessionId: row.sessionId,
    amountCents: row.refundAmountCents,
  };
}

/** The database's clock now, read as the owner. */
export async function databaseNow(db: Db): Promise<Date> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({ now: sql<Date>`clock_timestamp()`.mapWith(passes.updatedAt) })
      .from(sql`(select 1) as one`),
  );
  return row?.now ?? new Date();
}

/** How long a claim of a refund's action is good for at the door: the request leaves inside it. */
export const REFUND_CLAIM_MS = 120_000;

/**
 * The door a refund request passes immediately before it leaves (docs/pass.md, rule 12, N4), as
 * the owner under the buyer's lock, with the database's clock read here. It opens only when: the
 * obligation is the current one (the pass is ended with a case of ours, its state requested, no
 * refund of ours known yet, and the payment and the amount the read just confirmed are the ones
 * stored); the action is the pass's latest send, still `sending` under this worker's own claim
 * (its claim time unchanged and younger than REFUND_CLAIM_MS); and, for a replay, the replay is
 * unused and the first request left less than 24 hours ago less the margin. It writes when the
 * request leaves: the first request's time, or the replay's. Anything else shuts it.
 */
export async function refundDoor(
  db: Db,
  input: {
    customerId: string;
    passId: string;
    actionId: string;
    claimedAt: Date;
    now: Date;
    providerPaymentId: string;
    amountCents: number;
    marginMinutes: number;
  },
): Promise<{ open: true } | { open: false; why: string }> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [pass] = await tx
      .select({
        status: passes.status,
        refundCase: passes.refundCase,
        refundState: passes.refundState,
        providerRefundId: passes.providerRefundId,
        providerPaymentId: passes.providerPaymentId,
        refundAmountCents: passes.refundAmountCents,
        refundRequestedAt: passes.refundRequestedAt,
        refundReplayedAt: passes.refundReplayedAt,
        asOf: sql<Date>`clock_timestamp()`.mapWith(passes.updatedAt),
      })
      .from(passes)
      .where(and(eq(passes.id, input.passId), eq(passes.customerId, input.customerId)))
      .limit(1);
    if (
      pass?.status !== "ended" ||
      (pass.refundCase !== "cancel_before_outreach" && pass.refundCase !== "our_failure") ||
      pass.refundState !== "requested" ||
      pass.providerRefundId ||
      pass.providerPaymentId !== input.providerPaymentId ||
      pass.refundAmountCents !== input.amountCents
    ) {
      return { open: false, why: "the refund is no longer the one this send was for" };
    }
    const sends = await tx
      .select({ id: actions.id, status: actions.status, updatedAt: actions.updatedAt })
      .from(actions)
      .where(
        and(
          eq(actions.customerId, input.customerId),
          eq(actions.kind, "refund.make"),
          eq(actions.refundPassId, input.passId),
        ),
      )
      .orderBy(desc(actions.createdAt));
    const [latest] = sends;
    if (
      latest?.id !== input.actionId ||
      latest.status !== "sending" ||
      latest.updatedAt.getTime() !== input.claimedAt.getTime() ||
      input.now.getTime() - input.claimedAt.getTime() > REFUND_CLAIM_MS
    ) {
      return { open: false, why: "this worker no longer holds the send's claim" };
    }
    if (!pass.refundRequestedAt) {
      await tx
        .update(passes)
        .set({ refundRequestedAt: pass.asOf })
        .where(eq(passes.id, input.passId));
      return { open: true };
    }
    if (pass.refundReplayedAt) {
      return { open: false, why: "the one replay has been used" };
    }
    const deadline =
      pass.refundRequestedAt.getTime() +
      REFUND_KEY_HOURS * 3_600_000 -
      input.marginMinutes * 60_000;
    if (pass.asOf.getTime() >= deadline) {
      return { open: false, why: "the first request is too old for its key to be trusted" };
    }
    await tx.update(passes).set({ refundReplayedAt: pass.asOf }).where(eq(passes.id, input.passId));
    return { open: true };
  });
}

/**
 * What the create request's answer does (Sol's finding 10): it stores the refund's id, so that
 * settlement follows that refund from then on (N3), and has the pass read again at `askAt`. It
 * writes no status: a read that may already have settled the refund is newer than this answer.
 * Only while the refund is still the one requested and no id is stored.
 */
export async function recordRefundCreated(
  db: Db,
  input: { passId: string; customerId: string; refundId: string; askAt: Date },
): Promise<void> {
  await systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    await tx
      .update(passes)
      .set({ providerRefundId: input.refundId, reconcileDueAt: dueBy(input.askAt) })
      .where(
        and(
          eq(passes.id, input.passId),
          eq(passes.customerId, input.customerId),
          eq(passes.refundState, "requested"),
          isNull(passes.providerRefundId),
        ),
      );
  });
}

/** Stripe's code for an object it does not have: here, the payment the pass was paid with. */
const MISSING_AT_PROVIDER = "resource_missing";

/**
 * A request Stripe definitely refused (Sol's finding 9): never sent again. Already refunded leads
 * to reads only (found_other_refunds); any other refusal keeps Stripe's code for the owner's list
 * (refused). A disputed payment is recorded with its text by the read that follows, which sees
 * the dispute. Only while the refund is still the one requested.
 */
export async function recordRefundRefused(
  db: Db,
  input: {
    passId: string;
    customerId: string;
    reason: "refused" | "found_other_refunds";
    detail: string;
    askAt: Date;
  },
): Promise<void> {
  const changed = await systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const rows = await tx
      .update(passes)
      .set({
        refundState: "needs_owner",
        refundReason: input.reason,
        refundDetail: input.detail,
        reconcileDueAt: dueBy(input.askAt),
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(passes.id, input.passId),
          eq(passes.customerId, input.customerId),
          eq(passes.refundState, "requested"),
        ),
      )
      .returning({ id: passes.id });
    if (rows.length > 0) {
      // With the refusal, in its transaction (docs/owner.md). Stripe cannot find the payment the
      // pass was paid with: a fault of ours the database should make impossible; any other code,
      // already refunded among them, is a refusal for the owner to read.
      await tellOwner(tx, {
        fault:
          input.reason === "refused" && input.detail === MISSING_AT_PROVIDER
            ? "payment_missing_at_provider"
            : "refund_refused",
        about: input.passId,
      });
    }
    return rows;
  });
  if (changed.length > 0) {
    console.error(
      `pass: Stripe refused a refund (${input.reason}), and it is listed by npm run passes -- owed (pass ${input.passId})`,
    );
  }
}

/** A send that ended before an answer: the pass is read again at `askAt`, and nothing else. */
export async function recordRefundAsk(
  db: Db,
  input: { passId: string; customerId: string; askAt: Date },
): Promise<void> {
  await systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    await tx
      .update(passes)
      .set({ reconcileDueAt: dueBy(input.askAt) })
      .where(and(eq(passes.id, input.passId), eq(passes.customerId, input.customerId)));
  });
}

/**
 * Housekeeping's path to the owner for a refund whose outcome is still not known as the key's
 * lifetime runs out (N4), with no provider call, so it is reached whether or not the provider can
 * be read: a request left, no refund of ours is known, and the first request is 24 hours old less
 * the margin, on the database's clock. Returns how many it handed over.
 */
export async function refundDeadlines(db: Db, marginMinutes: number): Promise<number> {
  const due = sql`${passes.refundRequestedAt} <= clock_timestamp() - make_interval(mins => ${
    REFUND_KEY_HOURS * 60 - marginMinutes
  }::int)`;
  const owed = await systemRun(db, (tx) =>
    tx
      .select({ id: passes.id, customerId: passes.customerId })
      .from(passes)
      .where(and(eq(passes.refundState, "requested"), isNull(passes.providerRefundId), due))
      .limit(PASS_ENDS_PER_PASS),
  );
  let handed = 0;
  for (const row of owed) {
    const changed = await systemRun(db, async (tx) => {
      await lockCustomer(tx, row.customerId);
      const handedOver = await tx
        .update(passes)
        .set({
          refundState: "needs_owner",
          refundReason: "unknown_after_a_day",
          refundDetail: null,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(passes.id, row.id),
            eq(passes.refundState, "requested"),
            isNull(passes.providerRefundId),
            due,
          ),
        )
        .returning({ id: passes.id });
      if (handedOver.length > 0) {
        await tellOwner(tx, { fault: "refund_unknown_after_a_day", about: row.id });
      }
      return handedOver;
    });
    if (changed.length > 0) {
      handed += 1;
      console.error(
        `pass: a refund needs the owner (unknown_after_a_day), and is listed by npm run passes -- owed (pass ${row.id})`,
      );
    }
  }
  return handed;
}

/**
 * The emails of one pass: email.send actions in a dealer thread opened for that pass
 * (`dealer_threads.pass_id`). A shipper's thread and another pass's are not this pass's. The
 * buyer and the pass are values, or the columns of an outer query.
 */
function ofPassThreads(customerId: string | SQL, passId: string | SQL): SQL {
  return sql`(${actions.payload} ->> 'threadId') in (
    select t.id::text from ${dealerThreads} t
    where t.customer_id = ${customerId} and t.pass_id = ${passId} and t.counterparty = 'dealer'
  )`;
}

/**
 * Whether dealer outreach has begun for this pass (docs/pass.md, rule 11): an email of one of the
 * pass's own dealer threads that is sent, being sent, or unknown, since an unknown one may have
 * reached a dealer. A fact about the pass's rows: no clock is compared (Sol's finding 3). One
 * approved and not yet claimed does not count: ending the pass in the same transaction under the
 * buyer's lock is what stops it, as the outbox's claim asks whether outreach is allowed under that
 * same lock (holdDealerEmail). Read in the caller's transaction, which holds the buyer's lock.
 */
export async function outreachBegun(tx: Tx, customerId: string, passId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, customerId),
        eq(actions.kind, "email.send"),
        inArray(actions.status, ["sending", "sent", "unknown"]),
        ofPassThreads(customerId, passId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * A failed email of the pass's own dealer threads that is a failure of ours: its stored failure
 * carries one of the structured codes the outbox and the adapter write (OUR_FAILURE_CODES: the
 * provider refused it for a reason of ours, code wrote an email the adapter would not offer, the
 * channel was off, it waited past six hours unsent). A failure with no code, one that is the
 * dealer's (a suppressed address, a bounce) and a hold of the pass's or the thread's never count
 * (Sol's finding 4).
 */
function ourFailedEmail(customerId: string | SQL, passId: string | SQL): SQL {
  return sql`${actions.customerId} = ${customerId}
    and ${actions.kind} = 'email.send'
    and ${actions.status} = 'failed'
    and ${actions.failureCode} in (${sql.join(
      OUR_FAILURE_CODES.map((code) => sql`${code}`),
      sql`, `,
    )})
    and ${ofPassThreads(customerId, passId)}`;
}

/**
 * Whether a failure of ours has kept the buyer's live pass from reaching any dealer for at least
 * `days` (case (b) of the two refunds, docs/pass.md): no email of the pass has gone out, is going
 * out or ended unknown, and its first failure of ours was at least `days` before `now`. Both
 * times are the app's clock, as the outbox wrote the failure. A buyer who approved nothing has no
 * failure, and never meets it.
 */
export async function outreachFailedByUs(
  tx: Tx,
  input: { customerId: string; passId: string; now: Date; days: number },
): Promise<boolean> {
  if (await outreachBegun(tx, input.customerId, input.passId)) {
    return false;
  }
  const [row] = await tx
    .select({ first: sql<Date | null>`min(${actions.failureAt})`.mapWith(actions.updatedAt) })
    .from(actions)
    .where(ourFailedEmail(input.customerId, input.passId));
  return row?.first != null && input.now.getTime() - row.first.getTime() >= input.days * 86_400_000;
}

/** The key of the one apology a pass cancelled for a failure of ours may send. */
export function passFailureTextKey(passId: string): string {
  return idempotencyKey("pass-outreach-failure", passId);
}

/** The most live passes with a failed dealer email that one housekeeping pass looks at. */
const FAILURE_PASSES_PER_PASS = 100;

/**
 * The live passes case (b) applies to now: a failure of ours in the pass's own threads at least
 * `days` before `now`, and no email of the pass gone out, going out or unknown. Filtered in the
 * query before the limit, so passes already handled or not yet due cannot crowd out those that
 * are (Sol's finding 13). Each is decided again under the buyer's lock (refundForOurFailure).
 */
export async function passesWithFailedEmails(
  db: Db,
  input: { now: Date; days: number },
): Promise<{ passId: string; customerId: string }[]> {
  const dueBy = new Date(input.now.getTime() - input.days * 86_400_000).toISOString();
  const buyer = sql`${passes.customerId}`;
  const pass = sql`${passes.id}`;
  return systemRun(db, (tx) =>
    tx
      .select({ passId: passes.id, customerId: passes.customerId })
      .from(passes)
      .where(
        and(
          eq(passes.status, "live"),
          sql`exists (
            select 1 from ${actions}
            where ${ourFailedEmail(buyer, pass)} and ${actions.failureAt} <= ${dueBy}::timestamptz
          )`,
          sql`not exists (
            select 1 from ${actions}
            where ${actions.customerId} = ${buyer}
              and ${actions.kind} = 'email.send'
              and ${actions.status} in ('sending', 'sent', 'unknown')
              and ${ofPassThreads(buyer, pass)}
          )`,
        ),
      )
      .orderBy(asc(passes.startsAt))
      .limit(FAILURE_PASSES_PER_PASS),
  );
}

/**
 * Case (b) for one pass, as the owner role in one transaction under the buyer's lock: when the
 * pass is still live and a failure of ours has kept it from reaching any dealer for
 * PASS_OUTREACH_FAILURE_DAYS, it is ended refunded for the case our_failure, its threads closed,
 * its refund recorded and the fixed apology recorded, keyed from the pass, so all of it happens
 * once. `awake` is asked under the lock with the buyer's timezone: in their quiet hours nothing is
 * done, and the next housekeeping looks again. Returns what to send, the refund first.
 */
export async function refundForOurFailure(
  db: Db,
  outbox: Outbox,
  input: { passId: string; customerId: string; days: number; now: Date },
): Promise<ActionRow[]> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    // A pass past its end is ended as expired first, on the clock read now: case (b) never
    // refunds a pass that had already run out (Sol's finding 2).
    await endExpiredIn(tx, input.customerId);
    const [pass] = await tx
      .select({ startsAt: passes.startsAt, amountPaidCents: passes.amountPaidCents })
      .from(passes)
      .where(
        and(
          eq(passes.id, input.passId),
          eq(passes.customerId, input.customerId),
          eq(passes.status, "live"),
        ),
      )
      .limit(1);
    if (!pass?.startsAt) {
      return [];
    }
    const failed = await outreachFailedByUs(tx, {
      customerId: input.customerId,
      passId: input.passId,
      now: input.now,
      days: input.days,
    });
    if (!failed) {
      return [];
    }
    await endLivePass(tx, {
      passId: input.passId,
      customerId: input.customerId,
      reason: "refunded",
      refundCase: "our_failure",
    });
    await openRefund(tx, { passId: input.passId, customerId: input.customerId, now: input.now });
    // An unasked text about the buyer's money (docs/pass.md, rule 14): held through the night,
    // and kept for a buyer who said STOP, in words that promise no later text.
    const stopped = await saidStop(tx, input.customerId);
    const text = await recordPassNotice(tx, outbox, {
      customerId: input.customerId,
      passId: input.passId,
      kind: "our_failure",
      body: outreachFailureText(pass.amountPaidCents ?? 0, stopped),
    });
    return text ? [text] : [];
  });
}

/**
 * Where the buyer stands under the refund rule now, for explain_pass_refund, read as the owner,
 * since the run role may not read amounts: for a live pass, whether outreach has begun and what
 * was paid; else, for the latest pass that ended, where its refund stands and its amount; else
 * undefined. A pass that has run out is ended first.
 */
export type RefundNow =
  | { kind: "live"; outreachBegun: boolean; paidCents: number }
  | {
      kind: "ended";
      refund: RefundLabel;
      amountCents: number;
      paidCents: number;
      /** Whether the buyer has said STOP: a sentence that promises a text is left out then. */
      stopped: boolean;
    };

export async function refundNow(db: Db, customerId: string): Promise<RefundNow | undefined> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, customerId);
    await endExpiredIn(tx, customerId);
    const [pass] = await tx
      .select({
        id: passes.id,
        startsAt: passes.startsAt,
        amountPaidCents: passes.amountPaidCents,
      })
      .from(passes)
      .where(and(eq(passes.customerId, customerId), eq(passes.status, "live")))
      .limit(1);
    if (pass?.startsAt) {
      return {
        kind: "live" as const,
        outreachBegun: await outreachBegun(tx, customerId, pass.id),
        paidCents: pass.amountPaidCents ?? 0,
      };
    }
    const [ended] = await tx
      .select({
        refundCase: passes.refundCase,
        refundState: passes.refundState,
        refundReason: passes.refundReason,
        refundAmountCents: passes.refundAmountCents,
        refundedCents: passes.refundedCents,
        paidCents: passes.amountPaidCents,
      })
      .from(passes)
      .where(
        and(
          eq(passes.customerId, customerId),
          eq(passes.status, "ended"),
          sql`${passes.endReason} is distinct from 'checkout_expired'`,
        ),
      )
      .orderBy(desc(passes.endedAt))
      .limit(1);
    if (!ended) {
      return undefined;
    }
    return {
      kind: "ended" as const,
      refund: refundLabelOf(ended),
      // The refund's own stored amount (N2); a refund made at the provider is what was paid.
      amountCents: ended.refundAmountCents ?? ended.paidCents ?? 0,
      paidCents: ended.paidCents ?? 0,
      stopped: await saidStop(tx, customerId),
    };
  });
}

/**
 * Where a pass's refund stands, as the buyer's own run is told it (the note's `refund`, docs/pass.md,
 * "What the model is told") and as explain_pass_refund's text reads it: a plain function of the
 * stored codes. Every refund that is the owner's to act on is one label, "refund not gone through
 * yet": no words for a bank's return are approved, and the model must not be the first to say it.
 */
export type RefundLabel =
  | "no refund"
  | "refund started"
  | "refund gone through"
  | "refund not gone through yet"
  | "refund paid another way";

export function refundLabelOf(row: {
  refundCase: string | null;
  refundState: string | null;
  refundReason: string | null;
}): RefundLabel {
  switch (row.refundState) {
    case "owed":
    case "requested":
      return "refund started";
    case "gone_through":
      return "refund gone through";
    case "needs_owner":
      return "refund not gone through yet";
    case "stopped":
      return row.refundReason === "refunded_elsewhere"
        ? "refund gone through"
        : row.refundReason === "paid_another_way"
          ? "refund paid another way"
          : "no refund";
    default:
      return row.refundCase === "at_provider" ? "refund gone through" : "no refund";
  }
}

/** How long the buyer's YES or NO to the question end_buying_pass sent is waited for. */
export const END_QUESTION_HOURS = 24;

/** The key of the fixed answer a gate gives to one event's YES or NO: one answer an event. */
export function passEndAnswerKey(eventId: string): string {
  return idempotencyKey("pass-end-answer", eventId);
}

/** Why end_buying_pass could not ask its question. */
export type EndAskRefused = "no_live_pass";

/**
 * What end_buying_pass does (docs/pass.md, "Ending on the buyer's word"), as the owner role under
 * the buyer's lock: a pass that has run out is ended first; then, for the buyer's live pass, the
 * question that says exactly what ending it now would mean, chosen from stored rows (whether
 * outreach has begun, and what was paid), is recorded with the tool's key, and the request is
 * stored with its reason, the moment and that key. Nothing else about the pass changes. A second
 * ask replaces the first: only the latest question can be answered.
 */
export async function askToEndPass(
  db: Db,
  outbox: Outbox,
  input: {
    customerId: string;
    reason: EndAsk;
    textKey: string;
    runId: string;
    conversationId: string;
    now: Date;
  },
): Promise<{ action: ActionRow } | { refused: EndAskRefused }> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const earlier = await outbox.findByKey(tx, input.textKey);
    if (earlier) {
      // An earlier try's question stands only when a pass of the buyer's names it: a text a run
      // wrote under the same key is never taken for the question (Sol's finding 6).
      const [named] = await tx
        .select({ id: passes.id })
        .from(passes)
        .where(
          and(eq(passes.customerId, input.customerId), eq(passes.endQuestionActionId, earlier.id)),
        )
        .limit(1);
      if (named) {
        return { action: earlier };
      }
      console.error(
        `pass: a text stood under the question's key that no pass names, so no question was asked (customer ${input.customerId})`,
      );
      return { refused: "no_live_pass" as const };
    }
    await endExpiredIn(tx, input.customerId);
    const [pass] = await tx
      .select({
        id: passes.id,
        startsAt: passes.startsAt,
        amountPaidCents: passes.amountPaidCents,
      })
      .from(passes)
      .where(and(eq(passes.customerId, input.customerId), eq(passes.status, "live")))
      .limit(1);
    if (!pass?.startsAt) {
      return { refused: "no_live_pass" as const };
    }
    const begun = await outreachBegun(tx, input.customerId, pass.id);
    const { action } = await outbox.record(tx, {
      customerId: input.customerId,
      runId: input.runId,
      kind: "message.send",
      idempotencyKey: input.textKey,
      payload: {
        conversationId: input.conversationId,
        body: endQuestionText(input.reason, begun, pass.amountPaidCents ?? 0),
      },
      status: "approved",
      grant: allowMessageToCustomer("the fixed question before a Buying Pass is ended"),
    });
    await tx
      .update(passes)
      .set({
        endAskedReason: input.reason,
        endAskedAt: input.now,
        endQuestionKey: input.textKey,
        endQuestionActionId: action.id,
        updatedAt: sql`now()`,
      })
      .where(eq(passes.id, pass.id));
    return { action };
  });
}

/** What the pass's gate does with a buyer's YES or NO (src/billing/pass-end-gate.ts). */
export type EndAnswer =
  | { kind: "not_ours" }
  | { kind: "answered"; send: ActionRow[] }
  /** The event's own answer is still in another worker's hands: the try must fail. */
  | { kind: "in_flight" };

/**
 * The buyer's whole-message YES or NO to the question end_buying_pass sent, as the pass's gate
 * hands it over, decided in one owner-role transaction under the buyer's lock and fenced by the
 * event's claim, renewed inside it (Sol's finding 11). In order:
 * - The event's own keyed answer, if a try already wrote it: sent or settled, it is the answer;
 *   still being sent, the try fails (the Gates convention).
 * - A live pass past its end is ended as expired first, on the clock read now (finding 2). A
 *   request it had is answered with the fixed words that the pass had already ended, YES or NO,
 *   and no refund.
 * - Otherwise the reply answers the question only when it is that exact question's: the
 *   question was sent (and not later reported undelivered), the buyer's message was received
 *   after it was sent and within END_QUESTION_HOURS, and no other text of ours to the buyer was
 *   sent, is being sent or has an unknown outcome between the two (finding 1). A request that can
 *   no longer be answered is cleared when it is read.
 * - NO clears the request. YES ends the pass, deciding now from the rows as they are: a cancel
 *   with no outreach begun ends it refunded and opens the refund obligation, which is sent once
 *   the payment's present state has been read; a cancel after outreach began ends it cancelled;
 *   bought a car ends it purchased. The answer to a buyer who said STOP promises no later text.
 */
export async function answerEndQuestion(
  db: Db,
  outbox: Outbox,
  input: {
    customerId: string;
    eventId: string;
    claim?: Claim | undefined;
    message: { conversationId: string };
    yes: boolean;
    now: Date;
    settings: PassSettings;
  },
): Promise<EndAnswer> {
  return systemRun(db, async (tx): Promise<EndAnswer> => {
    await lockCustomer(tx, input.customerId);
    if (input.claim) {
      await renewClaimForBuyer(tx, input.customerId, input.claim);
    }
    const key = passEndAnswerKey(input.eventId);
    const answered = await outbox.findByKey(tx, key);
    if (answered) {
      return answered.status === "approved" || answered.status === "sending"
        ? { kind: "in_flight" }
        : { kind: "answered", send: [answered] };
    }
    const record = async (body: string) =>
      (
        await outbox.record(tx, {
          customerId: input.customerId,
          kind: "message.send",
          idempotencyKey: key,
          payload: { conversationId: input.message.conversationId, body, notice: true },
          status: "approved",
          grant: allowMessageToCustomer(
            "the fixed answer to the buyer's word on their Buying Pass",
          ),
        })
      ).action;
    const [asked] = await tx
      .select({
        id: passes.id,
        startsAt: passes.startsAt,
        endsAt: passes.endsAt,
        amountPaidCents: passes.amountPaidCents,
        reason: passes.endAskedReason,
        questionActionId: passes.endQuestionActionId,
        refundAmountCents: passes.refundAmountCents,
        timezone: customers.timezone,
      })
      .from(passes)
      .innerJoin(customers, eq(customers.id, passes.customerId))
      .where(
        and(
          eq(passes.customerId, input.customerId),
          eq(passes.status, "live"),
          isNotNull(passes.endAskedReason),
        ),
      )
      .limit(1);
    if (!asked?.reason || !asked.questionActionId || !asked.startsAt || !asked.endsAt) {
      return { kind: "not_ours" };
    }
    if ((await endExpiredIn(tx, input.customerId)) > 0) {
      return {
        kind: "answered",
        send: [await record(passAlreadyEndedText(asked.endsAt, asked.timezone, input.settings))],
      };
    }
    const clear = () =>
      tx
        .update(passes)
        .set({
          endAskedReason: null,
          endAskedAt: null,
          endQuestionKey: null,
          endQuestionActionId: null,
          updatedAt: sql`now()`,
        })
        .where(eq(passes.id, asked.id));
    const [event] = await tx
      .select({ receivedAt: events.receivedAt })
      .from(events)
      .where(and(eq(events.id, input.eventId), eq(events.customerId, input.customerId)))
      .limit(1);
    // The question is the action the pass names, paired with the buyer (a foreign key holds it).
    const [question] = await tx
      .select()
      .from(actions)
      .where(and(eq(actions.id, asked.questionActionId), eq(actions.customerId, input.customerId)))
      .limit(1);
    if (!event || !question) {
      return { kind: "not_ours" };
    }
    const sentAt = question.sentAt;
    if (
      question.status !== "sent" ||
      !sentAt ||
      question.undeliveredAt ||
      input.now.getTime() - sentAt.getTime() >= END_QUESTION_HOURS * 3_600_000
    ) {
      // Never sent, reported undelivered, or older than a day: it can no longer be answered.
      if (question.status !== "approved" && question.status !== "sending") {
        await clear();
      }
      return { kind: "not_ours" };
    }
    const receivedAt = event.receivedAt.getTime();
    if (
      receivedAt < sentAt.getTime() ||
      receivedAt - sentAt.getTime() >= END_QUESTION_HOURS * 3_600_000
    ) {
      // Received before the question went out: a reply to something else. The same instant is
      // taken as after: the question's send is recorded before the reply can be stored.
      return { kind: "not_ours" };
    }
    if (await anotherTextBetween(tx, input.customerId, question.id, sentAt, event.receivedAt)) {
      return { kind: "not_ours" };
    }
    if (!input.yes) {
      await clear();
      return { kind: "answered", send: [await record(PASS_STAYS_OPEN_TEXT)] };
    }
    const paid = asked.amountPaidCents ?? 0;
    // The free quarter's offer, added to an end that leaves it open (docs/billing.md, "The free
    // quarter with a Buying Pass"): nothing when it is redeemed, lapsed or voided.
    const withOffer = async (body: string, bought: boolean) => {
      const credit = await openCreditOf(tx, { customerId: input.customerId, passId: asked.id });
      return credit
        ? `${body} ${creditOfferText({ lapsesAt: credit.lapsesAt, timezone: asked.timezone, months: passCreditSettings().months }, bought)}`
        : body;
    };
    if (asked.reason === "bought_a_car") {
      await endLivePass(tx, {
        passId: asked.id,
        customerId: input.customerId,
        reason: "purchased",
      });
      return {
        kind: "answered",
        send: [await record(await withOffer(PASS_ENDED_ON_WORD_TEXT, true))],
      };
    }
    if (await outreachBegun(tx, input.customerId, asked.id)) {
      await endLivePass(tx, {
        passId: asked.id,
        customerId: input.customerId,
        reason: "cancelled",
      });
      // Whether the question offered a refund is read from the question itself, so the answer
      // says why there is none when a dealer was emailed after it was asked.
      const offered = paid > 0 && question.payload.body === endQuestionText("cancel", false, paid);
      return {
        kind: "answered",
        send: [
          await record(
            await withOffer(
              offered ? PASS_ENDED_SINCE_CONTACTED_TEXT : PASS_ENDED_ON_WORD_TEXT,
              false,
            ),
          ),
        ],
      };
    }
    await endLivePass(tx, {
      passId: asked.id,
      customerId: input.customerId,
      reason: "refunded",
      refundCase: "cancel_before_outreach",
    });
    await openRefund(tx, { passId: asked.id, customerId: input.customerId, now: input.now });
    const stopped = await saidStop(tx, input.customerId);
    // The amount is the refund's own, stored with it (N2): the whole of what was paid.
    const [opened] = await tx
      .select({ amount: passes.refundAmountCents })
      .from(passes)
      .where(eq(passes.id, asked.id))
      .limit(1);
    const owed = opened?.amount ?? 0;
    return {
      kind: "answered",
      send: [await record(owed > 0 ? cancelledWithRefundText(owed, stopped) : PASS_CANCELLED_TEXT)],
    };
  });
}

/**
 * Whether a text of ours other than the question was sent to the buyer, is being sent, or has an
 * outcome not known, between the question going out and the buyer's reply being received: then
 * the reply may answer that text, not the question. Every kind of text to the buyer counts: a
 * message, a shared contact card and a sign-in link. A text recorded as sent at the very instant
 * the question was is taken as sent before it (the two are sent one after the other, and a text
 * that went out with the run before the question, such as the allowance's notice, can share its
 * instant); one still sending or unknown from that instant counts. The Google gate and the
 * reply-ask gate hold a YES to their own questions to the same test
 * (src/account/google-connect.ts, src/dealers/reply-asks.ts).
 */
export async function anotherTextBetween(
  tx: Tx,
  customerId: string,
  questionId: string,
  sentAt: Date,
  receivedAt: Date,
): Promise<boolean> {
  const from = sentAt.toISOString();
  const to = receivedAt.toISOString();
  const [other] = await tx
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, customerId),
        inArray(actions.kind, ["message.send", "contact.share", "signin.link"]),
        ne(actions.id, questionId),
        sql`(
          (${actions.status} in ('sending', 'unknown') and ${actions.updatedAt} >= ${from}::timestamptz)
          or (${actions.status} = 'sent' and ${actions.sentAt} > ${from}::timestamptz
            and ${actions.sentAt} <= ${to}::timestamptz)
        )`,
      ),
    )
    .limit(1);
  return other !== undefined;
}

/**
 * What a pass with no refund of ours does on the provider's word (docs/pass.md, rule 13), in
 * applyPassAnswer's transaction. Money has gone back only by succeeded refunds (Sol's finding 5):
 * - refunded in full by succeeded refunds: a live pass ends refunded, with the case at_provider,
 *   its threads closed, and one notice. A pass that had already ended for another reason keeps
 *   that reason, records the refund, and gets the same one notice.
 * - a refund still pending: nothing is decided; the pass is read again later.
 * - a pass closed as refunded at the provider whose succeeded refunds no longer cover what was
 *   paid (one later failed): the question is reopened for the owner (provider_refund_failed).
 * - disputed: a live pass ends disputed, its threads closed, and one notice. An ended pass records
 *   the dispute and nothing more. A dispute later closed does not bring the pass back.
 * - refunded in part: what was refunded is recorded, and nothing else.
 * Returns the texts to send and when to read again (null when nothing more is owed).
 */
async function followProvider(
  tx: Tx,
  outbox: Outbox,
  input: {
    passId: string;
    customerId: string;
    present: Extract<PassPresent, { kind: "paid" }>;
    refunds: readonly ProviderRefundRecord[];
    pass: {
      status: PassStatus;
      refundCase: PassRefundCase | null;
      refundState: string | null;
      refundReason: string | null;
    };
    later: Date;
  },
): Promise<{ texts: ActionRow[]; again: Date | null }> {
  const notice = async (kind: PassNoticeKind, body: string) => {
    const text = await recordPassNotice(tx, outbox, {
      customerId: input.customerId,
      passId: input.passId,
      kind,
      body,
    });
    return text ? [text] : [];
  };
  const paid = input.present.capturedCents;
  const back = succeededCents(input.refunds);
  const inFull = paid > 0 && back >= paid;
  const pending = input.refunds.some((refund) => refund.status === "pending");
  if (input.present.disputed && input.pass.status === "live") {
    await endLivePass(tx, {
      passId: input.passId,
      customerId: input.customerId,
      reason: "disputed",
    });
    return { texts: await notice("disputed", PASS_DISPUTED_TEXT), again: null };
  }
  if (inFull) {
    if (input.pass.refundCase === "at_provider") {
      if (input.pass.refundState === "needs_owner") {
        // Covered again in full by succeeded refunds: the owner's question is closed.
        await tx
          .update(passes)
          .set({ refundState: "stopped", refundReason: "refunded_elsewhere", refundDetail: null })
          .where(eq(passes.id, input.passId));
      }
      return { texts: [], again: null };
    }
    if (input.pass.status === "live") {
      await endLivePass(tx, {
        passId: input.passId,
        customerId: input.customerId,
        reason: "refunded",
        refundCase: "at_provider",
      });
    } else if (input.pass.status === "ended") {
      await tx
        .update(passes)
        .set({ refundCase: "at_provider", refundDecidedAt: sql`now()` })
        .where(eq(passes.id, input.passId));
    } else {
      return { texts: [], again: null };
    }
    await tx.update(passes).set({ refundMadeAt: sql`now()` }).where(eq(passes.id, input.passId));
    return {
      texts: await notice("refunded_elsewhere", PASS_REFUNDED_AT_PROVIDER_TEXT),
      again: null,
    };
  }
  if (pending) {
    // Money not yet back: nothing is decided until Stripe's record says so.
    return { texts: [], again: input.later };
  }
  if (input.pass.refundCase === "at_provider" && input.pass.refundState !== "needs_owner") {
    // A refund made at the provider closed the pass, and its succeeded refunds no longer cover
    // what was paid: one later failed. The owner's to settle; no text is sent for it.
    await tx
      .update(passes)
      .set({
        refundState: "needs_owner",
        refundReason: "provider_refund_failed",
        refundAmountCents: sql`coalesce(${passes.refundAmountCents}, ${paid})`,
        refundDetail: refundsSeen(input.refunds),
        updatedAt: sql`now()`,
      })
      .where(eq(passes.id, input.passId));
    // The money has to reach the buyer another way, as for a refund of ours the bank sent back.
    await tellOwner(tx, { fault: "refund_returned_by_bank", about: input.passId });
    console.error(
      `pass: a refund made at the provider later failed, and it is listed by npm run passes -- owed (pass ${input.passId})`,
    );
  }
  return { texts: [], again: null };
}

/** A pass a timer about its end is owed for, and the moment the timer is about. */
export interface PassTimerOwed {
  passId: string;
  customerId: string;
  timezone: string;
  /** For the notice, the pass's end; for the text after it, when it ended. */
  at: Date;
}

/**
 * The live passes whose notice before the end is owed now, by the database's clock: those that
 * end within `noticeDays` and more than `lastHours` from now. A buyer who said STOP is not
 * skipped: the handler keeps the text for their catch-up (docs/pass.md, rule 14). The timer pass
 * writes the timers (src/timers/sweep.ts); this only finds them.
 */
export async function passNoticesOwed(
  tx: Tx,
  input: { noticeDays: number; lastHours: number; limit: number; tryAgain: readonly string[] },
): Promise<PassTimerOwed[]> {
  const rows = await tx
    .select({
      passId: passes.id,
      customerId: passes.customerId,
      timezone: customers.timezone,
      at: passes.endsAt,
    })
    .from(passes)
    .innerJoin(customers, eq(customers.id, passes.customerId))
    .where(
      and(
        eq(passes.status, "live"),
        lte(passes.endsAt, sql`now() + make_interval(days => ${input.noticeDays}::int)`),
        gt(passes.endsAt, sql`now() + make_interval(hours => ${input.lastHours}::int)`),
        stillOwed("pass_ending", input.tryAgain),
      ),
    )
    .orderBy(asc(passes.endsAt))
    .limit(input.limit);
  return rows.flatMap((row) => (row.at ? [{ ...row, at: row.at }] : []));
}

/**
 * Whether a pass still owes its timer of this kind: none planned yet, or the latest held back by
 * the limits on texting (`tryAgain`, the timer pass's TRY_AGAIN). Filtered in the query before its
 * limit, so passes already planned for cannot crowd out those that are not (Sol's finding 13).
 */
function stillOwed(kind: "pass_ending" | "pass_ended", tryAgain: readonly string[]): SQL {
  const again =
    tryAgain.length > 0
      ? // A timer not yet handled has no outcome, and is not one to try again.
        sql`coalesce(t.outcome in (${sql.join(
          tryAgain.map((outcome) => sql`${outcome}`),
          sql`, `,
        )}), false)`
      : sql`false`;
  return sql`coalesce((
    select ${again} from timers t
    where t.customer_id = ${passes.customerId} and t.kind = ${kind}
      and t.data ->> 'passId' = ${passes.id}::text
    order by t.created_at desc limit 1
  ), true)`;
}

/**
 * The passes that ended at their time within the last `withinDays`, by the database's clock, of
 * buyers whose unasked texts are on: the text that says so is owed for each. Only a pass that
 * expired: every other end is told by the answer or the text of what ended it.
 */
export async function passEndTextsOwed(
  tx: Tx,
  input: { withinDays: number; limit: number; tryAgain: readonly string[] },
): Promise<PassTimerOwed[]> {
  const rows = await tx
    .select({
      passId: passes.id,
      customerId: passes.customerId,
      timezone: customers.timezone,
      at: passes.endedAt,
    })
    .from(passes)
    .innerJoin(customers, eq(customers.id, passes.customerId))
    .where(
      and(
        eq(passes.status, "ended"),
        eq(passes.endReason, "expired"),
        gt(passes.endedAt, sql`now() - make_interval(days => ${input.withinDays}::int)`),
        stillOwed("pass_ended", input.tryAgain),
      ),
    )
    .orderBy(asc(passes.endedAt))
    .limit(input.limit);
  return rows.flatMap((row) => (row.at ? [{ ...row, at: row.at }] : []));
}

/** The columns a pass's refund is settled from. */
const REFUND_ROW = {
  passId: passes.id,
  customerId: passes.customerId,
  status: passes.status,
  refundCase: passes.refundCase,
  refundState: passes.refundState,
  refundReason: passes.refundReason,
  refundAmountCents: passes.refundAmountCents,
  refundRequestedAt: passes.refundRequestedAt,
  refundReplayedAt: passes.refundReplayedAt,
  providerRefundId: passes.providerRefundId,
  amountPaidCents: passes.amountPaidCents,
  providerPaymentId: passes.providerPaymentId,
} satisfies Record<keyof RefundRow, unknown>;

/** The key of the one catch-up text an event may carry. */
export function heldNoticesKey(eventId: string): string {
  return idempotencyKey("held-pass-notices", eventId);
}

/** What the catch-up did for one inbound message. */
export type HeldNotices =
  | { kind: "none" }
  /** An earlier try of the event recorded its catch-up and it is still being sent: the try fails. */
  | { kind: "in_flight" }
  /** The catch-up text to send (a retry finds an earlier try's, which the outbox sends once). */
  | { kind: "text"; action: ActionRow };

/** The words a notice is told in, from the pass as it is now: undefined when it is no longer true. */
function noticeWords(
  kind: PassNoticeKind,
  pass: PassNoticeFacts & { refundAmountCents: number | null },
  input: { asOf: Date; timezone: string; settings: PassSettings; stopped: boolean },
): string | undefined {
  if (!passNoticeStillTrue(kind, pass, input.asOf)) {
    return undefined;
  }
  const amount = pass.refundAmountCents ?? 0;
  switch (kind) {
    case "refund_gone_through":
      return amount > 0 ? refundGoneThroughText(amount) : undefined;
    case "disputed":
      return PASS_DISPUTED_TEXT;
    case "refunded_elsewhere":
      return PASS_REFUNDED_AT_PROVIDER_TEXT;
    case "our_failure":
      return outreachFailureText(amount, input.stopped);
    case "pass_live":
      return pass.endsAt
        ? passLiveCatchUpText(pass.endsAt, input.timezone, input.settings)
        : undefined;
    case "pass_ending":
      return pass.endsAt ? passEndingText(pass.endsAt, input.timezone, input.settings) : undefined;
    case "pass_ended":
      return PASS_ENDED_TEXT;
  }
}

/**
 * The catch-up (docs/pass.md, rule 14): at the buyer's message, one text telling what about their
 * pass they were not told, the notices kept for STOP and any left waiting for the morning, oldest
 * first, each in words written now from the pass as it is now, so nothing is told that is no
 * longer true and nothing is told twice. As the owner under the buyer's lock, fenced by the
 * event's claim. Each notice row is reserved for the one catch-up text in the transaction that
 * records it, and is marked told only once that text is confirmed sent (settleHeldNotices); a
 * definite failure frees the rows for the next message, an unknown outcome leaves them unresolved
 * for good. A notice whose own text is being sent, or whose outcome is not known, is left alone.
 * A notice waiting for the morning is released here and its own text cancelled.
 */
export async function tellHeldNotices(
  db: Db,
  outbox: Outbox,
  input: {
    customerId: string;
    eventId: string;
    claim?: Claim | undefined;
    conversationId: string;
    settings: PassSettings;
  },
): Promise<HeldNotices> {
  return systemRun(db, async (tx): Promise<HeldNotices> => {
    await lockCustomer(tx, input.customerId);
    if (input.claim) {
      await renewClaimForBuyer(tx, input.customerId, input.claim);
    }
    const key = heldNoticesKey(input.eventId);
    const earlier = await outbox.findByKey(tx, key);
    if (earlier) {
      const [reserved] = await tx
        .select({ id: passNotices.id })
        .from(passNotices)
        .where(
          and(
            eq(passNotices.customerId, input.customerId),
            eq(passNotices.reservedActionId, earlier.id),
          ),
        )
        .limit(1);
      if (!reserved && earlier.status !== "sent") {
        // Not one of ours: a text a run wrote under the key is never sent as the catch-up.
        return { kind: "none" };
      }
      return earlier.status === "approved" || earlier.status === "sending"
        ? { kind: "in_flight" }
        : { kind: "none" };
    }
    await settleOpenNotices(tx, input.customerId);
    const open = await tx
      .select({
        id: passNotices.id,
        passId: passNotices.passId,
        kind: passNotices.kind,
        actionId: passNotices.actionId,
        actionStatus: actions.status,
      })
      .from(passNotices)
      .leftJoin(
        actions,
        and(eq(actions.id, passNotices.actionId), eq(actions.customerId, passNotices.customerId)),
      )
      .where(
        and(
          eq(passNotices.customerId, input.customerId),
          isNull(passNotices.doneAt),
          isNull(passNotices.reservedActionId),
        ),
      )
      .orderBy(asc(passNotices.createdAt));
    const releasable = open.filter(
      (row) =>
        !row.actionId ||
        row.actionStatus === "approved" ||
        row.actionStatus === "failed" ||
        row.actionStatus === "cancelled",
    );
    if (releasable.length === 0) {
      return { kind: "none" };
    }
    const [buyer] = await tx
      .select({ timezone: customers.timezone, off: customers.unaskedOffAt })
      .from(customers)
      .where(eq(customers.id, input.customerId))
      .limit(1);
    const lines: string[] = [];
    const told: string[] = [];
    const cancel: string[] = [];
    for (const row of releasable) {
      const [pass] = await tx
        .select({
          status: passes.status,
          endReason: passes.endReason,
          endsAt: passes.endsAt,
          refundCase: passes.refundCase,
          refundState: passes.refundState,
          refundReason: passes.refundReason,
          refundAmountCents: passes.refundAmountCents,
          asOf: sql<Date>`clock_timestamp()`.mapWith(passes.updatedAt),
        })
        .from(passes)
        .where(and(eq(passes.id, row.passId), eq(passes.customerId, input.customerId)))
        .limit(1);
      const words = pass
        ? noticeWords(row.kind, pass, {
            asOf: pass.asOf,
            timezone: buyer?.timezone ?? "",
            settings: input.settings,
            stopped: Boolean(buyer?.off),
          })
        : undefined;
      if (row.actionId && row.actionStatus === "approved") {
        cancel.push(row.actionId);
      }
      if (!words) {
        await tx
          .update(passNotices)
          .set({ doneAt: sql`now()`, done: "dropped" })
          .where(eq(passNotices.id, row.id));
        continue;
      }
      lines.push(words);
      told.push(row.id);
    }
    if (cancel.length > 0) {
      // Released into the catch-up: the text waiting for the morning is not sent as well.
      await tx
        .update(actions)
        .set({ status: "cancelled", error: HELD_NOTICE_RELEASED, updatedAt: sql`now()` })
        .where(and(inArray(actions.id, cancel), eq(actions.status, "approved")));
    }
    if (lines.length === 0) {
      return { kind: "none" };
    }
    const { action } = await outbox.record(tx, {
      customerId: input.customerId,
      kind: "message.send",
      idempotencyKey: key,
      payload: {
        conversationId: input.conversationId,
        body: [HELD_NOTICES_OPENING, ...lines].join("\n"),
        notice: true,
      },
      status: "approved",
      grant: allowMessageToCustomer("what happened to the buyer's pass while Ambaron was silent"),
    });
    await tx
      .update(passNotices)
      .set({ reservedActionId: action.id })
      .where(inArray(passNotices.id, told));
    return { kind: "text", action };
  });
}

/** Why a notice's own text was cancelled: the catch-up told it instead. */
export const HELD_NOTICE_RELEASED = "told in the catch-up at the buyer's next message instead";

/**
 * Settles what the texts of a buyer's open notices became, under the caller's lock: a notice
 * whose own text was sent, or whose catch-up text was sent, is told; a catch-up text that
 * definitely failed frees its notices for the next message; anything else is left as it is.
 */
async function settleOpenNotices(tx: Tx, customerId: string): Promise<void> {
  const rows = await tx
    .select({
      id: passNotices.id,
      actionId: passNotices.actionId,
      reservedActionId: passNotices.reservedActionId,
    })
    .from(passNotices)
    .where(and(eq(passNotices.customerId, customerId), isNull(passNotices.doneAt)));
  for (const row of rows) {
    const ids = [row.actionId, row.reservedActionId].filter((id): id is string => Boolean(id));
    const statuses =
      ids.length === 0
        ? []
        : await tx
            .select({ id: actions.id, status: actions.status })
            .from(actions)
            .where(and(eq(actions.customerId, customerId), inArray(actions.id, ids)));
    const of = (id: string | null) => statuses.find((status) => status.id === id)?.status;
    if (of(row.actionId) === "sent" || of(row.reservedActionId) === "sent") {
      await tx
        .update(passNotices)
        .set({ doneAt: sql`now()`, done: "told" })
        .where(eq(passNotices.id, row.id));
    } else if (
      row.reservedActionId &&
      (of(row.reservedActionId) === "failed" || of(row.reservedActionId) === "cancelled")
    ) {
      await tx
        .update(passNotices)
        .set({ reservedActionId: null })
        .where(eq(passNotices.id, row.id));
    }
  }
}

/** After a catch-up text's send: its notices are told, freed or left, as its outcome says. */
export async function settleHeldNotices(db: Db, customerId: string): Promise<void> {
  await systemRun(db, async (tx) => {
    await lockCustomer(tx, customerId);
    await settleOpenNotices(tx, customerId);
  });
}

/**
 * For the two timers about a pass's end: when the buyer has said STOP, the text is kept for their
 * catch-up instead of being written (docs/pass.md, rule 14). As the owner under the buyer's
 * lock. Says whether it kept it.
 */
export async function keepNoticeIfStopped(
  db: Db,
  input: { customerId: string; passId: string; kind: "pass_ending" | "pass_ended" },
): Promise<boolean> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    if (!(await saidStop(tx, input.customerId))) {
      return false;
    }
    const [pass] = await tx
      .select({ id: passes.id })
      .from(passes)
      .where(and(eq(passes.id, input.passId), eq(passes.customerId, input.customerId)))
      .limit(1);
    if (!pass) {
      return false;
    }
    await keepPassNotice(tx, input);
    return true;
  });
}

/**
 * For the two timers about a pass's end: a text pacing holds (newsWaitsOnPacing, asked where it
 * would be recorded, or the outbox's claim for a stored critical or opted_out) is kept for the
 * buyer's catch-up, as for a buyer who said STOP, and the timer is not planned again (docs/pass.md,
 * rule 9). As the owner under the buyer's lock. Says whether it kept it.
 */
export async function keepPassTextForCatchUp(
  db: Db,
  input: { customerId: string; passId: string; kind: "pass_ending" | "pass_ended" },
): Promise<boolean> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [pass] = await tx
      .select({ id: passes.id })
      .from(passes)
      .where(and(eq(passes.id, input.passId), eq(passes.customerId, input.customerId)))
      .limit(1);
    if (!pass) {
      return false;
    }
    await keepPassNotice(tx, input);
    return true;
  });
}

/**
 * For the two timers about a pass's end: a text the texting provider refused, because the buyer
 * opted out there (RecipientOptedOut) or for any other definite reason, is kept for the buyer's
 * catch-up and never offered again by itself, as a notice about money is (docs/pass.md, rule 14)
 * and as a dealer's news is (src/dealers/news.ts). A text the outbox ended before the provider was
 * asked (`heldBefore`, the outbox's own fixed words) is left to the timer pass, which plans it
 * again while its window is open. As the owner under the buyer's lock. Says whether it kept it.
 */
export async function keepRefusedPassText(
  db: Db,
  input: {
    customerId: string;
    passId: string;
    kind: "pass_ending" | "pass_ended";
    /** The key of the timer's text (timerTextKey). */
    actionKey: string;
    heldBefore: readonly string[];
  },
): Promise<boolean> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [text] = await tx
      .select({ status: actions.status, error: actions.error })
      .from(actions)
      .where(
        and(eq(actions.customerId, input.customerId), eq(actions.idempotencyKey, input.actionKey)),
      )
      .limit(1);
    if (text?.status !== "failed" || input.heldBefore.includes(text.error ?? "")) {
      return false;
    }
    const [pass] = await tx
      .select({ id: passes.id })
      .from(passes)
      .where(and(eq(passes.id, input.passId), eq(passes.customerId, input.customerId)))
      .limit(1);
    if (!pass) {
      return false;
    }
    await keepPassNotice(tx, {
      customerId: input.customerId,
      passId: input.passId,
      kind: input.kind,
    });
    return true;
  });
}

/** A refund of a pass's that is the company's to act on, as `npm run passes -- owed` lists it. */
export interface RefundForOwner {
  passId: string;
  /** Our own id for the buyer: never their email address or phone number. */
  customerId: string;
  reason: RefundReason;
  amountCents: number;
  /** Stripe's code for a refusal, or what a read showed: code's own words. */
  detail: string | null;
  /** When the refund last changed. */
  since: Date;
}

/**
 * Every refund that is the company's to act on (docs/pass.md, the outcomes table): its state is
 * needs_owner, and its reason says why (the balance at Stripe is short, the bank returned it,
 * Stripe refused it or needs an action, its record does not match the pass, or a day passed with
 * none at Stripe). Read as the owner, oldest first. Nothing else is listed: not a queue of every
 * buyer's refund.
 */
export async function refundsForOwner(db: Db): Promise<RefundForOwner[]> {
  const rows = await systemRun(db, (tx) =>
    tx
      .select({
        passId: passes.id,
        customerId: passes.customerId,
        reason: passes.refundReason,
        amountCents: passes.refundAmountCents,
        detail: passes.refundDetail,
        since: passes.updatedAt,
      })
      .from(passes)
      .where(eq(passes.refundState, "needs_owner"))
      .orderBy(asc(passes.updatedAt)),
  );
  return rows.flatMap((row) =>
    row.reason ? [{ ...row, reason: row.reason, amountCents: row.amountCents ?? 0 }] : [],
  );
}

/** The reasons a refund may be paid another way: Stripe can no longer send it. */
export const PAY_ANOTHER_WAY: readonly RefundReason[] = [
  "returned",
  "balance_gave_up",
  "provider_refund_failed",
];

/** What recording a refund paid another way did. */
export type PaidAnotherWay = "recorded" | "no_such_pass" | "not_returned";

/** The refund a pass owes, for the owner's command: its amount and why it needs him. */
export async function ownerRefundOf(
  db: Db,
  passId: string,
): Promise<{ amountCents: number; reason: RefundReason | null; state: string | null } | undefined> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({
        amountCents: passes.refundAmountCents,
        reason: passes.refundReason,
        state: passes.refundState,
      })
      .from(passes)
      .where(eq(passes.id, passId))
      .limit(1),
  );
  return row ? { ...row, amountCents: row.amountCents ?? 0 } : undefined;
}

/**
 * Records that the owner paid a buyer another way for a refund Stripe can no longer send (the
 * bank returned it, the balance never covered it, or a refund made at the provider failed): who
 * and how, in his own words, and when. It moves no money and asks no one; it closes the obligation
 * (state stopped, reason paid_another_way). Stripe's page says to arrange an alternative way for a
 * failed refund ("Refund and cancel payments", read 2026-11-30). As the owner, under the buyer's
 * lock.
 */
export async function recordPaidAnotherWay(
  db: Db,
  input: { passId: string; by: string; how: string },
): Promise<PaidAnotherWay> {
  return systemRun(db, async (tx) => {
    const [found] = await tx
      .select({ customerId: passes.customerId })
      .from(passes)
      .where(eq(passes.id, input.passId))
      .limit(1);
    if (!found) {
      return "no_such_pass";
    }
    await lockCustomer(tx, found.customerId);
    const [done] = await tx
      .update(passes)
      .set({
        refundState: "stopped",
        refundReason: "paid_another_way",
        refundDetail: null,
        paidAnotherWayBy: input.by,
        paidAnotherWayHow: input.how,
        paidAnotherWayAt: sql`now()`,
        reconcileDueAt: null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(passes.id, input.passId),
          eq(passes.refundState, "needs_owner"),
          inArray(passes.refundReason, [...PAY_ANOTHER_WAY]),
        ),
      )
      .returning({ id: passes.id });
    if (!done) {
      return "not_returned";
    }
    console.info(`pass: a refund was recorded as paid another way (pass ${input.passId})`);
    return "recorded";
  });
}

/** The buyer's Buying Pass as the account page shows it: codes and dates only. */
export interface PassForAccount {
  status: "none" | "offered" | "live" | "ended";
  liveUntil: Date | null;
  endedOn: Date | null;
  endedBecause: "expired" | "purchased" | "cancelled" | "refunded" | "disputed" | null;
  refund: "none" | "started" | "gone_through" | "returned_by_bank";
  refundChangedOn: Date | null;
  paidCents: number | null;
}

/**
 * What the account page shows of the buyer's latest Buying Pass (the going-live stream's page),
 * read as the owner: its status; the day it runs to, or ended and why; and its refund's state, in
 * codes and dates and no sentence, with no provider id and no promotion code. An offered pass is
 * its status alone. A checkout that expired unpaid is no pass.
 */
export async function passForAccount(db: Db, customerId: string): Promise<PassForAccount> {
  const none: PassForAccount = {
    status: "none",
    liveUntil: null,
    endedOn: null,
    endedBecause: null,
    refund: "none",
    refundChangedOn: null,
    paidCents: null,
  };
  const [pass] = await systemRun(db, (tx) =>
    tx
      .select({
        status: passes.status,
        endReason: passes.endReason,
        endsAt: passes.endsAt,
        endedAt: passes.endedAt,
        refundCase: passes.refundCase,
        refundState: passes.refundState,
        refundReason: passes.refundReason,
        refundDecidedAt: passes.refundDecidedAt,
        refundMadeAt: passes.refundMadeAt,
        paidCents: passes.amountPaidCents,
        updatedAt: passes.updatedAt,
      })
      .from(passes)
      .where(
        and(
          eq(passes.customerId, customerId),
          sql`${passes.endReason} is distinct from 'checkout_expired'`,
        ),
      )
      .orderBy(desc(passes.offeredAt))
      .limit(1),
  );
  if (!pass) {
    return none;
  }
  if (pass.status === "offered") {
    return { ...none, status: "offered" };
  }
  const refund: PassForAccount["refund"] =
    pass.refundState === "gone_through" ||
    pass.refundCase === "at_provider" ||
    pass.refundReason === "paid_another_way" ||
    pass.refundReason === "refunded_elsewhere"
      ? "gone_through"
      : pass.refundReason === "returned"
        ? "returned_by_bank"
        : pass.refundState === "owed" ||
            pass.refundState === "requested" ||
            pass.refundState === "needs_owner"
          ? "started"
          : "none";
  const ended = pass.status === "ended";
  const because = pass.endReason === "checkout_expired" ? null : pass.endReason;
  return {
    status: ended ? "ended" : "live",
    liveUntil: ended ? null : pass.endsAt,
    endedOn: ended ? pass.endedAt : null,
    endedBecause: ended ? because : null,
    refund,
    refundChangedOn:
      refund === "none" ? null : (pass.refundMadeAt ?? pass.refundDecidedAt ?? pass.updatedAt),
    paidCents: pass.paidCents,
  };
}

/** What the owner keeps of one pass that an ask needs. */
export interface StoredPass {
  id: string;
  customerId: string;
  status: PassStatus;
  provider: string;
  providerSessionId: string;
  /** The payment's id, when the pass has one: its refunds are read with every ask about it. */
  providerPaymentId: string | null;
}

const STORED = {
  id: passes.id,
  customerId: passes.customerId,
  status: passes.status,
  provider: passes.provider,
  providerSessionId: passes.providerSessionId,
  providerPaymentId: passes.providerPaymentId,
};

/** The buyer's pass that is offered or live, if there is one: at most one of each is stored. */
export async function openPasses(db: Db, customerId: string): Promise<StoredPass[]> {
  return systemRun(db, (tx) =>
    tx
      .select(STORED)
      .from(passes)
      .where(and(eq(passes.customerId, customerId), inArray(passes.status, ["offered", "live"])))
      .orderBy(asc(passes.offeredAt)),
  );
}

/**
 * How long after a pass goes live it is asked about once more: a delivery about its payment that
 * arrived before the payment's id was stored found no pass, and is read by that ask (Sol's finding 8).
 */
export const PAID_ASK_AGAIN_MINUTES = 15;

/** `reconcile_due_at` set to `at`, or kept when it is already set earlier. */
function dueBy(at: Date) {
  const time = sql`${at.toISOString()}::timestamptz`;
  return sql`least(coalesce(${passes.reconcileDueAt}, ${time}), ${time})`;
}

/**
 * The pass a verified delivery about a checkout is a prompt for, found by the provider and the
 * checkout's id and by nothing else in the delivery (docs/pass.md, "The webhook"), or undefined
 * when no stored pass names that checkout. In the same step, under the buyer's lock, the pass is
 * owed an ask by `owedBy` at the latest and its `lookup_seq` moves on, so an ask that started
 * before this delivery arrived is not applied, and a delivery whose event is then dropped still
 * leaves housekeeping an ask to make. The event carries none of the provider's ids: not the
 * session's, the provider customer's or the payment's. The run role can read its own buyer's
 * events, which it may not do of a pass's provider ids, and the handler finds the binding and
 * the pass itself.
 */
export async function passForSession(
  db: Db,
  input: { provider: string; sessionId: string; eventId: string; owedBy: Date },
): Promise<PassChanged | undefined> {
  return systemRun(db, async (tx) => {
    const [found] = await tx
      .select({ id: passes.id, customerId: passes.customerId })
      .from(passes)
      .where(
        and(eq(passes.provider, input.provider), eq(passes.providerSessionId, input.sessionId)),
      )
      .limit(1);
    if (!found) {
      return undefined;
    }
    await lockCustomer(tx, found.customerId);
    const [owed] = await tx
      .update(passes)
      .set({ lookupSeq: sql`${passes.lookupSeq} + 1`, reconcileDueAt: dueBy(input.owedBy) })
      .where(eq(passes.id, found.id))
      .returning({ id: passes.id });
    if (!owed) {
      return undefined;
    }
    return {
      type: "pass.changed",
      source: "pass",
      externalId: input.eventId,
      customerId: found.customerId,
      provider: input.provider,
      providerCustomerId: null,
      providerPaymentId: null,
    };
  });
}

/**
 * The pass a verified delivery about a payment is a prompt for (a refund, a charge refunded, a
 * dispute), found as the owner by the provider and the payment's id that the provider gave when
 * the pass became live, and by nothing else in the delivery; undefined when no stored pass was
 * paid with it. In the same step, under the buyer's lock, the pass is owed an ask and its
 * `lookup_seq` moves on, as passForSession does for a checkout.
 */
export async function passForPayment(
  db: Db,
  input: { provider: string; paymentId: string; eventId: string; owedBy: Date },
): Promise<PassChanged | undefined> {
  return systemRun(db, async (tx) => {
    const [found] = await tx
      .select({ id: passes.id, customerId: passes.customerId })
      .from(passes)
      .where(
        and(eq(passes.provider, input.provider), eq(passes.providerPaymentId, input.paymentId)),
      );
    if (!found) {
      return undefined;
    }
    await lockCustomer(tx, found.customerId);
    await tx
      .update(passes)
      .set({ lookupSeq: sql`${passes.lookupSeq} + 1`, reconcileDueAt: dueBy(input.owedBy) })
      .where(eq(passes.id, found.id));
    return {
      type: "pass.changed",
      source: "pass",
      externalId: input.eventId,
      customerId: found.customerId,
      provider: input.provider,
      providerCustomerId: null,
      providerPaymentId: null,
    };
  });
}

/** The passes of a buyer an ask is owed for, of this provider, the longest due first. */
export async function passesOwed(
  db: Db,
  input: { customerId: string; provider: string; limit: number },
): Promise<StoredPass[]> {
  return systemRun(db, (tx) =>
    tx
      .select(STORED)
      .from(passes)
      .where(
        and(
          eq(passes.customerId, input.customerId),
          eq(passes.provider, input.provider),
          isNotNull(passes.reconcileDueAt),
        ),
      )
      .orderBy(asc(passes.reconcileDueAt))
      .limit(input.limit),
  );
}

/** Up to `limit` passes of this provider, of any buyer, whose ask is due, the longest due first. */
export async function passesDue(
  db: Db,
  input: { provider: string; now: Date; limit: number },
): Promise<StoredPass[]> {
  return systemRun(db, (tx) =>
    tx
      .select(STORED)
      .from(passes)
      .where(and(eq(passes.provider, input.provider), lte(passes.reconcileDueAt, input.now)))
      .orderBy(asc(passes.reconcileDueAt))
      .limit(input.limit),
  );
}

/**
 * Starts one ask of the provider about a pass, as the owner role under the buyer's lock, before
 * the provider is asked: moves `lookup_seq` on and makes sure an ask is owed by `due` at the
 * latest. Returns the new number, which the answer must still find to be applied.
 */
export async function startPassLookup(
  db: Db,
  input: { passId: string; customerId: string; due: Date },
): Promise<number | undefined> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [row] = await tx
      .update(passes)
      .set({ lookupSeq: sql`${passes.lookupSeq} + 1`, reconcileDueAt: dueBy(input.due) })
      .where(and(eq(passes.id, input.passId), eq(passes.customerId, input.customerId)))
      .returning({ lookupSeq: passes.lookupSeq });
    return row?.lookupSeq;
  });
}

/**
 * The housekeeping pass's start of an ask: as startPassLookup, but only while the ask is still
 * due at `now`, and with the time moved out to `until`, so two passes cannot both ask and a
 * failed ask is already put off (docs/billing.md, rule 12, "Housekeeping's pass").
 */
export async function claimPassLookup(
  db: Db,
  input: { passId: string; customerId: string; now: Date; until: Date },
): Promise<number | undefined> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [row] = await tx
      .update(passes)
      .set({ lookupSeq: sql`${passes.lookupSeq} + 1`, reconcileDueAt: input.until })
      .where(
        and(
          eq(passes.id, input.passId),
          eq(passes.customerId, input.customerId),
          lte(passes.reconcileDueAt, input.now),
        ),
      )
      .returning({ lookupSeq: passes.lookupSeq });
    return row?.lookupSeq;
  });
}

/** What applying the provider's answer about a pass did. */
export interface PassApplied {
  /** False when nothing was written: a later ask has started, or the row is not the one asked about. */
  applied: boolean;
  /** The pass's status after the answer, when it was applied. */
  status?: PassStatus | undefined;
  /** The text that tells the buyer their pass is live, when this answer made it live. */
  text?: ActionRow | undefined;
  /** A send of the pass's refund that this answer recorded, to send now. */
  refund?: ActionRow | undefined;
  /** The money notices this answer recorded, to send now. */
  texts?: ActionRow[] | undefined;
  /**
   * True when this answer made an offered pass live: the caller then makes the plan of first
   * emails and sends it for the buyer's approval (src/billing/pass-plan.ts).
   */
  madeLive?: true | undefined;
}

/** The key of the text that tells the buyer a pass is live: from the pass, so it is written once. */
export function passLiveKey(passId: string): string {
  return passNoticeKey(passId, "pass_live");
}

/**
 * Applies what the provider says of a pass's checkout now (docs/pass.md, rule 2), as the owner
 * role in one transaction under the buyer's lock, only while `lookup_seq` is still this ask's
 * and the row still names the checkout asked about.
 *
 * - "paid" makes an offered pass live: bought and starting at the database's own now(), ending
 *   PASS_DAYS later, with the payment's id, the amount and the promotion code, cleaned, and the
 *   text that tells the buyer recorded in the same transaction, keyed from the pass. A pass
 *   already live changes nothing and texts nothing.
 * - "expired" ends an offered pass with the reason checkout_expired, and sends nothing.
 * - "open" and "processing" change nothing but when to ask again: `again`, so an offered pass
 *   whose deliveries were lost is still asked about until it is paid or expired.
 *
 * Any answer applied clears the ask owed, unless it said to ask again.
 */
export async function applyPassAnswer(
  db: Db,
  outbox: Outbox,
  input: {
    passId: string;
    customerId: string;
    sessionId: string;
    /** The connected provider, and the buyer's provider customer the answer was asked about. */
    provider: string;
    providerCustomerId: string;
    present: PassPresent;
    /** The payment's refunds at Stripe, read with the answer; undefined when they could not be. */
    refunds?: readonly ProviderRefundRecord[] | undefined;
    /** The database's clock when this ask began, before the provider was read. */
    readBegunAt: Date;
    /** PASS_REFUND_REPLAY_MARGIN_MINUTES: how far inside the key's 24 hours a replay must leave. */
    refundMarginMinutes: number;
    lookupSeq: number;
    conversationId: string;
    settings: PassSettings;
    /** When to ask again after an answer that the checkout is still open or processing. */
    again: Date;
    now: Date;
    /** The ladder of pacing, for newsWaitsOnPacing. Left out, the provider's documented one. */
    pacing?: PacingSettings | undefined;
    /**
     * What prompted this ask: the provider's delivery, the buyer's own ask, or housekeeping's
     * reconcile. Carried on the live text (MessagePayload.passNotice.appliedBy). Left out, the
     * reconcile's, which waits for the end of the buyer's quiet hours.
     */
    appliedBy?: PassAppliedBy | undefined;
  },
): Promise<PassApplied> {
  const { present } = input;
  return systemRun(db, async (tx): Promise<PassApplied> => {
    await lockCustomer(tx, input.customerId);
    // A live pass past its end is ended as expired before anything the provider says is applied,
    // so a later answer never changes its reason (Sol's finding 2).
    await endExpiredIn(tx, input.customerId);
    const [row] = await tx
      .select({
        status: passes.status,
        lookupSeq: passes.lookupSeq,
        disputedAt: passes.disputedAt,
      })
      .from(passes)
      .where(
        and(
          eq(passes.id, input.passId),
          eq(passes.customerId, input.customerId),
          eq(passes.provider, input.provider),
          eq(passes.providerSessionId, input.sessionId),
        ),
      )
      .limit(1);
    if (!row) {
      return { applied: false };
    }
    // Asked again under the lock, where a binding is written: an answer about the customer the
    // buyer was bound to when the ask began is not applied once the binding has changed.
    const [binding] = await tx
      .select({ provider: billingAccounts.provider, id: billingAccounts.providerCustomerId })
      .from(billingAccounts)
      .where(eq(billingAccounts.customerId, input.customerId))
      .limit(1);
    if (binding?.provider !== input.provider || binding.id !== input.providerCustomerId) {
      console.warn(
        `pass: an answer about a pass was refused: the buyer's binding is not the one asked about (pass ${input.passId})`,
      );
      return { applied: false };
    }
    if (row.lookupSeq !== input.lookupSeq) {
      // A later ask has started, and its answer may be newer than this one. It applies its own,
      // or leaves the ask it set owed; clearing that here would leave nothing to ask again.
      console.info(
        `pass: an answer about a pass was dropped because a later ask has started (pass ${input.passId})`,
      );
      return { applied: false };
    }
    const settled = { reconcileDueAt: null, updatedAt: input.now };
    const own = and(eq(passes.id, input.passId), eq(passes.lookupSeq, input.lookupSeq));
    if (present.kind === "open" || present.kind === "processing") {
      await tx.update(passes).set({ reconcileDueAt: input.again, updatedAt: input.now }).where(own);
      return { applied: true, status: row.status };
    }
    if (present.kind === "expired") {
      if (row.status !== "offered") {
        // A checkout that was paid cannot expire afterwards, and an ended pass stays ended.
        await tx.update(passes).set(settled).where(own);
        return { applied: true, status: row.status };
      }
      await tx
        .update(passes)
        .set({
          ...settled,
          status: "ended",
          endReason: "checkout_expired",
          endedAt: sql`now()`,
        })
        .where(own);
      return { applied: true, status: "ended" };
    }
    if (row.status !== "offered") {
      // Live or ended: the payment is told again. What Stripe says of refunds and a dispute is
      // recorded, a refund of ours is settled by Stripe's own record of it, and a pass with no
      // refund of ours follows what was done at Stripe.
      await tx
        .update(passes)
        .set({
          refundedCents: present.refundedCents,
          ...(present.disputed ? { disputedAt: sql`coalesce(${passes.disputedAt}, now())` } : {}),
        })
        .where(own);
      if (present.disputed && !row.disputedAt) {
        // The dispute is first recorded here: the owner answers it at the provider.
        await tellOwner(tx, { fault: "payment_disputed", about: input.passId });
      }
      const [pass] = await tx
        .select(REFUND_ROW)
        .from(passes)
        .where(eq(passes.id, input.passId))
        .limit(1);
      if (!pass) {
        return { applied: false };
      }
      const ours =
        pass.refundCase === "cancel_before_outreach" || pass.refundCase === "our_failure";
      if (ours) {
        if (!input.refunds) {
          // The refunds could not be read: nothing is decided, and the ask stays owed.
          await tx
            .update(passes)
            .set({ reconcileDueAt: input.again, updatedAt: input.now })
            .where(own);
          return { applied: true, status: row.status };
        }
        const done = await settleRefund(tx, outbox, {
          pass,
          present,
          refunds: input.refunds,
          readBegunAt: input.readBegunAt,
          now: input.now,
          marginMinutes: input.refundMarginMinutes,
        });
        await tx
          .update(passes)
          .set({ reconcileDueAt: done.again, updatedAt: input.now })
          .where(own);
        return { applied: true, status: row.status, refund: done.refund, texts: done.texts };
      }
      if (!input.refunds) {
        // Money back is read from the refunds alone: unreadable, nothing is decided.
        await tx
          .update(passes)
          .set({ reconcileDueAt: input.again, updatedAt: input.now })
          .where(own);
        return { applied: true, status: row.status };
      }
      const followed = await followProvider(tx, outbox, {
        passId: input.passId,
        customerId: input.customerId,
        present,
        refunds: input.refunds,
        pass: {
          status: pass.status as PassStatus,
          refundCase: pass.refundCase as PassRefundCase | null,
          refundState: pass.refundState,
          refundReason: pass.refundReason,
        },
        later: input.again,
      });
      await tx
        .update(passes)
        .set({ reconcileDueAt: followed.again, updatedAt: input.now })
        .where(own);
      return { applied: true, status: row.status, texts: followed.texts };
    }
    const [otherLive] = await tx
      .select({ id: passes.id })
      .from(passes)
      .where(
        and(
          eq(passes.customerId, input.customerId),
          eq(passes.status, "live"),
          ne(passes.id, input.passId),
        ),
      )
      .limit(1);
    if (otherLive) {
      // A second checkout paid while a pass is live. One open checkout at a time should make
      // this impossible; if it happens, the payment is left for the pass's refunds to settle,
      // and is not asked about again.
      console.warn(
        `pass: a pass was paid while another is live, so it was left as it is (pass ${input.passId})`,
      );
      await tx.update(passes).set(settled).where(own);
      return { applied: true, status: row.status };
    }
    const code = present.promotionCode ? cleanLabel(present.promotionCode, PROMOTION_CODE_MAX) : "";
    if (present.amountPaidCents > 0 && !present.providerPaymentId) {
      // A payment that took money names its payment: a pass never goes live without it.
      console.error(
        `pass: a paid answer named no payment, so the pass was not made live (pass ${input.passId})`,
      );
      return { applied: false };
    }
    if (present.amountPaidCents > 0 && !input.refunds) {
      // A payment's refunds say whether its money has gone back: unreadable, nothing is applied
      // and the ask stays owed.
      return { applied: false };
    }
    // Money back is counted by succeeded refunds alone (Sol's finding 5).
    const refundedInFull =
      present.amountPaidCents > 0 && succeededCents(input.refunds ?? []) >= present.capturedCents;
    if (refundedInFull || present.disputed) {
      // The first paid answer already shows the money back or disputed: the pass never goes live
      // and no live text is sent; it ends at once with that reason and its one notice (Sol's
      // finding 8).
      await tx
        .update(passes)
        .set({
          ...settled,
          status: "ended",
          endReason: refundedInFull ? "refunded" : "disputed",
          endedAt: sql`now()`,
          boughtAt: sql`now()`,
          providerPaymentId: present.providerPaymentId,
          amountPaidCents: present.amountPaidCents,
          refundedCents: present.refundedCents,
          promotionCode: code === "" ? null : code,
          ...(refundedInFull
            ? { refundCase: "at_provider", refundDecidedAt: sql`now()`, refundMadeAt: sql`now()` }
            : { disputedAt: sql`now()` }),
        })
        .where(own);
      if (!refundedInFull) {
        // The dispute is first recorded here, on a pass that never went live.
        await tellOwner(tx, { fault: "payment_disputed", about: input.passId });
      }
      const text = await recordPassNotice(tx, outbox, {
        customerId: input.customerId,
        passId: input.passId,
        kind: refundedInFull ? "refunded_elsewhere" : "disputed",
        body: refundedInFull ? PASS_REFUNDED_AT_PROVIDER_TEXT : PASS_DISPUTED_TEXT,
      });
      return { applied: true, status: "ended", texts: text ? [text] : [] };
    }
    const [made] = await tx
      .update(passes)
      .set({
        ...settled,
        status: "live",
        boughtAt: sql`now()`,
        startsAt: sql`now()`,
        endsAt: sql`now() + make_interval(days => ${input.settings.PASS_DAYS}::int)`,
        providerPaymentId: present.providerPaymentId,
        amountPaidCents: present.amountPaidCents,
        promotionCode: code === "" ? null : code,
        // Asked once more a little later: a delivery about this payment that came before its id
        // was stored found no pass, and is read this way (Sol's finding 8).
        reconcileDueAt: new Date(input.now.getTime() + PAID_ASK_AGAIN_MINUTES * 60_000),
      })
      .where(own)
      .returning({ endsAt: passes.endsAt });
    if (!made?.endsAt) {
      return { applied: false };
    }
    // The pass's free quarter, from the moment it is live (docs/billing.md, "The free quarter with
    // a Buying Pass"), in the same transaction.
    await recordPassCredit(tx, { customerId: input.customerId, passId: input.passId });
    const [buyer] = await tx
      .select({ timezone: customers.timezone })
      .from(customers)
      .where(eq(customers.id, input.customerId))
      .limit(1);
    // Pacing holds it only as newsWaitsOnPacing says, the one place that decides it for dealers'
    // news and the pass's texts alike: held, it is kept for the catch-up and not recorded, as the
    // timers' texts are for a buyer who said STOP (docs/pass.md, rule 14).
    if (
      await newsWaitsOnPacing(
        tx,
        {
          customerId: input.customerId,
          timezone: buyer?.timezone ?? DEFAULT_TIMEZONE,
          now: input.now,
        },
        input.pacing ?? DEFAULT_PACING,
      )
    ) {
      await keepPassNotice(tx, {
        customerId: input.customerId,
        passId: input.passId,
        kind: "pass_live",
      });
      return { applied: true, status: "live", madeLive: true };
    }
    // A payment's confirmation, which answers what the buyer just did: not tagged unasked, so the
    // day's cap and the ladder do not count it. Kept for a buyer who said STOP (holdPassNotice), and
    // sent at once at any hour when a delivery or the buyer's own ask applied the payment; when
    // housekeeping's reconcile found it, it waits for the end of the buyer's quiet hours, as the
    // notices about money do (docs/pass.md, rule 14).
    const action = await recordPassNotice(tx, outbox, {
      customerId: input.customerId,
      passId: input.passId,
      kind: "pass_live",
      body: passLiveText(made.endsAt, buyer?.timezone ?? "", input.settings),
      appliedBy: input.appliedBy ?? "reconcile",
    });
    return { applied: true, status: "live", text: action, madeLive: true };
  });
}

/** Whether any stored pass, of any status, names this checkout. */
export async function sessionStored(db: Db, provider: string, sessionId: string): Promise<boolean> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({ id: passes.id })
      .from(passes)
      .where(and(eq(passes.provider, provider), eq(passes.providerSessionId, sessionId)))
      .limit(1),
  );
  return row !== undefined;
}

/** Why a new pass checkout could not be stored. */
export type OfferRefused = "has_live_pass" | "has_open_checkout" | "reach_below_minimum";

/**
 * Stores a new pass checkout and the text that offers it, in one owner-role transaction under
 * the buyer's lock (docs/pass.md, rule 2): the pass as "offered", owed an ask by `askBy`, so a
 * lost delivery cannot leave a paid pass unlive, and the text with the sealed link. Both are
 * written or neither, so a second try of the same event finds the text by its key, and the link
 * is never sealed into a text before a stored row names its checkout. Refused, writing nothing,
 * when the buyer already has a live pass or another open checkout.
 *
 * A run that stalled and was replaced can reach here after its replacement: both made the
 * checkout with the same key, so the provider gave both the same session. When an offered pass
 * already names this very session, that is this offer, stored by the other run: its text is
 * handed back and nothing is refused, so the caller expires nothing. `stored` on a refusal says
 * whether a stored pass names the session, so the caller expires only a checkout none names.
 *
 * With `claim`, the event's claim is renewed right after the buyer's lock, before anything is
 * read, so a run that was replaced writes nothing.
 * `body` may be worked out inside the transaction, under the buyer's lock (the reach counted
 * again, src/billing/pass-decide.ts): undefined refuses with "reach_below_minimum". `alongside`
 * writes what goes with the offer (the buyer's ask) in the same transaction.
 */
export async function storeOffer(
  db: Db,
  outbox: Outbox,
  input: {
    customerId: string;
    provider: string;
    sessionId: string;
    sealedLink: string;
    textKey: string;
    runId: string;
    conversationId: string;
    body: string | ((tx: Tx) => Promise<string | undefined>);
    askBy: Date;
    now: Date;
    claim?: Claim | undefined;
    alongside?: ((tx: Tx) => Promise<void>) | undefined;
  },
): Promise<{ action: ActionRow } | { refused: OfferRefused; stored: boolean }> {
  return systemRun(db, async (tx) => {
    // The buyer's lock before the event's row, the one order with the deletion's door.
    await lockCustomer(tx, input.customerId);
    if (input.claim) {
      await renewClaimForBuyer(tx, input.customerId, input.claim);
    }
    const [named] = await tx
      .select({ status: passes.status })
      .from(passes)
      .where(
        and(eq(passes.provider, input.provider), eq(passes.providerSessionId, input.sessionId)),
      )
      .limit(1);
    if (named?.status === "offered") {
      const earlier = await outbox.findByKey(tx, input.textKey);
      if (earlier) {
        return { action: earlier };
      }
    }
    const stored = named !== undefined;
    const open = await tx
      .select({ status: passes.status })
      .from(passes)
      .where(
        and(eq(passes.customerId, input.customerId), inArray(passes.status, ["offered", "live"])),
      );
    if (open.some((row) => row.status === "live")) {
      return { refused: "has_live_pass" as const, stored };
    }
    if (open.length > 0 || stored) {
      return { refused: "has_open_checkout" as const, stored };
    }
    const body = typeof input.body === "string" ? input.body : await input.body(tx);
    if (body === undefined) {
      return { refused: "reach_below_minimum" as const, stored };
    }
    await tx.insert(passes).values({
      customerId: input.customerId,
      provider: input.provider,
      providerSessionId: input.sessionId,
      offeredAt: input.now,
      reconcileDueAt: input.askBy,
      updatedAt: input.now,
    });
    const { action } = await outbox.record(tx, {
      customerId: input.customerId,
      runId: input.runId,
      kind: "message.send",
      idempotencyKey: input.textKey,
      payload: {
        conversationId: input.conversationId,
        body,
        sealed: { [PASS_LINK]: input.sealedLink },
        passDecision: "offer",
      },
      status: "approved",
      grant: allowMessageToCustomer("the fixed text that offers a Buying Pass"),
    });
    await input.alongside?.(tx);
    return { action };
  });
}
