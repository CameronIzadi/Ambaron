# Architecture

This note explains how one event travels through Ambaron, what each part is responsible for, and what is still a stand-in. It describes the code as it stands on 27 November 2026: the runtime forked from an earlier texting agent, with listings, searches and the scheduled check, alerts and the opt-out, plans and billing, and sign-up by email added. The contracts for each part are the other files in this folder.

## One event, start to finish

1. **Something happens.** A buyer texts, a scheduled check finds cars, a timer comes due, the buyer taps an approval link, the payment provider delivers a change of plan, or a report about the buyer comes in from outside. A provider's webhook, or our own code, hands the router one event. A webhook route checks the provider's signature first (see "Texting through Linq" and `docs/billing.md`).
2. **The router settles who it is from and stores it once** (`src/events/router.ts`). A text from a number that is not a customer's makes one only with a live sign-up code; otherwise, while `SIGNUP_REQUIRED` is on, nothing of it is stored and one fixed text answers it at most once a day (`docs/account.md`). Card numbers, approval links, sign-in links and payment links are removed from incoming text, and each sign-up code is replaced by a fixed marker, before the event is written. The event's type, source and provider id form a key with a unique index, so a repeat delivery is dropped. Every other event names its customer by id, and one that names nobody is dropped.
3. **The router sets the trust level** from the kind of event: `customer` for the buyer's text, `third_party` for a report from outside, `alert` for `search.found`, and `system` for a timer, an approval tap and a change of plan.
4. **The queue says the buyer has work** (`src/workflows/`). Locally this is a loop in the same process. With `QUEUE=inngest` it is Inngest, one job at a time per customer. A job does not choose the event: `Runner.processWaiting` runs the buyer's unfinished events oldest first by the number the database gave each on arrival (`events.arrival`), until none is left, another run holds the oldest, or a run throws. The router stores one buyer's events one at a time, under a lock of its own (`lockArrival`), so the numbers become visible in order. An event that failed is not tried again within ten seconds of its last try, and its tries are counted on the event, so they are three whichever jobs made them.
5. **The runner claims the event** (`src/agent/runner.ts`). One update moves it to `processing` and counts the attempt, so only one worker starts on it.
6. **The runner opens the buyer's scope, with its hold on the event** (`src/db/scope.ts`). From here every database call is a short transaction as the role `ambaron_app` with the buyer's id set. Row security limits each query to the buyer's rows. Each transaction first renews the run's hold on the event and checks that the run still has it. A run that stays quiet for ten minutes can be replaced, and a run that was replaced finds out at its next write and stops.
7. **The kind of event decides what runs.** A tap releases the stored action. A timer goes to the timer handler, a change of plan to billing; neither asks a model. A `search.found` event goes to the alert runner, which checks the event against the stored rows and the limits and may ask `MODEL_ALERTS` once (see "Alerts"). A report from outside is run on `MODEL_OUTSIDE` with only the tools of its trust. The buyer's text is stored and then put to the gates (see "Gates"); a gate may settle it with no model run.
8. **The context is built** (`src/agent/context.ts`): the rules, the recent messages as stored with a line in front of each of the buyer's saying when they sent it, the event's note when there is one, and last one note that code writes with the time and everything known. The README's "What a run gives the model, and in what order" has the detail.
9. **The model proposes.** It is offered only the tools its trust level allows (`toolsFor` in `src/agent/tools.ts`). Each tool call is checked by name and by schema before anything happens; one step first takes out every optional argument the model filled with "nothing" (see "Optional tool arguments"). When the first model's answer asks for a tool that acts, the whole answer is set aside and the same step is asked of the acting model (see "Which model answers").
10. **Code decides** (`src/agent/policy.ts`). A text to the buyer is always allowed, inside the run's caps. A payment, the one action that reaches outside, is always parked until the buyer approves, and only a run the buyer's own message started may propose one. An alert's text is granted only at trust `alert`. Anything else is refused, and the model is told why.
11. **The outbox records, then sends** (`src/actions/outbox.ts`). The action is written with one key. It is claimed with a single update from `approved` to `sending`, sent through the adapter, and marked `sent`, `failed` or `unknown`. A failure before the provider is reached is always `failed`: nothing went out. A provider's error is stripped of links, card numbers and the secrets used in that send before it is stored. A text that names cars is written from their stored rows at this moment, and the step that marks it sent also marks the cars shown or gone and makes a read-back search active.
12. **The run ends.** The model is asked again after each answer that used tools, until an answer uses none, with two exceptions: an answer that was nothing but sent replies, the last marked `finished: true`, and a call to a tool declared to end the run (`endsRun`) that answered ok. If the buyer's own text started the run and nothing was said to them, code sends one fixed line (`DONE_TEXT` or `NOTHING_SAID_TEXT`). Then, for a run the buyer's text started and a text of that event's runs went out, the outbox may share the line's contact card. Nothing stays in memory.

