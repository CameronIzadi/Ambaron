// The state rules the free check holds a quote or an estimate against (docs/check.md): dealers'
// documentation fee caps, which states tax repair labour, the add-ons the CFPB calls optional,
// California's add-on rules and Florida's estimate statement. Each figure carries its citation
// and the day it was read. The research is output/research/check-quote-and-repair-rules.md, read
// 2026-12-06 from the statutes, regulations and state agencies it names; nothing here comes from
// anywhere else.
//
// The tables sit behind StateRules, so that a vendor's table could stand in for them later.
// Figures that change with the year are dated, and a date outside every dated figure has no
// rule: a cap of last year, or one not yet published, is never applied.
//
// Amounts are whole cents and rates basis points, as in types.ts.

import type { FigureSource, Sourced } from "../estimate/types.js";
import type { AddOnCategory } from "./types.js";

const READ_ON = "2026-12-06";

const read = (citation: string): FigureSource => ({ citation, readOn: READ_ON });

// --- Documentation fees --------------------------------------------------------------------

/** What a state's rule on a dealer's documentation fee is. */
export type DocFeeShape =
  /** One cap in law. */
  | { kind: "flat"; capCents: number }
  /**
   * Two caps in law, for two kinds of dealer: which a dealer is cannot be told from a quote. The
   * words say when each applies.
   */
  | { kind: "two_tiers"; highCents: number; lowCents: number; highWhen: string; lowWhen: string }
  /** The lesser of an amount and a share of the price. */
  | { kind: "lesser_of"; capCents: number; percentBp: number }
  /** Not a cap in law: the level at or below which a state agency says it takes no action. */
  | { kind: "enforcement_level"; levelCents: number }
  /** Not a cap: above this a dealer must first have filed a cost analysis with the state. */
  | { kind: "cost_filing"; levelCents: number }
  /** No cap. */
  | { kind: "no_cap" };

/** A state's rule on the documentation fee at one instant. */
export interface DocFeeRule {
  state: string;
  /** The state's name, for the words. */
  name: string;
  /** The law, short, for the words: "RSMo 301.558". */
  law: string;
  shape: DocFeeShape;
  source: FigureSource;
}

export type DocFeeLookup =
  | { status: "rule"; rule: DocFeeRule }
  /** The state caps the fee, and its current figure was not read: no comparison is made. */
  | { status: "cap_not_read"; state: string; name: string; reason: string }
  /** The state's figure changes by date, and none read covers this instant. */
  | { status: "no_figure_for_date"; state: string; name: string }
  /** The state is not in the tables. */
  | { status: "not_read" };

interface DatedStep {
  /** Inclusive, YYYY-MM-DD on the state's clock. Left out: from any earlier day. */
  from?: string;
  /** Exclusive. Left out: to any later day. */
  until?: string;
  shape: DocFeeShape;
  source: FigureSource;
}

interface DocFeeEntry {
  state: string;
  name: string;
  law: string;
  /** The state's clock, for a figure that changes on a date. */
  timeZone: string;
  steps: readonly DatedStep[];
}

const CA_SOURCE = read(
  "Cal. Veh. Code s. 4456.5, california.public.law (verified 2026-11-23): $85 for a dealer that is a DMV private industry partner, $70 otherwise, plus an electronic filing charge at cost; SB 791 vetoed October 2025",
);
const PA_NOTICE = (year: string, high: string, low: string) =>
  read(
    `Pennsylvania State Board of Vehicle Manufacturers, Dealers and Salespersons, notice of 2026-01-13 under 63 P.S. s. 818.327(c)(1)-(2), pa.gov: ${year} documentary fee ${high} electronic, ${low} non-electronic`,
  );

