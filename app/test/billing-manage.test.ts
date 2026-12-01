// Managing Plus on the account page (docs/billing.md, "Managing Plus on the account page"):
// cancel and keep, the checkout from the page, the card set-up and its card, and the provider's
// delivery about a set-up. Everything goes through the stand-in payment provider and PGlite;
// nothing reaches the network.

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakePayments, PaymentsError, type StandInPresent } from "../src/billing/payments.js";
import {
  ACCOUNT_CHECKOUT_RETURN,
  Billing,
  RECONCILE_FIRST_MINUTES,
} from "../src/billing/service.js";
import { backToFreeText, nowPlusText } from "../src/billing/wording.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { billingAccounts, customers } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

const DEFAULTS = loadConfig({} as NodeJS.ProcessEnv);
const NOW_PLUS_TEXT = nowPlusText(DEFAULTS);
const BACK_TO_FREE_TEXT = backToFreeText(DEFAULTS);
/** When the stand-in's paid period ends, unless a test says otherwise. */
const PERIOD_END = new Date("2026-12-28T15:00:00.000Z");

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await database.close();
});

function fake(h: Harness): FakePayments {
  if (!h.ambaron.fakePayments) {
    throw new Error("the harness should have the stand-in payment provider");
  }
  return h.ambaron.fakePayments;
}

/** A buyer who has texted once, bound to the stand-in's customer as before any checkout. */
async function boundBuyer(h: Harness): Promise<{ phone: string; customerId: string; cus: string }> {
  const phone = newPhone();
  await h.text(phone, "hello");
  const { customerId } = await h.scopeFor(phone);
  const cus = await h.ambaron.billing.providerCustomerFor(customerId);
  return { phone, customerId, cus };
}

/** A buyer the provider says is on Plus, renewing, with that already applied and texted. */
async function plusBuyer(
  h: Harness,
  sub = "sub_live1",
): Promise<{ phone: string; customerId: string; cus: string }> {
  const bought = await boundBuyer(h);
  fake(h).present.set(bought.cus, plusState(sub));
  expect(await h.ambaron.billing.refresh(bought.customerId)).toBe(true);
  expect(h.messaging.bodies(bought.phone)).toEqual(["hi", NOW_PLUS_TEXT]);
  return bought;
}

function plusState(sub: string, fields: Partial<StandInPresent> = {}): StandInPresent {
  return {
    plan: "plus",
    providerSubscriptionId: sub,
    status: "active",
    endsAtPeriodEnd: false,
    periodEndsAt: PERIOD_END,
    ...fields,
  };
}

async function stored(h: Harness, customerId: string) {
  return systemRun(h.ambaron.db, async (tx) => {
    const [customer] = await tx
      .select({ plan: customers.plan })
      .from(customers)
      .where(eq(customers.id, customerId));
    const [row] = await tx
      .select()
      .from(billingAccounts)
      .where(eq(billingAccounts.customerId, customerId));
    return { plan: customer?.plan, row };
  });
}

/** The same billing as the app's, over the same database and stand-in, with these changes. */
function billingWith(
  h: Harness,
  changes: { payments?: FakePayments | undefined; publishableKey?: string | undefined },
): Billing {
  return new Billing({
    db: h.ambaron.db,
    outbox: h.ambaron.outbox,
    vault: h.ambaron.vault,
    clock: h.clock,
    settings: DEFAULTS,
    payments: "payments" in changes ? changes.payments : fake(h),
    publishableKey: changes.publishableKey,
  });
}

const refusal = () => new PaymentsError("Stripe refused the request", { status: 400, code: 4 });

