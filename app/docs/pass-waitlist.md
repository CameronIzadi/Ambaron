# The Buying Pass's waitlist

This is the contract for the Buying Pass's waitlist, and for the way onto it from the website. Change the contract and the code together. The pass itself is `docs/pass.md`; the sign-up cap's list, a different thing, is the cap's own contract.

## What it is for

The owner's words, 1 December 2026: "the intention was that for people who wanted to use the Buyers Pass in their state but the state is not available for them (red state, legal things we need to build too, like california or new jersey), the waitlist is a way to stay in touch with this product so that they get an email when we have deployed to their state. They still can use the plus/free since it has no legal problems, but the buyers pass was what the waitlist was for."

So the waitlist holds people waiting for the pass in one state. Free and Plus are open in every state; nobody waits for them here. (While Plus cannot be paid for, the pages say this of Free alone.)

## The two ways onto it

1. **The texted ask** (`pass_asks`, `src/billing/pass-asks.ts`, `docs/pass.md`, "Who asked, and the waitlist by state"): a buyer outside Florida who asks Ambaron in a text to contact dealers is recorded with the state of their search's ZIP code, outcome `not_in_state`. One row a buyer, of their latest ask.
2. **The website** (`pass_waitlist`, `src/billing/pass-waitlist.ts`, this contract): a signed-in buyer, or a visitor who is not a buyer, chooses a state at `/waitlist`. The pricing page links to it once, from the answer to "Where can I use Ambaron?" ("Hear when yours opens"). Nothing on the home page or the account page links to it.

## What is stored

`pass_waitlist`: one row for a signed-in buyer and a state, and for a visitor one row for every submission, so an address may have several rows for one state:

| Column               | What it is                                                                                                                                                                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                 | uuid                                                                                                                                                                                                                                         |
| `customer_id`        | A signed-in buyer's row: the session's customer, and nothing a form says. References `customers` ON DELETE CASCADE. Null for a visitor's row                                                                                                 |
| `email`, `email_key` | A visitor's address as `cleanSignUpEmail` keeps it (trimmed, printable ASCII, one `@`, the domain in lower case, at most 254 characters), and the whole of it in lower case. Null for a buyer's row, and for a row a visitor's leave emptied |
| `state`              | Two capital letters, one of the 50 states and the District of Columbia the page lists (`US_STATES`)                                                                                                                                          |
| `address_hash`       | The keyed hash of the visitor's network address, made as `signups.address_hash` is (`signUpAddressHash`), for the limits. Null when the address could not be read                                                                            |
| `created_at`         | When the row was made                                                                                                                                                                                                                        |
| `confirmed_at`       | When the address was proved. Nothing writes it yet                                                                                                                                                                                           |
| `notified_at`        | When the notice for the state was sent. Nothing writes it yet                                                                                                                                                                                |

