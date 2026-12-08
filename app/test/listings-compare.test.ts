// The words of the side-by-side comparison (docs/listings.md, "The side-by-side comparison"): a
// plain function of each car's lines as its card has them, and the differences code works out.
// Every expected text below was written out by hand.

import { describe, expect, it } from "vitest";
import { cardEstimateLines } from "../src/estimate/wording.js";
import {
  COMPARISON_CLOSING,
  COMPARISON_OPENING,
  type ComparedCar,
  comparisonText,
  differenceLines,
  differenceNames,
  OUT_THE_DOOR_GAP,
} from "../src/listings/compare.js";

/** The middle dot of a card's lines, written as an escape so this file stays ASCII. */
const DOT = " \u00b7 ";

const CRV: ComparedCar = {
  year: 2022,
  make: "Honda",
  model: "CR-V",
  trim: "EX",
  number: 1,
  price: 25_480,
  miles: 31_204,
  estimateLines: ["Out the door: about $28,100 to $28,700"],
  fullEstimate: { low: 28_120, high: 28_690 },
  similarLine: "About $900 under similar cars",
  dealerName: "North Shore Honda",
  distanceMiles: 12,
  flagsLine: null,
};

const RAV4: ComparedCar = {
  year: 2023,
  make: "Toyota",
  model: "RAV4",
  trim: "XLE",
  number: 2,
  price: 26_880,
  miles: 22_004,
  estimateLines: ["Out the door: about $29,600 to $30,200"],
  fullEstimate: { low: 29_610, high: 30_180 },
  similarLine: null,
  dealerName: "Coral Way Auto",
  distanceMiles: 9.4,
  flagsLine: "Flags: former rental",
};

const CX5: ComparedCar = {
  year: 2021,
  make: "Mazda",
  model: "CX-5",
  trim: "Touring",
  number: undefined,
  price: 24_900,
  miles: 40_150,
  estimateLines: ["With state sales tax: about $26,400", "Local taxes and fees not included"],
  fullEstimate: null,
  similarLine: "In line with similar cars",
  dealerName: "Peach State Mazda",
  distanceMiles: 352,
  flagsLine: "Flags: title not stated, 104 days on the market",
};

describe("the comparison of two cars", () => {
  it("has the opening, a block for each car in the order asked, the differences and the closing", () => {
    expect(comparisonText([CRV, RAV4])).toBe(
      [
        "Side by side:",
        "",
        "1. 2022 Honda CR-V EX",
        `$25,480${DOT}31,204 miles`,
        "Out the door: about $28,100 to $28,700",
        "About $900 under similar cars",
        "North Shore Honda, 12 miles away",
        "",
        "2. 2023 Toyota RAV4 XLE",
        `$26,880${DOT}22,004 miles`,
        "Out the door: about $29,600 to $30,200",
        "Coral Way Auto, 9 miles away",
        "Flags: former rental",
        "",
        "Lowest price: the 2022 Honda CR-V EX, by $1,400.",
        "Fewest miles: the 2023 Toyota RAV4 XLE, by 9,200 miles.",
        "Newest: the 2023 Toyota RAV4 XLE.",
        "Lowest out the door: the 2022 Honda CR-V EX.",
        "",
        "These figures are from the listings and my estimates, not a recommendation or the dealers' quotes.",
      ].join("\n"),
    );
  });

  it("keeps the order asked, and the differences follow the cars, not the order", () => {
    const text = comparisonText([RAV4, CRV]);
    expect(text.indexOf("2. 2023 Toyota RAV4 XLE")).toBeLessThan(
      text.indexOf("1. 2022 Honda CR-V EX"),
    );
    expect(differenceLines([RAV4, CRV])).toEqual(differenceLines([CRV, RAV4]));
  });

  it("refuses one car and four", () => {
    expect(() => comparisonText([CRV])).toThrow(RangeError);
    expect(() => comparisonText([CRV, RAV4, CX5, { ...CRV, number: 4 }])).toThrow(RangeError);
  });
});

