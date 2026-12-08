// The repair job joined to the shops service (src/repair-jobs/shops-work.ts, docs/repair-job.md,
// "The seam"): a paid job finds shops with the shops' own search and checks, the customer's
// approval stores the calls under the job's origin once, the calls are placed only once the job
// is working, and each call's outcome or refusal comes back to the job, which ends when every call
// is final. The search and the caller are the stand-ins; nothing reaches the network.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FakePayments } from "../src/billing/payments.js";
import { saveCheck } from "../src/check/store.js";
import type { Database } from "../src/db/client.js";
import { repairJobOutcomes, repairJobs } from "../src/db/schema/repair.js";
import { shopCalls } from "../src/db/schema/shops.js";
import { systemRun } from "../src/db/scope.js";
import { callJob } from "../src/repair-jobs/facts.js";
import type { RepairJobs } from "../src/repair-jobs/service.js";
import {
  jobWords,
  placeWords,
  REPAIR_JOB_ORIGIN,
  repairJobShopHook,
} from "../src/repair-jobs/shops-work.js";
import { NoShopCaller, type ShopCaller } from "../src/shops/caller.js";
import { SHOP_JOB_MAX_CHARS } from "../src/voice/shop-caller.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { paidState } from "./pass-helpers.js";
import { repairResult, repairWithLines } from "./repair-job-fixtures.js";
import { webCustomer } from "./watch-mail-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

function joined(settings: Record<string, string> = {}): Harness {
  return harness(database, {
    settings: {
      CHECK: "stand-in",
      SHOPS: "stand-in",
      SHOPS_CALLER: "stand-in",
      REPAIR_JOB: "on",
      BUYER_MAIL: "stand-in",
      ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street, Miami, FL 33101",
      ...settings,
    },
  });
}

function jobsOf(h: Harness): RepairJobs {
  const jobs = h.ambaron.repairJobs;
  if (!jobs) {
    throw new Error("the repair job should be on");
  }
  return jobs;
}

function fake(h: Harness): FakePayments {
  const payments = h.ambaron.fakePayments;
  if (!payments) {
    throw new Error("the stand-in payments should be on");
  }
  return payments;
}

/** A web customer's job for a checked estimate of $450, paid at the stand-in Stripe. */
async function paidJob(
  h: Harness,
  lines?: readonly string[],
): Promise<{ customerId: string; jobId: string }> {
  const { customerId } = await webCustomer(h.ambaron.db);
  const check = await saveCheck(h.ambaron.db, {
    result: lines ? repairWithLines(lines) : repairResult(45_000),
    now: h.clock.now(),
    settings: h.ambaron.config,
  });
  const start = await jobsOf(h).startCheckout({ customerId, check, zip: "33130", mileage: 52_000 });
  if (start.kind !== "checkout") {
    throw new Error(`no checkout: ${JSON.stringify(start)}`);
  }
  const made = fake(h).repairJobCheckouts.find((one) => one.jobId === start.jobId);
  if (!made) {
    throw new Error("no checkout at the stand-in");
  }
  fake(h).passPresent.set(
    made.sessionId,
    paidState({ amountPaidCents: 1500, providerPaymentId: `pi_${start.jobId.slice(0, 8)}` }),
  );
  await jobsOf(h).follow(customerId, start.jobId);
  return { customerId, jobId: start.jobId };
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

async function callsOf(h: Harness, jobId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx.select().from(shopCalls).where(eq(shopCalls.originRef, jobId)),
  );
}

async function outcomesOf(h: Harness, jobId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx.select().from(repairJobOutcomes).where(eq(repairJobOutcomes.jobId, jobId)),
  );
}

describe("a paid repair job's shops", () => {
  it("are found by the shops' own search and listed with each one's number and place", async () => {
    const h = joined();
    const { jobId } = await paidJob(h);
    const job = await jobRow(h, jobId);
    expect(job.status).toBe("paid");
    expect(job.shops?.length).toBe(3);
    for (const shop of job.shops ?? []) {
      expect(shop.phone).toMatch(/^\+1\d{10}$/);
      expect(shop.place).toMatch(/, FL/);
    }
    // No call is stored before the customer approves.
    expect(await callsOf(h, jobId)).toEqual([]);
  });
});

