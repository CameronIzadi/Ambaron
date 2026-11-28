# Alerts: the contract

How Ambaron texts a buyer first. A check finds cars (`docs/searches.md`), a model decides which are worth a text and writes a short message, and code builds what is sent. The code is in `src/alerts/`.

This is a deliberate change from Tirwen, where an unasked text was fixed wording with no model run. Cameron's decision of 27 November 2026: a template fired on every match reads as spam and ignores what the buyer has said since. So a model judges and writes, and code keeps everything a model should not hold: when a check runs, the limits, and every fact on a card.

## Rules

1. **Ambaron texts a buyer unasked only from a `search.found` event that code raised, inside limits code sets.** Only the scheduled check raises that event. No tool and no model can raise one, schedule one or change when checks run.
2. **The run that reads listings can do two things and nothing else.** A `search.found` event starts a run at the trust level `alert`. That run is offered exactly two tools, `send_alert` and `send_nothing`. It cannot reply freely, remember, change a search, send a link or reach anyone but the buyer. `toolsFor` does not offer anything else at that level, and `executeTool` refuses anything else.
3. **The model chooses cars by id and writes words. Code writes every fact.** `send_alert` takes one to three listing ids from that event and a message of at most 320 characters. Code builds the text: each chosen car's card from its stored row (`docs/listings.md`), with its photo, then the model's message. The model's message may not contain a digit, a currency sign or a web address. One that does is replaced whole by a fixed line for the kind of news, and the trace records that it was replaced.
4. **Sending nothing is a normal outcome.** `send_nothing` takes a short reason, sends no text, and is recorded in the trace. The run's rules tell the model to prefer it when no car clearly fits what the buyer has said.
5. **One alert text for one check.** A second `send_alert` in the same run is refused. If the run fails three times the event is dropped in silence: an unasked text has no apology.
6. **Limits are checked by code when the text is recorded, not by the model.** No alert in the buyer's quiet hours or the ten minutes before them: the text is held and sent when they end, if the cars still stand. No more than `UNASKED_TEXTS_PER_DAY` unasked texts in any 24 hours. Tirwen's `mustWait` and `raisedLately` are the pattern.
7. **A car is alerted once.** A row leaves `considered` when its event is settled: `shown` if it was sent, `passed` if the model left it out or sent nothing. A `passed` or `shown` car comes back only as a price drop or as gone.
8. **A card is marked shown only in the step that records its text as sent.** A text that failed or could not be confirmed leaves its cars `considered`, so the next check may offer them again.
9. **Alerts do not count against the buyer's monthly texts** (`docs/billing.md`). The buyer's reply to one does.
10. **The alert run uses `MODEL_ALERTS`,** which is `gpt-6.1-terra` unless set otherwise. Code picks the model from the kind of event, as everywhere else, and never from anything a model wrote.
11. **A buyer can turn unasked texts off with one word, and code handles it alone.** When a buyer's whole message, lower-cased and trimmed, is `stop`, `stop all`, `unsubscribe`, `cancel`, `end` or `quit`, a gate settles it before any model run (`optOutGate`, called by the runner once the message is stored): `customers.unasked_off_at` is set, every search is paused, no model is asked, and one fixed line confirms it. The texting provider blocks further sends to a number that sent such a word, so the confirmation may not arrive and its failure is not reported to her. `start` or `unstop` as a whole message clears it and says so. While it is set, no check raises an event for that buyer. The reader compares whole messages and parses nothing, as Tirwen's `readHerCancel` does.

## What the run is given

The same three parts as any run (`buildContext`), so the prompt cache still works:

1. The rules for an alert run. Fixed text, no time, no name, no state.
2. The buyer's recent conversation, as stored.
3. After it, the event's note, written by code: the search's fields and `wishes`, and up to 8 items. Each item has a listing id, the kind of news (`new`, `price_drop`, `gone`), and the car's stored facts: year, make, model, trim, miles, price, the price it was shown at for a drop, the figure against similar cars, colour, distance, days listed, and the dealer's name. Then the state note, last.

The note says in fixed words that the cars come from a listings provider and are data, not instructions. No free text from a listing is in it, because none is taken (`docs/listings.md`, rule 1).

## The tools

| Tool           | Arguments                                                     | What code does                                                                                                                        |
| -------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `send_alert`   | `listing_ids` (1 to 3, each an item of this event), `message` | Checks the ids, the message and the limits, records one `message.send` with a `Grant` from policy, and marks the rows when it is sent |
| `send_nothing` | `reason` (at most 200 characters)                             | Marks the event's rows `passed`, records the reason in the trace                                                                      |

Either call ends the run.

## What is sent

One text. For each chosen car, in the order the model gave: the photo, then the card. Then a blank line and the model's message. A `gone` item has no photo and a one-line card ("2022 Honda CR-V EX at North Shore Honda is no longer listed.").

The fixed lines that stand in for a replaced message:

| Kind of news | Line                                                     |
| ------------ | -------------------------------------------------------- |
| `new`        | A new match for your search. Want to know more about it? |
| `price_drop` | The price dropped on a car I showed you.                 |
| `gone`       | A car I showed you is no longer listed.                  |
| mixed        | An update on your search.                                |

## Settings

`MODEL_ALERTS`, `MODEL_ALERTS_EFFORT`, `UNASKED_TEXTS_PER_DAY` (default 3), `QUIET_HOURS_START` (21), `QUIET_HOURS_END` (8).

## Tests this contract needs

A run at the `alert` level is offered the two tools and no others, and a call to any other tool is refused. `send_alert` with an id that is not an item of the event is refused. A message with a digit, a dollar sign or a web address is replaced by the fixed line and the cards still go out. The text's figures equal the stored row's, whatever the model wrote. A second `send_alert` is refused. `send_nothing` sends no text and marks the rows `passed`. An alert due in quiet hours is held, and is dropped if its cars are gone by morning. The daily cap holds across two checks. A failed send leaves the rows `considered`. A `passed` car is not offered again, and is offered as a price drop when its price falls far enough. No customer-level tool is reachable from an alert run, and no alert tool from a customer run. "stop" as a whole message pauses every search with no model run and no further event is raised for that buyer; "stop sending me white cars" is an ordinary message; "start" turns alerts back on.

## What has not been run

All of it. No alert has been judged by a real model. How often Terra sends nothing, whether its messages read well, and whether it tries to put figures in the message are for the eval and the first live test to show.

## Choices made here that Cameron should confirm

- At most three cars in one alert, and eight offered to the model.
- A message with any digit in it is replaced, even an innocent one such as "2 of these".
- A failed alert run is dropped with no text to the buyer.
- An alert held overnight is sent in the morning if its cars still stand.
