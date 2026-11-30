// What `npm run dealers -- <verb>` does (docs/dealers.md, "The command"): Cameron's own tool for
// Ambaron's list of dealers, run by hand. Not a web page and not a tool of any run. It finds a
// store through the listings desk, makes the invite links he pastes into his own emails, records
// a reply he got, settles or withdraws an opt-in, and prints what is open and the counts.
//
// It prints no error object, no token and no address of the database: only fixed words, what
// the desk cleaned, and the one link it was asked for. scripts/dealers.ts runs it inside
// runEntryPoint.

import { parseArgs } from "node:util";
import { parse as parseCsv } from "csv-parse/sync";
import type { Db } from "../src/db/client.js";
import {
  confirmByHand,
  dealerOf,
  ensureDealer,
  isDealerSuppressed,
  logReply,
  makeInvite,
  openItems,
  reachCounts,
  withdrawDealer,
} from "../src/dealers/directory.js";
import type { ListingDesk } from "../src/listings/desk.js";
import { type CleanDealer, ListingSearchError } from "../src/listings/types.js";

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
  out: (line: string) => void;
  readFile: (path: string) => Promise<string>;
}

export const USAGE = [
  "npm run dealers -- <verb>",
  '  find "<name>" [--town <town>]     stores of that name, with the provider\'s id to invite by',
  "  find --website <address>          the store with that website",
  "  invite --dealer <provider id>     an invite link for one store, to paste into your email",
  "  invite --file <file.csv>          invite links for every store in a file (name,town or website)",
  "  log-reply --dealer <provider id> --address <address> --name <who> --role <role> --at <when> --words <file>",
  "  confirm --dealer <provider id>    confirm by hand the store's opt-in still unconfirmed",
  "  withdraw --dealer <provider id>   withdraw the store's opt-ins and any open invite",
  "  list                              invites still open, and opt-ins unconfirmed and why",
  "  counts                            dealers by how they were reached, and what came back",
].join("\n");

const OPTIONS = {
  town: { type: "string" },
  website: { type: "string" },
  dealer: { type: "string" },
  file: { type: "string" },
  address: { type: "string" },
  name: { type: "string" },
  role: { type: "string" },
  at: { type: "string" },
  words: { type: "string" },
} as const;

/** A store as find prints it: on Cameron's screen only. The street address is never stored. */
function shown(dealer: CleanDealer): string {
  const place = [dealer.street, dealer.city, dealer.state, dealer.postalCode]
    .filter(Boolean)
    .join(", ");
  return `${dealer.ref}  ${dealer.name}  |  ${place || "no address given"}  |  ${dealer.website ?? "no website given"}`;
}

