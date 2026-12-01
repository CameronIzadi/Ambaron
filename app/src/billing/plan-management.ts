// The seam between billing and the account page (docs/billing.md, "Managing Plus on the account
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
  /** The provider's word for the subscription's state when last asked, or "none". */
  status: string;
  /** The provider said the subscription ends at the end of the paid period. */
  endsAtPeriodEnd: boolean;
  /** When the paid period ends, as the provider said when last asked, or undefined. */
  periodEndsAt: Date | undefined;
  /** Whether the card page can be offered: payments connected and a key for the provider's fields set. */
  cardForm: boolean;
}

/**
 * How a cancel or a resume ended.
 * - "done": the provider took the request and its present state was applied. The page shows it.
 * - "nothing_to_change": the provider says there is no subscription to change, or it was already
 *   as asked. Its present state was applied, and the page shows it.
 * - "refused": the provider answered and refused. Nothing was changed.
 * - "not_reached": the provider could not be asked which subscription to change, so no request
 *   to change anything was sent. Nothing was changed.
 * - "not_confirmed": the request was sent, and either its own outcome is unknown or the
 *   provider's state after it could not be read. Whether it took is not known here; an ask of the
 *   provider is owed, housekeeping makes it, and the provider's own delivery prompts one too.
 * - "off": payments are off, or no customer of the connected provider is on record.
 */
export type PlanChangeOutcome =
  | "done"
  | "nothing_to_change"
  | "refused"
  | "not_reached"
  | "not_confirmed"
  | "off";

/** A checkout for Plus, asked for from the account page by a buyer on Free. */
export type PlusCheckout =
  /** The provider's own checkout page, the same kind the texted link opens. */
  | { kind: "page"; url: string }
  /** The provider says this buyer has Plus now. Its present state was applied; no checkout was made. */
  | { kind: "already_plus" }
  /** The provider could not be reached or refused, and no checkout was made. */
  | { kind: "failed" }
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
  /** The provider says there is no subscription whose card could be changed. */
  | { kind: "no_subscription" }
  | { kind: "failed" }
  | { kind: "off" };

/**
 * How applying a finished card set-up ended.
 * - "changed": the provider says the subscription now charges the new card.
 * - "not_finished": the provider says the set-up did not succeed. Nothing was changed.
 * - "refused": the set-up is not this buyer's, is not one this code made, or there is no
 *   subscription to give it to. Nothing was changed.
 * - "not_confirmed": the provider could not be read or did not answer. Nothing more is sent;
 *   the provider's own delivery about the set-up applies it later (the webhook).
 */
export type CardApplied = "changed" | "not_finished" | "refused" | "not_confirmed" | "off";

export interface PlanManagement {
  planBilling(customerId: string): Promise<PlanBilling>;
  /** Plus ends at the end of the paid period. One request to the provider, then its present state. */
  cancelAtPeriodEnd(customerId: string): Promise<PlanChangeOutcome>;
  /** Undoes that before the period ends. One request to the provider, then its present state. */
  resume(customerId: string): Promise<PlanChangeOutcome>;
  /**
   * Asks the provider for the buyer's plan now and applies the answer under the latest-ask rule.
   * False when it could not be asked or there is nobody to ask about; an ask is then still owed
   * to housekeeping where one was started.
   */
  refresh(customerId: string): Promise<boolean>;
  /** A checkout for Plus for the buyer's bound provider customer, as the texted link makes one. */
  plusCheckout(customerId: string): Promise<PlusCheckout>;
  /** Starts a card set-up at the provider for the buyer's bound provider customer. */
  cardSetup(customerId: string): Promise<CardSetup>;
  /**
   * Makes the card of a finished set-up the one the buyer's subscription charges. Called with the
   * id the page's form carried back, and by the webhook for the provider's own delivery about the
   * set-up: the two do the same thing, and doing it twice changes nothing more.
   */
  applyCard(customerId: string, setupId: string): Promise<CardApplied>;
}