- A CHECK (`pass_waitlist_values_check`, `drizzle/0042_pass_waitlist_rights.sql`): `customer_id` and `email` are never both set (a row with neither is one a visitor's leave emptied: see "Leaving"), `email` and `email_key` are set together, `email_key` is `lower(email)`, and `state` is two capital letters.
- One partial unique index: one row for a buyer and a state. An address's rows are not unique: every submission that lands on the list is a row of its own, as on the sign-up cap's list (`docs/signup-cap.md`), so the limits, which count rows, use one place of the day's limit for a repeat as for a new address and say nothing about whether an address was known. A plain partial index on `email_key` for leaving, one on `state` for the counts, and one on `(address_hash, created_at)` for the limits. Changed on 2026-12-01 after the review: until then a visitor's repeat stored nothing and used none of the limit, so nine rows from one network address, then the target, then one more told whether the target was already listed.
- **No run may read or write it.** Row security is on with no policy, and the run role has no grant of any kind, as `signups` and the cap's `waitlist` have none. Every right is taken from `PUBLIC` too (`REVOKE ALL ... FROM PUBLIC` in `drizzle/0042_pass_waitlist_rights.sql`), so a database whose default privileges grant something to everyone still gives a run nothing on it. Only `src/billing/pass-waitlist.ts` reaches it, as the owner role.
- **An address on it is unproved, and is never an identity.** Nothing compares it with a buyer's card or a customer's identity, nothing puts it on a card, and no page or text says that an address is known. A buyer's row holds no address at all.
- **A buyer's rows go with the buyer:** the cascade from `customers` removes them when a buyer's deletion removes the `customers` row (`docs/deletion.md`). A visitor's row that happens to hold the same address as a deleted buyer's card is not the buyer's by anything code can prove, and stays until it is left or swept.

## Joining

`joinPassWaitlist(db, { who, state, addressHash, now, settings })`, where `who` is `{ customerId }` or `{ email }`:

1. A state that is not one the page lists, or an address `cleanSignUpEmail` does not keep: `invalid`, nothing stored.
2. A state where the pass is on sale now: `open`, nothing stored. Whether it is on sale is one pure function, `passOpenIn(state, settings)`: Florida, and only while `PASS_SALES` is on, the same two things that decide who may buy (`isFloridaZip` and `PASS_SALES`, `docs/pass.md`). While the pass is sold nowhere, a Floridian can join for Florida too.
3. Under the waitlist's own advisory lock, and for a signed-in buyer then under the buyer's lock (`lockCustomer`), the buyer's `customers` row is read: when there is none, or `closing_at` is set, `no_buyer`, nothing stored (see "A buyer whose deletion has begun" below). Past the limits: `limit`, nothing stored.
4. Otherwise, for a visitor, a new row is inserted, with no ON CONFLICT: a repeat is a row of its own, and the answer is `joined`. Nothing is ever updated, so a second person who types the same address can change nothing of the first one's row, and the caller cannot tell a new address from a repeat, by the answer or by the limits. For a signed-in buyer the row is inserted with ON CONFLICT DO NOTHING on the buyer's and the state's unique index, and the answer is `joined` whether a row was added or was there already: a buyer's repeat stores nothing and says nothing about anyone else.

Another state is another row.

## The limits

The sign-up form's two numbers (`SIGNUPS_PER_ADDRESS`, 10, and `SIGNUPS_IN_ALL`, 2,000, in `src/account/service.ts`), counted from this table's own rows made in the last day: by the network address's keyed hash, and in all. Both are counted and the row inserted under the waitlist's own advisory lock, so two requests that arrive together take turns. A buyer's row counts against the network address as a visitor's does. Past either, the page is the sign-up limit's own ("Try again later", 429). The network address is read as `/signup` reads it (`clientAddress` in `src/http/account.ts`, from the header `CLIENT_ADDRESS_HEADER` names).

## Leaving

`leavePassWaitlist(db, { customerId } | { email }, now)` takes every row of the buyer, or every row of the address (by `email_key`, so any case of it), off the list for every state, and answers `done` whatever was found (or `no_buyer`, below). A buyer's rows are deleted. **A visitor's leave frees no place under the day's limits:** the address's rows made in the last day, the only ones the limits count, are emptied and not deleted (`email`, `email_key`, `confirmed_at` and `notified_at` set to null in one update), so the address is gone at once and the row stays as a counted place, with its state, its time and the network address's hash, until housekeeping deletes it a day after it was made; older rows of the address are deleted in the same transaction. Found by the review of 2026-12-04: anyone may leave for any address, so while a leave freed a place, a prober who had used up the day's limit in all (or, on the target's own network, that address's) learned from the next join whether the address had been listed. An emptied row is nobody's: the counts leave it out, and the sending piece must. The page says one fixed thing whatever was found, and never whether a row was there. Anyone who knows an address can take it off the list, as with an unsubscribe link: what that can do is take someone off a list they can join again.

## A buyer whose deletion has begun

The session is read in its own transaction before the store's (`sessionReader`), so a buyer's deletion can begin, or end, between the two. So each of the store's three transactions for a signed-in buyer (the join, the leave and the read of their states, `passWaitlistOf`) takes the buyer's lock and reads the buyer's `customers` row first, as every write that decides something for a buyer reads `closing_at` under the buyer's lock (`docs/deletion.md`). When there is no row, or `closing_at` is set, it writes and reads nothing and answers `no_buyer` (`undefined` for the read), and the route sends the browser to `/signin` with 303, as every page behind a session does with no session. The buyer's rows are the deletion's to remove, by the cascade.

The order of locks is the same in all three: the waitlist's own advisory lock first, when the function takes it (only the join does), then the buyer's lock, then rows. The deletion's door and its rows step take the buyer's lock and never the waitlist's (`src/deletion/door.ts`, `src/deletion/rows.ts`), so the two cannot wait on each other in a cycle.

## How long a row is kept

Housekeeping, beside the account's own sweep (`sweepPassWaitlist`), deletes:

- a row older than `PASS_WAITLIST_KEEP_DAYS` (the going-live section of `src/config.ts` and `.env.example`: a whole number of days, 30 to 3650, default 730), so an address whose state never opens is not kept for good;
- a row whose `notified_at` is more than 30 days old (`NOTIFIED_KEEP_DAYS`). Nothing sets `notified_at` yet;
- a row a visitor's leave emptied (no buyer and no address), once it is a day old and the limits no longer count it.

The sweep never waits on a row: it deletes only the expired rows it can lock at once (`DELETE ... WHERE id IN (SELECT id ... FOR UPDATE SKIP LOCKED)`), and a row another transaction holds is left for the next pass, which deletes it if it is still there and still expired. A leave deletes by the address's or the buyer's index and a buyer's deletion by the cascade from `customers`, each in its own order, so a sweep that waited on rows in whatever order it found them could deadlock with either (found by the review of 2026-12-01). This is not a retry: nothing failed, and nothing is counted.

## The pages

All four are private pages (`docs/site.md`): no script, `no-store`, `noindex`, a POST from another site refused with "Nothing was changed" and a way back to the page itself. The form is the site's page of a statement and a form (`askPage` in `src/site/ask-page.ts`, `site/css/ask.css`, after Synthesia's demo page): what the waitlist is for at the left, and the form as a white card on a panel of the painted dawn at the right; on a phone the statement and then the panel. Every answer, and the way off the list, is the site's notice card (`noticePage` in `src/account/pages.ts`). A signed-in buyer's pages have the signed-in nav. The session is read as every page behind a session reads it (`sessionReader` in `src/http/account.ts`), and every POST of a signed-in buyer carries the session's form token (`formTokenMatches`); without it the answer is "Nothing was changed", 403, and nothing is stored. A visitor's POST needs none, as `/signup`'s does not.

