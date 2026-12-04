// What `npm run dealers -- <verb>` does (docs/dealers.md, "The command"): Cameron's own tool for
// Ambaron's list of dealers, run by hand, or by an AI session he runs with his mailbox connected.
// Not a web page and not a tool of any run. It finds a store through the listings desk, makes the
// invite links he pastes into his own emails, records a reply he got as evidence, settles (only at
// a terminal, by a person typing the dealership's name) or withdraws an opt-in, and prints what is
// open and the counts.
//
// The rule it keeps: no verb routes a buyer's request to an address in one step that is not a
// person at a terminal. invite only makes a link, log-reply only stores evidence and a
// confirmation email for the dealer's own click, and confirm refuses unless it is run by hand.
// Text from an email reaches it only as a file of evidence (log-reply --words), which is stored
// and never read for meaning: nothing here looks in it for an address, a yes or anything else.
//
// It prints no error object, no token, no setting's value and no address of the database: only
// fixed words, what the desk cleaned, and the one link it was asked for, every value cleaned of
// line breaks and control characters. scripts/dealers.ts runs it inside runEntryPoint.

import { parseArgs } from "node:util";
import { parse as parseCsv } from "csv-parse/sync";
import { z } from "zod";
import { askCounts } from "../src/billing/pass-asks.js";
import { passWaitlistCounts } from "../src/billing/pass-waitlist.js";
import { SettingsError } from "../src/config.js";
import type { Db } from "../src/db/client.js";
import {
  confirmByHand,
  dealerOf,
  ensureDealer,
  InviteFileRefused,
  type InviteMade,
  isDealerSuppressed,
  listAddress,
  logReply,
  makeInvite,
  makeInvites,
  openItems,
  reachCounts,
  withdrawDealer,
} from "../src/dealers/directory.js";
import type { ListingDesk } from "../src/listings/desk.js";
import { type CleanDealer, ListingSearchError } from "../src/listings/types.js";

// --- Its own settings --------------------------------------------------------------------------

/**
 * The command's settings, checked here and not by the server's loadConfig: it needs only these,
 * and must start where the server's other settings are absent. In production it needs
 * DATABASE_URL, an https PUBLIC_BASE_URL and LISTINGS=visor with VISOR_API_KEY, and refuses every
 * stand-in, as the server does. Errors name settings and never print a value.
 */
const CommandEnv = z.object({
  AMBARON_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1).optional(),
  PGLITE_DATA_DIR: z.string().min(1).optional(),
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:3000"),
  LISTINGS: z.enum(["visor", "stand-in", "off"]).optional(),
  VISOR_API_KEY: z.string().min(1).optional(),
  VISOR_BASE_URL: z.string().url().default("https://api.visor.vin/v1"),
  LISTINGS_DAILY_BUDGET_CENTS: z.coerce.number().int().min(0).max(100_000).default(200),
  DEALER_INVITE_DAYS: z.coerce.number().int().min(1).max(365).default(45),
  DEALER_EMAIL_DOMAIN: z.string().min(4).max(235).optional(),
});

export type CommandSettings = z.infer<typeof CommandEnv> & { listings: "visor" | "stand-in" };

export function commandSettings(env: NodeJS.ProcessEnv): CommandSettings {
  const parsed = CommandEnv.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    throw new SettingsError(`these settings are not valid: ${names.join(", ")}`);
  }
  const config = parsed.data;
  const production = config.AMBARON_ENV === "production";
  const listings = config.LISTINGS ?? (production ? "off" : "stand-in");
  if (listings === "off") {
    throw new SettingsError("the dealers command needs LISTINGS=visor and VISOR_API_KEY");
  }
  if (listings === "visor" && !config.VISOR_API_KEY) {
    throw new SettingsError("LISTINGS=visor needs VISOR_API_KEY");
  }
  if (production) {
    if (listings !== "visor") {
      // Made-up stores have no place on the real list.
      throw new SettingsError("production needs LISTINGS to be visor");
    }
    if (!config.DATABASE_URL) {
      throw new SettingsError("production needs DATABASE_URL");
    }
    if (!/^https:\/\//i.test(config.PUBLIC_BASE_URL)) {
      throw new SettingsError("production needs PUBLIC_BASE_URL to be an https address");
    }
  }
  return { ...config, listings };
}

