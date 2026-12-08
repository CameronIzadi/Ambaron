// What a migrated database itself holds to: the run role and its rights, the kinds of
// action every part of the runtime records, and which column only the owner role may set.

import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { desc, eq, type SQL, sql } from "drizzle-orm";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { failureText } from "../src/config.js";
import { createDatabase, type Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { RunRoleRefused } from "../src/db/run-role.js";
// Step 4: owner agent.
import { coveredCars, ownerSavings, shopEstimates } from "../src/db/schema/household.js";
import { deletions, ownerFaults, pictureUploads } from "../src/db/schema/live.js";
// Step 4: owner alerts.
import {
  vehicleAlertPrefs,
  vehicleRecallCampaigns,
  vehicleRenewals,
  vehicleWatch,
} from "../src/db/schema/ownership.js";
import {
  dealerEmails,
  dealerThreads,
  passCredits,
  passes,
  passNotices,
  planGrants,
} from "../src/db/schema/pass.js";
import { shopSearches } from "../src/db/schema/shops.js";
import { householdCars } from "../src/db/schema/vehicles.js";
import {
  type ActionKind,
  type ActionStatus,
  actions,
  billingAccounts,
  conversations,
  customers,
  events,
  listingCalls,
  listings,
  observations,
  type PaidPlan,
  type Plan,
  runs,
  searches,
  type Trust,
  tasks,
} from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { openThread } from "../src/dealers/threads.js";
import { carryShown, storeListings } from "../src/listings/store.js";
import type { CleanListing } from "../src/listings/types.js";
import { activateReadBack } from "../src/searches/store.js";
import { freshDatabase, refusal } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

let counter = 0;
function unique(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}`;
}

/** An ended pass of the buyer's, as the owner stores one, for a refund to name. */
async function addPass(scope: Scope): Promise<string> {
  const [row] = await systemRun(database.db, (tx) =>
    tx
      .insert(passes)
      .values({
        customerId: scope.customerId,
        provider: "stand-in",
        providerSessionId: unique("cs_pass"),
        offeredAt: new Date(),
        status: "ended",
        endReason: "checkout_expired",
        endedAt: new Date(),
      })
      .returning({ id: passes.id }),
  );
  return row?.id ?? "";
}

async function newScope(): Promise<Scope> {
  const [customer] = await systemRun(database.db, (tx) =>
    tx.insert(customers).values({}).returning({ id: customers.id }),
  );
  return customerScope(database.db, customer?.id ?? "");
}

/** An action of the buyer's, of any kind, as a run would record it. */
async function addAction(
  scope: Scope,
  kind: ActionKind,
  payload: Record<string, unknown> = {},
  // An email to a dealer is written approved and moves forward from there (0012's trigger).
  status: ActionStatus = kind === "email.send" ? "approved" : "sent",
): Promise<string> {
  const [row] = await scope.run((tx) =>
    tx
      .insert(actions)
      .values({
        customerId: scope.customerId,
        kind,
        idempotencyKey: unique("key"),
        payload,
        status,
        policyReason: "for a test",
      })
      .returning({ id: actions.id }),
  );
  if (!row) {
    throw new Error("could not add the action");
  }
  return row.id;
}

describe("the kinds of action a migrated database accepts", () => {
  it("records every kind that is left, and refuses the call, the booking kinds and an unknown one", async () => {
    const scope = await newScope();
    for (const kind of [
      "message.send",
      "payment.make",
      "signin.link",
      "contact.share",
      "email.send",
      "mail.send",
    ] as const) {
      const actionId = await addAction(scope, kind);
      const [kept] = await scope.run((tx) =>
        tx.select().from(actions).where(eq(actions.id, actionId)),
      );
      expect(kept?.kind).toBe(kind);
    }
    // A refund of a Buying Pass is a kind the database takes, and only the owner records one
    // (pass_end_rights's trigger): a run that tried would be paying the buyer back on its own word.
    const passId = await addPass(scope);
    expect(
      await refusal(addAction(scope, "refund.make", { passId, case: "our_failure" }, "approved")),
    ).toContain("only the owner records a refund");
    const [refund] = await systemRun(database.db, (tx) =>
      tx
        .insert(actions)
        .values({
          customerId: scope.customerId,
          kind: "refund.make",
          idempotencyKey: unique("key"),
          payload: { passId, case: "our_failure" },
          status: "failed",
          policyReason: "for a test",
        })
        .returning({ kind: actions.kind }),
    );
    expect(refund?.kind).toBe("refund.make");
    for (const kind of ["call.place", "booking.make", "booking.cancel", "booking.move"]) {
      expect(await refusal(addAction(scope, kind as ActionKind)), kind).toMatch(
        /actions_kind_check/,
      );
    }
  });
});

/** The rows of a plain query, whichever driver ran it: PGlite and postgres hand them back differently. */
async function rowsOf<Row>(query: SQL): Promise<Row[]> {
  const result: unknown = await systemRun(database.db, (tx) => tx.execute(query));
  return (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Row[];
}

/** Everything a role may do in this database and every policy that names it. */
async function rightsOf(role: string): Promise<string[]> {
  const rows = await rowsOf<{ line: string }>(
    sql.raw(`
    select 'table ' || c.relname || ' ' || a.privilege_type as line
      from pg_class c, aclexplode(c.relacl) a
     where a.grantee = '${role}'::regrole
    union all
    select 'column ' || c.relname || '.' || t.attname || ' ' || a.privilege_type
      from pg_attribute t join pg_class c on c.oid = t.attrelid, aclexplode(t.attacl) a
     where a.grantee = '${role}'::regrole
    union all
    select 'function ' || p.proname || ' ' || a.privilege_type
      from pg_proc p, aclexplode(p.proacl) a
     where a.grantee = '${role}'::regrole
    union all
    select 'schema ' || n.nspname || ' ' || a.privilege_type
      from pg_namespace n, aclexplode(n.nspacl) a
     where a.grantee = '${role}'::regrole
    union all
    select 'policy ' || tablename || '.' || policyname || ' ' || cmd || ' ' || roles::text
      from pg_policies
     where '${role}' = any (roles)
    order by 1
  `),
  );
  return rows.map((row) => row.line);
}

/** The tables that hold a customer's rows, each with a row-security policy, in name order. */
const SCOPED_TABLES = [
  "actions",
  "approvals",
  "billing_accounts",
  "conversations",
  // Step 4: owner agent (docs/owner-agent.md).
  "covered_cars",
  "customer_cards",
  "customer_identities",
  "customers",
  "dealer_emails",
  "dealer_future_questions",
  "dealer_news",
  "dealer_optins",
  "dealer_quote_lines",
  "dealer_quotes",
  "dealer_reply_asks",
  "dealer_send_receipts",
  "dealer_suppression_sources",
  "dealer_text_lines",
  "dealer_texts",
  "dealer_threads",
  "events",
  "google_accounts",
  "household_cars",
  "listing_calls",
  "listings",
  "messages",
  "observations",
  // Step 4: owner agent.
  "owner_savings",
  "pass_acceptances",
  "pass_asks",
  "pass_credits",
  "pass_dealers",
  "pass_notices",
  "pass_plan_dealers",
  "pass_plans",
  "passes",
  "plan_grants",
  "reach_asks",
  // Step 4: the repair job (docs/repair-job.md).
  "repair_job_outcomes",
  "repair_jobs",
  "run_steps",
  "runs",
  "searches",
  // Step 4: a customer's searches for repair shops, questions and calls (docs/shops.md).
  "shop_call_asks",
  "shop_calls",
  // Step 4: owner agent.
  "shop_estimates",
  "shop_searches",
  "signin_links",
  "tasks",
  "timers",
  // Step 4: owner alerts.
  "vehicle_alert_prefs",
  "vehicle_recall_campaigns",
  "vehicle_renewals",
  "vehicle_watch",
  "voice_calls",
  "web_sessions",
];

/**
 * The shared tables: no customer id, the same for every buyer, each with one policy that lets the
 * run role read every row and nothing else (docs/dealers.md, "The dealer list").
 */
const SHARED_TABLES = [
  "dealer_suppressions",
  "dealers",
  // Step 4: Ambaron's own list of repair shops (docs/shops.md).
  "shops",
];

describe("the run role after the migrations", () => {
  it("is ambaron_app, and the user that migrated is a member of it", async () => {
    const [row] = await rowsOf<{ member: boolean }>(sql`
      select exists (
        select from pg_auth_members m
        where m.roleid = (select oid from pg_roles where rolname = 'ambaron_app')
          and m.member = (select oid from pg_roles where rolname = current_user)
      ) as member`);
    // Asked of pg_auth_members: pg_has_role says yes to a superuser that is not a member.
    expect(row?.member).toBe(true);
  });

  it("has its rights and its policies under that name only", async () => {
    const rights = await rightsOf("ambaron_app");
    // One policy for each table with row security that holds a customer id, and each names
    // the run role alone.
    const policies = rights.filter((line) => line.startsWith("policy "));
    expect(policies.length).toBe(SCOPED_TABLES.length + SHARED_TABLES.length);
    for (const line of policies) {
      expect(line).toMatch(/\{ambaron_app\}$/);
    }
    expect(rights).toContain("table messages SELECT");
    expect(rights).toContain("table messages INSERT");
    expect(rights).not.toContain("table messages UPDATE");
    expect(rights).toContain("schema public USAGE");
    expect(rights).toContain("function app_customer_id EXECUTE");
    expect(rights.some((line) => line.startsWith("column "))).toBe(true);
  });

  it("has no right at all, in effect, on the website's tables and the Google accounts behind them", async () => {
    // AGENTS.md, rule 13: only owner-role code reaches these. google_accounts holds an
    // account on the website, opened by Google or a mailed code, tied to a buyer or not yet, and its
    // question on a phone.
    const rights = await rightsOf("ambaron_app");
    for (const table of ["google_accounts", "web_sessions", "signups", "signin_links"]) {
      expect(
        rights.filter(
          (line) => line.startsWith(`table ${table} `) || line.startsWith(`column ${table}.`),
        ),
        table,
      ).toEqual([]);
      for (const right of [
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "TRUNCATE",
        "REFERENCES",
        "TRIGGER",
      ]) {
        const [row] = await rowsOf<{ held: boolean }>(
          sql.raw(
            `select has_table_privilege('ambaron_app', 'public.${table}', '${right}') as held`,
          ),
        );
        expect(row?.held, `${table} ${right}`).toBe(false);
      }
    }
  });

  it("has one policy on exactly these tables, each holding a row to the customer of the scope", async () => {
    const policies = await rowsOf<{
      table: string;
      name: string;
      cmd: string;
      roles: string;
      qual: string;
      check: string;
    }>(sql`
      select tablename as table, policyname as name, cmd, roles::text as roles,
             qual, with_check as check
        from pg_policies where schemaname = 'public' order by tablename, policyname`);
    const shared = policies.filter((policy) => SHARED_TABLES.includes(policy.table));
    expect(shared).toEqual(
      SHARED_TABLES.map((table) => ({
        table,
        name: "shared_read",
        cmd: "SELECT",
        roles: "{ambaron_app}",
        qual: "true",
        check: null,
      })),
    );
    const scoped = policies.filter((policy) => !SHARED_TABLES.includes(policy.table));
    expect(scoped.map((policy) => policy.table)).toEqual(SCOPED_TABLES);
    for (const policy of scoped) {
      const column = policy.table === "customers" ? "id" : "customer_id";
      expect(policy).toEqual({
        table: policy.table,
        name: "customer_scope",
        cmd: "ALL",
        roles: "{ambaron_app}",
        qual: `(${column} = app_customer_id())`,
        check: `(${column} = app_customer_id())`,
      });
    }
    // And every table in the schema has row security on, so a table without a policy is closed.
    const open = await rowsOf<{ name: string }>(sql`
      select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`);
    expect(open).toEqual([]);
  });

  it("lets a run open its scope and see only its own customer", async () => {
    const [buyer, other] = [await newScope(), await newScope()];
    const run = await buyer.run(async (tx) => {
      const who = await tx.execute(sql`select current_user::text as name`);
      const rows = (Array.isArray(who) ? who : (who as { rows: unknown[] }).rows) as {
        name: string;
      }[];
      const seen = await tx.select({ id: customers.id }).from(customers);
      return { name: rows[0]?.name, seen: seen.map((row) => row.id) };
    });
    expect(run).toEqual({ name: "ambaron_app", seen: [buyer.customerId] });
    expect(run.seen).not.toContain(other.customerId);
  });
});

// Roles belong to the whole server, so a second database on one server meets a run role
// that the first one made. These always use the in-process database, never the server
// that TEST_DATABASE_URL names, because they make a role by hand.
describe("the migrations, where the run role is already there", () => {
  async function migrateAfter(setUp: string[]): Promise<{
    rights: string[];
    memberships: number;
    close(): Promise<void>;
  }> {
    const local = createDatabase();
    try {
      for (const statement of setUp) {
        await local.db.execute(sql.raw(statement));
      }
      await local.migrate();
      const ask = async <Row>(query: SQL) =>
        ((await local.db.execute(query)) as unknown as { rows: Row[] }).rows;
      const [count] = await ask<{ n: number }>(sql`
        select count(*)::int as n from pg_auth_members m
        where m.roleid = (select oid from pg_roles where rolname = 'ambaron_app')
          and m.member = (select oid from pg_roles where rolname = current_user)`);
      const rights = await ask<{ line: string }>(sql`
        select 'table ' || c.relname || ' ' || a.privilege_type as line
          from pg_class c, aclexplode(c.relacl) a
         where a.grantee = 'ambaron_app'::regrole
         order by 1`);
      return {
        rights: rights.map((row) => row.line),
        memberships: count?.n ?? 0,
        close: () => local.close(),
      };
    } catch (error) {
      await local.close().catch(() => {});
      throw error;
    }
  }

  it("makes the user a member when an ordinary role is there and the user is not", async () => {
    const after = await migrateAfter(["create role ambaron_app nologin"]);
    try {
      expect(after.memberships).toBe(1);
      expect(after.rights).toContain("table messages INSERT");
    } finally {
      await after.close();
    }
  });

  it("changes nothing about the membership when the user is a member already", async () => {
    const after = await migrateAfter([
      "create role ambaron_app nologin",
      "grant ambaron_app to current_user",
    ]);
    try {
      expect(after.memberships).toBe(1);
      expect(after.rights).toContain("table messages INSERT");
    } finally {
      await after.close();
    }
  });
});

describe("the migrations, where the run role is already there with too many rights", () => {
  // Row security is all that keeps one buyer's rows from another's. A role that skips it,
  // or can make roles, databases or replication connections, is refused by name and in
  // fixed words, not trusted because it is called ambaron_app.
  const TOO_MANY =
    "the role ambaron_app already exists with rights a run must not have: it must not be a superuser or have LOGIN, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION";
  for (const right of ["bypassrls", "superuser", "createrole", "createdb", "replication"]) {
    it(`stops when the role has ${right.toUpperCase()}`, async () => {
      const local = createDatabase();
      try {
        await local.db.execute(sql.raw(`create role ambaron_app nologin ${right}`));
        expect(await refusal(local.migrate())).toContain(TOO_MANY);
      } finally {
        await local.close();
      }
    });
  }

  // A run role that can log in could be reached with no customer chosen by our code.
  it("stops when the role can LOGIN", async () => {
    const local = createDatabase();
    try {
      await local.db.execute(sql.raw("create role ambaron_app login"));
      expect(await refusal(local.migrate())).toContain(TOO_MANY);
    } finally {
      await local.close();
    }
  });
});

// A hosted Postgres gives the database's owner CREATEROLE and CREATEDB and not superuser. On
// PostgreSQL 16 or later such a user that makes a role is given it back with ADMIN but
// without SET, and 0001's own block then cannot enter it. src/db/run-role.ts prepares the
// role before the migrations run. These always use the in-process database, because they
// make roles and change the session's user.
describe("the migrations, run by a database owner that is not a superuser", () => {
  const CANNOT_ENTER =
    "the user that runs the migrations cannot enter the role ambaron_app: its membership must allow SET";

  /** A fresh in-process database whose session now runs as an owner like a hosted one. */
  async function asHostedOwner(before: string[] = []): Promise<Database> {
    const local = createDatabase();
    try {
      for (const statement of [
        "create role hosted_owner login createrole createdb",
        `do $$ begin execute format('alter database %I owner to hosted_owner', current_database()); end $$`,
        ...before,
        // SET SESSION AUTHORIZATION and not SET ROLE: membership is checked against the
        // session's user, so a SET ROLE alone would not meet the fault. PGlite has one
        // connection, so this holds for everything the database does from here on.
        "set session authorization hosted_owner",
      ]) {
        await local.db.execute(sql.raw(statement));
      }
      return local;
    } catch (error) {
      await local.close().catch(() => {});
      throw error;
    }
  }

  async function ask<Row>(local: Database, query: SQL): Promise<Row[]> {
    return ((await local.db.execute(query)) as unknown as { rows: Row[] }).rows;
  }

  /** Who a run in the scope of one of two customers the owner made is, and whom it sees. */
  async function enterScope(local: Database): Promise<{ name: string | undefined; ok: boolean }> {
    const made = await systemRun(local.db, (tx) =>
      tx.insert(customers).values([{}, {}]).returning({ id: customers.id }),
    );
    const [mine, theirs] = made.map((row) => row.id);
    const scope = customerScope(local.db, mine ?? "");
    const run = await scope.run(async (tx) => {
      const who = (await tx.execute(sql`select current_user::text as name`)) as unknown as {
        rows: { name: string }[];
      };
      const seen = await tx.select({ id: customers.id }).from(customers);
      return { name: who.rows[0]?.name, seen: seen.map((row) => row.id) };
    });
    return {
      name: run.name,
      ok: run.seen.length === 1 && run.seen[0] === mine && !run.seen.includes(theirs ?? ""),
    };
  }

  it("migrates, and a run can enter its scope and see only its own customer", async () => {
    const local = await asHostedOwner();
    try {
      await local.migrate();
      const [me] = await ask<{ name: string; rolsuper: boolean }>(
        local,
        sql`select current_user::text as name, rolsuper from pg_roles where rolname = current_user`,
      );
      expect(me).toEqual({ name: "hosted_owner", rolsuper: false });
      const memberships = await ask<{ set: boolean }>(
        local,
        sql`select m.set_option as set from pg_auth_members m
             where m.roleid = 'ambaron_app'::regrole
               and m.member = (select oid from pg_roles where rolname = current_user)`,
      );
      expect(memberships.some((row) => row.set)).toBe(true);
      expect(await enterScope(local)).toEqual({ name: "ambaron_app", ok: true });
      // And a second migration, as at the next deploy, changes nothing and still works.
      await local.migrate();
      expect(await enterScope(local)).toEqual({ name: "ambaron_app", ok: true });
    } finally {
      await local.close();
    }
  });

  it("fails in 0001 itself in that setup when the step before the migrations is skipped", async () => {
    // The control: proves the test above meets the fault and does not pass by accident.
    const local = await asHostedOwner();
    try {
      const folder = fileURLToPath(new URL("../drizzle", import.meta.url));
      const drizzleOnly = migratePglite(
        local.db as unknown as PgliteDatabase<Record<string, never>>,
        {
          migrationsFolder: folder,
        },
      );
      expect(await refusal(drizzleOnly)).toContain("its membership must allow SET");
    } finally {
      await local.close();
    }
  });

  it("migrates when the role is there already with a membership that cannot SET it", async () => {
    // What a first failed attempt leaves behind: the owner made the role, and the server
    // gave it back with ADMIN and without SET.
    const local = await asHostedOwner();
    try {
      await local.db.execute(sql.raw("create role ambaron_app nologin"));
      const [before] = await ask<{ set: boolean; admin: boolean }>(
        local,
        sql`select m.set_option as set, m.admin_option as admin from pg_auth_members m
             where m.roleid = 'ambaron_app'::regrole
               and m.member = (select oid from pg_roles where rolname = current_user)`,
      );
      expect(before).toEqual({ set: false, admin: true });
      await local.migrate();
      expect(await enterScope(local)).toEqual({ name: "ambaron_app", ok: true });
    } finally {
      await local.close();
    }
  });

  it("stops in fixed words when the owner may not grant a role someone else made", async () => {
    // Another database's owner on the same server made the role: this owner has no ADMIN
    // on it and cannot make itself a member.
    const local = await asHostedOwner(["create role ambaron_app nologin"]);
    try {
      expect(await refusal(local.migrate())).toContain(CANNOT_ENTER);
    } finally {
      await local.close();
    }
  });

  it("migrates when the owner may not grant the role and can enter it through a group", async () => {
    // Someone else made the role and gave this owner a membership that cannot SET it, and a
    // way in through a group. Entering the role is what counts, not who may grant it.
    const local = await asHostedOwner([
      "create role ambaron_app nologin",
      "create role deploy_group nologin",
      "grant ambaron_app to deploy_group with set true, inherit false",
      "grant deploy_group to hosted_owner with set true, inherit false",
      "grant ambaron_app to hosted_owner with set false, inherit false",
    ]);
    try {
      await local.migrate();
      expect(await enterScope(local)).toEqual({ name: "ambaron_app", ok: true });
    } finally {
      await local.close();
    }
  });

  it("says which refusal it was in words an entry point may print", async () => {
    // The database gives every RAISE the same code, so the code alone would not tell the
    // person migrating what to put right.
    const local = await asHostedOwner(["create role ambaron_app nologin"]);
    try {
      const error = await local.migrate().then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(RunRoleRefused);
      expect((error as Error).message).toBe(CANNOT_ENTER);
      expect((error as Error).cause).toBeUndefined();
      expect(failureText(error)).toBe(CANNOT_ENTER);
    } finally {
      await local.close();
    }
  });
});

describe("the run role, checked again at every migration", () => {
  const TOO_MANY =
    "the role ambaron_app already exists with rights a run must not have: it must not be a superuser or have LOGIN, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION";

  it("is refused when it is a member of another role", async () => {
    const local = createDatabase();
    try {
      for (const statement of [
        "create role ambaron_app nologin",
        "create role some_group nologin",
        "grant some_group to ambaron_app",
      ]) {
        await local.db.execute(sql.raw(statement));
      }
      expect(await refusal(local.migrate())).toContain(
        "the role ambaron_app is a member of another role: a run must have only the rights the migrations grant it",
      );
    } finally {
      await local.close();
    }
  });

  it("is refused at the next deploy when it was given BYPASSRLS after the first", async () => {
    const local = createDatabase();
    try {
      await local.migrate();
      await local.db.execute(sql.raw("alter role ambaron_app bypassrls"));
      expect(await refusal(local.migrate())).toContain(TOO_MANY);
    } finally {
      await local.close();
    }
  });
});

describe("what the run role may do in effect, not only what is granted to it by name", () => {
  // Rights reach a role directly, through PUBLIC, or through a role it is a member of. The
  // tests above read direct grants. These ask the server what the role may do in the end.
  const TABLE_RIGHTS = [
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "TRUNCATE",
    "REFERENCES",
    "TRIGGER",
  ];

  it("has on every table in public exactly the rights granted to it directly", async () => {
    const rows = await rowsOf<{
      table: string;
      right: string;
      effective: boolean;
      direct: boolean;
    }>(
      sql.raw(`
      select c.relname as table, r.right_name as right,
             has_table_privilege('ambaron_app', c.oid, r.right_name) as effective,
             exists (
               select from aclexplode(c.relacl) a
                where a.grantee = 'ambaron_app'::regrole and a.privilege_type = r.right_name
             ) as direct
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        cross join unnest(array['${TABLE_RIGHTS.join("','")}']) as r(right_name)
       where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')
       order by 1, 2`),
    );
    // Every table of a customer's rows is among those asked about, so the query found them.
    const asked = new Set(rows.map((row) => row.table));
    expect(SCOPED_TABLES.filter((table) => !asked.has(table))).toEqual([]);
    expect(rows.filter((row) => row.effective !== row.direct)).toEqual([]);
  });

  it("has on every column exactly what was granted to it on the column or its table", async () => {
    // A grant on one column, to PUBLIC or to a role, does not show in the table's own rights,
    // so each column is asked about too.
    const rows = await rowsOf<{ column: string; right: string }>(
      sql.raw(`
      select c.relname || '.' || t.attname as column, r.right_name as right
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        join pg_attribute t on t.attrelid = c.oid and t.attnum > 0 and not t.attisdropped
        cross join unnest(array['SELECT','INSERT','UPDATE','REFERENCES']) as r(right_name)
       where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')
         and has_column_privilege('ambaron_app', c.oid, t.attnum, r.right_name)
             is distinct from (
               exists (select from aclexplode(c.relacl) a
                        where a.grantee = 'ambaron_app'::regrole and a.privilege_type = r.right_name)
               or exists (select from aclexplode(t.attacl) a
                           where a.grantee = 'ambaron_app'::regrole and a.privilege_type = r.right_name))
       order by 1, 2`),
    );
    expect(rows).toEqual([]);
  });

  it("owns nothing in the database, and not the database", async () => {
    // An owner may do anything to what it owns, whatever was granted.
    const owned = await rowsOf<{ what: string }>(sql`
      select 'relation ' || c.relname as what from pg_class c
       where c.relowner = 'ambaron_app'::regrole
      union all
      select 'function ' || p.proname from pg_proc p where p.proowner = 'ambaron_app'::regrole
      union all
      select 'schema ' || n.nspname from pg_namespace n where n.nspowner = 'ambaron_app'::regrole
      union all
      select 'database ' || d.datname from pg_database d
       where d.datdba = 'ambaron_app'::regrole and d.datname = current_database()`);
    expect(owned).toEqual([]);
  });

  it("is a member of no role and has none of the rights that would skip row security", async () => {
    const [role] = await rowsOf<Record<string, boolean | number>>(sql`
      select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin,
             (select count(*)::int from pg_auth_members m where m.member = r.oid) as memberships
        from pg_roles r where rolname = 'ambaron_app'`);
    expect(role).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      rolcanlogin: false,
      memberships: 0,
    });
  });

  it("can create nothing, reach nothing of the migrations' own, and borrow no owner's rights", async () => {
    const [rights] = await rowsOf<Record<string, boolean>>(sql`
      select has_schema_privilege('ambaron_app', 'public', 'CREATE') as public_create,
             has_schema_privilege('ambaron_app', 'drizzle', 'USAGE') as drizzle_usage,
             has_database_privilege('ambaron_app', current_database(), 'CREATE') as database_create,
             has_database_privilege('ambaron_app', current_database(), 'CONNECT') as database_connect,
             has_database_privilege('ambaron_app', current_database(), 'TEMPORARY') as database_temporary`);
    expect(rights).toEqual({
      public_create: false,
      drizzle_usage: false,
      database_create: false,
      // These two come from PUBLIC, which every role is in, and were looked at on purpose.
      // CONNECT means nothing to a role that cannot log in. TEMPORARY lets a run make a
      // temporary table of its own, which holds only what the run itself puts there and
      // shows it no other buyer's rows.
      database_connect: true,
      database_temporary: true,
    });
    // A function that runs with its owner's rights would let a run step outside its scope.
    // One is: the trigger that gives a dealer's email its place in the order from the sequence,
    // for every role, with its owner's right, since the run role has none on the sequence.
    // It is a trigger function, which nothing can call but its trigger, with a fixed search
    // path, owned by the user that migrated, and executable by nobody else (its test is below).
    // The second gives a written quote its place in the order from the sequence, for every role
    // (the written quotes' rights migration; its test is in test/dealers-quote-store.test.ts).
    // Looked for in every schema but the server's own (the catalog, the information schema, and
    // the schemas of TOAST tables and of each session's temporary tables), matched by literal
    // prefixes: in LIKE an unescaped underscore is a wildcard, and would skip a user schema.
    const definers = await rowsOf<{ schema: string; name: string }>(sql`
      select n.nspname as schema, p.proname as name
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where p.prosecdef
         and n.nspname not in ('pg_catalog', 'information_schema')
         and left(n.nspname, 8) <> 'pg_toast'
         and left(n.nspname, 8) <> 'pg_temp_'
       order by 1, 2`);
    expect(definers).toEqual([
      { schema: "public", name: "dealer_emails_seq_given" },
      { schema: "public", name: "dealer_quotes_seq_given" },
    ]);
    // And the listing would catch one more: a definer function outside public, in the schema the
    // migrator keeps its journal in (the owner may write there, and may make no schema of its own
    // on a hosted server), made inside a transaction that is then undone.
    const caught = await refusal(
      systemRun(database.db, async (tx) => {
        await tx.execute(
          sql.raw(
            "create function drizzle.borrowed() returns int language sql security definer as 'select 1'",
          ),
        );
        const listed = (await tx.execute(sql`
          select n.nspname as schema, p.proname as name
            from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where p.prosecdef
             and n.nspname not in ('pg_catalog', 'information_schema')
             and left(n.nspname, 8) <> 'pg_toast'
             and left(n.nspname, 8) <> 'pg_temp_'`)) as unknown;
        const rows = (Array.isArray(listed) ? listed : (listed as { rows: unknown[] }).rows) as {
          schema: string;
          name: string;
        }[];
        throw new Error(
          `undone: ${rows.some((row) => row.schema === "drizzle" && row.name === "borrowed")}`,
        );
      }),
    );
    expect(caught).toContain("undone: true");
    const sequences = await rowsOf<{
      name: string;
      usage: boolean;
      read: boolean;
      write: boolean;
    }>(sql`
      select c.relname as name,
             has_sequence_privilege('ambaron_app', c.oid, 'USAGE') as usage,
             has_sequence_privilege('ambaron_app', c.oid, 'SELECT') as read,
             has_sequence_privilege('ambaron_app', c.oid, 'UPDATE') as write
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'S'`);
    expect(sequences.filter((row) => row.usage || row.read || row.write)).toEqual([]);
  });
});

describe("the tables that were taken out", () => {
  it("leaves no table of places, calls, businesses, standing permission or sealed details, and no business on an action", async () => {
    const names = (
      await rowsOf<{ table_name: string }>(
        sql`select table_name from information_schema.tables where table_schema = 'public'`,
      )
    ).map((row) => row.table_name);
    expect(names).toContain("actions");
    for (const gone of ["places", "calls", "businesses", "agreements", "sensitive_details"]) {
      expect(names, gone).not.toContain(gone);
    }
    const actionColumns = (
      await rowsOf<{ column_name: string }>(
        sql`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'actions'`,
      )
    ).map((row) => row.column_name);
    expect(actionColumns).toContain("kind");
    expect(actionColumns).not.toContain("business_id");
  });
});

describe("a text reported as not delivered", () => {
  it("can be marked so by the owner and never by a run", async () => {
    const database = await freshDatabase();
    try {
      const [customer] = await systemRun(database.db, (tx) =>
        tx.insert(customers).values({}).returning({ id: customers.id }),
      );
      const scope = customerScope(database.db, customer?.id ?? "");
      const [text] = await scope.run((tx) =>
        tx
          .insert(actions)
          .values({
            customerId: scope.customerId,
            kind: "message.send",
            idempotencyKey: "undelivered-test",
            payload: { body: "hello" },
            status: "sent",
            policyReason: "a text, for the test",
          })
          .returning({ id: actions.id }),
      );
      const said = await refusal(
        scope.run((tx) =>
          tx
            .update(actions)
            .set({ undeliveredAt: new Date() })
            .where(eq(actions.id, text?.id ?? "")),
        ),
      );
      expect(said).toContain("permission denied");
      const [marked] = await systemRun(database.db, (tx) =>
        tx
          .update(actions)
          .set({ undeliveredAt: new Date() })
          .where(eq(actions.id, text?.id ?? ""))
          .returning({ status: actions.status, undeliveredAt: actions.undeliveredAt }),
      );
      expect(marked?.status).toBe("sent");
      expect(marked?.undeliveredAt).not.toBeNull();
    } finally {
      await database.close();
    }
  });
});

describe("the texting provider's word on a conversation's health", () => {
  it("is never stored by a run's insert of a thread, while a run's ordinary insert still works", async () => {
    const scope = await newScope();
    const at = new Date("2026-11-30T12:00:00.000Z");
    for (const named of [
      { providerHealth: "critical" as const, providerHealthAt: at },
      { pacedSince: at },
      { providerHealth: "critical" as const, providerHealthAt: at, pacedSince: at },
    ]) {
      expect(
        await refusal(
          scope.run((tx) =>
            tx
              .insert(conversations)
              .values({ customerId: scope.customerId, channel: "sms", ...named }),
          ),
        ),
        Object.keys(named).join(),
      ).toContain("a run stores a thread with no word from the texting provider on its health");
    }
    // The one place a run inserts a thread, as every run of the buyer's makes it.
    const id = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId, "sms"));
    const [kept] = await scope.run((tx) =>
      tx.select().from(conversations).where(eq(conversations.id, id)),
    );
    expect(kept).toMatchObject({ providerHealth: null, providerHealthAt: null, pacedSince: null });
    // The owner may still insert one with a word on it.
    const owner = await newScope();
    await systemRun(database.db, (tx) =>
      tx.insert(conversations).values({
        customerId: owner.customerId,
        channel: "imessage",
        providerHealth: "at_risk",
        providerHealthAt: at,
        pacedSince: at,
      }),
    );
  });

  it("is read by a run and written only by the owner, a status always with its time", async () => {
    const scope = await newScope();
    const [thread] = await scope.run((tx) =>
      tx
        .insert(conversations)
        .values({ customerId: scope.customerId, channel: "imessage" })
        .returning({ id: conversations.id }),
    );
    const theirs = eq(conversations.id, thread?.id ?? "");
    const rights = await rightsOf("ambaron_app");
    expect(rights.filter((line) => line.startsWith("column conversations.")).sort()).toEqual([
      "column conversations.provider_chat_id UPDATE",
    ]);
    for (const change of [
      { providerHealth: "critical" as const, providerHealthAt: new Date() },
      { providerHealthAt: new Date() },
      { pacedSince: new Date() },
    ]) {
      expect(
        await refusal(scope.run((tx) => tx.update(conversations).set(change).where(theirs))),
        Object.keys(change).join(),
      ).toContain("permission denied");
    }
    const at = new Date("2026-11-30T12:00:00.000Z");
    await systemRun(database.db, (tx) =>
      tx
        .update(conversations)
        .set({ providerHealth: "at_risk", providerHealthAt: at, pacedSince: at })
        .where(theirs),
    );
    const [read] = await scope.run((tx) =>
      tx
        .select({
          health: conversations.providerHealth,
          at: conversations.providerHealthAt,
          since: conversations.pacedSince,
        })
        .from(conversations)
        .where(theirs),
    );
    expect(read).toEqual({ health: "at_risk", at, since: at });
    for (const change of [
      { providerHealth: "AT_RISK" as "at_risk" },
      { providerHealth: "unknown" as "at_risk" },
      { providerHealthAt: null },
      { providerHealth: null },
    ]) {
      expect(
        await refusal(
          systemRun(database.db, (tx) => tx.update(conversations).set(change).where(theirs)),
        ),
        JSON.stringify(change),
      ).toContain("conversations_provider_health_check");
    }
  });
});

/** A search of the buyer's, as save_search would write it: pending, from the run role. */
async function addSearch(scope: Scope): Promise<string> {
  const [row] = await scope.run((tx) =>
    tx
      .insert(searches)
      .values({ customerId: scope.customerId, makes: ["Honda"], postalCode: "33101" })
      .returning({ id: searches.id }),
  );
  if (!row) {
    throw new Error("could not add the search");
  }
  return row.id;
}

/** A car in one of the buyer's searches, as the search's first results are stored. */
async function addListing(scope: Scope, searchId: string): Promise<string> {
  const [row] = await scope.run((tx) =>
    tx
      .insert(listings)
      .values({
        customerId: scope.customerId,
        searchId,
        provider: "stand-in",
        providerRef: unique("ref"),
        vin: unique("VIN"),
        year: 2022,
        make: "Honda",
        model: "CR-V",
        price: 25_480,
        expiresAt: new Date(Date.now() + 7 * 86_400_000),
      })
      .returning({ id: listings.id }),
  );
  if (!row) {
    throw new Error("could not add the listing");
  }
  return row.id;
}

describe("the run role's rights on what listings, searches and plans need", () => {
  it("has exactly the grants the contracts name, and none on the call log or the billing ids", async () => {
    const rights = await rightsOf("ambaron_app");
    const on = (table: string) =>
      rights.filter(
        (line) => line.startsWith(`table ${table} `) || line.startsWith(`column ${table}.`),
      );
    expect(on("customers").sort()).toEqual([
      "column customers.timezone UPDATE",
      "table customers SELECT",
    ]);
    expect(on("searches").sort()).toEqual([
      "column searches.ended_at UPDATE",
      "column searches.read_back_action_id UPDATE",
      "column searches.resumed_at UPDATE",
      "column searches.status UPDATE",
      "table searches INSERT",
      "table searches SELECT",
    ]);
    expect(on("listings").sort()).toEqual([
      "column listings.shown_at UPDATE",
      "column listings.shown_price UPDATE",
      "column listings.shown_seq UPDATE",
      "column listings.status UPDATE",
      "table listings INSERT",
      "table listings SELECT",
    ]);
    expect(on("listing_calls")).toEqual([]);
    expect(on("billing_accounts")).toEqual([]);
    for (const table of ["searches", "listings", "listing_calls", "billing_accounts"]) {
      expect(rights, table).toContain(`policy ${table}.customer_scope ALL {ambaron_app}`);
    }
  });

  it("lets a run set the buyer's timezone and not their plan, when it changed, or their switch for unasked texts", async () => {
    const scope = await newScope();
    const theirs = eq(customers.id, scope.customerId);
    await scope.run((tx) =>
      tx.update(customers).set({ timezone: "America/Chicago" }).where(theirs),
    );
    for (const change of [
      { plan: "owner_small" as const },
      { planChangedAt: new Date() },
      { unaskedOffAt: new Date() },
    ]) {
      expect(
        await refusal(scope.run((tx) => tx.update(customers).set(change).where(theirs))),
        Object.keys(change)[0],
      ).toContain("permission denied");
    }
    const [kept] = await systemRun(database.db, (tx) => tx.select().from(customers).where(theirs));
    expect(kept).toMatchObject({
      timezone: "America/Chicago",
      plan: "free",
      planChangedAt: null,
      unaskedOffAt: null,
    });
    // The owner role changes the plan, and only to one of the four words: Plus is retired.
    for (const plan of ["owner_small", "owner_household", "fleet", "free"] as const) {
      await systemRun(database.db, (tx) => tx.update(customers).set({ plan }).where(theirs));
    }
    for (const word of ["plus", "gold"]) {
      expect(
        await refusal(
          systemRun(database.db, (tx) =>
            tx
              .update(customers)
              .set({ plan: word as Plan })
              .where(theirs),
          ),
        ),
        word,
      ).toContain("customers_plan_check");
    }
  });

  it("lets a run move a search along and never rewrite what it searches for", async () => {
    const scope = await newScope();
    const searchId = await addSearch(scope);
    const mine = eq(searches.id, searchId);
    // The text that read this search back, recorded as sent: only then may a run make it active.
    const readBack = await addAction(scope, "message.send", { readBack: { search: searchId } });
    // A resume is recorded in the same update that makes the search active (docs/searches.md,
    // rule 9): the run role may write resumed_at, and the trigger lets the update through.
    const resumedAt = new Date("2026-11-30T16:00:00.000Z");
    await scope.run((tx) =>
      tx
        .update(searches)
        .set({ status: "active", readBackActionId: readBack, endedAt: null, resumedAt })
        .where(mine),
    );
    for (const change of [
      { makes: ["Toyota"] },
      { postalCode: "10001" },
      { priceMax: 99_000 },
      { nextCheckAt: new Date() },
      { lastCheckedAt: new Date() },
      { checkCount: 9 },
      { failedChecks: 1 },
      { wishes: "anything" },
    ]) {
      expect(
        await refusal(scope.run((tx) => tx.update(searches).set(change).where(mine))),
        Object.keys(change)[0],
      ).toContain("permission denied");
    }
    expect(await refusal(scope.run((tx) => tx.delete(searches).where(mine)))).toContain(
      "permission denied",
    );
    const [kept] = await scope.run((tx) => tx.select().from(searches).where(mine));
    expect(kept).toMatchObject({
      status: "active",
      makes: ["Honda"],
      postalCode: "33101",
      resumedAt,
      nextCheckAt: null,
      lastCheckedAt: null,
      checkCount: 0,
    });
  });

  it("lets a run record that a car was shown and never rewrite its facts", async () => {
    const scope = await newScope();
    const listingId = await addListing(scope, await addSearch(scope));
    const mine = eq(listings.id, listingId);
    await scope.run((tx) =>
      tx
        .update(listings)
        .set({ status: "shown", shownAt: new Date(), shownSeq: 1, shownPrice: 25_480 })
        .where(mine),
    );
    for (const change of [
      { price: 1 },
      { miles: 0 },
      { photoUrl: "https://example.com/a.jpg" },
      { expiresAt: new Date(Date.now() + 365 * 86_400_000) },
      { lastSeenAt: new Date() },
      // The figure against similar cars is written when the row is inserted, or by the check:
      // a run never changes it afterwards (drizzle/0014_listing_first_figures_and_recalls.sql).
      { similarMedian: 1 },
      { similarCount: 99 },
      // The dealer's fee and how it is shown are facts of the car: only the check refreshes them.
      { estimatedDealerFees: 0 },
      { feeDisclosure: "no_dealer_fees" },
      // So is its stock number, which the first email to a dealer names it by.
      { stockNumber: "PLANTED1" },
      // What the safety agency lists for the car is owner-role code's to write.
      { recallCount: 0 },
      { recallPark: false },
      { recallsCheckedAt: new Date() },
    ]) {
      expect(
        await refusal(scope.run((tx) => tx.update(listings).set(change).where(mine))),
        Object.keys(change)[0],
      ).toContain("permission denied");
    }
    expect(await refusal(scope.run((tx) => tx.delete(listings).where(mine)))).toContain(
      "permission denied",
    );
    const [kept] = await scope.run((tx) => tx.select().from(listings).where(mine));
    expect(kept).toMatchObject({ status: "shown", price: 25_480, shownSeq: 1 });
  });

  it("lets a run store a car only as one not yet shown, with or without a figure against similar cars", async () => {
    const scope = await newScope();
    const searchId = await addSearch(scope);
    const car = (values: Partial<typeof listings.$inferInsert>) => ({
      customerId: scope.customerId,
      searchId,
      provider: "stand-in",
      providerRef: unique("ref"),
      vin: unique("VIN"),
      year: 2022,
      make: "Honda",
      model: "CR-V",
      price: 25_480,
      expiresAt: new Date(Date.now() + 86_400_000),
      ...values,
    });
    for (const planted of [
      { shownPrice: 19_999 },
      { shownAt: new Date() },
      { shownSeq: 1 },
      // A figure beside a shown column does not carry the shown column in.
      { shownPrice: 19_999, similarMedian: 26_000, similarCount: 12 },
    ]) {
      expect(
        await refusal(scope.run((tx) => tx.insert(listings).values(car(planted)))),
        JSON.stringify(planted),
      ).toContain("a run stores a car before it is shown");
    }
    // A new search's first results carry the figure the desk gave the tool that saves it
    // (drizzle/0014_listing_first_figures_and_recalls.sql), and so may the recall columns.
    const [figured] = await scope.run((tx) =>
      tx
        .insert(listings)
        .values(car({ similarMedian: 26_000, similarCount: 12 }))
        .returning(),
    );
    expect(figured).toMatchObject({
      status: "considered",
      origin: "saved",
      shownAt: null,
      similarMedian: 26_000,
      similarCount: 12,
    });
    const [recalled] = await scope.run((tx) =>
      tx
        .insert(listings)
        .values(car({ recallCount: 2, recallPark: false, recallsCheckedAt: new Date() }))
        .returning(),
    );
    expect(recalled).toMatchObject({ recallCount: 2, recallPark: false });
    // The insert the search's first results are stored with still works.
    const found: CleanListing = {
      provider: "stand-in",
      ref: unique("ref"),
      vin: unique("VIN"),
      year: 2021,
      make: "Toyota",
      model: "RAV4",
      trim: "XLE",
      bodyType: "SUV",
      drivetrain: "AWD",
      fuelType: "Gasoline",
      exteriorColor: "Blue",
      baseExteriorColor: "Blue",
      miles: 31_000,
      price: 27_100,
      priceWithFees: 28_000,
      estimatedDealerFees: null,
      feeDisclosure: "itemized",
      daysOnMarket: 12,
      listedAt: new Date(),
      inventoryType: "used",
      titleStatus: "clean",
      previousUse: "personal",
      inventoryStatus: "available",
      stockNumber: "R2207",
      pageUrl: "https://dealer.example/rav4",
      photoUrl: "https://dealer.example/rav4.jpg",
      photoCount: 8,
      dealerRef: "d1",
      dealerName: "A dealer",
      dealerCity: "Miami",
      dealerState: "FL",
      distanceMiles: 4.5,
    };
    const stored = await scope.run((tx) =>
      storeListings(tx, scope.customerId, searchId, [found], new Date()),
    );
    expect(stored.map((row) => row.vin)).toEqual([found.vin]);
    // The stock number is a fact of the car, stored with the rest.
    expect(stored[0]?.stockNumber).toBe("R2207");
    expect(stored[0]).toMatchObject({ status: "considered", shownAt: null, similarMedian: null });
    // The owner role, which the scheduled check runs as, is not held to this.
    await systemRun(database.db, (tx) =>
      tx.insert(listings).values(car({ shownPrice: 25_480, similarMedian: 26_000 })),
    );
  });

  it("lets a run store a car only as a considered first result that ends within 46 days", async () => {
    const scope = await newScope();
    const searchId = await addSearch(scope);
    const day = 86_400_000;
    const car = (values: Partial<typeof listings.$inferInsert>) => ({
      customerId: scope.customerId,
      searchId,
      provider: "stand-in",
      providerRef: unique("ref"),
      vin: unique("VIN"),
      year: 2022,
      make: "Honda",
      model: "CR-V",
      expiresAt: new Date(Date.now() + day),
      ...values,
    });
    const tries: [Partial<typeof listings.$inferInsert>, string][] = [
      [{ status: "shown" }, "a run stores a car as considered"],
      [{ status: "passed" }, "a run stores a car as considered"],
      [{ status: "gone" }, "a run stores a car as considered"],
      [{ origin: "check" }, "a run stores a car only as a first result of the search it saved"],
      [
        { expiresAt: new Date(Date.now() + 47 * day) },
        "a run stores a car that ends within 46 days",
      ],
    ];
    for (const [planted, words] of tries) {
      expect(
        await refusal(scope.run((tx) => tx.insert(listings).values(car(planted)))),
        JSON.stringify(planted),
      ).toContain(words);
    }
    // A shown car's 45 days is inside the limit, and the defaults are a first result.
    const [kept] = await scope.run((tx) =>
      tx
        .insert(listings)
        .values(car({ expiresAt: new Date(Date.now() + 45 * day) }))
        .returning(),
    );
    expect(kept).toMatchObject({ status: "considered", origin: "saved" });
    // The check, as the owner role, stores what it found.
    const [found] = await systemRun(database.db, (tx) =>
      tx
        .insert(listings)
        .values(car({ origin: "check", expiresAt: new Date(Date.now() + 90 * day) }))
        .returning(),
    );
    expect(found?.origin).toBe("check");
  });

  it("lets a run change nothing about a car the buyer was told is gone", async () => {
    const scope = await newScope();
    const listingId = await addListing(scope, await addSearch(scope));
    const mine = eq(listings.id, listingId);
    await scope.run((tx) =>
      tx
        .update(listings)
        .set({ status: "shown", shownAt: new Date(), shownSeq: 1, shownPrice: 25_480 })
        .where(mine),
    );
    await scope.run((tx) => tx.update(listings).set({ status: "gone" }).where(mine));
    for (const change of [
      { status: "shown" as const },
      { status: "considered" as const },
      { shownSeq: 4 },
      { shownPrice: 1 },
      { shownAt: new Date() },
    ]) {
      expect(
        await refusal(scope.run((tx) => tx.update(listings).set(change).where(mine))),
        Object.keys(change)[0],
      ).toContain("a car the buyer was told is gone stays as it is");
    }
    const [kept] = await scope.run((tx) => tx.select().from(listings).where(mine));
    expect(kept).toMatchObject({ status: "gone", shownSeq: 1, shownPrice: 25_480 });
    // The owner role is not held to it: the sweep and the check write such rows.
    await systemRun(database.db, (tx) =>
      tx.update(listings).set({ lastSeenAt: new Date() }).where(mine),
    );
  });

  it("lets a run end a change whose predecessor is no longer live, and make one active whose predecessor is paused", async () => {
    const scope = await newScope();
    const now = new Date();
    /** A search pending on its own sent read-back, as the step that records it finds it. */
    const changeOf = async (replaces: string | undefined) => {
      const search = await addSearch(scope);
      const readBack = { search, ...(replaces ? { replaces } : {}) };
      const actionId = await addAction(scope, "message.send", { readBack });
      await scope.run((tx) =>
        tx.update(searches).set({ readBackActionId: actionId }).where(eq(searches.id, search)),
      );
      return { search, actionId, readBack };
    };
    const statusOf = async (id: string) =>
      (await scope.run((tx) => tx.select().from(searches).where(eq(searches.id, id))))[0];
    const activate = (change: Awaited<ReturnType<typeof changeOf>>) =>
      scope.run(async (tx) => {
        const who = await tx.execute(sql`select current_user::text as name`);
        const rows = (Array.isArray(who) ? who : (who as { rows: unknown[] }).rows) as {
          name: string;
        }[];
        await activateReadBack(tx, change.actionId, change.readBack, now);
        return rows[0]?.name;
      });
    // The first search, then two changes of it whose read-backs went out one after the other.
    const original = await changeOf(undefined);
    expect(await activate(original)).toBe("ambaron_app");
    const shownId = await addListing(scope, original.search);
    await scope.run((tx) =>
      tx
        .update(listings)
        .set({ status: "shown", shownAt: now, shownSeq: 1, shownPrice: 25_000 })
        .where(eq(listings.id, shownId)),
    );
    const first = await changeOf(original.search);
    const second = await changeOf(original.search);
    await activate(first);
    expect((await statusOf(original.search))?.status).toBe("replaced");
    expect((await statusOf(first.search))?.status).toBe("active");
    // The second finds its predecessor already replaced: it is ended, and nothing is carried.
    const [shownVin] = await scope.run((tx) =>
      tx.select({ vin: listings.vin }).from(listings).where(eq(listings.id, shownId)),
    );
    const [copy] = await scope.run((tx) =>
      tx
        .insert(listings)
        .values({
          customerId: scope.customerId,
          searchId: second.search,
          provider: "stand-in",
          providerRef: unique("ref"),
          vin: shownVin?.vin ?? "",
          year: 2022,
          make: "Honda",
          model: "CR-V",
          expiresAt: new Date(Date.now() + 45 * 86_400_000),
        })
        .returning({ id: listings.id }),
    );
    expect(await activate(second)).toBe("ambaron_app");
    expect(await statusOf(second.search)).toMatchObject({ status: "ended", endedAt: now });
    expect((await statusOf(first.search))?.status).toBe("active");
    const [kept] = await scope.run((tx) =>
      tx
        .select()
        .from(listings)
        .where(eq(listings.id, copy?.id ?? "")),
    );
    expect(kept).toMatchObject({ status: "considered", shownSeq: null });
    // An ended successor stays ended, whatever comes later.
    await activate(second);
    expect((await statusOf(second.search))?.status).toBe("ended");

    // A paused predecessor is live: the change goes through and the new search runs.
    await scope.run((tx) =>
      tx.update(searches).set({ status: "paused" }).where(eq(searches.id, first.search)),
    );
    const third = await changeOf(first.search);
    await activate(third);
    expect((await statusOf(first.search))?.status).toBe("replaced");
    expect((await statusOf(third.search))?.status).toBe("active");
  });

  it("lets a run carry shown cars into the search that replaces theirs, and leaves gone cars and other buyers' alone", async () => {
    const scope = await newScope();
    const other = await newScope();
    const [from, to] = [await addSearch(scope), await addSearch(scope)];
    const shownAt = new Date(Date.now() - 3_600_000);
    // In the old search: a car shown as number 2, and one shown and then told gone.
    const vinOf = async (id: string) =>
      (await scope.run((tx) => tx.select().from(listings).where(eq(listings.id, id))))[0]?.vin ??
      "";
    const read = async (id: string) =>
      (await scope.run((tx) => tx.select().from(listings).where(eq(listings.id, id))))[0];
    const shown = await addListing(scope, from);
    const gone = await addListing(scope, from);
    await scope.run(async (tx) => {
      await tx
        .update(listings)
        .set({ status: "shown", shownAt, shownSeq: 2, shownPrice: 24_900 })
        .where(eq(listings.id, shown));
      await tx
        .update(listings)
        .set({ status: "shown", shownAt, shownSeq: 3, shownPrice: 26_000 })
        .where(eq(listings.id, gone));
      await tx.update(listings).set({ status: "gone" }).where(eq(listings.id, gone));
    });
    // The same cars as first results of the new search, as the change stored them.
    const copy = async (vin: string, status: "considered" | "gone" = "considered", into = to) => {
      const [row] = await scope.run((tx) =>
        tx
          .insert(listings)
          .values({
            customerId: scope.customerId,
            searchId: into,
            provider: "stand-in",
            providerRef: unique("ref"),
            vin,
            year: 2022,
            make: "Honda",
            model: "CR-V",
            price: 24_500,
            expiresAt: new Date(Date.now() + 45 * 86_400_000),
          })
          .returning({ id: listings.id }),
      );
      if (status === "gone") {
        await systemRun(database.db, (tx) =>
          tx
            .update(listings)
            .set({ status: "gone" })
            .where(eq(listings.id, row?.id ?? "")),
        );
      }
      return row?.id ?? "";
    };
    const carried = await copy(await vinOf(shown));
    const notCarried = await copy(await vinOf(gone));
    // Another buyer's shown car with the same VIN as one of the new search's cars: row security
    // hides it, so even a carry that named their search would take nothing from it.
    const theirs = await addSearch(other);
    const theirCar = await addListing(other, theirs);
    await other.run((tx) =>
      tx
        .update(listings)
        .set({ status: "shown", shownAt, shownSeq: 9, shownPrice: 1_000 })
        .where(eq(listings.id, theirCar)),
    );
    const sameVin = (
      await other.run((tx) => tx.select().from(listings).where(eq(listings.id, theirCar)))
    )[0]?.vin;
    const notTheirs = await copy(sameVin ?? "");
    expect(await scope.run((tx) => carryShown(tx, { from: theirs, to }, new Date()))).toBe(0);
    expect(await read(notTheirs)).toMatchObject({ status: "considered", shownSeq: null });
    const result = await scope.run(async (tx) => {
      const who = await tx.execute(sql`select current_user::text as name`);
      const rows = (Array.isArray(who) ? who : (who as { rows: unknown[] }).rows) as {
        name: string;
      }[];
      return { name: rows[0]?.name, count: await carryShown(tx, { from, to }, new Date()) };
    });
    expect(result).toEqual({ name: "ambaron_app", count: 1 });
    expect(await read(carried)).toMatchObject({
      status: "shown",
      shownAt,
      shownSeq: 2,
      shownPrice: 24_900,
      price: 24_500,
    });
    expect(await read(notCarried)).toMatchObject({ status: "considered", shownAt: null });
    expect(await read(gone)).toMatchObject({ status: "gone", shownSeq: 3 });
    // A gone row of the new search is never written, so the trigger never stops the carry.
    const later = await addSearch(scope);
    const goneHere = await copy(await vinOf(shown), "gone", later);
    expect(await scope.run((tx) => carryShown(tx, { from, to: later }, new Date()))).toBe(0);
    expect(await read(goneHere)).toMatchObject({ status: "gone", shownAt: null });
    // Nor is a shown car that has run out carried.
    await systemRun(database.db, (tx) =>
      tx
        .update(listings)
        .set({ expiresAt: new Date(Date.now() - 1) })
        .where(eq(listings.id, shown)),
    );
    const fresh = await addSearch(scope);
    const late = await copy(await vinOf(shown), "considered", fresh);
    expect(await scope.run((tx) => carryShown(tx, { from, to: fresh }, new Date()))).toBe(0);
    expect(await read(late)).toMatchObject({ status: "considered" });
  });

  it("gives a run no way at all to read or write the call log or the billing ids", async () => {
    const scope = await newScope();
    await systemRun(database.db, async (tx) => {
      await tx
        .insert(listingCalls)
        .values({ customerId: scope.customerId, kind: "search", costMicros: 2000 });
      await tx
        .insert(billingAccounts)
        .values({ customerId: scope.customerId, provider: "stand-in", status: "active" });
    });
    const attempts = [
      () => scope.run((tx) => tx.select().from(listingCalls)),
      () =>
        scope.run((tx) =>
          tx.insert(listingCalls).values({ customerId: scope.customerId, kind: "search" }),
        ),
      () => scope.run((tx) => tx.update(listingCalls).set({ costMicros: 0 })),
      () => scope.run((tx) => tx.delete(listingCalls)),
      () => scope.run((tx) => tx.select().from(billingAccounts)),
      () =>
        scope.run((tx) =>
          tx
            .insert(billingAccounts)
            .values({ customerId: scope.customerId, provider: "stripe", status: "active" }),
        ),
      () => scope.run((tx) => tx.update(billingAccounts).set({ status: "canceled" })),
      () => scope.run((tx) => tx.delete(billingAccounts)),
    ];
    for (const attempt of attempts) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
  });

  it("lets a run read what a pass is and nothing of the provider's, and write no pass at all", async () => {
    const rights = await rightsOf("ambaron_app");
    expect(
      rights
        .filter((line) => line.startsWith("table passes ") || line.startsWith("column passes."))
        .sort(),
    ).toEqual(
      [
        "customer_id",
        // For the free quarter's one check of eligibility (src/billing/pass-credit.ts).
        "disputed_at",
        "end_asked_at",
        "end_asked_reason",
        "end_reason",
        "ended_at",
        "ends_at",
        "id",
        "refund_case",
        "refund_reason",
        "refund_state",
        "starts_at",
        "status",
      ]
        .map((column) => `column passes.${column} SELECT`)
        .sort(),
    );
    expect(rights).toContain("policy passes.customer_scope ALL {ambaron_app}");

    const scope = await newScope();
    const other = await newScope();
    const passFor = (customerId: string) => ({
      customerId,
      provider: "stand-in",
      providerSessionId: unique("cs_test"),
      providerPaymentId: unique("pi_test"),
      offeredAt: new Date(),
      status: "live" as const,
      boughtAt: new Date(),
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 86_400_000),
      promotionCode: "FRIEND50",
      amountPaidCents: 14_900,
    });
    await systemRun(database.db, (tx) =>
      tx.insert(passes).values([passFor(scope.customerId), passFor(other.customerId)]),
    );
    // What a run may read: its own buyer's pass, and only the columns that say what it is.
    const seen = await scope.run((tx) =>
      tx
        .select({
          id: passes.id,
          customerId: passes.customerId,
          status: passes.status,
          endReason: passes.endReason,
          startsAt: passes.startsAt,
          endsAt: passes.endsAt,
          endedAt: passes.endedAt,
          // Since migration 0073, for the free quarter's one check of eligibility.
          disputedAt: passes.disputedAt,
        })
        .from(passes),
    );
    expect(seen.map((row) => [row.customerId, row.status])).toEqual([[scope.customerId, "live"]]);
    const attempts = [
      () => scope.run((tx) => tx.select().from(passes)),
      () => scope.run((tx) => tx.select({ id: passes.providerSessionId }).from(passes)),
      () => scope.run((tx) => tx.select({ id: passes.providerPaymentId }).from(passes)),
      () => scope.run((tx) => tx.select({ code: passes.promotionCode }).from(passes)),
      () => scope.run((tx) => tx.select({ paid: passes.amountPaidCents }).from(passes)),
      () => scope.run((tx) => tx.select({ due: passes.reconcileDueAt }).from(passes)),
      () => scope.run((tx) => tx.select({ key: passes.endQuestionKey }).from(passes)),
      () => scope.run((tx) => tx.select({ made: passes.refundMadeAt }).from(passes)),
      () => scope.run((tx) => tx.select({ cents: passes.refundedCents }).from(passes)),
      () => scope.run((tx) => tx.select({ cents: passes.refundAmountCents }).from(passes)),
      () => scope.run((tx) => tx.select({ id: passes.providerRefundId }).from(passes)),
      () => scope.run((tx) => tx.update(passes).set({ endAskedReason: null, endAskedAt: null })),
      () => scope.run((tx) => tx.insert(passes).values(passFor(scope.customerId))),
      () => scope.run((tx) => tx.update(passes).set({ status: "ended" })),
      () => scope.run((tx) => tx.update(passes).set({ endsAt: new Date(Date.now() + 1e12) })),
      () => scope.run((tx) => tx.delete(passes)),
    ];
    for (const attempt of attempts) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
  });

  it("holds a pass to its words, a reason exactly when it ended, a live pass to its times, and one live pass and one open checkout a buyer", async () => {
    const scope = await newScope();
    const base = () => ({
      customerId: scope.customerId,
      provider: "stand-in",
      providerSessionId: unique("cs_test"),
      offeredAt: new Date(),
    });
    const live = () => ({
      ...base(),
      status: "live" as const,
      boughtAt: new Date(),
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 86_400_000),
      providerPaymentId: unique("pi_test"),
      amountPaidCents: 19_900,
    });
    /** A pass ended for a cancel, with the refund of ours decided, in this state. */
    const refunded = (over: Record<string, unknown>) => ({
      ...live(),
      status: "ended" as const,
      endReason: "refunded",
      endedAt: new Date(),
      refundCase: "cancel_before_outreach",
      refundDecidedAt: new Date(),
      refundState: "requested",
      refundAmountCents: 19_900,
      ...over,
    });
    const insert = (row: Record<string, unknown>) =>
      systemRun(database.db, (tx) => tx.insert(passes).values(row as typeof passes.$inferInsert));
    const refused: [Record<string, unknown>, string][] = [
      [{ ...base(), status: "gold" }, "passes_status_check"],
      [
        { ...base(), status: "ended", endReason: "lost", endedAt: new Date() },
        "passes_end_reason_check",
      ],
      [{ ...base(), status: "ended" }, "passes_ended_with_reason"],
      [
        { ...base(), endReason: "checkout_expired", endedAt: new Date() },
        "passes_ended_with_reason",
      ],
      // Each of the two alone, on a pass that has ended and on one that has not.
      [{ ...base(), status: "ended", endReason: "checkout_expired" }, "passes_ended_with_reason"],
      [{ ...base(), status: "ended", endedAt: new Date() }, "passes_ended_with_reason"],
      [{ ...base(), endReason: "checkout_expired" }, "passes_ended_with_reason"],
      [{ ...base(), endedAt: new Date() }, "passes_ended_with_reason"],
      [{ ...live(), endReason: "expired" }, "passes_ended_with_reason"],
      [{ ...live(), endedAt: new Date() }, "passes_ended_with_reason"],
      [{ ...base(), status: "live" }, "passes_live_has_times"],
      [{ ...live(), endsAt: new Date(0) }, "passes_live_has_times"],
      [{ ...base(), amountPaidCents: -1 }, "passes_amount_check"],
      [{ ...base(), promotionCode: "" }, "passes_promotion_code_check"],
      [{ ...base(), promotionCode: "x".repeat(61) }, "passes_promotion_code_check"],
      // A request to end a pass: one of its words, its time and its question's key together,
      // and only on a live pass.
      [
        { ...live(), endAskedReason: "refund", endAskedAt: new Date(), endQuestionKey: "k" },
        "passes_end_asked_check",
      ],
      [{ ...live(), endAskedReason: "cancel", endQuestionKey: "k" }, "passes_end_asked_check"],
      [{ ...live(), endAskedReason: "cancel", endAskedAt: new Date() }, "passes_end_asked_check"],
      [{ ...live(), endAskedAt: new Date(), endQuestionKey: "k" }, "passes_end_asked_check"],
      [
        { ...base(), endAskedReason: "cancel", endAskedAt: new Date(), endQuestionKey: "k" },
        "passes_end_asked_check",
      ],
      // A refund's case: one of its words, with the time it was decided, on a pass that ended.
      [
        {
          ...base(),
          status: "ended",
          endReason: "refunded",
          endedAt: new Date(),
          refundCase: "goodwill",
          refundDecidedAt: new Date(),
        },
        "passes_refund_check",
      ],
      [
        {
          ...base(),
          status: "ended",
          endReason: "refunded",
          endedAt: new Date(),
          refundCase: "our_failure",
        },
        "passes_refund_check",
      ],
      [
        { ...live(), refundCase: "our_failure", refundDecidedAt: new Date() },
        "passes_refund_check",
      ],
      [{ ...live(), refundMadeAt: new Date() }, "passes_refund_check"],
      [{ ...live(), refundState: "owed", refundAmountCents: 1 }, "passes_refund_state_check"],
      [
        { ...live(), boughtAt: new Date(), amountPaidCents: 100, providerPaymentId: null },
        "passes_bought_has_payment",
      ],
      // An explicit zero: a bought pass with no payment and no amount is refused too.
      [{ ...live(), amountPaidCents: null, providerPaymentId: null }, "passes_bought_has_payment"],
      // A reason belongs to its state, the amount is never above what was paid, a detail is only
      // the owner's, and a replay only follows a first request.
      [refunded({ refundReason: "returned" }), "passes_refund_state_check"],
      [refunded({ refundState: "stopped", refundReason: "returned" }), "passes_refund_state_check"],
      [
        refunded({ refundState: "needs_owner", refundReason: "disputed" }),
        "passes_refund_state_check",
      ],
      [refunded({ refundState: "needs_owner" }), "passes_refund_state_check"],
      [refunded({ refundAmountCents: 19_901 }), "passes_refund_state_check"],
      [refunded({ refundDetail: "x" }), "passes_refund_state_check"],
      [refunded({ refundReplayedAt: new Date() }), "passes_refund_state_check"],
      [{ ...live(), refundedCents: -1 }, "passes_refund_check"],
      // Paid another way: who, how and when together, and only with that reason.
      [
        {
          ...live(),
          paidAnotherWayBy: "Cameron",
          paidAnotherWayHow: "Zelle",
          paidAnotherWayAt: new Date(),
        },
        "passes_paid_another_way_check",
      ],
    ];
    for (const [row, check] of refused) {
      expect(await refusal(insert(row)), check).toContain(check);
    }
    await insert(live());
    expect(await refusal(insert(live()))).toContain("passes_one_live");
    await insert(base());
    expect(await refusal(insert(base()))).toContain("passes_one_offered");
    const session = base();
    await insert({ ...session, customerId: (await newScope()).customerId });
    expect(
      await refusal(insert({ ...session, customerId: (await newScope()).customerId })),
    ).toContain("passes_provider_session");
    // A refund moves only forward, for the owner too, and its amount never changes once set.
    const elsewhere = (await newScope()).customerId;
    const [kept] = await systemRun(database.db, (tx) =>
      tx
        .insert(passes)
        .values({
          ...(refunded({
            refundState: "needs_owner",
            refundReason: "returned",
          }) as typeof passes.$inferInsert),
          customerId: elsewhere,
        })
        .returning({ id: passes.id }),
    );
    const move = (set: Partial<typeof passes.$inferInsert>) =>
      systemRun(database.db, (tx) =>
        tx
          .update(passes)
          .set(set)
          .where(eq(passes.id, kept?.id ?? "")),
      );
    expect(await refusal(move({ refundState: "requested", refundReason: null }))).toContain(
      "a refund moves only forward",
    );
    expect(await refusal(move({ refundAmountCents: 100 }))).toContain(
      "a refund's amount does not change once it is set",
    );
    await move({
      refundState: "stopped",
      refundReason: "paid_another_way",
      paidAnotherWayBy: "C",
      paidAnotherWayHow: "Zelle",
      paidAnotherWayAt: new Date(),
    });
    expect(
      await refusal(
        move({
          refundState: "needs_owner",
          refundReason: "returned",
          paidAnotherWayBy: null,
          paidAnotherWayHow: null,
          paidAnotherWayAt: null,
        }),
      ),
    ).toContain("a refund moves only forward");
    // Every reason a pass ends for is one the database takes.
    for (const reason of [
      "expired",
      "purchased",
      "cancelled",
      "refunded",
      "disputed",
      "checkout_expired",
    ]) {
      await insert({ ...base(), status: "ended", endReason: reason, endedAt: new Date() });
    }
  });

  it("keeps a failure code to a failed email to a dealer, in one of its four words", async () => {
    const scope = await newScope();
    const insert = (values: Partial<typeof actions.$inferInsert>) =>
      systemRun(database.db, (tx) =>
        tx.insert(actions).values({
          customerId: scope.customerId,
          kind: "email.send",
          idempotencyKey: unique("email"),
          payload: {},
          status: "failed",
          policyReason: "for a test",
          ...values,
        }),
      );
    await insert({ failureCode: "provider_refused", failureAt: new Date() });
    await insert({ failureCode: null });
    for (const values of [
      { failureCode: "the dealer's fault" as never, failureAt: new Date() },
      { failureCode: "channel_off" as const, failureAt: new Date(), status: "sent" as const },
      {
        failureCode: "waited_too_long" as const,
        failureAt: new Date(),
        kind: "message.send" as const,
      },
      // The code and its time together.
      { failureCode: "provider_refused" as const },
      { failureAt: new Date() },
    ]) {
      expect(await refusal(insert(values)), JSON.stringify(values)).toContain(
        "actions_failure_code_check",
      );
    }
    // Neither is the run role's to write: a refund for a failure of ours rests on them.
    for (const set of [{ failureCode: "provider_refused" as const }, { failureAt: new Date() }]) {
      expect(
        await refusal(
          scope.run((tx) =>
            tx.update(actions).set(set).where(eq(actions.customerId, scope.customerId)),
          ),
        ),
      ).toContain("permission denied");
    }
  });

  it("gives the run role no right at all on the notices a catch-up tells from", async () => {
    const scope = await newScope();
    const rights = await rightsOf("ambaron_app");
    expect(
      rights.filter(
        (line) => line.startsWith("table pass_notices ") || line.startsWith("column pass_notices."),
      ),
    ).toEqual([]);
    for (const attempt of [
      () => scope.run((tx) => tx.select().from(passNotices)),
      () =>
        scope.run((tx) =>
          tx.insert(passNotices).values({
            customerId: scope.customerId,
            passId: "00000000-0000-4000-8000-000000000001",
            kind: "refund_gone_through",
          }),
        ),
      () => scope.run((tx) => tx.update(passNotices).set({ doneAt: new Date() })),
    ]) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
  });

  it("lets only the owner record a refund, any other role move one only forward, and one be on its way for a pass at a time", async () => {
    const scope = await newScope();
    const passId = await addPass(scope);
    const otherPass = await addPass(scope);
    const someoneElses = await addPass(await newScope());
    const record = (status: ActionStatus, id: string | null = passId) =>
      systemRun(database.db, async (tx) => {
        const [row] = await tx
          .insert(actions)
          .values({
            customerId: scope.customerId,
            kind: "refund.make",
            idempotencyKey: unique("refund"),
            payload: { ...(id ? { passId: id } : {}), case: "cancel_before_outreach" },
            status,
            policyReason: "for a test",
          })
          .returning({ id: actions.id });
        return row?.id ?? "";
      });
    const move = (actionId: string, status: ActionStatus) =>
      scope.run((tx) => tx.update(actions).set({ status }).where(eq(actions.id, actionId)));
    // A refund names a pass, and only one of the buyer's own.
    expect(await refusal(record("approved", null))).toContain("actions_refund_names_pass");
    expect(await refusal(record("approved", someoneElses))).toContain(
      "actions_refund_pass_same_customer",
    );
    const first = await record("approved");
    // One on its way for a pass: a second, approved or being sent, is refused.
    expect(await refusal(record("approved"))).toContain("actions_one_refund_in_flight");
    // Another pass's refund is its own.
    await record("approved", otherPass);
    await move(first, "sending");
    expect(await refusal(record("approved"))).toContain("actions_one_refund_in_flight");
    expect(await refusal(move(first, "approved"))).toContain("a refund moves only forward");
    await move(first, "unknown");
    // Ended unknown: never sent again, and a run cannot put it back.
    expect(await refusal(move(first, "approved"))).toContain("a finished refund is not changed");
    expect(
      await refusal(
        scope.run((tx) =>
          tx.update(actions).set({ idempotencyKey: "other" }).where(eq(actions.id, first)),
        ),
      ),
    ).toMatch(/permission denied|a refund keeps its kind/);
    // A role nobody thought of, with every right on the table and a policy that lets it write
    // any row, is held as the run role is: it records no refund and moves none back.
    const probe = `ambaron_refund_probe_${Math.random().toString(36).slice(2, 10)}`;
    await systemRun(database.db, async (tx) => {
      await tx.execute(sql.raw(`create role ${probe} nologin`));
      await tx.execute(sql.raw(`grant ${probe} to current_user with set true, inherit false`));
      await tx.execute(sql.raw(`grant select, insert, update on actions to ${probe}`));
      await tx.execute(
        sql.raw(
          `create policy refund_probe on actions for all to ${probe} using (true) with check (true)`,
        ),
      );
    });
    try {
      const asProbe = (statement: SQL) =>
        systemRun(database.db, async (tx) => {
          await tx.execute(sql.raw(`set local role ${probe}`));
          await tx.execute(statement);
        });
      const payload = JSON.stringify({ passId, case: "our_failure" });
      expect(
        await refusal(
          asProbe(sql`insert into actions (customer_id, kind, idempotency_key, payload, status,
            policy_reason) values (${scope.customerId}, 'refund.make', ${unique("probe")},
            ${payload}::jsonb, 'approved', 'x')`),
        ),
      ).toContain("only the owner records a refund");
      expect(
        await refusal(asProbe(sql`update actions set status = 'approved' where id = ${first}`)),
      ).toContain("a finished refund is not changed");
    } finally {
      await systemRun(database.db, async (tx) => {
        await tx.execute(sql.raw("drop policy refund_probe on actions"));
        await tx.execute(sql.raw(`revoke all on actions from ${probe}`));
        await tx.execute(sql.raw(`drop role ${probe}`));
      });
    }
    // Once none is on its way, the owner may record a new one for the same pass.
    await record("approved");
  });

  it("takes the three kinds of timer and no other", async () => {
    const scope = await newScope();
    const add = (kind: string) =>
      systemRun(database.db, (tx) =>
        tx.execute(sql`insert into timers (customer_id, kind, due_at, dedupe_key)
          values (${scope.customerId}, ${kind}, now(), ${unique("timer")})`),
      );
    for (const kind of ["still_looking", "pass_ending", "pass_ended"]) {
      await add(kind);
    }
    expect(await refusal(add("pass_renewal"))).toContain("timers_kind_check");
  });

  it("holds a search's values and a car's addresses to what the code relies on", async () => {
    const scope = await newScope();
    const searchId = await addSearch(scope);
    const write = (values: Partial<typeof searches.$inferInsert>) =>
      scope.run((tx) =>
        tx
          .insert(searches)
          .values({ customerId: scope.customerId, postalCode: "33101", ...values }),
      );
    expect(await refusal(write({ status: "deleted" as "ended" }))).toContain(
      "searches_status_check",
    );
    expect(await refusal(write({ radiusMiles: 0 }))).toContain("searches_radius_check");
    expect(await refusal(write({ radiusMiles: 501 }))).toContain("searches_radius_check");
    expect(await refusal(write({ wishes: "x".repeat(301) }))).toContain("searches_wishes_check");
    await write({ radiusMiles: 500, wishes: "x".repeat(300) });
    const car = (values: Partial<typeof listings.$inferInsert>) =>
      scope.run((tx) =>
        tx.insert(listings).values({
          customerId: scope.customerId,
          searchId,
          provider: "stand-in",
          providerRef: unique("ref"),
          vin: unique("VIN"),
          year: 2022,
          make: "Honda",
          model: "CR-V",
          expiresAt: new Date(Date.now() + 86_400_000),
          ...values,
        }),
      );
    // A run stores only considered cars (drizzle/0005_listing_rules.sql), so the words a status
    // may be are tried as the owner role, which the check runs as.
    const owned = (values: Partial<typeof listings.$inferInsert>) =>
      systemRun(database.db, (tx) =>
        tx.insert(listings).values({
          customerId: scope.customerId,
          searchId,
          provider: "stand-in",
          providerRef: unique("ref"),
          vin: unique("VIN"),
          year: 2022,
          make: "Honda",
          model: "CR-V",
          expiresAt: new Date(Date.now() + 86_400_000),
          ...values,
        }),
      );
    expect(await refusal(owned({ status: "sold" as "gone" }))).toContain("listings_status_check");
    expect(await refusal(owned({ origin: "import" as "check" }))).toContain(
      "listings_origin_check",
    );
    await owned({ origin: "check" });
    expect(await refusal(car({ photoUrl: "http://dealer.example/a.jpg" }))).toContain(
      "listings_photo_url_check",
    );
    expect(await refusal(car({ pageUrl: `https://dealer.example/${"a".repeat(480)}` }))).toContain(
      "listings_page_url_check",
    );
    expect(await refusal(car({ pageUrl: "https://dealer.example/a b" }))).toContain(
      "listings_page_url_check",
    );
    // How the dealer shows its fees is one of Visor's five words, written exactly, or nothing,
    // whoever writes it.
    for (const word of ["hidden", "Itemized", "itemized ", "no dealer fees", ""]) {
      expect(await refusal(car({ feeDisclosure: word })), JSON.stringify(word)).toContain(
        "listings_fee_disclosure_check",
      );
      expect(await refusal(owned({ feeDisclosure: word })), JSON.stringify(word)).toContain(
        "listings_fee_disclosure_check",
      );
    }
    for (const word of ["itemized", "included", "added", "no_dealer_fees", "not_disclosed"]) {
      await car({ feeDisclosure: word, estimatedDealerFees: 999 });
    }
    await car({ feeDisclosure: null, estimatedDealerFees: null });
    // A count of recalls is none or 0 to 1,000, whoever writes it.
    for (const count of [-1, 1001]) {
      expect(await refusal(car({ recallCount: count })), String(count)).toContain(
        "listings_recall_count_check",
      );
      expect(await refusal(owned({ recallCount: count })), String(count)).toContain(
        "listings_recall_count_check",
      );
    }
    for (const count of [0, 1000, null]) {
      await car({ recallCount: count });
      await owned({ recallCount: count });
    }
    // One row for a car in one search.
    const vin = unique("VIN");
    await car({ vin });
    expect(await refusal(car({ vin }))).toContain("listings_search_vin");
  });
});

