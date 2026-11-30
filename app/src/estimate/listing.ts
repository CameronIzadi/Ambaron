// From a stored listing's plain values to its out-the-door estimate (docs/estimate.md, "The card
// and the tool"). The outbox writes a card's line with it when the card is sent, and the
// out_the_door tool its breakdown, so for the same stored row and settings the two are worked out
// the same way. Each is worked out from the row as stored at that moment: a check that refreshes
// the car's price, fees or distance between the card and the breakdown can make them differ (a
// breakdown with shipping for a card that had none). Like the estimator, it takes plain values:
// the caller reads them from the row and from the row's own search, and nothing here reaches the
// database.

import { isFeeDisclosure } from "../listings/types.js";
import { dealerFeeFromListing } from "./dealer-fee.js";
import { estimateOutTheDoor } from "./estimator.js";
import { shippingLine } from "./shipping.js";
import type { OutTheDoorEstimate, OutTheDoorInput } from "./types.js";
import { cardEstimateLines } from "./wording.js";

/** What a stored listing gives the estimate, as plain values. Any of them may be missing. */
export interface StoredCarFacts {
  price: number | null;
  priceWithFees: number | null;
  estimatedDealerFees: number | null;
  feeDisclosure: string | null;
  dealerState: string | null;
  /**
   * How far the car is, as the listing stores it: from the buyer's ZIP code, in miles, perhaps
   * a fraction. Left out or null, not known, and no shipping line is added.
   */
  distanceMiles?: number | null | undefined;
}

/** What the caller decides about shipping. Left out, no shipping line is ever added. */
export interface StoredCarOptions {
  /** SHIPPING_FROM_MILES: from how many miles away a car's estimate counts shipping. */
  shippingFromMiles?: number | undefined;
}

/**
 * The dealer's state as the estimator compares it. The provider documents the field only as
 * "Dealer state." with no format, and only the stand-in's "FL" has been seen. So, trimmed and in
 * any letter case, "FL" and "Florida" are Florida; anything else, or nothing, is not, and a
 * Florida buyer then gets the tax-only line, which claims less and understates nothing it claims.
 */
export function dealerStateOf(stored: string | null): string {
  const said = (stored ?? "").trim().toUpperCase();
  return said === "FL" || said === "FLORIDA" ? "FL" : said;
}

/**
 * The estimate of one stored car for a buyer's ZIP code at an instant: the price is the stored
 * price, the dealer's fee is read from the stored fee fields (a disclosure outside the provider's
 * five words counts as none given), and the plate is as the buyer said, or not known.
 *
 * With `shippingFromMiles`, a full estimate (buyer and dealer both in Florida) of a car at least
 * that far away also counts what such a haul typically costs (shipping.ts), as an untaxed line,
 * and assumes `shipping_typical`. A tax-only estimate and an unavailable one never get it: the
 * all-in number needs both ends' rules, and only Florida's are built.
 */
export function storedCarEstimate(
  car: StoredCarFacts,
  buyerZip: string,
  asOf: Date,
  plate?: OutTheDoorInput["plate"],
  options: StoredCarOptions = {},
): OutTheDoorEstimate {
  const dealerFee = dealerFeeFromListing({
    price: car.price,
    priceWithFees: car.priceWithFees,
    estimatedDealerFees: car.estimatedDealerFees,
    feeDisclosure: isFeeDisclosure(car.feeDisclosure) ? car.feeDisclosure : null,
  });
  const input: OutTheDoorInput = {
    priceDollars: car.price,
    buyerZip,
    dealerState: dealerStateOf(car.dealerState),
    dealerFee,
    plate,
  };
  const estimate = estimateOutTheDoor(input, asOf);
  if (
    options.shippingFromMiles === undefined ||
    !estimate.available ||
    estimate.coverage !== "full"
  ) {
    return estimate;
  }
  // Asked of the estimate itself, after it is made, so that which pairs get the all-in number
  // is the estimator's own rule and is never worked out twice.
  const shipping = shippingLine(car.distanceMiles, options.shippingFromMiles);
  if (shipping === undefined) {
    return estimate;
  }
  const withShipping = estimateOutTheDoor({ ...input, extras: [shipping] }, asOf);
  return withShipping.available
    ? { ...withShipping, assumptions: [...withShipping.assumptions, "shipping_typical"] }
    : withShipping;
}

/**
 * The card's estimate lines for one stored car: none, one or two (cardEstimateLines). None when
 * the buyer's ZIP code is not known. A stored row never holds an amount the estimator refuses,
 * but should one, the card goes without its line rather than the whole text failing: the line
 * is an addition to a card the buyer asked for. With `shippingFromMiles`, a far-away car's line
 * is the all-in one (storedCarEstimate).
 */
export function storedCarCardLines(
  car: StoredCarFacts,
  buyerZip: string | undefined,
  asOf: Date,
  options: StoredCarOptions = {},
): readonly string[] {
  if (buyerZip === undefined) {
    return [];
  }
  try {
    return cardEstimateLines(storedCarEstimate(car, buyerZip, asOf, undefined, options));
  } catch (error) {
    if (error instanceof RangeError) {
      return [];
    }
    throw error;
  }
}
