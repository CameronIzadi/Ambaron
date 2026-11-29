# Listings: the contract

How Ambaron reads car listings from a provider, keeps the few it needs, and turns one into the card a buyer sees. The code is in `src/listings/`. It is built on the shape of the products feature it replaced, since removed (a provider behind a desk, stored rows, wording written by code).

The provider is Visor's public API (`https://api.visor.vin/v1`, bearer key, read-only GET requests). Its documentation was read on 27 November 2026.

**What has met the live service.** A hand-written probe on 27 November 2026 made a listing search, a search limited to the last 24 hours, a recheck by VIN and a price-statistics call, and they answered as documented (see "What the probe showed"). On 28 November 2026 the adapter in `src/listings/visor.ts` ran against Visor's live API, through this code on one machine with a local PGlite database (see "What the live runs showed"):

- `search`: listing searches with makes, models, a list of years, inventory classes (used alone, and used with certified), a price limit, a postal code with radii of 50, 75 and 150 miles, newest first, with the `fields` projection. The first answer matched 346 cars and 20 were stored. Cost came from the response headers: usage class `listing_search`, 2,000 micros each, 11 calls in all.
- The scheduled check's calls: four checks, each of two listing searches. One asks for the newest cars, with the search's filters and `listed_after`, newest first, 50 to a page (no check read a second page). The other is the recheck by VIN of the shown cars and the backlog, which sends `vin` and no other filter.
- `priceStats`: 3 calls, usage class `facet_counts`, 3,000 micros each, each answering with a median and a count (62, 33 and 26 similar cars).
- Not run: a later page (`offset`); any error answer (429, 503, 400); `meta.warnings`; a recheck that came back with a car no longer for sale.
- Not run either: the two fields `estimated_dealer_fees` and `fee_disclosure`, which were added to the `fields` asked for on 29 November 2026, after these runs, from Visor's documentation alone (its OpenAPI description and its glossary, read that day). No request that names them has been sent to Visor, so whether it returns them for the fields asked at the ordinary listing-search class, in what form, and how often either is filled is not known.

**What has met the texting provider with a photo.** On 29 November 2026 at 02:07 UTC, through this code, the first text with cars was offered to Linq for a real phone: three cards, each a photo by address and then its words (media, text, media, text, media, text). Linq refused the whole text (HTTP 400, Linq code 1005, "a parameter value does not meet validation requirements"), so the buyer got no cards and the search was left unsaved. The three photo addresses ended in `.jpg`, `.jpg` and `.webp`; of the 16 cars that search stored, 5 had a `.webp` photo and 1 an `.avif`. Linq's list of image types for a picture by address (the page "Create a new chat" and the guide "Attachments" on docs.linqapp.com, read that day) names neither, and the refusal was at first taken to be for the `.webp` address. Plain texts and texts with a link in a chat already open were delivered through the same adapter that evening. No text with a picture has yet been delivered by this code. Since then the desk and the outbox send only a photo in a type Linq lists (rule 10), and when Linq refuses a text's pictures, the text's words alone are offered once more if they pass the same checks and the send's time limit has not passed (`AGENTS.md`, rule 3). At 03:24 UTC that day Linq refused a text with two pictures, both at addresses ending in `.jpg`, in the same way (HTTP 400, Linq code 1005), and that second request, the text's words alone, was taken by Linq and delivered: it has met Linq once. So a `.webp` ending is not the whole of the cause, which is open. One of the two photos' hosts was seen, when asked from this machine, to serve a WebP file at its `.jpg` address to an asker that says it accepts WebP; whether that is why Linq refused is not proven. Linq's own words for a refusal are not kept, by design.

Keep this paragraph and the notice at the top of `src/listings/visor.ts` true as more is run.

## Rules