describe("a provider call logged against a search", () => {
  it("names the search's buyer, and a call no buyer caused names no search", async () => {
    const scope = await newScope();
    const searchId = await addSearch(scope);
    const log = (values: Partial<typeof listingCalls.$inferInsert>) =>
      systemRun(database.db, (tx) => tx.insert(listingCalls).values({ kind: "search", ...values }));
    expect(await refusal(log({ customerId: null, searchId }))).toContain(
      "listing_calls_search_has_customer_check",
    );
    await log({ customerId: scope.customerId, searchId });
    await log({ customerId: scope.customerId, searchId: null });
    await log({ customerId: null, searchId: null });
  });
});

describe("the trust level of an alert run", () => {
  it("is one an event may carry, and is not a source of a task or an observation", async () => {
    const scope = await newScope();
    const [event] = await systemRun(database.db, (tx) =>
      tx
        .insert(events)
        .values({
          customerId: scope.customerId,
          type: "search.found",
          source: "check",
          dedupeKey: unique("alert-event"),
          trust: "alert",
          payload: {},
        })
        .returning({ trust: events.trust }),
    );
    expect(event?.trust).toBe("alert");
    // The types say what the CHECKs say, so the compiler refuses "alert" as a source too: each
    // directive below fails the typecheck if the type ever takes it again.
    expect(
      await refusal(
        scope.run((tx) =>
          // @ts-expect-error "alert" is not a source of a task.
          tx.insert(tasks).values({ customerId: scope.customerId, title: "x", source: "alert" }),
        ),
      ),
    ).toContain("tasks_source_check");
    expect(
      await refusal(
        scope.run((tx) =>
          tx
            .insert(observations)
            // @ts-expect-error "alert" is not a source of an observation.
            .values({ customerId: scope.customerId, content: "x", source: "alert" }),
        ),
      ),
    ).toContain("observations_source_check");
  });
});

