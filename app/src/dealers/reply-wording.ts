// The fixed replies a dealer's run may send its dealer (docs/dealers.md, "A dealer's run"), in
// the manner of the first email Cameron approved on 2026-11-29: plain, short, an AI assistant
// writing for a buyer. The run chooses one kind; code writes every word from stored rows: the
// car's name and VIN from its listing and the buyer's ZIP code from the pass. No word a model
// wrote reaches a dealer, so nothing of the buyer's beyond the ZIP code, no figure and no
// agreement can be in a reply. Pure functions.
//
// Which reply fits which email is code's too (replyFits): a reply is refused when the email's
// stored class, or what was passed to the buyer, does not support what the reply says.

import { cleanLabel } from "../core/clean.js";
import type { DealerEmailClass } from "../db/schema/pass.js";

/** The replies a dealer's run may choose, each written by code. */
export const DEALER_REPLY_KINDS = [
  "ask_again",
  "email_only",
  "in_the_email",
  "this_car",
  "passed_on",
  "quote_received",
  "about_ambaron",
] as const;
export type DealerReplyKind = (typeof DEALER_REPLY_KINDS)[number];

/** How every reply is signed, as the first email is. */
export const REPLY_SIGN_OFF = "Thank you,\nAmbaron, the AI advocate for car buyers";

/** The facts a reply is written from, every one from a stored row. */
export interface ReplyFacts {
  /** The car as carName writes it from the stored listing, cleaned. */
  car: string;
  vin: string;
  zip: string;
}

/** The request every reply but quote_received carries: the first email's own words. */
function request(facts: ReplyFacts, where: "writing" | "body"): string {
  const how = where === "writing" ? "in writing" : "in the body of your reply";
  return [
    `Could you send an itemized out-the-door price for the ${facts.car} (VIN ${facts.vin}) ${how}, for registration in ZIP ${facts.zip}?`,
    "Please list the selling price, each dealer fee and add-on, tax, and the state title and registration fees, with the total.",
  ].join(" ");
}

/**
 * The marker code's wording carries where the dealership's stop link goes (docs/dealers.md, "The
 * stop link"). The outbox puts the link in its place when it writes the email (dealerEmailFor in
 * src/dealers/outgoing.ts), so the stored email, the buyer's approved first email and the
 * approval's digest keep the marker, and no link is stored.
 */
export const DEALER_STOP_MARKER = "{{dealer_stop_link}}";

/** What the buyer is shown in the marker's place, on the approval page and in its text. */
export const DEALER_STOP_SHOWN = "[unsubscribe link]";

/**
 * The line every email of code's to a dealer ends on before its sign-off: the opt-out, with the
 * stop link. A stop, by the reply or the link, ends email from Ambaron to the whole dealership.
 */
export const REPLY_OPT_OUT = `To stop all email from Ambaron to your dealership, reply "stop" or open this link: ${DEALER_STOP_MARKER}`;

/** The same line for an email of a kind not in EMAILS_WITH_STOP_LINK: the reply alone. */
export const REPLY_OPT_OUT_NO_LINK =
  'To stop all email from Ambaron to your dealership, reply "stop".';

/**
 * The emails code writes for the buyer's own moves in a negotiation (docs/dealers.md,
 * "Negotiation"), each waiting for the buyer's YES: the four asks of ask_dealer and the answer of
 * answer_dealer (src/dealers/negotiation-wording.ts).
 */
export const NEGOTIATION_EMAIL_KINDS = [
  "beat_best_quote",
  "remove_add_ons",
  "lower_dealer_fee",
  "best_price",
  "answer",
  "accept",
] as const;
export type NegotiationEmailKind = (typeof NEGOTIATION_EMAIL_KINDS)[number];

/**
 * Every email of code's to a dealer: its three own kinds, the run's seven fixed replies, the
 * buyer's moves, and a run's draft (src/dealers/draft.ts), which code wraps and the buyer approves.
 */
