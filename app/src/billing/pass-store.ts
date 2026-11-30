// The owner role's reads and writes of the Buying Pass (docs/pass.md). The run role may read
// what a pass is and write nothing of it (drizzle/0009_pass_rights.sql), so every write of a
// pass, and every read of the provider's ids for one, happens here and nowhere else. Every query
// names the customer itself: row security does not apply to the owner.
//
// A pass changes only from what the payment provider says when asked, by the rule a plan follows
// (docs/billing.md, rule 12): each ask takes the next `lookup_seq` under the buyer's lock, and
// an answer is applied only while that number is still the latest.

import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, sql } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { DEALER_EMAIL_HELD } from "../actions/outbox.js";
import { allowMessageToCustomer, allowPassRefund } from "../agent/policy.js";
import { cleanLabel } from "../core/clean.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { ensureCustomerConversation, lockCustomer } from "../db/queries.js";
import {
  dealerThreads,
  type PassEndReason,
  type PassRefundCase,
  type PassStatus,
  passes,
} from "../db/schema/pass.js";
import { actions, billingAccounts, customers, messages } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import type { PassChanged } from "../events/types.js";
import type { BuyerPass } from "./entitlements.js";
import {
  cancelledWithRefundText,
  type EndAsk,
  endQuestionText,
  outreachFailureText,
  PASS_CANCELLED_TEXT,
  PASS_DISPUTED_TEXT,
  PASS_ENDED_ON_WORD_TEXT,
  PASS_ENDED_SINCE_CONTACTED_TEXT,
  PASS_LINK,
  PASS_REFUNDED_AT_PROVIDER_TEXT,
  PASS_STAYS_OPEN_TEXT,
  type PassRefundSettings,
  passLiveText,
} from "./pass-wording.js";
import type { PassPresent } from "./payments.js";

/** The longest promotion code kept, after cleanLabel. The CHECK on the column says the same. */
const PROMOTION_CODE_MAX = 60;

/**
 * The buyer's Buying Pass as `entitlementsFor` takes it (src/billing/entitlements.ts), with the
 * database's own clock read in the same query, and so the same transaction, as the pass's row:
 * a live pass carries its end and that moment, and gives outreach only while the moment is
 * before the end. "ended" when the buyer has only ended passes, "none" otherwise; a checkout
 * not yet paid is no pass.
 *
 * It reads only the columns the run role is granted, so it works inside a run's own scope as
 * well as for the owner. This is the one place that says whether a buyer has a pass: everything
 * later in this stream that may contact a dealer asks it.
 */
export async function readBuyerPass(tx: Tx, customerId: string): Promise<BuyerPass> {
  const rows = await tx
    .select({
      status: passes.status,
      endsAt: passes.endsAt,
      // now() is the transaction's start on the database's clock: never the app's clock, an
      // event's time or a model's (the comment on BuyerPass says why).
      asOf: sql<Date>`now()`.mapWith(passes.endsAt),
    })
    .from(passes)
    .where(and(eq(passes.customerId, customerId), inArray(passes.status, ["live", "ended"])));
  const live = rows.find((row) => row.status === "live");
  if (live?.endsAt) {
    return { kind: "live", endsAt: live.endsAt, asOf: live.asOf };
  }
  return rows.length > 0 ? { kind: "ended" } : { kind: "none" };
}

/** readBuyerPass as the owner, for code that holds no scope of the buyer's. */
export function buyerPassOf(db: Db, customerId: string): Promise<BuyerPass> {
  return systemRun(db, (tx) => readBuyerPass(tx, customerId));
}

/** The most buyers whose pass has run out that one housekeeping pass ends. */
export const PASS_ENDS_PER_PASS = 100;

/** The reasons code itself ends a live pass for. A checkout that expired was never live. */
export type LiveEndReason = Exclude<PassEndReason, "checkout_expired">;

/**
 * The one place where a later piece records each dealer's closing note when a pass ends, in the
 * same transaction as the end (docs/pass.md, "When a pass ends"). Cameron decided on 2026-11-29
 * that each dealer still in conversation gets one short note that the buyer is no longer
 * looking; its words and its sending belong with the dealer wording of a later piece, and the
 * outbox will need a narrow exception for that one kind of email then, since it sends no email
 * once outreach is not allowed. Until then no email goes to a dealer when a pass ends.
 */
