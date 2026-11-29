# The out-the-door estimate

This note is the start of the contract for the out-the-door estimate: the list price of a car plus what the buyer would pay on top of it, worked out by code without contacting a dealer. It is written on 29 November 2026, when only the seam exists, so that three parts of phase 1 can be built against it at once. The session that builds the plan's features writes the rest of it, with the real table and the real arithmetic, and takes rule 14 in `AGENTS.md`.

## Who reads it

- **The plan's features:** a line on every card, on Free and Plus.
- **Long distance:** the same estimate with the cost of shipping as a line of its own, for one all-in number.
- **The Buying Pass:** what the tax on a dealer's written quote should be, to hold the quote against.

## The seam (`src/estimate/types.ts`)

- **`FeeTable`:** the figures for one state and one year, each with its source (a citation and the day it was read): the state's sales tax rate, the county surtax by the buyer's ZIP code (a low and a high rate, because a ZIP can cross counties) with the part of the price it applies to (the first $5,000 in Florida), the state's title and registration fees for a buyer who moves a plate and for one who has none (which includes the $225 first-registration fee), and the typical dealer fee.
- **`OutTheDoorInput`:** the car's price in whole dollars, the buyer's ZIP code (the tax follows the buyer's home), the dealer's state (the dealer's fee follows the dealer's state; only Florida is built), the dealer's own fee as disclosed with its amount, not disclosed, or none, whether the buyer has a plate to move when that is known, and extra lines the caller adds, each with a low and a high and whether it is taxed.
- **`OutTheDoorEstimate`:** unavailable, with a fixed reason (`not_florida`, `no_price`, `unknown_zip`, said in that order), or a low and a high total in whole dollars, its lines (each a kind, a low, a high and where the amount came from) and what it assumed, as fixed codes.
- **`Estimator`:** one method, `estimate`. Code alone: no provider and no model is asked.
- **`estimateFault`:** the shape every estimate must have, real or stand-in: an unavailable one names one of the three reasons; an available one has whole dollars that are not negative, low at most high on every line and in the totals, one price line, first and above zero, a sales tax line and a state fees line, and totals that are the sums of the lines. It checks the shape, not whether the arithmetic is right.

Rates are in basis points (600 is 6%) and amounts in whole dollars, as listings store a price. A dealer's fee is taxed. State fees are not.

## The stand-in (`src/estimate/fake.ts`)

`FakeEstimator` and its table have made-up round figures, read from nowhere. It is for tests and the demo: no file under `src/` but its own names it (`test/estimate.test.ts`).

## Not built

The real Florida table and its arithmetic (how a line is rounded, and what else counts in the taxable price), any card line, and any wording a buyer reads.
