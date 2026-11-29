// The rule lines the plan's features add (Florida, the out-the-door estimate, the price against
// similar cars, red flags and dealer fees, the comparison, the wording about the Buying Pass).
// None yet. src/agent/rules.ts adds them after the base, before the Buying Pass's.

import type { RuleLines } from "../rules.js";

export const FEATURE_RULE_LINES: RuleLines = { buyer: [], alert: [] };
