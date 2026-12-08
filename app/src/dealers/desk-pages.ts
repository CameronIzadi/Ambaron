// The pages of the Desk link (docs/desk.md, "The pages"): the form a dealership types its
// itemized out-the-door price into, the page that shows it back before anything is stored, and
// the answers. All are private pages (src/site/policy.ts): no script, nothing loaded from another
// site, no-store, no referrer, noindex, and every value from a row or a form escaped. No page
// holds the link's token: each form posts back to the address the page was opened at.
//
// The form's mechanics follow the GOV.UK Design System's patterns, read 2026-12-08: validation on
// the server only; after a refusal an error summary at the top whose links go to the fields, each
// field's own message above it with "Error:" for a screen reader, and "Error: " before the page's
// title; a review page before the one button that sends, with a way back to edit. Its words are
// American (src/dealers/desk-wording.ts says from where): "Review your quote", "Edit quote",
// "Submit quote". What the review carries between the two pages is the typed values as hidden
// fields, so nothing is stored before Submit quote (GOV.UK keeps them in a session; this page has
// none).
//
// The look is a quote sheet (site/css/desk.css says which companies' pages it was made from):
// what the quote is for at the left, and a white sheet at the right whose every line is its label
// and its amount on one row, the amounts right-aligned. A group's first row is always shown and
// its further rows sit folded in a <details>, which is open whenever one of them holds a value or
// an error, so nothing typed is ever out of sight and nothing needs a script.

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
  deskLines,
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

/** What every page of an open link shows: the dealership, the car and the buyer's ZIP, from stored rows. */
export interface DeskPageFacts {
  dealershipName: string;
  car: DeskCar;
  /** The ZIP code the vehicle would be registered in; null when none is stored, and not shown. */
  zip: string | null;
}

const id = (field: string) => `desk-${field.replaceAll("_", "-")}`;

function page(title: string, top: string, say: string, sheet: string): string {
  return sitePage({
    title: `${escapeHtml(title)} | Ambaron`,
    kind: "private",
    navLinks: false,
    styles: ["css/desk.css"],
    body: `<section class="kt-desk">
<div class="kt-desk__in">
${top}<div class="kt-desk__say">
${say}
</div>
<div class="kt-desk__sheet">
${sheet}
</div>
</div>
</section>`,
  });
}

/**
 * A notice to a dealership: the site's notice card (signin.css, after Perplexity's dialog) on the
 * painted sky alone. The buyers' notices stand in front of a buyer's product out of focus; a
 * dealership is not a buyer, so its notices show none of it.
 */
function notice(words: { title: string; heading: string; lines: readonly string[] }): string {
  const lines = words.lines
    .map((line) => `<p class="kt-signin__lead">${escapeHtml(line)}</p>`)
    .join("\n");
  return sitePage({
    title: `${escapeHtml(words.title)} | Ambaron`,
    kind: "private",
    navLinks: false,
    styles: ["css/signin.css"],
    body: `<section class="kt-signin kt-signin--notice">
<div class="kt-signin__n">
<div class="kt-signin__ground" aria-hidden="true">
<span class="kt-signin__sky"></span>
</div>
<div class="kt-signin__card">
<span class="ip__avatar" aria-hidden="true">A</span>
<h1 class="kt-signin__cardh1">${escapeHtml(words.heading)}</h1>
${lines}
</div>
</div>
</section>`,
  });
}

/** The car, as every page of an open link shows it, with the ZIP it would be registered in. */
function carBlock(facts: DeskPageFacts): string {
  const { car } = facts;
  const stock = car.stockNumber
    ? `<div><dt>${escapeHtml(DESK_FORM.stockLabel)}</dt><dd>${escapeHtml(car.stockNumber)}</dd></div>`
    : "";
  const zip = facts.zip
    ? `<div><dt>${escapeHtml(DESK_FORM.zipLabel)}</dt><dd class="kt-desk__mono">${escapeHtml(facts.zip)}</dd></div>\n`
    : "";
  return `<dl class="kt-desk__car">
<div class="kt-desk__carname"><dt>${escapeHtml(DESK_FORM.carLabel)}</dt><dd>${escapeHtml(carName(car))}</dd></div>
<div><dt>${escapeHtml(DESK_FORM.vinLabel)}</dt><dd class="kt-desk__mono">${escapeHtml(car.vin)}</dd></div>
${stock}${zip}</dl>`;
}