1. **A listing is outside content.** Only the fields named under "Fields taken" are read from a provider's answer. Each is cleaned before it is stored, shown to a buyer or given to a model. Anything else in an answer is never read.
2. **Only `ListingDesk` calls a provider.** A provider returns its fields as they came, and the desk is the one place that cleans them. A provider throws `ListingSearchError` with fixed wording, a status and a numeric code, never the provider's own words. A search tool's failure keeps the words and then the status and the code, when each is a small whole number, on the run's record, as `the listings search failed (HTTP 500)` (`safeErrorText` in `src/secrets/redact.ts`); what the model is told holds neither number.
3. **A car reaches a buyer only from a stored row.** A text names cars by the id of their rows. Code resolves each row when the text is sent: its facts, its photo address and its page address. No tool takes an address, a price or a mileage.
4. **Only cars shown to a buyer, or considered for one, are stored, and each has an end.** Visor's licence allows keeping what the product needs and bars a market archive. A row that was considered and not shown is deleted 7 days after it was last seen. A row that was shown is deleted 45 days after it was last seen, and so is a changed search's first result that the buyer was shown under the search it replaces, which is stored with that life for the carry (`docs/searches.md`, "A changed search"). Every row of a search that has been ended, or replaced by a change, is deleted 14 days after that, if not before. Housekeeping does the deleting, as the owner role.
5. **A photo is sent by its address and never downloaded by us.** Tirwen held a picture's address to hosts fixed in the adapter. Dealer photo hosts cannot be listed in advance, so a listing's photo and page addresses are instead held to: `https`, no credentials, no port, at most 500 characters, equal to themselves after parsing, and a host on the public web: not an IPv4 or IPv6 literal, not `localhost`, not a single-label name or one with a trailing dot, and not a name ending in `.local`, `.localhost`, `.internal`, `.lan`, `.home` or `.corp`. This is a deliberate loosening of a list of hosts. An address that fails is dropped and the card goes out without it.
6. **Every figure on a card is computed by code from stored values.** That covers price, miles, distance, days listed and the figure against similar cars. A model never types a number into a card. A model's own reply is another matter, and code does not check one for figures: the model's rules forbid it to type any figure of one particular car, and they allow a general figure about a model line, such as its fuel economy, as approximate and for a version and years it names (README, known limits). An alert's message is the exception that code does check: it may hold no number at all (`docs/alerts.md`).
7. **The figure against similar cars is a comparison, not a valuation.** A car is compared with cars of its own make, model and year, of the same inventory class, inside the search's radius: not with everything the search matched, which can span several models. It is shown only when the provider returned a median for at least 10 such cars, and it is worded as a comparison with similar cars for sale. Visor's own documentation says its data is not a valuation product.
8. **Spending on the provider is capped in code.** Every call's cost, as the provider reports it, is written to `listing_calls`. When the day's total reaches `LISTINGS_DAILY_BUDGET_CENTS`, the desk refuses further calls in fixed words until the next day (UTC), and the refusal is logged once.
9. **A photo or a web address is never in the first text of a thread.** The outbox enforces this when it resolves a text's cars (`resolveCars` in `src/actions/outbox.ts`).
10. **A photo is sent only when it is likely to be of the car itself.** Dealers put a stock picture or a "coming soon" placeholder on a car until they have photographed it, and a stock picture can show the wrong colour: the first live test card said Soul Red and showed a blue car. Code decides from the stored row, never a model: the car has at least `PHOTOS_MIN_FOR_REAL` photos, counted as the distinct addresses that pass rule 5, compared without anything after a `#`, and the chosen photo's decoded path holds none of the stock markers in "The card" and ends in a picture type the texting provider takes. Otherwise the card goes out with no picture; it ends with a line that says the dealer has not posted photos yet only when the car has fewer than `PHOTOS_MIN_FOR_REAL` photos ("The card"). The types are Linq's: `SENDABLE_PICTURE_ENDINGS` in `src/channels/pictures.ts` is a fact about the texting provider that this contract depends on, and a change of provider changes it. The outbox applies the same check (`sendablePhoto`) to the stored `photo_url` when it writes the card, for its part and its words alike, so a row stored before the check, with a `.webp` photo say, sends no picture, and its card says the dealer has none only when the stored `photo_count` is under `PHOTOS_MIN_FOR_REAL`.
11. **A model's reply carries no web address but the stored page address of one of the buyer's own cars.** Code holds every reply to this, whatever started the run, and the model's say-so decides nothing (`holdToStoredAddresses` in `src/agent/reply-addresses.ts`, applied in `reply_to_customer` before anything else is decided, and so to the model's plain-text answer too, which goes through the same handler). The allowed addresses are the `page_url` of the buyer's own stored rows that have not run out, of any status, read in the buyer's scope, and only when the reply holds something that reads as an address, so an ordinary reply costs no query. The reply is split at whitespace, which is kept as it was (all but U+FEFF, which a URL parser drops and so is read as part of a word). A word reads as an address (`wordHoldsAddress`; `holdsAddress` for a whole text, which the handler asks both before it reads the stored addresses and of the held reply before the first-text check) when `readsAsWebAddress` in `src/alerts/wording.ts` says so of the word as written (compatibility forms and the other full stops read as plain ones; a scheme, `www.` or a dotted name), or of the word with every invisible and default-ignorable character taken out (the classes of `UNSEEN` there; a URL parser drops them, so "example" with a zero-width space before ".com" is example.com), or when it holds an IPv4 literal: four groups of one to three digits, not glued to a letter, a digit or a dot before them nor to a fifth group after, with anything or nothing after them, so "192.0.2.1/car", "192.0.2.1:8080" and a bare "1.2.3.4" all count. The alerts' own reader is left as it is. Such a word is kept, unchanged, only when it is a stored address character for character (case and all, nothing normalised), with nothing around it but leading `(`, `[`, `<`, a straight or curly quote, and trailing `.`, `,`, `;`, `:`, `!`, `?`, `)`, `]`, `>`, a straight or curly quote. Any other such word is taken out: the word without that leading and trailing punctuation is replaced by the fixed marker `[link removed]`, which does not itself read as an address, and the punctuation stays, so "See it at https://evil.example/x." goes as "See it at [link removed]." Nothing is salvaged from it, and nothing else in the reply changes. A stored address with more path, a query, a fragment, a trailing slash, other letter case, `http` for `https`, an invisible character put into it or another address glued to it is a different word and is taken out whole: the comparison is made on the word as written. The one exception is a word that, with its edge punctuation taken off, is exactly one plain email address (an ASCII local part of letters, digits and `.`, `_`, `+`, `-`; one `@`; a dotted ASCII host whose last label is two or more letters): it is left as it is, since a buyer may ask which address is on their account; anything looser with an `@` is held as an address. The check that the first text of a thread holds no web address (rule 9) is made on the reply as held, so a reply whose only addresses were taken out can be a first text, and the store keeps and the provider gets the held words. The model is told how many were taken out, in fixed words. The known costs: the reader takes ordinary words with a dot in them for addresses, so "Node.js", or two sentences with no space after the full stop ("fine.So"), are taken out too, and so is a version number written as four groups of digits ("1.2.3.4"). And a stored address followed directly by sentence punctuation ("https://example.com/car." or "...car?") is kept with it, because a sentence that ends in the address is the ordinary case: some phones may take that last character into the link, which then names the same host with a slightly different path. The marker is longer than the shortest word it replaces (`://`, three characters), so a reply of 1,200 characters can grow to about 4,500, well inside Linq's 10,000 (`MAX_BODY_LENGTH` in `src/channels/linq.ts`).

