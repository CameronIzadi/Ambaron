// Whether a customer's deletion must wait for a repair job (docs/repair-job.md, "Deletion"). A file
// of its own, with nothing but the table, so src/deletion/ can ask it without importing the job's
// service, the outbox or the payments adapter.

import { and, eq, inArray, or } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { repairJobs } from "../db/schema/repair.js";

/**
 * True while the customer has a repair job whose money is not settled: paid and not ended, or
 * ended with a refund that has not gone through or been settled. Its rows hold the only record of
 * what is owed, so the door refuses rather than delete them. An offered job (not yet paid) is not
 * among them, and neither is an ended one with nothing owed.
 */
export async function hasOpenJob(tx: Tx, customerId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: repairJobs.id })
    .from(repairJobs)
    .where(
      and(
        eq(repairJobs.customerId, customerId),
        or(
          inArray(repairJobs.status, ["paid", "working"]),
          inArray(repairJobs.refundState, ["owed", "requested", "needs_owner"]),
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}
