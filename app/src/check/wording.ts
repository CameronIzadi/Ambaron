// Every word a visitor reads about a finding is written here, by code, from the finding's own
// figures and words (docs/check.md). None of it is model output, and a label read from a page
// is the only text of the document's own that reaches a sentence, in quotation marks. The owner
// approves each sentence before it reaches a visitor, so change one only with him.
//
// The register: plain, present tense, sentence case; a figure in dollars, with cents only where
// the cents are not zero; what the finding is, then what it means for the person. A finding
// says the numbers do not agree or a rule applies, never why: no intent is stated of anyone.

import type { Finding, FindingCode } from "./types.js";

/** The word shown beside a finding of each severity. */
export const CHECK = "Check";
export const NOTE = "Note";

export interface FindingWords {
  severity: typeof CHECK | typeof NOTE;
  title: string;
  sentence: string;
}

/** The sentence that ends every finding where two figures on the page disagree. */
export const ASK_WHICH = "Ask which figure is right before you agree to it.";

/** Cents as dollars: "$1,299", or "$1,299.50" when the cents are not zero. */
export function dollars(cents: number): string {
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError("an amount in words must be whole cents");
  }
  const sign = cents < 0 ? "-" : "";
  const absolute = Math.abs(cents);
  const whole = Math.floor(absolute / 100).toLocaleString("en-US");
  const fraction = absolute % 100;
  return fraction === 0
    ? `${sign}$${whole}`
    : `${sign}$${whole}.${String(fraction).padStart(2, "0")}`;
}

/**
 * Basis points as a percentage with no trailing zeros, to `places` decimals at most: 690 is
 * "6.9%", 687.5 "6.875%", 312 to one place "3.1%". Worked in whole numbers.
 */
export function percent(basisPoints: number, places = 4): string {
  if (!Number.isFinite(basisPoints)) {
    throw new RangeError("a rate in words must be a number");
  }
  const scale = 10 ** places;
  const units = Math.round((basisPoints / 100) * scale);
  const whole = Math.floor(Math.abs(units) / scale);
  const fraction = String(Math.abs(units) % scale)
    .padStart(places, "0")
    .replace(/0+$/, "");
  const sign = units < 0 ? "-" : "";
  return fraction === "" ? `${sign}${whole}%` : `${sign}${whole}.${fraction}%`;
}

