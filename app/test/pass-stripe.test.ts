// The payment provider's calls for the Buying Pass (docs/pass.md, "The provider calls"): the
// one-time checkout with a promotion code, expiring an open checkout, and one checkout's present
// state, through the Stripe adapter with a fetch of the test's own and through the stand-in.
// Nothing here reaches the network.

import { describe, expect, it } from "vitest";
import { FakePayments, PaymentsError } from "../src/billing/payments.js";
import { CUSTOMER_METADATA_KEY, readPassPrompt, StripePayments } from "../src/billing/stripe.js";

const CUSTOMER = "0b7f3c1e-2a4d-4e8f-9c6b-5d1a2e3f4b5c";
const BOUND = "cus_Bound1";
const SESSION = "cs_test_pass1";

type Sent = { url: string; init: RequestInit };

/** A fetch that answers each request with the next of these, and records it. */
function answering(answers: [number, unknown][], sent: Sent[]): typeof fetch {
  let at = 0;
  return (async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} });
    const [status, body] = answers[Math.min(at, answers.length - 1)] ?? [500, {}];
    at += 1;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

const adapter = (send: typeof fetch, pricePass: string | null = "price_Pass1") =>
  new StripePayments({
    secretKey: "sk_test_123",
    planPrices: [{ id: "price_Small1", plan: "owner_small", term: "quarter" }],
    pricePass: pricePass ?? undefined,
    returnUrl: "https://ambaron.test",
    fetch: send,
  });

/** A Checkout Session as Stripe answers one, with only what differs given. */
/**
 * A session's payment as it comes back expanded with its latest charge, by "The PaymentIntent
 * object" and "The Charge object" (docs.stripe.com, 2026-11-29).
 */
function intent(charge: Record<string, unknown> = {}) {
  return {
    id: "pi_Paid1",
    object: "payment_intent",
    amount: 19_900,
    latest_charge: {
      id: "ch_Paid1",
      object: "charge",
      amount: 19_900,
      amount_captured: 19_900,
      amount_refunded: 0,
      refunded: false,
      disputed: false,
      payment_intent: "pi_Paid1",
      ...charge,
    },
  };
}

function session(over: Record<string, unknown> = {}) {
  return {
    id: SESSION,
    object: "checkout.session",
    mode: "payment",
    status: "complete",
    payment_status: "paid",
    customer: BOUND,
    payment_intent: intent(),
    amount_total: 19_900,
    client_reference_id: "someone else entirely",
    metadata: { [CUSTOMER_METADATA_KEY]: "someone else entirely" },
    total_details: { amount_discount: 0, amount_tax: 0, breakdown: { discounts: [], taxes: [] } },
    url: null,
    ...over,
  };
}

/** Stripe's answer to making the pass's checkout, as its reference shows one. */
const made = (url: string, over: Record<string, unknown> = {}) => ({
  ...session({ status: "open", payment_status: "unpaid", payment_intent: null }),
  amount_subtotal: 19_900,
  currency: "usd",
  url,
  ...over,
});

const withCode = (promo: string, amount: number) =>
  session({
    amount_total: amount,
    total_details: {
      amount_discount: 19_900 - amount,
      breakdown: {
        discounts: [{ amount: 19_900 - amount, discount: { id: "di_1", promotion_code: promo } }],
        taxes: [],
      },
    },
  });

