# Listings: the contract

How Ambaron reads car listings from a provider, keeps the few it needs, and turns one into the card a buyer sees. The code is in `src/listings/`. It is built on the shape of `src/products/` (a provider behind a desk, stored rows, wording written by code), which it replaces.

The provider is Visor's public API (`https://api.visor.vin/v1`, bearer key, read-only GET requests). Its documentation was read on 27 November 2026.

**What has met the live service.** A hand-written probe on 27 November 2026 made a listing search, a search limited to the last 24 hours, a recheck by VIN and a price-statistics call, and they answered as documented (see "What the probe showed"). **The adapter in `src/listings/visor.ts` has not been run.** Keep that sentence true at its top until someone has run it.

## Rules

1. **A listing is outside content.** Only the fields named under "Fields taken" are read from a provider's answer. Each is cleaned before it is stored, shown to a buyer or given to a model. Anything else in an answer is never read.
2. **Only `ListingDesk` calls a provider.** A provider returns its fields as they came, and the desk is the one place that cleans them. A provider throws `ListingSearchError` with fixed wording, a status and a numeric code, never the provider's own words.
3. **A car reaches a buyer only from a stored row.** A text names cars by the id of their rows. Code resolves each row when the text is sent: its facts, its photo address and its page address. No tool takes an address, a price or a mileage.
4. **Only cars shown to a buyer, or considered for one, are stored, and each has an end.** Visor's licence allows keeping what the product needs and bars a market archive. A row that was considered and not shown is deleted 7 days after it was last seen. A row that was shown is deleted 45 days after it was last seen, or when its search has been ended for 14 days. Housekeeping does the deleting, as the owner role.
5. **A photo is sent by its address and never downloaded by us.** Tirwen held a picture's address to hosts fixed in the adapter. Dealer photo hosts cannot be listed in advance, so a listing's photo and page addresses are instead held to: `https`, no credentials, no port, at most 500 characters, and equal to themselves after parsing. This is a deliberate loosening. An address that fails is dropped and the card goes out without it.
6. **Every figure a buyer sees is computed by code from stored values.** That covers price, miles, distance, days listed and the figure against similar cars. A model never types a number into a card.
7. **The figure against similar cars is a comparison, not a valuation.** A car is compared with cars of its own make, model and year, of the same inventory class, inside the search's radius: not with everything the search matched, which can span several models. It is shown only when the provider returned a median for at least 10 such cars, and it is worded as a comparison with similar cars for sale. Visor's own documentation says its data is not a valuation product.
8. **Spending on the provider is capped in code.** Every call's cost, as the provider reports it, is written to `listing_calls`. When the day's total reaches `LISTINGS_DAILY_BUDGET_CENTS`, the desk refuses further calls in fixed words until the next day (UTC), and the refusal is logged once.
9. **A photo or a web address is never in the first text of a thread.** The outbox already enforces this (`resolvePictures`); listings go through the same path.
10. **A photo is sent only when it is likely to be of the car itself.** Dealers put a stock picture or a "coming soon" placeholder on a car until they have photographed it, and a stock picture can show the wrong colour: the first live test card said Soul Red and showed a blue car. Code decides from the stored row, never a model: the car has at least `PHOTOS_MIN_FOR_REAL` photos, and the chosen photo's address holds none of the stock markers in "The card". Otherwise the card goes out with no picture and a line that says the dealer has not posted photos yet.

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

- `search` is `GET /v1/listings` with `fields` set to exactly the fields below. `sort=newest` is `-listed_at`. Pre-owned is `inventory_type=used,certified`. Branded titles stay excluded, which is Visor's default.
- A recheck of cars already shown is one `search` with `vins` set.
- `priceStats` is `GET /v1/facets?facets=price` with the query's filters, read from `data.stats.price` (`count`, `median`). Visor returns no quartiles there, and no range buckets came back in the probe.
- Costs come from the `X-Usage-Class` and `X-Usage-Cost-Micros` response headers.
- One request, 10 seconds, no retry inside the adapter. A `429` or `503` is a `ListingSearchError` the caller may try again at the next check. A `400` whose code is `invalid_query_parameter` or `unknown_query_parameter` is reported as "the search was not understood" with the parameter's name and nothing else.
- `meta.warnings` (a make, model or trim that matched nothing) is returned as `warnings`, cleaned.

## Fields taken

`id`, `vin`, `year`, `make`, `model`, `trim`, `body_type`, `drivetrain`, `fuel_type`, `exterior_color`, `base_exterior_color`, `miles`, `price`, `price_with_fees`, `days_on_market`, `listed_at`, `inventory_type`, `title_status`, `previous_use`, `inventory_status`, `vdp_url`, `dealer_id`, `dealer_name`, `city`, `state`, `distance_miles`, and from `photo_urls` how many there are and the first five.

