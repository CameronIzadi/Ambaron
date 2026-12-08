// Every table that holds a customer's id is covered by a buyer's deletion (docs/deletion.md, "The
// rows"), asked of the migrated database itself and not of a list written by hand: a new table
// with a customer id, or a new foreign key to customers, fails here until it is in the deletion's
// declared list or is named below as an exception with its reason.

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { systemRun } from "../src/db/scope.js";
import { PASS_TABLES } from "../src/deletion/door.js";
import { DELETION_ORDER } from "../src/deletion/rows.js";
import { rowsOf } from "./deletion-fixtures.js";
import { freshDatabase, type TestDatabase } from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/**
 * The one exception, written out by name: the Buying Pass's ten older tables. Most hang off
 * customers with no cascade and a stored quote refuses a delete by every role, so a buyer with a
 * row in any of them is refused before anything changes. passes now cascades from customers (the
 * pass's end, 0028_pass_end.sql) and is still named here: ending a live pass and its refund are
 * the Buying Pass stream's part of a deletion, not built here, so its buyer is refused all the
 * same. The Buying Pass stream lifts this before a pass is sold.
 */
const REFUSED_NOT_DELETED = [
  "passes",
  "dealer_threads",
  "dealer_emails",
  "dealer_quotes",
  "dealer_quote_lines",
  "pass_dealers",
  "dealer_send_receipts",
  "dealer_future_questions",
  "dealer_optins",
  "dealer_suppression_sources",
  "dealer_text_lines",
  "dealer_texts",
];

/** The deletion's own row: its customer_id has no foreign key and is set to null when it is done. */
const THE_DELETIONS_OWN = "deletions";

async function ask<Row>(query: ReturnType<typeof sql>): Promise<Row[]> {
  return rowsOf<Row>(await systemRun(database.db, (tx) => tx.execute(query)));
}

