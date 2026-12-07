// The checks of a repair estimate (src/check/repair-checks.ts), on worked examples.

import { describe, expect, it } from "vitest";
import { checkRepair } from "../src/check/repair-checks.js";
import type { Finding, FindingCode, RepairReading } from "../src/check/types.js";
import { blurred, cents, noRate, notOn, number, rate, repair, text } from "./check-fixtures.js";

const NOW = new Date("2026-12-06T17:00:00Z");

const run = (reading: RepairReading, shopState = "FL", condition?: "new" | "used") =>
  checkRepair(reading, { shopState, condition, asOf: NOW });

const codes = (findings: readonly Finding[]) => findings.map((item) => item.code);

const one = (findings: readonly Finding[], code: FindingCode): Finding => {
  const found = findings.filter((item) => item.code === code);
  expect(found).toHaveLength(1);
  return found[0] as Finding;
};

/** The fixture's bill taxed in Texas at 6.25%, on a base the test names. */
function texas(taxBase: number): RepairReading {
  const tax = Math.floor((taxBase * 1_250 + 10_000) / 20_000);
  return repair({
    shop: { name: text("Lone Star Auto"), city: text("Austin"), state: text("TX") },
    taxes: [{ ...cents(tax, "Tax"), category: "sales_tax", rate: rate("6.25%", 625) }],
    total: cents(45_000 + tax),
  });
}

describe("a consistent Florida estimate", () => {
  it("gives notes only: the whole bill taxed as Florida does, the shop fees, the labour rate", () => {
    const findings = run(repair());
    expect(codes(findings)).toEqual([
      "whole_bill_taxed_as_expected",
      "shop_fees_share",
      "labour_rate",
    ]);
    expect(one(findings, "whole_bill_taxed_as_expected").words).toEqual({
      state: "Florida",
      when: "parts_supplied",
    });
    expect(one(findings, "shop_fees_share").figures).toEqual({
      togetherCents: 1_500,
      suppliesCents: 1_500,
      billCents: 48_150,
      shareBp: 312,
    });
    expect(one(findings, "labour_rate").figures).toEqual({ rateCents: 15_000 });
  });
});

describe("arithmetic", () => {
  it("finds a part line that does not multiply, and the parts subtotal it throws out", () => {
    const reading = repair();
    const parts = [{ ...reading.parts[0], lineTotal: cents(9_500) }, reading.parts[1]];
    const findings = run({ ...reading, parts } as RepairReading);
    expect(one(findings, "line_does_not_multiply")).toMatchObject({
      severity: "check",
      figures: { quantityMilli: 2_000, unitCents: 4_500, productCents: 9_000, lineCents: 9_500 },
      words: { line: "part", label: "Brake pads" },
    });
    expect(one(findings, "lines_do_not_add_up")).toMatchObject({
      figures: { printedCents: 21_000, linesCents: 21_500, differenceCents: -500 },
      words: { part: "parts" },
    });
  });

  it("finds hours times the rate that is not the labour line", () => {
    const reading = repair();
    const labour = [{ ...reading.labour[0], lineTotal: cents(25_000) }];
    const findings = run({ ...reading, labour } as RepairReading);
    expect(one(findings, "line_does_not_multiply")).toMatchObject({
      figures: { quantityMilli: 1_500, unitCents: 15_000, productCents: 22_500, lineCents: 25_000 },
      words: { line: "labour", label: "Replace front brakes" },
    });
  });

  it("rounds a fraction of an hour to the cent", () => {
    const reading = repair();
    // 0.333 hours at $150.00 is $49.95.
    const labour = [{ ...reading.labour[0], hours: number("0.333", 333), lineTotal: cents(4_995) }];
    const findings = run({ ...reading, labour } as RepairReading);
    expect(codes(findings)).not.toContain("line_does_not_multiply");
  });

  it("finds a subtotal and a total the lines do not give", () => {
    const subtotal = run(repair({ subtotal: cents(46_000), total: cents(49_150) }));
    expect(one(subtotal, "lines_do_not_add_up")).toMatchObject({
      figures: { printedCents: 46_000, linesCents: 45_000, differenceCents: 1_000 },
      words: { part: "whole" },
    });
    const total = run(repair({ total: cents(49_150) }));
    expect(one(total, "total_does_not_add_up").figures).toEqual({
      printedCents: 49_150,
      linesCents: 48_150,
      differenceCents: 1_000,
    });
  });

  it("takes a subtotal before the fees as well as after", () => {
    const findings = run(repair({ subtotal: cents(43_500) }));
    expect(codes(findings)).not.toContain("lines_do_not_add_up");
    expect(codes(findings)).not.toContain("total_does_not_add_up");
  });

  it("makes no sum check on a photo that does not show the whole document", () => {
    expect(codes(run(repair({ wholeDocument: false, total: cents(49_150) })))).not.toContain(
      "total_does_not_add_up",
    );
  });
});

