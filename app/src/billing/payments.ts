// The seam to the payment provider that charges a buyer for a plan or a Buying Pass
// (docs/billing.md, "The provider interface"). This is Ambaron being paid. It has nothing to do with PAY_ON_BEHALF
// and propose_payment, where the agent would pay someone else for the buyer.
//
// The buyer pays on the provider's own page, and changes a card in the provider's own fields
// on the card page, which talk to the provider and not to us: card details never touch Ambaron.

import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Plan } from "../db/schema.js";
import type { OwnerPlan, PlanTerm } from "./prices.js";
import {
  type BillingStatus,
  readSubscriptionStatus,
  type SubscriptionStatus,
  statusMeaning,
} from "./status.js";

export interface PaymentsAdapter {
  /** Such as "stripe". Stored with the buyer's billing ids. */
  readonly name: string;
  /**
   * Makes the provider's customer for one buyer and returns its id. `customerRef` is our own
   * id for the buyer. Two calls for one buyer close together make one customer, by the
   * provider's idempotency where it has it. The billing service stores the id it is given as
   * the buyer's binding, the only place a binding is ever written (docs/billing.md, rule 8).
   */
  ensureCustomer(input: { customerRef: string }): Promise<{ providerCustomerId: string }>;
  /**
   * The provider's id of the price of one plan and term (`PlanTerm` in src/billing/prices.ts), or
   * undefined when there is none: then no checkout for it can be made.
   */
  planPriceId(plan: OwnerPlan, term: PlanTerm): string | undefined;
  /**
   * A checkout page for a plan and a term, always for the provider customer the buyer is bound
   * to, so a payment lands on the one provider customer a buyer has. `customerRef` is our own id
   * for the buyer, carried as the provider's client reference for a person reading the provider's
   * dashboard: nothing of ours reads it back. With `trialEnd`, the subscription's first charge
   * is at that moment (a buyer whose plan was granted by a purchase pays from the grant's end,
   * docs/billing.md, "The grant after a purchase"); the provider still takes the card at the
   * checkout. Refused in fixed words, before any request, when the plan and term have no price.
   */
  createCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
    plan: OwnerPlan;
    term: PlanTerm;
    trialEnd?: Date | undefined;
    /**
     * Where the provider sends the buyer back to, as paths on our own site joined to the
     * adapter's return address (`checkReturnPath`). Left out, both are that address itself.
     */
    returnTo?: CheckoutReturn | undefined;
    /**
     * The Buying Pass credit whose one-time coupon comes off the first bill
     * (`ensureCreditCoupon`), named in the checkout's metadata. Never with `trialEnd`: refused in
     * fixed words before any request.
     */
    credit?: CheckoutCredit | undefined;
    /**
     * When the checkout stops being payable, when sooner than the provider's default of a day: the
     * credit's lapse. Refused in fixed words unless it is between 30 minutes and 24 hours off.
     */
    expiresAt?: Date | undefined;
  }): Promise<MadeCheckout>;
  /**
   * What the provider says of one checkout for a plan now (docs/billing.md, "Managing the plan on
   * the account page"): open with its page, complete, or expired, with the Buying Pass credit its
   * metadata names and, when complete, the coupons it carried and what they took off. Refused in
   * fixed words, never answered, when it is not this customer's or not a subscription's.
   */
  readCheckout(input: { providerCustomerId: string; sessionId: string }): Promise<CheckoutPresent>;
  /**
   * The one-time coupon of one Buying Pass credit (docs/billing.md, "The free quarter with a
   * Buying Pass"): made under the fixed id `creditCouponId(creditId)` and the key
   * `pass-credit-coupon-<credit id>`, worth `amountCents` off the first bill, redeemable once and
   * not after `redeemBy`. A create that the provider says already exists, or whose outcome is not
   * known, is settled by one read of that id. Answers `valid` false for one of ours that can no
   * longer be applied (used, or past `redeemBy`). Throws when it could not be made or found, or
   * when what was found is not what was asked for.
   */
  ensureCreditCoupon(input: {
    creditId: string;
    amountCents: number;
    redeemBy: Date;
  }): Promise<{ couponId: string; valid: boolean }>;
  /**
   * Expires one open checkout for a plan of this customer's, so it can no longer be paid: done
   * before a checkout for another plan or term is made, so a buyer never holds two payable ones.
   * Resolves only when the provider says it is expired. Throws when the provider refuses (one
   * already paid or expired cannot be expired) or cannot be asked, and when the checkout is not
   * this customer's or not a subscription's.
   */
  expirePlanCheckout(input: { providerCustomerId: string; sessionId: string }): Promise<void>;
  /**
   * What the provider says of this customer now: which subscription is named, and the plan it
   * gives, are what its state means (`statusMeaning` in src/billing/status.ts), so a subscription
   * whose payment may still be collected is named ahead of ended ones and the account page can
   * cancel it. Deliveries arrive in no promised order and are retried for days, so a change of
   * plan follows this answer, not the delivery that prompted it. A state that is none of the
   * provider's eight is refused, never answered.
   */
  presentState(input: { providerCustomerId: string }): Promise<PresentState>;
  /**
   * Sets whether one subscription of this customer's ends at the end of its paid period
   * (docs/billing.md, "Managing the plan on the account page"). One request, with no idempotency
   * key: it sets one flag to one value, so a second does nothing more, and a key would answer a
   * later, different press with the first one's answer. Refused in fixed words when the
   * provider's answer names another subscription or another customer.
   */
  setEndAtPeriodEnd(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
    end: boolean;
  }): Promise<{ endsAtPeriodEnd: boolean }>;
  /**
   * Cancels one subscription of this customer's at once (docs/billing.md, "Managing the plan on
   * the account page"): used only for one whose payment failed (past_due or unpaid), so the provider
   * stops trying to collect it. One request, with no idempotency key: cancelling a cancelled subscription is
   * refused and changes nothing. Refused in fixed words when the answer does not name that
   * subscription and that customer, or does not say it is cancelled.
   */
  cancelNow(input: { providerCustomerId: string; providerSubscriptionId: string }): Promise<void>;
  /**
   * One subscription of this customer's as the provider says it is now: the card it charges (its
   * own default, or null when it has none of its own) and the provider's word for its state (null
   * when the answer has none). Refused in fixed words when the answer is not that subscription or
   * not that customer's. A cancel at once is confirmed by this read of the subscription itself.
   */
  readSubscription(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
  }): Promise<{ paymentMethodId: string | null; status: SubscriptionStatus | null }>;
  /**
   * Starts a set-up of a card, by card only, for this customer at the provider, tagged as ours
   * for the plan's card (`readCardSetup`'s `ours`). The client secret is what the provider's own
   * fields need on the card page: it is never logged and never in an error.
   */
  createCardSetup(input: {
    providerCustomerId: string;
    customerRef: string;
  }): Promise<{ setupId: string; clientSecret: string }>;
  /** What the provider says of one card set-up now. Refuses an id not in `CARD_SETUP_ID`'s shape. */
  readCardSetup(input: { setupId: string }): Promise<CardSetupState>;
  /**
   * Makes a card the one this subscription charges (its own default, which wins over the
   * customer's). Refused in fixed words when the answer does not name that subscription, that
   * customer and that card.
   */
  setSubscriptionCard(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
    paymentMethodId: string;
  }): Promise<void>;
  /**
   * A checkout page for one Buying Pass: a one-time payment of the pass's price, always for the
   * provider customer the buyer is bound to, with the provider's own field for a promotion code
   * (docs/pass.md). `customerRef` is our own id for the buyer, carried for a person reading the
   * provider's dashboard: nothing of ours reads it back. The same key gives the same checkout.
   */
  createPassCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
  }): Promise<PassCheckout>;
  /**
   * Asks the provider to expire one open checkout of this customer's, so it can no longer be
   * paid, and answers its state after that: "expired" when it worked. Throws when the provider
   * refuses (a checkout already paid or expired cannot be expired) or cannot be asked, and when
   * the checkout is not this customer's or not a payment.
   */
  expireCheckout(input: { providerCustomerId: string; sessionId: string }): Promise<PassPresent>;
  /**
   * What the provider says of one pass's checkout now (docs/pass.md, rule 2). Deliveries arrive
   * in no promised order and are retried for days, so a pass follows this answer, never the
   * delivery that prompted the ask. A checkout that is not this customer's, or not a one-time
   * payment, is refused in fixed words and never answered.
   */
  presentPass(input: { providerCustomerId: string; sessionId: string }): Promise<PassPresent>;
  /**
   * Deletes the provider's customer, which ends any running subscription at once. ONE request,
   * never a second. Resolves only when the provider answered that this customer is deleted.
   * Throws PaymentsError WITH a status when the provider refused with a reason, an id it does not
   * know among them, and WITHOUT a status when the outcome is unknown (not reached, no answer in
   * time, or an answer that settles nothing, such as a server error): the caller then reads
   * customerPresence to find out (docs/billing.md, "Deleting the provider's customer").
   */
  deleteCustomer(input: { providerCustomerId: string }): Promise<void>;
  /**
   * Whether the provider still has the customer: "gone" only when the provider says this
   * customer is deleted; "not_known" for an id the provider does not know, which is never taken
   * for gone (a key for another account or mode answers every id so, while the real customer may
   * still be charged). Throws PaymentsError when it could not be read.
   */
  customerPresence(input: { providerCustomerId: string }): Promise<CustomerPresence>;
  /**
   * Refunds one payment, for the amount given, under our own key, so a repeat of the same key is
   * the same refund (docs/pass.md, rule 12). The amount is always given: a request without one
   * does not exist. Throws PaymentsRefused when the provider clearly refused and refunded
   * nothing; any other error means the outcome is not known.
   */
  refundPass(input: {
    providerPaymentId: string;
    idempotencyKey: string;
    /** Our pass, written into the refund's metadata so the refund can be told as ours. */
    passId: string;
    /** The whole captured amount, in cents, as stored with the refund before the request. */
    amountCents: number;
  }): Promise<ProviderRefundRecord>;
  /** Every refund the provider holds of one payment, newest first. */
  listRefunds(input: { providerPaymentId: string }): Promise<ProviderRefundRecord[]>;
  /**
   * Puts a credit of `amountCents` on this customer's balance, which the provider takes off the
   * next invoice it finalises for them (the Buying Pass's free quarter for a buyer who already
   * pays, src/billing/pass-credit.ts). One request under the caller's key, with our credit's id
   * in its metadata. Throws PaymentsRefused when the provider clearly refused and credited
   * nothing; any other error means the outcome is not known, and `findBalanceCredit` finds it out.
   */
  creditBalance(input: {
    providerCustomerId: string;
    idempotencyKey: string;
    creditId: string;
    amountCents: number;
  }): Promise<{ id: string }>;
  /**
   * The balance credit of this customer's that names our credit in its metadata, or null when
   * the provider holds none. Throws PaymentsError when it could not be read.
   */
  findBalanceCredit(input: {
    providerCustomerId: string;
    creditId: string;
  }): Promise<{ id: string } | null>;

  // --- Step 4: the one-off repair job (docs/repair-job.md). Its checkout is read back with
  // presentPass, expired with expireCheckout and its refunds listed with listRefunds, as a pass's.
  /**
   * A checkout page for one repair job: a one-time card payment of the job's price, always for
   * the provider customer the buyer is bound to, with no field for a promotion code. `jobId` is
   * written into its metadata; the customer comes back to `returnPath` on our own site. The same
   * key gives the same checkout.
   */
  createRepairJobCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
    jobId: string;
    returnPath: string;
  }): Promise<PassCheckout>;
  /**
   * Refunds a repair job's payment, for the amount given, under our own key, with the job in the
   * refund's metadata, by the same rules as refundPass.
   */
  refundRepairJob(input: {
    providerPaymentId: string;
    idempotencyKey: string;
    jobId: string;
    amountCents: number;
  }): Promise<ProviderRefundRecord>;
}

