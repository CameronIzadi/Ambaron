# Ambaron

An always-on agent that a car buyer texts. The buyer says what car they want. Ambaron saves it as a search, reads it back, texts the best matches as photo cards, checks the listings once or twice a day, and texts the buyer when a new car, a price drop or a car that is gone is worth a look. The free plan has one check a day and 30 texts a month; Plus is $20 a month through Stripe Checkout, with two checks a day and about 150 texts. The code began as a fork of an earlier always-on texting agent, with its booking features taken out.

This is the first build: it runs on one machine, with a stand-in for every provider. With no settings at all nothing here can text, charge or look up anyone. What has met a live service, and what has not, is under "What is not built or not yet run". The $199 Buying Pass, which the buyer pays once when they ask Ambaron to contact dealers, can be bought through a Stripe checkout behind `PASS_SALES`, off unless set, and has met no live service; its end, its refunds, dealer quotes and negotiation are the next build.

## Try it

```
npm install
npm run check
npm run demo
```

`npm run check` runs the typecheck, the linter (which checks Markdown and JSON too) and the tests. No service is needed.

`npm run demo` walks the buyer journey on one machine: signing up on the website, the first text (which code answers alone, with its fixed welcome and the contact card), a saved search and its read-back, the matches as cards, a scheduled check and its alert, the monthly allowance, the upgrade to Plus, and the opt-out. It uses an in-memory database, the stand-in listings (made-up cars around ZIP 33101), the stand-in payments and a scripted stand-in for the model. It reads no `.env` and reaches no network.

```
npm run dev
```

starts the server on port 3000 with the same stand-ins and a scripted model (with `OPENAI_API_KEY` set it uses the real model, which costs money). In development it listens on this machine only and has these extra pages:

```
curl -X POST localhost:3000/dev/text -H "content-type: application/json" \
  -d '{"from":"+15550100111","body":"Hi, I want a used Honda CR-V under $28,000 near 33101"}'
curl localhost:3000/dev/outbox
curl -X POST localhost:3000/dev/outside-report -H "content-type: application/json" \
  -d '{"customerId":"<the buyer'"'"'s customer id>","source":"dev","summary":"A note from outside."}'
```

and `GET /dev/conversations`, which shows each customer's messages and the runs behind them, leaving out a customer who switched off the use of their conversations. A text from a number that has not signed up is turned away, so for this walk-through set `SIGNUP_REQUIRED=off` in `.env`. A number's first text gets code's fixed welcome first, then the model's answer. `/dev/text` exists only while texting is the stand-in.

```
npm run eval -- --dry-run
```

sends the test conversations through the whole app with a scripted model and spends nothing. A real run is the one thing here that costs money: see "The eval".

## How it works

Nothing runs between events. A text, a scheduled check, a timer, an approval tap or a payment provider's delivery becomes one event. Each event gets at most one short run with a small, fresh context, and all state lives in Postgres.

```
text / check / timer / tap / payment delivery
        |
   event router      stores the event once, finds the customer, sets how far to trust it
        |
      queue          one run at a time per customer, the buyer's oldest event first
        |
      runner         claims the event; gates may settle a text; otherwise loads the context and asks the model
      /    \
  policy   tools     code decides: allow, ask the buyer first, or refuse
      \    /
     outbox          records the action with one key, then sends it once
        |
  texting            Linq once its settings are given, a stand-in otherwise

  housekeeping       every minute: the timer pass, the check of searches, the recovery of
                     whatever a crash left half done, and the sweeps of old rows
```

1. The router stores the event under a key that drops a repeat, and sets its trust: `customer` for the buyer's text, `third_party` for a report from outside, `alert` for a check that found cars, `system` for a timer, a tap or a change of plan. A text from a number that has not signed up leaves nothing (see "The website").
2. The queue says the buyer has work. The runner takes the buyer's oldest unfinished event and claims it.
3. For the buyer's text, the message is stored, and three gates may settle it with no model: the opt-out words; then the welcome, which answers the buyer's first text with code's fixed welcome before anything else and answers the sign-up text alone, with the contact card; then the monthly allowance. A timer, a tap and a change of plan are code alone too. A check's event goes to the alert runner, which may ask the model once.
4. Otherwise the model is offered the tools of the run's trust, and each call is checked by name and schema. Policy decides, and the outbox records every outgoing action before it is sent. Texts about cars are written by code from stored rows.
5. A run the buyer's text started that told them nothing sends one fixed line. An event that fails three times is given up on, with a fixed text when it was the buyer's message.

### What a run gives the model, and in what order

`buildContext` in `src/agent/context.ts`:

1. **The rules.** The same words for every buyer and every run of one kind: the fixed rules (`RULES`, or `ALERT_RULES` for an alert run) and one sentence on what started the run. No time, no name, no id and none of the buyer's state.
2. **The conversation:** between 30 and 39 of its newest messages, as stored, with a line in front of each of the buyer's that says when they sent it on their own clock. The window starts only at a multiple of ten messages, so its first message stays the same for ten messages running.
3. **The event's note,** for a report from outside or an alert run: for an alert, the search and each car the check found, with its listing id and stored facts.
4. **One note that code writes,** last: the time, the buyer's timezone, a line on their first message (one of two, chosen by that event's welcome: a sent welcome and one whose send is unknown select the same note, which tells the model not to introduce itself again; a refused one or none selects the other) or on alerts being off, and everything known as JSON (their card, their plan with its limits and its check times on the buyer's clock, their searches, the cars shown in the last two weeks, open tasks, what waits for approval, texts that did not go through, and `from_others`).

The order is for the provider's prompt cache, which matches a request only from its start: with the time and the state last, everything before them reads the same in the buyer's next run. No caching parameter is sent. **This layout met the live API on 2026-11-28:** about 10,000 of the 12,000 to 16,000 input tokens of a buyer's run were read from the prompt cache.

### Which model answers

Each is a setting, with an effort beside it (`MODEL_TALK_EFFORT` and so on, all `medium` by default). The defaults are in `src/config.ts`.

| Setting         | Default         | Used for                                                                                                                                         |
| --------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MODEL_TALK`    | `gpt-6.1-terra` | Where a run the buyer's text started begins: talking, searches, matches, the plan                                                                |
| `MODEL_ACT`     | `gpt-6.2-sol`   | A step whose answer asks for a tool that acts (today only `propose_payment`): that answer is set aside and the step is asked again of this model |
| `MODEL_OUTSIDE` | `gpt-6.2-sol`   | A run started by a report from outside: someone else's words                                                                                     |
| `MODEL_ALERTS`  | `gpt-6.1-terra` | An alert run: send one alert or nothing                                                                                                          |
| `MODEL_DEALER`  | `gpt-6.2-sol`   | A run a dealer's email starts (trust `dealer`), which is offered no tool. Nothing starts one yet                                                 |

The model is chosen by code from the kind of event and the declarations of the tools an answer asks for, never from anything a model wrote. A timer, a tap and a change of plan ask no model. `MODEL_MAX_OUTPUT_TOKENS` (8,000) caps one call. `runs.usage` holds the token counts for each model that answered.

## Searches

`docs/searches.md` is the contract. The model turns the buyer's words into the typed fields of `save_search` (makes, models, years, price, miles, colours, ZIP code and radius, and a short `wishes` field for the rest). Code asks the listings provider once with those fields; a provider warning stores nothing. The search is stored as `pending` with the read-back text and the first three cars as cards, and becomes `active` only when that text is recorded as sent. The buyer's timezone is set from the ZIP code. `change_search` makes a new row that replaces the old; `pause_search`, `resume_search` and `end_search` change its status; `show_matches` texts the best cars not yet shown; `car_details` gives the model one car's stored facts.

## Checks

`src/searches/check.ts`, in housekeeping. At the plan's times on the buyer's clock (`CHECK_TIMES_FREE` 09:00, `CHECK_TIMES_PLUS` 09:00 and 18:00), code claims each due search, asks the provider for cars listed since the last check and rechecks the cars already shown, and works out what is new, what dropped in price by at least $250 or 1%, and what is gone (the provider says it is not for sale, or the recheck has missed it at two checks at least 20 hours apart). Every new car that is for sale is stored; eight items at most become one `search.found` event, and the rest wait as a backlog for later checks. A check that finds nothing starts nothing. A check for a buyer in quiet hours, at the day's cap or with alerts off asks the provider nothing and runs at its next time from where the last one stopped.

## Alerts

`docs/alerts.md` is the contract. An alert run is offered two tools. `send_alert` names one to three of the check's cars and gives a short message; code writes each card (photo first, then the facts) from the stored row and puts the message after them, replaced by a fixed line if it holds a number, a currency sign, an amount in words or a web address. `send_nothing` sends nothing. The alert settles the news: a car becomes `shown` when its text is recorded as sent, and one the alert left out is `passed`, so news that could not be sent is offered again by the next check. The limits on unasked texts (the opt-out, quiet hours, the cap) are checked when the text is recorded, and the opt-out and quiet hours once more when it is sent. At most three texts tagged as unasked on the buyer's calendar day, timers and alerts together, and none from 9 p.m. to 8 a.m. on their clock. A buyer who texts `stop` (or `stop all`, `stopall`, `unsubscribe`, `cancel`, `end`, `quit`) as a whole message gets no more unasked texts until they text `start`; code handles this with no model. A buyer who has not texted for 21 days is asked once whether they are still looking, and their searches are paused 7 days later if they say nothing (`docs/timers.md`).

## Plans

`docs/billing.md` is the contract. `customers.plan` is `free` or `plus`, changed only by code from a verified Stripe delivery (`POST /webhooks/stripe`). Before any checkout link is made, code makes the buyer's customer at Stripe and stores its id; that is the only place a buyer is bound to a Stripe customer. The buyer a delivery is about comes from that stored binding and nothing in the delivery, and a delivery for a customer bound to nobody changes nothing. The plan follows Stripe's present state, asked for when the event is handled and counting only a subscription to the Plus price; when Stripe cannot be asked the plan stays as it is and housekeeping asks again every 15 minutes until it answers. Every ask takes the next number on the buyer's account and only the latest ask's answer is applied; an ask is owed from the moment a delivery is matched to a buyer until an answer is applied, so a dropped event or a failed write is put right by housekeeping too. Every limit comes from `entitlementsFor`: active searches (1 or 5), checks a day (1 or 2), texts a month (30 or 150, with a grace of 5 or 20). The meter counts the buyer's texts that started a model run, in their calendar month; alerts and texts code answered alone are not counted. At the allowance a free buyer gets one notice with the Plus link; past the grace, code answers alone and acts only on `plus`, `upgrade`, `cancel plus`, `manage plan`, `pause`, `resume` and `end my search` as whole messages; `cancel plus` and `manage plan` send any buyer who has a customer at Stripe the page that cancels, whatever plan is stored for them. Alerts never stop. `upgrade_to_plus` and `manage_plan` text a link to Stripe's own pages, sealed until the text is sent.

## The Buying Pass

`docs/pass.md` is the contract. A buyer whose most recent search is in Florida, by its ZIP code, can ask Ambaron to contact dealers: `start_buying_pass` makes a one-time Stripe Checkout for the pass's price, with Stripe's own field for a promotion code, always for the buyer's bound Stripe customer, stores the pass as offered in the same step as the text that carries its sealed link, and texts the offer in fixed words. One checkout is open at a time: an earlier one is asked about first and expired at Stripe when it is still open. A pass changes only from what Stripe says when asked about its checkout, after a verified delivery (`pass.changed`, no model run) or in housekeeping, by the rule of the latest ask a plan follows; a paid checkout makes the pass live for 90 days from the database's own clock, with one fixed text, and stores the payment, the amount and the promotion code. Whether Ambaron may contact dealers comes only from `readBuyerPass` through `entitlementsFor`. Nothing contacts a dealer yet, and the pass's end and refunds are not built. `PASS_SALES` is off unless set, and production refuses it until dealer outreach is built.

## The website

The same server serves a small website, built to `docs/account.md`. `GET /` has the one email field. Signing up keeps the address and a hash of a short code for a day, and the page shows a button, a QR code and the text with the code to send to Ambaron's number. The buyer's first text that carries a live code makes them a customer, with the email on their card marked unverified, and code answers that sign-up text alone with its fixed welcome and the contact card; a text from any other number is turned away with one fixed text a day and nothing of it is kept. Signing in is a texted one-time link to a number that is already a customer's. `GET /account` shows the buyer's number, their email marked not verified, the switch for the use of their conversations, and a sign-out button. No page carries a script or loads an outside file.

## Layout

| Path                    | What is in it                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/db/`               | Tables (`schema.ts`), the database handle, the step that prepares the run role before the migrations (`run-role.ts`), the shared queries and locks, and `scope.ts`, which limits a run to one customer                                                                                                                                                                                                                  |
| `src/db/schema/`        | One file for the tables of each later part of phase 1 (`features.ts`, `live.ts`, `pass.ts`, `shipping.ts`). `pass.ts` holds the Buying Pass's table and the dealer channel's two, and says how a table is added; the others are empty so far                                                                                                                                                                            |
| `drizzle/`              | SQL migrations: `0000_tables.sql` (generated), `0001_row_security.sql` and `0002_search_read_back.sql` (hand-written: the run role, grants, checks, policies and triggers)                                                                                                                                                                                                                                              |
| `src/events/`           | Event shapes and the router                                                                                                                                                                                                                                                                                                                                                                                             |
| `src/agent/`            | The runner, the gates, the context builder, the tools, policy, the trace, and the model interface with its implementations                                                                                                                                                                                                                                                                                              |
| `src/agent/rules/`      | The rules every run starts from (`base.ts`), and one file for the rule lines each later part of phase 1 adds, put together in `src/agent/rules.ts`                                                                                                                                                                                                                                                                      |
| `src/actions/`          | The action record (outbox) and the payloads of each kind of action                                                                                                                                                                                                                                                                                                                                                      |
| `src/listings/`         | The listings provider interface, the Visor adapter, the stand-in, the desk that is the only caller, stored cars, cards, the call ledger and the sweep                                                                                                                                                                                                                                                                   |
| `src/searches/`         | The search tools, the fields and the read-back, the check schedule, the timezone from a ZIP code, the scheduled check and the whole-message commands                                                                                                                                                                                                                                                                    |
| `src/alerts/`           | The alert runner, its two tools, what an alert reads and settles, its fixed words, and the opt-out gate with its owner-role write                                                                                                                                                                                                                                                                                       |
| `src/billing/`          | Plans and entitlements, the meter, the allowance gate, the payments interface, the Stripe adapter and its webhook reader, the plan tools, and the Buying Pass's store, service, tool, wording, who may buy and its answer to the dealer channel (`pass-*.ts`)                                                                                                                                                           |
| `src/timers/`           | The timer pass (`sweep.ts`), the `still_looking` handler, the limits on unasked texts and the count of them (`unasked.ts`)                                                                                                                                                                                                                                                                                              |
| `src/account/`          | The website: sign-ups, sign-in links and sessions (`service.ts`, `signups.ts`), the pages, the typed phone number, the QR code, and the welcome gate (`welcome.ts`)                                                                                                                                                                                                                                                     |
| `src/approvals/`        | Approval links and the page the buyer taps                                                                                                                                                                                                                                                                                                                                                                              |
| `src/channels/`         | The interface for texting, the stand-in and the Linq adapter                                                                                                                                                                                                                                                                                                                                                            |
| `src/estimate/`         | The out-the-door estimate (`docs/estimate.md`): the estimator, Florida's table and the states with one fair rate, each figure with its source, the ZIP code to county table, the fee from a listing's fields, the card's line and the breakdown's words, the step from a stored row (`listing.ts`), the `out_the_door` tool, what the public calculator imports (`index.ts`), the seam's types and a stand-in for tests |
| `src/dealers/`          | The dealer channel's email (`docs/dealers.md`): the adapter interface, the SES adapter, the SNS check, the reader of SES mail, thread addresses, outgoing email, the stand-in, the written quote, no tools yet                                                                                                                                                                                                          |
| `src/secrets/`          | The vault that seals secrets, and the filter that removes card numbers and links from incoming text                                                                                                                                                                                                                                                                                                                     |
| `src/workflows/`        | The queue: the server's worker pool and its poll of the database (`pool.ts`), the ticker that schedules housekeeping (`ticker.ts`), the in-process queue of tests, the demo and the eval (`queue.ts`), and the Inngest adapter, which is not used at launch                                                                                                                                                             |
| `src/http/`             | The web server: the health check (`health.ts`), approval pages, the website's routes, the Linq and Stripe webhooks, development pages                                                                                                                                                                                                                                                                                   |
| `src/core/`             | Cleaning of outside names, ids and the clock                                                                                                                                                                                                                                                                                                                                                                            |
| `src/app.ts`            | Puts the pieces together, and starts and stops the server's background work. `src/stop.ts` is what a stop signal does                                                                                                                                                                                                                                                                                                   |
| `test/`                 | One file per rule or part. No services needed. `postgres.test.ts` runs only against a real server (`npm run test:postgres`)                                                                                                                                                                                                                                                                                             |
| `tools/local-postgres/` | A real PostgreSQL server for the tests on one machine, with a `package.json` of its own so that the app's install never downloads it                                                                                                                                                                                                                                                                                    |
| `scripts/demo.ts`       | The buyer journey on one machine                                                                                                                                                                                                                                                                                                                                                                                        |
| `scripts/eval.ts`       | The test conversations against the real model (`eval-lib.ts`, `eval-profiles.json`, and the scenarios in `eval-scenarios/`, one file for each part, read in the order of their names). The one script that can spend money                                                                                                                                                                                              |

## Rules

The rules that must keep holding, each with its tests, are in `AGENTS.md`. Read them before changing anything.

## Known limits

These are true of the design as it stands. Each is a decision to revisit, not a bug waiting to be found.

**Unasked texts and checks**

- **A held-back idle question waits a day.** A `still_looking` timer held by quiet hours or the cap is finished, and the next try at that step is planned a day after it, up to 14 tries.
- **A text an earlier try at a timer wrote down is sent as written,** even if the search changed in between.
- **A timer or alert event that fails three times is dropped with no text to the buyer.**
- **A check offers at most eight items.** Cars it found and did not offer wait as a backlog for the next check, until they expire.
- **A check reads at most 140 new cars,** in three pages. Past that the oldest are not read and one fixed line is logged. The check looks three hours back past its last run (`OVERLAP_MS`) for cars the provider shows late, but only inside this bound: on a search busy enough that 140 newer matches fill the pages, an older car shown late is not read, and after the next kept check it is out of the window.
- **Cars a search already holds come back for three hours of each check,** and count toward each page of 50, so a busy search can need one more page than with an hour, at the price of a listing search. When the day's listings budget runs out at one of a check's listing searches, the check keeps nothing and runs at its next time from where the last kept check stopped.
- **A shown car that vanishes from the provider with no status is told gone a day late:** at the check 24 hours after the first that missed it, on either plan.
- **An approved alert left unsent by a crash is sent by recovery** after only the opt-out and quiet hours are checked again, not whether its search is still active or its cars still stand.
- **The monthly allowance is counted when the gate is asked,** so an event first answered past the grace just before the month turns, and retried just after, reaches the model.
- **An alert's message is the model's own words.** Code replaces one that holds a figure, an amount in words or an address, and cannot tell whether a plain sentence states something the card does not. The alert run's rules forbid it, and the eval is where it is measured.
- **A text claimed for sending just before quiet hours can go out up to 55 seconds into them,** whether as one request or as the two of a refused picture: the opt-out and quiet hours are checked when the text is claimed, and the send's one time limit is 55 seconds.
- **An alert's message is written by the model before the text is sent,** so a message that mentions the photos would still go out if the pictures were then left out. The alert rules do not yet tell the model not to mention photos.
- **A car whose alert could not be confirmed is offered again by the next check,** so the buyer may hear about it twice.
- **Nothing cleans up a search stored as pending whose read-back never went out.** It stays in the database until the buyer ends it (the whole-message command `end my search` ends it too), and its cars expire as considered cars do. It is left out of `buyer_searches` in the model's note, though the failed read-back's words can still be listed under `texts_to_buyer_that_did_not_go_through` for a day. Saving it again stores a new search.
- **A run that learned a search's id while its read-back was on its way keeps that id for the rest of that run,** even if the read-back then fails.
- **Handed a dead search's id, `end_search` texts the fixed "stopped watching" line and `show_matches` can text its considered cars.** The model is no longer shown such an id.
- **After a read-back whose outcome is unknown, the buyer may have received the cards,** and a later save can show those cars again under the same numbers.
- **The buyer's clock is New York's until they save a search** whose ZIP code the lookup knows. A ZIP it does not know leaves the timezone as it was. Quiet hours and the daily cap are read on it.

**Listings**

- **Listing photos.** The provider's terms on texting a dealer's photo by its address are not settled. If they bar it, the fallback is the listing's link, which is not built.
- **A car whose dealer serves only `.webp` or `.avif` photos is shown without one,** or any photo whose address does not end in a type Linq lists (`src/channels/pictures.ts`), when none of its first five does. Of the 16 cars one live search stored on 2026-11-29, 5 had a `.webp` photo and 1 an `.avif`. When the dealer has at least `PHOTOS_MIN_FOR_REAL` photos, the card then ends with no line about photos at all, since "No photos from the dealer yet" would be untrue (`docs/listings.md`, "The card").
- **A car's page address is put in the buyer's text,** by `show_matches`, and so reaches the model through the message history. `car_details` gives it to the model as well.
- **Names from a listing are cleaned as any outside name is,** so a real name can lose a word: a word with a dot inside it, such as "J.Crew", reads as a link and is dropped. A bare numeric address such as "192.0.2.1/pay" has none of the marks the cleaner looks for and stays.

**The out-the-door estimate** (`docs/estimate.md`, "Known limits", has the full list)

- **It does not know the buyer's plate on a card,** so a card's range spans both cases of title and registration ($80 to $391). The buyer can narrow it only by asking, through `out_the_door`, and nothing stores what they said.
- **It leaves out a trade-in, rebates, financing costs and add-on products,** and is an estimate from public rates and typical fees, never a dealer's quote.
- **The county surtax is read from the buyer's ZIP code by land area,** from the Census Bureau's 2020 file, not from the buyer's address, so a ZIP code that crosses a county line gives a range, and one of post-office boxes the widest.
- **The Florida table must be read again every November,** when the Department of Revenue publishes the next year's county surtaxes. From 2028 the 2027 figures are used until it is.
- **The dealer's state and the dealer's fee fields have met only the stand-in.** A live dealer's state written other than as `FL` or `Florida` gives a Florida buyer the tax-only line.
- **The figures reach the model through the message history,** as every card's do. The tool's answer holds none, and the rule line keeps the model from typing one.

**Runs and actions**

- **An action that waits for a lock can be sent a moment past six hours.** The six hours are checked when the send is claimed.
- **An ordinary text whose outcome is unknown is disclosed to the buyer only if the next run mentions it.** It is not sent again; a run within a day is shown it among at most the five newest texts that did not go through.
- **Two deliveries for one buyer that arrive at the same moment are numbered in the order the router's lock took them,** which is not known to be the order the buyer sent them: a provider's two requests in flight carry no order of their own. Each takes its number only after the one before it has committed (`lockArrival` in `src/db/queries.ts`), so a run never sees a later event of the buyer's without the earlier ones. Proved with two connections on PostgreSQL 18.7 (`test/postgres.test.ts`). A dealer's email will need the same lock when the Buying Pass takes that kind of event in: it has no buyer until one is found from its thread. An earlier event that keeps failing holds the later ones back until it is given up on.
- **An event that is run again after many later messages may not have its own message in the window.**
- **A re-run of an event asks the model again.** Actions are keyed by their place in the run, so nothing is sent twice, but notes and tasks have no keys and can be written twice.
- **The fixed line for a run that said nothing can arrive after an answer.** If its send fails after it was recorded and the event is tried again and the model then answers, housekeeping still sends the recorded line. The line does not count against the run's three texts.
- **Notes and tasks record which kind of run wrote them, not where their content came from.**
- **`propose_payment` is off unless `PAY_ON_BEHALF=stand-in`, and production refuses that.** Every payment waits for the buyer's tap and then fails in fixed words. Its grounding shows only that the payee's words appeared in one of the buyer's last six messages, not who the payee is. Payee identity is to be redesigned before any real provider.
- **`update_card` reads a field and its value with a few plain checks, not a parser.** It still lets through a licence number written inside other words, and a bare date or number under a field name that says nothing about it.
- **What a model types in a reply of its own is held to its rules and not checked by code.** The rules let it answer a general question (how two models compare, what a trim adds, a model line's fuel economy) from what it knows, with a figure only as approximate and for a named version and years, and forbid it to type any figure of one particular car. Nothing checks either: a general figure can be wrong or out of date, and a reply could still state a listed car's price. Every figure on a card is written by code.
- **A reply's web addresses are read by the same reader as an alert's, and by more.** A reply keeps only the stored page address of one of the buyer's own cars and one plain email address, and every other word that reads as an address is replaced by `[link removed]` (`docs/listings.md`, rule 11). Beyond the alerts' reader, a reply's word is also read with its invisible characters taken out, and an IPv4 address counts, with or without a port or a path. The reader takes ordinary words with a dot in them for addresses, so "Node.js", or two sentences with no space after the full stop, are taken out too, and so is a version number written as four groups of digits. A stored address followed directly by sentence punctuation ("https://example.com/car." or "...car?") is kept with it, since a sentence that ends in the address is the ordinary case; some phones may take that last character into the link, which then names the same host with a slightly different path. The email exception lets an email address to any host through.
- **A model's plain text is sent as its reply when it never used the reply tool, unless the text opens with a brace.** That one shape is taken for a tool call gone astray (a real model sent one on 2026-11-28). In a run the buyer's text started, the fixed line for a run that said nothing goes instead, when one is owed. In a run a report from outside started, the try fails, the model is asked again, and after the last try the buyer gets the give-up notice, unless a text of that event already went out, in which case the event ends there. A try that fails this way has already written whatever notes or tasks it made, and the next try can write them again. Any other malformed plain text, such as the same thing inside a code fence, and anything malformed inside the reply tool's own text, would still reach the buyer. And a reply that really did begin with a brace would be dropped: the check reads the first character only.
- **A report from outside whose run ends with no answer at all is marked done with nothing told to the buyer.** Only a stray call is retried. An empty answer is not.

**The server: its queue, stopping, and its health check**

- **A job is a hint, and the database is the queue.** A text's run starts at once on the server that stored it. Anything that server did not start (it crashed, it was stopping, the run failed) is found by a look at the database every five seconds, on any server: a stored event after five seconds, a failed one after its ten-second cooldown, one whose run died after ten minutes without a renewed hold.
- **During a deploy two servers run for about a minute and a half.** Both poll, and the database's claim lets one run of an event exist at a time (`test/two-instances.test.ts`, on PGlite with one shared connection and on PostgreSQL 18.7 with a pool of connections for each server). A buyer's second text that reaches the other server while the first server is finishing their first can wait for a poll, up to about ten seconds. Both servers run housekeeping; each part of it claims what it works on, so nothing is done twice.
- **On a stop signal the server takes no new work, lets running work finish for `STOP_GRACE_SECONDS`, then lets go of what is left** by putting its events back to `received`, where another server's poll finds them. The run that was cut off counts as one of the event's three tries, as a crash does, so three stops that each catch the same event use it up: the buyer gets the fixed apology with no answer, and a timer's event is dropped with its timer raised and no outcome written. An event is not let go while a text of its buyer's is being sent: it is left to its claim, which goes stale in ten minutes, by which time the outbox's sweep has marked the text's outcome unknown, as after a crash. A housekeeping pass still running at the end of the grace is cut off as a crash would cut it (a check it had claimed and not yet asked about waits for its next time), and the stop's last line says so. A request that was being answered has the stop's own time and one second more; a webhook cut off before its event was stored is delivered again by its provider. The whole stop can take about four seconds more than the grace, so the host's own limit must be that much longer: with the default of 25 it fits Render's default of 30, and a longer grace needs Render's `maxShutdownDelaySeconds` raised to match.
- **The stop has been run with a stand-in for the signal, not a real one.** Windows cannot deliver SIGTERM to a Node process, so `test/stop.test.ts` sends it from an emitter. The handler on `process`, Render's SIGTERM and its timing, and a signed webhook arriving on a socket while the server stops have not been seen.
- **With `QUEUE=inngest`, which is not used at launch, the stop is not finished work.** It waits for the runs Inngest called in and lets go of the rest, and starts no poll and no housekeeping of its own; no test covers it. A job that reaches a stopping server ends normally without running, so Inngest takes it for done and the event waits for housekeeping's five-minute sweep.
- **`GET /health` says only whether this process reached its database within two seconds,** and is unhealthy from the moment a stop begins. It asks through the same pool of ten connections as everything else, so a pool that is full for two seconds reads as unhealthy. A query that has not come back keeps a new one from starting for ten seconds, so one dead connection reads as unhealthy that long. Render restarts an instance after a minute of that; a restart does not bring a database back. A healthy answer is kept for one second.
- **The visitor's address is read from the header `CLIENT_ADDRESS_HEADER` names, and on Render that is `true-client-ip`.** This rests on answers by Render's staff and one public test, read on 2026-11-29, not on Render's documentation, and has not been seen on a deployed server. `x-forwarded-for` is wrong there: its last entry is an address inside Render's network. When the header gives no public address the per-address limit on sign-ups is skipped and one line is logged; the limit on all sign-ups still holds.
- **Runs side by side can pass the day's listings budget by a few calls.** The desk reads the day's spending and then calls the provider, and `QUEUE_WORKERS` runs can read the same figure at once, so the cap can be passed by up to that many calls less one. Two servers during a deploy also pace their scheduled checks separately.
- **A failed event's ten-second wait is checked before the claim, not in it,** so two servers that look at the same moment can try it twice in a row. A plan change that was waiting on the payment provider when its run was cut off can still be written by the run that lost the event, when no newer ask has started. And an alert whose run was let go before it recorded its text is run again, which asks the model a second time for one check; the text's key is the event's, so one alert at most goes out.
- **The index for the queue's poll is made by an ordinary `CREATE INDEX`** in migration 0013, which holds writes to `events` while it builds. On a new database that is instant. An index added later to a large table would need building outside the migrations' transaction.
- **One process, one phone line.** Nothing here shares work across more than one Linq line (the launch plan reckons about 2,800 buyers to a line), and the pool's size is a setting, not something that grows by itself.

**The database**

- **What the run role may do in the end is asked of the server, on the machine the tests run on.** `test/db-rights.test.ts` holds `ambaron_app` to its direct grants on every table, to no membership in another role, to none of the rights that skip row security, and to nothing it can create. PUBLIC gives every role CONNECT and TEMPORARY on the database, so a run could make a temporary table of its own; nothing takes that away. A hosted provider's own default rights have not been asked about. Run against the hosted database's test branch, the same tests answer it for a new database on that server, not for the production database itself, whose own grants only a query against it can show.
- **The run role is checked again at every migration, not while the server runs.** `Database.migrate()` first makes the role if it is missing, gives the migrating user a membership that can `SET` it, and refuses a role with too many rights or one that is a member of another role (`src/db/run-role.ts`). A change made to the role on the server between two deploys is found at the next one. The step reads the role's own attributes and memberships and nothing else: a right handed to PUBLIC on a table or a column is caught by the tests and not at a deploy. A refusal is printed in its own fixed words, since the database's code is the same for all four.
- **PostgreSQL 16 or later.** The step before the migrations refuses an older server in fixed words. Versions 16 and 17 have not been run: the tests ran on PGlite (18.6) and on PostgreSQL 18.7.
- **Taking turns for one customer relies on database locks that only a real Postgres server exercises.** The everyday tests run on PGlite with one connection; `npm run test:postgres` runs the same tests, and `test/postgres.test.ts`, on a real server.
- **The run role is entered with `SET ROLE` on the owner's connection.** It guards against coding mistakes, not injected SQL. A hosted deployment should give runs their own login.
- **The run role belongs to the whole server, and one server is taken to have one owner.** Any other login that was made a member of `ambaron_app` with `SET` can enter it and name a customer for itself, and nothing here looks for such members. A second owner on the same server cannot migrate a database of its own unless the first owner grants it the role. Keep Ambaron's database on a server no other application's logins share.
- **`npm run db:migrate` must be run from one place at a time,** over a direct connection and not a pooler, and the user that runs it must be allowed to create the run role or to grant it. Two migrations of a new server at the same moment can both try to make the role; the tests take a lock of their own to keep theirs apart. The step that makes the role is not part of the migrations' transaction, so when a first migration then fails the role stays, made by the user that tried.
- **A database made from the migrations of before 2026-11-27,** a `PGLITE_DATA_DIR` folder included, must be deleted and made again.
- **A `Date` written straight into a `sql` fragment is written as text by the database handle** (`src/db/client.ts`), because Drizzle switches the postgres driver's own writer off. Where the server cannot tell a parameter's type from the query around it, such a query still fails on a real server and passes on PGlite: give the parameter a cast. A list of dates in one parameter is not covered, and nothing passes one.
- **No query has a time limit of its own.** A transaction left open on a buyer's row with `FOR UPDATE` (the settings page takes that lock for a moment) holds the router's next event for that buyer, and the buyer's further deliveries then wait behind it for the arrival lock, each on a connection of the pool. The arrival, phone and buyer locks share one 64-bit space of keys, so two different keys that hashed alike would wait for each other and nothing worse.
- **The order of a buyer's events rests on the sequence behind `events.arrival` handing out one number at a time** (`CACHE 1`, as the migration makes it; `test/router.test.ts` checks it), and on every writer of an event taking the arrival lock. Only the router writes events.
- **The test of row security reads the migrations' SQL text** (`test/architecture.test.ts`), so it does not see a table declared only in TypeScript with no migration, nor one made by an unquoted `CREATE TABLE` in hand-written SQL, and it does not notice a missing `GRANT SELECT` on a table whose policy is right. The rights in force are asked of a migrated database in `test/db-rights.test.ts`, for the tables it names.
- **The dealer channel has never met AWS** (`docs/dealers.md`, "Known limits"): no email sent, no stored mail read, no delivery signed by SNS checked, and the Message-ID a sent email is taken to go out under is stated on no AWS page. The SNS certificate's chain is not checked, and how long dealer threads, their emails and the raw mail in S3 are kept is not decided.

**Texting**

- **A webhook is answered once its event is stored, and the run follows.** The server's queue is a worker pool (`src/workflows/pool.ts`): `QUEUE_WORKERS` buyers side by side, one buyer's events always one at a time. So Linq is told a text arrived before anything has answered it, and a run that then fails is tried again from the database, not by Linq. The exception is a text from a number that has not signed up: its webhook waits while the one fixed answer is sent, for up to a minute. Only the in-process queue of tests, the demo and the eval still runs an event before it answers.
- **Some incoming messages are acknowledged and not acted on:** a group thread, a sender that is not a phone number, another line, nothing in it, or a message Linq recovered more than 15 minutes late.
- **A text Linq took and later reported as not delivered stays recorded as sent,** with the report beside it (`actions.undelivered_at`). Nothing is sent when the report arrives: a run within a day is shown it, and no sign-in link goes out while it is the buyer's last ordinary text.
- **After STOP, Linq may refuse every send to that number,** and the opt-out's own confirmation may not arrive. The refusal is recorded as a failed send.
- **A text whose pictures Linq refuses can go out as its words alone,** when the words alone pass the same checks as the first request and the send's time limit has not passed, and nothing in the words says the photos were left out: a card that had one lacks the no-photos line. Only when Linq takes that second request is the action recorded as sent with a note of the refusal's status and code, and one line logged. Which picture Linq refused is not known: the whole text goes without pictures. This second request has met Linq once, on 2026-11-29 at 03:24 UTC, when Linq took a refused text's words alone and delivered them.
- **The two development routes, `/dev/text` and `/dev/outside-report`, take the fields they need from a request's body and ignore any `type` it carries,** so a body that names another kind of event is read as a text or a report. Neither exists in production, and `/dev/text` only with the texting stand-in.
- **If the development server is put behind a tunnel,** `/dev/outside-report` and `/dev/outbox` are reachable through it as well. Tunnel only `/webhooks/linq`.
- **A crash after Linq shared the contact card and before the database recorded it** leaves the share as unknown and the line after it unrecorded, so the buyer has the card with no line. An unknown share is never tried again. An older limit, noticed in review on 2026-11-28 and not caused by the welcome.
- **A welcome still being sent when its event is tried again** fails that try, and counts towards the event's three. If housekeeping has not settled the send by the third try, the event is given up on with the fixed apology, after the welcome may have reached the buyer.
- **A reply that a housekeeping sweep is still sending when the run ends** can be recorded as sent after the runner's one check for the contact card, so the card waits for a later reply.
- **When code's welcome was refused, each retry of the event asks the model again,** and a tool that needs a text of ours first can answer "reply first" more than once before the run's limits end it.

**The website**

- **The sign-up email is unverified and is not an identity.** Anyone can type anyone's address.
- **A session can end up to five minutes before fourteen days without use,** because its last use is written at most every five minutes.
- **`/signup` and `/signin` carry no token of their own, on purpose,** and a browser that sends neither `Sec-Fetch-Site` nor a usable `Origin` is let through.
- **A sign-in link is still sent after a sign-in text was reported as not delivered,** and **a link can be texted just after it ran out** when the database is slow between the check and the send.
- **A card share that was recorded is sent after a restart even if `CONTACT_CARD` was switched off in between.**
- **The filters for pasted links are narrow.** `/a/` and 20 or more address-safe characters is taken for an approval link in any address; a sign-in link with a letter or digit straight after its token is not removed.
- **A sign-up code is taken out of a stored text only where it stands as a word of its own,** and what is stored can show a customer whether a code-shaped word they sent is a real code. A code works once, for a day, and gives only an unverified email on a card. Up to twenty code-shaped words in one text are each looked up in turn.

**The Buying Pass**

- **The limits of the pass's purchase are in `docs/pass.md`, "Known limits".** Among them: the checkout takes cards only, by a Stripe parameter that has not met Stripe; a second checkout paid while a pass is live is left for the pass's refunds, which are not built; and the pass's dates are on the database's clock, so the eval and the demo, whose clock is moved, count a pass from the real date.

**The eval**

- **Who wrote an opening's text is worked out by comparing it with what the model wrote,** so a model that echoed code's welcome word for word would be labelled wrongly.
- **A charged request that failed before the app stored its usage** is in the cost and the call count, and not in the token totals.

## Settings

See `.env.example`. With no settings, everything runs locally with stand-ins and a scripted model. The groups:

- **The server and the website:** `AMBARON_ENV`, `PORT`, `PUBLIC_BASE_URL`, `CLIENT_ADDRESS_HEADER`, `SIGNUP_REQUIRED`, `CONTACT_CARD`.
- **The database and the vault:** `DATABASE_URL`, `PGLITE_DATA_DIR`, `AMBARON_VAULT_KEY`.
- **The models:** `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `MODEL_TALK`, `MODEL_ACT`, `MODEL_OUTSIDE`, `MODEL_ALERTS`, `MODEL_DEALER`, each with an `_EFFORT`, and `MODEL_MAX_OUTPUT_TOKENS`. An effort the model does not take, and the names these settings had before 2026-11-15, are refused at start.
- **Texting:** `LINQ_API_KEY`, `LINQ_WEBHOOK_SECRET`, `LINQ_FROM_NUMBER`, `LINQ_BASE_URL`. All three or none.
- **Listings:** `LISTINGS`, `VISOR_API_KEY`, `VISOR_BASE_URL`, `LISTINGS_DAILY_BUDGET_CENTS`, `PHOTOS_MIN_FOR_REAL`.
- **Searches and checks:** `CHECK_TIMES_FREE`, `CHECK_TIMES_PLUS`, `SEARCHES_MAX_FREE`, `SEARCHES_MAX_PLUS`, `IDLE_ASK_DAYS`, `IDLE_PAUSE_DAYS`, `PRICE_DROP_MIN_DOLLARS`, `PRICE_DROP_MIN_PERCENT`.
- **Unasked texts:** `QUIET_HOURS_START`, `QUIET_HOURS_END`, `UNASKED_TEXTS_PER_DAY`.
- **Plans and payments:** `PAYMENTS`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PLUS`, `TEXTS_PER_MONTH_FREE`, `TEXTS_PER_MONTH_PLUS`, `TEXTS_GRACE_FREE`, `TEXTS_GRACE_PLUS`. The three Stripe settings together, and exactly when `PAYMENTS` is `stripe`.
- **The queue and stopping:** `QUEUE`, `QUEUE_WORKERS`, `STOP_GRACE_SECONDS`, and for Inngest, which is not used at launch, `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`.
- **Others:** `APPROVAL_TTL_MINUTES`, and `PAY_ON_BEHALF` (the stand-in payment tool).
- **The dealer channel:** `DEALER_EMAIL`, `off` unless set (and valid in production), `ses`, or `stand-in`, which production refuses; with `ses`, `DEALER_EMAIL_DOMAIN` and the `SES_` settings (`docs/dealers.md`, "Settings" and "Setting up Amazon SES"). `DEALER_EMAIL_FROM_NAME` is the display name.

The rest of phase 1 adds its settings in a section of its own, one for each part, at the end of `src/config.ts` and of `.env.example`.

The server and `npm run db:migrate` read `.env` from this folder at start; a setting already in the environment wins. A problem with a setting is reported in fixed words that name it and never print its value. Production refuses to start without `DATABASE_URL`, `AMBARON_VAULT_KEY`, `OPENAI_API_KEY`, an `https` `PUBLIC_BASE_URL`, `CLIENT_ADDRESS_HEADER` and a real texting provider, with any stand-in, with `SIGNUP_REQUIRED` off, or with `PAY_ON_BEHALF` on.

## Texting through Linq

`src/channels/linq.ts`, written from Linq's Partner API v3 documentation. It met the live service in part, three times. On 2026-11-15, before the fork, two texts came in through the relay of Linq's command-line tool and one reply went out. On 2026-11-28, through this code, one text from a real phone came in through the relay of the command-line tool, version 2.7.0, which signs with the Standard Webhooks headers and a secret for its session; the delivery was verified and read in the 2026-02-03 layout, the router claimed the live sign-up code it carried, and code's fixed welcome went out through `POST /v3/chats` and was accepted. On 2026-11-29, through this code, plain texts and texts with a link in a chat already open were delivered to one real phone, and at 02:07 UTC one text as ordered parts with pictures by address (three cards, each a photo then its words) was refused whole: HTTP 400, Linq code 1005. The buyer got no cards and the search was left unsaved. At 03:24 UTC Linq refused a text with two pictures, both at addresses ending in `.jpg`, in the same way (HTTP 400, Linq code 1005), and the adapter's second request with the text's words alone was taken by Linq and delivered: the second request has met the live service, once. No text with a picture has yet been delivered by this code. The cause of the refusals is open: a `.webp` ending is not the whole of it. One of the two photos' hosts was seen, when asked from this machine, to serve a WebP file at its `.jpg` address to an asker that says it accepts WebP; whether that is why Linq refused is not proven. Linq's own words for a refusal are not kept. A delivery signed by Linq's own servers, `message.failed`, a retry by Linq and the contact card's share have not been run by this code.

- **Sending.** One `POST /v3/chats` with the action's key as the idempotency key, and never retried after an unknown outcome. A text that carries cars is sent as ordered parts: each car's photo, then its words. A photo is chosen and sent only when its address ends in a type Linq lists for a picture by address (`src/channels/pictures.ts`). `failed` only when Linq itself refused, by a status and code pair its documentation gives; everything else is `unknown` and not sent again, an answer that both refuses and names a message among it. The one second request: when Linq refused a text that had a picture with 1004, 1005, 5004, 5005, 5006 or 5007, the text's words alone go once more under the key with `:without-pictures`, but only when the words alone pass the same checks as the first request and the send's time limit has not passed; otherwise the first refusal stands and the text is `failed`. The action is recorded as `sent` with a note of the refusal only when Linq took that second request; a refusal of it is `failed` and any other answer `unknown` (AGENTS.md, rule 3).
- **Receiving.** Register `<PUBLIC_BASE_URL>/webhooks/linq?version=2026-02-03`, subscribed to `message.received` and `message.failed`. The signing secret Linq returns is `LINQ_WEBHOOK_SECRET`. The route refuses a body over 1 MB, checks the signature over the exact bytes received, and only then reads the body. The event is stored under Linq's id for the message, so a repeat is dropped.
- **Posing as a customer.** `/dev/text` is not there when Linq is connected.

## Paying through Stripe

`src/billing/stripe.ts`, written from Stripe's API reference as read from memory on 2026-11-27 (`docs/billing.md` is the contract). It met Stripe in test mode, in part, between 01:16 and 01:32 UTC on 2026-11-29, through this code with a test secret key and texting through Linq to one real phone: a buyer's text asking for Plus made a customer and a checkout in subscription mode, the buyer paid on Stripe's page with Stripe's published test card, deliveries forwarded by Stripe's command-line tool were verified, the plan was read from Stripe and changed to Plus with one fixed text, and `manage plan` made a portal page whose link went out. A first request was refused, because the price was in another test environment of the account than the key. A delivery signed by Stripe's own servers, a subscription ending, a failed or asynchronous payment, a repeat of the same delivery and live mode have not been run, and whether the buyer could cancel or change a card on the portal page was not checked (`docs/billing.md`, "What has met Stripe").

- **One test environment.** The Plus price, the secret key and the listener must all be in the same test environment of the Stripe account. A price made in another one is answered with "Stripe refused the request".
- **Receiving on one machine.** Run `stripe listen --all-snapshot --forward-to localhost:3000/webhooks/stripe`, with the configured `PORT` in place of 3000 when it is set to another, and set `STRIPE_WEBHOOK_SECRET` to that listener's signing secret. Stripe's command-line tool, version 1.55.15, refuses `stripe listen --forward-to` without one of `--events`, `--all-snapshot` or `--all-thin`.

## Running the tests on a real Postgres server

```
npm ci --prefix tools/local-postgres   # once: PostgreSQL's own binaries, about 115 MB, under that folder only
npm run test:postgres                  # the whole suite
npm run test:postgres -- npx --no -- vitest run test/postgres.test.ts
```

`tools/local-postgres/run.mjs` starts PostgreSQL 18.7 from the `embedded-postgres` package on `127.0.0.1`, on a free port that is never 5432 or 3000, with its files in a temporary folder. It gives the command `TEST_DATABASE_URL` for a login that is not a superuser and has CREATEDB and CREATEROLE, which is what a hosted database's owner has, and stops and deletes the server when the command ends. Nothing is installed on the machine and no service is left behind. On Windows the script ends the server's whole process tree, and it ends itself within five seconds of its command whatever is left: before 2026-11-29 a run could print its result and then never exit, because one of PostgreSQL 18's I/O workers outlived the server and held the script open. If that is ever seen again, the suite's printed result stands; end the `postgres.exe --forkchild` process whose path is under this folder's `node_modules` and the script exits. The folder has a `package.json` and a lockfile of its own, so `npm ci` for the app, and a host's build, never download a database server.

Each test file that uses a database makes one of its own on the server, migrates it and drops it (a few tests always use the in-process one, because they make roles by hand), and `test/postgres.test.ts` runs as well: what only several connections can show (two transactions for one buyer taking turns, one worker of several claiming an event, a buyer's events numbered in the order they commit) and what the postgres driver does differently from PGlite.

To run them against any other server, a hosted database's test branch included:

```
TEST_DATABASE_URL=postgres://user:password@host:5432/postgres npx --no -- vitest run
```

The address must be a direct connection, not a pooler: the tests create and drop databases and hold a lock for a whole session. Its user needs CREATEDB and CREATEROLE and should not be a superuser, since a superuser hides what a hosted server shows. The tests' files run side by side and each opens a pool of its own, so on a server with about a hundred connections add `--maxWorkers=4`.

What has run: on 2026-11-29 the whole suite passed this way on PostgreSQL 18.7 on Windows, as a login that is not a superuser (1,467 tests in 53 files). The first run that day found two faults the in-process database hides, both fixed: the migrations could not make the run role as anyone but a superuser, and a `Date` written straight into a query failed on the postgres driver (121 tests). It passed again the same evening once the Buying Pass's payment and the dealer channel were merged, their migrations, triggers and CHECKs among them, with nothing to fix (1,643 tests in 63 files). No hosted Postgres, pooler or TLS connection has been tried, and PostgreSQL 16 and 17 have not been run.

## Running Inngest locally

```
npx inngest-cli@latest dev -u http://127.0.0.1:3000/api/inngest
QUEUE=inngest npm run dev
```

`src/workflows/inngest.ts` declares `process-event` (one at a time per customer, two retries) and `housekeeping` (each minute). It was run on the local dev server on 2026-11-14: one run per event, no overlap within a customer, three tries then the give-up text, and the cron each minute. The runner's own ordering of a customer's events, added on 2026-11-15, has not been run there, and Inngest's cloud has not been tried. Production refuses to start if one of the SDK's settings that move where events go is set.

## The eval

`npm run eval` sends about thirty made-up car-buyer conversations through the whole app, once for each profile of model settings in `scripts/eval-profiles.json`, and writes what happened for a person to read side by side. Only the model is real: the database is in memory, and texting, listings and payments are stand-ins. Nothing scores the answers.

```
npm run eval -- --dry-run
EVAL_ALLOW_SPEND=yes npm run eval -- --budget 4 --max-calls 600
```

A dry run uses a scripted model and costs nothing. A real run does not start without `EVAL_ALLOW_SPEND=yes`, a `--budget` in dollars of at most $10, a `--max-calls` and `OPENAI_API_KEY`. Every request goes through one meter (`scripts/eval-lib.ts`) that prices calls from the API's own counts and stops before the next call's worst case could pass the budget. Results go under `eval-results/`, which git ignores. A real run sends the made-up conversations, the rules and the tool descriptions to OpenAI. Model tests stay under $10 of API spend in all. The other options are listed in `scripts/eval-lib.ts`.

## What is not built or not yet run

- **Met a live service on 2026-11-28, through this code, on one machine with a local PGlite database:** the Visor adapter (`src/listings/visor.ts`: listing searches, the two listing searches of each of four scheduled checks, and three price-statistics calls; `docs/listings.md`, "What has met the live service"); the alert, once (the fourth check found six new cars and raised one event, the alert run on `gpt-6.1-terra` chose two of them with `send_alert`, and the text went to the stand-in texting provider, not to a phone); the OpenAI client (`src/agent/models/openai.ts`: six eval runs, one live conversation and one alert run, with the way optional arguments are declared and the layout of a request); and the Linq adapter in part (one text in through the relay of Linq's command-line tool, and code's welcome out).
- **Met Stripe in test mode on 2026-11-29,** between 01:16 and 01:32 UTC (the evening of 28 November in Miami), through this code, on one machine with a local PGlite database: the Stripe adapter and its webhook in part (`src/billing/stripe.ts`; "Paying through Stripe" above).
- **Met Linq on 2026-11-29,** through this code, the same evening: plain texts and texts with a link in a chat already open were delivered, one text as ordered parts with pictures by address was refused whole (HTTP 400, Linq code 1005), and a later text with two pictures at `.jpg` addresses was refused the same way and went out as its words alone through the adapter's second request ("Texting through Linq" above). No text with a picture has yet been delivered by this code, and the cause of the refusals is open.
- **Never run against a live service:** the Buying Pass's calls to Stripe (a one-time checkout with promotion codes, expiring a checkout, reading one checkout's state and its promotion code, and reading a pass's delivery), Stripe in live mode, a delivery signed by Stripe's own servers, a subscription ending, a failed or asynchronous payment through Stripe, a text with a picture delivered through Linq, the contact card's share, a delivery signed by Linq's own servers, a later page of Visor's answers or any error answer from it, an answer from OpenAI cut off by `MODEL_MAX_OUTPUT_TOKENS` or any error answer from it, and Inngest's cloud. Not seen on live data: a price drop, a gone car, an alert with a photo, and a card with a photo delivered (the first three built from live listings, on 2026-11-29, were refused by Linq).
- **Met a live service in part, before the fork:** the Linq adapter on 2026-11-15, and the OpenAI client on 2026-11-14 and 2026-11-15 (238 calls on the earlier product's tools).
- **A throwaway probe on 2026-11-27,** not this code's adapters, sent one text with a photo part through Linq and made a handful of read-only calls to the listings provider (`docs/listings.md`, "What the probe showed").
- **The rules and tools added since the fork met a real model on 2026-11-28,** in the eval and one live conversation. No answer asked for a tool that acts, so `MODEL_ACT` has answered no live step.
- **The migrations as they are now** have run on PGlite and, on 2026-11-29, on a PostgreSQL 18.7 server on one machine as a login that is not a superuser. No hosted Postgres has run them.
- **Not built:** the Buying Pass's end and its refunds, dealer quotes and negotiation, the public out-the-door calculator page (the estimate itself, on every card and through `out_the_door`, is built), the Plus checks for listing red flags and dealer fees, comparisons as a Plus-only feature, a launch limited to Florida, email to the buyer (the dealer channel's email is built and has never met AWS, and no tool writes to a dealer yet), deployment, a verified email, per-buyer quiet hours or timezone, a real payment for the buyer, standing permissions, a page for the buyer's searches, deleting the buyer's data from the website, and a privacy policy and terms.
