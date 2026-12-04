// The Buying Pass's waitlist from the website (docs/pass-waitlist.md): the table's rights and
// values, joining and leaving, the limits, whether the pass is open in a state, the buyer's own
// states, and housekeeping's sweep. Every address here is invented.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SIGNUPS_IN_ALL, SIGNUPS_PER_ADDRESS } from "../src/account/service.js";
import { US_STATES } from "../src/account/waitlist.js";
import {
  joinPassWaitlist,
  leavePassWaitlist,
  NOTIFIED_KEEP_DAYS,
  passOpenIn,
  passWaitlistCounts,
  passWaitlistOf,
  sweepPassWaitlist,
  type WaitlistPerson,
} from "../src/billing/pass-waitlist.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { passWaitlist } from "../src/db/schema/pass.js";
import { customers } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { freshDatabase, harness, refusal } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const DAY_MS = 24 * 60 * 60_000;
const OFF = { PASS_SALES: "off" as const };
const ON = { PASS_SALES: "on" as const };

let counter = 0;
/** An address no other test uses. */
function address(name: string): string {
  counter += 1;
  return `${name}.${counter}@example.org`;
}

/** A hash as the limits count by: any text unique to the test. */
function networkHash(): string {
  counter += 1;
  return `hash-${counter}`;
}

async function newCustomer(): Promise<string> {
  const [row] = await systemRun(database.db, (tx) =>
    tx.insert(customers).values({}).returning({ id: customers.id }),
  );
  return row?.id ?? "";
}

function join(
  who: WaitlistPerson,
  state: unknown,
  options: { addressHash?: string; now?: Date; settings?: typeof OFF | typeof ON } = {},
) {
  return joinPassWaitlist(database.db, {
    who,
    state,
    addressHash: options.addressHash,
    now: options.now ?? new Date(),
    settings: options.settings ?? OFF,
  });
}

async function rowsFor(where: { customerId: string } | { emailKey: string }) {
  return systemRun(database.db, (tx) =>
    tx
      .select()
      .from(passWaitlist)
      .where(
        "customerId" in where
          ? eq(passWaitlist.customerId, where.customerId)
          : eq(passWaitlist.emailKey, where.emailKey),
      )
      .orderBy(passWaitlist.state),
  );
}

describe("the table", () => {
  it("is closed to every run: a buyer's own run can neither read nor write a row, its own included", async () => {
    const customerId = await newCustomer();
    expect(await join({ customerId }, "GA")).toBe("joined");
    const scope = customerScope(database.db, customerId);
    const mine = eq(passWaitlist.customerId, customerId);
    const attempts = [
      () => scope.run((tx) => tx.select().from(passWaitlist).where(mine)),
      () => scope.run((tx) => tx.insert(passWaitlist).values({ customerId, state: "OH" })),
      () => scope.run((tx) => tx.update(passWaitlist).set({ state: "OH" }).where(mine)),
      () => scope.run((tx) => tx.delete(passWaitlist).where(mine)),
    ];
    for (const attempt of attempts) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
    expect((await rowsFor({ customerId })).map((row) => row.state)).toEqual(["GA"]);
  });

  it("holds a row to a buyer or an address, its key to the address in lower case, and its state to two capital letters", async () => {
    const customerId = await newCustomer();
    const bad = [
      { customerId, email: "both@example.org", emailKey: "both@example.org", state: "GA" },
      { email: "Key@Example.org", emailKey: "Key@Example.org", state: "GA" },
      { email: "no.key@example.org", state: "GA" },
      { customerId, emailKey: "lonely@example.org", state: "GA" },
      { customerId, state: "ga" },
      { customerId, state: "GEO" },
    ];
    for (const values of bad) {
      expect(
        await refusal(systemRun(database.db, (tx) => tx.insert(passWaitlist).values(values))),
        JSON.stringify(values),
      ).toContain("pass_waitlist_values_check");
    }
  });

  it("goes with the buyer's customers row", async () => {
    const customerId = await newCustomer();
    await join({ customerId }, "GA");
    await join({ customerId }, "TX");
    await systemRun(database.db, (tx) => tx.delete(customers).where(eq(customers.id, customerId)));
    expect(await rowsFor({ customerId })).toEqual([]);
  });
});

