// A buyer's deletion (docs/deletion.md): one function that removes a pilot buyer and everything of
// theirs, as a small stored job. Owner-role code, built in src/app.ts and reached only from there:
// no tool, no model and nothing in src/agent/ can start or carry on a deletion. Where the customer
// id comes from (the signed-in session, and only that) is the page's rule.
//
// This file is among those allowed systemRun (test/architecture.test.ts): the deletion reads and
// writes across the buyer's tables as the owner, and its own table has no right for the run role.

import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { type PaymentsAdapter, PaymentsError } from "../billing/payments.js";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { ensureCustomerConversation, lockCustomer } from "../db/queries.js";
import { type DeletionStep, deletions } from "../db/schema/live.js";
import { actions, billingAccounts, customers } from "../db/schema.js";
import { customerScope, systemRun } from "../db/scope.js";
import type { Vault } from "../secrets/vault.js";
import { lastTextKey, standingOf } from "./closing.js";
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
  | { status: "refused"; reason: "has_pass_rows" }
  /** No such buyer, or one already deleted. */
  | { status: "not_found" };

/** What `check` answers, for the page before its button. Read only. */
export type DeletionCheck =
  | { allowed: true; plan: "free" | "plus" }
  | { allowed: false; reason: "has_pass_rows" | "not_found" };

export interface DeletionsDeps {
  db: Db;
  clock: Clock;
  vault: Vault;
  outbox: Outbox;
  /** The payment provider's adapter, or undefined when payments are off. */
  payments: PaymentsAdapter | undefined;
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
   */
  async deleteBuyer(customerId: string): Promise<DeletionAnswer> {
    if (!UUID.test(customerId)) {
      return { status: "not_found" };
    }
    const door = await systemRun(this.deps.db, (tx) =>
      closeDoor(tx, { customerId, now: this.deps.clock.now(), vault: this.deps.vault }),
    );
    if (door.kind === "not_found") {
      return { status: "not_found" };
    }
    if (door.kind === "refused") {
      return { status: "refused", reason: "has_pass_rows" };
    }
    return this.carryOn(door.deletionId);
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
      const [buyer] = await tx
        .select({ plan: customers.plan })
        .from(customers)
        .where(eq(customers.id, customerId))
        .limit(1);
      return buyer ? { allowed: true, plan: buyer.plan } : { allowed: false, reason: "not_found" };
    });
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
    // When this reading begins, on the database's clock: a request is made only on a reading that
    // began after the last request was recorded, so two carryings-on at once make one request.
    const readFrom = await systemRun(this.deps.db, async (tx) => {
      const [at] = rowsOf<{ at: string }>(await tx.execute(sql`select now()::text as at`));
      return at?.at ?? "";
    });
    let presence: "present" | "gone";
    try {
      presence = await payments.customerPresence({ providerCustomerId });
    } catch {
      return this.wait(row, "provider_unreachable");
    }
    if (presence === "gone") {
      return this.advance(row, "last_text");
    }
    const asked = await systemRun(this.deps.db, (tx) =>
      tx
        .update(deletions)
        .set({ providerAskedAt: sql`now()` })
        .where(
          and(
            eq(deletions.id, row.id),
            eq(deletions.step, "provider"),
            or(
              isNull(deletions.providerAskedAt),
              lt(deletions.providerAskedAt, sql`${readFrom}::timestamptz`),
            ),
          ),
        )
        .returning({ id: deletions.id }),
    );
    if (asked.length === 0) {
      // Another carrying-on asked after this reading began: its outcome is its own to record.
      return false;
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
    const found = await systemRun(this.deps.db, async (tx) => {
      const [buyer] = await tx
        .select({ unaskedOffAt: customers.unaskedOffAt })
        .from(customers)
        .where(eq(customers.id, row.customerId))
        .limit(1);
      const [text] = await tx
        .select({ id: actions.id, status: actions.status })
        .from(actions)
        .where(eq(actions.idempotencyKey, key))
        .limit(1);
      return { saidStop: !buyer || buyer.unaskedOffAt !== null, text };
    });
    if (!found.text && found.saidStop) {
      return this.advance(row, "rows");
    }
    const scope = customerScope(this.deps.db, row.customerId);
    let text = found.text;
    if (!text) {
      // The buyer's thread is found in their own scope: as the owner, the same question would look
      // across every customer's messages.
      const conversationId = await scope.run((tx) =>
        ensureCustomerConversation(tx, row.customerId),
      );
      text = await systemRun(this.deps.db, async (tx) => {
        await lockCustomer(tx, row.customerId);
        const { action } = await this.deps.outbox.record(tx, {
          customerId: row.customerId,
          kind: "message.send",
          idempotencyKey: key,
          payload: { conversationId, body: LAST_TEXT, notice: true },
          status: "approved",
          grant: allowMessageToCustomer("the fixed last text of a buyer's deletion"),
        });
        return { id: action.id, status: action.status };
      });
    }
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

/** A deletion as the job reads it: an unfinished one names its buyer. */
interface DeletionRow {
  id: string;
  customerId: string;
  step: DeletionStep;
  waitingReason: string | null;
}

/** The steps after the door, in order. */
const STEP_ORDER: readonly WaitingStep[] = ["provider", "last_text", "rows"];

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

/** The plain rows of a query, whichever driver ran it. */
function rowsOf<Row>(result: unknown): Row[] {
  return (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Row[];
}
