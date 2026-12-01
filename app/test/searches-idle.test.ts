// An idle search stops costing money (docs/searches.md, rule 10): after IDLE_ASK_DAYS with no
// text from the buyer, one still_looking timer asks if they are still looking; it counts as
// asked only once that text is recorded as sent; IDLE_PAUSE_DAYS later, with no text in
// between, the search is paused in fixed words; and any text from the buyer after the question
// keeps it running. A buyer who was not asked is never paused. The timer pass looks across
// customers, so each test has a database of its own.

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { actions, customers, searches, timers } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { timerTextKey } from "../src/timers/unasked.js";
import { STILL_LOOKING_PAUSED_TEXT, STILL_LOOKING_TEXT } from "../src/timers/wording.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { greetedBuyer, reply, runningSearch, says, searchScript } from "./search-helpers.js";
import { addTimer, advanceTo, allTimers, DAY, HOUR } from "./timer-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

// The test clock starts on Friday 13 November 2026 at 15:00 UTC, 10:00 in New York.
const START = new Date("2026-11-13T15:00:00.000Z");
const at = (days: number, hours = 0) => new Date(START.getTime() + days * DAY + hours * HOUR);

async function setup(queueMode: "immediate" | "manual" = "immediate") {
  const h = harness(database, {
    script: searchScript({
      "yes, still looking": (_r, outputs) => (outputs.length ? undefined : [reply("Great.")]),
    }),
    queueMode,
  });
  const buyer = await greetedBuyer(h);
  const searchId = await runningSearch(h, buyer.scope);
  return { h, ...buyer, searchId };
}

const searchOf = async (h: Harness, id: string) =>
  (await systemRun(h.ambaron.db, (tx) => tx.select().from(searches).where(eq(searches.id, id))))[0];

const questions = (h: Harness, phone: string) =>
  h.messaging.bodies(phone).filter((body) => body === STILL_LOOKING_TEXT);

async function passAt(h: Harness, when: Date): Promise<void> {
  advanceTo(h, when);
  await h.ambaron.housekeeping();
  await h.ambaron.inlineQueue?.drain();
}

