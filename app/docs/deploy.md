# Deploying Ambaron

This is the runbook for putting Ambaron's server on the internet: every account Cameron creates, every setting he pastes and where it comes from, the order to do it in, and a check after each step. It was written on 2026-11-29. **Nothing in it has been done yet.** "What has never been run", near the end, is the list of what the first deploy will be the first to try.

Settings are named here and never shown. No value of a setting belongs in this file, in a commit, or in a message to a session.

## What will be running

- **One server** on Render, in Virginia: the web service `ambaron` that `render.yaml` at the top of the repository describes. It serves the website, takes Linq's and Stripe's webhooks, runs buyers' events and runs the scheduled work on its own timer. Nothing else runs anywhere: no queue service, no second process.
- **One database** on Neon, in N. Virginia (`aws-us-east-1`), with two branches: `production`, which the server uses, and `test`, which only the tests use.
- **The domain** `ambaron.ai`, pointing at the server. Dealer email, when the Buying Pass is switched on, uses the subdomain `deals.ambaron.ai`. Every address is a setting, so another domain is a change of settings and DNS, not of code.
- **The website,** served by the same server (`docs/site.md`, `docs/account.md`): the home page `/`, the pricing page `/pricing`, the out-the-door calculator `/calculator`, the privacy policy `/privacy` and the terms `/terms`, sign-up `/signup`, sign-in `/signin` and the buyer's account page `/account`. The two policy pages are **drafts**: each opens with a draft notice and is sent with `X-Robots-Tag: noindex` until the owner turns `POLICIES_DRAFT` off, which is a constant in `app/src/site/policies.ts` and not a setting, so it goes off by a change to the code, once he and counsel have approved the words (`docs/policies.md`). The pages' fonts, pictures, stylesheets and one script are files the server serves itself, under `/assets/`: nothing is loaded from a font host or any other site.

Free and the paid plans go live first (the owner plan only once `OWNER_SALES` is allowed in production). The Buying Pass, dealer email and dealer invites come later and have their own steps at the end, each marked with what it waits on.

## Who does what

