// The red flags as a plain function (docs/listings.md, "Red flags"): each flag at its
// threshold, just under and just over, the order, the cap on a card's line, and the two about
// the dealer's fee for a Florida dealer only.

import { describe, expect, it } from "vitest";
import { FLORIDA_TYPICAL_DEALER_FEE } from "../src/estimate/florida.js";
import {
  FLAG_CODES,
  type FlagFacts,
  type FlagSettings,
  flagsForModel,
  flagsLine,
  type RedFlag,
  redFlags,
} from "../src/listings/flags.js";
import { comparisonLine } from "../src/listings/wording.js";

const NOW = new Date("2026-11-29T15:00:00Z");
const SETTINGS: FlagSettings = {
  FLAG_PRICE_UNDER_PERCENT: 20,
  FLAG_PRICE_UP_MIN_DOLLARS: 250,
  FLAG_DAYS_ON_MARKET: 90,
  FLAG_RECALLS: "park_warning",
};
/** The same thresholds, with a recall flag whenever any recall is listed. */
const LISTED: FlagSettings = { ...SETTINGS, FLAG_RECALLS: "listed" };

/** A car that carries no flag: a clean title, personal use, a Florida dealer that charges no fee. */
function clean(over: Partial<FlagFacts> = {}): FlagFacts {
  return {
    titleStatus: "clean",
    previousUse: "personal",
    recallCount: null,
    recallPark: null,
    price: 25_000,
    // None, so that a test that changes the price does not make a fee of the difference.
    priceWithFees: null,
    estimatedDealerFees: null,
    feeDisclosure: "no_dealer_fees",
    similarMedian: 25_000,
    similarCount: 20,
    shownPrice: null,
    daysOnMarket: 10,
    dealerState: "FL",
    ...over,
  };
}

const codes = (car: FlagFacts, settings = SETTINGS, at = NOW) =>
  redFlags(car, settings, at).map((flag) => flag.code);
const words = (car: FlagFacts, settings = SETTINGS, at = NOW) =>
  redFlags(car, settings, at).map((flag) => flag.words);

describe("a car with nothing to flag", () => {
  it("has no flags and no line", () => {
    expect(redFlags(clean(), SETTINGS, NOW)).toEqual([]);
    expect(flagsLine(redFlags(clean(), SETTINGS, NOW))).toBeNull();
  });

  it("has none from null fields either", () => {
    const empty: FlagFacts = {
      titleStatus: null,
      previousUse: null,
      recallCount: null,
      recallPark: null,
      price: null,
      priceWithFees: null,
      estimatedDealerFees: null,
      feeDisclosure: null,
      similarMedian: null,
      similarCount: null,
      shownPrice: null,
      daysOnMarket: null,
      dealerState: null,
    };
    expect(redFlags(empty, SETTINGS, NOW)).toEqual([]);
  });
});

describe("the title", () => {
  it.each([
    ["salvage", "salvage title"],
    ["rebuilt", "rebuilt title"],
    ["lemon", "lemon-law title"],
    ["flood_fire_hail", "flood, fire, or hail title"],
    ["odometer", "odometer-brand title"],
    ["branded", "branded title"],
  ])("flags a %s title as %s, in any case and with spaces around it", (value, said) => {
    for (const written of [value, value.toUpperCase(), `  ${value} `]) {
      expect(redFlags(clean({ titleStatus: written }), SETTINGS, NOW)).toEqual([
        { code: "title_branded", words: said },
      ]);
    }
  });

  it("reads a word with spaces or hyphens for its underscores as the same word, as the desk stores it", () => {
    for (const written of [
      "flood fire hail",
      "FLOOD FIRE HAIL",
      "flood-fire-hail",
      "flood  fire_hail",
    ]) {
      expect(words(clean({ titleStatus: written })), written).toEqual([
        "flood, fire, or hail title",
      ]);
    }
    expect(words(clean({ previousUse: "Rental " }))).toEqual(["former rental"]);
  });

  it("flags an unknown title as not stated, and a clean or missing one not at all", () => {
    expect(words(clean({ titleStatus: "unknown" }))).toEqual(["title not stated"]);
    expect(words(clean({ titleStatus: " Unknown" }))).toEqual(["title not stated"]);
    expect(codes(clean({ titleStatus: "clean" }))).toEqual([]);
    expect(codes(clean({ titleStatus: null }))).toEqual([]);
    expect(codes(clean({ titleStatus: "" }))).toEqual([]);
    // A word the provider does not document is no flag: nothing is guessed from it.
    expect(codes(clean({ titleStatus: "salvaged" }))).toEqual([]);
  });
});