describe("Florida's statement on shop fees", () => {
  it("is a check when a shop-supply line is read, the whole page is shown and it is missing", () => {
    const findings = run(repair({ floridaFeeStatementPrinted: false }));
    const item = one(findings, "florida_fee_statement_missing");
    expect(item.severity).toBe("check");
    expect(item.source?.citation).toContain("559.905(1)(h)");
    expect(findings[0]?.code).toBe("florida_fee_statement_missing");
  });

  it("is nothing on part of a page, with no such fee, or outside Florida", () => {
    const missing = { floridaFeeStatementPrinted: false };
    expect(codes(run(repair({ ...missing, wholeDocument: false })))).not.toContain(
      "florida_fee_statement_missing",
    );
    expect(codes(run(repair({ ...missing, fees: [] })))).not.toContain(
      "florida_fee_statement_missing",
    );
    expect(codes(run(repair(missing), "GA"))).not.toContain("florida_fee_statement_missing");
  });

  it("is nothing on an invoice, or on a bill of $150 or less, where no estimate is required", () => {
    const missing = { floridaFeeStatementPrinted: false };
    expect(codes(run(repair({ ...missing, documentType: "repair_invoice" })))).not.toContain(
      "florida_fee_statement_missing",
    );
    // $85 of parts and $5 of supplies: a $90 job.
    const small = repair({
      ...missing,
      parts: [
        {
          description: text("Wiper blades"),
          quantity: number("1", 1_000),
          unitPrice: cents(8_500),
          lineTotal: cents(8_500),
        },
      ],
      labour: [],
      fees: [{ ...cents(500, "Shop Supplies"), category: "shop_supplies" }],
      partsSubtotal: notOn(),
      labourSubtotal: notOn(),
      subtotal: cents(9_000),
      taxes: [],
      total: cents(9_000),
    });
    expect(codes(run(small))).not.toContain("florida_fee_statement_missing");
    // A bill of $150.01 is over the line.
    expect(codes(run(repair({ ...missing, total: cents(15_001), subtotal: notOn() })))).toContain(
      "florida_fee_statement_missing",
    );
  });
});

describe("tax on labour", () => {
  it("finds labour taxed in Texas, where labour on its own line is not", () => {
    const findings = run(texas(45_000), "TX");
    const item = one(findings, "labour_taxed_where_exempt");
    expect(item).toMatchObject({
      severity: "check",
      figures: { taxCents: 2_813, rateBp: 625, baseCents: 45_000 },
      words: { state: "Texas", why: "separately_stated" },
    });
    expect(item.source?.citation).toContain("94-113");
  });

  it("carries the matched line alone, and says nothing when another tax line is unreadable", () => {
    // A $28.13 line that matches parts and labour, and a $2 line beside it: the finding is the
    // $28.13 line, not the $30.13 of both.
    const matched: RepairReading["taxes"][number] = {
      ...cents(2_813, "Tax"),
      category: "sales_tax",
      rate: rate("6.25%", 625),
    };
    const second = { ...cents(200, "Fee Tax"), category: "local_tax" as const, rate: noRate() };
    const two: RepairReading = { ...texas(45_000), taxes: [matched, second] };
    expect(one(run(two, "TX"), "labour_taxed_where_exempt").figures).toEqual({
      taxCents: 2_813,
      rateBp: 625,
      baseCents: 45_000,
    });
    const unread: RepairReading = {
      ...two,
      taxes: [matched, { ...second, ...blurred("Fee Tax") }],
    };
    expect(codes(run(unread, "TX"))).not.toContain("labour_taxed_where_exempt");
  });

  it("finds nothing when Texas's tax is on the parts and fees alone", () => {
    expect(codes(run(texas(22_500), "TX"))).not.toContain("labour_taxed_where_exempt");
  });

  it("finds California's labour taxed on a used car, and nothing on a new one", () => {
    const reading = texas(45_000);
    expect(codes(run(reading, "CA", "used"))).toContain("labour_taxed_where_exempt");
    expect(codes(run(reading, "CA", "new"))).not.toContain("labour_taxed_where_exempt");
    // The page's own condition, used, stands when none is given.
    expect(codes(run(reading, "CA"))).toContain("labour_taxed_where_exempt");
  });

  it("places nothing without a printed rate, and nothing in Ohio", () => {
    const reading = texas(45_000);
    const unrated = {
      ...reading,
      taxes: reading.taxes.map((line) => ({ ...line, rate: noRate() })),
    };
    expect(codes(run(unrated, "TX"))).not.toContain("labour_taxed_where_exempt");
    expect(codes(run(reading, "OH")).filter((code) => code.includes("tax"))).toEqual([]);
  });

  it("notes the whole bill taxed in New York", () => {
    const reading = texas(45_000);
    expect(one(run(reading, "NY"), "whole_bill_taxed_as_expected").words).toEqual({
      state: "New York",
      when: "always",
    });
  });
});

describe("rates and unreadable figures", () => {
  it("states each distinct labour rate once", () => {
    const reading = repair();
    const second = {
      description: text("Alignment"),
      hours: number("1", 1_000),
      rate: cents(12_000),
      lineTotal: cents(12_000),
    };
    const findings = run({
      ...reading,
      labour: [reading.labour[0], second, reading.labour[0]],
    } as RepairReading);
    expect(
      findings.filter((item) => item.code === "labour_rate").map((item) => item.figures),
    ).toEqual([{ rateCents: 15_000 }, { rateCents: 12_000 }]);
  });

  it("names an unreadable total and checks nothing that needs it", () => {
    const findings = run(repair({ total: blurred("Total") }));
    expect(one(findings, "fields_unreadable").words).toEqual({ fields: "total" });
    expect(codes(findings)).not.toContain("total_does_not_add_up");
    // The share is then of the subtotal.
    expect(one(findings, "shop_fees_share").figures.billCents).toBe(45_000);
  });

  it("names unreadable parts and taxes", () => {
    const reading = repair();
    const parts = [{ ...reading.parts[0], unitPrice: blurred() }, reading.parts[1]];
    const taxes = [{ ...reading.taxes[0], rate: { ...rate("6%", 600), basisPoints: 6 } }];
    const findings = run({ ...reading, parts, taxes, total: notOn() } as RepairReading);
    expect(one(findings, "fields_unreadable").words).toEqual({ fields: "parts,taxes" });
  });
});
