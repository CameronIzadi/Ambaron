// The timer mechanism and the limits on texting the buyer unasked, against docs/timers.md:
// one timer, one event, one text; quiet hours; the daily cap; and no model run. The one
// kind of timer left is still_looking. Every timer here is written by the test as the owner
// role; how the pass plans one is tested in test/searches-idle.test.ts.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WELCOME_TEXT } from "../src/account/welcome.js";
import { UNASKED_HELD } from "../src/actions/outbox.js";
import { stateNoteOf } from "../src/agent/model.js";
import { ScriptedModel } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { createAmbaron } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { actions, customerIdentities, customers, events, timers } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { sendTimerText, TimerHandlers } from "../src/timers/handlers.js";
import { DEFAULT_TIMER_SETTINGS, isQuiet, mustWait } from "../src/timers/settings.js";
import { alertTextKey, timerTextKey, unaskedTextsToday } from "../src/timers/unasked.js";
import { EVENT_RECEIVED } from "../src/workflows/inngest.js";
import { freshDatabase, harness, newPhone, refusal } from "./helpers.js";
import {
  addTimer,
  advanceTo,
  allTimers,
  DAY,
  HOUR,
  MINUTE,
  newCustomer,
  STILL_LOOKING,
  timerEvents,
} from "./timer-helpers.js";

// The test clock starts on Friday 2026-11-13 at 15:00 UTC, which is 10:00 AM in New York.
const START = new Date("2026-11-13T15:00:00.000Z");
/** Noon on that Friday in New York: well clear of the buyer's quiet hours. */
const DUE = new Date(START.getTime() + 2 * HOUR);

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await database.close();
});

const eventOfTimer = async (h: ReturnType<typeof harness>, timerId: string) => {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(events)
      .where(eq(events.dedupeKey, `timer.fired:schedule:${timerId}`)),
  );
  return row;
};

/** What sendTimerText needs, as the application wires it. */
const sendDeps = (h: ReturnType<typeof harness>) => ({
  outbox: h.ambaron.outbox,
  clock: h.clock,
  settings: DEFAULT_TIMER_SETTINGS,
});

describe("still_looking, the one kind of timer", () => {
  it("sends its fixed words", async () => {
    expect(STILL_LOOKING).toBe("Still looking for a car? Reply and I'll keep watching for you.");
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    expect(await h.ambaron.timerSweep.plan()).toBe(0);
    expect(await allTimers(h)).toEqual([]);
    await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    expect((await h.ambaron.housekeeping()).timers).toEqual({ planned: 0, raised: 1 });
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);
  });
});

