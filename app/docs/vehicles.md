# Vehicles: the contract

How Ambaron keeps the cars a household owns: added by VIN and decoded, or typed by year, make and model, listed, and removed, on the account's Vehicles view and by text. The code is in `src/vehicles/`, the table in `src/db/schema/vehicles.ts` with `drizzle/0060_household_cars.sql` and `drizzle/0061_household_cars_rights.sql`, the page in `src/account/cars-pages.ts` and `src/http/cars.ts`. The decoder follows the shape of recalls (`docs/recalls.md`): a provider behind a desk, cleaned once, errors in fixed words, a daily cap.

What it is for: the base the owner's side is built on (the restructure of 6 December): recall, renewal and value alerts read a household's cars from here. The alerts themselves are `docs/owner-alerts.md`'s: nothing in this contract sends one, and a vehicle removed takes its alerts' rows with it.

The decoder is NHTSA's vPIC (`https://vpic.nhtsa.dot.gov/api`, keyless, read-only GET requests). The code rests on the research of 6 December 2026 (`output/research/step-1-plans-and-garage.md`, part A, not committed), which read vPIC's API page and its decoding manual (DOT HS 813 252, "Error Code") and recorded three answers of `DecodeVinValues`, now `test/fixtures/vpic-decodevinvalues-*.json`. This piece read the research, not vPIC's pages themselves. The VIN's check digit is 49 CFR 565.

**What has met the live service.** Nothing, through this code. `src/vehicles/nhtsa.ts` was written from vPIC's page and the three recorded answers, and has sent no request. Not known, because nothing showed it: the field names of the two lists (`MakeName` in `GetMakesForVehicleType`, `Model_Name` in `GetModelsForMakeYear`; no recorded answer holds either, and a list that cannot be read is not kept, so the page falls back to typed words); how long vPIC's list of makes is for each kind of vehicle; vPIC's rate limits, which it does not publish. Keep this paragraph and the notice at the top of `src/vehicles/nhtsa.ts` true as more is run.

## Rules

1. **A car's year, make and model come from the decoder or the customer's own words, never from a model.** A car added by VIN carries only what the desk read from the decoder's record. A car typed on the page carries what the customer typed. A car added by text carries only a VIN that the buyer's own recent messages hold (`ToolContext.buyerWords`, matched without regard to case, spaces or marks), or a year, make and model that **one** of those messages holds together, each as whole words (`carInOneMessage`, `nameInMessage`: the name's letters and digits are those of a run of the message's own words, so "CR-V" stands in "cr v" and "RAV4" in "rav 4", and "Civ" does not stand in "Civic"): `add_car` refuses anything else before the decoder is asked (`src/vehicles/tools.ts`). Facts from different messages are never put together: "I sold my 2019 Toyota" and "My 2024 Honda Civic is still mine" do not make a 2019 Honda Civic. When the three stand in the buyer's messages but in no one message, the refusal (`not_in_one_message`) tells the model to have the buyer say the car's year, make and model in one message (fix of 2026-12-07, finding M5 of the step 1 review). AGENTS.md, rule 22.
2. **A decoder's record is outside content.** Only the named fields are read (below), each held to a strict form through `cleanLabel`. No other text of a record (its notes, its error text, its plant or its maker's address) is read, stored, logged or handed on. Only `VinDesk` calls a decoder; a decoder throws `VinLookupError` with fixed words, the HTTP status when there was one and one of `VIN_CODES`.
3. **Code checks a VIN before it is sent.** Seventeen characters, letters and digits only, no I, O or Q, and the check digit of 49 CFR 565 (`src/vehicles/vin.ts`). Spaces and dashes are taken out and letters upper-cased first. A VIN that fails is refused with its reason (`length`, `letters_ioq`, `characters`, `check_digit`) and costs no request.
4. **A good decode is ours to define.** Every one of the decoder's error codes is 0, 1, 10 or 400 (the manual's "cleanly decoded"), and the model year, make and model are all filled. The second half is ours: the manual counts a VIN with codes 0 alone as clean whatever fields it fills, and a car with no make or model cannot be kept. Anything else is `not_decoded`, and nothing of the car is said from it.
5. **A failure is never a car.** The desk's answer keeps `decoded`, `not_decoded` and `not_asked` apart; it never throws; a failure is not kept.
6. **A car's facts never change once stored.** The run role may read, add and remove its own customer's rows, and update none (`drizzle/0061`): a change is a removal and an add.
7. **Every write runs under the customer's lock, in their own scope.** The account's standing, the car limit and a VIN already kept are asked there, so two adds at once take turns and a household never holds more than its limit.

## The vehicles kept and the cars a plan covers

Cameron chose this on 2026-12-07: "per car, like Ring". Ring's app keeps every device, its cheaper plan covers one device, and its Standard plan covers every device at the home.

