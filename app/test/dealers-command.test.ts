// `npm run dealers -- <verb>` (docs/dealers.md, "The command"), run on the stand-in listings
// provider's made-up dealers and an in-process database. Nothing reaches the network.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runDealers, USAGE } from "../scripts/dealers-lib.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { dealerInvites, dealers } from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import { addDealerNo, DEALER_INVITE_PATH, readDealerInvite } from "../src/dealers/directory.js";
import { ListingCalls } from "../src/listings/calls.js";
import { ListingDesk } from "../src/listings/desk.js";
import { FakeListings } from "../src/listings/fake.js";
import { freshDatabase } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const SUNFIELD = "00000000-0000-4000-8000-000000000004";
const BAYSIDE = "00000000-0000-4000-8000-000000000001";

function command(files: Record<string, string> = {}) {
  const provider = new FakeListings({ clock: new ManualClock() });
  const desk = new ListingDesk({
    provider,
    ledger: new ListingCalls(database.db),
    clock: new ManualClock(),
    dailyBudgetCents: 200,
    photosMinForReal: 4,
    log: () => {},
  });
  const lines: string[] = [];
  const run = (...argv: string[]) =>
    runDealers(argv, {
      db: database.db,
      desk,
      provider: provider.name,
      baseUrl: "https://ambaron.test",
      inviteDays: 45,
      out: (line) => lines.push(line),
      readFile: async (path) => {
        const text = files[path];
        if (text === undefined) {
          throw new Error("no such file");
        }
        return text;
      },
    });
  return { run, lines, provider };
}

function linkIn(lines: readonly string[]): string {
  const link = lines.find((line) => line.includes(DEALER_INVITE_PATH));
  if (!link) {
    throw new Error("no link was printed");
  }
  return link.slice(link.indexOf("https://"));
}

async function liveInvites(ref: string) {
  return systemRun(database.db, (tx) =>
    tx
      .select({ usedAt: dealerInvites.usedAt, withdrawnAt: dealerInvites.withdrawnAt })
      .from(dealerInvites)
      .innerJoin(dealers, eq(dealers.id, dealerInvites.dealerId))
      .where(eq(dealers.providerRef, ref)),
  ).then((rows) => rows.filter((row) => row.usedAt === null && row.withdrawnAt === null));
}

describe("find", () => {
  it("lists the stores of a name in a town with the provider's id, their street address and website", async () => {
    const c = command();
    expect(await c.run("find", "Sunfield", "Honda", "--town", "Doral")).toBe(0);
    expect(c.lines[0]).toBe(
      `${SUNFIELD}  Sunfield Honda  |  130 Example Way, Doral, FL, 33101  |  https://www.sunfield-honda.example/`,
    );
    expect(c.lines.at(-1)).toContain("invite --dealer");
  });

  it("finds a store by its website, and says so when nothing matches", async () => {
    const c = command();
    expect(await c.run("find", "--website", "bayside-motors.example")).toBe(0);
    expect(c.lines[0]?.startsWith(BAYSIDE)).toBe(true);
    const none = command();
    expect(await none.run("find", "Nowhere", "Motors")).toBe(1);
    expect(none.lines).toEqual(["No store matched. Try fewer words of the name, or the website."]);
  });
});