- `GET /waitlist`: the heading, the line under it, the list of states (an empty first choice), for a visitor one email field (`type="email"`, `autocomplete="email"`, `required`, at most 254 characters), for a signed-in buyer no email field and the states they are on the list for, one button, and the quiet line with the link to `/waitlist/leave`.
- `POST /waitlist`: no listed state, or for a visitor no address that is one: the form again with one line, 400, with the state chosen written back and nothing typed written back. Joined: the answer page, 200, the same bytes for a new row and a repeat. Open: the open page, 200. Past the limits: the sign-up limit's page, 429. A signed-in buyer's form is read by the session alone: an `email` field in it is not read.
- `GET /waitlist/leave`: a visitor types their address; a signed-in buyer sees one button, with the form token.
- `POST /waitlist/leave`: deletes, then one fixed page whatever was found. A visitor's address that is not one is asked for again, 400, with nothing said of the list.

An address typed on these pages is handed to the store and nowhere else: never logged, never put in an address (URL), never written into an answer. The one redirect is to `/signin`, for a signed-in buyer the store found being deleted or gone, and its address carries nothing of the person.

## The command

`npm run dealers -- counts` shows, after the texted asks' lines and without changing them, "Waiting for the Buying Pass, joined on the website, by state:" and one line a state (" CA: 1 signed in, 2 by email"), or " none"; its `--json` form adds `passWaitlist: { byState: [{ state, buyers, visitors }] }`, most first. A visitor's address is counted once for a state however many rows it has there (distinct `email_key`), and a buyer once (distinct `customer_id`). Counts only: no address, no buyer's id.

## Every fixed sentence

For the owner to approve, all in `src/billing/pass-waitlist-pages.ts` unless said:

- The form's title: "The Buying Pass waitlist | Ambaron". Heading: "Hear when the Buying Pass opens in your state". Line under it: "The Buying Pass is for buyers in Florida, and more states follow. Join the waitlist, and Ambaron will email you when it opens in yours."
- For a signed-in buyer already on it: "You are on the waitlist for Georgia." ("Georgia and Ohio", "Georgia, Ohio and Texas").
- Labels: "Your state", "Email address". Button: "Join the waitlist".
- The quiet line, for a visitor: "Free and Plus are open in every state now. Your email address is used only to email you about the Buying Pass in your state. Leave the waitlist"; for a signed-in buyer: "Free and Plus are open in every state now. Ambaron will send that email to the address on your account. Leave the waitlist". While Plus cannot be paid for (`paymentsOn` in `src/site/settings.ts`, which the pricing page reads for the same reason: `PAYMENTS` unset in production), the first sentence is "Free is open in every state now." Changed on 2026-12-01 after the review: the buyer's second sentence was "The email address on your account is used only to email you about the Buying Pass in your state.", which was not so (the account's address is used for other things), and the first sentence named Plus whether or not it could be paid for.
- A refused form: "Please choose your state.", "Please enter your email address, such as name@example.com.", or "Please choose your state and enter your email address, such as name@example.com."
- Joined: title "You're on the waitlist | Ambaron", heading "You're on the waitlist", "Ambaron will email you when the Buying Pass opens in California. Free and Plus are open to you now.", or with payments off "... Free is open to you now." Under it one button: for a visitor "Get started" (to `/signup`), for a signed-in buyer "Back to your account".
- Open: title "The Buying Pass is open | Ambaron", heading "The Buying Pass is open in Florida"; for a visitor "To buy it, get started, then ask Ambaron in a text to contact dealers about a car you are watching." (with "get started" a link to `/signup`), for a signed-in buyer "To buy it, ask Ambaron in a text to contact dealers about a car you are watching."
- Leaving, title "Leave the waitlist | Ambaron", heading "Leave the waitlist"; for a visitor "Enter the email address you joined with. It comes off the Buying Pass waitlist for every state.", for a signed-in buyer "This takes you off the Buying Pass waitlist for every state."; button "Leave the waitlist".
- Left: title "Done | Ambaron", heading "Done"; for a visitor "If that address was on the Buying Pass waitlist, it is off it now.", for a signed-in buyer "If you were on the Buying Pass waitlist, you are off it now."
- Past the limits, 429: **Try again later** / "Too many requests have been made for now. Please try again later." (The sign-up form's own page says "sign-ups", and joining the waitlist is not one.)
- On the pricing page (`site/parts/pricing/10-pricing.html`): in the answer to "Where can I use Ambaron?", "The Buying Pass is open to buyers in Florida, with Florida dealers, and more states follow. Hear when yours opens.", with "Hear when yours opens" as the link. The pass's card carries no link to it.

## Known limits

Written down after the review of 2026-12-01, each with why it is accepted:

- **A signed-in buyer's leave gives its places under the day's limits back.** A buyer's rows are deleted, so a buyer who joins and leaves in cycles can make more than ten submissions in a day from one network address. Accepted: the places are the buyer's own and say nothing of anyone else, and the rows kept in a day never pass the limits. A visitor's leave frees none ("Leaving").
- **A visitor's emptied row keeps the network address's hash for up to a day after the leave.** It holds no email address and names nobody; without the hash a leave would free a place under that network address's limit, which tells a prober on the same network whether an address was listed. The privacy draft says so.
- **A form posted from another site by a browser that sends no `Sec-Fetch-Site` and no `Origin`, or an `Origin` of "null", is let through on a visitor's join and leave,** as it is on `/signup` (an existing limit: `docs/account.md`, its known limit "Rule 7, forms before a session"; `fromThisSite` in `src/site/policy.ts`). It can add a state for an address or take an address off the list, and nothing else; a signed-in buyer's write needs the session's form token, and the store takes the customer from the session alone. Accepted, as on `/signup`: a browser that sends `Sec-Fetch-Site` is judged by it first, and a browser without it that writes "null" as the Origin of its own form (as it may under `Referrer-Policy: no-referrer`) cannot be told from one posting from another site, so refusing "null" would refuse the site's own visitors on such a browser.
- **The pages promise an email when the pass opens in a state, and nothing sends one yet** (also `docs/policies.md` (a) and "What is not built" below). Accepted for now: no state but Florida is planned, and the sending piece is where the promise is kept.
- **A signed-in buyer whose card has no email address is still told that Ambaron will email them.** It can happen only where sign-up by email is off (`SIGNUP_REQUIRED=off`, development), since a sign-up puts the address on the card. Accepted: production requires sign-up by email; the sending piece must still skip a buyer with no address ("What the sending piece will take").
- **Nothing writes `notified_at`,** so the sweep's branch for rows told more than 30 days ago deletes nothing today. Accepted: it is the sending piece's column, and the branch is tested with rows written by hand.

## What is not built

- **The email when a state opens.** No state but Florida is planned, so nothing sends anything to anyone on the list, and the pages' promise of an email is kept only once that piece is built.
- **Proving an address.** An address is stored in one step and marked unproved (`confirmed_at` null), and nothing sends to it now. The column is there for the day counsel or the mail provider asks for a click first.
- **A link to leave inside an email**: there is no email yet. `/waitlist/leave` is the way off.
- The privacy and terms drafts say what the list keeps, for how long and how to leave it (`docs/policies.md`); their words are the owner's and counsel's.

### The decision behind the unproved address

From the research of 1 December: the companies whose state or city waitlists were read (Lemonade, Root, Waymo, Zoox, Robinhood) take the address in one step and promise a later notice, and none mentions a confirming link. The mail providers (Amazon SES, Gmail, Yahoo) recommend a click to confirm for subscriptions. The nearest proven pattern for "tell me when it is available" is the back-in-stock notice: Klaviyo sends it once, adds the person to no list, and clears the request after the one notice. So the address is stored in one step and marked unproved; nothing is sent now; the one email it ever gets is the notice for its state, after which the row goes; and `confirmed_at` waits for the day a click is asked for.

## What the sending piece will take

The piece that tells a state's list when the pass opens there reads both ways onto the list:

- `pass_asks` rows with outcome `not_in_state` for the state. Such a row is a buyer's: the address is their card's `email`, which is never verified (`docs/account.md`), and a buyer with none on their card cannot be emailed.
- `pass_waitlist` rows for the state: a visitor's `email`, or a buyer's card address for a buyer's row. An address with several rows for the state gets one notice, however many rows it has. One address in both tables, or on a buyer's card and a visitor's row, should get one notice too.
- One notice for an address and a state, sent once: `notified_at` is written on every row of that address and state when it is sent, under a claim taken before the request as every send of ours is, and never sent again after an unknown outcome. Housekeeping then deletes the rows 30 days later.
- Through a mail sender of its own, which does not exist yet: not the dealer channel's adapter (`docs/dealers.md`) and not the owner's (`docs/owner.md`). It carries a working way to leave (a link to `/waitlist/leave` at the least, or a one-click unsubscribe as the mail providers ask of bulk senders) and a postal address, as the law on commercial email asks.
- The texted ask's fixed words do not promise an email today: a buyer told "not in your state yet" by text is not told they will be emailed, so the sending piece must decide whether those buyers are written to at all, and the words of the texted answer change with it if so.

## Tests

`test/pass-waitlist.test.ts`: the table closed to a buyer's own run for every verb; the CHECK; the cascade; a visitor's join as stored; a visitor's repeat as a row of its own with the same answer, in any case; the review's probe (nine rows from one network address, the target, one more) answered the same whether or not the target was listed; a second visitor changing nothing; a second state; a buyer's join; every listed state; nothing stored for an unlisted state or an address that is not one; `open` for Florida alone with `PASS_SALES` on; the two limits; leaving by address and by buyer, with the same answer when nothing was there; the review's probe of 2026-12-04 (the day's limit used up, a leave for a listed address and for an unlisted one, one more join) answered the same, the emptied row out of the counts and swept a day on; a buyer whose account is closing, and one whose row is gone, answered `no_buyer` with nothing written; the sweep and its setting; the counts, an address once for a state. `test/pass-waitlist-postgres.test.ts`, on a real server only: a sweep while another connection holds an expired row finishes without waiting, leaves that row, and takes it at the next pass. `test/pass-waitlist-pages.test.ts`: the four pages for a visitor and a signed-in buyer, the quiet line and the joined page with payments off saying Free alone, their headers and no script, the form token, the typed address ignored for a buyer, nothing written back but the state, the open page, the limit's page with the header, the same bytes for a repeat (kept as a row of its own) and for a leave that found nothing, no typed address in a log line, an answer or a redirect, a form from another site, and a session read before the buyer's account began closing, or for a customer who is gone, sent to `/signin` on each of the three paths with no row stored. `test/deletion-rows.test.ts`: a buyer's rows go with `deleteBuyer`. `test/dealers-command.test.ts`: the counts in both forms. `test/site-pages.test.ts`: the pricing page's two links, and the two paths among the private pages. `test/architecture.test.ts`, `test/deletion-coverage.test.ts`: the table's rights in the migrations and its cascade. `test/db-rights.test.ts`: the run role has no right on the table, row security is on with no policy, and on a database whose defaults grant every right on new tables to `PUBLIC` the run role still has none of the seven.
