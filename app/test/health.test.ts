// The health check the host calls (src/http/health.ts) and its route, and the silence of the
// scheduled work it reads (Ticker.silentMs in src/workflows/ticker.ts).

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ScriptedModel } from "../src/agent/models/scripted.js";
import { createAmbaron } from "../src/app.js";
import { loadConfig, SettingsError } from "../src/config.js";
import { eachWithProgress, tellProgress } from "../src/core/progress.js";
import type { Database, Db } from "../src/db/client.js";
import { createHttpApp } from "../src/http/app.js";
import {
  databaseHealth,
  HEALTH_KEEP_MS,
  HEALTH_LOG_EVERY_MS,
  HEALTH_STUCK_MS,
  HEALTH_TIME_LIMIT_MS,
  type HealthCheck,
  SCHEDULE_BACK_LINE,
  SCHEDULE_SILENT_LINE,
  type ScheduledWork,
} from "../src/http/health.js";
import { Vault } from "../src/secrets/vault.js";
import { Ticker } from "../src/workflows/ticker.js";
import { freshDatabase, harness } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A stand-in for the database's execute that counts its calls and answers as told. */
function standIn(answer: () => Promise<unknown>): { db: Pick<Db, "execute">; calls: () => number } {
  let calls = 0;
  const db = {
    execute: () => {
      calls += 1;
      return answer();
    },
  } as unknown as Pick<Db, "execute">;
  return { db, calls: () => calls };
}

/** A clock the test moves by hand. */
function handClock(): { now: () => number; move: (ms: number) => void } {
  let at = 1_000_000;
  return { now: () => at, move: (ms) => (at += ms) };
}

/** A query that settles only when the test says so. */
function heldQuery(): {
  promise: Promise<unknown>;
  release: () => void;
  fail: (e: unknown) => void;
} {
  let release = () => {};
  let fail: (e: unknown) => void = () => {};
  const promise = new Promise<unknown>((resolve, reject) => {
    release = () => resolve([]);
    fail = reject;
  });
  return { promise, release, fail };
}

