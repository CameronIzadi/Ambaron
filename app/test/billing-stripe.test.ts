// Stripe's adapter, its signature check and what its events mean (docs/billing.md). No test
// here reaches the network: every request goes to a fetch of the test's own, and every delivery
// is signed here.

import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FakePayments, PaymentsError } from "../src/billing/payments.js";
import {
  CUSTOMER_METADATA_KEY,
  readStripeEvent,
  StripePayments,
  verifyStripeSignature,
} from "../src/billing/stripe.js";
import { PAYMENT_PAGE_HOSTS, redactInbound } from "../src/secrets/redact.js";

const SECRET = "whsec_test_secret_for_signatures";
const NOW = new Date("2026-11-27T12:00:00.000Z");
const CUSTOMER = "6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5";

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
      "customer.subscription.paused",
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

describe("the Stripe adapter", () => {
  type Sent = { url: string; init: RequestInit };
  const answering = (status: number, body: unknown, sent: Sent[]) =>
    (async (url: unknown, init?: RequestInit) => {
      sent.push({ url: String(url), init: init ?? {} });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as typeof fetch;
  const adapter = (send: typeof globalThis.fetch) =>
    new StripePayments({
      secretKey: "sk_test_123",
      pricePlus: "price_Plus1",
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

  it("makes a subscription checkout for the buyer's own customer, carrying our id, with the price and an idempotency key", async () => {
    const sent: Sent[] = [];
    const stripe = adapter(
      answering(
        200,
        { id: "cs_test_abc", url: "https://checkout.stripe.com/c/pay/cs_test_abc" },
        sent,
      ),
    );
    expect(
      await stripe.createCheckout({
        customerRef: CUSTOMER,
        idempotencyKey: "key-1",
        providerCustomerId: "cus_Bound1",
      }),
    ).toEqual({ url: "https://checkout.stripe.com/c/pay/cs_test_abc", sessionId: "cs_test_abc" });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(sent[0]?.init.method).toBe("POST");
    const headers = sent[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk_test_123");
    expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(headers["Idempotency-Key"]).toBe("key-1");
    const form = new URLSearchParams(String(sent[0]?.init.body));
    expect(form.get("mode")).toBe("subscription");
    expect(form.get("line_items[0][price]")).toBe("price_Plus1");
    expect(form.get("line_items[0][quantity]")).toBe("1");
    expect(form.get("client_reference_id")).toBe(CUSTOMER);
    expect(form.get(`subscription_data[metadata][${CUSTOMER_METADATA_KEY}]`)).toBe(CUSTOMER);
    expect(form.get("success_url")).toBe("https://ambaron.test");
    expect(sent[0]?.init.signal).toBeInstanceOf(AbortSignal);
    // Always for the customer the buyer is bound to: Stripe makes no customer of its own.
    expect(form.get("customer")).toBe("cus_Bound1");
    await expect(
      stripe.createCheckout({
        customerRef: CUSTOMER,
        idempotencyKey: "key-3",
        providerCustomerId: "cus_1&mode=payment",
      }),
    ).rejects.toThrow("the Stripe customer id is not in Stripe's shape");
    expect(sent).toHaveLength(1);
  });

  it("makes a portal page for the provider's customer", async () => {
    const sent: Sent[] = [];
    const stripe = adapter(
      answering(200, { url: "https://billing.stripe.com/p/session/test_abc" }, sent),
    );
    expect(await stripe.createPortal({ providerCustomerId: "cus_1" })).toEqual({
      url: "https://billing.stripe.com/p/session/test_abc",
    });
    expect(sent[0]?.url).toBe("https://api.stripe.com/v1/billing_portal/sessions");
    const form = new URLSearchParams(String(sent[0]?.init.body));
    expect(form.get("customer")).toBe("cus_1");
    expect(form.get("return_url")).toBe("https://ambaron.test");
    await expect(stripe.createPortal({ providerCustomerId: "cus_1&x=y" })).rejects.toThrow(
      "the Stripe customer id is not in Stripe's shape",
    );
    expect(sent).toHaveLength(1);
  });

  describe("the customer's present plan", () => {
    const list = (data: unknown[], has_more = false) => ({ object: "list", data, has_more });
    const sub = (id: string, status: string, created: number) => ({
      id,
      object: "subscription",
      status,
      created,
      customer: "cus_1",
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

    it("asks Stripe only for this customer's subscriptions to the Plus price, ended ones too", async () => {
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
      ).toEqual({ plan: "plus", providerSubscriptionId: "sub_mid", status: "trialing" });
      expect(sent).toHaveLength(1);
      const asked = new URL(sent[0]?.url ?? "");
      expect(`${asked.origin}${asked.pathname}`).toBe("https://api.stripe.com/v1/subscriptions");
      expect(Object.fromEntries(asked.searchParams)).toEqual({
        customer: "cus_1",
        price: "price_Plus1",
        status: "all",
        limit: "100",
      });
      expect(sent[0]?.init.method).toBe("GET");
      expect(sent[0]?.init.body).toBeUndefined();
      expect((sent[0]?.init.headers as Record<string, string> | undefined)?.Authorization).toBe(
        "Bearer sk_test_123",
      );
    });

    it("answers free, naming the newest, when none gives Plus, and none when there are none", async () => {
      expect(
        await present([list([sub("sub_b", "past_due", 200), sub("sub_a", "canceled", 100)])]),
      ).toEqual({ plan: "free", providerSubscriptionId: "sub_b", status: "past_due" });
      expect(await present([list([])])).toEqual({
        plan: "free",
        providerSubscriptionId: null,
        status: "none",
      });
    });

    it("follows the pages after one with none that gives Plus, and stops at the first that does", async () => {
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
      ).toEqual({ plan: "plus", providerSubscriptionId: "sub_live", status: "active" });
      expect(sent).toHaveLength(2);
      expect(params(sent[0] as Sent).starting_after).toBeUndefined();
      expect(params(sent[1] as Sent)).toMatchObject({
        price: "price_Plus1",
        status: "all",
        starting_after: "sub_end99",
      });

      // Every page read before free is answered.
      const more: Sent[] = [];
      expect(await present([list(ended(0), true), list(ended(100), false)], more)).toEqual({
        plan: "free",
        providerSubscriptionId: "sub_end0",
        status: "canceled",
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
      expect(sent[0]?.init.headers).toEqual({ Authorization: "Bearer sk_test_123" });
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
    const said = "No such price: 'price_Plus1'; the key sk_test_123 was used";
    const stripe = adapter(
      answering(400, { error: { type: "invalid_request_error", message: said } }, []),
    );
    const error = await stripe
      .createCheckout({ customerRef: CUSTOMER, idempotencyKey: "k", providerCustomerId: "cus_1" })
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
        customerRef: CUSTOMER,
        idempotencyKey: "k",
        providerCustomerId: "cus_1",
      }),
    ).rejects.toThrow(/^Stripe could not be reached or did not answer in time$/);
    const html = adapter(answering(502, "<html>bad gateway</html>", []));
    const notJson = (await html
      .createCheckout({ customerRef: CUSTOMER, idempotencyKey: "k", providerCustomerId: "cus_1" })
      .catch((caught: unknown) => caught)) as PaymentsError;
    expect(notJson.message).toBe("Stripe's answer was not JSON");
    expect(notJson.details).toEqual({ status: 502 });
    const plain = adapter(
      answering(200, { id: "cs_test_abc", url: "http://checkout.stripe.com/c/pay/x" }, []),
    );
    await expect(
      plain.createCheckout({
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
    const refusedPage = async (url: string, kind: "checkout" | "portal") => {
      const stripe = adapter(answering(200, { id: "cs_test_abc", url }, []));
      const made =
        kind === "checkout"
          ? stripe.createCheckout({
              customerRef: CUSTOMER,
              idempotencyKey: "k",
              providerCustomerId: "cus_1",
            })
          : stripe.createPortal({ providerCustomerId: "cus_1" });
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
      expect(await refusedPage(url, "checkout"), url).toBe(
        "Stripe's checkout answer named a page not on its own hosts",
      );
      expect(await refusedPage(url.replace("checkout.", "billing."), "portal"), url).toBe(
        "Stripe's portal answer named a page not on its own hosts",
      );
    }
    expect(await refusedPage("https://CHECKOUT.stripe.com/c/pay/cs_test_abc", "checkout")).toBe(
      "taken",
    );
    expect(await refusedPage("https://billing.stripe.com/p/session/test_abc", "portal")).toBe(
      "taken",
    );
  });

  it("sends a page as the parser writes it, and every page it takes is removed whole when pasted back", async () => {
    const taken = async (url: string, kind: "checkout" | "portal") => {
      const stripe = adapter(answering(200, { id: "cs_test_abc", url }, []));
      const made =
        kind === "checkout"
          ? stripe.createCheckout({
              customerRef: CUSTOMER,
              idempotencyKey: "k",
              providerCustomerId: "cus_1",
            })
          : stripe.createPortal({ providerCustomerId: "cus_1" });
      return made.then(
        (page) => page.url,
        () => undefined,
      );
    };
    // The default port, written out, passes the parser's checks; the address sent is the
    // parsed one, with the path straight after the host, as redaction looks for it.
    expect(await taken("https://billing.stripe.com:443/p/session/test_abc", "portal")).toBe(
      "https://billing.stripe.com/p/session/test_abc",
    );
    expect(await taken("https://CHECKOUT.stripe.com/c/pay/cs_test_abc", "checkout")).toBe(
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
          for (const kind of ["checkout", "portal"] as const) {
            const page = await taken(`https://${host}${port}/${tail}`, kind);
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
    }
    expect(accepted).toBeGreaterThan(100);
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
    fake.present.set(CUS, { plan: "plus", providerSubscriptionId: "sub_1", status: "active" });
    expect(await fake.customerPresence({ providerCustomerId: CUS })).toBe("present");
    await fake.deleteCustomer({ providerCustomerId: CUS });
    expect(fake.deletedCustomers.has(CUS)).toBe(true);
    expect(await fake.customerPresence({ providerCustomerId: CUS })).toBe("gone");
    expect(await fake.presentState({ providerCustomerId: CUS })).toEqual({
      plan: "free",
      providerSubscriptionId: "sub_1",
      status: "canceled",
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
      providerSubscriptionId: null,
      status: "none",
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