describe("joining", () => {
  it("puts a visitor's address on the list for a state, as cleaned, unproved and not yet told", async () => {
    const email = address("Rosa.Visitor");
    const hash = networkHash();
    const now = new Date("2026-12-01T15:00:00Z");
    expect(await join({ email: `  ${email}  ` }, "CA", { addressHash: hash, now })).toBe("joined");
    const rows = await rowsFor({ emailKey: email.toLowerCase() });
    expect(rows).toEqual([
      expect.objectContaining({
        customerId: null,
        email,
        emailKey: email.toLowerCase(),
        state: "CA",
        addressHash: hash,
        createdAt: now,
        confirmedAt: null,
        notifiedAt: null,
      }),
    ]);
  });

  it("answers a visitor's repeat the same and keeps it as a row of its own, in any case", async () => {
    const email = address("lee");
    expect(await join({ email }, "NJ")).toBe("joined");
    // The same address in another case is the same address, found by the one key.
    expect(await join({ email: email.toUpperCase() }, "NJ")).toBe("joined");
    expect(await join({ email }, "NJ")).toBe("joined");
    const rows = await rowsFor({ emailKey: email });
    expect(rows.map((row) => [row.state, row.emailKey])).toEqual([
      ["NJ", email],
      ["NJ", email],
      ["NJ", email],
    ]);
    expect(await join({ email }, "NY")).toBe("joined");
    expect((await rowsFor({ emailKey: email })).map((row) => row.state)).toEqual([
      "NJ",
      "NJ",
      "NJ",
      "NY",
    ]);
  });

  it("lets a second visitor change nothing of the first one's row", async () => {
    const email = address("first");
    const firstHash = networkHash();
    const at = new Date("2026-11-20T10:00:00Z");
    await join({ email }, "WA", { addressHash: firstHash, now: at });
    await join({ email: email.toUpperCase() }, "WA", { addressHash: networkHash() });
    const rows = await rowsFor({ emailKey: email });
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(
      expect.objectContaining({ email, addressHash: firstHash, createdAt: at }),
    );
  });

  it("puts a signed-in buyer on the list by their customer id, with no address", async () => {
    const customerId = await newCustomer();
    expect(await join({ customerId }, "GA")).toBe("joined");
    expect(await join({ customerId }, "GA")).toBe("joined");
    expect(await join({ customerId }, "OH")).toBe("joined");
    const rows = await rowsFor({ customerId });
    expect(rows.map((row) => [row.state, row.email, row.emailKey])).toEqual([
      ["GA", null, null],
      ["OH", null, null],
    ]);
    expect(await passWaitlistOf(database.db, customerId)).toEqual(["GA", "OH"]);
    expect(await passWaitlistOf(database.db, await newCustomer())).toEqual([]);
  });

  it("stores nothing for a state that is not listed, or an address that is not one", async () => {
    const before = await systemRun(database.db, (tx) => tx.$count(passWaitlist));
    for (const state of ["", "ga", "XX", "PR", " GA", undefined, 7, ["GA"]]) {
      expect(await join({ email: address("state") }, state), String(state)).toBe("invalid");
    }
    for (const email of ["", "not an address", "a@b", "two@@example.org", undefined, 12]) {
      expect(await join({ email }, "GA"), String(email)).toBe("invalid");
    }
    expect(await systemRun(database.db, (tx) => tx.$count(passWaitlist))).toBe(before);
  });

  it("takes every state the page lists", async () => {
    const email = address("every");
    for (const [code] of US_STATES) {
      expect(await join({ email }, code), code).toBe("joined");
    }
    expect(await rowsFor({ emailKey: email })).toHaveLength(US_STATES.length);
  });
});

