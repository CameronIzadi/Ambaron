// Code's checks on every shop a search answers (docs/shops.md, "Code's checks"). The answer is
// outside content: a shop is kept only when code can read its number as a US number in E.164 and
// give it a clickable link, and every other fact shown of it is code's own (its distance from the
// ZIP list, its hours from its own page or the default, whether its own site prints its number).
// A shop left out is recorded by a reason code from LEFT_OUT, never by the search's words.

import type { ShopHoursSource, ShopKind, ShopSiteState, WeeklyHours } from "../db/schema/shops.js";
import { publicSiteUrl } from "../dealers/site-net.js";
import { mergeShops } from "./dedupe.js";
import { zipMiles, zipPlace } from "./distance.js";
import { shopPhone } from "./phone.js";
import { isDirectoryHost, type ShopSiteReader } from "./site-check.js";
import type { FoundShop } from "./types.js";

/** Why a shop the search named was not shown, in a closed list of codes. */
export const LEFT_OUT = [
  "no_number",
  "not_us_number",
  "bad_number",
  "wrong_kind",
  "closed",
  "too_far",
  "duplicate",
  "no_link",
  "do_not_call",
  "wrong_number",
  "over_count",
] as const;
export type LeftOut = (typeof LEFT_OUT)[number];

/** A shop as code checked it, ready to be stored on the shop list and shown. */
export interface CheckedShop {
  name: string;
  street: string | null;
  city: string | null;
  zip: string | null;
  /** E.164, by libphonenumber-js. */
  phone: string;
  /** The shop's own site: https, on the public web, and no directory's. */
  website: string | null;
  /** A page the search read for it, https, kept as the link when it has no site of its own. */
  sourceUrl: string | null;
  kind: ShopKind;
  siteState: ShopSiteState;
  hours: WeeklyHours;
  hoursSource: ShopHoursSource;
  timeZone: string;
  /** About this many miles between the two ZIP codes' centres; null when the shop's is not known. */
  miles: number | null;
}

/**
 * Names that are not a repair shop's whatever the search called them: a car wash, a parts store,
 * a tow, a scrapyard, a rental counter. Matched on the shop's name as whole words. A store that
 * also repairs (a parts chain's "AutoCare" centre) does not carry these words.
 */
