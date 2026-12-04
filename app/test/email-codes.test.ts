// The codes mailed to prove an address (docs/account.md, "Signing in by email"), at the level of
// their table and their rules: how a code is made and kept, the one statement that counts a try,
// the limits on asking, and what the database refuses. The way through the door, the cookie and
// the mail are test/account-email.test.ts.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  deleteEmailCodesFor,
  EMAIL_CODE_KEEP_MS,
  EMAIL_CODE_LIFE_MS,
  EMAIL_CODE_TRIES,
  EMAIL_CODES_FROM_ADDRESS,
  EMAIL_CODES_PER_HOUR,
  emailCodeHash,
  emailCodeIsLive,
  newEmailCode,
  recordEmailCodeMail,
  type StoredEmailCode,
  storeEmailCode,
  sweepEmailCodes,
  tryEmailCode,
  typedEmailCode,
} from "../src/account/email-codes.js";
import type { Database } from "../src/db/client.js";
import { type EmailCodeIntent, emailCodes } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { Vault } from "../src/secrets/vault.js";
import { freshDatabase, refusal } from "./helpers.js";

let database: Database;
const vault = Vault.ephemeral();
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const MINUTE = 60_000;
let start = new Date("2026-12-04T12:00:00.000Z").getTime();
/** A moment no other test uses, a day apart, so the limits of one test never see another's rows. */
function freshMoment(): Date {
  start += 3 * EMAIL_CODE_KEEP_MS;
  return new Date(start);
}
let addresses = 0;
function freshEmail(): string {
  addresses += 1;
  return `Person.${addresses}@example.com`;
}
const hash = (value: string) => vault.keyedHash("test network address", value);

async function ask(input: {
  email: string;
  now: Date;
  intent?: EmailCodeIntent;
  addressHash?: string;
  dailyMax?: number;
}): Promise<StoredEmailCode> {
  return systemRun(database.db, (tx) =>
    storeEmailCode(tx, {
      vault,
      email: input.email,
      intent: input.intent ?? "signin",
      addressHash: input.addressHash,
      dailyMax: input.dailyMax ?? 1000,
      now: input.now,
    }),
  );
}

async function attempt(id: string, typed: unknown, now: Date) {
  return systemRun(database.db, (tx) => tryEmailCode(tx, { vault, id, typed, now }));
}

async function rowOf(id: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(emailCodes).where(eq(emailCodes.id, id)),
  );
  return row;
}

function mailed(stored: StoredEmailCode): { id: string; code: string } {
  if (stored.kind !== "mail") {
    throw new Error(`expected a code to mail, not ${stored.kind}`);
  }
  return stored;
}

const wrongOf = (code: string) => (code === "000000" ? "000001" : "000000");

