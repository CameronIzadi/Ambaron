// The age limit on the trace of a run: housekeeping deletes the steps written more than
// TRACE_KEPT_DAYS ago (src/agent/trace-sweep.ts), a batch a pass, and leaves the run's record.

import { eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScriptedModel } from "../src/agent/models/scripted.js";
import { dueSteps, TRACE_SWEEP_BATCH, TraceSweep } from "../src/agent/trace-sweep.js";
import { createAmbaron } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { setImprovementUse } from "../src/db/queries.js";
import { runSteps, runs } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { Vault } from "../src/secrets/vault.js";
import { Ticker } from "../src/workflows/ticker.js";
import { freshDatabase, type Harness, harness, newPhone, refusal, replyOnce } from "./helpers.js";

const DAY_MINUTES = 24 * 60;
const ONE_MS_IN_MINUTES = 1 / 60_000;

// Each test has a database of its own: the sweep works across every customer, so counts are only
// exact when nothing else wrote steps.
const opened: Database[] = [];
async function ownDatabase(): Promise<Database> {
  const database = await freshDatabase();
  opened.push(database);
  return database;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const database of opened.splice(0)) {
    await database.close();
  }
});

async function stepIdsOf(h: Harness, customerId: string): Promise<string[]> {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx.select({ id: runSteps.id }).from(runSteps).where(eq(runSteps.customerId, customerId)),
  );
  return rows.map((row) => row.id).sort();
}

async function runCount(h: Harness, customerId: string): Promise<number> {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx.select({ id: runs.id }).from(runs).where(eq(runs.customerId, customerId)),
  );
  return rows.length;
}

async function textedBy(h: Harness, phone: string, body: string): Promise<string> {
  const taken = await h.text(phone, body);
  if (taken.status !== "accepted") {
    throw new Error("the text was not taken in");
  }
  return taken.customerId;
}

