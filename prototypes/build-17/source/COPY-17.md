# Build 17: the wording of the pricing, sign-in and account pages

Three new pages. `COPY.md` beside this file holds the home page's wording and what the fourteen reference
sites do with words (read its section 1). This file adds what their pricing and sign-in pages do, and the
deck for the new pages. Use the lines here exactly.

The visible text of the reference sites' live pricing and sign-in pages was read on 2026-11-28 (captures in
`prototypes/tools/refs17/`, not committed).

## What their pricing pages do with words

- **The head is a short claim, and the line under it says "start free, then pay for more".** Lovable: "Start
  for free. Upgrade to get the capacity that exactly matches your team's needs." Modal: "Pricing as magical as
  our product. With Modal, you always pay for what you use and nothing more." Baseten: "Pricing that scales
  with you. From your first token to your trillionth." Clay: "Flexible pricing that fits you".
- **Each plan says who it is for in one line, before the price.** Granola: "Great for a free taste of
  Granola", "Great for individuals or small teams". Lovable: "Discover what Lovable can do for you".
- **The next plan's list opens with "Everything in Free, plus".** Granola, Lovable and Clay all do.
- **How much you get is said in two ways, and it follows what is sold.** The sites that sell metered credits
  print the number: Lovable "100 monthly credits", Clay "6,000 actions/year", ElevenLabs "10k credits per
  month", Modal "$30 / month free credits". The products you talk to print no message count: Claude "Limited
  usage every 5 hours and every week" and "5x Pro usage", Cursor "Limited agent requests" and "4x Plus",
  Mistral "Limited messages and web searches" and "More messages", Perplexity "More usage limits". Ambaron
  is one you talk to, so its texts are "limited" and "5x" (Cameron, 2026-11-28), with the counts in the
  questions only. Searches and checks a day are plan features and stay as numbers.
- **The questions are the buyer's own, in the first person** ("Do you train any models on my data?", "What
  happens to my credits if my subscription ends?").

## What their sign-in pages do

A two or three word heading ("Welcome back", "Log in", "Sign in to Harvey"), one field with a plain label, a
button that says what happens next ("Continue with email"), and one line for the person who has no account
("Don't have an account? Sign up"). Seven of the eleven captured offer "Continue with Google" above the
field, with "or" between (Claude, Lovable, Clay, ElevenLabs, Modal, Baseten, Perplexity).

## Rules for ours, on top of `COPY.md`

- Prices and limits are the ones decided on 2026-11-28. Nothing says how long a Buying Pass lasts, nothing
  mentions a refund, and no state is named (Cameron, 2026-11-28: leave all three out).
- The ownership watch is not listed under Plus on the pricing page (Cameron, same day).
- Nothing says dealers never pay Ambaron: the roadmap's second phase sells dealers software. The page says
  who pays whom today.
- The sign-in pages say what the server's pages say (`app/src/account/pages.ts`), tightened. The page after
  the form is the same whatever was typed and never says whether a number is known.
- The account page never says an email address is known or checked. It is shown with "Not verified".

## Pricing page (`pages/pricing/`)

**Head**
- h1: **Free until you send Ambaron to the dealers.**
- lead: **Search, alerts and an out-the-door estimate, free. One payment of $199 when you ask Ambaron to
  contact dealers.**

**Free**
- who it is for: **For finding the right car**
- price: **$0**
- button: **Get started**
- list:
  - **One saved search**
  - **Listings checked once a day**
  - **Photo cards with prices for similar cars**
  - **An out-the-door estimate: list price, local tax and typical dealer fees**
  - **Limited texts each month, and alerts that keep coming after the limit**

**Plus**
- who it is for: **For comparing several cars**
- price: **$20**, then **per month**
- button: **Get started**
- list, under the line **Everything in Free, plus**:
  - **Up to five saved searches**
  - **Listings checked twice a day**
  - **5x the texts of Free**
  - **Side-by-side car comparisons**
  - **Checks for listing red flags and dealer fees**

**The line under the two cards:** **Every account starts on Free. Move to Plus from your thread at any time.**

