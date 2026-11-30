import { afterEach, describe, expect, it } from "vitest";
import { WorkerPool } from "../src/workflows/pool.js";

// The pool alone, with a handler and a poll of the test's own: no database. What it does with
// a real database and two servers is in test/two-instances.test.ts.

/** A promise and the function that settles it. */
function gate(): { opened: Promise<void>; open(): void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** Lets every promise callback that is ready run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 400; tries += 1) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting until ${what}`);
}

/**
 * A handler whose every call waits until the test lets it go, and which records what ran
 * and how many ran at once.
 */
function heldHandler() {
  const started: string[] = [];
  const gates = new Map<string, { opened: Promise<void>; open(): void }[]>();
  let now = 0;
  let most = 0;
  const handler = async (customerId: string) => {
    started.push(customerId);
    now += 1;
    most = Math.max(most, now);
    const held = gate();
    gates.set(customerId, [...(gates.get(customerId) ?? []), held]);
    try {
      await held.opened;
    } finally {
      now -= 1;
    }
  };
  return {
    handler,
    started,
    get most() {
      return most;
    },
    /** Lets the oldest held call for this buyer go. */
    release(customerId: string) {
      const list = gates.get(customerId) ?? [];
      const first = list.shift();
      if (!first) {
        throw new Error(`no call for ${customerId} is held`);
      }
      first.open();
    },
    releaseAll() {
      for (const list of gates.values()) {
        for (const held of list.splice(0)) {
          held.open();
        }
      }
    },
  };
}

const job = (customerId: string) => ({ eventId: `event-${customerId}`, customerId });
const noneWaiting = async () => [];

const pools: WorkerPool[] = [];
function pool(options: ConstructorParameters<typeof WorkerPool>[0]): WorkerPool {
  const made = new WorkerPool({ pollEveryMs: 60_000, ...options });
  pools.push(made);
  return made;
}
afterEach(async () => {
  for (const made of pools.splice(0)) {
    await made.stop(0);
  }
});

describe("the worker pool", () => {
  it("returns from enqueue before the job has ended", async () => {
    const held = heldHandler();
    const p = pool({ workers: 2, handler: held.handler, findWaiting: noneWaiting });
    await p.enqueue(job("a"));
    expect(held.started).toEqual(["a"]);
    expect(p.runningNow).toEqual(["a"]);
    held.release("a");
    await p.idle();
    expect(p.runningNow).toEqual([]);
  });

  it("runs at most the set number of buyers side by side, and starts the next as one ends", async () => {
    const held = heldHandler();
    const p = pool({ workers: 2, handler: held.handler, findWaiting: noneWaiting });
    for (const id of ["a", "b", "c", "d"]) {
      await p.enqueue(job(id));
    }
    expect(held.started).toEqual(["a", "b"]);
    held.release("b");
    await until(() => held.started.length === 3, "a third job starts");
    expect(held.started).toEqual(["a", "b", "c"]);
    held.releaseAll();
    await until(() => held.started.length === 4, "the fourth job starts");
    held.releaseAll();
    await p.idle();
    expect(held.most).toBe(2);
  });

  it("never runs one buyer twice at once, and runs them exactly once more for a job noted meanwhile", async () => {
    const held = heldHandler();
    const p = pool({ workers: 4, handler: held.handler, findWaiting: noneWaiting });
    await p.enqueue(job("a"));
    // Three more jobs for the same buyer while the first runs: one more run covers them all.
    await p.enqueue(job("a"));
    await p.enqueue(job("a"));
    await p.enqueue(job("a"));
    await settle();
    expect(held.started).toEqual(["a"]);
    held.release("a");
    await until(() => held.started.length === 2, "the buyer's second run starts");
    expect(held.most).toBe(1);
    held.release("a");
    await p.idle();
    await settle();
    expect(held.started).toEqual(["a", "a"]);
  });

  it("keeps buyers waiting in the order they were first noted", async () => {
    const held = heldHandler();
    const p = pool({ workers: 1, handler: held.handler, findWaiting: noneWaiting });
    for (const id of ["a", "b", "c", "b", "d", "c"]) {
      await p.enqueue(job(id));
    }
    for (const id of ["a", "b", "c", "d"]) {
      await until(() => held.started.at(-1) === id, `${id} starts`);
      held.release(id);
    }
    await p.idle();
    expect(held.started).toEqual(["a", "b", "c", "d"]);
  });

  it("logs a failed job in fixed words without its message, and goes on with the next", async () => {
    const lines: string[] = [];
    const ran: string[] = [];
    const p = pool({
      workers: 1,
      handler: async (customerId) => {
        ran.push(customerId);
        if (customerId === "a") {
          throw new Error("the buyer +15551234567 wrote: my card is 4242");
        }
      },
      findWaiting: noneWaiting,
      log: (line) => lines.push(line),
    });
    await p.enqueue(job("a"));
    await p.enqueue(job("b"));
    await p.idle();
    expect(ran).toEqual(["a", "b"]);
    expect(lines).toEqual([
      "queue: a buyer's events stopped short and wait for another try: Error",
    ]);
  });

  it("logs a handler that throws before it awaits, and does not stay busy with it", async () => {
    const lines: string[] = [];
    const p = pool({
      workers: 1,
      handler: (() => {
        throw new TypeError("at once");
      }) as unknown as (customerId: string) => Promise<unknown>,
      findWaiting: noneWaiting,
      log: (line) => lines.push(line),
    });
    await p.enqueue(job("a"));
    await p.idle();
    expect(p.runningNow).toEqual([]);
    expect(lines).toEqual([
      "queue: a buyer's events stopped short and wait for another try: TypeError",
    ]);
  });

  it("notes what the poll finds, with a first look when it starts", async () => {
    const held = heldHandler();
    let looks = 0;
    const p = pool({
      workers: 4,
      handler: held.handler,
      findWaiting: async () => {
        looks += 1;
        return ["a", "b"];
      },
    });
    expect(looks).toBe(0);
    p.start();
    await until(() => held.started.length === 2, "the poll's buyers start");
    expect(looks).toBe(1);
    expect(held.started).toEqual(["a", "b"]);
    held.releaseAll();
    await p.idle();
  });

  it("polls on its schedule", async () => {
    let looks = 0;
    const p = pool({
      workers: 1,
      pollEveryMs: 5,
      handler: async () => {},
      findWaiting: async () => {
        looks += 1;
        return [];
      },
    });
    p.start();
    await until(() => p.polls >= 3, "three looks have ended");
    expect(looks).toBeGreaterThanOrEqual(3);
  });

  it("skips a look while the last is still running", async () => {
    const lookHeld = gate();
    let looks = 0;
    const p = pool({
      workers: 1,
      handler: async () => {},
      findWaiting: async () => {
        looks += 1;
        await lookHeld.opened;
        return [];
      },
    });
    p.start();
    const again = p.pollNow();
    const andAgain = p.pollNow();
    expect(looks).toBe(1);
    lookHeld.open();
    await Promise.all([again, andAgain]);
    expect(looks).toBe(1);
    expect(p.polls).toBe(1);
    await p.pollNow();
    expect(looks).toBe(2);
  });

  it("logs a failed look in fixed words and looks again the next time", async () => {
    const lines: string[] = [];
    const ran: string[] = [];
    let looks = 0;
    const p = pool({
      workers: 1,
      handler: async (customerId) => {
        ran.push(customerId);
      },
      findWaiting: async () => {
        looks += 1;
        if (looks === 1) {
          throw new Error("connect ECONNREFUSED postgres://owner:secret@db.internal:5432/ambaron");
        }
        return ["a"];
      },
      log: (line) => lines.push(line),
    });
    await p.pollNow();
    await p.pollNow();
    await p.idle();
    expect(ran).toEqual(["a"]);
    expect(lines).toEqual([
      "queue: the look for waiting events failed, and the next look runs as planned: Error",
    ]);
  });

  it("starts nothing once stopped, and resolves as soon as the running jobs end", async () => {
    const held = heldHandler();
    let looks = 0;
    const p = pool({
      workers: 1,
      pollEveryMs: 5,
      handler: held.handler,
      findWaiting: async () => {
        looks += 1;
        return [];
      },
    });
    p.start();
    await p.enqueue(job("a"));
    await p.enqueue(job("b"));
    await p.enqueue(job("a"));
    const stopping = p.stop(60_000);
    const looksAtStop = looks;
    await p.enqueue(job("c"));
    held.release("a");
    const stopped = await stopping;
    expect(stopped).toEqual({ stillRunning: [] });
    // b was waiting and is forgotten, and a's second run, noted while it ran, is not made.
    expect(held.started).toEqual(["a"]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(looks).toBe(looksAtStop);
    expect(held.started).toEqual(["a"]);
  });

  it("resolves at the deadline when a job does not end, and names the buyers still running", async () => {
    const held = heldHandler();
    const p = pool({ workers: 2, handler: held.handler, findWaiting: noneWaiting });
    await p.enqueue(job("a"));
    await p.enqueue(job("b"));
    held.release("b");
    await until(() => p.runningNow.length === 1, "b has ended");
    const stopped = await p.stop(20);
    expect(stopped).toEqual({ stillRunning: ["a"] });
    held.release("a");
    await p.idle();
  });
});
