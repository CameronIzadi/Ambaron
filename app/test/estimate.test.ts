// The seam of the out-the-door estimate (src/estimate/types.ts) and its stand-in. These pin the
// shape every estimator must give, so that the card line, long distance and the Buying Pass
// can be built against it before the real Florida table exists.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  FAKE_FEE_TABLE,
  FAKE_ONE_COUNTY_ZIP,
  FAKE_TWO_COUNTY_ZIP,
  FakeEstimator,
} from "../src/estimate/fake.js";
import {
  type DealerFee,
  estimateFault,
  type OutTheDoorEstimate,
  type OutTheDoorInput,
} from "../src/estimate/types.js";

const estimator = new FakeEstimator();

const input = (over: Partial<OutTheDoorInput> = {}): OutTheDoorInput => ({
  priceDollars: 24_000,
  buyerZip: FAKE_ONE_COUNTY_ZIP,
  dealerState: "FL",
  dealerFee: { kind: "disclosed", dollars: 999 },
  ...over,
});

function available(estimate: OutTheDoorEstimate) {
  if (!estimate.available) {
    throw new Error(`expected an estimate, got ${estimate.reason}`);
  }
  return estimate;
}

describe("the out-the-door estimate's stand-in", () => {
  it("is unavailable, with a fixed reason, outside Florida, with no price or with an unknown ZIP", () => {
    for (const dealerState of ["GA", "fl", "", "FLA"]) {
      expect(estimator.estimate(input({ dealerState }))).toEqual({
        available: false,
        reason: "not_florida",
      });
    }
    for (const priceDollars of [null, 0]) {
      expect(estimator.estimate(input({ priceDollars }))).toEqual({
        available: false,
        reason: "no_price",
      });
    }
    for (const buyerZip of ["99999", "3310", "331011", "", "constructor", "__proto__"]) {
      expect(estimator.estimate(input({ buyerZip }))).toEqual({
        available: false,
        reason: "unknown_zip",
      });
    }
    // Outside Florida is said first, whatever else is missing.
    expect(
      estimator.estimate(input({ dealerState: "GA", priceDollars: null, buyerZip: "x" })),
    ).toEqual({
      available: false,
      reason: "not_florida",
    });
    expect(estimator.estimate(input({ priceDollars: null, buyerZip: "x" }))).toEqual({
      available: false,
      reason: "no_price",
    });
  });

  it("gives totals that are the sums of its lines, low at most high, with the price first", () => {
    const fees: DealerFee[] = [
      { kind: "disclosed", dollars: 0 },
      { kind: "disclosed", dollars: 1_499 },
      { kind: "not_disclosed" },
      { kind: "none" },
    ];
    for (const priceDollars of [1, 4_999, 5_000, 5_001, 24_000, 180_000]) {
      for (const dealerFee of fees) {
        for (const plate of ["moved", "none", undefined] as const) {
          for (const buyerZip of [FAKE_ONE_COUNTY_ZIP, FAKE_TWO_COUNTY_ZIP]) {
            const estimate = estimator.estimate(
              input({
                priceDollars,
                dealerFee,
                plate,
                buyerZip,
                extras: [{ kind: "shipping", low: 400, high: 800, taxed: false }],
              }),
            );
            expect(estimateFault(estimate)).toBeUndefined();
            const made = available(estimate);
            expect(made.low).toBeLessThanOrEqual(made.high);
            expect(made.lines[0]).toEqual({
              kind: "price",
              low: priceDollars,
              high: priceDollars,
              source: { from: "listing" },
            });
          }
        }
      }
    }
  });

  it("taxes the dealer's fee and a taxed extra line, and never the state fees", () => {
    const base = available(estimator.estimate(input({ plate: "moved" })));
    const tax = (estimate: typeof base) =>
      estimate.lines.find((line) => line.kind === "sales_tax")?.low ?? -1;
    // 5% of the price and the dealer's fee, in the stand-in's made-up rate.
    expect(tax(base)).toBe(Math.round((24_000 + 999) * 0.05));
    const noFee = available(
      estimator.estimate(input({ plate: "moved", dealerFee: { kind: "none" } })),
    );
    expect(tax(noFee)).toBe(24_000 * 0.05);
    expect(noFee.lines.map((line) => line.kind)).not.toContain("dealer_fee");
    const taxedShipping = available(
      estimator.estimate(
        input({ plate: "moved", extras: [{ kind: "shipping", low: 500, high: 500, taxed: true }] }),
      ),
    );
    expect(tax(taxedShipping)).toBe(Math.round((24_000 + 999 + 500) * 0.05));
    const untaxed = available(
      estimator.estimate(
        input({
          plate: "moved",
          extras: [{ kind: "shipping", low: 500, high: 500, taxed: false }],
        }),
      ),
    );
    expect(tax(untaxed)).toBe(tax(base));
    // Changing the case of the plate moves the state fees and nothing else.
    const noPlate = available(estimator.estimate(input({ plate: "none" })));
    expect(tax(noPlate)).toBe(tax(base));
  });

  it("applies the surtax to the first part of the price only", () => {
    const surtax = (priceDollars: number) =>
      available(
        estimator.estimate(input({ priceDollars, dealerFee: { kind: "none" }, plate: "moved" })),
      ).lines.find((line) => line.kind === "county_surtax")?.high;
    const cap = FAKE_FEE_TABLE.surtaxCapDollars.value;
    expect(surtax(cap)).toBe(surtax(cap * 10));
    expect(surtax(cap - 1_000)).toBeLessThan(surtax(cap) ?? 0);
  });

  it("says what it assumed", () => {
    expect(available(estimator.estimate(input({ plate: "moved" }))).assumptions).toEqual([]);
    const assumed = available(
      estimator.estimate(
        input({ dealerFee: { kind: "not_disclosed" }, buyerZip: FAKE_TWO_COUNTY_ZIP }),
      ),
    ).assumptions;
    expect([...assumed].sort()).toEqual([
      "dealer_fee_typical",
      "plate_unknown",
      "zip_crosses_counties",
    ]);
  });

  it("carries the table's source on every line the table gave", () => {
    const made = available(estimator.estimate(input({ dealerFee: { kind: "not_disclosed" } })));
    for (const line of made.lines) {
      if (line.kind === "price") {
        expect(line.source).toEqual({ from: "listing" });
      } else {
        expect(line.source.from, line.kind).toBe("table");
        if (line.source.from === "table") {
          expect(line.source.source.citation).toMatch(/^stand-in/);
          expect(line.source.source.readOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        }
      }
    }
  });

  it("refuses amounts no listing or quote has, as a fault in the caller", () => {
    for (const priceDollars of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => estimator.estimate(input({ priceDollars }))).toThrow(RangeError);
    }
    expect(() =>
      estimator.estimate(input({ dealerFee: { kind: "disclosed", dollars: -5 } })),
    ).toThrow(RangeError);
    expect(() =>
      estimator.estimate(
        input({ extras: [{ kind: "shipping", low: 900, high: 400, taxed: false }] }),
      ),
    ).toThrow(RangeError);
  });
});

