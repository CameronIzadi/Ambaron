// What billing does (docs/billing.md): a billing.changed event changes the buyer's plan and
// tells them in fixed words, with no model run (rule 7), and plan links are made by code and
// sealed at once (rule 5), so that the address is only ever opened by the outbox at send time.
// The account page's checkout is the one address handed back in the clear: it goes to the
// buyer's own page behind their session, never into a text, and is never logged.

import { randomUUID } from "node:crypto";
import type { Outbox } from "../actions/outbox.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db } from "../db/client.js";
import { ensureCustomerConversation } from "../db/queries.js";
import { customerScope } from "../db/scope.js";
import type { Vault } from "../secrets/vault.js";
import type { PlanSettings } from "./entitlements.js";
import {
  CARD_SETUP_ID,
  type CardSetupState,
  type PaymentsAdapter,
  PaymentsError,
  type PresentState,
} from "./payments.js";
import type {
  CardApplied,
  CardSetup,
  PlanBilling,
  PlanChangeOutcome,
  PlanManagement,
  PlusCheckout,
} from "./plan-management.js";
import {
  applyPlanChange,
  bindProviderCustomer,
  buyerForChange,
  buyerOfProviderCustomer,
  claimLookup,
  providerCustomerOf,
  reconcileDue,
  startLookup,
  storedPlanBilling,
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
 * The provider's words for the states of a subscription whose card can be changed: giving Plus
 * (`active`, `trialing`), or not, for now, because its last payment failed (`past_due`), which
 * a new card is how to put right.
 */
export const CARD_STATES: ReadonlySet<string> = new Set(["active", "trialing", "past_due"]);

/** Where Stripe sends a buyer who paid for Plus from the account page, and one who turned back. */
export const ACCOUNT_CHECKOUT_RETURN = {
  successPath: "/account/plus/done",
  cancelPath: "/account",
} as const;

/** A refusal the provider answered with: nothing was done, and sending it again would change nothing. */
function refusedByProvider(error: unknown): boolean {
  const status = error instanceof PaymentsError ? error.details.status : undefined;
  return status !== undefined && status >= 400 && status <= 499;
}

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
   * The provider's publishable key, which its own card fields on the card page need
   * (STRIPE_PUBLISHABLE_KEY). Left out, the card page is not offered.
   */
  publishableKey?: string | undefined;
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
      now: this.deps.clock.now(),
    });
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
    const due = await reconcileDue(this.deps.db, {
      provider: payments.name,
      now: this.deps.clock.now(),
      limit: RECONCILE_BATCH,
    });
    for (const row of due) {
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

  async sealedCheckout(customerId: string, key: string): Promise<string> {
    const payments = this.needPayments();
    const providerCustomerId = await this.providerCustomerFor(customerId);
    const { url } = await payments.createCheckout({
      customerRef: customerId,
      // Its own key for the provider, made from the text's, so that a second try of the same
      // text asks for the same checkout.
      idempotencyKey: idempotencyKey("checkout", key),
      providerCustomerId,
    });
    return this.deps.vault.seal(url);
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

  // Managing Plus on the account page (docs/billing.md, "Managing Plus on the account page";
  // src/billing/plan-management.ts). Every method asks the provider for the buyer's present
  // state, and applies it, through `askAndApply`; a request that changes something is sent once
  // and never again, and its outcome, when unknown, is found out by asking.

  async planBilling(customerId: string): Promise<PlanBilling> {
    const payments = this.deps.payments;
    if (!payments) {
      return {
        connected: false,
        hasProviderCustomer: false,
        status: "none",
        endsAtPeriodEnd: false,
        periodEndsAt: undefined,
        cardForm: false,
      };
    }
    const stored = await storedPlanBilling(this.deps.db, { customerId, provider: payments.name });
    return { connected: true, ...stored, cardForm: this.deps.publishableKey !== undefined };
  }

  async refresh(customerId: string): Promise<boolean> {
    const asked = await this.askAndApply(customerId);
    return asked.kind === "answered" && asked.applied;
  }

  cancelAtPeriodEnd(customerId: string): Promise<PlanChangeOutcome> {
    return this.setEnd(customerId, true);
  }

  resume(customerId: string): Promise<PlanChangeOutcome> {
    return this.setEnd(customerId, false);
  }

  async plusCheckout(customerId: string): Promise<PlusCheckout> {
    const payments = this.deps.payments;
    if (!payments) {
      return { kind: "off" };
    }
    try {
      // Bound before anything else, as for the texted link (docs/billing.md, rule 8).
      await this.providerCustomerFor(customerId);
    } catch {
      console.warn(
        `billing: no checkout was made from the account page: the buyer could not be bound to a provider customer (customer ${customerId})`,
      );
      return { kind: "failed" };
    }
    const asked = await this.askAndApply(customerId);
    if (asked.kind !== "answered") {
      return { kind: "failed" };
    }
    if (asked.present.plan === "plus") {
      // Applied already: the page the buyer is sent back to shows Plus.
      return { kind: "already_plus" };
    }
    try {
      const { url } = await payments.createCheckout({
        customerRef: customerId,
        // New for every press: each is the buyer's own new ask, and a key shared between two
        // presses would hand the second the first's checkout, which may have expired.
        idempotencyKey: idempotencyKey("checkout", "account-page", randomUUID()),
        providerCustomerId: asked.providerCustomerId,
        returnTo: ACCOUNT_CHECKOUT_RETURN,
      });
      // In the clear, to the buyer's own page behind their session, and never logged.
      return { kind: "page", url };
    } catch {
      console.warn(
        `billing: no checkout was made from the account page: the provider failed (customer ${customerId})`,
      );
      return { kind: "failed" };
    }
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
    if (asked.kind === "failed") {
      return { kind: "failed" };
    }
    const { present } = asked;
    if (!present.providerSubscriptionId || !CARD_STATES.has(present.status)) {
      return { kind: "no_subscription" };
    }
    try {
      const made = await payments.createCardSetup({
        providerCustomerId: asked.providerCustomerId,
        customerRef: customerId,
      });
      return { kind: "ready", ...made, publishableKey };
    } catch {
      console.warn(
        `billing: no card set-up was made for the account page: the provider failed (customer ${customerId})`,
      );
      return { kind: "failed" };
    }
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
    if (setup.providerCustomerId !== binding.providerCustomerId || !setup.ours) {
      console.warn(
        `billing: a card set-up was refused: it is not one of ours for this buyer (customer ${customerId})`,
      );
      return "refused";
    }
    if (setup.status !== "succeeded" || !setup.paymentMethodId) {
      return "not_finished";
    }
    const asked = await this.askAndApply(customerId);
    if (asked.kind === "failed") {
      return "not_confirmed";
    }
    if (asked.kind === "off" || asked.providerCustomerId !== binding.providerCustomerId) {
      return "refused";
    }
    const { present } = asked;
    if (!present.providerSubscriptionId || !CARD_STATES.has(present.status)) {
      return "refused";
    }
    try {
      // Setting the same card again changes nothing, so a set-up applied twice (by the page's
      // form and by the provider's delivery) ends "changed" both times.
      await payments.setSubscriptionCard({
        providerCustomerId: binding.providerCustomerId,
        providerSubscriptionId: present.providerSubscriptionId,
        paymentMethodId: setup.paymentMethodId,
      });
    } catch (error: unknown) {
      if (refusedByProvider(error)) {
        console.warn(
          `billing: the provider refused to give a subscription its new card (customer ${customerId})`,
        );
        return "refused";
      }
      console.warn(
        `billing: whether a subscription took its new card is not known, so the provider's delivery is left to apply it (customer ${customerId})`,
      );
      return "not_confirmed";
    }
    console.info(`billing: a subscription was given its new card (customer ${customerId})`);
    return "changed";
  }

  /**
   * Cancel at the period's end (`end` true) or undo that (`end` false), in the order
   * docs/billing.md sets: ask first, and act on the subscription the provider names now, never
   * on a stored id or one from a form; send the request once; then ask again, so the page shows
   * the truth. The request is never sent a second time, whatever happened to the first.
   */
  private async setEnd(customerId: string, end: boolean): Promise<PlanChangeOutcome> {
    const payments = this.deps.payments;
    if (!payments) {
      return "off";
    }
    const before = await this.askAndApply(customerId);
    if (before.kind === "off") {
      return "off";
    }
    if (before.kind === "failed") {
      return "not_reached";
    }
    const { present } = before;
    if (
      present.plan !== "plus" ||
      !present.providerSubscriptionId ||
      present.endsAtPeriodEnd === end
    ) {
      return "nothing_to_change";
    }
    let unknown = false;
    try {
      await payments.setEndAtPeriodEnd({
        providerCustomerId: before.providerCustomerId,
        providerSubscriptionId: present.providerSubscriptionId,
        end,
      });
    } catch (error: unknown) {
      if (refusedByProvider(error)) {
        console.warn(
          `billing: the provider refused to ${end ? "end Plus at the period's end" : "keep Plus"} (customer ${customerId})`,
        );
        // Asked again so the page shows the provider's state now; its answer decides nothing here.
        await this.askAndApply(customerId);
        return "refused";
      }
      // No answer, or a server error: the request may have taken. Found out by asking below.
      unknown = true;
    }
    const after = await this.askAndApply(customerId);
    if (after.kind !== "answered") {
      console.warn(
        `billing: whether the provider took a change to Plus is not known yet, and the buyer's plan is to be asked for again (customer ${customerId})`,
      );
      return "not_confirmed";
    }
    if (after.present.plan === "plus" && after.present.endsAtPeriodEnd === end) {
      console.info(
        `billing: ${end ? "Plus is set to end at the period's end" : "Plus is kept"} (customer ${customerId})`,
      );
      return "done";
    }
    if (unknown) {
      // It may still land; the provider's own delivery about it prompts the next ask.
      console.warn(
        `billing: whether the provider took a change to Plus is not known yet (customer ${customerId})`,
      );
      return "not_confirmed";
    }
    return "nothing_to_change";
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
