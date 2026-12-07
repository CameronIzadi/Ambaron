// The checks of a car dealer's quote, by code alone (docs/check.md). A model has read the page
// into a CarQuoteReading; everything here is arithmetic on the figures it read and comparison with
// the state rules (rules.ts) and Florida's tax table (src/estimate/florida.ts). No database, no
// model, no network.
//
// Every check is conservative: a quote's layout is the dealer's own, so where a sum could be
// made more than one plain way, each way is tried, and the numbers are said not to agree only
// when none of them gives the printed figure. A figure that is unreadable stops every check that
// needs it, and is named once in fields_unreadable. A finding states numbers and rules, never
// anyone's intent.

import { stateOfZip } from "../estimate/estimator.js";
import {
  FLORIDA_SALES_TAX,
  FLORIDA_TYPICAL_DEALER_FEE,
  floridaFeeTable,
  floridaYear,
  highestCountyRate,
} from "../estimate/florida.js";
import { NO_SINGLE_RATE, STATE_RATES } from "../estimate/states.js";
import type { FigureSource } from "../estimate/types.js";
import { normalizeCarQuote } from "./normalize.js";
import { comparePayment, financeChargeToleranceCents, TERM_MAX_MONTHS } from "./payment.js";
import { STATE_NAMES, type StateRules, tableRules } from "./rules.js";
import type {
  CarQuoteReading,
  FeeCategory,
  Finding,
  FindingCode,
  MoneyField,
  Severity,
} from "./types.js";

/** What a quote's check needs besides the reading. */
export interface QuoteCheckOptions {
  /** The dealer's state, two letters: its documentation fee rule applies. */
  dealerState: string;
  /** The buyer's five-digit ZIP code, when given: the tax follows the buyer's home. */
  buyerZip?: string | undefined;
  /** The instant the rules are taken at. */
  asOf: Date;
}

/** The rounding a dealer's sum may carry, for each line in it: $1 (the lead's design). */
export const LINE_ROUNDING_CENTS = 100;

/** A Florida county surtax applies to the first $5,000 of one car's sale, in cents. */
const FLORIDA_SURTAX_CAP_CENTS = 500_000;

/** The fees that are the dealer's own: Florida taxes them, and they are what dealers' totals count. */
const DEALER_OWN_FEES: readonly FeeCategory[] = [
  "doc_fee",
  "electronic_filing",
  "dealer_prep",
  "advertising",
  "dealer_service",
];

// --- Small helpers ---------------------------------------------------------------------------

const isRead = (field: MoneyField): boolean => field.state === "read" && field.amountCents !== null;

const cents = (field: MoneyField): number => field.amountCents ?? 0;

/**
 * The sum of a list of lines, or null when any is unreadable. A line not on the document adds
 * nothing: it is absent from the sum, never a zero read from the page.
 */
function sumOf(
  lines: readonly MoneyField[],
  sign: (line: MoneyField) => number = cents,
): number | null {
  let total = 0;
  for (const line of lines) {
    if (line.state === "unreadable") {
      return null;
    }
    if (isRead(line)) {
      total += sign(line);
    }
  }
  return total;
}

const readCount = (lines: readonly MoneyField[]) => lines.filter(isRead).length;

/**
 * A rate applied to cents at its full printed precision (a printed rate has at most four places
 * of a percent, a hundredth of a basis point), rounded to the cent half up once at the end.
 */
export function taxCents(baseCents: number, rateBp: number): number {
  const hundredths = Math.round(rateBp * 100);
  if (baseCents <= 0 || hundredths <= 0) {
    return 0;
  }
  return Math.floor((baseCents * hundredths + 500_000) / 1_000_000);
}