/** The error summary (GOV.UK's mechanism): its links go to the fields, in the page's order. */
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
</div>
`;
}

type InputKind = "amount" | "credit" | "label" | "vin" | "stock";

/** One input, its own attributes by kind, the typed value written back escaped. */
function input(
  name: string,
  kind: InputKind,
  typed: DeskTyped,
  describedBy: readonly string[],
  invalid: boolean,
): string {
  const attributes =
    kind === "amount" || kind === "credit"
      ? `type="text" inputmode="decimal" autocomplete="off" spellcheck="false" maxlength="${DESK_AMOUNT_MAX}"`
      : kind === "label"
        ? `type="text" autocomplete="off" maxlength="${DESK_LABEL_MAX}"`
        : kind === "vin"
          ? 'type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="17"'
          : 'type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="40"';
  const tag = `<input class="kt-desk__input" id="${id(name)}" name="${name}" ${attributes} value="${escapeHtml(typed[name] ?? "")}"${describedBy.length > 0 ? ` aria-describedby="${describedBy.join(" ")}"` : ""}${invalid ? ' aria-invalid="true"' : ""}>`;
  if (kind !== "amount" && kind !== "credit") {
    return tag;
  }
  // The currency mark is drawn beside the figure and read by nobody: the label says "Amount".
  const mark = kind === "credit" ? "−$" : "$";
  return `<span class="kt-desk__money${kind === "credit" ? " kt-desk__money--credit" : ""}"><span class="kt-desk__cur" aria-hidden="true">${mark}</span>${tag}</span>`;
}

/** A field's own message, with "Error:" for a screen reader only (GOV.UK). */
function message(name: string, error: string): string {
  return `<p class="kt-desk__error" id="${id(name)}-error"><span class="sr">Error:</span> ${escapeHtml(error)}</p>`;
}

/**
 * A line the form always has (the price, the tax, the government fees, the total): its label and
 * hint at the left and its amount at the right, on one row at every width.
 */
function fixedLine(
  name: string,
  label: string,
  hint: string | undefined,
  typed: DeskTyped,
  errors: ReadonlyMap<string, string>,
  total = false,
): string {
  const error = errors.get(name);
  const describedBy = [hint ? `${id(name)}-hint` : "", error ? `${id(name)}-error` : ""].filter(
    Boolean,
  );
  const hintTag = hint
    ? `<p class="kt-desk__hint" id="${id(name)}-hint">${escapeHtml(hint)}</p>`
    : "";
  return `<div class="kt-desk__line${total ? " kt-desk__line--total" : ""}${error ? " kt-desk__line--error" : ""}">
${error ? message(name, error) : ""}<div class="kt-desk__linetext"><label class="kt-desk__label" for="${id(name)}">${escapeHtml(label)}</label>${hintTag}</div>
${input(name, "amount", typed, describedBy, error !== undefined)}
</div>`;
}

/** One row of a repeated group: what it is for and its amount, side by side. */
function row(
  kind: DeskRowKind,
  n: number,
  typed: DeskTyped,
  errors: ReadonlyMap<string, string>,
): string {
  const labelName = `${kind}_label_${n}`;
  const amountName = `${kind}_amount_${n}`;
  const labelError = errors.get(labelName);
  const amountError = errors.get(amountName);
  const failed = labelError !== undefined || amountError !== undefined;
  return `<div class="kt-desk__row${failed ? " kt-desk__row--error" : ""}">
