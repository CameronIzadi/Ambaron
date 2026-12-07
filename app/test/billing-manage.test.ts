// Managing a plan on the account page (docs/billing.md, "Managing a plan on the account page"):
// cancel and keep, a payment overdue cancelled at once, the one checkout for a plan from the page,
// the card set-up and its card, the provider's delivery about a set-up, and the
// rule that no stale answer authorises a write. Everything goes through the stand-in payment
// provider and PGlite; nothing reaches the network.

import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakePayments, PaymentsError, type StandInPresent } from "../src/billing/payments.js";
import {
  ACCOUNT_CHECKOUT_RETURN,
  Billing,
  CHANGE_CLAIM_SECONDS,
  CHECKOUT_CLOCK_GRACE_MINUTES,
  CHECKOUT_TRIAL_MIN_HOURS,
  RECONCILE_FIRST_MINUTES,
  refusedByProvider,
} from "../src/billing/service.js";
import { type BillingStatus, statusMeaning } from "../src/billing/status.js";
import { claimPlanChange, releasePlanChange, storeCardSetup } from "../src/billing/store.js";
import { backToFreeText, nowPaidText } from "../src/billing/wording.js";
import { loadConfig } from "../src/config.js";
import { idempotencyKey } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import { planGrants } from "../src/db/schema/pass.js";
import { billingAccounts, customers, type Plan } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";
import { bought } from "./pass-helpers.js";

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
/** When the stand-in's paid period ends, unless a test says otherwise. */
const PERIOD_END = new Date("2026-12-28T15:00:00.000Z");
const KEY = "pk_test_standin";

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

/** A buyer the provider says is on a paid plan, renewing, with that already applied and texted. */
async function paidBuyer(
  h: Harness,
  sub = "sub_live1",
): Promise<{ phone: string; customerId: string; cus: string }> {
  const bought = await boundBuyer(h);
  fake(h).present.set(bought.cus, paidState(sub));
  expect(await h.ambaron.billing.refresh(bought.customerId)).toBe(true);
  expect(h.messaging.bodies(bought.phone)).toEqual(["hi", NOW_PAID_TEXT]);
  return bought;
}

/** A bound buyer on Free whom the provider says has no subscription. */
async function freeBuyer(h: Harness): Promise<{ phone: string; customerId: string; cus: string }> {
  const bought = await boundBuyer(h);
  fake(h).present.set(bought.cus, { plan: "free", providerSubscriptionId: null, status: "none" });
  return bought;
}

function paidState(sub: string, fields: Partial<StandInPresent> = {}): StandInPresent {
  return {
    plan: "owner_small",
    providerSubscriptionId: sub,
    status: "active",
    endsAtPeriodEnd: false,
    periodEndsAt: PERIOD_END,
    ...fields,
  };
}

/** The plan a state gives the test's paid buyer: the owner plan for fewer cars, or Free. */
function planOf(status: BillingStatus): Plan {
  return statusMeaning(status).paid ? "owner_small" : "free";
}

/** A checkout for the owner plan for fewer cars, billed every three months, from the page. */
const SMALL_QUARTER = ["owner_small", "quarter"] as const;
/** The stand-in's id of that price (`FakePayments.planPriceId`). */
const SMALL_QUARTER_PRICE = "price_standin_owner_small_quarter";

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
const tooMany = () => new PaymentsError("Stripe refused the request", { status: 429 });
const noAnswer = () => new PaymentsError("Stripe could not be reached or did not answer in time");
const inMinutes = (h: Harness, minutes: number) =>
  new Date(h.clock.now().getTime() + minutes * 60_000);
/** The UTC day on the harness clock, as a checkout's key carries it. */
const today = (h: Harness) => h.clock.now().toISOString().slice(0, 10);

/** A gate a test opens: `entered` once the held call is inside it, `release` to let it go on. */
function gate() {
  let release: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  let enter: () => void = () => {};
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  return { opened, release, entered, enter };
}

/** A set-up the card page made for this buyer, before any card is taken on it. */
async function madeSetup(h: Harness, customerId: string): Promise<string> {
  const ready = await billingWith(h, { publishableKey: KEY }).cardSetup(customerId);
  if (ready.kind !== "ready") {
    throw new Error("the set-up should be ready");
  }
  return ready.setupId;
}

async function deliver(h: Harness, event: unknown) {
  const signed = fake(h).signedDelivery(event, h.clock.now());
  return h.ambaron.http.request("/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signed.signature },
    body: signed.body,
  });
}

let deliveries = 0;
/**
 * Runs `act` with its first ask of the provider held after the provider answered, and while it
 * is held, has the provider's delivery about the buyer start a later ask and apply its answer.
 * So the held answer is one a later ask has passed when it comes back.
 */
async function overtaken<T>(h: Harness, cus: string, act: () => Promise<T>): Promise<T> {
  const payments = fake(h);
  const real = payments.presentState.bind(payments);
  const held = gate();
  vi.spyOn(payments, "presentState").mockImplementationOnce(async (input) => {
    const answer = await real(input);
    held.enter();
    await held.opened;
    return answer;
  });
  const pending = act();
  await held.entered;
  deliveries += 1;
  const answer = await deliver(h, {
    id: `evt_meanwhile${deliveries}`,
    type: "customer.subscription.updated",
    data: { object: { id: "sub_any1", customer: cus, status: "active" } },
  });
  expect(await answer.json()).toEqual({ status: "received" });
  held.release();
  return pending;
}

