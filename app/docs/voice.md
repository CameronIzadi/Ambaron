# The voice engine

How Ambaron calls a dealer or a repair shop: the engine every call goes through (`src/voice/engine.ts`), the shop-call port step 4 asks for (`src/voice/shop-caller.ts`), the call to a dealer for a Buying Pass (`src/reaching/first-call.ts`), the provider's adapter and webhook reader, and the stand-in. The port to the provider is `src/voice/provider.ts`. The research behind the provider's fields is `output/research/retell-adapter.md` (not committed), read on Retell's own pages on 2026-12-08; the research behind the engine's rules is in the pull request's report (step 3), with its sources and dates. Nothing of it has met a live service.

## The engine

A call is a row of `voice_calls`, which only the owner writes (the run role may read a customer's calls), recorded once before it is placed and placed once, as an outgoing action is (AGENTS.md, rule 3).

1. **Recorded once, by its key** (`VoiceEngine.record`): the caller's key (the port's `callId`, or `dealerCallKey` for a pass's call) is unique, and a second record with it answers what the first did. The line type is asked of the lookup before the transaction, never inside one; then, under the customer's lock and the number's, the rules below are asked, and the call is stored `approved` (the shop-call port: the customer approved it in step 4's flow), `awaiting_approval` (a pass's call: the buyer's YES moves it) or `refused` with its reason. A refusal is stored too, so the same key answers the same.
2. **Who is never called, for every customer at once:**
   - a number or a business on the do-not-call list (`phone_suppressions`, channel `call`);
   - a mobile, and any number the lookup cannot place (FCC 24-17: an artificial-voice call to a mobile needs the called party's prior express consent, which a business's listed number does not give); a VoIP number only with `VOICE_CALL_VOIP=on`;
   - a call outside its window (`notBefore` to `notAfter`).
3. **The caps,** counted over the last 24 hours from the calls that may go or went (`approved`, `placing`, `placed`, `unknown`, `ended`): `VOICE_CALLS_PER_BUSINESS_PER_DAY` that reached the business or are on their way (5), `VOICE_UNREACHED_PER_BUSINESS_PER_DAY` that reached no one (10: no answer, busy, voicemail, failed), both counted by the business and by the number; `VOICE_CALLS_PER_CUSTOMER_PER_DAY` for the customer; and `VOICE_DAILY_SPEND_CENTS` for all calls, a call still on its way counted at its longest (`VOICE_MAX_CALL_SECONDS` at a ceiling of 15 cents a minute, `CENTS_PER_MINUTE_CEILING`), so the cap never undercounts.
4. **The line type is kept for 90 days** (`phone_lines`, `LINE_LOOKUP_KEEP_DAYS`) and asked again after that. With `LINE_LOOKUP=off` or `VOICE=off`, every call is refused `not_configured`.
5. **The customer's YES** (`approve`, in the reach-ask gate's owner transaction) asks the do-not-call list, the window and the caps again; a NO or a lapsed question withdraws the call (`withdraw`: failed, never placed).
6. **Placed once** (`place`): one owner transaction claims an approved call as `placing` after asking every rule again and the business day (`VOICE_CALL_START_HOUR` to `VOICE_CALL_END_HOUR` on `America/New_York`, `CALL_TIME_ZONE`); a call before its window or outside the business day stays `approved` for housekeeping; then one request outside the transaction. The answer: `placed` with the provider's id; `failed` on a definite refusal; `unknown` on anything else, and an unknown call is never placed again.
7. **Reports** (`report`, from Retell's verified webhook, or the stand-in's `drain`) are matched by the call's key, else by the provider and its call id, under `FOR UPDATE`, and set the outcome once (`outcomeOf`). `asked_not_to_call` and `refused_ai` put the number and the business on the do-not-call list for every customer; `wrong_number` the number alone.
8. **Handed on once** (`deliver`, after the outcome is committed): `outcome_delivered_at` marks it (migration 0078, which also holds that only a call with an outcome is marked). A hand-off that throws is tried again by housekeeping, so `deliver` is idempotent by call.
9. **Housekeeping** (`housekeeping`, in the dealer list's pass in `src/app.ts`): places calls now due, settles a call still `unknown` two hours after it was placed as failed (`UNKNOWN_CALL_SETTLE_HOURS`) and hands that on, and hands on every outcome not yet handed. With `VOICE=stand-in` it first drains the simulator's reports.

## The shop-call port

`VoiceShopCaller` implements `ShopCaller` exactly as the two briefs wrote it, without importing `src/shops/`. `place` checks the call's key and the job (at most 200 characters, `SHOP_JOB_MAX_CHARS`), refuses an invalid window as `outside_window`, and refuses `not_configured` when the engine is off, the shop has no name (`shopNameOf`, step 4's) or there is no callback number; otherwise it records the call approved and places it at once when it is new. The brief's opening says "on behalf of {first name}" only when the customer gave one (`firstNameOnly` keeps the first word); the opening always says the call is transcribed and is from an AI, not the customer. An outcome reaches step 4 through `shopResultsDelivery(results)` and `shopOutcome`, which reports a `confirmed` outcome (for `confirm_open`) as `quoted` with no amount, because the port has no outcome for it.

