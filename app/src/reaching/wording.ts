// Every sentence a dealer or a buyer reads about a text to a dealer (docs/reaching.md). Plain US
// English, in the register of src/dealers/*-wording.ts. A text to a dealer says who is writing
// (Ambaron, an AI assistant for a car buyer), tells the dealer only what CLAUDE.md lets a
// dealer be told before the buyer accepts a quote (the car, the buyer's ZIP and that they are
// ready to buy), and never names the buyer, their phone, email, address, budget or other dealers.
// The Desk link and the thread's email address are put in by code at send time, from the markers.

/** Where the Desk link goes in a text, filled at send time (src/reaching/texts.ts). */
export const TEXT_DESK_MARKER = "{{dealer_desk_link}}";
/** Where the thread's own email address goes, filled at send time. */
export const TEXT_ADDRESS_MARKER = "{{thread_address}}";

/** The car as a first text names it: code's words from the stored listing. */
export interface TextCar {
  /** "2023 Honda CR-V EX-L". */
  name: string;
  vin: string;
  stockNumber: string | null;
}

/**
 * The first text to a dealer, word for word: the buyer reads it in their question before it goes.
 * With the Desk link on, it points there and to the thread's address; without it, to the address.
 */
export function firstDealerText(input: { car: TextCar; zip: string; deskLink: boolean }): string {
  // The stock number alone when the listing has one, which is shorter and what a salesperson
  // looks a car up by; the VIN otherwise. Two SMS segments at most (test/reaching-texts.test.ts).
  const which = input.car.stockNumber ? `stock ${input.car.stockNumber}` : `VIN ${input.car.vin}`;
  const ask = input.deskLink
    ? `Could you send your itemized out-the-door price for ZIP ${input.zip}? Enter it here: ${TEXT_DESK_MARKER} or email it to ${TEXT_ADDRESS_MARKER}.`
    : `Could you email your itemized out-the-door price for ZIP ${input.zip} to ${TEXT_ADDRESS_MARKER}?`;
  return [
    `Hi, this is Ambaron, an AI assistant for a car buyer.`,
    `They're ready to buy your ${input.car.name} (${which}) and are comparing written quotes.`,
    ask,
    `Reply STOP to opt out.`,
  ].join(" ");
}

/**
 * Code's one answer to a dealer's text, at most DEALER_TEXTS_PER_THREAD_PER_DAY a day in a thread:
 * a quote is asked for in writing. It promises nothing about the dealer's words, which the buyer
 * is never shown: the buyer hears only that the dealer texted (dealerTextedNews).
 */
export function dealerTextAnswer(input: { deskLink: boolean }): string {
  return input.deskLink
    ? `Thanks for the reply. I can't take quotes or questions by text, so please enter your itemized out-the-door price here: ${TEXT_DESK_MARKER} or email it to ${TEXT_ADDRESS_MARKER}.`
    : `Thanks for the reply. I can't take quotes or questions by text, so please email your itemized out-the-door price to ${TEXT_ADDRESS_MARKER}.`;
}

/** Code's answer to a dealer's HELP. */
export const DEALER_TEXT_HELP = `Ambaron is an AI assistant that gets written quotes from dealers for car buyers. For help, email ${TEXT_ADDRESS_MARKER}. Reply STOP to opt out.`;

/** The words a dealer's whole text asks for help with, trimmed and lower-cased. */
export const TEXT_HELP_WORDS: readonly string[] = ["help", "info"];

/**
 * The buyer's question before a first text goes: the dealer, the number it goes to, the text word
 * for word with the markers shown as placeholders, and the YES. The buyer's own number is never
 * shared: the text goes from one of Ambaron's numbers.
 */
export function textQuestion(input: { dealer: string; dealerPhone: string; text: string }): string {
  return [
    `I can text ${input.dealer} at ${formatPhone(input.dealerPhone)} from an Ambaron number, so they won't see yours. Here's exactly what I'll send:`,
    `"${shownText(input.text)}"`,
    `Reply YES to send it, or NO.`,
  ].join("\n\n");
}