Along the way the runner writes down how the run got to its reply (`src/agent/trace.ts`, table `run_steps`): the context once, exactly as the model is given it, then each answer and what code handed back for each tool call. Nothing is written while the buyer has the use of their conversations switched off (`customers.improvement_off_at`).

## What happened before

Before a payment is recorded, `earlierActions` (`src/agent/tools.ts`) looks at what already exists for the same payee. Two payees are the same when they are the same once cleaned and case-folded (`payeeKey` in `src/agent/policy.ts`).

| What it finds                                                 | What happens                                                                                                                                                                                                                            |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The same step of the same event already recorded an action    | That action is reported. Nothing new is recorded                                                                                                                                                                                        |
| A request from this same event is waiting for the buyer's tap | That request is pointed at. The buyer is not asked twice                                                                                                                                                                                |
| A payment is approved or being sent, however old              | Refused: one is already under way                                                                                                                                                                                                       |
| A try in this same event could not be confirmed               | Refused: it is not tried again                                                                                                                                                                                                          |
| A try could not be confirmed in the last 24 hours             | Allowed only with the buyer's tap. The page says an earlier try may have gone through                                                                                                                                                   |
| An older request is still waiting for the buyer's tap         | The newer request replaces it, and the old link stops working, unless a text carrying the old link may still arrive (it is being sent, or its outcome is unknown and the link has time left): then the buyer is pointed at that request |

All of this, the policy decision and the write happen in one transaction (`propose`), which first takes a lock for the customer (`lockCustomer` in `src/db/queries.ts`). A tap on an approval link takes the same lock.

## When the buyer has to approve

1. The tool records the action as `awaiting_approval`.
2. In one transaction, code stores an approval with a random token and writes down the text that will carry the link. Only the token's hash is kept, with a fingerprint of the action. The page's words are built by code from the stored action (`summaryFor`) and name the amount and the payee. The link is sealed by the vault and stored beside a placeholder.
3. The outbox opens the seal at the moment the text is sent. The link's minutes (`APPROVAL_TTL_MINUTES`, 30) start then and are counted again once the provider has taken the text. If the text clearly failed to send, its link is ended and the request withdrawn unless the buyer holds another live link for it.
4. The buyer opens the page. Code builds it from the stored approval (`src/approvals/page.ts`).
5. The buyer taps. One update marks the approval used, so only one tap can win. The action moves to `approved`, but only if it still matches its fingerprint.
6. The web server hands the router an `approval.granted` event. The runner dispatches the stored action, with no model. If the server dies between the tap and that event, a second tap or the next housekeeping pass releases it.

Today the only action that waits for a tap is a payment from `propose_payment`, offered only with `PAY_ON_BEHALF=stand-in`, and every one then fails in fixed words because no payment provider for the buyer is connected.

## Optional tool arguments

A tool's zod schema is the one statement of its arguments, and `src/agent/arguments.ts` works from the JSON Schema made from it, at both ends.

- **What the model is shown.** OpenAI's Responses API turns a function's schema into strict mode when it can, and in strict mode every property is required. So `OpenAIModel` sends each tool with every argument required and each optional one allowed to be null (`declareForStrictMode`).
- **What comes back.** `executeTool` hands the arguments to `readArguments` before the tool's schema. For an optional argument, null, an empty or blank text and the all-zeros id are taken out, so the tool sees it as absent. A required id that is all zeros is refused in fixed words, and so is one inside a list, such as `send_alert`'s `listing_ids`. Nothing is filled in or replaced.

This came from the first run on the real model (15 November 2026, before the fork), where every optional id was filled with the all-zeros id and each tool took it for a real one. The declaration met the live API on 28 November 2026, in the eval, one live conversation and one alert run: the models sent null for every optional argument.

## Which model answers

