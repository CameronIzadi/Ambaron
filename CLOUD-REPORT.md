# Cloud report: restructure step 3, reaching dealers and shops by phone

The research behind step 3, written on 2026-12-08 in a cloud session that has no `output/` folder. The lead moves this file into `output/research/` and removes it from the branch before the merge (CLAUDE.md, "Cloud sessions"). Each section below was one research file; the pull request's description summarises them and says which decision rests on which source.

---

<!-- research/calling.md -->

## AI calls to businesses and masked number pools (read 2026-12-08 by a research worker; pages opened unless marked)

## How others call businesses
- Google Business Profile automated calls (support.google.com/business/answer/7690269, /16190256): calls on a customer's behalf for booking, hours, price and stock; "These calls are monitored and recorded"; "limits the number of calls for the same info and avoids calling during late night or early morning hours" (no number); business opts out by saying "Please stop calling my business", in settings, or STOP by text; not in IN, LA, MN, MT, NE.
- Google AI Mode calling (support.google.com/websearch/answer/17104441): the user reviews and taps "Looks good"; "only the details you shared and confirmed will be provided to businesses"; auto repair among examples; results in up to 30 minutes. TechCrunch 2025-07-16: "every call to a business begins by announcing that it's an automated system calling from Google".
- Meta Muse (TechCrunch 2026-11-12): calls US businesses for paid subscribers; many businesses hang up on AI. Futurism 2026-09-23: Muse may hand calls to a human.
- Pine AI (19pine.ai blog 2026-05-26): menus by listening, waits on hold, retries a dropped call, falls back to email or form.
- Retell: voicemail detection in the first 3 minutes, hang up / prompt / static message (docs.retellai.com/build/handle-voicemail); press digit waits 1000 ms by default, NO_RESPONSE_NEEDED on hold (press-digit); disclosure template "calling on a recorded line", "I'm an AI agent", on a stop request "confirm once, end the call, mark do-not-call", honour in 10 business days, keep 5 years (retellai.com/learn/call-consent-and-disclosure-checklist...); outbound needs KYC (docs.retellai.com/accounts/kyc); 20 concurrent calls default, 1 h max call (deploy/concurrency); prepaid credits, optional monthly budget (accounts/billing); about $0.11/min default (retellai.com/pricing).
- Vapi: beepMaxAwaitSeconds 30 default; wait for all menu options, 0.5 s between keys; maxDurationSeconds default 600. Bland: voicemail default hangup; one call per 10 s to the same number; recording off by default. Twilio AMD timeout 30 s, can misread a 2 s greeting.
- No vendor publishes a hold-time limit or a per-business daily cap; those are the app's own settings.

