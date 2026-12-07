// The payment provider's webhook and what a change of plan does (docs/billing.md, rules 1, 6,
// 7, 8 and 12). Deliveries are signed by the stand-in exactly as Stripe signs them, and go
// through the same route and checks as Stripe's would.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { FakePayments } from "../src/billing/payments.js";
import {
  Billing,
  type BillingDeps,
  RECONCILE_AGAIN_MINUTES,
  RECONCILE_BATCH,
  RECONCILE_FIRST_MINUTES,
} from "../src/billing/service.js";
import { storedStatusMeaning } from "../src/billing/status.js";
import { applyPlanChange, planTextKey, startLookup } from "../src/billing/store.js";
import { CUSTOMER_METADATA_KEY } from "../src/billing/stripe.js";
import { backToFreeText, nowPaidText } from "../src/billing/wording.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { passes } from "../src/db/schema/pass.js";
import { actions, billingAccounts, customers, events, webAccounts } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { STALE_CLAIM_MINUTES } from "../src/events/router.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";
import { activeSearch } from "./watch-mail-fixtures.js";

/** The fixed texts about a change of plan, under the default settings every harness here has. */
const DEFAULTS = loadConfig({} as NodeJS.ProcessEnv);
const NOW_PAID_TEXT = nowPaidText("owner_small");
// These buyers keep no search, and the harness wires no email: the text is its first sentence.
const BACK_TO_FREE_TEXT = backToFreeText(DEFAULTS, {
  active: 0,
  paused: 0,
  running: 0,
  alertsBy: "none",
  stillTexts: undefined,
  ended: true,
});
// Stripe stopped retrying a failed payment: the subscription is open, so the text says only Free.
const FREE_NOT_ENDED_TEXT = backToFreeText(DEFAULTS, {
  active: 0,
  paused: 0,
  running: 0,
  alertsBy: "none",
  stillTexts: undefined,
  ended: false,
});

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
 * A provider customer and two of its subscriptions, made up and bound to nobody: a provider
 * customer belongs to one buyer.
 */
function stripeIds(): { cus: string; sub: string; oldSub: string } {
  const tail = randomUUID().replaceAll("-", "").slice(0, 16);
  return { cus: `cus_${tail}`, sub: `sub_${tail}`, oldSub: `sub_old${tail}` };
}

/**
 * The buyer's provider customer, made and bound as it is before any checkout link, and two
 * subscriptions of this test's own on it.
 */
async function boundIds(
  h: Harness,
  customerId: string,
): Promise<{ cus: string; sub: string; oldSub: string }> {
  const cus = await h.ambaron.billing.providerCustomerFor(customerId);
  return { ...stripeIds(), cus };
}

const eventId = () => `evt_${randomUUID().replaceAll("-", "")}`;

/** A paid checkout. `customerId` is the client reference we set, which nothing reads back. */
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

const paid = (sub: string) => ({
  plan: "owner_small" as const,
  providerSubscriptionId: sub,
  status: "active" as const,
});
/** A renewal whose payment failed while Stripe retries it: the plan stays on. */
const retrying = (sub: string) => ({
  plan: "owner_small" as const,
  providerSubscriptionId: sub,
  status: "past_due" as const,
});
const free = (sub: string, status: string) => ({
  plan: "free" as const,
  providerSubscriptionId: sub,
  status,
});

