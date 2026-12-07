// The look of the free check's form and of its private result (docs/check.md, "The pages"). The
// words of both pages stay in pages.ts; the few a look needs that the first build had none for are
// here, each listed in the step's wording list for Cameron to read.
//
// The form is built against Photoroom's background remover (photoroom.com/tools/background-
// remover, read 2026-12-06): one large canvas is the page's object, with one button in it and a
// line about dropping under the button, and two tilted cards outside it show a finished result
// before anything is chosen. The page's own file field covers the canvas, so a file dropped on the
// canvas lands in it with no script; on this public page the site's one script also turns the
// whole window into the field while a file is dragged over it, and lays a reading state over the
// canvas once the form is sent (site/js/site.js), reading no field and sending nothing.
//
// The result is built against Grammarly's free checker and its published pictures of marked text
// (grammarly.com/grammar-check, read 2026-12-06): the visitor's own document is the object, with a
// tint and a rule on the lines a finding rests on, and the findings as cards in a panel beside it,
// each tied to its marks by colour, by the line's own words, and on hover or focus by lighting
// both. The result is a private page with no script, so the tie is in styles alone.

import { escapeHtml } from "../site/html.js";
import { CARD_WORDS } from "./card.js";
import {
  type CardFigure,
  cardFigures,
  DOCUMENT_WORDS,
  type MarkedDocument,
  type MarkedResult,
} from "./marks.js";
import type { Finding, Severity } from "./types.js";
import { CHECK, NOTE } from "./wording.js";

/** The words of the form's canvas and states that the first build had none for. */
export const DROP_WORDS = {
  button: "Add photos",
  drop: "Or drop them here",
  dragging: "Drop your photos to add them",
  reading: "Reading your document",
} as const;

/** How many findings the styles tie to their marks on hover and focus (site/css/check.css). */
export const TIES_MAX = 16;

/** One finding's words, as pages.ts's WordsOf gives them. */
export interface CardWords {
  headline: string;
  detail: string | null;
}

/** Each line id's findings, in the result's order, by index. */
function findingsOfLines(marks: readonly string[][]): Map<string, number[]> {
  const byLine = new Map<string, number[]>();
  marks.forEach((ids, index) => {
    for (const id of ids) {
      byLine.set(id, [...(byLine.get(id) ?? []), index]);
    }
  });
  return byLine;
}

/** The findings whose first marked line holds the figure the card sets off. */
const NAMED_BY_FIRST: ReadonlySet<string> = new Set([
  "payment_does_not_match_terms",
  "finance_charge_does_not_match",
]);

const tie = (index: number) => `kt-t${index + 1}`;
const cardId = (index: number) => `f-${index + 1}`;

/** The document as read, with a mark on each line a finding rests on. */
export function documentMarkup(
  marked: MarkedResult,
  findings: readonly Finding[],
  options: { links: boolean } = { links: true },
): string {
  const byLine = findingsOfLines(marked.marks);
  const title = marked.document.title
    ? `<p class="kt-doc__title">${escapeHtml(marked.document.title)}</p>`
    : "";
  const sections = marked.document.sections
    .map((section) => {
      const lines = section.lines
        .map((line) => {
          const detail = line.detail
            ? ` <span class="kt-doc__detail">${escapeHtml(line.detail)}</span>`
            : "";
          const figure = line.read
            ? `<span class="kt-doc__fig">${escapeHtml(line.figure ?? "")}</span>`
            : `<span class="kt-doc__fig kt-doc__fig--unread">${escapeHtml(DOCUMENT_WORDS.notRead)}</span>`;
          const inner = `<span class="kt-doc__label">${escapeHtml(line.label)}${detail}</span>${figure}`;
          const on = byLine.get(line.id) ?? [];
          const lineClass = `kt-doc__line${line.total ? " kt-doc__line--total" : ""}`;
          if (on.length === 0) {
            return `<li class="${lineClass}" id="${line.id}"><span class="kt-doc__row">${inner}</span></li>`;
          }
          const severity: Severity = on.some((index) => findings[index]?.severity === "check")
            ? "check"
            : "note";
          const classes = `kt-doc__mark kt-doc__mark--${severity} ${on.map(tie).join(" ")}`;
          const first = on[0] ?? 0;
          const mark = options.links
            ? `<a class="${classes}" href="#${cardId(first)}">${inner}</a>`
            : `<span class="${classes}">${inner}</span>`;
          return `<li class="${lineClass}" id="${line.id}">${mark}</li>`;
        })
        .join("");
      return `<div class="kt-doc__sec"><p class="kt-doc__h">${escapeHtml(section.heading)}</p><ul class="kt-doc__lines">${lines}</ul></div>`;
    })
    .join("");
  return `${title}${sections}`;
}

