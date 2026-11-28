// The payment provider's webhook and what a change of plan does (docs/billing.md, rules 1, 6,
// 7 and 8). Deliveries are signed by the stand-in exactly as Stripe signs them, and go through
// the same route and checks as Stripe's would.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakePayments } from "../src/billing/payments.js";
import { CUSTOMER_METADATA_KEY } from "../src/billing/stripe.js";
import { BACK_TO_FREE_TEXT, NOW_PLUS_TEXT } from "../src/billing/wording.js";
import type { Database } from "../src/db/client.js";
import { billingAccounts, customers, events } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

async function buyer(h: Harness): Promise<{ phone: string; customerId: string }> {
  const phone = newPhone();
  await h.text(phone, "hello");
  return { phone, customerId: (await h.scopeFor(phone)).customerId };
}

function fake(h: Harness): FakePayments {
  if (!h.ambaron.fakePayments) {
    throw new Error("the harness should have the stand-in payment provider");
  }
  return h.ambaron.fakePayments;
}

function paidCheckout(customerId: string, id = `evt_${randomUUID().replaceAll("-", "")}`) {
  return {
    id,
    type: "checkout.session.completed",
    data: {
      object: {
        mode: "subscription",
        payment_status: "paid",
        client_reference_id: customerId,
        customer: "cus_A1",
        subscription: "sub_A1",
      },
    },
  };
}

function subscriptionEvent(
  customerId: string,
  type: string,
  status: string,
  subscription = "sub_A1",
) {
  return {
    id: `evt_${randomUUID().replaceAll("-", "")}`,
    type,
    data: {
      object: {
        id: subscription,
        status,
        customer: "cus_A1",
        metadata: { [CUSTOMER_METADATA_KEY]: customerId },
      },
    },
  };
}

/** Posts a delivery to the route. By default it is signed by the stand-in at the app's own time. */
async function deliver(
  h: Harness,
  event: unknown,
  options: { signature?: string; body?: string; signedAt?: Date } = {},
): Promise<Response> {
  const signed = fake(h).signedDelivery(event, options.signedAt ?? h.clock.now());
  return h.ambaron.http.request("/webhooks/stripe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": options.signature ?? signed.signature,
    },
    body: options.body ?? signed.body,
  });
}

async function account(h: Harness, customerId: string) {
  return systemRun(h.ambaron.db, async (tx) => {
    const [customer] = await tx
      .select({ plan: customers.plan, planChangedAt: customers.planChangedAt })
      .from(customers)
      .where(eq(customers.id, customerId));
    const [ids] = await tx
      .select()
      .from(billingAccounts)
      .where(eq(billingAccounts.customerId, customerId));
    return { ...customer, ids };
  });
}

async function eventCount(h: Harness): Promise<number> {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx.select({ id: events.id }).from(events).where(eq(events.type, "billing.changed")),
  );
  return rows.length;
}

describe("a verified delivery that changes a plan", () => {
  it("moves the buyer to Plus as the owner, keeps the provider's ids and texts the fixed words, with no model run", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const asked = h.model.requests.length;

    const answer = await deliver(h, paidCheckout(customerId));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ status: "received" });
    expect(await account(h, customerId)).toMatchObject({
      plan: "plus",
      planChangedAt: h.clock.now(),
      ids: {
        provider: "stripe",
        providerCustomerId: "cus_A1",
        providerSubscriptionId: "sub_A1",
        status: "active",
      },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT]);
    expect(h.model.requests).toHaveLength(asked);
  });

  it("changes the plan once and texts once when the same delivery comes again", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const event = paidCheckout(customerId);
    expect((await deliver(h, event)).status).toBe(200);
    const changedAt = (await account(h, customerId)).planChangedAt;
    h.clock.advanceMinutes(1);
    const again = await deliver(h, event);
    expect(again.status).toBe(200);
    expect(await account(h, customerId)).toMatchObject({ plan: "plus", planChangedAt: changedAt });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT]);
  });

  it("sends nothing for a second event that says the plan it already has", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    await deliver(h, paidCheckout(customerId));
    // Stripe sends both on a new subscription.
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active"));
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT]);
    expect((await account(h, customerId)).plan).toBe("plus");
  });

  it("moves a Plus buyer back to free when the subscription ends or stops being paid", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    await deliver(h, paidCheckout(customerId));
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "past_due"));
    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      ids: { status: "past_due" },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT, BACK_TO_FREE_TEXT]);
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active"));
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.deleted", "canceled"));
    expect((await account(h, customerId)).plan).toBe("free");
    expect(h.messaging.bodies(phone)).toEqual([
      "hi",
      NOW_PLUS_TEXT,
      BACK_TO_FREE_TEXT,
      NOW_PLUS_TEXT,
      BACK_TO_FREE_TEXT,
    ]);
  });

  it("takes no word from the end of an older subscription, nor a late word that an ended one is active", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    await deliver(h, paidCheckout(customerId));
    // An old subscription's end says nothing about the one on record.
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", "sub_OLD"),
    );
    expect((await account(h, customerId)).plan).toBe("plus");
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.deleted", "canceled"));
    expect((await account(h, customerId)).plan).toBe("free");
    // Sent before the end, delivered after it.
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active"));
    expect((await account(h, customerId)).plan).toBe("free");
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT, BACK_TO_FREE_TEXT]);
  });
});