## The provider interface

```ts
export interface ListingQuery {
  makes: string[];
  models: string[];
  trims: string[];
  years: number[]; // Visor has no year range: list each year
  inventory: ("new" | "used" | "certified")[];
  bodyTypes: string[];
  drivetrains: string[];
  fuelTypes: string[];
  transmissions: string[];
  priceMax: number | null;
  milesMax: number | null;
  colors: string[];
  excludeColors: string[]; // Visor's base exterior colours
  features: string[];
  excludePreviousUse: string[];
  postalCode: string;
  radiusMiles: number;
  listedAfter: Date | null;
  vins: string[]; // exact VINs, at most 100; other filters are then ignored
  sort: "newest" | "price" | "distance";
  limit: number; // at most 100
  offset?: number; // how many matches to skip, for the next page; none when absent
}
export interface ListingProvider {
  readonly name: string;
  search(
    query: ListingQuery,
  ): Promise<ProviderAnswer<{ listings: unknown[]; total: number; warnings: string[] }>>;
  priceStats(
    query: ListingQuery,
  ): Promise<ProviderAnswer<{ count: number; median: number | null }>>;
}
export interface ProviderAnswer<T> {
  data: T;
  usageClass: string;
  costMicros: number;
}
```

How the Visor adapter maps this:

- `search` is `GET /v1/listings` with `fields` set to exactly the fields below, `estimated_dealer_fees` and `fee_disclosure` among them (from the documentation, not yet met live). `sort=newest` is `-listed_at`. Pre-owned is `inventory_type=used,certified`, and that is what a search saved as used sends, since "used" includes certified pre-owned cars (`docs/searches.md`, "The search"). Branded titles stay excluded, which is Visor's default.
- A later page is the same `search` with `offset` set (Visor's `limit` and `offset` paging, from its quickstart's "Pagination"); the first page sends no `offset`. The desk refuses an offset over 1,000. The scheduled check's use of pages is in `docs/searches.md`, "The check".
- A recheck of cars already shown is one `search` with `vins` set.
- `priceStats` is `GET /v1/facets?facets=price` with the query's filters, read from `data.stats.price` (`count`, `median`). Visor returns no quartiles there, and no range buckets came back in the probe.
- Costs come from the `X-Usage-Class` and `X-Usage-Cost-Micros` response headers.
- One request, 10 seconds, no retry inside the adapter. A `429` or `503` is a `ListingSearchError` the caller may try again at the next check. A `400` whose code is `invalid_query_parameter` or `unknown_query_parameter` is reported as "the search was not understood" with the parameter's name and nothing else.
- `meta.warnings` (a make, model or trim that matched nothing) is returned as `warnings`, cleaned.

## Fields taken

`id`, `vin`, `year`, `make`, `model`, `trim`, `body_type`, `drivetrain`, `fuel_type`, `exterior_color`, `base_exterior_color`, `miles`, `price`, `price_with_fees`, `estimated_dealer_fees`, `fee_disclosure`, `days_on_market`, `listed_at`, `inventory_type`, `title_status`, `previous_use`, `inventory_status`, `vdp_url`, `dealer_id`, `dealer_name`, `city`, `state`, `distance_miles`, and from `photo_urls` how many there are and the first five.

