// The dealer channel's question of the Buying Pass, answered from the pass (docs/pass.md,
// rule 5, and docs/dealers.md, rule 3): may Ambaron contact dealers for this buyer now?
//
// Nothing else decides it, and nothing here reads passes.status for it: the buyer's pass is read
// by readBuyerPass, with the database's own clock in the same query, and the answer is
// entitlementsFor's. So a pass whose row still says live after its end gives no outreach, and
// neither does an ended pass or a checkout not yet paid.

import { eq } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { customers } from "../db/schema.js";
import type { DealerOutreach } from "../dealers/outreach.js";
import { entitlementsFor, type PlanSettings } from "./entitlements.js";
import { readBuyerPass } from "./pass-store.js";

/**
 * The seam wired to the pass. Asked inside the transaction it is given: the outbox's claim, in
 * the buyer's own scope as the run role, and the grant's step when an email is recorded. Both
 * the buyer's plan and the pass's columns it reads are the run role's to read, so it works there
 * as well as for the owner.
 */
export function passOutreach(settings: PlanSettings): DealerOutreach {
  return {
    async mayContact(tx: Tx, customerId: string): Promise<boolean> {
      const [buyer] = await tx
        .select({ plan: customers.plan })
        .from(customers)
        .where(eq(customers.id, customerId))
        .limit(1);
      if (!buyer) {
        return false;
      }
      const pass = await readBuyerPass(tx, customerId);
      return entitlementsFor(buyer.plan, settings, pass).outreach === "pass";
    },
  };
}
