// Housekeeping's sending step of the Buying Pass (docs/dealers.md, "Sending the first emails" and
// "Following up and no reply"): it finishes what a crash left of a release, then records and sends
// the first emails of the plans the buyer approved by their tap, then the follow-ups, and then marks
// "no reply" on a thread whose dealer never answered. Code alone: no model is asked, and every word
// a dealer reads is code's fixed words (src/dealers/outreach-wording.ts), the first email copied
// byte for byte from the approved action.
//
// What waits, waits in the plan's rows and in the threads, never in the outbox: an email is recorded
// only at the moment it is due and inside dealers' send hours, and dispatched at once, so the
// outbox's six hours never meet a waiting email. No transaction is held across the mail provider's
// call: each email is recorded in a short owner-role transaction under the buyer's lock, and sent
// after it commits. A plan's rows and a thread's reply are the owner's to write, and the work is
// found across buyers, which is why this file is among those allowed systemRun
// (test/architecture.test.ts).

import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Outbox } from "../actions/outbox.js";
import { OutreachStartPayload } from "../actions/payloads.js";
import type { Config } from "../config.js";
import type { Clock } from "../core/clock.js";
import { eachWithProgress } from "../core/progress.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import {
  dealerEmails,
  dealers,
  dealerThreads,
  type PassPlanReason,
  passAcceptances,
  passes,
  passPlanDealers,
  passPlans,
} from "../db/schema/pass.js";
import { actions, listings, searches } from "../db/schema.js";
import { customerScope, systemRun } from "../db/scope.js";
import { passLocked } from "../dealers/acceptances.js";
import type { DealerNewsDesk } from "../dealers/news.js";
import {
  businessDaysBetween,
  FLORIDA_TIMEZONE,
  FULL_QUOTE_BY_REPLY,
  openDealerThread,
  planReasonOf,
  secondWaveMayOpen,
  type WaveSettings,
} from "../dealers/open-thread.js";
import {
  firstEmailKey,
  firstSubjectOf,
  followUpKey,
  openThreadFacts,
  outreachCarOf,
  recordCodeEmail,
} from "../dealers/outgoing.js";
import type { DealerOutreach } from "../dealers/outreach.js";
import { followUpEmail } from "../dealers/outreach-wording.js";
import { isSuppressed } from "../dealers/reach.js";
import { inDealerSendHours, type SendHoursSettings } from "../dealers/send-hours.js";
import { isDealershipSender } from "../dealers/sender.js";
import type { PlanSettings } from "./entitlements.js";
import { passZipOf } from "./pass-florida.js";

/** The most emails, first emails and follow-ups together, one pass of housekeeping records. */
export const DEALER_EMAILS_PER_PASS = 20;

/** The most plans, and threads, one pass of housekeeping looks at for each of its parts. */
const LOOKED_AT_PER_PASS = 200;

/** The settings the step reads. */
export type PassSendSettings = WaveSettings &
  PlanSettings &
  SendHoursSettings &
  Pick<
    Config,
    | "DEALER_FOLLOW_UP_AFTER_BUSINESS_DAYS"
    | "DEALER_FOLLOW_UPS_MAX"
    | "DEALER_EMAILS_PER_THREAD_PER_DAY"
  > &
  // Whether a follow-up carries the Desk link's line (docs/desk.md). Left out, it does not.
  Partial<Pick<Config, "DESK_LINK">>;

export interface PassSendDeps {
  db: Db;
  outbox: Outbox;
  clock: Clock;
  settings: PassSendSettings;
  /** Whether the dealer channel has an adapter (DEALER_EMAIL is not off). */
  channelOn: boolean;
  /** Whether the Buying Pass allows outreach for a buyer now: the app's passOutreach. */
  outreach: DealerOutreach;
  /** DEALER_EMAIL_DOMAIN, which a thread's own address is on. */
  domain: string;
  /** The buyer's news from dealers, for the second wave's one text. */
  news: Pick<DealerNewsDesk, "recordSecondWave">;
  /**
   * Finishes what a crash left of a release (src/billing/pass-plan.ts): a plan still waiting whose
   * outreach.start action is sending, sent or unknown is released as the tap would have. Called
   * first. Left out, nothing is finished here.
   */
  finishReleases?: (() => Promise<void>) | undefined;
  /** Told after each email, that housekeeping has moved on (src/core/progress.ts). */
  onProgress?: (() => void) | undefined;
  /** The most emails a pass records; DEALER_EMAILS_PER_PASS when left out. */
  emailsPerPass?: number | undefined;
}

