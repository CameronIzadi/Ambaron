// The checks of a car quote (src/check/quote-checks.ts), on worked examples: each finding from
// a quote changed in the one way it is about, and none from figures that cannot be read.

import { describe, expect, it } from "vitest";
import { checkCarQuote, taxCents } from "../src/check/quote-checks.js";
import type { CarQuoteReading, Finding, FindingCode } from "../src/check/types.js";
import { blurred, carQuote, cents, noNumber, noRate, notOn, rate } from "./check-fixtures.js";

const NOW = new Date("2026-12-06T17:00:00Z");
const MIAMI = "33130";

// Null is no ZIP code: undefined would take the default.
const run = (reading: CarQuoteReading, dealerState = "FL", buyerZip: string | null = MIAMI) =>
  checkCarQuote(reading, { dealerState, buyerZip: buyerZip ?? undefined, asOf: NOW });

const codes = (findings: readonly Finding[]) => findings.map((item) => item.code);

/** The quote's finance block with nothing on the page. */
const noFinance = (quote: CarQuoteReading): CarQuoteReading["finance"] => ({
  ...quote.finance,
  downPayment: notOn(),
  amountFinanced: notOn(),
  apr: noRate(),
  termMonths: noNumber(),
  monthlyPayment: notOn(),
});

const one = (findings: readonly Finding[], code: FindingCode): Finding => {
  const found = findings.filter((item) => item.code === code);
  expect(found).toHaveLength(1);
  return found[0] as Finding;
};

describe("a consistent Florida quote", () => {
  it("gives notes only: the dealer's fees beside the typical range, and the add-on", () => {
    const findings = run(carQuote());
    expect(codes(findings)).toEqual(["doc_fee_against_typical", "add_ons_found"]);
    expect(one(findings, "doc_fee_against_typical").figures).toEqual({
      dealerFeesCents: 99_900,
      typicalLowCents: 100_000,
      typicalHighCents: 130_000,
    });
    expect(one(findings, "add_ons_found").figures).toEqual({ count: 1, totalCents: 50_000 });
  });
});

