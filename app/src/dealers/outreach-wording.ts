// Every word a dealer reads that code starts (the first email, the follow-up, the closing note
// and the paragraph that asks about future requests), and the buyer's words for approving the
// plan of first emails (docs/pass.md, "Asking dealers"). The first email is Cameron's, approved
// on 2026-11-29; the rest are the lead's drafts of 2026-12-01, on his list to read before any
// reaches a dealer or a buyer.
//
// Plain functions of plain values: no database, no model and no tool. Every value they are given
// is a stored row's, named by code (the car by carName in src/listings/wording.ts, the stock number
// in the desk's form, the VIN, the ZIP code of the buyer's search, the dealer's name on the list,
// the amount paid and the settings), and each is cleaned again here as a reply's are. No input has
// a field for the buyer's name, phone, email address, street address or budget, so none can be
// written: a dealer is told the buyer's ZIP code and that they are ready to buy, and nothing more
// (Cameron's decision of 2026-11-29). The opt-out line and the sign-off are the replies' own
// (optOutLine, REPLY_SIGN_OFF), so the two can never drift apart.

import type { ApprovalSummary } from "../approvals/service.js";
import { dollarsText } from "../billing/pass-wording.js";
import type { Config } from "../config.js";
import { cleanLabel } from "../core/clean.js";
import { cleanStockNumber } from "../listings/desk.js";
import { secretPlaceholder } from "../secrets/vault.js";
import { DESK_EMAIL_LINE } from "./desk-wording.js";
import { NEWS_SENTENCES, type SecondWaveNumbers } from "./news-wording.js";
import { optOutLine, REPLY_SIGN_OFF, replySubject, withStopLinkShown } from "./reply-wording.js";
import { SUBJECT_MAX } from "./types.js";

/** The car of an email: carName's words for the stored car, its stock number and its VIN. */
export interface OutreachCar {
  /** carName's words for the stored listing ("2023 Honda CR-V EX-L"). */
  car: string;
  /** The stored stock number, or null when the row has none. */
  stockNumber: string | null;
  vin: string;
}

/** A first email or a follow-up: the car and the ZIP code of the buyer's search. */
export interface FirstEmailFacts extends OutreachCar {
  zip: string;
}

/**
 * Whether code's first email and follow-ups carry the Desk link's line (DESK_LINK, docs/desk.md).
 * Left out, they do not.
 */
export interface DeskLinkOption {
  deskLink?: boolean | undefined;
}

/** The Desk link's line, as one more paragraph before the opt-out line, when it is on. */
const deskLine = (options: DeskLinkOption): string[] => (options.deskLink ? [DESK_EMAIL_LINE] : []);

/** An email code writes to a dealer: one subject line and plain text. */
export interface OutreachEmail {
  subject: string;
  text: string;
}

const clean = (facts: OutreachCar) => ({
  car: cleanLabel(facts.car, 120),
  stockNumber: cleanStockNumber(facts.stockNumber),
  vin: cleanLabel(facts.vin, 20),
});

/** "stock H12345, VIN 1HGRS4H79PA012345", or "VIN 1HGRS4H79PA012345" with no stock number. */
function carIds(car: { stockNumber: string | null; vin: string }): string {
  return car.stockNumber ? `stock ${car.stockNumber}, VIN ${car.vin}` : `VIN ${car.vin}`;
}

/** The request for the price, the first email's own words. */
function priceRequest(zip: string): string {
  return [
    `Could you send an itemized out-the-door price for this car in writing, for registration in ZIP ${zip}?`,
    "Please list the selling price, each dealer fee and add-on, tax, and the state title and registration fees, with the total.",
  ].join(" ");
}

const SOLD_LINE = "If the car has sold, a one-line reply saying so would help.";

/** Cut to SUBJECT_MAX characters, which no subject of a car's words and ids reaches. */
const fitSubject = (subject: string) => Array.from(subject).slice(0, SUBJECT_MAX).join("");