/** What the provider says of one of its customers: see `customerPresence`. */
export type CustomerPresence = "present" | "gone" | "not_known";

/**
 * How the stand-in answers `deleteCustomer` while a test has set it (`FakePayments.deleteOutcome`):
 * - "refuse": throws with this status and code, and deletes nothing;
 * - "unknown": throws with no status, and deletes the customer when `tookEffect` is true.
 */
export type FakeDeleteOutcome =
  | { kind: "refuse"; status: number; code?: number | undefined }
  | { kind: "unknown"; tookEffect: boolean };

/**
 * A pass checkout as the provider made it: its page and id, and what the provider says the
 * checkout is, so the billing code can check it before its link is texted (docs/pass.md,
 * "The provider calls"): whose it is, that it is a one-time payment, and its price before any
 * code, in its currency's smallest unit.
 */
export interface PassCheckout {
  url: string;
  sessionId: string;
  /** The provider customer the provider made it for, or null when it names none. */
  providerCustomerId: string | null;
  mode: string;
  /** The price of what is bought before discounts and taxes, or null when the answer has none. */
  amountSubtotalCents: number | null;
  /** The three-letter currency, in lower case, or null when the answer has none. */
  currency: string | null;
}

/**
 * A pass's checkout as the provider gives it now. Each kind is its own shape, told apart by
 * `kind`, so that the pass's end can add a refund and a dispute as kinds of their own without
 * changing these.
 *
 * - "open": not paid, and it can still be paid.
 * - "processing": finished by the buyer, and the provider has not yet taken the money (a payment
 *   method that settles later). Not bought, and not to be replaced by a second checkout.
 * - "expired": it can no longer be paid, and was not.
 * - "paid": bought. Also a checkout a promotion code made free, which the provider says needed no
 *   payment: then the amount is 0 and there may be no payment id.
 */
export type PassPresent =
  | { kind: "open" }
  | { kind: "processing" }
  | { kind: "expired" }
  | {
      kind: "paid";
      /** The provider's id for the payment, or null when nothing was charged. */
      providerPaymentId: string | null;
      /** What the provider says was paid, in cents. */
      amountPaidCents: number;
      /** The promotion code the buyer used, as the provider names it, or null for none. */
      promotionCode: string | null;
      /**
       * What the provider says has been refunded of the payment now, in cents, by anyone: a
       * refund of ours or one made by hand in the provider's dashboard. 0 when nothing was charged.
       */
      refundedCents: number;
      /** Whether the provider says the payment has been disputed with the buyer's bank. */
      disputed: boolean;
      /** What the provider says it captured of the payment, in cents. 0 when nothing was charged. */
      capturedCents: number;
    };

/** A checkout for a plan as the provider made it. */
export interface MadeCheckout {
  url: string;
  sessionId: string;
  /** When the provider says it stops being payable (Stripe's `expires_at`). */
  expiresAt: Date;
  /** The provider's id of the price it is for (`planPriceId`). */
  priceId: string;
  /** When its first charge is taken, as the provider answered it: null for at once. */
  trialEnd: Date | null;
  /** The Buying Pass credit whose coupon it carries, as the provider answered it: null for none. */
  creditId: string | null;
}

/** A Buying Pass credit put on a checkout: its coupon's id and the credit it is for. */
export interface CheckoutCredit {
  couponId: string;
  creditId: string;
}

/**
 * The fixed id of one credit's coupon at the provider: `ambaron-pass-credit-<credit id>`. A credit
 * id is our own uuid, so the id is held to that shape.
 */
export function creditCouponId(creditId: string): string {
  if (!CREDIT_ID.test(creditId)) {
    throw new PaymentsError("a Buying Pass credit's id is not in its shape");
  }
  return `ambaron-pass-credit-${creditId}`;
}

/** Our credits' ids: uuids, in lower case. */
export const CREDIT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The shape of a credit's coupon id (`creditCouponId`). */
export const CREDIT_COUPON_ID =
  /^ambaron-pass-credit-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The idempotency key of a credit's coupon: one for each credit, whatever presses ask for it. */
