// What billing does (docs/billing.md): a billing.changed event changes the buyer's plan and
// tells them in fixed words, with no model run (rule 7). No text carries a checkout: a plan is
// bought on the account page only (since 2026-12-06, when Plus and its texted offers went).
// The account page's checkout is the one address handed back in the clear: it goes to the
// buyer's own page behind their session, never into a text, and is never logged.

import type { Outbox } from "../actions/outbox.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import { eachWithProgress } from "../core/progress.js";
import type { Db, Tx } from "../db/client.js";
import { ensureCustomerConversation } from "../db/queries.js";
import { customerScope, systemRun } from "../db/scope.js";
import type { Vault } from "../secrets/vault.js";
import type { PlanSettings } from "./entitlements.js";
import {
  type CreditDeps,
  type CreditRedeemed,
  creditForCheckout,
  heldCredit,
  redeemPassCredit,
  settleCheckoutCredits,
  settleCheckoutRead,
  settleHeldCredit,
  settlePassCredits,
} from "./pass-credit.js";
import {
  CARD_SETUP_ID,
  type CardSetupState,
  type CheckoutPresent,
  type MadeCheckout,
  type PaymentsAdapter,
  PaymentsError,
  type PresentState,
} from "./payments.js";
import type {
  CardApplied,
  CardSetup,
  PlanBilling,
  PlanChangeOutcome,
  PlanCheckout,
  PlanManagement,
} from "./plan-management.js";
import { type OwnerPlan, type PlanTerm, readOwnerPlan, readPlanTerm } from "./prices.js";
import { grantsRunUntil } from "./standing.js";
import { statusMeaning } from "./status.js";
import {
  applyPlanChange,
  bindProviderCustomer,
  buyerForChange,
  buyerOfProviderCustomer,
  claimLookup,
  claimPlanChange,
  markAskOwed,
  markCardApplied,
  providerCustomerOf,
  reconcileDue,
  releasePlanChange,
  startLookup,
  storeCardSetup,
  storedCardSetup,
  storedPlanBilling,
  storedPlanCheckout,
  storePlanCheckout,
} from "./store.js";
import type {
  BillingBuyer,
  BillingEventInput,
  BillingEvents,
  PlanLinks,
  ProviderChange,
} from "./types.js";

/**
 * How soon housekeeping asks for a buyer's plan itself, from the moment a delivery about them
 * arrives or an event starts to ask, unless that ask's answer is applied first: soon, since
 * the buyer may have just paid.
 */
export const RECONCILE_FIRST_MINUTES = 5;
/** How long a failed ask again is put off. A fixed interval: Stripe's outages are short. */
export const RECONCILE_AGAIN_MINUTES = 15;
/**
 * The most buyers asked for again in one housekeeping pass. Each ask may wait on the provider
 * for its ten seconds, so one pass stays under a minute; the rest wait for the next pass.
 */
export const RECONCILE_BATCH = 5;

/** What one pass of asking again did. */
export interface ReconcilePass {
  /** Buyers whose plan the provider was asked for. */
  asked: number;
  /** Of those, the answers that were applied. */
  applied: number;
  /** Of those, the asks that failed and were put off. */
  postponed: number;
}

function minutesFrom(at: Date, minutes: number): Date {
  return new Date(at.getTime() + minutes * 60_000);
}

/**
 * How long after a checkout's stored end (Stripe's own `expires_at`) the provider is still asked
 * about it before another is made: our clock is not Stripe's, so a checkout whose time has passed
 * by ours may still be open by Stripe's. Past this, a checkout that still cannot be read no longer
 * blocks a new one.
 */
export const CHECKOUT_CLOCK_GRACE_MINUTES = 5;

/** Where Stripe sends a buyer who paid for a plan from the account page, and one who turned back. */
export const ACCOUNT_CHECKOUT_RETURN = {
  successPath: "/account/plan/done",
  cancelPath: "/account",
} as const;

/**
 * How far off the end of a buyer's granted plan must be for a checkout to put the first charge
 * there (`subscription_data[trial_end]`). Stripe's page "Create a Checkout Session" (read
 * 2026-12-06) says the trial end "Has to be at least 48 hours in the future"; a checkout stays
 * open for up to 24 hours by Stripe's default `expires_at`, and the buyer may pay at its end, so
 * 72. A grant that ends sooner is charged for at once: at most three days of it overlap the plan.
 */
export const CHECKOUT_TRIAL_MIN_HOURS = 72;

/**
 * The provider's answers in the 4xx range that are not a refusal of the request itself: a
 * timeout (408), a request that collided with another on the same object (409, Stripe's lock
 * timeout and idempotency conflict) and too many requests (429). Each says the provider could not
 * be asked just then, as no answer does, so what it means is found out by reading, never taken as
 * a refusal (https://docs.stripe.com/rate-limits).
 */
const NOT_REFUSALS: ReadonlySet<number> = new Set([408, 409, 429]);

/** A refusal the provider answered with: nothing was done, and sending it again would change nothing. */
export function refusedByProvider(error: unknown): boolean {
  const status = error instanceof PaymentsError ? error.details.status : undefined;
  return status !== undefined && status >= 400 && status <= 499 && !NOT_REFUSALS.has(status);
}

/**
 * How long a cancel or a keep from the account page holds its claim (`change_pending_until`):
 * longer than its requests can take, so a second press inside it sends nothing.
 */
export const CHANGE_CLAIM_SECONDS = 60;

/**
 * The set-up states in which the provider is still confirming the card: the card may yet be taken,
 * and the provider's delivery about the set-up applies it then.
 */
const SETUP_STILL_CONFIRMING: ReadonlySet<string> = new Set([
  "processing",
  "requires_action",
  "requires_confirmation",
]);

/**
 * The buyer holds a subscription for a plan that a second one must not be sold beside: one that
 * gives a plan, or one the provider may still collect (`blocksCheckout` in src/billing/status.ts).
 */
function holdsSubscription(present: PresentState): boolean {
  return (
    present.plan !== "free" ||
    (present.providerSubscriptionId !== null && statusMeaning(present.status).blocksCheckout)
  );
}

/**
 * Whether a checkout read back takes its first charge when this one would: the same time in whole
 * seconds, or both at once. A session whose time is not known (undefined) is never the same.
 */
function sameTrial(held: Date | null | undefined, wanted: Date | undefined): boolean {
  if (held === undefined) {
    return false;
  }
  const want = wanted === undefined ? null : Math.floor(wanted.getTime() / 1000);
  const have = held === null ? null : Math.floor(held.getTime() / 1000);
  return want === have;
}

