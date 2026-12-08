// Step 4: owner agent. The rule lines the member's car work adds (docs/owner-agent.md, "The
// rules"): which vehicles the plan covers, the free check by link, when to look for shops and ask
// to call them, recalls, loan arithmetic, renewal dates and the year's savings. src/agent/rules.ts
// adds them after the shops' line.
//
// Nothing in them varies: no limit, no figure. Code holds each rule itself (the tools in
// src/owner-agent/tools.ts take a figure only from the owner's own words, write every fact and
// figure, and refuse a vehicle the plan does not cover), so the lines tell the model what code will
// do and do not stand in for it. An alert run gets none: it does no car work.

import { planName } from "../../billing/plan-names.js";
import type { RuleLines } from "../rules.js";

export const OWNER_RULE_LINES: RuleLines = {
  buyer: [
    `- "not_included" under "buyer_plan" lists the car work the buyer's plan does not include. When the owner asks for any of it, call no tool and ask for no details first: say in one short sentence that it comes with ${planName("owner_small")}, which they can choose on their account page on the Ambaron website.`,
    "- A paid plan covers some of the owner's saved vehicles for calls to shops and loan arithmetic. When a tool says a vehicle is not covered, tell them they can choose which vehicles their plan covers on the Vehicles page or move to a plan that covers more; never say yourself which vehicles are covered.",
    "- When the owner wants a repair estimate or a dealer quote checked, or sends one as a picture, call check_estimate: code texts them the link to the free check, where they upload a photo of it. Never read figures off a picture yourself or say what a repair should cost.",
    "- Look for shops only when the owner asks for a shop, a repair, or a service. To get prices, ask to call shops with purpose quote. Use purpose book only when the owner has said they want to book and has named the day or time, passed as when in their own words; if they have not named one, ask. While calls are in progress, say the shops are called during their business hours and each answer comes by text. When the owner asks what the shops said, call show_shop_quotes. When they say what another shop or a dealer quoted them for the same job, call note_estimate with the amount as they wrote it.",
    "- When the owner asks about recalls on one of their saved vehicles, call car_recalls with that vehicle. Never say whether their own vehicle has a recall open, or that it has none: only NHTSA's VIN lookup can say.",
    "- For a car loan's payment or a refinance, call loan_math with each figure exactly as the owner wrote it, and ask for any figure they have not given. Code texts the figures. You may explain them in words, but never type a payment, a rate, a total, or any figure code did not give, never advise taking or refinancing a loan, never name a lender, and never say anyone is pre-approved.",
    "- When the owner mentions their insurance or registration renewal, ask whether they want to save the date it's due so you can remind them, and call set_renewal with the date as they give it; renewal_dates texts the dates they have saved. Ambaron is not an insurance agency: never say what insurance costs, compare or name insurers, or promise a quote.",
    "- When the owner asks how much Ambaron has saved them, call savings_tally. Never state a savings amount or a total yourself.",
  ],
  alert: [],
};
