// The Buying Pass's 90 days of Plus taken at a plan's checkout (src/billing/pass-credit.ts and
// src/billing/service.ts; docs/billing.md, "The free quarter with a Buying Pass"): the credit's
// one-time coupon goes on a checkout for either plan and term, the credit is set aside for that
// checkout while it can be paid, used only when a read shows the checkout complete with the coupon,
// and freed when one shows it expired; a redeem expires an open one first; a credit that cannot be
// used, or a checkout with a trial, carries none; and the checkout's return, a delivery and
// housekeeping each settle it. Everything goes through the stand-in payment provider and PGlite;
// nothing reaches the network.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAccountView } from "../src/account/account-view.js";
import { recordPassCredit } from "../src/billing/pass-credit.js";
import { creditCouponId, PaymentsError } from "../src/billing/payments.js";
import { CHECKOUT_CLOCK_GRACE_MINUTES } from "../src/billing/service.js";
import { idempotencyKey } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import { passCredits, passes } from "../src/db/schema/pass.js";
import { billingAccounts } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness, replyOnce } from "./helpers.js";
import { bought, deliver, eventId, fake } from "./pass-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await database.close();
});

const refusal = () => new PaymentsError("Stripe refused the request", { status: 400, code: 4 });
const noAnswer = () => new PaymentsError("Stripe could not be reached or did not answer in time");

/** The value of the credit's coupon: the smaller plan's quarterly price. */
const quarterCents = (h: Harness) => h.ambaron.config.OWNER_SMALL_QUARTER_DOLLARS * 100;

/** The buyer's credits, oldest first. */
async function creditsOf(h: Harness, customerId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(passCredits)
      .where(eq(passCredits.customerId, customerId))
      .orderBy(passCredits.grantedAt),
  );
}

/** The buyer's only credit. */
async function onlyCredit(h: Harness, customerId: string) {
  const rows = await creditsOf(h, customerId);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (!row) {
    throw new Error("no credit");
  }
  return row;
}

/** A buyer with a live pass and its open credit, whom the provider says has no subscription. */
async function passBuyer(h: Harness) {
  const who = await bought(h);
  const cus = await h.ambaron.billing.providerCustomerFor(who.customerId);
  fake(h).present.set(cus, { plan: "free", providerSubscriptionId: null, status: "none" });
  return { ...who, cus };
}

/**
 * A second pass of the buyer's, ended by a purchase, carrying a credit of its own: recorded as a
 * pass going live records it, or written with these dates as SQL from the database's now() (a
 * credit's dates are never changed once written).
 */
async function secondCredit(
  h: Harness,
  customerId: string,
  dates?: { granted: string; lapses: string },
): Promise<string> {
  const [pass] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(passes)
      .values({
        customerId,
        provider: "stand-in",
        providerSessionId: `cs_test_${randomUUID().replaceAll("-", "")}`,
        offeredAt: new Date(),
        status: "ended",
        endReason: "purchased",
        endedAt: sql`now()`,
        amountPaidCents: 9_900,
      })
      .returning({ id: passes.id }),
  );
  if (!pass) {
    throw new Error("no pass was stored");
  }
  await systemRun(h.ambaron.db, (tx) =>
    dates
      ? tx.insert(passCredits).values({
          customerId,
          passId: pass.id,
          grantedAt: sql`now() + ${dates.granted}::interval`,
          lapsesAt: sql`date_trunc('second', now()) + ${dates.lapses}::interval`,
        })
      : recordPassCredit(tx, { customerId, passId: pass.id }),
  );
  const credit = (await creditsOf(h, customerId)).find((row) => row.passId === pass.id);
  if (!credit) {
    throw new Error("no second credit");
  }
  return credit.id;
}

const SMALL_QUARTER = ["owner_small", "quarter"] as const;