describe("the database's health", () => {
  it("is healthy on a real database", async () => {
    expect(await databaseHealth(database.db)()).toBe(true);
  });

  it("is unhealthy when the query fails, and logs the error's class and never its message", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const secret = "postgres://ambaron:hunter2@db.internal.example:5432/ambaron";
    const { db } = standIn(() => Promise.reject(new TypeError(`could not connect to ${secret}`)));
    expect(await databaseHealth(db)()).toBe(false);
    expect(logged.mock.calls).toEqual([["health: the database check failed (TypeError)"]]);
    expect(JSON.stringify(logged.mock.calls)).not.toContain("hunter2");
    expect(JSON.stringify(logged.mock.calls)).not.toContain("db.internal");
  });

  it("is unhealthy when execute throws at once, and when what is thrown is no Error", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrown = {
      execute: () => {
        throw new RangeError("secret words");
      },
    } as unknown as Pick<Db, "execute">;
    expect(await databaseHealth(thrown)()).toBe(false);
    const { db } = standIn(() => Promise.reject("a bare string with secret words"));
    expect(await databaseHealth(db)()).toBe(false);
    expect(logged.mock.calls).toEqual([
      ["health: the database check failed (RangeError)"],
      ["health: the database check failed (string)"],
    ]);
  });

  it("answers unhealthy at the time limit when the query hangs, and not before", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = standIn(() => new Promise(() => {}));
    let answer: boolean | undefined;
    void databaseHealth(db)().then((healthy) => {
      answer = healthy;
    });
    await vi.advanceTimersByTimeAsync(HEALTH_TIME_LIMIT_MS - 1);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toBe(false);
    expect(logged.mock.calls).toEqual([["health: the database did not answer within two seconds"]]);
    // Inside the host's own five seconds.
    expect(HEALTH_TIME_LIMIT_MS).toBeLessThan(5_000);
  });

  it("answers healthy when the query answers just inside the limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const held = heldQuery();
    const { db } = standIn(() => held.promise);
    let answer: boolean | undefined;
    void databaseHealth(db)().then((healthy) => {
      answer = healthy;
    });
    await vi.advanceTimersByTimeAsync(HEALTH_TIME_LIMIT_MS - 1);
    held.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(answer).toBe(true);
  });

  it("asks once for many callers at once, keeps the answer a second, and then asks again", async () => {
    const clock = handClock();
    const held = heldQuery();
    let next: () => Promise<unknown> = () => held.promise;
    const { db, calls } = standIn(() => next());
    const check = databaseHealth(db, { now: clock.now });
    const many = Array.from({ length: 50 }, () => check());
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls()).toBe(1);
    held.release();
    expect(await Promise.all(many)).toEqual(Array(50).fill(true));
    expect(calls()).toBe(1);

    next = () => Promise.reject(new Error("down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    clock.move(HEALTH_KEEP_MS - 1);
    expect(await check()).toBe(true);
    expect(calls()).toBe(1);
    clock.move(1);
    expect(await check()).toBe(false);
    expect(calls()).toBe(2);
    // An unhealthy answer is kept the same way.
    expect(await check()).toBe(false);
    expect(calls()).toBe(2);
  });

  it("starts no second query while one that ran past the limit has not settled", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const clock = handClock();
    const held = heldQuery();
    let next: () => Promise<unknown> = () => held.promise;
    const { db, calls } = standIn(() => next());
    const check = databaseHealth(db, { now: clock.now });
    const first = check();
    await vi.advanceTimersByTimeAsync(HEALTH_TIME_LIMIT_MS);
    expect(await first).toBe(false);
    clock.move(HEALTH_KEEP_MS);
    expect(await check()).toBe(false);
    expect(calls()).toBe(1);
    // Once it settles, the next check asks again.
    held.release();
    await vi.advanceTimersByTimeAsync(0);
    next = () => Promise.resolve([]);
    clock.move(HEALTH_KEEP_MS);
    expect(await check()).toBe(true);
    expect(calls()).toBe(2);
    expect(logged.mock.calls).toEqual([["health: the database did not answer within two seconds"]]);
  });

  it("logs a failure at most once a while the database stays down, and again after it came back", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const infos = vi.spyOn(console, "info").mockImplementation(() => {});
    const clock = handClock();
    let up = false;
    const { db } = standIn(() => (up ? Promise.resolve([]) : Promise.reject(new Error("down"))));
    const check = databaseHealth(db, { now: clock.now });
    for (let i = 0; i < 10; i += 1) {
      expect(await check()).toBe(false);
      clock.move(HEALTH_KEEP_MS);
    }
    expect(errors).toHaveBeenCalledTimes(1);
    clock.move(HEALTH_LOG_EVERY_MS);
    expect(await check()).toBe(false);
    expect(errors).toHaveBeenCalledTimes(2);

    up = true;
    clock.move(HEALTH_KEEP_MS);
    expect(await check()).toBe(true);
    expect(infos.mock.calls).toEqual([["health: the database answers again"]]);
    up = false;
    clock.move(HEALTH_KEEP_MS);
    expect(await check()).toBe(false);
    expect(errors).toHaveBeenCalledTimes(3);
  });

  it("asks again once a query has been out too long to wait for, so one dead connection does not keep it unhealthy", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.useFakeTimers();
    const clock = handClock();
    let calls = 0;
    const db = {
      // The first query never comes back. Every later one answers.
      execute: () => {
        calls += 1;
        return calls === 1 ? new Promise(() => {}) : Promise.resolve([]);
      },
    } as unknown as Pick<Db, "execute">;
    const check = databaseHealth(db, { now: clock.now });
    const first = check();
    await vi.advanceTimersByTimeAsync(HEALTH_TIME_LIMIT_MS);
    expect(await first).toBe(false);
    // While the first is still out and not yet given up on, no second query is started.
    clock.move(HEALTH_KEEP_MS);
    expect(await check()).toBe(false);
    expect(calls).toBe(1);
    clock.move(HEALTH_STUCK_MS);
    expect(await check()).toBe(true);
    expect(calls).toBe(2);
  });

  it("is unhealthy when the stop began while its query was out", async () => {
    let stopping = false;
    const held = heldQuery();
    const { db } = standIn(() => held.promise);
    const check = databaseHealth(db, { stopping: () => stopping });
    const asked = check();
    stopping = true;
    held.release();
    expect(await asked).toBe(false);
  });

  it("is unhealthy while the server is stopping, and asks nothing", async () => {
    let stopping = true;
    const { db, calls } = standIn(() => Promise.resolve([]));
    const check = databaseHealth(db, { stopping: () => stopping });
    expect(await check()).toBe(false);
    expect(calls()).toBe(0);
    stopping = false;
    expect(await check()).toBe(true);
    // A kept healthy answer does not outlast the start of a stop.
    stopping = true;
    expect(await check()).toBe(false);
    expect(calls()).toBe(1);
  });
});

