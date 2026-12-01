// The trace's pass of housekeeping: it deletes the steps of runs written more than TRACE_KEPT_DAYS
// ago. The trace holds the buyer's messages a second time, with what the model was given, and the
// privacy policy has to name how long that is kept; OpenAI keeps its API logs "up to 30 days" and
// Anthropic its chats 30 days by default. The run's own record (runs: the model, the token
// counts, the outcome) stays. This works across customers, as the owner role, because finding
// what has run out cannot start from one customer, and the run role may not delete a step.

import { asc, inArray, lt } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import type { Db } from "../db/client.js";
import { runSteps } from "../db/schema.js";
import { systemRun } from "../db/scope.js";

/**
 * The most steps one pass deletes. One delete of a backlog (the first pass after the setting was
 * shortened, or after the server was down) would hold its locks and write its log for as long as
 * it took; the next pass, a minute later, takes the rest.
 */
export const TRACE_SWEEP_BATCH = 5_000;

const DAY_MS = 24 * 60 * 60 * 1000;

export class TraceSweep {
  constructor(
    private readonly deps: {
      db: Db;
      clock: Clock;
      /** TRACE_KEPT_DAYS. */
      keptDays: number;
      /** For tests: the most steps a pass deletes. */
      batch?: number;
    },
  ) {}

  /**
   * Deletes up to one batch of steps written more than `keptDays` before now, oldest first. A step
   * written exactly `keptDays` ago is kept until the next pass.
   */
  async run(): Promise<{ deleted: number }> {
    const before = new Date(this.deps.clock.now().getTime() - this.deps.keptDays * DAY_MS);
    const batch = this.deps.batch ?? TRACE_SWEEP_BATCH;
    return systemRun(this.deps.db, async (tx) => {
      const due = tx
        .select({ id: runSteps.id })
        .from(runSteps)
        .where(lt(runSteps.createdAt, before))
        .orderBy(asc(runSteps.createdAt))
        .limit(batch);
      const deleted = await tx
        .delete(runSteps)
        .where(inArray(runSteps.id, due))
        .returning({ id: runSteps.id });
      return { deleted: deleted.length };
    });
  }
}
