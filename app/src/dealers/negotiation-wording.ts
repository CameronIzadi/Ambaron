// The fixed words of a negotiation (docs/dealers.md, "Negotiation"): the emails code writes for the
// buyer's own moves (ask_dealer and answer_dealer), the question that shows the buyer such an email
// word for word and waits for their YES, the answers to their YES or NO, and the one line that
// offers a move after a dealer's quote. Pure functions.
//
// Every amount is written by quoteDollars from stored cents, and every label of a quote's line is
// cleaned (cleanLabel): no figure here is anything but a stored quote's or a stored line's. No email
// takes the buyer's email address, street address or budget, or another dealer's name: a counter
// names another dealer's amount and never the dealer. The buyer's name and phone number go into one
// email only, the acceptance of a quote, which the buyer sees word for word before their YES. The
// buyer may be told another dealer's name, in the offer line.

import { cleanLabel } from "../core/clean.js";
import { quoteDollars } from "./quote-wording.js";
import {
  type NegotiationEmailKind,
  optOutLine,
  REPLY_SIGN_OFF,
  withStopLinkShown,
} from "./reply-wording.js";

/** The moves of ask_dealer, in the order the offer line tries them; best_price is never offered. */
export const DEALER_ASK_MOVES = [
  "beat_best_quote",
  "remove_add_ons",
  "lower_dealer_fee",
  "best_price",
] as const;
export type DealerAskMove = (typeof DEALER_ASK_MOVES)[number];

/** How the buyer plans to pay, as answer_dealer takes it. */
export const PAYMENT_ANSWERS = ["cash", "own_financing", "dealer_financing", "undecided"] as const;
export type PaymentAnswer = (typeof PAYMENT_ANSWERS)[number];

/** Whether the buyer has a trade-in, as answer_dealer takes it. */
export const TRADE_IN_ANSWERS = ["yes", "no"] as const;
export type TradeInAnswer = (typeof TRADE_IN_ANSWERS)[number];

/** The programs a buyer may qualify for, as answer_dealer takes them. */
export const PROGRAM_ANSWERS = [
  "military",
  "first_responder",
  "recent_graduate",
  "owns_same_make",
  "owns_other_make",
] as const;
export type ProgramAnswer = (typeof PROGRAM_ANSWERS)[number];

/** One line of a stored quote, as an email names it. */
export interface NamedLine {
  label: string;
  cents: number;
}

/** What one email of the buyer's moves is written from, every fact a stored row's. */
export type NegotiationEmail =
  | { kind: "beat_best_quote"; car: string; otherTotalCents: number }
  | { kind: "remove_add_ons"; car: string; addOns: readonly NamedLine[] }
  | { kind: "lower_dealer_fee"; car: string; fees: readonly NamedLine[] }
  | { kind: "best_price"; car: string }
  | {
      kind: "answer";
      car: string;
      payment?: PaymentAnswer | undefined;
      tradeIn?: TradeInAnswer | undefined;
      programs?: readonly ProgramAnswer[] | undefined;
    }
  | {
      /**
       * The buyer's acceptance of the dealer's current quote: the one email that carries the
       * buyer's name and phone number, both from stored rows (accept_quote).
       */
      kind: "accept";
      car: string;
      vin: string;
      totalCents: number;
      /** When the email the quote was read from was stored. */
      quotedAt: Date;
      name: string;
      /** As stored (E.164); printed by usPhone. */
      phone: string;
    };

/** Florida's clock, on which the date of a dealer's email is written (FLORIDA_TIMEZONE). */
const FLORIDA_CLOCK = "America/New_York";

/** A moment's date on Florida's clock, written out: "December 5, 2026". */
export function writtenDate(at: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: FLORIDA_CLOCK,
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(at);
}

/**
 * A stored phone number in an ordinary US form, "(305) 555-0123", for a +1 number of ten digits;
 * any other is printed as its digits, with the plus when it has one.
 */
export function usPhone(stored: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(stored);
  if (us) {
    return `(${us[1]}) ${us[2]}-${us[3]}`;
  }
  return `${stored.startsWith("+") ? "+" : ""}${stored.replace(/\D/g, "")}`;
}

