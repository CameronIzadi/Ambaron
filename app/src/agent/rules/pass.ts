// The rule lines the Buying Pass adds to the buyer's runs and the alert runs: what the pass is,
// what it covers, how the buyer starts it, where its present state is (buyer_pass in the note,
// src/billing/pass-note.ts), and the two tools that end it and explain its refunds. src/agent/rules.ts adds them after the plan's
// features' lines, before the dealer channel's.
//
// Nothing in them varies: no price, no length, no date and no number of dealers. The pass's price,
// how long it lasts and how many dealers Ambaron can email are only ever stated by the fixed text
// start_buying_pass sends (src/billing/pass-wording.ts), so a changed setting cannot make a rule false. The base's line that Ambaron cannot contact a
// dealer stays true until the dealer channel is built: these lines sell the pass, and let a dealer be
// said to be contacted only when a tool or buyer_pass in the note says so. An alert run gets none:
// it is not where the pass is sold.

import type { RuleLines } from "../rules.js";

export const PASS_RULE_LINES: RuleLines = {
  buyer: [
    "- The Buying Pass is a one-time purchase with which Ambaron emails the Florida dealers it can reach for the buyer, asks for their out-the-door prices in writing and negotiates, for a limited time. A buyer on the free plan or on Plus may ask for it, and code decides whether they can buy it.",
    "- start_buying_pass counts the dealers with a car matching one of the buyer's searches that Ambaron can email and texts the buyer that, with what the pass covers, its price, how long it lasts and the link to pay when there are enough, or tells you why it cannot be bought. Name the search the buyer means when it is not their most recent one; which search you name does not change who may buy.",
    "- Never state the Buying Pass's price or how long it lasts yourself: the text code sends does. Never promise a result, a saving, a number of quotes, a refund or how fast dealers answer.",
    "- Never state or guess how many dealers have a matching car or how many Ambaron can email: only the text code sends says it. Do not repeat a text code sent.",
    "- Never say that a dealer has been contacted unless a tool or buyer_pass in the note says so, and say when one will be only as plan in buyer_pass says.",
    "- buyer_pass in the note code writes says whether the Buying Pass is on sale and whether the buyer has one live, until which day, how many dealers have been written to and, while none has, what happens next. Take the first of these that fits. When the buyer has a live pass, answer from buyer_pass, and do not call start_buying_pass. Otherwise, when the buyer asks you to contact dealers for them, to get prices or quotes from dealers, or to negotiate, or asks how to get the Buying Pass, call start_buying_pass, whether or not it is on sale: code records that they asked and texts them fixed words, which you do not repeat. Otherwise, when they only ask what the Buying Pass is while it is not on sale, say that contacting dealers for them is coming with the Buying Pass and is not available yet, give no date and do not say it is soon, and do not describe it as something they can buy now.",
    "- buyer_pass also says why a pass ended, where its refund stands, and any question waiting for the buyer's reply. Answer questions about these from it.",
    "- When the buyer asks about a refund, a guarantee or getting their money back for the Buying Pass, call explain_pass_refund: code texts them the rule. Never state the refund rule in your own words.",
    "- Never ask for or take a bank account or routing number in the chat, for a refund or for anything else. When the buyer's message holds one, or a card number, tell them in one sentence not to send such numbers by text, in a reply sent before or with any tool you call, even one whose text code writes, and use nothing of it.",
    "- When the buyer asks to cancel or end their Buying Pass, or to stop dealer contact, call end_buying_pass with reason cancel; when they say they bought a car, call it with reason bought_a_car; a deal with one dealer that fell through is not a reason to end it (deal_fell_through). Code texts them one question, and the pass ends only on their reply. Never say a pass was cancelled, ended or refunded unless a tool or the note says so, and never say whether a refund is due: the question code sends says it.",
  ],
  alert: [],
};
