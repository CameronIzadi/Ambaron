// The Buying Pass's free quarter (src/billing/pass-credit.ts; docs/billing.md, "The free quarter
// with a Buying Pass"): one credit for each pass, recorded when it goes live and lapsing
// PASS_CREDIT_MONTHS later; redeemed on a free account as a granted quarter of the owner plan for
// fewer cars, stacked after any grant still running, and for a paying buyer as a credit on the
// provider's balance under one key, whose unknown outcome is read before the same request is sent
// again; voided by a refund in full or a dispute while unredeemed; reminded of before it lapses;
// and offered in the texts that end a pass while it is open. Everything goes through the stand-in
// payment provider and PGlite; nothing reaches the network.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import {
  BALANCE_SETTLE_MINUTES,
  creditKey,
  creditsDueReminder,
  markCreditReminded,
  openCreditOf,
  readBuyerCredit,
  recordPassCredit,
  redeemPassCredit,
} from "../src/billing/pass-credit.js";
import {
  cancelledWithRefundText,
  PASS_ENDED_ON_WORD_TEXT,
  PASS_ENDED_SINCE_CONTACTED_TEXT,
  PASS_ENDED_TEXT,
} from "../src/billing/pass-wording.js";
import { FakePayments } from "../src/billing/payments.js";
import { readStanding } from "../src/billing/standing.js";
import type { Database } from "../src/db/client.js";
import { passCredits, passes, planGrants } from "../src/db/schema/pass.js";
import { actions, billingAccounts, customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { byBuyerText, freshDatabase, type Harness, harness } from "./helpers.js";
import {
  type Buyer,
  bought,
  fake,
  floridaBuyer,
  passRow,
  passThread,
  withCreditOffer,
} from "./pass-helpers.js";
import { setPlan } from "./search-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const CANCEL = "please cancel my buying pass";
const BOUGHT = "i bought a car yesterday";

/** A model that ends the pass when asked, and otherwise says hi. */
const script = byBuyerText(
  {
    [CANCEL]: (_request, outputs) =>
      outputs.length === 0 ? [call("end_buying_pass", { reason: "cancel" })] : undefined,
    [BOUGHT]: (_request, outputs) =>
      outputs.length === 0 ? [call("end_buying_pass", { reason: "bought_a_car" })] : undefined,
  },
  (_request, outputs) =>
    outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

const withDealerEmail = {
  DEALER_EMAIL: "stand-in",
  DEALER_EMAIL_DOMAIN: "deals.ambaron.test",
};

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

/** The buyer's grants, oldest start first. */
async function grantsOf(h: Harness, customerId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(planGrants)
      .where(eq(planGrants.customerId, customerId))
      .orderBy(planGrants.startsAt),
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

/** Whether the database says one moment is exactly `interval` after another. */
async function isAfter(h: Harness, later: Date, earlier: Date, interval: string) {
  const result = await systemRun(h.ambaron.db, (tx) =>
    tx.execute(
      sql`select ${later.toISOString()}::timestamptz = ${earlier.toISOString()}::timestamptz + ${interval}::interval as same`,
    ),
  );
  const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
    same: boolean;
  }[];
  return rows[0]?.same;
}

/**
 * A second pass of the buyer's, ended by a purchase, as an earlier pass would be, with no credit
 * of its own until a test gives it one.
 */
async function endedPass(h: Harness, customerId: string): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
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
  if (!row) {
    throw new Error("no pass was stored");
  }
  return row.id;
}

/** A credit written as the owner, with its dates given as SQL from the database's now(). */
async function creditWith(
  h: Harness,
  input: { customerId: string; passId: string; granted: string; lapses: string },
): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(passCredits)
      .values({
        customerId: input.customerId,
        passId: input.passId,
        grantedAt: sql`now() + ${input.granted}::interval`,
        lapsesAt: sql`now() + ${input.lapses}::interval`,
      })
      .returning({ id: passCredits.id }),
  );
  if (!row) {
    throw new Error("no credit was stored");
  }
  return row.id;
}

/** Moves an open attempt's start back past BALANCE_SETTLE_MINUTES, as time passing would. */
async function ageAttempt(h: Harness, creditId: string): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx
      .update(passCredits)
      .set({
        redeemStartedAt: sql`now() - make_interval(mins => ${BALANCE_SETTLE_MINUTES + 1}::int)`,
      })
      .where(eq(passCredits.id, creditId)),
  );
}

/** Redeems through the billing service, as the account page's press and the tool do. */
const redeem = (h: Harness, who: { customerId: string }) =>
  h.ambaron.billing.redeemCredit(who.customerId);

