# Cloud session report: restructure step 4, the owner side

Branch `claude/cloud-step-4-owner`, cut from `origin/agent-build`. It holds four parts, each built on a branch of its own by one worker and merged here by the session's lead, together with the lead's own work to join them. This file and `cloud-report/pictures/` come in the last commit only. **When merging, merge the commit before this one**, so that the pictures (7.8 MB) stay out of history, and move this file into `output/research/` on the lead's machine.

Nothing here has met a live service: no OpenAI web search, no NHTSA, no listings provider, no Stripe, no Linq, no SES. No real model was run, and no text or email went to anyone. The eval ran only with `--dry-run`.

## What was built

| Part | Contract | Rule | Migrations | What it is |
|---|---|---|---|---|
| Owner alerts | `docs/owner-alerts.md` | 24 | 0086, 0087 | Recall, renewal and value alerts for saved vehicles: by email on every plan, and by text as well for members. Each has a one-click stop, and the price figure comes from the listings statistics. `set_renewal` is the tool. |
| Shops | `docs/shops.md` | 25 | 0089, 0090 | Shop lookup with OpenAI `web_search`, whose answer only code reads and checks: the number, the link, distance by ZIP centre, hours. Ambaron keeps its own list of shops. `find_shops` and `ask_to_call_shops` are the tools, and the gate approves calls on a whole-message YES. The shop-call port (`src/shops/caller.ts`), its results service and the stand-in caller are here. |
| Repair job | `docs/repair-job.md` | 26 | 0092, 0093 | A one-off job at $15, paid through a Stripe checkout and run for 7 days. Shops are found and called under origin `repair_job`, with the savings guarantee and a full refund through the pass's refund pattern. Its pages are behind a session. |
| Owner agent | `docs/owner-agent.md` | 27 | 0094, 0095 | Covered vehicles on Ring's pattern, with "Covered by Plus" and the choice on the Vehicles view. The thread gets the estimate audit by link, shop quotes and booking, recall questions, loan arithmetic, renewal dates and the yearly savings tally. |

0088 and 0091 are unused. Step 3 has 0076 to 0085: the journal orders this step's entries after those by `when` (0086/0087 at 1796712678694/5, 0089/0090 at 1796900000000/1, 0092/0093 at 1796900000092/3, 0094/0095 at 1796940000000/1). Every snapshot is chained, and `npx drizzle-kit generate` finds no change.

## The lead's integration

- **Merged** the four worker branches. Shared lists were reconciled: settings and their checks in `src/config.ts`, the schema modules in `src/db/client.ts`, the tool registry, the mail kinds and the outbox payload, the deletion order (the repair rows before the shop rows), AGENTS.md rules 24 to 27 and the systemRun list, the README layout, and the tool and model-text hashes and counts.
- **Joined the repair job to the shops service** (`src/repair-jobs/shops-work.ts`, commit `a015c74` and those before it). The flow:
  1. A paid job finds shops with `findShops` under a key from the job, and the customer approves them on the job page.
  2. `approveFor` stores the calls under origin `repair_job`. It is idempotent for the same job: a second approve returns the earlier calls.
  3. Calls are placed with `placeApproved` only once the job is `working`, so a refusal or an outcome always finds a job that takes it. Housekeeping places again for a working job whose calls are not all done after 5 minutes.
  4. A shop's refusal or outcome reaches the job through its origin's hook, `repairJobShopHook`. The job ends `saving_found` or `no_saving` once every call is final.

  Settings: `REPAIR_JOB=on` now needs `SHOPS` on. Tests: `test/repair-job-shops.test.ts`.
- **Fixed what the first real-PostgreSQL run found** (commit `2c69962`). The alerts test's list of tools that end a run lacked the shops' two tools. The billing Stripe test lacked the repair job's price and calls.
- **Fixed a sentence on the job page** that said shops are told the ZIP code. `ShopCallRequest` carries no ZIP, so the sentence now reads: "Shops are told your vehicle, its mileage if you gave it, and the work on your estimate. Never your name, phone number or email."

## Commits

- `e2c7bd5` feat(recalls): hand on the counted campaigns beside a lookup's count
- `c0c3479` feat(shops): add the shop list, searches, call asks and calls
- `580792f` feat(db): add the tables for alerts about saved vehicles
- `e108915` feat(config): add the settings of the alerts about saved vehicles
- `b7c2c38` feat(owner-alerts): tell owners of recalls, renewals and prices
- `f4618c4` feat(shops): search for repair shops and check what comes back
- `336e660` feat(shops): add the shop-call port, the owner's approval and outcomes
- `c7886a0` feat(shops): add find_shops and ask_to_call_shops with their rule
- `25d6c15` feat(repair-jobs): add the repair job tables and their rights
- `6a860b2` feat(billing): add the repair job's checkout and refund to Stripe
- `6615848` feat(owner-alerts): let owners set renewal dates by text
- `213fa30` feat(repair-jobs): add the job's payment, guarantee and refund
- `f181c8b` feat(deletion): refuse a deletion while a repair job's money is open
- `7b35899` feat(repair-jobs): add the offer and the job's pages, and wire the app
- `eb43919` feat(owner-alerts): show vehicle alerts and their stop link on the site
- `9431e29` docs(repair-jobs): add the repair job's contract and AGENTS.md rule 26
- `10842b0` test(shops): add the repair-shop scenarios to the eval
- `bd48a07` docs(shops): add the repair shops contract and rule 25
- `70b068d` feat(app): run the vehicle alerts in housekeeping
- `f077eaa` test(eval): add four conversations about renewal dates
- `6fa491a` fix(owner-alerts): keep the cross-customer scope's name out of the store
- `f2f31b3` docs(owner-alerts): write the contract and rule 24 of the vehicle alerts
- `d081287` fix(config): let a recalls cap of 0 pass the lookups-a-pass check
- `e024663` docs(shops): record that the full eval dry run passed when run again
- `5510794` Merge branch 'claude/cloud-step-4-shops' into claude/cloud-step-4-owner
- `06b26e0` Merge branch 'claude/cloud-step-4-owner-alerts' into claude/cloud-step-4-owner
- `59c0dec` Merge branch 'claude/cloud-step-4-repair-job' into claude/cloud-step-4-owner
- `5e7ca23` feat(repair-jobs): find and call shops for a paid job through the shops service
- `a015c74` fix(repair-jobs): say only what a shop call shares on the job's page
- `d2e222d` feat(owner-agent): add tables for covered vehicles, estimates and savings
- `dc59181` feat(owner-agent): cover a plan's vehicles and book shops at a time
- `9e04362` feat(owner-agent): add the member's tools for car work
- `2c69962` test: hold the shops' and the repair job's new calls to the shared lists
- `83a72c8` test(owner-agent): name the member's tools that end a run
- `57de92f` feat(account): choose covered vehicles on the Vehicles view
- `cac6d52` test(eval): add the owner agent's test conversations
- `e62bc32` docs(owner-agent): add the contract and rule 27
- `064ff1d` Merge branch 'claude/cloud-step-4-owner-agent' into claude/cloud-step-4-owner

## Checks, on `064ff1d` (the commit before this report)

`npm run check` (typecheck, lint and tests, Node 24):

```
 Test Files  254 passed | 8 skipped (262)
      Tests  5161 passed | 47 skipped (5208)
   Duration  1714.21s
```

`npm run test:postgres` (PostgreSQL 18.7, as a login that is not a superuser):

```
 Test Files  261 passed (261)
      Tests  5150 passed | 1 skipped (5151)
   Duration  1111.46s
The tests passed (exit 0).
```

An earlier real-server run, on `5e7ca23`, had two failures, both in shared lists. The lead fixed them in `2c69962`, and the run above passes.


## For the lead at the merge

1. **Merge the commit before the report's**, not the branch's head, and move this file into `output/research/`.
2. **Order the journal with step 3's 0076 to 0085.** This step's `when` values are all above 1796712678693. If step 3's are higher, raise this step's entries in order. Re-chain the snapshot `prevId` of 0086 onto step 3's last, and add step 3's tables to 0094's snapshot. `npx drizzle-kit generate` must find no change.
3. **Wire step 3's voice engine to the shop-call port** (`src/shops/caller.ts`). Pass it as `overrides.shopCaller`, or as a new `SHOPS_CALLER` value in `shopServiceFrom` (`src/app.ts`), and hand it `app.shopResults` for outcomes. `callFacts(callId)` gives it the number and the list's marks. The question the owner answers YES to promises three things, and the caller has to keep all three:
   - the call says it is Ambaron, an AI assistant;
   - it shares only the vehicle and the job;
   - it is made in the shop's open hours.
4. **Shared lists step 3 will meet:**
   - the model-text hashes and the tool-args count (`2 * 14 + 2`);
   - the `units` and `trace` tool lists;
   - `actions_kind_check` (redefined in `0093_repair_job_rights.sql` to add `refund.repair_job`);
   - `OWNER_FAULTS`;
   - `DELETION_ORDER`;
   - `SCOPED_TABLES`;
   - the `systemRun` list.
5. **Real-model runs, the lead's, since the model's rules changed.** The test conversations are `51-renewals.json`, `55-shops.json` and `56-owner-agent.json`. The repair job adds no rule line. Then run the shop search itself on a real model, as on 8 December, with made-up places in the prompts where possible.
6. **The Sol review**: one pass and one fix round over the whole branch.
7. **The shop card's design.** The card in a text is a plain stand-in, drawn by the server, and is to be designed with mocks first.
8. **Before launch:**
   - one Stripe test-mode checkout and refund for the repair job;
   - Cameron's reading of every sentence below;
   - Visor's answer on whether a statistics figure about an owner's own vehicle is inside its Permitted Integration.

## Choices made here that Cameron should confirm

Each is also at the end of its contract.

**Covered vehicles** (`docs/owner-agent.md`)
- 30 days between changes of the covered vehicles.
- The vehicles saved first are covered by default.
- The choice is made on the website only, not by text.
- Recalls, renewal dates and the check work for every saved vehicle. Only calls to shops and loan arithmetic need a covered one.
- A saving counts at the booking.
- The "Savings this year" line is shown on the Vehicles view.
- The estimate audit is by link in this build.
- A booking's time travels in the job's words.

**Which recalls alert** (`docs/owner-alerts.md`)
- At a vehicle's first lookup: one summary, or silence (`VEHICLE_RECALLS_FIRST`, default `summary`).
- Every new campaign, or only those with a do-not-drive or park-outside warning (`VEHICLE_RECALLS_TELL`, default `all`).
- Members get the text alone, or the text and the email.
- The price minimums: $500 and 3%.
- Renewal reminders 30 and 7 days before the date, and nothing after it.

**The repair job** (`docs/repair-job.md`)
- The price is $15, the top of the brief's $12 to $15.
- A job runs 7 days.
- Any quote $1 or more below the estimate keeps the fee.
- The fee is charged up front and refunded, not charged on success.
- A job can be cancelled for a refund only before its calls are approved.
- An account with an open job cannot be deleted.
- "Repair job" is a working name.

**Shops and geocoding** (`docs/shops.md`)
- A shop with no stated hours gets default hours of Monday to Friday, 8 to 5.
- Distance is measured between ZIP centres, said as "about". A street-level distance would need a geocoder, which is a new vendor.
- No first name is given to a shop.
- The caps:
  - three shops a search, within 25 miles;
  - five searches and five calls a customer a day, and twenty calls in 30 days;
  - 300 searches and $10 a day overall.
- The stand-in card.

## New sentences a person reads

Every sentence is in a wording constant. Nothing of it reaches a person before Cameron has read it. The four lists are the workers'. The lead added one format and changed one sentence:

- The place line under a shop on the repair job's page reads "{city}, {state}, {n} miles" (for example "Miami, FL, 4 miles"; `placeWords` in `src/repair-jobs/shops-work.ts`).
- The job page's sentence on what shops are told now reads "Shops are told your vehicle, its mileage if you gave it, and the work on your estimate. Never your name, phone number or email." The repair-job list below already has it.

## Wording list: step 4, owner alerts (recall, renewal and price alerts for saved vehicles)

Every new sentence a person reads, for Cameron to read before any of it reaches a real person. All of it is code's fixed words, in `app/src/owner-alerts/wording.ts` unless another file is named. `{...}` is filled by code from stored rows. Branch `claude/cloud-step-4-owner-alerts`.

Examples below use a saved 2019 Honda CR-V. "{name}" is the model year, make and model ("2019 Honda CR-V"); "{car}" is the vehicle's own name as the Vehicles view shows it (`carName`, its trim included when saved).

### Email subjects (`app/src/alerts/mail.ts`)

- Recall: "A safety recall for your vehicle's model"
- Renewal: "A renewal date for your vehicle is coming up"
- Price: "The typical price of your vehicle's model moved"

### Recall alert

**First lookup, summary (email lead):**
"NHTSA, the federal safety agency, lists {N} safety recalls for {name} vehicles." ("1 safety recall" for one.)

**First lookup, summary (text to a member):**
"NHTSA, the federal safety agency, lists {N} safety recalls for {name} vehicles. A recall can cover only some vehicles of a model year, so check your VIN with NHTSA's recall lookup. I'll tell you when a new one is listed."

**New campaigns (email lead):**
- one: "NHTSA, the federal safety agency, has listed a new safety recall for {name} vehicles."
- several: "NHTSA, the federal safety agency, has listed {N} new safety recalls for {name} vehicles."