/** "a", "a and b", "a, b, and c". */
export function listed(items: readonly string[]): string {
  if (items.length <= 1) {
    return items[0] ?? "";
  }
  if (items.length === 2) {
    return `${items[0]} and ${items[1]}`;
  }
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

const sumOf = (lines: readonly NamedLine[]) => lines.reduce((sum, line) => sum + line.cents, 0);

const PAYMENT_SENTENCES: Record<PaymentAnswer, string> = {
  cash: "The buyer plans to pay cash.",
  own_financing: "The buyer has arranged their own financing.",
  dealer_financing: "The buyer is open to financing through the dealership.",
  undecided: "The buyer has not decided how to pay.",
};

const TRADE_IN_SENTENCES: Record<TradeInAnswer, string> = {
  no: "The buyer has no trade-in.",
  yes: "The buyer has a trade-in and will go over it with you directly.",
};

const PROGRAM_NAMES: Record<ProgramAnswer, string> = {
  military: "military",
  first_responder: "first responder",
  recent_graduate: "recent college graduate",
  owns_same_make: "loyalty (owns the same make)",
  owns_other_make: "conquest (owns another make)",
};

/** The paragraphs of one email, before the opt-out line and the sign-off. */
export function negotiationParagraphs(email: NegotiationEmail): string[] {
  const car = cleanLabel(email.car, 120);
  switch (email.kind) {
    case "beat_best_quote":
      return [
        `Thank you for the quote. The buyer has a written out-the-door price of ${quoteDollars(email.otherTotalCents)} from another dealer for a comparable car. Can you beat it? If you can, please send your itemized out-the-door price in writing.`,
      ];
    case "remove_add_ons": {
      const items = email.addOns.map(
        (line) => `${cleanLabel(line.label, 80) || "an add-on"} at ${quoteDollars(line.cents)}`,
      );
      const it = email.addOns.length === 1 ? "it" : "them";
      return [
        `Thank you for the quote. It includes ${listed(items)}. The buyer does not want ${it}. Could you send the itemized out-the-door price without ${it}?`,
      ];
    }
    case "lower_dealer_fee": {
      const one = email.fees.length === 1;
      const fee = one
        ? `a dealer fee of ${quoteDollars(sumOf(email.fees))}`
        : `dealer fees of ${quoteDollars(sumOf(email.fees))}`;
      return [
        `Thank you for the quote. It lists ${fee}. Can you lower ${one ? "it" : "them"}, or take the same amount off the price of the car? Please send the revised itemized out-the-door price in writing.`,
      ];
    }
    case "best_price":
      return [
        `Thank you for the quote. Is this your best out-the-door price for the ${car}? The buyer is ready to buy and is comparing written quotes from a few dealers.`,
      ];
    case "answer": {
      const programs = [...new Set(email.programs ?? [])].map((program) => PROGRAM_NAMES[program]);
      const said = [
        ...(email.payment ? [PAYMENT_SENTENCES[email.payment]] : []),
        ...(email.tradeIn ? [TRADE_IN_SENTENCES[email.tradeIn]] : []),
        ...(programs.length === 1
          ? [`The buyer may qualify for this program: ${programs[0]}.`]
          : programs.length > 1
            ? [`The buyer may qualify for these programs: ${listed(programs)}.`]
            : []),
      ];
      return [
        ["Thank you for your question.", ...said].join(" "),
        "Please send the itemized out-the-door price on that basis.",
      ];
    }
    case "accept":
      return [
        `The buyer accepts your written out-the-door price of ${quoteDollars(email.totalCents)} for the ${car} (VIN ${cleanLabel(email.vin, 17)}), as itemized in your email of ${writtenDate(email.quotedAt)}.`,
        `The buyer is ${cleanLabel(email.name, ACCEPT_NAME_MOST)}, and their phone number is ${usPhone(email.phone)}. Please contact them directly to arrange the paperwork and pickup.`,
        "This is for the price as quoted, and it is not a signed contract. If any figure changes, please send the new itemized price by email first.",
      ];
  }
}

/** The most characters of the buyer's name an acceptance gives the dealer. */
export const ACCEPT_NAME_MOST = 60;

/** The email's whole text: a greeting, its paragraphs, the opt-out line and the sign-off. */
export function negotiationEmailText(email: NegotiationEmail): string {
  const kind: NegotiationEmailKind = email.kind;
  return ["Hello,", ...negotiationParagraphs(email), optOutLine(kind), REPLY_SIGN_OFF].join("\n\n");
}

/** The last line of the question for every email but an acceptance. */
export const ASK_CLOSING = "Reply YES and I'll send it. Reply NO and I won't.";

/** What a dealer is called in the buyer's texts when no stored row names it. */
const THE_DEALER = "the dealer";
/** What the car is called when its stored row has gone. */
const THE_CAR = "car you asked about";

/**
 * The question that shows the buyer an email word for word and waits for their whole-message
 * YES: the stop link shown as DEALER_STOP_SHOWN, never a link. `closing` is the last line, which an
 * acceptance writes for itself.
 */
export function askQuestionText(input: {
  dealer: string;
  car: string | null;
  emailText: string;
  closing?: string | undefined;
}): string {
  const dealer = cleanLabel(input.dealer, 80) || THE_DEALER;
  const car = (input.car === null ? "" : cleanLabel(input.car, 120)) || THE_CAR;
  return [
    `Here is the email I'd send ${dealer} about the ${car}:`,
    withStopLinkShown(input.emailText),
    input.closing ?? ASK_CLOSING,
  ].join("\n\n");
}

/** The fixed answers to the buyer's YES or NO, and to a YES that came too late to send. */
export const ASK_ANSWERS = {
  sent: (dealer: string) =>
    `Sent. I'll text you when ${cleanLabel(dealer, 80) || THE_DEALER} answers.`,
  notSent: "Okay, I won't send it.",
  dealerWrote: (dealer: string) =>
    `I didn't send that email: ${cleanLabel(dealer, 80) || THE_DEALER} has written again since I showed it to you.`,
  changed: (dealer: string) =>
    `I didn't send that email: things have changed with ${cleanLabel(dealer, 80) || THE_DEALER} since I showed it to you.`,
  /** The email provider refused the email: it definitely did not go. */
  refused: (dealer: string) =>
    `I couldn't send that email to ${cleanLabel(dealer, 80) || THE_DEALER}. Nothing went out.`,
  /** The send's outcome is not known; it is never tried again. */
  unconfirmed: (dealer: string) =>
    `I tried to send that email to ${cleanLabel(dealer, 80) || THE_DEALER}, but I can't confirm it went through.`,
} as const;

/** The words of accepting a quote and of a deal that fell through, to the buyer. */
export const ACCEPT_WORDS = {
  /** The last line of the question that shows the buyer the acceptance email. */
  closing: (dealer: string) =>
    `Reply YES and I'll send it. It gives ${cleanLabel(dealer, 80) || THE_DEALER} your name and number, and I won't contact new dealers for you after it. Reply NO and nothing is sent.`,
  /** The answer to the buyer's YES once the acceptance email is approved. */
  sent: (dealer: string) =>
    `Sent. ${cleanLabel(dealer, 80) || THE_DEALER} now has your name and number, and I won't contact new dealers for you. If the deal falls through, tell me.`,
  /** The one question deal_fell_through texts. */
  fellQuestion: (dealer: string) =>
    `Did the deal with ${cleanLabel(dealer, 80) || THE_DEALER} fall through? Reply YES and I'll open your Buying Pass to other dealers again. This can be done once. Reply NO if the deal is still on.`,
  /** The answer to YES to that question. */
  reopened: "Okay. Your Buying Pass is open to other dealers again.",
  /** The answer to NO to it. */
  unchanged: "Okay, nothing changes.",
} as const;

/** What the offer line is written from: the move, and the stored figures it names. */
export type OfferedMove =
  | { move: "beat_best_quote"; otherDealer: string; otherTotalCents: number }
  | { move: "remove_add_ons"; addOnsCents: number }
  | { move: "lower_dealer_fee"; feeCents: number; fees: number };

/**
 * The one line that ends the text reporting a dealer's quote, offering the one move the stored
 * quotes support (docs/dealers.md, "Negotiation"). The buyer says go; the model then asks code.
 */
export function offerLine(dealer: string, offered: OfferedMove): string {
  const name = cleanLabel(dealer, 80) || THE_DEALER;
  switch (offered.move) {
    case "beat_best_quote":
      return `I can ask ${name} to beat ${cleanLabel(offered.otherDealer, 80) || "another dealer"}'s ${quoteDollars(offered.otherTotalCents)}. Want me to?`;
    case "remove_add_ons":
      return `I can ask ${name} to take off the add-ons, ${quoteDollars(offered.addOnsCents)} in total. Want me to?`;
    case "lower_dealer_fee":
      return offered.fees === 1
        ? `I can ask ${name} to lower their ${quoteDollars(offered.feeCents)} dealer fee. Want me to?`
        : `I can ask ${name} to lower their dealer fees, ${quoteDollars(offered.feeCents)} in total. Want me to?`;
  }
}
