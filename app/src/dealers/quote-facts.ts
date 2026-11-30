// What code holds a dealer's written quote against (docs/dealers.md, "The written quote"): the
// tax the estimator expects on the quote's own figures, Florida's typical dealer fee, the
// add-ons, and the stored listing's price and disclosed fee; which of a thread's quotes is its
// current one; and the saving measured between a thread's first and current quotes. Pure
// functions of plain values: nothing here reads the database, and nothing is a model's.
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

/**
 * How far the estimator's own rounding can move each end of the expected tax: it rounds each of
 * its two tax lines (the sales tax and the county surtax) to the nearest dollar, half up, and is
 * given a base already rounded outward to whole dollars, which moves a tax by under 8 cents (8%
 * at most of a dollar). So each line is within half a dollar plus that of the exact tax on the
 * quote's base: a dollar for each line, two dollars in all, holds every case, and a correct tax
 * is never outside the range before the tolerance is added.
 */
export const ESTIMATE_ROUNDING_CENTS = 200;

/** What code found when it held a quote against the facts. Fixed codes, for fixed wording. */
export type QuoteFlag =
  /** The base is certain and the tax is inside the expected range. */
  | "tax_as_expected"
  /** The base is uncertain and the tax is inside the widest range any reading gives. */
  | "tax_within_range"
  /** The tax is outside the widest range, on a quote with no add-on and no other line. */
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
  | "dealer_fee_above_listing"
  /** A discount or trade-in printed with no sign was taken as a credit. Not shown to the buyer. */
  | "sign_assumed";

/** The order flags are stored and shown in. */
export const QUOTE_FLAGS: readonly QuoteFlag[] = [
  "tax_as_expected",
  "tax_within_range",
  "tax_higher",
  "tax_lower",
  "dealer_fee_above_typical",
  "has_add_ons",
  "price_above_listing",
  "price_below_listing",
  "dealer_fee_above_listing",
  "sign_assumed",
];

/**
 * Why the tax was not judged. The estimate's own reasons when it gave none, "tax_only" when it
 * gave only the buyer's state's base rate, and the quote's own: its lines are not real or it is
 * not itemised, it has no tax line at all, no stored car is matched to it, the car's search has
 * no ZIP code, or it has an add-on or another line and its tax is outside the range (some such
 * charges carry the county surtax by themselves, which this arithmetic does not model).
 */
export type TaxReason =
  | UnavailableReason
  | "tax_only"
  | "quote_not_itemised"
  | "no_tax_line"
  | "no_listing"
  | "no_buyer_zip"
  | "unclassified_charges";

export const TAX_REASONS: readonly TaxReason[] = [
  "not_florida",
  "no_price",
  "unknown_zip",
  "no_single_rate",
  "tax_only",
  "quote_not_itemised",
  "no_tax_line",
  "no_listing",
  "no_buyer_zip",
  "unclassified_charges",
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
 * widens.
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
  /** A credit printed with no sign was taken as one (the store's word). */
  signAssumed?: boolean;
}

