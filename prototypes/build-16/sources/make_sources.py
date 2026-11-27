"""Builds index.html for build 16: each thing that changed, the reference it follows, and build 15 beside
build 16. Run: python capture_ours.py, then python make_sources.py"""
from html import escape
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
IMG = HERE / "img"

# title, paragraphs, table (head, rows) or None, [(before stem, ours stem, narrow?)], [(image, caption)]
PARTS = [
    ("An email field, not a prompt box",
     ["Your point: Ambaron works by text message, so a prompt box makes the page look like a web app that searches. The way in should be like Decagon's: type your email to get started.",
      "The prompt box is gone from the opening and the closing, with its toolbar and its typing animation. In its place is one email field built after Decagon's, which I measured on its live page and recorded idle, with the pointer on the button, and with the field in focus. "
      "Nothing is searched from the page. A valid address swaps the field for one line: \"Thanks. We'll email you the number to text.\" In this mock nothing is sent anywhere.",
      "The closing now repeats the headline above the field, as Decagon's closing repeats \"The AI concierge for every customer.\""],
     (["", "Decagon (measured)", "Ambaron, build 16"], [
         ("Shape", "pill, about 528 x 73", "pill, 520 x 68"),
         ("Ground", "white at 35% over a 25px blur, 1px white edge", "white at 50% over a 24px blur, 1px white edge"),
         ("Placeholder", "\"Work email\", 18px", "\"Email address\", 18px (16px on phones)"),
         ("Button", "dark pill inside the field, 133 x 43, \"Get a demo\"", "dark pill inside the field, about 130 x 46, \"Get started\""),
         ("Motion", "button background eases over 0.3 s; no other animation", "button background eases over 0.3 s; no other animation"),
     ]),
     [("before-hero", "ours-hero", False), ("before-close", "ours-close", False)],
     [("a-form-compare", "Idle, pointer on the button, field in focus. Top: Decagon. Bottom: Ambaron build 16."),
      ("r-decagon-hero", "Decagon: the opening")]),
    ("Small text removed",
     ["Three lines came off the page, as you asked: \"Free to start. No app to install.\" under the opening's field, \"Free to start. $399 only when you buy a car.\" under the closing's field, and the grey lines under the four figures. "
      "The third figure's label now reads \"average saved\".",
      "Two things follow from this. The page no longer states the price anywhere, so the nav's Pricing link has nothing to land on until there is a pricing page. "
      "And \"$1,153 average saved\" is the example deal on this page, not a measured average: it needs a real figure behind it before the site goes live."],
     None,
     [("before-figures", "ours-figures", False)],
     []),
    ("Phones",
     ["Your point: make sure the mobile website works properly too. I had been checking phones from thumbnails. This time the page was tested as a phone: a touch screen at 320, 360, 390 and 430 wide and once in landscape, tapping every control and reading every screen at full size.",
      "The nav's four links were simply hidden on phones. They are now in a menu under the bar, with Log in. "
      "The steps no longer advance by themselves on phones, because each step's panel is a different height there and the page moved under the reader. "
      "The audit found and fixed eight more defects, listed below. Desktop is unchanged."],
     (["Section", "Width", "What was wrong", "Fix"], [
         ("Three cards", "320 to 639", "The first card cut its third bubble through a line of text", "The card's picture area is taller on phones"),
         ("Three cards", "320 to 374", "The log card hid its last row", "Taller picture area on the narrowest phones"),
         ("Steps: Negotiate", "320 to 390", "In the result card the labels broke one word per line and overlapped a figure", "Figures drop under their label when a row cannot hold both"),
         ("Steps: Watch", "under 960", "The notification sat on the last line of the radar's foot", "More room under the foot"),
         ("Steps: Watch", "320 to 360", "Car names and mileages split mid-phrase (\"CR-V / EX\")", "Smaller thumbnail, and names kept together"),
         ("Steps: Quote", "under 960", "Swiped to the end, the last quote sheet sat against the clipped edge", "A margin after the last sheet"),
         ("Deal sheet", "320 to 390", "The file path split the car's name", "The name is kept together"),
         ("Delivery photograph", "320 to 379", "The caption was taller than the picture and shaded all of it", "A taller picture on the narrowest phones"),
         ("After you buy", "320 to 479", "A chip's text overflowed its pill; code in the MCP panel wrapped badly; legends were under 12px", "Chip wraps inside its pill; tighter panel; 12px minimum"),
         ("Opening", "all phones", "The email field was wider than its column", "The column can no longer grow past the screen"),
     ]),
     [("before-phone", "ours-phone", True)],
     [("ours-phone-menu", "Build 16: the menu open on a phone")]),
]


