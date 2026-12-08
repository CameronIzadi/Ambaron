// Whether a customer's deletion must wait for a repair job (docs/repair-job.md, "Deletion"). A file
// of its own, with nothing but the table, so src/deletion/ can ask it without importing the job's
// service, the outbox or the payments adapter.

import { and, eq, inArray, or } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { repairJobs } from "../db/schema/repair.js";

/**
 * True while the customer has a repair job whose money is not settled: paid and not ended, or
 * ended with a refund that has not gone through or been settled. Its rows hold the only record of
 * what is owed, so the door refuses rather than delete them. An ended one with nothing owed is not
 * among them.
 *
 * An offered job (a checkout that may still be paid) counts too, for the door and the rows step:
 * the deletion first expires its checkout and ends it from Stripe's fresh answer
 * (closeOfferedJob in offered.ts), and one that could not be settled so holds the door until a
 * fresh ask has ended it. The page's question before the button leaves it out (`offered: false`),
 * since pressing the button is what closes it.
 */
export async function hasOpenJob(
  tx: Tx,
  customerId: string,
  options: { offered: boolean } = { offered: true },
): Promise<boolean> {
  const open: ("offered" | "paid" | "working")[] = options.offered
    ? ["offered", "paid", "working"]
    : ["paid", "working"];
  const [row] = await tx
    .select({ id: repairJobs.id })
    .from(repairJobs)
    .where(
      and(
        eq(repairJobs.customerId, customerId),
        or(
          inArray(repairJobs.status, open),
          inArray(repairJobs.refundState, ["owed", "requested", "needs_owner"]),
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}
