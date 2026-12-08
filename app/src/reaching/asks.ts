// The buyer's YES before a first text to a dealer or a call (docs/reaching.md, "The buyer's YES"),
// as the owner role. A first text and every call wait for the buyer's whole-message YES to one fixed
// question that shows them exactly what will happen: the text word for word and the number it goes
// to, or whom a call is to, what for and what it may share. One question waits for a buyer at a
// time, across these and the emails of dealer_reply_asks; the YES must directly follow its question
// (no other text of ours between), inside REACH_APPROVAL_HOURS, as the reply-ask gate holds an
// email's YES. A NO withdraws it; an ask past its hours expires.
//
// After a YES the text is approved and the gate dispatches it at once, and the call is approved and
// the gate places it; the buyer's answer is then written from what became of it, under one key for
// the event, so a retry never sends or places twice.

import { and, eq, gt } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowBuyerApprovedText, allowMessageToCustomer } from "../agent/policy.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { dealerEmails, dealerThreads } from "../db/schema/pass.js";
import { dealerPhones, dealerTexts, reachAsks, voiceCalls } from "../db/schema/reaching.js";
import { actions } from "../db/schema.js";
import { type Claim, renewClaimForBuyer, systemRun } from "../db/scope.js";
import { passLocked } from "../dealers/acceptances.js";
import { lockDealerKeys } from "../dealers/locks.js";
import { threadNames } from "../dealers/news.js";
import { directlyAfter, textTime } from "../dealers/reply-asks.js";
import { lockTextStop } from "./lines.js";
import { lendLine, phoneSuppressed } from "./numbers.js";
import { DealerTextPayload } from "./payloads.js";
import {
  DEALER_TEXT_HELD,
  type DealerTextDesk,
  dealerRowsIn,
  heldBy,
  threadEmailSent,
} from "./texts.js";
import { CALL_ANSWERS, TEXT_ANSWERS } from "./wording.js";

/**
 * The holds after which the dealer's email thread cannot carry on either: the thread is not the
 * buyer's, is closed, or the dealership said no; the pass allows no outreach or is locked by an
 * accepted quote; or the thread's first email never went. After any of these the buyer is not
 * told "I'm still working with them by email".
 */
const EMAIL_ENDED_TOO: ReadonlySet<string> = new Set([
  DEALER_TEXT_HELD.thread,
  DEALER_TEXT_HELD.closed,
  DEALER_TEXT_HELD.suppressed,
  DEALER_TEXT_HELD.outreach,
  DEALER_TEXT_HELD.accepted,
  DEALER_TEXT_HELD.noEmail,
]);

/**
 * The buyer's answer about a text that did not go, from why it was held (a DEALER_TEXT_HELD
 * value, or a provider's words or nothing when it was not held) and whether the thread is open
 * now. The closing "still working with them by email" is said only while the thread can carry on.
 */
export function textAnswerAfterHold(
  dealer: string,
  input: { threadOpen: boolean; held: string | null | undefined },
): string {
  const held = input.held ?? undefined;
  if (held === DEALER_TEXT_HELD.dealerWrote) {
    return TEXT_ANSWERS.dealerReplied(dealer);
  }
  if (held === DEALER_TEXT_HELD.dailyCap) {
    return TEXT_ANSWERS.limit(dealer);
  }
  const stillByEmail = input.threadOpen && (held === undefined || !EMAIL_ENDED_TOO.has(held));
  return held === DEALER_TEXT_HELD.stopped
    ? TEXT_ANSWERS.optedOut(dealer, stillByEmail)
    : TEXT_ANSWERS.failed(dealer, stillByEmail);
}

/** REACH_APPROVAL_HOURS's default, for a caller that passes no setting. */
export const REACH_APPROVAL_HOURS_DEFAULT = 24;

type AskRow = typeof reachAsks.$inferSelect;