describe("cancelling Plus at the period's end, and keeping it", () => {
  it("sets the flag at the provider, stores both facts, and changes no plan and sends no text", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus } = await plusBuyer(h);
    expect(await h.ambaron.billing.planBilling(customerId)).toEqual({
      connected: true,
      hasProviderCustomer: true,
      status: "active",
      endsAtPeriodEnd: false,
      periodEndsAt: PERIOD_END,
      cardForm: false,
    });

    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("done");
    expect(fake(h).endRequests).toEqual([
      { providerCustomerId: cus, providerSubscriptionId: "sub_live1", end: true },
    ]);
    expect(await stored(h, customerId)).toMatchObject({
      plan: "plus",
      row: { endsAtPeriodEnd: true, periodEndsAt: PERIOD_END, reconcileDueAt: null },
    });
    expect(await h.ambaron.billing.planBilling(customerId)).toMatchObject({
      endsAtPeriodEnd: true,
      periodEndsAt: PERIOD_END,
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT]);

    // Pressed again: nothing left to change, and nothing sent.
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("nothing_to_change");
    expect(fake(h).endRequests).toHaveLength(1);
  });

  it("undoes it with resume, before the period ends", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus } = await plusBuyer(h);
    expect(await h.ambaron.billing.resume(customerId)).toBe("nothing_to_change");
    expect(fake(h).endRequests).toEqual([]);
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("done");
    expect(await h.ambaron.billing.resume(customerId)).toBe("done");
    expect(fake(h).endRequests.map((request) => request.end)).toEqual([true, false]);
    expect(fake(h).present.get(cus)?.endsAtPeriodEnd).toBe(false);
    expect((await stored(h, customerId)).row).toMatchObject({ endsAtPeriodEnd: false });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT]);
  });

  it("asks the provider first and acts on the subscription it names now, not the stored one", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await plusBuyer(h, "sub_old1");
    expect((await stored(h, customerId)).row?.providerSubscriptionId).toBe("sub_old1");
    // The provider has moved on to another subscription since the row was written.
    fake(h).present.set(cus, plusState("sub_new1"));
    const asked = vi.spyOn(fake(h), "presentState");
    const sent = vi.spyOn(fake(h), "setEndAtPeriodEnd");
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("done");
    expect(fake(h).endRequests).toEqual([
      { providerCustomerId: cus, providerSubscriptionId: "sub_new1", end: true },
    ]);
    expect(asked.mock.invocationCallOrder[0]).toBeLessThan(sent.mock.invocationCallOrder[0] ?? 0);
    expect(asked).toHaveBeenCalledTimes(2);
    expect((await stored(h, customerId)).row).toMatchObject({
      providerSubscriptionId: "sub_new1",
      endsAtPeriodEnd: true,
    });
  });

  it("stores a buyer the provider says is Free as Free, with the one text, and sends nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus } = await plusBuyer(h);
    fake(h).present.set(cus, {
      plan: "free",
      providerSubscriptionId: "sub_live1",
      status: "canceled",
      endsAtPeriodEnd: true,
      periodEndsAt: PERIOD_END,
    });
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("nothing_to_change");
    expect(await h.ambaron.billing.resume(customerId)).toBe("nothing_to_change");
    expect(fake(h).endRequests).toEqual([]);
    expect(await stored(h, customerId)).toMatchObject({
      plan: "free",
      row: { status: "canceled", endsAtPeriodEnd: true },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT, BACK_TO_FREE_TEXT]);
  });

  it("answers off with payments off or no provider customer, and sends nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("off");
    expect(await h.ambaron.billing.resume(customerId)).toBe("off");
    expect(await h.ambaron.billing.refresh(customerId)).toBe(false);
    const off = billingWith(h, { payments: undefined });
    expect(await off.cancelAtPeriodEnd(customerId)).toBe("off");
    expect(await off.planBilling(customerId)).toEqual({
      connected: false,
      hasProviderCustomer: false,
      status: "none",
      endsAtPeriodEnd: false,
      periodEndsAt: undefined,
      cardForm: false,
    });
    expect(fake(h).presentAsked).toEqual([]);
    expect(fake(h).endRequests).toEqual([]);
  });

  it("sends nothing when the provider cannot be asked first, and leaves an ask owed", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await plusBuyer(h);
    fake(h).failing = true;
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_reached");
    expect(fake(h).endRequests).toEqual([]);
    expect((await stored(h, customerId)).row?.reconcileDueAt).toEqual(
      new Date(h.clock.now().getTime() + RECONCILE_FIRST_MINUTES * 60_000),
    );
  });

  it("answers refused for the provider's refusal, sends it once, and asks once more", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await plusBuyer(h);
    const sent = vi.spyOn(fake(h), "setEndAtPeriodEnd").mockRejectedValueOnce(refusal());
    const asked = fake(h).presentAsked.length;
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("refused");
    expect(sent).toHaveBeenCalledTimes(1);
    expect(fake(h).presentAsked.length - asked).toBe(2);
    expect((await stored(h, customerId)).row).toMatchObject({
      endsAtPeriodEnd: false,
      reconcileDueAt: null,
    });
  });

  it("finds out a request whose answer was lost by asking: done when it took, sent exactly once", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await plusBuyer(h);
    fake(h).loseNext = { call: "setEndAtPeriodEnd", took: true };
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("done");
    expect(fake(h).endRequests).toHaveLength(1);
    expect((await stored(h, customerId)).row).toMatchObject({ endsAtPeriodEnd: true });
  });

  it("answers not_confirmed for a request lost before it took, sent exactly once and never again", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await plusBuyer(h);
    fake(h).loseNext = { call: "setEndAtPeriodEnd", took: false };
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_confirmed");
    expect(fake(h).endRequests).toHaveLength(1);
    expect((await stored(h, customerId)).row).toMatchObject({ endsAtPeriodEnd: false });
  });

  it("answers not_confirmed when the state after cannot be read, and housekeeping then stores the truth", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await plusBuyer(h);
    const payments = fake(h);
    const real = payments.presentState.bind(payments);
    vi.spyOn(payments, "presentState")
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(new PaymentsError("the stand-in payment provider cannot say"));
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_confirmed");
    expect(payments.endRequests).toHaveLength(1);
    const owed = (await stored(h, customerId)).row;
    expect(owed).toMatchObject({ endsAtPeriodEnd: false });
    expect(owed?.reconcileDueAt).not.toBeNull();

    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 1, applied: 1, postponed: 0 });
    expect((await stored(h, customerId)).row).toMatchObject({
      endsAtPeriodEnd: true,
      reconcileDueAt: null,
    });
    expect(payments.endRequests).toHaveLength(1);
  });

  it("never lets its older answer overwrite a newer one from a delivery that asked meanwhile", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus } = await plusBuyer(h);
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
    // The cancel's first ask answers; its second reads "ends at the period's end" and waits.
    vi.spyOn(payments, "presentState")
      .mockImplementationOnce(real)
      .mockImplementationOnce(async (input) => {
        const answer = await real(input);
        entered();
        await gate;
        return answer;
      });
    const cancelled = h.ambaron.billing.cancelAtPeriodEnd(customerId);
    await inside;
    // Meanwhile the buyer kept Plus elsewhere, and the provider's delivery about it is handled.
    payments.present.set(cus, plusState("sub_live1", { endsAtPeriodEnd: false }));
    const signed = payments.signedDelivery(
      {
        id: "evt_keptMeanwhile1",
        type: "customer.subscription.updated",
        data: { object: { id: "sub_live1", customer: cus, status: "active" } },
      },
      h.clock.now(),
    );
    const answer = await h.ambaron.http.request("/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": signed.signature },
      body: signed.body,
    });
    expect(await answer.json()).toEqual({ status: "received" });
    expect((await stored(h, customerId)).row).toMatchObject({ endsAtPeriodEnd: false });
    release();
    // The cancel saw its request take; its older answer is dropped, and the newer one stands.
    expect(await cancelled).toBe("done");
    expect((await stored(h, customerId)).row).toMatchObject({
      endsAtPeriodEnd: false,
      reconcileDueAt: null,
    });
    expect(payments.endRequests).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT]);
  });
});

