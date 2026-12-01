# The website and the buyer's account

This is the contract for the pages a customer sees in a browser: where the buyer starts, how the buyer signs in, and their settings. It was written before the code. Where the code and this file disagree, one of them is wrong: fix it and say which.

Decided by the user on 2026-11-15:

- The setting that stops the buyer's conversations being used to improve Ambaron lives on a website the buyer signs in to, not in the chat.
- The buyer signs in with their phone number and a one-time link that Ambaron texts them. There is no password.
- The buyer signs up on the website and gives their name there, before their first text. The buyer can tell Ambaron later to call them something else. (Replaced on 2026-11-27, when the marketing page's one field became the way in: sign-up now asks for an email address and nothing else, and Ambaron learns a name only if the buyer gives one in the chat. See rules 13 to 15.)
- Ambaron serves only people who have signed up. A text from a number that has not is turned away.
- The buyer's first text is answered with a welcome, and Ambaron sends its contact card for them to save, as OpenAI's Dots does. The picture for the card comes later. (Since 2026-11-28 the welcome is code's fixed text, and the sign-up text is answered by code alone: rule 19.)

Everything else here is the lead's design and is listed again at the end as choices the user has not reviewed.

## The pages

The same server that takes the webhooks serves them. There is no separate site. The pages here are the site's private pages: they load no script, only the site's own stylesheets, fonts and one photo, served by the app (`src/site/`, rule 11). The one exception is the card page, `GET /account/card`, which loads Stripe's script from Stripe and one script file of ours, so the buyer can type a new card into Stripe's own fields (rule 11). The QR code after sign-up is drawn by the server as an inline `<svg>` element, so nothing is loaded for it. The home page and the pricing page are the site's public pages, served from `src/http/site.ts`.

| Path                        | What it is                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /signup`               | A form with one field, the buyer's email address.                                                                                                                                                                                                                                                                                                                                  |
| `POST /signup`              | Takes the email address and answers with the page that starts the conversation: a QR code that the buyer's phone's camera reads, a button that opens their messages app, each with a text to Ambaron ready to send, and the number and the text written out below them for a phone that will open neither. A wide screen gets the QR code first and a phone gets the button first. |
| `GET /signin`               | A form with one field, the buyer's phone number.                                                                                                                                                                                                                                                                                                                                   |
| `POST /signin`              | Takes the number. Always answers with the same page.                                                                                                                                                                                                                                                                                                                               |
| `GET /sign-in-link/:token`  | The page a texted link opens. It shows one button, "Sign in". Opening it changes nothing.                                                                                                                                                                                                                                                                                          |
| `POST /sign-in-link/:token` | The tap. It uses the link up and starts a session.                                                                                                                                                                                                                                                                                                                                 |
| `GET /account`              | The buyer's account page: their plan and the month's use of it, the searches Ambaron is watching with the cars it has shown, the switch, and their phone and email. Needs a session. "The account page" below says what it shows and where each figure comes from.                                                                                                                 |
| `POST /account/improve`     | Turns the use of the buyer's conversations to improve Ambaron off or on. Needs a session.                                                                                                                                                                                                                                                                                          |
| `POST /account/plan/cancel` | "Cancel Plus": Plus ends at the end of the paid period (`PlanManagement.cancelAtPeriodEnd`). Needs a session and the form token. "Managing Plus" below.                                                                                                                                                                                                                            |
| `POST /account/plan/resume` | "Keep Plus": undoes that before the period ends (`PlanManagement.resume`). Needs a session and the form token.                                                                                                                                                                                                                                                                     |
| `POST /account/plus`        | "Get Plus" for a buyer on Free: asks for the same Stripe Checkout the texted link makes and answers with a page that holds one plain link to it. A buyer whose stored plan is Plus is sent back to the plan block. Needs a session and the form token.                                                                                                                             |
| `GET /account/plus/done`    | Where Stripe sends the buyer back from its checkout: asks the provider for the plan now (`refresh`), then sends the buyer to `/account#plan`. Needs a session.                                                                                                                                                                                                                     |
| `GET /account/card`         | The card page: a card set-up made at Stripe for the buyer's bound customer, cards only, and Stripe's own fields. The one page behind a session that loads a script (rule 11). Needs a session.                                                                                                                                                                                     |
| `POST /account/card/done`   | The card page's form, posted by its script once Stripe has confirmed the set-up: the server reads the set-up from Stripe, checks it is this buyer's and succeeded, and makes its card the one Plus is charged to (`applyCard`). Needs a session and the form token.                                                                                                                |
| `POST /signout`             | Ends the session.                                                                                                                                                                                                                                                                                                                                                                  |

## Rules

1. **A sign-in link goes only to a number that is already a customer's.** The buyer's first text to Ambaron is what made them a customer and is their agreement to be texted. Ambaron never texts a number that has not texted it, so the form cannot be used to make Ambaron text a stranger.
2. **The form never says whether a number is a customer's.** Whatever is typed, the answer is one fixed page: if that is the number of an Ambaron account, Ambaron will try to text it a link. The answer takes the same path through the code either way, and nothing about the number is logged.
3. **The link is made and sent the way an approval link is.** A random token of at least 32 bytes. Only its hash is stored. The text that carries it is fixed wording written by code, recorded once as an outgoing action before it is sent (rule 3 of `AGENTS.md`), and the link is sealed and put into the text by code at send time, so it never reaches the model, the message history, the run trace or a stored error (rule 6 of `AGENTS.md`). No model run is started by asking for a link on the website. Code alone makes a link, here, in `src/account/service.ts`. One way in from the chat exists, narrowly (since 2026-12-01): a buyer who asks to cancel Plus, to change their card or about their bill, by one of the whole messages of `docs/billing.md`, rule 11, or through the `manage_plan` tool, may have code text them a sign-in link to this page (`Account.accountLink`, reached only through billing's `PlanLinks`). The command or the tool can only ask code to make the link and text it, to the buyer's own verified number (the one the run's own text came from, read by the outbox when it sends), inside the form's limits (rule 5), counted from the same stored links. The customer id is the run's or the gate's own scope's, never a model's; no tool takes a number, an address or a customer id; the link is made, sealed and written into the text by this service and put in by the outbox at send time, so no model run ever holds it, and nothing else in the chat makes one. The text is recorded under a key made from the event, so a second try of the event makes no second link, and it is a `signin.link` action like the form's, with the same ten minutes and the same deadline for its text. The form's check that the last text reached the buyer is not made for it: the buyer has just texted from that number.
4. **The link works once and for ten minutes.** Opening it (`GET`) uses nothing up: messaging apps and scanners fetch a link to draw its preview. Only the button's `POST` signs the buyer in. A used, expired or unknown link gets one fixed page that does not say which it was.
5. **Limits.** At most three links for one customer in an hour and ten in a day, counted in the database. Asking again inside the limit sends nothing and shows the same page. A link is not sent while the buyer's line is paused by an opt-out, or when the texting provider reported their last text as not delivered: those sends would fail, and the page still says the same thing.
6. **A session is a random id in a cookie.** Only its hash is stored. The cookie is `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` whenever the public address is `https`. A session ends after thirty days, or fourteen days without use, or when the buyer signs out. Signing in does not end the buyer's other sessions. Signing out ends this one.
7. **Every form that changes something carries a token tied to the session,** checked on the server, as well as the cookie. A `POST` without it changes nothing.
8. **The account page shows only the buyer's own things:** their number with all but the last four digits hidden, the email address from their sign-up marked as not verified (there is no way to change it there yet), their plan and the month's use of it, their searches and the cars shown for them ("The account page" below), the switch with a plain sentence on what it does, and a sign-out button. The sentence says that the buyer's messages are still kept either way, because they are their conversation and Ambaron's memory, and that turning the switch off stops the record of how Ambaron worked on them from being written and keeps their conversations out of anything read to improve Ambaron.
9. **The switch is changed by one function, as the owner.** The run role has no right to change that column, so nothing a model does can change it. The page calls the function with the customer id taken from the session and from nowhere else.
10. **None of the tables behind this can be read or written by a run.** Sign-in tokens and sessions are not customer data a model needs. The run role gets no grant on them, and a test fails if it is ever given one.
11. **Every page but the card page sends:** `Content-Security-Policy: default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'` (`PRIVATE_CSP` in `src/site/policy.ts`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`. No page but the card page has a script, and none has an inline `<style>` or a `style` attribute. Every value written into a page is escaped.

    **The one page with its own header is the card page**, `GET /account/card`, the third class of page ("card", `CARD_CSP` in `src/site/policy.ts`). It is private in every other way (`no-store`, `noindex`, the same three other headers), and sends:

    `Content-Security-Policy: default-src 'none'; script-src 'self' https://js.stripe.com https://*.js.stripe.com; frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com; connect-src https://api.stripe.com; style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`

    That is the private class plus exactly what Stripe's security guide lists for Stripe.js (docs.stripe.com/security/guide, read 2026-12-01), host by host: `js.stripe.com` is where Stripe.js is loaded from, and Stripe requires that it is loaded from there and never copied into the site (docs.stripe.com/js/including), so the page names `https://js.stripe.com/endive/stripe.js`, the versioned address Stripe's pages gave that day (`STRIPE_JS`); `*.js.stripe.com` lets Stripe.js start its frames on other origins of its own, which the guide lists for speed; the same two hosts are in `frame-src` because the card fields are Stripe's frames; `hooks.stripe.com` is the frame a bank's 3-D Secure step is shown in; `api.stripe.com` is what Stripe.js calls from the page. `'self'` in `script-src` is our one file, `site/js/card.js`. Left out of Stripe's list: `maps.googleapis.com`, which is for its Address Element (not used), and Link's hosts, since the set-up takes cards only. The page holds two scripts at its end, both files and deferred (Stripe's, then ours), no inline script, style or event handler. Only the page itself carries this header: a redirect or a panel the same path answers with (no session, no subscription, a failure), and a POST to it, go out with `PRIVATE_CSP`. Every other page behind a session still has no script at all, and `test/site-pages.test.ts` holds both.
12. **Errors here follow the house rule:** fixed words, no token, no phone number, no provider's words.

## Signing up, and the buyer's first text

13. **Signing up asks for the buyer's email address and nothing else.** No phone number is typed into a form: their number is the one their first text comes from. So the form cannot be used to make Ambaron text anyone. The address is checked only for its shape: trimmed, at most 254 characters, one `@`, a domain with a dot, no space or control character, and zod's email check. The domain is kept in lower case and the part before the `@` as typed.
14. **A sign-up is an email address and a short code, kept for a day.** The code is random, written in letters and digits that cannot be mistaken for one another, in one fixed shape (two groups of four). Only its hash is stored. The text the button prepares is fixed wording that ends with the code.
15. **The buyer's first text that holds a live code makes them a customer with the email address on their card.** Code looks in an incoming text for that one fixed shape and nothing looser, looks the code up by its hash, and if it is live and unused, marks the code used and, in the same transaction that makes the buyer a customer, puts the address on their card as `email`, with `email_verified` set to `false`. A text from someone who is already a customer is not looked at for a code, so nothing on their card is replaced this way. A text from a number that is not a customer's, with no code, a wrong one or a stale one, is turned away under rule 20. The address is data wherever it is shown: to the model, on a page.

    **The email address is not verified, and it is not an identity.** Nothing proves that the address belongs to the person who typed it: anyone can type anyone's address into the form. So it is never written to `customer_identities`, which holds the identities that were proved (the phone number a text came from) and has a unique index on kind and value. Two pending sign-ups may hold the same address, and two customers may have the same unverified address on their cards. Neither case fails, and no page or text says that an address is already known: the sign-up form answers every well-formed address the same way. Nothing is sent to the address, and nothing signs in with it. The model cannot set or change it: `update_card` refuses the fields `email` and `email_verified`, in any spelling, in fixed words that say the email is set on the Ambaron website.

    **What the code does with the email, in one place.** The sign-up row (`signups`) keeps the address as cleaned, a hash of the code and a keyed hash of the visitor's network address, and is deleted once its day is over, used or not. When the buyer's first text claims the code, `claimSignUp` marks the row used and the router writes the address on the new customer's card as `email`, with `email_verified: false`, in the same transaction that makes the customer. From then on the address is read in two places only: the account page shows it, escaped and marked "Not verified", and every run's state note shows the card to the model, whose rules say it was typed on the website, has not been checked and is never proof of who the buyer is. Nothing is sent to it, nothing signs in with it, no identity is made from it, and the model cannot change it: `update_card` refuses it.
16. **A code never signs a browser in.** The browser that filled in the form gets nothing when the text arrives. If it did, someone could fill in the form, talk another person into sending the code, and be handed that person's account. Signing in is always the texted link.
17. **The buyer tells Ambaron what to call them in the chat,** and the tool that already writes their card keeps it. Signing up gives no name, so the model knows one only if the buyer gives it.
18. **Sign-ups are limited** for one address on the network and in all, counted in the database, and old ones are swept away. Over the limit the form answers with one fixed page.
19. **The welcome.** Code answers the buyer's first text to Ambaron with one fixed welcome, before any model is asked: the welcome gate (`src/account/welcome.ts`). The first text is counted for the customer and not for each channel: it is the buyer's earliest incoming message by its number in the database, or the text of an event that already has its welcome on record. So a buyer who moves from SMS to iMessage is not welcomed twice, and their new thread on the other channel does not open with the welcome. The gate takes the buyer's lock before it reads anything. It is asked after the opt-out gate, so a first text that is an opt-out word is settled with the opt-out's own line and no welcome, and before the allowance gate. The allowance gate has no exemption for a first text: it counts the month's texts as for any text, so a first text that reaches the allowance gets the allowance's notice after the welcome, and one past the grace gets the allowance's fixed line after the welcome instead of the model's answer. The welcome is recorded through the outbox with a key from the event's id, so a retry of the event finds it and sends nothing twice, and sent before anything else. What happens next is decided from the welcome's stored outcome, so a retry decides the same:
    - **Sent.** When the first text is only the sign-up text the button prepares, with its code already replaced by the fixed marker (the whole message, trimmed and lower-cased, compared and not parsed), code answers it alone: after the welcome, the line's contact card and one fixed line after it, and no model run, so the text is not counted against the month's texts. Any other first text gets the welcome and then the model's answer.
    - **Refused, or ended unsent.** The buyer has nothing, so the model answers the first text itself, whatever it says, as it did before the welcome existed. Its reply is a new text, which goes out if the provider has recovered. The gate shares no card.
    - **Unknown.** The buyer may have it, and it is never sent again (rule 3 of `AGENTS.md`). The sign-up text alone is settled with nothing more and no card; any other first text goes on to the model.
    - **Still being sent** by another worker (housekeeping's sweep after a crash). The gate gives no answer: the try fails in fixed words and the event is tried again, up to the usual three tries. If the send has settled by a later try, that try answers as above. If it has not settled by the last, the event is given up on and the buyer gets the fixed apology, and the welcome may still arrive.

    The model's state note on a first text says that code has sent the welcome and that it must not introduce itself again when this event's welcome was sent or its outcome is unknown, and asks it to say in a line who it is when the welcome was refused or there is none. Both say that signing up gave it no name to use. The card goes out once for a customer, only over iMessage, only when a card has been set up for the line, and only after a text of ours has been sent in the thread, because the provider lets a card be shared only into a chat the line has already written in: by the gate after a sent welcome to the sign-up text, and otherwise by the runner after a run, only when a text of that event's own runs went out, so that the card never stands in for an answer to what the buyer asked. It is an outgoing action like any other: recorded once before it is sent, and never retried when the outcome is unknown (rule 3 of `AGENTS.md`). If the card cannot be shared, the fixed line is not sent.

20. **A number that has not signed up is turned away.** A text from a number that is not a customer's and holds no live code makes no customer, starts no model run and is not kept: its words are not stored. Code answers it with one fixed text that says Ambaron talks only with people who have signed up on its website. That text holds no web address, because the texting provider refuses a link in the first message of a chat. The same number is answered at most once in a day, however often it writes, and the answer is recorded with its key before it is sent, as any send is. What is kept about such a number is the number, when it was last answered and a count, for thirty days. Someone who is already a customer is never turned away, whether or not the buyer signed up on the website: customers from before this rule keep their accounts.
21. **The rule can be switched off for development and for tests** with one setting, off only when it is set so. In production it cannot be switched off.

22. **The QR code holds only what the page already shows the buyer:** the line's number and the prepared text with their code, as `SMSTO:number:message`. The server draws it into the page as an inline `<svg>` of plain shapes: no image address, no data address, no canvas and no script, so the headers of rule 11 stay as they are. It is black on white whatever the page's colours, with a blank border four modules wide, and its text alternative says what it is for and does not repeat the code. The buyer's email address is not in it. Nothing new is stored and nothing new leaves the server. When texting is a stand-in there is no number, and no QR code is drawn.

The fixed text to a number that has not signed up:

> Hi, this is Ambaron. I can only chat with people who have signed up. Sign up on the Ambaron website, then text me from the button there.

The fixed welcome to the buyer's first text (`WELCOME_TEXT`):

> Hi! I'm Ambaron, the AI advocate for car buyers. Tell me the car you want, your budget and your ZIP code, and I'll watch the listings and text you the matches.

The fixed line after the card:

> I sent you my contact card too. Save it and you can text me here anytime.

The text the sign-up button prepares, with the code put in by code:

> Hi Ambaron! My sign-up code is {{code}}

## The account page

`GET /account` is the design's account page (`prototypes/build-17/source/pages/account/10-account.html`), a private page built with the site's layout, with its own styles in `site/css/account.css`. One function, `readAccountView` in `src/account/account-view.ts`, reads everything it shows but the plan's billing in one transaction inside the buyer's own scope (`Account.settings` opens it with the customer id from the session and from nowhere else), and the page, `accountPage` in `src/account/account-page.ts`, is a plain function of what it returns and of the plan's billing. The run role may read all of that view, so none of it is read as the owner. The plan's billing (`PlanBilling`) is what billing stored of the provider's last answer, in `billing_accounts`, which the run role cannot read: billing reads it as the owner (`PlanManagement.planBilling`), for the session's customer and no other. Nothing is cached: every request reads again.

- **Plan.** The plan's name (Ambaron Free or Ambaron Plus) from `customers.plan`, and one line built from the plan's own limits and `PLUS_PRICE_DOLLARS`. Then what the buyer can do about Plus, from the stored plan and what billing stored of the provider's last answer (`PlanBilling`, read through `PlanManagement.planBilling`, which reaches no provider): "Managing Plus" below. The block has `id="plan"`, where every plan route sends the buyer back to. A comment in the page function marks where the Buying Pass's block goes.
- **The month's use.** Texts this month against the plan's allowance: `textsRunSince` (`src/billing/meter.ts`) from `monthStartOnClock` on the buyer's timezone, the same two functions the allowance gate counts with, so the page and the gate cannot disagree. Running searches against the plan's limit: `placesTaken` (`src/searches/store.ts`), as the search tools count them, so a paused search takes no place and a search whose read-back is on its way does. Listing checks a day: the length of the plan's check times. Every limit is from `entitlementsFor`. The bar under the texts is drawn in steps of five per cent (a class, since the page has no style attribute), empty only at none and full only at the allowance.
- **Cars you asked Ambaron to find.** The buyer's active searches newest first, then the paused ones newest first, at most twenty in all (`SEARCHES_SHOWN`): a paused search takes no place, so a buyer can keep any number, and newer paused ones never push a running one off the page. When more are kept than listed, one fixed line says so under the list ("This page shows {n} of your {total} searches, the running ones first."). A search whose read-back is still on its way is counted in "Running searches" and listed only once its read-back has gone. Each search is in the words of its read-back: `readBackText` over the search's stored fields, which are what the read-back was written from (a change is a new row), first line without "Watching for:" and second line as it is. The search's state is beside it, "Watching" or "Paused". The buyer's free-text wishes are never shown, as no text shows them. Under each, the cars shown for it that Ambaron still keeps (`listings` rows with status `shown` and an end still ahead), at most three, the latest text's first and the cars of one text in the order the buyer read them, each in its card's own words (`cardText`): the name, then price and miles, then the dealer's town and state. No photo: a car's photo is at an address on another host, and the page loads nothing from another site. No link to the dealer's page. The page shows searches and never changes them, and says that the buyer changes or stops one by texting Ambaron.
- **Privacy.** The switch is the form it always was (`POST /account/improve`, the session's form token and `use`), with its submit button drawn as the design's switch. A screen reader hears what pressing it does: "Turn off" or "Turn on". After a change the route sends the buyer back to `/account#privacy`, the id of the block that holds the switch, so a phone does not land at the top of the page; nothing else is in the address.
- **Account.** The phone number, masked, and the email from sign-up beside a "Not verified" tag, or "(no email on file)". Sign out is the form it was.
- **Not on the page yet:** the Buying Pass, deleting the buyer's data, and Google sign-in (the design's "Verified by Google" and "Sign-in" row).

### Managing Plus

The page never decides a plan and the plan column is never written from a form: every button is a plain form that posts with the session's form token to a route that asks the payment provider through `PlanManagement` (`src/billing/plan-management.ts`, implemented by `Billing`), always for the session's customer, and the page the buyer comes back to (`/account#plan`) shows what is stored. A date is written as "December 28", month and day on the buyer's own clock (the timezone the month's count is read on), with the year too only when it is not this year there ("January 15, 2027"). With no date stored the sentence that would hold one is written without it. The price is always `PLUS_PRICE_DOLLARS`. In the order the page decides:

- **A failed payment** (stored status `past_due`, with payments connected and a provider customer on record), whatever plan is stored: one line under the plan's line and "Change card", and nothing else.
- **Free, payments connected:** a form beside the name, `POST /account/plus`, whose button reads "Get Plus", drawn as the design's pill. **Payments off:** the "See Plus" link to `/pricing`, as before.
- **Plus with payments off, or with no provider customer on record:** the name and the line, and nothing to press.
- **Plus, set to end** (the provider said the subscription ends at the period's end): a line under the plan's line, a form beside the name, `POST /account/plan/resume`, whose button reads "Keep Plus", drawn as the pill, and "Change card" under the panel.
- **Plus, renewing:** "Renews on {date}." under the plan's line (left out with no date stored). Under the panel, "Change card" and "Cancel Plus", a `<details>` after the design's "Delete my data" block: closed, its summary reads "Cancel Plus"; open, it reads "Keep Plus" (it closes the question), and the sentence and the real button, "Cancel Plus" in the design's solid red (`POST /account/plan/cancel`), show under the row. It needs no script; where a browser cannot read `:has()`, the sentence and the button are always shown.
- **"Change card"** is a link to the card page (`/account/card`), shown only while billing says the card page can be offered (`cardForm`: payments connected and a publishable key set).

What each route answers (`src/http/account.ts`): no session, 303 to `/signin`; a POST without the session's form token or with a wrong one, the refusal with 403; from another site, the refusal with 403 (rule 7). A cancel or a resume that was done, had nothing to change, or found payments off: 303 to `/account#plan`. Refused by the provider: "Nothing was changed", 409. Not reached: its panel, 502. Not confirmed: its panel, 502. Get Plus: Stripe's checkout as one plain link on a page of ours (200), never in a redirect (Chrome applies the page's `form-action` to a redirect that follows a form's POST) and never logged; already Plus or payments off, 303 to the plan block; failed, its panel, 502. The card page: ready, the page; no subscription or payments off, 303 to the plan block; failed, its panel, 502. The card page's form: a `setup` field that is not `seti_` and 1 to 200 letters, digits or underscores is refused with 400 before billing is asked; changed, its panel (200); not finished or refused, "Nothing was changed", 409; not confirmed, its panel, 502; payments off, 303. A call to billing that throws is answered with the not-reached panel, 502, in fixed words, and logged as one fixed line naming the route and the error's class (`planRouteFailedLine`), never the error's words. If the stored billing cannot be read for `GET /account`, the page shows the plan as stored with nothing to press that needs the provider. Nothing a buyer typed and no id of Stripe's is ever in an address or a log line. Every panel is a private page built as the sign-in panels are, with one button, "Back to your account".

**The card page** (`cardPage` in `src/account/plan-pages.ts`; its script `site/js/card.js`). The server makes a card set-up at Stripe for the buyer's bound customer, cards only, on every load of the page. The page shows the site's nav and footer, the heading, one sentence, a box with Stripe's publishable key and the set-up's client secret as `data-` attributes and the sentence about script inside it, an empty paragraph with `role="alert"` for a problem, and a form with the hidden form token and the hidden set-up id, both written by the server, a "Save card" button and a "Back to your account" link. It holds nothing else of the buyer's: no number, no email, no search, no plan. The script mounts Stripe's Payment Element in the box and removes the sentence; on "Save card" it asks Stripe to confirm the set-up (`confirmSetup` with `redirect: "if_required"`), and when Stripe answers with a set-up that `succeeded` or is `processing` it posts the form. A `card_error` or `validation_error` gets "That card was not accepted" in fixed words, anything else "The card fields could not be used", always as text and never Stripe's own message. It decides nothing: the server reads the set-up from Stripe, checks it is this buyer's and succeeded, and makes its card the subscription's `default_payment_method`; Stripe's own `setup_intent.succeeded` delivery does the same through the webhook, so a browser that closes between the two steps loses nothing (`docs/billing.md`). Without Stripe.js (blocked, or script off) the page keeps its sentence, and "Save card" posts a set-up that has not succeeded, which changes nothing.

The fixed words, besides the design's labels:

> One saved search, checked once a day

> $20 a month. Up to five saved searches, checked twice a day

> Alerts are not counted, and reaching the limit does not stop them.

> Get Plus

> Renews on {date}.

> Change card

> Cancel Plus (closed) / Keep Plus (open)

> Plus stays on until {date}. After that your account is on Free. Searches past Free's limit are saved, not deleted.

> Plus stays on until the end of the month you have paid for. After that your account is on Free. Searches past Free's limit are saved, not deleted.

> Plus ends on {date}. After that your account is on Free.

> Plus ends when the month you have paid for is over. After that your account is on Free.

> Keep Plus

> The last payment for Plus did not go through. You can change the card it is charged to.

The panels (heading, then sentence; each with "Back to your account"):

> Ambaron Plus. {price} a month. You pay on Stripe's page, and you can cancel on your account page whenever you like. (With the link "Continue to payment".)

> Nothing was changed. Stripe, the payment provider, did not accept the change. Your plan is as it was.

> Nothing was changed. Stripe, the payment provider, could not be reached just now, so your plan is as it was. Please try again in a few minutes.

> Not confirmed yet. Stripe, the payment provider, has not confirmed the change. Your account page shows your plan as Stripe has it, and it updates by itself once Stripe answers.

> Nothing was changed. The payment page could not be made just now. Please try again in a few minutes.

> Nothing was changed. The card form could not be made just now. Please try again in a few minutes.

> Card changed. Plus is now charged to the new card.

> Nothing was changed. The card was not confirmed, so Plus is still charged to the card it was.

> Not confirmed yet. Ambaron could not confirm the new card with Stripe just now. If Stripe accepted the card, it is applied by itself within a few minutes, and you do not need to enter it again.

The card page:

> Change your card

> The card fields below are Stripe's. Your card number goes to Stripe and never to Ambaron.

> The card fields need script, and this is the one page of your account that uses it. If they do not appear, allow script for this page and load it again.

> Save card

> That card was not accepted. Check the details, or use another card.

> The card fields could not be used just now. Nothing was changed.

The other fixed words of the page:

> No cars shown yet. Ambaron texts you when one is worth a look.

> No cars shown yet.

> No searches yet: text Ambaron the car you want, your budget and your ZIP code.

> To change or stop a search, text Ambaron.

## The text

Two fixed wordings, each with the link put in by code. The form's:

> Your Ambaron sign-in link: {{link}} It works once and expires in 10 minutes. If you did not ask for it, ignore this text.

And the one the chat's way in (rule 3) sends, `MANAGE_PLAN_TEXT`, written beside the first in `src/account/service.ts` with the same placeholder and the same minutes (`LINK_LIFE_MINUTES`):

> You can change your card or cancel Plus on your account page. Sign in here: {{link}} The link works once and expires in 10 minutes.

When the limits of rule 5 are reached, the chat's way in texts billing's fixed line in its place (`MANAGE_PLAN_LIMIT_TEXT`, `docs/billing.md`, "Fixed wording"):

> I've sent you a few sign-in links already. Use the newest one, or ask again later.

## The look

The pages of signing up and signing in are the design's sign-in page (`prototypes/build-17/source/pages/signin/10-signin.html`), one server page for each of its states, built with the site's layout (`sitePage` in `src/site/layout.ts`: the site's nav, with "Log in" marked current on the sign-in form and its answer, and the site's footer). Their own styles are `site/css/signin.css`, after the site's shared ones; every file is served by the app at an address with a hash of the file, and nothing comes from another site. Light only.

- **Two layouts.** The forms, "Check your texts" and "One step left" have the page's column on the left and, from 960px wide, a drawn iPhone on a Dawn card on the right; a narrower window has the column alone. The texted link, a dead link, the refusal, the sign-up limit and the waitlist's pages are one panel, centred on a Dawn card.
- **The drawn iPhone** is markup and CSS, with no script and no motion. On the sign-in pages it shows an example thread that ends with the sign-in text in the server's own words; on the sign-up form, an example first message and a car; on "One step left", a new thread with the buyer's own prepared text typed in, escaped like every value, so the drawing never shows a code that is not theirs. Its one photo is `site/img/p-01.jpg`, loaded lazily, so a phone, which does not show the drawing, does not fetch it. It is hidden from screen readers but for one text alternative.
- **The footer** says that the listings, quotes and deal sheets on the page are illustrative examples only on the sign-up form, the sign-in form and "Check your texts", whose drawn phone shows the example car, and only from 960px wide, where the phone is drawn; the example thread's lines are the home page's hero thread, word for word (`docs/site.md`, "The three classes of page").
- **The refusal** ("Nothing was changed") has one button back to the page the refused form was on: `/signup`, `/signin` (a sign-in form or a texted link), or `/account` (the switch, sign-out and the plan's forms).
- **"Check your texts" is the same bytes whatever was typed** (rule 2), and its drawn phone is the sign-in form's, unchanged, so nothing on it can read as proof that a link went out.
- **"Continue with Google"** and its "or" are not on the pages: Google sign-in is a later piece, and it changes rules 13 to 16. A comment in each form's function says where they go.
- **Back.** Without script nothing clears a field. The pages are `no-store`, and the email field keeps `autocomplete="email"` and the number field `autocomplete="tel"`, so a visitor who goes Back from "One step left" or "Check your texts" sees the form again with what they typed still in its field, put back by the browser (seen in Chromium). Nothing typed is ever in the address bar.

## The texting consent line

"One step left" carries one small line under the ways to send the first text, for every visitor, a phone and a wide screen alike, and with a texting line or without one. It must stay on that page, at no smaller a size than the page's small text (14.5px), and it is on no other page: the home page keeps nothing under its email field. On a wide screen it follows all three ways; on a phone it follows the button and the written-out text, before the QR code meant for a computer, so that it is on the first screen where there is room. "Terms" links to `/terms` and "Privacy" to `/privacy`. Wording for the owner to approve and for counsel (`CONSENT_LINE` in `src/account/pages.ts`):

> By texting Ambaron you agree to get texts about your car search, your account and your plan. Message frequency varies. Message and data rates may apply. Reply STOP to stop alerts, HELP for help. Terms and Privacy.

## The answer to HELP

23. **A buyer whose whole message, trimmed and lower-cased, is `help` or `info` is answered by code alone,** in fixed words, with no model run (the help gate, `src/account/help.ts`). It compares the whole message with that list and parses nothing: "help me find a car" goes to the model. It is asked after the opt-out gate and the welcome gate, so a first text of HELP gets the welcome and then this, and before the allowance gate, so a buyer past their month's texts and its grace is answered, and the answer is not counted against the month. It records one text keyed from the event's id under the buyer's lock, so a retry finds it and sends nothing twice. The text answers the buyer's own word, so it is not tagged as unasked and is sent whether or not the buyer has said STOP: the texting provider lifts its block when a buyer texts anything that is not a stop word. The site's address is put in by code from `PUBLIC_BASE_URL`, as host and path with no scheme, and never typed. Wording for the owner to approve and for counsel:

> Ambaron here, the AI advocate for car buyers. Text me the car you want and I'll watch the listings and text you matches. Message frequency varies. Message and data rates may apply. Reply STOP to stop alerts. Terms: {site}/terms Privacy: {site}/privacy

When no text of Ambaron's is stored as sent in the thread the HELP came in (`threadHasOurText`, the question that keeps a text with cars from being a chat's first, `AGENTS.md` rule 8), the answer goes without its two last lines, because the texting provider refuses a web address in the first message of a chat. That happens when the welcome to a first text of HELP was refused, and when a known buyer writes HELP first in a new thread on another channel. It is the second fixed form (`HELP_TEXT_FIRST`), keyed and recorded the same way:

> Ambaron here, the AI advocate for car buyers. Text me the car you want and I'll watch the listings and text you matches. Message frequency varies. Message and data rates may apply. Reply STOP to stop alerts.

## How the code differs from this file, and what it chose

Written by the implementer of the pages (rules 1 to 14, 16 and 18), 2026-11-15. The texting side (rules 15, 17 and 19 to 21) was built the same day, and its differences are at the end of this list.

- **Rule 5, the opt-out.** Nothing in the code pauses a line. The opt-out words (`docs/alerts.md`, rule 11) turn off only the texts Ambaron sends first, so a sign-in link still goes to a buyer who texted STOP, and the texting provider may refuse it. The other half is built in part: no link goes out when the provider reported the buyer's last ordinary text as not delivered. When the text reported was itself a sign-in text, the report is not recorded against it and the next request sends another link. A review reproduced it, and it is listed in the README.
- **Rule 4, a late text.** The two-minute deadline is checked before the buyer's number and thread are read, so a database that stalls between the check and the send can let a text out with a link that has already run out. A review reproduced it.
- **Rule 6, fourteen days without use.** A session's last use is written at most every five minutes, so a session can end up to five minutes before fourteen days of no use.
- **Rule 4, the ten minutes.** They run from when the link was asked for, not from when its text was sent. An approval link's clock is restarted at send time by the run role, and the run role has no right on the sign-in tables (rule 10), so that could not be copied. To keep "expires in 10 minutes" close to true, a text that has not gone out within two minutes is not sent.
- **Rule 3, the message history.** The text is kept in the buyer's thread as an approval text is: the fixed wording with a placeholder where the link went. A later run can see that a link was sent and never the link.
- **Rule 2, the same path.** The answer is sent before any work is done, and the lookup and the send run behind it. A request is lost if the process dies in that moment.
- **Rule 7, forms before a session.** The three forms that have no session yet (sign up, ask for a link, the tap) cannot carry a token tied to one. Every `POST` to these pages is refused when the browser marks it as coming from another site (`Sec-Fetch-Site`, and `Origin` where that header is missing). A browser that sends neither is let through. The two forms that need no session at all, `/signup` and `/signin`, are open to anyone on purpose, so a request from another site can do nothing a person could not do by typing into the form: at worst one sign-in text to a customer's own phone, inside the limits. That is why they carry no token of their own.
- **Rule 6, the cookie's name.** `__Host-ambaron_session` when the address is `https`, which makes the browser hold it to `Secure`, `Path=/` and no domain. `ambaron_session` on plain `http`.
- **Rule 10 and the architecture test.** `signups` has no customer id, and the test's one list for such a table demands that runs may read it. So the test has a second, stricter list for it: row security on, no policy, no grant. `signin_links` and `web_sessions` have the usual policy and no grant.
- **Rule 14.** The code is eight characters from 31 letters and digits (no I, L, O, 0 or 1), such as `K7QM-2XHD`.
- **Rule 18.** Ten sign-ups a day from one address and 2,000 from all. The address is the last entry of the header named by `CLIENT_ADDRESS_HEADER`, taken only when it is a public IP address (not loopback, private, shared, link-local, unique-local or unspecified, in IPv4 or in IPv4 inside IPv6); any other entry, or no header, is treated as no address and logged in one fixed line, at most once an hour, that names the setting and not the value. It is written one way, so that one visitor is not counted twice: an IPv6 address in its short form in lower case, and an IPv4 address inside IPv6 as the IPv4 address. With no header named, which production refuses because there the connection's address is the host's proxy's, it is the connection's own address. On Render the header is `true-client-ip` and not `x-forwarded-for`, whose last entry there is an address inside Render's network (read from Render staff's answers and a public test on 2026-11-29, not from Render's documentation, and not yet seen on a deployed server). The address is kept for a day as a keyed hash (HMAC-SHA256 under a key derived from the vault key), because an address has so few possible values that a plain hash could be reversed by trying them all. When no address can be read, only the limit on all applies. Over a limit the answer is one fixed page with status 429.
- **Rule 22, what the QR code holds.** No single form is documented to carry a message on both phones. Apple's page for the `sms:` scheme says the address must hold no message text and says nothing of what the Camera does with a QR code. RFC 5724 defines `sms:number?body=`, which is the form Android takes in a link, and iPhone wants `&body=` there, so one address cannot be written for both. `SMSTO:number:message` is the form QR readers share: ZXing's reader parses `smsto:number(:body)` and takes the body as written, and Google's ML Kit reads "a 'SMS:' or similar" code into a number and a message. So the code holds `SMSTO:`, the number, a colon and the text, not percent-encoded. It has not been scanned with a real phone.
- **Rule 22, how it is drawn.** The modules come from the `qr` package (no dependencies of its own), at medium error correction: a screen is not damaged the way print is, and a higher level would make the modules smaller at the same size. It is drawn 232 CSS pixels wide, which for the prepared text is 41 modules a side with the border, between 5 and 6 pixels a module. A test paints the drawn code onto a bitmap and reads it back with the same package's decoder.
- **Rule 22, the order.** A visitor whose user agent names Android, iPhone, iPod or a mobile browser gets the button first and the QR code last. Everyone else gets the QR code first. All three ways are on the page either way, so a wrong guess, such as an iPad that calls itself a Mac, costs only the order.
- **The button.** `sms:number&body=` for iPhone and Mac and `sms:number?body=` for Android, chosen from the user agent. Apple's own page for the `sms:` scheme documents no body at all, so the prepared text rests on behaviour that Apple does not promise.
- **A typed number** must be laid out as one US number, by one strict pattern, and is then asked of `libphonenumber-js` (`src/account/phone.ts`): a +1 number in Canada, the Caribbean or a US territory, and a number no US line can have, are refused. A number read wrongly, or refused, costs only that no link is sent.
- **An email address** that fails the check of rule 13 is asked for again, with status 400 and the form, and nothing is stored. The page after a good one does not write the address back. The check takes printable ASCII only, so an address with letters outside it (an internationalised address) is refused: that is narrower than mail allows, and was chosen so that no address can pass for another when it is shown.
- **A sign-in link pasted into the chat** is removed before the text is stored, as an approval link is. The link's path is `/sign-in-link/`, which no shop uses, where the first version used `/s/`: a review showed that an ordinary shop slug of 43 characters after `/s/` was taken for a token. Only `/sign-in-link/` followed by exactly the 43 characters of a token, with no address-safe character after them, is taken for a sign-in link, and an address with `/s/` in it is never touched.
- **Production refuses to start** unless `PUBLIC_BASE_URL` is `https`.
- **Rule 14, only the hash.** The buyer's text would otherwise hold the code in plain words, so the router puts the fixed marker `[removed]` where each code stood before the event is stored, for a new customer and for one who already exists. A word is taken for a code when a sign-up is on record for it, live, used or stale. Other words of the same shape are left alone.
- **Rule 11, a form that is too large** (over 8 KB) is answered 413 in fixed words with the same headers.
- **Rule 15, finding the code.** The one fixed shape is looked for in the text as the buyer wrote it, standing alone, with no letter or digit of any script against it, in either case of letter, and only the first three things of that shape in a text are tried. A text from someone who is already a customer is not looked at for a code, so the email on the buyer's card is never replaced this way and the code stays unused. With rule 21 switched off, a code in a first text still puts the email on the card.
- **Rule 17.** The card tool keeps what the buyer is called under the one key `name`, cleaned and cut to 40 characters. A name with nothing usable in it is refused.
- **Rule 15, the card tool and the email.** `update_card` refuses any field that reads as the email once lower-cased, with spaces and dashes read as underscores: `email`, `Email`, `e-mail`, `email address`, `email_verified` and the like. The fixed words are: "the buyer's email address is set on the Ambaron website and cannot be set or changed in the chat. Do not store it here. If the buyer asks, tell them it is set on the Ambaron website." The refusal is wider than the two keys so that a near spelling cannot put a second, model-written address beside the one from the sign-up.
- **Rule 8, the email on the account page.** It is read from the card in the buyer's own scope and shown escaped, beside a "Not verified" tag. A customer with no email on their card (one made by a first text with rule 21 off) is shown "(no email on file)".
- **Rule 19, "after a text of ours has been sent".** After the sign-up text the welcome gate shares the card once the welcome is recorded as sent. Otherwise the card is shared when the run the buyer's text started has ended, and only if a text of that event's own runs is recorded as sent: the welcome alone does not bring it. It is not tied to the buyer's first text: it is offered after each of their texts until one share has been recorded for them. So a customer whose first reply failed gets it after the next reply that goes out, and a customer from before a card was set up gets it at the buyer's next text. It needs Linq's id for the chat, which arrives with the buyer's text. A thread with no such id gets no card.
- **Rule 19, a failed share.** Failed or unknown, the share is never tried again for the buyer, the fixed line is not sent, and the buyer is told nothing: it is nothing the buyer asked for. A share that was recorded and left unsent by a crash is sent after the restart even if `CONTACT_CARD` was switched off in between.
- **Rule 19, the model learns the buyer's name** from their card, which every run is shown, once the buyer has told it and the card tool has kept it. Both first-text notes say that signing up gave no name and tell the model not to guess one. The model's rules say that the card's `email` was typed on the website, has not been checked, is never proof of who the buyer is, and is set on the website.
- **Rule 20, what is kept.** Beside the number, when it was last answered and a count, the row holds the key and the outcome of that answer and the time of the last text. Thirty days run from when the number was last answered, so a number that keeps writing is kept.
- **Rule 20, a refused answer.** An answer the provider clearly refused (a number that asked the line to stop, say) is not tried again inside the day, the same as one whose outcome is unknown.
- **Rule 20, the answer is not an outgoing action.** An action belongs to a customer, and this number is nobody's. The answer is recorded in the number's own row, with its key, before it is sent.
- **Rule 21.** The setting is `SIGNUP_REQUIRED`, `on` unless it is set to `off`. A second setting, `CONTACT_CARD`, says whether a card is set up for the line, and is `off` unless it is set to `on`.

## What is not in this version

- An account before the buyer's first text. Signing up only prepares the buyer's email address: the buyer becomes a customer when the buyer sends the first text, and until then nothing of theirs can be signed in to.
- The picture on the contact card. The card is set up for the line once, outside this code, when the picture exists.
- A real share of the contact card. The call to Linq is written from its documentation and has never run.
- Changing a search, the buyer's preferences, the Buying Pass, or deleting their data, on the account page. It shows searches and never changes them. Google sign-in is not built either. (Managing Plus, the cancel, the resume, Get Plus and the card, is on the page since 2026-12-01: "Managing Plus" above.)
- Showing the card Plus is charged to ("Visa ending 4242") or the next charge's amount. The page says when Plus renews or ends and offers "Change card"; it does not read the card from Stripe.
- **Known limit: the card page makes a new card set-up at Stripe on every load**, a reload and a HEAD among them. An unused set-up stays at Stripe, unconfirmed, and charges nothing.
- **Never run against Stripe:** the card page with Stripe.js and its fields, `confirmSetup` (called without a `return_url`, which Stripe's page asks for only for a payment method that redirects; the set-up takes cards only, whose bank step is a frame), the page under its header in a real browser (Stripe's guide lists no `style-src` for Stripe.js; whether its fields draw under `style-src 'self'` has not been seen), and Stripe's checkout sending the buyer back to `/account/plus/done`. The script has run only against a stand-in in `node:vm`.
- A sign-in for the owner of Ambaron to read conversations in production.
- Verifying the email address, sending anything to it, and changing it on the account page.
- A privacy policy and terms. The site's footer links to `/terms` and `/privacy`, which a later piece builds.
- Asking for a sign-in link in the chat for any reason but managing Plus. The one way in from the chat is rule 3's: the words of `docs/billing.md`, rule 11, and the `manage_plan` tool.
- **Known limit: a search over the plan's limit still reads "Watching".** After a move from Plus to Free, a buyer can have more active searches than Free allows; the scheduled check skips every one past the plan's limit, counted oldest first (`src/searches/check.ts`, in the claim), but that rule is written inside the claim and is no function the page can call, so the page does not copy it and still tags those searches "Watching". The tag the page would give them, once the rule is a function both can use, is "Not checked on Free".

## What cannot be tried on a developer's machine

The link is built from `PUBLIC_BASE_URL`. While that is `http://localhost:3000`, a texted link opens only on the machine the server runs on, not on the buyer's phone. A phone test needs the server at a public `https` address.

## Choices the user has not reviewed

- The pages are served by the application's own server, not a separate site.
- The link is texted only to a number that has already texted Ambaron, and the form does not say whether it has.
- Ten minutes for a link, thirty days for a session and fourteen days without use.
- Three links an hour and ten a day for one customer.
- A confirm button on the page the link opens, so that a link preview cannot sign anyone in.
- Signing in does not end the buyer's other sessions.
- The wording of the text and of the sentence beside the switch.
- The buyer can have a sign-in link texted from the chat only to manage Plus (rule 3, since 2026-12-01, the lead's design for managing Plus on the account page): a whole message of `docs/billing.md`, rule 11, or the `manage_plan` tool asks code to text one to the buyer's own number, inside the form's limits, which the two share. Until then the buyer could not ask for the link in the chat at all.
- Signing up asks for an email address and no phone number, and the address reaches the buyer's card, unverified, through a code in their first text. (The one email field is the user's choice, from the marketing page; the rest is the lead's design.)
- The browser that signed up is not signed in when the buyer's text arrives.
- A sign-up lasts a day.
- The fixed text to a number that has not signed up names no web address, and such a number is answered once a day.
- The words of a text from a number that has not signed up are not kept, and the number is kept for thirty days.
- Customers who existed before sign-up was required keep their accounts.
- Code writes the welcome, in fixed words, and answers the sign-up text alone. (The user's decision, 2026-11-28, which replaced the model's welcome; the wording of the welcome was given by the lead.)
- The wording of the prepared text and of the line after the card.
- The texting consent line on "One step left" and the fixed answer to HELP: their place was decided by the lead, and their words are for the owner to approve and for counsel.
- Managing Plus on the account page (2026-12-01; the owner asked for plan management on the account page, and the design is the lead's): "Cancel Plus" confirmed through a `<details>` that opens to one sentence and the real button, as the design's "Delete my data" does, with no script; "Keep Plus" and "Get Plus" drawn as the pill beside the plan's name, where the design draws "Manage plan", and "Change card" and "Cancel Plus" under the panel; a failed payment shown in place of every other control.
- The checkout for Plus offered as a page of ours with one plain link, "Continue to payment", and a way back, not as a redirect to Stripe.
- The card page: the one page behind a session that loads a script, with Stripe's own fields on a page of ours (not Stripe's hosted page), its header, and its words ("Change your card", the sentence that the fields are Stripe's, the sentence about script, "Save card" and the two problems).
- Every sentence of "Managing Plus" above and of its panels.