describe("a delivery that fails a check", () => {
  it("gets one fixed 400 for a bad signature, an old timestamp, no header or a body of 2 MB, and reaches nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ingest = vi.spyOn(h.ambaron.router, "ingest");
    const events = await eventCount(h);
    const event = paidCheckout(customerId);
    const good = fake(h).signedDelivery(event, h.clock.now());
    const answers = [
      await deliver(h, event, {
        signature: good.signature.replace(/v1=.*/, `v1=${"0".repeat(64)}`),
      }),
      await deliver(h, event, { body: `${good.body} `, signature: good.signature }),
      await deliver(h, event, {
        signedAt: new Date(h.clock.now().getTime() - 6 * 60_000),
      }),
      await h.ambaron.http.request("/webhooks/stripe", { method: "POST", body: good.body }),
      await deliver(h, event, {
        body: JSON.stringify({ ...event, padding: "x".repeat(2 * 1024 * 1024) }),
      }),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(400);
      expect(await answer.json()).toEqual({ error: "the delivery was refused" });
    }
    // Signed, but over 1 MB: refused before the signature is even checked.
    const big = fake(h).signedDelivery(
      { ...event, padding: "x".repeat(2 * 1024 * 1024) },
      h.clock.now(),
    );
    const bigAnswer = await deliver(h, event, { body: big.body, signature: big.signature });
    expect(bigAnswer.status).toBe(400);
    expect(ingest).not.toHaveBeenCalled();
    expect(await eventCount(h)).toBe(events);
    expect((await account(h, customerId)).plan).toBe("free");
    expect(h.messaging.bodies(phone)).toEqual(["hi"]);
  });

  it("acknowledges a delivery for no customer of ours and changes nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await buyer(h);
    for (const stranger of [randomUUID(), "not-an-id"]) {
      const answer = await deliver(h, paidCheckout(stranger));
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ status: "ignored" });
    }
    const rows = await systemRun(h.ambaron.db, (tx) => tx.select().from(billingAccounts));
    expect(rows.find((row) => row.customerId === customerId)).toBeUndefined();
    expect((await account(h, customerId)).plan).toBe("free");
  });

  it("acknowledges an event that changes no plan, and answers 500 to one it cannot read so it is sent again", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await buyer(h);
    const ingest = vi.spyOn(h.ambaron.router, "ingest");
    const other = await deliver(h, { id: "evt_x1", type: "invoice.paid", data: { object: {} } });
    expect(other.status).toBe(200);
    expect(await other.json()).toEqual({ status: "ignored" });
    const odd = await deliver(h, {
      id: "evt_x2",
      type: "checkout.session.completed",
      data: { object: { mode: 7 } },
    });
    expect(odd.status).toBe(500);
    // Signed, so it passes the check, and then cannot be parsed.
    const bare = await deliver(h, null, {
      body: "{not json",
      signature: fake(h).signature("{not json", h.clock.now()),
    });
    expect(bare.status).toBe(400);
    expect(await bare.json()).toEqual({ error: "the delivery was refused" });
    expect(ingest).not.toHaveBeenCalled();
    expect((await account(h, customerId)).plan).toBe("free");
  });
});
