// Step 4: owner agent. The time an owner names for a booking call (docs/owner-agent.md, "Booking a
// time"): taken only as their own words, checked against their own recent messages, and shown back
// to them in code's question (SHOP_WORDS.callQuestion) before their YES lets any call be made.
//
// The model never works a time out: "Tuesday morning" passes only when the owner wrote those words,
// and "next Tuesday at 9" made from "sometime next week" does not. Code does not read the time as a
// date: the shop's own calendar decides, and the call's outcome brings the booked time back.

/** The most characters a time may be: enough for "Tuesday or Wednesday morning after 9". */
export const BOOK_WHEN_MAX = 40;

/** A time as given, made fit to store and show: no control characters, one space between words. */
export function cleanWhen(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Letters and digits only, lower-cased: "Tue, 9am" and "tue 9 am" read the same. */
function squeeze(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Whether a time stands in one of the owner's own recent messages: its letters and digits, in
 * order and together, inside one message's. So "Tuesday morning" passes for "can they do Tuesday
 * morning?", and a time the model made up does not.
 */
export function timeInOwnersWords(words: readonly string[], when: string): boolean {
  const wanted = squeeze(when);
  return wanted.length >= 3 && words.some((message) => squeeze(message).includes(wanted));
}