describe("whether the pass is open in a state", () => {
  it("is Florida alone, and only while PASS_SALES is on", () => {
    expect(passOpenIn("FL", ON)).toBe(true);
    expect(passOpenIn("FL", OFF)).toBe(false);
    for (const [code] of US_STATES.filter(([state]) => state !== "FL")) {
      expect(passOpenIn(code, ON), code).toBe(false);
    }
    // The loader's default is off, so a Floridian can wait for Florida too.
    expect(loadConfig({ AMBARON_ENV: "test" } as NodeJS.ProcessEnv).PASS_SALES).toBe("off");
  });

  it("answers open and stores nothing for Florida while the pass is sold there", async () => {
    const email = address("florida");
    const customerId = await newCustomer();
    expect(await join({ email }, "FL", { settings: ON })).toBe("open");
    expect(await join({ customerId }, "FL", { settings: ON })).toBe("open");
    expect(await rowsFor({ emailKey: email })).toEqual([]);
    expect(await rowsFor({ customerId })).toEqual([]);
    // Another state while it is on, and Florida while it is off, are joined.
    expect(await join({ email }, "GA", { settings: ON })).toBe("joined");
    expect(await join({ email }, "FL", { settings: OFF })).toBe("joined");
    expect((await rowsFor({ emailKey: email })).map((row) => row.state)).toEqual(["FL", "GA"]);
  });
});

describe("the limits", () => {
  it("holds one network address to the sign-up form's number of rows a day, for visitors and buyers alike", async () => {
    const hash = networkHash();
    const now = new Date("2026-12-01T15:00:00Z");
    for (let i = 0; i < SIGNUPS_PER_ADDRESS - 1; i += 1) {
      expect(await join({ email: address("limit") }, "GA", { addressHash: hash, now })).toBe(
        "joined",
      );
    }
    expect(await join({ customerId: await newCustomer() }, "GA", { addressHash: hash, now })).toBe(
      "joined",
    );
    const over = address("over");
    expect(await join({ email: over }, "GA", { addressHash: hash, now })).toBe("limit");
    expect(await rowsFor({ emailKey: over })).toEqual([]);
    // A repeat past the limit is answered the same, so a repeat cannot be told from a new row.
    expect(await join({ email: over }, "GA", { addressHash: hash, now })).toBe("limit");
    // Another address is not held by it, and a day later neither is this one.
    expect(await join({ email: over }, "GA", { addressHash: networkHash(), now })).toBe("joined");
    expect(
      await join({ email: address("later") }, "GA", {
        addressHash: hash,
        now: new Date(now.getTime() + DAY_MS + 1),
      }),
    ).toBe("joined");
  });

  it("says nothing of whether an address was listed: one address's nine rows, the target, then one more", async () => {
    const now = new Date("2026-12-01T15:00:00Z");
    // The probe the review described, run once with the target already listed and once without.
    const probe = async (targetListed: boolean) => {
      const target = address("target");
      if (targetListed) {
        await join({ email: target }, "GA", { addressHash: networkHash(), now });
      }
      const hash = networkHash();
      for (let i = 0; i < SIGNUPS_PER_ADDRESS - 1; i += 1) {
        expect(await join({ email: address("probe") }, "GA", { addressHash: hash, now })).toBe(
          "joined",
        );
      }
      const atTarget = await join({ email: target }, "GA", { addressHash: hash, now });
      const after = await join({ email: address("probe") }, "GA", { addressHash: hash, now });
      return [atTarget, after];
    };
    const listed = await probe(true);
    const absent = await probe(false);
    expect(listed).toEqual(absent);
    expect(listed).toEqual(["joined", "limit"]);
  });

  it("holds every address together to the sign-up form's number of rows a day", async () => {
    const local = await freshDatabase();
    try {
      const now = new Date("2026-12-01T15:00:00Z");
      const rows = Array.from({ length: SIGNUPS_IN_ALL }, (_, i) => ({
        email: `all.${i}@example.org`,
        emailKey: `all.${i}@example.org`,
        state: "GA",
        createdAt: new Date(now.getTime() - 60_000),
      }));
      await systemRun(local.db, (tx) => tx.insert(passWaitlist).values(rows));
      const joinHere = (at: Date) =>
        joinPassWaitlist(local.db, {
          who: { email: "one.more@example.org" },
          state: "GA",
          addressHash: undefined,
          now: at,
          settings: OFF,
        });
      expect(await joinHere(now)).toBe("limit");
      // Rows of more than a day ago are not counted.
      expect(await joinHere(new Date(now.getTime() + DAY_MS))).toBe("joined");
    } finally {
      await local.close();
    }
  });
});