describe("one timer, one event, one text", () => {
  it("turns a due timer into exactly one event and one text, however often it is raised", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    await addTimer(h.ambaron.db, scope, { dueAt: DUE });

    // Not due yet: nothing is handed over.
    expect(await h.ambaron.timerSweep.raise()).toBe(0);
    expect(await timerEvents(h)).toEqual([]);

    advanceTo(h, DUE);
    expect(await h.ambaron.timerSweep.raise()).toBe(1);
    expect(await h.ambaron.timerSweep.raise()).toBe(0);
    expect(await timerEvents(h)).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);
    const [timer] = await allTimers(h);
    expect(timer?.raisedAt?.getTime()).toBe(DUE.getTime());
    expect(timer).toMatchObject({ outcome: "sent" });
    expect(timer?.handledAt).not.toBeNull();
  });

  it("gives one event and one text when housekeeping runs twice", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });

    const first = await h.ambaron.housekeeping();
    expect(first.timers).toEqual({ planned: 0, raised: 1 });
    const second = await h.ambaron.housekeeping();
    expect(second.timers).toEqual({ planned: 0, raised: 0 });
    h.clock.advanceMinutes(10);
    await h.ambaron.housekeeping();

    expect(await timerEvents(h)).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);
    expect(h.ambaron.inlineQueue?.failures).toEqual([]);
  });

  it("drops the second hand-over after a crash between the hand-over and the mark", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const timerId = await addTimer(h.ambaron.db, scope, { dueAt: DUE });
    advanceTo(h, DUE);

    // The event was handed over, exactly as raise does it, and the process died before
    // the timer was marked.
    const handed = await h.ambaron.router.ingest({
      type: "timer.fired",
      source: "schedule",
      externalId: timerId,
      customerId: scope.customerId,
      kind: "still_looking",
      data: { timerId },
    });
    expect(handed.status).toBe("accepted");
    expect((await allTimers(h))[0]?.raisedAt).toBeNull();
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);

    expect(await h.ambaron.timerSweep.raise()).toBe(1);
    expect((await allTimers(h))[0]?.raisedAt).not.toBeNull();
    expect(await timerEvents(h)).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);
    expect(await h.ambaron.timerSweep.raise()).toBe(0);
  });

  it("still sends the text after a crash between storing the event and queueing it", async () => {
    const h = harness(database, { queueMode: "manual" });
    const { phone, scope } = await newCustomer(h);
    await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    const queue = h.ambaron.inlineQueue;
    if (!queue) {
      throw new Error("this test needs the in-process queue");
    }

    expect(await h.ambaron.timerSweep.raise()).toBe(1);
    expect(queue.pending).toHaveLength(1);
    // The job never reached the queue: the event is stored and nothing will run it.
    queue.pending.splice(0);
    await queue.drain();
    expect(h.messaging.bodies(phone)).toEqual([]);

    h.clock.advanceMinutes(6);
    const swept = await h.ambaron.housekeeping();
    expect(swept.requeued).toBe(1);
    expect(swept.timers.raised).toBe(0);
    await queue.drain();
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);
    expect(await timerEvents(h)).toHaveLength(1);
  });

  it("sends one text when the run dies mid-fire and is run again, and none when a finished event is run again", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const timerId = await addTimer(h.ambaron.db, scope, { dueAt: DUE });
    advanceTo(h, DUE);

    // The run dies after the text was written down and before it was sent.
    vi.spyOn(h.ambaron.outbox, "dispatch").mockRejectedValueOnce(new Error("the process died"));
    expect(await h.ambaron.timerSweep.raise()).toBe(1);
    const event = await eventOfTimer(h, timerId);
    expect(event?.status).toBe("failed");
    expect(h.ambaron.inlineQueue?.failures).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await allTimers(h))[0]?.handledAt).toBeNull();

    // The second try is made at its time: the claim takes a failed event only once it is due.
    h.clock.advanceMinutes(30 / 60);
    const again = await h.ambaron.runner.processEvent(event?.id ?? "");
    expect(again).toMatchObject({ status: "done", steps: 0, replied: true });
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "sent" });

    // A finished event is not claimed again.
    expect((await h.ambaron.runner.processEvent(event?.id ?? "")).status).toBe("skipped");
    // And if it were, as after a crash between the outcome and the event's own mark, the
    // stored outcome is all it finds.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(events)
        .set({ status: "received" })
        .where(eq(events.id, event?.id ?? "")),
    );
    expect((await h.ambaron.runner.processEvent(event?.id ?? "")).status).toBe("done");
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);
    expect(h.messaging.attempts).toBe(1);
  });

  it("goes on with the other timers when one hand-over throws, and hands that one over at the next pass", async () => {
    const h = harness(database);
    const first = await newCustomer(h);
    const second = await newCustomer(h);
    await addTimer(h.ambaron.db, first.scope, { dueAt: h.clock.now() });
    await addTimer(h.ambaron.db, second.scope, { dueAt: h.clock.now() });

    vi.spyOn(h.ambaron.router, "ingest").mockRejectedValueOnce(new Error("the database was away"));
    expect(await h.ambaron.timerSweep.raise()).toBe(1);
    expect((await allTimers(h)).filter((timer) => timer.raisedAt === null)).toHaveLength(1);
    expect(h.messaging.sent).toHaveLength(1);

    expect(await h.ambaron.timerSweep.raise()).toBe(1);
    expect(h.messaging.bodies(first.phone)).toEqual([STILL_LOOKING]);
    expect(h.messaging.bodies(second.phone)).toEqual([STILL_LOOKING]);
  });
});

