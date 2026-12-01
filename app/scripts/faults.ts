// `npm run faults`: the owner's stored faults, newest first (docs/owner.md, "The command"). Run by
// hand, against the database DATABASE_URL names. Everything is inside runEntryPoint, so no error
// leaves with its own words: a driver's error can quote the database's address.
//
// Settings come from the environment, and from one file: the one `--settings <file>` names, or
// else .env the way the server reads it, as `npm run dealers` reads them. Its own settings check
// (faultsSettings) needs only the database's address. It never migrates and prints no value of a
// setting.

import { loadEnvFile, runEntryPoint, SettingsError } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { faultsEnvironmentLine, faultsSettings, runFaults } from "./faults-lib.js";

await runEntryPoint("The faults command", async () => {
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
  const settings = faultsSettings(process.env);
  const database = createDatabase({
    url: settings.DATABASE_URL,
    pgliteDataDir: settings.PGLITE_DATA_DIR,
  });
  try {
    process.exitCode = await runFaults(argv, {
      db: database.db,
      environment: faultsEnvironmentLine(settings),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  } finally {
    await database.close();
  }
});
