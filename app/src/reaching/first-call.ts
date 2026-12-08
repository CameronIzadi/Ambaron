// A call to a dealer's sales line for a Buying Pass (docs/voice.md, "A call for the pass"), offered
// in the buyer's own run (call_dealer) and recorded waiting for their YES. The call asks two things
// only: that the car is still for sale, and that the dealer sends its itemized out-the-door price in
// writing, to the email thread Ambaron already opened with it. It never agrees a price and never
// names the buyer or gives their number (the brief's words are code's, src/voice/wording.ts).
//
// Three steps, because the line-type lookup is a network call and is never made inside a
// transaction: the thread's checks under the buyer's lock and the dealer's; the voice engine's
// record, which looks the line up and asks the do-not-call list and the caps; and, under the locks
// again, the question that shows the buyer the call and its ask. A retry with the same event finds
// the call by its key and the question by its own, so nothing is recorded twice. Nothing is dialled
// here: the reach-ask gate places the call on the buyer's YES.

import { and, eq, sql } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { passZipOf } from "../billing/pass-florida.js";
import { cleanLabel } from "../core/clean.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { dealerThreads } from "../db/schema/pass.js";
import { dealerPhones } from "../db/schema/reaching.js";
import { actions, listings, messages, searches } from "../db/schema.js";
import { type Claim, customerScope, systemRun } from "../db/scope.js";
import { passLocked } from "../dealers/acceptances.js";
import { threadNames } from "../dealers/news.js";
import type { DealerOutreach } from "../dealers/outreach.js";
import { isSuppressed } from "../dealers/reach.js";
import { waitingAskOf } from "../dealers/reply-asks.js";
import type { CallOutcome, CallRecord, CallRequest, RecordAnswer } from "../voice/engine.js";
import {
  CALL_CLOSING,
  callOpening,
  callQuestion,
  DEALER_CALL_NEWS,
  dealerCallWords,
} from "../voice/wording.js";
import type { ReachAsks } from "./asks.js";
import { phoneSuppressed } from "./numbers.js";
import { lockForText } from "./texts.js";
import { formatPhone } from "./wording.js";

/** How long after the buyer's YES a call to a dealer may still be placed. */
export const DEALER_CALL_WINDOW_HOURS = 72;

/** Why a call was not offered: fixed words the tool turns into a line for the model. */
export const FIRST_CALL_REFUSED = {
  off: "calls to dealers are off",
  thread: "that is not one of the buyer's open dealer threads of their live Buying Pass",
  outreach: "the Buying Pass does not allow dealer outreach for the buyer now",
  suppressed: "the dealer asked not to be contacted",
  locked: "the buyer accepted a quote, so no new contact is started",
  noEmail:
    "Ambaron's first email to this dealer has not gone out yet, and a call only asks the dealer to answer that email",
  noPhone: "the dealer publishes no sales number Ambaron may call",
  noCar: "the car of this thread is no longer stored, so its VIN cannot be named",
  do_not_call: "the dealer asked not to be called, or does not take calls from an AI assistant",
  mobile_number:
    "the dealer's number is a mobile or could not be checked, and Ambaron never calls a mobile",
  outside_window: "the call could not be placed in time",
  cap_reached:
    "Ambaron has called this dealer, or placed calls for the buyer, as often as it may today",
  not_configured: "calls to dealers are off",
} as const;
export type FirstCallRefusal = keyof typeof FIRST_CALL_REFUSED;

export type FirstCallResult =
  | { status: "created"; question: ActionRow; again: boolean }
  | { status: "refused"; reason: FirstCallRefusal }
  | { status: "other_waiting"; name: string };

/** What DealerCalls asks of the voice engine. */
export interface DealerCallEngine {
  readonly on: boolean;
  record(request: CallRequest): Promise<RecordAnswer>;
}

export interface DealerCallsDeps {
  db: Db;
  clock: Clock;
  outbox: Outbox;
  engine: DealerCallEngine;
  asks: ReachAsks;
  outreach: DealerOutreach;
  /** VOICE_CALLBACK_NUMBER: said on the call so the dealer can call back. */
  callbackNumber: string;
  /** DESK_LINK is on: the call points to the Desk link in Ambaron's email. */
  deskLink: boolean;
}

/** The key of a thread's call for one event, the engine's call key: 40 hexadecimal characters. */
export function dealerCallKey(threadId: string, eventId: string): string {
  return idempotencyKey("dealer_call", threadId, eventId);
}

type Prepared =
  | { kind: "result"; result: FirstCallResult }
  | { kind: "call"; request: CallRequest; dealer: string; passId: string };

export class DealerCalls {
  constructor(private readonly deps: DealerCallsDeps) {}

