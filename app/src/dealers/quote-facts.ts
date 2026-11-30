// What code holds a dealer's written quote against (docs/dealers.md, "The written quote"): the
// tax the estimator expects on the quote's own figures, Florida's typical dealer fee, the
// add-ons, and the stored listing's price and disclosed fee; and the saving measured between
// two of one thread's quotes. Pure functions of plain values: nothing here reads the database,
// and nothing is a model's.
//
// The estimate is in whole dollars and a quote in cents. The two meet in one place only:
// dollarsToCents and wholeDollars below, each with its test.

import { dealerFeeFromListing } from "../estimate/dealer-fee.js";
import { estimateOutTheDoor } from "../estimate/estimator.js";
import { floridaFeeTable } from "../estimate/florida.js";
import { dealerStateOf } from "../estimate/listing.js";
import type { DollarRange, UnavailableReason } from "../estimate/types.js";
import { isFeeDisclosure } from "../listings/types.js";
import type { QuoteCheck, QuoteLine, QuoteLineKind, QuoteProblem } from "./quotes.js";

/** The default widening of the expected tax, either way, for a dealer's own rounding: $5. */
export const QUOTE_TAX_TOLERANCE_CENTS_DEFAULT = 500;

/** What code found when it held a quote against the facts. Fixed codes, for fixed wording. */
export type QuoteFlag =
  /** The quote's tax lines are inside the expected range, widened by the tolerance. */
  | "tax_as_expected"
  | "tax_higher"
  | "tax_lower"
  /** The dealer's fee lines sum above the high end of Florida's typical range. */
  | "dealer_fee_above_typical"
  /** At least one line is an add-on. */
  | "has_add_ons"
  /** The price line is above, or below, the stored listing's price. */
  | "price_above_listing"
  | "price_below_listing"
  /** The listing disclosed a dealer fee (or none), and the quote's is higher. */
  | "dealer_fee_above_listing";

/** The order flags are stored and shown in. */
export const QUOTE_FLAGS: readonly QuoteFlag[] = [
  "tax_as_expected",
  "tax_higher",
  "tax_lower",
  "dealer_fee_above_typical",
  "has_add_ons",
  "price_above_listing",
  "price_below_listing",
  "dealer_fee_above_listing",
];

/**
 * Why the tax was not judged. The estimate's own reasons when it gave none, "tax_only" when it
 * gave only the buyer's state's base rate, and three of the quote's own: its lines are not real
 * or it is not itemised, no stored listing of the buyer's is matched to it (so neither the
 * buyer's ZIP code nor the dealer's state is known), or the listing's search has no ZIP code.
 */
export type TaxReason =
  | UnavailableReason
  | "tax_only"
  | "quote_not_itemised"
  | "no_listing"
  | "no_buyer_zip";

export const TAX_REASONS: readonly TaxReason[] = [
  "not_florida",
  "no_price",
  "unknown_zip",
  "no_single_rate",
  "tax_only",
  "quote_not_itemised",
  "no_listing",
  "no_buyer_zip",
];

/** Whole dollars as cents. The one way the estimate's figures become a quote's. */
export function dollarsToCents(dollars: number): number {
  if (!Number.isSafeInteger(dollars)) {
    throw new RangeError("only whole dollars become cents");
  }
  return dollars * 100;
}

/**
 * Cents as whole dollars, down or up: the one way a quote's figures become an amount the
 * estimator takes. The low end of a range goes down and the high end up, so the range only
 * widens: the estimator's tax on a base a dollar off is at most a few cents off, well inside the
 * tolerance.
 */
export function wholeDollars(cents: number, toward: "down" | "up"): number {
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError("only whole cents become dollars");
  }
  return toward === "down" ? Math.floor(cents / 100) : Math.ceil(cents / 100);
}

/** What is known of the car a quote is for, from the buyer's stored listing and its search. */
export interface QuoteListingFacts {
  /** The listing's price, whole dollars, or null. */
  price: number | null;
  priceWithFees: number | null;
  estimatedDealerFees: number | null;
  feeDisclosure: string | null;
  dealerState: string | null;
  /** The ZIP code of the listing's own search: the tax follows the buyer's home. */
  buyerZip: string | null;
}

export interface QuoteFactsInput {
  lines: readonly QuoteLine[];
  check: QuoteCheck;
  /** Null when no stored listing of the buyer's is matched to the quote. */
  listing: QuoteListingFacts | null;
  /** The instant whose figures apply: when the quote is recorded. */
  asOf: Date;
  toleranceCents: number;
}

/** What the tax was held against. Both ends in cents, before the tolerance widens them. */
export type TaxFact =
  | { judged: false; reason: TaxReason }
  | {
      judged: true;
      flag: "tax_as_expected" | "tax_higher" | "tax_lower";
      expectedLowCents: number;
      expectedHighCents: number;
      /** The quote's tax lines, summed. */
      quoteTaxCents: number;
      /** How far outside the expected range (not the widened one) the quote's tax is; 0 inside. */
      byCents: number;
    };