/** The candidate closest to a printed figure, and whether any lies within the tolerance. */
export function nearest(
  printed: number,
  candidates: readonly number[],
  tolerance: number,
): { closest: number; agrees: boolean } {
  let closest = candidates[0] ?? 0;
  for (const candidate of candidates) {
    if (Math.abs(candidate - printed) < Math.abs(closest - printed)) {
      closest = candidate;
    }
  }
  return { closest, agrees: Math.abs(closest - printed) <= tolerance };
}

function finding(
  code: FindingCode,
  severity: Severity,
  figures: Record<string, number>,
  words: Record<string, string> = {},
  source: FigureSource | null = null,
): Finding {
  return { code, severity, figures, words, source };
}

/** Checks first, then notes, each kind in the order its check ran. */
export function ordered(findings: readonly Finding[]): Finding[] {
  return [
    ...findings.filter((item) => item.severity === "check"),
    ...findings.filter((item) => item.severity === "note"),
  ];
}

// --- What the quote's lines come to ----------------------------------------------------------

interface Parts {
  /** The car's price: the selling price, else MSRP with its adjustment and discounts. */
  price: number | null;
  /**
   * What the price may come to in a sum: a selling price printed beside a market adjustment
   * line may include it or not, so both are tried.
   */
  prices: readonly number[];
  /** Rebates, as a positive amount; whether the price is already net of them is not known. */
  rebates: number | null;
  fees: number | null;
  addOns: number | null;
  government: number | null;
  /** What the trade-in may take off the price, each a plain reading of the trade-in lines. */
  tradeCredits: readonly number[] | null;
  /** The trade-in allowance, when it is read or plainly absent (0). */
  tradeAllowance: number | null;
  /** How many lines go into the sums. */
  lineCount: number;
}

const absolute = (line: MoneyField) => Math.abs(cents(line));

function priceOf(reading: CarQuoteReading): number | null {
  const lines = reading.price;
  if (lines.some((line) => line.state === "unreadable")) {
    return null;
  }
  const read = lines.filter(isRead);
  const selling = read.filter((line) => line.category === "selling_price");
  if (selling.length === 1) {
    return cents(selling[0] as MoneyField);
  }
  if (selling.length > 1) {
    return null;
  }
  const msrp = read.filter((line) => line.category === "msrp");
  if (msrp.length !== 1) {
    return null;
  }
  const adjustment = read
    .filter((line) => line.category === "market_adjustment")
    .reduce((total, line) => total + cents(line), 0);
  const discount = read
    .filter((line) => line.category === "dealer_discount")
    .reduce((total, line) => total + absolute(line), 0);
  return cents(msrp[0] as MoneyField) + adjustment - discount;
}

function pricesOf(reading: CarQuoteReading, price: number | null): readonly number[] {
  if (price === null) {
    return [];
  }
  const read = reading.price.filter(isRead);
  const adjustment = read
    .filter((line) => line.category === "market_adjustment")
    .reduce((total, line) => total + cents(line), 0);
  const selling = read.filter((line) => line.category === "selling_price").length === 1;
  return selling && adjustment !== 0 ? [price, price + adjustment] : [price];
}

function tradeOf(reading: CarQuoteReading): {
  credits: readonly number[] | null;
  allowance: number | null;
} {
  const { allowance, payoff, net } = reading.tradeIn;
  if ([allowance, payoff, net].some((field) => field.state === "unreadable")) {
    return { credits: null, allowance: null };
  }
  if (isRead(allowance)) {
    const owed = isRead(payoff) ? Math.abs(cents(payoff)) : 0;
    return { credits: [Math.abs(cents(allowance)) - owed], allowance: Math.abs(cents(allowance)) };
  }
  if (isRead(net)) {
    // A net figure alone can be printed either way round: a credit, or negative equity added.
    return { credits: [Math.abs(cents(net)), -Math.abs(cents(net))], allowance: null };
  }
  if (isRead(payoff)) {
    // A payoff with no allowance: the balance owed on the old car may be added to this one.
    return { credits: [0, -Math.abs(cents(payoff))], allowance: null };
  }
  return { credits: [0], allowance: 0 };
}

