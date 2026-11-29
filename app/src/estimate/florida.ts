// Florida's figures for the out-the-door estimate, each with its source and the day it was read
// (docs/estimate.md, "The Florida table"). Everything here was read on 2026-11-29 from the 2026
// Florida Statutes, the Department of Revenue (DOR) and the Department of Highway Safety and
// Motor Vehicles (FLHSMV), except the typical dealer fee, which no state body publishes.
//
// The table is for calendar year 2026, with the changes that take effect on 1 January 2027
// beside it. It has to be read again each November: DOR publishes the next year's county
// surtaxes then (s. 212.054(7)(a) sets 16 November as the counties' last day to notify it).
//
// Rates are in basis points (600 is 6%), amounts in whole dollars.

import type { DollarRange, FeeTable, FigureSource, RateRange, Sourced } from "./types.js";
import { countingCounties, floridaZipCodes } from "./zips.js";

const READ_ON = "2026-11-29";

const read = (citation: string): FigureSource => ({ citation, readOn: READ_ON });

/** The years this table has figures for. */
export type FloridaYear = 2026 | 2027;

/** 2027's figures start with that year on the clock of most of the state. */
const FIRST_YEAR_OF_2027_FIGURES = 2027;
const FLORIDA_CLOCK = "America/New_York";

/**
 * Which year's figures an instant falls in: 2027 from 1 January 2027 at 00:00 on Florida's
 * eastern clock, 2026 before. An instant in 2028 or later still gets 2027's figures, because no
 * later year has been read; an instant before 2026 gets 2026's. The western panhandle keeps
 * Central time, so there the change comes an hour early on this clock (docs/estimate.md,
 * "Known limits").
 */
export function floridaYear(asOf: Date): FloridaYear {
  if (Number.isNaN(asOf.getTime())) {
    throw new RangeError("the instant of an estimate must be a real time");
  }
  const year = new Intl.DateTimeFormat("en-US", { timeZone: FLORIDA_CLOCK, year: "numeric" })
    .formatToParts(asOf)
    .find((part) => part.type === "year")?.value;
  return Number(year) >= FIRST_YEAR_OF_2027_FIGURES ? 2027 : 2026;
}

// --- The county surtax ---------------------------------------------------------------------

const DR15DSS_2026 = read(
  "Florida DOR, Form DR-15DSS, Discretionary Sales Surtax Information for Calendar Year 2026 (R. 11/25), floridarevenue.com/Forms_library/current/dr15dss_26.pdf",
);
// The unsuffixed dr15dss.pdf serves the 2025 edition: a refresh must not read it. No 2027 edition
// existed on 2026-11-29; the 2027 changes were published as Tax Information Publications (TIPs)
// on 2026-11-20, after the referendums of 3 November 2026.
const NO_2027_CHANGE = read(
  "Florida DOR, Form DR-15DSS 2026 (R. 11/25), unchanged for 2027: no rate change in DOR's surtax TIPs of 2026-11-20 (TIP 26A01-13 to 26A01-27)",
);
const tip = (number: string, what: string) =>
  read(`Florida DOR, TIP ${number} (2026-11-20), floridarevenue.com/taxes/tips: ${what}`);

/** One county: its FIPS code, its name as DOR writes it, and its total surtax in each year. */
export interface FloridaCounty {
  /** Five digits: Florida's 12, then the county's three. */
  fips: string;
  name: string;
  rate2026: Sourced<number>;
  rate2027: Sourced<number>;
}

/**
 * [county code, name, 2026 rate, 2027 rate, the TIP of 2026-11-20 that touches it (a rise, or
 * an extension that keeps the rate)]. The 2026 totals are DR-15DSS 2026's, each county's
 * components checked by the research to add up to its total. Hillsborough is 1.5%: its 2025
 * suspension of two of its three 0.5% surtaxes (TIP 24A01-15) ended on 1 June 2025 (TIP 25A01-02),
 * so 0.5% must not be carried into 2026.
 */
