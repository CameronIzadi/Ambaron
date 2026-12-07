// The free check's pages (docs/check.md, "The pages"): the form at /check, the private result at
// /check/r/<id>, the share page at /c/<token>, and the answers to the result's two buttons. Every
// sentence here is in the step's wording list. Every value written into a page is escaped. The
// share page and the card name no business, person, city or VIN; the private result may name the
// business (the lead's answer B8 of 2026-12-06).
//
// The look is a first build in the site's frame, plain on purpose: the examination and the mocks
// for these pages go to Cameron at the step's second stop, and the look is built on his word.

import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { exampleResult } from "./example.js";
import { markedResult } from "./marks.js";
import type { CheckRefusal } from "./service.js";
import type { StoredCheck } from "./store.js";
import type { CheckKind, Finding } from "./types.js";
import { cardMarkup, DROP_WORDS, documentMarkup, summaryMarkup } from "./view.js";
import { findingWords } from "./wording.js";

export const CHECK_PATH = "/check";
export const RESULT_PATH = "/check/r";
export const SHARE_PATH = "/c";
export const CHECK_STYLES = ["css/check.css"] as const;

/**
 * How the paid way to get other quotes is named. A placeholder: Cameron has not chosen the names
 * of the restructure's plans (the lead's message of 2026-12-06). Never put it in a route, a table
 * or a file name.
 */
export const PLAN_NAME_PLACEHOLDER: Record<CheckKind, string> = {
  car_quote: "the Buying Pass",
  repair: "a repair job",
};

/** How one finding reads on a page: wording.ts's headline and its longer line. */
export interface FindingWords {
  headline: string;
  detail: string | null;
}
/** A finding's words; with `share`, none of them is a label read off the page. */
export type WordsOf = (finding: Finding, options?: { share?: boolean }) => FindingWords;

export const CHECK_PAGE_WORDS = {
  title: "Check a quote or a repair estimate | Ambaron",
  heading: "Check a dealer quote or a repair estimate",
  lead: "Add a photo of each page, or paste a link. Ambaron reads every figure, checks the arithmetic, the fees and the tax against the rules where the business is, and marks what to ask about.",
  pictures: "Photos of the document",
  picturesHint: "Up to 6 pages, in order. JPEG, PNG or WebP.",
  link: "Or a link to it",
  kind: "What is it?",
  kindCar: "A dealer's quote or buyer's order",
  kindRepair: "A repair estimate or invoice",
  kindEither: "Not sure",
  zip: "Your ZIP code (optional)",
  zipHint:
    "For a car quote, it lets us work out the local sales tax where you will register the car.",
  button: "Check it",
  kept: "We don't keep your photos. We keep the document's line items, with names, phone numbers, addresses and the end of the VIN taken out, to make the checks better.",
} as const;

/** One sentence for each reason there is no result. */
export const REFUSAL_WORDS: Record<CheckRefusal, string> = {
  no_picture: "Add a photo of the document, or paste a link to it.",
  too_many: "That's more than 6 photos. Add up to 6 pages of one document.",
  too_large: "One of the photos is over 10 MB. Try a smaller photo of that page.",
  total_too_large: "The photos come to more than 30 MB in all. Try smaller photos.",
  heic: "That photo is in the HEIC format. Choose it again from Photos so your phone sends a JPEG, or take a screenshot of it.",
  not_a_picture: "One of the files isn't a photo we can read. Use JPEG, PNG or WebP.",
  not_a_link: "That link can't be read. Use the full https address of the page.",
  links_off: "Links can't be checked right now. Add a photo of the document instead.",
  robots_forbid:
    "That site asks automated readers not to open this page. Add a photo of it instead.",
  refused: "That site turned our reader away. Add a photo of the page instead.",
  not_a_page: "That link isn't a web page we can read. Add a photo of the document instead.",
  page_too_large: "That page is too large to read. Add a photo of the document instead.",
  unreadable: "That page couldn't be read. Add a photo of the document instead.",
  no_words: "That page shows no figures we can read. Add a photo of the document instead.",
  limit_address: "You've checked a lot of documents in a short time. Try again later today.",
  limit_everyone: "The check is busier than usual. Try again in a little while.",
  not_a_document:
    "That doesn't look like a dealer quote or a repair estimate. Try a photo of the whole page.",
  not_read: "The document couldn't be read this time. Try again, or try a clearer photo.",
};

