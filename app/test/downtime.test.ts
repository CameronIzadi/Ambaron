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
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { actions, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { markListingsShown, storeListings } from "../src/listings/store.js";
import { CHECKS_PER_PASS, OVERLAP_MS, SAVE_LOOK_BACK_MS } from "../src/searches/check.js";
import { STILL_LOOKING_PAUSED_TEXT, STILL_LOOKING_TEXT } from "../src/timers/wording.js";
import { freshDatabase, type Harness, harness, toolOutputs } from "./helpers.js";
import { listingQuery } from "./listing-fixtures.js";
import {
  alertsHandled,
  carsOf,
  checkFor,
  FakePace,
  fakeListings,
  greetedBuyer,
  PAST_OVERLAP_MINUTES,
  reply,
  runningSearch,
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
  options: { settings?: Record<string, string>; queueMode?: "immediate" | "manual" } = {},
) {
  const mode: AlertMode = { alerts: "send" };
  const talk = searchScript({}) as (request: ModelRequest, turn: number) => ModelResponse;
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
 * A free buyer's search, given its first check time and checked once on time, at 9:00 on
 * Saturday 14 November in New York: the last check that ran before the server stopped.
 */
async function checkedOnSaturday(h: Harness, scope: Scope, before?: (id: string) => Promise<void>) {
  const id = await runningSearch(h, scope, { id: NO_SPREAD });
  expect(await checkPass(h)).toMatchObject({ scheduled: 1, checked: 0 });
  expect((await searchRow(h, id))?.nextCheckAt).toEqual(ny("2026-11-14", "09:00"));
  advanceTo(h, ny("2026-11-14", "09:00"));
  await before?.(id);
  expect(await checkPass(h)).toMatchObject({ checked: 1, found: 0 });
  expect(await searchRow(h, id)).toMatchObject({
    checkCount: 1,
    lastCheckedAt: ny("2026-11-14", "09:00"),
    nextCheckAt: ny("2026-11-15", "09:00"),
  });
  return id;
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

  it("is run once after three days down, not once for each missed day, and reports every car listed, repriced or sold in the gap", async () => {
    const { h, phone, scope } = await setup();
    let cheaper = { vin: "", id: "" };
    let sold = { vin: "", id: "" };
    const id = await checkedOnSaturday(h, scope, async (search) => {
      cheaper = await shownCar(h, scope, search, 25_000);
      sold = await shownCar(h, scope, search, 27_000);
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

    advanceTo(h, ny("2026-11-17", "10:30"));
    const newestBefore = newestAsked(h).length;
    const rechecksBefore = rechecks(h).length;
    const eventsBefore = (await alertsHandled(h)).length;
    expect(await checkPass(h)).toMatchObject({ checked: 1, found: 1, held: 0, failed: 0 });
    // One check: one page of the newest cars, one recheck, one event.
    expect(newestAsked(h)).toHaveLength(newestBefore + 1);
    expect(rechecks(h)).toHaveLength(rechecksBefore + 1);
    expect(await alertsHandled(h)).toHaveLength(eventsBefore + 1);
    expect(newestAsked(h).at(-1)?.query.listedAfter).toEqual(
      new Date(ny("2026-11-14", "09:00").getTime() - OVERLAP_MS),
    );
    expect(await searchRow(h, id)).toMatchObject({
      checkCount: 2,
      lastCheckedAt: ny("2026-11-17", "10:30"),
      nextCheckAt: ny("2026-11-18", "09:00"),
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

    // One alert, which says nothing of when the price fell: it was two days before.
    const [text] = alertsTo(h, phone);
    expect(alertsTo(h, phone)).toHaveLength(1);
    expect(text).toContain("no longer listed");
    expect(text).toContain("Down $1,000 from $25,000");

    h.clock.advanceMinutes(1);
    expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
  });

  it("gives a Plus buyer who missed both of a day's checks one check, and the next at the next of their times", async () => {
    const { h, scope } = await setup();
    await setPlan(h, scope, "plus");
    const id = await runningSearch(h, scope, { id: NO_SPREAD });
    await checkPass(h);
    expect((await searchRow(h, id))?.nextCheckAt).toEqual(ny("2026-11-13", "18:00"));
    advanceTo(h, ny("2026-11-13", "18:00"));
    expect(await checkPass(h)).toMatchObject({ checked: 1 });

    // Saturday's 9:00 and 18:00 and Sunday's 9:00 pass with nothing running.
    advanceTo(h, ny("2026-11-14", "12:00"));
    const car = newCar(h);
    advanceTo(h, ny("2026-11-15", "12:00"));
    const asked = newestAsked(h).length;
    expect(await checkPass(h)).toMatchObject({ checked: 1, found: 1 });
    expect(newestAsked(h)).toHaveLength(asked + 1);
    expect(await searchRow(h, id)).toMatchObject({
      checkCount: 2,
      nextCheckAt: ny("2026-11-15", "18:00"),
    });
    expect((await carsOf(h, id)).find((row) => row.vin === car.vin)?.status).toBe("shown");
    h.clock.advanceMinutes(1);
    expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
  });

  it("runs twice ten minutes apart when the server is back ten minutes before a check time, and can send two alerts that close together", async () => {
    const { h, phone, scope } = await setup();
    const id = await checkedOnSaturday(h, scope);
    advanceTo(h, ny("2026-11-15", "15:00"));
    newCar(h);

    // Sunday's 9:00 was missed. Back at 8:50 on Monday: the missed check runs now, and the
    // next is Monday's own, at 9:00.
    advanceTo(h, ny("2026-11-16", "08:50"));
    expect(await checkPass(h)).toMatchObject({ checked: 1, found: 1 });
    expect((await searchRow(h, id))?.nextCheckAt).toEqual(ny("2026-11-16", "09:00"));
    advanceTo(h, ny("2026-11-16", "08:55"));
    newCar(h);
    advanceTo(h, ny("2026-11-16", "09:00"));
    expect(await checkPass(h)).toMatchObject({ checked: 1, found: 1 });
    expect(await searchRow(h, id)).toMatchObject({
      checkCount: 3,
      nextCheckAt: ny("2026-11-17", "09:00"),
    });
    expect(alertsTo(h, phone)).toHaveLength(2);
    expect(await unaskedSentAt(scope)).toEqual([
      ny("2026-11-16", "08:50"),
      ny("2026-11-16", "09:00"),
    ]);
  });

  it("is held with no provider call when the server is back in the buyer's quiet hours, and runs at the next check time, not when quiet hours end", async () => {
    const { h, phone, scope } = await setup();
    const id = await checkedOnSaturday(h, scope);
    advanceTo(h, ny("2026-11-15", "10:00"));
    const car = newCar(h);

    // Sunday's 9:00 was missed. Back at 22:00.
    advanceTo(h, ny("2026-11-15", "22:00"));
    const asked = fakeListings(h).queries.length;
    expect(await checkPass(h)).toMatchObject({ checked: 0, held: 1 });
    expect(fakeListings(h).queries).toHaveLength(asked);
    expect(await searchRow(h, id)).toMatchObject({
      checkCount: 2,
      lastCheckedAt: ny("2026-11-14", "09:00"),
      nextCheckAt: ny("2026-11-16", "09:00"),
    });
    for (const time of ["23:30", "08:00", "08:59"] as const) {
      advanceTo(h, ny(time === "23:30" ? "2026-11-15" : "2026-11-16", time));
      expect(await checkPass(h)).toMatchObject({ checked: 0, held: 0 });
    }
    expect(fakeListings(h).queries).toHaveLength(asked);
    expect(alertsTo(h, phone)).toEqual([]);

    // Monday at 9:00: asked from Saturday's check, so Sunday's car is found, a day late.
    advanceTo(h, ny("2026-11-16", "09:00"));
    expect(await checkPass(h)).toMatchObject({ checked: 1, found: 1 });
    expect(newestAsked(h).at(-1)?.query.listedAfter).toEqual(
      new Date(ny("2026-11-14", "09:00").getTime() - OVERLAP_MS),
    );
    expect((await carsOf(h, id)).find((row) => row.vin === car.vin)?.status).toBe("shown");
    expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-16", "09:00")]);
  });

  it("runs at once when the server is back in the evening before quiet hours, so the morning's alert arrives in the evening", async () => {
    const { h, phone, scope } = await setup();
    const id = await checkedOnSaturday(h, scope);
    advanceTo(h, ny("2026-11-15", "07:00"));
    newCar(h);
    advanceTo(h, ny("2026-11-15", "20:30"));
    expect(await checkPass(h)).toMatchObject({ checked: 1, found: 1 });
    expect(alertsTo(h, phone)).toHaveLength(1);
    expect(await unaskedSentAt(scope)).toEqual([ny("2026-11-15", "20:30")]);
    expect((await searchRow(h, id))?.nextCheckAt).toEqual(ny("2026-11-16", "09:00"));
  });

  it("is held at the day's cap when the server is back after the buyer's unasked texts of the day, and asks from its last kept check the next morning", async () => {
    const { h, phone, scope } = await setup({ settings: { UNASKED_TEXTS_PER_DAY: "1" } });
    await setPlan(h, scope, "plus");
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
    // Every check came due on Saturday between 9:00 and 9:20, and nothing ran until Monday.
    advanceTo(h, ny("2026-11-15", "12:00"));
    const car = newCar(h);
    advanceTo(h, ny("2026-11-16", "10:00"));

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
      expect(next).toBeGreaterThanOrEqual(ny("2026-11-17", "09:00").getTime());
      expect(next).toBeLessThanOrEqual(ny("2026-11-17", "09:20").getTime());
      expect((await carsOf(h, id)).map((stored) => stored.vin)).toEqual([car.vin]);
    }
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
    advanceTo(h, ny("2026-11-15", "12:00"));
    const car = newCar(h);
    advanceTo(h, ny("2026-11-16", "10:00"));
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
    expect(next).toBeGreaterThanOrEqual(ny("2026-11-17", "09:00").getTime());

    // Tuesday is a new day for the budget: the check that failed asks from the save again.
    advanceTo(h, ny("2026-11-17", "09:30"));
    expect(await checkPass(h)).toMatchObject({ checked: 3, failed: 0 });
    expect(await searchRow(h, last?.id ?? "")).toMatchObject({
      checkCount: 2,
      failedChecks: 0,
      lastCheckedAt: ny("2026-11-17", "09:30"),
    });
    expect((await carsOf(h, last?.id ?? "")).map((row) => row.vin)).toEqual([car.vin]);
    const made = last?.createdAt.getTime() ?? 0;
    expect(
      newestAsked(h).some(
        (entry) => entry.query.listedAfter?.getTime() === made - SAVE_LOOK_BACK_MS,
      ),
    ).toBe(true);
  });

  it("runs late a check's event the in-process queue lost when the server stopped, and its alert can name a car sold in between", async () => {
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
    const morning = new Date(at(31, -2).getTime() + MINUTE);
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

    advanceTo(h, ny("2026-11-14", "20:00"));
    const evening = await recorded(h, scope, true);
    advanceTo(h, ny("2026-11-14", "22:00"));
    await housekeep(h);
    expect(await evening()).toMatchObject({ status: "failed", error: UNASKED_HELD.quiet });
    advanceTo(h, ny("2026-11-15", "08:00"));
    await housekeep(h);
    expect(await evening()).toMatchObject({ status: "failed", sentAt: null });
    expect(h.messaging.bodies(phone).filter((body) => body === "An unasked text.")).toHaveLength(1);
  });
});
