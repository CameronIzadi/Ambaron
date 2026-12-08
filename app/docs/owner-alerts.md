# The owner's alerts: the contract

How Ambaron tells the owner of a saved vehicle about safety recalls NHTSA lists for its model year, make and model, about the registration and insurance renewal dates they added, and about the typical asking price of similar vehicles for sale. It is step 4 of the restructure of 6 December, parts 1 and 2, on every plan. The code is in `src/owner-alerts/`; the vehicles are `docs/vehicles.md`'s, the recalls desk is `docs/recalls.md`'s, and the price statistics are the listings desk's (`docs/listings.md`).

Nothing of it has met a live service: not NHTSA through these passes, not the listings provider's statistics for a saved vehicle, not Amazon SES, not Linq. Every test runs on the stand-ins.

The research behind each choice, with its sources and the day each was read, was written for this piece (step 4, owner alerts, 2026-12-08); its conclusions are under "Why these choices" below.

## Rules

1. **Code alone writes every word, from stored rows.** No model is asked about an alert, and no model run starts for one. Every sentence is in `src/owner-alerts/wording.ts`; a message's lead and lines are written when it is recorded, from the rows the pass just stored, and the email around them is written by the outbox at send time (`writeMail` in `src/alerts/mail.ts`, with `vehicleMailPart` in `src/owner-alerts/mail.ts`).
2. **A recall alert is about a model year, make and model, never about one vehicle.** It names the campaigns NHTSA lists, says that a recall can apply to only some vehicles of a model year, and points the owner to NHTSA's recall lookup (`https://www.nhtsa.gov/recalls`) to check their VIN. It never says the owner's vehicle has a recall, is affected or is clear, and never says "no recalls" from a miss, a zero or a lookup that could not be made (`docs/recalls.md`, rule 3).
3. **A renewal reminder states the date the owner gave, and nothing about what is owed.** It never says what a renewal costs, what a state requires or that anything is overdue, and a date that has passed sends nothing.
4. **The typical asking price is a comparison with listings, never a value.** It is the median asking price of similar vehicles for sale within a radius of a ZIP code, from at least `SIMILAR_MIN` (10) of them, said as "about" a figure rounded to the nearest $100, with "not an appraisal of your vehicle or an offer for it". Never an appraisal, an offer or what a dealer would pay.
5. **Each message is recorded once, under its own key, and never sent twice.** A message's key is made from its kind, its vehicle and what it is about (the campaigns' numbers, the renewal's date and step, the figure's moment): `vehicleMessageKeys` in `src/owner-alerts/owner.ts`, one key for the text and one for the email. The news is marked told in the transaction that records the message, under the customer's lock; the message is sent after that transaction commits, through the outbox, whose rules hold (rule 3 of AGENTS.md: an unknown outcome is never tried again).
6. **A lookup that could not be made writes nothing.** The recalls desk's `not_asked` and a failed statistics call end that step of the pass with nothing stored for that vehicle, so the next pass asks again; neither is ever read as "no recalls" or as a price of zero. `not_matched` is stored and shown as "We couldn't find this make and model in NHTSA's list. Check the spelling, or look up your VIN at NHTSA.", and no recall is said from it.
7. **Only the owner role writes what the passes decide.** `vehicle_watch`, `vehicle_recall_campaigns`, a renewal's told step and the stop of vehicle emails are written by `src/owner-alerts/owner.ts` alone, the one file of this part that uses `systemRun` (`test/architecture.test.ts`). The run role reads them for the Vehicles view, and may write only the owner's own inputs: a renewal date (insert and delete, no update) and the ZIP code (`drizzle/0087_vehicle_alerts_rights.sql`, whose triggers refuse a row the run role adds with a told step or the stop set). Every row names its customer and one of their saved vehicles by the pair, with `ON DELETE CASCADE`, so removing a vehicle takes its alerts with it.

## The tables

`drizzle/0086_vehicle_alerts.sql` and `0087_vehicle_alerts_rights.sql`; the schema is `src/db/schema/ownership.ts`.

