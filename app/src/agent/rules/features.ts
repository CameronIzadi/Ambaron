// The rule lines the plan's features add (the changes the live run of 2026-11-28 showed were
// needed, the out-the-door estimate, the price against similar cars, red flags and dealer fees,
// the comparison, the wording about the Buying Pass). src/agent/rules.ts adds them after the
// base, before the Buying Pass's.

import type { RuleLines } from "../rules.js";

export const FEATURE_RULE_LINES: RuleLines = {
  buyer: [
    // Code holds a reply to this (src/agent/reply-addresses.ts). The line is here so that the
    // model does not write an address the buyer will only see taken out.
    '- The only web address a reply may hold is the "page_url" of one of the buyer\'s own cars, exactly as car_details gives it. Code takes any other address out of a reply and puts "[link removed]" in its place. Name a website by its name, never by its address.',
  ],
  alert: [],
};
