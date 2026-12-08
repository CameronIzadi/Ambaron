// What a buyer's run is told about their Buying Pass, in the note code writes last (docs/pass.md,
// "What the model is told"; AGENTS.md, "What the model is given, in order"). Read from stored rows
// in the run's own scope: the run role may read what a pass is, the request to end it and the
// buyer's dealer threads, and nothing of the provider's or of a refund's record. Everything that
// varies is here and nothing of it is in the rules. The phrases are fixed and chosen by code.
//
// The dealers' threads (passThreadsForNote in src/dealers/news.ts) are given as code holds them:
// each dealer's and car's name cleaned as a card's are, the thread's id, where the thread stands and
// what news is not yet texted, in fixed phrases, and whether a quote is itemised, adds up and was
// checked. No figure of a quote is in the note (show_quotes texts them), and no word of a dealer's
// email and no word of a model's is in any of it. The plan of first emails (src/billing/pass-plan.ts)
// is given in code's words too: where it stands, and the dealers it names that have no thread yet.

import { and, asc, countDistinct, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { DealerAskKind } from "../actions/payloads.js";
import type { Config } from "../config.js";
import { cleanLabel } from "../core/clean.js";
import type { Tx } from "../db/client.js";
import {
  type DealerNewsKind,
  type DealerNewsTopic,
  type DealerReply,
  dealers,
  dealerThreads,
  type PassEndReason,
  type PassPlanReason,
  passes,
  passPlanDealers,
  passPlans,
} from "../db/schema/pass.js";
import { actions, approvals, listings } from "../db/schema.js";
import { lockOf } from "../dealers/acceptances.js";
import { movesOfThread } from "../dealers/moves.js";
import type { DealerAskMove } from "../dealers/negotiation-wording.js";
import { type PassThreadForNote, passThreadsForNote, threadNames } from "../dealers/news.js";
import { waitingAskOf } from "../dealers/reply-asks.js";
import { carName } from "../listings/wording.js";
import { noDealerTextKey } from "./pass-plan.js";
import type { PassNoteSettings } from "./pass-service.js";
import { END_QUESTION_HOURS, type RefundLabel, refundLabelOf } from "./pass-store.js";
import { passEndDate } from "./pass-wording.js";

/** What comes next for a live pass while no dealer has been written to. */
export const PASS_NEXT_STEP =
  "No dealer is emailed until the buyer taps the link in the text that shows them the plan of first emails; plan says where that stands.";

/** Where the plan of first emails stands, in the note's fixed words (`plan.state`). */
export const PLAN_STATE = {
  linkLive: (until: string) =>
    `waiting for the buyer's approval; a link was texted and works until ${until}`,
  noLink: "waiting for the buyer's approval; no link is live, call send_dealer_plan",
  approved: (on: string) => `approved on ${on}`,
  noDealer: "no dealer can be emailed for this search right now",
  notMade: "not made yet",
} as const;

/** Where one dealer of the plan with no thread yet stands, in the note's fixed words. */
export const PLAN_STANDS = {
  onApproval: "will be emailed once the buyer approves",
  inHours: "will be emailed in dealers' business hours",
  notAsked: (why: string) => `not emailed: ${why}`,
} as const;

/** Why a dealer of the plan was not emailed, by its stored reason, in the note's words. */
export const PLAN_NOT_ASKED: Record<PassPlanReason, string> = {
  no_pass: "the pass no longer allowed dealer emails",
  not_buyers_car: "the car is not one of the buyer's",
  dealer_not_in_florida: "the dealer is not in Florida",
  buyer_not_in_florida: "the buyer's ZIP code is not in Florida",
  not_on_list: "the dealer is not on Ambaron's list",
  suppressed: "the dealer asked not to be emailed",
  not_reachable: "there is no address to email it at now",
  dealers_max: "the pass has emailed as many dealers as it may",
  wave_full: "its group was full",
  car_gone: "the car is no longer for sale",
  car_not_stored: "the car's listing is no longer kept",
  pass_ended: "the pass ended",
  plan_replaced: "a newer plan took this one's place",
};

/**
 * The second group's condition, with the settings' numbers: "will be emailed only if fewer than 2
 * of the first group send a full written price within 3 business days".
 */
export function secondGroupStands(minQuotes: number, days: number): string {
  const within = `within ${days} business ${days === 1 ? "day" : "days"}`;
  return minQuotes === 1
    ? `will be emailed only if none of the first group sends a full written price ${within}`
    : `will be emailed only if fewer than ${minQuotes} of the first group send a full written price ${within}`;
}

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
  asked_for_phone_or_call: "asked to talk by phone",
  asked_to_text: "asked to text",
  visit_required: "says it gives a price only in person",
  car_gone: "says the car has sold",
  wrong_car: "answered about a different car",
  opt_out: "asked not to be emailed; nothing more is sent to it",
  quote_in_attachment: "sent its price only in a file, which code cannot open yet",
  needs_free_text: "asked or said something no fixed reply answers; nothing was sent back",
  asked_about_ambaron: "asked who Ambaron is; no price yet",
};

