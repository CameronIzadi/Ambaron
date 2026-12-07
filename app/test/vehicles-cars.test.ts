// The household's cars (docs/vehicles.md, "The service"): what is kept, what is refused, and that
// the limit and the account's standing are asked under the customer's lock.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ManualClock } from "../src/core/clock.js";
import { householdCars } from "../src/db/schema/vehicles.js";
import { customers } from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { Cars, carName, makeLabel, readTypedName, readTypedYear } from "../src/vehicles/cars.js";
import { VinDesk } from "../src/vehicles/desk.js";
import { FAKE_VINS, FakeVinDecoder } from "../src/vehicles/fake.js";
import { freshDatabase, type TestDatabase } from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const NOW = "2026-12-06T15:00:00.000Z";

async function newScope(): Promise<Scope> {
  const [customer] = await systemRun(database.db, (tx) =>
    tx.insert(customers).values({}).returning({ id: customers.id }),
  );
  return customerScope(database.db, customer?.id ?? "");
}

function setUp(options: { max?: number; decoder?: FakeVinDecoder | "none" } = {}) {
  const clock = new ManualClock(NOW);
  const decoder =
    options.decoder === "none" ? undefined : (options.decoder ?? new FakeVinDecoder());
  const vins = new VinDesk({ decoder, clock, dailyMax: 1000, log: () => {} });
  const asked: string[] = [];
  const cars = new Cars({
    vins,
    clock,
    carsMaxFor: async (_tx, customerId) => {
      asked.push(customerId);
      return options.max ?? 5;
    },
  });
  return { cars, decoder, asked, clock };
}

describe("adding a car by its VIN", () => {
  it("keeps what the decoder said of it, and nothing the model or the page could add", async () => {
    const { cars, decoder } = setUp();
    const scope = await newScope();
    const added = await cars.addByVin(scope, " 1hgcm82653a004353 ");
    expect(added).toMatchObject({
      added: {
        vin: FAKE_VINS.accord,
        modelYear: 2003,
        make: "HONDA",
        model: "Accord",
        trim: "EX-V6",
        entered: "vin",
      },
    });
    expect(decoder?.requests).toEqual([`decode ${FAKE_VINS.accord}`]);
    const [row] = await scope.run((tx) => tx.select().from(householdCars));
    expect(row).toMatchObject({ decodeCodes: "0", entered: "vin" });
    expect(row?.decodedAt?.toISOString()).toBe(NOW);
    expect(await cars.list(scope)).toEqual([expect.objectContaining({ id: row?.id })]);
  });

  it("refuses a VIN that fails code's own check, and asks nothing", async () => {
    const { cars, decoder } = setUp();
    const scope = await newScope();
    for (const [typed, problem] of [
      ["1HGCM82653A00435", "length"],
      ["1HGCM82653A0O4353", "letters_ioq"],
      ["1HGCM82633A004353", "check_digit"],
      [42, "length"],
    ] as const) {
      expect(await cars.addByVin(scope, typed), String(typed)).toEqual({
        refused: "vin_invalid",
        problem,
      });
    }
    expect(decoder?.calls).toBe(0);
  });

  it("refuses a VIN the household keeps already before asking the decoder again", async () => {
    const { cars, decoder } = setUp();
    const scope = await newScope();
    await cars.addByVin(scope, FAKE_VINS.accord);
    expect(await cars.addByVin(scope, FAKE_VINS.accord)).toEqual({ refused: "already_kept" });
    expect(decoder?.calls).toBe(1);
    // Another household may keep the same VIN: a car sold on is kept by both until one removes it.
    expect(await cars.addByVin(await newScope(), FAKE_VINS.accord)).toHaveProperty("added");
  });

  it("says a VIN was not decoded, or that the decoder could not be asked, and keeps nothing", async () => {
    const { cars, decoder } = setUp();
    const scope = await newScope();
    expect(await cars.addByVin(scope, FAKE_VINS.noDetail)).toEqual({ refused: "not_decoded" });
    expect(await cars.addByVin(scope, "1M8GDM9AXKP042788")).toEqual({ refused: "not_decoded" });
    decoder?.failNext();
    expect(await cars.addByVin(scope, FAKE_VINS.rav4)).toEqual({
      refused: "decoder_unavailable",
      reason: "failed",
    });
    const off = setUp({ decoder: "none" });
    expect(await off.cars.addByVin(scope, FAKE_VINS.rav4)).toEqual({
      refused: "decoder_unavailable",
      reason: "off",
    });
    expect(await cars.list(scope)).toEqual([]);
  });

  it("looks a VIN up without keeping it, and the add that follows asks the decoder no more", async () => {
    const { cars, decoder } = setUp();
    const scope = await newScope();
    const looked = await cars.lookUp(scope, FAKE_VINS.cx5);
    expect(looked).toMatchObject({ found: { make: "MAZDA", model: "CX-5", modelYear: 2019 } });
    expect(await cars.list(scope)).toEqual([]);
    await cars.addByVin(scope, FAKE_VINS.cx5);
    expect(decoder?.calls).toBe(1);
  });
});

