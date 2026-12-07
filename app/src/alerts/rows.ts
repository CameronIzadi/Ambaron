// What an alert reads and settles in the buyer's stored rows (docs/alerts.md, rules 6 to 8).
// Every function runs in the buyer's scope, inside the transaction it is handed. The alert
// runner uses them before the model is asked, and the two tools again, under the buyer's lock,
// at the moment the alert is decided: a row can move between the two.

import type { Tx } from "../db/client.js";
import type { ListingRow } from "../listings/store.js";
import { markDropsPassed, markListingsGone, markListingsPassed } from "../listings/store.js";
import { isPriceDrop } from "../searches/check.js";
import { pacingNow } from "../timers/pacing.js";
import { DEFAULT_TIMEZONE, mustWait } from "../timers/settings.js";
import { unaskedTextsToday } from "../timers/unasked.js";
import { mailStopOf } from "./mail-store.js";
import type { AlertItem, AlertLimits } from "./types.js";

/** An item of the event with the stored row it names. */
export interface StandingItem extends AlertItem {
  row: ListingRow;
}

/**
 * The items of an event that still stand, in the event's order: each names a stored row of
 * the buyer's, of this very search and not run out, whose state still supports its kind. A
 * `new` item is still considered; a `price_drop` is still shown and below its shown price by
 * enough; a `gone` item is still shown. An item that fails any of these is dropped, and so is
 * a second item for the same car. Nothing in the event is trusted beyond this.
 */
export function standingItems(
  items: readonly AlertItem[],
  rows: readonly ListingRow[],
  searchId: string,
  limits: Pick<AlertLimits, "PRICE_DROP_MIN_DOLLARS" | "PRICE_DROP_MIN_PERCENT">,
): StandingItem[] {
  const seen = new Set<string>();
  const standing: StandingItem[] = [];
  for (const item of items) {
    const row = rows.find((candidate) => candidate.id === item.listingId);
    if (!row || row.searchId !== searchId || seen.has(row.id)) {
      continue;
    }
    const stands =
      item.kind === "new"
        ? row.status === "considered"
        : item.kind === "gone"
          ? row.status === "shown"
          : row.status === "shown" &&
            row.shownPrice !== null &&
            row.price !== null &&
            isPriceDrop(row.shownPrice, row.price, limits);
    if (stands) {
      seen.add(row.id);
      standing.push({ ...item, row });
    }
  }
  return standing;
}

/**
 * Why no unasked text may be written now, if one may not: the buyer's quiet hours or the ten
 * minutes before them, the day's cap of unasked texts reached, or pacing (docs/alerts.md, rule
 * 13), which lets an alert through only when it is "open". Read at this moment.
 */
export async function heldNow(
  tx: Tx,
  input: { customerId: string; timezone: string | null | undefined; now: Date },
  limits: AlertLimits,
): Promise<"quiet hours" | "daily cap" | "paced" | undefined> {
  const timezone = input.timezone ?? DEFAULT_TIMEZONE;
  if (mustWait(input.now, timezone, limits)) {
    return "quiet hours";
  }
  const today = await unaskedTextsToday(tx, {
    customerId: input.customerId,
    timezone,
    now: input.now,
  });
  if (today >= limits.unaskedPerDay) {
    return "daily cap";
  }
  const pacing = await pacingNow(
    tx,
    { customerId: input.customerId, timezone, now: input.now },
    limits.pacing,
  );
  return pacing.state === "open" ? undefined : "paced";
}

/**
 * Why no alert email may be written now, if one may not (docs/alerts.md, "Alerts by email"): the
 * buyer has stopped this search's emails or all of them, or the day's cap of unasked messages is
 * reached, emails and texts counted together. Quiet hours and pacing are a text's and do not apply.
 */
export async function mailHeldNow(
  tx: Tx,
  input: { customerId: string; searchId: string; timezone: string | null | undefined; now: Date },
  limits: AlertLimits,
): Promise<"mail stopped" | "daily cap" | undefined> {
  if ((await mailStopOf(tx, input.customerId, input.searchId)) !== undefined) {
    return "mail stopped";
  }
  const today = await unaskedTextsToday(tx, {
    customerId: input.customerId,
    timezone: input.timezone ?? DEFAULT_TIMEZONE,
    now: input.now,
  });
  return today >= limits.unaskedPerDay ? "daily cap" : undefined;
}

/**
 * Settles the items an alert left out, or every item of an alert that sent nothing: a new car
 * is passed, a drop's shown price moves to its price now, and a gone car is marked gone. None
 * of them is offered again for this news. The cars an alert carries are settled only in the
 * step that records its text as sent (src/actions/outbox.ts).
 */
export async function settleLeftOut(tx: Tx, items: readonly AlertItem[]): Promise<void> {
  const of = (kind: AlertItem["kind"]) =>
    items.filter((item) => item.kind === kind).map((item) => item.listingId);
  await markListingsPassed(tx, of("new"));
  await markDropsPassed(tx, of("price_drop"));
  await markListingsGone(tx, of("gone"));
}
