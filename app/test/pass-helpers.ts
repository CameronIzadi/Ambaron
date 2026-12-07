// Shared steps of the tests of a Buying Pass's end and refunds: a buyer in Florida, a pass bought
// through the stand-in provider by the same steps a real one takes, and a delivery signed as
// Stripe signs one.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import type { StoredReach } from "../src/billing/pass-asks.js";
import { passCreditSettings } from "../src/billing/pass-credit.js";
import { countMembers } from "../src/billing/pass-reach.js";
import { creditOfferText } from "../src/billing/pass-wording.js";
import type { PassPresent } from "../src/billing/payments.js";
import { FakePayments } from "../src/billing/payments.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { passCredits, passes } from "../src/db/schema/pass.js";
import { customers, runs, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { openThread } from "../src/dealers/threads.js";
import { listedDealer } from "./dealer-list-fixtures.js";
import { type Harness, newPhone } from "./helpers.js";

export function fake(h: Harness): FakePayments {
  if (!h.ambaron.fakePayments) {
    throw new Error("the harness should have the stand-in payment provider");
  }
  return h.ambaron.fakePayments;
}

export interface Buyer {
  phone: string;
  customerId: string;
  scope: Scope;
}

/** A buyer who has been greeted, with a saved search around a Florida ZIP code. */
export async function floridaBuyer(h: Harness): Promise<Buyer> {
  const phone = newPhone();
  await h.text(phone, "hello");
  const scope = await h.scopeFor(phone);
  await systemRun(h.ambaron.db, (tx) =>
    tx.insert(searches).values({
      customerId: scope.customerId,
      status: "active",
      makes: ["Honda"],
      models: ["CR-V"],
      postalCode: "33101",
    }),
  );
  return { phone, customerId: scope.customerId, scope };
}

export const eventId = () => `evt_${randomUUID().replaceAll("-", "")}`;

/** A delivery of this event to the Stripe webhook, signed by the stand-in as Stripe signs one. */
export async function deliver(h: Harness, event: unknown): Promise<Response> {
  const signed = fake(h).signedDelivery(event, h.clock.now());
  return h.ambaron.http.request("/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signed.signature },
    body: signed.body,
  });
}

/** What the stand-in says of a paid checkout, with what has been refunded and any dispute. */
export function paidState(
  over: Partial<Extract<PassPresent, { kind: "paid" }>> = {},
): Extract<PassPresent, { kind: "paid" }> {
  const amountPaidCents = over.amountPaidCents ?? 19_900;
  return {
    kind: "paid",
    providerPaymentId: "pi_Paid1",
    amountPaidCents,
    promotionCode: null,
    refundedCents: 0,
    disputed: false,
    capturedCents: amountPaidCents,
    ...over,
  };
}

/**
 * A reach of two dealers on the list that publish a sales email, as an offer is made with: no
 * checkout is made without a reach at or above PASS_REACH_MIN (2, the setting's default).
 */
export async function reachOfTwo(h: Harness): Promise<StoredReach> {
  const two = [await listedDealer(h), await listedDealer(h)];
  const members = two.map((dealer) => ({
    providerRef: dealer.providerRef,
    dealerId: dealer.id,
    listingId: null,
    settled: true,
  }));
  const found = { dealersFound: 2, floor: false };
  const counts = await systemRun(h.ambaron.db, (tx) => countMembers(tx, members, found));
  return { counts, members, found, at: h.clock.now() };
}

/**
 * A pass bought by the steps a real one takes: offered through the pass's service, paid at the
 * stand-in provider, and made live by a verified delivery, with the confirmation sent. Each
 * buyer's payment has an id of its own.
 */
