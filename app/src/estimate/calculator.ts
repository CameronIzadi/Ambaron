// What the public out-the-door calculator page needs (docs/estimate.md, "For the public
// calculator"). A shopper enters a price and a ZIP code: no car is stored, no buyer is signed in
// and no model is asked. The dealer is taken to be in the shopper's own state, and its fee to be
// the median Florida dealers charge, $1,299, as one figure: the owner's launch plan uses one
// figure on that page where a card uses the typical range.

import { estimateOutTheDoor, stateOfZip } from "./estimator.js";
import { FLORIDA_MEDIAN_DEALER_FEE } from "./florida.js";
import type { OutTheDoorEstimate } from "./types.js";
import {
  assumptionText,
  type BreakdownItem,
  breakdownItems,
  FULL_LEAVES_OUT,
  FULL_NOT_A_QUOTE,
  TAX_ONLY_LEAVES_OUT,
  TAX_ONLY_NOT_A_QUOTE,
  unavailableText,
} from "./wording.js";

/** The highest price the page takes, in whole dollars. Anything above is a typing slip. */
export const CALCULATOR_PRICE_MAX = 10_000_000;

export interface CalculatorInput {
  /** Whole dollars, from 1 to CALCULATOR_PRICE_MAX. The page checks it before it asks. */
  priceDollars: number;
  /** The shopper's five-digit ZIP code. */
  zip: string;
  /** Whether the shopper has a plate to move. Left out, both cases are shown. */
  plate?: "moved" | "none" | undefined;
}

export interface CalculatorResult {
  estimate: OutTheDoorEstimate;
  /** Each line with its fixed label and its amount in exact dollars, then the total. */
  lines: readonly BreakdownItem[];
  /** One fixed sentence for each thing the estimate assumed. */
  assumptions: readonly string[];
  /** What it leaves out, and that it is not a quote. Empty when there is no estimate. */
  notes: readonly string[];
  /** Why there is no estimate, in one fixed sentence, or null when there is one. */
  unavailable: string | null;
}

/**
 * The calculator's estimate at an instant. Throws RangeError for a price that is not whole
 * dollars from 1 to CALCULATOR_PRICE_MAX: the page refuses it first, in its own words.
 */
export function calculatorEstimate(input: CalculatorInput, asOf: Date): CalculatorResult {
  const { priceDollars, zip, plate } = input;
  if (
    !Number.isSafeInteger(priceDollars) ||
    priceDollars < 1 ||
    priceDollars > CALCULATOR_PRICE_MAX
  ) {
    throw new RangeError("the calculator's price must be whole dollars from 1 to its maximum");
  }
  const median = FLORIDA_MEDIAN_DEALER_FEE;
  const estimate = estimateOutTheDoor(
    {
      priceDollars,
      buyerZip: zip,
      // The shopper's own state: a Florida shopper gets the full estimate, another state's the
      // tax-only line where it has one.
      dealerState: stateOfZip(zip) ?? "",
      dealerFee: { kind: "not_disclosed" },
      plate,
    },
    asOf,
    {
      typicalDealerFee: { value: { low: median.value, high: median.value }, source: median.source },
    },
  );
  if (!estimate.available) {
    return {
      estimate,
      lines: [],
      assumptions: [],
      notes: [],
      unavailable: unavailableText(estimate.reason),
    };
  }
  return {
    estimate,
    lines: breakdownItems(estimate, { carName: null, buyerZip: zip, asOf }),
    assumptions: estimate.assumptions.map((assumption) => assumptionText(assumption, estimate)),
    notes:
      estimate.coverage === "full"
        ? [FULL_LEAVES_OUT, FULL_NOT_A_QUOTE]
        : [TAX_ONLY_LEAVES_OUT, TAX_ONLY_NOT_A_QUOTE],
    unavailable: null,
  };
}
