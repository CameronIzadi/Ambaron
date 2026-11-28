/**
 * Stripe, for charging a buyer for Plus (docs/billing.md), called over plain HTTPS.
 *
 * NEVER RUN AGAINST THE LIVE SERVICE. Everything here is written from Stripe's published API
 * reference and its guide to checking webhook signatures, read from memory on 2026-11-27 and
 * not compared with the live pages: making a Customer (and that an Idempotency-Key is kept for
 * about a day), making a Checkout Session for an existing customer, making a Billing Portal
 * session, listing a customer's subscriptions and the price on each one's items, the shape of
 * an error answer, the Stripe-Signature header, and the three events read below. No request
 * has been sent to Stripe and no delivery from Stripe has been checked.
 * Its tests pass their own fetch and sign their own deliveries.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { PAYMENT_PAGE_HOSTS, redactInbound } from "../secrets/redact.js";
import { type PaymentsAdapter, PaymentsError, type PresentState } from "./payments.js";
import type { ProviderChange } from "./types.js";

export const STRIPE_DEFAULT_BASE_URL = "https://api.stripe.com";
/** How far a delivery's timestamp may be from our clock, either way (docs/billing.md, rule 6). */
export const STRIPE_TIMESTAMP_TOLERANCE_SECONDS = 300;
/** The largest delivery that is read at all. */
export const STRIPE_MAX_BODY_BYTES = 1024 * 1024;
/** How long one request to Stripe may take. */
const TIMEOUT_MS = 10_000;
/** The most v1 signatures read from one header. Stripe sends more than one while a secret is rolled. */
const MAX_SIGNATURES = 10;
/**
 * Where a Stripe customer and a subscription carry our own id for the buyer, set when we make
 * them, for a person reading Stripe's dashboard. Never read back as a claim of who a delivery
 * is about.
 */
export const CUSTOMER_METADATA_KEY = "ambaron_customer";

/** Stripe's ids are letters, digits and underscores. Nothing else is stored as one. */
const STRIPE_ID = /^[A-Za-z0-9_]{1,200}$/;

/**
 * Our own numbers for the kinds of error Stripe names in an error answer. An error carries
 * the number and never Stripe's words, which can repeat what was sent.
 */
const ERROR_TYPE_CODES: Record<string, number> = {
  api_error: 1,
  card_error: 2,
  idempotency_error: 3,
  invalid_request_error: 4,
};

export interface StripePaymentsOptions {
  secretKey: string;
  /** The id of the Plus price. */
  pricePlus: string;
  /** Where the buyer is sent back to after the checkout or the portal: the website. */
  returnUrl: string;
  /** Defaults to https://api.stripe.com */
  baseUrl?: string;
  /** What requests are sent with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
}

export class StripePayments implements PaymentsAdapter {
  readonly name = "stripe";

  constructor(private readonly options: StripePaymentsOptions) {}

  /**
   * Makes a Stripe customer for the buyer (`POST /v1/customers`), with our id in its metadata
   * for a person reading Stripe's dashboard. The idempotency key is made from the buyer's id
   * alone, so two asks inside the day Stripe keeps a key for get the one customer back.
   */
  async ensureCustomer(input: { customerRef: string }): Promise<{ providerCustomerId: string }> {
    const form = new URLSearchParams({
      [`metadata[${CUSTOMER_METADATA_KEY}]`]: input.customerRef,
    });
    const answer = await this.post(
      "/v1/customers",
      form,
      `${CUSTOMER_METADATA_KEY}:${input.customerRef}`,
    );
    const read = z.object({ id: z.string().regex(STRIPE_ID) }).safeParse(answer);
    if (!read.success) {
      throw new PaymentsError("Stripe's customer answer could not be read", { status: 200 });
    }
    return { providerCustomerId: read.data.id };
  }

