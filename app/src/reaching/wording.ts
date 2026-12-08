// Every sentence a dealer or a buyer reads about a text to a dealer (docs/reaching.md). Plain US
// English, in the register of src/dealers/*-wording.ts. A text to a dealer says who is writing
// (Ambaron, an AI assistant writing for a car buyer), tells the dealer only what CLAUDE.md lets a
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
  const stock = input.car.stockNumber ? `stock ${input.car.stockNumber}, ` : "";
  const where = input.deskLink
    ? `You can type it here: ${TEXT_DESK_MARKER} or email it to ${TEXT_ADDRESS_MARKER}.`
    : `You can email it to ${TEXT_ADDRESS_MARKER}.`;
  return [
    `Hi, this is Ambaron, an AI assistant writing for a car buyer.`,
    `They are ready to buy the ${input.car.name} you have listed (${stock}VIN ${input.car.vin}) and are comparing written quotes from a few dealers.`,
    `Could you send your itemized out-the-door price, for registration in ZIP ${input.zip}?`,
    where,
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
    ? `Thanks for the reply. Please send the itemized out-the-door price in writing here: ${TEXT_DESK_MARKER} or by email to ${TEXT_ADDRESS_MARKER}.`
    : `Thanks for the reply. Please send the itemized out-the-door price in writing by email to ${TEXT_ADDRESS_MARKER}.`;
}

/** Code's answer to a dealer's HELP. */
export const DEALER_TEXT_HELP = `Ambaron is an AI assistant that asks dealers for written quotes for car buyers. Email ${TEXT_ADDRESS_MARKER}. Reply STOP to opt out.`;

/** The words a dealer's whole text asks for help with, trimmed and lower-cased. */
export const TEXT_HELP_WORDS: readonly string[] = ["help", "info"];

/**
 * The buyer's question before a first text goes: the dealer, the number it goes to, the text word
 * for word with the markers shown as placeholders, and the YES. The buyer's own number is never
 * shared: the text goes from one of Ambaron's numbers.
 */
export function textQuestion(input: { dealer: string; dealerPhone: string; text: string }): string {
  return [
    `I can text ${input.dealer} at ${formatPhone(input.dealerPhone)} from an Ambaron number, not yours. This is the text, word for word:`,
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

/** What the buyer is told after their YES or NO to a text, by what became of it. */
export const TEXT_ANSWERS = {
  sent: (dealer: string) => `Texted ${dealer}. I'll tell you when they answer.`,
  failed: (dealer: string) =>
    `I couldn't text ${dealer} just now. Email to them goes on as before.`,
  unknown: (dealer: string) =>
    `I couldn't confirm the text to ${dealer} went out, so I won't send it again.`,
  no: (dealer: string) => `OK, I won't text ${dealer}.`,
  /** The dealership wrote in the thread after the buyer was shown the text: the YES approves nothing. */
  dealerWrote: (dealer: string) =>
    `I haven't texted ${dealer}, because they've written since I asked. Ask me again if you still want the text.`,
} as const;

/** "+13055550123" as "(305) 555-0123". Code's own: a number that is not +1 and ten digits is shown as stored. */
export function formatPhone(phone: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : phone;
}

/** What the buyer is told after their YES or NO to a call, by what became of it. */
export const CALL_ANSWERS = {
  placing: (name: string) => `Calling ${name} now. I'll text you what they say.`,
  refused: (name: string) => `I can't call ${name} right now, so I haven't.`,
  unknown: (name: string) =>
    `I couldn't confirm the call to ${name} was placed, so I won't place it again.`,
  no: (name: string) => `OK, I won't call ${name}.`,
  later: (name: string) =>
    `${name} is closed now. I'll call them when they open and text you what they say.`,
  /** A pass's call that no longer stands at the YES or at its claim (no_longer_stands). */
  changed: (name: string) =>
    `I haven't called ${name}, because something changed since I asked. Ask me again if you still want the call.`,
} as const;