  async offer(input: {
    customerId: string;
    claim?: Claim | undefined;
    runId?: string | undefined;
    threadId: string;
    callKey: string;
    questionKey: string;
    conversationId: string;
  }): Promise<FirstCallResult> {
    if (!this.deps.engine.on) {
      return { status: "refused", reason: "off" };
    }
    const prepared = await systemRun(this.deps.db, (tx) => this.prepare(tx, input));
    if (prepared.kind === "result") {
      return prepared.result;
    }
    const recorded = await this.deps.engine.record(prepared.request);
    if (!recorded.recorded) {
      return { status: "refused", reason: recorded.refusal };
    }
    return systemRun(this.deps.db, async (tx): Promise<FirstCallResult> => {
      const [thread] = await tx
        .select({ dealerId: dealerThreads.dealerId })
        .from(dealerThreads)
        .where(
          and(eq(dealerThreads.id, input.threadId), eq(dealerThreads.customerId, input.customerId)),
        )
        .limit(1);
      await lockForText(tx, {
        customerId: input.customerId,
        dealerId: thread?.dealerId,
        claim: input.claim,
      });
      const earlier = await this.deps.outbox.findByKey(tx, input.questionKey);
      if (earlier) {
        return { status: "created", question: earlier, again: true };
      }
      const other = await this.deps.asks.otherWaitingName(tx, input.customerId, input.threadId);
      const replyWaiting = await waitingAskOf(tx, input.customerId);
      if (other !== undefined || replyWaiting) {
        return { status: "other_waiting", name: other ?? prepared.dealer };
      }
      const { action: question } = await this.deps.outbox.record(tx, {
        customerId: input.customerId,
        runId: input.runId,
        kind: "message.send",
        idempotencyKey: input.questionKey,
        payload: {
          conversationId: input.conversationId,
          body: callQuestion({
            business: prepared.dealer,
            phone: formatPhone(prepared.request.phone),
            purpose: prepared.request.brief.purpose,
            shares: prepared.request.brief.mayShare,
          }),
        },
        status: "approved",
        grant: allowMessageToCustomer(
          "the fixed question that shows the buyer a call to a dealer before it is placed",
        ),
      });
      await this.deps.asks.record(tx, {
        customerId: input.customerId,
        kind: "call",
        passId: prepared.passId,
        threadId: input.threadId,
        callId: recorded.callId,
        questionActionId: question.id,
      });
      return { status: "created", question, again: recorded.again };
    });
  }

  /** The thread's checks, under the buyer's lock and the dealer's, and the call's brief. */
  private async prepare(
    tx: Tx,
    input: {
      customerId: string;
      claim?: Claim | undefined;
      threadId: string;
      callKey: string;
      questionKey: string;
    },
  ): Promise<Prepared> {
    const result = (r: FirstCallResult): Prepared => ({ kind: "result", result: r });
    const [thread] = await tx
      .select()
      .from(dealerThreads)
      .where(
        and(eq(dealerThreads.id, input.threadId), eq(dealerThreads.customerId, input.customerId)),
      )
      .limit(1);
    await lockForText(tx, {
      customerId: input.customerId,
      dealerId: thread?.dealerId,
      claim: input.claim,
    });
    const asked = await this.deps.outbox.findByKey(tx, input.questionKey);
    if (asked) {
      return result({ status: "created", question: asked, again: true });
    }
    if (
      !thread?.dealerId ||
      !thread.passId ||
      thread.counterparty !== "dealer" ||
      thread.status !== "open"
    ) {
      return result({ status: "refused", reason: "thread" });
    }
    if (!(await this.deps.outreach.mayContact(tx, input.customerId))) {
      return result({ status: "refused", reason: "outreach" });
    }
    if (await isSuppressed(tx, { dealerId: thread.dealerId })) {
      return result({ status: "refused", reason: "suppressed" });
    }
    if (await passLocked(tx, input.customerId, thread.passId)) {
      return result({ status: "refused", reason: "locked" });
    }
    const [emailed] = await tx
      .select({ id: actions.id })
      .from(actions)
      .where(
        and(
          eq(actions.customerId, input.customerId),
          eq(actions.kind, "email.send"),
          eq(actions.status, "sent"),
          sql`${actions.payload} ->> 'threadId' = ${thread.id}`,
        ),
      )
      .limit(1);
    if (!emailed) {
      return result({ status: "refused", reason: "noEmail" });
    }
    const other = await this.deps.asks.otherWaitingName(tx, input.customerId, thread.id);
    const replyWaiting = await waitingAskOf(tx, input.customerId);
    if (other !== undefined || replyWaiting) {
      return result({
        status: "other_waiting",
        name:
          other ??
          (replyWaiting
            ? (await threadNames(tx, input.customerId, replyWaiting.threadId)).dealer
            : "another dealer"),
      });
    }
    const phone = await callablePhone(tx, thread.dealerId);
    if (!phone) {
      return result({ status: "refused", reason: "noPhone" });
    }
    const [car] = thread.listingId
      ? await tx
          .select()
          .from(listings)
          .where(and(eq(listings.id, thread.listingId), eq(listings.customerId, input.customerId)))
          .limit(1)
      : [];
    const [search] = car
      ? await tx
          .select({ postalCode: searches.postalCode })
          .from(searches)
          .where(eq(searches.id, car.searchId))
          .limit(1)
      : [];
    const zip = car ? ((await passZipOf(tx, input.customerId)) ?? search?.postalCode) : undefined;
    if (!car || !zip || !car.year || !car.make || !car.model) {
      return result({ status: "refused", reason: "noCar" });
    }
    const dealer = (await threadNames(tx, input.customerId, thread.id)).dealer;
    const words = dealerCallWords({
      car: {
        year: car.year,
        make: cleanLabel(car.make, 40),
        model: cleanLabel(car.model, 40),
        trim: car.trim ? cleanLabel(car.trim, 40) : null,
      },
      vin: cleanLabel(car.vin, 20),
      stockNumber: car.stockNumber,
      zip: cleanLabel(zip, 10),
      deskLink: this.deps.deskLink,
    });
    const now = this.deps.clock.now();
    return {
      kind: "call",
      dealer,
      passId: thread.passId,
      request: {
        customerId: input.customerId,
        callKey: input.callKey,
        purpose: "dealer_car_and_quote",
        party: { kind: "dealer", ref: thread.dealerId },
        threadId: thread.id,
        phone,
        brief: {
          opening: callOpening({ firstName: null, forWhom: "buyer" }),
          businessName: dealer,
          ...words,
          closing: CALL_CLOSING,
          voicemail: null,
          callbackNumber: this.deps.callbackNumber,
        },
        window: {
          notBefore: now,
          notAfter: new Date(now.getTime() + DEALER_CALL_WINDOW_HOURS * 3_600_000),
        },
        approved: false,
      },
    };
  }

