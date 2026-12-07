// What the free check's card says (docs/check.md, "The card"). The card is drawn on the server
// (card-render.ts) for the result page, the share page's link preview and a text. It is the same
// card on all three, so it carries nothing of anyone: no business name, city, VIN, person or
// link, only the kind of document, its total as printed, how many findings of each severity, and
// up to CARD_LINES_MAX of the findings' own headlines, which wording.ts writes from code's
// findings. The picture draws the first headline only when it is a check (the biggest finding).

import type { CheckResult } from "./store.js";
import type { CheckKind, Finding } from "./types.js";

// One character, made from its code point: source files stay plain ASCII.
const ELLIPSIS = String.fromCodePoint(0x2026);
export const CARD_LINES_MAX = 3;
/** The longest headline the card draws; a longer one is cut at a word with an ellipsis. */
export const CARD_LINE_MAX_CHARS = 90;

/** The card's own words, every one listed in the step's wording list. */
export const CARD_WORDS = {
  carQuote: "Dealer quote, checked",
  repair: "Repair estimate, checked",
  total: "Total as printed",
  noTotal: "Total not read",
  checks: (count: number) =>
    count === 0
      ? "Nothing to check"
      : count === 1
        ? "1 thing to check"
        : `${count} things to check`,
  notes: (count: number) => (count === 1 ? "1 note" : `${count} notes`),
  allClear: "The figures we could read agree with each other and the rules we hold them to.",
  partlyRead: "Some figures could not be read, so not everything was checked.",
  /** The wordmark at the card's foot, in the place Hugging Face's cards keep their mark. */
  mark: "Ambaron",
} as const;

export interface CardData {
  /** Which ground the card stands on: the kinds differ by colour and keep one grid. */
  kind: CheckKind;
  title: string;
  totalLabel: string;
  /** The total as a dollar amount, or null when it was not read. */
  total: string | null;
  checks: string;
  /** How many checks: the card colours its count as a problem only when it is not zero. */
  checkCount: number;
  notes: string | null;
  /** The headlines, checks first, at most CARD_LINES_MAX. */
  lines: { severity: Finding["severity"]; text: string }[];
  mark: string;
}

/** Whole dollars when the cents are zero, else two places. */
export function dollars(cents: number): string {
  const whole = Math.abs(cents) / 100;
  const sign = cents < 0 ? "-" : "";
  return Number.isInteger(whole)
    ? `${sign}$${whole.toLocaleString("en-US")}`
    : `${sign}$${whole.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function cut(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= CARD_LINE_MAX_CHARS) {
    return flat;
  }
  const head = flat.slice(0, CARD_LINE_MAX_CHARS - 1);
  const atWord = head.lastIndexOf(" ");
  return `${(atWord > 40 ? head.slice(0, atWord) : head).trimEnd()}${ELLIPSIS}`;
}

/**
 * The card for a stored result. `headline` is wording.ts's one-line headline of a finding; the
 * card never words a finding itself. The "fields unreadable" finding is counted as a note and is
 * never one of the lines.
 */
export function cardDataOf(result: CheckResult, headline: (finding: Finding) => string): CardData {
  const total = result.reading.total;
  const findings = [...result.findings];
  const checks = findings.filter((finding) => finding.severity === "check");
  const notes = findings.filter((finding) => finding.severity === "note");
  const lines = [...checks, ...notes.filter((finding) => finding.code !== "fields_unreadable")]
    .slice(0, CARD_LINES_MAX)
    .map((finding) => ({ severity: finding.severity, text: cut(headline(finding)) }));
  return {
    kind: result.kind,
    title: result.kind === "car_quote" ? CARD_WORDS.carQuote : CARD_WORDS.repair,
    totalLabel: total.state === "read" ? CARD_WORDS.total : CARD_WORDS.noTotal,
    total: total.state === "read" && total.amountCents !== null ? dollars(total.amountCents) : null,
    checks: CARD_WORDS.checks(checks.length),
    checkCount: checks.length,
    notes: notes.length === 0 ? null : CARD_WORDS.notes(notes.length),
    // The all-clear only when nothing at all was found: a page whose figures were partly unread
    // says so instead.
    lines:
      lines.length > 0
        ? lines
        : notes.some((finding) => finding.code === "fields_unreadable")
          ? [{ severity: "note", text: CARD_WORDS.partlyRead }]
          : [{ severity: "note", text: CARD_WORDS.allClear }],
    mark: CARD_WORDS.mark,
  };
}