describe("the Stripe adapter's pass checkout", () => {
  it("makes a one-time checkout of the pass's price for the bound customer, paid by card, with promotion codes on, and an idempotency key", async () => {
    const sent: Sent[] = [];
    const stripe = adapter(
      answering([[200, made(`https://checkout.stripe.com/c/pay/${SESSION}`)]], sent),
    );
    expect(
      await stripe.createPassCheckout({
        customerRef: CUSTOMER,
        idempotencyKey: "key-1",
        providerCustomerId: BOUND,
      }),
    ).toEqual({
      url: `https://checkout.stripe.com/c/pay/${SESSION}`,
      sessionId: SESSION,
      // What the session is, for the billing code to check before its link is texted.
      providerCustomerId: BOUND,
      mode: "payment",
      amountSubtotalCents: 19_900,
      currency: "usd",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(sent[0]?.init.method).toBe("POST");
    const headers = sent[0]?.init.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBe("key-1");
    expect(Object.fromEntries(new URLSearchParams(String(sent[0]?.init.body)))).toEqual({
      mode: "payment",
      customer: BOUND,
      "line_items[0][price]": "price_Pass1",
      "line_items[0][quantity]": "1",
      allow_promotion_codes: "true",
      // Cards only, so no payment that settles days later can be chosen.
      "allowed_payment_method_types[0]": "card",
      client_reference_id: CUSTOMER,
      [`metadata[${CUSTOMER_METADATA_KEY}]`]: CUSTOMER,
      [`payment_intent_data[metadata][${CUSTOMER_METADATA_KEY}]`]: CUSTOMER,
      success_url: "https://ambaron.test",
      cancel_url: "https://ambaron.test",
    });
    expect(sent[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("hands back the customer, the mode, the price and the currency Stripe says it made, for code to check", async () => {
    const input = { customerRef: CUSTOMER, idempotencyKey: "k", providerCustomerId: BOUND };
    const url = `https://checkout.stripe.com/c/pay/${SESSION}`;
    expect(
      await adapter(
        answering(
          [
            [
              200,
              made(url, {
                customer: "cus_Other1",
                mode: "subscription",
                amount_subtotal: 100,
                currency: "eur",
              }),
            ],
          ],
          [],
        ),
      ).createPassCheckout(input),
    ).toMatchObject({
      providerCustomerId: "cus_Other1",
      mode: "subscription",
      amountSubtotalCents: 100,
      currency: "eur",
    });
    expect(
      await adapter(
        answering([[200, made(url, { amount_subtotal: undefined, currency: undefined })]], []),
      ).createPassCheckout(input),
    ).toMatchObject({ amountSubtotalCents: null, currency: null });
    // An answer that names no customer field at all is not a session.
    await expect(
      adapter(answering([[200, { id: SESSION, url }]], [])).createPassCheckout(input),
    ).rejects.toThrow("Stripe's checkout answer could not be read");
  });

  it("refuses a page off Stripe's hosts, a customer id out of shape, and a pass with no price set", async () => {
    const input = { customerRef: CUSTOMER, idempotencyKey: "k", providerCustomerId: BOUND };
    await expect(
      adapter(
        answering([[200, made("https://checkout.stripe.com.evil.test/x")]], []),
      ).createPassCheckout(input),
    ).rejects.toThrow("Stripe's checkout answer named a page not on its own hosts");
    const sent: Sent[] = [];
    await expect(
      adapter(answering([[200, {}]], sent)).createPassCheckout({
        ...input,
        providerCustomerId: "cus_1&mode=subscription",
      }),
    ).rejects.toThrow("the Stripe customer id is not in Stripe's shape");
    await expect(
      adapter(answering([[200, {}]], sent), null).createPassCheckout(input),
    ).rejects.toThrow("the Buying Pass's price is not set");
    expect(sent).toEqual([]);
    // Written as the parser writes it, without the port.
    expect(
      (
        await adapter(
          answering([[200, made(`https://checkout.stripe.com:443/c/pay/${SESSION}`)]], []),
        ).createPassCheckout(input)
      ).url,
    ).toBe(`https://checkout.stripe.com/c/pay/${SESSION}`);
  });
});

describe("the Stripe adapter's present state of a pass's checkout", () => {
  const ask = { providerCustomerId: BOUND, sessionId: SESSION };

  it("asks for the one session by id with its discounts, and reads paid with the payment and the amount", async () => {
    const sent: Sent[] = [];
    expect(await adapter(answering([[200, session()]], sent)).presentPass(ask)).toEqual({
      kind: "paid",
      providerPaymentId: "pi_Paid1",
      amountPaidCents: 19_900,
      promotionCode: null,
      refundedCents: 0,
      disputed: false,
      capturedCents: 19_900,
    });
    expect(sent.map((entry) => [entry.init.method, entry.url])).toEqual([
      [
        "GET",
        `https://api.stripe.com/v1/checkout/sessions/${SESSION}?expand%5B%5D=total_details.breakdown&expand%5B%5D=payment_intent.latest_charge`,
      ],
    ]);
  });

  it("reads what the payment's charge says of refunds and a dispute", async () => {
    const read = async (charge: Record<string, unknown>) => {
      const state = await adapter(
        answering([[200, session({ payment_intent: intent(charge) })]], []),
      ).presentPass(ask);
      return state.kind === "paid" ? [state.refundedCents, state.disputed] : state.kind;
    };
    expect(await read({ amount_refunded: 19_900, refunded: true })).toEqual([19_900, false]);
    expect(await read({ amount_refunded: 5_000, refunded: false })).toEqual([5_000, false]);
    // Not refunded in full by the charge's own word: never read as full.
    expect(await read({ amount_refunded: 19_900, refunded: false })).toEqual([19_899, false]);
    expect(await read({ disputed: true })).toEqual([0, true]);
    // A paid session whose payment was not expanded, or has no charge, cannot say: it is not
    // read as a payment still whole.
    for (const payment of ["pi_Paid1", { id: "pi_Paid1", latest_charge: null }]) {
      await expect(
        adapter(answering([[200, session({ payment_intent: payment })]], [])).presentPass(ask),
      ).rejects.toThrow("Stripe's checkout answer could not be read");
    }
    for (const charge of [{ amount_refunded: -1 }, { refunded: "yes" }, { disputed: null }]) {
      await expect(
        adapter(answering([[200, session({ payment_intent: intent(charge) })]], [])).presentPass(
          ask,
        ),
        JSON.stringify(charge),
      ).rejects.toThrow("Stripe's checkout answer could not be read");
    }
  });

  it("reads open, expired and a completed session not yet paid as what they are", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ status: "open", payment_status: "unpaid", amount_total: 19_900 }, "open"],
      [{ status: "expired", payment_status: "unpaid" }, "expired"],
      [{ status: "complete", payment_status: "unpaid", payment_intent: "pi_1" }, "processing"],
    ];
    for (const [over, kind] of cases) {
      expect(await adapter(answering([[200, session(over)]], [])).presentPass(ask), kind).toEqual({
        kind,
      });
    }
  });

  it("names the promotion code by its words, asked of Stripe by the id the session gives", async () => {
    const sent: Sent[] = [];
    const stripe = adapter(
      answering(
        [
          [200, withCode("promo_Friend1", 14_900)],
          [200, { id: "promo_Friend1", object: "promotion_code", code: "FRIEND-50" }],
        ],
        sent,
      ),
    );
    expect(await stripe.presentPass(ask)).toEqual({
      kind: "paid",
      providerPaymentId: "pi_Paid1",
      amountPaidCents: 14_900,
      promotionCode: "FRIEND-50",
      refundedCents: 0,
      disputed: false,
      capturedCents: 19_900,
    });
    expect(sent[1]?.url).toBe("https://api.stripe.com/v1/promotion_codes/promo_Friend1");
    expect(sent[1]?.init.method).toBe("GET");
  });

  it("takes a session a 100%-off code made free as bought, for nothing, with no payment id", async () => {
    const free = {
      ...withCode("promo_Free1", 0),
      payment_status: "no_payment_required",
      payment_intent: null,
    };
    expect(
      await adapter(
        answering(
          [
            [200, free],
            [200, { id: "promo_Free1", code: "CREATOR100" }],
          ],
          [],
        ),
      ).presentPass(ask),
    ).toEqual({
      kind: "paid",
      providerPaymentId: null,
      amountPaidCents: 0,
      promotionCode: "CREATOR100",
      refundedCents: 0,
      disputed: false,
      capturedCents: 0,
    });
  });

  it("takes a session that needed no payment as bought only when its total is zero", async () => {
    await expect(
      adapter(
        answering(
          [[200, session({ payment_status: "no_payment_required", amount_total: 100 })]],
          [],
        ),
      ).presentPass(ask),
    ).rejects.toThrow("Stripe's checkout answer could not be read");
    expect(
      await adapter(
        answering(
          [
            [
              200,
              session({
                payment_status: "no_payment_required",
                amount_total: 0,
                payment_intent: null,
              }),
            ],
          ],
          [],
        ),
      ).presentPass(ask),
    ).toEqual({
      kind: "paid",
      providerPaymentId: null,
      amountPaidCents: 0,
      promotionCode: null,
      refundedCents: 0,
      disputed: false,
      capturedCents: 0,
    });
  });

  it("refuses, in fixed words and never as an answer, a session of another customer, one that is not a payment, and one that is not the one asked about", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ customer: "cus_Other1" }, "the checkout is not for the buyer's provider customer"],
      [{ customer: null }, "the checkout is not for the buyer's provider customer"],
      [{ customer: { id: "cus_Other1", object: "customer" } }, "not for the buyer's provider"],
      [{ mode: "subscription" }, "the checkout is not a one-time payment"],
      [{ id: "cs_test_another" }, "Stripe's checkout answer could not be read"],
      [{ status: "complete", payment_status: "paid", amount_total: null }, "could not be read"],
      [{ status: null }, "could not be read"],
      [{ payment_status: "maybe" }, "could not be read"],
      [{ amount_total: -1 }, "could not be read"],
    ];
    for (const [over, words] of cases) {
      await expect(
        adapter(answering([[200, session(over)]], [])).presentPass(ask),
        JSON.stringify(over),
      ).rejects.toThrow(words);
    }
    // A customer given as an expanded object of the bound customer is read as that customer.
    expect(
      (
        await adapter(
          answering([[200, session({ customer: { id: BOUND, object: "customer" } })]], []),
        ).presentPass(ask)
      ).kind,
    ).toBe("paid");
  });

  it("answers paid all the same, with Stripe's id for the code, when the code's words cannot be read", async () => {
    for (const second of [
      [500, { error: { type: "api_error" } }],
      [403, { error: { type: "invalid_request_error" } }],
      [200, { id: "promo_Other", code: "X" }],
      [200, { id: "promo_Friend1", code: "two words" }],
      [200, { id: "promo_Friend1" }],
      [200, "not json"],
    ] as [number, unknown][]) {
      expect(
        await adapter(
          answering([[200, withCode("promo_Friend1", 14_900)], second], []),
        ).presentPass(ask),
        JSON.stringify(second),
      ).toEqual({
        kind: "paid",
        providerPaymentId: "pi_Paid1",
        amountPaidCents: 14_900,
        promotionCode: "promo_Friend1",
        refundedCents: 0,
        disputed: false,
        capturedCents: 19_900,
      });
    }
  });

  it("refuses ids out of Stripe's shape before anything is sent", async () => {
    const sent: Sent[] = [];
    const stripe = adapter(answering([[200, session()]], sent));
    await expect(
      stripe.presentPass({ providerCustomerId: BOUND, sessionId: "cs_1/../../v1/charges" }),
    ).rejects.toThrow("the Stripe checkout id is not in Stripe's shape");
    await expect(
      stripe.presentPass({ providerCustomerId: "cus_1?x", sessionId: SESSION }),
    ).rejects.toThrow("the Stripe customer id is not in Stripe's shape");
    await expect(
      stripe.expireCheckout({ providerCustomerId: BOUND, sessionId: "cs 1" }),
    ).rejects.toThrow("the Stripe checkout id is not in Stripe's shape");
    expect(sent).toEqual([]);
  });

  it("keeps Stripe's own words out of a refusal and carries its status and code", async () => {
    const refused = await adapter(
      answering(
        [[404, { error: { type: "invalid_request_error", message: "No such session: cs_x" } }]],
        [],
      ),
    )
      .presentPass(ask)
      .catch((caught: unknown) => caught);
    expect(refused).toBeInstanceOf(PaymentsError);
    expect((refused as PaymentsError).message).toBe("Stripe refused the request");
    expect((refused as PaymentsError).details).toEqual({ status: 404, code: 4, readable: true });
  });
});

