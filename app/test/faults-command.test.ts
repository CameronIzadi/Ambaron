// `npm run faults` (docs/owner.md, "The command"), run on an in-process database. It prints the
// stored list, newest first, in fixed words and our own ids, and nothing else. Nothing here reaches
// the network.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DATABASE_ERROR_WITHHELD,
  eventLines,
  FAULTS_USAGE,
  faultLines,
  faultsEnvironmentLine,
  faultsSettings,
  NO_FAULTS,
  NO_SUCH_EVENT,
  NOT_AN_EVENT_ID,
  runFaults,
} from "../scripts/faults-lib.js";
import { SettingsError } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { ownerFaults } from "../src/db/schema/live.js";
import { events, messages } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { FakeOwnerMail } from "../src/owner/fake-mail.js";
import { sendOwnerFaults } from "../src/owner/send.js";
import { tellOwnerNow } from "../src/owner/tell.js";
import { freshDatabase, harness, newPhone } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await systemRun(database.db, (tx) => tx.delete(ownerFaults));
});

const ENVIRONMENT = "Reading the owner's faults in test: an in-process database on this machine.";

function command() {
  const lines: string[] = [];
  const errors: string[] = [];
  const run = (...argv: string[]) =>
    runFaults(argv, {
      db: database.db,
      environment: ENVIRONMENT,
      out: (line) => lines.push(line),
      err: (line) => errors.push(line),
    });
  return { run, lines, errors };
}

/** Sets a fault's stored time, so the printed time is known. */
async function storedAt(about: string, at: string): Promise<void> {
  await systemRun(database.db, (tx) =>
    tx
      .update(ownerFaults)
      .set({ storedAt: sql`${at}::timestamptz` })
      .where(eq(ownerFaults.about, about)),
  );
}

