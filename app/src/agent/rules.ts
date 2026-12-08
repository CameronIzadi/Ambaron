// The rules a model run starts from, put together from the base (rules/base.ts) and the lines
// each later part of phase 1 adds from a file of its own in src/agent/rules/, in this fixed
// order: the base, then the plan's features, then the Buying Pass, then the dealer channel,
// then long distance, then the household's cars. Each part's lines go after everything before them, so a part never edits
// another's file to add a rule. A part that must change a line of the base changes it in
// rules/base.ts.
//
// What comes out is what the model reads, word for word: test/model-text.test.ts pins it, and
// a change on purpose updates that test's hash in the same commit.

import { BASE_ALERT_RULES, BASE_RULES } from "./rules/base.js";
import { CAR_RULE_LINES } from "./rules/cars.js";
import { DEALER_RULE_LINES } from "./rules/dealers.js";
import { FEATURE_RULE_LINES } from "./rules/features.js";
// Step 4: owner agent (docs/owner-agent.md).
import { OWNER_RULE_LINES } from "./rules/owner.js";
import { PASS_RULE_LINES } from "./rules/pass.js";
import { SHIPPING_RULE_LINES } from "./rules/shipping.js";
// Step 4: shops (docs/shops.md).
import { SHOP_RULE_LINES } from "./rules/shops.js";

/** The lines one part adds to the rules. */
export interface RuleLines {
  /** Added after the rules of a buyer's run, a report's and a timer's (RULES). */
  buyer: readonly string[];
  /** Added after the rules of an alert run (ALERT_RULES). */
  alert: readonly string[];
}

/** The parts, in the order their lines are added. */
export const RULE_PARTS: readonly (readonly [string, RuleLines])[] = [
  ["features", FEATURE_RULE_LINES],
  ["pass", PASS_RULE_LINES],
  ["dealers", DEALER_RULE_LINES],
  ["shipping", SHIPPING_RULE_LINES],
  ["cars", CAR_RULE_LINES],
  // Step 4: shops. After the cars, since a shop is found for a saved vehicle.
  ["shops", SHOP_RULE_LINES],
  // Step 4: owner agent. After the shops, since its lines name the shops' tools.
  ["owner", OWNER_RULE_LINES],
];

/**
 * The base followed by each part's lines, one to a line. A line is one rule, written as the
 * base's are: it starts with "- ", holds no line break, and has no space at either end. One
 * that does not is a fault in code, found when the app starts, never a rule a model reads.
 */
export function withPartLines(base: string, lines: readonly (readonly string[])[]): string {
  const added = lines.flat();
  for (const line of added) {
    if (!line.startsWith("- ") || /[\r\n]/.test(line) || line !== line.trim() || line.length < 3) {
      throw new Error("a rule line must be one line that starts with a dash and a space");
    }
  }
  return [base, ...added].join("\n");
}

export const RULES = withPartLines(
  BASE_RULES,
  RULE_PARTS.map(([, part]) => part.buyer),
);

export const ALERT_RULES = withPartLines(
  BASE_ALERT_RULES,
  RULE_PARTS.map(([, part]) => part.alert),
);
