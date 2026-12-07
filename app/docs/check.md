# The free check

A visitor with no account sends the pictures of one dealer quote or repair estimate, or a link to a page of one, and gets back the document's figures with what code found in them. Change this contract and the code together. The code is in `src/check/`, its routes in `src/http/check.ts`; the rule that guards it is rule 22 in `AGENTS.md`.

Nothing of it has met a live service: not OpenAI's model, not a dealer's page, not a real phone's upload. The real-model eval (`npm run eval:check`) is the lead's to run.

## What is taken in

- **Pictures** (`takePictures` in `src/check/intake.ts`): one to `PICTURES_MAX` (6) files of one document, each at most 10 MB and 30 MB in all, typed from their bytes alone. JPEG, PNG and WebP are taken. HEIC and HEIF are refused in their own sentence: an iPhone's Safari converts a photo to JPEG when a page asks for a file, and the model provider does not read HEIC. That rests on Safari's behaviour and has not been tried on a real phone. An empty file is no picture. The form's input has `multiple` and no `capture`, so a phone offers its camera, its library and its files alike. A PDF is not taken.
- **A link** (`LinkReader`): read once, under our own agent name (`DEALER_SITE_USER_AGENT`; with none set, links are not read and the page says so), through the dealer channel's checked path (`src/dealers/site-net.ts`). https, a public host, every address the name leads to public, one dispatch to a checked address, at most `LINK_REDIRECTS_MAX` (3) redirects each checked in full, one 10-second deadline over the whole reading. The robots file of every host asked is read first: rules that let our name read the page, or an explicit 404 or 410, allow it; anything else stops the reading, and a 401, 403, 429 or a challenge page is a refusal. HTML only, at most 1 MB, and only the words a visitor sees (`visibleText`, at most 20,000 characters) go on.
- **What the visitor says it is**: an optional choice of a car quote or a repair estimate, handed to the reader as a hint. The pages decide.
- **The visitor's ZIP code**: optional, read by the calculator's own `readZip`. It says whose sales tax a car quote is held to (the buyer's state, and in Florida the county surtax); without it the dealer's printed state is used. It goes to code's checks only: never to the model, never stored, never logged.

## One check

`CheckService.check` (`src/check/service.ts`), inside the visitor's request:

1. Pictures are checked first. A wrong file costs nothing and records nothing.
2. The limits are counted and an attempt recorded (`beginAttempt`, under one lock), holding `READ_RESERVE_MICROS` ($0.25) of the day's spend until it is settled, so reads in flight count against the cap: `CHECK_PER_ADDRESS_10MIN` and `CHECK_PER_ADDRESS_DAY` for the network address's keyed hash, `CHECK_DAILY_MAX` and `CHECK_DAILY_SPEND_MICROS` for everyone, over the last 24 hours. Past one, the visitor gets 429 and one sentence. A visitor whose address cannot be read is held to the limits on everyone alone. There is no CAPTCHA.
3. A link is read only now, so the check is never a free fetcher.
4. The document is read once by the reader (`src/check/reader.ts`, `reader-openai.ts`). Nothing tries again: an unknown outcome is answered with a sentence, and the visitor's own second press counts against the limits.
5. Code alone checks the reading (`CheckExaminer`: `normalize.ts`, `quote-checks.ts`, `repair-checks.ts`, against `rules.ts`), and the result is stored (`saveCheck`) with its kept line items in one transaction.
6. The attempt is settled once with its outcome (`read`, `not_a_document`, `refused`, `failed`) and what the read cost, whatever happened. A failed read still counts, and a read whose answer does not give its cost keeps its reserve.

No picture or page's words is written anywhere: not to disk, the database or a log.

## Reading the document

One request to the model a check (`CHECK_MODEL`, GPT-6.1 Terra), with `store: false`, no tools, the pictures as data addresses, and a strict schema (`src/check/types.ts`). Every figure is read in one of three states, `read`, `unreadable` or `not_on_document`, with the text as printed beside the value; code parses the printed text itself and keeps a value only where the two agree, twice: the reader's answer marks a disagreeing figure `unreadable` (`reader-answer.ts`), and `normalize.ts` does the same again before any check, so the checks are safe from a reader that does not. For a link there is a third test: a figure is kept only when its printed text is on the page code read (`onlyPrintedOnPage`, `src/check/page-evidence.ts`, with case and runs of space ignored), so a page cannot talk the model into a figure it does not print. The model never works out a figure. The schema asks for no person's name, phone, address or signature, and the VIN is cut to its first 11 characters before anything is stored. Text on a page addressed to the reader is kept as a flag and never acted on.

## What code checks

The findings (`Finding` in `src/check/types.ts`) are codes from a closed list, each a `check` (the numbers do not agree, or a fee is over a limit in law) or a `note` (a figure set beside it, never a charge against anyone), with the figures it rests on and the source of any rule. Their words are `src/check/wording.ts`'s, from those alone.

- A car quote: the lines against the subtotal and the total; the amount financed; each tax line against its printed rate; the payment worked out again from the APR, term and amount financed (a gap over $1 a month), the finance charge (within $10, 12 CFR 1026.18(d)(2)) and the APR the payment implies (within 1/8 point, 1026.22); Florida's tax in full, and the base rate of the other states the estimator lists as information only; the doc fee against the dealer state's cap where one was read in 2026 (Illinois, Ohio and Rhode Island are left out until theirs are), Indiana's enforcement level, Texas's filing level and Florida's typical range; the add-ons named and summed, with the CFPB's "usually optional" for GAP, service contracts and credit insurance, and California's two rules; a market adjustment as part of the price.
- A repair estimate: each line's arithmetic and the totals; shop fees as a share of the bill; Florida's required statement when a shop-supply or waste line is read on a whole page; tax on labour where a state does not tax it when it is stated apart, or the whole bill taxed as expected; the labour rate as a figure, with no flag.

## What is kept

- **The pictures**: never.
- **The result**: a row of `checks` for `CHECK_KEEP_DAYS`, at `/check/r/<id>` (a random uuid), then deleted by housekeeping. It holds the cleaned reading, which may name the business, and the findings.
- **The line items** (`check_lines_kept`, `keptOf` in `src/check/store.ts`): each money line's section, category, label and amount, the vehicle's year, make, model and condition, the VIN's first 11 characters and the state, for `CHECK_LINES_KEEP_DAYS`, with no link to the check. Kept by default with no box to tick (the lead's decision of 2026-12-06, which Cameron can overturn); the form and the privacy draft say so in one sentence.
- **The attempts** (`check_attempts`): the address's keyed hash, under the check's own key (`checkAddressHash`, never the sign-up form's), the outcome and the cost, for two days (`ATTEMPTS_KEEP_MS`).
- **The presses of "Get me other quotes"** (`check_demand`): the check's kind, state and total in bands of $100, and nothing of the visitor. `check_id` is never written, and a press and a kept line are stamped with the UTC day's start (`startOfUtcDay`), so neither can be joined to a result by its id or its time.

The four tables have row security on, no policy and no grant for the run role. Only `src/check/store.ts` reaches them, as the owner.

## The pages

`GET /check` and the two examples (`/check/example/quote`, `/check/example/repair`) are public pages. Every answer to the form's POST, the result, the share page and the card's pictures are private pages: no script, no-store, noindex. `POST /check` alone takes a body over the site's 8 KB, `CHECK_FORM_MAX_BYTES` (31 MB), through the optional `maxFormBytes` of a path's policy. At most `CHECKS_AT_ONCE` (4) forms are read at a time in one process; the next is answered at once with the busy sentence, before any of its body is read and with no attempt counted. A form from another site is refused. A card's PNG is `no-store` and `noindex`.

- **The form** (`checkFormPage`, built against Photoroom's background remover): one large canvas with one button, "Or drop them here" and the hint. The page's own file field is laid over the whole canvas, so a file dropped on it lands in the field with no script; on this public page the site's one script also turns the whole window into the field while a file is dragged over it and lays a reading state over the canvas once the form is sent (`site/js/site.js`), reading no field and sending nothing. On a phone the canvas is plain white. From 1280 wide two tilted cards beside the canvas show the quote example's marked lines and its one check, drawn by the result page's own functions. Under the canvas, one line opens either example ("No quote yet? Try an example: a dealer quote or a repair estimate").
- **The result** (`/check/r/<id>`, `resultPage`, built against Grammarly's checker) shows the business's name when it was read and the counts, then the visitor's document as read beside the findings. The document (`markedResult`, `src/check/marks.ts`) is the stored reading's lines in the order a quote or an estimate prints them, each figure exactly as printed or "Not read"; every line a finding rests on is marked with a tint and a rule in its finding's colour (a check's or a note's) and links to its card, and each card (`cardMarkup`, `src/check/view.ts`) carries its kind, its title, the figure it sets off and the figure it was held against, and its sentence. A mark and its card light together on hover, focus or a jump, by styles alone, for the first `TIES_MAX` (16) findings. From 960 wide, where the two sit side by side, the document stays in view while a longer list of findings scrolls past it (`position: sticky`, stopping at the site's 112 px scroll stop), but only in a window tall enough for all of it: the page gives the document the class of a height it is sure to fit (`documentFitClass`, `DOC_FITS`, worked out from its lines and sections), each class sticks only from that height and the stop up, a longer document scrolls with the page, and a stuck one is capped at the window and scrolls inside itself as a backstop, so no line is ever out of reach. On a phone the findings follow the document. Then two buttons: **Share**, which makes a second random token (`/c/<token>`, 256 bits) once and keeps it for the check's life, and **Get me other quotes**, which records the press and offers a free account (`/signup`); the card as a share shows it; and how long the page is kept. A share cannot be taken back without an account. No finding names a source's company: each sentence names the law it rests on, and a company's report, such as CarEdge's behind Florida's typical dealer fee, is never named to a visitor.
- **The share page** (`/c/<token>`, `sharePage`, built against the head of Suno's shared song page): the first screen is the card's own ground (`CARD_GROUNDS`, drawn again in `site/css/check-share.css`), with the kind, the total as printed, one line of what it is and when it was checked (with the vehicle and the state when read), the counts, and two actions, "Check your own quote or estimate" first; the findings follow in one reading column. It never shows the business's name or city. Its head carries the link-preview tags (`sharePreviewTags`): Open Graph and the large Twitter card, with the page's own address and the card's picture by its whole address from `PUBLIC_BASE_URL`, its size, and an alt text and a description written from the card alone. It and the card take the findings' share form (`findingWords(finding, { share: true })`), which puts no label read off the page into a sentence, since a label can hold a name. A kept line's label goes through `keptLabel`, which drops one holding a run of seven or more digits, an "@" or a VIN-shaped token, and a figure that is not read keeps no printed text.
- A check that is not there or has expired is the site's not-found page.

## The examples

Two made-up documents in `src/check/example.ts`: a dealer quote (`EXAMPLE_QUOTE`: a selling price, a doc fee and paint protection, with a total $500 over its lines) and a repair estimate (`EXAMPLE_REPAIR`: a front brake job whose pads-and-rotors labour line charges $253.75 for 1.5 hours at $145.00, $36.25 more than its own hours and rate, with every other figure following from the lines as printed). Neither names a state, a business, a person or a car, so no state's rule is applied. Each is checked by `codeExaminer` on every request (`exampleResult`, `exampleRepairResult`), exactly as a visitor's reading is, so the marks and the cards are code's own findings and never words typed for the picture; the form's tilted cards use the quote.

`/check/example/quote` and `/check/example/repair` draw that result with the result page's own functions (`examplePage`): an "Example" label and "A made-up document, checked the same way as yours." beside the heading, then the document and the findings, then "Check your own", back to the form. They hold nothing of anyone's, so they are public pages, with the footer's line that the page's quotes are examples. Nothing of them is stored or counted: no row of any of the check's four tables, no attempt, no limit, no model and no link read. They have no share link, no "Get me other quotes", no card picture and no line about keeping.

## The card

`cardDataOf` (`src/check/card.ts`) and `renderCard` (`card-render.ts`), built against Hugging Face's server-drawn social cards: 1200 by 630, on a ground of soft colour fields by the kind of document (a dealer quote in a sunrise, a repair estimate in a saturated blue hour, `CARD_GROUNDS`), with nothing under 40 px. It carries the kind ("Dealer quote, checked", "Repair estimate, checked") and the total as printed, large, on a lit band; the count of checks as a chip, in the problem colour when it is not zero, and the count of notes; the headline of the biggest finding when it is a check; and the mark "Ambaron" at the foot. It carries nothing of anyone, so it is the same card on the result, the share page, a link preview and in a text. satori lays it out with the static Inter and Newsreader files from `@fontsource` on disk; resvg makes the PNG. It is drawn for each request and never stored.

## Settings

`CHECK` (`off`, `stand-in`, `openai`; off unless set; production refuses the stand-in, which reads every document as one made-up Florida quote, `STAND_IN_QUOTE` in `src/check/stand-in.ts`, so the whole flow can be walked on one machine; `openai` needs `OPENAI_API_KEY`), `CHECK_MODEL`, `CHECK_PER_ADDRESS_10MIN` (5), `CHECK_PER_ADDRESS_DAY` (20), `CHECK_DAILY_MAX` (2,000), `CHECK_DAILY_SPEND_MICROS` ($20), `CHECK_KEEP_DAYS` (30), `CHECK_LINES_KEEP_DAYS` (365). With `CHECK` off no route of the check exists.

## Known limits

- A PDF is not taken; a visitor with an emailed PDF sends a screenshot.
- HEIC is refused on the strength of Safari converting it; a real iPhone checks that.
- A dealer's page built by script shows no words to the link reader and is refused as having none.
- The read happens inside the request: a slow model answer holds the visitor's page open, up to the reader's own deadline.
- The card and the result page are drawn again for each request.
- Whether the result's document stays in view is decided from a guess at its height made from its lines and sections; a document whose labels wrap more than the guess allows can stick taller than the window, and then scrolls inside itself.
- A share link lives as long as its check and cannot be revoked.
- A photo's figures are confirmed only by the model's own printed text against its value; nothing independent of the model reads a picture. The reader's rules forbid a figure taken from words addressed to it.
- Text a visitor does not see because a stylesheet hides it, or because it sits in a closed `<details>`, still reaches the model from a link; a challenge page is known only by markers in its body.
- `fromThisSite` lets through a form with `Origin: null` from a browser that sends no `Sec-Fetch-Site` (older than this piece, shared by every form of the site).
- `CHECKS_AT_ONCE` is counted in each process; several servers multiply it. The system's name resolver is not bounded beyond the reading's deadline.
- The share page's card is fetched at an address that carries the share token, as the page's own address does: the same secret, reaching only this server.
- `check_demand.check_id` stays in the table and is never written.
- The reading carries no document date, so a state's fee cap is taken on the day of the check, not of the deal; and no Michigan statutory cash price, so its percentage cap is taken on the selling price.
- A total that leaves out every tax line is not told from a pre-tax total, and passes.
- With no total of payments printed, a first payment due well past a month can raise a level payment past the tolerance and be flagged.
- A label that names a person in words alone (no digits, no "@") is kept on the private result and in the kept lines; the share page and the card never show a label.
