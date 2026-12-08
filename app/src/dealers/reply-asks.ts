// Emails to a dealer that wait for the buyer's YES (docs/dealers.md, "Negotiation"), as the owner
// role. An email that counters, answers for the buyer, accepts a quote or carries a model's words is
// recorded waiting (awaiting_approval, with its askKind), beside one ask row naming the dealer's
// latest email and every quote it rests on, and the buyer is texted the email word for word with
// one fixed question. Only the buyer's whole-message YES to that question, directly after it and
// inside PASS_REPLY_APPROVAL_HOURS, approves it, and only while replyMayStillGo finds the thread,
// the pass, the dealer and every quote as they were (src/dealers/reply-ask-gate.ts asks answer()).
//
// The owner's, because the run role may write no ask and approve no such email (the asks' rights
// migration). Every write is under the buyer's lock, with the run's or the event's claim renewed
// inside it, as QuoteStore's is. One question waits for a buyer at a time: a new one about the same
// dealer replaces the waiting one, and one about another dealer is refused until it is answered.

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { DEALER_EMAIL_HELD, threadStillBound } from "../actions/outbox.js";
import {
  type DealerAskKind,
  DealerEmailPayload,
  type MessagePayload,
} from "../actions/payloads.js";
import { allowBuyerApprovedEmail, allowMessageToCustomer } from "../agent/policy.js";
import { anotherTextBetween } from "../billing/pass-store.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import {
  dealerEmails,
  dealerReplyAsks,
  dealerThreads,
  passAcceptances,
  passes,
} from "../db/schema/pass.js";
import { reachAsks } from "../db/schema/reaching.js";
import { actions, events } from "../db/schema.js";
import { type Claim, renewClaimForBuyer, systemRun } from "../db/scope.js";
import {
  ACCEPTANCES_MAX,
  type AcceptanceRow,
  acceptancesOf,
  fellQuestionOf,
  liveAcceptanceOf,
  passLocked,
  recordAcceptance,
} from "./acceptances.js";
import { askStillAsShown, type StillGo } from "./ask-still.js";
import { lockDealerKeys } from "./locks.js";
import {
  ACCEPT_WORDS,
  ASK_ANSWERS,
  askQuestionText,
  type DealerAskMove,
} from "./negotiation-wording.js";
import { threadNames } from "./news.js";
import { firstSubjectOf, openThreadFacts } from "./outgoing.js";
import type { DealerOutreach } from "./outreach.js";
import { isSuppressed } from "./reach.js";
import { replySubject } from "./reply-wording.js";

/** PASS_REPLY_APPROVAL_HOURS's default, for a caller that does not pass the setting. */
export const REPLY_APPROVAL_HOURS_DEFAULT = 24;

/** Why create() recorded nothing: fixed words the tools turn into a line for the model. */
export const REPLY_ASK_REFUSED = {
  off: "the dealer channel is off",
  thread: "the thread is not one of the buyer's dealer threads of a Buying Pass",
  closed: "the thread is closed",
  outreach: "the Buying Pass does not allow dealer outreach for the buyer now",
  suppressed: "the dealer or its address asked not to be contacted",
  dailyCap: "the thread has had as many emails as it may in a day",
  shape: "the email's subject or text is not in the form code sends",
  otherWaiting: "a question about another dealer is waiting for the buyer's YES or NO",
} as const;
export type ReplyAskRefusal = keyof typeof REPLY_ASK_REFUSED;

/** Where the question that shows the buyer the email goes. */
export type ReplyAskQuestion =
  /** Now, as the answer to the buyer's own text: recorded here, in the same transaction. */
  | {
      by: "reply";
      /** The text's key: the tool's own. */
      key: string;
      conversationId: string;
      /** The question's last line, when not ASK_CLOSING (an acceptance writes its own). */
      closing?: string | undefined;
    }
  /**
   * Later, as dealer news, held as news is (quiet hours, STOP, the day's cap): no text is
   * recorded here, and the ask waits until bindQuestion names the text that carried it.
   */
  | { by: "news" };

/** What create() is given. Every word of the email is code's, or a model's checked by its caller. */
export interface ReplyAskRequest {
  customerId: string;
  /** The run's or the event's claim, renewed inside the write: a replaced run records nothing. */
  claim?: Claim | undefined;
  runId?: string | undefined;
  threadId: string;
  kind: DealerAskKind;
  /** For a counter: which of the buyer's moves it is, kept on the email's payload (askMove). */
  move?: DealerAskMove | undefined;
  /** The email's key: one email, and one ask, for it. */
  emailKey: string;
  /** The email's whole text, greeting to sign-off, with DEALER_STOP_MARKER where the link goes. */
  text: string;
  /** Every stored quote the email names: replyMayStillGo holds each to its thread's current one. */
  quoteIds: readonly string[];
  question: ReplyAskQuestion;
  /**
   * The dealer's email the reply answers, when the caller knows it (a dealer's run: its own email).
   * Left out, the thread's latest email in. Either way an inbound email of this thread.
   */
  basisEmailId?: string | undefined;
}