def img(name, alt):
    w, h = Image.open(IMG / f"{name}.jpg").size
    return f'<img src="img/{name}.jpg" alt="{escape(alt)}" width="{w}" height="{h}" loading="lazy" decoding="async">'


def figure(name, caption, cls=""):
    c = f' class="{cls}"' if cls else ""
    return f'<figure{c}>{img(name, caption)}<figcaption>{escape(caption)}</figcaption></figure>'


used = set()
toc, cards = [], []
for i, (title, paras, table, pairs, images) in enumerate(PARTS, 1):
    anchor = f"part-{i}"
    toc.append(f'<li><a href="#{anchor}">{escape(title)}</a></li>')
    body = "".join(f"<p>{escape(t)}</p>" for t in paras)
    tbl = ""
    if table:
        head, rows = table
        ths = "".join(f'<th scope="col">{escape(h)}</th>' for h in head)
        trs = "".join("<tr>" + f'<th scope="row">{escape(r[0])}</th>' + "".join(f"<td>{escape(c)}</td>" for c in r[1:]) + "</tr>" for r in rows)
        tbl = f'<div class="scroller" tabindex="0" role="region" aria-label="{escape(title)}"><table><thead><tr>{ths}</tr></thead><tbody>{trs}</tbody></table></div>'
    pair_html = ""
    for b, o, narrow in pairs:
        used.update((b, o))
        cls = "pair pair--narrow" if narrow else "pair"
        pair_html += f'<div class="{cls}">{figure(b, "Before, build 15", "was")}{figure(o, "Now, build 16", "nowfig")}</div>'
    wide = [(n, c) for n, c in images if n.startswith("a-")]
    refs = [(n, c) for n, c in images if not n.startswith("a-")]
    used.update(n for n, _ in images)
    wide_html = "".join(f'<div class="wide">{figure(n, c)}</div>' for n, c in wide)
    narrow_refs = any(n.startswith("ours-phone") for n, _ in refs)
    refs_html = (f'<div class="refs{" refs--narrow" if narrow_refs else ""}">' + "".join(figure(n, c, "nowfig" if n.startswith("ours") else "") for n, c in refs) + "</div>") if refs else ""
    cards.append(f'''
<article class="part" id="{anchor}">
  <h2>{escape(title)}</h2>
  <div class="prose">{body}</div>
  {wide_html}
  {pair_html}
  {refs_html}
  {tbl}
</article>''')