describe("the trust of every kind of run", () => {
  // Written out against the type, so a trust added to Trust and not here fails the typecheck.
  const EVERY: Record<Trust, true> = {
    customer: true,
    third_party: true,
    system: true,
    alert: true,
    dealer: true,
  };

  it("is each one the CHECKs on events.trust and runs.trust take, and they take no other", async () => {
    const scope = await newScope();
    const addEvent = (trust: Trust) =>
      systemRun(database.db, (tx) =>
        tx
          .insert(events)
          .values({
            customerId: scope.customerId,
            type: "dealer.message",
            source: "test",
            dedupeKey: unique(`trust-${trust}`),
            trust,
            payload: {},
          })
          .returning({ id: events.id }),
      );
    for (const trust of Object.keys(EVERY) as Trust[]) {
      const [event] = await addEvent(trust);
      const [run] = await scope.run((tx) =>
        tx
          .insert(runs)
          .values({ customerId: scope.customerId, eventId: event?.id ?? "", model: "m", trust })
          .returning({ trust: runs.trust }),
      );
      expect(run?.trust).toBe(trust);
    }
    expect(await refusal(addEvent("nobody" as Trust))).toContain("events_trust_check");
    const [event] = await addEvent("system");
    expect(
      await refusal(
        scope.run((tx) =>
          tx.insert(runs).values({
            customerId: scope.customerId,
            eventId: event?.id ?? "",
            model: "m",
            trust: "nobody" as Trust,
          }),
        ),
      ),
    ).toContain("runs_trust_check");
  });
});

