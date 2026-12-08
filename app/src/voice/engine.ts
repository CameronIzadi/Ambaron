// The voice engine (docs/voice.md): every call Ambaron places, to a repair shop for the shop-call
// port or to a dealer's sales line for a Buying Pass, goes through here and nowhere else.
//
// A call is a row of voice_calls, recorded once before it is placed and placed once, as an action
// is (AGENTS.md, rule 3): recorded "approved" or "awaiting_approval" (the customer's YES moves it),
// claimed "placing" in one owner transaction that asks every rule again, then one request to the
// provider outside any transaction, then "placed", "failed" or "unknown". An unknown call is never
// placed again. Its reports move it to "ended" with an outcome, once, and the outcome is handed to
// whoever asked for the call; what a crash left unhanded, housekeeping hands on.
//
// Before a call is recorded or placed, code asks, for every customer at once:
//   - the do-not-call list (phone_suppressions, channel "call"), by number and by business;
//   - what kind of line the number is (FCC 24-17: an artificial-voice call to a mobile needs the
//     called party's prior express consent, which a business's listed number does not give), so
//     only a landline, a toll-free number, and a VoIP number where VOICE_CALL_VOIP allows it, are
//     called; a number the lookup cannot place is not called;
//   - the caller's window and the business day (VOICE_CALL_START_HOUR to END_HOUR on CALL_TIME_ZONE);
//   - the caps: calls that reached the business in 24 hours, calls that reached no one, calls for
//     the customer, and what all calls of 24 hours cost.
// This file is owner-role code: the run role may read a customer's calls and write none.

import { and, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { DefiniteFailure } from "../channels/types.js";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer, lockKey } from "../db/queries.js";
import {
  type CallPurpose,
  phoneLines,
  phoneSuppressions,
  voiceCalls,
} from "../db/schema/reaching.js";
import { systemRun } from "../db/scope.js";
import { localParts } from "../dealers/open-thread.js";
import { phoneSuppressed } from "../reaching/numbers.js";
import type { CallBrief, CallPlacer, CallReport, LineLookup, LineType } from "./provider.js";

/** The clock the business day is read on. Ambaron's first market is Florida (docs/voice.md). */
export const CALL_TIME_ZONE = "America/New_York";

/**
 * VOICE_LINE_LOOKUP_FRESH_HOURS's default: the oldest line-type reading a call is placed on. A
 * number ported from a landline to a mobile after the reading is then called within 15 days of its
 * porting, the safe harbor of 47 CFR 64.1200(a)(1)(iv).
 */
export const LINE_LOOKUP_FRESH_HOURS_DEFAULT = 24;

/**
 * VOICE_CENTS_PER_MINUTE_CEILING's default: what a minute of a call is counted at while no report
 * has said what it cost. Retell's pricing page (retellai.com/pricing, read 2026-12-08) heads its
 * prices "$0.07-$0.31 / min for AI Voice Agents". Its dearest voices and fast tiers of a model cost
 * more than that: an agent set up with one needs the setting raised.
 */
export const CENTS_PER_MINUTE_CEILING_DEFAULT = 31;

/**
 * How long after its claim a call placed or of unknown outcome waits for a report before its
 * outcome is handed on as failed. A call lasts at most VOICE_MAX_CALL_SECONDS, so two hours is well
 * past any report the provider sends for it.
 */
export const UNKNOWN_CALL_SETTLE_HOURS = 2;

/**
 * How long a call may stay "placing" before housekeeping marks it unknown: past the request's own
 * deadline (55 seconds for Retell), so only a worker that crashed or stalled between its claim and
 * the provider's answer leaves one. An unknown call is never placed again.
 */
export const PLACING_STALE_MINUTES = 5;

/** Why code would not place a call: the shop-call port's own list, and a pass's call's own. */
export type CallRefusal =
  | "do_not_call"
  | "mobile_number"
  | "outside_window"
  | "cap_reached"
  | "not_configured"
  /** A pass's call whose thread, pass, dealer or number changed since the buyer was asked. */
  | "no_longer_stands";

/** What came of a call, as code read it from the provider's reports. Stored on the row. */
export type CallOutcome =
  | { kind: "quoted"; amountCents: number | null; summary: string; transcriptId: string | null }
  | { kind: "booked"; when: string; summary: string; transcriptId: string | null }
  | {
      kind: "confirmed";
      carAvailable: boolean | null;
      writtenQuoteAgreed: boolean | null;
      summary: string;
      transcriptId: string | null;
    }
  | {
      kind:
        | "no_answer"
        | "voicemail"
        | "busy"
        | "wrong_number"
        | "closed"
        | "refused_ai"
        | "asked_not_to_call";
      transcriptId: string | null;
    }
  | { kind: "failed"; cause: string };

export interface VoiceSettings {
  callVoip: boolean;
  perBusinessPerDay: number;
  unreachedPerBusinessPerDay: number;
  perCustomerPerDay: number;
  dailySpendCents: number;
  maxCallSeconds: number;
  startHour: number;
  endHour: number;
  /** VOICE_LINE_LOOKUP_FRESH_HOURS: the oldest line-type reading a call is placed on. */
  lineFreshHours: number;
  /** VOICE_CENTS_PER_MINUTE_CEILING: a call on its way is counted at this a minute, at its longest. */
  centsPerMinuteCeiling: number;
}

