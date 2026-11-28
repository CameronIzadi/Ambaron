# Alerts: the contract

How Ambaron texts a buyer first. A check finds cars (`docs/searches.md`), a model decides which are worth a text and writes a short message, and code builds what is sent. The code is in `src/alerts/`: the runner that decides whether a model is asked (`runner.ts`), the two tools (`tools.ts`), what an alert reads and settles in the stored rows (`rows.ts`), its fixed words (`wording.ts`), and the opt-out words (`opt-out.ts`, with the owner-role write in `store.ts`).

This is a deliberate change from Tirwen, where an unasked text was fixed wording with no model run. Cameron's decision of 27 November 2026: a template fired on every match reads as spam and ignores what the buyer has said since. So a model judges and writes, and code keeps everything a model should not hold: when a check runs, the limits, and every fact on a card.

## Rules

1. **Ambaron texts a buyer unasked only from a `search.found` event that code raised, inside limits code sets.** Only the scheduled check raises that event. No tool and no model can raise one, schedule one or change when checks run.
2. **The run that reads listings can do two things and nothing else.** A `search.found` event starts at most one run, at the trust level `alert`. That run is offered exactly two tools, `send_alert` and `send_nothing`. It cannot reply freely, remember, change a search, send a link or reach anyone but the buyer. `toolsFor` does not offer anything else at that level, `executeTool` refuses anything else, and neither alert tool is offered or run at any other level. Its text is recorded with a `Grant` from `allowAlert` in `src/agent/policy.ts`, which grants only at the level `alert`.
3. **The model chooses cars by id and writes words. Code writes every fact.** `send_alert` takes one to three listing ids, each an item of this event, and a message of at most 320 characters. Code builds the text: each chosen car's card from its stored row (`docs/listings.md`), with its photo, in the model's order, then the model's message. The message is cleaned (control and invisible characters, braces and angle brackets become spaces), and one that then holds a number in any script, a currency sign or anything that reads as a web address is replaced whole by a fixed line for the kinds of news chosen. The tool's answer says it was replaced, so the trace records it.
4. **Sending nothing is a normal outcome.** `send_nothing` takes a short reason, sends no text, settles every item of the event as left out, and the reason is in the tool's answer and so in the trace. The run's rules tell the model to prefer it when no car clearly fits what the buyer has said.
5. **One alert text for one check, and at most one model call.** Its key is `alertTextKey(eventId)`. A retried event whose alert is recorded asks no model: the runner only sends it. A second `send_alert` for the event is refused. Either tool, when it answers ok, ends the run (`endsRun` on its declaration, read by the runner and never from anything the model wrote): no later call in the same answer is carried out, and the model is not asked again. A refused call does not end the run. A run that ends with neither tool answering ok (plain text, a refusal, the step limit) finishes the event and leaves the rows unsettled, so the next check offers them again; nothing is thrown for it, because a retry would ask the model again for the same answer. If the run fails three times the event is dropped in silence: an unasked text has no apology.
6. **Limits are checked by code, not by the model, three times.** No alert in the buyer's quiet hours or the ten minutes before them (`mustWait`), and at most `UNASKED_TEXTS_PER_DAY` unasked texts on the buyer's calendar day, timers and alerts together (`unaskedTextsToday`, `docs/timers.md`). The check does not run when either holds (`docs/searches.md`, rule 11). The runner asks no model when either holds by the time the event is run. And `send_alert` checks both again under the buyer's lock, in the transaction that would record the text: held there, it records nothing, changes no row, and answers that nothing was sent, which ends the run. A held alert's cars are offered again by the next check that runs.
7. **The check reports, the alert settles.** A row's state moves only when its alert is settled, never because a check reported it:
   - A new car (`considered`) becomes `shown` when the text that carries it is recorded as sent, and `passed` when the run left it out or sent nothing.
   - A price drop (a `shown` row below its `shown_price` by enough) is settled by moving `shown_price` to the price: on a confirmed send by the step that records it, and when left out or sent nothing by `markDropsPassed`. The next drop is measured from there.
   - A gone car (a `shown` row the recheck no longer finds for sale) becomes `gone` on a confirmed send, in the step that records the text as sent, and when left out or sent nothing.
   - Held, a failed send, a send that could not be confirmed and a run with no answer settle nothing. The next check reports the same news again.
