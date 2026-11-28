# Plans and billing: the contract

What a free buyer and a Plus buyer may use, how use is counted, and how a buyer pays. The code is in `src/billing/`. The payment provider is Stripe, behind an interface with a stand-in, like every other provider. **None of it has met the live service.**

This build charges the buyer for Plus. It does not pay anyone on the buyer's behalf, and it does not charge the $199 purchase fee, which waits for the build in which the agent is part of the deal.

## Rules

1. **A buyer's plan is one column that only code changes.** `customers.plan` is `free` or `plus`. The run role cannot write it. It changes only when a `billing.changed` event from a verified provider delivery is handled, as the owner role.
2. **Limits come from the plan through one function.** `entitlementsFor(plan, settings)` returns how many searches may be active, how many checks a day, and how many texts a month. Every limit is a setting. Tools and the scheduled check ask this function and nothing else. The texts that state a limit or the price are built from the same settings (`src/billing/wording.ts`), so a changed setting cannot make a text false.
3. **The meter counts what the buyer started.** A text counts when a run that the buyer's own message started asked a model. Alerts, fixed texts and anything code answered alone do not count. The count is of stored `runs` rows in the buyer's current calendar month on their own clock, not a stored counter, as Tirwen's limits are.
4. **The limit is soft.** At the allowance, the buyer's text is still answered and code adds one fixed notice with the Plus link, once a month. The notice is recorded by the gate that runs before the model (`allowanceGate`), so it goes out just before the answer. For the next `TEXTS_GRACE` texts the agent keeps answering. After that a buyer's text starts no model run. Code compares the whole message, lower-cased and trimmed, with a short fixed list and acts on a match by itself: `pause`, `resume`, `end my search`, and `plus` or `upgrade`. The gate is built with a registry of such commands: billing registers `plus` and `upgrade` (`UPGRADE_WORDS`), and the searches slice registers the other three. Anything else gets one fixed line, at most once in 24 hours. A fixed text that surely never reached the buyer (its send failed or was given up on) does not use up its once: the next message gets it. One whose outcome is unknown does. Alerts never stop. A buyer must always be able to stop, leave or pay (rule 11), and the opt-out in `docs/alerts.md` (rule 11) works at every point.
5. **A payment link is made by code, sealed, and put into the text at send time.** `upgrade_to_plus` asks the provider for a checkout address and records one `message.send` whose body holds a placeholder and whose sealed value holds the address (`secretPlaceholder`, `vault.seal`, `insertSecrets`). The model never sees the address. A payment link pasted back into the chat is removed before the text is stored. The adapter takes an address only on one of the hosts that removal knows (`PAYMENT_PAGE_HOSTS` in `src/secrets/redact.ts`, one list for both), so every link Ambaron sends is one it removes.
6. **The provider's webhook is verified before anything in it is read.** Signature over the raw bytes, constant-time comparison, a timestamp within five minutes, a body under 1 MB. A delivery that fails gets one fixed 400 and reaches nothing. The provider's id for the event is the event's `externalId`, so a repeat is dropped.
7. **A `billing.changed` event starts no model run.** Code changes the plan and sends fixed wording. It is trusted as `system`.
8. **Which buyer an event is about comes from stored rows, never from the event.** A provider customer belongs to at most one buyer, and a buyer has at most one. The binding is made once: by a paid checkout whose client reference is a buyer of ours (we set it when we made the session), or by a subscription event whose metadata names one, and only when that provider customer is bound to nobody and that buyer to no other provider customer. Every later event is about the buyer the stored row names for its provider customer, looked up as the owner role before the event is raised (`buyerForClaim` in `src/billing/store.ts`), so the event the router stores names that buyer. An event whose client reference or metadata names anyone else is acknowledged, refused and logged in fixed words with no ids. The rule is checked again under the buyer's lock and a lock on the provider customer when the event is handled, so two events that both claim one unbound provider customer cannot bind it twice. A delivery that names no provider customer, or an unbound one and no buyer of ours, is acknowledged and dropped. A checkout for a buyer who is bound is made for that provider customer, so a buyer who comes back to Plus keeps the one.
9. **Card details never touch Ambaron.** The buyer pays on the provider's own page. Ambaron stores the provider's ids for the customer and the subscription, in a table the run role cannot read. The provider name stored with them is the name of the adapter that verified the delivery: `stripe`, or `stand-in` for the stand-in, which signs its deliveries as Stripe does.
10. **A provider's settings are all given or none,** and production refuses the stand-in.
11. **A Plus buyer can always reach the page that cancels.** `manage plan`, `cancel plus`, `cancel my plan`, `cancel my subscription` and `billing` (`MANAGE_PLAN_WORDS`), as whole messages, are registered to be acted on at every point in the month, before the allowance is counted. For a Plus buyer with a provider customer on record they text the portal link in fixed words, with no model run. For anyone else they are any other text: the model answers, if the allowance lets it. A bare `cancel` is an opt-out word and turns alerts off. The past-the-grace line for Plus names `manage plan`.
12. **The plan follows what the provider says now, not the order deliveries arrive in.** Stripe does not promise order and retries a failed delivery for days. When a `billing.changed` event is handled, code asks the provider for the customer's present state, outside any transaction, and applies that, whatever the event itself claimed. If the provider cannot be asked or does not answer, the event's own word is applied under two guards: the end of a subscription that is not the one on record changes nothing, and a word that an ended subscription is active changes nothing. That is no worse than taking each event at its word, and a warning is logged in fixed words.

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
  createCheckout(input: {
    customerRef: string;
    idempotencyKey: string;
    providerCustomerId?: string | undefined;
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

`StripePayments` uses plain `fetch`, as the OpenAI client does: `POST /v1/checkout/sessions` with `mode=subscription`, the price in `STRIPE_PRICE_PLUS`, `client_reference_id` set to the customer's id, `customer` when the buyer is bound to one, and an `Idempotency-Key` header; `POST /v1/billing_portal/sessions`; and `GET /v1/subscriptions?customer=...&status=all&limit=100` for the present state, which is Plus when any subscription is `active` or `trialing` (the newest such one), and otherwise the newest subscription's state, or `none`. A page with more after it is refused. Ten seconds a request. An error carries fixed wording, a status and a numeric code. A checkout or portal address on any host but `PAYMENT_PAGE_HOSTS`, on another port or with a user name is refused in fixed words. `FakePayments` returns made-up addresses on a host the tests name, keeps a present state for each customer that a test sets (one with none set cannot be answered for, as a provider that is down), and lets a test deliver a signed event.

## The webhook

`POST /webhooks/stripe`, in the order Linq's route uses: refuse a large body, verify the `Stripe-Signature` header (`t=` and `v1=`, HMAC-SHA256 of the timestamp, a dot and the raw body, under `STRIPE_WEBHOOK_SECRET`), parse, read the claim, find its buyer from the stored rows (rule 8), hand the event to the router.

| Provider event                                                                         | Claims                                                                             |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `checkout.session.completed` with a paid subscription                                  | `plus`, with the provider's customer and subscription ids and the client reference |
| `customer.subscription.updated` with status `active` or `trialing`                     | `plus`, with the id of ours in the subscription's metadata, if any                 |
| `customer.subscription.updated` with any other status, `customer.subscription.deleted` | `free`                                                                             |
| anything else                                                                          | acknowledged with 200 and dropped                                                  |

A claim is only what the event says. Which buyer it is about is rule 8, and which plan is applied is rule 12.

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

`customers.plan` and `customers.plan_changed_at`. Table `billing_accounts`, one row a customer: `customer_id`, `provider`, `provider_customer_id`, `provider_subscription_id`, `status`, `updated_at`. No grant for the run role on that table. The code holds a provider customer to one buyer and a subscription to one buyer by itself (rule 8); unique indexes on `(provider, provider_customer_id)` and `(provider, provider_subscription_id)` are a backstop.

## Settings

`PAYMENTS` (`stripe` or `stand-in`; unset means the stand-in outside production and off in production), `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PLUS`, `PLUS_PRICE_DOLLARS` (20), `TEXTS_PER_MONTH_FREE` (30), `TEXTS_PER_MONTH_PLUS` (150), `TEXTS_GRACE_FREE` (5), `TEXTS_GRACE_PLUS` (20). `PLUS_PRICE_DOLLARS` is only what the texts say: Stripe charges what the price object in `STRIPE_PRICE_PLUS` says, and the two are kept the same by hand.

## Tests this contract needs

The run role cannot write `customers.plan` or read `billing_accounts`. A text that started no model run is not counted, and an alert is not counted. The thirtieth text is answered and followed by the notice, once. Texts inside the grace are answered. A text past the grace starts no model run and gets the fixed line, and a second one inside 24 hours gets nothing, unless the first surely never arrived. Past the grace, "pause", "resume", "end my search" and "plus" as whole messages are acted on by code, and "pause please, and also find me a truck" is not. "manage plan" and the other words of rule 11 send a Plus buyer the plan page inside the allowance and past the grace, and are any other text for a free buyer. A real alert reaches a buyer past the grace and is not counted. The month turns on the buyer's own clock. The plan texts follow the settings. The checkout address is not in the stored message, the trace or the model's context. A pasted payment link is removed from an incoming text, and the adapter refuses a page on any other host. A webhook with a bad signature, an old timestamp or a body of 2 MB reaches nothing. A repeated delivery changes the plan once. A delivery for an unknown customer changes nothing. A signed event that names another buyer than the one its provider customer is bound to changes nothing, and two events that claim one unbound provider customer bind it once. A late "active" for a replaced subscription, followed by the cancellation of the real one, leaves the buyer on free. A buyer who paid through the stand-in is sent the plan page. Half of the Stripe settings is refused at start.

## Choices made here that Cameron should confirm

- Plus has a monthly allowance too, of 150 texts with a grace of 20.
- A free buyer gets 5 texts of grace past the 30.
- The month is a calendar month on the buyer's clock, not 30 days from sign-up.
- Stopping, leaving and paying always work, even past the limit.
- A buyer is bound to one provider customer for good: a second Stripe customer made for them outside our checkout (by hand in Stripe's dashboard, say) is refused, not merged.
