// `npm run passes -- <verb>`: Cameron's command for the Buying Pass's refunds that need him
// (docs/pass.md, "The owner's command"; the verbs are in scripts/passes-lib.ts). Run by hand,
// against the database that DATABASE_URL names. Everything is inside runEntryPoint, so no error
// leaves with its own words: a driver's error can quote the database's address.
//
// Settings come from the environment, and from one file: the one `--settings <file>` names, or
// else .env the way the server reads it. No value of a setting is ever printed.

import { z } from "zod";
import { loadEnvFile, runEntryPoint, SettingsError } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { runPasses } from "./passes-lib.js";

const CommandEnv = z.object({
  AMBARON_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1).optional(),
  PGLITE_DATA_DIR: z.string().min(1).optional(),
});

await runEntryPoint("The passes command", async () => {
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
  const parsed = CommandEnv.safeParse(process.env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    throw new SettingsError(`these settings are not valid: ${names.join(", ")}`);
  }
  const settings = parsed.data;
  if (settings.AMBARON_ENV === "production" && !settings.DATABASE_URL) {
    throw new SettingsError("production needs DATABASE_URL");
  }
  const taken = at < 0 ? 0 : argv[at]?.includes("=") ? 1 : 2;
  const args = argv.filter((_, index) => index < at || index >= at + taken || at < 0);
  const database = createDatabase({
    url: settings.DATABASE_URL,
    pgliteDataDir: settings.PGLITE_DATA_DIR,
  });
  try {
    process.stdout.write(
      `Running against ${settings.AMBARON_ENV}: ${settings.DATABASE_URL ? "the database DATABASE_URL names" : "an in-process database on this machine"}.\n`,
    );
    process.exitCode = await runPasses(args, {
      db: database.db,
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  } finally {
    await database.close();
  }
});
