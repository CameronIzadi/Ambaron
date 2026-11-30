// A search is fields, not text (docs/searches.md, rule 1). This file holds what the fields
// are, how a model's reading of the buyer's words is held to them, and how the provider's
// query is built from a stored search and from nothing else.

import { cleanLabel } from "../core/clean.js";
import type { searches } from "../db/schema.js";
import type { ListingQuery } from "../listings/types.js";

export type SearchRow = typeof searches.$inferSelect;

export type Inventory = "new" | "used" | "certified";

/** What a search is: the fields a model gives and code stores, cleaned. */
export interface SearchFields {
  makes: string[];
  models: string[];
  trims: string[];
  yearMin: number | null;
  yearMax: number | null;
  inventory: Inventory[];
  bodyTypes: string[];
  drivetrains: string[];
  fuelTypes: string[];
  transmissions: string[];
  priceMax: number | null;
  milesMax: number | null;
  colors: string[];
  excludeColors: string[];
  features: string[];
  excludePreviousUse: string[];
  postalCode: string;
  radiusMiles: number;
  wishes: string;
}

/** The names of the fields a change may clear, as the tools' arguments call them. */
export const CLEARABLE = [
  "makes",
  "models",
  "trims",
  "year_min",
  "year_max",
  "inventory",
  "body_types",
  "drivetrains",
  "fuel_types",
  "transmissions",
  "price_max",
  "miles_max",
  "colors",
  "exclude_colors",
  "features",
  "exclude_previous_use",
  "wishes",
] as const;
export type Clearable = (typeof CLEARABLE)[number];

export const RADIUS_DEFAULT = 50;
export const RADIUS_MAX = 500;
export const WISHES_MAX = 300;
/** The most values one list of a search holds. */
export const LIST_MAX = 10;
const TERM_MAX = 40;
const WHOLE_MAX = 2_000_000;
/** The first model year a listing may have (docs/listings.md, "Fields taken"). */
export const FIRST_YEAR = 1981;
/** With only a newest year given, the years asked for reach back this far. */
const YEARS_BACK = 20;
const POSTAL_CODE = /^\d{5}$/;

/**
 * One value of a list a search holds. It goes into the provider's request, where a comma
 * separates values, so a comma is never kept. Otherwise it is held to the rule for any name.
 */
function cleanTerm(value: string): string {
  return cleanLabel(value.replaceAll(",", " "), TERM_MAX);
}

/**
 * A feature or a previous use, as the provider names them: lower-case words joined by
 * underscores ("apple_carplay", "rental").
 */
function cleanToken(value: string): string {
  const token = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return /^[a-z0-9_]{1,40}$/.test(token) ? token : "";
}

/** A list cleaned, with blanks and repeats (in any letter case) left out, at most LIST_MAX. */
function cleanList(values: readonly string[] | undefined, clean = cleanTerm): string[] {
  const kept: string[] = [];
  for (const value of values ?? []) {
    const cleaned = clean(value);
    if (cleaned && !kept.some((other) => other.toLowerCase() === cleaned.toLowerCase())) {
      kept.push(cleaned);
    }
  }
  return kept.slice(0, LIST_MAX);
}

/** What a tool hands in: the arguments, before code has held them to anything. */
export interface FieldArgs {
  makes?: string[] | undefined;
  models?: string[] | undefined;
  trims?: string[] | undefined;
  year_min?: number | undefined;
  year_max?: number | undefined;
  inventory?: Inventory[] | undefined;
  body_types?: string[] | undefined;
  drivetrains?: string[] | undefined;
  fuel_types?: string[] | undefined;
  transmissions?: string[] | undefined;
  price_max?: number | undefined;
  miles_max?: number | undefined;
  colors?: string[] | undefined;
  exclude_colors?: string[] | undefined;
  features?: string[] | undefined;
  exclude_previous_use?: string[] | undefined;
  postal_code?: string | undefined;
  radius_miles?: number | undefined;
  wishes?: string | undefined;
}

/** Why a set of fields cannot be a search, in fixed words for the model. */
export type FieldsRefusal = { refused: string };

export const NO_POSTAL_CODE =
  "a search needs the buyer's five-digit ZIP code. Ask the buyer for it, then call this again. Nothing was saved.";