describe("cancelling a plan at the period's end, and keeping it", () => {
  it("sets the flag at the provider, stores both facts, and changes no plan and sends no text", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus } = await paidBuyer(h);
    expect(await h.ambaron.billing.planBilling(customerId)).toEqual({
      connected: true,
      hasProviderCustomer: true,
      status: "active",
      endsAtPeriodEnd: false,
      periodEndsAt: PERIOD_END,
      term: "quarter",
      cardForm: false,
      checking: false,
      creditHeld: false,
    });

    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("done");
    expect(fake(h).endRequests).toEqual([
      { providerCustomerId: cus, providerSubscriptionId: "sub_live1", end: true },
    ]);
    expect(await stored(h, customerId)).toMatchObject({
      plan: "owner_small",
      row: {
        endsAtPeriodEnd: true,
        periodEndsAt: PERIOD_END,
        reconcileDueAt: null,
        changePendingUntil: null,
      },
    });
    expect(await h.ambaron.billing.planBilling(customerId)).toMatchObject({
      endsAtPeriodEnd: true,
      periodEndsAt: PERIOD_END,
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);

    // Pressed again: nothing left to change, and nothing sent.
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("nothing_to_change");
    expect(fake(h).endRequests).toHaveLength(1);
  });

  it("undoes it with resume, before the period ends", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus } = await paidBuyer(h);
    expect(await h.ambaron.billing.resume(customerId)).toBe("nothing_to_change");
    expect(fake(h).endRequests).toEqual([]);
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("done");
    expect(await h.ambaron.billing.resume(customerId)).toBe("done");
    expect(fake(h).endRequests.map((request) => request.end)).toEqual([true, false]);
    expect(fake(h).present.get(cus)?.endsAtPeriodEnd).toBe(false);
    expect((await stored(h, customerId)).row).toMatchObject({ endsAtPeriodEnd: false });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });

  it("asks the provider first and acts on the subscription it names now, not the stored one", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await paidBuyer(h, "sub_old1");
    expect((await stored(h, customerId)).row?.providerSubscriptionId).toBe("sub_old1");
    // The provider has moved on to another subscription since the row was written.
    fake(h).present.set(cus, paidState("sub_new1"));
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
    const { phone, customerId, cus } = await paidBuyer(h);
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
    expect(fake(h).cancelRequests).toEqual([]);
    expect(await stored(h, customerId)).toMatchObject({
      plan: "free",
      row: { status: "canceled", endsAtPeriodEnd: true },
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT, BACK_TO_FREE_TEXT]);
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
      term: null,
      cardForm: false,
      checking: false,
    });
    expect(fake(h).presentAsked).toEqual([]);
    expect(fake(h).endRequests).toEqual([]);
  });

  it("sends nothing when the provider cannot be asked first, leaves an ask owed and its claim released", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    fake(h).failing = true;
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_reached");
    expect(fake(h).endRequests).toEqual([]);
    expect((await stored(h, customerId)).row).toMatchObject({
      reconcileDueAt: inMinutes(h, RECONCILE_FIRST_MINUTES),
      changePendingUntil: null,
    });
  });

  it("answers refused for the provider's refusal, sends it once, and asks once more", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    const sent = vi.spyOn(fake(h), "setEndAtPeriodEnd").mockRejectedValueOnce(refusal());
    const asked = fake(h).presentAsked.length;
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("refused");
    expect(sent).toHaveBeenCalledTimes(1);
    expect(fake(h).presentAsked.length - asked).toBe(2);
    expect((await stored(h, customerId)).row).toMatchObject({
      endsAtPeriodEnd: false,
      reconcileDueAt: null,
      changePendingUntil: null,
    });
  });

  it("takes a 408, 409 or 429 as an answer not had, never as a refusal", async () => {
    for (const status of [400, 401, 402, 403, 404]) {
      expect(refusedByProvider(new PaymentsError("x", { status })), String(status)).toBe(true);
    }
    for (const status of [408, 409, 429, 500, 502, undefined]) {
      expect(refusedByProvider(new PaymentsError("x", { status })), String(status)).toBe(false);
    }
    expect(refusedByProvider(new Error("not the adapter's"))).toBe(false);

    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    vi.spyOn(fake(h), "setEndAtPeriodEnd").mockRejectedValueOnce(tooMany());
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_confirmed");
    // It may yet have taken: an ask stays owed.
    expect((await stored(h, customerId)).row?.reconcileDueAt).toEqual(
      inMinutes(h, RECONCILE_FIRST_MINUTES),
    );
  });

  it("finds out a request whose answer was lost by asking: done when it took, sent exactly once", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    fake(h).loseNext = { call: "setEndAtPeriodEnd", took: true };
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("done");
    expect(fake(h).endRequests).toHaveLength(1);
    expect((await stored(h, customerId)).row).toMatchObject({
      endsAtPeriodEnd: true,
      reconcileDueAt: null,
    });
  });

  it("answers not_confirmed for a request lost before it took, sent exactly once, and leaves an ask owed", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    fake(h).loseNext = { call: "setEndAtPeriodEnd", took: false };
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_confirmed");
    expect(fake(h).endRequests).toHaveLength(1);
    expect((await stored(h, customerId)).row).toMatchObject({
      endsAtPeriodEnd: false,
      reconcileDueAt: inMinutes(h, RECONCILE_FIRST_MINUTES),
    });
  });

  it("keeps an ask owed when a request that timed out lands after the read that said not, and housekeeping stores it", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await paidBuyer(h);
    const payments = fake(h);
    // The request times out at our end, and the read after it says the subscription renews.
    vi.spyOn(payments, "setEndAtPeriodEnd").mockRejectedValueOnce(noAnswer());
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_confirmed");
    expect((await stored(h, customerId)).row).toMatchObject({
      endsAtPeriodEnd: false,
      reconcileDueAt: inMinutes(h, RECONCILE_FIRST_MINUTES),
    });
    // Then it lands at Stripe.
    payments.present.set(cus, paidState("sub_live1", { endsAtPeriodEnd: true }));
    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);
    expect(await h.ambaron.billing.reconcile()).toEqual({ asked: 1, applied: 1, postponed: 0 });
    expect((await stored(h, customerId)).row).toMatchObject({
      endsAtPeriodEnd: true,
      reconcileDueAt: null,
    });
    expect(payments.endRequests).toEqual([]);
  });

  it("answers not_confirmed when the state after cannot be read, and housekeeping then stores the truth", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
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

  it("sends nothing on a first answer a delivery's later ask has passed", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await paidBuyer(h);
    expect(await overtaken(h, cus, () => h.ambaron.billing.cancelAtPeriodEnd(customerId))).toBe(
      "not_reached",
    );
    expect(fake(h).endRequests).toEqual([]);
    expect((await stored(h, customerId)).row).toMatchObject({
      endsAtPeriodEnd: false,
      changePendingUntil: null,
    });
  });

  it("is not done when the read after it is passed by a later ask, and the newer answer stands", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus } = await paidBuyer(h);
    const payments = fake(h);
    const real = payments.presentState.bind(payments);
    const held = gate();
    // The cancel's first ask answers; its second reads "ends at the period's end" and waits.
    vi.spyOn(payments, "presentState")
      .mockImplementationOnce(real)
      .mockImplementationOnce(async (input) => {
        const answer = await real(input);
        held.enter();
        await held.opened;
        return answer;
      });
    const cancelled = h.ambaron.billing.cancelAtPeriodEnd(customerId);
    await held.entered;
    // Meanwhile the buyer kept the plan elsewhere, and the provider's delivery about it is handled.
    payments.present.set(cus, paidState("sub_live1", { endsAtPeriodEnd: false }));
    const answer = await deliver(h, {
      id: "evt_keptMeanwhile1",
      type: "customer.subscription.updated",
      data: { object: { id: "sub_live1", customer: cus, status: "active" } },
    });
    expect(await answer.json()).toEqual({ status: "received" });
    expect((await stored(h, customerId)).row).toMatchObject({ endsAtPeriodEnd: false });
    held.release();
    // Its read was passed, so it is not done; its older answer is dropped, and the newer stands.
    expect(await cancelled).toBe("not_confirmed");
    expect((await stored(h, customerId)).row).toMatchObject({
      endsAtPeriodEnd: false,
      reconcileDueAt: null,
    });
    expect(payments.endRequests).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });

  it("is not done when the read after it names another subscription with the flag as asked", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    const payments = fake(h);
    const real = payments.presentState.bind(payments);
    vi.spyOn(payments, "presentState").mockImplementationOnce(real).mockResolvedValueOnce({
      plan: "owner_small",
      term: "quarter",
      providerSubscriptionId: "sub_other1",
      status: "active",
      endsAtPeriodEnd: true,
      periodEndsAt: PERIOD_END,
    });
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_confirmed");
    expect(payments.endRequests).toEqual([
      expect.objectContaining({ providerSubscriptionId: "sub_live1", end: true }),
    ]);
  });

  it("sends nothing for a press while another change is in flight, and takes the next once it ends", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    const payments = fake(h);
    const real = payments.setEndAtPeriodEnd.bind(payments);
    const held = gate();
    // The cancel's request is on its way and its answer late: the buyer presses Keep meanwhile.
    vi.spyOn(payments, "setEndAtPeriodEnd").mockImplementationOnce(async (input) => {
      held.enter();
      await held.opened;
      return real(input);
    });
    const cancelled = h.ambaron.billing.cancelAtPeriodEnd(customerId);
    await held.entered;
    const asked = payments.presentAsked.length;
    expect(await h.ambaron.billing.resume(customerId)).toBe("not_reached");
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_reached");
    // Not even an ask: the claim is taken before anything.
    expect(payments.presentAsked).toHaveLength(asked);
    held.release();
    expect(await cancelled).toBe("done");
    expect(payments.endRequests.map((request) => request.end)).toEqual([true]);
    expect((await stored(h, customerId)).row?.changePendingUntil).toBeNull();
    // Now the press goes through, and the buyer's last choice is the provider's.
    expect(await h.ambaron.billing.resume(customerId)).toBe("done");
    expect(payments.endRequests.map((request) => request.end)).toEqual([true, false]);
    expect((await stored(h, customerId)).row).toMatchObject({ endsAtPeriodEnd: false });
  });

  it("lets a claim left by a worker that stopped run out after its time", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(billingAccounts)
        .set({
          changePendingUntil: new Date(h.clock.now().getTime() + CHANGE_CLAIM_SECONDS * 1000),
        })
        .where(eq(billingAccounts.customerId, customerId)),
    );
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_reached");
    expect(fake(h).endRequests).toEqual([]);
    h.clock.advanceMinutes(1);
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("done");
    expect(fake(h).endRequests).toHaveLength(1);
  });
});

/**
 * A paying buyer whose renewal failed: the provider said active, then past_due, both applied. Their
 * texts so far are the greeting and the one welcome to the plan.
 */
async function retryingBuyer(
  h: Harness,
  sub = "sub_due1",
): Promise<{ phone: string; customerId: string; cus: string }> {
  const bought = await paidBuyer(h, sub);
  fake(h).present.set(bought.cus, paidState(sub, { status: "past_due" }));
  expect(await h.ambaron.billing.refresh(bought.customerId)).toBe(true);
  return bought;
}

