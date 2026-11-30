// What a dealer's run is given (docs/dealers.md, "A dealer's run", rule 3), in the order the
// Conventions require: the rules (src/agent/rules/dealer-run.ts), the thread's own emails, and one
// note of role "state" that code writes, last. Read in the buyer's scope.
//
// What it is never given: the buyer's name, phone number, email address, street address or budget,
// the buyer's own texts, any other dealer's name, or anything of another buyer's. Nothing here reads
// the buyer's card, their messages or another thread, so the model cannot leak what it never had.

import { desc, eq } from "drizzle-orm";
import { UNSEEN } from "../alerts/wording.js";
import { passZipOf } from "../billing/pass-florida.js";
import { dealerEmails, dealers, dealerThreads } from "../db/schema/pass.js";
import { listings } from "../db/schema.js";
import type { Scope } from "../db/scope.js";
import { emailsInDay } from "../dealers/outgoing.js";
import { threadQuotes } from "../dealers/quote-store.js";
import { quoteDollars } from "../dealers/quote-wording.js";
import { redactInbound } from "../secrets/redact.js";
import type { ModelMessage } from "./model.js";

/** The most of a thread's emails a dealer's run is shown: the newest. */
export const DEALER_EMAILS_SHOWN = 30;

/**
 * What the buyer has approved to share beyond the ZIP code and that they are ready to buy: nothing
 * yet, until the piece that builds that tap (docs/dealers.md, "What a dealer may be told").
 */
export const APPROVED_TO_SHARE_NOTHING =
  "Nothing more. The buyer has approved sharing only their ZIP code and that they are ready to buy.";

/** The emails of a thread a dealer's run is about, and the settings its note needs. */
export interface DealerRunInput {
  threadId: string;
  emailId: string;
  /** DEALER_EMAILS_PER_THREAD_PER_DAY. */
  emailsPerDay: number;
}

/** A time as the run reads it: to the minute, in UTC, said so. */
function whenWritten(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Where a quote was read from, by the attachment's number in its email's list when it has one. */
function readFrom(
  attachmentRef: string | null,
  email: { attachments: { ref: string }[] } | undefined,
): string {
  if (attachmentRef === null) {
    return "the email's own words";
  }
  const at = email?.attachments.findIndex((item) => item.ref === attachmentRef) ?? -1;
  return at < 0 ? "an attachment" : `attachment ${at + 1}`;
}

/**
 * An attachment's name or type as the dealer's mail gave it (the reader already made the name fit
 * to store), shown in code's own line: unseen characters, brackets and markup become spaces, so it
 * cannot close the line or open another, and it is cut to its length.
 */
function plainName(value: string, max: number): string {
  const plain = value
    .replace(UNSEEN, " ")
    .replace(/[[\]{}<>]/g, " ")
    .replace(/ +/g, " ")
    .trim();
  return Array.from(plain).slice(0, max).join("").trim();
}

/** The size of an attachment in words a reader takes in at once. */
function sizeOf(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${Math.round(bytes / (1024 * 1024))} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * The conversation and the note of a dealer's run. The thread's emails in order, the newest
 * DEALER_EMAILS_SHOWN: the dealer's as the other side's, each with one line code writes in front of
 * it (who sent it, when, its id and its attachments by number, cleaned name, type and size), and
 * Ambaron's own as the run's, with no such line, since a model copies a prefix it sees on its own.
 */
export async function dealerRunContext(
  scope: Scope,
  input: DealerRunInput & { now: Date; stateHead: string },
): Promise<ModelMessage[]> {
  const state = await scope.run(async (tx) => {
    const [thread] = await tx
      .select({
        id: dealerThreads.id,
        listingId: dealerThreads.listingId,
        dealerName: dealers.name,
      })
      .from(dealerThreads)
      .leftJoin(dealers, eq(dealers.id, dealerThreads.dealerId))
      .where(eq(dealerThreads.id, input.threadId))
      .limit(1);
    if (!thread) {
      throw new Error("a dealer's run's thread is not the buyer's");
    }
    const [car] = thread.listingId
      ? await tx
          .select({
            year: listings.year,
            make: listings.make,
            model: listings.model,
            trim: listings.trim,
            vin: listings.vin,
            price: listings.price,
            dealerName: listings.dealerName,
          })
          .from(listings)
          .where(eq(listings.id, thread.listingId))
          .limit(1)
      : [];
    const emails = await tx
      .select()
      .from(dealerEmails)
      .where(eq(dealerEmails.threadId, input.threadId))
      .orderBy(desc(dealerEmails.seq))
      .limit(DEALER_EMAILS_SHOWN);
    const quotes = await threadQuotes(tx, input.threadId);
    const sent = await emailsInDay(tx, {
      threadId: input.threadId,
      now: input.now,
      approved: true,
    });
    return {
      thread,
      car,
      emails: emails.reverse(),
      quotes,
      zip: (await passZipOf(tx, scope.customerId)) ?? null,
      emailsLeft: Math.max(0, input.emailsPerDay - sent),
    };
  });

  const history: ModelMessage[] = state.emails.map((email) => {
    if (email.direction === "out") {
      return { role: "assistant", content: email.text };
    }
    const attachments = email.attachments.map(
      (item, at) =>
        `${at + 1}. ${plainName(item.name, 80) || "unnamed"} (${plainName(item.contentType, 60)}, ${sizeOf(item.bytes)})`,
    );
    const line = `[From the dealer, ${whenWritten(email.createdAt)}, email ${email.id}${
      attachments.length > 0 ? `; attachments: ${attachments.join("; ")}` : "; no attachments"
    }]`;
    return {
      role: "user",
      content: [
        line,
        `Subject: ${redactInbound(email.subject)}`,
        "",
        redactInbound(email.text),
      ].join("\n"),
    };
  });

  const known = {
    car: state.car
      ? {
          year: state.car.year,
          make: state.car.make,
          model: state.car.model,
          trim: state.car.trim,
          vin: state.car.vin,
          listed_price: state.car.price === null ? null : quoteDollars(state.car.price * 100),
          stock_number: "not on file",
        }
      : "The car's stored listing has run out: refer to it as the car you asked about.",
    dealer: state.thread.dealerName ?? state.car?.dealerName ?? null,
    buyer: { zip_code: state.zip, ready_to_buy: true },
    approved_to_share: APPROVED_TO_SHARE_NOTHING,
    this_email_id: input.emailId,
    quotes_so_far: state.quotes.map((quote) => ({
      email_id: quote.emailId,
      read_from: readFrom(
        quote.attachmentRef,
        state.emails.find((email) => email.id === quote.emailId),
      ),
      source_check: quote.sourceCheck,
      stated_total: quote.statedTotalCents === null ? null : quoteDollars(quote.statedTotalCents),
      itemised: quote.itemised,
      adds_up: quote.sums,
      problems: [...quote.problems],
      flags: [...quote.flags],
      tax: quote.taxReason === null ? "judged" : `not_judged:${quote.taxReason}`,
      replaces_an_earlier_reading: quote.supersedesId !== null,
    })),
    emails_this_thread_may_still_send_today: state.emailsLeft,
  };
  const note = [
    input.stateHead,
    `Now: ${input.now.toISOString().slice(0, 16)}Z`,
    `What you know, as JSON:\n${JSON.stringify(known, null, 2)}`,
  ].join("\n\n");
  return [...history, { role: "state", content: note }];
}