/** What the voice engine does at a call's YES or NO (src/voice/engine.ts). */
export interface ReachCallDoor {
  /** In the YES's owner transaction: approves the waiting call if it may still be placed. */
  approve(
    tx: Tx,
    input: { customerId: string; callId: string },
  ): Promise<{ approved: true } | { approved: false; refusal?: string | undefined }>;
  /** In a NO's or an expiry's owner transaction: withdraws a call still waiting. */
  withdraw(tx: Tx, input: { customerId: string; callId: string; reason: string }): Promise<void>;
  /** After the YES's commit: places an approved call, once. */
  place(callId: string): Promise<unknown>;
  /** Where the call stands now and whom it is to, for the buyer's answer. */
  stateOf(
    tx: Tx,
    callId: string,
  ): Promise<{ status: string; name: string; refusal?: string | null } | undefined>;
}

/** What the gate does with the buyer's YES or NO. */
export type ReachAskAnswer =
  | { kind: "not_ours" }
  | { kind: "answered"; send: ActionRow[] }
  /** The text the YES approved: the gate dispatches it, then asks again. */
  | { kind: "text"; text: ActionRow }
  /** The call the YES approved: the gate places it, then asks again. */
  | { kind: "call"; callId: string }
  /** The text or the call is in another worker's hands: the try must fail. */
  | { kind: "in_flight" };

/** The key of the one text the gate answers an event's YES or NO to a reach ask with. */
export function reachAskAnswerKey(eventId: string): string {
  return idempotencyKey("reach-ask-answer", eventId);
}

/** The buyer's waiting reach ask, with whom it is about, or undefined. */
export async function waitingReachAskOf(tx: Tx, customerId: string): Promise<AskRow | undefined> {
  const [row] = await tx
    .select()
    .from(reachAsks)
    .where(and(eq(reachAsks.customerId, customerId), eq(reachAsks.state, "waiting")))
    .limit(1);
  return row;
}

export interface ReachAsksDeps {
  db: Db;
  clock: Clock;
  outbox: Outbox;
  /** Absent while DEALER_TEXT is off: a text's ask is then never approved. */
  texts?: DealerTextDesk | undefined;
  calls?: ReachCallDoor | undefined;
  /** REACH_APPROVAL_HOURS. */
  approvalHours?: number | undefined;
}

export class ReachAsks {
  constructor(private readonly deps: ReachAsksDeps) {}

  get approvalHours(): number {
    return this.deps.approvalHours ?? REACH_APPROVAL_HOURS_DEFAULT;
  }

  /**
   * Stores an ask beside its question, in the caller's owner transaction under the buyer's lock.
   * A waiting ask about the same thread or call is withdrawn and replaced; the caller has checked
   * that no other question waits (otherWaitingName).
   */
  async record(
    tx: Tx,
    input: {
      customerId: string;
      kind: "text" | "call";
      passId: string | null;
      threadId: string | null;
      actionId?: string | undefined;
      callId?: string | undefined;
      questionActionId: string;
      /**
       * A text's: how many times the dealership had written in the thread when the buyer was shown
       * the text (dealerRowsIn), so the YES and the claim can tell it has written since.
       */
      inboundBasis?: number | undefined;
    },
  ): Promise<string> {
    const waiting = await waitingReachAskOf(tx, input.customerId);
    if (waiting) {
      await this.settle(tx, waiting, "void", "replaced by a newer request of the buyer's");
    }
    const [row] = await tx
      .insert(reachAsks)
      .values({
        customerId: input.customerId,
        kind: input.kind,
        passId: input.passId,
        threadId: input.threadId,
        actionId: input.actionId ?? null,
        callId: input.callId ?? null,
        questionActionId: input.questionActionId,
        inboundBasis: input.kind === "text" ? (input.inboundBasis ?? null) : null,
        createdAt: this.deps.clock.now(),
      })
      .returning({ id: reachAsks.id });
    if (!row) {
      throw new Error("the ask was not stored");
    }
    return row.id;
  }

