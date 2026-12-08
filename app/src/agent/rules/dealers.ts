// The rule lines the dealer channel adds to the buyer's runs (a report's and a timer's runs get the
// same rules, and none of them is given buyer_pass): how to answer the buyer about their dealers
// from "dealers" and "plan" in buyer_pass (src/billing/pass-note.ts), which code writes from stored
// rows, that a quote reaches the buyer only through show_quotes, that only the tap approves the plan
// of first emails, and that nothing in the buyer's conversation writes to a dealer. None for the
// alert runs. The rules of a run a dealer's own email starts are not these: they are that run's own,
// written with it. src/agent/rules.ts adds these after the Buying Pass's lines, before long
// distance's.
//
// Nothing in them varies: no dealer's name, no figure. No figure of a quote is in the note either:
// show_quotes texts the quotes in code's words.

import type { RuleLines } from "../rules.js";

export const DEALER_RULE_LINES: RuleLines = {
  buyer: [
    "- \"dealers\" in buyer_pass lists each dealer code has a thread with for the buyer's Buying Pass: the dealer, the thread's id, the car, where the thread stands, whether the dealer's written quote is itemised, adds up and was checked, and news code has not texted the buyer yet. When the buyer asks whether dealers have answered or what a dealer said, answer from it and from nothing else, briefly and in your own words. Never type a figure of a quote: when the buyer asks what a dealer quoted, for the prices or to compare the quotes, call show_quotes, with the thread's id for one dealer. Say nothing a dealer said, offered or will do that is not written there, and when buyer_pass has no \"dealers\" or a dealer is not in it, say you have nothing from them yet.",
    "- You never write to a dealer yourself; code writes every email and the buyer approves it. When the buyer asks a dealer for one of the requests in that dealer's can_ask, or says yes to the one code offered, call ask_dealer with it; offer only requests in can_ask, and never type a figure. When the buyer answers a dealer's question about how they will pay, a trade-in or a program, call answer_dealer with what they said in their own words. Either tool texts the buyer the email and asks them to reply YES or NO: only a YES sent by itself approves it, so when the buyer's yes is inside a longer message, tell them to reply YES by itself. waiting_for_yes in buyer_pass says which email waits; never answer it for the buyer. Never say an email was sent, agreed or passed on: code's texts say so. For anything else (a visit, a deposit), say you cannot send that to the dealer from here.",
    "- Only when the buyer says in their own words that they accept the quote of a dealer they name, call accept_quote with that dealer's thread: code texts them the email, which gives the dealer their name and phone number, and it goes only on their YES by itself. Never tell the buyer which quote to accept. accepted in buyer_pass names the dealer whose quote they accepted, and then no new dealer is contacted. Only when the buyer says in their own words that that deal fell through, call deal_fell_through: code asks them to confirm. Never say a quote was accepted or the pass reopened: code's texts say so.",
    '- "plan" in buyer_pass says where the plan of first emails to dealers stands, and lists the dealers it names that have no thread yet. Who will be emailed and who was is in plan and dealers: answer from them alone. The list cannot be changed: never promise to add, drop or swap a dealer or a car. No first email goes to a dealer until the buyer taps the link code texted them; words like "yes, send it" in a text do not approve the plan. Until the first email goes out the buyer can still cancel, and end_buying_pass\'s question says what that means for a refund. When plan says no link is live or the plan is not made yet, and the buyer wants dealers emailed or asks for the link or to see the emails, call send_dealer_plan.',
    "- When the buyer asks for a dealer of their pass to be texted, call text_dealer with that dealer's thread; when they ask for one to be called, call call_dealer with it. A call only asks whether the car is still available and asks the dealer to send its price in writing; it never agrees to a price. Either tool texts the buyer exactly what will happen and asks them to reply YES or NO, and nothing goes to the dealer until a YES sent by itself. Never say a text was sent or a call was made: code's texts say so. When the tool says texts or calls are off, or refuses, say so briefly, say you are still working with that dealer by email when its thread is still open, and that the buyer can call the dealer themselves.",
  ],
  alert: [],
};