Five settings name a model each: `MODEL_TALK` for a run the buyer's text began, `MODEL_ACT` for a step that asks for a tool that acts, `MODEL_OUTSIDE` for a run started by a report from outside, `MODEL_ALERTS` for an alert run, and `MODEL_DEALER` for a run a dealer's email will start: a dealer's email is stored and starts no model run yet. The README's "Which model answers" has the defaults.

The move from the first model to the acting one is made in `runModel` (`src/agent/runner.ts`), inside one run and one claim on the event:

1. The first model answers a step. Code looks at the names of the tools it asked for and asks `toolActs` whether any is marked `acts` in its declaration and offered in this run. Nothing the model wrote is read to decide this.
2. If one is, the answer is written to the trace as a `model_set_aside` step and dropped: none of its calls is run and its text is not sent.
3. The same request goes to the acting model. Its answer is handled as any answer is, and every later step of the run goes to it.
4. The step was counted once. The tokens of both requests are counted, each under its model in `runs.usage.byModel`.

The whole answer is dropped, not just its acting calls, because an answer's calls are written together and its reply may describe the action as done. Today the one tool that acts is `propose_payment`. `test/architecture.test.ts` reads each declaration and fails when the mark and the use of `propose` disagree, and `mustBeActing` makes `propose` refuse a tool that is not marked. Policy does not know which model proposed: `src/agent/policy.ts` and the tool files hold no model name.

A run started by a report from outside, and an alert run, are offered no tool that acts and have no acting model to move to. The alert run's model is chosen from the kind of event, like every other.

## Trust levels

| Started by                                                     | Trust         | Tools offered                                                                                                      |
| -------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------ |
| The buyer's own text                                           | `customer`    | Every tool of that level (`propose_payment` only with `PAY_ON_BEHALF=stand-in`)                                    |
| A report from outside                                          | `third_party` | `reply_to_customer`, `remember_observation`, `create_task`                                                         |
| A check that found cars (`search.found`)                       | `alert`       | `send_alert`, `send_nothing`, and nothing else                                                                     |
| A timer, an approval tap, a change of plan or of a Buying Pass | `system`      | None: no model run, code sends fixed wording or nothing                                                            |
| A dealer's email (`dealer.message`)                            | `dealer`      | None yet: no model run. Code stores the email in its thread, once, and tells the buyer nothing (`docs/dealers.md`) |

A run that reads someone else's words can tell the buyer about them and take notes. It cannot pay or change a search, whatever those words say. An alert run reads a listings provider's data and can send one alert or nothing; the tools of every other level leave `alert` out, and the two alert tools name it alone. This is enforced twice: the tools are not offered, and `executeTool` refuses a tool the run was not offered.

Notes and tasks record which kind of run wrote them, and the next run sees the ones from outside runs under `from_others`. This label is advice to the model, not a gate. An alert run writes no note or task, and the database's checks refuse one.

## The two database roles

- **`ambaron_app`** is the run role. It is set for one transaction at a time, together with `app.customer_id`. Its policies compare each row's `customer_id` to that setting. With the role set and no customer id, a query sees nothing. It may update only named columns: it can move an action along but cannot rewrite what it says, cannot change what an event says or how far it is trusted, cannot edit or delete a message, cannot write the buyer's plan, their switch for unasked texts or their switch for the use of their conversations, cannot rewrite what a search searches for or a car's facts, and cannot write a timer except to note how one ended. Two triggers add what a grant cannot say: a run stores a car only as not yet shown (`listings_stored_unshown`), and a search only as pending, made active only by its own sent read-back (`searches_read_back_first`).
- **The owner role** is the connection's own. Row security does not apply to it. `test/architecture.test.ts` lists the files that may use it: the router, the runner's claim, the outbox's sweeps, the approval lookup by token, the website's account service, the development pages for reading conversations (registered only when `AMBARON_ENV` is `development`), the timer pass, the scheduled check, the listings sweep and the ledger of listings calls, the plan's writes (`src/billing/store.ts`), the Buying Pass's writes (`src/billing/pass-store.ts`) and the opt-out's write (`src/alerts/store.ts`). It is also what changes the buyer's switch for the use of their conversations (`setImprovementUse`).

Every link between two tables is paired with the customer id, so a row cannot point at another customer's row even with the right customer id on it.

## The website

`docs/account.md` is the contract. The routes are in `src/http/account.ts`, the pages are strings from `src/account/pages.ts`, and everything that touches the database is in `src/account/service.ts` and `src/account/signups.ts`, as the owner role, because the run role has no right on `signups`, `signin_links` or `web_sessions`.