describe("the dealer channel's tables", () => {
  /** A thread of the buyer's, opened as code opens one, in the buyer's scope. */
  async function addThread(scope: Scope) {
    return systemRun(database.db, (tx) =>
      openThread(tx, {
        customerId: scope.customerId,
        counterparty: "dealer",
        theirAddress: "Sales@Dealer.example",
        domain: "deals.example.org",
      }),
    );
  }

  /** An inbound email of the thread's, as the run of its event stores it. */
  async function addInbound(scope: Scope, threadId: string): Promise<string> {
    const eventId = await addDealerEvent(scope, await addressOf(scope, threadId));
    return insertInbound(scope, threadId, eventId);
  }

  async function addressOf(scope: Scope, threadId: string): Promise<string> {
    const [thread] = await scope.run((tx) =>
      tx.select().from(dealerThreads).where(eq(dealerThreads.id, threadId)),
    );
    return thread?.ourAddress ?? "";
  }

  /** A stored event of the buyer's, of a dealer's email to this address unless told otherwise. */
  async function addDealerEvent(
    scope: Scope,
    to: string,
    type = "dealer.message",
  ): Promise<string> {
    const [event] = await systemRun(database.db, (tx) =>
      tx
        .insert(events)
        .values({
          customerId: scope.customerId,
          type,
          source: "test",
          dedupeKey: unique("dealer-event"),
          trust: "dealer",
          payload: { to },
        })
        .returning({ id: events.id }),
    );
    return event?.id ?? "";
  }

  /** An inbound email as the run role stores one, resting on this event. */
  async function insertInbound(scope: Scope, threadId: string, eventId: string): Promise<string> {
    const event = { id: eventId };
    const [email] = await scope.run((tx) =>
      tx
        .insert(dealerEmails)
        .values({
          customerId: scope.customerId,
          threadId,
          direction: "in",
          fromAddress: "sales@dealer.example",
          toAddress: "q-x@deals.example.org",
          subject: "Re: quote",
          text: "Out the door is $27,412.",
          eventId: event?.id ?? "",
          verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "pass" },
          senderMatches: true,
          afterClose: false,
        })
        .returning({ id: dealerEmails.id }),
    );
    return email?.id ?? "";
  }

  it("gives the run role a read of threads, a read and an add of emails, and a policy on each", async () => {
    const rights = await rightsOf("ambaron_app");
    // A thread is opened only by owner-role code after its checks (the dealer list's migration).
    for (const [table, expected] of [
      ["dealer_threads", ["table dealer_threads SELECT"]],
      ["dealer_emails", ["table dealer_emails INSERT", "table dealer_emails SELECT"]],
    ] as const) {
      const on = rights.filter(
        (line) => line.startsWith(`table ${table} `) || line.startsWith(`column ${table}.`),
      );
      expect(on.sort(), table).toEqual([...expected]);
      expect(rights, table).toContain(`policy ${table}.customer_scope ALL {ambaron_app}`);
    }
  });

  it("lets a run read the two authentication facts where it reads the verdicts, and change neither", async () => {
    const scope = await newScope();
    const thread = await addThread(scope);
    const eventId = await addDealerEvent(scope, thread.ourAddress);
    const [email] = await scope.run((tx) =>
      tx
        .insert(dealerEmails)
        .values({
          customerId: scope.customerId,
          threadId: thread.id,
          direction: "in",
          fromAddress: "sales@dealer.example",
          toAddress: thread.ourAddress,
          subject: "Re: quote",
          text: "Out the door is $27,412.",
          eventId,
          verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "gray" },
          envelopeDomain: "bounce.dealer.example",
          dkimDomains: ["dealer.example"],
          senderMatches: true,
          afterClose: false,
        })
        .returning({ id: dealerEmails.id }),
    );
    const read = await scope.run((tx) =>
      tx
        .select({ envelope: dealerEmails.envelopeDomain, dkim: dealerEmails.dkimDomains })
        .from(dealerEmails)
        .where(eq(dealerEmails.id, email?.id ?? "")),
    );
    expect(read).toEqual([{ envelope: "bounce.dealer.example", dkim: ["dealer.example"] }]);
    for (const set of [{ envelopeDomain: "other.example" }, { dkimDomains: ["other.example"] }]) {
      expect(
        await refusal(
          scope.run((tx) =>
            tx
              .update(dealerEmails)
              .set(set)
              .where(eq(dealerEmails.id, email?.id ?? "")),
          ),
        ),
      ).toContain("permission denied");
    }
    // The facts are an inbound email's, in lower case.
    const another = await addDealerEvent(scope, thread.ourAddress);
    expect(
      await refusal(
        scope.run((tx) =>
          tx.insert(dealerEmails).values({
            customerId: scope.customerId,
            threadId: thread.id,
            direction: "in",
            fromAddress: "sales@dealer.example",
            toAddress: thread.ourAddress,
            subject: "Re: quote",
            text: "Hello",
            eventId: another,
            verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "gray" },
            envelopeDomain: "Dealer.example",
            senderMatches: true,
            afterClose: false,
          }),
        ),
      ),
    ).toContain("dealer_emails_authentication_check");
  });

  it("lets a run store an email only on its own link, and never name its place in the order", async () => {
    const scope = await newScope();
    const thread = await addThread(scope);
    const other = await addThread(scope);
    // An inbound email on an event of another kind, or one sent to another thread's address.
    const textEvent = await addDealerEvent(scope, thread.ourAddress, "message.received");
    expect(await refusal(insertInbound(scope, thread.id, textEvent))).toContain(
      "an inbound email rests on a dealer email event sent to its thread",
    );
    const elsewhere = await addDealerEvent(scope, other.ourAddress);
    expect(await refusal(insertInbound(scope, thread.id, elsewhere))).toContain(
      "an inbound email rests on a dealer email event sent to its thread",
    );
    // An outgoing email on a text's action, or on an email for another thread.
    const outgoing = (actionId: string) =>
      scope.run((tx) =>
        tx.insert(dealerEmails).values({
          customerId: scope.customerId,
          threadId: thread.id,
          direction: "out",
          fromAddress: thread.ourAddress,
          toAddress: thread.theirAddress,
          subject: "s",
          text: "t",
          actionId,
        }),
      );
    for (const actionId of [
      await addAction(scope, "message.send"),
      await addAction(scope, "email.send", { threadId: other.id }),
    ]) {
      expect(await refusal(outgoing(actionId))).toContain(
        "an outgoing email rests on an email action for its thread",
      );
    }
    await outgoing(await addAction(scope, "email.send", { threadId: thread.id }));
    // A seq the run names is not the run's to give: the database puts its own in its place,
    // past every number it gave before, whether the run named a number far off or one it had.
    const [last] = await scope.run((tx) =>
      tx
        .select({ seq: dealerEmails.seq })
        .from(dealerEmails)
        .orderBy(desc(dealerEmails.seq))
        .limit(1),
    );
    for (const named of [999_999, last?.seq ?? 1]) {
      const right = await addDealerEvent(scope, thread.ourAddress);
      await scope.run((tx) =>
        tx.execute(sql`insert into dealer_emails (seq, customer_id, thread_id, direction,
          from_address, to_address, subject, text, event_id, verdicts, sender_matches,
          after_close) values (${named}, ${scope.customerId}, ${thread.id}, 'in', 'a@b.example',
          ${thread.ourAddress}, 's', 't', ${right}, '{}', true, false)`),
      );
      const [stored] = await systemRun(database.db, (tx) =>
        tx
          .select({ seq: dealerEmails.seq })
          .from(dealerEmails)
          .where(eq(dealerEmails.eventId, right)),
      );
      expect(stored?.seq, String(named)).not.toBe(named);
      expect(stored?.seq ?? 0, String(named)).toBeGreaterThan(last?.seq ?? 0);
    }
  });

  it("holds every role to the order the database gives an email: the owner's and one nobody thought of as well as the run's", async () => {
    const scope = await newScope();
    const thread = await addThread(scope);
    const inbound = (seq: number | null, eventId: string) =>
      seq === null
        ? sql`insert into dealer_emails (customer_id, thread_id, direction, from_address,
            to_address, subject, text, event_id, verdicts, sender_matches, after_close)
            values (${scope.customerId}, ${thread.id}, 'in', 'a@b.example', ${thread.ourAddress},
            's', 't', ${eventId}, '{}', true, false)`
        : sql`insert into dealer_emails (seq, customer_id, thread_id, direction, from_address,
            to_address, subject, text, event_id, verdicts, sender_matches, after_close)
            values (${seq}, ${scope.customerId}, ${thread.id}, 'in',
            'a@b.example', ${thread.ourAddress}, 's', 't', ${eventId}, '{}', true, false)`;
    const seqOf = async (eventId: string) => {
      const [row] = await systemRun(database.db, (tx) =>
        tx
          .select({ seq: dealerEmails.seq })
          .from(dealerEmails)
          .where(eq(dealerEmails.eventId, eventId)),
      );
      return row?.seq ?? Number.NaN;
    };
    const highest = async () => {
      const [row] = await systemRun(database.db, (tx) =>
        tx
          .select({ seq: dealerEmails.seq })
          .from(dealerEmails)
          .orderBy(desc(dealerEmails.seq))
          .limit(1),
      );
      return row?.seq ?? 0;
    };
    // The owner, naming a number of its own: one far off, and one already given. The database
    // puts the sequence's next number in its place.
    for (const named of [999_999_999, 1]) {
      const before = await highest();
      const eventId = await addDealerEvent(scope, thread.ourAddress);
      await systemRun(database.db, (tx) => tx.execute(inbound(named, eventId)));
      const given = await seqOf(eventId);
      expect(given, String(named)).not.toBe(named);
      expect(given, String(named)).toBeGreaterThan(before);
    }
    // The owner naming none is given the next, in order.
    const owned: number[] = [];
    for (let at = 0; at < 2; at += 1) {
      const eventId = await addDealerEvent(scope, thread.ourAddress);
      await systemRun(database.db, (tx) => tx.execute(inbound(null, eventId)));
      owned.push(await seqOf(eventId));
    }
    expect(owned[1]).toBeGreaterThan(owned[0] ?? Number.NaN);
    // A third role, made for this test and given INSERT on the table and a policy that lets
    // it insert any row, so only the trigger stands in its way, is given the database's number
    // in place of its own as well. The server is shared by every test file, so the role is
    // dropped again whatever happens.
    const other = `ambaron_seq_probe_${Math.random().toString(36).slice(2, 10)}`;
    await systemRun(database.db, async (tx) => {
      await tx.execute(sql.raw(`create role ${other} nologin`));
      await tx.execute(sql.raw(`grant ${other} to current_user with set true, inherit false`));
      await tx.execute(sql.raw(`grant insert on dealer_emails to ${other}`));
      await tx.execute(
        sql.raw(
          `create policy seq_probe on dealer_emails for insert to ${other} with check (true)`,
        ),
      );
    });
    try {
      const before = await highest();
      const eventId = await addDealerEvent(scope, thread.ourAddress);
      await systemRun(database.db, async (tx) => {
        await tx.execute(sql.raw(`set local role ${other}`));
        await tx.execute(inbound(999_999_998, eventId));
      });
      const given = await seqOf(eventId);
      expect(given).not.toBe(999_999_998);
      expect(given).toBeGreaterThan(before);
    } finally {
      await systemRun(database.db, async (tx) => {
        await tx.execute(sql.raw("drop policy seq_probe on dealer_emails"));
        await tx.execute(sql.raw(`revoke all on dealer_emails from ${other}`));
        await tx.execute(sql.raw(`drop role ${other}`));
      });
    }
  });

  it("checks an email's place in the order with its owner's right, which a run can borrow for nothing else", async () => {
    // The run role has no right on the sequence, so the trigger takes its number as its owner.
    const [fn] = await rowsOf<{
      definer: boolean;
      config: string[] | null;
      owner: string;
      returns: string;
      run_executes: boolean;
      public_executes: boolean;
      run_on_sequence: boolean;
    }>(sql`
      select p.prosecdef as definer, p.proconfig as config, pg_get_userbyid(p.proowner) as owner,
             p.prorettype::regtype::text as returns,
             has_function_privilege('ambaron_app', p.oid, 'EXECUTE') as run_executes,
             exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_executes,
             has_sequence_privilege('ambaron_app', 'dealer_emails_seq_seq', 'SELECT')
               or has_sequence_privilege('ambaron_app', 'dealer_emails_seq_seq', 'USAGE') as run_on_sequence
        from pg_proc p where p.proname = 'dealer_emails_seq_given'`);
    const [me] = await rowsOf<{ name: string }>(sql`select current_user::text as name`);
    expect(fn).toEqual({
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
      owner: me?.name,
      returns: "trigger",
      run_executes: false,
      public_executes: false,
      run_on_sequence: false,
    });
    // A run cannot call it to learn anything: a trigger's function runs only as its trigger.
    const scope = await newScope();
    expect(
      await refusal(scope.run((tx) => tx.execute(sql`select dealer_emails_seq_given()`))),
    ).toMatch(/permission denied|can only be called as triggers/);
    // Nor read the sequence itself.
    expect(
      await refusal(scope.run((tx) => tx.execute(sql`select currval('dealer_emails_seq_seq')`))),
    ).toContain("permission denied");
    expect(
      await refusal(
        scope.run((tx) => tx.execute(sql`select last_value from dealer_emails_seq_seq`)),
      ),
    ).toContain("permission denied");
    // And the number the trigger takes with the owner's right is the sequence's next, so two
    // emails stored one after the other in one run's transaction are both taken, in order.
    const thread = await addThread(scope);
    const first = await addDealerEvent(scope, thread.ourAddress);
    const second = await addDealerEvent(scope, thread.ourAddress);
    const stored = await scope.run(async (tx) => {
      const rows = [];
      for (const eventId of [first, second]) {
        const [row] = await tx
          .insert(dealerEmails)
          .values({
            customerId: scope.customerId,
            threadId: thread.id,
            direction: "in",
            fromAddress: "sales@dealer.example",
            toAddress: thread.ourAddress,
            subject: "s",
            text: "t",
            eventId,
            verdicts: {
              spam: "pass",
              virus: "pass",
              spf: "pass",
              dkim: "pass",
              dmarc: "pass",
            },
            senderMatches: true,
            afterClose: false,
          })
          .returning({ seq: dealerEmails.seq });
        rows.push(row?.seq ?? Number.NaN);
      }
      return rows;
    });
    expect(stored).toHaveLength(2);
    expect(stored[1]).toBeGreaterThan(stored[0] ?? Number.NaN);
  });

  it("lets a run add an email and never change or delete one", async () => {
    const scope = await newScope();
    const thread = await addThread(scope);
    const emailId = await addInbound(scope, thread.id);
    for (const change of [{ text: "rewritten" }, { delivery: "bounced" as const }]) {
      expect(
        await refusal(
          scope.run((tx) =>
            tx.update(dealerEmails).set(change).where(eq(dealerEmails.id, emailId)),
          ),
        ),
        JSON.stringify(change),
      ).toContain("permission denied");
    }
    expect(
      await refusal(scope.run((tx) => tx.delete(dealerEmails).where(eq(dealerEmails.id, emailId)))),
    ).toContain("permission denied");
  });

  it("lets a run read a thread and never open one, change its status or close it", async () => {
    const scope = await newScope();
    const thread = await addThread(scope);
    expect(thread.status).toBe("open");
    expect(thread.theirAddress).toBe("sales@dealer.example");
    expect(
      await refusal(
        scope.run((tx) =>
          tx
            .update(dealerThreads)
            .set({ status: "closed", closedAt: new Date() })
            .where(eq(dealerThreads.id, thread.id)),
        ),
      ),
    ).toContain("permission denied");
    expect(
      await refusal(
        scope.run((tx) => tx.delete(dealerThreads).where(eq(dealerThreads.id, thread.id))),
      ),
    ).toContain("permission denied");
    expect(
      await refusal(
        scope.run((tx) =>
          tx.insert(dealerThreads).values({
            customerId: scope.customerId,
            counterparty: "dealer",
            ourAddress: `${unique("q-closed")}@deals.example.org`,
            theirAddress: "sales@dealer.example",
            status: "closed",
            closedAt: new Date(),
          }),
        ),
      ),
    ).toContain("permission denied");
    expect(
      await refusal(
        scope.run((tx) =>
          tx.insert(dealerThreads).values({
            customerId: scope.customerId,
            counterparty: "dealer",
            ourAddress: `${unique("q-open")}@deals.example.org`,
            theirAddress: "sales@dealer.example",
          }),
        ),
      ),
    ).toContain("permission denied");
    // The owner closes one.
    const [closed] = await systemRun(database.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: new Date() })
        .where(eq(dealerThreads.id, thread.id))
        .returning({ status: dealerThreads.status }),
    );
    expect(closed?.status).toBe("closed");
  });

  it("lets only the owner record a bounce or a complaint, and a run store an email with none", async () => {
    const scope = await newScope();
    const thread = await addThread(scope);
    const actionId = await addAction(scope, "email.send", { threadId: thread.id });
    const outgoing = {
      customerId: scope.customerId,
      threadId: thread.id,
      direction: "out" as const,
      fromAddress: thread.ourAddress,
      toAddress: thread.theirAddress,
      subject: "2024 Honda CR-V",
      text: "Hello",
      actionId,
    };
    expect(
      await refusal(
        scope.run((tx) => tx.insert(dealerEmails).values({ ...outgoing, delivery: "bounced" })),
      ),
    ).toContain("a run stores an email with no report of its delivery");
    const [stored] = await scope.run((tx) =>
      tx.insert(dealerEmails).values(outgoing).returning({ id: dealerEmails.id }),
    );
    const [marked] = await systemRun(database.db, (tx) =>
      tx
        .update(dealerEmails)
        .set({ delivery: "complained" })
        .where(eq(dealerEmails.id, stored?.id ?? ""))
        .returning({ delivery: dealerEmails.delivery }),
    );
    expect(marked?.delivery).toBe("complained");
  });

  it("holds an email to what its direction carries, and to its own buyer's thread", async () => {
    const [buyer, other] = [await newScope(), await newScope()];
    const thread = await addThread(buyer);
    const othersThread = await addThread(other);
    const actionId = await addAction(buyer, "message.send");
    const base = {
      customerId: buyer.customerId,
      threadId: thread.id,
      fromAddress: thread.ourAddress,
      toAddress: thread.theirAddress,
      subject: "s",
      text: "t",
    };
    for (const values of [
      { ...base, direction: "out" as const },
      { ...base, direction: "out" as const, actionId, senderMatches: true },
      { ...base, direction: "in" as const, actionId },
    ]) {
      expect(
        await refusal(systemRun(database.db, (tx) => tx.insert(dealerEmails).values(values))),
        JSON.stringify(values).slice(-60),
      ).toContain("dealer_emails_direction_check");
    }
    // Another buyer's thread, even by the owner.
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx
            .insert(dealerEmails)
            .values({ ...base, threadId: othersThread.id, direction: "out", actionId }),
        ),
      ),
    ).toContain("dealer_emails_thread_id_same_customer");
  });

  it("refuses a thread for anything but a dealer or a shipper, and an address in upper case", async () => {
    const scope = await newScope();
    const thread = {
      customerId: scope.customerId,
      ourAddress: "q-upper@deals.example.org",
      theirAddress: "sales@dealer.example",
    };
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(dealerThreads).values({ ...thread, counterparty: "lender" as "dealer" }),
        ),
      ),
    ).toContain("dealer_threads_counterparty_check");
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(dealerThreads).values({
            ...thread,
            counterparty: "dealer",
            ourAddress: "Q-Upper@deals.example.org",
          }),
        ),
      ),
    ).toContain("dealer_threads_addresses_check");
  });
});

