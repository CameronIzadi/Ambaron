// Opening a thread with a dealer for a buyer's Buying Pass, and the waves (docs/dealers.md, "The
// caps and the waves"). One function opens a thread, under the buyer's lock, and refuses in fixed
// reasons; one function says whether the second wave may open, over stored rows. Nothing calls
// either yet but tests: the tool and the buyer's approval of the first email are a later piece.
//
// A thread exists only by this path: the run role may not insert one (the dealer list's
// migration), so openDealerThread writes it as the owner role, after its checks, and reads every
// row it decides by with the buyer's id in its condition. That is why this file is among those
// allowed systemRun (test/architecture.test.ts).

import { and, count, eq, inArray, sql } from "drizzle-orm";
import { type BuyerPass, entitlementsFor, type PlanSettings } from "../billing/entitlements.js";
import { isFloridaZip, passZipOf } from "../billing/pass-florida.js";
import type { Config } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import { dealers, dealerThreads, type PassPlanReason, passes } from "../db/schema/pass.js";
import { actions, customers, listings } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { passLocked } from "./acceptances.js";
import { isFloridaDealerState } from "./florida.js";
import { lockDealerKeys } from "./locks.js";
import { REACH_COLUMNS, type Reach, reachOfDealer, recordReach } from "./reach.js";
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
  accepted: "the buyer accepted a dealer's quote, so the Buying Pass contacts no new dealer",
} as const;

export type OpenThreadRefusal = (typeof OPEN_THREAD_REFUSED)[keyof typeof OPEN_THREAD_REFUSED];

/**
 * The code a plan's row keeps for each refusal (pass_plan_dealers.reason). The closed second wave
 * and the accepted-quote lock have none: each leaves the row planned, the lock for after the one
 * reopening (docs/pass.md, "The accepted-quote lock").
 */
const PLAN_REASON_OF: Record<
  Exclude<keyof typeof OPEN_THREAD_REFUSED, "secondWaveClosed" | "accepted">,
  PassPlanReason
> = {
  noPass: "no_pass",
  listing: "not_buyers_car",
  dealerState: "dealer_not_in_florida",
  buyerState: "buyer_not_in_florida",
  notOnList: "not_on_list",
  suppressed: "suppressed",
  notReachable: "not_reachable",
  dealersMax: "dealers_max",
  waveFull: "wave_full",
};

/**
 * The reason a plan's row is not asked for, from openDealerThread's refusal; undefined for the
 * closed second wave and the accepted-quote lock, which leave the row planned to be tried again
 * later.
 */
export function planReasonOf(refusal: OpenThreadRefusal): PassPlanReason | undefined {
  for (const [key, words] of Object.entries(OPEN_THREAD_REFUSED)) {
    if (words === refusal && key !== "secondWaveClosed" && key !== "accepted") {
      return PLAN_REASON_OF[key as keyof typeof PLAN_REASON_OF];
    }
  }
  return undefined;
}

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

/**
 * A thread holds a full written quote when its reply is "full_quote": code's class alone, set only
 * from a quote that passes checkQuote, read from the email's own words (settleThreadReply in
 * src/dealers/dealer-runs.ts). What the Buying Pass's sending step asks (docs/dealers.md, "Sending
 * the first emails").
 */
export const FULL_QUOTE_BY_REPLY: FullQuote = async (_tx, thread) => thread.reply === "full_quote";

/** Florida's clock for business days. Florida's panhandle west of the Apalachicola keeps Central time. */
export const FLORIDA_TIMEZONE = "America/New_York";

export type OpenedThread =
  | { status: "opened"; thread: ThreadRow; reach: Reach }
  | { status: "exists"; thread: ThreadRow }
  | { status: "refused"; reason: OpenThreadRefusal };

/**
 * The buyer's pass that allows outreach now, or undefined: read once, with the database's own
 * clock as it is at this moment (clock_timestamp(), not the transaction's start, so a transaction
 * that waited on the buyer's lock does not judge by when it began), and decided by
 * entitlementsFor, the one place that says whether a pass gives outreach. Call it after the
 * buyer's lock is held. Works as the owner and in the buyer's scope.
 */
