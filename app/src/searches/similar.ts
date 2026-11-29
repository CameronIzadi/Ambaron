// How a car is grouped for the figure against similar cars (docs/listings.md, rule 7), and the
// statistics query asked for one group. The scheduled check and the tool that saves a search
// both ask for it, so the two must group cars and ask the provider the same way: a car's figure
// then means the same whichever of them stored it.

import type { CleanListing, ListingQuery } from "../listings/types.js";
import type { SearchFields } from "./fields.js";

/** The inventory classes a car is compared within (docs/listings.md, rule 7). */
export function classOf(inventoryType: string | null): ListingQuery["inventory"] {
  const kind = inventoryType?.toLowerCase();
  if (kind === "new") {
    return ["new"];
  }
  if (kind === "used" || kind === "certified") {
    return ["used", "certified"];
  }
  return [];
}

/** The group a car is compared within: its make, model, year and inventory class. */
export function groupOf(
  car: Pick<CleanListing, "make" | "model" | "year" | "inventoryType">,
): string {
  return JSON.stringify([
    car.make.toLowerCase(),
    car.model.toLowerCase(),
    car.year,
    classOf(car.inventoryType),
  ]);
}

/** The statistics query for one group: similar cars inside the search's radius, nothing else. */
export function statsQuery(
  car: Pick<CleanListing, "make" | "model" | "year" | "inventoryType">,
  fields: SearchFields,
): ListingQuery {
  return {
    makes: [car.make],
    models: [car.model],
    trims: [],
    years: [car.year],
    inventory: classOf(car.inventoryType),
    bodyTypes: [],
    drivetrains: [],
    fuelTypes: [],
    transmissions: [],
    priceMax: null,
    milesMax: null,
    colors: [],
    excludeColors: [],
    features: [],
    excludePreviousUse: [],
    postalCode: fields.postalCode,
    radiusMiles: fields.radiusMiles,
    listedAfter: null,
    vins: [],
    sort: "newest",
    limit: 1,
  };
}
