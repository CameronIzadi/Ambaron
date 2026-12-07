// The words of every finding (src/check/wording.ts), word for word, and a seeded property test
// over random readings: no finding carries a figure that is not a number, no amount that is not
// whole cents, and every finding the checks make has words.

import { describe, expect, it } from "vitest";
import { checkCarQuote } from "../src/check/quote-checks.js";
import { checkRepair } from "../src/check/repair-checks.js";
import {
  ADD_ON_CATEGORIES,
  type CarQuoteReading,
  FEE_CATEGORIES,
  FINDING_CODES,
  type Finding,
  GOVERNMENT_CATEGORIES,
  type MoneyField,
  PRICE_CATEGORIES,
  REPAIR_FEE_CATEGORIES,
  type RepairReading,
} from "../src/check/types.js";
import {
  ASK_WHICH,
  CHECK,
  dollars,
  findingWords,
  NOTE,
  percent,
  quantity,
  TITLES,
  WordingFault,
} from "../src/check/wording.js";
import { carQuote, cents, notOn, rate, repair, text } from "./check-fixtures.js";
import { WORDING_CASES } from "./check-wording-cases.js";

describe("each finding's words, word for word", () => {
  it.each(WORDING_CASES.map((entry, index) => [index, ...entry] as const))(
    "case %i",
    (_index, finding, title, sentence) => {
      const words = findingWords(finding);
      expect(words.title).toBe(title);
      expect(words.sentence).toBe(sentence);
      expect(words.severity).toBe(finding.severity === "check" ? CHECK : NOTE);
    },
  );

  it("has words, a title and at least one case for every code", () => {
    const covered = new Set(WORDING_CASES.map(([finding]) => finding.code));
    for (const code of FINDING_CODES) {
      expect(TITLES[code].length).toBeGreaterThan(3);
      expect(covered.has(code)).toBe(true);
    }
  });

  it("keeps to the register: no hedges, plain ASCII, sentence case", () => {
    for (const [finding] of WORDING_CASES) {
      const { title, sentence } = findingWords(finding);
      for (const said of [title, sentence]) {
        expect(said).not.toMatch(/not on sale|as planned|\bwould\b|\bmight\b|\bperhaps\b/i);
        expect(said).toMatch(/^[\x20-\x7e]+$/);
        expect(said[0]).toBe(said[0]?.toUpperCase());
      }
      expect(sentence.endsWith(".")).toBe(true);
    }
    expect(CHECK).toBe("Check");
    expect(NOTE).toBe("Note");
    expect(ASK_WHICH).toBe("Ask which figure is right before you agree to it.");
  });

  it("puts no label read off the page into a shared sentence", () => {
    const labelled = WORDING_CASES.filter(([finding]) => finding.words.label !== undefined);
    expect(labelled.length).toBeGreaterThan(3);
    for (const [finding] of labelled) {
      const shared = findingWords(finding, { share: true }).sentence;
      expect(shared).not.toContain(finding.words.label as string);
      expect(shared).not.toContain('"');
    }
    const tax = labelled.find(([finding]) => finding.code === "tax_does_not_match_rate");
    expect(findingWords(tax?.[0] as Finding, { share: true }).sentence).toMatch(/^The tax line /);
    const gap = labelled.find(([finding]) => finding.words.kind === "gap");
    expect(findingWords(gap?.[0] as Finding, { share: true }).sentence).toBe(
      "The $895 for GAP coverage is optional in most situations, the CFPB says. Unless the contract says it is required, you can decline it.",
    );
  });

  it("refuses a finding that lacks what its sentence needs", () => {
    const bare: Finding = {
      code: "doc_fee_above_cap",
      severity: "check",
      figures: {},
      words: {},
      source: null,
    };
    expect(() => findingWords(bare)).toThrow(WordingFault);
    const unknownField: Finding = {
      code: "fields_unreadable",
      severity: "note",
      figures: { count: 1 },
      words: { fields: "steering_wheel" },
      source: null,
    };
    expect(() => findingWords(unknownField)).toThrow(WordingFault);
  });
});