  /**
   * The name of whom another waiting question is about, when one waits that is not about this
   * thread, or undefined. Asked before any new ask is recorded: one question waits at a time.
   */
  async otherWaitingName(
    tx: Tx,
    customerId: string,
    threadId: string | null,
  ): Promise<string | undefined> {
    const waiting = await waitingReachAskOf(tx, customerId);
    if (!waiting || (await this.expiredNow(tx, waiting))) {
      return undefined;
    }
    if (threadId !== null && waiting.threadId === threadId) {
      return undefined;
    }
    if (waiting.threadId) {
      return (await threadNames(tx, customerId, waiting.threadId)).dealer;
    }
    if (waiting.callId && this.deps.calls) {
      return (await this.deps.calls.stateOf(tx, waiting.callId))?.name;
    }
    return "another business";
  }

  /** The YES or NO of the buyer's event, if it answers a reach ask. See the file's head. */
  async answer(input: {
    customerId: string;
    eventId: string;
    claim?: Claim | undefined;
    conversationId: string;
    yes: boolean;
  }): Promise<ReachAskAnswer> {
    return systemRun(this.deps.db, async (tx): Promise<ReachAskAnswer> => {
      await lockCustomer(tx, input.customerId);
      if (input.claim) {
        await renewClaimForBuyer(tx, input.customerId, input.claim);
      }
      const key = reachAskAnswerKey(input.eventId);
      const answered = await this.deps.outbox.findByKey(tx, key);
      if (answered) {
        return { kind: "answered", send: [answered] };
      }
      const record = async (body: string) =>
        (
          await this.deps.outbox.record(tx, {
            customerId: input.customerId,
            kind: "message.send",
            idempotencyKey: key,
            payload: { conversationId: input.conversationId, body },
            status: "approved",
            grant: allowMessageToCustomer(
              "the fixed answer to the buyer's word on a text or a call shown to them",
            ),
          })
        ).action;
      const [taken] = await tx
        .select()
        .from(reachAsks)
        .where(
          and(eq(reachAsks.customerId, input.customerId), eq(reachAsks.yesEventId, input.eventId)),
        )
        .limit(1);
      if (taken) {
        return this.afterYes(tx, taken, record);
      }
      const ask = await waitingReachAskOf(tx, input.customerId);
      const question = ask?.questionActionId
        ? await actionById(tx, input.customerId, ask.questionActionId)
        : undefined;
      if (!ask || !question || (await this.expiredNow(tx, ask, question))) {
        return { kind: "not_ours" };
      }
      const at = await textTime(tx, input);
      if (!(await directlyAfter(tx, input.customerId, at, question))) {
        // Another text of ours came between, or the question has not gone: the reply-ask gate or the
        // model answers it. The ask waits on, and is answered only directly after its question.
        return { kind: "not_ours" };
      }
      const name = await this.nameOf(tx, ask);
      if (!input.yes) {
        await this.settle(tx, ask, "no", "the buyer said NO");
        return {
          kind: "answered",
          send: [await record(ask.kind === "text" ? TEXT_ANSWERS.no(name) : CALL_ANSWERS.no(name))],
        };
      }
      return ask.kind === "text"
        ? this.yesToText(tx, ask, input.eventId, name, record)
        : this.yesToCall(tx, ask, input.eventId, name, record);
    });
  }

