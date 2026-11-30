// Who may buy a Buying Pass: a buyer whose stored ZIP code is in Florida (docs/pass.md, rule 4).
// Code decides it from stored data and never from what a model says.
//
// Florida is decided as the out-the-door estimate decides it for a buyer (docs/estimate.md):
// by the state the ZIP code table of the `zipcodes` package gives the code (stateOfZip). The
// estimate's Census table of ZIP codes and counties is not used here: it has no entry for a ZIP
// code of post-office boxes alone or of a single site, which is still a Florida ZIP code.

import { and, desc, eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { searches } from "../db/schema.js";
import { stateOfZip } from "../estimate/estimator.js";

/**
 * Whether a five-digit US ZIP code is in Florida: one the ZIP code table knows and places there.
 * A code with a Florida prefix that the table does not know (one not assigned) is not, and nor is
 * anything else.
 */
export function isFloridaZip(postalCode: string): boolean {
  return stateOfZip(postalCode) === "FL";
}

/**
 * The ZIP code the pass is sold by: that of the buyer's most recent search that has been read
 * back to them and has not ended or been replaced (active or paused), the same ZIP that sets
 * their clock. A pending search is left out: its read-back has not gone out, so the buyer has not
 * been shown the ZIP the model put in it. Undefined when they have no such search. Works in the
 * buyer's own scope, and as the owner.
 */
export async function passZipOf(tx: Tx, customerId: string): Promise<string | undefined> {
  const [search] = await tx
    .select({ postalCode: searches.postalCode })
    .from(searches)
    .where(and(eq(searches.customerId, customerId), inArray(searches.status, ["active", "paused"])))
    .orderBy(desc(searches.createdAt), desc(searches.id))
    .limit(1);
  return search?.postalCode;
}
