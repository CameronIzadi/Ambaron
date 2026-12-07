// The free check's rows (docs/check.md, "What is kept" and "Limits"): src/check/store.ts.

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  beginAttempt,
  type CheckResult,
  type CheckStoreSettings,
  checkById,
  checkByShareToken,
  demandCounts,
  keptOf,
  READ_RESERVE_MICROS,
  recordDemand,
  saveCheck,
  settleAttempt,
  shareCheck,
  sweepChecks,
} from "../src/check/store.js";
import type { CarQuoteReading, MoneyField, TextField } from "../src/check/types.js";
import { checkAttempts, checkDemand, checkLinesKept, checks } from "../src/db/schema/check.js";
import { freshDatabase, type TestDatabase } from "./helpers.js";

const SETTINGS: CheckStoreSettings = {
  CHECK_PER_ADDRESS_10MIN: 2,
  CHECK_PER_ADDRESS_DAY: 3,
  CHECK_DAILY_MAX: 5,
  CHECK_DAILY_SPEND_MICROS: 10_000_000,
  CHECK_KEEP_DAYS: 30,
  CHECK_LINES_KEEP_DAYS: 365,
};

const NOW = new Date("2026-12-06T15:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const at = (ms: number) => new Date(NOW.getTime() + ms);

const none: MoneyField = {
  state: "not_on_document",
  printed: null,
  amountCents: null,
  label: null,
  page: null,
};
const money = (cents: number, label: string): MoneyField => ({
  state: "read",
  printed: `$${(cents / 100).toFixed(2)}`,
  amountCents: cents,
  label,
  page: 1,
});
const text = (value: string | null): TextField =>
  value === null
    ? { state: "not_on_document", value: null, page: null }
    : { state: "read", value, page: 1 };

/** A short car quote with a doc fee, one add-on, a total and a whole VIN as the reader gives it. */
function quote(): CarQuoteReading {
  return {
    documentType: "dealer_quote",
    pagesReceived: 1,
    legibility: "clear",
    wholeDocument: true,
    textAddressedToReader: false,
    dealer: { name: text("Made Up Motors"), city: text("Tampa"), state: text("FL") },
    vehicle: {
      year: text("2024"),
      make: text("Honda"),
      model: text("CR-V"),
      trim: text("EX"),
      condition: "new",
      vin: text("2HKRS4H75RH123456"),
      odometer: { state: "not_on_document", printed: null, milli: null, page: null },
    },
    price: [{ ...money(3_200_000, "Selling price"), category: "selling_price" }],
    fees: [{ ...money(99_900, "Doc fee"), category: "doc_fee" }],
    addOns: [{ ...money(49_500, "Paint protection"), category: "paint_protection" }],
    tradeIn: { allowance: none, payoff: none, net: none },
    government: [],
    subtotal: none,
    total: money(3_349_400, "Total"),
    balanceDue: none,
    finance: {
      downPayment: none,
      amountFinanced: none,
      apr: { state: "not_on_document", printed: null, basisPoints: null, page: null },
      termMonths: { state: "not_on_document", printed: null, milli: null, page: null },
      monthlyPayment: none,
      financeCharge: none,
      totalOfPayments: none,
    },
  };
}

function result(): Extract<CheckResult, { kind: "car_quote" }> {
  return {
    kind: "car_quote",
    documentType: "dealer_quote",
    reading: quote(),
    findings: [],
    checkedAt: NOW.toISOString(),
  };
}

let database: TestDatabase;

beforeAll(async () => {
  database = await freshDatabase();
});

afterAll(async () => {
  await database.close();
});

async function clear(): Promise<void> {
  await database.db.delete(checkDemand);
  await database.db.delete(checks);
  await database.db.delete(checkAttempts);
  await database.db.delete(checkLinesKept);
}

describe("the limits", () => {
  it("counts an address in ten minutes and in a day, and everyone in a day", async () => {
    await clear();
    const begin = (addressHash: string | undefined, now: Date) =>
      beginAttempt(database.db, { addressHash, now, settings: SETTINGS });
    expect((await begin("a", NOW)).ok).toBe(true);
    expect((await begin("a", at(MINUTE))).ok).toBe(true);
    // Two in ten minutes is the limit here.
    expect(await begin("a", at(2 * MINUTE))).toEqual({ ok: false, reached: "address" });
    // Past ten minutes the day's limit of three still has room for one.
    expect((await begin("a", at(11 * MINUTE))).ok).toBe(true);
    expect(await begin("a", at(30 * MINUTE))).toEqual({ ok: false, reached: "address" });
    // Another address is counted on its own, and an unread address only in all.
    expect((await begin("b", at(31 * MINUTE))).ok).toBe(true);
    expect((await begin(undefined, at(32 * MINUTE))).ok).toBe(true);
    // Five in all is everyone's limit.
    expect(await begin("c", at(33 * MINUTE))).toEqual({ ok: false, reached: "everyone" });
    // A day later there is room again.
    expect((await begin("a", at(DAY + 40 * MINUTE))).ok).toBe(true);
  });

  it("holds everyone back once the day's spend is used, and a failed read still counts", async () => {
    await clear();
    const first = await beginAttempt(database.db, {
      addressHash: "a",
      now: NOW,
      settings: SETTINGS,
    });
    if (!first.ok) throw new Error("expected room");
    await settleAttempt(database.db, {
      attemptId: first.attemptId,
      outcome: "failed",
      costMicros: 10_000_000,
    });
    expect(
      await beginAttempt(database.db, { addressHash: "b", now: at(MINUTE), settings: SETTINGS }),
    ).toEqual({ ok: false, reached: "everyone" });
  });

  it("settles an attempt once, and never with a negative cost", async () => {
    await clear();
    const begun = await beginAttempt(database.db, {
      addressHash: "a",
      now: NOW,
      settings: SETTINGS,
    });
    if (!begun.ok) throw new Error("expected room");
    await settleAttempt(database.db, {
      attemptId: begun.attemptId,
      outcome: "read",
      costMicros: -5,
    });
    await settleAttempt(database.db, {
      attemptId: begun.attemptId,
      outcome: "failed",
      costMicros: 900,
    });
    const rows = await database.db.select().from(checkAttempts);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe("read");
    expect(rows[0]?.costMicros).toBe(0);
  });

  it("holds a read's reserve while it is in flight, and keeps it when the cost is unknown", async () => {
    await clear();
    const settings = { ...SETTINGS, CHECK_DAILY_SPEND_MICROS: 2 * READ_RESERVE_MICROS };
    const first = await beginAttempt(database.db, { addressHash: "a", now: NOW, settings });
    const second = await beginAttempt(database.db, { addressHash: "b", now: NOW, settings });
    if (!first.ok || !second.ok) throw new Error("expected room for two reserves");
    // Two reads in flight hold the whole day's spend: a third waits, though nothing is settled.
    expect(await beginAttempt(database.db, { addressHash: "c", now: NOW, settings })).toEqual({
      ok: false,
      reached: "everyone",
    });
    // A read that cost little gives back the rest; one whose cost is unknown keeps its reserve.
    await settleAttempt(database.db, {
      attemptId: first.attemptId,
      outcome: "read",
      costMicros: 1_000,
    });
    await settleAttempt(database.db, {
      attemptId: second.attemptId,
      outcome: "failed",
      costMicros: null,
    });
    const rows = await database.db.select().from(checkAttempts);
    expect(rows.map((row) => row.costMicros).sort((x, y) => x - y)).toEqual([
      1_000,
      READ_RESERVE_MICROS,
    ]);
    expect((await beginAttempt(database.db, { addressHash: "c", now: NOW, settings })).ok).toBe(
      false,
    );
  });

  it("lets only one of two requests at once take the last place", async () => {
    await clear();
    const settings = { ...SETTINGS, CHECK_DAILY_MAX: 1 };
    const both = await Promise.all([
      beginAttempt(database.db, { addressHash: "a", now: NOW, settings }),
      beginAttempt(database.db, { addressHash: "b", now: NOW, settings }),
    ]);
    expect(both.filter((answer) => answer.ok)).toHaveLength(1);
  });
});

describe("a stored check", () => {
  it("is found by its id until it expires, with its state", async () => {
    await clear();
    const saved = await saveCheck(database.db, { result: result(), now: NOW, settings: SETTINGS });
    expect(saved.state).toBe("FL");
    expect(saved.expiresAt).toEqual(at(30 * DAY));
    const found = await checkById(database.db, saved.id, at(DAY));
    expect(found?.result).toEqual(result());
    expect(await checkById(database.db, saved.id, at(31 * DAY))).toBeUndefined();
    expect(await checkById(database.db, "not-a-uuid", NOW)).toBeUndefined();
  });

  it("is shared by one token, the same for every press, and found by it", async () => {
    await clear();
    const saved = await saveCheck(database.db, { result: result(), now: NOW, settings: SETTINGS });
    const token = await shareCheck(database.db, saved.id, NOW);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await shareCheck(database.db, saved.id, at(MINUTE))).toBe(token);
    expect((await checkByShareToken(database.db, token ?? "", NOW))?.id).toBe(saved.id);
    expect(await checkByShareToken(database.db, token ?? "", at(31 * DAY))).toBeUndefined();
    expect(await checkByShareToken(database.db, "short", NOW)).toBeUndefined();
    expect(await shareCheck(database.db, saved.id, at(31 * DAY))).toBeUndefined();
  });

  it("keeps its line items with no link to it, and no more than eleven characters of the VIN", async () => {
    await clear();
    await saveCheck(database.db, { result: result(), now: NOW, settings: SETTINGS });
    const [kept] = await database.db.select().from(checkLinesKept);
    expect(kept?.vinPrefix).toBe("2HKRS4H75RH");
    expect(kept?.state).toBe("FL");
    expect(kept?.vehicleYear).toBe(2024);
    expect(kept?.lines).toEqual([
      {
        section: "price",
        category: "selling_price",
        label: "Selling price",
        amountCents: 3_200_000,
      },
      { section: "fee", category: "doc_fee", label: "Doc fee", amountCents: 99_900 },
      {
        section: "add_on",
        category: "paint_protection",
        label: "Paint protection",
        amountCents: 49_500,
      },
      { section: "total", category: "total", label: "Total", amountCents: 3_349_400 },
    ]);
    expect(Object.keys(kept ?? {})).not.toContain("checkId");
    // Kept at the day's start, never at the result's own instant.
    expect(kept?.createdAt.toISOString()).toBe("2026-12-06T00:00:00.000Z");
  });

  it("is refused by the database with a whole VIN in the kept lines", async () => {
    await expect(
      database.db.execute(
        sql`insert into check_lines_kept (kind, vin_prefix, lines) values ('car_quote', '2HKRS4H75RH123456', '[]'::jsonb)`,
      ),
    ).rejects.toThrow();
  });

  it("keeps no VIN prefix when no VIN was read, and no year that is not one", () => {
    const reading = quote();
    reading.vehicle.vin = text(null);
    reading.vehicle.year = text("24");
    const kept = keptOf({ ...result(), reading });
    expect(kept.vinPrefix).toBeNull();
    expect(kept.vehicleYear).toBeNull();
  });
});