- **The vehicles kept are every plan's.** A customer keeps up to `carsMax` cars on any plan, Free included (`CARS_MAX_FREE`, or a plan's own covered count when that is higher; `entitlementsFor` in `src/billing/entitlements.ts`). The car limit of rule 7 is this number. Each kept car gets the free alerts by email.
- **`carsCovered` is the paid plan's car work.** Plus covers `CARS_MAX_OWNER_SMALL` (2) and Family `CARS_MAX_OWNER_HOUSEHOLD` (5). Each later feature that works on a car limits itself to this number when it is built: calls to shops, recall parts and booking, and loan and insurance checks. Texting is the account's, not a car's.
- **Which cars count is `docs/owner-agent.md`'s** ("The vehicles a plan covers"). When an account keeps more cars than the plan covers, the vehicles saved first are covered until the owner chooses on the Vehicles view, under the "Covered vehicles" card, which marks each "Covered by Plus" (or the plan's name) or "Not covered"; a choice can change once every `CARS_COVER_CHANGE_DAYS` (30), and a plan that changes size covers the first of the chosen order. Calls to shops and loan arithmetic need a covered vehicle; recalls, renewal dates and the check are every saved vehicle's.
- **Where a customer reads it.** The pricing page's table has two rows: "Vehicles" and "Vehicles your plan covers". The Plan view's tile counts the cars kept ("Vehicles", the cars kept of `carsMax`), and on a paid plan adds "Plus covers 2 vehicles". A vehicle is "added" or "saved", never "kept", in every sentence a person reads, and "covers" is used only for a paid plan's work (Cameron, 2026-12-07): the Vehicles view's count reads "0 of 5 vehicles added." and its line at the limit "You can add up to 5 vehicles. Remove one to add another." Every word a person reads for the cars they own, and how many, says vehicles (Cameron, 2026-12-07: "I dont like the garage word I think Vehicles is better sounding"); a sentence about one car may say car, and code keeps "cars" and `household_cars`.
## The table

