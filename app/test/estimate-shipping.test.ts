// The table of what shipping a car typically costs inside Florida (src/estimate/shipping.ts;
// docs/estimate.md, "Shipping across distance"): its bands, where the setting starts them, and
// that every figure carries its source and the day it was read; then the all-in estimate of a
// stored car, its card line and its breakdown, word for word. The figures were worked by hand.

import { describe, expect, it } from "vitest";
import { estimateOutTheDoor } from "../src/estimate/estimator.js";
import {
  type StoredCarFacts,
  storedCarCardLines,
  storedCarEstimate,
} from "../src/estimate/listing.js";
import {
  isShippingTableSource,
  SHIPPING_BANDS,
  SHIPPING_SOURCES,
  shippingBand,
  shippingLine,
} from "../src/estimate/shipping.js";
import { estimateFault, type OutTheDoorEstimate } from "../src/estimate/types.js";
import {
  breakdownItems,
  breakdownText,
  cardEstimateLines,
  FULL_LEAVES_OUT,
  FULL_NOT_A_QUOTE,
  SHIPPING_TYPICAL,
} from "../src/estimate/wording.js";

const FROM = 150;
const NOW = new Date("2026-11-29T17:00:00Z");
const MIAMI = "33101";
const CAR_NAME = "2022 Honda CR-V EX";