/**
 * The first email to a dealer, as Cameron approved it on 2026-11-29: "Out-the-door price
 * request: 2023 Honda CR-V EX-L, stock H12345", or "..., VIN 1HGRS4H79PA012345" for a car with no
 * stock number, whose first paragraph then ends "(VIN 1HGRS4H79PA012345).".
 */
export function firstEmail(facts: FirstEmailFacts, options: DeskLinkOption = {}): OutreachEmail {
  const car = clean(facts);
  const zip = cleanLabel(facts.zip, 10);
  const named = car.stockNumber ? `stock ${car.stockNumber}` : `VIN ${car.vin}`;
  return {
    subject: fitSubject(`Out-the-door price request: ${car.car}, ${named}`),
    text: [
      "Hello,",
      `I'm Ambaron, an AI assistant writing for a buyer who is interested in the ${car.car} you have listed (${carIds(car)}).`,
      priceRequest(zip),
      `The buyer is ready to buy and is comparing written quotes from a few dealers. I work by email only, so please reply to this address. ${SOLD_LINE}`,
      ...deskLine(options),
      optOutLine("first"),
      REPLY_SIGN_OFF,
    ].join("\n\n"),
  };
}

/** A follow-up, in the thread of the first email: "Re: " and the first email's subject. */
export function followUpEmail(
  facts: FirstEmailFacts & { firstSubject: string },
  options: DeskLinkOption = {},
): OutreachEmail {
  const car = clean(facts);
  const zip = cleanLabel(facts.zip, 10);
  return {
    subject: replySubject(facts.firstSubject, car.car),
    text: [
      "Hello,",
      `I'm Ambaron, an AI assistant writing for a buyer. I'm following up on my earlier email about the ${car.car} you have listed (${carIds(car)}).`,
      `The buyer is still interested and ready to buy. ${priceRequest(zip)} ${SOLD_LINE}`,
      ...deskLine(options),
      optOutLine("follow_up"),
      REPLY_SIGN_OFF,
    ].join("\n\n"),
  };
}

/** The one closing note to a dealer still in conversation when the pass ends. */
export function closingNote(facts: OutreachCar & { firstSubject: string }): OutreachEmail {
  const car = clean(facts);
  return {
    subject: replySubject(facts.firstSubject, car.car),
    text: [
      "Hello,",
      `The buyer I was writing for about the ${car.car} (${carIds(car)}) is no longer looking, so I'm closing this request. No reply is needed.`,
      optOutLine("closing"),
      REPLY_SIGN_OFF,
    ].join("\n\n"),
  };
}

/**
 * The one paragraph that asks a dealer whether future requests may come to its address, put by
 * code into a fixed reply after the reply's own paragraphs and before the opt-out line. Written
 * beside the replies that carry it (src/dealers/reply-wording.ts), so neither file imports the
 * other in a circle; named here too.
 */
export { FUTURE_REQUESTS_PARAGRAPH } from "./reply-wording.js";

/** The settings the buyer's approval words state. */
export type ApprovalSettings = Pick<
  Config,
  | "PASS_SECOND_WAVE_MIN_QUOTES"
  | "PASS_SECOND_WAVE_AFTER_BUSINESS_DAYS"
  | "DEALER_FOLLOW_UPS_MAX"
  | "PASS_APPROVAL_HOURS"
>;

/** One dealer of the plan as the buyer is shown it: its name on the list and its car's words. */
export interface PlanDealerWords {
  /** The dealer's name on Ambaron's list. */
  name: string;
  /** carName's words for the car the first email is about. */
  car: string;
  wave: 1 | 2;
}

/** What the buyer's approval text and page are written from, every value a stored row's. */
export interface ApprovalInput {
  /** The plan's dealers in the plan's order: the first wave, then the second. */
  dealers: readonly PlanDealerWords[];
  /** The first dealer's first email, exactly as it will be sent. */
  email: OutreachEmail;
  /** What the buyer paid for the pass, in cents: 0 for a pass a code made free. */
  amountPaidCents: number;
  settings: ApprovalSettings;
}

/** The name of the sealed approval link in the text, as ensureApprovalLink names a payment's. */
export const OUTREACH_APPROVAL_LINK = "approval_link";