- **A sign-in link borrows the approval link's path and nothing of a run.** The service writes the link's hash and an action of kind `signin.link` in one transaction, with a grant from `allowSignInLink`, and the outbox sends it with the sealed link put into fixed wording at send time. The answer to the form does not wait for that work.
- **The buyer's first text.** The router settles who a text is from before it stores anything (`whoTexted`). An unknown number takes a lock on the number, and its text is looked through for a sign-up code. A live code is used up and the customer, their phone identity and their card (with the sign-up's email, marked unverified and never written as an identity) are written in that one transaction. With no live code and `SIGNUP_REQUIRED` on, the transaction writes the number's row in `turned_away` and nothing else, and the router then sends the fixed answer through the messaging adapter. That send goes through no outbox, because an action belongs to a customer and this number is nobody's.
- **The welcome and the card.** Code writes the welcome: the welcome gate (see "Gates") sends a fixed one on the buyer's first text, and what follows depends on that send (`docs/account.md`, rule 19). Sent: the sign-up text alone is answered with the welcome and the card, and any other text goes on to the model. Refused: the model answers the first text. Unknown: the sign-up text alone gets nothing more. Still being sent elsewhere: the try fails and the event is tried again. The runner tells the context builder when a text is the buyer's first and what became of that event's welcome, found by its key: sent or unknown, and the note tells the model not to introduce itself a second time; refused or none, and the note asks it to say who it is. After a run the buyer's text started, `Outbox.shareContactCard` shares the line's card once for a customer, when `CONTACT_CARD` is on, the thread is iMessage with a chat id and a text of ours in it, and a text of that event's own runs went out.
- **Housekeeping** removes sign-ups past their day, old links, ended sessions, and what was kept about a number that was turned away, 30 days after it was last answered.

## Searches and checks

`docs/searches.md` is the contract, and rules 9 and 10 in `AGENTS.md` are the short form. The tools are in `src/searches/tools.ts`, the scheduled check in `src/searches/check.ts`.

- **A search is saved by its read-back.** `save_search` asks the provider once, outside any transaction, then stores the search as `pending`, its first results as `considered` cars and the read-back text in one transaction under the buyer's lock. The step that records the read-back as sent makes the search `active`, and a change makes the search it replaces `replaced` in the same step.
- **The check** runs in housekeeping, after the timer pass. A search just made active gets its first check time and no provider call. A due search is claimed by one update that moves `check_count` on and sets the next time (`nextCheckAt` in `src/searches/schedule.ts`, at the plan's times on the buyer's clock, spread by up to 20 minutes). A search over the plan's limit, or one whose buyer is in quiet hours or at the day's cap, is held there with no provider call. Otherwise the provider is asked, outside any transaction and at most eight requests in ten seconds: one to three pages of the newest cars (listed since the last check less `OVERLAP_MS`, three hours, and never more than `SAVE_LOOK_BACK_MS`, an hour, before the save), the first page without `offset` and later ones with `offset` 45 and 90; then, when there are VINs to recheck (the shown cars and the backlog from earlier checks), one search whose only filter is `vin`, with `sort`, `limit` and `fields`; and up to three price statistics. Then, in one transaction under the buyer's lock, and only if no later pass has claimed the search, the rows are brought up to date (a car the recheck missed has `missing_since` set, and is gone only when a check at least 20 hours later still misses it), every fresh car that is for sale is stored as `considered` with `origin` `check`, and the items of one `search.found` event are worked out: gone cars, price drops, then new cars from the whole backlog, eight at most. `last_checked_at` moves only when the result was kept. The event's id is the search's id and its check count, so a second hand-over is dropped.
- **A check settles nothing it reports.** The alert does (see "Alerts"), so the next check reports again what an alert could not send.

## Alerts

`docs/alerts.md` is the contract, and rule 11 in `AGENTS.md` is the short form. The code is in `src/alerts/`.

