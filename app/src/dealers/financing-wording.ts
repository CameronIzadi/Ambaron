// The fixed text of the financing comparison (docs/pass.md, "The financing comparison"): a pure
// function from stored offers and the amount they are compared on to the words the buyer reads,
// laid out for a phone as the quotes' texts are (src/dealers/quote-wording.ts): each fixed
// sentence wrapped to lines of at most 30 characters, a lender's name kept whole on its own line.
//
// This is arithmetic on figures the buyer and the dealer gave, never advice. Every figure is a
// stored offer's own, or worked out from it on the one amount by src/dealers/financing-math.ts.
// The text says what each offer costs and which costs least, as computed: nothing says which loan
// to take, that a loan is good, what rate the buyer could get or qualifies for, or what they will
// save, and test/financing-wording.test.ts scans everything this file can write for such words.

import { loanCost } from "./financing-math.js";
import type { StoredOffer } from "./financing-store.js";
import { QUOTE_LINE_WIDTH, quoteDollars, wrapped } from "./quote-wording.js";

/** Where the one amount every offer is worked out on came from. */
export type ComparisonBasis =
  /** The total of the buyer's latest written quote that passes, less a down payment they gave. */
  | { kind: "quote"; amountCents: number; downCents: number | null }
  /** The amount the buyer's own latest offer states, when there is no such quote. */
  | { kind: "buyer"; amountCents: number };

/** A rate the way the buyer reads it: two decimals at least, three when it has them. */
export function rateText(aprThousandths: number): string {
  const whole = Math.floor(aprThousandths / 1000);
  const rest = aprThousandths % 1000;
  const decimals =
    rest % 10 === 0 ? String(rest / 10).padStart(2, "0") : String(rest).padStart(3, "0");
  return `${whole}.${decimals}%`;
}

/** The fixed sentences the comparison may say. */
export const FINANCING_SENTENCES = {
  onAmount: (cents: number) => `On ${quoteDollars(cents)} financed:`,
  fromQuote: "(your latest written quote's total)",
  fromQuoteLessDown: (downCents: number) =>
    `(your latest written quote's total, less your ${quoteDollars(downCents)} down)`,
  fromBuyer: "(the amount you gave me)",
  terms: (aprThousandths: number, months: number) =>
    `${rateText(aprThousandths)} for ${months} months`,
  monthly: (cents: number) => `${quoteDollars(cents)} a month`,
  interest: (cents: number) => `${quoteDollars(cents)} in interest`,
  fromTheirEmail: "From their email.",
  asReadFromAttachment: "As I read their attachment.",
  paymentAbove: (cents: number) =>
    `Their payment is ${quoteDollars(cents)} a month more than this rate gives.`,
  paymentBelow: (cents: number) =>
    `Their payment is ${quoteDollars(cents)} a month less than this rate gives.`,
  lowest: "Lowest interest:",
  lowestAt: (months: number) => `Lowest interest at ${months} months:`,
  lessThanNext: (cents: number) => `${quoteDollars(cents)} less interest than the next.`,
  differentLengths: "These run for different lengths, so the totals aren't like for like.",
  whoseFigures: (from: "you" | "dealer" | "dealers" | "you_and_dealer" | "you_and_dealers") =>
    `These are the figures ${
      {
        you: "you",
        dealer: "the dealer",
        dealers: "the dealers",
        you_and_dealer: "you and the dealer",
        you_and_dealers: "you and the dealers",
      }[from]
    } gave me. I haven't checked them with any lender.`,
} as const;

/** One offer worked out on the common amount. */
interface Costed {
  offer: StoredOffer;
  interestCents: number;
  monthlyCents: number;
}

