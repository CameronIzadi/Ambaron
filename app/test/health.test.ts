// The health check the host calls (src/http/health.ts) and its route.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Db } from "../src/db/client.js";
import { createHttpApp } from "../src/http/app.js";
import {
  databaseHealth,
  HEALTH_KEEP_MS,
  HEALTH_LOG_EVERY_MS,
  HEALTH_STUCK_MS,
  HEALTH_TIME_LIMIT_MS,
  type HealthCheck,
} from "../src/http/health.js";
import { freshDatabase } from "./helpers.js";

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

describe("GET /health", () => {
  const appWith = (health: HealthCheck) =>
    createHttpApp({ router: {} as never, approvals: {} as never, health });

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
