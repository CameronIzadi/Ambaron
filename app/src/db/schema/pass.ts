// Tables of the Buying Pass and the dealer channel: the pass and its payment, dealer threads,
// their emails and written quotes. None yet.
//
// How a table is added here, the same for every file in this folder (README, "Layout"):
// - Declare it with pgTable, as src/db/schema.ts does. Import what it links to (customers and
//   the rest) from "../schema.js"; never import this file from there, so the two cannot load
//   each other.
// - Export it from here. src/db/client.ts hands every file of this folder to the database
//   handle, and drizzle.config.ts reads every file of it, so `npm run db:generate` writes the
//   table's migration and the run's typed queries know it.
// - Then, as for any table, write its grants and row-security policy in a hand-written
//   migration, named for the run role ambaron_app (AGENTS.md, "Schema change"):
//   test/architecture.test.ts reads every migration and fails on a table with a customer's data
//   and no policy.

export {};
