// What the tests of the Buying Pass's sending step share (docs/dealers.md, "Sending the first
// emails"): a buyer in Florida with a live pass, cars at dealers on the list, and a plan of first
// emails written as the owner as the plan's own code writes one (the outreach.start action first,
// then the plan, then its dealers), waiting for the tap or released by it. The plan's real maker is
// another piece's; these tests need only plans in the state they name. Every name and address is
// invented, on .example and .test domains. Nothing reaches the network.

import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { OutreachStartPayload } from "../src/actions/payloads.js";
import { endLivePass, type LiveEndReason } from "../src/billing/pass-store.js";
import { idempotencyKey } from "../src/core/ids.js";
import type { Database, Db } from "../src/db/client.js";
import { lockCustomer } from "../src/db/queries.js";
import {
  dealerEmails,
  dealerThreads,
  passes,
  passPlanDealers,
  passPlans,
} from "../src/db/schema/pass.js";
import { actions, listings } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { firstEmail } from "../src/dealers/outreach-wording.js";
import type { DealerRow } from "../src/dealers/reach.js";
import { carName } from "../src/listings/wording.js";
import { listedDealer, livePass, newBuyer, unique } from "./dealer-list-fixtures.js";
import type { Harness } from "./helpers.js";

export type PlanBuyer = Awaited<ReturnType<typeof newBuyer>> & { passId: string };

/** A buyer with an active search at a Florida ZIP code and a live pass. */
export async function passBuyer(h: Harness, zip = "33139"): Promise<PlanBuyer> {
  const buyer = await newBuyer(h, zip);
  return { ...buyer, passId: await livePass(h, buyer.scope) };
}

/**
 * A car of the buyer's search at this dealer, stored as a first result is, kept seven more days:
 * a 2023 Honda CR-V EX-L, with a stock number unless told otherwise.
 */
export async function planCar(
  h: Harness,
  buyer: { scope: Scope; searchId: string },
  dealer: DealerRow,
  options: { stockNumber?: string | null; vin?: string; expiresAt?: Date } = {},
): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(listings)
      .values({
        customerId: buyer.scope.customerId,
        searchId: buyer.searchId,
        provider: dealer.provider,
        providerRef: unique("car-"),
        vin: options.vin ?? `1HGRS4H7${randomUUID().replaceAll("-", "").slice(0, 9).toUpperCase()}`,
        year: 2023,
        make: "Honda",
        model: "CR-V",
        trim: "EX-L",
        price: 27_000,
        stockNumber:
          options.stockNumber === undefined
            ? `H${String(Math.floor(Math.random() * 90_000) + 10_000)}`
            : options.stockNumber,
        dealerRef: dealer.providerRef,
        dealerName: dealer.name,
        dealerState: "FL",
        expiresAt: options.expiresAt ?? new Date(Date.now() + 7 * 86_400_000),
      })
      .returning({ id: listings.id }),
  );
  return row?.id ?? "";
}

/** One dealer of a plan, with its car and wave. */
export interface Member {
  dealer: DealerRow;
  listingId: string;
  wave: 1 | 2;
}

/** `count` dealers on the list, each with a published address and a car of the buyer's. */
export async function members(
  h: Harness,
  buyer: PlanBuyer,
  count: number,
  waveSize = 5,
): Promise<Member[]> {
  const made: Member[] = [];
  for (let at = 0; at < count; at += 1) {
    const dealer = await listedDealer(h);
    made.push({
      dealer,
      listingId: await planCar(h, buyer, dealer),
      wave: at < waveSize ? 1 : 2,
    });
  }
  return made;
}

/** A plan as stored: its id, its action's and its dealers' rows in order. */
export interface StoredPlan {
  planId: string;
  actionId: string;
  rows: { id: string; dealerId: string; listingId: string; wave: 1 | 2; position: number }[];
  payload: OutreachStartPayload;
}

/**
 * A plan of first emails for the buyer's live pass, written as the owner as the plan's code writes
 * one: the outreach.start action waiting for the tap, with each dealer's first email in its
 * payload (firstEmail's words for the stored car and the ZIP code), then the plan, then its rows.
 * With `released`, the tap is taken as redeemed and the action sent: the plan is released on the
 * database's clock.
 */
