/**
 * Stripe, for charging a buyer for a plan or a Buying Pass (docs/billing.md), called over plain
 * HTTPS.
 *
 * Written from Stripe's published API reference and its guide to checking webhook signatures,
 * read from memory on 2026-11-27 and not compared with the live pages: making a Customer (and
 * that an Idempotency-Key is kept for about a day), making a Checkout Session for an existing
 * customer, making a Billing Portal session, listing a customer's subscriptions to one price
 * (the `price` filter with `status=all`, and the next page by `starting_after`), the shape of
 * an error answer, the Stripe-Signature header, and the eight events read below with the
 * `customer` and `subscription` fields of their objects (an invoice's subscription read from
 * its top-level field only). Its tests pass their own fetch and sign their own deliveries.
 *
 * RUN AGAINST STRIPE IN TEST MODE BY THIS FILE ON 2026-11-29, IN PART, between 01:16 and 01:32
 * UTC (the evening of 28 November in Miami), on one machine with a local PGlite database, with
 * a test secret key and texting through Linq to one real phone. A first request was refused
 * and reported as "Stripe refused the request", because the price in STRIPE_PRICE_PLUS belonged
 * to a different test environment of the account than the secret key; which call was refused
 * was not recorded. With the settings corrected: `POST /v1/customers` made the buyer's
 * customer; `POST /v1/checkout/sessions` made a checkout in subscription mode for that
 * customer and the Plus price, and its page's address passed the check of Stripe's hosts
 * (`paymentPage`); the buyer paid on that page with Stripe's published test card;
 * `GET /v1/subscriptions` read the present state, and the plan became Plus; and
 * `POST /v1/billing_portal/sessions` made a portal page (a call removed on 2026-12-01, when Plus
 * came to be managed on the account page). Plus was the one plan then; it was retired on
 * 2026-12-06 for the owner plan's four prices, and none of what follows has met Stripe since. About a dozen deliveries, forwarded by
 * Stripe's command-line tool, version 1.55.15 (`stripe listen --all-snapshot --forward-to
 * localhost:3000/webhooks/stripe`) and signed with that listener's secret, passed
 * `verifyStripeSignature`; `readStripeEvent` took three as prompts to ask and the rest as
 * ignored.
 *
 * NOT RUN against Stripe by this file: a delivery signed by Stripe's own servers to a
 * registered endpoint (only the listener's), a subscription ending, a failed or asynchronous
 * payment, a repeat of the same delivery, and anything in live mode. Keep this notice true as
 * more is run.
 *
 * THE API VERSION HEADER HAS MET NO LIVE SERVICE: every request now sends `Stripe-Version:
 * 2026-11-18.endive` (`STRIPE_API_VERSION`, added on 2026-12-03, the version current on the day
 * the pages were read). The test-mode run of 2026-11-29 above sent no version, so it ran at the
 * account's default; nothing has been sent to Stripe with this header. A delivery takes the
 * version of its webhook endpoint, which is to be made with this same one. With this version an
 * invoice carries its subscription under `parent.subscription_details.subscription` and not at
 * its top level, so `readStripeEvent` finds no subscription id on an invoice delivery; that id is
 * kept for the record only, and the buyer is found by the customer, so nothing reads it.
 *
 * THE PLAN CHECKOUT'S `allowed_payment_method_types[0]=card` HAS MET NO LIVE SERVICE: added to
 * `createCheckout` on 2026-12-03. The test-mode run of 2026-11-29 paid with a card on a checkout
 * that did not send it.
 *
 * THE OWNER PLAN'S CALLS HAVE MET NO LIVE SERVICE: the checkout for one of four prices,
 * `subscription_data[trial_end]` on it, `expirePlanCheckout`, and `presentState` reading every
 * subscription of the customer (no `price` filter) and the plan and term from each one's item's
 * price, were written on 2026-12-06 from Stripe's pages as read that day: "Create a Checkout
 * Session" (`subscription_data.trial_end`, "Unix timestamp representing the end of the trial
 * period", which "Has to be at least 48 hours in the future"; `payment_method_collection`, which
 * "Defaults to `always`", so the card is taken at the checkout), "Configure trial offers on
 * subscriptions" (a subscription in a trial is `trialing`), "How products and prices work" (a
 * product for each tier and a price for each interval), "Change the price of existing
 * subscriptions" (the plan is the item's `items.data.price.id`) and "Expire a Checkout Session".
 * Only the tests' own fetch has answered them.
 *
 * THE BUYING PASS'S CALLS HAVE MET NO LIVE SERVICE: `createPassCheckout`, `expireCheckout`,
 * `presentPass` (with its lookup of a promotion code) and `readPassPrompt` were written on
 * 2026-11-29 from Stripe's API reference as read that day on docs.stripe.com: "Create a
 * Checkout Session" (`mode=payment`, `customer`, `line_items`, `allow_promotion_codes`,
 * `allowed_payment_method_types`, `payment_intent_data[metadata]`, and that a session expires 24
 * hours after it is made unless told otherwise; the session it answers with carries
 * `amount_subtotal` and `currency`), "The Checkout Session object" (`status` open, complete or expired;
 * `payment_status` paid, unpaid or no_payment_required; `mode`, `customer`, `payment_intent`,
 * `amount_total`, and `total_details.breakdown`, returned only when expanded, with each
 * discount's `promotion_code` id), "Expire a Checkout Session" (`POST
 * /v1/checkout/sessions/{id}/expire`, for an open session only, and an error otherwise), "The
 * Promotion Code object" (`code`: letters, digits and dashes) and "Expanding responses" (at most
 * four levels deep, which is why a code's words are asked for in a second request). Only the
 * tests' own fetch has answered them. Nor have `refundPass`, the payment's charge that
 * `presentPass` expands (`payment_intent.latest_charge`) and the reading of the deliveries about a
 * pass's payment, written the same day from "Create a refund", "The Charge object", "The
 * PaymentIntent object", "The Dispute object" and the guide "Refund and cancel payments".
 *
 * THE CALLS THAT MANAGE THE PLAN ON THE ACCOUNT PAGE HAVE MET NO LIVE SERVICE, in test mode or live:
 * `setEndAtPeriodEnd`, `cancelNow`, `createCardSetup`, `readCardSetup`, `readSubscription`,
 * `setSubscriptionCard`, `readCheckout`, the return paths and `expires_at` of `createCheckout`,
 * the two facts about the period read by `presentState` (from the item on one of our prices) and its
 * choice of an overdue subscription, and `readCardSetupPrompt`. They were written on 2026-12-01
 * from Stripe's pages as read that day on docs.stripe.com: "Cancel subscriptions"
 * (`cancel_at_period_end` true, and false to undo it before the period ends; `DELETE
 * /v1/subscriptions/{id}` to cancel at once, after which the subscription's open and draft
 * invoices have `auto_advance` set to false, which pauses their automatic collection), "The
 * Checkout Session object" (`status` open, complete or expired; `expires_at`; `url`, present
 * only while the session is active), the Subscription object (`cancel_at_period_end`, and
 * `default_payment_method`, which takes precedence over the customer's
 * `invoice_settings.default_payment_method`), the changelog of `2025-03-31.basil` (the
 * period's end moved from the subscription to each item, `items.data.current_period_end`),
 * "Save and reuse payment methods" (a SetupIntent for a customer, confirmed by Stripe.js, which
 * saves the card to the customer and does not make it the default), and "Idempotent requests".
 * The name of the delivery `setup_intent.succeeded` was not on a page read that day. Only the
 * tests' own fetch has answered them.
 *
 * DELETING THE CUSTOMER HAS MET NO LIVE SERVICE: `deleteCustomer` (`DELETE /v1/customers/{id}`)
 * and `customerPresence` (`GET /v1/customers/{id}`) were written on 2026-12-01 from Stripe's API
 * reference as read that day on docs.stripe.com: "Delete a customer", "Retrieve a customer",
 * "Idempotent requests", "Errors", "Error codes", "Advanced error handling" and "List
 * subscriptions" (docs/billing.md, "Deleting the provider's customer"). Only the tests' own
 * fetch has answered them. A buyer's deletion calls them (src/deletion/deletions.ts).
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { PAYMENT_PAGE_HOSTS, redactInbound } from "../secrets/redact.js";
import {
  CARD_SETUP_ID,
  CARD_SETUP_USE,
  type CardSetupState,
  type CheckoutCredit,
  type CheckoutPresent,
  type CheckoutReturn,
  CREDIT_ID,
  checkCheckoutCredit,
  checkReturnPath,
  creditCouponId,
  creditCouponKey,
  type MadeCheckout,
  type PassCheckout,
  type PassPresent,
  type PaymentsAdapter,
  PaymentsAlreadyRefunded,
  PaymentsError,
  PaymentsRefused,
  type PresentState,
  type ProviderRefundRecord,
} from "./payments.js";
import { type OwnerPlan, type PlanPrice, type PlanTerm, priceById, priceOf } from "./prices.js";
import { readSubscriptionStatus, type SubscriptionStatus, statusMeaning } from "./status.js";
import type { ProviderChange } from "./types.js";

export const STRIPE_DEFAULT_BASE_URL = "https://api.stripe.com";
/**
 * The API version every request is sent with, as its `Stripe-Version` header (by `exchange`, the
 * one function every request goes through), so the shape of each answer is fixed here and not by
 * the account's default. The version current on 2026-12-03, the day the pages this adapter was
 * last checked against were read on docs.stripe.com. Nothing has met Stripe with this header: the
 * test-mode run of 2026-11-29 sent no version. A delivery to the webhook takes the version of
 * its endpoint, not of a request, so the live endpoint is made with this same version
 * (docs/deploy.md, step 10).
 */
export const STRIPE_API_VERSION = "2026-11-18.endive";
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

/**
 * The metadata key under which a checkout for a plan carries the first charge's time it was made
 * with: the `subscription_data[trial_end]` in whole seconds, or "none". The Checkout Session object
 * returns its `metadata` and not its `subscription_data` ("The Checkout Session object" on
 * docs.stripe.com, read 2026-12-07, lists no subscription_data among its attributes), so this is
 * how a session read back says when its first payment is taken.
 */
export const TRIAL_METADATA_KEY = "ambaron_trial_end";

