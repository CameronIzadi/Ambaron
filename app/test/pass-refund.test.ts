// A Buying Pass's one refund (docs/pass.md, rule 12, and the outcomes table there): a stored
// obligation from the moment it is decided; one request under one idempotency key made from the
// pass, sent only after the payment's present state has been read; an outcome that is not known
// found out by reading the payment's refunds at Stripe and never retried blind; every refusal and
// later outcome handled for its reason; and money notices that are unasked texts, kept for a
// buyer who said STOP and told at their next text.

import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer, allowPassRefund } from "../src/agent/policy.js";
import {
  openRefund,
  REFUND_ASK_MINUTES,
  REFUND_READ_AFTER_MINUTES,
} from "../src/billing/pass-refund-store.js";
import { endLivePass, passRefundProviderKey } from "../src/billing/pass-store.js";
import {
  HELD_NOTICES_OPENING,
  outreachFailureText,
  PASS_DISPUTED_TEXT,
  refundGoneThroughText,
} from "../src/billing/pass-wording.js";
import {
  PaymentsAlreadyRefunded,
  PaymentsError,
  PaymentsRefused,
} from "../src/billing/payments.js";
import { StripePayments } from "../src/billing/stripe.js";
import type { Database } from "../src/db/client.js";
import { lockCustomer } from "../src/db/queries.js";
import { actions, customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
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

describe("a pass's one refund", () => {
  it("is one request under a key made from the pass, sent after the payment is read, and a text tells the buyer once it has gone through", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    const from = h.messaging.bodies(who.phone).length;
    await cancelWithRefund(h, who);
    expect(fake(h).refunds).toEqual([
      expect.objectContaining({
        providerPaymentId: who.paymentId,
        idempotencyKey: passRefundProviderKey(who.passId),
        passId: who.passId,
        amountCents: undefined,
      }),
    ]);
    // Stripe answered succeeded; its own record is read at the next ask, a while later, and settles it.
    await later(h, REFUND_READ_AFTER_MINUTES);
    expect(await passRow(h, who.passId)).toMatchObject({
      refundState: "gone_through",
      providerRefundStatus: "succeeded",
      refundAmountCents: 19_900,
    });
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([refundGoneThroughText(19_900)]);
    expect(refundGoneThroughText(19_900)).toBe(
      "Your $199 refund has gone through. Banks usually take 5 to 10 business days to show it.",
    );
    await later(h, 3 * 24 * 60);
    expect(fake(h).refunds).toHaveLength(1);
    // One refund action, sent, naming the pass and its case and nothing more.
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
    await later(h, 1);
    expect((await passRow(h, who.passId)).refundState).toBe("requested");
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([]);
    const id = (await passRow(h, who.passId)).providerRefundId ?? "";
    fake(h).settleRefund(id, "succeeded");
    await deliver(h, {
      id: eventId(),
      type: "refund.updated",
      data: { object: { id, object: "refund", payment_intent: who.paymentId } },
    });
    expect((await passRow(h, who.passId)).refundState).toBe("gone_through");
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([refundGoneThroughText(19_900)]);
    expect(fake(h).refunds).toHaveLength(1);
  });

  it("finds out an outcome that is not known by reading the refunds, and never makes a second refund", async () => {
    const h = harness(database, { script });
    // Made at Stripe, and the answer lost.
    const lost = await bought(h);
    fake(h).refundAnswer = "lost";
    await cancelWithRefund(h, lost);
    await later(h, 11);
    expect(await passRow(h, lost.passId)).toMatchObject({ refundState: "gone_through" });
    expect(fake(h).refunds.filter((r) => r.providerPaymentId === lost.paymentId)).toHaveLength(1);
    // Nothing made at Stripe: after the wait the same keyed request is the same refund.
    const down = await bought(h);
    fake(h).refundAnswer = "down";
    await cancelWithRefund(h, down);
    await later(h, 5);
    expect(fake(h).refunds.filter((r) => r.providerPaymentId === down.paymentId)).toHaveLength(1);
    fake(h).refundAnswer = "made";
    await later(h, 11);
    const asked = fake(h).refunds.filter((r) => r.providerPaymentId === down.paymentId);
    expect(asked.map((r) => r.idempotencyKey)).toEqual([
      passRefundProviderKey(down.passId),
      passRefundProviderKey(down.passId),
    ]);
    await later(h, REFUND_READ_AFTER_MINUTES);
    expect((await passRow(h, down.passId)).refundState).toBe("gone_through");
    expect(fake(h).refundRecords.get(down.paymentId ?? "")).toHaveLength(1);
  });

  it("hands a refusal with a reason to the owner, logs it once, and never sends it again", async () => {
    const h = harness(database, { script });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const who = await bought(h);
    fake(h).refundAnswer = "refused";
    await cancelWithRefund(h, who);
    await later(h, 24 * 60);
    await later(h, 24 * 60);
    expect(fake(h).refunds).toHaveLength(1);
    expect(await passRow(h, who.passId)).toMatchObject({
      refundState: "needs_owner",
      refundReason: "refused",
    });
    expect(
      error.mock.calls.filter((c) => String(c[0]).includes(`(pass ${who.passId})`)),
    ).toHaveLength(1);
  });

  it("sends no refund on a disputed payment or one already refunded at Stripe, and says so once", async () => {
    const h = harness(database, { script });
    const disputed = await bought(h);
    const state = fake(h).passPresent.get(disputed.sessionId);
    if (state?.kind === "paid") {
      fake(h).passPresent.set(disputed.sessionId, { ...state, disputed: true });
    }
    const from = h.messaging.bodies(disputed.phone).length;
    await cancelWithRefund(h, disputed);
    expect(fake(h).refunds).toEqual([]);
    expect(await passRow(h, disputed.passId)).toMatchObject({
      refundState: "stopped",
      refundReason: "disputed",
    });
    expect(h.messaging.bodies(disputed.phone).slice(from)).toEqual([PASS_DISPUTED_TEXT]);
    const elsewhere = await bought(h);
    fake(h).addRefundRecord(elsewhere.paymentId ?? "", {
      id: "re_hand1",
      amountCents: 19_900,
      status: "succeeded",
      passId: null,
      pendingReason: null,
      failureReason: null,
    });
    await cancelWithRefund(h, elsewhere);
    expect(fake(h).refunds).toEqual([]);
    expect((await passRow(h, elsewhere.passId)).refundReason).toBe("refunded_elsewhere");
  });

  it("refunds what is left after someone refunded part, once, with that amount", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    fake(h).addRefundRecord(who.paymentId ?? "", {
      id: "re_part1",
      amountCents: 5_000,
      status: "succeeded",
      passId: null,
      pendingReason: null,
      failureReason: null,
    });
    // The pass hears of the partial refund before the cancel is decided.
    await deliver(h, {
      id: eventId(),
      type: "charge.refunded",
      data: { object: { id: "ch_1", object: "charge", payment_intent: who.paymentId } },
    });
    await cancelWithRefund(h, who);
    expect(fake(h).refunds).toEqual([expect.objectContaining({ amountCents: 14_900 })]);
    await later(h, REFUND_READ_AFTER_MINUTES);
    expect(await passRow(h, who.passId)).toMatchObject({
      refundState: "gone_through",
      refundAmountCents: 14_900,
    });
  });

  it("lists a refund Stripe holds for a short balance, and one the bank returned, for the owner, with no buyer text for the return", async () => {
    const h = harness(database, { script });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const short = await bought(h);
    fake(h).refundAnswer = "pending";
    await cancelWithRefund(h, short);
    const shortId = (await passRow(h, short.passId)).providerRefundId ?? "";
    for (const record of fake(h).refundRecords.get(short.paymentId ?? "") ?? []) {
      record.pendingReason = "insufficient_funds";
    }
    await later(h, 7 * 60);
    expect(await passRow(h, short.passId)).toMatchObject({
      refundState: "needs_owner",
      refundReason: "balance_short",
      providerRefundId: shortId,
    });
    const returned = await bought(h);
    fake(h).refundAnswer = "made";
    await cancelWithRefund(h, returned);
    await later(h, REFUND_READ_AFTER_MINUTES);
    const from = h.messaging.bodies(returned.phone).length;
    const id = (await passRow(h, returned.passId)).providerRefundId ?? "";
    fake(h).settleRefund(id, "failed");
    for (const record of fake(h).refundRecords.get(returned.paymentId ?? "") ?? []) {
      record.failureReason = "expired_or_canceled_card";
    }
    await deliver(h, {
      id: eventId(),
      type: "refund.failed",
      data: { object: { id, object: "refund", payment_intent: returned.paymentId } },
    });
    // Gone through was recorded first; Stripe's later word that it failed unmakes it: the bank
    // sent it back, it is the owner's, and no text goes to the buyer until Cameron approves one.
    expect(await passRow(h, returned.passId)).toMatchObject({
      providerRefundStatus: "failed",
      refundState: "needs_owner",
      refundReason: "returned",
    });
    expect(h.messaging.bodies(returned.phone).slice(from)).toEqual([]);
    // A pending refund the balance never covered fails after 45 days: still the owner's, as a
    // short balance, not a return.
    const neverCovered = await bought(h);
    fake(h).refundAnswer = "pending";
    await cancelWithRefund(h, neverCovered);
    const pendingId = (await passRow(h, neverCovered.passId)).providerRefundId ?? "";
    fake(h).settleRefund(pendingId, "failed");
    for (const record of fake(h).refundRecords.get(neverCovered.paymentId ?? "") ?? []) {
      record.failureReason = "insufficient_funds";
    }
    await deliver(h, {
      id: eventId(),
      type: "refund.failed",
      data: { object: { id: pendingId, object: "refund", payment_intent: neverCovered.paymentId } },
    });
    expect(await passRow(h, neverCovered.passId)).toMatchObject({
      refundState: "needs_owner",
      refundReason: "balance_short",
    });
    expect(
      fake(h).refunds.filter((r) => r.providerPaymentId === neverCovered.paymentId),
    ).toHaveLength(1);
  });

  it("sends the same keyed request again when the first expired unsent, and Stripe makes one refund", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    // The first send is recorded and not dispatched, as if the worker stopped there.
    const dispatch = h.ambaron.outbox.dispatch.bind(h.ambaron.outbox);
    const held = vi
      .spyOn(h.ambaron.outbox, "dispatch")
      .mockImplementation(async (scope, actionId) => {
        const [row] = await systemRun(h.ambaron.db, (tx) =>
          tx.select({ kind: actions.kind }).from(actions).where(eq(actions.id, actionId)),
        );
        return row?.kind === "refund.make" ? { status: "skipped" } : dispatch(scope, actionId);
      });
    await cancelWithRefund(h, who);
    held.mockRestore();
    expect(fake(h).refunds).toEqual([]);
    // Six hours unsent: the outbox's sweep ends it unsent, and nothing reached Stripe.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(actions)
        .set({ updatedAt: new Date(h.clock.now().getTime() - 7 * 3_600_000) })
        .where(and(eq(actions.customerId, who.customerId), eq(actions.kind, "refund.make"))),
    );
    await later(h, 1);
    expect((await refundSends(h, who.customerId)).map((row) => row.status)).toEqual(["failed"]);
    // Asked again: Stripe shows none, so the same keyed request goes once more, inside the day.
    await later(h, REFUND_ASK_MINUTES);
    expect(fake(h).refunds.map((entry) => entry.idempotencyKey)).toEqual([
      passRefundProviderKey(who.passId),
    ]);
    await later(h, REFUND_READ_AFTER_MINUTES + 1);
    expect((await passRow(h, who.passId)).refundState).toBe("gone_through");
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
    const record = (kind: "refund.make" | "message.send", grant = allowMessageToCustomer()) =>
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
    await expect(record("refund.make")).rejects.toThrow(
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
    await expect(record("message.send", refundGrant)).rejects.toThrow(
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

describe("money notices and STOP", () => {
  it("keeps a money notice for a buyer who said STOP, and tells it once at their next text, before the model answers", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ unaskedOffAt: h.clock.now() })
        .where(eq(customers.id, who.customerId)),
    );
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

  it("holds a money notice through the buyer's quiet hours and sends it in the morning", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    // 03:00 in New York.
    h.clock.advanceMinutes(17 * 60);
    const from = h.messaging.bodies(who.phone).length;
    await cancelWithRefund(h, who);
    await later(h, REFUND_READ_AFTER_MINUTES);
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([]);
    await later(h, 6 * 60);
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([refundGoneThroughText(19_900)]);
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
      pricePlus: "price_Plus1",
      pricePass: "price_Pass1",
      returnUrl: "https://ambaron.test",
      fetch: (async (url: string, init: RequestInit) => {
        sent.push({ url, init });
        const [status, body] = answers.shift() ?? [500, {}];
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch,
    });
  const passId = "11111111-2222-4333-8444-555555555555";
  const input = { providerPaymentId: "pi_Paid1", idempotencyKey: "a".repeat(40), passId };
  const refund = (over: Record<string, unknown> = {}) => ({
    id: "re_1",
    object: "refund",
    payment_intent: "pi_Paid1",
    amount: 19_900,
    status: "pending",
    metadata: { ambaron_pass: passId },
    pending_reason: "processing",
    failure_reason: null,
    ...over,
  });

  it("refunds the payment by its id, under our key, with our pass in its metadata, and reads Stripe's record of it", async () => {
    const sent: Sent[] = [];
    expect(await adapter([[200, refund()]], sent).refundPass(input)).toEqual({
      id: "re_1",
      amountCents: 19_900,
      status: "pending",
      passId,
      pendingReason: "processing",
      failureReason: null,
    });
    expect(sent[0]?.url).toBe("https://api.stripe.com/v1/refunds");
    expect(sent[0]?.init.body).toBe(`payment_intent=pi_Paid1&metadata%5Bambaron_pass%5D=${passId}`);
    expect((sent[0]?.init.headers as Record<string, string> | undefined)?.["Idempotency-Key"]).toBe(
      input.idempotencyKey,
    );
    const partial: Sent[] = [];
    await adapter([[200, refund({ amount: 5_000 })]], partial).refundPass({
      ...input,
      amountCents: 5_000,
    });
    expect(String(partial[0]?.init.body)).toContain("amount=5000");
  });

  it("reads a refusal only from a readable error of Stripe's shape, already refunded apart, and anything else as not known", async () => {
    await expect(
      adapter(
        [[400, { error: { type: "invalid_request_error", code: "charge_already_refunded" } }]],
        [],
      ).refundPass(input),
    ).rejects.toThrow(PaymentsAlreadyRefunded);
    for (const answer of [
      [400, { error: { type: "invalid_request_error", code: "refund_disputed_payment" } }],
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
      [200, { nothing: true }],
    ] as [number, unknown][]) {
      const error = await adapter([answer], [])
        .refundPass(input)
        .catch((caught: unknown) => caught);
      expect(error, JSON.stringify(answer)).toBeInstanceOf(PaymentsError);
      expect(error, JSON.stringify(answer)).not.toBeInstanceOf(PaymentsRefused);
    }
  });

  it("lists the payment's refunds, and refuses a list that says it has more or names another payment", async () => {
    const sent: Sent[] = [];
    expect(
      await adapter(
        [[200, { object: "list", data: [refund({ status: "succeeded" })], has_more: false }]],
        sent,
      ).listRefunds({ providerPaymentId: "pi_Paid1" }),
    ).toEqual([expect.objectContaining({ id: "re_1", status: "succeeded", passId })]);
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
