// What happens to work that came due while the server was not running (docs/searches.md and
// docs/timers.md, "When the server was not running"). At launch housekeeping runs only on the
// server's own timer, once a minute while the process runs, and nothing outside the process
// wakes it. So each test lets time pass on the test clock with no housekeeping pass at all, and
// then runs passes as the server would once it is back, and reads what the stored rows, the
// stand-in listings provider and the stand-in texting show. The check and the timer pass look
// across customers, so each test has a database of its own.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UNASKED_HELD } from "../src/actions/outbox.js";
import type { ModelRequest, ModelResponse } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { ALERT_NOTE_HEAD } from "../src/alerts/runner.js";
import { loadConfig, SettingsError } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { actions, events, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { markListingsShown, storeListings } from "../src/listings/store.js";
import { CHECKS_PER_PASS, OVERLAP_MS, SAVE_LOOK_BACK_MS } from "../src/searches/check.js";
import { STILL_LOOKING_PAUSED_TEXT, STILL_LOOKING_TEXT } from "../src/timers/wording.js";
import { freshDatabase, type Harness, harness, type Turn, toolOutputs } from "./helpers.js";
import { listingQuery } from "./listing-fixtures.js";
import {
  alertsHandled,
  CRV,
  carsOf,
  checkFor,
  FakePace,
  fakeListings,
  greetedBuyer,
  once,
  onceWith,
  PAST_OVERLAP_MINUTES,
  reply,
  runningSearch,
  says,
  searchesOf,
  searchScript,
  setPlan,
} from "./search-helpers.js";
import { advanceTo, allTimers, DAY, HOUR, MINUTE } from "./timer-helpers.js";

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

/** Why an approved text that waited too long is not sent (src/actions/outbox.ts). */
const TOO_OLD = "it waited too long to be sent";

/**
 * An instant on a clock in New York, the buyer's clock in these tests. Every date used here
 * falls after daylight saving time ended on 1 November 2026, so New York is five hours behind.
 */
const ny = (day: string, time: string) => new Date(`${day}T${time}:00-05:00`);

const isAlertRun = (request: ModelRequest) =>
  request.tools.some((tool) => tool.name === "send_alert");

/** The ids of the cars in the note code wrote for an alert run, in the order it gave them. */
function noteIds(request: ModelRequest): string[] {
  const note = request.messages.find(
    (message) => message.role === "user" && message.content.startsWith(ALERT_NOTE_HEAD),
  );
  if (note?.role !== "user") {
    throw new Error("the alert run was given no note");
  }
  const marker = "within each kind of news:\n";
  const cars = JSON.parse(note.content.slice(note.content.indexOf(marker) + marker.length)) as {
    listing_id: string;
  }[];
  return cars.map((car) => car.listing_id);
}

/** What the alerts model does: send the first three cars it is given, or answer nothing. */
interface AlertMode {
  alerts: "send" | "none";
}

function alertTurn(request: ModelRequest, mode: AlertMode): ModelResponse {
  if (mode.alerts === "none" || toolOutputs(request).length > 0) {
    return { toolCalls: [] };
  }
  return {
    toolCalls: [
      call("send_alert", { listing_ids: noteIds(request).slice(0, 3), message: ALERT_WORDS }),
    ],
  };
}

async function setup(
  options: {
    settings?: Record<string, string>;
    queueMode?: "immediate" | "manual";
    turns?: Record<string, Turn>;
  } = {},
) {
  const mode: AlertMode = { alerts: "send" };
  const talk = searchScript(options.turns ?? {}) as (
    request: ModelRequest,
    turn: number,
  ) => ModelResponse;
  const h = harness(database, {
    ...(options.settings ? { settings: options.settings } : {}),
    ...(options.queueMode ? { queueMode: options.queueMode } : {}),
    script: (request, turn) =>
      isAlertRun(request) ? alertTurn(request, mode) : talk(request, turn),
  });
  const buyer = await greetedBuyer(h);
  // The stand-in lists its own made-up cars up to the moment it is made. An hour past the
  // check's overlap none of them is new to a search made now, so each test adds the cars it
  // means. The clock then reads 14:00 on Friday 13 November 2026 in New York.
  h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
  return { h, ...buyer, mode };
}

/** One pass of the check, as housekeeping runs it, with a pace that never really waits. */
async function checkPass(h: Harness, pace = new FakePace()) {
  const pass = await checkFor(h, pace).run();
  await h.ambaron.inlineQueue?.drain();
  return pass;
}

/** One whole housekeeping pass, as the server's timer runs it, and the queue after it. */
async function housekeep(h: Harness) {
  const done = await h.ambaron.housekeeping();
  await h.ambaron.inlineQueue?.drain();
  return done;
}

const searchRow = async (h: Harness, id: string) =>
  (await systemRun(h.ambaron.db, (tx) => tx.select().from(searches).where(eq(searches.id, id))))[0];

/** The newest-cars searches the checks made, as the stand-in received them. */
const newestAsked = (h: Harness) =>
  fakeListings(h).queries.filter(
    (entry) => entry.kind === "search" && entry.query.vins.length === 0,
  );

/** The rechecks by VIN the checks made. */
const rechecks = (h: Harness) =>
  fakeListings(h).queries.filter((entry) => entry.kind === "search" && entry.query.vins.length > 0);

/** The alerts that reached the buyer's phone. */
const alertsTo = (h: Harness, phone: string) =>
  h.messaging.bodies(phone).filter((body) => body.endsWith(ALERT_WORDS));

/** When each unasked text the buyer was sent went out, oldest first. */
async function unaskedSentAt(scope: Scope): Promise<Date[]> {
  const rows = await scope.run((tx) =>
    tx
      .select()
      .from(actions)
      .where(and(eq(actions.kind, "message.send"), eq(actions.status, "sent"))),
  );
  return rows
    .filter((row) => row.payload.unasked === true && row.sentAt !== null)
    .map((row) => row.sentAt as Date)
    .sort((a, b) => a.getTime() - b.getTime());
}

/** A new car the stand-in lists now, of the search's make and model. */
const newCar = (h: Harness, over: Record<string, unknown> = {}) =>
  fakeListings(h).add({ make: "Honda", model: "CR-V", ...over });

/** A car the stand-in lists now, stored for a search as shown at a price, as an earlier text left it. */
async function shownCar(h: Harness, scope: Scope, searchId: string, price: number) {
  const car = newCar(h, { year: 2023, inventory_type: "used", price, price_with_fees: price });
  const found = await h.ambaron.listings.search(listingQuery({ vins: [car.vin], limit: 1 }));
  const [row] = await scope.run((tx) =>
    storeListings(tx, scope.customerId, searchId, found.listings, h.clock.now()),
  );
  await scope.run((tx) =>
    markListingsShown(tx, [{ id: row?.id ?? "", price, seq: 1 }], h.clock.now()),
  );
  return { vin: car.vin, id: row?.id ?? "" };
}

/**
 * A buyer's search, given its first check time and checked on time up to 9:00 on Saturday 14
 * November in New York: the last check that ran before the server stopped. A paying buyer's
 * check at 18:00 on Friday runs on time first.
 */
async function checkedOnSaturday(
  h: Harness,
  scope: Scope,
  options: { plan?: "free" | "owner_small"; before?: (id: string) => Promise<void> } = {},
) {
  const plus = options.plan === "owner_small";
  if (plus) {
    await setPlan(h, scope, "owner_small");
  }
  const id = await runningSearch(h, scope, { id: NO_SPREAD });
  expect(await checkPass(h)).toMatchObject({ scheduled: 1, checked: 0 });
  if (plus) {
    expect((await searchRow(h, id))?.nextCheckAt).toEqual(ny("2026-11-13", "18:00"));
    await onTime(h, ny("2026-11-13", "18:00"), 0);
  }
  expect((await searchRow(h, id))?.nextCheckAt).toEqual(ny("2026-11-14", "09:00"));
  advanceTo(h, ny("2026-11-14", "09:00"));
  await options.before?.(id);
  expect(await checkPass(h)).toMatchObject({ checked: 1, found: 0 });
  expect(await searchRow(h, id)).toMatchObject({
    checkCount: plus ? 2 : 1,
    lastCheckedAt: ny("2026-11-14", "09:00"),
    nextCheckAt: plus ? ny("2026-11-14", "18:00") : ny("2026-11-15", "09:00"),
  });
  return id;
}

/** A check pass at a check's own time, which runs it: it finds `found` events' worth of news. */
async function onTime(h: Harness, at: Date, found: 0 | 1) {
  advanceTo(h, at);
  expect(await checkPass(h)).toMatchObject({ checked: 1, found, held: 0, failed: 0 });
}

/** Pauses or reactivates a search as the owner role, with no write of its check time. */
const setStatus = (h: Harness, id: string, status: "active" | "paused") =>
  systemRun(h.ambaron.db, (tx) => tx.update(searches).set({ status }).where(eq(searches.id, id)));

/** The stored cars of a search, in one order, to compare before and after a pass. */
const carsInOrder = async (h: Harness, id: string) =>
  (await carsOf(h, id)).sort((a, b) => (a.id < b.id ? -1 : 1));

/**
 * A pass that finds the search's check too late and drops it: claimed and held, no provider
 * call, no event, no stored car changed, last_checked_at where it was, and the next check at
 * the plan's next time after now.
 */
async function expectDropped(
  h: Harness,
  id: string,
  expected: { lastCheckedAt: Date | null; nextCheckAt: Date },
) {
  const asked = fakeListings(h).queries.length;
  const raised = (await alertsHandled(h)).length;
  const before = await searchRow(h, id);
  const cars = await carsInOrder(h, id);
  expect(await checkPass(h)).toMatchObject({ checked: 0, found: 0, failed: 0, held: 1 });
  expect(fakeListings(h).queries).toHaveLength(asked);
  expect(await alertsHandled(h)).toHaveLength(raised);
  expect(await carsInOrder(h, id)).toEqual(cars);
  expect(await searchRow(h, id)).toMatchObject({
    checkCount: (before?.checkCount ?? 0) + 1,
    failedChecks: before?.failedChecks,
    ...expected,
  });
}

describe("a scheduled check that came due while the server was not running", () => {
  it("is run at the first pass after a gap of ten minutes, once, from the last kept check, and is next due at its usual time", async () => {
    const { h, phone, scope } = await setup();
    const id = await runningSearch(h, scope, { id: NO_SPREAD });
    await housekeep(h);
    advanceTo(h, ny("2026-11-14", "09:00"));
    expect((await housekeep(h)).checks).toMatchObject({ checked: 1, found: 0 });

    // A car listed at 8:30 on Sunday. No pass runs from before 9:00 until 9:10.
    advanceTo(h, ny("2026-11-15", "08:30"));
    const car = newCar(h);
    advanceTo(h, ny("2026-11-15", "09:10"));
    expect((await housekeep(h)).checks).toMatchObject({
      checked: 1,
      found: 1,
      held: 0,
      failed: 0,
    });
    expect(newestAsked(h).at(-1)?.query.listedAfter).toEqual(
      new Date(ny("2026-11-14", "09:00").getTime() - OVERLAP_MS),
    );
    expect(await searchRow(h, id)).toMatchObject({
      checkCount: 2,
      lastCheckedAt: ny("2026-11-15", "09:10"),
      nextCheckAt: ny("2026-11-16", "09:00"),
    });
    expect((await carsOf(h, id)).find((row) => row.vin === car.vin)?.status).toBe("shown");
    expect(alertsTo(h, phone)).toHaveLength(1);
    expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-15", "09:10")]);

    // The next pass, a minute on, finds nothing due.
    h.clock.advanceMinutes(1);
    expect((await housekeep(h)).checks).toMatchObject({ checked: 0, held: 0 });
  });

  it("runs a check missed by six hours, the limit, when the server is back then", async () => {
    const { h, phone, scope } = await setup();
    const id = await checkedOnSaturday(h, scope);
    advanceTo(h, ny("2026-11-15", "08:00"));
    newCar(h);
    // Sunday's 9:00 check, at 15:00: six hours late, which is not more than the limit.
    await onTime(h, ny("2026-11-15", "15:00"), 1);
    expect(await searchRow(h, id)).toMatchObject({
      lastCheckedAt: ny("2026-11-15", "15:00"),
      nextCheckAt: ny("2026-11-16", "09:00"),
    });
    expect(alertsTo(h, phone)).toHaveLength(1);
    expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-15", "15:00")]);
  });

  it("drops a check missed by more than six hours, and the next check on time finds the car that appeared in the gap", async () => {
    const { h, phone, scope } = await setup();
    let shown = { vin: "", id: "" };
    const id = await checkedOnSaturday(h, scope, {
      before: async (search) => {
        shown = await shownCar(h, scope, search, 25_000);
      },
    });
    // In the gap a car is listed and the shown car's price falls.
    advanceTo(h, ny("2026-11-15", "08:00"));
    const car = newCar(h);
    fakeListings(h).setPrice(shown.vin, 24_000);

    // Back at 15:01, a minute past the limit for Sunday's 9:00 check. It is dropped: nothing
    // is asked, nothing stored changes (not the shown car's price, not a clock on a missing
    // car), and the next check is Monday's.
    advanceTo(h, ny("2026-11-15", "15:01"));
    await expectDropped(h, id, {
      lastCheckedAt: ny("2026-11-14", "09:00"),
      nextCheckAt: ny("2026-11-16", "09:00"),
    });
    expect(alertsTo(h, phone)).toEqual([]);
    const shownRow = (await carsOf(h, id)).find((row) => row.id === shown.id);
    expect(shownRow).toMatchObject({ price: 25_000, shownPrice: 25_000, missingSince: null });

    // Monday at 9:00 asks from Saturday's check, so the car listed in the gap is new to it,
    // and the price that fell is a drop from the shown price.
    await onTime(h, ny("2026-11-16", "09:00"), 1);
    expect(newestAsked(h).at(-1)?.query.listedAfter).toEqual(
      new Date(ny("2026-11-14", "09:00").getTime() - OVERLAP_MS),
    );
    const rowOf = async (vin: string) => (await carsOf(h, id)).find((row) => row.vin === vin);
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([
      { listingId: shown.id, kind: "price_drop" },
      { listingId: (await rowOf(car.vin))?.id, kind: "new" },
    ]);
    expect(await rowOf(car.vin)).toMatchObject({ status: "shown", origin: "check" });
    expect(alertsTo(h, phone)).toHaveLength(1);
    expect(alertsTo(h, phone)[0]).toContain("Down $1,000 from $25,000");
    expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-16", "09:00")]);
  });

  it.each([
    { plan: "free", count: 2, after: ny("2026-11-18", "09:00") },
    { plan: "owner_small", count: 3, after: ny("2026-11-17", "18:00") },
  ] as const)(
    "runs a $plan buyer's check once when the server is back at 10:30 after three days down, an hour and a half after the latest 9:00, and reports every car listed, repriced or sold in the gap, days late",
    async ({ plan, count, after }) => {
      const { h, phone, scope } = await setup();
      let cheaper = { vin: "", id: "" };
      let sold = { vin: "", id: "" };
      const id = await checkedOnSaturday(h, scope, {
        plan,
        before: async (search) => {
          cheaper = await shownCar(h, scope, search, 25_000);
          sold = await shownCar(h, scope, search, 27_000);
        },
      });

      // Nothing runs from Saturday after 9:00 until Tuesday at 10:30.
      advanceTo(h, ny("2026-11-14", "15:00"));
      const a = newCar(h);
      advanceTo(h, ny("2026-11-15", "10:00"));
      const b = newCar(h);
      fakeListings(h).setPrice(cheaper.vin, 24_000);
      advanceTo(h, ny("2026-11-16", "12:00"));
      const listedThenSold = newCar(h);
      fakeListings(h).sell(sold.vin);
      advanceTo(h, ny("2026-11-16", "13:00"));
      fakeListings(h).sell(listedThenSold.vin);
      advanceTo(h, ny("2026-11-17", "08:00"));
      const d = newCar(h);

      // Back at 10:30 on Tuesday. The search's own time was days ago, but the latest of its
      // plan's times that has passed is 9:00 today, an hour and a half ago, so the check runs
      // now: one page of the newest cars, one recheck, one event.
      const next = ny("2026-11-17", "10:30");
      advanceTo(h, next);
      const newestBefore = newestAsked(h).length;
      const rechecksBefore = rechecks(h).length;
      const eventsBefore = (await alertsHandled(h)).length;
      await onTime(h, next, 1);
      expect(newestAsked(h)).toHaveLength(newestBefore + 1);
      expect(rechecks(h)).toHaveLength(rechecksBefore + 1);
      expect(await alertsHandled(h)).toHaveLength(eventsBefore + 1);
      expect(newestAsked(h).at(-1)?.query.listedAfter).toEqual(
        new Date(ny("2026-11-14", "09:00").getTime() - OVERLAP_MS),
      );
      expect(await searchRow(h, id)).toMatchObject({
        checkCount: count,
        lastCheckedAt: next,
        nextCheckAt: after,
      });

      // The news is the cars' state now: the sold car gone, the drop at today's price, the three
      // cars still for sale new. The car listed and sold inside the gap is not stored at all.
      const cars = await carsOf(h, id);
      const rowOf = (vin: string) => cars.find((row) => row.vin === vin);
      const [event] = (await alertsHandled(h)).slice(-1);
      expect(event?.items.filter((item) => item.kind === "gone")).toEqual([
        { listingId: sold.id, kind: "gone" },
      ]);
      expect(event?.items.filter((item) => item.kind === "price_drop")).toEqual([
        { listingId: cheaper.id, kind: "price_drop" },
      ]);
      expect(
        event?.items
          .filter((item) => item.kind === "new")
          .map((item) => item.listingId)
          .sort(),
      ).toEqual([rowOf(a.vin)?.id, rowOf(b.vin)?.id, rowOf(d.vin)?.id].sort());
      expect(rowOf(listedThenSold.vin)).toBeUndefined();

      // One alert, at 10:30, which says nothing of when the price fell: it was days before.
      const [text] = alertsTo(h, phone);
      expect(alertsTo(h, phone)).toHaveLength(1);
      expect(text).toContain("no longer listed");
      expect(text).toContain("Down $1,000 from $25,000");
      expect(await unaskedSentAt(scope)).toEqual([next]);

      h.clock.advanceMinutes(1);
      expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
    },
  );

  it("gives a paying buyer who missed both of a day's checks the second of them: back at 18:30, the check runs then, half an hour after 18:00", async () => {
    const { h, phone, scope } = await setup();
    await setPlan(h, scope, "owner_small");
    const id = await runningSearch(h, scope, { id: NO_SPREAD });
    await checkPass(h);
    await onTime(h, ny("2026-11-13", "18:00"), 0);

    // Saturday's 9:00 and 18:00 pass with nothing running. The search's own time was 9:00,
    // nine and a half hours before 18:30, but lateness is measured from the latest time that
    // has passed, 18:00: one check runs, and the next is the plan's next time after it.
    advanceTo(h, ny("2026-11-14", "12:00"));
    const car = newCar(h);
    await onTime(h, ny("2026-11-14", "18:30"), 1);
    expect(await searchRow(h, id)).toMatchObject({
      checkCount: 2,
      lastCheckedAt: ny("2026-11-14", "18:30"),
      nextCheckAt: ny("2026-11-15", "09:00"),
    });
    expect((await carsOf(h, id)).find((row) => row.vin === car.vin)?.status).toBe("shown");
    expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-14", "18:30")]);
    expect(alertsTo(h, phone)).toHaveLength(1);
    h.clock.advanceMinutes(1);
    expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
  });

  it.each([
    {
      plan: "free",
      back: ny("2026-11-15", "15:10"),
      due: ny("2026-11-16", "09:00"),
      after: ny("2026-11-17", "09:00"),
    },
    {
      plan: "owner_small",
      back: ny("2026-11-15", "17:50"),
      due: ny("2026-11-15", "18:00"),
      after: ny("2026-11-16", "09:00"),
    },
  ] as const)(
    "drops the missed check of a $plan buyer whose server is back past the limit and outside quiet hours, and runs only the check on time, with one alert",
    async ({ plan, back, due, after }) => {
      const { h, phone, scope } = await setup();
      const id = await checkedOnSaturday(h, scope, { plan });
      advanceTo(h, new Date(back.getTime() - 3 * HOUR));
      const first = newCar(h);

      // The latest time that has passed at `back` is Sunday's 9:00 on both plans: six hours and
      // ten minutes earlier on Free, nearly nine hours on a paid plan, so the missed check is dropped for
      // lateness alone. Both moments are outside quiet hours (8 p.m. to 9 a.m.) and the ten
      // minutes before them, so nothing else holds it. On Free a check ten minutes before its
      // only time, 9:00, would fall inside quiet hours, which would hold it whatever its lateness,
      // so the Free row is back in the afternoon instead. The next check is the one on time.
      advanceTo(h, back);
      await expectDropped(h, id, { lastCheckedAt: ny("2026-11-14", "09:00"), nextCheckAt: due });
      advanceTo(h, new Date(back.getTime() + 5 * MINUTE));
      const second = newCar(h);
      await onTime(h, due, 1);
      expect(await searchRow(h, id)).toMatchObject({ lastCheckedAt: due, nextCheckAt: after });
      const cars = await carsOf(h, id);
      expect(cars.filter((row) => row.status === "shown").map((row) => row.vin)).toEqual(
        expect.arrayContaining([first.vin, second.vin]),
      );
      expect(alertsTo(h, phone)).toHaveLength(1);
      expect(await unaskedSentAt(scope)).toEqual([due]);
    },
  );

  it("in one fixture, sends a free buyer's two alerts of one search eighteen hours apart, the least two checks of their own allow: a 9:00 check run at the limit, 15:00, and the next morning's", async () => {
    // A check runs at most six hours after the latest of its times that has passed. On Free that
    // is one time a day, so the closest two checks come is a 9:00 check run at 15:00 and the
    // next day's at 9:00.
    const { h, scope } = await setup();
    await checkedOnSaturday(h, scope);
    advanceTo(h, ny("2026-11-15", "08:00"));
    newCar(h);
    await onTime(h, ny("2026-11-15", "15:00"), 1);
    advanceTo(h, ny("2026-11-15", "20:00"));
    newCar(h);
    await onTime(h, ny("2026-11-16", "09:00"), 1);
    const sent = await unaskedSentAt(scope);
    expect(sent).toEqual([ny("2026-11-15", "15:00"), ny("2026-11-16", "09:00")]);
    expect((sent[1]?.getTime() ?? 0) - (sent[0]?.getTime() ?? 0)).toBe(18 * HOUR);
  });

  it("in one fixture, sends a paying buyer's two alerts of one search three hours apart, the least two checks of their own allow: a 9:00 check run at the limit, 15:00, and the 18:00 one", async () => {
    // On a paid plan the closest is a 9:00 check run at 15:00 and the 18:00 one. An 18:00 check can run
    // late only until quiet hours hold it at 19:50, and the next is at 9:00.
    const { h, scope } = await setup();
    await checkedOnSaturday(h, scope, { plan: "owner_small" });
    await onTime(h, ny("2026-11-14", "18:00"), 0);
    advanceTo(h, ny("2026-11-15", "08:00"));
    newCar(h);
    await onTime(h, ny("2026-11-15", "15:00"), 1);
    advanceTo(h, ny("2026-11-15", "16:00"));
    newCar(h);
    await onTime(h, ny("2026-11-15", "18:00"), 1);
    const sent = await unaskedSentAt(scope);
    expect(sent).toEqual([ny("2026-11-15", "15:00"), ny("2026-11-15", "18:00")]);
    expect((sent[1]?.getTime() ?? 0) - (sent[0]?.getTime() ?? 0)).toBe(3 * HOUR);
  });

  it.each([
    { quiet: "on", settings: {} as Record<string, string> },
    { quiet: "off", settings: { QUIET_HOURS_START: "0", QUIET_HOURS_END: "0" } },
  ])(
    "with quiet hours $quiet, a paying buyer's 18:00 check found at 22:00, four hours late and inside the limit, is held by quiet hours alone and runs at the next check time, not when they end",
    async ({ quiet, settings }) => {
      const { h, phone, scope } = await setup({ settings });
      const id = await checkedOnSaturday(h, scope, { plan: "owner_small" });
      advanceTo(h, ny("2026-11-14", "12:00"));
      const car = newCar(h);

      // Saturday's 18:00 was missed. Back at 22:00.
      advanceTo(h, ny("2026-11-14", "22:00"));
      if (quiet === "off") {
        // The same check with no quiet hours runs: only they hold it.
        await onTime(h, ny("2026-11-14", "22:00"), 1);
        expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-14", "22:00")]);
        return;
      }
      const asked = fakeListings(h).queries.length;
      expect(await checkPass(h)).toMatchObject({ checked: 0, held: 1 });
      expect(fakeListings(h).queries).toHaveLength(asked);
      expect(await searchRow(h, id)).toMatchObject({
        checkCount: 3,
        lastCheckedAt: ny("2026-11-14", "09:00"),
        nextCheckAt: ny("2026-11-15", "09:00"),
      });
      for (const time of ["23:30", "08:00", "08:59"] as const) {
        advanceTo(h, ny(time === "23:30" ? "2026-11-14" : "2026-11-15", time));
        expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
      }
      expect(fakeListings(h).queries).toHaveLength(asked);
      expect(alertsTo(h, phone)).toEqual([]);

      // Sunday at 9:00: asked from Saturday's 9:00 check, so Saturday's car is found.
      await onTime(h, ny("2026-11-15", "09:00"), 1);
      expect(newestAsked(h).at(-1)?.query.listedAfter).toEqual(
        new Date(ny("2026-11-14", "09:00").getTime() - OVERLAP_MS),
      );
      expect((await carsOf(h, id)).find((row) => row.vin === car.vin)?.status).toBe("shown");
      expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-15", "09:00")]);
    },
  );

  it.each([
    { back: "19:49", runs: true },
    { back: "19:50", runs: false },
  ] as const)(
    "with the default quiet hours, 20:00 to 9:00, a paying buyer's missed 18:00 check found at $back is run: $runs, and a check due at 9:00 runs at 9:00",
    async ({ back, runs }) => {
      const { h, phone, scope } = await setup();
      const id = await checkedOnSaturday(h, scope, { plan: "owner_small" });
      advanceTo(h, ny("2026-11-14", "12:00"));
      newCar(h);
      // Quiet hours end "up to, and not including" 9:00, and nothing is raised in the ten
      // minutes before they start at 20:00 (mustWait).
      advanceTo(h, ny("2026-11-14", back));
      if (runs) {
        await onTime(h, ny("2026-11-14", back), 1);
        expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-14", back)]);
      } else {
        expect(await checkPass(h)).toMatchObject({ checked: 0, held: 1 });
        expect(alertsTo(h, phone)).toEqual([]);
      }
      expect(await searchRow(h, id)).toMatchObject({ nextCheckAt: ny("2026-11-15", "09:00") });
      advanceTo(h, ny("2026-11-15", "08:59"));
      expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
      // Sunday's 9:00 check runs on time, the first minute out of quiet hours.
      newCar(h);
      await onTime(h, ny("2026-11-15", "09:00"), 1);
      expect(await searchRow(h, id)).toMatchObject({ lastCheckedAt: ny("2026-11-15", "09:00") });
    },
  );

  it("drops a free buyer's morning check when the server is back in the evening, so the morning's alert does not arrive in the evening: the buyer hears at 9:00 the next day", async () => {
    const { h, phone, scope } = await setup();
    const id = await checkedOnSaturday(h, scope);
    advanceTo(h, ny("2026-11-15", "07:00"));
    const car = newCar(h);

    // Sunday's 9:00 check, at 19:30: ten and a half hours after the latest 9:00, and before
    // quiet hours, so lateness alone drops it.
    advanceTo(h, ny("2026-11-15", "19:30"));
    await expectDropped(h, id, {
      lastCheckedAt: ny("2026-11-14", "09:00"),
      nextCheckAt: ny("2026-11-16", "09:00"),
    });
    expect(alertsTo(h, phone)).toEqual([]);
    await onTime(h, ny("2026-11-16", "09:00"), 1);
    expect((await carsOf(h, id)).find((row) => row.vin === car.vin)?.status).toBe("shown");
    expect(alertsTo(h, phone)).toHaveLength(1);
    expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-16", "09:00")]);
  });

  it.each([
    { downSince: "the morning's check ran", morning: true },
    { downSince: "before the morning's check", morning: false },
  ])(
    "runs a paying buyer's 18:00 check at 19:30, an hour and a half late, when the server was down since $downSince, and its one alert carries every car listed since the last check that ran",
    async ({ morning }) => {
      const { h, phone, scope } = await setup();
      const id = await checkedOnSaturday(h, scope, { plan: "owner_small" });
      await onTime(h, ny("2026-11-14", "18:00"), 0);
      if (morning) {
        await onTime(h, ny("2026-11-15", "09:00"), 0);
      }
      // One car before 9:00 and one at noon: with the server down before the morning's check,
      // both are new to the check at 19:30.
      advanceTo(h, ny("2026-11-15", morning ? "09:30" : "07:00"));
      const early = newCar(h);
      advanceTo(h, ny("2026-11-15", "12:00"));
      const noon = newCar(h);
      await onTime(h, ny("2026-11-15", "19:30"), 1);
      expect(await searchRow(h, id)).toMatchObject({
        lastCheckedAt: ny("2026-11-15", "19:30"),
        nextCheckAt: ny("2026-11-16", "09:00"),
      });
      const shown = (await carsOf(h, id))
        .filter((row) => row.status === "shown")
        .map((row) => row.vin);
      expect(shown).toEqual(expect.arrayContaining([early.vin, noon.vin]));
      expect(alertsTo(h, phone)).toHaveLength(1);
      expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-15", "19:30")]);
    },
  );

  it("is held at the day's cap when the server is back after the buyer's unasked texts of the day, and asks from its last kept check the next morning", async () => {
    const { h, phone, scope } = await setup({ settings: { UNASKED_TEXTS_PER_DAY: "1" } });
    await setPlan(h, scope, "owner_small");
    const id = await runningSearch(h, scope, { id: NO_SPREAD });
    await checkPass(h);
    advanceTo(h, ny("2026-11-13", "18:00"));
    expect(await checkPass(h)).toMatchObject({ checked: 1, found: 0 });
    advanceTo(h, ny("2026-11-14", "08:00"));
    newCar(h);
    advanceTo(h, ny("2026-11-14", "09:00"));
    expect(await checkPass(h)).toMatchObject({ found: 1 });
    expect(alertsTo(h, phone)).toHaveLength(1);

    // Saturday's 18:00 check is missed. Back at 19:00, after the day's one unasked text.
    advanceTo(h, ny("2026-11-14", "15:00"));
    const later = newCar(h);
    advanceTo(h, ny("2026-11-14", "19:00"));
    const asked = fakeListings(h).queries.length;
    expect(await checkPass(h)).toMatchObject({ checked: 0, held: 1 });
    expect(fakeListings(h).queries).toHaveLength(asked);
    expect(await searchRow(h, id)).toMatchObject({
      lastCheckedAt: ny("2026-11-14", "09:00"),
      nextCheckAt: ny("2026-11-15", "09:00"),
    });

    advanceTo(h, ny("2026-11-15", "09:00"));
    expect(await checkPass(h)).toMatchObject({ checked: 1, found: 1 });
    expect(newestAsked(h).at(-1)?.query.listedAfter).toEqual(
      new Date(ny("2026-11-14", "09:00").getTime() - OVERLAP_MS),
    );
    expect((await carsOf(h, id)).find((row) => row.vin === later.vin)?.status).toBe("shown");
    expect(alertsTo(h, phone)).toHaveLength(2);
  });

  it(`takes ${CHECKS_PER_PASS} overdue searches a pass, the earliest due first, and the rest at the next pass, each checked once and none lost`, async () => {
    const { h, mode } = await setup();
    mode.alerts = "none";
    const ids: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      const buyer = await greetedBuyer(h);
      ids.push(await runningSearch(h, buyer.scope));
    }
    expect(await checkPass(h)).toMatchObject({ scheduled: 15 });
    // Every check came due on Saturday between 9:00 and 9:20, and nothing ran until 10:00.
    advanceTo(h, ny("2026-11-14", "09:30"));
    const car = newCar(h);
    advanceTo(h, ny("2026-11-14", "10:00"));

    const due = await Promise.all(ids.map((id) => searchRow(h, id)));
    const order = [...due]
      .sort(
        (x, y) =>
          (x?.nextCheckAt?.getTime() ?? 0) - (y?.nextCheckAt?.getTime() ?? 0) ||
          ((x?.id ?? "") < (y?.id ?? "") ? -1 : 1),
      )
      .map((row) => row?.id);
    const pace = new FakePace();
    expect(await checkPass(h, pace)).toMatchObject({ checked: 12, found: 12, held: 0 });
    const counted = async () =>
      (await Promise.all(ids.map((id) => searchRow(h, id))))
        .filter((row) => row?.checkCount === 1)
        .map((row) => row?.id);
    expect((await counted()).sort()).toEqual(order.slice(0, CHECKS_PER_PASS).sort());
    // Two requests a check (the newest cars and one statistics call), eight in any ten
    // seconds: the pass waited twenty seconds for the provider.
    expect(pace.waits.reduce((sum, wait) => sum + wait, 0)).toBe(20_000);

    h.clock.advanceMinutes(1);
    expect(await checkPass(h)).toMatchObject({ checked: 3, found: 3 });
    h.clock.advanceMinutes(1);
    expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
    for (const id of ids) {
      const row = await searchRow(h, id);
      expect(row?.checkCount).toBe(1);
      const next = row?.nextCheckAt?.getTime() ?? 0;
      expect(next).toBeGreaterThanOrEqual(ny("2026-11-15", "09:00").getTime());
      expect(next).toBeLessThanOrEqual(ny("2026-11-15", "09:20").getTime());
      expect((await carsOf(h, id)).map((stored) => stored.vin)).toEqual([car.vin]);
    }
  });

  it("holds the last of thirteen overdue searches to the same limit when the queue of checks makes it late: reached a minute past it, it asks nothing and finds the car at its next time", async () => {
    const { h, mode } = await setup();
    mode.alerts = "none";
    // Thirteen searches due at 9:00 on Saturday, none moved on by a spread, in the order of
    // their ids: the thirteenth is the last a pass reaches.
    const ids: string[] = [];
    for (let i = 0; i < CHECKS_PER_PASS + 1; i += 1) {
      const buyer = await greetedBuyer(h);
      const id = `00000000-0000-4000-8000-${(0x100 + i).toString(16).padStart(12, "0")}`;
      ids.push(await runningSearch(h, buyer.scope, { id }));
    }
    const last = ids.at(-1) ?? "";
    expect(await checkPass(h)).toMatchObject({ scheduled: CHECKS_PER_PASS + 1 });
    advanceTo(h, ny("2026-11-14", "08:00"));
    const car = newCar(h);

    // A pass at 14:59 takes twelve, five hours and fifty-nine minutes late. The next pass is
    // at 15:01, and the thirteenth is then a minute past the limit.
    advanceTo(h, ny("2026-11-14", "14:59"));
    expect(await checkPass(h)).toMatchObject({ checked: CHECKS_PER_PASS, held: 0 });
    expect((await searchRow(h, last))?.checkCount).toBe(0);
    advanceTo(h, ny("2026-11-14", "15:01"));
    await expectDropped(h, last, { lastCheckedAt: null, nextCheckAt: ny("2026-11-15", "09:00") });
    expect(await carsOf(h, last)).toEqual([]);

    // On Sunday every search is checked inside a minute of its time, the thirteenth from its
    // save at the second pass, so the car listed on Saturday morning is found for it too.
    advanceTo(h, ny("2026-11-15", "09:00"));
    expect(await checkPass(h)).toMatchObject({ checked: CHECKS_PER_PASS, held: 0 });
    h.clock.advanceMinutes(1);
    expect(await checkPass(h)).toMatchObject({ checked: 1, found: 1, held: 0 });
    expect((await carsOf(h, last)).map((row) => row.vin)).toEqual([car.vin]);
  });

  it("stops at the day's listings budget: a check past it fails, keeps its last check, and finds the gap's cars at its next time", async () => {
    // One cent: five listing searches of the stand-in's, or two checks that find a car.
    const { h, mode } = await setup({ settings: { LISTINGS_DAILY_BUDGET_CENTS: "1" } });
    mode.alerts = "none";
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const buyer = await greetedBuyer(h);
      ids.push(await runningSearch(h, buyer.scope));
    }
    await checkPass(h);
    advanceTo(h, ny("2026-11-14", "09:30"));
    const car = newCar(h);
    advanceTo(h, ny("2026-11-14", "10:00"));
    const due = await Promise.all(ids.map((id) => searchRow(h, id)));
    const last = [...due].sort(
      (x, y) =>
        (y?.nextCheckAt?.getTime() ?? 0) - (x?.nextCheckAt?.getTime() ?? 0) ||
        ((y?.id ?? "") < (x?.id ?? "") ? -1 : 1),
    )[0];
    expect(await checkPass(h)).toMatchObject({ checked: 2, found: 2, failed: 1 });
    expect(await searchRow(h, last?.id ?? "")).toMatchObject({
      checkCount: 1,
      failedChecks: 1,
      lastCheckedAt: null,
    });
    expect(await carsOf(h, last?.id ?? "")).toEqual([]);
    const next = (await searchRow(h, last?.id ?? ""))?.nextCheckAt?.getTime() ?? 0;
    expect(next).toBeGreaterThanOrEqual(ny("2026-11-15", "09:00").getTime());

    // Sunday is a new day for the budget: the check that failed asks from the save again.
    advanceTo(h, ny("2026-11-15", "09:30"));
    expect(await checkPass(h)).toMatchObject({ checked: 3, failed: 0 });
    expect(await searchRow(h, last?.id ?? "")).toMatchObject({
      checkCount: 2,
      failedChecks: 0,
      lastCheckedAt: ny("2026-11-15", "09:30"),
    });
    expect((await carsOf(h, last?.id ?? "")).map((row) => row.vin)).toEqual([car.vin]);
    const made = last?.createdAt.getTime() ?? 0;
    expect(
      newestAsked(h).some(
        (entry) => entry.query.listedAfter?.getTime() === made - SAVE_LOOK_BACK_MS,
      ),
    ).toBe(true);
  });

  it.each([
    { setting: "1", label: "runs it at 10:00", back: ny("2026-11-15", "10:00"), runs: true },
    { setting: "1", label: "drops it at 10:01", back: ny("2026-11-15", "10:01"), runs: false },
    // The latest 9:00 is never more than a day back, so at 24 or more a free buyer's check is
    // never dropped for lateness.
    { setting: "48", label: "runs it at 19:30", back: ny("2026-11-15", "19:30"), runs: true },
  ])(
    "with CHECK_LATE_HOURS=$setting, for Sunday's 9:00 check $label",
    async ({ setting, back, runs }) => {
      const { h, scope } = await setup({ settings: { CHECK_LATE_HOURS: setting } });
      const id = await checkedOnSaturday(h, scope);
      advanceTo(h, ny("2026-11-15", "08:00"));
      newCar(h);
      advanceTo(h, back);
      const next = ny("2026-11-16", "09:00");
      if (runs) {
        expect(await checkPass(h)).toMatchObject({ checked: 1, found: 1, held: 0 });
        expect(await searchRow(h, id)).toMatchObject({ lastCheckedAt: back, nextCheckAt: next });
      } else {
        await expectDropped(h, id, { lastCheckedAt: ny("2026-11-14", "09:00"), nextCheckAt: next });
      }
    },
  );

  it("checks a search resumed by resume_search two days later, at 16:00, at the next pass: seven hours after the latest 9:00, its lateness counts from the resume", async () => {
    const resumeArgs = { search_id: "" };
    const { h, phone, scope } = await setup({
      turns: { "resume it": onceWith("resume_search", () => resumeArgs) },
    });
    const id = await checkedOnSaturday(h, scope);
    resumeArgs.search_id = id;
    advanceTo(h, ny("2026-11-14", "10:00"));
    await setStatus(h, id, "paused");
    advanceTo(h, ny("2026-11-15", "12:00"));
    const car = newCar(h);

    // Monday at 16:00: seven hours after the latest 9:00, and two days after the time the
    // search kept while it was paused. The resume is recorded with the search in its own
    // transaction, and the check time is left as it was.
    advanceTo(h, ny("2026-11-16", "16:00"));
    await says(h, phone, "resume it");
    expect(await searchRow(h, id)).toMatchObject({
      status: "active",
      resumedAt: ny("2026-11-16", "16:00"),
      nextCheckAt: ny("2026-11-15", "09:00"),
    });
    await onTime(h, ny("2026-11-16", "16:00"), 1);
    expect(newestAsked(h).at(-1)?.query.listedAfter).toEqual(
      new Date(ny("2026-11-14", "09:00").getTime() - OVERLAP_MS),
    );
    expect((await carsOf(h, id)).find((row) => row.vin === car.vin)?.status).toBe("shown");
    expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-16", "16:00")]);
    expect(await searchRow(h, id)).toMatchObject({ nextCheckAt: ny("2026-11-17", "09:00") });
  });

  it("checks a search resumed by the whole-message resume past the allowance at the next pass, the same way", async () => {
    const { h, phone, scope } = await setup({
      settings: { TEXTS_PER_MONTH_PAID: "1", TEXTS_GRACE_PAID: "0" },
    });
    const id = await checkedOnSaturday(h, scope);
    advanceTo(h, ny("2026-11-14", "10:00"));
    const asked = h.model.requests.length;
    await says(h, phone, "pause");
    expect((await searchRow(h, id))?.status).toBe("paused");
    advanceTo(h, ny("2026-11-15", "12:00"));
    const car = newCar(h);
    advanceTo(h, ny("2026-11-16", "16:00"));
    await says(h, phone, "resume");
    // Code alone answered both: no model was asked.
    expect(h.model.requests).toHaveLength(asked);
    expect(await searchRow(h, id)).toMatchObject({
      status: "active",
      resumedAt: ny("2026-11-16", "16:00"),
      nextCheckAt: ny("2026-11-15", "09:00"),
    });
    await onTime(h, ny("2026-11-16", "16:00"), 1);
    expect((await carsOf(h, id)).find((row) => row.vin === car.vin)?.status).toBe("shown");
    expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-16", "16:00")]);
  });

  it("leaves a search resumed by resume_search before its check time with that time: no check at the resume, as before the rule", async () => {
    const resumeArgs = { search_id: "" };
    const byTool = await setup({
      turns: { "resume it": onceWith("resume_search", () => resumeArgs) },
    });
    const first = await checkedOnSaturday(byTool.h, byTool.scope);
    resumeArgs.search_id = first;
    advanceTo(byTool.h, ny("2026-11-14", "10:00"));
    await setStatus(byTool.h, first, "paused");
    // Resumed an hour later: Sunday's 9:00 check is still ahead.
    advanceTo(byTool.h, ny("2026-11-14", "11:00"));
    await says(byTool.h, byTool.phone, "resume it");
    expect(await searchRow(byTool.h, first)).toMatchObject({
      status: "active",
      resumedAt: ny("2026-11-14", "11:00"),
      nextCheckAt: ny("2026-11-15", "09:00"),
    });
    expect(await checkPass(byTool.h)).toMatchObject({ checked: 0, held: 0 });
  });

  it("leaves a search resumed by the whole-message resume before its check time with that time, the same way", async () => {
    const byWords = await setup({
      settings: { TEXTS_PER_MONTH_PAID: "1", TEXTS_GRACE_PAID: "0" },
    });
    const second = await checkedOnSaturday(byWords.h, byWords.scope);
    advanceTo(byWords.h, ny("2026-11-14", "10:00"));
    await says(byWords.h, byWords.phone, "pause");
    advanceTo(byWords.h, ny("2026-11-14", "11:00"));
    await says(byWords.h, byWords.phone, "resume");
    expect(await searchRow(byWords.h, second)).toMatchObject({
      status: "active",
      nextCheckAt: ny("2026-11-15", "09:00"),
    });
    expect(await checkPass(byWords.h)).toMatchObject({ checked: 0, held: 0 });
  });

  it("checks once a search a pass read before the buyer paused and resumed it and claimed after: the claim reads the resume from the row it has just claimed", async () => {
    const A = "00000000-0000-4000-8000-00000000000a";
    const B = "00000000-0000-4000-8000-00000000000b";
    const { h, scope } = await setup({
      turns: {
        "pause it": onceWith("pause_search", () => ({ search_id: B })),
        "resume it": onceWith("resume_search", () => ({ search_id: B })),
      },
    });
    const other = await greetedBuyer(h);
    await runningSearch(h, scope, { id: A });
    await runningSearch(h, other.scope, { id: B });
    expect(await checkPass(h)).toMatchObject({ scheduled: 2 });
    advanceTo(h, ny("2026-11-14", "09:00"));
    expect(await checkPass(h)).toMatchObject({ checked: 2, found: 0 });
    advanceTo(h, ny("2026-11-15", "08:00"));
    const car = newCar(h);

    // Back at 16:00 on Monday, both searches are due from Sunday's 9:00, a day and a half late.
    // A was resumed at 16:00 (written here as the owner), so it runs, first, by its id. While
    // the provider is asked for A, the second buyer pauses and resumes B: the pass read B
    // before that, and claims it after.
    advanceTo(h, ny("2026-11-16", "16:00"));
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(searches).set({ resumedAt: h.clock.now() }).where(eq(searches.id, A)),
    );
    const fake = fakeListings(h);
    const search = fake.search.bind(fake);
    let once = false;
    fake.search = async (query) => {
      if (!once) {
        once = true;
        await says(h, other.phone, "pause it");
        await says(h, other.phone, "resume it");
      }
      return search(query);
    };
    const asked = newestAsked(h).length;
    expect(await checkPass(h)).toMatchObject({ checked: 2, found: 2, held: 0 });
    // One newest-cars search for each of the two checks.
    expect(newestAsked(h)).toHaveLength(asked + 2);
    expect(await searchRow(h, B)).toMatchObject({
      status: "active",
      checkCount: 2,
      resumedAt: ny("2026-11-16", "16:00"),
      lastCheckedAt: ny("2026-11-16", "16:00"),
      nextCheckAt: ny("2026-11-17", "09:00"),
    });
    expect((await carsOf(h, B)).find((row) => row.vin === car.vin)?.status).toBe("shown");
    expect(alertsTo(h, other.phone)).toHaveLength(1);
    h.clock.advanceMinutes(1);
    expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
  });

  it("checks once a search the buyer paused and resumed while its own check was with the provider", async () => {
    const resumeArgs = { search_id: "" };
    const { h, phone, scope } = await setup({
      turns: {
        "pause it": onceWith("pause_search", () => resumeArgs),
        "resume it": onceWith("resume_search", () => resumeArgs),
      },
    });
    const id = await checkedOnSaturday(h, scope);
    resumeArgs.search_id = id;
    advanceTo(h, ny("2026-11-15", "08:00"));
    newCar(h);
    // Sunday's 9:00 check, on time. The claim has moved it on; then, while the provider is
    // asked, the resume commits.
    const fake = fakeListings(h);
    const search = fake.search.bind(fake);
    let once = false;
    fake.search = async (query) => {
      if (!once) {
        once = true;
        await says(h, phone, "pause it");
        await says(h, phone, "resume it");
      }
      return search(query);
    };
    advanceTo(h, ny("2026-11-15", "09:00"));
    const asked = newestAsked(h).length;
    expect(await checkPass(h)).toMatchObject({ checked: 1, found: 1 });
    expect(newestAsked(h)).toHaveLength(asked + 1);
    expect(await searchRow(h, id)).toMatchObject({
      status: "active",
      checkCount: 2,
      resumedAt: ny("2026-11-15", "09:00"),
      nextCheckAt: ny("2026-11-16", "09:00"),
    });
    expect(alertsTo(h, phone)).toHaveLength(1);
    // The resume made the search due no sooner: its time is the one the claim set.
    h.clock.advanceMinutes(1);
    expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
  });

  it("checks once when the resume event is run again, before the check and after it", async () => {
    const resumeArgs = { search_id: "" };
    const { h, phone, scope } = await setup({
      turns: { "resume it": onceWith("resume_search", () => resumeArgs) },
    });
    const id = await checkedOnSaturday(h, scope);
    resumeArgs.search_id = id;
    advanceTo(h, ny("2026-11-14", "10:00"));
    await setStatus(h, id, "paused");
    advanceTo(h, ny("2026-11-15", "12:00"));
    newCar(h);
    advanceTo(h, ny("2026-11-16", "16:00"));
    const resumed = await h.text(phone, "resume it");
    await h.ambaron.inlineQueue?.drain();
    if (resumed.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    const runAgain = async () => {
      await systemRun(h.ambaron.db, (tx) =>
        tx.update(events).set({ status: "received" }).where(eq(events.id, resumed.eventId)),
      );
      await h.ambaron.runner.processEvent(resumed.eventId);
    };

    // Run again before the check: the resume's text is found by its key, and nothing is
    // written again.
    h.clock.advanceMinutes(1);
    await runAgain();
    expect((await searchRow(h, id))?.resumedAt).toEqual(ny("2026-11-16", "16:00"));
    const asked = newestAsked(h).length;
    await onTime(h, ny("2026-11-16", "16:01"), 1);
    // And after it: no second check.
    h.clock.advanceMinutes(5);
    await runAgain();
    expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
    expect(newestAsked(h)).toHaveLength(asked + 1);
    expect(alertsTo(h, phone)).toHaveLength(1);
    expect(await searchRow(h, id)).toMatchObject({
      checkCount: 2,
      resumedAt: ny("2026-11-16", "16:00"),
      nextCheckAt: ny("2026-11-17", "09:00"),
    });
  });

  it("reads a resume in the future as now: it lets that check run, and the next time is the plan's", async () => {
    const { h, phone, scope } = await setup();
    const id = await checkedOnSaturday(h, scope);
    advanceTo(h, ny("2026-11-15", "08:00"));
    newCar(h);
    // Sunday at 19:30, ten and a half hours after the latest 9:00 and before quiet hours, with
    // a resume two days ahead on the row.
    advanceTo(h, ny("2026-11-15", "19:30"));
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(searches)
        .set({ resumedAt: ny("2026-11-17", "19:30") })
        .where(eq(searches.id, id)),
    );
    await onTime(h, ny("2026-11-15", "19:30"), 1);
    expect(await searchRow(h, id)).toMatchObject({ nextCheckAt: ny("2026-11-16", "09:00") });
    h.clock.advanceMinutes(1);
    expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
    expect(alertsTo(h, phone)).toHaveLength(1);
  });

  it("does not let an old resume keep a later, truly late check from being dropped", async () => {
    const resumeArgs = { search_id: "" };
    const { h, phone, scope } = await setup({
      turns: { "resume it": onceWith("resume_search", () => resumeArgs) },
    });
    const id = await checkedOnSaturday(h, scope);
    resumeArgs.search_id = id;
    advanceTo(h, ny("2026-11-14", "10:00"));
    await setStatus(h, id, "paused");
    advanceTo(h, ny("2026-11-16", "16:00"));
    await says(h, phone, "resume it");
    await onTime(h, ny("2026-11-16", "16:00"), 0);
    // Tuesday's 9:00 is missed; back at 19:30, before quiet hours, the resume of Monday is older
    // than the check's own time, so the check is ten and a half hours late and is dropped.
    advanceTo(h, ny("2026-11-17", "08:00"));
    newCar(h);
    advanceTo(h, ny("2026-11-17", "19:30"));
    await expectDropped(h, id, {
      lastCheckedAt: ny("2026-11-16", "16:00"),
      nextCheckAt: ny("2026-11-18", "09:00"),
    });
    expect(alertsTo(h, phone)).toEqual([]);
  });

  it("checks a buyer's search at the next pass after START, days after STOP, and leaves a time still ahead as it is", async () => {
    const { h, phone, scope } = await setup();
    const id = await checkedOnSaturday(h, scope);
    advanceTo(h, ny("2026-11-14", "10:00"));
    await says(h, phone, "stop");
    advanceTo(h, ny("2026-11-15", "12:00"));
    const car = newCar(h);
    // While alerts are off no pass looks at the search.
    advanceTo(h, ny("2026-11-16", "09:00"));
    expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });

    advanceTo(h, ny("2026-11-16", "16:00"));
    await says(h, phone, "start");
    expect(await searchRow(h, id)).toMatchObject({
      resumedAt: ny("2026-11-16", "16:00"),
      nextCheckAt: ny("2026-11-15", "09:00"),
    });
    await onTime(h, ny("2026-11-16", "16:00"), 1);
    expect((await carsOf(h, id)).find((row) => row.vin === car.vin)?.status).toBe("shown");
    expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-16", "16:00")]);

    // STOP and START again an hour later: the next time, tomorrow at 9:00, is still ahead and
    // stays, and no check runs now.
    advanceTo(h, ny("2026-11-16", "17:00"));
    await says(h, phone, "stop");
    await says(h, phone, "start");
    expect(await searchRow(h, id)).toMatchObject({
      resumedAt: ny("2026-11-16", "17:00"),
      nextCheckAt: ny("2026-11-17", "09:00"),
    });
    expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
  });

  it("refuses CHECK_LATE_HOURS outside 1 to 48, or not a whole number, in the loader's usual words, and is 6 unless set", () => {
    expect(loadConfig({}).CHECK_LATE_HOURS).toBe(6);
    expect(loadConfig({ CHECK_LATE_HOURS: "1" }).CHECK_LATE_HOURS).toBe(1);
    expect(loadConfig({ CHECK_LATE_HOURS: "48" }).CHECK_LATE_HOURS).toBe(48);
    for (const value of ["0", "49", "-1", "6.5", "six", ""]) {
      expect(() => loadConfig({ CHECK_LATE_HOURS: value }), value).toThrow(SettingsError);
      expect(() => loadConfig({ CHECK_LATE_HOURS: value }), value).toThrow(
        "these settings are not valid: CHECK_LATE_HOURS",
      );
    }
  });

  it("never holds back a buyer's own search: after the missed check is dropped, a search the buyer texts for is read back with the car listed in the gap", async () => {
    const { h, phone, scope } = await setup({
      turns: { "find me a cr-v": once("save_search", CRV) },
    });
    const old = await checkedOnSaturday(h, scope, { plan: "owner_small" });
    advanceTo(h, ny("2026-11-15", "10:00"));
    const car = newCar(h);
    // Back at 16:00 on Tuesday, seven hours after the latest 9:00: the check is dropped.
    advanceTo(h, ny("2026-11-17", "16:00"));
    await expectDropped(h, old, {
      lastCheckedAt: ny("2026-11-14", "09:00"),
      nextCheckAt: ny("2026-11-17", "18:00"),
    });

    // The buyer texts at once: save_search asks the provider itself and passes through
    // neither the check's claim nor the alert runner.
    await says(h, phone, "find me a cr-v");
    const made = (await searchesOf(h, scope)).find((row) => row.id !== old);
    expect(made?.status).toBe("active");
    expect((await carsOf(h, made?.id ?? "")).find((row) => row.vin === car.vin)).toMatchObject({
      status: "shown",
      origin: "saved",
    });
    expect(h.messaging.bodies(phone).some((body) => body.startsWith("Watching for:"))).toBe(true);
  });
});