Cleaning: text through `cleanLabel` in `src/core/clean.ts` and cut (names to 60 characters, a dealer's name to 80), and the ids (`id`, `dealer_id`) through `cleanRef` there; a VIN must be 17 characters of `A-HJ-NPR-Z0-9`; `year` 1981 to next year; `price`, `price_with_fees`, `estimated_dealer_fees` and `miles` whole numbers from 0 to 2,000,000 or null (a string, a fraction, a negative or anything else is null); `fee_disclosure` exactly one of its five documented words or null; `listed_at` a parseable time or null. A row with no `id`, no `vin`, no year, no make or no model is dropped; a row whose fee or disclosure is unreadable is kept with that field null.

**The dealer's fee.** Two of the fields say what a dealer adds to the price. Both are in `GET /v1/listings`'s `fields` projection at the ordinary listing-search class, by Visor's documentation as read on 29 November 2026 (its OpenAPI description and its glossary); neither has met the live service.

- `estimated_dealer_fees`, a whole number of US dollars or null: in the documentation's words, "the dealer's fee in whole dollars, for a priced listing that shows no fee". It is the amount the dealer's own website says it adds to its prices, or else the dealer's typical fee where its listings consistently show one; null otherwise. It is display only: `price`, `price_with_fees` and Visor's `selected_price` never include it. The app treats it as the dealer's own disclosed figure when it is given, with Visor's caveat that it may be the dealer's typical fee and not a fee stated for this car.
- `fee_disclosure`, one of five words or null when Visor does not know how the listing shows its fees: `itemized` (the fees are listed with amounts), `included` (in the price, amount not shown), `added` (on top of the price, amount not shown), `no_dealer_fees` and `not_disclosed`. The word is outside content, so it is held to this fixed list (`FEE_DISCLOSURES` in `src/listings/types.ts`) and compared exactly as documented: any other string, however near (`Itemized`, `no dealer fees`, `added ` with a space), is null and never stored. It is not cleaned into one of the five, as a label is cleaned.

## Stored rows

Table `listings`, one row for a car in one buyer's search: `id`, `customer_id`, `search_id`, `provider`, `provider_ref`, `vin`, the cleaned fields above, `photo_url` (the photo rule 10 chose, or null), `photo_count`, `page_url`, `status` (`considered`, `shown`, `passed`, `gone`), `origin` (`saved` for a search's first results, stored by the tool that saved or changed it; `check` for a car a scheduled check found), `first_seen_at`, `last_seen_at`, `missing_since` (when a recheck first asked for the car and did not get it back, cleared whenever the provider answers for it; written only by the check, `docs/searches.md`, rule 8), `shown_at`, `shown_seq`, `shown_price`, `similar_median`, `similar_count`, `expires_at`. Unique on (`search_id`, `vin`). The provider's `city` and `state` are stored as `dealer_city` and `dealer_state`, so that `status` is the only word for where a row stands. `estimated_dealer_fees` (integer) and `fee_disclosure` (text) are nullable with no default (`drizzle/0008_listing_dealer_fees.sql`), and a CHECK (`listings_fee_disclosure_check`) holds `fee_disclosure` to the five words, so the database keeps the desk's list whoever writes the row. The run role may read and insert its customer's rows (a search's first results are stored by the tool that saves it) and may update only `status`, `shown_at`, `shown_seq` and `shown_price`. Triggers say what a grant cannot (`drizzle/0001_row_security.sql`, `drizzle/0005_listing_rules.sql`): a run inserts a car only as `considered`, of `origin` `saved`, with no shown columns and no figure against similar cars, and ending no later than 46 days from the transaction's time; and a run changes nothing about a row whose status is `gone`. Every write a run makes names the status it moves a row from, so none touches a gone row: in particular the step that records a text as sent leaves a car another text has since told gone as it is. The check, which runs as the owner role, writes everything else: it refreshes every fact of a stored car from the provider's answer (`refreshListings`), the dealer's fee and its disclosure among them, so a fee the provider no longer gives is set back to null.

A changed search carries the buyer's shown cars over (`docs/searches.md`, "A changed search"). The change stores its first results as any search does, those the buyer was shown under the replaced search with a shown car's life of 45 days, so that one car has a row in each search. In the step that records the change's read-back as sent, each such row still `considered` takes the old row's `status`, `shown_at` and `shown_price` exactly as stored, and its `shown_seq` only while list numbers still carry on from when the car was shown (two days, `LIST_NUMBERS_CARRY_MS`), null otherwise, by the same rule as a car shown again with no number (`carryShown`): four columns the run role may update, in one `UPDATE ... FROM`, reading only `shown` rows that have not run out and writing only `considered` ones, so a gone row is never carried or written. The old row stays in the replaced search until that search's 14 days are up, and the model is shown the new one (`recentlyShownCars` gives one row for a VIN: the one shown last, and of two shown at the same moment the one first seen latest).