describe("the tables a buyer's deletion covers", () => {
  it("takes every table with a customer id or a key to customers from the database, and covers each", async () => {
    const withColumn = await ask<{ table: string }>(sql`
      select table_name as table from information_schema.columns
       where table_schema = 'public' and column_name = 'customer_id'`);
    const keys = await ask<{ table: string; action: string }>(sql`
      select c.conrelid::regclass::text as table, c.confdeltype::text as action
        from pg_constraint c
       where c.contype = 'f' and c.confrelid = 'public.customers'::regclass`);
    const tables = new Set([
      ...withColumn.map((row) => row.table),
      ...keys.map((row) => row.table),
    ]);
    // The list is long enough to mean something.
    expect(tables.size).toBeGreaterThan(25);
    const listed = new Set(DELETION_ORDER.map((entry) => entry.table));
    const cascading = new Set(keys.filter((key) => key.action === "c").map((key) => key.table));
    const uncovered = [...tables].filter(
      (table) =>
        !listed.has(table) &&
        !REFUSED_NOT_DELETED.includes(table) &&
        !cascading.has(table) &&
        table !== THE_DELETIONS_OWN,
    );
    expect(uncovered).toEqual([]);
    // The exception is the door's own list, and no table is both refused and deleted.
    expect([...PASS_TABLES].sort()).toEqual([...REFUSED_NOT_DELETED].sort());
    expect(REFUSED_NOT_DELETED.filter((table) => listed.has(table))).toEqual([]);
    // pass_asks goes by its cascade, as the database says, and is not in the list.
    expect(keys.filter((key) => key.table === "pass_asks")).toEqual([
      { table: "pass_asks", action: "c" },
    ]);
    expect(listed.has("pass_asks")).toBe(false);
    // Eight tables cascade from customers and no other: any other cascade would delete rows the
    // list does not name. pass_asks goes by its cascade. passes cascades and is refused at the door
    // all the same (REFUSED_NOT_DELETED above). dealer_news (the Buying Pass's news of a dealer's
    // run), pass_notices (the pass's notices kept for the catch-up), and pass_plans and
    // pass_plan_dealers (the plan of first emails to dealers and its rows) never decide a
    // deletion: each of their rows names a dealer thread or a pass, which is not null, so a buyer
    // who has one has a row in dealer_threads or passes and is refused at the door before anything
    // changes. pass_waitlist (the Buying Pass's waitlist from the website, docs/pass-waitlist.md) goes by its
    // cascade too: a buyer's row there names nothing but the buyer and a state, so nothing of it
    // decides a deletion, and the row goes with the buyer's customers row. dealer_reply_asks (an
    // email to a dealer waiting for the buyer's YES, docs/dealers.md, "Negotiation") never decides
    // one either: each row names a dealer thread and a pass, neither null, and cascades from both.
    // pass_acceptances (a quote the buyer accepted, docs/dealers.md, "Negotiation") is the same: each
    // row names a pass, a dealer thread and a quote, none null, and cascades from each.
    // plan_grants (the owner plan a purchase grants, docs/pass.md) is the same: each row names the
    // pass that earned it (source_pass_id, not null), so a buyer with one has a row in passes.
    // pass_credits (the free quarter a pass comes with, src/billing/pass-credit.ts) too: each row
    // names its pass (pass_id, not null). reach_asks (the buyer's YES a first text to a dealer or
    // a call waits for, docs/reaching.md) cascades from the buyer, the pass, the thread, the actions
    // and the call it names: one about a text names a pass and a thread, whose buyer the door
    // refuses, and one about a call goes with its voice_calls row, which the list deletes.
    expect([...cascading].sort()).toEqual([
      "dealer_news",
      "dealer_reply_asks",
      "pass_acceptances",
      "pass_asks",
      "pass_credits",
      "pass_notices",
      "pass_plan_dealers",
      "pass_plans",
      "pass_waitlist",
      "passes",
      "plan_grants",
      "reach_asks",
      // Step 4: the repair job's two tables cascade too, and are also named in the list, so the
      // cascade never takes a row the list does not; the door refuses while a job's money is not
      // settled (docs/repair-job.md, "Deletion").
      "repair_job_outcomes",
      "repair_jobs",
    ]);
    expect(listed.has("pass_waitlist")).toBe(false);
    const newsThread = await ask<{ nullable: string }>(sql`
      select is_nullable as nullable from information_schema.columns
       where table_schema = 'public' and table_name = 'dealer_news' and column_name = 'thread_id'`);
    expect(newsThread).toEqual([{ nullable: "NO" }]);
    const grantPass = await ask<{ nullable: string }>(sql`
      select is_nullable as nullable from information_schema.columns
       where table_schema = 'public' and table_name = 'plan_grants' and column_name = 'source_pass_id'`);
    expect(grantPass).toEqual([{ nullable: "NO" }]);
    for (const table of [
      "pass_notices",
      "pass_plans",
      "pass_plan_dealers",
      "pass_acceptances",
      "pass_credits",
    ]) {
      const pass = await ask<{ nullable: string }>(sql`
        select is_nullable as nullable from information_schema.columns
         where table_schema = 'public' and table_name = ${table} and column_name = 'pass_id'`);
      expect(pass).toEqual([{ nullable: "NO" }]);
    }
    // And that pass is a row of passes: a plan points at its pass, and a plan's dealer at its plan
    // and that plan's pass together.
    const planKeys = await ask<{ child: string; parent: string }>(sql`
      select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent
        from pg_constraint c
       where c.contype = 'f'
         and c.conrelid::regclass::text in ('pass_plans', 'pass_plan_dealers')
         and c.confrelid::regclass::text in ('passes', 'pass_plans')`);
    expect(planKeys.map((key) => `${key.child}->${key.parent}`).sort()).toEqual([
      "pass_plan_dealers->pass_plans",
      "pass_plans->passes",
    ]);
  });

  it("follows links one step further: a table that points at a covered table is itself covered, cascades, or is named", async () => {
    // So a new table such as x(message_id references messages), with no customer_id of its own,
    // cannot pass unseen: its rows would hold a buyer's link, and the delete of messages would fail
    // on its key or leave it behind.
    const keys = await ask<{ child: string; parent: string; action: string }>(sql`
      select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent,
             c.confdeltype::text as action
        from pg_constraint c
       where c.contype = 'f'`);
    const toCustomers = keys.filter((key) => key.parent === "customers");
    const covered = new Set([
      ...DELETION_ORDER.map((entry) => entry.table),
      ...REFUSED_NOT_DELETED,
      ...toCustomers.filter((key) => key.action === "c").map((key) => key.child),
      THE_DELETIONS_OWN,
    ]);
    // Named, each with its reason:
    // - signups: a Google account's code names the session whose page showed it
    //   (web_session_id, ON DELETE SET NULL), so deleting the buyer's sessions only empties that
    //   column, and the code itself goes with its Google account (google_account_id, ON DELETE
    //   CASCADE), which the deletion removes (removeAccountRows). A typed sign-up's row names no
    //   session, and a used one is found by the card's email.
    const named: string[] = ["signups"];
    const unseen = keys.filter(
      (key) =>
        covered.has(key.parent) &&
        key.child !== key.parent &&
        !covered.has(key.child) &&
        key.action !== "c" &&
        !named.includes(key.child),
    );
    expect(unseen).toEqual([]);
    // The rule sees such a table: one made here, pointing at messages, is unseen until named.
    const made = keys.concat({ child: "x", parent: "messages", action: "a" });
    expect(
      made.filter(
        (key) =>
          covered.has(key.parent) &&
          !covered.has(key.child) &&
          key.action !== "c" &&
          !named.includes(key.child),
      ),
    ).toEqual([{ child: "x", parent: "messages", action: "a" }]);
  });

  it("names only real tables, each once, ending with customers", async () => {
    const real = new Set(
      (
        await ask<{ table: string }>(sql`
          select table_name as table from information_schema.tables
           where table_schema = 'public' and table_type = 'BASE TABLE'`)
      ).map((row) => row.table),
    );
    const names = DELETION_ORDER.map((entry) => entry.table);
    expect(names.filter((name) => !real.has(name))).toEqual([]);
    expect(new Set(names).size).toBe(names.length);
    expect(names.at(-1)).toBe("customers");
    expect(DELETION_ORDER.at(-1)?.found).toBe("id");
    // Only listing_calls is kept, with both of its ids taken off.
    expect(DELETION_ORDER.filter((entry) => entry.does !== "delete")).toEqual([
      {
        table: "listing_calls",
        found: "customer_id",
        does: { unlink: ["customer_id", "search_id"] },
      },
    ]);
  });

  it("deletes each table before every table its foreign keys point at, as the database's keys say", async () => {
    const keys = await ask<{ child: string; parent: string }>(sql`
      select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent
        from pg_constraint c
       where c.contype = 'f'`);
    const position = new Map(DELETION_ORDER.map((entry, at) => [entry.table, at]));
    const deleted = new Set(
      DELETION_ORDER.filter((entry) => entry.does === "delete").map((entry) => entry.table),
    );
    const wrong = keys.filter((key) => {
      const [child, parent] = [position.get(key.child), position.get(key.parent)];
      // A table that points at itself (a replaced search) is deleted in one statement.
      if (child === undefined || parent === undefined || key.child === key.parent) {
        return false;
      }
      // A kept row must have let go of its parent before the parent is deleted.
      return deleted.has(key.parent) && child > parent;
    });
    expect(wrong).toEqual([]);
  });
});
