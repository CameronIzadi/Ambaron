# Reaching dealers and shops by phone

## The provider: Telnyx

Texts to dealers go through Telnyx's messaging API, on one 10DLC campaign, and a number's line type is learned from Telnyx's Number Lookup before a voice call (`src/reaching/telnyx.ts`, `src/reaching/telnyx-inbound.ts`, `src/voice/telnyx-lookup.ts`). Linq stays the buyers' channel. The stand-ins are `src/reaching/fake.ts` (`StandInDealerTexts`, and the builders that sign deliveries for tests) and `src/voice/stand-in-lookup.ts` (`StandInLineLookup`). Every field below was read from Telnyx's own pages on 2026-12-08 (the research file is `research/telnyx-adapter.md` in the lead's notes, with `research/telnyx.md` beside it); none of it has met Telnyx.

### What is sent

- **A text:** one `POST https://api.telnyx.com/v2/messages` with `Authorization: Bearer <TELNYX_API_KEY>` and `Idempotency-Key: <the action's key>`, and the body `{from, to, text, messaging_profile_id, use_profile_webhooks: true}`. No `webhook_url`: the messaging profile carries the webhook address. No picture is sent. Before the request, a number that is not `+1` and ten digits, a text with no words, or a key outside `[A-Za-z0-9_-]{1,255}` is refused in our own words and nothing is offered to Telnyx. One request, never a second after any outcome (AGENTS.md, rule 3); Telnyx's own Node SDK retries by itself and is not used. Deadline 15 seconds (`TELNYX_SEND_TIMEOUT_MS`), the answer's body included.
- **A lookup:** one `GET https://api.telnyx.com/v2/number_lookup/<e164>?type=carrier`, deadline 10 seconds (`TELNYX_LOOKUP_TIMEOUT_MS`), never repeated.

### What is read

- **A send's answer.** A 2xx is taken only with `data.id` a UUID, `data.record_type` "message" when given, no `errors` beside it, the first `data.to[].phone_number` our `to` when given, and an id that is neither our API key nor our idempotency key; the id, lower-cased, is the `providerRef`. Telnyx replays a 2xx for a repeated key for 24 hours and stores nothing else.
- **A delivery** (`TelnyxDeliveries.read`). Nothing is parsed until: the body is at most 256 KB; `telnyx-signature-ed25519` is base64 of exactly 64 bytes; `telnyx-timestamp` is unix seconds within 300 seconds of now either way; and the signature verifies with `TELNYX_PUBLIC_KEY` (32 raw bytes in base64) over `<timestamp>|<raw body>`. Then:
  - `message.received`, `direction` "inbound", one recipient, both numbers `+1` and ten digits: a `DealerText` whose `externalId` is the message's id (`payload.id`), not the event's (`data.id`). Each message gives one `message.received`, so both ids survive Telnyx's retries; the message's names the text itself under any redelivery and is the id `send` answers. The words are made fit to store (`storable`: U+FFFD for a NUL or half a surrogate pair); more than `DEALER_TEXT_BODY_MAX` characters is replaced whole by `DEALER_TEXT_TOO_LONG`, never cut; pictures are counted (at most 20) and their addresses never read; a text of pictures alone is `DEALER_TEXT_PICTURES_ONLY`; `providerStop` is `payload.autoresponse_type === "STOP"`. A group text, another number plan, our own echo and an empty text are acknowledged and ignored.
  - `message.sent` and `message.finalized`, `direction` "outbound": a status only when final, `delivered`, or `delivery_failed` / `sending_failed` as failed with the first error's code as digits; `sent`, `delivery_unconfirmed` and anything else are ignored.
  - Any other event is ignored. A body that is not Telnyx's envelope, or a message with no UUID id, is undefined.