describe("Plus bought from the account page", () => {
  it("makes a checkout for a bound Free buyer, sending them back to the account's own paths", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    // Bound here, before the checkout: the stand-in answers for the customer it will make.
    const cus = FakePayments.customerIdFor(customerId);
    fake(h).present.set(cus, { plan: "free", providerSubscriptionId: null, status: "none" });
    const made = await h.ambaron.billing.plusCheckout(customerId);
    const checkout = fake(h).checkouts.at(-1);
    expect(made).toEqual({ kind: "page", url: checkout?.url });
    expect(checkout).toMatchObject({
      customerRef: customerId,
      providerCustomerId: cus,
      returnTo: { successPath: "/account/plus/done", cancelPath: "/account" },
    });
    expect(ACCOUNT_CHECKOUT_RETURN).toEqual({
      successPath: "/account/plus/done",
      cancelPath: "/account",
    });
    expect(fake(h).customersAsked).toHaveLength(1);
    // A second press is a checkout of its own, with a key of its own.
    await h.ambaron.billing.plusCheckout(customerId);
    expect(fake(h).checkouts).toHaveLength(2);
    expect(fake(h).checkouts[0]?.idempotencyKey).not.toBe(fake(h).checkouts[1]?.idempotencyKey);
    expect((await stored(h, customerId)).plan).toBe("free");
    expect(h.messaging.bodies(phone)).toEqual(["hi"]);
  });

  it("makes no checkout for a buyer the provider says has Plus, and stores Plus with one welcome text", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus } = await boundBuyer(h);
    fake(h).present.set(cus, plusState("sub_paid1"));
    expect(await h.ambaron.billing.plusCheckout(customerId)).toEqual({ kind: "already_plus" });
    expect(await h.ambaron.billing.plusCheckout(customerId)).toEqual({ kind: "already_plus" });
    expect(fake(h).checkouts).toEqual([]);
    expect((await stored(h, customerId)).plan).toBe("plus");
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT]);
  });

  it("answers off with payments off, and failed with the provider down, making nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    expect(await billingWith(h, { payments: undefined }).plusCheckout(customerId)).toEqual({
      kind: "off",
    });
    fake(h).failing = true;
    // Not yet bound: the provider cannot make its customer.
    expect(await h.ambaron.billing.plusCheckout(customerId)).toEqual({ kind: "failed" });
    fake(h).failing = false;
    // Bound, and then the provider cannot be asked for the plan.
    await h.ambaron.billing.providerCustomerFor(customerId);
    fake(h).failing = true;
    expect(await h.ambaron.billing.plusCheckout(customerId)).toEqual({ kind: "failed" });
    // Asked, and then the checkout fails.
    fake(h).failing = false;
    fake(h).present.set(FakePayments.customerIdFor(customerId), {
      plan: "free",
      providerSubscriptionId: null,
      status: "none",
    });
    vi.spyOn(fake(h), "createCheckout").mockRejectedValueOnce(refusal());
    expect(await h.ambaron.billing.plusCheckout(customerId)).toEqual({ kind: "failed" });
    expect(fake(h).checkouts).toEqual([]);
  });
});