describe("the comparison of three cars", () => {
  it("names the lowest against the next, and leaves out the out-the-door line when one car has only tax", () => {
    expect(comparisonText([CRV, RAV4, CX5])).toBe(
      [
        "Side by side:",
        "",
        "1. 2022 Honda CR-V EX",
        `$25,480${DOT}31,204 miles`,
        "Out the door: about $28,100 to $28,700",
        "About $900 under similar cars",
        "North Shore Honda, 12 miles away",
        "",
        "2. 2023 Toyota RAV4 XLE",
        `$26,880${DOT}22,004 miles`,
        "Out the door: about $29,600 to $30,200",
        "Coral Way Auto, 9 miles away",
        "Flags: former rental",
        "",
        "2021 Mazda CX-5 Touring",
        `$24,900${DOT}40,150 miles`,
        "With state sales tax: about $26,400",
        "Local taxes and fees not included",
        "In line with similar cars",
        "Peach State Mazda, 352 miles away",
        "Flags: title not stated, 104 days on the market",
        "",
        "Lowest price: the 2021 Mazda CX-5 Touring, by $580.",
        "Fewest miles: the 2023 Toyota RAV4 XLE, by 9,200 miles.",
        "Newest: the 2023 Toyota RAV4 XLE.",
        "",
        COMPARISON_CLOSING,
      ].join("\n"),
    );
  });

  it("calls a car lowest out the door only when its high end is below every other's low end", () => {
    const third = { ...CX5, fullEstimate: { low: 30_500, high: 31_000 } };
    expect(differenceLines([CRV, RAV4, third])).toContain(
      "Lowest out the door: the 2022 Honda CR-V EX.",
    );
    // The lowest overlaps the third car: nothing is said, even though it is below the second.
    const overlapping = { ...CX5, fullEstimate: { low: 28_600, high: 29_000 } };
    expect(
      differenceLines([CRV, RAV4, overlapping]).some((line) => line.startsWith("Lowest out")),
    ).toBe(false);
  });
});