- `vehicle_alert_prefs`: one row a customer: the ZIP code the price is counted near (`postal_code`, set on the Vehicles view) and the stop of vehicle emails (`mail_off_at`, owner only). It also keeps when the owner last chose the vehicles their plan covers (`cover_chosen_at`, `docs/owner-agent.md`), since that is the customer's own row of vehicle choices and goes with the customer's deletion already.
- `vehicle_renewals`: one registration and one insurance date a vehicle, as the owner gave it, with the key of the text that set it (`set_key`, null for the website), and the step last told (`told_days`, `told_at`, owner only).
- `vehicle_watch`: one row a vehicle: when its recalls were last looked up and what NHTSA answered (matched, how many listed), when its price was last asked for, and the one figure told last (median, count, ZIP code, radius, when).
- `vehicle_recall_campaigns`: one row a campaign a vehicle's lookup listed: its number, report date and warning flag from the desk's four fields, whether it was found at the first lookup, and its news (`baseline`, `pending`, `told`, `dropped`).

None of them is in the phone fold's list (`FOLDABLE` in `src/account/phone-fold.ts`): `tablesHolding` finds them in the catalogue and the fold refuses a customer holding a row of any, as it already refuses one holding a saved vehicle (`docs/account.md`, rule 51). A buyer's deletion removes them in `DELETION_ORDER` (`src/deletion/rows.ts`).

## Recalls

