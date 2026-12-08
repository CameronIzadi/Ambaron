// The payment provider's two calls for a repair job (docs/repair-job.md, "The payment" and "The
// refund"), through the Stripe adapter with a fetch of the test's own. Nothing here reaches the
// network.

import { describe, expect, it } from "vitest";
import {
  FakePayments,
  PaymentsAlreadyRefunded,
  PaymentsError,
  PaymentsRefused,
} from "../src/billing/payments.js";
import {
  CUSTOMER_METADATA_KEY,
  REPAIR_JOB_METADATA_KEY,
  StripePayments,
} from "../src/billing/stripe.js";

const CUSTOMER = "0b7f3c1e-2a4d-4e8f-9c6b-5d1a2e3f4b5c";
const JOB = "5d1a2e3f-4b5c-4e8f-9c6b-0b7f3c1e2a4d";
const BOUND = "cus_Bound1";
const SESSION = "cs_test_job1";

type Sent = { url: string; init: RequestInit };

function answering(answers: [number, unknown][], sent: Sent[]): typeof fetch {
  let at = 0;
  return (async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} });
    const [status, body] = answers[Math.min(at, answers.length - 1)] ?? [500, {}];
    at += 1;
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
}

const adapter = (send: typeof fetch, priceRepairJob: string | null = "price_Job1") =>
  new StripePayments({
    secretKey: "sk_test_123",
    planPrices: [{ id: "price_Small1", plan: "owner_small", term: "quarter" }],
    pricePass: "price_Pass1",
    priceRepairJob: priceRepairJob ?? undefined,
    returnUrl: "https://ambaron.test",
    fetch: send,
  });

const made = (over: Record<string, unknown> = {}) => ({
  id: SESSION,
  object: "checkout.session",
  mode: "payment",
  status: "open",
  payment_status: "unpaid",
  customer: BOUND,
  payment_intent: null,
  amount_subtotal: 1500,
  currency: "usd",
  url: `https://checkout.stripe.com/c/pay/${SESSION}`,
  ...over,
});

const input = {
  customerRef: CUSTOMER,
  idempotencyKey: "key-1",
  providerCustomerId: BOUND,
  jobId: JOB,
  returnPath: `/repair-jobs/${JOB}`,
};