describe("npm run faults", () => {
  it("says which environment it reads first, and that nothing is stored when nothing is", async () => {
    const { run, lines, errors } = command();
    expect(await run()).toBe(0);
    expect(lines).toEqual([ENVIRONMENT, NO_FAULTS]);
    expect(NO_FAULTS).toBe("No fault is stored.");
    expect(errors).toEqual([]);
  });

  it("prints every fault newest first: when, the name, its sentence, what to do, its id, its state and a refusal's word", async () => {
    const [refusedId, sentId] = ["3f6c2b1a-9d8e-4f7a-8b6c-5d4e3f2a1b0c", randomUUID()];
    await tellOwnerNow(database.db, { fault: "dealer_confirmation_not_sent", about: refusedId });
    const mail = new FakeOwnerMail();
    mail.answer = { kind: "refuse", word: "message_rejected" };
    await sendOwnerFaults({ db: database.db, mail, log: () => {} });
    await tellOwnerNow(database.db, { fault: "listings_budget_reached", about: "2026-12-01" });
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about: sentId });
    await storedAt(refusedId, "2026-12-01T09:00:00Z");
    await storedAt("2026-12-01", "2026-12-01T10:30:00Z");
    await storedAt(sentId, "2026-12-01T11:45:00Z");
    const [said] = await systemRun(database.db, (tx) =>
      tx
        .select({ about: ownerFaults.about })
        .from(ownerFaults)
        .where(eq(ownerFaults.fault, "owner_alerts_refused")),
    );
    expect(said?.about).toBe(
      (
        await systemRun(database.db, (tx) =>
          tx
            .select({ id: ownerFaults.id })
            .from(ownerFaults)
            .where(eq(ownerFaults.about, refusedId)),
        )
      )[0]?.id,
    );
    await storedAt(said?.about ?? "", "2026-12-01T09:00:01Z");

    const { run, lines } = command();
    expect(await run()).toBe(0);
    expect(lines).toEqual([
      ENVIRONMENT,
      `2026-12-01 11:45 UTC  deletion_stuck  (stored)`,
      "  A buyer's deletion has not finished after an hour.",
      "  What to do: Run the deletions command to see the step it stopped at, and fix what that step names.",
      `  Id: ${sentId}`,
      "2026-12-01 10:30 UTC  listings_budget_reached  (stored)",
      "  The day's budget for car listings is used up. Searches and checks are refused until midnight UTC.",
      "  What to do: Raise LISTINGS_DAILY_BUDGET_CENTS if the spending is expected, or read the log for what spent it.",
      "  Day: 2026-12-01",
      "2026-12-01 09:00 UTC  owner_alerts_refused  (listed)",
      "  An alert email was refused. Faults are in the list until it is fixed.",
      "  What to do: Check the mail provider's settings and the owner's address, then run npm run faults.",
      `  Id: ${said?.about}`,
      "2026-12-01 09:00 UTC  dealer_confirmation_not_sent  (refused)",
      "  A dealership's confirmation email did not go out, or may not have. It needs a new invite.",
      "  What to do: Run npm run dealers -- list to see which store and why, and make it a new invite.",
      `  Id: ${refusedId}`,
      "  Refused by the mail provider: message_rejected",
    ]);
  });

  it("prints a name a later version took off the list as such, with no sentence", () => {
    expect(
      faultLines({
        storedAt: new Date("2026-12-01T08:00:00Z"),
        fault: "taken_off",
        about: "2026-12-01",
        state: "listed",
        refusal: null,
      }),
    ).toEqual([
      "2026-12-01 08:00 UTC  taken_off  (listed)",
      "  This name is not on this version's list of faults.",
      "  About: 2026-12-01",
    ]);
  });

  it("takes no verb but event and no other option, and says how it is used", async () => {
    for (const argv of [
      ["list"],
      ["--json"],
      ["--limit", "3"],
      ["event"],
      ["event", randomUUID(), "more"],
      ["--all", "event", randomUUID()],
      ["events", randomUUID()],
    ]) {
      const { run, lines, errors } = command();
      expect(await run(...argv), argv.join(" ")).toBe(2);
      expect(errors).toEqual([FAULTS_USAGE]);
      expect(lines).toEqual([]);
    }
    const { run } = command();
    expect(await run("--settings", "elsewhere.env")).toBe(0);
    expect(FAULTS_USAGE).toBe(
      "npm run faults [-- --all] [--settings <file>], or npm run faults -- event <id> [--settings <file>]",
    );
  });

  it("shows the newest 200 and says how many older ones are not shown, and --all prints every one", async () => {
    // 202 faults, each a day of its own, the newest last.
    const days: string[] = [];
    for (let i = 0; i < 202; i += 1) {
      days.push(new Date(Date.UTC(2031, 0, 1) + i * 86_400_000).toISOString().slice(0, 10));
    }
    await systemRun(database.db, (tx) =>
      tx.insert(ownerFaults).values(
        days.map((about, i) => ({
          fault: "listings_budget_reached",
          about,
          storedAt: new Date(Date.UTC(2031, 0, 1) + i * 60_000),
        })),
      ),
    );
    const shown = command();
    expect(await shown.run()).toBe(0);
    const heads = (lines: string[]) => lines.filter((line) => /^\d{4}-/.test(line));
    expect(heads(shown.lines)).toHaveLength(200);
    expect(shown.lines.at(-1)).toBe(
      "2 older faults are not shown. npm run faults -- --all prints every one.",
    );
    // The two oldest are the ones not shown.
    expect(shown.lines.join("\n")).not.toContain(`Day: ${days[0]}`);
    expect(shown.lines.join("\n")).not.toContain(`Day: ${days[1]}`);
    expect(shown.lines.join("\n")).toContain(`Day: ${days[2]}`);

    const every = command();
    expect(await every.run("--all")).toBe(0);
    expect(heads(every.lines)).toHaveLength(202);
    expect(every.lines.at(-1)).toBe(`  Day: ${days[0]}`);
    expect(every.lines.join("\n")).not.toContain("not shown");

    // One more than shown says it in the singular; exactly 200 says nothing.
    await systemRun(database.db, (tx) =>
      tx.delete(ownerFaults).where(eq(ownerFaults.about, days[0] ?? "")),
    );
    const one = command();
    await one.run();
    expect(one.lines.at(-1)).toBe(
      "1 older fault is not shown. npm run faults -- --all prints every one.",
    );
    await systemRun(database.db, (tx) =>
      tx.delete(ownerFaults).where(eq(ownerFaults.about, days[1] ?? "")),
    );
    const exact = command();
    await exact.run();
    expect(heads(exact.lines)).toHaveLength(200);
    expect(exact.lines.join("\n")).not.toContain("not shown");
  });
});

