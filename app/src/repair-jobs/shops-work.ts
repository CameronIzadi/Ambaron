// The repair job's seam (src/repair-jobs/work.ts) joined to the shops service (src/shops/,
// docs/shops.md, "The service, for the repair job"). The job finds shops with the same search the
// thread uses, keyed by the job so a second try asks nobody; the customer approves on the job's
// page, and the calls are stored under the origin "repair_job" with the job's id; once the job is
// marked working they are placed, once each, and each outcome or refusal comes back through the
// hook below to the job's own record, which takes one only from a working job.

import { idempotencyKey } from "../core/ids.js";
import type { ShopCallOutcome, ShopCallRefusal } from "../shops/caller.js";
import { zipPlace } from "../shops/distance.js";
import type { ShopCallHook, ShopService } from "../shops/service.js";
import { callJob } from "./facts.js";
import type { JobCallOutcome, RepairJobs } from "./service.js";
import type { ProposedShop, RepairJobFacts, RepairJobWork } from "./work.js";

/** The origin a repair job's calls carry on the shops side. */
export const REPAIR_JOB_ORIGIN = "repair_job";

/** The longest job the search is given, as the thread's tool allows. The calls get the whole job. */
const JOB_MAX = 120;

/** A call that will change no more: its outcome is stored, or it was refused. */
const FINAL_STATES = new Set(["refused", "done"]);

/** A shop's town and state, and how far it is, as the job page shows it: "Example, FL, 4 miles". */
export function placeWords(city: string | null, zip: string | null, miles: number | null): string {
  const state = zip ? zipPlace(zip)?.state : undefined;
  const where = [city, state].filter((part): part is string => Boolean(part)).join(", ");
  const far = miles === null ? "" : miles === 1 ? "1 mile" : `${miles} miles`;
  return [where, far].filter((part) => part.length > 0).join(", ");
}

/**
 * The job's lines as one short job for the search only: which shops do the work. What a shop is
 * asked to quote is the whole job (callJob in facts.ts), never this.
 */
export function jobWords(lines: readonly string[]): string {
  const joined = lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("; ");
  return joined.length <= JOB_MAX ? joined : `${joined.slice(0, JOB_MAX - 1).trimEnd()}…`;
}

/** The shops side, for a paid repair job. */
export class ShopsRepairJobWork implements RepairJobWork {
  constructor(
    private readonly deps: {
      shops: ShopService;
      /** The repair job service, once the app has built it: the hook reports to it. */
      jobs: () => RepairJobs | undefined;
    },
  ) {}

  async start(job: RepairJobFacts): Promise<ProposedShop[]> {
    const { vehicleYear, vehicleMake, vehicleModel } = job;
    const work = jobWords(job.jobLines);
    if (vehicleYear === null || !vehicleMake || !vehicleModel || work.length === 0) {
      // Nothing to search for: the job ends as not started, refunded in full.
      return [];
    }
    const found = await this.deps.shops.findShops({
      customerId: job.customerId,
      // One search for this job: a second try finds the first's answer and asks nobody.
      searchKey: idempotencyKey("repair_job.search", job.jobId),
      carId: null,
      vehicle: { modelYear: vehicleYear, make: vehicleMake, model: vehicleModel, trim: null },
      job: work,
      zip: job.zip,
    });
    if (found.kind !== "found" || found.shown.length === 0) {
      return [];
    }
    const contacts = await this.deps.shops.store.contactsOf(found.shown.map((shop) => shop.shopId));
    const proposed: ProposedShop[] = [];
    for (const shop of found.shown) {
      const contact = contacts.get(shop.shopId);
      if (contact) {
        proposed.push({
          shopId: shop.shopId,
          name: shop.name,
          phone: contact.phone,
          place: placeWords(contact.city, contact.zip, shop.miles),
        });
      }
    }
    return proposed;
  }