// Each delivery is only a prompt: the plan applied is what the stand-in says when asked, so
// each test tells it first, as Stripe would answer by then.
describe("a verified delivery that changes a plan", () => {
  it("moves the buyer to the paid plan as the owner, keeps the provider's ids and texts the fixed words, with no model run", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    fake(h).present.set(ids.cus, paid(ids.sub));
    const asked = h.model.requests.length;

    const answer = await deliver(h, paidCheckout(customerId, ids));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ status: "received" });
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      planChangedAt: h.clock.now(),
      ids: {
        // The adapter in use: the stand-in, which signs its deliveries as Stripe does.
        provider: "stand-in",
        providerCustomerId: ids.cus,
        providerSubscriptionId: ids.sub,
        status: "active",
        reconcileDueAt: null,
      },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
    expect(h.model.requests).toHaveLength(asked);
  });

  it("moves the buyer to the plan the subscription's price is for, and welcomes them by its name", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    fake(h).present.set(ids.cus, { ...paid(ids.sub), plan: "owner_household", term: "year" });
    await deliver(h, paidCheckout(customerId, ids));
    expect((await account(h, customerId)).plan).toBe("owner_household");
    expect(h.messaging.bodies(phone)).toEqual(["hi", nowPaidText("owner_household")]);
    expect(nowPaidText("owner_household")).not.toBe(NOW_PAID_TEXT);
  });

  it("changes the plan once and texts once when the same delivery comes again", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    fake(h).present.set(ids.cus, paid(ids.sub));
    const event = paidCheckout(customerId, ids);
    expect((await deliver(h, event)).status).toBe(200);
    const changedAt = (await account(h, customerId)).planChangedAt;
    h.clock.advanceMinutes(1);
    const again = await deliver(h, event);
    expect(await again.json()).toEqual({ status: "received" });
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      planChangedAt: changedAt,
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });

  it("sends nothing for a second event when the plan is the one it already has", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    fake(h).present.set(ids.cus, paid(ids.sub));
    await deliver(h, paidCheckout(customerId, ids));
    // Stripe sends both on a new subscription.
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
    expect((await account(h, customerId)).plan).toBe("owner_small");
  });

  it("asks for a checkout not yet paid and for a delayed payment that settles later, so a buyer who paid is not left on free", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    const present = fake(h).present;
    // A delayed payment method: the checkout completes unpaid, and the provider says so.
    present.set(ids.cus, { plan: "free", providerSubscriptionId: ids.sub, status: "incomplete" });
    const unpaid = paidCheckout(customerId, ids);
    unpaid.data.object.payment_status = "unpaid";
    expect(await (await deliver(h, unpaid)).json()).toEqual({ status: "received" });
    expect(fake(h).presentAsked).toEqual([ids.cus]);
    expect((await account(h, customerId)).plan).toBe("free");
    // It settles.
    present.set(ids.cus, paid(ids.sub));
    const settled = {
      id: eventId(),
      type: "checkout.session.async_payment_succeeded",
      data: { object: { ...unpaid.data.object, payment_status: "paid" } },
    };
    expect(await (await deliver(h, settled)).json()).toEqual({ status: "received" });
    expect((await account(h, customerId)).plan).toBe("owner_small");
    // An invoice paid, and one that failed, are prompts as well; the provider's answer decides.
    // A renewal that failed while Stripe retries it keeps the plan, and texts nothing.
    present.set(ids.cus, retrying(ids.sub));
    const invoice = (type: string) => ({
      id: eventId(),
      type,
      data: { object: { id: "in_test1", customer: ids.cus, subscription: ids.sub } },
    });
    await deliver(h, invoice("invoice.payment_failed"));
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      ids: { status: "past_due" },
    });
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, invoice("invoice.paid"));
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      ids: { status: "active" },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });

  it("keeps the plan with no text while Stripe retries a failed payment, and texts nothing when it goes through", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    const present = fake(h).present;
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, paidCheckout(customerId, ids));
    const changedAt = (await account(h, customerId)).planChangedAt;
    h.clock.advanceMinutes(1);
    // active to past_due: still paid, the stored state says the payment is being retried.
    present.set(ids.cus, retrying(ids.sub));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.updated", "past_due", ids),
    );
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      planChangedAt: changedAt,
      ids: { status: "past_due" },
    });
    expect((await h.ambaron.billing.planBilling(customerId)).status).toBe("past_due");
    expect(
      storedStatusMeaning((await h.ambaron.billing.planBilling(customerId)).status).owedWithoutPlan,
    ).toBe(false);
    // past_due to active (a retry or a new card went through): nothing changes, and no second
    // welcome.
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      planChangedAt: changedAt,
      ids: { status: "active" },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });

  for (const [status, type] of [
    ["canceled", "customer.subscription.deleted"],
    ["unpaid", "customer.subscription.updated"],
    // Stripe sends an update with a pause too; the route reads no event of its own for it.
    ["paused", "customer.subscription.updated"],
  ] as const) {
    it(`moves a buyer whose payment Stripe was retrying to free when it becomes ${status}, with the one back-to-free text`, async () => {
      const h = harness(database, { script: replyOnce("hi") });
      const { phone, customerId } = await buyer(h);
      const ids = await boundIds(h, customerId);
      const present = fake(h).present;
      present.set(ids.cus, paid(ids.sub));
      await deliver(h, paidCheckout(customerId, ids));
      present.set(ids.cus, retrying(ids.sub));
      await deliver(
        h,
        subscriptionEvent(customerId, "customer.subscription.updated", "past_due", ids),
      );
      expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
      // Stripe gave up, by the dashboard's setting.
      present.set(ids.cus, free(ids.sub, status));
      const event = subscriptionEvent(customerId, type, status, ids);
      await deliver(h, event);
      expect(await account(h, customerId)).toMatchObject({ plan: "free", ids: { status } });
      expect(
        storedStatusMeaning((await h.ambaron.billing.planBilling(customerId)).status)
          .owedWithoutPlan,
      ).toBe(status === "unpaid");
      // Once, however often it is said.
      h.clock.advanceMinutes(1);
      await deliver(h, event);
      await deliver(h, subscriptionEvent(customerId, type, status, ids));
      expect(h.messaging.bodies(phone)).toEqual([
        "hi",
        NOW_PAID_TEXT,
        status === "canceled" ? BACK_TO_FREE_TEXT : FREE_NOT_ENDED_TEXT,
      ]);
    });
  }

  it("says in the back-to-free text what goes on, from the buyer's searches and address as stored then", async () => {
    const h = harness(database, { script: replyOnce("hi"), env: { BUYER_MAIL: "stand-in" } });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    const present = fake(h).present;
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, paidCheckout(customerId, ids));
    // Two running searches and a paused one, and an address the web account proved.
    await activeSearch(h.ambaron.db, customerId);
    await activeSearch(h.ambaron.db, customerId);
    await activeSearch(h.ambaron.db, customerId, { status: "paused" });
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(webAccounts).values({
        provedEmail: "ends@example.test",
        provedEmailKey: "ends@example.test",
        emailProvedAt: new Date(),
        customerId,
      }),
    );
    present.set(ids.cus, free(ids.sub, "canceled"));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids),
    );
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      "Your plan has ended, so you're on Free, which doesn't include texting. Your first search keeps running once a day, with alerts by email. Your other searches are saved for when you choose a plan again on your account page.",
    );
  });

  it("promises no email alerts for a search whose emails the buyer stopped, and says a live pass still texts", async () => {
    const h = harness(database, { script: replyOnce("hi"), env: { BUYER_MAIL: "stand-in" } });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    const present = fake(h).present;
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, paidCheckout(customerId, ids));
    // The oldest search, the one Free would run, had its emails stopped; a newer one did not.
    await activeSearch(h.ambaron.db, customerId, {
      createdAt: new Date(Date.now() - 86_400_000),
      mailOffAt: new Date(),
    });
    await activeSearch(h.ambaron.db, customerId);
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(webAccounts).values({
        provedEmail: "stopped@example.test",
        provedEmailKey: "stopped@example.test",
        emailProvedAt: new Date(),
        customerId,
      }),
    );
    present.set(ids.cus, free(ids.sub, "canceled"));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids),
    );
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      "Your plan has ended, so you're on Free, which doesn't include texting. Your searches are saved for when you choose a plan again on your account page.",
    );

    // Paid again, with a live Buying Pass this time: the pass still lets them text, so their
    // alerts go by text, and the oldest search runs whatever its emails.
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(passes).values({
        customerId,
        provider: "stand-in",
        providerSessionId: `cs_test_${randomUUID().replaceAll("-", "")}`,
        offeredAt: new Date(),
        status: "live",
        boughtAt: sql`now()`,
        startsAt: sql`now()`,
        endsAt: sql`now() + interval '1 day'`,
        amountPaidCents: 0,
      }),
    );
    present.set(ids.cus, free(ids.sub, "canceled"));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids),
    );
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      "Your plan has ended, so you're on Free. Your Buying Pass still lets you text me. Your first search keeps running once a day, with alerts by text. Your other search is saved for when you choose a plan again on your account page.",
    );
  });

  it("moves a paying buyer back to free when the subscription ends or stops being paid, and texts each change once", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    const present = fake(h).present;
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, paidCheckout(customerId, ids));
    present.set(ids.cus, free(ids.sub, "unpaid"));
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "unpaid", ids));
    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      ids: { status: "unpaid" },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT, FREE_NOT_ENDED_TEXT]);
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    present.set(ids.cus, free(ids.sub, "canceled"));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids),
    );
    expect((await account(h, customerId)).plan).toBe("free");
    expect(h.messaging.bodies(phone)).toEqual([
      "hi",
      NOW_PAID_TEXT,
      FREE_NOT_ENDED_TEXT,
      NOW_PAID_TEXT,
      BACK_TO_FREE_TEXT,
    ]);
  });
});

