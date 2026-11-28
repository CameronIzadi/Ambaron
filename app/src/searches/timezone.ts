// The buyer's clock, from the ZIP code of a search they save (docs/searches.md, rule 6).
//
// Two maintained packages do this, neither written here: `zipcodes` (BSD licence) gives the
// point a US ZIP code stands for, and `@photostructure/tz-lookup` (CC0) gives the IANA
// timezone at a point from the timezone boundaries. A table of ZIP code to timezone was
// tried and left out: the most used one (zipcode-to-timezone) has had no release since 2022,
// leaves Puerto Rico out and puts Ontario, Oregon, which keeps Mountain time, on Pacific time.
//
// The ZIP data is large, so it is loaded the first time a ZIP is looked up, not at start.

import { createRequire } from "node:module";

type ZipCodes = typeof import("zipcodes");
type TzLookup = typeof import("@photostructure/tz-lookup");

const require = createRequire(import.meta.url);
let loaded: { zipcodes: ZipCodes; tzLookup: TzLookup } | undefined;

function packages(): { zipcodes: ZipCodes; tzLookup: TzLookup } {
  loaded ??= {
    zipcodes: require("zipcodes") as ZipCodes,
    tzLookup: require("@photostructure/tz-lookup") as TzLookup,
  };
  return loaded;
}

/** Whether the runtime knows a timezone by this name. */
function isKnownTimezone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/**
 * The timezone a US ZIP code is in, or undefined when the lookup does not know it. Only a
 * five-digit code is looked up: the package also holds Canadian codes, which a search does
 * not take.
 */
export function timezoneOfZip(postalCode: string): string | undefined {
  if (!/^\d{5}$/.test(postalCode)) {
    return undefined;
  }
  const { zipcodes, tzLookup } = packages();
  if (!Object.hasOwn(zipcodes.codes, postalCode)) {
    return undefined;
  }
  const place = zipcodes.codes[postalCode];
  if (!place || !Number.isFinite(place.latitude) || !Number.isFinite(place.longitude)) {
    return undefined;
  }
  let zone: string;
  try {
    zone = tzLookup(place.latitude, place.longitude);
  } catch {
    return undefined;
  }
  // A timezone the runtime cannot read would be no clock at all.
  return typeof zone === "string" && isKnownTimezone(zone) ? zone : undefined;
}
