# The Desk link

A dealership can type its itemized out-the-door quote into a form on Ambaron's site, in place of a reply by email. The link to that form is the Desk link, one for each thread. It is part of restructure step 3 ("reaching dealers and shops"): dealers are reached by email, voice and text, and a Desk link is a way for any of them to answer in a shape code can read without a model. This file is the contract; `docs/dealers.md` ("The Desk link") points here. Nothing of it has met a live service.

What it is, in one paragraph: with `DESK_LINK=on`, code's first email and follow-ups to a dealer carry one fixed line with the thread's Desk link. The page shows the car the buyer asked about, the ZIP code the car would be registered in, and a fixed set of fields. The dealership fills them in, reviews them on a second page and presses Submit quote. Code stores what was typed as one incoming row of the thread and as a written quote, by the same write a quote read from an email takes, and the buyer hears of it in the same words as a quote read from an email. No model reads what was typed.

## Sources

Read on 2026-12-08, with the notes in the session's research file (`research/desk.md` in the step 3 worker's notes; not committed):

- **The token.** OWASP's Forgot Password cheat sheet (a link that is single use and expires, `Referrer-Policy: no-referrer`, rate limiting, never build the address from the request's Host header); OWASP's Session Management cheat sheet (at least 64 bits, `no-store`, never log a raw id); OWASP's Logging cheat sheet (keep access tokens out of logs); OWASP's CSRF cheat sheet (Fetch Metadata with Origin as the fallback, no state change on a GET, a missing header or `Origin: null` is no evidence of the same site); RFC 6749, section 10.10 (a guess at most 2^-128); NIST SP 800-63B-4, section 5.1 (at least 64 bits); MDN on `Referrer-Policy`, `Cache-Control` and `Sec-Fetch-Site`; Google's page on `X-Robots-Tag`.
- **A stateless token tied to what it is for.** Django's `tokens.py` (an HMAC over the object and its state, which dies when the state changes); Rails' `generates_token_for` (the embedded value must still match); Laravel's `temporarySignedRoute` (its own docs name "a public unsubscribe link" as the use); Devise's `token_generator.rb` (the raw token mailed, its HMAC stored).
- **Links sent to a business to fill in.** Stripe's hosted invoice page ("a secure, long, and random identifier"; it ends 30 days after the due date, and the expired page says to contact the business); Stripe's Payment Links (deactivated, never deleted); DocuSign and Dropbox Sign (forwarding a signing link is not supported); Ramp's vendor requests (they expire after 30 days, a cancel ends the link, the confirmation says the details went to the business that asked); Coupa's supplier sourcing, as a USPS supplier guide shows it (a fixed table of lines with a price on each, the total worked out, errors in a red banner, "you can edit your response as many times as needed until the event ends"); Jobber's quote approval (the link lives 24 hours, and an edit clears the signature).
- **Mail scanners.** Supabase's magic links (scanners use up tokens, so an explicit click is needed); Microsoft Defender's Safe Links ("URLs are scanned prior to message delivery"). So a GET changes nothing.
- **The form's words.** US form guides, read by the lead on 2026-12-08: Microsoft's Writing Style Guide ("Enter" is the verb for a field; no "there is" openers), Shopify Polaris's error messages (say what to do, never "invalid"; a summary heading that names the outcome and ends in a colon), the CMS Design System (no "please", "sorry" or "invalid" in an error), VA.gov's review template (the step is "Review", its control "Edit") and QuickBooks (line items that "don't add up to the total"). GOV.UK's wording ("Check your answers", "Change", "There is a problem") is not used: the product is American.
- **The form.** The GOV.UK Design System's patterns, not its words: a review before submitting, a confirmation page that says what happens next, an error summary at the top linked to each field, the page title prefixed "Error: ", validation on the server; HMRC's add-to-a-list pattern; MDN on a `<button>`'s `name` and `value`.
- **Not opened** (each refused an automated reader or was not reached): Coupa's own docs, Adobe Sign, Mercury, Typeform, Tally, Deel, Brex and Calendly's security page.

## The token

