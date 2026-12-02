// A Buying Pass's one refund (docs/pass.md, rule 12, and "Every outcome of a refund"). Code
// refunds a pass in full in two cases, decided when the pass ends. From that moment the refund is
// a stored obligation on the pass, settled only by Stripe's own record of it. Four rules narrow
// what code does by itself, each removing a class of fault:
//
// - N1. Code refunds only a payment nobody else has refunded: immediately before a request the
//   payment's refunds must be none at all, of any status. Anything else is the owner's.
// - N2. The amount is always explicit and is the whole captured amount, stored with the
//   obligation when it is decided and checked against Stripe's capture before the request.
// - N3. Our refund is known by its id. After an outcome not known, a refund in the list is ours
//   only when its metadata names the pass, its amount is ours, and it was made at or after our
//   first request: exactly one such row. None, or more than one, settles nothing.
// - N4. At most one replay of the same keyed request, decided from a read begun after the wait,
//   and checked again at the door, immediately before it leaves (pass-store.ts, refundDoor).
//
// Every function here works in the caller's owner-role transaction, which holds the buyer's lock:
// src/billing/pass-store.ts opens them.

import { and, desc, eq, sql } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer, allowPassRefund } from "../agent/policy.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { ensureCustomerConversation } from "../db/queries.js";
import {
  type PassNoticeKind,
  passes,
  passNotices,
  type RefundReason,
  type RefundState,
} from "../db/schema/pass.js";
import { actions, customers } from "../db/schema.js";
import type { OwnerFault } from "../owner/faults.js";
import { tellOwner } from "../owner/tell.js";
import {
  PASS_DISPUTED_TEXT,
  PASS_REFUNDED_AT_PROVIDER_TEXT,
  refundGoneThroughText,
} from "./pass-wording.js";
import type { PassPresent, ProviderRefundRecord } from "./payments.js";

/** The cases code refunds a pass for itself (docs/pass.md, rule 12). */
export type OurRefundCase = "cancel_before_outreach" | "our_failure";

/** How long after a request whose outcome is not known the read that may allow the replay begins. */
export const REFUND_READ_AFTER_MINUTES = 10;
/** How long Stripe keeps an idempotency key at least: the replay must leave well inside it. */
export const REFUND_KEY_HOURS = 24;
/** When a pass whose refund is on its way is asked about again. */
export const REFUND_ASK_MINUTES = 15;
/** When a refund Stripe holds as pending is read again, beside the events that prompt a read. */
export const REFUND_PENDING_HOURS = 6;
/**
 * How far before our first request Stripe's `created` may read and still be ours: Stripe gives
 * whole seconds, and two machines' clocks differ by a little.
 */
export const REFUND_CREATED_SKEW_MS = 60_000;

/**
 * The idempotency key of a pass's one refund at the provider: made from the pass alone, so the
 * replay is the same request (Stripe, "Idempotent requests", read 2026-11-30), and a different
 * amount can never ride it.
 */
export function passRefundProviderKey(passId: string): string {
  return idempotencyKey("pass-refund", passId);
}

/** The key of the action of one send of a pass's refund: the first, and the one replay. */
export function passRefundKey(passId: string, send: number): string {
  return idempotencyKey("pass-refund-send", passId, send);
}

/**
 * What applied the payment that made a pass live: the provider's verified delivery, the buyer's own
 * ask for the pass (start_buying_pass settling an earlier checkout), or housekeeping's reconcile.
 */
export type PassAppliedBy = "delivery" | "ask" | "reconcile";

/** The key of a text about a pass the buyer did not ask for, one of each kind for a pass. */
export function passNoticeKey(passId: string, kind: PassNoticeKind): string {
  return idempotencyKey("pass-notice", passId, kind);
}

/**
 * Records a text about a pass the buyer did not ask for (docs/pass.md, rule 14), and its row in
 * pass_notices, which only the owner writes: the catch-up tells what was kept from that row, and
 * never from anything a run could write. The outbox holds the text through the buyer's quiet
 * hours and keeps it unsent for a buyer who said STOP. A text already standing under its key is
 * taken only when this pass's row names it: one a run wrote under the same key is never sent.
 */
