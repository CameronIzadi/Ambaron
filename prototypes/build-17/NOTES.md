# Build 17: running notes

Build 17 adds three pages to the home page mock: pricing, sign-in and account. These notes hold what was
decided along the way that the brief did not say, what had to change, the tradeoffs, and what Cameron should
know.

## State (2026-11-28)

- Build 17 holds four pages, each a complete file that opens locally: `ambaron-standalone.html` (home),
  `pricing.html`, `signin.html` (six states), `account.html` (two states).
- It was copied from build 16, which is committed. Build 16 is untouched and still in the project (see
  "Things Cameron should know").
- Checked: see "What was checked" below.
- Reviewed twice by Sol 6.2 at xhigh: the first build, then the second round of changes. What was fixed and
  what was left is below.
- Committed in small commits and pushed, after Cameron asked for that in this session. The first thirteen
  commits (`b924d5f` to `af516b7`) went onto `agent-build` before the lead session asked for a branch of its
  own. The second round is fourteen commits on `website-pages` (`920ec99` to `e9dcb45`).
- Merged: Cameron saw the second round and said "Merge it". `website-pages` was merged into `agent-build`
  without squashing (`750facb`), and `main` was fast-forwarded to it, both on GitHub. Further website work
  goes on `website-pages` again, in the worktree at `.claude/worktrees/website-pages`.

## What Cameron chose (2026-11-28)

| Choice | His answer |
|---|---|
| The Buying Pass's length | Leave it out. The page says what the pass covers and when you pay. |
| A refund guarantee | Leave it out. |
| Where the pass sits | One wide card under Free and Plus, not a third card in the row. |
| The ownership watch under Plus | Leave it off the pricing page. The home page's line stays for now. |
| The "One step left" page after the email field | In, and the home page's email field leads to it. |
| The sign-in page on a wide screen | The form on the left and the iPhone on a Dawn card on the right. Phones get the form alone. |
| What the account page shows besides the conversations setting, phone, email and sign-out | "Plan and usage", "Delete my data", and in his own words "Any cars they asked to look for". He did not pick the alerts switch, so there is none. |
| Naming where Ambaron is available | Say nothing. |
| How the plans state the text allowance (second round) | "Limited" on Free and five times that on Plus, as the products you talk to do. The counts stay in the questions. |
| Other ways to sign up and sign in (second round) | Add "Continue with Google". No emailed link. |
| How Ambaron learns the number of a buyer who starts with Google (second round) | From their first text, as today. No number is typed. |

My reading of "Any cars they asked to look for": the buyer's searches, each shown as Ambaron read it back,
with the cars Ambaron has shown for it so far. The group is headed "Cars you asked Ambaron to find". If he
meant only the searches, the three small car cards come out.

## Decisions that were not in the brief

1. **The nav, the closing and the footer are shared parts.** In build 16 the nav lived inside the hero's file
   and the footer inside the closing's. They are `source/shared/nav.html`, `shared/close.html` and
   `shared/foot.html`, and every page is assembled from them. Checked before anything else changed: the
   rebuilt home page was pixel-identical to build 16 at 1440 and at 390 wide (0 pixels differ, full page,
   reduced motion, after the fonts loaded and the page was walked once).
2. **`assemble.py` builds every page from one list** (`PAGES`). It writes a complete file per page
   (`ambaron-standalone.html` keeps its name so the README and `tools/readme_picture.py` still work) and a
   fragment per page for the artifact host (`ambaron.html` as before, and `fragments/<page>.html`, which
   `.gitignore` now leaves out).
3. **Links between pages are written as `@@href:page@@`.** A complete file gets the other file's name. A
   fragment gets that page's published address from `source/links.json`, because one artifact cannot open
   another by file name. `@@href:start@@` is the email field: the page's own where it has one.
4. **A part can keep markup for some pages only** with `<!--@if flag-->...<!--@end-->`. The nav uses it to
   mark the current page and to show "Account" in place of "Log in" and "Get started" on the account page.
5. **`preview.py` takes a path** (`pages/pricing/10-pricing.html`), opens widths under 600 as a touch phone,
   and can open a part at a state (`...html#sent`).