describe("an email to a dealer, as the run role writes it", () => {
  const move = (scope: Scope, id: string, status: ActionStatus) =>
    scope.run((tx) => tx.update(actions).set({ status }).where(eq(actions.id, id)));

  it("is written waiting or approved and never as already sent or ended", async () => {
    const scope = await newScope();
    for (const status of ["approved", "awaiting_approval"] as const) {
      expect(await addAction(scope, "email.send", {}, status)).toBeTruthy();
    }
    for (const status of ["sending", "sent", "failed", "unknown", "cancelled"] as const) {
      expect(await refusal(addAction(scope, "email.send", {}, status)), status).toContain(
        "a run writes an email to a dealer as waiting or approved",
      );
    }
  });

  it("moves approved, sending, sent and stops there", async () => {
    const scope = await newScope();
    const id = await addAction(scope, "email.send");
    await move(scope, id, "sending");
    await move(scope, id, "sent");
    const [row] = await scope.run((tx) => tx.select().from(actions).where(eq(actions.id, id)));
    expect(row?.status).toBe("sent");
    for (const status of ["approved", "sending", "failed", "unknown"] as const) {
      expect(await refusal(move(scope, id, status)), status).toContain(
        "a finished email to a dealer is not changed",
      );
    }
    expect(
      await refusal(
        scope.run((tx) => tx.update(actions).set({ error: "x" }).where(eq(actions.id, id))),
      ),
    ).toContain("a finished email to a dealer is not changed");
  });

  it("never skips sending, never goes back, and never leaves an unknown or failed outcome", async () => {
    const scope = await newScope();
    const skipped = await addAction(scope, "email.send");
    expect(await refusal(move(scope, skipped, "sent"))).toContain(
      "an email to a dealer moves only forward",
    );
    const sending = await addAction(scope, "email.send");
    await move(scope, sending, "sending");
    expect(await refusal(move(scope, sending, "approved"))).toContain(
      "an email to a dealer moves only forward",
    );
    await move(scope, sending, "unknown");
    expect(await refusal(move(scope, sending, "approved"))).toContain(
      "a finished email to a dealer is not changed",
    );
    const failed = await addAction(scope, "email.send");
    await move(scope, failed, "failed");
    expect(await refusal(move(scope, failed, "approved"))).toContain(
      "a finished email to a dealer is not changed",
    );
    // A text is not held to this: its moves are the outbox's as before.
    const text = await addAction(scope, "message.send", {}, "sent");
    await move(scope, text, "approved");
  });

  it("keeps its kind and payload, and no other kind becomes one", async () => {
    const scope = await newScope();
    const id = await addAction(scope, "email.send", { threadId: "a" });
    expect(
      await refusal(
        scope.run((tx) =>
          tx
            .update(actions)
            .set({ payload: { threadId: "b" } })
            .where(eq(actions.id, id)),
        ),
      ),
    ).toMatch(/permission denied|keeps its kind/);
    // The owner may: the trigger is for the run role.
    const [owned] = await systemRun(database.db, (tx) =>
      tx.update(actions).set({ status: "approved" }).where(eq(actions.id, id)).returning(),
    );
    expect(owned?.status).toBe("approved");
  });
});