export function creditCouponKey(creditId: string): string {
  return `pass-credit-coupon-${creditId}`;
}

/**
 * A checkout for a plan as the provider gives it now.
 * - "open": it can still be paid, at `url`.
 * - "complete": the buyer finished it, so a subscription was made (its payment may still be
 *   settling). It cannot be paid again.
 * - "expired": it can no longer be paid, and was not.
 *
 * `creditId` is the Buying Pass credit its metadata names: an id, null for none, or undefined when
 * the metadata says neither (a checkout made before the key, or not ours), which is never reused.
 */
export type CheckoutPresent =
  | {
      status: "open";
      url: string;
      /**
       * When its first charge is taken, as the provider holds it: a time, null for at once, or
       * undefined when the provider's answer does not say (then it is never reused).
       */
      trialEnd: Date | null | undefined;
      creditId: string | null | undefined;
    }
  | {
      status: "complete";
      creditId: string | null | undefined;
      /** The coupons the checkout's discounts name, by id. */
      coupons: string[];
      /** What its discounts took off, in cents (`total_details.amount_discount`), or null when unsaid. */
      discountCents: number | null;
    }
  | { status: "expired"; creditId: string | null | undefined };

/** A provider customer's plan as the provider gives it now. */
export interface PresentState {
  /**
   * The plan the named subscription's price is for, when its state gives it (`statusMeaning`'s
   * `paid`); free otherwise. Read from the subscription item's price, never from the state alone.
   */
  plan: Plan;
  /** How often that subscription is billed, from the same price; null when the plan is free. */
  term: PlanTerm | null;
  /**
   * The newest paid one (active or trialing); or else the newest past_due; or else the newest
   * unpaid; or else the newest of the rest; null when they have none (`rank` in
   * src/billing/status.ts).
   */
  providerSubscriptionId: string | null;
  /**
   * The provider's word for that subscription's state, or "none": always one this code gives a
   * meaning (src/billing/status.ts). An adapter refuses an answer with any other.
   */
  status: BillingStatus;
  /** That subscription ends at the end of its paid period. False when there is none. */
  endsAtPeriodEnd: boolean;
  /** When that subscription's paid period ends, or null when there is none or it cannot be read. */
  periodEndsAt: Date | null;
}

/** The stand-in's requests whose answer a test can make it lose (`FakePayments.loseNext`). */
export type LosableCall = "setEndAtPeriodEnd" | "setSubscriptionCard" | "cancelNow";

/**
 * What a test tells the stand-in of a customer: the period's two facts may be left out. The state
 * is any word, so that a test can tell it one this code does not know: the stand-in then refuses
 * to answer, as the Stripe adapter does. Its plan must be the one its state gives
 * (`statusMeaning`), or the stand-in refuses too: a test cannot make it answer what Stripe never
 * would be read as.
 */
export type StandInPresent = Omit<
  PresentState,
  "endsAtPeriodEnd" | "periodEndsAt" | "status" | "term"
> &
  Partial<Pick<PresentState, "endsAtPeriodEnd" | "periodEndsAt" | "term">> & { status: string };

/**
 * The state a test told the stand-in, held to the list the Stripe adapter keeps: a word that is
 * none of the eight is refused in the adapter's own fixed words, so the ask fails and nothing
 * changes. A plan that is not the one the state gives is a test's own mistake, refused too.
 */
function knownState(state: StandInPresent): BillingStatus {
  const status = state.status === "none" ? "none" : readSubscriptionStatus(state.status);
  if (!status) {
    throw new PaymentsError("Stripe's list of subscriptions named a state this code does not know");
  }
  if (statusMeaning(status).paid !== (state.plan !== "free")) {
    throw new Error(`the stand-in was told plan ${state.plan} for a ${status} subscription`);
  }
  return status;
}

/** Where a checkout sends the buyer back to: two paths on our own site. */
export interface CheckoutReturn {
  successPath: string;
  cancelPath: string;
}

/**
 * A path on our own site: one `/` and then printable characters, never `//` or `/\`, which a
 * browser reads as another host. Anything else is refused in fixed words before a request is
 * made, by the Stripe adapter and the stand-in alike.
 */
/** A checkout's first charge's time as Stripe holds it, in whole seconds; null for at once. */
function wholeSeconds(at: Date | undefined): Date | null {
  return at === undefined ? null : new Date(Math.floor(at.getTime() / 1000) * 1000);
}

/** Stripe's range for a checkout's own end: "anywhere from 30 minutes to 24 hours" after it is made. */
export const CHECKOUT_END_MIN_MINUTES = 30;
export const CHECKOUT_END_MAX_HOURS = 24;

/**
 * Holds a checkout's credit and its own end to what the billing service sends, by the Stripe
 * adapter and the stand-in alike, before any request: a credit's coupon is that credit's, never
 * beside a trial (Stripe's pages differ on whether a `once` coupon is used by a trial's $0 invoice,
 * output/research/credit-toward-family.md), and an end inside Stripe's range.
 */
export function checkCheckoutCredit(
  input: { trialEnd?: Date | undefined; credit?: CheckoutCredit | undefined; expiresAt?: Date },
  now: Date,
): void {
  if (input.credit) {
    if (input.trialEnd !== undefined) {
      throw new PaymentsError("a checkout with a trial carries no Buying Pass credit");
    }
    if (input.credit.couponId !== creditCouponId(input.credit.creditId)) {
      throw new PaymentsError("a checkout's coupon is not its Buying Pass credit's");
    }
  }
  if (input.expiresAt !== undefined) {
    const ahead = input.expiresAt.getTime() - now.getTime();
    if (
      !(ahead >= CHECKOUT_END_MIN_MINUTES * 60_000 && ahead <= CHECKOUT_END_MAX_HOURS * 3_600_000)
    ) {
      throw new PaymentsError("a checkout's end is not inside Stripe's range");
    }
  }
}

export function checkReturnPath(path: string): string {
  if (!/^\/(?![/\\])[!-~]*$/.test(path) || path.includes("\\") || path.length > 200) {
    throw new PaymentsError("a checkout's return path is not a path on our own site");
  }
  return path;
}

/**
 * The shape of a card set-up's id, Stripe's (`seti_` and then letters, digits and
 * underscores). The stand-in makes its ids in it too. An id from a form that is not in it is
 * refused before anything is asked.
 */
export const CARD_SETUP_ID = /^seti_[A-Za-z0-9_]{1,195}$/;

/** A card set-up as the provider gives it now. */
export interface CardSetupState {
  /** The provider customer the set-up is for, or null when it names none. */
  providerCustomerId: string | null;
  /** The provider's word for its state: "succeeded" once the card is taken. */
  status: string;
  /** The card it took, or null before it has one. */
  paymentMethodId: string | null;
  /** True only when it carries our own tag for the plan's card: one this code made. */
  ours: boolean;
  /** Our own id for the buyer it was made for, as its metadata says, or null when it says none. */
  customerRef: string | null;
}

/** What the tag on a card set-up of ours says, under `ambaron_use`. */
export const CARD_SETUP_USE = "plan_card";

/**
 * What an adapter throws. Its message is fixed wording set in the adapter, and it carries the
 * HTTP status and a numeric code when there are any: never the provider's or the runtime's
 * own words, which can quote a key or an address.
 */
export class PaymentsError extends Error {
  override readonly name = "PaymentsError";

  constructor(
    message: string,
    readonly details: {
      status?: number | undefined;
      code?: number | undefined;
      /** Stripe's own code for the error, when its answer was readable and named one. */
      stripeCode?: string | undefined;
      /** True only when the error's body was a readable error of the provider's shape. */
      readable?: boolean | undefined;
    } = {},
  ) {
    super(message);
  }
}

/**
 * The provider clearly refused, and nothing changed at the provider: a refund of a payment
 * already refunded, an id it does not know, a refund it says failed. Only this is a definite
 * failure of a refund; every other error is an unknown outcome.
 */
export class PaymentsRefused extends PaymentsError {}

/**
 * The provider refused a refund because the payment is already refunded in full: this request
 * added nothing, and the refunds the provider holds say what happened (docs/pass.md, rule 12).
 */
