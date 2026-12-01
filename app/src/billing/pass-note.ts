// What a buyer's run is told about their Buying Pass, in the note code writes last (docs/pass.md,
// "What the model is told"; AGENTS.md, "What the model is given, in order"). Read from stored rows
// in the run's own scope: the run role may read what a pass is, the request to end it and the
// buyer's dealer threads, and nothing of the provider's or of a refund's record. Everything that
// varies is here and nothing of it is in the rules. The phrases are fixed and chosen by code.
//
// The dealers' threads (passThreadsForNote in src/dealers/news.ts) are given as code holds them:
// each dealer's and car's name cleaned as a card's are, where the thread stands and what news is
// not yet texted, in fixed phrases, and a quote's total in code's own money words. No word of a
// dealer's email and no word of a model's is in any of it.

import { and, countDistinct, desc, eq, inArray, sql } from "drizzle-orm";
import { cleanLabel } from "../core/clean.js";
import type { Tx } from "../db/client.js";
import {
  type DealerNewsKind,
  type DealerNewsTopic,
  type DealerReply,
  dealerThreads,
  type PassEndReason,
  passes,
} from "../db/schema/pass.js";
import { actions } from "../db/schema.js";
import { type PassThreadForNote, passThreadsForNote } from "../dealers/news.js";
import { quoteDollars } from "../dealers/quote-wording.js";
import { END_QUESTION_HOURS, type RefundLabel, refundLabelOf } from "./pass-store.js";
import { type PassSettings, passEndDate } from "./pass-wording.js";

/** What comes next for a live pass, as code knows it today. */
export const PASS_NEXT_STEP =
  "No dealer is emailed until the buyer approves the first email, which code texts them first.";

/** Why a pass ended, in the note's words. A checkout that expired unpaid was never a pass. */
const ENDED_BECAUSE: Record<Exclude<PassEndReason, "checkout_expired">, string> = {
  expired: "it reached the end of its time",
  purchased: "the buyer confirmed they bought a car",
  cancelled: "the buyer cancelled it after dealers had been contacted, so it was not refunded",
  refunded: "it was cancelled with a full refund of what was paid; refund says where that stands",
  disputed: "the payment was disputed with the buyer's bank",
};

/** The question end_buying_pass sent that is waiting for the buyer's whole-message YES or NO. */
const WAITING: Record<"cancel" | "bought_a_car", string> = {
  cancel:
    "a question whether to end the pass, which code texted; it ends only on the buyer's whole-message YES",
  bought_a_car:
    "a question whether the buyer bought a car, which code texted; the pass ends only on their whole-message YES",
};

/**
 * Where a dealer's thread stands, by its reply class (docs/dealers.md, "A dealer's run", rule 6),
 * in the note's fixed words. Null: nothing has come back yet.
 */
export const THREAD_STANDS: Record<DealerReply | "none", string> = {
  none: "no answer has come in yet",
  no_reply: "did not answer",
  full_quote: "sent a full written out-the-door quote",
  partial_price: "answered with a price that is not a full itemised out-the-door quote",
  asked_for_phone_or_call: "asked to talk by phone; Ambaron works by email",
  asked_to_text: "asked to text; Ambaron works by email",
  visit_required: "says it gives a price only in person",
  car_gone: "says the car has sold",
  wrong_car: "answered about a different car",
  opt_out: "asked not to be emailed; nothing more is sent to it",
  quote_in_attachment: "sent its price only in a file, which code cannot open yet",
  needs_free_text: "asked or said something no fixed reply answers; nothing was sent back",
  asked_about_ambaron: "asked who Ambaron is and was told; no price yet",
};

/** Added to where a thread stands: it is closed, or of a pass that has ended. */
export const THREAD_CLOSED = ", and the thread is closed";
export const THREAD_OF_ENDED_PASS = ", from the pass that ended";

/** What a quote's check is, in the note's words. */
export const QUOTE_CHECKED = {
  amounts_in_text: "the amounts were found in the email's own words",
  not_checked: "not checked against the email",
} as const;

/** A question only the buyer can answer, by its topic. */
const NEEDS_BUYER_ABOUT: Record<DealerNewsTopic, string> = {
  payment: "how the buyer plans to pay",
  trade_in: "a trade-in",
  contact: "the buyer's name or contact details",
  visit: "a visit, a test drive or an appointment",
  deposit: "a deposit or a hold",
  car_choice: "the colour or options, or another car",
  other: "something code has no name for",
};

