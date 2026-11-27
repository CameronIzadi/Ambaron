# Home page mock

`build-16/` is the current build and the only one kept. It is published at https://claude.ai/artifact/7NDmE7mbJDE9Megr2TpbNi.

## What is in a build

| Path | What it is |
|---|---|
| `build-16/ambaron.html` | The built page as a fragment, which is what the artifact host publishes. Not committed: `assemble.py` writes it. |
| `build-16/ambaron-standalone.html` | The same page as a complete HTML file, for opening locally or sending as a file. |
| `build-16/source/sections/` | One file per section, in page order. This is where the page is edited. |
| `build-16/source/base.css` | The shared tokens and utilities. |
| `build-16/source/assemble.py` | Builds both pages from `base.css` and the sections, and fills each `@@name@@` with `assets/<name>.jpg`. |
| `build-16/source/preview.py` | Previews and screenshots one section on its own, into `source/preview/` (not committed). |
| `build-16/source/BRIEF.md`, `COPY.md` | The shared brief for section work, and the wording with what it was studied from. |
| `build-16/source/parked/` | Sections taken off the page: pricing, questions, the video row. |
| `build-16/source/refs/` | Screenshots of the reference sections the page was built against. |
| `build-16/assets/` | The cropped JPEGs the page uses. `assets/original/` has the prompts; the full-size originals are not committed. |
| `build-16/sources/` | The proof page for this build: each change beside build 15 and beside its reference. |
| `tools/` | Checks that work on any build: load behaviour, motion, a phone tour, reference-site captures, the README picture. |

A new build goes in `build-17/` and is saved there before it is published. Build 16 is removed once the new one is committed.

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
| 16 | The prompt box replaced by one email field, small text removed, phones audited at 320 to 430 wide. Renamed from the placeholder Keyturn to Ambaron. | Current. |
