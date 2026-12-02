// What only a real Postgres server can show of the plan of first emails (docs/pass.md, "The plan
// and the one approval"): the buyer's tap and a cancel at the same moment, on two connections.
// PGlite has one connection, so there every transaction already waits for the one before. Skipped
// unless TEST_DATABASE_URL names a server (npm run test:postgres starts one). Nothing reaches the
// network.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PassPlans, PLAN_NOT_RELEASED, releasePlan } from "../src/billing/pass-plan.js";
import { endLivePass, outreachBegun } from "../src/billing/pass-store.js";
import type { Database } from "../src/db/client.js";
import { lockCustomer } from "../src/db/queries.js";
import { passes, passPlans } from "../src/db/schema/pass.js";
import { actions, approvals, listings, searches } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { timerSettingsFrom } from "../src/timers/settings.js";
import { listApp, listedDealer, newBuyer } from "./dealer-list-fixtures.js";
import { freshDatabase, type Harness } from "./helpers.js";
import { newVin } from "./listing-fixtures.js";

const onServer = Boolean(process.env.TEST_DATABASE_URL);

let database: Database;
beforeAll(async () => {
  if (onServer) {
    database = await freshDatabase();
  }
});
afterAll(async () => {
  await database?.close();
});

function gate(): { opened: Promise<void>; open(): void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

async function waitingForLock(): Promise<number> {
  const [row] = (await database.db.execute(sql`
    select count(*)::int as waiting from pg_locks
    where locktype = 'advisory' and not granted
      and database = (select oid from pg_database where datname = current_database())`)) as unknown as {
    waiting: number;
  }[];
  return row?.waiting ?? 0;
}

async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting until ${what}`);
}

/** A buyer with a live pass paid in full and a waiting plan of one dealer, its action approved. */
async function approvedPlan(h: Harness) {
  const buyer = await newBuyer(h, "33139");
  const customerId = buyer.scope.customerId;
  const dealer = await listedDealer(h);
  const passId = await systemRun(database.db, async (tx) => {
    const [pass] = await tx
      .insert(passes)
      .values({
        customerId,
        provider: "stand-in",
        providerSessionId: `cs_race_${randomUUID().replaceAll("-", "")}`,
        offeredAt: new Date(),
        status: "live",
        boughtAt: sql`now() - interval '1 hour'`,
        startsAt: sql`now() - interval '1 hour'`,
        endsAt: sql`now() + interval '89 days'`,
        amountPaidCents: 19_900,
        providerPaymentId: `pi_${randomUUID().slice(0, 12)}`,
      })
      .returning({ id: passes.id });
    await tx
      .update(searches)
      .set({ models: ["CR-V"] })
      .where(eq(searches.id, buyer.searchId));
    return pass?.id ?? "";
  });
  const [car] = await systemRun(database.db, (tx) =>
    tx
      .insert(listings)
      .values({
        customerId,
        searchId: buyer.searchId,
        provider: "stand-in",
        providerRef: `car-${randomUUID().slice(0, 8)}`,
        vin: newVin(),
        year: 2023,
        make: "Honda",
        model: "CR-V",
        price: 27_000,
        dealerRef: dealer.providerRef,
        dealerName: dealer.name,
        dealerState: "FL",
        origin: "reach",
        expiresAt: new Date(Date.now() + 7 * 86_400_000),
      })
      .returning({ id: listings.id }),
  );
  const plans = new PassPlans({
    db: h.ambaron.db,
    outbox: h.ambaron.outbox,
    approvals: h.ambaron.approvals,
    clock: h.clock,
    settings: h.ambaron.config,
    timerSettings: timerSettingsFrom(h.ambaron.config),
    reach: async () => ({
      kind: "counted",
      counts: {
        dealersWithCar: 1,
        dealersWithCarFloor: false,
        dealersLooked: 1,
        reachable: 1,
        byAgreed: 0,
        byPublished: 1,
        notReachable: 0,
        saidNo: 0,
        notKnown: 0,
      },
      members: [
        {
          providerRef: dealer.providerRef,
          dealerId: dealer.id,
          listingId: car?.id ?? "",
          settled: true,
        },
      ],
      found: { dealersFound: 1, floor: false },
      at: h.clock.now(),
    }),
  });
  const made = await plans.make(customerId, { asked: true });
  if (made.kind !== "made") {
    throw new Error(made.kind);
  }
  // The tap: a link of the plan used and the action approved, as redeem leaves them, before the
  // outbox sends it. Only a plan with a used link is released.
  await systemRun(database.db, async (tx) => {
    await tx.insert(approvals).values({
      customerId,
      actionId: made.actionId,
      tokenHash: `tap-${randomUUID()}`,
      actionDigest: "digest",
      summary: { title: "t", lines: [] },
      expiresAt: new Date(Date.now() + 3_600_000),
      usedAt: new Date(),
    });
    await tx
      .update(actions)
      .set({ status: "approved" })
      .where(and(eq(actions.id, made.actionId), eq(actions.status, "awaiting_approval")));
  });
  return { customerId, passId, planId: made.planId, actionId: made.actionId, scope: buyer.scope };
}

/** The YES to a cancel, as the gate decides it: under the buyer's lock, from outreachBegun. */
function cancel(customerId: string, passId: string, held?: { open(): void; letGo: Promise<void> }) {
  return systemRun(database.db, async (tx) => {
    await lockCustomer(tx, customerId);
    held?.open();
    await held?.letGo;
    const begun = await outreachBegun(tx, customerId, passId);
    return endLivePass(tx, {
      passId,
      customerId,
      reason: begun ? "cancelled" : "refunded",
      ...(begun ? {} : { refundCase: "cancel_before_outreach" as const }),
    });
  });
}

describe.skipIf(!onServer)("the plan's tap against a cancel, on a real Postgres server", () => {
  it("when the YES wins, the tap releases nothing, and no email can ever be recorded for the plan", async () => {
    const { h } = listApp(database);
    const plan = await approvedPlan(h);
    const held = gate();
    const letGo = gate();
    const yes = cancel(plan.customerId, plan.passId, { open: held.open, letGo: letGo.opened });
    await held.opened;
    const send = h.ambaron.outbox.dispatch(plan.scope, plan.actionId);
    try {
      await until(async () => (await waitingForLock()) >= 1, "the tap's release waits for the YES");
    } finally {
      letGo.open();
      await yes;
    }
    // Ending the pass made its waiting plan void in the same transaction, so the release finds a
    // plan no longer waiting.
    expect(await send).toEqual({ status: "failed", error: PLAN_NOT_RELEASED.notWaiting });
    const [row] = await systemRun(database.db, (tx) =>
      tx.select().from(passPlans).where(eq(passPlans.id, plan.planId)),
    );
    expect(row?.state).not.toBe("released");
    const [pass] = await systemRun(database.db, (tx) =>
      tx.select().from(passes).where(eq(passes.id, plan.passId)),
    );
    expect(pass).toMatchObject({ endReason: "refunded", refundCase: "cancel_before_outreach" });
    const emails = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(and(eq(actions.customerId, plan.customerId), eq(actions.kind, "email.send"))),
    );
    expect(emails).toEqual([]);
  });

  it("when the tap wins, the cancel still refunds in full, since no email is claimed", async () => {
    const { h } = listApp(database);
    const plan = await approvedPlan(h);
    // Something else holds the buyer's lock, so the release and then the cancel queue behind it.
    const held = gate();
    const letGo = gate();
    const blocker = systemRun(database.db, async (tx) => {
      await lockCustomer(tx, plan.customerId);
      held.open();
      await letGo.opened;
    });
    await held.opened;
    const release = releasePlan(database.db, plan.actionId);
    await until(async () => (await waitingForLock()) >= 1, "the release waits");
    const yes = cancel(plan.customerId, plan.passId);
    await until(async () => (await waitingForLock()) >= 2, "the cancel waits behind it");
    letGo.open();
    await blocker;
    expect(await release).toEqual({ status: "released" });
    expect(await yes).toBe(true);
    const [pass] = await systemRun(database.db, (tx) =>
      tx.select().from(passes).where(eq(passes.id, plan.passId)),
    );
    expect(pass).toMatchObject({
      status: "ended",
      endReason: "refunded",
      refundCase: "cancel_before_outreach",
    });
    expect(
      await systemRun(database.db, (tx) => outreachBegun(tx, plan.customerId, plan.passId)),
    ).toBe(false);
  });
});