export async function recordClosingNotes(
  _tx: Tx,
  _input: { customerId: string; passId: string; threadIds: readonly string[] },
): Promise<void> {
  // Not built: no closing note is recorded, and nothing is sent to a dealer.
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
 * threads close, and the place for the dealers' closing notes is passed. Every way a pass stops
 * being live comes through here (docs/pass.md, "When a pass ends"). False when the pass was not
 * live: nothing is changed then.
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
        lte(passes.endsAt, sql`now()`),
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

/** How long after a refund attempt ended, unconfirmed, a new one may be recorded. */
const REFUND_AGAIN_MS = 24 * 60 * 60_000;
/** When a pass whose refund is on its way is asked about again. */
const REFUND_ASK_MINUTES = 15;

/** The key of the refund action of one attempt for a pass: attempt 1, 2 and so on. */
export function passRefundKey(passId: string, attempt: number): string {
  return idempotencyKey("pass-refund", passId, attempt);
}

/** The cases code refunds a pass for itself (docs/pass.md, "Refunds"). */
export type OurRefundCase = "cancel_before_outreach" | "our_failure";

/** The buyer's refund actions for a pass, the latest first. */
async function refundActionsOf(tx: Tx, customerId: string, passId: string) {
  return tx
    .select({ status: actions.status, updatedAt: actions.updatedAt })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, customerId),
        eq(actions.kind, "refund.make"),
        sql`${actions.payload} ->> 'passId' = ${passId}`,
      ),
    )
    .orderBy(sql`${actions.createdAt} desc`);
}

/**
 * Records the next refund of a pass's payment, in the caller's owner-role transaction under the
 * buyer's lock, when policy grants one (allowPassRefund): the pass has ended with one of the two
 * cases code refunds recorded, no refund of it has been found made, none is on its way, and an
 * attempt of PASS_REFUND_ATTEMPTS is left. The action names the pass and the case only, its key is
 * the attempt's, and the pass is owed an ask in fifteen minutes, so the provider's word settles
 * the refund whatever becomes of the send. A pass that took no money (a code made it free) has
 * nothing to refund: the refund is marked made and no action is recorded. Returns the action to
 * send, or undefined.
 */