describe("the plan follows what the provider says now, not the order deliveries arrive in", () => {
  it("ends a buyer on free when a late word that a replaced subscription is active comes before the cancellation of the real one", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    const [subA, subB] = [ids.oldSub, ids.sub];
    const present = fake(h).present;
    present.set(ids.cus, paid(subA));
    await deliver(h, paidCheckout(customerId, { cus: ids.cus, sub: subA }));
    expect((await account(h, customerId)).plan).toBe("owner_small");

    // A ends and B takes its place.
    present.set(ids.cus, paid(subB));
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids, subA),
    );
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.updated", "active", ids, subB),
    );
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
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
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT, BACK_TO_FREE_TEXT]);
    expect(fake(h).presentAsked.every((asked) => asked === ids.cus)).toBe(true);
    expect(fake(h).presentAsked).toHaveLength(5);
  });

  it("keeps a buyer on free when a late active comes after a newer unpaid, and moves them when the provider says so", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    const present = fake(h).present;
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, paidCheckout(customerId, ids));
    present.set(ids.cus, free(ids.sub, "unpaid"));
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "unpaid", ids));
    expect((await account(h, customerId)).plan).toBe("free");
    // Sent before the unpaid, delivered after it.
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      ids: { status: "unpaid" },
    });
    // The card is fixed: whichever event comes next, the provider's answer is what counts.
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "unpaid", ids));
    expect((await account(h, customerId)).plan).toBe("owner_small");
    expect(h.messaging.bodies(phone)).toEqual([
      "hi",
      NOW_PAID_TEXT,
      FREE_NOT_ENDED_TEXT,
      NOW_PAID_TEXT,
    ]);
  });
});