describe("the idle question", () => {
  it("is sent once after 21 quiet days, and the pause follows 7 days after it with no text in between", async () => {
    const { h, phone, searchId } = await setup();
    await passAt(h, at(21, -1));
    expect(questions(h, phone)).toEqual([]);
    expect(await allTimers(h)).toEqual([]);

    await passAt(h, at(21, 1));
    expect(questions(h, phone)).toEqual([STILL_LOOKING_TEXT]);
    // Asked only once its text is recorded as sent: the next pass reads that moment.
    const sentAt = h.clock.now();
    await passAt(h, at(21, 2));
    expect((await searchOf(h, searchId))?.idleAskedAt).toEqual(sentAt);
    for (const day of [22, 24, 27]) {
      await passAt(h, at(day));
    }
    expect(questions(h, phone)).toHaveLength(1);
    expect((await searchOf(h, searchId))?.status).toBe("active");

    await passAt(h, at(28, 2));
    expect((await searchOf(h, searchId))?.status).toBe("paused");
    expect(h.messaging.bodies(phone).at(-1)).toBe(STILL_LOOKING_PAUSED_TEXT);
    await passAt(h, at(29));
    expect(
      h.messaging.bodies(phone).filter((body) => body === STILL_LOOKING_PAUSED_TEXT),
    ).toHaveLength(1);
    expect(questions(h, phone)).toHaveLength(1);
  });

  it("keeps the search running when the buyer texts anything after the question", async () => {
    const { h, phone, searchId } = await setup();
    await passAt(h, at(21, 1));
    await passAt(h, at(21, 2));
    expect((await searchOf(h, searchId))?.idleAskedAt).not.toBeNull();
    advanceTo(h, at(23));
    await says(h, phone, "yes, still looking");
    await passAt(h, at(23, 1));
    expect((await searchOf(h, searchId))?.idleAskedAt).toBeNull();
    await passAt(h, at(29));
    await passAt(h, at(31));
    expect((await searchOf(h, searchId))?.status).toBe("active");
    expect(h.messaging.bodies(phone)).not.toContain(STILL_LOOKING_PAUSED_TEXT);
    expect(questions(h, phone)).toHaveLength(1);
  });

  it("asks again the next day when the question definitely failed, and pauses only from one that went", async () => {
    const { h, phone, searchId } = await setup();
    h.messaging.mode = "refuse";
    await passAt(h, at(21, 1));
    h.messaging.mode = "ok";
    const [question] = await allTimers(h);
    expect(question?.outcome).toBe("not sent: the text failed");
    expect(await searchOf(h, searchId)).toMatchObject({ status: "active", idleAskedAt: null });
    // The next pass plans the question again, a day after the first.
    await passAt(h, at(22));
    const planned = await allTimers(h);
    expect(planned).toHaveLength(2);
    expect(planned[1]?.dueAt).toEqual(at(22, 1));
    expect(questions(h, phone)).toEqual([]);
    await passAt(h, at(22, 1));
    expect(questions(h, phone)).toEqual([STILL_LOOKING_TEXT]);
    await passAt(h, at(22, 2));
    expect((await searchOf(h, searchId))?.idleAskedAt).toEqual(at(22, 1));
    // Seven days after the first try is not seven days after the one that went.
    await passAt(h, at(28, 2));
    expect((await searchOf(h, searchId))?.status).toBe("active");
    await passAt(h, at(29, 2));
    expect((await searchOf(h, searchId))?.status).toBe("paused");
    expect(h.messaging.bodies(phone).at(-1)).toBe(STILL_LOOKING_PAUSED_TEXT);
  });

  for (const when of ["before", "after"] as const) {
    it(`does not start the pause clock from a question reported as not delivered ${when} the next pass`, async () => {
      const { h, phone, searchId } = await setup();
      await passAt(h, at(21, 1));
      expect(questions(h, phone)).toEqual([STILL_LOOKING_TEXT]);
      if (when === "after") {
        await passAt(h, at(21, 2));
        expect((await searchOf(h, searchId))?.idleAskedAt).toEqual(at(21, 1));
      }
      // The provider took the question and then reported that it did not reach the buyer.
      const [question] = await allTimers(h);
      const [sent] = await systemRun(h.ambaron.db, (tx) =>
        tx
          .select()
          .from(actions)
          .where(eq(actions.idempotencyKey, timerTextKey(question?.id ?? ""))),
      );
      expect(
        await h.ambaron.outbox.markUndelivered(h.messaging.name, sent?.providerRef ?? ""),
      ).toBe(true);

      await passAt(h, at(21, 3));
      expect((await searchOf(h, searchId))?.idleAskedAt).toBeNull();
      await passAt(h, at(21, 4));
      // Asked again a day after the first, and paused only seven days after that one.
      expect((await allTimers(h)).map((timer) => timer.dueAt)).toEqual([at(21, 1), at(22, 1)]);
      await passAt(h, at(22, 1));
      expect(questions(h, phone)).toHaveLength(2);
      await passAt(h, at(28, 3));
      expect((await searchOf(h, searchId))?.status).toBe("active");
      await passAt(h, at(29, 2));
      expect((await searchOf(h, searchId))?.status).toBe("paused");
    });
  }

  it("is planned again for the next day when its timer was held back by quiet hours", async () => {
    const { h, phone } = await setup("manual");
    // 19:45 in New York on 4 December: awake, so the question is planned and raised.
    advanceTo(h, "2026-12-05T00:45:00.000Z");
    await h.ambaron.housekeeping();
    const [first] = await allTimers(h);
    expect(first?.dueAt.toISOString()).toBe("2026-12-05T00:45:00.000Z");
    expect(first?.raisedAt).not.toBeNull();
    // Its run comes late, at 21:00, inside the buyer's quiet hours.
    advanceTo(h, "2026-12-05T02:00:00.000Z");
    await h.ambaron.inlineQueue?.drain();
    expect((await allTimers(h))[0]?.outcome).toBe("skipped: quiet hours");
    expect(questions(h, phone)).toEqual([]);
    await h.ambaron.housekeeping();
    const planned = await allTimers(h);
    expect(planned).toHaveLength(2);
    expect(planned[1]?.dueAt.toISOString()).toBe("2026-12-06T00:45:00.000Z");
    // Not raised until it is due, and then sent.
    await h.ambaron.inlineQueue?.drain();
    advanceTo(h, "2026-12-06T00:45:00.000Z");
    await h.ambaron.housekeeping();
    await h.ambaron.inlineQueue?.drain();
    expect(questions(h, phone)).toEqual([STILL_LOOKING_TEXT]);
  });

  it("is not planned while the buyer has unasked texts switched off", async () => {
    const { h, phone, scope } = await setup();
    await switchOff(h, scope);
    await passAt(h, at(21, 1));
    await passAt(h, at(30));
    expect(await allTimers(h)).toEqual([]);
    expect(questions(h, phone)).toEqual([]);
  });
});

async function switchOff(h: Harness, scope: Scope): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx
      .update(customers)
      .set({ unaskedOffAt: h.clock.now() })
      .where(eq(customers.id, scope.customerId)),
  );
}

describe("the still_looking timer's run", () => {
  it("checks the stored rows again before it sends: a search still running, no text since, unasked texts on", async () => {
    const h = harness(database, { script: searchScript({}) });
    const cases: [string, (scope: Scope, timerId: string) => Promise<void>][] = [
      [
        "skipped: no search is running",
        async (scope) => {
          await systemRun(h.ambaron.db, (tx) =>
            tx
              .update(searches)
              .set({ status: "ended" })
              .where(eq(searches.customerId, scope.customerId)),
          );
        },
      ],
      ["skipped: unasked texts are off", (scope) => switchOff(h, scope)],
      [
        "skipped: the buyer has texted since",
        async (_scope, timerId) => {
          const [timer] = await systemRun(h.ambaron.db, (tx) =>
            tx.select().from(timers).where(eq(timers.id, timerId)),
          );
          await systemRun(h.ambaron.db, (tx) =>
            tx
              .update(timers)
              .set({ subjectAt: new Date((timer?.subjectAt?.getTime() ?? 0) - HOUR) })
              .where(eq(timers.id, timerId)),
          );
        },
      ],
      [
        "skipped: the timer names no search",
        async (_scope, timerId) => {
          await systemRun(h.ambaron.db, (tx) =>
            tx.update(timers).set({ data: {} }).where(eq(timers.id, timerId)),
          );
        },
      ],
    ];
    for (const [outcome, change] of cases) {
      const { phone, scope } = await greetedBuyer(h);
      const timerId = await addTimer(h.ambaron.db, scope, { dueAt: h.clock.now() });
      await change(scope, timerId);
      await h.ambaron.timerSweep.raise();
      const [row] = await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(timers).where(eq(timers.id, timerId)),
      );
      expect(row?.outcome, outcome).toBe(outcome);
      expect(questions(h, phone), outcome).toEqual([]);
    }
  });
});
