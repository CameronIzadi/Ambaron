// The pages of the Desk link (docs/desk.md, "The pages"): the form a dealership types its
// itemized out-the-door price into, the page that shows it back before anything is stored, and
// the answers. All are private pages (src/site/policy.ts): no script, nothing loaded from another
// site, no-store, no referrer, noindex, and every value from a row or a form escaped. No page
// holds the link's token: each form posts back to the address the page was opened at.
//
// The form follows the GOV.UK Design System's patterns, read 2026-12-08: validation on the server
// only; after a refusal an error summary at the top whose links go to the fields, each field's
// own message beside it with "Error:" for a screen reader, and "Error: " before the page's title;
// a "Check your answers" page before the one button that sends, with a way back to change. What
// the review carries between the two pages is the typed values as hidden fields, so nothing is
// stored before Send quote (the GOV.UK pattern keeps them in a session; this page has none).

import { noticePage } from "../account/pages.js";
import { carName } from "../listings/wording.js";
import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import {
  DESK_AMOUNT_MAX,
  DESK_LABEL_MAX,
  DESK_ROWS,
  type DeskFieldError,
  type DeskQuote,
  type DeskRowKind,
  type DeskTyped,
  deskDollars,
  deskFieldNames,
  deskRows,
  deskSumCents,
} from "./desk-form.js";
import type { DeskCar } from "./desk-store.js";
import {
  DESK_CAP,
  DESK_CLOSED,
  DESK_ERROR_TITLE_PREFIX,
  DESK_ERRORS,
  DESK_FORM,
  DESK_REVIEW,
  DESK_SENT,
  DESK_TITLE,
} from "./desk-wording.js";

/** What every page of an open link shows: the dealership and the car, from stored rows. */
export interface DeskPageFacts {
  dealershipName: string;
  car: DeskCar;
}

const id = (field: string) => `desk-${field.replaceAll("_", "-")}`;

function page(title: string, body: string): string {
  return sitePage({
    title: `${escapeHtml(title)} | Ambaron`,
    kind: "private",
    navLinks: false,
    styles: ["css/desk.css"],
    body: `<section class="kt-desk">
<div class="kt-desk__in">
${body}
</div>
</section>`,
  });
}

function notice(words: { title: string; heading: string; lines: readonly string[] }): string {
  return noticePage(
    `${escapeHtml(words.title)} | Ambaron`,
    escapeHtml(words.heading),
    words.lines.map((line) => `<p class="kt-signin__lead">${escapeHtml(line)}</p>`).join("\n"),
    { brandOnly: true },
  );
}

/** The car, as every page of an open link shows it. */
function carBlock(facts: DeskPageFacts): string {
  const { car } = facts;
  const stock = car.stockNumber
    ? `<div><dt>${escapeHtml(DESK_FORM.stockLabel)}</dt><dd>${escapeHtml(car.stockNumber)}</dd></div>`
    : "";
  return `<dl class="kt-desk__car">
<div><dt>${escapeHtml(DESK_FORM.carLabel)}</dt><dd>${escapeHtml(carName(car))}</dd></div>
<div><dt>${escapeHtml(DESK_FORM.vinLabel)}</dt><dd>${escapeHtml(car.vin)}</dd></div>
${stock}</dl>`;
}

/** The GOV.UK error summary: its links go to the fields, in the page's order. */
function errorSummary(errors: readonly DeskFieldError[]): string {
  if (errors.length === 0) {
    return "";
  }
  const items = errors
    .map((error) => `<li><a href="#${id(error.field)}">${escapeHtml(error.message)}</a></li>`)
    .join("");
  return `<div class="kt-desk__summary" role="alert" aria-labelledby="desk-summary-title" tabindex="-1">
<h2 class="kt-desk__summaryh" id="desk-summary-title">${escapeHtml(DESK_ERRORS.summaryHeading)}</h2>
<ul class="kt-desk__summarylist">${items}</ul>
</div>`;
}

interface FieldInput {
  name: string;
  label: string;
  hint?: string | undefined;
  /** Hidden from sight, for a screen reader: a row's label and amount sit under one legend. */
  labelHidden?: boolean;
  kind: "amount" | "label" | "vin" | "stock";
}

