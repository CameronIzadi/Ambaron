# Searches and checks: the contract

How a buyer's words become a saved search, and how code checks that search on a schedule. The code is in `src/searches/`. The scheduled check is `src/searches/check.ts`, which housekeeping runs beside the timer pass (`src/timers/sweep.ts`). It replaces Tirwen's watches (`pollWatches`, `newKeys`) and keeps their shape: claim a poll, ask outside any transaction, compare with what is stored, write the outcome and at most one event in one transaction.

Listings, cards and the provider are in `docs/listings.md`. What happens after a check finds something is in `docs/alerts.md`. Plan limits are in `docs/billing.md`.

## Rules

1. **A search is fields, not text.** The model calls `save_search` with typed fields. Code builds the provider query from those fields and from nothing else. The buyer's free-text wishes are kept in one field, `wishes`, which is never part of the provider query. The model reads it in the buyer's own runs (the search as `buyer_searches` shows it) and in the alert run, where it helps decide which cars are worth a text.
2. **A search counts once it has been read back.** `save_search` and `change_search` write the search as `pending` and, in the same transaction, the text that reads it back in fixed wording. The step that records that text as sent makes the search `active`. This is Tirwen's rule for a customer's own entries (`applyEntryReadBack`), and the reason is the same: the fields are the model's reading of her words, and the read-back is where a wrong one is caught.
3. **Code checks the search against the provider before it is stored.** One provider search runs with the new fields. A provider warning that a make, model or trim matched nothing, or a refusal of a field, is handed back to the model in fixed words and nothing is stored. A search that is accepted keeps its first results as `considered` listings.
4. **Only a run the buyer's own message started can make, change, pause, resume or end a search.** The one exception is the pause code gives an idle search (rule 10).
5. **A check is code alone.** The scheduled pass, as the owner role, claims a due search, asks the provider, compares, and writes. It calls no model. A check that finds nothing starts nothing: no event, no run, no text.
6. **A check runs at fixed times on the buyer's own clock.** Free: once a day. Plus: twice a day. The times are settings. The buyer's timezone is set from the search's ZIP code when the search is saved. A ZIP the lookup does not know leaves the timezone as it was, and a buyer whose timezone was never set has `America/New_York`.
7. **A check claims before it asks, and a check that was overtaken writes nothing.** One update moves `check_count` on and sets `next_check_at`, so two passes cannot both run it. If the process stops after the claim, the next check simply runs at its time: nothing is repeated and nothing is owed. The claim reads the buyer's plan, timezone and switch for unasked texts in its own transaction. The write and the note of a failure do nothing when the search's `check_count` is no longer the one that check claimed.
8. **What a check reports is decided by stored rows, and the alert settles it.** A car is new when no row for its VIN exists in that search, or when a check stored it (`origin` `check`) and it is still `considered`: no alert has settled it (held, failed, unconfirmed, a run that ended with no answer, or no room in the event). A search's first results (`origin` `saved`) are never news. A price drop is a `shown` row whose price is now lower than `shown_price` by at least $250 or 1%, whichever is more. A car has left the market when the provider returns it with a status that is not for sale, or when it has stayed missing: for every row the recheck asked about, a car returned (for sale or not) has its `missing_since` cleared; a car not returned has `missing_since` set to now if it had none, and nothing else happens at that check; and a car not returned whose `missing_since` is at least 36 hours old has left. A row the recheck did not ask about is left as it is. So the first answer that leaves a car out only starts a clock: an empty or short answer, or the first answer after a search was paused or held for days, tells the buyer nothing untrue, and two answers 36 hours apart that both leave a car out are believed, even when they leave out every car of the search. A `shown` car that has left and was shown in the last 14 days is reported gone; one shown longer ago is marked `gone` by the check and not reported. A backlog car that has left is marked `passed`, and one whose `missing_since` is set is not offered until an answer returns it for sale. The check itself moves no row because it reported it. A row moves only when its alert is settled (`docs/alerts.md`, rule 7): a new car becomes `shown` when the alert that carries it is recorded as sent and `passed` when the alert run left it out; a drop is settled by moving `shown_price` to the price then; a gone car becomes `gone`. So news an alert could not send is reported again by the next check, and news it settled is not.
9. **A check whose news could not be sent does not run.** When the buyer is in their quiet hours or the ten minutes before them, or has already had the day's unasked texts (`docs/timers.md`), the check is claimed and moved on as an over-limit search is (rule 11): no provider call, and `last_checked_at` stays where it was, so the next check that runs asks from there and nothing listed in between is missed. Nor does a check run while the buyer has unasked texts turned off. `last_checked_at` moves only when a check's result was kept: not on a failure, not for a check that was overtaken, and not when the search was paused or ended, or unasked texts were turned off, while the provider was asked.
10. **An idle search stops costing money.** When the buyer has not texted for 21 days, code sends one fixed text asking if they are still looking (a `still_looking` timer). After 7 more days with no text, the search is paused in fixed words. Any text from the buyer after the question keeps it running, and `resume_search` restarts a paused one.
11. **Plan limits are enforced by code at the tool and again at the check:** how many searches may be active and how often they are checked.