  private async yesToText(
    tx: Tx,
    ask: AskRow,
    eventId: string,
    name: string,
    record: (body: string) => Promise<ActionRow>,
  ): Promise<ReachAskAnswer> {
    const text = ask.actionId ? await actionById(tx, ask.customerId, ask.actionId) : undefined;
    const payload = DealerTextPayload.safeParse(text?.payload);
    const [thread] = ask.threadId
      ? await tx.select().from(dealerThreads).where(eq(dealerThreads.id, ask.threadId)).limit(1)
      : [];
    await lockDealerKeys(tx, { dealerIds: [thread?.dealerId] });
    // Before anything is lent: the dealership must not have written since the buyer was shown the
    // text (an ask with no count approves nothing), and the thread's first email must have gone.
    if (thread) {
      const wrote =
        ask.inboundBasis !== null &&
        (await dealerRowsIn(tx, ask.customerId, thread.id)) > ask.inboundBasis;
      if (wrote) {
        await this.settle(tx, ask, "void", "the dealer wrote in the thread after the question");
        return { kind: "answered", send: [await record(TEXT_ANSWERS.dealerReplied(name))] };
      }
      if (ask.inboundBasis === null || !(await threadEmailSent(tx, ask.customerId, thread.id))) {
        await this.settle(tx, ask, "void", "no count kept, or the thread's first email not gone");
        const held = ask.inboundBasis === null ? undefined : DEALER_TEXT_HELD.noEmail;
        return {
          kind: "answered",
          send: [
            await record(textAnswerAfterHold(name, { threadOpen: thread.status === "open", held })),
          ],
        };
      }
    }
    // The number the buyer was shown must still be the dealer's own, still take texts and still not
    // have said no; then a line is lent for it, and the facts are read with that line. The number's
    // stop lock comes first, so a stop being recorded now is read here (src/reaching/lines.ts).
    let lent = false;
    let stopped = false;
    if (thread?.dealerId && payload.success && payload.data.toPhone && thread.status === "open") {
      const toPhone = payload.data.toPhone;
      await lockTextStop(tx, toPhone);
      const [listed] = await tx
        .select({ id: dealerPhones.id })
        .from(dealerPhones)
        .where(
          and(
            eq(dealerPhones.dealerId, thread.dealerId),
            eq(dealerPhones.phone, toPhone),
            eq(dealerPhones.takesTexts, true),
          ),
        )
        .limit(1);
      stopped = await phoneSuppressed(tx, {
        channel: "text",
        phone: toPhone,
        party: { kind: "dealer", ref: thread.dealerId },
      });
      if (listed && !stopped) {
        const line = await lendLine(tx, {
          customerId: ask.customerId,
          threadId: thread.id,
          dealerId: thread.dealerId,
          theirPhone: toPhone,
        });
        lent = !("refused" in line) && line.theirPhone === toPhone;
      }
    }
    const texts = this.deps.texts;
    const facts = texts ? await texts.factsOf(tx, ask.customerId, thread, text?.id) : undefined;
    const locked = thread?.passId ? await passLocked(tx, ask.customerId, thread.passId) : false;
    const grant =
      facts && lent && text?.status === "awaiting_approval" && thread?.passId
        ? allowBuyerApprovedText({ ...facts, answeredYes: true, notLocked: !locked })
        : undefined;
    if (!grant || !text) {
      await this.settle(tx, ask, "void", "the dealer's side changed before the buyer's YES");
      // Why, as far as it bears on the answer: the thread or the pass first, then a stop.
      const held =
        (facts && heldBy({ ...facts, lineLive: true })) ??
        (locked ? DEALER_TEXT_HELD.accepted : stopped ? DEALER_TEXT_HELD.stopped : undefined);
      return {
        kind: "answered",
        send: [
          await record(textAnswerAfterHold(name, { threadOpen: thread?.status === "open", held })),
        ],
      };
    }
    await tx
      .update(reachAsks)
      .set({ state: "yes", yesEventId: eventId, settledAt: this.deps.clock.now() })
      .where(eq(reachAsks.id, ask.id));
    if (!(await this.deps.outbox.approveWaitingDealerText(tx, text.id, grant))) {
      throw new Error("a text the buyer said YES to was no longer waiting");
    }
    const approved = await actionById(tx, ask.customerId, text.id);
    if (!approved) {
      throw new Error("a text the buyer said YES to was not found");
    }
    return { kind: "text", text: approved };
  }

