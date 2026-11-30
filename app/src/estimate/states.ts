// The states where one sales tax rate is a fair statement of the tax on a car, for the tax-only
// line (docs/estimate.md, "The tax-only line"). Where buyer and dealer are not both in Florida, a
// card carries the price with the buyer's own state's base rate, labelled as tax only, and only
// for a state in STATE_RATES.
//
// "Fair" was settled by the research of 2026-11-29 (features-single-rate-states.md): the state
// taxes an ordinary car bought from a dealer at that rate on the price, with no cap or tier that
// changes the answer between about $5,000 and $80,000 and no excise in its place or on top, and
// no county, city, district or transit tax is added on a vehicle anywhere in it, or only a small
// flat amount. The lead chose the states on that research.
//
// Each rate's first source is the Florida Department of Revenue's chart, Tax Information
// Publication 26A01-01. That chart says it "should not be used to determine tax due to another
// state": it is why each state also carries its own source, and why the line says "state sales
// tax" and "Local taxes and fees not included", never that this is the tax due.
//
// A rate is in basis points and may be a half (Minnesota's 6.875% is 687.5): the arithmetic
// doubles it to stay in whole numbers (estimator.ts).

import type { FigureSource } from "./types.js";

const READ_ON = "2026-11-29";

const dor = (row: string): FigureSource => ({
  citation: `Florida DOR, TIP 26A01-01, Motor Vehicle Sales Tax Rates by State (As of February 11, 2026), issued 2026-02-11, column "State Sales Tax Rate (does not include local taxes)": ${row}`,
  readOn: READ_ON,
});

const own = (citation: string): FigureSource => ({ citation, readOn: READ_ON });

export interface StateRate {
  /** The two-letter postal code. */
  state: string;
  /** The state's name, for wording. */
  name: string;
  /** The rate in basis points; a half is allowed. */
  rateBp: number;
  /** The least tax the state charges on a car, in whole dollars, where it sets one. */
  minimumTaxDollars?: number | undefined;
  /** DOR's row first, then the state's own source with how it was confirmed. */
  sources: readonly [FigureSource, FigureSource];
}