describe("recalls", () => {
  it("flags them by default only when a park warning is among them, worded on the model year", () => {
    expect(words(clean({ recallCount: 3, recallPark: true }))).toEqual([
      "3 recalls on this model year, with a park warning among them",
    ]);
    expect(words(clean({ recallCount: 1, recallPark: true }))).toEqual([
      "1 recall on this model year, with a park warning",
    ]);
    // Recalls listed with no warning, or none known, are no flag under park_warning.
    for (const recallPark of [false, null]) {
      for (const recallCount of [1, 3, 1_000]) {
        expect(codes(clean({ recallCount, recallPark })), `${recallCount} ${recallPark}`).toEqual(
          [],
        );
      }
    }
  });

  it("flags any listed recall under FLAG_RECALLS=listed, with the same words", () => {
    expect(words(clean({ recallCount: 3, recallPark: false }), LISTED)).toEqual([
      "3 recalls on this model year",
    ]);
    expect(words(clean({ recallCount: 1, recallPark: false }), LISTED)).toEqual([
      "1 recall on this model year",
    ]);
    expect(words(clean({ recallCount: 3, recallPark: true }), LISTED)).toEqual([
      "3 recalls on this model year, with a park warning among them",
    ]);
    expect(words(clean({ recallCount: 1, recallPark: true }), LISTED)).toEqual([
      "1 recall on this model year, with a park warning",
    ]);
    expect(words(clean({ recallCount: 1_000, recallPark: null }), LISTED)).toEqual([
      "1,000 recalls on this model year",
    ]);
  });

  it("says nothing at all from a null or a zero count, a park warning without a count among them", () => {
    for (const settings of [SETTINGS, LISTED]) {
      for (const recallCount of [null, 0]) {
        for (const recallPark of [null, false, true]) {
          const flags = redFlags(clean({ recallCount, recallPark }), settings, NOW);
          expect(flags, `${recallCount} ${recallPark}`).toEqual([]);
        }
      }
    }
  });

  it("never says that there are no recalls, whatever the fields", () => {
    for (const settings of [SETTINGS, LISTED]) {
      for (const recallCount of [null, 0, 1, 2]) {
        for (const recallPark of [null, false, true]) {
          const line = flagsLine(redFlags(clean({ recallCount, recallPark }), settings, NOW)) ?? "";
          expect(line).not.toMatch(/\bno recalls?\b|recall-free|no open|none open|clear|safe/i);
          expect(line).not.toMatch(/\bthis car has\b/i);
        }
      }
    }
  });
});

describe("rental and fleet use", () => {
  it("flags each in any case, and nothing else", () => {
    expect(redFlags(clean({ previousUse: "rental" }), SETTINGS, NOW)).toEqual([
      { code: "rental", words: "former rental" },
    ]);
    expect(redFlags(clean({ previousUse: " Fleet " }), SETTINGS, NOW)).toEqual([
      { code: "fleet", words: "former fleet car" },
    ]);
    for (const previousUse of ["personal", "lease", "taxi", null, ""]) {
      expect(codes(clean({ previousUse })), String(previousUse)).toEqual([]);
    }
  });
});