A car shown again takes the newer price and list number, because that is what the buyer last read; one shown again with no number (an alert's card is not numbered) keeps the number it had while list numbers still carry on from when it was last shown (two days, `LIST_NUMBERS_CARRY_MS`), so "the second one" still names it. Past that its number is cleared: the next list starts again at 1, and two cars would otherwise both be "1".

Table `listing_calls`: `id`, `customer_id` (null for a call no buyer caused), `search_id`, `kind`, `usage_class`, `cost_micros`, `created_at`. No grant for the run role.

## The card

Code writes a card from one stored row (`src/listings/wording.ts`). Lines that have nothing to say are left out.

The first live card (27 November 2026) wrapped badly on a phone and put the photo under the words. So a card is laid out for an iMessage bubble: **the photo first, then the words, each line at most 30 characters where the car's own names allow.**

```
[photo]
2022 Honda CR-V EX
$25,480 · 31,204 miles
About $900 under similar cars
Gray · North Shore Honda
12 miles away · listed 2 days ago
```

- **Order.** In the provider request a car's photo part comes before its text part, and with several cars the parts alternate: photo, words, photo, words. `OutboundMessage` needs an ordered list of parts for this; Tirwen's sent one text and then every picture. The text's own words follow the last card, except in a search's read-back, where they come before the first (`wordsFirst`, `docs/searches.md`, "The tools"); the body sent and the body kept follow the same order.
- **Colour** is `base_exterior_color` ("Gray"), not the maker's long name ("Meteorite Gray Metallic"), which wraps.
- **Price** is `price`. When `price_with_fees` is higher, a line "$26,279 with dealer fees" follows it.
- **A price drop** (an alert's `price_drop` item, marked `drop: true` in the text's `cars`) has one more line directly under the price line: "Down $600 from $25,480", the stored `shown_price` less the stored `price`, and the `shown_price`, both through `dollars` when the text is sent. If the price is no longer below `shown_price` by then, the line is left out. The photo goes with it as with any card. The step that records the text as sent moves `shown_price` to the price on the card, so the next drop is measured from there.
- **A car no longer listed** (`gone: true`) has no photo and the one line "2022 Honda CR-V EX at North Shore Honda is no longer listed." The step that records the text as sent marks its row `gone`.
- **The comparison** is `price` against `similar_median`, rounded to the nearest $100: "About $900 under similar cars", "About $600 over similar cars", or "In line with similar cars" inside $200. It is left out when `similar_count` is under 10 or either figure is missing.
- **When listed:** "listed today", "listed yesterday", then "listed N days ago", from `listed_at` on the buyer's clock.
- **No photo** (rule 10): no picture is sent. When the stored `photo_count` is under `PHOTOS_MIN_FOR_REAL`, the card ends with the line "No photos from the dealer yet" (`NO_PHOTOS_LINE`). A car with at least that many photos and none that can be sent (all `.webp`, say, or stock pictures among the first five) ends without it, and with no other line in its place: what to say of such a car is Cameron's to choose. The outbox passes `PHOTOS_MIN_FOR_REAL` to `cardText`; a caller that passes no threshold gets the line for every car with no photo, as before.
- **Stock markers.** A photo address is treated as a stock picture or placeholder when its path, decoded and lower-cased, holds any of (a path that cannot be decoded counts as marked): `stock`, `coming_soon`, `comingsoon`, `placeholder`, `no_image`, `noimage`, `jellies`, `autodata`, `/chrome/`, `evox`. The chosen photo is the first of the car's first five that holds none and whose type can be sent.
- **Types that can be sent.** A photo address can be sent when its path, decoded and lower-cased, ends in one of the types Linq lists for a picture by address, read on docs.linqapp.com on 29 November 2026: `.jpg`, `.jpeg`, `.png`, `.gif`, `.heic`, `.heif`, `.tif`, `.tiff`, `.bmp` (a path that cannot be decoded cannot be sent). The query and the fragment are not part of the path: `a.jpg?w=640` can be sent and `a?format=.jpg` cannot, nor can an address whose path has no ending. `.webp` and `.avif` cannot. Only the photo sent is held to this: the count for `PHOTOS_MIN_FOR_REAL` is not. Linq says it checks a picture's actual content, so an ending on the list is needed and not proof that Linq will take it: when Linq refuses a text's pictures, its words alone are offered once more if they pass the same checks and the time limit has not passed, and the text is recorded as sent only when Linq takes them (`AGENTS.md`, rule 3). `PHOTOS_MIN_FOR_REAL` is 4, counted as the distinct addresses among the car's first 100 that pass rule 5, compared without their fragment: the same picture listed four times, or four times with different endings after a `#` (which the photo's server never sees), is one photo.
- The page address goes on a line of its own when a caller asks for addresses.
- A list of cars is numbered, and the numbers carry on from the buyer's last list for two days, as Tirwen's option lists do.

