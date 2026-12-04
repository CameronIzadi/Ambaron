# The website's public pages

This is the contract for the website's public pages: the pages that hold nothing of anyone's, which a visitor reaches without signing in. Change the contract and the code together. The three classes of page (public, private and the one card page), their headers and the site's files are in `src/site/policy.ts` and `src/site/assets.ts`; the private pages (signing up, signing in, the account) are in `docs/account.md`, and the pages behind a dealer's links in `docs/dealers.md`.

## The three classes of page

Every page of the website is one of three classes (`src/site/policy.ts`): public, private, and the card page, which is one page. A path gets its class from `registerPagePath(app, path, kind, policy)`, called before the path's own routes, so the headers are set before any handler runs and an error's answer on that path carries them too.

**Public** (holds nothing of anyone's): `/`, `/pricing`, `/calculator` (its GET), `/terms`, `/privacy`. Headers:

- `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'` (`PUBLIC_CSP`)
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and no `Cache-Control`: a browser may keep the page.

A public page loads the site's one script as a file (`<script src="/assets/site.<hash>.js" defer>`) and nothing else that runs: no inline script, no `<style>`, no `style` attribute, no inline event handler, no `javascript:` address, no `noindex`. It names no other host: every `href`, `src` and `action` is a path on this site, an anchor, `sms:` or `mailto:`. It links only to pages that answer and to anchors that exist (a form's anchor names a place on its answer: the calculator's `#result`; a private page does the same, as the delete form's `#confirm`, `docs/account.md`). It works with script off: the phone menu is a `<details>`, and every form posts.

**Private** (answers a form, or sits behind a token or a session): every page and every form of signing up and signing in, the account's three views (`/account`, `/account/details`, `/account/privacy`) and its switch, the plan's routes and every panel they answer with (`docs/account.md`, "Managing Plus"), sign-out, the waitlist's state form and invitation, the two dealer paths, and the calculator's answer to a POST. Headers:

- `Content-Security-Policy: default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'` (`PRIVATE_CSP`)
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.

A private page has no script at all, no `<style>` and no `style` attribute, and carries `<meta name="robots" content="noindex">`. Every value written into it goes through `escapeHtml` (`src/site/html.ts`).