export const RESULT_WORDS = {
  titleCar: "Your dealer quote, checked | Ambaron",
  titleRepair: "Your repair estimate, checked | Ambaron",
  headingCar: "Your dealer quote, checked",
  headingRepair: "Your repair estimate, checked",
  from: (name: string) => `From ${name}`,
  card: "The check at a glance",
  checks: "To ask about",
  notes: "Notes",
  none: "Nothing to ask about in the figures we could read.",
  shareHeading: "Share it",
  shareLine: "A share link shows the check without the business's name.",
  shareButton: "Make a share link",
  quotesHeadingCar: "Get quotes from other dealers",
  quotesHeadingRepair: "Get quotes from other shops",
  quotesButton: "Get me other quotes",
  kept: (days: number) => `This page is kept for ${days} days, then deleted.`,
  again: "Check another document",
} as const;

export const SHARE_WORDS = {
  titleCar: "A dealer quote, checked by Ambaron",
  titleRepair: "A repair estimate, checked by Ambaron",
  own: "Check your own quote or estimate",
} as const;

export const QUOTES_WORDS = {
  title: "Other quotes | Ambaron",
  heading: "Other quotes",
  car: `Ambaron asks other dealers for itemised written quotes for you, with ${PLAN_NAME_PLACEHOLDER.car_quote}. Start with a free account.`,
  repair: `Ambaron asks other shops for quotes for you, with ${PLAN_NAME_PLACEHOLDER.repair}. Start with a free account.`,
  button: "Create a free account",
} as const;

function page(options: {
  kind: "public" | "private";
  title: string;
  body: string;
  examples?: boolean;
}): string {
  return sitePage({
    kind: options.kind,
    title: escapeHtml(options.title),
    styles: CHECK_STYLES,
    body: options.body,
    examples: options.examples === true,
  });
}

/** The form, with a sentence above it when the last try had no result. */
export function checkFormPage(refusal?: CheckRefusal, asOf: Date = new Date()): string {
  const w = CHECK_PAGE_WORDS;
  const d = DROP_WORDS;
  const problem =
    refusal === undefined
      ? ""
      : `<p class="kt-check__problem kt-up__problem" role="alert">${escapeHtml(REFUSAL_WORDS[refusal])}</p>`;
  return page({
    kind: refusal === undefined ? "public" : "private",
    title: w.title,
    examples: true,
    body: `<section class="kt-up" aria-labelledby="check-h">
  <div class="wrap kt-up__frame">
    <header class="kt-up__head">
      <h1 class="kt-up__h1" id="check-h">${escapeHtml(w.heading)}</h1>
      <p class="kt-up__lead">${escapeHtml(w.lead)}</p>
    </header>
    ${problem}
    <form class="kt-check__form kt-up__form" method="post" action="${CHECK_PATH}" enctype="multipart/form-data">
      <div class="kt-up__tool">
        <div class="kt-drop">
          <div class="kt-drop__face">
            <span class="kt-drop__pages" aria-hidden="true"><span></span><span></span><span></span></span>
            <span class="kt-drop__btn" aria-hidden="true"><span class="kt-drop__plus"></span>${escapeHtml(d.button)}</span>
            <span class="kt-drop__or" aria-hidden="true">${escapeHtml(d.drop)}</span>
            <span class="kt-drop__hint" id="check-pictures-hint">${escapeHtml(w.picturesHint)}</span>
          </div>
          <label class="sr" for="check-pictures">${escapeHtml(w.pictures)}</label>
          <input class="kt-drop__input" id="check-pictures" name="pictures" type="file" multiple accept="image/jpeg,image/png,image/webp" aria-describedby="check-pictures-hint">
          <div class="kt-drop__reading" aria-hidden="true">
            <span class="kt-drop__skeleton"><i></i><i></i><i></i><i></i></span>
            <span class="kt-drop__readline">${escapeHtml(d.reading)}</span>
          </div>
        </div>
        ${exampleCards(asOf)}
      </div>
      <div class="kt-up__more">
        <div class="kt-field kt-up__link">
          <label for="check-link">${escapeHtml(w.link)}</label>
          <input id="check-link" name="link" type="url" inputmode="url" autocomplete="off" placeholder="https://">
        </div>
        <div class="kt-field kt-up__zip">
          <label for="check-zip">${escapeHtml(w.zip)}</label>
          <input id="check-zip" name="zip" type="text" inputmode="numeric" autocomplete="postal-code" maxlength="5" aria-describedby="check-zip-hint">
          <p class="kt-up__note" id="check-zip-hint">${escapeHtml(w.zipHint)}</p>
        </div>
        <fieldset class="kt-up__kind">
          <legend>${escapeHtml(w.kind)}</legend>
          <label><input type="radio" name="kind" value="car_quote"><span>${escapeHtml(w.kindCar)}</span></label>
          <label><input type="radio" name="kind" value="repair"><span>${escapeHtml(w.kindRepair)}</span></label>
          <label><input type="radio" name="kind" value="" checked><span>${escapeHtml(w.kindEither)}</span></label>
        </fieldset>
      </div>
      <div class="kt-up__go">
        <button class="btn btn--lg kt-up__submit" type="submit">${escapeHtml(w.button)}</button>
        <p class="kt-up__kept">${escapeHtml(w.kept)}</p>
      </div>
    </form>
  </div>
  <div class="kt-drag" aria-hidden="true">
    <span class="kt-drag__art"><span></span></span>
    <span class="kt-drag__line">${escapeHtml(d.dragging)}</span>
  </div>
</section>`,
  });
}