  private async yesToCall(
    tx: Tx,
    ask: AskRow,
    eventId: string,
    name: string,
    record: (body: string) => Promise<ActionRow>,
  ): Promise<ReachAskAnswer> {
    const calls = this.deps.calls;
    const approved =
      calls && ask.callId
        ? await calls.approve(tx, { customerId: ask.customerId, callId: ask.callId })
        : { approved: false as const };
    if (!approved.approved || !ask.callId) {
      await this.settle(tx, ask, "void", "the call could no longer be placed at the buyer's YES");
      // Something changed since the buyer was asked (the engine's no_longer_stands): said so.
      const refusal = "refusal" in approved ? approved.refusal : undefined;
      return {
        kind: "answered",
        send: [await record(await this.callRefusedWords(tx, ask, name, refusal))],
      };
    }
    await tx
      .update(reachAsks)
      .set({ state: "yes", yesEventId: eventId, settledAt: this.deps.clock.now() })
      .where(eq(reachAsks.id, ask.id));
    return { kind: "call", callId: ask.callId };
  }

  /** The answer after a YES, from what became of the text or the call, by its id: never sent twice. */
  private async afterYes(
    tx: Tx,
    ask: AskRow,
    record: (body: string) => Promise<ActionRow>,
  ): Promise<ReachAskAnswer> {
    const name = await this.nameOf(tx, ask);
    if (ask.kind === "text") {
      const text = ask.actionId ? await actionById(tx, ask.customerId, ask.actionId) : undefined;
      switch (text?.status) {
        case "approved":
          return { kind: "text", text };
        case "sending":
          return { kind: "in_flight" };
        case "sent":
          return { kind: "answered", send: [await record(TEXT_ANSWERS.sent(name))] };
        case "unknown":
          return { kind: "answered", send: [await record(TEXT_ANSWERS.unknown(name))] };
        default: {
          // Held at its claim, refused by the provider or failed: said by why, with whether the
          // thread is open now.
          const [thread] = ask.threadId
            ? await tx
                .select({ status: dealerThreads.status })
                .from(dealerThreads)
                .where(eq(dealerThreads.id, ask.threadId))
                .limit(1)
            : [];
          return {
            kind: "answered",
            send: [
              await record(
                textAnswerAfterHold(name, {
                  threadOpen: thread?.status === "open",
                  held: text?.error,
                }),
              ),
            ],
          };
        }
      }
    }
    const state =
      ask.callId && this.deps.calls ? await this.deps.calls.stateOf(tx, ask.callId) : undefined;
    switch (state?.status) {
      case "approved":
        // Placed once at the YES and still approved: it waits for the business day (or a crash came
        // before its claim), and housekeeping places it. Never asked to be placed again from here.
        return { kind: "answered", send: [await record(CALL_ANSWERS.later(name))] };
      case "placing":
        return { kind: "in_flight" };
      case "placed":
      case "ended":
        return { kind: "answered", send: [await record(CALL_ANSWERS.placing(name))] };
      case "unknown":
        return { kind: "answered", send: [await record(CALL_ANSWERS.unknown(name))] };
      default:
        // Refused at its claim, or failed: said by the engine's stored refusal.
        return {
          kind: "answered",
          send: [await record(await this.callRefusedWords(tx, ask, name, state?.refusal))],
        };
    }
  }

  /**
   * The answer to a call refused at the YES or at its claim, by the engine's refusal. A pass's
   * call that no longer stands is said to be held off because the dealership replied when it
   * wrote in the thread after the call was recorded, by the same test dealerCallStands makes
   * (src/reaching/first-call.ts), and because of an update otherwise.
   */
  private async callRefusedWords(
    tx: Tx,
    ask: AskRow,
    name: string,
    refusal: string | null | undefined,
  ): Promise<string> {
    if (refusal !== "no_longer_stands") {
      return CALL_ANSWERS.refused(name, refusal);
    }
    return (await this.dealerRepliedSinceCall(tx, ask))
      ? CALL_ANSWERS.dealerReplied(name)
      : CALL_ANSWERS.changed(name);
  }