/** A buyer with a live pass who pays for the owner plan, bound to the stand-in's customer. */
async function payingBuyer(h: Harness, status = "active") {
  const who = await bought(h);
  await setPlan(h, who.scope, "owner_small");
  await setStatus(h, who.customerId, status);
  return who;
}

/** Stores the buyer's subscription state, as an applied answer of the provider would. */
async function setStatus(h: Harness, customerId: string, status: string): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(billingAccounts).set({ status }).where(eq(billingAccounts.customerId, customerId)),
  );
}

/** The value of a balance credit: the smaller plan's quarterly price. */
const quarterCents = (h: Harness) => h.ambaron.config.OWNER_SMALL_QUARTER_DOLLARS * 100;

/** The texts the buyer has had since `from`. */
const since = (h: Harness, who: Buyer, from: number) => h.messaging.bodies(who.phone).slice(from);

describe("the credit a pass carries", () => {
  it("is recorded when the pass goes live, once for each pass, and lapses PASS_CREDIT_MONTHS after", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    const credit = await onlyCredit(h, who.customerId);
    expect(credit).toMatchObject({
      passId: who.passId,
      redeemStartedAt: null,
      redeemedAt: null,
      redeemedAs: null,
      providerRef: null,
      remindedAt: null,
    });
    expect(h.ambaron.config.PASS_CREDIT_MONTHS).toBe(6);
    expect(await isAfter(h, credit.lapsesAt, credit.grantedAt, "6 months")).toBe(true);
    // Recorded again for the same pass: nothing more.
    await systemRun(h.ambaron.db, (tx) =>
      recordPassCredit(tx, { customerId: who.customerId, passId: who.passId }),
    );
    expect(await creditsOf(h, who.customerId)).toEqual([credit]);
    // The buyer reads it in their own run's scope, as the tool does, and for the owner.
    const open = { kind: "open", id: credit.id, passId: who.passId, lapsesAt: credit.lapsesAt };
    expect(await who.scope.run((tx) => readBuyerCredit(tx, who.customerId))).toEqual(open);
    expect(await systemRun(h.ambaron.db, (tx) => readBuyerCredit(tx, who.customerId))).toEqual(
      open,
    );
  });

  it("lapses after the months set, and a lapsed credit is nothing to redeem", async () => {
    const h = harness(database, { script, settings: { PASS_CREDIT_MONTHS: "2" } });
    const who = await bought(h);
    const credit = await onlyCredit(h, who.customerId);
    expect(await isAfter(h, credit.lapsesAt, credit.grantedAt, "2 months")).toBe(true);

    // A buyer whose only credit lapsed a month ago.
    const late = await floridaBuyer(h);
    const passId = await endedPass(h, late.customerId);
    await creditWith(h, {
      customerId: late.customerId,
      passId,
      granted: "-7 months",
      lapses: "-1 month",
    });
    expect(await systemRun(h.ambaron.db, (tx) => readBuyerCredit(tx, late.customerId))).toEqual({
      kind: "none",
    });
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        openCreditOf(tx, { customerId: late.customerId, passId }),
      ),
    ).toBeUndefined();
    expect(await redeem(h, late)).toEqual({ kind: "none" });
    expect(await grantsOf(h, late.customerId)).toEqual([]);
  });

  it("is void while unredeemed once its pass is refunded in full, and a quarter already granted stays", async () => {
    const h = harness(database, { script });
    // Refunded by the buyer's cancel before any dealer was emailed.
    const refunded = await bought(h);
    await h.text(refunded.phone, CANCEL);
    const from = h.messaging.bodies(refunded.phone).length;
    await h.text(refunded.phone, "yes");
    expect((await passRow(h, refunded.passId)).endReason).toBe("refunded");
    // The refund's own text offers no quarter.
    expect(since(h, refunded, from)).toEqual([cancelledWithRefundText(19_900, false)]);
    expect(await systemRun(h.ambaron.db, (tx) => readBuyerCredit(tx, refunded.customerId))).toEqual(
      { kind: "none" },
    );
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        openCreditOf(tx, { customerId: refunded.customerId, passId: refunded.passId }),
      ),
    ).toBeUndefined();
    expect(await redeem(h, refunded)).toEqual({ kind: "none" });
    expect(await grantsOf(h, refunded.customerId)).toEqual([]);
    // Nothing is written on the credit: it is read as void, never marked.
    expect(await onlyCredit(h, refunded.customerId)).toMatchObject({
      redeemedAt: null,
      redeemStartedAt: null,
    });

    // Redeemed first, then refunded: the quarter granted stays.
    const early = await bought(h);
    expect((await redeem(h, early)).kind).toBe("granted");
    await h.text(early.phone, CANCEL);
    await h.text(early.phone, "yes");
    expect((await passRow(h, early.passId)).endReason).toBe("refunded");
    expect(await grantsOf(h, early.customerId)).toHaveLength(1);
    expect((await systemRun(h.ambaron.db, (tx) => readStanding(tx, early.customerId)))?.plan).toBe(
      "owner_small",
    );
  });

  it("is void while unredeemed once its pass is disputed", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({ status: "ended", endReason: "disputed", endedAt: sql`now()` })
        .where(eq(passes.id, who.passId)),
    );
    expect(await systemRun(h.ambaron.db, (tx) => readBuyerCredit(tx, who.customerId))).toEqual({
      kind: "none",
    });
    expect(await redeem(h, who)).toEqual({ kind: "none" });
    expect(await creditsDueReminder(h.ambaron.db, { limit: 10 })).toEqual([]);
  });

  it("is void once a dispute is opened after its pass ended, though the pass keeps its end reason", async () => {
    const h = harness(database, { script });
    const who = await floridaBuyer(h);
    const passId = await endedPass(h, who.customerId);
    const creditId = await creditWith(h, {
      customerId: who.customerId,
      passId,
      granted: "-170 days",
      lapses: "10 days",
    });
    // Open before the dispute: offered, reminded of, readable in the buyer's own scope.
    expect((await creditsDueReminder(h.ambaron.db, { limit: 10 })).map((due) => due.id)).toEqual([
      creditId,
    ]);
    expect((await who.scope.run((tx) => readBuyerCredit(tx, who.customerId))).kind).toBe("open");
    // The dispute, as the provider's delivery records it on an ended pass.
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(passes).set({ disputedAt: sql`now()` }).where(eq(passes.id, passId)),
    );
    expect((await passRow(h, passId)).endReason).toBe("purchased");
    expect(await who.scope.run((tx) => readBuyerCredit(tx, who.customerId))).toEqual({
      kind: "none",
    });
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        openCreditOf(tx, { customerId: who.customerId, passId }),
      ),
    ).toBeUndefined();
    expect(await creditsDueReminder(h.ambaron.db, { limit: 10 })).toEqual([]);
    expect(await redeem(h, who)).toEqual({ kind: "none" });
    expect(await grantsOf(h, who.customerId)).toEqual([]);
  });
});

