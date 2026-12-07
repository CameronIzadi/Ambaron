// What a buyer has, read in one transaction (docs/billing.md, "What each plan allows"): the plan
// stored from the payment provider's word, a live plan granted by a purchase, and the Buying Pass.
// Everything that asks what a buyer may do reads it here and hands it to entitlementsFor, so the
// grant and the pass are never left out by one caller and counted by another.
//
// Every read here is of columns the run role may read in the buyer's own scope (customers.plan,
// plan_grants and the pass's columns), so it works in a run as well as for the owner.

import { and, desc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { passes, planGrants } from "../db/schema/pass.js";
import { customers, type Plan } from "../db/schema.js";
import {
  type BuyerGrant,
  type BuyerPass,
  type Entitlements,
  effectivePlan,
  entitlementsFor,
  NO_GRANT,
  type PlanSettings,
  planRank,
} from "./entitlements.js";

/** What a buyer has now. */
export interface Standing {
  /** customers.plan: what the payment provider said when last asked, or free. */
  stored: Plan;
  /** A live grant, the highest when there are several. */
  grant: BuyerGrant;
  /** The higher of the two (`effectivePlan`). */
  plan: Plan;
  /** The Buying Pass, read with the database's own clock (`readBuyerPass`). */
  pass: BuyerPass;
}

/**
 * The buyer's Buying Pass as `entitlementsFor` takes it (src/billing/entitlements.ts), with the
 * database's own clock read in the same query, and so the same transaction, as the pass's row:
 * a live pass carries its end and that moment, and gives outreach only while the moment is
 * before the end. "ended" when the buyer has only ended passes, "none" otherwise; a checkout
 * not yet paid is no pass.
 *
 * It reads only the columns the run role is granted, so it works inside a run's own scope as
 * well as for the owner. This is the one place that says whether a buyer has a pass: everything
 * later in this stream that may contact a dealer asks it.
 */
export async function readBuyerPass(tx: Tx, customerId: string): Promise<BuyerPass> {
  const rows = await tx
    .select({
      status: passes.status,
      endsAt: passes.endsAt,
      // The database's clock read at this statement (clock_timestamp(), not the transaction's
      // start): never the app's clock, an event's time or a model's (the comment on BuyerPass
      // says why), and never stale for a claim that waited for the buyer's lock across the end.
      asOf: sql<Date>`clock_timestamp()`.mapWith(passes.endsAt),
    })
    .from(passes)
    .where(and(eq(passes.customerId, customerId), inArray(passes.status, ["live", "ended"])));
  const live = rows.find((row) => row.status === "live");
  if (live?.endsAt) {
    return { kind: "live", endsAt: live.endsAt, asOf: live.asOf };
  }
  return rows.length > 0 ? { kind: "ended" } : { kind: "none" };
}

/**
 * The buyer's live grant, the highest plan among those the database's clock is inside, read with
 * that clock (clock_timestamp(), as readBuyerPass reads the pass) and never the app's.
 */
export async function readBuyerGrant(tx: Tx, customerId: string): Promise<BuyerGrant> {
  const rows = await tx
    .select({ plan: planGrants.plan, endsAt: planGrants.endsAt })
    .from(planGrants)
    .where(
      and(
        eq(planGrants.customerId, customerId),
        lte(planGrants.startsAt, sql`clock_timestamp()`),
        gt(planGrants.endsAt, sql`clock_timestamp()`),
      ),
    )
    .orderBy(desc(planGrants.endsAt));
  // The highest plan; of two grants of one plan, the one that ends last (the rows come in that
  // order, so a later row replaces an earlier one only when its plan is higher).
  let grant: BuyerGrant = NO_GRANT;
  for (const row of rows) {
    if (grant.kind !== "live" || planRank(row.plan) > planRank(grant.plan)) {
      grant = { kind: "live", plan: row.plan, endsAt: row.endsAt };
    }
  }
  return grant;
}

/**
 * When the buyer's granted plans run out, counting a grant that follows the live one (two free
 * quarters redeemed one after the other run end to end: src/billing/pass-credit.ts), or undefined
 * when no grant is live now. A checkout made during a grant charges first at this moment.
 */
export async function grantsRunUntil(tx: Tx, customerId: string): Promise<Date | undefined> {
  if ((await readBuyerGrant(tx, customerId)).kind !== "live") {
    return undefined;
  }
  const [row] = await tx
    .select({ endsAt: planGrants.endsAt })
    .from(planGrants)
    .where(
      and(eq(planGrants.customerId, customerId), gt(planGrants.endsAt, sql`clock_timestamp()`)),
    )
    .orderBy(desc(planGrants.endsAt))
    .limit(1);
  return row?.endsAt;
}

/** What the buyer has now, or undefined when there is no such customer in the scope. */
export async function readStanding(tx: Tx, customerId: string): Promise<Standing | undefined> {
  const [buyer] = await tx
    .select({ plan: customers.plan })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  if (!buyer) {
    return undefined;
  }
  const grant = await readBuyerGrant(tx, customerId);
  return {
    stored: buyer.plan,
    grant,
    plan: effectivePlan(buyer.plan, grant),
    pass: await readBuyerPass(tx, customerId),
  };
}

/**
 * What the buyer may do now, from what they have. A customer the scope does not hold gets the free
 * plan's limits with no pass: the smaller answer.
 */
export async function entitlementsIn(
  tx: Tx,
  customerId: string,
  settings: PlanSettings,
): Promise<Entitlements> {
  const standing = await readStanding(tx, customerId);
  return standing
    ? entitlementsFor(standing.plan, settings, standing.pass)
    : entitlementsFor("free", settings);
}

/**
 * Whether the buyer may text Ambaron now (`Entitlements.texting`): a live Buying Pass, a paid
 * plan, or a live grant. The members-only gate asks this before any model is.
 */
export async function textingIn(
  tx: Tx,
  customerId: string,
  settings: PlanSettings,
): Promise<boolean> {
  return (await entitlementsIn(tx, customerId, settings)).texting;
}

/**
 * The most cars the buyer's household may keep now (`Entitlements.carsMax`). Asked under the
 * buyer's lock by whatever adds a car, so two adds at once cannot both pass the limit.
 */
export async function carsMaxFor(
  tx: Tx,
  customerId: string,
  settings: PlanSettings,
): Promise<number> {
  return (await entitlementsIn(tx, customerId, settings)).carsMax;
}