export async function recordPassNotice(
  tx: Tx,
  outbox: Outbox,
  input: {
    customerId: string;
    passId: string;
    kind: PassNoticeKind;
    body: string;
    /**
     * For the live text: what applied the payment (MessagePayload.passNotice.appliedBy), which
     * decides whether it waits for the end of the buyer's quiet hours.
     */
    appliedBy?: PassAppliedBy | undefined;
  },
): Promise<ActionRow | undefined> {
  const { action, created } = await outbox.record(tx, {
    customerId: input.customerId,
    kind: "message.send",
    idempotencyKey: passNoticeKey(input.passId, input.kind),
    payload: {
      conversationId: await ensureCustomerConversation(tx, input.customerId),
      body: input.body,
      notice: true,
      passNotice: {
        passId: input.passId,
        kind: input.kind,
        ...(input.appliedBy ? { appliedBy: input.appliedBy } : {}),
      },
    },
    status: "approved",
    grant: allowMessageToCustomer("a fixed text about the buyer's Buying Pass"),
  });
  const [row] = await tx
    .select({ id: passNotices.id, actionId: passNotices.actionId })
    .from(passNotices)
    .where(and(eq(passNotices.passId, input.passId), eq(passNotices.kind, input.kind)))
    .limit(1);
  if (!created && row?.actionId !== action.id) {
    // The key was taken by a text this pass's row does not name: it is not ours, and is not sent.
    console.error(
      `pass: a text about a pass was found under its key and not recorded by the pass, so it was left alone (pass ${input.passId})`,
    );
    return undefined;
  }
  if (!row) {
    await tx.insert(passNotices).values({
      customerId: input.customerId,
      passId: input.passId,
      kind: input.kind,
      actionId: action.id,
    });
  } else if (!row.actionId) {
    await tx.update(passNotices).set({ actionId: action.id }).where(eq(passNotices.id, row.id));
  }
  return action;
}

/**
 * Keeps a text about a pass for the catch-up without recording it: for a buyer who said STOP
 * before it was written (the two texts about a pass's end). Once for each pass and kind.
 */
export async function keepPassNotice(
  tx: Tx,
  input: { customerId: string; passId: string; kind: PassNoticeKind },
): Promise<void> {
  await tx
    .insert(passNotices)
    .values({ customerId: input.customerId, passId: input.passId, kind: input.kind })
    .onConflictDoNothing({ target: [passNotices.passId, passNotices.kind] });
}

/** Whether the buyer has said STOP: a text about a pass to them is kept, not sent. */
export async function saidStop(tx: Tx, customerId: string): Promise<boolean> {
  const [buyer] = await tx
    .select({ off: customers.unaskedOffAt })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  return Boolean(buyer?.off);
}

/**
 * Opens the refund obligation of a pass that has just ended with a refund case of ours, in the
 * same transaction (N2): the amount is the whole of what the pass recorded as paid, fixed now and
 * never changed, and the pass is owed an ask at once, so nothing is sent before the payment's
 * present state and its refunds have been read. A pass that took no money owes nothing.
 */
export async function openRefund(
  tx: Tx,
  input: { passId: string; customerId: string; now: Date },
): Promise<void> {
  const [pass] = await tx
    .select({ paid: passes.amountPaidCents })
    .from(passes)
    .where(and(eq(passes.id, input.passId), eq(passes.customerId, input.customerId)))
    .limit(1);
  const paid = pass?.paid ?? 0;
  await tx
    .update(passes)
    .set(
      paid <= 0
        ? { refundState: "gone_through", refundMadeAt: sql`now()`, refundAmountCents: 0 }
        : { refundState: "owed", refundAmountCents: paid, reconcileDueAt: input.now },
    )
    .where(eq(passes.id, input.passId));
}

/** The pass's refund sends, the latest first. */
async function sendsOf(tx: Tx, customerId: string, passId: string) {
  return tx
    .select({ status: actions.status })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, customerId),
        eq(actions.kind, "refund.make"),
        eq(actions.refundPassId, passId),
      ),
    )
    .orderBy(desc(actions.createdAt));
}

/** Records the next send of a pass's one refund, when policy grants it. */
async function recordSend(
  tx: Tx,
  outbox: Outbox,
  input: { passId: string; customerId: string; refundCase: OurRefundCase; sends: number },
): Promise<ActionRow | undefined> {
  const grant = allowPassRefund({
    refundCase: input.refundCase,
    passEnded: true,
    refundOwed: true,
    refundInFlight: false,
  });
  if (!grant) {
    return undefined;
  }
  const { action } = await outbox.record(tx, {
    customerId: input.customerId,
    kind: "refund.make",
    idempotencyKey: passRefundKey(input.passId, input.sends + 1),
    payload: { passId: input.passId, case: input.refundCase },
    status: "approved",
    grant,
  });
  return action;
}

