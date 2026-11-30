// Every word of a car's card is written here, by code, from one stored row (docs/listings.md,
// "The card"). None of it is model output, and every figure on it is worked out from stored
// values (rule 6), so what the buyer reads and what is stored cannot differ.
//
// A card is laid out for an iMessage bubble: its photo goes before it as a part of its own,
// and each line is at most 30 characters where the car's own names allow.

/** What a card needs to know about one stored car. */
export interface CardFacts {
  year: number;
  make: string;
  model: string;
  trim: string | null;
  price: number | null;
  priceWithFees: number | null;
  miles: number | null;
  similarMedian: number | null;
  similarCount: number | null;
  baseExteriorColor: string | null;
  dealerName: string | null;
  distanceMiles: number | null;
  listedAt: Date | null;
  photoUrl: string | null;
  /** How many photos the dealer has for the car (rule 10's count). Read with photosMinForReal. */
  photoCount?: number | undefined;
  pageUrl: string | null;
}

export interface CardOptions {
  /** The buyer's clock, for "listed today". */
  now: Date;
  timezone: string;
  /** Whether the page address goes on a line of its own. */
  withAddress: boolean;
  /** The car's number in a list, when the card is one of a list. */
  number?: number | undefined;
  /**
   * The price the buyer was last shown, on the card of a price drop (docs/alerts.md). The
   * line under the price says how far it came down, and is left out unless the price now is
   * lower.
   */
  dropFrom?: number | null | undefined;
  /**
   * PHOTOS_MIN_FOR_REAL. Given with the row's `photoCount`, a car with no photo to send whose
   * dealer has at least this many photos (in a type the texting provider cannot take, say) gets
   * no NO_PHOTOS_LINE, which would be untrue of it. Left out, the line follows every car with no
   * photo, as it always did.
   */
  photosMinForReal?: number | undefined;
  /**
   * The out-the-door estimate's lines for this car (cardEstimateLines in
   * src/estimate/wording.ts), worked out by the caller from the stored row when the card is
   * written. They go straight after the price lines. This file does not work them out, so that
   * the card's words stay a plain function of what it is handed. Left out, the card has none.
   */
  estimateLines?: readonly string[] | undefined;
  /**
   * The line of red flags for this car (flagsLine in src/listings/flags.ts), worked out by the
   * caller for a buyer whose plan has them. It goes last among the car's facts, after where and
   * when, and before the page address and the line about photos. Left out, the card has none.
   */
  flagsLine?: string | null | undefined;
}

/** The comparison is shown only over at least this many similar cars (rule 7). */
export const SIMILAR_MIN = 10;
/** Inside this many dollars of the median, a price is in line with similar cars. */
const IN_LINE_DOLLARS = 200;
const DOT = " \u00b7 ";
const FALLBACK_TIMEZONE = "America/New_York";

/**
 * The last line of a card whose car has no photo that is likely to be of it (rule 10), when the
 * dealer has fewer than PHOTOS_MIN_FOR_REAL photos. A car with a real set and none that can be
 * sent ends without it, and with no other line in its place.
 */
export const NO_PHOTOS_LINE = "No photos from the dealer yet";

/**
 * The car's price as a card reads it, or null when it has none. A price of 0 is no price, as the
 * estimate and the flags read it: "$0" on a card, and a comparison of $0 with similar cars, would
 * be false. Every price line of a card and of a comparison of cars reads the price through this.
 */
export function listedPrice(price: number | null): number | null {
  return price !== null && price > 0 ? price : null;
}

/** Whole dollars the way the buyer reads them: "$25,480". */
export function dollars(amount: number): string {
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

function count(amount: number, one: string, many: string): string {
  return `${amount.toLocaleString("en-US")} ${amount === 1 ? one : many}`;
}

/** "2022 Honda CR-V EX". */
export function carName(row: Pick<CardFacts, "year" | "make" | "model" | "trim">): string {
  return [String(row.year), row.make, row.model, row.trim].filter(Boolean).join(" ");
}

/** The calendar day an instant falls on, on a clock in this timezone, as a day number. */
function localDay(at: Date, timezone: string): number {
  const read = (zone: string) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).formatToParts(at);
    const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
    return Date.UTC(part("year"), part("month") - 1, part("day")) / 86_400_000;
  };
  try {
    return read(timezone);
  } catch {
    // A timezone that cannot be read. The default is used instead.
    return read(FALLBACK_TIMEZONE);
  }
}

/** "listed today", "listed yesterday", "listed 3 days ago", on the buyer's clock. */
export function listedWords(listedAt: Date, now: Date, timezone: string): string {
  const days = Math.max(0, localDay(now, timezone) - localDay(listedAt, timezone));
  if (days === 0) {
    return "listed today";
  }
  if (days === 1) {
    return "listed yesterday";
  }
  return `listed ${days} days ago`;
}

/**
 * The figure against similar cars, or null when there is none to show: fewer than ten
 * similar cars, or a figure missing. A comparison with cars for sale, never a valuation.
 */
export function comparisonLine(
  row: Pick<CardFacts, "price" | "similarMedian" | "similarCount">,
): string | null {
  const said = comparisonOf(row);
  const price = listedPrice(row.price);
  const median = listedPrice(row.similarMedian);
  if (said === null || price === null || median === null) {
    return null;
  }
  if (said === "in_line") {
    return "In line with similar cars";
  }
  const rounded = Math.round(Math.abs(price - median) / 100) * 100;
  return `About ${dollars(rounded)} ${said} similar cars`;
}

