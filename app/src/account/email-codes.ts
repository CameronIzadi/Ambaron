// The six-digit codes mailed to prove an address (docs/account.md, "Signing in by email"): how a
// code is made and kept, the limits on asking for one, and the one statement that counts a try.
//
// Every function here takes the caller's owner-role transaction: src/account/service.ts opens it
// and calls them inside it, and nothing else reaches email_codes (test/architecture.test.ts). No customer
// id or account is on a row: a code is nobody's until it is typed in the browser that asked for it,
// which src/account/email-door.ts holds by a sealed cookie naming the row.
//
// What each number rests on (the research of 2026-12-01, in the design's Part 2):
// - six digits: WorkOS Magic Auth, Supabase, Vercel and ChatGPT send six; NIST SP 800-63B-4's
//   minimum for an out-of-band secret is six digits;
// - ten minutes: WorkOS's and Clerk's default, and NIST's limit for an out-of-band secret;
// - five tries: Auth0 allows three and NIST no more than a hundred failures; five lets a person
//   mistype twice over and keeps a guesser's chance at five in a million a code;
// - one mail a minute for an address: Supabase's 60 seconds per user (Clerk's is 30);
// - thirty requests in five minutes from one network address: Supabase's per-IP limit;
// - five mails an hour for an address: ours, from no vendor's page; it bounds how often one
//   address can be mailed by a stranger's requests, which the minute alone lets reach sixty;
// - the day's ceiling (BUYER_MAIL_DAILY_MAX, 1,000 to start) is a setting: AWS reviews an account
//   at 5% bounces, so a flood of mail to made-up addresses must not be able to spend it.

import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { and, count, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { lockKey } from "../db/queries.js";
import { type EmailCodeIntent, type EmailCodeMail, emailCodes } from "../db/schema.js";
import type { Vault } from "../secrets/vault.js";

const MINUTE_MS = 60_000;

/** How many digits a code has. */
export const EMAIL_CODE_DIGITS = 6;
/** How long a code works, counted from when it was asked for, in minutes and in milliseconds. */
export const EMAIL_CODE_LIFE_MINUTES = 10;
export const EMAIL_CODE_LIFE_MS = EMAIL_CODE_LIFE_MINUTES * MINUTE_MS;
/** Tries at one code, right or wrong. The fifth wrong one ends it. */
export const EMAIL_CODE_TRIES = 5;
/** One mail for an address in this long. */
export const EMAIL_CODE_WAIT_MS = MINUTE_MS;
/** Mails for one address in an hour. */
export const EMAIL_CODES_PER_HOUR = 5;
/** Requests from one network address, mailed or not, in EMAIL_CODES_FROM_ADDRESS_MS. */
export const EMAIL_CODES_FROM_ADDRESS = 30;
export const EMAIL_CODES_FROM_ADDRESS_MS = 5 * MINUTE_MS;
/**
 * How long a row is kept after it was made, used, ended or withheld: a day, so that the limits
 * count it and the day's ceiling sees every mail of the day (design, section 8, point 3).
 */
export const EMAIL_CODE_KEEP_MS = 24 * 60 * MINUTE_MS;

/** The key of the one lock every request for a code takes before the limits are counted. */
const ASK_LOCK = "ambaron email codes";

/** The keyed hash's purpose: a code's hash says nothing about any other hash the vault makes. */
const CODE_PURPOSE = "ambaron email code";

/** A code as typed may carry spaces (a mail client may show it spaced); nothing else is taken. */
const TYPED_CODE = /^[0-9]{6}$/;

/** A new code: six digits from the system's cryptographic source, zero-padded. */
export function newEmailCode(): string {
  return String(randomInt(0, 10 ** EMAIL_CODE_DIGITS)).padStart(EMAIL_CODE_DIGITS, "0");
}

/**
 * The code's keyed hash over its row's id: six digits are a million values, so a plain hash of
 * them would be read back by trying each. Bound to the row, so one row's hash says nothing of
 * another's with the same code.
 */
export function emailCodeHash(vault: Pick<Vault, "keyedHash">, id: string, code: string): string {
  return vault.keyedHash(CODE_PURPOSE, `${id}\u001f${code}`);
}

/** The code as typed with its spaces taken out, or undefined when it is not six digits. */
export function typedEmailCode(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 40) {
    return undefined;
  }
  const code = value.replace(/\s+/g, "");
  return TYPED_CODE.test(code) ? code : undefined;
}