describe("a subscription whose payment failed", () => {
  for (const status of ["past_due", "unpaid"] as const) {
    it(`cancels a ${status} one at once, so the provider stops collecting it, and never keeps it`, async () => {
      const h = harness(database, { script: replyOnce("hi") });
      const { phone, customerId, cus } =
        status === "past_due" ? await retryingBuyer(h) : await boundBuyer(h);
      fake(h).present.set(cus, {
        plan: planOf(status),
        providerSubscriptionId: "sub_due1",
        status,
        periodEndsAt: PERIOD_END,
      });
      const texts = h.messaging.bodies(phone).length;
      // Keep the plan against one set to end, where only the state's own rule can refuse it.
      fake(h).present.set(cus, {
        plan: planOf(status),
        providerSubscriptionId: "sub_due1",
        status,
        periodEndsAt: PERIOD_END,
        endsAtPeriodEnd: true,
      });
      expect(await h.ambaron.billing.resume(customerId)).toBe("nothing_to_change");
      // The renewing plan's form, sent for one not set to end: nothing is deleted.
      fake(h).present.set(cus, {
        plan: planOf(status),
        providerSubscriptionId: "sub_due1",
        status,
        periodEndsAt: PERIOD_END,
      });
      expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("nothing_to_change");
      expect(fake(h).cancelRequests).toEqual([]);
      expect(fake(h).endRequests).toEqual([]);
      expect(await stored(h, customerId)).toMatchObject({
        plan: planOf(status),
        row: { status },
      });
      expect(h.messaging.bodies(phone)).toHaveLength(texts);
      expect(await h.ambaron.billing.cancelNow(customerId)).toBe("done");
      expect(fake(h).cancelRequests).toEqual([
        { providerCustomerId: cus, providerSubscriptionId: "sub_due1" },
      ]);
      expect(fake(h).endRequests).toEqual([]);
      expect(await stored(h, customerId)).toMatchObject({
        plan: "free",
        row: { providerSubscriptionId: "sub_due1", status: "canceled", changePendingUntil: null },
      });
      // Pressed again: nothing left to cancel.
      expect(await h.ambaron.billing.cancelNow(customerId)).toBe("nothing_to_change");
      expect(fake(h).cancelRequests).toHaveLength(1);
      // From the paid plan while Stripe retried, the one text back to Free; from unpaid, already Free, none.
      expect(h.messaging.bodies(phone)).toEqual(
        status === "past_due" ? ["hi", NOW_PAID_TEXT, BACK_TO_FREE_TEXT] : ["hi"],
      );
    });
  }

  it("finds out a cancel at once whose answer was lost by asking, and refuses on a refusal", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await retryingBuyer(h);
    const due = paidState("sub_due1", { status: "past_due" });
    fake(h).present.set(cus, due);
    fake(h).loseNext = { call: "cancelNow", took: false };
    expect(await h.ambaron.billing.cancelNow(customerId)).toBe("not_confirmed");
    expect(fake(h).cancelRequests).toHaveLength(1);
    expect((await stored(h, customerId)).row?.reconcileDueAt).toEqual(
      inMinutes(h, RECONCILE_FIRST_MINUTES),
    );
    // Its outcome is unknown, so its claim is kept until it runs out.
    expect(await h.ambaron.billing.cancelNow(customerId)).toBe("not_reached");
    h.clock.advanceMinutes(1);
    vi.spyOn(fake(h), "cancelNow").mockRejectedValueOnce(refusal());
    expect(await h.ambaron.billing.cancelNow(customerId)).toBe("refused");
    fake(h).loseNext = { call: "cancelNow", took: true };
    expect(await h.ambaron.billing.cancelNow(customerId)).toBe("done");
    expect((await stored(h, customerId)).row).toMatchObject({ status: "canceled" });
  });

  it("reads a stored state that is none of the provider's words as unrecognised, owing nothing, until the next answer writes one", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await boundBuyer(h);
    // As a development database written by older code could hold.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(billingAccounts)
        .set({ status: "suspended" })
        .where(eq(billingAccounts.customerId, customerId)),
    );
    expect(await h.ambaron.billing.planBilling(customerId)).toMatchObject({
      hasProviderCustomer: true,
      status: "unrecognised",
    });
    fake(h).present.set(cus, {
      plan: "free",
      providerSubscriptionId: "sub_gone1",
      status: "canceled",
    });
    expect(await h.ambaron.billing.refresh(customerId)).toBe(true);
    expect((await h.ambaron.billing.planBilling(customerId)).status).toBe("canceled");
  });

  it("changes nothing on an answer with a state none of the provider's words, and leaves the ask owed", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await boundBuyer(h);
    fake(h).present.set(cus, paidState("sub_live1"));
    expect(await h.ambaron.billing.refresh(customerId)).toBe(true);
    fake(h).present.set(cus, { plan: "free", providerSubscriptionId: "sub_live1", status: "odd" });
    expect(await h.ambaron.billing.refresh(customerId)).toBe(false);
    expect(await stored(h, customerId)).toMatchObject({
      plan: "owner_small",
      row: { status: "active", reconcileDueAt: inMinutes(h, RECONCILE_FIRST_MINUTES) },
    });
  });
});