describe("a code", () => {
  it("is six digits, from the whole range", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i += 1) {
      const code = newEmailCode();
      expect(code).toMatch(/^[0-9]{6}$/);
      seen.add(code);
    }
    // Two thousand draws from a million values: nearly all different, and short ones padded.
    expect(seen.size).toBeGreaterThan(1990);
  });

  it("is kept only as a keyed hash over its row's id", async () => {
    const now = freshMoment();
    const { id, code } = mailed(await ask({ email: freshEmail(), now }));
    const row = await rowOf(id);
    expect(row?.codeHash).toBe(emailCodeHash(vault, id, code));
    expect(row?.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(code);
    // The same code on another row has another hash.
    expect(emailCodeHash(vault, randomUUID(), code)).not.toBe(row?.codeHash);
    expect(row).toMatchObject({
      mailStatus: "sending",
      attempts: 0,
      usedAt: null,
      endedAt: null,
      expiresAt: new Date(now.getTime() + EMAIL_CODE_LIFE_MS),
    });
  });

  it("is read as typed with its spaces taken out, and nothing else", () => {
    expect(typedEmailCode("123456")).toBe("123456");
    expect(typedEmailCode(" 123 456 ")).toBe("123456");
    for (const value of ["12345", "1234567", "12345a", "", undefined, 123456, "１２３４５６"]) {
      expect(typedEmailCode(value)).toBeUndefined();
    }
  });

  it("works once", async () => {
    const now = freshMoment();
    const email = freshEmail();
    const { id, code } = mailed(await ask({ email, now }));
    expect(await attempt(id, code, now)).toEqual({ kind: "right", email, intent: "signin" });
    expect(await attempt(id, code, now)).toEqual({ kind: "over" });
    expect((await rowOf(id))?.usedAt).toEqual(now);
  });

  it("works for ten minutes and not a moment after", async () => {
    const now = freshMoment();
    const first = mailed(await ask({ email: freshEmail(), now }));
    const late = new Date(now.getTime() + EMAIL_CODE_LIFE_MS);
    expect(await attempt(first.id, first.code, late)).toEqual({ kind: "over" });
    const second = mailed(await ask({ email: freshEmail(), now }));
    const inTime = new Date(now.getTime() + EMAIL_CODE_LIFE_MS - 1);
    expect((await attempt(second.id, second.code, inTime)).kind).toBe("right");
  });

  it("counts every try, and five wrong ones end it: a sixth, right, opens nothing", async () => {
    const now = freshMoment();
    const { id, code } = mailed(await ask({ email: freshEmail(), now }));
    const wrong = wrongOf(code);
    for (let i = 1; i < EMAIL_CODE_TRIES; i += 1) {
      expect(await attempt(id, wrong, now)).toEqual({ kind: "wrong" });
      expect((await rowOf(id))?.attempts).toBe(i);
    }
    expect(await attempt(id, wrong, now)).toEqual({ kind: "over" });
    const ended = await rowOf(id);
    expect(ended).toMatchObject({ attempts: EMAIL_CODE_TRIES, endedAt: now, usedAt: null });
    expect(await attempt(id, code, now)).toEqual({ kind: "over" });
    expect((await rowOf(id))?.attempts).toBe(EMAIL_CODE_TRIES);
  });

  it("takes the right one on its fifth try, after four wrong", async () => {
    const now = freshMoment();
    const { id, code } = mailed(await ask({ email: freshEmail(), now }));
    for (let i = 1; i < EMAIL_CODE_TRIES; i += 1) {
      await attempt(id, wrongOf(code), now);
    }
    expect((await attempt(id, code, now)).kind).toBe("right");
  });

  it("counts a value that is not six digits as a wrong try", async () => {
    const now = freshMoment();
    const { id } = mailed(await ask({ email: freshEmail(), now }));
    expect(await attempt(id, "abc", now)).toEqual({ kind: "wrong" });
    expect(await attempt(id, undefined, now)).toEqual({ kind: "wrong" });
    expect((await rowOf(id))?.attempts).toBe(2);
  });

  it("cannot be raced past its tries: five wrong tries at once and a right one leave it ended", async () => {
    const now = freshMoment();
    const { id, code } = mailed(await ask({ email: freshEmail(), now }));
    const tries = await Promise.all(
      Array.from({ length: EMAIL_CODE_TRIES + 3 }, () => attempt(id, wrongOf(code), now)),
    );
    expect(tries.filter((t) => t.kind === "wrong")).toHaveLength(EMAIL_CODE_TRIES - 1);
    expect((await rowOf(id))?.attempts).toBe(EMAIL_CODE_TRIES);
    expect(await attempt(id, code, now)).toEqual({ kind: "over" });
  });

  it("is ended by a newer code for the same address, in any case, and the newer one works", async () => {
    const now = freshMoment();
    const email = freshEmail();
    const older = mailed(await ask({ email, now }));
    const later = new Date(now.getTime() + 2 * MINUTE);
    const newer = mailed(
      await ask({ email: email.toUpperCase().replace("EXAMPLE.COM", "example.com"), now: later }),
    );
    expect((await rowOf(older.id))?.endedAt).toEqual(later);
    expect(await attempt(older.id, older.code, later)).toEqual({ kind: "over" });
    expect((await attempt(newer.id, newer.code, later)).kind).toBe("right");
    // The older row is kept, ended, for the limits.
    expect(await rowOf(older.id)).toBeDefined();
  });

  it("is not ended by a code for another address", async () => {
    const now = freshMoment();
    const one = mailed(await ask({ email: freshEmail(), now }));
    mailed(await ask({ email: freshEmail(), now }));
    expect((await attempt(one.id, one.code, now)).kind).toBe("right");
  });

  it("names whether it can still be typed", async () => {
    const now = freshMoment();
    const { id, code } = mailed(await ask({ email: freshEmail(), now }));
    const live = () => systemRun(database.db, (tx) => emailCodeIsLive(tx, { id, now }));
    expect(await live()).toBe(true);
    await attempt(id, code, now);
    expect(await live()).toBe(false);
  });
});

