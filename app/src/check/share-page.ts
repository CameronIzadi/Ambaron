// The free check's share page at /c/<token> (docs/check.md, "The pages"), and the link-preview
// tags its route writes into its head. It names no business, person, city or VIN.
//
// Built against the head of Suno's shared song page (the step's examination, part C): the shared
// thing is the first screen, with nothing above it but the bar; its title once; one quiet line of
// what it is and when; then one row of large actions, the way to make your own first and filled.
// Suno stands its head on the song's own picture blurred; ours stands on the card's own ground
// (`card-render.ts`, `CARD_GROUNDS`), so the page and the preview a pasted link shows are one
// picture, laid out in the page so that it reads at a phone's width. The findings follow in one
// reading column, as Suno's lyrics follow its head. A private page: no script, so no motion but
// CSS, and Suno's head has no entrance motion either.

import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { CARD_WORDS, type CardData, cardDataOf } from "./card.js";
import { CARD_HEIGHT, CARD_WIDTH } from "./card-render.js";
import { CHECK_PATH, RESULT_WORDS, SHARE_PATH, type WordsOf } from "./pages.js";
import { STATE_NAMES } from "./rules.js";
import type { StoredCheck } from "./store.js";
import type { Finding } from "./types.js";

/** The share page's own stylesheet, after the site's shared ones. */
export const SHARE_STYLES = ["css/check-share.css"] as const;

export const SHARE_WORDS = {
  titleCar: "A dealer quote, checked by Ambaron",
  titleRepair: "A repair estimate, checked by Ambaron",
  own: "Check your own quote or estimate",
  findings: "See the findings",
  checked: (date: string) => `Checked ${date}`,
  /** The link preview's description: the result, then the invitation, as Suno's ends its own. */
  previewCar: (checks: string) =>
    `${checks} on this dealer quote. Check your own quote or estimate free with Ambaron.`,
  previewRepair: (checks: string) =>
    `${checks} on this repair estimate. Check your own quote or estimate free with Ambaron.`,
} as const;

/** The longest vehicle line the page writes; a longer reading is left out, not cut. */
const VEHICLE_MAX_CHARS = 60;

/** "2024 Honda CR-V EX" from the fields that were read, or null. */
function vehicleOf(stored: StoredCheck): string | null {
  const vehicle = stored.result.reading.vehicle;
  const parts = [vehicle.year, vehicle.make, vehicle.model, vehicle.trim]
    .map((field) => (field.state === "read" ? (field.value ?? "").replace(/\s+/g, " ").trim() : ""))
    .filter((part) => part !== "");
  const line = parts.join(" ");
  return parts.length >= 2 && line.length <= VEHICLE_MAX_CHARS ? line : null;
}

/** "December 6, 2026", in UTC as the check's time is kept. */
function dayOf(iso: string): string | null {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? null
    : at.toLocaleDateString("en-US", {
        timeZone: "UTC",
        year: "numeric",
        month: "long",
        day: "numeric",
      });
}

function cardOf(stored: StoredCheck, wordsOf: WordsOf): CardData {
  return cardDataOf(stored.result, (finding) => wordsOf(finding).headline);
}

function findingsList(findings: readonly Finding[], wordsOf: WordsOf): string {
  return findings
    .map((finding) => {
      const words = wordsOf(finding);
      const detail = words.detail ? `<p>${escapeHtml(words.detail)}</p>` : "";
      return `<li class="kt-share__finding"><h3>${escapeHtml(words.headline)}</h3>${detail}</li>`;
    })
    .join("\n");
}

function findingsSections(stored: StoredCheck, wordsOf: WordsOf): string {
  const r = RESULT_WORDS;
  const checks = stored.result.findings.filter((finding) => finding.severity === "check");
  const notes = stored.result.findings.filter((finding) => finding.severity === "note");
  const checksBody =
    checks.length === 0
      ? `<p class="kt-share__none">${escapeHtml(r.none)}</p>`
      : `<ul class="kt-share__list">${findingsList(checks, wordsOf)}</ul>`;
  const notesBody =
    notes.length === 0
      ? ""
      : `<div class="kt-share__group"><h2 class="kt-share__h2">${escapeHtml(r.notes)}</h2><ul class="kt-share__list">${findingsList(notes, wordsOf)}</ul></div>`;
  return `<div class="kt-share__group"><h2 class="kt-share__h2">${escapeHtml(r.checks)}</h2>${checksBody}</div>${notesBody}`;
}