describe("arithmetic", () => {
  it("finds a total $50 off the lines", () => {
    const findings = run(carQuote({ total: cents(3_378_894) }));
    expect(one(findings, "total_does_not_add_up").figures).toEqual({
      printedCents: 3_378_894,
      linesCents: 3_373_894,
      differenceCents: 5_000,
    });
    expect(findings[0]?.severity).toBe("check");
  });

  it("allows $1 a line of rounding", () => {
    // Six lines are summed, so up to $6 is rounding.
    expect(codes(run(carQuote({ total: cents(3_374_494) })))).not.toContain(
      "total_does_not_add_up",
    );
  });

  it("finds a subtotal that no plain grouping of the lines gives", () => {
    const findings = run(carQuote({ subtotal: cents(3_200_000) }));
    expect(one(findings, "lines_do_not_add_up").figures).toEqual({
      printedCents: 3_200_000,
      linesCents: 3_149_900,
      differenceCents: 50_100,
    });
  });

  it("takes a total printed before the trade-in or after it", () => {
    const tradeIn = { allowance: cents(1_000_000), payoff: notOn(), net: notOn() };
    // The tax falls with the trade-in: 6% of $21,499 and the surtax.
    const government = [
      { ...cents(128_994), category: "sales_tax" as const, rate: rate("6%", 600) },
      { ...cents(5_000), category: "local_tax" as const, rate: rate("1%", 100) },
      { ...cents(30_000), category: "registration" as const, rate: rate("0%", 0) },
    ];
    const after = carQuote({ tradeIn, government, total: cents(2_313_894) });
    const before = carQuote({ tradeIn, government, total: cents(3_313_894) });
    for (const reading of [after, before]) {
      const findings = run({
        ...reading,
        finance: { ...reading.finance, amountFinanced: cents(1_813_894) },
        balanceDue: notOn(),
      });
      expect(codes(findings)).not.toContain("total_does_not_add_up");
      expect(codes(findings)).not.toContain("florida_tax_differs");
    }
  });

  it("finds an amount financed that is not the total less the down payment", () => {
    const quote = carQuote();
    const findings = run({
      ...quote,
      finance: { ...quote.finance, amountFinanced: cents(2_973_894), monthlyPayment: notOn() },
    });
    expect(one(findings, "amount_financed_does_not_add_up").figures).toEqual({
      amountFinancedCents: 2_973_894,
      expectedCents: 2_873_894,
      differenceCents: 100_000,
    });
  });

  it("makes no sum check on a photo that does not show the whole document", () => {
    const findings = run(carQuote({ wholeDocument: false, total: cents(3_378_894) }));
    expect(codes(findings)).not.toContain("total_does_not_add_up");
  });

  it("finds a tax line above its own rate of everything before tax", () => {
    const quote = carQuote();
    const government = [
      { ...cents(500_000, "Sales Tax"), category: "sales_tax" as const, rate: rate("6%", 600) },
      ...quote.government.slice(1),
    ];
    const findings = run({ ...quote, government }, "GA", null);
    const item = one(findings, "tax_does_not_match_rate");
    // The total less the taxes: $33,738.94 - $5,000 - $50 is $28,688.94; 6% of it is $1,721.34.
    expect(item.figures).toEqual({
      taxCents: 500_000,
      rateBp: 600,
      baseCents: 2_868_894,
      mostCents: 172_134,
    });
    expect(item.words).toEqual({ label: "Sales Tax" });
  });

  it("adds a rebate back to the base, since Florida taxes the price before it", () => {
    // $20,000 less a $2,000 rebate plus 6% of $20,000: the total is $19,200 and the tax right.
    const quote = carQuote({
      price: [
        { ...cents(2_000_000, "Selling Price"), category: "selling_price" },
        { ...cents(200_000, "Factory Rebate"), category: "manufacturer_rebate" },
      ],
      fees: [],
      addOns: [],
      government: [
        { ...cents(120_000, "Sales Tax"), category: "sales_tax", rate: rate("6%", 600) },
      ],
      subtotal: notOn(),
      total: cents(1_920_000, "Total"),
    });
    const findings = run({ ...quote, finance: noFinance(quote) }, "GA", null);
    expect(codes(findings)).not.toContain("tax_does_not_match_rate");
  });

  it("multiplies at a rate's full printed precision", () => {
    expect(taxCents(8_000_000, 806.24)).toBe(644_992);
    const quote = carQuote({
      price: [{ ...cents(8_000_000, "Selling Price"), category: "selling_price" }],
      fees: [],
      addOns: [],
      government: [
        { ...cents(644_992, "Sales Tax"), category: "sales_tax", rate: rate("8.0624%", 806.24) },
      ],
      subtotal: notOn(),
      total: cents(8_644_992, "Total"),
    });
    const findings = run({ ...quote, finance: noFinance(quote) }, "GA", null);
    expect(codes(findings)).not.toContain("tax_does_not_match_rate");
  });
});

describe("the payment", () => {
  it("finds a payment that does not match its terms", () => {
    const quote = carQuote();
    const findings = run({
      ...quote,
      finance: { ...quote.finance, monthlyPayment: cents(59_900) },
    });
    const item = one(findings, "payment_does_not_match_terms");
    expect(item.figures).toMatchObject({
      paymentCents: 59_900,
      computedCents: 56_771,
      aprBp: 690,
      termMonths: 60,
      amountFinancedCents: 2_873_894,
    });
    expect(item.figures.impliedAprBp).toBeGreaterThan(890);
  });

  it("does not check a balloon loan's payment against level payments", () => {
    // $30,000 at 0%: 59 payments of $250 and a last one of $15,250 come to $30,000 exactly.
    const quote = carQuote();
    const findings = run({
      ...quote,
      finance: {
        ...quote.finance,
        amountFinanced: cents(3_000_000),
        apr: rate("0%", 0),
        monthlyPayment: cents(25_000),
        financeCharge: cents(0),
        totalOfPayments: cents(3_000_000),
      },
    });
    expect(codes(findings)).not.toContain("payment_does_not_match_terms");
    const item = one(findings, "payment_not_checkable");
    expect(item.figures).toEqual({
      paymentCents: 25_000,
      termMonths: 60,
      totalOfPaymentsCents: 3_000_000,
    });
    expect(item.words).toEqual({ reason: "schedule" });
  });

  it("calls out a low payment only when the total of payments shows them level", () => {
    const quote = carQuote();
    const low = { ...quote.finance, monthlyPayment: cents(53_000) };
    expect(codes(run({ ...quote, finance: low }))).not.toContain("payment_does_not_match_terms");
    const level = { ...low, totalOfPayments: cents(53_000 * 60) };
    expect(codes(run({ ...quote, finance: level }))).toContain("payment_does_not_match_terms");
  });

  it("says a payment cannot be checked when its terms are not on the page", () => {
    const quote = carQuote();
    const findings = run({
      ...quote,
      finance: { ...quote.finance, termMonths: noNumber() },
    });
    expect(one(findings, "payment_not_checkable").figures).toEqual({ paymentCents: 56_771 });
  });

  it("says nothing of the payment when a term is unreadable, except that it is", () => {
    const quote = carQuote();
    const findings = run({
      ...quote,
      finance: {
        ...quote.finance,
        termMonths: { state: "unreadable", printed: null, milli: null, page: 1 },
      },
    });
    expect(codes(findings)).not.toContain("payment_not_checkable");
    expect(codes(findings)).not.toContain("payment_does_not_match_terms");
    expect(one(findings, "fields_unreadable").words).toEqual({ fields: "term" });
  });

  it("finds a finance charge more than $10 from the total of payments less the amount financed", () => {
    const quote = carQuote();
    const finance = {
      ...quote.finance,
      totalOfPayments: cents(3_406_260),
      financeCharge: cents(530_000),
    };
    const findings = run({ ...quote, finance });
    expect(one(findings, "finance_charge_does_not_match").figures).toEqual({
      financeChargeCents: 530_000,
      expectedCents: 532_366,
      differenceCents: -2_366,
    });
    const close = { ...finance, financeCharge: cents(532_000) };
    expect(codes(run({ ...quote, finance: close }))).not.toContain("finance_charge_does_not_match");
  });
});

