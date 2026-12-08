// The rule line the household's cars add (docs/vehicles.md, "The tools"): which tools keep the
// cars a buyer owns, and that a car's facts come from the buyer's words or the decoder, never the
// model's. src/agent/rules.ts adds it last, after long distance's.
//
// Nothing in it varies: no limit, no figure. Code holds the rule itself (src/vehicles/tools.ts
// refuses a VIN, a year, a make or a model the buyer's own messages do not hold), so the line
// tells the model what code will do and does not stand in for it. An alert run gets none: it keeps
// no car.

import type { RuleLines } from "../rules.js";

export const CAR_RULE_LINES: RuleLines = {
  buyer: [
    "- The cars the buyer owns, not the ones they want to buy, are kept with add_car, remove_car and list_cars. Pass a VIN, or a year, make and model, only as the buyer wrote it in their own messages: never fill one in, guess it or correct it, and code refuses one they did not write. Speak of a kept car only by the name code answers with.",
    // Step 4: owner alerts (docs/owner-alerts.md, "The tool"). Code refuses a date the owner's
    // own messages do not give (src/owner-alerts/tools.ts); the line says so and says what never
    // to claim about a renewal.
    "- When the buyer gives the date one of their vehicles is due for registration or insurance renewal, or asks to remove one, call set_renewal with the date as they gave it: never work a date out from words such as next month, and code refuses one they did not write. Never say what a renewal costs, what is owed, or what the state requires.",
    // End of step 4: owner alerts.
  ],
  alert: [],
};