export async function bought(
  h: Harness,
  over: Partial<Extract<PassPresent, { kind: "paid" }>> = {},
  first?: (who: Buyer) => Promise<unknown>,
): Promise<Buyer & { passId: string; sessionId: string; paymentId: string | null }> {
  const who = await floridaBuyer(h);
  // Whatever the test needs of the buyer before the pass is offered, such as a STOP.
  await first?.(who);
  const [run] = await who.scope.run((tx) => tx.select({ id: runs.id }).from(runs).limit(1));
  if (!run) {
    throw new Error("no run was kept");
  }
  const conversationId = await who.scope.run((tx) =>
    ensureCustomerConversation(tx, who.customerId),
  );
  const made = await h.ambaron.passes.offer({
    customerId: who.customerId,
    textKey: `offer-${randomUUID()}`,
    runId: run.id,
    conversationId,
    reach: await reachOfTwo(h),
  });
  if (!("action" in made)) {
    throw new Error("the pass was not offered");
  }
  await h.ambaron.outbox.dispatch(who.scope, made.action.id);
  const checkout = fake(h).passCheckouts.at(-1);
  if (!checkout) {
    throw new Error("no pass checkout was made");
  }
  const paymentId =
    over.providerPaymentId === undefined
      ? `pi_${randomUUID().replaceAll("-", "").slice(0, 20)}`
      : over.providerPaymentId;
  fake(h).passPresent.set(checkout.sessionId, paidState({ ...over, providerPaymentId: paymentId }));
  const response = await deliver(h, {
    id: eventId(),
    type: "checkout.session.completed",
    data: {
      object: {
        id: checkout.sessionId,
        object: "checkout.session",
        customer: FakePayments.customerIdFor(who.customerId),
      },
    },
  });
  expect(response.status).toBe(200);
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passes).where(eq(passes.providerSessionId, checkout.sessionId)),
  );
  if (row?.status !== "live") {
    throw new Error("the pass did not become live");
  }
  // A minute passes, as it would: the texts of the buying are earlier than whatever follows, so a
  // YES is matched to a question sent after them (answerEndQuestion orders by time).
  h.clock.advanceMinutes(1);
  return { ...who, passId: row.id, sessionId: checkout.sessionId, paymentId };
}

/**
 * A text that ends the buyer's pass, with the free quarter's offer that follows it while the
 * pass's credit is open (`creditOfferText`), read from the stored credit and the buyer's clock.
 */
export async function withCreditOffer(
  h: Harness,
  who: { customerId: string; passId: string },
  body: string,
  bought: boolean,
): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ lapsesAt: passCredits.lapsesAt, timezone: customers.timezone })
      .from(passCredits)
      .innerJoin(customers, eq(customers.id, passCredits.customerId))
      .where(eq(passCredits.passId, who.passId)),
  );
  if (!row) {
    throw new Error("the pass carries no credit");
  }
  const offer = creditOfferText(
    { lapsesAt: row.lapsesAt, timezone: row.timezone, months: passCreditSettings().months },
    bought,
  );
  return `${body} ${offer}`;
}

/** The stored pass. */
export async function passRow(h: Harness, passId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passes).where(eq(passes.id, passId)),
  );
  if (!row) {
    throw new Error("no such pass");
  }
  return row;
}

/**
 * A dealer thread of the buyer's pass, as openDealerThread leaves one: for the pass, on a dealer of
 * the list, in the first wave. With `pass: null`, a thread of the buyer's that names no pass, as a
 * shipper's does; with `shipper`, a shipper's thread.
 */
export async function passThread(
  h: Harness,
  who: { customerId: string; passId: string },
  kind: "pass" | "no_pass" | "shipper" = "pass",
): Promise<string> {
  const dealer = kind === "pass" ? await listedDealer(h) : undefined;
  return systemRun(h.ambaron.db, async (tx) => {
    const thread = await openThread(tx, {
      customerId: who.customerId,
      counterparty: kind === "shipper" ? "shipper" : "dealer",
      // The dealer's own published address, as reachOf gives it, so the thread stays bound to it.
      theirAddress:
        dealer?.publishedAddress ?? `sales@${Math.random().toString(36).slice(2, 8)}.example`,
      domain: "deals.ambaron.test",
      ...(dealer
        ? {
            about: {
              passId: who.passId,
              listingId: null,
              dealerId: dealer.id,
              wave: 1 as const,
              reachedBy: "published_sales_address" as const,
            },
          }
        : {}),
    });
    return thread.id;
  });
}
