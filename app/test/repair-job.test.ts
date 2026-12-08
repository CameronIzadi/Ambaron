// The one-off repair job (docs/repair-job.md): its checkout, its payment from Stripe's own fresh
// answer, the shops side asked once, the customer's approval, the calls' outcomes, and its end by
// the guarantee, with the one refund in full and the emails each end sends.

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FakePayments } from "../src/billing/payments.js";
import { type CheckResult, saveCheck } from "../src/check/store.js";
import type { Database } from "../src/db/client.js";
import { ownerFaults } from "../src/db/schema/live.js";
import { repairJobOutcomes, repairJobs } from "../src/db/schema/repair.js";
import { actions } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { RepairJobs } from "../src/repair-jobs/service.js";
import { cancelJob, refundDoor } from "../src/repair-jobs/store.js";
import { StandInRepairJobWork } from "../src/repair-jobs/work.js";
import { none, type sampleRepair } from "./check-sample.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { deliver, paidState } from "./pass-helpers.js";
import { repairResult } from "./repair-job-fixtures.js";
import { webCustomer } from "./watch-mail-fixtures.js";

const POSTAL = "100 Example Street, Miami, FL 33101";
const DAY = 24 * 60 * 60_000;

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

function jobHarness(): Harness {
  return harness(database, {
    settings: {
      CHECK: "stand-in",
      REPAIR_JOB: "stand-in",
      BUYER_MAIL: "stand-in",
      ALERT_MAIL_POSTAL_ADDRESS: POSTAL,
    },
  });
}

function fake(h: Harness): FakePayments {
  const payments = h.ambaron.fakePayments;
  if (!payments) {
    throw new Error("the stand-in payments should be on");
  }
  return payments;
}

interface Setup {
  customerId: string;
  checkId: string;
  jobs: RepairJobs;
  work: StandInRepairJobWork;
}

async function setup(
  h: Harness,
  result: CheckResult = repairResult(),
): Promise<Setup & { check: Awaited<ReturnType<typeof saveCheck>> }> {
  const { customerId } = await webCustomer(h.ambaron.db);
  const check = await saveCheck(h.ambaron.db, {
    result,
    now: h.clock.now(),
    settings: h.ambaron.config,
  });
  const work = new StandInRepairJobWork();
  const jobs = new RepairJobs({
    db: h.ambaron.db,
    clock: h.clock,
    outbox: h.ambaron.outbox,
    payments: h.ambaron.fakePayments,
    billing: h.ambaron.billing,
    work,
    settings: h.ambaron.config,
    log: () => {},
  });
  return { customerId, checkId: check.id, check, jobs, work };
}

/** A checkout made for the job, and its id. */
async function offered(_h: Harness, s: Awaited<ReturnType<typeof setup>>): Promise<string> {
  const start = await s.jobs.startCheckout({
    customerId: s.customerId,
    check: s.check,
    zip: "33101",
    mileage: 52_000,
  });
  if (start.kind !== "checkout") {
    throw new Error(`no checkout: ${JSON.stringify(start)}`);
  }
  return start.jobId;
}

/** The job's checkout paid at the stand-in Stripe, and the job followed. */
async function paid(
  h: Harness,
  s: Awaited<ReturnType<typeof setup>>,
  over: Parameters<typeof paidState>[0] = {},
): Promise<string> {
  const jobId = await offered(h, s);
  const made = fake(h).repairJobCheckouts.find((one) => one.jobId === jobId);
  if (!made) {
    throw new Error("no checkout at the stand-in");
  }
  fake(h).passPresent.set(
    made.sessionId,
    paidState({ amountPaidCents: 1500, providerPaymentId: `pi_job_${jobId.slice(0, 8)}`, ...over }),
  );
  await s.jobs.follow(s.customerId, jobId);
  return jobId;
}

async function jobRow(h: Harness, jobId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(repairJobs).where(eq(repairJobs.id, jobId)),
  );
  if (!row) {
    throw new Error("no job row");
  }
  return row;
}

async function refundActions(h: Harness, jobId: string) {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(actions).where(eq(actions.kind, "refund.repair_job")),
  );
  return rows.filter((row) => (row.payload as { jobId?: string }).jobId === jobId);
}

