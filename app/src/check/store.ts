// The free check's rows (docs/check.md): the limits' counts, the results, the share token, the
// presses of "get me other quotes" and the kept line items. This is the one file that reaches the
// check's four tables, always as the owner role: the run role has no right on any of them, which
// is why the file is on the short list in test/architecture.test.ts. Nothing here reads a picture:
// the pictures are never stored (rule 22).

import { randomBytes } from "node:crypto";
import { and, count, eq, gt, isNotNull, lt, sql, sum } from "drizzle-orm";
import type { CheckSettings } from "../config.js";
import type { Db } from "../db/client.js";
import { lockKey } from "../db/queries.js";
import { checkAttempts, checkDemand, checkLinesKept, checks } from "../db/schema/check.js";
import { systemRun } from "../db/scope.js";
import type {
  CarQuoteReading,
  CheckKind,
  DocumentType,
  Finding,
  MoneyField,
  RepairReading,
} from "./types.js";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** The start of the UTC day an instant falls in: the only time kept beside analytics rows. */
export function startOfUtcDay(at: Date): Date {
  return new Date(Math.floor(at.getTime() / DAY_MS) * DAY_MS);
}

/** Attempts are kept this long, longer than the longest window a limit reads. */
export const ATTEMPTS_KEEP_MS = 2 * DAY_MS;

/**
 * The limits' own lock, so that the counts and the new attempt are one reading: two requests at
 * once cannot both see room for one more.
 */
const CHECK_LIMITS_LOCK = "ambaron check limits";

/** The settings the store reads. */
export type CheckStoreSettings = Pick<
  CheckSettings,
  | "CHECK_PER_ADDRESS_10MIN"
  | "CHECK_PER_ADDRESS_DAY"
  | "CHECK_DAILY_MAX"
  | "CHECK_DAILY_SPEND_MICROS"
  | "CHECK_KEEP_DAYS"
  | "CHECK_LINES_KEEP_DAYS"
>;

/** Why a read was not begun. The visitor reads one fixed sentence for each (wording.ts). */
export type LimitReached = "address" | "everyone";

/** What a read came to, as an attempt records it. */
export type AttemptOutcome = "read" | "not_a_document" | "refused" | "failed";

/**
 * Records one read before the model is asked, or answers which limit holds. The counts are of the
 * last ten minutes and 24 hours, by the address's keyed hash and in all, and the spend of the last
 * 24 hours. A read that then fails still counts: retrying with junk does not get around a limit.
 */
export async function beginAttempt(
  db: Db,
  input: { addressHash: string | undefined; now: Date; settings: CheckStoreSettings },
): Promise<{ ok: true; attemptId: string } | { ok: false; reached: LimitReached }> {
  const { addressHash, now, settings } = input;
  return systemRun(db, async (tx) => {
    await lockKey(tx, CHECK_LIMITS_LOCK);
    const dayAgo = new Date(now.getTime() - DAY_MS);
    const [all] = await tx
      .select({ total: count(), spent: sum(checkAttempts.costMicros) })
      .from(checkAttempts)
      .where(gt(checkAttempts.createdAt, dayAgo));
    if (
      (all?.total ?? 0) >= settings.CHECK_DAILY_MAX ||
      Number(all?.spent ?? 0) + READ_RESERVE_MICROS > settings.CHECK_DAILY_SPEND_MICROS
    ) {
      return { ok: false, reached: "everyone" } as const;
    }
    if (addressHash !== undefined) {
      const tenAgo = new Date(now.getTime() - 10 * MINUTE_MS);
      const [own] = await tx
        .select({
          day: count(),
          recent: sql<number>`count(*) filter (where ${checkAttempts.createdAt} > ${tenAgo})`,
        })
        .from(checkAttempts)
        .where(
          and(eq(checkAttempts.addressHash, addressHash), gt(checkAttempts.createdAt, dayAgo)),
        );
      if (
        (own?.day ?? 0) >= settings.CHECK_PER_ADDRESS_DAY ||
        Number(own?.recent ?? 0) >= settings.CHECK_PER_ADDRESS_10MIN
      ) {
        return { ok: false, reached: "address" } as const;
      }
    }
    const [row] = await tx
      .insert(checkAttempts)
      .values({ addressHash: addressHash ?? null, createdAt: now, costMicros: READ_RESERVE_MICROS })
      .returning({ id: checkAttempts.id });
    if (!row) {
      throw new Error("the attempt was not stored");
    }
    return { ok: true, attemptId: row.id } as const;
  });
}

