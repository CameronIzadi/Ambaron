// `npm run reaching`: the owner's hand on Ambaron's own texting numbers and on the numbers
// dealerships publish (docs/reaching.md, "The owner's command"). Run by hand, against the
// database DATABASE_URL names. Everything is inside runEntryPoint, so no error leaves with its own
// words: a driver's error can quote the database's address.
//
// Settings come from the environment, and from one file: the one `--settings <file>` names, or
// else .env the way the server reads it, as `npm run faults` reads them. It never migrates and
// prints no value of a setting.

import { loadEnvFile, runEntryPoint, SettingsError } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { reachingSettings, runReaching } from "./reaching-lib.js";

await runEntryPoint("The reaching command", async () => {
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
  const settings = reachingSettings(process.env);
  const rest =
    at < 0 ? argv : argv.filter((_, i) => i !== at && !(i === at + 1 && !argv[at]?.includes("=")));
  const database = createDatabase({
    url: settings.DATABASE_URL,
    pgliteDataDir: settings.PGLITE_DATA_DIR,
  });
  try {
    process.exitCode = await runReaching(rest, {
      db: database.db,
      numbersMax: settings.TEXT_NUMBERS_MAX,
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  } finally {
    await database.close();
  }
});