describe("the presses of get me other quotes", () => {
  it("are counted by kind with the total's band, and only on a live check", async () => {
    await clear();
    const saved = await saveCheck(database.db, { result: result(), now: NOW, settings: SETTINGS });
    expect(await recordDemand(database.db, saved.id, at(MINUTE))).toBe(true);
    expect(await recordDemand(database.db, saved.id, at(2 * MINUTE))).toBe(true);
    expect(await recordDemand(database.db, saved.id, at(31 * DAY))).toBe(false);
    const rows = await database.db.select().from(checkDemand);
    expect(rows.map((row) => row.totalBandCents)).toEqual([3_340_000, 3_340_000]);
    // A press names no check, and its time is only the day's start: it cannot be tied to a result.
    expect(rows.every((row) => row.checkId === null)).toBe(true);
    expect(rows.every((row) => row.createdAt.toISOString() === "2026-12-06T00:00:00.000Z")).toBe(
      true,
    );
    expect(await demandCounts(database.db)).toEqual({ car_quote: 2, repair: 0 });
  });
});

describe("the sweep", () => {
  it("deletes expired checks, old attempts and old kept lines, and keeps a press's count", async () => {
    await clear();
    const saved = await saveCheck(database.db, { result: result(), now: NOW, settings: SETTINGS });
    await recordDemand(database.db, saved.id, NOW);
    await beginAttempt(database.db, { addressHash: "a", now: NOW, settings: SETTINGS });
    expect(await sweepChecks(database.db, at(DAY), SETTINGS)).toEqual({
      checks: 0,
      attempts: 0,
      lines: 0,
    });
    expect(await sweepChecks(database.db, at(31 * DAY), SETTINGS)).toEqual({
      checks: 1,
      attempts: 1,
      lines: 0,
    });
    expect(await sweepChecks(database.db, at(366 * DAY), SETTINGS)).toEqual({
      checks: 0,
      attempts: 0,
      lines: 1,
    });
    const [press] = await database.db.select().from(checkDemand);
    expect(press?.checkId).toBeNull();
    expect(press?.kind).toBe("car_quote");
  });
});
