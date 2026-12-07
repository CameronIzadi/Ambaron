// How the texting provider's word on a buyer's chat paces the texts the buyer did not ask for
// (docs/alerts.md, rule 13; docs/timers.md). The check and the timer pass look across
// customers, so each test has a database of its own. The stand-in texting provider reports the
// status a test sets, or one worked out by a rule of the test's own; the shapes of Linq's own
// deliveries are tested in test/linq.test.ts, and the recording in test/pacing.test.ts.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelRequest, ModelResponse } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { ALERT_NOTE_HEAD, ALERT_NOTE_UNANSWERED } from "../src/alerts/runner.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { actions, conversations, type ProviderHealth, searches, timers } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { pacingNow } from "../src/timers/pacing.js";
import { healthCountLine, TimerSweep } from "../src/timers/sweep.js";
import {
  STILL_LOOKING_PACED_TEXT,
  STILL_LOOKING_PAUSED_TEXT,
  STILL_LOOKING_TEXT,
} from "../src/timers/wording.js";
import { freshDatabase, type Harness, harness, toolOutputs } from "./helpers.js";
import {
  carsOf,
  checkFor,
  FakePace,
  fakeListings,
  greetedBuyer,
  PAST_OVERLAP_MINUTES,
  runningSearch,
  searchScript,
  setPlan,
} from "./search-helpers.js";
import { advanceTo } from "./timer-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

/** A search id whose checks are moved on by no minutes, so its times can be written out. */
const NO_SPREAD = "00000000-0000-4000-8000-00000000000a";
/** The words of every alert in these tests. Plain, so the guard keeps them. */
const ALERT_WORDS = "These fit what you asked for.";
/** An instant on a clock in New York, the buyer's clock here (after daylight saving time ended). */
const ny = (day: string, time: string) => new Date(`${day}T${time}:00-05:00`);

const isAlertRun = (request: ModelRequest) =>
  request.tools.some((tool) => tool.name === "send_alert");

/** The ids of the cars in an alert run's note, in its order. */
function noteIds(request: ModelRequest): string[] {
  const note = request.messages.find(
    (message) => message.role === "user" && message.content.startsWith(ALERT_NOTE_HEAD),
  );
  if (note?.role !== "user") {
    throw new Error("the alert run was given no note");
  }
  const marker = "within each kind of news:\n";
  return (
    JSON.parse(note.content.slice(note.content.indexOf(marker) + marker.length)) as {
      listing_id: string;
    }[]
  ).map((car) => car.listing_id);
}

async function setup(settings: Record<string, string> = {}, queueMode?: "manual") {
  const talk = searchScript({}) as (request: ModelRequest, turn: number) => ModelResponse;
  const h = harness(database, {
    settings,
    ...(queueMode ? { queueMode } : {}),
    script: (request, turn) =>
      isAlertRun(request)
        ? toolOutputs(request).length > 0
          ? { toolCalls: [] }
          : {
              toolCalls: [
                call("send_alert", {
                  listing_ids: noteIds(request).slice(0, 3),
                  message: ALERT_WORDS,
                }),
              ],
            }
        : talk(request, turn),
  });
  const buyer = await greetedBuyer(h);
  // An hour past the check's overlap, none of the stand-in's own cars is new to a search made
  // now. The clock reads 14:00 on Friday 13 November 2026 in New York.
  h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
  return { h, ...buyer };
}

/** One whole housekeeping pass, and the queue after it. */
async function housekeep(h: Harness) {
  const done = await h.ambaron.housekeeping();
  await h.ambaron.inlineQueue?.drain();
  return done;
}

/** A new car the stand-in lists now, of the search's make and model. */
const newCar = (h: Harness) => fakeListings(h).add({ make: "Honda", model: "CR-V" });

const alertsTo = (h: Harness, phone: string) =>
  h.messaging.bodies(phone).filter((body) => body.endsWith(ALERT_WORDS));