const DOC_FEE_ENTRIES: readonly DocFeeEntry[] = [
  {
    state: "CA",
    name: "California",
    law: "Cal. Veh. Code 4456.5",
    timeZone: "America/Los_Angeles",
    steps: [
      {
        shape: {
          kind: "two_tiers",
          highCents: 8_500,
          lowCents: 7_000,
          highWhen: "for a dealer in the DMV's private industry partner program",
          lowWhen: "for any other dealer",
        },
        source: CA_SOURCE,
      },
    ],
  },
  {
    state: "OR",
    name: "Oregon",
    law: "ORS 822.043",
    timeZone: "America/Los_Angeles",
    steps: [
      {
        shape: {
          kind: "two_tiers",
          highCents: 25_000,
          lowCents: 20_000,
          highWhen: "for a dealer that files through an integrator",
          lowWhen: "for a dealer that does not",
        },
        source: read(
          "ORS 822.043(4)-(5), oregon.public.law (up to date through early 2026): $250 for a dealer using an integrator, $200 otherwise",
        ),
      },
    ],
  },
  {
    state: "MN",
    name: "Minnesota",
    law: "Minn. Stat. 168.27, subd. 31",
    timeZone: "America/Chicago",
    steps: [
      {
        from: "2025-07-01",
        shape: { kind: "lesser_of", capCents: 35_000, percentBp: 1_000 },
        source: read(
          "Minn. Stat. 168.27, subd. 31, revisor.mn.gov: for sales on or after 2025-07-01, the lesser of $350 or 10% of the sale or lease; an optional electronic transfer fee is outside the cap",
        ),
      },
    ],
  },
  {
    state: "AR",
    name: "Arkansas",
    law: "Ark. Code 23-112-317",
    timeZone: "America/Chicago",
    steps: [
      {
        shape: { kind: "flat", capCents: 12_900 },
        source: read(
          "Ark. Code 23-112-317(c)-(d) and Arkansas Motor Vehicle Commission Rule 8, labor.arkansas.gov: a service and handling fee of $0 to $129",
        ),
      },
    ],
  },
  {
    state: "NY",
    name: "New York",
    law: "15 NYCRR 78.19",
    timeZone: "America/New_York",
    steps: [
      {
        shape: { kind: "flat", capCents: 17_500 },
        source: read(
          "15 NYCRR 78.19, law.cornell.edu: $175 for securing a registration or title ($5 more for special plates)",
        ),
      },
    ],
  },
  {
    state: "IA",
    name: "Iowa",
    law: "Iowa Code 322.19A",
    timeZone: "America/Chicago",
    steps: [
      {
        shape: { kind: "flat", capCents: 18_000 },
        source: read("Iowa Code 322.19A (Iowa Code 2026), legis.iowa.gov: $180"),
      },
    ],
  },
  {
    state: "WA",
    name: "Washington",
    law: "RCW 46.70.180",
    timeZone: "America/Los_Angeles",
    steps: [
      {
        shape: { kind: "flat", capCents: 20_000 },
        source: read("RCW 46.70.180(2)(a)(ii), app.leg.wa.gov: $200"),
      },
    ],
  },
  {
    state: "MI",
    name: "Michigan",
    law: "MCL 492.113",
    timeZone: "America/Detroit",
    steps: [
      {
        // The bulletin sets the figure for 2025 and 2026; the next adjustment is due for 2027.
        from: "2025-01-28",
        until: "2027-01-01",
        shape: { kind: "lesser_of", capCents: 28_000, percentBp: 500 },
        source: read(
          "Michigan DIFS, Bulletin 2025-03-CF (2025-01-28), under MCL 492.113(2)(a), michigan.gov: the lesser of 5% of the cash price or $280",
        ),
      },
    ],
  },
  {
    state: "LA",
    name: "Louisiana",
    law: "La. R.S. 6:969.18",
    timeZone: "America/Chicago",
    steps: [
      {
        from: "2026-01-01",
        until: "2027-01-01",
        shape: { kind: "flat", capCents: 43_600 },
        source: read(
          "Louisiana Motor Vehicle Commission, Bulletin B-2026-001 (2026-01-16), under La. R.S. 6:969.18(A)(2), lmvc.la.gov: $436 for calendar 2026",
        ),
      },
    ],
  },
  {
    state: "PA",
    name: "Pennsylvania",
    law: "63 P.S. 818.327",
    timeZone: "America/New_York",
    steps: [
      ["2024", 46_400, 38_700, "$464", "$387"] as const,
      ["2025", 47_700, 39_800, "$477", "$398"] as const,
      ["2026", 49_000, 40_900, "$490", "$409"] as const,
    ].map(([year, high, low, highText, lowText]) => ({
      from: `${year}-01-01`,
      until: `${Number(year) + 1}-01-01`,
      shape: {
        kind: "two_tiers" as const,
        highCents: high,
        lowCents: low,
        highWhen: "for a dealer that processes electronically",
        lowWhen: "for any other dealer",
      },
      source: PA_NOTICE(year, highText, lowText),
    })),
  },
  {
    state: "MD",
    name: "Maryland",
    law: "Md. Transp. 15-311.1",
    timeZone: "America/New_York",
    steps: [
      {
        from: "2020-07-01",
        until: "2024-07-01",
        shape: { kind: "flat", capCents: 50_000 },
        source: read(
          "Md. Code, Transp. s. 15-311.1(b)(1), mgaleg.maryland.gov: $500 from July 2020 to 30 June 2024",
        ),
      },
      {
        from: "2024-07-01",
        shape: { kind: "flat", capCents: 80_000 },
        source: read(
          "Md. Code, Transp. s. 15-311.1(b)(1)(ii), mgaleg.maryland.gov: $800 on and after 2024-07-01",
        ),
      },
    ],
  },
  {
    state: "MO",
    name: "Missouri",
    law: "RSMo 301.558",
    timeZone: "America/Chicago",
    steps: [
      {
        from: "2026-01-01",
        until: "2027-01-01",
        shape: { kind: "flat", capCents: 62_079 },
        source: read(
          "Missouri DOR, Dealer Newsletter, April 2026, dor.mo.gov: 'The new and updated maximum amount for 2026 is $620.79', under RSMo 301.558(4)",
        ),
      },
    ],
  },
  {
    state: "IN",
    name: "Indiana",
    law: "IC 9-32-13-7",
    timeZone: "America/Indiana/Indianapolis",
    steps: [
      {
        // Adjusted each July by the Division's practice: the next figure is due 2027-07-01.
        from: "2026-07-01",
        until: "2027-07-01",
        shape: { kind: "enforcement_level", levelCents: 26_172 },
        source: read(
          "Indiana Secretary of State, Auto Dealer Services Division, Doc Fees in 2026 (dated 2026-07-01), in.gov/sos/dealer, under IC 9-32-13-7(b): no enforcement action at or below $261.72 from 2026-07-01",
        ),
      },
    ],
  },
  {
    state: "TX",
    name: "Texas",
    law: "Tex. Fin. Code 348.006 and 7 TAC 84.205",
    timeZone: "America/Chicago",
    steps: [
      {
        shape: { kind: "cost_filing", levelCents: 22_500 },
        source: read(
          "Tex. Fin. Code s. 348.006 and 7 TAC s. 84.205 (amended effective 2024-07-11), law.cornell.edu: $225 is presumed reasonable; a seller charging more first files a notice and a cost analysis with the OCCC",
        ),
      },
    ],
  },
  {
    state: "FL",
    name: "Florida",
    law: "s. 501.976, Fla. Stat.",
    timeZone: "America/New_York",
    steps: [
      {
        shape: { kind: "no_cap" },
        source: read(
          "s. 501.976, Fla. Stat. (2026), flsenate.gov: no cap on a dealer's fee; a fee on a contract carries the statement s. 501.976(18) requires",
        ),
      },
    ],
  },
];

