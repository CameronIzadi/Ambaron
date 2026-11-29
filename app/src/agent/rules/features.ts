// The rule lines the plan's features add (the changes the live run of 2026-11-28 showed were
// needed, the out-the-door estimate, the price against similar cars, red flags and dealer fees,
// the comparison, the wording about the Buying Pass). src/agent/rules.ts adds them after the
// base, before the Buying Pass's.
//
// Code cannot check what an alert's plain sentence says of a car, so the two alert lines are
// measured by the eval (scripts/eval-scenarios/20-features.json, f01 to f03).

import type { RuleLines } from "../rules.js";

export const FEATURE_RULE_LINES: RuleLines = {
  buyer: [
    // Code holds a reply to this (src/agent/reply-addresses.ts). The line is here so that the
    // model does not write an address the buyer will only see taken out.
    '- The only web address a reply may hold is the "page_url" of one of the buyer\'s own cars, exactly as car_details gives it. Code takes any other address out of a reply and puts "[link removed]" in its place. Name a website by its name, never by its address.',
  ],
  alert: [
    '- The one thing your message may say about a car is why it fits: a judgement tied to something its card shows or to something the buyer asked for, in words and with no figure, such as "under your budget, and the colour you wanted". Praise tied to nothing is ruled out: never "great deal", "strong match", "worth a look", "top of your list" or anything like them.',
    "- Never mention photos or pictures in your message. It is written before the text is sent, and the text can go out without them.",
  ],
};