/**
 * Whether Ambaron can reach a dealer by text (text_dealer) and by a call (call_dealer) on this
 * server: what an open thread whose dealer asked to text or to talk adds to where it stands, so the
 * note is true whichever is on (docs/reaching.md, "What the model is told").
 */
export interface ReachByPhone {
  texts: boolean;
  calls: boolean;
}

/** The settings the note reads ReachByPhone from: the ones src/app.ts wires the two tools on. */
export type ReachSettings = Partial<
  Pick<Config, "DEALER_TEXT" | "VOICE" | "LINE_LOOKUP" | "VOICE_CALLBACK_NUMBER">
>;

/**
 * ReachByPhone from the settings, as src/app.ts wires the tools: texts with DEALER_TEXT on; calls
 * with VOICE and LINE_LOOKUP on and a VOICE_CALLBACK_NUMBER. A setting not given is off.
 */
export function reachByPhoneOf(settings: ReachSettings): ReachByPhone {
  return {
    texts: (settings.DEALER_TEXT ?? "off") !== "off",
    calls:
      (settings.VOICE ?? "off") !== "off" &&
      (settings.LINE_LOOKUP ?? "off") !== "off" &&
      settings.VOICE_CALLBACK_NUMBER !== undefined,
  };
}

/** Added to where an open thread stands when its dealer asked to talk or to text: what can be done. */
export const PHONE_STANDS = {
  calls: "; Ambaron can call it with call_dealer if the buyer asks, or the buyer can call it",
  noCalls: "; Ambaron works by email and does not call dealers, and the buyer can call it",
  texts: "; Ambaron can text it with text_dealer if the buyer asks",
  noTexts: "; Ambaron works by email and does not text dealers, and the buyer can call it",
} as const;

/** What an open thread of the live pass adds to where it stands, by its reply class. */
function phoneStands(reply: DealerReply | null, reach: ReachByPhone): string {
  if (reply === "asked_for_phone_or_call") {
    return reach.calls ? PHONE_STANDS.calls : PHONE_STANDS.noCalls;
  }
  if (reply === "asked_to_text") {
    return reach.texts ? PHONE_STANDS.texts : PHONE_STANDS.noTexts;
  }
  return "";
}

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
  program: "whether the buyer qualifies for a program, such as a military or recent-graduate offer",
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
    case "reply_question":
      return "a reply to the dealer, drafted in a model's words, which code will show the buyer word for word before it may go";
    case "dealer_texted":
      return "the dealer texted Ambaron's number; its words are kept in the thread and not passed on";
    case "dealer_called":
      return "a call to the dealer has ended, and what it came to has not been texted yet";
  }
}

/** Added to a piece of news whose text's outcome could not be confirmed. */
export const MAY_NOT_HAVE_ARRIVED = " (a text about this may not have arrived)";

/** What the note calls a dealer no stored row names. */
const NO_DEALER_NAME = "the dealer";

/** One of the buyer's dealer threads as the note gives it: every word chosen by code. */
export interface DealerForModel {
  dealer: string;
  /** The thread's id, which show_quotes takes. */
  thread: string;
  car?: string;
  stands: string;
  /** No figure: the quote itself reaches the buyer only through show_quotes. */
  quote?: {
    itemised: boolean;
    adds_up: boolean;
    checked: (typeof QUOTE_CHECKED)[keyof typeof QUOTE_CHECKED];
  };
  not_yet_texted?: string[];
  /**
   * The requests to this dealer the stored quotes support now (supportedAsks), which ask_dealer
   * takes: only for an open thread of the live pass. No figure.
   */
  can_ask?: DealerAskMove[];
}

