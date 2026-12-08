# Repair shops: the contract

How Ambaron finds repair shops for one of an owner's saved vehicles, checks what it finds, keeps its own list of shops, asks the owner to approve calls to them, and hands each approved call to the voice engine once. The code is in `src/shops/`, the tables in `src/db/schema/shops.ts` with `drizzle/0089_shops.sql` and `drizzle/0090_shops_rights.sql`, the rule line in `src/agent/rules/shops.ts`. AGENTS.md rule 26 is this contract's rule.

What it is for: build step 4 of the restructure of 6 December (the owner's side). Cameron's decision of 8 December: shops are found with OpenAI's web search, because Google Places' terms bar saving business names and using its content with text-to-speech, the open place datasets had about a third of checked places closed in an independent test, and Apple's server API returns no phone number or hours. The lead's test of that day ran six Florida searches on `gpt-6.1-terra` with the `web_search` tool: 26 shops, every one with a number, for $0.22; 19 of 20 shops' own sites printed the number the model gave, and the one that did not was a shop the model had merged from two names. The research behind this piece is the step's research file (`shops.md` in the session's notes, not committed; moved into `output/research/` by the lead).

**What has met a live service.** Nothing, through this code. `src/shops/searcher-openai.ts` was written from OpenAI's web search guide, the Responses reference and the pricing page as read on 2026-12-08, and has sent no request. `src/shops/site-check.ts` has read no real page: its tests serve invented pages on `.example` names. No call has been placed: the voice engine is build step 3, and until it is merged the caller is a stand-in that calls nobody, or none at all. Keep this paragraph and the notices at the top of those two files true as more is run.

## Rules

1. **The model proposes and code decides.** `find_shops` takes a saved vehicle by the id `list_cars` gave, the job in the owner's own words and a ZIP code only when the owner's own messages hold it; code builds the search from stored fields. `ask_to_call_shops` takes shop ids from the owner's last cards and a purpose; code writes the question. No tool takes a shop's name, number, hours or price, and no tool places a call. The one time a tool takes is a booking's `when`, the owner's own words, which code checks against their messages and shows in the question before their YES (`docs/owner-agent.md`, "Booking a time").
2. **The search's answer is outside content.** It reaches code only, as a strict JSON value, and every shop in it is checked before anything is stored or shown (below). A shop is kept only when code can read its number as a US number and give it a clickable link. Every fact a card shows is code's own: the distance from the ZIP list, the hours from the shop's own page or the default, whether the shop's own site printed its number.
3. **A call is approved only by the owner's whole-message YES directly after the one fixed question**, or by another part's own approval through `approveFor` under its own origin (the repair job's). Never by the model's words.
4. **Each call is handed to the caller once.** A call the caller threw on is left `placing` and never placed again, because whether it was taken is not known (AGENTS.md rule 3's stance on unknown outcomes).
5. **A shop's "do not call" and a wrong number hold for every customer.** They are kept on the shared shop list, read again when a call is claimed, and a call to such a shop is refused before it reaches the caller.
6. **An outcome is final once stored.** `ShopCallResults.record` is idempotent by the call's id: a repeat records nothing and sends nothing new, and the database refuses any change to a stored outcome, the owner's role included.
7. **Members only.** Searching and calls are for a customer who may text (`mayTextFor`, the members gate's answer). A vehicle the plan does not cover for car work is refused (`coveredCar`, which the app wires to `isCarCovered`, `docs/owner-agent.md`, "The vehicles a plan covers"; a test that answers who is a member by itself covers every saved vehicle).

## The search

`ShopSearcher.search({ vehicle, job, zip, city, state, timeZone })` returns the shops or a failure in fixed words (`SHOP_SEARCH_FAILURES`, each with a numeric code).

- `OpenAIShopSearcher` (`SHOPS=openai`): one request to the Responses API on `SHOPS_MODEL`, with `tools: [{ type: "web_search", user_location }]` (an approximate location of country, city, region and time zone from the ZIP), `include: ["web_search_call.action.sources"]`, `max_tool_calls` from `SHOPS_MAX_TOOL_CALLS`, `store: false`, `text.format` a strict JSON schema, and `redirect: "error"`. The instructions are fixed (`src/shops/query.ts`), the ones the lead's test ran; the request holds only fields code read from stored rows, as one JSON value the instructions call data, and the owner's words reach it only as the job. One request and no retry, inside `SHOPS_SEARCH_TIMEOUT_MS`. Its cost is worked out from the usage the answer reports and the free check's price table, plus $10 per 1,000 web search calls (OpenAI's pricing page).
- `FakeShopSearcher` (`SHOPS=stand-in`): fixed made-up shops near the ZIP, for tests, the demo and the eval. Production refuses it.
- `SHOPS=off`: no service is built, the two tools answer that shops cannot be searched from here, and the outbox has no card renderer.

A search is keyed (`shop_searches.search_key`, 40 hex characters, from the event, the vehicle, the job and the ZIP), so a second try asks nobody: it finds the first's answer. A search a crash left `asking` is recorded as failed and never asked again. The day's caps are checked and the search started, as the owner, before the provider is asked: `SHOPS_SEARCHES_DAILY_MAX` searches and `SHOPS_DAILY_SPEND_MICROS` spent for everyone (`shop_lookups`, which names no customer), and `SHOPS_SEARCHES_PER_CUSTOMER_DAY` for one customer. A search whose cost is not known (still asking, or failed with none reported) counts in the day's spend at its ceiling (`searchCostCeilingMicros`: every web search call `SHOPS_MAX_TOOL_CALLS` allows, the request's most output, and 100,000 tokens of input, at `SHOPS_MODEL`'s price; $0.22 at the defaults), so searches started at once cannot pass `SHOPS_DAILY_SPEND_MICROS` together. The input allowance rests on the lead's test of 8 December (about $0.04 a search), with room many times over; it is a constant, not a setting.

## Code's checks

`checkShops` (`src/shops/checks.ts`) on every shop the answer names:

- **Number.** Read by libphonenumber-js, never by a pattern of ours; kept only as a valid US number in E.164 (`+1` and ten digits, area and exchange codes not starting with 0 or 1, as the database's CHECK holds too). libphonenumber cannot tell a US mobile from a fixed line (its FAQ: every US number is `FIXED_LINE_OR_MOBILE`), so nothing here says a number is not a mobile: the caller asks a line-type lookup (the port, below).
- **Link.** The shop's own website when it is a public https address, else the search's source page; a shop with neither is left out. A directory or map site (Yelp, Google, Yellow Pages and the like) is never taken as the shop's own site, only as a source.
- **Kind.** Independent, chain, dealer or unknown, as the search said; kept for the card's label only.
- **Closed.** A shop the search marked permanently closed is left out.
- **Distance.** From the ZIP code's centre to the shop's ZIP centre (`src/shops/distance.ts`, the `zipcodes` package already installed); past `SHOPS_RADIUS_MILES` it is left out. Said "about".
- **Duplicates.** One shop named twice is shown once (`src/shops/dedupe.ts`): the same number; or the same name and street reduced to letters and digits; or the same website host when the street or ZIP also agree. A host alone is not enough, because a chain's shops share one site (Overture's places matching compares the path too).
- **The nearest `SHOPS_RESULTS_MAX` are kept**; the rest are left out as `over_count`.

A shop left out is recorded by a code from `LEFT_OUT` (`no_number`, `not_us_number`, `bad_number`, `wrong_kind`, `closed`, `too_far`, `duplicate`, `no_link`, `over_count`), never by the search's words.

### The number on the shop's own site

With `SHOPS_SITE_READER=own-site`, `OwnShopSiteReader` (`src/shops/site-check.ts`) reads each kept shop's own site through the dealer reader's request (`OwnSiteReader.once` in `src/dealers/own-site.ts`, imported, not changed): our own agent name (`DEALER_SITE_USER_AGENT`), the robots file first, every address held to the public web, each request made once, a refusal or a bot check taken as the answer, no script run. At most two pages (the home page, then one contact page when the number is not on it), a pause of `DEALER_SITE_PAUSE_MS` before each request but the first, and a redirect followed only within the same site. When the page prints the number the search gave, the shop's number is marked confirmed (`phone_confirmed_at`), and the card says so. The mark stays when a later search finds the number again only while it names the same site (the same host, "www." aside); under another site, or none, the row takes that search's own check, so a new name or site is never shown as checked on a site that was not read for it. Off, every number is stored unconfirmed and the card says that too.

## Hours

Hours come only from what a shop's own page states in schema.org's terms (`openingHours` such as `Mo-Fr 08:00-17:00`, and `openingHoursSpecification`), read by code (`src/shops/hours.ts`). The search's free-text hours are never parsed into a call window. A shop whose page states none is given `SHOPS_DEFAULT_HOURS`, marked `default`, and its card says "Usual hours (not stated by the shop)". The default rests on nothing measured: no survey of US repair shops' hours was found.

A call's window (`ShopCallRequest.window`) is the first stretch within seven days, from the moment of approval, in which the shop is open on its own clock for at least 30 minutes (`callWindow`). A shop with no such stretch gets no call, and the owner is told.

## The shop list

`shops` is Ambaron's own list, the same for every customer, as `dealers` is: no customer id and nothing of a person, only a business's name, address, number, site, kind, hours, time zone and what calls to it came to. A shop is found again by its number in E.164, and a later search refreshes what the search and its site say. `asked_not_to_call_at` and `phone_bad_at` are set from a call's outcome (`asked_not_to_call`, `wrong_number`) and never cleared by code. Nothing sweeps the list.

The run role may read a shop's columns a card or a question shows and whether it may be called (id, name, street, city, zip, phone, `phone_confirmed_at`, `phone_bad_at`, website, `source_url`, kind, hours, `hours_source`, `time_zone`, `asked_not_to_call_at`, `closed_at`), and none of `checked_at`, `site_state`, `calls_count`, `last_outcome` or their times, which say what calls for other customers came to. It writes none of it.

A customer's own rows are `shop_searches` (a search and the shops it showed, by place), `shop_call_asks` (each question that asked to approve calls) and `shop_calls` (each call, approved, placing, placed, refused or done). Their runs may read them and write none: every write is owner-role code in `src/shops/store.ts`, which is on `test/architecture.test.ts`'s list of files that may use `systemRun`. Every link between them and to `actions` and `conversations` is paired with the customer id. `shop_lookups` is the day's record of what searches cost, with no customer and no shop; closed to the run role. A customer's three tables are in `DELETION_ORDER` (`src/deletion/rows.ts`), before `actions`; the shared list keeps the shops.

## The cards

A search's text (`shopCards` in its payload, which names the search alone) is put together by the outbox at send time from stored rows, in the customer's own scope (`src/shops/cards.ts`): the words before the cards, then for each shop its drawn picture and under it its place, name and link, then the closing that invites the calls. The picture is drawn on the server (`src/shops/card-render.ts`, satori and resvg with the site's own fonts, as the free check's card is) and goes to the texting provider's upload as bytes; nothing is fetched or kept. The texting provider joins consecutive text parts, so the last card's words and the closing go as one part. A card whose picture cannot be drawn goes as words.

The card is a plain stand-in, not a design: the shop's place and name, its kind, its distance, whether its number was checked on its own site, and its hours, in dark type on a light ground. The designed card is the lead's, with mocks first.

Each card carries the shop's link, because OpenAI's rule is that a result shown from web results carries a clickable source.

## The tools

Both are offered only at trust `customer`, neither is marked `acts` (neither reaches a shop or spends for the owner; only the gate places a call, on the owner's own YES), and both declare `endsRun`, because their texts are code's words and the owner's next step.

- `find_shops({ car_id, job, zip? })`. Refused, with nothing searched, when shops are off, the car is not one of the owner's saved vehicles, the owner may not text (`not_a_member`), the plan does not cover the vehicle (`vehicle_not_covered`), the job is not in the owner's own recent words (`job_not_in_owners_words`), a ZIP is given that their own messages do not hold (`zip_not_in_owners_words`), or there is no ZIP to search near (`zip_needed`; with none given, the ZIP of the owner's newest saved search is used). It runs the search, records and sends the text of cards, or that none was found, or that the search failed, and answers the model with the shops' ids, places and names and how many were left out.
- `ask_to_call_shops({ shop_ids, purpose, when? })`, where purpose is `quote`, `book` or `confirm_open`, and `when` is the owner's own time for `book` only. Records and sends the one fixed question, which names the time for a booking. Refused when a booking has no time (`book_needs_time`) or its time is not in the owner's own words (`time_not_in_owners_words`), when there is no search (`no_search`), a shop is not on the last cards (`not_shown`), another question that a YES answers is waiting (`other_question`), the calls would pass a cap (`capped`), or a shop cannot be called (`not_callable`).

A tool's answer is not kept from one run to the next, so the note of each run of the owner's own holds `last_shop_search` (`lastShopSearchForModel` in `src/shops/note.ts`, read in their scope): the job and, by place on the cards, each shop's `shop_id` and name of their newest finished search, the one `ask_to_call_shops` calls from. Nothing else of a shop is in it: no number, address, link or price. A real model told to call "the first two" in the next text had no ids without it.

The rule line (`SHOP_RULE_LINES.buyer`, one line with no digits) tells the model to use the two tools, never to type a shop's name, number, hours, price or opening itself, never to say a call was made or a price given until code has said so, and never to ask the owner to confirm a call in its own words.

## The approval

The question names each shop by place and name, the vehicle, the job and what the call is for (with the owner's time for a booking), and ends asking the owner to reply YES or NO. It is stored with a digest of what it showed (the shops, their numbers and marks, the vehicle, the job, the purpose, and a booking's time when there is one).

The gate `shop_call` (`shopCallGate`, `src/shops/call-gate.ts`) takes the owner's whole message, trimmed and lower-cased, against the Buying Pass end gate's two short lists (`PASS_END_YES_WORDS` and its NO list), and parses nothing else: "yes, and call the third one too" goes to the model like any text. It answers only a question that waits, was sent, is not older than `SHOPS_APPROVAL_HOURS`, with the owner's text received at or after it and no other text of ours between (`anotherTextBetween`, the Buying Pass's test). A YES or NO that does not directly follow the question gets the question again in full, and nothing is approved.

How a YES finds its own question when several parts ask one: the gate is registered after the Buying Pass's end gate and the dealer reply ask's gate, and `ask_to_call_shops` refuses to ask while either of their questions waits (`other_question`). So a YES here can only be to this question.

At a YES, the question's digest is worked out again from the rows as they are then; a change (a shop that asked not to be called, a number marked wrong, a shop closed, a number changed) approves nothing and tells the owner. The plan is asked again: a vehicle it no longer covers (`coveredCar`, for the search's vehicle) approves nothing and tells the owner so (`SHOP_WORDS.notCovered`). The caps are asked again: `SHOPS_CALLS_PER_DAY` in 24 hours and `SHOPS_CALLS_PER_MONTH` in 30 days, counting every call not refused. Then a call is stored for each shop with its window, approved, and the gate places them. A NO voids the question and says so. A newer question voids one that waited. The gate is asked again when its event is retried: it finds its own answer and the calls it approved, sends the one and places those still approved, and nothing twice.

## The shop-call port

The types are the lead's, word for word (`src/shops/caller.ts`), and build step 3 builds its caller against them:

```ts
export type ShopCallPurpose = "quote" | "book" | "confirm_open";
export interface ShopCallRequest {
  callId: string;
  customerId: string;
  shopId: string;
  phoneE164: string;
  purpose: ShopCallPurpose;
  vehicle: {
    year: number;
    make: string;
    model: string;
    trim: string | null;
    mileage: number | null;
  };
  job: string;
  firstName: string | null;
  window: { notBefore: string; notAfter: string };
}
export type ShopCallRefusal =
  | "do_not_call"
  | "mobile_number"
  | "outside_window"
  | "cap_reached"
  | "not_configured";
export type ShopCallOutcome =
  | { kind: "quoted"; amountCents: number | null; summary: string; transcriptId: string }
  | { kind: "booked"; when: string; summary: string; transcriptId: string }
  | {
      kind:
        | "no_answer"
        | "voicemail"
        | "busy"
        | "wrong_number"
        | "closed"
        | "refused_ai"
        | "asked_not_to_call";
      transcriptId: string | null;
    }
  | { kind: "failed"; cause: string };
export interface ShopCaller {
  place(
    request: ShopCallRequest,
  ): Promise<{ accepted: true } | { accepted: false; refusal: ShopCallRefusal }>;
}
export interface ShopCallResults {
  record(callId: string, outcome: ShopCallOutcome): Promise<void>;
}
```

Who does what. This part decides that a call may be made (the owner's YES, the caps, the shop's own "do not call", a window inside its hours) and hands each call to `place` once, by its `callId`. The caller places it: it refuses a number on the do-not-call list, a mobile line (FCC 24-17: an AI voice call to a cell number needs the called party's prior express consent), a time outside the window or its own caps, and says why; it names Ambaron at the call's start; it reports each outcome through `ShopCallResults.record`, once.

Before `place`, the call is claimed under the customer's lock with its checks asked again (the shop's marks, its number unchanged, and for a call from the thread the question's digest and the plan, which must still allow shop calls (`mayUse`) and still cover the search's vehicle (`coveredCar`)): a failed check refuses the call as `do_not_call` or `changed` (our own refusal, which the port does not name and the database does) and the caller is never asked. A call claimed at or after its window's end (`notAfter`) is refused as `outside_window` the same way, so a placing put off past its window never reaches the caller, whichever caller is wired.

- Step 3's `VoiceShopCaller` (`src/voice/shop-caller.ts`, `docs/voice.md`) whenever the voice engine can place calls (`VOICE` and `LINE_LOOKUP` set) and `VOICE_CALLBACK_NUMBER` is given, whatever `SHOPS_CALLER` says; it reads the shop's name from the list (`shopNameOf` in `src/shops/store.ts`), and the engine hands each shop call's outcome to `ShopCallResults` (`shopResultsDelivery`). Otherwise one of the two below.
- `NoShopCaller` (`SHOPS_CALLER=off`, the default) refuses every call as `not_configured`, so an approved call is recorded refused and the owner is told, never left waiting.
- `FakeShopCaller` (`SHOPS_CALLER=stand-in`) calls nobody, accepts every call or answers what a test tells it, and keeps each request. Production refuses it.

`firstName` is always null in this build: no question asks the owner whether a shop may be told their name, and the decision of 29 November names no first name to a dealer at the start.

### Outcomes

`ShopCallResultsService` (`src/shops/results.ts`) is this part's `ShopCallResults`, built by the app as `app.shopResults` for step 3's caller. A report is checked as outside content: the call's id a uuid of ours, the outcome's shape by zod, an amount as whole cents, a booked time as a date, a summary at most 4,000 characters. An outcome is taken only for a call handed to the caller (`placing` or `placed`), and `booked` only for a call whose purpose is `book`. Anything else throws `ShopCallReportRefused` and records nothing. A recorded outcome counts on the shop's row (`calls_count`, `last_outcome`), sets `asked_not_to_call_at` or `phone_bad_at` for those two kinds, and for a call from the thread records one fixed text that tells the owner (`SHOP_WORDS`), dispatched at once; a quoted or booked call's summary is shown only inside the fixed "Notes from the call" line, trimmed to 280 characters. That line is the shop's and the voice engine's words, so a later run is shown the text without it (`withoutCallNotes` in `src/agent/context.ts`): a text of ours reaches the model as its own speech, and a shop's dictated words must not. The stored text and the call's row keep it.

## The service, for the repair job

`ShopService` (`src/shops/service.ts`) is the whole API another part uses. The app builds it when `SHOPS` is not `off` (`app.shops`).

- `findShops({ customerId, claim?, searchKey, carId, vehicle, job, zip, text? })` returns `found` (the shown shops with `shopId`, `place`, `name`, `miles` and `link`, and the codes left out), `failed`, `capped` or `no_zip`. Without `text`, nothing is texted: the repair job shows the shops its own way. `searchKey` is 40 hex characters (`idempotencyKey`), and a second call with it asks nobody.
- `approveFor({ customerId, origin, originRef, shopIds, purpose, vehicle, job })` stores approved calls that another part approved by its own means. `origin` is a lower-case word of that part's (`repair_job`), never `text`, which is the thread's own and refused; `originRef` is that part's own id for the job, up to 100 characters. The caps, the shops' marks and each window are asked as at a YES.
- `placeApproved(callIds)` hands each approved call to the caller once. Calling it twice places once.
- `afterOutcome(tx, call, outcome, now)`, asked in the owner transaction that first records a call's outcome, for every origin. The app gives it `recordSavingOnBooking` (`docs/owner-agent.md`, "The yearly tally"), so a saving is written with its booking or not at all.
- The hooks: `ShopCallHook` (`refused(call, refusal)`, `outcome(call, outcome)`), given to the service by origin (`overrides.shopHooks` in `src/app.ts`). An outcome or a refusal of another part's call goes to its origin's hook and no text goes to the owner from here; the hook is asked again with the first stored outcome when the caller repeats a report, so it must be idempotent by the call's id.
- `callFacts(callId)` returns a call's number and the list's marks now, for step 3's caller to read before dialling.
- The repair job (`src/repair-jobs/shops-work.ts`, `docs/repair-job.md`) is the one part that uses it so far: its origin is `repair_job`, its reference the job's id, and `approveFor` finds the calls already stored for an origin and a reference, under the customer's lock, and stores nothing more, so a second approval of the same job is the first's answer. `ShopStore.contactsOf` gives a job's page each shop's number, town and ZIP, and `ShopStore.callsOfOrigin` each call's state, so the job knows when its calls are all final. `ShopStore.refuseOrigin(origin, originRef)` refuses, as `changed` and under the customer's lock, every call of that origin and reference still approved and not handed to the caller, for a job whose approval ended before its calls were placed; it answers the ids it refused, tells nobody, and leaves a call already with the caller as it is.

## Settings

| Setting                           | Default             | What it is                                                                                        |
| --------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------- |
| `SHOPS`                           | `off`               | `off`, `stand-in` or `openai`; production refuses `stand-in`, and `openai` needs `OPENAI_API_KEY` |
| `SHOPS_MODEL`                     | `gpt-6.1-terra`     | The model that runs the web search                                                                |
| `SHOPS_MAX_TOOL_CALLS`            | 6                   | `max_tool_calls` on the request                                                                   |
| `SHOPS_SEARCH_TIMEOUT_MS`         | 90,000              | One search's deadline                                                                             |
| `SHOPS_SEARCHES_DAILY_MAX`        | 300                 | Searches in a UTC day, for everyone                                                               |
| `SHOPS_DAILY_SPEND_MICROS`        | 10,000,000          | Spend in a UTC day, for everyone ($10)                                                            |
| `SHOPS_SEARCHES_PER_CUSTOMER_DAY` | 5                   | One customer's searches in a day                                                                  |
| `SHOPS_RESULTS_MAX`               | 3                   | Shops shown from one search (1 to 5)                                                              |
| `SHOPS_RADIUS_MILES`              | 25                  | Farthest shop shown, by ZIP centres                                                               |
| `SHOPS_DEFAULT_HOURS`             | `Mo-Fr 08:00-17:00` | Hours for a shop whose page states none                                                           |
| `SHOPS_SITE_READER`               | `off`               | `own-site` reads each shop's own site; needs `DEALER_SITE_USER_AGENT`                             |
| `SHOPS_CALLER`                    | `off`               | `off` or `stand-in`; production refuses `stand-in`                                                |
| `SHOPS_CALLS_PER_DAY`             | 5                   | One customer's calls in 24 hours                                                                  |
| `SHOPS_CALLS_PER_MONTH`           | 20                  | One customer's calls in 30 days                                                                   |
| `SHOPS_APPROVAL_HOURS`            | 24                  | How long the question can be answered                                                             |

## Tests this contract needs

`test/shops-search.test.ts` (number, hours, window, distance, duplicates, the checks and their codes, the site reader with a held web, the searcher's request and failures, the settings), `test/shops-calls.test.ts` (the whole way through the harness: cards, question, YES, NO, a YES not directly after, outcomes once, bad reports, booked time, do-not-call across customers, no caller), `test/shops-tools.test.ts` (the tools' refusals, another origin's approval and hook), `test/model-text.test.ts`, `test/tool-args.test.ts`, `test/units.test.ts`, `test/trace.test.ts`, `test/architecture.test.ts`, `test/db-rights.test.ts`, `test/deletion-coverage.test.ts`, `test/deletion-rows.test.ts`, `test/config.test.ts`; and the eval's `scripts/eval-scenarios/55-shops.json`, run with `--dry-run` only.

## Choices made here that Cameron should confirm

- **The default hours**, Monday to Friday 8 to 5, for a shop whose page states none. Nothing measured stands behind it; it only bounds a call's window.
- **Distance between ZIP centres**, said "about", in place of a street-level distance, which needs a geocoder (a new vendor).
- **No first name to a shop.** The caller is given `firstName: null`; a booking may need a name, and asking the owner for it is a later question.
- **The caps:** three shops a search, 25 miles, five searches and five calls a customer a day, twenty calls in 30 days, 300 searches and $10 a day for everyone.
- **The stand-in card**, which is no design.

## Known limits

- Two texts at the same instant: the approval's test is strict (`sentAt > from`), so a YES at the exact millisecond of another text of ours is matched as a direct answer. The Buying Pass's gate shares it.
- A call left `placing` after the caller threw is never placed again and never told; the owner hears nothing of it.
- A shop the search marks closed is left out, but a `closed` outcome from a call does not set the shop's `closed_at`: the shop is only marked by its last outcome.
- Distance is between ZIP centres, so a shop just over a ZIP line can read as farther or nearer than it is.
- The search's answer is trusted for the shop's name, address and kind once the number and link pass; a model that merges two shops (as once in the lead's test) shows one card with one of their names. The site reader's check of the number is the only guard, and it is off by default.
- The full eval's dry run crashed once in V8's WebAssembly code (`UnregisterWasmAllocation`), in a watch scenario before any shop scenario ran, and passed whole when run again (every scenario, the four of `55-shops.json` among them, exit 0). The crash is outside this part and was not reproduced.