describe("quiet hours", () => {
  it("does not raise a timer due at 2 a.m. on the buyer's clock, and raises it at 9 a.m.", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    // 07:00 UTC on Saturday is 2:00 a.m. in New York.
    const dueAt = new Date("2026-11-14T07:00:00.000Z");
    await addTimer(h.ambaron.db, scope, { dueAt });

    advanceTo(h, dueAt);
    expect((await h.ambaron.housekeeping()).timers).toEqual({ planned: 0, raised: 0 });
    advanceTo(h, "2026-11-14T13:59:00.000Z");
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(0);
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await allTimers(h))[0]?.raisedAt).toBeNull();

    advanceTo(h, "2026-11-14T14:00:00.000Z");
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);
  });

  it("reads each customer's own clock, and New York's when the buyer's cannot be read", async () => {
    const h = harness(database);
    const east = await newCustomer(h);
    const west = await newCustomer(h);
    const unreadable = await newCustomer(h);
    const setZone = (customerId: string, timezone: string) =>
      systemRun(h.ambaron.db, (tx) =>
        tx.update(customers).set({ timezone }).where(eq(customers.id, customerId)),
      );
    await setZone(west.scope.customerId, "America/Los_Angeles");
    await setZone(unreadable.scope.customerId, "Not/A_Zone");
    const dueAt = new Date("2026-11-14T07:00:00.000Z");
    for (const { scope } of [east, west, unreadable]) {
      await addTimer(h.ambaron.db, scope, { dueAt });
    }

    // 9:00 a.m. in New York is 6:00 a.m. in Los Angeles.
    advanceTo(h, "2026-11-14T14:00:00.000Z");
    expect((await h.ambaron.housekeeping()).timers).toEqual({ planned: 0, raised: 2 });
    expect(h.messaging.bodies(east.phone)).toEqual([STILL_LOOKING]);
    expect(h.messaging.bodies(unreadable.phone)).toEqual([STILL_LOOKING]);
    expect(h.messaging.bodies(west.phone)).toEqual([]);

    advanceTo(h, "2026-11-14T16:59:00.000Z");
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(0);
    advanceTo(h, "2026-11-14T17:00:00.000Z");
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(west.phone)).toEqual([STILL_LOOKING]);
  });

  it("is quiet from the start hour up to the end hour, over midnight or not", () => {
    // New York is five hours behind UTC in November.
    const at = (hour: number) => new Date(Date.UTC(2026, 10, 13, hour + 5));
    const zone = "America/New_York";
    // The defaults, 8 p.m. to 9 a.m.: up to, and not including, the end hour, so a check due at
    // 9:00 on the buyer's clock is not held.
    expect(isQuiet(at(20), zone, DEFAULT_TIMER_SETTINGS)).toBe(true);
    expect(isQuiet(at(8), zone, DEFAULT_TIMER_SETTINGS)).toBe(true);
    expect(isQuiet(new Date(at(9).getTime() - 60_000), zone, DEFAULT_TIMER_SETTINGS)).toBe(true);
    expect(isQuiet(at(9), zone, DEFAULT_TIMER_SETTINGS)).toBe(false);
    expect(isQuiet(at(19), zone, DEFAULT_TIMER_SETTINGS)).toBe(false);

    const none = { ...DEFAULT_TIMER_SETTINGS, quietStartHour: 9, quietEndHour: 9 };
    for (const hour of [0, 9, 21]) {
      expect(isQuiet(at(hour), zone, none)).toBe(false);
    }

    const night = { ...DEFAULT_TIMER_SETTINGS, quietStartHour: 1, quietEndHour: 5 };
    expect(isQuiet(at(0), zone, night)).toBe(false);
    expect(isQuiet(at(1), zone, night)).toBe(true);
    expect(isQuiet(at(4), zone, night)).toBe(true);
    expect(isQuiet(at(5), zone, night)).toBe(false);
    expect(isQuiet(at(22), zone, night)).toBe(false);

    // A timezone that cannot be read is read as New York.
    expect(isQuiet(at(20), "Not/A_Zone", DEFAULT_TIMER_SETTINGS)).toBe(true);
    expect(isQuiet(at(9), "Not/A_Zone", DEFAULT_TIMER_SETTINGS)).toBe(false);
  });
});

describe("the daily cap", () => {
  it("sends three of four timers that are due at once, and the fourth on the buyer's next day", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    for (let i = 0; i < 4; i += 1) {
      await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    }

    expect((await h.ambaron.housekeeping()).timers).toEqual({ planned: 0, raised: 3 });
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING, STILL_LOOKING, STILL_LOOKING]);

    expect((await h.ambaron.housekeeping()).timers.raised).toBe(0);
    // 7:49 PM on Friday in New York: the last moment of the buyer's day a timer may be raised.
    advanceTo(h, "2026-11-14T00:49:00.000Z");
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(0);
    expect(h.messaging.bodies(phone)).toHaveLength(3);
    expect((await allTimers(h)).filter((timer) => timer.raisedAt === null)).toHaveLength(1);

    // 9:00 AM on Saturday: a new day on the buyer's clock, less than 24 hours after the
    // first three. The cap counts the buyer's calendar day, not the last 24 hours.
    advanceTo(h, "2026-11-14T14:00:00.000Z");
    expect(h.clock.now().getTime() - START.getTime()).toBeLessThan(DAY);
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone)).toHaveLength(4);
  });

  it("counts the day on the buyer's own clock, wherever they are", async () => {
    const h = harness(database, { settings: { UNASKED_TEXTS_PER_DAY: "1" } });
    const { phone, scope } = await newCustomer(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ timezone: "America/Los_Angeles" })
        .where(eq(customers.id, scope.customerId)),
    );
    // 9:00 AM on Friday in Los Angeles: one text uses up the day.
    advanceTo(h, "2026-11-13T17:00:00.000Z");
    await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);
    // 7:30 PM in Los Angeles, before quiet hours, is already Saturday in UTC, and still Friday
    // for the buyer.
    advanceTo(h, "2026-11-14T03:30:00.000Z");
    await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(0);
    // 9:00 AM on Saturday in Los Angeles.
    advanceTo(h, "2026-11-14T17:00:00.000Z");
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING, STILL_LOOKING]);
  });
});