/**
 * The owner's fault (docs/owner.md) for a refund that has become the company's to act on, by its
 * reason. A reason with none here is in the owner's list and its log line alone: a refund stopped
 * by hand, which the owner did himself. found_other_refunds is raised here only as a read records
 * it (settleRefund); the same reason recorded by recordRefundRefused for a charge already refunded
 * raises refund_refused there instead, and settleRefund does not record it again while it stands,
 * so one fact is one fault.
 */
const FAULT_OF_REASON: Partial<Record<RefundReason, OwnerFault>> = {
  returned: "refund_returned_by_bank",
  balance_gave_up: "refund_returned_by_bank",
  balance_short: "provider_balance_short",
  unknown_after_a_day: "refund_unknown_after_a_day",
  // The one replay was not known either: the same question for Stripe's support as a day's end.
  unknown_after_replay: "refund_unknown_after_a_day",
  // What code cannot settle: the payment named or captured is not the one recorded, more than one
  // refund could be ours, ours needs an action at the provider, or refunds someone else made do
  // not cover the payment.
  mismatch: "refund_needs_owner",
  ambiguous_refunds: "refund_needs_owner",
  requires_action: "refund_needs_owner",
  found_other_refunds: "refund_needs_owner",
};

/**
 * Marks the refund's state, and logs one fixed line once when it becomes the company's to act on.
 * A detail is kept for the owner's list: Stripe's code for a refusal, or what a read showed. A
 * reason that is an owner's fault stores it in the same transaction, once for the pass.
 */
export async function markRefund(
  tx: Tx,
  passId: string,
  state: Exclude<RefundState, "owed">,
  reason: RefundReason | null,
  input: { logged: boolean; detail?: string | null | undefined },
): Promise<void> {
  await tx
    .update(passes)
    .set({
      refundState: state,
      refundReason: reason,
      refundDetail: input.detail ?? null,
      ...(state === "gone_through" ? { refundMadeAt: sql`now()` } : {}),
      updatedAt: sql`now()`,
    })
    .where(eq(passes.id, passId));
  const fault = state === "needs_owner" && reason ? FAULT_OF_REASON[reason] : undefined;
  if (fault) {
    await tellOwner(tx, { fault, about: passId });
  }
  if (state === "needs_owner" && !input.logged) {
    console.error(
      `pass: a refund needs the owner (${reason ?? "unknown"}), and is listed by npm run passes -- owed (pass ${passId})`,
    );
  }
}

/** What a pass's refund is, as the owner reads it. */
export interface RefundRow {
  passId: string;
  customerId: string;
  status: string;
  refundCase: string | null;
  refundState: string | null;
  refundReason: string | null;
  refundAmountCents: number | null;
  refundRequestedAt: Date | null;
  refundReplayedAt: Date | null;
  providerRefundId: string | null;
  amountPaidCents: number | null;
  providerPaymentId: string | null;
}

/**
 * Which of the payment's refunds is ours (N3). Known by its stored id once Stripe gave one;
 * before that, after an outcome not known, a row is ours only when its metadata names the pass,
 * its amount is ours, and it was made at or after our first request: exactly one such row.
 */
export function ourRefund(
  pass: Pick<RefundRow, "passId" | "providerRefundId" | "refundAmountCents" | "refundRequestedAt">,
  refunds: readonly ProviderRefundRecord[],
): { kind: "ours"; refund: ProviderRefundRecord } | { kind: "none" } | { kind: "ambiguous" } {
  if (pass.providerRefundId) {
    const known = refunds.find((refund) => refund.id === pass.providerRefundId);
    return known ? { kind: "ours", refund: known } : { kind: "none" };
  }
  const since = pass.refundRequestedAt;
  if (!since) {
    return { kind: "none" };
  }
  const candidates = refunds.filter(
    (refund) =>
      refund.passId === pass.passId &&
      refund.amountCents === pass.refundAmountCents &&
      refund.createdAt.getTime() >= since.getTime() - REFUND_CREATED_SKEW_MS,
  );
  if (candidates.length > 1) {
    return { kind: "ambiguous" };
  }
  const [only] = candidates;
  return only ? { kind: "ours", refund: only } : { kind: "none" };
}

