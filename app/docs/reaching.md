# Reaching dealers and shops by phone

A Buying Pass reaches a dealership by email first (`docs/dealers.md`). Ambaron may also text a dealership's own published number, through Telnyx, and call it, through the voice engine (`docs/voice.md`); a dealership may type its quote on the Desk page (`docs/desk.md`). This contract is the texts: when one may go, from which of Ambaron's numbers, what a dealer's text does, and the provider. Every sentence a dealer or a buyer reads about a text is in `src/reaching/wording.ts`. Texts are off unless `DEALER_TEXT` is `stand-in` or `telnyx`; with it off the tool says so and nothing is recorded.

## The first text and the buyer's YES

- **Only after the first email.** The model offers a text with `text_dealer` (trust `customer`, not `acts`, ending the run) for one of the buyer's open threads of their live pass. `proposeFirstText` (`src/reaching/first-text.ts`), as the owner under the buyer's lock and the dealer's with the run's claim renewed inside, refuses in fixed words (`FIRST_TEXT_REFUSED`) when texts are off, the thread is not the buyer's open one, Ambaron's first email in the thread has not gone out (`threadEmailSent`: an `email.send` of the thread recorded as sent), outreach is not allowed now, the dealer said no (`isSuppressed`), the pass is locked by an accepted quote, a first text in the thread was already sent or is on its way, the dealer publishes no number that takes texts, the thread's car is no longer stored, or the thread has had its day's texts.
- **Published numbers only.** The number is the dealership's own (`textablePhone`): one recorded in `dealer_phones` for that dealer as taking texts, its sales line before its main line, never one suppressed for texts. A number reaches that table only with the page that publishes it (`source_url`, https), by the owner's command below; no salesperson's own mobile unless the store lists it as its sales number.
- **What the text says.** `firstDealerText`: who is writing ("Hi, this is Ambaron, an AI assistant for a car buyer."), the car by name with its stock number, or its VIN when it has none, that the buyer is ready to buy and is comparing written quotes, the buyer's ZIP, where to send the price (the Desk link when `DESK_LINK` is on, and the thread's own email address), and "Reply STOP to opt out." Nothing else of the buyer: no name, phone, email, street address, budget or other dealer.
- **The buyer reads it word for word.** In one transaction the text is recorded waiting (`dealer_text.send`, `awaiting_approval`), with its ask (`reach_asks`, kind `text`) and the question (`textQuestion`) that shows the dealer, the number it goes to and the text, its two links as placeholders. The reach-ask gate (`src/reaching/reach-ask-gate.ts`) takes the buyer's whole-message YES or NO directly after that question, less than `REACH_APPROVAL_HOURS` after it was sent, by the rules the reply-ask gate holds a YES to (`docs/dealers.md`, "Negotiation"); a YES approves the text with `allowBuyerApprovedText`, and the buyer is answered by what became of it (`TEXT_ANSWERS`). A text held at the YES or at the claim is answered by its hold's reason (`textAnswerAfterHold` in `src/reaching/asks.ts`): the dealership wrote since, `TEXT_ANSWERS.dealerReplied`; the dealer's number said stop, `optedOut`; the day's cap, `limit`; anything else, `failed`. `optedOut` and `failed` add " I'm still working with them by email." only while the thread is open and the hold leaves email going (not a closed thread, a dealer's no, outreach not allowed, the accepted-quote lock, or no first email). A YES to anything else approves nothing.
- **Nothing the dealer wrote since.** The ask stores how many of the dealership's messages the thread held when the question was recorded (`reach_asks.inbound_basis`: its emails and Desk quotes in `dealer_emails`, and its texts in `dealer_texts`, counted by `dealerRowsIn`). At the YES, and again at the claim, a count that has grown approves and sends nothing: the buyer is answered `TEXT_ANSWERS.dealerReplied` and can ask again, so the text they approved never goes out after an answer they have not seen. An ask with no count approves nothing. The YES also approves nothing when the thread's first email has not gone out by then.
- **The claim asks again** (`DealerTextDesk.hold`, called by the outbox in the step that claims the text, after the buyer's lock, the dealer's, the number's stop lock (`lockTextStop`) and the pool's lock (`lockPool`), in that order): the channel is on, the thread is open and its pass allows outreach, the pass is not locked, the dealer and the number have not said stop, the thread has a live line, and the day's cap holds; for a first text also that the thread's first email was sent and that the dealership has written nothing since the question. A text it holds is settled as failed in fixed words (`DEALER_TEXT_HELD`) and sends nothing. When the thread's line was let go, the reason it was let go is the reason given: `stopped` when the dealer's number said stop, `retired` when our number was retired, and `noLine` ("the thread has no live line") otherwise. The claim runs in the buyer's scope, which cannot read the stops or our numbers, so it reads the line's `release_reason`: every stop and every retirement lets its lines go in the same transaction that records it.

## The numbers and the lines

- **Ambaron's numbers** are rows of `text_numbers`, active or retired and never deleted, bought and put on the one 10DLC campaign at Telnyx by hand and recorded with the owner's command. At most `TEXT_NUMBERS_MAX` are active (T-Mobile's 49 numbers a campaign without a separately approved number pool), enforced by the command under the pool's lock.
- **A line** (`dealer_text_lines`) lends one of our numbers to one thread with one dealer's number, and every text of the thread goes over it (`lendLine` in `src/reaching/numbers.ts`, under the pool's lock after the buyer's and the dealer's). The oldest active number is lent that serves no live line with this dealer and none with this dealer's number, so a second number is used only when every number we have already serves a live thread with that dealership, and a dealer never sees one of our numbers for two buyers at once. The database's unique indexes on live lines hold the same rule if two lenders race. A dealer's text to our number therefore names one thread.
- **Release.** A line is let go for good when its thread is closed or its pass ends (housekeeping, `releaseIdleLines`), when its number is retired (`retireTextNumber` lets every live line on it go in the same transaction, as `number_retired`), or when the dealer's number says stop (`releaseLinesTo`, as `stopped`). A text that arrives on a released line is kept in its thread and answered by nobody.

## A dealer's texts

- A delivery is read and verified as below, then stored as an event of kind `dealer_text` and handled by `DealerTextDesk.handle` under the buyer's lock with the event's claim renewed: the text is stored in its thread once (`dealer_texts`, by the event); a stop is recorded and nothing is answered; otherwise code answers with one fixed text (`dealerTextAnswer`, which asks for the price in writing on the Desk page or by email, or `DEALER_TEXT_HELP` for a whole-message `help` or `info`), at most `DEALER_TEXTS_PER_THREAD_PER_DAY` texts a thread in a day with `allowDealerTextAnswer`; and the buyer gets code's news of the text once a thread a UTC day, through the news desk (`docs/dealers.md`, "News of a dealer's text or call"). A dealer's words are kept in the thread and never passed to the buyer or a model; no model run starts from a text.
- **A stop holds for every buyer, from the moment it arrives.** A whole-message stop word (`TEXT_STOP_WORDS`: Telnyx's opt-out keywords, any case, trimmed) or Telnyx's own `autoresponse_type` of STOP suppresses the dealer's number for texts (`phone_suppressions`, scope phone, channel text) and releases every live line to it, so the claim of any text still waiting for that number finds no line. The router does both as the delivery arrives, under `lockTextStop` for the number and before it looks for the line, whether or not a line knows the number, so a stop waiting behind the buyer's other events holds at once; the event's handler then stores the text in its thread and answers nothing. Telnyx answers the STOP itself; we send nothing. A text Telnyx refuses with its STOP code is recorded as a stop too.

## Settings

| Setting                           | Default | What it does                                                                                              |
| --------------------------------- | ------- | --------------------------------------------------------------------------------------------------------- |
| `DEALER_TEXT`                     | `off`   | `stand-in` records and sends nothing outside; `telnyx` uses the three `TELNYX_` settings, given together. |
| `TELNYX_API_KEY`                  |         | Telnyx's key, for texts and the number lookup.                                                            |
| `TELNYX_PUBLIC_KEY`               |         | The Ed25519 key a delivery's signature is checked with (32 bytes in base64).                              |
| `TELNYX_MESSAGING_PROFILE_ID`     |         | The messaging profile on the campaign; it carries the webhook address.                                    |
| `TEXT_NUMBERS_MAX`                | 49      | Ambaron's active numbers at most, 1 to 49.                                                                |
| `DEALER_TEXTS_PER_THREAD_PER_DAY` | 3       | Texts of ours in one thread in 24 hours, the first text and code's answers together.                      |
| `REACH_APPROVAL_HOURS`            | 24      | How long the buyer's YES to a text or a call question is taken.                                           |

## The owner's command

`npm run reaching` (`scripts/reaching.ts`, `scripts/reaching-lib.ts`), against the database `DATABASE_URL` names, with settings from the environment or `--settings <file>`; it prints fixed words and the numbers typed, never a setting's value.

- `numbers`: Ambaron's numbers and their state.
- `add-number <+1 and ten digits>`: records a number bought at Telnyx and put on the campaign; refused past `TEXT_NUMBERS_MAX` active numbers; a retired number comes back. It never buys or registers a number.
- `retire-number <+1 and ten digits>`: no new line is lent from it, and housekeeping lets its lines go.
- `add-phone <dealer id> <+1 and ten digits> --purpose sales|main --source <https page> [--texts]`: records a number the dealership publishes, with the page it is on and whether it takes texts. It is the only way a dealer's number is recorded today.

## What a run is told about a dealer who asked to talk or to text

The note's `stands` for a thread (`docs/pass.md`, `buyer_pass`) says only what the dealer asked: "asked to talk by phone" or "asked to text". For an open thread of the live pass code adds what Ambaron can do, from the settings that wire the two tools (`reachByPhoneOf` in `src/billing/pass-note.ts`, the same tests as `src/app.ts`: texts when `DEALER_TEXT` is not off; calls when `VOICE` and `LINE_LOOKUP` are not off and `VOICE_CALLBACK_NUMBER` is set), in the words of `PHONE_STANDS`: "; Ambaron can call it with call_dealer if the buyer asks, or the buyer can call it" or "; Ambaron works by email and does not call dealers, and the buyer can call it" for a call, and "; Ambaron can text it with text_dealer if the buyer asks" or "; Ambaron works by email and does not text dealers, and the buyer can call it" for a text. A closed thread or one of an ended pass gets neither.

## What the texts' sentences are

`src/reaching/wording.ts`: `firstDealerText`, `dealerTextAnswer`, `DEALER_TEXT_HELP`, `textQuestion` (with `shownText`'s two placeholders), `TEXT_ANSWERS`, and `CALL_ANSWERS`, the buyer's answers about a call (`docs/voice.md`). The tool's refusals are `FIRST_TEXT_REFUSED`, which the model reads and the buyer does not.

## Known limits of the texts

- **No dealer's number is found by code.** Numbers come only from the owner's command; reading a dealer's site for its sales number, as `OwnSiteReader` reads an address, is not built.
- **A first text is offered only by the model,** in the buyer's own run; nothing offers one when a dealer has not answered the email.
- **A dealer's words are not read for a quote or a question.** A quote typed in a text is kept and not stored as a quote; the answer asks for it in writing.
- **The day's cap counts the first text with code's answers,** so a dealer who texts three times in a day gets no answer to the third.
- **Quiet hours and dealers' send hours do not apply to code's answer to a dealer's own text**; the first text goes when the buyer says YES, at any hour of the dealer's.
- **Nothing tells the buyer when a dealer says stop by text;** the thread's email goes on.
- **A pair of numbers lent again can take a late reply to the earlier thread.** When a line is let go and the same pair of our number and the dealer's is lent to another buyer's thread, a reply the dealer meant for the earlier thread that arrives after the new line is lent is routed to the new thread: the reader does not keep Telnyx's `received_at`, and the event names no line.
- **A delivery report that arrives before its text is stored is lost.** Telnyx's report is matched to the stored outgoing text by its id and acknowledged either way; one that comes before the outbox has committed that row changes nothing, and the text's delivery stays unset.
- **An ask recorded before `inbound_basis` existed approves nothing** at a YES or a claim, since nothing says what the dealer had written when it was shown; the buyer asks again.

## Choices of the texts made here that Cameron should confirm

- A dealer's STOP by text stops texts to that number only, for every buyer, and not email or calls to the dealership.
- Code answers every dealer text (up to the cap) with the same request for a written price, rather than staying silent.
- The buyer's news of a dealer's text is once a thread a day and does not quote the dealer; its words and holds are in `docs/dealers.md`, "News of a dealer's text or call".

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