describe("what the day's count reads", () => {
  /** Writes a text of the buyer's as the owner role, with the moments given. */
  const writeText = async (
    h: ReturnType<typeof harness>,
    customerId: string,
    input: {
      unasked?: boolean;
      status: "approved" | "sent" | "failed" | "unknown";
      createdAt: string;
      sentAt?: string;
    },
  ) => {
    const scope = customerScope(h.ambaron.db, customerId);
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(actions).values({
        customerId,
        kind: "message.send",
        idempotencyKey: `test-${randomUUID()}`,
        payload: { conversationId, body: "A text.", ...(input.unasked ? { unasked: true } : {}) },
        status: input.status,
        policyReason: "a text a test writes",
        createdAt: new Date(input.createdAt),
        ...(input.sentAt ? { sentAt: new Date(input.sentAt) } : {}),
      }),
    );
  };
  const countAt = (h: ReturnType<typeof harness>, customerId: string, now: string) =>
    systemRun(h.ambaron.db, (tx) =>
      unaskedTextsToday(tx, { customerId, timezone: "America/New_York", now: new Date(now) }),
    );

  it("counts the texts tagged unasked, on the day each was sent, or recorded while it has not been", async () => {
    const h = harness(database);
    const { scope } = await newCustomer(h);
    const id = scope.customerId;
    // 11:58 PM on Friday in New York, sent at 12:01 AM on Saturday.
    await writeText(h, id, {
      unasked: true,
      status: "sent",
      createdAt: "2026-11-14T04:58:00.000Z",
      sentAt: "2026-11-14T05:01:00.000Z",
    });
    // Recorded at 11:59 PM on Friday and not yet sent.
    await writeText(h, id, {
      unasked: true,
      status: "approved",
      createdAt: "2026-11-14T04:59:00.000Z",
    });
    // Saturday morning: what was sent on Saturday counts, what waits since Friday does not.
    expect(await countAt(h, id, "2026-11-14T14:00:00.000Z")).toBe(1);

    // Neither an untagged text nor a tagged one that failed counts, whatever its day.
    await writeText(h, id, { status: "sent", createdAt: "2026-11-14T14:00:00.000Z" });
    await writeText(h, id, {
      unasked: true,
      status: "failed",
      createdAt: "2026-11-14T14:00:00.000Z",
    });
    // A tagged one that could not be confirmed does.
    await writeText(h, id, {
      unasked: true,
      status: "unknown",
      createdAt: "2026-11-14T14:00:00.000Z",
    });
    expect(await countAt(h, id, "2026-11-14T15:00:00.000Z")).toBe(2);
  });

  it("counts a raised timer whose text is written down once, by its text", async () => {
    const h = harness(database, { queueMode: "manual", settings: { UNASKED_TEXTS_PER_DAY: "2" } });
    const { scope } = await newCustomer(h);
    const first = await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    expect(await h.ambaron.timerSweep.raise()).toBe(1);
    // Its run has written its text down and not yet ended.
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(actions).values({
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: timerTextKey(first),
        payload: { conversationId, body: STILL_LOOKING, unasked: true },
        status: "approved",
        policyReason: "a timer's text a test writes",
        createdAt: h.clock.now(),
      }),
    );
    // One text so far: a second timer still finds room under a cap of two.
    await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    expect(await h.ambaron.timerSweep.raise()).toBe(1);
    // And now the day is full.
    await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    expect(await h.ambaron.timerSweep.raise()).toBe(0);
  });
});

describe("a timer starts no model run", () => {
  it("asks the model nothing for a timer, or for a timer event made by hand", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const asked = h.model.requests.length;
    await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);

    // A timer event that names no stored timer says nothing, whatever it carries.
    for (const data of [{ label: "haircut" }, { timerId: "not-an-id" }, { timerId: phone }]) {
      const made = await h.ambaron.router.ingest({
        type: "timer.fired",
        source: "schedule",
        externalId: `by-hand-${JSON.stringify(data)}`,
        customerId: scope.customerId,
        kind: "still_looking",
        data,
      });
      expect(made.status).toBe("accepted");
    }

    expect(h.model.requests.length).toBe(asked);
    expect(h.messaging.sent).toHaveLength(1);
    expect(h.ambaron.inlineQueue?.failures).toEqual([]);
    for (const event of await timerEvents(h)) {
      expect(event.status).toBe("done");
    }
  });

  it("writes down that nothing handles a kind with no handler", async () => {
    const h = harness(database);
    const { scope } = await newCustomer(h);
    const timerId = await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    // The application registers a handler for every kind, so this one is built with the
    // one there is taken away.
    const bare = new TimerHandlers({
      ...sendDeps(h),
      more: { still_looking: undefined },
    });
    const outcome = await bare.handle(scope, {
      type: "timer.fired",
      source: "schedule",
      externalId: timerId,
      customerId: scope.customerId,
      kind: "still_looking",
      data: { timerId },
    });
    expect(outcome).toBe("skipped: nothing handles this kind yet");
    expect((await allTimers(h))[0]).toMatchObject({
      id: timerId,
      outcome: "skipped: nothing handles this kind yet",
    });
    expect(h.messaging.sent).toEqual([]);
  });
});