/** News of a dealer's thread not yet texted to the buyer, by its kind, in the note's words. */
export function notYetTextedPhrase(kind: DealerNewsKind, topic: DealerNewsTopic | null): string {
  switch (kind) {
    case "asked_to_talk":
      return "the dealer asked to talk or to text";
    case "car_gone":
      return "the dealer says the car has sold";
    case "wrong_car":
      return "the dealer answered about a different car";
    case "visit_required":
      return "the dealer says it gives a price only in person";
    case "quote_arrived":
      return "a written quote arrived; it is in quote";
    case "quote_in_attachment":
      return "the dealer sent its price in a file code cannot open yet";
    case "needs_buyer":
      return `the dealer asked something only the buyer can answer, about ${NEEDS_BUYER_ABOUT[topic ?? "other"]}`;
    case "second_wave":
      return "the second group of dealers is now being emailed";
  }
}

/** Added to a piece of news whose text's outcome could not be confirmed. */
export const MAY_NOT_HAVE_ARRIVED = " (a text about this may not have arrived)";

/** What the note calls a dealer no stored row names. */
const NO_DEALER_NAME = "the dealer";

/** One of the buyer's dealer threads as the note gives it: every word chosen by code. */
export interface DealerForModel {
  dealer: string;
  car?: string;
  stands: string;
  quote?: {
    total?: string;
    itemised: boolean;
    adds_up: boolean;
    checked: (typeof QUOTE_CHECKED)[keyof typeof QUOTE_CHECKED];
  };
  not_yet_texted?: string[];
}

/** The buyer's Buying Pass as the note gives it. */
export interface PassForModel {
  on_sale: boolean;
  status: "live" | "ended" | "none";
  live_until?: string;
  dealers_written_to?: number;
  next_step?: string;
  waiting_for_buyer?: string;
  ended_because?: string;
  /** Where the pass's refund stands, in fixed labels (refundLabelOf): for an ended pass. */
  refund?: RefundLabel;
  /** The buyer's dealer threads, when code has any to tell of (dealersForModel). */
  dealers?: DealerForModel[];
}

/**
 * One thread as the note gives it. `ended` says the pass the thread is of has ended: every thread
 * of a note whose pass is not live, and a thread of an earlier pass beside a live one.
 */
export function dealerForModel(thread: PassThreadForNote, ended: boolean): DealerForModel {
  const named = cleanLabel(thread.dealer, 80);
  // threadNames' own word when no row names the dealer, which starts a sentence of news there.
  const dealer = named === "" || named === "The dealer" ? NO_DEALER_NAME : named;
  const car = thread.car === null ? "" : cleanLabel(thread.car, 120);
  const stands = [
    THREAD_STANDS[thread.reply ?? "none"],
    thread.status === "closed" ? THREAD_CLOSED : "",
    ended ? THREAD_OF_ENDED_PASS : "",
  ].join("");
  const news = thread.unsentNews.map(
    (row) =>
      `${notYetTextedPhrase(row.kind, row.topic)}${row.state === "unknown" ? MAY_NOT_HAVE_ARRIVED : ""}`,
  );
  return {
    dealer,
    ...(car === "" ? {} : { car }),
    stands,
    ...(thread.quote
      ? {
          quote: {
            ...(thread.quote.totalCents === null
              ? {}
              : { total: quoteDollars(thread.quote.totalCents) }),
            itemised: thread.quote.itemised,
            adds_up: thread.quote.addsUp,
            checked: QUOTE_CHECKED[thread.quote.sourceCheck],
          },
        }
      : {}),
    ...(news.length > 0 ? { not_yet_texted: news } : {}),
  };
}

/**
 * The buyer's dealer threads for the note, in the run's scope: every thread of the live pass, and
 * every thread with news not yet texted. A shipper's thread is not a dealer's and is left out.
 * `passLive` is the note's own reading of the pass on the database's clock: when it is not live,
 * every thread is of a pass that has ended, and only those with news not yet texted are given.
 */