/** A text's markers as the buyer's question shows them. */
export function shownText(text: string): string {
  return text
    .replaceAll(TEXT_DESK_MARKER, "[quote form link]")
    .replaceAll(TEXT_ADDRESS_MARKER, "[the email address for this request]");
}

/** Said after a text or a call that did not go, only while the dealer's email thread is open. */
export const STILL_BY_EMAIL = " I'm still working with them by email.";

const still = (open: boolean) => (open ? STILL_BY_EMAIL : "");

/**
 * What the buyer is told after their YES or NO to a text, by what became of it. `stillByEmail` is
 * true only while the dealer's email thread is still open (textAnswerAfterHold in asks.ts).
 */
export const TEXT_ANSWERS = {
  sent: (dealer: string) => `I texted ${dealer}. I'll let you know when they reply.`,
  failed: (dealer: string, stillByEmail: boolean) =>
    `I couldn't get the text through to ${dealer}.${still(stillByEmail)}`,
  /** The dealer's number said STOP to texts (DEALER_TEXT_HELD.stopped). */
  optedOut: (dealer: string, stillByEmail: boolean) =>
    `${dealer} has opted out of texts from me, so I didn't send it.${still(stillByEmail)}`,
  /** The thread has had its texts for the day (DEALER_TEXT_HELD.dailyCap). */
  limit: (dealer: string) =>
    `I've reached today's limit on texts to ${dealer}, so I didn't send it. Ask me again tomorrow if you'd still like me to.`,
  unknown: (dealer: string) =>
    `I couldn't confirm that my text to ${dealer} went through. To avoid texting them twice, I won't send it again.`,
  no: (dealer: string) => `OK, I won't text ${dealer}.`,
  /** The dealership wrote in the thread after the buyer was shown the text: the YES approves nothing. */
  dealerReplied: (dealer: string) =>
    `I held off on texting ${dealer} because they've replied since I asked. Let me know if you still want me to send it.`,
} as const;

/** "+13055550123" as "(305) 555-0123". Code's own: a number that is not +1 and ten digits is shown as stored. */
export function formatPhone(phone: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : phone;
}

/** Why code would not place a call, as the voice engine stores it (CallRefusal in src/voice/engine.ts). */
export type CallRefusalWord = string | null | undefined;

/** What the buyer is told after their YES or NO to a call, by what became of it. */
export const CALL_ANSWERS = {
  placing: (name: string) => `Calling ${name} now. I'll text you what they say.`,
  /** Refused at the YES or at the claim, by the engine's stored refusal. */
  refused: (name: string, refusal: CallRefusalWord) => {
    switch (refusal) {
      case "do_not_call":
        return `${name} has asked not to be called, so I didn't place the call.`;
      case "mobile_number":
        return `I couldn't confirm that the number for ${name} is a business line, so I didn't place the call.`;
      case "cap_reached":
        return `I've reached today's limit on calls, so I didn't call ${name}. Ask me again tomorrow if you'd still like me to.`;
      case "outside_window":
        return `I couldn't reach ${name} during business hours in time, so I didn't place the call. Ask me again if you'd still like me to.`;
      default:
        return `I'm not able to place calls right now, so I didn't call ${name}.`;
    }
  },
  unknown: (name: string) =>
    `I couldn't confirm that my call to ${name} went through. To avoid calling them twice, I won't try again.`,
  no: (name: string) => `OK, I won't call ${name}.`,
  later: (name: string) =>
    `${name} is closed right now. I'll call when they open and text you what they say.`,
  /** A pass's call that no longer stands because the dealership wrote in the thread since. */
  dealerReplied: (name: string) =>
    `I held off on calling ${name} because they've replied since I asked. Let me know if you still want me to call.`,
  /** A pass's call that no longer stands at the YES or at its claim for any other reason (no_longer_stands). */
  changed: (name: string) =>
    `I held off on calling ${name} because there's been an update on that request since I asked. Let me know if you still want me to call.`,
} as const;