- **The runner** (`Alerts` in `src/alerts/runner.ts`) is handed the `search.found` event in the buyer's scope. A retried event whose alert is recorded asks no model and only sends it. Otherwise it checks that the buyer has unasked texts on, the search is theirs and active, at least one item still stands against its stored row, and an unasked text may go now. If not, no model is asked and no row changes. If so, it writes the event's note (`alertNote`) and starts one run of the alerts model, which asks it at most twice, at trust `alert`, with the standing items in the run's context (`ToolContext.alert`), never in an argument.
- **The tools** (`src/alerts/tools.ts`). `send_alert` checks its ids against the event's items, checks the limits again under the buyer's lock (the outbox checks the opt-out and quiet hours once more when it claims the text for sending), cleans or replaces the message, records one `message.send` keyed from the event (`alertTextKey`) with a grant from `allowAlert`, and settles the items it left out. `send_nothing` settles every item, unless alerts were turned off or the search is no longer active, when it settles nothing. Either ends the run once it answers ok.
- **Settling** (`src/alerts/rows.ts`). A car the text carries becomes `shown`, a drop's `shown_price` moves to the price, and a gone car becomes `gone`, in the step that records the text as sent. A car left out is `passed`, a left-out drop moves its `shown_price`, and a left-out gone car becomes `gone`. A held alert, a failed send, an unknown one and a run with no answer settle nothing.
- **The opt-out** is a gate (`src/alerts/opt-out.ts`): see "Gates".

## Listings and photos

`docs/listings.md` is the contract, and rule 8 in `AGENTS.md` is the short form. The code is in `src/listings/`.

- **The desk** (`ListingDesk`) is the one caller of the provider. It reads only the named fields, cleans each, drops a row with no id, VIN, year, make or model, and chooses the photo: the first of the car's first five photo addresses that passes the address checks and holds no stock marker, and only when the car has at least `PHOTOS_MIN_FOR_REAL` photos. Every call's cost goes to `listing_calls`, and the desk refuses calls once the day's total (UTC) reaches `LISTINGS_DAILY_BUDGET_CENTS`.
- **Stored cars** (`src/listings/store.ts`) are one row for a car in one buyer's search. A text names cars by row id, and the outbox resolves each row and writes its card (`src/listings/wording.ts`) when it sends, photo first and then the words. A text with cars is never the first text of the buyer's thread.
- **Their end.** `src/listings/sweep.ts` deletes, in housekeeping, a considered car 7 days after it was last seen, a shown one 45 days after, and every car of an ended search 14 days after it ended.
- **The adapters.** `VisorListings` (`src/listings/visor.ts`) met Visor's live API on 28 November 2026, in part: listing searches, the check's two searches and price statistics, and no later page or error answer (`docs/listings.md`, "What has met the live service"). `FakeListings` holds made-up cars around one ZIP code and is refused in production.

## Plans and the meter

`docs/billing.md` is the contract, and rule 12 in `AGENTS.md` is the short form. The code is in `src/billing/`.

- **The plan** is `customers.plan`, written only by `applyPlanChange` in `src/billing/store.ts` as the owner role, when a `billing.changed` event is handled. That event comes only from `POST /webhooks/stripe`, after the signature check (`verifyStripeSignature` and `readStripeEvent` in `src/billing/stripe.ts`). The buyer it is about is found from the stored binding of the provider's customer id to a buyer (`billing_accounts`) and from nothing in the event. Our own code writes that binding, in one place, before any checkout link is made (`Billing.providerCustomerFor`). The plan follows the provider's present state, asked for when the event is handled, never the event's own fields; when the provider cannot be asked the plan stays as it is, and a housekeeping pass (`Billing.reconcile`, the last step of housekeeping) asks again every 15 minutes until it answers. Each ask takes the next `lookup_seq` on the account and only the latest ask's answer is applied; an ask is owed (`reconcile_due_at`) from the moment the webhook matches a delivery to a buyer until an answer is applied.
- **Entitlements** come from `entitlementsFor`: active searches, check times and texts a month, each a setting.
- **The meter** (`textsRunSince` in `src/billing/meter.ts`) counts stored runs of trust `customer` in the buyer's calendar month on their clock, one per event, in the month of its first try. Nothing else is counted.
- **Plan links.** `upgrade_to_plus` and `manage_plan` ask the provider for a checkout or portal address, which is sealed at once (`Billing.sealedCheckout`, `Billing.sealedPortal`) and opened by the outbox at send time. A pasted payment link is removed from an incoming text.

## The Buying Pass

`docs/pass.md` is the contract, and rule 16 in `AGENTS.md` is the short form. A pass is a row of `passes`, written only by `src/billing/pass-store.ts` as the owner role. `start_buying_pass` makes a one-time checkout for the buyer's bound provider customer and stores the pass as offered with the text that carries the sealed link, in one transaction. A verified delivery about a checkout a stored pass names raises `pass.changed` (trust `system`, no model run) in place of `billing.changed`, and the pass follows the provider's present state of that checkout by the latest-ask rule of a plan, with housekeeping asking again (`Passes.reconcile`, beside `Billing.reconcile`). `readBuyerPass` is the one place that says whether a buyer has a live pass, read with the database's own clock, for `entitlementsFor`.