## Law (for counsel; not legal advice)
- FCC 24-17 (docs.fcc.gov/public/attachments/FCC-24-17A1.pdf): AI voices are "artificial" voices under the TCPA; calls need prior express consent of the called party; framed as calls to consumers.
- 47 U.S.C. 227(b)(1)(A)(iii): no artificial-voice call to a cellular number without prior express consent, whoever owns it. No bar in (b) on artificial-voice calls to business landlines. (d)(3)(A): state the business's identity at the start, and its number or address.
- 47 CFR 64.1200(b)(1),(b)(2): identify the entity at the start; give a callback number (not the dialer's); (d) internal do-not-call list for residential telemarketing, honour within 10 business days, keep 5 years.
- FCC 1992 order: persons who knowingly release their numbers invite calls "absent instructions to the contrary" (govinfo FR 2008-02-01). Whether that covers an AI call about buying a car is counsel's.
- Fla. Stat. 501.059 (FTSA) covers sales calls to consumers; calls to buy from a dealer or shop do not obviously fall under it (counsel). Fla. Stat. 934.03: all-party consent to interception; Google and Retell say "recorded".
- Utah 13-77: disclose generative AI at the outset (safe harbor). California SB 1001 is online bots; AB 2905 is ADAD messages. No confirmed 2026 law requiring every AI caller to announce itself; FCC 24-84 (AI disclosure at call start) proposed, not adopted (search only).

## Masked numbers
- Twilio Conversations error 50425: "only one unique mapping between your conversation participant's public phone number and internal (proxying) Twilio phone number" -> at most one open conversation per (their number, our number).
- Twilio Proxy: a participant cannot be on the same proxy number in two concurrent sessions; numbers needed = most concurrent sessions for one participant; retire a number by reserving it and letting it drain; out-of-session messages go to a callback for an auto-reply.
- Sticky sender (Twilio, Telnyx) keys on the recipient only -> not usable; choose `from` ourselves.
- Airbnb: temporary numbers expire 48 h after checkout or on cancellation; a texter with no match gets a reply asking for the confirmation code; after expiry, the app's messenger. DoorDash: masked number valid until 30 min after delivery; fallback the support number. Thumbtack: a dedicated number per lead, calls recorded with both sides told.

## Line type
- Twilio Lookup line type: landline, mobile, fixedVoip, nonFixedVoip, ..., unknown; $0.008. Telnyx Number Lookup: mobile, fixed line, voip, toll free, with porting fields; $0.0015-0.0025. No accuracy rate published. Treat mobile, nonFixedVoip/voip and unknown as not callable by voice.

---

<!-- research/desk.md -->

## Desk link: token and page (read 2026-12-08)
Token sources: OWASP Forgot Password CS ("Single use and expire"; Referrer-Policy no-referrer; rate limiting; don't build URL from Host header), OWASP Session Mgmt CS (>=64 bits; no-store; don't log raw ids), OWASP Logging CS (exclude access tokens), OWASP CSRF CS (Fetch Metadata + Origin fallback mandatory; "Missing headers and Origin: null are not evidence of a same-origin request"; no GET state change), RFC 6749 s10.10 (<= 2^-128 guess), NIST 800-63B-4 s5.1 (>=64 bits), MDN Referrer-Policy / Cache-Control / Sec-Fetch-Site, Google X-Robots-Tag.
Stored digest of random token: Devise token_generator.rb (raw emailed, HMAC stored). Stateless signature tied to object state: Django tokens.py (HMAC of pk + state; dies when state changes; PASSWORD_RESET_TIMEOUT 3 days), Rails generates_token_for (embedded value must match), Laravel temporarySignedRoute ("signed URLs to implement a public 'unsubscribe' link"). Stripe hosted invoice ("secure, long, and random identifier"; expires 30 days after due date; expired page says contact the business). Stripe Payment Links deactivated not deleted. DocuSign (community: 5 clicks or 48 h, envelope 120 days). Dropbox Sign (forwarding not supported). Ramp vendor requests ("Requests expire after 30 days"; cancel expires the link; confirmation "details have been sent to the requesting business"). Coupa sourcing (USPS guide: "You can edit your response as many times as needed until the event ends"; fixed line table with My Price per line; total calculated; red banner errors). Jobber quote approval (link 24 h; edits clear signature). Supabase magic links (scanners consume tokens; require an explicit click). Microsoft Defender Safe Links: "URLs are scanned prior to message delivery" -> GET must change nothing.
Page sources: Ramp (requester named at top; review then submit; confirmation), Coupa (header with event info + countdown; fixed line items; total computed; errors in banner; edit until event ends), Stripe hosted invoice (who is asking, line items, total, brand), Jobber, GOV.UK Design System (check answers before submitting; confirmation says what happens next; error summary at top linked to fields; title prefixed "Error: "; server-side validation), HMRC add-to-a-list, MDN <button name/value, formnovalidate>.
Not opened: Coupa docs (JS/403), Adobe Sign (403), Mercury (403), Typeform/Tally/Deel/Brex, Calendly security.

---

<!-- research/retell.md -->

## Retell outbound calls (read 2026-12-08, docs.retellai.com, spec revision 2026-12-07-83a2dd5; retell-sdk 6.2.27 source)
- POST https://api.retellai.com/v2/create-phone-call, Authorization: Bearer <key>. Required from_number, to_number (E.164; Retell numbers call US only). Optional idempotency_key (5-255 chars, [A-Za-z0-9_-]), override_agent_id, metadata, retell_llm_dynamic_variables (string values), honor_internal_dnc. (api-references/create-phone-call.md)
- 201 -> V2PhoneCallResponse {call_id, call_status registered|not_connected|ongoing|ended|error, ...}. Errors {status:"error", message}: 400, 401, 402, 422, 429, 500; 409 for a new number's 2-minute outbound hold (deploy/outbound-call.md).
- Idempotency (deploy/outbound-call.md, "as of October 2026"): "Retell retains the successful creation response for one hour ... and returns that original response, including its call_id, for matching retries." Same key + same API key + same numbers returns first response even if other fields changed. SDK createPhoneCall: timeout 120000, maxRetries 0.
- Webhooks (features/webhook-overview.md): call_started, call_ended, call_analyzed (+transcript/transfer events). Body {event, call}. Not-connected calls (dial_failed, dial_no_answer, dial_busy) get no call_started but do get call_ended and call_analyzed. call_ended has every call field but call_analysis; call_analyzed has call_analysis. "in order, but is not blocking". Timeout 10 s, "retried, up to 3 times"; "may receive the same event more than once" - dedupe on event + call_id. Expects 2xx, no body (samples 204). Webhooks carry full unscrubbed call data.
- Signature (features/secure-webhook.md; sdk src/lib/webhook_auth.ts): header X-Retell-Signature "v={timestamp ms},d={hex}", d = HMAC-SHA256(raw_body + timestamp, api_key) hex (64 chars); reject |now - v| > 5 min; SDK regex /^v=(\d+),d=([0-9a-f]+)$/i; constant-time compare. Key = the API key with the webhook badge. IP 100.20.5.228.
- Post-call analysis: agent-level post_call_analysis_data (string|enum|boolean|number, required default true); results in call.call_analysis {call_summary, in_voicemail, user_sentiment, call_successful, custom_analysis_data}; only on call_analyzed/get-call. Not populated for not-connected calls.
- Voicemail: voicemail_option {action: hangup|static_text|prompt|bridge_transfer}; detection first 3 min; reason voicemail_reached. IVR: ivr_option {action:hangup}, reason ivr_reached; press_digit tool for IVR navigation. No telephony hold: NO_RESPONSE_NEEDED. end_call tool; POST /v2/stop-call/{id}. max_call_duration_ms 60k..7.2M default 1h; end_call_after_silence_ms default 10 min; ring_duration_ms default 30 s -> dial_no_answer. enable_dnc_detection -> user_requested_dnc.
- disconnection_reason (get-call.md, reliability/debug-call-disconnect.md): ended: user_hangup, agent_hangup, user_requested_dnc, call_transfer, transfer_bridged, transfer_cancelled, call_take_over, voicemail_reached, ivr_reached, inactivity, max_duration_reached, no_concurrency_fallback; not_connected: dial_busy, dial_failed, dial_no_answer, invalid_destination, telephony_provider_permission_denied, telephony_provider_unavailable, sip_routing_error, marked_as_spam, network_blocked, user_declined; error: concurrency_limit_reached, no_valid_payment, credit_exhausted, budget_reached, scam_detected, error_llm_websocket_*, error_no_audio_received, error_asr, error_retell, error_unknown, error_user_not_joined, registered_call_timeout; also user_requested_callback, manual_stopped.
- Outbound gate: KYC (accounts/kyc.md), automated scam review (reliability/agent-paused.md); no "written approval" found in docs. Terms (Oct 25 2026, Addendum 1): identify business name and purpose at start; 8am-9pm called party local time; revocation recognised; consent records 5 years. Retell does not filter mobiles (dialer/compliance-checks.md).
- Pricing (retellai.com/pricing): $0.07-$0.31/min; infra $0.055 + voice $0.015 + GPT 6.1 Terra $0.032 + US telephony $0.015 = ~$0.117/min. Number $2/mo. Concurrency 20 default.
- Incidents (status.retellai.com): 2026-01-09 "multiple calls from a single dial attempt" (telephony provider); 2026-09-16 two workers took the same call; 2026-11-16 DNS 24% calls failed.

---

<!-- research/telnyx.md -->

## Telnyx for texts to dealers (read 2026-12-08 by a research worker; sources opened)

- Send: POST https://api.telnyx.com/v2/messages, Bearer key; fields to, from, text, webhook_url, use_profile_webhooks. Response data.id, to[].status "queued", parts, cost. (developers.telnyx.com/api-reference/messages/send-a-message; /docs/messaging/messages/send-message)
- Errors {"errors":[{code,title,detail}]}. Pages disagree on 40300 and 40310; STOP refusal is code 40300 with title "Blocked due to STOP message" (advanced-opt-in-out page). Match code+title. HTTP status of that refusal not stated.
- Retry classes (error-codes page): permanent 40001,40003,40010,40300,40314,40322.
- Idempotency-Key header on POST /v2/messages: 1-255 [A-Za-z0-9_-]; in-progress 409 (10036); different body 422 (10027); only 2xx replayed for 24h with Idempotent-Replayed: true (api-fundamentals/idempotency). GET /v2/messages/{id} reads a record.
- Node SDK telnyx-node 7.33.0: maxRetries default 2 and no automatic key -> could double-send; we use plain fetch, one request, key always set.
- Webhooks: message.received, message.sent, message.finalized; envelope data.{event_type,id,occurred_at,payload}; dedupe on data.id; may be duplicated, out of order; 2xx in 10 s; a failed webhook is retried once immediately and then dropped (receiving-webhooks).
- Signature: headers telnyx-signature-ed25519 (base64, 64 bytes) and telnyx-timestamp (unix s); signed string `${timestamp}|${rawBody}`; public key 32 raw bytes base64 from the portal; tolerance 300 s both ways (SDK src/lib/webhooks.ts). Verify over raw bytes.
- Opt-out: STOP, STOPALL, STOP ALL, UNSUBSCRIBE, CANCEL, END, QUIT, REVOKE, OPT OUT, OPTOUT, OPT-OUT create a block rule; START, UNSTOP lift it; HELP/INFO info. Block is per messaging profile (all our numbers). Inbound STOP still arrives as message.received with autoresponse_type "STOP". AI opt-out detection (15 Oct 2026) optional, $0.002/message.
- Number Lookup: GET /v2/number_lookup/{e164}?type=carrier -> carrier.type in "fixed line, mobile, voip, fixed line or mobile, toll free, ..., unknown"; from $0.0015/query (LRN), carrier MCC-MNC $0.0025 (telnyx.com/pricing/number-lookup). Accuracy not stated.
- Numbers: $1 + $0.10 SMS a month; assign to campaign POST /v2/10dlc/phoneNumberCampaign; 24-72 h propagation. Sticky sender keys on recipient only and lapses after 8 days -> we choose `from` ourselves per thread.
- T-Mobile cap 49 numbers per campaign (Telnyx 10DLC FAQ; Bandwidth 2026-11-02); number pool request $50 once.
- Costs: SMS $0.004 out/in plus carrier fees ~$0.0035-0.005 -> ~$0.008-0.009 a segment. Brand $4.50, campaign review $15, Mixed $10/month; possibly T-Mobile $50 + $50 and Syniverse $15 one-time (unconfirmed) -> one-time may exceed the $61 noted.
- Use cases: Telnyx warns against Proxy / Agents & Franchises unless qualified; "Unsolicited messaging (cold outreach...)" disallowed (10dlc-rate-limits). First text to a dealer that has not opted in may fit no standard use case: for Telnyx and counsel.
- Encoding: GSM-7 160/153, UCS-2 70/67, max 10 segments.
- Twilio for comparison: Lookup line type $0.008; SMS $0.0083/segment; HMAC-SHA1 signature.

---

<!-- research/retell-adapter.md -->

## How Ambaron's voice adapter talks to Retell: the request, the webhook and its signature, the reasons a call ended, the post-call analysis

Researched 2026-12-08, for restructure step 3 (reaching dealers and shops by phone), the piece "Retell voice adapter, webhook reader and simulated shop and dealer". Starts from `retell.md` and `calling.md` beside this file (same day); every claim below that a decision rests on was read again on Retell's own pages or in its SDK's published code.

## The answer

Retell's own pages settle almost every field. One `POST /v2/create-phone-call` per call, keyed by Retell's `idempotency_key` (a body field, not a header; 5-255 of `[A-Za-z0-9_-]`; the first successful answer is replayed for one hour for the same API key and the same two numbers). The agent is chosen per call with `override_agent_id`; the brief goes in `retell_llm_dynamic_variables` (strings only); the per-call longest duration goes in `agent_override.agent.max_call_duration_ms` (60,000 to 7,200,000). Errors are `{status: "error", message}` with 400, 401, 402, 422, 429, 500 documented and 409 for a new number's hold. Webhooks are `{event, call}`, signed `X-Retell-Signature: v=<ms>,d=<hex>` with HMAC-SHA256 over the raw body followed by the timestamp, keyed by the API key that carries the webhook badge, 5 minutes either way. `disconnection_reason` has 39 documented values; `call_cost.combined_cost` is in cents; custom post-call analysis lands in `call.call_analysis.custom_analysis_data` on `call_analyzed` only and is not filled for calls that did not connect. Ambaron follows all of it; the choices left to us (429 as unknown, the reason table, rounding) are below with their reason.

## Sources

- Retell, Create Phone Call: https://docs.retellai.com/api-references/create-phone-call.md. Read in full on 2026-12-08 (both halves). Body fields `from_number`, `to_number`, `idempotency_key` ("Optional key to retry the same request for up to one hour without creating another call"), `override_agent_id`, `agent_override` ("For this particular call, override agent configuration with these settings"; `agent` accepts `max_call_duration_ms`, `voicemail_option`, `ivr_option`, `enable_dnc_detection`, `post_call_analysis_data` among others), `metadata` ("for storage purpose only"), `retell_llm_dynamic_variables` (string values), `honor_internal_dnc` ("rejected with a 400 error when the contact for to_number is marked do_not_call"). 201 answers `V2PhoneCallResponse` with `call_id` required. Error bodies for 400/401/402/422/429/500: `status` enum `error` and `message` (examples: "API key is missing or invalid.", "Trial has ended, please add payment method.", "Account rate limited, please throttle your requests.").
- Retell, Get Call: https://docs.retellai.com/api-references/get-call.md. Read 2026-12-08. The 39-value `disconnection_reason` enum (listed in `app/docs/voice.md`); `call_cost.combined_cost`: "Combined cost of all individual costs in cents"; `duration_ms` "Available after call ends"; `call_analysis` = `call_summary`, `in_voicemail`, `user_sentiment`, `call_successful`, `custom_analysis_data` (an object with no schema). No transcript id exists: the transcript is a field of the call.
- Retell, Make outbound calls: https://docs.retellai.com/deploy/outbound-call.md. Read 2026-12-08. Idempotency: "Retell retains the successful creation response for one hour (as of October 2026)"; "Reusing a key with the same API key and phone numbers returns the first successful response even if you change other fields"; "If a call creation request times out, it may have succeeded before the connection was lost." 409 with a retry time during "a 2-minute outbound-call hold (as of November 2026)". Says nothing of whether a 429 created a call; for throttling, "retry with exponential backoff".
- Retell, Concurrency: https://docs.retellai.com/deploy/concurrency.md. Read 2026-12-08. 20 concurrent calls by default; an outbound call over the limit is "rejected, unless concurrency burst is enabled"; the response is not named.
- Retell, Secure the webhook: https://docs.retellai.com/features/secure-webhook.md. Read 2026-12-08. "v={timestamp},d={hex_digest}"; `HMAC-SHA256(raw_body + timestamp, api_key)` "where + is string concatenation"; `v` is "the Unix timestamp in milliseconds"; "within 5 minutes of the current time"; "Only the API key that has a webhook badge next to it can be used to verify the webhook"; use the raw body, never a re-serialised one.
- Retell SDK `retell-sdk` 6.2.27, `lib/webhook_auth.js` (the published package, read from unpkg.com on 2026-12-08; GitHub's API for the repository was not open to this session). `verify` matches `/^v=(\d+),d=([0-9a-f]+)$/i`, requires a 64-hex digest, requires `Number.isSafeInteger(v)`, refuses `|now - v| > 5 min` both ways, and verifies HMAC-SHA256 keyed by the API key's UTF-8 bytes over `body + Number(v)` (so the timestamp is signed as the number's decimal form). `sign` writes `v=${ms},d=${hex}`.
- Retell, Webhook overview: https://docs.retellai.com/features/webhook-overview.md. Read 2026-12-08. Body `{event, call}`; `call_ended` has every call field but `call_analysis`; `call_analyzed` has it; "If the call did not connect (like dial failed), the call_started webhook event will not be triggered", while `dial_failed`, `dial_no_answer`, `dial_busy` still send `call_ended` and `call_analyzed`; 10 s timeout, "retried, up to 3 times"; "may receive the same event more than once", dedupe on event + call_id; "triggered in order, but is not blocking"; expects 2xx and no body; Retell's IP 100.20.5.228.
- Retell, Debug call disconnect: https://docs.retellai.com/reliability/debug-call-disconnect.md. Read 2026-12-08. Each reason's meaning, grouped as ended / not connected / error. `user_requested_callback` and `manual_stopped` are in Get Call's enum and not on this page; a community answer (community.retellai.com, "The call did not terminate", by search only) says `manual_stopped` is a call stopped through the API.
- Retell, Create Agent: https://docs.retellai.com/api-references/create-agent.md. Read 2026-12-08. `post_call_analysis_data` items of type `string`, `enum`, `boolean`, `number`, each with `name`, `description`, `required` ("Defaults to true"), `conditional_prompt` ("Only used when required is false"); `voicemail_option.action` one of `prompt`, `static_text`, `hangup`, `bridge_transfer`; `ivr_option.action` `hangup` only; `enable_dnc_detection` ("recognizes requests to stop calling", ends with `user_requested_dnc`); `end_call_after_silence_ms` (min 10 s); `ring_duration_ms` (5 s to 300 s, default 30 s); `post_call_analysis_model` (defaults to `tell-1`); `data_storage_setting`; `webhook_url`, `webhook_events`.
- Retell, Post-call analysis: https://docs.retellai.com/features/post-call-analysis-overview.md. Read 2026-12-08. "Retell does not populate custom Post Call Extraction fields for calls that were not connected." Does not say what a field that could not be extracted looks like.
- Retell, Handle voicemail: https://docs.retellai.com/build/handle-voicemail.md. Read 2026-12-08. Detection "during the first 3 minutes after the call connects", not configurable; reasons `voicemail_reached` and `ivr_reached`.
- Retell, Press digit: https://docs.retellai.com/build/single-multi-prompt/press-digit.md. Read 2026-12-08. `press_digit`, delay default 1000 ms, 0-5000 ms, "Increase it for IVRs that speak slowly or pause mid-menu"; "Wait silently or respond with NO_RESPONSE_NEEDED if prompted to hold". (`build/handle-ivr.md`, `build/press-digit.md` and `build/telephony/navigate-ivr.md` answered 404.)
- Retell, Dynamic variables: https://docs.retellai.com/build/dynamic-variables.md. Read 2026-12-08. `{{name}}`; values sent as strings; "a variable with no assigned value remains in its raw form with the curly braces intact"; an empty string replaces the placeholder with nothing; all variables together under 400 KB.
- Retell, KYC: https://docs.retellai.com/accounts/kyc.md. Read 2026-12-08. "Before you can make outbound calls with Retell, you'll need to complete KYC (Know Your Customer) verification"; automatic, Persona with a government ID, or manual review with company name, use case and "proof you represent the company". No review time and no error code are given.
- From `retell.md` and `calling.md` (the research worker's reading of the same day, not re-opened here): pricing ~ $0.117 a minute at default (retellai.com/pricing); the status page's incidents of 2026-01-09 ("multiple calls from a single dial attempt"), 2026-09-16 and 2026-11-16; Retell's consent and disclosure checklist; FCC 24-17 and 47 U.S.C. 227.
- Third-party, read for the counter-case only: trigger.dev's and Activepieces' Retell webhook verifiers (by `gh search code`, 2026-12-08) both read `x-retell-signature` as `v={ms},d={hex}` keyed by the API key; a DEV Community post treats 429 as retryable with backoff (not opened; not evidence).

## What the field agrees on

- A provider's idempotency key, one request, and never a second after an unknown outcome (Stripe, Linq here, Retell's own page).
- Verify the signature over the raw bytes before parsing, constant-time compare, refuse timestamps outside a window both ways (Retell's SDK does exactly this; Stripe, Svix/Standard Webhooks do the same).
- Webhooks repeat and may arrive late; dedupe on event + id (Retell's own page).

## Where it splits, and why

- 429. Retell's outbound page says "retry with exponential backoff" when throttled (implying no call), but no page says a 429 created nothing, and its concurrency page says only that a call over the limit is "rejected". Stripe documents 429 as safe; Retell does not.

## What changed recently

- Idempotency on create-phone-call is "as of October 2026"; the 409 new-number hold "as of November 2026". Both are on the pages read today.
- SDK 6.2.27's `verify` now requires exactly 64 hex characters and a safe-integer timestamp (older third-party copies accept any hex length).

## What Ambaron does, and why

- `idempotency_key` = our `callKey` (our port's 5-200 of `[A-Za-z0-9_-]` sits inside Retell's 5-255). `metadata = {callKey}` so the webhook names the call even before `place` answers.
- `agent_override.agent.max_call_duration_ms` per call (the page lists the field inside `agent_override.agent`). Whether `agent_override` composes with `override_agent_id` is not stated: the agent itself is also set to the same longest duration as a backstop (`RETELL_AGENT_SETUP`), and the first live call checks it.
- `honor_internal_dnc: true`, so a number Retell's own DNC detection marked is refused with a 400 even if our list missed it. Ambaron's own list remains the rule.
- 2xx with a `call_id` of a safe shape: placed. 2xx without: unknown. A 4xx other than 408 and 429 that carries Retell's documented error body (`status: "error"`, `message` a string): `DefiniteFailure` with `provider_refused`, and `accountRefused` for 401, 402 and 403. Any other answer, 408, 429, 5xx, a network failure or the deadline: unknown. 429 is unknown because no Retell page says a throttled request created no call; a call that did start still reports by webhook with its `callKey`, so unknown loses nothing.
- Signature: exactly the SDK's `verify`, with the digest required to be 64 hex characters, the timestamp a safe integer of at most 16 digits, 5 minutes either way.
- The reason table in `app/docs/voice.md`; any reason not in it is `provider_error`.
- `costCents` = `call_cost.combined_cost` rounded up; `durationSeconds` = `duration_ms` / 1000 rounded up, so a spending cap never undercounts.
- `transcriptId` = Retell's `call_id` on `call_ended` and `call_analyzed` (Retell has no separate transcript id; the transcript is read with the call).
- Analysis only on `call_analyzed`, read from `custom_analysis_data`; the four flags and `summary` must be present with their types; the four optional readings may be absent or null (Retell's `required: false` leaves a field unfilled) and are null then, and any value of the wrong type voids the whole reading.

## Rests on nothing found

- Whether `agent_override` and `override_agent_id` combine (not stated either way).
- What a 403 or 404 from create-phone-call means (undocumented): read as a refusal only with Retell's error body; 403 marked as the account's.
- What a custom analysis field Retell could not fill looks like (absent, null or empty string): the reader takes absent and null as "not said", and "" as not said for `booked_for` only.
- The mapping of `inactivity` and `max_duration_reached` to "answered": a call that connected and ran out; the analysis says what was got.
- What a call blocked by missing KYC answers (no page says).

## For Cameron

- Retell's KYC (business verification) must be done before any outbound call; that is the "written approval" in the brief of 6 December. His, with company name, use case and proof he represents the company.

---

<!-- research/telnyx-adapter.md -->

## How Telnyx's messaging API and Number Lookup are called and read, for the adapters

Researched 2026-12-08, for restructure step 3 (texts to dealers): `src/reaching/telnyx.ts`,
`src/reaching/telnyx-inbound.ts`, `src/voice/telnyx-lookup.ts`. Builds on
`research/telnyx.md` (same day). No Telnyx API was called; only public pages were read.

## The answer

Telnyx documents one request to send (`POST /v2/messages`) with an optional `Idempotency-Key`
that replays only 2xx answers for 24 hours; webhooks are signed with Ed25519 over
`{timestamp}|{raw body}`, with a 300-second tolerance both ways in Telnyx's own SDK; an inbound
keyword is marked by `payload.autoresponse_type`; Number Lookup returns `carrier.type` from a
closed list of twelve values. Telnyx's error catalogue gives code 40300 six different meanings
on six pages, so the adapter takes a refusal as an opt-out only when the code is 40300 AND the
title is "Blocked due to STOP message"; any other synchronous 4xx in Telnyx's error envelope is
a definite refusal, kept as its code alone; 409 (idempotent request in progress), 408, 5xx,
transport errors and anything not in Telnyx's envelope are unknown, never retried (AGENTS.md
rule 3). The house pattern (Linq's adapter, SES's) is followed: plain fetch, fixed words, no
provider text kept. Stripe's idempotency write-up and Telnyx's SDK default of two automatic
retries were the counter-case: an SDK that retries on its own is not used.

## Sources

- Telnyx, Send a message: https://developers.telnyx.com/api-reference/messages/send-a-message.
  Read 2026-12-08. Body fields `from`, `to`, `text`, `messaging_profile_id`,
  `use_profile_webhooks` (default true), `webhook_url`, `type` (SMS|MMS), `media_urls`.
  Answer `data.id` "UUID", `data.record_type` "message", `to[].status` one of queued, sending,
  sent, expired, sending_failed, delivery_unconfirmed, delivered, delivery_failed, read.
  `Idempotency-Key` 1 to 255 `[A-Za-z0-9_-]`; 409 code 10036 for a request in progress; 422 for
  a different body; 413 code 10007; 503 code 10016; errors `{errors:[{code,title,detail,source,meta}]}`.
- Telnyx, Idempotency: https://developers.telnyx.com/docs/development/api-fundamentals/idempotency.
  Read 2026-12-08 (the older address .../docs/api-fundamentals/idempotency is a 404). "Only
  successful `2xx` responses are stored", replayed for 24 h with `Idempotent-Replayed: true`;
  409 / 10036 "Retry later with the same key"; 422 / 10027 for a different query or body;
  400 / 10015 for a bad key. Key pattern here is `^[A-Za-z0-9_:-]{1,255}$` (colons allowed),
  wider than the send page's; the adapter keeps to the narrower one.
- Telnyx, Receiving webhooks: https://developers.telnyx.com/docs/messaging/messages/receiving-webhooks.
  Read 2026-12-08. Envelope `data.event_type`, `data.id` (event id), `data.occurred_at`,
  `data.payload`; `meta.attempt`. "Use the `data.id` field as an idempotency key". Respond 2xx
  in 10 s; primary, failover, once more, then "dropped and is not retried later". Headers
  `telnyx-signature-ed25519` (base64) and `telnyx-timestamp` (unix s); signed string
  `{timestamp}|{json_payload}` over the raw body; reject when more than 5 minutes old.
  `message.finalized` `to[].status`: delivered, delivery_failed, sending_failed,
  delivery_unconfirmed; `errors[]` with string codes. `media[]` items `url, content_type, sha256,
  size`; links expire after 30 days.
- Telnyx, Receive a message: https://developers.telnyx.com/docs/messaging/messages/receive-message.
  Read 2026-12-08. Example: `payload.id` (message UUID, distinct from `data.id`),
  `payload.from.phone_number`, `payload.to[].phone_number`, `text`, `media[]`, `direction`
  "inbound", `type` "SMS", `record_type` "event" on data.
- Telnyx, Advanced opt-in/out: https://developers.telnyx.com/docs/messaging/messages/advanced-opt-in-out.
  Read 2026-12-08. Keywords STOP, STOPALL, STOP ALL, UNSUBSCRIBE, CANCEL, END, QUIT, REVOKE,
  OPT OUT, OPTOUT, OPT-OUT. Inbound keyword: `data.payload.autoresponse_type` "STOP" (also
  "START", "HELP"). Sending to a blocked number: the API returns
  `{"errors":[{"code":"40300","title":"Blocked due to STOP message","detail":"Messages cannot be sent from '{from}' to '{to}' ..."}]}`
  (the detail carries both numbers: never kept). HTTP status not stated there.
- Telnyx, Messaging error codes: https://developers.telnyx.com/docs/messaging/messages/error-codes.
  Read 2026-12-08. 40300 "Blocked (STOP)", synchronous, permanent; 40310 invalid 'to'; 40314
  messaging disabled on account; 40322 blocked content; 40001/40003/40010 are webhook-only.
  Code examples compare codes as strings.
- Telnyx, unified error catalogue: https://developers.telnyx.com/data/api-errors.json.
  Downloaded and read 2026-12-08. 40300 has six meanings across pages ("Blocked due to STOP
  message" in the General API catalogue; "Number not registered for 10DLC", "Invalid
  destination", "Destination unreachable", "Number not assigned to messaging profile"
  elsewhere). 10009 "Authentication failed" (401), 10010 "Authorization failed", 40314
  "Messaging disabled on account". A search result said Telnyx's page
  developers.telnyx.com/api/errors/40300 gives HTTP 409 for it; that page, opened, showed only
  the catalogue index, so the 409 is unconfirmed: the adapter reads the code and title at any
  4xx, including 409.
- Telnyx Node SDK, webhooks: https://raw.githubusercontent.com/team-telnyx/telnyx-node/master/src/lib/webhooks.ts.
  Read 2026-12-08 (gh api to the repository was refused in this session; the raw file was read).
  Signed string `${timestamp}|${payload}`; key: strict base64, exactly 32 raw bytes; signature
  exactly 64 bytes; timestamp digits only, `Math.abs(now - ts) > 300` refused (both directions);
  headers looked up without case.
- Telnyx, Number Lookup: https://developers.telnyx.com/api-reference/number-lookup/lookup-phone-number-data.
  Read 2026-12-08. `GET /v2/number_lookup/{phone_number}`, `type` one of carrier, caller-name,
  caller-identity, enhanced-caller-name. `data.phone_number`, `data.valid_number`,
  `data.carrier.type` and `data.portability.line_type`, each one of: fixed line, mobile, voip,
  fixed line or mobile, toll free, premium rate, shared cost, personal number, pager, uan,
  voicemail, unknown. Errors 422 / 10027 and a default envelope.

## What the field agrees on

- One request with a client-chosen idempotency key, and an unknown outcome is not answered by a
  second request with a fresh key (Stripe, Telnyx's own idempotency page, the house rule).
- Webhooks are verified over the raw bytes before parsing, with a short replay window
  (Telnyx 300 s, Stripe 300 s, Standard Webhooks 300 s).
- Webhooks are deduplicated on a provider id; Telnyx names `data.id`.

## Where it splits, and why

- Which id to deduplicate an inbound text on: Telnyx says the event's `data.id`; Linq's adapter
  here uses the message id because a manual replay gets a new event id. Telnyx documents no
  manual replay and each message gives exactly one `message.received`, so both are stable across
  Telnyx's retries. The adapter takes the message id (`payload.id`): it names the text itself,
  so no redelivery under any event id can store the text twice, and it is the id `send`
  answers for our own texts. Rests on Telnyx's example (`payload.id` distinct from `data.id`).

## What changed recently

- AI opt-out detection (15 Oct 2026, in research/telnyx.md): "handled exactly like a keyword
  opt-out"; whether it sets `autoresponse_type` is not stated. A text Telnyx blocks by AI
  detection may arrive with no marker, and our own keyword list (`isTextStop`) will not catch
  it; the next send is then refused with 40300 and read as a stop.
- The idempotency page moved (old address 404s) and now allows colons in keys.

## What Ambaron does, and why

- Send: the fields above, `use_profile_webhooks: true`, no `webhook_url` (the profile carries
  it, so no address of ours is in a request), `type` left out (SMS by default: no media).
- Map: 2xx with a UUID `data.id` and `record_type` "message" -> sent; 2xx otherwise -> unknown;
  409, 408, 5xx, transport, deadline -> unknown; any other 4xx with Telnyx's envelope and a
  numeric code -> definite; 40300 + "Blocked due to STOP message" -> DealerTextStopped; a 4xx
  without the envelope -> unknown (may be a proxy, not Telnyx).
- Inbound: Ed25519 via node:crypto with the SPKI prefix, 300 s both ways, signature exactly 64
  bytes, then the envelope; `providerStop` from `autoresponse_type === "STOP"`.
- Lookup: `type=carrier`; carrier.type mapped, ambiguous values unknown; when
  portability.line_type is present and maps to a different type, unknown.

## Rests on nothing found

- The HTTP status of a 40300 refusal (read at any 4xx).
- Whether `data.id` on a 2xx can ever be our own idempotency key (we refuse it if equal).
- The deadline of 15 s: Telnyx states no expected answer time for a send.
- Treating 429 as definite (Telnyx's rate-limit answer is not on the pages read; by Stripe's and
  AWS's convention a 429 was not processed).

## For Cameron

- Nothing split. Choices listed in docs/reaching.md, "Choices made here that Cameron should
  confirm".