function partsOf(reading: CarQuoteReading): Parts {
  const rebateLines = reading.price.filter(
    (line) => line.category === "manufacturer_rebate" || line.category === "other_rebate",
  );
  const trade = tradeOf(reading);
  const tradeLines = [reading.tradeIn.allowance, reading.tradeIn.payoff, reading.tradeIn.net];
  const price = priceOf(reading);
  return {
    price,
    prices: pricesOf(reading, price),
    rebates: sumOf(rebateLines, absolute),
    fees: sumOf(reading.fees),
    addOns: sumOf(reading.addOns),
    government: sumOf(reading.government),
    tradeCredits: trade.credits,
    tradeAllowance: trade.allowance,
    lineCount:
      readCount(reading.price) +
      readCount(reading.fees) +
      readCount(reading.addOns) +
      readCount(reading.government) +
      readCount(tradeLines),
  };
}

// --- The checks ------------------------------------------------------------------------------

function sumChecks(reading: CarQuoteReading, parts: Parts): Finding[] {
  const { price, rebates, fees, addOns, government, tradeCredits } = parts;
  // A partial photograph can leave out a line, and then no sum can be expected to agree.
  if (
    !reading.wholeDocument ||
    price === null ||
    rebates === null ||
    fees === null ||
    addOns === null ||
    government === null ||
    tradeCredits === null
  ) {
    return [];
  }
  const tolerance = LINE_ROUNDING_CENTS * Math.max(1, parts.lineCount);
  const trades = [0, ...tradeCredits];
  const rebateWays = rebates === 0 ? [0] : [0, rebates];
  const found: Finding[] = [];

  if (isRead(reading.subtotal)) {
    const groups = parts.prices.flatMap((each) => [
      each,
      each + fees,
      each + addOns,
      each + fees + addOns,
    ]);
    const candidates = groups.flatMap((group) =>
      rebateWays.flatMap((rebate) => trades.map((trade) => group - rebate - trade)),
    );
    const printed = cents(reading.subtotal);
    const { closest, agrees } = nearest(printed, candidates, tolerance);
    if (!agrees) {
      found.push(
        finding("lines_do_not_add_up", "check", {
          printedCents: printed,
          linesCents: closest,
          differenceCents: printed - closest,
        }),
      );
    }
  }

  if (isRead(reading.total)) {
    const groups = parts.prices.flatMap((each) => {
      const before = each + fees + addOns;
      return [before + government, before];
    });
    const candidates = groups.flatMap((group) =>
      rebateWays.flatMap((rebate) => trades.map((trade) => group - rebate - trade)),
    );
    const printed = cents(reading.total);
    const { closest, agrees } = nearest(printed, candidates, tolerance);
    if (!agrees) {
      found.push(
        finding("total_does_not_add_up", "check", {
          printedCents: printed,
          linesCents: closest,
          differenceCents: printed - closest,
        }),
      );
    }
  }

  const { downPayment, amountFinanced } = reading.finance;
  if (
    isRead(amountFinanced) &&
    isRead(reading.total) &&
    downPayment.state !== "unreadable" &&
    reading.balanceDue.state !== "unreadable"
  ) {
    const down = isRead(downPayment) ? Math.abs(cents(downPayment)) : 0;
    const total = cents(reading.total);
    const candidates = trades.map((trade) => total - down - trade);
    if (isRead(reading.balanceDue)) {
      candidates.push(cents(reading.balanceDue), cents(reading.balanceDue) - down);
    }
    const printed = cents(amountFinanced);
    const { closest, agrees } = nearest(printed, candidates, LINE_ROUNDING_CENTS * 3);
    if (!agrees) {
      found.push(
        finding("amount_financed_does_not_add_up", "check", {
          amountFinancedCents: printed,
          expectedCents: closest,
          differenceCents: printed - closest,
        }),
      );
    }
  }
  return found;
}

