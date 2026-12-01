// `npm run deletions`: every unfinished buyer's deletion, oldest first (docs/deletion.md, "The
// command"). Run by hand, against the database DATABASE_URL names. Everything is inside
// runEntryPoint, so no error leaves with its own words: a driver's error can quote the database's
// address.
//
// Settings come from the environment, and from one file: the one `--settings <file>` names, or
// else .env the way the server reads it, as `npm run faults` reads them. Its own settings check
// (deletionsSettings) needs only the database's address. It never migrates and prints no value of
// a setting.

import { loadEnvFile, runEntryPoint, SettingsError } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { deletionsEnvironmentLine, deletionsSettings, runDeletions } from "./deletions-lib.js";

await runEntryPoint("The deletions command", async () => {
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
  const settings = deletionsSettings(process.env);
  const database = createDatabase({
    url: settings.DATABASE_URL,
    pgliteDataDir: settings.PGLITE_DATA_DIR,
  });
  try {
    process.exitCode = await runDeletions(argv, {
      db: database.db,
      environment: deletionsEnvironmentLine(settings),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  } finally {
    await database.close();
  }
});
