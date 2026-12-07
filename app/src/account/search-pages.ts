// The search page of the account (docs/searches.md, "The search on the website"): the customer's
// searches, each with its words and its state and with Change, Pause or Resume, and Stop; a short
// form that saves one; and "Or describe it", a sentence the listings provider reads into the form
// for the customer to check and save. It shows no car: the cars go by email or text.
//
// A private page (src/site/policy.ts): no script, no inline style, nothing from another site. It is
// a page under the Plan view, with Back over its heading as the card page has, and is built from
// the Cars view's parts: the rows of a name, a line under it and buttons at the right, and the
// form in a card. Every word is fixed here, and every value written into the page that is not (a
// search's words, what the customer typed, the form token) goes through escapeHtml.

import type { FormProblem, SearchForm, WebSearchView } from "../searches/web.js";
import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { accountFrame, backTo, identityOf } from "./account-frame.js";

export const SEARCH_PATH = "/account/search";
export const SEARCH_SAVE_PATH = "/account/search/save";
export const SEARCH_DESCRIBE_PATH = "/account/search/describe";
export const SEARCH_PAUSE_PATH = "/account/search/pause";
export const SEARCH_RESUME_PATH = "/account/search/resume";
export const SEARCH_STOP_PATH = "/account/search/stop";

/** Where the form is on the page, so that a refusal's line is on the screen. */
const FORM_ANCHOR = "search-form";

export const SEARCH_WORDS = {
  title: "Searches",
  lead: "Tell Ambaron the car you want. It checks the listings for you and tells you when a car is worth a look.",
  yours: "Your searches",
  none: "No searches yet. Fill in the form below, or describe the car in a sentence.",
  newSearch: "New search",
  changeSearch: "Change search",
  describe: "Or describe it",
  describeHint:
    "Write the car you want in a sentence. Ambaron fills in the form for you to check and save.",
  describeLabel: "The car you want",
  describeButton: "Fill in the form",
  filled: "Check the form, then save your search.",
  save: "Save search",
  saveChange: "Save changes",
  cancel: "Cancel",
  change: "Change",
  pause: "Pause",
  resume: "Resume",
  stop: "Stop",
  paused: "Paused. It won't be checked until you resume it.",
  firstCheck: "Running. Its first check is being scheduled.",
  mailOff: "You stopped this search's emails.",
  allMailOff: "You stopped email from Ambaron, so your searches won't email you.",
} as const;

/** The state line of a running search, with its next check in the customer's own time. */
export function nextCheckLine(at: Date, timezone: string): string {
  const when = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(at);
  return `Running. Next check ${when}.`;
}

/** Said at the plan's limit, in place of the form for a new search. */
export function searchLimitLine(max: number): string {
  return `Your plan runs ${max} ${max === 1 ? "search" : "searches"} at a time. Stop one to start another.`;
}

/** Why a form was refused, as the customer reads it. */
export type SearchProblem =
  | FormProblem
  | "at_limit"
  | "provider"
  | "not_found"
  | "gone"
  | "too_short"
  | "not_read";

export function searchProblemLine(problem: SearchProblem, max: number): string {
  switch (problem) {
    case "make":
      return "Enter a make, such as Honda, up to 40 characters.";
    case "years":
      return "Enter model years as four digits, the oldest first, up to next year.";
    case "price":
      return "Enter the highest price as a whole number of dollars.";
    case "mileage":
      return "Enter the highest mileage as a whole number of miles.";
    case "zip":
      return "Enter a five-digit ZIP code.";
    case "miles":
      return "Enter how far to look, from 1 to 500 miles.";
    case "at_limit":
      return searchLimitLine(max);
    case "provider":
      return "Car listings can't be searched right now. Try again in a few minutes.";
    case "not_found":
      return "No listings match that make or model. Check the spelling and try again.";
    case "gone":
      return "That search has ended. Start a new one below.";
    case "too_short":
      return "Write a few words about the car you want.";
    case "not_read":
      return "Ambaron couldn't tell which car you mean. Fill in the form instead.";
  }
}

export interface SearchPageInput {
  who: { email: string | undefined; maskedPhone: string | undefined };
  formToken: string;
  searches: readonly WebSearchView[];
  max: number;
  allMailOff: boolean;
  /** The customer's timezone, for the next check's time. */
  timezone: string;
  /** What the form shows: empty, a search to change, a sentence read, or a refused form. */
  form: SearchForm;
  /** The search the form changes, when it changes one. */
  changing?: string | undefined;
  /** The sentence typed into "Or describe it", to show again. */
  sentence?: string | undefined;
  /** A refusal's line, and whether it was the sentence's or the form's. */
  problem?: { problem: SearchProblem; of: "form" | "sentence" } | undefined;
  /** True when the form was just filled from a sentence. */
  filled?: boolean | undefined;
}

