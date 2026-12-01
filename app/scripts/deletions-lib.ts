// What `npm run deletions` does (docs/deletion.md, "The command"): it prints every unfinished
// buyer's deletion, oldest first, each with its id, when it was asked, the step it stands at, our
// fixed word for why it waits, and whether the owner has been told. Never a number, an address or
// a provider's id: the deletion's row holds none. It reads nothing else, writes nothing, and never
// migrates. scripts/deletions.ts runs it inside runEntryPoint.

import { parseArgs } from "node:util";
import { z } from "zod";
import { SettingsError } from "../src/config.js";
import type { Db } from "../src/db/client.js";
import { type UnfinishedDeletion, unfinishedDeletions } from "../src/deletion/deletions.js";

// --- Its own settings --------------------------------------------------------------------------

/**
 * The command's settings, checked here and not by the server's loadConfig: the database's address
 * is all it needs. Production needs DATABASE_URL. Errors name settings and never print a value.
 */
const CommandEnv = z.object({
  AMBARON_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1).optional(),
  PGLITE_DATA_DIR: z.string().min(1).optional(),
});

export type DeletionsSettings = z.infer<typeof CommandEnv>;

export function deletionsSettings(env: NodeJS.ProcessEnv): DeletionsSettings {
  const parsed = CommandEnv.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    throw new SettingsError(`these settings are not valid: ${names.join(", ")}`);
  }
  if (parsed.data.AMBARON_ENV === "production" && !parsed.data.DATABASE_URL) {
    throw new SettingsError("production needs DATABASE_URL");
  }
  return parsed.data;
}

/** The first line of every run: which environment it reads, in names only. */
export function deletionsEnvironmentLine(settings: DeletionsSettings): string {
  const database = settings.DATABASE_URL
    ? "the database DATABASE_URL names"
    : "an in-process database on this machine";
  return `Reading the buyers' deletions in ${settings.AMBARON_ENV}: ${database}.`;
}

// --- The command --------------------------------------------------------------------------------

export const DELETIONS_USAGE = "npm run deletions [-- --settings <file>]";

export const NO_DELETIONS = "No deletion is unfinished.";

export interface DeletionsDeps {
  db: Db;
  /** deletionsEnvironmentLine's words, printed first. */
  environment: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

const when = (at: Date) => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** One unfinished deletion as the command prints it: three lines of fixed words and our own id. */
export function deletionLines(row: UnfinishedDeletion): string[] {
  return [
    `${when(row.requestedAt)}  ${row.id}  at the ${row.step} step`,
    `  Waits: ${row.waitingReason ?? "nothing yet"}`,
    `  Owner told: ${row.stuckAt ? `yes, ${when(row.stuckAt)}` : "not yet"}`,
  ];
}

export async function runDeletions(argv: readonly string[], deps: DeletionsDeps): Promise<number> {
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: { settings: { type: "string" } },
      allowPositionals: true,
    });
    if (parsed.positionals.length > 0) {
      deps.err(DELETIONS_USAGE);
      return 2;
    }
  } catch {
    deps.err(DELETIONS_USAGE);
    return 2;
  }
  deps.out(deps.environment);
  const rows = await unfinishedDeletions(deps.db);
  if (rows.length === 0) {
    deps.out(NO_DELETIONS);
    return 0;
  }
  for (const row of rows) {
    for (const line of deletionLines(row)) {
      deps.out(line);
    }
  }
  return 0;
}
