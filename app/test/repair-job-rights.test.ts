// What the database itself holds a repair job to (drizzle/0093_repair_job_rights.sql): the run
// role reads its own customer's jobs without the provider's ids and writes nothing; every role is
// held to the states' words, forward moves and kept facts; a call's outcome is never changed; and
// only the owner records a job's refund, which then moves only forward.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database, Tx } from "../src/db/client.js";
import { repairJobOutcomes, repairJobs } from "../src/db/schema/repair.js";
import { actions, customers } from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { freshDatabase, refusal } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
  await database.migrate();
});
afterAll(async () => {
  await database.close();
});

const owner = <T>(work: (tx: Tx) => Promise<T>) => systemRun(database.db, work);

async function newCustomer(): Promise<string> {
  const [row] = await owner((tx) =>
    tx.insert(customers).values({}).returning({ id: customers.id }),
  );
  if (!row) {
    throw new Error("no customer");
  }
  return row.id;
}

/** An offered job, as storeOffer writes one. */
async function offeredJob(customerId: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await owner((tx) =>
    tx.insert(repairJobs).values({
      id,
      customerId,
      jobLines: ["Front brake pads"],
      estimateTotalCents: 45_000,
      zip: "33101",
      priceCents: 1500,
      provider: "stand-in",
      providerSessionId: `cs_test_${id.slice(0, 8)}`,
      offeredAt: now,
      updatedAt: now,
    }),
  );
  return id;
}

async function paidJob(customerId: string): Promise<string> {
  const id = await offeredJob(customerId);
  const now = new Date();
  await owner((tx) =>
    tx
      .update(repairJobs)
      .set({
        status: "paid",
        paidAt: now,
        providerPaymentId: `pi_${id.slice(0, 8)}`,
        amountPaidCents: 1500,
        endsBy: new Date(now.getTime() + 7 * 86_400_000),
      })
      .where(eq(repairJobs.id, id)),
  );
  return id;
}

