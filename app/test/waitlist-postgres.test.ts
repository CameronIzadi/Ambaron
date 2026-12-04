// The sign-up cap with several connections at once (docs/signup-cap.md): customers plus held places
// never pass the cap, the first to text gets a free place, nobody takes a place an invitation
// holds, and the paths that take the cap's lock never deadlock. Only a real Postgres server can
// show it: PGlite has one connection, so there every transaction already waits for the one before.
// Skipped unless TEST_DATABASE_URL names a server (freshDatabase in helpers.ts).

import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { storeSignUp } from "../src/account/signups.js";
import { inviteNext, listFromForm, roomNow } from "../src/account/waitlist.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { customerIdentities, customers, waitlist } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import type { IngestResult } from "../src/events/router.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

const onServer = Boolean(process.env.TEST_DATABASE_URL);

const opened: Database[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((database) => database.close()));
});

async function newDatabase(): Promise<Database> {
  const database = await freshDatabase();
  opened.push(database);
  return database;
}

function capped(database: Database, cap: number) {
  return harness(database, {
    script: replyOnce("Hi!"),
    signUpRequired: true,
    settings: { SIGNUP_CAP: String(cap) },
  });
}

function settingsWith(cap: number) {
  return loadConfig({
    AMBARON_ENV: "test",
    PUBLIC_BASE_URL: "https://ambaron.test",
    SIGNUP_CAP: String(cap),
  } as NodeJS.ProcessEnv);
}

/** Sign-ups stored as the form (holding nothing) or an invitation (holding a place) stores them. */
async function codes(h: Harness, emails: string[], holdsPlace = false): Promise<string[]> {
  return systemRun(h.ambaron.db, async (tx) => {
    const made: string[] = [];
    for (const email of emails) {
      made.push(
        await storeSignUp(tx, { email, addressHash: undefined, now: h.clock.now(), holdsPlace }),
      );
    }
    return made;
  });
}

async function customersNow(h: Harness): Promise<number> {
  return systemRun(h.ambaron.db, (tx) =>
    tx.$count(customerIdentities, sql`${customerIdentities.kind} = 'phone'`),
  );
}

const statuses = (results: IngestResult[]) => results.map((result) => result.status);

