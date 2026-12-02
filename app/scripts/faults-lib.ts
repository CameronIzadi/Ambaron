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
import {
  eventForOwner,
  OWNER_FAULTS_SHOWN,
  type OwnerEventRecord,
  ownerFaultList,
  type StoredFault,
} from "../src/owner/tell.js";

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

export const FAULTS_USAGE =
  "npm run faults [-- --all] [--settings <file>], or npm run faults -- event <id> [--settings <file>]";

export const NO_FAULTS = "No fault is stored.";

/** The one event's id was not a uuid as a fault prints it. Fixed words, repeating nothing given. */
export const NOT_AN_EVENT_ID = "That is not an event's id: an id is a uuid, as a fault prints it.";
/** No event has the id. Fixed words. */
export const NO_SUCH_EVENT = "No event has that id.";

const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What the command prints in place of a stored reason that is a database query's error. Such an
 * error quotes the query's values, and so can hold a buyer's words.
 */
export const DATABASE_ERROR_WITHHELD =
  "a database query failed. Its text is not printed here, because it can quote a buyer's words. The server's log has the error's class and code.";

/**
 * How a database query's error begins as stored: Drizzle's DrizzleQueryError (drizzle-orm's
 * errors.js, 0.45) writes "Failed query: <sql>\nparams: <values>", and safeErrorText keeps the
 * start of a message as it is. Held to that exact start, so that a reason of ours is printed as it
 * is, and any other error that quotes a value is not caught here: events.error itself still holds
 * whatever the error said.
 */
const DATABASE_ERROR_START = "Failed query:";

/** White space and control characters, any run of which the stored reason prints as one space. */
const NOT_PRINTED = /[\s\p{Cc}\u2028\u2029]+/gu;

export interface FaultsDeps {
  db: Db;
  /** faultsEnvironmentLine's words, printed first. */
  environment: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** One stored fault as the command prints it: four or five lines, all fixed words and our ids. */
export function faultLines(row: StoredFault): string[] {
  const when = minuteUtc(row.storedAt);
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

/** A time as the command prints every time: to the minute, in UTC. */
function minuteUtc(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * One event's record, as `npm run faults -- event <id>` prints it: its kind, when it was received,
 * its tries, its status and its stored reason, and nothing of its payload. A reason that is a
 * database query's error is never printed: DATABASE_ERROR_WITHHELD stands in its place. Any other
 * is printed on one line, with any run of white space or control characters made one space, so
 * that nothing in it can move the terminal's cursor or pass for a line of the command's own.
 */
export function eventLines(id: string, row: OwnerEventRecord): string[] {
  const reason = !row.error
    ? ""
    : row.error.startsWith(DATABASE_ERROR_START)
      ? DATABASE_ERROR_WITHHELD
      : row.error.replace(NOT_PRINTED, " ").trim();
  return [
    `Event ${id}`,
    `  Kind: ${row.type}`,
    `  Received: ${minuteUtc(row.receivedAt)}`,
    `  Tries: ${row.attempts}`,
    `  Status: ${row.status}`,
    `  Stored reason: ${reason || "none stored"}`,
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
  let eventId: string | undefined;
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: { settings: { type: "string" }, all: { type: "boolean" } },
      allowPositionals: true,
    });
    all = parsed.values.all === true;
    const [verb, id, ...rest] = parsed.positionals;
    if (verb === "event" && id !== undefined && rest.length === 0 && !all) {
      eventId = id;
    } else if (verb !== undefined) {
      deps.err(FAULTS_USAGE);
      return 2;
    }
  } catch {
    deps.err(FAULTS_USAGE);
    return 2;
  }
  if (eventId !== undefined) {
    return printEvent(eventId, deps);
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

/** `npm run faults -- event <id>`: an id that is not a uuid or names no event is refused in fixed words. */
async function printEvent(given: string, deps: FaultsDeps): Promise<number> {
  if (!EVENT_ID.test(given)) {
    deps.err(NOT_AN_EVENT_ID);
    return 2;
  }
  const id = given.toLowerCase();
  deps.out(deps.environment);
  const row = await eventForOwner(deps.db, id);
  if (!row) {
    deps.err(NO_SUCH_EVENT);
    return 1;
  }
  for (const line of eventLines(id, row)) {
    deps.out(line);
  }
  return 0;
}