export type DealerEmailKind =
  | "first"
  | "follow_up"
  | "closing"
  | DealerReplyKind
  | NegotiationEmailKind
  | "draft";

/**
 * Which of code's emails to a dealer carry the stop link: the one list, set to all of them (the
 * owner's decision of 2026-12-05: in every email, the first included).
 */
export const EMAILS_WITH_STOP_LINK: readonly DealerEmailKind[] = [
  "first",
  "follow_up",
  "closing",
  ...DEALER_REPLY_KINDS,
  ...NEGOTIATION_EMAIL_KINDS,
  "draft",
];

/** The opt-out line an email of this kind ends on: with the stop link when the list says so. */
export function optOutLine(kind: DealerEmailKind): string {
  return EMAILS_WITH_STOP_LINK.includes(kind) ? REPLY_OPT_OUT : REPLY_OPT_OUT_NO_LINK;
}

/**
 * The marker code's first email and follow-ups carry where the thread's Desk link goes, while the
 * Desk link is on (docs/desk.md). Like the stop link's, it is replaced by the link at send time
 * (dealerEmailFor), so no link is stored, approved or digested.
 */
export const DEALER_DESK_MARKER = "{{dealer_desk_link}}";

/** What the buyer is shown in the Desk marker's place, on the approval page and in its text. */
export const DEALER_DESK_SHOWN = "[quote form link]";

/**
 * An email's words as the buyer is shown them: the stop link's marker as DEALER_STOP_SHOWN and
 * the Desk link's as DEALER_DESK_SHOWN, never a link.
 */
export function withStopLinkShown(text: string): string {
  return text
    .replaceAll(DEALER_STOP_MARKER, DEALER_STOP_SHOWN)
    .replaceAll(DEALER_DESK_MARKER, DEALER_DESK_SHOWN);
}

/** The paragraphs of each reply, before the opt-out line and the sign-off. */
export const REPLY_PARAGRAPHS: Record<DealerReplyKind, (facts: ReplyFacts) => string[]> = {
  ask_again: (facts) => ["Thank you for your reply.", request(facts, "writing")],
  email_only: () => [
    "Thank you for getting back to me. I'm an AI assistant, and I need the price in writing to share it with the buyer. Please reply to this email with your itemized out-the-door price.",
  ],
  in_the_email: (facts) => [
    "Thank you for sending this. I can't open attachments yet.",
    request(facts, "body"),
  ],
  this_car: (facts) => [
    `Thank you for your reply. The buyer is asking about this car specifically: the ${facts.car} (VIN ${facts.vin}). Is it still available?`,
    `If it is, ${lowerFirst(request(facts, "writing"))}`,
  ],
  passed_on: (facts) => [
    "Thank you for your question. I've passed it to the buyer.",
    `In the meantime, ${lowerFirst(request(facts, "writing"))}`,
  ],
  quote_received: () => ["Thank you for the quote. I'm passing it to the buyer."],
  // For a dealer who asks who or what Ambaron is, whether the buyer is real, who pays or whether
  // the dealership is charged: the lead's words of 2026-12-01, kept after the research on how
  // other agents say who they are. Then the request, as ask_again has it.
  about_ambaron: (facts) => [
    "Thank you for asking. I'm an AI assistant, and I write to dealers for car buyers who use Ambaron to collect written out-the-door prices. I'm writing for one buyer, a real person who is ready to buy and is comparing written quotes from a few dealers. The buyer pays Ambaron for this, there is no charge to the dealership, and the buyer would buy the car from you directly. I don't share the buyer's name or phone number until they accept a quote.",
    request(facts, "writing"),
  ],
};

function lowerFirst(sentence: string): string {
  return sentence.charAt(0).toLowerCase() + sentence.slice(1);
}

/**
 * The one paragraph that asks a dealer whether future requests from Ambaron's other buyers may
 * come to its address (docs/dealers.md, "A dealer's run"). Code puts it into a fixed reply, after
 * the reply's own paragraphs and before the opt-out line, by its own rule where the reply is
 * recorded (DealerRuns.recordReply): once for a dealer, ever.
 */
