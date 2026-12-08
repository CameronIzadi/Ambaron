// A buyer's deletion (docs/deletion.md): one function that removes a pilot buyer and everything of
// theirs, as a small stored job. Owner-role code, built in src/app.ts and reached only from there:
// no tool, no model and nothing in src/agent/ can start or carry on a deletion. Where the customer
// id comes from (the signed-in session, and only that) is the page's rule.
//
// This file is among those allowed systemRun (test/architecture.test.ts): the deletion reads and
// writes across the buyer's tables as the owner, and its own table has no right for the run role.

import { and, asc, desc, eq, isNull, lt, lte, ne, or } from "drizzle-orm";
import type { Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { readOptOut } from "../alerts/opt-out.js";
import { type CustomerPresence, type PaymentsAdapter, PaymentsError } from "../billing/payments.js";
import { failureText } from "../config.js";
import type { Clock } from "../core/clock.js";
import { eachWithProgress } from "../core/progress.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { type DeletionStep, deletions } from "../db/schema/live.js";
import {
  actions,
  billingAccounts,
  conversations,
  customerIdentities,
  customers,
  events,
  messages,
  type Plan,
} from "../db/schema.js";
import { customerScope, systemRun } from "../db/scope.js";
import { tellOwner } from "../owner/tell.js";
// Step 4: the repair job's own test, asked beside the pass's, and its open checkout closed first.
import { closeOfferedJob } from "../repair-jobs/offered.js";
import { hasOpenJob } from "../repair-jobs/open.js";
import type { Vault } from "../secrets/vault.js";
import { CLOSING_NOT_RUN, lastTextKey, standingOf } from "./closing.js";
import { closeDoor, hasPassRows } from "./door.js";
import { deleteRows } from "./rows.js";
import { LAST_TEXT } from "./wording.js";

/** A step of the job a deletion may wait at. */
export type WaitingStep = Exclude<DeletionStep, "done">;

/** What `deleteBuyer` answers. */
export type DeletionAnswer =
  /** Every row of the buyer's is gone. */
  | { status: "deleted"; deletionId: string }
  /** The door is closed, and housekeeping finishes the job from the step it waits at. */
  | { status: "started"; deletionId: string; waitingOn: WaitingStep }
  /** The buyer has a row in a Buying Pass table: nothing was changed. */
  | { status: "refused"; reason: "has_pass_rows" | "has_repair_job" }
  /** No such buyer, or one already deleted. */
  | { status: "not_found" };

/** What `check` answers, for the page before its button. Read only. */
export type DeletionCheck =
  | { allowed: true; plan: Plan }
  | { allowed: false; reason: "has_pass_rows" | "has_repair_job" | "not_found" };

export interface DeletionsDeps {
  db: Db;
  clock: Clock;
  vault: Vault;
  outbox: Outbox;
  /** The payment provider's adapter, or undefined when payments are off. */
  payments: PaymentsAdapter | undefined;
  /** DELETION_STUCK_MINUTES: how long a deletion may take before the owner is told, once. */
  stuckMinutes: number;
  /** Told after each deletion a housekeeping pass carries on, that housekeeping has moved on. */
  onProgress?: (() => void) | undefined;
  /** Where the job's fixed lines go. console.info when left out. */
  log?: ((line: string) => void) | undefined;
  /**
   * Told after each step has moved the job on and its transaction has committed. For tests of a
   * crash between steps, which throw from it. Nothing else may pass it.
   */
  afterStep?: ((step: WaitingStep, deletionId: string) => void | Promise<void>) | undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class Deletions {
  constructor(private readonly deps: DeletionsDeps) {}

  /**
   * Deletes one buyer. Closes the door, then carries the job as far as it goes in this call, so
   * for an ordinary buyer the answer is `deleted`. Called again for a buyer whose deletion is
   * under way, it carries that same job on and answers where it stands; it never starts a second.
   *
   * A failure AT the door throws, with nothing changed: its one transaction rolled back (a lock
   * cycle with the buyer's own text or sign-in being handled at that moment is one way), and the
   * page says to try again. Once the door has committed it never throws: a failure of a later step
   * is logged as its class and answered as `started` at the step the job stands at, and
   * housekeeping carries it on.
   */
  async deleteBuyer(customerId: string): Promise<DeletionAnswer> {
    if (!UUID.test(customerId)) {
      return { status: "not_found" };
    }
    // Step 4: a repair job's checkout still open at Stripe is expired and its job ended first, so
    // nothing can be paid after the rows are gone; one that cannot be closed so holds the door.
    await closeOfferedJob(
      {
        db: this.deps.db,
        outbox: this.deps.outbox,
        payments: this.deps.payments,
        clock: this.deps.clock,
      },
      customerId,
    ).catch(() => this.log("deletion: a repair job's open checkout could not be closed"));
    const door = await systemRun(this.deps.db, (tx) =>
      closeDoor(tx, { customerId, now: this.deps.clock.now(), vault: this.deps.vault }),
    );
    if (door.kind === "not_found") {
      return { status: "not_found" };
    }
    if (door.kind === "refused") {
      return { status: "refused", reason: door.reason };
    }
    const deletionId = door.deletionId;
    try {
      return await this.carryOn(deletionId);
    } catch (error) {
      this.log(carryFailedLine(deletionId, error));
      const row = await this.read(deletionId).catch(() => undefined);
      if (row?.step === "done") {
        return { status: "deleted", deletionId };
      }
      const step = row?.step ?? door.step;
      return {
        status: "started",
        deletionId,
        waitingOn: step === "done" ? "rows" : step,
      };
    }
  }

  /**
   * Whether the page may offer the button, and the buyer's plan for its words. Changes nothing. A
   * buyer whose door is already closed is not found: they have no session to reach the page with.
   */
  async check(customerId: string): Promise<DeletionCheck> {
    if (!UUID.test(customerId)) {
      return { allowed: false, reason: "not_found" };
    }
    return systemRun(this.deps.db, async (tx) => {
      if ((await standingOf(tx, customerId)) !== "open") {
        return { allowed: false, reason: "not_found" };
      }
      if (await hasPassRows(tx, customerId)) {
        return { allowed: false, reason: "has_pass_rows" };
      }
      // Step 4: a repair job whose money is not settled (docs/repair-job.md, "Deletion"). An
      // offered job is closed by the button itself, so it does not keep the button away.
      if (await hasOpenJob(tx, customerId, { offered: false })) {
        return { allowed: false, reason: "has_repair_job" };
      }
      const [buyer] = await tx
        .select({ plan: customers.plan })
        .from(customers)
        .where(eq(customers.id, customerId))
        .limit(1);
      return buyer ? { allowed: true, plan: buyer.plan } : { allowed: false, reason: "not_found" };
    });
  }

  /**
   * Housekeeping's pass (docs/deletion.md, "Carrying on"). Every unfinished deletion, oldest first,
   * is carried on from its step, with housekeeping's sign of progress after each: no cap, so a
   * deletion that could now finish is never left behind ones that wait. One that fails is logged
   * in fixed words and the rest go on, so one buyer's waiting never holds up another's. Then every unfinished
   * deletion past DELETION_STUCK_MINUTES that the owner has not been told of is marked and told of,
   * once, in one transaction. Then a finished deletion's row, with its phone hash, is deleted thirty
   * days after it was done.
   */
  async continueAll(): Promise<DeletionPass> {
    const done: DeletionPass = { carried: 0, finished: 0, stuck: 0, removed: 0 };
    const open = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ id: deletions.id })
        .from(deletions)
        .where(ne(deletions.step, "done"))
        .orderBy(asc(deletions.requestedAt), asc(deletions.id)),
    );
    for (const row of eachWithProgress(open, this.deps.onProgress)) {
      try {
        const answer = await this.carryOn(row.id);
        done.carried += 1;
        if (answer.status === "deleted") {
          done.finished += 1;
        }
      } catch (error) {
        this.log(carryFailedLine(row.id, error));
      }
    }
    done.stuck = await this.tellStuck();
    done.removed = await this.removeFinished();
    return done;
  }

  /**
   * Marks every unfinished deletion asked more than DELETION_STUCK_MINUTES ago, and not yet marked,
   * and tells the owner of each in the same transaction: the fault and the fact that makes it one
   * are stored together or not at all (docs/owner.md). Once: a marked deletion is never told of
   * again, and it is still carried on at every pass.
   */
  private async tellStuck(): Promise<number> {
    const now = this.deps.clock.now();
    const before = new Date(now.getTime() - this.deps.stuckMinutes * 60_000);
    return systemRun(this.deps.db, async (tx) => {
      const marked = await tx
        .update(deletions)
        .set({ stuckAt: now })
        .where(
          and(
            ne(deletions.step, "done"),
            isNull(deletions.stuckAt),
            lt(deletions.requestedAt, before),
          ),
        )
        .returning({ id: deletions.id });
      for (const row of marked) {
        await tellOwner(tx, { fault: "deletion_stuck", about: row.id });
      }
      return marked.length;
    });
  }

  /** Deletes each finished deletion's row, with its phone hash, thirty days after it was done. */
  private async removeFinished(): Promise<number> {
    const until = new Date(this.deps.clock.now().getTime() - KEPT_AFTER_DONE_MS);
    const removed = await systemRun(this.deps.db, (tx) =>
      tx
        .delete(deletions)
        .where(and(eq(deletions.step, "done"), lte(deletions.doneAt, until)))
        .returning({ id: deletions.id }),
    );
    return removed.length;
  }

  /**
   * Carries one deletion on from the step it stands at, as far as it goes now, and answers where
   * it stands. Each step either moves the job on, in a transaction that names the step it moves
   * from (so two carryings-on never both move it), or leaves it waiting with a fixed word.
   */
  private async carryOn(deletionId: string): Promise<DeletionAnswer> {
    // One pass through the steps at most: each moves the job on once or stops.
    for (let steps = 0; steps <= STEP_ORDER.length; steps += 1) {
      const row = await this.read(deletionId);
      if (!row) {
        return { status: "not_found" };
      }
      if (row.step === "done") {
        return { status: "deleted", deletionId };
      }
      const moved = await this.carryStep(row);
      if (!moved) {
        return { status: "started", deletionId, waitingOn: row.step };
      }
      await this.deps.afterStep?.(row.step, deletionId);
    }
    // Not reached: the last step moves the job to done.
    return { status: "started", deletionId, waitingOn: "rows" };
  }

  /** Carries one step. True when the job moved on from it. */
  private async carryStep(row: DeletionRow): Promise<boolean> {
    switch (row.step) {
      case "provider":
        return this.providerStep(row);
      case "last_text":
        return this.lastTextStep(row);
      case "rows":
        return this.rowsStep(row);
      default:
        return false;
    }
  }

  /**
   * The rows (docs/deletion.md, "The rows"): every row of the buyer's in one owner transaction, and
   * the deletion marked done in it. A Buying Pass row, which the closed door cannot let in, leaves
   * everything as it was and the step waiting.
   */
  private async rowsStep(row: DeletionRow): Promise<boolean> {
    const answer = await systemRun(this.deps.db, (tx) =>
      deleteRows(tx, {
        customerId: row.customerId,
        deletionId: row.id,
        now: this.deps.clock.now(),
      }),
    );
    if (answer === "pass_rows") {
      return this.wait(row, "pass_rows");
    }
    this.log(doneLine(row.id));
    return true;
  }

  /**
   * The payment provider (docs/deletion.md, "The payment provider"). Skipped when the buyer has no
   * provider customer on record. Otherwise it reads first, every time: gone is done; a read that
   * fails waits and asks nothing else. Present, and only then, it records when it asks, in its own
   * committed transaction, and makes the ONE delete request of this carrying-on. Nothing counts
   * attempts, and nothing of the buyer's is deleted here before the provider's customer is gone.
   */
  private async providerStep(row: DeletionRow): Promise<boolean> {
    const [binding] = await systemRun(this.deps.db, (tx) =>
      tx
        .select({
          provider: billingAccounts.provider,
          providerCustomerId: billingAccounts.providerCustomerId,
        })
        .from(billingAccounts)
        .where(eq(billingAccounts.customerId, row.customerId))
        .limit(1),
    );
    const providerCustomerId = binding?.providerCustomerId;
    if (!binding || !providerCustomerId) {
      return this.advance(row, "last_text");
    }
    const payments = this.deps.payments;
    // A buyer with a provider customer on record and no adapter to reach it: never deleted around
    // the provider. It cannot happen in a right configuration.
    if (!payments) {
      return this.wait(row, "payments_off");
    }
    if (binding.provider !== payments.name) {
      return this.wait(row, "other_provider");
    }
    let presence: CustomerPresence;
    try {
      presence = await payments.customerPresence({ providerCustomerId });
    } catch {
      return this.wait(row, "provider_unreachable");
    }
    if (presence === "gone") {
      return this.advance(row, "last_text");
    }
    // An id the provider does not know is not a deleted customer: under a key for another account
    // or mode every id answers so, while the real customer may still be charged. Nothing is asked
    // and nothing deleted; the hour's fault tells the owner.
    if (presence === "not_known") {
      return this.wait(row, "provider_customer_unknown");
    }
    // The recording of the ask is the exclusion: one conditional update takes it only when no ask
    // younger than ASK_HELD_MS is recorded, so a second carrying-on (a second press, or housekeeping
    // at the same moment) never sends a request while one may still be at the provider.
    const now = this.deps.clock.now();
    const asked = await systemRun(this.deps.db, (tx) =>
      tx
        .update(deletions)
        .set({ providerAskedAt: now })
        .where(
          and(
            eq(deletions.id, row.id),
            eq(deletions.step, "provider"),
            or(
              isNull(deletions.providerAskedAt),
              lte(deletions.providerAskedAt, new Date(now.getTime() - ASK_HELD_MS)),
            ),
          ),
        )
        .returning({ id: deletions.id }),
    );
    if (asked.length === 0) {
      return this.wait(row, "provider_asked_recently");
    }
    try {
      await payments.deleteCustomer({ providerCustomerId });
    } catch (error) {
      return this.wait(row, refusalWord(error));
    }
    return this.advance(row, "last_text");
  }

  /**
   * The last text (docs/deletion.md, "The last text"). None for a buyer who said STOP: the texting
   * provider would refuse it, and our own answer to STOP promised no more texts. Otherwise one fixed
   * text, recorded once under a key made from the deletion's id and sent at once; whatever becomes
   * of it, the step is done and it is never sent again. While another worker is sending it, the
   * step waits. It is the one text the outbox lets through for a closing buyer.
   */
  private async lastTextStep(row: DeletionRow): Promise<boolean> {
    const key = lastTextKey(row.id);
    // One owner transaction under the buyer's lock, which the rows step takes too: the job's step
    // is read again first, so a second caller that read a stale step neither records a text for a
    // buyer whose rows are gone (a foreign key would refuse it) nor answers that step.
    const decided = await systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, row.customerId);
      const [job] = await tx
        .select({ step: deletions.step })
        .from(deletions)
        .where(eq(deletions.id, row.id))
        .limit(1);
      if (job?.step !== "last_text") {
        return { kind: "moved" as const };
      }
      const [found] = await tx
        .select({ id: actions.id, status: actions.status })
        .from(actions)
        .where(eq(actions.idempotencyKey, key))
        .limit(1);
      if (found) {
        return { kind: "text" as const, text: found };
      }
      const [buyer] = await tx
        .select({ unaskedOffAt: customers.unaskedOffAt })
        .from(customers)
        .where(eq(customers.id, row.customerId))
        .limit(1);
      if (!buyer || buyer.unaskedOffAt !== null || (await stopEndedAtDoor(tx, row.customerId))) {
        return { kind: "none" as const };
      }
      // A buyer with no phone (an account opened on the website alone) is never texted, the last
      // text included (docs/account.md, "Every account has a customer").
      const [phone] = await tx
        .select({ id: customerIdentities.id })
        .from(customerIdentities)
        .where(
          and(
            eq(customerIdentities.customerId, row.customerId),
            eq(customerIdentities.kind, "phone"),
          ),
        )
        .limit(1);
      const conversationId = phone ? await latestConversation(tx, row.customerId) : undefined;
      if (!conversationId) {
        return { kind: "none" as const };
      }
      const { action } = await this.deps.outbox.record(tx, {
        customerId: row.customerId,
        kind: "message.send",
        idempotencyKey: key,
        payload: { conversationId, body: LAST_TEXT, notice: true },
        status: "approved",
        grant: allowMessageToCustomer("the fixed last text of a buyer's deletion"),
      });
      return { kind: "text" as const, text: { id: action.id, status: action.status } };
    });
    if (decided.kind === "moved") {
      // Another carrying-on moved the job on meanwhile: the loop reads where it stands now.
      return true;
    }
    if (decided.kind === "none") {
      return this.advance(row, "rows");
    }
    const scope = customerScope(this.deps.db, row.customerId);
    let text = decided.text;
    if (text.status === "approved") {
      await this.deps.outbox.dispatch(scope, text.id);
      const textId = text.id;
      const [now] = await systemRun(this.deps.db, (tx) =>
        tx
          .select({ id: actions.id, status: actions.status })
          .from(actions)
          .where(eq(actions.id, textId))
          .limit(1),
      );
      text = now ?? text;
    }
    if (text.status === "approved" || text.status === "sending") {
      return this.wait(row, "last_text_sending");
    }
    return this.advance(row, "rows");
  }

  private async read(deletionId: string): Promise<DeletionRow | undefined> {
    const [row] = await systemRun(this.deps.db, (tx) =>
      tx
        .select({
          id: deletions.id,
          customerId: deletions.customerId,
          step: deletions.step,
          waitingReason: deletions.waitingReason,
        })
        .from(deletions)
        .where(eq(deletions.id, deletionId))
        .limit(1),
    );
    if (!row) {
      return undefined;
    }
    if (row.step === "done" || !row.customerId) {
      return { ...row, step: "done", customerId: "" };
    }
    return { ...row, step: row.step, customerId: row.customerId };
  }

  /** Moves the job on from the row's step, only while it still stands there. Always true. */
  private async advance(row: DeletionRow, to: WaitingStep): Promise<boolean> {
    await systemRun(this.deps.db, (tx) =>
      tx
        .update(deletions)
        .set({ step: to, waitingReason: null })
        .where(and(eq(deletions.id, row.id), eq(deletions.step, row.step))),
    );
    return true;
  }

  /**
   * Leaves the job waiting at the row's step, for a fixed word of ours. Logged when the word is new
   * for the step, with the deletion's id and nothing of the buyer's. Always false.
   */
  private async wait(row: DeletionRow, reason: WaitingReason): Promise<boolean> {
    if (row.waitingReason === reason) {
      return false;
    }
    await systemRun(this.deps.db, (tx) =>
      tx
        .update(deletions)
        .set({ waitingReason: reason })
        .where(and(eq(deletions.id, row.id), eq(deletions.step, row.step))),
    );
    this.log(waitingLine(row.id, row.step, reason));
    return false;
  }

  private log(line: string): void {
    (this.deps.log ?? console.info)(line);
  }
}