describe("each difference line at its edge", () => {
  const withPrice = (car: ComparedCar, price: number | null) => ({ ...car, price });
  const lines = (a: ComparedCar, b: ComparedCar) => differenceLines([a, b]);
  const starting = (a: ComparedCar, b: ComparedCar, start: string) =>
    lines(a, b).filter((line) => line.startsWith(start));

  it("leaves out the lowest price when the two are equal, when one has none, and when one is 0", () => {
    expect(starting(CRV, withPrice(RAV4, 25_480), "Lowest price")).toEqual([]);
    expect(starting(CRV, withPrice(RAV4, null), "Lowest price")).toEqual([]);
    expect(starting(withPrice(CRV, 0), RAV4, "Lowest price")).toEqual([]);
    expect(starting(CRV, withPrice(RAV4, 25_481), "Lowest price")).toEqual([
      "Lowest price: the 2022 Honda CR-V EX, by $1.",
    ]);
  });

  it("leaves out the fewest miles when they are equal or one is not known, and says one mile so", () => {
    expect(starting(CRV, { ...RAV4, miles: 31_204 }, "Fewest miles")).toEqual([]);
    expect(starting(CRV, { ...RAV4, miles: null }, "Fewest miles")).toEqual([]);
    expect(starting({ ...CRV, miles: 0 }, { ...RAV4, miles: 0 }, "Fewest miles")).toEqual([]);
    expect(starting(CRV, { ...RAV4, miles: 31_203 }, "Fewest miles")).toEqual([
      "Fewest miles: the 2023 Toyota RAV4 XLE, by 1 mile.",
    ]);
  });

  it("leaves out the newest when the years are the same, or when the newest year is shared", () => {
    expect(starting(CRV, { ...RAV4, year: 2022 }, "Newest")).toEqual([]);
    expect(
      differenceLines([CRV, RAV4, { ...CX5, year: 2023 }]).filter((line) =>
        line.startsWith("Newest"),
      ),
    ).toEqual([]);
  });

  it("holds the out-the-door ranges apart by $100, so the rounded lines a buyer reads never touch", () => {
    expect(OUT_THE_DOOR_GAP).toBe(100);
    // The CR-V's estimate ends at $28,650, which its card rounds to $28,700.
    const low = {
      ...CRV,
      estimateLines: ["Out the door: about $28,100 to $28,700"],
      fullEstimate: { low: 28_120, high: 28_650 },
    };
    // $99 above it, $28,749, also rounds to $28,700: the two lines touch, and nothing is said.
    const by99 = {
      ...RAV4,
      estimateLines: ["Out the door: about $28,700 to $31,000"],
      fullEstimate: { low: 28_749, high: 31_000 },
    };
    expect(comparisonText([low, by99])).toContain(
      "Out the door: about $28,100 to $28,700\nAbout $900 under similar cars",
    );
    expect(comparisonText([low, by99])).toContain("Out the door: about $28,700 to $31,000");
    expect(starting(low, by99, "Lowest out")).toEqual([]);
    // $100 above it, $28,750, rounds to $28,800: the lines are apart, and the line is written.
    const by100 = {
      ...RAV4,
      estimateLines: ["Out the door: about $28,800 to $31,000"],
      fullEstimate: { low: 28_750, high: 31_000 },
    };
    expect(starting(low, by100, "Lowest out")).toEqual([
      "Lowest out the door: the 2022 Honda CR-V EX.",
    ]);
    // The lines above are the card's own rounding of those totals.
    for (const car of [low, by99, by100]) {
      const total = car.fullEstimate;
      expect(
        cardEstimateLines({
          available: true,
          coverage: "full",
          low: total.low,
          high: total.high,
          lines: [],
          assumptions: [],
        }),
      ).toEqual(car.estimateLines);
    }
  });

  it("needs a full estimate for every car, and says nothing of ranges that overlap", () => {
    // A tax-only car, or one with no estimate, says nothing of out the door.
    expect(starting(CRV, { ...RAV4, fullEstimate: null }, "Lowest out")).toEqual([]);
    // Two that overlap say nothing either way.
    const overlapping = { ...RAV4, fullEstimate: { low: 28_500, high: 30_000 } };
    expect(starting(CRV, overlapping, "Lowest out")).toEqual([]);
  });

  it("says all in, by the same $100 rule, when any car's total counts shipping", () => {
    const far = {
      ...RAV4,
      fullEstimate: { ...RAV4.fullEstimate, withShipping: true },
    } as ComparedCar;
    // The CR-V, out the door, is lowest against the RAV4's all-in total: labelled all in.
    expect(starting(CRV, far, "Lowest")).toEqual([
      "Lowest price: the 2022 Honda CR-V EX, by $1,400.",
      "Lowest all in: the 2022 Honda CR-V EX.",
    ]);
    expect(starting(CRV, RAV4, "Lowest out")).toEqual([
      "Lowest out the door: the 2022 Honda CR-V EX.",
    ]);
    // withShipping false or left out is the out-the-door line, as before.
    const notFar = {
      ...RAV4,
      fullEstimate: { ...RAV4.fullEstimate, withShipping: false },
    } as ComparedCar;
    expect(starting(CRV, notFar, "Lowest out")).toEqual([
      "Lowest out the door: the 2022 Honda CR-V EX.",
    ]);
    // Ranges that touch say nothing, all in or not.
    const touching = { ...far, fullEstimate: { low: 28_749, high: 31_000, withShipping: true } };
    expect(starting(CRV, touching, "Lowest all")).toEqual([]);
  });

  it("names no lowest total while any car's shipping cannot be known", () => {
    const unknown = {
      ...CRV,
      fullEstimate: { low: 28_120, high: 28_690, shippingUnknown: true },
    } as ComparedCar;
    // The CR-V would be lowest by the $100 rule, all in or out the door, and is not named.
    expect(starting(unknown, RAV4, "Lowest out")).toEqual([]);
    const far = {
      ...RAV4,
      fullEstimate: { low: 29_610, high: 30_180, withShipping: true },
    } as ComparedCar;
    expect(starting(unknown, far, "Lowest all")).toEqual([]);
    // Known, or false: as before.
    const known = {
      ...CRV,
      fullEstimate: { low: 28_120, high: 28_690, shippingUnknown: false },
    } as ComparedCar;
    expect(starting(known, far, "Lowest all")).toEqual(["Lowest all in: the 2022 Honda CR-V EX."]);
  });

  it("writes no difference section when nothing is clear-cut", () => {
    const twin = { ...RAV4, year: 2022, price: 25_480, miles: 31_204, fullEstimate: null };
    expect(differenceLines([CRV, twin])).toEqual([]);
    const text = comparisonText([CRV, twin]);
    expect(text.endsWith(`Flags: former rental\n\n${COMPARISON_CLOSING}`)).toBe(true);
  });
});