/**
 * A tax line is called out only when it is more than its own printed rate of everything on the
 * page before tax could give. Below that the base is not known (an untaxed line, a rebate, the
 * trade-in), so nothing is said. A rebate or a trade-in credit can be taken off the total and
 * still be taxed (Florida taxes the price before a manufacturer's rebate), so both are added back
 * to the largest base, and with either unreadable nothing is said.
 */
function taxRateChecks(reading: CarQuoteReading, parts: Parts): Finding[] {
  const taxLines = reading.government.filter(
    (line) => line.category === "sales_tax" || line.category === "local_tax",
  );
  if (taxLines.some((line) => line.state === "unreadable")) {
    return [];
  }
  const taxes = taxLines.filter(isRead).reduce((total, line) => total + cents(line), 0);
  let largest: number | null = null;
  if (isRead(reading.total)) {
    largest = cents(reading.total) - taxes;
  } else if (
    parts.price !== null &&
    parts.fees !== null &&
    parts.addOns !== null &&
    parts.government !== null
  ) {
    largest = parts.price + parts.fees + parts.addOns + (parts.government - taxes);
  }
  if (largest === null || parts.rebates === null || parts.tradeCredits === null) {
    return [];
  }
  largest += parts.rebates + Math.max(0, ...parts.tradeCredits);
  if (largest <= 0) {
    return [];
  }
  const found: Finding[] = [];
  for (const line of taxLines) {
    const rate = line.rate.basisPoints;
    if (!isRead(line) || line.rate.state !== "read" || rate === null || rate <= 0) {
      continue;
    }
    const most = taxCents(largest, rate);
    if (cents(line) > most + LINE_ROUNDING_CENTS) {
      found.push(
        finding(
          "tax_does_not_match_rate",
          "check",
          { taxCents: cents(line), rateBp: rate, baseCents: largest, mostCents: most },
          line.label === null ? {} : { label: line.label },
        ),
      );
    }
  }
  return found;
}

/**
 * Whether the page shows equal payments. A total of payments that is the term's payments, within
 * Regulation Z's finance-charge tolerance, shows a level schedule; one that is not shows a balloon
 * or another uneven schedule, which a level-payment sum cannot check. With no total of payments
 * the schedule is not known: a balloon only lowers the regular payment, so then only a payment
 * above what the terms give is called out.
 */
function scheduleOf(
  totalOfPayments: MoneyField,
  payment: number,
  term: number,
  amount: number,
): "level" | "uneven" | "unknown" {
  if (!isRead(totalOfPayments)) {
    return "unknown";
  }
  const gap = Math.abs(payment * term - cents(totalOfPayments));
  return gap <= financeChargeToleranceCents(amount) ? "level" : "uneven";
}

