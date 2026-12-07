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
  ],
  alert: [],
};