describe("when the provider cannot be asked", () => {
  const DOWN_LINE =
    "billing: the provider's present state could not be read, so the buyer's plan is to be asked for again";

  /** The keys of the buyer's texts: Ambaron's reply to their first text, and any plan text. */
  async function planText(h: Harness, customerId: string) {
    return systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ key: actions.idempotencyKey })
        .from(actions)
        .where(and(eq(actions.customerId, customerId), eq(actions.kind, "message.send"))),
    );
  }

  it("leaves the plan as it was for an event that would give a plan, marks the buyer to be asked again, and finishes the event", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    fake(h).present.set(ids.cus, paid(ids.sub));
    fake(h).failing = true;
    const warned = vi.spyOn(console, "warn");
    const answer = await deliver(h, paidCheckout(customerId, ids));
    expect(await answer.json()).toEqual({ status: "received" });
    const due = new Date(h.clock.now().getTime() + RECONCILE_FIRST_MINUTES * 60_000);
    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      planChangedAt: null,
      ids: { providerSubscriptionId: null, status: "none", reconcileDueAt: due },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi"]);
    expect(warned).toHaveBeenCalledWith(DOWN_LINE);
    warned.mockRestore();
    const [stored] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ status: events.status }).from(events).where(eq(events.type, "billing.changed")),
    );
    expect(stored?.status).toBe("done");
    // A second failure later keeps the earlier time.
    h.clock.advanceMinutes(2);
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    expect((await account(h, customerId)).ids?.reconcileDueAt).toEqual(due);
  });

  it("applies the provider's answer from housekeeping once it is back, texts once, and ends the ask", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    fake(h).present.set(ids.cus, paid(ids.sub));
    fake(h).failing = true;
    await deliver(h, paidCheckout(customerId, ids));
    fake(h).failing = false;
    // Not yet due: nothing is asked.
    const asked = fake(h).presentAsked.length;
    expect((await h.ambaron.housekeeping()).plans).toEqual({ asked: 0, applied: 0, postponed: 0 });
    expect(fake(h).presentAsked).toHaveLength(asked);

    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);
    const said = vi.spyOn(console, "info");
    expect((await h.ambaron.housekeeping()).plans).toEqual({ asked: 1, applied: 1, postponed: 0 });
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      ids: { providerSubscriptionId: ids.sub, status: "active", reconcileDueAt: null },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
    expect(said).toHaveBeenCalledWith(
      `billing: a buyer's plan was asked for again and the provider's answer applied (customer ${customerId})`,
    );
    said.mockRestore();
    // The text is keyed from the change itself, so the event path would have made the same one.
    expect(await planText(h, customerId)).toContainEqual({
      key: planTextKey(customerId, "free", null),
    });

    // Done: the next pass asks nothing, and a later event that says the same sends nothing.
    h.clock.advanceMinutes(RECONCILE_AGAIN_MINUTES);
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 0, applied: 0, postponed: 0 });
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });

  it("tells onProgress once for each buyer it asks about, answered or not, and a sign that throws changes nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const deps = (h.ambaron.billing as unknown as { deps: BillingDeps }).deps;
    const onProgress = vi.fn(() => {
      throw new Error("a sign that fails");
    });
    const billing = new Billing({ ...deps, onProgress });
    const quiet = [
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "info").mockImplementation(() => {}),
    ];
    onTestFinished(() => {
      for (const spy of quiet) {
        spy.mockRestore();
      }
    });
    const buyers = [await buyer(h), await buyer(h)];
    const bound = [];
    for (const { customerId } of buyers) {
      const ids = await boundIds(h, customerId);
      fake(h).present.set(ids.cus, paid(ids.sub));
      bound.push({ customerId, ids });
    }
    fake(h).failing = true;
    for (const { customerId, ids } of bound) {
      await deliver(h, paidCheckout(customerId, ids));
    }
    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);
    // Still down: both are asked about and put off.
    expect(await billing.reconcile()).toEqual({ asked: 2, applied: 0, postponed: 2 });
    expect(onProgress).toHaveBeenCalledTimes(2);
    // Back: both are applied.
    fake(h).failing = false;
    h.clock.advanceMinutes(RECONCILE_AGAIN_MINUTES);
    expect(await billing.reconcile()).toEqual({ asked: 2, applied: 2, postponed: 0 });
    expect(onProgress).toHaveBeenCalledTimes(4);
    for (const { phone, customerId } of buyers) {
      expect((await account(h, customerId)).plan).toBe("owner_small");
      expect(h.messaging.bodies(phone).at(-1)).toBe(NOW_PAID_TEXT);
    }
  });

  it("puts the ask off by a fixed interval while the provider stays down, and changes nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    fake(h).present.set(ids.cus, paid(ids.sub));
    fake(h).failing = true;
    await deliver(h, paidCheckout(customerId, ids));
    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);
    const warned = vi.spyOn(console, "warn");
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 1, applied: 0, postponed: 1 });
    const later = new Date(h.clock.now().getTime() + RECONCILE_AGAIN_MINUTES * 60_000);
    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      ids: { status: "none", reconcileDueAt: later },
    });
    // Fixed words, with our own id for the buyer and nothing of the provider's.
    const lines = warned.mock.calls.map((call) => String(call[0]));
    expect(lines).toEqual([
      `billing: a buyer's plan could not be asked for again, so it is asked again later (customer ${customerId})`,
    ]);
    expect(lines[0]).not.toContain(ids.cus);
    warned.mockRestore();
    // Not due again until then.
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 0, applied: 0, postponed: 0 });
    h.clock.advanceMinutes(RECONCILE_AGAIN_MINUTES);
    fake(h).failing = false;
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 1, applied: 1, postponed: 0 });
    expect((await account(h, customerId)).plan).toBe("owner_small");
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });

  it("ends the ask when an event's own ask succeeds first", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    fake(h).present.set(ids.cus, paid(ids.sub));
    fake(h).failing = true;
    await deliver(h, paidCheckout(customerId, ids));
    fake(h).failing = false;
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    expect((await account(h, customerId)).ids?.reconcileDueAt).toBeNull();
    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 0, applied: 0, postponed: 0 });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });

  it("does not let a late 'active' for subscription A replace the current B, and ends on the provider's answer", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    const [subA, subB] = [ids.oldSub, ids.sub];
    const present = fake(h).present;
    present.set(ids.cus, paid(subB));
    await deliver(h, paidCheckout(customerId, { cus: ids.cus, sub: subB }));
    expect((await account(h, customerId)).ids).toMatchObject({ providerSubscriptionId: subB });

    // The provider goes down. A retry from days ago says A is active, then B is cancelled.
    fake(h).failing = true;
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.updated", "active", ids, subA),
    );
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids, subB),
    );
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      ids: { providerSubscriptionId: subB, status: "active" },
    });
    // Back, and saying B was cancelled.
    fake(h).failing = false;
    present.set(ids.cus, free(subB, "canceled"));
    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 1, applied: 1, postponed: 0 });
    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      ids: { providerSubscriptionId: subB, status: "canceled", reconcileDueAt: null },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT, BACK_TO_FREE_TEXT]);
  });

  it("runs last in housekeeping, at most five buyers a pass, and a pass that fails is run again by the next", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const owed: string[] = [];
    for (let at = 0; at < RECONCILE_BATCH + 1; at += 1) {
      const { customerId } = await buyer(h);
      const ids = await boundIds(h, customerId);
      fake(h).present.set(ids.cus, paid(ids.sub));
      fake(h).failing = true;
      await deliver(h, paidCheckout(customerId, ids));
      fake(h).failing = false;
      owed.push(customerId);
    }
    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);

    // The first pass fails outright: the rest of housekeeping is done, and nothing changed.
    const reconcile = vi.spyOn(h.ambaron.billing, "reconcile");
    reconcile.mockRejectedValueOnce(new Error("the pass failed"));
    const requeue = vi.spyOn(h.ambaron.router, "requeueStale");
    const sweep = vi.spyOn(h.ambaron.outbox, "sweepApproved");
    const listings = vi.spyOn(h.ambaron.listingSweep, "run");
    const failed = vi.spyOn(console, "error");
    expect((await h.ambaron.housekeeping()).plans).toEqual({ asked: 0, applied: 0, postponed: 0 });
    expect(failed).toHaveBeenCalledWith(
      "billing: the pass that asks the payment provider again failed, and the next housekeeping runs it again (Error)",
    );
    failed.mockRestore();
    // After the sweeps, the requeue and the rest: last.
    const last = reconcile.mock.invocationCallOrder[0] ?? 0;
    for (const before of [requeue, sweep, listings]) {
      expect(before.mock.invocationCallOrder[0]).toBeLessThan(last);
    }

    // The next housekeeping runs it again: five buyers, then the one left.
    expect((await h.ambaron.housekeeping()).plans).toEqual({
      asked: RECONCILE_BATCH,
      applied: RECONCILE_BATCH,
      postponed: 0,
    });
    expect((await h.ambaron.housekeeping()).plans).toEqual({ asked: 1, applied: 1, postponed: 0 });
    for (const customerId of owed) {
      expect((await account(h, customerId)).plan).toBe("owner_small");
    }
  });

  it("does not drop a paying buyer to free on a late 'past_due' for a subscription that recovered", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    fake(h).present.set(ids.cus, paid(ids.sub));
    await deliver(h, paidCheckout(customerId, ids));
    fake(h).failing = true;
    await deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.updated", "past_due", ids),
    );
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      ids: { status: "active" },
    });
    fake(h).failing = false;
    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 1, applied: 1, postponed: 0 });
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      ids: { status: "active", reconcileDueAt: null },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });
});