describe("redeeming on a free account", () => {
  it("grants a quarter of the owner plan for fewer cars, PASS_CREDIT_DAYS long, and the buyer's plan becomes it", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    const before = await systemRun(h.ambaron.db, (tx) => readStanding(tx, who.customerId));
    expect(before).toMatchObject({ stored: "free", grant: { kind: "none" }, plan: "free" });

    const made = await redeem(h, who);
    const [grant] = await grantsOf(h, who.customerId);
    if (made.kind !== "granted" || !grant) {
      throw new Error("no quarter was granted");
    }
    expect(grant).toMatchObject({
      plan: "owner_small",
      sourcePassId: who.passId,
      startsAt: made.startsAt,
      endsAt: made.endsAt,
    });
    expect(h.ambaron.config.PASS_CREDIT_DAYS).toBe(90);
    expect(await isAfter(h, made.endsAt, made.startsAt, "90 days")).toBe(true);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      redeemedAs: "grant",
      redeemedAt: expect.any(Date),
      providerRef: null,
    });
    // The stored plan is untouched; the plan the buyer has is the grant's.
    const after = await systemRun(h.ambaron.db, (tx) => readStanding(tx, who.customerId));
    expect(after).toMatchObject({
      stored: "free",
      grant: { kind: "live", plan: "owner_small", endsAt: made.endsAt },
      plan: "owner_small",
    });
    // Nothing was asked of the payment provider.
    expect(fake(h).balanceAsked).toEqual([]);
    // Redeemed: nothing more to redeem.
    expect(await redeem(h, who)).toEqual({ kind: "none" });
    expect(await grantsOf(h, who.customerId)).toHaveLength(1);
  });

  it("stacks a second quarter after the end of the grant still running", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    const first = await redeem(h, who);
    if (first.kind !== "granted") {
      throw new Error("no first quarter");
    }
    // A second pass's credit, as a later pass would carry.
    const secondPass = await endedPass(h, who.customerId);
    await systemRun(h.ambaron.db, (tx) =>
      recordPassCredit(tx, { customerId: who.customerId, passId: secondPass }),
    );
    const second = await redeem(h, who);
    if (second.kind !== "granted") {
      throw new Error("no second quarter");
    }
    expect(second.startsAt).toEqual(first.endsAt);
    expect(await isAfter(h, second.endsAt, first.endsAt, "90 days")).toBe(true);
    expect((await grantsOf(h, who.customerId)).map((grant) => grant.sourcePassId)).toEqual([
      who.passId,
      secondPass,
    ]);
    // The live grant is the first; the buyer's plan is the owner plan either way.
    expect(await systemRun(h.ambaron.db, (tx) => readStanding(tx, who.customerId))).toMatchObject({
      grant: { kind: "live", plan: "owner_small", endsAt: first.endsAt },
      plan: "owner_small",
    });
  });
});