describe("one checkout for a plan, from the account page", () => {
  /** The buyer's checkout for the plan and term, as the account page's form asks for it. */
  const checkoutFor = (h: Harness, customerId: string) =>
    h.ambaron.billing.planCheckout(customerId, ...SMALL_QUARTER);

  /** A checkout's key, as the billing service makes it. */
  const keyOf = (
    customerId: string,
    cus: string,
    replaced: string,
    day: string,
    price = SMALL_QUARTER_PRICE,
    trial = "no-trial",
    credit = "no-credit",
  ) => idempotencyKey("plan-checkout", customerId, cus, price, trial, credit, replaced, day);

  it("makes a checkout for a bound Free buyer for the plan and term asked, with the account's own paths, and answers a second press with the same one", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    // Bound here, before the checkout: the stand-in answers for the customer it will make.
    const cus = FakePayments.customerIdFor(customerId);
    fake(h).present.set(cus, { plan: "free", providerSubscriptionId: null, status: "none" });
    const made = await checkoutFor(h, customerId);
    const checkout = fake(h).checkouts.at(-1);
    expect(made).toEqual({ kind: "page", url: checkout?.url });
    expect(checkout).toMatchObject({
      customerRef: customerId,
      providerCustomerId: cus,
      plan: "owner_small",
      term: "quarter",
      priceId: SMALL_QUARTER_PRICE,
      trialEnd: undefined,
      idempotencyKey: keyOf(customerId, cus, "first", today(h)),
      returnTo: { successPath: "/account/plan/done", cancelPath: "/account" },
    });
    expect(ACCOUNT_CHECKOUT_RETURN).toEqual({
      successPath: "/account/plan/done",
      cancelPath: "/account",
    });
    expect((await stored(h, customerId)).row).toMatchObject({
      planCheckoutId: checkout?.sessionId,
      planCheckoutExpiresAt: checkout?.expiresAt,
      planCheckoutPrice: SMALL_QUARTER_PRICE,
    });
    expect(fake(h).customersAsked).toHaveLength(1);
    // A second press: the first can still be paid, so it is answered again, after asking.
    expect(await checkoutFor(h, customerId)).toEqual(made);
    expect(fake(h).checkouts).toHaveLength(1);
    expect(fake(h).checkoutsAsked).toEqual([checkout?.sessionId]);
    expect((await stored(h, customerId)).plan).toBe("free");
    expect(h.messaging.bodies(phone)).toEqual(["hi"]);
  });

  it("expires an open checkout for another plan or term before it makes one, so the buyer never holds two payable ones", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await freeBuyer(h);
    await checkoutFor(h, customerId);
    const first = fake(h).checkouts[0]?.sessionId ?? "";
    const made = await h.ambaron.billing.planCheckout(customerId, "owner_household", "year");
    expect(fake(h).planCheckoutsExpired).toEqual([first]);
    expect(fake(h).checkoutStates.get(first)).toBe("expired");
    expect(fake(h).checkouts).toHaveLength(2);
    const second = fake(h).checkouts[1];
    expect(made).toEqual({ kind: "page", url: second?.url });
    expect(second).toMatchObject({
      plan: "owner_household",
      term: "year",
      priceId: "price_standin_owner_household_year",
      idempotencyKey: keyOf(customerId, cus, first, today(h), "price_standin_owner_household_year"),
    });
    expect((await stored(h, customerId)).row).toMatchObject({
      planCheckoutId: second?.sessionId,
      planCheckoutPrice: "price_standin_owner_household_year",
    });
    // The same plan and term again: the open one is answered, and nothing more is expired.
    expect(await h.ambaron.billing.planCheckout(customerId, "owner_household", "year")).toEqual(
      made,
    );
    expect(fake(h).checkouts).toHaveLength(2);
    expect(fake(h).planCheckoutsExpired).toEqual([first]);
  });

  it("makes none when the open checkout for another plan cannot be expired", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await freeBuyer(h);
    const made = await checkoutFor(h, customerId);
    const first = fake(h).checkouts[0]?.sessionId ?? "";
    vi.spyOn(fake(h), "expirePlanCheckout").mockRejectedValueOnce(refusal());
    expect(await h.ambaron.billing.planCheckout(customerId, "owner_small", "year")).toEqual({
      kind: "failed",
    });
    expect(fake(h).checkouts).toHaveLength(1);
    expect((await stored(h, customerId)).row?.planCheckoutId).toBe(first);
    // The first is still the buyer's one payable checkout.
    expect(await checkoutFor(h, customerId)).toEqual(made);
  });

  it("asks the provider for the same new checkout when two asks come at once", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await freeBuyer(h);
    const payments = fake(h);
    const real = payments.createCheckout.bind(payments);
    // Both have read that none is stored before either asks the provider for one. The second press
    // starts once the first is inside its request: started together, the second's ask of the plan
    // would pass the first's, and the first would make nothing on an answer that was passed.
    let asked = 0;
    const both = gate();
    vi.spyOn(payments, "createCheckout").mockImplementation(async (input) => {
      asked += 1;
      if (asked === 1) {
        both.enter();
      } else {
        both.release();
      }
      await both.opened;
      return real(input);
    });
    const first = checkoutFor(h, customerId);
    await both.entered;
    const [one, two] = await Promise.all([first, checkoutFor(h, customerId)]);
    expect(asked).toBe(2);
    expect(payments.checkouts).toHaveLength(1);
    const url = payments.checkouts[0]?.url;
    expect(one).toEqual({ kind: "page", url });
    expect(two).toEqual({ kind: "page", url });
    expect((await stored(h, customerId)).row?.planCheckoutId).toBe(
      payments.checkouts[0]?.sessionId,
    );
  });

  it("makes none when the last one was completed, and applies the plan once the provider says", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus } = await freeBuyer(h);
    const made = await checkoutFor(h, customerId);
    const session = fake(h).checkouts[0]?.sessionId ?? "";
    expect(made.kind).toBe("page");
    // Paid, and the provider has not yet said so in the plan's answer: the checkout says it.
    fake(h).checkoutStates.set(session, "complete");
    expect(await checkoutFor(h, customerId)).toEqual({ kind: "has_subscription" });
    expect(fake(h).checkouts).toHaveLength(1);
    // Asked for first, so the subscription it made is applied as soon as the provider says.
    fake(h).present.set(cus, paidState("sub_paid1"));
    expect(await checkoutFor(h, customerId)).toEqual({ kind: "has_subscription" });
    expect(fake(h).checkouts).toHaveLength(1);
    expect((await stored(h, customerId)).plan).toBe("owner_small");
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });

  it("replaces one the provider says expired, with a key made from the one it replaces", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await freeBuyer(h);
    await checkoutFor(h, customerId);
    const old = fake(h).checkouts[0]?.sessionId ?? "";
    fake(h).checkoutStates.set(old, "expired");
    const made = await checkoutFor(h, customerId);
    expect(fake(h).checkouts).toHaveLength(2);
    const fresh = fake(h).checkouts[1];
    expect(made).toEqual({ kind: "page", url: fresh?.url });
    expect(fresh?.idempotencyKey).toBe(keyOf(customerId, cus, old, today(h)));
    expect((await stored(h, customerId)).row?.planCheckoutId).toBe(fresh?.sessionId);
    // An expired one is replaced, never expired again.
    expect(fake(h).planCheckoutsExpired).toEqual([]);
  });

  it("still asks about one whose stored time passed by our clock less than the grace ago, and answers it again while Stripe says open", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await freeBuyer(h);
    fake(h).now = () => h.clock.now();
    const first = await checkoutFor(h, customerId);
    const session = fake(h).checkouts[0]?.sessionId;
    // Our clock is ahead of Stripe's: by ours its time has passed, and Stripe still says open.
    h.clock.advanceMinutes(fake(h).checkoutLifeMinutes + CHECKOUT_CLOCK_GRACE_MINUTES - 1);
    expect(await checkoutFor(h, customerId)).toEqual(first);
    expect(fake(h).checkouts).toHaveLength(1);
    expect(fake(h).checkoutsAsked).toEqual([session]);
    // Stripe says it expired: replaced, with a key of its own.
    fake(h).checkoutStates.set(session ?? "", "expired");
    await checkoutFor(h, customerId);
    expect(fake(h).checkouts).toHaveLength(2);
  });

  it("replaces one whose stored time passed more than the grace ago without asking about it, under a key with the day and the price", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await freeBuyer(h);
    fake(h).now = () => h.clock.now();
    await checkoutFor(h, customerId);
    const old = fake(h).checkouts[0]?.sessionId ?? "";
    h.clock.advanceMinutes(fake(h).checkoutLifeMinutes + CHECKOUT_CLOCK_GRACE_MINUTES + 1);
    // A read that would fail no longer blocks a new one once the grace is past.
    vi.spyOn(fake(h), "readCheckout").mockRejectedValue(noAnswer());
    const made = await checkoutFor(h, customerId);
    expect(fake(h).checkouts).toHaveLength(2);
    expect(made).toEqual({ kind: "page", url: fake(h).checkouts[1]?.url });
    expect(fake(h).checkoutsAsked).toEqual([]);
    expect(fake(h).checkouts[1]?.idempotencyKey).toBe(keyOf(customerId, cus, old, today(h)));
  });

  it("puts the first charge at the end of a granted plan more than three days off, and keys the checkout by it", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await bought(h);
    expect((await h.ambaron.billing.redeemCredit(who.customerId)).kind).toBe("granted");
    const [grant] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: planGrants.id, endsAt: planGrants.endsAt })
        .from(planGrants)
        .where(eq(planGrants.customerId, who.customerId)),
    );
    if (!grant) {
      throw new Error("no grant was written");
    }
    const cus = FakePayments.customerIdFor(who.customerId);
    fake(h).present.set(cus, { plan: "free", providerSubscriptionId: null, status: "none" });
    expect((await checkoutFor(h, who.customerId)).kind).toBe("page");
    const trial = String(Math.floor(grant.endsAt.getTime() / 1000));
    expect(fake(h).checkouts.at(-1)).toMatchObject({
      trialEnd: grant.endsAt,
      idempotencyKey: keyOf(who.customerId, cus, "first", today(h), SMALL_QUARTER_PRICE, trial),
    });

    // A grant that ends inside CHECKOUT_TRIAL_MIN_HOURS, on our clock set to the database's: the
    // first charge is at once, and the key says so.
    const old = fake(h).checkouts.at(-1)?.sessionId ?? "";
    fake(h).checkoutStates.set(old, "expired");
    h.clock.advanceMinutes(Math.ceil((Date.now() - h.clock.now().getTime()) / 60_000));
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(planGrants)
        .set({ endsAt: sql`now() + make_interval(hours => ${CHECKOUT_TRIAL_MIN_HOURS - 1}::int)` })
        .where(eq(planGrants.id, grant.id)),
    );
    expect((await checkoutFor(h, who.customerId)).kind).toBe("page");
    expect(fake(h).checkouts.at(-1)).toMatchObject({
      trialEnd: undefined,
      idempotencyKey: keyOf(who.customerId, cus, old, today(h)),
    });
  });

  it("reuses an open checkout only when its first charge's time matches, and gives back the time the session holds", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await bought(h);
    const cus = FakePayments.customerIdFor(who.customerId);
    fake(h).present.set(cus, { plan: "free", providerSubscriptionId: null, status: "none" });
    // Opened before the quarter is redeemed: charged at once, no day is given, and the pass's
    // credit comes off its first bill.
    const before = await checkoutFor(h, who.customerId);
    expect(before).toEqual({ kind: "page", url: fake(h).checkouts[0]?.url, creditCents: 3000 });
    const first = fake(h).checkouts[0]?.sessionId ?? "";
    // The quarter is redeemed (which expires that checkout, to free the credit it held), and the
    // same plan and term are asked for again.
    const redeemed = await h.ambaron.billing.redeemCredit(who.customerId);
    if (redeemed.kind !== "granted") {
      throw new Error("no quarter was granted");
    }
    const after = await checkoutFor(h, who.customerId);
    // The open session with no trial was expired, not handed back under the quarter's date.
    expect(fake(h).planCheckoutsExpired).toEqual([first]);
    expect(fake(h).checkouts).toHaveLength(2);
    const second = fake(h).checkouts[1];
    expect(second?.trialEnd).toEqual(redeemed.endsAt);
    const held = new Date(Math.floor(redeemed.endsAt.getTime() / 1000) * 1000);
    expect(after).toEqual({ kind: "page", url: second?.url, firstPaymentAt: held });
    // Asked again with the same terms: the same session, and its own time read back from it.
    expect(await checkoutFor(h, who.customerId)).toEqual(after);
    expect(fake(h).checkouts).toHaveLength(2);
  });

  it("puts no trial on a checkout for the household plan during a grant, which covers only the smaller plan", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await bought(h);
    expect((await h.ambaron.billing.redeemCredit(who.customerId)).kind).toBe("granted");
    const cus = FakePayments.customerIdFor(who.customerId);
    fake(h).present.set(cus, { plan: "free", providerSubscriptionId: null, status: "none" });
    for (const term of ["quarter", "year"] as const) {
      const old = fake(h).checkouts.at(-1)?.sessionId;
      if (old) {
        fake(h).checkoutStates.set(old, "expired");
      }
      expect(
        (await h.ambaron.billing.planCheckout(who.customerId, "owner_household", term)).kind,
      ).toBe("page");
      expect(fake(h).checkouts.at(-1)?.trialEnd, term).toBeUndefined();
    }
  });

  it("makes none blind when the last one cannot be read", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await freeBuyer(h);
    await checkoutFor(h, customerId);
    vi.spyOn(fake(h), "readCheckout").mockRejectedValue(noAnswer());
    expect(await checkoutFor(h, customerId)).toEqual({ kind: "failed" });
    expect(fake(h).checkouts).toHaveLength(1);
  });

  it("makes none for a buyer the provider says has a plan, or owes a payment, and stores what it says", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus } = await boundBuyer(h);
    fake(h).present.set(cus, paidState("sub_paid1"));
    expect(await checkoutFor(h, customerId)).toEqual({ kind: "has_subscription" });
    // Another plan or term is refused the same way: a second subscription is never sold.
    expect(await h.ambaron.billing.planCheckout(customerId, "owner_household", "year")).toEqual({
      kind: "has_subscription",
    });
    expect((await stored(h, customerId)).plan).toBe("owner_small");
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
    // Its payment failed: the plan while Stripe retries it, then Free once it stopped retrying,
    // and still collectable either way, so no second subscription is sold.
    for (const status of ["past_due", "unpaid"] as const) {
      fake(h).present.set(cus, paidState("sub_paid1", { plan: planOf(status), status }));
      expect(await checkoutFor(h, customerId), status).toEqual({
        kind: "has_subscription",
      });
      expect(await stored(h, customerId), status).toMatchObject({
        plan: planOf(status),
        row: { status },
      });
    }
    expect(fake(h).checkouts).toEqual([]);
    // Moving into the retry sent nothing; Stripe stopping its retries sent the one back-to-free text.
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT, FREE_NOT_ENDED_TEXT]);
  });

  it("answers off with payments off, for a plan and term with no price and for words that are no plan's, and failed with the provider down, making nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    expect(
      await billingWith(h, { payments: undefined }).planCheckout(customerId, ...SMALL_QUARTER),
    ).toEqual({
      kind: "off",
    });
    // Words from a form that are not one of the plans or terms on sale make nothing.
    for (const [plan, term] of [
      ["fleet", "quarter"],
      ["free", "year"],
      ["owner_small", "month"],
    ] as const) {
      expect(
        await h.ambaron.billing.planCheckout(customerId, plan as never, term as never),
        `${plan}/${term}`,
      ).toEqual({ kind: "off" });
    }
    fake(h).failing = true;
    // Not yet bound: the provider cannot make its customer.
    expect(await checkoutFor(h, customerId)).toEqual({ kind: "failed" });
    fake(h).failing = false;
    // Bound, and then the provider cannot be asked for the plan.
    await h.ambaron.billing.providerCustomerFor(customerId);
    fake(h).failing = true;
    expect(await checkoutFor(h, customerId)).toEqual({ kind: "failed" });
    // Asked, and then the checkout fails.
    fake(h).failing = false;
    fake(h).present.set(FakePayments.customerIdFor(customerId), {
      plan: "free",
      providerSubscriptionId: null,
      status: "none",
    });
    vi.spyOn(fake(h), "createCheckout").mockRejectedValueOnce(refusal());
    expect(await checkoutFor(h, customerId)).toEqual({ kind: "failed" });
    // A price that is not set: off, and nothing is asked of the provider for it.
    fake(h).pricedPlans.delete("owner_small/quarter");
    expect(await checkoutFor(h, customerId)).toEqual({ kind: "off" });
    expect(fake(h).checkouts).toEqual([]);
    expect((await stored(h, customerId)).row?.planCheckoutId).toBeNull();
  });
});