## The search

Table `searches`: `id`, `customer_id`, `status` (`pending`, `active`, `paused`, `ended`, `replaced`), the fields below, `wishes` (at most 300 characters, cleaned), `replaces` (the search a change replaces), `read_back_action_id` (the text that reads it back), `next_check_at`, `last_checked_at`, `check_count`, `failed_checks`, `idle_asked_at`, `created_at`, `ended_at`.

Fields: `makes`, `models`, `trims`, `year_min`, `year_max`, `inventory` (new, used, certified), `body_types`, `drivetrains`, `fuel_types`, `transmissions`, `price_max`, `miles_max`, `colors`, `exclude_colors`, `features`, `exclude_previous_use`, `postal_code`, `radius_miles` (default 50, at most 500).

A search needs a ZIP code and at least one of: a make, a model or a body type. `year_min` and `year_max` become the list of years the provider wants. The run role may insert a search, and may update only `status`, `ended_at` and the columns that record a read-back.

## The tools

All are offered only to a run the buyer's own text started. None of them acts on anyone else, so none is marked `acts`.

| Tool                                          | Arguments                               | What code does                                                                                                                                     |
| --------------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `save_search`                                 | the fields and `wishes`                 | Checks the plan's limit, asks the provider once, stores the search and its first results, records the read-back with the first three cars as cards |
| `change_search`                               | `search_id`, the fields that change     | The same, as a new row that names the one it replaces                                                                                              |
| `pause_search`, `resume_search`, `end_search` | `search_id`                             | Changes the status and tells the buyer in fixed words                                                                                              |
| `show_matches`                                | `search_id`, optionally `count` up to 5 | Texts the best cars not yet shown, as numbered cards, and marks them shown when the text is recorded as sent                                       |
| `car_details`                                 | `listing_id`                            | Hands the model the stored facts of one car of hers, with its page address                                                                         |

The read-back, in fixed wording built from the stored fields:

```
Watching for: 2022 or newer Honda CR-V, Toyota RAV4 or Mazda CX-5.
Under $28,000. Any colour but white. Within 50 miles of 33101.
I check once a day and text you when something is worth a look.
```

## The check

For each search that is `active` and due, the pass:

1. Claims it (rule 7) and works out the next time from the plan and the buyer's timezone, both read in the claim's own transaction, with up to 20 minutes of spread taken from the search's id so that searches do not all hit the provider in the same minute.
   A search over the plan's limit, a buyer in quiet hours or at the day's cap (rules 9 and 11), and a buyer who turned unasked texts off since the pass began, are held here, with no provider call.
2. Asks the provider, outside any transaction, with 10 seconds a request and at most 8 requests in any 10 seconds across all searches:
   - Cars first seen since `last_checked_at` (or since the search was made) less one hour, newest first, in pages of 50. Another page is read while the provider's total says more matched, each starting five cars before the last one ended (offsets 0, 45 and 90), so a car listed meanwhile is read twice and one taken off sale between two pages does not pull another past the gap; a car read twice is kept once. **The bound is three pages, 140 cars a check.** Past it the oldest are not read, and one fixed line is logged (`TOO_MANY_NEW_LINE`). The probe's search gained about six new cars a day.
   - One recheck by VIN, 100 VINs at most: the search's `shown` rows, the most recently shown first, then its backlog (the `considered` rows of `origin` `check`), best first. At least 20 of the places go to the backlog when it has that many, so a buyer shown many cars does not crowd it out.
   - The statistics for the cars likely to be offered that have no figure yet (the best eight of the fresh cars and of the backlog this check found for sale, by what is known): one call for each distinct make, model, year and class among them, at most three a check (`docs/listings.md`, rule 7). A car beyond those three is offered without a comparison. The comparison is an extra: a statistics call that fails counts as one of the three, leaves its group's cars without a comparison, and does not fail the check. Only a failed listings search fails a check.
