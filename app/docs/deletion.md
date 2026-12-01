# A buyer's deletion: the contract

The one function behind "Delete my data": it removes a pilot buyer and everything of theirs, as a small stored job, so that a crash or a deploy in the middle neither leaves a buyer half deleted nor loses the request. The code is in `src/deletion/`, the table is `deletions`, the column that closes the door is `customers.closing_at`, and the command is `npm run deletions`. The page, the fresh sign-in and the typed word DELETE are the website's, built on this function: nothing here is a page or a route.

**What has met a live service.** Nothing. The payment provider's two calls it makes (`deleteCustomer`, `customerPresence` in `src/billing/payments.ts`) were written from Stripe's own pages and have run only against the stand-in; no deletion has deleted a customer at Stripe, sent a text through Linq or run on a hosted database.

## Rules

1. **Owner-role code, never reachable from a run.** `Deletions` is built in `src/app.ts` and exposed as `ambaron.deletions`. No tool, no model text and nothing in `src/agent/` reaches `src/deletion/`; other parts may ask only `src/deletion/closing.ts`, which reads and writes nothing (`test/architecture.test.ts`). It takes a customer id and nothing else: where the id comes from (the signed-in session, and only that) is the page's rule.
2. **At once and for good.** One call closes the door and carries the job as far as it goes; for an ordinary buyer the answer is `deleted`. Nothing is put off for a grace period, and nothing can be undone.
3. **From the door on, nothing of the buyer's is stored, run, checked or sent but the deletion's own last text** ("The door" below).
4. **No call to the payment provider is tried again a number of times.** Each carrying-on reads first; a request is made only on a fresh reading that the customer is still there, at most once each time the job is carried on; an unknown outcome is found out by reading; a customer already gone is done; a refusal with a reason waits for that reason. Nothing counts attempts. Nothing of the buyer's is deleted before the provider's customer is gone, so a buyer is never deleted while still being charged.
5. **A running Plus plan ends with the account, and code makes no refund.** Stripe's page says deleting a customer "immediately cancels any active subscriptions on the customer". Whether Stripe itself refunds or prorates anything of the running month is not stated on any page read; code asks for nothing.
6. **One last text, never to a buyer who has said STOP,** sent once whatever becomes of it.
7. **What is kept is a keyed hash of the number, for 30 days, and nothing else** of the buyer ("What is kept").
8. **A deletion not finished within `DELETION_STUCK_MINUTES` (an hour) is the fault `deletion_stuck`,** told to the owner once (`docs/owner.md`). It is still carried on at every pass: never deleted around and never given up on.
9. **What arrives after the rows are gone is dropped safely and logged without the buyer's details.**
10. **Nothing rests on a task the owner does by hand for one buyer.** The command lists; housekeeping carries on.
11. **Every log line is fixed words** with at most the deletion's own id, a step's name, our own word for why it waits and an error's class.

## The function

```ts
deletions.deleteBuyer(customerId: string): Promise<DeletionAnswer>;
deletions.check(customerId: string): Promise<DeletionCheck>; // read only
deletions.continueAll(): Promise<DeletionPass>; // housekeeping's pass
```

| `deleteBuyer` answers                                                               | Means                                                            | What the page does                                                              |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `{ status: "deleted", deletionId }`                                                 | every row of the buyer's is gone                                 | signs the browser out and shows that the data is deleted                        |
| `{ status: "started", deletionId, waitingOn: "provider" \| "last_text" \| "rows" }` | the door is closed; housekeeping finishes the job from that step | the same: the buyer can no longer reach anything, and what is left is the job's |
| `{ status: "refused", reason: "has_pass_rows" }`                                    | the buyer has a row in a Buying Pass table; nothing was changed  | shows `PASS_REFUSAL_TEXT` and leaves the buyer signed in                        |
| `{ status: "not_found" }`                                                           | no such buyer, or one already deleted                            | signs the browser out                                                           |

Called again for a buyer whose deletion is under way, `deleteBuyer` carries the same job on and answers where it stands; it never starts a second (a partial unique index allows one unfinished deletion a buyer).