describe("the run role and timers", () => {
  it("cannot write a timer, move one or raise one, and cannot see another customer's", async () => {
    const h = harness(database);
    const buyer = await newCustomer(h);
    const other = await newCustomer(h);
    const mine = await addTimer(h.ambaron.db, buyer.scope, { dueAt: h.clock.now() });
    const theirs = await addTimer(h.ambaron.db, other.scope, { dueAt: h.clock.now() });

    expect(
      await refusal(
        buyer.scope.run((tx) =>
          tx.insert(timers).values({
            customerId: buyer.scope.customerId,
            kind: "still_looking",
            dueAt: h.clock.now(),
            dedupeKey: "made-by-a-run",
          }),
        ),
      ),
    ).toContain("permission denied");
    for (const change of [
      { raisedAt: h.clock.now() },
      { dueAt: h.clock.now() },
      { kind: "still_looking" as const },
      { dedupeKey: "rewritten-by-a-run" },
    ]) {
      expect(
        await refusal(
          buyer.scope.run((tx) => tx.update(timers).set(change).where(eq(timers.id, mine))),
        ),
      ).toContain("permission denied");
    }
    expect(
      await refusal(buyer.scope.run((tx) => tx.delete(timers).where(eq(timers.id, mine)))),
    ).toContain("permission denied");

    const seen = await buyer.scope.run((tx) => tx.select({ id: timers.id }).from(timers));
    expect(seen).toEqual([{ id: mine }]);
    // Noting how another customer's timer ended changes nothing.
    const touched = await buyer.scope.run((tx) =>
      tx
        .update(timers)
        .set({ outcome: "sent" })
        .where(eq(timers.id, theirs))
        .returning({ id: timers.id }),
    );
    expect(touched).toEqual([]);
    expect((await allTimers(h)).every((timer) => timer.outcome === null)).toBe(true);
  });

  it("refuses a timer of a kind that is not there, whoever writes it", async () => {
    const h = harness(database);
    const { scope } = await newCustomer(h);
    for (const kind of ["appointment_reminder", "upkeep_due", "watch_found", "watch_ended"]) {
      expect(
        await refusal(
          systemRun(h.ambaron.db, (tx) =>
            tx.insert(timers).values({
              customerId: scope.customerId,
              kind: kind as "still_looking",
              dueAt: h.clock.now(),
              dedupeKey: `old-kind-${kind}`,
            }),
          ),
        ),
        kind,
      ).toMatch(/timers_kind_check/);
    }
  });
});

describe("through Inngest's wiring", () => {
  it("runs the timer pass in the housekeeping function and queues a raised timer as one job", async () => {
    const jobs: { eventId: string; customerId: string }[] = [];
    // Stands in for the Inngest server. Nothing here reaches the network.
    const fetchStub = vi.fn<typeof fetch>(async (_input, init) => {
      const sent = JSON.parse(String(init?.body ?? "[]")) as unknown;
      for (const entry of Array.isArray(sent) ? sent : []) {
        const event = entry as { name?: string; data?: { eventId: string; customerId: string } };
        if (event.name === EVENT_RECEIVED && event.data) {
          jobs.push(event.data);
        }
      }
      return new Response(JSON.stringify({ ids: ["01TEST"], status: 200 }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchStub);
    const clock = new ManualClock();
    const model = new ScriptedModel([]);
    const ambaron = createAmbaron(
      loadConfig({
        AMBARON_ENV: "test",
        PUBLIC_BASE_URL: "https://ambaron.test",
        QUEUE: "inngest",
        SIGNUP_REQUIRED: "off",
      } as NodeJS.ProcessEnv),
      // The script says nothing to the buyer's "hi", which a real model does not.
      { database, model, clock, nothingSaidLine: false, mayTextFor: async () => true },
    );
    expect(ambaron.inlineQueue).toBeUndefined();
    /** The status the SDK answers with when a step ran and its result is handed back. */
    const STEP_DONE = 206;
    /** What Inngest posts to run one of the two functions. */
    const invoke = (fn: string, data: Record<string, unknown>) =>
      ambaron.http.request(`/api/inngest?fnId=ambaron-${fn}&stepId=step`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          event: { name: EVENT_RECEIVED, data },
          events: [],
          steps: {},
          ctx: { run_id: `run-${jobs.length}-${fn}`, attempt: 0 },
        }),
      });

    const phone = newPhone();
    await ambaron.router.ingestExternal({
      type: "message.received",
      source: "test",
      externalId: "inngest-hi",
      channel: "imessage",
      from: phone,
      body: "hi",
    });
    expect(jobs).toHaveLength(1);
    expect((await invoke("process-event", jobs[0] ?? {})).status).toBe(STEP_DONE);
    const [identity] = await systemRun(ambaron.db, (tx) =>
      tx
        .select({ customerId: customerIdentities.customerId })
        .from(customerIdentities)
        .where(eq(customerIdentities.value, phone)),
    );
    const scope = customerScope(ambaron.db, identity?.customerId ?? "");
    await addTimer(ambaron.db, scope, { dueAt: clock.now() });

    // The cron's function does the timer pass: the timer is handed over and queued as one
    // job, and nothing runs until Inngest runs that job.
    expect((await invoke("housekeeping", {})).status).toBe(STEP_DONE);
    expect(jobs).toHaveLength(2);
    expect(jobs[1]?.customerId).toBe(scope.customerId);
    const [timer] = await systemRun(ambaron.db, (tx) => tx.select().from(timers));
    expect(timer?.raisedAt).not.toBeNull();
    // Only code's welcome to the first text has gone so far.
    expect(ambaron.fakes?.messaging.bodies()).toEqual([WELCOME_TEXT]);

    expect((await invoke("process-event", jobs[1] ?? {})).status).toBe(STEP_DONE);
    expect(ambaron.fakes?.messaging.bodies(phone)).toEqual([WELCOME_TEXT, STILL_LOOKING]);

    // The next minute's pass queues nothing more.
    clock.advanceMinutes(1);
    expect((await invoke("housekeeping", {})).status).toBe(STEP_DONE);
    expect(jobs).toHaveLength(2);
    expect(ambaron.fakes?.messaging.sent).toHaveLength(2);
    expect(model.requests).toHaveLength(1);
  });
});