describe("the shipping bands", () => {
  it("are three, nearest first, in whole dollars, low first", () => {
    expect(SHIPPING_BANDS.map((band) => [band.fromMiles, band.toMiles, band.cost.value])).toEqual([
      [150, 250, { low: 350, high: 625 }],
      [251, 450, { low: 450, high: 850 }],
      [451, null, { low: 600, high: 1_000 }],
    ]);
  });

  it("each carry a citation and the day they were read, and so does every source", () => {
    for (const source of [
      ...SHIPPING_BANDS.map((band) => band.cost.source),
      ...Object.values(SHIPPING_SOURCES),
    ]) {
      expect(source.citation.length).toBeGreaterThan(40);
      expect(source.readOn).toBe("2026-11-29");
    }
    // Each band names at least one of the brokers whose own shipments it rests on.
    for (const band of SHIPPING_BANDS) {
      expect(band.cost.source.citation).toMatch(/Sherpa Auto Transport/);
    }
  });

  it("give each edge of the bands its own band, by the default setting", () => {
    const at = (miles: number | null) => shippingBand(miles, FROM)?.cost.value ?? null;
    expect(at(149)).toBeNull();
    expect(at(150)).toEqual({ low: 350, high: 625 });
    expect(at(250)).toEqual({ low: 350, high: 625 });
    expect(at(251)).toEqual({ low: 450, high: 850 });
    expect(at(450)).toEqual({ low: 450, high: 850 });
    expect(at(451)).toEqual({ low: 600, high: 1_000 });
    expect(at(677)).toEqual({ low: 600, high: 1_000 });
  });

  it("round a fraction of a mile as the card does, so the band agrees with the miles shown", () => {
    const at = (miles: number) => shippingBand(miles, FROM)?.toMiles;
    expect(shippingBand(149.4, FROM)).toBeUndefined();
    expect(at(149.5)).toBe(250);
    expect(at(250.4)).toBe(250);
    expect(at(250.5)).toBe(450);
    expect(at(450.49)).toBe(450);
    expect(at(450.5)).toBeNull();
  });

  it("give no band for a distance that is missing, negative or not a number", () => {
    for (const miles of [null, undefined, -1, -0.4, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(shippingBand(miles, FROM), String(miles)).toBeUndefined();
    }
    // A car down the road is never shipped, whatever the setting.
    expect(shippingBand(0, 50)).toBeUndefined();
  });

  it("start where the setting says: below 150 it stretches the first band, above it cuts it", () => {
    const at = (miles: number, from: number) => shippingBand(miles, from)?.cost.value ?? null;
    // 50: the first band reaches down to 50 miles.
    expect(at(49, 50)).toBeNull();
    expect(at(50, 50)).toEqual({ low: 350, high: 625 });
    expect(at(149, 50)).toEqual({ low: 350, high: 625 });
    // 200: the first band is 200 to 250.
    expect(at(199, 200)).toBeNull();
    expect(at(200, 200)).toEqual({ low: 350, high: 625 });
    expect(at(251, 200)).toEqual({ low: 450, high: 850 });
    // 300: shipping starts inside the second band, and the first is never used.
    expect(at(250, 300)).toBeNull();
    expect(at(299, 300)).toBeNull();
    expect(at(300, 300)).toEqual({ low: 450, high: 850 });
    expect(at(451, 300)).toEqual({ low: 600, high: 1_000 });
    // 500: only the last band, from 500 miles.
    expect(at(499, 500)).toBeNull();
    expect(at(500, 500)).toEqual({ low: 600, high: 1_000 });
  });

  it("refuse a setting outside 50 to 500 whole miles as a fault in the caller", () => {
    for (const from of [49, 501, 150.5, Number.NaN]) {
      expect(() => shippingBand(300, from), String(from)).toThrow(RangeError);
    }
  });
});

describe("the shipping line", () => {
  it("is the band as an untaxed line of the seam, with the band's source, or nothing", () => {
    expect(shippingLine(352, FROM)).toEqual({
      kind: "shipping",
      low: 450,
      high: 850,
      taxed: false,
      source: SHIPPING_BANDS[1]?.cost.source,
    });
    expect(shippingLine(12, FROM)).toBeUndefined();
    expect(shippingLine(null, FROM)).toBeUndefined();
  });
});

/** A stored car at a Florida dealer that charges no fee of its own, 352 miles away. */
const FAR: StoredCarFacts = {
  price: 30_000,
  priceWithFees: 30_000,
  estimatedDealerFees: null,
  feeDisclosure: "no_dealer_fees",
  dealerState: "FL",
  distanceMiles: 352,
};

const available = (estimate: OutTheDoorEstimate) => {
  if (!estimate.available) {
    throw new Error("expected an estimate");
  }
  return estimate;
};
const kinds = (estimate: OutTheDoorEstimate) => available(estimate).lines.map((line) => line.kind);
const amountOf = (estimate: OutTheDoorEstimate, kind: string) =>
  available(estimate)
    .lines.filter((line) => line.kind === kind)
    .map((line) => [line.low, line.high]);

describe("the all-in estimate of a far-away car", () => {
  it("adds the band as its last line, untaxed, assumed typical, with totals that are the other lines plus the band", () => {
    const plain = available(storedCarEstimate(FAR, MIAMI, NOW));
    const all = available(
      storedCarEstimate(FAR, MIAMI, NOW, undefined, { shippingFromMiles: FROM }),
    );
    expect(estimateFault(all)).toBeUndefined();
    expect(all.coverage).toBe("full");
    expect(kinds(all)).toEqual(["price", "sales_tax", "county_surtax", "state_fees", "shipping"]);
    expect(amountOf(all, "shipping")).toEqual([[450, 850]]);
    // Marked as the table's, with the band's own source.
    expect(all.lines.at(-1)?.source).toEqual({
      from: "table",
      source: SHIPPING_BANDS[1]?.cost.source,
    });
    // $30,000 + $1,800 + $50 + $80 to $391, and $450 to $850 of shipping.
    expect([plain.low, plain.high]).toEqual([31_930, 32_241]);
    expect([all.low, all.high]).toEqual([32_380, 33_091]);
    expect([all.low - plain.low, all.high - plain.high]).toEqual([450, 850]);
    // Shipping is not taxed: the tax and the surtax are what they were without it.
    expect(amountOf(all, "sales_tax")).toEqual(amountOf(plain, "sales_tax"));
    expect(amountOf(all, "county_surtax")).toEqual(amountOf(plain, "county_surtax"));
    expect(all.assumptions).toEqual(["plate_unknown", "shipping_typical"]);
  });

  it("counts the plate and the dealer's fee as before, with the shipping line after them", () => {
    const all = available(
      storedCarEstimate(
        { ...FAR, feeDisclosure: "not_disclosed", distanceMiles: 483 },
        MIAMI,
        NOW,
        "moved",
        { shippingFromMiles: FROM },
      ),
    );
    // $30,000 + $1,000 to $1,300 + 6% of $31,000 to $31,300 ($1,860 to $1,878) + $50 + $80 to
    // $97, and $600 to $1,000 of shipping.
    expect([all.low, all.high]).toEqual([33_590, 34_325]);
    expect(all.assumptions).toEqual(["dealer_fee_typical", "shipping_typical"]);
    expect(estimateFault(all)).toBeUndefined();
  });

  it("is left out for a car nearer than the setting, one with no distance, and when no setting is given", () => {
    for (const [car, options] of [
      [{ ...FAR, distanceMiles: 149 }, { shippingFromMiles: FROM }],
      [{ ...FAR, distanceMiles: null }, { shippingFromMiles: FROM }],
      [{ ...FAR, distanceMiles: undefined }, { shippingFromMiles: FROM }],
      [FAR, {}],
      [FAR, { shippingFromMiles: undefined }],
    ] as const) {
      const estimate = storedCarEstimate(car, MIAMI, NOW, undefined, options);
      expect(kinds(estimate)).not.toContain("shipping");
      expect(available(estimate).assumptions).not.toContain("shipping_typical");
    }
  });

  it("is never added to a tax-only estimate or an unavailable one", () => {
    const shipping = { shippingFromMiles: FROM };
    // A Florida buyer at a Georgia dealer far away: Florida's 6% alone, and no shipping.
    const georgia = available(
      storedCarEstimate({ ...FAR, dealerState: "GA" }, MIAMI, NOW, undefined, shipping),
    );
    expect(georgia.coverage).toBe("tax_only");
    expect(kinds(georgia)).toEqual(["price", "sales_tax"]);
    expect(georgia.assumptions).toEqual([]);
    expect(estimateFault(georgia)).toBeUndefined();
    // A Texas buyer at a Florida dealer far away: Texas's rate alone.
    expect(kinds(storedCarEstimate(FAR, "75201", NOW, undefined, shipping))).toEqual([
      "price",
      "sales_tax",
    ]);
    // A dealer whose state is missing reads as not Florida.
    expect(
      available(storedCarEstimate({ ...FAR, dealerState: null }, MIAMI, NOW, undefined, shipping))
        .coverage,
    ).toBe("tax_only");
    expect(storedCarEstimate({ ...FAR, price: null }, MIAMI, NOW, undefined, shipping)).toEqual({
      available: false,
      reason: "no_price",
    });
    expect(storedCarEstimate(FAR, "30303", NOW, undefined, shipping)).toEqual({
      available: false,
      reason: "no_single_rate",
    });
  });
});

describe("the card's all-in line", () => {
  it("stands in place of the out-the-door line, to the nearest $100", () => {
    expect(storedCarCardLines(FAR, MIAMI, NOW)).toEqual(["Out the door: about $31,900 to $32,200"]);
    // $32,380 to $33,091.
    expect(storedCarCardLines(FAR, MIAMI, NOW, { shippingFromMiles: FROM })).toEqual([
      "All in, with shipping: about $32,400 to $33,100",
    ]);
    // Nearer than the setting: the out-the-door line, as before.
    expect(
      storedCarCardLines({ ...FAR, distanceMiles: 40 }, MIAMI, NOW, { shippingFromMiles: FROM }),
    ).toEqual(["Out the door: about $31,900 to $32,200"]);
    // A Georgia dealer far away keeps the two tax-only lines.
    expect(
      storedCarCardLines({ ...FAR, dealerState: "GA" }, MIAMI, NOW, { shippingFromMiles: FROM }),
    ).toEqual(["With state sales tax: about $31,800", "Local taxes and fees not included"]);
  });

  it("gives one figure when both ends round alike", () => {
    // Hamilton (2%), the plate moved, a shipping line of $500 alone: $30,000 + $1,800 + $100 +
    // $80 to $97 + $500 is $32,480 to $32,497.
    const estimate = estimateOutTheDoor(
      {
        priceDollars: 30_000,
        buyerZip: "32052",
        dealerState: "FL",
        dealerFee: { kind: "none" },
        plate: "moved",
        extras: [{ kind: "shipping", low: 500, high: 500, taxed: false }],
      },
      NOW,
    );
    expect(cardEstimateLines(estimate)).toEqual(["All in, with shipping: about $32,500"]);
  });
});

describe("the breakdown with shipping", () => {
  const facts = { carName: CAR_NAME, buyerZip: MIAMI, asOf: NOW };

  it("names the haul, labels the total as with shipping, and says what the figure assumes, word for word", () => {
    const estimate = storedCarEstimate(FAR, MIAMI, NOW, undefined, { shippingFromMiles: FROM });
    expect(breakdownText(estimate, facts)).toBe(
      [
        `What the ${CAR_NAME} would cost out the door:`,
        "Price: $30,000",
        "Florida sales tax, 6%: $1,800",
        "County surtax, 1% of the first $5,000 (Miami-Dade County): $50",
        "Title and registration: $80 to $97 if you move a plate you have, or $356 to $391 for a new plate",
        "Shipping, a typical open-carrier haul of this distance: $450 to $850",
        "Total, with shipping: $32,380 to $33,091",
        "Title and registration cover both cases, since it is not known whether you have a plate to move.",
        "Shipping is what an open-carrier haul of this distance typically costs inside Florida, from published rates: no shipper has been asked, so it is not an offer, and it is not taxed because you book and pay a shipper yourself. An enclosed carrier, a pickup truck or a lifted vehicle, a fixed pickup date, the Keys or a rural address, and the busy season cost more.",
        FULL_LEAVES_OUT,
        FULL_NOT_A_QUOTE,
      ].join("\n"),
    );
    expect(SHIPPING_TYPICAL).toBe(breakdownText(estimate, facts).split("\n")[8]);
    expect(breakdownItems(estimate, facts).map((entry) => [entry.kind, entry.label])).toEqual([
      ["price", "Price"],
      ["sales_tax", "Florida sales tax, 6%"],
      ["county_surtax", "County surtax, 1% of the first $5,000 (Miami-Dade County)"],
      ["state_fees", "Title and registration"],
      ["shipping", "Shipping, a typical open-carrier haul of this distance"],
      ["total", "Total, with shipping"],
    ]);
  });

  it("says nothing of shipping for a car nearer than the setting", () => {
    const text = breakdownText(
      storedCarEstimate({ ...FAR, distanceMiles: 20 }, MIAMI, NOW, undefined, {
        shippingFromMiles: FROM,
      }),
      facts,
    );
    expect(text).not.toMatch(/hipping/);
    expect(text).toContain("\nTotal: $31,930 to $32,241\n");
  });

  it("says nothing of shipping when the estimate assumes it but has no shipping line", () => {
    const plain = available(storedCarEstimate({ ...FAR, distanceMiles: 20 }, MIAMI, NOW));
    const odd: OutTheDoorEstimate = {
      ...plain,
      assumptions: [...plain.assumptions, "shipping_typical"],
    };
    const text = breakdownText(odd, facts);
    expect(text).not.toMatch(/hipping/);
    expect(text).toBe(breakdownText(plain, facts));
  });

  it("names a caller's own shipping line plainly, and gives it no typical-haul sentence, whatever the estimate assumes", () => {
    const own = available(
      estimateOutTheDoor(
        {
          priceDollars: 30_000,
          buyerZip: MIAMI,
          dealerState: "FL",
          dealerFee: { kind: "none" },
          extras: [{ kind: "shipping", low: 400, high: 800, taxed: false }],
        },
        NOW,
      ),
    );
    expect(own.lines.at(-1)?.source).toEqual({ from: "input" });
    const claimed: OutTheDoorEstimate = {
      ...own,
      assumptions: [...own.assumptions, "shipping_typical"],
    };
    const lines = breakdownText(claimed, facts).split("\n");
    expect(lines).toContain("Shipping: $400 to $800");
    expect(lines).toContain("Total, with shipping: $32,330 to $33,041");
    expect(lines.some((line) => line.includes("haul"))).toBe(false);
    expect(lines).not.toContain(SHIPPING_TYPICAL);
  });

  it("labels the table's line by its own source, even with the assumption missing", () => {
    const line = shippingLine(352, FROM);
    if (line === undefined) {
      throw new Error("expected a shipping line");
    }
    const estimate = estimateOutTheDoor(
      {
        priceDollars: 30_000,
        buyerZip: MIAMI,
        dealerState: "FL",
        dealerFee: { kind: "none" },
        extras: [line],
      },
      NOW,
    );
    expect(breakdownItems(estimate, facts).find((entry) => entry.kind === "shipping")?.label).toBe(
      "Shipping, a typical open-carrier haul of this distance",
    );
    // The sentence goes with the assumption, which only storedCarEstimate adds.
    expect(breakdownText(estimate, facts)).not.toContain(SHIPPING_TYPICAL);
  });

  it("words a caller's own sourced line plainly: a taxed dealer delivery is no typical haul", () => {
    // The review's case: a dealer's own delivery charge of $410, taxed, with a citation of its
    // own, and the estimate claiming shipping_typical as well. $30,000 + 6% of $30,410 ($1,825) +
    // $50 + $80 to $391 + $410: $32,365 to $32,676.
    const delivery = {
      kind: "shipping",
      low: 410,
      high: 410,
      taxed: true,
      source: {
        citation: "The dealer's own delivery charge, as its page lists it",
        readOn: "2026-11-30",
      },
    } as const;
    const own = available(
      estimateOutTheDoor(
        {
          priceDollars: 30_000,
          buyerZip: MIAMI,
          dealerState: "FL",
          dealerFee: { kind: "none" },
          extras: [delivery],
        },
        NOW,
      ),
    );
    expect(own.lines.at(-1)?.source).toEqual({ from: "table", source: delivery.source });
    const claimed: OutTheDoorEstimate = {
      ...own,
      assumptions: [...own.assumptions, "shipping_typical"],
    };
    const lines = breakdownText(claimed, facts).split("\n");
    expect(lines).toContain("Florida sales tax, 6%: $1,825");
    expect(lines).toContain("Shipping: $410");
    expect(lines).toContain("Total, with shipping: $32,365 to $32,676");
    expect(lines).not.toContain(SHIPPING_TYPICAL);
    expect(lines.some((line) => line.includes("haul") || line.includes("not taxed"))).toBe(false);
    // Only the table's own source objects count: a copy of a band's citation is not the table's.
    const band = SHIPPING_BANDS[0];
    if (band === undefined) {
      throw new Error("the table has bands");
    }
    expect(isShippingTableSource(band.cost.source)).toBe(true);
    expect(isShippingTableSource({ ...band.cost.source })).toBe(false);
    expect(isShippingTableSource(delivery.source)).toBe(false);
  });
});