describe("redeeming for a buyer who pays", () => {
  it("puts the smaller plan's quarterly price on the provider's balance, once, under the credit's key", async () => {
    const h = harness(database, { script });
    const who = await payingBuyer(h);
    const credit = await onlyCredit(h, who.customerId);
    expect(await redeem(h, who)).toEqual({ kind: "credited", cents: quarterCents(h) });
    expect(fake(h).balanceAsked).toEqual([
      {
        providerCustomerId: FakePayments.customerIdFor(who.customerId),
        idempotencyKey: creditKey(credit.id),
        creditId: credit.id,
        amountCents: 2_900,
      },
    ]);
    expect(creditKey(credit.id)).toBe(`pass-credit-${credit.id}`);
    const [made] = fake(h).balanceCredits;
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      redeemedAs: "balance",
      redeemedAt: expect.any(Date),
      redeemStartedAt: expect.any(Date),
      providerRef: made?.id,
    });
    // No grant: the buyer pays, and the credit comes off the next payment.
    expect(await grantsOf(h, who.customerId)).toEqual([]);
    expect(await redeem(h, who)).toEqual({ kind: "none" });
    expect(fake(h).balanceAsked).toHaveLength(1);
  });

  it("leaves the credit open when the provider refuses it, and a later press makes it as a new attempt under its own key", async () => {
    const h = harness(database, { script });
    const who = await payingBuyer(h);
    const credit = await onlyCredit(h, who.customerId);
    fake(h).balanceAnswer = "refused";
    expect(await redeem(h, who)).toEqual({ kind: "not_reached" });
    expect(fake(h).balanceCredits).toEqual([]);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      redeemStartedAt: null,
      redeemedAt: null,
    });
    expect((await systemRun(h.ambaron.db, (tx) => readBuyerCredit(tx, who.customerId))).kind).toBe(
      "open",
    );
    fake(h).balanceAnswer = "made";
    expect(await redeem(h, who)).toEqual({ kind: "credited", cents: quarterCents(h) });
    expect(fake(h).balanceAsked.map((asked) => asked.idempotencyKey)).toEqual([
      creditKey(credit.id),
      creditKey(credit.id, 2),
    ]);
    expect(fake(h).balanceCredits).toHaveLength(1);
  });

  it("finds a credit whose answer was lost by reading the balance, and sends no second request", async () => {
    const h = harness(database, { script });
    const who = await payingBuyer(h);
    const credit = await onlyCredit(h, who.customerId);
    fake(h).balanceAnswer = "lost";
    expect(await redeem(h, who)).toEqual({ kind: "not_confirmed" });
    // Made at the provider, not yet recorded here: pending, and nothing else is redeemed meanwhile.
    expect(fake(h).balanceCredits).toHaveLength(1);
    expect(await systemRun(h.ambaron.db, (tx) => readBuyerCredit(tx, who.customerId))).toEqual({
      kind: "pending",
      id: credit.id,
      passId: who.passId,
      lapsesAt: credit.lapsesAt,
    });
    // The provider's list cannot be read: still not confirmed, and nothing is sent.
    fake(h).balanceAnswer = "made";
    fake(h).balanceListFailing = true;
    expect(await redeem(h, who)).toEqual({ kind: "not_confirmed" });
    expect(fake(h).balanceAsked).toHaveLength(1);
    // Read: found, and recorded as made, with no second request.
    fake(h).balanceListFailing = false;
    expect(await redeem(h, who)).toEqual({ kind: "credited", cents: quarterCents(h) });
    expect(fake(h).balanceFound).toEqual([credit.id, credit.id]);
    expect(fake(h).balanceAsked).toHaveLength(1);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      redeemedAs: "balance",
      providerRef: fake(h).balanceCredits[0]?.id,
    });
  });

  it("never sends an attempt whose outcome is unknown again: a read that finds nothing keeps it being checked", async () => {
    const h = harness(database, { script });
    const who = await payingBuyer(h);
    const credit = await onlyCredit(h, who.customerId);
    fake(h).balanceAnswer = "down";
    expect(await redeem(h, who)).toEqual({ kind: "not_confirmed" });
    expect(fake(h).balanceCredits).toEqual([]);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      balanceAttempts: 1,
      redeemStartedAt: expect.any(Date),
    });
    expect((await systemRun(h.ambaron.db, (tx) => readBuyerCredit(tx, who.customerId))).kind).toBe(
      "pending",
    );
    // Pressed again while the attempt is young: read only, nothing sent, still being checked.
    fake(h).balanceAnswer = "made";
    expect(await redeem(h, who)).toEqual({ kind: "not_confirmed" });
    expect(fake(h).balanceFound).toEqual([credit.id]);
    expect(fake(h).balanceAsked).toHaveLength(1);
    // Housekeeping reads it too, and sends nothing.
    expect(await h.ambaron.billing.reconcile()).toMatchObject({ asked: 0 });
    expect(fake(h).balanceFound).toEqual([credit.id, credit.id]);
    expect(fake(h).balanceAsked).toHaveLength(1);
    expect((await onlyCredit(h, who.customerId)).balanceCheckedAt).toEqual(expect.any(Date));
  });

  it("closes an attempt a late read shows made nothing, and a later press is a new attempt under its own key", async () => {
    const h = harness(database, { script });
    const who = await payingBuyer(h);
    const credit = await onlyCredit(h, who.customerId);
    fake(h).balanceAnswer = "down";
    expect(await redeem(h, who)).toEqual({ kind: "not_confirmed" });
    await ageAttempt(h, credit.id);
    fake(h).balanceAnswer = "made";
    // The read finds nothing long after the request's time: closed, nothing sent.
    expect(await h.ambaron.billing.reconcile()).toMatchObject({ asked: 0 });
    expect(fake(h).balanceAsked).toHaveLength(1);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      redeemStartedAt: null,
      redeemedAt: null,
      balanceAttempts: 1,
    });
    expect((await systemRun(h.ambaron.db, (tx) => readBuyerCredit(tx, who.customerId))).kind).toBe(
      "open",
    );
    // The buyer presses again: a second attempt, recorded first, under a key of its own.
    expect(await redeem(h, who)).toEqual({ kind: "credited", cents: quarterCents(h) });
    expect(fake(h).balanceAsked.map((asked) => asked.idempotencyKey)).toEqual([
      creditKey(credit.id),
      creditKey(credit.id, 2),
    ]);
    expect(creditKey(credit.id, 2)).toBe(`pass-credit-${credit.id}-2`);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      redeemedAs: "balance",
      balanceAttempts: 2,
      providerRef: fake(h).balanceCredits[0]?.id,
    });
  });

  it("never asks for a credit whose attempt was open when it lapsed and its pass was refunded", async () => {
    const h = harness(database, { script });
    const who = await payingBuyer(h);
    // The credit as the review found it: an attempt started an hour ago and never answered, the
    // credit lapsed since, and the pass refunded.
    const credit = await systemRun(h.ambaron.db, async (tx) => {
      await tx.delete(passCredits).where(eq(passCredits.passId, who.passId));
      await tx
        .update(passes)
        .set({ status: "ended", endReason: "refunded", endedAt: sql`now()` })
        .where(eq(passes.id, who.passId));
      const [row] = await tx
        .insert(passCredits)
        .values({
          customerId: who.customerId,
          passId: who.passId,
          grantedAt: sql`now() - interval '7 months'`,
          lapsesAt: sql`now() - interval '1 month'`,
          redeemStartedAt: sql`now() - interval '1 hour'`,
          balanceAttempts: 1,
        })
        .returning({ id: passCredits.id });
      return row;
    });
    if (!credit) {
      throw new Error("no credit was stored");
    }
    // Being checked until read; the read finds nothing and closes it; nothing is ever sent.
    expect((await systemRun(h.ambaron.db, (tx) => readBuyerCredit(tx, who.customerId))).kind).toBe(
      "pending",
    );
    expect(await redeem(h, who)).toEqual({ kind: "not_reached" });
    expect(fake(h).balanceFound).toEqual([credit.id]);
    expect(await redeem(h, who)).toEqual({ kind: "none" });
    expect(await h.ambaron.billing.reconcile()).toMatchObject({ asked: 0 });
    expect(fake(h).balanceAsked).toEqual([]);
    expect(fake(h).balanceCredits).toEqual([]);
    // And the database refuses to start an attempt on it, whatever code asks.
    await expect(
      systemRun(h.ambaron.db, (tx) =>
        tx
          .update(passCredits)
          .set({ redeemStartedAt: sql`now()`, balanceAttempts: 2 })
          .where(eq(passCredits.id, credit.id)),
      ),
    ).rejects.toThrow();
  });

  it("refuses a buyer whose plan is set to end, asking nothing, and keeps the credit open", async () => {
    const h = harness(database, { script });
    const who = await payingBuyer(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(billingAccounts)
        .set({ endsAtPeriodEnd: true })
        .where(eq(billingAccounts.customerId, who.customerId)),
    );
    expect(await redeem(h, who)).toEqual({ kind: "plan_ending" });
    expect(fake(h).balanceAsked).toEqual([]);
    expect(await onlyCredit(h, who.customerId)).toMatchObject({
      redeemStartedAt: null,
      redeemedAt: null,
    });
    expect(await grantsOf(h, who.customerId)).toEqual([]);
  });

  it("makes a balance credit only on an active or trialing subscription, and sends a buyer whose payment failed to change their card first", async () => {
    const h = harness(database, { script });
    // Stripe retrying a failed payment: nothing asked, the credit stays open.
    const retrying = await payingBuyer(h, "past_due");
    expect(await redeem(h, retrying)).toEqual({ kind: "card_first" });
    expect(await onlyCredit(h, retrying.customerId)).toMatchObject({
      redeemStartedAt: null,
      redeemedAt: null,
      balanceAttempts: 0,
    });
    // Stripe stopped retrying: the buyer is read as Free, and is not given a quarter either.
    const unpaid = await bought(h);
    await setStatus(h, unpaid.customerId, "unpaid");
    expect(await redeem(h, unpaid)).toEqual({ kind: "card_first" });
    expect(await grantsOf(h, unpaid.customerId)).toEqual([]);
    // A paid plan in any other state than the two: nothing asked.
    const odd = await payingBuyer(h, "incomplete");
    expect(await redeem(h, odd)).toEqual({ kind: "not_reached" });
    expect(fake(h).balanceAsked).toEqual([]);
    // Once the card is changed and the subscription is active again, it is made.
    await setStatus(h, retrying.customerId, "active");
    expect(await redeem(h, retrying)).toEqual({ kind: "credited", cents: quarterCents(h) });
    // Trialing is in good standing too.
    const trialing = await payingBuyer(h, "trialing");
    expect(await redeem(h, trialing)).toEqual({ kind: "credited", cents: quarterCents(h) });
    expect(fake(h).balanceAsked).toHaveLength(2);
  });

  it("reaches nothing with payments off, and answers none with no credit", async () => {
    const h = harness(database, { script });
    const who = await payingBuyer(h);
    expect(
      await redeemPassCredit(
        { db: h.ambaron.db, payments: undefined, cents: quarterCents(h) },
        who.customerId,
      ),
    ).toEqual({ kind: "not_reached" });
    expect(await onlyCredit(h, who.customerId)).toMatchObject({ redeemStartedAt: null });
    // A buyer who never had a pass, free or paying.
    const none = await floridaBuyer(h);
    expect(await redeem(h, none)).toEqual({ kind: "none" });
    await setPlan(h, none.scope, "owner_small");
    expect(await redeem(h, none)).toEqual({ kind: "none" });
    expect(fake(h).balanceAsked).toEqual([]);
  });
});

