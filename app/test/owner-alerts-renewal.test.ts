// The renewal dates of a saved vehicle (docs/owner-alerts.md, "The tool" and "The Vehicles
// view"): set_renewal takes a date only from the owner's own words and keys it to its text; the
// store checks the date on the owner's clock, replaces the date before it, and keeps to the
// owner's own vehicles; the ZIP code is set and cleared. The harness's clock reads
// 2026-11-13 15:00 UTC, the morning of 13 November in New York.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeTool, type ToolContext } from "../src/agent/tools.js";
import { vehicleAlertPrefs, vehicleRenewals } from "../src/db/schema/ownership.js";
import { householdCars } from "../src/db/schema/vehicles.js";
import { customers } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { readDueDate } from "../src/owner-alerts/days.js";
import {
  clearRenewal,
  readVehicleAlerts,
  setAlertPostal,
  setRenewal,
} from "../src/owner-alerts/store.js";
import { dateInOwnersWords, datesSaid } from "../src/owner-alerts/tools.js";
import {
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  replyOnce,
  type TestDatabase,
} from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const TODAY = "2026-11-13";

async function ownerRun(
  buyerWords: string[],
): Promise<{ h: Harness; ctx: ToolContext; carId: string }> {
  const h = harness(database, { script: replyOnce("Hi!") });
  const phone = newPhone();
  await h.text(phone, "hello");
  const scope = await h.scopeFor(phone);
  const carId = await savedCar(h, scope.customerId);
  const eventId = randomUUID();
  const ctx: ToolContext = {
    scope,
    trust: "customer",
    runId: randomUUID(),
    eventId,
    conversationId: randomUUID(),
    clock: h.clock,
    outbox: h.ambaron.outbox,
    approvals: h.ambaron.approvals,
    cars: h.ambaron.cars,
    buyerWords,
    nextKey: (label: string) => `${eventId}:${label}`,
    replied: false,
    textsTried: 0,
    textUnconfirmed: false,
    approvalsAsked: 0,
    toolErrors: [],
  };
  return { h, ctx, carId };
}

async function savedCar(h: Harness, customerId: string): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(householdCars)
      .values({ customerId, modelYear: 2019, make: "HONDA", model: "CR-V", entered: "typed" })
      .returning({ id: householdCars.id }),
  );
  if (!row) {
    throw new Error("no car");
  }
  return row.id;
}

const call = (ctx: ToolContext, args: Record<string, unknown>) =>
  executeTool(ctx, "set_renewal", JSON.stringify(args));

async function renewalsOf(h: Harness, carId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx.select().from(vehicleRenewals).where(eq(vehicleRenewals.carId, carId)),
  );
}