- **The lookup.** Housekeeping looks up each distinct model year, make and model of the saved vehicles that are due (never looked up, or not for `VEHICLE_RECALLS_EVERY_DAYS`), once a pass and at most `VEHICLE_RECALL_LOOKUPS_PER_PASS` of them, through `RecallDesk.lookUpCampaigns` (`docs/recalls.md`, "The campaigns behind a count"), which keeps the desk's cache and `RECALLS_DAILY_MAX`. The make and model are asked as they are saved, and two spellings are two lookups. A vehicle of a customer whose deletion has begun is not looked up.
- **What is stored.** For `listed`: the count and every counted campaign not already stored for the vehicle. For `not_matched`: matched false and no count. For `not_asked` because the query is one no provider would take (`bad_query`, a model year before NHTSA's list starts, say): the vehicle is stored as not matched, checked now, and the step goes on, so it does not hold back the vehicles behind it. For any other `not_asked` (off, the day's cap, a failure): nothing, and the step ends.
- **What is news** (`newsOf`). At a vehicle's first lookup every campaign listed is found first: with `VEHICLE_RECALLS_FIRST=summary` (the default) they are told once as one summary ("NHTSA, the federal safety agency, lists 3 safety recalls for 2019 Honda CR-V models."), and with `baseline` they are stored and never told. At a later lookup each new campaign is news with `VEHICLE_RECALLS_TELL=all` (the default), or only one with a do-not-drive or park-outside warning with `warning`; the rest are baseline.
- **The message.** One message a vehicle for all its pending campaigns: the newest five named by number and report date, the rest counted, the warning marked when any has one (in the text as well as the email, a first lookup's summary included), the caveat of rule 2 and NHTSA's button.

## Renewals

- **Setting a date.** On the Vehicles view (`/account/vehicles/renewal`, a date between today and `RENEWAL_YEARS_AHEAD` (5) years on, on the customer's own calendar) or by text with `set_renewal` (below). A new date replaces the old row, so what was told for the old date goes with it. "Clear" removes it.
- **The reminder.** At each step of `VEHICLE_RENEWAL_DAYS` (30 and 7 by default) before the date on the customer's own clock, once a step. A step that could not be told when it was reached (quiet hours, the day's cap, pacing) is asked about at the next pass; once a nearer step is reached, that one is told in its place. A reminder that can never go (nobody to reach, STOP, vehicle emails stopped) is marked told all the same, so it is not asked about again.
- **After the date.** Nothing is sent, and the date stays until the owner adds the next one. The email says "When you renew, add the next date on your Vehicles page"; the text says "text me the next date". No date rolls forward by itself.

## The typical asking price

- **Where it is counted.** Near the ZIP code the customer set on the Vehicles view, else the ZIP code of their newest search; a vehicle of a customer with neither is not looked up, and the view asks for a ZIP code. Within `VEHICLE_VALUE_RADIUS_MILES` (75).
- **The question.** The listings desk's `priceStats` for the vehicle's model year, make and model, used and certified, with no trim and no mileage (a decoded trim is spelt as vPIC spells it, and no mileage is kept). Every `VEHICLE_VALUE_EVERY_DAYS` (30), at most `VEHICLE_VALUE_LOOKUPS_PER_PASS` a pass, inside the desk's own `LISTINGS_DAILY_BUDGET_CENTS`. A vehicle whose news would have to wait now (quiet hours, the cap, pacing) is not looked up this pass. Fewer than ten similar listings is no figure: the time of the look is kept and nothing else.
- **What is told.** The first figure is stored and shown on the Vehicles view, and not sent. A later figure is told, and replaces the stored one, only when it moved from the figure told last by `VEHICLE_VALUE_MIN_DOLLARS` (500) and `VEHICLE_VALUE_MIN_PERCENT` (3) both (`movedEnough`). A figure that did not move enough is not kept.

## The licence

Visor's licence (section 7, quoted in CLAUDE.md) bars bulk storing its data and keeping a market archive. Of its statistics this part keeps one figure a vehicle: the median and count told last to that vehicle's owner, with when and where it was counted. A newer figure replaces it, and a figure looked up and not told is not kept, so nothing here is a record of the market over time. No listing is stored for a value: `priceStats` returns a count and a median, and nothing else of it is read. Whether a figure about an owner's own vehicle, rather than a car shown or considered for a buyer, sits inside the licence's "Permitted Integration" is Cameron's question for Visor (below).

## How they reach the owner

- **The way** is the alerts' one function, `channelOf` (`docs/alerts.md`, "Alerts by email"), asked outside any transaction once a customer a pass.
- **By email** (`mail`, every plan): a `mail.send` action of kind `vehicle_recall`, `vehicle_renewal` or `vehicle_value`, recorded approved and `unasked`, carrying code's lead and lines and the vehicle's id. The outbox writes the email at send time with the alerts' layout, the vehicle's lines, NHTSA's button for a recall, a button to the Vehicles view, "You're getting this email because you saved a vehicle on Ambaron.", the stop link of vehicle emails in the footer and the one-click headers, and the sender's postal address. It is held, as a search's alert is, by "stop all email", by a texted STOP, by the customer's deletion, and by the stop of vehicle emails, at the claim and again before the provider (`mailStopOf` and `lastMailStop` take the email's kind), and it is failed, never sent, when the vehicle is no longer saved. The day's cap (`UNASKED_TEXTS_PER_DAY`) counts it with the other alerts, and `ALERT_MAIL_DAILY_MAX` holds as for every email.
- **By text** (`text`, a member): a `message.send` of code's words, tagged `unasked` and `needs: "texting"`, so the outbox holds it at its claim for STOP and quiet hours (`holdUnasked`) and fails it unsent when the plan no longer includes texting by then (a downgrade between the record and the send, or a crash that left it to housekeeping), recorded only outside quiet hours and the ten minutes before them (`mustWait`), under the day's cap and while pacing is `open` (`pacingNow`), as the timers' texts are. A member gets the text alone; with `VEHICLE_ALERT_MAIL_TO_MEMBERS=on` also the email, when they have a proved address, have not stopped vehicle emails, and the day's cap has room for both.
- **Wait or drop.** A message that cannot go now (quiet hours, cap, pacing other than `opted_out`) waits for a later pass; one that can never go (no way to reach, STOP, a stop of the emails, a provider opt-out) is dropped and its news marked so: a recall's campaigns `dropped` (shown on the view only), a renewal's step told.

## The tool

`set_renewal` (`src/owner-alerts/tools.ts`), offered at trust `customer` only, with the vehicle tools' label, not `acts`. Arguments: `car_id` (one of the customer's saved vehicles), `kind` (`registration` or `insurance`) and `date` (up to ten characters, or null to clear). Like `add_car` (`docs/vehicles.md`), a date is taken only when one of the customer's own recent texts (`ctx.buyerWords`) holds it, in one of four forms (`2027-01-08`, `1/8` or `1/8/2027`, `January 8` or `January 8, 2027`, `8 January` or `8th of January`); a date written with no year must be the next such day. It is refused before anything is written when it is not in their words, has passed, is not a real day, or is more than five years on. The write is keyed to the text (`renewalSetKey`), so a second try of the event sets nothing again. Its answers are codes and the date; it never states a cost. Its rule line, in `src/agent/rules/cars.ts`: "When the buyer gives the date one of their vehicles is due for registration or insurance renewal, or asks to remove one, call set_renewal with the date as they gave it: never work a date out from words such as next month, and code refuses one they did not write. Never say what a renewal costs, what is owed or what the state requires." Test conversations: `scripts/eval-scenarios/51-renewals.json` (r01 to r04), run here only with `--dry-run`.

