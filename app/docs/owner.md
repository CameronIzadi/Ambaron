# The owner's faults: the contract

How Ambaron tells its owner of something he must act on himself. The code is in `src/owner/`, the table is `owner_faults`, and the command is `npm run faults`. It needs no new vendor and no monthly fee: the email goes through Amazon SES, the mail provider the app already uses for dealers, which charges for each email sent ($0.10 for 1,000 on aws.amazon.com/ses/pricing as read on 2026-11-30, so a handful of alerts is a fraction of a cent). With no provider set the stored list and one log line are all there is.

**What has met a live service.** Nothing. `src/owner/ses-mail.ts` has never met AWS: it was written from AWS's SESv2 API reference for SendEmail and the SES developer guide's pages on the sandbox and on verified identities, read on 1 December 2026, and its tests pass their own `fetch`. No email has been sent to the owner by this code. Keep this paragraph and the notice at the top of `src/owner/ses-mail.ts` true as more is run.

## Rules

1. **A fault is something the owner must act on himself, that code cannot settle.** Not a count, not news, and not something code handles by itself. Each fault is an entry of the closed list in `src/owner/faults.ts`: the fixed sentence he reads, the fixed sentence of what he does, and the kind of its one id. `OwnerFault` is derived from the list, so a name that is not on it does not compile, and `tellOwner` refuses one at run time too.
2. **What leaves the server for a fault is its name, its two fixed sentences and one internal id.** The id is of one of two kinds, declared by the fault: `id`, the uuid of one of our own rows, or `day`, a calendar day as `YYYY-MM-DD`. Never a phone number, an address, a name, a word a buyer or a dealer wrote, an amount tied to a person, or a provider's id for a person or a payment. `tellOwner` checks the id against its kind and refuses anything else in fixed words, and the table's CHECK refuses any `about` that is not a uuid's shape or a day's shape, even from the owner role. The email is built by `ownerFaultEmail` from the name and the id and nothing else.
3. **A fault is stored before it is sent, in the same transaction as the fact that makes it a fault.** `tellOwner(tx, { fault, about })` takes the caller's own owner-role transaction, so the two are stored together or not at all. It logs nothing, since that transaction may still roll back. `tellOwnerNow(db, ...)` is for a fault with no transaction of its own to join.
4. **Once for its name and its id.** The table is unique on (`fault`, `about`), and `tellOwner` inserts with `ON CONFLICT DO NOTHING`: raising the same fault again changes nothing, and that fault's email is never sent a second time.
5. **One request, and never again after an unknown outcome.** The sender's pass (`src/owner/send.ts`, a step of housekeeping, as the owner role) claims the oldest stored fault in its own transaction, makes the one request after that commits, and records the outcome on that claim. A claim older than five minutes is a send a crash cut off: it becomes `unknown`, with one fixed log line, and is never sent. Nothing here tries anything again a number of times: SendEmail documents no idempotency token, so an unknown outcome is final, and each failure is recorded for its cause.
6. **At most one email a pass, on each server.** Housekeeping runs once a minute, and the SES sandbox allows one message a second. During a deploy two servers overlap for about a minute and can each send one; a request SES throttles is read as unknown and never sent again, so that fault stays in the list as `unknown`.
7. **A refusal is stored with the fault that says so, and that one is never emailed.** When the provider refuses an email with nothing sent, the row becomes `refused` with our fixed word for why, and in the same transaction `owner_alerts_refused` is stored about that row's id, as `listed`: the channel is what failed, so it is in the list only.
8. **The owner's email never goes the way a dealer's goes.** Not through `DealerEmailAdapter`, not through the outbox, not as an `actions` row, and nothing of it in a buyer's thread. `src/owner/ses-mail.ts` is a file of its own and shares nothing with `src/dealers/ses.ts` but the provider.
9. **With no mail provider set, the list is all there is.** Every stored fault becomes `listed` at the next pass, with one fixed log line that holds its name and nothing else, so a provider set later does not email old faults. A fault raised while `OWNER_ALERTS` was `off` that no pass had yet marked `listed` when the server with `ses` started is emailed by it; faults already `listed` are not.
10. **No run can read or write a fault.** `owner_faults` has no customer id and no link to any table, so a fault outlives the row it is about, a deleted buyer's included. It is closed to the run role as `signups` is: row security on, no policy, `REVOKE ALL` (`test/architecture.test.ts`, `test/db-rights.test.ts`).
11. **Every log line is fixed words,** with at most the fault's name or our own word for a refusal.