/**
 * States that cap the fee and whose current figure was not read, so that no comparison is made
 * for them and the reason is kept (research, "Not found").
 */
export const CAP_NOT_READ: ReadonlyMap<string, { name: string; reason: string }> = new Map([
  [
    "IL",
    {
      name: "Illinois",
      reason:
        "815 ILCS 375/11.1 indexes the cap yearly; no 2026 figure was found on any state page (the last one backed by a primary source is $347.26 for 2023)",
    },
  ],
  [
    "OH",
    {
      name: "Ohio",
      reason:
        "ORC 4517.261 (effective 2024-10-24) caps the fee at the lesser of an indexed amount or 10%; the Registrar's current indexed amount was not found",
    },
  ],
  [
    "RI",
    {
      name: "Rhode Island",
      reason:
        "280-RICR-30-20-1 set $400 on cars of $10,000 or more in 2023; the rule was not rechecked",
    },
  ],
]);

/** A day as YYYY-MM-DD on a state's clock. */
export function dayIn(asOf: Date, timeZone: string): string {
  if (Number.isNaN(asOf.getTime())) {
    throw new RangeError("a check's instant must be a real time");
  }
  // en-CA writes a date as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(asOf);
}

// --- Repairs -------------------------------------------------------------------------------

/** How a state taxes repair labour, where the research settled it. */
export type RepairLabourTax =
  /** Labour is not taxed when it is on a line of its own. `why` picks the words. */
  | {
      kind: "labour_exempt";
      why: "separately_stated" | "service_not_taxed" | "used_vehicle";
      name: string;
      source: FigureSource;
    }
  /** Parts and labour are taxed together. `when` picks the words. */
  | {
      kind: "whole_bill";
      when: "always" | "parts_supplied";
      name: string;
      source: FigureSource;
    };

