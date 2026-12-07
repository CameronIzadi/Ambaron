// The words of the side-by-side comparison of two or three of a buyer's cars (docs/listings.md,
// "The side-by-side comparison"). A plain function of facts the caller has already worked out
// from each stored row, by the functions that write the row's card: so every line about a car is
// the line its card would carry, and no figure here is typed by a model.
//
// Nothing here reaches the database, a model or the outbox. Who gets a comparison is decided
// elsewhere (entitlementsFor(...).comparisons: Plus only), by the tool in compare-tool.ts.

import {
  carName,
  distanceWords,
  dollars,
  listedPrice,
  milesText,
  priceAndMilesLine,
} from "./wording.js";

/** The most cars one comparison holds, and the fewest. */
export const COMPARE_MOST = 3;
export const COMPARE_FEWEST = 2;

/**
 * One car as the comparison is given it: each line already worked out by the card's own
 * functions, and the plain values the differences are worked out from.
 */
export interface ComparedCar {
  year: number;
  make: string;
  model: string;
  trim: string | null;
  /**
   * The number the buyer was last shown the car with, while that number still carries on
   * (numberStillCarries in src/listings/store.ts); undefined otherwise, as a card would have it.
   */
  number: number | undefined;
  price: number | null;
  miles: number | null;
  /** The card's estimate lines (storedCarCardLines in src/estimate/listing.ts): none, one or two. */
  estimateLines: readonly string[];
  /**
   * The totals of the car's full out-the-door estimate, or null when it has none (a tax-only
   * estimate, or none at all). Only full ones are held against each other. `withShipping` is true
   * when the estimate holds a shipping line (long distance: docs/estimate.md, "Shipping across
   * distance"), so its totals are the all-in figure its block shows; left out, it holds none.
   * `shippingUnknown` is true when shipping is counted for this comparison and the car's
   * distance is not known, so whether it needs shipping cannot be said and its total is not
   * clear-cut against another's.
   */
  fullEstimate: {
    low: number;
    high: number;
    withShipping?: boolean;
    shippingUnknown?: boolean;
  } | null;
  /** The card's line against similar cars (comparisonLine), or null when the card has none. */
  similarLine: string | null;
  dealerName: string | null;
  distanceMiles: number | null;
  /** The card's line of red flags (flagsLine), or null: the caller gives one only to a buyer who pays. */
  flagsLine: string | null;
}

/** The first line of every comparison. */
export const COMPARISON_OPENING = "Side by side:";

/** The last line: what the figures are, and what they are not. */
export const COMPARISON_CLOSING =
  "These figures are from the listings and my estimates, not a recommendation or the dealers' quotes.";

/**
 * How far apart two full estimates must be before one is called the lowest: the high end of the
 * one below the low end of every other by at least this many dollars. The card rounds each end to
 * the nearest $100, so a gap of $100 keeps the two lines the buyer reads apart too; ranges that
 * overlap, or touch once rounded, say nothing.
 */
export const OUT_THE_DOOR_GAP = 100;

/** A car's block: what its card says of it, without the photo, the page or when it was listed. */
function block(car: ComparedCar): string[] {
  const name = carName(car);
  const lines = [car.number === undefined ? name : `${car.number}. ${name}`];
  const priceAndMiles = priceAndMilesLine(car);
  if (priceAndMiles) {
    lines.push(priceAndMiles);
  }
  lines.push(...car.estimateLines);
  if (car.similarLine) {
    lines.push(car.similarLine);
  }
  const dealer = car.dealerName ?? "";
  const distance = car.distanceMiles === null ? "" : distanceWords(car.distanceMiles);
  if (dealer !== "" && distance !== "") {
    lines.push(`${dealer}, ${distance}`);
  } else if (dealer !== "") {
    lines.push(dealer);
  } else if (distance !== "") {
    lines.push(distance.charAt(0).toUpperCase() + distance.slice(1));
  }
  if (car.flagsLine) {
    lines.push(car.flagsLine);
  }
  return lines;
}