/** The approval page's title and its one button. */
export const OUTREACH_APPROVAL_TITLE = "Approve the first emails to dealers";
export const OUTREACH_APPROVE_BUTTON = "Approve and send";

/** What the approval page says after a tap, by what became of the link. */
export const OUTREACH_APPROVAL_RESULT = {
  approved: "Approved. The first emails go out during dealers' business hours.",
  used: "This was already approved. Nothing more is needed.",
  expired:
    "This link has expired. Text Ambaron and ask to see the dealer emails again, and you'll get a fresh link.",
  noLongerValid: "This link is no longer valid. Text Ambaron for the current plan.",
} as const;

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

/**
 * The line that stands for the dealers of a group a text could not list within the texting
 * provider's limit on one text (`listedAtMost`): "and 3 more, listed on the page". The page lists
 * every dealer.
 */
export function moreOnThePage(count: number): string {
  return `and ${count} more, listed on the page`;
}

/**
 * The plan's dealers and the email, in the words the text and the page share. With
 * `listedAtMost`, the text lists at most that many dealers, the first group first, and says how
 * many more each group has (moreOnThePage); the counts in the heads stay the whole plan's.
 */
function planParts(input: ApprovalInput, listedAtMost?: number) {
  const named = input.dealers.map((dealer) => ({
    name: cleanLabel(dealer.name, 80) || "A dealer",
    car: cleanLabel(dealer.car, 120) || "the car it has",
    wave: dealer.wave,
  }));
  const first = named.filter((dealer) => dealer.wave === 1);
  const then = named.filter((dealer) => dealer.wave === 2);
  const only = named.length === 1;
  const line = (dealer: (typeof named)[number], position: number) =>
    only ? `${dealer.name}: ${dealer.car}` : `${position}. ${dealer.name}: ${dealer.car}`;
  const budget = listedAtMost ?? named.length;
  const firstShown = Math.min(first.length, Math.max(0, budget));
  const thenShown = Math.min(then.length, Math.max(0, budget - firstShown));
  const firstLines = [
    ...first.slice(0, firstShown).map((dealer, index) => line(dealer, index + 1)),
    ...(first.length > firstShown ? [moreOnThePage(first.length - firstShown)] : []),
  ];
  const thenLines = [
    ...then.slice(0, thenShown).map((dealer, index) => line(dealer, first.length + index + 1)),
    ...(then.length > thenShown ? [moreOnThePage(then.length - thenShown)] : []),
  ];

  const firstHead = only
    ? "I'll email this dealer about the car it has:"
    : then.length === 0
      ? `I'll email these ${first.length} dealers, each about the car it has:`
      : first.length === 1
        ? "I'll email this dealer first, about the car it has:"
        : `I'll email these ${first.length} dealers first, each about the car it has:`;

  const { PASS_SECOND_WAVE_MIN_QUOTES: minQuotes } = input.settings;
  const days = input.settings.PASS_SECOND_WAVE_AFTER_BUSINESS_DAYS;
  const within = `within ${days} business ${plural(days, "day", "days")}`;
  const unless =
    first.length === 1
      ? `If it doesn't send a full written price ${within}`
      : minQuotes === 1
        ? `If none of them sends a full written price ${within}`
        : `If fewer than ${minQuotes} of them send a full written price ${within}`;
  const thenHead =
    then.length === 1
      ? `${unless}, I'll email this one as well:`
      : `${unless}, I'll email these ${then.length} as well:`;

  const emailHead = only
    ? "This is the email, word for word:"
    : "This is the first email, word for word. The others differ only in the car:";
  // The stop link's marker as fixed words: the buyer sees no working link (docs/dealers.md).
  const emailBlock = `Subject: ${input.email.subject}\n\n${withStopLinkShown(input.email.text)}`;

  const followUps = input.settings.DEALER_FOLLOW_UPS_MAX;
  const followUp =
    followUps === 0
      ? undefined
      : followUps === 1
        ? only
          ? "follow up once if the dealer doesn't answer"
          : "follow up once with a dealer who doesn't answer"
        : only
          ? "follow up if the dealer doesn't answer"
          : "follow up with a dealer who doesn't answer";
  const whatHappens = (opening: string) =>
    followUp
      ? `${opening}, I email dealers during their business hours, ${followUp}, and reply to dealers' routine emails without asking you again.`
      : `${opening}, I email dealers during their business hours and reply to dealers' routine emails without asking you again.`;
  const nothingWithoutYou =
    "I won't accept, counter or agree to anything, or share your name or number, without your OK.";
  return {
    firstHead,
    firstLines,
    thenHead: then.length > 0 ? thenHead : undefined,
    thenLines,
    emailHead,
    emailBlock,
    whatHappens,
    nothingWithoutYou,
  };
}