**Card** (one page: `GET /account/card`, where a signed-in buyer on Plus types a new card into Stripe's own fields): private in every way but its script. Headers: `CARD_CSP`, which is the private policy plus `script-src 'self' https://js.stripe.com https://*.js.stripe.com`, `frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com` and `connect-src https://api.stripe.com`, exactly Stripe's list for Stripe.js with cards only; and `nosniff`, `no-referrer`, `no-store`, as a private page. `docs/account.md`, rule 11, says why each host is there. The path is registered as `card` after `/account/*` is registered private, and its middleware gives it the private class's headers like any private path: only the route itself sets `CARD_CSP`, on the one answer that carries the card page, and only after that page has been built: a page that fails to build (a deployment without `js/card.js`, say) is answered with the card form's panel under the private class's header. So every other answer of the path keeps `PRIVATE_CSP`: a redirect or a panel the route answers with, an error's answer (a thrown session read among them), a HEAD (answered with no card set-up), a POST, a trailing slash (no route), and an escaped spelling of the path, which the router decodes before it routes and the route sends by a redirect to `/account/card`, the one spelling it answers with the page. The page is built with `sitePage({ kind: "card", scripts: [STRIPE_JS, "js/card.js"] })`, the one kind of page the layout lets name scripts: two deferred `<script src>` at the end of the body, Stripe.js from `https://js.stripe.com/endive/stripe.js` (never copied into the site, as Stripe requires) and then the site's `card.js` at its hashed address. No inline script, style or event handler, and `noindex`.

**On every path of any class**, a POST whose `Sec-Fetch-Site` (or, without it, `Origin`) says it came from another site is answered 403 with a fixed page that says nothing was changed (`fromThisSite`), and a form over `MAX_FORM_BYTES` (8 KB) is answered 413 with "That form is too large." before it is read. The site's own refusal, `refusedPage(back)` in `src/account/pages.ts`, has one button back to the page the refused form was on, a fixed path the route names (`/signup`, `/signin`, `/calculator`, the home page by default, or the view of the account the form is on: `/account`, `/account/details` or `/account/privacy`) and never an address read from the request; sent back to a view of the account it is a signed-in buyer's page and has the signed-in nav, and every other refusal the signed-out one. The dealer paths have their own refusal (`docs/dealers.md`).

Every page is built with `sitePage(...)` (`src/site/layout.ts`): the head, the nav, the page's body in `<main>`, the closing with the email field when the page has one, and the footer. The head loads, in order, `fonts.css`, `base.css`, `nav.css`, `foot.css`, `close.css` with a closing, then the page's own sheets, then the script on a public page only.

**The footer's line about examples.** The footer ends "© 2026 Ambaron." on every page. Only a page built with `sitePage({ examples: true })` adds "All vehicle listings, messages, quotes and deal sheets shown on this page are illustrative examples.": the home page (its thread, How it works and the deal sheet are made up) and the three sign-in pages whose drawn phone shows the example listing (`/signup`'s form, `/signin`'s form and "Check your texts"). The sentence is in `<span class="kt-foot__examples">`, which `signin.css` hides below 960px, where the drawn phone is hidden too, so a phone that shows no example does not read it. The pricing, calculator and policy pages, the account page, "One step left", the waitlist's and the dealers' pages show no example and do not carry it.

## The site's files (`/assets/`)

The files are in `app/site/`, found from the module (`SITE_FOLDER` in `src/site/assets.ts`), so the server built into `dist/` finds the same folder. Every file there is in the repository: git ignores none of them.

- **Served:** the files of `site/css`, `site/js`, `site/img` and `site/fonts`, read once at start and kept in memory. Each is served at `/assets/<name>.<hash>.<extension>`, the hash the first 10 hexadecimal digits of the SHA-256 of the bytes served, with its type (`text/css; charset=utf-8`, `text/javascript; charset=utf-8`, `image/avif`, `image/jpeg`, `image/svg+xml`, `font/woff2`, `text/plain; charset=utf-8`), `Cache-Control: public, max-age=31536000, immutable` and `X-Content-Type-Options: nosniff`. A changed file has a new address.
- **How a page names a file:** `assetPath("css/base.css")` in code, `@@img:name@@` in a part. A file that does not exist throws when the page is built, so the start stops instead of serving a dead link.
- **Stylesheets** are served without their comments, and each `url()` in them is replaced by the address of the file it names, relative to the sheet. A `url()` to anything the site does not serve (a `data:` address, another host, an absolute path, a missing file) stops the start; no stylesheet names another host or uses `@import`. The fonts, the film grain (`site/img/grain.svg`) and the painted grounds of the sign-up and sign-in pictures are reached this way. A ground is named by two rules of one selector (`site/css/signin.css`): first a plain `url()` to its JPEG, which a browser that reads no `image-set()` keeps, then an `image-set()` with its AVIF at the size the panel is drawn (720 wide), its AVIF at the painting's own 1024 pixels for a dense screen, and the JPEG again for a browser that reads no AVIF. From 1680px of window width, where a panel is wider than the small cut, a third rule names the larger AVIF for every density, with the JPEG behind it. The ground behind a notice has one size in the two formats, named the same way. The browser chooses; no page names a ground in its markup and no script chooses one. The cut files are in the repository and the paintings they are cut from are not: `site/prompts/prompt-paint-2.txt` and `prompt-paint-3.txt` are the prompts, and `python -I prototypes/tools/cut_grounds.py <folder of paintings>` is the whole of how a painting becomes the served files.
- **Stops the start:** a file of a kind not in the list above, a name that is not letters, digits and dashes, and two files of one name in two folders.
- **Never served:** `site/parts/` (the markup the pages are built from, read by `src/site/parts.ts`) and `site/parked/` (parts that came off the pages, kept with a `README.md` that says what each is and what must exist before it comes back; neither read nor served). An address the site does not serve, one that tries to leave the folder among them, is answered 404 with "Not found.": the name is looked up in the map made at start, and no path from a request reaches the file system.

## The home and pricing pages (`/`, `/pricing`)

Both are public, hold nothing of anyone's and are built once at start (`src/site/home.ts`, `src/site/pricing.ts`), so every request gets the same bytes. The pricing page's prices and each plan's numbers are filled from the settings the server runs with (`src/site/settings.ts`, given to `registerSite` as `settings`; the loader's defaults when a test builds the website without them), by `{{name}}` words as the policy pages are, and `{{#payments}}...{{/payments}}` and `{{^payments}}...{{/payments}}` blocks are kept or dropped by whether a buyer can pay for Plus (`paymentsOn`, the same answer as `paymentsFrom`): while payments are off the Plus card says "Not on sale yet." and the page says nothing of moving to Plus or managing it. The home page labels the Buying Pass's work with one quiet line (`.soon` in `base.css`), "The Buying Pass is not on sale yet. It opens first in Florida.", in each section that shows it.