page = f'''<title>Ambaron Sources</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500&family=Inter:wght@400;500;600&family=Newsreader:opsz,wght@6..72,400&display=swap">
<style>
/* Layout: one column. Each part: what was asked, what the reference does, build 15 beside build 16, then a table where there is one. */
:root {{
  --bg: #FAF9F6; --card: #FFFFFF; --mat: #EFEDE7; --ink: #141412; --ink-2: #3A3935; --ink-3: #68655E; --line: #E4E1DA; --accent: #1E5B3C;
  --serif: "Newsreader", "Iowan Old Style", Georgia, serif;
  --sans: "Inter", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
  --mono: "Geist Mono", ui-monospace, "SF Mono", Menlo, monospace;
}}
@media (prefers-color-scheme: dark) {{
  :root:not([data-theme="light"]) {{ --bg: #141412; --card: #1C1B19; --mat: #23211E; --ink: #F2F0EA; --ink-2: #CFCBC3; --ink-3: #A39F97; --line: #2F2D29; --accent: #8FD1A4; color-scheme: dark }}
}}
:root[data-theme="dark"] {{ --bg: #141412; --card: #1C1B19; --mat: #23211E; --ink: #F2F0EA; --ink-2: #CFCBC3; --ink-3: #A39F97; --line: #2F2D29; --accent: #8FD1A4; color-scheme: dark }}
* {{ box-sizing: border-box }}
body {{ margin: 0; background: var(--bg); color: var(--ink); font: 400 16px/1.55 var(--sans); letter-spacing: -.006em; -webkit-font-smoothing: antialiased }}
p, h1, h2, figure, ol {{ margin: 0 }}
a {{ color: inherit; text-decoration-color: var(--line); text-underline-offset: 3px }}
a:hover {{ text-decoration-color: currentColor }}
:focus-visible {{ outline: 2px solid var(--ink); outline-offset: 3px; border-radius: 4px }}
.wrap {{
  max-width: 1180px; margin-inline: auto; padding-block: clamp(40px, 6vw, 80px);
  padding-left: max(20px, env(safe-area-inset-left, 0px)); padding-right: max(20px, env(safe-area-inset-right, 0px));
  display: grid; gap: clamp(40px, 5vw, 64px);
}}
.intro {{ display: grid; gap: 18px; max-width: 70ch }}
h1 {{ font: 400 clamp(34px, 4.4vw, 54px)/1.06 var(--serif); letter-spacing: -.018em; text-wrap: balance }}
.intro p {{ color: var(--ink-2); font-size: 17px; text-wrap: pretty }}
.intro ol {{ padding-left: 1.2em; color: var(--ink-2); display: grid; gap: 4px }}
.intro .date {{ font: 400 12.5px/1.5 var(--mono); color: var(--ink-3) }}
.parts {{ display: grid; gap: clamp(56px, 7vw, 96px) }}
.part {{ display: grid; gap: 20px; padding-top: clamp(28px, 3vw, 40px); border-top: 1px solid var(--line); scroll-margin-top: 24px }}
h2 {{ font: 400 clamp(26px, 3vw, 36px)/1.12 var(--serif); letter-spacing: -.015em; text-wrap: balance }}
.prose {{ display: grid; gap: 12px; max-width: 76ch; color: var(--ink-2) }}
.prose p {{ text-wrap: pretty }}
.scroller {{ overflow-x: auto; border: 1px solid var(--line); border-radius: 12px; background: var(--card) }}
table {{ width: 100%; min-width: 680px; border-collapse: collapse; font-size: 14.5px }}
th, td {{ padding: 11px 16px; text-align: left; vertical-align: top; border-top: 1px solid var(--line) }}
thead th {{ border-top: 0; font: 500 12.5px/1.3 var(--mono); color: var(--ink-3) }}
tbody th {{ font-weight: 500; min-width: 130px }}
td {{ color: var(--ink-2); text-wrap: pretty }}
.pair, .refs {{ display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; align-items: start }}
@media (min-width: 760px) {{ .pair, .refs {{ grid-template-columns: repeat(2, minmax(0, 1fr)) }} }}
.pair--narrow, .refs--narrow {{ max-width: 620px }}
.pair--narrow {{ grid-template-columns: repeat(2, minmax(0, 1fr)) }}
.refs--narrow {{ grid-template-columns: minmax(0, 301px) }}
figure {{ display: grid; gap: 8px; min-width: 0; align-content: start }}
figure img {{ display: block; width: 100%; height: auto; border-radius: 10px; border: 1px solid var(--line); background: var(--mat) }}
figcaption {{ font: 400 12.5px/1.4 var(--mono); color: var(--ink-3) }}
.nowfig figcaption {{ color: var(--accent) }}
</style>

<main class="wrap">
  <header class="intro">
    <h1>Build 16: what you asked for, what the reference does, and what changed</h1>
    <p>Three things, in the order below. For each one: what you asked, what the reference does where there is one, and build 15 beside build 16.</p>
    <ol>{"".join(toc)}</ol>
    <p class="date">Decagon's field measured and recorded 24 November 2026 at 1440px wide. Phone pictures are a 390px touch screen.</p>
  </header>
  <div class="parts">{"".join(cards)}
  </div>
</main>
'''
(HERE / "index.html").write_text(page, encoding="utf-8", newline="\n")
(HERE / "files.txt").write_text("\n".join(f"img/{n}.jpg" for n in sorted(used)) + "\n", encoding="utf-8")
print("wrote index.html,", len(page) // 1024, "KB; parts:", len(PARTS), "; images used:", len(used))
