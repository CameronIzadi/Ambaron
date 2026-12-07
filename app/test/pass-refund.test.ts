// A Buying Pass's one refund (docs/pass.md, rule 12, and "Every outcome of a refund"): a stored
// obligation from the moment it is decided; code refunds only a payment nobody else has refunded
// (N1), always for the whole captured amount (N2), knows its refund by its id (N3), and replays
// the same keyed request at most once, checked at the door (N4); every refusal and later outcome
// is handled for its cause; and the texts about a pass the buyer did not ask for are held for the
// night, kept for STOP and told once at the buyer's next message.

import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MONEY_NOTICE_PACED } from "../src/actions/outbox.js";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer, allowPassRefund } from "../src/agent/policy.js";
import {
  openRefund,
  REFUND_ASK_MINUTES,
  REFUND_READ_AFTER_MINUTES,
} from "../src/billing/pass-refund-store.js";
import { endLivePass, passRefundProviderKey, refundDoor } from "../src/billing/pass-store.js";
import {
  HELD_NOTICES_OPENING,
  outreachFailureText,
  PASS_DISPUTED_TEXT,
  PASS_REFUNDED_AT_PROVIDER_TEXT,
  passLiveCatchUpText,
  passLiveText,
  refundGoneThroughText,
} from "../src/billing/pass-wording.js";
import {
  PaymentsAlreadyRefunded,
  PaymentsError,
  PaymentsRefused,
  type ProviderRefundRecord,
} from "../src/billing/payments.js";
import { StripePayments } from "../src/billing/stripe.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation, lockCustomer } from "../src/db/queries.js";
import { ownerFaults } from "../src/db/schema/live.js";
import { passes, passNotices } from "../src/db/schema/pass.js";
import { actions, conversations, customers, type ProviderHealth } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { pacingNow } from "../src/timers/pacing.js";
import { byBuyerText, freshDatabase, type Harness, harness } from "./helpers.js";
import { type Buyer, bought, deliver, eventId, fake, passRow } from "./pass-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
  vi.restoreAllMocks();
});

const script = byBuyerText({}, (_request, outputs) =>
  outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

type Bought = Buyer & { passId: string; paymentId: string | null };

/** Ends the buyer's pass refunded for a cancel, opens its refund, and works it at once. */
async function cancelWithRefund(h: Harness, who: Bought) {
  await systemRun(h.ambaron.db, async (tx) => {
    await lockCustomer(tx, who.customerId);
    expect(
      await endLivePass(tx, {
        passId: who.passId,
        customerId: who.customerId,
        reason: "refunded",
        refundCase: "cancel_before_outreach",
      }),
    ).toBe(true);
    await openRefund(tx, { passId: who.passId, customerId: who.customerId, now: h.clock.now() });
  });
  await h.ambaron.passes.workOwed(who.customerId);
}

async function refundSends(h: Harness, customerId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ status: actions.status, payload: actions.payload })
      .from(actions)
      .where(and(eq(actions.customerId, customerId), eq(actions.kind, "refund.make")))
      .orderBy(actions.createdAt),
  );
}

/** Moves the clock on and runs housekeeping, which asks about every pass owed an ask. */
async function later(h: Harness, minutes: number) {
  h.clock.advanceMinutes(minutes);
  return h.ambaron.housekeeping();
}

/**
 * Moves the first request's time back on the database's clock, which a test cannot advance: the
 * wait before a read that may allow the replay, and the key's 24 hours, are counted on it.
 */
async function requestedAgo(h: Harness, who: Bought, minutes: number) {
  await systemRun(h.ambaron.db, (tx) =>
    tx
      .update(passes)
      .set({ refundRequestedAt: sql`now() - make_interval(mins => ${minutes}::int)` })
      .where(eq(passes.id, who.passId)),
  );
}

/** A refund at Stripe that nobody here made, or one in our name, as Stripe would list it. */
function record(
  over: Partial<ProviderRefundRecord> & { amountCents: number },
): ProviderRefundRecord {
  return {
    id: `re_${Math.random().toString(36).slice(2, 10)}`,
    status: "succeeded",
    passId: null,
    pendingReason: null,
    failureReason: null,
    createdAt: new Date(),
    ...over,
  };
}

/** The refund requests the stand-in received for this buyer's payment. */
function requests(h: Harness, who: Bought) {
  return fake(h).refunds.filter((entry) => entry.providerPaymentId === who.paymentId);
}

/** A delivery about a refund of the buyer's payment, which prompts a read. */
function refundUpdated(who: Bought, refundId = "re_1") {
  return {
    id: eventId(),
    type: "refund.updated",
    data: { object: { id: refundId, object: "refund", payment_intent: who.paymentId } },
  };
}