/**
 * What the form shows before anything is chosen, as Photoroom's two tilted cards show a finished
 * result: the example quote's lines with its mark, and the card of its one check, drawn by the
 * result page's own functions from code's own findings (example.ts).
 */
function exampleCards(asOf: Date): string {
  const result = exampleResult(asOf);
  const marked = markedResult(result);
  const index = result.findings.findIndex((finding) => finding.severity === "check");
  const finding = result.findings[index];
  if (finding === undefined) {
    return "";
  }
  const words = findingWords(finding);
  const only = { ...marked, marks: marked.marks.map((ids, i) => (i === index ? ids : [])) };
  return `<div class="kt-up__eg kt-up__eg--doc" aria-hidden="true"><div class="kt-doc">${documentMarkup(only, result.findings, { links: false })}</div></div>
        <ul class="kt-up__eg kt-up__eg--card" aria-hidden="true">${cardMarkup(finding, index, { headline: words.title, detail: words.sentence }, marked, { links: false, id: false })}</ul>`;
}

// No source's citation is printed: a finding's sentence names the law it rests on, and a
// figure from a company's report (CarEdge, docs/estimate.md) is never named to a visitor.
function findingsList(findings: readonly Finding[], wordsOf: WordsOf): string {
  return findings
    .map((finding) => {
      const words = wordsOf(finding);
      const detail = words.detail ? `<p>${escapeHtml(words.detail)}</p>` : "";
      return `<li class="kt-check__finding kt-check__finding--${finding.severity}"><h3>${escapeHtml(words.headline)}</h3>${detail}</li>`;
    })
    .join("\n");
}

function findingsSections(stored: StoredCheck, wordsOf: WordsOf): string {
  const checks = stored.result.findings.filter((finding) => finding.severity === "check");
  const notes = stored.result.findings.filter((finding) => finding.severity === "note");
  const r = RESULT_WORDS;
  const checksBody =
    checks.length === 0
      ? `<p>${escapeHtml(r.none)}</p>`
      : `<ul class="kt-check__findings">${findingsList(checks, wordsOf)}</ul>`;
  const notesBody =
    notes.length === 0
      ? ""
      : `<h2 class="kt-check__h2">${escapeHtml(r.notes)}</h2><ul class="kt-check__findings">${findingsList(notes, wordsOf)}</ul>`;
  return `<h2 class="kt-check__h2">${escapeHtml(r.checks)}</h2>${checksBody}${notesBody}`;
}

/**
 * The private result: the business's name when it was read, the counts, the document as read with
 * its marks beside the findings' cards, then the two buttons, the card as a share shows it, and how
 * long the page is kept.
 */