describe("the card set-up and its card", () => {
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
    for (const status of ["active", "trialing", "past_due", "unpaid"] as const) {
      fake(h).present.set(cus, paidState("sub_live1", { status, plan: planOf(status) }));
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
      // The one set-up that can be applied for the buyer, with nothing applied yet.
      expect((await stored(h, customerId)).row).toMatchObject({
        cardSetupId: ready.setupId,
        cardSetupAppliedAt: null,
      });
    }
    vi.spyOn(fake(h), "createCardSetup").mockRejectedValueOnce(refusal());
    expect(await billing.cardSetup(customerId)).toEqual({ kind: "failed" });
  });

  /** A set-up made for this buyer by the card page, and the card taken on the provider's fields. */
  async function setupFor(h: Harness, customerId: string, card = "pm_new1") {
    const setupId = await madeSetup(h, customerId);
    fake(h).finishCardSetup(setupId, card);
    return setupId;
  }

  /** A paying buyer with a set-up made for them and the card taken on the provider's fields. */
  async function finishedSetup(h: Harness) {
    const bought = await paidBuyer(h);
    return { ...bought, setupId: await setupFor(h, bought.customerId) };
  }

  it("gives the subscription the new card once, and a second call for it asks nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus, setupId } = await finishedSetup(h);
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("changed");
    expect(fake(h).subscriptionCards.get("sub_live1")).toBe("pm_new1");
    expect((await stored(h, customerId)).row?.cardSetupAppliedAt).toEqual(h.clock.now());
    const read = vi.spyOn(fake(h), "readCardSetup");
    const asked = fake(h).presentAsked.length;
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("changed");
    expect(read).not.toHaveBeenCalled();
    expect(fake(h).presentAsked).toHaveLength(asked);
    expect(fake(h).cardRequests).toEqual([
      { providerCustomerId: cus, providerSubscriptionId: "sub_live1", paymentMethodId: "pm_new1" },
    ]);
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });

  it("never applies a set-up the card page made before its last, so an old card is never restored", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    // A was made and the page loaded again before A took a card, so B replaced it; then A's card
    // was taken all the same, in a tab still open on A.
    const cardA = await madeSetup(h, customerId);
    const cardB = await madeSetup(h, customerId);
    fake(h).finishCardSetup(cardA, "pm_cardA1");
    fake(h).finishCardSetup(cardB, "pm_cardB1");
    expect(await h.ambaron.billing.applyCard(customerId, cardB)).toBe("changed");
    const read = vi.spyOn(fake(h), "readCardSetup");
    // A's form sent again, or its delivery late: refused before anything is asked.
    expect(await h.ambaron.billing.applyCard(customerId, cardA)).toBe("refused");
    expect(read).not.toHaveBeenCalled();
    expect(fake(h).subscriptionCards.get("sub_live1")).toBe("pm_cardB1");
    expect(fake(h).cardRequests).toHaveLength(1);
  });

  it("refuses a set-up of another buyer's, or one whose tag names another buyer", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, setupId } = await finishedSetup(h);
    const other = await paidBuyer(h, "sub_other1");
    const theirs = await setupFor(h, other.customerId);
    expect(await h.ambaron.billing.applyCard(customerId, theirs)).toBe("refused");
    expect(await h.ambaron.billing.applyCard(other.customerId, setupId)).toBe("refused");
    // Our own set-up, but its tag says it was made for someone else.
    const tagged = fake(h).cardSetups.get(setupId);
    if (!tagged) {
      throw new Error("the set-up should be kept");
    }
    fake(h).cardSetups.set(setupId, { ...tagged, customerRef: other.customerId });
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("refused");
    expect(fake(h).cardRequests).toEqual([]);
  });

  it("answers each outcome of a set-up that cannot be applied, and gives no card", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus, setupId } = await finishedSetup(h);
    expect(await billingWith(h, { payments: undefined }).applyCard(customerId, setupId)).toBe(
      "off",
    );
    const stranger = newPhone();
    await h.text(stranger, "hello");
    const unbound = (await h.scopeFor(stranger)).customerId;
    expect(await h.ambaron.billing.applyCard(unbound, setupId)).toBe("refused");
    for (const odd of ["pm_new1", "seti_1/../x", "", "seti_", "seti_unknown1"]) {
      expect(await h.ambaron.billing.applyCard(customerId, odd), odd).toBe("refused");
    }
    const tagged = fake(h).cardSetups.get(setupId);
    if (!tagged) {
      throw new Error("the set-up should be kept");
    }
    // Not tagged as ours.
    fake(h).cardSetups.set(setupId, { ...tagged, ours: false });
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("refused");
    // Still being confirmed at the provider: its delivery applies it.
    for (const status of ["processing", "requires_action", "requires_confirmation"]) {
      fake(h).cardSetups.set(setupId, { ...tagged, status, paymentMethodId: null });
      expect(await h.ambaron.billing.applyCard(customerId, setupId), status).toBe("not_confirmed");
    }
    // Failed, or never given a card.
    for (const status of ["requires_payment_method", "canceled"]) {
      fake(h).cardSetups.set(setupId, { ...tagged, status, paymentMethodId: null });
      expect(await h.ambaron.billing.applyCard(customerId, setupId), status).toBe("not_finished");
    }
    fake(h).cardSetups.set(setupId, tagged);
    // No subscription whose card can change.
    fake(h).present.set(cus, {
      plan: "free",
      providerSubscriptionId: "sub_live1",
      status: "canceled",
    });
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("refused");
    fake(h).present.set(cus, paidState("sub_live1"));
    // The provider refuses the card.
    vi.spyOn(fake(h), "setSubscriptionCard").mockRejectedValueOnce(refusal());
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("refused");
    expect(fake(h).subscriptionCards.size).toBe(0);
    expect(fake(h).cardRequests).toEqual([]);
    expect((await stored(h, customerId)).row?.cardSetupAppliedAt).toBeNull();
  });

  it("writes nothing when the subscription already charges the set-up's card", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, setupId } = await finishedSetup(h);
    fake(h).subscriptionCards.set("sub_live1", "pm_new1");
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("changed");
    expect(fake(h).cardRequests).toEqual([]);
    expect((await stored(h, customerId)).row?.cardSetupAppliedAt).not.toBeNull();
  });

  it("finds out a card request whose answer was lost by reading the card, and writes only when it is not set", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, setupId } = await finishedSetup(h);
    const payments = fake(h);
    // The set-up cannot be read, or answers 429.
    payments.failing = true;
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("not_confirmed");
    payments.failing = false;
    vi.spyOn(payments, "readCardSetup").mockRejectedValueOnce(tooMany());
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("not_confirmed");
    // The plan cannot be asked for after it.
    vi.spyOn(payments, "presentState").mockRejectedValueOnce(
      new PaymentsError("the stand-in payment provider cannot say"),
    );
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("not_confirmed");
    // The subscription's card cannot be read first.
    vi.spyOn(payments, "readSubscription").mockRejectedValueOnce(tooMany());
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("not_confirmed");
    expect(payments.cardRequests).toEqual([]);
    // Lost before it took: sent once, and the read after it finds no change. Its outcome is
    // unknown, so its claim is kept until it runs out: no other card crosses it meanwhile.
    payments.loseNext = { call: "setSubscriptionCard", took: false };
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("not_confirmed");
    expect(payments.cardRequests).toHaveLength(1);
    expect((await stored(h, customerId)).row?.changePendingUntil).toEqual(
      new Date(h.clock.now().getTime() + CHANGE_CLAIM_SECONDS * 1000),
    );
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("not_confirmed");
    expect(payments.cardRequests).toHaveLength(1);
    h.clock.advanceMinutes(1);
    // Lost after it took: the read after it finds the card set.
    payments.loseNext = { call: "setSubscriptionCard", took: true };
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("changed");
    expect(payments.cardRequests).toHaveLength(2);
    expect(payments.subscriptionCards.get("sub_live1")).toBe("pm_new1");
    // A 429 on the write of a newer set-up is not a refusal: what it did is read.
    const newer = await setupFor(h, customerId, "pm_new2");
    vi.spyOn(payments, "setSubscriptionCard").mockRejectedValueOnce(tooMany());
    expect(await h.ambaron.billing.applyCard(customerId, newer)).toBe("not_confirmed");
    expect(payments.subscriptionCards.get("sub_live1")).toBe("pm_new1");
  });
});