`check` answers `{ allowed: true, plan }` (the buyer's plan, `free` or `plus`, so the page can say before the button that a running Plus plan ends with no refund) or `{ allowed: false, reason: "has_pass_rows" | "not_found" }`. A buyer whose door is already closed is `not_found`: their sessions are ended, so no page of theirs can ask.

## The job, in order

A deletion is a row of `deletions`: `id`; `customer_id`, a plain uuid with no foreign key, set to null when the rows are gone; `requested_at`; `step` (`provider`, `last_text`, `rows`, `done`); `provider_asked_at`; `waiting_reason`, a fixed word of ours or null; `stuck_at`; `done_at`; `phone_hash`. The run role has no right on it at all: row security on, no policy, `REVOKE ALL` (`drizzle/0027_deletions_rights.sql`, `test/db-rights.test.ts`). Each step moves the job on in a transaction that names the step it moves from, so two carryings-on never both move it.

### 1. The door (one owner transaction)

The buyer's lock first and their `customers` row `FOR UPDATE` after, in the order every other writer of a customer takes them. No row: `not_found`. A row in any of the ten Buying Pass tables: `refused`, and nothing changes. Otherwise, in that one transaction:

- `customers.closing_at` is set. The run role may read it (it reads every column of its own buyer's row, and the outbox's claim, in the buyer's scope, needs it) and never write it.
- The `deletions` row is stored, with `phone_hash` the vault's keyed hash of the number in `customer_identities` (purpose `ambaron deleted number`).
- Every web session is ended and every sign-in link removed (`endEverySession` in `src/account/service.ts`; the links first, so a tap being redeemed at that moment has its session ended too).
- Every unfinished event (received, failed, processing) is set to `dropped` with `CLOSING_NOT_RUN`. That is the runner's own mechanism: a run that holds one finds its claim gone at its next transaction (`renewClaim`, `src/db/scope.ts`) and writes nothing more. No give-up apology is written (only the runner's give-up writes one), and neither `requeueStale` nor the pool's poll reads a dropped event.
- Every approved action is failed with `CLOSING_NOT_SENT`, with no notice. One being sent is left to its own outcome. Every approval link that could still be used is expired.

From that commit, each part asks `src/deletion/closing.ts` in the step it decides in:

| Part                                                          | What it does for a closing buyer                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The router (`ingest`)                                         | After the arrival lock, reads the customer `FOR KEY SHARE` (waiting for a door or a rows step that holds the row): a text is turned away as a number's that has not signed up, and claims no code; any other event leaves no row at all. The same for a customer who does not exist. |
| The runner                                                    | Nothing new: its events are dropped and none is stored.                                                                                                                                                                                                                              |
| The scheduled check (`findDue`, `claim`)                      | Finds and claims none of their searches, so no provider call.                                                                                                                                                                                                                        |
| The timer pass (`plan`, `raise`)                              | Plans and raises nothing for them.                                                                                                                                                                                                                                                   |
| The outbox (`dispatch`)                                       | Ends any approved action of theirs unsent with `CLOSING_NOT_SENT`, except the one whose key is their deletion's last text (read as the owner before the claim, since the run role has no right on `deletions`).                                                                      |
| The website (`session`, `sendLink`)                           | No session opens, and a link asked for their number sends nothing, as for a number that is nobody's.                                                                                                                                                                                 |
| Billing (`reconcileDue`, `buyerForChange`, `applyPlanChange`) | The provider is asked nothing about them, and a delivery about their provider customer is answered as one bound to nobody: nothing changes and nothing is stored.                                                                                                                    |

The Buying Pass's reconcile asks nothing about them because they have no pass.

### 2. The payment provider (`step = provider`)

Skipped when the buyer has no provider customer on record. Otherwise, every carrying-on:

1. reads `customerPresence`. `gone`: the step is done. The read fails: the step waits as `provider_unreachable`, and nothing else is asked this time.
2. `present`, and only then: records `provider_asked_at` (the database's clock) in its own committed transaction, only when no request was recorded after this reading began (so two carryings-on at once make one request), then makes the ONE `deleteCustomer` request of this carrying-on. It resolves: done. It throws with a status (a refusal with a reason): the step waits as `provider_key_refused` (401, 403), `provider_rate_limited` (429) or `provider_refused` (anything else). It throws without a status (unknown): the step waits as `provider_outcome_unknown`, and the next carrying-on reads first.

With payments off there is no adapter: a buyer with a provider customer on record waits as `payments_off` (and one bound to another provider as `other_provider`). That cannot happen in a right configuration, and the job never deletes around the provider. The plan row is not changed here; it goes with the rows.

### 3. The last text (`step = last_text`)

None for a buyer whose `unasked_off_at` is set (they said STOP: Linq would refuse it, and our own STOP answer promised no more texts): the step is done with nothing recorded. Otherwise `LAST_TEXT`, recorded once as a `message.send` notice with the key `lastTextKey(deletionId)`, in the manner of the plan-change text, and dispatched at once. Sent, failed, unknown or cancelled: the step is done and the text is never sent again. While another worker holds it as `sending`, the step waits as `last_text_sending`.

### 4. The rows (`step = rows`, one owner transaction)

The buyer's lock and row lock again, and the ten tables checked again (a row there cannot appear with the door closed; if one does, nothing changes and the step waits as `pass_rows` until the hour's fault tells the owner). Then, in the order declared once in `DELETION_ORDER` (`src/deletion/rows.ts`), children first:

`approvals`, `run_steps`, `listing_calls` (kept: `customer_id` and `search_id` set to null), `listings`, `searches` (one statement: a replaced search points at another), `actions`, `runs`, `events`, `messages`, `conversations`, `timers`, `tasks`, `observations`, `customer_cards`, `customer_identities`, `billing_accounts`, `signin_links` and `web_sessions` (by the account service, `removeAccountRows`, the one file that may reach them), and last `customers`, whose delete takes `pass_asks` by its cascade. One other table cascades from `customers`, the Buying Pass's `dealer_news`: each of its rows names a dealer thread, so a buyer who has one is refused at the door (rule on the Buying Pass's tables, below) and the cascade never has a row to take in a deletion as built.