/** What a link preview reads: the page's title, the description and the card's alt text. */
export function sharePreviewWords(
  stored: StoredCheck,
  wordsOf: WordsOf,
): { title: string; description: string; imageAlt: string } {
  const s = SHARE_WORDS;
  const car = stored.result.kind === "car_quote";
  const card = cardOf(stored, wordsOf);
  const counts = card.notes ? `${card.checks}, ${card.notes}` : card.checks;
  return {
    title: car ? s.titleCar : s.titleRepair,
    description: car ? s.previewCar(card.checks) : s.previewRepair(card.checks),
    imageAlt: `${card.title}: ${card.total ?? card.totalLabel}. ${counts}.`,
  };
}

/**
 * The link-preview tags for a share page: Open Graph and the large Twitter card, with the card's
 * picture by its absolute address, its size and its alt text. Every value is escaped.
 */
export function sharePreviewTags(
  stored: StoredCheck,
  token: string,
  wordsOf: WordsOf,
  baseUrl: string,
): string {
  const words = sharePreviewWords(stored, wordsOf);
  const page = new URL(`${SHARE_PATH}/${encodeURIComponent(token)}`, baseUrl).href;
  const image = new URL(`${SHARE_PATH}/${encodeURIComponent(token)}/card.png`, baseUrl).href;
  const tag = (attribute: "property" | "name", key: string, value: string) =>
    `<meta ${attribute}="${key}" content="${escapeHtml(value)}">`;
  return [
    tag("property", "og:type", "website"),
    tag("property", "og:site_name", CARD_WORDS.mark),
    tag("property", "og:title", words.title),
    tag("property", "og:description", words.description),
    tag("property", "og:url", page),
    tag("property", "og:image", image),
    tag("property", "og:image:type", "image/png"),
    tag("property", "og:image:width", String(CARD_WIDTH)),
    tag("property", "og:image:height", String(CARD_HEIGHT)),
    tag("property", "og:image:alt", words.imageAlt),
    tag("name", "twitter:card", "summary_large_image"),
    tag("name", "twitter:title", words.title),
    tag("name", "twitter:description", words.description),
    tag("name", "twitter:image", image),
    tag("name", "twitter:image:alt", words.imageAlt),
  ].join("\n");
}

/**
 * The share page: the result as its head, on the card's ground, then the findings, with no
 * business's name. With `baseUrl`, the link-preview tags go in its head.
 */
export function sharePage(
  stored: StoredCheck,
  token: string,
  wordsOf: WordsOf,
  baseUrl?: string,
): string {
  const s = SHARE_WORDS;
  const car = stored.result.kind === "car_quote";
  const card = cardOf(stored, wordsOf);
  const state = stored.state ? STATE_NAMES[stored.state] : undefined;
  const day = dayOf(stored.result.checkedAt);
  const meta = [
    card.total ? card.totalLabel : null,
    vehicleOf(stored),
    state ?? null,
    day ? s.checked(day) : null,
  ].filter((item): item is string => item !== null);
  const counts = [
    `<li class="kt-share__count${card.checkCount > 0 ? " kt-share__count--check" : ""}">${escapeHtml(card.checks)}</li>`,
    ...(card.notes ? [`<li class="kt-share__count">${escapeHtml(card.notes)}</li>`] : []),
  ].join("");
  const title = car ? s.titleCar : s.titleRepair;
  const html = sitePage({
    kind: "private",
    title: escapeHtml(title),
    styles: SHARE_STYLES,
    body: `<article class="kt-share kt-share--${car ? "car" : "repair"}" aria-labelledby="share-h">
  <div class="wrap kt-share__frame">
    <header class="kt-share__head">
      <div class="kt-share__band">
        <h1 class="kt-share__kind" id="share-h">${escapeHtml(title)}</h1>
        <p class="kt-share__total${card.total ? "" : " kt-share__total--none"}">${escapeHtml(card.total ?? card.totalLabel)}</p>
      </div>
      <div class="kt-share__under">
        ${meta.length > 0 ? `<p class="kt-share__meta"><span class="kt-share__meta-in">${meta.map((item) => `<span>${escapeHtml(item)}</span>`).join("")}</span></p>` : ""}
        <ul class="kt-share__counts">${counts}</ul>
        <div class="kt-share__actions">
          <a class="kt-share__act kt-share__act--own" href="${CHECK_PATH}">${escapeHtml(s.own)}</a>
          <a class="kt-share__act" href="#findings">${escapeHtml(s.findings)}</a>
        </div>
      </div>
    </header>
    <section class="kt-share__findings" id="findings" aria-label="${escapeHtml(s.findings)}">
      ${findingsSections(stored, wordsOf)}
    </section>
  </div>
</article>`,
  });
  return baseUrl === undefined
    ? html
    : // A function, so that no "$" in a total is read as a replacement pattern.
      html.replace(
        "</head>",
        () => `${sharePreviewTags(stored, token, wordsOf, baseUrl)}\n</head>`,
      );
}