- **Home:** the parts `site/parts/home/10-hero.html`, `15-statement.html`, `20-steps.html`, `25-rows.html`, `30-sheet.html`, `50-channels.html`, in that order (`SECTIONS` in `src/site/home.ts`), each with its own sheet (`hero.css`, `statement.css`, `steps.css`, `rows.css`, `sheet.css`, `channels.css`) after `scene.css`, which the scenes of the steps and the rows share, and `device.css`; then the closing.
- **Pricing:** `site/parts/pricing/10-pricing.html` with `pricing.css`, then the closing.
- **Shared parts:** `site/parts/shared/nav.html`, `close.html` and `foot.html`, filled for each page.
- **The drawn iPhone** is `site/css/device.css`: one device in styles, every length a share of its body's width (`--ip-w`), which a page only places and sizes. The home page loads it for its opening, and the pages of signing up and signing in for "One step left". The phones in the home page's first and third steps and in its one feature row with a phone wear the same frame (3 December 2026): each is sized from the screen its older drawing had, so the thread inside, its layout and its motion are as they were, and the row's phone, which hangs from the upper edge of its scene, is the device cut there (`.ip--hung`: lower corners only, no buttons, no island). The rim carries a bright polished edge and a thin line of shade, drawn in styles; no picture file is part of the phone.
- **The bar.** Under 960px it is the name, the menu button and the sheet under it (`<details>`, so it opens with no script). From 960px it is flat and as wide as the page: the name, three words (Product, Channels, Pricing), then Log in and Get started, or Account for a signed-in buyer. Product is a button that opens one panel as wide as the page, with links to places that exist: the home page's sections, the plans and the calculator. The panel opens in styles alone, while the pointer is over Product or the panel, or while the focus is inside either, because a private page has no script; a tap or a click on the button gives it the focus. The script only lets go of it (below). Not tested in Safari or on iOS, where a click does not give a button the focus.
- **Tokens a part may hold,** filled by `fillPart` (`src/site/parts.ts`): `@@img:name@@` (a picture's address), `@@href:page@@` and `@@href:page#anchor@@` (a page of `PAGE_PATHS`; only `#anchor` on that page itself), and `<!--@if flag-->...<!--@end-->` or `<!--@if !flag-->` (the flags: a page's name, `has-close`, `signed-in`, `examples`). A token, a flag or an open block a part cannot fill throws by the part's name when the page is built.
- **The email field:** the hero's and the closing's forms post to `/signup` with one field, `email`, `maxlength="254"`, `required`. Every "Get started" that is not a form's own button (the bar's, the phone menu's, the footer's and the pricing page's three) is a link to the sign-up page, `/signup`, from every page: never an anchor on the home page, which from another page landed a visitor part-way down it with the headline under the bar (3 December 2026). Where the bar's sign-up button points was read from the stored home pages of the site study (`output/research/references/sites/`, read 1 December 2026): Linear, Modal and Vercel `/signup`, ElevenLabs `/app/sign-up`, Devin and Baseten a sign-up page on their app's host, Poke `/get-started`; none points at an anchor on its own home page.

## The one script (`site/js/site.js`)

