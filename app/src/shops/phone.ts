// A shop's number, read by libphonenumber-js (already the app's parser for a buyer's number,
// src/account/phone.ts), never by a pattern of ours: the search's number is outside content.
//
// Read in libphonenumber's FAQ on 2026-12-08: for the United States it cannot tell a mobile from a
// fixed line (every US number is FIXED_LINE_OR_MOBILE, since numbers are ported between the two),
// so nothing here says a number is not a mobile. Step 3's caller asks a line-type lookup before
// each call and refuses a mobile (ShopCallRefusal "mobile_number"), as FCC 24-17 requires consent
// for an AI voice call to one.

import { findPhoneNumbersInText, parsePhoneNumberFromString } from "libphonenumber-js/max";

/** Why a number given for a shop was not kept. */
export type ShopPhoneFault = "no_number" | "not_us_number" | "bad_number";

/**
 * The shop's number in E.164, or why it is refused: none given, a number outside the United States
 * (+1 is shared with Canada and the Caribbean, so the country is asked, not the code), or one the
 * numbering plan does not hold. A toll-free number is kept: a chain's shops are often reached on one.
 */
export function shopPhone(raw: string | null): { e164: string } | { fault: ShopPhoneFault } {
  if (raw === null || raw.trim() === "") {
    return { fault: "no_number" };
  }
  // A number written with letters ("1-800-FIX-CARS") is not one a page printed as digits.
  if (raw.length > 40 || /[A-Za-z]{2,}/.test(raw.replace(/\b(?:ext|x)\b/gi, ""))) {
    return { fault: "bad_number" };
  }
  const parsed = parsePhoneNumberFromString(raw, "US");
  if (!parsed?.isValid()) {
    return { fault: "bad_number" };
  }
  if (parsed.country !== "US") {
    return { fault: "not_us_number" };
  }
  const type = parsed.getType();
  if (type === "PREMIUM_RATE" || type === "SHARED_COST" || type === "VOICEMAIL") {
    return { fault: "bad_number" };
  }
  return { e164: parsed.number };
}

/** Every US number printed in a page's text or its tel: links, in E.164. */
export function numbersInText(text: string): Set<string> {
  const found = new Set<string>();
  for (const match of findPhoneNumbersInText(text, "US")) {
    if (match.number.country === "US") {
      found.add(match.number.number);
    }
  }
  return found;
}

/** A number in E.164 as a person reads it: (305) 555-0142. */
export function readableNumber(e164: string): string {
  const digits = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return digits ? `(${digits[1]}) ${digits[2]}-${digits[3]}` : e164;
}