describe("the pass's credit on a plan's checkout", () => {
  it("puts the credit's one-time coupon on a checkout for either plan and term, made once, and sets the credit aside for the checkout that holds it", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await passBuyer(h);
    const credit = await onlyCredit(h, who.customerId);
    const couponId = creditCouponId(credit.id);
    const pairs = [
      ["owner_small", "quarter"],
      ["owner_small", "year"],
      ["owner_household", "quarter"],
      ["owner_household", "year"],
    ] as const;
    for (const [plan, term] of pairs) {
      const made = await h.ambaron.billing.planCheckout(who.customerId, plan, term);
      const checkout = fake(h).checkouts.at(-1);
      expect(made, `${plan} ${term}`).toEqual({
        kind: "page",
        url: checkout?.url,
        creditCents: quarterCents(h),
      });
      expect(checkout?.credit).toEqual({ couponId, creditId: credit.id });
      // Set aside for this checkout and no other: the one before it was expired and freed first.
      expect(await onlyCredit(h, who.customerId)).toMatchObject({
        checkoutSessionId: checkout?.sessionId,
        redeemedAt: null,
      });
    }
    expect(fake(h).checkouts).toHaveLength(4);
    expect(fake(h).planCheckoutsExpired).toEqual(
      fake(h)
        .checkouts.slice(0, 3)
        .map((made) => made.sessionId),
    );
    // One coupon for the credit, worth the smaller plan's quarter, redeemable once, until the lapse.
    expect([...fake(h).coupons.keys()]).toEqual([couponId]);
    expect(fake(h).coupons.get(couponId)).toMatchObject({
      creditId: credit.id,
      amountCents: quarterCents(h),
      timesRedeemed: 0,
    });
    expect(new Set(fake(h).couponsAsked)).toEqual(new Set([`pass-credit-coupon-${credit.id}`]));
    // The checkout's key carries the coupon, so one key never asks Stripe for two checkouts.
    const first = fake(h).checkouts[0];
    expect(first?.idempotencyKey).toBe(
      idempotencyKey(
        "plan-checkout",
        who.customerId,
        who.cus,
        "price_standin_owner_small_quarter",
        "no-trial",
        couponId,
        "first",
        h.clock.now().toISOString().slice(0, 10),
      ),
    );
    expect(await h.ambaron.billing.planBilling(who.customerId)).toMatchObject({
      creditHeld: true,
    });
  });

  it("answers a second press with the same checkout and its credit, and makes nothing more", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await passBuyer(h);
    const made = await h.ambaron.billing.planCheckout(who.customerId, ...SMALL_QUARTER);
    expect(await h.ambaron.billing.planCheckout(who.customerId, ...SMALL_QUARTER)).toEqual(made);
    expect(fake(h).checkouts).toHaveLength(1);
    expect(fake(h).planCheckoutsExpired).toEqual([]);
  });

  it("uses the credit only when a read shows the checkout complete with its coupon, and then once", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await passBuyer(h);
    await h.ambaron.billing.planCheckout(who.customerId, "owner_household", "quarter");
    const session = fake(h).checkouts[0]?.sessionId ?? "";
    // Open: the return reads it, and the credit stays set aside and unused.
    await h.ambaron.billing.refresh(who.customerId);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      checkoutSessionId: session,
      redeemedAt: null,
    });
    // Paid: the return's read shows it complete with the coupon, and the credit is used there.
    fake(h).completeCheckout(session);
    await h.ambaron.billing.refresh(who.customerId);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      checkoutSessionId: session,
      redeemedAs: "checkout",
      providerRef: session,
      redeemedAt: expect.any(Date),
    });
    expect(await h.ambaron.billing.planBilling(who.customerId)).toMatchObject({
      creditHeld: false,
    });
    // The account page reads when it was used in the buyer's own scope, for its line.
    const facts = await who.scope.run((tx) =>
      readAccountView(tx, {
        customerId: who.customerId,
        now: h.clock.now(),
        plans: h.ambaron.config,
      }),
    );
    expect(facts?.plan.creditUsedAt).toBeInstanceOf(Date);
    // Nothing is left to redeem, and no quarter is granted beside the coupon.
    expect(await h.ambaron.billing.redeemCredit(who.customerId)).toEqual({ kind: "none" });
  });

  it("frees the credit of a checkout that expired unpaid, so the 90 days can still be started", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await passBuyer(h);
    await h.ambaron.billing.planCheckout(who.customerId, ...SMALL_QUARTER);
    const session = fake(h).checkouts[0]?.sessionId ?? "";
    fake(h).checkoutStates.set(session, "expired");
    await h.ambaron.billing.refresh(who.customerId);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      checkoutSessionId: null,
      redeemedAt: null,
    });
    expect((await h.ambaron.billing.redeemCredit(who.customerId)).kind).toBe("granted");
  });

  it("is settled after a delivery about the buyer", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await passBuyer(h);
    await h.ambaron.billing.planCheckout(who.customerId, ...SMALL_QUARTER);
    const session = fake(h).checkouts[0]?.sessionId ?? "";
    fake(h).completeCheckout(session);
    fake(h).present.set(who.cus, {
      plan: "owner_small",
      providerSubscriptionId: "sub_credit1",
      status: "active",
      endsAtPeriodEnd: false,
      periodEndsAt: new Date("2027-03-01T00:00:00.000Z"),
    });
    const answer = await deliver(h, {
      id: eventId(),
      type: "customer.subscription.created",
      data: { object: { id: "sub_credit1", customer: who.cus, status: "active" } },
    });
    expect(answer.status).toBe(200);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      redeemedAs: "checkout",
      providerRef: session,
    });
  });

  it("is settled by housekeeping once its checkout has passed its end", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await passBuyer(h);
    await h.ambaron.billing.planCheckout(who.customerId, ...SMALL_QUARTER);
    const session = fake(h).checkouts[0]?.sessionId ?? "";
    // Still open by its stored end: housekeeping leaves it.
    await h.ambaron.billing.reconcile();
    expect(fake(h).checkoutsAsked).toEqual([]);
    // Past its end and the grace, and Stripe says expired: read once and freed.
    fake(h).checkoutStates.set(session, "expired");
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(billingAccounts)
        .set({
          planCheckoutExpiresAt: sql`now() - make_interval(mins => ${CHECKOUT_CLOCK_GRACE_MINUTES + 1}::int)`,
        })
        .where(eq(billingAccounts.customerId, who.customerId)),
    );
    await h.ambaron.billing.reconcile();
    expect(fake(h).checkoutsAsked).toEqual([session]);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({ checkoutSessionId: null });
  });
});