1. **The link names one thread and nothing else**: `<PUBLIC_BASE_URL>/desk/<thread id>.<mac>` (`deskUrl` in `src/dealers/desk-link.ts`), built with the URL parser so the path is at the site's root. The mac is the first 128 bits, in hexadecimal, of the vault's keyed hash of the thread's id under a purpose of its own (`dealer-desk-link`), compared in constant time (`threadOfDeskToken`). 128 bits meets RFC 6749's 2^-128 and is twice NIST's and OWASP's 64.
2. **Nothing is stored when it is made**, as Django's and Laravel's tokens are not: whether it works is asked of the thread's rows each time (below), so it dies when the thread closes, as Django's dies when the password changes. It stops working for every thread if the vault key changes.
3. **It is kept out of every stored text.** `redactInbound` (`src/secrets/redact.ts`) replaces a Desk link quoted back in a dealer's email with `/desk/[link removed]`, so it is in no stored email and no dealer's run. The outbox hands the send's link to the scrub of a provider's error (`deskLinkSecrets`), and the routes never log the token or write it into a page but as the form's own action.

## When the link takes a quote

The link works only while all of these hold, read in one owner-role transaction every time the page is opened or posted (`liveThread` in `src/dealers/desk-store.ts`):

- the thread is a dealer's, open, with a pass, a car and a dealer on Ambaron's list;
- its pass is the buyer's, `live`, and its `ends_at` has not passed on the database's clock;
- the pass allows outreach now (`DealerOutreach.mayContact`, which the app wires to `passOutreach`);
- neither the dealer nor the thread's dealer address has said no (`isSuppressed`);
- the buyer is not being deleted (`isClosing`);
- the thread's car is still a stored row of the buyer's.

The same transaction reads the ZIP code the page shows, the one the first text and the call give the dealer: the buyer's pass ZIP (`passZipOf`), else the postal code of the search the thread's car came from, cleaned to at most 10 characters (`cleanLabel`). With none, the lead says "registered in the buyer's ZIP code" and the vehicle block has no "Registration ZIP" row.

Every way it fails gives one answer, `closed`, so a page never tells a thread that does not exist from one that has closed. The accepted-quote lock does not close it: the lock stops new dealers, not an open thread's answers, and a dealer whose quote was accepted can still send a corrected one.

## The form and its checks

The fields (`src/dealers/desk-form.ts`): the vehicle price; up to 3 dealer fees, 6 add-ons and 3 discounts or rebates, each a label of at most 60 characters and an amount; the sales tax; the government and registration fees; the total out-the-door price; the VIN, filled in with the car's; and the stock number, filled in with the car's and optional.

`readDeskForm` reads every field on the server, as GOV.UK asks, and refuses in fixed words (`DESK_ERRORS`):