describe.skipIf(!onServer)("the sign-up cap on a real Postgres server", () => {
  it("makes one customer and lists one when two ordinary first texts arrive at once for the last place", async () => {
    const database = await newDatabase();
    const h = capped(database, 1);
    const [one, two] = await codes(h, ["one@example.com", "two@example.com"]);
    const results = await Promise.all(
      [one, two].map((code) => h.text(newPhone(), `Hi Ambaron! My sign-up code is ${code}`)),
    );
    expect(statuses(results).sort()).toEqual(["accepted", "turned_away"]);
    expect(results.find((result) => result.status === "turned_away")).toMatchObject({
      waitlisted: true,
    });
    const stored = await systemRun(h.ambaron.db, async (tx) => ({
      customers: await tx.$count(customers),
      listed: await tx.$count(waitlist),
    }));
    expect(stored).toEqual({ customers: 1, listed: 1 });
  });

  it("never lets customers plus held places pass the cap: invited people all get in, and only the free places go to the first ordinary texts", async () => {
    const database = await newDatabase();
    const h = capped(database, 3);
    const invited = await codes(h, ["inv1@example.com", "inv2@example.com"], true);
    const ordinary = await codes(
      h,
      Array.from({ length: 6 }, (_, i) => `ord${i}@example.com`),
    );
    // Everyone texts at once, the invited among them.
    const all = [...ordinary.slice(0, 3), ...invited, ...ordinary.slice(3)];
    const results = await Promise.all(
      all.map((code) => h.text(newPhone(), `Hi Ambaron! My sign-up code is ${code}`)),
    );
    const byCode = new Map(all.map((code, i) => [code, results[i]]));
    for (const code of invited) {
      expect(byCode.get(code)?.status).toBe("accepted");
    }
    expect(ordinary.filter((code) => byCode.get(code)?.status === "accepted")).toHaveLength(1);
    expect(await customersNow(h)).toBe(3);
    const room = await roomNow(database.db, settingsWith(3), h.clock.now());
    expect(room.customers + room.held).toBeLessThanOrEqual(3);
  });

  it("never gives an ordinary first text the last place while an invitation holds it, whichever goes first", async () => {
    for (let round = 0; round < 4; round += 1) {
      const database = await newDatabase();
      const h = capped(database, 2);
      // One customer, one address on the list, and an ordinary sign-up for the one place left.
      await codes(h, ["first@example.com"]).then(([code]) =>
        h.text(newPhone(), `Hi Ambaron! My sign-up code is ${code}`),
      );
      await systemRun(h.ambaron.db, (tx) =>
        listFromForm(tx, {
          email: "listed@example.com",
          addressHash: undefined,
          now: h.clock.now(),
        }),
      );
      const [ordinary] = await codes(h, ["ordinary@example.com"]);
      const [text, invites] = await Promise.all([
        h.text(newPhone(), `Hi Ambaron! My sign-up code is ${ordinary}`),
        inviteNext(database.db, settingsWith(2), { count: 1, now: h.clock.now() }),
      ]);
      // Either the text came first and took the free place, so there was no room to invite, or
      // the invitation came first and holds the place, so the text is listed. Never both.
      expect(text.status === "accepted").toBe(invites.length === 0);
      const room = await roomNow(database.db, settingsWith(2), h.clock.now());
      expect(room.customers + room.held).toBe(2);
      await database.close();
      opened.splice(opened.indexOf(database), 1);
    }
  });

  it("lets an invited person in who texts last, after every ordinary text has been listed", async () => {
    const database = await newDatabase();
    const h = capped(database, 1);
    const [invitedCode] = await codes(h, ["invited@example.com"], true);
    const ordinary = await codes(
      h,
      Array.from({ length: 5 }, (_, i) => `ord${i}@example.com`),
    );
    const early = await Promise.all(
      ordinary.map((code) => h.text(newPhone(), `Hi Ambaron! My sign-up code is ${code}`)),
    );
    expect(early.every((result) => result.status === "turned_away")).toBe(true);
    const last = await h.text(newPhone(), `Hi Ambaron! My sign-up code is ${invitedCode}`);
    expect(last.status).toBe("accepted");
    expect(await customersNow(h)).toBe(1);
  });

  it("runs housekeeping's sweep and inviteNext together many times without a deadlock", async () => {
    const database = await newDatabase();
    const h = capped(database, 1_000);
    await systemRun(h.ambaron.db, async (tx) => {
      for (let i = 0; i < 40; i += 1) {
        await listFromForm(tx, {
          email: `row${i}@example.com`,
          addressHash: undefined,
          now: h.clock.now(),
        });
      }
    });
    const settings = settingsWith(1_000);
    for (let round = 0; round < 15; round += 1) {
      // Each round's invitations run out by the next, so the sweep clears the very rows that
      // inviteNext takes again, oldest first.
      await Promise.all([
        h.ambaron.account.sweep(),
        inviteNext(database.db, settings, { count: 40, now: h.clock.now() }),
        h.ambaron.account.sweep(),
      ]);
      h.clock.advanceMinutes(3 * 24 * 60 + 1);
    }
    expect(await systemRun(h.ambaron.db, (tx) => tx.$count(waitlist))).toBe(40);
  });

  it("runs a form and a first text for the last place at once without a deadlock, and the text takes the place", async () => {
    const database = await newDatabase();
    const h = capped(database, 1);
    const [code] = await codes(h, ["texter@example.com"]);
    const [form, text] = await Promise.all([
      h.ambaron.account.signUp("former@example.com", undefined),
      h.text(newPhone(), `Hi Ambaron! My sign-up code is ${code}`),
    ]);
    // An ordinary sign-up holds no place, so the text is let in whichever runs first; the form
    // gives a sign-up when it read the count before the text's customer, and the waitlist after.
    expect(text.status).toBe("accepted");
    expect(form.ok || form.reason === "full").toBe(true);
    expect(await customersNow(h)).toBe(1);
  });
});