**New campaigns (text to a member):**
- one: "NHTSA has listed a new safety recall for {name} vehicles ({24V123000})."
- several: "NHTSA has listed {N} new safety recalls for {name} vehicles ({24V123000, 24V456000} and {K} more)."
- then, when a warning is among them, one of: " NHTSA marks it with a do-not-drive or park-outside warning." / " NHTSA marks at least one of them with a do-not-drive or park-outside warning."
- then: " A recall can cover only some vehicles of a model year, so check your VIN with NHTSA's recall lookup."

**Email lines under the lead:**
- "A recall can cover only some vehicles of a model year, so look up your vehicle's VIN at NHTSA's recall lookup to see whether yours is included."
- when a warning is among them: "NHTSA marks a recall listed here with a do-not-drive or park-outside warning, so look up your VIN soon."
- one line a campaign, up to five, newest first: "Recall {24V123000}, reported {March 4, 2024}" and, with a warning, ", with a do-not-drive or park-outside warning"

**Email buttons:** "Look up your VIN at NHTSA" (to https://www.nhtsa.gov/recalls), "Your vehicles" (to the Vehicles view).

### Renewal reminder

**Email lead:** "The {registration | insurance} for your {car} is due for renewal on {January 8, 2027}, {in 30 days | in 7 days | tomorrow | today}."

**Email line:** "When you renew, add the next date on your vehicles page, and Ambaron will remind you again."

**Text to a member:** "Reminder: the {registration | insurance} for your {car} is due for renewal on {January 8, 2027}, {in 30 days}. When you renew, text me the next date and I'll remind you again."

**Email button:** "Your vehicles".

### Price alert

**Email lead, and the text's first sentence:** "The typical asking price of {name} vehicles for sale within {75} miles of {33130} is about {$21,400}, {up | down} from about {$22,100} on {November 8}."

**Line under it (email line, and the text's second sentence):** "That's the middle asking price of {42} similar listings, not an appraisal of your vehicle or an offer for it."

**Email button:** "Your vehicles".

### Every vehicle email's footer

- "You're getting this email because you saved a vehicle on Ambaron."
- The stop link's words: "Stop vehicle emails"
- (The postal address and the account link are the alert emails' existing ones.)

### The Vehicles view (`/account/vehicles`)

- Lead above the vehicles: "Ambaron checks NHTSA's recalls for each vehicle's model year, reminds you before each renewal date you add, and watches the typical asking price of similar vehicles."
- When vehicle emails are stopped, a section "Vehicle emails": "Vehicle emails are off. Turn them on to get recall, renewal and price emails again." and the button "Turn on vehicle emails"
- Row "Safety recalls", one of:
  - "Not checked yet. Ambaron checks NHTSA's list soon after a vehicle is added."
  - "NHTSA's list doesn't know this make and model as saved."
  - "Checked against NHTSA's list for this model year. Ambaron will tell you when a new recall is listed."
  - "NHTSA lists {3} safety recalls for this model year." followed by the campaigns told, as the email's campaign lines
  - with the button "Look up your VIN at NHTSA"
- Rows "Registration renewal" and "Insurance renewal": "Due {January 8, 2027}." or "No date added.", with the button "Add date" or "Change"
- Row "Typical asking price", one of:
  - "About {$21,400}, the middle asking price of {42} similar vehicles for sale within {75} miles of {33130}, as of {December 8, 2026}. Not an appraisal or an offer."
  - "Not checked yet."
  - "Add your ZIP code below to see it."
- Section "Your ZIP code": "Typical asking prices are counted from vehicles for sale near it." or, when none is set and a search has one, "Typical asking prices are counted near the ZIP code of your latest search. Add one here to use another."; field "ZIP code"; button "Save"; refused: "Enter a five-digit ZIP code."

### The renewal page (`/account/vehicles/renewal`)

- Browser tab: "{Registration renewal | Insurance renewal}: {car} | Ambaron"
- Heading: "Registration renewal" or "Insurance renewal"
- Lead: "{car}. Add the date it's due for renewal, and Ambaron will remind you before it."
- Field: "Renewal date"; buttons "Save" and, when a date is set, "Clear"
- Refused: "Enter a date from today to five years from now."

### The stop page (`/vehicle-mail-stop/...`)

- Heading and tab: "Stop vehicle emails"
- "Stop recall, renewal and price emails about your saved vehicles."
- Button: "Stop vehicle emails"
- "Or stop all email from Ambaron. Sign-in codes you ask for still come."
- Button: "Stop all email from Ambaron"
- After a press: heading "Vehicle emails stopped", "You won't get more recall, renewal or price emails about your vehicles. You can turn them back on from the Vehicles page of your account."
- After "Stop all email": the existing page of the search alerts' stop link.

### What the model reads (not shown to a person, listed because it shapes what the model says)

- Rule line (`app/src/agent/rules/cars.ts`): "When the buyer gives the date one of their vehicles is due for registration or insurance renewal, or asks to remove one, call set_renewal with the date as they gave it: never work a date out from words such as next month, and code refuses one they did not write. Never say what a renewal costs, what is owed or what the state requires."
- `set_renewal`'s description and outputs (`app/src/owner-alerts/tools.ts`): "Tell the owner the date is saved and Ambaron will remind them before it. Say nothing of what the renewal costs."; "Tell the owner the date is removed and no reminder will come for it."; "No date of that kind was set for this vehicle. Nothing changed."; the refusals (not in the owner's words, date passed, not a date of the calendar, more than five years on, not one of the owner's vehicles, account being deleted), each ending "Nothing was set" or "Nothing was changed" and telling the model to ask the owner.

## New wording: repair shops and calls to them (build step 4, part shops)

Every new sentence an owner would read. Cameron has not read any of them yet, and none has reached a real phone. Each sentence lives in a constant:

- `SHOP_WORDS` and `PURPOSE_WORDS` are in `app/src/shops/wording.ts`.
- The rule line is in `app/src/agent/rules/shops.ts`.
- The tools' answers to the model are in `app/src/shops/tools.ts`.

Words in braces are filled by code from stored rows:

- `{vehicle}` is "2019 Honda CR-V";
- `{phone}` is the number as a person reads it, for example "(305) 555-0142";
- `{amount}` is dollars formatted by code.

### The text of cards (`SHOP_WORDS`)

| Constant | Sentence |
| --- | --- |
| `resultsIntro` | I found {count} repair shops near {zip} for your {vehicle} ({job}). / I found 1 repair shop near {zip} for your {vehicle} ({job}). |
| `cardText` (under each picture) | {place}. {name} / {link} |
| `resultsClosing` | Want me to call any of them? Tell me which ones, and whether it's to ask for a price or to book a time. |
| `noneFound` | I couldn't find a repair shop near {zip} for that job whose number I could check. You could try a different job description or ZIP code. |
| `searchFailed` | I couldn't search for repair shops just now. Please ask me again in a little while. |

### Drawn on each card's picture (a plain stand-in, not a design)

| Constant | Sentence |
| --- | --- |
| `cardConfirmed` | Number checked on the shop's own site |
| `cardUnconfirmed` | Number not yet checked on the shop's own site |
| `cardMiles` | About {miles} mi away / In your ZIP code / Distance not known |
| `cardDefaultHours` | Usual hours (not stated by the shop): {hours} |
| `cardKind` | Independent shop / Chain shop / Dealer service / Repair shop |

### The question and its answers

**`callQuestion`.** Its lines, in order:

1. "Reply YES and I'll call these {n} shops to {purpose} for your {vehicle} ({job}):". With one shop it reads "this shop".
2. One line per shop: "{n}. {name}, {phone}".
3. "I'll say I'm Ambaron, an AI assistant calling for a customer, and share only your vehicle and the job. I won't give your name or number. Calls are made during each shop's open hours. Reply NO to cancel."

**`PURPOSE_WORDS`** fill {purpose}:

- ask for a price
- book a time
- check they're open and can take the job

**The answers:**

| Constant | Sentence |
| --- | --- |
| `yes` | OK, I'll call the {n} shops during their open hours and text you what each one says. / OK, I'll call the shop during its open hours and text you what it says. |
| `no` | OK, I won't call them. |
| `changed` | Something about those shops changed since I asked, so I haven't called. Ask me again if you'd still like me to. |
| `noWindow` | {name} isn't open in the next week as far as I can tell, so I won't call it. |
| `doNotCall` | {name} has asked not to get calls from Ambaron, so I won't call it. |
| `capReached` | You've reached the most shop calls for now, so I haven't called. You can ask again later. |

A YES or NO that does not come directly after the question is answered with the whole question again. No new sentence is used for that.

### A call that was not made (`refused`, by reason)

| Reason | Sentence |
| --- | --- |
| do_not_call | {name} has asked not to get calls from Ambaron, so I didn't call. You can call them yourself at {phone}. |
| mobile_number | {name}'s number is a mobile line, and I don't call those. You can call them yourself at {phone}. |
| outside_window | I couldn't call {name} while it was open, so I didn't call. |
| cap_reached | I've made the most calls I can for now, so I didn't call {name}. |
| not_configured | Calls to shops aren't available right now, so I didn't call {name}. You can call them yourself at {phone}. |
| changed | Something about {name} changed since you said yes, so I didn't call. |

### What a call came to

| Constant | Sentence |
| --- | --- |
| `quoted` | {name} quoted {amount} for the job. / {name} answered, but didn't give a price for the job. |
| `booked` | {name} booked you in for {Tue, Dec 9 at 10:30 AM}. |
| `notes` | Notes from the call: "{the voice engine's summary, at most 280 characters}" |
| `noAnswer` | {name} didn't answer. |
| `voicemail` | {name}'s line went to voicemail. |
| `busy` | {name}'s line was busy. |
| `wrongNumber` | The number I had for {name} reached someone else, so I've taken it off my list. |
| `closed` | {name} said it's closed. |
| `refusedAi` | {name} didn't want to talk with an AI assistant. You can call them yourself at {phone}. |
| `askedNotToCall` | {name} asked not to get calls from Ambaron, so I won't call them again. You can call them yourself at {phone}. |
| `failed` | My call to {name} didn't go through. |

### For the model only (not read by an owner)

- **The rule line** (`SHOP_RULE_LINES.buyer`): "When the owner wants a repair shop for one of their saved vehicles, call find_shops with that vehicle and the job in their own words; code finds the shops, checks each one and texts them. To have Ambaron call shops for a price or a booking, call ask_to_call_shops with the shops' ids: code texts the owner the question, and no shop is called until they answer YES. Never type a shop's name, number, hours, price or opening yourself, never say a call was made or a price given until code has said so, and never ask the owner to confirm a call in your own words."
- **The tools' refusals** to the model, in `src/shops/tools.ts`: `NOT_CONNECTED`, `NOT_ONE_OF_THEIRS`, `NOT_A_MEMBER`, `NOT_COVERED`, `JOB_NOT_THEIRS`, `NO_ZIP`, `ZIP_NOT_THEIRS` and `CANNOT_TEXT`, plus the five `ask_to_call_shops` refusals. `NOT_COVERED` tells the model to say the plan covers fewer vehicles than are saved, and that the owner can choose which ones on the Vehicles page. That choosing is not built yet (CLAUDE.md, 7 December), so the sentence promises something that does not exist until the coverage piece lands.

### Points for Cameron's reading

- **What the question promises about the call.** It says three things:
  - the call names Ambaron as an AI assistant;
  - it shares only the vehicle and the job;
  - it happens in the shop's open hours.

  Step 3's caller must keep all three. "Only the vehicle and the job" includes the mileage when it is known.
- **A shop's words reach the owner in quotes.** "Notes from the call" quotes the voice engine's summary, which carries what a shop said. It is set apart in quotes and cut to 280 characters, but it is outside content that reaches the owner.

## Wording list: the one-off repair job (step 4, worker 3)

Every new sentence a person reads, as written in code, for Cameron to read before anything reaches a
real person. Each lives in one wording constant: `src/repair-jobs/wording.ts` (`OFFER_WORDS`,
`JOB_WORDS`, `outcomeWords`, `repairJobMailSubject`, `repairJobMailLead`) and, for the email's
button and fallback subject, `MAIL_WORDS` in `src/alerts/mail.ts`. Amounts are filled from stored
rows; the examples use the defaults ($15 fee, an estimate of $450).

"Repair job" is the product's name as written here (`REPAIR_JOB_NAME`); it is a working name.

### The offer (`/repair-jobs/offer/:checkId`)

- Title: "Get other quotes for this repair"
- Lead: "Ambaron calls shops near you, asks each one to quote the same job, and puts every quote side by side."
- Price: "$15, once."
- Guarantee: "If no shop quotes less than your estimate's $450, you get the $15 back, in full and automatically."
- "The job"
- "Your estimate: $450"
- Field: "Your ZIP code", with "Shops near it are called."
- Field: "Mileage (optional)"
- What shops are told: "Shops are told your vehicle, its mileage if you gave it, and the work on your estimate. Never your name, phone number or email."
- Button: "Pay $15 and start"
- Signed out: "Sign in or create a free account to start. Then come back to this page." Buttons: "Create a free account", "Sign in"
- An estimate with no total: title "This estimate can't start a repair job", and "This estimate's total couldn't be read, so there's nothing for a quote to beat. Try a clearer photo of the page."
- Refusals: "Enter a five-digit US ZIP code." / "Enter the mileage as a whole number, or leave it empty." / "Payment couldn't be started just now. Nothing was charged. Try again in a minute."

### The page with Stripe's link

- "Pay for your repair job"
- "$15, once. You'll pay on Stripe's page, then come back here."
- Buttons: "Continue to payment", "Back to your repair job"

### The job's page (`/repair-jobs/:id`)

- Title: "Your repair job"
- "Your estimate: $450"
- "Paid $15."
- Waiting for the payment: "Your payment hasn't come through yet. If you've paid, this page updates within a minute." Button: "Pay $15"
- "Paid. Ambaron is finding shops near you."
- "Approve the calls"
- "Ambaron calls each shop below, says it's an AI calling for a customer, and asks for a quote for this job."
- Buttons: "Call these shops", "Cancel and get a refund"
- "You can cancel for a full refund until you approve the calls."
- "Calling shops. You'll get an email when the quotes are in."
- "What the shops said"
- While it works: "If no shop quotes less than $450 by December 15, your payment is refunded in full."
- Ends:
  - "Example Auto Care quoted $380, $70 less than your estimate."
  - "No shop quoted less than your estimate, so your $15 is refunded in full."
  - "Cancelled. Your $15 is refunded in full."
  - "Ambaron couldn't find shops to call for this job, so your $15 is refunded in full."
  - "This job was refunded, so it has ended."
  - "This payment was disputed with your bank, so the job has stopped."
  - "This checkout expired before it was paid. Nothing was charged."
- Refund: "Your refund is on its way. Card refunds usually show in 5 to 10 business days." / "Your refund has gone through." / "Your refund needs one more step at our end, so it can take a few days longer."
- Answers: "The calls are approved." / "The calls couldn't be started just now. Try again in a minute." / "Cancelled. Your refund is on its way." / "This job can't be cancelled now. A job can be cancelled until its calls are approved." / "There's nothing to approve on this job right now."
- Not theirs: "This repair job isn't on your account." Links: "Your account", "Check another estimate"
- Each call's outcome: "Quoted $380" / "Quoted, with no total given" / "Booked" / "No answer" / "Went to voicemail" / "Line busy" / "Wrong number" / "Closed" / "Wouldn't talk with an AI" / "Asked not to be called" / "The call didn't go through"

### The account page

- Delete my data, refused: "We can't delete this account yet because a repair job on it is still running or being refunded. Nothing was deleted."

### The emails

Each has the subject, the lead-in below, a button "See your repair job" (also in the text part as "See your repair job: {link}"), and the alerts' footer with the postal address and the stop link.

- Paid: subject "Your repair job is paid"; "Your repair job is paid. Ambaron is finding shops near you. Approve the calls on your job's page when they're listed."
- A saving: subject "A shop quoted less for your repair"; "A shop quoted $380 for your repair, $70 less than your estimate. Every quote is on your job's page."
- No saving: subject "No lower quote, so your repair job is refunded"; "No shop quoted less than your estimate of $450, so your $15 is being refunded in full."
- Cancelled: subject "Your repair job is cancelled"; "Your repair job is cancelled, and your $15 is being refunded in full."
- No shops: subject "Your repair job is refunded"; "Ambaron couldn't find shops to call for your repair, so your $15 is being refunded in full."
- Refunded by hand: subject "Your repair job was refunded"; "Your repair job's $15 was refunded, so the job has ended."
- Fallback subject (never used while a job's subject is given): "Your repair job"

### The owner's two faults (`docs/owner.md`)

- `repair_job_refund_needs_owner`: "A repair job's refund cannot be settled by code. The job's row holds the reason." / "Read the job's refund_reason and refund_detail, and settle the refund at the payment provider or pay the customer another way."
- `repair_job_disputed`: "A repair job's payment was disputed with the customer's bank. The answer is due at the payment provider." / "Answer or accept the dispute at the payment provider before its deadline."

### Checked

No "garage"; no hedge ("not on sale yet", "would", "as planned"); no figure that is not the setting's or a stored row's; no customer, partner or result invented. The shop names on the pictures are the stand-in's made-up "Example" shops.

## New sentences a person reads: step 4, owner agent

Every new fixed sentence of this part. `{...}` is filled by code from stored rows or code's own arithmetic. File: `app/src/owner-agent/wording.ts` unless another is named. None has been read by Cameron; nothing reaches a real phone before he has.

### The Vehicles view: covered vehicles (`COVERAGE_WORDS`)

| Constant | Text |
| --- | --- |
| `sectionName` | Covered vehicles |
| `lead` | Your {Plus} plan covers {2 vehicles} for calls to shops and loan checks. You've saved {3}, so choose which {2 it covers}. (one vehicle: "which one it covers") |
| `leadAll` | Your {Plus} plan covers all {2} of your saved vehicles for calls to shops and loan checks. / one vehicle: Your {Plus} plan covers your saved vehicle for calls to shops and loan checks. |
| `covered` | Covered by {Plus} |
| `notCovered` | Not covered |
| `choose` (button) | Save choice |
| `changeRule` | You can change your choice once every {30} days. |
| `nextChange` | You can change it again on {December 30}. |
| `moveUp` | To cover more vehicles, move to the Family plan, which covers up to 5. |
| `moveUpButton` (link) | See Family |
| `saved` | Your choice is saved. |
| `tooMany` | Your plan covers {2 vehicles}. Choose up to {2}. |
| `none` | Choose at least one vehicle. |
| `tooSoon` | You changed this recently. You can change it again on {December 30}. |
| `same` | Nothing changed: those are the vehicles your plan covers now. |
| `notSaved` | One of those vehicles isn't saved anymore. Please choose again. |
| `notCovering` | Your plan doesn't cover vehicles for car work. |

### The Vehicles view: savings (`SAVINGS_VIEW_WORDS`)

| Constant | Text |
| --- | --- |
| `name` | Savings this year |
| `line` | {$150.50} on {1 repair} booked through Ambaron, against prices you were quoted elsewhere. |

### Texts from the tools (`OWNER_AGENT_WORDS`)

| Constant | Text |
| --- | --- |
| `checkLink` | You can check a repair estimate or a dealer quote here: {link} / Upload a photo of it, and Ambaron checks the math, the tax and the fees and marks anything that looks off. The photo isn't kept. |
| `quotesHead` | What the shops said for your {2019 Honda CR-V} ({brake pads}): |
| `quotedLine` | {Shop}: quoted {$420}. / {Shop}: answered, no price given. |
| `bookedLine` | {Shop}: booked for {Tue, Dec 9, 9:00 AM}. |
| `stillCalling` | 1 call is still under way. I'll text you what it says. / {2} calls are still under way. I'll text you what each one says. |
| `noQuotesYet` | No shop has given a price yet for your {vehicle} ({job}). |
| `noCalls` | I haven't called any shops for you yet. Ask me to find shops for a repair, and I can call them for a price. |
| `yourEstimate` | You said you were quoted {$480} elsewhere. |
| `estimateNoted` | Noted: you were quoted {$480} elsewhere for your {vehicle} ({job}). If a shop I call quotes less and you book it through me, I'll count the difference in your savings. |
| `recallsListed` | NHTSA, the federal safety agency, lists {3 safety recalls} for {2019 Honda CR-V} vehicles. |
| `recallsNewest` | The newest: |
| `recallsMore` | and {2} more |
| `recallsNoneListed` | NHTSA's list has no safety recall for {name} vehicles right now. That doesn't settle your own vehicle, so check its VIN with NHTSA's recall lookup. |
| `recallsNotMatched` | NHTSA's list doesn't know {name} as saved, so I can't say what it lists. You can check your VIN with NHTSA's recall lookup. |
| `recallsNotAsked` | I can't reach NHTSA's recall list right now. You can check your VIN with NHTSA's recall lookup. |
| `recallsLookup` | NHTSA's recall lookup: {NHTSA's address} |
| `recallCaveat`, `recallWarning` | Reused from the owner alerts (`OWNER_ALERT_WORDS`, worker 1's list); not new. |
| `loanOne` | For {$18,000} at {7.9%} APR over {48} months: about {$438} a month, {$3,040} in interest, {$21,040} in all. |
| `loanNow` | Your loan now: about {$438} a month for {48} more months, {$21,040} in all from here. |
| `loanNew` | Refinanced at {5.9%} APR over {48} months: about {$422} a month, {$20,250} in all from here{, the $300 in fees included}. |
| `loanChange` | That's {$16 a month less / $16 a month more / The same a month}, and {$790 less in all / ... more in all / the same in all}. |
| `loanLonger` | The new term is longer, so you'd make more payments: that's why the total can go up even when the monthly payment goes down. |
| `loanBreakEven` | The lower payment pays back the {$300} in fees in about {19 months}. |
| `loanNeverBack` | The monthly payment doesn't go down, so the {$300} in fees isn't paid back by it. |
| `loanCaveat` | This is arithmetic from the figures you gave, not an offer from a lender. A lender's own figures can differ with fees, the first payment date and rounding. |
| `renewalsHead` | The renewal dates you've saved: |
| `renewalLine` | {2019 Honda CR-V}: {registration / insurance} due {March 3}. |
| `renewalsNone` | You haven't saved a registration or insurance renewal date yet. Text me the date one is due and I'll remind you before it. |
| `renewalsMore` | When you renew, text me the next date and I'll remind you again. |
| `savingsHead` | In {2026}, Ambaron has saved you {$150.50} on {1 repair}: |
| `savingsLine` | For {brake pads} on your {2019 Honda CR-V}: {$480} quoted elsewhere, {$329.50} at {Shop}, {$150.50} saved. |
| `savingsNone` | No savings counted yet in {2026}. I count one when a shop I call quotes less than a price you were given elsewhere, and you book that shop through me. |
| `savingsHow` | I count a saving only from a price you told me and a shop's quote I got, once you've booked that shop through me. |

(The figures in braces are examples of the shape, not worked results.)

### Changed in the shops' wording (`app/src/shops/wording.ts`, `SHOP_WORDS`)

| Constant | Text |
| --- | --- |
| `callQuestion`, first line, for a booking | Reply YES and I'll call {this shop / these 2 shops} to {book} ({Tuesday morning}) for your {2019 Honda CR-V} ({brake pads}): — the time in brackets is the owner's own words, and appears only for purpose book. |
| `jobWithTime` (read by the caller, not texted) | {brake pads}, for {Tuesday morning} |

### For the model only (not read by a customer)

- The rule lines `OWNER_RULE_LINES.buyer` (`app/src/agent/rules/owner.ts`), seven lines.
- The tools' descriptions and refusals (`app/src/owner-agent/tools.ts`; `book_needs_time` and `time_not_in_owners_words` in `app/src/shops/tools.ts`).

## Research

## Recall, renewal and value alerts for saved vehicles: how others do it

Researched 2026-12-08, for step 4 of the restructure, part 1 and 2 (worker 1, owner alerts). Nothing earlier on file was available in the cloud session (no `output/research/`); the contracts `docs/recalls.md`, `docs/alerts.md`, `docs/listings.md` and `docs/vehicles.md` were read as the starting point.

### The questions

1. Recalls: at a saved car's first lookup, tell what is listed now (once, as a summary) or take it silently as a baseline? Alert on every campaign, or only do-not-drive / park-outside ones? How often to look up?
2. Renewals: how many days before a registration or insurance renewal to remind, and how many reminders? What happens to a date that has passed?
3. Value: what figure, how often, what move is worth an email, and what may be kept?
4. Members: email and text, or text alone?
5. Does a vehicle alert get a stop of its own?

### The answer

The field splits on the first lookup: NHTSA's own email tells only of recalls reported after you subscribe, and the VIN-based owner tools (Ford's app, CARFAX Car Care, Toyota's app) show what is open on the car when you sign up. Ambaron cannot see one car's open recalls, so it proposes one summary at the first lookup (how many campaigns NHTSA lists, and "check your VIN at NHTSA's recall lookup"), then an alert for each newly listed campaign; the first is a setting (`summary` or `baseline`). Every campaign alerts, since the law has makers notify owners of every safety recall and NHTSA's own email sends all; the do-not-drive and park-outside ones are marked; "warning only" is a setting. Lookups weekly (NHTSA's own email is a weekly digest). Renewals: state DMVs send two to four reminders between 90 days and the due date; Ambaron sends two, 30 and 7 days before (a setting), and a passed date waits for the owner's next one. Value: KBB's tracker emailed on a 2% move, Carvana and Motorway send monthly; Ambaron checks monthly and emails on a move of at least $500 and 3% (settings), says it as the typical asking price of similar cars for sale (Visor says it is not a valuation product), and keeps only the last figure shown for each car. Members get the text alone, with the email a setting, since every DMV that offers both lets the person choose and Ambaron has no preference page yet. A vehicle alert has a stop of its own beside "stop all email", as RFC 8058 and Google's sender page describe lists.

### Sources

Pages that refused this session's reader, so not read (Cameron can open them in his own browser): nhtsa.gov/recalls and its archived copies (403 or rate limit), www-odi.nhtsa.dot.gov/nhtsa/subscriptions (host not reachable from this session), carvana.com/value-tracker (403), consumerreports.org's recall article (403), mass.gov's RMV press release (403), trafficsafetymarketing.gov's NHTSA talking points (403). What they say is known here only from search snippets, and nothing below rests on a snippet alone unless it says so.

- **KBB "Follow This Car"**: kbb.com/car-news/kbbs-new-follow-this-car-tracks-changes-in-your-vehicles-value. Read 2026-12-08. Up to five vehicles; an email "when the price moves more than 2%" either way; pricing data refreshed weekly; compared against the original valuation. The article is of April 2012, and whether the feature still runs is not known (no current page found).
- **Motorway (UK) Car Value Tracker**: help.motorway.co.uk, "How often will I receive a Car Value Tracker email alert?". Read 2026-12-08. "an email notification every 30 days reminding you to get your updated valuation".
- **Cars.com Your Garage**: cars.com article on Your Garage. Read 2026-12-08. Owners "track the value of their vehicle over time"; "current estimated market value"; no cadence or email stated.
- **Carvana Value Tracker**: carvana.com/value-tracker refused the reader (403). From search snippets only: a personalized value monthly, frequency chosen by the user.
- **Visor's documentation**: api.visor.vin/docs/data-works.md and .../count-and-aggregate-listings-by-facet.md. Read 2026-12-08. Lists "A valuation or appraisal product" under what not to infer; `GET /v1/facets` returns `count`, `median`, `mean`, `stddev` for price, takes `min_mileage`/`max_mileage`, `trim`, `inventory_type` (`used` excludes certified: pass `used,certified`), `postal_code` and `radius` up to 500; "a metric returns null when fewer than ten records have a value". No licence page in the docs index (api.visor.vin/docs/llms.txt); the licence clause quoted in CLAUDE.md (section 7, read by the lead on 2026-12-04) is the only text on storage.
- **NY DMV**: dmv.ny.gov/more-info/get-email-andor-text-reminders. Read 2026-12-08. Registration reminders "between 75 and 90 days, 45 and 60 days, and 30 and 45 days until expiration"; "email and/or text reminders".
- **Indiana BMV**: in.gov/bmv/.../renewal-notification-preferences. Read 2026-12-08. Registration: texts and emails 60, 30 and 7 days before and on the due date; a past-due email the day after.
- **Virginia DMV**: dmv.virginia.gov/vehicles/registration/enotification-info. Read 2026-12-08. "DMV emails all renewal notifications 30 days before"; "email and text reminders".
- **California DMV**: dmv.ca.gov/portal/paperless-notices/. Read 2026-12-08. "A renewal notice is sent for each vehicle about three months in advance"; per-vehicle opt-in.
- **Florida**: flhsmv.gov (IRP renewal page, by search) and the Marion and Polk county tax collectors' pages (by search): renewal notices are a courtesy and "NOT required by state or federal law"; no FLHSMV page found giving the days for an ordinary registration. Not read in full.
- **Insurers**: Jerry's pages (by search) say insurers' renewal notices come "at least one month before" expiry; GEICO's renewal guide (read 2026-12-08) gives no number.
- **Ford**: ford.com/support/how-tos/recall/recalls-and-faqs/is-there-a-recall-on-my-vehicle. Read 2026-12-08. Letters "within 60 days of the recall being issued"; the app's Recall tile "will only appear if there is an active recall on your vehicle" (by VIN); no email named.
- **Toyota**: recall notices filed with NHTSA (static.nhtsa.gov, by search): recall emails by VIN to registered owners, and recalls "visible in the App at time of announcement". Not read in full.
- **Honda**: American Honda's SMS terms (by search): texts about an outstanding safety recall, "up to 4 messages per month, per VIN"; Honda tells owners to register at mygarage.honda.com and "regularly check". Not read in full.
- **CARFAX Car Care**: app listing and CARFAX Canada support (by search): alerts "on any active open recalls on your vehicle", registration-due reminders; needs an account. Not read in full.
- **Recall Masters**: recallmasters.com (by search): mail, email, texts and calls in sequence for an open recall, to current owners. Not read in full.
- **NHTSA's recall email**: by search only (the page could not be reached): an email when a manufacturer reports a new recall for the make and model year you chose, up to five, "weekly with a summary of vehicle recalls for the previous 7 days"; it "will not tell you whether your specific vehicle is involved". NHTSA's VIN lookup shows unrepaired recalls of the last 15 years and asks people to "check regularly".
- **RFC 8058**: rfc-editor.org/rfc/rfc8058.html. Read 2026-12-08. The URI "MUST contain enough information to identify the mail recipient and the list from which" they are removed.
- **Google's email sender guidelines**: support.google.com/a/answer/81126. Read 2026-12-08. One-click unsubscribe for marketing and subscribed messages; recipients may "unsubscribe from lists individually, or all lists at once".
- **CarGurus**: help centre (by search): a global switch for marketing email; per-type email settings in the garage (community answers, older).

### What the field agrees on

- A recall notice by model year does not say the car is affected, and points the owner to a VIN check (NHTSA's email, as reported; Honda's "regularly check").
- Renewal reminders come in a ladder ending close to the date (Indiana 60/30/7/0, NY three windows from 90 to 30, Virginia 30, California about 90).
- Value tracking is either monthly or on a move of a few percent (KBB 2%, Motorway 30 days).
- One-click unsubscribe names a list; a sender may run several lists and an all-lists switch.
- Owners can choose email, text or both where both exist (NY).

### Where it splits, and why

- **The first recall lookup.** NHTSA (model-year data, like ours) tells only of new recalls; VIN tools (Ford, Toyota, CARFAX) show the open ones at once. A new owner of a used car is the case CARFAX names: makers may not have them on file. So the summary is useful, but it says only "listed for the model year".
- **Which recalls.** Every source above tells of every safety recall; Ambaron's listing card flags only the serious ones (Cameron, 2026-11-29), because there it sat on most cards. For an owner the news is rarer and the law treats all as safety recalls, so all alert, the warning ones marked.
- **Text and email.** DMVs send both when both are on file (Indiana) or let the person choose (NY). Ambaron has no preference page yet.

### What changed recently

Nothing found for the field's practice in the last months. Visor's documentation now states "a metric returns null when fewer than ten records have a value", which matches Ambaron's own floor of ten similar cars.

### How it fails

- KBB's 2012 tracker is no longer findable: a value email that does not change for months gets ignored, so an email only on a real move is kept.
- A model-year recall alert can over-warn (campaigns cover some cars only): the alert never says the car is affected.
- NHTSA's model spellings miss ("not_matched", `docs/recalls.md`): a miss is never "no recalls", and the page says the lookup could not match the name.
- A lookup that cannot be made (cap, provider down) is never news and never zero: the vehicle waits for the next pass.

### What Ambaron does, and why

- First lookup: one summary when anything is listed (`VEHICLE_RECALLS_FIRST=summary`, default), or silent (`baseline`). From the VIN tools and CARFAX's point about used-car owners; the setting is NHTSA's way.
- New campaigns: every one (`VEHICLE_RECALLS_TELL=all`, default) or only warning ones (`warning`), several new campaigns of one car in one message, the warning ones named first and marked.
- Lookups every 7 days a model year, make and model (`VEHICLE_RECALLS_EVERY_DAYS`), from NHTSA's weekly email; each group once a pass, inside `RECALLS_DAILY_MAX`.
- Renewals 30 and 7 days before (`VEHICLE_RENEWAL_DAYS=30,7`), the nearer one only when the date is entered late; nothing after the date; a passed date stays until the owner enters the next one (no source rolls a date forward by itself: a state can change the term, and an insurer's term varies).
- Value every 30 days (`VEHICLE_VALUE_EVERY_DAYS`), an email on a move of at least `VEHICLE_VALUE_MIN_DOLLARS` (500) and `VEHICLE_VALUE_MIN_PERCENT` (3) from the last figure told, from at least ten similar cars for sale; the first figure is shown on the Vehicles view and not emailed. Worded as "the typical asking price of similar ... for sale near" a ZIP code, never a value, an appraisal or an offer.
- Members: the text alone (`VEHICLE_ALERT_MAIL_TO_MEMBERS=off`), the email too when on.
- A stop of its own for vehicle alerts on the email's stop page, beside "stop all email".

### Rests on nothing found

- The $500 and 3% value thresholds (KBB's 2% is the only published figure; ours is wider, so that a monthly median's noise is not news).
- The radius for value (`VEHICLE_VALUE_RADIUS_MILES`, 75).
- Asking without trim and mileage: Visor takes both, but a decoded trim is spelt as vPIC spells it and no mileage is kept.

### For Cameron

- Recall summary at the first lookup, or NHTSA's silent baseline.
- Every new campaign, or only do-not-drive / park-outside ones.
- Members: text alone, or text and email.
- The value thresholds ($500 and 3%), and showing the first figure on the page without an email.
- Whether a figure of the listings provider's statistics about an owner's own car, not a car shown or considered for a buyer, sits inside the provider's "Permitted Integration" (CLAUDE.md quotes section 7 of the licence; the licence itself is not in the docs).

## How should Ambaron find repair shops, check them, and ask an owner to approve AI calls to them?

This file covers build step 4, part `shops` (worker 2). It was read on 2026-12-08 in a cloud session with Full network. Cameron had already settled the provider: OpenAI's web search ("Decisions of 2026-12-08" in CLAUDE.md, from the lead's test that day). This file covers the decisions inside the build.

### The answer

- **The search.** It is one Responses API request with the `web_search` tool. The request carries:
  - an approximate `user_location`;
  - a strict JSON schema;
  - `store: false`;
  - `max_tool_calls`;
  - the sources included.

  There is no retry, and only code reads the answer.
- **What code keeps.** A shop is kept only when it has a number that libphonenumber reads as a US number, and a clickable link. Every fact on a card is code's own:
  - the distance, between ZIP centres;
  - the hours, from the shop's own page or a marked default;
  - whether the shop's own site prints the number.
- **Duplicates.** Two entries are merged when any of these match:
  - the number;
  - the name plus the street;
  - the website host plus the street or the ZIP.
- **Approval and calls.** The owner approves calls by a whole-message YES to one fixed question. This is Ambaron's own pattern, used by the Buying Pass. Each call is handed to the caller once. A shop's "please stop calling" is held for every customer.
- **Mobile lines.** libphonenumber cannot tell a US mobile from a landline, so the caller (step 3) asks a line-type lookup before each call.

### Sources

| Source | Read | What it gave |
| --- | --- | --- |
| OpenAI, Web search guide, developers.openai.com/api/docs/guides/tools-web-search.md (platform.openai.com redirects there) | 2026-12-08, opened | Use `{ "type": "web_search" }` for new Responses integrations; `web_search_preview` is legacy. Parameters: `search_context_size`, an approximate `user_location` (ISO country, city, region, IANA timezone), `filters.allowed_domains` / `blocked_domains`, `include: ["web_search_call.action.sources"]`. Answers carry url_citation annotations, and results shown to users must carry clickable sources. |
| OpenAI, Pricing, developers.openai.com/api/docs/pricing | 2026-12-08, opened | The web search tool costs $10 per 1,000 calls, and search content tokens are billed at model rates. |
| OpenAI Responses reference (`max_tool_calls`, `store`, `text.format` json_schema strict), from search results on developers.openai.com | 2026-12-08, search results only | The parameter names. Counter-case: a community thread reports `max_tool_calls` being ignored in some cases (not opened). |
| Google Business Profile help on automated calls made for customers, support.google.com/business/answer/16190256 | 2026-12-08, opened | Google's agent calls businesses to book and to check prices and availability, and the calls are recorded. A business opts out by saying "Please stop calling my business", or in its profile settings. |
| Search Engine Journal on Google's "Ask for Me" (searchenginejournal.com/.../538759) | 2026-12-08, opened | The user opts in and gives details; Google calls several businesses and summarises. "All automated calls ... are explained to the person who receives the call", and businesses can opt out. The page does not describe approval for each call. |
| TechCrunch, "Muse can now place calls to U.S. businesses if you pay", 2026-11-12 | 2026-12-08, opened | Meta's Muse calls US businesses for paid subscribers. "Many businesses and receptionists hang up on calls from AI agents as soon as they identify that it's not a human". The approval flow is not described. 404 Media's report that Meta tested human callers was seen only as a search result. |
| Orrick, "Did the FCC Really Ban AI-Generated Voice Calls?", 2024-02 | 2026-12-08, opened | An AI voice is "artificial" under the TCPA. A non-marketing call to a cell line needs prior express consent, and the call must identify the business and its number. Business lines are not addressed. The FCC's own documents (fcc.gov, FCC-24-17A4.pdf) were seen as search results and not opened. |
| Twilio Lookup v2, Line Type Intelligence, twilio.com/docs/lookup/v2-api/line-type-intelligence | 2026-12-08, opened | Returns a `type` (mobile, landline, fixedVoip, nonFixedVoip and others), which is how a caller tells a mobile before dialling. The lookup is step 3's choice; it is named here as the port's reason for the `mobile_number` refusal. |
| libphonenumber FAQ (chromium.googlesource.com mirror), from a search result | 2026-12-08, search results only | US numbers are FIXED_LINE_OR_MOBILE: the library cannot tell a US mobile. This matches how the app already parses a buyer's number. npmjs.com's page for libphonenumber-js refused the reader (403). |
| Overture Maps, Places guide, docs.overturemaps.org/guides/places | 2026-12-08, opened | Places are matched on name, address, website domain and path, phone, category and location; "no attributes are merged between matches". |
| Foursquare, "Finding the right (POI) match" and its Place Match API post; Meta research, "Deduplicating a places database" (research.facebook.com) | 2026-12-08, search results only | Name, address, phone and location are the usual matching features. |
| US Census Bureau, Census Geocoder documentation | 2026-12-08, opened | Geocodes one address, or batches of up to 10,000, interpolated on TIGER ranges. The page does not say it is free or keyless. Not used, because adding a geocoder is a vendor choice. |
| Ratchet+Wrench 2025 industry survey, Consumer Reports' repair shop survey, Cox Automotive | 2026-12-08, search results only (Consumer Reports is behind a paywall) | No published figure for US repair shops' usual opening hours was found. |
| The lead's shop-search test, `output/research/shop-search-test/` and `dealer-texts-places-ses-trials.md` (as CLAUDE.md summarises them, "Decisions of 2026-12-08") | from the brief | Six Florida searches found 26 shops, all with numbers, for $0.22. 19 of 20 shops' own sites printed the number the model gave; the one miss was a shop the model merged from two. |
| Ambaron's own code: the dealer site reader (`src/dealers/own-site.ts`), the free check's OpenAI reader (`src/check/reader-openai.ts`), the Buying Pass's YES gate (`anotherTextBetween` and `PASS_END_YES_WORDS` in `src/billing/pass-store.ts`) | 2026-12-08 | Reused as they are. |

### What the field agrees on

- **Callers identify themselves and businesses can opt out.** Agents that call businesses (Google and Meta's Muse) say who is calling and let the business opt out. Google keeps that opt-out for its own calls across all users ("Please stop calling my business"). So Ambaron keeps a shop's do-not-call on the shared list.
- **Matching places.** Overture, Foursquare and Meta's research all match on phone, on name plus address, and on website. None matches on a website host alone.
- **Sources.** Results shown from web search carry a clickable source. This is OpenAI's own rule.

### Where it splits, and why

**Approval for each call.** None of the pages read describes confirming each call; Google's and Meta's flows start from the user's request. Ambaron asks the owner to approve each batch of calls by a YES to code's own question, for two reasons:
- On 6 December Cameron chose a button-like approval for each call.
- The rest of the product already approves by a whole-message YES.

### What changed recently

- **The search tool.** `web_search_preview` is legacy, and `web_search` is the tool for new Responses integrations (OpenAI guide).
- **Businesses and AI callers.** Meta's Muse began calling US businesses for paid users on 2026-11-12, and businesses hang up on AI callers (TechCrunch). This affects how often a call ends as `refused_ai`.

### What Ambaron does, and why

| Decision | What it rests on |
| --- | --- |
| The request's shape | OpenAI's guide and pricing page |
| `store: false` and a strict schema | The free check's reader, which already does this |
| Parse numbers with libphonenumber-js, and never claim a number is not a mobile | The libphonenumber FAQ (via a search result). The caller owns the line-type lookup; Twilio's page shows the kind of lookup. |
| Duplicates | Overture's matching features, reduced to exact rules because no matcher is installed |
| Do-not-call holds for every customer | Google's business help page |
| The approval | Cameron's decision and the Buying Pass's own gate |
| Hours from schema.org `openingHours` and `openingHoursSpecification` on the shop's own page | schema.org's vocabulary; its page was not opened in this session |

### Rests on nothing found

- The default hours, Monday to Friday 8 to 5 (no survey was found).
- The call window's 30 minutes and seven days.
- The caps' numbers.
- Distance by ZIP centres. This is a choice to avoid a geocoder vendor, not a field practice.

### For Cameron

These are listed in `docs/shops.md` under "Choices":
- the default hours;
- the caps;
- no first name given to a shop;
- distance by ZIP centres;
- the stand-in card.

## The one-off repair job: its payment, its savings guarantee, its refund, its length and its account

Researched 2026-12-08, for step 4 of the restructure, worker 3 (the repair job from the free
check's "Get me other quotes").

### The answer

A repair job is a one-time Stripe Checkout payment (mode=payment, card only) for the customer's
bound Stripe customer. It is paid only when Stripe's own fresh answer says so, prompted by a
verified delivery, by the customer's return to the job page, or by housekeeping, as Stripe's
fulfilment guide says (webhook and landing page both, idempotent, retrieve the session and check
`payment_status`). The guarantee is the bill negotiators' shape, "no savings, no fee": when no shop
Ambaron reached quotes the same job below the estimate, the whole fee is refunded by code, with no
claim to make. The refund is one request under a key made from the job; an unknown outcome is
found out by reading Stripe's list of the payment's refunds, with at most one replay under the same
key inside its 24 hours; a refusal is handled by its reason; a dispute ends the job, since Stripe
does not allow a refund outside the dispute while it is open. The job needs an account first. It
runs 7 days (a setting); that length rests on nothing found.

### Sources

Stripe (the provider):
- Stripe, "The Refund object": https://docs.stripe.com/api/refunds/object. Read in full
  2026-12-08. Status is `pending`, `requires_action`, `succeeded`, `failed` or `canceled`;
  `failure_reason` is `lost_or_stolen_card`, `expired_or_canceled_card`,
  `charge_for_pending_refund_disputed`, `insufficient_funds`, `declined`, `merchant_request` or
  `unknown`; `pending_reason` is `processing`, `insufficient_funds` or `charge_pending`.
- Stripe, "Refund and cancel payments": https://docs.stripe.com/refunds. Read in full 2026-12-08.
  "Refunds use your available Stripe balance"; a card refund can stay pending and then fail
  (`refund.failed`), when "you need to arrange an alternative way of providing your customer with
  a refund"; events `refund.created`, `refund.updated`, `refund.failed`, `charge.refunded`; a card
  refund can be cancelled in the Dashboard within a short window.
- Stripe, "How Checkout works" (hosted page):
  https://docs.stripe.com/payments/checkout/how-checkout-works.md?payment-ui=stripe-hosted. Read in
  full 2026-12-08. A session is `open`, `complete` or `expired`; `payment_status` is `paid`,
  `unpaid` or `no_payment_required`; a session expires after 24 hours by default (`expires_at`
  from 30 minutes to 24 hours).
- Stripe, "Fulfill orders" (full page): https://docs.stripe.com/checkout/fulfillment.md?ui=full-page.
  Read in full 2026-12-08. Fulfil from both the webhook and the landing page; make fulfilment
  idempotent; retrieve the Checkout Session and check `payment_status` before fulfilling.
- Stripe, "How disputes work": https://docs.stripe.com/disputes/how-disputes-work. Read in full
  2026-12-08. "You can't issue a refund outside the dispute process while the dispute is open."
- Already on file and reused, not read again: the pass's refund research of 2026-11-29 to 30
  (docs/pass.md, rule 12: N1 to N4; Stripe's "Idempotent requests" and "Advanced error handling").

How comparable products word and keep a guarantee:
- Billshark: https://billshark.com. Read 2026-12-08. "We guarantee savings, or you don't pay a
  fee"; "If no savings are found, you do not pay for bill negotiation". Fee 40% of savings, taken
  after a win.
- Rocket Money, "Bill negotiation charge":
  https://help.rocketmoney.com/en/articles/9744474-bill-negotiation-charge. Read 2026-12-08. The
  fee applies only when a negotiation succeeds; "If the negotiation isn't successful, you owe no
  fee"; savings are "the total annualized savings achieved". (The older article 1985425 is a 404.)
- CarAdvise, by USAA's page: https://www.usaa.com/perks/vehicle-maintenance/caradvise/. Read
  2026-12-08. "CarAdvise will match the price plus give you 5% off" when a lower in-store price is
  found; excludes coupons and promotions. caradvise.com's own FAQ refused the reader (403): Cameron
  can open https://caradvise.com/membership-faq/ in his own browser.
- RepairPal estimator: https://repairpal.com/estimator. Read 2026-12-08. "Enjoy guaranteed
  prices for 30 days" at certified shops; asks for a ZIP code and the vehicle.
- RepairPal certified: https://www.repairpal.com/certified. Read 2026-12-08. No refund terms; a
  local warranty.
- CarEdge AI Buying Agent: https://www.caredge.com/ai-buying-agent. Read 2026-12-08. Paid up
  front ("Paid up front when your search starts"), "Full refund within 72 hours of signing up".
- Jerry, "Get repair quotes": https://jerry.ai/get-repair-quotes/. Read 2026-12-08. Free; "Get
  free quotes from shops near you"; starts from a ZIP code and its button leads to sign-up; no
  time and no guarantee stated.
- YourMechanic: https://www.yourmechanic.com/guarantee returned only a title; its city pages, by
  search, say "Backed by 12-month, 12,000-mile guarantee · Fair and transparent pricing". A
  workmanship warranty, not a price guarantee.
- Openbay, Trim and KBB: searched 2026-12-08; nothing on their own pages about a fee refunded for
  no savings was found. Openbay's own site was not opened. Not relied on.

### What the field agrees on

- A success fee or a fee that is refunded when nothing is saved, stated in one plain sentence
  (Billshark, Rocket Money): the customer never has to claim it.
- Savings are measured against a baseline the company states (Rocket Money: the annualised bill;
  CarAdvise: the shop's in-store price).
- Payment state is followed from the provider, not from the delivery (Stripe's fulfilment guide).
- One refund request, idempotent; failed refunds are the merchant's to pay another way (Stripe).

### Where it splits, and why

- Charge first and refund (CarEdge, this job) or charge only on success (Billshark, Rocket Money).
  A success fee needs a saved card and a charge later without the customer present; one payment up
  front, refunded in full, needs neither and is what the brief asks for.
- Match the price (CarAdvise, RepairPal at its shops) or refund the fee (bill negotiators). Ambaron
  is not the shop and sets no shop's price, so it can only refund its own fee.

### What changed recently

- Rocket Money moves bill negotiation into Premium+ "with no added success fee" from 2 November
  2026 (its help page, read the same day): a subscription now carries what was a per-win fee.

### What Ambaron does, and why

- One Checkout Session in payment mode, card only, for the bound customer, at
  `STRIPE_PRICE_REPAIR_JOB`, checked against `REPAIR_JOB_PRICE_CENTS` before its link is used (the
  pass's rule 6). Stripe's default 24-hour expiry is kept.
- Paid only from Stripe's fresh answer under the latest-ask rule; a delivery, the customer's return
  and housekeeping are prompts (Stripe's fulfilment guide).
- The guarantee: a saving is a shop's quote for the same job, with an amount, recorded within the
  job's days, below the estimate's total by at least `REPAIR_JOB_SAVING_MIN_CENTS`. Without one
  the whole fee is refunded by code (Billshark, Rocket Money). No claim, no booking required, and
  the customer's word is never taken: code decides from stored rows.
- The refund mirrors the pass's (N1 to N4): only a payment with no refunds at all; the explicit
  whole captured amount; ours told by stored id, else by metadata; one replay at most under the
  same key from a read at least 10 minutes after the request and before the key's day ends.
- A dispute ends the job as disputed and tells the owner (Stripe: no refund outside the dispute).
  A full refund made by hand ends the job as refunded at the provider.
- The job needs an account: Jerry's quote button leads to sign-up, CarEdge charges an account, and
  rule 8 binds every payment to one stored provider customer; the emails go to a proved address.

### Rests on nothing found

- The price: $15 by default (`REPAIR_JOB_PRICE_CENTS=1500`), inside the brief's $12 to $15. Jerry
  gets quotes free; Billshark and Rocket Money take 35 to 60% of a year's savings. Nothing found
  prices a flat fee for asking shops to quote one repair.
- The length: 7 days (`REPAIR_JOB_DAYS`). No comparable page states how long a quote request
  stays open; RepairPal's 30 days is how long a price holds, not how long it takes to get one.
- The least saving that counts: $1 (`REPAIR_JOB_SAVING_MIN_CENTS=100`), so that a quote equal to
  the estimate is no saving.
- Cancel only before the calls are approved, then refund in full: the pass's own rule (refund in
  full before the first dealer email) carried over; nothing outside found.

### For Cameron

- The price ($15 default) and the length (7 days default).
- Whether a saving smaller than the fee ($1 to $15) should count as a saving: today any quote $1
  under the estimate keeps the fee.

### Deleting an account while a job's money is open (added 2026-12-08)

The question: when a customer with a paid job asks to delete their data, does the door refuse
them (as it refuses a Buying Pass's buyer), or does code cancel the job and refund it first?

Sources, read 2026-12-08:
- Uber, "I need help deleting my Uber account": https://help.uber.com/h/24010fe7-7a67-4ee5-9938-c734000b144a.
  "You won't be able to delete your Uber account if you have an outstanding payment." Clear it
  first.
- Uber, "Delete my Uber account": https://help.uber.com/h/71c58af5-23fd-428a-b1d1-fc3c7dd70b4a.
  States no block itself; "Any unused credits, promotions, or rewards will be removed."
- Centrepoint (a retailer's help centre):
  https://helpsa.centrepointstores.com/en/support/solutions/articles/44002303379-what-if-i-have-pending-orders-.
  "Your request to delete your account will not be accepted if there are orders to be delivered
  or returns awaiting pick up."
- A search for other companies' rules found merchant forum threads only (Shopify, Amazon seller
  forums), which are about sellers' accounts and are not relied on.
- On file: OpenAI's, Anthropic's and Perplexity's help pages read 2026-11-30 for "Delete my data"
  (CLAUDE.md): a running subscription ends with the account and no refund is made by code. That
  is a subscription, not an obligation of ours that is still open.

What Ambaron does: the door refuses, with its own sentence, while a job is paid or working, or
while its refund is owed, requested or waiting for the owner (`hasOpenJob`,
src/repair-jobs/open.ts). That is Uber's and Centrepoint's rule (no deletion while money or an
order is open) and the door's existing rule for a Buying Pass's buyer. Cancelling and refunding
by code at the door was not chosen: a refund's outcome can be unknown for minutes, and a deleted
customer cannot be told what became of it or have it found again by their rows. The customer
can cancel the job themselves on its page before the calls are approved, which refunds it, and
delete once the refund has gone through. An offered job (never paid) does not hold deletion; its
rows go with the customer.

Counter-case: a customer whose job is working (calls approved) must wait up to the job's days
(7 by default) and its refund before deleting. Accepted, and a known limit.

## The owner agent: which vehicles a plan covers, the estimate audit in the thread, booking times, loan arithmetic, insurance dates and the yearly savings tally

Researched 2026-12-08, for build step 4, part `owner-agent` (worker 4), in a cloud session with Full network. Pages refused to an automated reader are marked; nothing below rests on memory alone.

### The answer

- **Covered vehicles.** Companies that price a subscription by device or vehicle (Ring, Wyze, Google Nest, Arlo, Fleetio) let the account keep every device and mark which the plan covers; where more are kept than covered, the customer picks on the website or app, never in a chat. Ambaron does the same: the plan covers the vehicles the owner chose on the Vehicles view, else the ones saved first; a smaller plan keeps the order and covers the first ones; a removed vehicle frees its place. The choice changes at most once every `CARS_COVER_CHANGE_DAYS` (30 by default), which rests on Spotify's limit on switching family plans and on Ring's single-device plan, not on a published per-vehicle rule (none was found).
- **Estimate audit in the thread.** Linq delivers an inbound picture as a part with an attachment id and an address; reading it means keeping the reference, fetching it under Linq's key, and deleting it at Linq. Nothing in the app keeps inbound picture references today, Linq's own pages disagree on how long the address lives, and nothing of it has met Linq. So this build audits by link: `check_estimate` texts the web check's address, and the picture path is written in the contract as the next step.
- **Loan arithmetic.** Bankrate's and NerdWallet's refinance calculators ask for the balance, the rate and the remaining term of the loan, then the new rate and term, and show the new payment, the monthly change and the interest saved or added, warning that a longer term can cost more in total. Ambaron's `loan_math` takes the same figures from the owner's own words and texts code's arithmetic (payment, total interest, monthly change, total cost change with fees, break-even when fees are given), names no lender and never says "pre-approved".
- **Insurance dates.** Jerry is a licensed producer in every state and DC; Ambaron is not, so it saves and reminds of renewal dates and says nothing of price or cover.
- **Savings tally.** Rocket Money and Trim count a saving only for a negotiation that succeeded, against the bill before it, and report it after the fact (Rocket Money charges on the annualised amount). CarAdvise advertises an average percentage with no published method. Ambaron counts one saving per job only when code has both figures: the owner's own estimate and a shop's quote through the shop-call port below it, counted when that shop is booked through Ambaron.

### Sources

| Source | Read | What it gave |
| --- | --- | --- |
| Ring, "Subscribe to and manage a Ring plan", ring.com/support/articles/mo3gg/subscribe-manage-ring-plan | 2026-12-08, opened | Plans are managed in the account on ring.com; a single-device plan is attached to one device, chosen when subscribing. |
| Ring, Plans, ring.com/plans | 2026-12-08, opened | The plans are now named Solo ("one device"), Multi ("all devices at one location") and Pro; the page advises moving up a plan to cover more devices. |
| Google Nest Help, support.google.com/googlenest/answer/9248438 | 2026-12-08, opened | For first-generation Nest Aware "the subscription is tied to the camera"; to move it, the camera is swapped. |
| Wyze forum, "How to assign Cam Plus licenses to cameras", forums.wyze.com/t/how-to-assign-cam-plus-licenses-to-cameras/230892 | 2026-12-08, opened | Licences are assigned to cameras by the owner in the app; one is unassigned before it moves. Wyze's support article refused the reader (403); Cameron can open it. |
| Spotify, Premium Family, support.spotify.com/us/article/premium-family/ | 2026-12-08, opened | "Plan members can only switch plans once every 12 months": the one published limit on how often a covered set changes. |
| Fleetio, "Archive, restore or delete vehicles", help.fleetio.com/en_US/archive-restore-or-delete-vehicles | 2026-12-08, opened | Archived vehicles do not count against the subscription; restoring one adds it back, prorated. |
| Arlo community threads on moving a single-camera plan | 2026-12-08, search results only | A single-camera plan is not easily moved to another camera. |
| SimpliSafe, CarAdvise per-vehicle choice | 2026-12-08, searched | Nothing found on choosing which vehicles or devices a plan covers. |
| Linq API v3 OpenAPI file (downloaded to the scratchpad, `w4dl/linq-api-v3.yaml`) and Linq's guides on docs.linqapp.com | 2026-12-08, opened | An inbound `message.received` media part carries `id`, `url`, `filename`, `mime_type`, `size_bytes`; the schema calls `url` a presigned address that expires in an hour while a guide calls the persistent address non-expiring; `GET /v3/attachments/{id}` gives a `download_url`; inbound media can be fetched later by id; persistent attachments are kept until `DELETE`; HEIC is converted to JPEG on iMessage lines; the compliance checklist asks for deletion. |
| Bankrate, auto loan refinance calculator, bankrate.com/loans/auto-loans/refinance-calculator | 2026-12-08, opened (its older address answered 404) | Inputs: current payment, balance left, current rate, new rate, remaining term, new term. Outputs: the new monthly payment and the interest saved; a longer term adds interest. |
| Bankrate, pros and cons of refinancing a car loan | 2026-12-08, opened | "The key is comparing the total cost of your current loan against your potential new one"; refinance fees are uncommon but titling and lien fees occur. |
| NerdWallet, auto loan refinance calculator, nerdwallet.com/calculator/auto-loan-refinance-calculator | 2026-12-08, opened (its older address answered 404) | Inputs: remaining balance, monthly payment, rate; new term and rate. Outputs: monthly payment, total interest, total payments, for both loans side by side. |
| CFPB, auto loan guide and refinance pages | 2026-12-08, search results only (the PDF was not opened) | A longer term means more interest paid in total. |
| Jerry, insurance licences, jerry.ai/insurance-licenses/ | 2026-12-08, opened | Jerry Insurance Agency, LLC (NPN 18788611) is licensed as a producer "in all 50 states and the District of Columbia". |
| Rocket Money help, articles 9744501 and 9744544, help.rocketmoney.com | 2026-12-08, opened | The fee is a share of "total annualized savings achieved" by a successful negotiation; the saving shows on the bill in one or two cycles, and a breakdown is emailed after success. |
| Trim FAQ, asktrim.com | 2026-12-08, search results only | Savings are counted annualised, one-time credits included. |
| CarAdvise, caradvise.com | 2026-12-08, search results only | "average 26%" and "10-50% off retail", with no published method. |
| Ambaron's own code: `src/check/payment.ts` (Reg Z arithmetic), the recalls desk (`RecallDesk.lookUpCampaigns`), the owner alerts' wording and renewal store, the shop-call port and store (`src/shops/`), `add_car`'s check of the owner's own words | 2026-12-08 | Reused as they are. |

### What the field agrees on

- A plan priced by device or vehicle keeps every device on the account and shows which are covered; the choice is made in the account's own pages.
- Refinance calculators ask for balance, rate and remaining term, then the new rate and term, and show the payment, the monthly change and the total interest, with a warning about a longer term.
- A saving is counted only after it happened, against the price before it.

### Where it splits, and why

- **How often the covered set may change.** Wyze lets it move at any time; Ring's single-device plan and Nest's first generation tie it to one device; Spotify allows a switch once a year. Ambaron allows a change once every 30 days (a setting), so that a two-car plan cannot be rotated across five cars job by job, while a household that sells a car can move its cover the same month.
- **Annualised or actual savings.** Rocket Money and Trim count a recurring bill's saving over a year; a repair is one-time, so Ambaron counts the actual difference once.

### What changed recently

- Ring renamed its plans (Basic, Standard, Premium became Solo, Multi, Pro). The structure, one device or all at a place, is unchanged.
- Bankrate's and NerdWallet's calculators moved address; the older ones answer 404.

### What Ambaron does, and why

- The default with no choice is the vehicles saved first, so nothing changes for an owner who never chooses: the cars they set up first stay covered.
- The choice is on the Vehicles view only, not by text, because every company read makes it in the account's pages and because a list with checkboxes is the clear way to choose among five.
- Recalls are answered for every saved vehicle, covered or not, because the free alerts already email recalls for every saved vehicle; loan arithmetic and calls to shops need a covered vehicle, because CLAUDE.md names loan checks and shop calls as the plan's car work.
- The audit is by link in this build (above).

### Rests on nothing found

- The 30 days between changes of the covered set (no company publishes a rule for vehicles).
- Counting a saving when the cheaper shop is booked through Ambaron, not when the owner says they paid: nothing tells Ambaron what was paid, and a booked quote is the nearest fact code holds.
- A line on the Vehicles view with the year's savings when there are any: Rocket Money shows savings in its app, but no car company was found that shows one.

### For Cameron

- Whether the covered set may change every 30 days, or once a plan period.
- Whether the yearly tally should appear on the account page at all.

## The workers' reports

As each worker handed them back, before the lead merged. Commit ids are those of the worker branches, which this branch keeps.

## Report: step 4, worker 1, owner alerts (recall, renewal and value alerts for saved vehicles)

### Branch and commits

Branch `claude/cloud-step-4-owner-alerts`, in worktree `/home/user/Ambaron/.claude/worktrees/agent-a13af0baaf0f67fdc`. **Only on this machine: not pushed** (the brief said do not push). Every commit is by CameronIzadi (author and committer), with no credit line. Base is `0d088cb`.

- `e2c7bd5` feat(recalls): hand on the counted campaigns beside a lookup's count
- `580792f` feat(db): add the tables for alerts about saved vehicles (migrations 0086, 0087)
- `e108915` feat(config): add the settings of the alerts about saved vehicles
- `b7c2c38` feat(owner-alerts): tell owners of recalls, renewals and prices
- `6615848` feat(owner-alerts): let owners set renewal dates by text
- `eb43919` feat(owner-alerts): show vehicle alerts and their stop link on the site
- `70b068d` feat(app): run the vehicle alerts in housekeeping
- `f077eaa` test(eval): add four conversations about renewal dates
- `6fa491a` fix(owner-alerts): keep the cross-customer scope's name out of the store
- `f2f31b3` docs(owner-alerts): write the contract and rule 24 of the vehicle alerts
- `d081287` fix(config): let a recalls cap of 0 pass the lookups-a-pass check

Migration 0088 was not used. The two fixes are faults in my own earlier commits, found by the cross-cutting tests:
- `6fa491a`: a comment that named `systemRun` put `store.ts` on the architecture test's list of files using it.
- `d081287`: my settings check refused `RECALLS_DAILY_MAX=0`, which the recalls settings test treats as valid.

### Tests (last lines)

- **Typecheck:** `npx tsc --noEmit -p .` passed.
- **Lint:** `npx biome check .` gave "Checked 752 files ... No fixes applied. Found 1 info." The info was there before this work.
- **Cross-cutting run** (architecture, db-rights, schema-files, deletion-coverage, deletion-rows, config, model-text, tool-args, site-pages, account-cars, owner-alerts ×3, recalls-campaigns, watch-mail-send, watch-mail-alerts): "Test Files 16 passed (16) / Tests 434 passed (434)".
- **Nearby files** (account-phone-yes, deletion-housekeeping, demo, downtime, flags-card, flags-model, health, outbox, recalls-desk/fake/lookups/nhtsa/wiring, timers, vehicles-cars/decoder/tools, watch-mail-housekeeping): "Test Files 18 passed (18) / Tests 323 passed (323)".
- **Eval:** `npx tsx scripts/eval.ts --dry-run --scenarios r01..r04` finished with "Done. Nothing was spent." (`npm run eval` is refused in this shell.)
- **Not run, as the brief says:** the whole `npm run check` and `test:postgres`. The diff touches `drizzle/` and queries, so the lead should run `test:postgres`.

### Research

The research file is `/tmp/claude-0/s/193177380416/scratchpad/research/owner-alerts.md`. Several pages refused this session's reader, so those sources are known only from search results, and the file says so for each one: nhtsa.gov/recalls, NHTSA's subscription page, carvana.com/value-tracker, Consumer Reports and mass.gov.

| Decision | Rests on |
|---|---|
| Summary at a vehicle's first lookup (`VEHICLE_RECALLS_FIRST=summary`) | VIN tools (Ford, Toyota and CARFAX apps) show what is open at sign-up; NHTSA's email tells only of recalls after subscribing, which is the `baseline` setting |
| Every new campaign alerts, warning ones marked (`VEHICLE_RECALLS_TELL=all`) | Makers must notify owners of every safety recall; NHTSA's email sends all of them |
| Weekly lookups | NHTSA's weekly digest (search result only) |
| Renewal reminders 30 and 7 days before; a passed date waits for the owner's next one | Indiana BMV, NY DMV, Virginia DMV and CA DMV pages, read in full |
| Monthly value check, told only on a move | Motorway (30 days), KBB's 2012 article (2% move), Carvana (search result) |
| Wording: "typical asking price", "not an appraisal or an offer" | Visor's docs: not a valuation product; null under ten records |
| A member gets the text alone, with email a setting | NY lets people choose; Indiana sends both |
| Vehicle emails have their own stop link | RFC 8058 and Google's sender guidelines |
| $500 and 3% thresholds, 75-mile radius, asking with no trim or mileage | **Nothing found** |

### Wording and pictures

- **Wording list:** `/tmp/claude-0/s/193177380416/scratchpad/wording/owner-alerts.md`. It covers every email subject, lead and line, the texts, the Vehicles view, the renewal page, the stop page, and the rule line and tool outputs.
- **Pictures:** `/tmp/claude-0/s/193177380416/scratchpad/pictures/owner-alerts/`, each at 1440 and 390 wide:
  - `vehicles-alerts`: two vehicles, recalls told, dates, a price and a ZIP code;
  - `vehicles-just-added-mail-off`;
  - `renewal-set`, `renewal-empty` and `renewal-refused`;
  - `stop-page` and `stopped-page`.
- **How they were made:** by `/tmp/claude-0/s/193177380416/scratchpad/pictures-owner-alerts.mts`, which runs the test harness's app on 127.0.0.1, with Playwright from /opt/node-tools and the system Chrome.
- **Caveat:** at 390 the account's floating tab bar lies over the footer in full-page shots. That is the full-page artifact seen before on the account pages, not my rows.

### Contract and rule

- **Contract:** `app/docs/owner-alerts.md`. It ends with "Known limits" and "Choices made here that Cameron should confirm", and says nothing has met a live service.
- **AGENTS.md:**
  - new rule **24**;
  - rule 11's list of where unasked messages come from now names the vehicle alerts;
  - the systemRun list in Conventions names `src/owner-alerts/owner.ts`;
  - the list of contracts names the new contract.
- **Other contracts:** `vehicles.md`, `alerts.md` (the three new mail kinds) and `listings.md` (only the last figure told is kept) each gained their lines. The README gained a row.

My four tables (`vehicle_alert_prefs`, `vehicle_renewals`, `vehicle_watch`, `vehicle_recall_campaigns`) are not in `FOLDABLE`, so they block a phone fold automatically through `tablesHolding`. A saved vehicle already blocked one.

### Known limits

All are in the contract.
- The make is passed to the listings provider as vPIC spells it, often upper case; whether its statistics ignore case is unknown.
- The price is asked with no trim or mileage.
- The ZIP code taken from a search is the newest search's, ended or not.
- A message's words are fixed when it is recorded, so a renewal date changed before the send keeps the old words.
- The date field's `max` is 5 × 365 days, so it can offer a day or two that the calendar check refuses.
- `kt-account__way--alert` has no CSS of its own.
- One refused recall lookup ends that step for the whole pass.

### Choices for Cameron

- Summary or silent baseline at a vehicle's first lookup.
- Every new campaign, or warning ones only.
- Members get the text alone, or text and email.
- The $500 and 3% minimums, with the first figure shown on the page and not emailed.
- Reminders at 30 and 7 days, and nothing after the date.
- Whether a statistics figure about an owner's own vehicle is inside Visor's "Permitted Integration".
- Every sentence on the wording list.

### For the lead at the merge

- **Migrations:** 0086 and 0087 are in `_journal.json` after the existing entries. If another worker's migrations land first, the journal order and snapshots need the usual merge.
- **Shared files with labelled "Step 4: owner alerts" blocks:**
  - `src/alerts/mail.ts` (the `MailKind` union now includes `VehicleMailKind`; the repair worker adds kinds there too);
  - `src/actions/outbox.ts`;
  - `src/actions/payloads.ts`;
  - `src/alerts/mail-store.ts` (`mailStopOf` takes an optional kind);
  - `src/agent/tools.ts`;
  - `src/agent/rules/cars.ts`;
  - `src/http/app.ts`, `src/http/cars.ts` and `src/account/cars-pages.ts`;
  - `src/app.ts` (the housekeeping step after the alert mail's step, and the `vehicleStop` dependencies);
  - `src/db/client.ts`;
  - `src/deletion/rows.ts`;
  - `src/config.ts` and `.env.example`.
- **`test/model-text.test.ts` hashes:** I changed RULES, tools, customer, system and third_party. Any other worker's change to rules or tools conflicts there, and the hashes must be recomputed after merging.
- **`test/tool-args.test.ts`:** the count is `2 * 13 + 2`, which another worker's tools will change.
- **Real-model run:** the lead should run `51-renewals.json` (r01 to r04) on the real model, since the rules changed.
- **Not wired:** worker 4's owner agent can build recall answers on `RecallDesk.lookUpCampaigns`.

### Found outside my part

Nothing wrong found.

## Report: build step 4, part shops (worker 2)

### Branch and commits

All the work is on branch `claude/cloud-step-4-shops`, in worktree `/home/user/Ambaron/.claude/worktrees/agent-a3a551ef16cba823c`. It is only on this machine: nothing was pushed, as the brief asked. Every commit has CameronIzadi as author and committer, and none has a credit line.

- `c0c3479` feat(shops): add the shop list, searches, call asks and calls
- `f4618c4` feat(shops): search for repair shops and check what comes back
- `336e660` feat(shops): add the shop-call port, the owner's approval and outcomes
- `c7886a0` feat(shops): add find_shops and ask_to_call_shops with their rule
- `10842b0` test(shops): add the repair-shop scenarios to the eval
- `bd48a07` docs(shops): add the repair shops contract and rule 25
- `e024663` docs(shops): record that the full eval dry run passed when run again

**Migrations.** I used 0089 (`shops`, `shop_searches`, `shop_lookups`, `shop_call_asks`, `shop_calls`) and 0090 (rights, CHECKs and the trigger that makes an outcome final). I did not use 0091.

### Tests

- **Typecheck and lint.** `npx tsc --noEmit` is clean. `npx biome check .` reports "Checked 760 files ... No fixes applied. Found 1 info."
- **The shop and shared test files** (shops-search, shops-calls, shops-tools, model-text, tool-args, units, trace, deletion-coverage, deletion-rows, config, schema-files, outbox): "Test Files 12 passed (12), Tests 359 passed (359)".
- **The files that read AGENTS.md and the README** (architecture, db-rights, retry-spacing, site-pages, dealers-outbox): "Test Files 5 passed (5), Tests 197 passed (197)".
- **Also passing earlier on this branch:** runner, policy, demo, seams, reply-finished, listings-outbox, vehicles-tools.
- **Not run by me:** the whole `npm run check` and `npm run test:postgres`. Both are the lead's.
- **The eval.** `npx tsx scripts/eval.ts --dry-run` was run; `npm run eval` is refused by this shell. The four shop scenarios pass in a dry run on their own. The whole eval was run again with `--dry-run` and every scenario finished. All four shop scenarios ran on the three profiles: s01 sent 3 texts, s02 sent 4, s03 sent 2 and s04 sent 2. The run ended with "Done. Nothing was spent." and exit 0. The report it wrote is `app/eval-results/2026-12-08T07-27-08Z-dry-run/`, which git ignores.

### Research

The file is `/tmp/claude-0/s/193177380416/scratchpad/research/shops.md`. What each decision rests on:

| Decision | Source |
| --- | --- |
| Request shape: `web_search`, `user_location`, sources include, clickable source on each card | OpenAI's web search guide |
| Cost per search | OpenAI's pricing page |
| `store: false` and a strict schema | The free check's reader |
| Do-not-call holds across customers | Google's Business Profile help page on its automated calls ("Please stop calling my business") |
| Duplicate rules | Overture's places guide (opened); Foursquare and Meta's place-matching papers (search results only) |
| Never claim a number is not a mobile | The libphonenumber FAQ (search result only) |
| The caller's `mobile_number` refusal | Orrick on FCC 24-17 and Twilio's line-type page |
| Distance between ZIP centres rather than a geocoder | The Census geocoder page (opened); no new vendor approved |
| Approval by a whole-message YES | Cameron's decision of 6 December and the Buying Pass's own gate. No company page describes per-call approval: Google and Muse start from the user's request. |

**Rests on nothing found:**
- the default hours (Monday to Friday, 8 to 5);
- the call window (30 minutes, within 7 days);
- every cap number.

schema.org's page was not opened in this session; I used its `openingHours` vocabulary from what I already knew.

### Wording, pictures, contract and rule

- **Wording.** The list is `/tmp/claude-0/s/193177380416/scratchpad/wording/shops.md`. Every sentence is in `SHOP_WORDS` or `PURPOSE_WORDS` in `app/src/shops/wording.ts`. Cameron has read none of them.
- **Pictures.** None: no page changed. The card picture is a plain stand-in, drawn by `src/shops/card-render.ts`.
- **Contract.** `app/docs/shops.md`.
- **AGENTS.md.** Rule 25 sits under its reserved number. `src/shops/store.ts` is on the `systemRun` list, and the contract is on the list of contracts.
- **README.** A "Repair shops" section and one Layout row.

### Known limits

The full list is in the contract.

- **Same-instant texts.** The YES-after-question test is strict (`sentAt > from`), as in the Buying Pass gate.
- **A call the caller threw on** stays `placing`. It is never placed again, and the owner is never told.
- **A `closed` outcome from a call** does not set the shop's `closed_at`.
- **Distance** is measured between ZIP centres.
- **A shop the model merged from two** shows as one card unless the site reader catches it, and the site reader is off by default.
- **`NOT_COVERED`'s model-facing text** mentions choosing vehicles on the Vehicles page, which is not built. It cannot fire until `coveredCar` is wired.
- **The phone fold.** The shop tables are not in `FOLDABLE`, so a number's customer holding shop rows blocks a fold. That is safe, because only members search.

### Choices for Cameron

- The default hours (Monday to Friday, 8 to 5).
- Distance between ZIP centres instead of a geocoder.
- No first name given to a shop (`firstName` is always null).
- The caps: 3 shops, 25 miles, 5 searches and 5 calls a customer a day, 20 calls in 30 days, 300 searches and $10 a day overall.
- The stand-in card design.
- The question promises the call will:
  - say it is Ambaron, an AI assistant;
  - share only the vehicle and the job;
  - happen in the shop's open hours.

  Step 3's caller has to keep all three.

### What the lead must wire or decide at merge

- **Step 3's caller.** Replace `NoShopCaller`/`FakeShopCaller` through `overrides.shopCaller`, or through a new `SHOPS_CALLER` value in `shopServiceFrom` (`src/app.ts`). Then hand `app.shopResults` (a `ShopCallResults`) to that caller. `callFacts(callId)` is there for the caller to read the number and the list's marks.
- **The repair job.** It uses:
  - `app.shops.findShops` without `text`;
  - `approveFor` with its own origin (for example `repair_job`) and `originRef`;
  - `placeApproved`;
  - its hooks through `overrides.shopHooks[origin]`, which must be idempotent by call id.
- **Coverage.** `coveredCar` is a seam: wire the vehicles' coverage to it. It says yes until then.
- **`mayUse`.** It is `textingIn(tx, customerId, config)`, or the override `mayTextFor`. Check it against the plans piece.
- **Shared files to merge carefully:**
  - The model-text hashes will collide with the other workers' rule parts. The order is `cars`, then `shops`.
  - The tool lists in `tool-args`, `units` and `trace` (the tool count went from 29 to 31).
  - `config.ts` and `.env.example`, which have a "Step 4: shops" section and `checkShopSettings`.
  - `client.ts` `SCHEMA_MODULES`, `deletion/rows.ts`, the journal, and the `shopCall` gate's place after `replyAskGate`.
- **Files I edited that are not on the brief's list:**
  - `src/agent/runner.ts` (passes `shops` into the tool context);
  - `src/actions/outbox.ts` and `src/actions/payloads.ts` (the `shopCards` payload and the drawn picture);
  - `scripts/eval-lib.ts` (shops and the caller as stand-ins in the eval profiles);
  - `test/units.test.ts`, `test/trace.test.ts`, `test/architecture.test.ts`, `test/db-rights.test.ts`.
- **Live services.** Nothing has met one: the OpenAI search, the shop site reader and any call.

### Found outside my part

- The first full eval dry run died in V8 (`Check failed: jit_page_->allocations_.erase(addr) == 1`, in `UnregisterWasmAllocation`), in a watch scenario before any shop scenario. Run again, it passed whole with exit 0, so the crash was not reproduced. It is outside this part, and it is noted as a known limit in the contract.

## Report: worker 3, the one-off repair job

Nothing is pushed. All commits are local, on branch `claude/cloud-step-4-repair-job` in worktree `/home/user/Ambaron/.claude/worktrees/agent-acd309836b0a2b3f5`, made from `0d088cb`.

Every commit's author and committer is Cameron's own git identity, and no commit body carries a credit line.

### Commits

- `25d6c15` feat(repair-jobs): add the repair job tables and their rights
- `6a860b2` feat(billing): add the repair job's checkout and refund to Stripe
- `213fa30` feat(repair-jobs): add the job's payment, guarantee and refund
- `f181c8b` feat(deletion): refuse a deletion while a repair job's money is open
- `7b35899` feat(repair-jobs): add the offer and the job's pages, and wire the app
- `9431e29` docs(repair-jobs): add the repair job's contract and AGENTS.md rule 26

Only the last commit was typechecked and linted. The earlier ones were split along their imports and were not checked one at a time.

The deletion tests go through the job's pages, so they arrived in `7b35899` and not in `f181c8b`.

### Checks on `9431e29`

- `npm run typecheck`: `tsc --noEmit`, clean.
- `npm run lint`: "Checked 751 files in 4s. No fixes applied. Found 1 info." The info is in `test/dealers-acceptance.test.ts` (useTemplate) and was there before this piece.
- My tests and the neighbouring suites passed: "Test Files 12 passed (12) / Tests 186 passed (186)". The files were:
  - repair-job, repair-job-pages, repair-job-rights, repair-job-stripe and repair-job-config;
  - owner-faults, check-app, account-delete, deletion-refusal, outbox, pass-refund and pass-stripe.
- The brief's cross-cutting list passed: "Test Files 9 passed (9) / Tests 355 passed (355)". The files were architecture, db-rights, schema-files, deletion-coverage, deletion-rows, config, model-text, tool-args and site-pages.
- I did not run the whole `npm run check` or `test:postgres`, as the brief says.

### Research

The research file is `/tmp/claude-0/s/193177380416/scratchpad/research/repair-job.md`. Each decision and what it rests on:

**Paying for the job**
- **Checkout:** payment mode, card only, 24-hour expiry. Rests on Stripe's "How Checkout works".
- **When a job counts as paid:** only from Stripe's fresh answer. The webhook, the customer's return to the page and housekeeping only prompt the check. Rests on Stripe's "Fulfill orders", which says to fulfil from both the webhook and the landing page, idempotently, after retrieving the session.

**The guarantee**
- **Shape:** "no savings, no fee". The fee is refunded with nothing to claim. Rests on Billshark ("We guarantee savings, or you don't pay a fee") and Rocket Money's "Bill negotiation charge".
- **Charge up front, then refund:** rests on CarEdge, which charges up front. A success fee would need a card saved and charged later.
- **Why the fee is refunded rather than a price matched:** CarAdvise and RepairPal match prices, but Ambaron sets no shop's price, so it can only refund its own fee.

**The refund**
- **Rests on:** Stripe's "The Refund object", "Refund and cancel payments" and "How disputes work" (no refund outside an open dispute), plus the pass's refund research already on file (N1 to N4).
- **How it works:** one request with a key; an unknown outcome is found by reading Stripe; at most one replay; refusals are handled by reason.

**The account**
- **A job needs an account:** rests on Jerry's "Get repair quotes", whose button leads to sign-up, and on rule 12's binding of every payment to a customer.

**Deletion**
- **The door refuses while a job's money is open:** rests on Uber's help page ("You won't be able to delete your Uber account if you have an outstanding payment"), a retailer's help centre (Centrepoint) and the door's existing rule for the Buying Pass.

**Nothing found to rest on**
- the $15 price,
- the 7-day length,
- the $1 least saving,
- cancelling only before the calls are approved, which copies the pass's own rule.

### Wording and pictures

- **Wording:** `/tmp/claude-0/s/193177380416/scratchpad/wording/repair-job.md`. Every sentence lives in `src/repair-jobs/wording.ts`, apart from the email button and the fallback subject in `MAIL_WORDS`.
- **Pictures:** `/tmp/claude-0/s/193177380416/scratchpad/pictures/repair-job/`, 18 PNGs, each page at 1440 and 390:
  - the offer, signed out and signed in;
  - the page with Stripe's link;
  - the job waiting for payment;
  - the calls to approve;
  - the job working;
  - the job ended with a saving;
  - the job cancelled with its refund on the way;
  - Delete my data, refused.
- **How they were taken:** headless Chrome, not Playwright, which is not installed. The pages came from a bridge to the real app through the test harness, with stand-ins only. The bridge script is `/tmp/claude-0/s/193177380416/scratchpad/pics/serve.mts`.
- **One fix from the pictures:** the approval list was missing each shop's number and what the calls share. I added both, with a test.

### Contract and rule

- `app/docs/repair-job.md` ends with "Known limits" and "Choices made here that Cameron should confirm", and says what has not met a live service.
- AGENTS.md rule 26 sits after rule 23.
- `docs/owner.md` has a section of its own for the two new faults.
- `.env.example` has a "Step 4: repair job" block.

### Known limits (in the contract)

1. A checkout offered before the deletion door closed can still be paid after it. The deletion's provider step then waits, and the owner's fault tells him.
2. A visitor sent to sign in from the offer is not brought back to it automatically.
3. A job's emails are stopped by the alert emails' one-click stop.
4. A refund cancelled by hand in Stripe ("stopped") shows the sentence for a refund that needs one more step.
5. If the shops side throws at the start, the job ends as not started and is refunded, with no second try.
6. A refund in part made by hand is not followed.
7. The guarantee's date uses the time zone of the job's ZIP code, not the customer's own.

### Choices for Cameron

- the $15 price;
- the job's 7 days;
- a saving of $1 or more keeps the fee;
- charge up front and refund, rather than charge on success;
- cancel for a refund only before the calls are approved;
- deletion refused while a job's money is open;
- every new sentence in the wording list. "Repair job" is a working name.

### What the lead must wire or decide at the merge

1. **Wire the shops side.** Wire `RepairJobWork` (`src/repair-jobs/work.ts`) to the shops service and the shop-call port:
   - `start(job)` returns the shops it found;
   - `approve(job, shops)` hands over the customer's approval;
   - the shops side calls `RepairJobs.recordJobOutcome({ jobId, shopId, callId, outcome })` with `ShopCallOutcome`'s shape, and `callsDone(jobId)` when it is finished.

   The way in is `Overrides.repairJobWork` in `src/app.ts`. Until then `REPAIR_JOB=on` refuses to start (`repairJobsFrom`); `stand-in` works outside production.
2. **Approval by text.** Approval is on the web page only. No text YES approves a job in this build.
3. **Merge conflict in 0093.** `drizzle/0093_repair_job_rights.sql` redefines `actions_kind_check` to add `refund.repair_job`. It will conflict with any other worker who adds an action kind.
4. **My blocks in shared files.** These are likely to meet other workers' blocks:
   - `src/owner/faults.ts` and `test/owner-faults.test.ts`;
   - `MailKind` in `src/alerts/mail.ts` and the mail kind enum in `src/actions/payloads.ts`;
   - `src/config.ts` and `.env.example`;
   - `DELETION_ORDER`;
   - the lists in `test/db-rights.test.ts` (`SCOPED_TABLES`), `test/architecture.test.ts` (`systemRun`) and `test/deletion-coverage.test.ts`;
   - the journal entries for 92 and 93;
   - the webhook block in `src/http/app.ts`, after the pass's.
5. **Lists I did not touch.** The contracts list at the top of AGENTS.md and README, and the `systemRun` sentence under "Conventions", are not updated. Rule 26 names the two files that use `systemRun`.
6. **`test/site-pages.test.ts`.** Its lists do not include the job's paths, because its harness does not turn `REPAIR_JOB` on. My pages test checks the private headers itself.
7. **Before launch.**
   - Run `npm run test:postgres` on this piece.
   - Make one test-mode Stripe checkout and refund.
   - Do Cameron's reading of the wording.

### Wrong outside my part

Nothing found.

## Report: step 4, owner agent (worker 4)

### Branch and commits

Branch `claude/cloud-step-4-owner-agent`, cut from `claude/cloud-step-4-owner` at 06b26e0. The commits exist only in this cloud machine's worktree. Nothing is pushed, and no pull request is open. Every commit's author and committer is CameronIzadi, with no credit line.

- d2e222d feat(owner-agent): add tables for covered vehicles, estimates and savings (migrations 0094, 0095)
- dc59181 feat(owner-agent): cover a plan's vehicles and book shops at a time
- 9e04362 feat(owner-agent): add the member's tools for car work
- 83a72c8 test(owner-agent): name the member's tools that end a run
- 57de92f feat(account): choose covered vehicles on the Vehicles view
- cac6d52 test(eval): add the owner agent's test conversations
- e62bc32 docs(owner-agent): add the contract and rule 27

### Checks (last lines)

- `tsc --noEmit`: exit 0. `biome check .`: "Checked 795 files ... No fixes applied. Found 1 info."
- My tests plus architecture, db-rights and schema-files: "Test Files 9 passed (9) / Tests 168 passed (168)".
- deletion-coverage, deletion-rows, model-text, tool-args, site-pages, units, trace and alerts: "Test Files 1 failed | 7 passed (8) / Tests 1 failed | 259 passed (260)".
  - The one failure is `alerts.test.ts`, "the only tools that end a run", on `find_shops`. The lead's 2c69962 fixes it.
  - With `find_shops` and `ask_to_call_shops` added there temporarily, the test passed.
  - My six run-ending tools are already listed (83a72c8).
- `eval.test.ts` and `config.test.ts`: "Test Files 2 passed (2) / Tests 197 passed (197)".
- `npx tsx scripts/eval.ts --dry-run`, one profile per run:
  - My seven scenarios on terra-low: all finished, $0.
  - All 127 scenarios on terra-low: exit 0, $0.
  - The first try of the whole dry run, on all three profiles, crashed in V8's WebAssembly code (`UnregisterWasmAllocation`). That is the same crash `docs/shops.md` records, and it is outside my part. The second try, on all three profiles, ran past the 590-second limit. So the whole dry run was run once more on terra-low alone, in the background (the 127 above).
- Not run, as the brief says: the whole `npm run check` and `test:postgres`.

### Research

File: `/tmp/claude-0/s/193177380416/scratchpad/research/owner-agent.md`.

What each decision rests on:

- **Covered vehicles: chosen in the account pages, with the device list kept and the covered ones marked.** Ring (plans and support pages), Google Nest Help, the Wyze forum and Fleetio's help pages.
- **The default (the vehicles saved first) and the 30 days between changes.** These rest on nothing found. The nearest is Spotify's "once every 12 months" for family plans.
- **The estimate audit by link, not by picture.** Linq's API v3 file and guides. The address's lifetime is contradictory there, no inbound reference is kept today, and nothing of it has met Linq. The picture path is written in the contract as the next step.
- **The loan figures and the warning about a longer term.** Bankrate's and NerdWallet's refinance calculators. The CFPB's line is from search results only.
- **No insurance advice.** Jerry's licence page (Ambaron holds no licence).
- **Counting a saving only after it happened, against the price before.** Rocket Money's help pages; Trim from search results only.
  - Counting at the booking, rather than at payment, rests on nothing found.
  - So does the "Savings this year" line on the account page.

### Wording and pictures

- Wording list: `/tmp/claude-0/s/193177380416/scratchpad/wording/owner-agent.md`. It covers `COVERAGE_WORDS`, `SAVINGS_VIEW_WORDS`, `OWNER_AGENT_WORDS` and the shops' booking-time change to `SHOP_WORDS.callQuestion`.
- Pictures: `/tmp/claude-0/s/193177380416/scratchpad/pictures/owner-agent/`. Six states, each at 1440 and 390:
  - family-all-covered
  - plus-all-covered-with-savings
  - plus-choose
  - plus-chosen
  - plus-too-many
  - plus-too-soon

### Contract and rule

- New contract: `app/docs/owner-agent.md`. It ends with "Choices made here that Cameron should confirm" and "Known limits". Its "What has met a live service" paragraph says nothing has.
- Changed lines:
  - `docs/vehicles.md`: replaces "Which cars count is not decided here".
  - `docs/shops.md`: the booking time, the wired `coveredCar` seam, and `afterOutcome`.
  - `docs/billing.md`: which vehicles are covered; a pass alone covers none.
  - README: a section and a table row.
- AGENTS.md: rule 27 is placed after rule 25 (rule 26 is worker 3's), and `owner-agent.md` is added to the list of contracts.
- Rule lines: `src/agent/rules/owner.ts`, registered after the shops' lines. It holds seven lines for the buyer and none for alerts.

### What was built

- **Coverage.** The default is the vehicles saved first, and the owner chooses on the Vehicles view. The choice can change once every `CARS_COVER_CHANGE_DAYS` (30), with the wait waived after a downgrade. A change of plan size is followed at once. `coveredCar` is wired to `isCarCovered`.
- **`check_estimate`.** Texts the link to the free check.
- **Quotes and booking.**
  - `ask_to_call_shops` takes `when` for a booking, checked against the owner's own words and shown in the question. It also travels to the caller inside the job.
  - `show_shop_quotes` and `note_estimate`.
- **`car_recalls`.**
- **`loan_math`.** Reuses `src/check/payment.ts`. It shows the change a month and in all, a warning when the new term is longer, and how long fees take to pay back.
- **`renewal_dates`.**
- **`savings_tally`.** Savings go into `owner_savings`, written in the shop store's outcome transaction.

### Known limits

- Vehicles saved at the same instant fall back to ordering by id for the default. This is seen in the pictures' harness; real use saves them at different times.
- A booking's time is checked only as the owner's own words, never as a date.
- The tally trusts that the price the owner says they were quoted elsewhere is real.
- `show_shop_quotes` reads only the last shop search.
- The run role may write its own `covered_cars` rows. The 30-day wait is enforced by code, not by the database.
- Nothing has met a real model or Linq.

### Choices for Cameron

- The 30 days between changes of the covered vehicles.
- The default of covering the vehicles saved first.
- Choosing on the website only, not by text.
- Recalls, renewal dates and the check work for every saved vehicle; only shop calls and loan arithmetic need a covered one.
- A saving counts at the booking.
- The savings line on the Vehicles view.
- The estimate audit by link in this build.
- A booking's time travels in the job's words, since the shop-call port has no field for it.

### For the lead at the merge

- `alerts.test.ts` needs your 2c69962 (`find_shops`, `ask_to_call_shops`). Mine are already listed.
- Recompute the hashes in `model-text.test.ts` once worker 3's rules and tools are merged. Mine are RULES `a78d4243…` and tools `ff439be8…`. The `tool-args`, `units` and `trace` lists and counts also need merging with worker 3's.
- Rule order: cars, shops, owner. Worker 3's line has to be placed relative to mine.
- At dc59181 alone, `tool-args` and `model-text` fail, because that commit changes `ask_to_call_shops`'s arguments. 9e04362 updates the lists.
- I took eval file number 56 (`56-owner-agent.json`). The scenario ids are s01-recalls to s07-free-owner. Rename them if they clash with worker 3's.
- `scripts/eval-lib.ts` now sets `CHECK: "stand-in"` in the eval's settings, in a labelled block.
- `coveredCar`: when a test overrides `mayTextFor`, every saved vehicle is covered. This kept `shops-calls` passing; it mirrors how `mayUse` takes the test's answer.
- The real-model run of `56-owner-agent.json` is yours, since this part changes the model's rules.

### Outside my part

- The whole eval dry run can crash in V8's WebAssembly code on Node 24. It is a known, intermittent crash.
- No other problems were found.

## Pictures

`cloud-report/pictures/<part>/`, at 1440 and 390 wide, taken from the real pages in the local walk with the stand-ins:

- owner-agent: family-all-covered, plus-all-covered-with-savings, plus-choose, plus-chosen, plus-too-many, plus-too-soon
- owner-alerts: renewal-empty, renewal-refused, renewal-set, stop-page, stopped-page, vehicles-alerts, vehicles-just-added-mail-off
- repair-job: 01-offer-signed-out, 02-offer-signed-in, 03-pay-page, 04-job-waiting-payment, 05-job-approve-calls, 06-job-working, 07-job-saving-found, 08-job-cancelled-refund, 09-delete-refused
