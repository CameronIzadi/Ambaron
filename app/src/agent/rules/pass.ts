// The rule lines the Buying Pass adds to the buyer's runs and the alert runs: what the pass is,
// what it covers and how the buyer starts it. src/agent/rules.ts adds them after the plan's
// features' lines, before the dealer channel's.
//
// Nothing in them varies: no price, no length, no date and no number of dealers. The pass's price,
// how long it lasts and how many dealers Ambaron can email are only ever stated by the fixed text
// start_buying_pass sends (src/billing/pass-wording.ts), so a changed setting cannot make a rule false. The base's line that Ambaron cannot contact a
// dealer stays true until the dealer channel is built: these lines sell the pass, and never say
// a dealer was contacted. An alert run gets none: it is not where the pass is sold.

import type { RuleLines } from "../rules.js";

export const PASS_RULE_LINES: RuleLines = {
  buyer: [
    "- The Buying Pass is a one-time purchase with which Ambaron emails the Florida dealers it can reach for the buyer, asks for their out-the-door prices in writing and negotiates, for a limited time. A buyer on the free plan or on Plus may ask for it, and code decides whether they can buy it.",
    "- When the buyer asks you to contact dealers for them, to get prices or quotes from dealers, or to negotiate, or asks how to get the Buying Pass, call start_buying_pass, naming the search they mean when it is not their most recent one: code counts the dealers with a matching car it can email and texts them that, with what the pass covers, its price, how long it lasts and the link to pay when there are enough, or tells you why it cannot be bought.",
    "- Never state the Buying Pass's price or how long it lasts yourself: the text code sends does. Never promise a result, a saving, a number of quotes, a refund or how fast dealers answer.",
    "- Never state or guess how many dealers have a matching car or how many Ambaron can email: only the text code sends says it. Do not repeat a text code sent.",
    "- Never say that a dealer has been contacted, or when one will be, unless a tool said so.",
    "- What the buyer's Buying Pass is now is in buyer_pass in the note code writes: whether it is on sale, whether the buyer has one live and until which day, how many dealers have been written to and what happens next. Answer questions about the pass from it, and do not call start_buying_pass for a buyer whose pass is live.",
    "- When buyer_pass says the pass is not on sale and the buyer asks you to contact dealers, to get prices or quotes from them, or to negotiate, still call start_buying_pass: code records that they asked and texts them fixed words, which you do not repeat. When they only ask what the Buying Pass is, say that contacting dealers for them is coming with the Buying Pass and is not available yet, give no date, and do not describe it as something they can buy now.",
  ],
  alert: [],
};
