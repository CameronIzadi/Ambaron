// Whether the buyer's Buying Pass allows the financing comparison now (docs/pass.md, "The
// financing comparison", rule 7), asked inside the transaction that writes, after its lock.
//
// The one reading that decides it is the pass's: readBuyerPass through entitlementsFor, as
// passOutreach asks it. One thing is added: the moment it is held against. readBuyerPass reads
// now(), which is the transaction's start; a write that waited for the buyer's lock would hold the
// pass against a moment before the wait. So the database's clock is read again here, with
// clock_timestamp(), after the lock is held, and the later of the two is used. A later moment
// only ever ends a pass sooner.

import { eq, sql } from "drizzle-orm";
import { entitlementsFor, type PlanSettings } from "../billing/entitlements.js";
import { readBuyerPass } from "../billing/pass-store.js";
import type { Tx } from "../db/client.js";
import { passes } from "../db/schema/pass.js";
import { customers } from "../db/schema.js";

/** True when the buyer's pass is live at this moment of the transaction. Works as either role. */
export async function passLiveNow(
  tx: Tx,
  customerId: string,
  settings: PlanSettings | undefined,
): Promise<boolean> {
  if (!settings) {
    return false;
  }
  const pass = await readBuyerPass(tx, customerId);
  const [buyer] = await tx
    .select({
      plan: customers.plan,
      // The database's own clock as it is now, not as it was when the transaction began.
      at: sql<Date>`clock_timestamp()`.mapWith(passes.endsAt),
    })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  if (!buyer) {
    return false;
  }
  const read =
    pass.kind === "live" && buyer.at.getTime() > pass.asOf.getTime()
      ? { ...pass, asOf: buyer.at }
      : pass;
  return entitlementsFor(buyer.plan, settings, read).outreach === "pass";
}
