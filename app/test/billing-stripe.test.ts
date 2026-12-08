// Stripe's adapter, its signature check and what its events mean (docs/billing.md). No test
// here reaches the network: every request goes to a fetch of the test's own, and every delivery
// is signed here.

import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FakePayments, PaymentsError, PaymentsRefused } from "../src/billing/payments.js";
import type { PlanPrice } from "../src/billing/prices.js";
import {
  CUSTOMER_METADATA_KEY,
  readCardSetupPrompt,
  readStripeEvent,
  STRIPE_API_VERSION,
  StripePayments,
  TRIAL_METADATA_KEY,
  verifyStripeSignature,
} from "../src/billing/stripe.js";
import { PAYMENT_PAGE_HOSTS, redactInbound } from "../src/secrets/redact.js";

const SECRET = "whsec_test_secret_for_signatures";
const NOW = new Date("2026-11-27T12:00:00.000Z");
const CUSTOMER = "6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5";
/** When a checkout made in these tests stops being payable, as Stripe writes it: seconds. */
const EXPIRES = Date.UTC(2026, 10, 28, 12) / 1000;
/** The owner plan's four prices, as the settings give them (src/billing/prices.ts). */
const PRICES: readonly PlanPrice[] = [
  { id: "price_SmallQ", plan: "owner_small", term: "quarter" },
  { id: "price_SmallY", plan: "owner_small", term: "year" },
  { id: "price_HouseQ", plan: "owner_household", term: "quarter" },
  { id: "price_HouseY", plan: "owner_household", term: "year" },
];
/** The plan and term most checkouts here are for. */
const SMALL_QUARTER = { plan: "owner_small", term: "quarter" } as const;

