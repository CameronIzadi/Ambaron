# The Buying Pass and its payment: the contract

How a buyer buys a Buying Pass, how the pass is stored, and how it follows the payment provider. The code is in `src/billing/`: `pass-store.ts` (the owner role's reads and writes), `pass-service.ts` (asking the provider and applying its answer), `pass-tools.ts` (the tool), `pass-wording.ts` (the fixed texts) and `pass-florida.ts` (who may buy). The table is in `src/db/schema/pass.ts`. **None of the pass's calls to Stripe has met Stripe.** They were written from Stripe's API reference as read on 2026-11-29 and run only against the tests' own fetch and the stand-in.

This is the first piece of the pass. Its end at 90 days or at a purchase, refunds and disputes are the next piece's: the columns and the words for them are laid, and none of their behaviour is built. Nothing here contacts a dealer: the dealer channel is built in later pieces.

## What the pass is

Cameron's decisions of 2026-11-29 (the root `CLAUDE.md`), which this code follows:

- $199 once, paid through Stripe Checkout when the buyer asks Ambaron to contact dealers. Any buyer may buy one, on Free or Plus. It is not a fee on a car bought.
- Valid 90 days from when it becomes live, or until the buyer buys a car, whichever is first.
- Sold only to a buyer whose stored ZIP code is in Florida, decided by code from stored data.
- The checkout takes a promotion code by Stripe's own means, and the code a pass was bought with is stored on the pass. No payout, no balance and no text promises a referrer anything.
- There is no refund guarantee. No text promises a refund, a saving, a number of quotes or how fast dealers answer.
- The buyer pays the dealer directly. Ambaron never handles the car's money.

## Rules

1. **A pass is a stored row that only owner-role code writes.** `passes` holds one row for each checkout Ambaron made for a pass, `offered` until the provider says it was paid, then `live`, or `ended` with a reason. The run role may read only the columns that say what the pass is (`id`, `customer_id`, `status`, `end_reason`, `starts_at`, `ends_at`, `ended_at`), under row security, and may write nothing: it cannot read the provider's ids, the promotion code or the amount (`drizzle/0009_pass_rights.sql`). Every write is in `src/billing/pass-store.ts`. At most one live pass and one open checkout a buyer: code holds both under the buyer's lock, and partial unique indexes are the backstop.
2. **A pass changes only from what the provider says when asked, and the latest ask wins.** The rule of a plan (`docs/billing.md`, rule 12), per pass, kept by `passes.lookup_seq` and `passes.reconcile_due_at`:
   - **A delivery marks the pass owed.** A verified delivery about a checkout a stored pass names moves that pass's `lookup_seq` on and sets `reconcile_due_at` to five minutes from now unless it is set earlier, under the buyer's lock, before its event is handed to the router.
   - **Starting an ask** moves `lookup_seq` on under the buyer's lock and makes sure an ask is owed (`startPassLookup`). **Then the provider is asked**, outside any transaction, about that one checkout (`presentPass`).
   - **Applying an answer** (`applyPassAnswer`) is one owner-role transaction under the buyer's lock, only while `lookup_seq` is still the ask's and the row still names the checkout asked about. `paid` makes an offered pass live: `bought_at` and `starts_at` are the database's own `now()` in that transaction, `ends_at` is `PASS_DAYS` later, the payment's id, the amount Stripe says was paid and the promotion code (cleaned and capped with `cleanLabel`) are stored, and the confirmation is recorded in the same transaction, keyed from the pass's id (`passLiveKey`), so it is written once whatever path applied it. `expired` ends an offered pass with the reason `checkout_expired` and sends nothing. `open` and `processing` change nothing but when to ask again: a day and an hour later. A live pass told `paid` again changes nothing.
   - **A failed ask changes nothing.** The delivery's own word is never applied, and the ask stays owed.
   - **Housekeeping** asks about every pass whose `reconcile_due_at` has passed, beside `Billing.reconcile` and by its rules (`Passes.reconcile`): five a pass, the longest due first, each claimed with its time moved fifteen minutes on before the provider is asked.
   - **An offered pass is owed an ask a day and an hour after it was offered** (`OFFER_ASK_AGAIN_MINUTES`), set when the checkout is made, so a lost delivery cannot leave a paid pass unlive. Stripe expires a checkout 24 hours after it is made, so the answer then is paid or expired.
3. **One open checkout at a time, so a buyer cannot pay twice through two links.** When the buyer asks for the pass while an offered one exists, its present state is asked first (`Passes.settleEarlier`): paid, it is applied (the buyer has a pass, with its text) and no new checkout is made; still open, it is expired at Stripe and only then is a new one made; still processing, or unreadable, or not expirable, nothing new is made and the tool answers in fixed words. No checkout is made while the buyer has a live pass.
4. **Who may buy is decided by code from stored rows.** The ZIP code of the buyer's most recent search that has not ended and was not replaced (pending, active or paused: the ZIP that sets their clock) must be in Florida, by its first three digits (`isFloridaZip` in `src/billing/pass-florida.ts`, read on 2026-11-29 from the `zipcodes` package's data and Wikipedia's list of ZIP Code prefixes). A buyer with no such search cannot be offered a pass yet. A buyer outside Florida is given a fixed refusal reason and nothing is recorded: the waitlist by state and its words are the plan's-features stream's.
5. **One place says whether Ambaron may contact dealers for a buyer.** `readBuyerPass` in `src/billing/pass-store.ts` reads the buyer's pass and the database's own `now()` in one query, so in one transaction, and returns the `BuyerPass` that `entitlementsFor` takes: `live` with its end and that moment, `ended` when the buyer has only ended passes, `none` otherwise. It reads only the columns the run role is granted, so it works inside a run's scope and as the owner (`buyerPassOf`). A live pass read at or after its end gives no outreach.
6. **The checkout link is made by code, sealed, and put into the text at send time.** As a plan link (`docs/billing.md`, rule 5): the checkout is always for the buyer's bound provider customer (`Billing.providerCustomerFor`, the only place a binding is written), its address is accepted only on Stripe's hosts and only when inbound redaction removes it whole, and it is sealed at once. The offered pass and the text that carries the sealed link are written in one owner-role transaction (`storeOffer`), so every pass payment lands on a checkout a stored row already names, and a second try of the same event finds the text by its key and makes no second checkout. The offer is never the first text of the buyer's thread.

## The provider calls

`PaymentsAdapter` (`src/billing/payments.ts`) gains three calls, with the adapter's conventions: plain `fetch`, ten seconds a request, `PaymentsError` with fixed wording, a status and a numeric code.

```ts
createPassCheckout(input: {
  customerRef: string;
  idempotencyKey: string;
  providerCustomerId: string;
}): Promise<{ url: string; sessionId: string }>;
expireCheckout(input: { providerCustomerId: string; sessionId: string }): Promise<PassPresent>;
presentPass(input: { providerCustomerId: string; sessionId: string }): Promise<PassPresent>;

type PassPresent =
  | { kind: "open" }
  | { kind: "processing" }
  | { kind: "expired" }
  | {
      kind: "paid";
      providerPaymentId: string | null;
      amountPaidCents: number;
      promotionCode: string | null;
    };
```

- `createPassCheckout`: `POST /v1/checkout/sessions` with `mode=payment`, `customer` set to the bound customer, one line of `STRIPE_PRICE_PASS`, `allow_promotion_codes=true`, our id for the buyer in `client_reference_id` and in the metadata of the session and of its payment for a person reading the dashboard (nothing of ours reads them back), the website as the return address, and an `Idempotency-Key` made from the offer text's key.
- `expireCheckout`: `POST /v1/checkout/sessions/{id}/expire`. Stripe expires only an open session and refuses any other, and that refusal is thrown. The answer is read as `presentPass` reads one and must be `expired`.
- `presentPass`: `GET /v1/checkout/sessions/{id}?expand[]=total_details.breakdown`. A session whose id is not the one asked, whose `customer` is not the bound customer, or whose `mode` is not `payment` is refused in fixed words, never answered. `status` `open` is open and `expired` expired. `complete` with `payment_status` `paid`, or `no_payment_required` (a promotion code made it free: the lead's decision is that this counts as bought), is paid, with `payment_intent` as the payment's id (null when nothing was charged) and `amount_total` as the amount. `complete` and `unpaid` is processing (a payment method that settles later). When a discount names a promotion code, its words are asked for with `GET /v1/promotion_codes/{id}`, because Stripe expands no deeper than four levels; a code whose words cannot be read fails the whole ask, which is made again later.
- The kinds are a union by `kind`, so the next piece adds a refund and a dispute without changing these shapes.
- `FakePayments` has the same calls: a new checkout is open, a test sets each session's present state (`passPresent`), one with none set cannot be answered for, a checkout made for another customer is refused, and only an open one can be expired.

## The webhook

`POST /webhooks/stripe`, after the signature check, before anything about a plan: a delivery of `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` or `checkout.session.expired` is read for its event's id and its session's id alone (`readPassPrompt`). When a stored pass names that session (found as the owner from `passes` by the provider and the session's id, `passForSession`), the pass is marked owed and a `pass.changed` event is raised for its buyer; no `billing.changed` is raised for it. A checkout that no pass names goes on exactly as before: a prompt to ask for the buyer's plan, or, for `checkout.session.expired`, acknowledged and dropped. Nothing else in the delivery is read: not whether it was paid, its customer, its metadata or its client reference.

`pass.changed` is trusted as `system` and starts no model run. It names the buyer, the provider, the buyer's bound provider customer and, for the record only, the payment id already on record; the checkout's id is carried nowhere, so nothing a model sees holds it. Handling it (`Passes.apply`) asks about every pass of the buyer's that is owed an ask, at most five, each by rule 2.

## The tool

`start_buying_pass`, for a run the buyer's own text started only, and not marked `acts`: it texts the buyer a link and reaches nobody else. It takes no argument. In this order it refuses, in fixed reasons the model is given: pass sales are off or payments are not connected (`PASS_NOT_ON_SALE`); no more texts may go in this run; the buyer has a live pass (with its last day on the buyer's clock); no search (`PASS_NEEDS_SEARCH`); a ZIP code outside Florida (`PASS_NOT_IN_STATE`); a thread with no text of ours yet (`LINK_REPLY_FIRST`). Then it finds a text of an earlier try of the event by its key and only sends it, or settles the earlier checkout (rule 3: `PASS_PROCESSING`, `PASS_EARLIER_UNCHECKED`, or the buyer's pass made live with its text), and otherwise makes the checkout and texts the offer.

## Fixed wording

With the default settings. The price and the length come from `PASS_PRICE_DOLLARS` and `PASS_DAYS`, so a changed setting cannot make a text false.

- The offer, with the link: "With a Buying Pass I email Florida dealers for you, ask for their out-the-door prices in writing, and negotiate. Dealers don't get your name or number until you accept a quote. It's $199 once and lasts 90 days or until you buy a car. Start here: {{link}}" What the buyer gets first, then the price and the length. "Ask for", not "get": what a dealer sends is the dealer's. The second sentence is Cameron's decision of 2026-11-29 on what a dealer may be told: the buyer's name and phone only with a fresh tap when they accept a quote, and never their email address.
- The pass is live: "Your Buying Pass is live until February 27. Before I email any dealer, I'll text you the first email to approve." "Until", because the pass ends on that day at the hour it began. The date is the pass's `ends_at` on the buyer's own clock (`customers.timezone`), with the year added when a pass lasts more than ten months. The second sentence is the decision that the buyer approves the first email.

The tool's refusal reasons are words to the model, not texts a buyer reads; they are in `src/billing/pass-tools.ts`. The rule lines for the buyer's run are in `src/agent/rules/pass.ts`: what the pass is, that `start_buying_pass` is called when the buyer asks Ambaron to contact dealers, to get prices or quotes from them or to negotiate, that the model never states the pass's price or length itself and never promises a result, a saving, a number of quotes, a refund or a speed, and never says a dealer has been contacted unless a tool said so.

## Stored

Table `passes`: `id`, `customer_id`, `status` (`offered`, `live`, `ended`), `end_reason` (null, or `expired`, `purchased`, `refunded`, `disputed`, `checkout_expired`; only the last is written by this piece), `provider`, `provider_session_id` (unique with `provider`), `provider_payment_id`, `offered_at`, `bought_at`, `starts_at`, `ends_at`, `ended_at`, `promotion_code`, `amount_paid_cents`, `lookup_seq`, `reconcile_due_at`, `updated_at`. CHECKs hold the status and the reason to their words, a reason exactly when a pass has ended, a live pass to its times (with its end after its start), the amount to zero or more and the code to 1 to 60 characters.

## Settings

`PASS_SALES` (`off` by default and valid in production; `on` needs payments connected, and with `PAYMENTS=stripe` it needs `STRIPE_PRICE_PASS`), `STRIPE_PRICE_PASS` (given only with `PAYMENTS=stripe`), `PASS_PRICE_DOLLARS` (199, only what the texts say: Stripe charges what the price object says, and the two are kept the same by hand), `PASS_DAYS` (90). With `PASS_SALES=off` nothing about the pass is offered and no checkout can be made. The test harness and the eval run with it on.

## Tests this contract needs

The run role cannot write `passes` and cannot read the provider's ids, the promotion code or the amount, and the CHECKs and indexes hold (`test/db-rights.test.ts`). The adapter makes a one-time checkout with promotion codes, reads each present state, names a code by its words, takes a 100%-off session as paid for nothing, refuses a session of another customer, one that is not a payment and one that is not the one asked, and expires only an open session (`test/pass-stripe.test.ts`). A pass becomes live only from a signed delivery followed by the provider's answer; a delivery saying paid while the provider answers open changes nothing; a repeated delivery changes nothing and texts nothing twice; a delivery about a checkout no pass names goes the old way; an older answer does not overwrite a newer one; the provider down leaves the pass offered and owed, and housekeeping applies the answer once it is back, with one text; an offered pass is asked about a day on; an expired checkout ends its pass with no text; a checkout of another customer's changes nothing; the promotion code is stored cleaned; `entitlementsFor` with the store's reading gives outreach for a live pass and none at and after its end; the confirmation names the last day on the buyer's clock (`test/pass-payment.test.ts`). The tool makes one checkout for the bound customer and texts the offer with a link no stored message, step or model holds; a second ask while a checkout is open expires it first; a second ask after it was paid makes none and makes the pass live; none is made while a pass is live, while a payment is processing, or when the earlier one cannot be read or expired; a buyer with no search, outside Florida or while sales are off gets none; the most recent search that has not ended decides; a run started by outside content, an alert, a timer or a dealer is not offered the tool, and an argument is refused (`test/pass-tool.test.ts`). The settings are checked (`test/config.test.ts`).

## Known limits

- The pass's start and end are on the database's clock, as `BuyerPass` requires, while the times an ask is due are on the app's clock, as a plan's are. In the eval and the demo, whose clock is moved, a pass's last day is counted from the real date, not the scenario's.
- A checkout completed with a payment method that settles later is `processing`: it stays offered, is asked about once a day, and the buyer cannot get a second link meanwhile. If that payment fails, Stripe leaves the session complete and unpaid, so the pass stays processing for ever and the buyer cannot buy another. Reading the payment's own state is not built.
- A second checkout paid while the buyer has a live pass (which one open checkout at a time should prevent) is left offered, not asked about again, and logged in fixed words. Refunding it is the next piece's.
- A live pass past its end stays `live` in its row until the next piece ends it: `readBuyerPass` gives no outreach after the end, but the tool still refuses a new pass as already live, and the database allows no second live pass.
- A development database whose binding moved from the stand-in to Stripe keeps an offered pass of the stand-in's that can no longer be asked about: the tool refuses a new link as unchecked.
- A repeated delivery asks again, as for a plan: the webhook moves the sequence on before the router drops the repeat, so an answer in flight is dropped and housekeeping asks once more.
- When storing a new checkout is refused because a pass or another checkout appeared meanwhile, the new checkout is expired at Stripe as far as that can be done. Its link was never texted, so it cannot be paid in any case.
- Only the first promotion code a session names is stored. A Checkout Session takes one.
- The amount is stored in the smallest unit of the price's currency, and the currency is not read: the pass's price is in dollars.
- A buyer outside Florida is told the pass is not in their state yet, and nothing is recorded for a waitlist until the plan's features are merged.
- The offer says "until you buy a car", and the confirmation that the buyer approves the first email: both are built by later pieces. `PASS_SALES` stays off until they are.
- The note on a buyer's first message (`src/agent/context.ts`) names the tools that send a link and need a reply first, and does not name `start_buying_pass`: the tool's refusal, `LINK_REPLY_FIRST`, is the backstop.
- `pass.changed` names the buyer and not the pass, so its handling asks about every pass of the buyer's that is owed an ask, at most five.

## Choices made here that Cameron should confirm

- The offer's words and the confirmation's words, above.
- A checkout a 100%-off promotion code made free counts as a pass bought, for nothing (the lead's decision).
- The promotion code is stored as its words (such as `FRIEND-50`), read from Stripe, not as Stripe's id for it.
- A checkout stays open for Stripe's own 24 hours, and an offered pass is asked about again 25 hours after it was offered.
- Florida is decided by the first three digits of the ZIP code of the buyer's most recent search that has not ended or been replaced.
- The pass's checkout accepts whatever payment methods the Stripe account allows, delayed ones among them.