export type ReplyAskCreated = {
  status: "created";
  askId: string;
  /** The email, waiting for the buyer's YES. */
  email: ActionRow;
  /** The question, for `by: "reply"`: the caller dispatches it. */
  question?: ActionRow | undefined;
  /** True when this key had already recorded it (a retry): nothing new was written. */
  again: boolean;
};

export type ReplyAskResult =
  | ReplyAskCreated
  | {
      status: "refused";
      reason: ReplyAskRefusal;
      /** For otherWaiting: the dealer the waiting question is about, as stored rows name it. */
      dealer?: string | undefined;
    };

/** What the gate does with the buyer's YES or NO. */
export type ReplyAskAnswer =
  | { kind: "not_ours" }
  /** The texts that answer the buyer, in order, to dispatch after the commit. */
  | { kind: "answered"; send: ActionRow[] }
  /**
   * The email the buyer's YES approved, to dispatch now; then answer() is asked again for the
   * text, which follows what became of it.
   */
  | { kind: "email"; email: ActionRow }
  /** The email the YES approved is in another worker's hands: the try must fail. */
  | { kind: "in_flight" };

export type { StillGo };

type AskRow = typeof dealerReplyAsks.$inferSelect;

/** The key of the one text the gate answers an event's YES or NO with. */
export function replyAskAnswerKey(eventId: string): string {
  return idempotencyKey("reply-ask-answer", eventId);
}

export interface ReplyAsksDeps {
  db: Db;
  outbox: Outbox;
  clock: Clock;
  /** Whether the dealer channel is on. */
  channelOn: boolean;
  outreach: DealerOutreach;
  /** DEALER_EMAILS_PER_THREAD_PER_DAY. */
  emailsPerDay?: number | undefined;
  /** PASS_REPLY_APPROVAL_HOURS. */
  approvalHours?: number | undefined;
}

export class ReplyAsks {
  constructor(private readonly deps: ReplyAsksDeps) {}

  get approvalHours(): number {
    return this.deps.approvalHours ?? REPLY_APPROVAL_HOURS_DEFAULT;
  }