/**
 * The page of a checkout, with its first charge's time when that is not at once, and the Buying
 * Pass credit's amount in cents when its coupon comes off the first bill.
 */
function pageOf(url: string, trialEnd: Date | null, creditCents?: number): CheckoutMade {
  return {
    kind: "page",
    url,
    ...(trialEnd ? { firstPaymentAt: trialEnd } : {}),
    ...(creditCents !== undefined ? { creditCents } : {}),
  };
}

/**
 * Which change of a plan the account page asked for, each its own form: "end" (cancel a plan that
 * renews), "keep" (keep it) and "now" (cancel a subscription whose payment failed: past_due or
 * unpaid). Each acts only on the kind of subscription it was shown for.
 */
type PlanChange = "end" | "keep" | "now";

/**
 * Whether a change's request was sent and what it did is not known yet: set just before the
 * request goes, and cleared when the provider answered it or a read shows it took. While set, the
 * buyer's change claim is not released, so it runs out by itself and no other change crosses one
 * that may still land.
 */
interface Unresolved {
  unresolved: boolean;
}

/** What the one way to a checkout for a plan came to (`planCheckoutFor`). */
type CheckoutMade =
  | { kind: "page"; url: string; firstPaymentAt?: Date; creditCents?: number }
  | { kind: "has_subscription" }
  /** The plan and term have no price. */
  | { kind: "off" }
  | { kind: "failed" };

/**
 * What one ask of the provider for a buyer's plan from the account page came to:
 * - "off": payments are off, or no customer of the connected provider is on record;
 * - "failed": the provider could not be asked or its answer could not be applied, and the ask
 *   started, if one was, stays owed to housekeeping;
 * - "answered": the provider's present state, which was applied unless a later ask had started
 *   (`applied`), and the provider customer it is about.
 */
type Asked =
  | { kind: "off" }
  | { kind: "failed" }
  | { kind: "answered"; present: PresentState; applied: boolean; providerCustomerId: string };

export interface BillingDeps {
  db: Db;
  outbox: Outbox;
  vault: Vault;
  clock: Clock;
  /** The payment provider. Left out when payments are off: then no link is ever made. */
  payments?: PaymentsAdapter | undefined;
  /** What the plans allow, for the texts that tell the buyer of a change of plan. */
  settings: PlanSettings;
  /**
   * Whether alerts can reach a buyer by email, asked inside the transaction that changes their plan
   * (mailAddressOf, src/account/service.ts, while email to customers is on): the text that a plan
   * ended says alerts go on by email only then. Left out, it promises no email.
   */
  alertsByMail?: ((tx: Tx, customerId: string) => Promise<boolean>) | undefined;
  /**
   * The provider's publishable key, which its own card fields on the card page need
   * (STRIPE_PUBLISHABLE_KEY). Left out, the card page is not offered.
   */
  publishableKey?: string | undefined;
  /** Told after each buyer reconcile asked about, that housekeeping has moved on. */
  onProgress?: (() => void) | undefined;
}

// Billing gives the plan links all but the account page's sign-in link, which the account
// service makes; src/app.ts puts the two together.
export class Billing implements BillingEvents, Omit<PlanLinks, "accountLink">, PlanManagement {
  constructor(private readonly deps: BillingDeps) {}

  get connected(): boolean {
    return this.deps.payments !== undefined;
  }

  async apply(input: BillingEventInput): Promise<{ replied: boolean }> {
    const { scope } = input;
    // The router matched the event to this buyer and the runner opened their scope from it.
    // A scope for anyone else would change the wrong buyer's plan, so it is refused outright.
    if (input.event.customerId !== scope.customerId) {
      throw new Error("a billing event was handed to another buyer's scope");
    }
    const { event } = input;
    const payments = this.deps.payments;
    // Ids from another provider mean nothing to this one, and only the provider's present
    // word is ever applied (docs/billing.md, rule 12), so such an event changes nothing.
    if (!payments || payments.name !== event.provider || !event.providerCustomerId) {
      console.warn(
        "billing: a plan event names no customer of the connected provider, so nothing changed",
      );
      return { replied: false };
    }
    const providerCustomerId = event.providerCustomerId;
    // Found in the buyer's own scope: asked as the owner, the same question would look
    // across every customer's threads. The scope renews the event's hold first, so a run
    // that was replaced stops here, before the owner's write. The text that write may record
    // is keyed from the change of plan, so a second run of the event, or the pass that asks
    // again, cannot text it twice.
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    // Started before the provider is asked: from here housekeeping is owed an ask unless this
    // one's answer is applied, so a failure anywhere after this, or an event dropped after
    // three of them, still leaves the plan to be put right.
    const lookupSeq = await startLookup(this.deps.db, {
      customerId: scope.customerId,
      provider: payments.name,
      providerCustomerId,
      due: minutesFrom(this.deps.clock.now(), RECONCILE_FIRST_MINUTES),
    });
    if (lookupSeq === undefined) {
      // The route matched the event to its buyer from the stored binding. Asked again here:
      // an event raised by other means, or one stored before a binding was replaced, must not
      // change a buyer whose binding is not the event's.
      console.warn(
        `billing: a plan event was refused: its provider customer is not the one bound to the buyer (event ${input.eventId})`,
      );
      return { replied: false };
    }
    // Asked outside any transaction: a slow provider must not hold the buyer's lock.
    const present = await this.askPresent(providerCustomerId);
    if (!present) {
      // The event's own word is never applied in the provider's place: a late "active" for
      // a replaced subscription, or a late "past_due" for one that recovered, would win. The
      // plan stays as it is, and the ask started above is still owed to housekeeping.
      console.warn(
        "billing: the provider's present state could not be read, so the buyer's plan is to be asked for again",
      );
      return { replied: false };
    }
    const { text } = await applyPlanChange(this.deps.db, this.deps.outbox, {
      customerId: scope.customerId,
      provider: payments.name,
      providerCustomerId,
      present,
      lookupSeq,
      eventId: input.eventId,
      conversationId,
      settings: this.deps.settings,
      alertsByMail: this.deps.alertsByMail,
      now: this.deps.clock.now(),
    });
    // A delivery may be a checkout's completion: a credit set aside for one is settled by its read.
    await this.settleHeld(scope.customerId);
    if (!text) {
      return { replied: false };
    }
    // If this send does not happen now, housekeeping sends the recorded text later.
    const sent = await this.deps.outbox.dispatch(scope, text.id);
    return { replied: sent.status === "sent" };
  }