describe("what the lead's reading of the first version added", () => {
  it("does not let timers that are held back keep the ones behind them waiting", async () => {
    const h = harness(database);
    const held = await newCustomer(h);
    const free = await newCustomer(h);
    // Three timers use up the first customer's day.
    for (let i = 0; i < 3; i += 1) {
      await addTimer(h.ambaron.db, held.scope, { dueAt: h.clock.now() });
    }
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(3);
    // Sixty more of the buyer's come due, all held by the cap, and all due before the other
    // customer's one. A pass raises fifty at most.
    h.clock.advanceMinutes(10);
    const now = h.clock.now();
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(timers).values(
        Array.from({ length: 60 }, (_unused, index) => ({
          customerId: held.scope.customerId,
          kind: "still_looking" as const,
          dueAt: new Date(now.getTime() - 5 * MINUTE),
          dedupeKey: `held-${index}`,
          createdAt: now,
        })),
      ),
    );
    await addTimer(h.ambaron.db, free.scope, { dueAt: now });

    expect((await h.ambaron.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(free.phone)).toEqual([STILL_LOOKING]);
    expect(h.messaging.bodies(held.phone)).toHaveLength(3);
  });

  it("sends the text an earlier try wrote down, and says so, though the check would now say nothing", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const timerId = await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    const [timer] = await allTimers(h);
    if (!timer) {
      throw new Error("the timer was not written");
    }

    // The first try writes the text down and dies before it is sent.
    vi.spyOn(h.ambaron.outbox, "dispatch").mockRejectedValueOnce(new Error("the process died"));
    await expect(
      sendTimerText(sendDeps(h), scope, timer, async () => ({ body: STILL_LOOKING })),
    ).rejects.toThrow("the process died");
    expect(h.messaging.bodies(phone)).toEqual([]);

    // By the second try the facts have moved, and the check would send nothing. The text
    // was on record as approved, and housekeeping would have sent it either way, so the
    // second try sends that one text and says what happened to it.
    let checked = false;
    const outcome = await sendTimerText(sendDeps(h), scope, timer, async () => {
      checked = true;
      return { skip: "the facts moved" };
    });
    expect(outcome).toBe("sent");
    expect(checked).toBe(false);
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);
    expect(timerId).toBe(timer.id);
  });
});

