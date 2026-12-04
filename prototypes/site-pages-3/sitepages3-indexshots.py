"""Pictures of the examination page itself, for checking it. python -I sitepages3-indexshots.py <index.html> <out dir>"""
import pathlib, sys
from playwright.sync_api import sync_playwright
page_file, out = pathlib.Path(sys.argv[1]).resolve(), pathlib.Path(sys.argv[2]); out.mkdir(parents=True, exist_ok=True)
with sync_playwright() as p:
    b = p.chromium.launch(args=["--host-resolver-rules=MAP * ~NOTFOUND"])
    ctx = b.new_context(viewport={"width": 1600, "height": 1000})
    ctx.route("**/*", lambda r: r.continue_() if r.request.url.startswith(("file:", "data:", "blob:", "about:")) else r.abort())
    pg = ctx.new_page(); errors = []
    pg.on("requestfailed", lambda r: errors.append(r.url)); pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.goto(page_file.as_uri()); pg.wait_for_timeout(800)
    pg.evaluate("document.querySelectorAll('img').forEach(i => i.loading = 'eager')"); pg.wait_for_timeout(2500)
    h = pg.evaluate("document.documentElement.scrollHeight")
    broken = pg.evaluate("[...document.images].filter(i => !i.complete || !i.naturalWidth).map(i => i.src)")
    print("height", h, "broken images", broken, "errors", errors[:5])
    for name, sel in (("top", "header.top"), ("kind", "#kind-hand"), ("r2", "#round-two"), ("do", "#do"), ("dir", "#dir-p"), ("choose", "#choose"), ("order", "#order")):
        pg.evaluate(f"document.querySelector('{sel}').scrollIntoView()"); pg.wait_for_timeout(500)
        pg.screenshot(path=str(out / f"sitepages3-index-{name}.jpg"), type="jpeg", quality=80)
    for w in (1280, 900):
        pg.set_viewport_size({"width": w, "height": 1000}); pg.wait_for_timeout(300)
        print(w, "overflow", pg.evaluate("document.documentElement.scrollWidth - innerWidth"))
    b.close()
