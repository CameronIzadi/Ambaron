"""Pictures of ground files alone at the panel's size, several side by side, for looking.
python sitepages3-alone.py <out.jpg> <file> [<file> ...] [--w 676 --h 806]"""
import pathlib, sys
from playwright.sync_api import sync_playwright
args = [a for a in sys.argv[1:]]
w, h = 676, 806
if "--w" in args: i = args.index("--w"); w = int(args[i + 1]); del args[i:i + 2]
if "--h" in args: i = args.index("--h"); h = int(args[i + 1]); del args[i:i + 2]
outp, files = args[0], args[1:]
html = "<body style='margin:0;display:flex;gap:12px;background:#ddd'>" + "".join(
    f"<div style='flex:none;width:{w}px;height:{h}px;background:url(\"{pathlib.Path(f).resolve().as_uri()}\") 50% 50%/cover'></div>" for f in files) + "</body>"
tmp = pathlib.Path(outp).with_suffix(".html"); tmp.write_text(html, encoding="utf-8")
with sync_playwright() as p:
    b = p.chromium.launch(args=["--host-resolver-rules=MAP * ~NOTFOUND"])
    ctx = b.new_context(viewport={"width": len(files) * (w + 12) - 12, "height": h})
    ctx.route("**/*", lambda r: r.continue_() if r.request.url.startswith(("file:", "data:", "about:")) else r.abort())
    pg = ctx.new_page(); pg.goto(tmp.resolve().as_uri()); pg.wait_for_timeout(600)
    pg.screenshot(path=outp, type="jpeg", quality=86); b.close()
tmp.unlink()
