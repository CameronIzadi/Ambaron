// The scheduled check of buyers' searches (docs/searches.md, "The check"). It is code alone:
// it calls no model, and a check that finds nothing starts nothing (rule 5). It works across
// customers as the owner role, because finding what is due cannot start from one buyer, and
// because what a check writes (when a search is next due, its counts, a car's refreshed facts)
// is the owner role's. It is the one file in src/searches/ that may use systemRun.
//
// For each search that is active and due it follows the contract's four steps: claim, ask the
// provider outside any transaction, write the outcome in one transaction under the buyer's
// lock, and hand the router at most one search.found event.

import { and, asc, desc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import { type AlertChannel, type ChannelOf, TEXT_ALWAYS } from "../alerts/channel.js";
import { mailStopOf } from "../alerts/mail-store.js";
import type { Entitlements, PlanSettings } from "../billing/entitlements.js";
import { entitlementsIn } from "../billing/standing.js";
import type { Config } from "../config.js";
import type { Clock } from "../core/clock.js";
import { eachWithProgress } from "../core/progress.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { customers, listings, searches } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import type { IngestResult } from "../events/router.js";
import { type InboundEvent, MOST_FOUND_ITEMS, type SearchFound } from "../events/types.js";
import { type ListingDesk, MOST_VINS } from "../listings/desk.js";
import {
  adoptReachCars,
  type ListingRow,
  markListingsGone,
  markListingsPassed,
  recallGroupOf,
  recallsToStore,
  recordRecalls,
  recordSimilar,
  refreshListings,
  type StoredRecalls,
  storeListings,
} from "../listings/store.js";
import type { CleanListing } from "../listings/types.js";
import { SIMILAR_MIN } from "../listings/wording.js";
import type { RecallDesk } from "../recalls/desk.js";
import type { RecallQuery } from "../recalls/types.js";
import {
  DEFAULT_PACING,
  type PacingSettings,
  pacingNow,
  pacingSettingsFrom,
} from "../timers/pacing.js";
import { mustWait, timerSettingsFrom } from "../timers/settings.js";
import { unaskedTextsToday } from "../timers/unasked.js";
import { fieldsOf, queryOf, type SearchFields, type SearchRow } from "./fields.js";
import { lastCheckAtOrBefore, nextCheckAt } from "./schedule.js";
import { groupOf, statsQuery } from "./similar.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** The most searches one pass checks. The rest are due at the next pass. */
export const CHECKS_PER_PASS = 12;
/** The most just-activated searches one pass gives a first check time. */
const FIRST_TIMES_PER_PASS = 500;
/** How many of the newest cars one page of a check asks for. */
export const NEW_CARS_ASKED = 50;
/** The most pages of new cars one check reads. */
const NEW_CARS_PAGES = 3;
/** How many cars each page after the first reads again from the end of the one before. */
const PAGE_OVERLAP = 5;
/**
 * The most new cars one check reads: 140. Past it the oldest are not read, and a line is
 * logged. A search gained about six new cars a day in the probe (docs/listings.md).
 */
export const NEW_CARS_MOST =
  NEW_CARS_ASKED + (NEW_CARS_PAGES - 1) * (NEW_CARS_ASKED - PAGE_OVERLAP);
/** Of the recheck's VINs, at least this many go to the unsettled cars of earlier checks. */
export const RECHECK_BACKLOG_PLACES = 20;
/** The most statistics calls one check makes (docs/listings.md, rule 7). */
export const STATS_CALLS_MAX = 3;
/**
 * A check asks for cars listed since the last check, less this, so none falls between two.
 * The provider shows a car some time after its `listed_at`: on 28 November 2026 a check at
 * 22:44 UTC saw none of six cars listed between 22:15 and 22:45, and the next, at 23:14, saw
 * all six, so two of them appeared more than 29 minutes late and all within the hour. A car
 * that appears later than this overlap is never found as new. Inside it, a car is found only
 * while the pages reach it (NEW_CARS_MOST, newest first): on a search busy enough that newer
 * matches fill them, an older car shown late is not read, and after the next kept check it is
 * out of the window. Six cars is a small sample, so
 * the overlap is three hours, three times the hour inside which all six appeared. A car read
 * again by the overlap has a row in the search by then, so it is not stored again: the row it
 * has is brought up to date, as for any car the answers return.
 */
export const OVERLAP_MS = 3 * HOUR_MS;
/**
 * No check asks for cars listed earlier than this before the search was saved, whatever
 * OVERLAP_MS reaches. The save kept only the first matches (FIRST_RESULTS), so on a busy search
 * an older car it did not keep was passed over on purpose, and is not news. One hour still
 * covers a car the provider showed late at the moment of the save, by the same measurement:
 * all six cars of 28 November 2026 appeared within the hour.
 */
export const SAVE_LOOK_BACK_MS = HOUR_MS;
/** A shown car missing from the recheck is reported gone when it was shown this recently. */
const GONE_REPORTED_WITHIN_MS = 14 * DAY_MS;
/**
 * A car the recheck asked for and did not get back has left only once it has stayed missing
 * this long: from the first recheck that missed it to one that still misses it. Twenty hours,
 * so that it is the next day's check at the same time on either plan (24 hours on), and never
 * the evening check of the same day (9 hours on) or the morning after an evening miss (15).
 */
export const GONE_AFTER_MISSING_MS = 20 * HOUR_MS;
/** At most this many provider requests in any REQUEST_WINDOW_MS, across all searches. */
export const REQUESTS_PER_WINDOW = 8;
export const REQUEST_WINDOW_MS = 10_000;
/** Failed checks in a row that are logged, once. */
const FAILURES_LOGGED_AT = 3;

/** The words logged when a search's checks keep failing. Fixed: no id, no provider's words. */
export const FAILING_LINE =
  "searches: a search has failed three checks in a row; the listings provider may be down or refusing";

/** The words logged when more new cars matched than a check reads. Fixed: no id, no figure of the provider's. */
export const TOO_MANY_NEW_LINE = `searches: more new cars matched a search than one check reads (${NEW_CARS_MOST}); the oldest of them were not read`;

/**
 * The settings a check reads. RECALL_LOOKUPS_PER_CHECK may be left out by a caller that passes
 * no recalls desk: a check then looks up no recalls.
 */
export type CheckSettings = PlanSettings &
  Pick<
    Config,
    | "PRICE_DROP_MIN_DOLLARS"
    | "PRICE_DROP_MIN_PERCENT"
    | "QUIET_HOURS_START"
    | "QUIET_HOURS_END"
    | "UNASKED_TEXTS_PER_DAY"
    | "CHECK_LATE_HOURS"
  > &
  Partial<
    Pick<
      Config,
      | "RECALL_LOOKUPS_PER_CHECK"
      | "PACING_FIRST_DAYS"
      | "PACING_SECOND_DAYS"
      | "PACING_QUESTION_DAYS"
    >
  >;

/**
 * Whether a check, or a check's event, is too late to run: more than CHECK_LATE_HOURS after
 * the time it was due. Its news would reach the buyer hours after the time they expect it,
 * and a second check could follow it within minutes. On the app's clock.
 */
export function isTooLate(dueAt: Date | null, now: Date, lateHours: number): boolean {
  return dueAt !== null && now.getTime() - dueAt.getTime() > lateHours * HOUR_MS;
}

/**
 * Whether a search is past its buyer's plan's limit of active searches, counted oldest first,
 * or no longer active. The check is not run for such a search, and an alert already queued for
 * it is held the same way (Alerts.decide), so both read the limit from this one place. Reads
 * the buyer's searches in the transaction given: as the owner role, or in the buyer's scope.
 */
export async function overSearchLimit(
  tx: Tx,
  search: { id: string; customerId: string },
  searchesMax: number,
): Promise<boolean> {
  const running = await tx
    .select({ id: searches.id })
    .from(searches)
    .where(and(eq(searches.customerId, search.customerId), eq(searches.status, "active")))
    .orderBy(asc(searches.createdAt), asc(searches.id));
  const place = running.findIndex((entry) => entry.id === search.id);
  return place < 0 || place >= searchesMax;
}

/** Time for the pace of requests. The real clock unless a test passes its own. */
export interface PaceClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realPace: PaceClock = {
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms).unref?.();
    }),
};