describe("a pass's one refund", () => {
  it("reads the payment and its refunds before the one request, for the whole amount under the key from the pass, and says it has gone through only from Stripe's record", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    const from = h.messaging.bodies(who.phone).length;
    const calls = fake(h).passCalls.length;
    await cancelWithRefund(h, who);
    // The ask's read, then the send's own fresh read, then the one request.
    expect(fake(h).passCalls.slice(calls)).toEqual([
      "present",
      "list",
      "present",
      "list",
      "refund",
    ]);
    const [made] = requests(h, who);
    expect(requests(h, who)).toEqual([
      {
        providerPaymentId: who.paymentId,
        idempotencyKey: passRefundProviderKey(who.passId),
        passId: who.passId,
        amountCents: 19_900,
        refundId: expect.any(String),
      },
    ]);
    // The answer stores the refund's id and nothing of its status (N3, finding 10).
    expect(await passRow(h, who.passId)).toMatchObject({
      refundState: "requested",
      providerRefundId: made?.refundId,
      providerRefundStatus: null,
      refundRequestedAt: expect.any(Date),
      refundAmountCents: 19_900,
    });
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([]);
    await later(h, REFUND_READ_AFTER_MINUTES);
    expect(await passRow(h, who.passId)).toMatchObject({
      refundState: "gone_through",
      providerRefundStatus: "succeeded",
    });
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([refundGoneThroughText(19_900)]);
    expect(refundGoneThroughText(19_900)).toBe(
      "Your $199 refund has gone through. Banks usually take 5 to 10 business days to show it.",
    );
    await later(h, 3 * 24 * 60);
    expect(requests(h, who)).toHaveLength(1);
    expect(await refundSends(h, who.customerId)).toEqual([
      { status: "sent", payload: { passId: who.passId, case: "cancel_before_outreach" } },
    ]);
    expect(h.messaging.bodies(who.phone).slice(from)).toHaveLength(1);
  });

  it("waits while Stripe holds it pending, and says it has gone through only when Stripe's record does", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    fake(h).refundAnswer = "pending";
    const from = h.messaging.bodies(who.phone).length;
    await cancelWithRefund(h, who);
    await later(h, REFUND_READ_AFTER_MINUTES);
    expect((await passRow(h, who.passId)).refundState).toBe("requested");
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([]);
    const id = (await passRow(h, who.passId)).providerRefundId ?? "";
    fake(h).settleRefund(id, "succeeded");
    await deliver(h, refundUpdated(who, id));
    expect((await passRow(h, who.passId)).refundState).toBe("gone_through");
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([refundGoneThroughText(19_900)]);
    expect(requests(h, who)).toHaveLength(1);
  });

  it("finds an outcome that is not known by reading the refunds: ours by its pass, its amount and its time, and never a second refund", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    // Made at Stripe, and the answer lost: no id is stored.
    fake(h).refundAnswer = "lost";
    await cancelWithRefund(h, who);
    expect((await passRow(h, who.passId)).providerRefundId).toBeNull();
    await later(h, REFUND_READ_AFTER_MINUTES + 1);
    expect(await passRow(h, who.passId)).toMatchObject({
      refundState: "gone_through",
      providerRefundId: expect.any(String),
    });
    expect(requests(h, who)).toHaveLength(1);
  });

  it("replays the same keyed request once, only after a read begun past the wait, and never again", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const who = await bought(h);
    // Nothing made at Stripe, and no answer: the outcome is not known.
    fake(h).refundAnswer = "down";
    await cancelWithRefund(h, who);
    expect(requests(h, who)).toHaveLength(1);
    // A read begun inside the wait allows nothing.
    await requestedAgo(h, who, 5);
    await later(h, REFUND_READ_AFTER_MINUTES + 1);
    expect(requests(h, who)).toHaveLength(1);
    // One begun past it, with no refund at Stripe, allows the one replay under the same key.
    await requestedAgo(h, who, 11);
    await later(h, REFUND_READ_AFTER_MINUTES + 2);
    expect(requests(h, who).map((entry) => entry.idempotencyKey)).toEqual([
      passRefundProviderKey(who.passId),
      passRefundProviderKey(who.passId),
    ]);
    expect((await passRow(h, who.passId)).refundReplayedAt).toBeInstanceOf(Date);
    // The replay's outcome is not known either, and Stripe still shows nothing: the owner's.
    await requestedAgo(h, who, 40);
    await later(h, REFUND_ASK_MINUTES + 1);
    expect(await passRow(h, who.passId)).toMatchObject({
      refundState: "needs_owner",
      refundReason: "unknown_after_replay",
    });
    await later(h, 24 * 60);
    expect(requests(h, who)).toHaveLength(2);
  });

  it("hands a refund still not known as the key's day runs out to the owner, with no provider call, even while the provider cannot be read", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const who = await bought(h);
    fake(h).refundAnswer = "down";
    await cancelWithRefund(h, who);
    fake(h).failing = true;
    // Inside the hour's margin of the 24 hours.
    await requestedAgo(h, who, 24 * 60 - 30);
    const listed = fake(h).refundsListed.length;
    const result = await later(h, 1);
    expect(result.refundDeadlines).toBe(1);
    expect(await passRow(h, who.passId)).toMatchObject({
      refundState: "needs_owner",
      refundReason: "unknown_after_a_day",
    });
    expect(fake(h).refundsListed.length).toBe(listed);
    fake(h).failing = false;
    await later(h, 60);
    expect(requests(h, who)).toHaveLength(1);
  });

  it("lets a request through the door only under the send's own claim, and a replay only once and inside the key's day", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    await systemRun(h.ambaron.db, async (tx) => {
      await lockCustomer(tx, who.customerId);
      await endLivePass(tx, {
        passId: who.passId,
        customerId: who.customerId,
        reason: "refunded",
        refundCase: "cancel_before_outreach",
      });
      await openRefund(tx, { passId: who.passId, customerId: who.customerId, now: h.clock.now() });
      await tx.update(passes).set({ refundState: "requested" }).where(eq(passes.id, who.passId));
    });
    const claimedAt = h.clock.now();
    const [action] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .insert(actions)
        .values({
          customerId: who.customerId,
          kind: "refund.make",
          idempotencyKey: `refund-door-${who.passId}`,
          payload: { passId: who.passId, case: "cancel_before_outreach" },
          status: "sending",
          policyReason: "for a test",
          updatedAt: claimedAt,
        })
        .returning({ id: actions.id }),
    );
    const door = (over: { claimedAt?: Date; now?: Date } = {}) =>
      refundDoor(h.ambaron.db, {
        customerId: who.customerId,
        passId: who.passId,
        actionId: action?.id ?? "",
        claimedAt: over.claimedAt ?? claimedAt,
        now: over.now ?? h.clock.now(),
        providerPaymentId: who.paymentId ?? "",
        amountCents: 19_900,
        marginMinutes: 60,
      });
    // Not this worker's claim, or a claim too old: shut.
    expect((await door({ claimedAt: new Date(claimedAt.getTime() - 1) })).open).toBe(false);
    expect((await door({ now: new Date(claimedAt.getTime() + 3 * 60_000) })).open).toBe(false);
    // The first request: open, and its time is written on the database's clock.
    expect(await door()).toEqual({ open: true });
    expect((await passRow(h, who.passId)).refundRequestedAt).toBeInstanceOf(Date);
    // A replay past the key's day less the margin: shut.
    await requestedAgo(h, who, 24 * 60 - 59);
    expect((await door()).open).toBe(false);
    // Inside it: open once, and never again.
    await requestedAgo(h, who, 30);
    expect(await door()).toEqual({ open: true });
    expect(await door()).toEqual({ open: false, why: "the one replay has been used" });
    // A different amount or payment is never the one this send was for.
    const other = await refundDoor(h.ambaron.db, {
      customerId: who.customerId,
      passId: who.passId,
      actionId: action?.id ?? "",
      claimedAt,
      now: h.clock.now(),
      providerPaymentId: who.paymentId ?? "",
      amountCents: 100,
      marginMinutes: 60,
    });
    expect(other.open).toBe(false);
  });

  it("settles each of Stripe's refusals for its cause, never sends it again, and records a dispute with its text", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // A refusal with a code: the owner's, with the code kept for the list.
    const refused = await bought(h);
    fake(h).refundAnswer = "refused";
    fake(h).refusalCode = "resource_missing";
    await cancelWithRefund(h, refused);
    expect(await passRow(h, refused.passId)).toMatchObject({
      refundState: "needs_owner",
      refundReason: "refused",
      refundDetail: "resource_missing",
    });
    // Disputed: the read that follows sees the dispute, and records it with its one text.
    const disputed = await bought(h);
    fake(h).refusalCode = "charge_disputed";
    const from = h.messaging.bodies(disputed.phone).length;
    await cancelWithRefund(h, disputed);
    const state = fake(h).passPresent.get(disputed.sessionId);
    if (state?.kind === "paid") {
      fake(h).passPresent.set(disputed.sessionId, { ...state, disputed: true });
    }
    await later(h, 1);
    expect(await passRow(h, disputed.passId)).toMatchObject({
      refundState: "stopped",
      refundReason: "disputed",
    });
    expect(h.messaging.bodies(disputed.phone).slice(from)).toEqual([PASS_DISPUTED_TEXT]);
    // Already refunded: this request added nothing, and only reads follow.
    fake(h).refundAnswer = "made";
    const already = await bought(h);
    vi.spyOn(fake(h), "refundPass").mockRejectedValueOnce(
      new PaymentsAlreadyRefunded("Stripe refused the refund", {
        status: 400,
        code: 4,
        stripeCode: "charge_already_refunded",
        readable: true,
      }),
    );
    await cancelWithRefund(h, already);
    expect(await passRow(h, already.passId)).toMatchObject({
      refundState: "needs_owner",
      refundReason: "found_other_refunds",
      refundDetail: "charge_already_refunded",
    });
    await later(h, 3 * 24 * 60);
    expect(requests(h, refused)).toHaveLength(1);
    expect(requests(h, disputed)).toHaveLength(1);
    expect(h.messaging.bodies(disputed.phone).slice(from)).toEqual([PASS_DISPUTED_TEXT]);
  });

  it("sends nothing for a payment someone else has refunded, in any status, and closes it only when succeeded refunds cover it (N1, finding 5)", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cases: [Partial<ProviderRefundRecord> & { amountCents: number }, object, string[]][] = [
      [
        { amountCents: 19_900 },
        { refundState: "stopped", refundReason: "refunded_elsewhere" },
        [PASS_REFUNDED_AT_PROVIDER_TEXT],
      ],
      [
        { amountCents: 5_000 },
        {
          refundState: "needs_owner",
          refundReason: "found_other_refunds",
          refundDetail: "1 succeeded for 5000 cents",
        },
        [],
      ],
      [
        { amountCents: 19_900, status: "pending" },
        { refundState: "needs_owner", refundReason: "found_other_refunds" },
        [],
      ],
      [
        { amountCents: 19_900, status: "failed" },
        { refundState: "needs_owner", refundReason: "found_other_refunds" },
        [],
      ],
    ];
    for (const [made, expected, texts] of cases) {
      const who = await bought(h);
      fake(h).addRefundRecord(who.paymentId ?? "", record(made));
      const from = h.messaging.bodies(who.phone).length;
      await cancelWithRefund(h, who);
      expect(await passRow(h, who.passId), JSON.stringify(made)).toMatchObject(expected);
      expect(requests(h, who), JSON.stringify(made)).toEqual([]);
      expect(h.messaging.bodies(who.phone).slice(from), JSON.stringify(made)).toEqual(texts);
    }
    // A hand refund that covers the payment in full by succeeded rows, then later fails, reopens
    // the question for the owner.
    const reopened = await bought(h);
    const hand = record({ amountCents: 19_900 });
    fake(h).addRefundRecord(reopened.paymentId ?? "", hand);
    await cancelWithRefund(h, reopened);
    expect((await passRow(h, reopened.passId)).refundReason).toBe("refunded_elsewhere");
    fake(h).settleRefund(hand.id, "failed");
    await deliver(h, refundUpdated(reopened, hand.id));
    expect(await passRow(h, reopened.passId)).toMatchObject({
      refundState: "needs_owner",
      refundReason: "found_other_refunds",
    });
    // A refund in our pass's name that is not ours (another pass's metadata) is not taken as ours.
    const named = await bought(h);
    fake(h).addRefundRecord(
      named.paymentId ?? "",
      record({
        amountCents: 19_900,
        status: "pending",
        passId: "00000000-0000-4000-8000-000000000009",
      }),
    );
    await cancelWithRefund(h, named);
    expect((await passRow(h, named.passId)).refundReason).toBe("found_other_refunds");
    expect(requests(h, named)).toEqual([]);
  });

  it("sends nothing for a disputed payment, or one whose capture is not what the pass recorded", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const disputed = await bought(h);
    const state = fake(h).passPresent.get(disputed.sessionId);
    if (state?.kind === "paid") {
      fake(h).passPresent.set(disputed.sessionId, { ...state, disputed: true });
    }
    const from = h.messaging.bodies(disputed.phone).length;
    await cancelWithRefund(h, disputed);
    expect(await passRow(h, disputed.passId)).toMatchObject({
      refundState: "stopped",
      refundReason: "disputed",
    });
    expect(h.messaging.bodies(disputed.phone).slice(from)).toEqual([PASS_DISPUTED_TEXT]);
    const short = await bought(h);
    const paid = fake(h).passPresent.get(short.sessionId);
    if (paid?.kind === "paid") {
      fake(h).passPresent.set(short.sessionId, { ...paid, capturedCents: 10_000 });
    }
    await cancelWithRefund(h, short);
    expect(await passRow(h, short.passId)).toMatchObject({
      refundState: "needs_owner",
      refundReason: "mismatch",
    });
    expect(requests(h, disputed)).toEqual([]);
    expect(requests(h, short)).toEqual([]);
  });

  it("follows our refund's own record through each later outcome, with no text but where it has gone through or the dispute decides", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cases: [
      ProviderRefundRecord["status"],
      { pending?: string; failure?: string },
      object,
      string[],
    ][] = [
      [
        "pending",
        { pending: "insufficient_funds" },
        { refundState: "needs_owner", refundReason: "balance_short" },
        [],
      ],
      ["requires_action", {}, { refundState: "needs_owner", refundReason: "requires_action" }, []],
      ["canceled", {}, { refundState: "needs_owner", refundReason: "stopped_by_hand" }, []],
      [
        "failed",
        { failure: "merchant_request" },
        { refundState: "needs_owner", refundReason: "stopped_by_hand" },
        [],
      ],
      [
        "failed",
        { failure: "insufficient_funds" },
        { refundState: "needs_owner", refundReason: "balance_gave_up" },
        [],
      ],
      [
        "failed",
        { failure: "expired_or_canceled_card" },
        { refundState: "needs_owner", refundReason: "returned" },
        [],
      ],
      [
        "failed",
        { failure: "charge_for_pending_refund_disputed" },
        { refundState: "stopped", refundReason: "disputed" },
        [PASS_DISPUTED_TEXT],
      ],
    ];
    for (const [status, reasons, expected, texts] of cases) {
      const who = await bought(h);
      fake(h).refundAnswer = "pending";
      await cancelWithRefund(h, who);
      const id = (await passRow(h, who.passId)).providerRefundId ?? "";
      const from = h.messaging.bodies(who.phone).length;
      fake(h).settleRefund(id, status);
      for (const held of fake(h).refundRecords.get(who.paymentId ?? "") ?? []) {
        held.pendingReason = reasons.pending ?? null;
        held.failureReason = reasons.failure ?? null;
      }
      await deliver(h, refundUpdated(who, id));
      const label = `${status} ${JSON.stringify(reasons)}`;
      expect(await passRow(h, who.passId), label).toMatchObject(expected);
      expect(h.messaging.bodies(who.phone).slice(from), label).toEqual(texts);
      expect(requests(h, who), label).toHaveLength(1);
    }
    // Gone through, then sent back by the bank: the owner's, and the buyer hears nothing more.
    fake(h).refundAnswer = "made";
    const returned = await bought(h);
    await cancelWithRefund(h, returned);
    await later(h, REFUND_READ_AFTER_MINUTES);
    const from = h.messaging.bodies(returned.phone).length;
    const id = (await passRow(h, returned.passId)).providerRefundId ?? "";
    fake(h).settleRefund(id, "failed");
    for (const held of fake(h).refundRecords.get(returned.paymentId ?? "") ?? []) {
      held.failureReason = "expired_or_canceled_card";
    }
    await deliver(h, refundUpdated(returned, id));
    expect(await passRow(h, returned.passId)).toMatchObject({
      providerRefundStatus: "failed",
      refundState: "needs_owner",
      refundReason: "returned",
    });
    expect(h.messaging.bodies(returned.phone).slice(from)).toEqual([]);
  });

  it("writes nothing from a worker too late for its claim, and a delivery during the request settles nothing early", async () => {
    const h = harness(database, { script });
    // A delivery read in the middle of the request: Stripe shows nothing yet, and the read,
    // begun inside the wait, allows no replay.
    const during = await bought(h);
    const real = fake(h).refundPass.bind(fake(h));
    const spy = vi.spyOn(fake(h), "refundPass").mockImplementationOnce(async (input) => {
      await deliver(h, refundUpdated(during));
      return real(input);
    });
    await cancelWithRefund(h, during);
    expect(requests(h, during)).toHaveLength(1);
    expect((await passRow(h, during.passId)).refundState).toBe("requested");
    await later(h, REFUND_READ_AFTER_MINUTES);
    expect((await passRow(h, during.passId)).refundState).toBe("gone_through");
    // A worker whose send the sweep of stuck sends settled while it was in the request: its
    // answer stores the refund's id for the read, and writes nothing of the action's outcome.
    spy.mockReset();
    const late = await bought(h);
    vi.spyOn(fake(h), "refundPass").mockImplementationOnce(async (input) => {
      h.clock.advanceMinutes(11);
      await h.ambaron.outbox.sweepStuck();
      return real(input);
    });
    await cancelWithRefund(h, late);
    expect((await refundSends(h, late.customerId)).map((row) => row.status)).toEqual(["unknown"]);
    expect((await passRow(h, late.passId)).providerRefundId).toEqual(expect.any(String));
    await later(h, REFUND_READ_AFTER_MINUTES);
    expect((await passRow(h, late.passId)).refundState).toBe("gone_through");
    expect(requests(h, late)).toHaveLength(1);
  });

  it("sends the request anew when the first ended before the door: nothing had left", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    // The send's own read fails: no request leaves, and the first request is still to come.
    const real = fake(h).listRefunds.bind(fake(h));
    let reads = 0;
    vi.spyOn(fake(h), "listRefunds").mockImplementation(async (input) => {
      reads += 1;
      if (reads === 2) {
        throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
      }
      return real(input);
    });
    await cancelWithRefund(h, who);
    expect(requests(h, who)).toEqual([]);
    expect((await passRow(h, who.passId)).refundRequestedAt).toBeNull();
    await later(h, REFUND_READ_AFTER_MINUTES + 1);
    expect(requests(h, who)).toHaveLength(1);
    expect((await refundSends(h, who.customerId)).map((row) => row.status)).toEqual([
      "failed",
      "sent",
    ]);
  });

  it("makes no call for a pass a 100%-off code made free", async () => {
    const h = harness(database, { script });
    const who = await bought(h, {
      amountPaidCents: 0,
      providerPaymentId: null,
      promotionCode: "X",
    });
    await cancelWithRefund(h, who);
    expect(fake(h).refunds).toEqual([]);
    expect(await passRow(h, who.passId)).toMatchObject({
      refundState: "gone_through",
      refundAmountCents: 0,
    });
  });

  it("is recorded as approved only with its own grant, which policy gives only for a refund still owed", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    const recordAction = (kind: "refund.make" | "message.send", grant = allowMessageToCustomer()) =>
      systemRun(h.ambaron.db, (tx) =>
        h.ambaron.outbox.record(tx, {
          customerId: who.customerId,
          kind,
          idempotencyKey: `k-${kind}-${Math.random()}`,
          payload: { passId: who.passId, case: "our_failure" },
          status: "approved",
          grant,
        }),
      );
    await expect(recordAction("refund.make")).rejects.toThrow(
      "a refund is recorded as approved only with its own grant",
    );
    const base = {
      refundCase: "our_failure" as const,
      passEnded: true,
      refundOwed: true,
      refundInFlight: false,
    };
    const refundGrant = allowPassRefund(base);
    expect(refundGrant).toBeDefined();
    await expect(recordAction("message.send", refundGrant)).rejects.toThrow(
      "a refund is recorded as approved only with its own grant",
    );
    for (const facts of [
      { passEnded: false },
      { refundOwed: false },
      { refundInFlight: true },
      { refundCase: undefined },
    ]) {
      expect(allowPassRefund({ ...base, ...facts }), JSON.stringify(facts)).toBeUndefined();
    }
  });
});