- **Cameron** creates the accounts, registers the domain, pastes the settings and presses the buttons. Only he sees the values.
- **The lead session** runs the live proofs after each step that has one (a real text, a real checkout in Stripe's test mode), because a session may text a phone or reach a live service only as the lead and only with his go-ahead.
- **Nobody** opens an `.env` file to read it to a session, and no session is given a setting's value.

## The accounts

| Account                    | What it is for                                                                                          | Cost, as its price page read on 2026-11-29                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A domain registrar         | `ambaron.ai`. It was unregistered on 2026-11-27 and has not been checked since                          | the registrar's price for `.ai`, not looked up                                                                                                 |
| GitHub (exists)            | the repository `CameronIzadi/Ambaron`, and the checks that run after each merge                         | free: about 2,000 minutes of checks a month on a private repository                                                                            |
| Render                     | the server                                                                                              | $7 a month for the 512 MB service; $25 for the 2 GB one. The Hobby workspace itself is $0. A card is very likely needed (not stated on a page) |
| Neon                       | the database                                                                                            | Launch plan, no monthly minimum: about $19 a month for the smallest compute kept always on, plus $0.35 a GB of storage                         |
| OpenAI (exists)            | the models                                                                                              | by use                                                                                                                                         |
| Linq (exists)              | texting. The free tier carries 20 contacts, which is the size of the pilot; a paid line is $260 a month | free for the pilot                                                                                                                             |
| Visor (exists)             | car listings                                                                                            | by use, capped each day by `LISTINGS_DAILY_BUDGET_CENTS`                                                                                       |
| Stripe (exists, test mode) | The paid plans, and later the Buying Pass                                                               | Stripe's fees on each payment                                                                                                                  |
| Amazon Web Services        | the owner's alerts by email (step 12), and dealer email later                                           | by use; see `docs/dealers.md`                                                                                                                  |

About $27 to $29 a month for the server and the database at launch.

## The settings

Set on the server's Environment page in Render. The first seven are asked for when the service is first created, because `render.yaml` lists them as `sync: false`. The fixed ones (`AMBARON_ENV`, `QUEUE`, `QUEUE_WORKERS`, `STOP_GRACE_SECONDS`, `CLIENT_ADDRESS_HEADER`, `SIGNUP_REQUIRED`, `NODE_VERSION`) are in `render.yaml` with their values and need no typing.

| Setting                                                                                                                | What it is                                                                                                                         | Where it comes from                                                                                                                                    | Set at step |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| `PUBLIC_BASE_URL`                                                                                                      | the server's public address, `https://` and the domain, with no slash at the end                                                   | the domain of step 1                                                                                                                                   | 4           |
| `DATABASE_URL`                                                                                                         | the database's address                                                                                                             | Neon, the `production` branch, the **direct** address (step 2)                                                                                         | 4           |
| `AMBARON_VAULT_KEY`                                                                                                    | the key that seals sign-in links, approval links and plan links                                                                    | made on Cameron's own machine in step 3. Made once and kept: with a different key, every link already texted stops working                             | 4           |
| `OPENAI_API_KEY`                                                                                                       | the models                                                                                                                         | OpenAI's dashboard: a key made for the server, not the one on the laptop                                                                               | 4           |
| `LINQ_API_KEY`                                                                                                         | texting                                                                                                                            | Linq's dashboard                                                                                                                                       | 4           |
| `LINQ_FROM_NUMBER`                                                                                                     | Ambaron's own number, with `+` and the country code                                                                                | Linq's dashboard                                                                                                                                       | 4           |
| `LINQ_WEBHOOK_SECRET`                                                                                                  | proves a delivery came from Linq                                                                                                   | a stand-in made in step 3 at first; then the secret Linq returns when the webhook of step 6 is made                                                    | 4, then 6   |
| `LISTINGS`, `VISOR_API_KEY`                                                                                            | car listings. `LISTINGS` is `visor`                                                                                                | Visor's dashboard                                                                                                                                      | 9           |
| `PAYMENTS`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PUBLISHABLE_KEY`; the four `STRIPE_PRICE_OWNER_` ids | The paid plans. `PAYMENTS` is `stripe`. The keys together or none; the four prices together                                        | Stripe's dashboard; the webhook secret comes from the endpoint of step 10, the publishable key from Developers, API keys                               | 10          |
| `CONTACT_CARD`                                                                                                         | `on` only once Ambaron's contact card has been set up with Linq                                                                    | Linq                                                                                                                                                   | later       |
| `PHOTO_DELIVERY`                                                                                                       | how a car's photo reaches Linq: `upload` (the default with Linq's settings), the app reading it and uploading the bytes, or `link` | nowhere: leave it unset, or set `link` to hand Linq the photo's address (step 15)                                                                      | later       |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                                                                             | "Continue with Google". Both together or none; with none there is no button                                                        | Google Cloud console, the OAuth client of step 13. The secret is shown once, when the client is made                                                   | 13          |
| `BUYER_MAIL`, `BUYER_MAIL_FROM`                                                                                        | signing in by email. `BUYER_MAIL` is `ses`; `BUYER_MAIL_FROM` the address sign-in mail comes from                                  | an address on the domain verified in SES in step 14; the three `SES_` sending settings of step 12 serve it too                                         | 14          |
| `ALERT_MAIL_POSTAL_ADDRESS`                                                                                            | the sender's postal address, printed at the foot of every email to a customer (`docs/alerts.md`, "Alerts by email")                | a street or post-office-box address where Ambaron receives mail, on one line                                                                           | 14          |
| `SIGNUP_CAP`                                                                                                           | a limit on how many buyers can be signed up at once. Unset means no limit on sign-ups                                              | nowhere: leave it unset. Set it only on the day the texting provider's plan forces a limit on how many people can text the line (`docs/signup-cap.md`) | never       |
| `WAITLIST_INVITE_DAYS`                                                                                                 | how many days an invitation from the cap's list lasts, read only with a cap set                                                    | its default, 3; set it only to change that                                                                                                             | later       |
| `TEST_DATABASE_URL`                                                                                                    | not a setting of the server: a secret of the GitHub repository, for the tests                                                      | Neon, the `test` branch, the direct address (step 2)                                                                                                   | 8           |

Every other setting has a default that suits launch. `app/.env.example` lists them all with what each does. One of them is a promise to buyers: `TRACE_KEPT_DAYS` (30 unless set) is how many days after it was written a step of a run's trace becomes due to be deleted, and the privacy policy must state the same number. Housekeeping deletes at most 5,000 due steps a pass, oldest first, so after a long stop the oldest go first and the rest follow in the next passes, a minute apart.

**`HSTS_MAX_AGE_SECONDS`** is how many seconds a browser that has seen the site goes only to its `https://` address: every answer of the app's router carries it as `Strict-Transport-Security` while `PUBLIC_BASE_URL` is https (an answer the Node adapter gives before the router runs carries none), a year unless set (`docs/site.md`). An owner who wants to ramp it up, as OWASP's guide to the header describes, sets it lower for the first days (`86400`, a day, then `604800`, a week) and then removes the setting for the year.

**The check for settings, by name.** In the server's Shell page on Render, run:

```
node dist/settings-report.js
```

It prints the names of the settings that are set and never a secret's value, any name that looks like a misspelt setting (the server ignores a name it does not know, and says nothing), and then either that the settings check passed or the one sentence that says what is missing or wrong. The same check runs by itself at every deploy: a setting the server would refuse stops the deploy at its migration step, before anything takes traffic, with that sentence in the deploy's log.

What it cannot tell: whether a key is the right one. A wrong OpenAI key, a Linq key for another line or a database address for the wrong branch all pass it, and show only when the thing is used.

## The steps

Do them in this order. A site that is live early matters more than a finished one: Amazon asks for a live website before it lets dealer email out of its sandbox, and Stripe checks the business against one. Steps 1 to 7 put the site and texting on the public address. Everything after can follow in any order.

**Run every command that shows or takes a secret in a terminal of your own, never through an AI session.** A session sees whatever its terminal prints. That is steps 3, 6 and 8.

### 1. The domain

Register `ambaron.ai` at a registrar that lets you edit DNS records (an ALIAS or ANAME record at the top of the domain is the convenient kind; an A record works at any registrar). Nothing points anywhere yet.

Check: the registrar shows the domain as yours.

### 2. The database, on Neon

1. Create a project. Region: **AWS US East (N. Virginia)**, `aws-us-east-1`. Postgres version: **18**, which is Neon's default and the version every test here ran on.
2. The project comes with a branch named `production`, a database `neondb` and a role `neondb_owner`. The server uses those as they are: it makes its own second role, `ambaron_app`, by itself at the first deploy.
3. Open the production branch's compute settings (the branch, then its compute, then Edit) and set:
   - **Scale to zero: off.** The server looks at the database every few seconds, so it would never sleep anyway, and a sleeping database drops the server's connections.
   - **Size: 0.25 as the smallest and 0.5 as the largest.** The cap is what keeps a runaway loop from running up a bill.
4. Create a second branch: Branches, New branch, from `production`, named `test`, with "Current data". **Uncheck "Automatically delete branch after"**: it is checked by default with one day, and the tests need this branch to last. Leave its scale to zero on: it costs nothing while nobody is testing.
5. For each of the two branches, open Connect and copy the connection string with **"Connection pooling" switched off**. It is on by default, and the pooled address has `-pooler` in its host name. The address you want has no `-pooler` in it and ends in `?sslmode=require&channel_binding=require`.
   - `production`, direct: this is `DATABASE_URL`.
   - `test`, direct: this is `TEST_DATABASE_URL`.

The two addresses differ in their host name. Label them in the password manager so that they cannot be mixed up: the tests create and drop databases wherever `TEST_DATABASE_URL` points, and it must never be the production one.

Why the direct address: the migrations and the tests need one, and at this size the server is better on it too. The smallest compute takes 112 connections and the server opens at most 10, or 20 while a deploy overlaps.

Check: in Neon's SQL Editor, on the production branch, `select version();` answers with PostgreSQL 18. That shows the branch exists and its version, no more: whether Neon lets its owner role do what the migrations need is first seen at step 4.

### 3. Two keys made on your own machine

In your own terminal, twice:

```powershell
openssl rand -base64 32
```

- The first line it prints is `AMBARON_VAULT_KEY`. Put it in the password manager at once. It is made once: if it is ever lost or changed, every sign-in link and plan link already sent stops working, and nothing else breaks.
- The second is a stand-in for `LINQ_WEBHOOK_SECRET`, used only until step 6. The server will not start without some value there, and Linq can only be given the server's address once it answers. A random value means nobody can forge a delivery in the meantime.

Check: each line is 44 characters and ends in `=`.

### 4. The server, on Render

First, on GitHub: the branch `main` of `CameronIzadi/Ambaron` shows a file `render.yaml` at the top. It is there once the piece of work that wrote this runbook has been merged. Without it Render has nothing to read.

1. Sign in to Render with GitHub and let it see the repository `CameronIzadi/Ambaron`.
2. New, then Blueprint. Connect the repository, give the Blueprint a name, choose the branch `main`. Render reads `render.yaml` and shows one web service, `ambaron`.
3. It asks for the seven settings that `render.yaml` marks `sync: false`. Paste each from where the table above says. `PUBLIC_BASE_URL` is `https://ambaron.ai`. `LINQ_WEBHOOK_SECRET` is the stand-in of step 3.
4. Deploy Blueprint. The first deploy starts at once.

What happens, and what to look for in the deploy's log:

- The build installs, compiles and removes the development tools.
- The step before the deploy runs the migrations. It ends with `Migrations applied.` If a setting is missing or wrong it ends instead with `The migration failed:` and one sentence that names the setting.
- The server starts and prints `Ambaron is listening on http://0.0.0.0:` and a port. Render then asks `/health` and sends traffic once it answers.

Check, with the address Render gave the service (it ends in `.onrender.com`):

```powershell
curl.exe -sS https://THE-SERVICE-NAME.onrender.com/health
```

answers `{"ok":true}`. Then run the settings check from "The settings" above in the service's Shell page.

If the first deploy fails at the migration with a sentence about the role `ambaron_app`, or with `The migration failed:` and only a kind of error and a code, stop and give the line to the lead session. That step is where a hosted database first meets code that has only run on a database on one machine.

#### The host's emails to you

The server's own emails, once step 12 is done (`OWNER_ALERTS=ses`), are only about the faults on its list (`docs/owner.md`), never about the server itself. When something is wrong with the server, the email comes from Render, and only if Render's notices are on. Nothing else watches the server.

1. In Render, open the workspace's settings, then Integrations, then Notifications. (The way there is from Render's page on notifications, read on 2026-12-01; the screens themselves were not seen.)
2. Choose the level **Only failure notifications**, sent by email. Among what that level emails, as Render's page lists it: a build or deploy that fails, a running service that becomes unhealthy, and a service Render suspends because it "repeatedly fails to start and become healthy over a 24-hour period". The email that a service is healthy again is only in "All notifications", which also emails every deploy that works: the failure level is the one to have.
3. Render's page does not say which address the emails go to: every member of the workspace, or an address of its own. Look on that page which address it shows, and write it on the line below.

Render's notices go to: _not yet looked at_.

