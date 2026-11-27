"""Previews ONE section on its own, so several people can work at once without touching the assembled page.
Usage: python preview.py 20-how.html
Writes preview/20-how.html (a complete page: base.css + that section + the shared scroll-reveal script) and
screenshots it with headless Chromium at 1440 and 390 wide into preview/shots/20-how-1440.png and -390.png.
Add extra viewport widths after the file name if you need them: python preview.py 20-how.html 1024 768"""
import sys
from pathlib import Path

from assemble import FONTS, HERE, inline_images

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

name = sys.argv[1]
widths = [int(w) for w in sys.argv[2:]] or [1440, 390]
src = HERE / "sections" / name
css = (HERE / "base.css").read_text(encoding="utf-8")
body = inline_images(src.read_text(encoding="utf-8"), name)
page = ('<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n<title>' + name + '</title>\n' + FONTS
        + "<style>body{margin:0}img{max-width:100%}</style>\n<style>\n" + css + "</style>\n</head>\n<body>\n<main>\n" + body + "\n</main>\n" + REVEAL + "\n</body>\n</html>\n")
out = HERE / "preview" / name
out.parent.mkdir(exist_ok=True)
out.write_text(page, encoding="utf-8", newline="\n")
print("wrote", out)

from playwright.sync_api import sync_playwright  # noqa: E402

shots = HERE / "preview" / "shots"
shots.mkdir(exist_ok=True)
with sync_playwright() as p:
    br = p.chromium.launch()
    for w in widths:
        pg = br.new_page(viewport={"width": w, "height": 900})
        errors = []
        pg.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.goto(out.as_uri())
        pg.wait_for_timeout(2500)
        info = pg.evaluate("({scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, height: document.documentElement.scrollHeight})")
        f = shots / f"{src.stem}-{w}.png"
        pg.screenshot(path=str(f), full_page=True)
        print(f"{w}px: {info}  errors: {errors}  -> {f}")
        pg.close()
    br.close()
