// Code's one offer to look across Florida, in a search's read-back (docs/searches.md, "The offer
// to look across Florida"). How a search looks further was the owner's choice: only when the
// buyer widens it. So code makes no second, wider provider search for this and calls no provider:
// it offers, in fixed words, when a Florida buyer's search found few cars and could still reach
// further, and the buyer widens it, through change_search, if they want to.

import type { LongDistanceSettings } from "../config.js";
import { stateOfZip } from "../estimate/estimator.js";
import { RADIUS_MAX, type SearchFields } from "./fields.js";

/** What the read-back's offer says: the provider's count of matches and the search's radius. */
export interface WiderOffer {
  total: number;
  radiusMiles: number;
}

/**
 * The offer for a search the provider answered, or undefined when there is none. All of these
 * must hold: the search's ZIP code is in Florida; the provider matched fewer cars than
 * WIDER_OFFER_UNDER, by its own total and not by the cars shown (so 0 turns the offer off); and
 * the radius is below RADIUS_MAX, the most a search can reach, which covers nearly all of Florida
 * from any Florida ZIP code. Without the settings, never.
 */
export function widerOfferFor(
  fields: Pick<SearchFields, "postalCode" | "radiusMiles">,
  total: number,
  settings: Pick<LongDistanceSettings, "WIDER_OFFER_UNDER"> | undefined,
): WiderOffer | undefined {
  if (settings === undefined || !Number.isSafeInteger(total) || total < 0) {
    return undefined;
  }
  if (total >= settings.WIDER_OFFER_UNDER || fields.radiusMiles >= RADIUS_MAX) {
    return undefined;
  }
  if (stateOfZip(fields.postalCode) !== "FL") {
    return undefined;
  }
  return { total, radiusMiles: fields.radiusMiles };
}

/** The question the offer asks, and why a far-away car is worth it. */
export const WIDER_ASK =
  "Want me to look across Florida? For a car far away at a Florida dealer, I show the all-in price with shipping.";

/**
 * The offer's words. With no match at all, the read-back's own line has already said nothing
 * matches, so the offer is the question alone and goes after that line; otherwise it says how few
 * matched within the radius and goes before the line that leads into the cards.
 */
export function widerOfferText(offer: WiderOffer): string {
  if (offer.total === 0) {
    return WIDER_ASK;
  }
  const found =
    offer.total === 1
      ? `Only one car matches within ${offer.radiusMiles} miles.`
      : `Only ${offer.total} cars match within ${offer.radiusMiles} miles.`;
  return `${found} ${WIDER_ASK}`;
}