**At the merge the lead wires it:** step 4's `ShopCallResults` and `shopNameOf` into a `VoiceShopCaller` built on the app's `voiceEngine`, and the engine's `deliver` (in `src/app.ts`, which today hands on dealers' calls only) to `shopResultsDelivery` for `partyKind` "shop".

## A call for the pass

`call_dealer` (`src/reaching/tools.ts`; trust `customer`, not `acts`, ending the run) takes one thread id. `DealerCalls.offer` (`src/reaching/first-call.ts`) records nothing unless, under the buyer's lock and the dealer's with the run's claim renewed: the thread is the buyer's own open dealer thread of their pass; the pass allows outreach now; the dealer has not said no; no accepted quote locks the pass; Ambaron's first email in the thread has gone (`email.send`, sent); no other question waits for the buyer (a reach ask or a reply ask); the dealer publishes a sales number not on the do-not-call list (`callablePhone`); and the thread's car is stored. Then the engine records the call `awaiting_approval` (the lookup and the caps), and under the locks again code records its fixed question and the ask. The buyer's whole-message YES to that question, directly after it and within `REACH_APPROVAL_HOURS`, approves and places it (`reachAskGate`); a YES outside the business day is answered once (`CALL_ANSWERS.later`) and housekeeping places the call when the dealer opens.

What the call says and asks is code's (`dealerCallWords`): the opening for "a car buyer", with no name; the car, its VIN and stock number; the buyer's ZIP and that they are ready to buy; that Ambaron emailed the sales team (and, with `DESK_LINK=on`, that the email has a link to type the price); that Ambaron cannot agree a price on the phone or give out the buyer's name or number; and two questions: is the car still for sale, and will they send the itemized out-the-door price in writing. The outcome reaches the buyer as code's news through the news desk, once a call, in words written from the call's stored row (`docs/dealers.md`, "News of a dealer's text or call"). Nothing the dealer said reaches the buyer but which of those it was.

## Settings

`VOICE` (`off`, `stand-in`, `retell`), `RETELL_API_KEY`, `RETELL_AGENT_ID`, `RETELL_FROM_NUMBER` (together, with `VOICE=retell`), `VOICE_CALLBACK_NUMBER`, `LINE_LOOKUP` (`off`, `stand-in`, `telnyx`), `VOICE_CALL_VOIP`, `VOICE_CALLS_PER_BUSINESS_PER_DAY` (5), `VOICE_UNREACHED_PER_BUSINESS_PER_DAY` (10), `VOICE_CALLS_PER_CUSTOMER_PER_DAY` (5), `VOICE_DAILY_SPEND_CENTS` (2000), `VOICE_MAX_CALL_SECONDS` (600), `VOICE_CALL_START_HOUR` (9) and `VOICE_CALL_END_HOUR` (17), and `REACH_APPROVAL_HOURS`. `call_dealer` is offered always and answers "calls to dealers are off" unless `VOICE` and `LINE_LOOKUP` are on and `VOICE_CALLBACK_NUMBER` is set.

