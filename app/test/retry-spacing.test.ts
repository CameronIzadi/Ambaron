// The three tries of a failed event, spaced (AGENTS.md rule 7): about 30 seconds after the first
// failed try, about 4 minutes after the second, each spread at random, never before the model
// provider's Retry-After, and the time stored on the event for every reader of a failed one.

import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ModelRequestFailed } from "../src/agent/model.js";
import type { Script } from "../src/agent/models/scripted.js";
import {
  failedEventDue,
  nextTryAt,
  RETRY_COOLDOWN_SECONDS,
  RETRY_TOO_SOON,
  type RetrySpacing,
} from "../src/agent/runner.js";
import type { Database } from "../src/db/client.js";
import { events } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const NOW = new Date("2026-12-01T12:00:00.000Z");

function spacing(random: () => number, overrides: Partial<RetrySpacing> = {}): RetrySpacing {
  return {
    secondTrySeconds: 30,
    thirdTrySeconds: 240,
    retryAfterMaxSeconds: 600,
    random,
    ...overrides,
  };
}

/** Seconds from NOW to the time nextTryAt gives. */
function waitOf(input: Omit<Parameters<typeof nextTryAt>[0], "now">): number {
  return (nextTryAt({ ...input, now: NOW }).getTime() - NOW.getTime()) / 1000;
}

describe("the time of the next try", () => {
  it("is the setting's wait after the first and after the second failed try", () => {
    const even = spacing(() => 0.5);
    expect(waitOf({ failedTry: 1, spacing: even })).toBe(30);
    expect(waitOf({ failedTry: 2, spacing: even })).toBe(240);
  });

  it("is spread by a fifth either way, and never further", () => {
    expect(waitOf({ failedTry: 1, spacing: spacing(() => 0) })).toBe(24);
    expect(waitOf({ failedTry: 1, spacing: spacing(() => 0.999999) })).toBeCloseTo(36, 3);
    expect(waitOf({ failedTry: 2, spacing: spacing(() => 0) })).toBe(192);
    expect(waitOf({ failedTry: 2, spacing: spacing(() => 0.999999) })).toBeCloseTo(288, 2);
    // A random source that misbehaves cannot take a wait outside its band.
    for (const value of [-1, 2, Number.NaN, Number.POSITIVE_INFINITY]) {
      const wait = waitOf({ failedTry: 1, spacing: spacing(() => value) });
      expect(wait).toBeGreaterThanOrEqual(24);
      expect(wait).toBeLessThanOrEqual(36);
    }
    // Many draws, all inside the band.
    let seed = 7;
    const lcg = () => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    for (let draw = 0; draw < 500; draw += 1) {
      const wait = waitOf({ failedTry: 1, spacing: spacing(lcg) });
      expect(wait).toBeGreaterThanOrEqual(24);
      expect(wait).toBeLessThanOrEqual(36);
    }
  });

  it("waits for the provider's time when it is later, and spreads it only upwards", () => {
    expect(waitOf({ failedTry: 1, providerSeconds: 100, spacing: spacing(() => 0) })).toBe(100);
    expect(waitOf({ failedTry: 1, providerSeconds: 100, spacing: spacing(() => 0.5) })).toBe(110);
    expect(
      waitOf({ failedTry: 1, providerSeconds: 100, spacing: spacing(() => 0.999999) }),
    ).toBeCloseTo(120, 3);
  });

  it("is not made shorter by a provider's time shorter than the spaced wait", () => {
    expect(waitOf({ failedTry: 1, providerSeconds: 0, spacing: spacing(() => 0.5) })).toBe(30);
    expect(waitOf({ failedTry: 1, providerSeconds: 5, spacing: spacing(() => 0) })).toBe(24);
    expect(waitOf({ failedTry: 2, providerSeconds: 60, spacing: spacing(() => 0.5) })).toBe(240);
  });

  it("obeys the provider for RETRY_AFTER_MAX_SECONDS at most, its spread included", () => {
    // A draw near the top of the spread: 590 seconds would become about 708 without the cap.
    const high = () => 0.999999;
    const capped = spacing(high, { retryAfterMaxSeconds: 600 });
    expect(waitOf({ failedTry: 1, providerSeconds: 590, spacing: capped })).toBe(600);
    expect(waitOf({ failedTry: 1, providerSeconds: 600, spacing: capped })).toBe(600);
    expect(waitOf({ failedTry: 1, providerSeconds: 86_400, spacing: capped })).toBe(600);
    const tight = spacing(high, { retryAfterMaxSeconds: 45 });
    expect(waitOf({ failedTry: 1, providerSeconds: 40, spacing: tight })).toBe(45);
    expect(waitOf({ failedTry: 1, providerSeconds: 3_600, spacing: tight })).toBe(45);
    // Under the cap the provider's time still stands, spread upwards.
    expect(waitOf({ failedTry: 1, providerSeconds: 100, spacing: capped })).toBeCloseTo(120, 3);
  });
});

