// What an email of code's to a dealer looks like as sent: its words with the stop link's marker
// replaced by the dealership's own link, made from the app's own base address and vault
// (docs/dealers.md, "The stop link"). The stored email and the payload keep the marker.

import type { Ambaron } from "../src/app.js";
import { DEALER_STOP_MARKER } from "../src/dealers/reply-wording.js";
import { dealerStopUrl } from "../src/dealers/stop-link.js";

/** The stop link the app puts into its emails to this dealer. */
export function stopLinkOf(ambaron: Pick<Ambaron, "config" | "vault">, dealerId: string): string {
  return dealerStopUrl(ambaron.config.PUBLIC_BASE_URL, ambaron.vault, dealerId);
}

/** Code's words for a dealer as the dealer receives them: the marker as that dealer's link. */
export function asSent(
  ambaron: Pick<Ambaron, "config" | "vault">,
  dealerId: string,
  text: string,
): string {
  return text.replaceAll(DEALER_STOP_MARKER, stopLinkOf(ambaron, dealerId));
}
