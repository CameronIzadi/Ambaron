// `npm run passes -- <verb> --settings <file>`: Cameron's command for the Buying Pass's refunds
// that need him (docs/pass.md, "The owner's command"; the verbs are in scripts/passes-lib.ts). Run
// by hand. Everything is inside runEntryPoint, so no error leaves with its own words: a driver's
// error can quote the database's address.
//
// Its settings come only from the file `--settings <file>` names, read with Node's own reader, and
// never from the environment it inherits: a production DATABASE_URL left in a shell cannot point
// it at the wrong database (Sol's finding 15). Its first line names the environment and the
// database it will use, the host and the database's name and never the password. No value of a
// setting is printed beyond that.

import { z } from "zod";
import { loadEnvFile, runEntryPoint, SettingsError } from "../src/config.js";
import { createDatabase } from "../src/db/client.js";
import { databaseNamed, runPasses } from "./passes-lib.js";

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
  if (!named) {
    throw new SettingsError("the passes command needs --settings <file>, the file it reads alone");
  }
  const fileEnv: NodeJS.ProcessEnv = {};
  if (loadEnvFile(named, fileEnv) === "missing") {
    throw new SettingsError("the file --settings names was not found");
  }
  const parsed = CommandEnv.safeParse(fileEnv);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    throw new SettingsError(`these settings are not valid: ${names.join(", ")}`);
  }
  const settings = parsed.data;
  if (settings.AMBARON_ENV === "production" && !settings.DATABASE_URL) {
    throw new SettingsError("production needs DATABASE_URL");
  }
  const taken = argv[at]?.includes("=") ? 1 : 2;
  const args = argv.filter((_, index) => index < at || index >= at + taken);
  const database = createDatabase({
    url: settings.DATABASE_URL,
    pgliteDataDir: settings.PGLITE_DATA_DIR,
  });
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  try {
    process.stdout.write(
      `Running against ${settings.AMBARON_ENV}, from ${named}: ${databaseNamed(settings.DATABASE_URL, settings.PGLITE_DATA_DIR)}.\n`,
    );
    process.exitCode = await runPasses(args, {
      db: database.db,
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
      terminal: {
        interactive,
        ask: async (question) => {
          const { createInterface } = await import("node:readline/promises");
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
