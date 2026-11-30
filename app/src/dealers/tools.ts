// The tools of the dealer channel and the Buying Pass. A tool added here is registered by this
// list alone (ALL_TOOLS in src/agent/tools.ts), and follows AGENTS.md, "New tool": this folder
// imports only types from src/agent/tools.ts, a tool that contacts a dealer acts and so carries
// `acts: true` and goes through `propose`, and a tool for a run a dealer's email starts names
// "dealer" in its trust and no tool of another level does.
//
// record_quote (docs/dealers.md, "The written quote"): a dealer's run reads a written quote
// into typed lines and code stores it. The model proposes the lines and copies each amount as
// printed; code reads every amount, finds the email and the attachment in the run's own thread,
// matches the car, and works out the check and the facts. Nothing the model says decides
// whether a quote is itemised or adds up. It contacts nobody and tells the buyer nothing, so it
// is not marked `acts`. Nothing starts a dealer's run yet, so only tests reach it.

import { and, desc, eq, gt } from "drizzle-orm";
import { z } from "zod";
import type { ToolContext, ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import type { Tx } from "../db/client.js";
import { dealerEmails } from "../db/schema/pass.js";
import { listings } from "../db/schema.js";
import { parseQuoteAmount } from "./quote-amount.js";
import type { RecordAnswer, StoredQuote } from "./quote-store.js";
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

/** A VIN as printed: 17 letters and digits, never I, O or Q. */
const VIN = /^[A-HJ-NPR-Z0-9]{17}$/;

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
const NO_THREAD = refused(
  "this run has no dealer's email of its own, so no quote can be recorded in it. Nothing was stored.",
);
const NOT_THIS_THREAD = refused(
  "that is not an email the dealer sent in this run's thread. Use the id of one of this thread's inbound emails. Nothing was stored.",
);
const NO_SUCH_ATTACHMENT = refused(
  "that email lists no attachment with that number. Give the attachment's number in the email's list, 1 for the first, or null when the quote is in the email's own words. Nothing was stored.",
);
const DIFFERENT_READING = refused(
  "this email, or this attachment, already has a recorded quote with other lines or another total. The first reading stands, and nothing was stored. Do not record it again.",
);

/**
 * What the model is told of a stored quote: code's check and facts, as fixed words and codes.
 * The figures are the stored quote's own, and nothing in it is the model's to repeat to the
 * buyer as a judgement: showing a quote is code's text, which a later piece sends.
 */
function checked(quote: StoredQuote, status: "recorded" | "already_recorded"): ToolOutput {
  const sums =
    quote.differenceCents === null
      ? "Whether it adds up cannot be said: it has no total, or its lines are not real."
      : quote.sums
        ? "Its lines add up to the total the dealer stated."
        : `Its lines do not add up: the total the dealer stated is ${quote.differenceCents} cents ${quote.differenceCents > 0 ? "more" : "less"} than its lines.`;
  return {
    ok: true,
    status,
    itemised: quote.itemised,
    adds_up: quote.sums,
    difference_cents: quote.differenceCents,
    problems: [...quote.problems],
    flags: [...quote.flags],
    tax: quote.taxReason === null ? "judged" : `not_judged:${quote.taxReason}`,
    car_matched: quote.listingId !== null,
    note: [
      status === "recorded"
        ? "Code stored this quote and checked it."
        : "This quote was already recorded, as these same lines; nothing was stored again.",
      quote.itemised
        ? "It is itemised."
        : "It is not itemised, so it does not count as a written out-the-door quote.",
      sums,
      "Nothing was sent to the buyer or the dealer. Do not tell anyone the quote is good or bad.",
    ].join(" "),
  };
}

/** The inbound email this run's event stored: its thread is the run's own. Read in the buyer's scope. */
async function runThread(tx: Tx, eventId: string): Promise<string | undefined> {
  const [email] = await tx
    .select({ threadId: dealerEmails.threadId })
    .from(dealerEmails)
    .where(and(eq(dealerEmails.eventId, eventId), eq(dealerEmails.direction, "in")))
    .limit(1);
  return email?.threadId;
}

/**
 * The buyer's stored car the quote is for, by code: the VIN printed on the quote when the
 * model copied one and it is one of the buyer's stored cars; else the one stored car whose VIN
 * the email's own words hold, when exactly one does; else none.
 */
async function matchedCar(
  tx: Tx,
  printedVin: string | undefined,
  emailWords: string,
  now: Date,
): Promise<string | null> {
  const cars = await tx
    .select({ id: listings.id, vin: listings.vin })
    .from(listings)
    .where(gt(listings.expiresAt, now))
    .orderBy(desc(listings.lastSeenAt));
  const vin = printedVin?.trim().toUpperCase();
  if (vin !== undefined && VIN.test(vin)) {
    return cars.find((car) => car.vin.toUpperCase() === vin)?.id ?? null;
  }
  const words = emailWords.toUpperCase();
  const named = new Set(
    cars
      .filter((car) => VIN.test(car.vin) && words.includes(car.vin.toUpperCase()))
      .map((car) => car.vin),
  );
  if (named.size !== 1) {
    return null;
  }
  const [only] = [...named];
  return cars.find((car) => car.vin === only)?.id ?? null;
}

async function recordQuote(ctx: ToolContext, args: Args): Promise<ToolOutput> {
  const quotes = ctx.quotes;
  if (!quotes || ctx.trust !== "dealer") {
    return NOT_HERE;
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
  type Found =
    | { stop: ToolOutput }
    | {
        ids: {
          threadId: string;
          emailId: string;
          attachmentRef: string | null;
          listingId: string | null;
        };
      };
  const found = await ctx.scope.run(async (tx): Promise<Found> => {
    const threadId = await runThread(tx, ctx.eventId);
    if (!threadId) {
      return { stop: NO_THREAD };
    }
    const [email] = await tx
      .select()
      .from(dealerEmails)
      .where(
        and(
          eq(dealerEmails.id, args.email_id),
          eq(dealerEmails.threadId, threadId),
          eq(dealerEmails.direction, "in"),
        ),
      )
      .limit(1);
    if (!email) {
      return { stop: NOT_THIS_THREAD };
    }
    let attachmentRef: string | null = null;
    if (args.attachment !== undefined) {
      // The reference stored is the one on the stored email, never anything the model gave.
      const listed = email.attachments[args.attachment - 1];
      if (!listed) {
        return { stop: NO_SUCH_ATTACHMENT };
      }
      attachmentRef = listed.ref;
    }
    const listingId = await matchedCar(
      tx,
      args.vin,
      `${email.subject}\n${email.text}`,
      ctx.clock.now(),
    );
    return { ids: { threadId, emailId: email.id, attachmentRef, listingId } };
  });
  if ("stop" in found) {
    return found.stop;
  }
  const answer: RecordAnswer = await quotes.record({
    customerId: ctx.scope.customerId,
    ...found.ids,
    statedTotalCents,
    lines,
  });
  if (answer.status === "different_reading") {
    return DIFFERENT_READING;
  }
  return checked(answer.quote, answer.status);
}

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function dealerTools(_kit: ToolKit): ToolDef<any>[] {
  const recordQuoteTool: ToolDef<Args> = {
    name: "record_quote",
    description:
      "Record a dealer's written quote from one of this thread's emails, line by line, as the dealer wrote it: each line's kind, the dealer's own words for it, and its amount copied exactly as printed. Code reads every amount, checks whether the quote is itemised and whether its lines add up to the total, holds it against the tax and fees it expects, and stores it. Use it once for each quote the dealer sent. It sends nothing to anyone.",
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
        .describe("The car's VIN exactly as printed on the quote. Null when the quote shows none."),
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
        .min(1)
        .max(QUOTE_LINES_MAX)
        .describe("Every line of the quote, in the dealer's order."),
    }),
    trust: ["dealer"],
    label: "shopping",
    run: recordQuote,
  };
  return [recordQuoteTool];
}
