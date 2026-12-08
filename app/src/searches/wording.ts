// Every word code texts a buyer about their searches is written here, from stored fields
// (docs/searches.md, "The tools"). None of it is model output. The values in it are the
// search's own fields, cleaned when the search was stored; the buyer's free-text wishes are
// never put in a text, since they are the model's words.
//
// The read-back is where a wrong field is caught, so it says every field the search holds.

import { dollars } from "../listings/wording.js";
import type { SearchFields } from "./fields.js";
import { type WiderOffer, widerOfferText } from "./wider.js";

/** "a", "a or b", "a, b, or c". */
export function joinOr(values: readonly string[]): string {
  if (values.length <= 1) {
    return values[0] ?? "";
  }
  if (values.length === 2) {
    return `${values[0]} or ${values[1]}`;
  }
  return `${values.slice(0, -1).join(", ")}, or ${values.at(-1)}`;
}

/** "a", "a and b", "a, b, and c". */
function joinAnd(values: readonly string[]): string {
  if (values.length <= 1) {
    return values[0] ?? "";
  }
  if (values.length === 2) {
    return `${values[0]} and ${values[1]}`;
  }
  return `${values.slice(0, -1).join(", ")}, and ${values.at(-1)}`;
}

function yearsWords(fields: Pick<SearchFields, "yearMin" | "yearMax">): string | null {
  const { yearMin, yearMax } = fields;
  if (yearMin !== null && yearMax !== null) {
    return yearMin === yearMax ? String(yearMin) : `${yearMin} to ${yearMax}`;
  }
  if (yearMin !== null) {
    return `${yearMin} or newer`;
  }
  if (yearMax !== null) {
    return `${yearMax} or older`;
  }
  return null;
}

const INVENTORY_WORDS: Record<string, string> = {
  new: "new",
  used: "used",
  certified: "certified pre-owned",
};

/**
 * What the search is for, in a few words: "2022 or newer Honda CR-V". Makes and models are
 * stored as two lists, and the provider matches any make with any model, so a model is never
 * paired with a make here: "CR-V, RAV4 or CX-5 from Honda, Toyota or Mazda".
 */
export function searchName(fields: SearchFields): string {
  const words: string[] = [];
  const years = yearsWords(fields);
  if (years) {
    words.push(years);
  }
  if (fields.models.length > 0) {
    if (fields.makes.length === 1) {
      words.push(`${fields.makes[0]} ${joinOr(fields.models)}`);
    } else if (fields.makes.length > 1) {
      words.push(`${joinOr(fields.models)} from ${joinOr(fields.makes)}`);
    } else {
      words.push(joinOr(fields.models));
    }
  } else {
    if (fields.makes.length > 0) {
      words.push(joinOr(fields.makes));
    }
    if (fields.bodyTypes.length > 0) {
      words.push(joinOr(fields.bodyTypes));
    }
  }
  if (fields.trims.length > 0) {
    words.push(`in ${joinOr(fields.trims)} trim`);
  }
  return words.join(" ");
}

/** How often a plan's searches are checked, in words. */
export function checksWords(checksPerDay: number): string {
  if (checksPerDay === 1) {
    return "once a day";
  }
  if (checksPerDay === 2) {
    return "twice a day";
  }
  return `${checksPerDay} times a day`;
}

const plainToken = (token: string) => token.replaceAll("_", " ");

/** The sentences of the read-back's second line: everything a search holds past its name. */
export function detailSentences(fields: SearchFields): string[] {
  const sentences: string[] = [];
  if (fields.models.length > 0 && fields.bodyTypes.length > 0) {
    sentences.push(`Body type: ${joinOr(fields.bodyTypes)}.`);
  }
  if (fields.priceMax !== null) {
    // The limit is on the price the dealer advertises, which is what the provider's filter
    // reads, whatever that price does or does not include: say so, since each card also carries
    // an out-the-door estimate that can be higher.
    sentences.push(`Asking price under ${dollars(fields.priceMax)}.`);
  }
  if (fields.milesMax !== null) {
    sentences.push(`Under ${fields.milesMax.toLocaleString("en-US")} miles.`);
  }
  if (fields.colors.length > 0) {
    sentences.push(`In ${joinOr(fields.colors.map((colour) => colour.toLowerCase()))}.`);
  }
  if (fields.excludeColors.length > 0) {
    sentences.push(
      `Any colour but ${joinOr(fields.excludeColors.map((colour) => colour.toLowerCase()))}.`,
    );
  }
  if (fields.drivetrains.length > 0) {
    sentences.push(`Drivetrain: ${joinOr(fields.drivetrains)}.`);
  }
  if (fields.fuelTypes.length > 0) {
    sentences.push(`Fuel: ${joinOr(fields.fuelTypes)}.`);
  }
  if (fields.transmissions.length > 0) {
    sentences.push(`Transmission: ${joinOr(fields.transmissions)}.`);
  }
  if (fields.features.length > 0) {
    sentences.push(`With ${joinAnd(fields.features.map(plainToken))}.`);
  }
  if (fields.excludePreviousUse.length > 0) {
    sentences.push(`No ${joinOr(fields.excludePreviousUse.map(plainToken))} cars.`);
  }
  sentences.push(`Within ${fields.radiusMiles} miles of ${fields.postalCode}.`);
  return sentences;
}

