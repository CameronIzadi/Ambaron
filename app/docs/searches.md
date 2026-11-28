# Searches and checks: the contract

How a buyer's words become a saved search, and how code checks that search on a schedule. The code is in `src/searches/`, with the scheduled pass in `src/timers/sweep.ts` beside the rest of housekeeping. It replaces Tirwen's watches (`pollWatches`, `newKeys`) and keeps their shape: claim a poll, ask outside any transaction, compare with what is stored, write the outcome and at most one event in one transaction.

Listings, cards and the provider are in `docs/listings.md`. What happens after a check finds something is in `docs/alerts.md`. Plan limits are in `docs/billing.md`.

## Rules

1. **A search is fields, not text.** The model calls `save_search` with typed fields. Code builds the provider query from those fields and from nothing else. The buyer's free-text wishes are kept in one field, `wishes`, which only the alert run reads.
2. **A search counts once it has been read back.** `save_search` and `change_search` write the search as `pending` and, in the same transaction, the text that reads it back in fixed wording. The step that records that text as sent makes the search `active`. This is Tirwen's rule for a customer's own entries (`applyEntryReadBack`), and the reason is the same: the fields are the model's reading of her words, and the read-back is where a wrong one is caught.
3. **Code checks the search against the provider before it is stored.** One provider search runs with the new fields. A provider warning that a make, model or trim matched nothing, or a refusal of a field, is handed back to the model in fixed words and nothing is stored. A search that is accepted keeps its first results as `considered` listings.
4. **Only a run the buyer's own message started can make, change, pause, resume or end a search.** The one exception is the pause code gives an idle search (rule 9).
5. **A check is code alone.** The scheduled pass, as the owner role, claims a due search, asks the provider, compares, and writes. It calls no model. A check that finds nothing starts nothing: no event, no run, no text.
6. **A check runs at fixed times on the buyer's own clock.** Free: once a day. Plus: twice a day. The times are settings. The buyer's timezone is set from the search's ZIP code when the search is saved, and is `America/New_York` when the ZIP is not known to the lookup.
7. **A check claims before it asks.** One update moves `check_count` on and sets `next_check_at`, so two passes cannot both run it. If the process stops after the claim, the next check simply runs at its time: nothing is repeated and nothing is owed.
8. **What a check reports is decided by stored rows.** A car is new when no row for its VIN exists in that search. A price drop is a `shown` row whose price is now lower than `shown_price` by at least $250 or 1%, whichever is more. A car is gone when a `shown` row from the last 14 days is missing from the recheck or is no longer active. Each is reported once.
9. **An idle search stops costing money.** When the buyer has not texted for 21 days, code sends one fixed text asking if they are still looking (a `still_looking` timer). After 7 more days with no text, the search is paused in fixed words. Any text from the buyer after the question keeps it running, and `resume_search` restarts a paused one.
10. **Plan limits are enforced by code at the tool and again at the check:** how many searches may be active and how often they are checked.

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

1. Claims it (rule 7) and works out the next time from the plan and the buyer's timezone, with up to 20 minutes of spread taken from the search's id so that searches do not all hit the provider in the same minute.
2. Asks the provider, outside any transaction, with 10 seconds a request and at most 8 requests in any 10 seconds across all searches: cars first seen since the last check less one hour, newest first, up to 50; then one recheck of the search's `shown` rows by VIN; then, for the cars it is about to offer, one statistics call for each distinct make, model and year among them, at most three a check (`docs/listings.md`, rule 7). A car beyond those three is offered without a comparison.
3. In one transaction, under the buyer's lock: stores new cars as `considered` (at most 8, the best by price against the median and then the newest), updates the rows it rechecked, and, if there is anything to report, writes one `search.found` event's worth of items.
4. Hands the router one `search.found` event whose id is the search's id and `check_count`, so a second hand-over is dropped.

A provider failure leaves the stored rows as they were and is noted on the search. Three failed checks in a row are logged once in fixed words.

## Settings

`CHECK_TIMES_FREE` (default `09:00`), `CHECK_TIMES_PLUS` (default `09:00,18:00`), `SEARCHES_MAX_FREE` (1), `SEARCHES_MAX_PLUS` (5), `IDLE_ASK_DAYS` (21), `IDLE_PAUSE_DAYS` (7), `PRICE_DROP_MIN_DOLLARS` (250), `PRICE_DROP_MIN_PERCENT` (1).

## Tests this contract needs

A search with no ZIP code, or with none of make, model and body type, is refused. A search the provider warns about stores nothing. A search is `pending` until its read-back is recorded as sent, and stays so when that text fails. A run not started by the buyer's message is not offered these tools. A second buyer cannot read or end the first's search. A free buyer's second search is refused and a Plus buyer's is not. Two passes at once run one check. A check with nothing new writes no event. A car already stored is not new. A price lower by $100 is not a drop and one lower by $300 is, once. A shown car missing from the recheck is reported gone, once. Check times follow the buyer's timezone across a daylight-saving change. The idle question is sent once, and the pause follows only with no text in between.

## Choices made here that Cameron should confirm

- Checks at 9:00 in the morning, and 6:00 in the evening on Plus, on the buyer's clock.
- A free buyer has one search and a Plus buyer five.
- A price drop must be at least $250 or 1%.
- An idle search is asked about after 21 days and paused 7 days later.
- A changed search is a new row, so what the buyer was told about the old one stays true.