/** The first line of every run: which environment it writes to, in names only. */
export function environmentLine(settings: CommandSettings): string {
  const database = settings.DATABASE_URL
    ? "the database DATABASE_URL names"
    : "an in-process database on this machine";
  const listings = settings.listings === "visor" ? "Visor" : "the stand-in's made-up stores";
  return `Running against ${settings.AMBARON_ENV}: ${database}, with listings from ${listings}.`;
}

// --- The verbs ----------------------------------------------------------------------------------

export interface DealersDeps {
  db: Db;
  /** The one caller of the listings provider. */
  desk: ListingDesk;
  /** The listings provider's name, as the list stores it with each dealer ("visor", "stand-in"). */
  provider: string;
  /** PUBLIC_BASE_URL, which the invite page is under. */
  baseUrl: string;
  /** DEALER_INVITE_DAYS. */
  inviteDays: number;
  /** environmentLine's words, printed first: on stdout, or on stderr with --json. */
  environment: string;
  /** Standard output: the answer, and in --json mode one JSON object and nothing else. */
  out: (line: string) => void;
  /** Standard error: diagnostics in --json mode. */
  err: (line: string) => void;
  readFile: (path: string) => Promise<Uint8Array>;
  /**
   * The terminal, for confirm alone: whether standard input and output are both a terminal, and a
   * way to ask the person a question. Left out, confirm refuses.
   */
  terminal?: { interactive: boolean; ask: (question: string) => Promise<string> } | undefined;
  /** For tests of a file of invites: runs inside its transaction, after the checks. */
  beforeWrite?: Parameters<typeof makeInvites>[2]["beforeWrite"];
}

export const USAGE = [
  "npm run dealers -- <verb> [--settings <file>]",
  '  find "<name>" [--town <town>] [--json]   stores of that name, with the provider\'s id to invite by',
  "  find --website <address> [--json]        the store with that website",
  "  invite --dealer <provider id> --to <address> [--again] [--json]",
  "                                           an invite link for one store, to paste into your email to that address",
  "  invite --file <file.csv> [--again] [--json]",
  "                                           invite links for every store in a file (columns: to, and name and town, or website)",
  "  log-reply --dealer <provider id> --address <designated address> --from <address the reply came from>",
  "            --name <who> --role <role> --at <when> --words <file>",
  "                                           records a reply as evidence; the dealer confirms by its own click",
  "  confirm --dealer <provider id>           confirm by hand the store's opt-in still unconfirmed: by a person, at a terminal",
  "  withdraw --dealer <provider id>          withdraw the store's opt-ins and any open invite",
  "  list [--json]                            invites still open, and opt-ins unconfirmed and why",
  "  counts [--json]                          dealers by how they were reached, and what came back",
].join("\n");

const OPTIONS = {
  town: { type: "string" },
  website: { type: "string" },
  dealer: { type: "string" },
  file: { type: "string" },
  to: { type: "string" },
  address: { type: "string" },
  from: { type: "string" },
  name: { type: "string" },
  role: { type: "string" },
  at: { type: "string" },
  words: { type: "string" },
  again: { type: "boolean" },
  json: { type: "boolean" },
  settings: { type: "string" },
} as const;

/** The most a file of stores or a reply's words may be, and its rows and cells. */
export const FILE_MAX_BYTES = 256 * 1024;
export const FILE_MAX_ROWS = 500;
export const CELL_MAX = 254;
export const WORDS_MAX_BYTES = 20 * 1024;
const FILE_COLUMNS = ["name", "town", "website", "to"] as const;