## Gates

A gate (`src/agent/gates.ts`) is code that may settle a buyer's text before any model is asked. The runner asks each in turn after the message is stored and before the context is built. The first that answers `handled` ends the event normally: no model, no never-silent line, and no contact card from the runner (the welcome gate shares one itself). Three are wired in `src/app.ts`, in this order:

1. **The opt-out gate** (`optOutGate`): a whole message `stop`, `stop all`, `stopall`, `unsubscribe`, `cancel`, `end` or `quit` turns unasked texts off, and `start` or `unstop` turns them back on, with one fixed text, in one owner-role transaction (`setUnaskedTexts` in `src/alerts/store.ts`). It comes first so that a buyer can always stop, and a first text that is an opt-out word gets no welcome.
2. **The welcome gate** (`welcomeGate` in `src/account/welcome.ts`): under the buyer's lock, on the buyer's first text to Ambaron (their earliest incoming message, on any channel, or an event whose welcome is already on record) it records and sends code's fixed welcome, keyed from the event's id, and answers from the welcome's stored outcome. Sent: the sign-up text alone, with its code replaced by the fixed marker, is handled with the contact card; any other text goes on to the model. Refused: it goes on to the model, which answers the first text itself. Unknown: the sign-up text alone is handled with nothing more; any other goes on. Still being sent by another worker: the try fails and the event is tried again. It comes before the allowance so that the buyer's first thread opens with Ambaron's own text, and a car or a link may follow at once (`docs/account.md`, rule 19). The test harness leaves it out unless a test asks (`welcome: true`), as it does the never-silent line.
3. **The allowance gate** (`allowanceGate` in `src/billing/allowance.ts`): before the allowance it goes on; from the allowance through the grace it goes on, adding one notice with the Plus link once a month for a free buyer; past the grace it handles the text alone, acting on a registered whole-message command (`plus`, `upgrade`, `cancel plus` and `manage plan` from billing, the last two sending any buyer with a provider customer on record the page that cancels, and `pause`, `resume`, `end my search` from `src/searches/commands.ts`) and otherwise sending one fixed line at most once in 24 hours.

A gate is asked again when its event is retried, so it works its answer out from the stored message and rows its own action does not flip, and keys every text it records from the event's id.

## Crash windows, and what covers each

Housekeeping (`housekeeping` in `src/app.ts`) runs every minute: the timer pass, the check of searches, `Outbox.sweepStuck`, `Outbox.sweepApproved`, `Router.requeueStale`, and then the sweeps of sign-ups, turned-away numbers and stored cars.