describe("one rule for every ask: the latest ask wins, and an ask that did not finish is owed", () => {
  /**
   * The next ask of the stand-in reads what it says at that moment and then waits, until the
   * test lets it answer. Later asks answer at once.
   */
  function holdNextAsk(h: Harness): { inside: Promise<void>; release: () => void } {
    const payments = fake(h);
    const real = payments.presentState.bind(payments);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    vi.spyOn(payments, "presentState").mockImplementationOnce(async (input) => {
      const answer = await real(input);
      entered();
      await gate;
      return answer;
    });
    return { inside, release };
  }

  async function eventIdOf(h: Harness, externalId: string): Promise<string> {
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: events.id })
        .from(events)
        .where(eq(sql`${events.payload}->>'externalId'`, externalId)),
    );
    if (!row) {
      throw new Error("the delivery should have stored an event");
    }
    return row.id;
  }

  async function eventStatus(h: Harness, id: string): Promise<string | undefined> {
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ status: events.status }).from(events).where(eq(events.id, id)),
    );
    return row?.status;
  }

  /** Tries the buyer's waiting event again until the runner gives up on it. */
  async function failUntilDropped(h: Harness, customerId: string, id: string): Promise<void> {
    for (let tries = 0; tries < 5 && (await eventStatus(h, id)) !== "dropped"; tries += 1) {
      h.clock.advanceMinutes(1);
      await h.ambaron.runner.processWaiting(customerId).catch(() => undefined);
    }
    expect(await eventStatus(h, id)).toBe("dropped");
  }

  it("drops the older answer of a worker that stalled past its hold, and ends on what the provider says last", async () => {
    const h = harness(database, { script: replyOnce("hi"), queueMode: "manual" });
    const phone = newPhone();
    await h.text(phone, "hello");
    await h.ambaron.inlineQueue?.drain();
    const { customerId } = await h.scopeFor(phone);
    const ids = await boundIds(h, customerId);
    const present = fake(h).present;
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, paidCheckout(customerId, ids));
    await h.ambaron.inlineQueue?.drain();
    expect((await account(h, customerId)).plan).toBe("owner_small");

    // The cancellation's first worker reads the paid plan just before the provider changes, and stalls.
    const cancel = subscriptionEvent(customerId, "customer.subscription.deleted", "canceled", ids);
    await deliver(h, cancel);
    const id = await eventIdOf(h, cancel.id);
    const held = holdNextAsk(h);
    const first = h.ambaron.runner.processEvent(id);
    await held.inside;
    // Past its hold, a second worker takes the event over and reads the cancellation.
    h.clock.advanceMinutes(STALE_CLAIM_MINUTES + 1);
    present.set(ids.cus, free(ids.sub, "canceled"));
    await h.ambaron.runner.processEvent(id);
    expect((await account(h, customerId)).plan).toBe("free");
    // The first resumes with its older paid plan: dropped, and the event stays the second's.
    held.release();
    await first;
    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      ids: { status: "canceled", reconcileDueAt: null },
    });
    expect(await eventStatus(h, id)).toBe("done");
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT, BACK_TO_FREE_TEXT]);
  });

  it("drops a webhook's older answer when housekeeping asked later, and leaves nothing it should not", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    const present = fake(h).present;
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, paidCheckout(customerId, ids));

    // The webhook's ask reads the paid plan and pauses; meanwhile the pass reads the cancellation.
    const held = holdNextAsk(h);
    const delivered = deliver(
      h,
      subscriptionEvent(customerId, "customer.subscription.updated", "active", ids),
    );
    await held.inside;
    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);
    present.set(ids.cus, free(ids.sub, "canceled"));
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 1, applied: 1, postponed: 0 });
    held.release();
    expect(await (await delivered).json()).toEqual({ status: "received" });

    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      ids: { status: "canceled", reconcileDueAt: null },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT, BACK_TO_FREE_TEXT]);
    h.clock.advanceMinutes(RECONCILE_AGAIN_MINUTES);
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 0, applied: 0, postponed: 0 });
  });

  it("leaves the later ask's answer when the pass and an event ask together", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    const present = fake(h).present;
    present.set(ids.cus, { plan: "free", providerSubscriptionId: null, status: "none" });
    fake(h).failing = true;
    await deliver(h, paidCheckout(customerId, ids));
    fake(h).failing = false;
    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);

    // The pass asks first and reads "free"; the payment lands, and its event asks after.
    const held = holdNextAsk(h);
    const pass = h.ambaron.billing.reconcile();
    await held.inside;
    present.set(ids.cus, paid(ids.sub));
    await deliver(h, subscriptionEvent(customerId, "customer.subscription.updated", "active", ids));
    expect((await account(h, customerId)).plan).toBe("owner_small");
    held.release();
    expect(await pass).toEqual({ asked: 1, applied: 0, postponed: 0 });

    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      ids: { status: "active", reconcileDueAt: null },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });

  it("applies nothing and clears nothing for an answer whose ask has been passed by a later one", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    const target = { customerId, provider: fake(h).name, providerCustomerId: ids.cus };
    const due = new Date(h.clock.now().getTime() + RECONCILE_FIRST_MINUTES * 60_000);
    const older = await startLookup(h.ambaron.db, { ...target, due });
    const later = await startLookup(h.ambaron.db, { ...target, due });
    expect(older).toBeDefined();
    expect(later).toBe((older ?? 0) + 1);
    const conversationId = await customerScope(h.ambaron.db, customerId).run((tx) =>
      ensureCustomerConversation(tx, customerId),
    );
    const answer = (lookupSeq: number) =>
      applyPlanChange(h.ambaron.db, h.ambaron.outbox, {
        ...target,
        present: { ...paid(ids.sub), term: "quarter", endsAtPeriodEnd: false, periodEndsAt: null },
        lookupSeq,
        conversationId,
        settings: DEFAULTS,
        now: h.clock.now(),
      });

    expect(await answer(older ?? 0)).toEqual({ applied: false, text: undefined });
    expect(await account(h, customerId)).toMatchObject({
      plan: "free",
      ids: { providerSubscriptionId: null, status: "none", reconcileDueAt: due },
    });
    expect((await answer(later ?? 0)).applied).toBe(true);
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      ids: { providerSubscriptionId: ids.sub, reconcileDueAt: null },
    });
    // An ask for a provider customer the buyer is not bound to is never started.
    expect(
      await startLookup(h.ambaron.db, { ...target, providerCustomerId: "cus_someoneElse1", due }),
    ).toBeUndefined();
  });

  it("puts right a delivery whose event failed every time after the provider was answered", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    fake(h).present.set(ids.cus, paid(ids.sub));
    // The plan-and-notice transaction fails on every try.
    const record = vi
      .spyOn(h.ambaron.outbox, "record")
      .mockRejectedValue(new Error("the plan's write failed"));
    const event = paidCheckout(customerId, ids);
    expect(await (await deliver(h, event)).json()).toEqual({ status: "received" });
    await failUntilDropped(h, customerId, await eventIdOf(h, event.id));
    record.mockRestore();
    expect(fake(h).presentAsked.length).toBeGreaterThanOrEqual(3);
    expect((await account(h, customerId)).plan).toBe("free");

    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 1, applied: 1, postponed: 0 });
    expect(await account(h, customerId)).toMatchObject({
      plan: "owner_small",
      ids: { status: "active", reconcileDueAt: null },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });

  it("puts right a delivery whose event failed before it could ask, from the mark the webhook left", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    fake(h).present.set(ids.cus, paid(ids.sub));
    const apply = vi
      .spyOn(h.ambaron.billing, "apply")
      .mockRejectedValue(new Error("the conversation could not be prepared"));
    const event = paidCheckout(customerId, ids);
    expect(await (await deliver(h, event)).json()).toEqual({ status: "received" });
    // Owed from the moment the delivery was matched to its buyer.
    const owed = new Date(h.clock.now().getTime() + RECONCILE_FIRST_MINUTES * 60_000);
    expect((await account(h, customerId)).ids?.reconcileDueAt).toEqual(owed);
    await failUntilDropped(h, customerId, await eventIdOf(h, event.id));
    apply.mockRestore();
    expect(fake(h).presentAsked).toEqual([]);

    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 1, applied: 1, postponed: 0 });
    expect((await account(h, customerId)).plan).toBe("owner_small");
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });
});

