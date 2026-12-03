// What each state of a subscription means to Ambaron (docs/billing.md, "What each subscription
// state means"), in one place. Every other part of billing, the account page and the chat asks
// `statusMeaning` or `storedStatusMeaning`; none tests a state's word by itself.
//
// Written from Stripe's pages as read on docs.stripe.com on 2026-12-03: the Subscription object
// ("Possible values are incomplete, incomplete_expired, trialing, active, past_due, canceled,
// unpaid, or paused"), the subscriptions overview's table of states, and the guide to
// subscription webhooks ("When a subscription changes to past_due, notify the customer directly
// and ask them to update their payment details"; "When a subscription changes to canceled or
// unpaid, revoke access to your product").
//
// Every switch here ends in a `never` check, so a state added to the list and not given a meaning
// is a type error, never a silent default.

import type { Plan } from "../db/schema.js";

/** Stripe's eight states of a subscription, the only words the adapters answer with. */
export const SUBSCRIPTION_STATUSES = [
  "incomplete",
  "incomplete_expired",
  "trialing",
  "active",
  "past_due",
  "canceled",
  "unpaid",
  "paused",
] as const;

export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/** A state as the present state names it: one of Stripe's eight, or "none" for no subscription. */
export type BillingStatus = SubscriptionStatus | "none";

/**
 * A state as `billing_accounts.status` holds it. Only an applied answer writes the column, so it
 * holds a `BillingStatus`; "unrecognised" is a word that is not one, which only a database written
 * by other code can hold (a development database from before the list was fixed). It is its own
 * named case (`storedStatusMeaning`), never read as any of the others.
 */
export type StoredStatus = BillingStatus | "unrecognised";

/**
 * What the account page's plan block draws for a state, with payments connected and a provider
 * customer on record:
 * - "by_plan": as the stored plan says (Plus renewing or set to end; or Free with Get Plus);
 * - "retrying": Plus, whose last payment failed while Stripe retries it: the retry line, no
 *   renewal date, "Change card" and the cancel at once;
 * - "stopped_retrying": Free, a payment Stripe has stopped retrying and may still be collected:
 *   the unpaid line, "Change card" and the cancel at once.
 */
export type PlanBlock = "by_plan" | "retrying" | "stopped_retrying";

/** What one state means. */
export interface StatusMeaning {
  /** The plan the state gives. */
  plan: Plan;
  /** What the account page draws for it. */
  block: PlanBlock;
  /**
   * A second subscription must not be sold beside one in this state: it gives Plus, or the
   * provider may still collect it. No checkout is made, from the page or the chat.
   */
  blocksCheckout: boolean;
  /** Its card can be changed on the card page. */
  cardChange: boolean;
  /** "Cancel Plus" at the period's end and "Keep Plus" act on it (a paid plan). */
  periodEndChange: boolean;
  /** "Cancel Plus" at once acts on it (a payment failed, and the provider may still collect). */
  cancelAtOnce: boolean;
  /**
   * The chat's question (`Billing.overdue`): it gives no Plus and a payment may still be owed, so
   * the chat sells nothing and says the payment is overdue. Only "unpaid": a past_due buyer is on
   * Plus and is treated as Plus everywhere.
   */
  owedWithoutPlus: boolean;
  /**
   * Which subscription the present state names, of several on one customer: the lowest rank,
   * newest first within a rank. Paid first, then one being retried, then one the provider stopped
   * retrying, then the rest.
   */
  rank: 0 | 1 | 2 | 3;
}

const PAID: StatusMeaning = {
  plan: "plus",
  block: "by_plan",
  blocksCheckout: true,
  cardChange: true,
  periodEndChange: true,
  cancelAtOnce: false,
  owedWithoutPlus: false,
  rank: 0,
};

/** Free, billing nothing and owed nothing: no sub, one never paid for, one ended or paused. */
const FREE: StatusMeaning = {
  plan: "free",
  block: "by_plan",
  blocksCheckout: false,
  cardChange: false,
  periodEndChange: false,
  cancelAtOnce: false,
  owedWithoutPlus: false,
  rank: 3,
};

/** What a state means. Each of the eight and "none" by name. */
export function statusMeaning(status: BillingStatus): StatusMeaning {
  switch (status) {
    case "active":
      // "The subscription is in good standing."
      return PAID;
    case "trialing":
      // "you can safely provision your product". Ambaron sells no trial, but one made by hand in
      // the dashboard is read as Stripe means it.
      return PAID;
    case "past_due":
      // A renewal's payment failed and Stripe is retrying it under the dashboard's retry rules
      // (new accounts: "up to 8 retries within 2 weeks"). Plus stays on meanwhile, as
      // Stripe's webhook guide says (revoke access on canceled or unpaid, not on past_due); when
      // the last retry fails the dashboard's setting moves it to canceled (docs/billing.md,
      // "Settings in Stripe's dashboard that this code relies on").
      return {
        plan: "plus",
        block: "retrying",
        blocksCheckout: true,
        cardChange: true,
        periodEndChange: false,
        cancelAtOnce: true,
        owedWithoutPlus: false,
        rank: 1,
      };
    case "unpaid":
      // Stripe has stopped retrying and leaves the invoice open: "revoke access to your product".
      // The payment may still be collected if the buyer pays it, so no second one is sold.
      return {
        plan: "free",
        block: "stopped_retrying",
        blocksCheckout: true,
        cardChange: true,
        periodEndChange: false,
        cancelAtOnce: true,
        owedWithoutPlus: true,
        rank: 2,
      };
    case "incomplete":
      // The first payment has not been made ("must make a successful payment within 23 hours to
      // activate the subscription").
      return FREE;
    case "paused":
      // Not billing ("Invoices are no longer created"). Ambaron pauses nothing: only the owner's
      // hand in the dashboard makes one.
      return FREE;
    case "canceled":
      // "a terminal state that can't be updated".
      return FREE;
    case "incomplete_expired":
      // "These subscriptions don't bill customers."
      return FREE;
    case "none":
      return FREE;
    default:
      return unhandled(status);
  }
}

/**
 * What a stored state means for the account page and the chat. A stored "unrecognised" word is
 * read as nothing the provider said: no Plus and nothing owed by its own account, so the page
 * draws the plan block by the stored plan, each of whose buttons asks the provider first and acts
 * only on its fresh answer; and the chat's question is false, so the chat goes by the stored plan,
 * as before any answer was stored. The next applied answer writes a word from the list.
 */
export function storedStatusMeaning(status: StoredStatus): Omit<StatusMeaning, "plan" | "rank"> {
  switch (status) {
    case "unrecognised":
      return {
        block: "by_plan",
        blocksCheckout: false,
        cardChange: false,
        periodEndChange: false,
        cancelAtOnce: false,
        owedWithoutPlus: false,
      };
    default:
      return statusMeaning(status);
  }
}

/** One of Stripe's eight states, or undefined for any other word. */
export function readSubscriptionStatus(value: unknown): SubscriptionStatus | undefined {
  return SUBSCRIPTION_STATUSES.find((status) => status === value);
}

/** A stored state's word as a `StoredStatus`: "none", one of the eight, or "unrecognised". */
export function readStoredStatus(value: string): StoredStatus {
  return value === "none" ? "none" : (readSubscriptionStatus(value) ?? "unrecognised");
}

function unhandled(status: never): never {
  throw new Error(
    `a subscription state has no meaning in src/billing/status.ts: ${String(status)}`,
  );
}