describe("leaving", () => {
  it("takes every row of an address off, in any case, and leaves other addresses and buyers", async () => {
    const email = address("Leaving");
    const other = address("staying");
    const customerId = await newCustomer();
    await join({ email }, "GA");
    await join({ email }, "TX");
    await join({ email: other }, "GA");
    await join({ customerId }, "GA");
    expect(
      await leavePassWaitlist(database.db, { email: ` ${email.toUpperCase()} ` }, new Date()),
    ).toBe("done");
    expect(await rowsFor({ emailKey: email.toLowerCase() })).toEqual([]);
    expect(await rowsFor({ emailKey: other })).toHaveLength(1);
    expect(await rowsFor({ customerId })).toHaveLength(1);
  });

  it("frees no place under the day's limits when an address leaves, so a leave says nothing of who was listed", async () => {
    // The review's probe of 2026-12-04: use up the day's limit in all, leave for a target's
    // address, and join once more. If the leave freed a place, the join would tell whether the
    // target had been on the list.
    const local = await freshDatabase();
    try {
      const now = new Date("2026-12-04T15:00:00Z");
      const target = "target@example.org";
      const rows = Array.from({ length: SIGNUPS_IN_ALL - 1 }, (_, i) => ({
        email: `all.${i}@example.org`,
        emailKey: `all.${i}@example.org`,
        state: "GA",
        createdAt: new Date(now.getTime() - 60_000),
      }));
      await systemRun(local.db, (tx) =>
        tx.insert(passWaitlist).values([
          ...rows,
          // The target joined an hour ago from a network of their own, and long ago as well.
          {
            email: target,
            emailKey: target,
            state: "OH",
            addressHash: "theirs",
            createdAt: new Date(now.getTime() - 3_600_000),
          },
          {
            email: target,
            emailKey: target,
            state: "TX",
            createdAt: new Date(now.getTime() - 9 * DAY_MS),
          },
        ]),
      );
      const probe = () =>
        joinPassWaitlist(local.db, {
          who: { email: "prober@example.org" },
          state: "GA",
          addressHash: "theirs",
          now,
          settings: OFF,
        });
      expect(await probe()).toBe("limit");
      expect(await leavePassWaitlist(local.db, { email: "nobody@example.org" }, now)).toBe("done");
      expect(await probe()).toBe("limit");
      expect(await leavePassWaitlist(local.db, { email: target.toUpperCase() }, now)).toBe("done");
      expect(await probe()).toBe("limit");
      // The address is gone from every row. The row of the last day stays as a counted place,
      // with its state, its time and the network's hash; the older row is deleted.
      const all = await systemRun(local.db, (tx) => tx.select().from(passWaitlist));
      expect(all.filter((row) => row.emailKey === target || row.email === target)).toEqual([]);
      const emptied = all.filter((row) => row.email === null && row.customerId === null);
      expect(emptied.map((row) => [row.state, row.addressHash])).toEqual([["OH", "theirs"]]);
      // It is nobody in the counts, and the sweep removes it once it is a day old.
      const counts = await passWaitlistCounts(local.db);
      expect(counts.byState.find((one) => one.state === "OH")).toBeUndefined();
      expect(await sweepPassWaitlist(local.db, { now, keepDays: 730 })).toBe(0);
      const later = new Date(now.getTime() + DAY_MS);
      expect(await sweepPassWaitlist(local.db, { now: later, keepDays: 730 })).toBe(1);
      const after = await systemRun(local.db, (tx) => tx.select().from(passWaitlist));
      expect(after.filter((row) => row.email === null)).toEqual([]);
    } finally {
      await local.close();
    }
  });

  it("takes every row of a buyer off, and leaves addresses alone", async () => {
    const customerId = await newCustomer();
    const email = address("beside");
    await join({ customerId }, "GA");
    await join({ customerId }, "OR");
    await join({ email }, "OR");
    expect(await leavePassWaitlist(database.db, { customerId }, new Date())).toBe("done");
    expect(await rowsFor({ customerId })).toEqual([]);
    expect(await rowsFor({ emailKey: email })).toHaveLength(1);
  });

  it("answers the same when nothing was there, and for an address that is not one", async () => {
    expect(await leavePassWaitlist(database.db, { email: address("never") }, new Date())).toBe(
      "done",
    );
    expect(await leavePassWaitlist(database.db, { email: "not an address" }, new Date())).toBe(
      "done",
    );
    expect(
      await leavePassWaitlist(database.db, { customerId: await newCustomer() }, new Date()),
    ).toBe("done");
  });
});

