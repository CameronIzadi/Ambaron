# Recalls: the contract

How Ambaron reads the safety agency's recall campaigns for a car's model year, make and model, and hands a clean, typed answer on. The code is in `src/recalls/`. It is built on the shape of listings (`docs/listings.md`): a provider behind a desk, cleaned once, errors in fixed words, a daily cap.

What it is for: on the Plus plan a card carries one line of red flags that code works out from stored fields, never a model, and one flag is the recalls NHTSA lists for the car's model year, make and model (decided by Cameron on 2026-11-29). This contract covers everything up to the clean answer, and where the desk is asked ("Where the lookups are made"). The card's wording and how the answer is stored on a listing are in `docs/listings.md` ("Red flags", "Stored rows").

The provider is NHTSA's public recalls API (`https://api.nhtsa.gov`, keyless, read-only GET requests). Its documentation (nhtsa.gov/nhtsa-datasets-and-apis, the Recalls section) was read on 29 November 2026, together with its terms of use, the recalls page, the recall data dictionary and vPIC's documentation. The same day one investigation made about forty keyless requests to the API by hand, outside this code: `recallsByVehicle` for a handful of model years, makes and models and their spellings, the helper lists of years, makes and models, and one lookup by campaign number.

**What has met the live service.** Nothing, through this code. The adapter in `src/recalls/nhtsa.ts` was written from the documentation and from what that investigation recorded, and no request has been sent by it to NHTSA. Not known, because nothing showed it: how a model NHTSA knows with no recall at all answers (no such model was found to try; the adapter takes a 200 with no results as known with nothing listed); whether a 400 always means a name NHTSA does not know; whether NHTSA reads `+` in a query as a space (the adapter sends `%20`); the rate limits, which NHTSA does not publish for this API; and whether the API's data is refreshed daily, as the recall data files are. Keep this paragraph and the notice at the top of `src/recalls/nhtsa.ts` true as more is run.

## Rules

1. **A recall record is outside content.** A manufacturer wrote it and a public agency passed it on. Only the four fields named under "Fields taken" are read from a record, each held to a strict form. No free text of a record (its summary, consequence, remedy, component, notes or manufacturer) is ever read, stored, logged, returned or given to a model: nothing here needs it.
2. **Only `RecallDesk` calls a provider.** A provider returns its records as they came, and the desk is the one place that cleans them. A provider throws `RecallLookupError` with fixed wording, the HTTP status when there was one and one of `RECALL_CODES`, never the provider's or the runtime's own words. The desk keeps such an error's words and replaces any other error's with its own.
3. **The answer is about a model year, make and model, never about one car.** NHTSA has no public API that says whether one VIN has an open recall: its documented, keyless API answers only by model year, make and model, and nearly every campaign covers only some cars of a model year (51 of 53 summaries in the five 2019 models the investigation read say "is recalling certain"). So what may be claimed is "the safety agency lists N recall campaigns for this model year, make and model", and that a campaign carries a do-not-drive or park-outside advisory for some cars of it. On a card, a Plus buyer's flag says the first only when the second holds (`FLAG_RECALLS=park_warning`, the default; `docs/listings.md`, "Red flags"); and when a Plus buyer asks about a car, the count of campaigns listed for its model year is given to the run as a fact of its own (`recalls_listed_for_model_year` in `car_details`), whether or not the card flags it, with null for a count of null or 0. What may never be claimed, on a card, in a reply or anywhere a buyer reads:
   - that this car has an open recall, or that it has none ("no open recalls", "recall-free");
   - "no recalls" from a zero, or from a miss (`not_matched`): a zero can be a spelling NHTSA did not match;
   - "no do-not-drive warning" or "no park warning" from a false `parkWarning`: the investigation found the flags missing on older campaigns that NHTSA's own do-not-drive list names (the 2001 to 2002 Honda Accord);
   - that a recall was fixed, or that the dealer must fix it before the sale;
   - that NHTSA checked, vouches for or endorses the listing or Ambaron. NHTSA's terms disclaim the data's accuracy and completeness.