/** The lines of one offer: the lender, its terms, and what it costs on the common amount. */
function offerLines(costed: Costed): string[] {
  const { offer } = costed;
  const lines = [
    offer.lender,
    FINANCING_SENTENCES.terms(offer.aprThousandths, offer.termMonths),
    FINANCING_SENTENCES.monthly(costed.monthlyCents),
    FINANCING_SENTENCES.interest(costed.interestCents),
  ];
  if (offer.source === "dealer") {
    lines.push(
      ...wrapped(
        offer.sourceCheck === "not_checked"
          ? FINANCING_SENTENCES.asReadFromAttachment
          : FINANCING_SENTENCES.fromTheirEmail,
      ),
    );
  }
  const difference = offer.paymentDifferenceCents;
  if (offer.paymentCheck === "payment_above_rate" && difference !== null) {
    lines.push(...wrapped(FINANCING_SENTENCES.paymentAbove(Math.abs(difference))));
  } else if (offer.paymentCheck === "payment_below_rate" && difference !== null) {
    lines.push(...wrapped(FINANCING_SENTENCES.paymentBelow(Math.abs(difference))));
  }
  return lines;
}

/** Whose figures the comparison holds, for its last line. */
function whose(offers: readonly StoredOffer[]) {
  const buyer = offers.some((offer) => offer.source === "buyer");
  const threads = new Set(
    offers.filter((offer) => offer.source === "dealer").map((offer) => offer.threadId),
  );
  if (threads.size === 0) {
    return "you" as const;
  }
  const dealers = threads.size > 1 ? "dealers" : "dealer";
  return buyer ? (`you_and_${dealers}` as const) : dealers;
}

/**
 * The comparison's text. Offers are grouped by term, shortest first, and within a term ordered
 * by total interest on the common amount, the lowest first (a tie keeps the order stored). Only
 * offers of the same term are ranked: for each term two or more offers share, the closing names
 * the one with the lowest interest and how much less it is than the next, unless the two tie.
 * When no two share a term, nothing is ranked and one fixed line says why. One offer alone is
 * shown and nothing is said of a ranking. Every comparison ends with whose figures these are.
 * An empty list gives no text: the tool refuses before it gets here.
 */
export function comparisonText(basis: ComparisonBasis, offers: readonly StoredOffer[]): string {
  if (offers.length === 0) {
    throw new Error("a comparison needs at least one offer");
  }
  const amount = basis.amountCents;
  const costed: Costed[] = offers.map((offer) => {
    const cost = loanCost(amount, offer.aprThousandths, offer.termMonths);
    return { offer, interestCents: cost.interestCents, monthlyCents: cost.monthlyCents };
  });
  const terms = [...new Set(costed.map((item) => item.offer.termMonths))].sort((a, b) => a - b);
  const groups = terms.map((months) =>
    costed
      .filter((item) => item.offer.termMonths === months)
      // A stable sort: a tie keeps the order the offers were stored in.
      .sort((a, b) => a.interestCents - b.interestCents),
  );

  const blocks: string[][] = [
    [
      FINANCING_SENTENCES.onAmount(amount),
      ...wrapped(
        basis.kind === "buyer"
          ? FINANCING_SENTENCES.fromBuyer
          : basis.downCents === null
            ? FINANCING_SENTENCES.fromQuote
            : FINANCING_SENTENCES.fromQuoteLessDown(basis.downCents),
      ),
    ],
    ...groups.flat().map(offerLines),
  ];

  const shared = groups.filter((group) => group.length >= 2);
  if (shared.length > 0) {
    for (const group of shared) {
      const [lowest, next] = group;
      if (!lowest || !next || lowest.interestCents === next.interestCents) {
        continue;
      }
      blocks.push([
        ...wrapped(
          terms.length === 1
            ? FINANCING_SENTENCES.lowest
            : FINANCING_SENTENCES.lowestAt(lowest.offer.termMonths),
        ),
        lowest.offer.lender,
        ...wrapped(FINANCING_SENTENCES.lessThanNext(next.interestCents - lowest.interestCents)),
      ]);
    }
  } else if (offers.length > 1) {
    blocks.push(wrapped(FINANCING_SENTENCES.differentLengths));
  }
  blocks.push(wrapped(FINANCING_SENTENCES.whoseFigures(whose(offers))));
  return blocks.map((block) => block.join("\n")).join("\n\n");
}

/** The width the comparison's lines are held to where names allow, as the quotes' are. */
export const FINANCING_LINE_WIDTH = QUOTE_LINE_WIDTH;
