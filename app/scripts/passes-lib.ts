// What `npm run passes -- <verb>` does (docs/pass.md, "The owner's command"): Cameron's own tool
// for the Buying Pass's refunds that are the company's to act on, run by hand. Not a web page and
// not a tool of any run. It moves no money and texts no one.
//
//   owed                                  lists every refund that needs him, with why
//   paid-another-way <pass id> --by <who> <how>
//                                         records that he paid a buyer another way, in his
//                                         words, for a refund Stripe can no longer send; only at
//                                         a terminal, with the refund's amount typed back
//
// It prints no error object, no setting's value, no address of the database, no provider id and
// nothing of a buyer's but our own customer id: only fixed words, ids, an amount and a date.
// scripts/passes.ts runs it inside runEntryPoint.

import { parseArgs } from "node:util";
import {
  ownerRefundOf,
  PAY_ANOTHER_WAY,
  recordPaidAnotherWay,
  refundsForOwner,
} from "../src/billing/pass-store.js";
import type { Db } from "../src/db/client.js";
import type { RefundReason } from "../src/db/schema/pass.js";

/** Why a refund needs him, in the list's fixed words, with what to do. */
export const OWED_BECAUSE: Partial<Record<RefundReason, string>> = {
  balance_short:
    "Stripe holds it pending until the balance can cover it: add funds; the provider then completes it",
  balance_gave_up:
    "the provider gave up after 45 days for the balance: pay another way, then record it with paid-another-way",
  returned:
    "the buyer's bank returned it: pay them another way, then record it with paid-another-way",
  provider_refund_failed:
    "a refund made in Stripe that closed the pass later failed: pay another way, then record it with paid-another-way",
  refused: "Stripe refused the request: look at the payment in Stripe",
  requires_action: "Stripe needs an action on it: look at the refund in Stripe",
  mismatch: "Stripe's record of the payment does not match the pass: look at the payment in Stripe",
  stopped_by_hand:
    "it was stopped in Stripe (cancelled in the Dashboard): refund the buyer in Stripe if that was not meant",
  unknown_after_a_day:
    "no refund of ours is known a day after the request: Stripe says to contact its support before refunding by hand",
  unknown_after_replay:
    "no refund of ours is known after the one replay: Stripe says to contact its support before refunding by hand",
  found_other_refunds:
    "the payment has refunds nobody here made, so code sends nothing: finish it in Stripe",
  ambiguous_refunds: "more than one refund could be ours: look at the payment in Stripe",
};

/** The database the command will use, named without its password: host and name only. */
export function databaseNamed(url: string | undefined, dataDir: string | undefined): string {
  if (!url) {
    return dataDir
      ? "an in-process database kept in PGLITE_DATA_DIR"
      : "an in-process database on this machine, in memory";
  }
  try {
    const parsed = new URL(url);
    const name = parsed.pathname.replace(/^\//, "") || "(no name)";
    return `the database ${name} on ${parsed.hostname}`;
  } catch {
    return "the database DATABASE_URL names (its address could not be read)";
  }
}

export interface PassesDeps {
  db: Db;
  out: (line: string) => void;
  err: (line: string) => void;
  /** The terminal: paid-another-way runs only when a person is at one, and asks them. */
  terminal: { interactive: boolean; ask: (question: string) => Promise<string> };
}

const USAGE = [
  "Usage:",
  "  npm run passes -- owed --settings <file>",
  "  npm run passes -- paid-another-way <pass id> --by <who> <how, in your words> --settings <file>",
];

const PASS_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One line of text with no line break or control character, at most `max` characters. */
function plainWords(value: string, max: number): string | undefined {
  // Every control character becomes a space, so nothing he types can break a line of the list.
  const words = [...value]
    .map((char) => {
      const code = char.charCodeAt(0);
      return code < 32 || code === 127 ? " " : char;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return words.length >= 1 && words.length <= max ? words : undefined;
}

function usage(deps: PassesDeps): void {
  for (const line of USAGE) {
    deps.err(line);
  }
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/** Runs one verb. Answers the exit code. */
export async function runPasses(argv: readonly string[], deps: PassesDeps): Promise<number> {
  const [verb, ...rest] = argv;
  if (verb === "owed") {
    const owed = await refundsForOwner(deps.db);
    if (owed.length === 0) {
      deps.out("No refund needs you.");
      return 0;
    }
    for (const row of owed) {
      deps.out(
        `pass ${row.passId}  customer ${row.customerId}  ${dollars(row.amountCents)}  since ${row.since.toISOString().slice(0, 10)}  ${OWED_BECAUSE[row.reason] ?? "look at the payment in Stripe"}${row.detail ? ` (${plainWords(row.detail, 200) ?? ""})` : ""}`,
      );
    }
    return 0;
  }
  if (verb === "paid-another-way") {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: [...rest],
        options: { by: { type: "string" } },
        allowPositionals: true,
        strict: true,
      });
    } catch {
      usage(deps);
      return 2;
    }
    const [passId, ...how] = parsed.positionals;
    const by = typeof parsed.values.by === "string" ? plainWords(parsed.values.by, 100) : undefined;
    const words = plainWords(how.join(" "), 500);
    if (!passId || !PASS_ID.test(passId) || !by || !words) {
      usage(deps);
      return 2;
    }
    if (!deps.terminal.interactive) {
      // A record that closes what is owed to a buyer is a person's, typed at a terminal: no
      // session or script runs it in one step.
      deps.err("paid-another-way runs only at a terminal, where it asks you to confirm.");
      return 2;
    }
    const owed = await ownerRefundOf(deps.db, passId);
    if (!owed) {
      deps.err("There is no such pass.");
      return 1;
    }
    if (owed.state !== "needs_owner" || !owed.reason || !PAY_ANOTHER_WAY.includes(owed.reason)) {
      deps.err("That pass has no refund Stripe can no longer send, so nothing was recorded.");
      return 1;
    }
    const typed = await deps.terminal.ask(
      `Type the refund's amount, ${dollars(owed.amountCents)}, to record that you paid it another way: `,
    );
    if (typed.trim().replace(/^\$/, "") !== (owed.amountCents / 100).toFixed(2)) {
      deps.err("The amount typed is not the refund's, so nothing was recorded.");
      return 1;
    }
    const done = await recordPaidAnotherWay(deps.db, { passId, by, how: words });
    if (done === "recorded") {
      deps.out(
        `Recorded: pass ${passId} was paid another way. No money was moved by this command.`,
      );
      return 0;
    }
    deps.err(
      done === "no_such_pass"
        ? "There is no such pass."
        : "That pass has no refund Stripe can no longer send, so nothing was recorded.",
    );
    return 1;
  }
  usage(deps);
  return 2;
}