describe("redeeming a credit set aside for a checkout", () => {
  it("expires the open checkout first, then grants the 90 days", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await passBuyer(h);
    await h.ambaron.billing.planCheckout(who.customerId, ...SMALL_QUARTER);
    const session = fake(h).checkouts[0]?.sessionId ?? "";
    expect((await h.ambaron.billing.redeemCredit(who.customerId)).kind).toBe("granted");
    expect(fake(h).planCheckoutsExpired).toEqual([session]);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      checkoutSessionId: null,
      redeemedAs: "grant",
    });
  });

  it("never uses one credit twice: once the 90 days start, the expired checkout frees nothing and a new checkout carries no coupon", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await passBuyer(h);
    await h.ambaron.billing.planCheckout(who.customerId, "owner_household", "quarter");
    const session = fake(h).checkouts[0]?.sessionId ?? "";
    // The account page's "Start 90 days of Plus" while the checkout holds the credit.
    expect((await h.ambaron.billing.redeemCredit(who.customerId)).kind).toBe("granted");
    expect(fake(h).checkoutStates.get(session)).toBe("expired");
    // The old checkout can no longer be paid (an expired session cannot be completed, at Stripe or
    // in the stand-in), and a read of it frees or uses nothing: the credit stays used once, as the
    // 90 days.
    expect(() => fake(h).completeCheckout(session)).toThrow();
    await h.ambaron.billing.refresh(who.customerId);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      checkoutSessionId: null,
      redeemedAs: "grant",
    });
    // Nothing is left to redeem, and a new checkout carries no coupon.
    expect(await h.ambaron.billing.redeemCredit(who.customerId)).toEqual({ kind: "none" });
    const made = await h.ambaron.billing.planCheckout(who.customerId, "owner_household", "year");
    expect(made).toMatchObject({ kind: "page" });
    expect(made).not.toHaveProperty("creditCents");
    expect(fake(h).checkouts.at(-1)?.credit).toBeUndefined();
  });

  it("answers none when the checkout was paid with it, and grants nothing", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await passBuyer(h);
    await h.ambaron.billing.planCheckout(who.customerId, ...SMALL_QUARTER);
    const session = fake(h).checkouts[0]?.sessionId ?? "";
    fake(h).completeCheckout(session);
    expect(await h.ambaron.billing.redeemCredit(who.customerId)).toEqual({ kind: "none" });
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      redeemedAs: "checkout",
      providerRef: session,
    });
  });

  it("changes nothing when the checkout cannot be read or expired, since the buyer may be paying", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await passBuyer(h);
    await h.ambaron.billing.planCheckout(who.customerId, ...SMALL_QUARTER);
    const session = fake(h).checkouts[0]?.sessionId ?? "";
    vi.spyOn(fake(h), "expirePlanCheckout").mockRejectedValueOnce(refusal());
    expect(await h.ambaron.billing.redeemCredit(who.customerId)).toEqual({
      kind: "not_confirmed",
    });
    vi.spyOn(fake(h), "readCheckout").mockRejectedValueOnce(noAnswer());
    expect(await h.ambaron.billing.redeemCredit(who.customerId)).toEqual({
      kind: "not_confirmed",
    });
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      checkoutSessionId: session,
      redeemedAt: null,
    });
    expect(fake(h).checkoutStates.get(session)).toBe("open");
  });
});