/** The buyer's thread, as the owner sets the provider's word on it. */
async function setHealth(
  h: Harness,
  scope: Scope,
  values: { status: ProviderHealth; pacedSince?: Date | null; at?: Date },
) {
  await systemRun(h.ambaron.db, (tx) =>
    tx
      .update(conversations)
      .set({
        providerHealth: values.status,
        providerHealthAt: values.at ?? h.clock.now(),
        ...(values.pacedSince !== undefined ? { pacedSince: values.pacedSince } : {}),
      })
      .where(eq(conversations.customerId, scope.customerId)),
  );
}

/** An unasked text of the buyer's, recorded as sent at a moment, as the daily cap counts one. */
async function unaskedText(h: Harness, scope: Scope, sentAt: Date) {
  const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId));
  await systemRun(h.ambaron.db, (tx) =>
    tx.insert(actions).values({
      customerId: scope.customerId,
      kind: "message.send",
      idempotencyKey: `unasked-${randomUUID()}`,
      payload: { conversationId, body: "An alert.", notice: true, unasked: true },
      status: "sent",
      sentAt,
      createdAt: sentAt,
      policyReason: allowMessageToCustomer().reason,
    }),
  );
}

const pacing = (h: Harness, scope: Scope) =>
  scope.run((tx) =>
    pacingNow(tx, {
      customerId: scope.customerId,
      timezone: "America/New_York",
      now: h.clock.now(),
    }),
  );

describe("what pacing allows, from the buyer's stored rows", () => {
  it("is open with no word from the provider, or a healthy one, and opted out on the provider's opt-out", async () => {
    const { h, scope } = await setup();
    expect(await pacing(h, scope)).toEqual({ state: "open", inStretch: false });
    await setHealth(h, scope, { status: "healthy" });
    expect(await pacing(h, scope)).toEqual({ state: "open", inStretch: false });
    // A status of at risk recorded with no stretch (as a stretch that the buyer's text ended).
    await setHealth(h, scope, { status: "at_risk" });
    expect(await pacing(h, scope)).toEqual({ state: "open", inStretch: false });
    await setHealth(h, scope, { status: "opted_out" });
    expect(await pacing(h, scope)).toEqual({ state: "opted_out", inStretch: false });
  });

  it("walks the ladder in a stretch: a day, then three, then the question, then silence", async () => {
    const { h, scope } = await setup();
    advanceTo(h, ny("2026-11-16", "09:00"));
    await unaskedText(h, scope, ny("2026-11-16", "09:00"));
    // The stretch began with the third unasked text, so it does not count among those after it.
    await setHealth(h, scope, { status: "at_risk", pacedSince: ny("2026-11-16", "09:00") });
    // n = 0: the next may go from the start of the next calendar day on the buyer's clock.
    advanceTo(h, ny("2026-11-16", "23:59"));
    expect(await pacing(h, scope)).toEqual({
      state: "wait",
      until: ny("2026-11-17", "00:00"),
      inStretch: true,
    });
    advanceTo(h, ny("2026-11-17", "09:00"));
    expect(await pacing(h, scope)).toEqual({ state: "open", inStretch: true });
    // n = 1: three calendar days after it.
    await unaskedText(h, scope, ny("2026-11-17", "09:05"));
    expect(await pacing(h, scope)).toEqual({
      state: "wait",
      until: ny("2026-11-20", "00:00"),
      inStretch: true,
    });
    advanceTo(h, ny("2026-11-20", "09:00"));
    expect((await pacing(h, scope)).state).toBe("open");
    // n = 2: only the question, three calendar days after the last.
    await unaskedText(h, scope, ny("2026-11-20", "09:05"));
    expect(await pacing(h, scope)).toEqual({
      state: "question",
      dueAt: ny("2026-11-23", "00:00"),
      pacedSince: ny("2026-11-16", "09:00"),
      inStretch: true,
    });
    // n = 3: nothing more.
    await unaskedText(h, scope, ny("2026-11-23", "08:00"));
    expect(await pacing(h, scope)).toEqual({ state: "silent", inStretch: true });
    // The status going back to healthy does not end the stretch.
    advanceTo(h, ny("2026-12-05", "09:00"));
    await setHealth(h, scope, { status: "healthy" });
    expect(await pacing(h, scope)).toEqual({ state: "silent", inStretch: true });
  });

  it("is silent on critical and opted out on the provider's opt-out, whatever the ladder says", async () => {
    const { h, scope } = await setup();
    await setHealth(h, scope, { status: "critical", pacedSince: h.clock.now() });
    expect(await pacing(h, scope)).toEqual({ state: "silent", inStretch: true });
    await setHealth(h, scope, { status: "opted_out" });
    expect(await pacing(h, scope)).toEqual({ state: "opted_out", inStretch: true });
    // A stretch with no unasked text ever sent has nothing to wait from.
    await setHealth(h, scope, { status: "at_risk" });
    expect(await pacing(h, scope)).toEqual({ state: "open", inStretch: true });
  });

  it("ends the stretch when the buyer texts, and counts nothing from it", async () => {
    const { h, phone, scope } = await setup();
    await unaskedText(h, scope, h.clock.now());
    await setHealth(h, scope, { status: "at_risk", pacedSince: h.clock.now() });
    expect((await pacing(h, scope)).state).toBe("wait");
    h.clock.advanceMinutes(1);
    await h.text(phone, "hi");
    await h.ambaron.inlineQueue?.drain();
    expect(await pacing(h, scope)).toEqual({ state: "open", inStretch: false });
  });

  it("stays silent on a stored critical after the buyer's reply, until a later reading says otherwise", async () => {
    const { h, phone, scope } = await setup();
    await unaskedText(h, scope, h.clock.now());
    await setHealth(h, scope, { status: "critical", pacedSince: h.clock.now() });
    h.clock.advanceMinutes(1);
    await h.text(phone, "hi");
    await h.ambaron.inlineQueue?.drain();
    // The reply ended the stretch; the stored critical still holds everything unasked.
    expect(await pacing(h, scope)).toEqual({ state: "silent", inStretch: false });
    // Critical with no stretch at all is silent too.
    await setHealth(h, scope, { status: "critical", pacedSince: null });
    expect(await pacing(h, scope)).toEqual({ state: "silent", inStretch: false });
    // Our reply's own send brings the next reading: healthy, and unasked texts may go.
    h.messaging.setChatHealth(phone, "healthy", h.clock.now());
    h.clock.advanceMinutes(1);
    await h.text(phone, "hi");
    await h.ambaron.inlineQueue?.drain();
    expect(await pacing(h, scope)).toEqual({ state: "open", inStretch: false });
  });
});

