"""Previews ONE part on its own, so several people can work at once without touching the assembled pages.
Usage: python preview.py 20-how.html                     (a section of the home page, in sections/)
       python preview.py pages/pricing/10-plans.html      (a part of another page)
       python preview.py pages/signin/10-signin.html 1440 390 320
Writes preview/<name>.html (a complete page: base.css + that part + the shared scroll-reveal script) and
screenshots it with headless Chromium at 1440 and 390 wide into preview/shots/<name>-1440.png and -390.png.
Add viewport widths after the file name if you need others. A width under 600 is opened as a phone (touch).
Add #name after the file to open the page at that hash: python preview.py pages/signin/10-signin.html#sent"""
import sys
from pathlib import Path

from assemble import FONTS, HERE, PAGES, part

REVEAL = """<script>
(function () {
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (!('IntersectionObserver' in window)) return;
  document.querySelectorAll('.rv').forEach(function (el) {
    if (el.getBoundingClientRect().top <= window.innerHeight) return;
    var io = new IntersectionObserver(function (entries) {
      if (entries.some(function (e) { return e.isIntersecting; })) { io.disconnect(); el.classList.add('rv-in'); }
    }, { rootMargin: '0px 0px 40px 0px' });
    io.observe(el);
  });
})();
</script>"""

arg, _, state = sys.argv[1].partition("#")
rel = arg if "/" in arg else f"sections/{arg}"
widths = [int(w) for w in sys.argv[2:]] or [1440, 390]
src = HERE / rel
page = next((n for n, p in PAGES.items() if any(x.endswith("/*") and rel.startswith(x[:-1]) for x in p["parts"])), "home")
css = (HERE / "base.css").read_text(encoding="utf-8")
body = part(rel, page, "file")
html = ('<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n<title>' + src.name + '</title>\n' + FONTS
        + "<style>body{margin:0}img{max-width:100%}</style>\n<style>\n" + css + "</style>\n</head>\n<body>\n<main>\n" + body + "\n</main>\n" + REVEAL + "\n</body>\n</html>\n")
stem = (src.stem if rel.startswith("sections/") else f"{page}-{src.stem}") + (f"-{state}" if state else "")
out = HERE / "preview" / f"{stem}.html"
out.parent.mkdir(exist_ok=True)
out.write_text(html, encoding="utf-8", newline="\n")
print("wrote", out, "as part of", page)

from playwright.sync_api import sync_playwright  # noqa: E402

shots = HERE / "preview" / "shots"
shots.mkdir(exist_ok=True)
with sync_playwright() as p:
    br = p.chromium.launch()
    for w in widths:
        phone = w < 600
        ctx = br.new_context(viewport={"width": w, "height": 844 if phone else 900}, is_mobile=phone, has_touch=phone)
        pg = ctx.new_page()
        errors = []
        pg.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.goto(out.as_uri() + (f"#{state}" if state else ""))
        pg.wait_for_timeout(2500)
        info = pg.evaluate("({scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, height: document.documentElement.scrollHeight})")
        f = shots / f"{stem}-{w}.png"
        pg.screenshot(path=str(f), full_page=True)
        print(f"{w}px: {info}  errors: {errors}  -> {f}")
        ctx.close()
    br.close()