describe("two cars with the same name", () => {
  const second = { ...CRV, number: 3, price: 24_080, miles: 40_000, dealerName: "Bayside Motors" };

  it("tells them apart by their numbers", () => {
    expect(differenceNames([CRV, second])).toEqual(["car 1", "car 3"]);
    expect(differenceLines([CRV, second])).toEqual([
      "Lowest price: car 3, by $1,400.",
      "Fewest miles: car 1, by 8,796 miles.",
    ]);
  });

  it("by their dealers when they carry no numbers", () => {
    const [a, b] = [
      { ...CRV, number: undefined },
      { ...second, number: undefined },
    ];
    expect(differenceNames([a, b])).toEqual([
      "the 2022 Honda CR-V EX at North Shore Honda",
      "the 2022 Honda CR-V EX at Bayside Motors",
    ]);
    expect(differenceLines([a, b])[0]).toBe(
      "Lowest price: the 2022 Honda CR-V EX at Bayside Motors, by $1,400.",
    );
  });

  it("leaves out a line whose car cannot be told apart, and keeps the others", () => {
    const [a, b] = [
      { ...CRV, number: undefined },
      { ...second, number: undefined, dealerName: " north shore honda" },
    ];
    expect(differenceNames([a, b])).toEqual([undefined, undefined]);
    expect(differenceLines([a, b, RAV4])).toEqual([
      "Fewest miles: the 2023 Toyota RAV4 XLE, by 9,200 miles.",
      "Newest: the 2023 Toyota RAV4 XLE.",
    ]);
  });

  it("names a unique car by its name beside two that share one", () => {
    expect(differenceNames([CRV, second, RAV4])).toEqual([
      "car 1",
      "car 3",
      "the 2023 Toyota RAV4 XLE",
    ]);
  });

  it("reads two names that differ only in letter case as one name", () => {
    const shouting = { ...second, trim: "Ex" };
    expect(differenceNames([CRV, shouting])).toEqual(["car 1", "car 3"]);
    expect(differenceLines([CRV, shouting])[0]).toBe("Lowest price: car 3, by $1,400.");
    const [a, b] = [
      { ...CRV, number: undefined },
      { ...shouting, number: undefined },
    ];
    expect(differenceNames([a, b])).toEqual([
      "the 2022 Honda CR-V EX at North Shore Honda",
      "the 2022 Honda CR-V Ex at Bayside Motors",
    ]);
  });

  it("names a car by its number only when no other block shows that number", () => {
    // The same number on two blocks names neither: the dealers tell them apart instead.
    const sameNumber = { ...second, number: 1 };
    expect(differenceNames([CRV, sameNumber])).toEqual([
      "the 2022 Honda CR-V EX at North Shore Honda",
      "the 2022 Honda CR-V EX at Bayside Motors",
    ]);
    // A unique car that happens to share the number does not make the number name a twin.
    expect(differenceNames([CRV, { ...second, number: 2 }, RAV4])).toEqual([
      "car 1",
      "the 2022 Honda CR-V EX at Bayside Motors",
      "the 2023 Toyota RAV4 XLE",
    ]);
    // And neither a number nor a dealer: the line about that car is left out.
    const nothing = { ...sameNumber, dealerName: "North Shore Honda" };
    expect(differenceNames([CRV, nothing])).toEqual([undefined, undefined]);
    expect(differenceLines([CRV, nothing])).toEqual([]);
  });
});