/** The metadata value of a checkout's first charge's time, as `TRIAL_METADATA_KEY` holds it. */
export function trialMetadata(trialEnd: Date | null | undefined): string {
  return trialEnd ? String(Math.floor(trialEnd.getTime() / 1000)) : "none";
}

/**
 * The first charge's time a checkout's metadata names: a time, null for "none", or undefined when
 * it names neither (a checkout made before the key, or not ours), which is never taken as either.
 */
export function trialFromMetadata(
  metadata: Record<string, string> | null | undefined,
): Date | null | undefined {
  const value = metadata?.[TRIAL_METADATA_KEY];
  if (value === "none") {
    return null;
  }
  if (value === undefined || !/^[1-9][0-9]{0,10}$/.test(value)) {
    return undefined;
  }
  return epochSeconds(Number(value)) ?? undefined;
}

/** Stripe's ids are letters, digits and underscores. Nothing else is stored as one. */
const STRIPE_ID = /^[A-Za-z0-9_]{1,200}$/;

/**
 * Our own numbers for the kinds of error Stripe names in an error answer. An error carries
 * the number and never Stripe's words, which can repeat what was sent.
 */
/**
 * The HTTP statuses of an error answer that are a refusal with nothing done: a request Stripe
 * would not take (400), a card error (402) and an object it does not know (404). A 409 (a key
 * still in use), a 429 and every 5xx are not: the request may yet go through.
 */
const REFUSED = new Set([400, 402, 404]);

const ERROR_TYPE_CODES: Record<string, number> = {
  api_error: 1,
  card_error: 2,
  idempotency_error: 3,
  invalid_request_error: 4,
};

