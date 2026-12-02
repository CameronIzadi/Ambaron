# The sign-up cap, off unless set, and its list

This is the contract for a limit on how many buyers can be signed up at once, and for the list an email address is saved on when the limit is reached. It goes with `docs/account.md`, whose sign-up it limits. Where the code and this file disagree, one of them is wrong: fix it and say which.

**There is no limit on sign-ups.** The owner, 2026-12-01: "Why would we limit the users we can bring". The cap was built from one line of the launch plan of 2026-11-29 ("up to 20 test buyers on Linq's free tier") as a hard limit that production refused to start without. That was a test stage, not a wish to hold anyone out. So `SIGNUP_CAP` is a switch that is off unless set, anywhere, production included, and it is set only on the day the texting provider's plan forces a limit on how many people can text the line. With it unset, nothing of this contract's list can be reached: the email field always gives a code (inside the form's own limits on sign-ups), a first text with a live code always makes a customer, and no visitor ever sees a page that says every place is taken. The 20 of the free tier has not been found on any page of the texting provider's own; what the plan in use allows is read from the owner's account before launch.

**This list is not "the waitlist".** The owner said on 2026-12-01 what the waitlist is: the Buying Pass's list by state, for people whose state the pass is not offered in yet (its contract is `docs/pass-waitlist.md`). The cap's list is something else, and nothing a visitor or a buyer reads calls it the waitlist, a waiting list or "the list": with a cap set and every place taken, the words say the pilot is full and the email address is saved. The code's names (the table `waitlist`, `src/account/waitlist.ts`, `src/account/waitlist-pages.ts`, `src/http/waitlist.ts`, `WAITLIST_INVITE_DAYS`) are older than that decision, and name the cap's list, not the Buying Pass's waitlist.

Decided by the owner on 2026-11-29 and 2026-11-30, and holding whenever a cap is set: the number is a setting; past it the same one email field saves the address; the page asks for the state; nothing is sent to a saved address by this piece; and the count that the cap reads must be the buyers who can actually text Ambaron, not the addresses collected. Everything else is the lead's design, and is listed at the end as choices the owner has not reviewed.

Changed on 2026-11-30 after a review: an ordinary sign-up no longer holds a place (only an invitation from the list does), one address may be on the list more than once, and every path takes the cap's lock before any row. Changed on 2026-12-01 by the owner's decision above: production starts without `SIGNUP_CAP`, and `render.yaml` sets none; the words a person reads no longer say "waitlist" or "list"; and the state form moved from `/waitlist/state` to `/pilot/state`, leaving `/waitlist` to the Buying Pass's waitlist.

## Settings

| Setting                | What it is                                                                                                                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SIGNUP_CAP`           | Off unless set. Unset means no limit on sign-ups, in every environment, production included; `render.yaml` does not set it. Set it only on the day the texting provider's plan forces a limit on how many people can text the line: a whole number from 0 to 1,000,000, written as digits. |
| `WAITLIST_INVITE_DAYS` | 1 to 30, default 3. How long an invitation from the list holds a place. Read only with a cap set.                                                                                                                                                                                          |

A blank `SIGNUP_CAP` is refused by the loader, never read as a cap of 0. `SIGNUP_HOLD_MINUTES` is gone: an ordinary sign-up holds nothing, so there is no hold to time.

A host that was once given `SIGNUP_CAP` keeps it until it is deleted there: Render keeps a value that a Blueprint no longer names, so turning the cap off means deleting the setting on the host (`docs/deploy.md`). For a day after a cap is turned off, the form's limits on sign-ups still count the rows the cap's list made that day.

## With the cap unset

This is how the server runs. The lock below is still taken by the form and by a first text with a word of a code's shape, so the order of locks is the same with and without a cap; nothing else of this contract happens. `Account.signUp` stores a sign-up and answers "One step left" (or the form's own refusals: a badly formed address, the limits by network address and in all); `Router.whoTexted` makes a customer of every live code it claims; nothing writes a row of `waitlist`. The state form's path and an invitation's path stay registered and answer as a link that does not work, whatever rows a time with a cap left behind (a state token or an invitation still live from then included): `POST /pilot/state` the page that nothing was saved (400), `GET /pilot/state` the app's plain "404 Not Found", as for any address that has no route, and `GET` or `POST /join/<token>` the page for an invitation that does not work (404). Nothing is read or changed for them. Nobody is held out with no cap, so an invited person simply signs up on the home page. `test/waitlist.test.ts` ("with no cap set") shows each, on an empty database and on one with rows and a live invitation left from a cap. Until the review of 2026-12-01 these paths still worked on such rows.

Everything below holds only when `SIGNUP_CAP` is set.

## The count

`places taken = customers who can text + places held`, worked out in one query (`placesTaken` in `src/account/waitlist.ts`) as the owner role. All three moments below use it.

- **Customers who can text** are the customers with a row of kind `phone` in `customer_identities`, verified or not, each counted once. That is the one kind a text comes from, and the kind the router matches a text's number against. An email is never an identity (`docs/account.md`, rule 15), so it is never counted. Sign-ups and waitlist rows are not customers.
- **Places held** come only from the cap's list, which the owner issues deliberately and only within the room there is: an invitation not yet taken and not run out, and a sign-up made by taking an invitation (`signups.holds_place`) until it is used or its day is over. **An ordinary sign-up from the form holds no place.**

So the form cannot be used to fill the cap: a thousand posts with no phone take no place, and a visitor who types an address and never texts blocks nobody. The places go to the first to text, and nobody can take a place an invitation holds.

### What a visitor can now meet

A visitor who signs up while there is room gets a code and "One step left", which promises no place. If others text first and take the last free places, their own first text finds every place taken: their address is saved on the list at the time of their sign-up and they get the fixed text below. That is the honest order, first to text, and it removes the cheap way to block the places.

## The lock, and its one order

Every path that changes a sign-up or a waitlist row, or reads the count to decide, takes one transaction-level advisory lock of its own (`lockCap`), never the buyer's lock or the arrival lock, and takes it **before** any row it will change. The order is written once, at `CAP_LOCK` in `src/account/waitlist.ts`:

- the form (`Account.signUp`): the cap's lock, the sign-ups key, then rows;
- the first text of a number that is no customer's, with a word of a code's shape in it (`Router.whoTexted`): the number's key, the cap's lock, the sign-up's row, the customer's rows or a waitlist row, and only then the new customer's arrival key;
- a text from someone who is already a customer, with a word of a code's shape in it (`Router.customerTexted`): the cap's lock, a Google account's code's row, then the customer's arrival key, the new event and last the Google account's row;
- housekeeping's sweep (`Account.sweep`), `inviteNext`, taking an invitation and the state form: the cap's lock, then rows;
- the code a Google account is shown (`Account.googlePhoneStep`): the cap's lock, then rows;
- the steps that tie or untie a Google account and change its codes (the phone's YES, `Account.googleConnect`, `Account.googleDisconnect`) and the sweep: the cap's lock, then the Google accounts' lock, then the buyer's lock, then rows.

The form and the first text take it with no cap set too, so the order is the same either way. Before 2026-11-30 the sweep took no cap lock while `inviteNext` held it and updated rows oldest first, so the two could take the same rows in opposite orders; and the first text claimed the sign-up's row before it took the lock. Both are fixed, and `test/waitlist-postgres.test.ts` runs the sweep and `inviteNext` together fifteen times on a real server. Before 2026-12-03 the phone's YES and Connect Google took the Google accounts' lock with no cap lock, wrote the account's row and then ended its codes, while a text claiming another of its codes held that code's row under the cap's lock and then wrote the account's row: a real server ended one of the two as a deadlock. They take the cap's lock first now, and `test/google-postgres.test.ts` runs that interleaving for both.

## What is stored

One table, `waitlist`, with no customer id. Row security is on, it has no policy, and the run role has no grant of any kind (`drizzle/0033_waitlist_rights.sql`), so no run can read or write it. And one column on `signups`, `holds_place`, true only for a sign-up made by taking an invitation; the run role has no right on `signups` at all, so it needs no grant. A waitlist row holds:

- `email`, as `cleanSignUpEmail` keeps it, and `email_key`, the whole address in lower case, which groups an address's rows. It is **not unique**: every submission that lands on the list is a row of its own, with its own state token that works on that row alone, so a second submitter of an address can neither change the first one's state nor stop their form, and the limits on sign-ups count every row exactly as they count a sign-up, so they say nothing about whether an address was known. The pages never say whether an address was on the list. The address is unverified and never goes to `customer_identities`.
- `state`: two capital letters from the page's list, or null until given.
- `address_hash`: as `signups.address_hash`, for the limits on sign-ups. Null for a row put on the list at a first text.
- `created_at`: its place in the order. An address is placed by its earliest row.
- `state_token_hash` and `state_token_expires_at`: the state form's token, as a hash.
- `invited_at`, `invite_token_hash` and `invite_expires_at`: an invitation from the list, as a hash, on the address's earliest row only.

A row is kept until its address takes an invitation or the owner removes it. Housekeeping (`Account.sweep`) clears state tokens and invitations that have run out and keeps the rows.

**Two known limits, for the privacy policy:** a row has no end date, and there is no way off the list, for the person or for the owner. Both matter only once a cap is set (with it unset no row is ever written), and both must be closed before one is.

## The three moments

### 1. At the form (`POST /signup`)

The sign-up takes the cap's lock, then the sign-ups key, sweeps, and checks the limits by network address and in all, counting every waitlist row the form made as a sign-up. With a cap set it then counts: room is the cap less the places taken. With room, an ordinary sign-up is stored (it holds nothing) and the answer is "One step left", unchanged. With none, the address goes on the list as a new row and the answer is the page for a full sign-up, with status 200. A badly formed address is asked for again, as before. A repeated address gets a row and a token of its own, and the page is the same bytes but for the token. With no cap set nothing of this happens: the lock is taken and the sign-up is stored.

### 2. At the buyer's first text (the hard cap)

The provider's limit is on numbers that text, so the cap holds where a number becomes a customer's: in `Router.whoTexted`, in the transaction that claims the code, under the cap's lock taken before the claim. With a cap set and a live code claimed:

- a sign-up that holds a place (it came from an invitation) is let in while the customers are under the cap;
- an ordinary sign-up is let in only while the customers and every place held are under the cap, so it never takes a place an invitation holds.

Otherwise no customer is made: the code stays used, its address goes on the list as a row of its own with its place from when the sign-up was made, nothing of the text is stored, no event is written, and the number is answered at most once a day through its `turned_away` row and key, exactly as `docs/account.md` rule 20 answers a number that has not signed up, with the fixed text below. If the number was already answered that day (say it texted earlier without a code), it is not answered again, and still goes on the list.

So, when the cap is not lowered meanwhile, customers plus held places never pass the cap: two ordinary first texts for the last place make one customer and one row on the list; an ordinary first text never takes a place an invitation holds; and an invited person who texts last still gets in. `test/waitlist-postgres.test.ts` shows each with several connections at once.

A customer who already exists is never affected by the cap. With `SIGNUP_REQUIRED=off` (development), a first text with no code makes a customer as before and is not held to the cap; a first text with a live code is.

### 3. Moving from the list when room opens

- `roomNow(db, settings, now)` gives the cap, the customers who can text, the places held, and the room left (never below zero). With no cap set, the cap and the room are undefined.
- `inviteNext(db, settings, { count, now })`, as the owner role under the cap's lock, takes the addresses whose earliest row is oldest, among those with no live invitation on any row, at most `count` and at most the room left (with no cap set, `count` alone). Each address gets one invitation however many rows it has, stored on its earliest row (32 random bytes, only the hash stored, good for `WAITLIST_INVITE_DAYS`), and the function returns the address, the earliest row's state and the token of each, in order. Each holds a place from that moment. Nothing sends anything: a later command prints these for the owner, who writes to each person from his own mailbox. `joinLink` writes the address of the link.
- `GET /join/<token>` shows a page with one button and uses nothing up, because mail scanners open links. `POST` takes the invitation if it is live: under the cap's lock and in one transaction it removes every row of that address (which is what uses the invitation up) and makes a sign-up for the address that holds the place (`holds_place`), with its code, and answers with the "One step left" page through the same code as `POST /signup`. A used, stale or unknown link gets one fixed page, with status 404, that does not say which. When an invitation runs out, its place is free again and the address can be invited again.

The two paths of the state form (`POST /pilot/state`, `WAITLIST_STATE_PATH`) and the invitation (`/join/<token>`) are private pages (`src/site/policy.ts`): no script, no referrer, `no-store`, and a form posted from another site is refused. The token is never logged: the app's error log names the route as registered.

The design has no page for a full sign-up, so each of these pages is the site's layout (`sitePage`, with the site's nav and footer) around one panel on a Dawn card, in the manner of the design's page for a sign-in link that does not work (`panelPage` in `src/account/pages.ts`, styles in `site/css/signin.css`). The list of states is drawn as the design's field, with an arrow made of two CSS gradients, so nothing is loaded for it, and the buttons are the design's. The headings and sentences are those below; the page titles are the headings with "| Ambaron", and the dead invitation's heading has a full stop, to match the sign-in link's.

## Every fixed sentence

None of them says "waitlist", "waiting list" or "the list" (the owner's decision of 2026-12-01: the waitlist is the Buying Pass's); `test/waitlist.test.ts` holds each page and the text to that. Changed on 2026-12-01: the full page's title and heading (were "You're on the list") and its first sentence (was "Every place is taken right now. Your email address is saved on the list, and when a place opens, an invitation may come to it by email."), the refusal's second sentence (was "Your place on the list is not affected."), and the text (was "Hi, this is Ambaron. Every place is taken right now, so I've put your email address on the waiting list. When a place opens, an invitation may come to it by email."). The words are the owner's to approve.

The page for a full sign-up (`waitlistFullPage`), titled "The pilot is full | Ambaron", the answer to a full sign-up:

> **The pilot is full**
> Every place in the pilot is taken right now. Your email address is saved, and when a place opens, an invitation may come to it by email.
> Which state do you live in? (a list of the fifty states and the District of Columbia by name, with an empty first choice, and a button "Save")
> Searches are not limited to one state. Your state tells us where people are waiting.

A good state (`stateSavedPage`):

> **Thanks, that's saved**
> When a place opens, an invitation may come to your email address.

Anything else at the state form (`stateNotSavedPage`, status 400):

> **Nothing was saved**
> That form could not be used, so nothing was changed. Anything saved before is as it was.

The text to a first text that finds no place (`WAITLISTED_TEXT` in `src/events/router.ts`). No web address: the provider refuses a link in the first message of a chat. It is also what a visitor gets who was given a code while there was room and texts after others took the last places.

> Hi, this is Ambaron. The pilot is full right now, so I've saved your email address. When a place opens, an invitation may come to it by email.

The invitation's page (`joinPage`):

> **There's room for you**
> Tap the button to get your sign-up code and the first text to send Ambaron.
> (button) Continue

A used, stale or unknown invitation (`deadInvitePage`):

> **This link does not work.**
> An invitation works once and for a limited time. You can put your email address in again on the home page. (a link to `/`)

## What is not built

- Nothing is sent to an address on the list: no confirmation, no invitation email. The owner sends each invitation from his own mailbox.
- The command that runs `inviteNext` and prints the links: a later part.
- A way off the list, for the person or for the owner, and an end date for a row (the two known limits above: to be closed before a cap is set).
- Moving a person from the list on their own when room opens: only the owner's invitation does it.

## Choices the owner has not reviewed

- An ordinary sign-up holds no place, so a visitor given a code can still be listed when they text, if others texted first (the lead's design after the review of 2026-11-30).
- An invited person is let in while the customers are under the cap, whatever other places are held; with a cap lowered after invitations were made, an invited person can take a place another invitation holds.
- The state form's token lasts an hour and works more than once inside it.
- A first text at the cap that finds the number already answered that day is not answered again, as rule 20 has it: that person learns they are on the list only from the page they saw, if any.
- A person who took an invitation and whose first text then finds no place (the cap was lowered meanwhile) goes back on the list with the sign-up's time as their place.
- A sign-up made from an invitation keeps no network address, so it is not counted against one.
- A row put on the list at a first text is counted in the limit on all sign-ups for the rest of its sign-up's day, beside the sign-up itself.
- An invitation carries the state of the address's earliest row, even when a later row has one and the earliest has none.
- `inviteNext` with no cap set invites up to `count`.
- The words of the state form's refusal page.
