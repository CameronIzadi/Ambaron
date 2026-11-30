// Which Florida counties a ZIP code covers, and which of them count for the surtax
// (docs/estimate.md, "ZIP code to county"). Read from the generated table florida-zips.ts.
//
// The table is by land area, so a ZIP code whose homes all lie on one side of a county line can
// still show a sliver of land on the other. A county with less than COUNTY_SHARE_MIN_BP of the
// ZIP's land is taken to hold none of its buyers: the surtax is a range only across the counties
// at or above it.

import { FLORIDA_ZIP_ROWS } from "./florida-zips.js";

/** A county must hold at least this share of a ZIP code's land, in basis points (5%), to count. */
export const COUNTY_SHARE_MIN_BP = 500;

/** One county a ZIP code covers: its five-digit FIPS code (12 then three digits) and its share. */
export interface ZipCounty {
  fips: string;
  /** The county's share of the ZIP code's land, in basis points: 10000 is all of it. */
  shareBp: number;
}

let byZip: ReadonlyMap<string, readonly ZipCounty[]> | undefined;

function table(): ReadonlyMap<string, readonly ZipCounty[]> {
  if (byZip === undefined) {
    const read = new Map<string, readonly ZipCounty[]>();
    for (const row of FLORIDA_ZIP_ROWS) {
      const [zip = "", ...parts] = row.split(" ");
      read.set(
        zip,
        parts.map((part) => {
          const [county = "", share = ""] = part.split(":");
          return { fips: `12${county}`, shareBp: Number(share) };
        }),
      );
    }
    byZip = read;
  }
  return byZip;
}

/**
 * Every county the table gives a Florida ZIP code, largest share first, or undefined when the
 * table does not hold it (a ZIP code that is not Florida's, or one of post-office boxes alone).
 */
export function floridaZipCounties(zip: string): readonly ZipCounty[] | undefined {
  return table().get(zip);
}

/**
 * The counties of a ZIP code that count for the surtax: those with at least COUNTY_SHARE_MIN_BP
 * of its land, largest first. Undefined when the table does not hold the ZIP code. Never empty:
 * should no county reach the share, the largest one counts alone.
 */
export function countingCounties(zip: string): readonly ZipCounty[] | undefined {
  const counties = floridaZipCounties(zip);
  if (counties === undefined) {
    return undefined;
  }
  const counting = counties.filter((county) => county.shareBp >= COUNTY_SHARE_MIN_BP);
  return counting.length > 0 ? counting : counties.slice(0, 1);
}

/** How many ZIP codes the table holds. */
export function floridaZipCount(): number {
  return table().size;
}

/** Every ZIP code the table holds, sorted. */
export function floridaZipCodes(): readonly string[] {
  return [...table().keys()];
}
