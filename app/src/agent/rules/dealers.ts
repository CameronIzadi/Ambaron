// The rule lines the dealer channel adds to the buyer's runs and the alert runs: how to tell the
// buyer about a dealer's email, a quote or a dealer who asks to talk. None yet. The rules of a
// run a dealer's own email starts are not these: they are that run's own, written with it.
// src/agent/rules.ts adds these after the Buying Pass's lines, before long distance's.

import type { RuleLines } from "../rules.js";

export const DEALER_RULE_LINES: RuleLines = { buyer: [], alert: [] };
