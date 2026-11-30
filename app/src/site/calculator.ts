// The public out-the-door calculator (docs/site.md, "The calculator"): a shopper types a car's
// price and a ZIP code and gets the estimate's total and its lines. Every figure and every word
// about tax on the page comes from src/estimate/index.ts (rule 14): this file only reads the form,
// refuses what is not a price or a ZIP code in its own two sentences, and lays the answer out.
// Nothing typed is stored or logged, and nothing typed goes into an address.

import {
  CALCULATOR_PRICE_MAX,
  type CalculatorResult,
  calculatorEstimate,
  dollarText,
} from "../estimate/index.js";
import { escapeHtml } from "./html.js";
import { sitePage } from "./layout.js";

/** The page's head and the line under it. */
const HEAD = "What a car may cost out the door.";
const LEAD =
  "Enter the price and your ZIP code to see an estimate of the total, line by line, where Ambaron can work one out. It assumes the dealer is in your state.";

/** The fixed sentence for a price the page cannot take. */
export const PRICE_PROBLEM = `Enter the price in whole dollars, from ${dollarText(1)} to ${dollarText(CALCULATOR_PRICE_MAX)}.`;
/** The fixed sentence for a ZIP code the page cannot take. */
export const ZIP_PROBLEM = "Enter a five-digit ZIP code.";

/** The longest a field may be: a browser holds a visitor to these, and the server reads no more. */
const PRICE_MAX_LENGTH = 20;
const ZIP_MAX_LENGTH = 10;

/** What a visitor typed, as the page writes it back into the fields. */
export interface CalculatorTyped {
  price: string;
  zip: string;
}

export type CalculatorForm =
  | { ok: true; priceDollars: number; zip: string; typed: CalculatorTyped }
  | { ok: false; price: boolean; zip: boolean; typed: CalculatorTyped };

/** One field of the posted form, when it is a string; a file or a missing field is empty. */
function field(fields: Record<string, unknown>, name: string): string {
  const value = fields[name];
  return typeof value === "string" ? value : "";
}

/**
 * A price as a person writes one: digits, or digits with a comma before each group of three, after
 * an optional dollar sign, with spaces around. Nothing else, so "28,50" or "2,85,00" is never read
 * as some other price.
 */
const PRICE_SHAPE = /^\s*\$?\s*(\d+|\d{1,3}(?:,\d{3})+)\s*$/;

/**
 * The price in whole dollars, or undefined: "$28,500", "28500" and " $ 28,500 " are the same price,
 * and "28,50", "28 500", "28,500.00" or "28k" are refused.
 */
export function readPrice(raw: string): number | undefined {
  const shape = raw.length > PRICE_MAX_LENGTH ? null : PRICE_SHAPE.exec(raw);
  if (!shape) {
    return undefined;
  }
  const digits = String(shape[1]).replaceAll(",", "");
  if (!/^\d{1,8}$/.test(digits)) {
    return undefined;
  }
  const price = Number(digits);
  return price >= 1 && price <= CALCULATOR_PRICE_MAX ? price : undefined;
}

/** The ZIP code, or undefined: five digits, with spaces around them let through. */
export function readZip(raw: string): string | undefined {
  const zip = raw.trim();
  return raw.length <= ZIP_MAX_LENGTH && /^\d{5}$/.test(zip) ? zip : undefined;
}

/** The posted form, read and checked. Each field the page cannot take is named in the answer. */
export function readCalculatorForm(fields: Record<string, unknown>): CalculatorForm {
  // Written back into the page as typed, and no longer than the field allows.
  const typed = {
    price: field(fields, "price").slice(0, PRICE_MAX_LENGTH * 2),
    zip: field(fields, "zip").slice(0, ZIP_MAX_LENGTH * 2),
  };
  const priceDollars = readPrice(field(fields, "price"));
  const zip = readZip(field(fields, "zip"));
  if (priceDollars === undefined || zip === undefined) {
    return { ok: false, price: priceDollars === undefined, zip: zip === undefined, typed };
  }
  return { ok: true, priceDollars, zip, typed };
}

function problemLine(id: string, words: string): string {
  return `<p class="kt-calc__problem" id="${id}">${escapeHtml(words)}</p>`;
}

/** The form, with what was typed written back, escaped, and the sentence for each field refused. */
function formCard(typed: CalculatorTyped, problems: { price: boolean; zip: boolean }): string {
  const priceProblem = problems.price ? problemLine("calc-price-problem", PRICE_PROBLEM) : "";
  const zipProblem = problems.zip ? problemLine("calc-zip-problem", ZIP_PROBLEM) : "";
  const described = (on: boolean, id: string) =>
    on ? ` aria-invalid="true" aria-describedby="${id}"` : "";
  // The answer's id: the browser scrolls to it, so a small phone sees the total and not the form.
  // Nothing typed goes into the address.
  return `<form class="kt-calc__form" method="post" action="/calculator#result">
          <div class="kt-calc__fields">
            <div class="kt-field">
              <label for="calc-price">Price</label>
              <input id="calc-price" name="price" type="text" inputmode="numeric" autocomplete="off" maxlength="${PRICE_MAX_LENGTH}" required value="${escapeHtml(typed.price)}"${described(problems.price, "calc-price-problem")}>
              ${priceProblem}
            </div>
            <div class="kt-field">
              <label for="calc-zip">ZIP code</label>
              <input id="calc-zip" name="zip" type="text" inputmode="numeric" autocomplete="postal-code" maxlength="5" required value="${escapeHtml(typed.zip)}"${described(problems.zip, "calc-zip-problem")}>
              ${zipProblem}
            </div>
          </div>
          <button class="btn btn--lg btn--block" type="submit">Estimate</button>
        </form>`;
}