describe("a check and an alert while pacing holds them", () => {
  it("asks the provider nothing and marks nothing, and the car that appeared meanwhile is in the first alert after the buyer replies", async () => {
    const { h, phone, scope } = await setup();
    const id = await runningSearch(h, scope, { id: NO_SPREAD });
    await housekeep(h);
    advanceTo(h, ny("2026-11-14", "09:00"));
    await housekeep(h);
    await unaskedText(h, scope, ny("2026-11-14", "09:00"));
    await setHealth(h, scope, { status: "critical", pacedSince: ny("2026-11-14", "09:00") });

    // A car listed on Saturday afternoon; Sunday's and Monday's checks are held.
    advanceTo(h, ny("2026-11-14", "15:00"));
    const car = newCar(h);
    const asked = fakeListings(h).queries.length;
    for (const day of ["2026-11-15", "2026-11-16"]) {
      advanceTo(h, ny(day, "09:00"));
      const before = (await carsOf(h, id)).length;
      expect((await housekeep(h)).checks, day).toMatchObject({ checked: 0, held: 1 });
      expect((await carsOf(h, id)).length).toBe(before);
    }
    expect(fakeListings(h).queries).toHaveLength(asked);
    expect(alertsTo(h, phone)).toHaveLength(0);

    // The buyer replies on Monday afternoon; Tuesday's check finds Saturday's car.
    advanceTo(h, ny("2026-11-16", "15:00"));
    // The answer to it carries the provider's next word, healthy again.
    h.messaging.setChatHealth(phone, "healthy", h.clock.now());
    await h.text(phone, "hi");
    await h.ambaron.inlineQueue?.drain();
    advanceTo(h, ny("2026-11-17", "09:00"));
    expect((await housekeep(h)).checks).toMatchObject({ checked: 1, found: 1 });
    expect(alertsTo(h, phone)).toHaveLength(1);
    expect((await carsOf(h, id)).find((row) => row.vin === car.vin)?.status).toBe("shown");
  });

  it("asks no model for an event whose run decides once pacing holds the buyer, and leaves its cars", async () => {
    const { h, phone, scope } = await setup({}, "manual");
    const id = await runningSearch(h, scope, { id: NO_SPREAD });
    await checkFor(h, new FakePace()).run();
    advanceTo(h, ny("2026-11-14", "08:00"));
    newCar(h);
    advanceTo(h, ny("2026-11-14", "09:00"));
    expect(await checkFor(h, new FakePace()).run()).toMatchObject({ found: 1 });
    // The provider's word arrives while the event waits in the queue.
    await setHealth(h, scope, { status: "critical", pacedSince: h.clock.now() });
    const asked = h.model.requests.length;
    await h.ambaron.inlineQueue?.drain();
    expect(h.model.requests.length).toBe(asked);
    expect(alertsTo(h, phone)).toHaveLength(0);
    expect((await carsOf(h, id)).filter((row) => row.status === "considered")).toHaveLength(1);
  });

  it("tells the alert run in one fixed sentence while a stretch is in force, and not otherwise", async () => {
    const { h, scope } = await setup();
    await runningSearch(h, scope, { id: NO_SPREAD });
    await housekeep(h);
    const notes = () =>
      h.model.requests
        .filter(isAlertRun)
        .map((request) =>
          request.messages
            .flatMap((message) => (message.role === "user" ? [message.content] : []))
            .find((content) => content.startsWith(ALERT_NOTE_HEAD)),
        );
    advanceTo(h, ny("2026-11-14", "08:00"));
    newCar(h);
    advanceTo(h, ny("2026-11-14", "09:00"));
    await housekeep(h);
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).not.toContain(ALERT_NOTE_UNANSWERED);
    // At risk, a stretch begins; the next calendar day the ladder lets one alert through.
    await setHealth(h, scope, { status: "at_risk", pacedSince: h.clock.now() });
    advanceTo(h, ny("2026-11-15", "08:00"));
    newCar(h);
    advanceTo(h, ny("2026-11-15", "09:00"));
    await housekeep(h);
    expect(notes()).toHaveLength(2);
    expect(notes()[1]).toContain(`${ALERT_NOTE_HEAD}\n\n${ALERT_NOTE_UNANSWERED}\n\n`);
  });

  it("never holds the answer to the buyer's own text", async () => {
    const { h, phone, scope } = await setup();
    await unaskedText(h, scope, h.clock.now());
    await setHealth(h, scope, { status: "critical", pacedSince: h.clock.now() });
    const asked = h.model.requests.length;
    h.clock.advanceMinutes(5);
    // The reading the buyer's own text carries still says critical: a new stretch begins, and
    // the reply goes all the same.
    await h.text(phone, "hi", {
      chatId: randomUUID(),
      health: { status: "critical", updatedAt: h.clock.now() },
    });
    await h.ambaron.inlineQueue?.drain();
    expect(h.model.requests.length).toBeGreaterThan(asked);
    expect(h.messaging.bodies(phone).at(-1)).toBe("Hello.");
    expect((await pacing(h, scope)).state).toBe("silent");
  });
});

