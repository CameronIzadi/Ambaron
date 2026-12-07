// The look of the free check's private result (docs/check.md, "The pages"). The page's words stay
// in pages.ts; marks.ts holds the few the look needs that the first build had none for.
//
// The result is built against Grammarly's free checker and its published pictures of marked text
// (grammarly.com/grammar-check, read 2026-12-06): the visitor's own document is the object, with a
// tint and a rule on the lines a finding rests on, and the findings as cards in a panel beside it,
// each tied to its marks by colour, by the line's own words, and on hover or focus by lighting
// both. The result is a private page with no script, so the tie is in styles alone.

import { escapeHtml } from "../site/html.js";
import { CARD_WORDS } from "./card.js";
import { type CardFigure, cardFigures, DOCUMENT_WORDS, type MarkedResult } from "./marks.js";
import type { Finding, Severity } from "./types.js";
import { CHECK, NOTE } from "./wording.js";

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