/** What the tax was held against: the range in cents, already widened by the estimator's rounding. */
export type TaxFact =
  | { judged: false; reason: TaxReason }
  | {
      judged: true;
      flag: "tax_as_expected" | "tax_within_range" | "tax_higher" | "tax_lower";
      expectedLowCents: number;
      expectedHighCents: number;
      /** The quote's tax lines, summed. */
      quoteTaxCents: number;
      /** How far outside the range (not widened by the tolerance) the quote's tax is; 0 inside. */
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

/** Kinds whose lines may or may not be taxed: the base is uncertain when a quote has one. */
const UNCERTAIN: readonly QuoteLineKind[] = ["discount", "trade_in", "add_on", "other"];
/** Kinds of charge this arithmetic cannot place: some carry the county surtax on their own. */
const UNCLASSIFIED: readonly QuoteLineKind[] = ["add_on", "other"];

/**
 * The taxable base the quote's own lines give, as a range in cents. Always in it: the price and
 * the dealer's fee (Florida taxes a dealer's own fee, and the estimator adds it to the base).
 * Never in it: the tax lines and the state's title and registration fees. Each line of the other
 * kinds may or may not be taxed and the estimator takes none of them, so the low end takes every
 * one of them that lowers the base and none that raises it, and the high end the reverse.
 */
export function taxableBase(lines: readonly QuoteLine[]): { lowCents: number; highCents: number } {
  const certain = sumOf(lines, ["price", "dealer_fee"]);
  const uncertain = lines.filter((line) => UNCERTAIN.includes(line.kind));
  const lowers = uncertain.filter((line) => line.cents < 0).reduce((sum, l) => sum + l.cents, 0);
  const raises = uncertain.filter((line) => line.cents > 0).reduce((sum, l) => sum + l.cents, 0);
  return { lowCents: certain + lowers, highCents: certain + raises };
}

/**
 * The tax and the county surtax the estimator gives on a base of whole dollars above zero, for
 * the buyer's ZIP code and the dealer's state, as a range in dollars; or why there is none.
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

/**
 * The tax a quote states, held against what the estimator expects on its own figures. In this
 * order: lines that are not real or a quote not itemised, no tax line at all (never read as a
 * tax of nothing), no matched car or no ZIP code, then the estimator's own reasons, taken from
 * the high end of the base so that a low end at or below nothing still leaves a judgement.
 */
export function taxFact(input: QuoteFactsInput): TaxFact {
  const { lines, check, listing } = input;
  if (!check.itemised || UNREAL.some((problem) => check.problems.includes(problem))) {
    return { judged: false, reason: "quote_not_itemised" };
  }
  if (!lines.some((line) => line.kind === "tax")) {
    return { judged: false, reason: "no_tax_line" };
  }
  if (listing === null) {
    return { judged: false, reason: "no_listing" };
  }
  if (listing.buyerZip === null) {
    return { judged: false, reason: "no_buyer_zip" };
  }
  const base = taxableBase(lines);
  const highBase = wholeDollars(base.highCents, "up");
  if (highBase <= 0) {
    return { judged: false, reason: "no_price" };
  }
  const high = estimatedTax(highBase, listing.buyerZip, listing.dealerState, input.asOf);
  if (typeof high === "string") {
    return { judged: false, reason: high };
  }
  const lowBase = wholeDollars(base.lowCents, "down");
  let lowDollars = 0;
  if (lowBase > 0) {
    const low = estimatedTax(lowBase, listing.buyerZip, listing.dealerState, input.asOf);
    if (typeof low === "string") {
      return { judged: false, reason: low };
    }
    lowDollars = low.low;
  }
  const expectedLowCents = Math.max(0, dollarsToCents(lowDollars) - ESTIMATE_ROUNDING_CENTS);
  const expectedHighCents = dollarsToCents(high.high) + ESTIMATE_ROUNDING_CENTS;
  const quoteTaxCents = sumOf(lines, ["tax"]);
  const tolerance = input.toleranceCents;
  const certain = !lines.some((line) => UNCERTAIN.includes(line.kind));
  if (
    quoteTaxCents >= expectedLowCents - tolerance &&
    quoteTaxCents <= expectedHighCents + tolerance
  ) {
    const byCents =
      quoteTaxCents > expectedHighCents
        ? quoteTaxCents - expectedHighCents
        : quoteTaxCents < expectedLowCents
          ? expectedLowCents - quoteTaxCents
          : 0;
    return {
      judged: true,
      flag: certain ? "tax_as_expected" : "tax_within_range",
      expectedLowCents,
      expectedHighCents,
      quoteTaxCents,
      byCents,
    };
  }
  if (lines.some((line) => UNCLASSIFIED.includes(line.kind))) {
    // A service contract, say, carries the county surtax on its own with no $5,000 cap, which
    // the base above does not model: outside the range, nothing is said.
    return { judged: false, reason: "unclassified_charges" };
  }
  const above = quoteTaxCents > expectedHighCents;
  return {
    judged: true,
    flag: above ? "tax_higher" : "tax_lower",
    expectedLowCents,
    expectedHighCents,
    quoteTaxCents,
    byCents: above ? quoteTaxCents - expectedHighCents : expectedLowCents - quoteTaxCents,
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
  if (input.signAssumed) {
    flags.add("sign_assumed");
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

/** What choosing a thread's current quote, and measuring a saving, read of a stored quote. */
export interface OrderedQuote {
  id: string;
  /** The order the quote was stored in, given by the database. */
  seq: number;
  /** The order of its source email in the thread, given by the database. */
  emailSeq: number;
  /** The quote it replaces: an earlier reading of the same source. */
  supersedesId: string | null;
  attachmentRef: string | null;
  listingId: string | null;
  statedTotalCents: number | null;
  itemised: boolean;
  sums: boolean;
  sourceCheck: "amounts_in_text" | "not_checked";
  /** Whether a line of it is a trade-in: the terms a total is measured on. */
  hasTradeIn: boolean;
}

/** Whether a quote passes checkQuote as itemised and adding up. */
export const passes = (quote: OrderedQuote) =>
  quote.itemised && quote.sums && quote.statedTotalCents !== null;

/**
 * The one quote of each source email, in the order of the emails: within a source, a reading
 * that supersedes another stands in its place; between an email's own words and its attachments,
 * the reading that passes checkQuote wins, then the one whose source code checked, then an
 * attachment, then the later stored.
 */
export function quotesByEmail<Q extends OrderedQuote>(quotes: readonly Q[]): Q[] {
  const replaced = new Set(quotes.map((quote) => quote.supersedesId).filter(Boolean));
  const standing = quotes.filter((quote) => !replaced.has(quote.id));
  const byEmail = new Map<number, Q[]>();
  for (const quote of standing) {
    byEmail.set(quote.emailSeq, [...(byEmail.get(quote.emailSeq) ?? []), quote]);
  }
  const rank = (quote: Q) => [
    passes(quote) ? 1 : 0,
    quote.sourceCheck === "amounts_in_text" ? 1 : 0,
    quote.attachmentRef !== null ? 1 : 0,
    quote.seq,
  ];
  const better = (a: Q, b: Q) => {
    const [ra, rb] = [rank(a), rank(b)];
    for (let at = 0; at < ra.length; at += 1) {
      if ((ra[at] ?? 0) !== (rb[at] ?? 0)) {
        return (ra[at] ?? 0) > (rb[at] ?? 0) ? a : b;
      }
    }
    return a;
  };
  return [...byEmail.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, readings]) => readings.reduce(better));
}

/** A thread's current quote: the one of its latest source email that has any. */
export function currentQuote<Q extends OrderedQuote>(quotes: readonly Q[]): Q | undefined {
  return quotesByEmail(quotes).at(-1);
}

/**
 * The saving measured in a thread, in cents: its first quote that passes checkQuote, in source
 * order, less its current quote, when the current one passes too, is another email's, is for the
 * same stored car, and is on the same terms (both with a trade-in or both without). Null
 * otherwise. Code finds both quotes itself; no caller chooses them or their order. It may be zero
 * or below, and nothing says a saving unless it is above zero.
 */
export function savingBetween(quotes: readonly OrderedQuote[]): number | null {
  const ordered = quotesByEmail(quotes);
  const current = ordered.at(-1);
  const first = ordered.find(passes);
  if (
    !current ||
    !first ||
    first === current ||
    !passes(current) ||
    first.listingId === null ||
    first.listingId !== current.listingId ||
    first.hasTradeIn !== current.hasTradeIn
  ) {
    return null;
  }
  return (first.statedTotalCents as number) - (current.statedTotalCents as number);
}
