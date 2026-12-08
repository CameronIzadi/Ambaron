// `npm run reaching` (docs/reaching.md, "The owner's command"), run on an in-process database: our
// texting numbers are added under TEXT_NUMBERS_MAX and retired, and a dealership's published number
// is recorded with where it is published. Nothing here reaches the network.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  REACHING_USAGE,
  REACHING_WORDS,
  reachingSettings,
  runReaching,
} from "../scripts/reaching-lib.js";
import { SettingsError } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { dealers } from "../src/db/schema/pass.js";
import { dealerPhones, dealerTextLines, textNumbers } from "../src/db/schema/reaching.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await systemRun(database.db, async (tx) => {
    await tx.delete(dealerTextLines);
    await tx.delete(textNumbers);
  });
});

function command(numbersMax = 49) {
  const lines: string[] = [];
  const errors: string[] = [];
  const run = (...argv: string[]) =>
    runReaching(argv, {
      db: database.db,
      numbersMax,
      out: (line) => lines.push(line),
      err: (line) => errors.push(line),
    });
  return { run, lines, errors };
}

async function aDealer(): Promise<string> {
  const [row] = await systemRun(database.db, (tx) =>
    tx
      .insert(dealers)
      .values({ provider: "stand-in", providerRef: randomUUID(), name: "Coral Way Honda" })
      .returning({ id: dealers.id }),
  );
  if (!row) {
    throw new Error("no dealer");
  }
  return row.id;
}

describe("our texting numbers", () => {
  it("adds a number, lists it, and answers a second add with no change", async () => {
    const c = command();
    expect(await c.run("add-number", "+13055550100")).toBe(0);
    expect(await c.run("add-number", "+13055550100")).toBe(0);
    expect(await c.run("numbers")).toBe(0);
    expect(c.lines).toEqual([
      REACHING_WORDS.added("+13055550100"),
      REACHING_WORDS.already("+13055550100"),
      "+13055550100  active",
    ]);
  });

  it("never adds past TEXT_NUMBERS_MAX, and a retired number frees a place", async () => {
    const c = command(2);
    expect(await c.run("add-number", "+13055550100")).toBe(0);
    expect(await c.run("add-number", "+13055550101")).toBe(0);
    expect(await c.run("add-number", "+13055550102")).toBe(1);
    expect(c.errors).toEqual([REACHING_WORDS.full(2)]);
    expect(await c.run("retire-number", "+13055550100")).toBe(0);
    expect(await c.run("add-number", "+13055550102")).toBe(0);
    // A retired number comes back as active only while there is room.
    expect(await c.run("add-number", "+13055550100")).toBe(1);
    const rows = await systemRun(database.db, (tx) => tx.select().from(textNumbers));
    expect(
      rows
        .filter((r) => r.status === "active")
        .map((r) => r.phone)
        .sort(),
    ).toEqual(["+13055550101", "+13055550102"]);
  });

  it("refuses a number that is not +1 and ten digits, and retires only an active one", async () => {
    const c = command();
    expect(await c.run("add-number", "3055550100")).toBe(2);
    expect(await c.run("add-number", "+13055550100x")).toBe(2);
    expect(await c.run("retire-number", "+13055550199")).toBe(1);
    expect(c.errors).toEqual([
      REACHING_WORDS.notE164,
      REACHING_WORDS.notE164,
      REACHING_WORDS.notOurs,
    ]);
  });

  it("says when there is no number yet, and prints the usage for anything else", async () => {
    const c = command();
    expect(await c.run("numbers")).toBe(0);
    expect(await c.run("buy-number")).toBe(2);
    expect(await c.run()).toBe(2);
    expect(c.lines).toEqual([REACHING_WORDS.noNumbers]);
    expect(c.errors).toEqual([REACHING_USAGE, REACHING_USAGE]);
  });
});

describe("a dealership's published number", () => {
  it("records it once, with its purpose, its page and whether it takes texts", async () => {
    const dealerId = await aDealer();
    const c = command();
    const args = [
      "add-phone",
      dealerId,
      "+13055550177",
      "--purpose",
      "sales",
      "--source",
      "https://coralwayhonda.example/contact",
      "--texts",
    ];
    expect(await c.run(...args)).toBe(0);
    expect(await c.run(...args)).toBe(0);
    expect(c.lines).toEqual([
      REACHING_WORDS.phoneAdded("+13055550177"),
      REACHING_WORDS.phoneAlready("+13055550177"),
    ]);
    const rows = await systemRun(database.db, (tx) =>
      tx.select().from(dealerPhones).where(eq(dealerPhones.dealerId, dealerId)),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      phone: "+13055550177",
      purpose: "sales",
      source: "owner",
      sourceUrl: "https://coralwayhonda.example/contact",
      takesTexts: true,
    });
  });

  it("refuses a number with no https page, a wrong purpose or a dealer not on the list", async () => {
    const dealerId = await aDealer();
    const c = command();
    const base = ["add-phone", dealerId, "+13055550178"];
    expect(await c.run(...base, "--purpose", "sales")).toBe(2);
    expect(await c.run(...base, "--purpose", "sales", "--source", "http://x.example/")).toBe(2);
    expect(await c.run(...base, "--purpose", "cell", "--source", "https://x.example/")).toBe(2);
    expect(
      await c.run(
        "add-phone",
        randomUUID(),
        "+13055550178",
        "--purpose",
        "main",
        "--source",
        "https://x.example/",
      ),
    ).toBe(1);
    expect(await c.run("add-phone", "not-an-id", "+13055550178")).toBe(2);
    expect(c.errors).toEqual([
      REACHING_WORDS.badSource,
      REACHING_WORDS.badSource,
      REACHING_WORDS.badPurpose,
      REACHING_WORDS.notADealer,
      REACHING_WORDS.notADealer,
    ]);
    const rows = await systemRun(database.db, (tx) =>
      tx.select().from(dealerPhones).where(eq(dealerPhones.phone, "+13055550178")),
    );
    expect(rows).toHaveLength(0);
  });
});

describe("its settings", () => {
  it("reads TEXT_NUMBERS_MAX from 1 to 49, 49 when unset, and refuses production with no database", () => {
    expect(reachingSettings({}).TEXT_NUMBERS_MAX).toBe(49);
    expect(reachingSettings({ TEXT_NUMBERS_MAX: "3" }).TEXT_NUMBERS_MAX).toBe(3);
    expect(() => reachingSettings({ TEXT_NUMBERS_MAX: "50" })).toThrow(SettingsError);
    expect(() => reachingSettings({ AMBARON_ENV: "production" })).toThrow(SettingsError);
  });
});
