// The card a buyer reads for one stored car (docs/listings.md, "The card"). Every word is
// code's, and every figure is worked out from the stored row.

import { describe, expect, it } from "vitest";
import {
  type CardFacts,
  cardText,
  comparisonLine,
  comparisonOf,
  dropLine,
  goneCardText,
  listedPrice,
  listedWords,
  NO_PHOTOS_LINE,
  numberedCards,
  priceAndMilesLine,
} from "../src/listings/wording.js";
import { DOT } from "./listing-fixtures.js";

const NOW = new Date("2026-11-27T15:00:00.000Z");
const ZONE = "America/New_York";

/** The car of the contract's example card. */
function crv(over: Partial<CardFacts> = {}): CardFacts {
  return {
    year: 2022,
    make: "Honda",
    model: "CR-V",
    trim: "EX",
    price: 25480,
    priceWithFees: 25480,
    miles: 31204,
    similarMedian: 26380,
    similarCount: 40,
    baseExteriorColor: "Gray",
    dealerName: "North Shore Honda",
    distanceMiles: 12,
    listedAt: new Date("2026-11-25T14:00:00.000Z"),
    photoUrl: "https://content.example-cdn.test/1/2/0x0/crv-1.jpg",
    pageUrl: "https://www.example-dealer.test/inventory/used-2022-honda-cr-v",
    ...over,
  };
}

const card = (row: CardFacts, withAddress = false) =>
  cardText(row, { now: NOW, timezone: ZONE, withAddress });

describe("a car's card", () => {
  it("is laid out exactly as the contract's example", () => {
    expect(card(crv())).toBe(
      [
        "2022 Honda CR-V EX",
        `$25,480${DOT}31,204 miles`,
        "About $900 under similar cars",
        `Gray${DOT}North Shore Honda`,
        `12 miles away${DOT}listed 2 days ago`,
      ].join("\n"),
    );
  });

  it("keeps the lines of the example short, as the contract's example has them", () => {
    // The contract asks for 30 characters where the car's names allow, and its own example's
    // last line ("12 miles away, listed 2 days ago" with the dot) is 33. The example is kept.
    const lines = card(crv()).split("\n");
    for (const line of lines.slice(0, -1)) {
      expect(line.length, line).toBeLessThanOrEqual(30);
    }
    expect(lines.at(-1)?.length).toBe(33);
  });

  it("has no comparison when there is no median", () => {
    const text = card(crv({ similarMedian: null }));
    expect(text).not.toMatch(/similar cars/);
    expect(comparisonLine(crv({ similarMedian: null }))).toBeNull();
  });

  it("has no comparison over fewer than ten similar cars, or with no count or price", () => {
    expect(comparisonLine(crv({ similarCount: 9 }))).toBeNull();
    expect(comparisonLine(crv({ similarCount: 10 }))).toBe("About $900 under similar cars");
    expect(comparisonLine(crv({ similarCount: null }))).toBeNull();
    expect(comparisonLine(crv({ price: null }))).toBeNull();
  });

  it.each([
    [25480, 26380, "About $900 under similar cars"],
    [26980, 26380, "About $600 over similar cars"],
    [26530, 26380, "In line with similar cars"],
    [26181, 26380, "In line with similar cars"],
    [26180, 26380, "About $200 under similar cars"],
    [26380 + 249, 26380, "About $200 over similar cars"],
    [26380 + 251, 26380, "About $300 over similar cars"],
    [16380, 26380, "About $10,000 under similar cars"],
  ])("compares a price of %i with a median of %i", (price, median, line) => {
    expect(comparisonLine({ price, similarMedian: median, similarCount: 12 })).toBe(line);
  });

  it("reads a price of 0 as no price: no $0, no line with dealer fees, no comparison, no drop", () => {
    // A median of $29,000 over 40 cars would otherwise make "About $29,000 under similar cars".
    const free = crv({ price: 0, priceWithFees: 29_000, similarMedian: 29_000 });
    expect(card(free)).toBe(
      [
        "2022 Honda CR-V EX",
        "31,204 miles",
        `Gray${DOT}North Shore Honda`,
        `12 miles away${DOT}listed 2 days ago`,
      ].join("\n"),
    );
    expect(comparisonLine(free)).toBeNull();
    expect(comparisonOf(free)).toBeNull();
    expect(priceAndMilesLine({ price: 0, miles: null })).toBeNull();
    expect(dropLine(0, 25_480)).toBeNull();
    expect(listedPrice(0)).toBeNull();
    expect(listedPrice(null)).toBeNull();
    expect(listedPrice(1)).toBe(1);
    // A price of $1 is still a price.
    expect(card(crv({ price: 1, priceWithFees: 1, similarMedian: null }))).toContain(
      `$1${DOT}31,204 miles`,
    );
  });

  it("reads a median of 0 as no median: no comparison with similar cars", () => {
    // Not "About $25,500 over similar cars", which a median of $0 over 40 cars would make.
    const noMedian = crv({ similarMedian: 0, similarCount: 40 });
    expect(comparisonOf(noMedian)).toBeNull();
    expect(comparisonLine(noMedian)).toBeNull();
    expect(card(noMedian)).not.toContain("similar cars");
    // A median of $1 is a median.
    expect(comparisonLine(crv({ similarMedian: 1 }))).toBe("About $25,500 over similar cars");
  });

  it("adds the price with dealer fees only when it is higher", () => {
    expect(card(crv({ priceWithFees: 26279 }))).toContain(
      `$25,480${DOT}31,204 miles\n$26,279 with dealer fees`,
    );
    expect(card(crv({ priceWithFees: 25000 }))).not.toContain("dealer fees");
    expect(card(crv({ priceWithFees: null }))).not.toContain("dealer fees");
  });

  it("ends with the no-photos line when rule 10 gave it no photo", () => {
    const text = card(crv({ photoUrl: null }));
    expect(text.split("\n").at(-1)).toBe(NO_PHOTOS_LINE);
    expect(NO_PHOTOS_LINE).toBe("No photos from the dealer yet");
    expect(card(crv())).not.toContain(NO_PHOTOS_LINE);
  });

  it("says the dealer has no photos only when the dealer has fewer than PHOTOS_MIN_FOR_REAL", () => {
    const withThreshold = (row: CardFacts) =>
      cardText(row, { now: NOW, timezone: ZONE, withAddress: false, photosMinForReal: 4 });
    // A real set, none of it in a type that can be sent: no line, and nothing in its place.
    const realSet = withThreshold(crv({ photoUrl: null, photoCount: 12 }));
    expect(realSet).not.toContain(NO_PHOTOS_LINE);
    expect(realSet.split("\n").at(-1)).toBe(`12 miles away${DOT}listed 2 days ago`);
    expect(withThreshold(crv({ photoUrl: null, photoCount: 4 }))).not.toContain(NO_PHOTOS_LINE);
    // Under the threshold the line is there, as it always was.
    expect(
      withThreshold(crv({ photoUrl: null, photoCount: 1 }))
        .split("\n")
        .at(-1),
    ).toBe(NO_PHOTOS_LINE);
    expect(
      withThreshold(crv({ photoUrl: null, photoCount: 3 }))
        .split("\n")
        .at(-1),
    ).toBe(NO_PHOTOS_LINE);
    // A caller that gives neither the count nor the threshold gets what it always got.
    expect(
      card(crv({ photoUrl: null, photoCount: 12 }))
        .split("\n")
        .at(-1),
    ).toBe(NO_PHOTOS_LINE);
    expect(
      withThreshold(crv({ photoUrl: null }))
        .split("\n")
        .at(-1),
    ).toBe(NO_PHOTOS_LINE);
  });

  it("puts the page address on a line of its own only when asked", () => {
    const row = crv();
    expect(card(row, true).split("\n")).toContain(row.pageUrl);
    expect(card(row, false)).not.toContain("https://");
    expect(card(crv({ pageUrl: null }), true)).not.toContain("https://");
  });

  it("leaves out lines that have nothing to say", () => {
    const bare = crv({
      trim: null,
      price: null,
      priceWithFees: null,
      miles: null,
      baseExteriorColor: null,
      dealerName: null,
      distanceMiles: null,
      listedAt: null,
    });
    expect(card(bare)).toBe("2022 Honda CR-V");
    expect(card(crv({ price: null }))).toContain("\n31,204 miles\n");
    expect(card(crv({ baseExteriorColor: null }))).toContain("\nNorth Shore Honda\n");
    expect(card(crv({ distanceMiles: null }))).toContain("\nListed 2 days ago");
    expect(card(crv({ listedAt: null }))).toMatch(/\n12 miles away$/);
  });

  it("says one mile and under a mile", () => {
    expect(card(crv({ distanceMiles: 1 }))).toContain(`\n1 mile away${DOT}`);
    expect(card(crv({ distanceMiles: 0.3 }))).toContain(`Under a mile away${DOT}`);
    expect(card(crv({ miles: 1 }))).toContain(`$25,480${DOT}1 mile\n`);
  });
});

