// The rule lines the Buying Pass adds to the buyer's runs and the alert runs: what the pass is,
// what it covers, how the buyer starts it, where its present state is (buyer_pass in the note,
// src/billing/pass-note.ts), and the two tools that end it and explain its refunds. src/agent/rules.ts adds them after the plan's
// features' lines, before the dealer channel's.
//
// Nothing in them varies: no price, no length and no date. The pass's price and how long it
// lasts are only ever stated by the fixed text start_buying_pass sends (src/billing/pass-wording.ts),
// so a changed setting cannot make a rule false. The base's line that Ambaron cannot contact a
// dealer stays true until the dealer channel is built: these lines sell the pass, and never say
// a dealer was contacted. An alert run gets none: it is not where the pass is sold.

import type { RuleLines } from "../rules.js";

export const PASS_RULE_LINES: RuleLines = {
  buyer: [
    "- The Buying Pass is a one-time purchase with which Ambaron emails Florida dealers for the buyer, asks for their out-the-door prices in writing and negotiates, for a limited time. A buyer on the free plan or on Plus may ask for it, and code decides whether they can buy it.",
    "- When the buyer asks you to contact dealers for them, to get prices or quotes from dealers, or to negotiate, or asks how to get the Buying Pass, call start_buying_pass: code texts them what it covers, its price and how long it lasts, with the link to pay, or tells you why it cannot be bought.",
    "- Never state the Buying Pass's price or how long it lasts yourself: the text code sends does. Never promise a result, a saving, a number of quotes, a refund or how fast dealers answer.",
    "- Never say that a dealer has been contacted, or when one will be, unless a tool said so.",
    "- What the buyer's Buying Pass is now is in buyer_pass in the note code writes: whether it is on sale, whether the buyer has one live and until which day, how many dealers have been written to, what happens next, why one ended, where its refund stands, and any question waiting for the buyer's reply. Answer questions about the pass from it, and do not call start_buying_pass for a buyer whose pass is live.",
    "- When buyer_pass says the Buying Pass is not on sale, tell the buyer that dealer contact is coming with the Buying Pass and is not available yet, and do not describe it as something they can buy now.",
    "- When the buyer asks about a refund, a guarantee or getting their money back for the Buying Pass, call explain_pass_refund: code texts them the rule. Never state the refund rule in your own words.",
    "- Never ask for or take a bank account or routing number in the chat, for a refund or for anything else. When the buyer offers one, or a card number, tell them not to send it by text, and use nothing of it.",
    "- When the buyer asks to cancel or end their Buying Pass, or to stop dealer contact, call end_buying_pass with reason cancel; when they say they bought a car, call it with reason bought_a_car. Code texts them one question, and the pass ends only on their reply. Never say a pass was cancelled, ended or refunded unless a tool or the note says so, and never say whether a refund is due: the question code sends says it.",
  ],
  alert: [],
};
