// The fixed texts a buyer reads about dealers' written quotes (docs/dealers.md, "The written
// quote"): one quote, a quote that cannot be checked, quotes side by side, and the saving
// measured between a thread's first and current quotes. Pure functions from stored rows to text,
// laid out for a phone as the listing cards are (docs/listings.md, "The card"): each fixed
// sentence is wrapped to lines of at most 30 characters, and a dealer's or a car's name is kept
// whole on its own line, however long. Nothing sends these yet: the piece that asks dealers and
// follows up does.
//
// Every figure here is a stored quote's, the table's, or a measured difference between them. The
// words say only what code established: a quote whose amounts code found in the email's own
// words "adds up"; one code could not hold to its source adds up "as I read" it. No text calls a
// quote a good deal, promises a result, says what a buyer will save, or calls a quote checked or
// verified.

import { floridaFeeTable } from "../estimate/florida.js";
import { dollars } from "../listings/wording.js";
import { type QuoteFlag, savingBetween } from "./quote-facts.js";
import type { StoredQuote } from "./quote-store.js";
import type { QuoteLineKind } from "./quotes.js";

/** The most characters a line of these texts has, where the names allow, as on a card. */
export const QUOTE_LINE_WIDTH = 30;

/** What a quote's text names it by: the dealer, and the car when one was matched. */
export interface QuoteView {
  dealer: string;
  car: string | null;
  quote: StoredQuote;
}

/** An amount of cents the way the buyer reads it: "$31,842", or "$31,842.17" when it has cents. */
export function quoteDollars(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const whole = Math.abs(cents);
  const rest = whole % 100;
  const base = dollars(Math.floor(whole / 100));
  return `${sign}${base}${rest === 0 ? "" : `.${String(rest).padStart(2, "0")}`}`;
}

/** A sentence wrapped at word boundaries to lines of at most `width`; a longer word stands alone. */
export function wrapped(sentence: string, width = QUOTE_LINE_WIDTH): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of sentence.split(" ").filter(Boolean)) {
    if (line === "") {
      line = word;
    } else if (line.length + 1 + word.length <= width) {
      line = `${line} ${word}`;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line !== "") {
    lines.push(line);
  }
  return lines;
}

/** The kinds a quote's lines are grouped by, in the order they are shown, with their names. */
const KIND_ORDER: readonly [QuoteLineKind, string][] = [
  ["price", "Price"],
  ["dealer_fee", "Dealer fee"],
  ["add_on", "Add-ons"],
  ["discount", "Discount"],
  ["trade_in", "Trade-in"],
  ["other", "Other"],
  ["tax", "Tax"],
  ["state_fee", "Tag and title"],
];

const sumOf = (quote: StoredQuote, kind: QuoteLineKind) =>
  quote.lines.filter((line) => line.kind === kind).reduce((sum, line) => sum + line.cents, 0);

/** How a quote whose source code did not hold it to is named: the source it was read from. */
const readFrom = (quote: StoredQuote) => (quote.attachmentRef !== null ? "attachment" : "email");

/** The fixed sentences these texts may say. */
export const QUOTE_SENTENCES = {
  addsUp: "Adds up.",
  addsUpAsRead: (from: "attachment" | "email") => `Adds up, as I read their ${from}.`,
  doesNotAddUp: (linesCents: number) =>
    `Doesn't add up: the lines come to ${quoteDollars(linesCents)}.`,
  doesNotAddUpAsRead: (from: "attachment" | "email", linesCents: number) =>
    `Doesn't add up, as I read their ${from}: the lines come to ${quoteDollars(linesCents)}.`,
  taxAsExpected: "Tax as expected.",
  taxWithinRange: "Tax is within the range I'd expect.",
  taxHigher: (byCents: number) => `Tax is ${quoteDollars(byCents)} more than I expect.`,
  taxLower: (byCents: number) => `Tax is ${quoteDollars(byCents)} less than I expect.`,
  feeAboveTypical: (low: number, high: number) =>
    `Dealer fee is above the usual ${dollars(low)} to ${dollars(high)}.`,
  addOns: (cents: number) => `Includes ${quoteDollars(cents)} of add-ons.`,
  noBreakdown: "They gave a total with no breakdown, so I can't check it yet.",
  partialBreakdown: "They gave part of a breakdown, so I can't check it yet.",
  noTotal: "They gave a breakdown with no total, so I can't check it yet.",
  totalNotReal: "Their total isn't a real amount, so I can't check it yet.",
  notOneBreakdown: "Their quote doesn't read as one breakdown, so I can't check it yet.",
  readFrom: (from: "attachment" | "email") =>
    from === "attachment" ? "Read from their attachment." : "As I read their email.",
  beforeTradeIn: "before your trade-in",
  saving: (cents: number) => `That's ${quoteDollars(cents)} less than their first written quote.`,
  lowest: "Lowest:",
  underTheNext: (byCents: number) => `${quoteDollars(byCents)} under the next.`,
  notComparable: "Not comparable yet",
  whyNoBreakdown: "No breakdown yet.",
  whyPartial: "Only part of a breakdown yet.",
  whyNoTotal: "No total yet.",
  whyTotalNotReal: "No real total yet.",
  whyDoesNotAddUp: "Doesn't add up yet.",
  whyNotOneBreakdown: "Not one clear breakdown yet.",
} as const;

