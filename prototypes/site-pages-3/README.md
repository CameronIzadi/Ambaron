# Site pages 3: backgrounds for the sign-up and sign-in panels

A study and a set of mocks, made on 3 December 2026. Nothing here is part of the app, and nothing
under `app/` was changed for it.

The owner liked round two of the getting-in pages but not the grounds behind their right-hand
panels (sun discs and rings, which trace to no reference company). This folder holds what made the
answer: an examination of 29 companies' backgrounds, and six different backgrounds to choose from,
each shown on all five panels and on the notice.

Only the scripts, the prompts and the words are committed. The pictures, the reference captures and
the built page are in the session's notes folder, outside the repository:

- `site-pages-3\index.html` is the page to read (it opens from disk and loads nothing).
- `site-pages-3\mocks\` holds the 42 option pages.
- `site-pages-3-kit\` holds the reference folders, the generated source pictures and the shots.
- `site-pages-3-report.md` says what was looked at, at which sizes, and what was not checked.

## The six directions

| | Direction | Follows | How made |
|---|---|---|---|
| A | A painted dawn | Cursor | generated picture |
| B | A car's surface at first light | Runway | generated photograph |
| C | Studio models | Cohere | generated photograph, placed by script |
| D | One dawn, in slices | Loops | drawn in code (SVG) |
| E | The lot, from above | Vapi | drawn in code (SVG) |
| F | The site's own skies | Attio | cuts from photographs in `app/site/img` |

The keys in file names are `p`, `c`, `o`, `f`, `m`, `h` in that order; `r2` is round two as it is.

## How an option page is made

An option page is round two's exported page (`base-<page>.html`, from the site-pages-2 kit) with
body classes `bg bg-<key>` and one extra stylesheet, `assets/bg.css`, which swaps the ground behind
the panel. The cards are round two's. The one change besides the ground: the two see-through notes
on the sign-in panel get a ground of their own so that they read on any picture.

A panel is 676 by 806 at 1440 by 900; the notice's stage is about 1416 by 806.

## The scripts

Run each with `python -I`. Every script that opens a page refuses every host but this machine.

| Script | What it does |
|---|---|
| `sitepages3-measure.py <image>` | Measures one picture the same way each time: palette, lightness, calm share, grain. |
| `sitepages3-facts.py <refs dir> <max chars> <folder>…` | Prints reference fact files shortened, for reading many at once. |
| `sitepages3-refsheet.py <out.jpg> <file>…` | Lays several reference pictures on one sheet. |
| `sitepages3-grounds.py <out dir>` | Writes the two code-drawn families as SVG: `f-*` (slices) and `m-*` (the lot). |
| `sitepages3-crops.py <kit dir> <bg dir> [<app/site/img dir>]` | Cuts the generated pictures to the panels: `p-*`, `c-*`, and with the third argument `h-*`. |
| `sitepages3-place.py <kit dir> <bg dir>` | Moves and scales each model photograph into its panel's open corner: `o-*`. Run it after the crops. |
| `sitepages3-options.py <mocks folder>` | Writes `assets/bg.css` and the 42 option pages. |
| `sitepages3-shots.py <mocks> <out dir> <key>… [--pages …]` | Pictures of the option pages at 1440 by 900. |
| `sitepages3-strip.py <shots dir> <out dir> <key>…` | One direction's five panels in a row, for looking. |
| `sitepages3-alone.py <out.jpg> <file>…` | Ground files alone at the panel's size, side by side. |
| `sitepages3-pictures.py <shots dir> <img dir> <bg dir>` | The pictures the examination page shows, and each direction's file weights. |
| `sitepages3-index.py <site-pages-3 folder>` | Builds `index.html` from `sitepages3-content.py`. |
| `sitepages3-indexshots.py <index.html> <out dir>` | Pictures of the page itself, and a check for broken pictures and sideways scroll. |

`sitepages3-content.py` holds every word on the page: the five kinds, each reference's write-up,
the do and avoid list, and for each direction its role, composition and motif with the source of
each.

## The prompts

`prompts/` holds the four prompts given to the Codex CLI's image generation, as `CLAUDE.md`
describes it: `paint-1.txt` (a first, greyer set of painted skies, passed over), `paint-2.txt`
(the set direction A uses), `car-1.txt` (B) and `model-1.txt` (C).

## The briefs

`worker-common.txt`, `worker-A.txt` and `worker-B.txt` are the briefs the two workers read the
references from: what to write for each company, which captures to use first, and the rule that a
company's file is fetched once by the address its page sets, with nothing typed, submitted or
signed in to.

## If a direction is built

It is built in the app by a later piece of work. D and E are written straight to SVG by
`sitepages3-grounds.py`. A, B and C need their pictures cut again at the app's sizes and formats.
F needs only the crops. None has been checked at a desktop width other than 1440.
