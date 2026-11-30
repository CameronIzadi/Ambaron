# The sign-up cap and the waitlist

This is the contract for how many buyers can be signed up at once, and for the list an email address goes on when there is no room. It goes with `docs/account.md`, whose sign-up it limits. Where the code and this file disagree, one of them is wrong: fix it and say which.

Decided by the owner on 2026-11-29 and 2026-11-30: the launch is a pilot of at most 20 buyers, because the texting provider's free tier carries 20 contacts; the number is a setting; past it the same one email field puts the address on a waitlist; the waitlist asks for the state; nothing is sent to a waitlisted address by this piece; and the count that the cap reads must be the buyers who can actually text Ambaron, not the addresses collected. Everything else is the lead's design, and is listed at the end as choices the owner has not reviewed.

## Settings

| Setting                | What it is                                                                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `SIGNUP_CAP`           | A whole number from 0 to 1,000,000, written as digits, or unset. Unset means no cap (tests, the demo, development). `render.yaml` sets `"20"`. |
| `SIGNUP_HOLD_MINUTES`  | 5 to 1,440, default 60. How long a new sign-up holds a place before its first text.                                                            |
| `WAITLIST_INVITE_DAYS` | 1 to 30, default 3. How long an invitation from the list holds a place.                                                                        |

A blank `SIGNUP_CAP` is refused by the loader, never read as a cap of 0.

## The count

`places taken = customers who can text + places held`, worked out in one query (`placesTaken` in `src/account/waitlist.ts`) as the owner role. Everything that asks whether there is room uses it.

- **Customers who can text** are the customers with a row of kind `phone` in `customer_identities`, verified or not, each counted once. That is the one kind a text comes from, and the kind the router matches a text's number against. An email is never an identity (`docs/account.md`, rule 15), so it is never counted. Sign-ups and waitlist rows are not customers.
- **Places held** are sign-ups that are unused, not expired and made less than `SIGNUP_HOLD_MINUTES` ago, plus invitations from the list that are not taken and have not run out.

Every change to the count is made under one transaction-level advisory lock of its own (`lockCap`), never the buyer's lock or the arrival lock: the form, the first text's claim, `inviteNext` and taking an invitation.

## What is stored

One table, `waitlist`, with no customer id. Row security is on, it has no policy, and the run role has no grant of any kind (`drizzle/0022_waitlist_rights.sql`), so no run can read or write it. A row holds:

- `email`, as `cleanSignUpEmail` keeps it, and `email_key`, the whole address in lower case, with a unique index. The unique key is about one place in a queue, not an identity: typing an address twice must not give it two places. Unlike a sign-up's address (`docs/account.md`, rule 15), it is unique, and the pages still never say whether an address was on the list. It is unverified and never goes to `customer_identities`.
- `state`: two capital letters from the page's list, or null until given.
- `address_hash`: as `signups.address_hash`, for the limits on sign-ups. Null for a row put on the list at a first text.
- `created_at`: its place in the order.
- `state_token_hash` and `state_token_expires_at`: the state form's token, as a hash.
- `invited_at`, `invite_token_hash` and `invite_expires_at`: an invitation from the list, as a hash.

A row is kept until it is taken by an invitation or the owner removes it. Housekeeping (`Account.sweep`) clears state tokens and invitations that have run out and keeps the row. **Known limit for the privacy policy:** an address on the list is kept with no end date, and there is no way off the list yet.

## The three moments

### 1. At the form (`POST /signup`)

With a cap set, the sign-up takes the sign-ups lock and sweeps as before, checks the limits by network address and in all, then takes the cap's lock and counts. A free place: the sign-up is stored as before and the answer is "One step left", unchanged. No free place: the address goes on the list and the answer is the waitlist page, with status 200. The limits count a row the form put on the list as they count a sign-up. A badly formed address is asked for again, as before. An address already on the list keeps its place and everything it has: only its state token is replaced, and the page is the same but for the token. With no cap set nothing changes.

The cap's lock is taken after the sweep, so the form holds no sign-up's row while it waits for the lock, which a first text may hold while it waits for that row.

### 2. At the buyer's first text (the hard cap)

The form's count can be wrong by the time a text arrives: a held place lapses after `SIGNUP_HOLD_MINUTES`, a code is good for a day, and the cap may have been lowered. The provider's limit is on numbers that text, so the cap holds where a number becomes a customer's: in `Router.whoTexted`, in the transaction that claims the code. With a cap set and a live code claimed, the router takes the cap's lock and counts customers who can text (places held are not counted: they are held for people like this one). When the cap is reached, no customer is made: the code stays used, its address goes on the list with its place from when the sign-up was made (an address already there keeps the earlier place), nothing of the text is stored, no event is written, and the number is answered at most once a day through its `turned_away` row and key, exactly as `docs/account.md` rule 20 answers a number that has not signed up, with the fixed text below. If the number was already answered that day (say it texted earlier without a code), it is not answered again, and still goes on the list.