4. **A failure is never a zero.** The desk's result keeps three outcomes apart, `listed`, `not_matched` and `not_asked`, so that a lookup that could not be made, or a name NHTSA did not know, can never be read as a model with no recalls. The desk never throws: the provider's call and the reading of its answer are inside one boundary, so anything thrown while the records are read (a provider other than the JSON one could hand over a record whose field throws when read) is `not_asked` with the reason `failed`, in the desk's fixed words, is not cached, and frees the lookup for the next caller. Every caller waiting on that lookup gets the same failure.
5. **One attempt a lookup, with the names as stored.** The investigation found that hyphens and spaces matter ("CR-V" matches and "CRV" does not; "F-150", "Model 3" and "Grand Cherokee" match as written) and that only letter case is forgiven. The desk asks with the stored make and model as they are, trimmed, and guesses no other spelling: a miss is `not_matched`.
6. **Requests are capped in code.** NHTSA charges nothing; the cap is there so that a fault cannot hammer a public service. Past `RECALLS_DAILY_MAX` requests in a UTC day, the desk answers `not_asked` in fixed words and logs one fixed line once a day.
7. **No model, no buyer, no database.** The desk takes a query and a clock. Nothing in `src/recalls/` imports the database, a model, a tool or anything of a customer.

## The interface

```ts
export interface RecallQuery {
  year: number;
  make: string;
  model: string;
}
export type RecallAnswer = { kind: "records"; records: unknown[] } | { kind: "not_matched" };
export interface RecallProvider {
  readonly name: string;
  byVehicle(query: RecallQuery): Promise<RecallAnswer>; // throws RecallLookupError
}
export interface RecallFacts {
  matched: boolean;
  campaigns: number; // distinct vehicle campaigns
  parkWarning: boolean; // any counted campaign with parkIt or parkOutSide the boolean true
  newestReportedOn: string | null; // YYYY-MM-DD
  checkedAt: Date; // when the provider was asked
}
export type RecallResult =
  | { outcome: "listed"; facts: RecallFacts & { matched: true } }
  | { outcome: "not_matched"; facts: RecallFacts & { matched: false; campaigns: 0; parkWarning: false; newestReportedOn: null } }
  | { outcome: "not_asked"; reason: "off" | "over_cap" | "bad_query" | "failed"; message: string; status?: number; code: RecallCode };

class RecallDesk {
  get connected(): boolean;
  requestsToday(): number;
  lookUp(query: RecallQuery): Promise<RecallResult>; // never throws
  lookUpCampaigns(query: RecallQuery): Promise<RecallCampaignsResult>; // never throws
}
export interface RecallCampaign {
  campaign: string; // 19V865000
  reportedOn: string | null; // YYYY-MM-DD
  parkWarning: boolean;
}
export type RecallCampaignsResult =
  | (RecallResult & { outcome: "listed"; list: RecallCampaign[] })
  | (RecallResult & { outcome: "not_matched" | "not_asked" });
```

The seam says "not matched" as a value of its own (`{ kind: "not_matched" }`) beside the records, not as an empty list, so that the adapter's reading of a 400 cannot be confused with a known model that lists nothing.

A `listed` answer may have `campaigns: 0`: a known model with no campaign listed, or one whose list holds only equipment campaigns. The `not_matched` facts carry zeros only because nothing was counted; a caller that stores them keeps `matched: false` with them, and words nothing about recalls from them.

`RECALL_CODES` are ours, since NHTSA gives none: `unreachable` 1, `timeout` 2, `refused` 3 (a status this code does not take), `unreadable` 4 (not the documented shape), `tooLong` 5, `notHttps` 6, `failed` 7, and for a lookup not asked `off` 20, `overCap` 21, `badQuery` 22.

How the NHTSA adapter maps this:

- `byVehicle` is one `GET /recalls/recallsByVehicle?make=..&model=..&modelYear=..`, the parameters in that order, built with `URLSearchParams` and with each `+` it writes for a space turned into `%20` (it writes a real `+` as `%2B`). Make and model go in as given, trimmed. No key, no header but `accept: application/json`, no redirect followed.
- One request, 10 seconds, no retry. At most 1,000,000 bytes of an answer are read, as a stream, and a longer one is an error.
- A 200 gives `records` only when its body is the documented envelope (`{"Count": n, "Message": "...", "results": [...]}`) with `Count` a whole number equal to the length of `results`. In every answer the investigation recorded, `Count` was the number of records returned (8 and 8 for the 2019 Honda CR-V, 16 and 16 for the 2002 Accord); that it always is has not been confirmed by NHTSA's documentation or by more of the live service. A body with no `Count`, or a count that disagrees with its list, may be a list cut short, and what the adapter returns is cached, so it is an error. The message is never read.
- A 400 is `not_matched` only with the whole body seen for an unknown name: `Count` 0, `Message` exactly "Results returned successfully" (compared, never kept) and an empty `results`. The investigation saw NHTSA answer an unknown spelling, a missing model year and an impossible one (1899) that way. A miss is cached, so a 400 with any other body is an error.
- Any other status, a body that is not the documented shape, a network error and a timeout are each a `RecallLookupError`. When the headers had come and the body then broke off or ran out of time, the error keeps the HTTP status.

