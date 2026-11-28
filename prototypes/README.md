# Website mock

`build-17/` is the newest build: the home page and three new pages (pricing, sign-in, account). `build-16/`, the
home page alone, is still here until Cameron has looked at build 17. It is removed in the same change that points
the project notes at build 17, and from then on it is in git history.

| Page | Complete file in `build-17/` | Published (private) |
|---|---|---|
| Home | `ambaron-standalone.html` | https://claude.ai/artifact/7NDmE7mbJDE9Megr2TpbNi (still build 16: replacing it waits for Cameron's word) |
| Pricing | `pricing.html` | https://claude.ai/artifact/C3wnAJ1jTiyKie9Nv3KQsr |
| Sign-in, five states | `signin.html` | https://claude.ai/artifact/ERWaKb3A5GfDJW51ebNBjZ |
| Account, on Free and on Plus | `account.html` | https://claude.ai/artifact/MBnYEu6SrdYDiW9igzgzFV |
| The proof page: each new part beside its reference | `sources/index.html` | https://claude.ai/artifact/2AEhr6s4782ckwNohMujHK |

## What is in a build

| Path | What it is |
|---|---|
| `build-17/*.html` | The four built pages, each a complete HTML file for opening locally or sending as a file. |
| `build-17/ambaron.html`, `build-17/fragments/` | The same pages as fragments, which is what the artifact host publishes. Not committed: `assemble.py` writes them. |
| `build-17/NOTES.md` | Decisions, tradeoffs, what was checked, the review, and what a port to the server's pages needs. |
| `build-17/source/assemble.py` | Builds every page in its `PAGES` list from `base.css`, the shared parts and the page's own parts. Fills each `@@name@@` with `assets/<name>.jpg` and each `@@href:page@@` with a link to that page. |
| `build-17/source/shared/` | The nav, the closing with the email field, and the footer, used by every page. The example QR code. |
| `build-17/source/sections/` | The home page's sections, in page order. |
| `build-17/source/pages/<page>/` | The pricing, sign-in and account pages. |
| `build-17/source/base.css` | The shared tokens and utilities. |
| `build-17/source/links.json` | Each page's published address, which a fragment needs to link to another page. |
| `build-17/source/preview.py` | Previews and screenshots one part on its own, into `source/preview/` (not committed). |
| `build-17/source/check_pages.py`, `check_flows.py` | The checks: every page and state at 1440 and as a touch phone, and a walk through every link, form and control. Both exit 1 on a problem. |
| `build-17/source/BRIEF.md`, `COPY.md` | The home page's brief and wording, with what the wording was studied from. |
| `build-17/source/BRIEF-17.md`, `COPY-17.md` | The same for the three new pages. |
| `build-17/source/parked/` | Sections taken off the home page: an earlier pricing section, questions, the video row. |
| `build-17/source/refs/` | Screenshots of the reference sections the pages were built against. |
| `build-17/assets/` | The cropped JPEGs the pages use. `assets/original/` has the prompts; the full-size originals are not committed. |
| `build-17/sources/` | The proof page for this build, with the scripts that take its pictures and write it. |
| `tools/` | Checks that work on any build: load behaviour, motion, a phone tour, reference-site captures, the README picture. |

To rebuild and check, from `build-17/source/`:

```
python assemble.py
python check_pages.py
python check_flows.py
```

A new build goes in `build-18/` and is saved there before it is published.

## The builds before this one

Builds 1 to 15 were removed from the project on 2026-11-27. What each one was:

| Build | What it was | How it ended |
|---|---|---|
| 1 | Text and interface only, on a design canvas. | Rejected: no media, no motion. |
| 2 | A paper, navy and yellow concept with hatched media slots. | Rejected. |
| 3 | Rebuilt from measured values of three reference sites. | Rejected: too few references, a generic chat window. |
| 4 | An iPhone iMessage thread as the hero, one signature idea from each of the fourteen reference sites. | Published. |
| 5 | A tighter eight-section editorial redesign. | Reviewed. |
| 6 | The opening as one dark scene. | Rejected: black and green read as a copy of Modal. |
| 7 | The opening in a colour world of its own, with Dawn, Blue hour and Racing green to choose from. | Superseded: a large centred headline with the product below the fold, which no reference site does. |
| 8 | A split opening: headline and prompt box on the left, the whole iPhone on the right. | Superseded by build 9. |
| 9 | Generated images in place of the photo placeholders. | Published. |
| 10 | A photographic full-bleed hero. | Superseded: build 9's cleaner look was preferred. |
| 11 | Build 9's canvas with Dawn chosen, the phone rebuilt after a reference, and every part checked against the reference sites. | Superseded by build 12. |
| 12 | The parts that were weaker than their sources rebuilt, each against one named reference. Pricing and questions parked. | Superseded by build 13. |
| 13 | Layered step panels, and a Text, Email, Chat block with generated photographs. The video row parked. | Superseded by build 14. |
| 14 | The wording rewritten after reading the fourteen sites' own copy: "The AI advocate for car buyers." | Superseded by build 15. |
| 15 | Reference nav words, three different cars, figures that say what the buyer gets back, a prompt box with a toolbar. | Superseded by build 16. |
| 16 | The prompt box replaced by one email field, small text removed, phones audited at 320 to 430 wide. Renamed from the placeholder Keyturn to Ambaron. | Still in the project until build 17 is accepted. |
| 17 | Three new pages on the prices decided on 2026-11-28: pricing, sign-in (five states, matching the server's texted link) and account. The nav, closing and footer became shared parts, and the home page's email field leads to the page that follows a sign-up. | Newest. Waiting for Cameron's review. |