/** A call as the check of a pass's call reads it: whom it is for, about and to, and since when. */
export interface StandingCall {
  id: string;
  customerId: string;
  threadId: string | null;
  /** The dealer's id on Ambaron's list. */
  partyRef: string;
  phone: string;
  /** When the call was recorded, just before the buyer's question was made from it. */
  createdAt: Date;
}

/**
 * Whether a pass's call to a dealer still stands, asked in the owner transaction of the buyer's
 * YES and of the call's claim, under the buyer's lock and the number's. It may take the dealer's
 * locks (src/dealers/locks.ts), and the engine takes nothing after them but the spend's own. The
 * app wires dealerCallStands (src/reaching/first-call.ts).
 */
export type DealerCallCheck = (tx: Tx, call: StandingCall) => Promise<boolean>;

/** The call as recorded, handed to whoever asked for it with its outcome. */
export interface CallRecord {
  id: string;
  customerId: string;
  callKey: string;
  purpose: CallPurpose;
  partyKind: "shop" | "dealer";
  partyRef: string;
  threadId: string | null;
  status: string;
  providerCallId: string | null;
}

export interface VoiceEngineDeps {
  db: Db;
  clock: Clock;
  /** Absent while VOICE is off: every call is refused "not_configured". */
  placer?: CallPlacer | undefined;
  /** Absent while LINE_LOOKUP is off: every call is refused "not_configured". */
  lookup?: LineLookup | undefined;
  settings: VoiceSettings;
  /**
   * Asked of every call to a dealer at the YES and at the claim. Absent: every such call is
   * refused "no_longer_stands" there, since nothing can say it stands.
   */
  dealerCallStands?: DealerCallCheck | undefined;
  /**
   * Hands a call's outcome to whoever asked for it: the shop-call port's results, or the buyer's
   * news for a Buying Pass's call. Called after the outcome is committed; when it throws, the
   * outcome stays unhanded and housekeeping hands it on again. Must be idempotent by call.
   */
  deliver?: ((call: CallRecord, outcome: CallOutcome) => Promise<void>) | undefined;
}

export interface CallRequest {
  customerId: string;
  /** The caller's own key: the port's callId, or code's key for a pass's call. */
  callKey: string;
  purpose: CallPurpose;
  party: { kind: "shop" | "dealer"; ref: string };
  threadId?: string | undefined;
  /** The business's own published number, in E.164: one code confirmed, never a model's. */
  phone: string;
  brief: CallBrief;
  window: { notBefore: Date; notAfter: Date };
  /** True when the customer already approved it (the shop-call port); false waits for their YES. */
  approved: boolean;
}

/** The call as stored: what the customer is shown is read from this, never from the request. */
export interface StoredCall {
  phone: string;
  brief: CallBrief;
}

export type RecordAnswer =
  | {
      recorded: true;
      callId: string;
      status: "approved" | "awaiting_approval";
      again: boolean;
      call: StoredCall;
    }
  | { recorded: false; refusal: CallRefusal; callId: string | undefined };

export class VoiceEngine {
  constructor(private readonly deps: VoiceEngineDeps) {}

  /** Whether calls can be placed at all: a provider and a line lookup are both connected. */
  get on(): boolean {
    return this.deps.placer !== undefined && this.deps.lookup !== undefined;
  }

  /**
   * Records a call once by its key, after the line-type lookup (outside any transaction) and, under
   * the customer's and the number's locks, the do-not-call list, the window and the caps. A
   * refusal is recorded too, so the same key answers the same. Places nothing.
   */
  async record(request: CallRequest): Promise<RecordAnswer> {
    const earlier = await this.byKey(request.callKey);
    if (earlier) {
      // What was stored the first time, never this request's: a retry made after the business's
      // number changed shows the customer the number the call dials (docs/voice.md, rule 1).
      const call = { phone: earlier.phone, brief: earlier.brief as unknown as CallBrief };
      return earlier.status === "refused"
        ? {
            recorded: false,
            refusal: (earlier.refusal ?? "not_configured") as CallRefusal,
            callId: earlier.id,
          }
        : earlier.status === "approved" || earlier.status === "awaiting_approval"
          ? { recorded: true, callId: earlier.id, status: earlier.status, again: true, call }
          : { recorded: true, callId: earlier.id, status: "approved", again: true, call };
    }
    const line = this.on ? await this.lineOf(request.phone) : undefined;
    return systemRun(this.deps.db, async (tx) => {
      await this.lockFor(tx, request.customerId, request.phone);
      const refusal = !this.on
        ? "not_configured"
        : !this.callable(line)
          ? "mobile_number"
          : await this.refusalNow(tx, {
              customerId: request.customerId,
              phone: request.phone,
              party: request.party,
              window: request.window,
              except: undefined,
              forHours: false,
            });
      const waiting: "approved" | "awaiting_approval" = request.approved
        ? "approved"
        : "awaiting_approval";
      const status = refusal ? ("refused" as const) : waiting;
      const [row] = await tx
        .insert(voiceCalls)
        .values({
          customerId: request.customerId,
          callKey: request.callKey,
          purpose: request.purpose,
          partyKind: request.party.kind,
          partyRef: request.party.ref,
          threadId: request.threadId ?? null,
          phone: request.phone,
          status,
          refusal: refusal ?? null,
          brief: request.brief as unknown as Record<string, unknown>,
          notBefore: request.window.notBefore,
          notAfter: request.window.notAfter,
          createdAt: this.deps.clock.now(),
          approvedAt: status === "approved" ? this.deps.clock.now() : null,
        })
        .onConflictDoNothing({ target: voiceCalls.callKey })
        .returning({ id: voiceCalls.id, phone: voiceCalls.phone, brief: voiceCalls.brief });
      if (!row) {
        throw new Error("a call with this key was recorded at the same moment; ask again");
      }
      return refusal
        ? { recorded: false, refusal, callId: row.id }
        : {
            recorded: true,
            callId: row.id,
            status: waiting,
            again: false,
            call: { phone: row.phone, brief: row.brief as unknown as CallBrief },
          };
    });
  }

