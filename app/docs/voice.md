# The voice engine

How Ambaron calls a dealer or a repair shop. The port is `src/voice/provider.ts`; the sections below are the provider's adapter, its webhook reader and the stand-in. The research behind every field is `output/research/retell-adapter.md` (not committed), read on Retell's own pages on 2026-12-08.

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

Retell posts `{ event, call }`. The signature is checked over the raw body before anything is parsed, as Retell's SDK checks it (`retell-sdk` 6.2.27, `lib/webhook_auth.js`): the header `X-Retell-Signature` is `v=<milliseconds>,d=<64 hex characters>`, and `d` is HMAC-SHA256, keyed by the API key that carries Retell's webhook badge (the same `RETELL_API_KEY`), over the raw body followed by the timestamp's digits. A time more than 5 minutes from ours, either way, a digest that is not 64 hex characters, or a time over 16 digits, is refused. A refused, unparsable or unknown delivery reads as undefined and nothing of it is kept.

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

- **Prompt:** `RETELL_AGENT_SETUP.prompt`, the agent's whole prompt. It says only the variables, in this order: the opening word for word; confirm the business by `{{business_name}}` (a wrong business: apologise once and end the call); the purpose; the lines it may share, only when asked or needed; the questions one at a time, in order; the callback number digit by digit when asked; on "we do not take AI calls" or "do not call again", confirm once, say the closing word for word and end the call; thank them and end the call. It never invents a price, a name, a number, a time or a promise.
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

## Choices made here that Cameron should confirm

- 429 read as unknown rather than refused (above).
- `honor_internal_dnc: true`: Retell refuses a number its own stop detection marked, as a second list beside ours.
- `inactivity`, `max_duration_reached` and `user_requested_callback` read as `answered`; a transfer or take-over as `provider_error`; `user_declined` as `no_answer`.
- Cost and duration rounded up to whole cents and seconds, so that a spending cap never undercounts.
- The agent's prompt words in `RETELL_AGENT_SETUP.prompt` and the analysis fields' descriptions: no buyer or dealer reads them, but the agent speaks by them.
- `data_storage_setting` `everything_except_pii` on the agent.
- The press-digit delay at 5,000 ms, Retell's longest, so that a slow menu is heard to its end.

## What has not met a live service

All of it. No request has been sent to Retell, no webhook from Retell has been verified, and no agent has been set up. To check on the first live call: that the request is taken as written; that `agent_override` with `override_agent_id` applies the per-call longest call; that `metadata.callKey` comes back on every event; that a real signature verifies with `RETELL_API_KEY`; that `combined_cost` is in cents; what an unfilled analysis field looks like; and what a call blocked by missing KYC answers.