export async function recordPassRefund(
  tx: Tx,
  outbox: Outbox,
  input: {
    passId: string;
    customerId: string;
    refundCase: OurRefundCase;
    /**
     * How many attempts the caller found recorded: 0 for the first. Nothing is recorded when the
     * pass has another count, so a second caller with the same view records nothing twice.
     */
    attemptsBefore: number;
    settings: Pick<PassRefundSettings, "PASS_REFUND_ATTEMPTS">;
    now: Date;
  },
): Promise<ActionRow | undefined> {
  const [pass] = await tx
    .select({
      status: passes.status,
      refundCase: passes.refundCase,
      refundMadeAt: passes.refundMadeAt,
      refundAttempts: passes.refundAttempts,
      amountPaidCents: passes.amountPaidCents,
      providerPaymentId: passes.providerPaymentId,
    })
    .from(passes)
    .where(and(eq(passes.id, input.passId), eq(passes.customerId, input.customerId)))
    .limit(1);
  if (
    !pass ||
    pass.refundCase !== input.refundCase ||
    pass.refundAttempts !== input.attemptsBefore
  ) {
    return undefined;
  }
  if ((pass.amountPaidCents ?? 0) === 0 && pass.status === "ended" && !pass.refundMadeAt) {
    // Nothing was charged, so nothing is owed back, and no call is made.
    await tx
      .update(passes)
      .set({ refundMadeAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(passes.id, input.passId));
    return undefined;
  }
  if (!pass.providerPaymentId) {
    console.error(
      `pass: a refund was decided for a pass with no payment on record, so it needs a refund by hand (pass ${input.passId})`,
    );
    return undefined;
  }
  const earlier = await refundActionsOf(tx, input.customerId, input.passId);
  const grant = allowPassRefund({
    refundCase: input.refundCase,
    passEnded: pass.status === "ended",
    refundMade: pass.refundMadeAt !== null,
    refundInFlight: earlier.some((row) => row.status === "approved" || row.status === "sending"),
    attemptsLeft: pass.refundAttempts < input.settings.PASS_REFUND_ATTEMPTS,
  });
  if (!grant) {
    return undefined;
  }
  const attempt = pass.refundAttempts + 1;
  await tx
    .update(passes)
    .set({
      refundAttempts: attempt,
      reconcileDueAt: new Date(input.now.getTime() + REFUND_ASK_MINUTES * 60_000),
      updatedAt: sql`now()`,
    })
    .where(eq(passes.id, input.passId));
  const { action } = await outbox.record(tx, {
    customerId: input.customerId,
    kind: "refund.make",
    idempotencyKey: passRefundKey(input.passId, attempt),
    payload: { passId: input.passId, case: input.refundCase },
    status: "approved",
    grant,
  });
  return action;
}

/** What the refunder may refund for a pass: its one payment, while a refund of ours is owed. */
export async function refundTarget(
  db: Db,
  input: { customerId: string; passId: string },
): Promise<{ provider: string; providerPaymentId: string } | undefined> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({
        provider: passes.provider,
        providerPaymentId: passes.providerPaymentId,
        status: passes.status,
        refundCase: passes.refundCase,
        refundMadeAt: passes.refundMadeAt,
      })
      .from(passes)
      .where(and(eq(passes.id, input.passId), eq(passes.customerId, input.customerId)))
      .limit(1),
  );
  if (
    !row?.providerPaymentId ||
    row.status !== "ended" ||
    (row.refundCase !== "cancel_before_outreach" && row.refundCase !== "our_failure") ||
    row.refundMadeAt
  ) {
    return undefined;
  }
  return { provider: row.provider, providerPaymentId: row.providerPaymentId };
}

/**
 * What the provider's paid answer about a pass that is live or has ended settles, in the
 * owner-role transaction of applyPassAnswer: what it says has been refunded is recorded, and a
 * refund of ours that is owed is recorded as made once the provider says the payment is refunded
 * in full. While it says the payment is still whole, a new attempt is recorded when the last one
 * ended unconfirmed or refused at least a day ago and an attempt is left; after the last attempt
 * one fixed line is logged and nothing more is tried. Returns when to ask again, and the refund
 * to send when one was recorded.
 */
async function settlePaidPass(
  tx: Tx,
  outbox: Outbox,
  input: {
    passId: string;
    customerId: string;
    conversationId: string;
    present: Extract<PassPresent, { kind: "paid" }>;
    settings: Pick<PassRefundSettings, "PASS_REFUND_ATTEMPTS">;
    now: Date;
  },
): Promise<{ again: Date | null; refund?: ActionRow | undefined; text?: ActionRow | undefined }> {
  const { present } = input;
  const [pass] = await tx
    .select({
      status: passes.status,
      refundCase: passes.refundCase,
      refundMadeAt: passes.refundMadeAt,
      refundAttempts: passes.refundAttempts,
      disputedAt: passes.disputedAt,
    })
    .from(passes)
    .where(eq(passes.id, input.passId))
    .limit(1);
  if (!pass) {
    return { again: null };
  }
  await tx
    .update(passes)
    .set({ refundedCents: present.refundedCents })
    .where(eq(passes.id, input.passId));
  const refundedInFull =
    present.amountPaidCents > 0 && present.refundedCents >= present.amountPaidCents;
  if (present.disputed && !pass.disputedAt) {
    await tx.update(passes).set({ disputedAt: sql`now()` }).where(eq(passes.id, input.passId));
  }
  const ours =
    pass.refundCase === "cancel_before_outreach" || pass.refundCase === "our_failure"
      ? pass.refundCase
      : undefined;
  if (!ours) {
    // No refund of ours was decided: what the provider says was done there is followed.
    return {
      again: null,
      text: await followProvider(tx, outbox, { ...input, pass, refundedInFull }),
    };
  }
  if (pass.refundMadeAt) {
    return { again: null };
  }
  if (refundedInFull) {
    await tx.update(passes).set({ refundMadeAt: sql`now()` }).where(eq(passes.id, input.passId));
    return { again: null };
  }
  const [latest] = await refundActionsOf(tx, input.customerId, input.passId);
  const later = (from: Date) => new Date(from.getTime() + REFUND_AGAIN_MS);
  const soon = (from: Date) => new Date(from.getTime() + REFUND_ASK_MINUTES * 60_000);
  if (!latest) {
    // Decided and never recorded (a crash between the two): the first attempt now.
    const refund = await recordPassRefund(tx, outbox, {
      ...input,
      refundCase: ours,
      attemptsBefore: pass.refundAttempts,
    });
    return { again: refund ? soon(input.now) : later(input.now), refund };
  }
  if (latest.status === "approved" || latest.status === "sending") {
    return { again: soon(input.now) };
  }
  if (input.now.getTime() < later(latest.updatedAt).getTime()) {
    // A day apart: a refund the provider took may take a while to show on the payment.
    return { again: later(latest.updatedAt) };
  }
  if (pass.refundAttempts >= input.settings.PASS_REFUND_ATTEMPTS) {
    console.error(
      `pass: the provider still says a pass's payment is whole after every refund attempt, so it needs a refund by hand (pass ${input.passId})`,
    );
    return { again: null };
  }
  const refund = await recordPassRefund(tx, outbox, {
    ...input,
    refundCase: ours,
    attemptsBefore: pass.refundAttempts,
  });
  return { again: refund ? soon(input.now) : later(input.now), refund };
}

