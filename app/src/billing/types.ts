// The seams between billing and the rest (docs/billing.md). The runner hands a
// billing.changed event to BillingEvents and does nothing else with it: no model is asked.
// The plan tools and the allowance gate reach the payment provider, and the sign-in link to
// the account page, only through PlanLinks.

import type { ActionRow } from "../actions/outbox.js";
import type { Claim, Scope } from "../db/scope.js";
import type { BillingChanged } from "../events/types.js";

export interface BillingEventInput {
  /** The buyer's scope, holding the event's claim: every transaction renews it. */
  scope: Scope;
  eventId: string;
  /** The event as it was stored, checked against its schema. */
  event: BillingChanged;
}

/**
 * What a verified delivery says, before it is known which buyer it is about. Its provider
 * customer id alone decides that, from the stored binding (`buyerForChange` in
 * src/billing/store.ts), which only our own code writes, before a checkout is made.
 */
export type ProviderChange = Omit<BillingChanged, "customerId">;

/** Which buyer a delivery is about, or why it is about nobody. The reasons are fixed words. */
export type BillingBuyer =
  | { kind: "buyer"; event: BillingChanged }
  | { kind: "unknown"; reason: string }
  | { kind: "refused"; reason: string };

/** What a billing.changed event does. */
export interface BillingEvents {
  /**
   * Changes the buyer's plan and tells them in fixed words. The run role cannot write
   * customers.plan or billing_accounts, so the change itself needs the owner role. It throws
   * to have the event tried again. `replied` says whether a text was sent.
   */
  apply(input: BillingEventInput): Promise<{ replied: boolean }>;
}

/**
 * What asking for the account page's sign-in link came to (`Account.accountLink` in
 * src/account/service.ts): the text recorded under the caller's key (the link's, or one the
 * caller recorded earlier for the event), not yet sent, or that the chat's sign-in limits are
 * reached for now.
 */
export type AccountLinkAnswer = { kind: "recorded"; action: ActionRow } | { kind: "limit" };

/**
 * Plan links, made by code and handed back sealed or inside a recorded text. Neither the tools
 * nor the gate ever hold an address in the clear, so none can reach a tool's output, the trace
 * or the model. Billing makes the checkout and asks the provider; the account service makes the
 * sign-in link to the account page, where Plus is managed. src/app.ts puts the two together.
 */
export interface PlanLinks {
  /** False when payments are off: no link can be made, and nothing here reaches a provider. */
  readonly connected: boolean;
  /**
   * A sealed checkout address for this buyer: the buyer's one payable checkout for Plus, the same
   * one the account page answers while it can still be paid (`plusCheckoutFor` in
   * src/billing/service.ts), whatever the key. Throws when the provider fails, when payments are
   * off, when the buyer's last checkout was completed, and when the stored subscription's payment
   * is overdue.
   */
  sealedCheckout(customerId: string, key: string): Promise<string>;
  /**
   * Whether a provider customer of the connected provider is on record for this buyer, so
   * there is a paid plan the account page can manage. Asked in place of the stored plan, which
   * could be wrong while the provider still charges (docs/billing.md, rule 11). Reaches no
   * provider. False when payments are off.
   */
  hasProviderCustomer(customerId: string): Promise<boolean>;
  /**
   * Whether the buyer's stored subscription, of the connected provider, is one whose payment is
   * overdue and gives no Plus (`owedWithoutPlus` in src/billing/status.ts: unpaid only). Such a
   * buyer is stored Free while the payment may still be collected, so the chat makes no checkout
   * for them: a second subscription would be sold beside the first. A buyer whose payment Stripe
   * is retrying (past_due) is stored Plus and answers false: the chat treats them as any Plus
   * buyer. Reaches no provider. False when payments are off.
   */
  overdue(customerId: string): Promise<boolean>;
  /**
   * Asks the provider for the buyer's plan now and applies the answer under the latest-ask rule
   * (`Billing.refresh`, src/billing/plan-management.ts). Asked before the account page's link
   * is texted, so that a buyer whose stored plan is wrong finds the truth on the page. False
   * when it could not be asked; a caller goes on either way.
   */
  refresh(customerId: string): Promise<boolean>;
  /**
   * Makes a sign-in link to the buyer's account page and records the fixed text that carries
   * it, sealed, under the caller's key, inside the chat's own sign-in limits
   * (`Account.accountLink`). Sends nothing: the caller dispatches the action. The customer id and
   * the thread are the caller's own scope's, never a model's.
   */
  accountLink(input: {
    customerId: string;
    conversationId: string;
    /** One key for the event, whichever text the caller records for it. */
    key: string;
    /** The run that asked, when a tool did, so the text is that run's. */
    runId?: string | undefined;
    /**
     * The caller's hold on its event (its scope's claim). It is renewed in the transaction that
     * records the link, so a worker that lost its event makes no link.
     */
    claim?: Claim | undefined;
    /**
     * Which fixed text carries the link: "plan" (the default, MANAGE_PLAN_TEXT) or "delete"
     * (DELETE_DATA_TEXT, for the whole message "delete my data", src/account/delete-command.ts).
     */
    text?: "plan" | "delete" | undefined;
  }): Promise<AccountLinkAnswer>;
}