async function mailEvents(h: Harness, customerId: string): Promise<string[]> {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ payload: actions.payload, status: actions.status })
      .from(actions)
      .where(and(eq(actions.customerId, customerId), eq(actions.kind, "mail.send"))),
  );
  return rows
    .map((row) => (row.payload as { repairJob?: { event: string } }).repairJob?.event ?? "")
    .sort();
}

function refundsAt(h: Harness, jobId: string) {
  return [...fake(h).refundRecords.values()]
    .flat()
    .filter((record) => record.repairJobId === jobId);
}

describe("a repair job's checkout", () => {
  it("is made for the bound customer at the job's price, and stored as offered", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await offered(h, s);
    const job = await jobRow(h, jobId);
    expect(job.status).toBe("offered");
    expect(job.priceCents).toBe(1500);
    expect(job.estimateTotalCents).toBe(45_000);
    expect(job.jobLines).toEqual(["Front brake pads", "Replace front brake pads"]);
    expect([job.vehicleYear, job.vehicleMake, job.vehicleModel]).toEqual([2019, "Toyota", "Camry"]);
    expect(job.zip).toBe("33101");
    expect(job.mileage).toBe(52_000);
    expect(fake(h).repairJobCheckouts.at(-1)?.returnPath).toBe(`/repair-jobs/${jobId}`);
  });

  it("refuses an estimate whose total was not read, and makes no checkout", async () => {
    const h = jobHarness();
    const reading = repairResult();
    const s = await setup(h, {
      ...reading,
      reading: { ...(reading.reading as ReturnType<typeof sampleRepair>), total: none },
    } as CheckResult);
    const before = fake(h).repairJobCheckouts.length;
    const start = await s.jobs.startCheckout({
      customerId: s.customerId,
      check: s.check,
      zip: "33101",
      mileage: null,
    });
    expect(start).toEqual({ kind: "refused", why: "no_total" });
    expect(fake(h).repairJobCheckouts.length).toBe(before);
  });

  it("expires a checkout whose price is not the setting's, and stores nothing", async () => {
    const h = jobHarness();
    const s = await setup(h);
    fake(h).repairJobPriceCents = 999;
    const start = await s.jobs.startCheckout({
      customerId: s.customerId,
      check: s.check,
      zip: "33101",
      mileage: null,
    });
    expect(start).toEqual({ kind: "refused", why: "failed" });
    const made = fake(h).repairJobCheckouts.at(-1);
    expect(made && fake(h).passPresent.get(made.sessionId)).toEqual({ kind: "expired" });
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(repairJobs).where(eq(repairJobs.customerId, s.customerId)),
    );
    expect(rows).toEqual([]);
  });

  it("expires the customer's earlier open checkout before a new one", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const first = await offered(h, s);
    const second = await offered(h, s);
    expect(second).not.toBe(first);
    expect((await jobRow(h, first)).status).toBe("ended");
    expect((await jobRow(h, first)).endReason).toBe("checkout_expired");
    expect((await jobRow(h, second)).status).toBe("offered");
  });

  it("answers the job already paid for the same check, and never makes a second checkout", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    expect((await jobRow(h, jobId)).checkId).toBe(s.checkId);
    const before = fake(h).repairJobCheckouts.length;
    for (const step of ["paid", "working"] as const) {
      if (step === "working") {
        expect(await s.jobs.approve(s.customerId, jobId)).toBe("approved");
      }
      const again = await s.jobs.startCheckout({
        customerId: s.customerId,
        check: s.check,
        zip: "33101",
        mileage: null,
      });
      expect(again).toEqual({ kind: "job", jobId });
    }
    expect(fake(h).repairJobCheckouts.length).toBe(before);
    // Another check of the same customer is a job of its own.
    const other = await saveCheck(h.ambaron.db, {
      result: repairResult(60_000),
      now: h.clock.now(),
      settings: h.ambaron.config,
    });
    const start = await s.jobs.startCheckout({
      customerId: s.customerId,
      check: other,
      zip: "33101",
      mileage: null,
    });
    expect(start.kind).toBe("checkout");
  });

  it("holds one job not ended for a customer and a check in the database", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    const job = await jobRow(h, jobId);
    const second = (checkId: string) =>
      systemRun(h.ambaron.db, (tx) =>
        tx.insert(repairJobs).values({
          customerId: s.customerId,
          checkId,
          status: "offered",
          jobLines: job.jobLines,
          estimateTotalCents: job.estimateTotalCents,
          zip: job.zip,
          priceCents: job.priceCents,
          provider: job.provider,
          providerSessionId: `cs_second_${checkId.slice(0, 8)}`,
        }),
      );
    await expect(second(s.checkId)).rejects.toThrow();
    // The same row for another check is taken: the index is what refused it.
    await expect(second("6e2b1c3d-4a5f-4b6c-8d7e-9f0a1b2c3d4e")).resolves.toBeDefined();
  });

  it("is paid only from the provider's fresh answer, and asks the shops side once", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await offered(h, s);
    // Open at the provider: still offered, whatever the page says.
    expect((await s.jobs.follow(s.customerId, jobId))?.status).toBe("offered");
    const made = fake(h).repairJobCheckouts.find((one) => one.jobId === jobId);
    fake(h).passPresent.set(
      made?.sessionId ?? "",
      paidState({ amountPaidCents: 1500, providerPaymentId: "pi_job_once" }),
    );
    const job = await s.jobs.follow(s.customerId, jobId);
    expect(job?.status).toBe("paid");
    expect(job?.amountPaidCents).toBe(1500);
    expect(job?.shops?.map((shop) => shop.name)).toEqual([
      "Example Auto Care",
      "Example Brake & Tire",
      "Example Motor Works",
    ]);
    expect(job?.endsBy?.getTime()).toBe(job?.paidAt ? job.paidAt.getTime() + 7 * DAY : Number.NaN);
    await s.jobs.follow(s.customerId, jobId);
    expect(s.work.started).toEqual([jobId]);
    expect(await mailEvents(h, s.customerId)).toEqual(["paid"]);
  });

  it("is not the customer's for another customer", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await offered(h, s);
    const other = await webCustomer(h.ambaron.db);
    expect(await s.jobs.job(other.customerId, jobId)).toBeUndefined();
    expect(await s.jobs.follow(other.customerId, jobId)).toBeUndefined();
    expect(await s.jobs.cancel(other.customerId, jobId)).toBe(false);
    expect(await s.jobs.approve(other.customerId, jobId)).toBe("not_ready");
  });
});