/**
 * Holds every check of this process to REQUESTS_PER_WINDOW requests in any REQUEST_WINDOW_MS,
 * whichever search they are for. A request that would go past it waits.
 */
export class RequestPace {
  private readonly stamps: number[] = [];

  constructor(private readonly clock: PaceClock = realPace) {}

  async take(): Promise<void> {
    for (;;) {
      const now = this.clock.now();
      while (this.stamps.length > 0 && now - (this.stamps[0] as number) >= REQUEST_WINDOW_MS) {
        this.stamps.shift();
      }
      if (this.stamps.length < REQUESTS_PER_WINDOW) {
        this.stamps.push(now);
        return;
      }
      await this.clock.sleep(REQUEST_WINDOW_MS - (now - (this.stamps[0] as number)));
    }
  }
}

export interface SearchCheckDeps {
  db: Db;
  clock: Clock;
  listings: ListingDesk;
  /**
   * The one caller of the recalls provider. A Plus buyer's check looks up the cars it will offer
   * or tell of that have no answer yet (docs/recalls.md, "Where the lookups are made"). Left
   * out, or not connected, a check looks up none.
   */
  recalls?: RecallDesk | undefined;
  settings: CheckSettings;
  /** The router's ingest. A check's event reaches the alert run through it, like any event. */
  ingest: (event: InboundEvent) => Promise<IngestResult>;
  /** Where the fixed lines about failing checks go. The console unless a test says otherwise. */
  log?: (line: string) => void;
  pace?: RequestPace;
  /** Told after each search checked, that housekeeping has moved on (src/core/progress.ts). */
  onProgress?: (() => void) | undefined;
  /**
   * Which way the buyer's alerts go (src/alerts/channel.ts). A check for a buyer reached by
   * email is held by email's own limits and not by a text's; one for a buyer reached by neither
   * is held. Left out, every buyer is texted.
   */
  channelOf?: ChannelOf | undefined;
}

export interface CheckPass {
  /** Searches just made active that were given their first check time. */
  scheduled: number;
  /** Checks that asked the provider and wrote their outcome. */
  checked: number;
  /** Checks that raised an event. */
  found: number;
  /** Checks the provider failed. */
  failed: number;
  /**
   * Checks claimed and moved on without a provider call: for a search over the plan's limit,
   * for a buyer who could not be sent an alert now (quiet hours, or the day's cap reached), or
   * for a check too long after its time (CHECK_LATE_HOURS).
   */
  held: number;
}

type ItemKind = SearchFound["items"][number]["kind"];
/** How one check ended. "lost" is a check another pass claimed first. */
type Outcome = "checked" | "found" | "failed" | "held" | "lost";

interface DueSearch {
  row: SearchRow;
}