export const NOTHING_NAMED =
  "a search needs at least one make, model or body type. Ask the buyer which cars they mean, then call this again. Nothing was saved.";
const BAD_YEARS =
  "the years do not make sense: give model years from 1981 to next year, with the oldest no newer than the newest. Nothing was saved.";
const BAD_FIGURE =
  "a price, a mileage or a radius is out of range: a price or a mileage is a whole number up to 2,000,000, and a radius is 1 to 500 miles. Nothing was saved.";

/** The inventory classes in a fixed order, each once. */
function cleanInventory(values: readonly Inventory[] | undefined): Inventory[] {
  return (["new", "used", "certified"] as const).filter((kind) => values?.includes(kind));
}

function whole(value: number | undefined, max: number): number | null | "bad" {
  if (value === undefined) {
    return null;
  }
  return Number.isInteger(value) && value >= 1 && value <= max ? value : "bad";
}

/**
 * Holds a model's fields to what a search may be (docs/searches.md, "The search"), or says in
 * fixed words why they cannot be one. `now` decides which model year is "next year".
 */
export function checkFields(args: FieldArgs, now: Date): SearchFields | FieldsRefusal {
  const postalCode = (args.postal_code ?? "").trim();
  if (!POSTAL_CODE.test(postalCode)) {
    return { refused: NO_POSTAL_CODE };
  }
  const fields: SearchFields = {
    makes: cleanList(args.makes),
    models: cleanList(args.models),
    trims: cleanList(args.trims),
    yearMin: null,
    yearMax: null,
    inventory: cleanInventory(args.inventory),
    bodyTypes: cleanList(args.body_types),
    drivetrains: cleanList(args.drivetrains),
    fuelTypes: cleanList(args.fuel_types),
    transmissions: cleanList(args.transmissions),
    priceMax: null,
    milesMax: null,
    colors: cleanList(args.colors),
    excludeColors: cleanList(args.exclude_colors),
    features: cleanList(args.features, cleanToken),
    excludePreviousUse: cleanList(args.exclude_previous_use, cleanToken),
    postalCode,
    radiusMiles: RADIUS_DEFAULT,
    wishes: cleanLabel(args.wishes ?? "", WISHES_MAX),
  };
  if (fields.makes.length === 0 && fields.models.length === 0 && fields.bodyTypes.length === 0) {
    return { refused: NOTHING_NAMED };
  }
  const nextYear = now.getUTCFullYear() + 1;
  const yearMin = whole(args.year_min, nextYear);
  const yearMax = whole(args.year_max, nextYear);
  if (
    yearMin === "bad" ||
    yearMax === "bad" ||
    (yearMin !== null && yearMin < FIRST_YEAR) ||
    (yearMax !== null && yearMax < FIRST_YEAR) ||
    (yearMin !== null && yearMax !== null && yearMin > yearMax)
  ) {
    return { refused: BAD_YEARS };
  }
  const priceMax = whole(args.price_max, WHOLE_MAX);
  const milesMax = whole(args.miles_max, WHOLE_MAX);
  const radius = whole(args.radius_miles, RADIUS_MAX);
  if (priceMax === "bad" || milesMax === "bad" || radius === "bad") {
    return { refused: BAD_FIGURE };
  }
  return {
    ...fields,
    yearMin,
    yearMax,
    priceMax,
    milesMax,
    radiusMiles: radius ?? RADIUS_DEFAULT,
  };
}

/** A stored search's fields, as a change starts from them. */
export function fieldsOf(row: SearchRow): SearchFields {
  return {
    makes: row.makes,
    models: row.models,
    trims: row.trims,
    yearMin: row.yearMin,
    yearMax: row.yearMax,
    inventory: cleanInventory(row.inventory as Inventory[]),
    bodyTypes: row.bodyTypes,
    drivetrains: row.drivetrains,
    fuelTypes: row.fuelTypes,
    transmissions: row.transmissions,
    priceMax: row.priceMax,
    milesMax: row.milesMax,
    colors: row.colors,
    excludeColors: row.excludeColors,
    features: row.features,
    excludePreviousUse: row.excludePreviousUse,
    postalCode: row.postalCode,
    radiusMiles: row.radiusMiles,
    wishes: row.wishes,
  };
}

