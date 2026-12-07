// The look of the free check's private result (src/check/marks.ts, view.ts): the document's lines
// as read, the lines each finding rests on, the card's figures, and the page's markup, which ties
// each mark to its card and has no script (docs/site.md).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { codeExaminer } from "../src/check/examine.js";
import { cardFigures, DOCUMENT_WORDS, markedResult } from "../src/check/marks.js";
import { resultPage } from "../src/check/pages.js";
import { STAND_IN_QUOTE } from "../src/check/stand-in.js";
import type { CheckResult, StoredCheck } from "../src/check/store.js";
import type { CarQuoteReading, Finding, RepairReading } from "../src/check/types.js";
import { TIES_MAX } from "../src/check/view.js";
import { findingWords } from "../src/check/wording.js";
import { SITE_FOLDER } from "../src/site/assets.js";
import { blurred, carQuote, cents, repair } from "./check-fixtures.js";

const asOf = new Date("2026-12-06T12:00:00.000Z");

function car(raw: CarQuoteReading, buyerZip?: string): CheckResult {
  const { reading, findings } = codeExaminer.carQuote(raw, { asOf, buyerZip });
  return {
    kind: "car_quote",
    documentType: reading.documentType,
    reading,
    findings,
    checkedAt: "",
  };
}
function shop(raw: RepairReading): CheckResult {
  const { reading, findings } = codeExaminer.repair(raw, { asOf });
  return { kind: "repair", documentType: reading.documentType, reading, findings, checkedAt: "" };
}
function stored(result: CheckResult): StoredCheck {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    result,
    state: "FL",
    shareToken: null,
    createdAt: asOf,
    expiresAt: asOf,
  };
}
const wordsOf = (finding: Finding) => {
  const words = findingWords(finding);
  return { headline: words.title, detail: words.sentence };
};
const lineOf = (result: CheckResult, id: string) =>
  markedResult(result)
    .document.sections.flatMap((section) => section.lines)
    .find((line) => line.id === id);
const markedLabels = (result: CheckResult, code: Finding["code"]) => {
  const index = result.findings.findIndex((finding) => finding.code === code);
  expect(index).toBeGreaterThanOrEqual(0);
  return (markedResult(result).marks[index] ?? []).map((id) => lineOf(result, id)?.label);
};

describe("the document as read", () => {
  it("shows a quote's lines in print order, figures as printed, and leaves out what is not on it", () => {
    const { document } = markedResult(car(carQuote()));
    expect(document.title).toBe("2026 Toyota RAV4 XLE");
    expect(document.sections.map((section) => section.heading)).toEqual([
      "Price",
      "Fees",
      "Add-ons",
      "Taxes and state fees",
      "Totals",
      "Financing",
    ]);
    const lines = document.sections.flatMap((section) => section.lines);
    expect(lines.map((line) => line.id)).toEqual(lines.map((_, i) => `l-${i + 1}`));
    expect(lines.find((line) => line.label === "Sales Tax")).toMatchObject({
      figure: "$1,889.94",
      detail: "6%",
      read: true,
    });
    expect(lines.find((line) => line.label === "Total")?.total).toBe(true);
    // The trade-in and the finance charge are not on the page, so they are not shown.
    expect(lines.some((line) => line.label === DOCUMENT_WORDS.unlabelled.financeCharge)).toBe(
      false,
    );
  });

  it("names a line the page printed no label for, and says when a figure could not be read", () => {
    const raw = carQuote({
      fees: [{ ...blurred(), category: "doc_fee" }],
      subtotal: { ...cents(3_149_900), label: null },
    });
    const lines = markedResult(car(raw)).document.sections.flatMap((section) => section.lines);
    expect(lines.find((line) => line.label === "Fee")).toMatchObject({ figure: null, read: false });
    expect(lines.find((line) => line.label === "Subtotal")?.figure).toBe("$31,499.00");
  });

  it("shows a repair's rows with their quantities and rates as printed", () => {
    const lines = markedResult(shop(repair())).document.sections.flatMap((s) => s.lines);
    expect(lines.find((line) => line.label === "Brake pads")).toMatchObject({
      figure: "$90.00",
      detail: `2 ${String.fromCodePoint(0xd7)} $45.00`,
    });
    expect(lines.find((line) => line.label === "Replace front brakes")?.detail).toBe(
      `1.5 ${String.fromCodePoint(0xd7)} $150.00`,
    );
  });
});