/** A vehicle's condition as the checks take it. */
export type VehicleCondition = "new" | "used" | "certified" | "not_stated";

const REPAIR_TAX: ReadonlyMap<string, RepairLabourTax> = new Map<string, RepairLabourTax>([
  [
    "TX",
    {
      kind: "labour_exempt",
      why: "separately_stated",
      name: "Texas",
      source: read(
        "Texas Comptroller, Publication 94-113 (04/2026), comptroller.texas.gov: on an itemized invoice parts and consumables are taxed and repair labour is not",
      ),
    },
  ],
  [
    "IL",
    {
      kind: "labour_exempt",
      why: "service_not_taxed",
      name: "Illinois",
      source: read(
        "Illinois Department of Revenue, tax.illinois.gov, question 129: 'Illinois does not tax sales of service'; parts are taxed under the Service Occupation Tax",
      ),
    },
  ],
  [
    "GA",
    {
      kind: "labour_exempt",
      why: "separately_stated",
      name: "Georgia",
      source: read(
        "Ga. Comp. R. & Regs. 560-12-1-.14, rules.sos.ga.gov: repair labour stated separately is not taxed; not stated separately, the total is",
      ),
    },
  ],
  [
    "MI",
    {
      kind: "labour_exempt",
      why: "separately_stated",
      name: "Michigan",
      source: read(
        "Michigan Treasury, Form 5095 instructions (TY2026), line 5e, michigan.gov: separately itemized labour or service charges on the repair of others' property are deducted",
      ),
    },
  ],
  [
    "CA",
    {
      kind: "labour_exempt",
      why: "used_vehicle",
      name: "California",
      source: read(
        "California CDTFA, Auto Repair Garages and Service Stations, industry topics, cdtfa.ca.gov: repair labour on a used vehicle, on a separate line, is not taxed",
      ),
    },
  ],
  [
    "FL",
    {
      kind: "whole_bill",
      when: "parts_supplied",
      name: "Florida",
      source: read(
        "Florida DOR, GT-800010 (R. 03/15), floridarevenue.com, and Rule 12A-1.006, F.A.C.: where the repairer supplies parts, the total charge including labour is taxed, with the surtax",
      ),
    },
  ],
  [
    "NY",
    {
      kind: "whole_bill",
      when: "always",
      name: "New York",
      source: read(
        "New York Tax Department, TB-ST-40, tax.ny.gov (page updated 2026-10-16): sales tax is collected on the total charge for parts and labour",
      ),
    },
  ],
  [
    "NC",
    {
      kind: "whole_bill",
      when: "always",
      name: "North Carolina",
      source: read(
        "North Carolina DOR, repair, maintenance and installation services, ncdor.gov: repair services to motor vehicles are taxed unless exempt (warranty work is exempt)",
      ),
    },
  ],
  [
    "PA",
    {
      kind: "whole_bill",
      when: "always",
      name: "Pennsylvania",
      source: read(
        "Pennsylvania DOR, Sales and Use Tax Bulletin 2004-01, pa.gov: both the labour and the material portion of a repair bill are taxed (an old and indirect page: the rule is settled in substance)",
      ),
    },
  ],
]);