function paymentChecks(reading: CarQuoteReading): Finding[] {
  const { amountFinanced, apr, termMonths, monthlyPayment, financeCharge, totalOfPayments } =
    reading.finance;
  const found: Finding[] = [];
  const terms = [amountFinanced.state, apr.state, termMonths.state];
  const term = termMonths.milli === null ? null : termMonths.milli / 1000;
  if (
    isRead(monthlyPayment) &&
    isRead(amountFinanced) &&
    apr.state === "read" &&
    apr.basisPoints !== null &&
    termMonths.state === "read" &&
    term !== null
  ) {
    const amount = cents(amountFinanced);
    const payment = cents(monthlyPayment);
    if (
      Number.isSafeInteger(term) &&
      term >= 1 &&
      term <= TERM_MAX_MONTHS &&
      amount > 0 &&
      payment > 0
    ) {
      const schedule = scheduleOf(totalOfPayments, payment, term, amount);
      const result = comparePayment(amount, apr.basisPoints, term, payment);
      if (schedule === "uneven") {
        found.push(
          finding(
            "payment_not_checkable",
            "note",
            {
              paymentCents: payment,
              termMonths: term,
              totalOfPaymentsCents: cents(totalOfPayments),
            },
            { reason: "schedule" },
          ),
        );
      } else if (result.disagrees && (schedule === "level" || result.computedCents < payment)) {
        const figures: Record<string, number> = {
          paymentCents: payment,
          computedCents: result.computedCents,
          aprBp: apr.basisPoints,
          termMonths: term,
          amountFinancedCents: amount,
        };
        if (result.impliedAprBp !== null) {
          figures.impliedAprBp = result.impliedAprBp;
        }
        found.push(finding("payment_does_not_match_terms", "check", figures));
      }
    }
  } else if (
    isRead(monthlyPayment) &&
    terms.includes("not_on_document") &&
    !terms.includes("unreadable")
  ) {
    found.push(finding("payment_not_checkable", "note", { paymentCents: cents(monthlyPayment) }));
  }

  if (isRead(financeCharge) && isRead(totalOfPayments) && isRead(amountFinanced)) {
    const expected = cents(totalOfPayments) - cents(amountFinanced);
    const printed = cents(financeCharge);
    if (Math.abs(printed - expected) > financeChargeToleranceCents(cents(amountFinanced))) {
      found.push(
        finding("finance_charge_does_not_match", "check", {
          financeChargeCents: printed,
          expectedCents: expected,
          differenceCents: printed - expected,
        }),
      );
    }
  }
  return found;
}

function docFeeChecks(
  reading: CarQuoteReading,
  parts: Parts,
  options: QuoteCheckOptions,
  rules: StateRules,
): Finding[] {
  const docLines = reading.fees.filter((line) => line.category === "doc_fee");
  const fee = sumOf(docLines);
  const found: Finding[] = [];
  const lookup = rules.docFeeRule(options.dealerState, options.asOf);

  if (lookup.status === "rule" && lookup.rule.shape.kind === "no_cap") {
    // Florida: no cap, so the dealer's own fees are set beside what Florida dealers' typically
    // come to (the estimate's table), as a note.
    const own = reading.fees.filter((line) => DEALER_OWN_FEES.includes(line.category));
    const ownTotal = sumOf(own);
    if (ownTotal !== null && ownTotal > 0 && lookup.rule.state === "FL") {
      const typical = FLORIDA_TYPICAL_DEALER_FEE;
      found.push(
        finding(
          "doc_fee_against_typical",
          "note",
          {
            dealerFeesCents: ownTotal,
            typicalLowCents: typical.value.low * 100,
            typicalHighCents: typical.value.high * 100,
          },
          {},
          typical.source,
        ),
      );
    }
    return found;
  }
  if (fee === null || fee <= 0 || lookup.status !== "rule") {
    return found;
  }
  const { rule } = lookup;
  const words = { state: rule.name, law: rule.law };
  const shape = rule.shape;
  switch (shape.kind) {
    case "flat":
      if (fee > shape.capCents) {
        found.push(
          finding(
            "doc_fee_above_cap",
            "check",
            { feeCents: fee, capCents: shape.capCents },
            words,
            rule.source,
          ),
        );
      }
      break;
    case "two_tiers":
      if (fee > shape.highCents) {
        found.push(
          finding(
            "doc_fee_above_cap",
            "check",
            { feeCents: fee, capCents: shape.highCents, lowerCapCents: shape.lowCents },
            { ...words, highWhen: shape.highWhen, lowWhen: shape.lowWhen },
            rule.source,
          ),
        );
      } else if (fee > shape.lowCents) {
        found.push(
          finding(
            "doc_fee_between_tiers",
            "note",
            { feeCents: fee, capCents: shape.highCents, lowerCapCents: shape.lowCents },
            { ...words, highWhen: shape.highWhen, lowWhen: shape.lowWhen },
            rule.source,
          ),
        );
      }
      break;
    case "lesser_of": {
      const price = parts.price;
      const share = price !== null && price > 0 ? taxCents(price, shape.percentBp) : null;
      const cap = share === null ? shape.capCents : Math.min(shape.capCents, share);
      if (fee > cap) {
        const figures: Record<string, number> = {
          feeCents: fee,
          capCents: cap,
          dollarCapCents: shape.capCents,
          percentBp: shape.percentBp,
        };
        if (share !== null && price !== null) {
          figures.priceCents = price;
        }
        found.push(finding("doc_fee_above_cap", "check", figures, words, rule.source));
      }
      break;
    }
    case "enforcement_level":
      if (fee > shape.levelCents) {
        found.push(
          finding(
            "doc_fee_above_enforcement_level",
            "note",
            { feeCents: fee, levelCents: shape.levelCents },
            words,
            rule.source,
          ),
        );
      }
      break;
    case "cost_filing":
      if (fee > shape.levelCents) {
        found.push(
          finding(
            "doc_fee_needs_cost_filing",
            "note",
            { feeCents: fee, levelCents: shape.levelCents },
            words,
            rule.source,
          ),
        );
      }
      break;
  }
  return found;
}