  /**
   * The housekeeping pass that asks the provider for the plan of each buyer an ask is owed
   * for (docs/billing.md, rule 12): a delivery arrived, or an ask started, and no answer was
   * applied since. At most RECONCILE_BATCH a pass, the longest due first. Each ask is started
   * as an event's is, with the time moved out by RECONCILE_AGAIN_MINUTES, before the provider
   * is asked outside any transaction: an answer is applied exactly as an event's is, and only
   * while no later ask has started; a failure leaves the ask put off by that much. Nothing
   * about the plan changes without an answer.
   */
  async reconcile(): Promise<ReconcilePass> {
    const done: ReconcilePass = { asked: 0, applied: 0, postponed: 0 };
    const payments = this.deps.payments;
    if (!payments) {
      return done;
    }
    // First the free quarters whose balance credit is being checked: each is settled by reading
    // the provider, never asked for again (src/billing/pass-credit.ts). A failure is logged and
    // leaves the plans' asks below to run.
    try {
      await settlePassCredits(this.creditDeps(), { limit: RECONCILE_BATCH });
      // And the credits set aside for a checkout that is no longer the stored one or has passed its
      // end, each settled by one read of that checkout.
      await settleCheckoutCredits(this.creditDeps(), {
        limit: RECONCILE_BATCH,
        graceMinutes: CHECKOUT_CLOCK_GRACE_MINUTES,
      });
    } catch (error) {
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      console.error(
        `billing: the free quarters being checked could not be read, and the next housekeeping reads them again (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
      );
    }
    const due = await reconcileDue(this.deps.db, {
      provider: payments.name,
      now: this.deps.clock.now(),
      limit: RECONCILE_BATCH,
    });
    for (const row of eachWithProgress(due, this.deps.onProgress)) {
      const now = this.deps.clock.now();
      const lookupSeq = await claimLookup(this.deps.db, {
        customerId: row.customerId,
        provider: payments.name,
        providerCustomerId: row.providerCustomerId,
        now,
        until: minutesFrom(now, RECONCILE_AGAIN_MINUTES),
      });
      if (lookupSeq === undefined) {
        continue;
      }
      done.asked += 1;
      const present = await this.askPresent(row.providerCustomerId);
      if (!present) {
        done.postponed += 1;
        console.warn(
          `billing: a buyer's plan could not be asked for again, so it is asked again later (customer ${row.customerId})`,
        );
        continue;
      }
      try {
        const scope = customerScope(this.deps.db, row.customerId);
        const conversationId = await scope.run((tx) =>
          ensureCustomerConversation(tx, row.customerId),
        );
        const result = await applyPlanChange(this.deps.db, this.deps.outbox, {
          customerId: row.customerId,
          provider: payments.name,
          providerCustomerId: row.providerCustomerId,
          present,
          lookupSeq,
          conversationId,
          settings: this.deps.settings,
          alertsByMail: this.deps.alertsByMail,
          now: this.deps.clock.now(),
        });
        if (result.applied) {
          done.applied += 1;
          console.info(
            `billing: a buyer's plan was asked for again and the provider's answer applied (customer ${row.customerId})`,
          );
        }
        if (result.text) {
          // If this send does not happen now, the outbox's sweep sends the recorded text.
          await this.deps.outbox.dispatch(scope, result.text.id);
        }
      } catch {
        // Starting the ask has put it off already, so the next pass after that tries again.
        done.postponed += 1;
        console.warn(
          `billing: a buyer's plan could not be asked for again, so it is asked again later (customer ${row.customerId})`,
        );
      }
    }
    return done;
  }

  /**
   * The provider customer the buyer is bound to, made at the provider and stored first when
   * there is none (docs/billing.md, rule 8). Called before any checkout is made, so every
   * payment lands on a provider customer that a stored row already names: a delivery is
   * then matched to its buyer from that row alone. Throws when the provider fails, and when
   * payments are off.
   */
  async providerCustomerFor(customerId: string): Promise<string> {
    const payments = this.needPayments();
    const stored = await providerCustomerOf(this.deps.db, customerId);
    if (stored && stored.provider === payments.name) {
      return stored.providerCustomerId;
    }
    // Asked outside any transaction: a slow provider must not hold the buyer's lock.
    const made = await payments.ensureCustomer({ customerRef: customerId });
    return bindProviderCustomer(this.deps.db, {
      customerId,
      provider: payments.name,
      providerCustomerId: made.providerCustomerId,
      now: this.deps.clock.now(),
    });
  }

  /**
   * Which buyer a verified delivery is about, asked by the webhook route before it raises the
   * event. A buyer found is owed an ask from this moment (docs/billing.md, rule 12), so even a
   * delivery whose event is later dropped is put right by housekeeping.
   */
  buyerFor(change: ProviderChange): Promise<BillingBuyer> {
    return buyerForChange(
      this.deps.db,
      change,
      minutesFrom(this.deps.clock.now(), RECONCILE_FIRST_MINUTES),
    );
  }

  /** The name of the payment provider whose ids the webhook's events carry, when payments are on. */
  get providerName(): string | undefined {
    return this.deps.payments?.name;
  }

  async hasProviderCustomer(customerId: string): Promise<boolean> {
    const payments = this.deps.payments;
    if (!payments) {
      return false;
    }
    // Ids from another provider mean nothing to this one: no page can be made from them.
    const account = await providerCustomerOf(this.deps.db, customerId);
    return account?.provider === payments.name;
  }

  /**
   * Which buyer a provider customer is bound to, for the webhook's delivery about a card set-up,
   * or undefined when nobody is or payments are off. Marks no ask owed (`buyerOfProviderCustomer`).
   */
  async buyerOfProviderCustomer(providerCustomerId: string): Promise<string | undefined> {
    const payments = this.deps.payments;
    if (!payments) {
      return undefined;
    }
    return buyerOfProviderCustomer(this.deps.db, { provider: payments.name, providerCustomerId });
  }

  // Managing a plan on the account page (docs/billing.md, "Managing a plan on the account page";
  // src/billing/plan-management.ts). Every method but `planBilling` asks the provider for the
  // buyer's present state, and applies it, through `askAndApply`, unless it ends before (payments
  // off, no binding, a claim or a stored set-up that refuses it). A request that changes
  // something is sent once and never again, and only on an answer that was applied; its outcome,
  // when unknown, is found out by reading the provider.

  async planBilling(customerId: string): Promise<PlanBilling> {
    const payments = this.deps.payments;
    if (!payments) {
      return {
        connected: false,
        hasProviderCustomer: false,
        status: "none",
        endsAtPeriodEnd: false,
        periodEndsAt: undefined,
        term: null,
        cardForm: false,
        checking: false,
      };
    }
    const stored = await storedPlanBilling(this.deps.db, { customerId, provider: payments.name });
    const held = await systemRun(this.deps.db, (tx) => heldCredit(tx, customerId));
    return {
      connected: true,
      ...stored,
      cardForm: this.deps.publishableKey !== undefined,
      creditHeld: held !== undefined,
    };
  }

  async refresh(customerId: string): Promise<boolean> {
    // The checkout's return: a credit set aside for it is settled by one read first, so the page
    // shows it used or open again. A read that fails leaves it to housekeeping.
    await this.settleHeld(customerId);
    const asked = await this.askAndApply(customerId);
    return asked.kind === "answered" && asked.applied;
  }

  /** Settles a credit set aside for a plan checkout, logging in fixed words when it fails. */
  private async settleHeld(customerId: string): Promise<void> {
    try {
      await settleHeldCredit(this.creditDeps(), customerId);
    } catch {
      console.warn(
        `billing: a Buying Pass credit set aside for a checkout could not be settled, and housekeeping reads it again (customer ${customerId})`,
      );
    }
  }

  cancelAtPeriodEnd(customerId: string): Promise<PlanChangeOutcome> {
    return this.changePlan(customerId, "end");
  }

  resume(customerId: string): Promise<PlanChangeOutcome> {
    return this.changePlan(customerId, "keep");
  }

  cancelNow(customerId: string): Promise<PlanChangeOutcome> {
    return this.changePlan(customerId, "now");
  }

  async planCheckout(customerId: string, plan: OwnerPlan, term: PlanTerm): Promise<PlanCheckout> {
    // Read again from the words, so a value from a form that is not one of ours makes nothing.
    if (!this.deps.payments || !readOwnerPlan(plan) || !readPlanTerm(term)) {
      return { kind: "off" };
    }
    const made = await this.planCheckoutFor(customerId, plan, term);
    // In the clear, to the buyer's own page behind their session, and never logged.
    return made;
  }

  /**
   * The first charge's time for a buyer with a live granted plan (the Buying Pass's free quarter):
   * when the grants run out, when that is more than CHECKOUT_TRIAL_MIN_HOURS off by our clock;
   * otherwise none, and the first charge is at once.
   */
  private async trialEndFor(customerId: string): Promise<Date | undefined> {
    const until = await customerScope(this.deps.db, customerId).run((tx) =>
      grantsRunUntil(tx, customerId),
    );
    if (!until) {
      return undefined;
    }
    const soonest = this.deps.clock.now().getTime() + CHECKOUT_TRIAL_MIN_HOURS * 3_600_000;
    return until.getTime() > soonest ? until : undefined;
  }

  /**
   * Redeems the buyer's Buying Pass free quarter (src/billing/pass-credit.ts), for the account
   * page's press and the redeem_free_quarter tool. The customer id is always the caller's own
   * scope's or session's, never a model's or a form's.
   */
  redeemCredit(customerId: string, eventId?: string): Promise<CreditRedeemed> {
    return redeemPassCredit(this.creditDeps(), customerId, eventId);
  }

  private creditDeps(): CreditDeps {
    return {
      db: this.deps.db,
      payments: this.deps.payments,
      cents: this.deps.settings.OWNER_SMALL_QUARTER_DOLLARS * 100,
    };
  }

  /**
   * The one way to a checkout for a plan, from the account page (docs/billing.md, "Managing a plan
   * on the account page"), so a buyer never holds two payable ones. The buyer is bound first
   * (rule 8). The provider is asked for the plan, and a buyer who holds a subscription for a plan
   * (one that gives it, Stripe retrying a failed payment included, or one Stripe stopped retrying)
   * is sold none. Then the checkout last made for the buyer is read from the store: until its
   * stored time has passed by more than CHECKOUT_CLOCK_GRACE_MINUTES the provider is asked what it
   * is now, and an open one for the same price is answered again, an open one for another price
   * is expired first, a completed one makes none, and an expired one is replaced; a read or an
   * expiry that fails makes none, since a second checkout is never made blind. A new one is asked
   * for with a key made from the buyer, the provider customer, the price, the trial's end, the
   * checkout it replaces and the UTC day, so two presses at once for the same price are given the
   * same one, and it is stored only while the one it replaces is still the stored one. A press
   * that loses that compare-and-set hands out nothing: the address it holds was never stored.
   */
  private async planCheckoutFor(
    customerId: string,
    plan: OwnerPlan,
    term: PlanTerm,
  ): Promise<CheckoutMade> {
    const payments = this.needPayments();
    const priceId = payments.planPriceId(plan, term);
    if (!priceId) {
      return { kind: "off" };
    }
    const failed = (why: string): CheckoutMade => {
      console.warn(`billing: no checkout for a plan was made: ${why} (customer ${customerId})`);
      return { kind: "failed" };
    };
    let providerCustomerId: string;
    try {
      providerCustomerId = await this.providerCustomerFor(customerId);
    } catch {
      return failed("the buyer could not be bound to a provider customer");
    }
    const target = { customerId, provider: payments.name, providerCustomerId };
    const asked = await this.askAndApply(customerId);
    // Only an answer that was applied decides anything: one passed by a later ask may be older
    // than the provider's state now.
    if (
      asked.kind !== "answered" ||
      !asked.applied ||
      asked.providerCustomerId !== providerCustomerId
    ) {
      return failed("the provider's present state was not read and applied");
    }
    if (holdsSubscription(asked.present)) {
      // Applied already: the page the buyer is sent back to shows it.
      return { kind: "has_subscription" };
    }
    let stored: Awaited<ReturnType<typeof storedPlanCheckout>>;
    let trialEnd: Date | undefined;
    let held: Awaited<ReturnType<typeof heldCredit>>;
    let wanted: Awaited<ReturnType<typeof creditForCheckout>>;
    try {
      stored = await storedPlanCheckout(this.deps.db, target);
      // Only the plan the grant covers waits for the grant's end: a checkout for the larger plan
      // during a grant is charged at once, so its higher tier is never had unpaid.
      trialEnd = plan === "owner_small" ? await this.trialEndFor(customerId) : undefined;
      // The Buying Pass credit set aside for a checkout, and the one this checkout would carry: none
      // beside a trial, since Stripe's pages differ on whether a `once` coupon is used by the
      // trial's $0 invoice (output/research/credit-toward-family.md).
      held = await systemRun(this.deps.db, (tx) => heldCredit(tx, customerId));
      wanted = trialEnd
        ? undefined
        : await systemRun(this.deps.db, (tx) => creditForCheckout(tx, customerId));
    } catch {
      return failed("the stored checkout or grant could not be read");
    }
    if (!stored) {
      return failed("the buyer's binding changed");
    }
    const creditDeps = this.creditDeps();
    // A credit set aside for a checkout that is no longer the stored one is settled first, by one
    // read: a new checkout never sets it aside while that one may still be paid with it.
    // An open one is expired first, as the stored one would be: only Stripe's answer frees it.
    if (held && held.sessionId !== stored.id) {
      const ids = { providerCustomerId, sessionId: held.sessionId };
      let settled: Awaited<ReturnType<typeof settleCheckoutRead>>;
      try {
        let state = await payments.readCheckout(ids);
        if (state.status === "open") {
          await payments.expirePlanCheckout(ids);
          state = { status: "expired", creditId: state.creditId };
        }
        settled = await settleCheckoutRead(this.deps.db, {
          customerId,
          sessionId: held.sessionId,
          state,
          cents: creditDeps.cents,
        });
      } catch {
        return failed(
          "a Buying Pass credit set aside for an earlier checkout could not be settled",
        );
      }
      if (settled === "used") {
        await this.askAndApply(customerId);
        return { kind: "has_subscription" };
      }
    }
    const now = this.deps.clock.now();
    // Asked about until its stored end has passed by more than the grace on our clock: Stripe's
    // clock decides when it expires, and an open one is never replaced unexpired. One that holds a
    // credit is always read, so the credit is settled before another checkout is made.
    const askAbout =
      stored.id !== null &&
      (stored.expiresAt === null ||
        stored.expiresAt.getTime() + CHECKOUT_CLOCK_GRACE_MINUTES * 60_000 > now.getTime() ||
        held?.sessionId === stored.id);
    if (stored.id && askAbout) {
      const sessionId = stored.id;
      let state: CheckoutPresent;
      try {
        state = await payments.readCheckout({ providerCustomerId, sessionId });
      } catch {
        return failed("the last checkout could not be read");
      }
      // The read settles the credit it holds: used when complete with its coupon, freed when
      // expired or complete without it.
      const settle = (read: CheckoutPresent) =>
        settleCheckoutRead(this.deps.db, {
          customerId,
          sessionId,
          state: read,
          cents: creditDeps.cents,
        });
      if (state.status === "complete") {
        await settle(state).catch(() => undefined);
        // A subscription was made from it: asked for, so the plan and the page show it.
        await this.askAndApply(customerId);
        return { kind: "has_subscription" };
      }
      if (state.status === "open") {
        // Reused only for the same price, the same first charge's time and the same credit, as the
        // session read back says them (finding H4 of the review of 2026-12-07: a session made
        // before a free quarter was redeemed, with no trial, was handed back under the quarter's
        // date). A session whose metadata names no credit is never reused.
        if (
          stored.priceId === priceId &&
          sameTrial(state.trialEnd, trialEnd) &&
          state.creditId !== undefined &&
          state.creditId === (wanted?.id ?? null)
        ) {
          return pageOf(
            state.url,
            state.trialEnd ?? null,
            state.creditId ? creditDeps.cents : undefined,
          );
        }
        // Open for another plan, term, first charge or credit: expired first, so the buyer never
        // holds two payable checkouts. Stripe refuses one that is no longer open, and then nothing
        // is made.
        try {
          await payments.expirePlanCheckout({ providerCustomerId, sessionId });
        } catch {
          return failed(
            "the last checkout, for another price, first charge or credit, could not be expired",
          );
        }
        state = { status: "expired", creditId: state.creditId };
      }
      try {
        await settle(state);
      } catch {
        return failed("the Buying Pass credit of the last checkout could not be freed");
      }
    }
    // The credit's one-time coupon, made once for the credit (or found): one that can no longer be
    // applied is left off, and the checkout is made without it.
    let credit: { couponId: string; creditId: string; endsWithin: Date | undefined } | undefined;
    if (wanted && this.deps.payments) {
      try {
        const coupon = await payments.ensureCreditCoupon({
          creditId: wanted.id,
          amountCents: creditDeps.cents,
          redeemBy: wanted.lapsesAt,
        });
        credit = coupon.valid
          ? { couponId: coupon.couponId, creditId: wanted.id, endsWithin: wanted.endsWithin }
          : undefined;
      } catch {
        return failed("the Buying Pass credit's coupon could not be made or found");
      }
    }
    let made: MadeCheckout;
    try {
      made = await payments.createCheckout({
        customerRef: customerId,
        // The UTC day: a create whose answer was lost is not answered again by Stripe from its
        // saved answer once that checkout may have expired. The price, the trial's end and the
        // coupon: Stripe refuses one key sent with different parameters.
        idempotencyKey: idempotencyKey(
          "plan-checkout",
          customerId,
          providerCustomerId,
          priceId,
          trialEnd ? String(Math.floor(trialEnd.getTime() / 1000)) : "no-trial",
          credit ? credit.couponId : "no-credit",
          stored.id ?? "first",
          now.toISOString().slice(0, 10),
        ),
        providerCustomerId,
        plan,
        term,
        trialEnd,
        returnTo: ACCOUNT_CHECKOUT_RETURN,
        ...(credit
          ? {
              credit: { couponId: credit.couponId, creditId: credit.creditId },
              expiresAt: credit.endsWithin,
            }
          : {}),
      });
    } catch {
      return failed("the provider failed");
    }
    let kept: boolean;
    try {
      kept = await storePlanCheckout(this.deps.db, {
        ...target,
        replaced: stored.id,
        id: made.sessionId,
        expiresAt: made.expiresAt,
        priceId: made.priceId,
        creditId: made.creditId ?? undefined,
      });
    } catch {
      return failed("the new checkout could not be stored");
    }
    if (!kept) {
      // Another press stored a newer checkout meanwhile: that one is the buyer's, not this.
      return failed("another checkout was stored meanwhile");
    }
    return pageOf(made.url, made.trialEnd, made.creditId ? creditDeps.cents : undefined);
  }

  async cardSetup(customerId: string): Promise<CardSetup> {
    const payments = this.deps.payments;
    const publishableKey = this.deps.publishableKey;
    if (!payments || publishableKey === undefined) {
      return { kind: "off" };
    }
    const asked = await this.askAndApply(customerId);
    if (asked.kind === "off") {
      return { kind: "no_subscription" };
    }
    if (asked.kind === "failed" || !asked.applied) {
      return { kind: "failed" };
    }
    const { present } = asked;
    if (!present.providerSubscriptionId || !statusMeaning(present.status).cardChange) {
      return { kind: "no_subscription" };
    }
    const target = {
      customerId,
      provider: payments.name,
      providerCustomerId: asked.providerCustomerId,
    };
    // A reload must never throw away a card Stripe took: the set-up last made, while not applied,
    // is read before a new one replaces it.
    const earlier = await this.earlierCardSetup(payments, target);
    if (earlier !== "replace") {
      return earlier;
    }
    let made: { setupId: string; clientSecret: string };
    try {
      made = await payments.createCardSetup({
        providerCustomerId: asked.providerCustomerId,
        customerRef: customerId,
      });
    } catch {
      console.warn(
        `billing: no card set-up was made for the account page: the provider failed (customer ${customerId})`,
      );
      return { kind: "failed" };
    }
    // Stored before the page shows it: only the set-up last made for the buyer can be applied,
    // and an earlier one never is again.
    const stored = await storeCardSetup(this.deps.db, {
      customerId,
      provider: payments.name,
      providerCustomerId: asked.providerCustomerId,
      setupId: made.setupId,
    }).catch(() => false);
    if (!stored) {
      console.warn(
        `billing: a card set-up was not offered: it could not be stored for the buyer (customer ${customerId})`,
      );
      return { kind: "failed" };
    }
    return { kind: "ready", ...made, publishableKey };
  }

  /**
   * What becomes of the set-up the card page last made for the buyer, before a new one replaces
   * it. Applied already, or none: "replace". Otherwise it is read at the provider: one that
   * succeeded is applied now through `applyCard`'s own path ("saved" when that changed the card,
   * "pending" when it could not be confirmed, and "replace" for any other end, a refused card
   * among them); one still being confirmed is "pending", and no new set-up is made beside it; any
   * other state, one that is not ours for this buyer, or a read the provider refuses, "replace";
   * a read that cannot be made, "failed".
   */
  private async earlierCardSetup(
    payments: PaymentsAdapter,
    target: { customerId: string; provider: string; providerCustomerId: string },
  ): Promise<CardSetup | "replace"> {
    const { customerId } = target;
    let record: Awaited<ReturnType<typeof storedCardSetup>>;
    try {
      record = await storedCardSetup(this.deps.db, target);
    } catch {
      return { kind: "failed" };
    }
    if (!record?.setupId || record.appliedAt || !CARD_SETUP_ID.test(record.setupId)) {
      return "replace";
    }
    let setup: CardSetupState;
    try {
      setup = await payments.readCardSetup({ setupId: record.setupId });
    } catch (error: unknown) {
      if (refusedByProvider(error)) {
        return "replace";
      }
      console.warn(
        `billing: no card set-up was offered: the last one could not be read (customer ${customerId})`,
      );
      return { kind: "failed" };
    }
    if (
      setup.providerCustomerId !== target.providerCustomerId ||
      !setup.ours ||
      setup.customerRef !== customerId
    ) {
      return "replace";
    }
    if (SETUP_STILL_CONFIRMING.has(setup.status)) {
      return { kind: "pending" };
    }
    if (setup.status !== "succeeded") {
      return "replace";
    }
    const applied = await this.applyCard(customerId, record.setupId);
    if (applied === "changed") {
      return { kind: "saved" };
    }
    return applied === "not_confirmed" ? { kind: "pending" } : "replace";
  }

  async applyCard(customerId: string, setupId: string): Promise<CardApplied> {
    const payments = this.deps.payments;
    if (!payments) {
      return "off";
    }
    const binding = await providerCustomerOf(this.deps.db, customerId);
    if (!binding || binding.provider !== payments.name) {
      return "refused";
    }
    // From a form, so held to the set-up's shape before anything is asked.
    if (!CARD_SETUP_ID.test(setupId)) {
      return "refused";
    }
    const target = {
      customerId,
      provider: payments.name,
      providerCustomerId: binding.providerCustomerId,
    };
    // Only the set-up the card page last made for this buyer, under this binding: an earlier
    // one, replayed by a form or a late delivery, never restores an older card.
    const record = await storedCardSetup(this.deps.db, target);
    if (!record || record.setupId !== setupId) {
      console.warn(
        `billing: a card set-up was refused: it is not the one last made for this buyer (customer ${customerId})`,
      );
      return "refused";
    }
    if (record.appliedAt) {
      return "changed";
    }
    let setup: CardSetupState;
    try {
      setup = await payments.readCardSetup({ setupId });
    } catch (error: unknown) {
      if (refusedByProvider(error)) {
        return "refused";
      }
      console.warn(
        `billing: a card set-up could not be read, so its card is not applied now (customer ${customerId})`,
      );
      return "not_confirmed";
    }
    // Another buyer's set-up, or one made by something else on the account, is never applied.
    if (
      setup.providerCustomerId !== binding.providerCustomerId ||
      !setup.ours ||
      setup.customerRef !== customerId
    ) {
      console.warn(
        `billing: a card set-up was refused: it is not one of ours for this buyer (customer ${customerId})`,
      );
      return "refused";
    }
    if (SETUP_STILL_CONFIRMING.has(setup.status)) {
      return "not_confirmed";
    }
    if (setup.status !== "succeeded" || !setup.paymentMethodId) {
      return "not_finished";
    }
    const paymentMethodId = setup.paymentMethodId;
    // Under the buyer's change claim, from before the subscription's card is read until the
    // set-up is marked applied or given up: two set-ups' applications, or the form and the
    // delivery of one, never cross, so an older card never overwrites a newer one and one card is
    // written once.
    const now = this.deps.clock.now();
    const until = new Date(now.getTime() + CHANGE_CLAIM_SECONDS * 1000);
    if (!(await claimPlanChange(this.deps.db, { ...target, now, until }))) {
      console.warn(
        `billing: a card was not applied now: another change of this buyer's is still being sent (customer ${customerId})`,
      );
      return "not_confirmed";
    }
    const state: Unresolved = { unresolved: false };
    try {
      return await this.giveCard(payments, target, setupId, paymentMethodId, state);
    } finally {
      await this.endClaim(customerId, until, state);
    }
  }

  /** The part of `applyCard` done under the buyer's change claim. */
  private async giveCard(
    payments: PaymentsAdapter,
    target: { customerId: string; provider: string; providerCustomerId: string },
    setupId: string,
    paymentMethodId: string,
    state: Unresolved,
  ): Promise<CardApplied> {
    const { customerId } = target;
    // Read again inside the claim: a newer set-up stored meanwhile, or this one applied by the
    // other way in, is found here.
    const record = await storedCardSetup(this.deps.db, target);
    if (!record || record.setupId !== setupId) {
      console.warn(
        `billing: a card set-up was refused: it is not the one last made for this buyer (customer ${customerId})`,
      );
      return "refused";
    }
    if (record.appliedAt) {
      return "changed";
    }
    const asked = await this.askAndApply(customerId);
    if (asked.kind === "failed") {
      return "not_confirmed";
    }
    if (asked.kind === "off" || asked.providerCustomerId !== target.providerCustomerId) {
      return "refused";
    }
    if (!asked.applied) {
      // A later ask has started: this answer may be older than the provider's state now.
      return "not_confirmed";
    }
    const { present } = asked;
    const subscriptionId = present.providerSubscriptionId;
    if (!subscriptionId || !statusMeaning(present.status).cardChange) {
      return "refused";
    }
    const subscription = {
      providerCustomerId: target.providerCustomerId,
      providerSubscriptionId: subscriptionId,
    };
    // "changed" only once the mark is written for this set-up, or found written for it.
    const applied = async (): Promise<CardApplied> => {
      const marked = await markCardApplied(this.deps.db, {
        ...target,
        setupId,
        at: this.deps.clock.now(),
      }).catch(() => false);
      if (!marked) {
        const found = await storedCardSetup(this.deps.db, target).catch(() => undefined);
        if (found === undefined) {
          console.warn(
            `billing: a subscription was given its new card and the set-up could not be marked applied, so it is to be applied again (customer ${customerId})`,
          );
          return "not_confirmed";
        }
        if (found.setupId !== setupId) {
          // A newer set-up replaced it meanwhile: that one is applied in its turn.
          console.warn(
            `billing: a card set-up was given to the subscription and then replaced by a newer one (customer ${customerId})`,
          );
          return "refused";
        }
        if (!found.appliedAt) {
          return "not_confirmed";
        }
      }
      console.info(`billing: a subscription was given its new card (customer ${customerId})`);
      return "changed";
    };
    // Read first: a second call for the same set-up (the page's form and the provider's delivery,
    // or a delivery sent again) finds the card set and writes nothing.
    const before = await this.readSubscription(subscription);
    if (before.kind === "refused") {
      return "refused";
    }
    if (before.kind === "unknown") {
      return "not_confirmed";
    }
    if (before.paymentMethodId === paymentMethodId) {
      return applied();
    }
    state.unresolved = true;
    try {
      await payments.setSubscriptionCard({ ...subscription, paymentMethodId });
    } catch (error: unknown) {
      if (refusedByProvider(error)) {
        state.unresolved = false;
        console.warn(
          `billing: the provider refused to give a subscription its new card (customer ${customerId})`,
        );
        return "refused";
      }
      // The request may have taken. Found out by reading the card, never by sending it again.
      const after = await this.readSubscription(subscription);
      if (after.kind === "read" && after.paymentMethodId === paymentMethodId) {
        state.unresolved = false;
        return applied();
      }
      console.warn(
        `billing: whether a subscription took its new card is not known, so the provider's delivery is left to apply it (customer ${customerId})`,
      );
      return "not_confirmed";
    }
    state.unresolved = false;
    return applied();
  }

  /**
   * One subscription of the buyer's as the provider says it is now: its card and its state, or
   * why it could not be read.
   */
  private async readSubscription(input: {
    providerCustomerId: string;
    providerSubscriptionId: string;
  }): Promise<
    | { kind: "read"; paymentMethodId: string | null; status: string | null }
    | { kind: "refused" }
    | { kind: "unknown" }
  > {
    const payments = this.needPayments();
    try {
      const read = await payments.readSubscription(input);
      return { kind: "read", paymentMethodId: read.paymentMethodId, status: read.status };
    } catch (error: unknown) {
      return refusedByProvider(error) ? { kind: "refused" } : { kind: "unknown" };
    }
  }

  /**
   * Ends a change claim this operation took: released when its request was resolved, or never
   * sent, and left to run out at `until` when a request was sent whose outcome is still unknown,
   * so that no other change crosses one that may still land. The release clears only the value
   * this operation set (`releasePlanChange`).
   */
  private async endClaim(customerId: string, until: Date, state: Unresolved): Promise<void> {
    if (state.unresolved) {
      console.warn(
        `billing: a change whose outcome is not known keeps its claim until it runs out (customer ${customerId})`,
      );
      return;
    }
    await releasePlanChange(this.deps.db, { customerId, until }).catch(() => {
      // The claim runs out by itself at `until`.
      console.warn(
        `billing: a claim on a change to a plan was left to run out (customer ${customerId})`,
      );
    });
  }

  /**
   * Cancel at the period's end ("end"), undo that ("keep"), or cancel at once a subscription whose
   * payment failed ("now"), in the order docs/billing.md sets. A claim is taken first
   * (`claimPlanChange`), so a second press while one is being sent sends nothing. Then the
   * provider is asked, and only an answer that was applied is acted on, for the subscription it
   * names, never a stored id or one from a form, and only when it is the kind the form was shown
   * for: "end" and "keep" a paid one (active or trialing), "now" one whose payment failed
   * (past_due or unpaid).
   * Anything else is "nothing_to_change", so the buyer is sent back to the page with the state now
   * and its own button. An ask is marked owed before the request is sent, so a worker that stops
   * after sending leaves housekeeping an ask. The request is sent once. A flag is confirmed by the
   * provider's plan asked again (applied, the same subscription, showing the change); a cancel at
   * once by reading that subscription itself. The claim is released on every resolved outcome and
   * kept until it runs out when the outcome stays unknown (`endClaim`).
   */
  private async changePlan(customerId: string, change: PlanChange): Promise<PlanChangeOutcome> {
    const payments = this.deps.payments;
    if (!payments) {
      return "off";
    }
    const binding = await providerCustomerOf(this.deps.db, customerId);
    if (!binding || binding.provider !== payments.name) {
      return "off";
    }
    const target = {
      customerId,
      provider: payments.name,
      providerCustomerId: binding.providerCustomerId,
    };
    const now = this.deps.clock.now();
    const until = new Date(now.getTime() + CHANGE_CLAIM_SECONDS * 1000);
    if (!(await claimPlanChange(this.deps.db, { ...target, now, until }))) {
      console.warn(
        `billing: a change to a plan was not sent: another is still being sent (customer ${customerId})`,
      );
      return "not_reached";
    }
    const state: Unresolved = { unresolved: false };
    try {
      return await this.sendChange(payments, target, change, state);
    } finally {
      await this.endClaim(customerId, until, state);
    }
  }

  /** The part of `changePlan` done under its claim. */
  private async sendChange(
    payments: PaymentsAdapter,
    target: { customerId: string; provider: string; providerCustomerId: string },
    change: PlanChange,
    state: Unresolved,
  ): Promise<PlanChangeOutcome> {
    const { customerId } = target;
    const before = await this.askAndApply(customerId);
    if (before.kind === "off") {
      return "off";
    }
    if (
      before.kind === "failed" ||
      !before.applied ||
      before.providerCustomerId !== target.providerCustomerId
    ) {
      // Not asked, or passed by a later ask: nothing is sent on an answer that may be stale.
      return "not_reached";
    }
    const { present } = before;
    const subscriptionId = present.providerSubscriptionId;
    if (!subscriptionId) {
      return "nothing_to_change";
    }
    const end = change === "end";
    const meaning = statusMeaning(present.status);
    if (change === "now") {
      // Only a subscription whose payment failed and that the provider may still collect: a form
      // shown for one, sent after its payment went through, cancels nothing.
      if (!meaning.cancelAtOnce) {
        return "nothing_to_change";
      }
    } else if (!meaning.periodEndChange || present.endsAtPeriodEnd === end) {
      // Only a paid subscription, and only when the flag is not already as asked: a renewing
      // plan's form, sent after its payment failed, deletes nothing.
      return "nothing_to_change";
    }
    const subscription = {
      providerCustomerId: target.providerCustomerId,
      providerSubscriptionId: subscriptionId,
    };
    const what =
      change === "now"
        ? "cancel the plan at once"
        : end
          ? "end the plan at the period's end"
          : "keep the plan";
    try {
      await markAskOwed(this.deps.db, {
        ...target,
        due: minutesFrom(this.deps.clock.now(), RECONCILE_FIRST_MINUTES),
      });
    } catch {
      console.warn(
        `billing: a change to a plan was not sent: an ask could not be marked owed first (customer ${customerId})`,
      );
      return "not_reached";
    }
    state.unresolved = true;
    let unknown = false;
    try {
      if (change === "now") {
        await payments.cancelNow(subscription);
      } else {
        await payments.setEndAtPeriodEnd({ ...subscription, end });
      }
    } catch (error: unknown) {
      if (refusedByProvider(error)) {
        state.unresolved = false;
        console.warn(`billing: the provider refused to ${what} (customer ${customerId})`);
        // Asked again so the page shows the provider's state now; its answer decides nothing here.
        await this.askAndApply(customerId);
        return "refused";
      }
      // No answer, a server error, or a 408, 409 or 429: the request may have taken. Found out
      // by reading below.
      unknown = true;
    }
    if (!unknown) {
      // The provider answered the request: its outcome is known, whatever the read below says.
      state.unresolved = false;
    }
    if (change === "now") {
      // Confirmed by reading that subscription, never by which one the plan's lookup names now.
      const read = await this.readSubscription(subscription);
      if (read.kind === "read" && read.status === "canceled") {
        state.unresolved = false;
        // Asked so the page shows it; this answer decides nothing.
        await this.askAndApply(customerId);
        console.info(`billing: the provider took the request to ${what} (customer ${customerId})`);
        return "done";
      }
    } else {
      const after = await this.askAndApply(customerId);
      const read = after.kind === "answered" && after.applied ? after.present : undefined;
      if (
        read !== undefined &&
        read.providerSubscriptionId === subscriptionId &&
        read.plan !== "free" &&
        read.endsAtPeriodEnd === end
      ) {
        state.unresolved = false;
        console.info(`billing: the provider took the request to ${what} (customer ${customerId})`);
        return "done";
      }
      if (unknown) {
        // It may still land after the read above cleared the obligation: housekeeping asks again.
        await markAskOwed(this.deps.db, {
          ...target,
          due: minutesFrom(this.deps.clock.now(), RECONCILE_FIRST_MINUTES),
        }).catch(() => undefined);
      }
    }
    console.warn(
      `billing: whether the provider took the request to ${what} is not known yet (customer ${customerId})`,
    );
    return "not_confirmed";
  }

  /**
   * One ask of the provider for the buyer's plan, in the order rule 12 sets: the binding of the
   * connected provider, the buyer's thread found in their own scope, the ask started
   * (`startLookup`, which leaves it owed to housekeeping until an answer is applied), the
   * provider asked outside any transaction, the answer applied under the latest-ask rule
   * (`applyPlanChange`), and the text about a real change of plan sent. An answer that a later
   * ask has passed is not applied, and is still the provider's fresh word, so it is returned.
   */
  private async askAndApply(customerId: string): Promise<Asked> {
    const payments = this.deps.payments;
    if (!payments) {
      return { kind: "off" };
    }
    const binding = await providerCustomerOf(this.deps.db, customerId);
    // Ids from another provider mean nothing to this one.
    if (!binding || binding.provider !== payments.name) {
      return { kind: "off" };
    }
    const { providerCustomerId } = binding;
    try {
      const scope = customerScope(this.deps.db, customerId);
      const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
      const lookupSeq = await startLookup(this.deps.db, {
        customerId,
        provider: payments.name,
        providerCustomerId,
        due: minutesFrom(this.deps.clock.now(), RECONCILE_FIRST_MINUTES),
      });
      if (lookupSeq === undefined) {
        // The binding changed since it was read: nothing is asked about a customer not bound.
        return { kind: "off" };
      }
      const present = await this.askPresent(providerCustomerId);
      if (!present) {
        console.warn(
          `billing: the provider's present state could not be read for the account page, so the buyer's plan is to be asked for again (customer ${customerId})`,
        );
        return { kind: "failed" };
      }
      const result = await applyPlanChange(this.deps.db, this.deps.outbox, {
        customerId,
        provider: payments.name,
        providerCustomerId,
        present,
        lookupSeq,
        conversationId,
        settings: this.deps.settings,
        alertsByMail: this.deps.alertsByMail,
        now: this.deps.clock.now(),
      });
      if (result.text) {
        try {
          await this.deps.outbox.dispatch(scope, result.text.id);
        } catch {
          // Recorded with the change; the outbox's sweep sends it.
        }
      }
      return { kind: "answered", present, applied: result.applied, providerCustomerId };
    } catch {
      console.warn(
        `billing: the buyer's plan could not be asked for from the account page, so it is asked for again later (customer ${customerId})`,
      );
      return { kind: "failed" };
    }
  }

  /**
   * What the provider says of its customer now (docs/billing.md, rule 12), or undefined when
   * it cannot be asked or does not answer. The error's words are not kept: they can quote an
   * address or a key.
   */
  private async askPresent(providerCustomerId: string): Promise<PresentState | undefined> {
    const payments = this.deps.payments;
    if (!payments) {
      return undefined;
    }
    try {
      return await payments.presentState({ providerCustomerId });
    } catch {
      return undefined;
    }
  }

  private needPayments(): PaymentsAdapter {
    if (!this.deps.payments) {
      throw new PaymentsError("payments are not connected");
    }
    return this.deps.payments;
  }
}