/**
 * The text that shows the buyer the plan of first emails and carries the one link that approves
 * it (docs/pass.md, "Asking dealers"): what will happen, every dealer by name with its car, by
 * wave, the first email word for word, what follows without asking, the refund while nothing has
 * gone out (left out for a pass a code made free), and the link with its hours. The link is a
 * placeholder the outbox fills at send time (secretPlaceholder), never in the stored text.
 *
 * `listedAtMost` lists at most that many dealers and says how many more there are (moreOnThePage),
 * for a plan too long for one text: the code that makes a plan sets it only then.
 */
export function approvalText(input: ApprovalInput, listedAtMost?: number): string {
  const parts = planParts(input, listedAtMost);
  const hours = input.settings.PASS_APPROVAL_HOURS;
  const cancel =
    input.amountPaidCents > 0
      ? `I can't change this list, but until the first email goes out you can cancel for a full refund of your ${dollarsText(input.amountPaidCents)}.`
      : "I can't change this list, but until the first email goes out you can cancel.";
  return [
    "Here's my plan for your Buying Pass. Nothing goes to a dealer until you approve it.",
    [parts.firstHead, ...parts.firstLines].join("\n"),
    ...(parts.thenHead ? [[parts.thenHead, ...parts.thenLines].join("\n")] : []),
    parts.emailHead,
    parts.emailBlock,
    `${parts.whatHappens("Once you approve")} ${parts.nothingWithoutYou} ${cancel}`,
    `Approve here: ${secretPlaceholder(OUTREACH_APPROVAL_LINK)} (the link works for ${hours} ${plural(hours, "hour", "hours")})`,
  ].join("\n\n");
}

/**
 * The approval page's words, from the same input: its title, the lists and the line before the
 * email, the email itself as preformatted text with its line breaks, and under it what happens
 * after the tap. The button is OUTREACH_APPROVE_BUTTON.
 */
export function approvalSummary(input: ApprovalInput): ApprovalSummary {
  const parts = planParts(input);
  return {
    title: OUTREACH_APPROVAL_TITLE,
    lines: [
      parts.firstHead,
      ...parts.firstLines,
      ...(parts.thenHead ? [parts.thenHead, ...parts.thenLines] : []),
      parts.emailHead,
    ],
    preformatted: parts.emailBlock,
    linesAfter: [`${parts.whatHappens("After you approve")} ${parts.nothingWithoutYou}`],
  };
}

/**
 * Texted once for a pass when no dealer with a car matching the buyer's search can be emailed
 * now: nothing was contacted, and the pass may be cancelled, for a full refund of what was paid
 * when anything was.
 */
export function noDealerText(amountPaidCents: number): string {
  const cancel =
    amountPaidCents > 0
      ? `If you'd like to cancel for a full refund of your ${dollarsText(amountPaidCents)}, just tell me.`
      : "If you'd like to cancel, just tell me.";
  return `Your Buying Pass is live, but right now I can't email any dealer that has a car matching your search. No dealer has been contacted. ${cancel}`;
}

/** The second wave's news (dealer_news kind second_wave), the same words the news desk sends. */
export function secondWaveText(numbers: SecondWaveNumbers): string {
  return NEWS_SENTENCES.secondWave(numbers);
}