export interface QuoteFacts {
  /** Every flag that holds, in QUOTE_FLAGS order. */
  flags: readonly QuoteFlag[];
  tax: TaxFact;
  /** The dealer's fee lines, summed, and Florida's typical range when it was judged. */
  dealerFee: { cents: number; typical: DollarRange | null; listingDollars: number | null };
  /** The add-on lines, summed. */
  addOnsCents: number;
  /** The price line and the listing's price, in cents, when both are known. */
  price: { quoteCents: number; listingCents: number } | null;
}

/** The problems that make a quote's lines not real: nothing is judged from them. */
const UNREAL: readonly QuoteProblem[] = [
  "no_lines",
  "too_many_lines",
  "amount_not_real",
  "wrong_sign",
  "label_not_clean",
];

const sumOf = (lines: readonly QuoteLine[], kinds: readonly QuoteLineKind[]) =>
  lines.filter((line) => kinds.includes(line.kind)).reduce((sum, line) => sum + line.cents, 0);

/**
 * The taxable base the quote's own lines give, as a range in cents. Always in it: the price and
 * the dealer's fee (Florida taxes a dealer's own fee, and the estimator adds it to the base). Never
 * in it: the tax lines and the state's title and registration fees (not taxed, and the estimator
 * leaves them out). Each line of the other kinds (a discount, a trade-in, an add-on, "other") may
 * or may not be taxed, and the estimator takes none of them: whether a discount is the dealer's
 * (taken off the base) or a maker's rebate (not), whether a trade-in is credited, whether an
 * add-on is a taxed product. So the low end takes every one of them that lowers the base and
 * none that raises it, and the high end the reverse: the range holds every reading, and a tax
 * outside it is outside all of them.
 */
export function taxableBase(lines: readonly QuoteLine[]): { lowCents: number; highCents: number } {
  const certain = sumOf(lines, ["price", "dealer_fee"]);
  const uncertain = lines.filter((line) =>
    (["discount", "trade_in", "add_on", "other"] as QuoteLineKind[]).includes(line.kind),
  );
  const lowers = uncertain.filter((line) => line.cents < 0).reduce((sum, l) => sum + l.cents, 0);
  const raises = uncertain.filter((line) => line.cents > 0).reduce((sum, l) => sum + l.cents, 0);
  return { lowCents: certain + lowers, highCents: certain + raises };
}

/**
 * The tax and the county surtax the estimator gives on a base of whole dollars, for the buyer's
 * ZIP code and the dealer's state, as a range in dollars; or why there is none. The base is
 * given as the price with no dealer's fee, so the estimator taxes it whole.
 */
function estimatedTax(
  baseDollars: number,
  buyerZip: string,
  dealerState: string | null,
  asOf: Date,
): { low: number; high: number } | TaxReason {
  const estimate = estimateOutTheDoor(
    {
      priceDollars: baseDollars,
      buyerZip,
      dealerState: dealerStateOf(dealerState),
      dealerFee: { kind: "none" },
    },
    asOf,
  );
  if (!estimate.available) {
    return estimate.reason;
  }
  if (estimate.coverage !== "full") {
    return "tax_only";
  }
  const taxes = estimate.lines.filter(
    (line) => line.kind === "sales_tax" || line.kind === "county_surtax",
  );
  return {
    low: taxes.reduce((sum, line) => sum + line.low, 0),
    high: taxes.reduce((sum, line) => sum + line.high, 0),
  };
}

/** The tax a quote states, held against what the estimator expects on its own figures. */
export function taxFact(input: QuoteFactsInput): TaxFact {
  const { lines, check, listing } = input;
  if (!check.itemised || UNREAL.some((problem) => check.problems.includes(problem))) {
    return { judged: false, reason: "quote_not_itemised" };
  }
  if (listing === null) {
    return { judged: false, reason: "no_listing" };
  }
  if (listing.buyerZip === null) {
    return { judged: false, reason: "no_buyer_zip" };
  }
  const base = taxableBase(lines);
  const low = estimatedTax(
    Math.max(0, wholeDollars(base.lowCents, "down")),
    listing.buyerZip,
    listing.dealerState,
    input.asOf,
  );
  const high = estimatedTax(
    Math.max(0, wholeDollars(base.highCents, "up")),
    listing.buyerZip,
    listing.dealerState,
    input.asOf,
  );
  if (typeof low === "string") {
    return { judged: false, reason: low };
  }
  if (typeof high === "string") {
    return { judged: false, reason: high };
  }
  const expectedLowCents = dollarsToCents(low.low);
  const expectedHighCents = dollarsToCents(high.high);
  const quoteTaxCents = sumOf(lines, ["tax"]);
  const tolerance = input.toleranceCents;
  if (quoteTaxCents > expectedHighCents + tolerance) {
    return {
      judged: true,
      flag: "tax_higher",
      expectedLowCents,
      expectedHighCents,
      quoteTaxCents,
      byCents: quoteTaxCents - expectedHighCents,
    };
  }
  if (quoteTaxCents < expectedLowCents - tolerance) {
    return {
      judged: true,
      flag: "tax_lower",
      expectedLowCents,
      expectedHighCents,
      quoteTaxCents,
      byCents: expectedLowCents - quoteTaxCents,
    };
  }
  const byCents =
    quoteTaxCents > expectedHighCents
      ? quoteTaxCents - expectedHighCents
      : quoteTaxCents < expectedLowCents
        ? expectedLowCents - quoteTaxCents
        : 0;
  return {
    judged: true,
    flag: "tax_as_expected",
    expectedLowCents,
    expectedHighCents,
    quoteTaxCents,
    byCents,
  };
}