function sign(body: string, at: Date, secret = SECRET): string {
  const timestamp = Math.floor(at.getTime() / 1000);
  const v1 = createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
  return `t=${timestamp},v1=${v1}`;
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe("the Stripe signature check", () => {
  const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed" });

  it("passes a delivery signed with the secret over the raw body", () => {
    expect(
      verifyStripeSignature({
        secret: SECRET,
        header: sign(body, NOW),
        body: bytes(body),
        now: NOW,
      }),
    ).toEqual({ ok: true });
  });

  it("passes when any one of several v1 signatures matches, as while a secret is rolled", () => {
    const good = sign(body, NOW).split(",v1=")[1];
    const header = `t=${Math.floor(NOW.getTime() / 1000)},v1=${"0".repeat(64)},v0=abc,v1=${good}`;
    expect(verifyStripeSignature({ secret: SECRET, header, body: bytes(body), now: NOW })).toEqual({
      ok: true,
    });
  });

  it("refuses a wrong secret, a changed body, a missing header and a header with no v1", () => {
    const refused = (header: string | undefined, sent = body) =>
      verifyStripeSignature({ secret: SECRET, header, body: bytes(sent), now: NOW }).ok;
    expect(refused(sign(body, NOW, "whsec_another"))).toBe(false);
    expect(refused(sign(body, NOW), `${body} `)).toBe(false);
    expect(refused(undefined)).toBe(false);
    expect(refused("")).toBe(false);
    expect(refused(`t=${Math.floor(NOW.getTime() / 1000)}`)).toBe(false);
    expect(refused(sign(body, NOW).replace("v1=", "v0="))).toBe(false);
    // A signature that is not 64 hex characters is not even compared.
    expect(refused(`t=${Math.floor(NOW.getTime() / 1000)},v1=zz`)).toBe(false);
    expect(refused(sign(body, NOW).replace("t=", "t=x"))).toBe(false);
  });

  it("refuses a timestamp more than five minutes from now, either way", () => {
    const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    const check = (signedAt: Date) =>
      verifyStripeSignature({
        secret: SECRET,
        header: sign(body, signedAt),
        body: bytes(body),
        now: NOW,
      });
    expect(check(at(-5)).ok).toBe(true);
    expect(check(at(5)).ok).toBe(true);
    expect(check(at(-5.1))).toEqual({ ok: false, reason: "the timestamp is too far from now" });
    expect(check(at(6)).ok).toBe(false);
    expect(check(at(-60 * 24)).ok).toBe(false);
  });

  it("checks exactly the bytes that arrived, not a decoded copy", () => {
    // Invalid UTF-8: decoded and encoded again it would become U+FFFD and fail to match.
    const raw = new Uint8Array([123, 34, 120, 34, 58, 34, 0xff, 34, 125]);
    const timestamp = Math.floor(NOW.getTime() / 1000);
    const v1 = createHmac("sha256", SECRET)
      .update(Buffer.from(`${timestamp}.`))
      .update(raw)
      .digest("hex");
    expect(
      verifyStripeSignature({
        secret: SECRET,
        header: `t=${timestamp},v1=${v1}`,
        body: raw,
        now: NOW,
      }),
    ).toEqual({ ok: true });
  });

  it("is what the stand-in signs with, so a test delivery is checked as Stripe's would be", () => {
    const fake = new FakePayments({ webhookSecret: SECRET });
    const delivery = fake.signedDelivery({ id: "evt_2" }, NOW);
    expect(
      verifyStripeSignature({
        secret: SECRET,
        header: delivery.signature,
        body: bytes(delivery.body),
        now: NOW,
      }),
    ).toEqual({ ok: true });
  });
});

describe("what a Stripe event means for a plan", () => {
  const event = (type: string, object: Record<string, unknown>) => ({
    id: "evt_1Abc",
    type,
    data: { object },
  });
  const paidCheckout = {
    mode: "subscription",
    payment_status: "paid",
    client_reference_id: CUSTOMER,
    customer: "cus_1",
    subscription: "sub_1",
  };
  const subscription = (status: string) => ({
    id: "sub_1",
    status,
    customer: "cus_1",
    metadata: { [CUSTOMER_METADATA_KEY]: CUSTOMER },
  });

  const prompt = {
    kind: "change",
    change: {
      type: "billing.changed",
      source: "billing",
      externalId: "evt_1Abc",
      provider: "stripe",
      providerCustomerId: "cus_1",
      providerSubscriptionId: "sub_1",
    },
  };

  it("turns a completed checkout into a prompt to ask, with the provider's ids and the event's id, and no buyer", () => {
    expect(readStripeEvent(event("checkout.session.completed", paidCheckout))).toEqual(prompt);
  });

  it("reads every delivery that may follow a payment or its end the same way, whatever it says of the plan", () => {
    const checkouts = [
      "checkout.session.completed",
      "checkout.session.async_payment_succeeded",
      "checkout.session.async_payment_failed",
    ];
    // Not yet paid, paid by a delayed method, or not a subscription at all: each a prompt.
    for (const type of checkouts) {
      for (const object of [
        paidCheckout,
        { ...paidCheckout, payment_status: "unpaid" },
        { ...paidCheckout, payment_status: "no_payment_required" },
        { customer: "cus_1", subscription: "sub_1" },
      ]) {
        expect(readStripeEvent(event(type, object)), type).toEqual(prompt);
      }
    }
    for (const type of [
      "customer.subscription.created",
      "customer.subscription.updated",
      "customer.subscription.deleted",
      "customer.subscription.paused",
      "customer.subscription.resumed",
    ]) {
      for (const status of ["active", "trialing", "past_due", "canceled", "incomplete"]) {
        expect(readStripeEvent(event(type, subscription(status))), type).toEqual(prompt);
      }
    }
    for (const type of ["invoice.paid", "invoice.payment_failed"]) {
      expect(
        readStripeEvent(event(type, { id: "in_1", customer: "cus_1", subscription: "sub_1" })),
        type,
      ).toEqual(prompt);
      // An invoice for no subscription still names its customer.
      const bare = readStripeEvent(event(type, { id: "in_2", customer: "cus_1" }));
      expect(bare.kind === "change" && bare.change.providerCustomerId).toBe("cus_1");
      expect(bare.kind === "change" && bare.change.providerSubscriptionId).toBeNull();
    }
  });

  it("reads an expanded customer or subscription by its id", () => {
    const read = readStripeEvent(
      event("checkout.session.completed", {
        ...paidCheckout,
        customer: { id: "cus_9", email: "x" },
        subscription: { id: "sub_9" },
      }),
    );
    expect(read.kind === "change" && read.change.providerCustomerId).toBe("cus_9");
    expect(read.kind === "change" && read.change.providerSubscriptionId).toBe("sub_9");
  });

  it("reads nothing of the client reference or the metadata, and passes on the adapter's name", () => {
    // Which buyer it is about is the stored binding's to say (test/billing-webhook.test.ts).
    const readOf = (object: Record<string, unknown>, type = "checkout.session.completed") => {
      const read = readStripeEvent(event(type, object), "stand-in");
      return read.kind === "change" ? read.change : read;
    };
    const plain = readOf(paidCheckout);
    for (const value of [CUSTOMER.toUpperCase(), null, "  ", "+15551234567", 7]) {
      expect(readOf({ ...paidCheckout, client_reference_id: value })).toEqual(plain);
    }
    expect(plain).toMatchObject({ provider: "stand-in" });
    expect(Object.keys(plain).sort()).toEqual([
      "externalId",
      "provider",
      "providerCustomerId",
      "providerSubscriptionId",
      "source",
      "type",
    ]);
    const update = "customer.subscription.updated";
    expect(
      readOf(
        { ...subscription("active"), metadata: { [CUSTOMER_METADATA_KEY]: "someone" } },
        update,
      ),
    ).toEqual(readOf({ ...subscription("active"), metadata: {} }, update));
  });

  it("reads a subscription with no id of ours on it, and ignores every other kind of event", () => {
    const bare = readStripeEvent(
      event("customer.subscription.updated", { ...subscription("active"), metadata: {} }),
    );
    expect(bare.kind).toBe("change");
    for (const type of [
      "customer.created",
      "charge.refunded",
      "invoice.created",
      "checkout.session.expired",
      "customer.subscription.trial_will_end",
    ]) {
      expect(readStripeEvent(event(type, {})).kind, type).toBe("ignored");
    }
  });

  it("passes on a customer it cannot take as Stripe's id as none, so the delivery is about nobody", () => {
    for (const customer of [null, "cus 1", { id: "cus;1" }]) {
      const read = readStripeEvent(event("invoice.paid", { customer, subscription: "sub_1" }));
      expect(read.kind === "change" && read.change.providerCustomerId).toBeNull();
    }
  });

  it("calls a delivery it cannot read unreadable, so Stripe sends it again", () => {
    expect(readStripeEvent({ hello: "there" }).kind).toBe("unreadable");
    // A checkout, an invoice or a subscription with no customer field is not the object it claims.
    expect(readStripeEvent(event("checkout.session.completed", { mode: 3 })).kind).toBe(
      "unreadable",
    );
    expect(readStripeEvent(event("invoice.payment_failed", { id: "in_1" })).kind).toBe(
      "unreadable",
    );
    expect(readStripeEvent(event("customer.subscription.updated", { id: "sub 1" })).kind).toBe(
      "unreadable",
    );
    expect(readStripeEvent(event("customer.subscription.created", { id: "sub_1" })).kind).toBe(
      "unreadable",
    );
    expect(readStripeEvent({ ...event("invoice.paid", {}), id: "evt 1; drop" }).kind).toBe(
      "unreadable",
    );
  });
});

describe("what a delivery about a card set-up asks", () => {
  const event = (type: string, object: unknown) => ({ id: "evt_1Abc", type, data: { object } });
  const setup = { id: "seti_1Abc", object: "setup_intent", customer: "cus_Bound1" };

  it("names the set-up and its customer for setup_intent.succeeded, and reads nothing else", () => {
    expect(
      readCardSetupPrompt(
        event("setup_intent.succeeded", {
          ...setup,
          status: "succeeded",
          payment_method: "pm_1",
          metadata: { ambaron_use: "plan_card" },
        }),
      ),
    ).toEqual({ kind: "setup", setupId: "seti_1Abc", providerCustomerId: "cus_Bound1" });
    expect(
      readCardSetupPrompt(
        event("setup_intent.succeeded", { ...setup, customer: { id: "cus_X1" } }),
      ),
    ).toEqual({ kind: "setup", setupId: "seti_1Abc", providerCustomerId: "cus_X1" });
  });

  it("is about nobody for a customer that is null or not in Stripe's shape, and unreadable without the field", () => {
    for (const customer of [null, "cus 1", { id: "cus;1" }]) {
      expect(
        readCardSetupPrompt(event("setup_intent.succeeded", { ...setup, customer })),
        JSON.stringify(customer),
      ).toEqual({ kind: "nobody" });
    }
    for (const object of [
      { id: "seti_1Abc" },
      { ...setup, id: "pi_1Abc" },
      { customer: "cus_1" },
      7,
    ]) {
      expect(readCardSetupPrompt(event("setup_intent.succeeded", object))).toEqual({
        kind: "unreadable",
        reason: "a card set-up could not be read",
      });
    }
  });

  it("leaves every other delivery alone, setup_intent.setup_failed among them", () => {
    for (const type of [
      "setup_intent.setup_failed",
      "setup_intent.created",
      "checkout.session.completed",
      "customer.subscription.updated",
    ]) {
      expect(readCardSetupPrompt(event(type, setup)), type).toBeUndefined();
    }
    expect(readCardSetupPrompt({ type: "setup_intent.succeeded" })).toBeUndefined();
    // And the plan's reader takes it as no prompt to ask for a plan.
    expect(readStripeEvent(event("setup_intent.succeeded", setup)).kind).toBe("ignored");
  });
});

describe("the Stripe adapter", () => {
  type Sent = { url: string; init: RequestInit };
  const answering = (status: number, body: unknown, sent: Sent[]) =>
    (async (url: unknown, init?: RequestInit) => {
      sent.push({ url: String(url), init: init ?? {} });
      return new Response(
        typeof body === "string" ? body : JSON.stringify(echoMetadata(String(url), init, body)),
        { status },
      );
    }) as typeof fetch;
  /**
   * As Stripe, a made checkout answers with the metadata it was made with, unless the test's own
   * answer says what its metadata is.
   */
  const echoMetadata = (url: string, init: RequestInit | undefined, body: unknown): unknown => {
    if (
      !url.endsWith("/v1/checkout/sessions") ||
      init?.method !== "POST" ||
      typeof body !== "object" ||
      body === null
    ) {
      return body;
    }
    const form = new URLSearchParams(String(init.body));
    // And with the coupon it was made with, unless the test's answer says what its discounts are.
    const coupon = form.get("discounts[0][coupon]");
    const discounts = "discounts" in body ? {} : { discounts: coupon === null ? [] : [{ coupon }] };
    if ("metadata" in body) {
      return { ...body, ...discounts };
    }
    const metadata: Record<string, string> = {};
    for (const [key, value] of form) {
      const named = /^metadata\[(.+)\]$/.exec(key);
      if (named?.[1]) {
        metadata[named[1]] = value;
      }
    }
    return { ...body, metadata, ...discounts };
  };
  const adapter = (send: typeof globalThis.fetch) =>
    new StripePayments({
      secretKey: "sk_test_123",
      planPrices: PRICES,
      returnUrl: "https://ambaron.test",
      fetch: send,
    });

  it("makes a Stripe customer for a buyer with our id in its metadata and a key made from that id alone", async () => {
    const sent: Sent[] = [];
    const stripe = adapter(answering(200, { id: "cus_Made1", object: "customer" }, sent));
    expect(await stripe.ensureCustomer({ customerRef: CUSTOMER })).toEqual({
      providerCustomerId: "cus_Made1",
    });
    await stripe.ensureCustomer({ customerRef: CUSTOMER });
    expect(sent).toHaveLength(2);
    expect(sent[0]?.url).toBe("https://api.stripe.com/v1/customers");
    expect(sent[0]?.init.method).toBe("POST");
    const headers = sent[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk_test_123");
    expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    // The same key both times, so Stripe gives the first customer back to the second ask.
    expect(headers["Idempotency-Key"]).toBe(`${CUSTOMER_METADATA_KEY}:${CUSTOMER}`);
    const again = sent[1]?.init.headers as Record<string, string>;
    expect(again["Idempotency-Key"]).toBe(headers["Idempotency-Key"]);
    const form = new URLSearchParams(String(sent[0]?.init.body));
    expect(Object.fromEntries(form)).toEqual({ [`metadata[${CUSTOMER_METADATA_KEY}]`]: CUSTOMER });
    expect(sent[0]?.init.signal).toBeInstanceOf(AbortSignal);
    for (const unreadable of [{ id: "cus 1" }, { object: "customer" }, [], { id: 7 }]) {
      await expect(
        adapter(answering(200, unreadable, [])).ensureCustomer({ customerRef: CUSTOMER }),
      ).rejects.toThrow("Stripe's customer answer could not be read");
    }
    const refused = await adapter(
      answering(402, { error: { type: "card_error", message: "said by Stripe" } }, []),
    )
      .ensureCustomer({ customerRef: CUSTOMER })
      .catch((caught: unknown) => caught);
    expect((refused as PaymentsError).details).toEqual({ status: 402, code: 2, readable: true });
  });

  it("sends the one fixed API version with every call the adapter makes, GET, POST and DELETE alike", async () => {
    expect(STRIPE_API_VERSION).toBe("2026-11-18.endive");
    const sent: Sent[] = [];
    const stripe = new StripePayments({
      secretKey: "sk_test_123",
      planPrices: PRICES,
      pricePass: "price_Pass1",
      priceRepairJob: "price_Job1",
      returnUrl: "https://ambaron.test",
      // Every answer is empty, so most calls refuse it after sending: only what was sent is read.
      fetch: answering(200, {}, sent),
    });
    const ids = { providerCustomerId: "cus_1", providerSubscriptionId: "sub_1" };
    const calls: Record<string, () => Promise<unknown>> = {
      ensureCustomer: () => stripe.ensureCustomer({ customerRef: CUSTOMER }),
      createCheckout: () =>
        stripe.createCheckout({
          ...SMALL_QUARTER,
          customerRef: CUSTOMER,
          idempotencyKey: "k",
          ...ids,
        }),
      readCheckout: () => stripe.readCheckout({ ...ids, sessionId: "cs_1" }),
      expirePlanCheckout: () => stripe.expirePlanCheckout({ ...ids, sessionId: "cs_1" }),
      creditBalance: () =>
        stripe.creditBalance({
          providerCustomerId: "cus_1",
          idempotencyKey: "k",
          creditId: CUSTOMER,
          amountCents: 2_900,
        }),
      findBalanceCredit: () =>
        stripe.findBalanceCredit({ providerCustomerId: "cus_1", creditId: CUSTOMER }),
      ensureCreditCoupon: () =>
        stripe.ensureCreditCoupon({
          creditId: CUSTOMER,
          amountCents: 3_000,
          redeemBy: new Date(Date.now() + 86_400_000),
        }),
      setEndAtPeriodEnd: () => stripe.setEndAtPeriodEnd({ ...ids, end: true }),
      cancelNow: () => stripe.cancelNow(ids),
      readSubscription: () => stripe.readSubscription(ids),
      createCardSetup: () => stripe.createCardSetup({ ...ids, customerRef: CUSTOMER }),
      readCardSetup: () => stripe.readCardSetup({ setupId: "seti_1" }),
      setSubscriptionCard: () => stripe.setSubscriptionCard({ ...ids, paymentMethodId: "pm_1" }),
      presentState: () => stripe.presentState(ids),
      createPassCheckout: () =>
        stripe.createPassCheckout({ customerRef: CUSTOMER, idempotencyKey: "k", ...ids }),
      expireCheckout: () => stripe.expireCheckout({ ...ids, sessionId: "cs_1" }),
      presentPass: () => stripe.presentPass({ ...ids, sessionId: "cs_1" }),
      refundPass: () =>
        stripe.refundPass({
          providerPaymentId: "pi_1",
          idempotencyKey: "k",
          passId: CUSTOMER,
          amountCents: 19_900,
        }),
      listRefunds: () => stripe.listRefunds({ providerPaymentId: "pi_1" }),
      // Step 4: the repair job's checkout and refund.
      createRepairJobCheckout: () =>
        stripe.createRepairJobCheckout({
          customerRef: CUSTOMER,
          idempotencyKey: "k",
          jobId: CUSTOMER,
          returnPath: `/repair-jobs/${CUSTOMER}`,
          ...ids,
        }),
      refundRepairJob: () =>
        stripe.refundRepairJob({
          providerPaymentId: "pi_1",
          idempotencyKey: "k",
          jobId: CUSTOMER,
          amountCents: 1500,
        }),
      deleteCustomer: () => stripe.deleteCustomer(ids),
      customerPresence: () => stripe.customerPresence(ids),
    };
    // Every call of the adapter's that can send is here: a new one is added to the list or fails.
    // planPriceId only looks a price up in the settings and sends nothing.
    const sending = Object.getOwnPropertyNames(StripePayments.prototype).filter(
      (name) =>
        ![
          "constructor",
          "post",
          "request",
          "exchange",
          "present",
          "periodFacts",
          "ourPriceOf",
          "planPriceId",
        ].includes(name),
    );
    expect(Object.keys(calls).sort()).toEqual(sending.sort());
    const methods = new Set<string>();
    for (const [name, call] of Object.entries(calls)) {
      const before = sent.length;
      await call().catch(() => undefined);
      expect(sent.length, name).toBeGreaterThan(before);
      for (const request of sent.slice(before)) {
        const headers = request.init.headers as Record<string, string>;
        expect(headers["Stripe-Version"], name).toBe(STRIPE_API_VERSION);
        methods.add(String(request.init.method));
      }
    }
    expect([...methods].sort()).toEqual(["DELETE", "GET", "POST"]);
  });

  it("makes a subscription checkout for the buyer's own customer, carrying our id, with the price and an idempotency key", async () => {
    const sent: Sent[] = [];
    const stripe = adapter(
      answering(
        200,
        {
          id: "cs_test_abc",
          expires_at: EXPIRES,
          url: "https://checkout.stripe.com/c/pay/cs_test_abc",
        },
        sent,
      ),
    );
    expect(
      await stripe.createCheckout({
        ...SMALL_QUARTER,
        customerRef: CUSTOMER,
        idempotencyKey: "key-1",
        providerCustomerId: "cus_Bound1",
      }),
    ).toEqual({
      url: "https://checkout.stripe.com/c/pay/cs_test_abc",
      sessionId: "cs_test_abc",
      expiresAt: new Date(EXPIRES * 1000),
      priceId: "price_SmallQ",
      trialEnd: null,
      creditId: null,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(sent[0]?.init.method).toBe("POST");
    const headers = sent[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk_test_123");
    expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(headers["Idempotency-Key"]).toBe("key-1");
    const form = new URLSearchParams(String(sent[0]?.init.body));
    expect(form.get("mode")).toBe("subscription");
    expect(form.get("line_items[0][price]")).toBe("price_SmallQ");
    // No trial unless one is asked for, and the session says so.
    expect(form.has("subscription_data[trial_end]")).toBe(false);
    expect(form.get(`metadata[${TRIAL_METADATA_KEY}]`)).toBe("none");
    expect(form.get("line_items[0][quantity]")).toBe("1");
    expect(form.get("client_reference_id")).toBe(CUSTOMER);
    expect(form.get(`subscription_data[metadata][${CUSTOMER_METADATA_KEY}]`)).toBe(CUSTOMER);
    expect(form.get("success_url")).toBe("https://ambaron.test");
    // Cards only: Stripe retries no failed renewal by Cash App Pay or Amazon Pay.
    expect(form.getAll("allowed_payment_method_types[0]")).toEqual(["card"]);
    expect(
      [...form.keys()].filter((key) => key.startsWith("allowed_payment_method_types")),
    ).toEqual(["allowed_payment_method_types[0]"]);
    expect(form.has("payment_method_types[0]")).toBe(false);
    expect(sent[0]?.init.signal).toBeInstanceOf(AbortSignal);
    // Always for the customer the buyer is bound to: Stripe makes no customer of its own.
    expect(form.get("customer")).toBe("cus_Bound1");
    await expect(
      stripe.createCheckout({
        ...SMALL_QUARTER,
        customerRef: CUSTOMER,
        idempotencyKey: "key-3",
        providerCustomerId: "cus_1&mode=payment",
      }),
    ).rejects.toThrow("the Stripe customer id is not in Stripe's shape");
    expect(sent).toHaveLength(1);
    // A checkout whose end cannot be read is not taken: no second one is made before it ends.
    for (const expires_at of [undefined, null, "1798000000", 0, 1.5]) {
      await expect(
        adapter(
          answering(
            200,
            { id: "cs_test_abc", url: "https://checkout.stripe.com/c/pay/cs_test_abc", expires_at },
            [],
          ),
        ).createCheckout({
          ...SMALL_QUARTER,
          customerRef: CUSTOMER,
          idempotencyKey: "k",
          providerCustomerId: "cus_1",
        }),
        String(expires_at),
      ).rejects.toThrow("Stripe's checkout answer could not be read");
    }
  });

  it("charges the price of the plan and term asked for, each of the four, and refuses one with no price", async () => {
    const made = {
      id: "cs_test_abc",
      expires_at: EXPIRES,
      url: "https://checkout.stripe.com/c/pay/cs_test_abc",
    };
    for (const price of PRICES) {
      const sent: Sent[] = [];
      const stripe = adapter(answering(200, made, sent));
      expect(stripe.planPriceId(price.plan, price.term)).toBe(price.id);
      const answer = await stripe.createCheckout({
        customerRef: CUSTOMER,
        idempotencyKey: "k",
        providerCustomerId: "cus_Bound1",
        plan: price.plan,
        term: price.term,
      });
      expect(answer.priceId, price.id).toBe(price.id);
      const form = new URLSearchParams(String(sent[0]?.init.body));
      expect(form.get("line_items[0][price]"), price.id).toBe(price.id);
    }
    // With no prices in the settings, no plan has a price and nothing is sent.
    const sent: Sent[] = [];
    const none = new StripePayments({
      secretKey: "sk_test_123",
      planPrices: [],
      returnUrl: "https://ambaron.test",
      fetch: answering(200, made, sent),
    });
    expect(none.planPriceId("owner_small", "quarter")).toBeUndefined();
    await expect(
      none.createCheckout({
        ...SMALL_QUARTER,
        customerRef: CUSTOMER,
        idempotencyKey: "k",
        providerCustomerId: "cus_Bound1",
      }),
    ).rejects.toThrow("the plan has no price");
    // Nor for a plan that is not sold by subscription.
    await expect(
      adapter(answering(200, made, sent)).createCheckout({
        customerRef: CUSTOMER,
        idempotencyKey: "k",
        providerCustomerId: "cus_Bound1",
        plan: "fleet" as never,
        term: "quarter",
      }),
    ).rejects.toThrow("the plan has no price");
    expect(sent).toHaveLength(0);
  });

  it("puts a trial's end in whole seconds when one is given, and refuses one that is no time", async () => {
    const made = {
      id: "cs_test_abc",
      expires_at: EXPIRES,
      url: "https://checkout.stripe.com/c/pay/cs_test_abc",
    };
    const sent: Sent[] = [];
    const stripe = adapter(answering(200, made, sent));
    await stripe.createCheckout({
      ...SMALL_QUARTER,
      customerRef: CUSTOMER,
      idempotencyKey: "k",
      providerCustomerId: "cus_Bound1",
      trialEnd: new Date("2027-03-01T12:00:00.750Z"),
    });
    const form = new URLSearchParams(String(sent[0]?.init.body));
    expect(form.get("subscription_data[trial_end]")).toBe(String(Date.UTC(2027, 2, 1, 12) / 1000));
    // The same time goes in the session's metadata, where a read of the session shows it.
    expect(form.get(`metadata[${TRIAL_METADATA_KEY}]`)).toBe(
      String(Date.UTC(2027, 2, 1, 12) / 1000),
    );
    // An answer whose metadata does not name the time asked for is not taken.
    for (const metadata of [{}, { [TRIAL_METADATA_KEY]: "none" }, { [TRIAL_METADATA_KEY]: "1" }]) {
      await expect(
        adapter(answering(200, { ...made, metadata }, [])).createCheckout({
          ...SMALL_QUARTER,
          customerRef: CUSTOMER,
          idempotencyKey: "k",
          providerCustomerId: "cus_Bound1",
          trialEnd: new Date("2027-03-01T12:00:00.750Z"),
        }),
        JSON.stringify(metadata),
      ).rejects.toThrow("Stripe's checkout answer could not be read");
    }
    for (const trialEnd of [new Date(Number.NaN), new Date(0), new Date(-5000)]) {
      await expect(
        stripe.createCheckout({
          ...SMALL_QUARTER,
          customerRef: CUSTOMER,
          idempotencyKey: "k",
          providerCustomerId: "cus_Bound1",
          trialEnd,
        }),
        String(trialEnd.getTime()),
      ).rejects.toThrow("a checkout's trial end is not a time");
    }
    expect(sent).toHaveLength(1);
  });

  it("expires an open plan checkout of the bound customer's, and refuses any other answer", async () => {
    const session = (fields: Record<string, unknown> = {}) => ({
      id: "cs_test_abc",
      object: "checkout.session",
      mode: "subscription",
      status: "expired",
      customer: "cus_Bound1",
      url: null,
      expires_at: EXPIRES,
      ...fields,
    });
    const asked = { providerCustomerId: "cus_Bound1", sessionId: "cs_test_abc" };
    const sent: Sent[] = [];
    await adapter(answering(200, session(), sent)).expirePlanCheckout(asked);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://api.stripe.com/v1/checkout/sessions/cs_test_abc/expire");
    expect(sent[0]?.init.method).toBe("POST");
    const refusedWith = (fields: Record<string, unknown>) =>
      adapter(answering(200, session(fields), [])).expirePlanCheckout(asked);
    await expect(refusedWith({ customer: "cus_Other1" })).rejects.toThrow(
      "the checkout is not for the buyer's provider customer",
    );
    await expect(refusedWith({ mode: "payment" })).rejects.toThrow(
      "the checkout is not a subscription",
    );
    for (const fields of [{ id: "cs_test_other" }, { status: "open" }, { status: "complete" }]) {
      await expect(refusedWith(fields), JSON.stringify(fields)).rejects.toThrow(
        "Stripe's checkout answer could not be read",
      );
    }
    // Stripe's refusal of a session that is not open is thrown as it is.
    const refused = await adapter(
      answering(400, { error: { type: "invalid_request_error", message: "not open" } }, []),
    )
      .expirePlanCheckout(asked)
      .catch((caught: unknown) => caught);
    expect(refused).toBeInstanceOf(PaymentsError);
    expect((refused as PaymentsError).details.status).toBe(400);
    const none: Sent[] = [];
    await expect(
      adapter(answering(200, session(), none)).expirePlanCheckout({
        ...asked,
        sessionId: "cs_1/../x",
      }),
    ).rejects.toThrow("the Stripe checkout id is not in Stripe's shape");
    expect(none).toHaveLength(0);
  });

  describe("the Buying Pass's free quarter as a balance credit", () => {
    const credit = (fields: Record<string, unknown> = {}) => ({
      id: "cbtxn_Credit1",
      object: "customer_balance_transaction",
      customer: "cus_Bound1",
      amount: -2_900,
      currency: "usd",
      metadata: { ambaron_pass_credit: CUSTOMER },
      ...fields,
    });
    const input = {
      providerCustomerId: "cus_Bound1",
      idempotencyKey: `pass-credit-${CUSTOMER}`,
      creditId: CUSTOMER,
      amountCents: 2_900,
    };

    it("posts a negative amount in dollars' cents, with our credit's id in its metadata and the key", async () => {
      const sent: Sent[] = [];
      expect(await adapter(answering(200, credit(), sent)).creditBalance(input)).toEqual({
        id: "cbtxn_Credit1",
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toBe(
        "https://api.stripe.com/v1/customers/cus_Bound1/balance_transactions",
      );
      expect(sent[0]?.init.method).toBe("POST");
      const headers = sent[0]?.init.headers as Record<string, string>;
      expect(headers["Idempotency-Key"]).toBe(`pass-credit-${CUSTOMER}`);
      expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
      const form = new URLSearchParams(String(sent[0]?.init.body));
      expect(form.get("amount")).toBe("-2900");
      expect(form.get("currency")).toBe("usd");
      expect(form.get("metadata[ambaron_pass_credit]")).toBe(CUSTOMER);
    });

    it("refuses before sending a customer id not in Stripe's shape or an amount that is not whole cents above zero", async () => {
      const sent: Sent[] = [];
      const stripe = adapter(answering(200, credit(), sent));
      for (const providerCustomerId of ["cus_1&x=y", "cus 1", ""]) {
        await expect(
          stripe.creditBalance({ ...input, providerCustomerId }),
          providerCustomerId,
        ).rejects.toBeInstanceOf(PaymentsRefused);
      }
      for (const amountCents of [0, -2_900, 29.5, Number.NaN]) {
        await expect(
          stripe.creditBalance({ ...input, amountCents }),
          String(amountCents),
        ).rejects.toBeInstanceOf(PaymentsRefused);
      }
      expect(sent).toHaveLength(0);
    });

    it("takes a readable 400, 402 or 404 as a refusal that credited nothing", async () => {
      for (const status of [400, 402, 404]) {
        const refused = await adapter(
          answering(status, { error: { type: "invalid_request_error", message: "no" } }, []),
        )
          .creditBalance(input)
          .catch((caught: unknown) => caught);
        expect(refused, String(status)).toBeInstanceOf(PaymentsRefused);
        expect((refused as PaymentsRefused).details).toMatchObject({ status, readable: true });
      }
    });

    it("leaves any other failure an outcome not known, never a refusal", async () => {
      for (const status of [409, 429, 500, 503]) {
        const failed = await adapter(
          answering(status, { error: { type: "api_error", message: "busy" } }, []),
        )
          .creditBalance(input)
          .catch((caught: unknown) => caught);
        expect(failed, String(status)).toBeInstanceOf(PaymentsError);
        expect(failed, String(status)).not.toBeInstanceOf(PaymentsRefused);
      }
      // A 400 whose body cannot be read is not known to have credited nothing.
      const unreadable = await adapter(answering(400, "<html>gateway</html>", []))
        .creditBalance(input)
        .catch((caught: unknown) => caught);
      expect(unreadable).toBeInstanceOf(PaymentsError);
      expect(unreadable).not.toBeInstanceOf(PaymentsRefused);
      const unreachable = await adapter((async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch)
        .creditBalance(input)
        .catch((caught: unknown) => caught);
      expect(unreachable).toBeInstanceOf(PaymentsError);
      expect(unreachable).not.toBeInstanceOf(PaymentsRefused);
    });

    it("throws on an answer that is not this credit: another customer, amount or credit, or no shape", async () => {
      for (const fields of [
        { customer: "cus_Other1" },
        { amount: 2_900 },
        { amount: -2_000 },
        { metadata: { ambaron_pass_credit: "another" } },
        { metadata: null },
        { metadata: {} },
        { id: "cbtxn 1" },
        { amount: "-2900" },
      ]) {
        const failed = await adapter(answering(200, credit(fields), []))
          .creditBalance(input)
          .catch((caught: unknown) => caught);
        expect(failed, JSON.stringify(fields)).toBeInstanceOf(PaymentsError);
        expect(failed).not.toBeInstanceOf(PaymentsRefused);
        expect((failed as Error).message).toBe("Stripe's answer to the credit could not be read");
      }
    });

    it("finds our credit on the customer's balance by its metadata, and answers null when it is not there", async () => {
      const page = (data: unknown[], has_more = false) => ({ object: "list", data, has_more });
      const other = credit({ id: "cbtxn_Other1", metadata: { ambaron_pass_credit: "another" } });
      const plain = credit({ id: "cbtxn_Plain1", amount: 1_000, metadata: {} });
      const find = { providerCustomerId: "cus_Bound1", creditId: CUSTOMER };
      const sent: Sent[] = [];
      expect(
        await adapter(answering(200, page([other, credit(), plain]), sent)).findBalanceCredit(find),
      ).toEqual({ id: "cbtxn_Credit1" });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.init.method).toBe("GET");
      expect(sent[0]?.url).toBe(
        "https://api.stripe.com/v1/customers/cus_Bound1/balance_transactions?limit=100",
      );
      expect(
        await adapter(answering(200, page([other, plain]), [])).findBalanceCredit(find),
      ).toBeNull();
      expect(await adapter(answering(200, page([]), [])).findBalanceCredit(find)).toBeNull();
      // Found on a page that says there are more: it is still found.
      expect(
        await adapter(answering(200, page([credit()], true), [])).findBalanceCredit(find),
      ).toEqual({ id: "cbtxn_Credit1" });
    });

    it("refuses to answer null when the list has more pages and the credit was not on the first", async () => {
      const page = (data: unknown[], has_more: boolean) => ({ object: "list", data, has_more });
      const other = credit({ id: "cbtxn_Other1", metadata: { ambaron_pass_credit: "another" } });
      await expect(
        adapter(answering(200, page([other], true), [])).findBalanceCredit({
          providerCustomerId: "cus_Bound1",
          creditId: CUSTOMER,
        }),
      ).rejects.toThrow("Stripe's list of balance transactions is longer than one page");
    });

    it("refuses a list it cannot read, or one of another customer's, and an id not in Stripe's shape before sending", async () => {
      const find = { providerCustomerId: "cus_Bound1", creditId: CUSTOMER };
      for (const unreadable of [
        { data: "nothing", has_more: false },
        { data: [credit()] },
        { data: [credit({ customer: "cus_Other1" })], has_more: false },
        { data: [credit({ id: 7 })], has_more: false },
      ]) {
        await expect(
          adapter(answering(200, unreadable, [])).findBalanceCredit(find),
          JSON.stringify(unreadable),
        ).rejects.toThrow("Stripe's list of balance transactions could not be read");
      }
      const sent: Sent[] = [];
      await expect(
        adapter(answering(200, { data: [], has_more: false }, sent)).findBalanceCredit({
          ...find,
          providerCustomerId: "cus_1/../x",
        }),
      ).rejects.toThrow("the Stripe customer id is not in Stripe's shape");
      expect(sent).toHaveLength(0);
    });
  });

  // The Buying Pass's 90 days of Plus taken as $30 off a plan checkout's first bill
  // (docs/billing.md, "The free quarter with a Buying Pass").
  describe("a Buying Pass credit's coupon", () => {
    const CREDIT = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";
    const COUPON = `ambaron-pass-credit-${CREDIT}`;
    const LAPSE = new Date("2027-05-27T12:00:00.000Z");
    const asked = { creditId: CREDIT, amountCents: 3_000, redeemBy: LAPSE };
    const coupon = (fields: Record<string, unknown> = {}) => ({
      id: COUPON,
      object: "coupon",
      amount_off: 3_000,
      currency: "usd",
      duration: "once",
      max_redemptions: 1,
      redeem_by: LAPSE.getTime() / 1000,
      valid: true,
      times_redeemed: 0,
      metadata: { ambaron_pass_credit: CREDIT },
      ...fields,
    });
    /** A fetch that answers each request in turn with the next of `answers`. */
    const inTurn = (answers: [number, unknown][], sent: Sent[]) =>
      (async (url: unknown, init?: RequestInit) => {
        sent.push({ url: String(url), init: init ?? {} });
        const next = answers.shift();
        if (!next) {
          throw new Error("no answer left");
        }
        if (next[0] === 0) {
          throw new TypeError("fetch failed");
        }
        return new Response(JSON.stringify(next[1]), { status: next[0] });
      }) as typeof fetch;

    it("makes it once for the credit, with its fixed id, amount, last day, name, metadata and key", async () => {
      const sent: Sent[] = [];
      expect(await adapter(inTurn([[200, coupon()]], sent)).ensureCreditCoupon(asked)).toEqual({
        couponId: COUPON,
        valid: true,
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toBe("https://api.stripe.com/v1/coupons");
      expect(sent[0]?.init.method).toBe("POST");
      const headers = sent[0]?.init.headers as Record<string, string>;
      expect(headers["Idempotency-Key"]).toBe(`pass-credit-coupon-${CREDIT}`);
      expect(Object.fromEntries(new URLSearchParams(String(sent[0]?.init.body)))).toEqual({
        id: COUPON,
        amount_off: "3000",
        currency: "usd",
        duration: "once",
        max_redemptions: "1",
        redeem_by: String(LAPSE.getTime() / 1000),
        name: "Buying Pass credit",
        "metadata[ambaron_pass_credit]": CREDIT,
      });
    });

    it("refuses an answer that is not the coupon asked for, and answers one that can no longer be used as not valid", async () => {
      for (const fields of [
        { id: "ambaron-pass-credit-other" },
        { amount_off: 2_000 },
        { currency: "eur" },
        { duration: "forever" },
        { max_redemptions: 2 },
        { redeem_by: LAPSE.getTime() / 1000 + 60 },
        { metadata: {} },
        { object: "promotion_code" },
      ]) {
        await expect(
          adapter(inTurn([[200, coupon(fields)]], [])).ensureCreditCoupon(asked),
          JSON.stringify(fields),
        ).rejects.toThrow("Stripe's coupon answer is not the one asked for");
      }
      expect(
        await adapter(
          inTurn([[200, coupon({ valid: false, times_redeemed: 1 })]], []),
        ).ensureCreditCoupon(asked),
      ).toEqual({ couponId: COUPON, valid: false });
    });

    it("settles a coupon that already exists, a timeout, a 409 and a 5xx by one read of its id, and never sends the create twice", async () => {
      const exists = {
        error: { type: "invalid_request_error", code: "resource_already_exists" },
      };
      for (const first of [
        [400, exists],
        [0, null],
        [409, { error: { type: "idempotency_error" } }],
        [500, { error: { type: "api_error" } }],
        [429, { error: { type: "invalid_request_error", code: "rate_limit" } }],
      ] as [number, unknown][]) {
        const sent: Sent[] = [];
        expect(
          await adapter(inTurn([first, [200, coupon()]], sent)).ensureCreditCoupon(asked),
          String(first[0]),
        ).toEqual({ couponId: COUPON, valid: true });
        expect(sent.map((one) => [one.init.method, one.url])).toEqual([
          ["POST", "https://api.stripe.com/v1/coupons"],
          ["GET", `https://api.stripe.com/v1/coupons/${COUPON}`],
        ]);
      }
      // Not found at the read: it throws, and nothing is sent again.
      const sent: Sent[] = [];
      await expect(
        adapter(
          inTurn(
            [
              [0, null],
              [404, { error: { type: "invalid_request_error", code: "resource_missing" } }],
            ],
            sent,
          ),
        ).ensureCreditCoupon(asked),
      ).rejects.toThrow("Stripe refused the request");
      expect(sent).toHaveLength(2);
      // A refusal with another reason made nothing, and nothing is read.
      const refused: Sent[] = [];
      await expect(
        adapter(
          inTurn(
            [[400, { error: { type: "invalid_request_error", code: "parameter_invalid" } }]],
            refused,
          ),
        ).ensureCreditCoupon(asked),
      ).rejects.toThrow("Stripe refused the request");
      expect(refused).toHaveLength(1);
    });

    it("puts the coupon and the credit on a checkout only when asked, never with a trial, and ends it at a lapse within the day", async () => {
      const made = {
        id: "cs_test_abc",
        expires_at: EXPIRES,
        url: "https://checkout.stripe.com/c/pay/cs_test_abc",
      };
      const base = {
        ...SMALL_QUARTER,
        customerRef: CUSTOMER,
        idempotencyKey: "k",
        providerCustomerId: "cus_Bound1",
      };
      const credit = { couponId: COUPON, creditId: CREDIT };
      const sent: Sent[] = [];
      const answer = await adapter(answering(200, made, sent)).createCheckout({ ...base, credit });
      expect(answer.creditId).toBe(CREDIT);
      const form = new URLSearchParams(String(sent[0]?.init.body));
      expect(form.get("discounts[0][coupon]")).toBe(COUPON);
      expect(form.get("metadata[ambaron_pass_credit]")).toBe(CREDIT);
      expect(form.has("allow_promotion_codes")).toBe(false);
      expect(form.has("expires_at")).toBe(false);
      expect(form.has("subscription_data[trial_end]")).toBe(false);
      // None asked: no coupon, and the metadata says none.
      const plain: Sent[] = [];
      expect((await adapter(answering(200, made, plain)).createCheckout(base)).creditId).toBeNull();
      const plainForm = new URLSearchParams(String(plain[0]?.init.body));
      expect(plainForm.has("discounts[0][coupon]")).toBe(false);
      expect(plainForm.get("metadata[ambaron_pass_credit]")).toBe("none");
      // A lapse within the day ends the checkout with it, in whole seconds; one outside Stripe's
      // range of 30 minutes to 24 hours is refused before anything is sent.
      const soon = new Date(Date.now() + 3 * 3_600_000 + 500);
      const ending: Sent[] = [];
      await adapter(answering(200, made, ending)).createCheckout({
        ...base,
        credit,
        expiresAt: soon,
      });
      expect(new URLSearchParams(String(ending[0]?.init.body)).get("expires_at")).toBe(
        String(Math.floor(soon.getTime() / 1000)),
      );
      const none: Sent[] = [];
      for (const expiresAt of [
        new Date(Date.now() + 29 * 60_000),
        new Date(Date.now() + 25 * 3_600_000),
      ]) {
        await expect(
          adapter(answering(200, made, none)).createCheckout({ ...base, credit, expiresAt }),
        ).rejects.toThrow("a checkout's end is not inside Stripe's range");
      }
      // Never beside a trial, and never another credit's coupon.
      await expect(
        adapter(answering(200, made, none)).createCheckout({
          ...base,
          credit,
          trialEnd: new Date(Date.now() + 30 * 86_400_000),
        }),
      ).rejects.toThrow("a checkout with a trial carries no Buying Pass credit");
      await expect(
        adapter(answering(200, made, none)).createCheckout({
          ...base,
          credit: { couponId: "ambaron-pass-credit-other", creditId: CREDIT },
        }),
      ).rejects.toThrow("a checkout's coupon is not its Buying Pass credit's");
      expect(none).toHaveLength(0);
    });

    it("refuses a made checkout whose answer names another coupon or credit, or none", async () => {
      const base = {
        ...SMALL_QUARTER,
        customerRef: CUSTOMER,
        idempotencyKey: "k",
        providerCustomerId: "cus_Bound1",
        credit: { couponId: COUPON, creditId: CREDIT },
      };
      const made = (fields: Record<string, unknown>) => ({
        id: "cs_test_abc",
        expires_at: EXPIRES,
        url: "https://checkout.stripe.com/c/pay/cs_test_abc",
        metadata: { [TRIAL_METADATA_KEY]: "none", ambaron_pass_credit: CREDIT },
        ...fields,
      });
      for (const fields of [
        { discounts: [] },
        { discounts: [{ coupon: "ambaron-pass-credit-other" }] },
        { discounts: [{ coupon: COUPON }, { coupon: COUPON }] },
        { metadata: { [TRIAL_METADATA_KEY]: "none", ambaron_pass_credit: "none" } },
        { metadata: { [TRIAL_METADATA_KEY]: "none" } },
      ]) {
        await expect(
          adapter(answering(200, made(fields), [])).createCheckout(base),
          JSON.stringify(fields),
        ).rejects.toThrow("Stripe's checkout answer could not be read");
      }
      // A coupon given as an object with its id is read as that id.
      const object = await adapter(
        answering(200, made({ discounts: [{ coupon: { id: COUPON, object: "coupon" } }] }), []),
      ).createCheckout(base);
      expect(object.creditId).toBe(CREDIT);
    });

    it("reads a checkout's credit, and when complete the coupons it carried and what they took off", async () => {
      const session = (fields: Record<string, unknown> = {}) => ({
        id: "cs_test_abc",
        object: "checkout.session",
        mode: "subscription",
        status: "complete",
        customer: "cus_Bound1",
        url: null,
        metadata: { ambaron_pass_credit: CREDIT },
        discounts: [{ coupon: COUPON, promotion_code: null }],
        amount_subtotal: 5_000,
        amount_total: 2_000,
        total_details: { amount_discount: 3_000, amount_shipping: 0, amount_tax: 0 },
        ...fields,
      });
      const ids = { providerCustomerId: "cus_Bound1", sessionId: "cs_test_abc" };
      expect(await adapter(answering(200, session(), [])).readCheckout(ids)).toEqual({
        status: "complete",
        creditId: CREDIT,
        coupons: [COUPON],
        discountCents: 3_000,
      });
      expect(
        await adapter(
          answering(200, session({ discounts: null, total_details: null }), []),
        ).readCheckout(ids),
      ).toEqual({ status: "complete", creditId: CREDIT, coupons: [], discountCents: null });
      expect(
        await adapter(
          answering(
            200,
            session({ status: "expired", metadata: { ambaron_pass_credit: "none" } }),
            [],
          ),
        ).readCheckout(ids),
      ).toEqual({ status: "expired", creditId: null });
      const open = await adapter(
        answering(
          200,
          session({ status: "open", url: "https://checkout.stripe.com/c/pay/cs_test_abc" }),
          [],
        ),
      ).readCheckout(ids);
      expect(open).toMatchObject({ status: "open", creditId: CREDIT });
      // A credit in any other shape is never taken as one.
      expect(
        await adapter(
          answering(
            200,
            session({ status: "expired", metadata: { ambaron_pass_credit: "x" } }),
            [],
          ),
        ).readCheckout(ids),
      ).toEqual({ status: "expired", creditId: undefined });
    });
  });

  it("reads one checkout for a plan: open with its page, complete or expired, and only the bound customer's subscription checkout", async () => {
    const session = (fields: Record<string, unknown> = {}) => ({
      id: "cs_test_abc",
      object: "checkout.session",
      mode: "subscription",
      status: "open",
      customer: "cus_Bound1",
      url: "https://checkout.stripe.com/c/pay/cs_test_abc",
      expires_at: EXPIRES,
      ...fields,
    });
    const asked = { providerCustomerId: "cus_Bound1", sessionId: "cs_test_abc" };
    const sent: Sent[] = [];
    expect(await adapter(answering(200, session(), sent)).readCheckout(asked)).toEqual({
      status: "open",
      url: "https://checkout.stripe.com/c/pay/cs_test_abc",
      trialEnd: undefined,
      creditId: undefined,
    });
    // The first charge's time is read from the session's own metadata: a time, at once, or not
    // known when it names neither.
    const trialOf = async (metadata: unknown) => {
      const read = await adapter(answering(200, session({ metadata }), [])).readCheckout(asked);
      return read.status === "open" ? read.trialEnd : "not open";
    };
    expect(await trialOf({ [TRIAL_METADATA_KEY]: "1803988800" })).toEqual(
      new Date(1_803_988_800_000),
    );
    expect(await trialOf({ [TRIAL_METADATA_KEY]: "none" })).toBeNull();
    for (const metadata of [
      null,
      {},
      { [TRIAL_METADATA_KEY]: "soon" },
      { [TRIAL_METADATA_KEY]: "0" },
    ]) {
      expect(await trialOf(metadata), JSON.stringify(metadata)).toBeUndefined();
    }
    expect(sent[0]?.url).toBe("https://api.stripe.com/v1/checkout/sessions/cs_test_abc");
    expect(sent[0]?.init.method).toBe("GET");
    expect(sent[0]?.init.body).toBeUndefined();
    expect(
      await adapter(answering(200, session({ status: "expired", url: null }), [])).readCheckout(
        asked,
      ),
    ).toEqual({ status: "expired", creditId: undefined });
    expect(
      await adapter(answering(200, session({ status: "complete", url: null }), [])).readCheckout(
        asked,
      ),
    ).toEqual({ status: "complete", creditId: undefined, coupons: [], discountCents: null });
    const refusedWith = (fields: Record<string, unknown>) =>
      adapter(answering(200, session(fields), [])).readCheckout(asked);
    await expect(refusedWith({ customer: "cus_Other1" })).rejects.toThrow(
      "the checkout is not for the buyer's provider customer",
    );
    await expect(refusedWith({ customer: null })).rejects.toThrow(
      "the checkout is not for the buyer's provider customer",
    );
    await expect(refusedWith({ mode: "payment" })).rejects.toThrow(
      "the checkout is not a subscription",
    );
    for (const fields of [
      { id: "cs_test_other" },
      { status: null },
      { status: "open", url: null },
      { status: "open", url: "https://pay.example/c/pay/cs_test_abc" },
    ]) {
      await expect(refusedWith(fields), JSON.stringify(fields)).rejects.toThrow(
        "Stripe's checkout answer could not be read",
      );
    }
    const none: Sent[] = [];
    await expect(
      adapter(answering(200, session(), none)).readCheckout({ ...asked, sessionId: "cs_1/../x" }),
    ).rejects.toThrow("the Stripe checkout id is not in Stripe's shape");
    expect(none).toHaveLength(0);
  });

  it("sends the buyer back to paths on our own site when a checkout names them, and refuses any other", async () => {
    const sent: Sent[] = [];
    const stripe = adapter(
      answering(
        200,
        {
          id: "cs_test_abc",
          expires_at: EXPIRES,
          url: "https://checkout.stripe.com/c/pay/cs_test_abc",
        },
        sent,
      ),
    );
    await stripe.createCheckout({
      ...SMALL_QUARTER,
      customerRef: CUSTOMER,
      idempotencyKey: "key-r",
      providerCustomerId: "cus_Bound1",
      returnTo: { successPath: "/account/plan/done", cancelPath: "/account" },
    });
    const form = new URLSearchParams(String(sent[0]?.init.body));
    expect(form.get("success_url")).toBe("https://ambaron.test/account/plan/done");
    expect(form.get("cancel_url")).toBe("https://ambaron.test/account");
    // With a slash at the end of the website's address, one slash all the same.
    const slashed = new StripePayments({
      secretKey: "sk_test_123",
      planPrices: PRICES,
      returnUrl: "https://ambaron.test/",
      fetch: answering(
        200,
        {
          id: "cs_test_abc",
          expires_at: EXPIRES,
          url: "https://checkout.stripe.com/c/pay/cs_test_abc",
        },
        sent,
      ),
    });
    await slashed.createCheckout({
      ...SMALL_QUARTER,
      customerRef: CUSTOMER,
      idempotencyKey: "key-s",
      providerCustomerId: "cus_Bound1",
      returnTo: { successPath: "/account/plan/done", cancelPath: "/account" },
    });
    expect(new URLSearchParams(String(sent[1]?.init.body)).get("success_url")).toBe(
      "https://ambaron.test/account/plan/done",
    );
    for (const path of [
      "account",
      "//evil.example/account",
      "/\\evil.example",
      "https://evil.example/",
      "/account done",
      "",
    ]) {
      for (const returnTo of [
        { successPath: path, cancelPath: "/account" },
        { successPath: "/account/plan/done", cancelPath: path },
      ]) {
        await expect(
          stripe.createCheckout({
            ...SMALL_QUARTER,
            customerRef: CUSTOMER,
            idempotencyKey: "key-x",
            providerCustomerId: "cus_Bound1",
            returnTo,
          }),
          path,
        ).rejects.toThrow("a checkout's return path is not a path on our own site");
      }
    }
    expect(sent).toHaveLength(2);
  });

  describe("managing the plan: the flag, the card set-up and the subscription's card", () => {
    const subscription = (fields: Record<string, unknown> = {}) => ({
      id: "sub_Live1",
      object: "subscription",
      customer: "cus_Bound1",
      cancel_at_period_end: true,
      default_payment_method: "pm_Old1",
      ...fields,
    });
    const asked = { providerCustomerId: "cus_Bound1", providerSubscriptionId: "sub_Live1" };

    it("sets cancel_at_period_end on the subscription the caller names, with no idempotency key, and returns what Stripe says", async () => {
      const sent: Sent[] = [];
      const stripe = adapter(answering(200, subscription(), sent));
      expect(await stripe.setEndAtPeriodEnd({ ...asked, end: true })).toEqual({
        endsAtPeriodEnd: true,
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toBe("https://api.stripe.com/v1/subscriptions/sub_Live1");
      expect(sent[0]?.init.method).toBe("POST");
      const headers = sent[0]?.init.headers as Record<string, string>;
      expect(headers["Idempotency-Key"]).toBeUndefined();
      expect(Object.fromEntries(new URLSearchParams(String(sent[0]?.init.body)))).toEqual({
        cancel_at_period_end: "true",
      });

      const undo: Sent[] = [];
      expect(
        await adapter(
          answering(200, subscription({ cancel_at_period_end: false }), undo),
        ).setEndAtPeriodEnd({ ...asked, end: false }),
      ).toEqual({ endsAtPeriodEnd: false });
      expect(Object.fromEntries(new URLSearchParams(String(undo[0]?.init.body)))).toEqual({
        cancel_at_period_end: "false",
      });
    });

    it("refuses an answer about another subscription or customer, and ids not in Stripe's shape before sending", async () => {
      for (const answer of [
        subscription({ id: "sub_Other1" }),
        subscription({ customer: "cus_Other1" }),
        subscription({ customer: null }),
      ]) {
        await expect(
          adapter(answering(200, answer, [])).setEndAtPeriodEnd({ ...asked, end: true }),
        ).rejects.toThrow("Stripe's subscription answer named another subscription or customer");
      }
      await expect(
        adapter(answering(200, { id: "sub_Live1" }, [])).setEndAtPeriodEnd({ ...asked, end: true }),
      ).rejects.toThrow("Stripe's subscription answer could not be read");
      const sent: Sent[] = [];
      const stripe = adapter(answering(200, subscription(), sent));
      await expect(
        stripe.setEndAtPeriodEnd({ ...asked, providerSubscriptionId: "sub_1/../x", end: true }),
      ).rejects.toThrow("the Stripe subscription id is not in Stripe's shape");
      await expect(
        stripe.setEndAtPeriodEnd({ ...asked, providerCustomerId: "cus 1", end: true }),
      ).rejects.toThrow("the Stripe customer id is not in Stripe's shape");
      expect(sent).toHaveLength(0);
      // A refusal carries Stripe's status and our number for its kind, never its words.
      const refused = (await adapter(
        answering(404, { error: { type: "invalid_request_error", message: "No such sub" } }, []),
      )
        .setEndAtPeriodEnd({ ...asked, end: true })
        .catch((caught: unknown) => caught)) as PaymentsError;
      expect(refused.message).toBe("Stripe refused the request");
      expect(refused.details).toEqual({ status: 404, code: 4, readable: true });
    });

    it("makes a card set-up for the customer, cards only, off session and tagged as ours, and never puts its secret in an error", async () => {
      const sent: Sent[] = [];
      const made = {
        id: "seti_Made1",
        object: "setup_intent",
        customer: "cus_Bound1",
        client_secret: "seti_Made1_secret_Abc123",
        status: "requires_payment_method",
      };
      const stripe = adapter(answering(200, made, sent));
      expect(
        await stripe.createCardSetup({ providerCustomerId: "cus_Bound1", customerRef: CUSTOMER }),
      ).toEqual({ setupId: "seti_Made1", clientSecret: "seti_Made1_secret_Abc123" });
      expect(sent[0]?.url).toBe("https://api.stripe.com/v1/setup_intents");
      expect(sent[0]?.init.method).toBe("POST");
      expect(
        (sent[0]?.init.headers as Record<string, string> | undefined)?.["Idempotency-Key"],
      ).toBeUndefined();
      expect(Object.fromEntries(new URLSearchParams(String(sent[0]?.init.body)))).toEqual({
        customer: "cus_Bound1",
        "payment_method_types[0]": "card",
        usage: "off_session",
        [`metadata[${CUSTOMER_METADATA_KEY}]`]: CUSTOMER,
        "metadata[ambaron_use]": "plan_card",
      });
      for (const answer of [
        { ...made, id: "pi_Made1", client_secret: "pi_Made1_secret_Abc123" },
        { ...made, client_secret: "seti_Other1_secret_Abc123" },
        { ...made, client_secret: "seti_Made1_secret_<script>" },
        { ...made, customer: "cus_Other1" },
        { ...made, client_secret: 7 },
      ]) {
        const error = (await adapter(answering(200, answer, []))
          .createCardSetup({ providerCustomerId: "cus_Bound1", customerRef: CUSTOMER })
          .catch((caught: unknown) => caught)) as PaymentsError;
        expect(error.message).toBe("Stripe's card set-up answer could not be read");
        expect(JSON.stringify(error)).not.toContain("secret_");
        expect(String(error)).not.toContain("secret_");
        expect(String(error.stack)).not.toContain("secret_");
      }
      await expect(
        stripe.createCardSetup({ providerCustomerId: "cus_1&x=y", customerRef: CUSTOMER }),
      ).rejects.toThrow("the Stripe customer id is not in Stripe's shape");
      expect(sent).toHaveLength(1);
    });

    it("reads a card set-up: its customer, its state, its card as an id or an object, and whether it is ours", async () => {
      const read = {
        id: "seti_Made1",
        object: "setup_intent",
        customer: "cus_Bound1",
        status: "succeeded",
        payment_method: "pm_New1",
        client_secret: "seti_Made1_secret_Abc123",
        metadata: { ambaron_use: "plan_card", ambaron_customer: CUSTOMER },
      };
      const sent: Sent[] = [];
      expect(
        await adapter(answering(200, read, sent)).readCardSetup({ setupId: "seti_Made1" }),
      ).toEqual({
        providerCustomerId: "cus_Bound1",
        status: "succeeded",
        paymentMethodId: "pm_New1",
        ours: true,
        customerRef: CUSTOMER,
      });
      expect(sent[0]?.url).toBe("https://api.stripe.com/v1/setup_intents/seti_Made1");
      expect(sent[0]?.init.method).toBe("GET");
      expect(sent[0]?.init.body).toBeUndefined();
      const readWith = (fields: Record<string, unknown>) =>
        adapter(answering(200, { ...read, ...fields }, [])).readCardSetup({
          setupId: "seti_Made1",
        });
      expect(
        await readWith({ payment_method: { id: "pm_New2", object: "payment_method" } }),
      ).toMatchObject({ paymentMethodId: "pm_New2" });
      expect(
        await readWith({ payment_method: null, status: "requires_payment_method" }),
      ).toMatchObject({ paymentMethodId: null, status: "requires_payment_method" });
      for (const metadata of [{}, null, { ambaron_use: "something_else" }, { ambaron_use: true }]) {
        expect((await readWith({ metadata })).ours, JSON.stringify(metadata)).toBe(false);
      }
      // Our id for the buyer it was made for, which the billing code holds to the buyer's own.
      for (const ref of [undefined, 7, null, "x".repeat(201)]) {
        expect(
          (await readWith({ metadata: { ambaron_use: "plan_card", ambaron_customer: ref } }))
            .customerRef,
          String(ref),
        ).toBeNull();
      }
      expect((await readWith({ customer: null })).providerCustomerId).toBeNull();
      await expect(readWith({ id: "seti_Other1" })).rejects.toThrow(
        "Stripe's card set-up answer could not be read",
      );
      const none: Sent[] = [];
      for (const setupId of ["pi_123", "seti_1/../x", "seti_", "seti 1"]) {
        await expect(
          adapter(answering(200, read, none)).readCardSetup({ setupId }),
          setupId,
        ).rejects.toThrow("the Stripe card set-up id is not in Stripe's shape");
      }
      expect(none).toHaveLength(0);
    });

    it("gives the subscription the card as its own default, and refuses an answer that names another", async () => {
      const sent: Sent[] = [];
      const card = { ...asked, paymentMethodId: "pm_New1" };
      await adapter(
        answering(200, subscription({ default_payment_method: "pm_New1" }), sent),
      ).setSubscriptionCard(card);
      expect(sent[0]?.url).toBe("https://api.stripe.com/v1/subscriptions/sub_Live1");
      expect(sent[0]?.init.method).toBe("POST");
      expect(
        (sent[0]?.init.headers as Record<string, string> | undefined)?.["Idempotency-Key"],
      ).toBeUndefined();
      expect(Object.fromEntries(new URLSearchParams(String(sent[0]?.init.body)))).toEqual({
        default_payment_method: "pm_New1",
      });
      // An expanded card object is read by its id.
      await adapter(
        answering(200, subscription({ default_payment_method: { id: "pm_New1" } }), []),
      ).setSubscriptionCard(card);
      for (const answer of [
        subscription({ default_payment_method: "pm_Old1" }),
        subscription({ default_payment_method: null }),
        subscription({ id: "sub_Other1", default_payment_method: "pm_New1" }),
        subscription({ customer: "cus_Other1", default_payment_method: "pm_New1" }),
      ]) {
        await expect(adapter(answering(200, answer, [])).setSubscriptionCard(card)).rejects.toThrow(
          "Stripe's subscription answer did not name the card asked for",
        );
      }
      const none: Sent[] = [];
      await expect(
        adapter(answering(200, subscription(), none)).setSubscriptionCard({
          ...card,
          paymentMethodId: "pm_1&x=y",
        }),
      ).rejects.toThrow("the Stripe card id is not in Stripe's shape");
      expect(none).toHaveLength(0);
    });

    it("cancels a subscription at once with DELETE and no idempotency key, and refuses an answer that is not it cancelled", async () => {
      const sent: Sent[] = [];
      await adapter(answering(200, subscription({ status: "canceled" }), sent)).cancelNow(asked);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toBe("https://api.stripe.com/v1/subscriptions/sub_Live1");
      expect(sent[0]?.init.method).toBe("DELETE");
      expect(sent[0]?.init.body).toBeUndefined();
      expect(
        (sent[0]?.init.headers as Record<string, string> | undefined)?.["Idempotency-Key"],
      ).toBeUndefined();
      for (const [answer, words] of [
        [
          subscription({ id: "sub_Other1", status: "canceled" }),
          "Stripe's subscription answer named another subscription or customer",
        ],
        [
          subscription({ customer: "cus_Other1", status: "canceled" }),
          "Stripe's subscription answer named another subscription or customer",
        ],
        [
          subscription({ status: "past_due" }),
          "Stripe's subscription answer did not say it was cancelled",
        ],
        [subscription(), "Stripe's subscription answer did not say it was cancelled"],
        [{ id: "sub_Live1" }, "Stripe's subscription answer could not be read"],
      ] as const) {
        await expect(adapter(answering(200, answer, [])).cancelNow(asked)).rejects.toThrow(words);
      }
      const none: Sent[] = [];
      await expect(
        adapter(answering(200, subscription(), none)).cancelNow({
          ...asked,
          providerSubscriptionId: "sub_1/../x",
        }),
      ).rejects.toThrow("the Stripe subscription id is not in Stripe's shape");
      expect(none).toHaveLength(0);
      const busy = (await adapter(answering(429, { error: { type: "invalid_request_error" } }, []))
        .cancelNow(asked)
        .catch((caught: unknown) => caught)) as PaymentsError;
      expect(busy.details).toEqual({ status: 429, code: 4, readable: true });
    });

    it("reads the card a subscription charges, as an id or an object, and its state, and only of that subscription and customer", async () => {
      const sent: Sent[] = [];
      expect(
        await adapter(answering(200, subscription({ status: "past_due" }), sent)).readSubscription(
          asked,
        ),
      ).toEqual({ paymentMethodId: "pm_Old1", status: "past_due" });
      expect(sent[0]?.url).toBe("https://api.stripe.com/v1/subscriptions/sub_Live1");
      expect(sent[0]?.init.method).toBe("GET");
      expect(sent[0]?.init.body).toBeUndefined();
      expect(
        await adapter(
          answering(200, subscription({ default_payment_method: { id: "pm_New1" } }), []),
        ).readSubscription(asked),
      ).toEqual({ paymentMethodId: "pm_New1", status: null });
      expect(
        await adapter(
          answering(200, subscription({ default_payment_method: null }), []),
        ).readSubscription(asked),
      ).toEqual({ paymentMethodId: null, status: null });
      expect(
        await adapter(
          answering(200, subscription({ status: "canceled", default_payment_method: null }), []),
        ).readSubscription(asked),
      ).toEqual({ paymentMethodId: null, status: "canceled" });
      for (const answer of [
        subscription({ id: "sub_Other1" }),
        subscription({ customer: "cus_Other1" }),
      ]) {
        await expect(adapter(answering(200, answer, [])).readSubscription(asked)).rejects.toThrow(
          "Stripe's subscription answer named another subscription or customer",
        );
      }
      // A state none of Stripe's eight is refused: a cancel at once is confirmed by this read.
      await expect(
        adapter(answering(200, subscription({ status: "cancelled" }), [])).readSubscription(asked),
      ).rejects.toThrow("Stripe's subscription answer named a state this code does not know");
    });
  });

  describe("the customer's present plan", () => {
    const list = (data: unknown[], has_more = false) => ({ object: "list", data, has_more });
    /** An item on one of the owner plan's prices, as Stripe lists a subscription's items. */
    const onPrice = (price = "price_SmallQ") => ({
      object: "list",
      data: [{ id: "si_1", object: "subscription_item", price: { id: price, object: "price" } }],
    });
    const sub = (id: string, status: string, created: number, price = "price_SmallQ") => ({
      id,
      object: "subscription",
      status,
      created,
      customer: "cus_1",
      items: onPrice(price),
    });
    /** A Stripe that answers each list call with the next of these pages, and records it. */
    const paging = (pages: unknown[], sent: Sent[]) =>
      (async (url: unknown, init?: RequestInit) => {
        sent.push({ url: String(url), init: init ?? {} });
        const page = pages[sent.length - 1] ?? list([]);
        return new Response(JSON.stringify(page), { status: 200 });
      }) as typeof fetch;
    const present = (pages: unknown[], sent: Sent[] = []) =>
      adapter(paging(pages, sent)).presentState({ providerCustomerId: "cus_1" });
    const params = (sent: Sent) => Object.fromEntries(new URL(sent.url).searchParams);
    /** What is answered of a subscription that says nothing of its period. */
    const RENEWS = { endsAtPeriodEnd: false, periodEndsAt: null };

    it("asks Stripe only for this customer's subscriptions to the owner prices, ended ones too", async () => {
      const sent: Sent[] = [];
      expect(
        await present(
          [
            list([
              sub("sub_new", "canceled", 300),
              sub("sub_mid", "trialing", 200),
              sub("sub_old", "active", 100),
            ]),
          ],
          sent,
        ),
      ).toEqual({
        plan: "owner_small",
        term: "quarter",
        providerSubscriptionId: "sub_mid",
        status: "trialing",
        ...RENEWS,
      });
      expect(sent).toHaveLength(1);
      const asked = new URL(sent[0]?.url ?? "");
      expect(`${asked.origin}${asked.pathname}`).toBe("https://api.stripe.com/v1/subscriptions");
      expect(Object.fromEntries(asked.searchParams)).toEqual({
        customer: "cus_1",
        status: "all",
        limit: "100",
      });
      expect(sent[0]?.init.method).toBe("GET");
      expect(sent[0]?.init.body).toBeUndefined();
      expect((sent[0]?.init.headers as Record<string, string> | undefined)?.Authorization).toBe(
        "Bearer sk_test_123",
      );
    });

    it("answers free, naming the newest, when none gives a plan, and none when there are none", async () => {
      expect(
        await present([list([sub("sub_b", "unpaid", 200), sub("sub_a", "canceled", 100)])]),
      ).toEqual({
        plan: "free",
        term: null,
        providerSubscriptionId: "sub_b",
        status: "unpaid",
        ...RENEWS,
      });
      expect(
        await present([list([sub("sub_b", "paused", 200), sub("sub_a", "canceled", 100)])]),
      ).toEqual({
        plan: "free",
        term: null,
        providerSubscriptionId: "sub_b",
        status: "paused",
        ...RENEWS,
      });
      expect(await present([list([])])).toEqual({
        plan: "free",
        term: null,
        providerSubscriptionId: null,
        status: "none",
        ...RENEWS,
      });
    });

    it("reads whether the subscription it names ends at its period's end, and when, in both of Stripe's shapes", async () => {
      // 2026-12-28 at 15:00 UTC, as Stripe writes a time: seconds since the epoch.
      const end = Date.UTC(2026, 11, 28, 15) / 1000;
      const other = Date.UTC(2027, 0, 5) / 1000;
      const item = (periodEnd: unknown) => ({
        object: "list",
        data: [
          {
            id: "si_1",
            object: "subscription_item",
            price: { id: "price_SmallQ", object: "price" },
            current_period_end: periodEnd,
          },
        ],
      });
      const answer = async (fields: Record<string, unknown>) =>
        present([list([{ ...sub("sub_live", "active", 100), ...fields }])]);
      // From 2025-03-31.basil on: on the first item only.
      expect(await answer({ cancel_at_period_end: true, items: item(end) })).toEqual({
        plan: "owner_small",
        term: "quarter",
        providerSubscriptionId: "sub_live",
        status: "active",
        endsAtPeriodEnd: true,
        periodEndsAt: new Date(end * 1000),
      });
      // Before it: on the subscription itself.
      expect(await answer({ cancel_at_period_end: false, current_period_end: end })).toMatchObject({
        endsAtPeriodEnd: false,
        periodEndsAt: new Date(end * 1000),
      });
      // Both: the item's.
      expect(await answer({ current_period_end: other, items: item(end) })).toMatchObject({
        periodEndsAt: new Date(end * 1000),
      });
      // The item has none: the subscription's own.
      expect(await answer({ current_period_end: end, items: onPrice() })).toMatchObject({
        periodEndsAt: new Date(end * 1000),
      });
      // Anything that is not a positive whole number of seconds is no time, and reads nothing else wrong.
      for (const odd of [0, -5, 1.5, "1798470000", null, 1e20, Number.NaN]) {
        expect(await answer({ items: item(odd) }), String(odd)).toEqual({
          plan: "owner_small",
          term: "quarter",
          providerSubscriptionId: "sub_live",
          status: "active",
          ...RENEWS,
        });
      }
      // A missing flag is false, and so is anything that is not true.
      for (const flag of [undefined, "true", 1, null]) {
        expect((await answer({ cancel_at_period_end: flag })).endsAtPeriodEnd).toBe(false);
      }
      // Of the subscription named, not another: the newest that gives a plan.
      expect(
        await present([
          list([
            {
              ...sub("sub_ended", "canceled", 300),
              cancel_at_period_end: true,
              current_period_end: other,
            },
            { ...sub("sub_live", "active", 100), items: item(end) },
          ]),
        ]),
      ).toEqual({
        plan: "owner_small",
        term: "quarter",
        providerSubscriptionId: "sub_live",
        status: "active",
        endsAtPeriodEnd: false,
        periodEndsAt: new Date(end * 1000),
      });
      // And on the free plan, of the newest one, which is the one named.
      expect(
        await present([
          list([
            { ...sub("sub_due", "unpaid", 300), cancel_at_period_end: true, items: item(end) },
          ]),
        ]),
      ).toEqual({
        plan: "free",
        term: null,
        providerSubscriptionId: "sub_due",
        status: "unpaid",
        endsAtPeriodEnd: true,
        periodEndsAt: new Date(end * 1000),
      });
    });

    it("takes the period's end from the plan price's item, never simply the first item", async () => {
      const end = Date.UTC(2026, 11, 28, 15) / 1000;
      const other = Date.UTC(2027, 5, 1) / 1000;
      const items = (...data: unknown[]) => ({ object: "list", data });
      const answer = async (fields: Record<string, unknown>) =>
        (await present([list([{ ...sub("sub_live", "active", 100), ...fields }])])).periodEndsAt;
      // Another product's item first, the plan's second; and the price as an id rather than an object.
      expect(
        await answer({
          items: items(
            { id: "si_a", price: { id: "price_Other1" }, current_period_end: other },
            { id: "si_b", price: { id: "price_SmallQ" }, current_period_end: end },
          ),
        }),
      ).toEqual(new Date(end * 1000));
      expect(
        await answer({
          items: items(
            { id: "si_a", price: "price_Other1", current_period_end: other },
            { id: "si_b", price: "price_SmallQ", current_period_end: end },
          ),
        }),
      ).toEqual(new Date(end * 1000));
    });

    it("reads each subscription's plan and term from its item's price, and counts none of another product's", async () => {
      for (const price of PRICES) {
        expect(await present([list([sub("sub_live", "active", 100, price.id)])]), price.id).toEqual(
          {
            plan: price.plan,
            term: price.term,
            providerSubscriptionId: "sub_live",
            status: "active",
            ...RENEWS,
          },
        );
      }
      // The price as an id rather than an object; another product's item before ours.
      expect(
        await present([
          list([
            {
              ...sub("sub_live", "active", 100),
              items: {
                object: "list",
                data: [
                  { id: "si_a", price: "price_Other1" },
                  { id: "si_b", price: "price_HouseY" },
                ],
              },
            },
          ]),
        ]),
      ).toMatchObject({
        plan: "owner_household",
        term: "year",
        providerSubscriptionId: "sub_live",
      });
      // A subscription to something else, or with no items or none to read, is not ours: it is
      // never named, even when it is the only one or the newest and paid.
      const notOurs = [
        { ...sub("sub_other", "active", 500), items: { object: "list", data: [] } },
        { ...sub("sub_other2", "active", 400), items: undefined },
        { ...sub("sub_other3", "active", 300), items: "nothing" },
        { ...sub("sub_other4", "active", 200, "price_Other1") },
        // A state this code does not know on a subscription that is not ours is not read at all.
        { ...sub("sub_other5", "suspended", 150, "price_Other1") },
      ];
      expect(await present([list(notOurs)])).toEqual({
        plan: "free",
        term: null,
        providerSubscriptionId: null,
        status: "none",
        ...RENEWS,
      });
      expect(await present([list([...notOurs, sub("sub_old", "canceled", 10)])])).toEqual({
        plan: "free",
        term: null,
        providerSubscriptionId: "sub_old",
        status: "canceled",
        ...RENEWS,
      });
      expect(
        await present([list([...notOurs, sub("sub_mine", "active", 10, "price_SmallY")])]),
      ).toMatchObject({ plan: "owner_small", term: "year", providerSubscriptionId: "sub_mine" });
    });

    it("answers the plan for a subscription Stripe is retrying (past_due), with no period's end of its own read as a renewal", async () => {
      const end = Date.UTC(2026, 11, 28, 15) / 1000;
      expect(
        await present([
          list([
            sub("sub_ended", "canceled", 400),
            { ...sub("sub_due", "past_due", 300), current_period_end: end },
          ]),
        ]),
      ).toEqual({
        plan: "owner_small",
        term: "quarter",
        providerSubscriptionId: "sub_due",
        status: "past_due",
        endsAtPeriodEnd: false,
        periodEndsAt: new Date(end * 1000),
      });
    });

    it("names the newest active or trialing, else the newest past_due, else the newest unpaid, else the newest of the rest", async () => {
      // A past_due one ahead of newer unpaid and ended ones, and the newest of two past_due.
      expect(
        await present([
          list([
            sub("sub_ended2", "canceled", 500),
            sub("sub_unpaid", "unpaid", 400),
            sub("sub_due", "past_due", 300),
            sub("sub_ended1", "incomplete_expired", 200),
            sub("sub_due_old", "past_due", 100),
          ]),
        ]),
      ).toEqual({
        plan: "owner_small",
        term: "quarter",
        providerSubscriptionId: "sub_due",
        status: "past_due",
        ...RENEWS,
      });
      // An unpaid one ahead of newer ended and paused ones, and the newest of two unpaid.
      expect(
        await present([
          list([
            sub("sub_ended2", "canceled", 500),
            sub("sub_paused", "paused", 450),
            sub("sub_unpaid", "unpaid", 300),
            sub("sub_ended1", "incomplete_expired", 200),
            sub("sub_unpaid_old", "unpaid", 100),
          ]),
        ]),
      ).toEqual({
        plan: "free",
        term: null,
        providerSubscriptionId: "sub_unpaid",
        status: "unpaid",
        ...RENEWS,
      });
      // Across pages too: a past_due one on the first page is named after the last is read.
      const ended = Array.from({ length: 99 }, (_, at) =>
        sub(`sub_end${at}`, "canceled", 1000 - at),
      );
      expect(
        await present([
          list([...ended, sub("sub_due", "past_due", 1)], true),
          list([sub("sub_newer_unpaid", "unpaid", 5000)], false),
        ]),
      ).toMatchObject({
        plan: "owner_small",
        term: "quarter",
        providerSubscriptionId: "sub_due",
        status: "past_due",
      });
      // And an active or trialing one wins over a newer past_due, on a later page too.
      expect(
        await present([list([sub("sub_due", "past_due", 300), sub("sub_live", "active", 100)])]),
      ).toMatchObject({
        plan: "owner_small",
        term: "quarter",
        providerSubscriptionId: "sub_live",
        status: "active",
      });
      expect(
        await present([
          list([sub("sub_due", "past_due", 300)], true),
          list([sub("sub_trial", "trialing", 100)], false),
        ]),
      ).toMatchObject({
        plan: "owner_small",
        term: "quarter",
        providerSubscriptionId: "sub_trial",
        status: "trialing",
      });
    });

    it("follows the pages after one with none that gives a plan, and stops at the first that does", async () => {
      const ended = (from: number) =>
        Array.from({ length: 100 }, (_, at) =>
          sub(`sub_end${from + at}`, "canceled", 10_000 - from - at),
        );
      const sent: Sent[] = [];
      expect(
        await present(
          [
            list(ended(0), true),
            list([...ended(100).slice(0, 50), sub("sub_live", "active", 1)], true),
            list(ended(300), false),
          ],
          sent,
        ),
      ).toEqual({
        plan: "owner_small",
        term: "quarter",
        providerSubscriptionId: "sub_live",
        status: "active",
        ...RENEWS,
      });
      expect(sent).toHaveLength(2);
      expect(params(sent[0] as Sent).starting_after).toBeUndefined();
      expect(params(sent[1] as Sent)).toMatchObject({
        status: "all",
        starting_after: "sub_end99",
      });

      // Every page read before free is answered.
      const more: Sent[] = [];
      expect(await present([list(ended(0), true), list(ended(100), false)], more)).toEqual({
        plan: "free",
        term: null,
        providerSubscriptionId: "sub_end0",
        status: "canceled",
        ...RENEWS,
      });
      expect(more).toHaveLength(2);
    });

    it("refuses an answer it cannot read, or one with more pages than it follows, rather than say free", async () => {
      const ended = Array.from({ length: 100 }, (_, at) => sub(`sub_x${at}`, "canceled", at));
      const endless: Sent[] = [];
      await expect(
        present(
          Array.from({ length: 10 }, () => list(ended, true)),
          endless,
        ),
      ).rejects.toThrow("Stripe's list of subscriptions could not be read");
      expect(endless).toHaveLength(5);
      for (const unreadable of [
        list([], true),
        list([{ id: "sub a", status: "active", created: 1 }]),
        { data: "nothing" },
      ]) {
        await expect(present([unreadable])).rejects.toThrow(
          "Stripe's list of subscriptions could not be read",
        );
      }
      const sent: Sent[] = [];
      await expect(
        adapter(paging([list([])], sent)).presentState({ providerCustomerId: "cus_1&x=y" }),
      ).rejects.toThrow("the Stripe customer id is not in Stripe's shape");
      expect(sent).toHaveLength(0);
    });

    it("refuses a list that names a state none of Stripe's eight, never reading it as free or as paid", async () => {
      for (const odd of ["suspended", "active_until", "none", "past_due_soon"]) {
        await expect(present([list([sub("sub_odd", odd, 300)])]), odd).rejects.toThrow(
          "Stripe's list of subscriptions named a state this code does not know",
        );
        // Beside one that gives a plan too: an answer with a word this code cannot mean is not read.
        await expect(
          present([list([sub("sub_live", "active", 400), sub("sub_odd", odd, 300)])]),
          odd,
        ).rejects.toThrow("Stripe's list of subscriptions named a state this code does not know");
      }
    });
  });

  describe("deleting the customer and reading whether it is gone", () => {
    const CUS = "cus_Gone1";
    const missing = {
      error: {
        type: "invalid_request_error",
        code: "resource_missing",
        message: "No such customer: 'cus_Gone1'; sk_test_123",
      },
    };
    const failure = (made: Promise<unknown>) =>
      made.then(
        () => undefined,
        (caught: unknown) => caught as PaymentsError,
      );
    /** The one request was exactly this method on the customer's path, with the key and no body. */
    const askedOnce = (sent: Sent[], method: string) => {
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toBe(`https://api.stripe.com/v1/customers/${CUS}`);
      expect(sent[0]?.init.method).toBe(method);
      expect(sent[0]?.init.body).toBeUndefined();
      expect(sent[0]?.init.headers).toEqual({
        Authorization: "Bearer sk_test_123",
        "Stripe-Version": STRIPE_API_VERSION,
      });
      expect(sent[0]?.init.signal).toBeInstanceOf(AbortSignal);
    };

    it("deletes with one DELETE, no body and no idempotency key, and resolves when Stripe says it is deleted", async () => {
      const sent: Sent[] = [];
      await expect(
        adapter(
          answering(200, { id: CUS, object: "customer", deleted: true }, sent),
        ).deleteCustomer({ providerCustomerId: CUS }),
      ).resolves.toBeUndefined();
      askedOnce(sent, "DELETE");
    });

    it("takes a 404, resource_missing or any other, as a refusal and never as gone", async () => {
      // Under a key for another account or mode every stored id answers so, while the real
      // customer may still be charged: only Stripe's own `deleted: true` is done.
      const sent: Sent[] = [];
      const missingError = await failure(
        adapter(answering(404, missing, sent)).deleteCustomer({ providerCustomerId: CUS }),
      );
      expect(missingError?.message).toBe("Stripe refused the request");
      expect(missingError?.details).toEqual({ status: 404, code: 4 });
      expect(String(missingError)).not.toContain("No such customer");
      askedOnce(sent, "DELETE");

      const other: Sent[] = [];
      const error = await failure(
        adapter(
          answering(404, { error: { type: "invalid_request_error", code: "url_invalid" } }, other),
        ).deleteCustomer({ providerCustomerId: CUS }),
      );
      expect(error?.message).toBe("Stripe refused the request");
      expect(error?.details).toEqual({ status: 404, code: 4 });
      expect(other).toHaveLength(1);
    });

    it("throws a refusal with its status and code, in fixed words, and asks once", async () => {
      for (const [status, type, code] of [
        [400, "invalid_request_error", 4],
        [401, "invalid_request_error", 4],
        [403, "invalid_request_error", 4],
        [409, "invalid_request_error", 4],
        [429, "invalid_request_error", 4],
      ] as const) {
        const sent: Sent[] = [];
        const error = await failure(
          adapter(
            answering(status, { error: { type, message: "said by Stripe sk_test_123" } }, sent),
          ).deleteCustomer({ providerCustomerId: CUS }),
        );
        expect(error).toBeInstanceOf(PaymentsError);
        expect(error?.message).toBe("Stripe refused the request");
        expect(error?.details).toEqual({ status, code });
        expect(String(error)).not.toContain("said by Stripe");
        askedOnce(sent, "DELETE");
      }
    });

    it("throws with no status when the outcome is unknown, and never asks again", async () => {
      const unknown = async (send: typeof fetch, sent: Sent[], words: string) => {
        const error = await failure(adapter(send).deleteCustomer({ providerCustomerId: CUS }));
        expect(error).toBeInstanceOf(PaymentsError);
        expect(error?.message).toBe(words);
        expect(error?.details.status).toBeUndefined();
        expect(error?.details.code).toBeUndefined();
        expect(sent).toHaveLength(1);
      };
      // Not reached, or no answer in time.
      const down: Sent[] = [];
      await unknown(
        (async (url: unknown, init?: RequestInit) => {
          down.push({ url: String(url), init: init ?? {} });
          throw new Error("getaddrinfo ENOTFOUND api.stripe.com sk_test_123");
        }) as typeof fetch,
        down,
        "Stripe could not be reached or did not answer in time",
      );
      // A server error, whose outcome Stripe's guide calls indeterminate, in JSON or not.
      for (const [status, body] of [
        [500, { error: { type: "api_error" } }],
        [503, "<html>unavailable</html>"],
      ] as const) {
        const sent: Sent[] = [];
        await unknown(
          answering(status, body, sent),
          sent,
          "Stripe answered with a server error, so whether the customer was deleted is not known",
        );
      }
      // An answer that is not JSON.
      for (const status of [200, 404]) {
        const sent: Sent[] = [];
        await unknown(
          answering(status, "<html>ok</html>", sent),
          sent,
          "Stripe's answer was not JSON, so whether the customer was deleted is not known",
        );
      }
      // A 200 that does not say this customer is deleted is never taken as done.
      for (const body of [
        { id: CUS, object: "customer" },
        { id: CUS, object: "customer", deleted: false },
        { id: "cus_Other", object: "customer", deleted: true },
        { id: CUS, object: "subscription", deleted: true },
        { deleted: true },
        [],
      ]) {
        const sent: Sent[] = [];
        await unknown(
          answering(200, body, sent),
          sent,
          "Stripe's answer did not say the customer was deleted, so whether it was is not known",
        );
      }
    });

    it("reads a customer as present, a deleted one as gone and an unknown id as not known, with one GET", async () => {
      const presence = async (status: number, body: unknown) => {
        const sent: Sent[] = [];
        const answer = await adapter(answering(status, body, sent)).customerPresence({
          providerCustomerId: CUS,
        });
        askedOnce(sent, "GET");
        return answer;
      };
      expect(await presence(200, { id: CUS, object: "customer", email: null })).toBe("present");
      expect(await presence(200, { id: CUS, object: "customer", deleted: true })).toBe("gone");
      expect(await presence(404, missing)).toBe("not_known");
    });

    it("throws when presence cannot be read, and keeps the meaning of each failure", async () => {
      const presenceFailure = async (send: typeof fetch) =>
        failure(adapter(send).customerPresence({ providerCustomerId: CUS }));
      for (const body of [
        { id: "cus_Other", object: "customer" },
        { id: CUS, object: "customer", deleted: false },
        { id: CUS, object: "subscription" },
        { object: "customer" },
      ]) {
        const error = await presenceFailure(answering(200, body, []));
        expect(error?.message).toBe("Stripe's customer answer could not be read");
        expect(error?.details).toEqual({});
      }
      const refused = await presenceFailure(
        answering(404, { error: { type: "invalid_request_error", code: "url_invalid" } }, []),
      );
      expect(refused?.details).toEqual({ status: 404, code: 4 });
      const server = await presenceFailure(answering(500, { error: { type: "api_error" } }, []));
      expect(server?.details).toEqual({ status: 500, code: 1 });
      const notJson = await presenceFailure(answering(502, "<html>bad gateway</html>", []));
      expect(notJson?.message).toBe("Stripe's answer was not JSON");
      expect(notJson?.details).toEqual({ status: 502 });
      const down = await presenceFailure((async () => {
        throw new Error("timeout");
      }) as typeof fetch);
      expect(down?.message).toBe("Stripe could not be reached or did not answer in time");
      expect(down?.details).toEqual({});
    });

    it("refuses an id not in Stripe's shape in fixed words, with nothing sent", async () => {
      const sent: Sent[] = [];
      const stripe = adapter(answering(200, { id: CUS, object: "customer", deleted: true }, sent));
      for (const id of ["cus_1/../subscriptions", "cus_1?expand[]=x", "cus 1", "", "cus_1#x"]) {
        await expect(stripe.deleteCustomer({ providerCustomerId: id })).rejects.toThrow(
          /^the Stripe customer id is not in Stripe's shape$/,
        );
        await expect(stripe.customerPresence({ providerCustomerId: id })).rejects.toThrow(
          /^the Stripe customer id is not in Stripe's shape$/,
        );
      }
      expect(sent).toHaveLength(0);
    });
  });

  it("fails in fixed words with a status and a numeric code, never Stripe's own words", async () => {
    const said = "No such price: 'price_SmallQ'; the key sk_test_123 was used";
    const stripe = adapter(
      answering(400, { error: { type: "invalid_request_error", message: said } }, []),
    );
    const error = await stripe
      .createCheckout({
        ...SMALL_QUARTER,
        customerRef: CUSTOMER,
        idempotencyKey: "k",
        providerCustomerId: "cus_1",
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PaymentsError);
    expect((error as PaymentsError).message).toBe("Stripe refused the request");
    expect((error as PaymentsError).details).toEqual({ status: 400, code: 4, readable: true });
    expect(JSON.stringify(error)).not.toContain("sk_test");
    expect(String(error)).not.toContain("No such price");
    // Stripe's own code is carried only in its shape (lower case and underscores); anything else
    // is left out, and a body not of Stripe's error shape is not readable.
    const coded = async (answer: unknown) =>
      (
        (await adapter(answering(400, answer, []))
          .createCheckout({
            ...SMALL_QUARTER,
            customerRef: CUSTOMER,
            idempotencyKey: "k",
            providerCustomerId: "cus_1",
          })
          .catch((caught: unknown) => caught)) as PaymentsError
      ).details;
    expect(
      await coded({ error: { type: "invalid_request_error", code: "resource_missing" } }),
    ).toEqual({ status: 400, code: 4, stripeCode: "resource_missing", readable: true });
    expect(
      await coded({ error: { type: "invalid_request_error", code: "said <b>by</b> Stripe" } }),
    ).toEqual({ status: 400, code: 4, readable: true });
    expect((await coded({ error: "said by Stripe" })).readable).toBe(false);
    expect((await coded("not json")).readable).not.toBe(true);
  });

  it("fails in fixed words when Stripe cannot be reached, answers no JSON or an address that is not https", async () => {
    const down = adapter((async () => {
      throw new Error("getaddrinfo ENOTFOUND api.stripe.com sk_test_123");
    }) as typeof fetch);
    await expect(
      down.createCheckout({
        ...SMALL_QUARTER,
        customerRef: CUSTOMER,
        idempotencyKey: "k",
        providerCustomerId: "cus_1",
      }),
    ).rejects.toThrow(/^Stripe could not be reached or did not answer in time$/);
    const html = adapter(answering(502, "<html>bad gateway</html>", []));
    const notJson = (await html
      .createCheckout({
        ...SMALL_QUARTER,
        customerRef: CUSTOMER,
        idempotencyKey: "k",
        providerCustomerId: "cus_1",
      })
      .catch((caught: unknown) => caught)) as PaymentsError;
    expect(notJson.message).toBe("Stripe's answer was not JSON");
    expect(notJson.details).toEqual({ status: 502 });
    const plain = adapter(
      answering(
        200,
        { id: "cs_test_abc", expires_at: EXPIRES, url: "http://checkout.stripe.com/c/pay/x" },
        [],
      ),
    );
    await expect(
      plain.createCheckout({
        ...SMALL_QUARTER,
        customerRef: CUSTOMER,
        idempotencyKey: "k",
        providerCustomerId: "cus_1",
      }),
    ).rejects.toThrow("Stripe's checkout answer named a page not on its own hosts");
  });

  it("takes a returned page only on a host that inbound redaction removes, and on no other port", async () => {
    expect(PAYMENT_PAGE_HOSTS).toEqual(["checkout.stripe.com", "billing.stripe.com"]);
    for (const host of PAYMENT_PAGE_HOSTS) {
      // Every page the adapter takes is removed when it is pasted back.
      expect(redactInbound(`here https://${host}/p/session/test_A1b2C3d4 ok`)).toBe(
        "here [link removed] ok",
      );
    }
    const refusedPage = async (url: string) => {
      const stripe = adapter(answering(200, { id: "cs_test_abc", expires_at: EXPIRES, url }, []));
      const made = stripe.createCheckout({
        ...SMALL_QUARTER,
        customerRef: CUSTOMER,
        idempotencyKey: "k",
        providerCustomerId: "cus_1",
      });
      return made.then(
        () => "taken",
        (error: unknown) => (error as Error).message,
      );
    };
    for (const url of [
      "https://pay.example/c/pay/cs_test_abc",
      "https://checkout.stripe.com.pay.example/c/pay/cs_test_abc",
      "https://stripe.com/c/pay/cs_test_abc",
      "https://checkout.stripe.com:8443/c/pay/cs_test_abc",
      "https://someone@checkout.stripe.com/c/pay/cs_test_abc",
    ]) {
      for (const page of [url, url.replace("checkout.", "billing.")]) {
        expect(await refusedPage(page), page).toBe(
          "Stripe's checkout answer named a page not on its own hosts",
        );
      }
    }
    expect(await refusedPage("https://CHECKOUT.stripe.com/c/pay/cs_test_abc")).toBe("taken");
    expect(await refusedPage("https://billing.stripe.com/p/session/test_abc")).toBe("taken");
  });

  it("sends a page as the parser writes it, and every page it takes is removed whole when pasted back", async () => {
    const taken = async (url: string) => {
      const stripe = adapter(answering(200, { id: "cs_test_abc", expires_at: EXPIRES, url }, []));
      const made = stripe.createCheckout({
        ...SMALL_QUARTER,
        customerRef: CUSTOMER,
        idempotencyKey: "k",
        providerCustomerId: "cus_1",
      });
      return made.then(
        (page) => page.url,
        () => undefined,
      );
    };
    // The default port, written out, passes the parser's checks; the address sent is the
    // parsed one, with the path straight after the host, as redaction looks for it.
    expect(await taken("https://billing.stripe.com:443/p/session/test_abc")).toBe(
      "https://billing.stripe.com/p/session/test_abc",
    );
    expect(await taken("https://CHECKOUT.stripe.com/c/pay/cs_test_abc")).toBe(
      "https://checkout.stripe.com/c/pay/cs_test_abc",
    );
    // Spellings of every part that redaction might stop short on, and random paths.
    const tails = [
      "c/pay/cs_test_abc",
      "c/pay/cs_test_abc.",
      "c/pay/cs_test_abc)",
      "c/pay/(cs_test_abc)",
      "c/pay/cs_test_abc#fid=a.b",
      "c/pay/cs_test_abc?x=1&y=[2]",
      "c/pay/a'b",
      'c/pay/a"b',
      "c/pay/a<b>",
      "c/pay/%41%2e",
      "c/pay/x!",
      "c/pay/x,",
      "",
      "./c",
      "c/pay/é",
    ];
    const symbols = "abcXYZ019_-./?#&=%()[]'\",.;:!~@";
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let at = 0; at < 200; at += 1) {
      const length = 1 + Math.floor(random() * 20);
      let tail = "";
      for (let i = 0; i < length; i += 1) {
        tail += symbols[Math.floor(random() * symbols.length)];
      }
      tails.push(tail);
    }
    let accepted = 0;
    for (const host of PAYMENT_PAGE_HOSTS) {
      for (const port of ["", ":443"]) {
        for (const tail of tails) {
          const page = await taken(`https://${host}${port}/${tail}`);
          if (page === undefined) {
            continue;
          }
          accepted += 1;
          expect(redactInbound(page), page).toBe("[link removed]");
          expect(redactInbound(`here: ${page} ok`), page).toBe("here: [link removed] ok");
          expect(redactInbound(`${page}.`), page).toBe("[link removed].");
        }
      }
    }
    expect(accepted).toBeGreaterThan(50);
  });

  it("says at its top what has met Stripe and what has not", () => {
    const text = readFileSync(new URL("../src/billing/stripe.ts", import.meta.url), "utf8");
    const top = text.slice(0, text.indexOf("import "));
    expect(top).toContain("RUN AGAINST STRIPE IN TEST MODE BY THIS FILE ON 2026-11-29, IN PART");
    expect(top).toContain("NOT RUN against Stripe by this file");
    expect(top).toContain("DELETING THE CUSTOMER HAS MET NO LIVE SERVICE");
    expect(top).not.toContain("NEVER RUN");
  });
});

describe("the stand-in's deletion of a customer, as a test scripts it", () => {
  const CUS = "cus_standin_x";
  const failure = (made: Promise<unknown>) =>
    made.then(
      () => undefined,
      (caught: unknown) => caught as PaymentsError,
    );

  it("deletes, after which the customer is gone and its plan is free with its subscription canceled", async () => {
    const fake = new FakePayments();
    fake.present.set(CUS, {
      plan: "owner_small",
      providerSubscriptionId: "sub_1",
      status: "active",
    });
    expect(await fake.customerPresence({ providerCustomerId: CUS })).toBe("present");
    await fake.deleteCustomer({ providerCustomerId: CUS });
    expect(fake.deletedCustomers.has(CUS)).toBe(true);
    expect(await fake.customerPresence({ providerCustomerId: CUS })).toBe("gone");
    expect(await fake.presentState({ providerCustomerId: CUS })).toEqual({
      plan: "free",
      term: null,
      providerSubscriptionId: "sub_1",
      status: "canceled",
      endsAtPeriodEnd: false,
      periodEndsAt: null,
    });
    // A second delete of a deleted customer resolves at the stand-in. The job never makes one: it
    // reads first, and a deleted customer is done.
    await fake.deleteCustomer({ providerCustomerId: CUS });
    expect(fake.deletedAsked).toEqual([CUS, CUS]);
    expect(fake.presenceAsked).toEqual([CUS, CUS]);
    // One deleted with no state set has no subscription.
    fake.deletedCustomers.add("cus_never");
    expect(await fake.presentState({ providerCustomerId: "cus_never" })).toEqual({
      plan: "free",
      term: null,
      providerSubscriptionId: null,
      status: "none",
      endsAtPeriodEnd: false,
      periodEndsAt: null,
    });
  });

  it("answers an id it does not know as not known, and refuses its delete with 404", async () => {
    const fake = new FakePayments();
    fake.unknownCustomers.add(CUS);
    expect(await fake.customerPresence({ providerCustomerId: CUS })).toBe("not_known");
    const error = await failure(fake.deleteCustomer({ providerCustomerId: CUS }));
    expect(error?.details).toEqual({ status: 404 });
    expect(fake.deletedCustomers.has(CUS)).toBe(false);
  });

  it("refuses with a status and deletes nothing, when scripted to", async () => {
    const fake = new FakePayments();
    fake.deleteOutcome = { kind: "refuse", status: 403, code: 4 };
    const error = await failure(fake.deleteCustomer({ providerCustomerId: CUS }));
    expect(error?.details).toEqual({ status: 403, code: 4 });
    expect(await fake.customerPresence({ providerCustomerId: CUS })).toBe("present");
  });

  it("fails unknown with no status, and takes effect or not as scripted", async () => {
    for (const tookEffect of [true, false]) {
      const fake = new FakePayments();
      fake.deleteOutcome = { kind: "unknown", tookEffect };
      const error = await failure(fake.deleteCustomer({ providerCustomerId: CUS }));
      expect(error).toBeInstanceOf(PaymentsError);
      expect(error?.details.status).toBeUndefined();
      expect(await fake.customerPresence({ providerCustomerId: CUS })).toBe(
        tookEffect ? "gone" : "present",
      );
    }
  });

  it("while failing, deletes nothing with an unknown outcome and cannot say whether a customer is there", async () => {
    const fake = new FakePayments();
    fake.failing = true;
    const deleted = await failure(fake.deleteCustomer({ providerCustomerId: CUS }));
    expect(deleted?.details.status).toBeUndefined();
    const presence = await failure(fake.customerPresence({ providerCustomerId: CUS }));
    expect(presence?.details).toEqual({ status: 503 });
    fake.failing = false;
    expect(fake.deletedCustomers.size).toBe(0);
    expect(await fake.customerPresence({ providerCustomerId: CUS })).toBe("present");
  });
});