  /**
   * Records an email to a dealer that waits for the buyer's YES, its ask, and (for `by: "reply"`)
   * the question that shows it to the buyer, in one owner transaction under the buyer's lock. The
   * thread must be the buyer's open dealer thread of a pass that allows outreach now, the dealer and
   * its address must not have said no, and the thread must be under the day's cap. A waiting ask of
   * the same thread is voided and replaced, its email withdrawn; a waiting ask of another thread
   * refuses this one (otherWaiting, with that dealer's name). The same emailKey records once.
   */
  async create(input: ReplyAskRequest): Promise<ReplyAskResult> {
    return systemRun(this.deps.db, async (tx): Promise<ReplyAskResult> => {
      await lockCustomer(tx, input.customerId);
      if (input.claim) {
        await renewClaimForBuyer(tx, input.customerId, input.claim);
      }
      const earlier = await this.deps.outbox.findByKey(tx, input.emailKey);
      if (earlier) {
        const [ask] = await tx
          .select()
          .from(dealerReplyAsks)
          .where(
            and(
              eq(dealerReplyAsks.actionId, earlier.id),
              eq(dealerReplyAsks.customerId, input.customerId),
            ),
          )
          .limit(1);
        if (!ask) {
          return { status: "refused", reason: "shape" };
        }
        return {
          status: "created",
          askId: ask.id,
          email: earlier,
          question: ask.questionActionId
            ? await actionById(tx, input.customerId, ask.questionActionId)
            : undefined,
          again: true,
        };
      }
      const [thread] = await tx
        .select()
        .from(dealerThreads)
        .where(
          and(eq(dealerThreads.id, input.threadId), eq(dealerThreads.customerId, input.customerId)),
        )
        .limit(1);
      if (!thread?.passId || thread.counterparty !== "dealer") {
        return { status: "refused", reason: "thread" };
      }
      const facts = await openThreadFacts(
        tx,
        {
          outbox: this.deps.outbox,
          channelOn: this.deps.channelOn,
          outreach: this.deps.outreach,
          emailsPerDay: this.deps.emailsPerDay,
          now: this.deps.clock.now(),
        },
        { customerId: input.customerId, thread, idempotencyKey: input.emailKey },
      );
      const refusal: ReplyAskRefusal | undefined = !facts.channelOn
        ? "off"
        : !facts.ownThread
          ? "thread"
          : !facts.threadOpen
            ? "closed"
            : !facts.notSuppressed
              ? "suppressed"
              : !facts.outreachAllowed
                ? "outreach"
                : !facts.underDailyCap
                  ? "dailyCap"
                  : undefined;
      if (refusal) {
        return { status: "refused", reason: refusal };
      }
      const [found] = await tx
        .select()
        .from(dealerReplyAsks)
        .where(
          and(
            eq(dealerReplyAsks.customerId, input.customerId),
            eq(dealerReplyAsks.state, "waiting"),
          ),
        )
        .limit(1);
      // A question past its hours no longer waits: it expires here, as the gate would expire it.
      const waiting = found && !(await this.expiredNow(tx, found)) ? found : undefined;
      if (waiting && waiting.threadId !== thread.id) {
        return {
          status: "refused",
          reason: "otherWaiting",
          dealer: (await threadNames(tx, input.customerId, waiting.threadId)).dealer,
        };
      }
      // One question waits for a buyer at a time, a first text's or a call's included
      // (docs/reaching.md, "The buyer's YES").
      const reach = waiting ? undefined : await liveReachAskOf(tx, input.customerId);
      if (reach) {
        return {
          status: "refused",
          reason: "otherWaiting",
          dealer: reach.threadId
            ? (await threadNames(tx, input.customerId, reach.threadId)).dealer
            : undefined,
        };
      }
      if (waiting) {
        await this.settle(tx, waiting, "void", "replaced by a newer request of the buyer's");
      }
      const names = await threadNames(tx, input.customerId, thread.id);
      const subject = replySubject(
        await firstSubjectOf(tx, input.customerId, thread.id),
        names.car ?? "",
      );
      const payload = DealerEmailPayload.safeParse({
        threadId: thread.id,
        subject,
        text: input.text,
        askKind: input.kind,
        ...(input.move !== undefined ? { askMove: input.move } : {}),
      });
      if (!payload.success) {
        return { status: "refused", reason: "shape" };
      }
      const { action: email } = await this.deps.outbox.record(tx, {
        customerId: input.customerId,
        runId: input.runId,
        kind: "email.send",
        idempotencyKey: input.emailKey,
        payload: payload.data,
        status: "awaiting_approval",
        reason: "waits for the buyer's YES to the email shown to them word for word",
      });
      const [basis] = await tx
        .select({ id: dealerEmails.id })
        .from(dealerEmails)
        .where(
          and(
            eq(dealerEmails.threadId, thread.id),
            eq(dealerEmails.direction, "in"),
            input.basisEmailId ? eq(dealerEmails.id, input.basisEmailId) : undefined,
          ),
        )
        .orderBy(desc(dealerEmails.seq))
        .limit(1);
      if (input.basisEmailId && !basis) {
        throw new Error("the email a reply answers is not an email in of its thread");
      }
      let question: ActionRow | undefined;
      if (input.question.by === "reply") {
        question = (
          await this.deps.outbox.record(tx, {
            customerId: input.customerId,
            runId: input.runId,
            kind: "message.send",
            idempotencyKey: input.question.key,
            payload: {
              conversationId: input.question.conversationId,
              body: askQuestionText({
                dealer: names.dealer,
                car: names.car,
                emailText: input.text,
                closing: input.question.closing,
              }),
            },
            status: "approved",
            grant: allowMessageToCustomer(
              "the fixed question that shows the buyer an email to a dealer before it is sent",
            ),
          })
        ).action;
      }
      const [ask] = await tx
        .insert(dealerReplyAsks)
        .values({
          customerId: input.customerId,
          passId: thread.passId,
          threadId: thread.id,
          actionId: email.id,
          kind: input.kind,
          basisEmailId: basis?.id ?? null,
          quoteIds: [...new Set(input.quoteIds)],
          questionActionId: question?.id ?? null,
          createdAt: this.deps.clock.now(),
        })
        .returning({ id: dealerReplyAsks.id });
      if (!ask) {
        throw new Error("the ask was not stored");
      }
      return { status: "created", askId: ask.id, email, question, again: false };
    });
  }

  /**
   * Names the text that carried a waiting ask's question to the buyer, for an ask whose question
   * went as news (`by: "news"`). Call it in the owner transaction that recorded that text, under
   * the buyer's lock. False when the ask no longer waits.
   */
  async bindQuestion(
    tx: Tx,
    input: { customerId: string; askId: string; questionActionId: string },
  ): Promise<boolean> {
    const [bound] = await tx
      .update(dealerReplyAsks)
      .set({ questionActionId: input.questionActionId })
      .where(
        and(
          eq(dealerReplyAsks.id, input.askId),
          eq(dealerReplyAsks.customerId, input.customerId),
          eq(dealerReplyAsks.state, "waiting"),
        ),
      )
      .returning({ id: dealerReplyAsks.id });
    return bound !== undefined;
  }

