"""Takes the picture at the top of the repository's README: the opening of the newest build, 1440 wide,
as the page looks once it has settled (motion off, web fonts loaded, photographs decoded).
Run from the repository root: python prototypes/tools/readme_picture.py [page] [out.jpg]
Defaults do not depend on the folder you run it from: the highest-numbered
prototypes/build-N/ambaron-standalone.html -> docs/ambaron-home.jpg. A page or an out path you give
yourself is read from the folder you are in."""
import io
import re
import sys
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

PROTOTYPES = Path(__file__).resolve().parent.parent
ROOT = PROTOTYPES.parent
# The faces the opening is set in: the wordmark and headline, the text, the phone's own text is system type.
FACES = ["400 60px Newsreader", "500 24px Newsreader", "400 16px Inter", "500 16px Inter"]


def newest_build():
    builds = []
    for page in PROTOTYPES.glob("build-*/ambaron-standalone.html"):
        m = re.fullmatch(r"build-(\d+)", page.parent.name)
        if m:
            builds.append((int(m.group(1)), page))
    if not builds:
        sys.exit("no prototypes/build-N/ambaron-standalone.html found")
    return max(builds)[1]


page = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else newest_build()
out = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else ROOT / "docs" / "ambaron-home.jpg"
if not page.is_file():
    sys.exit(f"no page at {page}")
if out.suffix.lower() not in (".jpg", ".jpeg"):
    sys.exit(f"the picture is a JPEG; {out.name} does not end in .jpg")
out.parent.mkdir(parents=True, exist_ok=True)

with sync_playwright() as p:
    browser = p.chromium.launch()
    # 920 tall, not 900: the hero's scene ends at 896, so its rounded lower corners are in the picture
    ctx = browser.new_context(viewport={"width": 1440, "height": 920}, device_scale_factor=2, reduced_motion="reduce")
    pg = ctx.new_page()
    pg.goto(page.as_uri())
    pg.evaluate("(faces) => Promise.all(faces.map((f) => document.fonts.load(f)))", FACES)
    pg.evaluate("document.fonts.ready")
    pg.wait_for_timeout(1500)
    state = pg.evaluate("""(faces) => ({
      missingFaces: faces.filter((f) => !document.fonts.check(f)),
      hero: !!document.querySelector('.kt-hero__h1') && !!document.querySelector('#phone'),
      brokenImages: [...document.querySelectorAll('.kt-hero img')].filter((i) => !(i.complete && i.naturalWidth > 0)).length,
    })""", FACES)
    png = pg.screenshot() if not (state["missingFaces"] or state["brokenImages"] or not state["hero"]) else None
    browser.close()

# Nothing is written unless the page rendered as it should, so a bad run never replaces a good picture.
if state["missingFaces"]:
    sys.exit(f"web fonts did not load ({', '.join(state['missingFaces'])}); is there a network? Picture not written.")
if not state["hero"]:
    sys.exit(f"{page.name} has no opening section (.kt-hero__h1 and #phone); picture not written.")
if state["brokenImages"]:
    sys.exit(f"{state['brokenImages']} image(s) in the opening did not load; picture not written.")

# JPEG: the hero has a film-grain layer, which makes a PNG several megabytes
im = Image.open(io.BytesIO(png)).convert("RGB")
im.save(out, "JPEG", quality=90, optimize=True, progressive=True)
print(f"{page.parent.name}/{page.name} -> {out} {im.size} {out.stat().st_size // 1024} KB")
