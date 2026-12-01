// The sender of the owner's faults (src/owner/send.ts, docs/owner.md): each fault emailed once for
// its name and its id, at most one email a pass, never again after an unknown outcome or a crash
// mid-send, a refusal stored with the fault that says so, and the list alone when no mail
// provider is set. Each test empties the table first, since a pass reads across every fault.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAmbaron } from "../src/app.js";
import { type Config, loadConfig, SettingsError } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { ownerFaults } from "../src/db/schema/live.js";
import { systemRun } from "../src/db/scope.js";
import { FakeOwnerMail } from "../src/owner/fake-mail.js";
import { type OwnerEmail, ownerFaultEmail } from "../src/owner/mail.js";
import { sendOwnerFaults } from "../src/owner/send.js";
import { tellOwnerNow } from "../src/owner/tell.js";
import { freshDatabase } from "./helpers.js";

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

async function all() {
  return systemRun(database.db, (tx) =>
    tx.select().from(ownerFaults).orderBy(ownerFaults.storedAt, ownerFaults.id),
  );
}

async function stateOf(about: string, fault = "deletion_stuck") {
  const rows = await all();
  return rows.find((row) => row.about === about && row.fault === fault);
}

/** Stores a fault and moves it back in time, so the oldest is known. */
async function stored(
  about: string,
  minutesAgo: number,
  fault: "deletion_stuck" = "deletion_stuck",
) {
  await tellOwnerNow(database.db, { fault, about });
  await systemRun(database.db, (tx) =>
    tx
      .update(ownerFaults)
      .set({ storedAt: sql`now() - make_interval(mins => ${minutesAgo}::int)` })
      .where(eq(ownerFaults.about, about)),
  );
}

function pass(mail: FakeOwnerMail | undefined, logged: string[] = []) {
  return sendOwnerFaults({ db: database.db, mail, log: (line) => logged.push(line) });
}