describe("a price far under similar cars", () => {
  it("is flagged at 20% under the median and over, not just under it", () => {
    // 20% of $25,000 is $5,000.
    expect(words(clean({ price: 20_000 }))).toEqual(["priced far under similar cars"]);
    expect(codes(clean({ price: 19_999 }))).toEqual(["price_far_under"]);
    expect(codes(clean({ price: 20_001 }))).toEqual([]);
    expect(codes(clean({ price: 30_000 }))).toEqual([]);
  });

  it('holds only where the card\'s own comparison line says under, never beside "In line"', () => {
    // $796 against $995 is 20% under, and inside the line's $200 band: "In line with similar cars".
    const inLine = clean({ price: 796, similarMedian: 995, similarCount: 10 });
    expect(comparisonLine(inLine)).toBe("In line with similar cars");
    expect(codes(inLine)).toEqual([]);
    // $795 is $200 under, so the line says under, and 20% under holds as well.
    const under = clean({ price: 795, similarMedian: 995, similarCount: 10 });
    expect(comparisonLine(under)).toBe("About $200 under similar cars");
    expect(codes(under)).toEqual(["price_far_under"]);
    // Under on the line but not by 20%: no flag.
    const near = clean({ price: 24_000, similarMedian: 25_000, similarCount: 10 });
    expect(comparisonLine(near)).toBe("About $1,000 under similar cars");
    expect(codes(near)).toEqual([]);
  });

  it("follows the setting", () => {
    const half = { ...SETTINGS, FLAG_PRICE_UNDER_PERCENT: 50 };
    expect(codes(clean({ price: 12_500 }), half)).toEqual(["price_far_under"]);
    expect(codes(clean({ price: 12_501 }), half)).toEqual([]);
  });

  it("needs a comparison the card would show: ten similar cars and both figures", () => {
    expect(codes(clean({ price: 10_000, similarCount: 9 }))).toEqual([]);
    expect(codes(clean({ price: 10_000, similarCount: 10 }))).toEqual(["price_far_under"]);
    expect(codes(clean({ price: 10_000, similarCount: null }))).toEqual([]);
    expect(codes(clean({ price: 10_000, similarMedian: null }))).toEqual([]);
    expect(codes(clean({ price: null }))).toEqual([]);
    // A price of 0 is no price, as the estimate reads it.
    expect(codes(clean({ price: 0 }))).toEqual([]);
  });
});

describe("a price that went up", () => {
  it("is flagged only for a car shown before, at $250 over and more", () => {
    expect(words(clean({ shownPrice: 24_750 }))).toEqual(["price went up $250"]);
    expect(words(clean({ shownPrice: 24_600 }))).toEqual(["price went up $400"]);
    expect(codes(clean({ shownPrice: 24_751 }))).toEqual([]);
    expect(codes(clean({ shownPrice: 25_000 }))).toEqual([]);
    expect(codes(clean({ shownPrice: 26_000 }))).toEqual([]);
    expect(codes(clean({ shownPrice: null }))).toEqual([]);
    expect(codes(clean({ shownPrice: 20_000, price: null }))).toEqual([]);
  });

  it("is not flagged from a price or a settled price of 0, which is no price", () => {
    // A car shown while it had no price stores a shown_price of 0: the whole price is no rise.
    expect(codes(clean({ shownPrice: 0, price: 25_000 }))).toEqual([]);
    expect(codes(clean({ shownPrice: null, price: 25_000 }))).toEqual([]);
    // And a price now of 0 is no price either.
    expect(codes(clean({ shownPrice: 0, price: 0 }))).toEqual([]);
    expect(codes(clean({ shownPrice: 25_000, price: 0 }))).toEqual([]);
    // A settled price of $1 is a price, and a rise from it is one.
    expect(words(clean({ shownPrice: 1, price: 251, similarMedian: null }))).toEqual([
      "price went up $250",
    ]);
  });

  it("writes the difference as a card writes dollars", () => {
    expect(words(clean({ price: 31_250, shownPrice: 25_000, similarMedian: null }))).toEqual([
      "price went up $6,250",
    ]);
  });
});

describe("a long time on the market", () => {
  it("is flagged at 90 days and over, not just under", () => {
    expect(words(clean({ daysOnMarket: 90 }))).toEqual(["90 days on the market"]);
    expect(words(clean({ daysOnMarket: 97 }))).toEqual(["97 days on the market"]);
    expect(codes(clean({ daysOnMarket: 89 }))).toEqual([]);
    expect(codes(clean({ daysOnMarket: null }))).toEqual([]);
  });

  it("follows the setting, and says one day as one", () => {
    expect(words(clean({ daysOnMarket: 1 }), { ...SETTINGS, FLAG_DAYS_ON_MARKET: 1 })).toEqual([
      "1 day on the market",
    ]);
    expect(words(clean({ daysOnMarket: 1_200 }))).toEqual(["1,200 days on the market"]);
  });
});