describe("a repair job's guarantee", () => {
  it("ends with the saving found when a shop quotes less, and refunds nothing", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    expect(await s.jobs.approve(s.customerId, jobId)).toBe("approved");
    expect((await jobRow(h, jobId)).status).toBe("working");
    expect(s.work.approved).toEqual([jobId]);
    expect(
      await s.jobs.recordJobOutcome({
        jobId,
        shopId: "standin-2",
        callId: "call-1",
        outcome: {
          kind: "quoted",
          amountCents: 38_000,
          summary: "Pads and labor",
          transcriptId: "t1",
        },
      }),
    ).toBe("recorded");
    // The same call's outcome again records nothing.
    expect(
      await s.jobs.recordJobOutcome({
        jobId,
        shopId: "standin-2",
        callId: "call-1",
        outcome: { kind: "quoted", amountCents: 1, summary: "x", transcriptId: "t1" },
      }),
    ).not.toBe("recorded");
    await s.jobs.recordJobOutcome({
      jobId,
      shopId: "standin-1",
      callId: "call-2",
      outcome: { kind: "voicemail", transcriptId: null },
    });
    expect(await s.jobs.callsDone(jobId)).toBe(true);
    const job = await jobRow(h, jobId);
    expect(job.status).toBe("ended");
    expect(job.endReason).toBe("saving_found");
    expect(job.bestQuoteCents).toBe(38_000);
    expect(job.bestShopId).toBe("standin-2");
    expect(job.savingCents).toBe(7_000);
    expect(job.refundState).toBeNull();
    expect(await refundActions(h, jobId)).toEqual([]);
    expect(await mailEvents(h, s.customerId)).toEqual(["paid", "saving_found"]);
    // The emails go to the account's proved address, in code's words, with the job's page.
    const mail = h.ambaron.fakeBuyerMail?.sent.find(
      (one) => one.subject === "A shop quoted less for your repair",
    );
    expect(mail?.text).toContain(
      "A shop quoted $380 for your repair, $70 less than your estimate.",
    );
    expect(mail?.text).toContain(
      `See your quote request: https://ambaron.test/repair-jobs/${jobId}`,
    );
    expect(mail?.html).toContain(`https://ambaron.test/repair-jobs/${jobId}`);
  });

  it("refunds in full when no shop quotes less, and settles from Stripe's record", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    await s.jobs.approve(s.customerId, jobId);
    await s.jobs.recordJobOutcome({
      jobId,
      shopId: "standin-1",
      callId: "call-1",
      outcome: { kind: "quoted", amountCents: 46_000, summary: "Higher", transcriptId: "t1" },
    });
    await s.jobs.callsDone(jobId);
    const job = await jobRow(h, jobId);
    expect(job.endReason).toBe("no_saving");
    expect(job.refundAmountCents).toBe(1500);
    const sent = await refundActions(h, jobId);
    expect(sent.map((row) => row.status)).toEqual(["sent"]);
    expect(refundsAt(h, jobId).map((record) => record.amountCents)).toEqual([1500]);
    expect((await jobRow(h, jobId)).refundState).toBe("requested");
    // Housekeeping reads Stripe's record once the read is due, and the refund has gone through.
    h.clock.advanceMinutes(11);
    await h.ambaron.repairJobs?.housekeeping();
    await s.jobs.housekeeping();
    expect((await jobRow(h, jobId)).refundState).toBe("gone_through");
    expect(await mailEvents(h, s.customerId)).toEqual(["no_saving", "paid"]);
  });

  it("ends as no saving, refunded, when the days run out with the calls never approved", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    h.clock.advanceMinutes(7 * 24 * 60 + 1);
    expect(await s.jobs.settleDue()).toBeGreaterThanOrEqual(1);
    const job = await jobRow(h, jobId);
    expect(job.endReason).toBe("no_saving");
    expect(refundsAt(h, jobId).length).toBe(1);
  });

  it("takes no outcome for a job that is not working, or after its days", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    const outcome = { kind: "no_answer" as const, transcriptId: null };
    expect(
      await s.jobs.recordJobOutcome({ jobId, shopId: "standin-1", callId: "c0", outcome }),
    ).not.toBe("recorded");
    await s.jobs.approve(s.customerId, jobId);
    h.clock.advanceMinutes(7 * 24 * 60 + 1);
    expect(
      await s.jobs.recordJobOutcome({ jobId, shopId: "standin-1", callId: "c1", outcome }),
    ).not.toBe("recorded");
    const kept = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(repairJobOutcomes).where(eq(repairJobOutcomes.jobId, jobId)),
    );
    expect(kept).toEqual([]);
  });

  it("never counts a quote from a shop that is not the job's", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    await s.jobs.approve(s.customerId, jobId);
    await s.jobs.recordJobOutcome({
      jobId,
      shopId: "somewhere-else",
      callId: "c1",
      outcome: { kind: "quoted", amountCents: 10_000, summary: "x", transcriptId: "t" },
    });
    await s.jobs.callsDone(jobId);
    expect((await jobRow(h, jobId)).endReason).toBe("no_saving");
  });
});