  /**
   * The customer's YES, inside the owner transaction that records it (src/reaching/asks.ts), which
   * holds the customer's lock: moves a waiting call to approved after asking, under the number's
   * lock, whether a pass's call still stands (dealerCallStands), the do-not-call list and the caps
   * again.
   */
  async approve(
    tx: Tx,
    input: { customerId: string; callId: string },
  ): Promise<{ approved: true } | { approved: false; refusal?: CallRefusal }> {
    const seen = await this.row(tx, input.callId);
    if (!seen || seen.customerId !== input.customerId || seen.status !== "awaiting_approval") {
      return { approved: false };
    }
    await lockKey(tx, phoneLockKey(seen.phone));
    const call = await this.row(tx, input.callId, { forUpdate: true });
    if (call?.status !== "awaiting_approval") {
      return { approved: false };
    }
    const refusal = !this.on
      ? "not_configured"
      : !(await this.stillStands(tx, call))
        ? "no_longer_stands"
        : await this.refusalNow(tx, {
            customerId: call.customerId,
            phone: call.phone,
            party: { kind: call.partyKind, ref: call.partyRef },
            window: { notBefore: call.notBefore, notAfter: call.notAfter },
            except: call.id,
            forHours: false,
          });
    if (refusal) {
      await tx
        .update(voiceCalls)
        .set({ status: "refused", refusal })
        .where(and(eq(voiceCalls.id, call.id), eq(voiceCalls.status, "awaiting_approval")));
      return { approved: false, refusal };
    }
    const moved = await tx
      .update(voiceCalls)
      .set({ status: "approved", approvedAt: this.deps.clock.now() })
      .where(and(eq(voiceCalls.id, call.id), eq(voiceCalls.status, "awaiting_approval")))
      .returning({ id: voiceCalls.id });
    return moved.length > 0 ? { approved: true } : { approved: false };
  }

  /** A waiting call the customer said NO to, or whose question lapsed: failed, never placed. */
  async withdraw(
    tx: Tx,
    input: { customerId: string; callId: string; reason: string },
  ): Promise<void> {
    await tx
      .update(voiceCalls)
      .set({ status: "failed", error: input.reason.slice(0, 500) })
      .where(
        and(
          eq(voiceCalls.id, input.callId),
          eq(voiceCalls.customerId, input.customerId),
          eq(voiceCalls.status, "awaiting_approval"),
        ),
      );
  }

  /** A call's status, its refusal when it was refused, and its business's name, for the customer's answer. */
  async stateOf(
    tx: Tx,
    callId: string,
  ): Promise<{ status: string; refusal: string | null; name: string } | undefined> {
    const call = await this.row(tx, callId);
    if (!call) {
      return undefined;
    }
    const brief = call.brief as { businessName?: unknown };
    return {
      status: call.status,
      refusal: call.refusal,
      name: typeof brief.businessName === "string" ? brief.businessName : "the business",
    };
  }