## Every sentence a business or a buyer hears or reads

All in `src/voice/wording.ts` (`callOpening`, `CALL_CLOSING`, `shopCallWords`, `dealerCallWords`, `callQuestion`; the news of a call is `DEALER_CALL_NEWS` in `src/dealers/news-wording.ts`) and `src/reaching/wording.ts` (`CALL_ANSWERS`), with the refusals the model is told in `FIRST_CALL_REFUSED`. Cameron has not read them.

## The provider: Retell

`VOICE=retell` places calls through Retell (`RetellCalls`, `src/voice/retell.ts`) and reads its webhook (`RetellReports`, `src/voice/retell-inbound.ts`). `VOICE=stand-in` uses the simulated shop and dealer below. Nothing of either has met Retell.

### What is sent

One `POST https://api.retellai.com/v2/create-phone-call` for each call, with `Authorization: Bearer RETELL_API_KEY`, and never a second after any outcome (AGENTS.md, rule 3). The body:

- `from_number`: `RETELL_FROM_NUMBER`. `to_number`: the business's number, a US number in E.164 (Retell's own numbers call the US only).
- `override_agent_id`: `RETELL_AGENT_ID`, the one agent set up as below.
- `idempotency_key`: our call key (5 to 200 of `[A-Za-z0-9_-]`; Retell takes 5 to 255 of the same). Retell's page: "Retell retains the successful creation response for one hour (as of October 2026)", for the same API key and the same two numbers, even if other fields changed.
- `metadata`: `{ "callKey": <the key> }`, so every report names our call even before `place` has answered.
- `retell_llm_dynamic_variables`: every field of the `CallBrief`, as text (Retell's variables are strings only): `opening`, `business_name`, `purpose`, `may_share` (one line each), `questions` (numbered `1. `, one a line), `closing`, `voicemail` (empty when there is none) and `callback_number`.
- `agent_override.agent.max_call_duration_ms`: the call's `maxSeconds` times 1,000. Retell allows 60,000 to 7,200,000.
- `agent_override.retell_llm`: `{ start_speaker: "agent", begin_message: <the opening> }`, so Retell itself says the opening word for word when the call is answered, before the model is asked anything (Create Phone Call's page, read 2026-12-08: `begin_message` is the "First utterance said by the agent in the call"). It applies only to an agent on Retell's own LLM; a conversation flow's override lists no `begin_message` (below, "The agent's set-up").
- `honor_internal_dnc: true`: a number Retell's own stop detection marked is refused with a 400 even if our list missed it. Our own do-not-call list stays the rule.

Refused before anything is sent, as a `DefiniteFailure` in fixed words: a key not in our shape, a number or callback number that is not a US number in E.164, a callback number that is the number we call from (47 CFR 64.1200(b)(2)), a call to our own number, a longest call outside Retell's bounds or not whole, an empty opening, name, purpose, closing, question or line to share, no questions, a brief over 16,000 characters, and words that hold `{{` (Retell would fill it from another variable).

### What its answer means

| Answer                                                                  | Read as                                                                                                                             |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 2xx with `call_id` of 1 to 200 of `[A-Za-z0-9_-]`                       | placed; the id is the provider's call id                                                                                            |
| 2xx without one, or with `status: "error"` beside it                    | unknown: probably placed and cannot be matched                                                                                      |
| 401, 402, 403 with Retell's error body (`status: "error"`, a `message`) | `DefiniteFailure`, `provider_refused`, `accountRefused` (credentials, payment, permissions: the owner's to fix)                     |
| any other 4xx but 408 and 429, with Retell's error body                 | `DefiniteFailure`, `provider_refused` (400 also when Retell's own list marks the number; 409 during a new number's two-minute hold) |
| 408, 429, 5xx, a 4xx without Retell's error body, a redirect            | unknown                                                                                                                             |
| a failure on the way, or no answer in 55 seconds                        | unknown, and the request is aborted                                                                                                 |

No error carries the key, a number, the brief's words or anything Retell wrote: only fixed words and the HTTP status.

### What is read from the webhook

Retell posts `{ event, call }`. The route reads the body as bytes (`arrayBuffer`), as the Stripe, Linq and SNS routes read theirs, refuses one over 1 MB (`CALL_REPORT_MAX_BODY_BYTES`) by the bytes it read as well as by its header, and decodes it as UTF-8 only after the signature passed: a byte-order mark or a byte that is not UTF-8 is checked as it came, never as a decoding changed it, and a body that opens with a mark is then not JSON and is refused. The signature is checked over the raw bytes before anything is parsed, as Retell's SDK checks it (`retell-sdk` 6.2.27, `lib/webhook_auth.js`): the header `X-Retell-Signature` is `v=<milliseconds>,d=<64 hex characters>`, and `d` is HMAC-SHA256, keyed by the API key that carries Retell's webhook badge (the same `RETELL_API_KEY`), over the raw body followed by the timestamp's digits. A time more than 5 minutes from ours, either way, a digest that is not 64 hex characters, or a time over 16 digits, is refused. A refused, unparsable or unknown delivery reads as undefined and nothing of it is kept.

| Event           | Report                                                                                                                                                                                                               |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `call_started`  | stage `started`, connected, nothing else known                                                                                                                                                                       |
| `call_ended`    | stage `ended`, `ending` and `connected` by the reason table, `durationSeconds` (`duration_ms` / 1,000, rounded up), `costCents` (`call_cost.combined_cost`, which Retell gives in cents, rounded up), `transcriptId` |
| `call_analyzed` | as `call_ended`, with `analysis`                                                                                                                                                                                     |
| anything else   | undefined                                                                                                                                                                                                            |

- `callKey` is `metadata.callKey` when it is in our key's shape, else null.
- `transcriptId` is Retell's `call_id`: Retell has no separate transcript id, and the transcript is read with the call.
- A call that does not connect sends no `call_started` (Retell's webhook page); it still sends `call_ended` and `call_analyzed`.
- Retell retries a delivery up to 3 times and sends events "in order, but is not blocking": a report can repeat or come late, and the caller applies it by the call's own state.

### The analysis

`analysis` is read only from `call_analyzed`, from `call.call_analysis.custom_analysis_data`, whole or not at all:

- `refused_ai`, `asked_not_to_call`, `wrong_number`, `closed` must be booleans, and `summary` a string (cut to 2,000 characters).
- `quoted_cents` (a whole number from 0 to 1,000,000,000), `booked_for` (ISO 8601 with a time and an offset), `car_available` and `written_quote_agreed` (booleans) may be absent or null, and are null then; an empty `booked_for` is not said too.
- Any value of the wrong type makes the whole `analysis` null. Retell fills no custom field for a call that did not connect, so its analysis is null.

### The reason table

Every `disconnection_reason` in Retell's Get Call enum (39 values, read 2026-12-08). A reason not here is `provider_error`, connected by the call's own record.

| Reason                                                                                                                                                                                                                                              | Ending                                                               | Connected                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `user_hangup`, `agent_hangup`, `user_requested_callback`, `inactivity`, `max_duration_reached`                                                                                                                                                      | `answered`                                                           | yes                                                                   |
| `user_requested_dnc`                                                                                                                                                                                                                                | `asked_not_to_call`                                                  | yes                                                                   |
| `voicemail_reached`                                                                                                                                                                                                                                 | `voicemail`                                                          | yes                                                                   |
| `ivr_reached`                                                                                                                                                                                                                                       | `phone_menu`                                                         | yes                                                                   |
| `call_transfer`, `transfer_bridged`, `transfer_cancelled`, `call_take_over`                                                                                                                                                                         | `provider_error` (our agent transfers nothing and nobody takes over) | yes                                                                   |
| `dial_busy`                                                                                                                                                                                                                                         | `busy`                                                               | no                                                                    |
| `dial_no_answer`, `user_declined`                                                                                                                                                                                                                   | `no_answer`                                                          | no                                                                    |
| `dial_failed`, `invalid_destination`, `marked_as_spam`, `network_blocked`                                                                                                                                                                           | `failed`                                                             | no                                                                    |
| `telephony_provider_permission_denied`, `telephony_provider_unavailable`, `sip_routing_error`, `no_concurrency_fallback`                                                                                                                            | `provider_error`                                                     | no                                                                    |
| `concurrency_limit_reached`, `no_valid_payment`, `credit_exhausted`, `budget_reached`, `registered_call_timeout`, `error_user_not_joined`                                                                                                           | `provider_error`                                                     | no                                                                    |
| `scam_detected`, `error_llm_websocket_open`, `error_llm_websocket_lost_connection`, `error_llm_websocket_runtime`, `error_llm_websocket_corrupt_payload`, `error_no_audio_received`, `error_asr`, `error_retell`, `error_unknown`, `manual_stopped` | `provider_error`                                                     | when `call_status` is not `not_connected` and `duration_ms` is over 0 |

### The agent's set-up

The owner sets up one Retell agent once, by hand, in Retell's dashboard or its Create Agent API; `RETELL_AGENT_SETUP` in `src/voice/retell.ts` is what to set, and nothing in the app sends it. A test holds its analysis fields to the reader and its prompt's variables to the request.

- **Response engine:** Retell's own LLM (`RETELL_AGENT_SETUP.responseEngine`, `retell-llm`), the one engine whose per-call override takes `begin_message`. An agent built as a conversation flow would ignore the opening the request sends.
- **Prompt:** `RETELL_AGENT_SETUP.prompt`, the agent's whole prompt. It says only the variables, in this order: that the opening was said for it when the call was answered, and is said again word for word only when they ask who is calling; confirm the business by `{{business_name}}` (a wrong business: apologise once and end the call); the purpose; the lines it may share, only when asked or needed; the questions one at a time, in order; the callback number digit by digit when asked; on "we do not take AI calls" or "do not call again", confirm once, say the closing word for word and end the call; thank them and end the call. It never invents a price, a name, a number, a time or a promise.
- **Phone menus:** wait until every option has been read, then `press_digit` for sales (a dealer) or service (a shop), else the operator; on hold, wait silently (`NO_RESPONSE_NEEDED`). Add the Press Digit tool with its delay at 5,000 ms, the longest Retell allows. Leave `ivr_option` unset: its only action is to hang up.
- **Voicemail:** `voicemail_option` with action `hangup`. Retell detects voicemail in the first three minutes only.
- **Stop requests:** `enable_dnc_detection` on, so a confirmed stop ends the call as `user_requested_dnc`.
- **Limits:** `max_call_duration_ms` 600,000 as a backstop to the per-call override; `end_call_after_silence_ms` 600,000; `ring_duration_ms` 30,000.
- **Post-call analysis** (`post_call_analysis_data`), exactly these names and types: `refused_ai`, `asked_not_to_call`, `wrong_number`, `closed` (boolean, required); `quoted_cents` (number, not required); `booked_for` (string, not required); `car_available`, `written_quote_agreed` (boolean, not required); `summary` (string, required). Each description is in `RETELL_AGENT_SETUP.postCallAnalysisData`.
- **Webhook:** the server's Retell webhook address, with the events `call_started`, `call_ended`, `call_analyzed` only.
- **Data:** `data_storage_setting` `everything_except_pii`.

### Costs and the gate before calling

- About $0.117 a minute at Retell's defaults (infrastructure $0.055, voice $0.015, the model $0.032, US telephony $0.015; retellai.com/pricing, read 2026-12-08 by the research of step 3), and $2 a month for the number. The reader takes whatever `combined_cost` says; what a call that did not connect costs was not found on Retell's pages.
- **Retell needs its business verification (KYC) before any outbound call** (docs.retellai.com/accounts/kyc: "Before you can make outbound calls with Retell, you'll need to complete KYC (Know Your Customer) verification"). That is the "written approval" the decisions of 6 December name: automatic, by Persona with a government ID, or by manual review with the company's name, its use case and proof that the applicant represents it. No review time is published. It is Cameron's to do.
- Concurrency is 20 calls at once by default; a call over it is "rejected" (Retell's concurrency page).

## The simulated shop and dealer

`SimulatedCalls` (`src/voice/simulated.ts`, `VOICE=stand-in`) places no call. Each number follows a script; `place` answers an id (`call_sim_000001` and on) and queues the bodies Retell would post for that call, in Retell's shape, read by the same `readRetellPayload` as Retell's. One call key places one call: a second `place` with it answers the same id and queues nothing. `drain` hands the reports on in order; `drainSigned` hands the raw bodies with a signature made as Retell makes it (`signRetellBody`), for route tests.

| Script                                                                                              | Reports                  | Ending              | Analysis                                                                   |
| --------------------------------------------------------------------------------------------------- | ------------------------ | ------------------- | -------------------------------------------------------------------------- |
| `answers` (with any of `quotedCents`, `bookedFor`, `carAvailable`, `writtenQuoteAgreed`, `summary`) | started, ended, analyzed | `answered`          | the readings given, the flags false                                        |
| `voicemail`                                                                                         | started, ended, analyzed | `voicemail`         | flags false                                                                |
| `phone_menu`                                                                                        | started, ended, analyzed | `phone_menu`        | flags false                                                                |
| `refuses_ai`, `wrong_number`, `closed`                                                              | started, ended, analyzed | `answered`          | that flag true                                                             |
| `asks_not_to_call`                                                                                  | started, ended, analyzed | `asked_not_to_call` | `asked_not_to_call` true                                                   |
| `no_answer`, `busy`                                                                                 | ended, analyzed          | `no_answer`, `busy` | none                                                                       |
| `refused`                                                                                           | none                     |                     | `place` throws a `DefiniteFailure`                                         |
| `unknown`                                                                                           | as `answers`             | `answered`          | `place` throws an unknown outcome, and the call still reports with its key |

`script.quotes(cents)`, `script.books(iso)` and `script.carAvailable(available, agreesWritten)` are `answers` with that reading. `SIMULATED_SHOP` answers, quotes $189.50 and books 9 am the next day; `SIMULATED_DEALER` answers, has the car and agrees to send the price in writing.

## Known limits

- **Whether `agent_override` composes with `override_agent_id` is not stated** on Retell's pages. The agent's own `max_call_duration_ms` is set to the same 600 seconds as a backstop, so a call with a longer `VOICE_MAX_CALL_SECONDS` may still be cut at 600 if the override is not applied. The first live call checks it.
- **A 429 is read as unknown**, though Retell's outbound page implies a throttled request created nothing ("retry with exponential backoff"). No page says so, and a call that did start reports by webhook with its key, so the call is found either way; the cost is a call left unknown until its report arrives or never.
- **A 403 or 404 is undocumented** for create-phone-call. Either is a refusal only with Retell's error body, and 403 is marked as the account's.
- **A phone menu the agent cannot get through does not read as `phone_menu`**: with `ivr_option` unset (so that the agent navigates), Retell never sends `ivr_reached`, and such a call ends as `agent_hangup`, `inactivity` or `max_duration_reached`, which read as `answered` with every flag false and no reading. The simulator's `phone_menu` sends `ivr_reached`, which only an agent set to hang up on menus would.
- **The voicemail line is sent and not used.** With `voicemail_option` set to hang up, `{{voicemail}}` is in no prompt. Leaving a message needs `voicemail_option` set to a prompt or static text; whether Retell fills dynamic variables there is not stated.
- **What an unfilled analysis field looks like is not documented** (absent, null or an empty string). The reader takes absent and null as not said, and an empty string only for `booked_for`; a model that writes 0 or false for "not said" is read as a price of $0 or a no.
- **A whole price only.** A `quoted_cents` with a fraction voids the whole reading, as any wrong type does.
- **One call can be placed twice by Retell's own telephony:** its status page recorded "multiple calls from a single dial attempt" on 2026-01-09. Nothing on our side can stop that; the reports carry one call id.
- **The webhook is verified by the one API key.** Retell signs with "the API key that has a webhook badge"; if the account's badge key is not `RETELL_API_KEY`, every delivery is refused.

- **The business day is New York's for every business,** with no weekends or holidays: a call can go on a Saturday or a holiday morning, and a business in another time zone is called on New York's hours. Phase 1's businesses are in Florida, on New York's clock.
- **A call's window is fixed by its caller:** three days after the question for a pass's call (`DEALER_CALL_WINDOW_HOURS`), the port's own for a shop's. A call still approved at its window's end is refused `outside_window` at its claim.
- **The engine's record and the question are two transactions.** A crash between them leaves a call `awaiting_approval` with no ask, which nothing ever approves; a retry of the event finds it by its key and records the question.
- **A shop's outcome is handed to nobody until the merge wires step 4's results:** the row is marked handed all the same. The lead's wiring must come before `VOICE` is turned on.
- **The cap on calls per business counts by the number and by the business together,** so two dealerships sharing a switchboard share one count.
- **No business's own opening hours are read:** a call goes in the business day above whatever the dealer's or shop's site says.

## Choices made here that Cameron should confirm

- **A call to a dealer only after Ambaron's first email has gone,** so the call always has a written thread to point to. Ours, from the Muse pattern's "the call follows up the written request".
- **The call for a pass asks two things only** (the car is for sale; the price in writing) and gives the buyer's ZIP and that they are ready to buy, never their name or number.
- **The opening for a pass's call names no one** ("calling for a car buyer"), where a shop's call names the customer's first name when they gave one.
- **5 calls a day that reach a business, 10 that reach no one, 5 for a customer and $20 a day in all,** the defaults of the settings.
- **The business day is 9 to 5 on New York's clock.**

- 429 read as unknown rather than refused (above).
- `honor_internal_dnc: true`: Retell refuses a number its own stop detection marked, as a second list beside ours.
- `inactivity`, `max_duration_reached` and `user_requested_callback` read as `answered`; a transfer or take-over as `provider_error`; `user_declined` as `no_answer`.
- Cost and duration rounded up to whole cents and seconds, so that a spending cap never undercounts.
- The agent's prompt words in `RETELL_AGENT_SETUP.prompt` and the analysis fields' descriptions: no buyer or dealer reads them, but the agent speaks by them.
- `data_storage_setting` `everything_except_pii` on the agent.
- The press-digit delay at 5,000 ms, Retell's longest, so that a slow menu is heard to its end.

## What has not met a live service

All of it, the engine and the call for a pass included: they have run only against the simulator and the stand-in lookup. No request has been sent to Retell, no webhook from Retell has been verified, and no agent has been set up. To check on the first live call: that the request is taken as written; that `agent_override` with `override_agent_id` applies the per-call longest call; that `metadata.callKey` comes back on every event; that a real signature verifies with `RETELL_API_KEY`; that `combined_cost` is in cents; what an unfilled analysis field looks like; and what a call blocked by missing KYC answers.