describe("the timers while pacing holds the buyer", () => {
  it("plan the one question when the ladder reaches it, send it once in its own words, and then nothing, with no pause", async () => {
    const { h, phone, scope } = await setup();
    await runningSearch(h, scope, { id: NO_SPREAD });
    await housekeep(h);
    advanceTo(h, ny("2026-11-16", "09:00"));
    await unaskedText(h, scope, ny("2026-11-14", "09:00"));
    await setHealth(h, scope, { status: "at_risk", pacedSince: ny("2026-11-14", "09:00") });
    await unaskedText(h, scope, ny("2026-11-15", "09:00"));
    await unaskedText(h, scope, ny("2026-11-16", "09:00"));
    // n = 2: the question is due at the start of Thursday, the first moment awake 9:00.
    h.clock.advanceMinutes(1);
    await housekeep(h);
    const planned = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(timers).where(eq(timers.customerId, scope.customerId)),
    );
    expect(planned).toHaveLength(1);
    expect(planned[0]).toMatchObject({
      dueAt: ny("2026-11-19", "09:00"),
      subjectAt: ny("2026-11-14", "09:00"),
      data: { step: "ask", paced: true },
    });
    advanceTo(h, ny("2026-11-19", "09:00"));
    await housekeep(h);
    expect(h.messaging.bodies(phone).filter((body) => body === STILL_LOOKING_PACED_TEXT)).toEqual([
      STILL_LOOKING_PACED_TEXT,
    ]);
    // Silent from here, through the 21 quiet days and the seven after them: no other text.
    const sent = h.messaging.bodies(phone).length;
    for (let day = 20; day <= 30; day += 1) {
      advanceTo(h, ny(`2026-11-${day}`, "10:00"));
      await housekeep(h);
    }
    for (let day = 1; day <= 15; day += 1) {
      advanceTo(h, ny(`2026-12-${String(day).padStart(2, "0")}`, "10:00"));
      await housekeep(h);
    }
    expect(h.messaging.bodies(phone).length).toBe(sent);
    expect(h.messaging.bodies(phone)).not.toContain(STILL_LOOKING_PAUSED_TEXT);
    expect(h.messaging.bodies(phone)).not.toContain(STILL_LOOKING_TEXT);
    // About thirty housekeeping passes; the limit is there to end a hang.
  }, 120_000);

  it("never pause a search in a stretch, even on an open rung, planned or already waiting (Sol's first sequence)", async () => {
    const { h, phone, scope } = await setup();
    const id = await runningSearch(h, scope, { id: NO_SPREAD });
    // The buyer was asked on Saturday morning, and that question started a stretch.
    const asked = ny("2026-11-14", "10:00");
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(searches).set({ idleAskedAt: asked }).where(eq(searches.id, id)),
    );
    await unaskedText(h, scope, asked);
    await setHealth(h, scope, { status: "at_risk", pacedSince: asked });
    // Nine days on, past the seven before a pause, the ladder's first rung is open.
    advanceTo(h, ny("2026-11-23", "10:00"));
    expect(await pacing(h, scope)).toEqual({ state: "open", inStretch: true });
    await housekeep(h);
    const planned = () =>
      systemRun(h.ambaron.db, (tx) =>
        tx.select().from(timers).where(eq(timers.customerId, scope.customerId)),
      );
    expect(await planned()).toEqual([]);
    // A pause planned before the stretch began, and due now, is held when it fires.
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(timers).values({
        customerId: scope.customerId,
        kind: "still_looking",
        dueAt: h.clock.now(),
        dedupeKey: `test-pause-${randomUUID()}`,
        subjectAt: asked,
        data: { step: "pause", searchIds: [id] },
      }),
    );
    await housekeep(h);
    expect((await planned()).map((timer) => timer.outcome)).toEqual(["skipped: paced"]);
    const [search] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(searches).where(eq(searches.id, id)),
    );
    expect(search?.status).toBe("active");
    expect(h.messaging.bodies(phone)).not.toContain(STILL_LOOKING_PAUSED_TEXT);
  });

  it("ask no ordinary question in a stretch, so its one question is the paced one (Sol's second sequence)", async () => {
    const { h, phone, scope } = await setup();
    const id = await runningSearch(h, scope, { id: NO_SPREAD });
    // A stretch began on 1 December; by 4 December, 21 days after the buyer's last text, the
    // ladder's second rung is open.
    await unaskedText(h, scope, ny("2026-12-01", "09:00"));
    await setHealth(h, scope, { status: "at_risk", pacedSince: ny("2026-12-01", "09:00") });
    await unaskedText(h, scope, ny("2026-12-01", "09:05"));
    advanceTo(h, ny("2026-12-04", "10:00"));
    expect(await pacing(h, scope)).toEqual({ state: "open", inStretch: true });
    await housekeep(h);
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(timers).where(eq(timers.customerId, scope.customerId)),
      ),
    ).toEqual([]);
    // An ordinary question planned before the stretch began, and due now, is held when it fires.
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(timers).values({
        customerId: scope.customerId,
        kind: "still_looking",
        dueAt: h.clock.now(),
        dedupeKey: `test-ask-${randomUUID()}`,
        subjectAt: ny("2026-11-13", "10:00"),
        data: { step: "ask", searchIds: [id] },
      }),
    );
    await housekeep(h);
    // The rung lets one more text through: an alert would take it, and with it the ladder comes
    // to its question, which is the only one asked.
    await unaskedText(h, scope, ny("2026-12-04", "10:05"));
    for (const day of ["05", "06", "07", "08", "09", "10"]) {
      advanceTo(h, ny(`2026-12-${day}`, "10:00"));
      await housekeep(h);
    }
    const questions = h.messaging
      .bodies(phone)
      .filter((body) => body === STILL_LOOKING_TEXT || body === STILL_LOOKING_PACED_TEXT);
    expect(questions).toEqual([STILL_LOOKING_PACED_TEXT]);
  }, 120_000);

  it("ask the ordinary question after 21 quiet days and pause after it, unchanged, for a healthy conversation", async () => {
    const { h, phone, scope } = await setup();
    await setHealth(h, scope, { status: "healthy" });
    await runningSearch(h, scope, { id: NO_SPREAD, createdAt: h.clock.now() });
    // The buyer's last text was "hi" at 10:00 on 13 November: 21 days on is 4 December.
    advanceTo(h, ny("2026-12-04", "10:00"));
    await housekeep(h);
    await housekeep(h);
    expect(h.messaging.bodies(phone)).toContain(STILL_LOOKING_TEXT);
    advanceTo(h, ny("2026-12-04", "10:01"));
    await housekeep(h);
    advanceTo(h, ny("2026-12-11", "10:05"));
    await housekeep(h);
    await housekeep(h);
    expect(h.messaging.bodies(phone)).toContain(STILL_LOOKING_PAUSED_TEXT);
    expect(h.messaging.bodies(phone)).not.toContain(STILL_LOOKING_PACED_TEXT);
  });
});

