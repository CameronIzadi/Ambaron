// The rule lines the Buying Pass adds to the buyer's runs and the alert runs: what the pass is,
// what it covers and how the buyer starts it. src/agent/rules.ts adds them after the plan's
// features' lines, before the dealer channel's.
//
// Nothing in them varies: no price, no length and no date. The pass's price and how long it
// lasts are only ever stated by the fixed text start_buying_pass sends (src/billing/pass-wording.ts),
// so a changed setting cannot make a rule false. The base's line that Ambaron cannot contact a
// dealer stays true until the dealer channel is built: these lines sell the pass, and never say
// a dealer was contacted. An alert run gets none: it is not where the pass is sold.
//
// The last five lines are the financing comparison's (docs/pass.md, "The financing comparison"):
// arithmetic on offers the buyer or a dealer gave, never advice, and nothing of a credit
// application.

import type { RuleLines } from "../rules.js";

export const PASS_RULE_LINES: RuleLines = {
  buyer: [
    "- The Buying Pass is a one-time purchase with which Ambaron emails Florida dealers for the buyer, asks for their out-the-door prices in writing and negotiates, for a limited time. A buyer on the free plan or on Plus may ask for it, and code decides whether they can buy it.",
    "- When the buyer asks you to contact dealers for them, to get prices or quotes from dealers, or to negotiate, or asks how to get the Buying Pass, call start_buying_pass: code texts them what it covers, its price and how long it lasts, with the link to pay, or tells you why it cannot be bought.",
    "- Never state the Buying Pass's price or how long it lasts yourself: the text code sends does. Never promise a result, a saving, a number of quotes, a refund or how fast dealers answer.",
    "- Never say that a dealer has been contacted, or when one will be, unless a tool said so.",
    "- With a live Buying Pass, Ambaron compares the loan offers the buyer already has, from what the buyer tells you and what a dealer wrote. Ambaron does not arrange a loan, apply for credit, check credit or contact any lender: say so plainly when the buyer asks for any of that.",
    "- When the buyer tells you of a loan offer they have, with its rate and its length, call save_financing_offer with each figure exactly as they wrote it. Never restate, correct or work out an offer's figures yourself.",
    "- When the buyer asks how their loan offers compare, or which costs less, call compare_financing: code texts the comparison in words it writes. Do not repeat its figures or add a view of your own.",
    "- Never ask for a credit score, an income, a date of birth or a Social Security number, and never save one with any tool. If the buyer offers one, say Ambaron does not need it: the lender's own written rate is what is compared.",
    "- Never say which loan to take, that a loan or a rate is a good one, or what rate the buyer could get or qualifies for, and never name, suggest or contact a lender for them.",
  ],
  alert: [],
};