describe("a date in the owner's own words", () => {
  it("reads the four ways a date is written, and nothing looser", () => {
    expect(datesSaid("it's due 2027-03-15")).toEqual([{ year: 2027, month: 3, day: 15 }]);
    expect(datesSaid("registration is 3/15")).toEqual([{ month: 3, day: 15, year: undefined }]);
    expect(datesSaid("3/15/27 for the insurance")).toEqual([{ month: 3, day: 15, year: 2027 }]);
    expect(datesSaid("March 15th, 2027")).toEqual([{ month: 3, day: 15, year: 2027 }]);
    expect(datesSaid("sept 4")).toEqual([{ month: 9, day: 4, year: undefined }]);
    expect(datesSaid("the 15th of march")).toEqual([{ month: 3, day: 15, year: undefined }]);
    expect(datesSaid("next month")).toEqual([]);
    expect(datesSaid("in two weeks")).toEqual([]);
    expect(datesSaid("my 2019 CR-V")).toEqual([]);
  });

  it("takes a date only with its month and day, its year when given, else the next time it comes", () => {
    expect(dateInOwnersWords(["my registration is due march 15"], "2027-03-15", TODAY)).toBe(true);
    // With no year, only the next March 15: not the one a year later.
    expect(dateInOwnersWords(["my registration is due march 15"], "2028-03-15", TODAY)).toBe(false);
    expect(dateInOwnersWords(["due march 15, 2028"], "2028-03-15", TODAY)).toBe(true);
    expect(dateInOwnersWords(["due march 15, 2028"], "2027-03-15", TODAY)).toBe(false);
    // Today itself is the next time today's date comes.
    expect(dateInOwnersWords(["it's due 11/13"], "2026-11-13", TODAY)).toBe(true);
    expect(dateInOwnersWords(["it's due 11/12"], "2027-11-12", TODAY)).toBe(true);
    expect(dateInOwnersWords(["it's due march 14"], "2027-03-15", TODAY)).toBe(false);
    expect(dateInOwnersWords(["it's due next month"], "2026-12-13", TODAY)).toBe(false);
    // The month and the day come from one message, never two.
    expect(dateInOwnersWords(["march", "the 15th"], "2027-03-15", TODAY)).toBe(false);
  });

  it("keeps a date of the calendar from today to five years ahead", () => {
    expect(readDueDate("2027-03-15", TODAY)).toEqual({ day: "2027-03-15" });
    expect(readDueDate("2026-11-13", TODAY)).toEqual({ day: "2026-11-13" });
    expect(readDueDate("2026-11-12", TODAY)).toEqual({ problem: "past" });
    expect(readDueDate("2027-02-30", TODAY)).toEqual({ problem: "invalid" });
    expect(readDueDate("march 15", TODAY)).toEqual({ problem: "invalid" });
    expect(readDueDate("2031-11-13", TODAY)).toEqual({ day: "2031-11-13" });
    expect(readDueDate("2031-11-14", TODAY)).toEqual({ problem: "too_far" });
  });
});

describe("set_renewal", () => {
  it("sets the date the owner gave, keyed to their text, so a second try sets nothing again", async () => {
    const { h, ctx, carId } = await ownerRun(["my registration is due march 15"]);
    const args = { car_id: carId, kind: "registration", date: "2027-03-15" };
    expect(await call(ctx, args)).toMatchObject({
      ok: true,
      status: "set",
      kind: "registration",
      due_on: "2027-03-15",
    });
    expect(await call(ctx, args)).toMatchObject({ ok: true, status: "set" });
    const rows = await renewalsOf(h, carId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "registration", dueOn: "2027-03-15" });
    expect(rows[0]?.setKey).toMatch(/^[0-9a-f]{40}$/);
  });

  it("refuses a date the owner's messages do not give, and a date code would have to work out", async () => {
    const { h, ctx, carId } = await ownerRun(["my insurance renews next month"]);
    expect(await call(ctx, { car_id: carId, kind: "insurance", date: "2026-12-13" })).toMatchObject(
      { ok: false, status: "not_in_owners_words" },
    );
    expect(await renewalsOf(h, carId)).toEqual([]);
  });

  it("refuses a passed date, a day not on the calendar, and another owner's vehicle", async () => {
    const { h, ctx, carId } = await ownerRun(["it was due 2026-11-01", "due 2027-02-30"]);
    expect(await call(ctx, { car_id: carId, kind: "insurance", date: "2026-11-01" })).toMatchObject(
      { ok: false, status: "date_past" },
    );
    expect(await call(ctx, { car_id: carId, kind: "insurance", date: "2027-02-30" })).toMatchObject(
      { ok: false, status: "date_invalid" },
    );
    const other = await ownerRun(["due 2027-03-15"]);
    const out = await call(ctx, { car_id: other.carId, kind: "insurance", date: "2026-11-01" });
    expect(out.ok).toBe(false);
    expect(await renewalsOf(h, other.carId)).toEqual([]);
  });

  it("replaces the date before it, so what was told for the old date goes with it", async () => {
    const { h, ctx, carId } = await ownerRun(["renewed! next one is 2027-11-20"]);
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(vehicleRenewals).values({
        customerId: ctx.scope.customerId,
        carId,
        kind: "registration",
        dueOn: "2026-11-20",
        toldDays: 7,
        toldAt: h.clock.now(),
      }),
    );
    expect(
      await call(ctx, { car_id: carId, kind: "registration", date: "2027-11-20" }),
    ).toMatchObject({ ok: true, status: "set" });
    const rows = await renewalsOf(h, carId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ dueOn: "2027-11-20", toldDays: null, toldAt: null });
  });

  it("clears a date with a null date, and says when there was none", async () => {
    const { h, ctx, carId } = await ownerRun(["remove my insurance date"]);
    await setRenewal(
      ctx.scope,
      { carId, kind: "insurance", dueOn: "2027-01-02", setKey: null },
      h.clock.now(),
    );
    expect(await call(ctx, { car_id: carId, kind: "insurance", date: null })).toMatchObject({
      ok: true,
      status: "cleared",
    });
    expect(await call(ctx, { car_id: carId, kind: "insurance", date: null })).toMatchObject({
      ok: true,
      status: "was_not_set",
    });
    expect(await renewalsOf(h, carId)).toEqual([]);
  });

  it("changes nothing for an account being deleted", async () => {
    const { h, ctx, carId } = await ownerRun(["due 2027-03-15"]);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ closingAt: h.clock.now() })
        .where(eq(customers.id, ctx.scope.customerId)),
    );
    expect(await call(ctx, { car_id: carId, kind: "insurance", date: "2027-03-15" })).toMatchObject(
      { ok: false },
    );
    expect(await renewalsOf(h, carId)).toEqual([]);
  });
});