Cleaning: text through `cleanText` in `src/core/clean.ts` and cut (names to 60 characters, a dealer's name to 80); a VIN must be 17 characters of `A-HJ-NPR-Z0-9`; `year` 1981 to next year; `price` and `miles` whole numbers from 0 to 2,000,000 or null; `listed_at` a parseable time or null. A row with no `id`, no `vin`, no year, no make or no model is dropped.

## Stored rows

Table `listings`, one row for a car in one buyer's search: `id`, `customer_id`, `search_id`, `provider`, `provider_ref`, `vin`, the cleaned fields above, `photo_url` (the photo rule 10 chose, or null), `photo_count`, `page_url`, `status` (`considered`, `shown`, `passed`, `gone`), `first_seen_at`, `last_seen_at`, `shown_at`, `shown_seq`, `shown_price`, `similar_median`, `similar_count`, `expires_at`. Unique on (`search_id`, `vin`). The provider's `city` and `state` are stored as `dealer_city` and `dealer_state`, so that `status` is the only word for where a row stands. The run role may read and insert its customer's rows (a search's first results are stored by the tool that saves it) and may update only `status`, `shown_at`, `shown_seq` and `shown_price`. The check, which runs as the owner role, writes everything else.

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

- **Order.** In the provider request a car's photo part comes before its text part, and with several cars the parts alternate: photo, words, photo, words. `OutboundMessage` needs an ordered list of parts for this; Tirwen's sent one text and then every picture.
- **Colour** is `base_exterior_color` ("Gray"), not the maker's long name ("Meteorite Gray Metallic"), which wraps.
- **Price** is `price`. When `price_with_fees` is higher, a line "$26,279 with dealer fees" follows it.
- **A price drop** (an alert's `price_drop` item, marked `drop: true` in the text's `cars`) has one more line directly under the price line: "Down $600 from $25,480", the stored `shown_price` less the stored `price`, and the `shown_price`, both through `dollars` when the text is sent. If the price is no longer below `shown_price` by then, the line is left out. The photo goes with it as with any card. The step that records the text as sent moves `shown_price` to the price on the card, so the next drop is measured from there.
- **A car no longer listed** (`gone: true`) has no photo and the one line "2022 Honda CR-V EX at North Shore Honda is no longer listed." The step that records the text as sent marks its row `gone`.
- **The comparison** is `price` against `similar_median`, rounded to the nearest $100: "About $900 under similar cars", "About $600 over similar cars", or "In line with similar cars" inside $200. It is left out when `similar_count` is under 10 or either figure is missing.
- **When listed:** "listed today", "listed yesterday", then "listed N days ago", from `listed_at` on the buyer's clock.
- **No photo** (rule 10): no picture is sent, and the card ends with the line "No photos from the dealer yet".
- **Stock markers.** A photo address is treated as a stock picture or placeholder when its path, lower-cased, holds any of: `stock`, `coming_soon`, `comingsoon`, `placeholder`, `no_image`, `noimage`, `jellies`, `autodata`, `/chrome/`, `evox`. The chosen photo is the first of the car's first five that holds none. `PHOTOS_MIN_FOR_REAL` is 4.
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

Not shown by the probe: how long after a dealer posts a car Visor first sees it, and what a car that has sold looks like in a recheck.

## The stand-in

`FakeListings` holds a few dozen made-up cars around one ZIP code and answers `search` and `priceStats` by filtering them. Tests and the demo can add a car, change a price and remove a car, with a clock they control. It reports a cost of 2,000 micros a search and 3,000 a statistics call so the spending cap can be tested. It is refused in production.

## Settings

`LISTINGS` (`visor` or `stand-in`; unset means the stand-in outside production and off in production), `VISOR_API_KEY`, `VISOR_BASE_URL` (must be https), `LISTINGS_DAILY_BUDGET_CENTS` (default 200), `PHOTOS_MIN_FOR_REAL` (default 4).

## Tests this contract needs

A provider answer with extra fields stores none of them. A malformed row is dropped and the rest kept. A photo address with credentials, a port, `http` or 600 characters is dropped. A second buyer cannot read the first's rows. The card for a row with no median has no comparison line. The budget cap refuses the next call and records one refusal. The Visor adapter builds the documented query for each field of `ListingQuery` and reads cost from the headers, tested with its own `fetch`. Expired rows are deleted and live ones kept.

## Choices made here that Cameron should confirm

- Considered cars are kept 7 days and shown cars 45.
- The comparison needs 10 similar cars and is rounded to $100.
- A daily spending cap of $2 on the provider by default.
- A listing's photo and page addresses are not held to a list of hosts.
