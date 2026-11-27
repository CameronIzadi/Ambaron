"""Walk a page as a phone would see it (touch context) and save every screen at a readable size, four to a
sheet. Also taps each step in #how and each word in #reach on the way and reports sideways scroll.
Usage: python phone_tour.py <page> <out dir> [width] [height]"""
import sys
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

page = Path(sys.argv[1]).resolve()
out = Path(sys.argv[2]).resolve()
w = int(sys.argv[3]) if len(sys.argv) > 3 else 390
h = int(sys.argv[4]) if len(sys.argv) > 4 else 844
out.mkdir(parents=True, exist_ok=True)
for f in out.glob("*"):
    f.unlink()

shots = []
with sync_playwright() as p:
    br = p.chromium.launch()
    ctx = br.new_context(viewport={"width": w, "height": h}, is_mobile=True, has_touch=True, device_scale_factor=2)
    pg = ctx.new_page()
    errs = []
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto(page.as_uri())
    pg.wait_for_timeout(5000)
    total = pg.evaluate("document.documentElement.scrollHeight")
    y = 0
    while y < total:
        pg.evaluate("(y) => scrollTo({top: y, behavior: 'instant'})", y)
        pg.wait_for_timeout(900)
        f = out / f"s{len(shots):02d}.png"
        pg.screenshot(path=str(f))
        shots.append(f)
        y += h - 90
        total = pg.evaluate("document.documentElement.scrollHeight")
    widest = pg.evaluate("""() => { let worst = 0, who = ''; for (const e of document.querySelectorAll('body *')) { const r = e.getBoundingClientRect(); if (r.width && r.right > innerWidth + 1 && r.right > worst) { const c = e.closest('[class]'); let inScroller = false; for (let a = e.parentElement; a; a = a.parentElement) { const o = getComputedStyle(a).overflowX; if (o === 'auto' || o === 'scroll' || o === 'hidden' || o === 'clip') { inScroller = true; break; } } if (!inScroller) { worst = r.right; who = (c ? c.className : e.tagName).toString().slice(0, 60); } } } return [document.documentElement.scrollWidth, Math.round(worst), who]; }""")
    print(f"{w}x{h}: screens {len(shots)}, page height {total}, scrollWidth {widest[0]}, widest unclipped element right edge {widest[1]} {widest[2]!r}, errors {errs}")
    # taps
    for sel, name in (("#how [role=tab]", "how"), ("#reach [role=tab]", "reach")):
        tabs = pg.locator(sel)
        res = []
        for i in range(tabs.count()):
            tabs.nth(i).scroll_into_view_if_needed()
            tabs.nth(i).tap()
            pg.wait_for_timeout(500)
            res.append(pg.evaluate("(s) => [...document.querySelectorAll(s)].findIndex(e => e.getAttribute('aria-selected') === 'true')", sel))
        print(f"  tap {name}:", res)
    ctx.close()
    br.close()

ims = [Image.open(f).convert("RGB") for f in shots]
tw = 400
for im in ims:
    im.thumbnail((tw, 2000))
for k in range(0, len(ims), 4):
    chunk = ims[k:k + 4]
    sheet = Image.new("RGB", (tw * len(chunk) + 8 * (len(chunk) - 1), chunk[0].height), "#555")
    for i, im in enumerate(chunk):
        sheet.paste(im, (i * (tw + 8), 0))
    sheet.save(out / f"sheet-{k // 4}.jpg", quality=86)
print("sheets:", -(-len(ims) // 4))