describe('the pictures uploaded to the texting provider (docs/listings.md, "Photos sent as bytes")', () => {
  it("are closed to the run role, and hold their outcome to its words even for the owner", async () => {
    const scope = await newScope();
    const attachmentId = "aaaaaaaa-bbbb-4ccc-8eee-000000000001";
    const actionId = "00000000-0000-4000-8000-0000000000e1";
    await systemRun(database.db, (tx) =>
      tx.insert(pictureUploads).values({ attachmentId, actionId, dueAt: new Date() }),
    );
    const attempts = [
      () => scope.run((tx) => tx.select().from(pictureUploads)),
      () =>
        scope.run((tx) =>
          tx.insert(pictureUploads).values({
            attachmentId: "aaaaaaaa-bbbb-4ccc-8eee-000000000002",
            actionId,
            dueAt: new Date(),
          }),
        ),
      () => scope.run((tx) => tx.update(pictureUploads).set({ dueAt: new Date() })),
      () => scope.run((tx) => tx.delete(pictureUploads)),
    ];
    for (const attempt of attempts) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
    const rights = await rightsOf("ambaron_app");
    expect(rights.filter((line) => line.includes("picture_uploads"))).toEqual([]);
    const [table] = await rowsOf<{ secured: boolean; policies: number }>(sql`
      select c.relrowsecurity as secured,
             (select count(*)::int from pg_policies p where p.tablename = 'picture_uploads') as policies
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relname = 'picture_uploads'`);
    expect(table).toEqual({ secured: true, policies: 0 });
    // An outcome only with its claim and its note, and only one of the two words.
    const write = (values: Partial<typeof pictureUploads.$inferInsert>) =>
      refusal(
        systemRun(database.db, (tx) =>
          tx
            .update(pictureUploads)
            .set(values)
            .where(eq(pictureUploads.attachmentId, attachmentId)),
        ),
      );
    expect(await write({ outcome: "refused" })).toContain("picture_uploads_values_check");
    expect(
      await write({ outcome: "lost" as "refused", note: "x", claimedAt: new Date() }),
    ).toContain("picture_uploads_values_check");
    expect(await write({ outcome: "refused", note: "x" })).toContain(
      "picture_uploads_values_check",
    );
    expect(await write({ outcome: "unknown", note: "x", claimedAt: new Date() })).toBe(
      "nothing was refused",
    );
    await systemRun(database.db, (tx) => tx.delete(pictureUploads));
  });
});
describe("the owner's faults (docs/owner.md)", () => {
  it("are closed to the run role: it can neither read nor write one, and has no right on the table", async () => {
    const scope = await newScope();
    const about = "00000000-0000-4000-8000-0000000000f1";
    await systemRun(database.db, (tx) =>
      tx.insert(ownerFaults).values({ fault: "dealer_confirmation_not_sent", about }),
    );
    const attempts = [
      () => scope.run((tx) => tx.select().from(ownerFaults)),
      () =>
        scope.run((tx) =>
          tx.insert(ownerFaults).values({
            fault: "dealer_confirmation_not_sent",
            about: "00000000-0000-4000-8000-0000000000f2",
          }),
        ),
      () => scope.run((tx) => tx.update(ownerFaults).set({ state: "listed" })),
      () => scope.run((tx) => tx.delete(ownerFaults)),
    ];
    for (const attempt of attempts) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
    const rights = await rightsOf("ambaron_app");
    expect(rights.filter((line) => line.includes("owner_faults"))).toEqual([]);
    // Row security is on with no policy, so even a mistaken grant would show a run no row.
    const [table] = await rowsOf<{ secured: boolean; policies: number }>(sql`
      select c.relrowsecurity as secured,
             (select count(*)::int from pg_policies p where p.tablename = 'owner_faults') as policies
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relname = 'owner_faults'`);
    expect(table).toEqual({ secured: true, policies: 0 });
    // The owner wrote it, and it is there.
    const kept = await systemRun(database.db, (tx) =>
      tx.select({ about: ownerFaults.about }).from(ownerFaults).where(eq(ownerFaults.about, about)),
    );
    expect(kept).toEqual([{ about }]);
  });

  it("hold, even for the owner, an about that is no uuid and no day, and the states to their words and times", async () => {
    const write = (values: Partial<typeof ownerFaults.$inferInsert>) =>
      systemRun(database.db, (tx) =>
        tx.insert(ownerFaults).values({
          fault: "listings_budget_reached",
          about: "2026-12-01",
          ...values,
        }),
      );
    for (const about of [
      "+15555550123",
      "5555550123",
      "pat@example.org",
      "the buyer said no",
      "cus_ABC123def456",
      "pi_3Nk2Lm4Op5Qr6St7",
      "00000000-0000-4000-8000-0000000000F3",
      "2026-12-01 ",
      "20261201",
      "",
    ]) {
      expect(await refusal(write({ about })), about).toContain("owner_faults_check");
    }
    for (const fault of ["Listings_Budget", "a b", "x".repeat(61), ""]) {
      expect(await refusal(write({ fault })), fault).toContain("owner_faults_check");
    }
    expect(await refusal(write({ state: "lost" as never }))).toContain("owner_faults_check");
    // A refusal's word exactly when it was refused, and only a fixed word.
    expect(await refusal(write({ state: "refused" }))).toContain("owner_faults_check");
    expect(await refusal(write({ about: "2026-12-02", refusal: "message_rejected" }))).toContain(
      "owner_faults_check",
    );
    expect(
      await refusal(
        write({
          about: "2026-12-03",
          state: "refused",
          refusal: "MessageRejected: rejected",
          settledAt: new Date(),
        }),
      ),
    ).toContain("owner_faults_check");
    // A claim has its time, and only a final state is settled.
    expect(await refusal(write({ about: "2026-12-04", state: "sending" }))).toContain(
      "owner_faults_check",
    );
    expect(await refusal(write({ about: "2026-12-05", state: "sent" }))).toContain(
      "owner_faults_check",
    );
    expect(await refusal(write({ about: "2026-12-06", settledAt: new Date() }))).toContain(
      "owner_faults_check",
    );
    // What is allowed goes in, once for its name and its id.
    await write({ about: "2026-12-07" });
    await write({
      about: "2026-12-08",
      state: "refused",
      refusal: "message_rejected",
      claimedAt: new Date(),
      settledAt: new Date(),
    });
    expect(await refusal(write({ about: "2026-12-07" }))).toContain("owner_faults_once");
  });
});

describe('the codes mailed to prove an address (docs/account.md, "Signing in by email")', () => {
  const RIGHTS = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

  it("is closed to the run role: no right in effect, row security on and no policy", async () => {
    const rights = await rightsOf("ambaron_app");
    expect(rights.filter((line) => line.includes("email_codes"))).toEqual([]);
    for (const right of RIGHTS) {
      const [row] = await rowsOf<{ held: boolean }>(
        sql.raw(
          `select has_table_privilege('ambaron_app', 'public.email_codes', '${right}') as held`,
        ),
      );
      expect(row?.held, right).toBe(false);
    }
    const [table] = await rowsOf<{ secured: boolean; policies: number }>(sql`
      select c.relrowsecurity as secured,
             (select count(*)::int from pg_policies p where p.tablename = 'email_codes') as policies
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relname = 'email_codes'`);
    expect(table).toEqual({ secured: true, policies: 0 });
  });

  it("gives the run role nothing on it even where the database's defaults grant every right to PUBLIC", async () => {
    const local = createDatabase();
    try {
      await local.db.execute(sql.raw("alter default privileges grant all on tables to public"));
      await local.migrate();
      const result: unknown = await local.db.execute(
        sql.raw(`
        select r.right_name as right,
               has_table_privilege('ambaron_app', 'email_codes', r.right_name) as effective
          from unnest(array['${RIGHTS.join("','")}']) as r(right_name)
         order by 1`),
      );
      const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
        right: string;
        effective: boolean;
      }[];
      expect(rows.filter((row) => row.effective)).toEqual([]);
      expect(rows).toHaveLength(RIGHTS.length);
    } finally {
      await local.close();
    }
  });
});

describe("the Buying Pass's waitlist from the website (docs/pass-waitlist.md)", () => {
  const RIGHTS = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

  it("is closed to the run role: no right on the table, row security on and no policy", async () => {
    const rights = await rightsOf("ambaron_app");
    expect(rights.filter((line) => line.includes("pass_waitlist"))).toEqual([]);
    const [table] = await rowsOf<{ secured: boolean; policies: number }>(sql`
      select c.relrowsecurity as secured,
             (select count(*)::int from pg_policies p where p.tablename = 'pass_waitlist') as policies
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relname = 'pass_waitlist'`);
    expect(table).toEqual({ secured: true, policies: 0 });
  });

  it("gives the run role nothing on it even where the database's defaults grant every right to PUBLIC", async () => {
    // A database whose default privileges grant every right on new tables to everyone, as the
    // review set one up: the migration takes them back from PUBLIC as well as from the run role.
    const local = createDatabase();
    try {
      await local.db.execute(sql.raw("alter default privileges grant all on tables to public"));
      await local.migrate();
      const result: unknown = await local.db.execute(
        sql.raw(`
        select r.right_name as right,
               has_table_privilege('ambaron_app', 'pass_waitlist', r.right_name) as effective
          from unnest(array['${RIGHTS.join("','")}']) as r(right_name)
         order by 1`),
      );
      const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
        right: string;
        effective: boolean;
      }[];
      expect(rows.filter((row) => row.effective)).toEqual([]);
      expect(rows).toHaveLength(RIGHTS.length);
    } finally {
      await local.close();
    }
  });
});