## The list as built

| Fault                          | Its id                               | Raised by                                                                                                                                                                                                                                                         | What the owner reads                                                                                                | What he does                                                                                                                |
| ------------------------------ | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `owner_alerts_refused`         | the refused fault's own row          | the sender's pass, when the provider refused an alert email. Never emailed                                                                                                                                                                                        | An alert email was refused. Faults are in the list until it is fixed.                                               | Check the mail provider's settings and the owner's address, then run npm run faults.                                        |
| `dealer_confirmation_not_sent` | the `dealer_optins` row              | `sendDealerConfirmations` in `src/dealers/directory.ts`, in the same transaction as each update that makes a dealer's confirmation `failed` or `unknown`: a claim a crash cut off, six hours unsent, and the send's outcome                                       | A dealership's confirmation email did not go out, or may not have. It needs a new invite.                           | Run npm run dealers -- list to see which store and why, and make it a new invite.                                           |
| `listings_budget_reached`      | the UTC day the listings desk counts | the listings desk (`onBudgetReached`, wired in `src/app.ts`) at a refusal for the cap: started and never waited for, never two at once, and again at a later refusal that day until one store has worked; the unique key makes it once a day across processes     | The day's budget for car listings is used up. Searches and checks are refused until midnight UTC.                   | Raise LISTINGS_DAILY_BUDGET_CENTS if the spending is expected, or read the log for what spent it.                           |
| `deletion_stuck`               | the deletion's                       | nothing yet: the deletion function raises it, and lands with the next piece on this branch                                                                                                                                                                        | A buyer's deletion has not finished after an hour.                                                                  | Run the deletions command to see the step it stopped at, and fix what that step names.                                      |
| `refund_returned_by_bank`      | the `passes` row                     | the Buying Pass's `markRefund` (`src/billing/pass-refund-store.ts`) when a refund of ours is `returned` or `balance_gave_up`, and `followProvider` (`src/billing/pass-store.ts`) when a refund made at the provider later failed, each in that fact's transaction | A buyer's refund was sent back by their bank. It has to be paid another way.                                        | Run npm run passes -- owed, pay the buyer another way, then record it with npm run passes -- paid-another-way.              |
| `refund_unknown_after_a_day`   | the `passes` row                     | the pass's `refundDeadlines` as the key's day runs out, and `markRefund` for `unknown_after_a_day` and `unknown_after_replay`                                                                                                                                     | A refund's outcome is still unknown after a day. Ask the payment provider's support before anything is tried again. | Ask the payment provider's support what became of it. npm run passes -- owed lists it, and no command records their answer. |
| `provider_balance_short`       | the `passes` row                     | `markRefund` when Stripe holds our refund pending for `insufficient_funds` (`balance_short`)                                                                                                                                                                      | A refund is waiting because the balance at the payment provider is too low.                                         | Add funds at the payment provider, which then completes the refund itself.                                                  |
| `refund_refused`               | the `passes` row                     | `recordRefundRefused` (`src/billing/pass-store.ts`) for every refusal of a refund's request, already refunded included, but `resource_missing`                                                                                                                    | The payment provider refused a refund and gave a reason. It is in the list of passes owed.                          | Run npm run passes -- owed, read the code beside the pass and act on it.                                                    |
| `payment_disputed`             | the `passes` row                     | `applyPassAnswer` (`src/billing/pass-store.ts`) where a pass's `disputed_at` is first set, live, ended or never live                                                                                                                                              | A Buying Pass payment was disputed with the buyer's bank. The answer is due at the payment provider.                | Answer or accept the dispute at the payment provider before its deadline.                                                   |
| `event_given_up`               | the `events` row                     | the runner's `giveUp` (`src/agent/runner.ts`), in the one owner-role transaction, fenced by the run's claim, that drops the event and records the buyer's apology when one is owed: every give-up, whatever the event's kind, a run that kept dying included      | An event was given up on after its last try. If it was a buyer's text, they got the apology and no answer.          | Run npm run faults -- event with this id to see its kind and the stored reason, then fix what the reason names.             |
| `payment_missing_at_provider`  | the `passes` row                     | `recordRefundRefused` when Stripe refuses a refund with `resource_missing`                                                                                                                                                                                        | A pass's payment was not found at the payment provider. This is a fault in the code.                                | Tell whoever maintains the code: the database should make this impossible.                                                  |