/** What the owner's list says a read showed, in code's own words: counts and statuses only. */
export function refundsSeen(refunds: readonly ProviderRefundRecord[]): string {
  const counts = new Map<string, { count: number; cents: number }>();
  for (const refund of refunds) {
    const entry = counts.get(refund.status) ?? { count: 0, cents: 0 };
    entry.count += 1;
    entry.cents += refund.amountCents;
    counts.set(refund.status, entry);
  }
  return [...counts]
    .map(([status, entry]) => `${entry.count} ${status} for ${entry.cents} cents`)
    .join(", ");
}

/** The sum of the refunds Stripe says succeeded: the money that has gone back. */
export function succeededCents(refunds: readonly ProviderRefundRecord[]): number {
  return refunds
    .filter((refund) => refund.status === "succeeded")
    .reduce((sum, refund) => sum + refund.amountCents, 0);
}

/**
 * What Stripe's present word about a pass's payment and its refunds does to the pass's refund
 * of ours, in applyPassAnswer's transaction (docs/pass.md, rule 12, and "Every outcome of a
 * refund"). `readBegunAt` is the database's clock when this ask began, before the provider was
 * read. Returns when to ask again, the send to make, and the texts to send.
 */
export async function settleRefund(
  tx: Tx,
  outbox: Outbox,
  input: {
    pass: RefundRow;
    present: Extract<PassPresent, { kind: "paid" }>;
    refunds: readonly ProviderRefundRecord[];
    readBegunAt: Date;
    now: Date;
    marginMinutes: number;
  },
): Promise<{ again: Date | null; refund?: ActionRow | undefined; texts: ActionRow[] }> {
  const { pass, present, refunds } = input;
  const soon = new Date(input.now.getTime() + REFUND_ASK_MINUTES * 60_000);
  const later = new Date(input.now.getTime() + REFUND_PENDING_HOURS * 3_600_000);
  const amount = pass.refundAmountCents ?? 0;
  const logged = pass.refundState === "needs_owner";
  const mark = (
    state: Exclude<RefundState, "owed">,
    reason: RefundReason | null,
    detail?: string | null,
  ) => markRefund(tx, pass.passId, state, reason, { logged, detail });
  const notice = async (kind: PassNoticeKind, body: string) => {
    const text = await recordPassNotice(tx, outbox, {
      customerId: pass.customerId,
      passId: pass.passId,
      kind,
      body,
    });
    return text ? [text] : [];
  };
  const ourCase =
    pass.refundCase === "cancel_before_outreach" || pass.refundCase === "our_failure"
      ? pass.refundCase
      : undefined;
  // Settled for good: no refund of ours, or one the owner has closed. A refund made elsewhere
  // that later fails is read again below.
  if (!ourCase || (pass.refundState === "stopped" && pass.refundReason !== "refunded_elsewhere")) {
    return { again: null, texts: [] };
  }
  // The payment named and what was captured must be the ones recorded (N2, Sol's finding 15).
  if (present.providerPaymentId !== pass.providerPaymentId || present.capturedCents !== amount) {
    if (pass.refundReason !== "mismatch") {
      await mark("needs_owner", "mismatch");
    }
    return { again: null, texts: [] };
  }
  const found = ourRefund(pass, refunds);
  if (found.kind === "ambiguous") {
    if (pass.refundReason !== "ambiguous_refunds") {
      await mark("needs_owner", "ambiguous_refunds", refundsSeen(refunds));
    }
    return { again: later, texts: [] };
  }
  if (found.kind === "ours") {
    const ours = found.refund;
    await tx
      .update(passes)
      .set({ providerRefundId: ours.id, providerRefundStatus: ours.status })
      .where(eq(passes.id, pass.passId));
    switch (ours.status) {
      case "succeeded":
        if (pass.refundState === "gone_through") {
          return { again: null, texts: [] };
        }
        await mark("gone_through", null);
        return {
          again: null,
          texts: await notice("refund_gone_through", refundGoneThroughText(amount)),
        };
      case "pending":
        if (ours.pendingReason === "insufficient_funds") {
          if (pass.refundReason !== "balance_short") {
            await mark("needs_owner", "balance_short");
          }
        } else if (pass.refundState !== "requested") {
          await mark("requested", null);
        }
        return { again: later, texts: [] };
      case "requires_action":
        if (pass.refundReason !== "requires_action") {
          await mark("needs_owner", "requires_action");
        }
        return { again: later, texts: [] };
      case "canceled":
        if (pass.refundReason !== "stopped_by_hand") {
          await mark("needs_owner", "stopped_by_hand");
        }
        return { again: null, texts: [] };
      case "failed": {
        if (ours.failureReason === "charge_for_pending_refund_disputed") {
          // The dispute decides; its state and its text are written together (Sol's finding 9).
          await mark("stopped", "disputed");
          return { again: null, texts: await notice("disputed", PASS_DISPUTED_TEXT) };
        }
        // Stripe's failure_reason: cancelled by us in the Dashboard, a pending refund the balance
        // never covered (it fails after 45 days), or else the bank sent it back.
        const reason: RefundReason =
          ours.failureReason === "merchant_request"
            ? "stopped_by_hand"
            : ours.failureReason === "insufficient_funds"
              ? "balance_gave_up"
              : "returned";
        if (pass.refundReason !== reason) {
          await mark("needs_owner", reason);
        }
        return { again: null, texts: [] };
      }
    }
  }
  if (pass.providerRefundId) {
    // Ours is known by its id and the list does not show it yet: nothing is decided from this
    // read, and nothing more is ever sent (N3).
    return { again: later, texts: [] };
  }
  // No refund of ours at Stripe. The dispute decides a disputed payment: no refund from us.
  if (present.disputed) {
    if (pass.refundReason === "disputed") {
      return { again: null, texts: [] };
    }
    await mark("stopped", "disputed");
    return { again: null, texts: await notice("disputed", PASS_DISPUTED_TEXT) };
  }
  if (refunds.length > 0) {
    // Refunds nobody here made (N1): code sends nothing. Money that has gone back in full by
    // succeeded rows closes the obligation; anything less, or anything still pending, is the
    // owner's, and the reads go on (Sol's finding 5).
    if (succeededCents(refunds) >= amount) {
      if (pass.refundState === "stopped") {
        return { again: null, texts: [] };
      }
      await mark("stopped", "refunded_elsewhere");
      return {
        again: null,
        texts: await notice("refunded_elsewhere", PASS_REFUNDED_AT_PROVIDER_TEXT),
      };
    }
    const seen = refundsSeen(refunds);
    if (pass.refundReason !== "found_other_refunds" || pass.refundState !== "needs_owner") {
      await mark("needs_owner", "found_other_refunds", seen);
    }
    return { again: later, texts: [] };
  }
  // The payment has no refund at all.
  if (pass.refundState === "needs_owner" || pass.refundState === "gone_through") {
    // The owner's, or settled: nothing is sent by code from here.
    return { again: null, texts: [] };
  }
  const sends = await sendsOf(tx, pass.customerId, pass.passId);
  const latest = sends[0];
  if (latest && (latest.status === "approved" || latest.status === "sending")) {
    return { again: soon, texts: [] };
  }
  if (!pass.refundRequestedAt) {
    // No request has left the door: the first and only request of the refund. A send that
    // ended before the door (a read that failed, an action that waited too long) sent nothing.
    const refund = await recordSend(tx, outbox, {
      ...pass,
      refundCase: ourCase,
      sends: sends.length,
    });
    if (pass.refundState !== "requested") {
      await tx.update(passes).set({ refundState: "requested" }).where(eq(passes.id, pass.passId));
    }
    return { again: soon, refund, texts: [] };
  }
  // A request left, and Stripe shows no refund at all: what became of it is found out (N4).
  if (pass.refundReplayedAt) {
    await mark("needs_owner", "unknown_after_replay");
    return { again: null, texts: [] };
  }
  const requested = pass.refundRequestedAt.getTime();
  const deadline = requested + REFUND_KEY_HOURS * 3_600_000 - input.marginMinutes * 60_000;
  if (input.readBegunAt.getTime() >= deadline) {
    // Stripe: after 24 hours with the outcome still unknown, retry with neither key, and contact
    // Stripe support ("Advanced error handling", read 2026-11-30).
    await mark("needs_owner", "unknown_after_a_day");
    return { again: null, texts: [] };
  }
  const readAfter = requested + REFUND_READ_AFTER_MINUTES * 60_000;
  if (input.readBegunAt.getTime() < readAfter) {
    // This read may have begun before Stripe could show it: only a read begun after the wait may
    // allow the replay.
    return {
      again: new Date(input.now.getTime() + (readAfter - input.readBegunAt.getTime()) + 60_000),
      texts: [],
    };
  }
  // The one replay, under the same key, which cannot make a second refund. The door checks the
  // deadline again, on the database's clock, immediately before it leaves.
  const refund = await recordSend(tx, outbox, {
    ...pass,
    refundCase: ourCase,
    sends: sends.length,
  });
  return { again: soon, refund, texts: [] };
}
