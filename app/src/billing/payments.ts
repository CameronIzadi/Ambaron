// The seam to the payment provider that charges a buyer for Plus (docs/billing.md, "The
// provider interface"). This is Ambaron being paid. It has nothing to do with PAY_ON_BEHALF
// and propose_payment, where the agent would pay someone else for the buyer.
//
// The buyer pays on the provider's own page: card details never touch Ambaron.

import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Plan } from "../db/schema.js";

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
   * A checkout page for Plus, always for the provider customer the buyer is bound to, so a
   * payment lands on the one provider customer a buyer has. `customerRef` is our own id for
   * the buyer, carried as the provider's client reference for a person reading the provider's
   * dashboard: nothing of ours reads it back.
   */
  createCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
  }): Promise<{ url: string; sessionId: string }>;
  /** The provider's own page for cancelling or changing the card. */
  createPortal(input: { providerCustomerId: string }): Promise<{ url: string }>;
  /**
   * What the provider says of this customer now: Plus if any of their subscriptions is in a
   * state that gives it. Deliveries arrive in no promised order and are retried for days, so
   * a change of plan follows this answer, not the delivery that prompted it.
   */
  presentState(input: { providerCustomerId: string }): Promise<PresentState>;
}

/** A provider customer's plan as the provider gives it now. */
export interface PresentState {
  plan: Plan;
  /** The subscription that gives Plus, or else the latest one; null when they have none. */
  providerSubscriptionId: string | null;
  /** The provider's word for that subscription's state, or "none". */
  status: string;
}

/**
 * What an adapter throws. Its message is fixed wording set in the adapter, and it carries the
 * HTTP status and a numeric code when there are any: never the provider's or the runtime's
 * own words, which can quote a key or an address.
 */
export class PaymentsError extends Error {
  override readonly name = "PaymentsError";

  constructor(
    message: string,
    readonly details: { status?: number | undefined; code?: number | undefined } = {},
  ) {
    super(message);
  }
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
    url: string;
    sessionId: string;
  }[] = [];
  /** Every customer of the stand-in's asked for, oldest first, one entry for each ask. */
  readonly customersAsked: { customerRef: string; providerCustomerId: string }[] = [];
  /** Every portal page made, oldest first. */
  readonly portals: { providerCustomerId: string; url: string }[] = [];
  /** Set by a test to make the next calls fail as a provider that is down would. */
  failing = false;
  /**
   * What the stand-in says of each of its customers now, set by a test. A customer with none
   * set is one it cannot answer for, as a provider that is down: the plan stays as it is and
   * housekeeping asks again.
   */
  readonly present = new Map<string, PresentState>();
  /** Every customer whose present state was asked for, oldest first. */
  readonly presentAsked: string[] = [];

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

  async createCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
  }): Promise<{ url: string; sessionId: string }> {
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider is set to fail", { status: 503 });
    }
    const earlier = this.checkouts.find((entry) => entry.idempotencyKey === input.idempotencyKey);
    if (earlier) {
      return { url: earlier.url, sessionId: earlier.sessionId };
    }
    const sessionId = `cs_test_${randomBytes(16).toString("hex")}`;
    const url = `https://${this.host}/checkout/${sessionId}`;
    this.checkouts.push({ ...input, url, sessionId });
    return { url, sessionId };
  }

  async createPortal(input: { providerCustomerId: string }): Promise<{ url: string }> {
    if (this.failing) {
      throw new PaymentsError("the stand-in payment provider is set to fail", { status: 503 });
    }
    const url = `https://${this.host}/portal/${randomBytes(16).toString("hex")}`;
    this.portals.push({ providerCustomerId: input.providerCustomerId, url });
    return { url };
  }

  async presentState(input: { providerCustomerId: string }): Promise<PresentState> {
    this.presentAsked.push(input.providerCustomerId);
    const state = this.present.get(input.providerCustomerId);
    if (this.failing || !state) {
      throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
    }
    return { ...state };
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