/** What asking for a code stored: a code to mail, or a row whose mail was withheld by a limit. */
export type StoredEmailCode =
  | { kind: "mail"; id: string; code: string }
  | { kind: "withheld"; id: string; limit: EmailCodeLimit };

/** Which limit withheld a mail. For the one fixed log line; never shown to the visitor. */
export type EmailCodeLimit = "minute" | "hour" | "network" | "day";

/**
 * Stores a request for a code, in the caller's owner transaction, under the one lock of all
 * requests, so that two that arrive together are counted one after the other and cannot both slip
 * under a limit. In this order:
 * - a mail went to this address in the last minute, or five in the last hour: withheld;
 * - this network address asked thirty times in five minutes, mailed or not: withheld;
 * - BUYER_MAIL_DAILY_MAX mails went in the last day, to anyone: withheld.
 * A withheld row has no code and is stored all the same (`mail_status` "withheld"), so the limit
 * on the network address counts it; it ends no earlier code. Otherwise every live code of this
 * address is ended (only the latest counts) and the new one is stored at "sending", for the caller
 * to commit before the one request to the mail provider is made.
 */
export async function storeEmailCode(
  tx: Tx,
  input: {
    vault: Pick<Vault, "keyedHash">;
    email: string;
    intent: EmailCodeIntent;
    addressHash: string | undefined;
    dailyMax: number;
    now: Date;
  },
): Promise<StoredEmailCode> {
  const { now } = input;
  const key = input.email.toLowerCase();
  await lockKey(tx, ASK_LOCK);
  const mailed = ne(emailCodes.mailStatus, "withheld");
  const since = (ms: number) => gt(emailCodes.createdAt, new Date(now.getTime() - ms));
  const total = async (where: ReturnType<typeof and>) =>
    (await tx.select({ total: count() }).from(emailCodes).where(where))[0]?.total ?? 0;
  let limit: EmailCodeLimit | undefined;
  if ((await total(and(eq(emailCodes.emailKey, key), mailed, since(EMAIL_CODE_WAIT_MS)))) > 0) {
    limit = "minute";
  } else if (
    (await total(and(eq(emailCodes.emailKey, key), mailed, since(60 * MINUTE_MS)))) >=
    EMAIL_CODES_PER_HOUR
  ) {
    limit = "hour";
  } else if (
    input.addressHash !== undefined &&
    (await total(
      and(eq(emailCodes.addressHash, input.addressHash), since(EMAIL_CODES_FROM_ADDRESS_MS)),
    )) >= EMAIL_CODES_FROM_ADDRESS
  ) {
    limit = "network";
  } else if ((await total(and(mailed, since(EMAIL_CODE_KEEP_MS)))) >= input.dailyMax) {
    limit = "day";
  }
  const id = randomUUID();
  const row = {
    id,
    email: input.email,
    emailKey: key,
    intent: input.intent,
    expiresAt: new Date(now.getTime() + EMAIL_CODE_LIFE_MS),
    addressHash: input.addressHash ?? null,
    createdAt: now,
  };
  if (limit !== undefined) {
    await tx.insert(emailCodes).values({ ...row, codeHash: null, mailStatus: "withheld" });
    return { kind: "withheld", id, limit };
  }
  await tx
    .update(emailCodes)
    .set({ endedAt: now })
    .where(
      and(
        eq(emailCodes.emailKey, key),
        isNull(emailCodes.usedAt),
        isNull(emailCodes.endedAt),
        gt(emailCodes.expiresAt, now),
      ),
    );
  const code = newEmailCode();
  await tx.insert(emailCodes).values({
    ...row,
    codeHash: emailCodeHash(input.vault, id, code),
    mailStatus: "sending",
  });
  return { kind: "mail", id, code };
}

/**
 * Writes what became of a code's one mail, in the caller's owner transaction, only while the row
 * still says "sending": nothing is written twice, and a row left at "sending" stays an outcome
 * nobody knows. True when it was written.
 */
export async function recordEmailCodeMail(
  tx: Tx,
  input: { id: string; status: Exclude<EmailCodeMail, "sending" | "withheld">; ref?: string },
): Promise<boolean> {
  const written = await tx
    .update(emailCodes)
    .set({
      mailStatus: input.status,
      mailRef: input.status === "sent" ? (input.ref ?? null) : null,
    })
    .where(and(eq(emailCodes.id, input.id), eq(emailCodes.mailStatus, "sending")))
    .returning({ id: emailCodes.id });
  return written.length > 0;
}