  /**
   * The question an ask puts to the buyer, written now from the stored email: the words of its
   * latest question when it has one, so an acceptance keeps its own last line.
   */
  async questionTextOf(tx: Tx, ask: AskRow): Promise<string> {
    if (ask.questionActionId) {
      const asked = await actionById(tx, ask.customerId, ask.questionActionId);
      const body = (asked?.payload as Partial<MessagePayload> | undefined)?.body;
      if (typeof body === "string" && body !== "") {
        return body;
      }
    }
    const email = await actionById(tx, ask.customerId, ask.actionId);
    const text = DealerEmailPayload.safeParse(email?.payload).data?.text ?? "";
    const names = await threadNames(tx, ask.customerId, ask.threadId);
    return askQuestionText({ dealer: names.dealer, car: names.car, emailText: text });
  }

  /**
   * The buyer's whole-message YES or NO, as the gate hands it over, decided in one owner
   * transaction under the buyer's lock with the event's claim renewed inside it. In order:
   * - The event's own keyed answer, if a try already wrote it: it is the answer (the outbox sends
   *   an action once, so a second dispatch sends nothing).
   * - An ask this event already said YES to: the answer follows what became of its email, by its
   *   exact id (afterYes): still approved, the gate dispatches it and asks again.
   * - Only a question that was sent can be answered, and of the questions sent (a waiting ask's,
   *   the "did the deal fall through?" one) only the one sent last before the buyer's text. A
   *   waiting ask whose question has not gone (a draft's, held as news) is not the gate's.
   * - A question sent more than PASS_REPLY_APPROVAL_HOURS ago: the ask expires, its email is
   *   withdrawn, and the text is not ours (the model answers it).
   * - A sent question reported undelivered, or one the buyer's message was received before, or
   *   another text of ours between the two: the question is sent again in full, as this event's
   *   answer, and nothing is approved.
   * - NO: the ask is no and its email withdrawn. YES: replyMayStillGo, under the dealer's locks;
   *   if it holds, the ask is yes (with this event's id) and the email approved with
   *   allowBuyerApprovedEmail's grant, for the gate to dispatch at once; if not, the ask and its
   *   email are voided and the buyer is told why in fixed words.
   */
  async answer(input: {
    customerId: string;
    eventId: string;
    claim?: Claim | undefined;
    conversationId: string;
    yes: boolean;
  }): Promise<ReplyAskAnswer> {
    return systemRun(this.deps.db, async (tx): Promise<ReplyAskAnswer> => {
      await lockCustomer(tx, input.customerId);
      if (input.claim) {
        await renewClaimForBuyer(tx, input.customerId, input.claim);
      }
      const now = this.deps.clock.now();
      const key = replyAskAnswerKey(input.eventId);
      const answered = await this.deps.outbox.findByKey(tx, key);
      if (answered) {
        return { kind: "answered", send: [answered] };
      }
      const record = async (body: string, reason?: string) =>
        (
          await this.deps.outbox.record(tx, {
            customerId: input.customerId,
            kind: "message.send",
            idempotencyKey: key,
            payload: { conversationId: input.conversationId, body },
            status: "approved",
            grant: allowMessageToCustomer(
              reason ??
                "the fixed answer to the buyer's word on an email to a dealer shown to them",
            ),
          })
        ).action;
      const [taken] = await tx
        .select()
        .from(dealerReplyAsks)
        .where(
          and(
            eq(dealerReplyAsks.customerId, input.customerId),
            eq(dealerReplyAsks.yesEventId, input.eventId),
          ),
        )
        .limit(1);
      if (taken) {
        return this.afterYes(tx, taken, now, record);
      }
      const [ask] = await tx
        .select()
        .from(dealerReplyAsks)
        .where(
          and(
            eq(dealerReplyAsks.customerId, input.customerId),
            eq(dealerReplyAsks.state, "waiting"),
          ),
        )
        .limit(1);
      const question = ask?.questionActionId
        ? await actionById(tx, input.customerId, ask.questionActionId)
        : undefined;
      // "Did the deal fall through?" may be waiting too. One past its hours, or whose pass has
      // ended, waits no longer.
      let fell = await fellQuestionOf(tx, input.customerId);
      const fellAsked = fell?.fellQuestionActionId
        ? await actionById(tx, input.customerId, fell.fellQuestionActionId)
        : undefined;
      if (fell && (!fellAsked || this.pastHours(fellAsked) || !(await passOpen(tx, fell, now)))) {
        await clearFellQuestion(tx, fell);
        fell = undefined;
      }
      const at = await textTime(tx, input);
      const sentAsk = ask && question?.status === "sent" ? question : undefined;
      const sentFell = fell && fellAsked?.status === "sent" ? fellAsked : undefined;
      const pick = lastSentBefore(at, sentAsk, sentFell);
      if (pick === "fell" && fell && sentFell) {
        return this.answerFell(tx, { ...input, now, at, fell, question: sentFell, record });
      }
      if (pick !== "ask" || !ask || !sentAsk) {
        return { kind: "not_ours" };
      }
      if (await this.expiredNow(tx, ask, sentAsk)) {
        return { kind: "not_ours" };
      }
      if (!(await directlyAfter(tx, input.customerId, at, sentAsk))) {
        // Never approved on a guess: the question goes again in full, and is the one to answer.
        const again = await record(await this.questionTextOf(tx, ask));
        await tx
          .update(dealerReplyAsks)
          .set({ questionActionId: again.id })
          .where(eq(dealerReplyAsks.id, ask.id));
        return { kind: "answered", send: [again] };
      }
      const names = await threadNames(tx, input.customerId, ask.threadId);
      if (!input.yes) {
        await this.settle(tx, ask, "no", "the buyer said NO");
        return { kind: "answered", send: [await record(ASK_ANSWERS.notSent)] };
      }
      const still = await replyMayStillGo(tx, ask, this.deps.outreach);
      const email = await actionById(tx, input.customerId, ask.actionId);
      const facts = still.go
        ? await openThreadFacts(
            tx,
            {
              outbox: this.deps.outbox,
              channelOn: this.deps.channelOn,
              outreach: this.deps.outreach,
              emailsPerDay: this.deps.emailsPerDay,
              now,
            },
            {
              customerId: input.customerId,
              thread: await threadRow(tx, input.customerId, ask.threadId),
              idempotencyKey: email?.idempotencyKey ?? "",
            },
          )
        : undefined;
      // An acceptance is checked again under the buyer's lock: the quote the email names, fewer
      // than two in all, and nothing locking the pass (a row, or an acceptance email on its way).
      const acceptOk =
        ask.kind !== "accept" ||
        (ask.quoteIds.length === 1 &&
          (await acceptancesOf(tx, input.customerId, ask.passId)).length < ACCEPTANCES_MAX &&
          !(await passLocked(tx, input.customerId, ask.passId)));
      const grant =
        facts && email?.status === "awaiting_approval" && acceptOk
          ? allowBuyerApprovedEmail({ ...facts, answeredYes: true, stillAsShown: true })
          : undefined;
      if (!grant || !email) {
        await this.settle(tx, ask, "void", "the dealer's side changed before the buyer's YES");
        const body =
          !still.go && still.cause === "dealer_wrote"
            ? ASK_ANSWERS.dealerWrote(names.dealer)
            : ASK_ANSWERS.changed(names.dealer);
        return { kind: "answered", send: [await record(body)] };
      }
      // The answer is not recorded here: it follows what becomes of the email (afterYes), which
      // the gate dispatches at once. An acceptance's row is written when its email is recorded as
      // sent or unknown (recordAcceptance); until then the approved email itself locks the pass.
      await tx
        .update(dealerReplyAsks)
        .set({ state: "yes", yesEventId: input.eventId, settledAt: now })
        .where(eq(dealerReplyAsks.id, ask.id));
      if (!(await this.deps.outbox.approveWaitingEmail(tx, email.id, grant))) {
        throw new Error("an email the buyer said YES to was no longer waiting");
      }
      const approved = await actionById(tx, input.customerId, email.id);
      if (!approved) {
        throw new Error("an email the buyer said YES to was not found");
      }
      return { kind: "email", email: approved };
    });
  }