const COUNTY_ROWS: readonly (readonly [string, string, number, number, string?, string?])[] = [
  ["001", "Alachua", 150, 150],
  ["003", "Baker", 100, 100],
  ["005", "Bay", 100, 100],
  ["007", "Bradford", 100, 100],
  ["009", "Brevard", 100, 100, "26A01-13", "both 0.5% surtaxes extended to 2036-12-31"],
  ["011", "Broward", 100, 125, "26A01-14", "new 0.25% indigent care and trauma center surtax"],
  ["013", "Calhoun", 150, 150],
  ["015", "Charlotte", 100, 100, "26A01-15", "1% surtax extended to 2046-12-31"],
  ["017", "Citrus", 0, 0],
  ["019", "Clay", 150, 150],
  ["021", "Collier", 0, 0],
  ["023", "Columbia", 150, 150],
  ["027", "DeSoto", 150, 150],
  ["029", "Dixie", 100, 100],
  ["031", "Duval", 150, 150],
  ["033", "Escambia", 150, 150, "26A01-16", "1% infrastructure surtax extended to 2038-12-31"],
  ["035", "Flagler", 100, 100],
  ["037", "Franklin", 150, 150],
  ["039", "Gadsden", 150, 200, "26A01-17", "new 0.5% school capital outlay surtax"],
  ["041", "Gilchrist", 100, 200, "26A01-18", "new 1% emergency fire rescue surtax"],
  ["043", "Glades", 100, 100],
  ["045", "Gulf", 100, 150, "26A01-19", "new 0.5% school capital outlay surtax"],
  ["047", "Hamilton", 200, 200],
  ["049", "Hardee", 100, 100],
  ["051", "Hendry", 150, 150],
  ["053", "Hernando", 50, 50],
  ["055", "Highlands", 150, 150],
  ["057", "Hillsborough", 150, 150, "26A01-21", "0.5% school surtax extended to 2038-12-31"],
  ["059", "Holmes", 150, 150],
  ["061", "Indian River", 100, 100],
  ["063", "Jackson", 150, 150],
  ["065", "Jefferson", 100, 100],
  ["067", "Lafayette", 100, 100],
  ["069", "Lake", 100, 100],
  ["071", "Lee", 50, 50],
  ["073", "Leon", 150, 150, "26A01-22", "0.5% school surtax extended to 2042-12-31"],
  ["075", "Levy", 100, 100],
  ["077", "Liberty", 150, 150, "26A01-23", "0.5% fire rescue surtax extended to 2031-12-31"],
  ["079", "Madison", 150, 150],
  ["081", "Manatee", 100, 100],
  ["083", "Marion", 150, 150],
  ["085", "Martin", 50, 50],
  ["086", "Miami-Dade", 100, 100],
  ["087", "Monroe", 150, 150],
  ["089", "Nassau", 100, 100],
  ["091", "Okaloosa", 100, 100, "26A01-24", "0.5% infrastructure surtax extended to 2038-12-31"],
  ["093", "Okeechobee", 100, 100],
  ["095", "Orange", 50, 50],
  ["097", "Osceola", 150, 150],
  ["099", "Palm Beach", 50, 50],
  ["101", "Pasco", 100, 100],
  ["103", "Pinellas", 100, 100],
  ["105", "Polk", 100, 100],
  ["107", "Putnam", 100, 100],
  ["109", "St. Johns", 50, 50],
  ["111", "St. Lucie", 100, 100, "26A01-26", "0.5% infrastructure surtax extended to 2038-12-31"],
  ["113", "Santa Rosa", 100, 100, "26A01-25", "both 0.5% surtaxes extended"],
  ["115", "Sarasota", 100, 100],
  ["117", "Seminole", 100, 100],
  ["119", "Sumter", 100, 100],
  ["121", "Suwannee", 100, 100],
  ["123", "Taylor", 100, 100],
  ["125", "Union", 100, 100],
  ["127", "Volusia", 50, 50],
  ["129", "Wakulla", 150, 150],
  ["131", "Walton", 100, 100],
  ["133", "Washington", 150, 150],
];

/** Florida's 67 counties, by FIPS code. */
export const FLORIDA_COUNTIES: ReadonlyMap<string, FloridaCounty> = new Map(
  COUNTY_ROWS.map(([code, name, rate2026, rate2027, tipNumber, what]) => {
    const changed = rate2027 !== rate2026;
    return [
      `12${code}`,
      {
        fips: `12${code}`,
        name,
        rate2026: { value: rate2026, source: DR15DSS_2026 },
        rate2027: {
          value: rate2027,
          source:
            tipNumber === undefined
              ? NO_2027_CHANGE
              : tip(tipNumber, `${name}, ${what}${changed ? ", from 2027-01-01" : ""}`),
        },
      },
    ];
  }),
);

/** A county's total surtax in a year, in basis points. */
export function countyRate(county: FloridaCounty, year: FloridaYear): Sourced<number> {
  return year === 2027 ? county.rate2027 : county.rate2026;
}