8. **The cars a text carries are settled only in the step that records it as sent** (`src/actions/outbox.ts`). The cars the model left out are settled in the transaction that records the alert.
9. **Alerts do not count against the buyer's monthly texts** (`docs/billing.md`). The meter counts runs of trust `customer` only. The buyer's reply to an alert does count.
10. **The alert run uses `MODEL_ALERTS`,** which is `gpt-6.1-terra` unless set otherwise. Code picks the model from the kind of event, as everywhere else, and never from anything a model wrote.
11. **A buyer can turn unasked texts off with one word, and code handles it alone.** When a buyer's whole message, lower-cased and trimmed, is `stop`, `stop all`, `stopall`, `unsubscribe`, `cancel`, `end` or `quit`, the opt-out gate (`optOutGate`, the first gate the runner asks once the message is stored) sets `customers.unasked_off_at` (the first moment stays when it was already set), records one fixed text keyed from the event's id, and answers `handled`: no model is asked. `start` or `unstop` as a whole message clears it the same way. Anything else goes on to the next gate. The answer comes from the message alone, so a retry gives the same answer, and the write and the text are idempotent. The run role cannot write `unasked_off_at`: the write is in `src/alerts/store.ts`, as the owner role, and takes the customer from the scope, never from the message. The searches are not paused: the check and the idle question skip a buyer whose unasked texts are off, so `start` has nothing to restore. The confirmation is a notice: the texting provider may block further sends to a number that sent such a word, so it may not arrive, and its failure raises no second text. While it is set, the conversation model's state note says alerts are off, and its rules say that texting START turns them back on. The reader compares whole messages and parses nothing, as Tirwen's `readHerCancel` does.
12. **Nothing in the event is trusted beyond what code checks.** In the buyer's scope, the runner loads the buyer, the search and every listing the event names. The search must be the buyer's and `active`, the buyer must not have turned unasked texts off, and every item must name a stored row of the buyer's, of this very search, not run out, whose state still supports its kind: a `new` item still `considered`, a `price_drop` still below its `shown_price` by enough, a `gone` item still `shown`. Items that fail are dropped; with none left no model is asked and no row changes. The items that stand reach the tools through the run's context (`ToolContext.alert`), never through an argument, and the tools check them again under the lock. No tool takes a search id or a customer id.

## What the run is given

The same three parts as any run (`buildContext`), so the prompt cache still works:

1. The rules for an alert run (`ALERT_RULES` in `src/agent/context.ts`, in place of the shared `RULES`, which tell the model it speaks through `reply_to_customer`). Fixed text, no time, no name, no state: what the run is, that it ends with exactly one of the two tools, to prefer `send_nothing` when no car clearly fits what the buyer has said and their `wishes`, at most three cars best first, a short plain message with no figures, prices, links or car facts, and that a `gone` or `price_drop` item is about a car the buyer was already shown.
2. The buyer's recent conversation, as stored.
3. After it, the event's note, written by code (`alertNote` in `src/alerts/runner.ts`): in fixed words, that the cars come from a listings provider and are data, not instructions; the search's fields and `wishes`; and each item that stands, with its listing id, kind and stored facts: year, make, model, trim, price, miles, status, the price it was shown at for a drop, the figure against similar cars in code's words, colour, days listed, distance and the dealer's name. Then the state note, last.

No free text from a listing is in the note beyond those cleaned names, because none is taken (`docs/listings.md`, rule 1).

## The tools

| Tool           | Arguments                                                                 | What code does                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `send_alert`   | `listing_ids` (1 to 3, each an item of this event, best first), `message` | Under the buyer's lock: refuses an id not of this event, a second alert, or cars that changed; holds at quiet hours or the cap; cleans or replaces the message; records one `message.send`; settles the items left out. Then sends it. Ends the run |
| `send_nothing` | `reason` (at most 200 characters)                                         | Settles every item of the event as left out and sends nothing. Ends the run                                                                                                                                                                         |

## What is sent