6. **Two checks are part of the build:** `source/check_pages.py` (every page and state at 1440 and as a
   touch phone at 320, 360, 390, 430 and in landscape: overflow, errors, targets under 44px, the menu, and
   that every link leads to a file and an id that exist) and `source/check_flows.py` (walks the four pages
   on a desktop and a phone, follows every link between them, sends both forms and works every control).
7. **The wording for the new pages is its own file,** `source/COPY-17.md`, with what the reference sites'
   pricing and sign-in pages do with words. `COPY.md` is the home page's and is unchanged.
8. **`source/BRIEF-17.md` is the brief for the new pages.** `BRIEF.md` still says "$399 per car bought" in
   its product facts, because it is the home page's brief as it was. BRIEF-17 says that line is out of date.
9. **Shared styles added to `base.css`:** `.kt-dawn` (the hero's colour world on any rounded card),
   `.btn--lg`, `.btn--block`, `.kt-field`, `.kt-link`, `.kt-mock`, and a fallback font (item 15). The home
   page uses none of them except `.kt-link`, in the line an artifact shows after the email field.
10. **The example QR code is a real one,** drawn with the same `qr` package the server uses (read from
    `app/node_modules`; nothing in `app/` was changed), at the server's settings: `SMSTO:`, medium error
    correction, a border of four modules, 41 modules a side. It holds a made-up number in the range kept
    for fiction, (305) 555-0142, and the example code from the server's own notes, K7QM-2XHD. A worker read
    it back from a screenshot with OpenCV.
11. **One mock page holds all five sign-in states,** chosen by the address's hash (`signin.html#sent`),
    with a strip under the page that lists them. The real site serves five separate pages. A strip of the
    same kind switches the account page between a buyer on Free and one on Plus.
12. **The pricing page's head is "Free until you send Ambaron to the dealers."** It first read "Free until
    the negotiating starts." The review pointed out that the payment is made when the buyer asks Ambaron to
    contact dealers, which is before any negotiating.
13. **The pricing page's buttons all lead to the email field.** There is no checkout on the website: an
    account starts on Free, and Plus and the pass are bought from the buyer's thread. The line under the
    plan cards says so.
14. **The drawn phone on the sign-in page does not move.** The first version had the example sign-in text
    arrive after a typing indicator, as the hero's last message does. The review found that a visitor who
    sent the form before that finished saw the text appear at once, which reads as proof that a link went
    out. The page must look the same whatever was typed, so the animation is gone.
15. **The three new pages use a fallback font sized to Inter** (Arial with Inter's widths and line metrics,
    declared in `base.css`). With delayed fonts, text set in a fallback of another width wrapped
    differently and moved what was under it when Inter arrived: the Sign in button on a phone dropped 25px.
    With it, each new page shifts no more than the home page does. The home page keeps the stack it was
    checked with.
16. **The sign-in columns hang from a fixed distance down, not from the centre.** A centred column moved
    when its lines re-wrapped (the "Check your texts" heading jumped 13px). The form and "Check your texts"
    start at the same height, so the heading stays put when the form is sent.
17. **"One step left" has the QR block twice in its markup,** once before the button (shown above 960px) and
    once after the written-out text (shown below it), so what a screen reader reads follows what is seen.
18. **The account page shows the masked number as the server writes it,** with asterisks: `***-***-0142`.
19. **The second round (Cameron, 2026-11-28, after seeing the pages).** He asked two things: whether other
    companies print how much usage each plan gets, and whether a buyer should be able to sign in and sign up
    with email "like google account", typing their phone number at sign-up.
    - What the captures showed: five of ten pricing pages print a number (Lovable, Clay, ElevenLabs, Modal,
      Baseten, which sell metered credits) and five print "limited" and a multiple (Claude, Cursor, Mistral,
      Perplexity, Granola, which are products you talk to). Seven of eleven sign-in pages offer Google.
    - What I told him about the server: the sign-up email is unverified and nothing signs in with it; Ambaron
      cannot send email; and a typed phone number is the risky part, because a typed number that is trusted
      lets anyone attach another person's number to their account, and a code texted to a typed number lets
      the form be used to text strangers.
    - What he chose is in the table above. The typed phone number from his message is not in the design.
20. **"5x the texts of Free"** on the Plus card and "5x Free" in the table. 150 is five times 30. The
    counts are in the question "How many texts do I get?".
21. **A sixth sign-in state, "Get started" (`#join`),** is the server's `GET /signup` with Google added:
    "Continue with Google", "or", one email field. Both lead to "One step left". The sign-in form's "Get
    started" link goes there. The home page keeps its one email field and nothing under it, which is
    Cameron's rule for that page, so Google is not on the home page.
22. **The drawn phone on "Get started" shows the buyer's first message and Ambaron's answer,** from the home
    page's thread, where the sign-in pages show the sign-in text. It is one phone in the markup with parts
    shown per page, and the script swaps its description for screen readers.
23. **The account page's two states now also show the two kinds of email address:** typed ("Not verified", on
    the Free state) and from Google ("Verified by Google", on the Plus state), with a "Sign-in" row that says
    how this buyer signs in. Tying those to Free and Plus is only for the mock: the two do not go together.
