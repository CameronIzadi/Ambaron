// How far a shop is from the customer, from what is installed (docs/shops.md, "Distance"): the
// `zipcodes` package the searches already use for a buyer's clock (src/searches/timezone.ts) gives
// each US ZIP code's centre, and the distance is between the two centres. No geocoder is reached:
// a street-level distance needs one (the Census Bureau's is free; Google's and Mapbox's are paid),
// and adding a vendor is Cameron's to approve (the research file of step 4, "Geocoding"). So a
// shop's distance is the distance between ZIP codes, said "about", and a shop in the customer's own
// ZIP code is "0" miles from it.

import { createRequire } from "node:module";
import { timezoneOfZip } from "../searches/timezone.js";

type ZipCodes = typeof import("zipcodes");
const require = createRequire(import.meta.url);
let zipcodes: ZipCodes | undefined;

function zips(): ZipCodes {
  zipcodes ??= require("zipcodes") as ZipCodes;
  return zipcodes;
}

/** A US ZIP code's city, state and clock, or undefined when the ZIP list does not hold it. */
export function zipPlace(
  zip: string,
): { city: string; state: string; timeZone: string | undefined } | undefined {
  if (!/^\d{5}$/.test(zip) || !Object.hasOwn(zips().codes, zip)) {
    return undefined;
  }
  const place = zips().codes[zip];
  if (place?.country !== "US") {
    return undefined;
  }
  return { city: place.city, state: place.state, timeZone: timezoneOfZip(zip) };
}

/** Whole miles between two US ZIP codes' centres, or null when either is not on the list. */
export function zipMiles(from: string, to: string): number | null {
  if (!zipPlace(from) || !zipPlace(to)) {
    return null;
  }
  if (from === to) {
    return 0;
  }
  const miles = zips().distance(from, to);
  return typeof miles === "number" && Number.isFinite(miles) ? Math.round(miles) : null;
}
