// The fixed words of the news a dealer's run sends the buyer (docs/dealers.md, "A dealer's run"),
// and the guard on the one sentence of its own a model may add. Pure functions: every fact in
// them is a stored row's, named by code. None of it is model output but the guarded sentence.
//
// A second sentence that says Ambaron did something ("I work by email and told them so", "I've
// asked once more") is said only when code saw a reply to the dealer recorded in that run.

import { AMOUNT_WORDS, asRead, readsAsWebAddress, UNSEEN } from "../alerts/wording.js";
import type { DealerNewsKind } from "../db/schema/pass.js";

/** The longest sentence of its own a dealer's run may add to news for the buyer. */
export const NEWS_SENTENCE_MAX = 140;
/** The most pieces of news one text carries; more wait for the next. */
export const NEWS_PER_TEXT = 5;
/** The longest word the sentence may hold, as the alert guard has it. */
const LONGEST_WORD = 30;

/** What a piece of news names, all of it from stored rows. */
export interface NewsFacts {
  kind: DealerNewsKind;
  /** The dealer, as the thread's dealer or its stored car names it. */
  dealer: string;
  /** The car, as carName writes it from the stored listing; null once its row has gone. */
  car: string | null;
  /** The stored listing's own page address, for asked_to_talk; null when it has none. */
  pageUrl: string | null;
  /** The model's sentence after the guard, or null. */
  sentence: string | null;
  /** Whether a reply to the dealer was recorded in the run that wrote this news. */
  replied: boolean;
  /** For quote_arrived: piece 8's one-quote card of the thread's current quote. */
  quoteCard?: string | undefined;
}

/** The fixed sentences of the news, filled from stored rows. */
export const NEWS_SENTENCES = {
  askedToTalk: (dealer: string, car: string) =>
    `${dealer} asked to talk by phone about the ${car}.`,
  toldEmailOnly: "I work by email and told them so.",
  callThemWithLink: (link: string) =>
    `If you'd like to call them yourself, their number is on the listing: ${link}`,
  callThem: "If you'd like to call them yourself, their number is on the listing.",
  carGone: (dealer: string, car: string) => `${dealer} says the ${car} has sold.`,
  wrongCar: (dealer: string, car: string) =>
    `${dealer} answered about a different car than the ${car}.`,
  askedAgainAboutYours: "I've asked them about yours again.",
  visitRequired: (dealer: string) => `${dealer} says they only give a price in person.`,
  askedAgainInWriting: "I've asked once more for it in writing.",
  quoteArrived: (dealer: string) => `${dealer} sent a written quote:`,
  needsBuyer: (dealer: string, car: string) =>
    `${dealer} asked something about the ${car} that only you can answer:`,
  needsBuyerUnsaid: (dealer: string, car: string) =>
    `${dealer} asked something about the ${car} that only you can answer. I haven't answered it for you.`,
} as const;

/** What the car is called when its stored row has gone. */
const THE_CAR = "car you asked about";

/** One piece of news, in code's words. */
export function newsText(facts: NewsFacts): string {
  const car = facts.car ?? THE_CAR;
  switch (facts.kind) {
    case "asked_to_talk":
      return [
        NEWS_SENTENCES.askedToTalk(facts.dealer, car),
        ...(facts.replied ? [NEWS_SENTENCES.toldEmailOnly] : []),
        facts.pageUrl ? NEWS_SENTENCES.callThemWithLink(facts.pageUrl) : NEWS_SENTENCES.callThem,
      ].join(" ");
    case "car_gone":
      return NEWS_SENTENCES.carGone(facts.dealer, car);
    case "wrong_car":
      return [
        NEWS_SENTENCES.wrongCar(facts.dealer, car),
        ...(facts.replied ? [NEWS_SENTENCES.askedAgainAboutYours] : []),
      ].join(" ");
    case "visit_required":
      return [
        NEWS_SENTENCES.visitRequired(facts.dealer),
        ...(facts.replied ? [NEWS_SENTENCES.askedAgainInWriting] : []),
      ].join(" ");
    case "quote_arrived":
      return [NEWS_SENTENCES.quoteArrived(facts.dealer), facts.quoteCard ?? ""].join("\n").trim();
    case "needs_buyer":
      return facts.sentence
        ? `${NEWS_SENTENCES.needsBuyer(facts.dealer, car)} ${facts.sentence}`
        : NEWS_SENTENCES.needsBuyerUnsaid(facts.dealer, car);
  }
}

/** Several pieces of news in one text, oldest first, a blank line between: at most NEWS_PER_TEXT. */
export function newsTexts(items: readonly NewsFacts[]): string {
  return items
    .slice(0, NEWS_PER_TEXT)
    .map((item) => newsText(item))
    .join("\n\n");
}

// Any number in any script and any currency sign, as the alert guard has it.
const FIGURE = /[\p{N}\p{Sc}]/u;
// A dotted name such as "example.com", as the alert guard reads one.
const DOMAIN = /[\p{L}\p{M}\p{N}-]\.(?:\p{L}\p{M}*){2,}/u;

/**
 * The model's sentence as the buyer may read it, or null when it may not: cleaned of unseen
 * characters and markup, and refused whole when it holds a number of any kind, a currency sign,
 * an amount in words, a word over thirty characters, an "@", anything that reads as a web address,
 * or is longer than NEWS_SENTENCE_MAX. So it can carry no figure, no number to call and no link.
 */
export function guardedSentence(written: string | null | undefined): string | null {
  if (typeof written !== "string") {
    return null;
  }
  const clean = written
    .replace(UNSEEN, " ")
    .replace(/[{}<>]/g, " ")
    .replace(/ +/g, " ")
    .trim();
  const read = asRead(clean);
  const words = read.split(/\s+/u);
  const plain = read.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const unsafe =
    clean === "" ||
    FIGURE.test(read) ||
    plain.split(/[^\p{L}]+/u).some((word) => AMOUNT_WORDS.has(word)) ||
    words.some((word) => Array.from(word).length > LONGEST_WORD) ||
    words.some((word) => word.includes("@") || DOMAIN.test(word)) ||
    readsAsWebAddress(clean) ||
    Array.from(clean).length > NEWS_SENTENCE_MAX;
  return unsafe ? null : clean;
}