- **A lookup's answer.** `data.phone_number` must be the number asked about. `data.valid_number` false is `unknown`. `data.carrier.type`: `fixed line` is a landline, `mobile`, `voip`, `toll free` as they say; `fixed line or mobile`, `premium rate`, `shared cost`, `personal number`, `pager`, `uan`, `voicemail` and `unknown` are `unknown`, which is never called (FCC 24-17). When `data.portability.line_type` is present and maps to something else, `unknown`. A value Telnyx's reference does not list, or no carrier, throws.

### How failures map

| Answer to a send                                                        | Outcome                                                                                  |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 2xx with an id in its form                                              | sent                                                                                     |
| 2xx without one, or with an error beside it                             | unknown                                                                                  |
| any 4xx, code 40300 and title "Blocked due to STOP message"             | `DealerTextStopped`, no failure code                                                     |
| 409 (10036, in progress), 408, any 5xx, below 400                       | unknown                                                                                  |
| a 4xx outside Telnyx's `errors` envelope or with no numeric code        | unknown                                                                                  |
| any other 4xx in the envelope (422 / 10027 for a reused key among them) | `DefiniteFailure`, `provider_refused`; `accountRefused` on 401, 403, 10009, 10010, 40314 |
| transport failure or the deadline                                       | unknown                                                                                  |

A thrown message is fixed words with the HTTP status and Telnyx's numeric code, never Telnyx's own words (a 40300's detail names both numbers), the key, a number or the text. A lookup that fails throws in the same way.

### Cost

From the research of 2026-12-08, by Telnyx's price pages: about $0.004 a text segment out or in plus carrier fees, about $0.008 to $0.009 a segment; $1 and $0.10 a month for a number; a brand at $4 to $4.50 once, a campaign review at $15, about $10 a month for the campaign (one-time carrier fees may take the set-up past the $61 noted on 8 December); Number Lookup from $0.0015 a query (carrier lookup $0.0025).

### What has met a live service

Nothing. No request has been made to Telnyx's API and no delivery signed by Telnyx has been read. Every answer the tests read was written from Telnyx's pages.

### Known limits

- **40300's HTTP status is not known.** Telnyx's pages do not state it, and a search result put it at 409; the adapter reads the code and title at any 4xx, 409 included. A 409 with any other code is unknown.
- **Telnyx's pages give 40300 six meanings** (STOP, number not registered for 10DLC, invalid destination, destination unreachable, number not on the messaging profile). Only the STOP title is a stop; a 40300 with another title is an ordinary refusal. If Telnyx changes the title's words, a real stop is read as a refusal and recorded as `provider_refused`, and Telnyx goes on blocking the number.
- **An opt-out from Telnyx's AI detection** (launched 15 October 2026) is not said to set `autoresponse_type`; such a text arrives with `providerStop` false and is a stop only if our own keyword list catches it. The next text to that number is then refused with 40300 and read as a stop.
- **429 is taken as definite** (nothing was processed), by Stripe's and AWS's convention; Telnyx's pages read do not say so for messaging.
- **The deadlines (15 and 10 seconds) rest on nothing of Telnyx's,** which states no time for an answer.
- **A text's length is not checked here.** Telnyx sends at most ten segments; a longer text is refused by Telnyx, definitely, as an ordinary refusal.
- **The idempotency key's colons:** Telnyx's idempotency page allows them, its send page does not; the adapter refuses them, and code's keys have none.
- **The webhook's timestamp is believed for 300 seconds either way;** a delivery Telnyx retries later than that (it retries once at once, then drops it) is refused, and that text is lost at our side. Telnyx documents no later retry.

### Choices made here that Cameron should confirm

- Every definite refusal but a stop carries `provider_refused`, which the Buying Pass's refund for a failure of ours counts, including a refusal that may be about the dealer's number (40310, an invalid "to" address). SES's adapter does the same for email.
- A text is taken only between numbers of the North American plan; any other is acknowledged and dropped.
- A lookup's `fixed line or mobile`, and a ported line type that disagrees with the carrier's, are `unknown` and never called.