export async function passAllowingOutreach(
  tx: Tx,
  customerId: string,
  settings: PlanSettings,
): Promise<string | undefined> {
  const [buyer] = await tx
    .select({ plan: customers.plan })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);
  const [live] = await tx
    .select({
      id: passes.id,
      endsAt: passes.endsAt,
      asOf: sql<Date>`clock_timestamp()`.mapWith(passes.endsAt),
    })
    .from(passes)
    .where(and(eq(passes.customerId, customerId), eq(passes.status, "live")))
    .limit(1);
  if (!buyer || !live?.endsAt) {
    return undefined;
  }
  const pass: BuyerPass = { kind: "live", endsAt: live.endsAt, asOf: live.asOf };
  return entitlementsFor(buyer.plan, settings, pass).outreach === "pass" ? live.id : undefined;
}

/**
 * Opens the one thread of the buyer's live pass with the dealer of one of the buyer's cars, at the
 * address reachOf chooses, in the wave asked for, as the owner role. Takes the locks in the one
 * order (src/dealers/locks.ts): the buyer's first, so two openings take turns and the caps hold,
 * then the dealer's and its addresses', so no suppression commits between the check and the
 * write. Refuses, in fixed reasons: no pass that allows outreach; the car not the buyer's, or its
 * dealer not in Florida; the buyer's ZIP not in Florida; the dealer not on the list; the dealer or
 * its address said no; an accepted quote locking the pass (passLocked); no address to write to;
 * PASS_DEALERS_MAX threads already opened by this
 * pass, closed ones included and counted over its whole life; the wave's PASS_WAVE_SIZE used; or,
 * for the second wave, secondWaveMayOpen says no. A thread for this pass and dealer that exists
 * already is returned, whatever the car. Records how reachOf answered for the dealer
 * (pass_dealers), refreshed at every look, whether or not a thread is opened.
 */
