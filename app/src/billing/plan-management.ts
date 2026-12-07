// The seam between billing and the account page (docs/billing.md, "Managing a plan on the account
// page"; docs/account.md, "The account page"). The page's routes reach the payment provider only
// through PlanManagement, and Billing (src/billing/service.ts) is the one thing that implements it.
//
// Three rules hold for everything here:
// - The plan is never written from a form. Each method that changes something sends the provider
//   one request and then asks the provider for the buyer's present state, which is applied under
//   the latest-ask rule (rule 12) exactly as a delivery's ask is. The page shows what is stored.
// - A request whose outcome is unknown is found out by reading the provider. Nothing here sends
//   the same request a second time.
// - The customer id is always the session's. Nothing here takes an id of the provider's from a
//   form except a card set-up's, and that one is checked against the buyer's bound provider
//   customer by asking the provider before anything is done with it.

import type { CreditRedeemed } from "./pass-credit.js";
import type { OwnerPlan, PlanTerm } from "./prices.js";
import type { StoredStatus } from "./status.js";

/**
 * What the account page shows of the buyer's paid plan besides `customers.plan`: what the
 * provider said when last asked, as stored in `billing_accounts`. Read as the owner role, since
 * the run role cannot read that table. Reaches no provider.
 */
export interface PlanBilling {
  /** False when payments are off: the page offers nothing that needs the provider. */
  connected: boolean;
  /** A customer of the connected provider is on record for this buyer. */
  hasProviderCustomer: boolean;
  /**
   * The provider's word for the subscription's state when last asked, or "none"; "unrecognised"
   * for a stored word that is none of them (src/billing/status.ts). What it means is
   * `storedStatusMeaning`'s to say.
   */
  status: StoredStatus;
  /** The provider said the subscription ends at the end of the paid period. */
  endsAtPeriodEnd: boolean;
  /** When the paid period ends, as the provider said when last asked, or undefined. */
  periodEndsAt: Date | undefined;
  /** The term of the plan's price as the provider said when last asked: null when none gives a plan. */
  term: PlanTerm | null;
  /** Whether the card page can be offered: payments connected and a key for the provider's fields set. */
  cardForm: boolean;
  /**
   * An ask of the provider for this buyer's plan is owed and not yet answered (a delivery came,
   * or a request's outcome is not known), so what is stored may be behind. The page says so.
   */
  checking: boolean;
  /**
   * A Buying Pass credit is set aside for a plan checkout the buyer opened and has not finished
   * (docs/billing.md, "The free quarter with a Buying Pass"). Read as the owner, since the run role
   * cannot read which checkout holds a credit. Left out, none is.
   */
  creditHeld?: boolean;
}

/**
 * How a cancel or a resume ended.
 * - "done": the provider took the request and its present state was applied. The page shows it.
 * - "nothing_to_change": the provider says there is no subscription of the kind the form was
 *   for (a paid one, active or trialing, for a cancel or a keep; one whose payment failed, past_due
 *   or unpaid, for a cancel at once), or it was already as asked. Its present state was applied, and the page shows it.
 * - "refused": the provider answered and refused. Nothing was changed.
 * - "not_reached": no request to change anything was sent: the provider could not be asked which
 *   subscription to change, its answer was passed by a later ask before it could be acted on, an
 *   ask could not be marked owed first, or another change of this buyer's is still being sent.
 * - "not_confirmed": the request was sent, and either its own outcome is unknown or the
 *   provider's state after it could not be read. Whether it took is not known here; an ask of the
 *   provider was marked owed before it was sent, housekeeping makes it, and the provider's own
 *   delivery prompts one too. While its own outcome is unknown, the buyer's change claim is kept
 *   until it runs out, so no other change crosses one that may still land.
 * - "off": payments are off, or no customer of the connected provider is on record.
 */
export type PlanChangeOutcome =
  | "done"
  | "nothing_to_change"
  | "refused"
  | "not_reached"
  | "not_confirmed"
  | "off";

/** A checkout for a plan, asked for from the account page by a buyer with no paid plan. */
export type PlanCheckout =
  /**
   * The provider's own checkout page, and when its first charge is taken when that is not at once,
   * as the provider holds it for this very checkout (never worked out from the buyer's grant), and
   * the Buying Pass credit's amount in cents when its one-time coupon comes off the first bill.
   */
  | { kind: "page"; url: string; firstPaymentAt?: Date; creditCents?: number }
  /**
   * The provider says this buyer already has a subscription for a plan: one that gives it (a paid
   * one, or one whose payment Stripe is retrying), or one Stripe stopped retrying that may still
   * be collected. Its present state was applied, and no checkout was made, so a second
   * subscription is never sold beside it.
   */
  | { kind: "has_subscription" }
  /** The provider could not be reached or refused, and no checkout was made. */
  | { kind: "failed" }
  /** Payments are off, or the plan is not on sale (OWNER_SALES), or the plan and term have no price. */
  | { kind: "off" };