In the same transaction: the `turned_away` row for their number; every `signups` row whose email is the one on their card, compared as `signups` stores it; and any event stored as dropped with no customer whose payload names their id. Then the deletion's own row: `step = done`, `done_at`, `customer_id = null`, `waiting_reason = null`.

A row a late writer adds after this commits cannot exist: every child insert needs the parent. A writer that was waiting on the customers row fails on its foreign key; where that is logged at all (the housekeeping ticker, the worker pool, the website's link request, the HTTP error handler), it is logged as the error's class and code, never its message.

## Carrying on, the hour and the thirty days

`continueAll` is one step of housekeeping (`src/app.ts`), wrapped so a failure logs fixed words and stops nothing, and placed before the owner's faults so a fault it stores is emailed in the same pass. Each unfinished deletion, `CARRIED_PER_PASS` (10) a pass, those waiting for nothing first and then oldest first, is carried on from its step; one that throws is logged (`carryFailedLine`) and the rest go on, so one buyer's waiting never holds up another's (a deletion waiting on the provider cannot fill the pass and keep a fresh one behind it). After each, housekeeping's sign of progress is given for the health check. Then every unfinished deletion asked more than `DELETION_STUCK_MINUTES` ago and not yet marked is marked (`stuck_at`) and `tellOwner(tx, { fault: "deletion_stuck", about: <its id> })` is stored in the same transaction, once. Then every finished deletion's row is deleted thirty days after its `done_at`, its hash with it.

## What is kept, and for how long

- **The `deletions` row:** while the job runs, the buyer's id; once done, only its own id, when it was asked, its step (`done`), when the provider was asked, when the owner was told, when it was done, and the keyed hash of the number. Deleted thirty days after it was done.
- **`listing_calls`:** each call's kind and cost, with the buyer's and search's ids taken off, so the day's spending cap stays whole.
- **`owner_faults`:** a `deletion_stuck` fault names the deletion's id, never the buyer's.
- Nothing else. **Nothing reads the hash yet:** holding a number that deletes and signs up again to the texts it had already used that month is not built.

## What is not deleted, because code cannot

- The payment provider's own records of past payments and of the deleted customer (Stripe's, for tax and disputes).
- Texts as the texting provider and the buyer's phone hold them.
- What the model provider keeps of requests (sent with `store: false`; its own retention is not established here).
- The hosts' backups and logs: the database host's restore history and the server host's logs (ids and fixed words, no buyer's words).

The privacy policy, which is not written yet, is to say the data is gone from the running system at once and from backups and logs within 30 days: the hosts' to hold to, and counsel's to read.

## The ten tables, and who lifts them

`passes`, `dealer_threads`, `dealer_emails`, `dealer_quotes`, `dealer_quote_lines`, `pass_dealers`, `dealer_send_receipts`, `dealer_future_questions`, `dealer_optins`, `dealer_suppression_sources` (`PASS_TABLES` in `src/deletion/door.ts`). They hang off `customers` with no cascade, and a stored quote refuses a delete by every role, so a buyer with a row in any of them is refused at the door with nothing changed. A pilot buyer has none. The Buying Pass stream lifts this before a pass is sold, by a cascade of its own and its own part of the job (ending a live pass by its own rule, the closing notes to dealers, the stored raw mail): then the door lets such a buyer through and `test/deletion-coverage.test.ts` counts those tables as covered by their cascade.