/**
 * The highest county surtax of a year, in basis points: 2% (Hamilton; from 2027 Gadsden and
 * Gilchrist too). A Florida ZIP code the county table does not hold spans 0 to this.
 */
export function highestCountyRate(year: FloridaYear): number {
  return Math.max(
    ...[...FLORIDA_COUNTIES.values()].map((county) => countyRate(county, year).value),
  );
}

/** A county with its rate in one year, for wording. */
export interface CountyRate {
  name: string;
  rateBp: number;
}

/**
 * The counties of a ZIP code that count for the surtax (zips.ts: at least 5% of its land), with
 * each one's rate in that year, largest share first. Undefined when the ZIP table does not hold
 * the ZIP code.
 */
export function surtaxCounties(zip: string, year: FloridaYear): readonly CountyRate[] | undefined {
  const counties = countingCounties(zip);
  if (counties === undefined) {
    return undefined;
  }
  return counties.map(({ fips }) => {
    const county = FLORIDA_COUNTIES.get(fips);
    if (county === undefined) {
      // test/estimate-florida.test.ts checks that every county of the ZIP table is here.
      throw new Error("the ZIP table names a county the county table does not hold");
    }
    return { name: county.name, rateBp: countyRate(county, year).value };
  });
}

// --- The state's figures -------------------------------------------------------------------

/** Florida's sales tax on a car: 6%, on the price, the dealer's fees and taxed add-ons. */
export const FLORIDA_SALES_TAX: Sourced<number> = {
  value: 600,
  source: read(
    "ch. 212, Fla. Stat. (2026), ss. 212.05 and 212.06; Florida DOR, TIP 26A01-01 (2026-02-11): Florida's state sales tax, currently 6%. A dealer's own fee is taxed and state fees are not: Rule 12A-1.007(1)(a), F.A.C.; DOR TAA 10A-053",
  ),
};
// A dealer's doc or predelivery fee is taxable by Rule 12A-1.007(1)(a) and TAA 10A-053 (an
// "Electronic Filing System" charge); no DOR ruling names a predelivery fee as such, so that
// step is the research's reading, by the wording s. 501.976(18) requires on such a fee.

/** The surtax applies to the first $5,000 of the sale of one car. */
export const FLORIDA_SURTAX_CAP: Sourced<number> = {
  value: 5_000,
  source: read(
    "s. 212.054(2)(b)1., Fla. Stat. (2026): the sales amount above $5,000 on any item is not subject to the surtax; Rule 12A-15.004(2)(c)1., F.A.C.; by the purchaser's residence county, s. 212.054(3)(a)2.",
  ),
};

/**
 * Title and registration when the buyer moves a plate they have to the car: about $80 to $97.
 * Low: the transfer of a Florida title with no lien, $75.25, plus the plate transfer, $4.60.
 * High: an original title for a car last titled in another state, with a lien, $87.25, plus a
 * $0.50 branch fee, the $4.60 transfer, the $2 electronic transfer fee and the $2.50 paper title.
 * No $225 and no new plate. A registration renewed at the same time adds $27.60 to $46.10, and
 * is left out. The $77.25 new-car title already holds the $2 lemon-law fee (s. 681.117): it is
 * not added twice. $85.25 is the title of a car last titled out of state, not of every used car.
 */
export const FLORIDA_FEES_PLATE_MOVED: Sourced<DollarRange> = {
  value: { low: 80, high: 97 },
  source: read(
    "FLHSMV, Schedule of Title and Lien Fees (fees-01, Rev. 04/26) and s. 319.32, Fla. Stat. (2026); plate transfer, s. 320.0609, with the $4.60 charge as listed by the Hillsborough and Marion county tax collectors (secondary: their own pages, not FLHSMV's); branch fee s. 320.04(1)(c)",
  ),
};
// The $4.60 plate transfer is what two county tax collectors charge; how it is made up was not
// confirmed, nor whether every county charges the $0.50 branch fee.

/**
 * Title and registration when the buyer has no plate to move: about $356 to $391. Low: the
 * transfer of a Florida title, $75.25, the $225 initial registration fee, the $28 plate and 12
 * months of registration for a car under 2,500 lb, $27.60. High: an out-of-state title with a
 * lien, $87.25, $225, $28, 12 months for a car of 3,500 lb or more, $45.60, the $1 branch fees,
 * a $2 temporary tag and the $2.50 paper title. A 24-month registration is left out.
 */