const NOT_A_REPAIR_SHOP =
  /\b(car ?wash|auto ?spa|detail(?:ing)?|towing|tow service|salvage|junk ?yard|scrap|auto ?parts|autozone|o'?reilly auto parts|advance auto parts|car rental|rent-a-car|insurance|dmv|tag agency|driving school)\b/i;

/** Chains a search may call independent: national service chains, matched as whole words. */
const CHAINS =
  /\b(midas|meineke|firestone|pep boys|jiffy lube|valvoline|goodyear|monro|mavis|ntb|christian brothers automotive|tires plus|precision tune|big o tires|les schwab|discount tire|take 5|grease monkey|aamco|maaco|caliber collision|safelite|car-x|walmart auto|costco tire)\b/i;

/** A field from the answer made fit to store: one line, no control characters, within `max`. */
function clean(value: string | null, max: number): string | null {
  if (value === null) {
    return null;
  }
  const text = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text === "" ? null : text.slice(0, max).trim();
}

/** The kind code keeps: a known chain is a chain, whatever the search said. */
function kindOf(found: FoundShop, name: string): ShopKind {
  if (CHAINS.test(name)) {
    return "chain";
  }
  return found.kind;
}

/** A public https address that is not a directory's, or null. */
function ownSite(value: string | null): string | null {
  if (!value) {
    return null;
  }
  const url = publicSiteUrl(value.trim());
  return url && !isDirectoryHost(url.hostname) ? url.href : null;
}

/** The first public https page among the sources, a directory's included: it is only a link. */
function firstSource(values: readonly string[]): string | null {
  for (const value of values) {
    const url = publicSiteUrl(value.trim());
    if (url && url.href.length <= 500) {
      return url.href;
    }
  }
  return null;
}

export interface CheckContext {
  /** The owner's ZIP code. */
  zip: string;
  /** The owner's clock, used for a shop whose ZIP code is not on the list. */
  ownerTimeZone: string;
  /** SHOPS_RADIUS_MILES. */
  radiusMiles: number;
  /** SHOPS_RESULTS_MAX. */
  resultsMax: number;
  /** SHOPS_DEFAULT_HOURS read as a week. */
  defaultHours: WeeklyHours;
  /** Left out, no site is read and every shop is "not_checked". */
  siteReader?: ShopSiteReader | undefined;
}

/**
 * Checks a search's shops: each number read into E.164, a link found, the wrong kinds and the far
 * ones left out, the same shop merged, the nearest `resultsMax` kept, and each kept shop's own site
 * read (the sites at once, one shop's pages one after another) for its number, its hours and
 * whether it says it is closed for good.
 */
export async function checkShops(
  found: readonly FoundShop[],
  context: CheckContext,
): Promise<{ kept: CheckedShop[]; leftOut: LeftOut[] }> {
  const leftOut: LeftOut[] = [];
  const candidates: (Omit<CheckedShop, "siteState" | "hours" | "hoursSource"> & {
    order: number;
  })[] = [];
  found.forEach((shop, order) => {
    const name = clean(shop.name, 120);
    const phone = shopPhone(shop.phone);
    if ("fault" in phone) {
      leftOut.push(phone.fault);
      return;
    }
    if (!name || NOT_A_REPAIR_SHOP.test(name)) {
      leftOut.push("wrong_kind");
      return;
    }
    const zipDigits = /^\s*(\d{5})(?:-\d{4})?\s*$/.exec(shop.zip ?? "")?.[1] ?? null;
    const zip = zipDigits && zipPlace(zipDigits) ? zipDigits : null;
    const website = ownSite(shop.website) ?? ownSite(shop.source_urls[0] ?? null);
    const sourceUrl = firstSource(shop.source_urls);
    if (!website && !sourceUrl) {
      // A shop shown from web results carries a clickable source (OpenAI's web search guide).
      leftOut.push("no_link");
      return;
    }
    const miles = zip ? zipMiles(context.zip, zip) : null;
    if (miles !== null && miles > context.radiusMiles) {
      leftOut.push("too_far");
      return;
    }
    candidates.push({
      order,
      name,
      street: clean(shop.street_address, 160),
      city: clean(shop.city, 80),
      zip,
      phone: phone.e164,
      website,
      sourceUrl,
      kind: kindOf(shop, name),
      timeZone: (zip ? zipPlace(zip)?.timeZone : undefined) ?? context.ownerTimeZone,
      miles,
    });
  });
  const { kept: merged, merged: duplicates } = mergeShops(candidates);
  for (let n = 0; n < duplicates; n += 1) {
    leftOut.push("duplicate");
  }
  // Nearest first, as the search was asked; a shop whose distance is not known after those that
  // are, each group in the answer's own order.
  const ordered = [...merged].sort(
    (a, b) =>
      (a.miles ?? Number.POSITIVE_INFINITY) - (b.miles ?? Number.POSITIVE_INFINITY) ||
      a.order - b.order,
  );
  for (const _ of ordered.slice(context.resultsMax)) {
    leftOut.push("over_count");
  }
  const chosen = ordered.slice(0, context.resultsMax);
  const read = await Promise.all(
    chosen.map(async (shop) => {
      if (!shop.website) {
        return { state: "no_site" as const };
      }
      if (!context.siteReader) {
        return { state: "not_checked" as const };
      }
      return context.siteReader.read({ website: shop.website, phone: shop.phone });
    }),
  );
  const kept: CheckedShop[] = [];
  chosen.forEach((shop, index) => {
    const site = read[index];
    if (site && "closed" in site && site.closed === true) {
      leftOut.push("closed");
      return;
    }
    const pageHours = site && "hours" in site ? site.hours : undefined;
    const { order: _order, ...rest } = shop;
    kept.push({
      ...rest,
      siteState: site?.state ?? "not_checked",
      hours: pageHours ?? context.defaultHours,
      hoursSource: pageHours ? "page" : "default",
    });
  });
  return { kept, leftOut };
}