  /**
   * Places an approved call once: claims it in one owner transaction that asks every rule again
   * (the business day too), then makes one request outside it. A call that may not go yet (before
   * its window or outside the business day) stays approved for housekeeping; one that may never go
   * is refused and its refusal handed on. Answers what became of it.
   *
   * The claim (docs/voice.md, rule 6): the number's line type is looked up again first, outside any
   * transaction, when the stored reading is older than VOICE_LINE_LOOKUP_FRESH_HOURS or another
   * provider's; then, under the customer's lock, the number's, a pass's call's dealer's (taken by
   * dealerCallStands) and the spend's, which every claim shares, the row is read again and every
   * rule asked of it, and it is moved to "placing" by an update that names "approved". Only the
   * worker whose update returned the row goes on, so two workers never place one call.
   */
  async place(
    callId: string,
  ): Promise<"placed" | "waiting" | "refused" | "failed" | "unknown" | "not_ours"> {
    const placer = this.deps.placer;
    // A first look, outside any lock, at what never changes on a call (its customer and number)
    // and whether it is due: nothing is decided from it.
    const seen = await systemRun(this.deps.db, (tx) => this.row(tx, callId));
    if (seen?.status !== "approved") {
      return "not_ours";
    }
    if (!this.due(seen, this.deps.clock.now())) {
      return "waiting";
    }
    if (this.on) {
      // Stored for the claim to read; a lookup that fails stores nothing, and the claim refuses.
      await this.lineOf(seen.phone);
    }
    const claimed = await systemRun(this.deps.db, async (tx) => {
      await this.lockFor(tx, seen.customerId, seen.phone);
      const call = await this.row(tx, callId, { forUpdate: true });
      if (call?.status !== "approved") {
        return { kind: "not_ours" as const };
      }
      const now = this.deps.clock.now();
      if (!this.due(call, now)) {
        return { kind: "waiting" as const };
      }
      const line = await this.storedLine(tx, call.phone);
      let refusal: CallRefusal | undefined;
      if (!placer || !this.deps.lookup) {
        refusal = "not_configured";
      } else if (!this.callable(line)) {
        refusal = "mobile_number";
      } else if (!(await this.stillStands(tx, call))) {
        refusal = "no_longer_stands";
      } else {
        // The day's spend is read and this call's longest cost reserved under one lock that
        // every claim takes, last: two claims for different customers and numbers take turns.
        await lockKey(tx, SPEND_LOCK_KEY);
        refusal = await this.refusalNow(tx, {
          customerId: call.customerId,
          phone: call.phone,
          party: { kind: call.partyKind, ref: call.partyRef },
          window: { notBefore: call.notBefore, notAfter: call.notAfter },
          except: call.id,
          forHours: true,
        });
      }
      if (refusal) {
        const [moved] = await tx
          .update(voiceCalls)
          .set({ status: "refused", refusal })
          .where(and(eq(voiceCalls.id, call.id), eq(voiceCalls.status, "approved")))
          .returning({ id: voiceCalls.id });
        return moved
          ? { kind: "refused" as const, call: { ...call, status: "refused" }, refusal }
          : { kind: "not_ours" as const };
      }
      const [moved] = await tx
        .update(voiceCalls)
        .set({ status: "placing", provider: placer?.name ?? null, claimedAt: now })
        .where(and(eq(voiceCalls.id, call.id), eq(voiceCalls.status, "approved")))
        .returning({ id: voiceCalls.id });
      return moved ? { kind: "claimed" as const, call } : { kind: "not_ours" as const };
    });
    if (claimed.kind === "not_ours" || claimed.kind === "waiting") {
      return claimed.kind;
    }
    if (claimed.kind === "refused") {
      await this.handOn(claimed.call, { kind: "failed", cause: `refused: ${claimed.refusal}` });
      return "refused";
    }
    const call = claimed.call;
    try {
      const placed = await (placer as CallPlacer).place({
        callKey: call.callKey,
        to: call.phone,
        brief: call.brief as unknown as CallBrief,
        maxSeconds: this.deps.settings.maxCallSeconds,
      });
      await systemRun(this.deps.db, (tx) =>
        tx
          .update(voiceCalls)
          .set({
            status: "placed",
            providerCallId: placed.providerCallId,
            placedAt: this.deps.clock.now(),
          })
          .where(and(eq(voiceCalls.id, call.id), eq(voiceCalls.status, "placing"))),
      );
      return "placed";
    } catch (error) {
      if (error instanceof DefiniteFailure) {
        const outcome: CallOutcome = { kind: "failed", cause: "the provider refused the call" };
        const failed = await systemRun(this.deps.db, (tx) =>
          tx
            .update(voiceCalls)
            .set({
              status: "failed",
              outcomeKind: "failed",
              outcome,
              error: fixedError(error),
              endedAt: this.deps.clock.now(),
            })
            .where(and(eq(voiceCalls.id, call.id), eq(voiceCalls.status, "placing")))
            .returning({ id: voiceCalls.id }),
        );
        // Housekeeping may have marked a stalled claim unknown meanwhile: then that row's own
        // settling hands it on, and nothing is handed on from here.
        if (failed.length > 0) {
          await this.handOn({ ...call, status: "failed" }, outcome);
        }
        return "failed";
      }
      // Not known whether the call was placed: never placed again. Its reports, if it was, still
      // find it by its key; settleUnknown hands on "failed" if none comes.
      await systemRun(this.deps.db, (tx) =>
        tx
          .update(voiceCalls)
          .set({ status: "unknown", error: "the provider's answer never came" })
          .where(and(eq(voiceCalls.id, call.id), eq(voiceCalls.status, "placing"))),
      );
      return "unknown";
    }
  }