function figureMarkup(figure: CardFigure, kind: "printed" | "held", href: string | null): string {
  const inner = `<span class="kt-card__flabel">${escapeHtml(figure.label)}</span><span class="kt-card__fval">${escapeHtml(figure.value)}</span>`;
  const classes = `kt-card__fig kt-card__fig--${kind}`;
  return href === null
    ? `<span class="${classes}">${inner}</span>`
    : `<a class="${classes}" href="${href}">${inner}</a>`;
}

/** One finding's card: its kind, its title, the figures it sets off, and its sentence. */
export function cardMarkup(
  finding: Finding,
  index: number,
  words: CardWords,
  marked: MarkedResult,
  options: { links: boolean; id: boolean } = { links: true, id: true },
): string {
  const lineIds = marked.marks[index] ?? [];
  const lines = marked.document.sections.flatMap((section) => section.lines);
  // A card's figure is named by its line when it marks one line, or when the first line it marks
  // is the one its figure is (a payment, a finance charge: marks.ts lists that line first).
  const named = lineIds.length === 1 || NAMED_BY_FIRST.has(finding.code);
  const only = named ? lines.find((line) => line.id === lineIds[0]) : undefined;
  const { figure, against } = cardFigures(finding, only?.label ?? words.headline);
  const firstLine = lineIds[0];
  const href = options.links && firstLine !== undefined ? `#${firstLine}` : null;
  const figures =
    figure === null
      ? ""
      : `<p class="kt-card__figs">${figureMarkup(figure, "printed", href)}${against ? figureMarkup(against, "held", null) : ""}</p>`;
  const why = words.detail ? `<p class="kt-card__why">${escapeHtml(words.detail)}</p>` : "";
  const id = options.id ? ` id="${cardId(index)}"` : "";
  return `<li class="kt-check__finding kt-check__finding--${finding.severity} kt-card ${tie(index)}"${id}><p class="kt-card__kind"><span class="kt-card__dot" aria-hidden="true"></span>${finding.severity === "check" ? CHECK : NOTE}</p><h3 class="kt-card__title">${escapeHtml(words.headline)}</h3>${figures}${why}</li>`;
}

/**
 * The heights, in CSS pixels, a document may be given a class for. The result's styles keep a
 * document in view beside a long list of findings (`position: sticky`) only in a window tall
 * enough to show all of its class's height below the site's scroll stop, so a stuck document never
 * hides a line; a longer document is never stuck (site/css/check.css).
 */
export const DOC_FITS = [500, 600, 700, 800, 900, 1000, 1100, 1200] as const;

/**
 * The class for the smallest height in DOC_FITS the document is sure to fit, or null for a longer
 * one. Measured at 960 to 1440 wide (2026-12-06): a line is 47 px, a section's heading and gap
 * about 45, the frame's padding 84 to 90; the guess takes a little more for each. A document whose
 * labels wrap more than that allows is still never hidden: the styles cap a stuck one at the
 * window and let it scroll inside itself.
 */
export function documentFitClass(document: MarkedDocument): string | null {
  const lines = document.sections.reduce((count, section) => count + section.lines.length, 0);
  const guess =
    92 + 50 * lines + 48 * document.sections.length + (document.title === null ? 0 : 56);
  const fits = DOC_FITS.find((height) => guess <= height);
  return fits === undefined ? null : `kt-res__doc--fits-${fits}`;
}

/** The counts at the top of the result: calm when there is nothing to check. */
export function summaryMarkup(findings: readonly Finding[]): string {
  const checks = findings.filter((finding) => finding.severity === "check").length;
  const notes = findings.length - checks;
  const checkClass = checks === 0 ? "kt-res__count--clear" : "kt-res__count--check";
  const notesPart =
    notes === 0
      ? ""
      : `<span class="kt-res__count kt-res__count--note">${escapeHtml(CARD_WORDS.notes(notes))}</span>`;
  return `<p class="kt-res__sum"><span class="kt-res__count ${checkClass}">${escapeHtml(CARD_WORDS.checks(checks))}</span>${notesPart}</p>`;
}