describe("the card set-up and its card", () => {
  const KEY = "pk_test_standin";

  it("is offered only with payments on and a publishable key, and for a subscription whose card can change", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    // By default the stand-in has no key, so the app offers no card page.
    expect(await h.ambaron.billing.cardSetup(customerId)).toEqual({ kind: "off" });
    expect((await h.ambaron.billing.planBilling(customerId)).cardForm).toBe(false);
    expect(
      await billingWith(h, { payments: undefined, publishableKey: KEY }).cardSetup(customerId),
    ).toEqual({ kind: "off" });
    const billing = billingWith(h, { publishableKey: KEY });
    expect((await billing.planBilling(customerId)).cardForm).toBe(true);
    // No provider customer on record.
    expect(await billing.cardSetup(customerId)).toEqual({ kind: "no_subscription" });
    const cus = await billing.providerCustomerFor(customerId);
    // The provider cannot be asked.
    expect(await billing.cardSetup(customerId)).toEqual({ kind: "failed" });
    for (const state of [
      { plan: "free" as const, providerSubscriptionId: null, status: "none" },
      { plan: "free" as const, providerSubscriptionId: "sub_gone1", status: "canceled" },
      { plan: "free" as const, providerSubscriptionId: "sub_gone1", status: "incomplete_expired" },
    ]) {
      fake(h).present.set(cus, state);
      expect(await billing.cardSetup(customerId), state.status).toEqual({
        kind: "no_subscription",
      });
    }
    expect(fake(h).cardSetups.size).toBe(0);
    for (const status of ["active", "trialing", "past_due"]) {
      fake(h).present.set(cus, plusState("sub_live1", { status }));
      const ready = await billing.cardSetup(customerId);
      expect(ready, status).toMatchObject({ kind: "ready", publishableKey: KEY });
      if (ready.kind !== "ready") {
        throw new Error("the set-up should be ready");
      }
      expect(ready.clientSecret.startsWith(ready.setupId)).toBe(true);
      expect(fake(h).cardSetups.get(ready.setupId)).toMatchObject({
        providerCustomerId: cus,
        customerRef: customerId,
        status: "requires_payment_method",
        ours: true,
      });
    }
    vi.spyOn(fake(h), "createCardSetup").mockRejectedValueOnce(refusal());
    expect(await billing.cardSetup(customerId)).toEqual({ kind: "failed" });
  });

  /** A Plus buyer with a set-up made for them and the card taken on the provider's fields. */
  async function finishedSetup(h: Harness) {
    const bought = await plusBuyer(h);
    const ready = await billingWith(h, { publishableKey: KEY }).cardSetup(bought.customerId);
    if (ready.kind !== "ready") {
      throw new Error("the set-up should be ready");
    }
    fake(h).finishCardSetup(ready.setupId, "pm_new1");
    return { ...bought, setupId: ready.setupId };
  }

  it("gives the subscription the new card, and doing it twice ends changed and changes nothing more", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus, setupId } = await finishedSetup(h);
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("changed");
    expect(fake(h).subscriptionCards.get("sub_live1")).toBe("pm_new1");
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("changed");
    expect(fake(h).cardRequests).toEqual([
      { providerCustomerId: cus, providerSubscriptionId: "sub_live1", paymentMethodId: "pm_new1" },
      { providerCustomerId: cus, providerSubscriptionId: "sub_live1", paymentMethodId: "pm_new1" },
    ]);
    expect(fake(h).subscriptionCards.get("sub_live1")).toBe("pm_new1");
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PLUS_TEXT]);
  });

  it("answers each outcome of a set-up that cannot be applied, and gives no card", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus, setupId } = await finishedSetup(h);
    const other = await boundBuyer(h);
    // Payments off; a buyer with no provider customer; an id not in a set-up's shape; one the
    // provider does not know.
    expect(await billingWith(h, { payments: undefined }).applyCard(customerId, setupId)).toBe(
      "off",
    );
    const stranger = newPhone();
    await h.text(stranger, "hello");
    const unbound = (await h.scopeFor(stranger)).customerId;
    expect(await h.ambaron.billing.applyCard(unbound, setupId)).toBe("refused");
    for (const odd of ["pm_new1", "seti_1/../x", "", "seti_"]) {
      expect(await h.ambaron.billing.applyCard(customerId, odd), odd).toBe("refused");
    }
    expect(await h.ambaron.billing.applyCard(customerId, "seti_unknown1")).toBe("refused");
    // Another buyer's set-up.
    expect(await h.ambaron.billing.applyCard(other.customerId, setupId)).toBe("refused");
    // Not tagged as ours.
    const tagged = fake(h).cardSetups.get(setupId);
    if (!tagged) {
      throw new Error("the set-up should be kept");
    }
    fake(h).cardSetups.set(setupId, { ...tagged, ours: false });
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("refused");
    // Not finished.
    fake(h).cardSetups.set(setupId, {
      ...tagged,
      status: "requires_action",
      paymentMethodId: null,
    });
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("not_finished");
    fake(h).cardSetups.set(setupId, tagged);
    // No subscription whose card can change.
    fake(h).present.set(cus, {
      plan: "free",
      providerSubscriptionId: "sub_live1",
      status: "canceled",
    });
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("refused");
    fake(h).present.set(cus, plusState("sub_live1"));
    // The provider refuses the card.
    vi.spyOn(fake(h), "setSubscriptionCard").mockRejectedValueOnce(refusal());
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("refused");
    expect(fake(h).subscriptionCards.size).toBe(0);
    expect(fake(h).cardRequests).toEqual([]);
  });

  it("answers not_confirmed whenever the provider cannot be read or its answer is lost, and sends nothing twice", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, setupId } = await finishedSetup(h);
    const payments = fake(h);
    // The set-up cannot be read.
    payments.failing = true;
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("not_confirmed");
    payments.failing = false;
    // The plan cannot be asked for after it.
    vi.spyOn(payments, "presentState").mockRejectedValueOnce(
      new PaymentsError("the stand-in payment provider cannot say"),
    );
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("not_confirmed");
    expect(payments.cardRequests).toEqual([]);
    // The card's request is lost before it took: sent once, and not again.
    payments.loseNext = { call: "setSubscriptionCard", took: false };
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("not_confirmed");
    expect(payments.cardRequests).toHaveLength(1);
    expect(payments.subscriptionCards.size).toBe(0);
    // Lost after it took: still not known here, and the delivery or the next press finds it.
    payments.loseNext = { call: "setSubscriptionCard", took: true };
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("not_confirmed");
    expect(payments.cardRequests).toHaveLength(2);
    expect(payments.subscriptionCards.get("sub_live1")).toBe("pm_new1");
  });
});

