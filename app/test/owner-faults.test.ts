// The owner's faults (docs/owner.md): the closed list, and tellOwner, which stores a fault in the
// transaction of the fact that makes it one, once for its name and its id, and refuses an `about`
// that is not of the fault's declared kind.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { ownerFaults } from "../src/db/schema/live.js";
import { systemRun } from "../src/db/scope.js";
import {
  isAboutOfKind,
  isDay,
  isOwnerFault,
  OWNER_FAULT_NAMES,
  OWNER_FAULTS,
  type OwnerFault,
} from "../src/owner/faults.js";
import {
  FAULT_REFUSED,
  OwnerFaultRefused,
  ownerFaultList,
  tellOwner,
  tellOwnerNow,
} from "../src/owner/tell.js";
import { freshDatabase, refusal } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

async function rowsAbout(about: string) {
  return systemRun(database.db, (tx) =>
    tx.select().from(ownerFaults).where(eq(ownerFaults.about, about)),
  );
}

/** A day no other test of this file uses, so each test reads its own rows. */
let dayCounter = 0;
function freshDay(): string {
  dayCounter += 1;
  const date = new Date(Date.UTC(2030, 0, 1) + dayCounter * 86_400_000);
  return date.toISOString().slice(0, 10);
}

describe("the closed list", () => {
  it("has exactly today's faults, each with its two sentences and the kind of its id", () => {
    expect([...OWNER_FAULT_NAMES]).toEqual([
      "owner_alerts_refused",
      "dealer_confirmation_not_sent",
      "listings_budget_reached",
      "deletion_stuck",
      "refund_returned_by_bank",
      "refund_unknown_after_a_day",
      "provider_balance_short",
      "refund_refused",
      "payment_disputed",
      "payment_missing_at_provider",
      "dealer_mail_refused",
      "refund_needs_owner",
    ]);
    for (const name of OWNER_FAULT_NAMES) {
      const entry = OWNER_FAULTS[name];
      // A name the database's CHECK takes.
      expect(name).toMatch(/^[a-z_]{1,60}$/);
      expect(["id", "day"]).toContain(entry.about);
      for (const sentence of [entry.says, entry.toDo]) {
        // Plain, short, ASCII, one line, ending as a sentence does.
        expect(sentence, name).toMatch(/^[\x20-\x7e]{10,160}$/);
        expect(sentence, name).toMatch(/[.]$/);
      }
    }
    expect(OWNER_FAULTS.listings_budget_reached.about).toBe("day");
    expect(OWNER_FAULTS.dealer_mail_refused.about).toBe("day");
  });

  it("is the only source of a fault's name: a name not on it does not compile, and is refused at run time", async () => {
    // @ts-expect-error: a name that is not on the list is not an OwnerFault.
    const notOnList: OwnerFault = "refund_failed";
    expect(isOwnerFault(notOnList)).toBe(false);
    for (const odd of ["constructor", "toString", "__proto__", "", 7, null, undefined]) {
      expect(isOwnerFault(odd), String(odd)).toBe(false);
    }
    await expect(
      tellOwnerNow(database.db, { fault: notOnList, about: randomUUID() }),
    ).rejects.toThrow(new OwnerFaultRefused(FAULT_REFUSED.notOnList));
  });

  it("reads a day only when it exists, and an id only as the database writes a uuid", () => {
    for (const day of ["2026-12-01", "2028-02-29", "1999-12-31"]) {
      expect(isDay(day), day).toBe(true);
    }
    for (const day of ["2026-02-29", "2026-13-01", "2026-00-10", "2026-12-32", "2026-1-01"]) {
      expect(isDay(day), day).toBe(false);
    }
    expect(isAboutOfKind("id", "00000000-0000-4000-8000-000000000001")).toBe(true);
    expect(isAboutOfKind("id", "00000000-0000-4000-8000-00000000000A")).toBe(false);
    expect(isAboutOfKind("id", "{00000000-0000-4000-8000-000000000001}")).toBe(false);
    expect(isAboutOfKind("day", 20261201)).toBe(false);
  });
});