export interface StripePaymentsOptions {
  secretKey: string;
  /**
   * The owner plan's prices (src/billing/prices.ts): a subscription is ours, and of a plan and a
   * term, only by an item on one of them. Empty, no plan checkout can be made and every customer
   * reads as free.
   */
  planPrices: readonly PlanPrice[];
  /** The id of the Buying Pass's one-time price. Left out, no pass checkout can be made. */
  pricePass?: string | undefined;
  /** Step 4: the id of the repair job's one-time price. Left out, no job checkout can be made. */
  priceRepairJob?: string | undefined;
  /**
   * The website's address. The buyer is sent back to it after a checkout, or to a path on it
   * when the checkout names one (`returnTo`).
   */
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
      throw new PaymentsError("Stripe's customer answer could not be read");
    }
    return { providerCustomerId: read.data.id };
  }

  planPriceId(plan: OwnerPlan, term: PlanTerm): string | undefined {
    return priceOf(this.options.planPrices, plan, term)?.id;
  }

  async createCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
    plan: OwnerPlan;
    term: PlanTerm;
    trialEnd?: Date | undefined;
    returnTo?: CheckoutReturn | undefined;
    credit?: CheckoutCredit | undefined;
    expiresAt?: Date | undefined;
  }): Promise<MadeCheckout> {
    if (!STRIPE_ID.test(input.providerCustomerId)) {
      throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
    }
    const priceId = this.planPriceId(input.plan, input.term);
    if (!priceId) {
      throw new PaymentsError("the plan has no price");
    }
    // A credit's coupon never beside a trial, and an end inside Stripe's range, before anything is
    // sent (`checkCheckoutCredit`). Our clock decides the range; Stripe's own refuses the rest.
    checkCheckoutCredit(input, new Date());
    // Whole seconds, as Stripe reads a time. The billing service gives a trial's end only when it
    // is past Stripe's 48 hours (CHECKOUT_TRIAL_MIN_HOURS in src/billing/service.ts).
    const trialEnd =
      input.trialEnd === undefined ? undefined : Math.floor(input.trialEnd.getTime() / 1000);
    if (trialEnd !== undefined && (!Number.isSafeInteger(trialEnd) || trialEnd <= 0)) {
      throw new PaymentsError("a checkout's trial end is not a time");
    }
    // Paths on our own site only, joined to the website's address: a checkout never sends the
    // buyer anywhere else.
    const back = (path: string | undefined) =>
      path === undefined
        ? this.options.returnUrl
        : `${this.options.returnUrl.replace(/\/$/, "")}${checkReturnPath(path)}`;
    const successUrl = back(input.returnTo?.successPath);
    const cancelUrl = back(input.returnTo?.cancelPath);
    const form = new URLSearchParams({
      mode: "subscription",
      // Always the buyer's own customer: without it Stripe makes a new customer for every
      // checkout, and a payment on that one would be for nobody we know.
      customer: input.providerCustomerId,
      "line_items[0][price]": priceId,
      "line_items[0][quantity]": "1",
      // For a person reading Stripe's dashboard. Nothing of ours reads either back: which
      // buyer a delivery is about is the stored binding's to say (docs/billing.md, rule 8).
      client_reference_id: input.customerRef,
      [`subscription_data[metadata][${CUSTOMER_METADATA_KEY}]`]: input.customerRef,
      success_url: successUrl,
      cancel_url: cancelUrl,
      // Cards only (wallets that pay by card among them), as the pass's checkout. Stripe's page
      // on Smart Retries (read 2026-12-03) says it does not retry a failed payment by Cash App Pay
      // or Amazon Pay: it makes one attempt and the subscription moves at once to the outcome set
      // for when all retries fail, so a renewal by either would skip the retry period in which
      // the plan stays on (docs/billing.md, rule 12).
      "allowed_payment_method_types[0]": "card",
      // The first charge at the end of a plan granted by a purchase: the card is still taken now
      // (payment_method_collection's default, "always"), and nothing is charged before then.
      ...(trialEnd === undefined ? {} : { "subscription_data[trial_end]": String(trialEnd) }),
      // The same time where a session read back shows it (TRIAL_METADATA_KEY).
      [`metadata[${TRIAL_METADATA_KEY}]`]: trialMetadata(input.trialEnd),
      // The Buying Pass credit whose coupon it carries, or "none", for the same reason: a session
      // read back says what it was made with (CREDIT_METADATA_KEY).
      [`metadata[${CREDIT_METADATA_KEY}]`]: input.credit?.creditId ?? "none",
      // The credit's one-time coupon off the first bill ("Create a Checkout Session", `discounts`:
      // "Currently, only up to one may be specified"). No `allow_promotion_codes` is ever sent here.
      ...(input.credit ? { "discounts[0][coupon]": input.credit.couponId } : {}),
      // A credit lapsing within the day: the checkout ends with it.
      ...(input.expiresAt === undefined
        ? {}
        : { expires_at: String(Math.floor(input.expiresAt.getTime() / 1000)) }),
    });
    const answer = await this.post("/v1/checkout/sessions", form, input.idempotencyKey);
    const read = z
      .object({
        id: z.string().regex(STRIPE_ID),
        url: z.string(),
        expires_at: z.unknown(),
        metadata: z.record(z.string(), z.string()).nullable().optional(),
        discounts: z.array(SessionDiscount).max(20).nullable().optional(),
      })
      .safeParse(answer);
    if (!read.success) {
      throw new PaymentsError("Stripe's checkout answer could not be read");
    }
    // The first charge's time is the session's own, as Stripe answers it, and must be the one asked.
    const madeTrial = trialFromMetadata(read.data.metadata);
    const askedTrial = trialEnd === undefined ? null : new Date(trialEnd * 1000);
    if (madeTrial === undefined || madeTrial?.getTime() !== askedTrial?.getTime()) {
      throw new PaymentsError("Stripe's checkout answer could not be read");
    }
    // So is the credit: the metadata names the one asked for (or none), and the discounts carry its
    // coupon and no other.
    const madeCredit = creditFromMetadata(read.data.metadata);
    const coupons = couponsOf(read.data.discounts);
    if (
      madeCredit === undefined ||
      madeCredit !== (input.credit?.creditId ?? null) ||
      coupons.length !== (input.credit ? 1 : 0) ||
      (input.credit !== undefined && coupons[0] !== input.credit.couponId)
    ) {
      throw new PaymentsError("Stripe's checkout answer could not be read");
    }
    const url = paymentPage(read.data.url);
    if (!url) {
      throw new PaymentsError("Stripe's checkout answer named a page not on its own hosts");
    }
    // When it stops being payable: the billing code makes no second checkout before then.
    const expiresAt = epochSeconds(read.data.expires_at);
    if (!expiresAt) {
      throw new PaymentsError("Stripe's checkout answer could not be read");
    }
    return {
      url,
      sessionId: read.data.id,
      expiresAt,
      priceId,
      trialEnd: madeTrial ?? null,
      creditId: madeCredit,
    };
  }

  /**
   * A Buying Pass credit's one-time coupon (`POST /v1/coupons`, "Create a coupon" on
   * docs.stripe.com, read 2026-12-07): our own `id`, `amount_off` in cents in `usd`,
   * `duration=once` ("Applies to the first charge from a subscription with this coupon applied"),
   * `max_redemptions=1`, `redeem_by` at the credit's lapse, a name Stripe shows on invoices and
   * receipts, and the credit in its metadata, under the key `pass-credit-coupon-<credit id>`. A
   * coupon moves no money, so a later press may send the same create again under the same key, as
   * `ensureCustomer` does; inside one press it is sent once. Stripe's `resource_already_exists`
   * ("A resource with a user-specified ID (for example, plan or coupon) already exists", "Error
   * codes", read 2026-12-07), a 408, 409, 429 or 5xx, and no answer are each settled by one read of
   * the fixed id (`GET /v1/coupons/{id}`): found, it is held to the same checks; not found, this
   * throws. Not yet run against Stripe.
   */
  async ensureCreditCoupon(input: {
    creditId: string;
    amountCents: number;
    redeemBy: Date;
  }): Promise<{ couponId: string; valid: boolean }> {
    const couponId = creditCouponId(input.creditId);
    if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
      throw new PaymentsError("the credit is not a whole number of cents above zero");
    }
    const redeemBy = Math.floor(input.redeemBy.getTime() / 1000);
    if (!Number.isSafeInteger(redeemBy) || redeemBy <= 0) {
      throw new PaymentsError("a coupon's last day is not a time");
    }
    const form = new URLSearchParams({
      id: couponId,
      amount_off: String(input.amountCents),
      currency: "usd",
      duration: "once",
      max_redemptions: "1",
      redeem_by: String(redeemBy),
      name: CREDIT_COUPON_NAME,
    });
    form.set(`metadata[${CREDIT_METADATA_KEY}]`, input.creditId);
    let answer: unknown;
    try {
      answer = await this.post("/v1/coupons", form, creditCouponKey(input.creditId));
    } catch (error) {
      const status = error instanceof PaymentsError ? error.details.status : undefined;
      const exists =
        error instanceof PaymentsError && error.details.stripeCode === "resource_already_exists";
      // A refusal with a reason other than "already exists" made nothing: thrown as it is.
      if (status !== undefined && REFUSED.has(status) && !exists) {
        throw error;
      }
      // Already there, or an outcome not known: one read of the fixed id.
      answer = await this.request("GET", `/v1/coupons/${couponId}`);
    }
    return { couponId, valid: checkCoupon(answer, { ...input, couponId, redeemBy }) };
  }

  /**
   * Expires one open checkout for a plan (`POST /v1/checkout/sessions/{id}/expire`). The answer
   * must be that session, of the bound customer, in `mode=subscription` and now expired, or it is
   * refused in fixed words. Stripe refuses a session that is not open, and that refusal is thrown.
   */
  async expirePlanCheckout(input: {
    providerCustomerId: string;
    sessionId: string;
  }): Promise<void> {
    checkIds(input);
    const answer = await this.post(
      `/v1/checkout/sessions/${input.sessionId}/expire`,
      new URLSearchParams(),
    );
    const read = PlanSession.safeParse(answer);
    if (!read.success || read.data.id !== input.sessionId) {
      throw new PaymentsError("Stripe's checkout answer could not be read");
    }
    if (read.data.customer !== input.providerCustomerId) {
      throw new PaymentsError("the checkout is not for the buyer's provider customer");
    }
    if (read.data.mode !== "subscription") {
      throw new PaymentsError("the checkout is not a subscription");
    }
    if (read.data.status !== "expired") {
      throw new PaymentsError("Stripe's checkout answer could not be read");
    }
  }

  /**
   * One checkout for a plan as Stripe says it is now (`GET /v1/checkout/sessions/{id}`): open, with
   * its page (Stripe gives the page only while it is open, held to Stripe's hosts as a new one's
   * is), complete or expired. The answer must be the session asked about, for the bound
   * customer, and in `mode=subscription`, or it is refused in fixed words.
   */
  async readCheckout(input: {
    providerCustomerId: string;
    sessionId: string;
  }): Promise<CheckoutPresent> {
    checkIds(input);
    const answer = await this.request("GET", `/v1/checkout/sessions/${input.sessionId}`);
    const read = PlanSession.safeParse(answer);
    if (!read.success || read.data.id !== input.sessionId) {
      throw new PaymentsError("Stripe's checkout answer could not be read");
    }
    if (read.data.customer !== input.providerCustomerId) {
      throw new PaymentsError("the checkout is not for the buyer's provider customer");
    }
    if (read.data.mode !== "subscription") {
      throw new PaymentsError("the checkout is not a subscription");
    }
    const creditId = creditFromMetadata(read.data.metadata);
    if (read.data.status === "expired") {
      return { status: "expired", creditId };
    }
    if (read.data.status === "complete") {
      // What its discounts took off ("The Checkout Session object": `total_details`, "Tax and
      // discount details for the computed total amount"; its `amount_discount` is "the sum of all
      // the discounts" in Stripe's own Node library's types, read 2026-12-07), so a tax added
      // later does not change the figure compared.
      const discount = read.data.total_details?.amount_discount;
      return {
        status: "complete",
        creditId,
        coupons: couponsOf(read.data.discounts),
        discountCents: typeof discount === "number" ? discount : null,
      };
    }
    const url =
      read.data.status === "open" && read.data.url ? paymentPage(read.data.url) : undefined;
    if (!url) {
      throw new PaymentsError("Stripe's checkout answer could not be read");
    }
    return { status: "open", url, trialEnd: trialFromMetadata(read.data.metadata), creditId };
  }

  /**
   * Sets `cancel_at_period_end` on one subscription (`POST /v1/subscriptions/{id}`): true ends
   * the plan at the end of the paid period, false undoes that before it ends. No idempotency key:
   * the request sets one flag to one value, so a second does nothing more, and a key would make
   * Stripe answer a later press the other way with the first press's saved answer. The answer
   * must name the same subscription and customer, or it is refused, and what it says of the
   * flag is returned.
   */
  async setEndAtPeriodEnd(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
    end: boolean;
  }): Promise<{ endsAtPeriodEnd: boolean }> {
    checkSubscriptionIds(input);
    const form = new URLSearchParams({ cancel_at_period_end: input.end ? "true" : "false" });
    const answer = await this.post(`/v1/subscriptions/${input.providerSubscriptionId}`, form);
    const read = UpdatedSubscription.safeParse(answer);
    if (!read.success) {
      throw new PaymentsError("Stripe's subscription answer could not be read");
    }
    if (
      read.data.id !== input.providerSubscriptionId ||
      read.data.customer !== input.providerCustomerId
    ) {
      throw new PaymentsError(
        "Stripe's subscription answer named another subscription or customer",
      );
    }
    return { endsAtPeriodEnd: read.data.cancel_at_period_end === true };
  }

  /**
   * Cancels one subscription at once (`DELETE /v1/subscriptions/{id}`), for one whose payment
   * failed (past_due or unpaid). Stripe's guide to cancelling says its open invoices then stop being collected
   * automatically. No idempotency key, for the reason `setEndAtPeriodEnd` gives: Stripe refuses
   * to cancel a cancelled subscription. The answer must name the same subscription and customer
   * and say `canceled`, or it is refused in fixed words.
   */
  async cancelNow(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
  }): Promise<void> {
    checkSubscriptionIds(input);
    const answer = await this.request(
      "DELETE",
      `/v1/subscriptions/${input.providerSubscriptionId}`,
    );
    const read = UpdatedSubscription.safeParse(answer);
    if (!read.success) {
      throw new PaymentsError("Stripe's subscription answer could not be read");
    }
    if (
      read.data.id !== input.providerSubscriptionId ||
      read.data.customer !== input.providerCustomerId
    ) {
      throw new PaymentsError(
        "Stripe's subscription answer named another subscription or customer",
      );
    }
    if (read.data.status !== "canceled") {
      throw new PaymentsError("Stripe's subscription answer did not say it was cancelled");
    }
  }

  /**
   * One subscription as Stripe says it is now (`GET /v1/subscriptions/{id}`): the card it charges,
   * its own `default_payment_method` (an id or an expanded object with one, or null when it has
   * none of its own), and its `status`, or null when the answer has none. The answer must be that
   * subscription, of that customer, and a state that is none of Stripe's eight is refused, as in
   * `presentState`: a cancel at once is confirmed by this state.
   */
  async readSubscription(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
  }): Promise<{ paymentMethodId: string | null; status: SubscriptionStatus | null }> {
    checkSubscriptionIds(input);
    const answer = await this.request("GET", `/v1/subscriptions/${input.providerSubscriptionId}`);
    const read = UpdatedSubscription.safeParse(answer);
    if (!read.success) {
      throw new PaymentsError("Stripe's subscription answer could not be read");
    }
    if (
      read.data.id !== input.providerSubscriptionId ||
      read.data.customer !== input.providerCustomerId
    ) {
      throw new PaymentsError(
        "Stripe's subscription answer named another subscription or customer",
      );
    }
    const status = read.data.status === undefined ? null : readSubscriptionStatus(read.data.status);
    if (status === undefined) {
      throw new PaymentsError("Stripe's subscription answer named a state this code does not know");
    }
    return { paymentMethodId: read.data.default_payment_method, status };
  }

  /**
   * Starts a card set-up for the customer (`POST /v1/setup_intents`), cards only, so Stripe's
   * fields need no hosts beyond Stripe.js's own (no Link, no address lookups), for use when the
   * buyer is not there (`usage=off_session`: a renewal), and tagged as ours for the plan's card.
   * No idempotency key: each opening of the card page is its own set-up. The answer must be a
   * set-up of this customer's, and its client secret a string that starts with its id; the
   * secret is never logged and never in an error.
   */
  async createCardSetup(input: {
    providerCustomerId: string;
    customerRef: string;
  }): Promise<{ setupId: string; clientSecret: string }> {
    if (!STRIPE_ID.test(input.providerCustomerId)) {
      throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
    }
    const form = new URLSearchParams({
      customer: input.providerCustomerId,
      "payment_method_types[0]": "card",
      usage: "off_session",
      // For a person reading Stripe's dashboard, and the tag that `readCardSetup` reads: a
      // set-up made by anything else on the account is never given to a subscription.
      [`metadata[${CUSTOMER_METADATA_KEY}]`]: input.customerRef,
      [`metadata[${CARD_SETUP_USE_KEY}]`]: CARD_SETUP_USE,
    });
    const answer = await this.post("/v1/setup_intents", form);
    const read = MadeCardSetup.safeParse(answer);
    if (
      !read.success ||
      read.data.customer !== input.providerCustomerId ||
      !read.data.client_secret.startsWith(read.data.id)
    ) {
      throw new PaymentsError("Stripe's card set-up answer could not be read");
    }
    return { setupId: read.data.id, clientSecret: read.data.client_secret };
  }

  /**
   * One card set-up as Stripe says it is now (`GET /v1/setup_intents/{id}`): whose it is, its
   * state, the card it took (an id, or an expanded object with one) and whether it carries our
   * tag. Its client secret, which the answer carries, is not read.
   */
  async readCardSetup(input: { setupId: string }): Promise<CardSetupState> {
    if (!CARD_SETUP_ID.test(input.setupId) || !STRIPE_ID.test(input.setupId)) {
      throw new PaymentsError("the Stripe card set-up id is not in Stripe's shape");
    }
    const answer = await this.request("GET", `/v1/setup_intents/${input.setupId}`);
    const read = CardSetupAnswer.safeParse(answer);
    if (!read.success || read.data.id !== input.setupId) {
      throw new PaymentsError("Stripe's card set-up answer could not be read");
    }
    const ref = read.data.metadata?.[CUSTOMER_METADATA_KEY];
    return {
      providerCustomerId: read.data.customer,
      status: read.data.status,
      paymentMethodId: read.data.payment_method,
      ours: read.data.metadata?.[CARD_SETUP_USE_KEY] === CARD_SETUP_USE,
      // Checked by the billing code against the buyer's own id: a set-up made for one buyer is
      // never given to another, even when a provider customer has changed hands.
      customerRef: typeof ref === "string" && ref.length <= 200 ? ref : null,
    };
  }

  /**
   * Makes a card the one the subscription charges (`POST /v1/subscriptions/{id}` with
   * `default_payment_method`). Stripe documents that a subscription's own default wins over the
   * customer's `invoice_settings.default_payment_method`, and Checkout may have set the
   * subscription's, so the subscription's is the one set. No idempotency key, for the reason
   * `setEndAtPeriodEnd` gives. The answer must name the same subscription, customer and card.
   */
  async setSubscriptionCard(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
    paymentMethodId: string;
  }): Promise<void> {
    checkSubscriptionIds(input);
    if (!STRIPE_ID.test(input.paymentMethodId)) {
      throw new PaymentsError("the Stripe card id is not in Stripe's shape");
    }
    const form = new URLSearchParams({ default_payment_method: input.paymentMethodId });
    const answer = await this.post(`/v1/subscriptions/${input.providerSubscriptionId}`, form);
    const read = UpdatedSubscription.safeParse(answer);
    if (!read.success) {
      throw new PaymentsError("Stripe's subscription answer could not be read");
    }
    if (
      read.data.id !== input.providerSubscriptionId ||
      read.data.customer !== input.providerCustomerId ||
      read.data.default_payment_method !== input.paymentMethodId
    ) {
      throw new PaymentsError("Stripe's subscription answer did not name the card asked for");
    }
  }

  /**
   * Lists this customer's subscriptions (`GET /v1/subscriptions` with `customer` and
   * `status=all`, which Stripe needs to include the ended ones) and keeps only those with an item
   * on one of the owner plan's prices, so a subscription to anything else is never counted. Stripe's
   * list takes one `price` to filter by, and there are four, so the filter is ours. A kept
   * subscription's plan and term are its item's price's; whether it gives that plan, and which is
   * named, is what its state means (`statusMeaning` in src/billing/status.ts): the newest paid one
   * (`active` or `trialing`) at once; otherwise, once
   * every page is read, the newest of the next rank. When none on a page is paid and there are
   * more, the next page is asked for (`starting_after` the last one's id), up to
   * SUBSCRIPTION_PAGES pages; a customer with more than that is refused rather than answered Free
   * on half a list, so the ask fails and is made again later. A state that is none of Stripe's
   * eight is refused the same way, never read as free or as paid. Of the subscription named,
   * whether it ends at its period's end and when that period ends are read too (`periodFacts`).
   */
  async presentState(input: { providerCustomerId: string }): Promise<PresentState> {
    if (!STRIPE_ID.test(input.providerCustomerId)) {
      throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
    }
    const seen: ListedSubscription[] = [];
    let after: string | undefined;
    for (let page = 0; page < SUBSCRIPTION_PAGES; page += 1) {
      const query = new URLSearchParams({
        customer: input.providerCustomerId,
        status: "all",
        limit: String(SUBSCRIPTION_PAGE_SIZE),
        ...(after ? { starting_after: after } : {}),
      });
      const answer = await this.request("GET", `/v1/subscriptions?${query.toString()}`);
      const read = SubscriptionList.safeParse(answer);
      if (!read.success) {
        throw new PaymentsError("Stripe's list of subscriptions could not be read");
      }
      for (const subscription of read.data.data) {
        const price = this.ourPriceOf(subscription.items);
        if (!price) {
          // A subscription to something that is not one of our plans says nothing of the plan.
          continue;
        }
        const status = readSubscriptionStatus(subscription.status);
        if (!status) {
          // A state this code gives no meaning (src/billing/status.ts) is never read as free or as
          // paid: the whole answer is refused, so the ask fails, nothing changes, and it stays owed.
          throw new PaymentsError(
            "Stripe's list of subscriptions named a state this code does not know",
          );
        }
        seen.push({ ...subscription, status, price });
      }
      // The lowest rank, and the newest within it: a paid one first, then one being retried, then
      // one Stripe stopped retrying, then the newest of the rest (`statusMeaning`).
      const named = [...seen].sort(
        (a, b) =>
          statusMeaning(a.status).rank - statusMeaning(b.status).rank || b.created - a.created,
      )[0];
      // A paid one is named at once: nothing on a later page can come before it.
      if (named && statusMeaning(named.status).rank === 0) {
        return this.present(named);
      }
      const last = read.data.data.at(-1);
      if (!read.data.has_more) {
        return named
          ? this.present(named)
          : {
              // No subscription of ours at all: free.
              plan: "free",
              term: null,
              providerSubscriptionId: null,
              status: "none",
              endsAtPeriodEnd: false,
              periodEndsAt: null,
            };
      }
      if (!last) {
        // More pages and nothing to start the next one after: an answer that cannot be followed.
        break;
      }
      after = last.id;
    }
    throw new PaymentsError("Stripe's list of subscriptions could not be read");
  }

  /**
   * A one-time checkout for the Buying Pass (`POST /v1/checkout/sessions` with `mode=payment`),
   * for the buyer's bound customer and the pass's price, with Stripe's own field for a promotion
   * code on its page (`allow_promotion_codes`). The idempotency key makes a second try of the
   * same text get the same checkout back.
   */
  async createPassCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
  }): Promise<PassCheckout> {
    if (!STRIPE_ID.test(input.providerCustomerId)) {
      throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
    }
    if (!this.options.pricePass) {
      throw new PaymentsError("the Buying Pass's price is not set");
    }
    const form = new URLSearchParams({
      mode: "payment",
      // Always the buyer's own customer, as for a plan: the payment must land on the one provider
      // customer a stored row names (docs/billing.md, rule 8).
      customer: input.providerCustomerId,
      "line_items[0][price]": this.options.pricePass,
      "line_items[0][quantity]": "1",
      // Codes are made by hand in Stripe's dashboard. Which one was used is read back from
      // Stripe's answer about the session, never from a delivery (docs/pass.md).
      allow_promotion_codes: "true",
      // Cards only (wallets that pay by card among them), so no payment method that settles
      // days later can be chosen: one that then failed would leave the session complete and
      // unpaid for good, and the buyer with no way to a second link (docs/pass.md, rule 3).
      // `allowed_payment_method_types`, a filter on what the account would otherwise offer, is
      // the parameter Stripe's reference of 2026-11-29 gives for this; it lists no
      // `payment_method_types` parameter for a new session.
      "allowed_payment_method_types[0]": "card",
      // For a person reading Stripe's dashboard. Nothing of ours reads these back.
      client_reference_id: input.customerRef,
      [`metadata[${CUSTOMER_METADATA_KEY}]`]: input.customerRef,
      [`payment_intent_data[metadata][${CUSTOMER_METADATA_KEY}]`]: input.customerRef,
      success_url: this.options.returnUrl,
      cancel_url: this.options.returnUrl,
    });
    const answer = await this.post("/v1/checkout/sessions", form, input.idempotencyKey);
    const read = MadePassCheckout.safeParse(answer);
    if (!read.success) {
      throw new PaymentsError("Stripe's checkout answer could not be read");
    }
    const url = paymentPage(read.data.url);
    if (!url) {
      throw new PaymentsError("Stripe's checkout answer named a page not on its own hosts");
    }
    // What the session is, as Stripe made it, for the billing code to check before the link is
    // texted: whose it is, its mode, and its price before any code (docs/pass.md, rule 6).
    return {
      url,
      sessionId: read.data.id,
      providerCustomerId: read.data.customer,
      mode: read.data.mode,
      amountSubtotalCents: read.data.amount_subtotal ?? null,
      currency: read.data.currency ?? null,
    };
  }

  /**
   * Expires one open checkout (`POST /v1/checkout/sessions/{id}/expire`) and reads Stripe's
   * answer, the session after it, by the same rules as `presentPass`. Stripe refuses a session
   * that is not open, and that refusal is thrown.
   */
  async expireCheckout(input: {
    providerCustomerId: string;
    sessionId: string;
  }): Promise<PassPresent> {
    checkIds(input);
    const answer = await this.post(
      `/v1/checkout/sessions/${input.sessionId}/expire`,
      new URLSearchParams(),
    );
    const state = readPassSession(answer, input);
    if (state.kind !== "expired") {
      throw new PaymentsError("Stripe's checkout answer could not be read");
    }
    return state;
  }

  /**
   * One pass checkout's present state (`GET /v1/checkout/sessions/{id}` with
   * `total_details.breakdown` expanded, so its discounts and their promotion codes come back).
   * When a promotion code was used, its words are asked for too (`GET /v1/promotion_codes/{id}`):
   * the session names the code only by its id, and Stripe expands no deeper than four levels.
   * A code whose words cannot be read never holds back a payment Stripe has confirmed: the
   * answer is paid all the same, with Stripe's own id for the code in place of its words, so the
   * sale can still be attributed by hand in Stripe's dashboard (docs/pass.md, rule 2).
   */
  async presentPass(input: {
    providerCustomerId: string;
    sessionId: string;
  }): Promise<PassPresent> {
    checkIds(input);
    // The payment's charge too, two levels down, so its refunds and a dispute come back with it.
    const query = new URLSearchParams([
      ["expand[]", "total_details.breakdown"],
      ["expand[]", "payment_intent.latest_charge"],
    ]);
    const answer = await this.request(
      "GET",
      `/v1/checkout/sessions/${input.sessionId}?${query.toString()}`,
    );
    const state = readPassSession(answer, input);
    if (state.kind !== "paid" || state.promotionCode === null) {
      return state;
    }
    // Here the code is still Stripe's id for it, which readPassSession held to Stripe's shape.
    const promotionId = state.promotionCode;
    let code: unknown;
    try {
      code = await this.request("GET", `/v1/promotion_codes/${promotionId}`);
    } catch {
      // A restricted key without that permission would fail here every time: the payment is
      // applied with the code's id rather than held back for ever.
      return state;
    }
    const read = z
      .object({ id: z.literal(promotionId), code: z.string().regex(PROMOTION_CODE) })
      .safeParse(code);
    return read.success ? { ...state, promotionCode: read.data.code } : state;
  }

  /**
   * The present state that names one listed subscription: its price's plan and term when its state
   * gives the plan, free otherwise.
   */
  private present(named: ListedSubscription): PresentState {
    const paid = statusMeaning(named.status).paid;
    return {
      plan: paid ? named.price.plan : "free",
      term: paid ? named.price.term : null,
      providerSubscriptionId: named.id,
      status: named.status,
      ...this.periodFacts(named),
    };
  }

  /** The first item's price of a subscription that is one of ours, or undefined when none is. */
  private ourPriceOf(items: unknown): PlanPrice | undefined {
    const read = ItemPeriods.safeParse(items);
    if (!read.success) {
      return undefined;
    }
    for (const item of read.data.data) {
      const id = priceIdOf(item.price);
      const price = id === null ? undefined : priceById(this.options.planPrices, id);
      if (price) {
        return price;
      }
    }
    return undefined;
  }

  /**
   * Whether a subscription ends at its period's end, and when that period ends. The period's end
   * is on each item from API version `2025-03-31.basil` on, and on the subscription itself
   * before that. Our requests send `STRIPE_API_VERSION`, a version after basil, so the item's is
   * the shape that comes back; both are still read, since nothing has met Stripe with that header
   * yet (the test-mode run of 2026-11-29 sent none): the end of the item whose price is one of the
   * owner plan's (never simply the first item, which on a subscription with another product beside
   * the plan may be that product's), then the subscription's own. A missing `cancel_at_period_end`
   * is false.
   */
  private periodFacts(subscription: {
    cancel_at_period_end?: unknown;
    current_period_end?: unknown;
    items?: unknown;
  }): { endsAtPeriodEnd: boolean; periodEndsAt: Date | null } {
    const items = ItemPeriods.safeParse(subscription.items);
    const planItem = items.success
      ? items.data.data.find((item) => {
          const id = priceIdOf(item.price);
          return id !== null && priceById(this.options.planPrices, id) !== undefined;
        })
      : undefined;
    const fromItem = planItem ? epochSeconds(planItem.current_period_end) : null;
    return {
      endsAtPeriodEnd: subscription.cancel_at_period_end === true,
      periodEndsAt: fromItem ?? epochSeconds(subscription.current_period_end),
    };
  }

  /**
   * Deletes the buyer's Stripe customer (`DELETE /v1/customers/{id}`), which Stripe says also
   * cancels any active subscription of the customer's at once (docs/billing.md, "Deleting the
   * provider's customer"). One request, with no body and no idempotency key: Stripe's reference
   * says a key on a DELETE has no effect, the request being idempotent by definition. Nothing is
   * asked a second time here, whatever the answer.
   *
   * Resolves only on Stripe's answer that this customer is deleted (`deleted: true` for this id).
   * Throws with a status for any answer of 4xx, a refusal with a reason, a 404 among them: an id
   * Stripe does not know is not taken for a deleted customer, since a key for another account or
   * mode answers every stored id so while the real customer may still be charged. Throws with no
   * status when the outcome is not known: Stripe not reached or no answer in time, a 5xx (whose
   * outcome Stripe's own guide calls indeterminate), and an answer that is not JSON or does not
   * say this customer is deleted. The caller then asks `customerPresence`.
   */
  async deleteCustomer(input: { providerCustomerId: string }): Promise<void> {
    if (!STRIPE_ID.test(input.providerCustomerId)) {
      throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
    }
    const answer = await this.exchange("DELETE", `/v1/customers/${input.providerCustomerId}`);
    if (answer.status >= 500) {
      throw new PaymentsError(
        "Stripe answered with a server error, so whether the customer was deleted is not known",
      );
    }
    if (!answer.json) {
      throw new PaymentsError(
        "Stripe's answer was not JSON, so whether the customer was deleted is not known",
      );
    }
    if (!answer.ok) {
      throw refusal(answer);
    }
    const read = DeletedCustomer.safeParse(answer.body);
    if (!read.success || read.data.id !== input.providerCustomerId) {
      throw new PaymentsError(
        "Stripe's answer did not say the customer was deleted, so whether it was is not known",
      );
    }
  }

  /**
   * Whether Stripe still has the customer (`GET /v1/customers/{id}`). Stripe answers a deleted
   * customer with a part of it that carries `deleted: true`: "gone", and only that. A customer
   * that is this one and carries no `deleted` is "present". An id it does not know, a 404 whose
   * error code is `resource_missing`, is "not_known": never taken for gone, since a key for
   * another account or mode answers every stored id so. Anything else throws: an answer of 200
   * that is not this customer or says `deleted` is anything but true, any other refusal, and no
   * answer.
   */
  async customerPresence(input: {
    providerCustomerId: string;
  }): Promise<"present" | "gone" | "not_known"> {
    if (!STRIPE_ID.test(input.providerCustomerId)) {
      throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
    }
    const answer = await this.exchange("GET", `/v1/customers/${input.providerCustomerId}`);
    if (!answer.json) {
      throw new PaymentsError("Stripe's answer was not JSON", { status: answer.status });
    }
    if (answer.status === 404 && isResourceMissing(answer.body)) {
      return "not_known";
    }
    if (!answer.ok) {
      throw refusal(answer);
    }
    const read = CustomerOrDeleted.safeParse(answer.body);
    if (!read.success || read.data.id !== input.providerCustomerId) {
      throw new PaymentsError("Stripe's customer answer could not be read");
    }
    return read.data.deleted === true ? "gone" : "present";
  }

  /**
   * Refunds one payment in full (`POST /v1/refunds` with `payment_intent` and the whole captured
   * `amount`, always given), under our own Idempotency-Key, as "Create a refund" on
   * docs.stripe.com describes it (read 2026-11-29): a charge refunded in full cannot be refunded
   * again, and that, an unknown id and an amount above what is left are refused with an error. Stripe's guide "Refund and cancel payments" (the same day) says a
   * refund to a card can stay pending and later fail (`refund.failed`), which the pass learns
   * from the payment's charge when it next asks. A 400, 402 or 404 answer, and a refund Stripe
   * answers as failed or canceled, are refusals that refunded nothing (PaymentsRefused); any
   * other error is an outcome not known.
   */
  async refundPass(input: {
    providerPaymentId: string;
    idempotencyKey: string;
    passId: string;
    amountCents: number;
  }): Promise<ProviderRefundRecord> {
    if (!STRIPE_ID.test(input.providerPaymentId)) {
      throw new PaymentsRefused("the Stripe payment id is not in Stripe's shape");
    }
    if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
      throw new PaymentsRefused("the refund's amount is not a whole number of cents above zero");
    }
    const form = new URLSearchParams({ payment_intent: input.providerPaymentId });
    // Our pass in the refund's metadata, so a refund read back from Stripe is known as ours
    // ("Advanced error handling": include a local identifier in the object's metadata).
    form.set(`metadata[${PASS_METADATA_KEY}]`, input.passId);
    // Always explicit: the whole captured amount, as stored before the request (docs/pass.md,
    // rule 12). A request without an amount does not exist.
    form.set("amount", String(input.amountCents));
    let answer: unknown;
    try {
      answer = await this.post("/v1/refunds", form, input.idempotencyKey);
    } catch (error) {
      // A refusal only when Stripe said so in an error of its own shape: an unreadable body
      // under the same status is an outcome not known (Sol's review, finding 15).
      if (
        error instanceof PaymentsError &&
        error.details.readable === true &&
        REFUSED.has(error.details.status ?? 0)
      ) {
        if (error.details.stripeCode === "charge_already_refunded") {
          throw new PaymentsAlreadyRefunded(
            "Stripe says the payment is already refunded",
            error.details,
          );
        }
        throw new PaymentsRefused("Stripe refused the refund", error.details);
      }
      throw error;
    }
    const read = RefundRecord.safeParse(answer);
    if (!read.success || read.data.payment_intent !== input.providerPaymentId) {
      throw new PaymentsError("Stripe's refund answer could not be read");
    }
    return refundRecordOf(read.data);
  }

  /**
   * Every refund Stripe holds of one payment (`GET /v1/refunds?payment_intent=...`, "List all
   * refunds" on docs.stripe.com, read 2026-11-30: newest first, up to 100 a page). A pass's
   * payment has a handful at most, so a list that says it has more is refused, never read in
   * part.
   */
  async listRefunds(input: { providerPaymentId: string }): Promise<ProviderRefundRecord[]> {
    if (!STRIPE_ID.test(input.providerPaymentId)) {
      throw new PaymentsError("the Stripe payment id is not in Stripe's shape");
    }
    const query = new URLSearchParams({ payment_intent: input.providerPaymentId, limit: "100" });
    const answer = await this.request("GET", `/v1/refunds?${query.toString()}`);
    const read = z
      .object({ data: z.array(RefundRecord).max(100), has_more: z.literal(false) })
      .safeParse(answer);
    if (
      !read.success ||
      read.data.data.some((row) => row.payment_intent !== input.providerPaymentId)
    ) {
      throw new PaymentsError("Stripe's list of refunds could not be read");
    }
    return read.data.data.map(refundRecordOf);
  }

  /**
   * A credit on the customer's balance (`POST /v1/customers/{id}/balance_transactions`, "Customer
   * invoice balance" on docs.stripe.com, read 2026-12-06: "Negative values are treated as a credit
   * (a reduction in the amount owed by the customer) that you can apply to the next invoice", and
   * the balance "automatically applies to the next invoice finalized for the customer"). Our
   * credit's id goes in its metadata, so a credit read back is known as ours. A readable 400, 402
   * or 404 is a refusal that credited nothing (PaymentsRefused); any other error is an outcome not
   * known. Not yet run against Stripe.
   */
  async creditBalance(input: {
    providerCustomerId: string;
    idempotencyKey: string;
    creditId: string;
    amountCents: number;
  }): Promise<{ id: string }> {
    if (!STRIPE_ID.test(input.providerCustomerId)) {
      throw new PaymentsRefused("the Stripe customer id is not in Stripe's shape");
    }
    if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
      throw new PaymentsRefused("the credit is not a whole number of cents above zero");
    }
    const form = new URLSearchParams({
      amount: String(-input.amountCents),
      currency: "usd",
      description: "Buying Pass: 90 days of Plus",
    });
    form.set(`metadata[${CREDIT_METADATA_KEY}]`, input.creditId);
    let answer: unknown;
    try {
      answer = await this.post(
        `/v1/customers/${input.providerCustomerId}/balance_transactions`,
        form,
        input.idempotencyKey,
      );
    } catch (error) {
      if (
        error instanceof PaymentsError &&
        error.details.readable === true &&
        REFUSED.has(error.details.status ?? 0)
      ) {
        throw new PaymentsRefused("Stripe refused the credit", error.details);
      }
      throw error;
    }
    const read = BalanceTransaction.safeParse(answer);
    if (
      !read.success ||
      read.data.customer !== input.providerCustomerId ||
      read.data.amount !== -input.amountCents ||
      read.data.metadata?.[CREDIT_METADATA_KEY] !== input.creditId
    ) {
      throw new PaymentsError("Stripe's answer to the credit could not be read");
    }
    return { id: read.data.id };
  }

  /**
   * The customer's balance transaction that names our credit (`GET
   * /v1/customers/{id}/balance_transactions`, "List customer balance transactions", up to 100 a
   * page, newest first). A buyer has a handful at most; a page that says it has more and does not
   * hold the credit is refused, never taken for "none".
   */
  async findBalanceCredit(input: {
    providerCustomerId: string;
    creditId: string;
  }): Promise<{ id: string } | null> {
    if (!STRIPE_ID.test(input.providerCustomerId)) {
      throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
    }
    const answer = await this.request(
      "GET",
      `/v1/customers/${input.providerCustomerId}/balance_transactions?limit=100`,
    );
    const read = z
      .object({ data: z.array(BalanceTransaction).max(100), has_more: z.boolean() })
      .safeParse(answer);
    if (!read.success || read.data.data.some((row) => row.customer !== input.providerCustomerId)) {
      throw new PaymentsError("Stripe's list of balance transactions could not be read");
    }
    const found = read.data.data.find(
      (row) => row.metadata?.[CREDIT_METADATA_KEY] === input.creditId,
    );
    if (found) {
      return { id: found.id };
    }
    if (read.data.has_more) {
      throw new PaymentsError("Stripe's list of balance transactions is longer than one page");
    }
    return null;
  }

  // --- Step 4: the one-off repair job (docs/repair-job.md). NEITHER CALL HAS MET A LIVE SERVICE:
  // both were written on 2026-12-08 from Stripe's pages read that day ("How Checkout works",
  // "Fulfill orders", "The Refund object", "Refund and cancel payments") and the pass's calls
  // above, and only the tests' own fetch has answered them.

  /**
   * A one-time checkout for a repair job (`POST /v1/checkout/sessions` with `mode=payment`), for
   * the buyer's bound customer and the job's price, cards only, with no promotion codes: the
   * guarantee refunds exactly what was paid. The job is in the session's and the payment's
   * metadata, for a person reading Stripe's dashboard; nothing of ours reads it back. The buyer
   * comes back to the job's own page, a path on our site.
   */
  async createRepairJobCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
    jobId: string;
    returnPath: string;
  }): Promise<PassCheckout> {
    if (!STRIPE_ID.test(input.providerCustomerId)) {
      throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
    }
    if (!this.options.priceRepairJob) {
      throw new PaymentsError("the repair job's price is not set");
    }
    if (!UUID_SHAPE.test(input.jobId)) {
      throw new PaymentsError("the repair job's id is not in its shape");
    }
    const back = `${this.options.returnUrl.replace(/\/$/, "")}${checkReturnPath(input.returnPath)}`;
    const form = new URLSearchParams({
      mode: "payment",
      customer: input.providerCustomerId,
      "line_items[0][price]": this.options.priceRepairJob,
      "line_items[0][quantity]": "1",
      // Cards only, as the pass's checkout, so no payment that settles days later can be chosen.
      "allowed_payment_method_types[0]": "card",
      client_reference_id: input.customerRef,
      [`metadata[${CUSTOMER_METADATA_KEY}]`]: input.customerRef,
      [`metadata[${REPAIR_JOB_METADATA_KEY}]`]: input.jobId,
      [`payment_intent_data[metadata][${CUSTOMER_METADATA_KEY}]`]: input.customerRef,
      [`payment_intent_data[metadata][${REPAIR_JOB_METADATA_KEY}]`]: input.jobId,
      success_url: back,
      cancel_url: back,
    });
    const answer = await this.post("/v1/checkout/sessions", form, input.idempotencyKey);
    const read = MadePassCheckout.safeParse(answer);
    if (!read.success) {
      throw new PaymentsError("Stripe's checkout answer could not be read");
    }
    const url = paymentPage(read.data.url);
    if (!url) {
      throw new PaymentsError("Stripe's checkout answer named a page not on its own hosts");
    }
    return {
      url,
      sessionId: read.data.id,
      providerCustomerId: read.data.customer,
      mode: read.data.mode,
      amountSubtotalCents: read.data.amount_subtotal ?? null,
      currency: read.data.currency ?? null,
    };
  }

  /**
   * Refunds a repair job's payment (`POST /v1/refunds` with `payment_intent` and the explicit
   * whole amount), under our own key, with the job in the refund's metadata: refundPass's rules
   * in every answer, a readable 400, 402 or 404 a refusal and anything else an outcome not known.
   */
  async refundRepairJob(input: {
    providerPaymentId: string;
    idempotencyKey: string;
    jobId: string;
    amountCents: number;
  }): Promise<ProviderRefundRecord> {
    if (!STRIPE_ID.test(input.providerPaymentId)) {
      throw new PaymentsRefused("the Stripe payment id is not in Stripe's shape");
    }
    if (!UUID_SHAPE.test(input.jobId)) {
      throw new PaymentsRefused("the repair job's id is not in its shape");
    }
    if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
      throw new PaymentsRefused("the refund's amount is not a whole number of cents above zero");
    }
    const form = new URLSearchParams({ payment_intent: input.providerPaymentId });
    form.set(`metadata[${REPAIR_JOB_METADATA_KEY}]`, input.jobId);
    form.set("amount", String(input.amountCents));
    let answer: unknown;
    try {
      answer = await this.post("/v1/refunds", form, input.idempotencyKey);
    } catch (error) {
      if (
        error instanceof PaymentsError &&
        error.details.readable === true &&
        REFUSED.has(error.details.status ?? 0)
      ) {
        if (error.details.stripeCode === "charge_already_refunded") {
          throw new PaymentsAlreadyRefunded(
            "Stripe says the payment is already refunded",
            error.details,
          );
        }
        throw new PaymentsRefused("Stripe refused the refund", error.details);
      }
      throw error;
    }
    const read = RefundRecord.safeParse(answer);
    if (!read.success || read.data.payment_intent !== input.providerPaymentId) {
      throw new PaymentsError("Stripe's refund answer could not be read");
    }
    return refundRecordOf(read.data);
  }

  private post(path: string, form: URLSearchParams, idempotencyKey?: string): Promise<unknown> {
    return this.request("POST", path, form, idempotencyKey);
  }

  private async request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    form?: URLSearchParams,
    idempotencyKey?: string,
  ): Promise<unknown> {
    const answer = await this.exchange(method, path, form, idempotencyKey);
    if (!answer.json) {
      throw new PaymentsError("Stripe's answer was not JSON", { status: answer.status });
    }
    if (!answer.ok) {
      const type = z
        .object({
          error: z.object({ type: z.string().max(60), code: z.string().max(80).optional() }),
        })
        .safeParse(answer.body);
      const code = type.success ? ERROR_TYPE_CODES[type.data.error.type] : undefined;
      const stripeCode =
        type.success && type.data.error.code && /^[a-z_]{1,80}$/.test(type.data.error.code)
          ? type.data.error.code
          : undefined;
      throw new PaymentsError("Stripe refused the request", {
        status: answer.status,
        code,
        ...(stripeCode === undefined ? {} : { stripeCode }),
        readable: type.success,
      });
    }
    return answer.body;
  }

  /**
   * One request to Stripe and its answer read as JSON, with nothing decided about it. Throws,
   * with no status, only when Stripe was not reached or did not answer in time. An answer whose
   * body could not be read as JSON, a body cut off by the time limit among them, comes back with
   * `json` false.
   */
  private async exchange(
    method: "GET" | "POST" | "DELETE",
    path: string,
    form?: URLSearchParams,
    idempotencyKey?: string,
  ): Promise<StripeAnswer> {
    const send = this.options.fetch ?? globalThis.fetch;
    const base = (this.options.baseUrl ?? STRIPE_DEFAULT_BASE_URL).replace(/\/$/, "");
    let response: Response;
    try {
      response = await send(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.options.secretKey}`,
          // Every answer in one shape, whatever the account's default version is.
          "Stripe-Version": STRIPE_API_VERSION,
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
    try {
      const body: unknown = await response.json();
      return { status: response.status, ok: response.ok, json: true, body };
    } catch {
      return { status: response.status, ok: response.ok, json: false, body: undefined };
    }
  }
}

/** One answer from Stripe, as `exchange` reads it. */
interface StripeAnswer {
  status: number;
  /** A status of 200 to 299. */
  ok: boolean;
  /** Whether the body was read as JSON. */
  json: boolean;
  body: unknown;
}

/** Stripe's refusal, in fixed words with its status and our number for its error type. */
function refusal(answer: StripeAnswer): PaymentsError {
  const type = z.object({ error: z.object({ type: z.string() }) }).safeParse(answer.body);
  const code = type.success ? ERROR_TYPE_CODES[type.data.error.type] : undefined;
  return new PaymentsError("Stripe refused the request", { status: answer.status, code });
}

/**
 * Whether an error answer's code is `resource_missing`, which Stripe's list of error codes
 * gives as "The ID provided isn't valid. Either the resource doesn't exist, or an ID for a
 * different resource has been provided." Only the code is read, never the message.
 */
function isResourceMissing(body: unknown): boolean {
  return z.object({ error: z.object({ code: z.literal("resource_missing") }) }).safeParse(body)
    .success;
}

/** Stripe's answer to deleting a customer: `{ id, object: "customer", deleted: true }`. */
const DeletedCustomer = z.object({
  id: z.string().regex(STRIPE_ID),
  object: z.literal("customer"),
  deleted: z.literal(true),
});

/**
 * A customer as `GET /v1/customers/{id}` answers: the whole customer, which has no `deleted`
 * field, or, for a deleted one, a part of it with `deleted` set to true. A `deleted` of any
 * other value is not in Stripe's reference and is not read as either.
 */
const CustomerOrDeleted = z.object({
  id: z.string().regex(STRIPE_ID),
  object: z.literal("customer"),
  deleted: z.literal(true).optional(),
});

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
  // A move into or out of `paused` has events of its own (Stripe's event types, read 2026-12-03:
  // "Only applies when subscriptions enter status=paused"); the page does not say `updated` is
  // sent too, so each is a prompt to ask. Asking twice changes nothing.
  "customer.subscription.paused": "subscription",
  "customer.subscription.resumed": "subscription",
  "invoice.paid": "names_customer",
  "invoice.payment_failed": "names_customer",
};

/** How many subscriptions one page of the list asks for: the most Stripe gives in one. */
const SUBSCRIPTION_PAGE_SIZE = 100;
/**
 * The most pages of a customer's subscriptions read for one answer. A buyer has one at a
 * time; five hundred is a history no buyer of ours can have, so more is refused.
 */
const SUBSCRIPTION_PAGES = 5;

/** A page of a customer's subscriptions, as `GET /v1/subscriptions` answers. */
const SubscriptionList = z.object({
  data: z
    .array(
      z.object({
        id: z.string().regex(STRIPE_ID),
        status: z.string().regex(/^[a-z_]{1,60}$/),
        /** Unix seconds. */
        created: z.number().int(),
        // Read leniently by `periodFacts`: an odd value in one of these says nothing of the
        // plan, so it never makes the whole answer unreadable.
        cancel_at_period_end: z.unknown().optional(),
        current_period_end: z.unknown().optional(),
        items: z.unknown().optional(),
      }),
    )
    .max(SUBSCRIPTION_PAGE_SIZE),
  has_more: z.boolean(),
});

/** A subscription of ours read from the list, its state one of the eight this code knows. */
type ListedSubscription = Omit<z.infer<typeof SubscriptionList>["data"][number], "status"> & {
  status: SubscriptionStatus;
  /** The price of its item that is one of the owner plan's. */
  price: PlanPrice;
};

/** A subscription's items, as far as each one's price and period's end go. */
const ItemPeriods = z.object({
  data: z
    .array(
      z
        .object({
          price: z.unknown().optional(),
          current_period_end: z.unknown().optional(),
        })
        .loose(),
    )
    .max(SUBSCRIPTION_PAGE_SIZE),
});

/** The id of an item's price: the price's id, or an expanded object with one; otherwise null. */
function priceIdOf(value: unknown): string | null {
  const id =
    typeof value === "string"
      ? value
      : typeof value === "object" && value !== null && "id" in value
        ? (value as { id: unknown }).id
        : undefined;
  return typeof id === "string" && STRIPE_ID.test(id) ? id : null;
}

/** The latest instant a period's end is taken to be: the last second of the year 9999. */
const LATEST_EPOCH_SECONDS = 253_402_300_799;

/** Seconds since the epoch as a time, when they are a positive whole number; otherwise null. */
function epochSeconds(value: unknown): Date | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= LATEST_EPOCH_SECONDS
    ? new Date(value * 1000)
    : null;
}

/** Where a card set-up of ours carries its tag, beside our id for the buyer. */
const CARD_SETUP_USE_KEY = "ambaron_use";

/** A subscription as Stripe answers an update of it: the fields checked against what was asked. */
const UpdatedSubscription = z.object({
  id: z.string().regex(STRIPE_ID),
  customer: CustomerField,
  cancel_at_period_end: z.boolean().optional(),
  default_payment_method: IdOrObject,
  status: z.string().max(60).optional(),
});

/**
 * One entry of a Checkout Session's `discounts`: its `coupon` an id, an object with one, or null
 * (`Session.Discount` in Stripe's own Node library, read 2026-12-07: "coupon: string | Coupon |
 * null").
 */
const SessionDiscount = z.object({
  coupon: z.union([z.string(), z.object({ id: z.string() }), z.null()]).optional(),
});

/** The coupon ids a session's discounts name, in order; an entry with no coupon names none. */
function couponsOf(discounts: z.infer<typeof SessionDiscount>[] | null | undefined): string[] {
  return (discounts ?? []).flatMap((entry) => {
    const coupon = entry.coupon;
    if (typeof coupon === "string") {
      return [coupon];
    }
    return coupon ? [coupon.id] : [];
  });
}

/**
 * The Buying Pass credit a checkout's metadata names (CREDIT_METADATA_KEY): its id, null for
 * "none", or undefined when it names neither, which is never taken as either.
 */
function creditFromMetadata(
  metadata: Record<string, string> | null | undefined,
): string | null | undefined {
  const value = metadata?.[CREDIT_METADATA_KEY];
  if (value === "none") {
    return null;
  }
  return value !== undefined && CREDIT_ID.test(value) ? value : undefined;
}

/** What Stripe shows on invoices and receipts for a credit's coupon (at most 40 characters). */
export const CREDIT_COUPON_NAME = "Buying Pass credit";

/** The fields of a coupon that `ensureCreditCoupon` checks, and no others. */
const CouponAnswer = z.object({
  id: z.string(),
  object: z.literal("coupon"),
  amount_off: z.number().int().nullable(),
  currency: z.string().nullable(),
  duration: z.string(),
  max_redemptions: z.number().int().nullable(),
  redeem_by: z.number().int().nullable(),
  valid: z.boolean(),
  metadata: z.record(z.string(), z.string()).nullable().optional(),
});

/**
 * Holds a coupon Stripe answered to what was asked for: the credit's id, amount, currency, once,
 * one redemption, the last day and the credit in its metadata. Answers whether it can still be
 * applied (`valid`, "whether this coupon can still be applied to a customer", "The Coupon object",
 * read 2026-12-07). Anything else is refused in fixed words.
 */
function checkCoupon(
  answer: unknown,
  asked: { couponId: string; creditId: string; amountCents: number; redeemBy: number },
): boolean {
  const read = CouponAnswer.safeParse(answer);
  if (
    !read.success ||
    read.data.id !== asked.couponId ||
    read.data.amount_off !== asked.amountCents ||
    read.data.currency !== "usd" ||
    read.data.duration !== "once" ||
    read.data.max_redemptions !== 1 ||
    read.data.redeem_by !== asked.redeemBy ||
    read.data.metadata?.[CREDIT_METADATA_KEY] !== asked.creditId
  ) {
    throw new PaymentsError("Stripe's coupon answer is not the one asked for");
  }
  return read.data.valid;
}

/** The fields of a Checkout Session for a plan that say whether it can still be paid, and no others. */
const PlanSession = z.object({
  id: z.string().regex(STRIPE_ID),
  mode: z.string().max(40),
  status: z.enum(["open", "complete", "expired"]).nullable(),
  customer: CustomerField,
  url: z.string().nullish(),
  metadata: z.record(z.string(), z.string()).nullable().optional(),
  discounts: z.array(SessionDiscount).max(20).nullable().optional(),
  total_details: z.object({ amount_discount: z.number().int() }).nullable().optional(),
});

/** Stripe's answer to making a card set-up. */
const MadeCardSetup = z.object({
  id: z.string().regex(CARD_SETUP_ID).regex(STRIPE_ID),
  customer: CustomerField,
  // Written into the card page for Stripe's script, so held to a plain shape.
  client_secret: z.string().regex(/^[A-Za-z0-9_]{1,500}$/),
});

/** A card set-up as Stripe answers a read of it: the fields `readCardSetup` gives, and no others. */
const CardSetupAnswer = z.object({
  id: z.string().regex(STRIPE_ID),
  customer: CustomerField,
  status: z.string().regex(/^[a-z_]{1,60}$/),
  payment_method: IdOrObject,
  metadata: z.record(z.string(), z.unknown()).nullish(),
});

/** Both ids go into a path or a form, so each must be in Stripe's shape before anything is sent. */
function checkSubscriptionIds(input: {
  providerCustomerId: string;
  providerSubscriptionId: string;
}): void {
  if (!STRIPE_ID.test(input.providerCustomerId)) {
    throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
  }
  if (!STRIPE_ID.test(input.providerSubscriptionId)) {
    throw new PaymentsError("the Stripe subscription id is not in Stripe's shape");
  }
}

/**
 * What a verified delivery about a card set-up asks of us (docs/billing.md, "The webhook"):
 * "setup" names the set-up and its provider customer; "nobody" is one whose customer is null
 * or not in Stripe's shape, which names no buyer and is acknowledged; "unreadable" is an object
 * with no `customer` field or an id not in a set-up's shape, answered 500 so Stripe sends it
 * again.
 */
export type CardSetupPrompt =
  | { kind: "setup"; setupId: string; providerCustomerId: string }
  | { kind: "nobody" }
  | { kind: "unreadable"; reason: string };

/**
 * The card set-up a verified `setup_intent.succeeded` is about, or undefined for any other
 * delivery. Only the set-up's id and its customer are read: whether it succeeded, which card it
 * took and whose tag it carries are asked of Stripe (`readCardSetup`), never taken from the
 * delivery.
 */
export function readCardSetupPrompt(payload: unknown): CardSetupPrompt | undefined {
  const envelope = Envelope.safeParse(payload);
  if (!envelope.success || envelope.data.type !== "setup_intent.succeeded") {
    return undefined;
  }
  const read = z
    .object({ id: z.string().regex(CARD_SETUP_ID), customer: CustomerField })
    .safeParse(envelope.data.data.object);
  if (!read.success) {
    return { kind: "unreadable", reason: "a card set-up could not be read" };
  }
  if (!read.data.customer) {
    return { kind: "nobody" };
  }
  return { kind: "setup", setupId: read.data.id, providerCustomerId: read.data.customer };
}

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

/** Stripe's answer to making a pass checkout: the fields checked before its link is texted. */
const MadePassCheckout = z.object({
  id: z.string().regex(STRIPE_ID),
  url: z.string(),
  customer: CustomerField,
  mode: z.string().max(40),
  amount_subtotal: z.number().int().nonnegative().nullish(),
  currency: z
    .string()
    .regex(/^[a-z]{3}$/)
    .nullish(),
});

/** A promotion code's words, as Stripe's reference says they may be written. */
const PROMOTION_CODE = /^[A-Za-z0-9-]{1,200}$/;

/** Both ids go into a path, so each must be in Stripe's shape before anything is sent. */
function checkIds(input: { providerCustomerId: string; sessionId: string }): void {
  if (!STRIPE_ID.test(input.providerCustomerId)) {
    throw new PaymentsError("the Stripe customer id is not in Stripe's shape");
  }
  if (!STRIPE_ID.test(input.sessionId)) {
    throw new PaymentsError("the Stripe checkout id is not in Stripe's shape");
  }
}

/**
 * The fields of a pass's payment's charge that say whether it was refunded or disputed, read
 * from "The Charge object" on docs.stripe.com, 2026-11-29: `amount_refunded`, the amount
 * refunded, which can be less than `amount` after a partial refund; `refunded`, true only when
 * the charge is refunded in full; and `disputed`. The PaymentIntent names it as `latest_charge`
 * ("The PaymentIntent object", the same day), expanded from the session two levels down.
 */
const PassCharge = z.object({
  id: z.string().regex(STRIPE_ID),
  amount: z.number().int().nonnegative(),
  amount_captured: z.number().int().nonnegative(),
  amount_refunded: z.number().int().nonnegative(),
  refunded: z.boolean(),
  disputed: z.boolean(),
});

/** A session's payment, expanded with its latest charge, or only its id when not expanded. */
const PassPayment = z
  .union([
    z.string().regex(STRIPE_ID),
    z.object({ id: z.string().regex(STRIPE_ID), latest_charge: PassCharge.nullable() }).loose(),
  ])
  .nullish();

/**
 * A refund as Stripe's Refund object gives it ("The Refund object", read 2026-11-30): its id, the
 * payment it refunds, its amount and its status, which is pending, requires_action, succeeded,
 * failed or canceled.
 */
const RefundRecord = z.object({
  id: z.string().regex(STRIPE_ID),
  payment_intent: IdOrObject,
  amount: z.number().int().positive(),
  status: z.enum(["pending", "requires_action", "succeeded", "failed", "canceled"]),
  metadata: z.record(z.string(), z.string()).nullish(),
  pending_reason: z.string().max(60).nullish(),
  failure_reason: z.string().max(60).nullish(),
  /** Unix seconds. */
  created: z.number().int().positive(),
});

/** The metadata key a refund of ours carries our pass under. */
export const PASS_METADATA_KEY = "ambaron_pass";

/** Step 4: the metadata key a job's checkout, payment and refund carry our repair job under. */
export const REPAIR_JOB_METADATA_KEY = "ambaron_repair_job";

/** The metadata key a balance credit of ours carries our pass credit under. */
export const CREDIT_METADATA_KEY = "ambaron_pass_credit";

/** The fields of a customer balance transaction that this code reads, and no others. */
const BalanceTransaction = z.object({
  id: z.string().regex(STRIPE_ID),
  customer: z.string(),
  amount: z.number().int(),
  metadata: z.record(z.string(), z.string()).nullable().optional(),
});

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE_SHAPE = /^[a-z_]{1,60}$/;

function refundRecordOf(row: z.infer<typeof RefundRecord>): ProviderRefundRecord {
  const pass = row.metadata?.[PASS_METADATA_KEY];
  const job = row.metadata?.[REPAIR_JOB_METADATA_KEY];
  return {
    id: row.id,
    amountCents: row.amount,
    status: row.status,
    passId: pass && UUID_SHAPE.test(pass) ? pass : null,
    pendingReason:
      row.pending_reason && CODE_SHAPE.test(row.pending_reason) ? row.pending_reason : null,
    failureReason:
      row.failure_reason && CODE_SHAPE.test(row.failure_reason) ? row.failure_reason : null,
    createdAt: new Date(row.created * 1000),
    // Step 4: the repair job a refund of ours names, only when it names one.
    ...(job && UUID_SHAPE.test(job) ? { repairJobId: job } : {}),
  };
}

/** The fields of a Checkout Session that say what became of a pass's checkout, and no others. */
const PassSession = z.object({
  id: z.string().regex(STRIPE_ID),
  mode: z.string().max(40),
  status: z.enum(["open", "complete", "expired"]).nullable(),
  payment_status: z.string().max(40),
  customer: CustomerField,
  payment_intent: PassPayment,
  amount_total: z.number().int().nonnegative().nullable(),
  total_details: z
    .object({
      breakdown: z
        .object({
          discounts: z
            .array(z.object({ discount: z.object({ promotion_code: IdOrObject }).loose() }).loose())
            .max(20),
        })
        .loose()
        .nullish(),
    })
    .loose()
    .nullish(),
});

/**
 * What a Checkout Session says of a pass (docs/pass.md, "The provider calls"). Refused, never
 * answered: a session that is not the one asked about, one whose customer is not the buyer's
 * bound customer, and one that is not a one-time payment, each in fixed words. Paid is a
 * complete session whose `payment_status` is `paid`, or `no_payment_required` when a promotion
 * code made it free (the lead's decision of 2026-11-29: Cameron makes the codes, so a free pass
 * is a pass bought); the amount is Stripe's `amount_total`. A complete session not yet paid is
 * processing. In a paid answer from here, `promotionCode` is still Stripe's id for the code.
 */
function readPassSession(
  answer: unknown,
  input: { providerCustomerId: string; sessionId: string },
): PassPresent {
  const read = PassSession.safeParse(answer);
  if (!read.success || read.data.id !== input.sessionId) {
    throw new PaymentsError("Stripe's checkout answer could not be read");
  }
  const session = read.data;
  if (session.customer !== input.providerCustomerId) {
    throw new PaymentsError("the checkout is not for the buyer's provider customer");
  }
  if (session.mode !== "payment") {
    throw new PaymentsError("the checkout is not a one-time payment");
  }
  if (session.status === "open") {
    return { kind: "open" };
  }
  if (session.status === "expired") {
    return { kind: "expired" };
  }
  if (session.status !== "complete") {
    throw new PaymentsError("Stripe's checkout answer could not be read");
  }
  if (session.payment_status === "unpaid") {
    return { kind: "processing" };
  }
  if (
    (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") ||
    session.amount_total === null
  ) {
    throw new PaymentsError("Stripe's checkout answer could not be read");
  }
  // Needing no payment is a pass bought only when nothing was due: a code made it free.
  if (session.payment_status === "no_payment_required" && session.amount_total !== 0) {
    throw new PaymentsError("Stripe's checkout answer could not be read");
  }
  const codes = (session.total_details?.breakdown?.discounts ?? []).flatMap((entry) =>
    entry.discount.promotion_code ? [entry.discount.promotion_code] : [],
  );
  const payment = session.payment_intent;
  const paymentId = typeof payment === "string" ? payment : (payment?.id ?? null);
  // A payment that took money has a charge, and what it says of refunds and disputes must be
  // read: a paid answer that could not say so would read as a payment still whole.
  const charge = typeof payment === "object" && payment !== null ? payment.latest_charge : null;
  if (session.amount_total > 0 && !charge) {
    throw new PaymentsError("Stripe's checkout answer could not be read");
  }
  return {
    kind: "paid",
    providerPaymentId: paymentId,
    amountPaidCents: session.amount_total,
    promotionCode: codes[0] ?? null,
    // Refunded in full is the charge's own word, so a refund of the whole charge counts as
    // full even if Stripe's total and the charge's amount were ever to differ.
    refundedCents: charge
      ? charge.refunded
        ? Math.max(charge.amount_refunded, session.amount_total)
        : Math.min(charge.amount_refunded, Math.max(session.amount_total - 1, 0))
      : 0,
    disputed: charge?.disputed ?? false,
    capturedCents: charge?.amount_captured ?? 0,
  };
}

/**
 * The deliveries about a checkout that may be a pass's (docs/pass.md, "The webhook"). Whether a
 * stored pass names the session decides what happens to one: one that is no pass's goes on to
 * `readStripeEvent`, as it always did.
 */
const PASS_PROMPTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
]);

/**
 * The deliveries about a payment that may be a pass's (docs/pass.md, rule 13), read from Stripe's
 * guide "Refund and cancel payments" and the Dispute and Refund
 * objects on docs.stripe.com (2026-11-29): `charge.refunded` carries the charge,
 * `charge.dispute.created` and `charge.dispute.closed` a dispute, and `refund.created`,
 * `refund.updated` and `refund.failed` a refund. Each names the payment as `payment_intent`.
 */
const PASS_PAYMENT_PROMPTS = new Set([
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.closed",
  "refund.created",
  "refund.updated",
  "refund.failed",
]);

/** What a verified delivery may be a prompt to ask about for a pass: its checkout, or its payment. */
export type PassPrompt =
  | { eventId: string; sessionId: string; paymentId?: undefined }
  | { eventId: string; paymentId: string; sessionId?: undefined };

/**
 * The provider's id for its event and the checkout or the payment a verified delivery is about,
 * when it is one of the kinds a pass may be prompted by; undefined otherwise. Of a checkout only
 * its id is read, and of a charge, a dispute or a refund only the payment it names: not whether
 * it was paid or refunded, not its customer, its metadata or its client reference. What the pass
 * is comes from asking Stripe (`presentPass`).
 */
export function readPassPrompt(payload: unknown): PassPrompt | undefined {
  const envelope = Envelope.safeParse(payload);
  if (!envelope.success) {
    return undefined;
  }
  const { id: eventId, type, data } = envelope.data;
  if (PASS_PROMPTS.has(type)) {
    const session = z.object({ id: z.string().regex(STRIPE_ID) }).safeParse(data.object);
    return session.success ? { eventId, sessionId: session.data.id } : undefined;
  }
  if (PASS_PAYMENT_PROMPTS.has(type)) {
    const payment = z.object({ payment_intent: IdOrObject }).safeParse(data.object);
    return payment.success && payment.data.payment_intent
      ? { eventId, paymentId: payment.data.payment_intent }
      : undefined;
  }
  return undefined;
}
