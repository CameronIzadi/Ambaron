// Opening a thread with a dealer for a buyer's Buying Pass, and the waves (docs/dealers.md, "The
// caps and the waves"). One function opens a thread, under the buyer's lock, and refuses in fixed
// reasons; one function says whether the second wave may open, over stored rows. Nothing calls
// either yet but tests: the tool and the buyer's approval of the first email are a later piece.
//
// Both work in the buyer's own scope, as the run role: everything they read (the pass, the car,
// the buyer's search, the shared list and its no) the run role may read, and the thread and the
// record of the reach are the buyer's own rows.

import { and, count, eq, gt, inArray, sql } from "drizzle-orm";
import { isFloridaZip, passZipOf } from "../billing/pass-florida.js";
import type { Config } from "../config.js";
import type { Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { dealerThreads, passes } from "../db/schema/pass.js";
import { actions, listings } from "../db/schema.js";
import type { DealerOutreach } from "./outreach.js";
import { dealerByRef, type Reach, reachOfDealer, recordReach } from "./reach.js";
import { openThread } from "./threads.js";

/** Why a thread was not opened: fixed words a later text to the buyer is built from. */
export const OPEN_THREAD_REFUSED = {
  noPass: "the buyer has no live Buying Pass",
  listing: "the car is not one of the buyer's",
  dealerState: "the car's dealer is not in Florida",
  buyerState: "the buyer's ZIP code is not in Florida",
  notOnList: "the car's dealer is not on Ambaron's list of dealers yet",
  suppressed: "the dealer or its address asked not to be contacted",
  notReachable: "the dealer has no address Ambaron may write to",
  dealersMax: "the Buying Pass has written to as many dealers as it may",
  waveFull: "this wave of the Buying Pass has as many dealers as it may",
  secondWaveClosed: "the second wave may not open yet",
} as const;

export type OpenThreadRefusal = (typeof OPEN_THREAD_REFUSED)[keyof typeof OPEN_THREAD_REFUSED];

/** The settings of the waves, all in the Buying Pass section (checkPassSettings). */
export type WaveSettings = Pick<
  Config,
  | "PASS_DEALERS_MAX"
  | "PASS_WAVE_SIZE"
  | "PASS_SECOND_WAVE_AFTER_BUSINESS_DAYS"
  | "PASS_SECOND_WAVE_MIN_QUOTES"
>;

type ThreadRow = typeof dealerThreads.$inferSelect;

/**
 * Whether a thread holds a full written quote. Defined by the piece that stores quotes; until
 * then, none does.
 */
export type FullQuote = (tx: Tx, thread: ThreadRow) => Promise<boolean>;
export const NO_FULL_QUOTES: FullQuote = async () => false;

/** Florida's clock for business days. Florida's panhandle west of the Apalachicola keeps Central time. */
export const FLORIDA_TIMEZONE = "America/New_York";

export type OpenedThread =
  | { status: "opened"; thread: ThreadRow; reach: Reach }
  | { status: "exists"; thread: ThreadRow }
  | { status: "refused"; reason: OpenThreadRefusal };

/**
 * Opens the one thread of the buyer's live pass with the dealer of one of the buyer's cars, at the
 * address reachOf chooses, in the wave asked for. Takes the buyer's lock first, so two openings
 * take turns and the caps hold. Refuses, in fixed reasons: no live pass; the car not the buyer's,
 * or its dealer not in Florida; the buyer's ZIP not in Florida; the dealer not on the list; the
 * dealer or its address said no; no address to write to; PASS_DEALERS_MAX threads already opened
 * by this pass, closed ones included and counted over its whole life; the wave's
 * PASS_WAVE_SIZE used; or, for the second wave, secondWaveMayOpen says no. A thread for this pass
 * and dealer that exists already is returned, whatever the car. Records how reachOf answered for
 * the dealer (pass_dealers) whether or not a thread is opened.
 */
export async function openDealerThread(
  tx: Tx,
  deps: {
    outreach: DealerOutreach;
    settings: WaveSettings;
    /** DEALER_EMAIL_DOMAIN, which the thread's own address is on. */
    domain: string;
    now: Date;
    fullQuote?: FullQuote | undefined;
  },
  input: { customerId: string; listingId: string; wave: 1 | 2 },
): Promise<OpenedThread> {
  await lockCustomer(tx, input.customerId);
  const refused = (reason: OpenThreadRefusal) => ({ status: "refused", reason }) as const;
  const passId = await livePassId(tx, input.customerId);
  if (!passId || !(await deps.outreach.mayContact(tx, input.customerId))) {
    return refused(OPEN_THREAD_REFUSED.noPass);
  }
  const [listing] = await tx
    .select({
      id: listings.id,
      provider: listings.provider,
      dealerRef: listings.dealerRef,
      dealerState: listings.dealerState,
    })
    .from(listings)
    .where(and(eq(listings.id, input.listingId), eq(listings.customerId, input.customerId)))
    .limit(1);
  if (!listing) {
    return refused(OPEN_THREAD_REFUSED.listing);
  }
  if (listing.dealerState?.toUpperCase() !== "FL") {
    return refused(OPEN_THREAD_REFUSED.dealerState);
  }
  const zip = await passZipOf(tx, input.customerId);
  if (!zip || !isFloridaZip(zip)) {
    return refused(OPEN_THREAD_REFUSED.buyerState);
  }
  const dealer = listing.dealerRef
    ? await dealerByRef(tx, listing.provider, listing.dealerRef)
    : undefined;
  if (!dealer) {
    return refused(OPEN_THREAD_REFUSED.notOnList);
  }
  const [existing] = await tx
    .select()
    .from(dealerThreads)
    .where(and(eq(dealerThreads.passId, passId), eq(dealerThreads.dealerId, dealer.id)))
    .limit(1);
  if (existing) {
    return { status: "exists", thread: existing };
  }
  const reach = await reachOfDealer(tx, dealer);
  await recordReach(tx, {
    customerId: input.customerId,
    key: { passId },
    dealerId: dealer.id,
    listingId: listing.id,
    reach,
    at: deps.now,
  });
  if (reach.kind === "suppressed") {
    return refused(OPEN_THREAD_REFUSED.suppressed);
  }
  if (reach.kind === "not_reachable") {
    return refused(OPEN_THREAD_REFUSED.notReachable);
  }
  const opened = await threadCounts(tx, passId);
  if (opened.total >= deps.settings.PASS_DEALERS_MAX) {
    return refused(OPEN_THREAD_REFUSED.dealersMax);
  }
  if ((input.wave === 1 ? opened.first : opened.second) >= deps.settings.PASS_WAVE_SIZE) {
    return refused(OPEN_THREAD_REFUSED.waveFull);
  }
  if (
    input.wave === 2 &&
    !(await secondWaveMayOpen(tx, {
      passId,
      now: deps.now,
      settings: deps.settings,
      fullQuote: deps.fullQuote,
    }))
  ) {
    return refused(OPEN_THREAD_REFUSED.secondWaveClosed);
  }
  const thread = await openThread(tx, {
    customerId: input.customerId,
    counterparty: "dealer",
    theirAddress: reach.address,
    domain: deps.domain,
    about: {
      passId,
      listingId: listing.id,
      dealerId: dealer.id,
      wave: input.wave,
      reachedBy: reach.kind,
    },
  });
  return { status: "opened", thread, reach };
}

/** The buyer's live pass, by the database's own clock, or undefined. */
async function livePassId(tx: Tx, customerId: string): Promise<string | undefined> {
  const [pass] = await tx
    .select({ id: passes.id })
    .from(passes)
    .where(
      and(
        eq(passes.customerId, customerId),
        eq(passes.status, "live"),
        gt(passes.endsAt, sql`now()`),
      ),
    )
    .limit(1);
  return pass?.id;
}

/** How many threads a pass has opened, over its whole life: in all, and in each wave. */
async function threadCounts(
  tx: Tx,
  passId: string,
): Promise<{ total: number; first: number; second: number }> {
  const rows = await tx
    .select({ wave: dealerThreads.wave, n: count() })
    .from(dealerThreads)
    .where(eq(dealerThreads.passId, passId))
    .groupBy(dealerThreads.wave);
  const of = (wave: number) => Number(rows.find((row) => row.wave === wave)?.n ?? 0);
  return { total: of(1) + of(2), first: of(1), second: of(2) };
}

/**
 * Whether the pass's second wave may open, from stored rows alone: at least
 * PASS_SECOND_WAVE_AFTER_BUSINESS_DAYS business days since the first email of the first wave went
 * out (sent, or with an unknown outcome, which may have gone out), and fewer than
 * PASS_SECOND_WAVE_MIN_QUOTES of the first wave's threads with a full written quote. No first
 * email out yet: no.
 */
export async function secondWaveMayOpen(
  tx: Tx,
  input: {
    passId: string;
    now: Date;
    settings: WaveSettings;
    fullQuote?: FullQuote | undefined;
  },
): Promise<boolean> {
  const first = await tx
    .select()
    .from(dealerThreads)
    .where(and(eq(dealerThreads.passId, input.passId), eq(dealerThreads.wave, 1)));
  if (first.length === 0) {
    return false;
  }
  const [earliest] = await tx
    .select({
      // Mapped as the column is, since a driver may hand back a bare aggregate as text.
      at: sql<Date | null>`min(coalesce(${actions.sentAt}, ${actions.updatedAt}))`.mapWith(
        actions.updatedAt,
      ),
    })
    .from(actions)
    .where(
      and(
        eq(actions.kind, "email.send"),
        inArray(actions.status, ["sent", "unknown"]),
        inArray(
          sql`${actions.payload} ->> 'threadId'`,
          first.map((thread) => thread.id),
        ),
      ),
    );
  const firstOut = earliest?.at ? new Date(earliest.at) : undefined;
  if (!firstOut || Number.isNaN(firstOut.getTime())) {
    return false;
  }
  if (
    businessDaysBetween(firstOut, input.now, FLORIDA_TIMEZONE) <
    input.settings.PASS_SECOND_WAVE_AFTER_BUSINESS_DAYS
  ) {
    return false;
  }
  const fullQuote = input.fullQuote ?? NO_FULL_QUOTES;
  let quotes = 0;
  for (const thread of first) {
    if (await fullQuote(tx, thread)) {
      quotes += 1;
    }
  }
  return quotes < input.settings.PASS_SECOND_WAVE_MIN_QUOTES;
}

/** A moment's calendar date and time of day on a clock. */
function localParts(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const of = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    // A calendar day as a count of days, so days can be stepped through and their weekday read.
    day: Math.round(Date.UTC(of("year"), of("month") - 1, of("day")) / 86_400_000),
    secondOfDay: of("hour") * 3600 + of("minute") * 60 + of("second"),
  };
}

/**
 * How many whole business days, Monday to Friday on the given clock, have passed from one moment
 * to another: the weekdays after the first moment's date up to the second's, less the second's own
 * day when it is a weekday whose time of day has not yet reached the first moment's. So a first
 * email on Friday at ten makes three business days on Wednesday at ten. Holidays are not counted
 * out (a known limit).
 */
export function businessDaysBetween(from: Date, to: Date, timeZone: string): number {
  if (to.getTime() <= from.getTime()) {
    return 0;
  }
  const start = localParts(from, timeZone);
  const end = localParts(to, timeZone);
  const weekday = (day: number) => {
    const dow = new Date(day * 86_400_000).getUTCDay();
    return dow !== 0 && dow !== 6;
  };
  let days = 0;
  for (let day = start.day + 1; day <= end.day; day += 1) {
    if (weekday(day)) {
      days += 1;
    }
  }
  if (end.day > start.day && weekday(end.day) && end.secondOfDay < start.secondOfDay) {
    days -= 1;
  }
  return Math.max(0, days);
}
