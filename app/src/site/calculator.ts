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

/**
 * The car the page works out before anything is typed: the pricing page's example. Its figures are
 * the estimate's own for that price and ZIP code, never typed here.
 */
export const CALCULATOR_EXAMPLE = { priceDollars: 25_480, zip: "33130" } as const;
/**
 * What the example's card is headed with. It says "Example" outright, so that it is never read as
 * the visitor's own total: beside a refused field it may show the very price and ZIP code they
 * meant ("$25,480.00" is refused, and the example is a $25,480 car).
 */
export const EXAMPLE_LABEL = `Example estimate for a ${dollarText(CALCULATOR_EXAMPLE.priceDollars)} car in ${CALCULATOR_EXAMPLE.zip}`;

/**
 * The left column: the head, its line, and the form with what was typed written back, escaped,
 * and the sentence for each field refused.
 */
function askColumn(typed: CalculatorTyped, problems: { price: boolean; zip: boolean }): string {
  const priceProblem = problems.price ? problemLine("calc-price-problem", PRICE_PROBLEM) : "";
  const zipProblem = problems.zip ? problemLine("calc-zip-problem", ZIP_PROBLEM) : "";
  const described = (on: boolean, id: string) =>
    on ? ` aria-invalid="true" aria-describedby="${id}"` : "";
  // Nothing typed goes into the address: the form posts, and the address names only the answer.
  return `<section class="kt-calc__ask" aria-labelledby="calc-h">
        <h1 class="h1" id="calc-h">${escapeHtml(HEAD)}</h1>
        <p class="lead">${escapeHtml(LEAD)}</p>
        <form class="kt-calc__form" method="post" action="/calculator#result">
          <div class="kt-calc__fields">
            <div class="kt-field">
              <label for="calc-price">Price</label>
              <input id="calc-price" name="price" type="text" inputmode="numeric" autocomplete="off" maxlength="${PRICE_MAX_LENGTH}" required placeholder="${escapeHtml(dollarText(CALCULATOR_EXAMPLE.priceDollars))}" value="${escapeHtml(typed.price)}"${described(problems.price, "calc-price-problem")}>
              ${priceProblem}
            </div>
            <div class="kt-field">
              <label for="calc-zip">ZIP code</label>
              <input id="calc-zip" name="zip" type="text" inputmode="numeric" autocomplete="postal-code" maxlength="5" required placeholder="${CALCULATOR_EXAMPLE.zip}" value="${escapeHtml(typed.zip)}"${described(problems.zip, "calc-zip-problem")}>
              ${zipProblem}
            </div>
          </div>
          <button class="btn btn--lg" type="submit">Estimate</button>
        </form>
      </section>`;
}

/** The two layers of the card's ground (site/css/base.css, "A Dawn card"). */
const GROUND = `<span class="kt-dawn__wash" aria-hidden="true"></span>
        <span class="kt-dawn__sun" aria-hidden="true"></span>`;

/**
 * The right column: the estimate as a receipt, the total first, then each line, then what it
 * assumed and left out. `example` is true for the card shown before a visitor's own estimate: it
 * is headed with the example's car and ZIP code, and it is not what the address's #result names,
 * so a page that refuses a field stays at its top, on the fields.
 */
function resultCard(result: CalculatorResult, example: boolean): string {
  if (result.unavailable !== null) {
    return `<section class="kt-calc__card kt-calc__card--none kt-dawn" id="result" aria-label="Estimate">
        ${GROUND}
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
    .join("\n          ");
  const label = example ? EXAMPLE_LABEL : (total?.label ?? "");
  return `<section class="kt-calc__card kt-dawn"${example ? "" : ' id="result"'} aria-labelledby="calc-total">
        ${GROUND}
        <h2 class="kt-calc__k" id="calc-total">${escapeHtml(label)}</h2>
        <p class="kt-calc__total">${escapeHtml(total?.amount ?? "")}</p>
        ${underTotal}
        <dl class="kt-calc__lines">
          ${rows}
        </dl>
        <ul class="kt-calc__notes">
          ${notes.map((note) => `<li>${escapeHtml(note)}</li>`).join("\n          ")}
        </ul>
      </section>`;
}

/** The example's card: the estimate's own figures for the example's price and ZIP code. */
function exampleCard(asOf: Date): string {
  return resultCard(calculatorEstimate(CALCULATOR_EXAMPLE, asOf), true);
}

function body(ask: string, card: string): string {
  return `<div class="kt-calc">
  <div class="wrap">
    <div class="kt-calc__frame">
      ${ask}
      ${card}
    </div>
  </div>
</div>`;
}

const TITLE = "Out-the-door calculator | Ambaron";

/**
 * The empty page, for GET, with the example's estimate beside the form. A public page: it holds
 * nothing of anyone's and loads the site's one script, for the nav. Built for each request with
 * the app's clock, so the example's figures are never those of a rate that has since changed.
 */
export function calculatorPage(asOf: Date): string {
  return sitePage({
    title: TITLE,
    kind: "public",
    current: "calculator",
    closing: true,
    body: body(askColumn({ price: "", zip: "" }, { price: false, zip: false }), exampleCard(asOf)),
    styles: ["css/calculator.css"],
  });
}

/**
 * The answer to a posted form: the same page with what was typed written back and the estimate,
 * or the sentence for each field it cannot take beside the example (status 400, and nothing worked
 * out for the visitor). It holds what a visitor typed, so it is built as a private page: no script,
 * and the route sends the private class's headers with it.
 */
export function calculatorAnswer(
  fields: Record<string, unknown>,
  asOf: Date,
): { status: 200 | 400; html: string } {
  const form = readCalculatorForm(fields);
  const page = (ask: string, card: string) =>
    sitePage({
      title: TITLE,
      kind: "private",
      current: "calculator",
      closing: true,
      body: body(ask, card),
      styles: ["css/calculator.css"],
    });
  if (!form.ok) {
    return { status: 400, html: page(askColumn(form.typed, form), exampleCard(asOf)) };
  }
  const result = calculatorEstimate({ priceDollars: form.priceDollars, zip: form.zip }, asOf);
  return {
    status: 200,
    html: page(askColumn(form.typed, { price: false, zip: false }), resultCard(result, false)),
  };
}