describe("the Stripe adapter's expiry of an open checkout", () => {
  const ask = { providerCustomerId: BOUND, sessionId: SESSION };

  it("posts to the session's expire path and answers expired", async () => {
    const sent: Sent[] = [];
    expect(
      await adapter(
        answering([[200, session({ status: "expired", payment_status: "unpaid" })]], sent),
      ).expireCheckout(ask),
    ).toEqual({ kind: "expired" });
    expect(sent.map((entry) => [entry.init.method, entry.url])).toEqual([
      ["POST", `https://api.stripe.com/v1/checkout/sessions/${SESSION}/expire`],
    ]);
  });

  it("throws when Stripe refuses, as it does for a session already paid, and when the answer is not an expired session of the buyer's", async () => {
    const refused = await adapter(
      answering([[400, { error: { type: "invalid_request_error" } }]], []),
    )
      .expireCheckout(ask)
      .catch((caught: unknown) => caught);
    expect((refused as PaymentsError).details).toEqual({ status: 400, code: 4, readable: true });
    for (const answer of [
      session(),
      session({ status: "open", payment_status: "unpaid" }),
      session({ status: "expired", customer: "cus_Other1" }),
    ]) {
      await expect(
        adapter(answering([[200, answer]], [])).expireCheckout(ask),
      ).rejects.toBeInstanceOf(PaymentsError);
    }
  });
});