export async function storePlan(
  h: Harness,
  buyer: PlanBuyer,
  planned: readonly Member[],
  options: { released?: boolean; zip?: string } = {},
): Promise<StoredPlan> {
  const planId = randomUUID();
  const db = h.ambaron.db;
  const rows: StoredPlan["rows"] = [];
  const entries: OutreachStartPayload["dealers"] = [];
  for (const [index, member] of planned.entries()) {
    const [car] = await systemRun(db, (tx) =>
      tx.select().from(listings).where(eq(listings.id, member.listingId)),
    );
    if (!car) {
      throw new Error("the plan's car is not stored");
    }
    const words = firstEmail({
      car: carName(car),
      stockNumber: car.stockNumber,
      vin: car.vin,
      zip: options.zip ?? "33139",
    });
    const id = randomUUID();
    rows.push({
      id,
      dealerId: member.dealer.id,
      listingId: member.listingId,
      wave: member.wave,
      position: index + 1,
    });
    entries.push({
      planDealerId: id,
      dealerId: member.dealer.id,
      listingId: member.listingId,
      wave: member.wave,
      subject: words.subject,
      text: words.text,
    });
  }
  const payload: OutreachStartPayload = { passId: buyer.passId, planId, dealers: entries };
  const actionId = await systemRun(db, async (tx) => {
    const now = h.clock.now();
    const [action] = await tx
      .insert(actions)
      .values({
        customerId: buyer.scope.customerId,
        kind: "outreach.start",
        idempotencyKey: idempotencyKey("test-plan", planId),
        payload,
        status: "awaiting_approval",
        policyReason: "the buyer's tap on the plan",
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: actions.id });
    const made = action?.id ?? "";
    await tx.insert(passPlans).values({
      id: planId,
      customerId: buyer.scope.customerId,
      passId: buyer.passId,
      actionId: made,
      searchId: buyer.searchId,
    });
    for (const row of rows) {
      await tx.insert(passPlanDealers).values({
        id: row.id,
        customerId: buyer.scope.customerId,
        planId,
        passId: buyer.passId,
        dealerId: row.dealerId,
        listingId: row.listingId,
        wave: row.wave,
        position: row.position,
      });
    }
    return made;
  });
  if (options.released !== false) {
    await releaseStored(db, { planId, actionId, at: h.clock.now() });
  }
  return { planId, actionId, rows, payload };
}

/** The tap's release, as the outbox's send of the action leaves it: the action sent, the plan released. */
export async function releaseStored(
  db: Db,
  input: { planId: string; actionId: string; at: Date },
): Promise<void> {
  await systemRun(db, async (tx) => {
    await tx
      .update(actions)
      .set({ status: "sent", sentAt: input.at, updatedAt: input.at })
      .where(eq(actions.id, input.actionId));
    await tx
      .update(passPlans)
      .set({ state: "released", releasedAt: sql`now()` })
      .where(eq(passPlans.id, input.planId));
  });
}

/** The plan's rows as stored, in order. */
export async function planRows(db: Db, planId: string) {
  return systemRun(db, (tx) =>
    tx
      .select()
      .from(passPlanDealers)
      .where(eq(passPlanDealers.planId, planId))
      .orderBy(passPlanDealers.position),
  );
}

/** The plan as stored. */
export async function planNow(db: Db, planId: string) {
  const [row] = await systemRun(db, (tx) =>
    tx.select().from(passPlans).where(eq(passPlans.id, planId)),
  );
  return row;
}

/** Every email.send of the buyer's, oldest first, with its codeKind. */
export async function emailActions(db: Db, customerId: string) {
  return systemRun(db, (tx) =>
    tx
      .select({
        id: actions.id,
        status: actions.status,
        error: actions.error,
        key: actions.idempotencyKey,
        payload: actions.payload,
        failureCode: actions.failureCode,
      })
      .from(actions)
      .where(and(eq(actions.customerId, customerId), eq(actions.kind, "email.send")))
      .orderBy(actions.createdAt, actions.id),
  );
}