describe("the owner's count", () => {
  it("is one fixed line a day of conversations by stored status and in a stretch, with no id", async () => {
    const { h, phone, scope } = await setup();
    const second = await greetedBuyer(h);
    const lines: string[] = [];
    const sweep = new TimerSweep({
      db: h.ambaron.db,
      clock: h.clock,
      settings: { quietStartHour: 21, quietEndHour: 8, unaskedPerDay: 3 },
      ingest: (event) => h.ambaron.router.ingest(event),
      log: (line) => lines.push(line),
    });
    await setHealth(h, scope, { status: "at_risk", pacedSince: h.clock.now() });
    await setHealth(h, second.scope, { status: "healthy" });
    await sweep.run();
    await sweep.run();
    expect(lines).toEqual([
      healthCountLine({ healthy: 1, atRisk: 1, critical: 0, optedOut: 0, none: 0, paced: 1 }),
    ]);
    expect(lines[0]).toBe(
      "timers: conversations by the texting provider's status: healthy 1, at risk 1, critical 0, opted out 0, none yet 0; in a stretch of pacing 1",
    );
    expect(lines.join()).not.toContain(scope.customerId);
    expect(lines.join()).not.toContain(phone);
    // The next day, once; the buyer's text has ended their stretch.
    h.clock.advanceMinutes(5);
    await h.text(phone, "hi");
    await h.ambaron.inlineQueue?.drain();
    advanceTo(h, ny("2026-11-14", "10:00"));
    await sweep.run();
    await sweep.run();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/at risk 1, .*in a stretch of pacing 0$/);
  });
});