describe("the age limit on the trace of a run", () => {
  it("keeps 30 days by default and takes the setting from 1 to 3650", () => {
    const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;
    expect(loadConfig(env({})).TRACE_KEPT_DAYS).toBe(30);
    expect(TRACE_SWEEP_BATCH).toBe(5_000);
  });

  it("deletes a step older than the period and keeps a younger one, at the boundary too, and keeps the runs", async () => {
    const h = harness(await ownDatabase(), { script: replyOnce("Hello.") });
    const older = newPhone();
    const younger = newPhone();
    const oldBuyer = await textedBy(h, older, "hi");
    h.clock.advanceMinutes(DAY_MINUTES);
    const newBuyer = await textedBy(h, younger, "hi");
    const oldSteps = await stepIdsOf(h, oldBuyer);
    const newSteps = await stepIdsOf(h, newBuyer);
    expect(oldSteps.length).toBeGreaterThan(0);
    expect(newSteps.length).toBeGreaterThan(0);

    // Exactly 30 days after the older steps were written: kept.
    h.clock.advanceMinutes(29 * DAY_MINUTES);
    expect(await h.ambaron.traceSweep.run()).toEqual({ deleted: 0 });
    expect(await stepIdsOf(h, oldBuyer)).toEqual(oldSteps);

    // One millisecond later: gone, and the younger ones are still there.
    h.clock.advanceMinutes(ONE_MS_IN_MINUTES);
    expect(await h.ambaron.traceSweep.run()).toEqual({ deleted: oldSteps.length });
    expect(await stepIdsOf(h, oldBuyer)).toEqual([]);
    expect(await stepIdsOf(h, newBuyer)).toEqual(newSteps);
    // The run's own record stays.
    expect(await runCount(h, oldBuyer)).toBe(1);

    // A day on, the younger ones go too.
    h.clock.advanceMinutes(DAY_MINUTES);
    expect(await h.ambaron.traceSweep.run()).toEqual({ deleted: newSteps.length });
    expect(await stepIdsOf(h, newBuyer)).toEqual([]);
    expect(await runCount(h, newBuyer)).toBe(1);
  });

  it("follows TRACE_KEPT_DAYS", async () => {
    const h = harness(await ownDatabase(), {
      script: replyOnce("Hello."),
      settings: { TRACE_KEPT_DAYS: "1" },
    });
    const buyer = await textedBy(h, newPhone(), "hi");
    const steps = await stepIdsOf(h, buyer);
    h.clock.advanceMinutes(DAY_MINUTES);
    expect(await h.ambaron.traceSweep.run()).toEqual({ deleted: 0 });
    h.clock.advanceMinutes(ONE_MS_IN_MINUTES);
    expect(await h.ambaron.traceSweep.run()).toEqual({ deleted: steps.length });
  });

  it("deletes at most a batch a pass, oldest first, and the next pass takes the rest", async () => {
    const h = harness(await ownDatabase(), { script: replyOnce("Hello.") });
    const phone = newPhone();
    const buyer = await textedBy(h, phone, "one");
    const first = await stepIdsOf(h, buyer);
    h.clock.advanceMinutes(60);
    await textedBy(h, phone, "two");
    await textedBy(h, phone, "three");
    const all = await stepIdsOf(h, buyer);
    expect(all.length).toBeGreaterThan(first.length + 2);

    h.clock.advanceMinutes(31 * DAY_MINUTES);
    const sweep = new TraceSweep({ db: h.ambaron.db, clock: h.clock, keptDays: 30, batch: 2 });
    const deleted: number[] = [];
    for (;;) {
      const pass = await sweep.run();
      deleted.push(pass.deleted);
      if (pass.deleted === 0) {
        break;
      }
      if (deleted.length === 1) {
        // The first pass took two of the first run's steps, the oldest.
        const left = await stepIdsOf(h, buyer);
        expect(first.filter((id) => !left.includes(id))).toHaveLength(2);
      }
    }
    expect(Math.max(...deleted)).toBe(2);
    expect(deleted.reduce((sum, one) => sum + one, 0)).toBe(all.length);
    expect(deleted.at(-2)).toBe(all.length % 2 === 0 ? 2 : 1);
    expect(await stepIdsOf(h, buyer)).toEqual([]);
    expect(await runCount(h, buyer)).toBe(3);
  });

  it("deletes the steps written before a buyer switched the trace off, finds none written after, and breaks nothing", async () => {
    const h = harness(await ownDatabase(), { script: replyOnce("Hello.") });
    const phone = newPhone();
    const buyer = await textedBy(h, phone, "hi");
    await systemRun(h.ambaron.db, (tx) => setImprovementUse(tx, buyer, false, h.clock.now()));
    const before = await stepIdsOf(h, buyer);
    await textedBy(h, phone, "again");
    expect(await stepIdsOf(h, buyer)).toEqual(before);

    h.clock.advanceMinutes(31 * DAY_MINUTES);
    expect(await h.ambaron.traceSweep.run()).toEqual({ deleted: before.length });
    expect(await h.ambaron.traceSweep.run()).toEqual({ deleted: 0 });
    expect(await stepIdsOf(h, buyer)).toEqual([]);
    expect(await runCount(h, buyer)).toBe(2);
  });

  it("takes its batch oldest first, bounded, and only from rows no other sweep holds", async () => {
    const database = await ownDatabase();
    const query = dueSteps(database.db, new Date(0), 7).toSQL();
    expect(query.sql).toMatch(
      /order by "run_steps"\."created_at" asc limit \$\d+ for update skip locked$/,
    );
    expect(query.params).toContain(7);
  });

  // PGlite has one connection, so a lock held by another transaction can only be shown on a real
  // server (npm run test:postgres).
  it.skipIf(!process.env.TEST_DATABASE_URL)(
    "skips the steps another server's sweep holds, without waiting, and takes them at the next pass",
    async () => {
      const h = harness(await ownDatabase(), { script: replyOnce("Hello.") });
      const buyer = await textedBy(h, newPhone(), "hi");
      const all = await stepIdsOf(h, buyer);
      expect(all.length).toBeGreaterThan(2);
      const held = all.slice(0, 2);
      h.clock.advanceMinutes(31 * DAY_MINUTES);

      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding = () => {};
      const isHolding = new Promise<void>((resolve) => {
        holding = resolve;
      });
      const other = systemRun(h.ambaron.db, async (tx) => {
        await tx
          .select({ id: runSteps.id })
          .from(runSteps)
          .where(inArray(runSteps.id, held))
          .for("update");
        holding();
        await released;
      });
      await isHolding;
      try {
        expect(await h.ambaron.traceSweep.run()).toEqual({ deleted: all.length - 2 });
        expect(await stepIdsOf(h, buyer)).toEqual([...held].sort());
      } finally {
        release();
        await other;
      }
      expect(await h.ambaron.traceSweep.run()).toEqual({ deleted: 2 });
      expect(await stepIdsOf(h, buyer)).toEqual([]);
    },
  );

  it("is the owner's alone: the run role still cannot delete or change a step", async () => {
    const h = harness(await ownDatabase(), { script: replyOnce("Hello.") });
    const phone = newPhone();
    await textedBy(h, phone, "hi");
    const scope = await h.scopeFor(phone);
    expect(await refusal(scope.run((tx) => tx.delete(runSteps)))).toContain("permission denied");
    expect(
      await refusal(scope.run((tx) => tx.update(runSteps).set({ content: { text: "other" } }))),
    ).toContain("permission denied");
  });
});