/**
 * Whether the buyer's own texts that the door ended unrun said STOP, read by the opt-out reader's own
 * function: the last of them that turns unasked texts off or on decides, and a START recovered late
 * decides nothing. A STOP still waiting for its run when the door closed is the buyer's STOP, and
 * they are sent no last text.
 */
async function stopEndedAtDoor(tx: Tx, customerId: string): Promise<boolean> {
  const ended = await tx
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.customerId, customerId),
        eq(events.type, "message.received"),
        eq(events.status, "dropped"),
        eq(events.error, CLOSING_NOT_RUN),
      ),
    )
    .orderBy(asc(events.arrival));
  let said: "off" | "on" | undefined;
  for (const { payload } of ended) {
    const word = typeof payload.body === "string" ? readOptOut(payload.body) : undefined;
    // A text the provider recovered late (MessageReceived.late) may be older than a STOP the buyer
    // sent since: it can turn texts off and never on, as in the opt-out gate.
    said = (payload.late === true && word === "on" ? undefined : word) ?? said;
  }
  return said === "off";
}

/**
 * The buyer's thread the last text goes to: the one their latest text came in on, or else any of
 * theirs. Read as the owner, naming the buyer, in the transaction that records the text.
 */
async function latestConversation(tx: Tx, customerId: string): Promise<string | undefined> {
  const [latest] = await tx
    .select({ conversationId: messages.conversationId })
    .from(messages)
    .where(and(eq(messages.customerId, customerId), eq(messages.direction, "in")))
    .orderBy(desc(messages.seq))
    .limit(1);
  if (latest) {
    return latest.conversationId;
  }
  const [any] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.customerId, customerId))
    .limit(1);
  return any?.id;
}