describe("the provider's delivery about a card set-up", () => {
  function setupDelivery(h: Harness, object: Record<string, unknown>, id = "evt_setup1") {
    return deliver(h, { id, type: "setup_intent.succeeded", data: { object } });
  }

  async function finishedSetup(h: Harness) {
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    const cus = await h.ambaron.billing.providerCustomerFor(customerId);
    fake(h).present.set(cus, paidState("sub_live1"));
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
    const answer = await setupDelivery(h, {
      id: setupId,
      object: "setup_intent",
      customer: cus,
      status: "succeeded",
      payment_method: "pm_fromTheDelivery1",
    });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ status: "received" });
    expect(fake(h).subscriptionCards.get("sub_live1")).toBe("pm_new1");
    expect(ingest).not.toHaveBeenCalled();
    expect(h.model.requests).toHaveLength(asked);
  });

  it("writes nothing more for a delivery after the page applied the card, or sent again", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus, setupId } = await finishedSetup(h);
    expect(await h.ambaron.billing.applyCard(customerId, setupId)).toBe("changed");
    for (const id of ["evt_setup1", "evt_setup2"]) {
      const answer = await setupDelivery(h, { id: setupId, customer: cus }, id);
      expect(answer.status).toBe(200);
    }
    expect(fake(h).cardRequests).toHaveLength(1);
  });

  it("reads first when sent again after a write whose outcome was unknown, and writes no second time", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus, setupId } = await finishedSetup(h);
    const payments = fake(h);
    const real = payments.readSubscription.bind(payments);
    // The write takes, its answer is lost, and the read after it cannot be had either.
    payments.loseNext = { call: "setSubscriptionCard", took: true };
    vi.spyOn(payments, "readSubscription")
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(noAnswer());
    const first = await setupDelivery(h, { id: setupId, customer: cus });
    expect(first.status).toBe(500);
    expect((await stored(h, customerId)).row?.cardSetupAppliedAt).toBeNull();
    // Stripe sends it again later, once the claim the unknown write kept has run out: the card is
    // read as set, and nothing is written.
    h.clock.advanceMinutes(1);
    const again = await setupDelivery(h, { id: setupId, customer: cus });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ status: "received" });
    expect(payments.cardRequests).toHaveLength(1);
    expect((await stored(h, customerId)).row?.cardSetupAppliedAt).not.toBeNull();
  });

  it("acknowledges a late delivery for a set-up the card page has since replaced, and keeps the newer card", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    const cus = await h.ambaron.billing.providerCustomerFor(customerId);
    fake(h).present.set(cus, paidState("sub_live1"));
    // The page loaded twice before the first set-up took a card; then both took one.
    const setupId = await madeSetup(h, customerId);
    const newer = await madeSetup(h, customerId);
    fake(h).finishCardSetup(setupId, "pm_new1");
    fake(h).finishCardSetup(newer, "pm_newer1");
    expect(await h.ambaron.billing.applyCard(customerId, newer)).toBe("changed");
    const late = await setupDelivery(h, { id: setupId, customer: cus });
    expect(late.status).toBe(200);
    expect(await late.json()).toEqual({ status: "ignored" });
    expect(fake(h).subscriptionCards.get("sub_live1")).toBe("pm_newer1");
    expect(fake(h).cardRequests).toHaveLength(1);
  });

  it("acknowledges a set-up for nobody, or one not ours, and changes nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus, setupId } = await finishedSetup(h);
    const said = vi.spyOn(console, "info");
    for (const customer of ["cus_boundToNobody1", null]) {
      const answer = await setupDelivery(h, { id: setupId, customer });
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
    const notOurs = await setupDelivery(h, { id: setupId, customer: cus });
    expect(notOurs.status).toBe(200);
    expect(await notOurs.json()).toEqual({ status: "ignored" });
    expect(fake(h).cardRequests).toEqual([]);
  });

  it("answers 500 when the provider is down or answers 429, so Stripe sends it again, and 500 to an object it cannot read", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { cus, setupId } = await finishedSetup(h);
    fake(h).failing = true;
    const down = await setupDelivery(h, { id: setupId, customer: cus });
    expect(down.status).toBe(500);
    fake(h).failing = false;
    vi.spyOn(fake(h), "readCardSetup").mockRejectedValueOnce(tooMany());
    const busy = await setupDelivery(h, { id: setupId, customer: cus });
    expect(busy.status).toBe(500);
    expect(fake(h).cardRequests).toEqual([]);
    // Sent again by Stripe once the provider answers: applied.
    const again = await setupDelivery(h, { id: setupId, customer: cus });
    expect(again.status).toBe(200);
    expect(fake(h).subscriptionCards.get("sub_live1")).toBe("pm_new1");
    const unreadable = await setupDelivery(h, { id: setupId }, "evt_setup2");
    expect(unreadable.status).toBe(500);
  });

  it("refuses a delivery with a bad signature and reaches nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { cus, setupId } = await finishedSetup(h);
    const applied = vi.spyOn(h.ambaron.billing, "applyCard");
    const signed = fake(h).signedDelivery(
      {
        id: "evt_setup1",
        type: "setup_intent.succeeded",
        data: { object: { id: setupId, customer: cus } },
      },
      h.clock.now(),
    );
    const answer = await h.ambaron.http.request("/webhooks/stripe", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": signed.signature.replace(/v1=.*/, `v1=${"0".repeat(64)}`),
      },
      body: signed.body,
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

describe("an answer a later ask has passed authorises nothing", () => {
  it("makes no checkout on it", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await freeBuyer(h);
    expect(
      await overtaken(h, cus, () =>
        h.ambaron.billing.planCheckout(customerId, "owner_small", "quarter"),
      ),
    ).toEqual({
      kind: "failed",
    });
    expect(fake(h).checkouts).toEqual([]);
  });

  it("makes no card set-up on it", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await paidBuyer(h);
    const billing = billingWith(h, { publishableKey: KEY });
    expect(await overtaken(h, cus, () => billing.cardSetup(customerId))).toEqual({
      kind: "failed",
    });
    expect(fake(h).cardSetups.size).toBe(0);
  });

  it("gives no card on it", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await paidBuyer(h);
    const ready = await billingWith(h, { publishableKey: KEY }).cardSetup(customerId);
    if (ready.kind !== "ready") {
      throw new Error("the set-up should be ready");
    }
    fake(h).finishCardSetup(ready.setupId, "pm_new1");
    expect(
      await overtaken(h, cus, () => h.ambaron.billing.applyCard(customerId, ready.setupId)),
    ).toBe("not_confirmed");
    expect(fake(h).cardRequests).toEqual([]);
  });
});