  /**
   * One verified report about a call, applied by the call's own state: a report that repeats, or
   * comes for a call that already has its outcome, changes nothing of the call. The outcome is set
   * once, from the ended report when nobody answered or the business asked not to be called, else
   * from the analysis. A business that asked not to be called is put on the do-not-call list for
   * every customer in the same transaction; a wrong number takes that number off for calls.
   *
   * A report is applied only to a call that went to the provider ("placing", "placed" or
   * "unknown") and whose stored provider id is unset or the report's own: the signature says the
   * provider sent it, not which of our calls it is about. One that comes for a call already ended,
   * refused or failed (the provider sends its reports "in order, but is not blocking", so an
   * analysis can come before its ended report) changes nothing of it, but a stop the business asked
   * for in it is still put on the do-not-call list.
   */
  async report(report: CallReport): Promise<void> {
    const settled = await systemRun(this.deps.db, async (tx) => {
      // Our own key first, which the provider echoes back; else the provider's id for the call,
      // only together with which provider it is.
      const [call] = await tx
        .select()
        .from(voiceCalls)
        .where(
          report.callKey !== null
            ? eq(voiceCalls.callKey, report.callKey)
            : and(
                eq(voiceCalls.provider, this.deps.placer?.name ?? ""),
                eq(voiceCalls.providerCallId, report.providerCallId),
              ),
        )
        .limit(1)
        .for("update");
      if (
        !call ||
        (call.providerCallId !== null && call.providerCallId !== report.providerCallId)
      ) {
        // Not one of our calls, or another call of the provider's under this call's key: nothing
        // of it is applied to this row, nor read as a stop of this row's number.
        return undefined;
      }
      if (call.status === "ended" || call.status === "refused" || call.status === "failed") {
        if (asksNotToBeCalled(report)) {
          await addCallStop(tx, {
            phone: call.phone,
            party: { kind: call.partyKind, ref: call.partyRef },
            reason: "asked_not_to_call",
            sourceRef: report.providerCallId,
          });
        }
        return undefined;
      }
      if (call.status !== "placing" && call.status !== "placed" && call.status !== "unknown") {
        // Waiting for approval, or approved and not yet claimed: no report can be about it.
        return undefined;
      }
      const stageSeq = report.stage === "started" ? 1 : report.stage === "ended" ? 2 : 3;
      const now = this.deps.clock.now();
      const facts = {
        // A call whose request's answer was lost is known now by its key.
        status:
          call.status === "unknown" || call.status === "placing" ? ("placed" as const) : undefined,
        providerCallId: call.providerCallId ?? report.providerCallId,
        provider: call.provider ?? this.deps.placer?.name ?? "unknown",
        reportSeq: Math.max(call.reportSeq, stageSeq),
        ...(report.stage === "started"
          ? {}
          : {
              connected: report.connected,
              durationSeconds: report.durationSeconds,
              costCents: report.costCents,
            }),
      };
      const outcome = report.stage === "started" ? undefined : outcomeOf(call.purpose, report);
      if (!outcome) {
        await tx
          .update(voiceCalls)
          .set({ ...facts, status: facts.status ?? call.status })
          .where(eq(voiceCalls.id, call.id));
        return undefined;
      }
      await tx
        .update(voiceCalls)
        .set({
          ...facts,
          status: "ended",
          outcomeKind: outcome.kind,
          outcome,
          endedAt: now,
        })
        .where(eq(voiceCalls.id, call.id));
      if (outcome.kind === "asked_not_to_call" || outcome.kind === "refused_ai") {
        // Every customer's calls to this business stop: by the business, and by the number.
        await addCallStop(tx, {
          phone: call.phone,
          party: { kind: call.partyKind, ref: call.partyRef },
          reason: "asked_not_to_call",
          sourceRef: facts.providerCallId,
        });
      } else if (outcome.kind === "wrong_number") {
        await addCallStop(tx, {
          phone: call.phone,
          party: undefined,
          reason: "wrong_number",
          sourceRef: facts.providerCallId,
        });
      }
      return { call: { ...call, status: "ended" }, outcome };
    });
    if (settled) {
      await this.handOn(settled.call, settled.outcome);
    }
  }

