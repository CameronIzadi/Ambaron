import { EventEmitter } from "node:events";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import type { StopReport } from "../src/app.js";
import type { Database } from "../src/db/client.js";
import { actions, events, runs } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { handleStopSignals, type StopLimits } from "../src/stop.js";
import { Ticker } from "../src/workflows/ticker.js";
import { freshDatabase, harness, newPhone, toolOutputs } from "./helpers.js";

/** A promise and the function that settles it. */
function gate(): { opened: Promise<void>; open(): void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  // Half a minute: a wait that gives up early on a busy machine fails a test whose code is right.
  for (let tries = 0; tries < 6_000; tries += 1) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting until ${what}`);
}

describe("the ticker", () => {
  const tickers: Ticker[] = [];
  const ticker = (options: ConstructorParameters<typeof Ticker>[0]) => {
    const made = new Ticker(options);
    tickers.push(made);
    return made;
  };
  afterAll(async () => {
    await Promise.all(tickers.map((made) => made.stop()));
  });

  it("runs a pass at once when started, then on its schedule", async () => {
    let ran = 0;
    const t = ticker({
      everyMs: 5,
      work: async () => {
        ran += 1;
      },
      failure: "a test pass failed",
    });
    t.start();
    // The first pass starts in the call itself, before any timer has fired.
    expect(ran).toBe(1);
    await until(() => t.passes >= 3, "three passes have ended");
    await t.stop();
  });

  it("does nothing on a second start", async () => {
    const held = gate();
    let ran = 0;
    const t = ticker({
      everyMs: 60_000,
      work: async () => {
        ran += 1;
        await held.opened;
      },
      failure: "a test pass failed",
    });
    t.start();
    t.start();
    expect(ran).toBe(1);
    expect(t.skipped).toBe(0);
    held.open();
    await t.stop();
  });

  it("never runs two passes at once, and counts the ticks it skipped", async () => {
    const held = gate();
    let now = 0;
    let most = 0;
    let ran = 0;
    const t = ticker({
      everyMs: 2,
      work: async () => {
        ran += 1;
        now += 1;
        most = Math.max(most, now);
        await held.opened;
        now -= 1;
      },
      failure: "a test pass failed",
    });
    t.start();
    await until(() => t.skipped >= 3, "three ticks were skipped");
    expect(ran).toBe(1);
    held.open();
    await until(() => ran >= 2, "a second pass starts once the first has ended");
    await t.stop();
    expect(most).toBe(1);
  });

  it("logs a failed pass in fixed words with the error's class only, and goes on", async () => {
    const lines: string[] = [];
    let ran = 0;
    const t = ticker({
      everyMs: 60_000,
      work: async () => {
        ran += 1;
        throw new RangeError("the buyer at +15551234567 wrote: my card is 4242 4242 4242 4242");
      },
      failure: "housekeeping failed",
      log: (line) => lines.push(line),
    });
    await t.tick();
    await t.tick();
    expect(ran).toBe(2);
    expect(lines).toEqual(["housekeeping failed: RangeError", "housekeeping failed: RangeError"]);
  });

  it("is not left busy by work that throws before it awaits", async () => {
    const lines: string[] = [];
    const t = ticker({
      everyMs: 60_000,
      work: (() => {
        throw new Error("at once");
      }) as unknown as () => Promise<unknown>,
      failure: "a test pass failed",
      log: (line) => lines.push(line),
    });
    await t.tick();
    await t.tick();
    expect(t.passes).toBe(2);
    expect(t.skipped).toBe(0);
    expect(lines).toEqual(["a test pass failed: Error", "a test pass failed: Error"]);
  });

  it("returns the pass in flight from stop, and starts no other", async () => {
    const held = gate();
    let ran = 0;
    const t = ticker({
      everyMs: 2,
      work: async () => {
        ran += 1;
        await held.opened;
      },
      failure: "a test pass failed",
    });
    t.start();
    let ended = false;
    const stopped = t.stop().then(() => {
      ended = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ended).toBe(false);
    held.open();
    await stopped;
    expect(ended).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ran).toBe(1);
    await t.tick();
    expect(ran).toBe(1);
  });
});

/** A server, an app and a signal source made of fakes, and what each was asked to do. */
function stopFakes(
  options: {
    report?: StopReport;
    appStop?: (graceMs: number) => Promise<StopReport>;
    serverCalls?: boolean;
    databaseClose?: () => Promise<void>;
    graceSeconds?: number;
    limits?: Partial<StopLimits>;
  } = {},
) {
  const steps: string[] = [];
  const lines: string[] = [];
  const exits: number[] = [];
  const signals = new EventEmitter();
  const server = {
    close(callback?: (error?: Error) => void) {
      steps.push("server stops listening");
      if (options.serverCalls !== false) {
        callback?.();
      }
    },
    closeIdleConnections() {
      steps.push("idle connections closed");
    },
    closeAllConnections() {
      steps.push("every connection closed");
    },
  };
  const app = {
    async stop(graceMs: number) {
      steps.push(`app stops within ${graceMs} ms`);
      return options.appStop
        ? options.appStop(graceMs)
        : (options.report ?? { stillRunning: 0, released: 0, kept: 0, housekeepingCutOff: false });
    },
    async close() {
      steps.push("database closed");
      await options.databaseClose?.();
    },
  };
  const { exited } = handleStopSignals({
    signals,
    server,
    app,
    graceSeconds: options.graceSeconds ?? 2,
    exit: (code) => {
      exits.push(code);
    },
    log: (line) => lines.push(line),
    error: (line) => lines.push(line),
    limits: { appMs: 20, serverMs: 20, databaseMs: 20, marginMs: 4_500, ...options.limits },
  });
  return { steps, lines, exits, signals, exited };
}

describe("the stop signal", () => {
  it("stops listening, lets the app stop within the grace, closes the database and exits 0", async () => {
    const f = stopFakes();
    f.signals.emit("SIGTERM");
    expect(await f.exited).toBe(0);
    // No connection is cut: a request being answered is let finish, and only idle
    // connections are closed, before the work stops and again after.
    expect(f.steps).toEqual([
      "server stops listening",
      "idle connections closed",
      "app stops within 2000 ms",
      "idle connections closed",
      "database closed",
    ]);
    expect(f.exits).toEqual([0]);
    expect(f.lines).toEqual([
      "Stopping: no new work is taken, and running work has 2 seconds to finish.",
      "Stopped: all running work finished.",
    ]);
  });

  it("says how many jobs were still running and how many events were let go", async () => {
    const f = stopFakes({
      report: { stillRunning: 3, released: 2, kept: 1, housekeepingCutOff: true },
    });
    f.signals.emit("SIGINT");
    expect(await f.exited).toBe(0);
    expect(f.lines).toEqual([
      "Stopping: no new work is taken, and running work has 2 seconds to finish.",
      "Stopped at the deadline. Jobs still running: 3. Events let go for another server to take: 2. Events left to their claim, which goes stale in ten minutes: 1. Housekeeping pass cut off: yes.",
    ]);
  });

  it("does not say all work finished when only a housekeeping pass was cut off", async () => {
    const f = stopFakes({
      report: { stillRunning: 0, released: 0, kept: 0, housekeepingCutOff: true },
    });
    f.signals.emit("SIGTERM");
    expect(await f.exited).toBe(0);
    expect(f.lines.at(-1)).toBe(
      "Stopped at the deadline. Jobs still running: 0. Events let go for another server to take: 0. Events left to their claim, which goes stale in ten minutes: 0. Housekeeping pass cut off: yes.",
    );
  });

  it("exits at once with 1 on a second signal while it is stopping", async () => {
    const held = gate();
    const f = stopFakes({
      appStop: async () => {
        await held.opened;
        return { stillRunning: 0, released: 0, kept: 0, housekeepingCutOff: false };
      },
    });
    f.signals.emit("SIGTERM");
    await until(() => f.steps.includes("app stops within 2000 ms"), "the app is stopping");
    f.signals.emit("SIGTERM");
    expect(f.exits).toEqual([1]);
    expect(await f.exited).toBe(1);
    held.open();
    await until(() => f.steps.includes("database closed"), "the first stop has gone on");
    // The process has already been told to exit, and is not told again.
    expect(f.exits).toEqual([1]);
    expect(f.lines).toEqual([
      "Stopping: no new work is taken, and running work has 2 seconds to finish.",
      "Stopping at once: a second stop signal came, and running work is cut off.",
      "Stopped: all running work finished.",
    ]);
  });

  it("does not hang on a server whose close never calls back", async () => {
    const f = stopFakes({ serverCalls: false });
    f.signals.emit("SIGTERM");
    expect(await f.exited).toBe(0);
    // Only now are the connections that are still open cut.
    expect(f.steps.slice(-2)).toEqual(["every connection closed", "database closed"]);
    expect(f.lines).toEqual([
      "Stopping: no new work is taken, and running work has 2 seconds to finish.",
      "Stopping: some connections were still open, and they end with the process.",
      "Stopped: all running work finished.",
    ]);
  });

  it("does not call a database that is slow to close a failure", async () => {
    const f = stopFakes({ databaseClose: () => new Promise(() => {}) });
    f.signals.emit("SIGTERM");
    expect(await f.exited).toBe(0);
    expect(f.lines).toEqual([
      "Stopping: no new work is taken, and running work has 2 seconds to finish.",
      "Stopping: the database's connections were still closing, and they end with the process.",
      "Stopped: all running work finished.",
    ]);
  });

  it("logs a failed step in fixed words and exits 1", async () => {
    const f = stopFakes({
      appStop: async () => {
        throw new Error("connect ECONNREFUSED postgres://owner:secret@db.internal:5432/ambaron");
      },
    });
    f.signals.emit("SIGTERM");
    expect(await f.exited).toBe(1);
    expect(f.lines).toEqual([
      "Stopping: no new work is taken, and running work has 2 seconds to finish.",
      "Stopping failed: Error",
    ]);
  });

  it("gives up on an app stop that overruns the grace, and exits 1", async () => {
    const f = stopFakes({ graceSeconds: 0.01, appStop: () => new Promise(() => {}) });
    f.signals.emit("SIGTERM");
    expect(await f.exited).toBe(1);
    expect(f.lines).toEqual([
      "Stopping: no new work is taken, and running work has 0.01 seconds to finish.",
      "Stopping failed: StopStepTimedOut",
    ]);
  });

  it("ends the process when the whole stop overruns the grace and the margin", async () => {
    const f = stopFakes({
      graceSeconds: 0.01,
      databaseClose: () => new Promise(() => {}),
      limits: { databaseMs: 1_000, marginMs: 40 },
    });
    const started = Date.now();
    f.signals.emit("SIGTERM");
    expect(await f.exited).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(f.lines).toEqual([
      "Stopping: no new work is taken, and running work has 0.01 seconds to finish.",
      "Stopping took too long, and the process ends now.",
    ]);
  });
});

describe("letting go of a held event", () => {
  let database: Database;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database.close();
  });

  it("puts a blocked run's event back for another try, and the blocked run then writes nothing", async () => {
    const modelHeld = gate();
    let first = true;
    const h = harness(database, {
      queueMode: "manual",
      script: async (request) => {
        if (toolOutputs(request).length > 0) {
          return { toolCalls: [] };
        }
        if (first) {
          first = false;
          await modelHeld.opened;
        }
        return { toolCalls: [call("reply_to_customer", { text: "Here you go.", finished: true })] };
      },
    });
    const result = await h.text(newPhone(), "find me a CR-V");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.ambaron.inlineQueue?.pending.splice(0);
    const { runner } = h.ambaron;
    const blocked = runner.processWaiting(result.customerId);
    await until(() => h.model.requests.length === 1, "the run is waiting on the model");
    expect(runner.holding()).toBe(1);

    expect(await runner.releaseHeld()).toBe(1);
    const row = async () => {
      const [event] = await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(events).where(eq(events.id, result.eventId)),
      );
      return event;
    };
    expect(await row()).toMatchObject({ status: "received", attempts: 1 });

    // The run that was let go of finds its claim gone at its next write and stops.
    modelHeld.open();
    expect(await blocked).toEqual({ ran: 0 });
    expect(h.messaging.sent).toHaveLength(0);
    const recorded = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: actions.id }).from(actions).where(eq(actions.customerId, result.customerId)),
    );
    expect(recorded).toEqual([]);
    expect(runner.holding()).toBe(0);

    // The next try runs it to the end, and the cut-off run counts as one of its tries.
    expect(await runner.processWaiting(result.customerId)).toEqual({ ran: 1 });
    expect(await row()).toMatchObject({ status: "done", attempts: 2 });
    expect(h.messaging.bodies()).toEqual(["Here you go."]);
    const started = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: runs.id }).from(runs).where(eq(runs.eventId, result.eventId)),
    );
    expect(started).toHaveLength(2);
    expect(await runner.releaseHeld()).toBe(0);
  });

  it("leaves alone an event whose claim another run has taken over", async () => {
    const modelHeld = gate();
    let first = true;
    const h = harness(database, {
      queueMode: "manual",
      script: async (request) => {
        if (toolOutputs(request).length > 0) {
          return { toolCalls: [] };
        }
        if (first) {
          first = false;
          await modelHeld.opened;
        }
        return { toolCalls: [call("reply_to_customer", { text: "Done.", finished: true })] };
      },
    });
    const result = await h.text(newPhone(), "hello");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.ambaron.inlineQueue?.pending.splice(0);
    const blocked = h.ambaron.runner.processEvent(result.eventId);
    await until(() => h.model.requests.length === 1, "the run is waiting on the model");
    // Another server takes the event over at a later attempt, as after a stale claim.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(events)
        .set({ attempts: 2, claimedAt: h.clock.now() })
        .where(eq(events.id, result.eventId)),
    );
    expect(await h.ambaron.runner.releaseHeld()).toBe(0);
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.id, result.eventId)),
    );
    expect(event).toMatchObject({ status: "processing", attempts: 2 });
    modelHeld.open();
    expect((await blocked).status).toBe("skipped");
  });

  it("does not let go of an event while a text of its buyer's is being sent", async () => {
    // The run that took the event over would find that text marked as on its way and take
    // it for sent, when the request may never have left this process.
    const modelHeld = gate();
    let first = true;
    const h = harness(database, {
      queueMode: "manual",
      script: async (request) => {
        if (toolOutputs(request).length > 0) {
          return { toolCalls: [] };
        }
        if (first) {
          first = false;
          await modelHeld.opened;
        }
        return { toolCalls: [call("reply_to_customer", { text: "Done.", finished: true })] };
      },
    });
    const result = await h.text(newPhone(), "hello");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.ambaron.inlineQueue?.pending.splice(0);
    const { runner } = h.ambaron;
    const blocked = runner.processWaiting(result.customerId);
    await until(() => h.model.requests.length === 1, "the run is waiting on the model");
    const [sending] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .insert(actions)
        .values({
          customerId: result.customerId,
          kind: "message.send",
          idempotencyKey: "a-text-mid-send",
          payload: {},
          status: "sending",
          policyReason: "for a test",
        })
        .returning({ id: actions.id }),
    );
    expect(await runner.releaseHeld()).toBe(0);
    const row = async () => {
      const [event] = await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(events).where(eq(events.id, result.eventId)),
      );
      return event;
    };
    expect(await row()).toMatchObject({ status: "processing", attempts: 1 });
    // Once the text's outcome is settled, the event can be let go.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(actions)
        .set({ status: "unknown" })
        .where(eq(actions.id, sending?.id ?? "")),
    );
    expect(await runner.releaseHeld()).toBe(1);
    expect(await row()).toMatchObject({ status: "received", attempts: 1 });
    modelHeld.open();
    expect(await blocked).toEqual({ ran: 0 });
  });

  it("hands straight back, uncounted, an event it claimed just as the stop began", async () => {
    // The stop's own release cannot see a claim that was still on its way to the database.
    const h = harness(database, { queueMode: "manual" });
    const result = await h.text(newPhone(), "hello");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.ambaron.inlineQueue?.pending.splice(0);
    const { runner } = h.ambaron;
    // The claim is sent, and the stop begins before the database has answered it.
    const claiming = runner.processEvent(result.eventId);
    runner.stopClaiming();
    expect((await claiming).status).toBe("skipped");
    expect(runner.holding()).toBe(0);
    expect(h.model.requests).toHaveLength(0);
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.id, result.eventId)),
    );
    expect(event).toMatchObject({ status: "received", attempts: 0 });
  });
});