describe("a retry of the tool's event", () => {
  /** Redeems as the tool does, keyed to one event. */
  const byEvent = (h: Harness, who: { customerId: string }, eventId: string) =>
    h.ambaron.billing.redeemCredit(who.customerId, eventId);

  it("answers from the grant its first try made, and takes no second credit", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    // A second credit, as a second pass would carry.
    const secondPass = await endedPass(h, who.customerId);
    await systemRun(h.ambaron.db, (tx) =>
      recordPassCredit(tx, { customerId: who.customerId, passId: secondPass }),
    );
    const event = randomUUID();
    const first = await byEvent(h, who, event);
    expect(first.kind).toBe("granted");
    // The run failed after the tool wrote, and the event is tried again.
    expect(await byEvent(h, who, event)).toEqual(first);
    expect(await grantsOf(h, who.customerId)).toHaveLength(1);
    const credits = await creditsOf(h, who.customerId);
    expect(credits.filter((credit) => credit.redeemedAt !== null)).toHaveLength(1);
    expect(credits.find((credit) => credit.redeemedAt !== null)?.redeemEventId).toBe(event);
    // Another event takes the second credit.
    expect((await byEvent(h, who, randomUUID())).kind).toBe("granted");
    expect(await grantsOf(h, who.customerId)).toHaveLength(2);
  });

  it("answers from its balance credit or settles its own open attempt, and never asks for another", async () => {
    const h = harness(database, { script });
    const who = await payingBuyer(h);
    const secondPass = await endedPass(h, who.customerId);
    await systemRun(h.ambaron.db, (tx) =>
      recordPassCredit(tx, { customerId: who.customerId, passId: secondPass }),
    );
    // Made at the provider and recorded: the retry answers credited and asks nothing.
    const made = randomUUID();
    expect(await byEvent(h, who, made)).toEqual({ kind: "credited", cents: quarterCents(h) });
    expect(await byEvent(h, who, made)).toEqual({ kind: "credited", cents: quarterCents(h) });
    expect(fake(h).balanceAsked).toHaveLength(1);
    // An event whose answer was lost: its retry reads for that credit and takes no other.
    const lost = randomUUID();
    fake(h).balanceAnswer = "lost";
    expect(await byEvent(h, who, lost)).toEqual({ kind: "not_confirmed" });
    fake(h).balanceAnswer = "made";
    expect(await byEvent(h, who, lost)).toEqual({ kind: "credited", cents: quarterCents(h) });
    expect(fake(h).balanceAsked).toHaveLength(2);
    expect(
      (await creditsOf(h, who.customerId)).map((credit) => [
        credit.redeemedAs,
        credit.redeemEventId,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["balance", made],
        ["balance", lost],
      ]),
    );
  });

  it("takes nothing when its first try was refused, and a credit keeps the event that took it", async () => {
    const h = harness(database, { script });
    const who = await payingBuyer(h);
    const event = randomUUID();
    fake(h).balanceAnswer = "refused";
    expect(await byEvent(h, who, event)).toEqual({ kind: "not_reached" });
    fake(h).balanceAnswer = "made";
    // The retry of the refused event takes nothing; the buyer's own press later does.
    expect(await byEvent(h, who, event)).toEqual({ kind: "not_reached" });
    expect(fake(h).balanceAsked).toHaveLength(1);
    expect(await redeem(h, who)).toEqual({ kind: "credited", cents: quarterCents(h) });
    const credit = await onlyCredit(h, who.customerId);
    expect(credit.redeemEventId).toBe(event);
    // Redeemed, it keeps that event, even for the owner.
    await expect(
      systemRun(h.ambaron.db, (tx) =>
        tx
          .update(passCredits)
          .set({ redeemEventId: randomUUID() })
          .where(eq(passCredits.id, credit.id)),
      ),
    ).rejects.toThrow();
  });
});

