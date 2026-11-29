// Who may buy a Buying Pass: a buyer whose stored ZIP code is in Florida (docs/pass.md, rule 4).
// Code decides it from stored data and never from what a model says.
//
// The plan's-features stream is building a fuller Florida table (counties, tax and fees) that is
// to replace this list when the two are merged. Until then the pass's own code holds this one.

import { and, desc, eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { searches } from "../db/schema.js";

/**
 * The first three digits of every Florida ZIP code. Read on 2026-11-29 from two sources that
 * agree: the data of the `zipcodes` package, version 8.0.0, already a dependency here (every
 * five-digit code it marks FL, by its prefix), and Wikipedia's list of ZIP Code prefixes, as
 * mirrored at wiki.riteme.site. 340 is the armed forces' (APO and FPO, the Americas), and 343,
 * 345 and 348 are not in use; none of the four is Florida's.
 */
const FLORIDA_ZIP_PREFIXES: ReadonlySet<string> = new Set([
  "320",
  "321",
  "322",
  "323",
  "324",
  "325",
  "326",
  "327",
  "328",
  "329",
  "330",
  "331",
  "332",
  "333",
  "334",
  "335",
  "336",
  "337",
  "338",
  "339",
  "341",
  "342",
  "344",
  "346",
  "347",
  "349",
]);

/** Whether a five-digit US ZIP code is in Florida. Anything else is not. */
export function isFloridaZip(postalCode: string): boolean {
  return /^\d{5}$/.test(postalCode) && FLORIDA_ZIP_PREFIXES.has(postalCode.slice(0, 3));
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