`household_cars`: `id`, `customer_id`, `vin` (null for a typed car), `model_year`, `make`, `model`, `trim`, `body_class`, `fuel`, `entered` (`vin` or `typed`), `decode_codes`, `created_at`, `decoded_at`, `added_key` (drizzle/0074: the key of the text that added the car, `carAddedKey` in `src/vehicles/tools.ts`, a 40-character hex digest of the event's id and the car as the model named it; null for a car added on the website). A VIN is kept once by a customer (a unique index where it is not null); typed cars may be alike; one text's key adds one car (a unique index on the customer and the key, where it is not null). The CHECK in `0061` holds a VIN to 17 characters with no I, O or Q, the year to 1900 to 2100, make and model to 1 to 60 characters with no control character, trim and fuel to 60, body class to 100, the codes to a short list of numbers, and each kind of row to what it carries: a VIN car has its VIN, codes and time of decoding; a typed car has none of them and no trim, body or fuel. The run role has SELECT, INSERT and DELETE, row security and the `customer_scope` policy. The rows are deleted with the customer (`src/deletion/rows.ts`).

## The decoder and the desk

`VinDecoder` (`src/vehicles/types.ts`): `decodeVin(vin, modelYear?)`, `makes(type)` for `car`, `mpv` and `truck`, and `models(make, year)` for model years 1996 on (vPIC's "greater than 1995"). `NhtsaVpic` makes one GET for each: `DecodeVinValues/{vin}?format=json` (with `&modelyear=` when known), `GetMakesForVehicleType/{type}?format=json`, `GetModelsForMakeYear/make/{make}/modelyear/{year}?format=json`. https only, no redirect, 10 seconds, no retry, an answer of at most 1 MB, and its envelope's `Count` must equal its `Results`; a decode's must be exactly one object.

Fields taken from a decode: `VIN` (which must be the VIN asked), `ModelYear`, `Make`, `Model`, `Trim`, `BodyClass`, `FuelTypePrimary`, `ErrorCode`. From a list: the name field alone, cleaned, once each, at most 5,000.

`VinDesk` is the only caller. It keeps a day's answers in memory, at most 5,000, oldest out first; asks once for two asks of the same thing at once; hands out copies; counts requests by UTC day and refuses past `VIN_DECODES_DAILY_MAX` with one log line a day; keeps no failure. It knows nothing of a customer.

The makes offered on the page are the three kinds' lists together: Jeep and Ram list no `car`.

## The stand-in

`FakeVinDecoder` (`src/vehicles/fake.ts`) answers made-up records for five VINs that pass the check (`FAKE_VINS`), code 7 with nothing filled for any other, and short lists of makes and models. Outside production with `VIN_DECODER` unset it is the decoder; production refuses it.

## Settings

| Setting                 | Default                                         | What it does                                                         |
| ----------------------- | ----------------------------------------------- | -------------------------------------------------------------------- |
| `VIN_DECODER`           | stand-in outside production, none in production | `nhtsa` or `stand-in`; production refuses `stand-in`                 |
| `VPIC_BASE_URL`         | `https://vpic.nhtsa.dot.gov/api`                | https only                                                           |
| `VIN_DECODES_DAILY_MAX` | 1000                                            | requests to the decoder in a UTC day, 0 to 10,000                    |
| `CARS_MAX_FREE`         | 5                                               | cars a free account keeps; with the plans' own, in `docs/billing.md` |

## The service

`Cars` (`src/vehicles/cars.ts`): `list`, `lookUp`, `addByVin`, `addTyped`, `remove`, `makes`, `models`, each with the customer's `Scope`; `customerCars` wraps it for the website, by the session's customer id. The car limit is the injected `carsMaxFor(tx, customerId)`, asked in the customer's own transaction under the lock when a car is written; the app wires it to `carsMaxFor` in `src/billing/standing.ts`, the plan's `Entitlements.carsMax` (the free plan's, or the cars the paid plan or a live grant covers when that is more). A refusal is one fixed reason: `at_limit` (with the number), `vin_invalid` (with its problem), `not_decoded`, `decoder_unavailable` (off, over the cap, failed), `already_kept`, `typed_invalid` (with the field), `closing`. The limit and a VIN already kept are asked before the decoder too, so a refused add spends no request. A typed make or model longer than 60 characters is refused, never cut; one found in the decoder's lists for 1996 on takes the list's spelling.

## The page

`/account/vehicles`, the account's fourth view, between Plan and Account. The household's cars, each with Remove; Add by VIN (looked up, then "Is this your car?" under the view, kept only on Add this car); Add by year, make, and model (the year and the make, the decoder's makes offered as suggestions, then the model from the decoder's list with "My model is not listed", or typed). Every form carries the session's token; a refused one goes back to the Vehicles view. At the limit the view says so and hides the two ways to add, and points to the plans only while the owner plan is on sale (`OWNER_SALES` on, with payments) and one of its sizes holds more cars than the buyer's limit. It shows nothing of a search or a listing.

## The tools

`add_car` (a VIN, or a year, make and model), `remove_car` (a `car_id` from `list_cars`) and `list_cars`, offered to a run the buyer's own message started (trust `customer`) and to no other. None texts anyone and none is marked `acts`. `add_car` keys each add to its text (`carAddedKey`: the event's id and the VIN, or the year and the squeezed make and model), and the service answers a key it has already added with that car, before anything is asked or counted and again under the lock: a second try of an event after a crash adds nothing and answers as the first try did, even at the limit (fix of 2026-12-07, finding M4 of the step 1 review). Another text that names the same typed car is another add. One rule line (`src/agent/rules/cars.ts`). The test conversations are `scripts/eval-scenarios/50-cars.json`.

## Tests this contract needs

`test/vehicles-decoder.test.ts` (the VIN check, the recorded answers, the adapter, the desk), `test/vehicles-cars.test.ts` (the service, the limit under the lock), `test/account-cars.test.ts` (the page), `test/vehicles-tools.test.ts` (the tools and the buyer's words), `test/db-rights.test.ts`, `test/deletion-rows.test.ts`, `test/architecture.test.ts` and `test/config.test.ts`.

## Choices made here that Cameron should confirm

- With the defaults every plan keeps five ("The vehicles kept and the cars a plan covers"), so the line at the limit names no plan until a plan holds more than five.
- Removing a car asks no confirmation: adding it back is one step.
- A car added by text is kept at once and the reply names it; the page shows what a VIN stands for before it is kept.
- The text tools are offered to every buyer's own run, whatever the plan, since texting is for payers.

## Known limits

- **A VIN is still matched as a substring of the buyer's letters and digits,** since it is 17 characters with a check digit; the year, make and model are matched as whole words of one message.
- **One message can still hold a car the buyer does not own** ("my 2019 Honda Civic was stolen"): code knows the words are the buyer's and together, not what the buyer meant by them; the tool's description and the rule line keep the model to a car the buyer asks to add.
- **The make field is a text field with suggestions, not a select,** because the makes of three kinds of vehicle together are expected to be too many to choose from (their number has not been seen: no list has been read from vPIC); any make can be typed.
- **A make in capitals is shown with each word capitalised** ("HONDA" as "Honda", "KIA" as "Kia") except a short list of initials (BMW, GMC and a few others, ours): a maker's initials that are not on the list are shown as a word.
- **The day's cache and the count are in memory,** so a restart forgets both, and each server counts its own.