  async approve(job: RepairJobFacts, shops: readonly ProposedShop[]): Promise<void> {
    const { vehicleYear, vehicleMake, vehicleModel } = job;
    if (vehicleYear === null || !vehicleMake || !vehicleModel) {
      throw new Error("a repair job with no vehicle cannot be called about");
    }
    const whole = callJob(job.jobLines);
    if (whole === undefined) {
      // A quote for part of the estimate would be measured against its whole total: never asked.
      throw new Error("a repair job's work is longer than a call can ask a shop to quote");
    }
    const approved = await this.deps.shops.approveFor({
      customerId: job.customerId,
      origin: REPAIR_JOB_ORIGIN,
      originRef: job.jobId,
      shopIds: shops.map((shop) => shop.shopId),
      purpose: "quote",
      vehicle: {
        modelYear: vehicleYear,
        make: vehicleMake,
        model: vehicleModel,
        trim: null,
        mileage: job.mileage,
      },
      job: whole,
    });
    if (approved.kind === "capped") {
      // Over the customer's call caps: the job stays paid and unapproved, and its days decide it.
      throw new Error("the customer's shop calls are over their caps");
    }
  }

  async storedCall(input: { jobId: string; callId: string; shopId: string }): Promise<boolean> {
    const calls = await this.deps.shops.store.callsOfOrigin(REPAIR_JOB_ORIGIN, input.jobId);
    return calls.some((call) => call.callId === input.callId && call.shopId === input.shopId);
  }

  async withdraw(job: RepairJobFacts): Promise<void> {
    await this.deps.shops.store.refuseOrigin(REPAIR_JOB_ORIGIN, job.jobId);
  }

  async place(job: RepairJobFacts): Promise<void> {
    const calls = await this.deps.shops.store.callsOfOrigin(REPAIR_JOB_ORIGIN, job.jobId);
    // Handed to the caller once each: a call already claimed is not placed again.
    await this.deps.shops.placeApproved(
      calls.filter((call) => call.state === "approved").map((call) => call.callId),
    );
    // Every shop skipped or refused at once: the job's calls are done now.
    await callsDoneIfFinal(this.deps.shops, this.deps.jobs(), job.jobId);
  }
}

/** The shops side's hook for the repair job's calls: each outcome or refusal to the job's record. */
export function repairJobShopHook(deps: {
  shops: () => ShopService | undefined;
  jobs: () => RepairJobs | undefined;
}): ShopCallHook {
  const report = async (
    call: { id: string; shopId: string; originRef: string | null },
    outcome: JobCallOutcome,
  ): Promise<void> => {
    const jobs = deps.jobs();
    const shops = deps.shops();
    if (!jobs || !shops || call.originRef === null) {
      return;
    }
    // Idempotent by the call's id on the job's side (storeOutcome), as the hook must be.
    await jobs.recordJobOutcome({
      jobId: call.originRef,
      shopId: call.shopId,
      callId: call.id,
      outcome,
    });
    await callsDoneIfFinal(shops, jobs, call.originRef);
  };
  return {
    refused: (call, refusal: ShopCallRefusal | "changed") =>
      report(call, { kind: "failed", cause: refusal }),
    outcome: (call, outcome: ShopCallOutcome) => report(call, outcome),
  };
}

/**
 * Tells the job its calls are done once every call stored for it is refused or has its outcome,
 * and every call that has its outcome has it copied to the job's own record. A call's outcome is
 * committed before its hook copies it, so two last outcomes can see each other's call done: only
 * the hook that finds every copy made settles, and the job is never settled without a quote that
 * came in. A call the caller threw on stays "placing" for good (docs/shops.md), so such a job ends
 * when its days run out instead.
 */
async function callsDoneIfFinal(
  shops: ShopService,
  jobs: RepairJobs | undefined,
  jobId: string,
): Promise<void> {
  if (!jobs) {
    return;
  }
  const calls = await shops.store.callsOfOrigin(REPAIR_JOB_ORIGIN, jobId);
  if (!calls.every((call) => FINAL_STATES.has(call.state))) {
    return;
  }
  const copied = new Set((await jobs.outcomes(jobId)).map((outcome) => outcome.callId));
  if (calls.every((call) => call.state === "refused" || copied.has(call.callId))) {
    await jobs.callsDone(jobId);
  }
}
