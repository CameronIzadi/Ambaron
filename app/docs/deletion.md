# A buyer's deletion: the contract

The one function behind "Delete my data": it removes a pilot buyer and everything of theirs, as a small stored job, so that a crash or a deploy in the middle neither leaves a buyer half deleted nor loses the request. The code is in `src/deletion/`, the table is `deletions`, the column that closes the door is `customers.closing_at`, and the command is `npm run deletions`. The page, the fresh sign-in and the typed word DELETE are the website's, built on this function: nothing here is a page or a route. They are built (`docs/account.md`, "Delete my data"): the routes in `src/http/account.ts` call `check` and `deleteBuyer` for the session's customer, through what `src/app.ts` hands them (the two calls and `PASS_REFUSAL_TEXT`), and the whole message `delete my data` texts a sign-in link to that page.

**What has met a live service.** Nothing. The payment provider's two calls it makes (`deleteCustomer`, `customerPresence` in `src/billing/payments.ts`) were written from Stripe's own pages and have run only against the stand-in; no deletion has deleted a customer at Stripe, sent a text through Linq or run on a hosted database.

## Rules

1. **Owner-role code, never reachable from a run.** `Deletions` is built in `src/app.ts` and exposed as `ambaron.deletions`. No tool, no model text and nothing in `src/agent/` reaches `src/deletion/`; other parts may ask only `src/deletion/closing.ts`, which reads and writes nothing (`test/architecture.test.ts`). It takes a customer id and nothing else: where the id comes from (the signed-in session, and only that) is the page's rule.
2. **At once and for good.** One call closes the door and carries the job as far as it goes; for an ordinary buyer the answer is `deleted`. Nothing is put off for a grace period, and nothing can be undone.
3. **From the door on, nothing of the buyer's is stored, run, checked or sent but the deletion's own last text** ("The door" below), with the exceptions under "Known limits".
4. **No call to the payment provider is tried again a number of times.** Each carrying-on reads first; a request is made only on a fresh reading that the customer is still there, at most once each time the job is carried on, and never while an ask younger than a minute is recorded; an unknown outcome is found out by reading; a customer the provider says is deleted is done; an id the provider does not know is never taken for deleted; a refusal with a reason waits for that reason. Nothing counts attempts.
5. **Nothing of the buyer's rows is deleted before the provider's customer is gone,** so a buyer is never deleted while still being charged. The door itself only removes their sign-in links and ends their web sessions (and ends unfinished work: events dropped, approved actions failed, approval links expired); every row of theirs stays until the provider's customer is gone.
6. **A running Plus plan ends with the account, and code makes no refund.** Stripe's page says deleting a customer "immediately cancels any active subscriptions on the customer". Whether Stripe itself refunds or prorates anything of the running month is not stated on any page read; code asks for nothing.
7. **One last text, never to a buyer who has said STOP** (stored, or still waiting for its run when the door closed), **nor to a customer with no phone** (an account made on the website and never tied to a number, `docs/account.md` rule 50), sent once whatever becomes of it.
8. **What is kept is a keyed hash of the number, for 30 days, and nothing else** of the buyer ("What is kept").
9. **A deletion not finished within `DELETION_STUCK_MINUTES` (an hour) is the fault `deletion_stuck`,** told to the owner once (`docs/owner.md`). It is still carried on at every pass: never deleted around and never given up on.
10. **What arrives after the rows are gone is dropped safely and logged without the buyer's details.** A text from the old number is handled as any number's that has not signed up ("What arrives afterwards").
11. **Once the door has committed, `deleteBuyer` never throws.** A failure of a later step is logged as its class and answered as `started` at the step the job stands at; housekeeping carries it on. A failure AT the door throws, with nothing changed: its one transaction rolled back, and the page says to try again.
12. **Nothing rests on a task the owner does by hand for one buyer.** The command lists; housekeeping carries on.
13. **Every log line is fixed words** with at most the deletion's own id, a step's name, our own word for why it waits and an error's class.

## The function

```ts
deletions.deleteBuyer(customerId: string): Promise<DeletionAnswer>;
deletions.check(customerId: string): Promise<DeletionCheck>; // read only
deletions.continueAll(): Promise<DeletionPass>; // housekeeping's pass
```