/**
 * What one read is held to cost until it is settled: more than a read of six pictures has been
 * priced at. It is written on the attempt when it begins, under the limits' lock, so reads in
 * flight count against the day's spend, and it stays when what a read cost is not known.
 */
export const READ_RESERVE_MICROS = 250_000;

/** Writes what a read came to and what it cost, once; an unknown cost keeps the reserve. */
export async function settleAttempt(
  db: Db,
  input: { attemptId: string; outcome: AttemptOutcome; costMicros: number | null },
): Promise<void> {
  const costMicros =
    input.costMicros === null ? undefined : Math.max(0, Math.round(input.costMicros));
  await systemRun(db, (tx) =>
    tx
      .update(checkAttempts)
      .set(
        costMicros === undefined
          ? { outcome: input.outcome }
          : { outcome: input.outcome, costMicros },
      )
      .where(and(eq(checkAttempts.id, input.attemptId), sql`${checkAttempts.outcome} is null`)),
  );
}

/** A finished check, as stored and as its pages are drawn from. */
export type CheckResult =
  | {
      kind: "car_quote";
      documentType: DocumentType;
      reading: CarQuoteReading;
      findings: readonly Finding[];
      checkedAt: string;
    }
  | {
      kind: "repair";
      documentType: DocumentType;
      reading: RepairReading;
      findings: readonly Finding[];
      checkedAt: string;
    };

export interface StoredCheck {
  id: string;
  result: CheckResult;
  state: string | null;
  shareToken: string | null;
  createdAt: Date;
  expiresAt: Date;
}

/** Two capital letters, or null. */
function stateOrNull(value: string | null | undefined): string | null {
  return value !== null && value !== undefined && /^[A-Z]{2}$/.test(value) ? value : null;
}

/** The business's state of a reading, as read and only when it is two letters. */
export function businessState(result: CheckResult): string | null {
  const business = result.kind === "car_quote" ? result.reading.dealer : result.reading.shop;
  return stateOrNull(business.state.state === "read" ? business.state.value?.toUpperCase() : null);
}

/**
 * Stores a finished check and, in the same transaction, its line items for improving the checks
 * (the lead's decision of 2026-12-06: kept by default, said on the page and in the privacy draft).
 * The reading given is the cleaned one: nothing of a person, the VIN already cut to eleven.
 */
export async function saveCheck(
  db: Db,
  input: { result: CheckResult; now: Date; settings: Pick<CheckStoreSettings, "CHECK_KEEP_DAYS"> },
): Promise<StoredCheck> {
  const { result, now } = input;
  const state = businessState(result);
  const expiresAt = new Date(now.getTime() + input.settings.CHECK_KEEP_DAYS * DAY_MS);
  return systemRun(db, async (tx) => {
    const [row] = await tx
      .insert(checks)
      .values({
        kind: result.kind,
        documentType: result.documentType,
        state,
        result,
        createdAt: now,
        expiresAt,
      })
      .returning({ id: checks.id });
    if (!row) {
      throw new Error("the check was not stored");
    }
    const kept = keptOf(result);
    // Kept at the day's start, so a kept row cannot be joined to its result by the time.
    await tx.insert(checkLinesKept).values({ ...kept, state, createdAt: startOfUtcDay(now) });
    return { id: row.id, result, state, shareToken: null, createdAt: now, expiresAt };
  });
}