/**
 * Whether dealer outreach has begun for the buyer since `since` (docs/pass.md, "Outreach
 * begun"): any email to a dealer of the buyer's recorded since then that is sent, being sent, or
 * unknown, since an unknown one may have reached a dealer. One approved and not yet claimed does
 * not count: ending the pass in the same transaction under the buyer's lock is what stops it, as
 * the outbox's claim asks whether outreach is allowed under that same lock (holdDealerEmail).
 * Read in the caller's transaction, which holds the buyer's lock.
 */
export async function outreachBegun(tx: Tx, customerId: string, since: Date): Promise<boolean> {
  const [row] = await tx
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, customerId),
        eq(actions.kind, "email.send"),
        inArray(actions.status, ["sending", "sent", "unknown"]),
        sql`${actions.createdAt} >= ${since.toISOString()}::timestamptz`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Why an email to a dealer that failed is not a failure of ours (docs/pass.md, "When a failure
 * of ours prevents outreach"): it was held because the pass itself no longer allowed outreach,
 * or because its thread had been closed, which only an end of the pass does. Every other failed
 * email is: the provider refused it, the channel was off, or it waited past the outbox's six
 * hours unsent.
 */
const NOT_OUR_FAILURE: readonly string[] = [DEALER_EMAIL_HELD.outreach, DEALER_EMAIL_HELD.closed];

/**
 * One way a failure of ours can keep a pass's outreach from starting: given the buyer and when
 * the pass started, the moment of the first such failure, or undefined. The pieces that choose
 * which dealers are written to and that take the buyer's approval of the first email add theirs
 * to OUTREACH_FAILURES; until then this is the only one, and since no code records an email to
 * a dealer yet, it cannot arise outside a test.
 */
type OutreachFailure = (
  tx: Tx,
  input: { customerId: string; since: Date },
) => Promise<Date | undefined>;

/** The first email to a dealer of the buyer's since the pass started that failed for a reason of ours. */
const failedDealerEmail: OutreachFailure = async (tx, input) => {
  const [row] = await tx
    .select({ first: sql<Date | null>`min(${actions.updatedAt})`.mapWith(actions.updatedAt) })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, input.customerId),
        eq(actions.kind, "email.send"),
        eq(actions.status, "failed"),
        sql`${actions.createdAt} >= ${input.since.toISOString()}::timestamptz`,
        sql`coalesce(${actions.error}, '') not in (${sql.join(
          NOT_OUR_FAILURE.map((reason) => sql`${reason}`),
          sql`, `,
        )})`,
      ),
    );
  return row?.first ?? undefined;
};