describe("one pass with a mail provider", () => {
  it("sends at most one email, the oldest stored fault's, and the next pass the next", async () => {
    const [older, newer] = [randomUUID(), randomUUID()];
    await stored(newer, 1);
    await stored(older, 5);
    const mail = new FakeOwnerMail();
    expect(await pass(mail)).toEqual({ cutOff: 0, listed: 0, sent: 1, refused: 0, unknown: 0 });
    expect(mail.asked).toEqual([ownerFaultEmail("deletion_stuck", older)]);
    expect(await stateOf(older)).toMatchObject({ state: "sent", refusal: null });
    expect((await stateOf(older))?.settledAt).toBeInstanceOf(Date);
    expect((await stateOf(older))?.claimedAt).toBeInstanceOf(Date);
    expect((await stateOf(newer))?.state).toBe("stored");
    await pass(mail);
    expect(mail.asked.map((email) => email.text.includes(newer))).toEqual([false, true]);
    // Nothing more to send: a third pass asks nothing.
    expect(await pass(mail)).toEqual({ cutOff: 0, listed: 0, sent: 0, refused: 0, unknown: 0 });
    expect(mail.asked).toHaveLength(2);
  });

  it("sends once for a name and its id, raised again and again, over many passes", async () => {
    const about = randomUUID();
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about });
    const mail = new FakeOwnerMail();
    for (let i = 0; i < 3; i += 1) {
      await pass(mail);
      await tellOwnerNow(database.db, { fault: "deletion_stuck", about });
    }
    expect(mail.asked).toHaveLength(1);
    expect(await all()).toHaveLength(1);
  });

  it("never sends again after an unknown outcome, and logs one fixed line", async () => {
    const about = randomUUID();
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about });
    const mail = new FakeOwnerMail();
    mail.answer = { kind: "unknown" };
    const logged: string[] = [];
    expect((await pass(mail, logged)).unknown).toBe(1);
    expect(await stateOf(about)).toMatchObject({ state: "unknown", refusal: null });
    expect(logged).toEqual([
      "owner: it is not known whether an alert email went out, and it is not sent again (deletion_stuck)",
    ]);
    mail.answer = { kind: "ok" };
    await pass(mail);
    await pass(mail);
    expect(mail.asked).toHaveLength(1);
  });

  it("stores a refusal with our word, and the fault that says so as listed in the same step, which is never emailed", async () => {
    const about = randomUUID();
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about });
    const mail = new FakeOwnerMail();
    mail.answer = { kind: "refuse", word: "mail_from_not_verified" };
    const logged: string[] = [];
    expect((await pass(mail, logged)).refused).toBe(1);
    const refused = await stateOf(about);
    expect(refused).toMatchObject({ state: "refused", refusal: "mail_from_not_verified" });
    const said = await stateOf(refused?.id ?? "", "owner_alerts_refused");
    expect(said).toMatchObject({ state: "listed", refusal: null });
    expect(logged).toEqual([
      "owner: the mail provider refused an alert email (mail_from_not_verified), so faults are in the stored list until it is fixed",
    ]);
    // Once the provider takes mail again, neither the refused fault nor its own is emailed.
    mail.answer = { kind: "ok" };
    await pass(mail);
    await pass(mail);
    expect(mail.asked).toHaveLength(1);
    expect(mail.sent).toEqual([]);
  });

  it("makes a claim a crash cut off unknown, with one fixed line, and never sends it", async () => {
    const about = randomUUID();
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about });
    // As a crash leaves it: claimed, the request perhaps made, no outcome recorded.
    await systemRun(database.db, (tx) =>
      tx
        .update(ownerFaults)
        .set({ state: "sending", claimedAt: sql`now() - interval '6 minutes'` })
        .where(eq(ownerFaults.about, about)),
    );
    const mail = new FakeOwnerMail();
    const logged: string[] = [];
    expect(await pass(mail, logged)).toEqual({
      cutOff: 1,
      listed: 0,
      sent: 0,
      refused: 0,
      unknown: 0,
    });
    expect(await stateOf(about)).toMatchObject({ state: "unknown" });
    expect(logged).toEqual([
      "owner: an alert email was cut off mid-send, so it is not known whether it went out, and it is not sent again (deletion_stuck)",
    ]);
    expect(mail.asked).toEqual([]);
  });

  it("leaves a claim still in its first minutes to the pass that made it", async () => {
    const about = randomUUID();
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about });
    await systemRun(database.db, (tx) =>
      tx
        .update(ownerFaults)
        .set({ state: "sending", claimedAt: sql`now() - interval '1 minute'` })
        .where(eq(ownerFaults.about, about)),
    );
    const mail = new FakeOwnerMail();
    await pass(mail);
    expect((await stateOf(about))?.state).toBe("sending");
    expect(mail.asked).toEqual([]);
  });

  it("records the outcome only on its own claim: a row settled meanwhile is not overwritten", async () => {
    const about = randomUUID();
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about });
    // A provider that takes the email while another server's pass has settled the row unknown.
    const mail = new FakeOwnerMail();
    const slow = {
      name: "slow",
      send: async (email: OwnerEmail) => {
        await systemRun(database.db, (tx) =>
          tx
            .update(ownerFaults)
            .set({ state: "unknown", settledAt: sql`now()` })
            .where(eq(ownerFaults.about, about)),
        );
        await mail.send(email);
      },
    };
    await sendOwnerFaults({ db: database.db, mail: slow, log: () => {} });
    expect((await stateOf(about))?.state).toBe("unknown");
  });

  it("claims each fault once when two servers' passes run side by side", async () => {
    // PGlite has one connection, so the two passes interleave rather than truly race; the claim's
    // SKIP LOCKED and its conditional update are proved under real concurrency only on a real
    // PostgreSQL server (npm run test:postgres).
    const [first, second] = [randomUUID(), randomUUID()];
    await stored(first, 3);
    await stored(second, 2);
    const one = new FakeOwnerMail();
    const two = new FakeOwnerMail();
    await Promise.all([pass(one), pass(two)]);
    const texts = [...one.asked, ...two.asked].map((email) => email.text);
    expect(texts).toHaveLength(2);
    expect(texts.filter((text) => text.includes(first))).toHaveLength(1);
    expect(texts.filter((text) => text.includes(second))).toHaveLength(1);
    expect(one.asked.length).toBeLessThanOrEqual(1);
    expect(two.asked.length).toBeLessThanOrEqual(1);
  });

  it("lists a stored row whose name is not on the list, and emails nothing for it", async () => {
    const about = randomUUID();
    await systemRun(database.db, (tx) =>
      tx.insert(ownerFaults).values({ fault: "taken_off_the_list", about }),
    );
    const mail = new FakeOwnerMail();
    await pass(mail);
    expect((await stateOf(about, "taken_off_the_list"))?.state).toBe("listed");
    expect(mail.asked).toEqual([]);
  });
});

