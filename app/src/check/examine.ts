// What code does with a reading, as the service is handed it (`CheckExaminer` in service.ts): the
// reading made plain (normalize.ts), then checked by the car quote's or the repair's own checks
// against the state tables (rules.ts). The business's state is the one printed on the page, as
// read; when it was not read, no state's rule is applied.

import { normalizeCarQuote, normalizeRepair } from "./normalize.js";
import { checkCarQuote } from "./quote-checks.js";
import { checkRepair } from "./repair-checks.js";
import type { CheckExaminer } from "./service.js";
import type { TextField } from "./types.js";

/** A state as two capital letters, or "" when it was not read as one. */
export function stateOf(field: TextField): string {
  const value = field.state === "read" ? (field.value ?? "").trim().toUpperCase() : "";
  return /^[A-Z]{2}$/.test(value) ? value : "";
}

export const codeExaminer: CheckExaminer = {
  carQuote(raw, context) {
    const reading = normalizeCarQuote(raw);
    const findings = checkCarQuote(reading, {
      dealerState: stateOf(reading.dealer.state),
      buyerZip: context.buyerZip,
      asOf: context.asOf,
    });
    return { reading, findings };
  },
  repair(raw, context) {
    const reading = normalizeRepair(raw);
    const findings = checkRepair(reading, {
      shopState: stateOf(reading.shop.state),
      asOf: context.asOf,
    });
    return { reading, findings };
  },
};