/** Runs one verb and answers the exit code. A refusal from the desk is printed in its fixed words. */
export async function runDealers(argv: readonly string[], deps: DealersDeps): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true });
  } catch {
    deps.out(USAGE);
    return 2;
  }
  const [verb, ...rest] = parsed.positionals;
  const values = parsed.values;
  try {
    switch (verb) {
      case "find":
        return await find(deps, rest.join(" "), values);
      case "invite":
        return values.file
          ? await inviteFile(deps, values.file)
          : await inviteOne(deps, values.dealer);
      case "log-reply":
        return await reply(deps, values);
      case "confirm":
        return await confirm(deps, values.dealer);
      case "withdraw":
        return await withdraw(deps, values.dealer);
      case "list":
        return await list(deps);
      case "counts":
        return await counts(deps);
      default:
        deps.out(USAGE);
        return 2;
    }
  } catch (error) {
    if (error instanceof ListingSearchError) {
      // The desk's and the adapter's own fixed words, which hold nothing of the provider's.
      deps.out(`The listings provider could not be asked: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

async function find(
  deps: DealersDeps,
  name: string,
  values: { town?: string | undefined; website?: string | undefined },
): Promise<number> {
  if (!values.website && name.trim() === "") {
    deps.out(USAGE);
    return 2;
  }
  const found = values.website
    ? await deps.desk.findDealers({ website: values.website })
    : await deps.desk.findDealers({ name, town: values.town });
  if (found.length === 0) {
    deps.out("No store matched. Try fewer words of the name, or the website.");
    return 1;
  }
  for (const dealer of found) {
    deps.out(shown(dealer));
  }
  deps.out("");
  deps.out("Invite one with: npm run dealers -- invite --dealer <the id at the start of its line>");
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

async function inviteOne(deps: DealersDeps, ref: string | undefined): Promise<number> {
  if (!ref) {
    deps.out(USAGE);
    return 2;
  }
  const dealer = await dealerFromProvider(deps, ref);
  if (!dealer) {
    deps.out("The listings provider knows no store by that id. Find it first with: find");
    return 1;
  }
  const made = await makeInvite(deps.db, {
    dealerId: dealer.id,
    days: deps.inviteDays,
    baseUrl: deps.baseUrl,
  });
  if (made.status === "refused") {
    deps.out(`${dealer.name}: not invited, because the dealer asked not to be contacted.`);
    return 1;
  }
  deps.out(`${made.dealershipName}`);
  deps.out(made.link);
  deps.out(`The link works once, until ${made.expiresAt.toISOString().slice(0, 10)}.`);
  return 0;
}

/**
 * Invites every store in a file, or none: each line is matched to exactly one of the provider's
 * stores first, and when any line matches none or more than one, or names a store that asked not
 * to be contacted, nothing is made and the lines to fix are printed.
 */
async function inviteFile(deps: DealersDeps, path: string): Promise<number> {
  let records: Record<string, string>[];
  try {
    records = parseCsv(await deps.readFile(path), {
      columns: (header: string[]) => header.map((name) => name.trim().toLowerCase()),
      skip_empty_lines: true,
      trim: true,
      relax_column_count: true,
    }) as Record<string, string>[];
  } catch {
    deps.out("The file could not be read as CSV with a header line of name,town or website.");
    return 1;
  }
  if (records.length === 0) {
    deps.out("The file holds no stores.");
    return 1;
  }
  const problems: string[] = [];
  const matched: { line: number; dealer: CleanDealer }[] = [];
  for (const [index, record] of records.entries()) {
    const line = index + 2;
    const website = record.website ?? "";
    const name = record.name ?? "";
    if (website === "" && name === "") {
      problems.push(`line ${line}: give a name (and a town) or a website`);
      continue;
    }
    const found =
      website !== ""
        ? await deps.desk.findDealers({ website })
        : await deps.desk.findDealers({ name, town: record.town || undefined });
    if (found.length === 1 && found[0]) {
      matched.push({ line, dealer: found[0] });
    } else {
      problems.push(
        `line ${line}: ${found.length === 0 ? "no store matched" : `${found.length} stores matched`} (${website || [name, record.town].filter(Boolean).join(", ")})`,
      );
    }
  }
  const refs = matched.map((entry) => entry.dealer.ref);
  for (const [at, entry] of matched.entries()) {
    if (refs.indexOf(entry.dealer.ref) !== at) {
      problems.push(`line ${entry.line}: the same store as an earlier line (${entry.dealer.name})`);
    }
  }
  for (const entry of matched) {
    const stored = await dealerOf(deps.db, entry.dealer.provider, entry.dealer.ref);
    if (stored && (await isDealerSuppressed(deps.db, stored.id))) {
      problems.push(`line ${entry.line}: ${entry.dealer.name} asked not to be contacted`);
    }
  }
  if (problems.length > 0) {
    deps.out("No invite was made. Fix these lines and run it again:");
    for (const problem of problems) {
      deps.out(`  ${problem}`);
    }
    return 1;
  }
  for (const entry of matched) {
    const dealer = await ensureDealer(deps.db, {
      provider: entry.dealer.provider,
      providerRef: entry.dealer.ref,
      name: entry.dealer.name,
      website: entry.dealer.website,
    });
    const made = await makeInvite(deps.db, {
      dealerId: dealer.id,
      days: deps.inviteDays,
      baseUrl: deps.baseUrl,
    });
    deps.out(
      made.status === "made"
        ? `${made.dealershipName}: ${made.link}`
        : `${dealer.name}: not invited, because the dealer asked not to be contacted.`,
    );
  }
  return 0;
}

/** The store on the list by the provider's id, or a line saying it is not there. */
async function listed(deps: DealersDeps, ref: string | undefined) {
  if (!ref) {
    deps.out(USAGE);
    return undefined;
  }
  const dealer = await dealerOf(deps.db, deps.provider, ref);
  if (!dealer) {
    deps.out("No store on the list has that id. Invite it, or log its reply, first.");
  }
  return dealer;
}

async function reply(
  deps: DealersDeps,
  values: {
    dealer?: string | undefined;
    address?: string | undefined;
    name?: string | undefined;
    role?: string | undefined;
    at?: string | undefined;
    words?: string | undefined;
  },
): Promise<number> {
  if (
    !values.dealer ||
    !values.address ||
    !values.name ||
    !values.role ||
    !values.at ||
    !values.words
  ) {
    deps.out(USAGE);
    return 2;
  }
  const at = new Date(values.at);
  if (Number.isNaN(at.getTime()) || at.getTime() > Date.now() + 86_400_000) {
    deps.out("--at must be when the reply came, such as 2026-12-02T14:30:00-05:00.");
    return 2;
  }
  const dealer =
    (await dealerOf(deps.db, deps.provider, values.dealer)) ??
    (await dealerFromProvider(deps, values.dealer));
  if (!dealer) {
    deps.out("The listings provider knows no store by that id. Find it first with: find");
    return 1;
  }
  const words = await deps.readFile(values.words);
  const logged = await logReply(deps.db, {
    dealerId: dealer.id,
    address: values.address,
    name: values.name,
    role: values.role,
    at,
    words,
  });
  if (logged.status === "refused") {
    deps.out(`Not recorded: ${logged.reason}`);
    return 1;
  }
  deps.out(`${dealer.name}: requests about a car now go to ${logged.address}.`);
  return 0;
}

async function confirm(deps: DealersDeps, ref: string | undefined): Promise<number> {
  const dealer = await listed(deps, ref);
  if (!dealer) {
    return ref ? 1 : 2;
  }
  const done = await confirmByHand(deps.db, dealer.id);
  if (done.status === "none") {
    deps.out(`${dealer.name} has no opt-in waiting to be confirmed.`);
    return 1;
  }
  if (done.status === "refused") {
    deps.out(`Not confirmed: ${done.reason}`);
    return 1;
  }
  deps.out(`${dealer.name}: confirmed by you; requests about a car now go to ${done.address}.`);
  return 0;
}

async function withdraw(deps: DealersDeps, ref: string | undefined): Promise<number> {
  const dealer = await listed(deps, ref);
  if (!dealer) {
    return ref ? 1 : 2;
  }
  const done = await withdrawDealer(deps.db, dealer.id);
  deps.out(
    `${dealer.name}: ${done.optins} opt-in${done.optins === 1 ? "" : "s"} withdrawn, and any open invite.`,
  );
  return 0;
}

async function list(deps: DealersDeps): Promise<number> {
  const open = await openItems(deps.db);
  deps.out(`Invites still open: ${open.invites.length}`);
  for (const invite of open.invites) {
    deps.out(
      `  ${invite.providerRef}  ${invite.dealer}  made ${invite.createdAt.toISOString().slice(0, 10)}, until ${invite.expiresAt.toISOString().slice(0, 10)}`,
    );
  }
  deps.out(`Opt-ins not confirmed: ${open.unconfirmed.length}`);
  for (const optin of open.unconfirmed) {
    deps.out(`  ${optin.providerRef}  ${optin.dealer}  ${optin.address}: ${optin.why}`);
  }
  return 0;
}

async function counts(deps: DealersDeps): Promise<number> {
  const found = await reachCounts(deps.db);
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
  deps.out("By the maker of the dealer's site:");
  for (const row of found.bySiteMaker) {
    deps.out(
      `  ${row.siteMaker}: ${row.dealers} dealers, ${row.notReachable} not reachable (${row.withForm} with a form), ${row.writtenTo} written to, ${row.noReply} no reply, ${row.askedForCallOrText} asked for a call or a text`,
    );
  }
  return 0;
}
