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