const sameWords = (a: string | null, b: string | null) =>
  (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

/**
 * How each car is named in a difference line, or undefined when it cannot be told apart from
 * another: "the 2022 Honda CR-V EX" when no other car compared has its name, read without regard
 * to letter case (a buyer does not tell "EX" from "Ex"); "car 2" when one does and this car's
 * number is on its block and on no other block; "the 2022 Honda CR-V EX at North Shore Honda"
 * otherwise, when its dealer is not the other's. A line whose car cannot be named is left out
 * rather than name the wrong one.
 */
export function differenceNames(cars: readonly ComparedCar[]): (string | undefined)[] {
  return cars.map((car, at) => {
    const name = carName(car);
    const twins = cars.filter((other, i) => i !== at && sameWords(carName(other), name));
    if (twins.length === 0) {
      return `the ${name}`;
    }
    const ownNumber =
      car.number !== undefined && cars.every((other, i) => i === at || other.number !== car.number);
    if (ownNumber) {
      return `car ${car.number}`;
    }
    const dealer = (car.dealerName ?? "").trim();
    if (dealer !== "" && twins.every((other) => !sameWords(other.dealerName, car.dealerName))) {
      return `the ${name} at ${dealer}`;
    }
    return undefined;
  });
}

/**
 * The one car whose value is below every other's, with the gap to the next, or undefined when
 * a car has no value or the lowest is shared.
 */
function lowestOf(values: readonly (number | null)[]): { at: number; by: number } | undefined {
  if (values.some((value) => value === null)) {
    return undefined;
  }
  const known = values as readonly number[];
  const sorted = [...known].sort((a, b) => a - b);
  const [lowest, next] = sorted;
  if (lowest === undefined || next === undefined || lowest === next) {
    return undefined;
  }
  return { at: known.indexOf(lowest), by: next - lowest };
}

/** The lines that say how the cars differ, in a fixed order, each only when it is clear-cut. */
export function differenceLines(cars: readonly ComparedCar[]): string[] {
  const names = differenceNames(cars);
  const lines: string[] = [];
  const say = (at: number, words: (name: string) => string) => {
    const name = names[at];
    if (name !== undefined) {
      lines.push(words(name));
    }
  };
  // A price of 0 is no price, as the card reads it (listedPrice).
  const price = lowestOf(cars.map((car) => listedPrice(car.price)));
  if (price) {
    say(price.at, (name) => `Lowest price: ${name}, by ${dollars(price.by)}.`);
  }
  const miles = lowestOf(cars.map((car) => car.miles));
  if (miles) {
    say(miles.at, (name) => `Fewest miles: ${name}, by ${milesText(miles.by)}.`);
  }
  // The newest is the opposite of the lowest: the lowest of the years taken negative.
  const newest = lowestOf(cars.map((car) => -car.year));
  if (newest) {
    say(newest.at, (name) => `Newest: ${name}.`);
  }
  const estimates = cars.map((car) => car.fullEstimate);
  // A car whose shipping cannot be known could cost hundreds more to get than its total says,
  // so no car is called lowest while one is among them (the review of 2026-11-30).
  if (
    estimates.every((estimate) => estimate !== null) &&
    !estimates.some((estimate) => estimate?.shippingUnknown === true)
  ) {
    const full = estimates as readonly NonNullable<ComparedCar["fullEstimate"]>[];
    const at = full.findIndex((one, i) =>
      full.every((other, j) => j === i || one.high + OUT_THE_DOOR_GAP <= other.low),
    );
    if (at >= 0) {
      // The totals held against each other are the ones the blocks show: all in for a car with
      // shipping, out the door for a car without, which is what getting each car costs. When any
      // of them counts shipping, the line says all in, so it never calls a total with shipping
      // an out-the-door one.
      const allIn = full.some((one) => one.withShipping === true);
      say(at, (name) => (allIn ? `Lowest all in: ${name}.` : `Lowest out the door: ${name}.`));
    }
  }
  return lines;
}

/**
 * The whole comparison: the opening, one block for each car in the order given, the lines that
 * say how they differ when any do, and the closing, each part after a blank line.
 */
export function comparisonText(cars: readonly ComparedCar[]): string {
  if (cars.length < COMPARE_FEWEST || cars.length > COMPARE_MOST) {
    throw new RangeError("a comparison holds two or three cars");
  }
  const parts = [COMPARISON_OPENING, ...cars.map((car) => block(car).join("\n"))];
  const differences = differenceLines(cars);
  if (differences.length > 0) {
    parts.push(differences.join("\n"));
  }
  parts.push(COMPARISON_CLOSING);
  return parts.join("\n\n");
}