async function dealersForModel(
  tx: Tx,
  customerId: string,
  passLive: boolean,
): Promise<DealerForModel[]> {
  const threads = await passThreadsForNote(tx, customerId);
  if (threads.length === 0) {
    return [];
  }
  const shippers = await tx
    .select({ id: dealerThreads.id })
    .from(dealerThreads)
    .where(
      and(
        eq(dealerThreads.customerId, customerId),
        eq(dealerThreads.counterparty, "shipper"),
        inArray(
          dealerThreads.id,
          threads.map((thread) => thread.threadId),
        ),
      ),
    );
  const left = new Set(shippers.map((row) => row.id));
  return threads
    .filter((thread) => !left.has(thread.threadId))
    .filter((thread) => passLive || thread.unsentNews.length > 0)
    .map((thread) => dealerForModel(thread, !(passLive && thread.livePass)));
}

/**
 * The buyer's pass for the note, true now (Sol's finding 18): on sale or not; a pass that is live
 * by the database's clock read at this statement, with its last day on the buyer's clock, how many
 * distinct dealers of this pass an email may have gone to (sending, sent or unknown: the fact
 * outreachBegun reads), what happens next while that is none, and a question only while it can still be answered (under END_QUESTION_HOURS old,
 * on the app's clock as the gate reads it);
 * or the latest pass that ended, a live row past its end among them, why, and where its refund
 * stands, as fixed labels and never "refunded in full" at the moment it was decided. With either,
 * and with none, the buyer's dealer threads code has to tell of (dealersForModel), when there are.
 */
export async function passForModel(
  tx: Tx,
  input: {
    customerId: string;
    onSale: boolean;
    settings: PassSettings;
    timezone: string;
    /** The app's clock, which the question's time was written on and answerEndQuestion reads. */
    now: Date;
  },
): Promise<PassForModel> {
  const [row] = await tx
    .select({
      id: passes.id,
      status: passes.status,
      endReason: passes.endReason,
      endsAt: passes.endsAt,
      endAskedReason: passes.endAskedReason,
      refundCase: passes.refundCase,
      refundState: passes.refundState,
      refundReason: passes.refundReason,
      over: sql<boolean>`${passes.endsAt} <= clock_timestamp()`,
      endAskedAt: passes.endAskedAt,
    })
    .from(passes)
    .where(
      and(
        eq(passes.customerId, input.customerId),
        inArray(passes.status, ["live", "ended"]),
        sql`${passes.endReason} is distinct from 'checkout_expired'`,
      ),
    )
    // A live pass first, then the latest that ended.
    .orderBy(sql`${passes.status} = 'live' desc`, desc(passes.endedAt))
    .limit(1);
  const live = row?.status === "live" && row.endsAt !== null && !row.over;
  const dealers = await dealersForModel(tx, input.customerId, live);
  // Given whenever code has a thread to tell of, and left out when it has none.
  const withDealers = dealers.length > 0 ? { dealers } : {};
  if (!row) {
    return { on_sale: input.onSale, status: "none", ...withDealers };
  }
  if (row.status === "live" && row.endsAt && !row.over) {
    const [written] = await tx
      .select({ count: countDistinct(dealerThreads.dealerId) })
      .from(dealerThreads)
      .where(
        and(
          eq(dealerThreads.customerId, input.customerId),
          eq(dealerThreads.passId, row.id),
          eq(dealerThreads.counterparty, "dealer"),
          sql`exists (
            select 1 from ${actions}
            where ${actions.customerId} = ${input.customerId} and ${actions.kind} = 'email.send'
              and ${actions.status} in ('sending', 'sent', 'unknown')
              and (${actions.payload} ->> 'threadId') = ${dealerThreads.id}::text
          )`,
        ),
      );
    const dealers = written?.count ?? 0;
    return {
      on_sale: input.onSale,
      status: "live",
      live_until: passEndDate(row.endsAt, input.timezone, input.settings),
      dealers_written_to: dealers,
      // Only while no dealer has been written to: after that, the first approval is behind them.
      ...(dealers === 0 ? { next_step: PASS_NEXT_STEP } : {}),
      ...(row.endAskedReason &&
      row.endAskedAt &&
      input.now.getTime() - row.endAskedAt.getTime() < END_QUESTION_HOURS * 3_600_000
        ? { waiting_for_buyer: WAITING[row.endAskedReason] }
        : {}),
      ...withDealers,
    };
  }
  const reason: Exclude<PassEndReason, "checkout_expired"> =
    row.status === "live" || !row.endReason || row.endReason === "checkout_expired"
      ? "expired"
      : row.endReason;
  return {
    on_sale: input.onSale,
    status: "ended",
    ended_because: ENDED_BECAUSE[reason],
    refund: refundLabelOf(row),
    ...withDealers,
  };
}
