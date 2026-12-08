// What `npm run reaching` does (docs/reaching.md, "The owner's command"): the owner's hand on
// Ambaron's own texting numbers and on the numbers dealerships publish. It lists the numbers, adds
// one (never past TEXT_NUMBERS_MAX, T-Mobile's 49 a campaign without a number pool), retires one,
// and records a dealership's published number with where it is published. It never buys or
// registers a number at Telnyx: the number is bought and put on the campaign at Telnyx first, by
// hand, and then recorded here. It prints fixed words and the numbers the owner typed, never a
// setting's value or an error's own words. scripts/reaching.ts runs it inside runEntryPoint.

import { parseArgs } from "node:util";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { SettingsError } from "../src/config.js";
import type { Db } from "../src/db/client.js";
import { dealers } from "../src/db/schema/pass.js";
import { dealerPhones, textNumbers } from "../src/db/schema/reaching.js";
import { systemRun } from "../src/db/scope.js";
import { addTextNumber, retireTextNumber } from "../src/reaching/numbers.js";

// --- Its own settings --------------------------------------------------------------------------

const CommandEnv = z.object({
  AMBARON_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1).optional(),
  PGLITE_DATA_DIR: z.string().min(1).optional(),
  TEXT_NUMBERS_MAX: z.coerce.number().int().min(1).max(49).default(49),
});

export type ReachingSettings = z.infer<typeof CommandEnv>;

export function reachingSettings(env: NodeJS.ProcessEnv): ReachingSettings {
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

// --- The command --------------------------------------------------------------------------------

export const REACHING_USAGE = [
  "npm run reaching -- numbers",
  "npm run reaching -- add-number <+1 and ten digits>",
  "npm run reaching -- retire-number <+1 and ten digits>",
  "npm run reaching -- add-phone <dealer id> <+1 and ten digits> --purpose sales|main --source <https address where the dealership publishes it> [--texts]",
].join("\n");

export const REACHING_WORDS = {
  notE164: "That is not a number of the North American plan: write it as +1 and ten digits.",
  full: (max: number) =>
    `Ambaron already has ${max} active numbers, as many as TEXT_NUMBERS_MAX allows. Retire one first.`,
  added: (phone: string) => `${phone} is now one of Ambaron's texting numbers.`,
  already: (phone: string) => `${phone} is already one of Ambaron's numbers; nothing changed.`,
  retired: (phone: string) =>
    `${phone} is retired. Its lines are let go at the next housekeeping, and no new thread gets it.`,
  notOurs: "That is not one of Ambaron's active numbers; nothing changed.",
  noNumbers: "Ambaron has no texting number yet.",
  notADealer: "No dealer on Ambaron's list has that id.",
  badSource: "--source must be the https address where the dealership publishes the number.",
  badPurpose: "--purpose must be sales or main.",
  phoneAdded: (phone: string) => `${phone} is recorded as the dealership's published number.`,
  phoneAlready: (phone: string) =>
    `${phone} was already recorded for that dealership; nothing changed.`,
} as const;

const E164 = /^\+1[2-9]\d{2}[2-9]\d{6}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ReachingDeps {
  db: Db;
  numbersMax: number;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Runs one verb; answers the exit code. */
export async function runReaching(argv: readonly string[], deps: ReachingDeps): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch {
    deps.err(REACHING_USAGE);
    return 2;
  }
  const [verb, ...rest] = parsed.positionals;
  switch (verb) {
    case "numbers":
      return listNumbers(deps);
    case "add-number":
      return addNumber(deps, rest[0]);
    case "retire-number":
      return retireNumber(deps, rest[0]);
    case "add-phone":
      return addPhone(deps, rest[0], rest[1], parsed.values);
    default:
      deps.err(REACHING_USAGE);
      return 2;
  }
}

function parse(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      purpose: { type: "string" },
      source: { type: "string" },
      texts: { type: "boolean" },
    },
  });
}

async function listNumbers(deps: ReachingDeps): Promise<number> {
  const rows = await systemRun(deps.db, (tx) =>
    tx
      .select({ phone: textNumbers.phone, status: textNumbers.status })
      .from(textNumbers)
      .orderBy(asc(textNumbers.addedAt)),
  );
  if (rows.length === 0) {
    deps.out(REACHING_WORDS.noNumbers);
    return 0;
  }
  for (const row of rows) {
    deps.out(`${row.phone}  ${row.status}`);
  }
  return 0;
}

async function addNumber(deps: ReachingDeps, phone: string | undefined): Promise<number> {
  if (!phone || !E164.test(phone)) {
    deps.err(REACHING_WORDS.notE164);
    return 2;
  }
  const answer = await systemRun(deps.db, (tx) => addTextNumber(tx, phone, deps.numbersMax));
  if (answer === "full") {
    deps.err(REACHING_WORDS.full(deps.numbersMax));
    return 1;
  }
  deps.out(answer === "added" ? REACHING_WORDS.added(phone) : REACHING_WORDS.already(phone));
  return 0;
}

async function retireNumber(deps: ReachingDeps, phone: string | undefined): Promise<number> {
  if (!phone || !E164.test(phone)) {
    deps.err(REACHING_WORDS.notE164);
    return 2;
  }
  const retired = await systemRun(deps.db, (tx) => retireTextNumber(tx, phone, new Date()));
  if (!retired) {
    deps.err(REACHING_WORDS.notOurs);
    return 1;
  }
  deps.out(REACHING_WORDS.retired(phone));
  return 0;
}

async function addPhone(
  deps: ReachingDeps,
  dealerId: string | undefined,
  phone: string | undefined,
  options: {
    purpose?: string | undefined;
    source?: string | undefined;
    texts?: boolean | undefined;
  },
): Promise<number> {
  if (!dealerId || !UUID.test(dealerId)) {
    deps.err(REACHING_WORDS.notADealer);
    return 2;
  }
  if (!phone || !E164.test(phone)) {
    deps.err(REACHING_WORDS.notE164);
    return 2;
  }
  if (options.purpose !== "sales" && options.purpose !== "main") {
    deps.err(REACHING_WORDS.badPurpose);
    return 2;
  }
  const purpose = options.purpose;
  let source: URL | undefined;
  try {
    source = options.source ? new URL(options.source) : undefined;
  } catch {
    source = undefined;
  }
  if (source?.protocol !== "https:" || source.href.length > 500) {
    deps.err(REACHING_WORDS.badSource);
    return 2;
  }
  const sourceUrl = source.href;
  const answer = await systemRun(deps.db, async (tx) => {
    const [dealer] = await tx
      .select({ id: dealers.id })
      .from(dealers)
      .where(eq(dealers.id, dealerId))
      .limit(1);
    if (!dealer) {
      return "no_dealer" as const;
    }
    const made = await tx
      .insert(dealerPhones)
      .values({
        dealerId,
        phone,
        purpose,
        source: "owner",
        sourceUrl,
        takesTexts: options.texts === true,
      })
      .onConflictDoNothing()
      .returning({ id: dealerPhones.id });
    return made.length > 0 ? ("added" as const) : ("already" as const);
  });
  if (answer === "no_dealer") {
    deps.err(REACHING_WORDS.notADealer);
    return 1;
  }
  deps.out(
    answer === "added" ? REACHING_WORDS.phoneAdded(phone) : REACHING_WORDS.phoneAlready(phone),
  );
  return 0;
}