  /**
   * The answer to a YES that approved an email, from what became of that email, by its id: still
   * approved, the gate dispatches it and asks again; being sent, the try fails and the event is
   * asked again; sent, the buyer is told so; unknown, that it could not be confirmed; ended unsent
   * by the outbox's claim, that things changed; refused, that nothing went out. An acceptance's row
   * is written for sent and unknown, never for an email that did not go. Never sent again.
   */
  private async afterYes(
    tx: Tx,
    ask: AskRow,
    now: Date,
    record: (body: string, reason?: string) => Promise<ActionRow>,
  ): Promise<ReplyAskAnswer> {
    const email = await actionById(tx, ask.customerId, ask.actionId);
    if (email?.status === "approved") {
      return { kind: "email", email };
    }
    if (email?.status === "sending") {
      return { kind: "in_flight" };
    }
    const dealer = (await threadNames(tx, ask.customerId, ask.threadId)).dealer;
    if (email?.status === "sent" || email?.status === "unknown") {
      if (ask.kind === "accept") {
        await recordAcceptance(tx, { customerId: ask.customerId, actionId: ask.actionId, at: now });
      }
      const body =
        email.status === "unknown"
          ? ASK_ANSWERS.unconfirmed(dealer)
          : ask.kind === "accept"
            ? ACCEPT_WORDS.sent(dealer)
            : ASK_ANSWERS.sent(dealer);
      return { kind: "answered", send: [await record(body)] };
    }
    const held = Object.values(DEALER_EMAIL_HELD) as string[];
    const body =
      email?.status === "failed" && email.error === DEALER_EMAIL_HELD.askDealerWrote
        ? ASK_ANSWERS.dealerWrote(dealer)
        : email?.status === "failed" && !held.includes(email.error ?? "")
          ? ASK_ANSWERS.refused(dealer)
          : ASK_ANSWERS.changed(dealer);
    return { kind: "answered", send: [await record(body)] };
  }

