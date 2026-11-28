# Build 17: brief for the pricing, sign-in and account pages

Read `BRIEF.md` first: its system, its unslop rules, its rules for a page (works without JavaScript, 390px,
44px touch targets, contrast, no external anything) and how to check your work all hold here. This file says
what is different for the three new pages. Where the two disagree, this file wins.

Ambaron is "the AI advocate for car buyers": an always-on product a buyer texts. It has no app. A buyer
starts by typing an email address on the website, then sends a first text. These three pages are a design
mock, not the working site: nothing is sent anywhere.

## What is different from BRIEF.md

- **Prices.** BRIEF.md's "free to start and there is a $399 fee per car bought" is out of date. Decided on
  2026-11-28: Free; Plus at $20 a month; a $199 Buying Pass paid once when the buyer asks Ambaron to contact
  dealers. It is not a fee on a car bought. The buyer pays the dealer for the car directly.
- **Never write:** how long a Buying Pass lasts; anything about a refund or a guarantee; the name of a state;
  that dealers never pay Ambaron; a web address for Ambaron (it has none yet, and ambaron.com is someone
  else's); that an email address is known, checked or verified.
- **Wording** is in `COPY-17.md`. Use its lines exactly. If a line does not fit its place, fix the layout if
  that is small, or report it. The lead decides wording.
- **Where your file goes.** One file, `pages/<page>/10-<page>.html` (your task names it), in the same shape
  as a section: one `<style>` block, your markup, optionally one `<script>` holding a single IIFE. Every
  selector starts with your prefix class.
- **The nav and the footer are not yours.** `assemble.py` puts `shared/nav.html` above your file and
  `shared/foot.html` below it (and `shared/close.html`, the closing with the email field, on the pricing
  page). Do not rebuild them. The nav is a sticky bar 70px tall that sits in the page's flow above your
  first element. Your first element carries `id="top"`.
- **Links to other pages** are written as tokens, and the assembler fills them:
  `@@href:home@@`, `@@href:pricing@@`, `@@href:signin@@`, `@@href:account@@`, with an anchor as in
  `@@href:pricing#pass@@` or `@@href:signin#sent@@`. `@@href:start@@` is the email field a new buyer starts
  from. Never write another page's file name yourself.
- **Shared pieces added to `base.css` for these pages** (read them there): `.kt-dawn` with `.kt-dawn__wash`
  and `.kt-dawn__sun` (the hero's Dawn colour world on any rounded card), `.btn--lg`, `.btn--block`,
  `.kt-field` (a labelled field), `.kt-link` (a link inside a sentence), `.kt-mock` (see below). Do not edit
  `base.css` or anything in `shared/`. If you need something shared that is missing, write it in your own
  file under your prefix and say so in your report.
- **A page with more than one state** (sign-in, account) shows one state at a time. The state is the page's
  hash, so a state can be linked to and bookmarked: your script reads `location.hash` on load and on
  `hashchange` and sets `data-view` on your root element; your CSS shows the matching block. With no script,
  and with a hash you do not know (including `#top`), the first state shows. Hash names are lower-case
  letters only. When the state changes after the page has loaded, move focus to the new state's heading
  (`tabindex="-1"`, no visible outline on it) and scroll to the top.
- **The mock strip.** A page with states ends with one `<div class="kt-mock">` holding `<div class="wrap
  kt-mock__in">`: the words "Pages in this mock:" and one link per state, the current one marked
  `aria-current="page"` by your script. It is a reviewer's aid, outside the design.
- **Forms** never navigate: handle `submit`, call `preventDefault()`, and change the hash. A control that the
  real site would send to the server (Sign in, Sign out) is an `<a class="btn ...">` to the next page here.
- **Checking.** From `source/`: `python preview.py pages/<page>/10-<page>.html 1440 390 320` writes
  `preview/<page>-10-<page>.html` and full-page screenshots into `preview/shots/`. Add `#name` after the file
  to open a state: `python preview.py "pages/signin/10-signin.html#sent" 1440 390`. A width under 600 is opened
  as a touch phone. `Read` the screenshots at full size, put yours beside your reference, fix what is weaker,
  run it again. The preview has no nav above your part: allow for that when judging the top. Do not run
  `assemble.py`. Test every interaction with a short Python Playwright script of your own, written in a temp
  folder, not in this project.
- **Do not** commit, push, touch `app/`, `CLAUDE.md`, any file outside `prototypes/build-17/source/pages/<your
  page>/` and `prototypes/build-17/source/preview/`, or anything in `prototypes/build-16/`.

## The reference screenshots for these pages (`refs/`)

| File | What it is |
|---|---|
| `granola-pricing-plans.png`, `granola-pricing-cards-foot.png` | Granola's pricing page: the head and the plan cards |
| `clay-pricing-wide-card.png` | Clay's pricing page: one wide card under the row of plans |
| `granola-pricing-compare.png` | Granola's "Compare plans" table |
| `granola-pricing-questions.png` | Granola's questions |
| `claude-signin.jpg` | Claude's sign-in: serif heading, one line, one panel with a field and a dark button, a picture card |
| `lovable-signin.jpg` | Lovable's log-in: the form on the left, the product on its own colour ground on the right |
| `harvey-signin.jpg` | Harvey's sign-in: one field, one button |
| `lovable-account-plan.png`, `lovable-account-plan-2.png` | Lovable's "Plans & credit usage": plan with Manage, usage against the limit |
| `granola-account-rows.png` | Granola's settings, Profile: grouped rows, label left, value right |
| `granola-account-switch.png`, `granola-account-switches.png` | Granola's settings: a switch with one sentence |
| `granola-account-delete.png` | Granola's settings: the delete row |
| `decagon-hero.png` and the rest | The home page's references, for the system |

The account references are small pictures from those sites' public help pages: their own account screens are
behind a login. Take the arrangement, not the pixels.

To see the system you are joining, open `../ambaron-standalone.html` (the home page) with Playwright and
screenshot its opening and its closing at 1440 and 390 before you write anything.

## When you finish

Report in under 300 words: the file you wrote; which references you worked from and what you took from each
(proportions, sizes, numbers you measured from the screenshots); what you checked and what the checks showed
(scroll width at 390 and 320, console errors, every interaction, every state); every place your page differs
from `COPY-17.md` and why; anything you could not do; what the lead must know to integrate it (ids, hooks).