describe("invite", () => {
  it("puts the store on the list with its id, name and website alone, and prints its name and one link", async () => {
    const c = command();
    expect(await c.run("invite", "--dealer", SUNFIELD)).toBe(0);
    expect(c.lines[0]).toBe("Sunfield Honda");
    const link = linkIn(c.lines);
    const token = link.slice(link.indexOf(DEALER_INVITE_PATH) + DEALER_INVITE_PATH.length);
    expect(await readDealerInvite(database.db, token)).toMatchObject({
      status: "valid",
      dealershipName: "Sunfield Honda",
    });
    const [row] = await systemRun(database.db, (tx) =>
      tx.select().from(dealers).where(eq(dealers.providerRef, SUNFIELD)),
    );
    expect(row).toMatchObject({
      provider: "stand-in",
      name: "Sunfield Honda",
      website: "https://www.sunfield-honda.example/",
    });
    // Nothing of the street address is kept.
    expect(JSON.stringify(row)).not.toContain("Example Way");
    // A second invite withdraws the first: one live invite a store.
    expect(await c.run("invite", "--dealer", SUNFIELD)).toBe(0);
    expect(await liveInvites(SUNFIELD)).toHaveLength(1);
  });

  it("refuses a store the provider does not know, and one that asked not to be contacted", async () => {
    const c = command();
    expect(await c.run("invite", "--dealer", "00000000-0000-4000-8000-000000000099")).toBe(1);
    expect(c.lines).toEqual([
      "The listings provider knows no store by that id. Find it first with: find",
    ]);
    const quiet = command();
    await quiet.run("invite", "--dealer", BAYSIDE);
    const [row] = await systemRun(database.db, (tx) =>
      tx.select({ id: dealers.id }).from(dealers).where(eq(dealers.providerRef, BAYSIDE)),
    );
    await addDealerNo(database.db, {
      dealerId: row?.id,
      reason: "manual",
      source: { note: "asked Cameron by phone" },
    });
    quiet.lines.length = 0;
    expect(await quiet.run("invite", "--dealer", BAYSIDE)).toBe(1);
    expect(quiet.lines).toEqual([
      "Bayside Motors: not invited, because the dealer asked not to be contacted.",
    ]);
  });

  it("invites every store of a file, or none when a line matches no store or more than one", async () => {
    const good = command({
      "good.csv": "name,town,website\nCoral Way Auto,Coral Gables,\n,,harbor-point-cars.example\n",
    });
    expect(await good.run("invite", "--file", "good.csv")).toBe(0);
    expect(good.lines.map((line) => line.split(":")[0])).toEqual([
      "Coral Way Auto",
      "Harbor Point Cars",
    ]);
    const bad = command({
      "bad.csv": [
        "name,town",
        "Palm Grove Toyota,Kendall",
        "Nowhere Motors,Ocala",
        "Keystone Mazda,Homestead",
        "Keystone Mazda,Homestead",
        "Keystone,",
      ].join("\n"),
    });
    bad.provider.dealers.push({
      ...structuredClone(bad.provider.dealers[5] as (typeof bad.provider.dealers)[number]),
      dealer_id: "00000000-0000-4000-8000-000000000077",
      name: "Keystone Kia",
    });
    expect(await bad.run("invite", "--file", "bad.csv")).toBe(1);
    expect(bad.lines).toEqual([
      "No invite was made. Fix these lines and run it again:",
      "  line 3: no store matched (Nowhere Motors, Ocala)",
      "  line 6: 2 stores matched (Keystone)",
      "  line 5: the same store as an earlier line (Keystone Mazda)",
    ]);
    expect(await liveInvites("00000000-0000-4000-8000-000000000005")).toEqual([]);
    const unreadable = command({ "x.csv": 'name\n"unclosed' });
    expect(await unreadable.run("invite", "--file", "x.csv")).toBe(1);
  });
});

describe("log-reply, confirm, withdraw, list and counts", () => {
  it("records a reply as confirmed, and withdraws it", async () => {
    const c = command({ "reply.txt": "Yes, please send them to leads@coral-way.example. Sam" });
    expect(
      await c.run(
        "log-reply",
        "--dealer",
        "00000000-0000-4000-8000-000000000002",
        "--address",
        "leads@coral-way.example",
        "--name",
        "Sam Example",
        "--role",
        "BDC Director",
        "--at",
        "2026-11-27T14:30:00-05:00",
        "--words",
        "reply.txt",
      ),
    ).toBe(0);
    expect(c.lines).toEqual([
      "Coral Way Auto: requests about a car now go to leads@coral-way.example.",
    ]);
    expect(await c.run("withdraw", "--dealer", "00000000-0000-4000-8000-000000000002")).toBe(0);
    expect(c.lines.at(-1)).toBe("Coral Way Auto: 1 opt-in withdrawn, and any open invite.");
    expect(await c.run("confirm", "--dealer", "00000000-0000-4000-8000-000000000002")).toBe(1);
    expect(c.lines.at(-1)).toBe("Coral Way Auto has no opt-in waiting to be confirmed.");
  });

  it("refuses a reply with no time or a time to come, and lists the open items and the counts", async () => {
    const c = command({ "reply.txt": "yes" });
    expect(
      await c.run(
        "log-reply",
        "--dealer",
        SUNFIELD,
        "--address",
        "a@b.example",
        "--name",
        "A",
        "--role",
        "B",
        "--at",
        "next week",
        "--words",
        "reply.txt",
      ),
    ).toBe(2);
    expect(await c.run("list")).toBe(0);
    expect(c.lines.some((line) => line.startsWith("Invites still open: "))).toBe(true);
    expect(c.lines.some((line) => line.includes("Sunfield Honda"))).toBe(true);
    expect(await c.run("counts")).toBe(0);
    expect(c.lines).toContain("Dealers with a comparable car, by how they were reached:");
    expect(c.lines.some((line) => line.startsWith("Not reachable: "))).toBe(true);
  });

  it("shows how to use it for anything else", async () => {
    const c = command();
    expect(await c.run("delete-everything")).toBe(2);
    expect(c.lines).toEqual([USAGE]);
    expect(await c.run("invite", "--colour", "red")).toBe(2);
  });
});
