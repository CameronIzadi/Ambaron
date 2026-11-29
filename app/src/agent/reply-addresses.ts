// The web addresses a model's reply to the buyer may carry (docs/listings.md, rule 11): only the
// stored page address of one of the buyer's own cars, as car_details gives it. A model, or a run
// started by a report from outside, could otherwise put any link in a text to the buyer, and
// the buyer would read it as Ambaron's. Code holds every address in a reply to the stored
// ones and takes out the rest, so the model's say-so never decides which links go out.

import { and, eq, gt, isNotNull } from "drizzle-orm";
import { asRead, readsAsWebAddress, UNSEEN } from "../alerts/wording.js";
import type { Tx } from "../db/client.js";
import { listings } from "../db/schema.js";

/**
 * What stands in for an address that was taken out. Fixed words, which do not themselves read
 * as a web address, so a held reply never holds one it was not allowed.
 */
export const LINK_REMOVED = "[link removed]";

// Punctuation that may stand around an address in a sentence and is left as it is: an
// address in brackets or quotes, or at the end of a sentence. Nothing else is taken for
// punctuation: a stored address followed by a slash, a query or a letter is another address.
const LEADING: ReadonlySet<string> = new Set(["(", "[", "<", '"', "'", "\u201c", "\u2018"]);
const TRAILING: ReadonlySet<string> = new Set([
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  ")",
  "]",
  ">",
  '"',
  "'",
  "\u201d",
  "\u2019",
]);

// One plain email address and nothing else: an ASCII local part, an @ and a dotted ASCII host
// whose last label is letters. Email addresses are outside the rule (a buyer may ask which
// address is on their account), and the shape is strict on purpose: anything looser that
// holds an @ and reads as an address, such as one with a scheme, a slash or a query, is held
// as an address.
const EMAIL =
  /^[A-Za-z0-9._+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,10}[A-Za-z]{2,63}$/;

// An IPv4 literal: four groups of one to three digits, not inside a longer run of digits and
// dots nor glued to a letter before it, with anything after it (a port, a path, a query, or
// nothing at all). A phone's link finder takes "192.0.2.1/car" for a link, and the alerts'
// reader, which looks for a dotted name with letters, does not. A bare dotted quad counts
// too: a phone may link it, and a version number written as four groups is the cost.
const IPV4 = /(?<![\p{L}\p{N}_.])\d{1,3}(?:\.\d{1,3}){3}(?!\d|\.\d)/u;

// What separates two words: whitespace, captured so it can be put back as it was, but not the
// zero-width no-break space U+FEFF. JavaScript counts it as whitespace, while a URL parser
// drops it, so "kbb\ufeff.com" is one word here and reads as kbb.com.
const BETWEEN_WORDS = /([^\S\ufeff]+)/u;

/**
 * The word as a link finder or a URL parser may read it: invisible and default-ignorable
 * characters taken out (a URL parser drops them, so "example\u200b.com" is example.com), then
 * compatibility forms and the other full stops read as plain ones, then taken out again in
 * case the forms brought one in.
 */
function bare(word: string): string {
  return asRead(word.replace(UNSEEN, "")).replace(UNSEEN, "");
}

/**
 * Whether one word of a reply reads as a web address: as `readsAsWebAddress` reads the word as
 * written, or the word with its invisible characters taken out, or when it holds an IPv4
 * literal. Broader than the alerts' reader on purpose: an alert's message that reads as an
 * address is replaced whole, while a reply keeps every word but this one.
 */
export function wordHoldsAddress(word: string): boolean {
  if (readsAsWebAddress(word)) {
    return true;
  }
  const read = bare(word);
  return readsAsWebAddress(read) || IPV4.test(read);
}

/**
 * Whether a text holds anything a reply's reader takes for a web address, word by word. The
 * reply tool asks it before it reads the stored addresses and of the held reply before the
 * first text of a thread. Exported for any other path that sends a model's words to the buyer.
 */
export function holdsAddress(text: string): boolean {
  return text.split(BETWEEN_WORDS).some((word) => word !== "" && wordHoldsAddress(word));
}

/** A word with its longest runs of edge punctuation apart from the rest. */
interface Edges {
  lead: string;
  core: string;
  trail: string;
}

function edgesOf(word: string): Edges {
  let leadEnd = 0;
  while (leadEnd < word.length && LEADING.has(word.charAt(leadEnd))) {
    leadEnd += 1;
  }
  let trailStart = word.length;
  while (trailStart > leadEnd && TRAILING.has(word.charAt(trailStart - 1))) {
    trailStart -= 1;
  }
  return {
    lead: word.slice(0, leadEnd),
    core: word.slice(leadEnd, trailStart),
    trail: word.slice(trailStart),
  };
}