/** A value as it may be printed: no line break, control or unseen character, and capped. */
export function printable(value: unknown, max = 300): string {
  const text = typeof value === "string" ? value : String(value ?? "");
  return Array.from(text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " "))
    .slice(0, max)
    .join("")
    .trim();
}

/** A store as find prints it: on Cameron's screen only. The street address is never stored. */
function shown(dealer: CleanDealer): string {
  const place = [dealer.street, dealer.city, dealer.state, dealer.postalCode]
    .filter(Boolean)
    .map((part) => printable(part))
    .join(", ");
  return `${printable(dealer.ref)}  ${printable(dealer.name)}  |  ${place || "no address given"}  |  ${dealer.website ? printable(dealer.website) : "no website given"}`;
}

function dealerJson(dealer: CleanDealer) {
  return {
    providerRef: printable(dealer.ref),
    name: printable(dealer.name),
    street: dealer.street ? printable(dealer.street) : null,
    city: dealer.city ? printable(dealer.city) : null,
    state: dealer.state,
    postalCode: dealer.postalCode,
    website: dealer.website ? printable(dealer.website) : null,
  };
}

/** What an invite's outcome says, in plain words and in the JSON form's one word. */
function inviteWords(made: InviteMade, name: string): string[] {
  switch (made.status) {
    case "made":
      return [
        `${printable(made.dealershipName)}: a first link was made.`,
        made.link,
        `It works once, until ${made.expiresAt.toISOString().slice(0, 10)}.`,
      ];
    case "replaced":
      return [
        `${printable(made.dealershipName)}: an open link was replaced. The earlier link no longer works.`,
        made.link,
        `It works once, until ${made.expiresAt.toISOString().slice(0, 10)}.`,
      ];
    case "already_opted_in":
      return [
        `${printable(made.dealershipName)}: the store has already opted in, so no link was made. Pass --again to make one anyway.`,
      ];
    default:
      return [`${printable(name)}: not invited, because ${made.reason}.`];
  }
}

function inviteJson(made: InviteMade, dealer: { providerRef: string; name: string }, to: string) {
  return {
    outcome: made.status,
    dealer: { providerRef: printable(dealer.providerRef), name: printable(dealer.name) },
    invitedAddress: to,
    link: made.status === "made" || made.status === "replaced" ? made.link : null,
    expiresAt:
      made.status === "made" || made.status === "replaced" ? made.expiresAt.toISOString() : null,
    reason: made.status === "refused" ? made.reason : null,
  };
}

type Values = {
  town?: string | undefined;
  website?: string | undefined;
  dealer?: string | undefined;
  file?: string | undefined;
  to?: string | undefined;
  address?: string | undefined;
  from?: string | undefined;
  name?: string | undefined;
  role?: string | undefined;
  at?: string | undefined;
  words?: string | undefined;
  again?: boolean | undefined;
  json?: boolean | undefined;
};

/** The verbs that have a JSON form. confirm never has one. */
const JSON_VERBS = new Set(["find", "invite", "list", "counts"]);