describe("Florida's tax", () => {
  it("finds tax above 6% and the surtax on everything printed", () => {
    const quote = carQuote();
    const government = [
      { ...cents(220_493, "Sales Tax"), category: "sales_tax" as const, rate: rate("7%", 700) },
      ...quote.government.slice(1),
    ];
    const findings = run({ ...quote, government, total: notOn() });
    const item = one(findings, "florida_tax_differs");
    expect(item.figures).toEqual({
      taxCents: 225_493,
      expectedLowCents: 190_994,
      expectedHighCents: 193_994,
      surtaxLowBp: 100,
      surtaxHighBp: 100,
      rateBp: 600,
      surtaxCapCents: 500_000,
    });
    expect(item.source?.citation).toContain("212.05");
  });

  it("takes the trade-in allowance off the base, and finds tax charged on the price before it", () => {
    const tradeIn = { allowance: cents(1_000_000), payoff: notOn(), net: notOn() };
    const quote = carQuote({ tradeIn, total: notOn(), subtotal: notOn() });
    // Tax on the gross: $1,889.94 and $50, where $21,499 to $20,999 gives about $1,310 to $1,340.
    const findings = run({ ...quote, finance: { ...quote.finance, amountFinanced: notOn() } });
    const item = one(findings, "florida_tax_differs");
    expect(item.figures.expectedHighCents).toBe(taxCents(2_149_900, 600) + 5_000);
    expect(item.source?.citation).toContain("212.09");
  });

  it("spans every county's surtax when no ZIP code is given", () => {
    const quote = carQuote();
    const government = [
      quote.government[0] as CarQuoteReading["government"][number],
      { ...cents(10_000), category: "local_tax" as const, rate: rate("2%", 200) },
      quote.government[2] as CarQuoteReading["government"][number],
    ];
    const reading = { ...quote, government, total: notOn(), subtotal: notOn() };
    expect(codes(run(reading, "FL", null))).not.toContain("florida_tax_differs");
    // In Miami-Dade, 1%, the same $100 surtax is $50 too much.
    expect(codes(run(reading))).toContain("florida_tax_differs");
  });

  it("notes title and registration above what Florida's fees reach", () => {
    const quote = carQuote();
    const government = [
      ...quote.government.slice(0, 2),
      { ...cents(65_000, "Tag/Title"), category: "title" as const, rate: rate("0%", 0) },
    ];
    const findings = run({ ...quote, government, total: notOn() });
    expect(one(findings, "florida_state_fees_outside_range").figures).toEqual({
      feesCents: 65_000,
      lowCents: 8_000,
      highCents: 39_100,
    });
  });
});