## Fields taken

From each record, and nothing else: `NHTSACampaignNumber`, `ReportReceivedDate`, `parkIt`, `parkOutSide`.

Cleaning:

- At most 500 records are read from one answer (the investigation's longest list was 30).
- A record that is not an object, or whose `NHTSACampaignNumber` is not a string of exactly two digits, one capital letter and six digits (`19V865000`), is dropped and the rest kept.
- Only vehicle campaigns are counted: those with `V` as the third character. The endpoint also returns other companies' recalls of replacement equipment, such as aftermarket lamps (`06E023000`; 11 of the 16 records for the 2002 Honda Accord). That `V` marks a vehicle campaign and `E` equipment was observed in NHTSA's answers on 2026-11-29; no NHTSA page read that day states it.
- Each campaign is counted once, by its number, however many times it is listed.
- `parkWarning` is true when any counted record has `parkIt` or `parkOutSide` as the boolean `true`. A string, a number or a missing key is not a warning. Older records lack both keys.
- `ReportReceivedDate` is read strictly as `DD/MM/YYYY` (the API writes the day first: "05/12/2019" is 5 December 2019, which fits that campaign's remedy starting in January 2020; the flat file's dictionary says YYYYMMDD, and the API differs). A date in any other form, or one that does not exist (31 June), is no date. `newestReportedOn` is the newest date among the counted campaigns.
- `parkIt` is taken to be the API's name for the flat file's "Do Not Drive" advisory from the names alone; not confirmed.

## The campaigns behind a count

`lookUpCampaigns` is the same lookup as `lookUp`, from the same cache, under the same cap and with the same three outcomes, with the counted campaigns beside a `listed` answer (`campaignsFrom`): exactly the campaigns `facts.campaigns` counts, each once, from the same four fields and nothing else. A campaign listed more than once carries the newest report date among its records and a warning when any of its records has one. The list is newest report first, then by campaign number, so its order never depends on the provider's. A `not_matched` or `not_asked` answer has no list: neither is ever an empty one. `lookUp`'s callers get exactly what they got before. It was added for the owner's alerts (`docs/owner-alerts.md`), which need to know which campaigns are new since the last lookup, and the owner agent's recall answers build on it. Like the count, an entry is a campaign listed for a model year, make and model, never one open on a given car. Tests: `test/recalls-campaigns.test.ts`.

## The cache and the cap

**The cache.** Many buyers' cars share a model year, make and model, so the desk keeps each answer in memory for a day from when it was asked, keyed by the year and the make and model in lower case, written as a JSON tuple (`[2019,"honda","cr-v"]`) so that no name can hold a separator that makes two queries one key (joined with `|`, make "A|B" with model "C" and make "A" with model "B|C" were one): a `listed` answer and a `not_matched` one alike. A failure is not kept, so the next lookup asks again. It holds at most 5,000 answers and puts out the oldest when full. Two lookups of the same car at once make one request. A kept answer keeps the `checkedAt` of when it was asked, and is handed out as a copy. The cache is per process and is lost on restart: what that costs is one request again for each model year, make and model looked up after a restart, inside the day's cap. Several server processes would each keep their own.

**The cap.** `RECALLS_DAILY_MAX` requests a UTC day (default 300). A request counts when it is made, whether it then succeeds or fails; a cached answer, a refused query and a lookup with no provider count nothing. The count is kept in memory in the desk, and restarts with the process, so a server restarted in a day may make up to the cap again: a known limit, accepted because a database ledger would add a table and NHTSA charges nothing. Over the cap the desk answers `not_asked` with the reason `over_cap` and logs, once a UTC day:

```
recalls: the daily cap of 300 requests is reached for 2026-11-29; lookups are refused until midnight UTC
```

A cap of 0 asks nothing at all.

**A query the desk refuses before asking** (`bad_query`): a model year that is not a whole number from 1949 (the first of NHTSA's own list of years) to next year, or a make or model that is not a string of 1 to 60 characters once trimmed, or holds a control or invisible character.

## The stand-in

`FakeRecalls` (`src/recalls/fake.ts`) holds made-up answers in memory and reaches nothing. Every campaign number, date and sentence in it is invented. It answers in NHTSA's raw record shape, free text included, so that the desk's cleaning is exercised. Its answers, the same every time, fit the stand-in listings' cars:

- Honda CR-V 2019: three vehicle campaigns, one with a park-outside advisory, plus an equipment campaign and a record with a number where its campaign number should be, neither of which counts. Newest report 2022-08-22.
- Honda CR-V 2020: two campaigns, one listed twice. 2021: two, one with a do-not-drive advisory. 2022: three, one with a date in another form. 2023 and 2024: one each.
- Toyota RAV4 2020 to 2025: matched, with no campaign listed.
- Anything else, the Mazda CX-5 among them: not matched.

A test can set an answer for any model year, make and model (`setAnswer`, with raw records or `"not_matched"`), make the next lookup fail once (`failNext`, by default as the adapter fails when the provider is down, or with any error), and read the queries it was sent (`queries`, `calls`). `fakeRecord` builds a record in the raw shape. Production refuses it.

## Settings

`RECALLS` (`nhtsa` or `stand-in`; unset means the stand-in outside production and off in production, as `LISTINGS` does; production refuses `stand-in`, in `checkFeatureSettings` and again where `src/app.ts` wires it), `NHTSA_BASE_URL` (must be https; default `https://api.nhtsa.gov`), `RECALLS_DAILY_MAX` (a whole number from 0 to 10,000; default 300). NHTSA needs no key, so there is no key setting. All three are in the plan's features' section of `src/config.ts` and `.env.example`.

`src/app.ts` builds the provider and the desk, and hands the desk to the runner, which puts it on the tool context as `recalls`, and to the scheduled check. A test may pass its own provider (`recallProvider`) or the desk's log (`recallsLog`).

`RECALL_LOOKUPS_AT_SAVE` (a whole number from 0 to 5; default 3) and `RECALL_LOOKUPS_PER_CHECK` (from 0 to 10; default 3) cap the lookups of one save and of one check ("Where the lookups are made"). Both are in the same section.

## Where the lookups are made

Only for a buyer whose plan has red flags (`entitlementsFor(...).redFlags`, Plus), and only when the desk is connected: a Free buyer costs no lookup, since nobody would see the answer. Two places, both outside any transaction, as the statistics calls of listings are made (`docs/searches.md`):

- **At a save or a change of a search** (`recallsForFirstCards` in `src/searches/tools.ts`): for the distinct model year, make and model of the cars that will be the read-back's cards, at most `RECALL_LOOKUPS_AT_SAVE`. The first `not_asked` stops the lookups, since the buyer is waiting for the read-back, with one line in the desk's fixed words on the run's record; it never fails the save. The answers are stored on every first result of each looked-up group when the rows are inserted, in the buyer's scope: the run role may insert the three columns and can never update them. A retried event that finds its recorded text makes no lookup.
- **At a scheduled check** (`lookUpRecalls` in `src/searches/check.ts`, as the owner role): for the cars the check's event is likely to offer or tell of that have no `recalls_checked_at` yet, a likely price drop first (a car stored before the buyer was on Plus, say) and then the likely new cars, at most `RECALL_LOOKUPS_PER_CHECK` distinct groups. The first `not_asked` stops the lookups of that check and fails nothing. The answers are written in the check's own transaction by `recordRecalls` in `src/listings/store.ts`, on every row of the search of that group with no answer yet.

What is stored (`recallsToStore`): `listed` stores the campaign count, the park warning and `checkedAt`; `not_matched` stores a null count, a null park warning and `checkedAt`, so that it is not asked again at every check and no flag is shown; `not_asked` stores nothing. A lookup is by the stored `year`, `make` and `model` exactly as they are, and two spellings are two groups.

A third place, for vehicles an owner saved rather than cars for sale, is the owner's alerts (`docs/owner-alerts.md`): housekeeping looks up each distinct model year, make and model of the saved vehicles about once a week, through `lookUpCampaigns` below, on every plan.

**An answer is never refreshed.** Once a row has `recalls_checked_at`, nothing asks about it again: the check asks only about rows with none, and the check's refresh of a car's facts leaves the three columns alone but for the one exception below. So a recall NHTSA lists after the row was stored is not seen until the car is stored again (a new search, or a new row after the old one ran out). The one exception: when the check's refresh finds that the provider now gives a row another model year, make or model, it clears the row's three recall columns in the same owner-role write and the row is looked up again as its new group (`refreshListings` in `src/listings/store.ts`), since an answer for another model year would be wrong.

## Tests this contract needs

The adapter (`test/recalls-nhtsa.test.ts`, with its own `fetch`): its notice says it has not met the live service; the request's address and parameters, for a hyphen, a space, an ampersand, a `+` and names with spaces around them; a 200 with records, returned as they came; a 200 with no results; a 200 with no count, or a count that is not a whole number or disagrees with its list, as unreadable and never cached by the desk; a 400 with the whole zero-count body as not matched, and a 400 missing any part of it, or with another message, as an error; the status kept when the body breaks off after the headers; a 400 with another body, other statuses, a body that is not JSON or not the documented shape, an oversize body (with and without a declared length, and stopped soon after the bound), a timeout, a body that stops arriving and a network error, each as a fixed-wording error holding none of the provider's words; https only; no redirect followed.

The desk (`test/recalls-desk.test.ts`): every odd form of a campaign number dropped and the rest kept; the `V` pattern; duplicates counted once; the park flags as `true`, `false`, a string, a number and absent; the date in `DD/MM/YYYY` and in other forms, and days that do not exist; the bound on records read; no free text in anything returned or logged; a miss kept apart from a known model with no campaign; one attempt with the names trimmed; a failure never read as zero, and not kept; an answer of another shape read as a failure; an answer, an error or a query whose fields throw when read, as `failed` for both of two callers at once, not kept, and the key freed; off with no provider; a query refused before asking; the cache's hit in any letter case, two queries kept apart whose names hold a separator or a quote, its expiry after a day, its bound and one request for two lookups at once; copies handed out; the cap, its one log line a day, its restart at midnight UTC and a cap of 0.

The stand-in (`test/recalls-fake.test.ts`): its fixed answers and its helpers. Where the lookups are made (`test/recalls-lookups.test.ts`): as `docs/searches.md`, "Tests this contract needs", lists them. The settings (`test/config.test.ts`): defaults, `.env.example`, the stand-in refused in production, values refused by name and never by value. The wiring and the boundaries (`test/recalls-wiring.test.ts`): the stand-in by default, NHTSA at the address set, the cap from its setting, a provider passed by a test, off in production and the stand-in refused there; no file outside `src/recalls/` but `src/app.ts` names a provider; only the desk calls one; nothing in `src/recalls/` imports the database, a model, a tool or anything of a buyer.

## Choices made here that Cameron should confirm

- Vehicle campaigns are counted by the `V` in the third place of the campaign number, a pattern observed and not stated by NHTSA; equipment campaigns are left out of the count.
- A daily cap of 300 requests to NHTSA, counted in memory.
- A day's cache in memory, per process, of at most 5,000 answers, misses included.
- A 200 with no results is taken as a model NHTSA knows with nothing listed, though no such answer has been seen.

## Known limits

- No per-VIN status exists in NHTSA's public API. The answer is about a model year, make and model, and the counts include campaigns that may not apply to this car. NHTSA's VIN lookup is a web tool and a bulk web form, not a documented API, and it is not used: calling its internals would be using the system "for other than its intended purposes", which NHTSA's terms forbid.
- An unknown spelling is a miss. The listing provider's make and model do not always match NHTSA's: "C-Class" against NHTSA's "C300", "Silverado" against "SILVERADO 1500". NHTSA's own lists of names (`products/vehicle/models`) were found unusable: truncated, with duplicates, missing models that do have recalls (no CR-V for 2019), and listing names that `recallsByVehicle` then refuses ("CIVIC HATCH"). No other spelling is tried.
- The park flags are incomplete for older campaigns, so a false `parkWarning` says nothing.
- The cache and the cap are per process and lost on restart.
- An answer stored on a listing is never refreshed: a recall listed after the row was stored is not seen until the car is stored again. It is cleared and asked again only when the provider changes the row's model year, make or model.
- A save stops its lookups at the first that could not be made, so its other groups go without an answer. A first result is looked up only when it is of a read-back card's group: a check never offers a first result as news, so one that `show_matches` shows later carries no recall flag unless its price drops and a check looks it up then, or another row of its group in the same search was looked up.
- Units affected, dates of manufacture and the owner-notification date are not in `recallsByVehicle`, and are not used.