  /**
   * Hands a dealer call's outcome to the buyer as news: code's fixed words from the outcome alone,
   * unasked and counted as pass news, so the outbox holds it for STOP and quiet hours. Once a call,
   * by its key. Nothing a dealer said on the call reaches the buyer but which of these it was.
   */
  async deliver(call: CallRecord, outcome: CallOutcome): Promise<void> {
    if (call.partyKind !== "dealer" || !call.threadId) {
      return;
    }
    const threadId = call.threadId;
    const news = await systemRun(this.deps.db, async (tx) => {
      const [latest] = await tx
        .select({ conversationId: messages.conversationId })
        .from(messages)
        .where(and(eq(messages.customerId, call.customerId), eq(messages.direction, "in")))
        .orderBy(sql`${messages.seq} desc`)
        .limit(1);
      if (!latest) {
        return undefined;
      }
      const names = await threadNames(tx, call.customerId, threadId);
      const { action } = await this.deps.outbox.record(tx, {
        customerId: call.customerId,
        kind: "message.send",
        idempotencyKey: idempotencyKey("dealer_call_news", call.id),
        payload: {
          conversationId: latest.conversationId,
          body: dealerCallNews(names.dealer, outcome),
          unasked: true,
          passNews: true,
        },
        status: "approved",
        grant: allowMessageToCustomer(
          "news of a call to a dealer, inside the limits on unasked texts",
        ),
      });
      return action;
    });
    if (news?.status === "approved") {
      // Sent now under the outbox's rules (it holds news for STOP and quiet hours); whatever is left
      // approved, housekeeping's sweep sends.
      await this.deps.outbox.dispatch(customerScope(this.deps.db, call.customerId), news.id);
    }
  }
}

/** The buyer's news of a dealer call, from its outcome alone. */
export function dealerCallNews(dealer: string, outcome: CallOutcome): string {
  switch (outcome.kind) {
    case "confirmed":
      return outcome.carAvailable === false
        ? DEALER_CALL_NEWS.sold(dealer)
        : outcome.writtenQuoteAgreed === true
          ? DEALER_CALL_NEWS.confirmedWriting(dealer)
          : DEALER_CALL_NEWS.confirmedNoWriting(dealer);
    case "no_answer":
    case "voicemail":
    case "busy":
    case "closed":
      return DEALER_CALL_NEWS.unreached(dealer);
    case "refused_ai":
    case "asked_not_to_call":
      return DEALER_CALL_NEWS.refused(dealer);
    default:
      return DEALER_CALL_NEWS.failed(dealer);
  }
}

/** The dealer's first published sales number not on the do-not-call list, or undefined. */
export async function callablePhone(tx: Tx, dealerId: string): Promise<string | undefined> {
  const phones = await tx
    .select({ phone: dealerPhones.phone })
    .from(dealerPhones)
    .where(and(eq(dealerPhones.dealerId, dealerId), eq(dealerPhones.purpose, "sales")))
    .orderBy(dealerPhones.createdAt);
  for (const one of phones) {
    if (
      !(await phoneSuppressed(tx, {
        channel: "call",
        phone: one.phone,
        party: { kind: "dealer", ref: dealerId },
      }))
    ) {
      return one.phone;
    }
  }
  return undefined;
}