Check: the Notifications page shows "Only failure notifications" and an email address you read.

### 5. The public address

1. On the service: Settings, Custom Domains, Add Custom Domain, `ambaron.ai`. Render adds `www.ambaron.ai` as a redirect to it.
2. At the registrar, add the records Render shows:
   - at the top of the domain: an ALIAS or ANAME record to the service's `.onrender.com` name, or, where the registrar has neither, an A record to `216.24.57.1`;
   - `www`: a CNAME to the service's `.onrender.com` name;
   - remove any AAAA record on either name.
3. Back in Render, press Verify. The certificate is issued by itself after that. Render gives no time for it: minutes, usually.

Check:

```powershell
curl.exe -sS https://ambaron.ai/health
```

answers `{"ok":true}`, and `https://ambaron.ai` in a browser shows the home page with its one email field. Then open each page of the website once: `/pricing`, `/calculator` (type a price and a ZIP code, and an estimate appears under the form), `/privacy` and `/terms` (each opens with its draft notice), `/signup` and `/signin` (each shows its form), and `/account`, `/account/details` and `/account/privacy`, each of which sends a browser that is not signed in to `/signin`. Each page is drawn with its own fonts and pictures: a page in a plain browser font means a file under `/assets/` did not load, and goes to the lead session.

### 6. The Linq webhook

Now that the address answers, tell Linq where to deliver buyers' texts. In your own terminal:

```powershell
linq webhooks create --url "https://ambaron.ai/webhooks/linq?version=2026-02-03" --events "message.received,message.failed"
```

The `?version=2026-02-03` is part of the address: the server reads deliveries in that layout and refuses any other. The signing secret in Linq's answer is the real `LINQ_WEBHOOK_SECRET`. What the command prints was not seen when this was written: if the answer shows no secret, it is in Linq's dashboard under the webhook.

On the service's Environment page in Render, replace `LINQ_WEBHOOK_SECRET` with it and save. Saving starts a deploy.

Check: `linq webhooks list` shows the subscription with both events, and the deploy ends healthy. Whether Linq's deliveries are then accepted is what step 7 shows: until a real text has been answered, this step is not proved.

### 7. The first live proofs

These are the lead session's to run, with Cameron's go-ahead for each, because they text a real phone. They are the tests left over from 2026-11-28, now on the hosted server:

1. Sign up on `https://ambaron.ai` with an email, text the code from Cameron's phone, and get the fixed welcome. This is the first delivery signed by Linq's own servers, and the proof that step 6's secret and layout are right.
2. Ask for a car and get an answer. This is the first text answered by the worker pool on a hosted server.
3. Look in the server's log for one line that begins `account: the header named by CLIENT_ADDRESS_HEADER`. **If it is there, the setting names the wrong header for Render**, and every visitor is being held only to the limit on all sign-ups: tell the lead session.
4. Sign up once more from a different network (a phone off Wi-Fi). The lead then looks in the database at the two sign-ups' address marks, which are hashes and not addresses: two different marks mean the server tells visitors apart. The line of point 3 being absent shows only that the header held some public address, not that it was the visitor's. That `true-client-ip` is the right header was read from answers by Render's staff, not from Render's documentation, and this is where it is first seen.

Check: the welcome and one answer arrive on the phone, the log line is absent, and the two marks differ.

**There is no limit on sign-ups.** `SIGNUP_CAP` is not set, and the server starts without it: every visitor who types an email address gets a code, and every first text with a live code makes a customer (`docs/signup-cap.md`). Set it only on the day the texting provider's plan forces a limit on how many people can text the line, and only once the cap's two known limits are closed (a saved address has no end date and no way off; the contract says so). With it set, once every place is taken the next person to type an email address has it saved for an invitation instead, and the command that invites people in order **is not built yet**. A host that was once given `SIGNUP_CAP` keeps it until it is deleted there: Render keeps a value that the Blueprint no longer names, so turning the cap off means deleting the setting in the service's Environment page, not only leaving it out of `render.yaml`. For a day after a cap is turned off, the form's limits on sign-ups still count the rows the cap's list made that day.

### 8. The checks on GitHub

`.github/workflows/checks.yml` runs the tests on GitHub, on Linux, once a day on `main` and whenever it is started by hand, never on a merge: once on the in-process database, once on a PostgreSQL the job starts for itself. Both suites are run on the lead's machine before every merge, so this is the proof on another system, and a run costs about half an hour of the account's Actions minutes. Neither needs anything from you. A third job runs them on Neon's `test` branch once the repository knows its address. In your own terminal:

```powershell
gh secret set TEST_DATABASE_URL -R CameronIzadi/Ambaron
```

It asks for the value: paste the **`test`** branch's direct address from step 2, never production's. The value is encrypted on your machine before it is sent and cannot be read back.

The two jobs on a real server leave out one test file, `test/eval.test.ts`, and each prints one line that names it and says why: the eval's own tests make in-process databases of their own and never ask the server, so a server run proves nothing more by them, and they took nine minutes there. They still run in the first job, as in every `npm run check` (`vitest.config.ts`, `test/left-out.ts`).

Check: start it by hand (the Actions page, "Checks on Linux", "Run workflow" on `main`; or `gh workflow run checks.yml -R CameronIzadi/Ambaron --ref main` in your own terminal) and, about half an hour later, the Actions page shows that run with three green jobs. Open the third, "Tests on the hosted test branch": its step "Run the tests on the hosted test branch" must have run. Before the secret is set that job is green too, and its one step says the hosted database was NOT tested: green there means nothing by itself. A failure sends an email from GitHub and holds nothing.

The lead session can also have the same tests run on the `test` branch from this machine, once, to see the hosted database take the migrations as an owner that is not a superuser. Cameron runs it in his own terminal, from the `app` folder, so that the address is never in a session's sight:

```powershell
$env:TEST_DATABASE_URL = [System.Net.NetworkCredential]::new("", (Read-Host -AsSecureString "The test branch's direct address")).Password
npx --no -- vitest run --maxWorkers=4
Remove-Item Env:TEST_DATABASE_URL
```

`Read-Host -AsSecureString` shows dots in place of what is pasted. The last lines the tests print (how many passed) are what to give the lead.

### 9. Listings

On the service's Environment page add `LISTINGS` with the value `visor`, and `VISOR_API_KEY`. Saving starts a deploy.

Check: the settings check lists both names and passes; then the lead session saves a search from the phone and gets cars.

### 10. Payments, in Stripe's test mode first

**Do this before any real buyer is on the server, or leave it until live mode.** While test keys are in place, anyone who chooses a plan is bound to a customer in Stripe's test mode, and a test payment gives them the plan for real. Putting the live keys in later does not undo that: the server would go on asking Stripe about a test customer with a live key, and be refused. No command clears such a binding today. So the proof below is run by the lead with one buyer of its own, and before live keys go in the lead removes that buyer's billing row and sets their plan back by hand in the database. That is a gap, listed at the end of this file for Cameron.