  /**
   * Housekeeping: places approved calls whose time has come (at most `limit`), marks unknown a
   * call a crash or a stall left "placing", ends a call placed or unknown that no report has
   * settled, and hands on outcomes a failure left unhanded. Each step asks the rules again;
   * nothing is placed twice, and an unknown call is never placed again.
   */
  async housekeeping(limit = 10): Promise<{ placed: number; handed: number; settled: number }> {
    const now = this.deps.clock.now();
    const due = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ id: voiceCalls.id })
        .from(voiceCalls)
        .where(and(eq(voiceCalls.status, "approved"), lt(voiceCalls.notBefore, now)))
        .orderBy(voiceCalls.approvedAt)
        .limit(limit),
    );
    let placed = 0;
    for (const call of due) {
      if ((await this.place(call.id)) === "placed") {
        placed += 1;
      }
    }
    // A claim whose worker crashed or stalled before the provider's answer was recorded: not known
    // whether the call was placed, so it is never placed again, and its reports still find it.
    const stalled = new Date(now.getTime() - PLACING_STALE_MINUTES * 60_000);
    await systemRun(this.deps.db, (tx) =>
      tx
        .update(voiceCalls)
        .set({
          status: "unknown",
          error: "the claim's worker never recorded the provider's answer",
        })
        .where(and(eq(voiceCalls.status, "placing"), lt(voiceCalls.claimedAt, stalled))),
    );
    // Placed, or unknown, and no report has settled it, counted from its claim.
    const stale = new Date(now.getTime() - UNKNOWN_CALL_SETTLE_HOURS * 3_600_000);
    const unknown = await systemRun(this.deps.db, async (tx) => [
      ...(await tx
        .update(voiceCalls)
        .set({
          status: "ended",
          outcomeKind: "failed",
          outcome: { kind: "failed", cause: "not known whether the call was placed" },
          endedAt: now,
        })
        .where(and(eq(voiceCalls.status, "unknown"), lt(voiceCalls.claimedAt, stale)))
        .returning({ id: voiceCalls.id })),
      ...(await tx
        .update(voiceCalls)
        .set({
          status: "ended",
          outcomeKind: "failed",
          outcome: { kind: "failed", cause: "no report of the call came" },
          endedAt: now,
        })
        .where(and(eq(voiceCalls.status, "placed"), lt(voiceCalls.claimedAt, stale)))
        .returning({ id: voiceCalls.id })),
    ]);
    const owed = await systemRun(this.deps.db, (tx) =>
      tx
        .select()
        .from(voiceCalls)
        .where(
          and(
            inArray(voiceCalls.status, ["ended", "failed", "refused"]),
            isNull(voiceCalls.outcomeDeliveredAt),
          ),
        )
        .orderBy(voiceCalls.createdAt)
        .limit(limit * 5),
    );
    let handed = 0;
    for (const call of owed) {
      const outcome =
        (call.outcome as CallOutcome | null) ??
        ({
          kind: "failed",
          cause: call.refusal ? `refused: ${call.refusal}` : "withdrawn",
        } as const);
      if (await this.handOn(call, outcome)) {
        handed += 1;
      }
    }
    return { placed, handed, settled: unknown.length };
  }

  /** Hands an outcome on once and marks it handed. False when the receiver threw: tried again later. */
  private async handOn(call: CallRecord, outcome: CallOutcome): Promise<boolean> {
    try {
      await this.deps.deliver?.(call, outcome);
    } catch {
      console.error("voice: a call's outcome could not be handed on, and housekeeping tries again");
      return false;
    }
    await systemRun(this.deps.db, (tx) =>
      tx
        .update(voiceCalls)
        .set({ outcomeDeliveredAt: this.deps.clock.now() })
        .where(and(eq(voiceCalls.id, call.id), isNull(voiceCalls.outcomeDeliveredAt))),
    );
    return true;
  }

  /**
   * Whether a call may be placed now by its window and the business day: from its notBefore, and
   * inside the business day until its notAfter (after which the claim refuses it outside_window).
   */
  private due(call: { notBefore: Date; notAfter: Date }, now: Date): boolean {
    return (
      now.getTime() >= call.notBefore.getTime() &&
      (now.getTime() >= call.notAfter.getTime() || this.inBusinessDay(now))
    );
  }

  /** A shop's call stands as recorded; a pass's call only while dealerCallStands says so. */
  private async stillStands(tx: Tx, call: typeof voiceCalls.$inferSelect): Promise<boolean> {
    if (call.partyKind !== "dealer") {
      return true;
    }
    const check = this.deps.dealerCallStands;
    return check
      ? check(tx, {
          id: call.id,
          customerId: call.customerId,
          threadId: call.threadId,
          partyRef: call.partyRef,
          phone: call.phone,
          createdAt: call.createdAt,
        })
      : false;
  }

  /**
   * The line type, from the stored reading while it is fresh and the configured lookup's, else
   * one lookup, stored. "unknown" on any failure. Never inside a transaction.
   */
  private async lineOf(phone: string): Promise<LineType> {
    const stored = await systemRun(this.deps.db, (tx) => this.storedLine(tx, phone));
    if (stored !== undefined) {
      return stored;
    }
    const lookup = this.deps.lookup;
    if (!lookup) {
      return "unknown";
    }
    let found: LineType;
    try {
      found = await lookup.lineType(phone);
    } catch {
      // Not known, so not called; nothing is stored, so the next ask looks again.
      console.warn("voice: a number's line type could not be looked up");
      return "unknown";
    }
    const checkedAt = this.deps.clock.now();
    await systemRun(this.deps.db, (tx) =>
      tx
        .insert(phoneLines)
        .values({ phone, lineType: found, provider: lookup.name, checkedAt })
        .onConflictDoUpdate({
          target: phoneLines.phone,
          set: { lineType: found, provider: lookup.name, checkedAt },
        }),
    );
    return found;
  }

  /**
   * The stored reading of a number's line type, only when the lookup now configured made it and it
   * is at most VOICE_LINE_LOOKUP_FRESH_HOURS old: a reading of another provider's (a stand-in's
   * carried into a live database) or an older one is no reading. A landline ported to a mobile
   * since is then called inside the 15 days of 47 CFR 64.1200(a)(1)(iv).
   */
  private async storedLine(tx: Tx, phone: string): Promise<LineType | undefined> {
    const lookup = this.deps.lookup;
    if (!lookup) {
      return undefined;
    }
    const fresh = new Date(
      this.deps.clock.now().getTime() - this.deps.settings.lineFreshHours * 3_600_000,
    );
    const [row] = await tx
      .select({ lineType: phoneLines.lineType })
      .from(phoneLines)
      .where(
        and(
          eq(phoneLines.phone, phone),
          eq(phoneLines.provider, lookup.name),
          gte(phoneLines.checkedAt, fresh),
        ),
      )
      .limit(1);
    return row?.lineType;
  }

  private callable(line: LineType | undefined): boolean {
    return (
      line === "landline" ||
      line === "toll_free" ||
      (line === "voip" && this.deps.settings.callVoip)
    );
  }

  private inBusinessDay(at: Date): boolean {
    const { msOfDay } = localParts(at, CALL_TIME_ZONE);
    const { startHour, endHour } = this.deps.settings;
    return msOfDay >= startHour * 3_600_000 && msOfDay < endHour * 3_600_000;
  }

  /** The first rule that stops the call now, or undefined. Under the customer's and the number's locks. */
  private async refusalNow(
    tx: Tx,
    input: {
      customerId: string;
      phone: string;
      party: { kind: "shop" | "dealer"; ref: string };
      window: { notBefore: Date; notAfter: Date };
      except: string | undefined;
      forHours: boolean;
    },
  ): Promise<CallRefusal | undefined> {
    const now = this.deps.clock.now();
    if (await phoneSuppressed(tx, { channel: "call", phone: input.phone, party: input.party })) {
      return "do_not_call";
    }
    if (
      input.window.notBefore.getTime() >= input.window.notAfter.getTime() ||
      now.getTime() >= input.window.notAfter.getTime()
    ) {
      return "outside_window";
    }
    const dayAgo = new Date(now.getTime() - 86_400_000);
    const others = input.except ? sql`${voiceCalls.id} <> ${input.except}` : sql`true`;
    // A call approved and not yet claimed may go at any moment, so it counts now, whenever it was
    // recorded; one on its way, placed or ended counts for 24 hours from its claim, never from its
    // creation (a call recorded yesterday and placed today is today's). A waiting or refused one
    // costs nothing and reaches nobody.
    const counted = or(
      eq(voiceCalls.status, "approved"),
      and(
        inArray(voiceCalls.status, ["placing", "placed", "unknown", "ended"]),
        gte(voiceCalls.claimedAt, dayAgo),
      ),
    );
    const [business] = await tx
      .select({
        reached: sql<number>`count(*) filter (where ${voiceCalls.outcomeKind} is null or ${voiceCalls.outcomeKind} not in ('no_answer', 'busy', 'voicemail', 'failed'))`,
        unreached: sql<number>`count(*) filter (where ${voiceCalls.outcomeKind} in ('no_answer', 'busy', 'voicemail', 'failed'))`,
      })
      .from(voiceCalls)
      .where(
        and(
          counted,
          others,
          or(
            and(
              eq(voiceCalls.partyKind, input.party.kind),
              eq(voiceCalls.partyRef, input.party.ref),
            ),
            eq(voiceCalls.phone, input.phone),
          ),
        ),
      );
    if (Number(business?.reached ?? 0) >= this.deps.settings.perBusinessPerDay) {
      return "cap_reached";
    }
    if (Number(business?.unreached ?? 0) >= this.deps.settings.unreachedPerBusinessPerDay) {
      return "cap_reached";
    }
    const [customer] = await tx
      .select({ n: sql<number>`count(*)` })
      .from(voiceCalls)
      .where(and(counted, others, eq(voiceCalls.customerId, input.customerId)));
    if (Number(customer?.n ?? 0) >= this.deps.settings.perCustomerPerDay) {
      return "cap_reached";
    }
    // What every call claimed in 24 hours cost, with a call on its way counted at its longest. At
    // a claim (forHours) this is read under SPEND_LOCK_KEY, which every claim takes, and the call
    // itself is reserved at its longest: the day's cap is never overshot by two claims at once.
    const longest = maxCostCents(
      this.deps.settings.maxCallSeconds,
      this.deps.settings.centsPerMinuteCeiling,
    );
    const [spend] = await tx
      .select({
        cents: sql<number>`coalesce(sum(coalesce(${voiceCalls.costCents}, case when ${voiceCalls.status} in ('placing', 'placed', 'unknown') then ${longest} else 0 end)), 0)`,
      })
      .from(voiceCalls)
      .where(
        and(
          gte(voiceCalls.claimedAt, dayAgo),
          inArray(voiceCalls.status, ["placing", "placed", "unknown", "ended", "failed"]),
        ),
      );
    if (
      Number(spend?.cents ?? 0) + (input.forHours ? longest : 0) >
      this.deps.settings.dailySpendCents
    ) {
      return "cap_reached";
    }
    return undefined;
  }

  private async lockFor(tx: Tx, customerId: string, phone: string): Promise<void> {
    await lockCustomer(tx, customerId);
    await lockKey(tx, phoneLockKey(phone));
  }

  private async row(tx: Tx, callId: string, options: { forUpdate?: boolean } = {}) {
    const query = tx.select().from(voiceCalls).where(eq(voiceCalls.id, callId)).limit(1);
    const [call] = options.forUpdate ? await query.for("update") : await query;
    return call;
  }

  private async byKey(callKey: string) {
    return systemRun(this.deps.db, async (tx) => {
      const [call] = await tx
        .select()
        .from(voiceCalls)
        .where(eq(voiceCalls.callKey, callKey))
        .limit(1);
      return call;
    });
  }
}

