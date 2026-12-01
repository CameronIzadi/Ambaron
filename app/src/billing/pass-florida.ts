// Who may buy a Buying Pass: a buyer whose stored ZIP code is in Florida (docs/pass.md, rule 4).
// Code decides it from stored data and never from what a model says.
//
// It rests on the plan's features' table of Florida ZIP codes (src/estimate/zips.ts, from the
// Census Bureau's 2020 ZIP-area-to-county file), which replaced the three-digit prefixes this file
// held until 2026-11-30. That table holds only ZIP codes with land: a code of post-office boxes
// alone, or of one building or organisation, is not in it. Of the 1,494 five-digit codes the
// `zipcodes` package marks FL, 481 are such codes, and every code the table holds the package marks
// FL. So a code the table does not hold is taken as Florida's when the package marks it FL, and a
// buyer with a post-office box ZIP code is not turned away (test/pass-florida.test.ts pins both).

import { and, desc, eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { searches } from "../db/schema.js";
import { stateOfZip } from "../estimate/estimator.js";
import { floridaZipCounties } from "../estimate/zips.js";

/** Whether a five-digit US ZIP code is in Florida. Anything else is not. */
export function isFloridaZip(postalCode: string): boolean {
  if (!/^\d{5}$/.test(postalCode)) {
    return false;
  }
  return floridaZipCounties(postalCode) !== undefined || stateOfZip(postalCode) === "FL";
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