function addOnChecks(
  reading: CarQuoteReading,
  options: QuoteCheckOptions,
  rules: StateRules,
): Finding[] {
  const found: Finding[] = [];
  const read = reading.addOns.filter((line) => isRead(line) && cents(line) > 0);
  if (read.length > 0) {
    found.push(
      finding("add_ons_found", "note", {
        count: read.length,
        totalCents: read.reduce((total, line) => total + cents(line), 0),
      }),
    );
  }
  const optional = rules.usuallyOptionalAddOns();
  for (const line of read) {
    if (optional.value.includes(line.category)) {
      const words: Record<string, string> = { kind: line.category };
      if (line.label !== null) {
        words.label = line.label;
      }
      found.push(
        finding(
          "add_on_usually_optional",
          "note",
          { amountCents: cents(line) },
          words,
          optional.source,
        ),
      );
    }
  }
  if (read.length > 0 && options.dealerState.trim().toUpperCase() === "CA") {
    const california = rules.californiaAddOns(options.asOf);
    const nitrogen = read.some((line) => line.category === "nitrogen");
    const source =
      california.carsAct === null
        ? california.creditSale
        : {
            citation: `${california.creditSale.citation}; ${california.carsAct.citation}`,
            readOn: california.carsAct.readOn,
          };
    found.push(
      finding(
        "california_add_on_rules",
        "note",
        {
          carsAct: california.carsAct === null ? 0 : 1,
          nitrogen: california.carsAct !== null && nitrogen ? 1 : 0,
        },
        {},
        source,
      ),
    );
  }
  for (const line of reading.price) {
    if (line.category === "market_adjustment" && isRead(line) && cents(line) > 0) {
      found.push(finding("market_adjustment", "note", { amountCents: cents(line) }));
    }
  }
  return found;
}

/** The state whose tax applies: the buyer's, from the ZIP code, else the dealer's. */
function taxStateOf(options: QuoteCheckOptions): string | undefined {
  if (options.buyerZip !== undefined && options.buyerZip !== "") {
    return stateOfZip(options.buyerZip.trim());
  }
  const dealer = options.dealerState.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(dealer) ? dealer : undefined;
}

/** The county surtax's lowest and highest rate for the buyer, from the ZIP code when given. */
function surtaxRange(options: QuoteCheckOptions): { low: number; high: number } {
  const zip = options.buyerZip?.trim();
  const table = floridaFeeTable(options.asOf);
  if (zip !== undefined && Object.hasOwn(table.surtaxByZip.value, zip)) {
    return table.surtaxByZip.value[zip] as { low: number; high: number };
  }
  return { low: 0, high: highestCountyRate(floridaYear(options.asOf)) };
}

