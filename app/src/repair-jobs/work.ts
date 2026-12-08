// The seam between a paid repair job and the shops side (docs/repair-job.md, "The seam"): what
// finds shops for a job and calls them, and what it hands back. The lead wires RepairJobWork to the
// shops service (src/shops/) at the merge; until then the stand-in below answers.
//
// The order, all of it driven by this folder:
// 1. Once the job is paid, start(job) is called once (the claim is the job row's shops_asked_at):
//    it finds shops and answers them. The job page shows them for the customer's approval, each
//    with its number, the purpose of the call and what will be shared.
// 2. The customer approves on the job page (a POST, the web's one button; a customer with no
//    texting approves nowhere else): approve(job, shops) hands the approval over, the job is
//    marked working, and then place(job) has the calls made (src/repair-jobs/shops-work.ts).
// 3. For every call, the shops side calls recordJobOutcome (src/repair-jobs/service.ts) with the
//    call's own id and its outcome (ShopCallOutcome's shape in src/shops/caller.ts), and callsDone
//    once it will make no more. The job ends then, or when its days run out, whichever is first.

/** A job as the shops side is told of it: what to ask for and where. */
export interface RepairJobFacts {
  jobId: string;
  customerId: string;
  vehicleYear: number | null;
  vehicleMake: string | null;
  vehicleModel: string | null;
  /** The estimate's lines in plain words: what each shop is asked to quote. */
  jobLines: readonly string[];
  zip: string;
  mileage: number | null;
  /** When the job's days run out: no outcome after this changes the job. */
  endsBy: Date;
}

/** One shop found for a job, as the job page shows it for approval. */
export interface ProposedShop {
  shopId: string;
  name: string;
  /** The number it will be called on, in E.164. */
  phone: string;
  /** Its town and state, or the line the shops side gives. */
  place: string;
}

/** What the shops side does for a repair job. */
export interface RepairJobWork {
  /**
   * Finds shops for the job and answers them, for the customer's approval. Called once, after
   * payment. An empty answer, or a throw, ends the job as not started, refunded in full.
   */
  start(job: RepairJobFacts): Promise<ProposedShop[]>;
  /**
   * The customer approved calling these shops for the job. Must be idempotent for one job: the
   * customer's press can arrive twice, and the job is marked working only after this resolves.
   */
  approve(job: RepairJobFacts, shops: readonly ProposedShop[]): Promise<void>;
  /**
   * The job is marked working: hands its approved calls to the caller. Asked once after the
   * approval, and again by housekeeping for a working job whose calls are not done, so a crash
   * between the two steps places nothing twice and loses no call. Placing twice places once.
   */
  place?(job: RepairJobFacts): Promise<void>;
  /**
   * Whether `callId` is a call the shops side stored for this job, to this shop: an outcome is
   * taken for a job only then, so no id from elsewhere can count as a job's quote. A seam without
   * it (the stand-in, outside production only) stores no calls, and takes the ids it is given.
   */
  storedCall?(input: { jobId: string; callId: string; shopId: string }): Promise<boolean>;
  /**
   * The job's approval no longer holds (it was canceled or ended between the approval and being
   * marked working): every call stored for it and not yet handed to the caller is refused, so none
   * is ever placed. A call already handed over is left to its outcome.
   */
  withdraw?(job: RepairJobFacts): Promise<void>;
}

/** The most shops a job shows for approval. */
export const SHOPS_MAX = 8;

/**
 * The stand-in, outside production only: three made-up shops near the job, and an approval that
 * records nothing. It never calls anyone. Tests and the demo record outcomes themselves.
 */
export class StandInRepairJobWork implements RepairJobWork {
  readonly started: string[] = [];
  readonly approved: string[] = [];
  /** Set by a test to answer no shops, or to throw. */
  answer: "shops" | "none" | "throw" = "shops";

  async start(job: RepairJobFacts): Promise<ProposedShop[]> {
    this.started.push(job.jobId);
    if (this.answer === "throw") {
      throw new Error("the stand-in shops side is set to fail");
    }
    if (this.answer === "none") {
      return [];
    }
    return [
      { shopId: "standin-1", name: "Example Auto Care", phone: "+13055550101", place: "Example" },
      {
        shopId: "standin-2",
        name: "Example Brake & Tire",
        phone: "+13055550102",
        place: "Example",
      },
      { shopId: "standin-3", name: "Example Motor Works", phone: "+13055550103", place: "Example" },
    ];
  }

  async approve(job: RepairJobFacts): Promise<void> {
    if (!this.approved.includes(job.jobId)) {
      this.approved.push(job.jobId);
    }
  }
}
