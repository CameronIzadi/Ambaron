// The buyer's name and phone number taken out of what a dealer's run is shown (docs/dealers.md,
// "A dealer's run", rule 3). Once the buyer accepts a quote, code's acceptance email gives that
// dealer both, and a dealer's reply may quote them back; a dealer's run still holds nothing of the
// buyer's. So in a thread with an acceptance email, every email shown has the two values replaced
// by fixed markers before its JSON is built, and the acceptance email itself is shown as one fixed
// line. Code reads the two values only to remove them.

/** What a dealer's run is shown in place of code's email accepting a quote. */
export const ACCEPT_EMAIL_SHOWN =
  "[Ambaron's email accepting the quote; it gave the dealer the buyer's name and phone number.]";

/** What a dealer's run is shown in place of the buyer's name. */
export const BUYER_NAME_SHOWN = "[the buyer's name]";

/** What a dealer's run is shown in place of the buyer's phone number. */
export const BUYER_PHONE_SHOWN = "[the buyer's phone number]";

/** The name as code's acceptance email printed it, from its fixed sentence. */
const ACCEPT_NAME = /The buyer is (.+?), and their phone number is /;

/** The name an acceptance email of code's gave the dealer, or undefined. */
export function acceptedName(emailText: string): string | undefined {
  return ACCEPT_NAME.exec(emailText)?.[1]?.trim() || undefined;
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Anything a person or code puts between a phone number's digits. */
const BETWEEN = "[\\s().\\-\\u2010-\\u2015]*";

/**
 * A phone number in every form code or a person writes it: "(305) 555-0123", "305.555.0123",
 * "305-555-0123", "3055550123", "+1 305 555 0123", "1-305-555-0123". A US number is matched on its
 * ten digits with or without the country code; any other on all its digits. Never inside a longer
 * run of digits.
 */
function phonePattern(stored: string): RegExp | undefined {
  const digits = stored.replace(/\D/g, "");
  const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (national.length < 7) {
    return undefined;
  }
  const country = digits.length === 11 && digits.startsWith("1") ? `(?:\\+?1${BETWEEN})?` : "\\+?";
  return new RegExp(`(?<!\\d)${country}\\(?${national.split("").join(BETWEEN)}(?!\\d)`, "g");
}

/**
 * The buyer's name as a pattern: the whole name in any case and spacing, and each of its words of
 * three letters or more as a whole word written as stored (a first or last name alone).
 */
function namePatterns(name: string): RegExp[] {
  const words = name.normalize("NFKC").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return [];
  }
  const whole = new RegExp(
    `(?<![\\p{L}\\p{N}])${words.map(escaped).join("\\s+")}(?![\\p{L}\\p{N}])`,
    "giu",
  );
  const parts = words
    .filter((word) => [...word].length >= 3)
    .map((word) => new RegExp(`(?<![\\p{L}\\p{N}])${escaped(word)}(?![\\p{L}\\p{N}])`, "gu"));
  return [whole, ...parts];
}

/** A function that replaces the buyer's names and phone numbers in a text with code's markers. */
export function contactRedactor(values: {
  names: readonly string[];
  phones: readonly string[];
}): (text: string) => string {
  const phones = values.phones.flatMap((phone) => phonePattern(phone) ?? []);
  // Longest names first, so a whole name goes before any of its words.
  const names = [...new Set(values.names.map((name) => name.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .flatMap(namePatterns);
  return (text) => {
    let out = text.normalize("NFKC");
    for (const pattern of phones) {
      out = out.replace(pattern, BUYER_PHONE_SHOWN);
    }
    for (const pattern of names) {
      out = out.replace(pattern, BUYER_NAME_SHOWN);
    }
    return out;
  };
}