/** The thread a plan's row was asked in. */
export async function threadOfRow(db: Db, rowId: string) {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({ thread: dealerThreads })
      .from(passPlanDealers)
      .innerJoin(dealerThreads, eq(dealerThreads.id, passPlanDealers.threadId))
      .where(eq(passPlanDealers.id, rowId)),
  );
  return row?.thread;
}

/** Ends the buyer's live pass as the owner's code does, through endLivePass, under their lock. */
export async function endPassNow(
  db: Db,
  buyer: PlanBuyer,
  reason: LiveEndReason = "expired",
): Promise<boolean> {
  return systemRun(db, async (tx) => {
    await lockCustomer(tx, buyer.scope.customerId);
    return endLivePass(tx, {
      passId: buyer.passId,
      customerId: buyer.scope.customerId,
      reason,
    });
  });
}

/** The pass as stored. */
export async function passNow(db: Db, passId: string) {
  const [row] = await systemRun(db, (tx) => tx.select().from(passes).where(eq(passes.id, passId)));
  return row;
}

/**
 * The sending step works across every buyer of the database, and the tests of a file share one:
 * this ends what an earlier test left due (every live pass, through endLivePass, and every email to a
 * dealer still approved or being sent), so each test sees its own buyer's emails alone.
 */
export async function endEarlierPasses(database: Database): Promise<void> {
  await systemRun(database.db, async (tx) => {
    const live = await tx
      .select({ id: passes.id, customerId: passes.customerId })
      .from(passes)
      .where(eq(passes.status, "live"));
    for (const pass of live) {
      await lockCustomer(tx, pass.customerId);
      await endLivePass(tx, { passId: pass.id, customerId: pass.customerId, reason: "expired" });
    }
    await tx
      .update(actions)
      .set({ status: "failed", error: "left by an earlier test" })
      .where(and(eq(actions.kind, "email.send"), inArray(actions.status, ["approved", "sending"])));
  });
}

/** Moves the app's clock forward to a moment (it starts on Friday 13 November 2026, 10:00 in Miami). */
export function clockTo(h: Harness, iso: string): void {
  const minutes = (new Date(iso).getTime() - h.clock.now().getTime()) / 60_000;
  if (minutes < 0) {
    throw new Error("the clock only moves forward");
  }
  h.clock.advanceMinutes(minutes);
}

/** Miami's clock in November is UTC-5: these are the moments the tests use. */
export const MIAMI = {
  friday19: "2026-11-14T00:00:00Z",
  saturday08: "2026-11-14T13:00:00Z",
  saturday19: "2026-11-15T00:00:00Z",
  sunday07: "2026-11-15T12:00:00Z",
  sunday12: "2026-11-15T17:00:00Z",
  sunday23: "2026-11-16T04:00:00Z",
  monday08: "2026-11-16T13:00:00Z",
  monday10: "2026-11-16T15:00:00Z",
  tuesday0959: "2026-11-17T14:59:00Z",
  tuesday10: "2026-11-17T15:00:00Z",
  tuesday1830: "2026-11-17T23:30:00Z",
  wednesday08: "2026-11-18T13:00:00Z",
  wednesday10: "2026-11-18T15:00:00Z",
  thursday10: "2026-11-19T15:00:00Z",
  friday10: "2026-11-20T15:00:00Z",
} as const;

/** The thread an asked row's first email went into, read as the owner. */
export async function threadOf(h: Harness, rowId: string) {
  const thread = await threadOfRow(h.ambaron.db, rowId);
  if (!thread) {
    throw new Error("the row has no thread");
  }
  return thread;
}

/** Sets a thread's reply as a dealer's run would leave it, as the owner. */
export async function setReply(h: Harness, threadId: string, reply: string | null): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx.execute(sql`update dealer_threads set reply = ${reply} where id = ${threadId}`),
  );
}

/** The outgoing emails stored in a thread, oldest first. */
export async function outgoingOf(db: Db, threadId: string) {
  return systemRun(db, (tx) =>
    tx
      .select()
      .from(dealerEmails)
      .where(and(eq(dealerEmails.threadId, threadId), eq(dealerEmails.direction, "out")))
      .orderBy(dealerEmails.seq),
  );
}