A customer who already exists is never affected by the cap. With `SIGNUP_REQUIRED=off` (development), a first text with no code makes a customer as before and is not held to the cap; a first text with a live code is.

### 3. Moving from the list when room opens

- `roomNow(db, settings, now)` gives the cap, the customers who can text, the places held, and the room left (never below zero). With no cap set, the cap and the room are undefined.
- `inviteNext(db, settings, { count, now })`, as the owner role under the cap's lock, takes the oldest rows with no live invitation, at most `count` and at most the room left (with no cap set, `count` alone), gives each an invitation (32 random bytes, only the hash stored, good for `WAITLIST_INVITE_DAYS`), and returns the address, the state and the token of each, in order. Each holds a place from that moment. Nothing sends anything: a later command prints these for the owner, who writes to each person from his own mailbox. `joinLink` writes the address of the link.
- `GET /join/<token>` shows a page with one button and uses nothing up, because mail scanners open links. `POST` takes the invitation if it is live: in one transaction it removes the row (which is what uses the invitation up) and makes an ordinary sign-up for the address, with its code, which holds a place by the usual rule, and answers with the "One step left" page through the same code as `POST /signup`. A used, stale or unknown link gets one fixed page, with status 404, that does not say which. When an invitation runs out, its place is free again and the row can be invited again.

The two paths of the state form and the invitation are private pages (`src/site/policy.ts`): no script, no referrer, `no-store`, and a form posted from another site is refused. The token is never logged: the app's error log names the route as registered.

The design has no waitlist page, so each of these pages is the site's layout (`sitePage`, with the site's nav and footer) around one panel on a Dawn card, in the manner of the design's page for a sign-in link that does not work (`panelPage` in `src/account/pages.ts`, styles in `site/css/signin.css`). The list of states is drawn as the design's field, with an arrow made of two CSS gradients, so nothing is loaded for it, and the buttons are the design's. The headings and sentences are those below; only the page titles gained "| Ambaron", and the dead invitation's heading a full stop, to match the sign-in link's.

## Every fixed sentence

The waitlist page (`waitlistFullPage`), the answer to a full sign-up:

> **You're on the list**
> Every place is taken right now. Your email address is saved, and you'll get an email when there is room.
> Which state do you live in? (a list of the fifty states and the District of Columbia by name, with an empty first choice, and a button "Save")
> Ambaron watches listings everywhere in the United States. Your state helps us know where to open next.

A good state (`stateSavedPage`):

> **Thanks, that's saved**
> You'll get an email when there is room.

Anything else at the state form (`stateNotSavedPage`, status 400):

> **Nothing was saved**
> That form could not be used, so nothing was changed. Your place on the list is not affected.

The text to a first text at the cap (`WAITLISTED_TEXT` in `src/events/router.ts`). No web address: the provider refuses a link in the first message of a chat.

> Hi, this is Ambaron. Every place is taken right now, so I've put your email address on the waiting list. You'll get an email when there is room.

The invitation's page (`joinPage`):

> **There's room for you**
> Tap the button to start. You'll send Ambaron one text, and that is all it takes.
> (button) Continue

A used, stale or unknown invitation (`deadInvitePage`):

> **This link does not work.**
> An invitation works once and for a few days. You can put your email address in again on the home page. (a link to `/`)

## What is not built

- Nothing is sent to an address on the list: no confirmation, no invitation email. The owner sends each invitation from his own mailbox.
- The command that runs `inviteNext` and prints the links: a later part.
- A way off the list, for the person or for the owner, and an end date for a row.
- Moving a person from the list on their own when room opens: only the owner's invitation does it.

## Choices the owner has not reviewed

- The state form's token lasts an hour and works more than once inside it.
- A first text at the cap that finds the number already answered that day is not answered again, as rule 20 has it: that person learns they are on the list only from the page they saw, if any.
- A person who took an invitation and whose first text then finds the cap reached (the cap was lowered meanwhile) goes back on the list with the sign-up's time as their place, not their first place.
- A sign-up made from an invitation keeps no network address, so it is not counted against one.
- A row put on the list at a first text is counted in the limit on all sign-ups for the rest of its sign-up's day, beside the sign-up itself.
- Typing an address already on the list again makes no new row and is not counted against the limits again.
- `inviteNext` with no cap set invites up to `count`.
- The words of the state form's refusal page.