| `deleteBuyer` answers                                                               | Means                                                            | What the page does                                                                                   |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `{ status: "deleted", deletionId }`                                                 | every row of the buyer's is gone                                 | signs the browser out and shows that the data is deleted                                             |
| `{ status: "started", deletionId, waitingOn: "provider" \| "last_text" \| "rows" }` | the door is closed; housekeeping finishes the job from that step | the same, worded as under way: the buyer can no longer reach anything, and what is left is the job's |
| `{ status: "refused", reason: "has_pass_rows" }`                                    | the buyer has a row in a Buying Pass table; nothing was changed  | shows `PASS_REFUSAL_TEXT` and leaves the buyer signed in                                             |
| `{ status: "not_found" }`                                                           | no such buyer, or one already deleted                            | signs the browser out and shows that the data is deleted (a second press in another tab)             |
| throws                                                                              | the door failed and its transaction rolled back: nothing changed | says to try again                                                                                    |

Called again for a buyer whose deletion is under way, `deleteBuyer` carries the same job on and answers where it stands; it never starts a second (a partial unique index allows one unfinished deletion a buyer).

`check` answers `{ allowed: true, plan }` (the buyer's plan, `free` or `plus`, so the page can say before the button that a running Plus plan ends with no refund) or `{ allowed: false, reason: "has_pass_rows" | "not_found" }`. A buyer whose door is already closed is `not_found`: their sessions are ended, so no page of theirs can ask.

## The job, in order

A deletion is a row of `deletions`: `id`; `customer_id`, a plain uuid with no foreign key, set to null when the rows are gone; `requested_at`; `step` (`provider`, `last_text`, `rows`, `done`); `provider_asked_at`; `waiting_reason`, a fixed word of ours or null; `stuck_at`; `done_at`; `phone_hash`. The run role has no right on it at all: row security on, no policy, `REVOKE ALL` (`drizzle/0031_deletions_rights.sql`, `test/db-rights.test.ts`). Each step moves the job on in a transaction that names the step it moves from, so two carryings-on never both move it.

### 1. The door (one owner transaction)

The buyer's lock first, their `customers` row `FOR UPDATE` after it, and the rows of their unfinished events last. The buyer's lock has to come first: the door must hold the buyer before it can know which events to end, while new ones could still be claimed. So it is the one order of every transaction that takes the buyer's lock and an event's row: a scoped transaction with a run's claim takes the buyer's lock before it renews the claim (`src/db/scope.ts`), and so does every owner-role write made for a run that renews one (the opt-out's write, the Buying Pass's writes, the written quote, a dealer's run's writes and news, the account link texted in a run, and the runner's settling of a try and its give-up). A writer that renewed its event's row and then waited for the buyer's lock would wait on the door while the door waited to end that event, and the server would end one of them as a deadlock; `test/architecture.test.ts` holds each renewal to the order and `test/postgres.test.ts` shows the deadlock on a real server. The runner's give-up needs it for a second reason: its second update of the event's row makes the server check that row's foreign key, with a share lock on the `customers` row the door holds `FOR UPDATE`. No row: `not_found`. A row in any of the ten Buying Pass tables: `refused`, and nothing changes. Otherwise, in that one transaction:

- `customers.closing_at` is set. The run role may read it (it reads every column of its own buyer's row, and the outbox's claim, in the buyer's scope, needs it) and never write it.
- The `deletions` row is stored, with `phone_hash` the vault's keyed hash of the number in `customer_identities` (purpose `ambaron deleted number`).
- Every web session is ended and every sign-in link removed (`endEverySession` in `src/account/service.ts`; the links first, so a tap being redeemed at that moment has its session ended too). The sessions their Google account started are ended with the ones a texted link started: such a session names the Google account and no customer, and the account's row is locked first, so a Google sign-in in flight has committed its session before the sessions are ended. These are the only rows the door removes or ends before the provider's customer is gone.
- Every unfinished event (received, failed, processing) is set to `dropped` with `CLOSING_NOT_RUN`. That is the runner's own mechanism: a run that holds one finds its claim gone at its next transaction (`renewClaimForBuyer`, `src/db/scope.ts`) and writes nothing more. No give-up apology is written (only the runner's give-up writes one), and neither `requeueStale` nor the pool's poll reads a dropped event.
- Every approved action is failed with `CLOSING_NOT_SENT`, with no notice. One being sent is left to its own outcome. Every approval link that could still be used is expired.

From that commit, each part asks `src/deletion/closing.ts` in the step it decides in:

| Part                                                                                   | What it does for a closing buyer                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The router (`ingest`)                                                                  | After the arrival lock, reads the customer `FOR KEY SHARE` (waiting for a door or a rows step that holds the row): a text is turned away as a number's that has not signed up, and claims no code; any other event leaves no row at all. The same for a customer who does not exist. |
| The runner                                                                             | Nothing new: its events are dropped and none is stored.                                                                                                                                                                                                                              |
| The scheduled check (`findDue`, `claim`, `write`)                                      | Finds and claims none of their searches, so no provider call; a check claimed before the door keeps and tells nothing when it comes to write.                                                                                                                                        |
| The timer pass (`plan`, `planIdle`, `raise`)                                           | Plans and raises nothing for them, under the buyer's lock too.                                                                                                                                                                                                                       |
| The outbox (`dispatch`)                                                                | The claim reads `closing_at` in the buyer's scope; only for a closing buyer is the deletion's text key looked up as the owner. Any approved action of theirs is ended unsent with `CLOSING_NOT_SENT` except the one with that key; with no key found, nothing goes.                  |
| The website (`session`, `sendLink`, `googleSignIn`)                                    | No session opens, a link asked for their number sends nothing and makes no thread, as for a number that is nobody's, and their Google account signs nobody in and makes nothing (`googleSignIn` answers `closed`). The Google account itself stays until the rows.                   |
| Billing (`reconcileDue`, `buyerForChange`, `applyPlanChange`, `bindProviderCustomer`)  | The provider is asked nothing about them, a delivery about their provider customer is answered as one bound to nobody (nothing changes, nothing is stored), and no provider customer is bound to them (`BINDING_REFUSED_CLOSING`).                                                   |
| The Buying Pass's waitlist (`joinPassWaitlist`, `leavePassWaitlist`, `passWaitlistOf`) | Under the buyer's lock, a closing or gone buyer's join, leave or read writes and reads nothing, and the page sends the browser to sign in (`docs/pass-waitlist.md`). Their rows go with the `customers` row.                                                                         |

The Buying Pass's reconcile asks nothing about them because they have no pass.

### 2. The payment provider (`step = provider`)

Skipped when the buyer has no provider customer on record. Otherwise, every carrying-on:

1. reads `customerPresence`. `gone` (Stripe says this customer is deleted): the step is done. `not_known` (an id Stripe does not know, which is what every stored id answers under a key for another account or mode): the step waits as `provider_customer_unknown`, asks nothing and deletes nothing, and the hour's fault tells the owner. The read fails: the step waits as `provider_unreachable`, and nothing else is asked this time.
2. `present`, and only then: takes the ask with one conditional update that records `provider_asked_at` only when no ask younger than `ASK_HELD_MS` (a minute, longer than the adapter's ten-second limit) is recorded. A carrying-on that does not get it waits as `provider_asked_recently` and asks nothing, so a second press or housekeeping at the same moment never sends a second request while one may be at the provider. With the ask taken, it makes the ONE `deleteCustomer` request of this carrying-on. It resolves (Stripe says deleted): done. It throws with a status (a refusal with a reason, a 404 among them): the step waits as `provider_key_refused` (401, 403), `provider_rate_limited` (429) or `provider_refused` (anything else). It throws without a status (unknown): the step waits as `provider_outcome_unknown`, and the next carrying-on reads first. Housekeeping carries on once a minute, so a refused or unknown ask is asked again, after a fresh reading, at the next pass.

With payments off there is no adapter: a buyer with a provider customer on record waits as `payments_off` (and one bound to another provider as `other_provider`). That cannot happen in a right configuration, and the job never deletes around the provider. The plan row is not changed here; it goes with the rows.

### 3. The last text (`step = last_text`)

One owner transaction under the buyer's lock, which the rows step takes too, reads the job's step again first: a caller that read a stale step does nothing, so it neither records a text for a buyer whose rows are gone nor answers a step the job has left. None for a customer with no phone identity (an account the website made, which has no number and no thread): the step is done with nothing recorded. None for a buyer who said STOP: `unasked_off_at` is set, or the last of their texts that the door ended unrun that turns texts off or on, read by the opt-out reader's own `readOptOut`, turns them off (Linq would refuse it, and our own STOP answer promised no more texts): the step is done with nothing recorded. Otherwise `LAST_TEXT`, recorded once as a `message.send` notice with the key `lastTextKey(deletionId)`, to the thread the buyer's latest text came in on, in the manner of the plan-change text, and dispatched at once. Sent, failed, unknown or cancelled: the step is done and the text is never sent again. While another worker holds it as `sending`, the step waits as `last_text_sending`.

### 4. The rows (`step = rows`, one owner transaction)

The buyer's lock and row lock again, and the ten tables checked again (a row there cannot appear with the door closed while `PASS_SALES` is off; if one does, nothing changes and the step waits as `pass_rows` until the hour's fault tells the owner). Then, in the order declared once in `DELETION_ORDER` (`src/deletion/rows.ts`), children first:

`approvals`, `run_steps`, `listing_calls` (kept: `customer_id` and `search_id` set to null), `listings`, `searches` (one statement: a replaced search points at another), `actions`, `runs`, `events`, `messages`, `conversations`, `timers`, `tasks`, `observations`, `customer_cards`, `customer_identities`, `billing_accounts`, `signin_links`, `web_sessions` and `google_accounts` (by the account service, `removeAccountRows`, the one file the deletion reaches them through; `web_sessions` here are the ones a texted link started, which name the customer; `google_accounts` after them, its codes in `signups` first, in the order the router takes the two, and then the account, whose sessions, which name it and no customer, go with it by `web_sessions.google_account_id`'s cascade; and the question on the phone of any other Google account that was asked of this buyer (`asked_customer_id`) is cleared, and that account, someone else's, stays; none of the account's code rows can be one a text's ingest holds locked while it waits on this buyer, since an ingest locks only a live code's row, every tie ends the account's live codes, and no code is made for an account that has a buyer), and last `customers`, whose delete takes `pass_asks` by its cascade. Three other tables cascade from `customers`, all the Buying Pass's: `passes` itself, `dealer_news`, each of whose rows names a dealer thread, and `pass_notices`, each of whose rows names a pass. A buyer with a row in any of them has a row in `passes` or `dealer_threads` and is refused at the door ("The ten tables" below), so these cascades never have a row to take in a deletion as built.

In the same transaction: the `turned_away` row for their number, kept when they texted after the door; every USED `signups` row whose email is the one on their card, compared as `signups` stores it (an unused one may be another person's who typed the same address, and its code still works for them: it goes by its own expiry within a day); and any event stored as dropped with no customer whose payload names their id. Then the deletion's own row: `step = done`, `done_at`, `customer_id = null`, `waiting_reason = null`.

A row a late writer adds after this commits cannot exist: every child insert needs the parent. A writer that was waiting on the customers row fails on its foreign key; where that is logged at all (the housekeeping ticker, the worker pool, the website's link request, the HTTP error handler), it is logged as the error's class and code, never its message.

## Carrying on, the hour and the thirty days

`continueAll` is one step of housekeeping (`src/app.ts`), wrapped so a failure logs fixed words and stops nothing, and placed before the owner's faults so a fault it stores is emailed in the same pass. Every unfinished deletion is carried on at every pass, oldest first, with no cap: one that could now finish is never left behind ones that wait. One that throws is logged (`carryFailedLine`) and the rest go on, so one buyer's waiting never holds up another's. After each, housekeeping's sign of progress is given for the health check. Then every unfinished deletion asked more than `DELETION_STUCK_MINUTES` ago and not yet marked is marked (`stuck_at`) and `tellOwner(tx, { fault: "deletion_stuck", about: <its id> })` is stored in the same transaction, once. Then every finished deletion's row is deleted thirty days after its `done_at`, its hash with it.

## What arrives afterwards

After the rows are gone, everything about the buyer is dropped with no row left, with one exception, and nothing of them is logged (`test/deletion-after.test.ts`):

- A signed payment delivery about their old provider customer (a subscription ended, the customer deleted, a dispute opened): acknowledged and ignored, nothing stored.
- A timer, a check's find, or any other event naming their id: dropped, nothing stored.
- A delivery-failed report or a chat-health reading for their old chat: matches nothing, changes nothing.
- **A text from their old number is handled as any number's that has not signed up:** it is answered once a day in the fixed turned-away words, and the number is kept in `turned_away` (the number, when it was last answered, the answer's key and outcome, and a count) for 30 days after its last answer, as for every such number. That is how the once-a-day limit is kept for anyone; nothing in that row names the deleted buyer or says the number had an account.

## What is kept, and for how long

- **The `deletions` row:** while the job runs, the buyer's id; once done, only its own id, when it was asked, its step (`done`), when the provider was asked, when the owner was told, when it was done, and the keyed hash of the number. Deleted thirty days after it was done.
- **`listing_calls`:** each call's kind and cost, with the buyer's and search's ids taken off, so the day's spending cap stays whole.
- **`owner_faults`:** a `deletion_stuck` fault names the deletion's id, never the buyer's.
- **A neighbour's unused sign-up** with the same email, until its own expiry within a day.
- **A `turned_away` row** for the number, only if it texts again after the rows are gone (above).
- **`picture_uploads`:** each picture uploaded to the texting provider for one of their texts, by the provider's id and the text's action id, with no customer id (`docs/listings.md`, "Photos sent as bytes"). The rows step makes every one not yet asked about due at once, and the next housekeeping pass deletes the picture at the provider and the row with it; one the provider refused to delete, or that got no clear answer, is kept seven days and then removed.
- Nothing else. **Nothing reads the hash yet:** holding a number that deletes and signs up again to the texts it had already used that month is not built.

## What is not deleted, because code cannot

- The payment provider's own records of past payments and of the deleted customer (Stripe's, for tax and disputes).
- Texts as the texting provider and the buyer's phone hold them.
- What the model provider keeps of requests (sent with `store: false`; its own retention is not established here).
- The hosts' backups and logs: the database host's restore history and the server host's logs (ids and fixed words, no buyer's words).

The privacy policy's draft (`/privacy`, "Deleting your account") says the data is gone from the running system at once and from backups and logs within 30 days: the hosts' to hold to, and counsel's to read. The delete page says before the button that the account is closed at once, that the rows are deleted, usually in moments, and once the payment provider answers when it cannot be reached, and what is not deleted, as this section and "What is kept" list it.

## The ten tables, and who lifts them

`passes`, `dealer_threads`, `dealer_emails`, `dealer_quotes`, `dealer_quote_lines`, `pass_dealers`, `dealer_send_receipts`, `dealer_future_questions`, `dealer_optins`, `dealer_suppression_sources` (`PASS_TABLES` in `src/deletion/door.ts`). They hang off `customers` with no cascade but `passes`, which cascades since the pass's end (`drizzle/0028_pass_end.sql`) and is named all the same, since ending a live pass and its refund are the Buying Pass stream's part; and a stored quote refuses a delete by every role. So a buyer with a row in any of them is refused at the door with nothing changed. A pilot buyer has none. The Buying Pass stream lifts this before a pass is sold, by a cascade of its own and its own part of the job (ending a live pass by its own rule, the closing notes to dealers, the stored raw mail): then the door lets such a buyer through and `test/deletion-coverage.test.ts` counts those tables as covered by their cascade. **For the Buying Pass stream:** with `PASS_SALES` on, a reach in flight can write `pass_dealers` after the door; the job then waits at `pass_rows` after the provider's customer is gone and the last text is sent. Its part must close that before a pass is sold.

## Words

The words are drafts, the owner's to approve.

| Where                                                     | Words                                                                                                                    |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| The last text (`LAST_TEXT`)                               | Your Ambaron data is deleted and your account is closed. Thanks for trying Ambaron.                                      |
| The page, on a refusal (`PASS_REFUSAL_TEXT`)              | We can't delete this account from the website yet because it has a Buying Pass. Nothing was deleted.                     |
| An action ended unsent (`CLOSING_NOT_SENT`, stored)       | the buyer's account was being deleted, so it was not sent                                                                |
| An event ended unrun (`CLOSING_NOT_RUN`, stored)          | the buyer's account was being deleted, so it was not run                                                                 |
| A binding refused (`BINDING_REFUSED_CLOSING`, an error's) | the buyer's account is being deleted, so no provider customer is bound to it                                             |
| The router's answer (`NO_CUSTOMER_REASON`)                | no customer matched this event                                                                                           |
| Log: a step comes to wait (`waitingLine`)                 | `deletion <id>: waits at the <step> step: <word>`                                                                        |
| Log: done (`doneLine`)                                    | `deletion <id>: done, every row of the buyer's is gone`                                                                  |
| Log: a carrying-on failed (`carryFailedLine`)             | `deletion <id>: could not be carried on, and the next housekeeping carries it on (<class>)`                              |
| Log: housekeeping's step failed (`src/app.ts`)            | `deletion: the step of housekeeping that carries deletions on failed, and the next housekeeping runs it again (<class>)` |

The words for why a step waits (`WAITING_REASONS`): `payments_off`, `other_provider`, `provider_unreachable`, `provider_key_refused`, `provider_rate_limited`, `provider_refused`, `provider_outcome_unknown`, `provider_customer_unknown`, `provider_asked_recently`, `last_text_sending`, `pass_rows`.

## Settings

`DELETION_STUCK_MINUTES`, in the going-live section of `src/config.ts` and `.env.example`: a whole number, 10 to 1440, default 60.

## The command

`npm run deletions` (`scripts/deletions.ts`, `scripts/deletions-lib.ts`), in the manner of `npm run faults`: its own smaller settings check (the database's address, required in production), `--settings <file>`, the environment in its first line, `runEntryPoint`, and it never migrates. It prints every unfinished deletion, oldest first, at most 200, and nothing of a buyer:

```
Reading the buyers' deletions in production: the database DATABASE_URL names.
2026-12-01 09:00 UTC  3f6c2b1a-9d8e-4f7a-8b6c-5d4e3f2a1b0c  at the provider step
  Waits: provider_unreachable
  Owner told: yes, 2026-12-01 10:01 UTC
```

With none it prints `No deletion is unfinished.`

## Tests

The coverage, from the catalogue, one foreign key further (`test/deletion-coverage.test.ts`); a buyer with every kind of row gone and the neighbour whole, searched for in every id, text and jsonb column, and a neighbour's unused sign-up kept (`test/deletion-rows.test.ts`); the refusal for each of the ten tables (`test/deletion-refusal.test.ts`); the door and each of its consequences, a run in flight, what `deleteBuyer` throws and when, and the outbox's owner read (`test/deletion-door.test.ts`); late work under the buyer's lock (`test/deletion-late-work.test.ts`); the provider's step in every case, with the order of the stand-in's calls, an id it does not know, a binding after the door and two carryings-on overlapping (`test/deletion-provider.test.ts`); the last text, a STOP waiting at the door and a stale caller (`test/deletion-last-text.test.ts`); a job stopped after each step, the hour, the thirty days and the pass (`test/deletion-housekeeping.test.ts`); what arrives afterwards, with the log searched (`test/deletion-after.test.ts`); the command (`test/deletions-command.test.ts`); the rights (`test/db-rights.test.ts`, `test/architecture.test.ts`); and on a real server, the door and the rows held open while a text, a timer, a find and a delivery arrive on other connections, and two requests at once (`test/deletion-postgres.test.ts`, skipped without `TEST_DATABASE_URL`). A dealer's email to a thread that no longer exists and a bounce for a deleted email cannot happen for a pilot buyer: the existing tests of an address that is no thread's (`test/dealer-events.test.ts`, `test/dealers-route.test.ts`) and of a report that matches no receipt (`test/dealers-no.test.ts`) cover them.

## Choices made here that Cameron should confirm

- **The words** of the last text and of the refusal.
- **An event naming a customer who does not exist is no longer stored as a dropped event.** It was, before; it would hold a deleted buyer's id after their rows were gone. The router answers it in the same words and stores nothing.
- **A closing buyer is answered by `check` as not found,** since their sessions are ended and no page of theirs can ask.
- **A minute between two asks of the provider** (`ASK_HELD_MS`), on the app's clock: a second press or a second server within it asks nothing and waits.
- **Every unfinished deletion carried on at every pass,** with no cap, and the hour counted from when the door closed. A pass with many deletions waiting on the provider takes longer: each item gives housekeeping's sign of progress, and each request has the adapter's own time limit.
- **A buyer who texts after the door, and so has a `turned_away` row, has it removed with their rows;** a text from the number after the rows are gone is answered as any number's and keeps that row, as for anyone.

## What has never been run

The provider's two calls against Stripe; a deletion's last text through Linq; anything hosted. The migrations and `test/deletion-postgres.test.ts` have run on a local PostgreSQL server on this machine.

## Known limits

Each is accepted for the reason beside it.

- **Nothing reads the keyed hash:** a number that deletes and signs up again in the same month starts its month anew. Holding it is a later piece; the pilot is twenty buyers.
- **A buyer with a Buying Pass row cannot be deleted** until the Buying Pass stream's part is merged. A pilot buyer has none, and the page says so in fixed words.
- **Whether Stripe refunds or prorates anything of a running month** when its customer is deleted is not established. Code asks for nothing, and the page says no refund before the button.
- **The run role can read `customers.closing_at` of its own buyer:** a column grant cannot take one column out of a table-wide `SELECT`, and the outbox's claim reads it. It says only that the buyer is being deleted.
- **A deletion asked for in the very moment the buyer's own text or sign-in is being handled can fail at the door with nothing changed:** PostgreSQL ends one side of a lock cycle. `deleteBuyer` throws, and the page says to try again; the order of locks at the door is the one every writer of a customer takes.
- **A text of the buyer's already claimed for sending when the door closes still goes out:** it is in flight at the provider, and its outcome is its own (rule 3 of `AGENTS.md`).
- **Work chosen before the door (a check, a timer, a reconcile) can write a row after it,** which the rows step takes with the rest; and a listings call whose cost could not be written because the buyer was gone is left out of the day's count. Each is a few seconds' window, and the rows step removes what they wrote.
- **With `PASS_SALES` on, a reach in flight can write `pass_dealers` after the door,** and the job then waits at `pass_rows` after the provider's customer is gone and the last text is sent. It cannot happen while production refuses `PASS_SALES`; the Buying Pass stream's part must close it before a pass is sold.
- **An upgrade that was waiting on the provider when the door closed leaves the provider's customer it made at Stripe,** with no subscription and nothing of the buyer's but our own id as its client reference: the binding is refused, so the deletion never learns of it. It charges nothing.
- **A crash between claiming the last text and sending it means no last text:** the text is then `unknown` and never sent again, as every text (rule 3 of `AGENTS.md`).
- **A server of the version before Google sign-in, still running during a deploy, fails the rows step of a buyer with a Google account** on the foreign key from `google_accounts` to the customer, since it does not know that table; the new server's housekeeping carries that deletion on. It cannot happen while the two `GOOGLE_` settings are set only after that deploy has finished (`docs/deploy.md`, step 13), since no Google account exists before then.
- **The texting provider's webhook logs a failed message's own id** (`linq: message.failed for message <id>`), which is Linq's id for the text, not the buyer's.
- **Two delete requests for one customer can still be out at once in one case:** a server that stops for more than a minute between taking the ask and sending its request, or two servers whose clocks are more than a minute apart (the minute is on the app's clock). Each has read the customer as present in its own carrying-on. The second request is for the same customer, and the provider's own page says a delete is idempotent by definition, so it is refused or answers deleted and changes nothing else; the review's second read of the money lines left this one open, and it is accepted because no money and no row can go wrong by it.
- **The Stripe adapter follows a redirect as Node's fetch does, and takes any 2xx as an answer** to read. Stripe's API documents neither for these calls.
- **Another buyer's free text that holds the deleted buyer's number, email or id is not deleted,** such as a message a neighbour typed: it is the neighbour's. The catalogue test searches every column for the three, but cannot tell such a neighbour's words from a row the deletion missed, so its fixture has none.
