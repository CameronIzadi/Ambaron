import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate as migratePostgres } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { prepareRunRole } from "./run-role.js";
import * as check from "./schema/check.js";
import * as features from "./schema/features.js";
// Step 4: owner agent.
import * as household from "./schema/household.js";
import * as live from "./schema/live.js";
// Step 4: owner alerts.
import * as ownership from "./schema/ownership.js";
import * as pass from "./schema/pass.js";
import * as reaching from "./schema/reaching.js";
import * as repair from "./schema/repair.js";
import * as shipping from "./schema/shipping.js";
import * as shops from "./schema/shops.js";
import * as vehicles from "./schema/vehicles.js";
import * as core from "./schema.js";

// Every table, from src/db/schema.ts and from each part's own file in src/db/schema/. A new
// file there is added here and nowhere else in the code: drizzle.config.ts reads the folder.
const schema = {
  ...core,
  ...check,
  ...features,
  ...live,
  ...pass,
  ...reaching,
  ...shipping,
  ...vehicles,
  // Step 4: owner alerts.
  ...ownership,
  // Step 4: shops.
  ...shops,
  // Step 4: the repair job.
  ...repair,
  // Step 4: owner agent.
  ...household,
};

/** The modules the schema is made of, by their file under src/db/. For the test that checks them. */
export const SCHEMA_MODULES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  "schema.ts": core,
  "schema/check.ts": check,
  "schema/features.ts": features,
  "schema/live.ts": live,
  "schema/pass.ts": pass,
  "schema/reaching.ts": reaching,
  "schema/shipping.ts": shipping,
  "schema/vehicles.ts": vehicles,
  // Step 4: owner alerts.
  "schema/ownership.ts": ownership,
  // Step 4: repair shops and calls to them (docs/shops.md).
  "schema/shops.ts": shops,
  // Step 4: the repair job.
  "schema/repair.ts": repair,
  // Step 4: owner agent (docs/owner-agent.md).
  "schema/household.ts": household,
};

/** The names more than one of these modules exports, in order. */
export function sharedNames(
  modules: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): string[] {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const module of Object.values(modules)) {
    for (const name of Object.keys(module)) {
      (seen.has(name) ? shared : seen).add(name);
    }
  }
  return [...shared].sort();
}

// The spread above keeps only the last of two exports of one name, and Drizzle Kit sees both
// tables: the handle would quietly lose one. So two files may never export the same name.
const clash = sharedNames(SCHEMA_MODULES);
if (clash.length > 0) {
  throw new Error(`two schema files export the same name: ${clash.join(", ")}`);
}

export type Schema = typeof schema;
/** The database handle. Works the same for hosted Postgres and for the in-process PGlite. */
export type Db = PgDatabase<PgQueryResultHKT, Schema>;
export type Tx = PgTransaction<PgQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;

export interface Database {
  db: Db;
  /** Prepares and checks the run role (src/db/run-role.ts), then applies the SQL migrations in ./drizzle. */
  migrate(): Promise<void>;
  close(): Promise<void>;
}

/** The server's numbers for timestamptz, timestamp and date: what a Date in a query can be. */
const DATE_TYPES = [1184, 1114, 1082];

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

export interface DatabaseOptions {
  /** A Postgres connection string. When absent, an in-process PGlite database is used. */
  url?: string | undefined;
  /** Folder for PGlite's files. When absent, PGlite keeps everything in memory. */
  pgliteDataDir?: string | undefined;
}

export function createDatabase(options: DatabaseOptions = {}): Database {
  if (options.url) {
    // prepare: false keeps this working behind a transaction-mode connection pooler.
    const client = postgres(options.url, {
      prepare: false,
      // The driver prints every notice as a raw object. A repeated migration always sends
      // two that mean nothing ("schema drizzle already exists, skipping" and the same for
      // its table), so those are dropped and any other is kept as one line.
      onnotice: (notice) => {
        if (notice.code !== "42P06" && notice.code !== "42P07") {
          console.warn(`postgres notice ${notice.code}: ${notice.message}`);
        }
      },
    });
    const db = drizzlePostgres(client, { schema });
    // Drizzle turns a column's date into text itself, and so that the driver does not do it
    // a second time it replaces the driver's own writers for the date types with ones that
    // pass a value through untouched. A Date written straight into a sql`` fragment, with no
    // column to say what it is, then reaches the driver as an object and the query fails.
    // PGlite takes one, so only a real server showed it (the day's count of unasked texts,
    // the check's and the timer pass's due rows, the limit on sign-ups). Such a Date is
    // written here the way Drizzle writes a column's.
    for (const type of DATE_TYPES) {
      client.options.serializers[type] = (value: unknown) =>
        value instanceof Date ? value.toISOString() : value;
    }
    return {
      db: db as unknown as Db,
      migrate: async () => {
        await prepareRunRole((statement) => client.unsafe(statement));
        await migratePostgres(db, { migrationsFolder: MIGRATIONS_FOLDER });
      },
      close: () => client.end({ timeout: 5 }),
    };
  }
  if (options.pgliteDataDir && !options.pgliteDataDir.includes("://")) {
    // PGlite makes the last folder of the path and not the ones above it, and then fails
    // at the first query with ENOENT. An address with a scheme (memory://) names no folder.
    mkdirSync(options.pgliteDataDir, { recursive: true });
  }
  const client = options.pgliteDataDir ? new PGlite(options.pgliteDataDir) : new PGlite();
  const db = drizzlePglite(client, { schema });
  return {
    db: db as unknown as Db,
    migrate: async () => {
      await prepareRunRole((statement) => client.exec(statement));
      await migratePglite(db, { migrationsFolder: MIGRATIONS_FOLDER });
    },
    close: () => client.close(),
  };
}