const rows: readonly StateRate[] = [
  {
    // For a Florida buyer whose dealer is in another state. The county surtax, at most $100, is
    // the "local taxes" the line leaves out. A Florida buyer owes Florida use tax at 6% plus the
    // surtax when the car is registered at home, less a credit for tax paid to the other state.
    state: "FL",
    name: "Florida",
    rateBp: 600,
    sources: [
      own(
        "Florida DOR, TIP 26A01-01 (issued 2026-02-11), page 1: Florida's state sales tax, currently 6%; a car bought in another state and registered in Florida owes the 6% use tax and any surtax",
      ),
      own(
        "ss. 212.05 and 212.06(7), Fla. Stat. (2026), and Rule 12A-1.007(3)(a), F.A.C.: 6%, with a credit for a like tax paid to another state (official, read)",
      ),
    ],
  },
  {
    // 23 small resort cities may levy a local tax and choose what it covers; McCall and Ketchum
    // leave vehicles out (search excerpts), the rest were not checked.
    state: "ID",
    name: "Idaho",
    rateBp: 600,
    sources: [
      dor("Idaho 6%"),
      own(
        "Idaho State Tax Commission, tax.idaho.gov, local sales tax and resort city pages: 6% state rate, no county sales tax (official page read; vehicle exclusions of McCall and Ketchum from search excerpts)",
      ),
    ],
  },
  {
    state: "IN",
    name: "Indiana",
    rateBp: 700,
    sources: [
      dor("Indiana 7%"),
      own(
        "Indiana DOR, Sales Tax Information Bulletin 28S (May 2026), in.gov/dor: 'The sales tax for the entire State of Indiana is 7%', and the DOR county tax page (official page read)",
      ),
    ],
  },
  {
    state: "KY",
    name: "Kentucky",
    rateBp: 600,
    sources: [
      dor("Kentucky 6%"),
      own(
        "Kentucky DOR, Motor Vehicle Usage Tax, revenue.ky.gov: levied at six percent on the attested selling price (official page read; no local tax named, and the Tax Foundation's local average is 0.00%)",
      ),
    ],
  },
  {
    state: "ME",
    name: "Maine",
    rateBp: 550,
    sources: [
      dor("Maine 5.5%"),
      own(
        "36 M.R.S. s. 1811, legislature.maine.gov: 5.5% on tangible personal property (statute read; no local sales tax from the Tax Foundation, as maine.gov refused the fetch)",
      ),
    ],
  },
  {
    state: "MA",
    name: "Massachusetts",
    rateBp: 625,
    sources: [
      dor("Massachusetts 6.25%"),
      own(
        "M.G.L. c. 64H s. 2, and mass.gov, registering a vehicle bought from a dealer: 6.25% on the purchase price, collected at registration (statute read; the RMV page from a search excerpt, mass.gov refused the fetch; no local tax on vehicles from the Tax Foundation)",
      ),
    ],
  },
  {
    state: "MI",
    name: "Michigan",
    rateBp: 600,
    sources: [
      dor("Michigan 6%"),
      own(
        "MCL 205.52, and the Michigan Secretary of State's Dealer Manual, chapter 8: 6% of the full purchase price (statute read; the manual from a search excerpt, michigan.gov refused the fetch; no local sales tax from the Tax Foundation)",
      ),
    ],
  },
  {
    // Some cities and counties add a flat $20 vehicle excise at purchase, which "Local taxes and
    // fees not included" covers.
    state: "MN",
    name: "Minnesota",
    rateBp: 687.5,
    sources: [
      dor("Minnesota 6.875%"),
      own(
        "Minnesota Department of Revenue, Motor Vehicle Sales, revenue.state.mn.us: 6.875%, and 'Local sales tax does not apply to sales of vehicles' (official page read)",
      ),
    ],
  },
  {
    // DOR's row also gives 3% for trucks over 10,000 lb and 7% for motorcycles: neither is a car
    // a buyer saves a search for. Medium confidence: Jackson's 1% reaches only items taxed at 7%
    // or more, and other city levies were not checked one by one.
    state: "MS",
    name: "Mississippi",
    rateBp: 500,
    sources: [
      dor("Mississippi 5% (3% trucks greater than 10,000 lbs, 7% motorcycles)"),
      own(
        "Mississippi DOR, Motor Vehicle FAQ, dor.ms.gov: 5% of the net price for cars, vans and light trucks (official page read; Jackson's 1% notice from a search excerpt)",
      ),
    ],
  },
  {
    // A one-time 0.4% surcharge on new cars priced $45,000 or more, or under 19 mpg, is not
    // sales tax and is left out with the other fees.
    state: "NJ",
    name: "New Jersey",
    rateBp: 662.5,
    sources: [
      dor("New Jersey 6.625%"),
      own(
        "New Jersey Division of Taxation, nj.gov/treasury/taxation, the LFIS surcharge page (updated 2025-09-22) and Form ST-450, which lists motor vehicles among sales that do not get Salem County's reduced rate (official page read)",
      ),
    ],
  },
  {
    state: "RI",
    name: "Rhode Island",
    rateBp: 700,
    sources: [
      dor("Rhode Island 7%"),
      own(
        "Rhode Island Division of Taxation, Notice 2016-05, and regulation 280-RICR-20-70-28: the sale of a car is subject to the 7% use tax (official page read; no local tax from the Tax Foundation)",
      ),
    ],
  },
  {
    state: "TX",
    name: "Texas",
    rateBp: 625,
    sources: [
      dor("Texas 6.25%"),
      own(
        "Texas Comptroller, Motor Vehicle Sales and Use Tax, comptroller.texas.gov: 'The motor vehicle sales and use tax rate is 6.25 percent. There is no local motor vehicle tax.' (official page read; the second sentence from a search excerpt)",
      ),
    ],
  },
  {
    state: "VT",
    name: "Vermont",
    rateBp: 600,
    sources: [
      dor("Vermont 6%"),
      own(
        "32 V.S.A. s. 8903, legislature.vermont.gov: six percent of the taxable cost of a pleasure car (statute read; that the local option tax is not collected on vehicles from a search excerpt of the Department of Taxes)",
      ),
    ],
  },
  {
    // Only below about $1,800 does the $75 minimum decide the amount.
    state: "VA",
    name: "Virginia",
    rateBp: 415,
    minimumTaxDollars: 75,
    sources: [
      dor("Virginia 4.15%, $75 minimum"),
      own(
        "Virginia DMV, Sales and Use Tax, dmv.virginia.gov, and Va. Code s. 58.1-2418: 4.15% of the gross sales price, $75 minimum, and no local sales or use tax on motor vehicles (official page read)",
      ),
    ],
  },
  {
    // $30 on a car under $500 is 6% of $500, so it is a $30 minimum.
    state: "WV",
    name: "West Virginia",
    rateBp: 600,
    minimumTaxDollars: 30,
    sources: [
      dor("West Virginia 6% on motor vehicles over $500; $30 on those less than $500"),
      own(
        "West Virginia DMV, Titles, dmv.wv.gov: the 6% titling tax on the net purchase price (official page read); municipal sales taxes do not apply to titled vehicles, rule 110-28-3 (search excerpt)",
      ),
    ],
  },
];

