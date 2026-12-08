// Every fixed sentence a customer or a shop's card shows for repair shops and calls to them
// (docs/shops.md). Plain US English. None has been read by Cameron yet: each is on the wording list
// of step 4, and nothing here reaches a real phone before he has read it. A vehicle is "your 2019
// Honda CR-V", never a garage's; an amount is formatted by code (dollars), never taken as words.

import type { ShopCallPurpose, ShopCallRefusal } from "./caller.js";
import { readableNumber } from "./phone.js";

/** Whole dollars, or dollars and cents when there are cents: $1,240 or $89.50. */
export function dollars(cents: number): string {
  const whole = cents % 100 === 0;
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  })}`;
}

/** What each purpose of a call is, said after "to". */
export const PURPOSE_WORDS: Record<ShopCallPurpose, string> = {
  quote: "ask for a price",
  book: "schedule an appointment",
  confirm_open: "make sure they're open and can take the job",
};

/** One shop of a question or an answer: its name and its number as a person reads it. */
function shopLine(shop: { name: string; phone: string }): string {
  return `${shop.name}, ${readableNumber(shop.phone)}`;
}

export const SHOP_WORDS = {
  /** The text that carries the shops' cards: before the cards. */
  resultsIntro: (count: number, vehicle: string, job: string, zip: string) =>
    count === 1
      ? `I found 1 repair shop near ${zip} for your ${vehicle} (${job}).`
      : `I found ${count} repair shops near ${zip} for your ${vehicle} (${job}).`,
  /** After the cards: the one question that invites the calls. */
  resultsClosing:
    "Want me to call any of them? Tell me which ones and whether you want a price or an appointment.",
  /** Under each card: its place, name and link (the shop's own site, or the page it was found on). */
  cardText: (place: number, name: string, link: string) => `${place}. ${name}\n${link}`,
  /** When no shop passed code's checks. */
  noneFound: (zip: string) =>
    `I couldn't find a repair shop near ${zip} for that job with a verified business phone number. You could try a different job description or ZIP code.`,
  /** When the search itself failed. */
  searchFailed: "I couldn't search for repair shops just now. Ask me again in a little while.",

  /** The fixed question that asks the owner to approve calls (docs/shops.md, "The approval"). */
  callQuestion: (input: {
    shops: readonly { name: string; phone: string }[];
    purpose: ShopCallPurpose;
    vehicle: string;
    job: string;
    // Step 4: owner agent. The owner's own time for a booking, as they wrote it.
    when?: string | null | undefined;
  }) =>
    [
      `Reply YES and I'll call ${input.shops.length === 1 ? "this shop" : `these ${input.shops.length} shops`} to ${PURPOSE_WORDS[input.purpose]}${input.when ? ` (${input.when})` : ""} for your ${input.vehicle} (${input.job}):`,
      ...input.shops.map((shop, index) => `${index + 1}. ${shopLine(shop)}`),
      "I'll say I'm Ambaron, an AI assistant calling for a customer, and share only your vehicle and the job. I won't give your name or number. Calls are made during each shop's business hours. Reply NO to cancel.",
    ].join("\n"),

  /** The answers to the owner's YES or NO. */
  yes: (count: number) =>
    count === 1
      ? "OK, I'll call the shop during business hours and text you what they say."
      : `OK, I'll call the ${count} shops during their business hours and text you what each one says.`,
  no: "OK, I won't call them.",
  changed:
    "I held off on calling because one of those shops' details changed after I asked. Ask me to look again and I'll send you a fresh list.",
  noWindow: (name: string) =>
    `${name} doesn't appear to be open in the next week, so I won't call them.`,
  doNotCall: (name: string) =>
    `${name} has asked not to get calls from Ambaron, so I won't call them.`,
  /** A YES, or an approved call at its placing, that the owner's plan no longer covers. */
  notCovered: (vehicle: string) =>
    `Your plan no longer covers shop calls for your ${vehicle}, so I didn't call. You can choose which vehicles it covers on your Vehicles page.`,
  capReached:
    "You've reached your limit on shop calls for now, so I didn't call. Ask me again later.",

  /** A call the caller refused, by its reason. */
  refused: (refusal: ShopCallRefusal | "changed", shop: { name: string; phone: string }) => {
    switch (refusal) {
      case "do_not_call":
        return `${shop.name} has asked not to get calls from Ambaron, so I didn't call. You can call them yourself at ${readableNumber(shop.phone)}.`;
      case "mobile_number":
        return `${shop.name}'s number is a mobile line, and I don't call those. You can call them yourself at ${readableNumber(shop.phone)}.`;
      case "outside_window":
        return `${shop.name} closed before I could call. Ask me again and I'll call when they're open.`;
      case "cap_reached":
        return `I've reached the call limit for now, so I didn't call ${shop.name}.`;
      case "not_configured":
        return `I couldn't place the call to ${shop.name} just now. You can call them yourself at ${readableNumber(shop.phone)}.`;
      case "changed":
        return `${shop.name}'s details changed after you said yes, so I didn't call. Ask me to look again and I'll send you a fresh list.`;
    }
  },

  /** What a call came to, by its kind. A summary is the voice engine's notes, quoted and labeled. */
  quoted: (name: string, amountCents: number | null) =>
    amountCents === null
      ? `${name} answered, but didn't give a price for the job.`
      : `${name} quoted ${dollars(amountCents)} for the job.`,
  booked: (name: string, when: string) => `You're scheduled at ${name} for ${when}.`,
  /** The voice engine's own summary, set apart as its notes and never as ours. */
  notes: (summary: string) => `Notes from the call: "${summary}"`,
  noAnswer: (name: string) => `${name} didn't answer.`,
  voicemail: (name: string) => `${name}'s line went to voicemail.`,
  busy: (name: string) => `${name}'s line was busy.`,
  wrongNumber: (name: string) =>
    `The number I had for ${name} reached someone else, so I've taken it off my list.`,
  closed: (name: string) => `${name} said they're closed.`,
  refusedAi: (name: string, phone: string) =>
    `${name} didn't want to talk with an AI assistant. You can call them yourself at ${readableNumber(phone)}.`,
  askedNotToCall: (name: string, phone: string) =>
    `${name} asked not to get calls from Ambaron, so I won't call them again. You can call them yourself at ${readableNumber(phone)}.`,
  failed: (name: string) => `My call to ${name} didn't go through.`,

  /** The plain card's words, drawn on the picture (src/shops/card-render.ts). */
  cardConfirmed: "Phone verified on shop's website",
  cardUnconfirmed: "Phone not yet verified on shop's website",
  cardMiles: (miles: number | null) =>
    miles === null
      ? "Distance not known"
      : miles === 0
        ? "In your ZIP code"
        : `About ${miles} mi away`,
  cardDefaultHours: (line: string) => `Estimated hours (not confirmed by shop): ${line}`,
  cardKind: {
    independent: "Independent shop",
    chain: "Chain shop",
    dealer: "Dealer service",
    unknown: "Repair shop",
  },
} as const;