/**
 * Florida in full: 6% on the price, the dealer's own fees and taxed add-ons, less the trade-in
 * allowance, plus the county surtax on the first $5,000. Which add-ons, other fees and rebates
 * are in the base is not read from the page, so each is taken both ways and the tax is expected
 * inside the range that gives; service contracts are surtaxed past the $5,000 too
 * (docs/estimate.md). Only a printed tax outside the whole range is a finding.
 */
function floridaTaxCheck(
  reading: CarQuoteReading,
  parts: Parts,
  options: QuoteCheckOptions,
  rules: StateRules,
): Finding[] {
  const taxLines = reading.government.filter(
    (line) => line.category === "sales_tax" || line.category === "local_tax",
  );
  const printed = sumOf(taxLines);
  if (printed === null || readCount(taxLines) === 0) {
    return [];
  }
  const own = sumOf(reading.fees.filter((line) => DEALER_OWN_FEES.includes(line.category)));
  const otherFees = sumOf(reading.fees.filter((line) => !DEALER_OWN_FEES.includes(line.category)));
  const serviceContracts = sumOf(
    reading.addOns.filter(
      (line) => line.category === "service_contract" || line.category === "maintenance_plan",
    ),
  );
  const { price, rebates, addOns, tradeAllowance } = parts;
  if (
    price === null ||
    rebates === null ||
    addOns === null ||
    own === null ||
    otherFees === null ||
    serviceContracts === null ||
    tradeAllowance === null
  ) {
    return [];
  }
  const low = Math.max(0, price - rebates + own - tradeAllowance);
  const high = Math.max(
    0,
    price + own + Math.max(0, otherFees) + Math.max(0, addOns) - tradeAllowance,
  );
  const rate = FLORIDA_SALES_TAX.value;
  const surtax = surtaxRange(options);
  const expectedLow =
    taxCents(low, rate) + taxCents(Math.min(low, FLORIDA_SURTAX_CAP_CENTS), surtax.low);
  const expectedHigh =
    taxCents(high, rate) +
    taxCents(Math.min(high, FLORIDA_SURTAX_CAP_CENTS), surtax.high) +
    taxCents(Math.max(0, serviceContracts), surtax.high);
  const tolerance = LINE_ROUNDING_CENTS * readCount(taxLines);
  if (printed >= expectedLow - tolerance && printed <= expectedHigh + tolerance) {
    return [];
  }
  const credit = rules.floridaTradeInCredit();
  return [
    finding(
      "florida_tax_differs",
      "check",
      {
        taxCents: printed,
        expectedLowCents: expectedLow,
        expectedHighCents: expectedHigh,
        surtaxLowBp: surtax.low,
        surtaxHighBp: surtax.high,
        rateBp: rate,
        surtaxCapCents: FLORIDA_SURTAX_CAP_CENTS,
      },
      {},
      tradeAllowance > 0
        ? {
            citation: `${FLORIDA_SALES_TAX.source.citation}; ${credit.citation}`,
            readOn: credit.readOn,
          }
        : FLORIDA_SALES_TAX.source,
    ),
  ];
}

/** Florida's title, registration and plate lines beside what they come to for a car. */
function floridaStateFeesCheck(reading: CarQuoteReading, options: QuoteCheckOptions): Finding[] {
  const lines = reading.government.filter(
    (line) =>
      line.category === "title" || line.category === "registration" || line.category === "plate",
  );
  const fees = sumOf(lines);
  if (fees === null || readCount(lines) === 0) {
    return [];
  }
  const table = floridaFeeTable(options.asOf);
  const low = Math.min(table.stateFees.plateMoved.value.low, table.stateFees.noPlate.value.low);
  const high = Math.max(table.stateFees.plateMoved.value.high, table.stateFees.noPlate.value.high);
  if (fees <= high * 100 + LINE_ROUNDING_CENTS * readCount(lines)) {
    return [];
  }
  return [
    finding(
      "florida_state_fees_outside_range",
      "note",
      { feesCents: fees, lowCents: low * 100, highCents: high * 100 },
      {},
      table.stateFees.noPlate.source,
    ),
  ];
}

