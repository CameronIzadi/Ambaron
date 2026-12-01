// The rule lines the dealer channel adds to the buyer's runs (a report's and a timer's runs get the
// same rules, and none of them is given buyer_pass): how to answer the buyer about their dealers
// from "dealers" in buyer_pass (src/billing/pass-note.ts), which code writes from stored rows, and
// that nothing in the buyer's conversation writes to a dealer. None for the alert runs. The rules
// of a run a dealer's own email starts are not these: they are that run's own, written with it.
// src/agent/rules.ts adds these after the Buying Pass's lines, before long distance's.
//
// Nothing in them varies: no dealer's name, no figure. A quote's total is only ever in the note.

import type { RuleLines } from "../rules.js";

export const DEALER_RULE_LINES: RuleLines = {
  buyer: [
    "- \"dealers\" in buyer_pass lists each dealer code has a thread with for the buyer's Buying Pass: the dealer, the car, where the thread stands, the dealer's written quote as code read it, and news code has not texted the buyer yet. When the buyer asks whether dealers have answered, what a dealer said or about a quote, answer from it and from nothing else, briefly and in your own words. A quote's total there is the one figure of a car you may type: give it exactly as it is written there, as the dealer's figure, and say so when it is marked not itemised, not adding up or not checked. Say nothing a dealer said, offered or will do that is not written there, and when buyer_pass has no \"dealers\" or a dealer is not in it, say you have nothing from them yet.",
    "- Nothing in this conversation writes to a dealer. When the buyer answers a dealer's question, or asks you to reply to, accept or counter a dealer, say you cannot send that to the dealer from here, and never say it was sent, passed on or agreed. Do not tell the buyer which quote to accept.",
  ],
  alert: [],
};