describe("its own settings", () => {
  it("need only the database's address, and DATABASE_URL in production, named and never shown", () => {
    const local = faultsSettings({ AMBARON_ENV: "test" } as NodeJS.ProcessEnv);
    expect(faultsEnvironmentLine(local)).toBe(ENVIRONMENT);
    const prod = faultsSettings({
      AMBARON_ENV: "production",
      DATABASE_URL: "postgres://owner:secret-password@db.example/ambaron",
    } as NodeJS.ProcessEnv);
    const line = faultsEnvironmentLine(prod);
    expect(line).toBe("Reading the owner's faults in production: the database DATABASE_URL names.");
    expect(line).not.toContain("secret-password");
    expect(() => faultsSettings({ AMBARON_ENV: "production" } as NodeJS.ProcessEnv)).toThrow(
      new SettingsError("production needs DATABASE_URL"),
    );
    expect(() => faultsSettings({ AMBARON_ENV: "staging" } as NodeJS.ProcessEnv)).toThrow(
      new SettingsError("these settings are not valid: AMBARON_ENV"),
    );
    // Development is the default, as for the server.
    expect(faultsSettings({} as NodeJS.ProcessEnv).AMBARON_ENV).toBe("development");
  });

  it("is run through runEntryPoint, reads its settings file, never migrates, and is a script of the package", () => {
    const entry = readFileSync(new URL("../scripts/faults.ts", import.meta.url), "utf8");
    expect(entry).toContain('await runEntryPoint("The faults command"');
    expect(entry).toContain("loadEnvFile(");
    expect(entry).not.toMatch(/\.migrate\(/);
    expect(entry).not.toMatch(/console\.(log|error|warn)/);
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.faults).toBe("tsx scripts/faults.ts");
  });
});

describe("npm run faults -- event <id>", () => {
  /** An event stored as the router stores one, with words in its payload that must never print. */
  async function storedEvent(fields: { error: string | null; status?: string }) {
    const id = randomUUID();
    await systemRun(database.db, (tx) =>
      tx.insert(events).values({
        id,
        type: "message.received",
        source: "test",
        dedupeKey: `faults-command:${id}`,
        trust: "customer",
        payload: { type: "message.received", body: "PRIVATE42 the buyer's own words" },
        status: (fields.status ?? "dropped") as "dropped",
        attempts: 3,
        error: fields.error,
        receivedAt: new Date("2026-12-01T09:05:30Z"),
      }),
    );
    return id;
  }

  it("prints the event's kind, when it came, its tries, its status and its stored reason, and nothing of its payload", async () => {
    const id = await storedEvent({ error: "the model request failed with status 401" });
    const { run, lines, errors } = command();
    expect(await run("event", id)).toBe(0);
    expect(errors).toEqual([]);
    expect(lines).toEqual([
      ENVIRONMENT,
      `Event ${id}`,
      "  Kind: message.received",
      "  Received: 2026-12-01 09:05 UTC",
      "  Tries: 3",
      "  Status: dropped",
      "  Stored reason: the model request failed with status 401",
    ]);
    expect(lines.join("\n")).not.toContain("PRIVATE42");
  });

  it("takes the id in either case, as a fault prints it lower", async () => {
    const id = await storedEvent({ error: null });
    const { run, lines } = command();
    expect(await run("event", id.toUpperCase())).toBe(0);
    expect(lines.slice(1)).toContain(`Event ${id}`);
    expect(lines).toContain("  Stored reason: none stored");
  });

  it("prints a stored reason on one line, whatever it holds", () => {
    const at = new Date("2026-12-01T09:05:30Z");
    const lines = eventLines(randomUUID(), {
      type: "outside.report",
      receivedAt: at,
      attempts: 2,
      status: "failed",
      error: "first line\nsecond\r\n\u001b[31mred\u0007 \u2028end\t",
    });
    expect(lines.at(-1)).toBe("  Stored reason: first line second [31mred end");
    expect(lines).toHaveLength(6);
  });

  it("refuses an id that is not a uuid, and one that names no event, in fixed words", async () => {
    for (const given of ["42", "PRIVATE42", `${randomUUID()}x`, "2026-12-01", "+15555550123"]) {
      const { run, lines, errors } = command();
      expect(await run("event", given), given).toBe(2);
      expect(errors).toEqual([NOT_AN_EVENT_ID]);
      expect(lines).toEqual([]);
    }
    expect(NOT_AN_EVENT_ID).toBe(
      "That is not an event's id: an id is a uuid, as a fault prints it.",
    );
    const { run, lines, errors } = command();
    expect(await run("event", randomUUID())).toBe(1);
    expect(lines).toEqual([ENVIRONMENT]);
    expect(errors).toEqual([NO_SUCH_EVENT]);
    expect(NO_SUCH_EVENT).toBe("No event has that id.");
  });

  it("finds the event a stored event_given_up names", async () => {
    const id = await storedEvent({ error: "its runs kept dying" });
    await tellOwnerNow(database.db, { fault: "event_given_up", about: id });
    const listed = command();
    expect(await listed.run()).toBe(0);
    expect(listed.lines).toContain(`  Id: ${id}`);
    const shown = command();
    expect(await shown.run("event", id)).toBe(0);
    expect(shown.lines).toContain("  Stored reason: its runs kept dying");
  });
});

