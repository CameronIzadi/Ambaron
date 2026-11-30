// `npm run dealers -- <verb>`: Cameron's command for Ambaron's own list of dealers (docs/dealers.md,
// "The command"; the verbs are in scripts/dealers-lib.ts). Run by hand, against the database that
// DATABASE_URL names, with the listings provider LISTINGS names. Everything is inside
// runEntryPoint, so no error leaves with its own words: a driver's error can quote the database's
// address.
//
// Settings come from the environment, and from one file: the one `--settings <file>` names, read
// here with Node's own reader (loadEnvFile in src/config.ts, util.parseEnv), or else .env the way
// the server reads it. A session that runs the command with --settings never sees the database
// address or the listings key, and no value of a setting is ever printed. Its own settings check
// (commandSettings) needs only what the command uses, not the server's loadConfig.

import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { loadEnvFile, runEntryPoint, SettingsError } from "../src/config.js";
import { systemClock } from "../src/core/clock.js";
import { createDatabase } from "../src/db/client.js";
import { ListingCalls } from "../src/listings/calls.js";
import { ListingDesk } from "../src/listings/desk.js";
import { FakeListings } from "../src/listings/fake.js";
import type { ListingProvider } from "../src/listings/types.js";
import { VisorListings } from "../src/listings/visor.js";
import { commandSettings, environmentLine, runDealers } from "./dealers-lib.js";

await runEntryPoint("The dealers command", async () => {
  const argv = process.argv.slice(2);
  const at = argv.findIndex((arg) => arg === "--settings" || arg.startsWith("--settings="));
  const named =
    at < 0 ? undefined : argv[at]?.includes("=") ? argv[at]?.split("=")[1] : argv[at + 1];
  if (at >= 0) {
    if (!named) {
      throw new SettingsError("--settings needs the path of a settings file");
    }
    if (loadEnvFile(named) === "missing") {
      throw new SettingsError("the file --settings names was not found");
    }
  } else {
    loadEnvFile();
  }
  const settings = commandSettings(process.env);
  const provider: ListingProvider =
    settings.listings === "visor" && settings.VISOR_API_KEY
      ? new VisorListings({ apiKey: settings.VISOR_API_KEY, baseUrl: settings.VISOR_BASE_URL })
      : new FakeListings();
  const database = createDatabase({
    url: settings.DATABASE_URL,
    pgliteDataDir: settings.PGLITE_DATA_DIR,
  });
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  try {
    const desk = new ListingDesk({
      provider,
      ledger: new ListingCalls(database.db),
      clock: systemClock,
      dailyBudgetCents: settings.LISTINGS_DAILY_BUDGET_CENTS,
      // Cars are never read by this command; the desk takes the number all the same.
      photosMinForReal: 4,
    });
    process.exitCode = await runDealers(argv, {
      db: database.db,
      desk,
      provider: provider.name,
      baseUrl: settings.PUBLIC_BASE_URL,
      inviteDays: settings.DEALER_INVITE_DAYS,
      environment: environmentLine(settings),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
      readFile: async (path) => new Uint8Array(await readFile(path)),
      terminal: {
        interactive,
        ask: async (question) => {
          const terminal = createInterface({ input: process.stdin, output: process.stdout });
          try {
            return await terminal.question(question);
          } finally {
            terminal.close();
          }
        },
      },
    });
  } finally {
    await database.close();
  }
});
