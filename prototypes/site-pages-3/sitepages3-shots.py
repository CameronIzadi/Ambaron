"""Pictures of the option pages at 1440 by 900, every other host refused.
python sitepages3-shots.py <mocks folder> <out dir> <key> [<key> ...] [--pages signup,signin]"""
import pathlib, sys
from playwright.sync_api import sync_playwright
args = sys.argv[1:]
pages = ["signup", "signin", "code", "asked", "step", "dead"]
if "--pages" in args:
    i = args.index("--pages"); pages = args[i + 1].split(","); del args[i:i + 2]
root, out, keys = pathlib.Path(args[0]), pathlib.Path(args[1]), args[2:]
out.mkdir(parents=True, exist_ok=True)
with sync_playwright() as p:
    b = p.chromium.launch(args=["--host-resolver-rules=MAP * ~NOTFOUND"])
    ctx = b.new_context(viewport={"width": 1440, "height": 900})
    ctx.route("**/*", lambda r: r.continue_() if r.request.url.startswith(("file:", "data:", "blob:", "about:")) else r.abort())
    pg = ctx.new_page()
    errs = []
    pg.on("pageerror", lambda e: errs.append(str(e)))
    for k in keys:
        for name in pages:
            pg.goto((root / f"{k}-{name}.html").resolve().as_uri())
            pg.wait_for_timeout(4200 if name in ("signup", "asked") else 1500)
            pg.screenshot(path=str(out / f"{k}-{name}-1440.jpg"), type="jpeg", quality=88)
            w = pg.evaluate("document.documentElement.scrollWidth")
            if w != 1440: print("WIDTH", k, name, w)
    print("shots done; errors:", errs or "none")
    b.close()