  async createCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
  }): Promise<{ url: string; sessionId: string }> {
    if (!STRIPE_ID.test(input.providerCustomerId)) {
      throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
    }
    const form = new URLSearchParams({
      mode: "subscription",
      // Always the buyer's own customer: without it Stripe makes a new customer for every
      // checkout, and a payment on that one would be for nobody we know.
      customer: input.providerCustomerId,
      "line_items[0][price]": this.options.pricePlus,
      "line_items[0][quantity]": "1",
      // For a person reading Stripe's dashboard. Nothing of ours reads either back: which
      // buyer a delivery is about is the stored binding's to say (docs/billing.md, rule 8).
      client_reference_id: input.customerRef,
      [`subscription_data[metadata][${CUSTOMER_METADATA_KEY}]`]: input.customerRef,
      success_url: this.options.returnUrl,
      cancel_url: this.options.returnUrl,
    });
    const answer = await this.post("/v1/checkout/sessions", form, input.idempotencyKey);
    const read = z.object({ id: z.string().regex(STRIPE_ID), url: z.string() }).safeParse(answer);
    if (!read.success) {
      throw new PaymentsError("Stripe's checkout answer could not be read", { status: 200 });
    }
    const url = paymentPage(read.data.url);
    if (!url) {
      throw new PaymentsError("Stripe's checkout answer named a page not on its own hosts", {
        status: 200,
      });
    }
    return { url, sessionId: read.data.id };
  }

  async createPortal(input: { providerCustomerId: string }): Promise<{ url: string }> {
    if (!STRIPE_ID.test(input.providerCustomerId)) {
      throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
    }
    const form = new URLSearchParams({
      customer: input.providerCustomerId,
      return_url: this.options.returnUrl,
    });
    const answer = await this.post("/v1/billing_portal/sessions", form);
    const read = z.object({ url: z.string() }).safeParse(answer);
    if (!read.success) {
      throw new PaymentsError("Stripe's portal answer could not be read", { status: 200 });
    }
    const url = paymentPage(read.data.url);
    if (!url) {
      throw new PaymentsError("Stripe's portal answer named a page not on its own hosts", {
        status: 200,
      });
    }
    return { url };
  }

  /**
   * Lists the customer's subscriptions (`GET /v1/subscriptions` with `customer` and
   * `status=all`, which Stripe needs to include the ended ones) and reads the plan from those
   * that hold the Plus price (`STRIPE_PRICE_PLUS`), by the price id on their items; any other
   * subscription is left out, whatever its state. One page of 100, the most Stripe gives in one: a buyer has one subscription at a time,
   * and a customer with more than a page of them is refused rather than half read.
   */
  async presentState(input: { providerCustomerId: string }): Promise<PresentState> {
    if (!STRIPE_ID.test(input.providerCustomerId)) {
      throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
    }
    const query = new URLSearchParams({
      customer: input.providerCustomerId,
      status: "all",
      limit: "100",
    });
    const answer = await this.request("GET", `/v1/subscriptions?${query.toString()}`);
    const read = SubscriptionList.safeParse(answer);
    if (!read.success || read.data.has_more) {
      throw new PaymentsError("Stripe's list of subscriptions could not be read", {
        status: 200,
      });
    }
    // Only a subscription to the Plus price is Plus. A customer of ours may hold another
    // subscription made at the provider for something else, and that one gives nothing here.
    const plusOnly = read.data.data.filter((subscription) =>
      (subscription.items?.data ?? []).some((item) => item.price === this.options.pricePlus),
    );
    // The newest first, so that of two that give Plus, or of none, the latest is the one kept.
    const newest = plusOnly.sort((a, b) => b.created - a.created);
    const giving = newest.find((subscription) => PLUS_STATES.has(subscription.status));
    const shown = giving ?? newest[0];
    return {
      plan: giving ? "plus" : "free",
      providerSubscriptionId: shown?.id ?? null,
      status: shown?.status ?? "none",
    };
  }

  private post(path: string, form: URLSearchParams, idempotencyKey?: string): Promise<unknown> {
    return this.request("POST", path, form, idempotencyKey);
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    form?: URLSearchParams,
    idempotencyKey?: string,
  ): Promise<unknown> {
    const send = this.options.fetch ?? globalThis.fetch;
    const base = (this.options.baseUrl ?? STRIPE_DEFAULT_BASE_URL).replace(/\/$/, "");
    let response: Response;
    try {
      response = await send(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.options.secretKey}`,
          ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
          // Stripe answers a repeat of the same key with the first answer, so a retry of the
          // same event never makes a second checkout.
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
        ...(form ? { body: form.toString() } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      // The runtime's words can quote the address or the reason, so none of them is kept.
      throw new PaymentsError("Stripe could not be reached or did not answer in time");
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new PaymentsError("Stripe's answer was not JSON", { status: response.status });
    }
    if (!response.ok) {
      const type = z.object({ error: z.object({ type: z.string() }) }).safeParse(body);
      const code = type.success ? ERROR_TYPE_CODES[type.data.error.type] : undefined;
      throw new PaymentsError("Stripe refused the request", { status: response.status, code });
    }
    return body;
  }
}

/** What inbound redaction puts in the place of a payment link (src/secrets/redact.ts). */
const PAYMENT_LINK_REMOVED = "[link removed]";

/**
 * The address Stripe answered, written as the parser writes it, when it is one of Stripe's
 * own payment pages: https, on one of the hosts that inbound redaction removes
 * (src/secrets/redact.ts), on no other port and with no user name; otherwise undefined. A link
 * on any other host would go out, and come back pasted, with nothing to take it out again.
 *
 * The parsed form is what is sent, not Stripe's own spelling: "https://billing.stripe.com:443/"
 * passes the parser's checks, and redaction, which looks for the path straight after the host,
 * would not remove it as written. And the parsed form is refused unless redaction, given it
 * alone, removes every character of it, so a page that ends in a full stop or holds a bracket
 * is never sent half removable.
 */
function paymentPage(value: string): string | undefined {
  if (value.length > 2048 || /\s/.test(value)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const onOwnHost =
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    PAYMENT_PAGE_HOSTS.includes(url.hostname);
  if (!onOwnHost || redactInbound(url.href) !== PAYMENT_LINK_REMOVED) {
    return undefined;
  }
  return url.href;
}

export interface StripeSignatureInput {
  secret: string;
  /** The Stripe-Signature header. */
  header: string | undefined;
  /** The body exactly as received. */
  body: Uint8Array;
  now: Date;
}

/**
 * Checks a delivery against the endpoint's signing secret: an HMAC-SHA256, under the secret,
 * of the timestamp, a dot and the raw body, compared in constant time with each v1 signature
 * in the header. Nothing in the body is read before this passes.
 */
export function verifyStripeSignature(
  input: StripeSignatureInput,
): { ok: true } | { ok: false; reason: string } {
  if (!input.header) {
    return { ok: false, reason: "the signature header is missing" };
  }
  let timestamp: string | undefined;
  const signatures: string[] = [];
  for (const part of input.header.split(",").slice(0, MAX_SIGNATURES * 3)) {
    const at = part.indexOf("=");
    const key = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (at <= 0) {
      continue;
    }
    if (key === "t" && timestamp === undefined) {
      timestamp = value;
    } else if (key === "v1" && signatures.length < MAX_SIGNATURES) {
      signatures.push(value);
    }
  }
  if (timestamp === undefined || signatures.length === 0) {
    return { ok: false, reason: "the signature header has no timestamp or no v1 signature" };
  }
  if (!/^[0-9]{1,12}$/.test(timestamp)) {
    return { ok: false, reason: "the timestamp is not unix seconds" };
  }
  // Refused by the same margin from the future, so a captured delivery cannot be given a
  // longer life.
  const apart = Math.abs(input.now.getTime() / 1000 - Number(timestamp));
  if (!(apart <= STRIPE_TIMESTAMP_TOLERANCE_SECONDS)) {
    return { ok: false, reason: "the timestamp is too far from now" };
  }
  // Over the bytes as they arrived. Decoding the body to text and back could change them.
  const expected = createHmac("sha256", input.secret)
    .update(Buffer.from(`${timestamp}.`, "utf8"))
    .update(input.body)
    .digest();
  for (const signature of signatures) {
    if (!/^[0-9a-f]{64}$/.test(signature)) {
      continue;
    }
    const given = Buffer.from(signature, "hex");
    if (given.length === expected.length && timingSafeEqual(given, expected)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: "no signature matched" };
}

export type StripeEvent =
  | { kind: "change"; change: ProviderChange }
  | { kind: "ignored"; reason: string }
  | { kind: "unreadable"; reason: string };

const Envelope = z.object({
  id: z.string().regex(STRIPE_ID),
  type: z.string().max(100),
  data: z.object({ object: z.unknown() }),
});

/** A field that is Stripe's id for something, or an expanded object with one. */
const IdOrObject = z
  .union([z.string(), z.object({ id: z.string() }).loose()])
  .nullish()
  .transform((value) => {
    const id = typeof value === "string" ? value : value?.id;
    return id !== undefined && STRIPE_ID.test(id) ? id : null;
  });

/**
 * The customer an event's object names: its id, an expanded object with one, or null. Every
 * object read here carries the field, so one without it is not the object it claims to be.
 */
const CustomerField = z
  .union([z.string(), z.object({ id: z.string() }).loose(), z.null()])
  .transform((value) => {
    const id = typeof value === "string" ? value : value?.id;
    return id !== undefined && STRIPE_ID.test(id) ? id : null;
  });

/** A Checkout Session, and an Invoice: each names its customer and, when it has one, a subscription. */
const NamesCustomer = z.object({ customer: CustomerField, subscription: IdOrObject });

const Subscription = z.object({
  id: z.string().regex(STRIPE_ID),
  customer: CustomerField,
});

/**
 * The deliveries that are a prompt to ask Stripe for the customer's plan (docs/billing.md,
 * "The webhook"), and the kind of object each carries. Which one arrived decides nothing: a
 * checkout not yet paid, a delayed payment that settled or failed, a subscription made,
 * changed or ended, and an invoice paid or not are all read the same way.
 */
const PROMPTS: Record<string, "names_customer" | "subscription"> = {
  "checkout.session.completed": "names_customer",
  "checkout.session.async_payment_succeeded": "names_customer",
  "checkout.session.async_payment_failed": "names_customer",
  "customer.subscription.created": "subscription",
  "customer.subscription.updated": "subscription",
  "customer.subscription.deleted": "subscription",
  "invoice.paid": "names_customer",
  "invoice.payment_failed": "names_customer",
};

/** The subscription states in which the buyer has Plus. Any other state is the free plan. */
const PLUS_STATES = new Set(["active", "trialing"]);

/** A page of a customer's subscriptions, as `GET /v1/subscriptions` answers. */
const SubscriptionList = z.object({
  data: z
    .array(
      z.object({
        id: z.string().regex(STRIPE_ID),
        status: z.string().regex(/^[a-z_]{1,60}$/),
        /** Unix seconds. */
        created: z.number().int(),
        /**
         * What the subscription is for: each item's price, an expanded object in Stripe's
         * answers (its id read here). A subscription with none read is for nothing we sell.
         */
        items: z
          .object({
            data: z.array(z.object({ price: IdOrObject }).loose()).max(100),
          })
          .loose()
          .nullish(),
      }),
    )
    .max(100),
  has_more: z.boolean(),
});

/**
 * Which provider customer a verified delivery is a prompt to ask about (docs/billing.md, "The
 * webhook"). Only the customer's id is read, and the subscription's where the object has one,
 * for the record: the plan comes from what Stripe says when asked (rule 12), never from the
 * event, so nothing else in it is read. Which buyer it is about is not settled here either:
 * the provider's customer id decides that from the stored binding, and nothing else in the
 * delivery is read as naming a buyer, not the client reference nor the metadata, which we set
 * only for a person reading Stripe's dashboard. The event's id becomes the id of our event, so
 * a repeat delivery is dropped by the router. `provider` is the name of the adapter whose ids
 * these are: "stripe", or the stand-in's, which signs its deliveries as Stripe does.
 */
export function readStripeEvent(payload: unknown, provider = "stripe"): StripeEvent {
  const envelope = Envelope.safeParse(payload);
  if (!envelope.success) {
    return { kind: "unreadable", reason: "the delivery is not a Stripe event" };
  }
  const { id, type, data } = envelope.data;
  const shape = PROMPTS[type];
  if (!shape) {
    return { kind: "ignored", reason: "an event that is no prompt to ask for a plan" };
  }
  const base = {
    type: "billing.changed" as const,
    source: "billing" as const,
    externalId: id,
    provider,
  };
  if (shape === "subscription") {
    const subscription = Subscription.safeParse(data.object);
    if (!subscription.success) {
      return { kind: "unreadable", reason: "a subscription could not be read" };
    }
    return {
      kind: "change",
      change: {
        ...base,
        providerCustomerId: subscription.data.customer,
        providerSubscriptionId: subscription.data.id,
      },
    };
  }
  const object = NamesCustomer.safeParse(data.object);
  if (!object.success) {
    return { kind: "unreadable", reason: "a checkout or an invoice could not be read" };
  }
  return {
    kind: "change",
    change: {
      ...base,
      providerCustomerId: object.data.customer,
      providerSubscriptionId: object.data.subscription,
    },
  };
}