/** A deletion as the job reads it: an unfinished one names its buyer. */
interface DeletionRow {
  id: string;
  customerId: string;
  step: DeletionStep;
  waitingReason: string | null;
}

/** One unfinished deletion, as `npm run deletions` prints it: our own id, times and fixed words. */
export interface UnfinishedDeletion {
  id: string;
  requestedAt: Date;
  step: WaitingStep;
  waitingReason: string | null;
  stuckAt: Date | null;
}

/** Every unfinished deletion, oldest first, for the command. At most `limit`. Nothing of a buyer. */
export async function unfinishedDeletions(db: Db, limit = 200): Promise<UnfinishedDeletion[]> {
  const rows = await systemRun(db, (tx) =>
    tx
      .select({
        id: deletions.id,
        requestedAt: deletions.requestedAt,
        step: deletions.step,
        waitingReason: deletions.waitingReason,
        stuckAt: deletions.stuckAt,
      })
      .from(deletions)
      .where(ne(deletions.step, "done"))
      .orderBy(asc(deletions.requestedAt), asc(deletions.id))
      .limit(limit),
  );
  return rows.flatMap((row) => (row.step === "done" ? [] : [{ ...row, step: row.step }]));
}

/** The steps after the door, in order. */
const STEP_ORDER: readonly WaitingStep[] = ["provider", "last_text", "rows"];

