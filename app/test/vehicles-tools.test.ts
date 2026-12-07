// add_car, remove_car and list_cars (docs/vehicles.md, "The tools"): the model proposes, and code
// takes a VIN, a year, a make or a model only when the buyer's own messages hold it, then checks,
// decodes, checks the limit and writes, in the run's own scope. The VIN decoder is the stand-in.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeTool, type ToolContext, toolsFor } from "../src/agent/tools.js";
import { customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { FAKE_VINS } from "../src/vehicles/fake.js";
import {
  carInOneMessage,
  inBuyersWords,
  nameInMessage,
  yearInBuyersWords,
} from "../src/vehicles/tools.js";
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

/** A buyer's run's context, as the runner builds one, with the buyer's words of this run. */
async function buyerRun(
  buyerWords: string[],
  settings: Record<string, string> = {},
  over: Partial<ToolContext> = {},
): Promise<{ h: Harness; ctx: ToolContext }> {
  const h = harness(database, { script: replyOnce("Hi!"), settings });
  const phone = newPhone();
  await h.text(phone, "hello");
  const scope = await h.scopeFor(phone);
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
    ...over,
  };
  return { h, ctx };
}

const call = (ctx: ToolContext, name: string, args: Record<string, unknown>) =>
  executeTool(ctx, name, JSON.stringify(args));