One file, loaded deferred on public pages only. It is the design's motion, each block doing nothing where its part is absent: the nav's ground once the page has scrolled, letting go of the desktop bar's panel (on Escape and on a choice; the panel itself opens in styles alone), and the phone menu's closing (on a choice, Escape, a tap outside, focus leaving, the window growing past 960px), the hero's last exchange arriving once, How it works as tabs, the deal sheet's lines, the statement filling as it scrolls, the channel words as tabs that change on hover, the closing's sunrise, and the reveal of content as it scrolls into view. Every page works without it.

It may not send anything anywhere or run code it was not shipped with: no `fetch`, `XMLHttpRequest`, `sendBeacon`, `WebSocket`, `EventSource`, `import()`, `eval` or `new Function`, and the public header allows no connection (`connect-src 'none'`). It never reads a form's field (no `email`, no `.value`) and never writes a `style` attribute, `innerHTML`, `outerHTML` or `insertAdjacentHTML`; a style it changes is set through `element.style`.

## The card page's script (`site/js/card.js`)

A second script, for the one page of the card class and no other: `site.js` stays the public pages' one script, under its rule above. `card.js` sets Stripe's Payment Element into the card page, and when the element reports it is ready (its `ready` event) removes the sentence about script and enables "Save card", which the page sends disabled; when the element reports it could not load (`loaderror`), `Stripe(...)` or `elements(...)` throws, or Stripe.js did not load at all (no `window.Stripe`), it puts its load sentence in the script sentence's place and leaves the button disabled: that it runs proves script is on. On "Save card" it asks Stripe to confirm the card set-up, and posts the page's own form once Stripe says the set-up succeeded or is being confirmed; the server reads the set-up from Stripe and decides. It has no dependency and makes no request of its own (no `fetch`, `XMLHttpRequest`, `sendBeacon`, `eval`, `document.write` or `http` address; Stripe.js makes Stripe's), reads no field's value and sets none (the set-up's id in the form is the server's; it sets only the button's `disabled`), writes no markup (`textContent` only), and its three sentences are fixed words, never Stripe's message. With script off nothing runs, and the page keeps its sentence about script with the button disabled. `test/account-plan.test.ts` reads it for those limits and runs it in `node:vm` against a stand-in Stripe for each of its paths (Stripe.js missing, fields silent, ready, not loaded, the set-up confirmed or being confirmed, a card refused, any other answer or a throw); it has never met Stripe.

## The fonts

Served by the app from `site/fonts/`, latin subsets in `woff2`, declared in `site/css/fonts.css` with `font-display: swap`. Nothing is loaded from a font host.

- **Inter** (`inter-latin-wght-normal.woff2`, a weight axis, declared 400 to 600), from `@fontsource-variable/inter`.
- **Newsreader** (`newsreader-latin-opsz-normal.woff2`, optical size and weight axes, upright only, declared 400 to 500), from `@fontsource-variable/newsreader`.
- **Geist Mono** (`geist-mono-latin-400-normal.woff2`, `geist-mono-latin-500-normal.woff2`), from `@fontsource/geist-mono`.

All three are under the SIL Open Font License 1.1. Each licence's text is beside its font (`inter-OFL.txt`, `newsreader-OFL.txt`, `geist-mono-OFL.txt`) and is served with the files. The packages are dev dependencies at 5.3.0 in `package.json`; the running server reads nothing of `node_modules` for them.

## Tests of the classes, the files and the pages

`test/site-pages.test.ts`: the three policies as fixed strings; the card page as the only page behind a session with a script (two, deferred, neither inline, Stripe's then ours), its header, and none of the buyer's things in it; the public headers on every public page and the private headers on every private GET and on every path that answers a form (`PUBLIC_PATHS`, `PRIVATE_GETS`, `PRIVATE_POSTS`), and on an error's answer for a path of either class, a thrown session read on the card page's path among them (`test/account-plan.test.ts` holds the card path's other answers: a HEAD, an escaped spelling, a trailing slash, a POST, the panels); a public page's one script, no inline script or style, no other host, links that answer and anchors that exist, the menu and forms with script off; a private page with no script or inline style; the refusal's way back for each form; the footer's line about examples on each class of page, and the drawn phone's lines; the words the home and pricing pages must and must not carry; nothing parked served; the one script's limits. `test/site-assets.test.ts`: addresses, caching, the 404, a missing file throwing, the fonts and the rewritten `url()`, no other host in a stylesheet, the folder found from the module, every file in the repository, and the parts' tokens.

## The calculator (`/calculator`)

A page of its own where a shopper types a car's price and a ZIP code and gets the estimated out-the-door total with its lines: the owner's day-one marketing tool, from his launch plan. No sign-in, no model, nothing stored, nothing logged of what was typed. Code: `src/site/calculator.ts` (the page), its routes in `src/http/site.ts`, its stylesheet `site/css/calculator.css`. Linked from the footer of every page ("Out-the-door calculator") and from the panel the desktop bar's Product opens; the bar's own three words, the phone menu and the home page's sections carry no link to it.

### Every figure and word about tax is the estimate's

Rule 14 (`AGENTS.md`) and `docs/estimate.md`, "For the public calculator". The page imports only `src/estimate/index.ts`: `calculatorEstimate({ priceDollars, zip }, asOf)` for the answer, `CALCULATOR_PRICE_MAX` and `dollarText` for its own sentence about the price. It types no figure, no rate, no fee and no sentence about tax. What it writes:

- **Full** (a Florida ZIP code): the total line's label and amount first, large; then each line, its `label` on the left and its `amount` on the right; where a line's `text` says more than its label and amount (title and registration with the plate not known, which spells out both cases), the rest of that text under the label; then each `assumptions` sentence and each `notes` sentence, in the function's order.
- **Tax only** (a ZIP code in one of the states `src/estimate/states.ts` lists): the same, except that the first note (what the figure leaves out: local taxes, the dealer's fees, title and registration) sits directly under the total, so the figure is labelled as tax only in the estimate's own words; it is not repeated below.
- **None** (any other ZIP code, an unknown one among them): the function's `unavailable` sentence alone, and no figure. The email field follows, as on every answer.

The `plate` input is left out: "Do you have a plate to move?" needs explaining to most shoppers, so the page uses the function's default, and the title and registration line shows both cases.

The instant is the app's clock (`HttpDeps.now`, handed to `registerSite`), so a Broward ZIP code gets 2027's surtax from 1 January 2027.

### The form

`<form method="post" action="/calculator#result">` with two fields and one button, and no script of its own. The anchor is the answer's own id, so the browser scrolls to the total, which on a small phone is below the fold; it is not sent to the server, and nothing typed is in the address:

- **Price** (`price`): whole dollars, as digits or as digits with a comma before each group of three, after an optional dollar sign, with spaces around and nothing else: "$28,500", "28500" and " $ 28,500 " are one price; "28,50", "2,85,00", "28 500", "28,500.00", "28k", "-5000" and "$0" are refused, so no typing is read as some other price. At most 20 characters. From $1 to `CALCULATOR_PRICE_MAX` ($10,000,000); the page checks it before it asks, since the function throws `RangeError` outside that.
- **ZIP code** (`zip`): five digits, with spaces around them let through.
- A field the page cannot take gets its fixed sentence under it (`aria-invalid`, `aria-describedby`), the answer is 400, and nothing is worked out. An empty form gets both sentences.

The answer is the same page with the result under the form and both fields filled with what was typed, escaped. Nothing typed goes into an address: the form posts, the answer is the page itself (no redirect), and no link carries a field.

### Two classes on one path

The GET is a public page (the site's one script, for the nav and the reveals; built once at start; no figure on it before anything is typed). The answer to a POST holds what a visitor typed (a price and a ZIP code, which name no person), so it is built as a private page (`sitePage({ kind: "private" })`: no script, `noindex`) and leaves with the private class's headers: `PRIVATE_CSP` and `Cache-Control: no-store`.

`registerPagePath` gives a path one class for every method, so the path is registered as public, and a middleware registered before it, around everything else on the path, rewrites those two headers on the finished answer to every POST: the page, a refusal of a field, the 403 for a form from another site, the 413 for a form over 8 KB, and an error's answer alike. `Referrer-Policy: no-referrer` and `nosniff` are the same in both classes.

### Limits

- The form is a few short fields: one over `MAX_FORM_BYTES` (8 KB) is turned away, 413, before it is read. A POST from another site is refused, 403, as on every page (`fromThisSite`).
- **No rate limit of its own.** It reaches no provider, stores nothing and asks no model: each answer is a plain function of two fields and the clock, the same work as serving a page.
- **Nothing is logged** of what was typed: the route logs nothing, and the app's error handler logs the method, the route as registered and the error's class.

### The words on the page (for the owner)

Every sentence a visitor reads that is the page's own, in `src/site/calculator.ts`; everything in the answer is the estimate's (`src/estimate/wording.ts`):

- Title: "Out-the-door calculator | Ambaron".
- Head: "What a car may cost out the door."
- Line under it: "Enter the price and your ZIP code to see an estimate of the total, line by line, where Ambaron can work one out. It assumes the dealer is in your state."
- Labels: "Price", "ZIP code". Button: "Estimate".
- A price the page cannot take: "Enter the price in whole dollars, from $1 to $10,000,000."
- A ZIP code the page cannot take: "Enter a five-digit ZIP code."
- Footer link: "Out-the-door calculator".

The line that says an estimate is not a dealer's quote is the function's own note ("This is an estimate from public tax rates and typical fees, not a quote from the dealer.", or the tax-only one), not a second sentence of the page's.

### The look

In the design's language, against the pricing page, one reference section a part: the head after the pricing head (Granola's pricing head: a centred serif claim and one line); the form in a white card after a pricing plan card, with the sign-in form's labelled pill fields (`.kt-field`, after Claude's sign-in panel); the answer as a receipt after the pricing page's compare table (one bordered, rounded card, hairline rows), its total set like a plan's price figure, all amounts in tabular figures; then the site's closing with the repeated headline and the one email field (`sitePage({ closing: true })`), posting to `/signup`.

### Tests

`test/site-calculator.test.ts`: the empty GET (public headers, no figure, the form posting to itself, the email field posting to `/signup`, the footer's link, and in the nav only the panel's); a Florida ZIP code's total, every line, assumption and note equal to what `calculatorEstimate` gives for the same input and the app's clock, in order, and every figure on the receipt one the function gave; the app's clock (2027's Broward surtax); a tax-only state with its note under the figure; a state with no estimate (its sentence, and no figure but the price typed); a price with a dollar sign, commas and spaces; each refusal (not whole dollars, words, zero, negative, over the maximum, a short, long or lettered ZIP code, an empty form, no fields) with its sentence, 400 and no result; the maximum taken; what was typed escaped; nothing typed in a log line or a redirect; the POST's answer with the private headers and no script whatever the outcome, the 403 and the 413 among them. `test/site-pages.test.ts` holds the GET to the public class with the other public pages.

### Choices made here that Cameron should confirm

- The `plate` choice left out (see above).
- The tax-only note moved under the figure.
- The answer under the form, reached by `action="/calculator#result"`, which scrolls to it.
- The page's head, line, labels, button and two sentences above.

### Known limits

- The estimate's sentence for an unknown ZIP code and for a state with no line is written for a text ("I don't know that ZIP code, so I can't work out the tax.", "I can estimate the tax only for Florida and a few states with one statewide rate, and yours is not one of them yet."): on a web page the "I" is Ambaron speaking, which nothing on the page introduces.

## The privacy policy and the terms (`/privacy`, `/terms`)

Two public pages of text, linked from the footer of every page and from the texting consent line on the sign-up pages: the site's nav and footer, no form and no closing email field. Code: `src/site/policies.ts`, words in `site/parts/policies/`, style in `site/css/policies.css`, routes in `src/http/site.ts`. They are drafts: each opens with a draft notice and is sent with `X-Robots-Tag: noindex`, both from `POLICIES_DRAFT`. The figures on them come from the settings the server runs with, as the pricing page's do, the sentences the product already says come from the code that says them, and every period the privacy page states is held to the code by `test/site-policies.test.ts`. What each statement rests on, what is true only once a later piece is merged, the questions for counsel and what the owner must supply are in `docs/policies.md`.