const OUTREACH_FAILURES: readonly OutreachFailure[] = [failedDealerEmail];

/**
 * Whether a failure of ours has kept the buyer's live pass from reaching any dealer for at least
 * `days` (case (b) of the two refunds, docs/pass.md): no dealer email since the pass started has
 * gone out, is going out or ended unknown, and the first failure of ours was at least `days`
 * before `now`. A buyer who approved nothing has no failure, and never meets it.
 */
export async function outreachFailedByUs(
  tx: Tx,
  input: { customerId: string; since: Date; now: Date; days: number },
): Promise<boolean> {
  if (await outreachBegun(tx, input.customerId, input.since)) {
    return false;
  }
  for (const failure of OUTREACH_FAILURES) {
    const first = await failure(tx, input);
    if (first && input.now.getTime() - first.getTime() >= input.days * 86_400_000) {
      return true;
    }
  }
  return false;
}

/** The key of the one apology a pass cancelled for a failure of ours may send. */
export function passFailureTextKey(passId: string): string {
  return idempotencyKey("pass-outreach-failure", passId);
}

/** The most live passes with a failed dealer email that one housekeeping pass looks at. */
const FAILURE_PASSES_PER_PASS = 100;

/** The live passes whose buyer has a failed email to a dealer: the ones case (b) may apply to. */
export async function passesWithFailedEmails(
  db: Db,
): Promise<{ passId: string; customerId: string }[]> {
  return systemRun(db, (tx) =>
    tx
      .selectDistinct({ passId: passes.id, customerId: passes.customerId })
      .from(passes)
      .innerJoin(
        actions,
        and(
          eq(actions.customerId, passes.customerId),
          eq(actions.kind, "email.send"),
          eq(actions.status, "failed"),
        ),
      )
      .where(eq(passes.status, "live"))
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
  input: {
    passId: string;
    customerId: string;
    days: number;
    settings: Pick<PassRefundSettings, "PASS_REFUND_ATTEMPTS">;
    awake: (timezone: string) => boolean;
    now: Date;
  },
): Promise<ActionRow[]> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [pass] = await tx
      .select({
        startsAt: passes.startsAt,
        amountPaidCents: passes.amountPaidCents,
        timezone: customers.timezone,
      })
      .from(passes)
      .innerJoin(customers, eq(customers.id, passes.customerId))
      .where(
        and(
          eq(passes.id, input.passId),
          eq(passes.customerId, input.customerId),
          eq(passes.status, "live"),
        ),
      )
      .limit(1);
    if (!pass?.startsAt || !input.awake(pass.timezone)) {
      return [];
    }
    const failed = await outreachFailedByUs(tx, {
      customerId: input.customerId,
      since: pass.startsAt,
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
    const refund = await recordPassRefund(tx, outbox, {
      passId: input.passId,
      customerId: input.customerId,
      refundCase: "our_failure",
      attemptsBefore: 0,
      settings: input.settings,
      now: input.now,
    });
    const { action: text } = await outbox.record(tx, {
      customerId: input.customerId,
      kind: "message.send",
      idempotencyKey: passFailureTextKey(input.passId),
      payload: {
        conversationId: await ensureCustomerConversation(tx, input.customerId),
        body: outreachFailureText(pass.amountPaidCents ?? 0),
        // About the buyer's money: told whatever the opt-out, at an hour checked above.
        notice: true,
      },
      status: "approved",
      grant: allowMessageToCustomer("the fixed apology for a Buying Pass refunded for our failure"),
    });
    return refund ? [refund, text] : [text];
  });
}

/**
 * Which of the refund rule's two cases the buyer is in now, for explain_pass_refund: undefined
 * without a live pass; otherwise whether outreach has begun and what was paid, read as the owner,
 * since the run role may not read the amount.
 */