The website mock shows the caption laid over the photo. A text thread cannot do that, and building one picture from the dealer's photo and our words would mean downloading and editing it, which Visor's licence bars. Photo, then words, is the closest a thread allows. A link that unfolds into a picture card is possible once Ambaron has a public page for each car.

## What the probe showed

From the raw requests of 27 November 2026, for a search around Miami (three compact SUV models, 2022 on, used and certified, under $28,000, not white, 50 miles):

- 398 cars matched. Answers took 0.3 to 0.9 seconds. Cost came back in `X-Usage-Class` and `X-Usage-Cost-Micros`: 2,000 micros a listing search and 3,000 a statistics call.
- `fields` returned exactly the fields asked for. Of the 25 newest cars every field was filled except `exterior_color` (21 of 25) and `photo_urls` (22 of 25). So about one car in eight has no photo, and the card must read well without one.
- `price_with_fees` was above `price` on 1 car of 25.
- `listed_at` values fall on 15-minute marks around the clock, in the form `2026-11-26 21:00:01.925000` with no offset, in UTC. Visor captures through the day. That search gained about six new cars a day on ordinary days.
- First photos came from 11 hosts among 22 cars, all `https`, 21 ending in an image extension, the longest address 158 characters.
- A recheck with `vin=` returned every VIN asked for, each with `inventory_status`.
- Linq accepted a text with a `media` part holding one of those photo addresses (HTTP 201, sent as iMessage), and Cameron received it: the words in one bubble and the photo in a second bubble under it. iMessage underlined the mileage and the distance as measurements.
- **Most fresh listings have no real photo yet.** Of the 25 newest: 9 had a real set (11 to 35 photos), 3 had none, 12 had a single stock picture or a "coming soon" placeholder, and 1 had a stock picture first with real ones after. The card that was sent showed a stock picture in the wrong colour. Rule 10 comes from this.

Not shown by the probe: how long after a dealer posts a car Visor first sees it, and what a car that has sold looks like in a recheck. The first was measured once on 28 November 2026 (below); the second has still not been seen.

## What the live runs showed

From the adapter's own runs on 28 November 2026:

- **Photos.** Of the first 20 cars stored, 5 had a real photo set (9 to 35 photos), 13 had exactly one picture, 1 had three and 1 had none. So 15 of the 20 have fewer photos than `PHOTOS_MIN_FOR_REAL` (4) and their cards would go without one. No card with a photo was built from a live listing that day; the first were the three of 29 November 2026, which Linq refused ("What has met the texting provider with a photo", above).
- **How late a car appears.** A check at 22:44 UTC saw none of six cars whose `listed_at` was between 22:15 and 22:45 UTC, and the check at 23:14 UTC saw all six. So Visor showed a car more than 29 minutes after its `listed_at` in two cases, and within an hour in all six. That is one measurement of six cars. The check asks for cars listed since its last run less three hours (`OVERLAP_MS` in `src/searches/check.ts`), and never more than an hour before the search was saved (`SAVE_LOOK_BACK_MS`). So a car that appears up to three hours late is still found as new, as long as the check's 140 cars, newest first, reach it (`docs/searches.md`, "The check", says what that bound leaves out).

