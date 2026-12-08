// A call to a dealer's sales line for a Buying Pass (docs/voice.md, "A call for the pass"), offered
// in the buyer's own run (call_dealer) and recorded waiting for their YES. The call asks two things
// only: that the car is still available, and that the dealer sends its itemized out-the-door price
// in writing, to the email thread Ambaron already opened with it. It never agrees to a price and never
// names the buyer or gives their number (the brief's words are code's, src/voice/wording.ts).
//
// Three steps, because the line-type lookup is a network call and is never made inside a
// transaction: the thread's checks under the buyer's lock and the dealer's; the voice engine's
// record, which looks the line up and asks the do-not-call list and the caps; and, under the locks
// again, the question that shows the buyer the call and its ask. A retry with the same event finds
// the call by its key and the question by its own, so nothing is recorded twice. Nothing is dialled
// here: the reach-ask gate places the call on the buyer's YES.

import { and, eq, gt, sql } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { passZipOf } from "../billing/pass-florida.js";
import { cleanLabel } from "../core/clean.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { dealerEmails, dealerThreads, passes } from "../db/schema/pass.js";
import { dealerPhones, dealerTexts } from "../db/schema/reaching.js";
import { actions, listings, searches } from "../db/schema.js";
import { type Claim, systemRun } from "../db/scope.js";
import { passLocked } from "../dealers/acceptances.js";
import { lockDealerKeys } from "../dealers/locks.js";
import { type DealerNewsDesk, threadNames } from "../dealers/news.js";
import type { DealerOutreach } from "../dealers/outreach.js";
import { isSuppressed } from "../dealers/reach.js";
import { waitingAskOf } from "../dealers/reply-asks.js";
import type {
  CallOutcome,
  CallRecord,
  CallRequest,
  DealerCallCheck,
  RecordAnswer,
} from "../voice/engine.js";
import { CALL_CLOSING, callOpening, callQuestion, dealerCallWords } from "../voice/wording.js";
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
  no_longer_stands:
    "the thread, the pass, the dealer or its number changed since the buyer was asked, so the call is not placed",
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
  /**
   * The news desk, through which the buyer hears what a call came to (src/dealers/news.ts). The
   * app always gives it; left out (a test of the calls alone), no news is recorded.
   */
  news?: Pick<DealerNewsDesk, "recordDealerCalled" | "dispatchNow"> | undefined;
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
          // From the call as stored, which is what will be dialled and said: a retry after the
          // dealer's number or the thread's car changed still shows the call first recorded.
          body: callQuestion({
            business: recorded.call.brief.businessName,
            phone: formatPhone(recorded.call.phone),
            questions: recorded.call.brief.questions,
            shares: recorded.call.brief.mayShare,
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
   * Hands a dealer call's outcome to the buyer as news, through the news desk (docs/dealers.md,
   * "News of a dealer's text or call"): one row of kind dealer_called, once a call, recorded in one
   * owner transaction, so a second hand-on records nothing. Its words are code's, written from the
   * call's stored row when its text is queued (dealerCallSentence in src/dealers/news-wording.ts),
   * so the outcome handed here is not read: nothing a dealer said on the call reaches the buyer but
   * which of the outcomes it was. Held for STOP, quiet hours, pacing or the day's cap, it waits for
   * housekeeping and is never lost.
   */
  async deliver(call: CallRecord, _outcome: CallOutcome): Promise<void> {
    const news = this.deps.news;
    if (call.partyKind !== "dealer" || !call.threadId || !news) {
      return;
    }
    const threadId = call.threadId;
    const text = await systemRun(this.deps.db, (tx) =>
      news.recordDealerCalled(tx, { customerId: call.customerId, threadId, callId: call.id }),
    );
    await news.dispatchNow(call.customerId, text ? [text] : []);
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

/**
 * The voice engine's check of a pass's call (docs/voice.md, "A call for the pass"), asked at the
 * buyer's YES and again at the call's claim, in the engine's owner transaction under the buyer's
 * lock and the number's; it takes the dealer's and the thread address's locks itself
 * (lockDealerKeys), so a dealer's no cannot commit between this check and the claim. The call
 * stands only while all of these still hold, as offer() found them before the buyer was asked:
 *   - the thread is the buyer's own open dealer thread, with the call's dealer, of a live pass;
 *   - the pass allows outreach now (outreach.mayContact, on the database's clock);
 *   - neither the dealer nor the thread's address said no (isSuppressed), and the number is not on
 *     the do-not-call list;
 *   - no accepted quote locks the pass (passLocked);
 *   - the call's number is still the one callablePhone gives for the dealer;
 *   - the dealership has written nothing since the call was recorded: no inbound email of the
 *     thread, by mail or through the Desk, and no inbound text of it, created after the call's row.
 *     What it wrote reaches the buyer, who can ask again.
 */
export function dealerCallStands(outreach: DealerOutreach): DealerCallCheck {
  return async (tx, call) => {
    if (!call.threadId) {
      return false;
    }
    const [thread] = await tx
      .select()
      .from(dealerThreads)
      .where(
        and(eq(dealerThreads.id, call.threadId), eq(dealerThreads.customerId, call.customerId)),
      )
      .limit(1);
    if (
      !thread?.passId ||
      thread.dealerId !== call.partyRef ||
      thread.counterparty !== "dealer" ||
      thread.status !== "open"
    ) {
      return false;
    }
    await lockDealerKeys(tx, { dealerIds: [thread.dealerId], addresses: [thread.theirAddress] });
    const [pass] = await tx
      .select({ id: passes.id })
      .from(passes)
      .where(
        and(
          eq(passes.id, thread.passId),
          eq(passes.customerId, call.customerId),
          eq(passes.status, "live"),
        ),
      )
      .limit(1);
    if (!pass || !(await outreach.mayContact(tx, call.customerId))) {
      return false;
    }
    if (
      (await isSuppressed(tx, { dealerId: thread.dealerId, address: thread.theirAddress })) ||
      (await phoneSuppressed(tx, {
        channel: "call",
        phone: call.phone,
        party: { kind: "dealer", ref: thread.dealerId },
      }))
    ) {
      return false;
    }
    if (await passLocked(tx, call.customerId, thread.passId)) {
      return false;
    }
    if ((await callablePhone(tx, thread.dealerId)) !== call.phone) {
      return false;
    }
    const [emailed] = await tx
      .select({ id: dealerEmails.id })
      .from(dealerEmails)
      .where(
        and(
          eq(dealerEmails.customerId, call.customerId),
          eq(dealerEmails.threadId, thread.id),
          eq(dealerEmails.direction, "in"),
          gt(dealerEmails.createdAt, call.createdAt),
        ),
      )
      .limit(1);
    const [texted] = await tx
      .select({ id: dealerTexts.id })
      .from(dealerTexts)
      .where(
        and(
          eq(dealerTexts.customerId, call.customerId),
          eq(dealerTexts.threadId, thread.id),
          eq(dealerTexts.direction, "in"),
          gt(dealerTexts.createdAt, call.createdAt),
        ),
      )
      .limit(1);
    return !emailed && !texted;
  };
}
