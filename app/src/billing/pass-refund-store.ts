// A Buying Pass's one refund (docs/pass.md, rule 12; the outcomes table in the contract). Code
// refunds a pass in full in two cases, decided when the pass ends. From that moment the refund is
// a stored obligation on the pass, worked until Stripe's own record of it settles it. It is one
// request, under one idempotency key made from the pass. An outcome that is not known is found out
// by reading the payment's refunds at Stripe, never retried blind. A refusal with a reason is
// handled for that reason and never sent again. There are no attempts and no giving up: what
// Stripe's pages say is the company's to act on is listed for Cameron (`npm run passes -- owed`).
//
// Every function here works in the caller's owner-role transaction, which holds the buyer's lock:
// src/billing/pass-store.ts opens them.

import { and, desc, eq, sql } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer, allowPassRefund } from "../agent/policy.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { ensureCustomerConversation } from "../db/queries.js";
import { passes, type RefundReason } from "../db/schema/pass.js";
import { actions, customers } from "../db/schema.js";
import {
  PASS_DISPUTED_TEXT,
  PASS_REFUNDED_AT_PROVIDER_TEXT,
  refundGoneThroughText,
} from "./pass-wording.js";
import type { PassPresent, ProviderRefundRecord } from "./payments.js";

/** The cases code refunds a pass for itself (docs/pass.md, rule 12). */
export type OurRefundCase = "cancel_before_outreach" | "our_failure";

/** How long after an outcome that is not known the payment's refunds are trusted to show it. */
export const REFUND_READ_AFTER_MINUTES = 10;
/** How long Stripe keeps an idempotency key at least, so a resend under it cannot refund twice. */
export const REFUND_KEY_HOURS = 24;
/** When a pass whose refund is on its way is asked about again. */
export const REFUND_ASK_MINUTES = 15;
/** When a refund Stripe holds as pending is read again, beside the events that prompt a read. */
const REFUND_PENDING_HOURS = 6;

/**
 * The idempotency key of a pass's one refund at the provider: made from the pass alone, so every
 * send of it, a resend to find out an outcome among them, is the same request (Stripe,
 * "Idempotent requests", read 2026-11-30).
 */
export function passRefundProviderKey(passId: string): string {
  return idempotencyKey("pass-refund", passId);
}

/** The key of the action of one send of a pass's refund: the first, and a resend to find out. */
export function passRefundKey(passId: string, send: number): string {
  return idempotencyKey("pass-refund-send", passId, send);
}

/** The keys of the money notices about a pass's refund, each sent once. */
export function moneyNoticeKey(passId: string, kind: MoneyNoticeKind): string {
  return idempotencyKey("pass-money-notice", passId, kind);
}

/** The money notices about a pass (docs/pass.md, rule 14): texts the buyer did not ask for. */
export type MoneyNoticeKind =
  | "refund_gone_through"
  | "disputed"
  | "refunded_elsewhere"
  | "our_failure";

/**
 * Records a money notice: an unasked text (docs/pass.md, rule 14), held by the outbox through
 * the buyer's quiet hours and kept unsent for a buyer who said STOP, to be told when they next
 * text. It does not count against the day's cap on unasked texts.
 */
export async function recordMoneyNotice(
  tx: Tx,
  outbox: Outbox,
  input: { customerId: string; passId: string; kind: MoneyNoticeKind; body: string },
): Promise<ActionRow> {
  const { action } = await outbox.record(tx, {
    customerId: input.customerId,
    kind: "message.send",
    idempotencyKey: moneyNoticeKey(input.passId, input.kind),
    payload: {
      conversationId: await ensureCustomerConversation(tx, input.customerId),
      body: input.body,
      notice: true,
      moneyNotice: { passId: input.passId, kind: input.kind },
    },
    status: "approved",
    grant: allowMessageToCustomer("a fixed text about what happened to the buyer's money"),
  });
  return action;
}

/** Whether the buyer has said STOP: a money notice to them is kept, not sent. */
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
 * same transaction: what is owed is what was paid less what the provider has said was refunded,
 * fixed now (a resend under the same key must carry the same amount), and the pass is owed an ask
 * at once, so the refund is sent only after the payment's present state has been read. A pass
 * that took no money owes nothing.
 */
