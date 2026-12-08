// One shop named twice in a search's answer is shown once (docs/shops.md, "Duplicates").
//
// How place data is matched elsewhere, read on 2026-12-08 (the research file of step 4, "Merging
// places"): Overture's places matching compares name, address, the website's domain and path, phone,
// category and location; Yelp's Business Match takes name, location and phone. So two shops are one
// when they have the same number in E.164; or the same name and street once both are reduced to
// letters and digits; or the same website host when their street or their ZIP code also agree. A
// host alone is not enough: a chain's shops share one site (Overture compares the path as well, and
// a chain's locations are told apart by it), and no public-suffix list is installed to tell a
// shop's own domain from a shared one.

/** The parts of a shop that two entries are compared on. */
export interface Comparable {
  name: string;
  street: string | null;
  zip: string | null;
  phone: string;
  website: string | null;
}

/** Letters and digits, lower case, with the common street words written one way. */
export function squeezeName(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b(street)\b/g, "st")
    .replace(/\b(avenue)\b/g, "ave")
    .replace(/\b(road)\b/g, "rd")
    .replace(/\b(boulevard)\b/g, "blvd")
    .replace(/\b(drive)\b/g, "dr")
    .replace(/\b(highway)\b/g, "hwy")
    .replace(/\b(north)\b/g, "n")
    .replace(/\b(south)\b/g, "s")
    .replace(/\b(east)\b/g, "e")
    .replace(/\b(west)\b/g, "w")
    .replace(/\b(inc|llc|co|corp|the)\b/g, "")
    .replace(/[^a-z0-9]/g, "");
}

/** A site's host without "www.", lower case, or null. */
function hostOf(website: string | null): string | null {
  if (!website || !URL.canParse(website)) {
    return null;
  }
  return new URL(website).hostname.toLowerCase().replace(/^www\./, "");
}

/** Whether two entries name one shop. */
export function sameShop(a: Comparable, b: Comparable): boolean {
  if (a.phone === b.phone) {
    return true;
  }
  const street = (shop: Comparable) => (shop.street ? squeezeName(shop.street) : "");
  if (
    squeezeName(a.name) !== "" &&
    squeezeName(a.name) === squeezeName(b.name) &&
    street(a) !== "" &&
    street(a) === street(b)
  ) {
    return true;
  }
  const host = hostOf(a.website);
  return (
    host !== null &&
    host === hostOf(b.website) &&
    ((street(a) !== "" && street(a) === street(b)) || (a.zip !== null && a.zip === b.zip))
  );
}

/**
 * The entries with each shop once, in the order the answer gave them: the first entry of a shop is
 * kept, and a field it lacks is filled from a later entry of the same shop. Says how many were
 * merged away.
 */
export function mergeShops<T extends Comparable>(
  entries: readonly T[],
): { kept: T[]; merged: number } {
  const kept: T[] = [];
  let merged = 0;
  for (const entry of entries) {
    const same = kept.find((shop) => sameShop(shop, entry));
    if (!same) {
      kept.push({ ...entry });
      continue;
    }
    merged += 1;
    for (const key of Object.keys(entry) as (keyof T)[]) {
      if (same[key] === null && entry[key] !== null) {
        same[key] = entry[key];
      }
    }
  }
  return { kept, merged };
}