export class PaymentsAlreadyRefunded extends PaymentsRefused {}

/** One refund of a payment as the provider records it. */
export interface ProviderRefundRecord {
  id: string;
  amountCents: number;
  status: "pending" | "requires_action" | "succeeded" | "failed" | "canceled";
  /** The pass the refund's metadata names, when it is one of ours; null for any other refund. */
  passId: string | null;
  /** Why Stripe holds it pending, as its Refund object names it, or null. */
  pendingReason: string | null;
  /** Why it failed, as its Refund object names it, or null. */
  failureReason: string | null;
  /** When the provider made it, by its own clock (Stripe's `created`, whole seconds). */
  createdAt: Date;
  /** Step 4: the repair job the refund's metadata names, when it is one of ours; else null or absent. */
  repairJobId?: string | null;
}

/**
 * The stand-in. It makes up addresses on a host the test names and reaches nothing. It can
 * also sign a delivery the way Stripe signs one, with a secret of its own, so that a test
 * sends the webhook route exactly what Stripe would.
 */
export class FakePayments implements PaymentsAdapter {
  readonly name = "stand-in";
  readonly host: string;
  readonly webhookSecret: string;
  /** Every checkout made, oldest first. A second ask with the same key gets the first one back. */
  readonly checkouts: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
    plan: OwnerPlan;
    term: PlanTerm;
    priceId: string;
    /** The first charge's moment, when one was asked for. */
    trialEnd?: Date | undefined;
    url: string;
    sessionId: string;
    expiresAt: Date;
    /** The return paths asked for, when any were. */
    returnTo?: CheckoutReturn | undefined;
    /** The Buying Pass credit whose coupon it carries, when one was asked for. */
    credit?: CheckoutCredit | undefined;
    /** The end asked for, when one was (a credit lapsing within the day). */
    expiresAtAsked?: Date | undefined;
  }[] = [];
  /**
   * Every coupon of a Buying Pass credit the stand-in holds, by its id: made by
   * `ensureCreditCoupon`, and used once a checkout carrying it is completed (`completeCheckout`).
   */
  readonly coupons = new Map<
    string,
    { creditId: string; amountCents: number; redeemBy: Date; timesRedeemed: number }
  >();
  /** Every coupon create asked for, oldest first, by its key: a repeat of a key included. */
  readonly couponsAsked: string[] = [];
  /** Every coupon read, oldest first, by its id. */
  readonly couponsRead: string[] = [];
  /**
   * What the next coupon create does: "made" makes it (or answers it again for the same key);
   * "exists" refuses it as one whose id is taken, as Stripe does once its saved answer is gone;
   * "lost" makes it and then fails to answer; "down" fails to answer having made nothing;
   * "refused" refuses it with a reason and makes nothing.
   */
  couponAnswer: "made" | "exists" | "lost" | "down" | "refused" = "made";
  /** Set by a test to make a coupon's read fail as a provider that is down. */
  couponReadFailing = false;
  /**
   * What the stand-in says of each checkout for a plan now, by its session id: open when made, and
   * changed by a test to stand for one paid ("complete") or run out ("expired").
   */
  readonly checkoutStates = new Map<string, "open" | "complete" | "expired">();
  /** Every checkout for a plan asked about, oldest first, by its session id. */
  readonly checkoutsAsked: string[] = [];
  /** Every checkout for a plan asked to be expired, oldest first, by its session id. */
  readonly planCheckoutsExpired: string[] = [];
  /**
   * The plans and terms the stand-in has a price for. All four by default; a test takes some away
   * to stand for prices not set.
   */
  readonly pricedPlans = new Set<string>([
    "owner_small/quarter",
    "owner_small/year",
    "owner_household/quarter",
    "owner_household/year",
  ]);
  /** How long a new checkout for a plan can be paid: Stripe's default of a day. */
  checkoutLifeMinutes = 24 * 60;
  /**
   * The stand-in's clock, from which a new checkout's end is worked out. A test sets it to its
   * own clock to make a checkout's stored time pass.
   */
  now: () => Date = () => new Date();
  /** Every request to cancel a subscription at once, oldest first. */
  readonly cancelRequests: { providerCustomerId: string; providerSubscriptionId: string }[] = [];
  /**
   * What the stand-in says of a subscription that is not a customer's present one, by its id: set
   * by a cancel at once, and by a test to stand for a subscription the plan's lookup no longer
   * names. A customer's present one is answered from `present`.
   */
  readonly subscriptionStates = new Map<string, { providerCustomerId: string; status: string }>();
  /** Every customer of the stand-in's asked for, oldest first, one entry for each ask. */
  readonly customersAsked: { customerRef: string; providerCustomerId: string }[] = [];
  /** Set by a test to make the next calls fail as a provider that is down would. */
  failing = false;
  /**
   * What the stand-in says of each of its customers now, set by a test. A customer with none
   * set is one it cannot answer for, as a provider that is down: the plan stays as it is and
   * housekeeping asks again. The two facts about the period may be left out, and are then
   * answered as a subscription that renews and whose end is not known.
   */
  readonly present = new Map<string, StandInPresent>();
  /** Every request to set whether a subscription ends at its period's end, oldest first. */
  readonly endRequests: {
    providerCustomerId: string;
    providerSubscriptionId: string;
    end: boolean;
  }[] = [];
  /**
   * Every card set-up the stand-in made, by its id. A new one waits for a card
   * (`requires_payment_method`); `finishCardSetup` gives it one, and a test may change any
   * entry, to stand for a set-up something else made (`ours` false).
   */
  readonly cardSetups = new Map<
    string,
    {
      providerCustomerId: string;
      customerRef: string;
      clientSecret: string;
      status: string;
      paymentMethodId: string | null;
      ours: boolean;
    }
  >();
  /** Every request to change a subscription's card, oldest first. */
  readonly cardRequests: {
    providerCustomerId: string;
    providerSubscriptionId: string;
    paymentMethodId: string;
  }[] = [];
  /** The card each subscription charges, by the subscription's id, as the requests left it. */
  readonly subscriptionCards = new Map<string, string>();
  /**
   * Set by a test to make exactly the next call of that name fail as a request whose answer
   * was lost: with no status, after making its change when `took`, before it otherwise. The
   * outcome of such a request is unknown to its caller, which must find it out by asking.
   */
  loseNext: { call: LosableCall; took: boolean } | undefined;
  /** Every customer whose present state was asked for, oldest first. */
  readonly presentAsked: string[] = [];
  /** Every pass checkout made, oldest first. A second ask with the same key gets the first back. */
  readonly passCheckouts: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
    url: string;
    sessionId: string;
  }[] = [];
  /**
   * What the stand-in says of each pass checkout now, by its session id, set by a test. A new
   * checkout is open. One with nothing set cannot be answered for, as a provider that is down.
   */
  readonly passPresent = new Map<string, PassPresent>();
  /** Every pass checkout asked about, oldest first, as [customer, session]. */
  readonly passAsked: [string, string][] = [];
  /** Every pass checkout asked to be expired, oldest first. */
  readonly expired: string[] = [];
  /**
   * What the stand-in says a new pass checkout costs, in cents, and in which currency. A test
   * changes them to stand for a Stripe price that is not the one the texts state.
   */
  passPriceCents = 10_000;
  passCurrency = "usd";
  /**
   * The customers the stand-in has deleted. A test adds one to stand for a customer deleted
   * earlier: Stripe answers it as deleted. Every id in neither this nor `unknownCustomers` is a
   * customer the stand-in has.
   */
  readonly deletedCustomers = new Set<string>();
  /**
   * The ids the stand-in does not know, as Stripe answers every id under a key for another
   * account or mode: their presence is "not_known", and a delete of one is refused with 404.
   */
  readonly unknownCustomers = new Set<string>();
  /** Every customer asked to be deleted, oldest first, one entry for each ask. */
  readonly deletedAsked: string[] = [];
  /** Every customer whose presence was asked for, oldest first. */
  readonly presenceAsked: string[] = [];
  /**
   * Set by a test to script every delete while it is set (FakeDeleteOutcome). Unset, a delete
   * works, and one of a customer already deleted resolves too.
   */
  deleteOutcome: FakeDeleteOutcome | undefined = undefined;
  /** Runs while a delete is still at the "provider", before it answers. For tests. */
  whileDeleting: (() => Promise<void>) | undefined = undefined;
  /**
   * Every refund asked for, oldest first, with the refund it made when it made one: a repeat of
   * a key that answered is listed too, as a call Stripe received.
   */
  readonly refunds: {
    providerPaymentId: string;
    idempotencyKey: string;
    amountCents: number;
    refundId?: string;
  }[] = [];
  /** Every call about a pass's payment, in order: what a test reads the order of calls from. */
  readonly passCalls: ("present" | "list" | "refund")[] = [];
  /** Every refund the stand-in holds, by payment, newest first, as Stripe lists them. */
  readonly refundRecords = new Map<string, ProviderRefundRecord[]>();
  /** Every payment whose refunds were listed, oldest first. */
  readonly refundsListed: string[] = [];
  /**
   * What the next refund does: "made" refunds the payment and the refund succeeds; "pending"
   * makes a refund still pending; "refused" refuses it and changes nothing; "lost" makes it and
   * then fails to answer; "down" fails to answer having done nothing.
   */
  refundAnswer: "made" | "pending" | "refused" | "lost" | "down" = "made";
  /** Set by a test to make the list of a payment's refunds unreadable alone. */
  listFailing = false;
  /** Stripe's code the next refusal carries, when `refundAnswer` is "refused". */
  refusalCode: string | undefined;
  /** Every balance credit the stand-in made, oldest first. */
  readonly balanceCredits: {
    providerCustomerId: string;
    idempotencyKey: string;
    creditId: string;
    amountCents: number;
    id: string;
  }[] = [];
  /** Every balance credit asked for, oldest first, a repeat of a key included. */
  readonly balanceAsked: {
    providerCustomerId: string;
    idempotencyKey: string;
    creditId: string;
    amountCents: number;
  }[] = [];
  /** Every credit looked for on a balance, oldest first, by our credit's id. */
  readonly balanceFound: string[] = [];
  /**
   * What the next balance credit does: "made" makes it; "refused" refuses it and makes nothing;
   * "lost" makes it and then fails to answer; "down" fails to answer having made nothing.
   */
  balanceAnswer: "made" | "refused" | "lost" | "down" = "made";
  /** Set by a test to make a look for a balance credit unreadable. */
  balanceListFailing = false;

  constructor(options: { host?: string; webhookSecret?: string } = {}) {
    this.host = options.host ?? "payments.stand-in.test";
    this.webhookSecret = options.webhookSecret ?? `whsec_${randomBytes(24).toString("hex")}`;
  }

  /**
   * The stand-in's customer for a buyer: a made-up id that is the same every time for the
   * same buyer, as Stripe's idempotency makes a repeated ask give the same customer.
   */
  async ensureCustomer(input: { customerRef: string }): Promise<{ providerCustomerId: string }> {
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider is set to fail", { status: 503 });
    }
    const providerCustomerId = FakePayments.customerIdFor(input.customerRef);
    this.customersAsked.push({ customerRef: input.customerRef, providerCustomerId });
    return { providerCustomerId };
  }

  /** The made-up id the stand-in gives this buyer as its customer. */
  static customerIdFor(customerRef: string): string {
    return `cus_standin_${createHash("sha256").update(customerRef, "utf8").digest("hex").slice(0, 24)}`;
  }

  /** The stand-in's made-up id of a plan's price, when it has one (`pricedPlans`). */
  planPriceId(plan: OwnerPlan, term: PlanTerm): string | undefined {
    return this.pricedPlans.has(`${plan}/${term}`) ? `price_standin_${plan}_${term}` : undefined;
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
    if (input.returnTo) {
      checkReturnPath(input.returnTo.successPath);
      checkReturnPath(input.returnTo.cancelPath);
    }
    const priceId = this.planPriceId(input.plan, input.term);
    if (!priceId) {
      throw new PaymentsError("the plan has no price");
    }
    checkCheckoutCredit(input, this.now());
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider is set to fail", { status: 503 });
    }
    const earlier = this.checkouts.find((entry) => entry.idempotencyKey === input.idempotencyKey);
    if (earlier) {
      // As Stripe: one key sent with other parameters is refused, not answered with the first.
      if (
        earlier.priceId !== priceId ||
        earlier.trialEnd?.getTime() !== input.trialEnd?.getTime() ||
        earlier.credit?.couponId !== input.credit?.couponId
      ) {
        throw new PaymentsError("Stripe refused the request", { status: 400, code: 4 });
      }
      return {
        url: earlier.url,
        sessionId: earlier.sessionId,
        expiresAt: earlier.expiresAt,
        priceId,
        trialEnd: wholeSeconds(earlier.trialEnd),
        creditId: earlier.credit?.creditId ?? null,
      };
    }
    if (input.credit) {
      // As Stripe: a coupon it does not hold, or one that can no longer be applied, is refused.
      const coupon = this.coupons.get(input.credit.couponId);
      if (!coupon || !this.couponValid(coupon)) {
        throw new PaymentsError("Stripe refused the request", { status: 400, code: 4 });
      }
    }
    const sessionId = `cs_test_${randomBytes(16).toString("hex")}`;
    const url = `https://${this.host}/checkout/${sessionId}`;
    // Whole seconds, as Stripe's `expires_at` is.
    const expiresAt =
      input.expiresAt === undefined
        ? new Date(
            Math.floor((this.now().getTime() + this.checkoutLifeMinutes * 60_000) / 1000) * 1000,
          )
        : (wholeSeconds(input.expiresAt) ?? input.expiresAt);
    const { expiresAt: expiresAtAsked, ...rest } = input;
    this.checkouts.push({ ...rest, expiresAtAsked, priceId, url, sessionId, expiresAt });
    this.checkoutStates.set(sessionId, "open");
    return {
      url,
      sessionId,
      expiresAt,
      priceId,
      trialEnd: wholeSeconds(input.trialEnd),
      creditId: input.credit?.creditId ?? null,
    };
  }

  /**
   * Stands for the buyer paying a checkout: it is complete, and the coupon it carries, if any, is
   * used, as Stripe counts a coupon redeemed when it is applied.
   */
  completeCheckout(sessionId: string): void {
    const made = this.checkouts.find((entry) => entry.sessionId === sessionId);
    if (!made || this.checkoutStates.get(sessionId) !== "open") {
      throw new Error("the stand-in holds no open checkout of that id");
    }
    this.checkoutStates.set(sessionId, "complete");
    const coupon = made.credit ? this.coupons.get(made.credit.couponId) : undefined;
    if (coupon) {
      coupon.timesRedeemed += 1;
    }
  }

  async ensureCreditCoupon(input: {
    creditId: string;
    amountCents: number;
    redeemBy: Date;
  }): Promise<{ couponId: string; valid: boolean }> {
    const couponId = creditCouponId(input.creditId);
    const key = creditCouponKey(input.creditId);
    this.couponsAsked.push(key);
    const make = () => {
      if (!this.coupons.has(couponId)) {
        this.coupons.set(couponId, {
          creditId: input.creditId,
          amountCents: input.amountCents,
          redeemBy: wholeSeconds(input.redeemBy) ?? input.redeemBy,
          timesRedeemed: 0,
        });
      }
    };
    const answer = this.failing ? "down" : this.couponAnswer;
    if (answer === "refused") {
      throw new PaymentsRefused("Stripe refused the request", {
        status: 400,
        code: 4,
        readable: true,
      });
    }
    if (answer === "made" && !this.coupons.has(couponId)) {
      make();
      return this.couponAnswerFor(couponId, input);
    }
    if (answer === "lost") {
      make();
    }
    // Already there, or an outcome not known: one read of the fixed id settles it.
    this.couponsRead.push(couponId);
    if (this.couponReadFailing || this.failing) {
      throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
    }
    if (!this.coupons.has(couponId)) {
      throw new PaymentsError("the Buying Pass credit's coupon is not at Stripe", {
        status: 404,
        stripeCode: "resource_missing",
        readable: true,
      });
    }
    return this.couponAnswerFor(couponId, input);
  }

  /** A coupon of the stand-in's checked as the adapter checks Stripe's answer. */
  private couponAnswerFor(
    couponId: string,
    input: { creditId: string; amountCents: number; redeemBy: Date },
  ): { couponId: string; valid: boolean } {
    const coupon = this.coupons.get(couponId);
    if (
      !coupon ||
      coupon.creditId !== input.creditId ||
      coupon.amountCents !== input.amountCents ||
      coupon.redeemBy.getTime() !== wholeSeconds(input.redeemBy)?.getTime()
    ) {
      throw new PaymentsError("Stripe's coupon answer is not the one asked for");
    }
    return { couponId, valid: this.couponValid(coupon) };
  }

  private couponValid(coupon: { redeemBy: Date; timesRedeemed: number }): boolean {
    return coupon.timesRedeemed < 1 && coupon.redeemBy.getTime() > this.now().getTime();
  }

  async expirePlanCheckout(input: {
    providerCustomerId: string;
    sessionId: string;
  }): Promise<void> {
    this.planCheckoutsExpired.push(input.sessionId);
    const made = this.checkouts.find((entry) => entry.sessionId === input.sessionId);
    if (this.failing || !made) {
      throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
    }
    if (made.providerCustomerId !== input.providerCustomerId) {
      throw new PaymentsError("the checkout is not for the buyer's provider customer");
    }
    // As Stripe: only an open checkout can be expired.
    if (this.checkoutStates.get(input.sessionId) !== "open") {
      throw new PaymentsError("Stripe refused the request", { status: 400, code: 4 });
    }
    this.checkoutStates.set(input.sessionId, "expired");
  }

  async readCheckout(input: {
    providerCustomerId: string;
    sessionId: string;
  }): Promise<CheckoutPresent> {
    this.checkoutsAsked.push(input.sessionId);
    const made = this.checkouts.find((entry) => entry.sessionId === input.sessionId);
    const state = this.checkoutStates.get(input.sessionId);
    if (this.failing || !made || !state) {
      throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
    }
    // As the Stripe adapter refuses a checkout whose customer is not the bound one.
    if (made.providerCustomerId !== input.providerCustomerId) {
      throw new PaymentsError("the checkout is not for the buyer's provider customer");
    }
    const creditId = made.credit?.creditId ?? null;
    if (state === "open") {
      return { status: "open", url: made.url, trialEnd: wholeSeconds(made.trialEnd), creditId };
    }
    if (state === "expired") {
      return { status: "expired", creditId };
    }
    // What its coupon took off: the coupon's amount, at most the price.
    const coupon = made.credit ? this.coupons.get(made.credit.couponId) : undefined;
    const price = this.priceCents(made.plan, made.term);
    return {
      status: "complete",
      creditId,
      coupons: made.credit ? [made.credit.couponId] : [],
      discountCents: coupon ? Math.min(coupon.amountCents, price) : 0,
    };
  }

  /**
   * What the stand-in's prices cost, in cents, for the discount a completed checkout reports: a
   * test sets them to the settings it uses. By default the settings' own defaults.
   */
  readonly priceCentsByPlan = new Map<string, number>([
    ["owner_small/quarter", 3_000],
    ["owner_small/year", 9_000],
    ["owner_household/quarter", 5_000],
    ["owner_household/year", 15_000],
  ]);

  private priceCents(plan: OwnerPlan, term: PlanTerm): number {
    return this.priceCentsByPlan.get(`${plan}/${term}`) ?? 0;
  }

  /**
   * A deleted customer is answered as Stripe's list of subscriptions would answer it: Stripe's
   * reference says deleting a customer cancels its active subscriptions at once, and that a
   * canceled subscription is still listed, "including those belonging to deleted customers". So
   * it is free, naming the subscription a test set for it as canceled, or none when it set none.
   */
  async presentState(input: { providerCustomerId: string }): Promise<PresentState> {
    this.presentAsked.push(input.providerCustomerId);
    const state = this.present.get(input.providerCustomerId);
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
    }
    if (this.deletedCustomers.has(input.providerCustomerId)) {
      const subscription = state?.providerSubscriptionId ?? null;
      return {
        plan: "free",
        term: null,
        providerSubscriptionId: subscription,
        status: subscription === null ? "none" : "canceled",
        endsAtPeriodEnd: false,
        periodEndsAt: null,
      };
    }
    if (!state) {
      throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
    }
    const status = knownState(state);
    return {
      endsAtPeriodEnd: false,
      periodEndsAt: null,
      ...state,
      // A paid plan is billed every three months unless a test says otherwise; free has no term.
      term: state.plan === "free" ? null : (state.term ?? "quarter"),
      status,
    };
  }

  async setEndAtPeriodEnd(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
    end: boolean;
  }): Promise<{ endsAtPeriodEnd: boolean }> {
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider is set to fail");
    }
    this.endRequests.push({ ...input });
    const lost = this.takeLost("setEndAtPeriodEnd");
    if (lost && !lost.took) {
      throw new PaymentsError("the stand-in payment provider lost the answer");
    }
    const state = this.present.get(input.providerCustomerId);
    // As Stripe: a subscription that is not this customer's present one is not one to change.
    if (!state || state.providerSubscriptionId !== input.providerSubscriptionId) {
      throw new PaymentsError("Stripe refused the request", { status: 404, code: 4 });
    }
    this.present.set(input.providerCustomerId, { ...state, endsAtPeriodEnd: input.end });
    if (lost) {
      throw new PaymentsError("the stand-in payment provider lost the answer");
    }
    return { endsAtPeriodEnd: input.end };
  }

  async cancelNow(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
  }): Promise<void> {
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider is set to fail");
    }
    this.cancelRequests.push({ ...input });
    const lost = this.takeLost("cancelNow");
    if (lost && !lost.took) {
      throw new PaymentsError("the stand-in payment provider lost the answer");
    }
    const state = this.present.get(input.providerCustomerId);
    // As Stripe: only this customer's present subscription, and not one already cancelled.
    if (
      !state ||
      state.providerSubscriptionId !== input.providerSubscriptionId ||
      state.status === "canceled"
    ) {
      throw new PaymentsError("Stripe refused the request", { status: 400, code: 4 });
    }
    // Cancelled at once: no plan, and nothing left to end at a period's end.
    this.present.set(input.providerCustomerId, {
      ...state,
      plan: "free",
      term: null,
      status: "canceled",
      endsAtPeriodEnd: false,
    });
    this.subscriptionStates.set(input.providerSubscriptionId, {
      providerCustomerId: input.providerCustomerId,
      status: "canceled",
    });
    if (lost) {
      throw new PaymentsError("the stand-in payment provider lost the answer");
    }
  }

  async readSubscription(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
  }): Promise<{ paymentMethodId: string | null; status: SubscriptionStatus | null }> {
    const state = this.present.get(input.providerCustomerId);
    if (this.failing || !state) {
      throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
    }
    const paymentMethodId = this.subscriptionCards.get(input.providerSubscriptionId) ?? null;
    const word =
      state.providerSubscriptionId === input.providerSubscriptionId
        ? state.status
        : this.otherSubscription(input).status;
    // As the Stripe adapter: a state that is none of the eight is refused, never acted on.
    const status = readSubscriptionStatus(word);
    if (!status) {
      throw new PaymentsError("Stripe's subscription answer named a state this code does not know");
    }
    return { paymentMethodId, status };
  }

  /** A subscription that is not the customer's present one, as `subscriptionStates` holds it. */
  private otherSubscription(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
  }): { status: string } {
    const other = this.subscriptionStates.get(input.providerSubscriptionId);
    // As Stripe: a subscription the stand-in does not know, or another customer's, is not found.
    if (!other || other.providerCustomerId !== input.providerCustomerId) {
      throw new PaymentsError("Stripe refused the request", { status: 404, code: 4 });
    }
    return other;
  }

  async createCardSetup(input: {
    providerCustomerId: string;
    customerRef: string;
  }): Promise<{ setupId: string; clientSecret: string }> {
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider is set to fail");
    }
    const setupId = `seti_standin${randomBytes(12).toString("hex")}`;
    const clientSecret = `${setupId}_secret_${randomBytes(12).toString("hex")}`;
    this.cardSetups.set(setupId, {
      providerCustomerId: input.providerCustomerId,
      customerRef: input.customerRef,
      clientSecret,
      status: "requires_payment_method",
      paymentMethodId: null,
      ours: true,
    });
    return { setupId, clientSecret };
  }

  /** As the buyer's card being taken on the provider's own fields: the set-up succeeds with it. */
  finishCardSetup(setupId: string, paymentMethodId: string): void {
    const setup = this.cardSetups.get(setupId);
    if (!setup) {
      throw new Error("the stand-in made no card set-up with that id");
    }
    this.cardSetups.set(setupId, { ...setup, status: "succeeded", paymentMethodId });
  }

  async readCardSetup(input: { setupId: string }): Promise<CardSetupState> {
    if (!CARD_SETUP_ID.test(input.setupId)) {
      throw new PaymentsError("the card set-up id is not in the provider's shape");
    }
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider is set to fail");
    }
    const setup = this.cardSetups.get(input.setupId);
    if (!setup) {
      throw new PaymentsError("Stripe refused the request", { status: 404, code: 4 });
    }
    return {
      providerCustomerId: setup.providerCustomerId,
      status: setup.status,
      paymentMethodId: setup.paymentMethodId,
      ours: setup.ours,
      customerRef: setup.customerRef,
    };
  }

  async setSubscriptionCard(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
    paymentMethodId: string;
  }): Promise<void> {
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider is set to fail");
    }
    this.cardRequests.push({ ...input });
    const lost = this.takeLost("setSubscriptionCard");
    if (lost && !lost.took) {
      throw new PaymentsError("the stand-in payment provider lost the answer");
    }
    const state = this.present.get(input.providerCustomerId);
    // As Stripe: the subscription must be this customer's, and the card one it took for them.
    const taken = [...this.cardSetups.values()].some(
      (setup) =>
        setup.providerCustomerId === input.providerCustomerId &&
        setup.status === "succeeded" &&
        setup.paymentMethodId === input.paymentMethodId,
    );
    if (!state || state.providerSubscriptionId !== input.providerSubscriptionId || !taken) {
      throw new PaymentsError("Stripe refused the request", { status: 400, code: 4 });
    }
    this.subscriptionCards.set(input.providerSubscriptionId, input.paymentMethodId);
    if (lost) {
      throw new PaymentsError("the stand-in payment provider lost the answer");
    }
  }

  /** The lost answer set for this call, used up by taking it. */
  private takeLost(call: LosableCall) {
    const lost = this.loseNext;
    if (lost?.call !== call) {
      return undefined;
    }
    this.loseNext = undefined;
    return lost;
  }

  /**
   * Deletes the stand-in's customer, as `deleteOutcome` scripts it. `failing` is a provider that
   * is down: the outcome is unknown (no status) and nothing is deleted.
   */
  async deleteCustomer(input: { providerCustomerId: string }): Promise<void> {
    this.deletedAsked.push(input.providerCustomerId);
    if (this.whileDeleting) {
      await this.whileDeleting();
    }
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider did not answer");
    }
    if (this.unknownCustomers.has(input.providerCustomerId)) {
      throw new PaymentsError("Stripe refused the request", { status: 404 });
    }
    const outcome = this.deleteOutcome;
    if (outcome?.kind === "refuse") {
      throw new PaymentsError("Stripe refused the request", {
        status: outcome.status,
        code: outcome.code,
      });
    }
    if (outcome?.kind === "unknown") {
      if (outcome.tookEffect) {
        this.deletedCustomers.add(input.providerCustomerId);
      }
      throw new PaymentsError("the stand-in payment provider did not answer");
    }
    this.deletedCustomers.add(input.providerCustomerId);
  }

  /**
   * "not_known" for a customer in `unknownCustomers`, "gone" for one in `deletedCustomers`, and
   * "present" for any other.
   */
  async customerPresence(input: { providerCustomerId: string }): Promise<CustomerPresence> {
    this.presenceAsked.push(input.providerCustomerId);
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
    }
    if (this.unknownCustomers.has(input.providerCustomerId)) {
      return "not_known";
    }
    return this.deletedCustomers.has(input.providerCustomerId) ? "gone" : "present";
  }

  async createPassCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
  }): Promise<PassCheckout> {
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider is set to fail", { status: 503 });
    }
    const facts = {
      mode: "payment",
      amountSubtotalCents: this.passPriceCents,
      currency: this.passCurrency,
    };
    const earlier = this.passCheckouts.find(
      (entry) => entry.idempotencyKey === input.idempotencyKey,
    );
    if (earlier) {
      return {
        url: earlier.url,
        sessionId: earlier.sessionId,
        providerCustomerId: earlier.providerCustomerId,
        ...facts,
      };
    }
    const sessionId = `cs_test_pass_${randomBytes(16).toString("hex")}`;
    const url = `https://${this.host}/pass/${sessionId}`;
    this.passCheckouts.push({ ...input, url, sessionId });
    this.passPresent.set(sessionId, { kind: "open" });
    return { url, sessionId, providerCustomerId: input.providerCustomerId, ...facts };
  }

  async expireCheckout(input: {
    providerCustomerId: string;
    sessionId: string;
  }): Promise<PassPresent> {
    this.expired.push(input.sessionId);
    const state = this.ownPass(input);
    // As Stripe: only an open checkout can be expired.
    if (state.kind !== "open") {
      throw new PaymentsError("Stripe refused the request", { status: 400, code: 4 });
    }
    this.passPresent.set(input.sessionId, { kind: "expired" });
    return { kind: "expired" };
  }

  async presentPass(input: {
    providerCustomerId: string;
    sessionId: string;
  }): Promise<PassPresent> {
    this.passAsked.push([input.providerCustomerId, input.sessionId]);
    this.passCalls.push("present");
    return { ...this.ownPass(input) };
  }

  async refundPass(input: {
    providerPaymentId: string;
    idempotencyKey: string;
    passId: string;
    amountCents: number;
  }): Promise<ProviderRefundRecord> {
    this.passCalls.push("refund");
    const records = this.refundRecords.get(input.providerPaymentId) ?? [];
    const earlier = this.refunds.find(
      (entry) => entry.idempotencyKey === input.idempotencyKey && entry.refundId,
    );
    const known = records.find((record) => record.id === earlier?.refundId);
    const asked: (typeof this.refunds)[number] = { ...input };
    this.refunds.push(asked);
    if (known) {
      // As Stripe: the same key answers with the same refund.
      asked.refundId = known.id;
      return { ...known };
    }
    if (this.refundAnswer === "refused") {
      throw new PaymentsRefused("Stripe refused the request", {
        status: 400,
        code: 4,
        ...(this.refusalCode ? { stripeCode: this.refusalCode } : {}),
        readable: true,
      });
    }
    if (this.refundAnswer === "down") {
      throw new PaymentsError("the stand-in payment provider did not answer", { status: 503 });
    }
    const state = [...this.passPresent.values()].find(
      (present) => present.kind === "paid" && present.providerPaymentId === input.providerPaymentId,
    );
    const paid = state?.kind === "paid" ? state.amountPaidCents : 0;
    const taken = records
      .filter((record) => record.status !== "failed" && record.status !== "canceled")
      .reduce((sum, record) => sum + record.amountCents, 0);
    const left = paid - taken;
    const amount = input.amountCents;
    if (left <= 0 || amount > left) {
      // As Stripe: a charge refunded in full cannot be refunded again, nor for more than is left.
      throw new PaymentsAlreadyRefunded("Stripe refused the refund", {
        status: 400,
        code: 4,
        stripeCode: "charge_already_refunded",
        readable: true,
      });
    }
    const record: ProviderRefundRecord = {
      id: `re_standin_${randomBytes(12).toString("hex")}`,
      amountCents: amount,
      status: this.refundAnswer === "pending" ? "pending" : "succeeded",
      passId: this.refundingJob === undefined ? input.passId : null,
      ...(this.refundingJob === undefined ? {} : { repairJobId: this.refundingJob }),
      pendingReason: this.refundAnswer === "pending" ? "processing" : null,
      failureReason: null,
      // Whole seconds, as Stripe's `created`.
      createdAt: new Date(Math.floor(Date.now() / 1000) * 1000),
    };
    asked.refundId = record.id;
    this.refundRecords.set(input.providerPaymentId, [record, ...records]);
    this.syncRefunded(input.providerPaymentId);
    if (this.refundAnswer === "lost") {
      throw new PaymentsError("the stand-in payment provider did not answer", { status: 503 });
    }
    return { ...record };
  }

  async listRefunds(input: { providerPaymentId: string }): Promise<ProviderRefundRecord[]> {
    this.refundsListed.push(input.providerPaymentId);
    this.passCalls.push("list");
    if (this.failing || this.listFailing) {
      throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
    }
    return (this.refundRecords.get(input.providerPaymentId) ?? []).map((record) => ({
      ...record,
    }));
  }

  async creditBalance(input: {
    providerCustomerId: string;
    idempotencyKey: string;
    creditId: string;
    amountCents: number;
  }): Promise<{ id: string }> {
    this.balanceAsked.push({ ...input });
    const earlier = this.balanceCredits.find(
      (credit) => credit.idempotencyKey === input.idempotencyKey,
    );
    if (earlier) {
      // As Stripe: the same key answers with the same transaction.
      return { id: earlier.id };
    }
    if (this.balanceAnswer === "refused") {
      throw new PaymentsRefused("Stripe refused the request", {
        status: 400,
        code: 4,
        readable: true,
      });
    }
    if (this.failing || this.balanceAnswer === "down") {
      throw new PaymentsError("the stand-in payment provider did not answer");
    }
    const made = {
      ...input,
      id: `cbtxn_standin_${randomBytes(12).toString("hex")}`,
    };
    this.balanceCredits.push(made);
    if (this.balanceAnswer === "lost") {
      throw new PaymentsError("the stand-in payment provider did not answer");
    }
    return { id: made.id };
  }

  async findBalanceCredit(input: {
    providerCustomerId: string;
    creditId: string;
  }): Promise<{ id: string } | null> {
    this.balanceFound.push(input.creditId);
    if (this.failing || this.balanceListFailing) {
      throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
    }
    const made = this.balanceCredits.find(
      (credit) =>
        credit.creditId === input.creditId &&
        credit.providerCustomerId === input.providerCustomerId,
    );
    return made ? { id: made.id } : null;
  }

  // --- Step 4: the one-off repair job (docs/repair-job.md). ---
  /** What a new repair job's checkout costs, in cents. A test changes it to stand for a wrong price. */
  repairJobPriceCents = 1500;
  /** Every repair job checkout made, oldest first, with the job and the path it returns to. */
  readonly repairJobCheckouts: { jobId: string; returnPath: string; sessionId: string }[] = [];
  /** The job a refund being made is for: set only while refundRepairJob runs. */
  private refundingJob: string | undefined;

  async createRepairJobCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
    jobId: string;
    returnPath: string;
  }): Promise<PassCheckout> {
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider is set to fail", { status: 503 });
    }
    const facts = {
      mode: "payment",
      amountSubtotalCents: this.repairJobPriceCents,
      currency: this.passCurrency,
    };
    // Kept with the pass checkouts, so it is read back, expired and owned as one.
    const earlier = this.passCheckouts.find(
      (entry) => entry.idempotencyKey === input.idempotencyKey,
    );
    if (earlier) {
      return {
        url: earlier.url,
        sessionId: earlier.sessionId,
        providerCustomerId: earlier.providerCustomerId,
        ...facts,
      };
    }
    const sessionId = `cs_test_job_${randomBytes(16).toString("hex")}`;
    const url = `https://${this.host}/job/${sessionId}`;
    this.passCheckouts.push({
      customerRef: input.customerRef,
      idempotencyKey: input.idempotencyKey,
      providerCustomerId: input.providerCustomerId,
      url,
      sessionId,
    });
    this.repairJobCheckouts.push({ jobId: input.jobId, returnPath: input.returnPath, sessionId });
    this.passPresent.set(sessionId, { kind: "open" });
    return { url, sessionId, providerCustomerId: input.providerCustomerId, ...facts };
  }

  async refundRepairJob(input: {
    providerPaymentId: string;
    idempotencyKey: string;
    jobId: string;
    amountCents: number;
  }): Promise<ProviderRefundRecord> {
    // The pass's stand-in refund, the same in every answer, with the job in place of a pass.
    this.refundingJob = input.jobId;
    try {
      return await this.refundPass({
        providerPaymentId: input.providerPaymentId,
        idempotencyKey: input.idempotencyKey,
        passId: input.jobId,
        amountCents: input.amountCents,
      });
    } finally {
      this.refundingJob = undefined;
    }
  }

  /**
   * Changes the status of a refund the stand-in holds, as Stripe does when a pending refund
   * succeeds or fails, and keeps the charge's refunded amount in step with it.
   */
  settleRefund(refundId: string, status: ProviderRefundRecord["status"]): void {
    for (const [paymentId, records] of this.refundRecords) {
      const found = records.find((record) => record.id === refundId);
      if (found) {
        found.status = status;
        this.syncRefunded(paymentId);
      }
    }
  }

  /** Adds a refund made by someone else (by hand in the dashboard), as Stripe would hold it. */
  addRefundRecord(providerPaymentId: string, record: ProviderRefundRecord): void {
    this.refundRecords.set(providerPaymentId, [
      { ...record },
      ...(this.refundRecords.get(providerPaymentId) ?? []),
    ]);
    this.syncRefunded(providerPaymentId);
  }

  /** The charge's refunded amount, as the sum of the refunds that went through or are pending. */
  private syncRefunded(providerPaymentId: string): void {
    const taken = (this.refundRecords.get(providerPaymentId) ?? [])
      .filter((record) => record.status === "succeeded" || record.status === "pending")
      .reduce((sum, record) => sum + record.amountCents, 0);
    for (const [sessionId, state] of this.passPresent) {
      if (state.kind === "paid" && state.providerPaymentId === providerPaymentId) {
        this.passPresent.set(sessionId, {
          ...state,
          refundedCents: Math.min(taken, state.amountPaidCents),
        });
      }
    }
  }

  /**
   * The state of a checkout the stand-in made for this customer. One made for another customer
   * is refused, as the Stripe adapter refuses one whose customer is not the bound one.
   */
  private ownPass(input: { providerCustomerId: string; sessionId: string }): PassPresent {
    const made = this.passCheckouts.find((entry) => entry.sessionId === input.sessionId);
    const state = this.passPresent.get(input.sessionId);
    if (this.failing || !state) {
      throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
    }
    if (made && made.providerCustomerId !== input.providerCustomerId) {
      throw new PaymentsError("the checkout is not for the buyer's provider customer");
    }
    return state;
  }

  /** A delivery of this event, signed as Stripe signs one, at this moment. */
  signedDelivery(event: unknown, at: Date): { body: string; signature: string } {
    const body = JSON.stringify(event);
    return { body, signature: this.signature(body, at) };
  }

  /** The Stripe-Signature header for this exact body at this moment. */
  signature(body: string, at: Date): string {
    const timestamp = Math.floor(at.getTime() / 1000);
    const v1 = createHmac("sha256", this.webhookSecret)
      .update(`${timestamp}.${body}`, "utf8")
      .digest("hex");
    return `t=${timestamp},v1=${v1}`;
  }
}
