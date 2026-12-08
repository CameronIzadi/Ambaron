# The out-the-door estimate

This is the contract for the out-the-door estimate: the list price of a car plus what the buyer would pay on top of it, worked out by code from public rates and typical fees, without contacting a dealer. Change the contract and the code in `src/estimate/` together. Every figure in it was read on 29 November 2026.

## Who reads it

- **The plan's features:** a line on every card, on Free and Plus, and the items behind it when the buyer asks.
- **The public calculator:** a page where a shopper enters a price and a ZIP code ("For the public calculator" below).
- **Long distance:** the same estimate with the typical cost of shipping as a line of its own, for one all-in number ("Shipping across distance" below).
- **The Buying Pass:** what the tax on a dealer's written quote should be, to hold the quote against.

## The card and the tool

The owner's decision of 29 November 2026: every card, on Free and Plus alike, carries one line written by code from the stored row when the card is sent, and the items behind it go to the buyer when they ask, through a tool whose text code writes. No figure of it is typed by a model.

### The line on a card

The outbox works the estimate out for each car of a text when it writes the cards (`resolveCars` in `src/actions/outbox.ts`), through `storedCarCardLines` in `src/estimate/listing.ts`, and hands the lines to `cardText` (`src/listings/wording.ts`), which does not import the estimator. Where each input comes from:

- **The price:** the row's stored `price`.
- **The buyer's ZIP code:** the `postal_code` of the row's own search, read in the buyer's scope in the same transaction. Each car of a text is worked out for its own search's ZIP code.
- **The dealer's state:** the row's stored `dealer_state`, read as below.
- **The dealer's fee:** `dealerFeeFromListing` over the row's `price`, `price_with_fees`, `estimated_dealer_fees` and `fee_disclosure` (a stored disclosure outside the provider's five words, as `isFeeDisclosure` narrows it, counts as none given).
- **The plate:** not known on a card, so the state fees span both cases.
- **The instant:** the outbox's clock when the card is written.

What the card carries, from `cardEstimateLines`:

- **Full** (buyer and dealer both in Florida): one line, "Out the door: about $33,000 to $33,600". It is shown when the dealer's fee is not disclosed too, with the typical range, which makes it about $300 wider (the lead's decision).
- **Tax only** (any other pair, for a buyer's state with one fair rate): two lines, "With state sales tax: about $31,800" and "Local taxes and fees not included".
- **None:** no line, for a buyer's state with no fair single rate, a ZIP code the lookup does not know, or a car with no price.

The lines go directly after the price lines (the price and miles, the drop line, the "with dealer fees" line) and before the comparison with similar cars. Every card that shows a car has them: a search's read-back, `show_matches`, an alert's new car and its price-drop card. The one-line card of a car no longer listed has none.

```
2022 Honda CR-V EX
$25,480 · 31,204 miles
$26,279 with dealer fees
Out the door: about $28,000 to $28,300
About $900 under similar cars
Gray · North Shore Honda
12 miles away · listed 2 days ago
```

(A Miami-Dade ZIP code, the dealer's own fee of $799, the plate not known: $25,480 + $799 + $1,577 + $50 + $80 to $391 is $27,986 to $28,297.)

**Nothing of it is stored** on the row or anywhere code reads it back: the thread keeps the text as sent, as it keeps every card, and that is all. It is worked out again each time a card is written, so a card sent on 1 January 2027 uses that year's surtax, and a car whose price or fee fields change is shown at the new figures. A stored row cannot hold an amount the estimator refuses (the desk keeps whole dollars from 0 to 2,000,000); should one, the card goes without its line rather than the whole text failing.

**The dealer's state as the card reads it** (`dealerStateOf`). The provider documents the field only as "Dealer state." with no format, and only the stand-in's `FL` has been seen. So the caller reads it trimmed and in any letter case: `FL` or `Florida` is Florida; anything else, or nothing, is not. A Florida buyer at a dealer whose state is missing or written another way (`Fla`, say) then gets the tax-only line, which claims less and understates nothing it claims.

### The tool (`out_the_door`, `src/estimate/tools.ts`)

One flat object of arguments: `listing_id`, a uuid ("The car, from cars_shown_recently or a tool's answer."), and `plate`, optional, `moved` or `none` ("moved when the buyer has said they have a licence plate to move to the car, none when they have said they have no plate. Null when they have not said."). Trust `customer` only, so a report from outside, a timer and an alert run are never offered it and `executeTool` refuses it there. Not marked `acts`: it texts the buyer and nobody else. Its label for the development pages is `estimating`.

What it does: it loads the buyer's own stored row that has not run out (another buyer's car and a run-out car get the refusal `car_details` gives; a car no longer listed is refused in words of its own, and nothing is sent), reads the row's search for the ZIP code, works out the estimate with the plate if one was given, and code texts the buyer `breakdownText` with the car's name from `carName`, or the one fixed sentence for why there is none (`unavailableText`). The text is recorded under the buyer's lock. **One breakdown per car per event:** its key is `breakdownKey(eventId, listingId)`, from the event and the car alone, as an alert's text is keyed from its event (`alertTextKey`), and not from the call's place in the run (`nextKey`) nor from the plate. The tool looks that key up before it reads the listing or works anything out, in its first read and again under the lock. When a text is already recorded, it only makes sure that text is sent (one already sent is not sent again and does not count against the run's texts) and tells the model, with status `already_texted`, that code has already texted the buyer this car's estimate in this turn, not to repeat it or type any figure of it, and not to call the tool again for this car now; that answer names no coverage and no assumption, since the stored text may have been worked out with another plate or from a row that has since run out. So a second call in the same run sends nothing, a replay of the event with another plate sends nothing and claims nothing about the plate, and a replay after the row ran out is not a refusal. A later event for the same car sends a new breakdown. A breakdown holds no web address and no car's photo, so the first-text rule (`REPLY_FIRST`, for texts with cars or addresses) does not apply to it.