describe("the limits on asking", () => {
  it("mails one code a minute for an address; past it the row is withheld, has no code and ends nothing", async () => {
    const now = freshMoment();
    const email = freshEmail();
    const first = mailed(await ask({ email, now }));
    const again = await ask({ email: email.toLowerCase(), now: new Date(now.getTime() + 59_000) });
    expect(again).toMatchObject({ kind: "withheld", limit: "minute" });
    const row = await rowOf(again.id);
    expect(row).toMatchObject({ mailStatus: "withheld", codeHash: null });
    // The earlier code still works: a withheld request is not a newer code.
    expect((await attempt(first.id, first.code, now)).kind).toBe("right");
    expect((await ask({ email, now: new Date(now.getTime() + MINUTE) })).kind).toBe("mail");
  });

  it("mails five codes an hour for an address", async () => {
    let now = freshMoment();
    const email = freshEmail();
    for (let i = 0; i < EMAIL_CODES_PER_HOUR; i += 1) {
      expect((await ask({ email, now })).kind).toBe("mail");
      now = new Date(now.getTime() + 2 * MINUTE);
    }
    expect(await ask({ email, now })).toMatchObject({ kind: "withheld", limit: "hour" });
    // An hour after the first, there is room again.
    const later = new Date(now.getTime() + 52 * MINUTE);
    expect((await ask({ email, now: later })).kind).toBe("mail");
  });

  it("takes thirty requests in five minutes from one network address, mailed or not", async () => {
    const now = freshMoment();
    const from = hash(`198.51.100.${addresses}`);
    const kinds: string[] = [];
    for (let i = 0; i < EMAIL_CODES_FROM_ADDRESS; i += 1) {
      kinds.push((await ask({ email: freshEmail(), now, addressHash: from })).kind);
    }
    expect(kinds.every((kind) => kind === "mail")).toBe(true);
    expect(await ask({ email: freshEmail(), now, addressHash: from })).toMatchObject({
      kind: "withheld",
      limit: "network",
    });
    // A withheld request counts too: the address stays held while it keeps asking.
    const later = new Date(now.getTime() + 4 * MINUTE);
    expect((await ask({ email: freshEmail(), now: later, addressHash: from })).kind).toBe(
      "withheld",
    );
    // Another network address is not held.
    expect((await ask({ email: freshEmail(), now, addressHash: hash("other") })).kind).toBe("mail");
  });

  it("mails at most the day's ceiling, to anyone", async () => {
    const now = freshMoment();
    for (let i = 0; i < 3; i += 1) {
      expect((await ask({ email: freshEmail(), now, dailyMax: 3 })).kind).toBe("mail");
    }
    expect(await ask({ email: freshEmail(), now, dailyMax: 3 })).toMatchObject({
      kind: "withheld",
      limit: "day",
    });
    const nextDay = new Date(now.getTime() + EMAIL_CODE_KEEP_MS + 1);
    expect((await ask({ email: freshEmail(), now: nextDay, dailyMax: 3 })).kind).toBe("mail");
  });

  it("counts two requests that arrive together one after the other", async () => {
    const now = freshMoment();
    const email = freshEmail();
    const both = await Promise.all([ask({ email, now }), ask({ email, now })]);
    expect(both.map((stored) => stored.kind).sort()).toEqual(["mail", "withheld"]);
  });
});