/** What the card page needs to show the provider's own fields. */
export type CardSetup =
  | {
      kind: "ready";
      /** The provider's id for this set-up. Written into the page's form and checked again on its return. */
      setupId: string;
      /** What the provider's script needs to show its fields for this set-up. Never logged. */
      clientSecret: string;
      /** The provider's publishable key, which is safe in a page. */
      publishableKey: string;
    }
  /**
   * The set-up last made for the buyer had succeeded and was not yet applied (the page was loaded
   * again after Stripe took the card): it was applied now, and the subscription's card is its.
   */
  | { kind: "saved" }
  /**
   * The set-up last made for the buyer is still being confirmed at the provider, or succeeded and
   * could not be applied now: no new set-up was made, so the card Stripe may have taken is not
   * thrown away. The provider's delivery about it applies it.
   */
  | { kind: "pending" }
  /** The provider says there is no subscription whose card could be changed. */
  | { kind: "no_subscription" }
  | { kind: "failed" }
  | { kind: "off" };

/**
 * How applying a finished card set-up ended.
 * - "changed": the provider says the subscription's card is this set-up's, by this call or an
 *   earlier one for the same set-up.
 * - "not_finished": the provider says the set-up failed or was never confirmed. Nothing was
 *   changed by this call.
 * - "refused": the set-up is not the one the card page last made for this buyer, is not this
 *   buyer's at the provider, or there is no subscription to give it to; or the provider refused.
 *   Nothing was changed by this call.
 * - "not_confirmed": the set-up is still being confirmed at the provider, the provider could not
 *   be read or did not answer, or another change of the buyer's holds the change claim. The
 *   provider's own delivery about the set-up applies it later (the webhook), after reading what
 *   the subscription's card is.
 *
 * A set-up is applied under the buyer's change claim, the one cancel and resume take, from before
 * the subscription's card is read until the set-up is marked applied or given up, so two set-ups'
 * applications never cross and one set-up's card is written once.
 */
export type CardApplied = "changed" | "not_finished" | "refused" | "not_confirmed" | "off";

export interface PlanManagement {
  planBilling(customerId: string): Promise<PlanBilling>;
  /**
   * Cancels the plan at the end of the paid period, for a paid subscription (active or trialing). One
   * request to the provider, then its present state. When the provider's fresh answer is not a paid
   * one (its payment has since failed, say), nothing is sent: "nothing_to_change", and the page the
   * buyer goes back to shows the state now and its own button.
   */
  cancelAtPeriodEnd(customerId: string): Promise<PlanChangeOutcome>;
  /**
   * Cancels at once a subscription whose payment failed (past_due, while Stripe retries it, or
   * unpaid), so the provider stops trying to collect it: those states' own form. One request to
   * the provider, confirmed by reading that subscription. When the provider's fresh answer is
   * neither (the payment has since gone through, say), nothing is sent: "nothing_to_change".
   */
  cancelNow(customerId: string): Promise<PlanChangeOutcome>;
  /**
   * Undoes a cancel at the period's end before the period ends, for a paid subscription (active
   * or trialing). One request to the provider, then its present state; otherwise "nothing_to_change".
   */
  resume(customerId: string): Promise<PlanChangeOutcome>;
  /**
   * Asks the provider for the buyer's plan now and applies the answer under the latest-ask rule.
   * False when it could not be asked or there is nobody to ask about; an ask is then still owed
   * to housekeeping where one was started.
   */
  refresh(customerId: string): Promise<boolean>;
  /**
   * A checkout for one plan and term for the buyer's bound provider customer. While an earlier
   * checkout of this buyer's for the same price can still be paid, that one is answered again;
   * one for another price is expired at the provider first, so there is never a second payable
   * one. A buyer with a live plan granted by a purchase is charged first when the grant ends
   * (`subscription_data[trial_end]`), when that is far enough off (CHECKOUT_TRIAL_MIN_HOURS).
   */
  planCheckout(customerId: string, plan: OwnerPlan, term: PlanTerm): Promise<PlanCheckout>;
  /**
   * Starts a card set-up at the provider for the buyer's bound provider customer. While the one
   * last made is not applied it is read first, so a reload never throws away a card Stripe took:
   * one that succeeded is applied now ("saved", or "pending" when that cannot be confirmed), and
   * one still being confirmed is "pending"; only otherwise is a new one made in its place.
   */
  cardSetup(customerId: string): Promise<CardSetup>;
  /**
   * Makes the card of a finished set-up the one the buyer's subscription charges. Called with the
   * id the page's form carried back, and by the webhook for the provider's own delivery about the
   * set-up: the two do the same thing, and doing it twice changes nothing more.
   */
  applyCard(customerId: string, setupId: string): Promise<CardApplied>;
  /**
   * Redeems the buyer's Buying Pass free quarter (src/billing/pass-credit.ts): a granted quarter on
   * a free account, a credit off the next payment for a buyer who pays. Works with payments off
   * for a free account.
   */
  redeemCredit(customerId: string): Promise<CreditRedeemed>;
}
