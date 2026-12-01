// What `npm run faults` does (docs/owner.md, "The command"): it prints the owner's stored faults,
// newest first, each with when it was stored, its name, its fixed sentence, what to do, its one id
// or day, its state, and our word for a refusal when there is one; the newest 200 unless --all, and
// then one last line that says how many older ones are not shown. Nothing else: no address, no
// setting's value, no error's own words. It reads and writes nothing else, and never migrates.
// scripts/faults.ts runs it inside runEntryPoint.

import { parseArgs } from "node:util";
import { z } from "zod";
import { SettingsError } from "../src/config.js";
import type { Db } from "../src/db/client.js";
import { isOwnerFault, OWNER_FAULTS } from "../src/owner/faults.js";
import { OWNER_FAULTS_SHOWN, ownerFaultList, type StoredFault } from "../src/owner/tell.js";

// --- Its own settings --------------------------------------------------------------------------

/**
 * The command's settings, checked here and not by the server's loadConfig: the database's address
 * is all it needs, and it must start where the server's other settings are absent. Production
 * needs DATABASE_URL. Errors name settings and never print a value.
 */
const CommandEnv = z.object({
  AMBARON_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1).optional(),
  PGLITE_DATA_DIR: z.string().min(1).optional(),
});

export type FaultsSettings = z.infer<typeof CommandEnv>;

export function faultsSettings(env: NodeJS.ProcessEnv): FaultsSettings {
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
export function faultsEnvironmentLine(settings: FaultsSettings): string {
  const database = settings.DATABASE_URL
    ? "the database DATABASE_URL names"
    : "an in-process database on this machine";
  return `Reading the owner's faults in ${settings.AMBARON_ENV}: ${database}.`;
}

// --- The command --------------------------------------------------------------------------------

export const FAULTS_USAGE = "npm run faults [-- --all] [--settings <file>]";

export const NO_FAULTS = "No fault is stored.";

export interface FaultsDeps {
  db: Db;
  /** faultsEnvironmentLine's words, printed first. */
  environment: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** One stored fault as the command prints it: four or five lines, all fixed words and our ids. */
export function faultLines(row: StoredFault): string[] {
  const when = `${row.storedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  if (!isOwnerFault(row.fault)) {
    // A name a later version took off the list: the database held it to letters and underscores.
    return [
      `${when}  ${row.fault}  (${row.state})`,
      "  This name is not on this version's list of faults.",
      `  About: ${row.about}`,
    ];
  }
  const entry = OWNER_FAULTS[row.fault];
  return [
    `${when}  ${row.fault}  (${row.state})`,
    `  ${entry.says}`,
    `  What to do: ${entry.toDo}`,
    `  ${entry.about === "day" ? "Day" : "Id"}: ${row.about}`,
    ...(row.refusal ? [`  Refused by the mail provider: ${row.refusal}`] : []),
  ];
}

/** The last line when older faults are stored than were printed: a fault is never hidden unsaid. */
export function notShownLine(hidden: number): string {
  return hidden === 1
    ? "1 older fault is not shown. npm run faults -- --all prints every one."
    : `${hidden} older faults are not shown. npm run faults -- --all prints every one.`;
}

export async function runFaults(argv: readonly string[], deps: FaultsDeps): Promise<number> {
  let all: boolean;
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: { settings: { type: "string" }, all: { type: "boolean" } },
      allowPositionals: true,
    });
    if (parsed.positionals.length > 0) {
      deps.err(FAULTS_USAGE);
      return 2;
    }
    all = parsed.values.all === true;
  } catch {
    deps.err(FAULTS_USAGE);
    return 2;
  }
  deps.out(deps.environment);
  const { rows, total } = await ownerFaultList(deps.db, all ? "all" : OWNER_FAULTS_SHOWN);
  if (rows.length === 0) {
    deps.out(NO_FAULTS);
    return 0;
  }
  for (const row of rows) {
    for (const line of faultLines(row)) {
      deps.out(line);
    }
  }
  if (total > rows.length) {
    deps.out(notShownLine(total - rows.length));
  }
  return 0;
}