describe("a signed-in buyer whose account is being deleted or is gone", () => {
  // The session was read in an earlier transaction; by the time the store takes the buyer's lock,
  // the deletion's door may have closed (closing_at) or its last step removed the customers row.
  async function closingCustomer(): Promise<string> {
    const customerId = await newCustomer();
    await systemRun(database.db, (tx) =>
      tx.update(customers).set({ closingAt: new Date() }).where(eq(customers.id, customerId)),
    );
    return customerId;
  }

  it("writes nothing for a buyer whose account is closing, and answers no_buyer to a join, a leave and a read", async () => {
    const customerId = await newCustomer();
    expect(await join({ customerId }, "GA")).toBe("joined");
    await systemRun(database.db, (tx) =>
      tx.update(customers).set({ closingAt: new Date() }).where(eq(customers.id, customerId)),
    );
    expect(await join({ customerId }, "OH")).toBe("no_buyer");
    expect(await passWaitlistOf(database.db, customerId)).toBeUndefined();
    // The leave deletes nothing here: the deletion removes the buyer's rows itself.
    expect(await leavePassWaitlist(database.db, { customerId }, new Date())).toBe("no_buyer");
    expect((await rowsFor({ customerId })).map((row) => row.state)).toEqual(["GA"]);
    const fresh = await closingCustomer();
    expect(await join({ customerId: fresh }, "TX")).toBe("no_buyer");
    expect(await rowsFor({ customerId: fresh })).toEqual([]);
  });

  it("writes nothing for a buyer whose customers row is gone", async () => {
    const customerId = await newCustomer();
    await systemRun(database.db, (tx) => tx.delete(customers).where(eq(customers.id, customerId)));
    expect(await join({ customerId }, "GA")).toBe("no_buyer");
    expect(await passWaitlistOf(database.db, customerId)).toBeUndefined();
    expect(await leavePassWaitlist(database.db, { customerId }, new Date())).toBe("no_buyer");
    expect(await rowsFor({ customerId })).toEqual([]);
  });
});