${labelError ? message(labelName, labelError) : ""}${amountError ? message(amountName, amountError) : ""}<div class="kt-desk__cell"><label class="sr" for="${id(labelName)}">${escapeHtml(`${DESK_FORM.rowLabel} ${n}`)}</label>${input(labelName, "label", typed, labelError ? [`${id(labelName)}-error`] : [], labelError !== undefined)}</div>
<div class="kt-desk__cell"><label class="sr" for="${id(amountName)}">${escapeHtml(`${DESK_FORM.rowAmount} ${n}`)}</label>${input(amountName, kind === "credit" ? "credit" : "amount", typed, amountError ? [`${id(amountName)}-error`] : [], amountError !== undefined)}</div>
</div>`;
}

/** Whether a row holds anything typed or a refusal, so its fold must stand open. */
function rowInUse(
  kind: DeskRowKind,
  n: number,
  typed: DeskTyped,
  errors: ReadonlyMap<string, string>,
): boolean {
  return [`${kind}_label_${n}`, `${kind}_amount_${n}`].some(
    (name) => (typed[name] ?? "").trim() !== "" || errors.has(name),
  );
}

function rowsGroup(
  kind: DeskRowKind,
  legend: string,
  hint: string,
  typed: DeskTyped,
  errors: ReadonlyMap<string, string>,
): string {
  const rest = Array.from({ length: DESK_ROWS[kind] - 1 }, (_, at) => at + 2);
  const open = rest.some((n) => rowInUse(kind, n, typed, errors));
  const folded =
    rest.length === 0
      ? ""
      : `<details class="kt-desk__more"${open ? " open" : ""}>
<summary class="kt-desk__moresum">${escapeHtml(DESK_FORM.more[kind])}</summary>
${rest.map((n) => row(kind, n, typed, errors)).join("\n")}
</details>`;
  return `<fieldset class="kt-desk__set" aria-describedby="desk-${kind}-hint">
<legend class="kt-desk__legend">${escapeHtml(legend)}</legend>
<p class="kt-desk__hint" id="desk-${kind}-hint">${escapeHtml(hint)}</p>
<div class="kt-desk__rowhead" aria-hidden="true"><span>${escapeHtml(DESK_FORM.rowLabel)}</span><span>${escapeHtml(DESK_FORM.rowAmount)}</span></div>
${row(kind, 1, typed, errors)}
${folded}
</fieldset>`;
}

/** A field of the car's (the VIN, the stock number): its label, hint and message above it. */
function carField(
  name: "vin" | "stock",
  label: string,
  hint: string,
  typed: DeskTyped,
  errors: ReadonlyMap<string, string>,
): string {
  const error = errors.get(name);
  const describedBy = [`${id(name)}-hint`, error ? `${id(name)}-error` : ""].filter(Boolean);
  return `<div class="kt-desk__field${error ? " kt-desk__field--error" : ""}">
<label class="kt-desk__label" for="${id(name)}">${escapeHtml(label)}</label>
<p class="kt-desk__hint" id="${id(name)}-hint">${escapeHtml(hint)}</p>
${error ? message(name, error) : ""}${input(name, name, typed, describedBy, error !== undefined)}
</div>`;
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
    errorSummary(errors),
    `<h1 class="kt-desk__h1">${escapeHtml(DESK_FORM.heading)}</h1>
<p class="kt-desk__lead">${escapeHtml(DESK_FORM.lead(facts.dealershipName, facts.zip))}</p>
${carBlock(facts)}
<p class="kt-desk__small">${escapeHtml(DESK_FORM.carHint)}</p>`,
    `<form class="kt-desk__form" method="post" novalidate>