// --- Add-ons ---------------------------------------------------------------------------------

const USUALLY_OPTIONAL: Sourced<readonly AddOnCategory[]> = {
  value: ["service_contract", "gap", "credit_insurance"],
  source: read(
    "CFPB, 'Am I required to purchase an extended warranty or GAP insurance ...', consumerfinance.gov/ask-cfpb, answer 807 (last reviewed 2024-03-05): extended warranties, GAP and credit insurance are optional in most situations",
  ),
};

/** California's rules on add-ons at an instant. */
export interface CaliforniaAddOnRules {
  /** Civ. Code 2982.2: the separate signed list before a conditional sale contract. */
  creditSale: FigureSource;
  /** The CARS Act, from 2026-10-01; null before. */
  carsAct: FigureSource | null;
}

const CALIFORNIA_CREDIT_SALE = read(
  "Cal. Civ. Code s. 2982.2, california.public.law: before a conditional sale contract, a separate signed disclosure of each add-on's price, their total, and the payment excluding and including them",
);
const CALIFORNIA_CARS_ACT = read(
  "California CARS Act (SB 766, Stats. 2025, ch. 354), Cal. Civ. Code ss. 1784.20-1784.44, from 2026-10-01, and the DMV's page on dealer requirements under it, dmv.ca.gov: add-ons disclosed as optional in writing and out loud; no charge for valueless add-ons, the DMV naming nitrogen fills of no benefit",
);
const CARS_ACT_FROM = "2026-10-01";

// --- Florida's repair estimate ------------------------------------------------------------

const FLORIDA_REPAIR_STATEMENT = read(
  "s. 559.905(1)(h), Fla. Stat. (2026), flsenate.gov: an estimate includes any charge for shop supplies or hazardous or other waste removal, with a statement beginning 'This charge represents costs and profits to the motor vehicle repair facility'; s. 559.905(1): a written estimate is required when the repair will exceed $150",
);

/** Florida's written estimate, and so its statement on shop fees, is for a repair over $150. */
export const FLORIDA_ESTIMATE_OVER_CENTS = 15_000;

// --- Florida's trade-in credit ------------------------------------------------------------

/**
 * Florida taxes the sale price less the credit for a used article taken in trade. The section
 * speaks of articles; that it covers a car taken in trade by a car dealer is the reading of its
 * subsection (3), which names sellers of vehicles.
 */
const FLORIDA_TRADE_IN = read(
  "s. 212.09(1)-(2), Fla. Stat. (2026), flsenate.gov: tax is paid on the sales price less the credit for the used article taken in trade; s. 212.09(3) names registered sellers of vehicles",
);

// --- The interface -------------------------------------------------------------------------

