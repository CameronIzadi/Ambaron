// The buyer's whole journey on one machine, with nothing connected (scripts/demo-journey.ts):
// sign-up, a saved search read back with photo cards, questions about the cars, scheduled
// checks and their alerts, the month's allowance, a paid plan, and STOP and START. The clock is the
// script's own, so a week of checks takes a few seconds.
//
// Usage: npm run demo

import { runDemo } from "./demo-journey.js";

await runDemo({ print: (line) => console.log(line) });
console.log(
  "\nNothing left this machine: the texting, listings and payment providers here are stand-ins, and the model is a script.\n",
);