export const FLORIDA_FEES_NO_PLATE: Sourced<DollarRange> = {
  value: { low: 356, high: 391 },
  source: read(
    "FLHSMV, fees-01 (Rev. 04/26) and Motor Vehicle Class Code and Fee Chart (fees-03, Rev. 09/26); ss. 319.32, 320.072(1) ($225 initial registration, not due when a plate is moved, 320.072(2)(b)), 320.0607(5) ($28 plate), 320.08(2) and (3), 320.131 ($2 temporary tag), Fla. Stat. (2026)",
  ),
};

/**
 * What Florida dealers' own fees typically add: about $1,000 to $1,300. The high end is $1,299:
 * the median, across the 1,267 rated Florida dealers that show a dealer fee on their quotes, of
 * each dealer's own median total dealer fees (the doc fee and every other fee the dealer adds,
 * government charges left out). It is a median of dealers, not of quotes: the 7,702 written
 * quotes at 1,377 graded dealers are the wider sample those 1,267 come from. The low end is about
 * the 25th percentile of the same dealer-level figures, $995, by the research's own count from
 * the lowest 500 of the 1,267 on the report's list. It skews toward franchised dealers and buyers who use CarEdge, which is a
 * competitor: it is named here and in the contract, never to a buyer. The figure moves daily, so
 * it is read again at each refresh. The upper quartile could not be worked out.
 */
export const FLORIDA_TYPICAL_DEALER_FEE: Sourced<DollarRange> = {
  value: { low: 1_000, high: 1_300 },
  source: read(
    "CarEdge, Florida Dealer Fee Report, caredge.com/reports/states/florida (data updated 2026-11-29): $1,299, the median across the 1,267 rated dealers that show a fee on their quotes of each dealer's median total dealer fees (from a wider sample of 7,702 quotes at 1,377 graded dealers); about $995 at the 25th percentile of the same dealer-level figures, by the research's count",
  ),
};

/** The median alone, $1,299, for the public calculator, which uses one figure. */
export const FLORIDA_MEDIAN_DEALER_FEE: Sourced<number> = {
  value: 1_299,
  source: read(
    "CarEdge, Florida Dealer Fee Report, caredge.com/reports/states/florida (data updated 2026-11-29): $1,299, the median across the 1,267 rated dealers that show a fee on their quotes of each dealer's median total dealer fees, the doc fee and every other fee the dealer adds, government charges left out (from a wider sample of 7,702 quotes at 1,377 graded dealers)",
  ),
};

// --- The table for one year ----------------------------------------------------------------

const surtaxSource: Record<FloridaYear, FigureSource> = {
  2026: read(
    "Florida DOR, Form DR-15DSS 2026 (R. 11/25), each county's total, by the counties holding at least 5% of the ZIP code's land in the US Census Bureau's 2020 ZCTA to county relationship file",
  ),
  2027: read(
    "Florida DOR, Form DR-15DSS 2026 (R. 11/25) with the TIPs of 2026-11-20 for 2027 (Broward 26A01-14, Gadsden 26A01-17, Gilchrist 26A01-18, Gulf 26A01-19), by the counties holding at least 5% of the ZIP code's land in the US Census Bureau's 2020 ZCTA to county relationship file",
  ),
};

const tables = new Map<FloridaYear, FeeTable>();

function surtaxByZip(year: FloridaYear): Record<string, RateRange> {
  // No prototype, so that a ZIP code such as "constructor" is never found in it.
  const byZip: Record<string, RateRange> = Object.create(null);
  for (const zip of floridaZipCodes()) {
    const rates = (surtaxCounties(zip, year) ?? []).map((county) => county.rateBp);
    byZip[zip] = { low: Math.min(...rates), high: Math.max(...rates) };
  }
  return byZip;
}

/**
 * Florida's figures in force at an instant (floridaYear decides the year). Built once a year
 * and kept: the table of a year never changes while the process runs.
 */
export function floridaFeeTable(asOf: Date): FeeTable {
  const year = floridaYear(asOf);
  let table = tables.get(year);
  if (table === undefined) {
    table = {
      state: "FL",
      year,
      salesTaxRate: FLORIDA_SALES_TAX,
      surtaxByZip: { value: Object.freeze(surtaxByZip(year)), source: surtaxSource[year] },
      surtaxCapDollars: FLORIDA_SURTAX_CAP,
      stateFees: { plateMoved: FLORIDA_FEES_PLATE_MOVED, noPlate: FLORIDA_FEES_NO_PLATE },
      typicalDealerFee: FLORIDA_TYPICAL_DEALER_FEE,
    };
    tables.set(year, table);
  }
  return table;
}
