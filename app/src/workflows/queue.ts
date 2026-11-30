/**
 * Word that a customer has work waiting. A job does not name the event to run: whoever
 * takes it runs the buyer's oldest unfinished event first, so their events are handled in the order
 * they arrived whatever order the jobs come in.
 */
export interface Job {
  /** The event whose arrival made this job. Kept for the record, not used to pick the work. */
  eventId: string;
  customerId: string;
}

/**
 * Tells whatever runs events that a customer has one waiting: the worker pool in the server
 * (src/workflows/pool.ts), Inngest when QUEUE=inngest, and the inline queue below elsewhere.
 */
export interface EventQueue {
  enqueue(job: Job): Promise<void>;
}

/**
 * Runs jobs in this process, one at a time and in order, and holds the caller until they are
 * done. For tests, the demo and the eval, which want a text's whole run finished when the
 * text has been delivered. The server does not use it: it holds a provider's webhook open
 * for the whole run and runs every buyer's jobs in one line (src/workflows/pool.ts is what it
 * uses). In "manual" mode nothing runs until drain() is called, so a test can look in between.
 */
export class InlineQueue implements EventQueue {
  readonly pending: Job[] = [];
  readonly failures: { job: Job; error: unknown }[] = [];
  private handler: ((job: Job) => Promise<unknown>) | undefined;
  private draining = false;

  constructor(private readonly mode: "immediate" | "manual" = "immediate") {}

  /** Set after construction, because the runner and the queue need each other. */
  setHandler(handler: (job: Job) => Promise<unknown>): void {
    this.handler = handler;
  }

  async enqueue(job: Job): Promise<void> {
    this.pending.push(job);
    if (this.mode === "immediate") {
      await this.drain();
    }
  }

  async drain(): Promise<void> {
    if (this.draining || !this.handler) {
      return;
    }
    this.draining = true;
    try {
      for (let job = this.pending.shift(); job; job = this.pending.shift()) {
        try {
          await this.handler(job);
        } catch (error) {
          this.failures.push({ job, error });
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