## Words

The words are drafts, the owner's to approve.

| Where                                               | Words                                                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| The last text (`LAST_TEXT`)                         | Your Ambaron data is deleted and your account is closed. Thanks for trying Ambaron.                                      |
| The page, on a refusal (`PASS_REFUSAL_TEXT`)        | We can't delete this account from the website yet because it has a Buying Pass. Nothing was deleted.                     |
| An action ended unsent (`CLOSING_NOT_SENT`, stored) | the buyer's account was being deleted, so it was not sent                                                                |
| An event ended unrun (`CLOSING_NOT_RUN`, stored)    | the buyer's account was being deleted, so it was not run                                                                 |
| The router's answer (`NO_CUSTOMER_REASON`)          | no customer matched this event                                                                                           |
| Log: a step comes to wait (`waitingLine`)           | `deletion <id>: waits at the <step> step: <word>`                                                                        |
| Log: done (`doneLine`)                              | `deletion <id>: done, every row of the buyer's is gone`                                                                  |
| Log: a carrying-on failed (`carryFailedLine`)       | `deletion <id>: could not be carried on, and the next housekeeping carries it on (<class>)`                              |
| Log: housekeeping's step failed (`src/app.ts`)      | `deletion: the step of housekeeping that carries deletions on failed, and the next housekeeping runs it again (<class>)` |

The words for why a step waits (`WAITING_REASONS`): `payments_off`, `other_provider`, `provider_unreachable`, `provider_key_refused`, `provider_rate_limited`, `provider_refused`, `provider_outcome_unknown`, `last_text_sending`, `pass_rows`.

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

The coverage, from the catalogue (`test/deletion-coverage.test.ts`); a buyer with every kind of row gone and the neighbour whole, searched for in every id, text and jsonb column (`test/deletion-rows.test.ts`); the refusal for each of the ten tables (`test/deletion-refusal.test.ts`); the door and each of its consequences, and a run in flight (`test/deletion-door.test.ts`); the provider's step in every case, with the order of the stand-in's calls (`test/deletion-provider.test.ts`); the last text (`test/deletion-last-text.test.ts`); a job stopped after each step, the hour, the thirty days and the pass (`test/deletion-housekeeping.test.ts`); what arrives afterwards, with the log searched (`test/deletion-after.test.ts`); the command (`test/deletions-command.test.ts`); the rights (`test/db-rights.test.ts`, `test/architecture.test.ts`); and on a real server, the door and the rows held open while a text, a timer, a find and a delivery arrive on other connections, and two requests at once (`test/deletion-postgres.test.ts`, skipped without `TEST_DATABASE_URL`). A dealer's email to a thread that no longer exists and a bounce for a deleted email cannot happen for a pilot buyer: the existing tests of an address that is no thread's (`test/dealer-events.test.ts`, `test/dealers-route.test.ts`) and of a report that matches no receipt (`test/dealers-no.test.ts`) cover them.

## Choices made here that Cameron should confirm

- **The words** of the last text and of the refusal.
- **An event naming a customer who does not exist is no longer stored as a dropped event.** It was, before; it would hold a deleted buyer's id after their rows were gone. The router answers it in the same words and stores nothing.
- **A closing buyer is answered by `check` as not found,** since their sessions are ended and no page of theirs can ask.
- **Two carryings-on at once make one provider request** by a rule on the database's clock (a request is recorded only on a reading that began after the last one was recorded). Two servers could each make one if their readings begin after each other's record; Stripe answers the second as a customer it no longer has, which is done.
- **Ten deletions a pass, those waiting for nothing first,** and the hour counted from when the door closed. With more than ten waiting on the provider at once, the eleventh is carried on only when one of the ten finishes (each is still listed and told of after the hour).
- **A buyer who texts after the door, and so has a `turned_away` row, has it removed with their rows;** a text from the number after the rows are gone is answered as any number's and keeps that row, as for anyone.

## What has never been run

The provider's two calls against Stripe; a deletion's last text through Linq; the migrations and `test/deletion-postgres.test.ts` on a real PostgreSQL server (written for it, not run by this piece); anything hosted.

## Known limits

- Nothing reads the keyed hash: a number that deletes and signs up again in the same month starts its month anew.
- A buyer with a Buying Pass row cannot be deleted until the Buying Pass stream's part is merged.
- Whether Stripe refunds or prorates anything of a running month when its customer is deleted is not established.
- The run role can read `customers.closing_at` of its own buyer: a column grant cannot take one column out of a table-wide `SELECT`, and the outbox's claim reads it.