export async function refundCaseNow(
  db: Db,
  customerId: string,
): Promise<{ outreachBegun: boolean; paidCents: number } | undefined> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, customerId);
    await endExpiredIn(tx, customerId);
    const [pass] = await tx
      .select({ startsAt: passes.startsAt, amountPaidCents: passes.amountPaidCents })
      .from(passes)
      .where(and(eq(passes.customerId, customerId), eq(passes.status, "live")))
      .limit(1);
    if (!pass?.startsAt) {
      return undefined;
    }
    return {
      outreachBegun: await outreachBegun(tx, customerId, pass.startsAt),
      paidCents: pass.amountPaidCents ?? 0,
    };
  });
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
      return { action: earlier };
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
    const begun = await outreachBegun(tx, input.customerId, pass.startsAt);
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
        updatedAt: sql`now()`,
      })
      .where(eq(passes.id, pass.id));
    return { action };
  });
}

/**
 * The buyer's whole-message YES or NO to the question end_buying_pass sent, as the pass's gate
 * hands it over (src/billing/pass-end-gate.ts), decided in one owner-role transaction under the
 * buyer's lock. Undefined, changing nothing, unless the buyer has a live pass with a request
 * waiting, the message came within END_QUESTION_HOURS of the request, the question was sent, and
 * it is the latest text of ours in the thread before this message. Then:
 * - NO clears the request and answers PASS_STAYS_OPEN_TEXT.
 * - YES ends the pass, deciding the outcome now from the rows as they are: a cancel with no
 *   outreach begun ends it refunded and records the refund; a cancel after outreach began ends
 *   it cancelled, with no refund; bought a car ends it purchased, with no refund.
 * The answer is keyed from the event, so a retry of the event finds it and changes nothing more;
 * the texts to send are returned, the refund before the answer.
 */
export async function answerEndQuestion(
  db: Db,
  outbox: Outbox,
  input: {
    customerId: string;
    eventId: string;
    message: { id: string; conversationId: string; createdAt: Date };
    yes: boolean;
    settings: Pick<PassRefundSettings, "PASS_REFUND_ATTEMPTS">;
    now: Date;
  },
): Promise<ActionRow[] | undefined> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
    const key = passEndAnswerKey(input.eventId);
    const answered = await outbox.findByKey(tx, key);
    if (answered) {
      return [answered];
    }
    const [pass] = await tx
      .select({
        id: passes.id,
        startsAt: passes.startsAt,
        amountPaidCents: passes.amountPaidCents,
        reason: passes.endAskedReason,
        askedAt: passes.endAskedAt,
        questionKey: passes.endQuestionKey,
      })
      .from(passes)
      .where(and(eq(passes.customerId, input.customerId), eq(passes.status, "live")))
      .limit(1);
    if (!pass?.reason || !pass.askedAt || !pass.questionKey || !pass.startsAt) {
      return undefined;
    }
    const age = input.message.createdAt.getTime() - pass.askedAt.getTime();
    if (age < 0 || age >= END_QUESTION_HOURS * 3_600_000) {
      return undefined;
    }
    const question = await outbox.findByKey(tx, pass.questionKey);
    if (question?.status !== "sent" || !question.providerRef) {
      return undefined;
    }
    if (!(await isLatestOurs(tx, input.message, question.providerRef))) {
      return undefined;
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
    if (!input.yes) {
      await tx
        .update(passes)
        .set({
          endAskedReason: null,
          endAskedAt: null,
          endQuestionKey: null,
          updatedAt: sql`now()`,
        })
        .where(eq(passes.id, pass.id));
      return [await record(PASS_STAYS_OPEN_TEXT)];
    }
    const paid = pass.amountPaidCents ?? 0;
    if (pass.reason === "bought_a_car") {
      await endLivePass(tx, { passId: pass.id, customerId: input.customerId, reason: "purchased" });
      return [await record(PASS_ENDED_ON_WORD_TEXT)];
    }
    if (await outreachBegun(tx, input.customerId, pass.startsAt)) {
      await endLivePass(tx, { passId: pass.id, customerId: input.customerId, reason: "cancelled" });
      // Whether the question offered a refund is read from the question itself, so the answer
      // says why there is none when a dealer was emailed after it was asked.
      const offered = paid > 0 && question.payload.body === endQuestionText("cancel", false, paid);
      return [await record(offered ? PASS_ENDED_SINCE_CONTACTED_TEXT : PASS_ENDED_ON_WORD_TEXT)];
    }
    await endLivePass(tx, {
      passId: pass.id,
      customerId: input.customerId,
      reason: "refunded",
      refundCase: "cancel_before_outreach",
    });
    const refund = await recordPassRefund(tx, outbox, {
      passId: pass.id,
      customerId: input.customerId,
      refundCase: "cancel_before_outreach",
      attemptsBefore: 0,
      settings: input.settings,
      now: input.now,
    });
    const text = await record(paid > 0 ? cancelledWithRefundText(paid) : PASS_CANCELLED_TEXT);
    return refund ? [refund, text] : [text];
  });
}

