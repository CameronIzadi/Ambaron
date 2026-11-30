// `npm run dealers -- <verb>`: Cameron's command for Ambaron's own list of dealers (docs/dealers.md,
// "The command"; the verbs are in scripts/dealers-lib.ts). Run by hand, against the database that
// DATABASE_URL names, with the listings provider LISTINGS names. Everything is inside
// runEntryPoint, so no error leaves with its own words: a driver's error can quote the database's
// address. Settings come from the environment, and from .env the way the server reads it.

import { readFile } from "node:fs/promises";
import {
  listingsFrom,
  loadConfig,
  loadEnvFile,
  runEntryPoint,
  SettingsError,
} from "../src/config.js";
import { systemClock } from "../src/core/clock.js";
import { createDatabase } from "../src/db/client.js";
import { ListingCalls } from "../src/listings/calls.js";
import { ListingDesk } from "../src/listings/desk.js";
import { FakeListings } from "../src/listings/fake.js";
import type { ListingProvider } from "../src/listings/types.js";
import { VisorListings } from "../src/listings/visor.js";
import { runDealers } from "./dealers-lib.js";

await runEntryPoint("The dealers command", async () => {
  loadEnvFile();
  const config = loadConfig();
  const source = listingsFrom(config);
  if (source === "off") {
    // Production with no listings provider: a store cannot be found, nor invited by its id.
    throw new SettingsError("the dealers command needs LISTINGS=visor and VISOR_API_KEY");
  }
  const provider: ListingProvider =
    source === "visor" && config.VISOR_API_KEY
      ? new VisorListings({ apiKey: config.VISOR_API_KEY, baseUrl: config.VISOR_BASE_URL })
      : new FakeListings();
  const database = createDatabase({
    url: config.DATABASE_URL,
    pgliteDataDir: config.PGLITE_DATA_DIR,
  });
  try {
    const desk = new ListingDesk({
      provider,
      ledger: new ListingCalls(database.db),
      clock: systemClock,
      dailyBudgetCents: config.LISTINGS_DAILY_BUDGET_CENTS,
      photosMinForReal: config.PHOTOS_MIN_FOR_REAL,
    });
    process.exitCode = await runDealers(process.argv.slice(2), {
      db: database.db,
      desk,
      provider: provider.name,
      baseUrl: config.PUBLIC_BASE_URL,
      inviteDays: config.DEALER_INVITE_DAYS,
      out: (line) => console.log(line),
      readFile: (path) => readFile(path, "utf8"),
    });
  } finally {
    await database.close();
  }
});
