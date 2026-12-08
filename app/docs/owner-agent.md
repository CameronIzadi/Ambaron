# The owner agent: the contract

What a member's own text thread does for the vehicles they own: which saved vehicles a paid plan covers, the free check by link, getting prices from shops and booking one at a time the owner named, recalls listed for a vehicle, loan and refinance arithmetic, the renewal dates they saved, and a yearly tally of what Ambaron saved them. The code is in `src/owner-agent/`, the rule lines in `src/agent/rules/owner.ts`, the tables in `src/db/schema/household.ts` with `drizzle/0094_owner_agent.sql` and `drizzle/0095_owner_agent_rights.sql`. AGENTS.md rule 28 is this contract's rule.

What it is for: build step 4 of the restructure of 6 December (the owner's side), and Cameron's decision of 7 December that "a plan's car count is the cars its car work covers" ("per car, like Ring"), which left which cars count to be decided with the first car feature. The owner agent is the same agent as the buyer's, in one thread: it adds tools and rule lines, and does not fork the runner. The research behind it is the step's research file (`owner-agent.md` in the session's notes, not committed; moved into `output/research/` by the lead), read on 2026-12-08.

**What has met a live service.** Nothing, through this code. No tool here has met a real model, Linq, NHTSA, Stripe or a shop: the tests use the scripted model, the stand-in texting provider, the stand-in recalls desk and the shops' stand-in caller. The test conversations (`scripts/eval-scenarios/56-owner-agent.json`) have been run with `--dry-run` only. Keep this paragraph true as more is run.

## Rules

1. **The model proposes and code decides.** Every tool takes only ids from `list_cars` and figures as the owner wrote them; code checks each figure against the owner's own recent messages (`ToolContext.buyerWords`) and refuses one that is not there. Code works out every number and writes every sentence the owner reads (`src/owner-agent/wording.ts`). No tool takes a customer id, a price, a date or a shop's name.
2. **Members only.** Every tool asks `textingIn` (Plus, Family, a redeemed free quarter of Plus, or a live Buying Pass) before anything else and answers anyone else with the fixed refusal `not_a_member`, which asks the model to offer the plans. Nothing is read, recorded or texted for them.
3. **A covered vehicle for car work.** Calls to shops (`find_shops`, through the shops' `coveredCar` seam) and loan arithmetic need a vehicle the plan covers (`isCarCovered`); anything else answers `vehicle_not_covered`. Recalls, renewal dates and the check are answered for every saved vehicle, because the free alerts already email recalls and renewals for every saved vehicle.
4. **Nothing is promised that code did not establish.** No text says a vehicle has a recall open or none, what a renewal or insurance costs, that a loan is offered, approved or advised, or names a lender or an insurer. A saving is counted only from two figures code holds and a booking it recorded.
5. **Each text is recorded once, under a key from its event**, and sent by the outbox (`ToolKit.recordText` and `dispatchText`), so a retried event sends nothing twice.

## The vehicles a plan covers

Every plan saves up to `CARS_MAX_FREE` vehicles (5). Plus covers `CARS_MAX_OWNER_SMALL` (2) and Family `CARS_MAX_OWNER_HOUSEHOLD` (5) of them for its car work (`entitlementsFor(...).carsCovered`). A live Buying Pass alone covers none: its free quarter of Plus does, once redeemed, because a redeemed quarter is the Plus plan.

- **The default.** With no choice made, the vehicles saved first are covered (`created_at`, then the id). So nothing changes for an owner who never chooses: the vehicles they set up first stay covered. This rests on no company's published default; Ring's single-device plan is chosen when subscribing, and Wyze's licences are assigned by hand.
- **The owner's choice.** On the Vehicles view (`/account/vehicles`), a card "Covered vehicles" lists every saved vehicle with a checkbox and "Covered by Plus" or "Not covered", when more are saved than the plan covers. The form posts to `/account/vehicles/coverage` (`src/http/vehicle-coverage.ts`) with the session's own customer and its form token, and `chooseCovered` (`src/owner-agent/coverage.ts`) records it in `covered_cars` in the owner's own scope under their lock: only their saved vehicles, at least one and at most as many as the plan covers. It is made on the website only, not by text: every company read (Ring, Wyze, Google Nest, Fleetio) makes it in the account's own pages.
- **How often.** A choice may change once every `CARS_COVER_CHANGE_DAYS` (30) days. The first choice is always allowed; one that changes nothing is refused as `same` and does not start the wait again. The time of the last choice is kept on the customer's own row (`vehicle_alert_prefs.cover_chosen_at`, `drizzle/0097_cover_chosen_at.sql`) as well as on the choice's rows, which go with a removed vehicle: so choosing a vehicle, using it, removing it and choosing another does not skip the wait. The page says "You can change your choice once every 30 days." and, inside the wait, the day it may change again. Spotify's "once every 12 months" for family plans is the one published limit found; 30 days is ours, so that a two-vehicle plan cannot be turned across five vehicles job by job while a household that sells a car can move its cover the same month.
- **When the plan changes size.** Coverage is worked out from the rows each time it is asked (`coveredOf`): the chosen vehicles in their order, then the unchosen ones saved first, and the first `carsCovered` of those. A move up covers more at once; a move down keeps the order and covers the first ones; a removed vehicle takes its choice row with it (`ON DELETE CASCADE`) and frees its place. After a move to a plan that covers fewer than were chosen, the owner may choose again at once, whatever the wait.
- **When every saved vehicle is covered** the card shows the line "Your Plus plan covers all 2 of your saved vehicles for calls to shops and loan checks." with the mark beside each, and no form. When more are saved than Plus covers, and while plans are on sale, the form is followed by the offer of Family ("To cover more vehicles, move to the Family plan, which covers up to 5." and "See Family", a link to the Plan view at `/account`). On Free, for a pass alone and with no vehicle saved there is no card.
- **The refusals:** a choice past the plan's count (400), none (400), a vehicle no longer saved (409), inside the wait (409), a form token that does not match (403); each answers on the Vehicles view with its fixed line. A saved choice answers 303 to `/account/vehicles?coverage=saved#coverage`.

## The free check by link

`check_estimate` texts the free check's page (`CHECK_PATH` on `PUBLIC_BASE_URL`) with two fixed sentences, while the check is on (`CHECK` not `off`); with it off the tool answers that it can't be done from here.

**The picture path is the next step, not built.** A member who texts a photo of an estimate should get code's findings in the thread. Linq's inbound `message.received` part carries an attachment `id`, a `url`, `filename`, `mime_type` and `size_bytes`; its OpenAPI file calls the `url` a presigned address that expires in an hour, while a guide calls the persistent address non-expiring; `GET /v3/attachments/{id}` gives a fresh `download_url`; persistent attachments are kept until deleted (Linq's API v3 file and guides, read 2026-12-08). Today a text's attachments become a marker on the way in (`readLinqEvent`, rule 4) and nothing keeps a reference. The smallest safe way, for when it is built: keep the attachment id (never the address) on a row of its own beside the event, out of the stored message, for at most an hour; read it once only when the member's own run calls the audit, by id through Linq under the API key, through the free check's own picture checks (type from the bytes, size caps, nothing written to disk, the database or a log) and its limits and spend cap; delete it at Linq after; and text code's findings with the result page's link. None of it has met Linq, so this build audits by link.

## Getting prices and booking a time

The shops' tools are `docs/shops.md`'s; this part adds a time to a booking, a tool to show what the shops said, a way to note the price the owner was quoted elsewhere, and the rule line for when to use them.

- **Booking a time.** `ask_to_call_shops` takes an optional `when`, for purpose `book` only: the day or time the owner asked for, in their own words. A booking without one is refused (`book_needs_time`), and one whose words are not in one of the owner's own recent messages (letters and digits, in order and together, `timeInOwnersWords` in `src/owner-agent/booking.ts`) or longer than 40 characters is refused (`time_not_in_owners_words`). The time is stored on the ask (`shop_call_asks.book_when`), counts in the question's digest and key, and is shown in code's question: "Reply YES and I'll call this shop to schedule an appointment (Tuesday morning) for your ...". Code never reads it as a date: the shop's own calendar decides, and the call's outcome brings the booked time back. The shop-call port has no field for a time, so a booking call carries it in the job the caller reads (`jobWithTime`: "brake pads. Preferred time: Tuesday morning", the job shortened to keep the column's 120 characters, never the time, and neither part keeping a full stop of its own). The call's purpose is then "I'm calling to schedule service for {car}.", and the job is said once, in "The work is: brake pads. Preferred time: Tuesday morning." (`shopCallWords`, `src/voice/wording.ts`).
- **`show_shop_quotes`** texts what the shops called for the owner's last answered shop search said so far: each price quoted, each booking with its time, the calls still in progress, and the price the owner said they were quoted elsewhere, from stored rows (`shop_calls`, `shop_estimates`). With no search, one fixed line.
- **`note_estimate({ amount })`** records the price the owner says another shop or a dealer quoted them for the job of their last shop search (`shop_estimates`), only when the amount stands in their own messages, keyed to the event and the amount, and texts back what it noted. A newer row counts.

## Recalls

`car_recalls({ car_id })` asks the recalls desk (`RecallDesk.lookUpCampaigns`, worker 1's) for the saved vehicle's model year, make and model and texts code's words: how many NHTSA lists, the newest campaigns with their numbers and dates and a do-not-drive or park-outside warning where one is listed, the owner alerts' caveat that the list is by model year and not by VIN, and NHTSA's VIN lookup by address. `not_matched` says NHTSA's list does not know the vehicle as saved; `not_asked` says the list can't be reached; neither is ever "no recalls". A list with none says so and still sends the owner to the VIN lookup.

## Loan arithmetic

`loan_math({ car_id, amount, rate, months, new_rate?, new_months?, fees? })` takes the figures Bankrate's and NerdWallet's refinance calculators ask for (the balance left, the APR and the months left, then the new APR and term, and any fees), each only when it stands in the owner's own messages with its own unit (`amountInWords`, `rateInWords`, `monthsInWords` in `src/owner-agent/loan.ts`): a rate with a percent sign, "percent" or "APR" after it, or "rate", "APR", "interest" or "at" before it; a term in months or in whole or half years, never a bare number; an amount never as a number written as a rate or a term, and never as a bare five digits that read as a ZIP code (one the owner gave on the Vehicles view or for a shop search, or one written after a state or after "zip", "in", "near" or "around"). A refused figure is asked for again with its unit. The payment is the free check's actuarial arithmetic (`monthlyPaymentCents`, `src/check/payment.ts`). For a loan: the payment, the interest and the total. For a refinance: the payment and total now, the new payment and total (fees included), the change a month and in total, a line when the new term is longer (the calculators' and the CFPB's warning that a longer term costs more in total), and the months for the lower payment to pay back the fees, or that it does not: either the payment does not go down, or the current loan would be paid off before the lower payment makes up the fees (`after_current_loan`, when the months to pay back pass the months left). Every text ends "This is arithmetic from the figures you gave, not an offer from a lender. ...". Fees without a refinance are refused. The tool does not end the run: the model may add one short sentence in words, with no figure.

## Renewal dates

`renewal_dates` texts the registration and insurance renewal dates the owner saved with `set_renewal` (`docs/owner-alerts.md`), or that none is saved and how to save one. The rule line has the model offer to save the date when the owner mentions a renewal. Ambaron is not an insurance agency: Jerry, for one, is a licensed producer in every state and DC (jerry.ai/insurance-licenses, read 2026-12-08), and Ambaron holds no licence, so nothing here names an insurer, says what cover costs or promises a quote.

## The yearly tally

A saving is counted by code alone, in the shop store's own owner transaction that records a call's outcome (`afterOutcome`, given to `ShopStore` by the app; `recordSavingOnBooking` in `src/owner-agent/savings.ts`), so a saving is written with its booking or not at all. It is counted when all three hold: a call from the owner's own thread is `booked`; the owner noted a price from elsewhere for that search (`shop_estimates`, newest); and the same shop quoted that search less, through the port (its lowest quote). The saving is the difference, once a search (`owner_savings`, unique by customer and search; the database holds `saved_cents = baseline_cents - paid_cents > 0`), counted on the UTC day of the booking. This follows Rocket Money's and Trim's practice of counting only a saving that happened, against the price before it (help.rocketmoney.com, read 2026-12-08); counting at the booking and not at payment rests on nothing found, since nothing tells Ambaron what the owner paid. A repair is one-time, so it is counted once and not annualised.

`savings_tally` texts the calendar year's savings line by line, or that none is counted yet and how one is counted. The Vehicles view shows one line, "Savings this year", only when there is one.

## The tables

- `covered_cars`: `customer_id`, `car_id`, `position` (0 to 99, unique for the customer), `chosen_at`. The link to the vehicle is the pair with the customer id, `ON DELETE CASCADE`. The run role has SELECT, INSERT and DELETE in its own scope (the Vehicles view's form runs there); no tool writes it. The choice's time is also written to `vehicle_alert_prefs.cover_chosen_at`, the one column of that row the run role may update besides the ZIP code's two (`drizzle/0097_cover_chosen_at.sql`).
- `shop_estimates`: `customer_id`, `search_id` (paired with the customer), `amount_cents` (1 to $100,000), `said_key` (40 hex characters, unique for the customer), `created_at`. The run role has SELECT and INSERT; none changes a row.
- `owner_savings`: `customer_id`, `kind` (`shop_quote`), `search_id` (paired), `booked_call_id`, `quoted_call_id`, `baseline_cents`, `paid_cents`, `saved_cents`, `counted_on`, `created_at`. The run role has SELECT; only owner-role code writes it.
- `shop_call_asks.book_when`: the owner's time, 1 to 60 characters, and only on an ask to book (a CHECK).

Each has row security with the `customer_scope` policy, and each is deleted with the customer (`src/deletion/rows.ts`).

## The tools

All are offered only at trust `customer`, carry label `cars`, take a `strictObject` with `.describe()` on every optional argument, and none is marked `acts` (none spends or reaches anyone but the owner). `check_estimate`, `show_shop_quotes`, `note_estimate`, `car_recalls`, `renewal_dates` and `savings_tally` declare `endsRun`, because their texts are code's words and the owner's next step; `loan_math` does not. The refusals: `not_a_member`, `vehicle_not_covered`, `no_shop_search`, `amount_unreadable`, `amount_not_in_owners_words`, `figure_not_in_owners_words`, `fees_only_for_refinance`, and an unnamed one for a vehicle that is not theirs and for a part that is not connected.

## The rules

`OWNER_RULE_LINES.buyer` (`src/agent/rules/owner.ts`), eight lines added after the shops' line: a plan without texting has `not_included` under `buyer_plan` (`OWNER_WORK_NOT_INCLUDED` in `src/agent/context.ts`), and when the owner asks for that work the model says in one sentence that it comes with Plus (the name from `planName`), on the account page, asking for nothing and calling no tool first (`manage_plan` is not used: for an account with no paid plan it texts that there is nothing to change); what a vehicle not covered means; the check by link and never reading a picture's figures; when to look for shops, quote against book and asking for the time, what to say while calls are under way, `show_shop_quotes` and `note_estimate`; recalls by `car_recalls` and never "open" or "none"; loan figures as written, never typed, advised or a lender named; offering to save a renewal date and never anything about insurance prices; and the tally by `savings_tally`. An alert run gets none.

## Settings

| Setting                  | Default | What it is                                                            |
| ------------------------ | ------- | --------------------------------------------------------------------- |
| `CARS_COVER_CHANGE_DAYS` | 30      | Days between changes of the covered vehicles, a whole number 0 to 365 |

## Tests this contract needs

`test/owner-agent-coverage.test.ts` (the rule as a plain function, the choice and its refusals, a plan changing size, booking times), `test/owner-agent-loan.test.ts`, `test/owner-agent-tools.test.ts` (every tool through the scripted model end to end, members only, coverage, the tally from a booking), `test/owner-agent-pages.test.ts` (the Vehicles view's card, the form and its refusals), `test/shops-calls.test.ts`, `test/shops-tools.test.ts`, `test/model-text.test.ts`, `test/tool-args.test.ts`, `test/units.test.ts`, `test/trace.test.ts`, `test/alerts.test.ts`, `test/site-pages.test.ts`, `test/db-rights.test.ts`, `test/schema-files.test.ts`, `test/deletion-rows.test.ts`, `test/deletion-coverage.test.ts`, `test/config.test.ts`; and the eval's `scripts/eval-scenarios/56-owner-agent.json`, run with `--dry-run` only.

## Choices made here that Cameron should confirm

- **30 days between changes of the covered vehicles**, or once a plan period. No company publishes a rule for vehicles.
- **The vehicles saved first are covered by default.**
- **The choice is on the website only, not by text.**
- **Recalls, renewal dates and the check for every saved vehicle**; only calls to shops and loan arithmetic need a covered one.
- **A saving counts at the booking**, from the price the owner told Ambaron and the booked shop's own quote, once a search; nothing counts what was paid.
- **The "Savings this year" line on the Vehicles view.** Rocket Money shows savings in its app; no car company was found that does.
- **The check by link** in this build, with the picture path as the next step.
- **A booking's time travels in the job's words**, since the port has no field for it.

## Known limits

- Vehicles saved at the same instant (the tests' harness adds them so) are ordered by id for the default, which is arbitrary; real use saves them at different times.
- The time a booking names is checked only as the owner's own words, never as a date; a shop may book another time, which its outcome reports.
- The tally trusts the price the owner said they were quoted elsewhere: code checks that the figure is in their message, not that the quote existed.
- A saving is counted at the booking and is not taken back when the owner cancels or the shop charges more, since nothing tells Ambaron what was paid. So the words tie each saving to its fact, the price the owner was first quoted ("In 2026, I've saved you $150.50 on 1 repair:", each line ending "less than you were first quoted"), and never say what the owner paid.
- `show_shop_quotes` reads only the last answered shop search; calls for an earlier one are not shown.
- The run role may insert and delete its own `covered_cars` rows, so a run could write the choice if a tool were ever added; the 30-day wait is code's, under the lock, not the database's.
- Between `dc59181` and `9e04362` the shared tests (`tool-args`, `model-text`) do not pass, because the first changes `ask_to_call_shops`'s arguments and the second updates the lists.
- Not one sentence here has been read by Cameron, and nothing has met a real model or Linq.