/** What the provider said for one check, before anything is written. */
interface Asked {
  /** When the provider was first asked. The search's last_checked_at, if the result is kept. */
  at: Date;
  /** The newest cars, over every page read, newest first. */
  newest: CleanListing[];
  /** The VINs the recheck named, and what it returned; undefined when there was none. */
  recheck: { vins: string[]; found: CleanListing[] } | undefined;
  /** The cars of the newest pages whose VIN this search holds no row for, newest first. */
  fresh: CleanListing[];
  /** The figure against similar cars for each group of make, model, year and class asked about. */
  similar: Map<string, { count: number; median: number | null }>;
  /** The recalls desk's answer for each model year, make and model looked up (recallGroupOf). */
  recalls: Map<string, { group: RecallQuery; answer: StoredRecalls }>;
}

/** What one check's answers say about one VIN. */
type Verdict = "for_sale" | "not_for_sale" | "missing" | "unknown";

/** What this check's answers say of a VIN's car: the recheck's word first, then the newest pages'. */
function answeredFor(asked: Asked, vin: string): CleanListing | undefined {
  return (
    asked.recheck?.found.find((entry) => entry.vin === vin) ??
    asked.newest.find((entry) => entry.vin === vin)
  );
}

/**
 * Whether a car the provider returned is for sale: no status, or an active one. compare_cars
 * reads a stored row by it too, since a check stores "sold" before the gone alert settles it.
 */
export function isForSale(car: Pick<CleanListing, "inventoryStatus">): boolean {
  const status = car.inventoryStatus?.toLowerCase();
  return status === undefined || status === "active";
}

/**
 * What this check's answers say about a VIN: the recheck's word if it returned the car, else
 * the newest pages' word, else "missing" when the recheck named it and did not return it,
 * else "unknown".
 */
function verdictOf(asked: Asked, vin: string): Verdict {
  const car =
    asked.recheck?.found.find((entry) => entry.vin === vin) ??
    asked.newest.find((entry) => entry.vin === vin);
  if (car) {
    return isForSale(car) ? "for_sale" : "not_for_sale";
  }
  return asked.recheck?.vins.includes(vin) ? "missing" : "unknown";
}

/**
 * Whether this check's answers say a stored car has left the market (rule 8): it came back
 * with a status that is not for sale, or this recheck still misses it and its clock
 * (missing_since, started by the first recheck that missed it) is GONE_AFTER_MISSING_MS old.
 * One missing answer only starts the clock, so a short or empty answer, or one after a long
 * pause, tells the buyer nothing untrue; two that miss a car that far apart are believed.
 */
function hasLeft(asked: Asked, row: Pick<ListingRow, "vin" | "missingSince">, now: Date): boolean {
  const verdict = verdictOf(asked, row.vin);
  return (
    verdict === "not_for_sale" ||
    (verdict === "missing" &&
      row.missingSince !== null &&
      now.getTime() - row.missingSince.getTime() >= GONE_AFTER_MISSING_MS)
  );
}

/** What the ranking of new cars reads from a stored row or a car just returned. */
interface Rankable {
  price: number | null;
  listedAt: Date | null;
  firstSeenAt: Date;
  vin: string;
  similar: { count: number; median: number | null } | undefined;
}

/**
 * The order new cars are offered in: the best by price against similar cars where there is a
 * figure, then the newest listed, then the newest stored. The VIN settles the rest, so one
 * backlog gives one order.
 */
function byBest(a: Rankable, b: Rankable): number {
  return (
    against(a, a.similar) - against(b, b.similar) ||
    (b.listedAt?.getTime() ?? 0) - (a.listedAt?.getTime() ?? 0) ||
    b.firstSeenAt.getTime() - a.firstSeenAt.getTime() ||
    (a.vin < b.vin ? -1 : a.vin > b.vin ? 1 : 0)
  );
}

/** A stored row's figure against similar cars, or undefined when none was ever asked for. */
function storedFigure(row: Pick<ListingRow, "similarCount" | "similarMedian">) {
  return row.similarCount === null
    ? undefined
    : { count: row.similarCount, median: row.similarMedian };
}

/** How far a car's price is under (negative) or over the median of similar cars, or 0 with no figure. */
function against(
  car: Pick<CleanListing, "price">,
  similar: { count: number; median: number | null } | undefined,
): number {
  if (!similar || similar.median === null || similar.count < SIMILAR_MIN || car.price === null) {
    return 0;
  }
  return car.price - similar.median;
}

/** Whether a price is a drop from the shown price (rule 8): by the setting's dollars or percent, whichever is more. */
export function isPriceDrop(
  shownPrice: number,
  price: number,
  settings: Pick<CheckSettings, "PRICE_DROP_MIN_DOLLARS" | "PRICE_DROP_MIN_PERCENT">,
): boolean {
  const least = Math.max(
    settings.PRICE_DROP_MIN_DOLLARS,
    (shownPrice * settings.PRICE_DROP_MIN_PERCENT) / 100,
  );
  return shownPrice - price >= least && price < shownPrice;
}

export class SearchCheck {
  private readonly pace: RequestPace;
  private readonly log: (line: string) => void;
  private readonly pacing: PacingSettings;

  constructor(private readonly deps: SearchCheckDeps) {
    this.pace = deps.pace ?? new RequestPace();
    this.log = deps.log ?? ((line) => console.warn(line));
    const { PACING_FIRST_DAYS, PACING_SECOND_DAYS, PACING_QUESTION_DAYS } = deps.settings;
    this.pacing =
      PACING_FIRST_DAYS !== undefined &&
      PACING_SECOND_DAYS !== undefined &&
      PACING_QUESTION_DAYS !== undefined
        ? pacingSettingsFrom({ PACING_FIRST_DAYS, PACING_SECOND_DAYS, PACING_QUESTION_DAYS })
        : DEFAULT_PACING;
  }