function problemOf(id: string, text: string): string {
  return `<p class="kt-account__error" id="${id}" role="alert">${escapeHtml(text)}</p>\n`;
}

function actForm(path: string, token: string, id: string, words: string, name: string): string {
  return `<form class="kt-account__actform" method="post" action="${path}">
<input type="hidden" name="form" value="${token}">
<input type="hidden" name="search" value="${escapeHtml(id)}">
<button class="btn btn--line btn--sm" type="submit">${words}<span class="sr"> ${escapeHtml(name)}</span></button>
</form>`;
}

function searchRow(search: WebSearchView, token: string, timezone: string): string {
  const state =
    search.status === "paused"
      ? SEARCH_WORDS.paused
      : search.nextCheckAt === null
        ? SEARCH_WORDS.firstCheck
        : nextCheckLine(search.nextCheckAt, timezone);
  const lines = [...search.details, state, ...(search.mailOff ? [SEARCH_WORDS.mailOff] : [])];
  return `<div class="kt-account__way kt-account__way--plain">
<div class="kt-account__text">
<p class="kt-account__name">${escapeHtml(search.words)}</p>
${lines.map((line) => `<p class="kt-account__desc">${escapeHtml(line)}</p>`).join("\n")}
</div>
<div class="kt-account__searchacts">
<a class="btn btn--line btn--sm" href="${SEARCH_PATH}?change=${escapeHtml(search.id)}#${FORM_ANCHOR}">${SEARCH_WORDS.change}<span class="sr"> ${escapeHtml(search.words)}</span></a>
${
  search.status === "paused"
    ? actForm(SEARCH_RESUME_PATH, token, search.id, SEARCH_WORDS.resume, search.words)
    : actForm(SEARCH_PAUSE_PATH, token, search.id, SEARCH_WORDS.pause, search.words)
}
${actForm(SEARCH_STOP_PATH, token, search.id, SEARCH_WORDS.stop, search.words)}
</div>
</div>`;
}

/** One text field of the form. */
function field(
  id: string,
  name: keyof SearchForm,
  label: string,
  value: string,
  wrong: boolean,
  extra = "",
): string {
  return `<div class="kt-field${wrong ? " kt-account__field--wrong" : ""}">
<label for="${id}">${label}</label>
<input type="text" id="${id}" name="${name}" value="${escapeHtml(value)}" autocomplete="off"${extra}${wrong ? ' aria-invalid="true" aria-describedby="form-problem"' : ""}>
</div>`;
}

function searchForm(input: SearchPageInput, token: string): string {
  const form = input.form;
  const problem = input.problem?.of === "form" ? input.problem.problem : undefined;
  const wrong = (one: FormProblem) => problem === one;
  const condition = (value: string, words: string) =>
    `<option value="${value}"${form.condition === value ? " selected" : ""}>${words}</option>`;
  const numeric = ' inputmode="numeric"';
  return `<section class="kt-account__sec" id="${FORM_ANCHOR}" aria-labelledby="search-form-h">
<h2 class="kt-account__h" id="search-form-h">${input.changing ? SEARCH_WORDS.changeSearch : SEARCH_WORDS.newSearch}</h2>
<div class="kt-account__card">
<form class="kt-account__carform" method="post" action="${SEARCH_SAVE_PATH}#${FORM_ANCHOR}">
<input type="hidden" name="form" value="${token}">
${input.changing ? `<input type="hidden" name="replaces" value="${escapeHtml(input.changing)}">\n` : ""}${input.filled ? `<p class="kt-account__desc" role="status">${SEARCH_WORDS.filled}</p>\n` : ""}<div class="kt-account__pair kt-account__pair--even">
${field("search-make", "make", "Make", form.make, wrong("make"), ' maxlength="40" required')}
${field("search-model", "model", "Model (optional)", form.model, false, ' maxlength="40"')}
</div>
<div class="kt-account__pair kt-account__pair--even">
${field("search-year-from", "yearFrom", "Years from", form.yearFrom, wrong("years"), `${numeric} maxlength="4"`)}
${field("search-year-to", "yearTo", "Years to", form.yearTo, wrong("years"), `${numeric} maxlength="4"`)}
</div>
<div class="kt-account__pair kt-account__pair--even">
${field("search-price", "priceMax", "Highest price", form.priceMax, wrong("price"), `${numeric} maxlength="12"`)}
${field("search-mileage", "milesMax", "Highest mileage", form.milesMax, wrong("mileage"), `${numeric} maxlength="12"`)}
</div>
<div class="kt-field">
<label for="search-condition">New or used</label>
<select id="search-condition" name="condition">
${condition("either", "Either")}
${condition("new", "New")}
${condition("used", "Used")}
</select>
</div>
<div class="kt-account__pair kt-account__pair--even">
${field("search-zip", "zip", "ZIP code", form.zip, wrong("zip"), `${numeric} maxlength="5" required`)}
${field("search-miles", "miles", "Within (miles)", form.miles, wrong("miles"), `${numeric} maxlength="3"`)}
</div>
${problem ? problemOf("form-problem", searchProblemLine(problem, input.max)) : ""}<div class="kt-account__searchacts">
<button class="btn btn--lg" type="submit">${input.changing ? SEARCH_WORDS.saveChange : SEARCH_WORDS.save}</button>
${input.changing ? `<a class="kt-account__keep" href="${SEARCH_PATH}">${SEARCH_WORDS.cancel}</a>` : ""}
</div>
</form>
</div>
</section>`;
}