/**
 * The numbers the lead asked for: a buyer who reads every alert and never answers, with news at
 * every check, and the stand-in reporting at risk once three unasked texts have gone out in seven
 * days with no reply (Linq's commonest driver, by its documentation as read on 2026-11-30), and
 * healthy otherwise. Housekeeping runs every hour from 8:00 to 20:00 on the buyer's clock. Each
 * entry is the unasked text and when it went, with the day of silence counted in calendar days
 * from the buyer's last text (Friday 13 November).
 */
async function silentBuyer(plan: "free" | "owner_small"): Promise<string[]> {
  const { h, phone, scope } = await setup();
  if (plan === "owner_small") {
    await setPlan(h, scope, "owner_small");
  }
  const unaskedAt: Date[] = [];
  h.messaging.chatHealthFor = (to) => {
    if (to !== phone) {
      return undefined;
    }
    const last = h.messaging.sent.at(-1)?.message.body ?? "";
    if (last.endsWith(ALERT_WORDS) || last === STILL_LOOKING_PACED_TEXT) {
      unaskedAt.push(h.clock.now());
    }
    const week = unaskedAt.filter((at) => h.clock.now().getTime() - at.getTime() < 7 * 86_400_000);
    return { status: week.length >= 3 ? "at_risk" : "healthy", updatedAt: h.clock.now() };
  };
  await runningSearch(h, scope, { id: NO_SPREAD });
  await housekeep(h);
  const seen: string[] = [];
  const counted = () => h.messaging.bodies(phone).length;
  let before = counted();
  // Calendar days on the buyer's clock after Friday 13 November, the day of their last text.
  const silence = (at: Date) =>
    Math.round(
      (Date.parse(at.toLocaleDateString("en-CA", { timeZone: "America/New_York" })) -
        Date.parse("2026-11-13")) /
        86_400_000,
    );
  for (let day = 0; day < 16; day += 1) {
    for (let hour = 8; hour <= 20; hour += 1) {
      const at = new Date(
        ny("2026-11-13", "00:00").getTime() + day * 86_400_000 + hour * 3_600_000,
      );
      if (at.getTime() <= h.clock.now().getTime()) {
        continue;
      }
      advanceTo(h, at);
      // News at every check: a car listed a minute before each hour.
      newCar(h);
      await housekeep(h);
      for (const body of h.messaging.bodies(phone).slice(before)) {
        const day = at.toLocaleDateString("en-US", {
          timeZone: "America/New_York",
          weekday: "short",
          day: "numeric",
          month: "short",
        });
        const time = at.toLocaleTimeString("en-US", {
          timeZone: "America/New_York",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        });
        const what = body.endsWith(ALERT_WORDS)
          ? "alert"
          : body === STILL_LOOKING_PACED_TEXT
            ? "question"
            : body;
        seen.push(`day ${silence(at)} (${day}) ${time}: ${what}`);
      }
      before = counted();
    }
  }
  return seen;
}

