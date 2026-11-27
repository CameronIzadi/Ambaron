"""Screenshots for the build 16 proof page: the opening, the closing and the figures in build 15 and build 16,
and the phone view (390 wide, touch) of both, with build 16's menu open.
Run: python capture_ours.py, then python make_sources.py

Build 15 is no longer in the project, so its "before" pictures in img/ are kept as they are: a page that is
not there is skipped, and only build 16's pictures are taken again."""
import io
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
PAGES = {"before": HERE.parent.parent / "build-15" / "ambaron-standalone.html", "ours": HERE.parent / "ambaron-standalone.html"}
OUT = HERE / "img"
OUT.mkdir(exist_ok=True)


def save(png, name, maxw=1200):
    im = Image.open(io.BytesIO(png)).convert("RGB")
    if im.width > maxw:
        im = im.resize((maxw, round(im.height * maxw / im.width)), Image.LANCZOS)
    im.save(OUT / f"{name}.jpg", "JPEG", quality=84, optimize=True)
    print(name, im.size)


with sync_playwright() as p:
    br = p.chromium.launch()
    for tag, page in PAGES.items():
        if not page.exists():
            print(f"skipping {tag}: {page} is not there; its pictures in img/ are left as they are")
            continue
        ctx = br.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
        pg = ctx.new_page()
        pg.goto(page.as_uri())
        pg.wait_for_timeout(2500)
        save(pg.screenshot(), f"{tag}-hero")
        total = pg.evaluate("document.documentElement.scrollHeight")
        for y in range(0, total, 600):
            pg.evaluate("(y) => scrollTo({top: y, behavior: 'instant'})", y)
            pg.wait_for_timeout(250)
        pg.add_style_tag(content=".kt-nav { visibility: hidden !important }")
        figs = ".kt-proof__figs" if pg.locator(".kt-proof__figs").count() else ".kt-proof__stats"
        save(pg.locator(figs).screenshot(), f"{tag}-figures")
        pg.evaluate("document.getElementById('close').scrollIntoView({block: 'start', behavior: 'instant'})")
        pg.wait_for_timeout(1200)
        save(pg.screenshot(), f"{tag}-close")
        ctx.close()
        # phone
        ctx = br.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, device_scale_factor=2, reduced_motion="reduce")
        pg = ctx.new_page()
        pg.goto(page.as_uri())
        pg.wait_for_timeout(2500)
        save(pg.screenshot(), f"{tag}-phone", maxw=600)
        if tag == "ours":
            pg.tap("#nav-menu-btn")
            pg.wait_for_timeout(400)
            save(pg.screenshot(), "ours-phone-menu", maxw=600)
        ctx.close()
    br.close()