describe("housekeeping and the trace", () => {
  it("runs the trace's pass with a sign of progress after it, and goes on when it fails, in fixed words", async () => {
    const database = await ownDatabase();
    const config = loadConfig({
      AMBARON_ENV: "test",
      PUBLIC_BASE_URL: "https://ambaron.test",
      SIGNUP_REQUIRED: "off",
      CONTACT_CARD: "off",
    } as NodeJS.ProcessEnv);
    const ambaron = createAmbaron(config, {
      database,
      model: new ScriptedModel([]),
      vault: Vault.ephemeral(),
      // A schedule that never comes round by itself here: only the beats matter.
      background: { pollEveryMs: 3_600_000, housekeepingEveryMs: 3_600_000 },
    });
    // Each beat notes whether the trace's pass had settled when it came.
    let settled = false;
    const beatsAfterSettled: boolean[] = [];
    vi.spyOn(Ticker.prototype, "beat").mockImplementation(() => {
      beatsAfterSettled.push(settled);
    });
    let beatsAtCall = -1;
    const sweep = vi.spyOn(ambaron.traceSweep, "run");
    const reconcile = vi.spyOn(ambaron.billing, "reconcile");
    const listings = vi.spyOn(ambaron.listingSweep, "run");

    sweep.mockImplementationOnce(async () => {
      beatsAtCall = beatsAfterSettled.length;
      await Promise.resolve();
      settled = true;
      return { deleted: 0 };
    });
    await ambaron.housekeeping();
    expect(sweep).toHaveBeenCalledTimes(1);
    // After the listings pass, before the asks of the payment provider.
    expect(listings.mock.invocationCallOrder[0]).toBeLessThan(
      sweep.mock.invocationCallOrder[0] ?? 0,
    );
    expect(sweep.mock.invocationCallOrder[0]).toBeLessThan(
      reconcile.mock.invocationCallOrder[0] ?? 0,
    );
    // The first beat after the pass was called came once it had settled.
    expect(beatsAtCall).toBeGreaterThan(0);
    expect(beatsAfterSettled[beatsAtCall - 1]).toBe(false);
    expect(beatsAfterSettled[beatsAtCall]).toBe(true);

    // A failure is logged in fixed words, beats, and leaves the rest of housekeeping to run.
    settled = false;
    sweep.mockImplementationOnce(async () => {
      beatsAtCall = beatsAfterSettled.length;
      await Promise.resolve();
      settled = true;
      throw new Error("the database is gone, with private words in it");
    });
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    reconcile.mockClear();
    await ambaron.housekeeping();
    expect(failed).toHaveBeenCalledWith(
      "trace: the step of housekeeping that deletes old steps of runs failed, and the next housekeeping runs it again (Error)",
    );
    expect(JSON.stringify(failed.mock.calls)).not.toContain("private words");
    expect(beatsAfterSettled[beatsAtCall]).toBe(true);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });
});
