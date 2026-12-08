// Rules about the shape of the code itself. They fail when someone crosses a boundary that
// no behaviour test would notice.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  executeTool,
  mustBeActing,
  propose,
  type ToolContext,
  type ToolDef,
  toolMarks,
} from "../src/agent/tools.js";

const root = fileURLToPath(new URL("..", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return sourceFiles(path);
    }
    return path.endsWith(".ts") ? [path] : [];
  });
}

const files = sourceFiles(join(root, "src")).map((path) => ({
  name: relative(root, path).replaceAll("\\", "/"),
  text: readFileSync(path, "utf8"),
}));

const RUN_ROLE = "ambaron_app";

/**
 * Every migration's SQL as one text. Each names the run role one way only, so no
 * migration can grant to a name the role does not have: a role named like it (anything
 * ending in `_app`, in any case, since SQL does not care about the case of a role's name)
 * that is not the run role fails here.
 */
function migrationsAsOneText(): string {
  const names = readdirSync(join(root, "drizzle"))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  expect(names).toContain("0001_row_security.sql");
  return names
    .map((name) => {
      const text = readFileSync(join(root, "drizzle", name), "utf8");
      const roles = new Set(text.toLowerCase().match(/\b[a-z0-9_]+_app\b/g) ?? []);
      expect(
        [...roles].filter((role) => role !== RUN_ROLE),
        name,
      ).toEqual([]);
      return text;
    })
    .join("\n");
}

/**
 * The files the product's earlier names must stay out of, by their path from the root:
 * the code, the tests, the scripts, the migrations and the settings files. Documents may
 * name the earlier product as history, so they are not among these.
 */
function guardedFiles(): { name: string; text: string }[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
  const atRoot = readdirSync(root).filter(
    (name) =>
      statSync(join(root, name)).isFile() &&
      ([
        "package.json",
        ".env.example",
        "biome.json",
        "vitest.config.ts",
        "drizzle.config.ts",
      ].includes(name) ||
        /^tsconfig.*[.]json$/.test(name)),
  );
  const inFolders = ["src", "test", "scripts", "drizzle"].flatMap((folder) =>
    walk(join(root, folder)),
  );
  return [...atRoot.map((name) => join(root, name)), ...inFolders].map((path) => ({
    name: relative(root, path).replaceAll("\\", "/"),
    text: readFileSync(path, "utf8"),
  }));
}

describe("the product's earlier names", () => {
  it("are written nowhere in the code, the tests, the scripts, the migrations or the settings", () => {
    // This code began as a fork of an earlier product, which had itself been renamed
    // once. Both names are spelled here in pieces, so that this file is checked like
    // every other, and this fails when either comes back, in any letter case, in a
    // file's words or its name.
    const earlier = new RegExp([["tir", "wen"].join(""), ["me", "tis"].join("")].join("|"), "i");
    const all = guardedFiles();
    // The places most likely to keep an old name are among the files read.
    for (const name of [
      "package.json",
      ".env.example",
      "src/config.ts",
      "drizzle/0001_row_security.sql",
      "test/architecture.test.ts",
    ]) {
      expect(all.some((file) => file.name === name)).toBe(true);
    }
    const found = all
      .filter((file) => earlier.test(file.text) || earlier.test(file.name))
      .map((file) => file.name);
    expect(found).toEqual([]);
  });
});