describe("a pass with no mail provider", () => {
  it("puts every stored fault on the list with one fixed line each, and a provider set later sends nothing for them", async () => {
    const [one, two] = [randomUUID(), randomUUID()];
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about: one });
    await tellOwnerNow(database.db, { fault: "listings_budget_reached", about: "2026-12-01" });
    await tellOwnerNow(database.db, { fault: "dealer_confirmation_not_sent", about: two });
    const logged: string[] = [];
    expect(await pass(undefined, logged)).toEqual({
      cutOff: 0,
      listed: 3,
      sent: 0,
      refused: 0,
      unknown: 0,
    });
    expect((await all()).map((row) => row.state)).toEqual(["listed", "listed", "listed"]);
    expect(logged.sort()).toEqual(
      [
        "owner: a fault is in the stored list, and no email is sent because OWNER_ALERTS is off (dealer_confirmation_not_sent)",
        "owner: a fault is in the stored list, and no email is sent because OWNER_ALERTS is off (deletion_stuck)",
        "owner: a fault is in the stored list, and no email is sent because OWNER_ALERTS is off (listings_budget_reached)",
      ].sort(),
    );
    const mail = new FakeOwnerMail();
    await pass(mail);
    expect(mail.asked).toEqual([]);
    // A second pass with none logs nothing more.
    const again: string[] = [];
    await pass(undefined, again);
    expect(again).toEqual([]);
  });
});

describe("what the pass logs", () => {
  it("is fixed words, with at most the fault's name or our word for a refusal", async () => {
    const about = randomUUID();
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about });
    const mail = new FakeOwnerMail();
    mail.answer = { kind: "unknown" };
    const logged: string[] = [];
    await pass(mail, logged);
    expect(logged.join("\n")).not.toContain(about);
  });
});

describe("the pass in housekeeping", () => {
  const env = (values: Record<string, string>) =>
    ({ AMBARON_ENV: "test", ...values }) as NodeJS.ProcessEnv;

  it("emails through the stand-in with OWNER_ALERTS=stand-in, one fault a housekeeping", async () => {
    const app = createAmbaron(loadConfig(env({ OWNER_ALERTS: "stand-in" })), { database });
    const fake = app.fakeOwnerMail;
    expect(fake).toBeInstanceOf(FakeOwnerMail);
    const [one, two] = [randomUUID(), randomUUID()];
    await stored(one, 2);
    await stored(two, 1);
    await app.housekeeping();
    expect(fake?.sent).toEqual([ownerFaultEmail("deletion_stuck", one)]);
    await app.housekeeping();
    expect(fake?.sent.map((email) => email.text.includes(two))).toEqual([false, true]);
  });

  it("only lists faults with OWNER_ALERTS off, and has no stand-in", async () => {
    const app = createAmbaron(loadConfig(env({})), { database });
    expect(app.fakeOwnerMail).toBeUndefined();
    const about = randomUUID();
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about });
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await app.housekeeping();
    } finally {
      warned.mockRestore();
    }
    expect((await stateOf(about))?.state).toBe("listed");
  });

  it("sends through SES with the dealer channel off, to the owner's address, by the fetch it is given", async () => {
    const calls: { url: string; body: string }[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body) });
      return new Response(JSON.stringify({ MessageId: "0100abcdef-0000-0000-0000-000000000000" }), {
        status: 200,
      });
    }) as typeof globalThis.fetch;
    const config = loadConfig(
      env({
        OWNER_ALERTS: "ses",
        SES_REGION: "us-east-1",
        SES_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE00",
        SES_SECRET_ACCESS_KEY: "looks/like+a/secret/access/key/0000000000",
        OWNER_ALERTS_TO: "owner@example.org",
        OWNER_ALERTS_FROM: "owner@example.org",
      }),
    );
    expect(config.DEALER_EMAIL).toBe("off");
    const app = createAmbaron(config, { database, fetch });
    expect(app.fakeDealerEmail).toBeUndefined();
    const about = randomUUID();
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about });
    await app.housekeeping();
    const ses = calls.filter((call) => call.url.includes("amazonaws.com"));
    expect(ses.map((call) => call.url)).toEqual([
      "https://email.us-east-1.amazonaws.com/v2/email/outbound-emails",
    ]);
    expect(JSON.parse(ses[0]?.body ?? "{}").Destination).toEqual({
      ToAddresses: ["owner@example.org"],
    });
    expect((await stateOf(about))?.state).toBe("sent");
  });

  it("refuses the stand-in in production where it is wired, too", () => {
    const forced = {
      ...loadConfig(env({})),
      AMBARON_ENV: "production",
      OWNER_ALERTS: "stand-in",
      LINQ_API_KEY: "k",
      LINQ_WEBHOOK_SECRET: `whsec_${Buffer.alloc(32, 9).toString("base64")}`,
      LINQ_FROM_NUMBER: "+15550109999",
    } as Config;
    expect(() => createAmbaron(forced, { database })).toThrow(
      new SettingsError("production needs OWNER_ALERTS to be off or ses"),
    );
  });
});