/** The estimate as a receipt: the total first, then each line, then what it assumed and left out. */
function resultCard(result: CalculatorResult): string {
  if (result.unavailable !== null) {
    return `<section class="kt-calc__result kt-calc__result--none" id="result" aria-label="Estimate">
          <p class="kt-calc__none">${escapeHtml(result.unavailable)}</p>
        </section>`;
  }
  const total = result.lines.find((line) => line.kind === "total");
  const lines = result.lines.filter((line) => line.kind !== "total");
  const taxOnly = result.estimate.available && result.estimate.coverage === "tax_only";
  // A tax-only figure is labelled as such right under it, in the estimate's own words: its first
  // note says what is not in it. The rest of the notes go below the lines, as for a full estimate.
  const [firstNote = "", ...otherNotes] = result.notes;
  const underTotal = taxOnly ? `<p class="kt-calc__scope">${escapeHtml(firstNote)}</p>` : "";
  const notes = [...result.assumptions, ...(taxOnly ? otherNotes : result.notes)];
  const rows = lines
    .map((line) => {
      // Where the line's own text says more than its label and amount (title and registration
      // when the plate is not known spells out both cases), that is shown under it.
      const plain = `${line.label}: ${line.amount}`;
      const more =
        line.text !== plain && line.text.startsWith(`${line.label}: `)
          ? `<span class="kt-calc__more">${escapeHtml(line.text.slice(line.label.length + 2))}</span>`
          : "";
      return `<div class="kt-calc__line">
              <dt>${escapeHtml(line.label)}${more}</dt>
              <dd>${escapeHtml(line.amount)}</dd>
            </div>`;
    })
    .join("\n            ");
  return `<section class="kt-calc__result" id="result" aria-labelledby="calc-total">
          <div class="kt-calc__total">
            <h2 class="kt-calc__total-label" id="calc-total">${escapeHtml(total?.label ?? "")}</h2>
            <p class="kt-calc__total-fig">${escapeHtml(total?.amount ?? "")}</p>
            ${underTotal}
          </div>
          <dl class="kt-calc__lines">
            ${rows}
          </dl>
          <ul class="kt-calc__notes">
            ${notes.map((note) => `<li>${escapeHtml(note)}</li>`).join("\n            ")}
          </ul>
        </section>`;
}

function body(form: string, result: string): string {
  return `<div class="kt-calc">
  <section class="kt-calc__head" aria-labelledby="calc-h">
    <div class="wrap">
      <div class="kt-calc__in kt-calc__intro">
        <h1 class="h1" id="calc-h">${escapeHtml(HEAD)}</h1>
        <p class="lead">${escapeHtml(LEAD)}</p>
      </div>
    </div>
  </section>
  <section class="kt-calc__main" aria-label="Calculator">
    <div class="wrap">
      <div class="kt-calc__in kt-calc__col">
        <div class="kt-calc__card">
        ${form}
        </div>
        ${result}
      </div>
    </div>
  </section>
</div>`;
}

const TITLE = "Out-the-door calculator | Ambaron";

/**
 * The empty page, for GET. A public page: it holds nothing of anyone's and loads the site's one
 * script, for the nav. Built once, when the server starts.
 */
export function calculatorPage(): string {
  return sitePage({
    title: TITLE,
    kind: "public",
    current: "calculator",
    closing: true,
    body: body(formCard({ price: "", zip: "" }, { price: false, zip: false }), ""),
    styles: ["css/calculator.css"],
  });
}

/**
 * The answer to a posted form: the same page with what was typed written back and the estimate,
 * or the sentence for each field it cannot take (status 400, and nothing worked out). It holds
 * what a visitor typed, so it is built as a private page: no script, and the route sends the
 * private class's headers with it.
 */
export function calculatorAnswer(
  fields: Record<string, unknown>,
  asOf: Date,
): { status: 200 | 400; html: string } {
  const form = readCalculatorForm(fields);
  const page = (inner: string, result: string) =>
    sitePage({
      title: TITLE,
      kind: "private",
      current: "calculator",
      closing: true,
      body: body(inner, result),
      styles: ["css/calculator.css"],
    });
  if (!form.ok) {
    return { status: 400, html: page(formCard(form.typed, form), "") };
  }
  const result = calculatorEstimate({ priceDollars: form.priceDollars, zip: form.zip }, asOf);
  return {
    status: 200,
    html: page(formCard(form.typed, { price: false, zip: false }), resultCard(result)),
  };
}