describe("the Vehicles view's reads and writes", () => {
  it("reads each vehicle's dates and the ZIP code, and sets and clears the ZIP code in the owner's scope", async () => {
    const { h, ctx, carId } = await ownerRun([]);
    const scope = customerScope(h.ambaron.db, ctx.scope.customerId);
    const now = h.clock.now();
    expect(
      await setRenewal(
        scope,
        { carId, kind: "registration", dueOn: "2027-05-01", setKey: null },
        now,
      ),
    ).toEqual({ set: { carId, kind: "registration", dueOn: "2027-05-01" } });
    expect(await setAlertPostal(scope, "33101", now)).toBe("set");
    let view = await readVehicleAlerts(scope, now);
    expect(view.postalSet).toBe("33101");
    expect(view.mailOff).toBe(false);
    expect(view.cars.get(carId)).toEqual({
      renewals: { registration: "2027-05-01" },
      recalls: null,
      campaigns: [],
      value: null,
    });
    expect(await setAlertPostal(scope, null, now)).toBe("set");
    view = await readVehicleAlerts(scope, now);
    expect(view.postalSet).toBeNull();
    const [prefs] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(vehicleAlertPrefs)
        .where(eq(vehicleAlertPrefs.customerId, ctx.scope.customerId)),
    );
    expect(prefs).toMatchObject({ postalCode: null, postalSetAt: null, mailOffAt: null });
    expect(await clearRenewal(scope, { carId, kind: "registration" })).toEqual({
      cleared: { carId, kind: "registration", had: true },
    });
    const left = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(vehicleRenewals)
        .where(and(eq(vehicleRenewals.carId, carId), eq(vehicleRenewals.kind, "registration"))),
    );
    expect(left).toEqual([]);
  });

  it("refuses a vehicle id that is not the owner's, whatever its shape", async () => {
    const { h, ctx } = await ownerRun([]);
    const scope = customerScope(h.ambaron.db, ctx.scope.customerId);
    const other = await ownerRun([]);
    const now = h.clock.now();
    for (const carId of [other.carId, "not-an-id", undefined, randomUUID()]) {
      expect(
        await setRenewal(
          scope,
          { carId, kind: "insurance", dueOn: "2027-05-01", setKey: null },
          now,
        ),
      ).toEqual({ refused: "not_found" });
    }
  });
});
