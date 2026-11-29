// The rule lines the Buying Pass adds to the buyer's runs and the alert runs: what the pass is,
// what it covers and how the buyer starts it. None yet. src/agent/rules.ts adds them after the
// plan's features' lines, before the dealer channel's.

import type { RuleLines } from "../rules.js";

export const PASS_RULE_LINES: RuleLines = { buyer: [], alert: [] };
