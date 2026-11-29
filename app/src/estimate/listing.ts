// From a stored listing's plain values to its out-the-door estimate (docs/estimate.md, "The card
// and the tool"). The outbox writes a card's line with it when the card is sent, and the
// out_the_door tool its breakdown, so the two can never be worked out differently. Like the
// estimator, it takes plain values: the caller reads them from the row and from the row's own
// search, and nothing here reaches the database.

import { isFeeDisclosure } from "../listings/types.js";
import { dealerFeeFromListing } from "./dealer-fee.js";
import { estimateOutTheDoor } from "./estimator.js";
import type { OutTheDoorEstimate, OutTheDoorInput } from "./types.js";
import { cardEstimateLines } from "./wording.js";

/** What a stored listing gives the estimate, as plain values. Any of them may be missing. */
export interface StoredCarFacts {
  price: number | null;
  priceWithFees: number | null;
  estimatedDealerFees: number | null;
  feeDisclosure: string | null;
  dealerState: string | null;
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
 */
export function storedCarEstimate(
  car: StoredCarFacts,
  buyerZip: string,
  asOf: Date,
  plate?: OutTheDoorInput["plate"],
): OutTheDoorEstimate {
  const dealerFee = dealerFeeFromListing({
    price: car.price,
    priceWithFees: car.priceWithFees,
    estimatedDealerFees: car.estimatedDealerFees,
    feeDisclosure: isFeeDisclosure(car.feeDisclosure) ? car.feeDisclosure : null,
  });
  return estimateOutTheDoor(
    {
      priceDollars: car.price,
      buyerZip,
      dealerState: dealerStateOf(car.dealerState),
      dealerFee,
      plate,
    },
    asOf,
  );
}

/**
 * The card's estimate lines for one stored car: none, one or two (cardEstimateLines). None when
 * the buyer's ZIP code is not known. A stored row never holds an amount the estimator refuses,
 * but should one, the card goes without its line rather than the whole text failing: the line
 * is an addition to a card the buyer asked for.
 */
export function storedCarCardLines(
  car: StoredCarFacts,
  buyerZip: string | undefined,
  asOf: Date,
): readonly string[] {
  if (buyerZip === undefined) {
    return [];
  }
  try {
    return cardEstimateLines(storedCarEstimate(car, buyerZip, asOf));
  } catch (error) {
    if (error instanceof RangeError) {
      return [];
    }
    throw error;
  }
}