describe("other states' tax", () => {
  it("states Indiana's base rate on the price, as information", () => {
    const findings = run(carQuote(), "IN", null);
    const item = one(findings, "state_base_tax");
    expect(item.severity).toBe("note");
    expect(item.figures).toEqual({ rateBp: 700, priceCents: 3_000_000, taxCents: 210_000 });
    expect(item.words).toEqual({ state: "Indiana" });
    expect(codes(findings)).not.toContain("florida_tax_differs");
  });

  it("follows the buyer's ZIP code over the dealer's state", () => {
    // A Kentucky ZIP code at a Florida dealer.
    const findings = run(carQuote(), "FL", "40202");
    expect(one(findings, "state_base_tax").words).toEqual({ state: "Kentucky" });
  });

  it("gives the reason there is no tax finding", () => {
    expect(one(run(carQuote(), "GA", null), "no_state_tax_finding").words).toEqual({
      reason: "another_tax",
      state: "Georgia",
    });
    expect(one(run(carQuote(), "NY", null), "no_state_tax_finding").words).toEqual({
      reason: "local_taxes",
      state: "New York",
    });
    expect(one(run(carQuote(), "FL", "00000"), "no_state_tax_finding").words).toEqual({
      reason: "state_not_known",
    });
  });
});

describe("the documentation fee", () => {
  const withFee = (amount: number) =>
    carQuote({ fees: [{ ...cents(amount, "Doc Fee"), category: "doc_fee" }] });

  it("finds Missouri's fee above its 2026 cap", () => {
    const item = one(run(withFee(89_900), "MO", null), "doc_fee_above_cap");
    expect(item.figures).toEqual({ feeCents: 89_900, capCents: 62_079 });
    expect(item.words).toEqual({ state: "Missouri", law: "RSMo 301.558" });
    expect(item.source?.citation).toContain("620.79");
    expect(codes(run(withFee(62_079), "MO", null))).not.toContain("doc_fee_above_cap");
  });

  it("finds California's fee above both tiers, and notes one between them", () => {
    const above = one(run(withFee(10_000), "CA", null), "doc_fee_above_cap");
    expect(above.figures).toEqual({ feeCents: 10_000, capCents: 8_500, lowerCapCents: 7_000 });
    const between = one(run(withFee(8_000), "CA", null), "doc_fee_between_tiers");
    expect(between.severity).toBe("note");
    expect(between.words.highWhen).toContain("private industry partner");
    expect(codes(run(withFee(7_000), "CA", null))).not.toContain("doc_fee_between_tiers");
  });

  it("uses the lesser of the amount and the share of the price", () => {
    // Michigan: 5% of $30,000 is $1,500, so $280 is the cap.
    expect(one(run(withFee(30_000), "MI", null), "doc_fee_above_cap").figures).toEqual({
      feeCents: 30_000,
      capCents: 28_000,
      dollarCapCents: 28_000,
      percentBp: 500,
      priceCents: 3_000_000,
    });
    // On a $4,000 car, 5% is $200.
    const cheap = carQuote({
      price: [{ ...cents(400_000), category: "selling_price" }],
      fees: [{ ...cents(25_000), category: "doc_fee" }],
    });
    expect(one(run(cheap, "MI", null), "doc_fee_above_cap").figures.capCents).toBe(20_000);
  });

  it("uses the amount alone when the price cannot be read", () => {
    const quote = carQuote({
      price: [{ ...blurred("Price"), category: "selling_price" }],
      fees: [{ ...cents(36_000), category: "doc_fee" }],
    });
    expect(one(run(quote, "MN", null), "doc_fee_above_cap").figures).toEqual({
      feeCents: 36_000,
      capCents: 35_000,
      dollarCapCents: 35_000,
      percentBp: 1_000,
    });
  });

  it("notes Indiana's enforcement level and Texas's filing level", () => {
    expect(
      one(run(withFee(30_000), "IN", null), "doc_fee_above_enforcement_level").figures,
    ).toEqual({ feeCents: 30_000, levelCents: 26_172 });
    expect(one(run(withFee(30_000), "TX", null), "doc_fee_needs_cost_filing").figures).toEqual({
      feeCents: 30_000,
      levelCents: 22_500,
    });
  });

  it("says nothing of a fee in Illinois, Ohio, Rhode Island or a state not read", () => {
    for (const state of ["IL", "OH", "RI", "GA"]) {
      const found = codes(run(withFee(99_900), state, null));
      expect(found.filter((code) => code.startsWith("doc_fee"))).toEqual([]);
    }
  });

  it("says nothing of an unreadable fee but that it is unreadable", () => {
    const quote = carQuote({ fees: [{ ...blurred("Doc Fee"), category: "doc_fee" }] });
    const findings = run(quote, "MO", null);
    expect(codes(findings).filter((code) => code.startsWith("doc_fee"))).toEqual([]);
    expect(one(findings, "fields_unreadable").words).toEqual({ fields: "fees" });
  });
});