describe("figures in words", () => {
  it("writes dollars with cents only where they are not zero", () => {
    expect(dollars(129_900)).toBe("$1,299");
    expect(dollars(129_950)).toBe("$1,299.50");
    expect(dollars(5)).toBe("$0.05");
    expect(dollars(-50_000)).toBe("-$500");
    expect(() => dollars(1.5)).toThrow(RangeError);
  });

  it("writes rates and quantities without trailing zeros", () => {
    expect(percent(600)).toBe("6%");
    expect(percent(687.5)).toBe("6.875%");
    expect(percent(693.75)).toBe("6.9375%");
    expect(percent(312, 1)).toBe("3.1%");
    expect(quantity(1_500)).toBe("1.5");
    expect(quantity(2_000)).toBe("2");
    expect(quantity(333)).toBe("0.333");
  });
});

// --- The seeded property test ---------------------------------------------------------------

/** mulberry32: a small seeded generator, so a failure can be run again. */
function seeded(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)] as T;
  return { next, int, pick };
}

type Random = ReturnType<typeof seeded>;

function randomMoney(random: Random): MoneyField {
  const roll = random.next();
  if (roll < 0.15) return notOn();
  if (roll < 0.25)
    return { state: "unreadable", printed: null, amountCents: null, label: null, page: 1 };
  const amount = random.pick([
    random.int(0, 100_000_000),
    random.int(-500_000, 0),
    random.int(1, 99),
    1_000_000_000,
  ]);
  const field = cents(amount, random.next() < 0.5 ? "Line" : null);
  // Sometimes the model's amount disagrees with its printed text.
  return random.next() < 0.1 ? { ...field, amountCents: amount + 1 } : field;
}

function randomQuote(random: Random): CarQuoteReading {
  const base = carQuote();
  const lines = <C extends string>(categories: readonly C[]) =>
    Array.from({ length: random.int(0, 4) }, () => ({
      ...randomMoney(random),
      category: random.pick(categories),
    }));
  return {
    ...base,
    wholeDocument: random.next() < 0.7,
    price: lines(PRICE_CATEGORIES),
    fees: lines(FEE_CATEGORIES),
    addOns: lines(ADD_ON_CATEGORIES),
    tradeIn: {
      allowance: randomMoney(random),
      payoff: randomMoney(random),
      net: randomMoney(random),
    },
    government: lines(GOVERNMENT_CATEGORIES).map((line) => ({
      ...line,
      rate: random.next() < 0.5 ? rate(`${random.int(0, 12)}%`, 0) : rate("6.875%", 687.5),
    })),
    subtotal: randomMoney(random),
    total: randomMoney(random),
    balanceDue: randomMoney(random),
    finance: {
      downPayment: randomMoney(random),
      amountFinanced: randomMoney(random),
      apr: random.next() < 0.8 ? rate("6.9%", 690) : rate("29.99%", 2_999),
      termMonths: {
        state: "read",
        printed: String(random.int(1, 84)),
        milli: 0,
        page: 1,
      },
      monthlyPayment: randomMoney(random),
      financeCharge: randomMoney(random),
      totalOfPayments: randomMoney(random),
    },
  };
}

