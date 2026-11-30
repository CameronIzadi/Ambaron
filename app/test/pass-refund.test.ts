// A refund of a Buying Pass's payment (docs/pass.md, "Refunds"): an action recorded before it is
// sent, with a grant only policy makes; one on its way at a time; an unknown outcome never sent
// again and settled by the provider's own word; a new attempt only after the provider says the
// payment is still whole, a day apart and PASS_REFUND_ATTEMPTS at most; and no call at all for a
// pass that took no money.

import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowMessageToCustomer, allowPassRefund } from "../src/agent/policy.js";
import {
  endLivePass,
  type OurRefundCase,
  passRefundKey,
  recordPassRefund,
} from "../src/billing/pass-store.js";
import { PaymentsError, PaymentsRefused } from "../src/billing/payments.js";
import { StripePayments } from "../src/billing/stripe.js";
import type { Database } from "../src/db/client.js";
import { lockCustomer } from "../src/db/queries.js";
import { actions } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { type Buyer, bought, fake, passRow } from "./pass-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
  vi.restoreAllMocks();
});

/** Ends the buyer's pass as refunded for the case, records the refund and sends it. */
async function endWithRefund(
  h: Harness,
  who: Buyer & { passId: string },
  refundCase: OurRefundCase = "cancel_before_outreach",
) {
  const refund = await systemRun(h.ambaron.db, async (tx) => {
    await lockCustomer(tx, who.customerId);
    expect(
      await endLivePass(tx, {
        passId: who.passId,
        customerId: who.customerId,
        reason: "refunded",
        refundCase,
      }),
    ).toBe(true);
    return recordPassRefund(tx, h.ambaron.outbox, {
      passId: who.passId,
      customerId: who.customerId,
      refundCase,
      attemptsBefore: 0,
      settings: h.ambaron.config,
      now: h.clock.now(),
    });
  });
  const sent = refund ? await h.ambaron.outbox.dispatch(who.scope, refund.id) : undefined;
  return { refund, sent };
}

async function refundActions(h: Harness, customerId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ key: actions.idempotencyKey, status: actions.status, payload: actions.payload })
      .from(actions)
      .where(and(eq(actions.customerId, customerId), eq(actions.kind, "refund.make")))
      .orderBy(actions.createdAt),
  );
}

/** Moves the clock past the time the pass is owed an ask, and runs housekeeping. */
async function askAgain(h: Harness, minutes = 16) {
  h.clock.advanceMinutes(minutes);
  return h.ambaron.housekeeping();
}