describe("add-ons and the price", () => {
  const addOns: CarQuoteReading["addOns"] = [
    { ...cents(89_500, "GAP Protection"), category: "gap" },
    { ...cents(249_500, "Extended Service"), category: "service_contract" },
    { ...cents(19_900, "Nitro Fill"), category: "nitrogen" },
  ];

  it("names each add-on the CFPB calls usually optional", () => {
    const findings = run(carQuote({ addOns, total: notOn(), subtotal: notOn() }));
    const optional = findings.filter((item) => item.code === "add_on_usually_optional");
    expect(optional.map((item) => [item.words, item.figures])).toEqual([
      [{ kind: "gap", label: "GAP Protection" }, { amountCents: 89_500 }],
      [{ kind: "service_contract", label: "Extended Service" }, { amountCents: 249_500 }],
    ]);
    expect(optional[0]?.source?.citation).toContain("CFPB");
    expect(one(findings, "add_ons_found").figures).toEqual({ count: 3, totalCents: 358_900 });
  });

  it("gives California's rules to a California dealer, the CARS Act and nitrogen included", () => {
    const reading = carQuote({ addOns, total: notOn(), subtotal: notOn() });
    const now = one(run(reading, "CA", null), "california_add_on_rules");
    expect(now.figures).toEqual({ carsAct: 1, nitrogen: 1 });
    expect(now.source?.citation).toContain("2982.2");
    expect(now.source?.citation).toContain("CARS Act");
    const before = checkCarQuote(reading, {
      dealerState: "CA",
      asOf: new Date("2026-09-01T12:00:00Z"),
    });
    expect(one(before, "california_add_on_rules").figures).toEqual({ carsAct: 0, nitrogen: 0 });
    expect(codes(run(reading, "NV", null))).not.toContain("california_add_on_rules");
  });

  it("names a market adjustment as part of the price", () => {
    const price: CarQuoteReading["price"] = [
      { ...cents(2_700_000, "MSRP"), category: "msrp" },
      { ...cents(300_000, "Market Adj"), category: "market_adjustment" },
    ];
    const findings = run(carQuote({ price }));
    expect(one(findings, "market_adjustment").figures).toEqual({ amountCents: 300_000 });
    // MSRP and the adjustment make the $30,000 price, so the sums still agree.
    expect(codes(findings)).not.toContain("total_does_not_add_up");
  });

  it("tries a market adjustment both inside and outside a selling price", () => {
    // A $30,000 selling price and a separate $2,000 adjustment: the page's sums add it on top.
    const quote = carQuote();
    const price: CarQuoteReading["price"] = [
      ...quote.price,
      { ...cents(200_000, "Market Adj"), category: "market_adjustment" },
    ];
    const added = run({ ...quote, price, subtotal: cents(3_349_900), total: cents(3_573_894) });
    expect(codes(added)).not.toContain("lines_do_not_add_up");
    expect(codes(added)).not.toContain("total_does_not_add_up");
    // The same page with the adjustment inside the selling price agrees as it did before.
    expect(codes(run({ ...quote, price }))).not.toContain("total_does_not_add_up");
  });
});

describe("order and unreadable figures", () => {
  it("puts every check before every note", () => {
    const findings = run(carQuote({ total: cents(3_378_894) }), "MO", null);
    const severities = findings.map((item) => item.severity);
    expect(severities.indexOf("note")).toBeGreaterThan(severities.lastIndexOf("check"));
  });

  it("lists every unreadable field once, by name", () => {
    const quote = carQuote({ total: blurred(), subtotal: blurred() });
    const findings = run({
      ...quote,
      finance: { ...quote.finance, monthlyPayment: blurred() },
    });
    expect(one(findings, "fields_unreadable")).toMatchObject({
      severity: "note",
      figures: { count: 3 },
      words: { fields: "subtotal,total,monthly_payment" },
    });
    expect(codes(findings)).not.toContain("total_does_not_add_up");
  });

  it("takes a model's figure that disagrees with its printed text as unreadable", () => {
    const quote = carQuote({ total: { ...cents(3_373_894), amountCents: 3_000_000 } });
    expect(one(run(quote), "fields_unreadable").words).toEqual({ fields: "total" });
  });
});