Not raised for a pass's refund: the reasons the owner's list holds alone (`docs/pass.md`, "The owner's faults").

Not raised for a dealer's confirmation: one held for Cameron by design (`DEALER_CONFIRM_OTHER_DOMAIN=hold`, or a logged reply held by its own rule), which `npm run dealers -- list` already shows him; and one skipped because the dealer said no, or because the address is on our own mail domain, which a new invite would not fix.

The words are drafts, the owner's to approve.

## How a later piece raises a fault

1. Add its entry to `OWNER_FAULTS` in `src/owner/faults.ts`: its name (lower-case letters and underscores, at most 60), the sentence the owner reads, the sentence of what he does, and the kind of its id. The tests of the email (`test/owner-mail.test.ts`) hold it to its exact text by a loop over the list, with no new test.
2. Call `tellOwner(tx, { fault, about })` in the owner-role transaction that stores the fact that makes it a fault. Where there is no such transaction, call `tellOwnerNow(db, ...)`.
3. Add a row to the table above and a test that the fault is stored, once.

No migration is needed: the table holds the name's shape, and the list is code's.

## The states

| State     | Means                                                                                              |
| --------- | -------------------------------------------------------------------------------------------------- |
| `stored`  | written, waiting for its email                                                                     |
| `sending` | claimed by one server's pass, its one request in flight                                            |
| `sent`    | the provider took it                                                                               |
| `refused` | the provider refused it with nothing sent, for our word in `refusal`                               |
| `unknown` | it is not known whether it went out (the outcome, or a crash mid-send), and it is never sent again |
| `listed`  | in the list only: no mail provider was set at the pass, or it is `owner_alerts_refused`            |

The CHECK holds `refusal` to the `refused` state, `claimed_at` to a claim, and `settled_at` to every final state.

## The email

Subject: `Ambaron fault: <name>`. A plain-text body, written whole by `ownerFaultEmail`:

```
<the sentence he reads>
<what he does>

Fault: <name>
Id: <uuid>            (or "Day: <YYYY-MM-DD>" for a fault about a day)

Every stored fault is listed by npm run faults.
```