describe("what the first review found", () => {
  it("raises nothing in the last minutes before the buyer's quiet hours, so that queue delay cannot carry a text into them", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    // 7:55 PM on Friday in New York: five minutes before quiet hours start.
    advanceTo(h, "2026-11-14T00:55:00.000Z");
    expect((await h.ambaron.housekeeping()).timers).toMatchObject({ planned: 0, raised: 0 });
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect(
      mustWait(new Date("2026-11-14T00:49:00.000Z"), "America/New_York", DEFAULT_TIMER_SETTINGS),
    ).toBe(false);
    expect(
      mustWait(new Date("2026-11-14T00:50:00.000Z"), "America/New_York", DEFAULT_TIMER_SETTINGS),
    ).toBe(true);

    // 9:00 AM on Saturday.
    advanceTo(h, "2026-11-14T14:00:00.000Z");
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);
  });

  it("is not kept waiting by any number of timers of a customer who is asleep", async () => {
    const h = harness(database);
    const asleep = await newCustomer(h);
    const awake = await newCustomer(h);
    // 10:00 AM in New York is 7:00 AM in Los Angeles: quiet hours there.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ timezone: "America/Los_Angeles" })
        .where(eq(customers.id, asleep.scope.customerId)),
    );
    const now = h.clock.now();
    // Six hundred of the buyer's are due first: more than one pass reads.
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(timers).values(
        Array.from({ length: 600 }, (_unused, index) => ({
          customerId: asleep.scope.customerId,
          kind: "still_looking" as const,
          dueAt: new Date(now.getTime() - HOUR),
          dedupeKey: `asleep-${index}`,
          createdAt: now,
        })),
      ),
    );
    await addTimer(h.ambaron.db, awake.scope, { dueAt: now });

    expect((await h.ambaron.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(awake.phone)).toEqual([STILL_LOOKING]);
    expect(h.messaging.bodies(asleep.phone)).toEqual([]);
  });
});

describe("what the second review found", () => {
  it("does not count a timer that had nothing to say toward the buyer's day", async () => {
    const h = harness(database, { queueMode: "manual" });
    const { phone, scope } = await newCustomer(h);
    // 7:45 PM on the buyer's clock: three timers are raised, and the queue holds them past 8 PM.
    advanceTo(h, "2026-11-14T00:45:00.000Z");
    for (let i = 0; i < 3; i += 1) {
      await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    }
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(3);
    advanceTo(h, "2026-11-14T01:05:00.000Z");
    await h.ambaron.inlineQueue?.drain();
    // Each run found it was quiet hours and said nothing, and wrote that down itself.
    expect((await allTimers(h)).map((timer) => timer.outcome)).toEqual([
      "skipped: quiet hours",
      "skipped: quiet hours",
      "skipped: quiet hours",
    ]);
    expect(h.messaging.bodies(phone)).toEqual([]);

    // 9:00 AM, inside a day of the three: they did not use up the buyer's day, so three real texts go.
    advanceTo(h, "2026-11-14T14:00:00.000Z");
    for (let i = 0; i < 3; i += 1) {
      await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    }
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(3);
    await h.ambaron.inlineQueue?.drain();
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING, STILL_LOOKING, STILL_LOOKING]);
  });
});