What the model is told: that code has texted the buyer every item and the total (or why there is none), not to repeat it, and not to type any figure of it; the estimate's `coverage` (`full`, `tax_only`, or null when there is none); its `assumptions` as codes; or its `reason` as a code. **No amount of the estimate is in `out_the_door`'s answer** (a test holds the answer to having no digit at all). That is a claim about this tool's answer only: in the same run the state note's `cars_shown_recently` gives the model each car's price and miles, and `car_details` can hand it the price, the price with fees, the dealer's estimated fee and its disclosure, from which a fee or a total could be worked out. The buyer's rules forbid typing any figure of a car, the estimate's among them; code does not stop it. A later run also reads the sent texts in the message history, as it reads every card ("Known limits").

The buyer's rules carry one line for it (`src/agent/rules/features.ts`): what a card's estimate is for each pair of states, to call `out_the_door` when the buyer asks what a car costs out the door or with tax or what is in the estimate, to give `plate` only when the buyer has said, never to type an out-the-door figure, a tax or a fee itself, and, if asked, that it is an estimate from public tax rates and typical fees and not the dealer's quote, leaving out a trade-in, rebates, financing and add-ons. Two eval scenarios measure it (`f10` and `f11` in `scripts/eval-scenarios/20-features.json`).

## Which estimate a buyer gets

The watch is nationwide (the owner's decision of 29 November 2026). The buyer's state comes from their ZIP code, through the `zipcodes` package the app already uses for the buyer's clock (`stateOfZip` in `src/estimate/estimator.ts`).

- **Full:** buyer and dealer both in Florida. The dealer's state is compared trimmed and upper-cased with `FL`; the card and the tool read a stored `Florida` as `FL` before they ask (`dealerStateOf`, "The card and the tool" above).
- **Tax only:** any other pair, an empty or unknown dealer state among them, when the buyer's state has a fair single rate ("The tax-only line" below). A Florida buyer whose dealer is elsewhere gets Florida's 6% this way.
- **None,** with a fixed reason, checked in this order: `no_price` (the price is null or 0), `unknown_zip` (the ZIP code is not five digits, or `zipcodes` does not know it), `no_single_rate` (the buyer's state has no fair single rate). The real estimator never returns `not_florida`, which stays in the type for the stand-in.

A price, a dealer's fee, an extra line or a typical fee given in the options (only the calculator gives one) that is not whole dollars, is negative or is above `AMOUNT_MAX_DOLLARS` ($1,000,000,000), a range whose low is above its high, and more than `EXTRA_LINES_MAX` (20) extra lines throw `RangeError` before anything else: they are a fault in the caller, never something the buyer did. The ceiling keeps every sum exact: the largest taxable amount is then $22 billion, and $22 billion times twice the highest rate is about 3 x 10^13, far inside the 2^53 up to which whole numbers are exact. So every estimate the estimator returns for an input it accepts passes `estimateFault`, which a seeded property test holds it to.

## What it includes and what it leaves out

A full estimate has these lines, in this order:

1. **The price,** from the listing.
2. **The dealer's fee:** the dealer's own figure when it is disclosed; the typical Florida range ($1,000 to $1,300) when it is not, with the assumption `dealer_fee_typical`; no line when the dealer charges none.
3. **Sales tax,** 6% of the price, the dealer's fee and any extra line the caller marks as taxed. A dealer's own fee is taxed; state fees are not (Rule 12A-1.007(1)(a), F.A.C.; DOR TAA 10A-053).
4. **The county surtax,** at the buyer's home county's rate, on the first $5,000 of that same taxable amount. It is always a line, $0 in a county with none. A car whose taxable amount is under $5,000 pays it on the whole amount.
5. **Title and registration** (state fees): $80 to $97 when the buyer moves a plate, $356 to $391 when they have none, and $80 to $391 with `plate_unknown` when that is not known.
6. **The caller's extra lines** as given (today only `shipping`, from long distance's table, untaxed: "Shipping across distance" below).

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

| Figure                              | Value                  | Source                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sales tax                           | 6%                     | ch. 212, Fla. Stat. (2026), ss. 212.05 and 212.06; DOR TIP 26A01-01 (2026-02-11)                                                                                                                                                                                                                                                                                           |
| Surtax cap                          | the first $5,000       | s. 212.054(2)(b)1.; Rule 12A-15.004(2)(c)1.; by the residence county, s. 212.054(3)(a)2.                                                                                                                                                                                                                                                                                   |
| County surtaxes, 2026               | 0% to 2% (67 counties) | DOR Form DR-15DSS for 2026 (R. 11/25), `dr15dss_26.pdf`                                                                                                                                                                                                                                                                                                                    |
| County surtaxes, 2027               | four rises             | DOR TIPs 26A01-14, -17, -18, -19 (2026-11-20)                                                                                                                                                                                                                                                                                                                              |
| Title and registration, plate moved | $80 to $97             | FLHSMV fees-01 (Rev. 04/26); s. 319.32; s. 320.0609; the $4.60 plate transfer as listed by the Hillsborough and Marion county tax collectors (secondary)                                                                                                                                                                                                                   |
| Title and registration, no plate    | $356 to $391           | FLHSMV fees-01 (Rev. 04/26) and fees-03 (Rev. 09/26); ss. 319.32, 320.072(1) ($225), 320.0607(5) ($28 plate), 320.08(2) and (3), 320.131 ($2 temporary tag)                                                                                                                                                                                                                |
| Typical dealer fee                  | $1,000 to $1,300       | CarEdge, Florida Dealer Fee Report (data updated 2026-11-29): the median dealer fee below as the high end; about $995, the 25th percentile of the same dealer-level figures by the research's own count, as the low end                                                                                                                                                    |
| Median dealer fee                   | $1,299                 | the same report: the median, across the 1,267 rated Florida dealers that show a fee on their quotes, of each dealer's own median total dealer fees (the doc fee and every other fee the dealer adds, government charges left out). The 7,702 quotes at 1,377 graded dealers are the wider sample those dealers come from. Used as one figure only by the public calculator |

How the state fees are made up. Moving a plate: from a Florida title's transfer with no lien ($75.25) and the $4.60 plate transfer, to a title last issued in another state with a lien ($87.25), the $0.50 branch fee, the $4.60 transfer, the $2 electronic transfer fee and the $2.50 paper title. No plate: from $75.25, the $225 initial registration fee, the $28 plate and 12 months of registration for a car under 2,500 lb ($27.60), to $87.25, $225, $28, 12 months for 3,500 lb and over ($45.60), the branch fees, a $2 temporary tag and a paper title.

Corrections the research made, kept in the code's comments beside the figures: $85.25 is the title for a used car last titled in another state, and a used car with a Florida title pays $75.25; the $77.25 new-car title already holds the $2 lemon-law fee; the unsuffixed `dr15dss.pdf` serves the 2025 form, so a refresh reads `dr15dss_26.pdf` (and next year's suffixed name). Hillsborough is 1.5%: its 2025 suspension ended on 1 June 2025.