1. In Stripe's dashboard, in the test environment that holds the plans' prices, add a webhook endpoint (under Developers; the dashboard's labels were not checked) at `https://ambaron.ai/webhooks/stripe`, for these events:
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.paid`, `invoice.payment_failed`, `setup_intent.succeeded`. The last is how a new card is given to a subscription when the buyer's browser closed after Stripe took the card on the account's card page and before the page came back (`docs/billing.md`, "The webhook").
   Make the endpoint with the API version `2026-11-18.endive`, the one every request of the server's sends (`STRIPE_API_VERSION` in `src/billing/stripe.ts`): a delivery is written in its endpoint's version, not the request's. The live endpoint is made with the same version.
2. The endpoint's signing secret is `STRIPE_WEBHOOK_SECRET`. It is not the secret that `stripe listen` printed on the laptop: each endpoint has its own.
3. Make the owner plan's two products and four prices in Stripe (Stripe's "How products and prices work": a product for each size, a price for each interval): the plan for fewer cars (Plus) at $30 every 3 months (`interval=month`, `interval_count=3`) and $90 a year, the plan for more cars (Family) at $50 every 3 months and $150 a year, the amounts the server tells buyers (`OWNER_SMALL_QUARTER_DOLLARS`, `OWNER_SMALL_YEAR_DOLLARS`, `OWNER_HOUSEHOLD_QUARTER_DOLLARS`, `OWNER_HOUSEHOLD_YEAR_DOLLARS`). The Buying Pass's one-time price (`STRIPE_PRICE_PASS`) is $100, the amount in `PASS_PRICE_DOLLARS`. The server does not compare any of them with Stripe's.
4. The publishable key is `STRIPE_PUBLISHABLE_KEY`: in Stripe's dashboard, under Developers, API keys, the one labelled "Publishable key" (the dashboard's labels were not checked), which starts `pk_test_` in test mode and `pk_live_` in live mode. Stripe says it is safe to expose: it is written into the account's card page for Stripe's own card fields, and can make no charge. It must be of the same mode as the secret key, or the server refuses to start, naming both settings.
5. On the service's Environment page add `PAYMENTS` with the value `stripe`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_PUBLISHABLE_KEY` together, and the four `STRIPE_PRICE_OWNER_` ids together. The keys, the prices and the endpoint must all be in the same test environment of the Stripe account: a price from another one is refused.

Before live mode, check in Stripe's dashboard that the retired Plus price has no live subscription, and archive that price: the server reads only the owner plan's four prices, so a buyer still on Plus would read as Free and could not cancel from the account page (`docs/billing.md`, "Known limits").

Stripe's customer portal needs no set-up: nothing in the server uses it any more. A paid plan is cancelled, kept and given a new card on the account page (`docs/billing.md`, "Managing a plan on the account page").

Check: the settings check; then the lead session signs in to the account page and presses one of the four "Get" buttons, and a second press opens the same checkout page (one payable checkout a buyer); pays with Stripe's published test card, and the plan changes; then texts `manage plan`, signs in through the link, and on the account page cancels the plan, keeps it again, and changes the card with another of Stripe's test cards; then cancels, and the plan goes back when the period ends in Stripe's test clock or is ended there by hand. These are the first deliveries signed by Stripe's own servers, and the first time cancelling, keeping a plan, changing the card, reading a checkout and reading a subscription's card have met Stripe. Cancelling a subscription whose payment is overdue at once (`DELETE /v1/subscriptions/{id}`) needs a renewal that fails, which Stripe's test clock and its test card that declines later can make; it is not part of this check.

Live mode is the same four Stripe settings from Stripe's live side and a second endpoint there, after Stripe has verified the business and after the test buyer's binding has been cleared. It is not done until Cameron says so.

### 11. What waits, and on what

- **A business mailbox on `ambaron.ai`.** Cameron will likely write to dealers from one. Its provider is not chosen. When it is, the provider's own MX, SPF and DKIM records go at the top of the domain. One DMARC record at `_dmarc.ambaron.ai` then covers the mailbox and `deals.ambaron.ai` together unless `deals` is given its own, so the two sets of records have to be written to agree: add the mailbox's records first, and write the DMARC record once, for both.
- **Dealer email, on `deals.ambaron.ai`.** It waits on the Buying Pass being switched on, on Amazon's approval, and on counsel's review of the pass's terms. The steps are in `docs/dealers.md`, "Setting up Amazon SES": do them from there, where each step says whether it was confirmed on one of Amazon's pages. In short, four kinds of DNS record, all for Amazon SES in one region: the three DKIM records SES issues for `deals.ambaron.ai`; an MX and an SPF record for a mail-from subdomain such as `mail.deals.ambaron.ai`; the DMARC record above; and an MX on `deals.ambaron.ai` itself for mail coming in. No A record. The server's settings for it (`DEALER_EMAIL`, `DEALER_EMAIL_DOMAIN`, `DEALER_EMAIL_FROM_NAME` and the `SES_` ones) are given all together or not at all, and `DEALER_EMAIL` stays `off` until then. One point of order those steps do not make: the server answers Amazon's request to confirm its subscription only once those settings are in place and deployed, so they go in before the subscription is made. And each SNS topic (the inbound one, and the events one when it is another) is set to sign with SignatureVersion 2 before it is subscribed, with `aws sns set-topic-attributes --topic-arn <ARN> --attribute-name SignatureVersion --attribute-value 2`: a topic signs with version 1 (SHA1) unless set otherwise, and the server refuses version 1, so a topic left at it never has its subscription confirmed (`docs/dealers.md`, "Setting up Amazon SES", step 12). Nothing of it has met Amazon.
- **Dealer invites.** An invite link is made by a command, never by a page: `npm run dealers`, in the repository since 30 November 2026. **Send no invite yet:** the page behind an invite link (`/dealer-invite/<token>`) and the page that confirms an address (`/dealer-confirm/<token>`) are part of the website that is still being built, so until that is deployed a link leads nowhere. It is run from a checkout of the repository on Cameron's machine, with `npm install` done, not on the server, and it writes to the production database. Its settings are five lines in a file of their own outside the repository, which an AI session is never asked to open: `AMBARON_ENV` (`production`), `DATABASE_URL` (the owner login the server migrates with, the direct address), `PUBLIC_BASE_URL` (`https://ambaron.ai`: the link is built from it), `LISTINGS` (`visor`) and `VISOR_API_KEY`. No vault key is needed. Every verb takes `--settings` with that file's path, and the first line it prints says, in names only, where it writes. The verbs, their exact arguments and what each prints are in `docs/dealers.md`, "The command": copy a command from there, not from memory. In short: `find` lists the stores that match a name or a website and chooses none; `invite --dealer <id> --to <address>` makes one link for the address he is writing to; `list` shows what is open; `withdraw` takes a store off; `confirm` is his alone, refuses to run unless a person is at a terminal, and asks for the dealership's name to be typed back. The session that reads his mailbox may run every verb but `confirm`, with `--json`; it writes a draft with the link, and Cameron reads the draft and presses send. No code sends an invitation. A store's lookups go through the listings provider and count against the day's listings budget. The command does not migrate. It has met no live service.
- **Stripe's live mode,** on Stripe's verification of the business.
- **The Buying Pass's sales** (`PASS_SALES`). Production refuses to start with it on until dealer outreach is built.
- **A second Linq line.** One line carries the pilot's 20 contacts free, and about 2,800 buyers when paid for. Nothing in the code shares buyers across lines.

### 12. The owner's alerts by email

Some things only Cameron can fix: a dealer's confirmation email that did not go out, or the day's budget for car listings used up. The server keeps each such fault in a list (`npm run faults`), and with this step, `OWNER_ALERTS=ses`, it also emails him each fault on that list once, through Amazon SES, the mail provider already planned for dealers. So is the model provider refusing the server's requests twice in a row for a cause of ours, the key, the quota or a model's name (`model_provider_refusing`, once a day), which is the sign that every buyer's text is failing while `/health` stays healthy. So is every event given up on after its last try (`event_given_up`), whose email names the event: `npm run faults -- event <id>` shows its kind and the stored reason. A buyer's deletion that has not finished after an hour is on the list too, as `deletion_stuck`; it is raised by the deletion function, which lands with the next piece, so nothing raises it yet. `docs/owner.md` says what a fault is and what the email holds: the fault's name, two fixed sentences and one id of ours, never anything about a buyer or a dealer.

**What it costs.** No new vendor and no monthly fee. SES charges for each email sent: $0.10 for 1,000 on aws.amazon.com/ses/pricing as read on 2026-11-30, so a handful of alerts costs a fraction of a cent.

**This does not wait for dealer email, the domain or Amazon's approval.** From AWS's own pages, read on 1 December 2026: a new SES account is in the "sandbox", where it "can only send mail to verified email addresses and domains", at most 200 messages in 24 hours and one a second; and the address an email comes from has to be verified too. A single email address is verified by clicking the link in the email SES sends to it, with no DNS record. So Cameron verifies his own address and the alerts go from it to it. Sending needs no receiving set-up (SendEmail's page names none), so it works with `DEALER_EMAIL` off.

1. In the AWS console, open Amazon SES in the region the server will use (`us-east-1`, beside the server and the database). Under Configuration, Identities, choose Create identity, then Email address, and enter his own address. SES emails that address a link: click it within 24 hours. The identity then shows as Verified. SES treats the part before the `@` as case-sensitive, so type the address exactly as it will be set.
2. In IAM, make a user for the server with an access key that is allowed to send email with SES, and nothing more. The code review read the action `ses:SendEmail` on AWS's list of SES actions (docs.aws.amazon.com/service-authorization/latest/reference/list_ses.html); we have not read that page ourselves, so check the name there. The access key id and its secret are shown once. Paste them only into Render.
3. On the service's Environment page add: `OWNER_ALERTS` with the value `ses`; `SES_REGION` (`us-east-1`); `SES_ACCESS_KEY_ID`; `SES_SECRET_ACCESS_KEY`; `OWNER_ALERTS_TO` and `OWNER_ALERTS_FROM`, both his verified address. Leave the other `SES_` settings out while `DEALER_EMAIL` is `off`: the server refuses them then. Saving starts a deploy.
4. Later, once `ambaron.ai` is verified in SES as a domain (the dealer email steps), `OWNER_ALERTS_FROM` may become an address on it, such as `alerts@ambaron.ai`, and `OWNER_ALERTS_TO` stays his own. Never an address on `ambaron.com`, which belongs to someone else: the server refuses one.

Check: the settings check lists the six names and passes. Then, from a checkout on his own machine, with a settings file holding `AMBARON_ENV` (`production`) and `DATABASE_URL`, run `npm run faults -- --settings <that file>`. Its first line says which database it reads. Each fault shows its state: `sent` when SES took the email, `refused` with a word when SES turned it down (which word a wrong key or an unverified address gives was not stated on the pages read), `unknown` when it is not known, and `listed` for a fault stored while `OWNER_ALERTS` was off, which is never emailed afterwards. A refused or unknown email is never sent again, so after fixing a setting, read the list rather than wait for a second email. With nothing stored it prints `No fault is stored.` It prints the newest 200, and when more are stored its last line says how many older ones are not shown; `npm run faults -- --all` prints every one.

5. **The AWS account's own email address must be one he reads.** When AWS reviews or pauses SES sending for the account, its SES pages (read on 2026-12-05) say it tells the account by email, on the SES dashboard and as an AWS Health event. A paused account refuses the alerts' own email as well, so this server cannot tell him then: the fault is only in `npm run faults` (`docs/owner.md`, "The list as built"). In the AWS console, under the account's settings, check that the account's email address, and any alternate contact set there, is an inbox he reads; which notices go to which contact was not read on a page.

Three things to know:

- **A paused AWS account stops these emails too.** Dealer email, sign-in codes by email and these alerts all go through the one SES account, so a pause refuses all three. The server stores `dealer_mail_refused` or `sign_in_mail_refused` once a day, and the alert for it is refused; AWS's own email to the account's address (step 5) is what reaches him. Nothing is sent another way.
- **One email a minute for each server.** Each server sends at most one fault a housekeeping pass. During a deploy the old and the new server overlap for about a minute and can each send one. SES's sandbox allows one message a second; a request it throttles is read as an unknown outcome and never sent again, so that fault stays in the list as `unknown`.
- **Turning the alerts on.** A fault raised while `OWNER_ALERTS` was `off`, which the old server's pass had not yet marked `listed`, is emailed by the new server. Faults already `listed` are not.

**Nothing of this has met AWS.** The code was written from AWS's pages and has sent no email.

A buyer's deletion that is stuck (`docs/deletion.md`) is one of these faults, raised once when a deletion has not finished `DELETION_STUCK_MINUTES` after it was asked (60 by default; leave it unset). The email names the deletion's id only: `npm run deletions -- --settings <that file>` lists every unfinished deletion with the step it stands at and our word for why it waits, and housekeeping keeps carrying each one on by itself.

### 13. Google sign-in

"Continue with Google" on the sign-in and sign-up pages, and "Connect Google" on the account page (`docs/account.md`, "Signing in with Google"). It needs an OAuth client made in a Google Cloud project of Cameron's own, and its two values on the server. The table it uses (`google_accounts`), the column that ties a session to a Google account (`web_sessions.google_account_id`) and the one that ties a code to it (`signups.google_account_id`) come with the migrations of an ordinary deploy, on or off. The server asks Google for nothing until a visitor presses a button. **Set the two values only once the deploy that carries Google sign-in has finished**, never in the same deploy: the version before it, which serves until the new one is up and for a minute after, does not know Google accounts (it would take a Google code as a typed one and ask nothing, open nothing for a Google session, and fail a deletion's last step), and with the settings unset no Google code or session exists while it runs (`docs/account.md`, "Known limits"). Do it after step 5, once `https://ambaron.ai` answers, because the redirect address must be the public one.

What was read and what is from memory: the steps below follow Google's pages as they were read on 2026-12-01 (developers.google.com/identity/openid-connect/openid-connect, developers.google.com/identity/protocols/oauth2/web-server, support.google.com/cloud/answer/13463073 and 15549945). The console's menu names and the exact fields of the consent screen are **from memory** and were not checked against the console itself: where a label differs, follow the console.

1. **A project.** In the Google Cloud console (console.cloud.google.com), signed in with the Google account that will own Ambaron's sign-in, make a new project named for Ambaron. No billing account is needed for sign-in (from memory).
2. **The consent screen** (under "Google Auth Platform", in its "Branding" and "Audience" pages; earlier "OAuth consent screen"; from memory). The audience is **External**, which Google's page describes as available to any user with a Google Account. The app's name is Ambaron; give a user support email and a developer contact email that Cameron reads; the authorised domain is `ambaron.ai`, the home page `https://ambaron.ai` and the privacy policy `https://ambaron.ai/privacy` (from memory for the exact field list). The scopes are `openid` and `email` only. Google's page says an app that asks only for non-sensitive scopes does not have to complete the app verification process, and these two are the sign-in scopes the console marks as non-sensitive (from memory for the console's own labelling). Showing the app's name and logo on Google's screen needs Google's lighter brand verification ("may be subject to verification before its name and logo are displayed"); until it is done, Google's screen may show the domain instead.
3. **Publishing status.** A new app is in **Testing**, where by Google's page it is limited to up to 100 test users added by hand, and their consent lasts seven days, except for an app that asks only for name, email address and profile, which is exempt from both. Ambaron asks for `openid email` only, which is that case, so Testing would work for the pilot's test users; but anyone not on the list is refused by Google. Press **Publish app** (moving it to "In production") before the first real buyer: Google's page then says it is "available to any user with a Google Account".
4. **The OAuth client.** Under Credentials (or "Clients" in Google Auth Platform), create an OAuth client ID of type **Web application**. Under Authorised redirect URIs add exactly one address: `https://ambaron.ai/auth/google/callback`, the origin of `PUBLIC_BASE_URL` followed by `/auth/google/callback`, with no slash at the end and nothing after it. The server refuses to turn Google sign-in on when `PUBLIC_BASE_URL` has a path, a query or a fragment (`https://ambaron.ai` and `https://ambaron.ai/` are both fine). Google's page says the address must match exactly, must use https and cannot contain a fragment. Leave Authorised JavaScript origins empty: no page loads anything from Google. For a local run, a second address `http://localhost:3000/auth/google/callback` may be added (Google exempts localhost from https); never add any other host.
5. **The two values.** Google then shows the client ID (it ends in `.apps.googleusercontent.com`) and the client secret. Google's page: "Your application's client secret will only be shown after you create the client" (newer consoles show it once and never again; from memory). Copy both straight into Render, never through an AI session: on the service's Environment page add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` together. The server refuses to start with only one of them, naming both. Saving starts a deploy.
6. **The host's request log.** The return from Google comes back to `/auth/google/callback?code=...&state=...`. Ambaron never logs that address, but a host that keeps the addresses of public requests in its own log keeps the code and the state with them (Render documents request logs with the path for Pro workspaces and above; not checked against Render's dashboard). Before turning Google sign-in on, look at Render's log settings for the service: if its request log keeps the query, leave it off for the service or accept that a code, already used, sits in that log.