describe("whether a failed event is due", () => {
  it("reads its stored time, and a row with none by the old cooldown from its claim", () => {
    const at = new Date(NOW.getTime() + 30_000);
    expect(failedEventDue({ retryAt: at, claimedAt: NOW }, new Date(at.getTime() - 1))).toBe(false);
    expect(failedEventDue({ retryAt: at, claimedAt: NOW }, at)).toBe(true);
    const cooldownMs = RETRY_COOLDOWN_SECONDS * 1000;
    expect(
      failedEventDue({ retryAt: null, claimedAt: NOW }, new Date(NOW.getTime() + cooldownMs - 1)),
    ).toBe(false);
    expect(
      failedEventDue({ retryAt: null, claimedAt: NOW }, new Date(NOW.getTime() + cooldownMs)),
    ).toBe(true);
    expect(failedEventDue({ retryAt: null, claimedAt: null }, NOW)).toBe(true);
  });
});

/** A model that fails with `failure` until the test brings it back, then replies "ok". */
function failingModel(failure: () => Error) {
  const state = { down: true };
  const reply = replyOnce("ok");
  const script: Script = (request, turn) => {
    if (state.down || typeof reply !== "function") {
      throw failure();
    }
    return reply(request, turn);
  };
  return { state, script };
}

async function stored(h: Harness, eventId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({
        status: events.status,
        attempts: events.attempts,
        retryAt: events.retryAt,
        claimedAt: events.claimedAt,
      })
      .from(events)
      .where(eq(events.id, eventId)),
  );
  if (!row) {
    throw new Error("the event is not stored");
  }
  return row;
}

async function buyerEvents(h: Harness, customerId: string) {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ status: events.status, attempts: events.attempts })
      .from(events)
      .where(eq(events.customerId, customerId))
      .orderBy(asc(events.arrival)),
  );
  return rows.map((row) => [row.status, row.attempts]);
}

function seconds(h: Harness, n: number): void {
  h.clock.advanceMinutes(n / 60);
}

function accepted(result: Awaited<ReturnType<Harness["text"]>>) {
  if (result.status !== "accepted") {
    throw new Error("expected the text to be accepted");
  }
  return result;
}