describe("a buyer's deletion (docs/deletion.md)", () => {
  it("is closed to the run role: it can neither read nor write a deletion, its own buyer's included", async () => {
    const scope = await newScope();
    await systemRun(database.db, (tx) =>
      tx.insert(deletions).values({ customerId: scope.customerId, requestedAt: new Date() }),
    );
    const attempts = [
      () => scope.run((tx) => tx.select().from(deletions)),
      () =>
        scope.run((tx) =>
          tx.insert(deletions).values({ customerId: scope.customerId, requestedAt: new Date() }),
        ),
      () => scope.run((tx) => tx.update(deletions).set({ waitingReason: "x" })),
      () => scope.run((tx) => tx.delete(deletions)),
    ];
    for (const attempt of attempts) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
    const rights = await rightsOf("ambaron_app");
    expect(rights.filter((line) => line.includes("deletions"))).toEqual([]);
    const [table] = await rowsOf<{ secured: boolean; policies: number }>(sql`
      select c.relrowsecurity as secured,
             (select count(*)::int from pg_policies p where p.tablename = 'deletions') as policies
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relname = 'deletions'`);
    expect(table).toEqual({ secured: true, policies: 0 });
  });

  it("lets the run role read the switches and the last sign of email, and never write them", async () => {
    const scope = await newScope();
    const searchId = await addSearch(scope);
    for (const attempt of [
      () => scope.run((tx) => tx.update(customers).set({ mailOffAt: new Date() })),
      () => scope.run((tx) => tx.update(customers).set({ mailActiveAt: new Date() })),
      () => scope.run((tx) => tx.update(searches).set({ mailOffAt: new Date() })),
    ]) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
    const rights = await rightsOf("ambaron_app");
    expect(rights.filter((line) => /mail_off_at|mail_active_at/.test(line))).toEqual([]);
    const [seen] = await scope.run((tx) =>
      tx.select({ off: customers.mailOffAt, active: customers.mailActiveAt }).from(customers),
    );
    expect(seen).toEqual({ off: null, active: null });
    const [search] = await scope.run((tx) =>
      tx.select({ off: searches.mailOffAt }).from(searches).where(eq(searches.id, searchId)),
    );
    expect(search).toEqual({ off: null });
    await systemRun(database.db, (tx) =>
      tx.update(searches).set({ mailOffAt: new Date() }).where(eq(searches.id, searchId)),
    );
  });

  it("keeps the mail columns empty on a search the run role adds (finding L1)", async () => {
    const scope = await newScope();
    const values = { customerId: scope.customerId, makes: ["Honda"], postalCode: "33101" };
    for (const attempt of [
      () => scope.run((tx) => tx.insert(searches).values({ ...values, mailOffAt: new Date() })),
      () =>
        scope.run((tx) =>
          tx.insert(searches).values({ ...values, status: "paused", idlePausedAt: new Date() }),
        ),
    ]) {
      expect(await refusal(attempt())).toContain("mail_off_at and idle_paused_at empty");
    }
    expect(await addSearch(scope)).toMatch(/^[0-9a-f-]{36}$/);
    const [owner] = await systemRun(database.db, (tx) =>
      tx
        .insert(searches)
        .values({ ...values, mailOffAt: new Date() })
        .returning({ off: searches.mailOffAt }),
    );
    expect(owner?.off).toBeInstanceOf(Date);
  });

  it("lets the run role read customers.closing_at and never write it", async () => {
    const scope = await newScope();
    expect(
      await refusal(scope.run((tx) => tx.update(customers).set({ closingAt: new Date() }))),
    ).toContain("permission denied");
    const rights = await rightsOf("ambaron_app");
    expect(rights.filter((line) => line.includes("closing_at"))).toEqual([]);
    const [seen] = await scope.run((tx) =>
      tx.select({ closingAt: customers.closingAt }).from(customers),
    );
    expect(seen).toEqual({ closingAt: null });
  });

  it("holds the row, even for the owner, to its steps, its buyer while unfinished, fixed words and a hash's shape", async () => {
    const write = (values: Partial<typeof deletions.$inferInsert>) =>
      systemRun(database.db, async (tx) => {
        const [buyer] = await tx.insert(customers).values({}).returning({ id: customers.id });
        await tx
          .insert(deletions)
          .values({ customerId: buyer?.id ?? null, requestedAt: new Date(), ...values });
      });
    const done = { step: "done" as const, customerId: null, doneAt: new Date() };
    for (const values of [
      { step: "gone" as never },
      { customerId: null },
      { doneAt: new Date() },
      { ...done, customerId: randomUUID() },
      { ...done, doneAt: null },
      { ...done, waitingReason: "provider_unreachable" },
      { waitingReason: "Stripe said: No such customer cus_123" },
      { waitingReason: "" },
      { phoneHash: "+15555550123" },
      { phoneHash: "A".repeat(64) },
    ]) {
      expect(await refusal(write(values)), JSON.stringify(values)).toContain("deletions_check");
    }
    await write({ waitingReason: "provider_unreachable", phoneHash: "a".repeat(64) });
    await write(done);
    // At most one unfinished deletion for a buyer.
    const scope = await newScope();
    const open = () =>
      systemRun(database.db, (tx) =>
        tx.insert(deletions).values({ customerId: scope.customerId, requestedAt: new Date() }),
      );
    await open();
    expect(await refusal(open())).toContain("deletions_one_open");
  });
});

describe("the cars a household keeps (docs/vehicles.md)", () => {
  const vinCar = (customerId: string, vin = "1HGCM82653A004353") => ({
    customerId,
    vin,
    modelYear: 2003,
    make: "HONDA",
    model: "Accord",
    trim: "EX-V6",
    bodyClass: "Coupe",
    fuel: "Gasoline",
    entered: "vin" as const,
    decodeCodes: "0",
    decodedAt: new Date(),
  });

  it("gives the run role a read, an add and a remove of its own customer's cars, and no update", async () => {
    const rights = await rightsOf("ambaron_app");
    expect(rights.filter((line) => line.includes("household_cars")).sort()).toEqual([
      "policy household_cars.customer_scope ALL {ambaron_app}",
      "table household_cars DELETE",
      "table household_cars INSERT",
      "table household_cars SELECT",
    ]);
    const mine = await newScope();
    const theirs = await newScope();
    const [row] = await mine.run((tx) =>
      tx.insert(householdCars).values(vinCar(mine.customerId)).returning({ id: householdCars.id }),
    );
    await theirs.run((tx) => tx.insert(householdCars).values(vinCar(theirs.customerId)));
    // Each sees its own car only, and cannot write one for another customer.
    expect(await mine.run((tx) => tx.select().from(householdCars))).toHaveLength(1);
    expect(
      await refusal(mine.run((tx) => tx.insert(householdCars).values(vinCar(theirs.customerId)))),
    ).toContain("row-level security");
    // No update, of a fact or of anything else.
    expect(
      await refusal(
        mine.run((tx) =>
          tx
            .update(householdCars)
            .set({ make: "TOYOTA" })
            .where(eq(householdCars.id, row?.id ?? "")),
        ),
      ),
    ).toContain("permission denied");
    // Removing another customer's car removes nothing; its own goes.
    await theirs.run((tx) => tx.delete(householdCars).where(eq(householdCars.id, row?.id ?? "")));
    expect(await mine.run((tx) => tx.select().from(householdCars))).toHaveLength(1);
    await mine.run((tx) => tx.delete(householdCars).where(eq(householdCars.id, row?.id ?? "")));
    expect(await mine.run((tx) => tx.select().from(householdCars))).toHaveLength(0);
  });

  it("keeps a VIN once for a customer, and holds a car to what the way it was added carries", async () => {
    const scope = await newScope();
    const add = (values: Partial<typeof householdCars.$inferInsert>) =>
      refusal(
        scope.run((tx) =>
          tx.insert(householdCars).values({ ...vinCar(scope.customerId), ...values }),
        ),
      );
    expect(await add({})).toBe("nothing was refused");
    expect(await add({})).toContain("household_cars_customer_vin");
    const typed = {
      vin: null,
      trim: null,
      bodyClass: null,
      fuel: null,
      entered: "typed" as const,
      decodeCodes: null,
      decodedAt: null,
    };
    // Two typed cars alike are two cars.
    expect(await add(typed)).toBe("nothing was refused");
    expect(await add(typed)).toBe("nothing was refused");
    const refusedFor: Partial<typeof householdCars.$inferInsert>[] = [
      { vin: "1HGCM82653A00435" },
      { vin: "1HGCM82653A0043530" },
      { vin: "1hgcm82653a004353" },
      { vin: "IHGCM82653A004353" },
      { vin: "1HGCM82653A0O4353" },
      { vin: "1HGCQ82653A004353" },
      { modelYear: 1899 },
      { modelYear: 2101 },
      { make: "" },
      { make: "x".repeat(61) },
      { model: "Ac\ncord" },
      { trim: "" },
      { bodyClass: "y".repeat(101) },
      { decodeCodes: "0, 400" },
      { decodeCodes: "abc" },
      { entered: "guessed" as "vin" },
      { decodeCodes: null },
      { decodedAt: null },
      { vin: null },
      { ...typed, vin: "2HGCM82653A004353" },
      { ...typed, trim: "EX" },
      { ...typed, decodeCodes: "0" },
      { ...typed, decodedAt: new Date() },
    ];
    for (const values of refusedFor) {
      expect(await add(values), JSON.stringify(values)).toContain("household_cars_values_check");
    }
    expect(await add({ vin: "2HGCM82653A004353", decodeCodes: "0,400" })).toBe(
      "nothing was refused",
    );
  });
});

// The Buying Pass's free quarter (docs/billing.md, "The free quarter with a Buying Pass";
// drizzle/0059_plan_grants_rights.sql): both tables are the owner's to write, and a run reads its
// own buyer's rows, all but the provider's id of a credit.
describe("the Buying Pass's free quarter and the plans it grants", () => {
  const DAY_MS = 86_400_000;

  /** A credit of the buyer's for a pass of theirs, as the owner records one when the pass goes live. */
  async function addCredit(
    scope: Scope,
    over: Partial<typeof passCredits.$inferInsert> = {},
  ): Promise<{ id: string; passId: string }> {
    const passId = over.passId ?? (await addPass(scope));
    const [row] = await systemRun(database.db, (tx) =>
      tx
        .insert(passCredits)
        .values({
          customerId: scope.customerId,
          passId,
          grantedAt: new Date(),
          lapsesAt: new Date(Date.now() + 180 * DAY_MS),
          ...over,
        })
        .returning({ id: passCredits.id }),
    );
    return { id: row?.id ?? "", passId };
  }

  /** A grant of the buyer's from a pass of theirs, as the owner writes one when a credit is redeemed. */
  async function addGrant(
    scope: Scope,
    over: Partial<typeof planGrants.$inferInsert> = {},
  ): Promise<{ id: string; passId: string }> {
    const passId = over.sourcePassId ?? (await addPass(scope));
    const [row] = await systemRun(database.db, (tx) =>
      tx
        .insert(planGrants)
        .values({
          customerId: scope.customerId,
          plan: "owner_small",
          startsAt: new Date(),
          endsAt: new Date(Date.now() + 90 * DAY_MS),
          sourcePassId: passId,
          ...over,
        })
        .returning({ id: planGrants.id }),
    );
    return { id: row?.id ?? "", passId };
  }

  it("gives a run a read of a credit's columns but the provider's id, a read of grants, and a policy on each", async () => {
    const rights = await rightsOf("ambaron_app");
    const on = (table: string) =>
      rights
        .filter((line) => line.startsWith(`table ${table} `) || line.startsWith(`column ${table}.`))
        .sort();
    expect(on("pass_credits")).toEqual(
      [
        "created_at",
        "customer_id",
        "granted_at",
        "id",
        "lapses_at",
        "pass_id",
        "redeem_started_at",
        "redeemed_as",
        "redeemed_at",
        "reminded_at",
      ]
        .map((column) => `column pass_credits.${column} SELECT`)
        .sort(),
    );
    expect(on("plan_grants")).toEqual(["table plan_grants SELECT"]);
    for (const table of ["pass_credits", "plan_grants"]) {
      expect(rights, table).toContain(`policy ${table}.customer_scope ALL {ambaron_app}`);
    }
  });

  it("lets a run read its own buyer's credits, never the provider's id, and write none", async () => {
    const scope = await newScope();
    const other = await newScope();
    const mine = await addCredit(scope);
    await addCredit(other);
    const seen = await scope.run((tx) =>
      tx
        .select({
          id: passCredits.id,
          customerId: passCredits.customerId,
          passId: passCredits.passId,
          lapsesAt: passCredits.lapsesAt,
          redeemedAt: passCredits.redeemedAt,
          redeemedAs: passCredits.redeemedAs,
          remindedAt: passCredits.remindedAt,
        })
        .from(passCredits),
    );
    // Row security holds the read to the buyer's own credit.
    expect(seen.map((row) => [row.id, row.customerId, row.passId])).toEqual([
      [mine.id, scope.customerId, mine.passId],
    ]);
    const attempts = [
      () => scope.run((tx) => tx.select().from(passCredits)),
      () => scope.run((tx) => tx.select({ ref: passCredits.providerRef }).from(passCredits)),
      () =>
        scope.run((tx) =>
          tx.insert(passCredits).values({
            customerId: scope.customerId,
            passId: mine.passId,
            grantedAt: new Date(),
            lapsesAt: new Date(Date.now() + DAY_MS),
          }),
        ),
      () => scope.run((tx) => tx.update(passCredits).set({ redeemStartedAt: new Date() })),
      () =>
        scope.run((tx) =>
          tx.update(passCredits).set({ redeemedAt: new Date(), redeemedAs: "grant" }),
        ),
      () => scope.run((tx) => tx.update(passCredits).set({ remindedAt: new Date() })),
      () =>
        scope.run((tx) =>
          tx.update(passCredits).set({ lapsesAt: new Date(Date.now() + 1000 * DAY_MS) }),
        ),
      () => scope.run((tx) => tx.delete(passCredits)),
    ];
    for (const attempt of attempts) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
    const [kept] = await systemRun(database.db, (tx) =>
      tx.select().from(passCredits).where(eq(passCredits.id, mine.id)),
    );
    expect(kept).toMatchObject({ redeemStartedAt: null, redeemedAt: null, remindedAt: null });
  });

  it("lets a run read its own buyer's grants and write none", async () => {
    const scope = await newScope();
    const other = await newScope();
    const mine = await addGrant(scope);
    await addGrant(other, { plan: "owner_household" });
    const seen = await scope.run((tx) => tx.select().from(planGrants));
    expect(seen.map((row) => [row.id, row.customerId, row.plan, row.sourcePassId])).toEqual([
      [mine.id, scope.customerId, "owner_small", mine.passId],
    ]);
    const attempts = [
      () =>
        scope.run((tx) =>
          tx.insert(planGrants).values({
            customerId: scope.customerId,
            plan: "fleet",
            startsAt: new Date(),
            endsAt: new Date(Date.now() + DAY_MS),
            sourcePassId: mine.passId,
          }),
        ),
      () =>
        scope.run((tx) =>
          tx.update(planGrants).set({ endsAt: new Date(Date.now() + 1000 * DAY_MS) }),
        ),
      () => scope.run((tx) => tx.update(planGrants).set({ plan: "owner_household" })),
      () => scope.run((tx) => tx.delete(planGrants)),
    ];
    for (const attempt of attempts) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
  });

  it("holds a credit, even for the owner, to its customer, pass and dates, and a redeemed one as it was redeemed", async () => {
    const scope = await newScope();
    const other = await newScope();
    const credit = await addCredit(scope);
    const anotherPass = await addPass(scope);
    const theirPass = await addPass(other);
    const byId = eq(passCredits.id, credit.id);
    const change = (set: Partial<typeof passCredits.$inferInsert>) =>
      refusal(systemRun(database.db, (tx) => tx.update(passCredits).set(set).where(byId)));
    for (const [label, set] of [
      ["customer", { customerId: other.customerId, passId: theirPass }],
      ["pass", { passId: anotherPass }],
      ["granted", { grantedAt: new Date(Date.now() - DAY_MS) }],
      ["lapses", { lapsesAt: new Date(Date.now() + 365 * DAY_MS) }],
    ] as const) {
      expect(await change(set), label).toContain("a credit keeps its customer, pass and dates");
    }
    // An attempt at a balance credit is counted once as it starts, and at no other time.
    for (const [label, set] of [
      ["started, not counted", { redeemStartedAt: new Date() }],
      ["started, counted twice", { redeemStartedAt: new Date(), balanceAttempts: 2 }],
      ["counted, not started", { balanceAttempts: 1 }],
    ] as const) {
      expect(await change(set), label).toContain(
        "an attempt at a balance credit is counted once, as it starts",
      );
    }
    // While unredeemed, the owner records a balance credit asked for and a reminder.
    expect(
      await change({ redeemStartedAt: new Date(), balanceAttempts: 1, remindedAt: new Date() }),
    ).toBe("nothing was refused");
    // An open attempt's count stays as it is until the attempt is closed.
    expect(await change({ balanceAttempts: 0 })).toContain(
      "an attempt at a balance credit is counted once, as it starts",
    );
    expect(
      await change({ redeemedAt: new Date(), redeemedAs: "balance", providerRef: "cbtxn_test_1" }),
    ).toBe("nothing was refused");
    // Once redeemed it stays as it was redeemed.
    for (const [label, set] of [
      ["redeemed at", { redeemedAt: new Date(Date.now() + DAY_MS) }],
      ["redeemed as", { redeemedAs: "grant" as const, providerRef: null }],
      ["provider's id", { providerRef: "cbtxn_test_2" }],
      ["unredeemed", { redeemedAt: null, redeemedAs: null, providerRef: null }],
    ] as const) {
      expect(await change(set), label).toContain("a redeemed credit stays as it was redeemed");
    }
    const [kept] = await systemRun(database.db, (tx) => tx.select().from(passCredits).where(byId));
    expect(kept).toMatchObject({
      customerId: scope.customerId,
      passId: credit.passId,
      redeemedAs: "balance",
      providerRef: "cbtxn_test_1",
    });
  });

  // The credit taken as $30 off a plan checkout's first bill (drizzle/0075_pass_credit_checkout.sql).
  it("never lets a run read or write the checkout a credit is set aside for", async () => {
    const scope = await newScope();
    await addCredit(scope);
    for (const attempt of [
      () => scope.run((tx) => tx.select({ held: passCredits.checkoutSessionId }).from(passCredits)),
      () => scope.run((tx) => tx.update(passCredits).set({ checkoutSessionId: "cs_test_run" })),
    ]) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
  });

  it("sets a credit aside for one checkout only while it can be used, and redeems it at that checkout alone", async () => {
    const scope = await newScope();
    const credit = await addCredit(scope);
    const byId = eq(passCredits.id, credit.id);
    const change = (set: Partial<typeof passCredits.$inferInsert>, id = credit.id) =>
      refusal(
        systemRun(database.db, (tx) =>
          tx.update(passCredits).set(set).where(eq(passCredits.id, id)),
        ),
      );
    // Redeemed at a checkout that does not hold it: refused.
    expect(
      await change({ redeemedAt: new Date(), redeemedAs: "checkout", providerRef: "cs_test_1" }),
    ).toContain("a credit is redeemed at a checkout only by the checkout it is set aside for");
    expect(await change({ checkoutSessionId: "cs_test_1" })).toBe("nothing was refused");
    // Held by one checkout, it is cleared before another holds it, and no balance attempt starts.
    expect(await change({ checkoutSessionId: "cs_test_2" })).toContain(
      "a credit set aside for one checkout is cleared before it is set aside for another",
    );
    expect(await change({ redeemStartedAt: new Date(), balanceAttempts: 1 })).toContain(
      "a credit set aside for a checkout is not asked for on the balance",
    );
    // Its provider's id is that checkout, and nothing else.
    expect(
      await change({ redeemedAt: new Date(), redeemedAs: "checkout", providerRef: "cs_test_9" }),
    ).toContain("pass_credits_values_check");
    expect(
      await change({ redeemedAt: new Date(), redeemedAs: "checkout", providerRef: "cs_test_1" }),
    ).toBe("nothing was refused");
    // Once redeemed, the checkout it names stays.
    for (const set of [{ checkoutSessionId: null }, { checkoutSessionId: "cs_test_2" }]) {
      expect(await change(set)).toContain("a redeemed credit stays as it was redeemed");
    }
    const [kept] = await systemRun(database.db, (tx) => tx.select().from(passCredits).where(byId));
    expect(kept).toMatchObject({ redeemedAs: "checkout", providerRef: "cs_test_1" });

    // Never on a credit being asked for on the balance, a redeemed one, a lapsed one, or one whose
    // pass was refunded; and never an id of another shape.
    const asked = await addCredit(scope);
    expect(await change({ redeemStartedAt: new Date(), balanceAttempts: 1 }, asked.id)).toBe(
      "nothing was refused",
    );
    expect(await change({ checkoutSessionId: "cs_test_3" }, asked.id)).toContain(
      "only a credit that is unredeemed and not being asked for is set aside for a checkout",
    );
    const granted = await addCredit(scope, { redeemedAt: new Date(), redeemedAs: "grant" });
    expect(await change({ checkoutSessionId: "cs_test_4" }, granted.id)).toContain(
      "a redeemed credit stays as it was redeemed",
    );
    const lapsed = await addCredit(scope, {
      grantedAt: new Date(Date.now() - 200 * DAY_MS),
      lapsesAt: new Date(Date.now() - DAY_MS),
    });
    expect(await change({ checkoutSessionId: "cs_test_5" }, lapsed.id)).toContain(
      "a credit that has lapsed or whose pass was refunded or disputed is not set aside",
    );
    const refunded = await addCredit(scope);
    await systemRun(database.db, (tx) =>
      tx.update(passes).set({ disputedAt: new Date() }).where(eq(passes.id, refunded.passId)),
    );
    expect(await change({ checkoutSessionId: "cs_test_6" }, refunded.id)).toContain(
      "a credit that has lapsed or whose pass was refunded or disputed is not set aside",
    );
    const fresh = await addCredit(scope);
    expect(await change({ checkoutSessionId: "cs test 7" }, fresh.id)).toContain(
      "pass_credits_values_check",
    );
    // Cleared while unredeemed, it can be set aside for another checkout.
    expect(await change({ checkoutSessionId: "cs_test_7" }, fresh.id)).toBe("nothing was refused");
    expect(await change({ checkoutSessionId: null }, fresh.id)).toBe("nothing was refused");
    expect(await change({ checkoutSessionId: "cs_test_8" }, fresh.id)).toBe("nothing was refused");
  });

  it("holds a credit's and a grant's values, and their pass to their own customer, even for the owner", async () => {
    const scope = await newScope();
    const other = await newScope();
    const theirPass = await addPass(other);
    const now = Date.now();
    for (const [label, over, constraint] of [
      [
        "lapses before granted",
        { grantedAt: new Date(now), lapsesAt: new Date(now - DAY_MS) },
        "pass_credits_values_check",
      ],
      [
        "an unknown way",
        { redeemedAt: new Date(), redeemedAs: "cash" as string as "grant" },
        "pass_credits_values_check",
      ],
      ["redeemed with no way", { redeemedAt: new Date() }, "pass_credits_values_check"],
      ["a way with no time", { redeemedAs: "grant" as const }, "pass_credits_values_check"],
      [
        "a provider's id on a grant",
        { redeemedAt: new Date(), redeemedAs: "grant" as const, providerRef: "cbtxn_x" },
        "pass_credits_values_check",
      ],
      ["another buyer's pass", { passId: theirPass }, "pass_credits_pass_id_same_customer"],
    ] as const) {
      expect(await refusal(addCredit(scope, over)), label).toContain(constraint);
    }
    for (const [label, over, constraint] of [
      ["free", { plan: "free" as string as PaidPlan }, "plan_grants_values_check"],
      ["plus", { plan: "plus" as string as PaidPlan }, "plan_grants_values_check"],
      [
        "ends before it starts",
        { startsAt: new Date(now), endsAt: new Date(now - DAY_MS) },
        "plan_grants_values_check",
      ],
      [
        "another buyer's pass",
        { sourcePassId: theirPass },
        "plan_grants_source_pass_id_same_customer",
      ],
    ] as const) {
      expect(await refusal(addGrant(scope, over)), label).toContain(constraint);
    }
    // One credit and one grant for each pass.
    const credit = await addCredit(scope);
    expect(await refusal(addCredit(scope, { passId: credit.passId }))).toContain(
      "pass_credits_pass",
    );
    const grant = await addGrant(scope);
    expect(await refusal(addGrant(scope, { sourcePassId: grant.passId }))).toContain(
      "plan_grants_source_pass",
    );
  });

  it("holds a grant, even for the owner, to its customer, plan, pass and start, and lets its end move", async () => {
    const scope = await newScope();
    const other = await newScope();
    const grant = await addGrant(scope);
    const anotherPass = await addPass(scope);
    const theirPass = await addPass(other);
    const byId = eq(planGrants.id, grant.id);
    const change = (set: Partial<typeof planGrants.$inferInsert>) =>
      refusal(systemRun(database.db, (tx) => tx.update(planGrants).set(set).where(byId)));
    for (const [label, set] of [
      ["customer", { customerId: other.customerId, sourcePassId: theirPass }],
      ["plan", { plan: "owner_household" as const }],
      ["pass", { sourcePassId: anotherPass }],
      ["start", { startsAt: new Date(Date.now() - DAY_MS) }],
    ] as const) {
      expect(await change(set), label).toContain(
        "a grant keeps its customer, plan, pass and start",
      );
    }
    const ends = new Date(Date.now() + 30 * DAY_MS);
    expect(await change({ endsAt: ends })).toBe("nothing was refused");
    const [kept] = await systemRun(database.db, (tx) => tx.select().from(planGrants).where(byId));
    expect(kept).toMatchObject({
      customerId: scope.customerId,
      plan: "owner_small",
      sourcePassId: grant.passId,
      endsAt: ends,
    });
  });

  it("goes with the pass it came from, and with the buyer", async () => {
    const scope = await newScope();
    const credit = await addCredit(scope);
    const grant = await addGrant(scope, { sourcePassId: credit.passId });
    await systemRun(database.db, (tx) => tx.delete(passes).where(eq(passes.id, credit.passId)));
    const left = await systemRun(database.db, async (tx) => ({
      credits: await tx.select().from(passCredits).where(eq(passCredits.id, credit.id)),
      grants: await tx.select().from(planGrants).where(eq(planGrants.id, grant.id)),
    }));
    expect(left).toEqual({ credits: [], grants: [] });
  });
});