function field(input: FieldInput, typed: DeskTyped, errors: ReadonlyMap<string, string>): string {
  const fieldId = id(input.name);
  const error = errors.get(input.name);
  const describedBy = [input.hint ? `${fieldId}-hint` : "", error ? `${fieldId}-error` : ""].filter(
    Boolean,
  );
  const attributes =
    input.kind === "amount"
      ? `type="text" inputmode="decimal" autocomplete="off" spellcheck="false" maxlength="${DESK_AMOUNT_MAX}"`
      : input.kind === "label"
        ? `type="text" autocomplete="off" maxlength="${DESK_LABEL_MAX}"`
        : input.kind === "vin"
          ? 'type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="17"'
          : 'type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="40"';
  const hint = input.hint
    ? `<p class="kt-desk__hint" id="${fieldId}-hint">${escapeHtml(input.hint)}</p>`
    : "";
  const message = error
    ? `<p class="kt-desk__error" id="${fieldId}-error"><span class="sr">Error:</span> ${escapeHtml(error)}</p>`
    : "";
  return `<div class="kt-desk__field${error ? " kt-desk__field--error" : ""}${input.kind === "amount" ? " kt-desk__field--amount" : ""}">
<label class="${input.labelHidden ? "sr" : "kt-desk__label"}" for="${fieldId}">${escapeHtml(input.label)}</label>
${hint}${message}<input class="kt-desk__input" id="${fieldId}" name="${input.name}" ${attributes} value="${escapeHtml(typed[input.name] ?? "")}"${describedBy.length > 0 ? ` aria-describedby="${describedBy.join(" ")}"` : ""}${error ? ' aria-invalid="true"' : ""}>
</div>`;
}

function rowsFieldset(
  kind: DeskRowKind,
  legend: string,
  hint: string,
  typed: DeskTyped,
  errors: ReadonlyMap<string, string>,
): string {
  const rows = Array.from({ length: DESK_ROWS[kind] }, (_, at) => {
    const n = at + 1;
    return `<div class="kt-desk__row">
${field({ name: `${kind}_label_${n}`, label: `${DESK_FORM.rowLabel} ${n}`, labelHidden: true, kind: "label" }, typed, errors)}
${field({ name: `${kind}_amount_${n}`, label: `${DESK_FORM.rowAmount} ${n}`, labelHidden: true, kind: "amount" }, typed, errors)}
</div>`;
  }).join("\n");
  return `<fieldset class="kt-desk__set" aria-describedby="desk-${kind}-hint">
<legend class="kt-desk__legend">${escapeHtml(legend)}</legend>
<p class="kt-desk__hint" id="desk-${kind}-hint">${escapeHtml(hint)}</p>
<div class="kt-desk__rowhead" aria-hidden="true"><span>${escapeHtml(DESK_FORM.rowLabel)}</span><span>${escapeHtml(DESK_FORM.rowAmount)}</span></div>
${rows}
</fieldset>`;
}

/**
 * The form. `typed` is what to write back into the fields (a refusal's, the newest Desk quote's,
 * or the car's VIN and stock number on a first visit); `errors` is a refusal's, in the page's order.
 */
export function deskFormPage(
  facts: DeskPageFacts,
  typed: DeskTyped,
  errors: readonly DeskFieldError[] = [],
): string {
  const byField = new Map<string, string>();
  for (const error of errors) {
    if (!byField.has(error.field)) {
      byField.set(error.field, error.message);
    }
  }
  const title = `${errors.length > 0 ? DESK_ERROR_TITLE_PREFIX : ""}${DESK_TITLE}`;
  return page(
    title,
    `${errorSummary(errors)}
<h1 class="kt-desk__h1">${escapeHtml(DESK_FORM.heading)}</h1>
<p class="kt-desk__lead">${escapeHtml(DESK_FORM.lead(facts.dealershipName))}</p>
${carBlock(facts)}
<p class="kt-desk__small">${escapeHtml(DESK_FORM.carHint)}</p>
<form class="kt-desk__form" method="post" novalidate>
<input type="hidden" name="step" value="review">
<fieldset class="kt-desk__set">
<legend class="kt-desk__legend">${escapeHtml(DESK_FORM.sections.price)}</legend>
${field({ name: "price", label: DESK_FORM.price, hint: DESK_FORM.priceHint, kind: "amount" }, typed, byField)}
</fieldset>
${rowsFieldset("fee", DESK_FORM.sections.fees, DESK_FORM.feesHint, typed, byField)}
${rowsFieldset("addon", DESK_FORM.sections.addOns, DESK_FORM.addOnsHint, typed, byField)}
${rowsFieldset("credit", DESK_FORM.sections.credits, DESK_FORM.creditsHint, typed, byField)}
<fieldset class="kt-desk__set">
<legend class="kt-desk__legend">${escapeHtml(DESK_FORM.sections.government)}</legend>
${field({ name: "tax", label: DESK_FORM.tax, kind: "amount" }, typed, byField)}
${field({ name: "gov_fees", label: DESK_FORM.govFees, hint: DESK_FORM.govFeesHint, kind: "amount" }, typed, byField)}
</fieldset>
<fieldset class="kt-desk__set">
<legend class="kt-desk__legend">${escapeHtml(DESK_FORM.sections.total)}</legend>
${field({ name: "total", label: DESK_FORM.total, hint: DESK_FORM.totalHint, kind: "amount" }, typed, byField)}
</fieldset>
<fieldset class="kt-desk__set">
<legend class="kt-desk__legend">${escapeHtml(DESK_FORM.sections.car)}</legend>
${field({ name: "vin", label: DESK_FORM.vinLabel, hint: DESK_FORM.vinHint, kind: "vin" }, typed, byField)}
${field({ name: "stock", label: DESK_FORM.stockLabel, hint: DESK_FORM.stockHint, kind: "stock" }, typed, byField)}
</fieldset>
<p class="kt-desk__small">${escapeHtml(DESK_FORM.privacy)}</p>
<div class="kt-desk__act"><button class="btn btn--lg btn--block" type="submit">${escapeHtml(DESK_FORM.continue)}</button></div>
</form>`,
  );
}