describe("a refund of a pass", () => {
  it("is recorded with the pass and the case only, sent once under its own key, and recorded as made once the provider says the payment is refunded in full", async () => {
    const h = harness(database);
    const who = await bought(h);
    const { refund, sent } = await endWithRefund(h, who);
    expect(refund?.payload).toEqual({ passId: who.passId, case: "cancel_before_outreach" });
    expect(sent?.status).toBe("sent");
    expect(fake(h).refunds).toEqual([
      expect.objectContaining({
        providerPaymentId: who.paymentId,
        idempotencyKey: passRefundKey(who.passId, 1),
      }),
    ]);
    expect(await passRow(h, who.passId)).toMatchObject({
      status: "ended",
      endReason: "refunded",
      refundCase: "cancel_before_outreach",
      refundAttempts: 1,
      refundMadeAt: null,
    });
    await askAgain(h);
    const settled = await passRow(h, who.passId);
    expect(settled.refundMadeAt).toBeInstanceOf(Date);
    expect(settled.refundedCents).toBe(19_900);
    expect(settled.reconcileDueAt).toBeNull();
    // Nothing more is ever asked or refunded.
    await askAgain(h, 3 * 24 * 60);
    expect(fake(h).refunds).toHaveLength(1);
    expect(await refundActions(h, who.customerId)).toHaveLength(1);
  });

  it("records nothing a second time: a second caller that found no attempt adds no refund once one is recorded", async () => {
    const h = harness(database);
    const who = await bought(h);
    await endWithRefund(h, who);
    const again = await systemRun(h.ambaron.db, (tx) =>
      recordPassRefund(tx, h.ambaron.outbox, {
        passId: who.passId,
        customerId: who.customerId,
        refundCase: "cancel_before_outreach",
        attemptsBefore: 0,
        settings: h.ambaron.config,
        now: h.clock.now(),
      }),
    );
    expect(again).toBeUndefined();
    // Nor for the other case, which is not the pass's.
    const other = await systemRun(h.ambaron.db, (tx) =>
      recordPassRefund(tx, h.ambaron.outbox, {
        passId: who.passId,
        customerId: who.customerId,
        refundCase: "our_failure",
        attemptsBefore: 1,
        settings: h.ambaron.config,
        now: h.clock.now(),
      }),
    );
    expect(other).toBeUndefined();
    expect(fake(h).refunds).toHaveLength(1);
    expect(await refundActions(h, who.customerId)).toHaveLength(1);
  });

  it("is never sent again after an unknown outcome, is settled by the provider's word, and needs no second attempt when the provider says it went through", async () => {
    const h = harness(database);
    const who = await bought(h);
    fake(h).refundAnswer = "lost";
    const { sent } = await endWithRefund(h, who);
    expect(sent?.status).toBe("unknown");
    // The outbox's sweeps send nothing again.
    await h.ambaron.housekeeping();
    expect(fake(h).refunds).toHaveLength(1);
    await askAgain(h);
    expect((await passRow(h, who.passId)).refundMadeAt).toBeInstanceOf(Date);
    await askAgain(h, 2 * 24 * 60);
    expect(fake(h).refunds).toHaveLength(1);
    expect((await refundActions(h, who.customerId)).map((row) => row.status)).toEqual(["unknown"]);
  });

  it("makes a new attempt only once the provider says the payment is still whole, a day apart, and PASS_REFUND_ATTEMPTS at most, then logs one fixed line", async () => {
    const h = harness(database);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const who = await bought(h);
    fake(h).refundAnswer = "down";
    await endWithRefund(h, who);
    // Asked within the day: whole, and no new attempt yet.
    await askAgain(h);
    expect(fake(h).refunds).toHaveLength(1);
    fake(h).refundAnswer = "refused";
    for (let attempt = 2; attempt <= 3; attempt += 1) {
      await askAgain(h, 24 * 60);
      expect(fake(h).refunds.map((entry) => entry.idempotencyKey)).toContain(
        passRefundKey(who.passId, attempt),
      );
    }
    expect((await refundActions(h, who.customerId)).map((row) => row.status)).toEqual([
      "unknown",
      "failed",
      "failed",
    ]);
    expect((await passRow(h, who.passId)).refundAttempts).toBe(3);
    await askAgain(h, 24 * 60);
    await askAgain(h, 24 * 60);
    expect(fake(h).refunds).toHaveLength(3);
    expect(error.mock.calls.map((call) => String(call[0]))).toContain(
      `pass: the provider still says a pass's payment is whole after every refund attempt, so it needs a refund by hand (pass ${who.passId})`,
    );
    expect((await passRow(h, who.passId)).reconcileDueAt).toBeNull();
  });

  it("makes no call for a pass a 100%-off code made free, and records the decision as settled", async () => {
    const h = harness(database);
    const who = await bought(h, {
      amountPaidCents: 0,
      providerPaymentId: null,
      promotionCode: "X",
    });
    const { refund } = await endWithRefund(h, who);
    expect(refund).toBeUndefined();
    expect(fake(h).refunds).toEqual([]);
    expect(await passRow(h, who.passId)).toMatchObject({
      refundCase: "cancel_before_outreach",
      refundAttempts: 0,
    });
    expect((await passRow(h, who.passId)).refundMadeAt).toBeInstanceOf(Date);
  });

  it("is recorded as approved only with its own grant, and that grant approves nothing else", async () => {
    const h = harness(database);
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
    const refundGrant = allowPassRefund({
      refundCase: "our_failure",
      passEnded: true,
      refundMade: false,
      refundInFlight: false,
      attemptsLeft: true,
    });
    expect(refundGrant).toBeDefined();
    await expect(record("message.send", refundGrant)).rejects.toThrow(
      "a refund is recorded as approved only with its own grant",
    );
    // Policy grants none for a live pass, one made or on its way, or with no attempt left.
    for (const facts of [
      { passEnded: false },
      { refundMade: true },
      { refundInFlight: true },
      { attemptsLeft: false },
      { refundCase: undefined },
    ]) {
      expect(
        allowPassRefund({
          refundCase: "our_failure",
          passEnded: true,
          refundMade: false,
          refundInFlight: false,
          attemptsLeft: true,
          ...facts,
        }),
        JSON.stringify(facts),
      ).toBeUndefined();
    }
  });

  it("refunds only the pass's own stored payment, never a live pass's, and fails before asking when the pass has no refund owed", async () => {
    const h = harness(database);
    const who = await bought(h);
    // A refund action for a live pass, written by the owner past policy for this test.
    const refunder = h.ambaron.outbox;
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .insert(actions)
        .values({
          customerId: who.customerId,
          kind: "refund.make",
          idempotencyKey: passRefundKey(who.passId, 9),
          payload: { passId: who.passId, case: "cancel_before_outreach" },
          status: "approved",
          policyReason: "for a test",
        })
        .returning({ id: actions.id }),
    );
    const result = await refunder.dispatch(who.scope, row?.id ?? "");
    expect(result).toMatchObject({ status: "failed", error: "the pass has no refund to make" });
    expect(fake(h).refunds).toEqual([]);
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
  const input = { providerPaymentId: "pi_Paid1", idempotencyKey: "a".repeat(40) };

  it("refunds the payment in full by its id, under our key, with no amount", async () => {
    const sent: Sent[] = [];
    expect(
      await adapter(
        [[200, { id: "re_1", object: "refund", payment_intent: "pi_Paid1", status: "pending" }]],
        sent,
      ).refundPass(input),
    ).toEqual({ refundId: "re_1" });
    expect(sent[0]?.url).toBe("https://api.stripe.com/v1/refunds");
    expect(sent[0]?.init.method).toBe("POST");
    expect(sent[0]?.init.body).toBe("payment_intent=pi_Paid1");
    expect((sent[0]?.init.headers as Record<string, string> | undefined)?.["Idempotency-Key"]).toBe(
      input.idempotencyKey,
    );
  });

  it("reads a refusal that refunded nothing as one, and anything else as not known", async () => {
    const refused: [number, unknown][] = [
      [400, { error: { type: "invalid_request_error", code: "charge_already_refunded" } }],
      [402, { error: { type: "card_error" } }],
      [404, { error: { type: "invalid_request_error" } }],
      [200, { id: "re_1", payment_intent: "pi_Paid1", status: "failed" }],
      [200, { id: "re_1", payment_intent: "pi_Paid1", status: "canceled" }],
    ];
    for (const answer of refused) {
      await expect(adapter([answer], []).refundPass(input), JSON.stringify(answer)).rejects.toThrow(
        PaymentsRefused,
      );
    }
    const unknown: [number, unknown][] = [
      [500, { error: { type: "api_error" } }],
      [409, { error: { type: "idempotency_error" } }],
      [429, { error: { type: "rate_limit_error" } }],
      [200, { id: "re_1", payment_intent: "pi_Other", status: "succeeded" }],
      [200, { nothing: true }],
    ];
    for (const answer of unknown) {
      const error = await adapter([answer], [])
        .refundPass(input)
        .catch((caught: unknown) => caught);
      expect(error, JSON.stringify(answer)).toBeInstanceOf(PaymentsError);
      expect(error, JSON.stringify(answer)).not.toBeInstanceOf(PaymentsRefused);
    }
    // An id out of Stripe's shape is refused before anything is sent.
    const sent: Sent[] = [];
    await expect(
      adapter([], sent).refundPass({ ...input, providerPaymentId: "pi_1&amount=1" }),
    ).rejects.toThrow(PaymentsRefused);
    expect(sent).toEqual([]);
  });
});