/**
 * Whether the latest text of ours in the thread before this message is the one the provider
 * took under this reference: a YES answers only the question it came straight after.
 */
async function isLatestOurs(
  tx: Tx,
  message: { id: string; conversationId: string },
  providerRef: string,
): Promise<boolean> {
  const [own] = await tx
    .select({ seq: messages.seq })
    .from(messages)
    .where(eq(messages.id, message.id))
    .limit(1);
  if (!own) {
    return false;
  }
  const [latest] = await tx
    .select({ externalId: messages.externalId })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, message.conversationId),
        eq(messages.direction, "out"),
        lt(messages.seq, own.seq),
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(1);
  return latest?.externalId?.endsWith(`:${providerRef}`) === true;
}

/** The key of the one text that tells the buyer their pass was refunded at the provider. */
export function passRefundedAtProviderKey(passId: string): string {
  return idempotencyKey("pass-refunded-at-provider", passId);
}

/** The key of the one text that tells the buyer their pass was closed for a dispute. */
export function passDisputedKey(passId: string): string {
  return idempotencyKey("pass-disputed", passId);
}

/**
 * What a pass with no refund of ours does on the provider's word (docs/pass.md, "A refund or a
 * dispute made in Stripe"), in applyPassAnswer's transaction:
 * - refunded in full: the pass ends refunded, with the case at_provider and the refund recorded
 *   as made there, its threads closed, and one text, keyed from the pass. A pass that had already
 *   ended for another reason keeps that reason, records the refund, and gets the same one text,
 *   since no text of ours about a refund was sent for it.
 * - disputed: a live pass ends disputed, its threads closed, and one text, keyed from the pass.
 *   An ended pass records the dispute and nothing more. A dispute later closed in our favour
 *   does not bring the pass back.
 * - refunded in part: what was refunded is recorded, and nothing else (Cameron's goodwill short
 *   of a full refund does not end a pass).
 * Returns the text to send, if one was recorded.
 */
async function followProvider(
  tx: Tx,
  outbox: Outbox,
  input: {
    passId: string;
    customerId: string;
    conversationId: string;
    present: Extract<PassPresent, { kind: "paid" }>;
    pass: { status: PassStatus; refundCase: PassRefundCase | null };
    refundedInFull: boolean;
  },
): Promise<ActionRow | undefined> {
  const text = async (key: string, body: string) =>
    (
      await outbox.record(tx, {
        customerId: input.customerId,
        kind: "message.send",
        idempotencyKey: key,
        payload: { conversationId: input.conversationId, body, notice: true },
        status: "approved",
        grant: allowMessageToCustomer("the fixed text about a Buying Pass the provider changed"),
      })
    ).action;
  if (input.refundedInFull) {
    if (input.pass.refundCase === "at_provider") {
      return undefined;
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
      return undefined;
    }
    await tx.update(passes).set({ refundMadeAt: sql`now()` }).where(eq(passes.id, input.passId));
    return text(passRefundedAtProviderKey(input.passId), PASS_REFUNDED_AT_PROVIDER_TEXT);
  }
  if (input.present.disputed && input.pass.status === "live") {
    await endLivePass(tx, {
      passId: input.passId,
      customerId: input.customerId,
      reason: "disputed",
    });
    return text(passDisputedKey(input.passId), PASS_DISPUTED_TEXT);
  }
  return undefined;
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
 * end within `noticeDays` and more than `lastHours` from now, of buyers whose unasked texts are
 * on. The timer pass writes the timers (src/timers/sweep.ts); this only finds them.
 */
export async function passNoticesOwed(
  tx: Tx,
  input: { noticeDays: number; lastHours: number; limit: number },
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
        isNull(customers.unaskedOffAt),
        lte(passes.endsAt, sql`now() + make_interval(days => ${input.noticeDays}::int)`),
        gt(passes.endsAt, sql`now() + make_interval(hours => ${input.lastHours}::int)`),
      ),
    )
    .orderBy(asc(passes.endsAt))
    .limit(input.limit);
  return rows.flatMap((row) => (row.at ? [{ ...row, at: row.at }] : []));
}

