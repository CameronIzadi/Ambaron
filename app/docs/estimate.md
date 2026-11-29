# The out-the-door estimate

This is the contract for the out-the-door estimate: the list price of a car plus what the buyer would pay on top of it, worked out by code from public rates and typical fees, without contacting a dealer. Change the contract and the code in `src/estimate/` together. Every figure in it was read on 29 November 2026.

## Who reads it

- **The plan's features:** a line on every card, on Free and Plus, and the items behind it when the buyer asks.
- **The public calculator:** a page where a shopper enters a price and a ZIP code ("For the public calculator" below).
- **Long distance:** the same estimate with the cost of shipping as a line of its own, for one all-in number.
- **The Buying Pass:** what the tax on a dealer's written quote should be, to hold the quote against.

## The card and the tool

_To be written by the lead of the plan's features when the card line and the tool are wired. Nothing in `src/listings/` or `src/agent/` calls the estimator yet, and no tool sends the breakdown._

## Which estimate a buyer gets

The watch is nationwide (the owner's decision of 29 November 2026). The buyer's state comes from their ZIP code, through the `zipcodes` package the app already uses for the buyer's clock (`stateOfZip` in `src/estimate/estimator.ts`).

- **Full:** buyer and dealer both in Florida. The dealer's state is compared trimmed and upper-cased with `FL`.
- **Tax only:** any other pair, an empty or unknown dealer state among them, when the buyer's state has a fair single rate ("The tax-only line" below). A Florida buyer whose dealer is elsewhere gets Florida's 6% this way.
- **None,** with a fixed reason, checked in this order: `no_price` (the price is null or 0), `unknown_zip` (the ZIP code is not five digits, or `zipcodes` does not know it), `no_single_rate` (the buyer's state has no fair single rate). The real estimator never returns `not_florida`, which stays in the type for the stand-in.

A price, a dealer's fee or an extra line that is not whole dollars, or is negative, and an extra line whose low is above its high, throw `RangeError` before anything else: they are a fault in the caller, never something the buyer did. So does an amount too large to tax exactly (past about $6 trillion).

## What it includes and what it leaves out

A full estimate has these lines, in this order:

1. **The price,** from the listing.
2. **The dealer's fee:** the dealer's own figure when it is disclosed; the typical Florida range ($1,000 to $1,300) when it is not, with the assumption `dealer_fee_typical`; no line when the dealer charges none.
3. **Sales tax,** 6% of the price, the dealer's fee and any extra line the caller marks as taxed. A dealer's own fee is taxed; state fees are not (Rule 12A-1.007(1)(a), F.A.C.; DOR TAA 10A-053).
4. **The county surtax,** at the buyer's home county's rate, on the first $5,000 of that same taxable amount. It is always a line, $0 in a county with none. A car whose taxable amount is under $5,000 pays it on the whole amount.
5. **Title and registration** (state fees): $80 to $97 when the buyer moves a plate, $356 to $391 when they have none, and $80 to $391 with `plate_unknown` when that is not known.
6. **The caller's extra lines** as given (today only `shipping`, from long distance).

A tax-only estimate is exactly two lines: the price, and the buyer's state's rate times the price. Nothing else, so no dealer's fee, surtax, state fees or extra line, and no assumption.

Every estimate leaves out a trade-in, rebates, financing costs (documentary stamp tax on a note among them) and add-on products (service contracts, which Florida taxes without the $5,000 limit, among them). It also leaves out the $1 tire fee on a new car, the battery fee (imposed on the dealer), a registration renewed at the same time and a 24-month registration.

## The arithmetic and rounding

- Rates are in basis points (600 is 6%) and may be a half (Minnesota's 6.875% is 687.5). Amounts are whole dollars, as listings store a price.
- Each line is rounded on its own to the nearest dollar, half up, in whole numbers: `taxOn(amount, rate)` is `floor((amount * 2 * rate + 10,000) / 20,000)`. So $30,025 at 6% is $1,802 (from $1,801.50), and $5,000 at Broward's 1.25% is $63 (from $62.50).
- Each line is a low and a high. The low end of every line goes with the low end of the others: the low tax is on the low taxable amount, the low surtax at the lowest county rate on the low taxable amount up to $5,000.
- The totals are the sums of the lines' lows and highs.
- A tax-only line takes the state's minimum where it has one (Virginia $75; West Virginia $30, which is 6% of $500).

Worked by hand: a $30,000 car in Miami-Dade (33101), the dealer's fee not disclosed, the plate not known, on 29 November 2026. Price $30,000; dealer's fee $1,000 to $1,300; sales tax 6% of $31,000 to $31,300, $1,860 to $1,878; surtax 1% of $5,000, $50; title and registration $80 to $391. Total $32,990 to $33,619. The card reads "Out the door: about $33,000 to $33,600".

## The Florida table (`src/estimate/florida.ts`)

Every figure carries its source and the day it was read in code (`Sourced`, `FigureSource`). From the research of 29 November 2026 (`output/research/florida-tax-and-fees.md`, not committed).

| Figure                              | Value                  | Source                                                                                                                                                                                            |
| ----------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sales tax                           | 6%                     | ch. 212, Fla. Stat. (2026), ss. 212.05 and 212.06; DOR TIP 26A01-01 (2026-02-11)                                                                                                                  |
| Surtax cap                          | the first $5,000       | s. 212.054(2)(b)1.; Rule 12A-15.004(2)(c)1.; by the residence county, s. 212.054(3)(a)2.                                                                                                          |
| County surtaxes, 2026               | 0% to 2% (67 counties) | DOR Form DR-15DSS for 2026 (R. 11/25), `dr15dss_26.pdf`                                                                                                                                           |
| County surtaxes, 2027               | four rises             | DOR TIPs 26A01-14, -17, -18, -19 (2026-11-20)                                                                                                                                                     |
| Title and registration, plate moved | $80 to $97             | FLHSMV fees-01 (Rev. 04/26); s. 319.32; s. 320.0609; the $4.60 plate transfer as listed by the Hillsborough and Marion county tax collectors (secondary)                                          |
| Title and registration, no plate    | $356 to $391           | FLHSMV fees-01 (Rev. 04/26) and fees-03 (Rev. 09/26); ss. 319.32, 320.072(1) ($225), 320.0607(5) ($28 plate), 320.08(2) and (3), 320.131 ($2 temporary tag)                                       |
| Typical dealer fee                  | $1,000 to $1,300       | CarEdge, Florida Dealer Fee Report (data updated 2026-11-29): median total dealer fees $1,299 across 7,702 quotes at 1,377 dealers; about $995 at the 25th percentile by the research's own count |
| Median dealer fee                   | $1,299                 | the same report; used only by the public calculator                                                                                                                                               |

How the state fees are made up. Moving a plate: from a Florida title's transfer with no lien ($75.25) and the $4.60 plate transfer, to a title last issued in another state with a lien ($87.25), the $0.50 branch fee, the $4.60 transfer, the $2 electronic transfer fee and the $2.50 paper title. No plate: from $75.25, the $225 initial registration fee, the $28 plate and 12 months of registration for a car under 2,500 lb ($27.60), to $87.25, $225, $28, 12 months for 3,500 lb and over ($45.60), the branch fees, a $2 temporary tag and a paper title.

Corrections the research made, kept in the code's comments beside the figures: $85.25 is the title for a used car last titled in another state, and a used car with a Florida title pays $75.25; the $77.25 new-car title already holds the $2 lemon-law fee; the unsuffixed `dr15dss.pdf` serves the 2025 form, so a refresh reads `dr15dss_26.pdf` (and next year's suffixed name). Hillsborough is 1.5%: its 2025 suspension ended on 1 June 2025.

Not confirmed by the research: how the $4.60 plate transfer is made up, and whether every county charges the $0.50 branch fee; a DOR ruling that names a predelivery fee as taxable (the conclusion rests on Rule 12A-1.007(1)(a), TAA 10A-053 and the wording s. 501.976(18) requires); the upper quartile of Florida dealer fees; how rebates, negative equity and GAP products are taxed. Edmunds' $899 median doc fee could not be read, and no source was found for $1,499 or for "$1,500 to $3,000": none of the three is used anywhere (a test holds the folder to that).

## The 2027 change and the yearly re-read

`floridaYear(asOf)` chooses the figures by the instant asked about: 2027's from 1 January 2027 at 00:00 on Florida's eastern clock (`America/New_York`), 2026's before. Four counties rise on that day: Broward 1% to 1.25%, Gadsden 1.5% to 2%, Gilchrist 1% to 2%, Gulf 1% to 1.5%. No county falls: every component the 2026 form shows ending on 31 December 2026 was extended (Brevard, Charlotte, Liberty, Santa Rosa), as were five that end later (Escambia, Hillsborough, Leon, Okaloosa, St. Lucie). An instant before 2026 gets 2026's figures. **An instant in 2028 or later still gets 2027's**, because no later year has been read: the table must be read again each November, when DOR publishes the next year's surtaxes (counties must notify DOR by 16 November, s. 212.054(7)(a)), and a 2028 column added. An estimator is built for one instant (`outTheDoorEstimator(asOf)`), so a caller builds one for each "now".

## ZIP code to county (`src/estimate/florida-zips.ts`, `src/estimate/zips.ts`)

- **The source:** the US Census Bureau's 2020 ZCTA-to-county relationship file (public domain; `https://www2.census.gov/geo/docs/maps-data/data/rel2020/zcta520/tab20_zcta520_county20_natl.txt`, 6.8 MB, Last-Modified 9 December 2021). It is never committed. `scripts/build-florida-zips.ts <path>` makes the committed table from it: each ZIP code tabulation area with land in a Florida county, with each county's share of the ZIP's land in basis points, largest first. The output is sorted, so a rebuild gives the same bytes. 1,013 ZIP codes, 137 of them in more than one county.
- **By land area, not by addresses or people.** A ZIP code with all its homes on one side of a county line can still show land on the other.
- **ZIP codes of post-office boxes alone, or of a single site, have no ZCTA,** so they are not in the table: 481 of the Florida ZIP codes `zipcodes` knows.
- **The 5% rule:** a county counts for a ZIP code's surtax only with at least 5% of its land (`COUNTY_SHARE_MIN_BP`). The surtax is one figure when every county that counts has the same rate, and a range across their rates when they differ, with the assumption `zip_crosses_counties`.
- **A Florida ZIP code that is not in the table** (`zipcodes` says it is in Florida, the table has no entry) gets the surtax as the full range from 0 to the year's highest county rate (2% in both years), with the assumption `zip_county_unknown`. A ZIP code `zipcodes` does not know at all is `unknown_zip`.
- The law taxes by "the residence address of the purchaser on the registration or title document" (s. 212.054(3)(a)2.), not by ZIP code: once the buyer gives a street address, DOR's address database settles it exactly. That is not built.

## The tax-only line and its states (`src/estimate/states.ts`)

Fifteen states have a line, by the lead's decision on the research of 29 November 2026 into where one rate is a fair statement of the tax on an ordinary car bought from a dealer: Florida 6% (for a Florida buyer whose dealer is elsewhere; the county surtax of at most $100 is the "local taxes" left out), Idaho 6%, Indiana 7%, Kentucky 6%, Maine 5.5%, Massachusetts 6.25%, Michigan 6%, Minnesota 6.875%, Mississippi 5%, New Jersey 6.625%, Rhode Island 7%, Texas 6.25%, Vermont 6%, Virginia 4.15% ($75 minimum) and West Virginia 6% ($30 minimum).

Each carries two sources: first, the Florida Department of Revenue's row in Tax Information Publication 26A01-01, "Motor Vehicle Sales Tax Rates by State (As of February 11, 2026)", issued 11 February 2026 and read on 29 November 2026, whose column is headed "State Sales Tax Rate (does not include local taxes)"; second, the state's own page or statute, with how it was confirmed (an official page read, or a search excerpt where the state's site refused the fetch). Every rate matches DOR's row. DOR's publication says its chart "should not be used to determine tax due to another state": that is why each state also carries its own source, and why the line says "With state sales tax" and "Local taxes and fees not included", never that this is the tax due.

Every other state and the District of Columbia has no line, each with its reason as data (`NO_SINGLE_RATE`): local taxes apply (twenty states, California, New York and Pennsylvania among them); a cap or two rates (South Carolina's 5% up to $500, Connecticut's 6.35% or 7.75% by price); no sales tax on a car but another tax in its place, or none (Alaska, Delaware, the District, Georgia, Iowa, Maryland, Montana, New Hampshire, New Mexico, North Carolina, North Dakota, Oregon, South Dakota), where a line of "price plus nothing" would read as no tax due; and Oklahoma, whose 1.25% leaves out a 3.25% excise.

## The dealer's fee from a listing (`src/estimate/dealer-fee.ts`)

`dealerFeeFromListing({ price, priceWithFees, estimatedDealerFees, feeDisclosure })`, all nullable plain values, gives the seam's `DealerFee` by this rule, in this order:

1. `price_with_fees` above `price`: `disclosed`, with the difference.
2. Else an `estimated_dealer_fees` from 1 to 9,999: `disclosed`, with it.
3. Else a `fee_disclosure` of `no_dealer_fees` or `included`: `none` (a fee inside the price adds nothing to it).
4. Else `not_disclosed`.

An amount that is not whole dollars, or is negative, counts as missing. The listings provider documents `estimated_dealer_fees` (the amount the dealer's own website says it adds, else its typical fee where it consistently shows one; never inside `price_with_fees`) and `fee_disclosure` (`itemized`, `included`, `added`, `no_dealer_fees`, `not_disclosed`, or null). The app does not take those two fields from the provider yet, and **none of this has met the live service**: wiring it to stored rows is the listings code's.

## The wording (`src/estimate/wording.ts`)

Fixed wording, written by code, never model output. The owner approves every sentence before it reaches a real phone.

The card, amounts to the nearest $100, half up:

- full: "Out the door: about $33,000 to $33,600", or "Out the door: about $32,300" when both ends round alike;
- tax only, two lines: "With state sales tax: about $31,900" and "Local taxes and fees not included";
- none: no line.

The items behind it (`breakdownItems`, `breakdownText`), in exact dollars: a heading ("What the 2022 Honda CR-V EX would cost out the door:", or "with Texas sales tax:"), one line for each item and the total, one sentence for each assumption, then what it leaves out and that it is not a quote. The labels: "Price"; "Dealer's fee, the dealer's own figure", "Dealer's fee, the typical range for Florida dealers" or "Dealer's fee, the median for Florida dealers"; "Florida sales tax, 6%" (or the state and its rate, or "the $75 minimum"); "County surtax, 1% of the first $5,000 (Miami-Dade County)", "County surtax, 1.5% (Hillsborough County) or 1% (Pasco County) of the first $5,000", "County surtax, none in Collier County", "County surtax, none to 2% of the first $5,000, by your county"; "Title and registration, moving your plate", "Title and registration, new plate", or both cases spelled out; "Shipping"; "Total". `unavailableText` gives one sentence for each reason there is none, and `countyNamesOfZip` the counties that count for a ZIP code. No source's name reaches a buyer's words: CarEdge, DR-15DSS and the Census are named only in code and here. The full list with an example of each is in the report of the session that wrote it, and pinned word for word in `test/estimate-wording.test.ts`.

The facts `breakdownText` takes besides the estimate (the buyer's ZIP code and the instant) must be the estimate's own: it reads the county names and rates from them.

## For the public calculator

A shopper enters a price and a ZIP code, with no car stored, no buyer signed in and no model. `src/estimate/index.ts` exports what the page needs and nothing of a buyer or a listing: `calculatorEstimate`, `CALCULATOR_PRICE_MAX`, the types `CalculatorInput`, `CalculatorResult`, `BreakdownItem` and the estimate's own, and `dollarText` and `percentText`.

`calculatorEstimate({ priceDollars, zip, plate? }, asOf)` takes the dealer to be in the shopper's own state and its fee to be the median Florida dealers charge, $1,299, as one figure (the launch plan uses one figure on that page, where a card uses the range). It returns the estimate; its lines, each with a fixed `label`, an `amount` in exact dollars and the two as one `text`, then the total; one sentence for each assumption; the notes (what it leaves out, and that it is not a quote); and, when there is no estimate, the one sentence that says why. A price that is not whole dollars from $1 to $10,000,000 throws `RangeError`: the page refuses it first, in its own words.

Worked example: $30,000 in 33101, no plate given, on 29 November 2026.

| Label                                                     | Amount                              |
| --------------------------------------------------------- | ----------------------------------- |
| Price                                                     | $30,000                             |
| Dealer's fee, the median for Florida dealers              | $1,299                              |
| Florida sales tax, 6%                                     | $1,878 (6% of $31,299 is $1,877.94) |
| County surtax, 1% of the first $5,000 (Miami-Dade County) | $50                                 |
| Title and registration                                    | $80 to $391                         |
| Total                                                     | $33,307 to $33,618                  |

Assumptions: "The dealer's fee is the median Florida dealers charge, since each dealer sets its own." and "Title and registration cover both cases, since it is not known whether you have a plate to move." Notes: "It leaves out a trade-in, rebates, financing costs and add-on products." and "This is an estimate from public tax rates and typical fees, not a quote from the dealer." A Texas shopper gets "Texas sales tax, 6.25%: $1,875" and "Total: $31,875"; a Georgia shopper gets no lines and "I can estimate the tax only for Florida and a few states with one statewide rate, and yours is not one of them yet."

## The seam (`src/estimate/types.ts`)

- **`FeeTable`:** the figures for one state and one year, each with its source: the sales tax rate, the county surtax by the buyer's ZIP code (a low and a high rate), the part of the price it applies to, the state fees for the two cases, and the typical dealer fee. `floridaFeeTable(asOf)` builds Florida's.
- **`OutTheDoorInput`:** the price in whole dollars, the buyer's ZIP code, the dealer's state, the dealer's fee (disclosed with its amount, not disclosed, or none), whether the buyer has a plate to move when known, and extra lines, each with a low, a high and whether it is taxed.
- **`OutTheDoorEstimate`:** unavailable, with a fixed reason (`not_florida`, `no_price`, `unknown_zip`, `no_single_rate`), or available with its `coverage` (`full` or `tax_only`), a low and a high total, its lines (each a kind, a low, a high and where the amount came from) and its assumptions (`dealer_fee_typical`, `plate_unknown`, `zip_crosses_counties`, `zip_county_unknown`).
- **`Estimator`:** one method, `estimate`. `outTheDoorEstimator(asOf)` is the real one; `estimateOutTheDoor(input, asOf)` is the same in one call.
- **`estimateFault`:** the shape every estimate must have: a known reason; a known coverage; whole dollars that are not negative, low at most high, on every line and in the totals; one price line, first and above zero; totals that are the sums. A full one has a sales tax line and a state fees line. A tax-only one is exactly the price and one sales tax line, with no assumption. It checks the shape, not the arithmetic.

## The stand-in (`src/estimate/fake.ts`)

`FakeEstimator` and its table have made-up round figures, read from nowhere, and return coverage `full`. It is for tests and the demo: no file under `src/` but its own names it (`test/estimate.test.ts`).

## Tests this contract needs

- `test/estimate.test.ts`: the seam and the stand-in, `estimateFault` for both coverages.
- `test/estimate-zips.test.ts`: the committed ZIP table without the Census file (the count, Florida's 67 counties only, shares adding to all of each ZIP, known ZIP codes, the 5% rule, a post-office-box ZIP missing), and a byte-for-byte rebuild when `CENSUS_ZCTA_COUNTY_FILE` names the Census file (skipped otherwise).
- `test/estimate-florida.test.ts`: the 67 counties and their rates, the four 2027 rises and no fall, the research's count of ZIP codes whose counties' rates differ (97 at 2026's rates, 99 at 2027's), the year at midnight in Florida, every figure with a citation and the day it was read, and none of the unsourced figures anywhere in the folder.
- `test/estimate-states.test.ts`: the fifteen states, each of the 51 in exactly one table, the rates as DOR gives them, both sources.
- `test/estimate-estimator.test.ts`: the worked examples by hand (Miami-Dade, Collier, Citrus, Hamilton, a ZIP across counties, a ZIP missing from the table, a car under $5,000), each dealer's fee and each plate, taxed and untaxed extras, rounding, Broward across midnight, tax only and none for other states, the order of the reasons, faults in the caller, and a sweep over every Florida ZIP code that every estimate passes `estimateFault`.
- `test/estimate-dealer-fee.test.ts`: each branch of the fee rule in order, and odd values.
- `test/estimate-wording.test.ts`: every sentence word for word, for each case.
- `test/estimate-calculator.test.ts`: the worked example, the plate, other states, a bad price, and what `index.ts` exports.

## Choices made here that Cameron should confirm

- **The states that get a tax-only line:** Florida and the fourteen above. Connecticut and South Carolina are left out though both could be exact with a price rule in code; New Jersey's line leaves out its 0.4% surcharge on new cars of $45,000 and more; Idaho's leaves out the taxes some resort cities may levy.
- **Rounding the card to $100,** half up, where the items behind it are in exact dollars.
- **The wider range when the dealer's fee is not disclosed:** the card's line carries the typical $1,000 to $1,300, so a card for such a car shows a range about $300 wider than one whose dealer discloses its fee.
- **CarEdge named as a source only in code and in this contract, never to a buyer.** A buyer reads "the typical range for Florida dealers".
- **The minimums of Virginia ($75) and West Virginia ($30)** are applied, which the lead's rule ("the rate times the price") did not state.
- **The year changes on Florida's eastern clock,** as briefed, though the western panhandle keeps Central time.
- **A tax-only line for a Florida buyer leaves out the county surtax** (at most $100), as "local taxes".
- **The calculator's wording uses "I"** in its one sentence for an unknown ZIP code and for a state with no line, as the texts do.

## Known limits

- **The ZIP table is by land area,** not by addresses: a ZIP code whose homes lie in one county can show a range across two. DOR's address database or HUD's crosswalk by residential addresses would be closer and were not used (the first was not downloaded, the second needs an account).
- **A Florida ZIP code of post-office boxes** gets the widest surtax range, none to 2%, $0 to $100.
- **The western panhandle keeps Central time,** so there the 2027 figures start an hour early (at 23:00 on 31 December, local time). Of the four counties that change, only part of Gulf is in Central time (from memory, not checked).
- **2028 and later use 2027's figures** until the table is read again.
- **The typical dealer fee comes from one company's data,** a competitor's, skewed toward franchised dealers and its own buyers, and moves daily.
- **The state fees are ranges for an ordinary car;** a truck over 5,000 lb net is registered by gross weight and pays no $225, which the ranges do not cover.
- **A tax-only line is a state's base rate,** with no local taxes and no fees. It is never the tax due.
- **The fee-from-fields rule has not met the listings provider,** and the two fields it needs are not stored.
- **Nothing calls the estimator yet:** the card line and the tool are the lead's to wire.