describe("the lines a finding rests on", () => {
  it("marks the total, the payment's four lines (the payment first) and each add-on", () => {
    const result = car(
      carQuote({
        addOns: [
          { ...cents(50_000, "Paint Protection"), category: "paint_protection" },
          { ...cents(89_500, "GAP Coverage"), category: "gap" },
        ],
        total: cents(3_513_394, "Total"),
        finance: { ...carQuote().finance, monthlyPayment: cents(61_900, "Payment") },
      }),
    );
    expect(markedLabels(result, "total_does_not_add_up")).toEqual(["Total"]);
    expect(markedLabels(result, "payment_does_not_match_terms")).toEqual([
      "Payment",
      "Amount Financed",
      "APR",
      "Term",
    ]);
    expect(markedLabels(result, "add_ons_found")).toEqual(["Paint Protection", "GAP Coverage"]);
    expect(markedLabels(result, "add_on_usually_optional")).toEqual(["GAP Coverage"]);
  });

  it("marks every line whose figure could not be read for the 'not read' note", () => {
    const result = car(carQuote({ fees: [{ ...blurred("Doc Fee"), category: "doc_fee" }] }));
    expect(markedLabels(result, "fields_unreadable")).toEqual(["Doc Fee"]);
  });

  it("marks a repair's row that does not multiply, and its shop fees", () => {
    const [pads, rotor] = repair().parts;
    if (pads === undefined || rotor === undefined) throw new Error("the fixture has two parts");
    const raw = repair({
      parts: [{ ...pads, lineTotal: cents(11_000) }, rotor],
      partsSubtotal: cents(23_000, "Parts"),
      floridaFeeStatementPrinted: false,
    });
    const result = shop(raw);
    expect(markedLabels(result, "line_does_not_multiply")).toEqual(["Brake pads"]);
    expect(markedLabels(result, "florida_fee_statement_missing")).toEqual(["Shop Supplies"]);
  });

  it("marks nothing for a finding about the state rather than a line", () => {
    const result = car(carQuote({ dealer: { ...carQuote().dealer, state: notOnText() } }));
    const index = result.findings.findIndex((f) => f.code === "no_state_tax_finding");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(markedResult(result).marks[index]).toEqual([]);
  });
});

function notOnText() {
  return { state: "not_on_document" as const, value: null, page: null };
}

describe("a card's figures", () => {
  it("sets the figure beside the one it was held against, in dollars from the finding's own", () => {
    const finding: Finding = {
      code: "total_does_not_add_up",
      severity: "check",
      figures: { printedCents: 3_039_400, linesCents: 2_989_400, differenceCents: 50_000 },
      words: {},
      source: null,
    };
    expect(cardFigures(finding, "Total")).toEqual({
      figure: { label: "Total", value: "$30,394" },
      against: { label: DOCUMENT_WORDS.workedOut, value: "$29,894" },
    });
  });

  it("sets no figure for a finding that has none", () => {
    const finding: Finding = {
      code: "california_add_on_rules",
      severity: "note",
      figures: { carsAct: 1, nitrogen: 0 },
      words: {},
      source: null,
    };
    expect(cardFigures(finding, "x")).toEqual({ figure: null, against: null });
  });
});

describe("the result's look", () => {
  const result = car(
    carQuote({ total: cents(3_423_894, "Total"), dealer: { ...carQuote().dealer } }),
    "33130",
  );
  const html = resultPage(stored(result), wordsOf, 30);

  it("ties each marked line to its card, and each card's figure back to its line", () => {
    const index = result.findings.findIndex((f) => f.code === "total_does_not_add_up");
    expect(index).toBeGreaterThanOrEqual(0);
    const tie = `kt-t${index + 1}`;
    const id = markedResult(result).marks[index]?.[0];
    expect(html).toMatch(
      new RegExp(
        `<li class="kt-doc__line kt-doc__line--total" id="${id}"><a class="kt-doc__mark kt-doc__mark--check [^"]*${tie}[^"]*" href="#f-${index + 1}">`,
      ),
    );
    expect(html).toMatch(new RegExp(`class="[^"]*kt-card ${tie}" id="f-${index + 1}"`));
    expect(html).toContain(`<a class="kt-card__fig kt-card__fig--printed" href="#${id}">`);
  });

  it("says the counts in live text, and in a calm colour when there is nothing to check", () => {
    expect(html).toContain("kt-res__count--check");
    const calm = car(STAND_IN_QUOTE);
    expect(calm.findings.filter((f) => f.severity === "check")).toEqual([]);
    const clear = resultPage(stored(calm), wordsOf, 30);
    expect(clear).toContain(
      '<span class="kt-res__count kt-res__count--clear">Nothing to check</span>',
    );
    expect(clear).not.toContain("kt-res__count--check");
    expect(clear).toContain(`<p class="kt-res__none">`);
  });

  it("is a page with no script, no inline style and no handler", () => {
    expect(html).not.toMatch(/<script|\sstyle=|<style|\son[a-z]+=/i);
  });

  it("has a tie in the styles for each of the first TIES_MAX findings", () => {
    const css = readFileSync(`${SITE_FOLDER}css/check.css`, "utf8");
    for (let n = 1; n <= TIES_MAX; n += 1) {
      expect(css).toContain(
        `.kt-res:has(.kt-t${n}:hover, .kt-t${n}:focus-visible, .kt-t${n}:target) .kt-t${n}`,
      );
    }
    expect(css).not.toContain(`.kt-t${TIES_MAX + 1}:hover`);
  });
});
