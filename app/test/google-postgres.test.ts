// Tying a Google account while a text uses up another of its codes, with several connections at
// once (docs/account.md, "Signing in with Google", the locks). Only a real Postgres server can show
// it: PGlite has one connection, so there every transaction already waits for the one before.
// Skipped unless TEST_DATABASE_URL names a server (freshDatabase in helpers.ts).
//
// The order the two must not take in opposite ways: a text's ingest takes the cap's lock, claims
// the code's row and, once its event is stored, writes the Google account's row; a tie (the phone's
// YES, or Connect Google) writes the account's row and then ends the account's codes. Without the
// cap's lock first in the tie, each could hold the row the other waits for.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { GOOGLE_CODE_LIFE_MS } from "../src/account/google-store.js";
import { signUpText, storeSignUp } from "../src/account/signups.js";
import type { Database } from "../src/db/client.js";
import { lockArrival } from "../src/db/queries.js";
import { customerIdentities, googleAccounts, signups, webSessions } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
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

/** A promise and the function that settles it, so a test can hold a transaction open. */
function gate(): { opened: Promise<void>; open(): void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

async function count(database: Database, query: ReturnType<typeof sql>): Promise<number> {
  const [row] = (await database.db.execute(query)) as unknown as { n: number }[];
  return row?.n ?? 0;
}

/** Sessions of this database waiting for a lock of any kind right now. */
function waitingForAny(database: Database): Promise<number> {
  return count(
    database,
    sql`select count(distinct l.pid)::int as n
          from pg_locks l join pg_stat_activity a on a.pid = l.pid
         where not l.granted and a.datname = current_database()`,
  );
}

/** Sessions of this database waiting for an advisory lock right now. */
function waitingForAdvisory(database: Database): Promise<number> {
  return count(
    database,
    sql`select count(*)::int as n from pg_locks
         where locktype = 'advisory' and not granted
           and database = (select oid from pg_database where datname = current_database())`,
  );
}

async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting until ${what}`);
}

/** A promise's outcome as a value, so one that ends early is never an unhandled rejection. */
function settled<T>(running: Promise<T>): Promise<PromiseSettledResult<T>> {
  return running.then(
    (value) => ({ status: "fulfilled", value }),
    (reason: unknown) => ({ status: "rejected", reason }),
  );
}

/** The server's SQLSTATE inside what the code threw (the query's error, or its cause). */
function sqlState(error: unknown): string | undefined {
  let at: unknown = error;
  for (let depth = 0; depth < 5 && at && typeof at === "object"; depth += 1) {
    const { code } = at as { code?: unknown };
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      return code;
    }
    at = (at as { cause?: unknown }).cause;
  }
  return undefined;
}

/** How each ended, with the SQLSTATE of any that threw: "40P01" is a deadlock. */
function outcomes(ended: Record<string, PromiseSettledResult<unknown>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(ended).map(([name, outcome]) => [
      name,
      outcome.status === "fulfilled"
        ? "fulfilled"
        : `rejected ${sqlState(outcome.reason) ?? String(outcome.reason)}`,
    ]),
  );
}

/** A Google account that signed in and has no phone yet, and two of its live codes. */
async function accountWithTwoCodes(h: Harness) {
  const sub = `google-sub-${randomUUID()}`;
  const email = "dana@gmail.com";
  return systemRun(h.ambaron.db, async (tx) => {
    const [account] = await tx
      .insert(googleAccounts)
      .values({ sub, email, emailAuthoritative: true })
      .returning({ id: googleAccounts.id });
    if (!account) {
      throw new Error("the Google account was not made");
    }
    const code = () =>
      storeSignUp(tx, {
        email,
        addressHash: undefined,
        now: h.clock.now(),
        googleAccountId: account.id,
        lifeMs: GOOGLE_CODE_LIFE_MS,
      });
    return { id: account.id, sub, email, first: await code(), second: await code() };
  });
}

async function customerOf(h: Harness, phone: string): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ customerId: customerIdentities.customerId })
      .from(customerIdentities)
      .where(eq(customerIdentities.value, phone)),
  );
  if (!row) {
    throw new Error("no such customer");
  }
  return row.customerId;
}

function accepted(result: Awaited<ReturnType<Harness["text"]>>): string {
  if (result.status !== "accepted") {
    throw new Error(`the text was not taken: ${result.status}`);
  }
  return result.eventId;
}

async function accountRow(h: Harness, id: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(googleAccounts).where(eq(googleAccounts.id, id)),
  );
  return row;
}

/** The account's codes that would still work now: unused and not run out. */
async function liveCodes(h: Harness, accountId: string): Promise<number> {
  return systemRun(h.ambaron.db, (tx) =>
    tx.$count(
      signups,
      sql`${signups.googleAccountId} = ${accountId} and ${signups.usedAt} is null and ${signups.expiresAt} > ${h.clock.now().toISOString()}::timestamptz`,
    ),
  );
}

/**
 * The interleaving that deadlocked: another buyer, C, texts the account's second code, and their
 * ingest is held at C's arrival lock by a holder on a third connection, after it has taken the
 * cap's lock and claimed the code's row and before it writes the account's row. The tie is started
 * then, and the server is asked until it shows the tie waiting too; then the holder lets go.
 * Returns how each ended, and how many of the two were waiting for an advisory lock just before
 * the holder let go (two when the tie waits for the cap's lock, holding nothing of the account's).
 */
async function textDuringTie<T>(
  database: Database,
  h: Harness,
  input: { phone: string; customerId: string; code: string },
  tie: () => Promise<T>,
) {
  const held = gate();
  const letGo = gate();
  const holder = systemRun(database.db, async (tx) => {
    await lockArrival(tx, input.customerId);
    held.open();
    await letGo.opened;
  });
  let started: [Promise<PromiseSettledResult<unknown>>, Promise<PromiseSettledResult<T>>];
  let advisory = 0;
  try {
    await held.opened;
    const text = settled(h.text(input.phone, signUpText(input.code)));
    await until(
      async () => (await waitingForAny(database)) === 1,
      "the text waits at the arrival lock",
    );
    const tied = settled(tie());
    await until(async () => (await waitingForAny(database)) === 2, "the tie waits too");
    advisory = await waitingForAdvisory(database);
    started = [text, tied];
  } finally {
    letGo.open();
    await holder;
  }
  const [text, tied] = await Promise.all(started);
  return { ended: outcomes({ text, tie: tied }), text, tied, advisory };
}

describe.skipIf(!onServer)("tying a Google account on a real Postgres server", () => {
  it("never deadlocks Connect Google with a text that uses up another of the account's codes", async () => {
    const database = await newDatabase();
    const h = harness(database, { script: replyOnce("Hi!"), queueMode: "manual" });
    const account = await accountWithTwoCodes(h);
    // B connects Google from a session a texted link started; C texts one of its codes.
    const phoneB = newPhone();
    accepted(await h.text(phoneB, "hello"));
    const buyerB = await customerOf(h, phoneB);
    const phoneC = newPhone();
    accepted(await h.text(phoneC, "hello"));
    const buyerC = await customerOf(h, phoneC);
    const [session] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .insert(webSessions)
        .values({
          customerId: buyerB,
          secretHash: randomUUID(),
          expiresAt: new Date(h.clock.now().getTime() + 24 * 60 * 60_000),
          lastUsedAt: h.clock.now(),
        })
        .returning({ id: webSessions.id }),
    );
    if (!session) {
      throw new Error("the session was not made");
    }

    const run = await textDuringTie(
      database,
      h,
      { phone: phoneC, customerId: buyerC, code: account.second },
      () =>
        h.ambaron.account.googleConnect(
          { customerId: buyerB, sessionId: session.id },
          { sub: account.sub, email: account.email, authoritative: true },
        ),
    );

    expect(run.ended).toEqual({ text: "fulfilled", tie: "fulfilled" });
    // The tie waited for the cap's lock, an advisory lock, with nothing of the account's held.
    expect(run.advisory).toBe(2);
    expect(run.tied).toEqual({ status: "fulfilled", value: "connected" });
    // The text went first: its code is used up and its question recorded, and then Connect made
    // the account B's, cleared the question and ended the first code, which nobody used.
    expect(await accountRow(h, account.id)).toMatchObject({
      customerId: buyerB,
      askedCustomerId: null,
      askedEventId: null,
    });
    expect(await liveCodes(h, account.id)).toBe(0);
  });

  it("never deadlocks the phone's YES with a text that uses up another of the account's codes", async () => {
    const database = await newDatabase();
    const h = harness(database, { script: replyOnce("Hi!"), queueMode: "manual" });
    const account = await accountWithTwoCodes(h);
    // B texts the first code, is asked the question, and replies YES; C texts the second code.
    const phoneB = newPhone();
    await h.ambaron.runner.processEvent(accepted(await h.text(phoneB, signUpText(account.first))));
    const buyerB = await customerOf(h, phoneB);
    expect(await accountRow(h, account.id)).toMatchObject({ askedCustomerId: buyerB });
    const phoneC = newPhone();
    accepted(await h.text(phoneC, "hello"));
    const buyerC = await customerOf(h, phoneC);
    h.clock.advanceMinutes(1);
    const yes = accepted(await h.text(phoneB, "YES"));

    const run = await textDuringTie(
      database,
      h,
      { phone: phoneC, customerId: buyerC, code: account.second },
      () => h.ambaron.runner.processEvent(yes),
    );

    expect(run.ended).toEqual({ text: "fulfilled", tie: "fulfilled" });
    expect(run.advisory).toBe(2);
    // The text went first, and its question to C is the account's latest: B's YES no longer
    // answers the account's question and ties nothing, as for any newer question.
    expect(await accountRow(h, account.id)).toMatchObject({
      customerId: null,
      askedCustomerId: buyerC,
    });
    expect(await liveCodes(h, account.id)).toBe(0);
  });
});