describe("adding a car by its year, make and model", () => {
  it("takes the decoder's spelling when the make and model are in its lists", async () => {
    const { cars } = setUp();
    const scope = await newScope();
    const added = await cars.addTyped(scope, { year: "2019", make: " honda ", model: "cr-v" });
    expect(added).toMatchObject({
      added: {
        vin: null,
        modelYear: 2019,
        make: "HONDA",
        model: "CR-V",
        trim: null,
        bodyClass: null,
        fuel: null,
        entered: "typed",
      },
    });
    const [row] = await scope.run((tx) => tx.select().from(householdCars));
    expect(row).toMatchObject({ decodeCodes: null, decodedAt: null });
  });

  it("keeps the customer's own words for a make or model not listed, or a car before 1996", async () => {
    const { cars, decoder } = setUp();
    const scope = await newScope();
    expect(
      await cars.addTyped(scope, { year: 2020, make: "Honda", model: "Odyssey" }),
    ).toMatchObject({ added: { make: "HONDA", model: "Odyssey" } });
    expect(await cars.addTyped(scope, { year: 2018, make: "Lotus", model: "Evora" })).toMatchObject(
      {
        added: { make: "Lotus", model: "Evora" },
      },
    );
    const before = decoder?.calls ?? 0;
    expect(
      await cars.addTyped(scope, { year: 1972, make: "Ford", model: "Mustang" }),
    ).toMatchObject({ added: { modelYear: 1972, make: "Ford", model: "Mustang" } });
    expect(decoder?.calls).toBe(before);
  });

  it("keeps the customer's words when the decoder's lists cannot be read", async () => {
    const { cars } = setUp({ decoder: "none" });
    const scope = await newScope();
    expect(await cars.addTyped(scope, { year: 2021, make: "toyota", model: "rav4" })).toMatchObject(
      {
        added: { make: "toyota", model: "rav4" },
      },
    );
  });

  it("refuses a year, make or model that cannot be kept, by its field", async () => {
    const { cars } = setUp();
    const scope = await newScope();
    const good = { year: 2019, make: "Honda", model: "Civic" };
    for (const [typed, field] of [
      [{ ...good, year: 1899 }, "year"],
      [{ ...good, year: 2028 }, "year"],
      [{ ...good, year: "20190" }, "year"],
      [{ ...good, year: 2019.5 }, "year"],
      [{ ...good, make: "" }, "make"],
      [{ ...good, make: "x".repeat(61) }, "make"],
      [{ ...good, make: 7 }, "make"],
      [{ ...good, model: "   " }, "model"],
      [{ ...good, model: "y".repeat(61) }, "model"],
    ] as const) {
      expect(await cars.addTyped(scope, typed), JSON.stringify(typed)).toEqual({
        refused: "typed_invalid",
        field,
      });
    }
    expect(await cars.addTyped(scope, { ...good, year: 2027 })).toHaveProperty("added");
  });

  it("keeps any number of alike typed cars", async () => {
    const { cars } = setUp();
    const scope = await newScope();
    const typed = { year: 2015, make: "Toyota", model: "Camry" };
    await cars.addTyped(scope, typed);
    expect(await cars.addTyped(scope, typed)).toHaveProperty("added");
    expect(await cars.list(scope)).toHaveLength(2);
  });
});

