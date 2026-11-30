// The dealer's fee from a listing's fields (src/estimate/dealer-fee.ts): each branch of the rule,
// in its order, and the odd values a provider could send.

import { describe, expect, it } from "vitest";
import { dealerFeeFromListing, type ListingFeeFields } from "../src/estimate/dealer-fee.js";

const fields = (over: Partial<ListingFeeFields> = {}): ListingFeeFields => ({
  price: 30_000,
  priceWithFees: 30_000,
  estimatedDealerFees: null,
  feeDisclosure: null,
  ...over,
});

describe("the dealer's fee from a listing", () => {
  it("takes the price with fees above the price as the fee, first of all", () => {
    expect(dealerFeeFromListing(fields({ priceWithFees: 31_299 }))).toEqual({
      kind: "disclosed",
      dollars: 1_299,
    });
    // Before an estimated fee and before a disclosure that says none.
    expect(
      dealerFeeFromListing(
        fields({ priceWithFees: 30_500, estimatedDealerFees: 1_200, feeDisclosure: "included" }),
      ),
    ).toEqual({ kind: "disclosed", dollars: 500 });
    expect(dealerFeeFromListing(fields({ priceWithFees: 30_001 }))).toEqual({
      kind: "disclosed",
      dollars: 1,
    });
  });

  it("takes no fee by subtraction from a price of 0, and falls through as for no price with fees", () => {
    const atZero = (over: Partial<ListingFeeFields>) =>
      dealerFeeFromListing(fields({ price: 0, priceWithFees: 29_000, ...over }));
    // Not "a fee of $29,000": the disclosure and the estimated fee decide, in their order.
    expect(atZero({})).toEqual({ kind: "not_disclosed" });
    expect(atZero({ feeDisclosure: "included" })).toEqual({ kind: "none" });
    expect(atZero({ feeDisclosure: "no_dealer_fees" })).toEqual({ kind: "none" });
    expect(atZero({ estimatedDealerFees: 899 })).toEqual({ kind: "disclosed", dollars: 899 });
    // Each the same as with no price with fees at all.
    for (const over of [{}, { feeDisclosure: "included" }, { estimatedDealerFees: 899 }]) {
      expect(atZero(over)).toEqual(
        dealerFeeFromListing(fields({ price: 0, priceWithFees: null, ...over })),
      );
    }
    // A price of $1 is a price.
    expect(dealerFeeFromListing(fields({ price: 1, priceWithFees: 800 }))).toEqual({
      kind: "disclosed",
      dollars: 799,
    });
  });

  it("gives none when the dealer charges none or puts its fee inside the price, next", () => {
    for (const feeDisclosure of ["no_dealer_fees", "included"]) {
      expect(dealerFeeFromListing(fields({ feeDisclosure })), feeDisclosure).toEqual({
        kind: "none",
      });
      // The listing's own word wins over an estimate of what the dealer usually adds: the review's
      // case, a $30,000 listing that says its fee is included, must not get $899 charged again.
      for (const estimatedDealerFees of [1, 899, 9_999]) {
        expect(
          dealerFeeFromListing(fields({ estimatedDealerFees, feeDisclosure })),
          `${feeDisclosure} ${estimatedDealerFees}`,
        ).toEqual({ kind: "none" });
      }
    }
  });

  it("takes an estimated fee from $1 to $9,999 after that", () => {
    for (const estimatedDealerFees of [1, 995, 9_999]) {
      expect(
        dealerFeeFromListing(fields({ estimatedDealerFees })),
        String(estimatedDealerFees),
      ).toEqual({ kind: "disclosed", dollars: estimatedDealerFees });
      // With any disclosure that does not say the fee is in the price or that there is none.
      for (const feeDisclosure of ["itemized", "added", "not_disclosed", "Included"]) {
        expect(
          dealerFeeFromListing(fields({ estimatedDealerFees, feeDisclosure })),
          `${feeDisclosure} ${estimatedDealerFees}`,
        ).toEqual({ kind: "disclosed", dollars: estimatedDealerFees });
      }
    }
  });

  it("is not disclosed otherwise", () => {
    for (const feeDisclosure of [
      null,
      "itemized",
      "added",
      "not_disclosed",
      "",
      "Included",
      "none",
    ]) {
      expect(dealerFeeFromListing(fields({ feeDisclosure })), String(feeDisclosure)).toEqual({
        kind: "not_disclosed",
      });
    }
    expect(
      dealerFeeFromListing({
        price: null,
        priceWithFees: null,
        estimatedDealerFees: null,
        feeDisclosure: null,
      }),
    ).toEqual({ kind: "not_disclosed" });
  });

  it("takes odd amounts as missing", () => {
    const notDisclosed = { kind: "not_disclosed" };
    // A price with fees at or under the price, or with no price beside it.
    expect(dealerFeeFromListing(fields({ priceWithFees: 29_000 }))).toEqual(notDisclosed);
    expect(dealerFeeFromListing(fields({ price: null, priceWithFees: 31_000 }))).toEqual(
      notDisclosed,
    );
    expect(dealerFeeFromListing(fields({ priceWithFees: null }))).toEqual(notDisclosed);
    // Amounts that are not whole dollars, or are negative.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 31_000.5, -1]) {
      expect(dealerFeeFromListing(fields({ priceWithFees: bad })), String(bad)).toEqual(
        notDisclosed,
      );
      expect(
        dealerFeeFromListing(fields({ price: bad, priceWithFees: 31_000 })),
        String(bad),
      ).toEqual(notDisclosed);
      expect(dealerFeeFromListing(fields({ estimatedDealerFees: bad })), String(bad)).toEqual(
        notDisclosed,
      );
    }
    // An estimated fee of nothing or of $10,000 and more is not believed.
    for (const estimatedDealerFees of [0, 10_000, 250_000]) {
      expect(
        dealerFeeFromListing(fields({ estimatedDealerFees })),
        String(estimatedDealerFees),
      ).toEqual(notDisclosed);
    }
    // An odd price with fees falls through to the disclosure.
    expect(
      dealerFeeFromListing(fields({ priceWithFees: 29_000, feeDisclosure: "no_dealer_fees" })),
    ).toEqual({ kind: "none" });
  });
});