/** One remark on a quote and the dollars it is about, so the largest can be chosen. */
interface Remark {
  sentence: string;
  cents: number;
}

/**
 * What the check and the facts say of a quote, beyond whether it adds up, in a fixed order: the
 * tax (when it was judged), a Florida dealer's fee above the usual range, and its add-ons.
 */
function remarksOf(quote: StoredQuote, asOf: Date): Remark[] {
  const flags = new Set<QuoteFlag>(quote.flags);
  const remarks: Remark[] = [];
  const tax = sumOf(quote, "tax");
  const low = quote.expectedTaxLowCents;
  const high = quote.expectedTaxHighCents;
  if (flags.has("tax_as_expected")) {
    remarks.push({ sentence: QUOTE_SENTENCES.taxAsExpected, cents: 0 });
  } else if (flags.has("tax_within_range")) {
    remarks.push({ sentence: QUOTE_SENTENCES.taxWithinRange, cents: 0 });
  } else if (flags.has("tax_higher") && high !== null) {
    remarks.push({ sentence: QUOTE_SENTENCES.taxHigher(tax - high), cents: tax - high });
  } else if (flags.has("tax_lower") && low !== null) {
    remarks.push({ sentence: QUOTE_SENTENCES.taxLower(low - tax), cents: low - tax });
  }
  if (flags.has("dealer_fee_above_typical")) {
    const typical = floridaFeeTable(asOf).typicalDealerFee.value;
    remarks.push({
      sentence: QUOTE_SENTENCES.feeAboveTypical(typical.low, typical.high),
      cents: sumOf(quote, "dealer_fee") - typical.high * 100,
    });
  }
  if (flags.has("has_add_ons")) {
    const addOns = sumOf(quote, "add_on");
    remarks.push({ sentence: QUOTE_SENTENCES.addOns(addOns), cents: addOns });
  }
  return remarks;
}

/** The largest remarks in dollars, at most `count`, kept in their fixed order when equal. */
function largest(remarks: readonly Remark[], count: number): Remark[] {
  return [...remarks]
    .map((remark, at) => ({ remark, at }))
    .sort((a, b) => b.remark.cents - a.remark.cents || a.at - b.at)
    .slice(0, count)
    .map((entry) => entry.remark);
}

/** Whether a quote is shown as a written quote: itemised, with a total. */
const shownAsWritten = (quote: StoredQuote) => quote.itemised && quote.statedTotalCents !== null;

/** The state a quote that cannot be checked is in, each with its own sentence. */
function unchecked(
  quote: StoredQuote,
): "noBreakdown" | "partialBreakdown" | "noTotal" | "totalNotReal" | "notOneBreakdown" {
  if (quote.lines.length === 0) {
    return quote.statedTotalCents !== null && quote.statedTotalCents > 0
      ? "noBreakdown"
      : "totalNotReal";
  }
  if (quote.problems.includes("no_total")) {
    return "noTotal";
  }
  if (quote.problems.includes("total_not_real")) {
    return "totalNotReal";
  }
  const unreal = [
    "too_many_lines",
    "amount_not_real",
    "wrong_sign",
    "label_not_clean",
    "two_prices",
  ];
  if (quote.problems.some((problem) => unreal.includes(problem))) {
    return "notOneBreakdown";
  }
  if (quote.problems.includes("no_price") || quote.problems.includes("no_tax_or_fee")) {
    return "partialBreakdown";
  }
  return "notOneBreakdown";
}

/** Whether it adds up, in words that say only what code established of the source. */
function sumSentence(quote: StoredQuote): string {
  const linesCents = quote.lines.reduce((sum, line) => sum + line.cents, 0);
  const checked = quote.sourceCheck === "amounts_in_text";
  if (quote.sums) {
    return checked ? QUOTE_SENTENCES.addsUp : QUOTE_SENTENCES.addsUpAsRead(readFrom(quote));
  }
  return checked
    ? QUOTE_SENTENCES.doesNotAddUp(linesCents)
    : QUOTE_SENTENCES.doesNotAddUpAsRead(readFrom(quote), linesCents);
}

/**
 * One quote's text. An itemised one: the dealer, the car, the total out the door, one line a kind
 * with its sum (the dealer's own labels are stored, not shown), then whether it adds up and at
 * most two more remarks, the largest in dollars. One that is not: the dealer, the car, the total
 * when one above zero was stated, and one fixed sentence saying why it cannot be checked yet.
 */
