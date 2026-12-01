// The health check the host calls every few seconds. It answers yes or no on two things: this
// process can reach its database, and its scheduled work (housekeeping and the queue's look
// at the database) has moved on within its limit: a pass has ended, or a pass in flight has
// finished one piece of its work (Ticker.beat). Render, the chosen host, counts an
// answer of 2xx or 3xx within five seconds as healthy, stops routing to an instance after 15
// seconds of failures, restarts it after 60 and emails the owner, and lets a new version take
// traffic only once it answers healthy. So scheduled work that has stopped while the server
// still answers is noticed and restarted by the host, with nothing outside. The answer stays
// one yes or no: which of the two failed is in the log, in fixed words, and never in the
// answer, and nothing else about the system is told here: no version, no counts, no
// provider's state, no error.

import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";

/** How long the one query may take. The host's own limit is five seconds. */
export const HEALTH_TIME_LIMIT_MS = 2_000;

/**
 * How long an answer is kept. The path is public and unauthenticated, so a flood of
 * requests must not become a flood of queries.
 */
export const HEALTH_KEEP_MS = 1_000;

/**
 * How long a query that has not come back keeps a new one from being started. Past it the
 * old one is given up on: its connection may be dead while the others work, and the check
 * must not stay unhealthy for that one.
 */
export const HEALTH_STUCK_MS = 10_000;

/** While the database stays unreachable, a failure is logged at most this often. */
export const HEALTH_LOG_EVERY_MS = 60_000;

/** Logged, at most once every HEALTH_LOG_EVERY_MS, while scheduled work is past its limit. */
export const SCHEDULE_SILENT_LINE =
  "health: the scheduled work has not moved on within its limit, so this server answers unhealthy";

/** Logged once when scheduled work that was past its limit has moved on again. */
export const SCHEDULE_BACK_LINE = "health: the scheduled work moves on again";

/** Whether this process can reach its database and its scheduled work is running. Never throws. */
export type HealthCheck = () => Promise<boolean>;

/**
 * One piece of scheduled work the check holds to a limit: housekeeping's schedule, or the
 * queue's look at the database (Ticker.silentMs, WorkerPool.silentMs).
 */
export interface ScheduledWork {
  /**
   * Milliseconds since the work last moved on (a pass ended, or a pass in flight beat), or
   * since its start when it has not yet; undefined when it was never started or has been stopped, which never makes the check
   * unhealthy by this reason.
   */
  silentMs: () => number | undefined;
  /** Silent longer than this, the check answers unhealthy. */
  limitMs: number;
}

export interface HealthOptions {
  /** True while the server is stopping. The check then answers unhealthy, asking nothing. */
  stopping?: (() => boolean) | undefined;
  /**
   * The scheduled work of this process. When any of it has not moved on within its limit the
   * check answers unhealthy, asking the database nothing, so that the host restarts the server
   * and tells the owner. Left out, as in tests, the demo, the eval and with Inngest, nothing is
   * held to a limit.
   */
  scheduledWork?: readonly ScheduledWork[] | undefined;
  /**
   * Milliseconds on a clock that only moves forward, for the kept answer and the log's
   * interval. Defaults to performance.now, which a change to the wall clock does not move.
   */
  now?: (() => number) | undefined;
}

/** The class of an error, as a word, and nothing else: a driver's message can quote the address. */
function classOf(error: unknown): string {
  try {
    const kind = error instanceof Error ? error.constructor.name : typeof error;
    return /^\w{1,60}$/.test(kind) ? kind : "Error";
  } catch {
    return "Error";
  }
}

/**
 * Builds the check on the database handle. The query reads no table, so it needs neither a
 * transaction nor a scope, and `execute` works outside a transaction on PGlite and on the
 * postgres driver alike.
 */
export function databaseHealth(db: Pick<Db, "execute">, options: HealthOptions = {}): HealthCheck {
  const now = options.now ?? (() => performance.now());
  let kept: { healthy: boolean; at: number } | undefined;
  let answering: Promise<boolean> | undefined;
  // The query itself, until it settles. A query that ran past the limit is still here, and
  // no second one is started beside it: on a database that does not answer, a new query
  // every second would only pile up connections.
  let unsettled: Promise<unknown> | undefined;
  let unsettledSince = 0;
  // When a failure was last logged, while the database has not answered since.
  let loggedAt: number | undefined;

  const failed = (line: string): false => {
    const at = now();
    if (loggedAt === undefined || at - loggedAt >= HEALTH_LOG_EVERY_MS) {
      console.error(line);
      loggedAt = at;
    }
    return false;
  };

  const ask = async (): Promise<boolean> => {
    if (unsettled && now() - unsettledSince < HEALTH_STUCK_MS) {
      return failed("health: the database has not answered an earlier check");
    }
    const query = Promise.resolve().then(() => db.execute(sql`select 1`));
    unsettled = query;
    unsettledSince = now();
    const settle = () => {
      if (unsettled === query) {
        unsettled = undefined;
      }
    };
    query.then(settle, settle);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      query.then(
        () => ({ kind: "answered" as const }),
        (error: unknown) => ({ kind: "failed" as const, error }),
      ),
      new Promise<{ kind: "late" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "late" }), HEALTH_TIME_LIMIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (outcome.kind === "answered") {
      if (loggedAt !== undefined) {
        console.info("health: the database answers again");
        loggedAt = undefined;
      }
      return true;
    }
    if (outcome.kind === "late") {
      return failed("health: the database did not answer within two seconds");
    }
    return failed(`health: the database check failed (${classOf(outcome.error)})`);
  };

  // When the scheduled work's silence was last logged, while no pass has finished since.
  let silentLoggedAt: number | undefined;
  // Read at every call and never kept: it reads two numbers and asks nothing.
  const scheduleSilent = (): boolean => {
    let silent = false;
    for (const work of options.scheduledWork ?? []) {
      let reading: number | undefined;
      try {
        reading = work.silentMs();
      } catch {
        reading = undefined;
      }
      if (reading !== undefined && reading > work.limitMs) {
        silent = true;
      }
    }
    const at = now();
    if (silent) {
      if (silentLoggedAt === undefined || at - silentLoggedAt >= HEALTH_LOG_EVERY_MS) {
        console.error(SCHEDULE_SILENT_LINE);
        silentLoggedAt = at;
      }
    } else if (silentLoggedAt !== undefined) {
      console.info(SCHEDULE_BACK_LINE);
      silentLoggedAt = undefined;
    }
    return silent;
  };

  return async () => {
    if (options.stopping?.()) {
      return false;
    }
    // Before the database and its kept answer: a server whose scheduled work has stopped is
    // to be restarted whatever its database says.
    if (scheduleSilent()) {
      return false;
    }
    if (kept && now() - kept.at < HEALTH_KEEP_MS) {
      return kept.healthy;
    }
    // Callers who arrive while a check is under way share its answer.
    answering ??= ask()
      .catch(() => false)
      .then((healthy) => {
        kept = { healthy, at: now() };
        answering = undefined;
        // A stop that began while the query was out: this instance is to be sent nothing more.
        return healthy && !options.stopping?.();
      });
    return answering;
  };
}