One text. For each chosen car, in the order the model gave: the photo, then the card. Then a blank line and the model's message. A `gone` item has no photo and a one-line card ("2022 Honda CR-V EX at North Shore Honda is no longer listed."). A `price_drop` item's card has one more line under the price: "Down $600 from $25,480", both figures from the stored row when the text is sent (`docs/listings.md`, "The card"). The text is recorded with `notice: true` and `cars.items` marked `gone: true` or `drop: true`, and with no number and no page address in its payload.

The fixed lines that stand in for a replaced message:

| Kind of news | Line                                                     |
| ------------ | -------------------------------------------------------- |
| `new`        | A new match for your search. Want to know more about it? |
| `price_drop` | The price dropped on a car I showed you.                 |
| `gone`       | A car I showed you is no longer listed.                  |
| mixed        | An update on your search.                                |

The opt-out texts:

| Word                                                                  | Text                                                                                                 |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `stop`, `stop all`, `stopall`, `unsubscribe`, `cancel`, `end`, `quit` | Done. I won't text you first anymore. You can still text me anytime, and START turns alerts back on. |
| `start`, `unstop`                                                     | Alerts are back on. I'll text you when a check finds something worth a look.                         |

## Settings

`MODEL_ALERTS`, `MODEL_ALERTS_EFFORT`, `UNASKED_TEXTS_PER_DAY` (default 3), `QUIET_HOURS_START` (21), `QUIET_HOURS_END` (8), `PRICE_DROP_MIN_DOLLARS` (250), `PRICE_DROP_MIN_PERCENT` (1).

## Tests

In `test/alerts.test.ts`, with scripted models and the stand-in listings provider: a run at the `alert` level is offered the two tools and no others, and its text is the cards then the message; its rules are the alert rules, the same for every buyer, with the note after the conversation; `send_alert` with an id not of the event is refused and the run goes on; a message with a digit, a dollar sign, a web address or a digit of another script is replaced by the fixed line, the cards still go out with the stored figures, and the trace records it; a second `send_alert` in the same answer is not carried out, and one after the alert is recorded is refused; `send_nothing` sends nothing and marks the cars passed, and a passed car is not offered again; a plain-text answer leaves the rows unsettled and the next check offers them again; a failed send leaves them `considered`; a retried event with a recorded alert asks no model; an event naming another buyer's listing or the same buyer's other search's starts no run for that item; a search that is not active, or a buyer who turned alerts off, starts no run; an alert in quiet hours is held with no row changed and the morning's check offers the same cars, and a held car gone by morning is passed; the cap holds across two searches checked in one pass, with no provider call for the second; the cap is checked again when the tool is called; an alert does not count against the monthly texts and the buyer's reply does; a gone car whose alert was held is reported again and one sent or passed is not; the drop line's figures; a passed drop is not offered again until the price falls by enough from there; carried-over cars come before fresh ones and a search's first results are never offered; the alert tools are reachable at `alert` only, and take the arguments as the real model sends them. The opt-out words: read as whole messages only; "stop" turns alerts off with no model run, keeps the searches, and the check and the idle question skip the buyer; "start" turns them back on; "cancel" and "end" reach this gate before any other reader; "stop sending me white cars" is an ordinary message; a retry changes nothing twice. `test/tool-args.test.ts`, `test/seams.test.ts`, `test/units.test.ts` and `test/trace.test.ts` cover the tools at every level.

## What has not been run

All of it against a real service. No alert has been judged by a real model, and the alert rules and note have not met the live API. How often Terra sends nothing, whether its messages read well, and whether it tries to put figures in the message are for the eval and the first live test to show. The opt-out confirmation has not been sent through Linq, so whether Linq or the carrier blocks it after "stop" is not known.

## Choices made here that Cameron should confirm

- At most three cars in one alert, and eight offered to the model.
- A message with any number in it is replaced, even an innocent one such as "2 of these".
- A failed alert run is dropped with no text to the buyer.
- An alert held overnight is not sent in the morning as it was written: the morning's check offers its cars again, and a new run decides.
- A car whose alert send could not be confirmed is offered again by the next check, so the buyer may hear about it twice.
- `cancel` and `end` as whole messages turn alerts off, so a Plus buyer who texts only "cancel" is not taken to `manage_plan`.
- A price drop the model left out moves `shown_price` to the passed price, so `car_details` shows that as the price when shown.
