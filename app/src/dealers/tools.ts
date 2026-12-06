// The tools of the dealer channel and the Buying Pass. A tool added here is registered by this
// list alone (ALL_TOOLS in src/agent/tools.ts), and follows AGENTS.md, "New tool": this folder
// imports only types from src/agent/tools.ts, a tool that contacts a dealer acts and so carries
// `acts: true` and goes through `propose`, and a tool for a run a dealer's email starts names
// "dealer" in its trust and no tool of another level does.
//
// record_quote (docs/dealers.md, "The written quote"): a dealer's run reads a written quote
// into typed lines and code stores it. The model proposes the lines and copies each amount as
// printed; code reads every amount, and the store (src/dealers/quote-store.ts) finds the email
// in the run's own thread, holds it to the dealership, finds the amounts and the car's VIN in the
// email's own words, and works out the check and the facts. Nothing the model says decides
// whether a quote is itemised or adds up, or which car it is for. It contacts nobody and tells the
// buyer nothing, so it is not marked `acts`. Nothing starts a dealer's run yet, so only tests
// reach it.

import { z } from "zod";
import type { ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { parseQuoteAmount } from "./quote-amount.js";
import type { CarMatch, RecordAnswer, StoredQuote } from "./quote-store.js";
import { quoteDollars } from "./quote-wording.js";
import { QUOTE_LINES_MAX, type QuoteLine, type QuoteLineKind } from "./quotes.js";

const LINE_KINDS = [
  "price",
  "dealer_fee",
  "add_on",
  "tax",
  "state_fee",
  "discount",
  "trade_in",
  "other",
] as const satisfies readonly QuoteLineKind[];

/** The most attachments one stored email lists that a quote may name. */
const ATTACHMENT_NUMBER_MAX = 50;

type Args = {
  email_id: string;
  attachment?: number | undefined;
  stated_total?: string | undefined;
  vin?: string | undefined;
  lines: { kind: QuoteLineKind; label: string; amount: string }[];
};

const refused = (error: string): ToolOutput => ({ ok: false, error });

const NOT_HERE = refused(
  "no quote can be recorded in this run. Nothing was stored. Do not try again here.",
);
/**
 * A quote in an attachment is not recorded in a dealer's run: no model is shown an attachment's
 * contents in this build, so a quote "read" from one would be made up. The piece that shows the
 * model an attachment removes this refusal.
 */
const ATTACHMENT_NOT_READ = refused(
  "code cannot open attachments yet, so a quote is recorded only from the email's own words. Nothing was stored. Class the email quote_in_attachment and reply in_the_email.",
);
const NOTHING_GIVEN = refused(
  "a quote needs at least a line or a stated total. Nothing was stored.",
);
const REFUSALS: Record<
  "no_thread" | "not_this_thread" | "not_dealership" | "no_such_attachment" | "different_reading",
  ToolOutput
> = {
  no_thread: refused(
    "this run has no dealer's email of its own, so no quote can be recorded in it. Nothing was stored.",
  ),
  not_this_thread: refused(
    "that is not an email the dealer sent in this run's thread. Use the id of one of this thread's inbound emails. Nothing was stored.",
  ),
  not_dealership: refused(
    "that email is not the dealership's own: it came from another domain, or its sender could not be authenticated. No quote is taken from it. Nothing was stored.",
  ),
  no_such_attachment: refused(
    "that email lists no attachment with that number. Give the attachment's number in the email's list, 1 for the first, or null when the quote is in the email's own words. Nothing was stored.",
  ),
  different_reading: refused(
    "this email, or this attachment, already has a recorded reading with other lines or another total, and this one is not better established. The first reading stands, and nothing was stored. Do not record it again.",
  ),
};

/**
 * Said after each answer that matched no car: a dealer is never asked to confirm a VIN or which
 * car a quote is for. The run's real-model test drafted exactly that question after every first
 * quote whose email did not repeat the VIN.
 */
const NO_QUESTION = "This needs no question to the dealer: the thread is about one car.";

/** What the model is told of the car, in fixed words. */
const CAR_WORDS: Record<CarMatch, string> = {
  matched: "The car was matched from a VIN in the email's own words.",
  no_vin_in_email: `No car was matched: the email's own words hold no VIN. ${NO_QUESTION}`,
  vin_not_in_email: `No car was matched: the VIN you gave is not in the email's own words, so it was not used. ${NO_QUESTION}`,
  no_stored_car: `No car was matched: the VIN in the email is not one of the buyer's stored cars. ${NO_QUESTION}`,
  ambiguous: `No car was matched: the email's VINs lead to more than one of the buyer's stored cars. ${NO_QUESTION}`,
};

/**
 * What the model is told of a stored quote: code's check and facts, as fixed words and codes.
 * The figures are the stored quote's own, and nothing in it is the model's to repeat to the
 * buyer as a judgement: showing a quote is code's text, which a later piece sends.
 */
function told(quote: StoredQuote, status: string, car: CarMatch | null): ToolOutput {
  const difference = quote.differenceCents;
  const sums =
    difference === null
      ? "Whether its lines add up cannot be said: it has no total above zero, or its lines are not real."
      : quote.sums
        ? "Its lines add up to the total."
        : `Its lines do not add up: the total is ${quoteDollars(Math.abs(difference))} ${difference > 0 ? "more" : "less"} than its lines.`;
  const source =
    quote.sourceCheck === "amounts_in_text"
      ? "Code found every amount you gave in the email's own words."
      : quote.attachmentRef !== null
        ? "It was read from an attachment code cannot read, so it stands as your reading."
        : "Code did not find every amount you gave in the email's own words, so it stands as your reading.";
  return {
    ok: true,
    status,
    itemised: quote.itemised,
    adds_up: quote.sums,
    difference_cents: difference,
    source_check: quote.sourceCheck,
    problems: [...quote.problems],
    flags: [...quote.flags],
    tax: quote.taxReason === null ? "judged" : `not_judged:${quote.taxReason}`,
    car_matched: quote.listingId !== null,
    note: [
      status === "already_recorded"
        ? "This reading was already recorded, as these same lines; nothing was stored again."
        : status === "replaced"
          ? "Code stored this as the better established reading of a source read before; the first reading is kept."
          : "Code stored this reading.",
      source,
      quote.itemised
        ? "It is itemised."
        : "It is not itemised, so it does not count as a written out-the-door quote.",
      sums,
      ...(car === null ? [] : [CAR_WORDS[car]]),
      "Nothing was sent to the buyer or the dealer. Do not tell anyone the quote is good or bad.",
    ].join(" "),
  };
}

async function recordQuote(ctx: ToolContext, args: Args): Promise<ToolOutput> {
  const quotes = ctx.quotes;
  const claim = ctx.scope.claim;
  if (!quotes || !claim || ctx.trust !== "dealer") {
    return NOT_HERE;
  }
  if (args.attachment !== undefined) {
    return ATTACHMENT_NOT_READ;
  }
  // Every amount is read by code first: one that cannot be read refuses the whole call.
  const lines: QuoteLine[] = [];
  for (const [at, line] of args.lines.entries()) {
    const cents = parseQuoteAmount(line.amount);
    if (cents === undefined) {
      return refused(
        `line ${at + 1}'s amount could not be read. Copy it exactly as printed: digits, commas between thousands, a point and two decimals, a minus or parentheses for a negative, nothing else. Nothing was stored.`,
      );
    }
    lines.push({ kind: line.kind, label: line.label, cents });
  }
  let statedTotalCents: number | null = null;
  if (args.stated_total !== undefined) {
    const total = parseQuoteAmount(args.stated_total);
    if (total === undefined) {
      return refused(
        "the stated total could not be read. Copy it exactly as printed, or give null when the dealer stated none. Nothing was stored.",
      );
    }
    statedTotalCents = total;
  }
  if (lines.length === 0 && statedTotalCents === null) {
    return NOTHING_GIVEN;
  }
  const answer: RecordAnswer = await quotes.record({
    customerId: ctx.scope.customerId,
    claim,
    emailId: args.email_id,
    attachmentNumber: args.attachment ?? null,
    vinHint: args.vin ?? null,
    statedTotalCents,
    lines,
  });
  switch (answer.status) {
    case "recorded":
    case "replaced":
      return told(answer.quote, answer.status, answer.car);
    case "already_recorded":
      return told(answer.quote, answer.status, null);
    default:
      return REFUSALS[answer.status];
  }
}

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function dealerTools(_kit: ToolKit): ToolDef<any>[] {
  const recordQuoteTool: ToolDef<Args> = {
    name: "record_quote",
    description:
      "Record a dealer's written quote from one of this thread's emails, line by line, as the dealer wrote it: each line's kind, the dealer's own words for it, and its amount copied exactly as printed, sign and all. Choose each line's kind; do not change any amount or sign. Code reads every amount, looks for them and for the car's VIN in the email's own words, checks whether the quote is itemised and whether its lines add up to the total, holds it against the tax and fees it expects, and stores it. Use it once for each quote the dealer sent. Only a quote in the email's own words can be recorded: code cannot open attachments yet. It sends nothing to anyone.",
    args: z.strictObject({
      email_id: z
        .uuid()
        .describe("The stored email from the dealer that holds the quote, in this run's thread."),
      attachment: z
        .number()
        .int()
        .min(1)
        .max(ATTACHMENT_NUMBER_MAX)
        .optional()
        .describe(
          "The attachment's number in the email's list of attachments, 1 for the first, when the quote is in an attachment. Null when the quote is in the email's own words.",
        ),
      stated_total: z
        .string()
        .max(40)
        .optional()
        .describe(
          'The total out the door exactly as the dealer printed it, such as "31,842.00". Null when the dealer stated no total.',
        ),
      vin: z
        .string()
        .max(40)
        .optional()
        .describe(
          "When the email's own words hold more than one VIN, the one the quote is for, exactly as printed there. Null otherwise.",
        ),
      lines: z
        .array(
          z.strictObject({
            kind: z
              .enum(LINE_KINDS)
              .describe(
                "price for the car's selling price; dealer_fee for the dealer's own fees (doc, dealer, predelivery, electronic filing); add_on for a product or accessory the dealer adds; tax for a sales tax or surtax; state_fee for title, registration and tag; discount for money off; trade_in for a trade-in credit; other for anything else.",
              ),
            label: z
              .string()
              .max(1000)
              .describe("The dealer's own words for the line, as printed."),
            amount: z
              .string()
              .max(40)
              .describe(
                'The line\'s amount exactly as printed, such as "1,299.00", "-500" or "($500.00)".',
              ),
          }),
        )
        .max(QUOTE_LINES_MAX)
        .describe(
          "Every line of the quote, in the dealer's order. Empty when the dealer gave only a total.",
        ),
    }),
    trust: ["dealer"],
    label: "shopping",
    run: recordQuote,
  };
  return [recordQuoteTool];
}