/** Every typed value as a hidden field, so the review's buttons post the same form again. */
function carried(typed: DeskTyped): string {
  return deskFieldNames()
    .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(typed[name] ?? "")}">`)
    .join("\n");
}

/**
 * The check before anything is stored: each line as it will be stored, the lines added up beside
 * the typed total, and whether they agree. Send quote is offered only when they do.
 */
export function deskReviewPage(facts: DeskPageFacts, quote: DeskQuote, typed: DeskTyped): string {
  const sum = deskSumCents(quote);
  const difference = Math.abs(quote.totalCents - sum);
  const rows = deskRows(quote)
    .map(
      (row) =>
        `<tr><th scope="row">${escapeHtml(row.name)}</th><td>${escapeHtml(deskDollars(row.cents))}</td></tr>`,
    )
    .join("\n");
  // The car as the quote will name it: the VIN typed is the car's (readDeskForm), and the stock
  // number is the one typed, which is what the Desk row's words carry.
  const shown: DeskPageFacts = {
    dealershipName: facts.dealershipName,
    car: { ...facts.car, stockNumber: quote.stockNumber },
  };
  const verdict =
    difference === 0
      ? `<p class="kt-desk__verdict kt-desk__verdict--ok">${escapeHtml(DESK_REVIEW.addsUp)}</p>`
      : `<p class="kt-desk__verdict kt-desk__verdict--off" role="alert">${escapeHtml(DESK_REVIEW.doesNotAddUp(deskDollars(difference)))}</p>`;
  const send =
    difference === 0
      ? `<form method="post">
<input type="hidden" name="step" value="send">
${carried(typed)}
<button class="btn btn--lg btn--block" type="submit">${escapeHtml(DESK_REVIEW.send)}</button>
</form>`
      : "";
  return page(
    DESK_TITLE,
    `<h1 class="kt-desk__h1">${escapeHtml(DESK_REVIEW.heading)}</h1>
<p class="kt-desk__lead">${escapeHtml(DESK_REVIEW.lead)}</p>
${carBlock(shown)}
<table class="kt-desk__table">
<caption class="sr">${escapeHtml(DESK_REVIEW.heading)}</caption>
<tbody>
${rows}
</tbody>
<tbody class="kt-desk__sums">
<tr><th scope="row">${escapeHtml(DESK_REVIEW.linesTotal)}</th><td>${escapeHtml(deskDollars(sum))}</td></tr>
<tr><th scope="row">${escapeHtml(DESK_REVIEW.statedTotal)}</th><td>${escapeHtml(deskDollars(quote.totalCents))}</td></tr>
</tbody>
</table>
${verdict}
<div class="kt-desk__act">
${send}
<form method="post">
<input type="hidden" name="step" value="edit">
${carried(typed)}
<button class="btn btn--lg btn--block${difference === 0 ? " btn--line" : ""}" type="submit">${escapeHtml(DESK_REVIEW.change)}</button>
</form>
</div>`,
  );
}

/** After Send quote: what happens next. */
export function deskSentPage(): string {
  return notice({ title: DESK_SENT.heading, heading: DESK_SENT.heading, lines: DESK_SENT.lines });
}

/** The one page for every link that cannot take a quote: the same bytes for all. */
export function deskClosedPage(): string {
  return notice(DESK_CLOSED);
}

/** Past the day's limit of quotes on one link. */
export function deskCapPage(): string {
  return notice(DESK_CAP);
}