describe("a buyer who reads every alert and never answers", () => {
  it("on Free hears on these days of silence, and is asked once, then nothing", async () => {
    const timeline = await silentBuyer("free");
    // Three alerts a day apart; the third puts the chat at risk and starts the stretch. Then one
    // a calendar day later, one three days after that, the question three days after that, and
    // nothing more through day 15.
    expect(timeline).toEqual([
      "day 1 (Sat, Nov 14) 09:00: alert",
      "day 2 (Sun, Nov 15) 09:00: alert",
      "day 3 (Mon, Nov 16) 09:00: alert",
      "day 4 (Tue, Nov 17) 09:00: alert",
      "day 7 (Fri, Nov 20) 09:00: alert",
      "day 10 (Mon, Nov 23) 09:00: question",
    ]);
    // About two hundred housekeeping passes: half a minute alone, more beside the rest of the
    // suite. The limit is there to end a hang, not to measure speed.
  }, 300_000);

  it("on a paid plan hears on these days of silence, and is asked once, then nothing", async () => {
    const timeline = await silentBuyer("owner_small");
    // Two checks a day reach three unasked texts within a day of silence, so the question comes
    // sooner than on Free.
    expect(timeline).toEqual([
      "day 0 (Fri, Nov 13) 18:00: alert",
      "day 1 (Sat, Nov 14) 09:00: alert",
      "day 1 (Sat, Nov 14) 18:00: alert",
      "day 2 (Sun, Nov 15) 09:00: alert",
      "day 5 (Wed, Nov 18) 09:00: alert",
      "day 8 (Sat, Nov 21) 09:00: question",
    ]);
  }, 300_000);
});