function taxChecks(
  reading: CarQuoteReading,
  parts: Parts,
  options: QuoteCheckOptions,
  rules: StateRules,
): Finding[] {
  const taxState = taxStateOf(options);
  const dealer = options.dealerState.trim().toUpperCase();
  if (taxState === "FL" && dealer === "FL") {
    return [
      ...floridaTaxCheck(reading, parts, options, rules),
      ...floridaStateFeesCheck(reading, options),
    ];
  }
  const single = taxState === undefined ? undefined : STATE_RATES.get(taxState);
  if (single !== undefined) {
    const figures: Record<string, number> = { rateBp: single.rateBp };
    if (parts.price !== null && parts.price > 0) {
      figures.priceCents = parts.price;
      figures.taxCents = taxCents(parts.price, single.rateBp);
    }
    return [finding("state_base_tax", "note", figures, { state: single.name }, single.sources[0])];
  }
  const reason = taxState === undefined ? undefined : NO_SINGLE_RATE.get(taxState);
  return [
    finding(
      "no_state_tax_finding",
      "note",
      {},
      {
        reason: reason ?? "state_not_known",
        ...(taxState !== undefined && STATE_NAMES[taxState] !== undefined
          ? { state: STATE_NAMES[taxState] as string }
          : {}),
      },
    ),
  ];
}

/** The fields whose figure could not be read, by fixed names that wording.ts turns into words. */
function unreadableFields(reading: CarQuoteReading): Finding[] {
  const fields: string[] = [];
  const any = (lines: readonly MoneyField[]) => lines.some((line) => line.state === "unreadable");
  if (any(reading.price)) fields.push("price");
  if (any(reading.fees)) fields.push("fees");
  if (any(reading.addOns)) fields.push("add_ons");
  if (any([reading.tradeIn.allowance, reading.tradeIn.payoff, reading.tradeIn.net])) {
    fields.push("trade_in");
  }
  if (
    any(reading.government) ||
    reading.government.some((line) => line.rate.state === "unreadable")
  ) {
    fields.push("taxes");
  }
  if (reading.subtotal.state === "unreadable") fields.push("subtotal");
  if (reading.total.state === "unreadable") fields.push("total");
  const f = reading.finance;
  if (f.downPayment.state === "unreadable") fields.push("down_payment");
  if (f.amountFinanced.state === "unreadable") fields.push("amount_financed");
  if (f.apr.state === "unreadable") fields.push("apr");
  if (f.termMonths.state === "unreadable") fields.push("term");
  if (f.monthlyPayment.state === "unreadable") fields.push("monthly_payment");
  if (f.financeCharge.state === "unreadable") fields.push("finance_charge");
  if (f.totalOfPayments.state === "unreadable") fields.push("total_of_payments");
  if (fields.length === 0) {
    return [];
  }
  return [
    finding("fields_unreadable", "note", { count: fields.length }, { fields: fields.join(",") }),
  ];
}

/**
 * Every finding code makes of a car quote, checks first. The reading is normalized first
 * (normalize.ts), so a caller may pass the model's reading as it came.
 */
export function checkCarQuote(
  raw: CarQuoteReading,
  options: QuoteCheckOptions,
  rules: StateRules = tableRules,
): Finding[] {
  const reading = normalizeCarQuote(raw);
  const parts = partsOf(reading);
  return ordered([
    ...sumChecks(reading, parts),
    ...taxRateChecks(reading, parts),
    ...paymentChecks(reading),
    ...taxChecks(reading, parts, options, rules),
    ...docFeeChecks(reading, parts, options, rules),
    ...addOnChecks(reading, options, rules),
    ...unreadableFields(reading),
  ]);
}