describe("what every estimate must hold", () => {
  const good = available(estimator.estimate(input()));

  it("finds nothing wrong with an unavailable estimate or a good one", () => {
    expect(estimateFault({ available: false, reason: "no_price" })).toBeUndefined();
    expect(estimateFault(good)).toBeUndefined();
  });

  it("finds totals that are not the sums, a line high below its low and a missing price", () => {
    expect(estimateFault({ ...good, low: good.low + 1 })).toBe(
      "the totals are not the sums of the lines",
    );
    expect(estimateFault({ ...good, low: good.high + 1 })).toBe(
      "the totals are not two whole amounts, low first",
    );
    expect(
      estimateFault({
        ...good,
        lines: good.lines.map((line, at) => (at === 1 ? { ...line, low: line.high + 1 } : line)),
      }),
    ).toBe("a line is not two whole amounts, low first");
    expect(estimateFault({ ...good, lines: good.lines.slice(1) })).toBe(
      "the first line is not the price",
    );
    expect(estimateFault({ ...good, lines: [...good.lines, good.lines[0] as never] })).toBe(
      "there is not exactly one price line",
    );
    expect(
      estimateFault({
        ...good,
        lines: good.lines.map((line, at) => (at === 1 ? { ...line, low: 0.5 } : line)),
      }),
    ).toBe("a line is not two whole amounts, low first");
  });
});

