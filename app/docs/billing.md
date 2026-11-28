# Plans and billing: the contract

What a free buyer and a Plus buyer may use, how use is counted, and how a buyer pays. The code is in `src/billing/`. The payment provider is Stripe, behind an interface with a stand-in, like every other provider. **None of it has met the live service.**

This build charges the buyer for Plus. It does not pay anyone on the buyer's behalf, and it does not charge the $199 purchase fee, which waits for the build in which the agent is part of the deal.

## Rules

1. **A buyer's plan is one column that only code changes.** `customers.plan` is `free` or `plus`. The run role cannot write it. It changes only to what the payment provider answers when asked, as the owner role: when a `billing.changed` event from a verified provider delivery is handled, or when housekeeping asks again for a buyer it could not be asked for then (rule 12).
2. **Limits come from the plan through one function.** `entitlementsFor(plan, settings)` returns how many searches may be active, how many checks a day, and how many texts a month. Every limit is a setting. Tools and the scheduled check ask this function and nothing else. The texts that state a limit or the price are built from the same settings (`src/billing/wording.ts`), so a changed setting cannot make a text false.
3. **The meter counts what the buyer started.** A text counts when a run that the buyer's own message started asked a model. Alerts, fixed texts and anything code answered alone do not count. The count is of stored `runs` rows in the buyer's current calendar month on their own clock, not a stored counter, as Tirwen's limits are.
4. **The limit is soft.** At the allowance, the buyer's text is still answered and code adds one fixed notice with the Plus link, once a month. The notice is recorded by the gate that runs before the model (`allowanceGate`), so it goes out just before the answer. For the next `TEXTS_GRACE` texts the agent keeps answering. After that a buyer's text starts no model run. Code compares the whole message, lower-cased and trimmed, with a short fixed list and acts on a match by itself: `pause`, `resume`, `end my search`, and `plus` or `upgrade`. The gate is built with a registry of such commands: billing registers `plus` and `upgrade` (`UPGRADE_WORDS`), and the searches slice registers the other three. Anything else gets one fixed line, at most once in 24 hours. A fixed text that surely never reached the buyer (its send failed or was given up on) does not use up its once: the next message gets it. One whose outcome is unknown does. Alerts never stop. A buyer must always be able to stop, leave or pay (rule 11), and the opt-out in `docs/alerts.md` (rule 11) works at every point.
5. **A payment link is made by code, sealed, and put into the text at send time.** `upgrade_to_plus` asks the provider for a checkout address and records one `message.send` whose body holds a placeholder and whose sealed value holds the address (`secretPlaceholder`, `vault.seal`, `insertSecrets`). The model never sees the address. A payment link pasted back into the chat is removed before the text is stored. The adapter takes an address only on one of the hosts that removal knows (`PAYMENT_PAGE_HOSTS` in `src/secrets/redact.ts`, one list for both), so every link Ambaron sends is one it removes.
6. **The provider's webhook is verified before anything in it is read.** Signature over the raw bytes, constant-time comparison, a timestamp within five minutes, a body under 1 MB. A delivery that fails gets one fixed 400 and reaches nothing. The provider's id for the event is the event's `externalId`, so a repeat is dropped.
7. **A `billing.changed` event starts no model run.** Code changes the plan and sends fixed wording. It is trusted as `system`.
8. **Only our own code binds a provider customer to a buyer, and an event's buyer comes from that binding alone.** A provider customer belongs to at most one buyer, and a buyer has at most one. Before any checkout link is made for a buyer, the billing service makes sure the buyer has a provider customer on record (`Billing.providerCustomerFor` in `src/billing/service.ts`): it reads the stored row; if there is none, it asks the provider to make one (`ensureCustomer`), outside any transaction, and stores the id under the buyer's lock and a lock on that provider customer, unless one was stored meanwhile, in which case the stored one is used and the spare at the provider is left unused. A provider customer already on record for another buyer is refused in fixed words, and no checkout is made. This is the only place a binding is written. Every checkout is made for that provider customer, so two links for one buyer carry the same one. An event is about the buyer the stored row names for its provider customer, looked up as the owner role before the event is raised (`buyerForChange` in `src/billing/store.ts`), so the event the router stores names that buyer. Nothing else in a delivery is read as naming a buyer: not the checkout's client reference, not the metadata (we still set both when we make things, for a person reading the provider's dashboard). So a cancellation for a bound provider customer ends its buyer's Plus whatever its metadata says, and a delivery for a provider customer bound to nobody, whoever it names, is acknowledged with 200, changes nothing, and is logged in fixed words with no ids. The binding is checked again under the buyer's lock when the plan is changed, so an event raised for a buyer whose binding is not its provider customer changes nothing. A binding of another provider's (a development database moved from the stand-in to Stripe) is replaced by the new provider's customer at the next checkout.
9. **Card details never touch Ambaron.** The buyer pays on the provider's own page. Ambaron stores the provider's ids for the customer and the subscription, in a table the run role cannot read. The provider name stored with them is the name of the adapter in use when the buyer was bound, which is also the one that verifies its deliveries: `stripe`, or `stand-in` for the stand-in, which signs its deliveries as Stripe does.
10. **A provider's settings are all given or none,** and production refuses the stand-in.
11. **A Plus buyer can always reach the page that cancels.** `manage plan`, `cancel plus`, `cancel my plus`, `cancel my plus subscription`, `cancel my plan`, `cancel my subscription` and `billing` (`MANAGE_PLAN_WORDS`), as whole messages, are registered to be acted on at every point in the month, before the allowance is counted. For a Plus buyer with a provider customer on record they text the portal link in fixed words, with no model run. For anyone else they are any other text: the model answers, if the allowance lets it. A bare `cancel` is an opt-out word and turns alerts off. The past-the-grace line for Plus names `manage plan`.
12. **The plan follows what the provider says now, never what a delivery says.** Stripe does not promise order and retries a failed delivery for days, so an event is only a prompt to ask. When a `billing.changed` event is handled, code asks the provider for the customer's present state, outside any transaction, and applies that, whatever the event itself said, and ends any pending ask again (`billing_accounts.reconcile_due_at` back to null). If the provider cannot be asked or does not answer, nothing about the plan changes: the event's own word is never applied in its place, so a late "active" for a replaced subscription cannot replace the current one, and a late "past_due" for one that recovered cannot drop a paying buyer to free. Instead `reconcile_due_at` is set to five minutes from now (`RECONCILE_FIRST_MINUTES`; an earlier time already set is kept), as the owner role, a warning is logged in fixed words, and the event is finished. Housekeeping then runs a pass (`Billing.reconcile`, before the outbox's sweeps): for at most 20 buyers a pass (`RECONCILE_BATCH`) whose `reconcile_due_at` has passed, the longest due first, it claims each by moving the time out by fifteen minutes (`RECONCILE_AGAIN_MINUTES`, a fixed interval), so two passes cannot both ask and a failed ask is already put off; asks the provider outside any transaction; and on an answer applies it exactly as an event's answer is applied, which ends the ask. An answer is applied only while the pass's claim stands, so an event that asked successfully, or failed and set a new time, in the meantime wins. The pass logs in fixed words with our own customer id and no other. The text that tells the buyer of a change is written once for each real change of plan and never when the plan did not change, whichever path applied it: it is recorded in the same transaction as the change, under the buyer's lock, and keyed from the change itself (the plan the buyer was on and the time they came to it, `planTextKey`), which an event and a later pass applying the same change share. A change's time is always later than the one before, by a millisecond if the clock has not moved, so the key never repeats.

## What each plan allows

|                             | Free | Plus        |
| --------------------------- | ---- | ----------- |
| Price                       | none | $20 a month |
| Active searches             | 1    | 5           |
| Listing checks a day        | 1    | 2           |
| Texts a month               | 30   | 150         |
| Grace before the fixed line | 5    | 20          |

## The provider interface

```ts
export interface PaymentsAdapter {
  readonly name: string;
  ensureCustomer(input: { customerRef: string }): Promise<{ providerCustomerId: string }>;
  createCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId: string;
  }): Promise<{ url: string; sessionId: string }>;
  createPortal(input: { providerCustomerId: string }): Promise<{ url: string }>;
  presentState(input: { providerCustomerId: string }): Promise<PresentState>;
}

export interface PresentState {
  plan: Plan;
  providerSubscriptionId: string | null;
  status: string;
}
```

`StripePayments` uses plain `fetch`, as the OpenAI client does: `POST /v1/customers` with our id for the buyer in `metadata[ambaron_customer]` and an `Idempotency-Key` made from that id alone (`ambaron_customer:<id>`), so two asks within the day Stripe keeps a key for make one customer; `POST /v1/checkout/sessions` with `mode=subscription`, `customer` always set to the buyer's bound customer, the price in `STRIPE_PRICE_PLUS`, `client_reference_id` and the subscription's metadata set to our id for a person reading the dashboard, and an `Idempotency-Key` header; `POST /v1/billing_portal/sessions`; and `GET /v1/subscriptions?customer=...&status=all&limit=100` for the present state. Only a subscription that holds the Plus price, by the price id on its items, counts at all: the present state is Plus when one of those is `active` or `trialing` (the newest such one), and otherwise the newest of those subscriptions' state, or `none`; a subscription to any other price is left out whatever its state. A page with more after it is refused. Ten seconds a request. An error carries fixed wording, a status and a numeric code. A checkout or portal address on any host but `PAYMENT_PAGE_HOSTS`, on another port or with a user name is refused in fixed words, and the address returned is the one the parser writes (so `https://billing.stripe.com:443/...` goes out without the port), and only when inbound redaction, given it alone, removes all of it: a page that redaction would stop short on is refused. `FakePayments` returns made-up addresses on a host the tests name, makes a stable made-up customer id for each buyer (`FakePayments.customerIdFor`), keeps a present state for each customer that a test sets (one with none set cannot be answered for, as a provider that is down), and lets a test deliver a signed event.

## The webhook

`POST /webhooks/stripe`, in the order Linq's route uses: refuse a large body, verify the `Stripe-Signature` header (`t=` and `v1=`, HMAC-SHA256 of the timestamp, a dot and the raw body, under `STRIPE_WEBHOOK_SECRET`), parse, read what it says, find its buyer from the stored binding (rule 8), hand the event to the router.

| Provider event                                                                         | Says                                                      |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `checkout.session.completed` with a paid subscription                                  | `plus`, with the provider's customer and subscription ids |
| `customer.subscription.updated` with status `active` or `trialing`                     | `plus`, with the provider's customer and subscription ids |
| `customer.subscription.updated` with any other status, `customer.subscription.deleted` | `free`, with the provider's customer and subscription ids |
| anything else                                                                          | acknowledged with 200 and dropped                         |

What an event says is only a prompt. Which buyer it is about is rule 8, and which plan is applied is rule 12: the event's own `plan` is never applied.

## The tools

Offered only to a run the buyer's own text started. Neither is marked `acts`: each sends the buyer a link and reaches nobody else.

| Tool              | What code does                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| `upgrade_to_plus` | Refuses if she is already on Plus. Otherwise makes a checkout and texts the link in fixed wording |
| `manage_plan`     | For a Plus buyer, texts a link to the provider's own page for cancelling or changing the card     |

## Fixed wording

The words below are those of the default settings. The price, the counts and the checks a day in them come from `PLUS_PRICE_DOLLARS`, `TEXTS_PER_MONTH_FREE`, `TEXTS_PER_MONTH_PLUS`, `SEARCHES_MAX_FREE`, `SEARCHES_MAX_PLUS`, `CHECK_TIMES_FREE` and `CHECK_TIMES_PLUS`, and a gain that Plus does not give under the settings is left out.

- Upgrade link: "Plus is $20 a month: a second check every day, five searches, and more messages. You can start here: {{link}}"
- Now on Plus: "You're on Plus. I now check twice a day."
- Back to free: "Your Plus plan has ended, so you're on the free plan. I'm still watching your first search once a day."
- At the allowance, free: "That's this month's 30 free messages. I'll keep watching and texting you matches. For more messages and a second daily check, Plus is $20 a month: {{link}}"
- Past the grace, free: "I can answer again when the month turns, or right away on Plus: {{link}} Your matches keep coming either way."
- Past the grace, free, when no link can be made: "You've reached this month's messages. Your matches keep coming, and I can answer again when the month turns."
- Past the grace, Plus: "You've reached this month's messages. Your matches keep coming, and I can answer again when the month turns. To change or cancel Plus, text "manage plan"."
- The plan page, from `manage_plan` or the commands of rule 11: "You can change your card or cancel Plus here: {{link}}"

## Stored

`customers.plan` and `customers.plan_changed_at`. Table `billing_accounts`, one row a customer, written first when the buyer is bound (with status `none`): `customer_id`, `provider`, `provider_customer_id`, `provider_subscription_id`, `status`, `updated_at`, and `reconcile_due_at`, the time the provider is to be asked again for the buyer's plan, or null (rule 12). No grant for the run role on that table. The code holds a provider customer to one buyer and a subscription to one buyer by itself (rule 8); unique indexes on `(provider, provider_customer_id)` and `(provider, provider_subscription_id)` are a backstop.

Two paid checkouts for one buyer land on the one provider customer, and can still make two subscriptions there. The present state is Plus while either is active, and the plan page shows both, where the buyer can cancel one. This is left as it is.

## Settings

`PAYMENTS` (`stripe` or `stand-in`; unset means the stand-in outside production and off in production), `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PLUS`, `PLUS_PRICE_DOLLARS` (20), `TEXTS_PER_MONTH_FREE` (30), `TEXTS_PER_MONTH_PLUS` (150), `TEXTS_GRACE_FREE` (5), `TEXTS_GRACE_PLUS` (20). `PLUS_PRICE_DOLLARS` is only what the texts say: Stripe charges what the price object in `STRIPE_PRICE_PLUS` says, and the two are kept the same by hand.

## Tests this contract needs

The run role cannot write `customers.plan` or read `billing_accounts`. A text that started no model run is not counted, and an alert is not counted. The thirtieth text is answered and followed by the notice, once. Texts inside the grace are answered. A text past the grace starts no model run and gets the fixed line, and a second one inside 24 hours gets nothing, unless the first surely never arrived. Past the grace, "pause", "resume", "end my search" and "plus" as whole messages are acted on by code, and "pause please, and also find me a truck" is not. "manage plan" and the other words of rule 11 send a Plus buyer the plan page inside the allowance and past the grace, and are any other text for a free buyer. A real alert reaches a buyer past the grace and is not counted. The month turns on the buyer's own clock. The plan texts follow the settings. The checkout address is not in the stored message, the trace or the model's context. A pasted payment link is removed from an incoming text, and the adapter refuses a page on any other host. A webhook with a bad signature, an old timestamp or a body of 2 MB reaches nothing. A repeated delivery changes the plan once. A delivery for an unknown customer changes nothing. A signed "active" subscription event for a provider customer bound to nobody, naming an existing buyer in its metadata or client reference, changes nothing and stores no event. Two checkout links for one buyer carry the same provider customer, made once, and two links made at once keep the first binding stored; two buyers never share one, and a provider that hands one buyer another's customer is refused. A cancellation whose metadata names another buyer still ends the bound buyer's Plus. An event raised for a buyer whose binding is not its provider customer changes nothing. A late "active" for a replaced subscription, followed by the cancellation of the real one, leaves the buyer on free. The provider down while a "plus" event is handled leaves the plan as it was and sets `reconcile_due_at`; once it is back, the housekeeping pass applies its answer, texts once and clears the column; while it stays down, the pass moves the time out and changes nothing; an event's successful ask clears it too. During an outage, a late "active" for subscription A while B is current, and a late "past_due" for a subscription that recovered, change nothing, and the buyer ends on the provider's answer. Only a subscription to the Plus price is Plus: an active subscription to another price beside a cancelled Plus one is free. Every payment page the adapter accepts is removed whole by inbound redaction, and one written with `:443` goes out without it. A buyer who paid through the stand-in is sent the plan page. Half of the Stripe settings is refused at start.

## Choices made here that Cameron should confirm

- Plus has a monthly allowance too, of 150 texts with a grace of 20.
- A free buyer gets 5 texts of grace past the 30.
- The month is a calendar month on the buyer's clock, not 30 days from sign-up.
- Stopping, leaving and paying always work, even past the limit.
- A buyer is bound to one provider customer for good: a second Stripe customer made for them outside our checkout (by hand in Stripe's dashboard, say) is bound to nobody, so its deliveries change nothing.
- When Stripe cannot be asked, the buyer's plan is asked for again five minutes later, and then every fifteen minutes until Stripe answers. A buyer who has just paid stays on free until then.