describe("a check's event that waited through a gap before its alert ran", () => {
  it("runs at the limit, six hours after the event was stored, and its alert can then name a car sold in between", async () => {
    const { h, phone, scope } = await setup({ queueMode: "manual" });
    const id = await runningSearch(h, scope, { id: NO_SPREAD });
    await checkPass(h);
    advanceTo(h, ny("2026-11-14", "08:00"));
    const car = newCar(h);
    advanceTo(h, ny("2026-11-14", "09:00"));
    expect(await checkFor(h).run()).toMatchObject({ found: 1 });
    // The process stops before the queue runs the event: what the queue held in memory is
    // gone, and the event is stored and not yet run.
    h.ambaron.inlineQueue?.pending.splice(0);
    advanceTo(h, ny("2026-11-14", "12:00"));
    fakeListings(h).sell(car.vin);

    // Back at 15:00. No check is due, and housekeeping queues the stored event again.
    advanceTo(h, ny("2026-11-14", "15:00"));
    const done = await housekeep(h);
    expect(done.checks).toMatchObject({ checked: 0 });
    expect(done.requeued).toBe(1);
    // The alert run reads only the stored rows, so the car sold three hours ago is sent.
    expect(alertsTo(h, phone)).toHaveLength(1);
    expect((await carsOf(h, id))[0]).toMatchObject({ vin: car.vin, status: "shown" });

    // The next morning's check finds it sold and tells the buyer it is gone.
    advanceTo(h, ny("2026-11-15", "09:00"));
    expect((await housekeep(h)).checks).toMatchObject({ checked: 1, found: 1 });
    expect(alertsTo(h, phone)).toHaveLength(2);
    expect(alertsTo(h, phone).at(-1)).toContain("no longer listed");
  });

  it.each([
    { plan: "free", next: ny("2026-11-15", "09:00") },
    { plan: "owner_small", next: ny("2026-11-14", "18:00") },
  ] as const)(
    "sends nothing for a $plan buyer's event run a minute past the limit, and the next check offers the car still for sale and says nothing of the one sold",
    async ({ plan, next }) => {
      const { h, phone, scope, mode } = await setup({ queueMode: "manual" });
      if (plan === "owner_small") {
        await setPlan(h, scope, "owner_small");
      }
      const id = await runningSearch(h, scope, { id: NO_SPREAD });
      await checkPass(h);
      if (plan === "owner_small") {
        await onTime(h, ny("2026-11-13", "18:00"), 0);
      }
      advanceTo(h, ny("2026-11-14", "08:00"));
      const soldCar = newCar(h);
      const keptCar = newCar(h);
      advanceTo(h, ny("2026-11-14", "09:00"));
      expect(await checkFor(h).run()).toMatchObject({ found: 1 });
      h.ambaron.inlineQueue?.pending.splice(0);
      advanceTo(h, ny("2026-11-14", "12:00"));
      fakeListings(h).sell(soldCar.vin);

      // Back at 15:01: the stored event is queued again and run, and sends nothing. No model is
      // asked and no car is settled.
      advanceTo(h, ny("2026-11-14", "15:01"));
      const asked = h.model.requests.length;
      const done = await housekeep(h);
      expect(done.checks).toMatchObject({ checked: 0 });
      expect(done.requeued).toBe(1);
      expect(h.model.requests).toHaveLength(asked);
      expect(alertsTo(h, phone)).toEqual([]);
      expect((await carsOf(h, id)).map((row) => row.status)).toEqual(["considered", "considered"]);

      // The next check on schedule asks the provider again: the sold car is passed without a
      // word, and the car still for sale is offered as new.
      mode.alerts = "send";
      advanceTo(h, next);
      expect((await housekeep(h)).checks).toMatchObject({ checked: 1, found: 1 });
      const rowOf = async (vin: string) => (await carsOf(h, id)).find((row) => row.vin === vin);
      expect((await alertsHandled(h)).at(-1)?.items).toEqual([
        { listingId: (await rowOf(keptCar.vin))?.id, kind: "new" },
      ]);
      expect(await rowOf(soldCar.vin)).toMatchObject({ status: "passed" });
      expect(await rowOf(keptCar.vin)).toMatchObject({ status: "shown" });
      expect(alertsTo(h, phone)).toHaveLength(1);
      expect(alertsTo(h, phone)[0]).not.toContain("no longer listed");
      expect(await unaskedSentAt(scope)).toEqual([next]);
    },
  );

  it("follows CHECK_LATE_HOURS: at 1, an event run an hour and a minute after it was stored sends nothing", async () => {
    const { h, phone, scope } = await setup({
      queueMode: "manual",
      settings: { CHECK_LATE_HOURS: "1" },
    });
    const id = await runningSearch(h, scope, { id: NO_SPREAD });
    await checkPass(h);
    advanceTo(h, ny("2026-11-14", "08:00"));
    newCar(h);
    advanceTo(h, ny("2026-11-14", "09:00"));
    expect(await checkFor(h).run()).toMatchObject({ found: 1 });
    h.ambaron.inlineQueue?.pending.splice(0);
    advanceTo(h, ny("2026-11-14", "10:01"));
    expect((await housekeep(h)).requeued).toBe(1);
    expect(alertsTo(h, phone)).toEqual([]);
    expect((await carsOf(h, id)).map((row) => row.status)).toEqual(["considered"]);
  });
});