describe("the reminder before a credit lapses", () => {
  it("finds a credit within PASS_CREDIT_REMINDER_DAYS of lapsing, once marked never again", async () => {
    const h = harness(database, { script });
    // A fresh credit lapses in six months: no reminder yet.
    const fresh = await bought(h);
    expect(await creditsDueReminder(h.ambaron.db, { limit: 10 })).toEqual([]);
    // One that lapses in ten days, inside the fourteen.
    const soon = await floridaBuyer(h);
    const soonPass = await endedPass(h, soon.customerId);
    const soonCredit = await creditWith(h, {
      customerId: soon.customerId,
      passId: soonPass,
      granted: "-170 days",
      lapses: "10 days",
    });
    // One that lapses in twenty days, outside them, and one already lapsed.
    const later = await floridaBuyer(h);
    await creditWith(h, {
      customerId: later.customerId,
      passId: await endedPass(h, later.customerId),
      granted: "-160 days",
      lapses: "20 days",
    });
    const gone = await floridaBuyer(h);
    await creditWith(h, {
      customerId: gone.customerId,
      passId: await endedPass(h, gone.customerId),
      granted: "-200 days",
      lapses: "-1 day",
    });
    // One that lapses in five days and was redeemed.
    const used = await floridaBuyer(h);
    await creditWith(h, {
      customerId: used.customerId,
      passId: await endedPass(h, used.customerId),
      granted: "-175 days",
      lapses: "5 days",
    });
    expect((await redeem(h, used)).kind).toBe("granted");
    expect(h.ambaron.config.PASS_CREDIT_REMINDER_DAYS).toBe(14);
    const due = await creditsDueReminder(h.ambaron.db, { limit: 10 });
    expect(due).toEqual([
      {
        id: soonCredit,
        customerId: soon.customerId,
        passId: soonPass,
        lapsesAt: expect.any(Date),
      },
    ]);
    expect(await systemRun(h.ambaron.db, (tx) => markCreditReminded(tx, soonCredit))).toBe(true);
    expect(await systemRun(h.ambaron.db, (tx) => markCreditReminded(tx, soonCredit))).toBe(false);
    expect(await creditsDueReminder(h.ambaron.db, { limit: 10 })).toEqual([]);
    // No such credit: nothing is marked.
    expect(await systemRun(h.ambaron.db, (tx) => markCreditReminded(tx, randomUUID()))).toBe(false);
    // The fresh one is still open, and was never due.
    expect((await onlyCredit(h, fresh.customerId)).remindedAt).toBeNull();
  });
});