/** The states with a tax-only line, by postal code. */
export const STATE_RATES: ReadonlyMap<string, StateRate> = new Map(
  rows.map((row) => [row.state, row]),
);

/**
 * Why every other state and the District of Columbia has no line. Kept as data so that a test
 * can check that each of the 51 is in exactly one of the two tables.
 */
export type NoLineReason =
  /** County, city, district or transit taxes are added, by the buyer's or the dealer's address. */
  | "local_taxes"
  /** A cap or two rates by price: South Carolina's 5% up to $500, Connecticut's 6.35% or 7.75%. */
  | "cap_or_two_rates"
  /**
   * No sales tax on a car, and another tax in its place (Maryland's excise, Georgia's title ad
   * valorem tax, Delaware's document fee and the like), or none: a line of the price plus
   * nothing would read as no tax due.
   */
  | "another_tax"
  /** Oklahoma: DOR's 1.25% leaves out a 3.25% excise on top, so the rate alone is far too low. */
  | "rate_understates";

export const NO_SINGLE_RATE: ReadonlyMap<string, NoLineReason> = new Map<string, NoLineReason>([
  ["AL", "local_taxes"],
  ["AZ", "local_taxes"],
  ["AR", "local_taxes"], // and a lower rate for used cars under $10,000
  ["CA", "local_taxes"],
  ["CO", "local_taxes"],
  ["HI", "local_taxes"],
  ["IL", "local_taxes"],
  ["KS", "local_taxes"],
  ["LA", "local_taxes"],
  ["MO", "local_taxes"],
  ["NE", "local_taxes"],
  ["NV", "local_taxes"],
  ["NY", "local_taxes"],
  ["OH", "local_taxes"],
  ["PA", "local_taxes"],
  ["TN", "local_taxes"],
  ["UT", "local_taxes"],
  ["WA", "local_taxes"],
  ["WI", "local_taxes"],
  ["WY", "local_taxes"],
  ["CT", "cap_or_two_rates"],
  ["SC", "cap_or_two_rates"],
  ["AK", "another_tax"], // no state sales tax; some boroughs levy one
  ["DE", "another_tax"],
  ["DC", "another_tax"],
  ["GA", "another_tax"],
  ["IA", "another_tax"],
  ["MD", "another_tax"],
  ["MT", "another_tax"],
  ["NH", "another_tax"],
  ["NM", "another_tax"],
  ["NC", "another_tax"],
  ["ND", "another_tax"],
  ["OR", "another_tax"],
  ["SD", "another_tax"],
  ["OK", "rate_understates"],
]);

/** The fair single rate of a state, or undefined when it has none (or is not a state). */
export function stateRate(state: string): StateRate | undefined {
  return STATE_RATES.get(state);
}
