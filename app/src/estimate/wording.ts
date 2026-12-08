// Every word a buyer reads about an out-the-door estimate is written here, by code, from the
// estimate and a few facts (docs/estimate.md, "The wording"). None of it is model output. The
// owner approves each sentence before it reaches a real phone, so change one only with him.
//
// Two forms: the card's line, rounded to the nearest $100, and the items behind it, in exact
// dollars, for the text a tool sends when the buyer asks how the figure was reached.

import { stateOfZip, taxOn } from "./estimator.js";
import {
  type CountyRate,
  FLORIDA_FEES_NO_PLATE,
  FLORIDA_FEES_PLATE_MOVED,
  FLORIDA_SALES_TAX,
  FLORIDA_SURTAX_CAP,
  floridaYear,
  highestCountyRate,
  surtaxCounties,
} from "./florida.js";
import { isShippingTableSource } from "./shipping.js";
import { stateRate } from "./states.js";
import type {
  Assumption,
  EstimateLine,
  EstimateLineKind,
  OutTheDoorEstimate,
  UnavailableReason,
} from "./types.js";

/** Whole dollars the way the buyer reads them: "$31,900". The same as a card's prices. */
export function dollarText(amount: number): string {
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

/** "$1,000 to $1,300", or "$1,000" when both ends are the same. */
function rangeText(low: number, high: number): string {
  return low === high ? dollarText(low) : `${dollarText(low)} to ${dollarText(high)}`;
}

/**
 * A rate in basis points as a percentage, with no trailing zeros: 600 is "6%", 625 "6.25%",
 * 687.5 "6.875%", 50 "0.5%". Worked in whole thousandths of a percent, so no binary fraction
 * reaches the words.
 */
export function percentText(rateBp: number): string {
  const thousandths = Math.round(rateBp * 10);
  const whole = Math.floor(thousandths / 1_000);
  const fraction = String(thousandths % 1_000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  return fraction === "" ? `${whole}%` : `${whole}.${fraction}%`;
}

/** To the nearest $100, half up, for the card. */
function hundreds(amount: number): number {
  return Math.floor((amount + 50) / 100) * 100;
}

// --- The card ------------------------------------------------------------------------------

/** The second line of a tax-only card. */
export const TAX_ONLY_NOT_INCLUDED = "Local taxes and fees not included";

/** A shipping line from the shipping table itself, by the table's own source (shipping.ts). */
const fromShippingTable = (line: EstimateLine) =>
  line.source.from === "table" && isShippingTableSource(line.source.source);

const hasShipping = (estimate: OutTheDoorEstimate) =>
  estimate.available && estimate.lines.some((line) => line.kind === "shipping");

/**
 * The card's line or lines for an estimate, amounts to the nearest $100. A full estimate:
 * "Out the door: about $31,900 to $32,600", or one figure when both ends round alike; with a
 * shipping line, "All in, with shipping: about $33,400 to $34,500" in its place. A tax-only one:
 * "With state sales tax: about $33,400", then TAX_ONLY_NOT_INCLUDED. None: no line.
 */
export function cardEstimateLines(estimate: OutTheDoorEstimate): readonly string[] {
  if (!estimate.available) {
    return [];
  }
  const low = hundreds(estimate.low);
  const high = hundreds(estimate.high);
  if (estimate.coverage === "tax_only") {
    return [`With state sales tax: about ${rangeText(low, high)}`, TAX_ONLY_NOT_INCLUDED];
  }
  if (hasShipping(estimate)) {
    return [`All in, with shipping: about ${rangeText(low, high)}`];
  }
  return [`Out the door: about ${rangeText(low, high)}`];
}

// --- The items behind it -------------------------------------------------------------------

/** The facts the items need besides the estimate: they must be the estimate's own. */
export interface BreakdownFacts {
  /** "2022 Honda CR-V EX", or null for the public calculator, which has no car. */
  carName: string | null;
  /** The buyer's ZIP code the estimate was made with. */
  buyerZip: string;
  /** The instant the estimate was made for: it says which year's county rates apply. */
  asOf: Date;
}

/** One item of the breakdown: a fixed label, its amount, and the two together as one line. */
export interface BreakdownItem {
  kind: EstimateLineKind | "total";
  label: string;
  /** The amount or range in exact dollars: "$1,000 to $1,300". */
  amount: string;
  /** The line as the text shows it, most often "label: amount". */
  text: string;
}

const item = (kind: BreakdownItem["kind"], label: string, amount: string): BreakdownItem => ({
  kind,
  label,
  amount,
  text: `${label}: ${amount}`,
});

/** "A", "A or B", "A, B, or C". */
function either(words: readonly string[]): string {
  if (words.length <= 2) {
    return words.join(" or ");
  }
  return `${words.slice(0, -1).join(", ")}, or ${words.at(-1)}`;
}

/** "Lafayette, Gilchrist or Dixie County": the word County once, at the end. */
function countyNames(counties: readonly CountyRate[]): string {
  return `${either(counties.map((county) => county.name))} County`;
}

/**
 * The names of the counties that count for a Florida ZIP code's surtax, as a buyer reads them
 * ("Miami-Dade County"), largest share first: those with at least 5% of the ZIP code's land.
 * Empty when the county table does not hold the ZIP code.
 */
export function countyNamesOfZip(zip: string, asOf: Date): readonly string[] {
  return (surtaxCounties(zip, floridaYear(asOf)) ?? []).map((county) => `${county.name} County`);
}

function surtaxItem(line: EstimateLine, facts: BreakdownFacts): BreakdownItem {
  const year = floridaYear(facts.asOf);
  const cap = dollarText(FLORIDA_SURTAX_CAP.value);
  const amount = rangeText(line.low, line.high);
  const counties = surtaxCounties(facts.buyerZip, year);
  if (counties === undefined) {
    const highest = percentText(highestCountyRate(year));
    return item(
      "county_surtax",
      `County surtax, none to ${highest} of the first ${cap}, by your county`,
      amount,
    );
  }
  const rates = new Set(counties.map((county) => county.rateBp));
  if (rates.size === 1) {
    const [rate = 0] = rates;
    return item(
      "county_surtax",
      rate === 0
        ? `County surtax, none in ${countyNames(counties)}`
        : `County surtax, ${percentText(rate)} of the first ${cap} (${countyNames(counties)})`,
      amount,
    );
  }
  // Counties with different rates: each rate with its county, "1.5% (Hillsborough County) or 1%
  // (Pasco County)".
  const each = counties.map((county) => `${percentText(county.rateBp)} (${county.name} County)`);
  return item("county_surtax", `County surtax, ${either(each)} of the first ${cap}`, amount);
}

function stateFeesItem(line: EstimateLine, assumptions: readonly Assumption[]): BreakdownItem {
  const amount = rangeText(line.low, line.high);
  if (assumptions.includes("plate_unknown")) {
    const moved = FLORIDA_FEES_PLATE_MOVED.value;
    const none = FLORIDA_FEES_NO_PLATE.value;
    return {
      kind: "state_fees",
      label: "Title and registration",
      amount,
      text: `Title and registration: ${rangeText(moved.low, moved.high)} if you move a plate you have, or ${rangeText(none.low, none.high)} for a new plate`,
    };
  }
  const plateMoved =
    line.low === FLORIDA_FEES_PLATE_MOVED.value.low &&
    line.high === FLORIDA_FEES_PLATE_MOVED.value.high;
  return item(
    "state_fees",
    plateMoved ? "Title and registration, moving your plate" : "Title and registration, new plate",
    amount,
  );
}

function dealerFeeItem(line: EstimateLine): BreakdownItem {
  const amount = rangeText(line.low, line.high);
  if (line.source.from === "listing") {
    return item("dealer_fee", "Dealer's fee, the dealer's own figure", amount);
  }
  return item(
    "dealer_fee",
    line.low === line.high
      ? "Dealer's fee, the median for Florida dealers"
      : "Dealer's fee, the typical range for Florida dealers",
    amount,
  );
}

function taxOnlyTaxItem(line: EstimateLine, price: number, buyerZip: string): BreakdownItem {
  const rate = stateRate(stateOfZip(buyerZip) ?? "");
  const amount = rangeText(line.low, line.high);
  if (rate === undefined) {
    // The facts are not the estimate's own: say no more than the line itself.
    return item("sales_tax", "State sales tax", amount);
  }
  const byRate = taxOn(price, rate.rateBp);
  const minimum = rate.minimumTaxDollars;
  if (minimum !== undefined && line.low === minimum && byRate < minimum) {
    return item("sales_tax", `${rate.name} sales tax, the ${dollarText(minimum)} minimum`, amount);
  }
  return item("sales_tax", `${rate.name} sales tax, ${percentText(rate.rateBp)}`, amount);
}

/**
 * The items of an estimate, in its own order, then the total: each with its fixed label and its
 * amount in exact dollars. Empty for an unavailable estimate.
 */
export function breakdownItems(
  estimate: OutTheDoorEstimate,
  facts: BreakdownFacts,
): readonly BreakdownItem[] {
  if (!estimate.available) {
    return [];
  }
  const price = estimate.lines[0]?.low ?? 0;
  const items = estimate.lines.map((line): BreakdownItem => {
    switch (line.kind) {
      case "price":
        return item("price", "Price", rangeText(line.low, line.high));
      case "dealer_fee":
        return dealerFeeItem(line);
      case "sales_tax":
        return estimate.coverage === "tax_only"
          ? taxOnlyTaxItem(line, price, facts.buyerZip)
          : item(
              "sales_tax",
              `Florida sales tax, ${percentText(FLORIDA_SALES_TAX.value)}`,
              rangeText(line.low, line.high),
            );
      case "county_surtax":
        return surtaxItem(line, facts);
      case "state_fees":
        return stateFeesItem(line, estimate.assumptions);
      case "shipping":
        // Chosen by the line itself: one whose source is one of the shipping table's own says
        // what it is; any other line, a caller's own with a citation of its own among them, is
        // named only as shipping, since code cannot say more of it, whatever else the estimate
        // assumes.
        return item(
          "shipping",
          fromShippingTable(line)
            ? "Shipping, a typical open-carrier haul of this distance"
            : "Shipping",
          rangeText(line.low, line.high),
        );
      default: {
        // A kind added to the seam needs its own label here before any buyer reads it.
        const unworded: never = line.kind;
        throw new Error(`no wording for the line ${String(unworded)}`);
      }
    }
  });
  items.push(
    item(
      "total",
      hasShipping(estimate) ? "Total, with shipping" : "Total",
      rangeText(estimate.low, estimate.high),
    ),
  );
  return items;
}

/** One fixed sentence for each thing an estimate can assume. */
export function assumptionText(assumption: Assumption, estimate: OutTheDoorEstimate): string {
  switch (assumption) {
    case "dealer_fee_typical": {
      const fee = estimate.available
        ? estimate.lines.find((line) => line.kind === "dealer_fee")
        : undefined;
      return fee !== undefined && fee.low === fee.high
        ? "The dealer's fee is the median Florida dealers charge, since each dealer sets its own."
        : "The dealer's fee is the typical range for Florida dealers, since this dealer does not list its own.";
    }
    case "plate_unknown":
      return "Title and registration cover both cases, since it is not known whether you have a plate to move.";
    case "zip_crosses_counties":
      return "The surtax covers each county your ZIP code reaches, since it crosses a county line.";
    case "zip_county_unknown":
      return "The surtax covers every Florida county's rate, since your ZIP code is not in the county table.";
    case "shipping_typical":
      return SHIPPING_TYPICAL;
  }
}

/**
 * What the shipping line of an all-in estimate assumes, in two sentences: what the figure is
 * and is not, why it is untaxed, and what costs more than it.
 */
export const SHIPPING_TYPICAL =
  "Shipping is what an open-carrier haul of this distance typically costs inside Florida, from published rates: no shipper has been asked, so it is not an offer, and it is not taxed because you book and pay a shipper yourself. An enclosed carrier, a pickup truck or a lifted vehicle, a fixed pickup date, the Keys or a rural address, and the busy season cost more.";

/** What a full estimate leaves out. */
export const FULL_LEAVES_OUT =
  "It leaves out a trade-in, rebates, financing costs, and add-on products.";
/** What a full estimate is, and is not. */
export const FULL_NOT_A_QUOTE =
  "This is an estimate from public tax rates and typical fees, not a quote from the dealer.";
/** What a tax-only estimate leaves out. */
export const TAX_ONLY_LEAVES_OUT =
  "Local taxes, the dealer's fees, and state title and registration fees are not in it.";
/** What a tax-only estimate is, and is not. */
export const TAX_ONLY_NOT_A_QUOTE =
  "This is an estimate from the state's sales tax rate, not a quote from the dealer.";

/** Why there is no estimate, in one fixed sentence for each reason. */
export function unavailableText(reason: UnavailableReason): string {
  switch (reason) {
    case "no_price":
      return "The dealer has not listed a price for this car, so I can't estimate what it would cost.";
    case "unknown_zip":
      return "I don't know that ZIP code, so I can't work out the tax.";
    case "no_single_rate":
    case "not_florida":
      return "I can estimate the tax only for Florida and a few states with one statewide rate, and yours is not one of them yet.";
  }
}

/**
 * The whole text a tool sends when the buyer asks how an estimate was reached: a heading, one
 * line for each item and the total, one sentence for each assumption, what it leaves out, and
 * that it is not a quote. For an unavailable estimate, the one sentence that says why.
 */
export function breakdownText(estimate: OutTheDoorEstimate, facts: BreakdownFacts): string {
  if (!estimate.available) {
    return unavailableText(estimate.reason);
  }
  const car = facts.carName === null ? "this car" : `the ${facts.carName}`;
  const items = breakdownItems(estimate, facts).map((entry) => entry.text);
  if (estimate.coverage === "tax_only") {
    const rate = stateRate(stateOfZip(facts.buyerZip) ?? "");
    const heading = `What ${car} would cost with ${rate?.name ?? "state"} sales tax:`;
    return [heading, ...items, TAX_ONLY_LEAVES_OUT, TAX_ONLY_NOT_A_QUOTE].join("\n");
  }
  const heading = `What ${car} would cost out the door:`;
  // The shipping sentence describes the table's line, so it is said only when that line is in
  // the estimate: an estimate that assumes shipping_typical without it says nothing of shipping.
  const tableShipping = estimate.lines.some(
    (line) => line.kind === "shipping" && fromShippingTable(line),
  );
  const assumed = estimate.assumptions
    .filter((assumption) => assumption !== "shipping_typical" || tableShipping)
    .map((assumption) => assumptionText(assumption, estimate));
  return [heading, ...items, ...assumed, FULL_LEAVES_OUT, FULL_NOT_A_QUOTE].join("\n");
}
