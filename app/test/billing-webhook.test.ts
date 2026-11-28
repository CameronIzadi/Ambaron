// The payment provider's webhook and what a change of plan does (docs/billing.md, rules 1, 6,
// 7 and 8). Deliveries are signed by the stand-in exactly as Stripe signs them, and go through
// the same route and checks as Stripe's would.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakePayments } from "../src/billing/payments.js";
import { CUSTOMER_METADATA_KEY } from "../src/billing/stripe.js";
import {
  backToFreeText,
  MANAGE_PLAN_TEXT,
  nowPlusText,
  PLAN_LINK,
} from "../src/billing/wording.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { billingAccounts, customers, events } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { secretPlaceholder } from "../src/secrets/vault.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

/** The fixed texts about a change of plan, under the default settings every harness here has. */
const DEFAULTS = loadConfig({} as NodeJS.ProcessEnv);
const NOW_PLUS_TEXT = nowPlusText(DEFAULTS);
const BACK_TO_FREE_TEXT = backToFreeText(DEFAULTS);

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

/**
 * A provider customer and two of its subscriptions, of this test's own: the tests share a
 * database, and a provider customer belongs to one buyer.
 */
function stripeIds(): { cus: string; sub: string; oldSub: string } {
  const tail = randomUUID().replaceAll("-", "").slice(0, 16);
  return { cus: `cus_${tail}`, sub: `sub_${tail}`, oldSub: `sub_old${tail}` };
}

const eventId = () => `evt_${randomUUID().replaceAll("-", "")}`;

function paidCheckout(
  customerId: string | null,
  ids: { cus: string; sub: string },
  id = eventId(),
) {
  return {
    id,
    type: "checkout.session.completed",
    data: {
      object: {
        mode: "subscription",
        payment_status: "paid",
        client_reference_id: customerId,
        customer: ids.cus,
        subscription: ids.sub,
      },
    },
  };
}

/** A subscription's event. `customerId` undefined leaves our id off the subscription. */
function subscriptionEvent(
  customerId: string | undefined,
  type: string,
  status: string,
  ids: { cus: string; sub: string },
  subscription = ids.sub,
) {
  return {
    id: eventId(),
    type,
    data: {
      object: {
        id: subscription,
        status,
        customer: ids.cus,
        metadata: customerId ? { [CUSTOMER_METADATA_KEY]: customerId } : {},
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

// The stand-in has no present state for these customers, so it cannot say, and each event's
// own word is applied under the guards kept for a provider that does not answer.
describe("a verified delivery that changes a plan", () => {
  it("moves the buyer to Plus as the owner, keeps the provider's ids and texts the fixed words, with no model run", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = stripeIds();
    const asked = h.model.requests.length;

    const answer = await deliver(h, paidCheckout(customerId, ids));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ status: "received" });
    expect(await account(h, customerId)).toMatchObject({
      plan: "plus",
      planChangedAt: h.clock.now(),
      ids: {
        // The adapter in use: the stand-in, which signs its deliveries as Stripe does.
        provider: "stand-in",
        providerCustomerId: ids.cus,
        providerSubscriptionId: ids.sub,
        status: "active",
      },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT]);
    expect(h.model.requests).toHaveLength(asked);
  });

  it("changes the plan once and texts once when the same delivery comes again", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const event = paidCheckout(customerId, stripeIds());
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
    const ids = stripeIds();
    await deliver(h, paidCheckout(customerId, ids));
    // Stripe sends both on a new subscription.
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT]);
    expect((await account(h, customerId)).plan).toBe("plus");
  });

  it("moves a Plus buyer back to free when the subscription ends or stops being paid", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = stripeIds();
    await deliver(h, paidCheckout(customerId, ids));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.updated", "past_due", ids),
    );
    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      ids: { status: "past_due" },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT, BACK_TO_FREE_TEXT]);
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids),
    );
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
    const ids = stripeIds();
    await deliver(h, paidCheckout(customerId, ids));
    // An old subscription's end says nothing about the one on record.
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids, ids.oldSub),
    );
    expect((await account(h, customerId)).plan).toBe("plus");
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids),
    );
    expect((await account(h, customerId)).plan).toBe("free");
    // Sent before the end, delivered after it.
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    expect((await account(h, customerId)).plan).toBe("free");
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT, BACK_TO_FREE_TEXT]);
  });
});