export const FUTURE_REQUESTS_PARAGRAPH =
  'One more question: may I send out-the-door price requests from Ambaron\'s other buyers to this address in the future? A yes or no in your reply is enough, and you can withdraw a yes at any time by replying "stop".';

/**
 * A reply's whole text: a greeting, its paragraphs, the paragraph about future requests when code
 * decided to ask it (`asksFuture`), the opt-out line and the sign-off.
 */
export function dealerReplyText(
  kind: DealerReplyKind,
  facts: ReplyFacts,
  asksFuture = false,
): string {
  const clean: ReplyFacts = {
    car: cleanLabel(facts.car, 120),
    vin: cleanLabel(facts.vin, 20),
    zip: cleanLabel(facts.zip, 10),
  };
  return [
    "Hello,",
    ...REPLY_PARAGRAPHS[kind](clean),
    ...(asksFuture ? [FUTURE_REQUESTS_PARAGRAPH] : []),
    optOutLine(kind),
    REPLY_SIGN_OFF,
  ].join("\n\n");
}

/**
 * A reply's subject: the thread's first email's subject with "Re: " in front, once; or, in a
 * thread with no email of ours stored, the first email's own form for this car. Never a subject
 * a dealer wrote.
 */
export function replySubject(ours: string | null, car: string): string {
  const plain = (ours ?? "").replace(/\s+/g, " ").trim();
  const first = plain || `Out-the-door price request: ${cleanLabel(car, 120)}`;
  const subject = /^re:/i.test(first) ? first : `Re: ${first}`;
  return Array.from(subject).slice(0, 200).join("");
}

/** What code knows of the email a reply answers, when it judges whether the reply fits. */
export interface ReplyFitFacts {
  /** The email's stored class, or null before the run recorded one. */
  emailClass: DealerEmailClass | null;
  /** Whether news that the dealer asked something only the buyer can answer is stored for it. */
  passedToBuyer: boolean;
  /** Whether a quote of the email passes the check and was read from the email's own words. */
  checkedQuote: boolean;
}

/** The classes each reply answers. quote_received and passed_on rest on more than the class. */
const FITS: Record<DealerReplyKind, readonly DealerEmailClass[]> = {
  ask_again: ["partial_price", "visit_required", "other"],
  email_only: ["asked_for_phone_or_call", "asked_to_text"],
  in_the_email: ["quote_in_attachment"],
  this_car: ["wrong_car"],
  passed_on: [
    "partial_price",
    "visit_required",
    "asked_for_phone_or_call",
    "asked_to_text",
    "wrong_car",
    "other",
  ],
  // A price is classed partial_price by the run and raised to full_quote by code once it passes.
  quote_received: ["full_quote", "partial_price", "other"],
  // A dealer who asked who Ambaron is is answered by this reply or by none: no other reply's
  // list holds the class.
  about_ambaron: ["asked_about_ambaron"],
};

/**
 * Why a reply of this kind does not fit the email, in fixed words, or undefined when it does. No
 * reply fits an email not yet classed, a dealer's no, a sold car, or an email none of the replies
 * answers (needs_free_text). passed_on fits only once the buyer's news of the question is stored,
 * and quote_received only once code found a passing quote in the email's own words.
 */
export function replyFits(kind: DealerReplyKind, facts: ReplyFitFacts): string | undefined {
  if (facts.emailClass === null) {
    return "the email has no class yet";
  }
  if (!FITS[kind].includes(facts.emailClass)) {
    return "this reply does not answer an email of that class";
  }
  if (kind === "passed_on" && !facts.passedToBuyer) {
    return "the buyer has not been told of the question";
  }
  if (kind === "quote_received" && !facts.checkedQuote) {
    return "no quote of the email passes the check from its own words";
  }
  return undefined;
}