describe("a failed event's tries", () => {
  it("starts the second try at its time and not before, and the third likewise", async () => {
    const { script } = failingModel(() => new Error("the model is down"));
    const h = harness(database, { script });
    const phone = newPhone();
    const first = accepted(await h.text(phone, "hello"));
    const failedAt = h.clock.now().getTime();
    const once = await stored(h, first.eventId);
    expect(once.status).toBe("failed");
    expect(once.retryAt?.getTime()).toBe(failedAt + 30_000);

    seconds(h, 29);
    await expect(h.ambaron.runner.processWaiting(first.customerId)).rejects.toThrow(RETRY_TOO_SOON);
    expect((await stored(h, first.eventId)).attempts).toBe(1);
    seconds(h, 1);
    await expect(h.ambaron.runner.processWaiting(first.customerId)).rejects.toThrow(
      "the model is down",
    );
    const twice = await stored(h, first.eventId);
    expect(twice.attempts).toBe(2);
    expect(twice.retryAt?.getTime()).toBe(h.clock.now().getTime() + 240_000);

    seconds(h, 239);
    await expect(h.ambaron.runner.processWaiting(first.customerId)).rejects.toThrow(RETRY_TOO_SOON);
    expect((await stored(h, first.eventId)).attempts).toBe(2);
    seconds(h, 1);
    // The third try is the last: given up on, with the apology, and nothing left to try.
    expect(await h.ambaron.runner.processWaiting(first.customerId)).toEqual({ ran: 1 });
    const dropped = await stored(h, first.eventId);
    expect(dropped.status).toBe("dropped");
    expect(dropped.attempts).toBe(3);
    expect(dropped.retryAt).toBeNull();
    expect(h.messaging.bodies(phone)).toEqual([
      "Sorry, I hit a problem with your last message. Could you send it again?",
    ]);
  });

  it("claims a failed event only when it is due, so a second worker cannot spend a try early", async () => {
    const { state, script } = failingModel(() => new Error("the model is down"));
    const h = harness(database, { queueMode: "manual", script });
    const phone = newPhone();
    const first = accepted(await h.text(phone, "hello"));
    h.ambaron.inlineQueue?.pending.splice(0);
    // Worker A claims and fails the first try, and its failure is committed with a time.
    await expect(h.ambaron.runner.processEvent(first.eventId)).rejects.toThrow("the model is down");
    expect(h.model.requests).toHaveLength(1);
    // Worker B read the buyer's oldest event while it was received, and claims it now, at the
    // same instant: it takes nothing and asks no model.
    state.down = false;
    expect((await h.ambaron.runner.processEvent(first.eventId)).status).toBe("skipped");
    expect(h.model.requests).toHaveLength(1);
    expect(await stored(h, first.eventId)).toMatchObject({ status: "failed", attempts: 1 });
    seconds(h, 29);
    expect((await h.ambaron.runner.processEvent(first.eventId)).status).toBe("skipped");
    expect(h.model.requests).toHaveLength(1);
    // At its time it is claimed and run.
    seconds(h, 1);
    expect((await h.ambaron.runner.processEvent(first.eventId)).status).toBe("done");
    expect(await stored(h, first.eventId)).toMatchObject({ status: "done", attempts: 2 });
    expect(h.messaging.bodies(phone)).toEqual(["ok"]);
  });

  it("claims a failed row with no stored time only after the old cooldown from its claim", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("ok") });
    const first = accepted(await h.text(newPhone(), "hello"));
    h.ambaron.inlineQueue?.pending.splice(0);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(events)
        .set({ status: "failed", attempts: 1, claimedAt: h.clock.now(), retryAt: null })
        .where(eq(events.id, first.eventId)),
    );
    seconds(h, RETRY_COOLDOWN_SECONDS - 1);
    expect((await h.ambaron.runner.processEvent(first.eventId)).status).toBe("skipped");
    seconds(h, 1);
    expect((await h.ambaron.runner.processEvent(first.eventId)).status).toBe("done");
  });

  it("stores a spread time inside its band", async () => {
    for (const [random, wait] of [
      [0, 24_000],
      [0.75, 33_000],
    ] as const) {
      const { script } = failingModel(() => new Error("the model is down"));
      const h = harness(database, { script, retrySpread: () => random });
      const first = accepted(await h.text(newPhone(), "hello"));
      expect((await stored(h, first.eventId)).retryAt?.getTime()).toBe(
        h.clock.now().getTime() + wait,
      );
    }
  });

  it("does not try again before the provider's Retry-After when it is the later", async () => {
    const { state, script } = failingModel(
      () => new ModelRequestFailed("the model request failed with status 429", "rate_limited", 90),
    );
    const h = harness(database, { script });
    const phone = newPhone();
    const first = accepted(await h.text(phone, "hello"));
    const failedAt = h.clock.now().getTime();
    // 90 seconds, and a tenth on top from the harness's even spread: never less than 90.
    expect((await stored(h, first.eventId)).retryAt?.getTime()).toBe(failedAt + 99_000);

    state.down = false;
    seconds(h, 98);
    await expect(h.ambaron.runner.processWaiting(first.customerId)).rejects.toThrow(RETRY_TOO_SOON);
    seconds(h, 1);
    expect(await h.ambaron.runner.processWaiting(first.customerId)).toEqual({ ran: 1 });
    expect(h.messaging.bodies(phone)).toEqual(["ok"]);
  });

  it("keeps the spaced wait when the provider's Retry-After is shorter", async () => {
    const { script } = failingModel(
      () => new ModelRequestFailed("the model request failed with status 503", "provider_down", 2),
    );
    const h = harness(database, { script });
    const first = accepted(await h.text(newPhone(), "hello"));
    expect((await stored(h, first.eventId)).retryAt?.getTime()).toBe(
      h.clock.now().getTime() + 30_000,
    );
  });

  it("cuts the provider's Retry-After to RETRY_AFTER_MAX_SECONDS", async () => {
    const { script } = failingModel(
      () =>
        new ModelRequestFailed("the model request failed with status 429", "rate_limited", 86_400),
    );
    // A draw that spreads the provider's time upwards: the cap still holds.
    const h = harness(database, {
      script,
      retrySpread: () => 0.9,
      settings: { RETRY_AFTER_MAX_SECONDS: "120" },
    });
    const first = accepted(await h.text(newPhone(), "hello"));
    expect((await stored(h, first.eventId)).retryAt?.getTime()).toBe(
      h.clock.now().getTime() + 120_000,
    );
  });

  it("takes its waits from the settings", async () => {
    const { script } = failingModel(() => new Error("the model is down"));
    const h = harness(database, {
      script,
      settings: { RETRY_SECOND_TRY_SECONDS: "5", RETRY_THIRD_TRY_SECONDS: "7" },
    });
    const first = accepted(await h.text(newPhone(), "hello"));
    expect((await stored(h, first.eventId)).retryAt?.getTime()).toBe(
      h.clock.now().getTime() + 5_000,
    );
    seconds(h, 5);
    await expect(h.ambaron.runner.processWaiting(first.customerId)).rejects.toThrow(
      "the model is down",
    );
    expect((await stored(h, first.eventId)).retryAt?.getTime()).toBe(
      h.clock.now().getTime() + 7_000,
    );
  });

  it("clears the stored time when the event is claimed again", async () => {
    let eventId = "";
    let calls = 0;
    const seenWhileRunning: { status: string; retryAt: Date | null }[] = [];
    const reply = replyOnce("ok");
    const h = harness(database, {
      script: async (request, turn) => {
        calls += 1;
        if (calls === 1) {
          throw new Error("the model is down");
        }
        // The second try, mid-run: the row as its claim left it.
        const row = await stored(h, eventId);
        seenWhileRunning.push({ status: row.status, retryAt: row.retryAt });
        if (typeof reply !== "function") {
          throw new Error("replyOnce is a function");
        }
        return reply(request, turn);
      },
      queueMode: "manual",
    });
    const first = accepted(await h.text(newPhone(), "hello"));
    h.ambaron.inlineQueue?.pending.splice(0);
    eventId = first.eventId;
    await expect(h.ambaron.runner.processEvent(eventId)).rejects.toThrow("the model is down");
    expect((await stored(h, eventId)).retryAt).not.toBeNull();
    seconds(h, 30);
    expect((await h.ambaron.runner.processEvent(eventId)).status).toBe("done");
    expect(seenWhileRunning[0]).toEqual({ status: "processing", retryAt: null });
  });

  it("tries a failed row with no stored time by the old cooldown from its claim", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("ok") });
    const phone = newPhone();
    const first = accepted(await h.text(phone, "hello"));
    h.ambaron.inlineQueue?.pending.splice(0);
    // As an earlier version's server leaves a failed try: no time of its own.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(events)
        .set({ status: "failed", attempts: 1, claimedAt: h.clock.now(), retryAt: null })
        .where(eq(events.id, first.eventId)),
    );
    seconds(h, RETRY_COOLDOWN_SECONDS - 1);
    await expect(h.ambaron.runner.processWaiting(first.customerId)).rejects.toThrow(RETRY_TOO_SOON);
    expect(await h.ambaron.router.waitingCustomers(RETRY_COOLDOWN_SECONDS)).not.toContain(
      first.customerId,
    );
    seconds(h, 1);
    expect(await h.ambaron.router.waitingCustomers(RETRY_COOLDOWN_SECONDS)).toContain(
      first.customerId,
    );
    expect(await h.ambaron.runner.processWaiting(first.customerId)).toEqual({ ran: 1 });
    expect(h.messaging.bodies(phone)).toEqual(["ok"]);
  });
});