/** A count in thousandths as a plain number: 1500 is "1.5", 2000 is "2". */
export function quantity(milli: number): string {
  const sign = milli < 0 ? "-" : "";
  const absolute = Math.abs(milli);
  const fraction = String(absolute % 1000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  const whole = Math.floor(absolute / 1000).toLocaleString("en-US");
  return fraction === "" ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
}

/** "a", "a and b", "a, b, and c". */
function list(items: readonly string[]): string {
  if (items.length <= 1) {
    return items.join("");
  }
  if (items.length === 2) {
    return `${items[0]} and ${items[1]}`;
  }
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

/** The names of the fields fields_unreadable can carry, as words. */
export const FIELD_WORDS: Readonly<Record<string, string>> = {
  price: "the price",
  fees: "the fees",
  add_ons: "the add-ons",
  trade_in: "the trade-in",
  taxes: "the taxes and state fees",
  subtotal: "the subtotal",
  total: "the total",
  down_payment: "the down payment",
  amount_financed: "the amount financed",
  apr: "the rate",
  term: "the term",
  monthly_payment: "the monthly payment",
  finance_charge: "the finance charge",
  total_of_payments: "the total of payments",
  parts: "the parts lines",
  labour: "the labour lines",
};

/** The add-on kinds the CFPB calls optional, as words: with an article, and bare. */
const OPTIONAL_KINDS: Readonly<Record<string, readonly [string, string]>> = {
  service_contract: ["a service contract", "a service contract"],
  gap: ["GAP coverage", "GAP coverage"],
  credit_insurance: ["credit insurance", "credit insurance"],
};

/** The titles, one for each code. */
export const TITLES: Readonly<Record<FindingCode, string>> = {
  lines_do_not_add_up: "Lines and subtotal differ",
  total_does_not_add_up: "Total differs from its lines",
  tax_does_not_match_rate: "Tax above its own rate",
  amount_financed_does_not_add_up: "Amount financed differs",
  payment_does_not_match_terms: "Payment differs from its terms",
  finance_charge_does_not_match: "Finance charge differs",
  payment_not_checkable: "Payment not checked",
  line_does_not_multiply: "Line does not multiply",
  doc_fee_above_cap: "Documentation fee above the cap",
  doc_fee_between_tiers: "Documentation fee between two caps",
  doc_fee_above_enforcement_level: "Documentation fee above the enforcement level",
  doc_fee_needs_cost_filing: "Documentation fee needs a cost filing",
  doc_fee_against_typical: "Dealer fees",
  add_ons_found: "Add-ons",
  add_on_usually_optional: "Usually optional",
  california_add_on_rules: "California's add-on rules",
  market_adjustment: "Market adjustment",
  florida_tax_differs: "Tax differs from Florida's",
  florida_state_fees_outside_range: "Title and registration",
  state_base_tax: "State sales tax",
  no_state_tax_finding: "Tax not checked",
  shop_fees_share: "Shop fees",
  florida_fee_statement_missing: "Florida's fee statement",
  labour_taxed_where_exempt: "Labour taxed",
  whole_bill_taxed_as_expected: "Tax on the whole bill",
  labour_rate: "Labour rate",
  fields_unreadable: "Not read",
};

/** The fixed sentence of Florida's repair statement, as s. 559.905(1)(h) begins it. */
export const FLORIDA_STATEMENT_SENTENCE =
  'Florida requires an estimate that charges for shop supplies or waste removal to carry a statement beginning "This charge represents costs and profits to the motor vehicle repair facility" (s. 559.905(1)(h)), and this estimate does not show it.';

/** A fault in the checks, not in the visitor's page: a figure or word a sentence needs is missing. */
export class WordingFault extends Error {}

function reader(finding: Finding, share: boolean) {
  const figure = (name: string): number => {
    const value = finding.figures[name];
    if (value === undefined || !Number.isFinite(value)) {
      throw new WordingFault(`${finding.code} has no figure ${name}`);
    }
    return value;
  };
  const has = (name: string): boolean => finding.figures[name] !== undefined;
  const word = (name: string): string => {
    const value = finding.words[name];
    if (value === undefined || value === "") {
      throw new WordingFault(`${finding.code} has no word ${name}`);
    }
    return value;
  };
  const maybe = (name: string): string | undefined => {
    // A share drops every label read off the page: the sentence takes its label-free form.
    if (share && name === "label") {
      return undefined;
    }
    const value = finding.words[name];
    return value === undefined || value === "" ? undefined : value;
  };
  const money = (name: string) => dollars(figure(name));
  const apart = (name: string) => dollars(Math.abs(figure(name)));
  return { figure, has, word, maybe, money, apart };
}

function sentenceOf(finding: Finding, share: boolean): string {
  const { figure, has, word, maybe, money, apart } = reader(finding, share);
  switch (finding.code) {
    case "lines_do_not_add_up": {
      const lead = {
        parts: "The parts lines add up to",
        labour: "The labour lines add up to",
        whole: "The parts, labour, and fees add up to",
      }[maybe("part") ?? ""];
      const subtotal =
        maybe("part") === "parts"
          ? "the parts subtotal"
          : maybe("part") === "labour"
            ? "the labour subtotal"
            : "the subtotal";
      return `${lead ?? "The lines above the subtotal come to"} ${money("linesCents")}, and ${subtotal} printed is ${money("printedCents")}, ${apart("differenceCents")} apart. ${ASK_WHICH}`;
    }
    case "total_does_not_add_up":
      return `The lines on this page add up to ${money("linesCents")}, and the total printed is ${money("printedCents")}, ${apart("differenceCents")} apart. ${ASK_WHICH}`;
    case "tax_does_not_match_rate": {
      const label = maybe("label");
      const line = label === undefined ? "The tax line" : `The "${label}" line`;
      return `${line} is ${money("taxCents")}, more than its printed rate of ${percent(figure("rateBp"))} on everything before tax, ${money("baseCents")}, which comes to ${money("mostCents")}. Ask how the tax was worked out.`;
    }
    case "amount_financed_does_not_add_up":
      return `The amount financed is ${money("amountFinancedCents")}, and the total less the down payment and the trade-in comes to ${money("expectedCents")}, ${apart("differenceCents")} apart. ${ASK_WHICH}`;
    case "payment_does_not_match_terms": {
      const fits = has("impliedAprBp")
        ? ` That payment fits a rate of about ${percent(Math.round(figure("impliedAprBp")), 2)}.`
        : "";
      return `At ${percent(figure("aprBp"))} for ${figure("termMonths")} months on ${money("amountFinancedCents")}, the monthly payment comes to ${money("computedCents")}, and this page shows ${money("paymentCents")}.${fits} ${ASK_WHICH}`;
    }
    case "finance_charge_does_not_match":
      return `The total of payments less the amount financed is ${money("expectedCents")}, and the finance charge printed is ${money("financeChargeCents")}, ${apart("differenceCents")} apart. ${ASK_WHICH}`;
    case "payment_not_checkable":
      if (maybe("reason") === "schedule") {
        return `This page's total of payments, ${money("totalOfPaymentsCents")}, is not ${figure("termMonths")} payments of ${money("paymentCents")}, so the payments are not all the same (a larger last payment, for one) and the payment is not checked against its rate and term. Ask for the payment schedule in writing to check it.`;
      }
      return `This page shows a monthly payment of ${money("paymentCents")} without all of its rate, term, and amount financed, so the payment is not checked against them. Ask for all three in writing to check it.`;
    case "line_does_not_multiply": {
      const label = maybe("label");
      const labour = word("line") === "labour";
      const subject =
        label === undefined ? (labour ? "A labour line" : "A parts line") : `The "${label}" line`;
      const shows = labour
        ? `${quantity(figure("quantityMilli"))} hours at ${money("unitCents")} an hour`
        : `${quantity(figure("quantityMilli"))} at ${money("unitCents")} each`;
      return `${subject} shows ${shows}, which comes to ${money("productCents")}, and its total printed is ${money("lineCents")}. ${ASK_WHICH}`;
    }
    case "doc_fee_above_cap": {
      const fee = `The ${money("feeCents")} documentation fee is above`;
      const state = word("state");
      const law = word("law");
      if (has("lowerCapCents")) {
        return `${fee} both of ${state}'s caps, ${money("capCents")} ${word("highWhen")} and ${money("lowerCapCents")} ${word("lowWhen")} (${law}), so you can ask for it to come down.`;
      }
      if (has("dollarCapCents")) {
        const lesser = `the lesser of ${money("dollarCapCents")} or ${percent(figure("percentBp"))} of the price`;
        return has("priceCents")
          ? `${fee} ${state}'s cap, ${lesser}, which on ${money("priceCents")} is ${money("capCents")} (${law}), so you can ask for it to come down to ${money("capCents")}.`
          : `${fee} ${state}'s cap, ${lesser}, so at most ${money("dollarCapCents")} (${law}), and you can ask for it to come down.`;
      }
      return `${fee} ${state}'s cap of ${money("capCents")} (${law}), so you can ask for it to come down to ${money("capCents")}.`;
    }
    case "doc_fee_between_tiers":
      return `The ${money("feeCents")} documentation fee is within ${word("state")}'s ${money("capCents")} cap ${word("highWhen")}, and above its ${money("lowerCapCents")} cap ${word("lowWhen")} (${word("law")}). Ask which applies to this dealer.`;
    case "doc_fee_above_enforcement_level":
      return `The ${money("feeCents")} documentation fee is above ${money("levelCents")}, the level at or below which ${word("state")}'s Secretary of State takes no enforcement action (${word("law")}), so you can ask for it to come down to ${money("levelCents")}.`;
    case "doc_fee_needs_cost_filing":
      return `The ${money("feeCents")} documentation fee is above ${money("levelCents")}, the most ${word("state")} presumes reasonable; a dealer that charges more first files a cost analysis with the state's Office of Consumer Credit Commissioner (${word("law")}). Ask whether this dealer has filed one.`;
    case "doc_fee_against_typical":
      return `The dealer's own fees on this quote come to ${money("dealerFeesCents")}. Florida does not cap them, and Florida dealers' own fees typically come to ${money("typicalLowCents")} to ${money("typicalHighCents")}.`;
    case "add_ons_found": {
      const count = figure("count");
      return count === 1
        ? `This quote includes 1 add-on product, ${money("totalCents")}, priced apart from the car, so it can be discussed on its own.`
        : `This quote includes ${count} add-on products, together ${money("totalCents")}, priced apart from the car, so each can be discussed on its own.`;
    }
    case "add_on_usually_optional": {
      const kind = OPTIONAL_KINDS[word("kind")];
      if (kind === undefined) {
        throw new WordingFault("add_on_usually_optional has a kind with no words");
      }
      const label = maybe("label");
      const lead =
        label === undefined
          ? `The ${money("amountCents")} for ${kind[1]} is optional in most situations, the CFPB says.`
          : `The "${label}" line, ${money("amountCents")}, is ${kind[0]}, which the CFPB says is optional in most situations.`;
      return `${lead} Unless the contract says it is required, you can decline it.`;
    }
    case "california_add_on_rules": {
      const parts = [
        "In California, a dealer selling on credit gives you a separate signed list of each add-on's price, with the monthly payment both with and without them (Civ. Code 2982.2).",
      ];
      if (figure("carsAct") === 1) {
        parts.push(
          "Since 1 October 2026, every add-on is also disclosed to you as optional, in writing and out loud (the CARS Act).",
        );
      }
      if (figure("nitrogen") === 1) {
        parts.push(
          "The DMV names nitrogen fills that add no benefit among the add-ons a dealer may not charge for.",
        );
      }
      return parts.join(" ");
    }
    case "market_adjustment":
      return `The ${money("amountCents")} market adjustment is part of the car's price, set by the dealer, and you can negotiate it like the rest of the price.`;
    case "florida_tax_differs": {
      const low = figure("expectedLowCents");
      const high = figure("expectedHighCents");
      const range = low === high ? dollars(low) : `${dollars(low)} to ${dollars(high)}`;
      return `The tax on this quote is ${money("taxCents")}. Florida's ${percent(figure("rateBp"))} sales tax and the county surtax on the first ${money("surtaxCapCents")} come to ${range} on the amounts printed here. Ask how the tax was worked out.`;
    }
    case "florida_state_fees_outside_range":
      return `The title, registration, and plate lines come to ${money("feesCents")}, more than the ${money("highCents")} Florida's own title and registration fees reach for a car. Ask what the rest is for.`;
    case "state_base_tax": {
      const state = word("state");
      const rate = percent(figure("rateBp"));
      const lead = has("priceCents")
        ? `${state}'s state sales tax on a car is ${rate}, which on a price of ${money("priceCents")} is ${money("taxCents")}.`
        : `${state}'s state sales tax on a car is ${rate}.`;
      return `${lead} Local taxes and fees are not counted in that figure.`;
    }
    case "no_state_tax_finding": {
      const state = maybe("state");
      const end = "so the tax on this quote is not checked here.";
      switch (word("reason")) {
        case "local_taxes":
          return `The tax on a car in ${state ?? "this state"} depends on local taxes as well as the state's, ${end}`;
        case "cap_or_two_rates":
          return `${state ?? "This state"} taxes a car at a rate that depends on its price, ${end}`;
        case "another_tax":
          return `${state ?? "This state"} taxes a car in its own way rather than by one sales tax rate, ${end}`;
        case "rate_understates":
          return `${state ?? "This state"} adds an excise to its sales tax on a car, ${end}`;
        default:
          return `The state whose tax applies is not known, ${end}`;
      }
    }
    case "shop_fees_share": {
      const supplies = has("suppliesCents");
      const environmental = has("environmentalCents");
      const what =
        supplies && environmental
          ? `Shop supplies (${money("suppliesCents")}) and environmental fees (${money("environmentalCents")}) come to ${money("togetherCents")}`
          : environmental
            ? `Environmental fees come to ${money("togetherCents")}`
            : `Shop supplies come to ${money("togetherCents")}`;
      return has("shareBp")
        ? `${what}, ${percent(figure("shareBp"), 1)} of this bill.`
        : `${what} on this bill.`;
    }
    case "florida_fee_statement_missing":
      return FLORIDA_STATEMENT_SENTENCE;
    case "labour_taxed_where_exempt": {
      const state = word("state");
      const rule = {
        separately_stated: `${state} does not tax repair labour shown on a line of its own`,
        service_not_taxed: `${state} does not tax repair labour`,
        used_vehicle: `${state} does not tax repair labour on a used car`,
      }[word("why")];
      if (rule === undefined) {
        throw new WordingFault("labour_taxed_where_exempt has a reason with no words");
      }
      return `A tax line on this bill, ${money("taxCents")}, comes to its printed rate of ${percent(figure("rateBp"))} on parts and labour together, ${money("baseCents")}, which suggests labour was taxed, and ${rule}. Ask how the tax was worked out.`;
    }
    case "whole_bill_taxed_as_expected":
      return word("when") === "parts_supplied"
        ? `The tax on this bill covers parts and labour together, which is how ${word("state")} taxes a repair when the shop supplies the parts.`
        : `The tax on this bill covers parts and labour together, which is how ${word("state")} taxes a repair.`;
    case "labour_rate":
      return `The labour rate on this bill is ${money("rateCents")} an hour.`;
    case "fields_unreadable": {
      const names = word("fields")
        .split(",")
        .map((name) => {
          const words = FIELD_WORDS[name];
          if (words === undefined) {
            throw new WordingFault("fields_unreadable names a field with no words");
          }
          return words;
        });
      return `Some figures on this page cannot be read: ${list(names)}. The checks that need them are left out, and a clearer photo of those lines lets them be checked.`;
    }
  }
}

/**
 * A finding's words: its severity's word, its title and its one sentence. Throws WordingFault
 * when the finding lacks a figure or word its sentence needs, which is a fault in the checks.
 * With `share`, for the share page and the card, no label read off the page reaches a sentence:
 * "The tax line", "A parts line" and "The {amount} for {kind}" stand in for it.
 */
export function findingWords(finding: Finding, options: { share?: boolean } = {}): FindingWords {
  return {
    severity: finding.severity === "check" ? CHECK : NOTE,
    title: TITLES[finding.code],
    sentence: sentenceOf(finding, options.share === true),
  };
}