3. In one transaction, under the buyer's lock and with the search's row locked: if another pass has claimed the search since, writes nothing; if the search is no longer active or the buyer turned unasked texts off, keeps nothing, and `last_checked_at` stays. Otherwise it updates the rows the provider answered for and clears their `missing_since`; sets `missing_since` on each row the recheck asked for and did not get back, when it has none; marks `gone` a shown row that has left the market (rule 8) and was shown more than 14 days ago; stores every fresh car that is for sale as `considered`, `origin` `check`; gives each backlog row without a figure the one this check asked for its group; marks `passed` a backlog row that has left the market by the same rule; and works out the items of one `search.found` event: gone cars, then price drops, then new cars from the whole backlog this check's answers confirm are for sale (its fresh cars among them), best by price against similar cars where there is a figure and then the newest listed, 8 items in all at most. A backlog row with no room in the event, or that the recheck did not reach, stays `considered` and is a candidate at the next check, until its row runs out. Last, `last_checked_at` moves to when the provider was first asked.
4. Hands the router one `search.found` event whose id is the search's id and `check_count`, so a second hand-over is dropped.

A provider failure leaves the stored rows and `last_checked_at` as they were and is noted on the search. Three failed checks in a row are logged once in fixed words. A failed statistics call is not a failed check (step 2).

## Settings

`CHECK_TIMES_FREE` (default `09:00`), `CHECK_TIMES_PLUS` (default `09:00,18:00`), `SEARCHES_MAX_FREE` (1), `SEARCHES_MAX_PLUS` (5), `IDLE_ASK_DAYS` (21), `IDLE_PAUSE_DAYS` (7), `PRICE_DROP_MIN_DOLLARS` (250), `PRICE_DROP_MIN_PERCENT` (1).

## Tests this contract needs

A search with no ZIP code, or with none of make, model and body type, is refused. A search the provider warns about stores nothing. A search is `pending` until its read-back is recorded as sent, and stays so when that text fails. A run not started by the buyer's message is not offered these tools. A second buyer cannot read or end the first's search. A free buyer's second search is refused and a Plus buyer's is not. Two passes at once run one check. A check with nothing new writes no event. A car already stored is not new. A price lower by $100 is not a drop and one lower by $300 is, and is reported again until an alert settles it; a drop an alert left out is not reported again until the price falls by enough from there. A shown car missing from one recheck is not gone and has its clock started; missing again a minute short of 36 hours later it is still not gone, and at 36 hours it is reported gone, and again until an alert settles it. A search paused for three days whose first recheck leaves a car out reports nothing and starts the clock; the car back in the next answer clears it; still missing 36 hours after a new miss, it is reported gone once. Every shown car of a search missing from two rechecks 36 hours apart is reported. A backlog car missing once is neither offered nor passed, is offered again when it is back, and is passed once it has stayed missing. A car the recheck returns as sold is reported gone at once. A failed statistics call leaves its cars without a comparison and the check found and kept. A fresh car that is not for sale is not stored. Of nine fresh cars, eight are offered and the ninth by the next check once the eight are settled, and none twice. A car an alert could not send is offered again by the next check, ranked with the fresh ones, and one the recheck no longer finds is passed. A buyer shown 100 cars still has 20 places in the recheck for the backlog. More new cars than fit one page are read from further pages, and past the bound one line is logged. A search paused while the provider was asked keeps `last_checked_at`, and its cars are found by the first check after it resumes. A check overtaken by another pass writes nothing and counts no failure. A pass reads the buyer's plan and switch at each claim. A search's first results are never offered as news, however late they were stored. A check for a buyer in quiet hours or at the day's cap makes no provider call and does not move `last_checked_at`, and the cap holds across two searches of one buyer checked in the same pass. Check times follow the buyer's timezone across a daylight-saving change. The idle question is sent once, and the pause follows only with no text in between.

## Choices made here that Cameron should confirm

- Checks at 9:00 in the morning, and 6:00 in the evening on Plus, on the buyer's clock.
- A free buyer has one search and a Plus buyer five.
- A price drop must be at least $250 or 1%.
- An idle search is asked about after 21 days and paused 7 days later.
- A changed search is a new row, so what the buyer was told about the old one stays true.
- A car missing from the recheck is told gone (or, if never shown, passed) only once a recheck still misses it 36 hours after the first that did. Checks of one search fall at the same times each day, so on Free that is the check two days after the first miss (the third that misses it), and on Plus, with checks at 9:00 and 18:00, it is 39 hours after a first miss in the evening and 48 hours after one in the morning.
- One check reads at most 140 new cars, in three pages; more is logged and the oldest are not read.

## Known limits

Accepted for this build; each is a decision to revisit.

- **Backlog order.** The backlog is offered best first, eight items a check, so a lower-ranked car can wait behind better ones and run out before it is offered.
- **The 140-car bound.** Past three pages a check does not read the oldest new cars, and only a fixed line is logged.
- **The event is handed over after the result is written.** If the process stops between the two, that check raises no event; its cars stay unsettled, and the next check offers them again.
- **A first result can come back as news.** A search's first results that were never shown run out 7 days after they were last seen; if the provider then lists the same car as new again, the check finds no row for it and offers it as a new car.