/** One dealer of the plan with no thread yet, as the note gives it. */
export interface PlanDealerForModel {
  dealer: string;
  car?: string;
  stands: string;
}

/** The plan of first emails as the note gives it: where it stands, and its dealers with no thread. */
export interface PlanForModel {
  state: string;
  first?: PlanDealerForModel[];
  then?: PlanDealerForModel[];
}

/** The buyer's Buying Pass as the note gives it. */
export interface PassForModel {
  on_sale: boolean;
  status: "live" | "ended" | "none";
  live_until?: string;
  dealers_written_to?: number;
  next_step?: string;
  /** The plan of first emails, for a live pass. */
  plan?: PlanForModel;
  waiting_for_buyer?: string;
  /**
   * The email to a dealer whose question waits for the buyer's whole-message YES or NO: the dealer
   * and what kind of email it is, never its words.
   */
  waiting_for_yes?: { dealer: string; email: string };
  /**
   * The dealer whose quote the buyer accepted, while that acceptance locks the live pass, its
   * thread, and whether the pass may still be reopened, in fixed words. No figure, name or phone.
   */
  accepted?: { dealer: string; thread: string; new_dealers: string } | undefined;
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
export function dealerForModel(
  thread: PassThreadForNote,
  ended: boolean,
  reach: ReachByPhone = { texts: false, calls: false },
): DealerForModel {
  const named = cleanLabel(thread.dealer, 80);
  // threadNames' own word when no row names the dealer, which starts a sentence of news there.
  const dealer = named === "" || named === "The dealer" ? NO_DEALER_NAME : named;
  const car = thread.car === null ? "" : cleanLabel(thread.car, 120);
  const open = thread.status !== "closed" && !ended;
  const stands = [
    THREAD_STANDS[thread.reply ?? "none"],
    open ? phoneStands(thread.reply, reach) : "",
    thread.status === "closed" ? THREAD_CLOSED : "",
    ended ? THREAD_OF_ENDED_PASS : "",
  ].join("");
  const news = thread.unsentNews.map(
    (row) =>
      `${notYetTextedPhrase(row.kind, row.topic)}${row.state === "unknown" ? MAY_NOT_HAVE_ARRIVED : ""}`,
  );
  return {
    dealer,
    thread: thread.threadId,
    ...(car === "" ? {} : { car }),
    stands,
    ...(thread.quote
      ? {
          quote: {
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
  reach: ReachByPhone,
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
  const shown = threads
    .filter((thread) => !left.has(thread.threadId))
    .filter((thread) => passLive || thread.unsentNews.length > 0);
  const out: DealerForModel[] = [];
  for (const thread of shown) {
    const ended = !(passLive && thread.livePass);
    const dealer = dealerForModel(thread, ended, reach);
    const asks =
      ended || thread.status === "closed" ? [] : await canAskOf(tx, customerId, thread.threadId);
    out.push(asks.length > 0 ? { ...dealer, can_ask: asks } : dealer);
  }
  return out;
}

/**
 * The asks the stored quotes support for an open thread of the live pass: an accepted quote does
 * not close them (docs/pass.md, "The accepted-quote lock").
 */
async function canAskOf(tx: Tx, customerId: string, threadId: string): Promise<DealerAskMove[]> {
  const moves = await movesOfThread(tx, customerId, threadId);
  if (!moves?.thread.passId || moves.thread.status !== "open") {
    return [];
  }
  return moves.support.asks;
}

/** What the note says of a pass an accepted quote locks, in fixed words. */
export const ACCEPTED_NOTE = {
  reopenable:
    "no new dealer is contacted; if the buyer says in their own words that this deal fell through, deal_fell_through can reopen the pass once",
  final:
    "no new dealer is contacted, and the pass was already reopened once, so it cannot be reopened again",
} as const;

/** The quote the buyer accepted that locks the live pass, as the note gives it: no figure, no name. */
async function acceptedForModel(
  tx: Tx,
  customerId: string,
  passId: string,
): Promise<PassForModel["accepted"]> {
  // A row, or an acceptance email the buyer said YES to that is on its way (lockOf).
  const live = await lockOf(tx, customerId, passId);
  if (!live) {
    return undefined;
  }
  const named = cleanLabel((await threadNames(tx, customerId, live.threadId)).dealer, 80);
  return {
    dealer: named === "" || named === "The dealer" ? NO_DEALER_NAME : named,
    thread: live.threadId,
    new_dealers: live.ordinal === 1 ? ACCEPTED_NOTE.reopenable : ACCEPTED_NOTE.final,
  };
}

/** What the note calls each kind of email that waits for the buyer's YES. */
export const WAITING_EMAIL: Record<DealerAskKind, string> = {
  counter: "a request the buyer chose, such as to beat another quote",
  answer: "the buyer's answer to the dealer's question",
  accept: "the buyer's acceptance of the dealer's quote",
  draft: "a reply to the dealer's email",
};

/** The email whose question waits for the buyer's YES, as the note gives it, or none. */
async function waitingForYes(
  tx: Tx,
  customerId: string,
): Promise<{ dealer: string; email: string } | undefined> {
  const waiting = await waitingAskOf(tx, customerId);
  if (!waiting) {
    return undefined;
  }
  const named = cleanLabel((await threadNames(tx, customerId, waiting.threadId)).dealer, 80);
  return {
    dealer: named === "" || named === "The dealer" ? NO_DEALER_NAME : named,
    email: WAITING_EMAIL[waiting.kind],
  };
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
    /** The pass's settings, and the ones the tools that reach a dealer by phone are wired on. */
    settings: PassNoteSettings & ReachSettings;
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
  const dealers = await dealersForModel(tx, input.customerId, live, reachByPhoneOf(input.settings));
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
    const yesWaits = await waitingForYes(tx, input.customerId);
    const accepted = await acceptedForModel(tx, input.customerId, row.id);
    return {
      // First, so the run reads it before anything else of the pass: the buyer's next text may be
      // the YES or NO it waits for.
      ...(yesWaits ? { waiting_for_yes: yesWaits } : {}),
      ...(accepted ? { accepted } : {}),
      on_sale: input.onSale,
      status: "live",
      live_until: passEndDate(row.endsAt, input.timezone, input.settings),
      dealers_written_to: dealers,
      // Only while no dealer has been written to: after that, the first approval is behind them.
      ...(dealers === 0 ? { next_step: PASS_NEXT_STEP } : {}),
      plan: await planForModel(tx, {
        customerId: input.customerId,
        passId: row.id,
        settings: input.settings,
        timezone: input.timezone,
        now: input.now,
      }),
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

/** A moment on the buyer's clock, in plain ASCII: "December 2 at 3:15 PM". */
function momentOnClock(at: Date, timezone: string): string {
  const write = (zone: string) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(at);
  let text: string;
  try {
    text = write(timezone || "America/New_York");
  } catch {
    text = write("America/New_York");
  }
  // ICU writes a narrow no-break space before AM and PM: the note keeps to ASCII.
  return text.replace(/[\u00a0\u202f]/g, " ");
}

/** A day on the buyer's clock, as the texts write a pass's last day: "December 2". */
function dayOnClock(at: Date, timezone: string): string {
  const write = (zone: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone: zone, month: "long", day: "numeric" }).format(at);
  try {
    return write(timezone || "America/New_York");
  } catch {
    return write("America/New_York");
  }
}

/**
 * The plan of first emails of the buyer's live pass, read in the run's scope (the run role may read
 * its own plans and their dealers, the approvals of its own actions and its own texts): where it
 * stands in fixed words (PLAN_STATE), and its dealers that have no thread yet, the first group and
 * then the second, each with where it stands (PLAN_STANDS). A dealer with a thread is in "dealers".
 */
export async function planForModel(
  tx: Tx,
  input: {
    customerId: string;
    passId: string;
    settings: PassNoteSettings;
    timezone: string;
    now: Date;
  },
): Promise<PlanForModel> {
  const [plan] = await tx
    .select({
      id: passPlans.id,
      state: passPlans.state,
      actionId: passPlans.actionId,
      releasedAt: passPlans.releasedAt,
    })
    .from(passPlans)
    .where(
      and(
        eq(passPlans.customerId, input.customerId),
        eq(passPlans.passId, input.passId),
        inArray(passPlans.state, ["waiting", "released"]),
      ),
    )
    .limit(1);
  if (!plan) {
    const [none] = await tx
      .select({ id: actions.id })
      .from(actions)
      .where(eq(actions.idempotencyKey, noDealerTextKey(input.passId)))
      .limit(1);
    return { state: none ? PLAN_STATE.noDealer : PLAN_STATE.notMade };
  }
  let state: string;
  if (plan.state === "released") {
    state = PLAN_STATE.approved(dayOnClock(plan.releasedAt ?? input.now, input.timezone));
  } else {
    const [link] = await tx
      .select({ expiresAt: approvals.expiresAt })
      .from(approvals)
      .where(
        and(
          eq(approvals.actionId, plan.actionId),
          isNull(approvals.usedAt),
          gt(approvals.expiresAt, input.now),
        ),
      )
      .orderBy(desc(approvals.expiresAt))
      .limit(1);
    // A link counts only once its text has gone, or may have: one still waiting to be sent, or one
    // whose text failed, is no link the buyer holds.
    const [carried] = link
      ? await tx
          .select({ status: actions.status })
          .from(actions)
          .where(
            and(
              eq(actions.kind, "message.send"),
              sql`${actions.payload} -> 'approval' ->> 'actionId' = ${plan.actionId}`,
              inArray(actions.status, ["sent", "unknown"]),
            ),
          )
          .limit(1)
      : [];
    state =
      link && carried
        ? PLAN_STATE.linkLive(momentOnClock(link.expiresAt, input.timezone))
        : PLAN_STATE.noLink;
  }
  const rows = await tx
    .select({
      wave: passPlanDealers.wave,
      state: passPlanDealers.state,
      reason: passPlanDealers.reason,
      name: dealers.name,
      year: listings.year,
      make: listings.make,
      model: listings.model,
      trim: listings.trim,
    })
    .from(passPlanDealers)
    .innerJoin(dealers, eq(dealers.id, passPlanDealers.dealerId))
    .leftJoin(
      listings,
      and(
        eq(listings.id, passPlanDealers.listingId),
        eq(listings.customerId, passPlanDealers.customerId),
      ),
    )
    .where(
      and(
        eq(passPlanDealers.customerId, input.customerId),
        eq(passPlanDealers.planId, plan.id),
        isNull(passPlanDealers.threadId),
      ),
    )
    .orderBy(asc(passPlanDealers.position));
  const second = secondGroupStands(
    input.settings.PASS_SECOND_WAVE_MIN_QUOTES ?? 2,
    input.settings.PASS_SECOND_WAVE_AFTER_BUSINESS_DAYS ?? 3,
  );
  const entry = (row: (typeof rows)[number]): PlanDealerForModel => {
    const named = cleanLabel(row.name, 80);
    const car =
      row.year !== null && row.make !== null && row.model !== null
        ? cleanLabel(
            carName({ year: row.year, make: row.make, model: row.model, trim: row.trim }),
            120,
          )
        : "";
    const stands =
      row.state === "not_asked"
        ? PLAN_STANDS.notAsked(PLAN_NOT_ASKED[row.reason ?? "pass_ended"])
        : plan.state === "waiting"
          ? row.wave === 2
            ? `${PLAN_STANDS.onApproval}, and then ${second.replace(/^will be emailed /, "")}`
            : PLAN_STANDS.onApproval
          : row.wave === 2
            ? second
            : PLAN_STANDS.inHours;
    return {
      dealer: named === "" ? "the dealer" : named,
      ...(car === "" ? {} : { car }),
      stands,
    };
  };
  const first = rows.filter((row) => row.wave !== 2).map(entry);
  const then = rows.filter((row) => row.wave === 2).map(entry);
  return {
    state,
    ...(first.length > 0 ? { first } : {}),
    ...(then.length > 0 ? { then } : {}),
  };
}
