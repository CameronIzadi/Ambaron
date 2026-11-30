// Code's one offer to look across Florida, in a search's read-back (docs/searches.md, "The offer
// to look across Florida"). How a search looks further was the owner's choice: only when the
// buyer widens it. So code makes no second, wider provider search for this and calls no provider:
// it offers, in fixed words, when a Florida buyer's search found few cars and could still reach
// further, and the buyer widens it, through change_search, if they want to.

import type { LongDistanceSettings } from "../config.js";
import { stateOfZip } from "../estimate/estimator.js";
import { RADIUS_MAX, type SearchFields } from "./fields.js";

/**
 * What the read-back's offer says: how many cars code holds for the search, and the search's
 * radius. `held` is the count the sentence states, never the provider's total.
 */
export interface WiderOffer {
  held: number;
  radiusMiles: number;
}

/**
 * The offer for a search the provider answered, or undefined when there is none. Whether it is
 * made rests on the provider's own total: all of these must hold. The search's ZIP code is in
 * Florida; the provider matched fewer cars than WIDER_OFFER_UNDER (so 0 turns the offer off); and
 * the radius is below RADIUS_MAX, the most a search can reach, which covers nearly all of Florida
 * from any Florida ZIP code. Without the settings, never.
 *
 * What it says rests on `held`, the cars the save stored for the search: the provider's rows the
 * desk kept, which are what the buyer can be shown. The two can differ: a total of one whose row
 * the desk dropped holds none, and the words must not say one car matches above a line that says
 * nothing does (found in review on 2026-11-30). A change whose matches were all shown before
 * still holds them, so its count is above zero while its cards are none.
 */
export function widerOfferFor(
  fields: Pick<SearchFields, "postalCode" | "radiusMiles">,
  total: number,
  held: number,
  settings: Pick<LongDistanceSettings, "WIDER_OFFER_UNDER"> | undefined,
): WiderOffer | undefined {
  if (settings === undefined || !Number.isSafeInteger(total) || total < 0) {
    return undefined;
  }
  if (!Number.isSafeInteger(held) || held < 0) {
    return undefined;
  }
  if (total >= settings.WIDER_OFFER_UNDER || fields.radiusMiles >= RADIUS_MAX) {
    return undefined;
  }
  if (stateOfZip(fields.postalCode) !== "FL") {
    return undefined;
  }
  return { held, radiusMiles: fields.radiusMiles };
}

/** The question the offer asks, and why a far-away car is worth it. */
export const WIDER_ASK =
  "Want me to look across Florida? For a car far away at a Florida dealer, I show the all-in price with shipping.";

/**
 * The offer's words. When code holds no car for the search, the read-back's own line has already
 * said nothing matches, so the offer is the question alone, says nothing of a count, and goes
 * after that line; otherwise it says how few cars match within the radius and goes before the
 * line that leads into the cards.
 */
export function widerOfferText(offer: WiderOffer): string {
  if (offer.held === 0) {
    return WIDER_ASK;
  }
  const found =
    offer.held === 1
      ? `Only one car matches within ${offer.radiusMiles} miles.`
      : `Only ${offer.held} cars match within ${offer.radiusMiles} miles.`;
  return `${found} ${WIDER_ASK}`;
}