  /**
   * The buyer's YES or NO to "did the deal fall through?", inside answer()'s transaction and with
   * the reply-ask gate's rules (answer() chose it as the question sent last before the buyer's
   * text, of a live pass not past its end): one not directly before the buyer's text is sent again
   * in full as this event's answer; NO clears the question and
   * changes nothing; YES marks the acceptance fallen through, which reopens the pass once. Nothing
   * is emailed to the dealer.
   */
  private async answerFell(
    tx: Tx,
    input: {
      customerId: string;
      eventId: string;
      yes: boolean;
      now: Date;
      /** When the buyer's text was sent, as far as is stored (textTime). */
      at: Date | undefined;
      fell: AcceptanceRow;
      question: ActionRow;
      record: (body: string, reason?: string) => Promise<ActionRow>;
    },
  ): Promise<ReplyAskAnswer> {
    const reason =
      "the fixed answer to the buyer's word on whether their accepted deal fell through";
    if (!(await directlyAfter(tx, input.customerId, input.at, input.question))) {
      const body = (input.question.payload as Partial<MessagePayload>).body ?? "";
      const again = await input.record(body, reason);
      await tx
        .update(passAcceptances)
        .set({ fellQuestionActionId: again.id, fellQuestionAt: input.now })
        .where(eq(passAcceptances.id, input.fell.id));
      return { kind: "answered", send: [again] };
    }
    if (!input.yes || input.fell.ordinal !== 1) {
      await clearFellQuestion(tx, input.fell);
      return { kind: "answered", send: [await input.record(ACCEPT_WORDS.unchanged, reason)] };
    }
    await tx
      .update(passAcceptances)
      .set({ fellThroughAt: input.now })
      .where(and(eq(passAcceptances.id, input.fell.id), isNull(passAcceptances.fellThroughAt)));
    return { kind: "answered", send: [await input.record(ACCEPT_WORDS.reopened, reason)] };
  }