describe("a repair job that does not go ahead", () => {
  it("is cancelled with a full refund before the calls are approved, and not after", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    expect(await s.jobs.cancel(s.customerId, jobId)).toBe(true);
    const job = await jobRow(h, jobId);
    expect([job.status, job.endReason]).toEqual(["ended", "cancelled"]);
    expect(refundsAt(h, jobId).map((record) => record.amountCents)).toEqual([1500]);
    expect(await s.jobs.cancel(s.customerId, jobId)).toBe(false);
    expect(refundsAt(h, jobId).length).toBe(1);

    const t = await setup(h);
    const working = await paid(h, t);
    await t.jobs.approve(t.customerId, working);
    expect(await t.jobs.cancel(t.customerId, working)).toBe(false);
    expect((await jobRow(h, working)).status).toBe("working");
  });

  it("ends as not started, refunded, when the shops side finds no shops or fails", async () => {
    for (const answer of ["none", "throw"] as const) {
      const h = jobHarness();
      const s = await setup(h);
      s.work.answer = answer;
      const jobId = await paid(h, s);
      const job = await jobRow(h, jobId);
      expect([job.status, job.endReason]).toEqual(["ended", "not_started"]);
      expect(refundsAt(h, jobId).length).toBe(1);
      expect(await mailEvents(h, s.customerId)).toContain("not_started");
    }
  });

  it("stops at a dispute and tells the owner, and refunds nothing", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    const made = fake(h).repairJobCheckouts.find((one) => one.jobId === jobId);
    const present = fake(h).passPresent.get(made?.sessionId ?? "");
    if (present?.kind !== "paid") {
      throw new Error("the stand-in should hold a paid checkout");
    }
    fake(h).passPresent.set(made?.sessionId ?? "", { ...present, disputed: true });
    await s.jobs.follow(s.customerId, jobId);
    const job = await jobRow(h, jobId);
    expect([job.status, job.endReason]).toEqual(["ended", "disputed"]);
    expect(refundsAt(h, jobId)).toEqual([]);
    const faults = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(ownerFaults).where(eq(ownerFaults.about, jobId)),
    );
    expect(faults.map((fault) => fault.fault)).toEqual(["repair_job_disputed"]);
  });

  it("ends when the payment was refunded in full by hand, and sends no refund of its own", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    const made = fake(h).repairJobCheckouts.find((one) => one.jobId === jobId);
    const present = fake(h).passPresent.get(made?.sessionId ?? "");
    if (present?.kind !== "paid") {
      throw new Error("the stand-in should hold a paid checkout");
    }
    fake(h).passPresent.set(made?.sessionId ?? "", { ...present, refundedCents: 1500 });
    await s.jobs.follow(s.customerId, jobId);
    const job = await jobRow(h, jobId);
    expect([job.status, job.endReason]).toEqual(["ended", "refunded_at_provider"]);
    expect(refundsAt(h, jobId)).toEqual([]);
  });

  it("starts no work for a payment first seen already disputed or refunded in full", async () => {
    for (const over of [{ disputed: true }, { refundedCents: 1500 }]) {
      const h = jobHarness();
      const s = await setup(h);
      const jobId = await paid(h, s, over);
      const job = await jobRow(h, jobId);
      expect(job.status).toBe("ended");
      expect(job.endReason).toBe(over.disputed ? "disputed" : "refunded_at_provider");
      expect(job.amountPaidCents).toBe(1500);
      expect(s.work.started).toEqual([]);
      expect(job.shops).toBeNull();
      expect(refundsAt(h, jobId)).toEqual([]);
      expect(await mailEvents(h, s.customerId)).toEqual(
        over.disputed ? [] : ["refunded_at_provider"],
      );
      const faults = await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(ownerFaults).where(eq(ownerFaults.about, jobId)),
      );
      expect(faults.map((fault) => fault.fault)).toEqual(
        over.disputed ? ["repair_job_disputed"] : [],
      );
    }
  });

  it("hands a refund Stripe refused to the owner, and never sends it again", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    fake(h).refundAnswer = "refused";
    fake(h).refusalCode = "charge_disputed";
    await s.jobs.cancel(s.customerId, jobId);
    const job = await jobRow(h, jobId);
    expect(job.refundState).toBe("needs_owner");
    expect(job.refundReason).toBe("refused");
    const faults = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(ownerFaults).where(eq(ownerFaults.about, jobId)),
    );
    expect(faults.map((fault) => fault.fault)).toEqual(["repair_job_refund_needs_owner"]);
    fake(h).refundAnswer = "made";
    h.clock.advanceMinutes(24 * 60);
    await s.jobs.housekeeping();
    expect(refundsAt(h, jobId)).toEqual([]);
    expect((await refundActions(h, jobId)).length).toBe(1);
  });
});

