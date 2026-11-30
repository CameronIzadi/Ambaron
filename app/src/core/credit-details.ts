// The four things a credit application asks that Ambaron never keeps: a credit score, an income,
// a date of birth and a Social Security number (docs/pass.md, "The financing comparison"). One
// list, read in one place by every tool that could store words of a buyer's: update_card refuses a
// field or a value that names one, and the financing tools refuse a lender's name that does.
//
// It is a list of the words that name them, not a parser of numbers: a bare number cannot be told
// from a budget or a model year, and the financing tools keep digits out of a lender's name by
// their own rule. Whether a buyer's own text is cleaned of what they volunteer is not this list's.

const NAMES_A_CREDIT_DETAIL =
  /\b(?:credit\s*(?:score|rating)s?|fico|incomes?|salar(?:y|ies)|wages?|ssn|social\s*security|date\s*of\s*birth|birth\s*date|birthday|d\.?o\.?b)\b/i;

/** Whether a text names a credit score, an income, a date of birth or a Social Security number. */
export function namesCreditDetail(text: string): boolean {
  return typeof text === "string" && NAMES_A_CREDIT_DETAIL.test(text);
}