<input type="hidden" name="step" value="review">
<div class="kt-desk__set kt-desk__set--price">
${fixedLine("price", DESK_FORM.price, DESK_FORM.priceHint, typed, byField)}
</div>
${rowsGroup("fee", DESK_FORM.sections.fees, DESK_FORM.feesHint, typed, byField)}
${rowsGroup("addon", DESK_FORM.sections.addOns, DESK_FORM.addOnsHint, typed, byField)}
${rowsGroup("credit", DESK_FORM.sections.credits, DESK_FORM.creditsHint, typed, byField)}
<fieldset class="kt-desk__set">
<legend class="kt-desk__legend">${escapeHtml(DESK_FORM.sections.government)}</legend>
${fixedLine("tax", DESK_FORM.tax, DESK_FORM.taxHint, typed, byField)}
${fixedLine("gov_fees", DESK_FORM.govFees, DESK_FORM.govFeesHint, typed, byField)}
</fieldset>
<div class="kt-desk__set kt-desk__set--total">
${fixedLine("total", DESK_FORM.total, DESK_FORM.totalHint, typed, byField, true)}
</div>
<fieldset class="kt-desk__set kt-desk__set--car">
<legend class="kt-desk__legend">${escapeHtml(DESK_FORM.sections.car)}</legend>
<div class="kt-desk__carfields">
${carField("vin", DESK_FORM.vinLabel, DESK_FORM.vinHint, typed, byField)}
${carField("stock", DESK_FORM.stockLabel, DESK_FORM.stockHint, typed, byField)}
</div>
</fieldset>
<div class="kt-desk__act"><button class="btn btn--lg btn--block" type="submit">${escapeHtml(DESK_FORM.continue)}</button></div>
<p class="kt-desk__small kt-desk__privacy">${escapeHtml(DESK_FORM.privacy)}</p>
</form>`,
  );
}

/** Every typed value as a hidden field, so the review's buttons post the same form again. */
function carried(typed: DeskTyped): string {
  return deskFieldNames()
    .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(typed[name] ?? "")}">`)
    .join("\n");
}

/** The review's groups: each line under its kind, in the form's order, by the dealer's label. */
function reviewGroups(quote: DeskQuote): string {
  const lines = deskLines(quote);
  const amountRow = (label: string, cents: number) =>
    `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(deskDollars(cents))}</td></tr>`;
  const group = (heading: string | null, rows: readonly { label: string; cents: number }[]) =>
    rows.length === 0
      ? ""
      : `<tbody class="kt-desk__group">
${heading ? `<tr class="kt-desk__grouph"><th scope="rowgroup" colspan="2">${escapeHtml(heading)}</th></tr>\n` : ""}${rows.map((line) => amountRow(line.label, line.cents)).join("\n")}
</tbody>`;
  const of = (...kinds: string[]) => lines.filter((line) => kinds.includes(line.kind));
  return [
    group(null, of("price")),
    group(DESK_FORM.sections.fees, of("dealer_fee")),
    group(DESK_FORM.sections.addOns, of("add_on")),
    group(DESK_FORM.sections.credits, of("discount", "trade_in")),
    group(DESK_FORM.sections.government, of("tax", "state_fee")),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * The check before anything is stored: the total typed, each line under its kind as it will be
 * stored, the lines added up beside the entered total, and whether they agree. Submit quote is
 * offered only when they do; when they do not, the page is a refusal, its title says so, and its
 * lead names no button (DESK_REVIEW.leadMismatch).
 */
export function deskReviewPage(facts: DeskPageFacts, quote: DeskQuote, typed: DeskTyped): string {
  const sum = deskSumCents(quote);
  const difference = Math.abs(quote.totalCents - sum);
  // The car as the quote will name it: the VIN typed is the car's (readDeskForm), and the stock
  // number is the one typed, which is what the Desk row's words carry.
  const shown: DeskPageFacts = {
    dealershipName: facts.dealershipName,
    car: { ...facts.car, stockNumber: quote.stockNumber },
    zip: facts.zip,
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
    `${difference === 0 ? "" : DESK_ERROR_TITLE_PREFIX}${DESK_TITLE}`,
    "",
    `<h1 class="kt-desk__h1">${escapeHtml(DESK_REVIEW.heading)}</h1>
<p class="kt-desk__lead">${escapeHtml(difference === 0 ? DESK_REVIEW.lead : DESK_REVIEW.leadMismatch)}</p>
${carBlock(shown)}`,
    `<p class="kt-desk__big"><span>${escapeHtml(DESK_FORM.total)}</span><strong>${escapeHtml(deskDollars(quote.totalCents))}</strong></p>
<table class="kt-desk__table">
<caption class="sr">${escapeHtml(DESK_REVIEW.heading)}</caption>
${reviewGroups(quote)}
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

/** After Submit quote: what happens next. */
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