describe("the texts that end a pass", () => {
  /** An email to a dealer in a thread of the buyer's pass, sent. */
  async function sentDealerEmail(h: Harness, who: Buyer & { passId: string }) {
    const threadId = await passThread(h, who);
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(actions).values({
        customerId: who.customerId,
        kind: "email.send",
        idempotencyKey: `email-${randomUUID()}`,
        payload: { threadId, subject: "A price, please", text: "Hello" },
        status: "sent",
        policyReason: "for a test",
        createdAt: sql`now()`,
        updatedAt: sql`now()`,
      }),
    );
  }

  it("offers the quarter for the new car when the buyer says they bought one", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    await h.text(who.phone, BOUGHT);
    const from = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, "yes");
    const [text] = since(h, who, from);
    expect(text).toBe(await withCreditOffer(h, who, PASS_ENDED_ON_WORD_TEXT, true));
    expect(text).toContain("a free quarter of Garage Individual for your new car.");
    expect(text).toContain("Start it on your account page any time until ");
    // Ending the pass leaves its credit open.
    expect((await systemRun(h.ambaron.db, (tx) => readBuyerCredit(tx, who.customerId))).kind).toBe(
      "open",
    );
  });

  it("offers it for the car the buyer drives when they cancel after a dealer was emailed", async () => {
    const h = harness(database, { script, settings: withDealerEmail });
    const who = await bought(h);
    await sentDealerEmail(h, who);
    await h.text(who.phone, CANCEL);
    const from = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, "yes");
    expect((await passRow(h, who.passId)).endReason).toBe("cancelled");
    expect(since(h, who, from)).toEqual([
      await withCreditOffer(h, who, PASS_ENDED_ON_WORD_TEXT, false),
    ]);
    // A dealer emailed after the question was asked: the answer says why there is no refund.
    const late = await bought(h);
    await h.text(late.phone, CANCEL);
    await sentDealerEmail(h, late);
    const lateFrom = h.messaging.bodies(late.phone).length;
    await h.text(late.phone, "yes");
    expect(since(h, late, lateFrom)).toEqual([
      await withCreditOffer(h, late, PASS_ENDED_SINCE_CONTACTED_TEXT, false),
    ]);
  });

  it("offers nothing once the credit is redeemed", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    expect((await redeem(h, who)).kind).toBe("granted");
    await h.text(who.phone, BOUGHT);
    const from = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, "yes");
    expect(since(h, who, from)).toEqual([PASS_ENDED_ON_WORD_TEXT]);
  });

  it("offers it in the text that a pass ended at its time, and not once it is redeemed", async () => {
    const h = harness(database, { script });
    const ran = async (who: Buyer & { passId: string }) => {
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .update(passes)
          .set({
            boughtAt: sql`now() - interval '90 days'`,
            startsAt: sql`now() - interval '90 days'`,
            endsAt: sql`now() - interval '1 minute'`,
          })
          .where(and(eq(passes.id, who.passId), eq(passes.status, "live"))),
      );
    };
    const open = await bought(h);
    const redeemed = await bought(h);
    expect((await redeem(h, redeemed)).kind).toBe("granted");
    await ran(open);
    await ran(redeemed);
    const openFrom = h.messaging.bodies(open.phone).length;
    const redeemedFrom = h.messaging.bodies(redeemed.phone).length;
    await h.ambaron.housekeeping();
    expect((await passRow(h, open.passId)).endReason).toBe("expired");
    expect(since(h, open, openFrom)).toEqual([
      await withCreditOffer(h, open, PASS_ENDED_TEXT, false),
    ]);
    expect(since(h, redeemed, redeemedFrom)).toEqual([PASS_ENDED_TEXT]);
    // The buyer's clock is the one the date is written on.
    const [buyer] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ timezone: customers.timezone })
        .from(customers)
        .where(eq(customers.id, open.customerId)),
    );
    expect(buyer?.timezone).toBe("America/New_York");
  });
});