describe("add_car", () => {
  it("adds a car by the VIN the buyer wrote, with the decoder's facts", async () => {
    const { ctx } = await buyerRun([`my car's vin is ${FAKE_VINS.accord.toLowerCase()}`]);
    const out = await call(ctx, "add_car", {
      vin: FAKE_VINS.accord,
      year: null,
      make: null,
      model: null,
    });
    expect(out).toMatchObject({
      ok: true,
      status: "added",
      car: { name: "2003 Honda Accord EX-V6", vin: FAKE_VINS.accord },
    });
    const listed = await call(ctx, "list_cars", {});
    expect(listed).toMatchObject({
      ok: true,
      limit: 5,
      cars: [{ name: "2003 Honda Accord EX-V6" }],
    });
  });

  it("refuses a VIN, a year, a make or a model the buyer did not write, and asks nothing", async () => {
    const { h, ctx } = await buyerRun(["add my 2019 honda civic please"]);
    const before = h.ambaron.fakeVins?.calls;
    for (const args of [
      { vin: FAKE_VINS.rav4 },
      { year: 2018, make: "Honda", model: "Civic" },
      { year: 2019, make: "Toyota", model: "Civic" },
      { year: 2019, make: "Honda", model: "Accord" },
    ]) {
      expect(await call(ctx, "add_car", args), JSON.stringify(args)).toMatchObject({
        ok: false,
        status: "not_in_buyers_words",
      });
    }
    expect(h.ambaron.fakeVins?.calls).toBe(before);
    expect(await call(ctx, "list_cars", {})).toMatchObject({ cars: [] });
    // The buyer's own words, in another case and spelling, are theirs.
    expect(await call(ctx, "add_car", { year: 2019, make: "HONDA", model: "civic" })).toMatchObject(
      {
        ok: true,
        status: "added",
        car: { name: "2019 Honda Civic", vin: null },
      },
    );
  });

  it("refuses a car put together from different messages, or from part of a word", async () => {
    const { h, ctx } = await buyerRun([
      "I sold my 2019 Toyota",
      "My 2024 Honda Civic is still mine",
    ]);
    const before = h.ambaron.fakeVins?.calls;
    expect(await call(ctx, "add_car", { year: 2019, make: "Honda", model: "Civ" })).toMatchObject({
      ok: false,
    });
    const split = await call(ctx, "add_car", { year: 2019, make: "Honda", model: "Civic" });
    expect(split).toMatchObject({ ok: false, status: "not_in_one_message" });
    expect(String(split.error)).toContain("in one message");
    expect(await call(ctx, "add_car", { year: 2024, make: "Hon", model: "Civic" })).toMatchObject({
      ok: false,
      status: "not_in_buyers_words",
    });
    expect(h.ambaron.fakeVins?.calls).toBe(before);
    expect(await call(ctx, "list_cars", {})).toMatchObject({ cars: [] });
    // The whole car in one message is the buyer's.
    expect(await call(ctx, "add_car", { year: 2024, make: "Honda", model: "Civic" })).toMatchObject(
      { ok: true, status: "added", car: { name: "2024 Honda Civic" } },
    );
  });

  it("takes a year written as '19, and a model written without its hyphen", async () => {
    const { ctx } = await buyerRun(["I have a '19 Honda CRV"]);
    expect(await call(ctx, "add_car", { year: 2019, make: "Honda", model: "CR-V" })).toMatchObject({
      ok: true,
      car: { name: "2019 Honda CR-V" },
    });
  });

  it("refuses both ways at once, or neither, with no request", async () => {
    const { ctx } = await buyerRun([`2003 honda accord ${FAKE_VINS.accord}`]);
    for (const args of [
      { vin: FAKE_VINS.accord, year: 2003, make: "Honda", model: "Accord" },
      {},
      { year: 2003, make: "Honda" },
      { vin: "   " },
    ]) {
      expect(await call(ctx, "add_car", args), JSON.stringify(args)).toMatchObject({ ok: false });
    }
  });

  it("passes on the service's refusals, each saying nothing was added", async () => {
    const { h, ctx } = await buyerRun(
      [`vins: ${FAKE_VINS.noDetail} 1HGCM82633A004353 ${FAKE_VINS.rav4} ${FAKE_VINS.cx5}`],
      { CARS_MAX_FREE: "1" },
    );
    expect(await call(ctx, "add_car", { vin: FAKE_VINS.noDetail })).toMatchObject({
      status: "not_decoded",
    });
    expect(await call(ctx, "add_car", { vin: "1HGCM82633A004353" })).toMatchObject({
      status: "vin_invalid",
      problem: "check_digit",
    });
    h.ambaron.fakeVins?.failNext();
    expect(await call(ctx, "add_car", { vin: FAKE_VINS.rav4 })).toMatchObject({
      status: "lookup_unavailable",
    });
    expect(await call(ctx, "add_car", { vin: FAKE_VINS.rav4 })).toMatchObject({ status: "added" });
    // The same VIN from another text (the same text's second try finds the car it added).
    expect(
      await call({ ...ctx, eventId: randomUUID() }, "add_car", { vin: FAKE_VINS.rav4 }),
    ).toMatchObject({
      ok: true,
      status: "already_kept",
    });
    const full = await call(ctx, "add_car", { vin: FAKE_VINS.cx5 });
    expect(full).toMatchObject({ ok: false, status: "at_limit", limit: 1 });
    for (const output of [full]) {
      expect(String(output.error)).toContain("Nothing was added");
    }
  });

  it("says the cars cannot be reached when none are wired, and changes nothing", async () => {
    const { ctx } = await buyerRun([FAKE_VINS.accord], {}, { cars: undefined });
    for (const [name, args] of [
      ["add_car", { vin: FAKE_VINS.accord }],
      ["list_cars", {}],
      ["remove_car", { car_id: randomUUID() }],
    ] as const) {
      expect(await call(ctx, name, args), name).toMatchObject({ ok: false });
    }
  });

  it("adds a car once for one text: a second try of the same event finds the car it added", async () => {
    const { ctx } = await buyerRun([`my 2019 honda civic, and vin ${FAKE_VINS.accord}`], {
      CARS_MAX_FREE: "2",
    });
    const typed = { year: 2019, make: "Honda", model: "Civic" };
    const first = await call(ctx, "add_car", typed);
    expect(first).toMatchObject({ ok: true, status: "added" });
    // The run failed after the write and the event is tried again: the same car, nothing more.
    const again = await call(ctx, "add_car", { year: 2019, make: "HONDA", model: "civic" });
    expect(again).toMatchObject({ ok: true, status: "added", car: first.car });
    const byVin = await call(ctx, "add_car", { vin: FAKE_VINS.accord });
    expect(byVin).toMatchObject({ ok: true, status: "added" });
    // At the limit now, and a second try of each add still answers as its first did.
    expect(await call(ctx, "add_car", { vin: FAKE_VINS.accord })).toMatchObject({
      status: "added",
      car: byVin.car,
    });
    expect(await call(ctx, "add_car", typed)).toMatchObject({ status: "added", car: first.car });
    const listed = (await call(ctx, "list_cars", {})) as { cars: { name: string }[] };
    expect(listed.cars.map((car) => car.name).sort()).toEqual([
      "2003 Honda Accord EX-V6",
      "2019 Honda Civic",
    ]);
    // Another text that names the same car is another add: alike typed cars may be kept.
    const later = { ...ctx, eventId: randomUUID() };
    expect(await call(later, "add_car", typed)).toMatchObject({ ok: false, status: "at_limit" });
  });

  it("holds the buyer to the plan's own limit (Entitlements.carsMax)", async () => {
    const settings = { CARS_MAX_FREE: "1", CARS_MAX_OWNER_HOUSEHOLD: "3" };
    const words = [`${FAKE_VINS.accord} ${FAKE_VINS.rav4} ${FAKE_VINS.cx5} ${FAKE_VINS.model3}`];
    const free = await buyerRun(words, settings);
    expect(await call(free.ctx, "add_car", { vin: FAKE_VINS.accord })).toMatchObject({ ok: true });
    expect(await call(free.ctx, "add_car", { vin: FAKE_VINS.rav4 })).toMatchObject({
      ok: false,
      status: "at_limit",
      limit: 1,
    });
    const paying = await buyerRun(words, settings);
    await systemRun(paying.h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ plan: "owner_household" })
        .where(eq(customers.id, paying.ctx.scope.customerId)),
    );
    for (const vin of [FAKE_VINS.accord, FAKE_VINS.rav4, FAKE_VINS.cx5]) {
      expect(await call(paying.ctx, "add_car", { vin }), vin).toMatchObject({ status: "added" });
    }
    expect(await call(paying.ctx, "add_car", { vin: FAKE_VINS.model3 })).toMatchObject({
      ok: false,
      status: "at_limit",
      limit: 3,
    });
    expect(await call(paying.ctx, "list_cars", {})).toMatchObject({ limit: 3 });
  });
});