describe("the plan follows what the provider says now, not the order deliveries arrive in", () => {
  const plus = (sub: string) => ({
    plan: "plus" as const,
    providerSubscriptionId: sub,
    status: "active",
  });
  const free = (sub: string, status: string) => ({
    plan: "free" as const,
    providerSubscriptionId: sub,
    status,
  });

  it("ends a buyer on free when a late word that a replaced subscription is active comes before the cancellation of the real one", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = stripeIds();
    const [subA, subB] = [ids.oldSub, ids.sub];
    const present = fake(h).present;
    present.set(ids.cus, plus(subA));
    await deliver(h, paidCheckout(customerId, { cus: ids.cus, sub: subA }));
    expect((await account(h, customerId)).plan).toBe("plus");

    // A ends and B takes its place.
    present.set(ids.cus, plus(subB));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids, subA),
    );
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.updated", "active", ids, subB),
    );
    expect(await account(h, customerId)).toMatchObject({
      plan: "plus",
      ids: { providerSubscriptionId: subB, status: "active" },
    });
    // A retry from days ago, saying A is active.
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.updated", "active", ids, subA),
    );
    expect((await account(h, customerId)).ids).toMatchObject({ providerSubscriptionId: subB });
    // B is cancelled.
    present.set(ids.cus, free(subB, "canceled"));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids, subB),
    );
    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      ids: { providerSubscriptionId: subB, status: "canceled" },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT, BACK_TO_FREE_TEXT]);
    expect(fake(h).presentAsked.every((asked) => asked === ids.cus)).toBe(true);
    expect(fake(h).presentAsked).toHaveLength(5);
  });

  it("keeps a buyer on free when a late active comes after a newer past due, and moves them when the provider says so", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = stripeIds();
    const present = fake(h).present;
    present.set(ids.cus, plus(ids.sub));
    await deliver(h, paidCheckout(customerId, ids));
    present.set(ids.cus, free(ids.sub, "past_due"));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.updated", "past_due", ids),
    );
    expect((await account(h, customerId)).plan).toBe("free");
    // Sent before the past due, delivered after it.
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      ids: { status: "past_due" },
    });
    // The card is fixed: whichever event comes next, the provider's answer is what counts.
    present.set(ids.cus, plus(ids.sub));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.updated", "past_due", ids),
    );
    expect((await account(h, customerId)).plan).toBe("plus");
    expect(h.messaging.bodies(phone)).toEqual([
      "hi",
      NOW_PLUS_TEXT,
      BACK_TO_FREE_TEXT,
      NOW_PLUS_TEXT,
    ]);
  });

  it("changes the plan and texts once for the same event delivered twice", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = stripeIds();
    fake(h).present.set(ids.cus, plus(ids.sub));
    const event = paidCheckout(customerId, ids);
    await deliver(h, event);
    h.clock.advanceMinutes(1);
    expect(await (await deliver(h, event)).json()).toEqual({ status: "received" });
    expect((await account(h, customerId)).plan).toBe("plus");
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT]);
  });

  it("applies the event's own word under the old guards when the provider cannot be reached, and says so in fixed words", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = stripeIds();
    fake(h).present.set(ids.cus, plus(ids.sub));
    await deliver(h, paidCheckout(customerId, ids));
    const warned = vi.spyOn(console, "warn");
    fake(h).failing = true;
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.updated", "past_due", ids),
    );
    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      ids: { status: "past_due" },
    });
    expect(warned).toHaveBeenCalledWith(
      "billing: the provider's present state could not be read, so the event's own word is applied (PaymentsError)",
    );
    warned.mockRestore();
    // The guard on an older subscription's end still holds.
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids, ids.oldSub),
    );
    expect((await account(h, customerId)).plan).toBe("plus");
    expect(h.messaging.bodies(phone)).toEqual([
      "hi",
      NOW_PLUS_TEXT,
      BACK_TO_FREE_TEXT,
      NOW_PLUS_TEXT,
    ]);
  });
});