describe("npm run faults -- event <id>, with a database query's error stored", () => {
  it("never prints the error's text, which quotes the buyer's words", async () => {
    const MARKER = "MARKER-the-buyers-own-words-7f3a";
    // A gate that stores a message whose thread does not exist: the insert fails, and Drizzle's
    // error quotes the query's values, the buyer's words among them.
    const h = harness(database, {
      queueMode: "manual",
      gates: [
        {
          name: "a failed insert",
          check: async ({ scope }) => {
            await scope.run((tx) =>
              tx.insert(messages).values({
                customerId: scope.customerId,
                conversationId: randomUUID(),
                direction: "in",
                senderKind: "customer",
                body: MARKER,
              }),
            );
            return "go_on";
          },
        },
      ],
    });
    const text = await h.text(newPhone(), "hello");
    if (text.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.ambaron.inlineQueue?.pending.splice(0);
    await expect(h.ambaron.runner.processEvent(text.eventId)).rejects.toThrow();
    const [row] = await systemRun(database.db, (tx) =>
      tx.select({ error: events.error }).from(events).where(eq(events.id, text.eventId)),
    );
    // The stored reason holds the marker: what the command must not print.
    expect(row?.error?.startsWith("Failed query:")).toBe(true);
    expect(row?.error).toContain(MARKER);

    const { run, lines, errors } = command();
    expect(await run("event", text.eventId)).toBe(0);
    expect(errors).toEqual([]);
    expect(lines.at(-1)).toBe(`  Stored reason: ${DATABASE_ERROR_WITHHELD}`);
    expect(lines.join("\n")).not.toContain(MARKER);
    expect(lines.join("\n")).not.toContain("Failed query");
    expect(DATABASE_ERROR_WITHHELD).toBe(
      "a database query failed. Its text is not printed here, because it can quote a buyer's words. The server's log has the error's class and code.",
    );
  });

  it("prints a reason that only mentions a failed query further in as it is", () => {
    const lines = eventLines(randomUUID(), {
      type: "message.received",
      receivedAt: new Date("2026-12-01T09:05:30Z"),
      attempts: 1,
      status: "failed",
      error: "the model request failed with status 500 (Failed query: none)",
    });
    expect(lines.at(-1)).toBe(
      "  Stored reason: the model request failed with status 500 (Failed query: none)",
    );
  });
});