describe("the dealer's fee, in Florida only", () => {
  const HIGH = FLORIDA_TYPICAL_DEALER_FEE.value.high;

  it("takes the high end of the typical range from the table in force", () => {
    expect(HIGH).toBe(1_300);
  });

  it("flags a disclosed fee above the typical range's high end, and not one at it", () => {
    const at = (fee: number) =>
      clean({ priceWithFees: 25_000 + fee, feeDisclosure: "itemized" as const });
    expect(words(at(HIGH + 1))).toEqual(["dealer fee above the usual range"]);
    expect(codes(at(HIGH))).toEqual([]);
    expect(codes(at(HIGH - 1))).toEqual([]);
    // The dealer's own estimate counts as disclosed, as the out-the-door estimate reads it.
    expect(codes(clean({ feeDisclosure: "added", estimatedDealerFees: 1_301 }))).toEqual([
      "fee_above_typical",
    ]);
    expect(codes(clean({ feeDisclosure: "added", estimatedDealerFees: 1_299 }))).toEqual([]);
  });

  it("flags a fee that is not disclosed, and not one of none", () => {
    for (const feeDisclosure of ["not_disclosed", "added", null, "Itemized"]) {
      expect(words(clean({ feeDisclosure })), String(feeDisclosure)).toEqual([
        "dealer fee not listed",
      ]);
    }
    expect(codes(clean({ feeDisclosure: "included" }))).toEqual([]);
    expect(codes(clean({ feeDisclosure: "no_dealer_fees" }))).toEqual([]);
  });

  it("reads Florida as the estimate does, and flags neither for a dealer elsewhere", () => {
    for (const dealerState of ["FL", "fl", " Florida ", "FLORIDA"]) {
      expect(codes(clean({ dealerState, feeDisclosure: "not_disclosed" })), dealerState).toEqual([
        "fee_not_listed",
      ]);
    }
    for (const dealerState of ["GA", "Fla", "", null]) {
      expect(
        codes(clean({ dealerState, feeDisclosure: "not_disclosed" })),
        String(dealerState),
      ).toEqual([]);
      expect(
        codes(clean({ dealerState, priceWithFees: 30_000, feeDisclosure: "itemized" })),
        String(dealerState),
      ).toEqual([]);
    }
  });
});

describe("the order and the line", () => {
  const everything = clean({
    titleStatus: "salvage",
    recallCount: 2,
    recallPark: true,
    previousUse: "rental",
    price: 15_000,
    priceWithFees: 15_000,
    shownPrice: 14_000,
    daysOnMarket: 120,
    feeDisclosure: "not_disclosed",
  });

  it("lists the flags in the fixed order", () => {
    expect(codes(everything)).toEqual([
      "title_branded",
      "recalls_listed",
      "rental",
      "price_far_under",
      "price_up",
      "long_listed",
      "fee_not_listed",
    ]);
    // Every code in the order the list gives.
    const order = codes(everything).map((code) => FLAG_CODES.indexOf(code));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("names one, three, and three and how many more", () => {
    const flag = (code: RedFlag["code"], said: string): RedFlag => ({ code, words: said });
    const five = [
      flag("rental", "former rental"),
      flag("long_listed", "97 days on the market"),
      flag("fee_not_listed", "dealer fee not listed"),
      flag("price_up", "price went up $400"),
      flag("title_unknown", "title not stated"),
    ];
    expect(flagsLine(five.slice(0, 1))).toBe("Flags: former rental");
    expect(flagsLine(five.slice(0, 2))).toBe("Flags: former rental, 97 days on the market");
    expect(flagsLine(five.slice(0, 3))).toBe(
      "Flags: former rental, 97 days on the market, dealer fee not listed",
    );
    expect(flagsLine(five.slice(0, 4))).toBe(
      "Flags: former rental, 97 days on the market, dealer fee not listed and 1 more",
    );
    expect(flagsLine(five)).toBe(
      "Flags: former rental, 97 days on the market, dealer fee not listed and 2 more",
    );
    expect(flagsLine([])).toBeNull();
  });

  it("gives the model each flag's code and words, and nothing else", () => {
    expect(flagsForModel(redFlags(everything, SETTINGS, NOW)).slice(0, 2)).toEqual([
      { code: "title_branded", words: "salvage title" },
      {
        code: "recalls_listed",
        words: "2 recalls on this model year, with a park warning among them",
      },
    ]);
  });

  it("works the same at any instant for every flag but the fee's table", () => {
    const later = new Date("2027-06-01T12:00:00Z");
    expect(redFlags(everything, SETTINGS, later)).toEqual(redFlags(everything, SETTINGS, NOW));
  });
});