describe("a repair job's rows", () => {
  it("are read by the run role only for its own customer, without the provider's ids, and written by none", async () => {
    const customerId = await newCustomer();
    const jobId = await paidJob(customerId);
    const scope: Scope = customerScope(database.db, customerId);
    const other = customerScope(database.db, await newCustomer());
    const mine = await scope.run((tx) =>
      tx.select({ id: repairJobs.id, status: repairJobs.status }).from(repairJobs),
    );
    expect(mine).toEqual([{ id: jobId, status: "paid" }]);
    expect(await other.run((tx) => tx.select({ id: repairJobs.id }).from(repairJobs))).toEqual([]);
    for (const attempt of [
      () => scope.run((tx) => tx.select({ id: repairJobs.providerPaymentId }).from(repairJobs)),
      () => scope.run((tx) => tx.select({ id: repairJobs.providerSessionId }).from(repairJobs)),
      () => scope.run((tx) => tx.select({ id: repairJobs.providerRefundId }).from(repairJobs)),
      () => scope.run((tx) => tx.update(repairJobs).set({ status: "ended" })),
      () => scope.run((tx) => tx.delete(repairJobs)),
      () =>
        scope.run((tx) =>
          tx.insert(repairJobOutcomes).values({
            customerId,
            jobId,
            shopId: "s",
            callId: "c",
            kind: "no_answer",
            recordedAt: new Date(),
          }),
        ),
    ]) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
  });

  it("hold every role to forward moves, kept facts and an ended job staying ended", async () => {
    const customerId = await newCustomer();
    const jobId = await paidJob(customerId);
    const set = (values: Partial<typeof repairJobs.$inferInsert>) =>
      owner((tx) => tx.update(repairJobs).set(values).where(eq(repairJobs.id, jobId)));
    expect(await refusal(set({ estimateTotalCents: 1 }))).toContain(
      "a repair job keeps its customer, facts and price",
    );
    expect(await refusal(set({ priceCents: 1 }))).toContain(
      "a repair job keeps its customer, facts and price",
    );
    expect(await refusal(set({ providerPaymentId: "pi_other" }))).toContain(
      "a paid repair job keeps its payment",
    );
    expect(await refusal(set({ status: "offered" }))).toMatch(
      /a repair job moves only forward|repair_jobs_values_check/,
    );
    const ended = new Date();
    await set({
      status: "ended",
      endReason: "cancelled",
      endedAt: ended,
      refundState: "owed",
      refundAmountCents: 1500,
    });
    expect(await refusal(set({ status: "working" }))).toMatch(
      /an ended repair job stays ended|a repair job moves only forward/,
    );
    expect(await refusal(set({ endReason: "no_saving" }))).toContain(
      "an ended repair job stays ended as it ended",
    );
    await set({ refundState: "gone_through" });
    expect(await refusal(set({ refundState: "owed" }))).toContain("a settled refund stays settled");
  });

  it("refuse values outside the job's words and pairs", async () => {
    const customerId = await newCustomer();
    const jobId = await offeredJob(customerId);
    const set = (values: Partial<typeof repairJobs.$inferInsert>) =>
      owner((tx) => tx.update(repairJobs).set(values).where(eq(repairJobs.id, jobId)));
    // Paid with no payment; a saving on a job that did not find one; a ZIP code of four digits.
    expect(await refusal(set({ status: "paid" }))).toContain("repair_jobs_values_check");
    expect(await refusal(set({ zip: "3310" }))).toMatch(
      /repair_jobs_values_check|keeps its customer/,
    );
    expect(
      await refusal(
        owner((tx) =>
          tx.execute(
            sql`update repair_jobs set end_reason = 'bogus', status = 'ended', ended_at = now() where id = ${jobId}::uuid`,
          ),
        ),
      ),
    ).toContain("repair_jobs_values_check");
  });

  it("let a customer hold one offered job at a time", async () => {
    const customerId = await newCustomer();
    await offeredJob(customerId);
    expect(await refusal(offeredJob(customerId))).toContain("repair_jobs_one_offered");
  });

  it("keep a call's outcome once, unchanged, and only for a job of the same customer", async () => {
    const customerId = await newCustomer();
    const jobId = await paidJob(customerId);
    const other = await newCustomer();
    const outcome = (who: string, callId: string) =>
      owner((tx) =>
        tx.insert(repairJobOutcomes).values({
          customerId: who,
          jobId,
          shopId: "s1",
          callId,
          kind: "quoted",
          amountCents: 40_000,
          recordedAt: new Date(),
        }),
      );
    await outcome(customerId, "c1");
    expect(await refusal(outcome(customerId, "c1"))).toMatch(/duplicate key|unique/);
    expect(await refusal(outcome(other, "c2"))).toMatch(
      /repair_job_outcomes_job_same_customer|foreign key/,
    );
    expect(
      await refusal(owner((tx) => tx.update(repairJobOutcomes).set({ amountCents: 1 }))),
    ).toContain("a call's outcome is recorded once and never changed");
  });
});

describe("a repair job's refund action", () => {
  it("is recorded only by the owner, names a job, and moves only forward", async () => {
    const customerId = await newCustomer();
    const jobId = await paidJob(customerId);
    const scope = customerScope(database.db, customerId);
    const values = {
      customerId,
      kind: "refund.repair_job" as const,
      idempotencyKey: `repair-job-refund:${jobId}`,
      payload: { jobId },
      status: "approved" as const,
      policyReason: "test",
    };
    expect(await refusal(scope.run((tx) => tx.insert(actions).values(values)))).toMatch(
      /only the owner records a repair job's refund|permission denied/,
    );
    expect(
      await refusal(
        owner((tx) => tx.insert(actions).values({ ...values, payload: { jobId: "x" } })),
      ),
    ).toContain("actions_repair_job_refund_payload");
    const [made] = await owner((tx) =>
      tx.insert(actions).values(values).returning({ id: actions.id }),
    );
    if (!made) {
      throw new Error("no action");
    }
    // A second live refund for the same job is refused.
    expect(
      await refusal(
        owner((tx) =>
          tx
            .insert(actions)
            .values({ ...values, idempotencyKey: `repair-job-refund-replay:${jobId}` }),
        ),
      ),
    ).toContain("actions_one_repair_job_refund");
    const move = (status: "sending" | "sent" | "approved") =>
      scope.run((tx) => tx.update(actions).set({ status }).where(eq(actions.id, made.id)));
    await move("sending");
    expect(await refusal(move("approved"))).toContain("a repair job's refund moves only forward");
    await move("sent");
    expect(await refusal(move("sending"))).toContain(
      "a finished repair job's refund is not changed",
    );
  });
});
