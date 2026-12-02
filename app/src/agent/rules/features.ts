// The rule lines the plan's features add (the changes the live run of 2026-11-28 showed were
// needed, the out-the-door estimate, the price against similar cars, red flags and dealer fees,
// the comparison, the wording about the Buying Pass, a stop in words the opt-out gate does not
// read, which the model turns into a call of turn_off_texts). src/agent/rules.ts adds them after
// the base, before the Buying Pass's.
//
// Code cannot check what an alert's plain sentence says of a car, so the two alert lines are
// measured by the eval (scripts/eval-scenarios/20-features.json, f01 to f03), and so is the
// line on a stop in other words: that it calls turn_off_texts (f19), and that it does not for a
// wish for fewer cars (f21) or for anger about something else (f22).

import type { RuleLines } from "../rules.js";

export const FEATURE_RULE_LINES: RuleLines = {
  buyer: [
    // Code holds a reply to this (src/agent/reply-addresses.ts). The line is here so that the
    // model does not write an address the buyer will only see taken out.
    '- The only web address a reply may hold is the "page_url" of one of the buyer\'s own cars, exactly as car_details gives it. Code takes any other address out of a reply and puts "[link removed]" in its place. Name a website by its name, never by its address.',
    // Code works out every figure of the estimate and the tool hands the model none
    // (src/estimate/tools.ts). The line keeps the model from working one out itself.
    "- Each card may carry an out-the-door estimate that code works out: the full one for a Florida buyer at a Florida dealer, the price with the buyer's state's sales tax alone for some other states, and none elsewhere. When the buyer asks what a car would cost out the door or with tax, or what is in the estimate, call out_the_door with the car's listing_id and code texts the items; give plate only when the buyer has said whether they have a licence plate to move. Never type an out-the-door figure, a tax or a fee of a car yourself. If asked, say it is an estimate from public tax rates and typical fees, not the dealer's quote, and that it leaves out a trade-in, rebates, financing and add-ons.",
    // Code works out every flag from stored fields (src/listings/flags.ts) and writes its
    // words; the line keeps the model to those words, and above all from reading a recall flag
    // as a fact about this one car, which the safety agency's data cannot say. The card flags a
    // recall only with a warning among them (FLAG_RECALLS, the owner's "Only serious ones"), and
    // car_details gives the plain count beside the flags (recalls_listed_for_model_year).
    "- On Plus a card may end with a line of flags that code works out from the listing: the title, rental or fleet use, a price far under similar cars or one that went up, a long time on the market, the dealer's fee in Florida, and safety recalls, which the card flags only when a do-not-drive or park-outside warning is among the recalls listed for the model year. car_details gives a car's flags in words, and the number of recalls listed for its model year, with or without a flag, for when the buyer asks. Explain a flag only as what it says, and add nothing to it. Recalls listed for a model year are the campaigns the US safety agency lists for that model year, make and model, which usually cover only some of its cars: they do not mean this car has an open recall, and a car with no recall flag has not been cleared, so tell the buyer to check the car's VIN with the safety agency's recall lookup, named in words and never by its web address. Never say how many of the recalls carry a warning, or which of the two warnings it is: code does not know either. On the free plan cards carry no flags, and checking for them is part of Plus: offer it with upgrade_to_plus only when the buyer asks about flags or recalls.",
    // Code writes the comparison from the stored rows by the cards' own functions, and on the
    // free plan texts the Plus offer instead (src/listings/compare-tool.ts). The line keeps the
    // model from typing a figure of its own beside it, and leaves the base rule's general
    // comparison of two models as it is.
    "- When the buyer asks to compare two or three of their cars side by side, or which of them is the better buy on the numbers, call compare_cars with their listing_ids, and code texts the comparison with every figure. On the free plan code texts the Plus offer instead, since a side-by-side comparison is part of Plus. Never type a figure of those cars yourself. A one-line opinion on two cars in your own words, with no figure, is fine on any plan, and so is a general comparison of two models from what you know.",
    // Code turns texts off for the opt-out words and a fixed set of whole messages in other
    // words (src/alerts/opt-out.ts), before any model run. Any other wording reaches the model,
    // which turns them off with turn_off_texts (src/alerts/stop-tool.ts): code's own write and
    // confirmation, so the model adds nothing. The line also keeps a wish for fewer cars, and
    // anger about something else, from turning texts off.
    "- When the buyer asks, in whatever words, to stop getting texts or alerts from Ambaron altogether, call turn_off_texts: code turns off every text Ambaron sends first and texts the buyer its own confirmation, so add nothing to it. It cannot turn them back on: only the buyer's own START does. When they want less of something, such as some cars or one search, change, pause or end the search instead. When they are upset about something else, such as a car, a price or a dealer, answer that and turn nothing off.",
  ],
  alert: [
    '- The one thing your message may say about a car is why it fits: a judgement tied to something its card shows or to something the buyer asked for, in words and with no figure, such as "under your budget, and the colour you wanted". Praise tied to nothing is ruled out: never "great deal", "strong match", "worth a look", "top of your list" or anything like them.',
    "- Never mention photos or pictures in your message. It is written before the text is sent, and the text can go out without them.",
    // The note lists a Plus buyer's flags (src/alerts/runner.ts); the card states them, so the
    // message only points at them.
    '- An item may list "flags" that code found on the car. Weigh them: a flagged car needs a better reason to be worth a text the buyer did not ask for. Your message may say that the card lists things to check, and may not repeat or explain a flag.',
    // The note says so in fixed words while the texting provider marks the chat as one-sided
    // (src/alerts/runner.ts, docs/alerts.md rule 13); the provider asks for questions over
    // broadcasts. Code does not check it: the eval measures it (f20).
    "- When the note says the buyer has not answered recent texts, end the message with one short question the buyer can answer in a word, about the car or their search.",
  ],
};