describe("what the page is told of an ask still owed", () => {
  it("says checking while an ask is owed, under the real refresh with the provider's read failing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    expect((await h.ambaron.billing.planBilling(customerId)).checking).toBe(false);
    fake(h).failing = true;
    expect(await h.ambaron.billing.refresh(customerId)).toBe(false);
    expect((await stored(h, customerId)).row?.reconcileDueAt).toEqual(
      inMinutes(h, RECONCILE_FIRST_MINUTES),
    );
    expect((await h.ambaron.billing.planBilling(customerId)).checking).toBe(true);
    fake(h).failing = false;
    expect(await h.ambaron.billing.refresh(customerId)).toBe(true);
    expect((await h.ambaron.billing.planBilling(customerId)).checking).toBe(false);
  });
});

describe("rights", () => {
  it("leaves the run role unable to read billing_accounts, the facts of managing a plan among it", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    const scope = customerScope(h.ambaron.db, customerId);
    for (const attempt of [
      () => scope.run((tx) => tx.select().from(billingAccounts)),
      () =>
        scope.run((tx) =>
          tx
            .select({
              ends: billingAccounts.endsAtPeriodEnd,
              until: billingAccounts.periodEndsAt,
              checkout: billingAccounts.planCheckoutId,
              setup: billingAccounts.cardSetupId,
            })
            .from(billingAccounts),
        ),
      () => scope.run((tx) => tx.update(billingAccounts).set({ endsAtPeriodEnd: true })),
      () => scope.run((tx) => tx.update(billingAccounts).set({ cardSetupId: "seti_forged1" })),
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

describe("each cancel acts only on the kind of subscription its form was shown for", () => {
  it("deletes nothing for a renewing plan's form sent after the payment failed", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus } = await paidBuyer(h);
    // The page showed the plan renewing; before the form came back, the payment failed.
    for (const status of ["past_due", "unpaid"] as const) {
      fake(h).present.set(cus, paidState("sub_live1", { plan: planOf(status), status }));
      expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId), status).toBe(
        "nothing_to_change",
      );
      expect(await h.ambaron.billing.resume(customerId), status).toBe("nothing_to_change");
      expect(fake(h).cancelRequests).toEqual([]);
      expect(fake(h).endRequests).toEqual([]);
      // The page the buyer goes back to shows the failed payment's state, with its own button.
      expect(await stored(h, customerId)).toMatchObject({
        plan: planOf(status),
        row: { status, changePendingUntil: null },
      });
    }
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT, FREE_NOT_ENDED_TEXT]);
  });

  it("cancels nothing for a failed payment's form sent after the payment went through", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { phone, customerId, cus } = await retryingBuyer(h);
    // The payment went through before the form came back.
    fake(h).present.set(cus, paidState("sub_due1"));
    expect(await h.ambaron.billing.cancelNow(customerId)).toBe("nothing_to_change");
    expect(fake(h).cancelRequests).toEqual([]);
    expect(fake(h).endRequests).toEqual([]);
    expect(await stored(h, customerId)).toMatchObject({
      plan: "owner_small",
      row: { status: "active", changePendingUntil: null },
    });
    // Paid all along: no second welcome.
    expect(h.messaging.bodies(phone)).toEqual(["hi", NOW_PAID_TEXT]);
  });
});

describe("a change whose outcome is not known", () => {
  it("is owed to housekeeping before its request is sent", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    const payments = fake(h);
    const real = payments.setEndAtPeriodEnd.bind(payments);
    let owedWhenSent: Date | null | undefined;
    vi.spyOn(payments, "setEndAtPeriodEnd").mockImplementationOnce(async (input) => {
      owedWhenSent = (await stored(h, customerId)).row?.reconcileDueAt;
      return real(input);
    });
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("done");
    // A worker that stopped right after sending would have left housekeeping this ask.
    expect(owedWhenSent).toEqual(inMinutes(h, RECONCILE_FIRST_MINUTES));
    // Resolved: the read after it was applied, and the ask is no longer owed.
    expect((await stored(h, customerId)).row).toMatchObject({
      reconcileDueAt: null,
      changePendingUntil: null,
    });
  });

  it("is owed before a cancel at once is sent too", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await boundBuyer(h);
    fake(h).present.set(cus, {
      plan: "free",
      providerSubscriptionId: "sub_due1",
      status: "unpaid",
    });
    const payments = fake(h);
    const real = payments.cancelNow.bind(payments);
    let owedWhenSent: Date | null | undefined;
    vi.spyOn(payments, "cancelNow").mockImplementationOnce(async (input) => {
      owedWhenSent = (await stored(h, customerId)).row?.reconcileDueAt;
      return real(input);
    });
    expect(await h.ambaron.billing.cancelNow(customerId)).toBe("done");
    expect(owedWhenSent).toEqual(inMinutes(h, RECONCILE_FIRST_MINUTES));
  });

  it("keeps its claim until it runs out, so no other change crosses one that may still land", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    const payments = fake(h);
    payments.loseNext = { call: "setEndAtPeriodEnd", took: false };
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_confirmed");
    expect((await stored(h, customerId)).row).toMatchObject({
      changePendingUntil: new Date(h.clock.now().getTime() + CHANGE_CLAIM_SECONDS * 1000),
      reconcileDueAt: inMinutes(h, RECONCILE_FIRST_MINUTES),
    });
    // A keep and a second cancel inside its sixty seconds send nothing, and ask nothing.
    const asked = payments.presentAsked.length;
    expect(await h.ambaron.billing.resume(customerId)).toBe("not_reached");
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_reached");
    expect(payments.presentAsked).toHaveLength(asked);
    expect(payments.endRequests).toHaveLength(1);
    // Once it has run out, the next press goes through and releases its own claim.
    h.clock.advanceMinutes(1);
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("done");
    expect(payments.endRequests).toHaveLength(2);
    expect((await stored(h, customerId)).row?.changePendingUntil).toBeNull();
  });

  it("keeps its claim when the read after a lost request fails, and releases it when the read shows the change", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    const payments = fake(h);
    const real = payments.presentState.bind(payments);
    payments.loseNext = { call: "setEndAtPeriodEnd", took: true };
    vi.spyOn(payments, "presentState")
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(new PaymentsError("the stand-in payment provider cannot say"));
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_confirmed");
    expect((await stored(h, customerId)).row?.changePendingUntil).not.toBeNull();
    h.clock.advanceMinutes(1);
    // Lost after it took, and the read after it shows it: resolved, so released.
    payments.loseNext = { call: "setEndAtPeriodEnd", took: true };
    expect(await h.ambaron.billing.resume(customerId)).toBe("done");
    expect((await stored(h, customerId)).row?.changePendingUntil).toBeNull();
  });

  it("releases only the claim its own operation set", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await paidBuyer(h);
    const target = { customerId, provider: fake(h).name, providerCustomerId: cus };
    const inSeconds = (seconds: number) => new Date(h.clock.now().getTime() + seconds * 1000);
    const first = inSeconds(CHANGE_CLAIM_SECONDS);
    expect(
      await claimPlanChange(h.ambaron.db, { ...target, now: h.clock.now(), until: first }),
    ).toBe(true);
    // The first ran out, and another operation took the claim.
    h.clock.advanceMinutes(2);
    const second = inSeconds(CHANGE_CLAIM_SECONDS);
    expect(
      await claimPlanChange(h.ambaron.db, { ...target, now: h.clock.now(), until: second }),
    ).toBe(true);
    // The first operation's late release leaves the second's claim standing.
    await releasePlanChange(h.ambaron.db, { customerId, until: first });
    expect((await stored(h, customerId)).row?.changePendingUntil).toEqual(second);
    expect(await h.ambaron.billing.cancelAtPeriodEnd(customerId)).toBe("not_reached");
    await releasePlanChange(h.ambaron.db, { customerId, until: second });
    expect((await stored(h, customerId)).row?.changePendingUntil).toBeNull();
  });
});