describe("a still_looking timer that came due while the server was not running", () => {
  // The harness's clock starts on Friday 13 November 2026 at 15:00 UTC, 10:00 in New York.
  const START = new Date("2026-11-13T15:00:00.000Z");
  const at = (days: number, hours = 0) => new Date(START.getTime() + days * DAY + hours * HOUR);

  async function idleSetup() {
    const h = harness(database, {
      script: searchScript({
        "yes, still looking": (_r, outputs) => (outputs.length ? undefined : [reply("Great.")]),
      }),
    });
    const buyer = await greetedBuyer(h);
    const searchId = await runningSearch(h, buyer.scope);
    return { h, ...buyer, searchId };
  }

  async function passAt(h: Harness, when: Date) {
    advanceTo(h, when);
    return housekeep(h);
  }

  const said = (h: Harness, phone: string, words: string) =>
    h.messaging.bodies(phone).filter((body) => body === words);

  it("asks once at the first pass after the gap, and counts the pause's seven days from when the question was sent", async () => {
    const { h, phone, searchId } = await idleSetup();
    await passAt(h, at(20));
    // The question was owed on day 21. Nothing runs from day 20 until day 25.
    await passAt(h, at(25));
    expect(said(h, phone, STILL_LOOKING_TEXT)).toHaveLength(1);
    expect(await allTimers(h)).toHaveLength(1);
    expect((await allTimers(h))[0]?.dueAt).toEqual(at(25));
    await passAt(h, at(25, 1));
    expect((await searchRow(h, searchId))?.idleAskedAt).toEqual(at(25));

    await passAt(h, new Date(at(32).getTime() - MINUTE));
    expect((await searchRow(h, searchId))?.status).toBe("active");
    expect(said(h, phone, STILL_LOOKING_PAUSED_TEXT)).toEqual([]);
    await passAt(h, at(32));
    expect((await searchRow(h, searchId))?.status).toBe("paused");
    expect(said(h, phone, STILL_LOOKING_PAUSED_TEXT)).toHaveLength(1);
    expect(said(h, phone, STILL_LOOKING_TEXT)).toHaveLength(1);
  });

  it("pauses at the second pass after a gap that held the pause, waits out quiet hours, and is never sooner than seven days after the question", async () => {
    const { h, phone, searchId } = await idleSetup();
    await passAt(h, at(21, 1));
    expect(said(h, phone, STILL_LOOKING_TEXT)).toHaveLength(1);

    // Nothing runs from just after the question until 23:00 on day 30, in quiet hours.
    const back = at(30, 13);
    await passAt(h, back);
    expect((await searchRow(h, searchId))?.idleAskedAt).toEqual(at(21, 1));
    expect(await allTimers(h)).toHaveLength(1);
    await passAt(h, new Date(back.getTime() + MINUTE));
    const timers = await allTimers(h);
    expect(timers).toHaveLength(2);
    // The pause waits for the first moment outside quiet hours, looked for ten minutes at a time.
    // At 9:01, the end of quiet hours.
    const morning = new Date(at(31, -1).getTime() + MINUTE);
    expect(timers[1]?.dueAt).toEqual(morning);
    expect(timers[1]?.raisedAt).toBeNull();
    expect((await searchRow(h, searchId))?.status).toBe("active");

    await passAt(h, morning);
    expect((await searchRow(h, searchId))?.status).toBe("paused");
    expect(said(h, phone, STILL_LOOKING_PAUSED_TEXT)).toHaveLength(1);
    expect(said(h, phone, STILL_LOOKING_TEXT)).toHaveLength(1);
  });
});

