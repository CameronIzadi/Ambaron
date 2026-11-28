# Plans and billing: the contract

What a free buyer and a Plus buyer may use, how use is counted, and how a buyer pays. The code is in `src/billing/`. The payment provider is Stripe, behind an interface with a stand-in, like every other provider. **None of it has met the live service.**

This build charges the buyer for Plus. It does not pay anyone on the buyer's behalf, and it does not charge the $199 purchase fee, which waits for the build in which the agent is part of the deal.

## Rules

1. **A buyer's plan is one column that only code changes.** `customers.plan` is `free` or `plus`. The run role cannot write it. It changes only when a `billing.changed` event from a verified provider delivery is handled, as the owner role.
2. **Limits come from the plan through one function.** `entitlementsFor(plan, settings)` returns how many searches may be active, how many checks a day, and how many texts a month. Every limit is a setting. Tools and the scheduled check ask this function and nothing else.
3. **The meter counts what the buyer started.** A text counts when a run that the buyer's own message started asked a model. Alerts, fixed texts and anything code answered alone do not count. The count is of stored `runs` rows in the buyer's current calendar month on their own clock, not a stored counter, as Tirwen's limits are.
4. **The limit is soft.** At the allowance, the buyer's text is still answered and code adds one fixed notice with the Plus link, once a month. The notice is recorded by the gate that runs before the model (`allowanceGate`), so it goes out just before the answer. For the next `TEXTS_GRACE` texts the agent keeps answering. After that a buyer's text starts no model run. Code compares the whole message, lower-cased and trimmed, with a short fixed list and acts on a match by itself: `pause`, `resume`, `end my search`, and `plus` or `upgrade`. The gate is built with a registry of such commands: billing registers `plus` and `upgrade`, and the searches slice registers the other three. Anything else gets one fixed line, at most once in 24 hours. Alerts never stop. A buyer must always be able to stop, leave or pay, and the opt-out in `docs/alerts.md` (rule 11) works at every point.
5. **A payment link is made by code, sealed, and put into the text at send time.** `upgrade_to_plus` asks the provider for a checkout address and records one `message.send` whose body holds a placeholder and whose sealed value holds the address (`secretPlaceholder`, `vault.seal`, `insertSecrets`). The model never sees the address. A payment link pasted back into the chat is removed before the text is stored.
6. **The provider's webhook is verified before anything in it is read.** Signature over the raw bytes, constant-time comparison, a timestamp within five minutes, a body under 1 MB. A delivery that fails gets one fixed 400 and reaches nothing. The provider's id for the event is the event's `externalId`, so a repeat is dropped.
7. **A `billing.changed` event starts no model run.** Code changes the plan and sends fixed wording. It is trusted as `system`.
8. **The buyer is matched by our own id, never by anything typed.** The checkout carries the customer's id as the provider's client reference. A delivery that names no customer of ours is acknowledged and dropped.
9. **Card details never touch Ambaron.** The buyer pays on the provider's own page. Ambaron stores the provider's ids for the customer and the subscription, in a table the run role cannot read.
10. **A provider's settings are all given or none,** and production refuses the stand-in.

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
  }): Promise<{ url: string; sessionId: string }>;
  createPortal(input: { providerCustomerId: string }): Promise<{ url: string }>;
}
```

`StripePayments` uses plain `fetch`, as the OpenAI client does: `POST /v1/checkout/sessions` with `mode=subscription`, the price in `STRIPE_PRICE_PLUS`, `client_reference_id` set to the customer's id and an `Idempotency-Key` header; and `POST /v1/billing_portal/sessions`. Ten seconds a request. An error carries fixed wording, a status and a numeric code. `FakePayments` returns made-up addresses on a host the tests name and lets a test deliver a signed event.

## The webhook

`POST /webhooks/stripe`, in the order Linq's route uses: refuse a large body, verify the `Stripe-Signature` header (`t=` and `v1=`, HMAC-SHA256 of the timestamp, a dot and the raw body, under `STRIPE_WEBHOOK_SECRET`), parse, read, hand to the router.

| Provider event                                                                         | Becomes                                                                        |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `checkout.session.completed` with a paid subscription                                  | `billing.changed` to `plus`, with the provider's customer and subscription ids |
| `customer.subscription.updated` with status `active` or `trialing`                     | `billing.changed` to `plus`                                                    |
| `customer.subscription.updated` with any other status, `customer.subscription.deleted` | `billing.changed` to `free`                                                    |
| anything else                                                                          | acknowledged with 200 and dropped                                              |

## The tools

Offered only to a run the buyer's own text started. Neither is marked `acts`: each sends the buyer a link and reaches nobody else.

| Tool              | What code does                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| `upgrade_to_plus` | Refuses if she is already on Plus. Otherwise makes a checkout and texts the link in fixed wording |
| `manage_plan`     | For a Plus buyer, texts a link to the provider's own page for cancelling or changing the card     |

## Fixed wording

- Upgrade link: "Plus is $20 a month: a second check every day, five searches, and more messages. You can start here: {{link}}"
- Now on Plus: "You're on Plus. I now check twice a day."
- Back to free: "Your Plus plan has ended, so you're on the free plan. I'm still watching your first search once a day."
- At the allowance, free: "That's this month's 30 free messages. I'll keep watching and texting you matches. For more messages and a second daily check, Plus is $20 a month: {{link}}"
- Past the grace, free: "I can answer again when the month turns, or right away on Plus: {{link}} Your matches keep coming either way."
- Past the grace, Plus: "You've reached this month's messages. Your matches keep coming, and I can answer again when the month turns."

## Stored

`customers.plan` and `customers.plan_changed_at`. Table `billing_accounts`, one row a customer: `customer_id`, `provider`, `provider_customer_id`, `provider_subscription_id`, `status`, `updated_at`. No grant for the run role on that table.

## Settings

`PAYMENTS` (`stripe` or `stand-in`; unset means the stand-in outside production and off in production), `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PLUS`, `TEXTS_PER_MONTH_FREE` (30), `TEXTS_PER_MONTH_PLUS` (150), `TEXTS_GRACE_FREE` (5), `TEXTS_GRACE_PLUS` (20).

## Tests this contract needs

The run role cannot write `customers.plan` or read `billing_accounts`. A text that started no model run is not counted, and an alert is not counted. The thirtieth text is answered and followed by the notice, once. Texts inside the grace are answered. A text past the grace starts no model run and gets the fixed line, and a second one inside 24 hours gets nothing. Past the grace, "pause", "resume", "end my search" and "plus" as whole messages are acted on by code, and "pause please, and also find me a truck" is not. Alerts still go out past the limit. The month turns on the buyer's own clock. The checkout address is not in the stored message, the trace or the model's context. A pasted payment link is removed from an incoming text. A webhook with a bad signature, an old timestamp or a body of 2 MB reaches nothing. A repeated delivery changes the plan once. A delivery for an unknown customer changes nothing. Half of the Stripe settings is refused at start.

## Choices made here that Cameron should confirm

- Plus has a monthly allowance too, of 150 texts with a grace of 20.
- A free buyer gets 5 texts of grace past the 30.
- The month is a calendar month on the buyer's clock, not 30 days from sign-up.
- Stopping, leaving and paying always work, even past the limit.
