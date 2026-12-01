import { failureText } from "../config.js";

export interface TickerOptions {
  /** How long from the start of one pass to the next tick. */
  everyMs: number;
  /** One pass. Its failure is logged and the schedule goes on. */
  work: () => Promise<unknown>;
  /**
   * The fixed words a failed pass is logged with, before the error's class. Never anything
   * from the error itself: a database error carries the values of its query, which can be a
   * buyer's text or number.
   */
  failure: string;
  log?: (line: string) => void;
  /**
   * Milliseconds on a clock that only moves forward, for how long the schedule has been
   * silent. Defaults to performance.now, which a change to the wall clock does not move.
   */
  now?: () => number;
}

/**
 * Runs one piece of work at once when started and then on a schedule, never two passes at
 * a time. A bare setInterval starts a pass while the last is still running, and two
 * housekeeping passes side by side do every sweep twice over.
 */
export class Ticker {
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private ended = false;
  /** Ticks that found the last pass still running and started nothing. */
  skipped = 0;
  /** Passes that have ended, whether they worked or failed. */
  passes = 0;
  private readonly now: () => number;
  /** When start() began the schedule, on `now`'s clock. */
  private startedAt: number | undefined;
  /** When the last pass ended, worked or failed, on `now`'s clock. */
  private lastEndedAt: number | undefined;
  /** When the pass in flight last moved on (beat), on `now`'s clock. */
  private lastBeatAt: number | undefined;

  constructor(private readonly options: TickerOptions) {
    this.now = options.now ?? (() => performance.now());
  }

  /**
   * A sign that the pass in flight has moved on: one piece of its work has ended. A pass is
   * bounded by nothing as a whole (it waits on providers once for each item it works on), so
   * a slow pass that keeps moving must never read as a stopped schedule. A beat while no pass
   * of the started schedule is in flight, before the start or after the stop, changes nothing.
   */
  beat(): void {
    if (this.startedAt === undefined || this.ended || !this.inFlight) {
      return;
    }
    this.lastBeatAt = this.now();
  }

  /**
   * How long, in milliseconds, nothing of the schedule has moved on: since the latest of its
   * start, the end of its last pass and the last beat of a pass. A pass that failed has ended,
   * so a database that is down, which fails each pass at once, does not make the schedule
   * silent (the health check says that by its own query). Undefined when the schedule was never
   * started or has been stopped: then nobody is owed a pass. Counting from the start gives a new
   * process a grace as long as whatever limit the reader holds this to.
   */
  silentMs(): number | undefined {
    if (this.startedAt === undefined || this.ended) {
      return undefined;
    }
    const since = Math.max(
      this.startedAt,
      this.lastEndedAt ?? this.startedAt,
      this.lastBeatAt ?? this.startedAt,
    );
    return Math.max(0, this.now() - since);
  }

  /** Starts the schedule with a pass at once. A second call, or a call after stop, does nothing. */
  start(): void {
    if (this.timer || this.ended) {
      return;
    }
    this.startedAt = this.now();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.everyMs);
    // The schedule alone must not keep a process alive: a script or a test that is done
    // would otherwise never end.
    this.timer.unref?.();
    void this.tick();
  }

  /**
   * One pass now, unless one is running: then that pass, and the tick is counted as
   * skipped. After stop it starts nothing.
   */
  tick(): Promise<void> {
    if (this.ended) {
      return this.inFlight ?? Promise.resolve();
    }
    if (this.inFlight) {
      this.skipped += 1;
      return this.inFlight;
    }
    // The pass is recorded as in flight before its work is called, so a beat the work gives
    // synchronously at its very start counts.
    let ended!: () => void;
    const pass = new Promise<void>((resolve) => {
      ended = resolve;
    });
    this.inFlight = pass;
    // Cleared only by this pass, and only once it has been recorded as the one in flight: a
    // pass whose work throws at once ends after the slot was set, and clears only its own.
    void pass.finally(() => {
      if (this.inFlight === pass) {
        this.inFlight = undefined;
      }
    });
    this.pass().then(ended, ended);
    return pass;
  }

  /**
   * Ends the schedule. The promise is for the pass in flight, if any, and never rejects.
   * Nothing is cut off here: the caller decides how long to wait for it.
   */
  stop(): Promise<void> {
    this.ended = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    return this.inFlight ?? Promise.resolve();
  }

  private async pass(): Promise<void> {
    try {
      await this.options.work();
    } catch (error) {
      (this.options.log ?? console.error)(`${this.options.failure}: ${failureText(error)}`);
    } finally {
      this.passes += 1;
      this.lastEndedAt = this.now();
    }
  }
}