/** The owner's faults stored about one pass, by name (docs/owner.md). */
async function faultsAbout(h: Harness, passId: string): Promise<string[]> {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx.select({ fault: ownerFaults.fault }).from(ownerFaults).where(eq(ownerFaults.about, passId)),
  );
  return rows.map((row) => row.fault).sort();
}

/** Our refund, made pending at Stripe, then moved to `status` and read from a delivery. */
async function ourRefundBecomes(
  h: Harness,
  status: ProviderRefundRecord["status"],
  reasons: { pending?: string; failure?: string } = {},
): Promise<Bought> {
  const who = await bought(h);
  fake(h).refundAnswer = "pending";
  await cancelWithRefund(h, who);
  const id = (await passRow(h, who.passId)).providerRefundId ?? "";
  fake(h).settleRefund(id, status);
  for (const held of fake(h).refundRecords.get(who.paymentId ?? "") ?? []) {
    held.pendingReason = reasons.pending ?? null;
    held.failureReason = reasons.failure ?? null;
  }
  await deliver(h, refundUpdated(who, id));
  // A second reading of the same fact stores nothing more.
  await deliver(h, refundUpdated(who, id));
  return who;
}

describe("the owner's faults for a pass's refund and payment (docs/owner.md)", () => {
  it("stores refund_returned_by_bank once for a refund of ours the bank sent back or Stripe gave up on for the balance", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const returned = await ourRefundBecomes(h, "failed", { failure: "expired_or_canceled_card" });
    expect((await passRow(h, returned.passId)).refundReason).toBe("returned");
    expect(await faultsAbout(h, returned.passId)).toEqual(["refund_returned_by_bank"]);
    const gaveUp = await ourRefundBecomes(h, "failed", { failure: "insufficient_funds" });
    expect((await passRow(h, gaveUp.passId)).refundReason).toBe("balance_gave_up");
    expect(await faultsAbout(h, gaveUp.passId)).toEqual(["refund_returned_by_bank"]);
  });

  it("stores provider_balance_short once for a refund Stripe holds for a short balance, and the bank's fault too when it later gives up", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const who = await ourRefundBecomes(h, "pending", { pending: "insufficient_funds" });
    expect((await passRow(h, who.passId)).refundReason).toBe("balance_short");
    expect(await faultsAbout(h, who.passId)).toEqual(["provider_balance_short"]);
    await later(h, 7 * 60);
    expect(await faultsAbout(h, who.passId)).toEqual(["provider_balance_short"]);
  });

  it("stores refund_unknown_after_a_day once at the key's day's end and after an unknown replay", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Housekeeping's deadline, with no provider call.
    const deadline = await bought(h);
    fake(h).refundAnswer = "down";
    await cancelWithRefund(h, deadline);
    await requestedAgo(h, deadline, 24 * 60 - 30);
    expect((await later(h, 1)).refundDeadlines).toBe(1);
    expect(await faultsAbout(h, deadline.passId)).toEqual(["refund_unknown_after_a_day"]);
    await later(h, 60);
    expect(await faultsAbout(h, deadline.passId)).toEqual(["refund_unknown_after_a_day"]);
    // The one replay not known either, and nothing at Stripe.
    const replayed = await bought(h);
    await cancelWithRefund(h, replayed);
    await requestedAgo(h, replayed, 11);
    await later(h, REFUND_READ_AFTER_MINUTES + 2);
    await requestedAgo(h, replayed, 40);
    await later(h, REFUND_ASK_MINUTES + 1);
    expect((await passRow(h, replayed.passId)).refundReason).toBe("unknown_after_replay");
    expect(await faultsAbout(h, replayed.passId)).toEqual(["refund_unknown_after_a_day"]);
    await deliver(h, refundUpdated(replayed));
    expect(await faultsAbout(h, replayed.passId)).toEqual(["refund_unknown_after_a_day"]);
  });

  it("stores refund_refused for a refusal, already refunded included, and payment_missing_at_provider alone for a payment Stripe cannot find", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const refused = await bought(h);
    fake(h).refundAnswer = "refused";
    fake(h).refusalCode = "amount_too_large";
    await cancelWithRefund(h, refused);
    expect(await passRow(h, refused.passId)).toMatchObject({
      refundReason: "refused",
      refundDetail: "amount_too_large",
    });
    expect(await faultsAbout(h, refused.passId)).toEqual(["refund_refused"]);
    const missing = await bought(h);
    fake(h).refusalCode = "resource_missing";
    await cancelWithRefund(h, missing);
    expect(await faultsAbout(h, missing.passId)).toEqual(["payment_missing_at_provider"]);
    fake(h).refundAnswer = "made";
    const already = await bought(h);
    vi.spyOn(fake(h), "refundPass").mockRejectedValueOnce(
      new PaymentsAlreadyRefunded("Stripe refused the refund", {
        status: 400,
        code: 4,
        stripeCode: "charge_already_refunded",
        readable: true,
      }),
    );
    await cancelWithRefund(h, already);
    expect(await faultsAbout(h, already.passId)).toEqual(["refund_refused"]);
    // The reads that follow store nothing more.
    await later(h, 3 * 24 * 60);
    expect(await faultsAbout(h, refused.passId)).toEqual(["refund_refused"]);
    expect(await faultsAbout(h, missing.passId)).toEqual(["payment_missing_at_provider"]);
    expect(await faultsAbout(h, already.passId)).toEqual(["refund_refused"]);
  });

  it("stores refund_needs_owner once for each of its four reasons, as each is recorded", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Read twice by ourRefundBecomes: still one fault.
    const needsAction = await ourRefundBecomes(h, "requires_action");
    // Refunds by someone else that do not cover it.
    const other = await bought(h);
    fake(h).addRefundRecord(other.paymentId ?? "", record({ amountCents: 5_000 }));
    await cancelWithRefund(h, other);
    // More than one refund that could be ours.
    const ambiguous = await bought(h);
    fake(h).refundAnswer = "lost";
    await cancelWithRefund(h, ambiguous);
    for (let i = 0; i < 2; i += 1) {
      fake(h).addRefundRecord(
        ambiguous.paymentId ?? "",
        record({ amountCents: 19_900, status: "pending", passId: ambiguous.passId }),
      );
    }
    await later(h, REFUND_READ_AFTER_MINUTES + 1);
    // A capture that is not what the pass recorded.
    fake(h).refundAnswer = "made";
    const short = await bought(h);
    const paid = fake(h).passPresent.get(short.sessionId);
    if (paid?.kind === "paid") {
      fake(h).passPresent.set(short.sessionId, { ...paid, capturedCents: 10_000 });
    }
    await cancelWithRefund(h, short);
    const owed = [needsAction, other, ambiguous, short];
    // The reads that follow, for days, store nothing more.
    await later(h, 3 * 24 * 60);
    const reasons = [];
    for (const who of owed) {
      reasons.push((await passRow(h, who.passId)).refundReason);
      expect(await faultsAbout(h, who.passId)).toEqual(["refund_needs_owner"]);
    }
    expect(reasons).toEqual([
      "requires_action",
      "found_other_refunds",
      "ambiguous_refunds",
      "mismatch",
    ]);
  });

  it("stores no fault for a refund stopped by hand, nor for one that went through", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const quiet: Bought[] = [
      await ourRefundBecomes(h, "canceled"),
      await ourRefundBecomes(h, "failed", { failure: "merchant_request" }),
      await ourRefundBecomes(h, "succeeded"),
    ];
    const reasons = [];
    for (const who of quiet) {
      reasons.push((await passRow(h, who.passId)).refundReason);
      expect(await faultsAbout(h, who.passId)).toEqual([]);
    }
    expect(reasons).toEqual(["stopped_by_hand", "stopped_by_hand", null]);
  });

  it("stores refund_refused alone for a charge already refunded whose reads then find refunds that do not cover it", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const already = await bought(h);
    vi.spyOn(fake(h), "refundPass").mockRejectedValueOnce(
      new PaymentsAlreadyRefunded("Stripe refused the refund", {
        status: 400,
        code: 4,
        stripeCode: "charge_already_refunded",
        readable: true,
      }),
    );
    await cancelWithRefund(h, already);
    expect((await passRow(h, already.passId)).refundReason).toBe("found_other_refunds");
    expect(await faultsAbout(h, already.passId)).toEqual(["refund_refused"]);
    // Someone else's refund that does not cover the payment, read for days: the same fact.
    fake(h).addRefundRecord(already.paymentId ?? "", record({ amountCents: 5_000 }));
    await later(h, 3 * 24 * 60);
    expect((await passRow(h, already.passId)).refundReason).toBe("found_other_refunds");
    expect(await faultsAbout(h, already.passId)).toEqual(["refund_refused"]);
  });

  it("stores the fault with its fact or neither: a fault that cannot be stored leaves the refund where it was, and the next housekeeping stores both", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const who = await bought(h);
    fake(h).refundAnswer = "down";
    await cancelWithRefund(h, who);
    await requestedAgo(h, who, 24 * 60 - 30);
    // The fault's own insert fails, in the fact's transaction.
    await systemRun(h.ambaron.db, async (tx) => {
      await tx.execute(
        sql.raw(`CREATE FUNCTION test_owner_faults_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'refused for a test'; END $$`),
      );
      await tx.execute(
        sql.raw(`CREATE TRIGGER test_owner_faults_refuse BEFORE INSERT ON owner_faults
  FOR EACH ROW EXECUTE FUNCTION test_owner_faults_refuse()`),
      );
    });
    expect((await later(h, 1)).refundDeadlines).toBe(0);
    expect((await passRow(h, who.passId)).refundState).toBe("requested");
    expect(await faultsAbout(h, who.passId)).toEqual([]);
    await systemRun(h.ambaron.db, async (tx) => {
      await tx.execute(sql.raw("DROP TRIGGER test_owner_faults_refuse ON owner_faults"));
      await tx.execute(sql.raw("DROP FUNCTION test_owner_faults_refuse()"));
    });
    expect((await later(h, 1)).refundDeadlines).toBe(1);
    expect(await passRow(h, who.passId)).toMatchObject({
      refundState: "needs_owner",
      refundReason: "unknown_after_a_day",
    });
    expect(await faultsAbout(h, who.passId)).toEqual(["refund_unknown_after_a_day"]);
  });
});

