// What a listing says of the dealer's own fee, as the seam's DealerFee (docs/estimate.md, "The
// dealer's fee from a listing"). A plain function of four plain values: the caller reads them
// from a stored row.
//
// The listings provider documents four fields for this: `price`; `price_with_fees`, the
// advertised price plus the dealer's mandatory fees (equal to the price when no fee is known);
// `estimated_dealer_fees`, whole dollars or null, the amount the dealer's own website says it
// adds to its prices, else its typical fee where it consistently shows one, never included in
// `price_with_fees`; and `fee_disclosure`, one of `itemized`, `included`, `added`,
// `no_dealer_fees`, `not_disclosed`, or null. The listings code stores all four, and the card
// and the out_the_door tool read them from the stored row (listing.ts). None of this has met
// the live service.

import type { DealerFee } from "./types.js";

/** The listing's fields, as plain values. Any of them may be missing. */
export interface ListingFeeFields {
  price: number | null;
  priceWithFees: number | null;
  estimatedDealerFees: number | null;
  feeDisclosure: string | null;
}

/** An estimated fee is believed only inside this range of whole dollars. */
const ESTIMATED_FEE_MIN = 1;
const ESTIMATED_FEE_MAX = 9_999;

const wholeDollars = (amount: number | null): amount is number =>
  amount !== null && Number.isSafeInteger(amount) && amount >= 0;

/**
 * The dealer's fee a listing shows, by this rule, in this order: a price with fees above a
 * price above zero gives the difference, as disclosed; else a disclosure of `no_dealer_fees` or `included`
 * gives none, because a fee inside the price adds nothing to it; else an estimated fee from $1 to
 * $9,999 gives that, as disclosed; else the fee is not disclosed. An amount that is not whole
 * dollars, or is negative, is taken as missing.
 *
 * The listing's own word comes before the estimate: the provider documents the estimate as for
 * "a priced listing that shows no fee", what the dealer usually adds, so it must never charge a
 * fee again on a listing that says its fee is in the price, or that the dealer charges none.
 */
export function dealerFeeFromListing(fields: ListingFeeFields): DealerFee {
  const { price, priceWithFees, estimatedDealerFees, feeDisclosure } = fields;
  // Only from a real price: a price of 0 is no price (as the estimate and the card read it), and
  // subtracting it would call the whole price with fees the dealer's fee.
  if (wholeDollars(price) && price > 0 && wholeDollars(priceWithFees) && priceWithFees > price) {
    return { kind: "disclosed", dollars: priceWithFees - price };
  }
  if (feeDisclosure === "no_dealer_fees" || feeDisclosure === "included") {
    return { kind: "none" };
  }
  if (
    wholeDollars(estimatedDealerFees) &&
    estimatedDealerFees >= ESTIMATED_FEE_MIN &&
    estimatedDealerFees <= ESTIMATED_FEE_MAX
  ) {
    return { kind: "disclosed", dollars: estimatedDealerFees };
  }
  return { kind: "not_disclosed" };
}