/** The default limit, HOUSEKEEPING_SILENT_MINUTES of 15, in milliseconds. */
const LIMIT_MS = 15 * 60_000;

/** Work whose passes end only when the test says, well or badly, oldest first. */
function heldPasses(): {
  work: () => Promise<unknown>;
  end: () => void;
  fail: () => void;
  started: () => number;
} {
  const pending: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  let started = 0;
  return {
    work: () => {
      started += 1;
      return new Promise<void>((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    },
    end: () => pending.shift()?.resolve(),
    fail: () => pending.shift()?.reject(new Error("the database is down")),
    started: () => started,
  };
}

/** A schedule that runs once at its start and then only when a test ticks it. */
function tickerOn(
  clock: { now: () => number },
  work: () => Promise<unknown>,
  log: (line: string) => void = () => {},
) {
  return new Ticker({
    everyMs: 3_600_000,
    work,
    failure: "a test pass failed",
    log,
    now: clock.now,
  });
}

describe("the silence of a schedule (Ticker.silentMs)", () => {
  it("is undefined before the start, then counts from the start while the first pass runs, then from each pass's end", async () => {
    const clock = handClock();
    const passes = heldPasses();
    const ticker = tickerOn(clock, passes.work);
    expect(ticker.silentMs()).toBeUndefined();
    clock.move(LIMIT_MS * 10);
    expect(ticker.silentMs()).toBeUndefined();

    ticker.start();
    expect(passes.started()).toBe(1);
    expect(ticker.silentMs()).toBe(0);
    clock.move(5_000);
    expect(ticker.silentMs()).toBe(5_000);
    const first = ticker.tick();
    passes.end();
    await first;
    expect(ticker.silentMs()).toBe(0);
    clock.move(7_000);
    expect(ticker.silentMs()).toBe(7_000);
    // A pass that starts does not end the silence: only its end does.
    const second = ticker.tick();
    clock.move(1_000);
    expect(ticker.silentMs()).toBe(8_000);
    passes.end();
    await second;
    expect(ticker.silentMs()).toBe(0);
    await ticker.stop();
  });

  it("counts a beat of the pass in flight as moving on, and a beat outside a pass as nothing", async () => {
    const clock = handClock();
    const passes = heldPasses();
    const ticker = tickerOn(clock, passes.work);
    // Before the start, with a pass of a tick by hand in flight: nothing.
    const early = ticker.tick();
    ticker.beat();
    expect(ticker.silentMs()).toBeUndefined();
    passes.end();
    await early;

    ticker.start();
    clock.move(4_000);
    ticker.beat();
    expect(ticker.silentMs()).toBe(0);
    clock.move(3_000);
    expect(ticker.silentMs()).toBe(3_000);
    const first = ticker.tick();
    passes.end();
    await first;
    // Between passes nothing is in flight, so a beat moves nothing on.
    clock.move(5_000);
    ticker.beat();
    expect(ticker.silentMs()).toBe(5_000);
    // After the stop, nothing.
    const second = ticker.tick();
    const stopped = ticker.stop();
    ticker.beat();
    expect(ticker.silentMs()).toBeUndefined();
    passes.end();
    await stopped;
    await second;
  });

  it("counts a pass that ended badly as ended", async () => {
    const clock = handClock();
    const passes = heldPasses();
    const logged: string[] = [];
    const ticker = tickerOn(clock, passes.work, (line) => logged.push(line));
    ticker.start();
    clock.move(LIMIT_MS);
    const first = ticker.tick();
    passes.fail();
    await first;
    expect(ticker.silentMs()).toBe(0);
    expect(logged).toEqual(["a test pass failed: Error"]);
    await ticker.stop();
  });

  it("is undefined once stopped, even with a pass in flight, and a pass before the start starts no count", async () => {
    const clock = handClock();
    const passes = heldPasses();
    const ticker = tickerOn(clock, passes.work);
    const early = ticker.tick();
    passes.end();
    await early;
    expect(ticker.silentMs()).toBeUndefined();
    ticker.start();
    clock.move(LIMIT_MS * 2);
    expect(ticker.silentMs()).toBe(LIMIT_MS * 2);
    const stopped = ticker.stop();
    expect(ticker.silentMs()).toBeUndefined();
    passes.end();
    await stopped;
    expect(ticker.silentMs()).toBeUndefined();
    // A start after the stop does nothing, so nothing is counted again.
    ticker.start();
    clock.move(LIMIT_MS * 2);
    expect(ticker.silentMs()).toBeUndefined();
  });

  it("counts a beat the work gives synchronously at the very start of its pass", async () => {
    const clock = handClock();
    const passes = heldPasses();
    let ticker: Ticker | undefined;
    const ticked = tickerOn(clock, () => {
      ticker?.beat();
      return passes.work();
    });
    ticker = ticked;
    ticked.start();
    passes.end();
    await ticked.tick();
    clock.move(5_000);
    // The second pass beats at once, before anything of it is awaited.
    const second = ticked.tick();
    expect(ticked.silentMs()).toBe(0);
    passes.end();
    await second;
    await ticked.stop();
  });

  it("frees the slot after a pass whose work throws at once, and runs the next pass", async () => {
    const clock = handClock();
    let calls = 0;
    const logged: string[] = [];
    const ticker = tickerOn(
      clock,
      () => {
        calls += 1;
        throw new Error("thrown before any await");
      },
      (line) => logged.push(line),
    );
    const drained = () => new Promise((resolve) => setTimeout(resolve, 0));
    ticker.start();
    await drained();
    await ticker.tick();
    await drained();
    await ticker.tick();
    await drained();
    expect(calls).toBe(3);
    expect(ticker.skipped).toBe(0);
    expect(logged).toEqual([
      "a test pass failed: Error",
      "a test pass failed: Error",
      "a test pass failed: Error",
    ]);
    await ticker.stop();
  });
});

describe("the signs of progress of a loop (src/core/progress.ts)", () => {
  it("tells once after each item, a continue included, none for an item a break or a throw left, and drops a throw of its own", async () => {
    const told: number[] = [];
    let current = 0;
    const onProgress = () => {
      told.push(current);
      throw new Error("a sign that fails");
    };
    const seen: number[] = [];
    for (const item of eachWithProgress([1, 2, 3, 4], onProgress)) {
      current = item;
      // Work that waits, as the loops of housekeeping do.
      await Promise.resolve();
      if (item === 2) {
        continue;
      }
      seen.push(item);
      if (item === 3) {
        break;
      }
    }
    expect(seen).toEqual([1, 3]);
    expect(told).toEqual([1, 2]);
    expect(() =>
      tellProgress(() => {
        throw new Error("never seen");
      }),
    ).not.toThrow();
    expect(() => tellProgress(undefined)).not.toThrow();
    // A hook that is an async function: its rejection is dropped too, and never unhandled.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const asyncHook: () => void = async () => {
        throw new Error("an async sign that fails");
      };
      expect(() => tellProgress(asyncHook)).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    // A throw out of the loop's body is the work's own, and no sign is given for that item.
    const after: number[] = [];
    await expect(
      (async () => {
        for (const item of eachWithProgress([1, 2], () => after.push(1))) {
          await Promise.resolve();
          if (item === 2) {
            throw new Error("the work failed");
          }
        }
      })(),
    ).rejects.toThrow("the work failed");
    expect(after).toEqual([1]);
  });
});

describe("the health check with the scheduled work", () => {
  /** Scheduled work whose reading the test sets. */
  function reading(start: number | undefined, limitMs = LIMIT_MS) {
    const state = { value: start };
    const work: ScheduledWork = { silentMs: () => state.value, limitMs };
    return { state, work };
  }

  it("is healthy at the limit and unhealthy past it, and then asks the database nothing", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const clock = handClock();
    const { state, work } = reading(LIMIT_MS);
    const { db, calls } = standIn(() => Promise.resolve([]));
    const check = databaseHealth(db, { now: clock.now, scheduledWork: [work] });
    expect(await check()).toBe(true);
    expect(calls()).toBe(1);
    state.value = LIMIT_MS + 1;
    clock.move(HEALTH_KEEP_MS);
    expect(await check()).toBe(false);
    expect(calls()).toBe(1);
    expect(errors.mock.calls).toEqual([[SCHEDULE_SILENT_LINE]]);
  });

  it("is healthy in the grace after the start though no pass has ended, unhealthy past it, and healthy again once a pass ends, well or badly", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const clock = handClock();
    const passes = heldPasses();
    const ticker = tickerOn(clock, passes.work);
    const { db } = standIn(() => Promise.resolve([]));
    const check = databaseHealth(db, {
      now: clock.now,
      scheduledWork: [{ silentMs: () => ticker.silentMs(), limitMs: LIMIT_MS }],
    });
    // Never started: however long, never unhealthy by this reason.
    clock.move(LIMIT_MS * 4);
    expect(await check()).toBe(true);

    ticker.start();
    clock.move(LIMIT_MS);
    expect(await check()).toBe(true);
    clock.move(1);
    expect(await check()).toBe(false);

    // The first pass ends badly: it has ended all the same.
    const first = ticker.tick();
    passes.fail();
    await first;
    expect(await check()).toBe(true);

    const second = ticker.tick();
    clock.move(LIMIT_MS + 1);
    expect(await check()).toBe(false);
    passes.end();
    await second;
    expect(await check()).toBe(true);

    // Stopped with a pass in flight: the schedule is no longer watched.
    void ticker.tick();
    const stopped = ticker.stop();
    clock.move(LIMIT_MS * 2);
    expect(await check()).toBe(true);
    passes.end();
    await stopped;
  });

  it("stays healthy through a pass longer than the limit that keeps beating, and is unhealthy once the limit has passed since its last beat", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const clock = handClock();
    const passes = heldPasses();
    const ticker = tickerOn(clock, passes.work);
    const { db } = standIn(() => Promise.resolve([]));
    const check = databaseHealth(db, {
      now: clock.now,
      scheduledWork: [{ silentMs: () => ticker.silentMs(), limitMs: LIMIT_MS }],
    });
    ticker.start();
    // One pass that runs four times the limit, moving on every two minutes, as a slow provider
    // answering each call just inside its own time limit would have it.
    for (let moved = 0; moved < (LIMIT_MS * 4) / 120_000; moved += 1) {
      clock.move(120_000);
      ticker.beat();
      expect(await check()).toBe(true);
    }
    // Then it stops moving.
    clock.move(LIMIT_MS);
    expect(await check()).toBe(true);
    clock.move(1);
    expect(await check()).toBe(false);
    // One more piece of its work ends: healthy again.
    ticker.beat();
    expect(await check()).toBe(true);
    passes.end();
    await ticker.stop();
  });

  it("logs its fixed line at most once a minute while the silence lasts, and one fixed line when a pass ends again", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const infos = vi.spyOn(console, "info").mockImplementation(() => {});
    const clock = handClock();
    const { state, work } = reading(LIMIT_MS + 1);
    const { db } = standIn(() => Promise.resolve([]));
    const check = databaseHealth(db, { now: clock.now, scheduledWork: [work] });
    for (let i = 0; i < 10; i += 1) {
      expect(await check()).toBe(false);
      clock.move(HEALTH_KEEP_MS);
    }
    expect(errors).toHaveBeenCalledTimes(1);
    clock.move(HEALTH_LOG_EVERY_MS);
    expect(await check()).toBe(false);
    expect(errors).toHaveBeenCalledTimes(2);

    state.value = 0;
    expect(await check()).toBe(true);
    expect(await check()).toBe(true);
    expect(infos.mock.calls).toEqual([[SCHEDULE_BACK_LINE]]);

    // A new silence is logged at once.
    state.value = LIMIT_MS + 1;
    expect(await check()).toBe(false);
    expect(errors).toHaveBeenCalledTimes(3);
    expect(errors.mock.calls).toEqual(Array(3).fill([SCHEDULE_SILENT_LINE]));
    // Fixed words: nothing of a reading, a limit or an error in them.
    expect(SCHEDULE_SILENT_LINE).not.toMatch(/\d/);
    expect(SCHEDULE_BACK_LINE).not.toMatch(/\d/);
  });

  it("is never made unhealthy by work that is not started or is stopped, or whose reading throws, and logs nothing of it", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const infos = vi.spyOn(console, "info").mockImplementation(() => {});
    const { work } = reading(undefined);
    const throwing: ScheduledWork = {
      silentMs: () => {
        throw new Error("secret words");
      },
      limitMs: LIMIT_MS,
    };
    const { db } = standIn(() => Promise.resolve([]));
    expect(await databaseHealth(db, { scheduledWork: [work, throwing] })()).toBe(true);
    expect(errors).not.toHaveBeenCalled();
    expect(infos).not.toHaveBeenCalled();
  });

  it("is unhealthy when any one piece of work is past its own limit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const clock = handClock();
    const housekeeping = reading(LIMIT_MS - 1);
    const poll = reading(60_001, 60_000);
    const { db } = standIn(() => Promise.resolve([]));
    const check = databaseHealth(db, {
      now: clock.now,
      scheduledWork: [housekeeping.work, poll.work],
    });
    expect(await check()).toBe(false);
    poll.state.value = 60_000;
    clock.move(HEALTH_KEEP_MS);
    expect(await check()).toBe(true);
    housekeeping.state.value = LIMIT_MS + 1;
    expect(await check()).toBe(false);
  });

  it("keeps the database's own unhealthy answer and its line as they were while the work is within its limit", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { work } = reading(0);
    const { db } = standIn(() => Promise.reject(new Error("down")));
    expect(await databaseHealth(db, { scheduledWork: [work] })()).toBe(false);
    expect(errors.mock.calls).toEqual([["health: the database check failed (Error)"]]);
  });

  it("answers unhealthy while stopping by that rule alone, and logs nothing of the schedule", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { work } = reading(LIMIT_MS * 2);
    const { db, calls } = standIn(() => Promise.resolve([]));
    const check = databaseHealth(db, { stopping: () => true, scheduledWork: [work] });
    expect(await check()).toBe(false);
    expect(calls()).toBe(0);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("HOUSEKEEPING_SILENT_MINUTES", () => {
  const base = { AMBARON_ENV: "test", PUBLIC_BASE_URL: "https://ambaron.test" };
  const load = (value?: string) =>
    loadConfig({
      ...base,
      ...(value === undefined ? {} : { HOUSEKEEPING_SILENT_MINUTES: value }),
    } as NodeJS.ProcessEnv);

  it("is 15 unless set, and takes a whole number from 5 to 1440", () => {
    expect(load().HOUSEKEEPING_SILENT_MINUTES).toBe(15);
    expect(load("5").HOUSEKEEPING_SILENT_MINUTES).toBe(5);
    expect(load("1440").HOUSEKEEPING_SILENT_MINUTES).toBe(1440);
    for (const refused of ["4", "1441", "7.5", "0", "-15", "soon"]) {
      expect(() => load(refused), refused).toThrow(SettingsError);
    }
  });
});

describe("the server's own schedule and /health", () => {
  it("answers unhealthy once its scheduled work has not moved on for HOUSEKEEPING_SILENT_MINUTES, and only once started", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const config = loadConfig({
      AMBARON_ENV: "test",
      PUBLIC_BASE_URL: "https://ambaron.test",
      SIGNUP_REQUIRED: "off",
      CONTACT_CARD: "off",
      HOUSEKEEPING_SILENT_MINUTES: "5",
    } as NodeJS.ProcessEnv);
    const limit = 5 * 60_000;
    let at = 1_000_000;
    const ambaron = createAmbaron(config, {
      database,
      model: new ScriptedModel([]),
      vault: Vault.ephemeral(),
      // Neither schedule comes round again by itself in this test: only their first passes run.
      background: { pollEveryMs: 3_600_000, housekeepingEveryMs: 3_600_000, now: () => at },
    });
    const health = async () => (await ambaron.http.request("/health")).status;
    try {
      // Housekeeping signs that it has moved on after each of its twelve steps, at least. Outside
      // the ticker's own pass, as here, a sign moves nothing on.
      const beats = vi.spyOn(Ticker.prototype, "beat");
      await ambaron.housekeeping();
      expect(beats.mock.calls.length).toBeGreaterThanOrEqual(12);
      beats.mockRestore();
      // And the loops inside the steps are given the sign, each through its own onProgress.
      for (const service of [
        ambaron.searchCheck,
        ambaron.outbox,
        ambaron.billing,
        ambaron.passes,
      ] as unknown as { deps: { onProgress?: unknown } }[]) {
        expect(typeof service.deps.onProgress).toBe("function");
      }

      // Built and not started: nobody is owed a pass.
      at += limit * 10;
      expect(await health()).toBe(200);

      ambaron.start();
      at += limit;
      expect(await health()).toBe(200);
      // Once housekeeping's first pass has ended, a move past the limit finds it silent. Until it
      // has, each move is only more grace (its steps beat as they end), so the clock is moved
      // until it is found. The queue's look is run after each move, so that housekeeping alone
      // can be what is silent.
      await vi.waitFor(
        async () => {
          at += limit + 1;
          await ambaron.pool?.pollNow();
          expect(await health()).toBe(503);
        },
        { timeout: 10_000, interval: 20 },
      );
    } finally {
      await ambaron.stop(1_000);
    }
    // Stopping answers unhealthy by its own rule, as before.
    expect(await health()).toBe(503);
  });

  it("is not watched without the background work, as in tests, the demo and the eval", async () => {
    const built = harness(database).ambaron;
    expect(built.pool).toBeUndefined();
    built.start();
    const response = await built.http.request("/health");
    expect(response.status).toBe(200);
  });
});

