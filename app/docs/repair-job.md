# The one-off repair job

Step 4 of the restructure (2026-12-08). Someone who has checked a repair estimate with the free check (`docs/check.md`) can pay once for Ambaron to get other shops to quote the same job, with a savings guarantee: when no shop quotes less than the estimate, the fee is refunded in full by code, with nothing to claim. AGENTS.md rule 26 is this contract's rule.

Nothing of it has met a live service. Stripe's checkout, its refunds and its deliveries about a job's payment have run only against the stand-in (`FakePayments`) and against a `fetch` of the tests' own. The shops side is a stand-in that calls nobody (`StandInRepairJobWork`). No email of a job has reached a real person.

The research behind it is in the step's notes (`repair-job.md` in the research folder of the session that built it), read 2026-12-08: Stripe's pages on Checkout, fulfilment, refunds and disputes; the guarantees of Billshark, Rocket Money, CarAdvise, RepairPal, CarEdge and Jerry; and Uber's and a retailer's rule on deleting an account with money open.

## What it is

- **The offer.** `POST /check/r/:id/quotes` ("Get me other quotes") on a repair estimate's result answers with a redirect to `/repair-jobs/offer/:checkId` while `REPAIR_JOB` is on; with it off, or for a dealer quote, the earlier page is unchanged. The offer shows what the job does, the job as code read it (vehicle, the estimate's lines in plain words, its total), the price, the guarantee in one sentence, and the way in: a signed-in customer types their ZIP code and, if they know it, the mileage; a visitor is sent to sign up or sign in first and comes back to the page.
- **The job needs an account.** It is bound to one stored Stripe customer (`Billing.providerCustomerFor`, rule 12), its emails go to the address the web account proved, and the approval of the calls is the account's. Jerry's "Get repair quotes" leads to sign-up the same way.
- **What a job keeps.** When it is made, code copies from the stored check's reading onto the job's row: the vehicle's year, make and model, the estimate's lines in plain words, its total and the state (`src/repair-jobs/facts.ts`); and from the customer, the ZIP code and the mileage. A check is deleted after `CHECK_KEEP_DAYS`; the job does not need it after it is made. Nothing of a person and not the business's name is copied, as the check's own rules hold. An estimate whose total could not be read cannot start a job (`noTotalPage`): there is nothing for a quote to beat.
- **The payment.** One Stripe Checkout Session in `mode=payment`, card only, for `STRIPE_PRICE_REPAIR_JOB`, for the customer's bound Stripe customer, with the job's id in its metadata, under an idempotency key made from the job (`createRepairJobCheckout` in `src/billing/stripe.ts`). Stripe's answer is checked before its link is used: the bound customer's, a one-time payment, in usd, for exactly `REPAIR_JOB_PRICE_CENTS`; a checkout that fails the check is expired at Stripe and nothing is stored. The job is stored as `offered` with the session's id in the same step. A customer holds one offered job at a time (a unique index): a new offer expires the earlier checkout at Stripe first, and makes nothing when it cannot be read or expired. The link is shown on a page of ours with one button ("Continue to payment"), never as a redirect from the form: the private pages' `form-action 'self'` stops a browser following a form's redirect to another site.
- **Paid only from Stripe's fresh answer.** A job becomes `paid` only when Stripe's answer about its stored session, asked for then, says paid, applied under rule 12's latest-ask rule for the job (`lookup_seq`, `reconcile_due_at`, `claimJobLookup`). Three things prompt the ask: a verified delivery found by the session's or the payment's id alone (`RepairJobs.prompt`, after the pass's in the webhook, `src/http/app.ts`), the customer's own load of the job's page (Stripe's fulfilment guide: fulfil from the landing page as well as the webhook, idempotently), and housekeeping, which asks for every job due. A delivery's own word is never applied.
- **The work.** Once paid, housekeeping hands the job to the shops side once (`RepairJobWork.start`, claimed by the row's `shops_asked_at`), which answers with the shops it found. The job's page lists them, each with its number, what the call is for and what is shared, and one button, "Call these shops", which hands the approval to the shops side (`RepairJobWork.approve`) and makes the job `working`. A customer with texting approves on the same page: no text approves a job in this build. For each call the shops side calls `RepairJobs.recordJobOutcome` with the call's own id and its outcome (`ShopCallOutcome`'s shape in `src/shops/caller.ts`), and `callsDone` when it will make no more. An outcome is stored once for its call's id and never changed; one for a shop the job did not list, for a job not working, or after the job's days, is not taken.
- **Its end.** A working job is settled when the shops side says it is done, or when `REPAIR_JOB_DAYS` have passed since it was paid, whichever is first (`settleJob`, from housekeeping too). The best quote is the lowest quote with an amount from a shop on the job. A saving is that quote below the estimate's total by at least `REPAIR_JOB_SAVING_MIN_CENTS`: the job ends `saving_found` and the fee is kept. Anything else ends it `no_saving`, refunded in full. Other ends: `cancelled` by the customer before the approval (refunded in full), `not_started` when the shops side found no shop or failed (a failure on our side, refunded in full), `checkout_expired` (never paid), `refunded_at_provider` (refunded in full by hand in Stripe) and `disputed`.

## The guarantee's words

On the offer: "If no shop quotes less than your estimate's $450, you get the $15 back, in full and automatically." On the job's page while it works: "If no shop quotes less than $450 by December 15, your payment is refunded in full." The date is the job's end in the time zone of its ZIP code (`timezoneOfZip`), New York's when the code holds none. The shape is the bill negotiators' ("We guarantee savings, or you don't pay a fee": Billshark; Rocket Money: "If the negotiation isn't successful, you owe no fee"), with the fee paid up front as CarEdge's buying agent takes it, since Ambaron sets no shop's price and can only refund its own fee. Code decides from stored rows only: the customer's word is never taken, a quote need not be booked, and no model reads or decides any of it.

## The refund

A refund is an action of kind `refund.repair_job`, recorded only by the owner with the grant `allowRepairJobRefund` makes (`isRepairJobRefundGrant`), naming the job and nothing more; one live a job, and its states move forward only (`actions_repair_job_refund_owner`, `drizzle/0093`). It leaves through the outbox, which hands it to `RepairJobRefunder` (`src/repair-jobs/refunds.ts`), the pass's pattern written again and none of the pass's code changed:

1. The payment's present state and its refunds are read fresh. Only a payment that is paid, not disputed, captured for exactly the stored amount and with no refund at all is refunded by code; anything else sends nothing and the job is asked about at once.
2. The door (`refundDoor`), under the customer's lock: the refund is still owed (or, for the one replay, requested and not replayed) and the send is still this worker's claim.
3. One request for the stored amount (the whole fee), under one key made from the job (`jobRefundProviderKey`), with the job's id in its metadata.

An unknown outcome is found out by reading Stripe's refunds of the payment: ours by its stored id, else by the job's id in metadata, exactly one. The same keyed request is sent again at most once, only from a read at least ten minutes after the first request that shows no refund at all, and only while the first request is younger than 24 hours less `REPAIR_JOB_REFUND_REPLAY_MARGIN_MINUTES`. There are no attempts. A refund is settled only by Stripe's record: `gone_through` when it succeeded or the payment is refunded in full. A refusal is never sent again and is handled for its reason. Whatever code cannot settle (`refused`, `refund_failed`, `requires_action`, `ambiguous_refunds`, `found_other_refunds`, `not_sent`, `disputed`, `unknown_after_a_day`, `unknown_after_replay`) is `needs_owner`, with the owner's fault `repair_job_refund_needs_owner` (`docs/owner.md`). A dispute ends a job `disputed` and raises `repair_job_disputed`; Stripe allows no refund outside the dispute while it is open. A refund in full made by hand in Stripe ends a running job `refunded_at_provider`. A refund outbox action never raises the dealer email's or the pass's failure notices.

## The emails

Each change the customer should hear of is one email, code's fixed words from the stored job, through the outbox's `mail.send` with kind `repair_job` (`src/alerts/mail.ts`), to the address the web account proved, recorded in the transaction that makes the change and keyed from the job and the event, so never twice: `paid`, `saving_found`, `no_saving`, `cancelled`, `not_started`, `refunded_at_provider`. A dispute and an expired checkout send none. Each email carries a button to the job's page, the one-click stop headers and the postal address, as the alerts' emails do.

## The pages

Every page is private (`PRIVATE_CSP`, no script, `no-store`), built with `sitePage` and the check's stylesheet with the job's block (`site/css/check.css`): the offer at `/repair-jobs/offer/:checkId`, the page with Stripe's link, and the job's page at `/repair-jobs/:id` with its forms `/pay`, `/approve` and `/cancel`. The customer is the session's alone; another customer's job reads as not theirs (404). Every form carries the session's form token, and a form without it is refused (403); a form with no session goes to `/signin`. Routes: `src/http/repair-jobs.ts`; pages: `src/repair-jobs/pages.ts`; words: `src/repair-jobs/wording.ts`.

## Deletion

While a customer has a job that is paid or working, or whose refund is owed, requested or waiting for the owner (`hasOpenJob`, `src/repair-jobs/open.ts`), the deletion's door refuses them with `has_repair_job` and the account page says "We can't delete this account yet because a repair job on it is still running or being refunded. Nothing was deleted." That is the door's rule for a Buying Pass's buyer, and Uber's ("You won't be able to delete your Uber account if you have an outstanding payment"). Cancelling and refunding at the door was not chosen: a refund's outcome can be unknown for minutes, and a deleted customer could not be told what became of it. An offered job does not hold deletion. `repair_jobs` and `repair_job_outcomes` cascade from `customers` and are in `DELETION_ORDER`.

## The database

`drizzle/0092_repair_jobs.sql` makes `repair_jobs` and `repair_job_outcomes`; `drizzle/0093_repair_job_rights.sql` holds them. The run role may read a job's descriptive columns and its outcomes in its own scope, never the provider's ids, amounts or refund columns, and writes neither table. CHECKs hold a job's values to its status, end and refund (a paid job has a payment; a refund state only for an end that refunds); the trigger `repair_jobs_keep` moves a job's status only forward, keeps an ended job as it ended, a paid job's payment, its checkout, a settled refund, and its copied facts and price unchanged; `repair_job_outcomes_keep` keeps an outcome unchanged. `actions_kind_check` is redefined there to add `refund.repair_job`.

## Settings

`REPAIR_JOB` (`off`, `stand-in`, `on`; off unless set; production refuses the stand-in; needs `CHECK` on and payments connected), `STRIPE_PRICE_REPAIR_JOB` (with `PAYMENTS=stripe` only, and a price of its own), `REPAIR_JOB_PRICE_CENTS` (1500), `REPAIR_JOB_DAYS` (7), `REPAIR_JOB_SAVING_MIN_CENTS` (100), `REPAIR_JOB_REFUND_REPLAY_MARGIN_MINUTES` (60). `REPAIR_JOB=on` with no shops side handed to the app refuses to start (`repairJobsFrom` in `src/app.ts`) until the lead wires `RepairJobWork` to the shops service.

## What has not met a live service

Stripe (checkout, its answer, refunds, the refunds list, deliveries about a job), Amazon SES for the emails, the shops side, and any hosted database. The tests run on PGlite; `npm run test:postgres` has not been run on this piece.

## Known limits

- An offered checkout can still be paid after the deletion's door has closed. The provider step then waits on the customer's Stripe customer as it does for a pass, and the owner's `deletion_stuck` fault tells him.
- A visitor sent to sign in from the offer is not brought back to it by itself: they open the result's link again. The sign-in pages take no return address in this build.
- A job's emails go as alert emails do, so a customer who stopped the alert emails with the one-click stop gets none of a job's either; the job's page still shows everything.
- A refund cancelled by hand in Stripe (`stopped`) is shown on the job's page with the sentence for a refund that needs one more step.
- When the shops side throws at the start the job ends `not_started` and is refunded; it is not handed to the shops side again.
- A refund in part made by hand in Stripe does not end the job and is not counted; only a refund in full is followed.
- The guarantee's date is worded in the time zone of the job's ZIP code, not the customer's own.
- `npm run test:postgres` was not run for this piece (the brief's rule); the lead runs it at the merge.

## Choices made here that Cameron should confirm

- The price, $15 (`REPAIR_JOB_PRICE_CENTS`), the top of the brief's $12 to $15. Nothing found prices a flat fee for getting shops to quote one repair: Jerry gets quotes free, and bill negotiators take 35 to 60% of a year's savings.
- How long a job runs, 7 days (`REPAIR_JOB_DAYS`). No comparable page states how long a quote request stays open.
- What counts as a saving: any quote at least $1 below the estimate keeps the fee (`REPAIR_JOB_SAVING_MIN_CENTS`), so a saving smaller than the fee keeps it. Setting it to the price would refund every job that saves less than it cost.
- The fee is charged up front and refunded, not charged on success: a success fee would need a saved card and a charge without the customer present.
- A job can be cancelled for a full refund until its calls are approved, not after: the pass's own rule carried over.
- A customer with an open job cannot delete their account until it is settled.
- The guarantee's sentence and every other new sentence, listed in the step's wording file.