export async function openRefund(
  tx: Tx,
  input: { passId: string; customerId: string; now: Date },
): Promise<void> {
  const [pass] = await tx
    .select({ paid: passes.amountPaidCents, refunded: passes.refundedCents })
    .from(passes)
    .where(and(eq(passes.id, input.passId), eq(passes.customerId, input.customerId)))
    .limit(1);
  const owed = Math.max((pass?.paid ?? 0) - (pass?.refunded ?? 0), 0);
  await tx
    .update(passes)
    .set(
      owed === 0
        ? { refundState: "gone_through", refundMadeAt: sql`now()`, refundAmountCents: 0 }
        : { refundState: "owed", refundAmountCents: owed, reconcileDueAt: input.now },
    )
    .where(eq(passes.id, input.passId));
}

/** The pass's refund sends, the latest first. */
async function sendsOf(tx: Tx, customerId: string, passId: string) {
  return tx
    .select({ status: actions.status, updatedAt: actions.updatedAt })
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

/** Marks the refund's state, and logs one fixed line once when it becomes the company's to act on. */
async function markRefund(
  tx: Tx,
  passId: string,
  state: "requested" | "gone_through" | "stopped" | "needs_owner",
  reason: RefundReason | null,
  logged: boolean,
): Promise<void> {
  await tx
    .update(passes)
    .set({
      refundState: state,
      refundReason: reason,
      ...(state === "gone_through" ? { refundMadeAt: sql`now()` } : {}),
    })
    .where(eq(passes.id, passId));
  if (state === "needs_owner" && !logged) {
    console.error(
      `pass: a refund needs the owner in Stripe (${reason ?? "unknown"}), and is listed by npm run passes -- owed (pass ${passId})`,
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
  amountPaidCents: number | null;
  providerPaymentId: string | null;
}

/**
 * What Stripe's present word about a pass's payment and its refunds does to the pass's refund,
 * in applyPassAnswer's transaction (docs/pass.md, rule 12, and the outcomes table). The refund
 * of ours is the one whose metadata names the pass. Returns when to ask again, the send to make,
 * and the money notices to send.
 */
export async function settleRefund(
  tx: Tx,
  outbox: Outbox,
  input: {
    pass: RefundRow;
    present: Extract<PassPresent, { kind: "paid" }>;
    refunds: readonly ProviderRefundRecord[];
    now: Date;
  },
): Promise<{ again: Date | null; refund?: ActionRow | undefined; texts: ActionRow[] }> {
  const { pass, present } = input;
  const soon = new Date(input.now.getTime() + REFUND_ASK_MINUTES * 60_000);
  const later = new Date(input.now.getTime() + REFUND_PENDING_HOURS * 3_600_000);
  const paid = pass.amountPaidCents ?? 0;
  const owner = pass.refundState === "needs_owner";
  const ourCase =
    pass.refundCase === "cancel_before_outreach" || pass.refundCase === "our_failure"
      ? pass.refundCase
      : undefined;
  if (!ourCase || pass.refundState === "stopped") {
    return { again: null, texts: [] };
  }
  // The payment named and what was captured must be the ones recorded (Sol's finding 15).
  if (present.providerPaymentId !== pass.providerPaymentId || present.capturedCents !== paid) {
    await markRefund(tx, pass.passId, "needs_owner", "mismatch", owner);
    return { again: null, texts: [] };
  }
  const ours = input.refunds.find((refund) => refund.passId === pass.passId);
  // A refund that has gone through changes only if Stripe later marks it failed: the bank sent it
  // back (a refund.failed delivery prompts the ask). Anything else about it is settled.
  if (pass.refundState === "gone_through" && ours?.status !== "failed") {
    return { again: null, texts: [] };
  }
  const notice = async (kind: MoneyNoticeKind, body: string) =>
    recordMoneyNotice(tx, outbox, { customerId: pass.customerId, passId: pass.passId, kind, body });
  if (ours) {
    await tx
      .update(passes)
      .set({ providerRefundId: ours.id, providerRefundStatus: ours.status })
      .where(eq(passes.id, pass.passId));
    switch (ours.status) {
      case "succeeded":
        await markRefund(tx, pass.passId, "gone_through", null, owner);
        return {
          again: null,
          texts: [
            await notice("refund_gone_through", refundGoneThroughText(pass.refundAmountCents ?? 0)),
          ],
        };
      case "pending":
        if (ours.pendingReason === "insufficient_funds") {
          await markRefund(tx, pass.passId, "needs_owner", "balance_short", owner);
        } else {
          await markRefund(tx, pass.passId, "requested", null, owner);
        }
        return { again: later, texts: [] };
      case "requires_action":
        await markRefund(tx, pass.passId, "needs_owner", "requires_action", owner);
        return { again: later, texts: [] };
      case "canceled":
        await markRefund(tx, pass.passId, "needs_owner", "stopped_by_hand", owner);
        return { again: null, texts: [] };
      case "failed":
        if (ours.failureReason === "charge_for_pending_refund_disputed") {
          await markRefund(tx, pass.passId, "stopped", "disputed", owner);
          return { again: null, texts: [await notice("disputed", PASS_DISPUTED_TEXT)] };
        }
        // Stripe's failure_reason: canceled by us in the Dashboard, a pending refund the balance
        // never covered (it fails after 45 days), or else the bank sent it back.
        await markRefund(
          tx,
          pass.passId,
          "needs_owner",
          ours.failureReason === "merchant_request"
            ? "stopped_by_hand"
            : ours.failureReason === "insufficient_funds"
              ? "balance_short"
              : "returned",
          owner,
        );
        return { again: null, texts: [] };
    }
  }
  // No refund of ours at Stripe. The dispute decides a disputed payment, and a payment refunded in
  // full by someone else owes nothing (Sol's finding 6): no refund from us by any path.
  if (present.disputed) {
    await markRefund(tx, pass.passId, "stopped", "disputed", owner);
    return { again: null, texts: [await notice("disputed", PASS_DISPUTED_TEXT)] };
  }
  if (paid > 0 && present.refundedCents >= paid) {
    await markRefund(tx, pass.passId, "stopped", "refunded_elsewhere", owner);
    return {
      again: null,
      texts: [await notice("refunded_elsewhere", PASS_REFUNDED_AT_PROVIDER_TEXT)],
    };
  }
  if (owner) {
    // Listed for Cameron: nothing more is sent until his own action changes what Stripe says.
    return { again: null, texts: [] };
  }
  const sends = await sendsOf(tx, pass.customerId, pass.passId);
  const latest = sends[0];
  if (latest && (latest.status === "approved" || latest.status === "sending")) {
    return { again: soon, texts: [] };
  }
  if (!latest) {
    // Never sent: the first and only request of the refund.
    const refund = await recordSend(tx, outbox, { ...pass, refundCase: ourCase, sends: 0 });
    await tx
      .update(passes)
      .set({ refundState: "requested", refundRequestedAt: input.now })
      .where(eq(passes.id, pass.passId));
    return { again: soon, refund, texts: [] };
  }
  // Sent, and Stripe shows no refund of ours: what became of the request is found out.
  const readAfter = latest.updatedAt.getTime() + REFUND_READ_AFTER_MINUTES * 60_000;
  if (input.now.getTime() < readAfter) {
    return { again: new Date(readAfter), texts: [] };
  }
  const firstSent = pass.refundRequestedAt?.getTime() ?? input.now.getTime();
  if (input.now.getTime() - firstSent >= REFUND_KEY_HOURS * 3_600_000) {
    // Stripe: after 24 hours with the outcome still unknown, retry with neither key, and contact
    // Stripe support ("Advanced error handling", read 2026-11-30).
    await markRefund(tx, pass.passId, "needs_owner", "unknown_after_a_day", owner);
    return { again: null, texts: [] };
  }
  // Within the key's lifetime the same keyed request is the same refund: it cannot make a second.
  const refund = await recordSend(tx, outbox, {
    ...pass,
    refundCase: ourCase,
    sends: sends.length,
  });
  return { again: soon, refund, texts: [] };
}