export function resultPage(stored: StoredCheck, wordsOf: WordsOf, keepDays: number): string {
  const r = RESULT_WORDS;
  const car = stored.result.kind === "car_quote";
  const business =
    stored.result.kind === "car_quote" ? stored.result.reading.dealer : stored.result.reading.shop;
  const name = business.name.state === "read" ? business.name.value : null;
  const id = escapeHtml(stored.id);
  const findings = stored.result.findings;
  const marked = markedResult(stored.result);
  const cards = (severity: Finding["severity"]) =>
    findings
      .map((finding, index) =>
        finding.severity === severity ? cardMarkup(finding, index, wordsOf(finding), marked) : "",
      )
      .join("");
  const checks = findings.some((finding) => finding.severity === "check")
    ? `<ul class="kt-check__findings kt-res__cards">${cards("check")}</ul>`
    : `<p class="kt-res__none">${escapeHtml(r.none)}</p>`;
  const notes = findings.some((finding) => finding.severity === "note")
    ? `<h2 class="kt-res__h2">${escapeHtml(r.notes)}</h2><ul class="kt-check__findings kt-res__cards">${cards("note")}</ul>`
    : "";
  return page({
    kind: "private",
    title: car ? r.titleCar : r.titleRepair,
    body: `<section class="kt-res" aria-labelledby="result-h">
  <div class="wrap kt-res__frame">
    <header class="kt-res__head">
      <h1 class="kt-res__h1" id="result-h">${escapeHtml(car ? r.headingCar : r.headingRepair)}</h1>
      ${name ? `<p class="kt-res__from">${escapeHtml(r.from(name))}</p>` : ""}
      ${summaryMarkup(findings)}
    </header>
    <div class="kt-res__tool">
      <div class="kt-doc kt-res__doc">${documentMarkup(marked, findings)}</div>
      <div class="kt-res__panel">
        <h2 class="kt-res__h2">${escapeHtml(r.checks)}</h2>
        ${checks}
        ${notes}
      </div>
    </div>
    <div class="kt-res__next">
      <div class="kt-res__act">
        <h2 class="kt-res__h2">${escapeHtml(car ? r.quotesHeadingCar : r.quotesHeadingRepair)}</h2>
        <form method="post" action="${RESULT_PATH}/${id}/quotes"><button class="btn btn--lg" type="submit">${escapeHtml(r.quotesButton)}</button></form>
      </div>
      <div class="kt-res__act kt-res__act--share">
        <h2 class="kt-res__h2">${escapeHtml(r.shareHeading)}</h2>
        <p class="kt-res__line">${escapeHtml(r.shareLine)}</p>
        <form method="post" action="${RESULT_PATH}/${id}/share"><button class="btn btn--line btn--lg" type="submit">${escapeHtml(r.shareButton)}</button></form>
        <img class="kt-res__card" src="${RESULT_PATH}/${id}/card.png" width="1200" height="630" alt="${escapeHtml(r.card)}">
      </div>
    </div>
    <div class="kt-res__foot">
      <p class="kt-res__kept">${escapeHtml(r.kept(keepDays))}</p>
      <p><a class="kt-link" href="${CHECK_PATH}">${escapeHtml(r.again)}</a></p>
    </div>
  </div>
</section>`,
  });
}

/** The share page: the findings and the card, with no business's name. */
export function sharePage(stored: StoredCheck, token: string, wordsOf: WordsOf): string {
  const s = SHARE_WORDS;
  const car = stored.result.kind === "car_quote";
  return page({
    kind: "private",
    title: car ? s.titleCar : s.titleRepair,
    body: `<section class="kt-check" aria-labelledby="share-h">
  <div class="wrap kt-check__frame">
    <h1 class="h1" id="share-h">${escapeHtml(car ? s.titleCar : s.titleRepair)}</h1>
    <img class="kt-check__card" src="${SHARE_PATH}/${escapeHtml(token)}/card.png" width="1200" height="630" alt="${escapeHtml(RESULT_WORDS.card)}">
    ${findingsSections(stored, wordsOf)}
    <p><a class="btn btn--dark" href="${CHECK_PATH}">${escapeHtml(s.own)}</a></p>
  </div>
</section>`,
  });
}

/** The answer to "Get me other quotes": what does it, and the way to a free account. */
export function quotesPage(kind: CheckKind): string {
  const q = QUOTES_WORDS;
  return page({
    kind: "private",
    title: q.title,
    body: `<section class="kt-check" aria-labelledby="quotes-h">
  <div class="wrap kt-check__frame">
    <h1 class="h1" id="quotes-h">${escapeHtml(q.heading)}</h1>
    <p class="lead">${escapeHtml(kind === "car_quote" ? q.car : q.repair)}</p>
    <p><a class="btn btn--dark" href="/signup">${escapeHtml(q.button)}</a></p>
  </div>
</section>`,
  });
}