/**
 * What the card's comparison line says of the price, or null when it shows none: the one
 * decision both the line and the red flag of a price far under similar cars rest on, so a card
 * cannot say "In line with similar cars" and flag the price as far under at once.
 */
export function comparisonOf(
  row: Pick<CardFacts, "price" | "similarMedian" | "similarCount">,
): "under" | "over" | "in_line" | null {
  const price = listedPrice(row.price);
  // A median of 0 is no median, as a price of 0 is no price: no similar car is listed for $0,
  // and the line would say the car is its whole price over them.
  const median = listedPrice(row.similarMedian);
  if (
    price === null ||
    median === null ||
    row.similarCount === null ||
    row.similarCount < SIMILAR_MIN
  ) {
    return null;
  }
  const difference = price - median;
  if (Math.abs(difference) < IN_LINE_DOLLARS) {
    return "in_line";
  }
  return difference < 0 ? "under" : "over";
}

/** "12 miles away", "under a mile away". The comparison of cars says it as a card does. */
export function distanceWords(miles: number): string {
  const whole = Math.round(miles);
  return whole < 1 ? "under a mile away" : `${milesText(whole)} away`;
}

/** "31,204 miles", "1 mile". */
export function milesText(miles: number): string {
  return count(miles, "mile", "miles");
}

/**
 * A card's line of price and miles, "$25,480 \u00b7 31,204 miles", or null when the car has
 * neither. The comparison of cars uses it too, so the two lines cannot differ.
 */
export function priceAndMilesLine(row: Pick<CardFacts, "price" | "miles">): string | null {
  const price = listedPrice(row.price);
  const parts = [
    price === null ? null : dollars(price),
    row.miles === null ? null : milesText(row.miles),
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(DOT) : null;
}

/**
 * "Down $600 from $25,480", or null when there is no drop to tell: no price, no earlier price,
 * or a price that is not lower than it was.
 */
export function dropLine(
  price: number | null,
  shownPrice: number | null | undefined,
): string | null {
  const now = listedPrice(price);
  if (now === null || shownPrice === null || shownPrice === undefined || !(now < shownPrice)) {
    return null;
  }
  return `Down ${dollars(shownPrice - now)} from ${dollars(shownPrice)}`;
}

/** One car's card, as the words that follow its photo. Lines with nothing to say are left out. */
export function cardText(row: CardFacts, options: CardOptions): string {
  const lines: string[] = [];
  const name = carName(row);
  lines.push(options.number === undefined ? name : `${options.number}. ${name}`);

  const priceAndMiles = priceAndMilesLine(row);
  if (priceAndMiles) {
    lines.push(priceAndMiles);
  }
  const drop = dropLine(row.price, options.dropFrom);
  if (drop) {
    lines.push(drop);
  }
  const price = listedPrice(row.price);
  if (price !== null && row.priceWithFees !== null && row.priceWithFees > price) {
    lines.push(`${dollars(row.priceWithFees)} with dealer fees`);
  }
  // With the price lines, since it is what the price comes to, and before the comparison, which
  // is about the price alone.
  lines.push(...(options.estimateLines ?? []));
  const comparison = comparisonLine(row);
  if (comparison) {
    lines.push(comparison);
  }
  const colourAndDealer = [row.baseExteriorColor, row.dealerName].filter(
    (part): part is string => typeof part === "string" && part !== "",
  );
  if (colourAndDealer.length > 0) {
    lines.push(colourAndDealer.join(DOT));
  }
  const whereAndWhen = [
    row.distanceMiles === null ? null : distanceWords(row.distanceMiles),
    row.listedAt === null ? null : listedWords(row.listedAt, options.now, options.timezone),
  ].filter((part): part is string => part !== null);
  if (whereAndWhen.length > 0) {
    const joined = whereAndWhen.join(DOT);
    lines.push(joined.charAt(0).toUpperCase() + joined.slice(1));
  }
  if (options.flagsLine) {
    lines.push(options.flagsLine);
  }
  if (options.withAddress && row.pageUrl !== null) {
    lines.push(row.pageUrl);
  }
  const hasRealSet =
    row.photoCount !== undefined &&
    options.photosMinForReal !== undefined &&
    row.photoCount >= options.photosMinForReal;
  if (row.photoUrl === null && !hasRealSet) {
    lines.push(NO_PHOTOS_LINE);
  }
  return lines.join("\n");
}

/**
 * The cards of a list, numbered from `firstNumber` when it is given: the numbers carry on
 * from the buyer's last list, which the caller works out (nextListNumber in store.ts).
 */
export function numberedCards(
  rows: readonly CardFacts[],
  options: Omit<CardOptions, "number"> & { firstNumber?: number | undefined },
): string[] {
  return rows.map((row, at) =>
    cardText(row, {
      ...options,
      number: options.firstNumber === undefined ? undefined : options.firstNumber + at,
    }),
  );
}

/** The one-line card of a car that is no longer listed (docs/alerts.md, "What is sent"). */
export function goneCardText(
  row: Pick<CardFacts, "year" | "make" | "model" | "trim" | "dealerName">,
): string {
  return row.dealerName
    ? `${carName(row)} at ${row.dealerName} is no longer listed.`
    : `${carName(row)} is no longer listed.`;
}