| If the process dies                                                  | What is left                                                          | What recovers it                                                                                                                                    |
| -------------------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| After storing an event, before queueing it                           | An event in `received`                                                | `Router.requeueStale` queues it again after 5 minutes                                                                                               |
| During a run                                                         | An event in `processing`                                              | The same, once the run's hold has not been renewed for 10 minutes. Every action keeps its key, so the second run finds the first record             |
| When a run fails                                                     | An event in `failed`                                                  | The queue's retry, or `requeueStale`. After three attempts the event is dropped, with a fixed text written in the same transaction when one is owed |
| After claiming an action, before the provider answered               | An action in `sending`                                                | `Outbox.sweepStuck` marks it `unknown` after 10 minutes. It is not sent again                                                                       |
| After marking an outcome                                             | The notice to the buyer, written in the same transaction, `approved`  | `Outbox.sweepApproved` sends it                                                                                                                     |
| After writing a text (a reply, a read-back, an alert, a gate's text) | The text in `approved`                                                | The event's next try finds it by its key and sends it, or `sweepApproved` does after 2 minutes                                                      |
| After the buyer's tap, before the release was queued                 | An action in `approved`                                               | A second tap, or `sweepApproved`                                                                                                                    |
| For hours, with an approved action never sent                        | An action in `approved` for more than 6 hours                         | `Outbox.dispatch` refuses it whoever tries. It is marked `failed`                                                                                   |
| After a check was claimed, before its outcome was written            | A search whose count and next time moved, `last_checked_at` unchanged | The next check, at its time, asks from where the last one stopped. Nothing is owed                                                                  |
| After a check wrote its rows, before its event was handed over       | New cars stored as `considered`, no event                             | The next check offers them again as cars carried over from an earlier check. A hand-over that throws is logged in fixed words                       |
| After a timer was handed over, before it was marked raised           | A stored event, and a timer still due                                 | The next pass hands it over again. The router drops the duplicate, since the event's id is the timer's own                                          |

## What is a stand-in

| Part                 | Now                                                                                        | Later                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Texting              | `FakeMessaging` records what it was asked to send. With the Linq settings, `LinqMessaging` | Linq. Met the live service in part, before the fork and on 28 November 2026                                  |
| Model                | `ScriptedModel` in tests, `DemoModel` locally                                              | `OpenAIModel`. Met the live API before the fork and on 28 November 2026                                      |
| Listings             | `FakeListings`, made-up cars around ZIP 33101                                              | `VisorListings`. Met the live service in part on 28 November 2026                                            |
| Payments             | `FakePayments`, made-up checkout addresses and signed deliveries                           | `StripePayments`. Met Stripe in test mode in part on 29 November 2026, not in live mode                      |
| Queue                | `InlineQueue`                                                                              | Inngest. Run on its local dev server, not on its cloud                                                       |
| Database             | PGlite, in process                                                                         | A hosted Postgres. A local PostgreSQL 18.7 server ran the migrations and the whole suite on 29 November 2026 |
| Paying for the buyer | `propose_payment` with `PAY_ON_BEHALF=stand-in`: every payment fails in fixed words        | Not decided                                                                                                  |

## Texting through Linq

`src/channels/linq.ts` holds three things, written from Linq's published Partner API v3 documentation.

**Sending** (`LinqMessaging`). One request to `POST /v3/chats` with our line as `from`, the buyer's number as the one entry in `to`, the text as a `text` part (or the message's ordered parts, for a text that carries cars), and the action's key as `message.idempotency_key`. The adapter never retries an unknown outcome and stops waiting after 55 seconds for the whole send, inside the outbox's 60. Its one second request: when Linq refused a text that had a picture with a code of `PICTURE_REFUSALS` (1004, 1005, 5004 to 5007), the text's words alone go once more under the key with `:without-pictures`, but only when the words alone pass the same checks as the first request and the deadline taken when the send started has not passed. The action is `sent` with a note of the refusal only when Linq took that second request; a refusal of it is `failed`, any other answer `unknown`, and with no second request the first refusal stands as `failed` (`AGENTS.md`, rule 3). The table below is for each request.

| What comes back                                                                                                     | Recorded as | Why                                                                                          |
| ------------------------------------------------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------- |
| A 2xx with a message id that is a UUID and is not our own key echoed back, and no error beside it                   | `sent`      | Linq accepted it                                                                             |
| A status and Linq code that Linq documents together as a refusal (the table `REFUSALS`), in Linq's whole error body | `failed`    | Linq itself refused, before anything was queued                                              |
| A 4xx with a pair not in the table, or a body that is missing, incomplete or contradicts its status                 | `unknown`   | It is not clear who answered, or what happened                                               |
| HTTP 404 or 409                                                                                                     | `unknown`   | A 404 can be a reused key whose message was deleted. A 409 can be a chat still being created |
| Any 5xx, a redirect, no answer in time, a broken connection                                                         | `unknown`   | The request may have gone through                                                            |
| A 2xx whose message id is missing, is not a UUID or is our own key, or that carries an error as well                | `unknown`   | It probably went out and cannot be matched or trusted                                        |
| Any other status whose body names a message id, a complete refusal included                                         | `unknown`   | The message it names may be queued, so it is never taken for a refusal                       |
| A check that fails before the request (no text, too long, a bad number or address)                                  | `failed`    | Nothing was offered to Linq                                                                  |

**Checking a delivery** (`verifyLinqSignature`). Linq signs by the Standard Webhooks scheme: HMAC-SHA256 over the `webhook-id` header, a dot, the `webhook-timestamp` header, a dot and the body's bytes as received. The check needs all three headers, a timestamp within five minutes of our clock either way, and one `v1,` entry that equals the digest under a constant-time comparison.