function randomRepair(random: Random): RepairReading {
  const base = repair();
  const count = (milli: number) => ({
    state: "read" as const,
    printed: quantity(milli),
    milli,
    page: 1,
  });
  return {
    ...base,
    wholeDocument: random.next() < 0.7,
    floridaFeeStatementPrinted: random.next() < 0.5,
    parts: Array.from({ length: random.int(0, 5) }, () => ({
      description: text("Part"),
      quantity: count(random.int(-1_000, 10_000)),
      unitPrice: randomMoney(random),
      lineTotal: randomMoney(random),
    })),
    labour: Array.from({ length: random.int(0, 3) }, () => ({
      description: text("Labour"),
      hours: count(random.int(0, 12_000)),
      rate: randomMoney(random),
      lineTotal: randomMoney(random),
    })),
    fees: Array.from({ length: random.int(0, 3) }, () => ({
      ...randomMoney(random),
      category: random.pick(REPAIR_FEE_CATEGORIES),
    })),
    partsSubtotal: randomMoney(random),
    labourSubtotal: randomMoney(random),
    subtotal: randomMoney(random),
    taxes: Array.from({ length: random.int(0, 2) }, () => ({
      ...randomMoney(random),
      category: "sales_tax" as const,
      rate: rate("6.25%", 625),
    })),
    total: randomMoney(random),
  };
}

/** Fixes the readings' generated rates and terms so each printed text matches its figure. */
function consistent<T extends CarQuoteReading | RepairReading>(reading: T): T {
  if ("finance" in reading) {
    const term = reading.finance.termMonths;
    const months = Number(term.printed);
    return {
      ...reading,
      government: reading.government.map((line) => ({
        ...line,
        rate:
          line.rate.basisPoints === 0
            ? { ...line.rate, basisPoints: Number.parseInt(line.rate.printed ?? "0", 10) * 100 }
            : line.rate,
      })),
      finance: { ...reading.finance, termMonths: { ...term, milli: months * 1000 } },
    };
  }
  return reading;
}

function holdsProperty(findings: readonly Finding[]): void {
  for (const finding of findings) {
    for (const [name, value] of Object.entries(finding.figures)) {
      expect(Number.isFinite(value), `${finding.code}.${name}`).toBe(true);
      if (/Cents$|Milli$|^count$|^termMonths$|^carsAct$|^nitrogen$/.test(name)) {
        expect(Number.isSafeInteger(value), `${finding.code}.${name}`).toBe(true);
      }
    }
    const { title, sentence } = findingWords(finding);
    expect(`${title} ${sentence}`).not.toMatch(/NaN|undefined|Infinity|null|\[object/);
  }
}

describe("a seeded property test", () => {
  const STATES = ["FL", "CA", "MI", "MN", "MO", "PA", "IN", "TX", "GA", "IL", "NY", "XX", ""];
  const ZIPS = [undefined, "33130", "32301", "40202", "00000", "abc"];
  const NOW = new Date("2026-12-06T17:00:00Z");

  it("finds no figure that is not a number and no cents that are not whole, in 400 quotes", () => {
    const random = seeded(20261206);
    for (let round = 0; round < 400; round += 1) {
      const reading = consistent(randomQuote(random));
      const findings = checkCarQuote(reading, {
        dealerState: random.pick(STATES),
        buyerZip: random.pick(ZIPS),
        asOf: NOW,
      });
      holdsProperty(findings);
    }
  });

  it("finds no figure that is not a number and no cents that are not whole, in 400 repairs", () => {
    const random = seeded(559905);
    for (let round = 0; round < 400; round += 1) {
      const reading = randomRepair(random);
      const findings = checkRepair(reading, {
        shopState: random.pick(STATES),
        condition: random.pick(["new", "used", undefined] as const),
        asOf: NOW,
      });
      holdsProperty(findings);
    }
  });

  it("makes findings in the property test, so it tests something", () => {
    const random = seeded(1);
    const seen = new Set<string>();
    for (let round = 0; round < 200; round += 1) {
      for (const finding of checkCarQuote(consistent(randomQuote(random)), {
        dealerState: random.pick(STATES),
        buyerZip: random.pick(ZIPS),
        asOf: NOW,
      })) {
        seen.add(finding.code);
      }
      for (const finding of checkRepair(randomRepair(random), {
        shopState: random.pick(STATES),
        asOf: NOW,
      })) {
        seen.add(finding.code);
      }
    }
    expect(seen.size).toBeGreaterThan(12);
  });
});