/** What the checks ask of the state rules. A vendor's table could implement it later. */
export interface StateRules {
  /** The documentation fee rule of a dealer's state at an instant. */
  docFeeRule(state: string, asOf: Date): DocFeeLookup;
  /** How a shop's state taxes repair labour, for a car of this condition; undefined when unsettled. */
  repairLabourTax(state: string, condition: VehicleCondition): RepairLabourTax | undefined;
  /** The add-on categories the CFPB calls optional in most situations. */
  usuallyOptionalAddOns(): Sourced<readonly AddOnCategory[]>;
  /** California's add-on rules at an instant. */
  californiaAddOns(asOf: Date): CaliforniaAddOnRules;
  /** The source of Florida's shop-supply and waste statement on a repair estimate. */
  floridaRepairFeeStatement(): FigureSource;
  /** The source of Florida's credit for a trade-in. */
  floridaTradeInCredit(): FigureSource;
}

const UPPER = (state: string) => state.trim().toUpperCase();

/** The tables above, as StateRules. */
export const tableRules: StateRules = {
  docFeeRule(state, asOf) {
    const code = UPPER(state);
    const notRead = CAP_NOT_READ.get(code);
    if (notRead !== undefined) {
      return { status: "cap_not_read", state: code, ...notRead };
    }
    const entry = DOC_FEE_ENTRIES.find((candidate) => candidate.state === code);
    if (entry === undefined) {
      return { status: "not_read" };
    }
    const day = dayIn(asOf, entry.timeZone);
    const step = entry.steps.find(
      (candidate) =>
        (candidate.from === undefined || day >= candidate.from) &&
        (candidate.until === undefined || day < candidate.until),
    );
    if (step === undefined) {
      return { status: "no_figure_for_date", state: code, name: entry.name };
    }
    return {
      status: "rule",
      rule: {
        state: code,
        name: entry.name,
        law: entry.law,
        shape: step.shape,
        source: step.source,
      },
    };
  },
  repairLabourTax(state, condition) {
    const rule = REPAIR_TAX.get(UPPER(state));
    if (rule?.kind === "labour_exempt" && rule.why === "used_vehicle") {
      // Only a used car's labour is untaxed; installation on a new car is taxed, and a car whose
      // condition is not known cannot be placed.
      return condition === "used" || condition === "certified" ? rule : undefined;
    }
    return rule;
  },
  usuallyOptionalAddOns: () => USUALLY_OPTIONAL,
  californiaAddOns(asOf) {
    const day = dayIn(asOf, "America/Los_Angeles");
    return {
      creditSale: CALIFORNIA_CREDIT_SALE,
      carsAct: day >= CARS_ACT_FROM ? CALIFORNIA_CARS_ACT : null,
    };
  },
  floridaRepairFeeStatement: () => FLORIDA_REPAIR_STATEMENT,
  floridaTradeInCredit: () => FLORIDA_TRADE_IN,
};

/** Every documentation fee source and step, for the tests. */
export function docFeeTable(): readonly {
  state: string;
  sources: readonly FigureSource[];
}[] {
  return DOC_FEE_ENTRIES.map((entry) => ({
    state: entry.state,
    sources: entry.steps.map((step) => step.source),
  }));
}

/** Every repair tax rule, for the tests. */
export function repairTaxTable(): ReadonlyMap<string, RepairLabourTax> {
  return REPAIR_TAX;
}

// --- The required notices, as data -------------------------------------------------------

/**
 * The states that require the documentation fee to be disclosed or posted in a set way, and
 * what each requires (research, section 1c). Data only: no finding is made from it, because
 * whether a notice is on a page needs the whole document and words a photograph may not hold.
 */
