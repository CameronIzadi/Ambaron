// Which way a customer hears of their searches (docs/alerts.md, "Alerts by email"). One function
// decides it, and the scheduled check and the alert run both ask it, so the two never disagree on
// whether a check's news has anybody to go to.
//
// - "text": the customer may text (their plan's texting entitlement, textingIn) and has a phone
//   number. Their alerts are texts, as before email existed.
// - "mail": anybody else with an address their web account proved, while email to customers is
//   on. Their alerts are emails (mail.send through the outbox).
// - "none": neither. Nothing would reach them, so their searches are not checked.

/** The way a customer's alerts go. */
export type AlertChannel = "text" | "mail" | "none";

/** Asks which way one customer's alerts go now. Each answer is read fresh. */
export type ChannelOf = (customerId: string) => Promise<AlertChannel>;

export interface ChannelDeps {
  /** Whether the customer's plan lets Ambaron text them (textingIn, src/billing/standing.ts). */
  mayText: (customerId: string) => Promise<boolean>;
  /** Whether the customer has a phone number (hasPhone, src/account/account-customer.ts). */
  hasPhone: (customerId: string) => Promise<boolean>;
  /**
   * Whether the customer's web account proved an address (mailAddressOf, src/account/service.ts).
   * Left out while email to customers is off: then nobody's alerts go by email.
   */
  hasAddress?: ((customerId: string) => Promise<boolean>) | undefined;
}

/** The one decision, from its three questions, asked in the order of the channels above. */
export function channelDecider(deps: ChannelDeps): ChannelOf {
  return async (customerId) => {
    if ((await deps.hasPhone(customerId)) && (await deps.mayText(customerId))) {
      return "text";
    }
    if (deps.hasAddress && (await deps.hasAddress(customerId))) {
      return "mail";
    }
    return "none";
  };
}

/**
 * What a check and an alert run assume when nothing is wired: every customer is texted, as before
 * email existed. The app always wires the real decision (src/app.ts).
 */
export const TEXT_ALWAYS: ChannelOf = async () => "text";