describe("which buyer a delivery is about", () => {
  it("is the buyer the stored row names for its provider customer, whatever a later event's metadata says", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const a = await buyer(h);
    const b = await buyer(h);
    const ids = stripeIds();
    await deliver(h, paidCheckout(a.customerId, ids));
    expect((await account(h, a.customerId)).plan).toBe("plus");
    const stored = await eventCount(h);
    const warned = vi.spyOn(console, "warn");

    // Signed, and naming buyer B, but for buyer A's customer at the provider.
    for (const forged of [
      subscriptionEvent(b.customerId, "customer.subscription.updated", "active", ids),
      paidCheckout(b.customerId, ids),
      subscriptionEvent("not-an-id", "customer.subscription.updated", "active", ids),
    ]) {
      const answer = await deliver(h, forged);
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ status: "ignored" });
    }
    expect(await eventCount(h)).toBe(stored);
    expect(await account(h, b.customerId)).toMatchObject({ plan: "free", ids: undefined });
    expect(await account(h, a.customerId)).toMatchObject({
      plan: "plus",
      ids: { providerCustomerId: ids.cus },
    });
    expect(h.messaging.bodies(b.phone)).toEqual(["hi"]);
    // Logged in fixed words, with no id of anyone's.
    const lines = warned.mock.calls.map((call) => String(call[0]));
    expect(lines).toContain(
      "stripe: plan event refused: it names another buyer than the one its provider customer is bound to",
    );
    for (const line of lines) {
      for (const id of [a.customerId, b.customerId, ids.cus, ids.sub]) {
        expect(line).not.toContain(id);
      }
    }
    warned.mockRestore();

    // An event that names nobody, or the bound buyer, is about the bound buyer.
    await deliver(
      h,
      subscriptionEvent(undefined, "customer.subscription.updated", "past_due", ids),
    );
    expect((await account(h, a.customerId)).plan).toBe("free");
    await deliver(
      h,
      subscriptionEvent(a.customerId, "customer.subscription.updated", "active", ids),
    );
    expect((await account(h, a.customerId)).plan).toBe("plus");
    expect((await account(h, b.customerId)).plan).toBe("free");
  });

  it("refuses to bind a second provider customer to a buyer who has one, and binds nobody with an event that names no buyer", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const a = await buyer(h);
    const first = stripeIds();
    const second = stripeIds();
    await deliver(h, paidCheckout(a.customerId, first));
    const answer = await deliver(h, paidCheckout(a.customerId, second));
    expect(await answer.json()).toEqual({ status: "ignored" });
    expect((await account(h, a.customerId)).ids).toMatchObject({ providerCustomerId: first.cus });
    const unbound = stripeIds();
    const bare = await deliver(
      h,
      subscriptionEvent(undefined, "customer.subscription.updated", "active", unbound),
    );
    expect(await bare.json()).toEqual({ status: "ignored" });
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(billingAccounts).where(eq(billingAccounts.providerCustomerId, unbound.cus)),
    );
    expect(rows).toEqual([]);
  });

  it("holds the rule under the buyer's lock too, for two events raised before either was bound", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const a = await buyer(h);
    const b = await buyer(h);
    const ids = stripeIds();
    const raised = (customerId: string) => ({
      type: "billing.changed" as const,
      source: "billing" as const,
      externalId: eventId(),
      customerId,
      plan: "plus" as const,
      provider: "stand-in",
      providerCustomerId: ids.cus,
      providerSubscriptionId: ids.sub,
      status: "active",
    });
    // Both passed the route's lookup while the provider customer was bound to nobody.
    const warned = vi.spyOn(console, "warn");
    await h.ambaron.router.ingest(raised(a.customerId));
    await h.ambaron.router.ingest(raised(b.customerId));
    expect((await account(h, a.customerId)).plan).toBe("plus");
    expect(await account(h, b.customerId)).toMatchObject({ plan: "free", ids: undefined });
    expect(h.messaging.bodies(b.phone)).toEqual(["hi"]);
    const line = warned.mock.calls
      .map((call) => String(call[0]))
      .find((said) => said.startsWith("billing: a plan event was refused"));
    expect(line).toMatch(
      /^billing: a plan event was refused: its provider customer is bound to another buyer \(event [0-9a-f-]{36}\)$/,
    );
    warned.mockRestore();
  });

  it("records the name of the adapter that verified the delivery, so a buyer who paid through the stand-in is sent the plan page", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = stripeIds();
    await deliver(h, paidCheckout(customerId, ids));
    expect((await account(h, customerId)).ids).toMatchObject({
      provider: fake(h).name,
      providerCustomerId: ids.cus,
    });
    await h.text(phone, "manage plan");
    const portal = fake(h).portals.at(-1);
    expect(portal?.providerCustomerId).toBe(ids.cus);
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      MANAGE_PLAN_TEXT.replace(secretPlaceholder(PLAN_LINK), portal?.url ?? "no portal"),
    );
    expect(await h.ambaron.billing.sealedPortal(customerId)).toBeDefined();
  });

  it("makes a returning buyer's checkout for the provider customer they are bound to", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const a = await buyer(h);
    const ids = stripeIds();
    await h.ambaron.billing.sealedCheckout(a.customerId, "first");
    expect(fake(h).checkouts.at(-1)?.providerCustomerId).toBeUndefined();
    await deliver(h, paidCheckout(a.customerId, ids));
    await h.ambaron.billing.sealedCheckout(a.customerId, "again");
    expect(fake(h).checkouts.at(-1)?.providerCustomerId).toBe(ids.cus);
  });
});

describe("a delivery that fails a check", () => {
  it("gets one fixed 400 for a bad signature, an old timestamp, no header or a body of 2 MB, and reaches nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ingest = vi.spyOn(h.ambaron.router, "ingest");
    const events = await eventCount(h);
    const event = paidCheckout(customerId, stripeIds());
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
    for (const stranger of [randomUUID(), "not-an-id", null]) {
      const answer = await deliver(h, paidCheckout(stranger, stripeIds()));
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