describe("a repair job's refund whose outcome is not known", () => {
  it("is read from Stripe and replayed once under its key, never asked about for good", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    fake(h).refundAnswer = "down";
    await s.jobs.cancel(s.customerId, jobId);
    expect((await refundActions(h, jobId)).map((row) => row.status)).toEqual(["unknown"]);
    expect(refundsAt(h, jobId)).toEqual([]);
    expect((await jobRow(h, jobId)).refundState).toBe("requested");
    fake(h).refundAnswer = "made";
    // Ten minutes on, Stripe holds no refund of it: the one replay goes, under the same key.
    h.clock.advanceMinutes(11);
    await s.jobs.housekeeping();
    expect((await refundActions(h, jobId)).map((row) => row.status).sort()).toEqual([
      "sent",
      "unknown",
    ]);
    expect(refundsAt(h, jobId).map((record) => record.amountCents)).toEqual([1500]);
    expect((await jobRow(h, jobId)).refundReplayedAt).not.toBeNull();
    h.clock.advanceMinutes(11);
    await s.jobs.housekeeping();
    expect((await jobRow(h, jobId)).refundState).toBe("gone_through");
  });

  it("is owed a read from the door on, so a stop before the answer still asks again", async () => {
    const h = jobHarness();
    const s = await setup(h);
    const jobId = await paid(h, s);
    // The cancel's refund recorded and never dispatched: claimed as the outbox claims it.
    await cancelJob(h.ambaron.db, h.ambaron.outbox, {
      customerId: s.customerId,
      jobId,
      now: h.clock.now(),
    });
    const [send] = await refundActions(h, jobId);
    if (!send) {
      throw new Error("no refund recorded");
    }
    const claimedAt = h.clock.now();
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(actions)
        .set({ status: "sending", updatedAt: claimedAt })
        .where(eq(actions.id, send.id)),
    );
    expect((await jobRow(h, jobId)).reconcileDueAt).toBeNull();
    const door = await refundDoor(h.ambaron.db, {
      jobId,
      customerId: s.customerId,
      actionId: send.id,
      claimedAt,
      now: h.clock.now(),
    });
    expect(door.open).toBe(true);
    const job = await jobRow(h, jobId);
    expect(job.refundState).toBe("requested");
    expect(job.reconcileDueAt?.getTime()).toBe(h.clock.now().getTime() + 10 * 60_000);
  });
});