describe("GET /health", () => {
  const appWith = (health: HealthCheck) =>
    createHttpApp({ router: {} as never, approvals: {} as never, health });

  it("answers the same, body and headers, whichever reason makes it unhealthy", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fine: ScheduledWork = { silentMs: () => 0, limitMs: LIMIT_MS };
    const silent: ScheduledWork = { silentMs: () => LIMIT_MS + 1, limitMs: LIMIT_MS };
    const up = () => standIn(() => Promise.resolve([])).db;
    const down = standIn(() => Promise.reject(new Error("down"))).db;
    const answer = async (health: HealthCheck) => {
      const response = await appWith(health).request("/health");
      return {
        status: response.status,
        headers: [...response.headers.entries()],
        body: await response.text(),
      };
    };
    const healthy = await answer(databaseHealth(up(), { scheduledWork: [fine] }));
    const databaseDown = await answer(databaseHealth(down, { scheduledWork: [fine] }));
    const scheduleSilent = await answer(databaseHealth(up(), { scheduledWork: [silent] }));
    expect(healthy.status).toBe(200);
    expect(healthy.body).toBe(JSON.stringify({ ok: true }));
    expect(databaseDown).toEqual({ ...healthy, status: 503, body: JSON.stringify({ ok: false }) });
    expect(scheduleSilent).toEqual(databaseDown);
  });

  it("answers 200 with ok true when healthy, and 503 with ok false when not, never to be kept", async () => {
    for (const [healthy, status] of [
      [true, 200],
      [false, 503],
    ] as const) {
      const response = await appWith(async () => healthy).request("/health");
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe(JSON.stringify({ ok: healthy }));
    }
  });

  it("answers from the real database through the app's own check", async () => {
    const response = await appWith(databaseHealth(database.db)).request("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });
});