**Buying Pass**
- label: **Buying Pass**
- price: **$199**, then **once**
- heading: **When you are ready to buy, Ambaron goes to the dealers.**
- line: **One payment, made when you ask Ambaron to contact dealers. It works with Free or Plus.**
- the six things it covers (a title and one sentence each):
  - **Private dealer outreach** / **Ambaron contacts the dealer and nearby dealers with comparable cars, under
    a proxy number and email that keep your details private.**
  - **Itemized written quotes** / **Each dealer is asked for an out-the-door price in writing, with every tax,
    fee and add-on listed.**
  - **Price and fee negotiation** / **Competing written quotes and comparable listings are put to work on the
    price and on fees you did not ask for.**
  - **Financing comparison** / **Loan offers compared before you meet the dealership's finance desk.**
  - **Contract review, line by line** / **The buyer's order and finance contract are checked against the
    agreed quote, so surprise charges are flagged before you sign.**
  - **Delivery or pickup** / **Ambaron arranges home delivery, or one short visit to sign and collect the
    car.**
- foot of the card: **You pay the dealer for the car directly. Ambaron never takes title and never handles
  the car's money.**

**Compare**
- h2: **Compare Free and Plus.**
- columns: the feature, **Free**, **Plus**
- group **Search**
  - Saved searches: **1** and **Up to 5**
  - Listing checks: **Once a day** and **Twice a day**
  - Alerts for new cars, price drops and cars that are gone: included in both
- group **Texts**
  - Texts a month: **Limited** and **5x Free**
  - Alerts after the limit: **Keep coming** in both
- group **On each car**
  - Photo cards with prices for similar cars: included in both
  - Out-the-door estimate: included in both
  - Side-by-side comparisons: not included, included
  - Listing red-flag checks: not included, included
  - Dealer-fee checks: not included, included
- group **Buying**
  - Buying Pass: **$199 once** in both

**Questions**
- h2: **Questions, answered.**
- **When do I pay the $199?** When you ask Ambaron to contact dealers about a car. Searching, alerts and
  estimates never need a pass.
- **Is the $199 a fee on the car?** No. It is one payment for Ambaron's work on your purchase: outreach,
  written quotes, negotiation and contract review. You pay the dealer for the car directly, and Ambaron never
  takes title or handles that money.
- **Why pay before the car is bought?** The pass pays for the work itself, which starts with the first dealer
  Ambaron contacts. It also means Ambaron reaches out only for buyers who are ready to buy.
- **What is the out-the-door estimate?** The list price plus your local tax and a typical range of local
  dealer fees, worked out without contacting a dealer. Asking dealers for a written out-the-door quote is
  part of the Buying Pass.
- **How many texts do I get?** Free includes 30 texts a month, and Plus about five times that, around 150. On
  Free, Ambaron tells you when you reach the limit and offers Plus. Alerts about your search are not counted, and they keep coming
  either way.
- **How do I change or cancel Plus?** Text "manage plan" or "cancel plus" to Ambaron, and it sends you the
  page for it. Plus is billed monthly through Stripe.

## Sign-in pages (`pages/signin/`): six states of one mock page