  /**
   * Whether the dealership wrote in the call's thread (an email, a Desk quote or a text) after the
   * call's row was recorded: the comparison dealerCallStands makes, read again here and not shared
   * with it, so the call's own check is unchanged. reach_asks.inbound_basis is kept for a text's
   * ask alone (reach_asks_inbound_basis_check), so a call's ask has no count to compare.
   */
  private async dealerRepliedSinceCall(tx: Tx, ask: AskRow): Promise<boolean> {
    if (!ask.callId || !ask.threadId) {
      return false;
    }
    const [call] = await tx
      .select({ createdAt: voiceCalls.createdAt })
      .from(voiceCalls)
      .where(and(eq(voiceCalls.id, ask.callId), eq(voiceCalls.customerId, ask.customerId)))
      .limit(1);
    if (!call) {
      return false;
    }
    const [emailed] = await tx
      .select({ id: dealerEmails.id })
      .from(dealerEmails)
      .where(
        and(
          eq(dealerEmails.customerId, ask.customerId),
          eq(dealerEmails.threadId, ask.threadId),
          eq(dealerEmails.direction, "in"),
          gt(dealerEmails.createdAt, call.createdAt),
        ),
      )
      .limit(1);
    if (emailed) {
      return true;
    }
    const [texted] = await tx
      .select({ id: dealerTexts.id })
      .from(dealerTexts)
      .where(
        and(
          eq(dealerTexts.customerId, ask.customerId),
          eq(dealerTexts.threadId, ask.threadId),
          eq(dealerTexts.direction, "in"),
          gt(dealerTexts.createdAt, call.createdAt),
        ),
      )
      .limit(1);
    return texted !== undefined;
  }

  private async nameOf(tx: Tx, ask: AskRow): Promise<string> {
    if (ask.threadId) {
      return (await threadNames(tx, ask.customerId, ask.threadId)).dealer;
    }
    if (ask.callId && this.deps.calls) {
      return (await this.deps.calls.stateOf(tx, ask.callId))?.name ?? "the business";
    }
    return "the business";
  }

  /** Expires a waiting ask whose question went REACH_APPROVAL_HOURS ago or more; says whether it did. */
  private async expiredNow(tx: Tx, ask: AskRow, question?: ActionRow): Promise<boolean> {
    const asked =
      question ??
      (ask.questionActionId
        ? await actionById(tx, ask.customerId, ask.questionActionId)
        : undefined);
    const now = this.deps.clock.now().getTime();
    // A question that never went, or ended unsent, waits no longer either.
    const dead = asked !== undefined && ["failed", "cancelled"].includes(asked.status);
    const past =
      asked?.status === "sent" &&
      asked.sentAt !== null &&
      now - asked.sentAt.getTime() >= this.approvalHours * 3_600_000;
    if (!dead && !past) {
      return false;
    }
    await this.settle(tx, ask, "expired", "the buyer did not answer the question in time");
    return true;
  }

  /** Moves a waiting ask out of waiting and withdraws what it waited to start. */
  private async settle(
    tx: Tx,
    ask: AskRow,
    state: "no" | "void" | "expired",
    reason: string,
  ): Promise<void> {
    await tx
      .update(reachAsks)
      .set({ state, settledAt: this.deps.clock.now() })
      .where(and(eq(reachAsks.id, ask.id), eq(reachAsks.state, "waiting")));
    if (ask.actionId) {
      await this.deps.outbox.cancelWaiting(tx, ask.actionId, reason);
    }
    if (ask.callId && this.deps.calls) {
      await this.deps.calls.withdraw(tx, {
        customerId: ask.customerId,
        callId: ask.callId,
        reason,
      });
    }
  }
}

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
