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
    };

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
  passPriceCents = 19_900;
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
        providerSubscriptionId: subscription,
        status: subscription === null ? "none" : "canceled",
      };
    }
    if (!state) {
      throw new PaymentsError("the stand-in payment provider cannot say", { status: 503 });
    }
    return { ...state };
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
    return { ...this.ownPass(input) };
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