## The stand-in

`FakeListings` holds a few dozen made-up cars around one ZIP code and answers `search` and `priceStats` by filtering them. Tests and the demo can add a car, change a price, mark a car sold (a recheck by VIN then returns it with the status `sold`) and remove a car altogether, with a clock they control. It honours `offset`. It reports a cost of 2,000 micros a search and 3,000 a statistics call so the spending cap can be tested. It is refused in production.

## Settings

`LISTINGS` (`visor` or `stand-in`; unset means the stand-in outside production and off in production), `VISOR_API_KEY`, `VISOR_BASE_URL` (must be https), `LISTINGS_DAILY_BUDGET_CENTS` (default 200), `PHOTOS_MIN_FOR_REAL` (default 4).

## Tests this contract needs

A provider answer with extra fields stores none of them. A malformed row is dropped and the rest kept. A provider answer's `estimated_dealer_fees` and `fee_disclosure` are stored and refreshed by the check; a fee given as a string, a negative, a fraction, a figure over 2,000,000 or an object, and a disclosure in another letter case, with a space, near a documented word but not one, or not a string, are each stored as null and the car is kept; the Visor adapter asks for both fields and passes them on as they came; `car_details` hands both to the model as stored; the database refuses a `fee_disclosure` outside the five words from the run role and the owner alike, and refuses a run's update of either column. A photo address with credentials, a port, `http`, 600 characters, an IP literal or a private name is dropped. A stock marker written with percent escapes is found, and a car with one picture listed four times sends none. A `.webp` or `.avif` first photo is passed over for a later `.jpg`, a car whose first five are all `.webp` has none, an ending in upper case or behind percent escapes is read, a `.jpg` path with a query can be sent and a path with no ending cannot, and a stored row with a `.webp` photo sends no picture, and its card says the dealer has none only when the stored `photo_count` is under `PHOTOS_MIN_FOR_REAL`. A second buyer cannot read the first's rows. A run cannot store a car as shown, as a check's find, or ending past 46 days, and cannot change a gone car. A car shown again without a number keeps its number inside two days and loses it after. A car stored for a change as already shown ends 45 days out and the rest 7; the carry, as the run role, gives the new search's row the old row's status, time and price, and its number only inside two days, and carries nothing from a gone row, into a gone row, from a row that has run out or from another buyer's row. Four photo addresses that differ only after a `#` are one photo. The cars of a replaced search go 14 days after it was replaced. The card for a row with no median has no comparison line. The budget cap refuses the next call and records one refusal. The Visor adapter builds the documented query for each field of `ListingQuery` and reads cost from the headers, tested with its own `fetch`, and is sent `inventory_type=used,certified` for a search saved as used. Expired rows are deleted and live ones kept. A reply keeps the buyer's own stored page address alone, in brackets and before a full stop, and takes out every other word that reads as an address (another host, the stored address changed in any way or with another glued to it, `www.` forms, bare dotted names, other full stops, an IPv4 address with or without a port or a path, an address with an invisible character inside it, userinfo, another buyer's car and a car that has run out), also as a thread's first text, on its own path, from a report from outside and in the model's plain text, keeps one plain email address, leaves a reply with no address byte for byte and makes no read for it (`test/reply-addresses.test.ts`).

## Choices made here that Cameron should confirm

- Considered cars are kept 7 days and shown cars 45.
- The comparison needs 10 similar cars and is rounded to $100.
- A daily spending cap of $2 on the provider by default.
- A listing's photo and page addresses are not held to a list of hosts.
- A car whose dealer has a real set of photos and none that can be sent (all `.webp` or `.avif`, say) gets no photo and no last line about photos: "No photos from the dealer yet" would be untrue of it, and no wording has been chosen in its place.
- When Linq refuses a text's pictures, the whole text is offered again as its words alone (when they pass the checks and the time limit allows), with nothing added to say the photos were left out.