/** A check by its private id, while it lives. */
export async function checkById(db: Db, id: string, now: Date): Promise<StoredCheck | undefined> {
  if (!isUuid(id)) {
    return undefined;
  }
  return systemRun(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(checks)
      .where(and(eq(checks.id, id), gt(checks.expiresAt, now)));
    return row ? stored(row) : undefined;
  });
}

/** A check by its share token, while it lives. */
export async function checkByShareToken(
  db: Db,
  token: string,
  now: Date,
): Promise<StoredCheck | undefined> {
  if (!SHARE_TOKEN.test(token)) {
    return undefined;
  }
  return systemRun(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(checks)
      .where(and(eq(checks.shareToken, token), gt(checks.expiresAt, now)));
    return row ? stored(row) : undefined;
  });
}

/** 32 random bytes in base64url: 43 characters, as the CHECK on checks.share_token holds it. */
const SHARE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * The check's share token, made by the visitor's press, or the one an earlier press made. A
 * check that has expired or does not exist has none.
 */
export async function shareCheck(db: Db, id: string, now: Date): Promise<string | undefined> {
  if (!isUuid(id)) {
    return undefined;
  }
  return systemRun(db, async (tx) => {
    const token = randomBytes(32).toString("base64url");
    await tx
      .update(checks)
      .set({ shareToken: token, sharedAt: now })
      .where(and(eq(checks.id, id), gt(checks.expiresAt, now), sql`${checks.shareToken} is null`));
    const [row] = await tx
      .select({ shareToken: checks.shareToken })
      .from(checks)
      .where(and(eq(checks.id, id), gt(checks.expiresAt, now)));
    return row?.shareToken ?? undefined;
  });
}

/** The band a total is kept in for the demand's count: whole $100s, rounded down. */
export const TOTAL_BAND_CENTS = 10_000;

/**
 * Records one press of "get me other quotes" on a live check: its kind, state and total band, and
 * nothing of the visitor. Every press is a row: a count of presses, not of people.
 */
export async function recordDemand(db: Db, id: string, now: Date): Promise<boolean> {
  const check = await checkById(db, id, now);
  if (!check) {
    return false;
  }
  const total = check.result.reading.total;
  const totalBandCents =
    total.state === "read" && total.amountCents !== null && total.amountCents >= 0
      ? Math.floor(total.amountCents / TOTAL_BAND_CENTS) * TOTAL_BAND_CENTS
      : null;
  await systemRun(db, (tx) =>
    tx.insert(checkDemand).values({
      // No check is named and the time is the day's start, so a press is never tied to a result.
      checkId: null,
      kind: check.result.kind,
      state: check.state,
      totalBandCents,
      createdAt: startOfUtcDay(now),
    }),
  );
  return true;
}

/** Deletes what has outlived its time: results, old attempts and kept lines. For housekeeping. */
export async function sweepChecks(
  db: Db,
  now: Date,
  settings: Pick<CheckStoreSettings, "CHECK_LINES_KEEP_DAYS">,
): Promise<{ checks: number; attempts: number; lines: number }> {
  return systemRun(db, async (tx) => {
    const gone = await tx
      .delete(checks)
      .where(lt(checks.expiresAt, now))
      .returning({ id: checks.id });
    const attempts = await tx
      .delete(checkAttempts)
      .where(lt(checkAttempts.createdAt, new Date(now.getTime() - ATTEMPTS_KEEP_MS)))
      .returning({ id: checkAttempts.id });
    const lines = await tx
      .delete(checkLinesKept)
      .where(
        lt(
          checkLinesKept.createdAt,
          new Date(now.getTime() - settings.CHECK_LINES_KEEP_DAYS * DAY_MS),
        ),
      )
      .returning({ id: checkLinesKept.id });
    return { checks: gone.length, attempts: attempts.length, lines: lines.length };
  });
}

