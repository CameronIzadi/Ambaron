// Step 4: shops. The rule line repair shops add (docs/shops.md, "The tools"): which tools find
// shops and ask to call them, and that a shop's facts, its number and the call itself are code's.
// src/agent/rules.ts adds it after the household's cars.
//
// Nothing in it varies: no limit, no figure. Code holds the rule itself (src/shops/tools.ts takes
// a saved vehicle's id and the job in the owner's own words, and a call happens only on the
// owner's whole-message YES to code's question), so the line tells the model what code will do
// and does not stand in for it. An alert run gets none: it finds no shop.

import type { RuleLines } from "../rules.js";

export const SHOP_RULE_LINES: RuleLines = {
  buyer: [
    "- When the owner wants a repair shop for one of their saved vehicles, call find_shops with that vehicle and the job in their own words; code finds the shops, checks each one and texts them. To have Ambaron call shops for a price or a booking, call ask_to_call_shops with the shops' ids, from find_shops or, for cards sent in an earlier text, from \"last_shop_search\" in the note, matched by the place the owner names: code texts the owner the question, and no shop is called until they answer YES. Never type a shop's name, number, hours, price or opening yourself, never say a call was made or a price given until code has said so, and never ask the owner to confirm a call in your own words.",
  ],
  alert: [],
};