export async function openDealerThread(
  db: Db,
  deps: {
    settings: WaveSettings & PlanSettings;
    /** DEALER_EMAIL_DOMAIN, which the thread's own address is on. */
    domain: string;
    now: Date;
    fullQuote?: FullQuote | undefined;
  },
  input: { customerId: string; listingId: string; wave: 1 | 2 },
): Promise<OpenedThread> {
  return systemRun(db, async (tx) => {
    await lockDealerKeys(tx, { customerId: input.customerId });
    const refused = (reason: OpenThreadRefusal) => ({ status: "refused", reason }) as const;
    const passId = await passAllowingOutreach(tx, input.customerId, deps.settings);
    if (!passId) {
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
    // The one rule the reach counts by too (src/dealers/florida.ts).
    if (!isFloridaDealerState(listing.dealerState)) {
      return refused(OPEN_THREAD_REFUSED.dealerState);
    }
    const zip = await passZipOf(tx, input.customerId);
    if (!zip || !isFloridaZip(zip)) {
      return refused(OPEN_THREAD_REFUSED.buyerState);
    }
    const [found] = listing.dealerRef
      ? await tx
          .select(REACH_COLUMNS)
          .from(dealers)
          .where(
            and(eq(dealers.provider, listing.provider), eq(dealers.providerRef, listing.dealerRef)),
          )
          .limit(1)
      : [];
    if (!found) {
      return refused(OPEN_THREAD_REFUSED.notOnList);
    }
    await lockDealerKeys(tx, {
      dealerIds: [found.id],
      addresses: [found.agreedAddress, found.publishedAddress],
    });
    // Read again under the dealer's lock: a no or a bounce may have changed its row meanwhile.
    const [dealer] = await tx
      .select(REACH_COLUMNS)
      .from(dealers)
      .where(eq(dealers.id, found.id))
      .limit(1);
    if (!dealer) {
      return refused(OPEN_THREAD_REFUSED.notOnList);
    }
    const reach = await reachOfDealer(tx, dealer);
    await recordReach(tx, {
      customerId: input.customerId,
      key: { passId },
      dealer,
      listingId: listing.id,
      reach,
      at: deps.now,
    });
    const [existing] = await tx
      .select()
      .from(dealerThreads)
      .where(
        and(
          eq(dealerThreads.customerId, input.customerId),
          eq(dealerThreads.passId, passId),
          eq(dealerThreads.dealerId, dealer.id),
        ),
      )
      .limit(1);
    if (existing) {
      return { status: "exists", thread: existing } as const;
    }
    // While an accepted quote locks the pass, no new dealer is written to (docs/pass.md, "The
    // accepted-quote lock"). The reach was recorded above, as for every refusal after it.
    if (await passLocked(tx, input.customerId, passId)) {
      return refused(OPEN_THREAD_REFUSED.accepted);
    }
    if (reach.kind === "suppressed") {
      return refused(OPEN_THREAD_REFUSED.suppressed);
    }
    if (reach.kind === "not_reachable") {
      return refused(OPEN_THREAD_REFUSED.notReachable);
    }
    const opened = await threadCounts(tx, input.customerId, passId);
    if (opened.total >= deps.settings.PASS_DEALERS_MAX) {
      return refused(OPEN_THREAD_REFUSED.dealersMax);
    }
    if ((input.wave === 1 ? opened.first : opened.second) >= deps.settings.PASS_WAVE_SIZE) {
      return refused(OPEN_THREAD_REFUSED.waveFull);
    }
    if (
      input.wave === 2 &&
      !(await secondWaveMayOpen(tx, {
        customerId: input.customerId,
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
    return { status: "opened", thread, reach } as const;
  });
}

/** How many threads a pass has opened, over its whole life: in all, and in each wave. */
async function threadCounts(
  tx: Tx,
  customerId: string,
  passId: string,
): Promise<{ total: number; first: number; second: number }> {
  const rows = await tx
    .select({ wave: dealerThreads.wave, n: count() })
    .from(dealerThreads)
    .where(and(eq(dealerThreads.customerId, customerId), eq(dealerThreads.passId, passId)))
    .groupBy(dealerThreads.wave);
  const of = (wave: number) => Number(rows.find((row) => row.wave === wave)?.n ?? 0);
  return { total: of(1) + of(2), first: of(1), second: of(2) };
}

/**
 * Whether the pass's second wave may open, from stored rows alone: at least
 * PASS_SECOND_WAVE_AFTER_BUSINESS_DAYS business days since the first email of the first wave went
 * out (sent, or with an unknown outcome, which may have gone out), and fewer than
 * PASS_SECOND_WAVE_MIN_QUOTES of the first wave's threads with a full written quote. No first
 * email out yet, or an accepted quote locking the pass: no.
 */
export async function secondWaveMayOpen(
  tx: Tx,
  input: {
    customerId: string;
    passId: string;
    now: Date;
    settings: WaveSettings;
    fullQuote?: FullQuote | undefined;
  },
): Promise<boolean> {
  if (await passLocked(tx, input.customerId, input.passId)) {
    return false;
  }
  const first = await tx
    .select()
    .from(dealerThreads)
    .where(
      and(
        eq(dealerThreads.customerId, input.customerId),
        eq(dealerThreads.passId, input.passId),
        eq(dealerThreads.wave, 1),
      ),
    );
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
        eq(actions.customerId, input.customerId),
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

/**
 * A moment's calendar date and time of day on a clock: the date as a count of days since 1 January
 * 1970, and the milliseconds since that day's midnight on that clock. Business days and dealers'
 * send hours (src/dealers/send-hours.ts) are both read from it.
 */
export function localParts(at: Date, timeZone: string): { day: number; msOfDay: number } {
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
    // Milliseconds too, so a moment just before the boundary is never taken for one on it. An
    // offset is whole minutes, so the milliseconds are the same on every clock.
    msOfDay:
      (of("hour") * 3600 + of("minute") * 60 + of("second")) * 1000 + at.getUTCMilliseconds(),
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
  if (end.day > start.day && weekday(end.day) && end.msOfDay < start.msOfDay) {
    days -= 1;
  }
  return Math.max(0, days);
}
