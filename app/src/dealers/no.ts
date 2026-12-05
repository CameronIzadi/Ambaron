// The opt-out a dealer is told about in the first email ("reply stop"), read from the reply's own
// first line (docs/dealers.md, "A dealer's no"). As the buyer's opt-out words are read (AGENTS.md,
// "Reading numbers out of text"), the line is compared whole with a fixed list and nothing in it
// is parsed: a longer refusal in a dealer's own words is for the dealer's run of a later piece,
// which may only ever add a suppression (addDealerNo in src/dealers/directory.ts).

/** The whole first lines that are a dealer's no. Lower case, with no trailing punctuation. */
export const OPT_OUT_LINES: readonly string[] = [
  "stop",
  "unsubscribe",
  "remove",
  "remove me",
  "do not contact",
  "opt out",
];

/**
 * The reply's own first line: the first line of the text that holds anything but white space,
 * trimmed, lower-cased, with runs of spaces made one and trailing punctuation removed. A first
 * line that is quoted history (it starts with ">") is not the reply's own, and gives none.
 */
export function firstLineOf(text: string): string | undefined {
  const line = text.split(/\r\n|\r|\n/).find((candidate) => candidate.trim() !== "");
  if (line === undefined) {
    return undefined;
  }
  const trimmed = line.trim();
  if (trimmed.startsWith(">")) {
    return undefined;
  }
  return trimmed
    .toLowerCase()
    .replace(/[ \t]+/g, " ")
    .replace(/[.!?,;:]+$/, "")
    .trim();
}

/** Whether an email's words are a dealer's no: its first line is one of OPT_OUT_LINES, whole. */
export function isOptOutReply(text: string): boolean {
  const line = firstLineOf(text);
  return line !== undefined && OPT_OUT_LINES.includes(line);
}

/**
 * The whole phrases that are a dealer's no anywhere in its own words, read only in an email that
 * starts no dealer's run (applyOptOutPhrase in src/dealers/directory.ts). Lower case, as the
 * cleaned text has them. A refusal in other words is not among them, and is missed there. The bare
 * word "unsubscribe" is not one: a mail program's footer ("To unsubscribe from these emails, click
 * here") and our own quoted line carry it, while a whole first line "unsubscribe" is still a no
 * (OPT_OUT_LINES). No line of an email code sends holds any of these (test/dealers-no.test.ts).
 */
export const OPT_OUT_PHRASES: readonly string[] = [
  "take us off",
  "remove us",
  "do not contact",
  "don't contact",
  "stop emailing",
  "unsubscribe me",
  "unsubscribe us",
];

/**
 * An email's own words as the phrases are compared with them: its lines that are not quoted
 * history (a line starting with ">"), lower case, with a curly apostrophe made straight and every
 * run of anything but letters, digits and apostrophes made one space, with a space at each end.
 */
export function phraseTextOf(text: string): string {
  const own = text
    .split(/\r\n|\r|\n/)
    .filter((line) => !line.trim().startsWith(">"))
    .join(" ")
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[^\p{L}\p{N}']+/gu, " ")
    .trim();
  return ` ${own} `;
}

/** Whether an email's own words hold one of OPT_OUT_PHRASES as whole words. */
export function holdsOptOutPhrase(text: string): boolean {
  const own = phraseTextOf(text);
  return OPT_OUT_PHRASES.some((phrase) => own.includes(` ${phrase} `));
}