/** Calls to one number take turns, for every customer: the caps count calls to the business. */
function phoneLockKey(phone: string): string {
  return `voice:${phone}`;
}

/**
 * The one lock every claim takes, last, to read the day's spend and reserve its call's longest
 * cost: the spend is every customer's, so a claim's own locks cannot hold it.
 */
export const SPEND_LOCK_KEY = "voice:spend";

/**
 * A call's longest cost at the per-minute ceiling, rounded up: what a call on its way is counted at
 * until its report says what it cost (docs/voice.md, "Costs").
 */
export function maxCostCents(maxSeconds: number, centsPerMinute: number): number {
  return Math.ceil((maxSeconds / 60) * centsPerMinute);
}

/** A provider's refusal in fixed words, with nothing of its own text. */
function fixedError(error: DefiniteFailure): string {
  return error.accountRefused
    ? "the provider refused for the whole account"
    : "the provider refused the call";
}

/** Puts a number, and a business when given, on the do-not-call list for every customer. */
async function addCallStop(
  tx: Tx,
  input: {
    phone: string;
    party: { kind: "shop" | "dealer"; ref: string } | undefined;
    reason: "asked_not_to_call" | "wrong_number";
    sourceRef: string;
  },
): Promise<void> {
  // A number or a business already on the list stays as it was: a late report repeats a stop.
  await tx
    .insert(phoneSuppressions)
    .values({
      scope: "phone",
      channel: "call",
      phone: input.phone,
      reason: input.reason,
      sourceRef: input.sourceRef,
    })
    .onConflictDoNothing();
  if (input.party) {
    await tx
      .insert(phoneSuppressions)
      .values({
        scope: "party",
        channel: "call",
        partyKind: input.party.kind,
        partyRef: input.party.ref,
        reason: input.reason,
        sourceRef: input.sourceRef,
      })
      .onConflictDoNothing();
  }
}

