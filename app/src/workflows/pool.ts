import { failureText } from "../config.js";
import type { EventQueue, Job } from "./queue.js";
import { Ticker } from "./ticker.js";

/** How often the pool asks the database which buyers have work that nobody holds. */
export const POLL_EVERY_MS = 5_000;

export interface PoolOptions {
  /** How many buyers' jobs run side by side (QUEUE_WORKERS). */
  workers: number;
  /** One job: runs the buyer's unfinished events, oldest first (Runner.processWaiting). */
  handler: (customerId: string) => Promise<unknown>;
  /** The buyers with work nobody holds, oldest first (Router.waitingCustomers). */
  findWaiting: () => Promise<string[]>;
  /** In place of POLL_EVERY_MS. For tests. */
  pollEveryMs?: number;
  log?: (line: string) => void;
  /** The poll's clock for silentMs, in place of performance.now. For tests. */
  now?: () => number;
}

/** What a stop found when it gave up waiting, or when the last job ended. */
export interface PoolStopped {
  /** The buyers whose jobs were still running when the wait ended. */
  stillRunning: string[];
}

/**
 * The in-process queue the server uses. The events table is the queue of record: an event is
 * stored once by the router and claimed by one run at a time (src/agent/runner.ts), so a job
 * here is only a hint that a buyer has work. A hint that is lost costs nothing but time,
 * because the poll asks the database again every few seconds: that is what picks up an event
 * whose hint died with a crashed process, one that another server stored or let go of, and a
 * failed event once the time stored for its next try has come (events.retry_at).
 *
 * Nothing is retried from here. A job that throws is logged and forgotten, and the poll
 * finds its event again.
 */
export class WorkerPool implements EventQueue {
  /** Buyers noted and not yet started, in the order they were first noted. */
  private readonly waiting: string[] = [];
  private readonly noted = new Set<string>();
  private readonly running = new Map<string, Promise<void>>();
  /**
   * Buyers noted while their job ran. An event can arrive just after the job looked for the
   * last time, so each of them runs once more when its job ends.
   */
  private readonly again = new Set<string>();
  private readonly idleWaiters: (() => void)[] = [];
  private readonly poller: Ticker;
  private stopped = false;

  constructor(private readonly options: PoolOptions) {
    this.poller = new Ticker({
      everyMs: options.pollEveryMs ?? POLL_EVERY_MS,
      work: async () => {
        for (const customerId of await options.findWaiting()) {
          this.note(customerId);
        }
      },
      failure: "queue: the look for waiting events failed, and the next look runs as planned",
      ...(options.log ? { log: options.log } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
  }

  /**
   * How long the poll has gone without a look at the database ending (Ticker.silentMs), or
   * undefined before start and after stop. One look is one query and never waits for a job: a
   * job is only started from it. So a look that has not ended for minutes is a stuck query or
   * a stopped schedule, never a long run, and the health check may hold it to a limit.
   */
  silentMs(): number | undefined {
    return this.poller.silentMs();
  }

  /** Starts the poll, with a first look at once. */
  start(): void {
    if (!this.stopped) {
      this.poller.start();
    }
  }

  /** Never waits on a run: the router's caller, a provider's webhook, is answered at once. */
  async enqueue(job: Job): Promise<void> {
    this.note(job.customerId);
  }

  /** One look at the database now, unless one is running. For tests. */
  pollNow(): Promise<void> {
    return this.poller.tick();
  }

  /** How many looks at the database have ended. For tests. */
  get polls(): number {
    return this.poller.passes;
  }

  /** The buyers whose jobs are running now. */
  get runningNow(): string[] {
    return [...this.running.keys()];
  }

  /** Resolves once no job is running and none is waiting. */
  idle(): Promise<void> {
    if (this.isIdle()) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /**
   * From now on nothing new starts and the poll ends. Buyers waiting here are forgotten: their
   * events are in the database, for whichever server looks next. Resolves when every running
   * job has ended or after `withinMs`, whichever is first, with the buyers still running.
   */
  async stop(withinMs: number): Promise<PoolStopped> {
    this.stopped = true;
    this.waiting.length = 0;
    this.noted.clear();
    this.again.clear();
    const poll = this.poller.stop();
    this.settleIdle();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, withinMs);
    });
    try {
      await Promise.race([Promise.all([...this.running.values(), poll]), deadline]);
    } finally {
      clearTimeout(timer);
    }
    return { stillRunning: this.runningNow };
  }

  private note(customerId: string): void {
    if (this.stopped) {
      return;
    }
    if (this.running.has(customerId)) {
      this.again.add(customerId);
      return;
    }
    if (!this.noted.has(customerId)) {
      this.noted.add(customerId);
      this.waiting.push(customerId);
    }
    this.pump();
  }

  private pump(): void {
    while (!this.stopped && this.running.size < this.options.workers) {
      const customerId = this.waiting.shift();
      if (customerId === undefined) {
        break;
      }
      this.noted.delete(customerId);
      this.begin(customerId);
    }
  }

  private begin(customerId: string): void {
    const job = this.run(customerId);
    this.running.set(customerId, job);
    // Cleared only once the job is on record as running: a handler that throws at once would
    // otherwise end the job before it was set.
    void job.finally(() => {
      if (this.running.get(customerId) === job) {
        this.running.delete(customerId);
      }
      if (this.again.delete(customerId)) {
        this.note(customerId);
      }
      this.pump();
      this.settleIdle();
    });
  }

  private async run(customerId: string): Promise<void> {
    try {
      await this.options.handler(customerId);
    } catch (error) {
      // The error's class only: a database error carries the values of its query, which can be
      // the buyer's own words, and a run's error can quote what the model wrote.
      (this.options.log ?? console.error)(
        `queue: a buyer's events stopped short and wait for another try: ${failureText(error)}`,
      );
    }
  }

  private isIdle(): boolean {
    return this.running.size === 0 && this.waiting.length === 0;
  }

  private settleIdle(): void {
    if (this.isIdle()) {
      for (const resolve of this.idleWaiters.splice(0)) {
        resolve();
      }
    }
  }
}