describe("when a car was listed, on the buyer's clock", () => {
  it.each([
    ["2026-11-27T14:00:00.000Z", "listed today"],
    ["2026-11-27T05:30:00.000Z", "listed today"],
    // Before midnight in New York, though after midnight in UTC: yesterday on the buyer's clock.
    ["2026-11-27T04:30:00.000Z", "listed yesterday"],
    ["2026-11-25T23:00:00.000Z", "listed 2 days ago"],
    ["2026-11-01T12:00:00.000Z", "listed 26 days ago"],
    ["2026-11-28T12:00:00.000Z", "listed today"],
  ])("reads %s as %s", (at, words) => {
    expect(listedWords(new Date(at), NOW, ZONE)).toBe(words);
  });

  it("follows the buyer's own timezone", () => {
    const at = new Date("2026-11-27T04:30:00.000Z");
    expect(listedWords(at, NOW, "UTC")).toBe("listed today");
    expect(listedWords(at, NOW, "America/Los_Angeles")).toBe("listed yesterday");
    // A timezone that cannot be read falls back to New York.
    expect(listedWords(at, NOW, "Not/AZone")).toBe("listed yesterday");
  });
});

describe("a list of cards", () => {
  it("is numbered from the number given", () => {
    const cards = numberedCards([crv(), crv({ model: "Pilot", trim: null })], {
      now: NOW,
      timezone: ZONE,
      withAddress: false,
      firstNumber: 4,
    });
    expect(cards.map((text) => text.split("\n")[0])).toEqual([
      "4. 2022 Honda CR-V EX",
      "5. 2022 Honda Pilot",
    ]);
  });

  it("is not numbered when no number is given", () => {
    const [only] = numberedCards([crv()], { now: NOW, timezone: ZONE, withAddress: false });
    expect(only?.split("\n")[0]).toBe("2022 Honda CR-V EX");
  });
});

describe("the card of a car no longer listed", () => {
  it("is one line naming the car and the dealer", () => {
    expect(goneCardText(crv())).toBe(
      "2022 Honda CR-V EX at North Shore Honda is no longer listed.",
    );
    expect(goneCardText(crv({ dealerName: null }))).toBe("2022 Honda CR-V EX is no longer listed.");
  });
});
