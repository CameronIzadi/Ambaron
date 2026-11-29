import type { StopReport } from "./app.js";
import { failureText } from "./config.js";

/** What sends the stop signals: `process` in the server, an EventEmitter in a test. */
export interface SignalSource {
  on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown;
}

/** The parts of Node's HTTP server a stop uses. */
export interface StoppableServer {
  close(callback?: (error?: Error) => void): unknown;
  closeIdleConnections?(): void;
  closeAllConnections?(): void;
}

/** The parts of the app a stop uses. */
export interface StoppableApp {
  stop(graceMs: number): Promise<StopReport>;
  /** Closes the database. */
  close(): Promise<void>;
}

/** How long each step after the grace may take. The sum stays under STOP_MARGIN_MS. */
export interface StopLimits {
  /** Past the grace, for the app's own stop, which keeps to the grace by itself. */
  appMs: number;
  /** For the server's connections to close once the open ones have been cut. */
  serverMs: number;
  /** For the database's connections to close. */
  databaseMs: number;
  /** Past the grace, after which the process ends whatever is still waiting. */
  marginMs: number;
}

/**
 * The time a stop may take past STOP_GRACE_SECONDS. A host ends the process some seconds
 * after its stop signal (Render: 30 by default, with the grace at 25), so this is small.
 */
export const STOP_MARGIN_MS = 4_500;
const LIMITS: StopLimits = {
  appMs: 1_000,
  serverMs: 1_000,
  databaseMs: 2_000,
  marginMs: STOP_MARGIN_MS,
};

/** A step of the stop that did not end in its time. Its name is all that is printed. */
class StopStepTimedOut extends Error {
  override readonly name = "StopStepTimedOut";
}

/**
 * Installs the server's handlers for SIGTERM and SIGINT. On the first signal it stops taking
 * connections, lets the app finish or let go of its running work within the grace, closes the
 * database and exits 0. A second signal while it is stopping exits at once with 1, and so
 * does any failure on the way. Every line it prints is fixed words: never an error's message,
 * which can carry a connection address or a buyer's words (AGENTS.md, "Settings").
 *
 * Returns a promise for the exit code it chose, for tests: Windows cannot deliver SIGTERM to a
 * Node process, so tests send the signals from an emitter of their own.
 */
export function handleStopSignals(deps: {
  signals: SignalSource;
  server: StoppableServer;
  app: StoppableApp;
  graceSeconds: number;
  exit: (code: number) => void;
  log?: (line: string) => void;
  error?: (line: string) => void;
  limits?: Partial<StopLimits>;
}): { exited: Promise<number> } {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const limits = { ...LIMITS, ...deps.limits };
  const graceMs = deps.graceSeconds * 1000;
  let stopping = false;
  let exitCode: number | undefined;
  let backstop: ReturnType<typeof setTimeout> | undefined;
  let settle: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    settle = resolve;
  });

  const exit = (code: number) => {
    if (exitCode !== undefined) {
      return;
    }
    exitCode = code;
    clearTimeout(backstop);
    settle(code);
    deps.exit(code);
  };

  const stop = async () => {
    log(
      `Stopping: no new work is taken, and running work has ${deps.graceSeconds} seconds to finish.`,
    );
    // Whatever waits below, the process ends by the grace and the margin.
    backstop = setTimeout(() => {
      error("Stopping took too long, and the process ends now.");
      exit(1);
    }, graceMs + limits.marginMs);
    const closed = new Promise<void>((resolve) => {
      // An error here only says the server was not listening. Either way it takes nothing new.
      deps.server.close(() => resolve());
    });
    // A keep-alive connection with no request on it would hold the close open to the end.
    deps.server.closeIdleConnections?.();
    const report = await within(deps.app.stop(graceMs), graceMs + limits.appMs);
    // A request that was being answered has had the whole of the stop so far to finish, and
    // gets a moment more. A connection that has gone idle meanwhile is closed first, so that
    // only a request still open can hold the close.
    deps.server.closeIdleConnections?.();
    try {
      await within(closed, limits.serverMs);
    } catch {
      // Cut off. A webhook cut off before its event was stored is delivered again by its
      // provider; one cut off after is in the database for the next server.
      deps.server.closeAllConnections?.();
      log("Stopping: some connections were still open, and they end with the process.");
    }
    try {
      await within(deps.app.close(), limits.databaseMs);
    } catch (failure) {
      if (!(failure instanceof StopStepTimedOut)) {
        throw failure;
      }
      // The work is done or let go of by now. Connections that are slow to close are no
      // reason to call the stop a failure.
      log(
        "Stopping: the database's connections were still closing, and they end with the process.",
      );
    }
    const finished =
      report.stillRunning === 0 &&
      report.released === 0 &&
      report.kept === 0 &&
      !report.housekeepingCutOff;
    log(
      finished
        ? "Stopped: all running work finished."
        : `Stopped at the deadline. Jobs still running: ${report.stillRunning}. Events let go for another server to take: ${report.released}. Events left to their claim, which goes stale in ten minutes: ${report.kept}. Housekeeping pass cut off: ${report.housekeepingCutOff ? "yes" : "no"}.`,
    );
    exit(0);
  };

  const onSignal = () => {
    if (stopping) {
      error("Stopping at once: a second stop signal came, and running work is cut off.");
      exit(1);
      return;
    }
    stopping = true;
    stop().catch((failure: unknown) => {
      // Once the process has been told to exit, a step that fails after is not news.
      if (exitCode !== undefined) {
        return;
      }
      try {
        error(`Stopping failed: ${failureText(failure)}`);
      } finally {
        exit(1);
      }
    });
  };
  deps.signals.on("SIGTERM", onSignal);
  deps.signals.on("SIGINT", onSignal);
  return { exited };
}

/** The promise's value, or a StopStepTimedOut once `ms` have passed. */
async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StopStepTimedOut("a step of the stop took too long")), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