/** What one pass of the step did. */
export interface PassSendPass {
  /** First emails recorded and dispatched. */
  first: number;
  /** Rows of plans settled as not asked, each with its reason. */
  notAsked: number;
  /** Follow-ups recorded and dispatched. */
  followUps: number;
  /** Threads marked "no reply". */
  noReply: number;
}

type PlanRow = typeof passPlanDealers.$inferSelect;
type ThreadRow = typeof dealerThreads.$inferSelect;

/** Where one dealer of a plan stands after the step looked at it. */
type Asked =
  | { kind: "sent" }
  | { kind: "not_asked" }
  /** The second wave may not open yet: this plan's later rows wait for a later pass. */
  | { kind: "wave_closed" }
  /** Nothing was decided now (outside the hours, the day's cap, the pass ending): it waits. */
  | { kind: "waits" };

/**
 * The step itself. One method, sendDealerEmails, which housekeeping calls after the pass's other
 * steps and before the timer pass.
 */
export class PassSending {
  constructor(private readonly deps: PassSendDeps) {}

  async sendDealerEmails(): Promise<PassSendPass> {
    const done: PassSendPass = { first: 0, notAsked: 0, followUps: 0, noReply: 0 };
    try {
      await this.deps.finishReleases?.();
    } catch (error) {
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      // Fixed words: the next housekeeping finishes them. The rest of the step still runs.
      console.error(
        `pass: finishing the releases a crash left failed, and the next housekeeping tries again (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
      );
    }
    const budget = this.deps.emailsPerPass ?? DEALER_EMAILS_PER_PASS;
    await this.firstEmails(done, budget);
    await this.followUps(done, budget);
    await this.noReplies(done);
    return done;
  }

  // The first emails.

  /**
   * Every released plan of a live pass with a dealer still planned, oldest release first, those
   * with a first-wave dealer still planned before those whose only planned dealers are of the
   * second wave (which mostly wait), and in each the dealers in the plan's order: the first wave,
   * then the second, each by position.
   */
  private async firstEmails(done: PassSendPass, budget: number): Promise<void> {
    if (!this.deps.channelOn || !inDealerSendHours(this.deps.clock.now(), this.deps.settings)) {
      return;
    }
    const plans = await systemRun(this.deps.db, (tx) =>
      tx
        .select({
          id: passPlans.id,
          customerId: passPlans.customerId,
          passId: passPlans.passId,
          actionId: passPlans.actionId,
          searchId: passPlans.searchId,
        })
        .from(passPlans)
        .innerJoin(
          passes,
          and(eq(passes.id, passPlans.passId), eq(passes.customerId, passPlans.customerId)),
        )
        .where(
          and(
            eq(passPlans.state, "released"),
            eq(passes.status, "live"),
            sql`exists (select 1 from ${passPlanDealers} r where r.plan_id = ${passPlans.id}
              and r.customer_id = ${passPlans.customerId} and r.state = 'planned')`,
            // A pass an accepted quote locks writes to no new dealer (docs/pass.md): its planned
            // rows wait, for the one reopening.
            sql`not exists (select 1 from ${passAcceptances} a where a.pass_id = ${passes.id}
              and a.customer_id = ${passes.customerId} and a.fell_through_at is null)`,
          ),
        )
        .orderBy(
          desc(sql`exists (select 1 from ${passPlanDealers} r where r.plan_id = ${passPlans.id}
            and r.customer_id = ${passPlans.customerId} and r.state = 'planned' and r.wave = 1)`),
          asc(passPlans.releasedAt),
          asc(passPlans.id),
        )
        .limit(LOOKED_AT_PER_PASS),
    );
    for (const plan of plans) {
      if (done.first + done.followUps >= budget) {
        return;
      }
      const rows = await systemRun(this.deps.db, (tx) =>
        tx
          .select()
          .from(passPlanDealers)
          .where(
            and(
              eq(passPlanDealers.planId, plan.id),
              eq(passPlanDealers.customerId, plan.customerId),
              eq(passPlanDealers.state, "planned"),
            ),
          )
          .orderBy(asc(passPlanDealers.wave), asc(passPlanDealers.position)),
      );
      let secondWaveOpen: boolean | undefined;
      // Each email waits on the mail provider once: the health check is told after each row.
      for (const row of eachWithProgress(rows, this.deps.onProgress)) {
        if (done.first + done.followUps >= budget) {
          return;
        }
        if (row.wave === 2) {
          // Asked in a short transaction before anything is opened; openDealerThread asks again.
          secondWaveOpen ??= await this.secondWaveOpen(plan);
          if (!secondWaveOpen) {
            break;
          }
        }
        const asked = await this.askOne(plan, row);
        if (asked.kind === "sent") {
          done.first += 1;
        } else if (asked.kind === "not_asked") {
          done.notAsked += 1;
        } else if (asked.kind === "wave_closed") {
          break;
        }
      }
    }
  }

  private secondWaveOpen(plan: { customerId: string; passId: string }): Promise<boolean> {
    return systemRun(this.deps.db, (tx) =>
      secondWaveMayOpen(tx, {
        customerId: plan.customerId,
        passId: plan.passId,
        now: this.deps.clock.now(),
        settings: this.deps.settings,
        fullQuote: FULL_QUOTE_BY_REPLY,
      }),
    );
  }

  /**
   * One dealer of a released plan: its car must still be the buyer's stored car, for sale; then
   * its thread is opened (or found); then its first email is recorded, copied from the approved
   * action, with allowFirstDealerEmail's grant, and the row is set asked in the same transaction;
   * then the email is dispatched. A refusal on the way settles the row as not asked with its
   * reason, once, so nothing loops; the closed second wave and anything of the moment leave it
   * planned.
   */
  private async askOne(
    plan: { id: string; customerId: string; passId: string; actionId: string },
    row: PlanRow,
  ): Promise<Asked> {
    const { customerId } = plan;
    const car = await systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, customerId);
      // Nothing is opened for a row the approved action does not name: it waits, and no thread is
      // spent on it.
      if (!(await approvedEntryOf(tx, plan, row.id))) {
        return "waits";
      }
      const found = await outreachCarOf(tx, customerId, row.listingId);
      if (!found || !row.listingId) {
        return (await this.notAsked(tx, row, "car_not_stored")) ? "not_asked" : "waits";
      }
      if (!found.forSale) {
        return (await this.notAsked(tx, row, "car_gone")) ? "not_asked" : "waits";
      }
      // The car's dealer on the list must be the dealer the buyer approved, before a thread is
      // opened for it: openDealerThread opens one with the car's own dealer.
      if ((await listedDealerOf(tx, customerId, row.listingId)) !== row.dealerId) {
        return (await this.notAsked(tx, row, "not_on_list")) ? "not_asked" : "waits";
      }
      return "stored";
    });
    if (car !== "stored" || !row.listingId) {
      return { kind: car === "not_asked" ? "not_asked" : "waits" };
    }
    const opened = await openDealerThread(
      this.deps.db,
      {
        settings: this.deps.settings,
        domain: this.deps.domain,
        now: this.deps.clock.now(),
        fullQuote: FULL_QUOTE_BY_REPLY,
      },
      { customerId, listingId: row.listingId, wave: row.wave === 2 ? 2 : 1 },
    );
    if (opened.status === "refused") {
      const reason = planReasonOf(opened.reason);
      if (!reason) {
        return { kind: "wave_closed" };
      }
      const settled = await systemRun(this.deps.db, async (tx) => {
        await lockCustomer(tx, customerId);
        return this.notAsked(tx, row, reason);
      });
      return { kind: settled ? "not_asked" : "waits" };
    }
    const recorded = await systemRun(this.deps.db, (tx) =>
      this.recordFirst(tx, plan, row, opened.thread.id),
    );
    if (recorded.kind !== "recorded") {
      return { kind: recorded.kind };
    }
    const scope = customerScope(this.deps.db, customerId);
    // The claim (holdDealerEmail) is the cutoff, as for every email to a dealer.
    const dispatched = await this.deps.outbox.dispatch(scope, recorded.emailId);
    if (row.wave === 2 && dispatched.status === "sent") {
      // The buyer's one piece of news that the second group is being emailed, once for the pass,
      // and only now that an email of the second wave has gone out: never for mail that did not.
      const newsId = await systemRun(this.deps.db, async (tx) => {
        await lockCustomer(tx, customerId);
        return (
          await this.deps.news.recordSecondWave(tx, {
            customerId,
            passId: plan.passId,
            threadId: opened.thread.id,
          })
        )?.id;
      });
      if (newsId) {
        await this.deps.outbox.dispatch(scope, newsId);
      }
    }
    return { kind: "sent" };
  }

  /**
   * Records a row's first email under the buyer's lock, in the owner's transaction it is given: the
   * row still planned under its plan, the plan released by the tap, the approved action's entry for
   * the row naming its dealer and car, the thread the row's own; then the email with the grant of
   * allowFirstDealerEmail, and the row asked, both or neither. The buyer's news that the second
   * group is being emailed is recorded after a second-wave email went out (askOne), not here.
   */
  private async recordFirst(
    tx: Tx,
    plan: { id: string; customerId: string; passId: string; actionId: string },
    row: PlanRow,
    threadId: string,
  ): Promise<{ kind: "recorded"; emailId: string } | { kind: "not_asked" } | { kind: "waits" }> {
    const { customerId } = plan;
    await lockCustomer(tx, customerId);
    const [current] = await tx
      .select({ state: passPlanDealers.state, planState: passPlans.state })
      .from(passPlanDealers)
      .innerJoin(
        passPlans,
        and(eq(passPlans.id, passPlanDealers.planId), eq(passPlans.customerId, customerId)),
      )
      .where(and(eq(passPlanDealers.id, row.id), eq(passPlanDealers.customerId, customerId)))
      .limit(1);
    if (current?.state !== "planned") {
      return { kind: "waits" };
    }
    const approved = await approvedEntryOf(tx, plan, row.id);
    const entry = approved?.entry;
    const [thread] = await tx
      .select()
      .from(dealerThreads)
      .where(and(eq(dealerThreads.id, threadId), eq(dealerThreads.customerId, customerId)))
      .limit(1);
    const key = firstEmailKey(row.id);
    const now = this.deps.clock.now();
    const facts = await openThreadFacts(
      tx,
      {
        outbox: this.deps.outbox,
        channelOn: this.deps.channelOn,
        outreach: this.deps.outreach,
        emailsPerDay: this.deps.settings.DEALER_EMAILS_PER_THREAD_PER_DAY,
        now,
      },
      { customerId, thread, idempotencyKey: key },
    );
    // The tap released this plan: it is released, by its own outreach.start action, which went
    // out of waiting by the tap (sent, or being sent or unknown while a crash is finished).
    const released =
      current.planState === "released" &&
      approved !== undefined &&
      (approved.status === "sending" ||
        approved.status === "sent" ||
        approved.status === "unknown");
    const namedByApproval =
      entry !== undefined &&
      entry.dealerId === row.dealerId &&
      entry.listingId === row.listingId &&
      entry.wave === row.wave &&
      thread?.passId === plan.passId &&
      thread.dealerId === row.dealerId;
    if (thread && entry && thread.dealerId !== row.dealerId) {
      // The car's dealer on the list is not the one the buyer approved: never emailed under this
      // plan. No reason of the list says it better than that the approved dealer is not this one.
      return (await this.notAsked(tx, row, "not_on_list"))
        ? { kind: "not_asked" }
        : { kind: "waits" };
    }
    if (thread && !facts.threadOpen && facts.ownThread) {
      // A thread found closed before its first email was ever recorded was closed by a no that
      // reached its dealer or address through another buyer, or by a bounce of the address.
      const suppressed = await isSuppressed(tx, {
        dealerId: thread.dealerId,
        address: thread.theirAddress,
      });
      return (await this.notAsked(tx, row, suppressed ? "suppressed" : "not_reachable"))
        ? { kind: "not_asked" }
        : { kind: "waits" };
    }
    if (!entry) {
      return { kind: "waits" };
    }
    const recorded = await recordCodeEmail(tx, this.deps.outbox, {
      customerId,
      idempotencyKey: key,
      threadId,
      // What the buyer approved, byte for byte: never written again.
      subject: entry.subject,
      text: entry.text,
      codeKind: "first",
      planDealerId: row.id,
      facts: {
        ...facts,
        released,
        namedByApproval,
        inSendHours: inDealerSendHours(now, this.deps.settings),
        notLocked: !(await passLocked(tx, customerId, plan.passId)),
      },
    });
    if (recorded.status !== "recorded") {
      if (!facts.notSuppressed && facts.ownThread) {
        return (await this.notAsked(tx, row, "suppressed"))
          ? { kind: "not_asked" }
          : { kind: "waits" };
      }
      return { kind: "waits" };
    }
    await tx
      .update(passPlanDealers)
      .set({
        state: "asked",
        threadId,
        firstEmailActionId: recorded.action.id,
        decidedAt: sql`now()`,
      })
      .where(
        and(
          eq(passPlanDealers.id, row.id),
          eq(passPlanDealers.customerId, customerId),
          eq(passPlanDealers.state, "planned"),
        ),
      );
    return { kind: "recorded", emailId: recorded.action.id };
  }

  /** Settles a planned row as not asked, with its reason, once. True when this call settled it. */
  private async notAsked(tx: Tx, row: PlanRow, reason: PassPlanReason): Promise<boolean> {
    const settled = await tx
      .update(passPlanDealers)
      .set({ state: "not_asked", reason, decidedAt: sql`now()` })
      .where(
        and(
          eq(passPlanDealers.id, row.id),
          eq(passPlanDealers.customerId, row.customerId),
          eq(passPlanDealers.state, "planned"),
        ),
      )
      .returning({ id: passPlanDealers.id });
    return settled.length > 0;
  }

  // The follow-ups.

  /**
   * Every open thread of a live pass, asked under a plan, whose first email is sent and whose reply
   * is none, oldest first email first; each decided again under the buyer's lock (followUpOne).
   */
  private async followUps(done: PassSendPass, budget: number): Promise<void> {
    if (
      !this.deps.channelOn ||
      this.deps.settings.DEALER_FOLLOW_UPS_MAX === 0 ||
      !inDealerSendHours(this.deps.clock.now(), this.deps.settings)
    ) {
      return;
    }
    const threads = await systemRun(this.deps.db, (tx) =>
      awaitingAnswer(tx, ["sent"]).orderBy(asc(actions.sentAt)).limit(LOOKED_AT_PER_PASS),
    );
    for (const thread of eachWithProgress(threads, this.deps.onProgress)) {
      if (done.first + done.followUps >= budget) {
        return;
      }
      const emailId = await systemRun(this.deps.db, (tx) => this.followUpOne(tx, thread));
      if (emailId) {
        done.followUps += 1;
        await this.deps.outbox.dispatch(customerScope(this.deps.db, thread.customerId), emailId);
      }
    }
  }

  /**
   * One thread's follow-up, decided under the buyer's lock in the owner's transaction it is given:
   * allowDealerFollowUp's facts read from stored rows, the words from the stored car and the first
   * email's subject. The email's id when one was recorded.
   */
  private async followUpOne(
    tx: Tx,
    candidate: { threadId: string; customerId: string },
  ): Promise<string | undefined> {
    const { customerId } = candidate;
    await lockCustomer(tx, customerId);
    const state = await threadState(tx, customerId, candidate.threadId);
    if (!state) {
      return undefined;
    }
    const { thread, history } = state;
    const car = await outreachCarOf(tx, customerId, thread.listingId);
    if (!car) {
      // No stored car to name: no follow-up, and "no reply" follows on its own time.
      return undefined;
    }
    const number = history.followUps + 1;
    const key = followUpKey(thread.id, number);
    const now = this.deps.clock.now();
    const facts = await openThreadFacts(
      tx,
      {
        outbox: this.deps.outbox,
        channelOn: this.deps.channelOn,
        outreach: this.deps.outreach,
        emailsPerDay: this.deps.settings.DEALER_EMAILS_PER_THREAD_PER_DAY,
        now,
      },
      { customerId, thread, idempotencyKey: key },
    );
    const words = followUpEmail(
      {
        ...car,
        zip: (await planZipOf(tx, customerId, state.planId)) ?? "",
        firstSubject: await firstSubjectOf(tx, customerId, thread.id),
      },
      { deskLink: this.deps.settings.DESK_LINK === "on" },
    );
    const recorded = await recordCodeEmail(tx, this.deps.outbox, {
      customerId,
      idempotencyKey: key,
      threadId: thread.id,
      subject: words.subject,
      text: words.text,
      codeKind: "follow_up",
      facts: {
        ...facts,
        released: state.planReleased,
        firstEmailSent: history.firstStatus === "sent",
        noReplyYet: !state.dealershipAnswered && thread.reply === null,
        followUpsLeft: history.followUps < this.deps.settings.DEALER_FOLLOW_UPS_MAX,
        gapPassed:
          !history.pending &&
          history.lastOut !== undefined &&
          businessDaysBetween(history.lastOut, now, FLORIDA_TIMEZONE) >=
            this.deps.settings.DEALER_FOLLOW_UP_AFTER_BUSINESS_DAYS,
        inSendHours: inDealerSendHours(now, this.deps.settings),
        notLocked: !thread.passId || !(await passLocked(tx, customerId, thread.passId)),
      },
    });
    return recorded.status === "recorded" && recorded.created ? recorded.action.id : undefined;
  }

  // "No reply".

  /**
   * Marks "no reply" on every open thread of a live pass whose dealer never answered, once no
   * follow-up is left to send and the gap has passed since the last email code sent: as the owner,
   * under the buyer's lock, only where the reply is still none. A later classed reply moves it up
   * (settleThreadReply), and a dealer's no overrides it (recordDealerNo).
   */
  private async noReplies(done: PassSendPass): Promise<void> {
    const threads = await systemRun(this.deps.db, (tx) =>
      awaitingAnswer(tx, ["sent", "unknown"])
        .orderBy(asc(actions.updatedAt))
        .limit(LOOKED_AT_PER_PASS),
    );
    for (const candidate of threads) {
      const marked = await systemRun(this.deps.db, (tx) => this.noReplyOne(tx, candidate));
      if (marked) {
        done.noReply += 1;
      }
    }
  }

  private async noReplyOne(
    tx: Tx,
    candidate: { threadId: string; customerId: string },
  ): Promise<boolean> {
    const { customerId } = candidate;
    await lockCustomer(tx, customerId);
    const state = await threadState(tx, customerId, candidate.threadId);
    if (!state || state.dealershipAnswered || state.thread.reply !== null) {
      return false;
    }
    const { thread, history } = state;
    if (history.pending) {
      return false;
    }
    const gap = this.deps.settings.DEALER_FOLLOW_UP_AFTER_BUSINESS_DAYS;
    let since: Date | undefined;
    let days = gap;
    if (history.firstStatus === "unknown" && history.followUps === 0) {
      // A first email whose outcome is unknown gets no follow-up: from when it was recorded, the
      // dealer is given one more gap, as a follow-up would have given it.
      since = history.firstRecordedAt;
      days = gap * 2;
    } else if (history.firstStatus === "sent") {
      const carStored = (await outreachCarOf(tx, customerId, thread.listingId)) !== undefined;
      const followUpLeft =
        carStored && history.followUps < this.deps.settings.DEALER_FOLLOW_UPS_MAX;
      if (followUpLeft) {
        return false;
      }
      since = history.lastOut;
    }
    if (!since || businessDaysBetween(since, this.deps.clock.now(), FLORIDA_TIMEZONE) < days) {
      return false;
    }
    const marked = await tx
      .update(dealerThreads)
      .set({ reply: "no_reply" })
      .where(
        and(
          eq(dealerThreads.id, thread.id),
          eq(dealerThreads.customerId, customerId),
          eq(dealerThreads.status, "open"),
          isNull(dealerThreads.reply),
        ),
      )
      .returning({ id: dealerThreads.id });
    return marked.length > 0;
  }
}

/**
 * The approved plan's entry for one of its rows: the plan's own outreach.start action, its payload
 * naming this plan and its pass, and the entry for the row, with the action's status. Undefined
 * when the action does not name the row.
 */
async function approvedEntryOf(
  tx: Tx,
  plan: { id: string; customerId: string; passId: string; actionId: string },
  planDealerId: string,
) {
  const [action] = await tx
    .select({ kind: actions.kind, status: actions.status, payload: actions.payload })
    .from(actions)
    .where(and(eq(actions.id, plan.actionId), eq(actions.customerId, plan.customerId)))
    .limit(1);
  if (action?.kind !== "outreach.start") {
    return undefined;
  }
  const approved = OutreachStartPayload.safeParse(action.payload);
  if (
    !approved.success ||
    approved.data.planId !== plan.id ||
    approved.data.passId !== plan.passId
  ) {
    return undefined;
  }
  const entry = approved.data.dealers.find((one) => one.planDealerId === planDealerId);
  return entry ? { entry, status: action.status } : undefined;
}

/** The dealer on Ambaron's list that a stored car of the buyer's is at, by the provider's id. */
async function listedDealerOf(
  tx: Tx,
  customerId: string,
  listingId: string,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: dealers.id })
    .from(listings)
    .innerJoin(
      dealers,
      and(eq(dealers.provider, listings.provider), eq(dealers.providerRef, listings.dealerRef)),
    )
    .where(and(eq(listings.id, listingId), eq(listings.customerId, customerId)))
    .limit(1);
  return row?.id;
}

/**
 * The open dealer threads of live passes, asked under a plan, whose reply is none and whose first
 * email has one of these outcomes: the candidates for a follow-up and for "no reply". A query the
 * caller orders and limits; each candidate is decided again under the buyer's lock.
 */
function awaitingAnswer(tx: Tx, firstStatuses: ("sent" | "unknown")[]) {
  return tx
    .select({ threadId: dealerThreads.id, customerId: dealerThreads.customerId })
    .from(dealerThreads)
    .innerJoin(
      passPlanDealers,
      and(
        eq(passPlanDealers.threadId, dealerThreads.id),
        eq(passPlanDealers.customerId, dealerThreads.customerId),
        eq(passPlanDealers.state, "asked"),
      ),
    )
    .innerJoin(
      actions,
      and(
        eq(actions.id, passPlanDealers.firstEmailActionId),
        eq(actions.customerId, dealerThreads.customerId),
      ),
    )
    .innerJoin(
      passes,
      and(eq(passes.id, dealerThreads.passId), eq(passes.customerId, dealerThreads.customerId)),
    )
    .where(
      and(
        eq(dealerThreads.status, "open"),
        isNull(dealerThreads.reply),
        eq(passes.status, "live"),
        inArray(actions.status, firstStatuses),
      ),
    );
}

/**
 * What a thread's follow-up and its "no reply" are decided from, read under the buyer's lock: the
 * thread (open, of a live pass, the buyer's), the plan it was asked under, whether the dealership
 * itself has written into it (isDealershipSender, whatever a run did or did not answer: a stranger's
 * or an unauthenticated email does not count), and the history of code's emails in it.
 */
async function threadState(tx: Tx, customerId: string, threadId: string) {
  const [found] = await tx
    .select({
      thread: dealerThreads,
      planId: passPlanDealers.planId,
      planState: passPlans.state,
      firstEmailActionId: passPlanDealers.firstEmailActionId,
    })
    .from(dealerThreads)
    .innerJoin(
      passPlanDealers,
      and(
        eq(passPlanDealers.threadId, dealerThreads.id),
        eq(passPlanDealers.customerId, customerId),
        eq(passPlanDealers.state, "asked"),
      ),
    )
    .innerJoin(
      passPlans,
      and(eq(passPlans.id, passPlanDealers.planId), eq(passPlans.customerId, customerId)),
    )
    .innerJoin(passes, and(eq(passes.id, dealerThreads.passId), eq(passes.customerId, customerId)))
    .where(
      and(
        eq(dealerThreads.id, threadId),
        eq(dealerThreads.customerId, customerId),
        eq(dealerThreads.status, "open"),
        eq(passes.status, "live"),
      ),
    )
    .limit(1);
  if (!found?.firstEmailActionId) {
    return undefined;
  }
  const thread: ThreadRow = found.thread;
  const inbound = await tx
    .select({
      direction: dealerEmails.direction,
      fromAddress: dealerEmails.fromAddress,
      verdicts: dealerEmails.verdicts,
      envelopeDomain: dealerEmails.envelopeDomain,
      dkimDomains: dealerEmails.dkimDomains,
    })
    .from(dealerEmails)
    .where(
      and(
        eq(dealerEmails.threadId, thread.id),
        eq(dealerEmails.customerId, customerId),
        eq(dealerEmails.direction, "in"),
      ),
    );
  const dealershipAnswered = inbound.some((email) => isDealershipSender(email, thread));
  const sent = await tx
    .select({
      id: actions.id,
      status: actions.status,
      codeKind: sql<string | null>`${actions.payload} ->> 'codeKind'`,
      sentAt: actions.sentAt,
      updatedAt: actions.updatedAt,
      createdAt: actions.createdAt,
    })
    .from(actions)
    .where(
      and(
        eq(actions.customerId, customerId),
        eq(actions.kind, "email.send"),
        sql`${actions.payload} ->> 'threadId' = ${thread.id}`,
        sql`${actions.payload} ->> 'codeKind' in ('first', 'follow_up')`,
      ),
    );
  const first = sent.find((one) => one.id === found.firstEmailActionId);
  if (!first) {
    return undefined;
  }
  // When each of code's emails went out, as far as is known: a sent one when it was recorded sent,
  // an unknown one when it was taken for unknown (it may have gone out then). A failed one never
  // went, and one approved or being sent has no outcome yet.
  const outs = sent.flatMap((one) =>
    one.status === "sent" && one.sentAt
      ? [one.sentAt]
      : one.status === "unknown"
        ? [one.updatedAt]
        : [],
  );
  const lastOut = outs.length
    ? new Date(Math.max(...outs.map((at) => new Date(at).getTime())))
    : undefined;
  return {
    thread,
    planId: found.planId,
    planReleased: found.planState === "released",
    dealershipAnswered,
    history: {
      firstStatus: first.status,
      firstRecordedAt: new Date(first.createdAt),
      followUps: sent.filter((one) => one.codeKind === "follow_up").length,
      pending: sent.some((one) => one.status === "approved" || one.status === "sending"),
      lastOut,
    },
  };
}

/**
 * The ZIP code a follow-up names, as the first email did: the plan's search's, or, once that
 * search's row is gone, the buyer's most recent active search's (passZipOf).
 */
async function planZipOf(tx: Tx, customerId: string, planId: string): Promise<string | undefined> {
  const [plan] = await tx
    .select({ zip: searches.postalCode })
    .from(passPlans)
    .innerJoin(
      searches,
      and(eq(searches.id, passPlans.searchId), eq(searches.customerId, customerId)),
    )
    .where(and(eq(passPlans.id, planId), eq(passPlans.customerId, customerId)))
    .limit(1);
  return plan?.zip ?? (await passZipOf(tx, customerId));
}

/**
 * Whether every closing note of the buyer's threads has an outcome: none is approved or being sent
 * (docs/dealers.md, "The closing note"). For the deletion of a buyer's data, which waits for them.
 */
export function closingNotesSettled(db: Db, customerId: string): Promise<boolean> {
  return systemRun(db, async (tx) => {
    const [open] = await tx
      .select({ id: actions.id })
      .from(actions)
      .where(
        and(
          eq(actions.customerId, customerId),
          eq(actions.kind, "email.send"),
          inArray(actions.status, ["approved", "sending"]),
          sql`${actions.payload} ->> 'codeKind' = 'closing'`,
        ),
      )
      .limit(1);
    return open === undefined;
  });
}