/** How many presses of "get me other quotes" there have been, by kind. For the owner's counts. */
export async function demandCounts(db: Db): Promise<Record<CheckKind, number>> {
  return systemRun(db, async (tx) => {
    const rows = await tx
      .select({ kind: checkDemand.kind, total: count() })
      .from(checkDemand)
      .where(isNotNull(checkDemand.kind))
      .groupBy(checkDemand.kind);
    const counts: Record<CheckKind, number> = { car_quote: 0, repair: 0 };
    for (const row of rows) {
      if (row.kind === "car_quote" || row.kind === "repair") {
        counts[row.kind] = row.total;
      }
    }
    return counts;
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isUuid(value: string): boolean {
  return UUID.test(value);
}

function stored(row: typeof checks.$inferSelect): StoredCheck {
  return {
    id: row.id,
    result: row.result as CheckResult,
    state: row.state,
    shareToken: row.shareToken,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

/** One line kept to improve the checks: its section, category, label and amount, and nothing else. */
export interface KeptLine {
  section: string;
  category: string | null;
  label: string | null;
  amountCents: number;
}

function keptLine(
  section: string,
  field: MoneyField,
  category: string | null = null,
): KeptLine | undefined {
  if (field.state !== "read" || field.amountCents === null) {
    return undefined;
  }
  return { section, category, label: field.label, amountCents: field.amountCents };
}

/** The year as a number, when the text read is a plausible four-digit year. */
function yearOf(value: string | null): number | null {
  if (value === null || !/^\d{4}$/.test(value)) {
    return null;
  }
  const year = Number(value);
  return year >= 1900 && year <= 2100 ? year : null;
}

/** The row of line items a result keeps: the vehicle in brief and every line that was read. */
export function keptOf(result: CheckResult): Omit<typeof checkLinesKept.$inferInsert, "state"> {
  const { reading } = result;
  const text = (field: { state: string; value: string | null }) =>
    field.state === "read" ? field.value : null;
  const vin = text(reading.vehicle.vin);
  const lines: (KeptLine | undefined)[] = [];
  if (result.kind === "car_quote") {
    const quote = result.reading;
    for (const line of quote.price) lines.push(keptLine("price", line, line.category));
    for (const line of quote.fees) lines.push(keptLine("fee", line, line.category));
    for (const line of quote.addOns) lines.push(keptLine("add_on", line, line.category));
    for (const line of quote.government) lines.push(keptLine("government", line, line.category));
    lines.push(keptLine("trade_in", quote.tradeIn.allowance, "allowance"));
    lines.push(keptLine("trade_in", quote.tradeIn.payoff, "payoff"));
    lines.push(keptLine("total", quote.total, "total"));
    lines.push(keptLine("finance", quote.finance.amountFinanced, "amount_financed"));
    lines.push(keptLine("finance", quote.finance.monthlyPayment, "monthly_payment"));
  } else {
    const repair = result.reading;
    for (const part of repair.parts) lines.push(keptLine("part", part.lineTotal, null));
    for (const labour of repair.labour) {
      lines.push(keptLine("labour", labour.lineTotal, null));
      lines.push(keptLine("labour_rate", labour.rate, null));
    }
    for (const fee of repair.fees) lines.push(keptLine("fee", fee, fee.category));
    for (const tax of repair.taxes) lines.push(keptLine("tax", tax, tax.category));
    lines.push(keptLine("total", repair.total, "total"));
  }
  return {
    kind: result.kind,
    vehicleYear: yearOf(text(reading.vehicle.year)),
    vehicleMake: text(reading.vehicle.make),
    vehicleModel: text(reading.vehicle.model),
    vehicleCondition: reading.vehicle.condition,
    vinPrefix: vin === null ? null : vin.slice(0, 11) || null,
    lines: lines.filter((line): line is KeptLine => line !== undefined),
  };
}
