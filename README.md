# Ambaron

The AI advocate for car buyers. The right car, a fair price in writing, and paperwork checked line by line. Without the haggling.

![The Ambaron home page: the headline, an email field, and a text thread on an iPhone in which Ambaron finds a 2022 Honda CR-V and offers written quotes from three dealers](docs/ambaron-home.jpg)

Ambaron works by text message. You describe the car you want. It searches marketplaces and dealer sites, gets itemized out-the-door quotes from several dealers in writing, negotiates with comparable listings, and checks the paperwork line by line before you sign. You make the big decisions with a one-word reply.

The product write-up is [Always-On-Car-Buying-Agent.pdf](Always-On-Car-Buying-Agent.pdf).

## Status

This repository holds the product write-up and a mock of the home page. The product itself is not built yet. On the page, the listings, quotes and deal sheets are made-up examples, and "$1,153 average saved" is the page's own worked example, not a measured result.

## What is here

| Path | What it is |
|---|---|
| `Always-On-Car-Buying-Agent.pdf` | The product write-up. |
| `prototypes/build-16/` | The home page mock: the built page, its sections and styles, its images, and the reference screenshots it was built against. |
| `prototypes/build-16/sources/` | What changed in this build, shown beside the build before it and the reference it follows. |
| `prototypes/tools/` | Scripts that check the page: load behaviour, motion frame by frame, a phone tour, reference-site captures. |
| `CLAUDE.md` | Working rules for AI coding sessions in this project. |

Only the current build is kept. `prototypes/README.md` says what the earlier ones were.

## See the page

Open `prototypes/build-16/ambaron-standalone.html` in a browser. It is one file with its images inside it; the fonts load from Google Fonts.

## Work on the page

The page is assembled from sections. Edit them in `prototypes/build-16/source/sections/` (shared styles are in `base.css`), then rebuild from that `source` folder:

```
python assemble.py
```

That writes `ambaron-standalone.html` (the complete page) and `ambaron.html` (a fragment for the artifact host, not committed) one folder up. In the same folder, `python preview.py 20-how.html` previews and screenshots one section on its own.

The scripts need Python 3.10 or later with Playwright and Pillow. `extract_copy.py` also needs Beautiful Soup, and the recording tools need ffmpeg.

```
pip install playwright pillow beautifulsoup4
python -m playwright install chromium
```

To retake the picture above after the opening changes, run this from the repository root:

```
python prototypes/tools/readme_picture.py
```