export function quoteText(view: QuoteView, asOf: Date): string {
  const { quote } = view;
  const head = [view.dealer, ...(view.car ? [view.car] : [])];
  if (!shownAsWritten(quote)) {
    return [
      ...head,
      ...(quote.statedTotalCents !== null && quote.statedTotalCents > 0
        ? [`Their total: ${quoteDollars(quote.statedTotalCents)}`]
        : []),
      ...wrapped(QUOTE_SENTENCES[unchecked(quote)]),
    ].join("\n");
  }
  const lines = [...head, `Out the door: ${quoteDollars(quote.statedTotalCents as number)}`];
  for (const [kind, name] of KIND_ORDER) {
    if (quote.lines.some((line) => line.kind === kind)) {
      lines.push(`${name} ${quoteDollars(sumOf(quote, kind))}`);
    }
  }
  const sentences = [
    sumSentence(quote),
    ...largest(remarksOf(quote, asOf), 2).map((remark) => remark.sentence),
  ];
  return [...lines, ...sentences.flatMap((sentence) => wrapped(sentence))].join("\n");
}

/** The one remark that matters most on a ranked quote: its largest, else that it adds up. */
function mostImportant(quote: StoredQuote, asOf: Date): string {
  return largest(remarksOf(quote, asOf), 1)[0]?.sentence ?? sumSentence(quote);
}

/** Why a quote that is not ranked is not comparable yet, in a few fixed words. */
function whyNotComparable(quote: StoredQuote): string {
  if (quote.itemised && !quote.sums) {
    return QUOTE_SENTENCES.whyDoesNotAddUp;
  }
  switch (unchecked(quote)) {
    case "noBreakdown":
      return QUOTE_SENTENCES.whyNoBreakdown;
    case "partialBreakdown":
      return QUOTE_SENTENCES.whyPartial;
    case "noTotal":
      return QUOTE_SENTENCES.whyNoTotal;
    case "totalNotReal":
      return QUOTE_SENTENCES.whyTotalNotReal;
    default:
      return QUOTE_SENTENCES.whyNotOneBreakdown;
  }
}

/** A quote's total before any trade-in: the terms every ranked quote is compared on. */
const beforeTradeIn = (quote: StoredQuote) =>
  (quote.statedTotalCents as number) - sumOf(quote, "trade_in");

/**
 * Current quotes side by side: at most `max` of them, those that are itemised and add up first,
 * ranked by their totals before any trade-in, the lowest first (the earlier stored first when two
 * are equal). Each: the dealer, the car, the total ("before your trade-in" when it had one), the
 * one remark that matters most, and a line saying where it was read from when code could not
 * hold it to its source. Then, when the two lowest ranked differ, the lowest and by how much it
 * is under the next. Then the others under "Not comparable yet", each with why. Undefined when
 * there is no quote.
 */
export function sideBySideText(
  views: readonly QuoteView[],
  max: number,
  asOf: Date,
): string | undefined {
  const ranked = views
    .filter(
      (view) => view.quote.itemised && view.quote.sums && view.quote.statedTotalCents !== null,
    )
    .sort((a, b) => beforeTradeIn(a.quote) - beforeTradeIn(b.quote) || a.quote.seq - b.quote.seq)
    .slice(0, max);
  const others = views
    .filter((view) => !(view.quote.itemised && view.quote.sums))
    .sort((a, b) => a.quote.seq - b.quote.seq)
    .slice(0, Math.max(0, max - ranked.length));
  if (ranked.length === 0 && others.length === 0) {
    return undefined;
  }
  const blocks: string[] = ranked.map((view) => {
    const traded = view.quote.lines.some((line) => line.kind === "trade_in");
    return [
      view.dealer,
      ...(view.car ? [view.car] : []),
      `Out the door: ${quoteDollars(beforeTradeIn(view.quote))}`,
      ...(traded ? [QUOTE_SENTENCES.beforeTradeIn] : []),
      ...wrapped(mostImportant(view.quote, asOf)),
      ...(view.quote.sourceCheck === "amounts_in_text"
        ? []
        : wrapped(QUOTE_SENTENCES.readFrom(readFrom(view.quote)))),
    ].join("\n");
  });
  const [lowest, next] = ranked;
  if (lowest && next) {
    const by = beforeTradeIn(next.quote) - beforeTradeIn(lowest.quote);
    if (by > 0) {
      blocks.push(
        [QUOTE_SENTENCES.lowest, lowest.dealer, ...wrapped(QUOTE_SENTENCES.underTheNext(by))].join(
          "\n",
        ),
      );
    }
  }
  if (others.length > 0) {
    blocks.push(
      [
        QUOTE_SENTENCES.notComparable,
        ...others.flatMap((view) => [
          view.dealer,
          ...(view.car ? [view.car] : []),
          ...wrapped(whyNotComparable(view.quote)),
        ]),
      ].join("\n"),
    );
  }
  return blocks.join("\n\n");
}

/**
 * The saving measured in one thread, as one sentence: code finds the thread's first and current
 * quotes itself (savingBetween), and says it only above zero. It says what was measured, and
 * never what a buyer will save.
 */
export function savingText(threadQuotes: readonly StoredQuote[]): string | undefined {
  const saving = savingBetween(threadQuotes);
  if (saving === null || saving <= 0) {
    return undefined;
  }
  return wrapped(QUOTE_SENTENCES.saving(saving)).join("\n");
}