describe("which buyer a delivery is about", () => {
  const paidNow = (sub: string) => ({
    plan: "owner_small" as const,
    providerSubscriptionId: sub,
    status: "active",
  });

  it("is the buyer its provider customer is bound to, whatever the delivery's client reference or metadata say", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const a = await buyer(h);
    const b = await buyer(h);
    const ids = await boundIds(h, a.customerId);
    const present = fake(h).present;
    present.set(ids.cus, paidNow(ids.sub));

    // Signed, and naming buyer B, but for buyer A's customer at the provider: about A.
    for (const event of [
      paidCheckout(b.customerId, ids),
      subscriptionEvent(b.customerId, "customer.subscription.updated", "active", ids),
      subscriptionEvent("not-an-id", "customer.subscription.updated", "active", ids),
    ]) {
      const answer = await deliver(h, event);
      expect(await answer.json()).toEqual({ status: "received" });
    }
    expect((await account(h, a.customerId)).plan).toBe("owner_small");
    // A cancellation whose metadata names another buyer still ends the bound buyer's plan.
    present.set(ids.cus, { plan: "free", providerSubscriptionId: ids.sub, status: "canceled" });
    await deliver(
      h,
      subscriptionEvent(b.customerId, "customer.subscription.deleted", "canceled", ids),
    );
    expect(await account(h, a.customerId)).toMatchObject({
      plan: "free",
      ids: { providerCustomerId: ids.cus, status: "canceled" },
    });
    expect(h.messaging.bodies(a.phone)).toEqual(["hi", NOW_PAID_TEXT, BACK_TO_FREE_TEXT]);
    expect(await account(h, b.customerId)).toMatchObject({ plan: "free", ids: undefined });
    expect(h.messaging.bodies(b.phone)).toEqual(["hi"]);
  });

  it("changes nothing for a signed event whose provider customer is bound to nobody, whoever it names", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const a = await buyer(h);
    const unbound = stripeIds();
    fake(h).present.set(unbound.cus, paidNow(unbound.sub));
    const stored = await eventCount(h);
    const said = vi.spyOn(console, "info");

    for (const event of [
      subscriptionEvent(a.customerId, "customer.subscription.updated", "active", unbound),
      paidCheckout(a.customerId, unbound),
      subscriptionEvent(undefined, "customer.subscription.updated", "active", unbound),
    ]) {
      const answer = await deliver(h, event);
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ status: "ignored" });
    }
    expect(await eventCount(h)).toBe(stored);
    expect(await account(h, a.customerId)).toMatchObject({ plan: "free", ids: undefined });
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(billingAccounts).where(eq(billingAccounts.providerCustomerId, unbound.cus)),
    );
    expect(rows).toEqual([]);
    expect(h.messaging.bodies(a.phone)).toEqual(["hi"]);
    // Logged in fixed words, with no id of anyone's.
    const lines = said.mock.calls.map((call) => String(call[0]));
    expect(lines).toContain(
      "stripe: plan event unknown: an event for a provider customer that no buyer of ours is bound to",
    );
    for (const line of lines) {
      for (const id of [a.customerId, unbound.cus, unbound.sub]) {
        expect(line).not.toContain(id);
      }
    }
    said.mockRestore();
  });

  it("makes every checkout for one buyer for one provider customer, asked for once", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const a = await buyer(h);
    // The stand-in's customer for this buyer has no subscription, as the account page asks first.
    fake(h).present.set(FakePayments.customerIdFor(a.customerId), {
      plan: "free",
      providerSubscriptionId: null,
      status: "none",
    });
    const first = await h.ambaron.billing.planCheckout(a.customerId, "owner_small", "quarter");
    const again = await h.ambaron.billing.planCheckout(a.customerId, "owner_small", "quarter");
    const bound = (await account(h, a.customerId)).ids?.providerCustomerId;
    expect(bound).toBe(FakePayments.customerIdFor(a.customerId));
    // The second press is answered with the first's checkout, still payable: one payable
    // checkout a buyer.
    expect(fake(h).checkouts.map((made) => made.providerCustomerId)).toEqual([bound]);
    expect(first.kind).toBe("page");
    expect(again).toEqual(first);
    expect(fake(h).customersAsked).toHaveLength(1);
    // A payment on it lands on the buyer.
    fake(h).present.set(bound ?? "", paidNow("sub_paid1"));
    await deliver(h, paidCheckout(null, { cus: bound ?? "", sub: "sub_paid1" }));
    expect((await account(h, a.customerId)).plan).toBe("owner_small");
  });

  it("keeps the first binding stored when two bindings are asked for at once, and leaves the spare unused", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const a = await buyer(h);
    // A provider that makes a new customer for each ask, and answers only once both asked:
    // both read that the buyer has none before either is stored.
    let made = 0;
    let bothAsked: () => void = () => {};
    const barrier = new Promise<void>((resolve) => {
      bothAsked = resolve;
    });
    vi.spyOn(fake(h), "ensureCustomer").mockImplementation(async () => {
      made += 1;
      const id = `cus_spare${made}`;
      if (made === 2) {
        bothAsked();
      }
      await barrier;
      return { providerCustomerId: id };
    });
    const both = await Promise.all([
      h.ambaron.billing.providerCustomerFor(a.customerId),
      h.ambaron.billing.providerCustomerFor(a.customerId),
    ]);
    expect(made).toBe(2);
    const bound = (await account(h, a.customerId)).ids?.providerCustomerId;
    expect(bound).toMatch(/^cus_spare[12]$/);
    // Both are answered with the one stored, so a checkout made after either is for it.
    expect(both).toEqual([bound, bound]);
    fake(h).present.set(bound ?? "", {
      plan: "free",
      providerSubscriptionId: null,
      status: "none",
    });
    expect(
      (await h.ambaron.billing.planCheckout(a.customerId, "owner_small", "quarter")).kind,
    ).toBe("page");
    expect(fake(h).checkouts.map((checkout) => checkout.providerCustomerId)).toEqual([bound]);
  });

  it("never binds two buyers to one provider customer", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const a = await buyer(h);
    const b = await buyer(h);
    const forA = await h.ambaron.billing.providerCustomerFor(a.customerId);
    const forB = await h.ambaron.billing.providerCustomerFor(b.customerId);
    expect(forA).not.toBe(forB);
    // A provider that hands a third buyer A's customer: refused, and no checkout is made.
    const c = await buyer(h);
    vi.spyOn(fake(h), "ensureCustomer").mockResolvedValue({ providerCustomerId: forA });
    const checkouts = fake(h).checkouts.length;
    await expect(h.ambaron.billing.providerCustomerFor(c.customerId)).rejects.toThrow(
      "the provider's customer is on record for another buyer",
    );
    expect(await h.ambaron.billing.planCheckout(c.customerId, "owner_small", "quarter")).toEqual({
      kind: "failed",
    });
    expect(fake(h).checkouts).toHaveLength(checkouts);
    expect((await account(h, c.customerId)).ids).toBeUndefined();
    expect((await account(h, a.customerId)).ids).toMatchObject({ providerCustomerId: forA });
  });

  it("holds the binding under the buyer's lock too, for an event raised by other means", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const a = await buyer(h);
    const b = await buyer(h);
    const ids = await boundIds(h, a.customerId);
    fake(h).present.set(ids.cus, paidNow(ids.sub));
    const warned = vi.spyOn(console, "warn");
    // Raised for B with A's provider customer, as no route of ours raises one.
    await h.ambaron.router.ingest({
      type: "billing.changed" as const,
      source: "billing" as const,
      externalId: eventId(),
      customerId: b.customerId,
      provider: "stand-in",
      providerCustomerId: ids.cus,
      providerSubscriptionId: ids.sub,
    });
    expect(await account(h, b.customerId)).toMatchObject({ plan: "free", ids: undefined });
    expect((await account(h, a.customerId)).plan).toBe("free");
    expect(h.messaging.bodies(b.phone)).toEqual(["hi"]);
    const line = warned.mock.calls
      .map((call) => String(call[0]))
      .find((said) => said.startsWith("billing: a plan event was refused"));
    expect(line).toMatch(
      /^billing: a plan event was refused: its provider customer is not the one bound to the buyer \(event [0-9a-f-]{36}\)$/,
    );
    warned.mockRestore();
    // Refused before the provider is asked, and nothing is owed for either buyer.
    expect(fake(h).presentAsked).toEqual([]);
    expect((await account(h, a.customerId)).ids).toMatchObject({ reconcileDueAt: null });
  });

  it("records the name of the adapter in use with the binding, so a buyer who paid through the stand-in has a plan to manage", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await buyer(h);
    const ids = await boundIds(h, customerId);
    fake(h).present.set(ids.cus, paidNow(ids.sub));
    await deliver(h, paidCheckout(customerId, ids));
    expect((await account(h, customerId)).ids).toMatchObject({
      provider: fake(h).name,
      providerCustomerId: ids.cus,
    });
    expect(await h.ambaron.billing.hasProviderCustomer(customerId)).toBe(true);
    expect(await h.ambaron.billing.planBilling(customerId)).toMatchObject({
      connected: true,
      hasProviderCustomer: true,
      status: "active",
    });
  });
});

describe("a delivery that fails a check", () => {
  it("gets one fixed 400 for a bad signature, an old timestamp, no header or a body of 2 MB, and reaches nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId } = await buyer(h);
    const ingest = vi.spyOn(h.ambaron.router, "ingest");
    const events = await eventCount(h);
    const event = paidCheckout(customerId, await boundIds(h, customerId));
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
    const other = await deliver(h, {
      id: "evt_x1",
      type: "charge.refunded",
      data: { object: {} },
    });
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