describe("the mail's outcome", () => {
  it("is written once, over sending only, and the provider's id only for a sent one", async () => {
    const now = freshMoment();
    const { id } = mailed(await ask({ email: freshEmail(), now }));
    await systemRun(database.db, (tx) =>
      recordEmailCodeMail(tx, { id, status: "sent", ref: "m-1" }),
    );
    expect(await rowOf(id)).toMatchObject({ mailStatus: "sent", mailRef: "m-1" });
    await systemRun(database.db, (tx) => recordEmailCodeMail(tx, { id, status: "failed" }));
    expect(await rowOf(id)).toMatchObject({ mailStatus: "sent", mailRef: "m-1" });
    const other = mailed(await ask({ email: freshEmail(), now }));
    await systemRun(database.db, (tx) =>
      recordEmailCodeMail(tx, { id: other.id, status: "unknown", ref: "ignored" }),
    );
    expect(await rowOf(other.id)).toMatchObject({ mailStatus: "unknown", mailRef: null });
  });
});

describe("housekeeping and a buyer's deletion", () => {
  it("removes a row a day after it was made, and none before", async () => {
    const now = freshMoment();
    const { id } = mailed(await ask({ email: freshEmail(), now }));
    await systemRun(database.db, (tx) =>
      sweepEmailCodes(tx, new Date(now.getTime() + EMAIL_CODE_KEEP_MS)),
    );
    expect(await rowOf(id)).toBeDefined();
    await systemRun(database.db, (tx) =>
      sweepEmailCodes(tx, new Date(now.getTime() + EMAIL_CODE_KEEP_MS + 1)),
    );
    expect(await rowOf(id)).toBeUndefined();
  });

  it("removes every row of the addresses named, in any case, and no other", async () => {
    const now = freshMoment();
    const email = freshEmail();
    const one = mailed(await ask({ email, now }));
    const withheld = await ask({ email, now });
    const other = mailed(await ask({ email: freshEmail(), now }));
    await systemRun(database.db, (tx) => deleteEmailCodesFor(tx, [email.toUpperCase()]));
    expect(await rowOf(one.id)).toBeUndefined();
    expect(await rowOf(withheld.id)).toBeUndefined();
    expect(await rowOf(other.id)).toBeDefined();
  });
});

describe("what the database refuses", () => {
  const base = (now: Date) => ({
    id: randomUUID(),
    email: "a@example.com",
    emailKey: "a@example.com",
    codeHash: "a".repeat(64),
    intent: "signin" as const,
    expiresAt: new Date(now.getTime() + EMAIL_CODE_LIFE_MS),
    mailStatus: "sending" as const,
    createdAt: now,
  });
  const insert = (value: typeof emailCodes.$inferInsert) =>
    systemRun(database.db, (tx) => tx.insert(emailCodes).values(value));

  it("takes a row as code writes it", async () => {
    await insert(base(freshMoment()));
  });

  it("refuses a key that is not the address in lower case, an intent or a status off the list", async () => {
    const now = freshMoment();
    for (const change of [
      { emailKey: "A@example.com" },
      { intent: "connect" as never },
      { mailStatus: "queued" as never },
      { codeHash: null },
      { codeHash: "not hex" },
      { mailStatus: "withheld" as const },
      { attempts: 6 },
      { mailRef: "m-1" },
      { addressHash: "short" },
      { expiresAt: now },
    ]) {
      expect(await refusal(insert({ ...base(now), ...change })), JSON.stringify(change)).toContain(
        "email_codes_values_check",
      );
    }
  });
});