describe("the car limit", () => {
  it("is asked of the injected function, and refused at, before the decoder is asked", async () => {
    const { cars, decoder, asked } = setUp({ max: 2 });
    const scope = await newScope();
    await cars.addByVin(scope, FAKE_VINS.accord);
    await cars.addTyped(scope, { year: 1990, make: "Volvo", model: "240" });
    const calls = decoder?.calls;
    expect(await cars.addByVin(scope, FAKE_VINS.rav4)).toEqual({ refused: "at_limit", max: 2 });
    expect(await cars.addTyped(scope, { year: 1990, make: "Saab", model: "900" })).toEqual({
      refused: "at_limit",
      max: 2,
    });
    expect(decoder?.calls).toBe(calls);
    expect(asked.every((id) => id === scope.customerId)).toBe(true);
    expect(await cars.maxFor(scope)).toBe(2);
  });

  it("holds when two adds arrive together: they take turns under the customer's lock", async () => {
    const { cars } = setUp({ max: 1 });
    const scope = await newScope();
    const results = await Promise.all([
      cars.addTyped(scope, { year: 1990, make: "Volvo", model: "240" }),
      cars.addTyped(scope, { year: 1991, make: "Volvo", model: "740" }),
      cars.addByVin(scope, FAKE_VINS.model3),
    ]);
    expect(results.filter((result) => "added" in result)).toHaveLength(1);
    expect(await cars.list(scope)).toHaveLength(1);
  });

  it("frees a place when a car is removed", async () => {
    const { cars } = setUp({ max: 1 });
    const scope = await newScope();
    const first = await cars.addByVin(scope, FAKE_VINS.accord);
    if (!("added" in first)) {
      throw new Error("not added");
    }
    expect(await cars.remove(scope, first.added.id)).toMatchObject({
      removed: { id: first.added.id },
    });
    expect(await cars.addByVin(scope, FAKE_VINS.rav4)).toHaveProperty("added");
  });
});

describe("removing a car", () => {
  it("removes only the customer's own car, by its id", async () => {
    const { cars } = setUp();
    const mine = await newScope();
    const theirs = await newScope();
    const kept = await cars.addByVin(theirs, FAKE_VINS.accord);
    if (!("added" in kept)) {
      throw new Error("not added");
    }
    expect(await cars.remove(mine, kept.added.id)).toEqual({ refused: "not_found" });
    for (const id of ["", "car 1", 42, undefined, "00000000-0000-0000-0000-000000000000"]) {
      expect(await cars.remove(mine, id), String(id)).toEqual({ refused: "not_found" });
    }
    expect(await cars.list(theirs)).toHaveLength(1);
  });
});

describe("an account being deleted", () => {
  it("adds and removes nothing", async () => {
    const { cars, decoder } = setUp();
    const scope = await newScope();
    const kept = await cars.addTyped(scope, { year: 2015, make: "Toyota", model: "Camry" });
    if (!("added" in kept)) {
      throw new Error("not added");
    }
    await systemRun(database.db, (tx) =>
      tx
        .update(customers)
        .set({ closingAt: new Date(NOW) })
        .where(eq(customers.id, scope.customerId)),
    );
    const calls = decoder?.calls;
    expect(await cars.addByVin(scope, FAKE_VINS.rav4)).toEqual({ refused: "closing" });
    expect(await cars.addTyped(scope, { year: 2015, make: "Toyota", model: "Camry" })).toEqual({
      refused: "closing",
    });
    expect(await cars.remove(scope, kept.added.id)).toEqual({ refused: "closing" });
    expect(decoder?.calls).toBe(calls);
  });
});

describe("how a car is named", () => {
  it("writes a make in capitals as a person would, and keeps initials and typed words", () => {
    expect(makeLabel("HONDA")).toBe("Honda");
    expect(makeLabel("LAND ROVER")).toBe("Land Rover");
    expect(makeLabel("MERCEDES-BENZ")).toBe("Mercedes-Benz");
    expect(makeLabel("BMW")).toBe("BMW");
    expect(makeLabel("GMC")).toBe("GMC");
    expect(makeLabel("toyota")).toBe("toyota");
    expect(makeLabel("McLaren")).toBe("McLaren");
    expect(carName({ modelYear: 2003, make: "HONDA", model: "Accord", trim: "EX-V6" })).toBe(
      "2003 Honda Accord EX-V6",
    );
    expect(carName({ modelYear: 1972, make: "Ford", model: "Mustang", trim: null })).toBe(
      "1972 Ford Mustang",
    );
  });

  it("reads a typed year and name strictly", () => {
    const now = new Date(NOW);
    expect(readTypedYear("2027", now)).toBe(2027);
    expect(readTypedYear(" 1900 ", now)).toBe(1900);
    expect(readTypedYear("2028", now)).toBeUndefined();
    expect(readTypedYear("'19", now)).toBeUndefined();
    expect(readTypedName("  Civic  ", 60)).toBe("Civic");
    expect(readTypedName("Civic https://example.com", 60)).not.toContain("https");
    expect(readTypedName("a".repeat(61), 60)).toBeUndefined();
  });
});
