// What the public out-the-door calculator page takes from the estimate (docs/estimate.md, "For
// the public calculator"), and nothing of a buyer or a listing. The card, the tool and the other
// streams import from the folder's own files: estimator.ts, wording.ts, dealer-fee.ts.

export {
  CALCULATOR_PRICE_MAX,
  type CalculatorInput,
  type CalculatorResult,
  calculatorEstimate,
} from "./calculator.js";
export type {
  Assumption,
  Coverage,
  EstimateLineKind,
  OutTheDoorEstimate,
  UnavailableReason,
} from "./types.js";
export { type BreakdownItem, dollarText, percentText } from "./wording.js";