/** Whether a row is a code that can still be typed: not used, not ended, not expired, a code. */
export async function emailCodeIsLive(tx: Tx, input: { id: string; now: Date }): Promise<boolean> {
  const [row] = await tx
    .select({ id: emailCodes.id })
    .from(emailCodes)
    .where(and(eq(emailCodes.id, input.id), ...liveCode(input.now)))
    .limit(1);
  return row !== undefined;
}

/**
 * Whether a request is still open for the code page: not used, not ended and not expired, with or
 * without a code. A request whose mail a limit withheld is open exactly as one that was mailed, so
 * the page that follows it says nothing of the limit: a code typed there is simply over.
 */
export async function emailRequestIsOpen(
  tx: Tx,
  input: { id: string; now: Date },
): Promise<boolean> {
  const [row] = await tx
    .select({ id: emailCodes.id })
    .from(emailCodes)
    .where(
      and(
        eq(emailCodes.id, input.id),
        isNull(emailCodes.usedAt),
        isNull(emailCodes.endedAt),
        gt(emailCodes.expiresAt, input.now),
      ),
    )
    .limit(1);
  return row !== undefined;
}

function liveCode(now: Date) {
  return [
    isNull(emailCodes.usedAt),
    isNull(emailCodes.endedAt),
    gt(emailCodes.expiresAt, now),
    sql`${emailCodes.codeHash} is not null`,
  ];
}

/** What one try at a code came to. `email` and `intent` are the row's, for the right one. */
export type EmailCodeTry =
  | { kind: "right"; email: string; intent: EmailCodeIntent }
  | { kind: "wrong" }
  | { kind: "over" };

/**
 * One try at the code of one row, in the caller's owner transaction. The try is counted in the
 * same statement that finds the row live and under five tries (`attempts < 5` in its WHERE, `+ 1`
 * in its SET), which also locks the row, so tries made at once take turns and cannot be raced past
 * the fifth. Only then is the typed code compared with the stored keyed hash, in constant time.
 * Right: the row is marked used in this same transaction, and the caller does what it proves
 * before committing, so a code's use and its sign-in happen together or not at all. Wrong: the
 * count stays; the fifth wrong try ends the code ("over"). A row that is used, ended, expired,
 * withheld, past its tries or not there is "over" and changes nothing. A value that is not six
 * digits is a wrong try.
 */
export async function tryEmailCode(
  tx: Tx,
  input: { vault: Pick<Vault, "keyedHash">; id: string; typed: unknown; now: Date },
): Promise<EmailCodeTry> {
  const { id, now } = input;
  const [row] = await tx
    .update(emailCodes)
    .set({ attempts: sql`${emailCodes.attempts} + 1` })
    .where(and(eq(emailCodes.id, id), ...liveCode(now), lt(emailCodes.attempts, EMAIL_CODE_TRIES)))
    .returning({
      codeHash: emailCodes.codeHash,
      attempts: emailCodes.attempts,
      email: emailCodes.email,
      intent: emailCodes.intent,
    });
  if (!row || row.codeHash === null) {
    return { kind: "over" };
  }
  const code = typedEmailCode(input.typed);
  const given = Buffer.from(emailCodeHash(input.vault, id, code ?? "not a code"), "hex");
  const stored = Buffer.from(row.codeHash, "hex");
  if (code !== undefined && given.length === stored.length && timingSafeEqual(given, stored)) {
    await tx.update(emailCodes).set({ usedAt: now }).where(eq(emailCodes.id, id));
    return { kind: "right", email: row.email, intent: row.intent };
  }
  if (row.attempts >= EMAIL_CODE_TRIES) {
    await tx.update(emailCodes).set({ endedAt: now }).where(eq(emailCodes.id, id));
    return { kind: "over" };
  }
  return { kind: "wrong" };
}

/** Removes every row made more than a day ago: housekeeping, in the caller's owner transaction. */
export async function sweepEmailCodes(tx: Tx, now: Date): Promise<void> {
  await tx
    .delete(emailCodes)
    .where(lt(emailCodes.createdAt, new Date(now.getTime() - EMAIL_CODE_KEEP_MS)));
}

/**
 * Removes every row for these addresses, compared in lower case: a buyer's deletion, for the
 * addresses of their account and their card (removeAccountRows in src/account/service.ts).
 */
export async function deleteEmailCodesFor(tx: Tx, emails: readonly string[]): Promise<void> {
  const keys = [...new Set(emails.map((email) => email.toLowerCase()))];
  if (keys.length > 0) {
    await tx.delete(emailCodes).where(inArray(emailCodes.emailKey, keys));
  }
}