/** Whether a report says the business asked not to be called again, or not to take an AI's call. */
function asksNotToBeCalled(report: CallReport): boolean {
  return (
    report.ending === "asked_not_to_call" ||
    report.analysis?.askedNotToCall === true ||
    report.analysis?.refusedAi === true
  );
}

/**
 * The outcome a report settles, or undefined while it waits for the analysis. Read in this order:
 * a stop, then a refusal of an AI, a wrong number and a closed business, then what was said.
 */
export function outcomeOf(purpose: CallPurpose, report: CallReport): CallOutcome | undefined {
  const transcriptId = report.transcriptId;
  if (report.stage === "ended") {
    switch (report.ending) {
      case "no_answer":
        return { kind: "no_answer", transcriptId };
      case "busy":
        return { kind: "busy", transcriptId };
      case "voicemail":
        return { kind: "voicemail", transcriptId };
      case "asked_not_to_call":
        return { kind: "asked_not_to_call", transcriptId };
      case "failed":
        return { kind: "failed", cause: "the call did not connect" };
      case "provider_error":
        return { kind: "failed", cause: "the provider failed during the call" };
      default:
        // Answered, or a phone menu: what was said is in the analysis.
        return undefined;
    }
  }
  if (report.stage !== "analyzed") {
    return undefined;
  }
  const analysis = report.analysis;
  // The ending first: an analysis that comes before its ended report, with no reading or one that
  // could not be read, still says the business asked not to be called.
  if (report.ending === "asked_not_to_call" || analysis?.askedNotToCall) {
    return { kind: "asked_not_to_call", transcriptId };
  }
  if (!analysis) {
    return report.ending === "phone_menu"
      ? { kind: "no_answer", transcriptId }
      : { kind: "failed", cause: "the call's analysis was empty" };
  }
  if (analysis.refusedAi) {
    return { kind: "refused_ai", transcriptId };
  }
  if (analysis.wrongNumber) {
    return { kind: "wrong_number", transcriptId };
  }
  if (analysis.closed) {
    return { kind: "closed", transcriptId };
  }
  if (report.ending === "voicemail") {
    return { kind: "voicemail", transcriptId };
  }
  if (report.ending === "phone_menu") {
    // A menu it could not get through: nobody was reached.
    return { kind: "no_answer", transcriptId };
  }
  const summary = analysis.summary;
  if (purpose === "dealer_car_and_quote" || purpose === "confirm_open") {
    return {
      kind: "confirmed",
      carAvailable: analysis.carAvailable,
      writtenQuoteAgreed: analysis.writtenQuoteAgreed,
      summary,
      transcriptId,
    };
  }
  if (purpose === "book" && analysis.bookedFor) {
    return { kind: "booked", when: analysis.bookedFor, summary, transcriptId };
  }
  return { kind: "quoted", amountCents: analysis.quotedCents, summary, transcriptId };
}