describe("texts about a pass the buyer did not ask for, and STOP", () => {
  const stop = (h: Harness, who: Bought) =>
    systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ unaskedOffAt: h.clock.now() })
        .where(eq(customers.id, who.customerId)),
    );

  it("keeps the pass's live text for a buyer who said STOP, and tells it at their next text without its promise", async () => {
    const h = harness(database, { script });
    let from = 0;
    const who = await bought(h, {}, async (buyer) => {
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .update(customers)
          .set({ unaskedOffAt: h.clock.now() })
          .where(eq(customers.id, buyer.customerId)),
      );
      from = h.messaging.bodies(buyer.phone).length;
    });
    // The offer is the buyer's answer and goes; the live text does not.
    const offered = h.messaging.bodies(who.phone).slice(from);
    expect(offered).toHaveLength(1);
    await later(h, 60);
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual(offered);
    await h.text(who.phone, "is it on?");
    const endsAt = (await passRow(h, who.passId)).endsAt ?? new Date(0);
    const told = passLiveCatchUpText(endsAt, "America/New_York", {
      PASS_PRICE_DOLLARS: 199,
      PASS_DAYS: 90,
    });
    expect(told).toMatch(/^Your Buying Pass is live until [A-Z][a-z]+ \d{1,2}\.$/);
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([
      ...offered,
      `${HELD_NOTICES_OPENING}\n${told}`,
      "hi",
    ]);
  });

  it("keeps the notice for a buyer who said STOP, and tells it once at their next text, before the model answers", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    await stop(h, who);
    const from = h.messaging.bodies(who.phone).length;
    await cancelWithRefund(h, who);
    await later(h, REFUND_READ_AFTER_MINUTES);
    expect((await passRow(h, who.passId)).refundState).toBe("gone_through");
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([]);
    await h.text(who.phone, "any news?");
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([
      `${HELD_NOTICES_OPENING}\n${refundGoneThroughText(19_900)}`,
      "hi",
    ]);
    await h.text(who.phone, "thanks");
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([
      `${HELD_NOTICES_OPENING}\n${refundGoneThroughText(19_900)}`,
      "hi",
      "hi",
    ]);
  });

  it("holds a notice through the buyer's quiet hours and sends it in the morning, unless the buyer writes first or it stops being true", async () => {
    const h = harness(database, { script });
    // 03:00 in New York.
    const sleeping = await bought(h);
    h.clock.advanceMinutes(17 * 60);
    const from = h.messaging.bodies(sleeping.phone).length;
    await cancelWithRefund(h, sleeping);
    await later(h, REFUND_READ_AFTER_MINUTES);
    expect(h.messaging.bodies(sleeping.phone).slice(from)).toEqual([]);
    await later(h, 6 * 60);
    expect(h.messaging.bodies(sleeping.phone).slice(from)).toEqual([refundGoneThroughText(19_900)]);
  });

  it("releases a notice waiting for the morning into the catch-up at the buyer's 3 a.m. message, and cancels its own text", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    h.clock.advanceMinutes(17 * 60);
    const from = h.messaging.bodies(who.phone).length;
    await cancelWithRefund(h, who);
    await later(h, REFUND_READ_AFTER_MINUTES);
    await h.text(who.phone, "can't sleep, any news?");
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([
      `${HELD_NOTICES_OPENING}\n${refundGoneThroughText(19_900)}`,
      "hi",
    ]);
    await later(h, 6 * 60);
    expect(h.messaging.bodies(who.phone).slice(from)).toHaveLength(2);
  });

  it("does not send a notice that is no longer true when its turn comes", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const who = await bought(h);
    h.clock.advanceMinutes(17 * 60);
    const from = h.messaging.bodies(who.phone).length;
    await cancelWithRefund(h, who);
    await later(h, REFUND_READ_AFTER_MINUTES);
    // Gone through by Stripe's record at night, then sent back by the bank before morning.
    const id = (await passRow(h, who.passId)).providerRefundId ?? "";
    fake(h).settleRefund(id, "failed");
    for (const held of fake(h).refundRecords.get(who.paymentId ?? "") ?? []) {
      held.failureReason = "lost_or_stolen_card";
    }
    await deliver(h, refundUpdated(who, id));
    await later(h, 6 * 60);
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([]);
    await h.text(who.phone, "hello");
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual(["hi"]);
  });

  it("tells the catch-up again when its text definitely failed, and at a START too", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    await stop(h, who);
    await cancelWithRefund(h, who);
    await later(h, REFUND_READ_AFTER_MINUTES);
    const from = h.messaging.bodies(who.phone).length;
    h.messaging.mode = "refuse";
    await h.text(who.phone, "hello?");
    h.messaging.mode = "ok";
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([]);
    await h.text(who.phone, "start");
    const told = h.messaging.bodies(who.phone).slice(from);
    expect(told[0]).toBe(`${HELD_NOTICES_OPENING}\n${refundGoneThroughText(19_900)}`);
    expect(told).toHaveLength(2);
  });

  it("keeps a notice the provider refused because the buyer opted out there, never sends it again by itself, and tells it once at their next text", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    // The provider holds an opt-out for the number that Ambaron's own switch does not know of.
    h.messaging.optOutAtProvider(who.phone);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const from = h.messaging.bodies(who.phone).length;
    await cancelWithRefund(h, who);
    await later(h, REFUND_READ_AFTER_MINUTES);
    expect((await passRow(h, who.passId)).refundState).toBe("gone_through");
    // The notice went to the provider once and was refused as a text to a buyer who opted out.
    const refused = () =>
      h.messaging.refusedAsOptedOut.filter((entry) => entry.message.to === who.phone);
    expect(refused().map((entry) => entry.message.body)).toEqual([refundGoneThroughText(19_900)]);
    const [notice] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ done: passNotices.done, status: actions.status })
        .from(passNotices)
        .innerJoin(actions, eq(actions.id, passNotices.actionId))
        .where(
          and(eq(passNotices.passId, who.passId), eq(passNotices.kind, "refund_gone_through")),
        ),
    );
    expect(notice).toEqual({ done: null, status: "failed" });
    // Housekeeping does not offer it again by itself, however long the buyer stays silent.
    await later(h, 60);
    await later(h, 24 * 60);
    expect(refused()).toHaveLength(1);
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([]);
    // The buyer's next text lifts the provider's block: the catch-up tells it, before the model.
    await h.text(who.phone, "any news?");
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([
      `${HELD_NOTICES_OPENING}\n${refundGoneThroughText(19_900)}`,
      "hi",
    ]);
    // Told once: the next text has no catch-up.
    await h.text(who.phone, "thanks");
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([
      `${HELD_NOTICES_OPENING}\n${refundGoneThroughText(19_900)}`,
      "hi",
      "hi",
    ]);
    expect(refused()).toHaveLength(1);
  });

  describe("and pacing by the texting provider's word, as newsWaitsOnPacing says", () => {
    /** The provider's word on the buyer's chat as stored, and a stretch of pacing from `since`. */
    const setHealth = (
      h: Harness,
      customerId: string,
      status: ProviderHealth,
      since: Date | null,
    ) =>
      systemRun(h.ambaron.db, (tx) =>
        tx
          .update(conversations)
          .set({ providerHealth: status, providerHealthAt: h.clock.now(), pacedSince: since })
          .where(eq(conversations.customerId, customerId)),
      );

    /** A stretch that began now, with one alert since it began: the ladder says wait. */
    async function stretchOnWait(h: Harness, customerId: string, status: ProviderHealth) {
      h.clock.advanceMinutes(10);
      const began = h.clock.now();
      h.clock.advanceMinutes(10);
      await systemRun(h.ambaron.db, async (tx) => {
        const conversationId = await ensureCustomerConversation(tx, customerId);
        const at = new Date(began.getTime() + 60_000);
        await tx.insert(actions).values({
          customerId,
          kind: "message.send",
          idempotencyKey: `alert-${Math.random()}`,
          payload: { conversationId, body: "An alert.", notice: true, unasked: true },
          status: "sent",
          sentAt: at,
          createdAt: at,
          policyReason: allowMessageToCustomer().reason,
        });
      });
      await setHealth(h, customerId, status, began);
      expect((await ladder(h, customerId)).state, status).toBe("wait");
    }

    const ladder = (h: Harness, customerId: string) =>
      systemRun(h.ambaron.db, (tx) =>
        pacingNow(tx, { customerId, timezone: "America/New_York", now: h.clock.now() }),
      );

    const liveText = async (h: Harness, who: Bought) =>
      passLiveText((await passRow(h, who.passId)).endsAt ?? new Date(0), "America/New_York", {
        PASS_PRICE_DOLLARS: 199,
        PASS_DAYS: 90,
      });

    const liveCatchUp = async (h: Harness, who: Bought) =>
      passLiveCatchUpText(
        (await passRow(h, who.passId)).endsAt ?? new Date(0),
        "America/New_York",
        {
          PASS_PRICE_DOLLARS: 199,
          PASS_DAYS: 90,
        },
      );

    it("sends the live text on a healthy or an at-risk status in the middle of a stretch, and the ladder does not count it", async () => {
      for (const status of ["healthy", "at_risk"] as const) {
        const h = harness(database, { script });
        let from = 0;
        const who = await bought(h, {}, async (buyer) => {
          await stretchOnWait(h, buyer.customerId, status);
          from = h.messaging.bodies(buyer.phone).length;
        });
        expect(h.messaging.bodies(who.phone).slice(from).at(-1), status).toBe(
          await liveText(h, who),
        );
        // A payment's confirmation is not an unasked text (piece 9): the stretch has counted only
        // the alert, so the ladder still waits.
        expect((await ladder(h, who.customerId)).state, status).toBe("wait");
      }
    });

    it("keeps the live text unrecorded on a stored critical or opted_out status, and tells it once at the buyer's next text", async () => {
      for (const status of ["critical", "opted_out"] as const) {
        const h = harness(database, { script });
        let from = 0;
        const who = await bought(h, {}, async (buyer) => {
          await setHealth(h, buyer.customerId, status, null);
          from = h.messaging.bodies(buyer.phone).length;
        });
        // The offer is the buyer's answer and goes; the live text is kept, not recorded.
        const offered = h.messaging.bodies(who.phone).slice(from);
        expect(offered, status).toHaveLength(1);
        const [kept] = await systemRun(h.ambaron.db, (tx) =>
          tx
            .select({ actionId: passNotices.actionId, done: passNotices.done })
            .from(passNotices)
            .where(and(eq(passNotices.passId, who.passId), eq(passNotices.kind, "pass_live"))),
        );
        expect(kept, status).toEqual({ actionId: null, done: null });
        await later(h, 60);
        expect(h.messaging.bodies(who.phone).slice(from), status).toEqual(offered);
        await h.text(who.phone, "is it on?");
        await h.text(who.phone, "ok");
        expect(h.messaging.bodies(who.phone).slice(from), status).toEqual([
          ...offered,
          `${HELD_NOTICES_OPENING}\n${await liveCatchUp(h, who)}`,
          "hi",
          "hi",
        ]);
      }
    });

    it("sends a notice about money on a healthy or an at-risk status in the middle of a stretch, outside the ladder's count", async () => {
      for (const status of ["healthy", "at_risk"] as const) {
        const h = harness(database, { script });
        const who = await bought(h);
        await stretchOnWait(h, who.customerId, status);
        const from = h.messaging.bodies(who.phone).length;
        await cancelWithRefund(h, who);
        await later(h, REFUND_READ_AFTER_MINUTES);
        expect(h.messaging.bodies(who.phone).slice(from), status).toEqual([
          refundGoneThroughText(19_900),
        ]);
        // Its tags are unchanged: not unasked, so the ladder does not count it.
        expect((await ladder(h, who.customerId)).state, status).toBe("wait");
      }
    });

    it("keeps a notice about money on a stored critical or opted_out status, as for STOP, and tells it once at the buyer's next text", async () => {
      for (const status of ["critical", "opted_out"] as const) {
        const h = harness(database, { script });
        const who = await bought(h);
        await setHealth(h, who.customerId, status, null);
        const from = h.messaging.bodies(who.phone).length;
        await cancelWithRefund(h, who);
        await later(h, REFUND_READ_AFTER_MINUTES);
        expect((await passRow(h, who.passId)).refundState, status).toBe("gone_through");
        const [notice] = await systemRun(h.ambaron.db, (tx) =>
          tx
            .select({ done: passNotices.done, status: actions.status, error: actions.error })
            .from(passNotices)
            .innerJoin(actions, eq(actions.id, passNotices.actionId))
            .where(
              and(eq(passNotices.passId, who.passId), eq(passNotices.kind, "refund_gone_through")),
            ),
        );
        expect(notice, status).toEqual({ done: null, status: "failed", error: MONEY_NOTICE_PACED });
        await later(h, 24 * 60);
        expect(h.messaging.bodies(who.phone).slice(from), status).toEqual([]);
        await h.text(who.phone, "any news?");
        await h.text(who.phone, "thanks");
        expect(h.messaging.bodies(who.phone).slice(from), status).toEqual([
          `${HELD_NOTICES_OPENING}\n${refundGoneThroughText(19_900)}`,
          "hi",
          "hi",
        ]);
      }
    });
  });

  it("words the failure-of-ours apology for a STOP buyer with no promise of a later text", () => {
    expect(outreachFailureText(19_900, false)).toBe(
      "I couldn't reach dealers for you because of a problem on my side, so I've cancelled your Buying Pass and started a full refund of your $199. I'll text you when it has gone through.",
    );
    expect(outreachFailureText(19_900, true)).toBe(
      "I couldn't reach dealers for you because of a problem on my side, so I've cancelled your Buying Pass and started a full refund of your $199.",
    );
  });
});