describe("boundaries in the code", () => {
  it("uses the cross-customer scope only where the customer cannot be known yet", () => {
    // Any mention counts, an import included, so a new use cannot slip past this list.
    const users = files.filter((file) => file.text.includes("systemRun")).map((file) => file.name);
    expect(users.sort()).toEqual([
      "src/account/google-connect.ts", // the question on the phone that names an account, and the YES that ties it: google_accounts and signups have no grant for the run role
      "src/account/service.ts", // the website: a sign-in link or a session is found by its hash before any customer is known, and its tables have no grant for the run role
      "src/account/waitlist.ts", // the sign-up cap and the waitlist: the count looks across customers and sign-ups, and waitlist has no grant for the run role
      "src/actions/outbox.ts", // the sweeps, which look across customers for stuck work
      "src/agent/runner.ts", // claiming an event, before its customer's scope is opened
      "src/agent/trace-sweep.ts", // deleting steps of runs past TRACE_KEPT_DAYS, across customers: the run role may not delete a step
      "src/alerts/mail-housekeeping.ts", // the idle pause by email and the credit reminder: what is due is found across customers, and the pause is the owner's write
      "src/alerts/mail-store.ts", // email to customers: the switches for it and the last sign of reading it, which the run role may not write, and a car link's email and car found by a checked token before any customer is known
      "src/alerts/store.ts", // turning the buyer's unasked texts off and on: the run role cannot write unasked_off_at
      "src/approvals/service.ts", // finding an approval by its token
      "src/billing/pass-asks.ts", // the record of who asked for the pass: the run role may read its buyer's row and write none
      "src/billing/pass-credit.ts", // the Buying Pass's free quarter: the run role may write neither the credit nor the grant it starts, and the reminder's query looks across buyers
      "src/billing/pass-decide.ts", // the event's one decision about the pass: the ask, which no run may write, with its text, in one transaction with the claim renewed
      "src/billing/pass-plan.ts", // the plan of first emails and its approval: the plan, its rows and its outreach.start action, which only the owner writes, and housekeeping's plans owed across buyers
      "src/billing/pass-reach.ts", // the reach shown before paying: it puts dealers on the shared list, stores a site's reading once for every buyer and claims a reading, which no run may write
      "src/billing/pass-send.ts", // housekeeping's sending of the passes' first emails and follow-ups, and "no reply": a plan's rows and a thread's reply, which no run may write, found across buyers
      "src/billing/pass-store.ts", // writing a Buying Pass and reading the provider's ids for it: the run role cannot write the pass, nor read its provider ids
      "src/billing/pass-waitlist.ts", // the Buying Pass's waitlist from the website: a visitor's row is nobody's, and the run role has no right on the table
      "src/billing/store.ts", // changing a buyer's plan and reading their provider ids: the run role can write neither the plan nor billing_accounts
      "src/check/store.ts", // the free check's tables: a visitor of /check has no account, and the run role has no right on any of them
      "src/db/scope.ts", // where it is defined
      "src/dealers/dealer-runs.ts", // whether a dealer's email starts a run, and an email's and a thread's class: the run role may change no email and no thread
      "src/dealers/desk-store.ts", // the Desk link: a row typed on the Desk page, its quote and the buyer's news, which the run role may not write (docs/desk.md)
      "src/dealers/directory.ts", // Ambaron's own list of dealers and their no: shared tables the run role may only read, and the invites and opt-ins it has no right on (docs/dealers.md, "The dealer list")
      "src/dealers/news.ts", // news for the buyer from a dealer's run, and housekeeping's sending of what waited: the run role may write no news
      "src/dealers/open-thread.ts", // opening a pass's thread with a dealer, which only the owner may write after its checks: the run role may not insert a thread
      "src/dealers/quote-store.ts", // storing a dealer's written quote: the run role cannot write one, because the check stored with it must be code's, never a run's
      "src/dealers/reply-asks.ts", // an email to a dealer that waits for the buyer's YES, its ask, and the YES that approves it: the run role may write no ask and approve no such email
      "src/deletion/deletions.ts", // a buyer's deletion: it closes the door and removes the buyer's rows as the owner, and its own table has no right for the run role
      "src/events/router.ts", // matching an event to a customer
      "src/http/dev-viewer.ts", // reading conversations on the developer's machine: development only, never registered in production
      "src/listings/calls.ts", // what listings calls cost, which has no grant for the run role and caps spending across customers
      "src/listings/sweep.ts", // deleting stored cars whose time is up, across customers
      // Step 4: owner alerts.
      "src/owner-alerts/owner.ts", // the alerts about saved vehicles: what is due is found across customers, and the lookups' rows, a renewal's told step and the stop of vehicle emails are the owner's writes
      "src/owner/send.ts", // claiming and settling the owner's faults across all of them, in housekeeping: the run role has no right on the table
      "src/owner/tell.ts", // storing an owner's fault that has no transaction of its own to join, and reading the stored list and the one event a fault names for the command: the run role has no right on the table, and the command knows no customer
      "src/reaching/asks.ts", // the buyer's YES to a text or call to a dealer: it lends one of our numbers, which the run role may only read, and approves what the run role may not
      "src/reaching/first-call.ts", // a call to a dealer: the dealer list, the do-not-call list across customers and the voice engine's rows, which the run role may not write
      "src/reaching/first-text.ts", // the first text to a dealer, waiting for the buyer's YES: the run role may record no text to a dealer
      "src/reaching/texts.ts", // texts to and from dealers, their stops for every buyer and the lines lent from our numbers: shared rows the run role may only read
      "src/repair-jobs/refunds.ts", // Step 4: a repair job's refund, sent from the job's own payment, whose provider ids the run role may not read
      "src/repair-jobs/store.ts", // Step 4: the repair job's writes, its provider ids and its refund, which the run role may only read in part, and housekeeping's jobs due across customers
      "src/searches/check.ts", // the scheduled check of searches, which finds what is due across customers and writes what only the owner role may
      "src/searches/web.ts", // the search page: a search the customer's own form makes is active at once, which the run role may write only after a texted read-back
      // Step 4: shops.
      "src/shops/store.ts", // Ambaron's shared list of repair shops and the day's search caps, which the run role may only read or not reach, and the calls the owner's YES approves, whose state only code may move (docs/shops.md)
      "src/timers/sweep.ts", // finding timers that are due, across customers
      "src/voice/engine.ts", // every call placed, for every customer: the do-not-call list, the caps across customers and the line types are shared, and the run role may write no call
    ]);
  });

  it("reaches a buyer's deletion only from the app's wiring, and its closing question from anywhere", () => {
    // docs/deletion.md: owner-role code, never reachable from a run. Other parts may ask whether a
    // buyer is closing (src/deletion/closing.ts reads and writes nothing), and nothing else.
    const outside = files.filter((file) => !file.name.startsWith("src/deletion/"));
    const reachers = outside
      .filter((file) => /from "\.\.?\/(\.\.\/)*deletion\/(?!closing\.js")/.test(file.text))
      .map((file) => file.name);
    expect(reachers.sort()).toEqual(["src/app.ts"]);
    for (const file of files.filter((candidate) => candidate.name.startsWith("src/agent/"))) {
      expect(file.text, file.name).not.toMatch(/deletion\//);
    }
    const closing = files.find((file) => file.name === "src/deletion/closing.ts");
    expect(closing?.text).not.toMatch(/\.(insert|update|delete)\(/);
  });

  it("reaches the website's accounts only from the account service and the question on the phone", () => {
    // AGENTS.md, rule 13: google_accounts (webAccounts in the code), an account Google or a mailed
    // code opened, is the owner's alone, reached through its Drizzle object from these two files and
    // no other. (src/deletion/rows.ts names the table in its list of a buyer's rows and leaves its
    // removal to removeAccountRows in src/account/service.ts.)
    const reachers = files
      .filter((file) => /\bwebAccounts\b/.test(file.text))
      .map((file) => file.name);
    expect(reachers.sort()).toEqual([
      "src/account/google-connect.ts",
      "src/account/service.ts",
      "src/db/schema.ts",
    ]);
  });

  it("reaches the codes mailed to prove an address only from their own file", () => {
    // AGENTS.md, rule 13: email_codes is the owner's alone. src/account/email-codes.ts holds every
    // statement on it, each in a transaction its caller (src/account/service.ts) opened as the owner.
    const reachers = files
      .filter((file) => /\bemailCodes\b/.test(file.text))
      .map((file) => file.name);
    expect(reachers.sort()).toEqual(["src/account/email-codes.ts", "src/db/schema.ts"]);
  });

  it("renews a run's claim only through the one function that takes the buyer's lock first", () => {
    // One order for the two (AGENTS.md, "Deciding for a customer"; docs/deletion.md, "The door"):
    // the door takes the buyer's lock and then ends the buyer's events, so a writer that renewed
    // its event's row and then waited for the buyer's lock would wait on the door as it waits on
    // the writer. The renewal alone is private to src/db/scope.ts, where exactly one call of it
    // follows lockCustomer for the same buyer; every other file can only call renewClaimForBuyer.
    const elsewhere = files
      .filter((file) => file.name !== "src/db/scope.ts")
      .filter((file) => /\brenewClaim\b/.test(file.text))
      .map((file) => file.name);
    expect(elsewhere).toEqual([]);
    const scope = files.find((file) => file.name === "src/db/scope.ts")?.text ?? "";
    expect(scope).not.toMatch(/export\s+(async\s+)?function\s+renewClaim\b/);
    expect(scope).not.toMatch(/export\s*\{[^}]*\brenewClaim\b/);
    expect(scope.match(/\brenewClaim\(/g)).toHaveLength(2);
    expect(scope).toContain(
      [
        "export async function renewClaimForBuyer(tx: Tx, customerId: string, claim: Claim): Promise<void> {",
        "  await lockCustomer(tx, customerId);",
        "  await renewClaim(tx, claim);",
        "}",
      ].join("\n"),
    );
  });

  it("keeps tools and the context builder inside the customer's scope", () => {
    for (const name of ["src/agent/tools.ts", "src/agent/context.ts", "src/agent/policy.ts"]) {
      const file = files.find((candidate) => candidate.name === name);
      expect(file, name).toBeDefined();
      expect(file?.text, name).not.toContain("systemRun");
    }
  });

  it("opens the vault only where something is sent or matched, never where the model is fed", () => {
    const openers = files
      .filter((file) => /\bvault\.open(Bytes)?\(|insertSecrets\(/.test(file.text))
      .map((file) => file.name);
    expect(openers.sort()).toEqual([
      "src/account/email-door.ts", // the email cookie, opened where a typed code is matched to it
      "src/account/google.ts", // the Google sign-in cookie, opened where the return is matched to it
      "src/actions/outbox.ts", // at send time
      "src/secrets/vault.ts", // where it is defined
    ]);
  });

  it("asks the texting provider to override an opt-out only for the opt-out's own confirmation", () => {
    // The mark that makes the adapter ask (docs/alerts.md, rule 11) is set on a stored text
    // only by the opt-out gate's write, and carried to the adapter only by the outbox.
    const setters = files
      .filter((file) => /confirmsOptOut:\s*true/.test(file.text))
      .map((file) => file.name);
    expect(setters.sort()).toEqual([
      "src/actions/outbox.ts", // from the stored text's own mark, to the adapter
      "src/alerts/store.ts", // the confirmation that turns unasked texts off
    ]);
    const readers = files.filter((file) => file.text.includes("confirmsOptOut")).map((f) => f.name);
    expect(readers.sort()).toEqual([
      "src/actions/outbox.ts",
      "src/actions/payloads.ts",
      "src/alerts/store.ts",
      "src/channels/fake.ts",
      "src/channels/linq.ts",
      "src/channels/types.ts",
    ]);
    // Only the Linq adapter writes the provider's field.
    expect(
      files.filter((file) => file.text.includes("override_optout")).map((file) => file.name),
    ).toEqual(["src/channels/linq.ts"]);
    // The write sets the mark only when its caller asks for the override, and only the opt-out
    // gate asks, for its whole-message words. The switch turn_off_texts is handed (in the store)
    // says false, and neither the tool nor the app's wiring names the override at all.
    const asking = files
      .filter((file) => /overrideProviderBlock:\s*true/.test(file.text))
      .map((file) => file.name);
    expect(asking).toEqual(["src/alerts/opt-out.ts"]);
    const naming = files
      .filter((file) => file.text.includes("overrideProviderBlock"))
      .map((file) => file.name);
    expect(naming.sort()).toEqual(["src/alerts/opt-out.ts", "src/alerts/store.ts"]);
    const store = files.find((file) => file.name === "src/alerts/store.ts")?.text ?? "";
    expect(store).toMatch(/on: false,\s*overrideProviderBlock: false,/);
  });

  it("has a row-security policy for every table that holds a customer's data", () => {
    // Every migration is read, so a table added by a later one is held to the same rule.
    const migrations = migrationsAsOneText();
    // Tables that are not a customer's: the same for every customer, read by runs and
    // written only by the owner role. Such a table has no customer_id, and its rule is
    // "read, never write" instead.
    //
    // Two, an exception the lead of the Buying Pass approved on 2026-11-29 (addendum 1,
    // section 5): Ambaron's own list of dealers and the do-not-contact record that is its other
    // side (docs/dealers.md, "The dealer list"). A dealer, its published address, the address
    // it agreed to and its no are facts about the dealer, the same for every buyer, and a no
    // must hold across buyers; so they cannot be kept per buyer. Neither holds a buyer's id or
    // a buyer's email's id: what a no was read from, and the evidence of a yes, are in
    // dealer_suppression_sources and dealer_optins, which no run may read at all. Every
    // buyer's own thread with a dealer stays in tables that carry the customer id. Every write
    // is owner-role code in src/dealers/directory.ts.
    // This test reads SQL text, which can be spelled in ways it misses. The rights that are
    // actually in force are asked of a migrated database in test/db-rights.test.ts and the
    // other tests of the database.
    const shared: string[] = ["dealers", "dealer_suppressions"];
    // Step 4: Ambaron's own list of repair shops (docs/shops.md), on the same footing as dealers:
    // a shop, its number, its hours and its "do not call" are facts about the business, the same
    // for every customer, and a "do not call" must hold across customers. Every write is
    // owner-role code in src/shops/store.ts.
    shared.push("shops");
    // The tables behind the website that no run may touch at all. signups is nobody's yet
    // (a name waiting for a first text), so it has no customer_id and no policy to write.
    // Its rule is stricter than the shared table's: row security on, no policy, and no
    // grant of any kind. The two that do hold a customer id are held to the rule of every
    // customer table further down, and to "no grant" here as well.
    // turned_away is the same kind of table: a number that texted without signing up is
    // nobody's, and only the router, as the owner role, keeps count of it.
    //
    // A table with a customer's data must never be put on `closed`: that list takes a
    // table out of the rule that it has a customer id and a policy. Whatever is on it is
    // held to "no grant" as well, because that list is made from this one, so a table
    // cannot be closed here and still be handed to the run role.
    // waitlist is the same kind again: an address waiting for a place under the sign-up cap,
    // nobody's, touched only by owner-role code (docs/signup-cap.md).
    // dealer_invites (an invite link Cameron makes for one dealer, by its token's hash) and
    // dealer_pending_reports (a provider's report that matched no stored email yet) belong to
    // no customer, and only owner-role code in src/dealers/directory.ts reaches them.
    // owner_faults (a fault the owner must act on himself, docs/owner.md) belongs to no customer
    // either, and only owner-role code in src/owner/ reaches it.
    // email_codes (a code mailed to prove an address, docs/account.md, "Signing in by email") is
    // nobody's until it is typed, as signups is, and only src/account/email-codes.ts reaches it.
    // picture_uploads (a picture uploaded to the texting provider for a text, docs/listings.md,
    // "Photos sent as bytes") names the text's action by a plain uuid and no buyer, so that it is
    // still deleted at the provider after a buyer's deletion; only owner-role code reaches it.
    const closed = [
      "signups",
      "email_codes",
      "picture_uploads",
      "turned_away",
      "waitlist",
      "dealer_invites",
      "dealer_pending_reports",
      "owner_faults",
      // The free check's tables (docs/check.md): a visitor of /check has no account, so they name
      // no customer, and only owner-role code in src/check/store.ts reaches them.
      "checks",
      "check_attempts",
      "check_lines_kept",
      "check_demand",
      // Step 4: the day's record of what shop searches cost (docs/shops.md): no customer and no
      // shop, only when and how much; only owner-role code in src/shops/store.ts reaches it.
      "shop_lookups",
      // Reaching a dealer or a shop by phone (docs/reaching.md, docs/voice.md): the numbers
      // dealers publish, what a line-type lookup said, the do-not-text and do-not-call list that
      // holds across every customer, and our own sending numbers. None names a customer, and only
      // owner-role code in src/reaching/ and src/voice/ reaches them.
      "dealer_phones",
      "phone_lines",
      "phone_suppressions",
      "text_numbers",
    ];
    // deletions (a buyer's deletion, docs/deletion.md) is closed the same way, and is the one
    // closed table that names a customer: its customer_id is a plain uuid with no foreign key,
    // held while the job runs and set to null once the buyer's rows are gone. A policy on it
    // would hand a run its own buyer's deletion, so it has none; only owner-role code in
    // src/deletion/ reaches it.
    const closedNamingCustomer = ["deletions"];
    // pass_waitlist (the Buying Pass's waitlist from the website, docs/pass-waitlist.md) is closed
    // the same way and names a customer by a real foreign key that cascades, so a buyer's rows go
    // with them: a visitor's row is nobody's, and no run needs a buyer's. Only owner-role code in
    // src/billing/pass-waitlist.ts reaches it.
    const closedCascading = ["pass_waitlist"];
    // listing_calls (what the listings provider cost) and billing_accounts (the payment
    // provider's ids for a buyer) hold a customer id too, and only owner-role code reads or
    // writes either. So do dealer_optins and dealer_suppression_sources (the evidence of a
    // dealer's yes and of its no, which may name a buyer's stored email with its buyer),
    // dealer_send_receipts (what code recorded of each email it sent, which reports are matched
    // against) and dealer_future_questions (the email that asked a dealer about future requests).
    // google_accounts (an account on the website, opened by Google or a mailed code, tied to a buyer or not yet) is
    // behind the website as signin_links is, and only the account's own code reaches it
    // (src/account/service.ts and src/account/google-connect.ts, docs/account.md).
    const noGrant = [
      ...closed,
      ...closedNamingCustomer,
      ...closedCascading,
      "signin_links",
      "web_sessions",
      "google_accounts",
      "listing_calls",
      "billing_accounts",
      "dealer_optins",
      "dealer_suppression_sources",
      "dealer_send_receipts",
      "dealer_future_questions",
    ];
    const everCreated = [...migrations.matchAll(/CREATE TABLE "(\w+)" \(([\s\S]*?)\n\);/g)];
    // A table that a later migration dropped is not in the database. It is left out only
    // when its last DROP TABLE comes after its last CREATE TABLE, so a table that is made
    // again is held to the rules again.
    const lastIndex = (pattern: RegExp) =>
      Math.max(-1, ...[...migrations.matchAll(pattern)].map((match) => match.index ?? -1));
    const dropped = (table: string) =>
      lastIndex(new RegExp(`^DROP TABLE "?${table}"?;`, "gm")) >
      lastIndex(new RegExp(`CREATE TABLE "${table}" \\(`, "g"));
    const created = everCreated.filter(([, table]) => table !== undefined && !dropped(table));
    expect(created.length).toBeGreaterThan(10);
    expect(created.map(([, table]) => table)).toEqual(expect.arrayContaining(shared));
    expect(created.map(([, table]) => table)).toEqual(expect.arrayContaining(noGrant));
    for (const table of noGrant) {
      // Any GRANT that names the table, in any migration, to anyone.
      expect(migrations, table).not.toMatch(new RegExp(`GRANT[^;]* ON "?${table}"?(?!\\w)`));
    }
    for (const [, table, body] of created) {
      if (table !== undefined && closedNamingCustomer.includes(table)) {
        // A customer id with no foreign key: the row outlives the buyer's.
        expect(body, table).toContain('"customer_id" uuid,');
        expect(migrations, table).not.toMatch(
          new RegExp(`ALTER TABLE "${table}" ADD CONSTRAINT [^;]* FOREIGN KEY`),
        );
        expect(migrations, table).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
        expect(migrations, table).toContain(`REVOKE ALL ON ${table} FROM ambaron_app;`);
        expect(migrations, table).not.toMatch(
          new RegExp(`CREATE POLICY [a-z_]+ ON ${table}(?!\\w)`),
        );
        continue;
      }
      if (table !== undefined && closedCascading.includes(table)) {
        // A customer id that goes with the buyer's customers row, and no policy and no grant.
        expect(body, table).toContain('"customer_id" uuid,');
        expect(migrations, table).toMatch(
          new RegExp(
            `ALTER TABLE "${table}" ADD CONSTRAINT [^;]* FOREIGN KEY \\("customer_id"\\) REFERENCES "public"\\."customers"\\("id"\\) ON DELETE cascade`,
          ),
        );
        expect(migrations, table).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
        expect(migrations, table).toContain(`REVOKE ALL ON ${table} FROM ambaron_app;`);
        expect(migrations, table).not.toMatch(
          new RegExp(`CREATE POLICY [a-z_]+ ON ${table}(?!\\w)`),
        );
        continue;
      }
      if (table !== undefined && closed.includes(table)) {
        expect(body, table).not.toContain('"customer_id"');
        expect(migrations, table).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
        expect(migrations, table).not.toMatch(
          new RegExp(`CREATE POLICY [a-z_]+ ON ${table}(?!\\w)`),
        );
        continue;
      }
      if (table !== undefined && shared.includes(table)) {
        expect(body, table).not.toContain('"customer_id"');
        expect(migrations, table).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
        expect(migrations, table).toContain(
          `CREATE POLICY shared_read ON ${table} FOR SELECT TO ambaron_app`,
        );
        // A read of the routing facts alone, column by column (the migration says why each).
        expect(migrations, table).toMatch(
          new RegExp(`GRANT SELECT \\([a-z_,\\s]+\\) ON ${table} TO ambaron_app;`),
        );
        expect(migrations, table).not.toContain(`GRANT SELECT ON ${table} TO ambaron_app;`);
        expect(migrations, table).not.toMatch(
          new RegExp(`GRANT[^;]*(INSERT|UPDATE|DELETE|ALL)[^;]* ON ${table}(?!\\w)`),
        );
        // One policy only. A second one could let the run role write.
        expect(
          migrations.match(new RegExp(`CREATE POLICY [a-z_]+ ON ${table}(?!\\w)`, "g")),
        ).toHaveLength(1);
        continue;
      }
      if (table !== "customers" && !body?.includes('"customer_id"')) {
        throw new Error(`table ${table} has no customer_id column`);
      }
      expect(migrations, table).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
      expect(migrations, table).toContain(
        `CREATE POLICY customer_scope ON ${table} FOR ALL TO ambaron_app`,
      );
    }
  });

  it("lets the run role add messages and never change or delete them", () => {
    const security = migrationsAsOneText();
    expect(security).toContain("GRANT SELECT, INSERT ON messages TO ambaron_app;");
    expect(security).not.toMatch(/GRANT[^;]*(UPDATE|DELETE)[^;]* ON messages/);
  });

  it("lets the run role change only the four columns that record a stored car was shown", () => {
    // A car's facts, its dealer's fee and how the fee is shown among them, come from the
    // provider and are refreshed by the check alone (docs/listings.md, "Stored rows"). A
    // later migration that granted more, a column at a time or the whole table, fails here.
    const security = migrationsAsOneText();
    const grants = [...security.matchAll(/GRANT[^;]* ON "?listings"?(?!\w)[^;]*;/g)].map(
      (match) => match[0],
    );
    expect(grants.sort()).toEqual([
      "GRANT SELECT, INSERT ON listings TO ambaron_app;",
      "GRANT UPDATE (status, shown_at, shown_seq, shown_price) ON listings TO ambaron_app;",
    ]);
  });

  it("lets the run role read, add and remove a household's cars, and never change one", () => {
    // A car's facts come from the decoder or the customer's own words (docs/vehicles.md), and a
    // change is a remove and an add. A later migration that granted an update fails here.
    const security = migrationsAsOneText();
    const grants = [...security.matchAll(/GRANT[^;]* ON "?household_cars"?(?!\w)[^;]*;/g)].map(
      (match) => match[0],
    );
    expect(grants).toEqual(["GRANT SELECT, INSERT, DELETE ON household_cars TO ambaron_app;"]);
  });

  it("marks every tool that can propose an outside action as one that acts", () => {
    // Read from the source, so the marks are not kept right by memory: a tool's
    // declaration runs from its name to the closing line at the declaration's own depth.
    // `propose` records payments and nothing else, so a handler that reaches it is a tool
    // that acts.
    const declared = files.flatMap((file) =>
      [...file.text.matchAll(/^( +)name: "([a-z_]+)",$/gm)].flatMap((match) => {
        const [, indent = "", name = ""] = match;
        const rest = file.text.slice(match.index);
        const close = new RegExp(`^ {${indent.length - 2}}\\}\\)?;$`, "m").exec(rest);
        // The description must follow the name: other objects have a `name` line too.
        if (!close || !/^\s+name: "[a-z_]+",\n\s+description:/.test(rest)) {
          return [];
        }
        const body = rest.slice(0, close.index);
        return [
          {
            name,
            proposes: /\bpropose\(/.test(body),
            marked: /^\s+acts: true,$/m.test(body),
          },
        ];
      }),
    );
    const marks = toolMarks();
    // Every tool the runner knows was found in the source once, so none escapes the check
    // by being declared in a way this test does not read.
    expect(declared.map((tool) => tool.name).sort()).toEqual(marks.map((tool) => tool.name).sort());
    // No tool acts without reaching `propose`. One that ever does must be named here, so
    // that it does not join unseen, and must call mustBeActing itself.
    // reply_to_dealer writes to a dealer through recordDealerEmail and the outbox, decided by
    // decideDealerReply, and calls mustBeActing itself (src/dealers/run-tools.ts).
    const actWithoutProposing: string[] = ["reply_to_dealer"];
    for (const tool of declared) {
      const acts = tool.proposes || actWithoutProposing.includes(tool.name);
      expect(tool.marked, `${tool.name} is marked as acting`).toBe(acts);
      expect(marks.find((mark) => mark.name === tool.name)?.acts, tool.name).toBe(acts);
    }
    expect(
      marks
        .filter((tool) => tool.acts)
        .map((tool) => tool.name)
        .sort(),
    ).toEqual(
      [
        ...declared.filter((tool) => tool.proposes).map((tool) => tool.name),
        ...actWithoutProposing,
      ].sort(),
    );
    expect(declared.filter((tool) => actWithoutProposing.includes(tool.name))).toEqual(
      actWithoutProposing.map((name) => ({ name, proposes: false, marked: true })),
    );
    // Saving a search and texting the buyer its cars reach nobody but them.
    expect(marks.find((mark) => mark.name === "save_search")?.acts).toBe(false);
    expect(marks.find((mark) => mark.name === "show_matches")?.acts).toBe(false);
    // Guards against the check passing because it found nothing.
    expect(declared.filter((tool) => tool.proposes).map((tool) => tool.name)).toEqual([
      "propose_payment",
    ]);
    expect(declared.find((tool) => tool.name === "show_matches")?.proposes).toBe(false);
  });

  it("refuses an unmarked tool whose handler reaches propose through a helper", async () => {
    // The scope stands in for the database: `propose` opens its deciding transaction
    // through it, so a call to it means the guard let the tool through.
    let opened = 0;
    const ctx = {
      trust: "customer",
      toolErrors: [] as string[],
      clock: { now: () => new Date() },
      scope: {
        customerId: "none",
        run: async () => {
          opened += 1;
          throw new Error("reached the deciding transaction");
        },
      },
    } as unknown as ToolContext;
    const helper = (inner: ToolContext) =>
      propose(inner, {
        kind: "payment.make",
        key: "test",
        load: async () => {
          throw new Error("loaded a subject");
        },
      });
    const through = (acts: boolean): ToolDef<Record<string, never>> => ({
      name: acts ? "marked_helper_tool" : "unmarked_helper_tool",
      description: "test",
      args: z.strictObject({}),
      trust: ["customer"],
      label: "shopping",
      ...(acts ? { acts: true as const } : {}),
      run: async (inner) => ({ proposal: await helper(inner) }),
    });
    const registry = [through(true), through(false)];

    // A marked tool first, on the same context: the mark must not carry over to the next call.
    expect(await executeTool(ctx, "marked_helper_tool", "{}", registry)).toEqual({
      ok: false,
      error: "the tool failed. Do not try it again in this run.",
    });
    expect(opened).toBe(1);
    expect(ctx.toolErrors.at(-1)).toContain("reached the deciding transaction");

    expect(await executeTool(ctx, "unmarked_helper_tool", "{}", registry)).toEqual({
      ok: false,
      error: "the tool failed. Do not try it again in this run.",
    });
    expect(opened).toBe(1);
    expect(ctx.toolErrors.at(-1)).toContain("not marked as acting");
  });

  it("refuses to propose an action from a tool that is not marked as acting", () => {
    // A handler that reaches `propose` through a helper is not seen by the test above.
    // This is what stops it at run time.
    expect(() => mustBeActing({})).toThrow("not marked as acting");
    expect(() => mustBeActing({ actingTool: false })).toThrow("not marked as acting");
    expect(() => mustBeActing({ actingTool: true })).not.toThrow();
  });

  it("asks which model answers of the tool's declaration, never of the model", () => {
    // The model's name must not reach a policy decision, and no tool is told which model
    // asked: code checks an action the same way whoever proposed it.
    for (const file of files) {
      if (file.name === "src/agent/policy.ts" || /\/tools\.ts$/.test(file.name)) {
        expect(file.text, file.name).not.toMatch(
          /models\.(talk|act|outside|alerts|dealer)|answering\.model/,
        );
        expect(file.text, file.name).not.toMatch(/MODEL_(TALK|ACT|OUTSIDE|ALERTS|DEALER)/);
      }
    }
  });
});