/**
 * Every fact code holds a quote against, with the figures behind each. Nothing is judged from
 * lines that are not real. The dealer's fee is held against Florida's typical range only for a
 * Florida dealer (its state from the listing); the price and the fee against the listing only
 * when a listing is matched and has the figure.
 */
export function quoteFacts(input: QuoteFactsInput): QuoteFacts {
  const { lines, check, listing } = input;
  const real = !UNREAL.some((problem) => check.problems.includes(problem));
  const tax = taxFact(input);
  const feeCents = real ? sumOf(lines, ["dealer_fee"]) : 0;
  const addOnsCents = real ? sumOf(lines, ["add_on"]) : 0;
  const flags = new Set<QuoteFlag>();
  if (tax.judged) {
    flags.add(tax.flag);
  }

  let typical: DollarRange | null = null;
  if (real && listing !== null && dealerStateOf(listing.dealerState) === "FL") {
    typical = floridaFeeTable(input.asOf).typicalDealerFee.value;
    if (feeCents > dollarsToCents(typical.high)) {
      flags.add("dealer_fee_above_typical");
    }
  }
  if (real && lines.some((line) => line.kind === "add_on")) {
    flags.add("has_add_ons");
  }

  let price: QuoteFacts["price"] = null;
  const priceLines = lines.filter((line) => line.kind === "price");
  if (real && priceLines.length === 1 && listing !== null && listing.price !== null) {
    const quoteCents = priceLines[0]?.cents ?? 0;
    const listingCents = dollarsToCents(listing.price);
    price = { quoteCents, listingCents };
    if (quoteCents > listingCents) {
      flags.add("price_above_listing");
    } else if (quoteCents < listingCents) {
      flags.add("price_below_listing");
    }
  }

  let listingDollars: number | null = null;
  if (real && listing !== null) {
    const disclosed = dealerFeeFromListing({
      price: listing.price,
      priceWithFees: listing.priceWithFees,
      estimatedDealerFees: listing.estimatedDealerFees,
      feeDisclosure: isFeeDisclosure(listing.feeDisclosure) ? listing.feeDisclosure : null,
    });
    // A listing that says the dealer charges none, or that its fee is in the price, disclosed $0.
    listingDollars =
      disclosed.kind === "disclosed" ? disclosed.dollars : disclosed.kind === "none" ? 0 : null;
    if (listingDollars !== null && feeCents > dollarsToCents(listingDollars)) {
      flags.add("dealer_fee_above_listing");
    }
  }

  return {
    flags: QUOTE_FLAGS.filter((flag) => flags.has(flag)),
    tax,
    dealerFee: { cents: feeCents, typical, listingDollars },
    addOnsCents,
    price,
  };
}

/** What savingBetween reads of a stored quote. */
export interface SavingQuote {
  threadId: string;
  listingId: string | null;
  statedTotalCents: number | null;
  itemised: boolean;
  sums: boolean;
}

/**
 * The difference, in cents, between the first and the last of two quotes of one thread for the
 * same car: the first's stated total less the last's. Only when both are itemised and add up,
 * and both name the same stored listing; null otherwise. It is a measured figure, of the stored
 * quotes alone, and may be zero or below: nothing calls it a saving unless it is above zero.
 */
export function savingBetween(first: SavingQuote, last: SavingQuote): number | null {
  const good = (quote: SavingQuote) =>
    quote.itemised && quote.sums && quote.statedTotalCents !== null;
  if (
    !good(first) ||
    !good(last) ||
    first.threadId !== last.threadId ||
    first.listingId === null ||
    first.listingId !== last.listingId
  ) {
    return null;
  }
  return (first.statedTotalCents as number) - (last.statedTotalCents as number);
}