## The Vehicles view

Under each saved vehicle on `/account/vehicles` (`src/owner-alerts/pages.ts`, drawn into `src/account/cars-pages.ts` by `src/http/cars.ts`): a card with three rows. Safety recalls: not checked yet, not matched, or checked, with how many NHTSA lists for the model year and the newest campaigns told, and NHTSA's lookup. Registration renewal and insurance renewal: the date, or "No date added.", with "Add date" or "Change" to a page of its own with a date field, Save and, when a date is set, Clear. Typical asking price: the figure told last with its count, radius, ZIP code and date, or not checked yet, or a request for a ZIP code. Under the vehicles, a ZIP code form; above them, when vehicle emails are stopped, a button that turns them back on (`vehicleMailOn`, the customer's own press behind a session; a link in an email never turns them on). Every page is private (no script, `no-store`) and every form carries the account's form token. A refused date or ZIP code answers 400 with the page and the problem.

## The stop link

`/vehicle-mail-stop/<customer>.<mac>` (`vehicleStopLink`, `readVehicleStopToken` in `src/owner-alerts/mail.ts`; the mac is the vault's keyed hash under its own purpose, 128 bits). It is the footer's stop and the `List-Unsubscribe` address of every vehicle email. Opening it changes nothing, since mail filters open links; the page has one button that stops vehicle emails and one that stops all email from Ambaron but sign-in codes. A mail program's one-click POST, which names no choice, stops vehicle emails. Its POST takes a form from any site (`postsFromAnySite`), as the other stop links do, because the mac is its authority. A bad link records nothing. Stopping vehicle emails does not stop a search's alerts, and the texts to a member are stopped by STOP as every unasked text is.

## Settings

In `src/config.ts`, "Step 4: owner alerts", each checked at the end of `loadConfig`:

| Setting                           | Default   | Range                                               |
| --------------------------------- | --------- | --------------------------------------------------- |
| `VEHICLE_RECALLS_EVERY_DAYS`      | 7         | 1 to 90                                             |
| `VEHICLE_RECALLS_FIRST`           | `summary` | `summary`, `baseline`                               |
| `VEHICLE_RECALLS_TELL`            | `all`     | `all`, `warning`                                    |
| `VEHICLE_RECALL_LOOKUPS_PER_PASS` | 25        | 0 to 1,000, not above a `RECALLS_DAILY_MAX` above 0 |
| `VEHICLE_RENEWAL_DAYS`            | `30,7`    | one to five distinct whole days, 0 to 365           |
| `VEHICLE_VALUE_EVERY_DAYS`        | 30        | 1 to 365                                            |
| `VEHICLE_VALUE_MIN_DOLLARS`       | 500       | 0 to 100,000                                        |
| `VEHICLE_VALUE_MIN_PERCENT`       | 3         | 0 to 100; not both minimums 0                       |
| `VEHICLE_VALUE_RADIUS_MILES`      | 75        | 10 to 500                                           |
| `VEHICLE_VALUE_LOOKUPS_PER_PASS`  | 20        | 0 to 1,000                                          |
| `VEHICLE_ALERT_MAIL_TO_MEMBERS`   | `off`     | `on`, `off`                                         |

## Where it runs

`OwnerAlerts.pass()` in housekeeping (`src/app.ts`, after the alert mail's step): the recall lookups, then the recalls told, the renewals, and the price lookups. It calls the desks outside any transaction, writes each outcome and its message in one transaction under the customer's lock, and sends after that commits. It beats the health check after each provider call and after the pass. A failed pass logs one fixed line and the next housekeeping runs it again.

## Why these choices

- **A summary at the first lookup:** VIN-based owner tools (Ford's app, Toyota's app, CARFAX Car Care) show what is open on the car at sign-up, and a used car's new owner may not be on the maker's file; NHTSA's own recall email tells only of recalls reported after subscribing, which is the `baseline` setting.
- **Every campaign, the warning ones marked:** the law has makers notify owners of every safety recall and NHTSA's email sends all. The listing card's flag shows only serious ones (Cameron, 29 November) because there it sat on most cards; an owner's alert is rarer news. `warning` is the setting for the card's way.
- **Weekly lookups:** NHTSA's recall email is a weekly digest.
- **30 and 7 days:** state DMVs send two to four reminders between about 90 days and the date (Indiana 60, 30, 7 and 0; New York three windows from 90 to 30; Virginia 30; California about 90); insurers at least a month before.
- **A passed date waits:** no source rolls a date forward; a state can change the term and an insurer's term varies.
- **Monthly price, on a move:** Motorway sends its tracker every 30 days, Carvana monthly; KBB's tracker emailed on a 2% move. Visor's documentation says its data is not a valuation product, hence the wording.
- **The text alone for members:** DMVs that offer both let the person choose (New York) or send both (Indiana); Ambaron has no preference page yet, so the email is a setting.
- **A stop of its own:** RFC 8058 has the one-click address name the list it removes the person from, and Google's sender guidelines let recipients leave lists one by one or all at once.

Rests on nothing found: the $500 and 3% minimums (KBB's 2% is the only published figure; ours is wider so that a monthly median's noise is not news), the 75-mile radius, and asking without trim and mileage.

## Tests

`test/owner-alerts.test.ts` (the passes, keys, wait and drop, the stop, housekeeping), `test/owner-alerts-renewal.test.ts` (the tool and the dates), `test/owner-alerts-pages.test.ts` (the Vehicles view, the forms, the stop page), `test/recalls-campaigns.test.ts` (the desk's campaigns), `test/db-rights.test.ts` (the grants, triggers and row security), `test/config.test.ts`, `test/model-text.test.ts`, `test/tool-args.test.ts`, `test/site-pages.test.ts`, `test/architecture.test.ts`, `test/schema-files.test.ts`, `test/deletion-coverage.test.ts`, `test/deletion-rows.test.ts`.

## Known limits

- The make is asked of the listings provider as vPIC spells it (often upper case), and whether the provider's statistics match a make in any case has not been seen: a vehicle whose make it does not match gets no figure. The recalls desk lower-cases its key and NHTSA's API was answered in any case on 29 November.
- The price is for the model year, make and model, with no trim and no mileage, so it spans versions a buyer would price apart.
- The ZIP code taken from a search is the newest search's, ended or not.
- A message's words are written when it is recorded: a renewal date changed between the record and the send keeps the old words in that one message (the email is failed only when the vehicle is gone).
- A renewal reminder recorded and then left waiting in the outbox (a crash between the record and the send) is still sent after its date is cleared or replaced, within the outbox's six hours for an approved action (`STALE_APPROVED_MS`). The pass that records it re-reads the date under the customer's lock, so only that crash window is open; re-reading `vehicle_renewals` at send time would close it, and is left for when the outbox's send step takes a check of its own for vehicle emails.
- The date field's latest day is about five years on, counted as 5 × 365 days for the page's `max` and by the calendar for the check, so the field can offer a day or two that the check refuses.
- The alert rows' class on the Vehicles view (`kt-account__way--alert`) has no style of its own; they look like the view's other rows.
- One recall lookup that is refused ends the step for that pass, so a cap reached early holds every later vehicle to the next pass.
- A vehicle's summary counts what NHTSA lists for the model year, which may include campaigns that never reached the owner's own vehicle; that is why it points to the VIN lookup.

## Choices made here that Cameron should confirm

- One summary of what NHTSA lists at a vehicle's first lookup (`summary`), or silence then and news only of later campaigns (`baseline`).
- Every new campaign (`all`), or only those with a do-not-drive or park-outside warning (`warning`).
- Members get the text alone (`off`), or the text and the email (`on`).
- The price minimums ($500 and 3%), and showing the first figure on the Vehicles view with no email.
- The 30 and 7 days before a renewal, and nothing after the date.
- Whether a statistics figure about an owner's own vehicle sits inside the listings provider's "Permitted Integration": a question for Visor, with the photo question already sent.
- The wording of every sentence, which is listed for him to read (the wording list of step 4, owner alerts). Nothing of it reaches a person before he has.