24. **The Google mark in the button is Google's own four-colour "G",** as its sign-in button is drawn
    everywhere. It is the one third-party mark on the pages.
25. **The reviewer's strip uses the fallback font too.** With a sixth link its last row re-wrapped when the
    web font arrived, which the load check counted as a shift of 0.03 to 0.04 on a phone.

## Tradeoffs

- **The drawn iPhone's styles are copied into the sign-in page** under its own prefix, not shared. The home
  page's phone is scoped to the hero, and moving it would have risked the home page. About ninety lines are
  duplicated.
- **The email field in an artifact needs one more click.** A complete file goes straight to "One step
  left". One artifact cannot open another by itself, so in an artifact the field's pill shows "One step
  left." with a link.
- **"One step left" puts the QR code first above 960px and the button first below it.** The server decides
  that from the browser's name. A mock has no server, so it goes by width.
- **No motion on the three new pages beyond hover states and the scroll reveals.** The one orchestrated
  moment planned, the sign-in text arriving, was removed for the reason in item 14.
- **A reviewer's strip sits under the sign-in and account pages.** It is outside the design and is the only
  way to reach the texted-link page, the dead-link page and the Plus state, which no click in the real
  flow leads to from a browser.

## What had to change

- **The home page's email field** no longer says "Thanks. We'll email you the number to text." It leads to
  "One step left" (Cameron's choice). That and its links are the home page's only changes.
- **Four lines of the pricing copy** after the review: the head (item 12); "Searching, alerts and estimates
  never need a pass" (it said they "stay free until then", which implied they stop being free); "Asking
  dealers for a written out-the-door quote is part of the Buying Pass" (it said a quote "comes with" the
  pass, which promises what a dealer does); "Ambaron arranges home delivery, or one short visit...".

## What was checked

- `check_pages.py`: 0 problems across 60 page, state and width combinations (54 before the sixth sign-in
  state). No sideways overflow, no
  console errors, the menu opens under 960px on every page, every link resolves.
- `check_flows.py`: 144 steps, 0 failed, on a desktop and on a 390px touch phone (112 before the second
  round). It includes: two
  different phone numbers give a "Check your texts" page that is the same byte for byte; the number and the
  email address never reach the address bar; Back does not bring the address back.
- Load shifts with fonts delayed 900 ms, at 1440 x 900, 1366 x 650, 1024 x 768 and 390 x 844, every page
  and state: none above 0.002, and the home page's own figure is 0.0005 to 0.001. The largest left is
  "Check your texts" at 1366 and 1024 wide, where the small line under the lead moves up one line.
- Read at full size: every page and state at 1440 and at 390, the sign-in states and the pricing page at
  320.
- Not checked: Safari and Firefox (Chromium only), a real phone, and the QR code under a real phone's
  camera. The fragments have not been opened inside the artifact host by a script; they are checked by eye
  after publishing.

## The Sol 6.2 review (xhigh, read-only, 2026-11-28)

Its verdict was "not ready to show the owner", for three things. Two were fixed. The third is what a mock
is: its forms and buttons do not reach a server.

