// The sign-up cap with several connections at once (docs/waitlist.md): the last place is taken
// once, by the form and at the first text. Only a real Postgres server can show it: PGlite has
// one connection, so there every transaction already waits for the one before. Skipped unless
// TEST_DATABASE_URL names a server (freshDatabase in helpers.ts).

import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { storeSignUp } from "../src/account/signups.js";
import type { Database } from "../src/db/client.js";
import { customerIdentities, customers, signups, waitlist } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase, harness, newPhone, replyOnce } from "./helpers.js";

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

describe.skipIf(!onServer)("the sign-up cap on a real Postgres server", () => {
  it("gives the last places to exactly as many forms as there are places, all at once", async () => {
    const database = await newDatabase();
    const h = capped(database, 3);
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        h.ambaron.account.signUp(`racer${i}@example.com`, undefined),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(3);
    expect(results.filter((result) => !result.ok && result.reason === "full")).toHaveLength(9);
    const stored = await systemRun(h.ambaron.db, async (tx) => ({
      signups: await tx.$count(signups),
      listed: await tx.$count(waitlist),
    }));
    expect(stored).toEqual({ signups: 3, listed: 9 });
  });

  it("makes one customer when two first texts arrive at once for the last place", async () => {
    const database = await newDatabase();
    const h = capped(database, 1);
    const codes = await systemRun(h.ambaron.db, async (tx) => [
      await storeSignUp(tx, {
        email: "one@example.com",
        addressHash: undefined,
        now: h.clock.now(),
      }),
      await storeSignUp(tx, {
        email: "two@example.com",
        addressHash: undefined,
        now: h.clock.now(),
      }),
    ]);
    const results = await Promise.all(
      codes.map((code) => h.text(newPhone(), `Hi Ambaron! My sign-up code is ${code}`)),
    );
    expect(results.map((result) => result.status).sort()).toEqual(["accepted", "turned_away"]);
    expect(results.find((result) => result.status === "turned_away")).toMatchObject({
      waitlisted: true,
    });
    const stored = await systemRun(h.ambaron.db, async (tx) => ({
      customers: await tx.$count(customers),
      phones: await tx.$count(customerIdentities, sql`${customerIdentities.kind} = 'phone'`),
      listed: await tx.$count(waitlist),
    }));
    expect(stored).toEqual({ customers: 1, phones: 1, listed: 1 });
  });

  it("lets a form and a first text race for the last place without a deadlock, and one wins", async () => {
    const database = await newDatabase();
    const h = capped(database, 1);
    const code = await systemRun(h.ambaron.db, (tx) =>
      storeSignUp(tx, {
        email: "texter@example.com",
        addressHash: undefined,
        // Out of the hold, so the form sees a free place until the text makes its customer.
        now: new Date(h.clock.now().getTime() - 2 * 60 * 60_000),
      }),
    );
    const [form, text] = await Promise.all([
      h.ambaron.account.signUp("former@example.com", undefined),
      h.text(newPhone(), code),
    ]);
    // Either the form took the place and the text is still let in (the text counts customers
    // only: the place a sign-up holds is for someone like it), or the text came first and the
    // form is full. Never both refused, and never an error.
    expect(text.status).toBe("accepted");
    expect(form.ok || (!form.ok && form.reason === "full")).toBe(true);
  });
});