describe("a checkout that carries no credit", () => {
  it("carries none when the credit lapses within CHECKOUT_CREDIT_MIN_MINUTES, has lapsed, or its pass was disputed", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    for (const change of ["soon", "lapsed", "disputed"] as const) {
      const who = await passBuyer(h);
      let credit: string;
      if (change === "disputed") {
        credit = (await onlyCredit(h, who.customerId)).id;
        await systemRun(h.ambaron.db, (tx) =>
          tx.update(passes).set({ disputedAt: sql`now()` }).where(eq(passes.id, who.passId)),
        );
      } else {
        // The pass's own credit is taken as a grant first, and a second pass's credit is written
        // with the dates the case needs (a credit's dates are never changed once written).
        expect((await h.ambaron.billing.redeemCredit(who.customerId)).kind).toBe("granted");
        credit = await secondCredit(
          h,
          who.customerId,
          change === "soon"
            ? { granted: "-6 months", lapses: "30 minutes" }
            : { granted: "-7 months", lapses: "-1 day" },
        );
      }
      // The larger plan, which no grant puts a trial on.
      const made = await h.ambaron.billing.planCheckout(
        who.customerId,
        "owner_household",
        "quarter",
      );
      expect(made, change).toEqual({ kind: "page", url: fake(h).checkouts.at(-1)?.url });
      expect(fake(h).checkouts.at(-1)?.credit, change).toBeUndefined();
      expect(fake(h).checkouts.at(-1)?.idempotencyKey, change).toBe(
        idempotencyKey(
          "plan-checkout",
          who.customerId,
          who.cus,
          "price_standin_owner_household_quarter",
          "no-trial",
          "no-credit",
          "first",
          h.clock.now().toISOString().slice(0, 10),
        ),
      );
      const [row] = await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(passCredits).where(eq(passCredits.id, credit)),
      );
      expect(row?.checkoutSessionId, change).toBeNull();
    }
    expect(fake(h).coupons.size).toBe(0);
  });

  it("ends a checkout with the credit's lapse when that is within the day", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await passBuyer(h);
    expect((await h.ambaron.billing.redeemCredit(who.customerId)).kind).toBe("granted");
    const credit = await secondCredit(h, who.customerId, {
      granted: "-6 months",
      lapses: "3 hours",
    });
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(passCredits).where(eq(passCredits.id, credit)),
    );
    await h.ambaron.billing.planCheckout(who.customerId, "owner_household", "quarter");
    const checkout = fake(h).checkouts.at(-1);
    expect(checkout?.credit?.creditId).toBe(credit);
    expect(checkout?.expiresAtAsked).toEqual(row?.lapsesAt);
    expect(fake(h).coupons.get(creditCouponId(credit))?.redeemBy).toEqual(row?.lapsesAt);
  });
  it("leaves off a coupon Stripe says can no longer be applied, and makes nothing when it cannot be made or found", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const down = await passBuyer(h);
    fake(h).couponAnswer = "down";
    fake(h).couponReadFailing = true;
    expect(await h.ambaron.billing.planCheckout(down.customerId, ...SMALL_QUARTER)).toEqual({
      kind: "failed",
    });
    expect(fake(h).checkouts).toEqual([]);
    expect((await onlyCredit(h, down.customerId)).checkoutSessionId).toBeNull();

    fake(h).couponAnswer = "made";
    fake(h).couponReadFailing = false;
    const used = await passBuyer(h);
    const credit = await onlyCredit(h, used.customerId);
    // As Stripe would hold it once applied elsewhere: redeemed its one time.
    fake(h).coupons.set(creditCouponId(credit.id), {
      creditId: credit.id,
      amountCents: quarterCents(h),
      redeemBy: new Date(Math.floor(credit.lapsesAt.getTime() / 1000) * 1000),
      timesRedeemed: 1,
    });
    const made = await h.ambaron.billing.planCheckout(used.customerId, ...SMALL_QUARTER);
    expect(made).toEqual({ kind: "page", url: fake(h).checkouts.at(-1)?.url });
    expect(fake(h).checkouts.at(-1)?.credit).toBeUndefined();
  });

  it("carries none beside a trial, and a checkout for the larger plan during a grant carries a second pass's credit", async () => {
    const h = harness(database, { script: replyOnce("hi") });
    const who = await passBuyer(h);
    expect((await h.ambaron.billing.redeemCredit(who.customerId)).kind).toBe("granted");
    const second = await secondCredit(h, who.customerId);
    // The smaller plan waits for the grant's end: a trial, and no coupon beside it.
    await h.ambaron.billing.planCheckout(who.customerId, ...SMALL_QUARTER);
    const trial = fake(h).checkouts.at(-1);
    expect(trial?.trialEnd).toBeInstanceOf(Date);
    expect(trial?.credit).toBeUndefined();
    // The larger plan is charged at once, and the second credit comes off its first bill.
    const made = await h.ambaron.billing.planCheckout(who.customerId, "owner_household", "year");
    const household = fake(h).checkouts.at(-1);
    expect(household?.trialEnd).toBeUndefined();
    expect(household?.credit).toEqual({ couponId: creditCouponId(second), creditId: second });
    expect(made).toMatchObject({ kind: "page", creditCents: quarterCents(h) });
  });
});
