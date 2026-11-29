import { defineConfig } from "drizzle-kit";

// Used only by `npm run db:generate`, which writes SQL migrations into ./drizzle.
// Row security, roles and grants are not in the schema file. They live in a
// hand-written migration (see drizzle/*_row_security.sql).
// The tables are in src/db/schema.ts and in one file for each part of phase 1 in
// src/db/schema/, all of which are read here (test/schema-files.test.ts holds the two lists
// to each other).
export default defineConfig({
  dialect: "postgresql",
  schema: ["./src/db/schema.ts", "./src/db/schema/*.ts"],
  out: "./drizzle",
});