describe("which deliveries may be a pass's", () => {
  const event = (type: string, object: unknown) => ({ id: "evt_1", type, data: { object } });

  it("reads the event's id and the session's id from the four checkout deliveries, and nothing else", () => {
    for (const type of [
      "checkout.session.completed",
      "checkout.session.async_payment_succeeded",
      "checkout.session.async_payment_failed",
      "checkout.session.expired",
    ]) {
      expect(readPassPrompt(event(type, session()))).toEqual({
        eventId: "evt_1",
        sessionId: SESSION,
      });
    }
    for (const payload of [
      event("customer.subscription.updated", { id: "sub_1" }),
      event("invoice.paid", session()),
      event("checkout.session.completed", { customer: BOUND }),
      event("checkout.session.completed", { id: "cs 1" }),
      { type: "checkout.session.completed", data: { object: session() } },
      "not an event",
    ]) {
      expect(readPassPrompt(payload)).toBeUndefined();
    }
  });
});

describe("the stand-in's pass checkouts", () => {
  it("makes one checkout for one key, open until a test says otherwise, and expires only an open one", async () => {
    const fake = new FakePayments();
    const input = { customerRef: CUSTOMER, idempotencyKey: "k1", providerCustomerId: BOUND };
    const made = await fake.createPassCheckout(input);
    expect(await fake.createPassCheckout(input)).toEqual(made);
    expect(fake.passCheckouts).toHaveLength(1);
    expect(made.url.startsWith(`https://${fake.host}/`)).toBe(true);
    const ask = { providerCustomerId: BOUND, sessionId: made.sessionId };
    expect(await fake.presentPass(ask)).toEqual({ kind: "open" });
    expect(await fake.expireCheckout(ask)).toEqual({ kind: "expired" });
    await expect(fake.expireCheckout(ask)).rejects.toThrow("Stripe refused the request");
    expect(fake.expired).toEqual([made.sessionId, made.sessionId]);
  });

  it("refuses a checkout of another customer's, and one it cannot say anything of", async () => {
    const fake = new FakePayments();
    const made = await fake.createPassCheckout({
      customerRef: CUSTOMER,
      idempotencyKey: "k1",
      providerCustomerId: BOUND,
    });
    await expect(
      fake.presentPass({ providerCustomerId: "cus_Other1", sessionId: made.sessionId }),
    ).rejects.toThrow("the checkout is not for the buyer's provider customer");
    await expect(
      fake.presentPass({ providerCustomerId: BOUND, sessionId: "cs_test_unknown" }),
    ).rejects.toThrow("the stand-in payment provider cannot say");
    fake.failing = true;
    await expect(
      fake.presentPass({ providerCustomerId: BOUND, sessionId: made.sessionId }),
    ).rejects.toThrow("the stand-in payment provider cannot say");
    await expect(
      fake.createPassCheckout({
        customerRef: CUSTOMER,
        idempotencyKey: "k2",
        providerCustomerId: BOUND,
      }),
    ).rejects.toThrow("the stand-in payment provider is set to fail");
  });
});