describe("a cancel at once is confirmed by reading that subscription", () => {
  /** A paying buyer whose payment Stripe is retrying, as stored. */
  const overdueBuyer = (h: Harness) => retryingBuyer(h);

  it("is done when that subscription reads cancelled, even when the plan's lookup now names another", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await overdueBuyer(h);
    const payments = fake(h);
    const real = payments.cancelNow.bind(payments);
    const read = vi.spyOn(payments, "readSubscription");
    vi.spyOn(payments, "cancelNow").mockImplementationOnce(async (input) => {
      await real(input);
      // A newer subscription that ended is what the lookup names from now on.
      payments.present.set(cus, {
        plan: "free",
        providerSubscriptionId: "sub_newer2",
        status: "canceled",
      });
    });
    expect(await h.ambaron.billing.cancelNow(customerId)).toBe("done");
    expect(read.mock.calls).toEqual([
      [{ providerCustomerId: cus, providerSubscriptionId: "sub_due1" }],
    ]);
  });

  it("is not done when the request answered and that subscription does not read cancelled, whatever the lookup names", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await overdueBuyer(h);
    const payments = fake(h);
    // The request is answered, and yet the subscription stands; the lookup names an ended one.
    vi.spyOn(payments, "cancelNow").mockImplementationOnce(async () => {
      payments.subscriptionStates.set("sub_due1", { providerCustomerId: cus, status: "past_due" });
      payments.present.set(cus, {
        plan: "free",
        providerSubscriptionId: "sub_newer2",
        status: "canceled",
      });
    });
    expect(await h.ambaron.billing.cancelNow(customerId)).toBe("not_confirmed");
    // Its request was answered, so its outcome is known and its claim released; an ask is owed.
    expect((await stored(h, customerId)).row).toMatchObject({
      changePendingUntil: null,
      reconcileDueAt: inMinutes(h, RECONCILE_FIRST_MINUTES),
    });
  });

  it("is not done when the request was lost and the lookup names another ended subscription", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await overdueBuyer(h);
    const payments = fake(h);
    payments.subscriptionStates.set("sub_due1", { providerCustomerId: cus, status: "past_due" });
    payments.loseNext = { call: "cancelNow", took: false };
    const real = payments.cancelNow.bind(payments);
    vi.spyOn(payments, "cancelNow").mockImplementationOnce(async (input) => {
      payments.present.set(cus, {
        plan: "free",
        providerSubscriptionId: "sub_newer2",
        status: "canceled",
      });
      return real(input);
    });
    expect(await h.ambaron.billing.cancelNow(customerId)).toBe("not_confirmed");
    // Unknown, and not shown: the claim is kept until it runs out.
    expect((await stored(h, customerId)).row?.changePendingUntil).not.toBeNull();
  });

  it("is not done when that subscription cannot be read after it", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await overdueBuyer(h);
    vi.spyOn(fake(h), "readSubscription").mockRejectedValueOnce(noAnswer());
    expect(await h.ambaron.billing.cancelNow(customerId)).toBe("not_confirmed");
    expect(fake(h).cancelRequests).toHaveLength(1);
    expect((await stored(h, customerId)).row).toMatchObject({
      changePendingUntil: null,
      reconcileDueAt: inMinutes(h, RECONCILE_FIRST_MINUTES),
    });
  });
});

describe("a card set-up is applied under the buyer's change claim", () => {
  /** Holds the next read of a subscription inside the claim until the test lets it go. */
  function holdSubscriptionRead(h: Harness) {
    const payments = fake(h);
    const real = payments.readSubscription.bind(payments);
    const held = gate();
    vi.spyOn(payments, "readSubscription").mockImplementationOnce(async (input) => {
      held.enter();
      await held.opened;
      return real(input);
    });
    return held;
  }

  it("ends two interleaving set-ups with the latest one's card, and the latest one marked", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await paidBuyer(h);
    const payments = fake(h);
    const cardA = await madeSetup(h, customerId);
    payments.finishCardSetup(cardA, "pm_cardA1");
    const held = holdSubscriptionRead(h);
    const applyingA = h.ambaron.billing.applyCard(customerId, cardA);
    await held.entered;
    // Meanwhile a newer set-up is stored for the buyer and its card taken.
    const b = await payments.createCardSetup({ providerCustomerId: cus, customerRef: customerId });
    expect(
      await storeCardSetup(h.ambaron.db, {
        customerId,
        provider: payments.name,
        providerCustomerId: cus,
        setupId: b.setupId,
      }),
    ).toBe(true);
    payments.finishCardSetup(b.setupId, "pm_cardB1");
    // B's form comes back while A holds the claim: nothing is written for it now.
    expect(await h.ambaron.billing.applyCard(customerId, b.setupId)).toBe("not_confirmed");
    held.release();
    // A wrote its card, but it is no longer the set-up last made, so it is not "changed".
    expect(await applyingA).toBe("refused");
    // B's delivery, sent again by Stripe: B's card is written, and B is marked.
    expect(await h.ambaron.billing.applyCard(customerId, b.setupId)).toBe("changed");
    expect(payments.subscriptionCards.get("sub_live1")).toBe("pm_cardB1");
    const row = (await stored(h, customerId)).row;
    expect(row?.cardSetupId).toBe(b.setupId);
    expect(row?.cardSetupAppliedAt).not.toBeNull();
    expect(payments.cardRequests.map((request) => request.paymentMethodId)).toEqual([
      "pm_cardA1",
      "pm_cardB1",
    ]);
  });

  it("sends one write when the form and the delivery for one set-up come at once", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId, cus } = await paidBuyer(h);
    const setupId = await madeSetup(h, customerId);
    fake(h).finishCardSetup(setupId, "pm_new1");
    const held = holdSubscriptionRead(h);
    const form = h.ambaron.billing.applyCard(customerId, setupId);
    await held.entered;
    const delivery = {
      id: "evt_setupAtOnce1",
      type: "setup_intent.succeeded",
      data: { object: { id: setupId, customer: cus } },
    };
    // The claim is the form's: the delivery is answered with an error, so Stripe sends it again.
    expect((await deliver(h, delivery)).status).toBe(500);
    held.release();
    expect(await form).toBe("changed");
    const again = await deliver(h, delivery);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ status: "received" });
    expect(fake(h).cardRequests).toHaveLength(1);
  });
});

describe("loading the card page again", () => {
  it("applies a set-up Stripe took and never threw away, and makes no new one", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    const billing = billingWith(h, { publishableKey: KEY });
    const setupId = await madeSetup(h, customerId);
    fake(h).finishCardSetup(setupId, "pm_new1");
    const made = fake(h).cardSetups.size;
    // The browser lost Stripe's answer, and the buyer loads the page again.
    expect(await billing.cardSetup(customerId)).toEqual({ kind: "saved" });
    expect(fake(h).cardSetups.size).toBe(made);
    expect(fake(h).subscriptionCards.get("sub_live1")).toBe("pm_new1");
    const row = (await stored(h, customerId)).row;
    expect(row?.cardSetupId).toBe(setupId);
    expect(row?.cardSetupAppliedAt).not.toBeNull();
    // Applied now, so the next load makes a new set-up.
    expect(await billing.cardSetup(customerId)).toMatchObject({ kind: "ready" });
    expect(fake(h).cardSetups.size).toBe(made + 1);
  });

  it("answers pending, and makes no new set-up, while Stripe is still confirming the last one or it cannot be applied now", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    const billing = billingWith(h, { publishableKey: KEY });
    const setupId = await madeSetup(h, customerId);
    const made = fake(h).cardSetups.size;
    const kept = fake(h).cardSetups.get(setupId);
    if (!kept) {
      throw new Error("the set-up should be kept");
    }
    for (const status of ["processing", "requires_action", "requires_confirmation"]) {
      fake(h).cardSetups.set(setupId, { ...kept, status });
      expect(await billing.cardSetup(customerId), status).toEqual({ kind: "pending" });
    }
    // Succeeded, and the subscription's card cannot be read to apply it.
    fake(h).finishCardSetup(setupId, "pm_new1");
    vi.spyOn(fake(h), "readSubscription").mockRejectedValueOnce(noAnswer());
    expect(await billing.cardSetup(customerId)).toEqual({ kind: "pending" });
    expect(fake(h).cardSetups.size).toBe(made);
    expect((await stored(h, customerId)).row?.cardSetupId).toBe(setupId);
  });

  it("replaces a set-up that took no card, or that the provider refuses to read, and fails when it cannot be read", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const { customerId } = await paidBuyer(h);
    const billing = billingWith(h, { publishableKey: KEY });
    const first = await madeSetup(h, customerId);
    // No card taken on it: replaced.
    const second = await billing.cardSetup(customerId);
    if (second.kind !== "ready") {
      throw new Error("the set-up should be ready");
    }
    expect(second.setupId).not.toBe(first);
    // Not found at the provider: replaced.
    fake(h).cardSetups.delete(second.setupId);
    const third = await billing.cardSetup(customerId);
    if (third.kind !== "ready") {
      throw new Error("the set-up should be ready");
    }
    // The provider does not answer: nothing is made blind.
    vi.spyOn(fake(h), "readCardSetup").mockRejectedValueOnce(noAnswer());
    const made = fake(h).cardSetups.size;
    expect(await billing.cardSetup(customerId)).toEqual({ kind: "failed" });
    expect(fake(h).cardSetups.size).toBe(made);
    expect((await stored(h, customerId)).row?.cardSetupId).toBe(third.setupId);
  });
});