Not confirmed by the research: how the $4.60 plate transfer is made up, and whether every county charges the $0.50 branch fee; a DOR ruling that names a predelivery fee as taxable (the conclusion rests on Rule 12A-1.007(1)(a), TAA 10A-053 and the wording s. 501.976(18) requires); the upper quartile of Florida dealer fees; how rebates, negative equity and GAP products are taxed. Edmunds' $899 median doc fee could not be read, and no source was found for $1,499 or for "$1,500 to $3,000": none of the three is used anywhere (a test holds the folder to that).

## The 2027 change and the yearly re-read

`floridaYear(asOf)` chooses the figures by the instant asked about: 2027's from 1 January 2027 at 00:00 on Florida's eastern clock (`America/New_York`), 2026's before. Four counties rise on that day: Broward 1% to 1.25%, Gadsden 1.5% to 2%, Gilchrist 1% to 2%, Gulf 1% to 1.5%. No county falls: every component the 2026 form shows ending on 31 December 2026 was extended (Brevard, Charlotte, Liberty, Santa Rosa), as were five that end later (Escambia, Hillsborough, Leon, Okaloosa, St. Lucie). An instant before 2026 gets 2026's figures. **An instant in 2028 or later still gets 2027's**, because no later year has been read: the table must be read again each November, when DOR publishes the next year's surtaxes (counties must notify DOR by 16 November, s. 212.054(7)(a)), and a 2028 column added. An estimator is built for one instant (`outTheDoorEstimator(asOf)`), so a caller builds one for each "now".

## ZIP code to county (`src/estimate/florida-zips.ts`, `src/estimate/zips.ts`)

- **The source:** the US Census Bureau's 2020 ZCTA-to-county relationship file (public domain; `https://www2.census.gov/geo/docs/maps-data/data/rel2020/zcta520/tab20_zcta520_county20_natl.txt`, 6.8 MB, Last-Modified 9 December 2021). It is never committed. `scripts/build-florida-zips.ts <path>` makes the committed table from it: each ZIP code tabulation area with land in a Florida county, with each county's share of the ZIP's land in basis points, largest first. The output is sorted, so a rebuild gives the same bytes. 1,013 ZIP codes, 137 of them in more than one county.
- **By land area, not by addresses or people.** A ZIP code with all its homes on one side of a county line can still show land on the other.
- **ZIP codes of post-office boxes alone, or of a single site, have no ZCTA,** so they are not in the table: 481 of the Florida ZIP codes `zipcodes` knows.
- **The 5% rule:** a county counts for a ZIP code's surtax only with at least 5% of its land (`COUNTY_SHARE_MIN_BP`). The script rounds each share down to the basis point, so a stored 500 always means at least 5% of the land and a county with 4.996% is stored as 499 (rounded half up it was stored as 500 and counted, which the review of 29 November 2026 found; the rebuild changed no ZIP code's counting counties). A ZIP's shares can so fall up to a basis point a county short of 10,000. The surtax is one figure when every county that counts has the same rate, and a range across their rates when they differ, with the assumption `zip_crosses_counties`.
- **A Florida ZIP code that is not in the table** (`zipcodes` says it is in Florida, the table has no entry) gets the surtax as the full range from 0 to the year's highest county rate (2% in both years), with the assumption `zip_county_unknown`. A ZIP code `zipcodes` does not know at all is `unknown_zip`.
- The law taxes by "the residence address of the purchaser on the registration or title document" (s. 212.054(3)(a)2.), not by ZIP code: once the buyer gives a street address, DOR's address database settles it exactly. That is not built.