describe("tellOwner", () => {
  /** What must never leave the server as a fault's id, for either kind. */
  const NEVER = [
    "+15555550123",
    "(555) 555-0123",
    "pat@example.org",
    "the buyer wrote this",
    "cus_ABC123def456",
    "pi_3Nk2Lm4Op5Qr6St7",
    "",
    " 2026-12-01",
    "2026-12-01\n",
    `${randomUUID()} `,
  ];

  it("refuses an about that is a number, an address, free text or a provider's id, and one of the other kind", async () => {
    for (const about of NEVER) {
      await expect(
        tellOwnerNow(database.db, { fault: "dealer_confirmation_not_sent", about }),
        about,
      ).rejects.toThrow(new OwnerFaultRefused(FAULT_REFUSED.notAnId));
      await expect(
        tellOwnerNow(database.db, { fault: "listings_budget_reached", about }),
        about,
      ).rejects.toThrow(new OwnerFaultRefused(FAULT_REFUSED.notADay));
    }
    // A uuid for a day's fault, and a day for an id's.
    await expect(
      tellOwnerNow(database.db, { fault: "listings_budget_reached", about: randomUUID() }),
    ).rejects.toThrow(new OwnerFaultRefused(FAULT_REFUSED.notADay));
    await expect(
      tellOwnerNow(database.db, { fault: "deletion_stuck", about: "2026-12-01" }),
    ).rejects.toThrow(new OwnerFaultRefused(FAULT_REFUSED.notAnId));
    // Its words name nothing that was given.
    for (const words of Object.values(FAULT_REFUSED)) {
      expect(words).not.toMatch(/@|\+1|cus_|pi_/);
    }
  });

  it("is refused by the database too when written past the function, for every such about", async () => {
    // The CHECK holds the shape: a uuid or a day, and nothing else. Which kind each fault takes
    // is the function's to hold, since the database does not keep the list.
    for (const about of NEVER) {
      const said = await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(ownerFaults).values({ fault: "dealer_confirmation_not_sent", about }),
        ),
      );
      expect(said, about).toContain("owner_faults_check");
    }
  });

  it("stores the fault with its fact or not at all: a transaction that throws after it leaves none", async () => {
    const about = randomUUID();
    await expect(
      systemRun(database.db, async (tx) => {
        await tellOwner(tx, { fault: "deletion_stuck", about });
        throw new Error("the fact's own write failed");
      }),
    ).rejects.toThrow("the fact's own write failed");
    expect(await rowsAbout(about)).toEqual([]);
    // And with its fact, it is there.
    await systemRun(database.db, (tx) => tellOwner(tx, { fault: "deletion_stuck", about }));
    expect(await rowsAbout(about)).toMatchObject([
      { fault: "deletion_stuck", about, state: "stored", refusal: null, settledAt: null },
    ]);
  });

  it("stores once for its name and its id, and the same id under another name apart", async () => {
    const about = randomUUID();
    for (let i = 0; i < 3; i += 1) {
      await tellOwnerNow(database.db, { fault: "dealer_confirmation_not_sent", about });
    }
    await systemRun(database.db, async (tx) => {
      await tellOwner(tx, { fault: "dealer_confirmation_not_sent", about });
      await tellOwner(tx, { fault: "dealer_confirmation_not_sent", about });
    });
    expect(await rowsAbout(about)).toHaveLength(1);
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about });
    expect((await rowsAbout(about)).map((row) => row.fault).sort()).toEqual([
      "dealer_confirmation_not_sent",
      "deletion_stuck",
    ]);
    const day = freshDay();
    await tellOwnerNow(database.db, { fault: "listings_budget_reached", about: day });
    await tellOwnerNow(database.db, { fault: "listings_budget_reached", about: day });
    expect(await rowsAbout(day)).toHaveLength(1);
  });

  it("stores a stored fault waiting for its email, and the refused alert's own fault as listed, already settled", async () => {
    const about = randomUUID();
    await tellOwnerNow(database.db, { fault: "owner_alerts_refused", about });
    const [row] = await rowsAbout(about);
    expect(row).toMatchObject({ fault: "owner_alerts_refused", state: "listed", refusal: null });
    expect(row?.settledAt).toBeInstanceOf(Date);
    // Settled by the database's own clock, as it was stored.
    const [times] = await systemRun(database.db, (tx) =>
      tx
        .select({ same: sql<boolean>`${ownerFaults.settledAt} = ${ownerFaults.storedAt}` })
        .from(ownerFaults)
        .where(eq(ownerFaults.about, about)),
    );
    expect(times?.same).toBe(true);
  });
});

describe("the stored list the command reads", () => {
  it("is every fault, newest first", async () => {
    const first: string = randomUUID();
    const second: string = randomUUID();
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about: first });
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about: second });
    await systemRun(database.db, (tx) =>
      tx
        .update(ownerFaults)
        .set({ storedAt: sql`now() - interval '1 minute'` })
        .where(eq(ownerFaults.about, first)),
    );
    const { rows: list } = await ownerFaultList(database.db);
    const order = list.map((row) => row.about).filter((about) => [first, second].includes(about));
    expect(order).toEqual([second, first]);
    expect(Object.keys(list[0] ?? {}).sort()).toEqual(
      ["about", "fault", "refusal", "state", "storedAt"].sort(),
    );
  });
});