/**
 * Whether the word is a stored address character for character, with nothing around it but
 * leading and trailing punctuation from the fixed sets. Every split of the edges is tried, so
 * a stored address that itself ends in a full stop or a bracket is still found. Only lengths
 * a stored address has are tried, so a word of many dots costs little.
 */
function isStoredWhole(
  word: string,
  stored: ReadonlySet<string>,
  lengths: readonly number[],
): boolean {
  // Where the longest leading run ends, and where the longest trailing run starts when it may
  // reach back over the leading one: the address may itself start or end with such a
  // character, so every split inside the two runs is a candidate.
  let leadMax = 0;
  while (leadMax < word.length && LEADING.has(word.charAt(leadMax))) {
    leadMax += 1;
  }
  let trailFrom = word.length;
  while (trailFrom > 0 && TRAILING.has(word.charAt(trailFrom - 1))) {
    trailFrom -= 1;
  }
  for (let start = 0; start <= leadMax; start += 1) {
    for (const length of lengths) {
      const end = start + length;
      if (end >= trailFrom && end <= word.length && stored.has(word.slice(start, end))) {
        return true;
      }
    }
  }
  return false;
}

export interface HeldReply {
  /** The reply as it may be sent: every other word as the model wrote it. */
  text: string;
  /** How many words were taken out and replaced by LINK_REMOVED. */
  removed: number;
}

/**
 * The reply with every word that reads as a web address, other than a stored address or one
 * plain email address, replaced by LINK_REMOVED, its edge punctuation kept. The text is split
 * at whitespace and the whitespace kept, so nothing but such a word changes, byte for byte.
 * A word is read by `wordHoldsAddress` (what `readsAsWebAddress` reads, with and without
 * invisible characters, and an IPv4 literal), so ordinary words with a dot in them, such as
 * "Node.js" or two sentences with no space after the full stop, and a version written as four
 * groups of digits, are taken out too: that is the price of a strict reader. The comparison
 * with a stored address is made on the word as written, so a stored address with an invisible
 * character put into it is not the stored address. A word that holds a stored address and anything
 * else glued to it (more path, a query, another address) is not the stored address, and is
 * taken out whole: nothing is salvaged from it. The text never becomes empty, because a
 * word taken out leaves the marker.
 */
export function holdToStoredAddresses(text: string, stored: ReadonlySet<string>): HeldReply {
  const lengths = [...new Set([...stored].map((address) => address.length))];
  let removed = 0;
  // With the separator captured, the even places are words and the odd ones whitespace.
  const pieces = text.split(BETWEEN_WORDS).map((piece, at) => {
    if (at % 2 === 1 || piece === "" || !wordHoldsAddress(piece)) {
      return piece;
    }
    const edges = edgesOf(piece);
    if (EMAIL.test(edges.core) || isStoredWhole(piece, stored, lengths)) {
      return piece;
    }
    removed += 1;
    return `${edges.lead}${LINK_REMOVED}${edges.trail}`;
  });
  return { text: pieces.join(""), removed };
}

/**
 * The page addresses of the buyer's own stored cars that have not run out, whatever their
 * status: the only addresses a reply may carry. Read in the buyer's scope, so row security
 * holds it to them as well as the filter on the customer.
 */
export async function storedPageAddresses(
  tx: Tx,
  customerId: string,
  now: Date,
): Promise<Set<string>> {
  const rows = await tx
    .select({ pageUrl: listings.pageUrl })
    .from(listings)
    .where(
      and(
        eq(listings.customerId, customerId),
        gt(listings.expiresAt, now),
        isNotNull(listings.pageUrl),
      ),
    );
  return new Set(rows.flatMap((row) => (row.pageUrl ? [row.pageUrl] : [])));
}

/**
 * What the model is told when addresses were taken out of its reply. Fixed words, with the
 * count. `delivered` says whether the reply went out, so the note never says the buyer has a
 * text they may not have.
 */
export function linksRemovedNote(removed: number, delivered: boolean): string {
  const one = removed === 1;
  const what = one ? "1 web address" : `${removed} web addresses`;
  return [
    `Code took ${what} out of that reply and put ${LINK_REMOVED} in ${one ? "its" : "their"} place: a reply may hold only the page address of one of the buyer's own cars, exactly as car_details gives it.`,
    ...(delivered ? ["The buyer has the rest of the reply."] : []),
    `Do not send ${one ? "the address" : "those addresses"} again.`,
  ].join(" ");
}
