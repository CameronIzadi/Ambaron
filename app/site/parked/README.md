# Parked parts of the website

These are whole parts of the design that came off the home and pricing pages on 30 November 2026, in the two copy passes that made the pages say only what the first version of Ambaron does. They are kept here in the real site's form (the part's markup with its `@@` tokens, its styles, and its script where it had one), so a part can come back by moving its files into `site/parts/`, `site/css/` and `site/js/site.js` and naming it in `src/site/home.ts` or the page's part.

Nothing in this folder is served or read by the app. `src/site/assets.ts` loads only `site/css`, `site/js`, `site/img` and `site/fonts`, and `src/site/parts.ts` reads only `site/parts`; `test/site-pages.test.ts` holds that no file here has an address. The markup is as it was committed before the first copy pass (`2ad004d`), which is also where to look for its exact place on the page.

## `after-you-buy/`

- **What:** the home page's "Still on your side after you buy." section: four pastel cards (car value, loan rates, insurance renewals, the next car) and the "Works wherever you start." strip with its three tabs (Text thread, ChatGPT app, MCP server). `60-after.html`, `after.css` (the whole sheet), `after.js` (the tabs and the cards' draw on scroll, from `site.js`).
- **Where:** the home page's last section before the closing, `id="after"`; the nav's and the footer's "Ownership" pointed at it.
- **Why it came out:** the ownership watch (value, refinance, insurance) is not built and is in no plan; the loan-rate card is a financing comparison, which the owner put off on 30 November; neither a ChatGPT app nor an MCP server exists.
- **Before it comes back:** an ownership watch that is built and sold in a plan, with the plan's page saying so; for the loan card, a financing comparison the owner has brought back; for the strip, at least a second real way to start besides texting (and the nav's "Ownership" word with it).

## `how-close-step/`

- **What:** the fourth step of "How it works", "Close": a closing checklist (loan offers compared, fees audited, paperwork checked, delivery scheduled, plates and registration) and a delivery card. `close-step.html`, `close-step.css` (its rules, with the design's breakpoints). Its script was the steps' own, which handles any number of steps.
- **Where:** after "Negotiate" in the step list of `#how`.
- **Why it came out:** a financing comparison, contract review and pickup or delivery are put off until after launch (the owner, 30 November).
- **Before it comes back:** those services built and sold in the Buying Pass, and the pricing page's pass card listing them again (see `pricing-pass-cells/`).

## `proof-figures/`

- **What:** the figures row under the proof section's photograph ("Time and money back.": "~14 hrs of car buying you hand off", "$1,250–$2,750 of dealer profit to negotiate, per car", "$601 less than a human negotiator's $1,000 fee") and the caption over the photograph ("Saturday, 10:00 AM. In your driveway." and "Ambaron books the delivery once the paperwork has been checked line by line."). `figures.html`, `caption.html`, `proof-figures.css`. The figures' script is still in `site.js` (the proof block's second half), where it does nothing while no figure is on the page.
- **Where:** `#why`: the caption inside the photograph's `<figure>`, the figures after it.
- **Why it came out:** "~14 hrs" has no source in the write-up; "$601" was $1,000 less the old $399 fee, which the $199 pass replaced; the one sourced range, alone under a heading about the buyer's gain, read as a promise of savings. The caption said Ambaron books a delivery, which is put off.
- **Before it comes back:** figures with a source for each, stated with the source's "about" or "roughly", under a heading that matches them; for the caption, delivery built and sold.

## `hero-partner-strip/`

- **What:** six labelled placeholder cells under the hero ("L-01 · Partner" to "L-06 · Partner"), the design's slot for partner logos. `partner-strip.html`, `partner-strip.css`.
- **Where:** directly under the hero's scene, inside `#top`.
- **Why it came out:** there are no partners and no customers, and the copy rules allow no "trusted by".
- **Before it comes back:** real partners who have agreed to be named, with their own logos.

## `channels-chat/`

- **What:** the third channel word, "Chat" ("Always-on, personalized chat that takes your search to dealers day and night, and brings each answer back to your thread."), and its photograph (`c-03`). `chat.html`. The channels script takes any number of words, so nothing else changes when it comes back.
- **Where:** after "Email" in `#reach`, and third in its photograph frame.
- **Why it came out:** dealers are reached by email only (the owner, 29 November): Ambaron does not chat or text with dealers.
- **Before it comes back:** a second dealer channel that is built and that the owner has chosen.

## `pricing-pass-cells/`

- **What:** three cells of the Buying Pass card on the pricing page: "Financing comparison", "Contract review, line by line" and "Delivery or pickup". `pass-cells.html`.
- **Where:** the last three of the pass card's six cells (`.kt-pricing__cells`).
- **Why it came out:** the owner put all three off until after launch on 30 November, and nothing a buyer reads may say the pass includes them.
- **Before it comes back:** each one built, and the owner's word that the pass sells it; the pricing page's "Is the $199 a fee on the car?" answer then lists it again.

## `home-before-mocks-2/`

- **What:** three sections of the home page as they were merged on 1 December 2026, set aside on the mock branch `going-live/website-mocks-2` on 2 December: the three cards under "Your search and the dealers, handled in one thread." (`15-points.html`, `points.css`), the Watch, Quote and Negotiate steps (`20-how.html`, `how.css`), and the statement with its photograph of a car in a driveway (`40-proof.html`, `proof.css`, `p-03.jpg`). Their script is still in `site.js` (the "How it works" and proof blocks), where it does nothing while the parts are off the page.
- **Where:** after the hero, in that order with the dark panel between the steps and the statement.
- **Why they came out:** the owner looked at them beside other companies' sites and found them weaker in design and motion; two of the three cards and two of the three steps showed the Buying Pass, which is not on sale. The mock replaces them with a statement in two tones, three steps of the watch and four feature rows.
- **Before they come back:** they come back as they are only if the owner turns the mock down. If he approves it, these files and their script blocks can be deleted.