describe("what an estimate must hold, besides its sums", () => {
  const good = available(estimator.estimate(input()));
  const price = (low: number, high: number) =>
    good.lines.map((line) => (line.kind === "price" ? { ...line, low, high } : line));
  const totals = (lines: typeof good.lines) => ({
    low: lines.reduce((sum, line) => sum + line.low, 0),
    high: lines.reduce((sum, line) => sum + line.high, 0),
  });

  it("finds a price of nothing, as the stand-in itself calls no price", () => {
    const lines = price(0, 0);
    expect(estimateFault({ ...good, ...totals(lines), lines })).toBe("the price is not above zero");
  });

  it("finds an estimate with no sales tax line or no state fees line", () => {
    for (const kind of ["sales_tax", "state_fees"] as const) {
      const lines = good.lines.filter((line) => line.kind !== kind);
      expect(estimateFault({ ...good, ...totals(lines), lines }), kind).toBe(
        "there is no sales tax line or no state fees line",
      );
    }
    const bare = good.lines.filter((line) => line.kind === "price");
    expect(estimateFault({ ...good, ...totals(bare), lines: bare })).toBe(
      "there is no sales tax line or no state fees line",
    );
  });

  it("finds an unavailable estimate whose reason is none of the three", () => {
    for (const reason of ["", "no_dealer", "toString"]) {
      expect(estimateFault({ available: false, reason } as never), reason).toBe(
        "the reason it is unavailable is not a known one",
      );
    }
    for (const reason of ["not_florida", "no_price", "unknown_zip", "no_single_rate"] as const) {
      expect(estimateFault({ available: false, reason })).toBeUndefined();
    }
  });

  it("finds an estimate whose coverage is neither full nor tax only", () => {
    expect(good.coverage).toBe("full");
    for (const coverage of [undefined, "", "partial", "toString"]) {
      expect(estimateFault({ ...good, coverage } as never), String(coverage)).toBe(
        "the coverage is not a known one",
      );
    }
  });
});

describe("what a tax-only estimate must hold", () => {
  const price = { kind: "price", low: 30_000, high: 30_000, source: { from: "listing" } } as const;
  const tax = {
    kind: "sales_tax",
    low: 1_875,
    high: 1_875,
    source: { from: "table", source: { citation: "a test", readOn: "2026-11-29" } },
  } as const;
  type Made = Extract<OutTheDoorEstimate, { available: true }>;
  const taxOnly = (lines: Made["lines"], assumptions: Made["assumptions"] = []) =>
    ({
      available: true,
      coverage: "tax_only",
      low: lines.reduce((sum, line) => sum + line.low, 0),
      high: lines.reduce((sum, line) => sum + line.high, 0),
      lines,
      assumptions,
    }) as OutTheDoorEstimate;

  it("passes as the price and one sales tax line, with no state fees line", () => {
    expect(estimateFault(taxOnly([price, tax]))).toBeUndefined();
  });

  it("finds any other line, a missing tax line, a second one or an assumption", () => {
    const fees = { ...tax, kind: "state_fees" } as const;
    const surtax = { ...tax, kind: "county_surtax", low: 50, high: 50 } as const;
    const shipping = { kind: "shipping", low: 400, high: 800, source: { from: "input" } } as const;
    for (const lines of [
      [price],
      [price, fees],
      [price, tax, tax],
      [price, tax, fees],
      [price, tax, surtax],
      [price, tax, shipping],
      [price, surtax, tax],
    ]) {
      expect(estimateFault(taxOnly(lines as never)), lines.map((l) => l.kind).join()).toBe(
        "a tax-only estimate is not the price and one sales tax line",
      );
    }
    expect(estimateFault(taxOnly([price, tax], ["plate_unknown"] as never))).toBe(
      "a tax-only estimate assumes something",
    );
  });

  it("holds a tax-only estimate to the checks every estimate has", () => {
    const made = taxOnly([price, tax]);
    if (!made.available) {
      throw new Error("expected an estimate");
    }
    expect(estimateFault({ ...made, high: made.high + 1 })).toBe(
      "the totals are not the sums of the lines",
    );
    expect(estimateFault(taxOnly([tax, price]))).toBe("the first line is not the price");
    expect(estimateFault(taxOnly([{ ...price, low: 0, high: 0 }, tax]))).toBe(
      "the price is not above zero",
    );
    expect(
      estimateFault({ ...made, lines: [price, { ...tax, low: 1.5 }] } as OutTheDoorEstimate),
    ).toBe("a line is not two whole amounts, low first");
  });
});

describe("where the stand-in may be used", () => {
  it("is named by no file under src/ but its own: only tests and scripts use it", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? walk(path) : path.endsWith(".ts") ? [path] : [];
      });
    const naming = walk(join(root, "src"))
      .map((path) => relative(root, path).replaceAll("\\", "/"))
      .filter((name) => name !== "src/estimate/fake.ts")
      .filter((name) =>
        /estimate\/fake\.js|FakeEstimator/.test(readFileSync(join(root, name), "utf8")),
      );
    expect(naming).toEqual([]);
  });
});
