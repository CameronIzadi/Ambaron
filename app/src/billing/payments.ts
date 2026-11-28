// The seam to the payment provider that charges a buyer for Plus (docs/billing.md, "The
// provider interface"). This is Ambaron being paid. It has nothing to do with PAY_ON_BEHALF
// and propose_payment, where the agent would pay someone else for the buyer.
//
// The buyer pays on the provider's own page: card details never touch Ambaron.

import { createHmac, randomBytes } from "node:crypto";

export interface PaymentsAdapter {
  /** Such as "stripe". Stored with the buyer's billing ids. */
  readonly name: string;
  /**
   * A checkout page for Plus. `customerRef` is our own id for the buyer, carried as the
   * provider's client reference so that the delivery that says it was paid names them.
   * `providerCustomerId` is the provider customer the buyer is bound to, when there is one:
   * the checkout is made for that customer, so a buyer who comes back to Plus keeps the one
   * provider customer a buyer may have (docs/billing.md, rule 8).
   */
  createCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId?: string | undefined;
  }): Promise<{ url: string; sessionId: string }>;
  /** The provider's own page for cancelling or changing the card. */
  createPortal(input: { providerCustomerId: string }): Promise<{ url: string }>;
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
    providerCustomerId?: string | undefined;
    url: string;
    sessionId: string;
  }[] = [];
  /** Every portal page made, oldest first. */
  readonly portals: { providerCustomerId: string; url: string }[] = [];
  /** Set by a test to make the next calls fail as a provider that is down would. */
  failing = false;

  constructor(options: { host?: string; webhookSecret?: string } = {}) {
    this.host = options.host ?? "payments.stand-in.test";
    this.webhookSecret = options.webhookSecret ?? `whsec_${randomBytes(24).toString("hex")}`;
  }

  async createCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId?: string | undefined;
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