- a required amount left empty, an amount that is not dollars and cents, a minus sign, a row with an amount and no label or a label and no amount, a row's amount of 0;
- a label over 60 characters (labels are cleaned with `redactInbound` and the quote's own label cleaning);
- a VIN left empty or not the car's (compared without case), a stock number that is not letters, digits and dashes.

The refusals are listed at the top of the page in an error summary linked to each field, each field carries `aria-invalid` and `aria-describedby`, the title starts with "Error: ", and the answer is 400.

A form that passes is shown back on the review page (`deskReviewPage`): the car, every line, the lines added up and the total entered. Submit quote is offered only when they agree to the cent. Its lead reads "This is what the buyer will see. Nothing is sent until you select Submit quote."; a review whose lines do not add up, and its refused send, show no Submit button and read "This is what the buyer would see. You can submit your quote once the line items and total match." (`DESK_REVIEW.leadMismatch`). The review carries the typed values as hidden fields with the step to take (`step=send` or `step=edit`, a button's `name` and `value`), so nothing of a half-made quote is stored on the server.

## The one write

`DeskStore.submit` checks the sum first, then reads the thread's keys, then in one owner transaction takes the buyer's lock and the dealer's keys in the order of `lockDealerKeys`, asks the link again, holds the VIN to the car, and counts the thread's Desk rows of the last 24 hours on the database's clock against `DESK_SUBMITS_PER_THREAD_PER_DAY`.

**The same quote sent again stores nothing.** Before the day's count, the typed quote is compared with the thread's current Desk row (the newest Desk row whose quote no later reading replaced): when its lines, their labels and amounts, and its total are exactly that row's (`deskText` after its heading line, so a VIN typed in another case or a stock number left out is the same quote), nothing is written, no news goes to the buyer, none of the day's submissions is used, and the dealership is answered as for a stored quote. A second press of the button or a reload of the answer is the common case. Otherwise, in the same transaction:

1. **One row of `dealer_emails`** with `via = 'desk'`, `direction = 'in'`, from the thread's dealer address to the thread's own, the subject `deskSubject(car)`, and words that are code's setting-out of the typed lines (`deskText`). Migration 0077 holds such a row to no event, no S3 action, no verdicts and no attachments, `sender_matches` true, `after_close` false, no envelope domain and no DKIM domains, and the run role cannot insert one.
2. **The quote**, through `storeReading` (`src/dealers/quote-store.ts`), the write an email's quote takes: with the thread's car (`car: { kind: "thread" }`), each typed amount found in the row's own words (`amounts_in_text`), credits stored as negative discount lines and never `sign_assumed`.
3. **The thread's reply**, raised to `full_quote` when the quote passes, as `settleThreadReply` does for an email's.
4. **The buyer's news**, by `DealerNewsDesk.recordDeskQuote`, in the words and under the holds of a quote read from an email (`docs/dealers.md`, "A dealer's run"); a text recorded to go now is sent after the commit (`dispatchNow`).

Because it is an incoming row of the thread, it does what a dealer's email does: a follow-up is held (the thread has an answer), and a reply the buyer was asked to approve with a YES and not yet approved is no longer sent (`replyMayStillGo` finds an email from the dealer since). It starts no dealer's run: no model reads it.

The answers: stored (200, "Quote submitted"); past the day's limit (429, "Daily limit reached"); a VIN that is not the car's (400, on the form); lines that do not add up (400, on the review); closed (404).

## The pages

`GET /desk/<token>` and `POST /desk/<token>` (`registerDeskRoutes`, `src/http/desk.ts`) are private pages (`registerPagePath` with the private class): no script, `no-store`, `PRIVATE_CSP`, `Referrer-Policy: no-referrer`, and a POST another site sent is refused with 403 before anything is read. Every answer under `/desk/` also carries `X-Robots-Tag: noindex`, and the pages carry the robots meta tag. GET changes nothing, so a mail scanner or a prefetch stores nothing. Any other path under `/desk/` answers the closed page with 404. The form and review are styled by `site/css/desk.css`, and the answers by the sign-in pages' notice card (`site/css/signin.css`).

The routes are registered only while `DESK_LINK=on`; with it off, `/desk/` is the app's ordinary 404.

### How the pages look

Studied on 2026-12-08 from their public pages' code, at 1440 and 390 wide: Ramp's and Shopify's invoice builders, Stripe Checkout's order summary, Retell AI's pricing calculator, GOV.UK's check-answers pattern and Bonsai's invoice template. QuickBooks, Zoho and Wave refused or hid their builders from an automated reader; HubSpot, Xero and Square offer only templates to download.

- **The form is a quote sheet.** One white card, with what it is for and the car beside it from 1080 px wide and above it on narrower screens. Every line is its label and its amount on one row at every width down to 320 px, the amount right-aligned in tabular figures with a "$" inside the field ("−$" on a discount). The total stands apart at the foot under a heavier rule. All the studied pages put label and amount on one row; the sheet apart from the page and the total at its foot are Ramp's, Shopify's and Stripe's.
- **Empty rows are folded away, with no script.** Each of the three groups shows its first row; the others are in a `<details>` opened by "More dealer fees", "More add-ons" or "More discounts and rebates". It is open when one of its rows holds a value or an error, so nothing typed or refused is hidden. Ramp and Shopify show one row and an "add" line; a `<details>` is how that is done on a page with no script.
- **A field's "Error:" is for screen readers only**, at every width, as GOV.UK's pattern has it.
- **The sales tax has a hint**: "Enter 0 if none."
- **The review leads with the total, large,** as Stripe's and Retell's summaries do, and then lists each line once, by the dealer's own label, under its kind's heading ("Dealer fees", "Add-ons", "Discounts and rebates", "Taxes and government fees"), as GOV.UK's summary list groups answers. A review whose lines do not add up is titled "Error: ", on the review and on a refused send.
- **The answers (sent, closed, the day's limit) are the site's notice card on the painted dawn alone**, with no buyer's product picture behind it: a dealership sees nothing of a buyer's. The markup is the notice's own, written in `desk-pages.ts`, since `noticePage` always draws the buyer's product.

Ours, from none of the studied pages: the paper ground, the serif heading, the field shape, the "$" inside the field, the column heads over the rows, the card's ring and shadow, the fold's wording and its plus mark, and the left column that stays in view at 1440.

## The line in code's emails

With `DESK_LINK=on`, `firstEmail` and `followUpEmail` (`src/dealers/outreach-wording.ts`) put `DESK_EMAIL_LINE` before the opt-out line. Its link is the marker `{{dealer_desk_link}}` (`DEALER_DESK_MARKER`), which the payload, the stored email and the approved plan keep, as they keep the stop link's marker. At send time `dealerEmailFor` (`src/dealers/outgoing.ts`) writes the thread's Desk link in its place, given the app's link maker (`Outbox`'s `dealerDeskLink`); an email with the marker and no maker, or for a thread that is not a dealer's, is a `DefiniteFailure` and is never sent with the marker. The approval page and its text show `[quote form link]` in its place (`DEALER_DESK_SHOWN`). A model's draft cannot use the marker: `checkDraft` refuses it as a slot it does not know. The closing note and the seven fixed replies carry no Desk line.

## Settings

- `DESK_LINK`: `off` (the default) or `on`. Whether code's emails carry the line and the routes are served.
- `DESK_SUBMITS_PER_THREAD_PER_DAY`: quotes one thread's page takes in 24 hours, 1 to 50, 5 by default.

## Every sentence a dealership reads

All in `src/dealers/desk-wording.ts`: the email's line (`DESK_EMAIL_LINE`), the form (`DESK_FORM`), the review (`DESK_REVIEW`), the sent page (`DESK_SENT`), the closed page (`DESK_CLOSED`), the limit page (`DESK_CAP`), the refusals (`DESK_ERRORS`) and the names code gives the lines in the row's words (`DESK_LINE_NAMES`). Cameron has not read them.

## Tests

`test/desk-link.test.ts`, `test/desk-form.test.ts`, `test/desk-store.test.ts`, `test/desk-pages.test.ts`, `test/site-pages.test.ts` ("the Desk link's pages"), `test/dealers-outreach-wording.test.ts`, `test/dealers-stop-link.test.ts`, `test/architecture.test.ts`.

## Known limits

- **The link has no time of its own.** It works until the thread closes or its pass ends, up to the pass's 90 days, where Stripe's invoice ends 30 days after its due date and Ramp's requests after 30 days. A thread's life is the request's life here, which is the reason; a forwarded link works for whoever has it while the thread is open, as a forwarded email reply would.
- **A refusal of an amount names what is wrong, not which line** beyond the field it is beside ("Enter the amount without a minus sign"): the error summary links to the field.
- **Only the current Desk row is compared with a quote sent again.** An older quote sent again after a newer one is stored as a new row and becomes the current quote again, with the buyer's news, and uses one of the day's submissions.
- **Labels are free text**, cleaned and held to 60 characters; the buyer's news reads them as a quote's labels as it would from an email.
- **An email approved with the marker needs the link maker even after `DESK_LINK` is turned off**, since the approved plan's words are sent byte for byte. `src/app.ts` therefore hands the outbox the link maker whatever the setting, and only the routes are served behind `DESK_LINK`; with it off such an email still carries a link whose page answers 404.
- **The pages were looked at by the workers who built them only**, at 1440 and 390 wide and at 320, 360, 430 and in landscape in headless Chrome; Cameron has not seen them.
- **No running total.** With no script the sheet cannot add the lines up as they are typed; the review does it.
- **A long label is cut inside its field at 320 px wide**, as any one-line input is; it is whole on the review.
- **A fold's words stay the same when it is open.**
- **VIN and stock number are fields under the sheet's lines**, not lines of it.

## Choices made here that Cameron should confirm

- **Lines that do not add up to the total are refused, never stored.** The review shows the difference and offers only Edit quote. Coupa works the total out; this form asks for it and holds it to the lines, so a dealer cannot store a quote whose sum is wrong. Ours, from no source in that form.
- **There is no free-text note.** A dealer who wants to say more replies to the email. This keeps every word the buyer is shown code's or a cleaned label. Ours.
- **The VIN is filled in with the car's and held to it**; a dealer quoting another car is told to reply to the email instead. The stock number is optional.
- **Credits are entered without a minus sign** in their own section and taken off the total.
- **The day's limit is 5 quotes a thread**, counted on the database's clock, and the newest quote is the one the buyer sees.
- **A missing listing row closes the link**, and the link is not closed by the accepted-quote lock.
- **One closed page for every reason** a link cannot take a quote, as the stop link's dead page is one page.
- **The email's line**: "If it's easier, you can enter your itemized out-the-door price in this form instead of replying: {link}". Ours, from no source.
- **The layout of the form's rows**: a label and an amount on one row, from the pages listed under "How the pages look"; the fixed number of rows, with all but the first folded away, is ours. The "Error: " register beyond GOV.UK's own pages rests on no source studied for this page.

## What has not met a live service

Nothing. The pages have run only in tests and a local server on one machine; no email with the line has gone through SES; no dealer has seen the form.