describe("housekeeping's sweep", () => {
  it("deletes a row past the days kept and a row told more than thirty days ago, and keeps the rest", async () => {
    const local = await freshDatabase();
    try {
      const now = new Date("2026-12-01T15:00:00Z");
      const days = (n: number) => new Date(now.getTime() - n * DAY_MS);
      const row = (name: string, createdAt: Date, notifiedAt: Date | null = null) => ({
        email: `${name}@example.org`,
        emailKey: `${name}@example.org`,
        state: "GA",
        createdAt,
        notifiedAt,
      });
      await systemRun(local.db, (tx) =>
        tx
          .insert(passWaitlist)
          .values([
            row("old", days(731)),
            row("kept", days(729)),
            row("told-long-ago", days(100), days(NOTIFIED_KEEP_DAYS + 1)),
            row("told-lately", days(100), days(NOTIFIED_KEEP_DAYS - 1)),
          ]),
      );
      expect(await sweepPassWaitlist(local.db, { now, keepDays: 730 })).toBe(2);
      const left = await systemRun(local.db, (tx) =>
        tx.select({ email: passWaitlist.email }).from(passWaitlist).orderBy(passWaitlist.email),
      );
      expect(left.map((one) => one.email)).toEqual(["kept@example.org", "told-lately@example.org"]);
      // A shorter keep, as the setting allows, takes the rest.
      expect(await sweepPassWaitlist(local.db, { now, keepDays: 30 })).toBe(2);
    } finally {
      await local.close();
    }
  });

  it("runs in the app's own housekeeping pass, with the days PASS_WAITLIST_KEEP_DAYS sets", async () => {
    const local = await freshDatabase();
    try {
      const h = harness(local, { settings: { PASS_WAITLIST_KEEP_DAYS: "30" } });
      const now = h.clock.now();
      const row = (name: string, daysAgo: number) => ({
        email: `${name}@example.org`,
        emailKey: `${name}@example.org`,
        state: "GA",
        createdAt: new Date(now.getTime() - daysAgo * DAY_MS),
      });
      await systemRun(local.db, (tx) =>
        tx.insert(passWaitlist).values([row("past-thirty", 31), row("inside-thirty", 29)]),
      );
      await h.ambaron.housekeeping();
      const left = await systemRun(local.db, (tx) =>
        tx.select({ email: passWaitlist.email }).from(passWaitlist),
      );
      expect(left).toEqual([{ email: "inside-thirty@example.org" }]);
    } finally {
      await local.close();
    }
  });

  it("takes PASS_WAITLIST_KEEP_DAYS as 730 by default, from 30 to 3650", () => {
    const load = (value?: string) =>
      loadConfig({
        AMBARON_ENV: "test",
        ...(value === undefined ? {} : { PASS_WAITLIST_KEEP_DAYS: value }),
      } as NodeJS.ProcessEnv).PASS_WAITLIST_KEEP_DAYS;
    expect(load()).toBe(730);
    expect(load("30")).toBe(30);
    expect(load("3650")).toBe(3650);
    for (const refused of ["29", "3651", "1.5", "a year"]) {
      expect(() => load(refused), refused).toThrow(/PASS_WAITLIST_KEEP_DAYS/);
    }
  });
});

describe("the counts", () => {
  it("counts people by state, buyers and visitors apart, an address once for a state, most first", async () => {
    const local = await freshDatabase();
    try {
      const [a, b] = await systemRun(local.db, (tx) =>
        tx.insert(customers).values([{}, {}]).returning({ id: customers.id }),
      );
      const visitor = (email: string, state: string) => ({
        email,
        emailKey: email.toLowerCase(),
        state,
      });
      await systemRun(local.db, (tx) =>
        tx.insert(passWaitlist).values([
          { customerId: a?.id, state: "TX" },
          { customerId: b?.id, state: "TX" },
          visitor("x@example.org", "TX"),
          visitor("y@example.org", "AZ"),
          // One address submitted four times for Arizona, in two cases: one person there.
          visitor("z@example.org", "AZ"),
          visitor("z@example.org", "AZ"),
          visitor("Z@example.org", "AZ"),
          visitor("z@example.org", "AZ"),
        ]),
      );
      expect(await passWaitlistCounts(local.db)).toEqual({
        byState: [
          { state: "TX", buyers: 2, visitors: 1 },
          { state: "AZ", buyers: 0, visitors: 2 },
        ],
      });
      const none = await freshDatabase();
      try {
        expect(await passWaitlistCounts(none.db)).toEqual({ byState: [] });
      } finally {
        await none.close();
      }
    } finally {
      await local.close();
    }
  });
});

// Kept for the reader: the column the sending piece will set is the only way a row is told.
describe("what nothing in this piece writes", () => {
  it("leaves confirmed_at and notified_at null on every joined row", async () => {
    await join({ email: address("untold") }, "GA");
    const [row] = await systemRun(database.db, (tx) =>
      tx
        .select({ n: sql<number>`count(*)::int` })
        .from(passWaitlist)
        .where(
          sql`${passWaitlist.confirmedAt} is not null or ${passWaitlist.notifiedAt} is not null`,
        ),
    );
    expect(row?.n).toBe(0);
  });
});