/** The words that say the cars a changed search carried over keep their numbers. */
const KEEP_NUMBERS = "The cars I already showed you keep their numbers.";

/**
 * The last line of a read-back, which leads into its cards: how many follow, and whether a
 * change carried over cars the buyer was already shown, which are not shown again. It says
 * they keep their numbers only when some of those numbers still carry on (two days from when
 * the car was shown): past that the carry clears them.
 */
function readBackLead(cars: number, carriedOver: number, numbersKept: boolean): string {
  if (carriedOver > 0) {
    if (cars === 0) {
      const seen =
        "Nothing new to show you right now: the newest matches are cars you have already seen.";
      return numbersKept ? `${seen} They keep their numbers.` : seen;
    }
    const lead =
      cars === 1
        ? "Here is the newest match you have not seen yet."
        : "Here are the newest matches you have not seen yet.";
    return numbersKept ? `${lead} ${KEEP_NUMBERS}` : lead;
  }
  if (cars === 0) {
    return "Nothing matches right now, so I will keep looking.";
  }
  return cars === 1 ? "Here is the newest match." : "Here are the newest matches.";
}

/**
 * The text that reads a search back (docs/searches.md, "The tools"). The buyer reads what the
 * search is before what it found, so these words come first in the text and its cards follow
 * them (MessagePayload's `wordsFirst`). `numbersKept` says whether any of the cars carried over
 * still has a number that carries on. `carriedOver` is how many of a changed search's first
 * results the buyer was already shown under the search it replaces (none for a new search).
 * `widerOffer`, when given, adds code's one offer to look across Florida as a paragraph of its
 * own (widerOfferFor in wider.ts decides it): before the lead-in line, or after it when code holds
 * no car for the search, so that "nothing matches" is said once.
 */
export function readBackText(
  fields: SearchFields,
  options: {
    checksPerDay: number;
    cars: number;
    change: boolean;
    carriedOver?: number;
    numbersKept?: boolean;
    widerOffer?: WiderOffer | undefined;
  },
): string {
  const watching = watchingWords(fields);
  const lines = [
    `${options.change ? "Changed. " : ""}Watching for: ${watching}.`,
    detailSentences(fields).join(" "),
    `I check ${checksWords(options.checksPerDay)} and text you when something is worth a look.`,
  ];
  const lead = readBackLead(options.cars, options.carriedOver ?? 0, options.numbersKept ?? true);
  const offer = options.widerOffer;
  if (offer === undefined) {
    return [lines.join("\n"), lead].join("\n\n");
  }
  const offered = widerOfferText(offer);
  return (
    offer.held === 0 ? [lines.join("\n"), lead, offered] : [lines.join("\n"), offered, lead]
  ).join("\n\n");
}

/** "used Honda CR-V": the search's kind of car and its name, as the read-back's first line says. */
export function watchingWords(fields: SearchFields): string {
  const inventory = fields.inventory.map((kind) => INVENTORY_WORDS[kind] ?? kind);
  return [inventory.length > 0 ? joinOr(inventory) : null, searchName(fields)]
    .filter((part): part is string => part !== null && part !== "")
    .join(" ");
}

export function pausedText(fields: SearchFields): string {
  return `Paused: ${searchName(fields)}. I will not check it until you ask me to start it again.`;
}

export function resumedText(fields: SearchFields, checksPerDay: number): string {
  return `Back on: ${searchName(fields)}. I check ${checksWords(checksPerDay)} and text you when something is worth a look.`;
}

export function endedText(fields: SearchFields): string {
  return `Ended: ${searchName(fields)}. I have stopped watching it.`;
}

/** The words after the cards of show_matches, which may carry a single car. */
export function matchesText(cars: number): string {
  return cars === 1
    ? "That is the best match you have not seen yet. Ask me about it by its number."
    : "Those are the best matches you have not seen yet. Ask me about any of them by its number.";
}

/** What a whole-message command past the allowance says when there is nothing to do. */
export const NO_SEARCH_TO_PAUSE = "You have no search running to pause.";
export const NO_SEARCH_TO_RESUME = "You have no paused search to start again.";
export const NO_SEARCH_TO_END = "You have no search to end.";
export const RESUME_OVER_LIMIT =
  "Your plan has no room for another running search, so nothing was started.";