describe("each block", () => {
  it("goes without a number when the car carries none, and without the lines it has nothing for", () => {
    const bare: ComparedCar = {
      ...CRV,
      number: undefined,
      price: null,
      miles: null,
      estimateLines: [],
      fullEstimate: null,
      similarLine: null,
      dealerName: null,
      distanceMiles: 0.4,
      flagsLine: null,
    };
    const text = comparisonText([bare, RAV4]);
    expect(text.split("\n\n")[1]).toBe("2022 Honda CR-V EX\nUnder a mile away");
    const noDistance = { ...bare, dealerName: "North Shore Honda", distanceMiles: null };
    expect(comparisonText([noDistance, RAV4]).split("\n\n")[1]).toBe(
      "2022 Honda CR-V EX\nNorth Shore Honda",
    );
    const onlyMiles = { ...bare, miles: 5, trim: null };
    expect(comparisonText([onlyMiles, RAV4]).split("\n\n")[1]).toBe(
      "2022 Honda CR-V\n5 miles\nUnder a mile away",
    );
  });

  it("carries a car's flags line and none for a car without one", () => {
    const blocks = comparisonText([CRV, RAV4]).split("\n\n");
    expect(blocks[1]).not.toContain("Flags:");
    expect(blocks[2]?.endsWith("\nFlags: former rental")).toBe(true);
  });

  it("starts and ends with the fixed lines", () => {
    const text = comparisonText([CRV, RAV4]);
    expect(text.startsWith(`${COMPARISON_OPENING}\n\n`)).toBe(true);
    expect(text.endsWith(`\n\n${COMPARISON_CLOSING}`)).toBe(true);
  });
});

describe("the longest comparison", () => {
  it("stays well inside what the texting provider takes, for three cars with the longest names", () => {
    // Each name and the dealer at the desk's longest (60 and 80 characters), the largest figures it
    // keeps, two estimate lines, the longest line of flags and every difference line written.
    const long = (letter: string, number: number): ComparedCar => ({
      year: 1927 + number,
      make: letter.repeat(60),
      model: letter.repeat(60),
      trim: letter.repeat(60),
      number,
      price: 2_000_000 - number,
      miles: 2_000_000 - number * 10,
      estimateLines: [
        "With state sales tax: about $2,140,000 to $2,160,000",
        "Local taxes and fees not included",
      ],
      fullEstimate: { low: 2_100_000 + number * 100_000, high: 2_150_000 + number * 100_000 },
      similarLine: "About $1,999,900 under similar cars",
      dealerName: letter.repeat(80),
      distanceMiles: 20_000,
      flagsLine:
        "Flags: flood, fire, or hail title, 1,000 recalls on this model year, with a park warning among them, price went up $1,999,999 and 7 more",
    });
    const text = comparisonText([long("a", 97), long("b", 98), long("c", 99)]);
    expect(differenceLines([long("a", 97), long("b", 98), long("c", 99)])).toHaveLength(4);
    // Linq takes 10,000 characters in one text (MAX_BODY_LENGTH in src/channels/linq.ts).
    expect(text.length).toBeLessThanOrEqual(3_000);
  });
});
