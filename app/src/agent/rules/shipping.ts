// The rule lines long distance adds: how a search looks further, and what the all-in number
// with shipping is. src/agent/rules.ts adds them last, after the dealer channel's.
//
// Nothing in them varies: no figure, no radius and no distance. Code works out the shipping
// line from a table and writes every word of it (src/estimate/shipping.ts, wording.ts), and the
// offer to look across Florida is code's own fixed words in the read-back (src/searches/wider.ts).
// Shippers' quotes are not built, so the line says no shipper is asked and nothing is booked.
// An alert run gets none: it widens no search and texts no breakdown.

import type { RuleLines } from "../rules.js";

export const SHIPPING_RULE_LINES: RuleLines = {
  buyer: [
    "- When the buyer asks to look further away, or says yes to code's offer to look across Florida, widen their search with change_search by its radius_miles, up to the most it allows, and change nothing else. For a Florida buyer at a Florida dealer, a far-away car's card then shows one all-in figure that counts a typical cost of shipping, and out_the_door texts its items. That shipping figure is what such a haul typically costs: no shipper has been asked, Ambaron does not arrange or book transport, and the buyer books and pays a shipper themself. Never type a shipping figure yourself.",
  ],
  alert: [],
};