function describeForm(input: SearchPageInput, token: string): string {
  const problem = input.problem?.of === "sentence" ? input.problem.problem : undefined;
  return `<section class="kt-account__sec" aria-labelledby="search-describe-h">
<h2 class="kt-account__h" id="search-describe-h">${SEARCH_WORDS.describe}</h2>
<div class="kt-account__card">
<form class="kt-account__carform" method="post" action="${SEARCH_DESCRIBE_PATH}#${FORM_ANCHOR}">
<input type="hidden" name="form" value="${token}">
${input.changing ? `<input type="hidden" name="replaces" value="${escapeHtml(input.changing)}">\n` : ""}<p class="kt-account__desc" id="describe-hint">${SEARCH_WORDS.describeHint}</p>
<div class="kt-field${problem ? " kt-account__field--wrong" : ""}">
<label for="search-sentence">${SEARCH_WORDS.describeLabel}</label>
<input type="text" id="search-sentence" name="sentence" maxlength="200" autocomplete="off" value="${escapeHtml(input.sentence ?? "")}"${problem ? ' aria-invalid="true" aria-describedby="describe-hint describe-problem"' : ' aria-describedby="describe-hint"'}>
</div>
<input type="hidden" name="zip" value="${escapeHtml(input.form.zip)}">
${problem ? problemOf("describe-problem", searchProblemLine(problem, input.max)) : ""}<button class="btn btn--line btn--lg" type="submit">${SEARCH_WORDS.describeButton}</button>
</form>
</div>
</section>`;
}

/** The search page, at /account/search. */
export function searchPage(input: SearchPageInput): string {
  const token = escapeHtml(input.formToken);
  const running = input.searches.filter((search) => search.status === "active").length;
  // A change takes no new place; a new search needs one.
  const full = input.changing === undefined && running >= input.max;
  const rows =
    input.searches.length === 0
      ? `<p class="kt-account__stays">${SEARCH_WORDS.none}</p>`
      : input.searches.map((search) => searchRow(search, token, input.timezone)).join("\n");
  const notes = [
    ...(input.allMailOff ? [SEARCH_WORDS.allMailOff] : []),
    ...(full ? [searchLimitLine(input.max)] : []),
  ];
  const list = `<section class="kt-account__sec" aria-labelledby="search-yours">
<h2 class="kt-account__h" id="search-yours">${SEARCH_WORDS.yours}</h2>
<div class="kt-account__card">
${rows}
${notes.map((note) => `<p class="kt-account__note">${escapeHtml(note)}</p>`).join("\n")}
</div>
</section>`;
  const forms = full ? "" : `\n${searchForm(input, token)}\n${describeForm(input, token)}`;
  return sitePage({
    title: "Your searches | Ambaron",
    kind: "private",
    current: "account",
    signedIn: true,
    styles: ["css/account.css"],
    body: accountFrame({
      titleId: "account-title",
      head: identityOf(input.who),
      main: `${backTo("plan")}
<h1 class="kt-account__title" id="account-title">${SEARCH_WORDS.title}</h1>
<p class="kt-account__lead">${SEARCH_WORDS.lead}</p>
<div class="kt-account__view">
${list}${forms}
</div>`,
    }),
  });
}