  /** The whole pass: first check times for searches just made active, then the due checks. */
  async run(): Promise<CheckPass> {
    const pass: CheckPass = { scheduled: 0, checked: 0, found: 0, failed: 0, held: 0 };
    if (!this.deps.listings.connected) {
      return pass;
    }
    pass.scheduled = await this.scheduleNew();
    for (const due of eachWithProgress(await this.findDue(), this.deps.onProgress)) {
      const outcome = await this.checkOne(due);
      if (outcome === "found") {
        pass.found += 1;
        pass.checked += 1;
      } else if (outcome !== "lost") {
        pass[outcome] += 1;
      }
    }
    return pass;
  }

  /**
   * What a buyer's plan allows, read at this moment in this transaction: the stored plan, a live
   * grant and a live Buying Pass (src/billing/standing.ts).
   */
  private allowed(tx: Tx, customerId: string): Promise<Entitlements> {
    return entitlementsIn(tx, customerId, this.deps.settings);
  }

  /**
   * An active search with no check time has just been made active by its read-back. It is
   * given its first check time and no provider call: its first results were fetched when it
   * was saved.
   */
  private async scheduleNew(): Promise<number> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx) => {
      const fresh = await tx
        .select({
          id: searches.id,
          customerId: searches.customerId,
          timezone: customers.timezone,
        })
        .from(searches)
        .innerJoin(customers, eq(customers.id, searches.customerId))
        .where(and(eq(searches.status, "active"), isNull(searches.nextCheckAt)))
        .limit(FIRST_TIMES_PER_PASS);
      let scheduled = 0;
      for (const search of fresh) {
        const next = nextCheckAt(now, {
          times: (await this.allowed(tx, search.customerId)).checkTimes,
          timezone: search.timezone,
          searchId: search.id,
        });
        const set = await tx
          .update(searches)
          .set({ nextCheckAt: next })
          .where(and(eq(searches.id, search.id), isNull(searches.nextCheckAt)))
          .returning({ id: searches.id });
        scheduled += set.length;
      }
      return scheduled;
    });
  }

  /**
   * The searches that are active and due, earliest first. A buyer who turned unasked texts
   * off gets no check: there would be nobody to tell.
   */
  private async findDue(): Promise<DueSearch[]> {
    const now = this.deps.clock.now();
    const rows = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ search: searches })
        .from(searches)
        .innerJoin(customers, eq(customers.id, searches.customerId))
        .where(
          and(
            eq(searches.status, "active"),
            lte(searches.nextCheckAt, now),
            isNull(customers.unaskedOffAt),
            // A buyer being deleted is checked for nothing (docs/deletion.md).
            isNull(customers.closingAt),
          ),
        )
        .orderBy(asc(searches.nextCheckAt), asc(searches.id))
        .limit(CHECKS_PER_PASS),
    );
    return rows.map((row) => ({ row: row.search }));
  }

  /** One check, start to end. */
  private async checkOne(due: DueSearch): Promise<Outcome> {
    // Asked before the claim's transaction, which it does not need: a reading that fails moves
    // nothing, and the next pass finds the search still due.
    let channel: AlertChannel;
    try {
      channel = await (this.deps.channelOf ?? TEXT_ALWAYS)(due.row.customerId);
    } catch {
      this.log("searches: which way a buyer's alerts go could not be read, so the check waits");
      return "lost";
    }
    const claim = await this.claim(due, channel);
    if (claim === "lost") {
      return "lost";
    }
    if (claim.held) {
      return "held";
    }
    const search = claim.row;
    let asked: Asked;
    try {
      asked = await this.ask(search, claim.allowed);
    } catch {
      await this.noteFailure(search);
      return "failed";
    }
    const items = await this.write(search, asked);
    if (items.length === 0) {
      return "checked";
    }
    try {
      // The event's id is the search's and its check count, so a second hand-over is dropped.
      await this.deps.ingest({
        type: "search.found",
        source: "check",
        externalId: `${search.id}:${search.checkCount}`,
        customerId: search.customerId,
        searchId: search.id,
        checkCount: search.checkCount,
        items,
      });
    } catch {
      this.log("searches: a check found cars and its event could not be handed to the router");
    }
    return "found";
  }

  /**
   * Rule 7: one update moves check_count on and sets the next time, so two passes cannot both
   * run the same check. If the process stops after this, the next check simply runs at its
   * time. A search past the buyer's plan's limit of active searches, oldest first, is moved on
   * here and not checked (rule 11). So is a check whose news could not be sent now: in the
   * buyer's quiet hours, once they have had the day's unasked texts, once they turned unasked
   * texts off, or while pacing holds their alerts (docs/alerts.md, rule 13). And so is a check more than CHECK_LATE_HOURS after its time, after the
   * server was down or behind (docs/searches.md, rule 9). It asks the provider nothing and
   * leaves last_checked_at where it was, so the next check that runs asks from there and
   * nothing listed in between is missed.
   *
   * The plan, the clock and the switch are read here, in the claim's own transaction, and not
   * taken from the list of due searches: a pass checks one search after another, and the
   * buyer may have changed plan, moved or texted stop while an earlier one was asked about.
   */
  private async claim(
    due: DueSearch,
    channel: AlertChannel,
  ): Promise<{ row: SearchRow; held: boolean; allowed: Entitlements } | "lost"> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx) => {
      const [buyer] = await tx
        .select({
          plan: customers.plan,
          timezone: customers.timezone,
          unaskedOffAt: customers.unaskedOffAt,
          closingAt: customers.closingAt,
        })
        .from(customers)
        .where(eq(customers.id, due.row.customerId))
        .limit(1);
      // A door closed since the pass found the search: no provider call (docs/deletion.md).
      if (!buyer || buyer.closingAt) {
        return "lost";
      }
      const allowed = await this.allowed(tx, due.row.customerId);
      const next = nextCheckAt(now, {
        times: allowed.checkTimes,
        timezone: buyer.timezone,
        searchId: due.row.id,
      });
      const [row] = await tx
        .update(searches)
        .set({ checkCount: due.row.checkCount + 1, nextCheckAt: next })
        .where(
          and(
            eq(searches.id, due.row.id),
            eq(searches.status, "active"),
            eq(searches.checkCount, due.row.checkCount),
          ),
        )
        .returning();
      if (!row) {
        return "lost";
      }
      if (buyer.unaskedOffAt) {
        return { row, held: true, allowed };
      }
      // Nobody to tell: no phone Ambaron may text and no proved address (src/alerts/channel.ts).
      if (channel === "none") {
        return { row, held: true, allowed };
      }
      // A check run long after its time is dropped, not run late: the next check on schedule
      // asks from the last kept check, so what this one would have found is found then. It
      // needs nothing more read, and every reason below holds the check the same way. Its time
      // is the latest of three: the search's own as the pass found it; the plan's latest time
      // that has passed, so a check found after a gap stands for the latest time missed and not
      // the first (a Plus buyer back at 18:30 gets the 18:00 check); and the buyer's last resume
      // or START, so a search resumed after its time is checked at the next pass. The resume is
      // read from the row this claim's own update has just returned, never from the row the pass
      // read before it: a resume that committed a moment before the claim is seen here, and one
      // that commits after it is seen by the next pass, which finds the search still due. A
      // resume in the future counts as now, so nothing a run writes there can do more than let
      // the buyer's own check run. The clock is read again after the update, which may have
      // waited for the row's lock.
      const claimedAt = this.deps.clock.now();
      const dueAt = new Date(
        Math.max(
          due.row.nextCheckAt?.getTime() ?? 0,
          lastCheckAtOrBefore(claimedAt, {
            times: allowed.checkTimes,
            timezone: buyer.timezone,
            searchId: due.row.id,
          }).getTime(),
          Math.min(row.resumedAt?.getTime() ?? 0, claimedAt.getTime()),
        ),
      );
      if (isTooLate(dueAt, claimedAt, this.deps.settings.CHECK_LATE_HOURS)) {
        return { row, held: true, allowed };
      }
      if (await overSearchLimit(tx, row, allowed.searchesMax)) {
        return { row, held: true, allowed };
      }
      // Quiet hours are a text's: an email waits in the inbox until it is read.
      if (
        channel === "text" &&
        mustWait(now, buyer.timezone, timerSettingsFrom(this.deps.settings))
      ) {
        return { row, held: true, allowed };
      }
      const today = await unaskedTextsToday(tx, {
        customerId: row.customerId,
        timezone: buyer.timezone,
        now,
      });
      if (today >= this.deps.settings.UNASKED_TEXTS_PER_DAY) {
        return { row, held: true, allowed };
      }
      // By email (docs/alerts.md, "Alerts by email"): held while the buyer has stopped this
      // search's emails, or all of them. Pacing is the texting provider's and does not apply.
      if (channel === "mail") {
        return { row, held: (await mailStopOf(tx, row.customerId, row.id)) !== undefined, allowed };
      }
      // Pacing (docs/alerts.md, rule 13): while the provider marks the chat as one-sided, an
      // alert waits its turn on the ladder, and so does the check, which would only find news
      // nobody will be sent and spend listings money on it. Held like the rest, last_checked_at
      // stays, so the first check after the buyer replies finds everything listed meanwhile.
      const pacing = await pacingNow(
        tx,
        { customerId: row.customerId, timezone: buyer.timezone, now },
        this.pacing,
      );
      return { row, held: pacing.state !== "open", allowed };
    });
  }

  /** Step 2: every provider request of one check, outside any transaction. */
  private async ask(search: SearchRow, allowed: Entitlements): Promise<Asked> {
    const at = this.deps.clock.now();
    const fields = fieldsOf(search);
    const caller = { customerId: search.customerId, searchId: search.id };
    // Every row of the search, run out or not, so that a car whose row is still to be swept is
    // not taken for a new one.
    const stored = await systemRun(this.deps.db, (tx) =>
      tx.select().from(listings).where(eq(listings.searchId, search.id)),
    );
    const live = stored.filter((row) => row.expiresAt.getTime() > at.getTime());

    const newest = await this.askNewest(search, fields, caller, at);

    // The backlog: cars an earlier check found that no alert has settled yet (held, failed or
    // never judged), best first. A search's first results are of origin "saved": they are the
    // buyer's to ask for (show_matches), not news.
    const backlog = live
      .filter((row) => row.status === "considered" && row.origin === "check")
      .sort((a, b) => byBest(rankableRow(a), rankableRow(b)));
    // One recheck by VIN: the shown cars, the most recently shown first, then the backlog,
    // best first. At least RECHECK_BACKLOG_PLACES of its places go to the backlog, so a buyer
    // shown many cars does not crowd out the cars still to be told of.
    const shown = live
      .filter((row) => row.status === "shown")
      .sort((a, b) => (b.shownAt?.getTime() ?? 0) - (a.shownAt?.getTime() ?? 0))
      .map((row) => row.vin);
    const waiting = backlog.map((row) => row.vin);
    const shownAsked = shown.slice(0, MOST_VINS - Math.min(RECHECK_BACKLOG_PLACES, waiting.length));
    const vins = [...shownAsked, ...waiting.slice(0, MOST_VINS - shownAsked.length)];
    let recheck: Asked["recheck"];
    if (vins.length > 0) {
      await this.pace.take();
      const found = await this.deps.listings.search(
        { ...queryOf(fields, at, { limit: vins.length }), vins },
        caller,
      );
      recheck = { vins, found: found.listings };
    }

    // New: no row for that VIN in this search (rule 8), and for sale. A car the provider lists
    // as sold or pending is not stored: it could only ever be news that it is gone.
    // A car the reach shown before paying kept (origin "reach") is not held for this: the reach
    // must not stop a new car's alert, so its row is taken over below as this check's find.
    const known = new Set(stored.filter((row) => row.origin !== "reach").map((row) => row.vin));
    const fresh = newest.filter((car) => isForSale(car) && !known.has(car.vin));
    const asked: Asked = { at, newest, recheck, fresh, similar: new Map(), recalls: new Map() };

    // The statistics are asked for the cars likely to be offered that have no figure yet: the
    // best of the fresh cars and of the backlog this check found for sale, by what is known now.
    // One call for each make, model, year and class among them, three at most; a car beyond
    // those goes without a comparison. The comparison is an extra: a statistics call that fails
    // counts as one of the three and fails nothing else, so a provider whose statistics are
    // down still has every check's new cars told. Only a failed search fails the check.
    const tried = new Set<string>();
    const likely = [
      ...fresh.map((car) => ({ car, rank: rankableCar(car, at) })),
      ...backlog
        .filter((row) => verdictOf(asked, row.vin) === "for_sale")
        .map((row) => ({ car: row, rank: rankableRow(row) })),
    ]
      .sort((a, b) => byBest(a.rank, b.rank))
      .slice(0, MOST_FOUND_ITEMS);
    for (const { car, rank } of likely) {
      const group = groupOf(car);
      if (rank.similar !== undefined || tried.has(group) || tried.size >= STATS_CALLS_MAX) {
        continue;
      }
      tried.add(group);
      await this.pace.take();
      try {
        asked.similar.set(
          group,
          await this.deps.listings.priceStats(statsQuery(car, fields), caller),
        );
      } catch {
        // No figure for this group this time: its cars are offered without a comparison.
      }
    }
    if (allowed.redFlags) {
      await this.lookUpRecalls(asked, [
        ...this.dropsLikely(asked, live),
        ...likely.map(({ car }) => car),
      ]);
    }
    return asked;
  }

  /**
   * Shown cars this check's answers put below the price they were shown at by enough: the
   * price drops the event is likely to tell of, read before anything is written, for the recall
   * lookups. The write works the drops out again from the refreshed rows, and that alone decides.
   * Only a car the provider says is for sale counts: a sold car at a lower price is told of as
   * gone, whose card has no flags, and took a check's only lookup from a new car (the review of
   * 2026-11-29).
   */
  private dropsLikely(asked: Asked, live: readonly ListingRow[]): ListingRow[] {
    return live.filter((row) => {
      if (row.status !== "shown" || row.shownPrice === null) {
        return false;
      }
      const car = answeredFor(asked, row.vin);
      return (
        car !== undefined &&
        isForSale(car) &&
        car.price !== null &&
        isPriceDrop(row.shownPrice, car.price, this.deps.settings)
      );
    });
  }

  /**
   * The safety recalls listed for the cars a Plus buyer's check is likely to offer or tell of
   * that have no answer stored yet (docs/recalls.md, "Where the lookups are made"): a new car, or
   * a price drop on a car stored before the buyer was on Plus. One lookup for each distinct model
   * year, make and model, in the order given, at most RECALL_LOOKUPS_PER_CHECK, outside any
   * transaction, as the statistics calls are made; the write stores each answer on every row of
   * its group that has none (recordRecalls). A lookup that could not be made stops the lookups
   * of this check and fails nothing: its cars go unflagged, and a later check asks again. A
   * stored answer is never asked for again.
   */
  private async lookUpRecalls(
    asked: Asked,
    cars: readonly (CleanListing | ListingRow)[],
  ): Promise<void> {
    const desk = this.deps.recalls;
    const most = this.deps.settings.RECALL_LOOKUPS_PER_CHECK ?? 0;
    if (!desk?.connected || most <= 0) {
      return;
    }
    const groups = new Map<string, RecallQuery>();
    for (const car of cars) {
      // A stored row is looked up as the group the provider gives it now: the write refreshes
      // its year, make and model, and clears an answer kept for another group (refreshListings).
      const now = "recallsCheckedAt" in car ? (answeredFor(asked, car.vin) ?? car) : car;
      const regrouped = recallGroupOf(now) !== recallGroupOf(car);
      if ("recallsCheckedAt" in car && car.recallsCheckedAt !== null && !regrouped) {
        continue;
      }
      const group = recallGroupOf(now);
      if (!groups.has(group)) {
        groups.set(group, { year: now.year, make: now.make, model: now.model });
      }
    }
    for (const [key, group] of [...groups].slice(0, most)) {
      const result = await desk.lookUp(group);
      const answer = recallsToStore(result);
      if (!answer) {
        return;
      }
      asked.recalls.set(key, { group, answer });
    }
  }

  /**
   * The cars listed since the last check, less OVERLAP_MS but never before the save less
   * SAVE_LOOK_BACK_MS, newest first, a page at a time: one
   * more page while the provider says more matched, up to NEW_CARS_MOST cars. Visor pages with
   * `limit` and `offset`. Newest first, a car listed while the pages are read pushes the rest
   * down and is read twice, and each page starts PAGE_OVERLAP cars before the last one ended,
   * so a few cars taken off sale between two pages do not pull one past the gap. A car read
   * twice is kept once. Past the bound the oldest are not read, and one fixed line says so.
   */
  private async askNewest(
    search: SearchRow,
    fields: SearchFields,
    caller: { customerId: string; searchId: string },
    at: Date,
  ): Promise<CleanListing[]> {
    const since = search.lastCheckedAt ?? search.createdAt;
    const cutoff = Math.max(
      search.createdAt.getTime() - SAVE_LOOK_BACK_MS,
      since.getTime() - OVERLAP_MS,
    );
    const query = queryOf(fields, at, { listedAfter: new Date(cutoff), limit: NEW_CARS_ASKED });
    const newest: CleanListing[] = [];
    for (let page = 0; page < NEW_CARS_PAGES; page += 1) {
      const offset = page * (NEW_CARS_ASKED - PAGE_OVERLAP);
      await this.pace.take();
      const found = await this.deps.listings.search(
        offset > 0 ? { ...query, offset } : query,
        caller,
      );
      for (const car of found.listings) {
        if (!newest.some((kept) => kept.vin === car.vin)) {
          newest.push(car);
        }
      }
      if (found.total <= offset + NEW_CARS_ASKED) {
        return newest;
      }
    }
    this.log(TOO_MANY_NEW_LINE);
    return newest;
  }

  /**
   * A failed check changes nothing stored but its count of failures. The third in a row is
   * logged once. A check that another pass has since overtaken notes nothing: its count is
   * that pass's to keep.
   */
  private async noteFailure(search: SearchRow): Promise<void> {
    const [noted] = await systemRun(this.deps.db, (tx) =>
      tx
        .update(searches)
        .set({ failedChecks: sql`${searches.failedChecks} + 1` })
        .where(and(eq(searches.id, search.id), eq(searches.checkCount, search.checkCount)))
        .returning({ failedChecks: searches.failedChecks }),
    );
    if (noted?.failedChecks === FAILURES_LOGGED_AT) {
      this.log(FAILING_LINE);
    }
  }

  /**
   * Step 3, in one transaction under the buyer's lock: the cars the provider answered for
   * brought up to date, every fresh car stored as considered, and the items of one event
   * worked out. Returns those items; none means nothing to report. last_checked_at moves to
   * when the provider was first asked only here, when the result is kept.
   *
   * The check reports and the alert settles (docs/alerts.md, rule 7). A row's state does not
   * move here because it was reported: a car stays considered, a drop stays below its shown
   * price and a gone car stays shown until the alert that told the buyer is recorded as sent,
   * or until the alert run left it out. So news an alert could not send (held, failed, or a
   * run that ended with no answer) is reported again by the next check, and a new car no event
   * had room for is offered by a later one.
   */
  private async write(search: SearchRow, asked: Asked): Promise<SearchFound["items"]> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, search.customerId);
      // The search's row is locked too: a claim does not take the buyer's lock, and one that
      // moves check_count on while this is written must wait for it, or be seen here.
      const [current] = await tx
        .select({ status: searches.status, checkCount: searches.checkCount })
        .from(searches)
        .where(eq(searches.id, search.id))
        .limit(1)
        .for("update");
      if (current?.checkCount !== search.checkCount) {
        // Another pass has claimed this search since: what this check learned is that pass's
        // to find again, and nothing of it is written.
        return [];
      }
      const [buyer] = await tx
        .select({
          unaskedOffAt: customers.unaskedOffAt,
          closingAt: customers.closingAt,
        })
        .from(customers)
        .where(eq(customers.id, search.customerId))
        .limit(1);
      if (current.status !== "active" || buyer?.unaskedOffAt || buyer?.closingAt) {
        // Ended, paused or switched off while the provider was asked, or the buyer's deletion
        // closed the door meanwhile (docs/deletion.md): nothing is kept or told,
        // and last_checked_at stays where it was, so the first check after a resume asks from
        // there and finds these cars again.
        return [];
      }

      // What the provider said about cars already stored brings their rows up to date. A car
      // in both answers is taken from the recheck.
      const byVin = new Map<string, CleanListing>();
      for (const car of [...asked.newest, ...(asked.recheck?.found ?? [])]) {
        byVin.set(car.vin, car);
      }
      const refreshed = await refreshListings(tx, search.id, [...byVin.values()], now);
      await this.startMissingClocks(tx, search, asked, now);

      const gone = await this.goneShown(tx, search, asked, now);
      const goneIds = new Set(gone.map((row) => row.id));
      const drops = this.priceDrops(refreshed.filter((row) => !goneIds.has(row.id)));
      // Every fresh car is stored, whether or not this event names it: those it leaves out are
      // the search's backlog, offered by a later check until they run out.
      // A fresh car the reach had kept becomes this check's find, as if the reach never ran.
      await adoptReachCars(
        tx,
        search.id,
        asked.fresh.map((car) => car.vin),
        now,
      );
      await storeListings(tx, search.customerId, search.id, asked.fresh, now, "check");
      // After the fresh cars are stored, so that they take the answer too. Only rows with no
      // answer are written: one stored is never replaced.
      // And only for a buyer whose plan, read here in the write, still has red flags: one who
      // stopped paying while the provider was asked keeps no answer looked up for them.
      if (buyer && (await this.allowed(tx, search.customerId)).redFlags) {
        for (const { group, answer } of asked.recalls.values()) {
          await recordRecalls(tx, search.id, group, answer);
        }
      }
      const backlog = await this.backlogOffered(tx, search, asked, now);
      const items: SearchFound["items"] = [];
      const add = (rows: readonly { id: string }[], kind: ItemKind) => {
        for (const row of rows) {
          if (items.length < MOST_FOUND_ITEMS) {
            items.push({ listingId: row.id, kind });
          }
        }
      };
      add(gone, "gone");
      add(drops, "price_drop");
      add(backlog, "new");
      await tx
        .update(searches)
        .set({ lastCheckedAt: asked.at, failedChecks: 0 })
        .where(and(eq(searches.id, search.id), eq(searches.checkCount, search.checkCount)));
      return items;
    });
  }

  /**
   * Starts the clock on every row of the search the recheck asked for and did not get back,
   * when it has none: the first miss is only noted. A row the answers returned had its clock
   * cleared by refreshListings, and a row the recheck did not ask about is left as it is.
   */
  private async startMissingClocks(
    tx: Tx,
    search: SearchRow,
    asked: Asked,
    now: Date,
  ): Promise<void> {
    const vins = (asked.recheck?.vins ?? []).filter((vin) => verdictOf(asked, vin) === "missing");
    if (vins.length === 0) {
      return;
    }
    await tx
      .update(listings)
      .set({ missingSince: now })
      .where(
        and(
          eq(listings.searchId, search.id),
          inArray(listings.vin, vins),
          isNull(listings.missingSince),
        ),
      );
  }

  /**
   * Shown cars that have left the market by this check's answers (hasLeft, rule 8). The rows
   * were brought up to date and their clocks started before this is read, so a car missed for
   * the first time now has a clock of no age and is not taken for gone. One shown in the last
   * 14 days is reported and stays shown: it becomes gone when the alert that tells the buyer
   * is settled, so until then each check reports it again. One shown longer ago is marked gone
   * here and not reported.
   */
  private async goneShown(
    tx: Tx,
    search: SearchRow,
    asked: Asked,
    now: Date,
  ): Promise<ListingRow[]> {
    const shown = await tx
      .select()
      .from(listings)
      .where(and(eq(listings.searchId, search.id), eq(listings.status, "shown")))
      .orderBy(desc(listings.shownAt), asc(listings.id));
    const missing = shown.filter((row) => hasLeft(asked, row, now));
    const recent = missing.filter(
      (row) => row.shownAt && now.getTime() - row.shownAt.getTime() <= GONE_REPORTED_WITHIN_MS,
    );
    const old = missing.filter(
      (row) => !row.shownAt || now.getTime() - row.shownAt.getTime() > GONE_REPORTED_WITHIN_MS,
    );
    await markListingsGone(
      tx,
      old.map((row) => row.id),
    );
    return recent;
  }

  /**
   * Shown cars whose price is now lower than the price they were shown at by enough (rule 8).
   * A drop is reported while it stands unsettled: the alert that tells the buyer moves the
   * shown price to the price now when it is recorded as sent, and so does an alert run that
   * left it out, so the next drop is measured from there.
   */
  private priceDrops(refreshed: readonly ListingRow[]): ListingRow[] {
    return refreshed.filter(
      (row) =>
        row.status === "shown" &&
        row.shownPrice !== null &&
        row.price !== null &&
        isPriceDrop(row.shownPrice, row.price, this.deps.settings),
    );
  }

  /**
   * The search's backlog, after this check's fresh cars were stored: the cars of origin
   * "check" that no alert has settled. Each gets the figure this check asked for its group
   * when it has none. One that has left the market by the same rule as a shown car (hasLeft)
   * is passed. The rest that the answers confirm are for sale are returned, best first, to be
   * offered. One missed for the first time, or still missing and not for long enough, is
   * neither offered nor passed, and one the answers said nothing about stays as it is.
   */
  private async backlogOffered(
    tx: Tx,
    search: SearchRow,
    asked: Asked,
    now: Date,
  ): Promise<ListingRow[]> {
    const rows = await tx
      .select()
      .from(listings)
      .where(
        and(
          eq(listings.searchId, search.id),
          eq(listings.status, "considered"),
          eq(listings.origin, "check"),
          gt(listings.expiresAt, now),
        ),
      );
    for (const [group, stats] of asked.similar) {
      const ids = rows
        .filter((row) => row.similarCount === null && groupOf(row) === group)
        .map((row) => row.id);
      await recordSimilar(tx, ids, stats);
      for (const row of rows) {
        if (ids.includes(row.id)) {
          row.similarCount = stats.count;
          row.similarMedian = stats.median;
        }
      }
    }
    // A car one answer left out is not passed at once: an empty answer, or one after the
    // search was paused, would otherwise drop the whole backlog for good.
    const lost = rows.filter((row) => hasLeft(asked, row, now));
    await markListingsPassed(
      tx,
      lost.map((row) => row.id),
    );
    return rows
      .filter((row) => row.missingSince === null && verdictOf(asked, row.vin) === "for_sale")
      .sort((a, b) => byBest(rankableRow(a), rankableRow(b)));
  }
}

/** A stored row, as the ranking of new cars reads it. */
function rankableRow(row: ListingRow): Rankable {
  return {
    price: row.price,
    listedAt: row.listedAt,
    firstSeenAt: row.firstSeenAt,
    vin: row.vin,
    similar: storedFigure(row),
  };
}

/** A car just returned, as the ranking reads it: stored, if it is, at the moment of the check. */
function rankableCar(car: CleanListing, at: Date): Rankable {
  return {
    price: car.price,
    listedAt: car.listedAt,
    firstSeenAt: at,
    vin: car.vin,
    similar: undefined,
  };
}