  /**
   * Texts the buyer "did the deal fall through?" (deal_fell_through), as the owner under the
   * buyer's lock with the run's claim renewed: only for the live pass's acceptance that has not
   * fallen through and is its first (a second acceptance locks for good). The text is recorded and
   * stored on the acceptance, and the caller dispatches it. The same key records once.
   */
  async askFellThrough(input: {
    customerId: string;
    claim?: Claim | undefined;
    runId?: string | undefined;
    key: string;
    conversationId: string;
  }): Promise<
    | { status: "asked"; question: ActionRow }
    | { status: "refused"; reason: "none" | "reopened_once" }
  > {
    return systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, input.customerId);
      if (input.claim) {
        await renewClaimForBuyer(tx, input.customerId, input.claim);
      }
      const earlier = await this.deps.outbox.findByKey(tx, input.key);
      if (earlier) {
        return { status: "asked", question: earlier } as const;
      }
      const live = await liveAcceptanceOf(tx, input.customerId);
      if (!live) {
        return { status: "refused", reason: "none" } as const;
      }
      if (live.ordinal !== 1) {
        return { status: "refused", reason: "reopened_once" } as const;
      }
      const { action } = await this.deps.outbox.record(tx, {
        customerId: input.customerId,
        runId: input.runId,
        kind: "message.send",
        idempotencyKey: input.key,
        payload: {
          conversationId: input.conversationId,
          body: ACCEPT_WORDS.fellQuestion(
            (await threadNames(tx, live.customerId, live.threadId)).dealer,
          ),
        },
        status: "approved",
        grant: allowMessageToCustomer(
          "the fixed question whether the deal the buyer accepted fell through",
        ),
      });
      await tx
        .update(passAcceptances)
        .set({ fellQuestionActionId: action.id, fellQuestionAt: this.deps.clock.now() })
        .where(eq(passAcceptances.id, live.id));
      return { status: "asked", question: action } as const;
    });
  }

  /** Whether a question recorded as sent went PASS_REPLY_APPROVAL_HOURS ago or more. */
  private pastHours(asked: ActionRow): boolean {
    return (
      asked.status === "sent" &&
      asked.sentAt !== null &&
      this.deps.clock.now().getTime() - asked.sentAt.getTime() >= this.approvalHours * 3_600_000
    );
  }

  /**
   * Expires a waiting ask whose question was sent PASS_REPLY_APPROVAL_HOURS ago or more, and says
   * whether it did. Only a question recorded as sent counts: one still held (news waiting for the
   * morning) has not been seen, so its hours have not begun.
   */
  private async expiredNow(tx: Tx, ask: AskRow, question?: ActionRow): Promise<boolean> {
    const asked =
      question ??
      (ask.questionActionId
        ? await actionById(tx, ask.customerId, ask.questionActionId)
        : undefined);
    if (
      asked?.status !== "sent" ||
      !asked.sentAt ||
      this.deps.clock.now().getTime() - asked.sentAt.getTime() < this.approvalHours * 3_600_000
    ) {
      return false;
    }
    await this.settle(tx, ask, "expired", "the buyer did not answer the question in time");
    return true;
  }

  /**
   * Moves a waiting ask out of waiting and withdraws its email, which nothing then sends, and
   * cancels its question if that has not gone (a draft's, recorded as news and held), so it can
   * never be sent afterwards.
   */
  private async settle(
    tx: Tx,
    ask: AskRow,
    state: "no" | "void" | "expired",
    reason: string,
  ): Promise<void> {
    await tx
      .update(dealerReplyAsks)
      .set({ state, settledAt: this.deps.clock.now() })
      .where(and(eq(dealerReplyAsks.id, ask.id), eq(dealerReplyAsks.state, "waiting")));
    await this.deps.outbox.cancelWaiting(tx, ask.actionId, reason);
    if (ask.questionActionId) {
      await tx
        .update(actions)
        .set({
          status: "cancelled",
          error: ASK_QUESTION_CANCELLED,
          updatedAt: this.deps.clock.now(),
        })
        .where(and(eq(actions.id, ask.questionActionId), eq(actions.status, "approved")));
    }
  }
}

/** Why a question that showed the buyer an email was not sent: its ask no longer waited. */
export const ASK_QUESTION_CANCELLED =
  "the question's ask was answered, replaced, voided or expired before the question was sent";

async function actionById(
  tx: Tx,
  customerId: string,
  actionId: string,
): Promise<ActionRow | undefined> {
  const [row] = await tx
    .select()
    .from(actions)
    .where(and(eq(actions.id, actionId), eq(actions.customerId, customerId)))
    .limit(1);
  return row;
}

/**
 * When the buyer's text was sent, as far as the stored event says: the earlier of its receipt and
 * the provider's own sending time, which the texting adapter stores on the event only for a text it
 * delivers late (`sentAt`, src/channels/linq.ts). Undefined when the event is not found.
 */
export async function textTime(
  tx: Tx,
  input: { customerId: string; eventId: string },
): Promise<Date | undefined> {
  const [event] = await tx
    .select({ receivedAt: events.receivedAt, payload: events.payload })
    .from(events)
    .where(and(eq(events.id, input.eventId), eq(events.customerId, input.customerId)))
    .limit(1);
  if (!event) {
    return undefined;
  }
  const said = event.payload.sentAt;
  const sentAt = typeof said === "string" ? Date.parse(said) : Number.NaN;
  return Number.isFinite(sentAt) && sentAt < event.receivedAt.getTime()
    ? new Date(sentAt)
    : event.receivedAt;
}

/**
 * Which of two sent questions a buyer's text can answer: the one sent last at or before the text;
 * when neither was sent before it (or the text's time is unknown), the one sent last, which
 * directlyAfter then finds is not answered and sends again.
 */
function lastSentBefore(
  at: Date | undefined,
  ask: ActionRow | undefined,
  fell: ActionRow | undefined,
): "ask" | "fell" | undefined {
  const time = (question: ActionRow | undefined) => question?.sentAt?.getTime();
  const both = [
    { which: "ask" as const, sent: time(ask) },
    { which: "fell" as const, sent: time(fell) },
  ].filter((one): one is { which: "ask" | "fell"; sent: number } => one.sent !== undefined);
  const before = at ? both.filter((one) => one.sent <= at.getTime()) : [];
  const pool = before.length > 0 ? before : both;
  return pool.sort((a, b) => b.sent - a.sent)[0]?.which;
}