/** The same fields in the shape a tool's arguments have, so a change can be laid over them. */
export function argsOf(fields: SearchFields): FieldArgs {
  const orAbsent = <T>(value: T | null) => (value === null ? undefined : value);
  return {
    makes: fields.makes,
    models: fields.models,
    trims: fields.trims,
    year_min: orAbsent(fields.yearMin),
    year_max: orAbsent(fields.yearMax),
    inventory: fields.inventory,
    body_types: fields.bodyTypes,
    drivetrains: fields.drivetrains,
    fuel_types: fields.fuelTypes,
    transmissions: fields.transmissions,
    price_max: orAbsent(fields.priceMax),
    miles_max: orAbsent(fields.milesMax),
    colors: fields.colors,
    exclude_colors: fields.excludeColors,
    features: fields.features,
    exclude_previous_use: fields.excludePreviousUse,
    postal_code: fields.postalCode,
    radius_miles: fields.radiusMiles,
    wishes: fields.wishes,
  };
}

/** The model years a provider is asked for: it has no range, so each year is listed. */
export function yearsOf(fields: Pick<SearchFields, "yearMin" | "yearMax">, now: Date): number[] {
  if (fields.yearMin === null && fields.yearMax === null) {
    return [];
  }
  const newest = fields.yearMax ?? now.getUTCFullYear() + 1;
  const oldest = fields.yearMin ?? Math.max(FIRST_YEAR, newest - YEARS_BACK);
  const years: number[] = [];
  for (let year = oldest; year <= newest; year += 1) {
    years.push(year);
  }
  return years;
}

/**
 * The inventory classes the provider is asked for. A buyer who says "used" means any car that
 * is not new, and a certified pre-owned car is one (decided 2026-11-29, after a live search for
 * used cars left out every certified one). So "used" also asks for certified, while the stored
 * field and its read-back keep the buyer's own word. "certified" alone stays certified only.
 */
export function inventoryAsked(inventory: readonly Inventory[]): Inventory[] {
  const asked = inventory.includes("used") ? [...inventory, "certified" as const] : inventory;
  return cleanInventory(asked);
}

/**
 * The provider's query for a search. Built from the stored fields and nothing else: the
 * buyer's wishes are not in it (rule 1), and only the check and the tools choose the rest.
 */
export function queryOf(
  fields: SearchFields,
  now: Date,
  options: { listedAfter?: Date | null; limit: number; sort?: ListingQuery["sort"] },
): ListingQuery {
  return {
    makes: fields.makes,
    models: fields.models,
    trims: fields.trims,
    years: yearsOf(fields, now),
    inventory: inventoryAsked(fields.inventory),
    bodyTypes: fields.bodyTypes,
    drivetrains: fields.drivetrains,
    fuelTypes: fields.fuelTypes,
    transmissions: fields.transmissions,
    priceMax: fields.priceMax,
    milesMax: fields.milesMax,
    colors: fields.colors,
    excludeColors: fields.excludeColors,
    features: fields.features,
    excludePreviousUse: fields.excludePreviousUse,
    postalCode: fields.postalCode,
    radiusMiles: fields.radiusMiles,
    listedAfter: options.listedAfter ?? null,
    vins: [],
    sort: options.sort ?? "newest",
    limit: options.limit,
  };
}

/** The columns of a new search row. */
export function columnsOf(fields: SearchFields) {
  return {
    makes: fields.makes,
    models: fields.models,
    trims: fields.trims,
    yearMin: fields.yearMin,
    yearMax: fields.yearMax,
    inventory: fields.inventory,
    bodyTypes: fields.bodyTypes,
    drivetrains: fields.drivetrains,
    fuelTypes: fields.fuelTypes,
    transmissions: fields.transmissions,
    priceMax: fields.priceMax,
    milesMax: fields.milesMax,
    colors: fields.colors,
    excludeColors: fields.excludeColors,
    features: fields.features,
    excludePreviousUse: fields.excludePreviousUse,
    postalCode: fields.postalCode,
    radiusMiles: fields.radiusMiles,
    wishes: fields.wishes,
  };
}