Fixed: the drawn phone that could look like a delivery receipt (item 14); the pricing head and three lines
(above); focus stolen by an unknown hash on the sign-in page; the account page not scrolling to what
changed when the strip switches plan; the email address coming back with the Back button; the phone's text
alternative missing "If you did not ask for it, ignore this text"; the switch's off state and the phone
field's edge under 3:1 against white; the reading order of "One step left" on a phone; a sticky card taller
than a short window; a padding rule that lost to a later one; `assemble.py` leaving a badly written link in
the page and taking any address from `links.json`; `check_pages.py` passing when a page was missing and
always exiting 0.

Clean, by its own tests: the sign-in privacy rule (two numbers gave the same page byte for byte, nothing in
storage), heading order, the table's semantics, control names, keyboard focus, reduced motion.

The fixes were not sent back for a second review. The stopping rule from the project notes was applied: fix
a fault in what was just built, and write the rest down.

**The second review (the second round's changes only).** It found the sign-in privacy rule still clean: two
numbers give the same page and the same picture, and nothing typed reaches the address bar or storage.
Fixed from it: a half-typed email address or number outlived the page it was typed on (the forms are now
cleared on every change of page); "Continue with Google" on the sign-in page opened the account example
that says "Not verified" (it opens the one whose address came from Google); focus could land off screen
after Back on a small phone; the form's controls ran 20px past the panel's padding at 320px; the question
about texts said "about 150" beside a card that says "5x" (it now says "about five times that, around
150"); and the checks did not look at what was left in a field or at which page had opened. These fixes
were not sent back for a third review. Left: on a desktop window 480px tall the form's button is below the
first screen.

Left from the first review, and why:
- **The home page's phone menu needs script.** Under 960px the nav's links are in a menu whose button shows
  only once the script has run. That is build 16's behaviour and the home page was to stay as it was.
- **The home page still has `mcp.ambaron.app` in its "Works wherever you start" panel** and two upper-case
  labels. Both are build 16's. The address is one Ambaron does not own. Listed for Cameron.
- **Grey placeholder text inside the drawn phone** ("iMessage") is 2.6:1. It is a drawing of Messages,
  hidden from screen readers, and is the hero's own.
- **The "Phone number" label is 22px tall.** The field under it is the target.
- **"Text Ambaron" always uses the iPhone form of the address** (`sms:number&body=`). The server picks the
  form from the browser's name.
- **Claims it called beyond the owner's facts** are from the server's own rules, not the pricing document:
  alerts are not counted against the texts and never stop (`app/AGENTS.md`, rule 12), `manage plan` and
  `cancel plus` are the whole-message commands that send the plan page (same rule), and Plus is billed
  through Stripe.

## Things Cameron should know

- **Decided and not built on the server:** the Buying Pass, the out-the-door estimate, the red-flag and
  dealer-fee checks, and comparisons as a Plus-only feature. The pricing page states them as the plans
  decided on 2026-11-28 do.
- **The home page says the ownership watch is part of Plus** ("With Plus, at $20 a month, the same thread
  keeps watching the numbers that move once the car is yours"). The pricing page leaves it off Plus, as he
  chose. The two disagree until one changes.
- **"Paid by you, never by dealers"** was the old pricing section's line. Phase 2 of the roadmap sells
  dealers software for a monthly fee, so the pricing page does not say "never". It says who pays whom
  today.
- **Build 16 is still in the project.** The rule is that the build before is removed once the new one is
  committed. I left it because `CLAUDE.md`, which I was told not to edit, points at `prototypes/build-16/`
  in a dozen places, and he has not seen build 17 yet. Removing it is one `git rm -r`, with the `CLAUDE.md`
  lines changed in the same step.
- **Figures on the account page are examples** (12 of 30 texts, the search, the three cars, the ZIP code
  33133). The footer's "illustrative examples" line covers them.

## What turning these into the server's pages needs

The server's pages are `app/src/account/pages.ts`, served by `app/src/http/account.ts` under
`Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'`, with no script
on any page (`app/docs/account.md`).

Each part of the account page, as the brief asked:

| Part | Server today |
|---|---|
| "Signed in as" with the masked number, the Phone row | The server can fill this today (`maskedPhone`) |
| The Email row with "Not verified" | The server can fill this today (`email`; it also has "(no email on file)") |
| The conversations switch and its sentence | The server can fill this today (`improvementOn`, `POST /account/improve`) |
| Sign out | The server can fill this today (`POST /signout`) |
| The plan's name and line | Needs new server work: the account view does not read `customers.plan` |
| Texts this month against the limit, saved searches against the limit, checks a day | Needs new server work: the figures exist (`textsRunSince`, `entitlementsFor`, the searches table) and no page reads them |
| "See Plus" and "Manage plan" | Needs new server work: plan links are made and texted today, never shown on a page |
| The Buying Pass's status | Needs new server work: the pass is not built |
| The searches and the cars shown for each | Needs new server work: `app/AGENTS.md` lists "a page that shows the buyer their searches or the cars Ambaron keeps" as not built |
| Delete my data and its confirm step | Needs new server work: also listed as not built |
| "Verified by Google" on the Email row, and the Sign-in row | Needs new server work: there is no Google sign-in |

**Google sign-in is new server work, and it changes the contract.** `app/docs/account.md` says today that the
email address "is not verified, and it is not an identity", that nothing signs in with it, and that it is
never written to `customer_identities` (rules 13 to 16). With Google:
- An address Google has vouched for is a proved identity. It can be written to `customer_identities` (kind
  `google`, the account's stable id from Google, not the address), and a session can be started from it.
  An address typed into the form stays as it is today: unverified, never an identity.
- Signing up with Google still ends at "One step left". The code in the first text ties the number that
  texted to the Google account, as it ties it to a typed address today. Rule 16 changes: the browser that
  signed up with Google may be signed in once the text arrives, because Google has proved who is at the
  browser. For a typed address the rule stays.
- Signing in with Google for an account that does not exist yet should go to "One step left", not to an
  error. Saying "there is no account for this Google account" is safe: the person has proved the account
  is theirs.
- It needs a Google OAuth client, its two secrets in the settings, a callback route, and a `state` value
  tied to the browser. The redirect to Google is a server redirect, which the page's
  Content-Security-Policy allows. Google's button art is an inline `<svg>`, which it also allows.
- It does not need Ambaron to send email, and it does not need a phone number typed anywhere.

What the port has to replace, page by page:

1. **Script.** Every script goes. What each one does today, and what does it without script:
   - The five sign-in states are five server pages already, so the hash router is not needed.
   - The sign-in form and both email fields become real forms that post (`method="post" action="/signin"`,
     `action="/signup"`). In the mock they are `method="dialog"` and a script moves on.
   - "Sign in" on the texted-link page, "Sign out", the switch and "Yes, delete my data" become forms that
     post, each with the session's form token where there is a session. The switch becomes a submit button
     drawn as a switch, with `aria-pressed` or the words "Turn off" for a screen reader.
   - The delete confirm already works without script (it is a `<details>`). On the server it is better as
     its own page, so that the last step is a `POST`.
   - The nav's phone menu needs script today. The server's pages need either the links in the bar at every
     width, or a `<details>` menu.
   - The scroll reveals and the nav's frosted state on scroll are script, and are simply left off.
2. **Fonts.** The pages load Inter, Newsreader and Geist Mono from Google Fonts, which the policy blocks.
   Either the policy gains `font-src` and a `style-src` for a font host, or the fonts are served by the
   server itself and the policy gains `font-src 'self'`, or the pages fall back to system fonts. The
   fallback stack is already in `base.css`.
3. **Pictures.** The policy has no `img-src`, so the car photos (as `data:` addresses), the grain on the
   Dawn card and the dotted field do not load. Photos need `img-src 'self'` and to be served by the
   server. The grain and dots can be dropped. The QR code is an inline `<svg>` and already works.
4. **Values.** Everything a mock hard-codes is escaped and written by the server: the masked number, the
   email address, the plan, the figures, the searches, the line's number, the prepared text and its code.
   The `sms:` address takes `&body=` or `?body=` from the browser's name, as the server does today.
5. **One stylesheet per page.** The server sends its styles in one `<style>` element. `assemble.py` already
   puts `base.css` and a page's own styles in the same file, so the styles can be lifted as they are.
6. **The contract first.** `app/docs/account.md` is written before the code. The new account parts (plan,
   use, searches, delete) need their rules there before any of them is built, and the "One step left" page
   keeps its rule that a wide screen gets the QR code first and a phone the button.

## The lines `CLAUDE.md` should gain

Under "Design work":

- The current build is `prototypes/build-17/`: four pages (home, pricing, sign-in with its five states,
  account), each a complete file. Where the notes say `prototypes/build-16/`, read `build-17`, and remove
  build 16 in the same change.
- A build has more than one page. `source/assemble.py` builds every page in its `PAGES` list from
  `base.css`, the shared nav, closing and footer in `source/shared/`, and the page's own parts in
  `source/sections/` (home) or `source/pages/<page>/`. Links between pages are `@@href:page@@` tokens.
  Fragments for the artifact host go to `ambaron.html` and `fragments/`, and take the other pages'
  published addresses from `source/links.json`.
- Before publishing, run `python check_pages.py` and `python check_flows.py` in `source/`: both exit 1 on a
  problem. `tools/load_probe.py` samples the home page's hero only; for other pages, list the browser's
  layout shifts with fonts delayed.
- The pricing page follows the plans of 2026-11-28 and leaves out, at Cameron's word that day: how long a
  pass lasts, any refund, any state's name, and the ownership watch under Plus. It states the text allowance
  as "Limited" and "5x", as the products you talk to do (Claude, Cursor, Mistral), with the counts only in
  the questions. Searches and checks a day are numbers. It never says dealers do
  not pay Ambaron. Its buttons lead to the email field: nothing is bought on the website.
- The sign-in pages show two ways in: "Continue with Google" (Cameron, 2026-11-28; not built on the
  server, and it changes `app/docs/account.md`, rules 13 to 16) and the server's own phone number and texted
  link, with no password. A buyer who starts with Google still sends a first text, and that text supplies
  their number: no phone number is typed at sign-up. The page after the phone form is the same whatever was
  typed. Nothing on it may move or change in a way that could
  read as proof a link was sent: the drawn phone there is still.
- The account page shows searches and never edits them (only the buyer's own text changes a search), and
  shows the email address with "Not verified".
- A column that is centred in its row moves when web fonts arrive and its lines re-wrap. Hang it from a
  fixed distance. The new pages also use a fallback font sized to Inter (`Inter Fallback` in `base.css`).
- The published pages: pricing, sign-in and account each have their own artifact, listed in
  `prototypes/README.md`.

Under "Plans and prices", the home page's "With Plus, at $20 a month" line about the ownership watch is
still on the home page and is not in the decided Plus plan.

## Where each reference was taken from (captured live, 2026-11-28)

| Reference file in `source/refs/` | Public page |
|---|---|
| `granola-pricing-plans.png`, `-cards-foot.png`, `-compare.png`, `-questions.png` | granola.ai/pricing |
| `clay-pricing-wide-card.png` | clay.com/pricing |
| `claude-signin.jpg` | claude.ai/login |
| `lovable-signin.jpg` | lovable.dev/login |
| `harvey-signin.jpg` | app.harvey.ai |
| `lovable-account-plan.png` | docs.lovable.dev/introduction/credits-and-usage |
| `lovable-account-plan-2.png` | docs.lovable.dev/introduction/manage-subscription |
| `granola-account-rows.png`, `granola-account-switch.png` | docs.granola.ai/help-center/customising-granola/profile-and-preferences |
| `granola-account-switches.png` | docs.granola.ai/help-center/taking-notes/notifications |
| `granola-account-delete.png` | docs.granola.ai/help-center/deleting-your-account |

Account screens sit behind logins, so the account references are the pictures those sites publish in their
own help pages. Nothing public was found for Harvey, Abridge, Decagon, Sierra, Mistral or Modal, and
Claude's own settings screens have no public picture. A second set (Cursor's usage meters, Perplexity's and
Anthropic's data switches, Baseten's billing) is in `prototypes/tools/refs17/account/`, which is not
committed, and was not used.

Not traceable to a screenshot: the "Check your texts" page (seeing a reference site's version means
submitting an address on its sign-in form, which was not done), the page a texted link opens and the page
for a link that no longer works (no reference site shows one publicly; they follow Harvey's one-column
sign-in), and "One step left" (none of the fourteen sites has a page that hands a visitor to a text).