/**
 * Whether the buyer's text directly follows a question: the question was sent and not reported
 * undelivered, the text was sent at or after it, and no other text of ours came between.
 */
export async function directlyAfter(
  tx: Tx,
  customerId: string,
  at: Date | undefined,
  question: ActionRow,
): Promise<boolean> {
  const sentAt = question.status === "sent" ? question.sentAt : null;
  if (sentAt === null || question.undeliveredAt || !at) {
    return false;
  }
  return (
    at.getTime() >= sentAt.getTime() &&
    !(await anotherTextBetween(tx, customerId, question.id, sentAt, at))
  );
}

/** Whether an acceptance's pass is live and not past its end, read under the buyer's lock. */
async function passOpen(tx: Tx, acceptance: AcceptanceRow, now: Date): Promise<boolean> {
  const [pass] = await tx
    .select({ status: passes.status, endsAt: passes.endsAt })
    .from(passes)
    .where(and(eq(passes.id, acceptance.passId), eq(passes.customerId, acceptance.customerId)))
    .limit(1);
  return pass?.status === "live" && (pass.endsAt === null || pass.endsAt > now);
}

/** Takes "did the deal fall through?" off an acceptance: answered NO, or past its hours. */
async function clearFellQuestion(tx: Tx, acceptance: AcceptanceRow): Promise<void> {
  await tx
    .update(passAcceptances)
    .set({ fellQuestionActionId: null, fellQuestionAt: null })
    .where(eq(passAcceptances.id, acceptance.id));
}

async function threadRow(tx: Tx, customerId: string, threadId: string) {
  const [row] = await tx
    .select()
    .from(dealerThreads)
    .where(and(eq(dealerThreads.id, threadId), eq(dealerThreads.customerId, customerId)))
    .limit(1);
  return row;
}

/**
 * Whether an email the buyer said YES to may still go as it was shown: under the locks
 * lockDealerKeys orders (the buyer's, the thread's dealer's and its address's), the thread is open
 * and still bound to the buyer's live pass at the dealer's address (threadStillBound), outreach is
 * allowed now, neither the dealer nor its address said no, no email from the dealer has been
 * stored in the thread after the one the email was written after, and every quote the ask names is
 * still its own thread's current quote. Call it in the owner's transaction that takes the YES.
 */
export async function replyMayStillGo(
  tx: Tx,
  ask: Pick<AskRow, "customerId" | "passId" | "threadId" | "basisEmailId" | "quoteIds">,
  outreach: DealerOutreach,
): Promise<StillGo> {
  const thread = await threadRow(tx, ask.customerId, ask.threadId);
  await lockDealerKeys(tx, {
    customerId: ask.customerId,
    dealerIds: [thread?.dealerId],
    addresses: [thread?.theirAddress],
  });
  if (
    thread?.status !== "open" ||
    thread.passId !== ask.passId ||
    !(await threadStillBound(tx, ask.customerId, thread)) ||
    !(await outreach.mayContact(tx, ask.customerId)) ||
    (await isSuppressed(tx, { dealerId: thread.dealerId, address: thread.theirAddress }))
  ) {
    return { go: false, cause: "changed" };
  }
  // The same test the outbox's claim asks again before the email goes.
  return askStillAsShown(tx, ask);
}

/** The buyer's waiting ask, if any, with its dealer: for the note (in the run's own scope). */
export async function waitingAskOf(
  tx: Tx,
  customerId: string,
): Promise<{ threadId: string; kind: DealerAskKind } | undefined> {
  const [row] = await tx
    .select({ threadId: dealerReplyAsks.threadId, kind: dealerReplyAsks.kind })
    .from(dealerReplyAsks)
    .where(and(eq(dealerReplyAsks.customerId, customerId), eq(dealerReplyAsks.state, "waiting")))
    .limit(1);
  return row;
}

/**
 * A first text's or a call's question that still waits for this buyer's YES or NO (reach_asks), its
 * question not ended unsent and not sent more than a day ago, or undefined. Read here from the rows,
 * so this file does not import src/reaching/asks.ts, which reads the email's own asks.
 */
async function liveReachAskOf(
  tx: Tx,
  customerId: string,
): Promise<{ threadId: string | null } | undefined> {
  const [row] = await tx
    .select({ threadId: reachAsks.threadId })
    .from(reachAsks)
    .innerJoin(actions, eq(actions.id, reachAsks.questionActionId))
    .where(
      and(
        eq(reachAsks.customerId, customerId),
        eq(reachAsks.state, "waiting"),
        sql`${actions.status} not in ('failed', 'cancelled')`,
        sql`(${actions.sentAt} is null or ${actions.sentAt} > now() - interval '24 hours')`,
      ),
    )
    .limit(1);
  return row;
}