It goes from `OWNER_ALERTS_FROM` to `OWNER_ALERTS_TO`, one address, through one SESv2 SendEmail request (`POST /v2/email/outbound-emails` to `email.<region>.amazonaws.com`, signed for the service `ses`), with no configuration set and no custom header. A 200 with a message id is `sent` (AWS's page says SES can accept a message without sending it, which nothing here can see). SendEmail's documented refusals and the common error types the dealer adapter reads become our words: `account_suspended`, `bad_request`, `limit_exceeded`, `mail_from_not_verified`, `message_rejected`, `not_found`, `sending_paused`, `validation_error`, `malformed_request`, `unknown_operation`, `not_authorized`, `access_denied`, `expired_token`, `incomplete_signature`, `unrecognized_client`, `opt_in_required` and `too_large`; any other `DefiniteFailure` is `refused`. As every adapter's error, the refusal (`OwnerMailRefused`) also carries the HTTP status and our numeric code (the dealer adapter's own for the same type, and 0 for the stand-in's), in fixed words; only the word is stored or logged. A throttle (`TooManyRequestsException`, 429), a 5xx, a 200 without a message id, a timeout and anything unreadable are unknown.

## Settings

A section of its own, "The owner's alerts", in `src/config.ts` and `.env.example`, checked by `checkOwnerSettings` at the end of `loadConfig`.

- `OWNER_ALERTS`: `off` (the default), `stand-in` (sends nothing; never in production) or `ses`.
- `OWNER_ALERTS_TO`, the owner's own address, and `OWNER_ALERTS_FROM`, an address that is a verified identity at SES (it may be the same). Each one plain address; both needed with `ses`; refused when the alerts are off; the from address never on `ambaron.com` or a name under it.
- With `ses`: `SES_REGION`, `SES_ACCESS_KEY_ID` and `SES_SECRET_ACCESS_KEY`. The pilot runs with `DEALER_EMAIL` off, so with `OWNER_ALERTS=ses` and the dealer channel off those three may be given alone; the receiving ones (`SES_INBOUND_BUCKET`, `SES_INBOUND_TOPIC_ARN`, `SES_EVENTS_TOPIC_ARN`, `SES_CONFIGURATION_SET`) are still refused without `DEALER_EMAIL=ses`, and `DEALER_EMAIL=ses` still needs all it needed. With both on, the owner's alerts and the dealer channel sign with the same key, each through its own adapter.

The runbook is `docs/deploy.md`, "The owner's alerts by email".

## The command

`npm run faults`, run by hand from a checkout of the repository, against the database `DATABASE_URL` names (`scripts/faults.ts`, `scripts/faults-lib.ts`). It follows `npm run dealers`: its own smaller settings check (the database's address is all it needs, and production needs `DATABASE_URL`), `--settings <file>` for a file of its own, a first line naming the environment it reads in names only, `runEntryPoint` so no error leaves with its own words, and it never migrates. It prints the stored list, newest first: the newest 200, and when more are stored, one last line, `<n> older faults are not shown. npm run faults -- --all prints every one.` (`1 older fault is not shown. ...` for one); `--all` prints every one.

```
Reading the owner's faults in production: the database DATABASE_URL names.
2026-12-01 09:00 UTC  dealer_confirmation_not_sent  (refused)
  A dealership's confirmation email did not go out, or may not have. It needs a new invite.
  What to do: Run npm run dealers -- list to see which store and why, and make it a new invite.
  Id: 3f6c2b1a-9d8e-4f7a-8b6c-5d4e3f2a1b0c
  Refused by the mail provider: message_rejected
```

With nothing stored it prints `No fault is stored.` A name a later version took off the list is printed with `This name is not on this version's list of faults.` and its `About:`.

`npm run faults -- event <id>` prints the one event that `event_given_up` names, for the owner to see what failed:

```
Reading the owner's faults in production: the database DATABASE_URL names.
Event 5b2e7c1d-0a9f-4e3b-8c6d-1f2a3b4c5d6e
  Kind: message.received
  Received: 2026-12-01 09:05 UTC
  Tries: 3
  Status: dropped
  Stored reason: the model request failed with status 401
```

Its kind, when it was received, how many tries it had, its status and its stored reason (`events.error`), and nothing of its payload: the buyer's words are never printed by it. The stored reason is printed on one line, every run of white space or control characters made one space. An id that is not a uuid is refused with `That is not an event's id: an id is a uuid, as a fault prints it.`, and one that names no event with `No event has that id.` What the stored reason can hold is the error's fixed words as `safeErrorText` stored them (`src/secrets/redact.ts`): card numbers, links and the send's secrets taken out, cut to 500 characters; an error of our own code or of the database that quotes a value it was given could still carry a fragment of it.

## Tests this contract needs

The list and `tellOwner` (`test/owner-faults.test.ts`): the list's names and sentences; a name not on it fails to compile (`@ts-expect-error`) and is refused at run time; a phone number, an email address, free text, `cus_` and `pi_` ids, a uuid for a day's fault and a day for an id's refused, and the same refused by the database's CHECK past the function; a fault and a transaction that throws after it leave nothing; once for a name and its id. The email and SES (`test/owner-mail.test.ts`): the whole text for every fault on the list, by a loop; the builder's signature; the request's host, path, signature header and exact JSON; each documented refusal as a definite failure with our word, from the header and from the body; a throttle, a 5xx, a 200 without a message id, a timeout and a refusal with the wrong status as unknown. Each refusal carries its status and our numeric code. The sender (`test/owner-send.test.ts`): at most one email a pass, the oldest first; once over many passes and repeated raises; never again after an unknown outcome; a crash mid-send made unknown and never sent; a refusal stored with `owner_alerts_refused` as listed and never emailed; the list alone with no provider, and nothing sent later for it; two passes side by side; the wiring in housekeeping, the stand-in, SES with the dealer channel off, and the stand-in refused in production. The raise sites: `test/dealers-list.test.ts`, `test/listings-desk.test.ts`, for the Buying Pass's six `test/pass-refund.test.ts` and `test/pass-provider-changes.test.ts`, and for `event_given_up` `test/owner-faults.test.ts` (once with the drop and the apology recorded as before, a run that kept dying and an event that owes no text, a failed give-up storing neither, a replaced run writing nothing). The settings: `test/config.test.ts`. The command: `test/faults-command.test.ts`. The rights: `test/db-rights.test.ts`, `test/architecture.test.ts`.

## Choices made here that Cameron should confirm

- **The words of every fault**, and the email's frame. The draft for `dealer_confirmation_not_sent` was "did not go out"; it says "did not go out, or may not have", because it is raised for an unknown outcome too.
- **A throttle is unknown, not a refusal,** as the dealer adapter reads it: no AWS page says in words that a throttled request sent nothing. So a throttled alert is never sent again and stays in the list.
- **`event_given_up` is about one event, not a day,** so a fault that fails every event sends one email for each event given up on, at one a minute (rule 6). For a pilot of twenty buyers that is a handful; the research had offered a fault per day instead, as `listings_budget_reached` is. The event's id is what lets `npm run faults -- event` show what failed.
- **The common error types** (a wrong key, an expired token, access denied) are refusals, as the dealer adapter reads them, so a wrong key stores `owner_alerts_refused`.
- **The database holds an `about` to a uuid's or a day's shape, not to its fault's kind:** the list is code's, and a CHECK on the kind would need a migration for every new fault.
- **An address given while the alerts are off is refused,** as a key with nothing to use it is.
- **A confirmation skipped because the dealer said no, or because the address is on our own domain,** raises no fault.
- **Five minutes** before a claim is taken for a send a crash cut off.

## Known limits

Each with why it is accepted.

- **Nothing of it has met AWS.** The IAM action's name, `ses:SendEmail`, was read by the code review on AWS's list of SES actions (docs.aws.amazon.com/service-authorization/latest/reference/list_ses.html); we have not read that page ourselves. Accepted: the first live send is its proof, and the runbook says to check the name.
- **A 200 from SES is taken as sent,** though AWS says SES can accept a message without sending it; and a 200 whose id is shorter than ten characters is taken as unknown. Accepted: nothing in SES's answer can tell more.
- **A fault in the stored list is never emailed later:** one listed while the alerts were off, refused, or unknown sends nothing after the provider is fixed. Accepted: never sending twice is the rule, and `npm run faults` shows it.
- **One email a minute for each server.** A burst of faults reaches the owner over several minutes, and during a deploy two servers can each send one; a throttle is unknown and stays in the list. Accepted: the faults are few, and the list holds them all.
- **The claim between two servers** has run only interleaved on PGlite's one connection; its `SKIP LOCKED` and conditional update need the real PostgreSQL run to be proved under concurrency. Accepted until that run.
- **A server stopped for more than five minutes between claiming an email and sending it** can still send it after another server settled it as `unknown`, and a refusal it then gets stores no `owner_alerts_refused`. Accepted: the one request has a ten-second limit, so this needs a process frozen for minutes mid-send, and the row still reads `unknown` in the list.
- **`tellOwner` runs in the fact's own transaction, on purpose,** so if the fault cannot be stored the fact is not stored either, and housekeeping comes back to it at its next pass. Accepted: a fact that stood without its fault would be one the owner never hears of.
- **The database's CHECK holds the shape of `about`** (a uuid's or a date's shape) and code holds the rest, so a row written by hand as the owner could hold a day that does not exist. Accepted: no code writes past `tellOwner`, and a CHECK on the kind would need a migration for each new fault.
- **The address settings are held to a plain shape,** not to the whole grammar of an email address. Accepted: SES refuses an address it cannot use, and the refusal is in the list.
- **The desk built by `npm run dealers` raises no fault when it meets the cap.** Accepted: the command prints the desk's refusal to the person running it, and the server's own desk, which counts the same spending, raises the fault at its next refused call that day.
- **Housekeeping's steps that only use the database** (the timer pass, the dealer list's expiry of confirmations with its one fault for each) give no sign inside the step, so only one that runs past `HOUSEKEEPING_SILENT_MINUTES` without ending is taken for a stopped schedule. Accepted: such a step is bounded by its queries, and a query that hangs is what the health check is there to catch.
- **A call of `ambaron.housekeeping()` by hand shares the schedule's sign.** Accepted: nothing in the server makes one; only tests and scripts do.
- **The health check's log lines are limited to one a minute within one unbroken failure,** and a server that flaps logs each time. Accepted: the host's own email says when it restarts the server.