/** A booked time, as the owner reads it on the shop's clock: "Tue, Dec 9 at 10:30 AM". */
export function bookedTime(when: Date, timeZone: string): string {
  const day = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(when);
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  }).format(when);
  return `${day} at ${time}`;
}

/**
 * The voice engine's summary made safe to quote: one line, no control characters, no quote marks
 * of its own, at most 280 characters. It is outside content: shown only inside SHOP_WORDS.notes.
 */
export function quotableSummary(summary: string): string {
  const text = summary
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/["\u201C\u201D]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 280 ? `${text.slice(0, 277).trimEnd()}...` : text;
}

/** The words with any full stops, and the spaces before them, taken off their end. */
function withoutEndStop(words: string): string {
  return words.replace(/[\s.]+$/u, "");
}

// Step 4: owner agent. The job a booking call carries: the job, and the time the owner named in
// their own words, since the shop-call port has no field for a time (docs/owner-agent.md,
// "Booking a time"). Read by the call as "The work is: an oil change. Preferred time: Tuesday
// morning." (src/voice/wording.ts), so neither part keeps a full stop of its own. Held to the job
// column's 120 characters by shortening the job, never the time the owner approved; a time is at
// most 40 characters (src/owner-agent/booking.ts).
export function jobWithTime(job: string, when: string | null | undefined): string {
  if (!when) {
    return job;
  }
  const time = withoutEndStop(when);
  const suffix = `. Preferred time: ${time}`;
  const kept = withoutEndStop(job.slice(0, Math.max(1, 120 - suffix.length)));
  return `${kept}${suffix}`;
}