describe("remove_car and list_cars", () => {
  it("removes the buyer's own car by its id, and no one else's", async () => {
    const mine = await buyerRun([FAKE_VINS.accord]);
    const theirs = await buyerRun([FAKE_VINS.cx5]);
    await call(theirs.ctx, "add_car", { vin: FAKE_VINS.cx5 });
    const added = await call(mine.ctx, "add_car", { vin: FAKE_VINS.accord });
    const theirList = (await call(theirs.ctx, "list_cars", {})) as { cars: { car_id: string }[] };
    const theirCar = String(theirList.cars[0]?.car_id);
    expect(await call(mine.ctx, "remove_car", { car_id: theirCar })).toMatchObject({ ok: false });
    expect(await call(theirs.ctx, "list_cars", {})).toMatchObject({ cars: [{ car_id: theirCar }] });
    const myCar = String((added.car as { car_id: string }).car_id);
    expect(await call(mine.ctx, "remove_car", { car_id: myCar })).toMatchObject({
      ok: true,
      status: "removed",
      name: "2003 Honda Accord EX-V6",
    });
    expect(await call(mine.ctx, "list_cars", {})).toMatchObject({ cars: [] });
  });

  it("are offered to a buyer's own run alone", () => {
    for (const name of ["add_car", "remove_car", "list_cars"]) {
      expect(
        toolsFor("customer").map((tool) => tool.name),
        name,
      ).toContain(name);
      for (const trust of ["third_party", "system", "alert", "dealer"] as const) {
        expect(
          toolsFor(trust).map((tool) => tool.name),
          `${name} ${trust}`,
        ).not.toContain(name);
      }
    }
  });
});

describe("the buyer's own words", () => {
  it("are matched without regard to case, spaces or marks", () => {
    expect(inBuyersWords(["it's a CR V"], "cr-v")).toBe(true);
    expect(inBuyersWords(["1hg cm826 53a004353"], FAKE_VINS.accord)).toBe(true);
    expect(inBuyersWords(["honda"], "")).toBe(false);
    expect(inBuyersWords([], "Honda")).toBe(false);
    expect(yearInBuyersWords(["my 2019 civic"], 2019)).toBe(true);
    expect(yearInBuyersWords(["my ’19 civic"], 2019)).toBe(true);
    expect(yearInBuyersWords(["my 20190 civic"], 2019)).toBe(false);
    expect(yearInBuyersWords(["it has 19 inch wheels"], 2019)).toBe(false);
  });

  it("hold a make or model only as whole words of one message", () => {
    expect(nameInMessage("it's a CR V", "cr-v")).toBe(true);
    expect(nameInMessage("a rav 4", "RAV4")).toBe(true);
    expect(nameInMessage("my land rover", "Land Rover")).toBe(true);
    expect(nameInMessage("my Civic", "Civ")).toBe(false);
    expect(nameInMessage("two Toyotas", "Toyota")).toBe(false);
    expect(nameInMessage("honda", "")).toBe(false);
    expect(
      carInOneMessage(["I sold my 2019 Toyota", "My 2024 Honda Civic"], {
        year: 2019,
        make: "Honda",
        model: "Civic",
      }),
    ).toBe(false);
    expect(
      carInOneMessage(["my '19 honda cr-v"], { year: 2019, make: "Honda", model: "CRV" }),
    ).toBe(true);
  });
});