describe("a text recorded and not sent before the server stopped", () => {
  async function recorded(h: Harness, scope: Scope, unasked: boolean) {
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    const { action } = await scope.run((tx) =>
      h.ambaron.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `downtime-${randomUUID()}`,
        payload: {
          conversationId,
          body: unasked ? "An unasked text." : "A reply.",
          ...(unasked ? { unasked: true } : {}),
        },
        status: "approved",
        grant: allowMessageToCustomer(),
      }),
    );
    return async () => {
      const [row] = await scope.run((tx) =>
        tx.select().from(actions).where(eq(actions.id, action.id)),
      );
      return row;
    };
  }

  it("is sent at the first pass after an hour, and dropped unsent as too old after a day", async () => {
    const { h, phone, scope } = await setup();
    const reply = await recorded(h, scope, false);
    h.clock.advanceMinutes(60);
    await housekeep(h);
    expect(await reply()).toMatchObject({ status: "sent", sentAt: h.clock.now() });
    expect(h.messaging.bodies(phone).filter((body) => body === "A reply.")).toHaveLength(1);

    const other = await greetedBuyer(h);
    const old = await recorded(h, other.scope, false);
    h.clock.advanceMinutes(24 * 60);
    await housekeep(h);
    expect(await old()).toMatchObject({ status: "failed", error: TOO_OLD, sentAt: null });
    expect(h.messaging.bodies(other.phone).filter((body) => body === "A reply.")).toEqual([]);
  });

  it("is sent late when it is unasked and the server is back within six hours outside quiet hours, and ended unsent when it is back in quiet hours", async () => {
    const { h, phone, scope } = await setup();
    advanceTo(h, ny("2026-11-14", "10:00"));
    const morning = await recorded(h, scope, true);
    advanceTo(h, ny("2026-11-14", "13:00"));
    await housekeep(h);
    expect(await morning()).toMatchObject({ status: "sent", sentAt: ny("2026-11-14", "13:00") });

    advanceTo(h, ny("2026-11-14", "19:00"));
    const evening = await recorded(h, scope, true);
    advanceTo(h, ny("2026-11-14", "22:00"));
    await housekeep(h);
    expect(await evening()).toMatchObject({ status: "failed", error: UNASKED_HELD.quiet });
    advanceTo(h, ny("2026-11-15", "09:00"));
    await housekeep(h);
    expect(await evening()).toMatchObject({ status: "failed", sentAt: null });
    expect(h.messaging.bodies(phone).filter((body) => body === "An unasked text.")).toHaveLength(1);
  });
});