**Reading a delivery** (`readLinqEvent`). Only `message.received` in the `2026-02-03` layout becomes an event, and only when the payload says it is an inbound message, from a phone number, in a thread that is not a group, to our own line. A message that would become an event and leaves out whether it is a group or which line it was sent to is answered with an error and not taken in. The event's `externalId` is Linq's id for the message. A `message.failed` delivery is recorded beside the text it names (`Outbox.markUndelivered`).

The route (`POST /webhooks/linq` in `src/http/app.ts`) refuses a body over 1 MB, checks the signature, parses the JSON, reads the event and calls the router, in that order. A request that fails the signature check gets one fixed 401 and reaches nothing. A failure in any handler is logged as the method, the route's pattern and the error's class, never the error's words or the path as requested. `/dev/text` is registered only while texting is the stand-in.

## The queue on Inngest

`src/workflows/inngest.ts` declares two functions: `process-event`, with a concurrency limit of one per `customerId` and two retries, and `housekeeping`, on a cron each minute. Whether the SDK talks to a local dev server or to Inngest's cloud is set from `AMBARON_ENV`. Production refuses to start if `INNGEST_DEV`, `INNGEST_BASE_URL`, `INNGEST_API_BASE_URL` or `INNGEST_EVENT_API_BASE_URL` is set, unsigned registration is switched off, and a run that throws is reported to Inngest as one fixed sentence.

It was run on the local dev server on 14 November 2026: one run per event, one customer's runs never overlapped, a failing run was tried three times and then given up on, and the cron fired each minute. Inngest did not keep order within a customer, which is why the runner keeps it now; that has run in tests and not on the dev server.

## Choices made here that someone should confirm

- **A send is called failed only on a refusal Linq documents.** Everything else is unknown and not sent again.
- **A webhook timestamp from the future is refused by the same five minutes** as one from the past.
- **A message Linq recovered late is acted on only if it was sent in the last 15 minutes.**
- **A `message.received` that cannot be read is answered with a 500,** so that Linq retries. Linq's own advice is to answer 200 quickly.
- **Only a model response with status `completed` is acted on,** and only if every tool call and message in it is well formed.
- **One model call may produce at most 8,000 tokens by default,** reasoning included (`MODEL_MAX_OUTPUT_TOKENS`). The figure bounds what a call can cost and is a judgment, not a measurement.
- **Effort is `medium` for all five models.** An effort the model's page does not list is refused at start.
- **Which model answers:** a run moves only when the two models' names differ; the tokens of an answer that was set aside are counted, under the first model; a failed run's row keeps the model it started on.
- **TypeScript on Node 20.** Vitest 4 was chosen over 5, and the OpenAI client uses plain `fetch` instead of the SDK, because both newer packages need Node 22. The Stripe adapter uses plain `fetch` in the same way.
- **A third-party run may still text the buyer.** It can send to the buyer and to nobody else.
- **Card numbers, approval links, sign-in links, payment links and sign-up codes are taken out of incoming text before it is stored.** That, and what the Linq reader does to a text that cannot be stored as it came, are the exceptions to keeping every message as it arrived.
- **A repeat after an unconfirmed payment needs the buyer's tap for 24 hours,** counted from when the outcome became unknown.
- **An approved action that has waited six hours without being sent is not sent.**
- **Per run:** at most 3 texts to the buyer, approval texts included, 2 approval links, 12 tool calls by the model and 6 model turns. The context holds 30 to 39 messages, 30 tasks, 10 notes, 10 searches and 24 cars shown in the last two weeks.
- **An event is tried three times,** then dropped, with a fixed text to the buyer only when it was their message or a report from outside.
- **A run that writes nothing for ten minutes can be replaced. A provider gets 60 seconds to answer.**
- **A provider's report that a text did not arrive is kept in a column of its own** (`actions.undelivered_at`), not as a new status: the action went out once and its record says so. Nothing is sent when the report arrives.
- **The trace keeps the context of every run in full,** up to 200,000 characters of JSON for that step and 20,000 for any other, and has no limit of age.
- **The use of the buyer's conversations to improve Ambaron is on by default,** and is switched off on the website, not in the chat. While it is off only the trace stops.
- **The development pages for reading conversations have no sign-in.** They are registered only when `AMBARON_ENV` is `development`, where the server listens on localhost.
- **The buyer's first text creates their account,** with the number treated as verified because the provider delivered from it.
- **The choices behind each part** are listed at the end of its contract: `docs/listings.md`, `docs/searches.md`, `docs/alerts.md`, `docs/billing.md`, `docs/account.md` and `docs/timers.md`.