**The form** (the server's `GET /signin`)
- h1: **Welcome back.**
- lead: **Sign in with Google, or with a link texted to the number you text Ambaron from.**
- first in the panel: the button **Continue with Google**, then **or**
- label: **Phone number**, placeholder **(305) 555-0142**
- button: **Text me a link**
- under it: **No password to remember. New to Ambaron?** then the link **Get started**

**Check your texts** (`POST /signin`: the same page whatever was typed)
- h1: **Check your texts.**
- lead: **If that number has texted Ambaron, a sign-in link is on its way. The link works once and lasts 10
  minutes.**
- under it: **Nothing arrived? Check the number and try again. Only a few links can be sent in an hour.** then
  the link **Try again**

**The page the texted link opens** (`GET /sign-in-link/:token`)
- h1: **Sign in to Ambaron**
- lead: **Tap the button to sign in on this device.**
- button: **Sign in**
- under it: **The link works once. Anyone who has it can sign in as you, so do not forward it.**

**A used, expired or unknown link** (one page, which does not say which)
- h1: **This link does not work.**
- lead: **A sign-in link works once and lasts 10 minutes.**
- button: **Ask for a new one**

**Get started** (the server's `GET /signup`, with Google added: Cameron, 2026-11-28)
- h1: **Get started.**
- lead: **Continue with Google or your email. Then send Ambaron your first text.**
- first in the panel: the button **Continue with Google**, then **or**
- label: **Email address**, placeholder **name@example.com**
- button: **Continue**
- under it: **You do not type your phone number. Ambaron learns it from your first text. Already texting
  Ambaron?** then the link **Sign in**
- in the drawn iPhone: the buyer's first message and Ambaron's answer, from the home page's thread

**One step left** (`POST /signup`: the page after the email field, and after Google on Get started)
- h1: **One step left.**
- lead: **Send Ambaron your first text. The code in it connects the number you text from to the sign-up you
  just made.**
- beside the QR code: **Scan this with your phone's camera. It opens your messages with the text to Ambaron
  ready to send.**
- before the button, on a wide screen: **Already on your phone?**
- button: **Text Ambaron**
- before the written-out number: **If that does not open your messages, send this yourself:**
- **To**: **(305) 555-0142**. **Message**: **Hi Ambaron! My sign-up code is K7QM-2XHD**
  (the exclamation mark is the server's fixed text, so it stays)
- before the QR code, on a phone: **On a computer? Scan this with your phone's camera instead.**
- last line: **The code works once and for one day. Sending it does not sign this browser in.**

**In the drawn iPhone**
- the sign-in text, in a grey bubble from Ambaron: **Your Ambaron sign-in link:** then a link card titled
  **Sign in to Ambaron**, then **It works once and expires in 10 minutes. If you did not ask for it, ignore
  this text.** No web address is drawn: the site has no address yet.
- on One step left, the compose field holds **Hi Ambaron! My sign-up code is K7QM-2XHD**, not yet sent.

## Account page (`pages/account/`)

- h1: **Your account**
- under it: **Signed in as \*\*\*-\*\*\*-0142** (the server hides all but the last four digits with asterisks)

**Plan**
- on Free: **Ambaron Free** with the button **See Plus**, and under the name **One saved search, checked once
  a day**
- on Plus: **Ambaron Plus** with the button **Manage plan**, and under the name **$20 a month. Up to five
  saved searches, checked twice a day**
- **Texts this month**: **12 of 30** (on Plus **41 of 150**), with a bar
- under the bar: **Alerts are not counted, and they keep coming after the limit.**
- **Saved searches**: **1 of 1** (on Plus **2 of 5**)
- **Listing checks**: **Once a day** (on Plus **Twice a day**)
- **Buying Pass**: **Not started**, with **$199 once, when you ask Ambaron to contact dealers.** and the link
  **What it covers**

**Cars you asked Ambaron to find**
- each search as Ambaron read it back: **2022 or newer compact SUV, under $28,000 out the door, not white**
- under it: **Within 50 miles of 33133. Checked today at 7:00 AM.**
- the cars shown so far, as three small cards: **2022 Honda CR-V EX**, **$25,480**; **2022 Toyota RAV4 XLE**,
  **$24,990**; **2023 Mazda CX-5 Select**, **$25,150**
- on Plus, a second search with no cars yet: **2021 or newer midsize pickup, under $38,000 out the door**,
  then **Within 100 miles of 33133. Checked today at 1:00 PM.**, then **No matches yet. Ambaron texts you when
  one fits.**
- foot of the group: **To change or stop a search, text Ambaron.**

**Privacy**
- **Use my conversations to improve Ambaron**, with a switch
- **Your messages are kept either way, because they are your conversation and what Ambaron remembers. Turning
  this off stops the record of how Ambaron worked on them from being written, and keeps your conversations
  out of anything read to improve Ambaron.**

**Account**
- **Phone**: **\*\*\*-\*\*\*-0142**
- **Email**: **name@example.com** with the tag **Not verified** when it was typed, and **Verified by Google**
  when the buyer started with Google (the Plus state shows that one)
- **Sign-in**: **A link texted to your phone**, or **Google, or a link texted to your phone**
- button: **Sign out**

**Delete**
- **Delete my data**, with **Deletes your account, your searches and your conversations with Ambaron. This
  cannot be undone.** and the button **Delete my data**
- the confirm step, shown in place when the button is pressed: **Delete everything? This cannot be undone.**
  with **Cancel** and **Yes, delete my data**