## The tax-only line and its states (`src/estimate/states.ts`)

Fifteen states have a line, by the lead's decision on the research of 29 November 2026 into where one rate is a fair statement of the tax on an ordinary car bought from a dealer: Florida 6% (for a Florida buyer whose dealer is elsewhere; the county surtax of at most $100 is the "local taxes" left out), Idaho 6%, Indiana 7%, Kentucky 6%, Maine 5.5%, Massachusetts 6.25%, Michigan 6%, Minnesota 6.875%, Mississippi 5%, New Jersey 6.625%, Rhode Island 7%, Texas 6.25%, Vermont 6%, Virginia 4.15% ($75 minimum) and West Virginia 6% ($30 minimum).

Each carries two sources: first, the Florida Department of Revenue's row in Tax Information Publication 26A01-01, "Motor Vehicle Sales Tax Rates by State (As of February 11, 2026)", issued 11 February 2026 and read on 29 November 2026, whose column is headed "State Sales Tax Rate (does not include local taxes)"; second, the state's own page or statute, with how it was confirmed (an official page read, or a search excerpt where the state's site refused the fetch). Every rate matches DOR's row. DOR's publication says its chart "should not be used to determine tax due to another state": that is why each state also carries its own source, and why the line says "With state sales tax" and "Local taxes and fees not included", never that this is the tax due.

Every other state and the District of Columbia has no line, each with its reason as data (`NO_SINGLE_RATE`): local taxes apply (twenty states, California, New York and Pennsylvania among them); a cap or two rates (South Carolina's 5% up to $500, Connecticut's 6.35% or 7.75% by price); no sales tax on a car but another tax in its place, or none (Alaska, Delaware, the District, Georgia, Iowa, Maryland, Montana, New Hampshire, New Mexico, North Carolina, North Dakota, Oregon, South Dakota), where a line of "price plus nothing" would read as no tax due; and Oklahoma, whose 1.25% leaves out a 3.25% excise.

## The dealer's fee from a listing (`src/estimate/dealer-fee.ts`)

`dealerFeeFromListing({ price, priceWithFees, estimatedDealerFees, feeDisclosure })`, all nullable plain values, gives the seam's `DealerFee` by this rule, in this order:

1. `price_with_fees` above a `price` that is itself above zero: `disclosed`, with the difference. A price of 0 is no price, so nothing is subtracted from it and the rule goes on to the next step.
2. Else a `fee_disclosure` of `no_dealer_fees` or `included`: `none` (a fee inside the price adds nothing to it), whatever `estimated_dealer_fees` says.
3. Else an `estimated_dealer_fees` from 1 to 9,999: `disclosed`, with it.
4. Else `not_disclosed`.

The listing's own word comes before the estimate. The provider documents the estimate as for "a priced listing that shows no fee": what the dealer usually adds. Taken before the disclosure, it charged a fee again on a listing that says its fee is in the price (a $30,000 listing with `included` and an estimate of $899 got $899 and $54 of tax added), and overrode a dealer's `no_dealer_fees`. The independent review of 29 November 2026 found this; the order was changed the same day.

An amount that is not whole dollars, or is negative, counts as missing. The listings provider documents `estimated_dealer_fees` (the amount the dealer's own website says it adds, else its typical fee where it consistently shows one; never inside `price_with_fees`) and `fee_disclosure` (`itemized`, `included`, `added`, `no_dealer_fees`, `not_disclosed`, or null). The listings code takes both fields from the provider and stores them (`docs/listings.md`), and the card and the tool read all four from the stored row. **None of this has met the live service.**

## Shipping across distance (`src/estimate/shipping.ts`)

Long distance's first part: for a Florida buyer at a Florida dealer, a car far enough away gets one all-in number, the out-the-door estimate with what shipping it home typically costs as a line of its own. Shippers' quotes are not built: **no shipper is contacted and no quote is asked for**, so the figure is what such a haul typically costs, from published rates, and never an offer. Nothing is booked and Ambaron arranges no transport: the buyer books and pays a shipper directly.

**What the number includes.** One ordinary running car or SUV, on an open carrier, door to door, between Florida metros, with a flexible pickup window of several days, at 2026 prices. **What it leaves out:** an enclosed carrier, a full-size pickup, a lifted or oversized vehicle, a fixed or expedited pickup date, the Keys, small Panhandle towns and rural pickups, the busy season (summer, the snowbird turnaround weeks and holidays), a deposit and its terms, the carrier's insurance and any deductible, and whether the price is a broker's or a carrier's.

**The bands,** three flat ones by the distance from the buyer, each a low and a high in whole dollars, each with its source and the day it was read (`SHIPPING_BANDS`, each a `Sourced<DollarRange>`; the four sources are `SHIPPING_SOURCES`):

| Miles from the buyer | Typical cost   | Rests on (all read on 29 November 2026)                                                                                                                                                                                                                                            |
| -------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 150 to 250           | $350 to $625   | Sherpa Auto Transport's Florida-to-Florida lanes of 200 to 237 miles, $475 to $600 ("Prices updated November 2026"); Ship A Car's middle half of its own bookings under 300 miles, $350 to $550 (updated 2026-10-01); Move.org's 94-mile quote of $404 as the check                |
| 251 to 450           | $450 to $850   | Sherpa's lanes of 265 to 352 miles, $475 to $625; SGT Auto Transport's own shipments of 100 to 499 miles at $2.04 a mile, about $623 at its average of 332 miles (August 2025 to July 2026); Ship A Car's typical $650 for 300 to 600 miles; room at the top for a northbound lane |
| 451 and over         | $600 to $1,000 | Sherpa's Tallahassee to Miami, 485 miles, $575 to $650, Miami to Tallahassee $725 to $1,000, Miami to Pensacola, 677 miles, $750 to $925; SGT's $1.30 a mile for 500 to 749 miles; Move.org's 500-mile Honda CR-V quote of $743                                                    |

Why flat bands and not a rate per mile: published figures do not fit a per-mile line for short hauls. Per-mile rates give $152 to $292 for 100 miles, below what any broker's own data shows people paid, and Sherpa's in-state prices are almost flat from 200 to 350 miles.

**How much the sources weigh.** Sherpa Auto Transport (its own shipments of the past 12 months on 15 in-state lanes), SGT Auto Transport ("The State of Auto Transport 2026", its own completed shipments) and Ship A Car (the median of its own bookings) publish what their own customers paid, and all three are brokers that sell the service; none says how many shipments its figures rest on, so each is one company's mix and not the market. Move.org's more than 800 quotes from more than 13 companies are the independent check, and they are quotes, not prices paid. SGT reports carriers' pay a mile up about a third year on year by mid-2026, so older figures run low. The figures came through a page reader on the day of the research and were not spot-checked on the live pages since.

**The setting and the bands.** `SHIPPING_FROM_MILES` (default 150, a whole number from 50 to 500) is where shipping starts: a car nearer than that gets no shipping line, since the buyer can fetch it. The bands start at the setting. Below 150 it stretches the first band down to it (50 gives $350 to $625 from 50 miles, where the sources' floor at about 100 miles is the same figure). Above a band's first mile it cuts that band short: 200 leaves the first band as 200 to 250, and 300 starts inside the second band, so the first is never used. 500 leaves only the last band, from 500 miles.

**The distance** is the one the listing stores (`distance_miles`), from the buyer's ZIP code. It is probably straight-line, and the sources' miles are road miles. **No correction is applied**: the lead checked three Florida pairs, and each published price sits inside the band its straight-line distance picks. The distance is rounded to whole miles as the card rounds it ("250 miles away"), so the band always agrees with the miles the buyer reads: 250.4 is the first band, 250.5 the second. A missing, negative or non-finite distance gets no line.

**Untaxed, and why.** The line assumes an independent shipper that the buyer books and pays directly, which is not part of the dealer's sale, so it is an extra line with `taxed: false`: sales tax and the surtax are the same with it as without it. A dealer's own delivery charge would be taxed; the line is not one, and the breakdown says so.

**Florida buyer and Florida dealer only.** `storedCarEstimate` asks for the estimate first, and adds the line only when the estimator gave the full one: a tax-only estimate (any other pair) and an unavailable one never get it, so a Florida buyer's card for a far-away Georgia dealer keeps its two tax-only lines. The line is added by the caller, never by the estimator, together with the assumption `shipping_typical`, since the estimator cannot know where a caller's line came from.

**Where the setting reaches the estimate.** The outbox's deps carry `shippingFromMiles` (set in `src/app.ts`), which `resolveCars` hands to `storedCarCardLines`; the tool context carries `longDistance` (set by the runner from its deps, which `src/app.ts` fills from the settings), which `out_the_door` hands to `storedCarEstimate` and `compare_cars` to both `storedCarCardLines` and `storedCarEstimate` (`comparedCar` in `src/listings/compare-tool.ts`). A caller that passes no setting gets no shipping line.

**The yearly re-read.** The bands are read again each November, with the Florida table: carriers' rates moved by a third in one year.

### On the card and in the breakdown

The card's one line, in place of the out-the-door line, rounded to the nearest $100 like it: "All in, with shipping: about $32,400 to $33,100", or one figure when both ends round alike. It is on every card that carries the estimate (a read-back, `show_matches`, an alert's new car and its price-drop card), and in a car's block of a side-by-side comparison (`compare_cars`, `docs/listings.md`, "The side-by-side comparison"), which gets the setting from the tool's context as `out_the_door` does. There, when any compared car's estimate holds a shipping line, the difference line that names the lowest total reads "Lowest all in: the ..." in place of "Lowest out the door: the ...", holding all-in totals against out-the-door ones by the same $100 rule, since each is what getting that car costs. While any compared car's distance is not stored, no car is called lowest: its shipping cannot be known.

```
2022 Honda CR-V EX-L
$25,900 · 24,300 miles
$26,599 with dealer fees
All in, with shipping: about $28,800 to $29,500
Blue · First Coast Honda
298 miles away · listed today
```

(The demo's card: a Miami-Dade ZIP code, the dealer's own fee of $699, the plate not known: $25,900 + $699 + $1,596 + $50 + $80 to $391 + $450 to $850 is $28,775 to $29,486.)

The breakdown (`out_the_door`) has the shipping line after title and registration, the total labelled as with shipping, and one more assumption, in two sentences (`SHIPPING_TYPICAL`). A $30,000 car whose dealer charges no fee, 352 miles from 33101, the plate not known:

```
What the 2022 Honda CR-V EX would cost out the door:
Price: $30,000
Florida sales tax, 6%: $1,800
County surtax, 1% of the first $5,000 (Miami-Dade County): $50
Title and registration: $80 to $97 if you move a plate you have, or $356 to $391 for a new plate
Shipping, a typical open-carrier haul of this distance: $450 to $850
Total, with shipping: $32,380 to $33,091
Title and registration cover both cases, since it is not known whether you have a plate to move.
Shipping is what an open-carrier haul of this distance typically costs inside Florida, from published rates: no shipper has been asked, so it is not an offer, and it is not taxed because you book and pay a shipper yourself. An enclosed carrier, a pickup truck or a lifted vehicle, a fixed pickup date, the Keys or a rural address, and the busy season cost more.
It leaves out a trade-in, rebates, financing costs, and add-on products.
This is an estimate from public tax rates and typical fees, not a quote from the dealer.
```

The heading, the unavailable texts and every other line are as they were. The tool's answer to the model names `shipping_typical` among its assumption codes and holds no amount. The wording reads the line itself, not the estimate's assumptions: `shippingLine` gives the band's source with the line (`ExtraLine.source`), so the estimate marks it as from a table (`{ from: "table", source }`), and only a line whose source is one of the shipping table's own band sources, the very objects `shippingLine` gives (`isShippingTableSource`), gets the label "Shipping, a typical open-carrier haul of this distance". A caller's line with a citation of its own, such as a dealer's taxed delivery charge, is labelled "Shipping" alone and never gets the sentence below (the review of 2026-11-30). A caller's own shipping line that is not from the table (none today) has `{ from: "input" }` and is labelled "Shipping" alone; its total is still "Total, with shipping". The shipping sentence (`SHIPPING_TYPICAL`) is said only when the estimate assumes `shipping_typical` and holds the table's own line, by the same test: an estimate that claims the assumption without that line says nothing of shipping (both found in review on 2026-11-30).

A search reaches a far-away car only when its radius does, and code never sets the radius itself: the buyer asks for it, either in a first `save_search` that takes a wide radius at once (up to 500 miles, which can show a far-away car in its first read-back) or by widening a search with `change_search`. Code's part is one offer to look across Florida in a read-back that found few cars (`docs/searches.md`, "The offer to look across Florida"), and the buyer's rules carry one line on widening and on what the all-in figure is (`src/agent/rules/shipping.ts`).

**A card and a later breakdown can differ.** Each is worked out from the listing as stored at that moment, with the settings in force. For the same stored row and settings they agree on whether shipping applies and on its band. Their totals agree only when the plate is the same as well (a card never knows the plate and spans both cases; the tool may be told it, and then counts one) and the rates are those of the same instant (a card written on 31 December and a breakdown asked for on 1 January use different years' surtaxes). But a scheduled check refreshes a car's stored price, fee fields and distance, so a breakdown asked for after such a check can differ from the card the buyer saw before it, and can carry shipping where the card had none, or none where it had some (the review of 2026-11-30 produced one). Nothing of a card's estimate is stored to hold the two together; the thread keeps the card as it was sent. Three eval scenarios measure it (`scripts/eval-scenarios/50-shipping.json`).

## The wording (`src/estimate/wording.ts`)

Fixed wording, written by code, never model output. The owner approves every sentence before it reaches a real phone.

The card, amounts to the nearest $100, half up:

- full: "Out the door: about $33,000 to $33,600", or "Out the door: about $32,300" when both ends round alike;
- tax only, two lines: "With state sales tax: about $31,900" and "Local taxes and fees not included";
- none: no line.

The items behind it (`breakdownItems`, `breakdownText`), in exact dollars: a heading ("What the 2022 Honda CR-V EX would cost out the door:", or "with Texas sales tax:"), one line for each item and the total, one sentence for each assumption, then what it leaves out and that it is not a quote. The labels: "Price"; "Dealer's fee, the dealer's own figure", "Dealer's fee, the typical range for Florida dealers" or "Dealer's fee, the median for Florida dealers"; "Florida sales tax, 6%" (or the state and its rate, or "the $75 minimum"); "County surtax, 1% of the first $5,000 (Miami-Dade County)", "County surtax, 1.5% (Hillsborough County) or 1% (Pasco County) of the first $5,000", "County surtax, none in Collier County", "County surtax, none to 2% of the first $5,000, by your county"; "Title and registration, moving your plate", "Title and registration, new plate", or both cases spelled out; "Shipping, a typical open-carrier haul of this distance" (or "Shipping" for a caller's own line); "Total", or "Total, with shipping" when there is a shipping line. The card's all-in line and the shipping assumption are in "Shipping across distance" above. `unavailableText` gives one sentence for each reason there is none, and `countyNamesOfZip` the counties that count for a ZIP code. No source's name reaches a buyer's words: CarEdge, DR-15DSS and the Census are named only in code and here. The full list with an example of each is in the report of the session that wrote it, and pinned word for word in `test/estimate-wording.test.ts`.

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

Assumptions: "The dealer's fee is the median Florida dealers charge, since each dealer sets its own." and "Title and registration cover both cases, since it is not known whether you have a plate to move." Notes: "It leaves out a trade-in, rebates, financing costs, and add-on products." and "This is an estimate from public tax rates and typical fees, not a quote from the dealer." A Texas shopper gets "Texas sales tax, 6.25%: $1,875" and "Total: $31,875"; a Georgia shopper gets no lines and "I can estimate the tax only for Florida and a few states with one statewide rate, and yours is not one of them yet."

## The seam (`src/estimate/types.ts`)

- **`FeeTable`:** the figures for one state and one year, each with its source: the sales tax rate, the county surtax by the buyer's ZIP code (a low and a high rate), the part of the price it applies to, the state fees for the two cases, and the typical dealer fee. `floridaFeeTable(asOf)` builds Florida's.
- **`OutTheDoorInput`:** the price in whole dollars, the buyer's ZIP code, the dealer's state, the dealer's fee (disclosed with its amount, not disclosed, or none), whether the buyer has a plate to move when known, and extra lines, each with a low, a high, whether it is taxed and, for a figure of a table in code, that table's source (optional, so the line is marked `{ from: "table", source }`; left out, `{ from: "input" }`).
- **`OutTheDoorEstimate`:** unavailable, with a fixed reason (`not_florida`, `no_price`, `unknown_zip`, `no_single_rate`), or available with its `coverage` (`full` or `tax_only`), a low and a high total, its lines (each a kind, a low, a high and where the amount came from) and its assumptions (`dealer_fee_typical`, `plate_unknown`, `zip_crosses_counties`, `zip_county_unknown`, and `shipping_typical`, which only the caller that adds the shipping line adds: `storedCarEstimate`).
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
- `test/estimate-card.test.ts`: through the outbox, a Florida buyer's card for a Florida dealer with the dealer's own fee, the typical range and no fee, by hand, and where the line sits among the card's lines; a Florida buyer's card for a Georgia dealer, and for a dealer whose state is missing or unread, with the two tax-only lines; a Texas buyer's at Texas's rate and a Georgia buyer's with none; `Florida`, `fl`, `FL` and `FLORIDA` read as Florida; a car with no price and the gone card with none; the drop card with it; each car of one text worked out for its own search's ZIP code; the same stored row with another figure on 1 January 2027 for a Broward ZIP code; and `cardText` with and without lines. The alert's card is checked in `test/alerts.test.ts`.
- `test/estimate-tool.test.ts`: the breakdown texted for a full, a tax-only and an unavailable estimate, word for word; `plate` narrowing title and registration; the dealer's own fee; another buyer's car, a run-out car and one no longer listed refused with nothing sent; not offered to, and refused in, a report's, a timer's, an alert's and a dealer's run; the arguments as the real model sends them (`plate` null or blank, the all-zeros id refused); a second try of the event sending nothing twice; an answer with no digit at all; and the tool called by the model in a buyer's run. One breakdown for a car in an event: four calls in one run send one text and the other three are acknowledged, two cars send two, a replay with another plate sends nothing and claims nothing of the plate, a replay after the row ran out is acknowledged and not refused, a replay of a failed text sends nothing, and a new event for the same car sends again.
- `test/demo.test.ts`: the demo's Florida cards with the full line, its far-away Jacksonville card with the all-in line by hand, its Georgia card with the tax-only lines, and its breakdown word for word.
- `test/estimate-shipping.test.ts`: the three bands and every edge (149, 150, 250, 251, 450, 451), a fraction rounded as the card rounds it, a missing, negative or non-finite distance; the setting at 50, 200, 300 and 500, and one outside its range refused; every band and source with a citation and the day it was read; a full estimate with shipping that passes `estimateFault`, its totals the other lines plus the band, its tax and surtax unchanged, `shipping_typical` last among its assumptions; no line nearer than the setting, with no distance or with no setting; never on a tax-only estimate (a Georgia dealer far away, a Texas buyer, a missing dealer state) or an unavailable one; the card's all-in line, one figure when both ends round alike; the breakdown with shipping word for word.
- `test/estimate-card.test.ts`, through the outbox: the all-in line in place of the out-the-door one and where it sits; none under 150 miles and none at a Georgia dealer far away; the setting followed; a Texas buyer's card for a far-away Florida dealer without it; the price-drop card with it.
- `test/estimate-tool.test.ts`: the breakdown with shipping word for word and an answer that names `shipping_typical` and holds no digit; no shipping for a Georgia dealer far away or for a context with no setting; the model's own call in a buyer's run, where the runner hands the setting over.
- `test/compare-tool.test.ts` and `test/listings-compare.test.ts`: a comparison of a near car and a far Florida car, word for word, with the far block's all-in line and "Lowest all in"; two near cars as before; a far car at a Georgia dealer with no shipping and no change; a context with no long-distance settings, with no shipping line; the "Lowest all in" label by the same $100 rule.
- `test/config.test.ts`: `SHIPPING_FROM_MILES`'s default and range.

## Choices made here that Cameron should confirm

- **The states that get a tax-only line:** Florida and the fourteen above. Connecticut and South Carolina are left out though both could be exact with a price rule in code; New Jersey's line leaves out its 0.4% surcharge on new cars of $45,000 and more; Idaho's leaves out the taxes some resort cities may levy.
- **Rounding the card to $100,** half up, where the items behind it are in exact dollars.
- **The wider range when the dealer's fee is not disclosed:** the card's line carries the typical $1,000 to $1,300, so a card for such a car shows a range about $300 wider than one whose dealer discloses its fee.
- **CarEdge named as a source only in code and in this contract, never to a buyer.** A buyer reads "the typical range for Florida dealers".
- **The minimums of Virginia ($75) and West Virginia ($30)** are applied, which the lead's rule ("the rate times the price") did not state.
- **The year changes on Florida's eastern clock,** as briefed, though the western panhandle keeps Central time.
- **A tax-only line for a Florida buyer leaves out the county surtax** (at most $100), as "local taxes".
- **The calculator's wording uses "I"** in its one sentence for an unknown ZIP code and for a state with no line, as the texts do.
- **The line is on a card whose dealer does not disclose its fee,** with the typical range (the lead's decision for the plan's features).
- **A stored dealer's state of `FL` or `Florida`, in any case and trimmed, is Florida, and nothing else is:** `Fla` or a missing state gives a Florida buyer the tax-only line.
- **`out_the_door` refuses a car no longer listed** and sends nothing, as its card has no line: an estimate for a car not for sale has nothing to stand on.
- **The plate is asked only through the tool.** A card never knows it, and nothing stores what the buyer said about a plate.
- **The three shipping bands:** $350 to $625 for 150 to 250 miles, $450 to $850 for 251 to 450, $600 to $1,000 from 451, as flat bands rather than a rate per mile.
- **Shipping counts from 150 miles** (`SHIPPING_FROM_MILES`): a nearer car is one the buyer can fetch, and gets the out-the-door line alone.
- **The shipping line is untaxed,** on the reading that an independent shipper the buyer books and pays directly is not part of the dealer's sale. The research did not establish whether Florida taxes a shipping charge; a dealer's own delivery charge would be taxed, and the line is not one.
- **No correction for road miles:** the stored distance is probably straight-line, the sources' miles are road miles, and the bands are picked by the stored distance as it is.
- **"Total, with shipping"** labels the total of any estimate with a shipping line, including a caller's own line that is not from the table (none today).

## Known limits

- **The ZIP table is by land area,** not by addresses: a ZIP code whose homes lie in one county can show a range across two. DOR's address database or HUD's crosswalk by residential addresses would be closer and were not used (the first was not downloaded, the second needs an account).
- **A Florida ZIP code of post-office boxes** gets the widest surtax range, none to 2%, $0 to $100.
- **The western panhandle keeps Central time,** so there the 2027 figures start an hour early (at 23:00 on 31 December, local time). Of the four counties that change, only part of Gulf is in Central time (from memory, not checked).
- **2028 and later use 2027's figures** until the table is read again.
- **The typical dealer fee comes from one company's data,** a competitor's, skewed toward franchised dealers and its own buyers, and moves daily.
- **The state fees are ranges for an ordinary car;** a truck over 5,000 lb net is registered by gross weight and pays no $225, which the ranges do not cover.
- **A tax-only line is a state's base rate,** with no local taxes and no fees. It is never the tax due.
- **The dealer's state and the two fee fields, as the estimate reads them, have not met the live service.** Only the stand-in's values have been seen: `dealer_state` as `FL`, and its made-up spread of `estimated_dealer_fees` and `fee_disclosure`. A live dealer's state written in some other way gives a Florida buyer the tax-only line.
- **The plate is asked only through the tool,** so a card's range always spans both cases ($80 to $391 of state fees), and the buyer who has said they have a plate still sees the wider card.
- **A card's line is worked out when the card is written,** so two cards of the same car sent a moment apart either side of midnight on 1 January can differ. The thread keeps each text as it was sent, so what the buyer read is on record there and nowhere else.
- **The figures reach the model through the message history.** The tool's answer holds no amount, but a card's line and a breakdown are texts in the thread, and a later run's model reads them there as it reads every card. In the same run `car_details` can give it the price and the dealer's fee fields too. The rule line, not code, keeps it from typing them back.
- **The estimate lines make a card about 40 characters longer** (the tax-only pair about 70), and nothing shortens a text to fit. The Linq adapter refuses, whole and before any request, a text over its limit of 10,000 characters (`MAX_BODY_LENGTH` in `src/channels/linq.ts`). A text's payload allows ten cars, and a text of ten cards with very long names and page addresses can pass that limit with the lines where it did not without them: the review of 29 November 2026 built one of 9,898 characters without the lines and 10,288 with them. Today's callers send at most five cards (`show_matches`, `MOST_MATCHES_SHOWN`), and three in an alert and in a read-back, so none comes near it. Not fixed.
- **The shipping bands are for an ordinary car on an open carrier between metros.** The Keys, rural and small Panhandle addresses, pickup trucks, lifted vehicles, enclosed carriers, a fixed date and the season are not priced: the breakdown says they cost more, and the card's one line does not.
- **The shipping figures are brokers' own,** three companies that sell the service, none with a count, checked against one set of quotes; Sherpa alone publishes in-state Florida lanes. Direction matters (Miami to Tallahassee $725 to $1,000, the reverse $575 to $650) and the bands do not know it.
- **The stored distance is probably straight-line** and is used as it is, so a car just over a band's edge in road miles can be priced in the band below.
- **A breakdown can differ from the card before it.** Both are worked out from the row as stored when each is written, so a check that refreshed the car's price, fees or distance in between gives a breakdown that does not match the card, with or without shipping ("A card and a later breakdown can differ", above).
- **A Florida buyer's search widened to 500 miles reaches past Florida,** and a far-away car at a Georgia or Alabama dealer gets the tax-only lines and no shipping.
- **One breakdown per car per buyer's message.** A buyer who asks twice about the same car in one message gets one breakdown, worked out with the plate of the first call; a plate given by a later call in the same turn is not reflected until the buyer's next message.