/** Runs one verb and answers the exit code. A refusal from the desk is printed in its fixed words. */
export async function runDealers(argv: readonly string[], deps: DealersDeps): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true });
  } catch {
    deps.err(USAGE);
    return 2;
  }
  const [verb, ...rest] = parsed.positionals;
  const values: Values = parsed.values;
  const json = values.json === true;
  if (json && !JSON_VERBS.has(verb ?? "")) {
    deps.err(USAGE);
    return 2;
  }
  // The first line says where it writes, in names only: on stderr when stdout is JSON.
  (json ? deps.err : deps.out)(deps.environment);
  const say = json ? deps.err : deps.out;
  try {
    switch (verb) {
      case "find":
        return await find(deps, rest.join(" "), values, json, say);
      case "invite":
        return values.file
          ? await inviteFile(deps, values.file, values, json, say)
          : await inviteOne(deps, values, json, say);
      case "log-reply":
        return await reply(deps, values, say);
      case "confirm":
        return await confirm(deps, values.dealer, say);
      case "withdraw":
        return await withdraw(deps, values.dealer, say);
      case "list":
        return await list(deps, json);
      case "counts":
        return await counts(deps, json);
      default:
        deps.err(USAGE);
        return 2;
    }
  } catch (error) {
    if (error instanceof ListingSearchError) {
      // The desk's and the adapter's own fixed words, which hold nothing of the provider's.
      say(`The listings provider could not be asked: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

async function find(
  deps: DealersDeps,
  name: string,
  values: Values,
  json: boolean,
  say: (line: string) => void,
): Promise<number> {
  if (!values.website && name.trim() === "") {
    deps.err(USAGE);
    return 2;
  }
  const found = values.website
    ? await deps.desk.findDealers({ website: values.website })
    : await deps.desk.findDealers({ name, town: values.town });
  if (json) {
    deps.out(JSON.stringify({ dealers: found.map(dealerJson) }));
    return found.length === 0 ? 1 : 0;
  }
  if (found.length === 0) {
    say("No store matched. Try fewer words of the name, or the website.");
    return 1;
  }
  for (const dealer of found) {
    deps.out(shown(dealer));
  }
  deps.out("");
  deps.out(
    "Invite one with: npm run dealers -- invite --dealer <the id at the start of its line> --to <the address you are writing to>",
  );
  return 0;
}

/** Puts the store on the list by the provider's id, as the provider names it now. */
async function dealerFromProvider(deps: DealersDeps, ref: string) {
  const dealer = await deps.desk.dealer(ref);
  if (!dealer) {
    return undefined;
  }
  return ensureDealer(deps.db, {
    provider: dealer.provider,
    providerRef: dealer.ref,
    name: dealer.name,
    website: dealer.website,
  });
}

async function inviteOne(
  deps: DealersDeps,
  values: Values,
  json: boolean,
  say: (line: string) => void,
): Promise<number> {
  if (!values.dealer || !values.to) {
    deps.err(USAGE);
    return 2;
  }
  const to = listAddress(values.to);
  if (!to) {
    say("--to must be the one email address you are writing to with this link.");
    return 2;
  }
  const dealer = await dealerFromProvider(deps, values.dealer);
  if (!dealer) {
    say("The listings provider knows no store by that id. Find it first with: find");
    return 1;
  }
  const made = await makeInvite(deps.db, {
    dealerId: dealer.id,
    invitedAddress: to,
    days: deps.inviteDays,
    baseUrl: deps.baseUrl,
    again: values.again === true,
  });
  if (json) {
    deps.out(JSON.stringify(inviteJson(made, dealer, to)));
  } else {
    for (const line of inviteWords(made, dealer.name)) {
      deps.out(line);
    }
  }
  return made.status === "made" || made.status === "replaced" ? 0 : 1;
}

/** One row of a file of stores, with its line in the file. */
interface FileRow {
  line: number;
  name: string;
  town: string;
  website: string;
  to: string;
}

/** Reads a file of stores within its bounds, or answers the problems, each with its line. */
function readStoreFile(bytes: Uint8Array): { rows: FileRow[] } | { problems: string[] } {
  if (bytes.byteLength > FILE_MAX_BYTES) {
    return { problems: [`the file is larger than ${FILE_MAX_BYTES} bytes`] };
  }
  let records: { record: string[]; info: { lines: number } }[];
  try {
    records = parseCsv(Buffer.from(bytes).toString("utf8"), {
      info: true,
      skip_empty_lines: true,
      trim: true,
      relax_column_count: false,
      max_record_size: 4_096,
    }) as unknown as { record: string[]; info: { lines: number } }[];
  } catch (error) {
    const line = (error as { lines?: unknown }).lines;
    return {
      problems: [
        `the file could not be read as CSV${typeof line === "number" ? ` (at line ${line})` : ""}: every row must have as many cells as the header`,
      ],
    };
  }
  const [header, ...body] = records;
  const columns = (header?.record ?? []).map((cell) => cell.toLowerCase());
  const unknown = columns.filter((column) => !(FILE_COLUMNS as readonly string[]).includes(column));
  if (
    !header ||
    unknown.length > 0 ||
    new Set(columns).size !== columns.length ||
    !columns.includes("to") ||
    !(columns.includes("name") || columns.includes("website"))
  ) {
    return {
      problems: [
        "the first line must be a header of these columns only: to, and name (with town if you like), or website",
      ],
    };
  }
  if (body.length === 0) {
    return { problems: ["the file holds no stores"] };
  }
  if (body.length > FILE_MAX_ROWS) {
    return { problems: [`the file holds more than ${FILE_MAX_ROWS} stores`] };
  }
  const problems: string[] = [];
  const rows: FileRow[] = [];
  for (const { record, info } of body) {
    const cell = (column: string) => {
      const at = columns.indexOf(column);
      return at < 0 ? "" : (record[at] ?? "");
    };
    if (record.some((value) => value.length > CELL_MAX)) {
      problems.push(`line ${info.lines}: a cell is longer than ${CELL_MAX} characters`);
      continue;
    }
    rows.push({
      line: info.lines,
      name: cell("name"),
      town: cell("town"),
      website: cell("website"),
      to: cell("to"),
    });
  }
  return problems.length > 0 ? { problems } : { rows };
}

/**
 * Invites every store in a file, or none. Each line is matched to exactly one of the provider's
 * stores first; then every dealer row and every invite is written in one transaction, which any
 * refusal or failure rolls back whole, and the links are printed only after it commits.
 */
async function inviteFile(
  deps: DealersDeps,
  path: string,
  values: Values,
  json: boolean,
  say: (line: string) => void,
): Promise<number> {
  const fail = (problems: { line: number | null; problem: string }[]) => {
    if (json) {
      deps.out(JSON.stringify({ outcome: "refused", invites: [], problems }));
    } else {
      say("No invite was made. Fix these lines and run it again:");
      for (const one of problems) {
        say(`  ${one.line === null ? "" : `line ${one.line}: `}${one.problem}`);
      }
    }
    return 1;
  };
  let bytes: Uint8Array;
  try {
    bytes = await deps.readFile(path);
  } catch {
    return fail([{ line: null, problem: "the file could not be read" }]);
  }
  const read = readStoreFile(bytes);
  if ("problems" in read) {
    return fail(read.problems.map((problem) => ({ line: null, problem })));
  }
  const problems: { line: number; problem: string }[] = [];
  const matched: { row: FileRow; dealer: CleanDealer; to: string }[] = [];
  for (const row of read.rows) {
    const to = listAddress(row.to);
    if (!to) {
      problems.push({ line: row.line, problem: "the to cell is not one email address" });
      continue;
    }
    if (row.website === "" && row.name === "") {
      problems.push({ line: row.line, problem: "give a name (and a town) or a website" });
      continue;
    }
    const found =
      row.website !== ""
        ? await deps.desk.findDealers({ website: row.website })
        : await deps.desk.findDealers({ name: row.name, town: row.town || undefined });
    const which = printable(row.website || [row.name, row.town].filter(Boolean).join(", "));
    if (found.length === 1 && found[0]) {
      matched.push({ row, dealer: found[0], to });
    } else {
      problems.push({
        line: row.line,
        problem: `${found.length === 0 ? "no store matched" : `${found.length} stores matched`} (${which})`,
      });
    }
  }
  const refs = matched.map((entry) => entry.dealer.ref);
  for (const [at, entry] of matched.entries()) {
    if (refs.indexOf(entry.dealer.ref) !== at) {
      problems.push({
        line: entry.row.line,
        problem: `the same store as an earlier line (${printable(entry.dealer.name)})`,
      });
    }
  }
  for (const entry of matched) {
    const stored = await dealerOf(deps.db, entry.dealer.provider, entry.dealer.ref);
    if (stored && (await isDealerSuppressed(deps.db, stored.id))) {
      problems.push({
        line: entry.row.line,
        problem: `${printable(entry.dealer.name)} asked not to be contacted`,
      });
    }
  }
  if (problems.length > 0) {
    return fail(problems.sort((a, b) => a.line - b.line));
  }
  let made: InviteMade[];
  try {
    made = await makeInvites(
      deps.db,
      matched.map((entry) => ({
        provider: entry.dealer.provider,
        providerRef: entry.dealer.ref,
        name: entry.dealer.name,
        website: entry.dealer.website,
        invitedAddress: entry.to,
      })),
      {
        days: deps.inviteDays,
        baseUrl: deps.baseUrl,
        again: values.again === true,
        ...(deps.beforeWrite ? { beforeWrite: deps.beforeWrite } : {}),
      },
    );
  } catch (error) {
    if (error instanceof InviteFileRefused) {
      const entry = matched[error.index];
      const words =
        error.made.status === "already_opted_in"
          ? "the store has already opted in (pass --again to invite it anyway)"
          : error.made.status === "refused"
            ? error.made.reason
            : "it was refused";
      return fail([
        { line: entry?.row.line ?? 0, problem: `${printable(entry?.dealer.name)}: ${words}` },
      ]);
    }
    // Rolled back whole: nothing of the file was written. The error's words are not printed.
    say("No invite was made: writing them failed, and nothing of the file was kept.");
    return 1;
  }
  if (json) {
    deps.out(
      JSON.stringify({
        outcome: "made",
        invites: made.map((one, at) => ({
          line: matched[at]?.row.line ?? null,
          ...inviteJson(
            one,
            { providerRef: matched[at]?.dealer.ref ?? "", name: matched[at]?.dealer.name ?? "" },
            matched[at]?.to ?? "",
          ),
        })),
        problems: [],
      }),
    );
  } else {
    for (const [at, one] of made.entries()) {
      const words = inviteWords(one, matched[at]?.dealer.name ?? "");
      deps.out(`line ${matched[at]?.row.line}: ${words.join(" ")}`);
    }
  }
  return 0;
}

async function reply(
  deps: DealersDeps,
  values: Values,
  say: (line: string) => void,
): Promise<number> {
  if (
    !values.dealer ||
    !values.address ||
    !values.from ||
    !values.name ||
    !values.role ||
    !values.at ||
    !values.words
  ) {
    deps.err(USAGE);
    return 2;
  }
  const at = new Date(values.at);
  if (Number.isNaN(at.getTime()) || at.getTime() > Date.now() + 86_400_000) {
    say("--at must be when the reply came, such as 2026-12-02T14:30:00-05:00.");
    return 2;
  }
  let words: Uint8Array;
  try {
    words = await deps.readFile(values.words);
  } catch {
    say("The file of the reply's words could not be read.");
    return 1;
  }
  if (words.byteLength > WORDS_MAX_BYTES) {
    say(`The file of the reply's words is larger than ${WORDS_MAX_BYTES} bytes.`);
    return 1;
  }
  const dealer =
    (await dealerOf(deps.db, deps.provider, values.dealer)) ??
    (await dealerFromProvider(deps, values.dealer));
  if (!dealer) {
    say("The listings provider knows no store by that id. Find it first with: find");
    return 1;
  }
  const logged = await logReply(deps.db, {
    dealerId: dealer.id,
    address: values.address,
    from: values.from,
    name: values.name,
    role: values.role,
    at,
    // Stored as evidence and read for nothing.
    words: Buffer.from(words).toString("utf8"),
  });
  if (logged.status === "refused") {
    say(`Not recorded: ${logged.reason}`);
    return 1;
  }
  say(
    logged.confirmation === "pending"
      ? `${printable(dealer.name)}: recorded. A confirmation email goes to ${logged.address}; requests go there only once the store presses its button.`
      : `${printable(dealer.name)}: recorded, and nothing was sent. Because ${logged.why}.`,
  );
  return 0;
}

/**
 * The confirmation behind `confirm` once the person at the terminal has typed the dealership's
 * name: it must be the name exactly as the list has it. Exported for the tests; nothing else may
 * call it without a terminal.
 */
export async function confirmTyped(
  deps: Pick<DealersDeps, "db" | "provider">,
  ref: string,
  typed: string,
): Promise<{ ok: true; address: string; name: string } | { ok: false; words: string }> {
  const dealer = await dealerOf(deps.db, deps.provider, ref);
  if (!dealer) {
    return { ok: false, words: "No store on the list has that id." };
  }
  if (typed.trim() !== dealer.name) {
    return { ok: false, words: "The name typed is not the dealership's. Nothing was confirmed." };
  }
  const done = await confirmByHand(deps.db, dealer.id);
  if (done.status === "none") {
    return { ok: false, words: `${printable(dealer.name)} has no opt-in waiting to be confirmed.` };
  }
  if (done.status === "refused") {
    return { ok: false, words: `Not confirmed: ${done.reason}` };
  }
  return { ok: true, address: done.address, name: dealer.name };
}

/** The refusal of confirm off a terminal, in fixed words. */
export const CONFIRM_NEEDS_A_PERSON =
  "confirm must be run by hand, by a person at a terminal: it asks for the dealership's name to be typed back. Nothing was confirmed.";

async function confirm(
  deps: DealersDeps,
  ref: string | undefined,
  say: (line: string) => void,
): Promise<number> {
  if (!ref) {
    deps.err(USAGE);
    return 2;
  }
  // A guard against a session running it in one step, not proof of who is typing.
  if (!deps.terminal?.interactive) {
    say(CONFIRM_NEEDS_A_PERSON);
    return 2;
  }
  const dealer = await dealerOf(deps.db, deps.provider, ref);
  if (!dealer) {
    say("No store on the list has that id. Invite it, or log its reply, first.");
    return 1;
  }
  const typed = await deps.terminal.ask(
    `To confirm the address waiting for ${printable(dealer.name)}, type the dealership's name exactly as shown: `,
  );
  const done = await confirmTyped(deps, ref, typed);
  if (!done.ok) {
    say(done.words);
    return 1;
  }
  say(`${printable(done.name)}: confirmed by you; requests about a car now go to ${done.address}.`);
  return 0;
}

async function withdraw(
  deps: DealersDeps,
  ref: string | undefined,
  say: (line: string) => void,
): Promise<number> {
  if (!ref) {
    deps.err(USAGE);
    return 2;
  }
  const dealer = await dealerOf(deps.db, deps.provider, ref);
  if (!dealer) {
    say("No store on the list has that id. Invite it, or log its reply, first.");
    return 1;
  }
  const done = await withdrawDealer(deps.db, dealer.id);
  say(
    `${printable(dealer.name)}: ${done.optins} opt-in${done.optins === 1 ? "" : "s"} withdrawn, and any open invite.`,
  );
  return 0;
}

async function list(deps: DealersDeps, json: boolean): Promise<number> {
  const open = await openItems(deps.db);
  if (json) {
    deps.out(
      JSON.stringify({
        invites: open.invites.map((invite) => ({
          providerRef: printable(invite.providerRef),
          dealer: printable(invite.dealer),
          invitedAddress: invite.invitedAddress,
          createdAt: invite.createdAt.toISOString(),
          expiresAt: invite.expiresAt.toISOString(),
        })),
        unconfirmed: open.unconfirmed.map((optin) => ({
          providerRef: printable(optin.providerRef),
          dealer: printable(optin.dealer),
          door: optin.door,
          address: optin.address,
          replyFrom: optin.replyFrom,
          otherDomain: optin.otherDomain,
          confirmation: optin.confirmation,
          why: optin.why,
        })),
      }),
    );
    return 0;
  }
  deps.out(`Invites still open: ${open.invites.length}`);
  for (const invite of open.invites) {
    deps.out(
      `  ${printable(invite.providerRef)}  ${printable(invite.dealer)}  to ${invite.invitedAddress}, made ${invite.createdAt.toISOString().slice(0, 10)}, until ${invite.expiresAt.toISOString().slice(0, 10)}`,
    );
  }
  deps.out(`Opt-ins not confirmed: ${open.unconfirmed.length}`);
  for (const optin of open.unconfirmed) {
    const marks = [
      optin.otherDomain ? "on another domain than the invited address" : null,
      optin.replyFrom ? `the reply came from ${optin.replyFrom}` : null,
    ].filter(Boolean);
    deps.out(
      `  ${printable(optin.providerRef)}  ${printable(optin.dealer)}  ${optin.address}${marks.length > 0 ? ` (${marks.join("; ")})` : ""}: ${optin.why}`,
    );
  }
  return 0;
}

async function counts(deps: DealersDeps, json: boolean): Promise<number> {
  const found = await reachCounts(deps.db);
  // Who asked for the pass (docs/pass.md): counts only, no buyer's id, number or ZIP code.
  const asks = await askCounts(deps.db);
  // The Buying Pass's waitlist from the website (docs/pass-waitlist.md): counts only, no address.
  const passWaitlist = await passWaitlistCounts(deps.db);
  if (json) {
    deps.out(JSON.stringify({ ...found, asks, passWaitlist }));
    return 0;
  }
  deps.out("Dealers with a comparable car, by how they were reached:");
  for (const row of found.byReach) {
    deps.out(`  ${row.reach}${row.reason ? ` (${row.reason})` : ""}: ${row.dealers}`);
  }
  deps.out(
    `Not reachable: ${found.notReachable.dealers}; with a form: ${found.notReachable.withForm}; of those, demanding a phone: ${found.notReachable.formDemandsPhone}`,
  );
  deps.out(`Written to: ${found.writtenTo.dealers}`);
  for (const row of found.writtenTo.byReply) {
    deps.out(`  ${row.reply}: ${row.dealers}`);
  }
  deps.out("Dealers' emails, by what their run classed them:");
  for (const row of found.emailsByClass) {
    deps.out(`  ${row.class}: ${row.emails}`);
  }
  deps.out(
    `Stops that closed one thread only (sender not the dealership's): ${found.unverifiedStops}`,
  );
  deps.out("By the maker of the dealer's site:");
  for (const row of found.bySiteMaker) {
    deps.out(
      `  ${printable(row.siteMaker)}: ${row.dealers} dealers, ${row.notReachable} not reachable (${row.withForm} with a form), ${row.writtenTo} written to, ${row.noReply} no reply, ${row.askedForCallOrText} asked for a call or a text, ${row.needsFreeText} wrote what no fixed reply answers, ${row.quoteInAttachment} sent a price only in an attachment, ${row.askedAboutAmbaron} asked who Ambaron is`,
    );
  }
  deps.out("Buyers who asked for the Buying Pass, by what came of their latest ask:");
  for (const row of asks.byOutcome) {
    deps.out(`  ${row.outcome}: ${row.buyers}`);
  }
  deps.out("Waiting outside Florida, by state:");
  if (asks.waitlistByState.length === 0) {
    deps.out("  none");
  }
  for (const row of asks.waitlistByState) {
    deps.out(`  ${printable(row.state)}: ${row.buyers}`);
  }
  deps.out("Waiting for the Buying Pass, joined on the website, by state:");
  if (passWaitlist.byState.length === 0) {
    deps.out("  none");
  }
  for (const row of passWaitlist.byState) {
    deps.out(`  ${printable(row.state)}: ${row.buyers} signed in, ${row.visitors} by email`);
  }
  return 0;
}