describe("approving a repair job's calls", () => {
  it("stores the calls under the job once, places them once working, and ends on the outcomes", async () => {
    const h = joined();
    const { customerId, jobId } = await paidJob(h);
    expect(await jobsOf(h).approve(customerId, jobId)).toBe("approved");
    // A second press stores and places nothing more.
    expect(await jobsOf(h).approve(customerId, jobId)).toBe("approved");
    const calls = await callsOf(h, jobId);
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.origin === REPAIR_JOB_ORIGIN)).toBe(true);
    expect(calls.every((call) => call.state === "placed")).toBe(true);
    expect(calls.every((call) => call.purpose === "quote")).toBe(true);
    expect((await jobRow(h, jobId)).status).toBe("working");

    const results = h.ambaron.shopResults;
    if (!results) {
      throw new Error("the shops' results should be on");
    }
    const [first, second, third] = calls;
    if (!first || !second || !third) {
      throw new Error("three calls");
    }
    await results.record(first.id, {
      kind: "quoted",
      amountCents: 30_000,
      summary: "Front pads and labor, $300.",
      transcriptId: "t-1",
    });
    // Reported again: idempotent by the call's id, on both sides.
    await results.record(first.id, {
      kind: "quoted",
      amountCents: 30_000,
      summary: "Front pads and labor, $300.",
      transcriptId: "t-1",
    });
    await results.record(second.id, { kind: "no_answer", transcriptId: null });
    expect((await jobRow(h, jobId)).status).toBe("working");
    await results.record(third.id, { kind: "voicemail", transcriptId: null });
    const outcomes = await outcomesOf(h, jobId);
    expect(outcomes).toHaveLength(3);
    expect(outcomes.find((one) => one.callId === first.id)?.amountCents).toBe(30_000);
    const ended = await jobRow(h, jobId);
    expect(ended.status).toBe("ended");
    expect(ended.endReason).toBe("saving_found");
  });

  it("asks each shop to quote the whole estimate, past what the search is given", async () => {
    const h = joined();
    const lines = [
      "Front brake pads and hardware kit",
      "Resurface front rotors both sides",
      "Replace rear brake shoes and drums",
      "Brake fluid flush and bleed system",
    ];
    const { customerId, jobId } = await paidJob(h, lines);
    const whole = lines.join("; ");
    expect(whole.length).toBeGreaterThan(120);
    expect(await jobsOf(h).approve(customerId, jobId)).toBe("approved");
    const calls = await callsOf(h, jobId);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.job === whole)).toBe(true);
  });

  it("settles only from the hook that finds every outcome copied, when two last outcomes race", async () => {
    const h = joined();
    const { customerId, jobId } = await paidJob(h);
    expect(await jobsOf(h).approve(customerId, jobId)).toBe("approved");
    const results = h.ambaron.shopResults;
    if (!results) {
      throw new Error("the shops' results should be on");
    }
    const [first, second, third] = await callsOf(h, jobId);
    if (!first || !second || !third) {
      throw new Error("three calls");
    }
    await results.record(first.id, { kind: "no_answer", transcriptId: null });
    // The second call's quote is committed on the shops side, and its hook has not run yet.
    const quote = {
      kind: "quoted" as const,
      amountCents: 30_000,
      summary: "Front pads and labor, $300.",
      transcriptId: "t-2",
    };
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(shopCalls)
        .set({
          state: "done",
          outcomeKind: "quoted",
          outcome: quote as unknown as Record<string, unknown>,
          outcomeAt: h.clock.now(),
        })
        .where(eq(shopCalls.id, second.id)),
    );
    // The third call's outcome and hook: every call is final, but the quote is not copied yet.
    await results.record(third.id, { kind: "voicemail", transcriptId: null });
    expect((await jobRow(h, jobId)).status).toBe("working");
    // The second call's hook copies the quote, and it is the one that settles.
    const hook = repairJobShopHook({ shops: () => h.ambaron.shops, jobs: () => jobsOf(h) });
    const stored = (await callsOf(h, jobId)).find((call) => call.id === second.id);
    if (!stored) {
      throw new Error("the second call");
    }
    await hook.outcome(stored, quote);
    const ended = await jobRow(h, jobId);
    expect([ended.status, ended.endReason]).toEqual(["ended", "saving_found"]);
    expect(ended.bestQuoteCents).toBe(30_000);
  });

  it("ends the job with no saving when the caller refuses every call", async () => {
    const h = joined();
    // REPAIR_JOB=on is refused with no caller (src/config.ts), so a caller that refuses every
    // call is put in its place here, as one that turned out not configured would answer.
    const service = h.ambaron.shops as unknown as { deps: { caller: ShopCaller } } | undefined;
    if (!service) {
      throw new Error("the shops service should be on");
    }
    service.deps.caller = new NoShopCaller();
    const { customerId, jobId } = await paidJob(h);
    expect(await jobsOf(h).approve(customerId, jobId)).toBe("approved");
    const calls = await callsOf(h, jobId);
    expect(calls.every((call) => call.state === "refused")).toBe(true);
    const outcomes = await outcomesOf(h, jobId);
    expect(outcomes.map((one) => one.kind)).toEqual(["failed", "failed", "failed"]);
    const ended = await jobRow(h, jobId);
    expect(ended.status).toBe("ended");
    expect(ended.endReason).toBe("no_saving");
  });

  it("places by housekeeping the calls of a working job that were never handed over", async () => {
    const h = joined();
    const { customerId, jobId } = await paidJob(h);
    const jobs = jobsOf(h);
    // As if the server stopped between the approval and the placing: approved, never placed.
    const job = await jobRow(h, jobId);
    await h.ambaron.shops?.approveFor({
      customerId,
      origin: REPAIR_JOB_ORIGIN,
      originRef: jobId,
      shopIds: (job.shops ?? []).map((shop) => shop.shopId),
      purpose: "quote",
      vehicle: { modelYear: 2019, make: "Toyota", model: "Camry", trim: null, mileage: null },
      job: "Front brake pads",
    });
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(repairJobs)
        .set({ status: "working", approvedAt: h.clock.now() })
        .where(eq(repairJobs.id, jobId)),
    );
    expect((await callsOf(h, jobId)).every((call) => call.state === "approved")).toBe(true);
    h.clock.advanceMinutes(10);
    await jobs.housekeeping();
    expect((await callsOf(h, jobId)).every((call) => call.state === "placed")).toBe(true);
  });
});