/**
 * The passes that ended at their time within the last `withinDays`, by the database's clock, of
 * buyers whose unasked texts are on: the text that says so is owed for each. Only a pass that
 * expired: every other end is told by the answer or the text of what ended it.
 */
export async function passEndTextsOwed(
  tx: Tx,
  input: { withinDays: number; limit: number },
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
        isNull(customers.unaskedOffAt),
        gt(passes.endedAt, sql`now() - make_interval(days => ${input.withinDays}::int)`),
      ),
    )
    .orderBy(asc(passes.endedAt))
    .limit(input.limit);
  return rows.flatMap((row) => (row.at ? [{ ...row, at: row.at }] : []));
}

/** What the owner keeps of one pass that an ask needs. */
export interface StoredPass {
  id: string;
  customerId: string;
  status: PassStatus;
  provider: string;
  providerSessionId: string;
}

const STORED = {
  id: passes.id,
  customerId: passes.customerId,
  status: passes.status,
  provider: passes.provider,
  providerSessionId: passes.providerSessionId,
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
      )
      .limit(1);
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
  /** A refund of the pass that this answer recorded, to send now. */
  refund?: ActionRow | undefined;
}

/** The key of the text that tells the buyer a pass is live: from the pass, so it is written once. */
export function passLiveKey(passId: string): string {
  return idempotencyKey("pass-live", passId);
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
    lookupSeq: number;
    conversationId: string;
    settings: PassRefundSettings;
    /** When to ask again after an answer that the checkout is still open or processing. */
    again: Date;
    now: Date;
  },
): Promise<PassApplied> {
  const { present } = input;
  return systemRun(db, async (tx): Promise<PassApplied> => {
    await lockCustomer(tx, input.customerId);
    const [row] = await tx
      .select({ status: passes.status, lookupSeq: passes.lookupSeq })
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
      // Live or ended: the payment is told again. What it says of refunds settles a refund of
      // ours that is owed, and a refund owed is asked about again until it is.
      const done = await settlePaidPass(tx, outbox, {
        passId: input.passId,
        customerId: input.customerId,
        conversationId: input.conversationId,
        present,
        settings: input.settings,
        now: input.now,
      });
      await tx.update(passes).set({ reconcileDueAt: done.again, updatedAt: input.now }).where(own);
      return { applied: true, status: row.status, refund: done.refund, text: done.text };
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
      })
      .where(own)
      .returning({ endsAt: passes.endsAt });
    if (!made?.endsAt) {
      return { applied: false };
    }
    const [buyer] = await tx
      .select({ timezone: customers.timezone })
      .from(customers)
      .where(eq(customers.id, input.customerId))
      .limit(1);
    const { action } = await outbox.record(tx, {
      customerId: input.customerId,
      kind: "message.send",
      idempotencyKey: passLiveKey(input.passId),
      payload: {
        conversationId: input.conversationId,
        body: passLiveText(made.endsAt, buyer?.timezone ?? "", input.settings),
        notice: true,
      },
      status: "approved",
      grant: allowMessageToCustomer("the fixed text that a Buying Pass is live"),
    });
    return { applied: true, status: "live", text: action };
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
export type OfferRefused = "has_live_pass" | "has_open_checkout";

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
    body: string;
    askBy: Date;
    now: Date;
  },
): Promise<{ action: ActionRow } | { refused: OfferRefused; stored: boolean }> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, input.customerId);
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
        body: input.body,
        sealed: { [PASS_LINK]: input.sealedLink },
      },
      status: "approved",
      grant: allowMessageToCustomer("the fixed text that offers a Buying Pass"),
    });
    return { action };
  });
}