describe("the Stripe adapter's refund", () => {
  type Sent = { url: string; init: RequestInit };
  const adapter = (answers: [number, unknown][], sent: Sent[]) =>
    new StripePayments({
      secretKey: "sk_test_refunds",
      planPrices: [{ id: "price_Small1", plan: "owner_small", term: "quarter" }],
      pricePass: "price_Pass1",
      returnUrl: "https://ambaron.test",
      fetch: (async (url: string, init: RequestInit) => {
        sent.push({ url, init });
        const [status, body] = answers.shift() ?? [500, {}];
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch,
    });
  const passId = "11111111-2222-4333-8444-555555555555";
  const input = {
    providerPaymentId: "pi_Paid1",
    idempotencyKey: "a".repeat(40),
    passId,
    amountCents: 19_900,
  };
  const created = 1_796_000_000;
  const refund = (over: Record<string, unknown> = {}) => ({
    id: "re_1",
    object: "refund",
    payment_intent: "pi_Paid1",
    amount: 19_900,
    status: "pending",
    metadata: { ambaron_pass: passId },
    pending_reason: "processing",
    failure_reason: null,
    created,
    ...over,
  });

  it("refunds the payment by its id, for the amount given, under our key, with our pass in its metadata, and reads Stripe's record of it", async () => {
    const sent: Sent[] = [];
    expect(await adapter([[200, refund()]], sent).refundPass(input)).toEqual({
      id: "re_1",
      amountCents: 19_900,
      status: "pending",
      passId,
      pendingReason: "processing",
      failureReason: null,
      createdAt: new Date(created * 1000),
    });
    expect(sent[0]?.url).toBe("https://api.stripe.com/v1/refunds");
    expect(sent[0]?.init.body).toBe(
      `payment_intent=pi_Paid1&metadata%5Bambaron_pass%5D=${passId}&amount=19900`,
    );
    expect((sent[0]?.init.headers as Record<string, string> | undefined)?.["Idempotency-Key"]).toBe(
      input.idempotencyKey,
    );
    // No request leaves without a whole amount above zero.
    for (const amountCents of [0, -1, 1.5]) {
      const none: Sent[] = [];
      await expect(adapter([], none).refundPass({ ...input, amountCents })).rejects.toThrow(
        PaymentsRefused,
      );
      expect(none).toEqual([]);
    }
  });

  it("reads a refusal only from a readable error of Stripe's shape, already refunded apart, and anything else as not known", async () => {
    await expect(
      adapter(
        [[400, { error: { type: "invalid_request_error", code: "charge_already_refunded" } }]],
        [],
      ).refundPass(input),
    ).rejects.toThrow(PaymentsAlreadyRefunded);
    for (const answer of [
      [400, { error: { type: "invalid_request_error", code: "charge_disputed" } }],
      [402, { error: { type: "card_error" } }],
      [404, { error: { type: "invalid_request_error", code: "resource_missing" } }],
    ] as [number, unknown][]) {
      await expect(adapter([answer], []).refundPass(input), JSON.stringify(answer)).rejects.toThrow(
        PaymentsRefused,
      );
    }
    for (const answer of [
      [400, "not json at all"],
      [400, { nothing: true }],
      [500, { error: { type: "api_error" } }],
      [409, { error: { type: "idempotency_error", code: "idempotency_key_in_use" } }],
      [429, { error: { type: "rate_limit_error" } }],
      [200, refund({ payment_intent: "pi_Other" })],
      [200, refund({ created: undefined })],
      [200, { nothing: true }],
    ] as [number, unknown][]) {
      const error = await adapter([answer], [])
        .refundPass(input)
        .catch((caught: unknown) => caught);
      expect(error, JSON.stringify(answer)).toBeInstanceOf(PaymentsError);
      expect(error, JSON.stringify(answer)).not.toBeInstanceOf(PaymentsRefused);
    }
  });

  it("lists the payment's refunds with when each was made, and refuses a list that says it has more or names another payment", async () => {
    const sent: Sent[] = [];
    expect(
      await adapter(
        [[200, { object: "list", data: [refund({ status: "succeeded" })], has_more: false }]],
        sent,
      ).listRefunds({ providerPaymentId: "pi_Paid1" }),
    ).toEqual([
      expect.objectContaining({
        id: "re_1",
        status: "succeeded",
        passId,
        createdAt: new Date(created * 1000),
      }),
    ]);
    expect(sent[0]?.url).toBe(
      "https://api.stripe.com/v1/refunds?payment_intent=pi_Paid1&limit=100",
    );
    for (const body of [
      { data: [], has_more: true },
      { data: [refund({ payment_intent: "pi_Other" })], has_more: false },
    ]) {
      await expect(
        adapter([[200, body]], []).listRefunds({ providerPaymentId: "pi_Paid1" }),
      ).rejects.toThrow("could not be read");
    }
  });
});