describe("the job's words for the shops side", () => {
  it("joins the estimate's lines into one short job for the search", () => {
    expect(jobWords(["Front brake pads", " ", "Replace front brake pads"])).toBe(
      "Front brake pads; Replace front brake pads",
    );
    expect(jobWords(["x".repeat(200)])).toHaveLength(120);
  });

  it("asks a shop to quote every line of the estimate, and offers no job past what a call says", () => {
    const lines = ["Front brake pads", "Rear rotors", "Brake fluid flush", "Labor"];
    expect(callJob(lines)).toBe("Front brake pads; Rear rotors; Brake fluid flush; Labor");
    const long = ["a".repeat(100), "b".repeat(98)];
    expect(callJob(long)).toHaveLength(SHOP_JOB_MAX_CHARS);
    expect(callJob([...long, "c"])).toBeUndefined();
    expect(callJob([" ", ""])).toBeUndefined();
  });

  it("withdraws the calls and places none when the job is canceled during the approval", async () => {
    const h = joined();
    const { customerId, jobId } = await paidJob(h);
    const jobs = jobsOf(h);
    const shops = h.ambaron.shops;
    if (!shops) {
      throw new Error("the shops service should be on");
    }
    // The customer cancels in another tab while the shops side is storing the approval.
    const approveFor = shops.approveFor.bind(shops);
    shops.approveFor = async (input) => {
      const stored = await approveFor(input);
      expect(await jobs.cancel(customerId, jobId)).toBe(true);
      return stored;
    };
    expect(await jobs.approve(customerId, jobId)).toBe("not_ready");
    const calls = await callsOf(h, jobId);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.state === "refused" && call.refusal === "changed")).toBe(
      true,
    );
    const job = await jobRow(h, jobId);
    expect([job.status, job.endReason]).toEqual(["ended", "cancelled"]);
    // Housekeeping places nothing for it later.
    h.clock.advanceMinutes(10);
    await jobs.housekeeping();
    expect((await callsOf(h, jobId)).every((call) => call.state === "refused")).toBe(true);
  });

  it("calls no shop for a job whose days have run out", async () => {
    const h = joined();
    const { customerId, jobId } = await paidJob(h);
    h.clock.advanceMinutes(7 * 24 * 60 + 1);
    expect(await jobsOf(h).approve(customerId, jobId)).toBe("not_ready");
    expect(await callsOf(h, jobId)).toEqual([]);
  });

  it("takes an outcome only for a call stored for that job and that shop", async () => {
    const h = joined();
    const { customerId, jobId } = await paidJob(h);
    expect(await jobsOf(h).approve(customerId, jobId)).toBe("approved");
    const [call] = await callsOf(h, jobId);
    const other = await paidJob(h);
    if (!call) {
      throw new Error("a call");
    }
    const quote = { kind: "quoted" as const, amountCents: 100, summary: "x", transcriptId: "t" };
    // Another shop's id, a call id of nobody's, and this job's call reported for another job.
    for (const input of [
      { jobId, shopId: "00000000-0000-4000-8000-000000000001", callId: call.id },
      { jobId, shopId: call.shopId, callId: "00000000-0000-4000-8000-000000000002" },
      { jobId: other.jobId, shopId: call.shopId, callId: call.id },
    ]) {
      expect(await jobsOf(h).recordJobOutcome({ ...input, outcome: quote })).toBe("not_its_call");
    }
    expect(await outcomesOf(h, jobId)).toEqual([]);
    expect(await outcomesOf(h, other.jobId)).toEqual([]);
  });

  it("leaves out an estimate line that would read contact details to a shop", async () => {
    const h = joined();
    const check = await saveCheck(h.ambaron.db, {
      result: repairWithLines([
        "Replace front brake pads",
        "Call Dana at 305-555-0142 when done",
        "Invoice to dana@example.com",
        "See www.example-shop.com for warranty",
      ]),
      now: h.clock.now(),
      settings: h.ambaron.config,
    });
    expect(jobsOf(h).factsOf(check)?.jobLines).toEqual(["Replace front brake pads"]);
  });

  it("writes a shop's place from its town, its ZIP's state and its distance", () => {
    expect(placeWords("Miami", "33130", 4)).toBe("Miami, FL, 4 miles");
    expect(placeWords("Miami", "33130", 1)).toBe("Miami, FL, 1 mile");
    expect(placeWords(null, null, null)).toBe("");
  });
});
