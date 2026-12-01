// The Buying Pass waitlist's sweep with two connections at once (docs/pass-waitlist.md, "How long
// a row is kept"): a sweep never waits on a row another transaction holds, so it can never be one
// half of a deadlock with a leave or a buyer's deletion. Only a real Postgres server can show it:
// PGlite has one connection, so there every transaction already waits for the one before. Skipped
// unless TEST_DATABASE_URL names a server (freshDatabase in helpers.ts).

import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { sweepPassWaitlist } from "../src/billing/pass-waitlist.js";
import type { Database } from "../src/db/client.js";
import { passWaitlist } from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase } from "./helpers.js";

const onServer = Boolean(process.env.TEST_DATABASE_URL);

const opened: Database[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((database) => database.close()));
});

const DAY_MS = 24 * 60 * 60_000;

/** What a sweep that waited on the held row would come to: it never finishes on its own. */
const WAITED = "the sweep waited on a row another connection holds";

describe.skipIf(!onServer)("the Buying Pass waitlist's sweep on a real Postgres server", () => {
  it("finishes without waiting while another connection holds an expired row, leaves that row, and takes it at the next pass", async () => {
    const database = await freshDatabase();
    opened.push(database);
    const now = new Date("2026-12-01T15:00:00Z");
    const old = new Date(now.getTime() - 800 * DAY_MS);
    const row = (name: string, createdAt: Date) => ({
      email: `${name}@example.org`,
      emailKey: `${name}@example.org`,
      state: "GA",
      createdAt,
    });
    const [held, free, fresh] = await systemRun(database.db, (tx) =>
      tx
        .insert(passWaitlist)
        .values([row("held", old), row("free", old), row("fresh", now)])
        .returning({ id: passWaitlist.id }),
    );
    if (!held || !free || !fresh) {
      throw new Error("the rows were not stored");
    }

    // Another connection locks the one expired row, as a leave or a buyer's deletion would, and
    // keeps it until the sweep has answered.
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = systemRun(database.db, async (tx) => {
      await tx.select().from(passWaitlist).where(eq(passWaitlist.id, held.id)).for("update");
      locked();
      await released;
    });
    await lockTaken;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(WAITED), 10_000);
    });
    try {
      const swept = await Promise.race([
        sweepPassWaitlist(database.db, { now, keepDays: 730 }),
        waited,
      ]);
      expect(swept).toBe(1);
    } finally {
      clearTimeout(timer);
      release();
      await holder;
    }

    const left = async () =>
      (
        await systemRun(database.db, (tx) =>
          tx.select({ id: passWaitlist.id }).from(passWaitlist).orderBy(passWaitlist.email),
        )
      ).map((one) => one.id);
    expect((await left()).sort()).toEqual([fresh.id, held.id].sort());
    // The row it skipped is still expired, so the next pass takes it.
    expect(await sweepPassWaitlist(database.db, { now, keepDays: 730 })).toBe(1);
    expect(await left()).toEqual([fresh.id]);
  });
});
