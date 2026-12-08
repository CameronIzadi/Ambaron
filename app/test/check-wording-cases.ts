// Findings for the wording tests: one or more for every code, each as the checks make it, with
// the sentence it must read word for word. The sentences are the list the owner reads.

import type { Finding } from "../src/check/types.js";

const f = (
  code: Finding["code"],
  severity: Finding["severity"],
  figures: Record<string, number>,
  words: Record<string, string> = {},
): Finding => ({ code, severity, figures, words, source: null });

export const WORDING_CASES: readonly (readonly [Finding, string, string])[] = [
  [
    f("lines_do_not_add_up", "check", {
      printedCents: 3_200_000,
      linesCents: 3_149_900,
      differenceCents: 50_100,
    }),
    "Lines and subtotal differ",
    "The lines above the subtotal come to $31,499, and the subtotal printed is $32,000, $501 apart. Ask which figure is right before you agree to it.",
  ],
  [
    f(
      "lines_do_not_add_up",
      "check",
      { printedCents: 21_000, linesCents: 21_500, differenceCents: -500 },
      { part: "parts" },
    ),
    "Lines and subtotal differ",
    "The parts lines add up to $215, and the parts subtotal printed is $210, $5 apart. Ask which figure is right before you agree to it.",
  ],
  [
    f(
      "lines_do_not_add_up",
      "check",
      { printedCents: 25_000, linesCents: 22_500, differenceCents: 2_500 },
      { part: "labour" },
    ),
    "Lines and subtotal differ",
    "The labour lines add up to $225, and the labour subtotal printed is $250, $25 apart. Ask which figure is right before you agree to it.",
  ],
  [
    f(
      "lines_do_not_add_up",
      "check",
      { printedCents: 46_000, linesCents: 45_000, differenceCents: 1_000 },
      { part: "whole" },
    ),
    "Lines and subtotal differ",
    "The parts, labour, and fees add up to $450, and the subtotal printed is $460, $10 apart. Ask which figure is right before you agree to it.",
  ],
  [
    f("total_does_not_add_up", "check", {
      printedCents: 3_378_894,
      linesCents: 3_373_894,
      differenceCents: 5_000,
    }),
    "Total differs from its lines",
    "The lines on this page add up to $33,738.94, and the total printed is $33,788.94, $50 apart. Ask which figure is right before you agree to it.",
  ],
  [
    f(
      "tax_does_not_match_rate",
      "check",
      { taxCents: 500_000, rateBp: 600, baseCents: 2_868_894, mostCents: 172_134 },
      { label: "Sales Tax" },
    ),
    "Tax above its own rate",
    'The "Sales Tax" line is $5,000, more than its printed rate of 6% on everything before tax, $28,688.94, which comes to $1,721.34. Ask how the tax was worked out.',
  ],
  [
    f("tax_does_not_match_rate", "check", {
      taxCents: 500_000,
      rateBp: 687.5,
      baseCents: 2_868_894,
      mostCents: 197_236,
    }),
    "Tax above its own rate",
    "The tax line is $5,000, more than its printed rate of 6.875% on everything before tax, $28,688.94, which comes to $1,972.36. Ask how the tax was worked out.",
  ],
  [
    f("amount_financed_does_not_add_up", "check", {
      amountFinancedCents: 2_973_894,
      expectedCents: 2_873_894,
      differenceCents: 100_000,
    }),
    "Amount financed differs",
    "The amount financed is $29,738.94, and the total less the down payment and the trade-in comes to $28,738.94, $1,000 apart. Ask which figure is right before you agree to it.",
  ],
  [
    f("payment_does_not_match_terms", "check", {
      paymentCents: 59_900,
      computedCents: 56_771,
      aprBp: 690,
      termMonths: 60,
      amountFinancedCents: 2_873_894,
      impliedAprBp: 899.62,
    }),
    "Payment differs from its terms",
    "At 6.9% for 60 months on $28,738.94, the monthly payment comes to $567.71, and this page shows $599. That payment fits a rate of about 9%. Ask which figure is right before you agree to it.",
  ],
  [
    f("payment_does_not_match_terms", "check", {
      paymentCents: 40_000,
      computedCents: 59_262,
      aprBp: 690,
      termMonths: 60,
      amountFinancedCents: 3_000_000,
    }),
    "Payment differs from its terms",
    "At 6.9% for 60 months on $30,000, the monthly payment comes to $592.62, and this page shows $400. Ask which figure is right before you agree to it.",
  ],
  [
    f("finance_charge_does_not_match", "check", {
      financeChargeCents: 530_000,
      expectedCents: 532_366,
      differenceCents: -2_366,
    }),
    "Finance charge differs",
    "The total of payments less the amount financed is $5,323.66, and the finance charge printed is $5,300, $23.66 apart. Ask which figure is right before you agree to it.",
  ],
  [
    f("payment_not_checkable", "note", { paymentCents: 56_771 }),
    "Payment not checked",
    "This page shows a monthly payment of $567.71 without all of its rate, term, and amount financed, so the payment is not checked against them. Ask for all three in writing to check it.",
  ],
  [
    f(
      "payment_not_checkable",
      "note",
      { paymentCents: 25_000, termMonths: 60, totalOfPaymentsCents: 3_000_000 },
      { reason: "schedule" },
    ),
    "Payment not checked",
    "This page's total of payments, $30,000, is not 60 payments of $250, so the payments are not all the same (a larger last payment, for one) and the payment is not checked against its rate and term. Ask for the payment schedule in writing to check it.",
  ],
  [
    f(
      "line_does_not_multiply",
      "check",
      { quantityMilli: 2_000, unitCents: 4_500, productCents: 9_000, lineCents: 9_500 },
      { line: "part", label: "Brake pads" },
    ),
    "Line does not multiply",
    'The "Brake pads" line shows 2 at $45 each, which comes to $90, and its total printed is $95. Ask which figure is right before you agree to it.',
  ],
  [
    f(
      "line_does_not_multiply",
      "check",
      { quantityMilli: 1_500, unitCents: 15_000, productCents: 22_500, lineCents: 25_000 },
      { line: "labour" },
    ),
    "Line does not multiply",
    "A labour line shows 1.5 hours at $150 an hour, which comes to $225, and its total printed is $250. Ask which figure is right before you agree to it.",
  ],
  [
    f(
      "line_does_not_multiply",
      "check",
      { quantityMilli: 4_000, unitCents: 1_299, productCents: 5_196, lineCents: 5_296 },
      { line: "part" },
    ),
    "Line does not multiply",
    "A parts line shows 4 at $12.99 each, which comes to $51.96, and its total printed is $52.96. Ask which figure is right before you agree to it.",
  ],
  [
    f(
      "doc_fee_above_cap",
      "check",
      { feeCents: 89_900, capCents: 62_079 },
      { state: "Missouri", law: "RSMo 301.558" },
    ),
    "Documentation fee above the cap",
    "The $899 documentation fee is above Missouri's cap of $620.79 (RSMo 301.558), so you can ask for it to come down to $620.79.",
  ],
  [
    f(
      "doc_fee_above_cap",
      "check",
      { feeCents: 10_000, capCents: 8_500, lowerCapCents: 7_000 },
      {
        state: "California",
        law: "Cal. Veh. Code 4456.5",
        highWhen: "for a dealer in the DMV's private industry partner program",
        lowWhen: "for any other dealer",
      },
    ),
    "Documentation fee above the cap",
    "The $100 documentation fee is above both of California's caps, $85 for a dealer in the DMV's private industry partner program and $70 for any other dealer (Cal. Veh. Code 4456.5), so you can ask for it to come down.",
  ],
  [
    f(
      "doc_fee_above_cap",
      "check",
      {
        feeCents: 25_000,
        capCents: 20_000,
        dollarCapCents: 28_000,
        percentBp: 500,
        priceCents: 400_000,
      },
      { state: "Michigan", law: "MCL 492.113" },
    ),
    "Documentation fee above the cap",
    "The $250 documentation fee is above Michigan's cap, the lesser of $280 or 5% of the price, which on $4,000 is $200 (MCL 492.113), so you can ask for it to come down to $200.",
  ],
  [
    f(
      "doc_fee_above_cap",
      "check",
      { feeCents: 36_000, capCents: 35_000, dollarCapCents: 35_000, percentBp: 1_000 },
      { state: "Minnesota", law: "Minn. Stat. 168.27, subd. 31" },
    ),
    "Documentation fee above the cap",
    "The $360 documentation fee is above Minnesota's cap, the lesser of $350 or 10% of the price, so at most $350 (Minn. Stat. 168.27, subd. 31), and you can ask for it to come down.",
  ],
  [
    f(
      "doc_fee_between_tiers",
      "note",
      { feeCents: 8_000, capCents: 8_500, lowerCapCents: 7_000 },
      {
        state: "California",
        law: "Cal. Veh. Code 4456.5",
        highWhen: "for a dealer in the DMV's private industry partner program",
        lowWhen: "for any other dealer",
      },
    ),
    "Documentation fee between two caps",
    "The $80 documentation fee is within California's $85 cap for a dealer in the DMV's private industry partner program, and above its $70 cap for any other dealer (Cal. Veh. Code 4456.5). Ask which applies to this dealer.",
  ],
  [
    f(
      "doc_fee_above_enforcement_level",
      "note",
      { feeCents: 30_000, levelCents: 26_172 },
      { state: "Indiana", law: "IC 9-32-13-7" },
    ),
    "Documentation fee above the enforcement level",
    "The $300 documentation fee is above $261.72, the level at or below which Indiana's Secretary of State takes no enforcement action (IC 9-32-13-7), so you can ask for it to come down to $261.72.",
  ],
  [
    f(
      "doc_fee_needs_cost_filing",
      "note",
      { feeCents: 30_000, levelCents: 22_500 },
      { state: "Texas", law: "Tex. Fin. Code 348.006 and 7 TAC 84.205" },
    ),
    "Documentation fee needs a cost filing",
    "The $300 documentation fee is above $225, the most Texas presumes reasonable; a dealer that charges more first files a cost analysis with the state's Office of Consumer Credit Commissioner (Tex. Fin. Code 348.006 and 7 TAC 84.205). Ask whether this dealer has filed one.",
  ],
  [
    f("doc_fee_against_typical", "note", {
      dealerFeesCents: 99_900,
      typicalLowCents: 100_000,
      typicalHighCents: 130_000,
    }),
    "Dealer fees",
    "The dealer's own fees on this quote come to $999. Florida does not cap them, and Florida dealers' own fees typically come to $1,000 to $1,300.",
  ],
  [
    f("add_ons_found", "note", { count: 1, totalCents: 50_000 }),
    "Add-ons",
    "This quote includes 1 add-on product, $500, priced apart from the car, so it can be discussed on its own.",
  ],
  [
    f("add_ons_found", "note", { count: 3, totalCents: 358_900 }),
    "Add-ons",
    "This quote includes 3 add-on products, together $3,589, priced apart from the car, so each can be discussed on its own.",
  ],
  [
    f(
      "add_on_usually_optional",
      "note",
      { amountCents: 89_500 },
      { kind: "gap", label: "GAP Protection" },
    ),
    "Usually optional",
    'The "GAP Protection" line, $895, is GAP coverage, which the CFPB says is optional in most situations. Unless the contract says it is required, you can decline it.',
  ],
  [
    f(
      "add_on_usually_optional",
      "note",
      { amountCents: 249_500 },
      { kind: "service_contract", label: "Extended Service" },
    ),
    "Usually optional",
    'The "Extended Service" line, $2,495, is a service contract, which the CFPB says is optional in most situations. Unless the contract says it is required, you can decline it.',
  ],
  [
    f("add_on_usually_optional", "note", { amountCents: 39_900 }, { kind: "credit_insurance" }),
    "Usually optional",
    "The $399 for credit insurance is optional in most situations, the CFPB says. Unless the contract says it is required, you can decline it.",
  ],
  [
    f("california_add_on_rules", "note", { carsAct: 1, nitrogen: 1 }),
    "California's add-on rules",
    "In California, a dealer selling on credit gives you a separate signed list of each add-on's price, with the monthly payment both with and without them (Civ. Code 2982.2). Since 1 October 2026, every add-on is also disclosed to you as optional, in writing and out loud (the CARS Act). The DMV names nitrogen fills that add no benefit among the add-ons a dealer may not charge for.",
  ],
  [
    f("california_add_on_rules", "note", { carsAct: 0, nitrogen: 0 }),
    "California's add-on rules",
    "In California, a dealer selling on credit gives you a separate signed list of each add-on's price, with the monthly payment both with and without them (Civ. Code 2982.2).",
  ],
  [
    f("market_adjustment", "note", { amountCents: 300_000 }),
    "Market adjustment",
    "The $3,000 market adjustment is part of the car's price, set by the dealer, and you can negotiate it like the rest of the price.",
  ],
  [
    f("florida_tax_differs", "check", {
      taxCents: 225_493,
      expectedLowCents: 190_994,
      expectedHighCents: 193_994,
      surtaxLowBp: 100,
      surtaxHighBp: 100,
      rateBp: 600,
      surtaxCapCents: 500_000,
    }),
    "Tax differs from Florida's",
    "The tax on this quote is $2,254.93. Florida's 6% sales tax and the county surtax on the first $5,000 come to $1,909.94 to $1,939.94 on the amounts printed here. Ask how the tax was worked out.",
  ],
  [
    f("florida_tax_differs", "check", {
      taxCents: 150_000,
      expectedLowCents: 193_994,
      expectedHighCents: 193_994,
      surtaxLowBp: 100,
      surtaxHighBp: 100,
      rateBp: 600,
      surtaxCapCents: 500_000,
    }),
    "Tax differs from Florida's",
    "The tax on this quote is $1,500. Florida's 6% sales tax and the county surtax on the first $5,000 come to $1,939.94 on the amounts printed here. Ask how the tax was worked out.",
  ],
  [
    f("florida_state_fees_outside_range", "note", {
      feesCents: 65_000,
      lowCents: 8_000,
      highCents: 39_100,
    }),
    "Title and registration",
    "The title, registration, and plate lines come to $650, more than the $391 Florida's own title and registration fees reach for a car. Ask what the rest is for.",
  ],
  [
    f(
      "state_base_tax",
      "note",
      { rateBp: 700, priceCents: 3_000_000, taxCents: 210_000 },
      { state: "Indiana" },
    ),
    "State sales tax",
    "Indiana's state sales tax on a car is 7%, which on a price of $30,000 is $2,100. Local taxes and fees are not counted in that figure.",
  ],
  [
    f("state_base_tax", "note", { rateBp: 687.5 }, { state: "Minnesota" }),
    "State sales tax",
    "Minnesota's state sales tax on a car is 6.875%. Local taxes and fees are not counted in that figure.",
  ],
  [
    f("no_state_tax_finding", "note", {}, { reason: "local_taxes", state: "New York" }),
    "Tax not checked",
    "The tax on a car in New York depends on local taxes as well as the state's, so the tax on this quote is not checked here.",
  ],
  [
    f("no_state_tax_finding", "note", {}, { reason: "cap_or_two_rates", state: "Connecticut" }),
    "Tax not checked",
    "Connecticut taxes a car at a rate that depends on its price, so the tax on this quote is not checked here.",
  ],
  [
    f("no_state_tax_finding", "note", {}, { reason: "another_tax", state: "Georgia" }),
    "Tax not checked",
    "Georgia taxes a car in its own way rather than by one sales tax rate, so the tax on this quote is not checked here.",
  ],
  [
    f("no_state_tax_finding", "note", {}, { reason: "rate_understates", state: "Oklahoma" }),
    "Tax not checked",
    "Oklahoma adds an excise to its sales tax on a car, so the tax on this quote is not checked here.",
  ],
  [
    f("no_state_tax_finding", "note", {}, { reason: "state_not_known" }),
    "Tax not checked",
    "The state whose tax applies is not known, so the tax on this quote is not checked here.",
  ],
  [
    f("shop_fees_share", "note", {
      togetherCents: 1_500,
      suppliesCents: 1_500,
      billCents: 48_150,
      shareBp: 312,
    }),
    "Shop fees",
    "Shop supplies come to $15, 3.1% of this bill.",
  ],
  [
    f("shop_fees_share", "note", {
      togetherCents: 2_450,
      suppliesCents: 1_500,
      environmentalCents: 950,
      billCents: 48_150,
      shareBp: 509,
    }),
    "Shop fees",
    "Shop supplies ($15) and environmental fees ($9.50) come to $24.50, 5.1% of this bill.",
  ],
  [
    f("shop_fees_share", "note", { togetherCents: 950, environmentalCents: 950 }),
    "Shop fees",
    "Environmental fees come to $9.50 on this bill.",
  ],
  [
    f("florida_fee_statement_missing", "check", {}),
    "Florida's fee statement",
    'Florida requires an estimate that charges for shop supplies or waste removal to carry a statement beginning "This charge represents costs and profits to the motor vehicle repair facility" (s. 559.905(1)(h)), and this estimate does not show it.',
  ],
  [
    f(
      "labour_taxed_where_exempt",
      "check",
      { taxCents: 2_813, rateBp: 625, baseCents: 45_000 },
      { state: "Texas", why: "separately_stated" },
    ),
    "Labour taxed",
    "A tax line on this bill, $28.13, comes to its printed rate of 6.25% on parts and labour together, $450, which suggests labour was taxed, and Texas does not tax repair labour shown on a line of its own. Ask how the tax was worked out.",
  ],
  [
    f(
      "labour_taxed_where_exempt",
      "check",
      { taxCents: 2_813, rateBp: 625, baseCents: 45_000 },
      { state: "Illinois", why: "service_not_taxed" },
    ),
    "Labour taxed",
    "A tax line on this bill, $28.13, comes to its printed rate of 6.25% on parts and labour together, $450, which suggests labour was taxed, and Illinois does not tax repair labour. Ask how the tax was worked out.",
  ],
  [
    f(
      "labour_taxed_where_exempt",
      "check",
      { taxCents: 2_813, rateBp: 625, baseCents: 45_000 },
      { state: "California", why: "used_vehicle" },
    ),
    "Labour taxed",
    "A tax line on this bill, $28.13, comes to its printed rate of 6.25% on parts and labour together, $450, which suggests labour was taxed, and California does not tax repair labour on a used car. Ask how the tax was worked out.",
  ],
  [
    f("whole_bill_taxed_as_expected", "note", {}, { state: "Florida", when: "parts_supplied" }),
    "Tax on the whole bill",
    "The tax on this bill covers parts and labour together, which is how Florida taxes a repair when the shop supplies the parts.",
  ],
  [
    f("whole_bill_taxed_as_expected", "note", {}, { state: "New York", when: "always" }),
    "Tax on the whole bill",
    "The tax on this bill covers parts and labour together, which is how New York taxes a repair.",
  ],
  [
    f("labour_rate", "note", { rateCents: 15_000 }),
    "Labour rate",
    "The labour rate on this bill is $150 an hour.",
  ],
  [
    f("fields_unreadable", "note", { count: 1 }, { fields: "total" }),
    "Not read",
    "Some figures on this page cannot be read: the total. The checks that need them are left out, and a clearer photo of those lines lets them be checked.",
  ],
  [
    f("fields_unreadable", "note", { count: 3 }, { fields: "subtotal,total,monthly_payment" }),
    "Not read",
    "Some figures on this page cannot be read: the subtotal, the total, and the monthly payment. The checks that need them are left out, and a clearer photo of those lines lets them be checked.",
  ],
];