describe("the poll and housekeeping with a failed event", () => {
  it("does not hand back a buyer whose oldest event is failed and not due, whatever waits behind it", async () => {
    const own = await freshDatabase();
    try {
      const { state, script } = failingModel(() => new Error("the model is down"));
      const h = harness(own, { script });
      const phone = newPhone();
      const first = accepted(await h.text(phone, "one"));
      await h.text(phone, "two");
      expect(await buyerEvents(h, first.customerId)).toEqual([
        ["failed", 1],
        ["received", 0],
      ]);
      const waiting = () => h.ambaron.router.waitingCustomers(RETRY_COOLDOWN_SECONDS);
      // The later text is past the poll's head start, and still the buyer is not handed back:
      // their job could only throw that it is too soon.
      seconds(h, 10);
      expect(await waiting()).toEqual([]);
      seconds(h, 19);
      expect(await waiting()).toEqual([]);
      // At the first text's time, the buyer is found, and the job keeps the order.
      seconds(h, 1);
      expect(await waiting()).toEqual([first.customerId]);
      state.down = false;
      expect(await h.ambaron.runner.processWaiting(first.customerId)).toEqual({ ran: 2 });
      expect(await buyerEvents(h, first.customerId)).toEqual([
        ["done", 2],
        ["done", 1],
      ]);
      expect(await waiting()).toEqual([]);
    } finally {
      await own.close();
    }
  });

  it("hands back at once a buyer whose oldest event a stop let go of, though an earlier try had set a time", async () => {
    const own = await freshDatabase();
    try {
      let eventId = "";
      let calls = 0;
      let released = -1;
      const h = harness(own, {
        queueMode: "manual",
        script: async () => {
          calls += 1;
          if (calls === 1) {
            throw new Error("the model is down");
          }
          // The second try is running when the server stops and its grace runs out.
          released = await h.ambaron.runner.releaseHeld();
          throw new Error("cut off by the stop");
        },
      });
      const first = accepted(await h.text(newPhone(), "one"));
      h.ambaron.inlineQueue?.pending.splice(0);
      eventId = first.eventId;
      await expect(h.ambaron.runner.processEvent(eventId)).rejects.toThrow("the model is down");
      const failed = await stored(h, eventId);
      expect(failed.retryAt?.getTime()).toBe(h.clock.now().getTime() + 30_000);
      seconds(h, 30);
      // The run that was let go of finds its claim gone, and writes nothing more.
      expect((await h.ambaron.runner.processEvent(eventId)).status).toBe("skipped");
      expect(released).toBe(1);
      const row = await stored(h, eventId);
      expect(row).toMatchObject({ status: "received", attempts: 2, retryAt: null });
      // Not a failure, and nothing to wait for: the poll finds the buyer at once.
      expect(await h.ambaron.router.waitingCustomers(RETRY_COOLDOWN_SECONDS)).toEqual([
        first.customerId,
      ]);
    } finally {
      await own.close();
    }
  });

  it("queues a long-failed event again only once its time has come", async () => {
    const own = await freshDatabase();
    try {
      const h = harness(own, { queueMode: "manual", script: replyOnce("ok") });
      const first = accepted(await h.text(newPhone(), "one"));
      h.ambaron.inlineQueue?.pending.splice(0);
      // A try that failed eleven minutes ago, told by the provider to wait twelve.
      const claimedAt = new Date(h.clock.now().getTime() - 11 * 60_000);
      const retryAt = new Date(h.clock.now().getTime() + 60_000);
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .update(events)
          .set({ status: "failed", attempts: 1, claimedAt, retryAt })
          .where(eq(events.id, first.eventId)),
      );
      expect(await h.ambaron.router.requeueStale(5)).toBe(0);
      seconds(h, 60);
      expect(await h.ambaron.router.requeueStale(5)).toBe(1);
    } finally {
      await own.close();
    }
  });
});