describe("the provider's delivery about a card set-up", () => {
  const KEY = "pk_test_standin";

  function setupDelivery(h: Harness, object: Record<string, unknown>, id = "evt_setup1") {
    return fake(h).signedDelivery(
      { id, type: "setup_intent.succeeded", data: { object } },
      h.clock.now(),
    );
  }

  async function post(h: Harness, signed: { body: string; signature: string }) {
    return h.ambaron.http.request("/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": signed.signature },
      body: signed.body,
    });
  }

  async function finishedSetup(h: Harness) {
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    const cus = await h.ambaron.billing.providerCustomerFor(customerId);
    fake(h).present.set(cus, plusState("sub_live1"));
    const ready = await billingWith(h, { publishableKey: KEY }).cardSetup(customerId);
    if (ready.kind !== "ready") {
      throw new Error("the set-up should be ready");
    }
    fake(h).finishCardSetup(ready.setupId, "pm_new1");
    return { phone, customerId, cus, setupId: ready.setupId };
  }

  it("applies the card for the bound buyer, from the provider's answer, with no event and no run", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { cus, setupId } = await finishedSetup(h);
    const ingest = vi.spyOn(h.ambaron.router, "ingest");
    const asked = h.model.requests.length;
    // The delivery's own word is not read: it says a different card, and the provider's is used.
    const answer = await post(
      h,
      setupDelivery(h, {
        id: setupId,
        object: "setup_intent",
        customer: cus,
        status: "succeeded",
        payment_method: "pm_fromTheDelivery1",
      }),
    );
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ status: "received" });
    expect(fake(h).subscriptionCards.get("sub_live1")).toBe("pm_new1");
    expect(ingest).not.toHaveBeenCalled();
    expect(h.model.requests).toHaveLength(asked);
  });

  it("acknowledges a set-up for nobody, or one not ours, and changes nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus, setupId } = await finishedSetup(h);
    const said = vi.spyOn(console, "info");
    for (const customer of ["cus_boundToNobody1", null]) {
      const answer = await post(h, setupDelivery(h, { id: setupId, customer }));
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ status: "ignored" });
    }
    const lines = said.mock.calls.map((call) => String(call[0]));
    expect(lines).toContain(
      "stripe: card set-up ignored: no buyer of ours is bound to its provider customer",
    );
    expect(lines).toContain("stripe: card set-up ignored: it names no provider customer");
    for (const line of lines) {
      for (const id of [customerId, cus, setupId, "cus_boundToNobody1"]) {
        expect(line).not.toContain(id);
      }
    }
    const tagged = fake(h).cardSetups.get(setupId);
    if (!tagged) {
      throw new Error("the set-up should be kept");
    }
    fake(h).cardSetups.set(setupId, { ...tagged, ours: false });
    const notOurs = await post(h, setupDelivery(h, { id: setupId, customer: cus }));
    expect(notOurs.status).toBe(200);
    expect(await notOurs.json()).toEqual({ status: "ignored" });
    expect(fake(h).cardRequests).toEqual([]);
  });

  it("answers 500 when the provider is down, so Stripe sends it again, and 500 to an object it cannot read", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { cus, setupId } = await finishedSetup(h);
    fake(h).failing = true;
    const down = await post(h, setupDelivery(h, { id: setupId, customer: cus }));
    expect(down.status).toBe(500);
    expect(fake(h).cardRequests).toEqual([]);
    fake(h).failing = false;
    // Sent again by Stripe once the provider is back: applied.
    const again = await post(h, setupDelivery(h, { id: setupId, customer: cus }));
    expect(again.status).toBe(200);
    expect(fake(h).subscriptionCards.get("sub_live1")).toBe("pm_new1");
    const unreadable = await post(h, setupDelivery(h, { id: setupId }, "evt_setup2"));
    expect(unreadable.status).toBe(500);
  });

  it("refuses a delivery with a bad signature and reaches nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { cus, setupId } = await finishedSetup(h);
    const applied = vi.spyOn(h.ambaron.billing, "applyCard");
    const signed = setupDelivery(h, { id: setupId, customer: cus });
    const answer = await post(h, {
      body: signed.body,
      signature: signed.signature.replace(/v1=.*/, `v1=${"0".repeat(64)}`),
    });
    expect(answer.status).toBe(400);
    expect(await answer.json()).toEqual({ error: "the delivery was refused" });
    expect(applied).not.toHaveBeenCalled();
    expect(fake(h).cardRequests).toEqual([]);
  });

  it("finds the buyer without marking an ask owed or moving the latest ask on", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await finishedSetup(h);
    const before = (await stored(h, customerId)).row;
    expect(await h.ambaron.billing.buyerOfProviderCustomer(cus)).toBe(customerId);
    expect(await h.ambaron.billing.buyerOfProviderCustomer("cus_boundToNobody1")).toBeUndefined();
    const after = (await stored(h, customerId)).row;
    expect(after?.lookupSeq).toBe(before?.lookupSeq);
    expect(after?.reconcileDueAt).toBeNull();
  });
});

describe("rights", () => {
  it("leaves the run role unable to read billing_accounts, the two new facts among it", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await plusBuyer(h);
    const scope = customerScope(h.ambaron.db, customerId);
    for (const attempt of [
      () => scope.run((tx) => tx.select().from(billingAccounts)),
      () =>
        scope.run((tx) =>
          tx
            .select({
              ends: billingAccounts.endsAtPeriodEnd,
              until: billingAccounts.periodEndsAt,
            })
            .from(billingAccounts),
        ),
      () => scope.run((tx) => tx.update(billingAccounts).set({ endsAtPeriodEnd: true })),
    ]) {
      const said = await attempt().then(
        () => "allowed",
        (error: unknown) => {
          const words: string[] = [];
          for (let at: unknown = error; at instanceof Error; at = at.cause) {
            words.push(at.message);
          }
          return words.join("\n");
        },
      );
      expect(said).toContain("permission denied");
    }
  });
});