// Step 4: owner alerts.
describe("the alerts about saved vehicles (docs/owner-alerts.md)", () => {
  const typedCar = async (scope: Scope) => {
    const [row] = await scope.run((tx) =>
      tx
        .insert(householdCars)
        .values({
          customerId: scope.customerId,
          modelYear: 2019,
          make: "Honda",
          model: "CR-V",
          entered: "typed",
        })
        .returning({ id: householdCars.id }),
    );
    if (!row) {
      throw new Error("no car");
    }
    return row.id;
  };

  it("lets the run role set a ZIP code and renewal dates, and read what housekeeping found", async () => {
    const rights = await rightsOf("ambaron_app");
    expect(rights.filter((line) => line.includes(" vehicle_")).sort()).toEqual([
      "column vehicle_alert_prefs.cover_chosen_at UPDATE",
      "column vehicle_alert_prefs.postal_code UPDATE",
      "column vehicle_alert_prefs.postal_set_at UPDATE",
      "policy vehicle_alert_prefs.customer_scope ALL {ambaron_app}",
      "policy vehicle_recall_campaigns.customer_scope ALL {ambaron_app}",
      "policy vehicle_renewals.customer_scope ALL {ambaron_app}",
      "policy vehicle_watch.customer_scope ALL {ambaron_app}",
      "table vehicle_alert_prefs INSERT",
      "table vehicle_alert_prefs SELECT",
      "table vehicle_recall_campaigns SELECT",
      "table vehicle_renewals DELETE",
      "table vehicle_renewals INSERT",
      "table vehicle_renewals SELECT",
      "table vehicle_watch SELECT",
    ]);
  });

  it("never lets a run stop or restart the emails, write what was told, or reach another's", async () => {
    const mine = await newScope();
    const theirs = await newScope();
    const myCar = await typedCar(mine);
    const theirCar = await typedCar(theirs);
    await mine.run((tx) =>
      tx
        .insert(vehicleAlertPrefs)
        .values({ customerId: mine.customerId, postalCode: "33130", postalSetAt: new Date() }),
    );
    expect(
      await refusal(
        theirs.run((tx) =>
          tx
            .insert(vehicleAlertPrefs)
            .values({ customerId: theirs.customerId, mailOffAt: new Date() }),
        ),
      ),
    ).toContain("a run does not stop vehicle alert emails");
    expect(
      await refusal(
        mine.run((tx) =>
          tx.insert(vehicleRenewals).values({
            customerId: mine.customerId,
            carId: myCar,
            kind: "insurance",
            dueOn: "2027-01-05",
            toldDays: 30,
            toldAt: new Date(),
          }),
        ),
      ),
    ).toContain("a run does not record a renewal reminder");
    expect(
      await refusal(
        mine.run((tx) =>
          tx
            .update(vehicleAlertPrefs)
            .set({ mailOffAt: null })
            .where(eq(vehicleAlertPrefs.customerId, mine.customerId)),
        ),
      ),
    ).toContain("permission denied");
    await mine.run((tx) =>
      tx.insert(vehicleRenewals).values({
        customerId: mine.customerId,
        carId: myCar,
        kind: "registration",
        dueOn: "2027-01-05",
      }),
    );
    expect(
      await refusal(
        mine.run((tx) => tx.update(vehicleRenewals).set({ toldDays: 30, toldAt: new Date() })),
      ),
    ).toContain("permission denied");
    // A renewal for another customer's car: refused by the pair, whatever the scope says.
    expect(
      await refusal(
        mine.run((tx) =>
          tx.insert(vehicleRenewals).values({
            customerId: mine.customerId,
            carId: theirCar,
            kind: "insurance",
            dueOn: "2027-01-05",
          }),
        ),
      ),
    ).toContain("vehicle_renewals_car_same_customer");
    expect(
      await refusal(
        mine.run((tx) =>
          tx.insert(vehicleWatch).values({ carId: myCar, customerId: mine.customerId }),
        ),
      ),
    ).toContain("permission denied");
    expect(
      await refusal(
        mine.run((tx) =>
          tx.insert(vehicleRecallCampaigns).values({
            carId: myCar,
            customerId: mine.customerId,
            campaign: "19V000001",
            parkWarning: false,
            foundFirst: true,
            news: "pending",
            seenAt: new Date(),
          }),
        ),
      ),
    ).toContain("permission denied");
    // The other customer reads none of it.
    expect(await theirs.run((tx) => tx.select().from(vehicleRenewals))).toHaveLength(0);
    expect(await theirs.run((tx) => tx.select().from(vehicleAlertPrefs))).toHaveLength(0);
  });

  it("holds every value to its form, and goes with the vehicle it is about", async () => {
    const scope = await newScope();
    const car = await typedCar(scope);
    const ownerWrite = (write: (tx: Parameters<Parameters<typeof systemRun>[1]>[0]) => unknown) =>
      refusal(systemRun(database.db, async (tx) => void (await write(tx))));
    expect(
      await ownerWrite((tx) =>
        tx
          .insert(vehicleAlertPrefs)
          .values({ customerId: scope.customerId, postalCode: "3313", postalSetAt: new Date() }),
      ),
    ).toContain("vehicle_alert_prefs_values_check");
    expect(
      await ownerWrite((tx) =>
        tx.insert(vehicleWatch).values({
          carId: car,
          customerId: scope.customerId,
          valueMedian: 21_000,
          valueCount: 12,
        }),
      ),
    ).toContain("vehicle_watch_values_check");
    expect(
      await ownerWrite((tx) =>
        tx.insert(vehicleRecallCampaigns).values({
          carId: car,
          customerId: scope.customerId,
          campaign: "06E023000",
          parkWarning: false,
          foundFirst: true,
          news: "pending",
          seenAt: new Date(),
        }),
      ),
    ).toContain("vehicle_recall_campaigns_values_check");
    expect(
      await ownerWrite((tx) =>
        tx.insert(vehicleRecallCampaigns).values({
          carId: car,
          customerId: scope.customerId,
          campaign: "19V000001",
          parkWarning: false,
          foundFirst: true,
          news: "told",
          seenAt: new Date(),
        }),
      ),
    ).toContain("vehicle_recall_campaigns_values_check");
    await systemRun(database.db, async (tx) => {
      await tx.insert(vehicleWatch).values({
        carId: car,
        customerId: scope.customerId,
        recallsCheckedAt: new Date(),
        recallsMatched: true,
        recallsListed: 1,
      });
      await tx.insert(vehicleRecallCampaigns).values({
        carId: car,
        customerId: scope.customerId,
        campaign: "19V000001",
        parkWarning: true,
        foundFirst: true,
        news: "pending",
        seenAt: new Date(),
      });
    });
    await scope.run((tx) =>
      tx.insert(vehicleRenewals).values({
        customerId: scope.customerId,
        carId: car,
        kind: "insurance",
        dueOn: "2027-03-01",
      }),
    );
    // The run removes its own car, and every alert row of it goes too.
    await scope.run((tx) => tx.delete(householdCars).where(eq(householdCars.id, car)));
    const left = await systemRun(database.db, async (tx) => ({
      watch: await tx.select().from(vehicleWatch).where(eq(vehicleWatch.carId, car)),
      campaigns: await tx
        .select()
        .from(vehicleRecallCampaigns)
        .where(eq(vehicleRecallCampaigns.carId, car)),
      renewals: await tx.select().from(vehicleRenewals).where(eq(vehicleRenewals.carId, car)),
    }));
    expect(left).toEqual({ watch: [], campaigns: [], renewals: [] });
  });
});

// Step 4: owner agent.
describe("the owner agent's tables (docs/owner-agent.md)", () => {
  const typedCar = async (scope: Scope) => {
    const [row] = await scope.run((tx) =>
      tx
        .insert(householdCars)
        .values({
          customerId: scope.customerId,
          modelYear: 2018,
          make: "Toyota",
          model: "Camry",
          entered: "typed",
        })
        .returning({ id: householdCars.id }),
    );
    if (!row) {
      throw new Error("no car");
    }
    return row.id;
  };
  const shopSearch = async (scope: Scope) => {
    const [row] = await systemRun(database.db, (tx) =>
      tx
        .insert(shopSearches)
        .values({
          customerId: scope.customerId,
          searchKey: randomUUID().replaceAll("-", "").padEnd(40, "0"),
          state: "asking",
          modelYear: 2018,
          make: "Toyota",
          model: "Camry",
          job: "brake pads",
          zip: "33130",
        })
        .returning({ id: shopSearches.id }),
    );
    if (!row) {
      throw new Error("no search");
    }
    return row.id;
  };
  const key = () => randomUUID().replaceAll("-", "").padEnd(40, "0");

  it("lets the run role choose covered vehicles and add estimates, and only read savings", async () => {
    const rights = await rightsOf("ambaron_app");
    const mine = (line: string) => /\b(covered_cars|shop_estimates|owner_savings)\b/.test(line);
    expect(rights.filter(mine).sort()).toEqual([
      "policy covered_cars.customer_scope ALL {ambaron_app}",
      "policy owner_savings.customer_scope ALL {ambaron_app}",
      "policy shop_estimates.customer_scope ALL {ambaron_app}",
      "table covered_cars DELETE",
      "table covered_cars INSERT",
      "table covered_cars SELECT",
      "table owner_savings SELECT",
      "table shop_estimates INSERT",
      "table shop_estimates SELECT",
    ]);
  });

  it("holds every row to the customer's own vehicle and search, and a run to no saving", async () => {
    const mine = await newScope();
    const theirs = await newScope();
    const myCar = await typedCar(mine);
    const theirCar = await typedCar(theirs);
    const mySearch = await shopSearch(mine);
    const theirSearch = await shopSearch(theirs);
    await mine.run((tx) =>
      tx
        .insert(coveredCars)
        .values({ customerId: mine.customerId, carId: myCar, position: 0, chosenAt: new Date() }),
    );
    expect(
      await refusal(
        mine.run((tx) =>
          tx.insert(coveredCars).values({
            customerId: mine.customerId,
            carId: theirCar,
            position: 1,
            chosenAt: new Date(),
          }),
        ),
      ),
    ).toContain("covered_cars_car_same_customer");
    expect(await refusal(mine.run((tx) => tx.update(coveredCars).set({ position: 3 })))).toContain(
      "permission denied",
    );
    await mine.run((tx) =>
      tx.insert(shopEstimates).values({
        customerId: mine.customerId,
        searchId: mySearch,
        amountCents: 48_000,
        saidKey: key(),
      }),
    );
    expect(
      await refusal(
        mine.run((tx) =>
          tx.insert(shopEstimates).values({
            customerId: mine.customerId,
            searchId: theirSearch,
            amountCents: 48_000,
            saidKey: key(),
          }),
        ),
      ),
    ).toContain("shop_estimates_search_same_customer");
    expect(
      await refusal(mine.run((tx) => tx.update(shopEstimates).set({ amountCents: 1 }))),
    ).toContain("permission denied");
    expect(
      await refusal(
        mine.run((tx) =>
          tx.insert(ownerSavings).values({
            customerId: mine.customerId,
            kind: "shop_quote",
            searchId: mySearch,
            bookedCallId: randomUUID(),
            quotedCallId: randomUUID(),
            baselineCents: 48_000,
            paidCents: 30_000,
            savedCents: 18_000,
            countedOn: "2026-12-08",
          }),
        ),
      ),
    ).toContain("permission denied");
    // Another customer's rows are not seen.
    const seen = await theirs.run((tx) => tx.select().from(coveredCars));
    expect(seen).toEqual([]);
  });

  it("refuses values out of shape, even from the owner", async () => {
    const scope = await newScope();
    const search = await shopSearch(scope);
    const ownerWrite = (write: (tx: Parameters<Parameters<typeof systemRun>[1]>[0]) => unknown) =>
      refusal(systemRun(database.db, async (tx) => void (await write(tx))));
    const saving = {
      customerId: scope.customerId,
      kind: "shop_quote" as const,
      searchId: search,
      bookedCallId: randomUUID(),
      quotedCallId: randomUUID(),
      countedOn: "2026-12-08",
    };
    expect(
      await ownerWrite((tx) =>
        tx
          .insert(ownerSavings)
          .values({ ...saving, baselineCents: 30_000, paidCents: 48_000, savedCents: -18_000 }),
      ),
    ).toContain("owner_savings_values_check");
    expect(
      await ownerWrite((tx) =>
        tx
          .insert(ownerSavings)
          .values({ ...saving, baselineCents: 48_000, paidCents: 30_000, savedCents: 1 }),
      ),
    ).toContain("owner_savings_values_check");
    expect(
      await ownerWrite((tx) =>
        tx.insert(shopEstimates).values({
          customerId: scope.customerId,
          searchId: search,
          amountCents: 0,
          saidKey: key(),
        }),
      ),
    ).toContain("shop_estimates_values_check");
    await systemRun(database.db, (tx) =>
      tx
        .insert(ownerSavings)
        .values({ ...saving, baselineCents: 48_000, paidCents: 30_000, savedCents: 18_000 }),
    );
    // One saving for a search.
    expect(
      await ownerWrite((tx) =>
        tx
          .insert(ownerSavings)
          .values({ ...saving, baselineCents: 48_000, paidCents: 30_000, savedCents: 18_000 }),
      ),
    ).toContain("owner_savings_search");
  });

  it("lets a removed vehicle take its cover choice with it", async () => {
    const scope = await newScope();
    const car = await typedCar(scope);
    await scope.run((tx) =>
      tx
        .insert(coveredCars)
        .values({ customerId: scope.customerId, carId: car, position: 0, chosenAt: new Date() }),
    );
    await scope.run((tx) => tx.delete(householdCars).where(eq(householdCars.id, car)));
    const left = await systemRun(database.db, (tx) =>
      tx.select().from(coveredCars).where(eq(coveredCars.carId, car)),
    );
    expect(left).toEqual([]);
  });
});