/**
 * How long a recorded ask of the payment provider holds off another: longer than the adapter's own
 * time limit on one request (ten seconds for Stripe), so a request still at the provider is never
 * joined by a second. Housekeeping carries on once a minute, so a refused or unknown ask is asked
 * again, after a fresh reading, at the pass after this.
 */
export const ASK_HELD_MS = 60_000;

/** How long a finished deletion's row, and the keyed hash of the number in it, is kept. */
export const KEPT_AFTER_DONE_MS = 30 * 24 * 60 * 60_000;

/** What one pass of continueAll did. */
export interface DeletionPass {
  /** Deletions carried on. */
  carried: number;
  /** Of those, the ones that finished. */
  finished: number;
  /** Deletions the owner was told of this pass. */
  stuck: number;
  /** Finished deletions' rows deleted after thirty days. */
  removed: number;
}

/** The one line logged when a deletion could not be carried on: its id, fixed words, the error's class. */
export function carryFailedLine(deletionId: string, error: unknown): string {
  return `deletion ${deletionId}: could not be carried on, and the next housekeeping carries it on (${failureText(error)})`;
}

/**
 * Our fixed words for why a step waits (docs/deletion.md, "Why a step waits"). Never a provider's
 * words or id. The CHECK on deletions.waiting_reason holds the column to such words.
 */