describe("a delivery from Stripe about a repair job", () => {
  it("is only a prompt to ask, and pays the job from the provider's answer", async () => {
    const h = jobHarness();
    const jobs = h.ambaron.repairJobs;
    if (!jobs) {
      throw new Error("REPAIR_JOB=stand-in should build the service");
    }
    const { customerId } = await webCustomer(h.ambaron.db);
    const check = await saveCheck(h.ambaron.db, {
      result: repairResult(),
      now: h.clock.now(),
      settings: h.ambaron.config,
    });
    const start = await jobs.startCheckout({ customerId, check, zip: "33101", mileage: null });
    if (start.kind !== "checkout") {
      throw new Error("no checkout");
    }
    const made = fake(h).repairJobCheckouts.find((one) => one.jobId === start.jobId);
    // A delivery that says "paid" while the provider says open changes nothing.
    const event = {
      id: "evt_job_1",
      object: "event",
      type: "checkout.session.completed",
      created: Math.floor(h.clock.now().getTime() / 1000),
      data: { object: { id: made?.sessionId, object: "checkout.session", payment_status: "paid" } },
    };
    const first = await deliver(h, event);
    expect(first.status).toBe(200);
    expect((await jobRow(h, start.jobId)).status).toBe("offered");
    fake(h).passPresent.set(
      made?.sessionId ?? "",
      paidState({ amountPaidCents: 1500, providerPaymentId: "pi_job_hook" }),
    );
    const second = await deliver(h, { ...event, id: "evt_job_2" });
    expect(await second.json()).toEqual({ status: "received" });
    expect((await jobRow(h, start.jobId)).status).toBe("paid");
  });
});