describe("the Stripe adapter's repair job checkout", () => {
  it("makes a one-time card checkout of the job's price for the bound customer, names the job, and returns to its page", async () => {
    const sent: Sent[] = [];
    expect(await adapter(answering([[200, made()]], sent)).createRepairJobCheckout(input)).toEqual({
      url: `https://checkout.stripe.com/c/pay/${SESSION}`,
      sessionId: SESSION,
      providerCustomerId: BOUND,
      mode: "payment",
      amountSubtotalCents: 1500,
      currency: "usd",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(((sent[0]?.init.headers ?? {}) as Record<string, string>)["Idempotency-Key"]).toBe(
      "key-1",
    );
    expect(Object.fromEntries(new URLSearchParams(String(sent[0]?.init.body)))).toEqual({
      mode: "payment",
      customer: BOUND,
      "line_items[0][price]": "price_Job1",
      "line_items[0][quantity]": "1",
      "allowed_payment_method_types[0]": "card",
      client_reference_id: CUSTOMER,
      [`metadata[${CUSTOMER_METADATA_KEY}]`]: CUSTOMER,
      [`metadata[${REPAIR_JOB_METADATA_KEY}]`]: JOB,
      [`payment_intent_data[metadata][${CUSTOMER_METADATA_KEY}]`]: CUSTOMER,
      [`payment_intent_data[metadata][${REPAIR_JOB_METADATA_KEY}]`]: JOB,
      success_url: `https://ambaron.test/repair-jobs/${JOB}`,
      cancel_url: `https://ambaron.test/repair-jobs/${JOB}`,
    });
  });

  it("sends nothing without the price, for a job id or a customer id out of shape, or for a path that is not ours", async () => {
    const sent: Sent[] = [];
    await expect(
      adapter(answering([[200, made()]], sent), null).createRepairJobCheckout(input),
    ).rejects.toThrow(PaymentsError);
    await expect(
      adapter(answering([[200, made()]], sent)).createRepairJobCheckout({ ...input, jobId: "x" }),
    ).rejects.toThrow(PaymentsError);
    await expect(
      adapter(answering([[200, made()]], sent)).createRepairJobCheckout({
        ...input,
        providerCustomerId: "not a customer",
      }),
    ).rejects.toThrow(PaymentsError);
    await expect(
      adapter(answering([[200, made()]], sent)).createRepairJobCheckout({
        ...input,
        returnPath: "https://elsewhere.test/",
      }),
    ).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  it("refuses a page that is not on Stripe's own hosts", async () => {
    await expect(
      adapter(
        answering([[200, made({ url: "https://evil.test/pay" })]], []),
      ).createRepairJobCheckout(input),
    ).rejects.toThrow(PaymentsError);
  });
});

describe("the Stripe adapter's repair job refund", () => {
  const created = 1_796_000_000;
  const refund = (over: Record<string, unknown> = {}) => ({
    id: "re_1",
    object: "refund",
    payment_intent: "pi_Job1",
    amount: 1500,
    status: "succeeded",
    metadata: { [REPAIR_JOB_METADATA_KEY]: JOB },
    pending_reason: null,
    failure_reason: null,
    created,
    ...over,
  });
  const ask = {
    providerPaymentId: "pi_Job1",
    idempotencyKey: "b".repeat(40),
    jobId: JOB,
    amountCents: 1500,
  };

  it("refunds the payment for the whole amount under our key, names the job, and reads Stripe's record", async () => {
    const sent: Sent[] = [];
    expect(await adapter(answering([[200, refund()]], sent)).refundRepairJob(ask)).toEqual({
      id: "re_1",
      amountCents: 1500,
      status: "succeeded",
      passId: null,
      pendingReason: null,
      failureReason: null,
      createdAt: new Date(created * 1000),
      repairJobId: JOB,
    });
    expect(sent[0]?.url).toBe("https://api.stripe.com/v1/refunds");
    expect(sent[0]?.init.body).toBe(
      `payment_intent=pi_Job1&metadata%5B${REPAIR_JOB_METADATA_KEY}%5D=${JOB}&amount=1500`,
    );
    expect(((sent[0]?.init.headers ?? {}) as Record<string, string>)["Idempotency-Key"]).toBe(
      ask.idempotencyKey,
    );
  });

  it("sends nothing for an amount that is not whole cents above zero", async () => {
    for (const amountCents of [0, -1, 1.5]) {
      const none: Sent[] = [];
      await expect(
        adapter(answering([], none)).refundRepairJob({ ...ask, amountCents }),
      ).rejects.toThrow(PaymentsRefused);
      expect(none).toEqual([]);
    }
  });

  it("reads Stripe's readable refusals as refusals, and anything else as not known", async () => {
    const refused = (code: string) =>
      [400, { error: { type: "invalid_request_error", code, message: "no" } }] as [number, unknown];
    await expect(
      adapter(answering([refused("charge_already_refunded")], [])).refundRepairJob(ask),
    ).rejects.toThrow(PaymentsAlreadyRefunded);
    await expect(
      adapter(answering([refused("charge_disputed")], [])).refundRepairJob(ask),
    ).rejects.toThrow(PaymentsRefused);
    const unknown = adapter(
      answering([[500, { error: { type: "api_error" } }]], []),
    ).refundRepairJob(ask);
    await expect(unknown).rejects.toThrow(PaymentsError);
    await expect(unknown).rejects.not.toThrow(PaymentsRefused);
  });

  it("refuses a record for another payment", async () => {
    await expect(
      adapter(answering([[200, refund({ payment_intent: "pi_Other1" })]], [])).refundRepairJob(ask),
    ).rejects.toThrow(PaymentsError);
  });
});

describe("the stand-in's repair job calls", () => {
  it("answers the same checkout for the same key, and refunds with the job named", async () => {
    const fake = new FakePayments();
    const first = await fake.createRepairJobCheckout(input);
    expect(await fake.createRepairJobCheckout(input)).toEqual(first);
    expect(first.amountSubtotalCents).toBe(1500);
    fake.passPresent.set(first.sessionId, {
      kind: "paid",
      providerPaymentId: "pi_Job1",
      amountPaidCents: 1500,
      promotionCode: null,
      refundedCents: 0,
      disputed: false,
      capturedCents: 1500,
    });
    const record = await fake.refundRepairJob({
      providerPaymentId: "pi_Job1",
      idempotencyKey: "k",
      jobId: JOB,
      amountCents: 1500,
    });
    expect(record.repairJobId).toBe(JOB);
    expect(record.passId).toBeNull();
  });
});