export const DOC_FEE_NOTICES: ReadonlyMap<string, { requirement: string; source: FigureSource }> =
  new Map(
    (
      [
        [
          "FL",
          "a dealer fee on a contract carries a statement beginning 'This charge represents costs and profit to the dealer'",
          "s. 501.976(18), Fla. Stat. (2026)",
        ],
        [
          "MO",
          "a separate line on the buyer's order, the same for every retail customer, and a notice beginning 'AN ADMINISTRATIVE FEE IS NOT AN OFFICIAL FEE'",
          "RSMo 301.558(5)-(6)",
        ],
        [
          "IL",
          "a notice beginning 'A DOCUMENTARY FEE IS NOT AN OFFICIAL FEE' on or with every retail installment contract",
          "815 ILCS 375/11.1",
        ],
        [
          "IA",
          "the fee in the price and advertised prices, and a notice beginning 'A DOCUMENTARY FEE IS NOT AN OFFICIAL FEE' in the purchase agreement",
          "Iowa Code 322.19A(3)",
        ],
        [
          "LA",
          "a written disclosure on the bill of sale, buyer's order or contract: 'It is not a mandatory state fee.'",
          "La. R.S. 6:969.18(A)(2)(b)",
        ],
        [
          "MD",
          "a contract line 'Dealer processing charge (not required by law)' in 12-point type, and the same on the window price statement",
          "Md. Code, Transp. s. 15-311.1(d)-(f)",
        ],
        [
          "WA",
          "a written disclosure that the fee is negotiable, listed apart from the price and other fees",
          "RCW 46.70.180(2)",
        ],
        [
          "PA",
          "a sign in the dealership; the amount not pre-printed on the buyer's order; negotiable and not taxed",
          "Pennsylvania State Board notice of 2026-01-13, 63 P.S. s. 818.327",
        ],
        [
          "AR",
          "the same fee for every retail customer, a written notice and a poster in the finance office; never presented as required by the state",
          "Arkansas Motor Vehicle Commission Rule 8",
        ],
        [
          "NY",
          "a contract line ending 'THIS IS NOT A DMV FEE', with a note that the buyer may file their own registration",
          "15 NYCRR 78.19",
        ],
        [
          "IN",
          "the fee in the advertised price, disclosed in writing, and a line of its own on the bill of sale",
          "Indiana Secretary of State, Doc Fees in 2026",
        ],
        ["MN", "stated separately on the sales agreement", "Minn. Stat. 168.27, subd. 31"],
        ["OH", "specified in writing, without itemizing the services it covers", "ORC 4517.261"],
      ] as const
    ).map(([state, requirement, citation]) => [state, { requirement, source: read(citation) }]),
  );

// --- State names ---------------------------------------------------------------------------

/** The states and the District of Columbia by postal code, for the words of a finding. */
export const STATE_NAMES: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, {
    AL: "Alabama",
    AK: "Alaska",
    AZ: "Arizona",
    AR: "Arkansas",
    CA: "California",
    CO: "Colorado",
    CT: "Connecticut",
    DE: "Delaware",
    DC: "the District of Columbia",
    FL: "Florida",
    GA: "Georgia",
    HI: "Hawaii",
    ID: "Idaho",
    IL: "Illinois",
    IN: "Indiana",
    IA: "Iowa",
    KS: "Kansas",
    KY: "Kentucky",
    LA: "Louisiana",
    ME: "Maine",
    MD: "Maryland",
    MA: "Massachusetts",
    MI: "Michigan",
    MN: "Minnesota",
    MS: "Mississippi",
    MO: "Missouri",
    MT: "Montana",
    NE: "Nebraska",
    NV: "Nevada",
    NH: "New Hampshire",
    NJ: "New Jersey",
    NM: "New Mexico",
    NY: "New York",
    NC: "North Carolina",
    ND: "North Dakota",
    OH: "Ohio",
    OK: "Oklahoma",
    OR: "Oregon",
    PA: "Pennsylvania",
    RI: "Rhode Island",
    SC: "South Carolina",
    SD: "South Dakota",
    TN: "Tennessee",
    TX: "Texas",
    UT: "Utah",
    VT: "Vermont",
    VA: "Virginia",
    WA: "Washington",
    WV: "West Virginia",
    WI: "Wisconsin",
    WY: "Wyoming",
  }),
);