describe("checked again when it is handled", () => {
  it("sends nothing for a timer raised just before quiet hours and handled after they start", async () => {
    const h = harness(database, { queueMode: "manual" });
    const { phone, scope } = await newCustomer(h);
    // 7:45 PM on the buyer's clock: clear of the ten minutes before quiet hours, so it is raised.
    advanceTo(h, "2026-11-14T00:45:00.000Z");
    const timerId = await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(1);
    // The queue is slow: the run starts at 8:05 PM.
    advanceTo(h, "2026-11-14T01:05:00.000Z");
    await h.ambaron.inlineQueue?.drain();
    expect(h.messaging.bodies(phone)).toEqual([]);
    const [timer] = await allTimers(h);
    expect(timer).toMatchObject({ id: timerId, outcome: "skipped: quiet hours" });
    // Not queued again: the morning's pass raises nothing and sends nothing.
    advanceTo(h, "2026-11-14T14:00:00.000Z");
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(0);
    await h.ambaron.inlineQueue?.drain();
    expect(h.messaging.bodies(phone)).toEqual([]);
  });

  it("ignores an event that names a timer before it is due", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const timerId = await addTimer(h.ambaron.db, scope, { dueAt: DUE });
    const made = await h.ambaron.router.ingest({
      type: "timer.fired",
      source: "schedule",
      externalId: `early-${timerId}`,
      customerId: scope.customerId,
      kind: "still_looking",
      data: { timerId },
    });
    expect(made.status).toBe("accepted");
    expect(h.messaging.sent).toEqual([]);
    // The row is left as it was, for its own time.
    expect((await allTimers(h))[0]).toMatchObject({ id: timerId, outcome: null, handledAt: null });

    advanceTo(h, DUE);
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([STILL_LOOKING]);
  });

  it("does not send a timer's recorded text once quiet hours begin, and its timer ends as held back", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    // 7:45 PM on the buyer's clock: the run writes the text down and dies before it is sent.
    advanceTo(h, "2026-11-14T00:45:00.000Z");
    const timerId = await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    vi.spyOn(h.ambaron.outbox, "dispatch").mockRejectedValueOnce(new Error("the process died"));
    expect(await h.ambaron.timerSweep.raise()).toBe(1);
    const [text] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(actions).where(eq(actions.customerId, scope.customerId)),
    );
    expect(text).toMatchObject({ status: "approved", payload: { unasked: true } });

    // 8:05 PM: the sweep of approved actions finds it, and it may not go now.
    advanceTo(h, "2026-11-14T01:05:00.000Z");
    expect(await h.ambaron.outbox.sweepApproved()).toBe(1);
    expect(h.messaging.bodies(phone)).toEqual([]);
    const [after] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.id, text?.id ?? "")),
    );
    expect(after).toMatchObject({ status: "failed", error: UNASKED_HELD.quiet });

    // The event's retry finds the text ended, and the timer ends as a held-back one does.
    const event = await eventOfTimer(h, timerId);
    await h.ambaron.runner.processEvent(event?.id ?? "");
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "skipped: quiet hours" });
    expect(h.messaging.bodies(phone)).toEqual([]);
  });

  it("does not tell the buyer's next run of a timer's text held when it was to be sent", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    advanceTo(h, "2026-11-14T00:45:00.000Z");
    await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    vi.spyOn(h.ambaron.outbox, "dispatch").mockRejectedValueOnce(new Error("the process died"));
    expect(await h.ambaron.timerSweep.raise()).toBe(1);
    advanceTo(h, "2026-11-14T01:05:00.000Z");
    expect(await h.ambaron.outbox.sweepApproved()).toBe(1);
    const [text] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(actions).where(eq(actions.customerId, scope.customerId)),
    );
    expect(text).toMatchObject({ status: "failed", error: UNASKED_HELD.quiet });

    // The buyer texts that evening. The held question is not among the texts that did not go
    // through: its step is tried again a day later, and the run would repeat it.
    await h.text(phone, "any news?");
    await h.ambaron.inlineQueue?.drain();
    const shown = stateNoteOf(h.model.requests.at(-1) ?? { messages: [] });
    expect(shown).toContain('"texts_to_buyer_that_did_not_go_through": []');
    expect(shown).not.toContain(STILL_LOOKING);
  });

  it("still sends an ordinary reply that was recorded before quiet hours", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    advanceTo(h, "2026-11-14T00:45:00.000Z");
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    const { action } = await scope.run((tx) =>
      h.ambaron.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `reply-${randomUUID()}`,
        payload: { conversationId, body: "Here is what you asked for." },
        status: "approved",
        grant: allowMessageToCustomer(),
      }),
    );
    advanceTo(h, "2026-11-14T01:05:00.000Z");
    expect(await h.ambaron.outbox.dispatch(scope, action.id)).toMatchObject({ status: "sent" });
    expect(h.messaging.bodies(phone)).toEqual(["Here is what you asked for."]);
  });

  it("does not send a timer's recorded text once the buyer has turned unasked texts off", async () => {
    const h = harness(database);
    const { phone, scope } = await newCustomer(h);
    const timerId = await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    vi.spyOn(h.ambaron.outbox, "dispatch").mockRejectedValueOnce(new Error("the process died"));
    expect(await h.ambaron.timerSweep.raise()).toBe(1);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ unaskedOffAt: h.clock.now() })
        .where(eq(customers.id, scope.customerId)),
    );
    h.clock.advanceMinutes(3);
    expect(await h.ambaron.outbox.sweepApproved()).toBe(1);
    const event = await eventOfTimer(h, timerId);
    await h.ambaron.runner.processEvent(event?.id ?? "");
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await allTimers(h))[0]).toMatchObject({ outcome: "skipped: unasked texts are off" });
  });

  it("holds a raised timer to the daily cap when it is handled, counting an alert sent in between", async () => {
    const h = harness(database, { queueMode: "manual", settings: { UNASKED_TEXTS_PER_DAY: "1" } });
    const { phone, scope } = await newCustomer(h);
    const timerId = await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(1);
    // A second pass while the queue still holds it raises nothing more: the timer in flight
    // counts toward the day.
    await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
    expect((await h.ambaron.housekeeping()).timers.raised).toBe(0);

    // Before the queue runs the timer, a check's alert goes out to the buyer.
    const found = await h.ambaron.router.ingest({
      type: "search.found",
      source: "check",
      externalId: `check-${timerId}`,
      customerId: scope.customerId,
      searchId: randomUUID(),
      checkCount: 1,
      items: [{ listingId: randomUUID(), kind: "new" }],
    });
    if (found.status !== "accepted") {
      throw new Error("the event was not stored");
    }
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(actions).values({
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: alertTextKey(found.eventId),
        payload: { conversationId, body: "An alert.", unasked: true },
        status: "sent",
        policyReason: "an alert a test records as sent",
        createdAt: h.clock.now(),
      }),
    );
    h.clock.advanceMinutes(60);
    await h.ambaron.inlineQueue?.drain();
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect((await allTimers(h)).find((timer) => timer.id === timerId)?.outcome).toBe(
      "skipped: daily cap",
    );
  });
});
