// Step 4: owner agent (docs/owner-agent.md, "The vehicles a plan covers", "Booking a time"). The rules as plain functions first, then coverage in the database: the
// default by the order vehicles were saved, the owner's choice, how often it may change, a plan
// that changes size, and the shops' seam asking it.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { coveredCars } from "../src/db/schema/household.js";
import { householdCars } from "../src/db/schema/vehicles.js";
import { customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { cleanWhen, timeInOwnersWords } from "../src/owner-agent/booking.js";
import {
  type CoverageSettings,
  chooseCovered,
  coverageOf,
  coveredOf,
  isCarCovered,
  nextChangeAt,
} from "../src/owner-agent/coverage.js";
import { freshDatabase, type Harness, harness, newPhone, type TestDatabase } from "./helpers.js";

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-12-01T12:00:00.000Z");
const row = (carId: string, minutes: number, position: number | null = null) => ({
  carId,
  createdAt: new Date(T0.getTime() + minutes * 60_000),
  position,
  chosenAt: position === null ? null : T0,
});

describe("which vehicles are covered, as a plain rule", () => {
  it("covers the vehicles saved first when the owner chose none", () => {
    const rows = [row("c", 2), row("a", 0), row("b", 1)];
    expect(coveredOf(rows, 2)).toEqual(["a", "b"]);
    expect(coveredOf(rows, 5)).toEqual(["a", "b", "c"]);
    expect(coveredOf(rows, 0)).toEqual([]);
  });

  it("covers the owner's choice first, in its order, then fills from the rest", () => {
    const rows = [row("a", 0), row("b", 1), row("c", 2, 0)];
    expect(coveredOf(rows, 1)).toEqual(["c"]);
    expect(coveredOf(rows, 2)).toEqual(["c", "a"]);
    // A plan that covers fewer than were chosen keeps the first of the choice.
    expect(coveredOf([row("a", 0, 1), row("b", 1, 0)], 1)).toEqual(["b"]);
  });

  it("allows a change again only CARS_COVER_CHANGE_DAYS after the last choice", () => {
    expect(nextChangeAt(null, T0, 30)).toBeNull();
    expect(nextChangeAt(T0, new Date(T0.getTime() + 29 * DAY), 30)).toEqual(
      new Date(T0.getTime() + 30 * DAY),
    );
    expect(nextChangeAt(T0, new Date(T0.getTime() + 30 * DAY), 30)).toBeNull();
    expect(nextChangeAt(T0, T0, 0)).toBeNull();
  });
});

describe("a booking's time", () => {
  it("is taken only as the owner's own words, in order and together", () => {
    const words = ["can they do Tuesday morning? or tue 9am"];
    expect(timeInOwnersWords(words, "Tuesday morning")).toBe(true);
    expect(timeInOwnersWords(words, "tue, 9 AM")).toBe(true);
    expect(timeInOwnersWords(words, "Tuesday afternoon")).toBe(false);
    expect(timeInOwnersWords(words, "next Tuesday at 9")).toBe(false);
    expect(timeInOwnersWords(words, "tu")).toBe(false);
    expect(cleanWhen("  Tuesday\n​morning ")).toBe("Tuesday morning");
  });
});

describe("coverage in the database", () => {
  let database: TestDatabase;
  let h: Harness;
  const settings = loadConfig({
    AMBARON_ENV: "test",
    PUBLIC_BASE_URL: "https://ambaron.test",
  } as NodeJS.ProcessEnv) as CoverageSettings;
  beforeAll(async () => {
    database = await freshDatabase();
    h = harness(database);
  });
  afterAll(async () => {
    await database.close();
  });

  async function owner(plan: "free" | "owner_small" | "owner_household", cars: number) {
    const phone = newPhone();
    await h.text(phone, "hello");
    const scope = await h.scopeFor(phone);
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(customers).set({ plan }).where(eq(customers.id, scope.customerId)),
    );
    const carIds: string[] = [];
    for (let index = 0; index < cars; index += 1) {
      const [made] = await scope.run((tx) =>
        tx
          .insert(householdCars)
          .values({
            customerId: scope.customerId,
            modelYear: 2015 + index,
            make: "Honda",
            model: "Civic",
            entered: "typed",
            createdAt: new Date(T0.getTime() + index * 60_000),
          })
          .returning({ id: householdCars.id }),
      );
      carIds.push(made?.id ?? "");
    }
    return { scope, carIds };
  }

  it("covers the first saved by default, the plan's number of them, and none on free", async () => {
    const plus = await owner("owner_small", 4);
    const coverage = await plus.scope.run((tx) => coverageOf(tx, plus.scope.customerId, settings));
    expect(coverage).toMatchObject({ covered: 2, saved: 4, chosenAt: null });
    expect(coverage.carIds).toEqual(plus.carIds.slice(0, 2));
    const free = await owner("free", 2);
    expect(
      await free.scope.run((tx) =>
        isCarCovered(tx, free.scope.customerId, free.carIds[0] ?? "", settings),
      ),
    ).toBe(false);
  });

  it("takes the owner's choice, refuses one that does not fit, and waits before another", async () => {
    const plus = await owner("owner_small", 4);
    const id = plus.scope.customerId;
    const [a, b, c, d] = plus.carIds as [string, string, string, string];
    const choose = (ids: string[], at: Date) =>
      plus.scope.run((tx) => chooseCovered(tx, id, ids, at, settings));
    expect(await choose([], T0)).toEqual({ ok: false, reason: "none" });
    expect(await choose([a, b, c], T0)).toEqual({ ok: false, reason: "too_many" });
    expect(await choose([a, "00000000-0000-4000-8000-000000000001"], T0)).toEqual({
      ok: false,
      reason: "not_saved",
    });
    expect(await choose([a, b], T0)).toEqual({ ok: false, reason: "same" });
    expect(await choose([d, c], T0)).toEqual({ ok: true, carIds: [d, c] });
    expect((await plus.scope.run((tx) => coverageOf(tx, id, settings))).carIds).toEqual([d, c]);
    const soon = await choose([a, b], new Date(T0.getTime() + 2 * DAY));
    expect(soon).toEqual({
      ok: false,
      reason: "too_soon",
      nextAt: new Date(T0.getTime() + settings.CARS_COVER_CHANGE_DAYS * DAY),
    });
    expect(
      await choose([a, b], new Date(T0.getTime() + settings.CARS_COVER_CHANGE_DAYS * DAY)),
    ).toEqual({ ok: true, carIds: [a, b] });
  });

  it("keeps the wait after the chosen vehicle is removed, so removing one never skips it", async () => {
    const plus = await owner("owner_small", 3);
    const id = plus.scope.customerId;
    const [a, b, c] = plus.carIds as [string, string, string];
    const choose = (ids: string[], at: Date) =>
      plus.scope.run((tx) => chooseCovered(tx, id, ids, at, settings));
    expect(await choose([c], T0)).toEqual({ ok: true, carIds: [c] });
    // The chosen vehicle is used, then removed: its choice row goes with it.
    await plus.scope.run((tx) => tx.delete(householdCars).where(eq(householdCars.id, c)));
    const left = await plus.scope.run((tx) => coverageOf(tx, id, settings));
    expect(left.carIds).toEqual([a, b]);
    expect(left.chosenAt).toEqual(T0);
    expect(await choose([b], new Date(T0.getTime() + DAY))).toEqual({
      ok: false,
      reason: "too_soon",
      nextAt: new Date(T0.getTime() + settings.CARS_COVER_CHANGE_DAYS * DAY),
    });
    expect(
      await choose([b], new Date(T0.getTime() + settings.CARS_COVER_CHANGE_DAYS * DAY)),
    ).toEqual({ ok: true, carIds: [b] });
  });

  it("follows a plan that changes size, and lets the owner choose again at once after a move down", async () => {
    const family = await owner("owner_household", 4);
    const id = family.scope.customerId;
    const [a, b, c, d] = family.carIds as [string, string, string, string];
    expect(
      await family.scope.run((tx) => chooseCovered(tx, id, [d, c, b], T0, settings)),
    ).toMatchObject({ ok: true });
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(customers).set({ plan: "owner_small" }).where(eq(customers.id, id)),
    );
    // Plus covers two: the first two of the choice.
    expect((await family.scope.run((tx) => coverageOf(tx, id, settings))).carIds).toEqual([d, c]);
    // The plan, not the owner, changed what is covered, so the wait does not hold them.
    expect(
      await family.scope.run((tx) =>
        chooseCovered(tx, id, [a, b], new Date(T0.getTime() + DAY), settings),
      ),
    ).toEqual({ ok: true, carIds: [a, b] });
    // Back to free: no choice can be made, and the stored one covers nothing.
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(customers).set({ plan: "free" }).where(eq(customers.id, id)),
    );
    expect((await family.scope.run((tx) => coverageOf(tx, id, settings))).carIds).toEqual([]);
    expect(await family.scope.run((tx) => chooseCovered(tx, id, [a], T0, settings))).toEqual({
      ok: false,
      reason: "not_covering",
    });
  });

  it("drops a removed vehicle from the choice with its row", async () => {
    const plus = await owner("owner_small", 3);
    const id = plus.scope.customerId;
    const [a, b, c] = plus.carIds as [string, string, string];
    await plus.scope.run((tx) => chooseCovered(tx, id, [c, b], T0, settings));
    await plus.scope.run((tx) => tx.delete(householdCars).where(eq(householdCars.id, c)));
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(coveredCars).where(eq(coveredCars.customerId, id)),
      ),
    ).toHaveLength(1);
    expect((await plus.scope.run((tx) => coverageOf(tx, id, settings))).carIds).toEqual([b, a]);
  });
});