Check: the settings check lists both names and passes. Then, with a phone that texts Ambaron's line, a browser that is not signed in to Ambaron, and a Google account that has never signed in to Ambaron in this database:

- On `/signup`, press "Continue with Google": it opens Google's own page and, after choosing that Google account, comes back to Ambaron's "One step left", which says "Signed in with Google as" and that account's address. That return is the first meeting of the code with Google: if it answers "Google did not sign you in" instead, the server's log has one line that says why, beginning either `google: a return from Google was not finished:` (followed by a reason) or `google: GET /auth/google/callback failed` (followed by an error's class); take that line to the lead session. (A connect returned to another session than the one that pressed the button answers that page with no line.) Two things the first sign-in shows that the tests could not: **that Google's ID token carries its issuer as `https://accounts.google.com`**, which the library compares exactly (Google's page allows `accounts.google.com` as well; from memory, its code flow sends the first), and **that the redirect address matches** (a mismatch shows on Google's own page as `redirect_uri_mismatch`, before Ambaron sees anything: compare the address in step 4 with `PUBLIC_BASE_URL` letter by letter).
- From the phone, send the prepared text with the code the page shows (the button, the QR code or the text written out; the code works for 15 minutes, `GOOGLE_CODE_LIFE_MS`, and a load of the page makes a new one). Ambaron answers with its welcome when the number is new, and then asks, in one text that names that Google account's address, to reply YES to connect it to this number. Check that the address in the text is the one Google showed. This is the first time that question has met the texting provider: if it does not arrive, or arrives without the address, take the time to the lead session.
- Reply YES: Ambaron answers that it is connected. Press "Replied YES? Continue to your account" on the page: the account opens on its Plan view. Press "Account" in the list at the left: the "This browser" row reads "Signed in with Google as" and the address, and the "Google" row reads the address, with Disconnect.
- Sign out, then press "Continue with Google" on `/signin`: the account opens again at once. Then press Disconnect on its Account view: the browser goes to the sign-in page, which says "Google is disconnected from your account. Sign in with a link texted to your phone.", since its own session ended with the Google account. Sign in with a texted link, open the Account view, press "Connect Google", choose the same Google account at Google, and the browser comes back to the Account view, whose "Google" row shows it connected again, in one round trip.

To turn it off, remove both settings: the buttons go and the routes answer 404. Google accounts stay stored, and sessions a Google sign-in started stay good until they end as any session does; a Google account signs in again when it is turned back on.

### 14. Signing in by email

A person signs in by typing their address and then a six-digit code Ambaron mails to it, and a buyer can prove the address on their card the same way (`docs/account.md`, "Signing in by email"). The mail goes through Amazon SES, through a sender of its own, from an address of its own. The table it uses (`email_codes`) comes with the migrations of an ordinary deploy, on or off. **Set `BUYER_MAIL` only once the deploy that carries email sign-in has finished**, never in the same deploy: the version before it, which serves until the new one is up and for a minute after, reads an account opened by a code as a Google account with no address.

**What it costs.** No new vendor and no monthly fee: the same AWS account, keys and region as step 12. SES charges for each mail: $0.10 for 1,000 à la carte, or $0.16 on the Essentials plan new accounts start on (aws.amazon.com/ses/pricing, read on 2026-12-01), so a sign-in costs about a hundredth of a cent.

**Why this one waits on AWS, where step 12 does not.** Step 12 mails one verified address, its owner's. A sign-in code goes to any person's address, and from AWS's own pages, read on 2026-12-01, a new SES account is in the "sandbox", per region, where it "can only send mail to verified email addresses and domains", at most 200 messages in 24 hours. So until AWS grants production access, only Cameron's own verified addresses can sign in by email. AWS gives "an initial response to your request within 96 hours", and says a verified domain first "helps to get your production access request approved faster". Steps 2 to 4 below can run at the same time; DNS can take up to 72 hours.

1. **The region** is step 12's (`us-east-1`): the sandbox, identities and quotas are per region.
2. **The sending domain, with Easy DKIM.** In SES, under Configuration, Identities, create a domain identity. AWS's pages advise a subdomain for each kind of mail ("Unique subdomains develop their own reputations"), so the lead's suggestion is a sign-in subdomain such as `mail.ambaron.ai`, apart from the dealer mail's `deals.ambaron.ai`; a verified `ambaron.ai` would cover its subdomains too. Leave Easy DKIM on (2048-bit is the default) and publish the three CNAME records SES shows at the DNS host.
3. **A custom MAIL FROM subdomain** for that identity, used for nothing else and not one mail is sent from (such as `bounce.mail.ambaron.ai`): one MX record `10 feedback-smtp.us-east-1.amazonses.com` and one TXT record `"v=spf1 include:amazonses.com ~all"`.
4. **DMARC:** a TXT record at `_dmarc.ambaron.ai`, starting at `p=none`, as AWS advises before quarantine and then reject.
5. **Bounces and complaints.** AWS requires some way of hearing them before it sends at all; email feedback forwarding is on by default. Check that the account-level suppression list is on for bounces and complaints (the default for accounts made after November 2019): a send to a listed address is accepted and not delivered. Keep bounces under 2% and complaints under 0.1%: AWS reviews an account at 5% bounces or 0.1% complaints, and may pause it at 10% or 0.5%. The day's ceiling, `BUYER_MAIL_DAILY_MAX` (1,000 unless set), is what keeps a flood of made-up addresses from spending that.
6. **Production access.** In SES, request production access: mail type "Transactional", the website `https://ambaron.ai`, contact addresses, and the acknowledgement that mail goes only to people who asked for it and that bounces and complaints are handled. Details cannot be edited while AWS reviews it. Until it is granted, verify each address that should be able to sign in, as step 12 verified his.
7. **The settings.** On the service's Environment page add `BUYER_MAIL` with the value `ses` and `BUYER_MAIL_FROM`, an address on the verified domain (such as `signin@mail.ambaron.ai`; AWS advises against a no-reply address). The three `SES_` sending settings are step 12's and are shared. Leave the other `SES_` settings out while `DEALER_EMAIL` is `off`: the server refuses them then. Never an address on `ambaron.com`, which belongs to someone else: the server refuses one. The IAM user of step 12 needs nothing more: its one action, sending email, is what sign-in mail uses. Saving starts a deploy.

Check: the settings check lists the names and passes. Then, in a browser that is not signed in, type an address SES will deliver to (while in the sandbox, a verified one) on the sign-in page: the mail's subject is "Your Ambaron sign-in code", and the code it holds, typed on the page within ten minutes, signs the browser in. That is the first meeting of this code with SES. If no mail comes, the server's log has one fixed line, `email sign-in: the mail provider refused a code's mail: HTTP <status>, code <number>` (a refusal) or `email sign-in: a code's mail has an outcome that is not known, and is not sent again`; take it to the lead session. A refused or unknown mail is never sent again: press "Send a new code" after a minute.

**Nothing of this has met AWS.** The code was written from AWS's pages and has sent no mail.

Since 2026-12-06 production needs `BUYER_MAIL` to be `ses`: the website and email are the free way in, and an account is made by a mailed code or Google with no phone (`docs/account.md`, rules 49 to 53). The server refuses to start in production with it `off` or `stand-in`, and `render.yaml` sets it, asking for `BUYER_MAIL_FROM`, `ALERT_MAIL_POSTAL_ADDRESS` and the three `SES_` sending settings by hand. Production also refuses to start with buyer mail on and no `ALERT_MAIL_POSTAL_ADDRESS`, since every email to a customer carries it. So the email way in can be turned off only outside production, by setting `BUYER_MAIL` to `off` (and removing `BUYER_MAIL_FROM`, which the server refuses with mail off): the routes then answer 404. Accounts a code opened stay, with the address proved on them, and their sessions stay good until they end as any session does.

### 15. Car photos uploaded to Linq

`PHOTO_DELIVERY` is `upload` by default wherever Linq's settings are given: the app reads each car's photo and uploads the bytes to Linq (`docs/listings.md`, "Photos sent as bytes"). The owner turned it on on 4 December 2026 and has asked the listings provider whether its licence allows reading a photo and passing it on. The app deletes every upload at Linq once its text is delivered or has failed, and otherwise 48 hours after the send, by one request each. Set `PHOTO_DELIVERY` to `link` on the Environment page to go back to handing Linq the photo's address.

Check after the first deploy: a text with a car reaches a phone with its picture, and the server's log has no line `outbox: text ... sent with pictures left out before sending` for it. A line that names a host and "refused by its host" means that dealer's photo host refuses the hosted server too. A line `outbox: picture ... at the texting provider: ...` means Linq did not delete that picture, with Linq's status, code and trace id to ask Linq's support about it.

## Deploying a new version

`render.yaml` sets `autoDeployTrigger` to `off`: a merge into `main` deploys nothing by itself. Before a deploy, start the checks on GitHub by hand as step 8 says and read their result: deploy only from a commit whose run is green. Then open the service in Render and start a manual deploy of the latest commit. The label of that button was not checked when this was written.

At each deploy Render builds, runs the migrations, starts the new server, waits for `/health`, moves traffic, and a minute later tells the old server to stop. The old server finishes the texts it is answering for up to 50 seconds (`STOP_GRACE_SECONDS`), then puts back what is still unfinished for the new server to take within seconds, and exits. One kind of work is not handed over: a buyer's event whose text was being sent at that very moment keeps its hold, and the new server takes it ten minutes later, once the text's outcome has been settled as unknown. Its log ends with `Stopped: all running work finished.` or with one line that counts what was handed over, what was kept and whether a housekeeping pass was cut off. If the old server's log ends with neither, Render ended it before it was done, and its work waits the ten minutes. `maxShutdownDelaySeconds` in `render.yaml` is 60 and must stay at least five more than `STOP_GRACE_SECONDS`.

Changing a setting on the Environment page starts a deploy as well.

The dealer-email fixes' migrations, 0049 to 0052, are applied at the first deploy, with no older server running, and are not written for an overlap (the Sol review of 2026-12-05, items 5, 10 and 13 and the second half of item 8): an older server that writes dealers, dealer emails or a pass's dealers while they run may write a row the new checks and the new sender rule would refuse, or be refused by them. If a server that runs the dealer channel is ever deployed before them, apply them with that server stopped.

When Cameron wants merges to deploy by themselves, `autoDeployTrigger` can be `checksPass`: Render then deploys a commit on `main` only after the checks on GitHub have passed for it. That needs the workflow to run on every push to `main` again, which was stopped on 30 November 2026 for what it costs in Actions minutes; the two go together.

## When something goes wrong

- **A deploy stops at the migration.** The version that was running still is, and buyers notice nothing. The database is usually unchanged; it can have been migrated all the same, when the failure came after the migrations and before the step ended. The log's last line says why, in one sentence. A sentence that names a setting is fixed on the Environment page. A sentence about the role `ambaron_app`, or the words `The migration failed:` followed by a kind of error and a code, goes to the lead session as written.
- **The new server never becomes healthy.** Render gives it 15 minutes and then cancels the deploy; the old version keeps serving. `/health` answers yes or no on two things: whether the server reached its database within two seconds, and whether its scheduled work has moved on in the last `HOUSEKEEPING_SILENT_MINUTES` (15 unless set). A new server has those minutes before its scheduled work must have moved on. With the default of 15, Render's own 15 minutes for a deploy run out first, so at a deploy only the database can make it unhealthy. With `HOUSEKEEPING_SILENT_MINUTES` under 15, a new version whose scheduled work hangs from its first pass turns unhealthy before Render's 15 minutes are up, and Render cancels that deploy and keeps the old version.
- **The running server turns unhealthy.** After 15 seconds Render stops sending it traffic, and after a minute restarts it, with an email to you if its notices are on (step 4, "The host's emails to you"). `/health` says no for one of two reasons, and its answer never says which: the log does.
  - **The database did not answer.** The log shows a line that begins `health: the database`. If the database is down, a restart does not help: look at Neon's status first.
  - **The scheduled work has stopped while the server still answers.** The scheduled work is what checks searches, sends what was written down and not sent, and finds buyers' texts that no run has picked up. The log shows, once a minute while it lasts:

    `health: the scheduled work has not moved on within its limit, so this server answers unhealthy`

    It means nothing of that work has moved on for `HOUSEKEEPING_SILENT_MINUTES` (15 unless set). Moving on is one piece of the work ending: one search checked, one text sent, one buyer's plan asked about, one step of the pass. Each such piece waits on a provider for a few minutes at the most, so a pass that is only slow, because a provider answers slowly, keeps moving and stays healthy, however long the whole pass takes; what turns it unhealthy is work that has stopped. The restart is the cure Render applies by itself. If the work moves on before the restart, the log shows `health: the scheduled work moves on again` and the server is healthy once more.
  - **After a restart the new server counts as healthy for `HOUSEKEEPING_SILENT_MINUTES`** before its scheduled work must have moved on. So a server whose scheduled work hangs at every start is restarted about once in that many minutes plus one, each time with Render's email, and never faster than that for this reason. A restart because the database did not answer comes as it always did, a minute after the check began to fail. Several such emails in a row are a fault for the lead session: give it the log's lines from just before each restart.
  - **While it is unhealthy Render sends it no traffic,** so until the restarted server answers, a webhook from Linq or Stripe is refused. Whether the provider sends it again later is the provider's own rule, which this runbook has not checked.
- **Going back a version.** Deploy the earlier commit again from the service's page (Render has a rollback for this; where it is was not checked). Code is undone by that and the database is not: a migration is never run backwards. So go back only to a version that already had every migration the database has had, and ask the lead session when in doubt. One migration so far removed something (an old table, long before hosting).
- **Restoring the database.** Neon: the branch, then Backup & Restore, then Restore from history, to a moment in time. It overwrites the branch and keeps the state before as a branch of its own. The history kept is one day unless changed (Settings, Postgres, History window: up to seven days on this plan, billed by size).
- **Logs.** The service's Logs page keeps seven days and can be searched. A failure is logged as its kind and a code, in fixed words: never the error's own message, which could carry a buyer's words or the database's address.

## Memory

The server as built for the host (compiled, development tools removed) was run on 2026-11-29 on this machine against a PostgreSQL 18.7, with stand-ins for the texting, listings and payment providers and for the model: about **180 MB** five seconds after start, **187 MB** at its highest while 60 buyers sent 180 texts in under half a second, and 178 MB ten seconds after. So the 512 MB service is the size to start on.

That was Windows and Node 26, not Render's Linux, and a real model's answers are larger than the stand-in's. Watch the service's memory graph in the first week. The next size is `1c-2g` at $25 a month: there is nothing between. Change `plan` in `render.yaml` to move.

## The packages' security advisories

`npm audit --omit=dev` on 2026-12-07 reported eight advisories in what the server installs to run (one critical, two high, five moderate), all of them brought in by one package, `inngest`: the high one on `inngest` itself and the one on `zod` are about the copy of `zod` 3 it carries, and the rest (`cross-spawn`, `glob`, `minimatch`, `rimraf`, `gaxios`, `gcp-metadata`) sit under its telemetry packages. None of the flagged code was loaded with `QUEUE=inline`, but `inngest` itself was, at every start, because `src/app.ts` imported the adapter.

Inngest was never used at launch, and no release of it could clear them: its newest, 4.27.0 of 2026-11-23, still depends on `zod` 3, for which no fixed release exists, and an override that lifts it to `zod` 4 would quiet the report without changing the array code the SDK runs (inngest-js issue 1845). So on 2026-12-07 the adapter was taken out with its package, its settings (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`), its route (`/api/inngest`) and its tests, and `QUEUE` takes `inline` alone: a host still set to `inngest` is refused at the migration step. After it, `npm audit --omit=dev` reports none. The research is `output/research/npm-audit-inngest.md`, which is not committed. The adapter is in git history (the last commit that has it is `6eb5eadc`).

`npm audit` with the development tools reports four moderate advisories under `drizzle-kit`, which writes migrations on a developer's machine and is not installed on the server.

## Live checks

What only real mail can show, to look at once dealer email is switched on (`docs/dealers.md`, "Setting up Amazon SES"):

- **The DKIM signature covers the stop link's two headers.** Send the first real email to a dealer, or a test one to a mailbox of Cameron's, open its raw source ("Show original" in Gmail) and read the `h=` tag of the `DKIM-Signature` whose `d=` is `deals.ambaron.ai`: it must name both `List-Unsubscribe` and `List-Unsubscribe-Post`. RFC 8058 asks for that, and Gmail and Yahoo offer their one-click unsubscribe only then. SES's pages do not say which headers Easy DKIM signs. If it does not, the link in the email's words still works; the mail program's own button does not (`docs/dealers.md`, "The stop link").
- **`mail.source` is the envelope sender.** On the first real mail a dealer sends in, compare the domain stored on the inbound email as `envelope_domain` (read from the `mail.source` of SES's notification) with the domain of the `Return-Path` header of the raw message in the bucket. They must be the same: the sender rule aligns SPF on it (`docs/dealers.md`, rule 23, and its known limit on `mail.source`). If `mail.source` is the From address instead, an SPF pass is being compared with the wrong domain, and the rule needs changing before a "stop" by reply is trusted.

## What has never been run

Everything in this file past the laptop. In particular:

- **`render.yaml` itself.** Its field names were read on Render's Blueprint page; no service has been created from it. Whether Render's step before a deploy receives the service's settings is not stated on any Render page: the first deploy shows it, and fails loudly if it does not.
- **The migrations on Neon.** They ran on PostgreSQL 18.7 on one machine as an owner that is not a superuser, which is the shape of Neon's owner. Neon's own handling of that owner's right to make a role has not been seen.
- **A stop signal from Render.** The stop was tested with a stand-in for the signal: this machine cannot deliver a real one.
- **Render's restart of an unhealthy server, and its email.** That `/health` answers no once the scheduled work has stopped was tested on this machine with a clock moved by hand. Whether Render then restarts the server after a minute as its page says, whether that restart sends the stop signal first, and which address the notice reaches have not been seen.
- **The header `true-client-ip`** on a deployed server (step 7).
- **A delivery signed by Linq's own servers, and one signed by Stripe's.** Both have only come through the providers' command-line tools on the laptop.
- **A text with a picture.** Linq has refused every one sent by address. The cause, found on 2026-12-04, is dealers' photo hosts refusing Linq's fetcher. `PHOTO_DELIVERY=upload`, the default with Linq's settings, which has the app read each photo, upload it to Linq and delete it there once its text is settled, has met neither Linq nor a real photo host, and whether those hosts answer a server on Render is first seen there.
- **Managing a plan on the account page against Stripe.** Cancelling, keeping a plan, cancelling an overdue subscription at once, the checkout from the page and its reuse (`GET /v1/checkout/sessions/{id}` and `expires_at`), and changing the card (Stripe's card fields on `/account/card`, a set-up, reading the subscription's card, and `setup_intent.succeeded`) have met only the tests' stand-ins; step 10's check is their first meeting with Stripe, all but the cancel at once.
- **The checks on GitHub.** The workflow has never run. Whether its two action versions and Node 26.13.1 resolve there, and whether its PostgreSQL is ready when the first step reaches it, are first seen at the first merge that carries it.
- **Linq's command for the webhook.** What `linq webhooks create` prints, and whether Linq needs the address to answer when the webhook is made, were not seen. The steps are ordered so that the address answers first.
- **Render's plan against these steps.** That the 512 MB service gets the step before a deploy and the Shell page was read on Render's pages, not seen.
- **Node 26.13.1 on Render.** It is the version every test here ran on. If Render cannot install it, the build fails at once and says so: set `NODE_VERSION` in `render.yaml` and the line in `app/.node-version` to Render's own default (24.22.1 on 2026-11-29), and run the tests on that version before deploying.
- **The website on a real phone, in Safari and in Firefox.** Its pages were looked at only in Chromium on this machine, as a desktop window and as a phone the browser stood in for.
- **Google sign-in** (step 13). No request has been made to Google by this code: the flow has run only against a stand-in Google in the tests. The console's labels and the consent screen's fields were written from memory. The question on the phone that names a Google account, and the two texts that answer a YES, have run only against the stand-in texting provider; whether Linq treats the email address in the question as a link in a chat's early messages is not known.
- **The owner's alerts through SES** (step 12). No email has been sent to the owner and no address verified for it. The IAM action's name was read only by the code review, not by us.
- **Signing in by email through SES** (step 14). No sign-in mail has been sent by this code, no domain verified for it, and production access has not been asked for. Which of SES's refusals an unverified recipient in the sandbox gives was not stated on the pages read.
- **Whether a setting added by hand survives a later sync of the Blueprint.** Steps 9 and 10 add settings on the Environment page that `render.yaml` does not list. After the next deploy, look that they are still there.

## Choices made here that Cameron should confirm

- **Deploys are started by hand** (`autoDeployTrigger: "off"`), so that a merge during the build of phase 1 puts nothing in front of buyers by itself.
- **Stripe's test mode on the one hosted server binds whoever tries it to a test customer,** and nothing clears that binding but a change by hand in the database (step 10). Either the proof is run with one buyer of the lead's before real buyers arrive, as written, or a small command to clear a buyer's billing is built first.
- **The server goes straight to `https://ambaron.ai`,** with no period on the `.onrender.com` address, so that the webhook addresses and the links buyers are texted never change.
- **Node 26.13.1,** the version tested here, in place of Render's default.
- **Nothing is done about the seven advisories** before hosting.
- **The database's size is capped at 0.5,** and its history is left at one day.