export const WAITING_REASONS = [
  "payments_off",
  "other_provider",
  "provider_unreachable",
  "provider_key_refused",
  "provider_rate_limited",
  "provider_refused",
  "provider_outcome_unknown",
  "provider_customer_unknown",
  "provider_asked_recently",
  "last_text_sending",
  "pass_rows",
] as const;

export type WaitingReason = (typeof WAITING_REASONS)[number];

/**
 * The word for a delete request that did not end in done: a refusal with a reason, by its class
 * (the key refused, the provider limiting requests, anything else refused), or an unknown outcome.
 */
function refusalWord(error: unknown): WaitingReason {
  const status = error instanceof PaymentsError ? error.details.status : undefined;
  if (status === undefined) {
    return "provider_outcome_unknown";
  }
  if (status === 401 || status === 403) {
    return "provider_key_refused";
  }
  return status === 429 ? "provider_rate_limited" : "provider_refused";
}

/** The one line logged when a step comes to wait for a new reason. */
export function waitingLine(deletionId: string, step: DeletionStep, reason: string): string {
  return `deletion ${deletionId}: waits at the ${step} step: ${reason}`;
}

/** The one line logged when a deletion's rows are gone. */
export function doneLine(deletionId: string): string {
  return `deletion ${deletionId}: done, every row of the buyer's is gone`;
}
