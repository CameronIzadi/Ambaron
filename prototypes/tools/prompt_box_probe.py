"""Does the hero prompt box change height when its example rotates? Sample form and phone geometry for 16 s."""
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

page = Path(sys.argv[1]).resolve()
widths = [int(a) for a in sys.argv[2:]] or [390, 430, 768, 1024, 1440]
with sync_playwright() as p:
    b = p.chromium.launch()
    for w in widths:
        pg = b.new_page(viewport={"width": w, "height": 844 if w < 600 else 900})
        pg.goto(page.as_uri())
        seen = []
        for _ in range(64):
            pg.wait_for_timeout(250)
            v = pg.evaluate("""() => { const r = s => { const b = document.querySelector(s).getBoundingClientRect(); return [Math.round(b.top + scrollY), Math.round(b.height)] };
              return JSON.stringify({ta: r('#ask-input'), form: r('#ask'), phone: r('#phone')}) }""")
            if not seen or seen[-1] != v:
                seen.append(v)
        print(w, len(seen), "states:", *seen, sep="\n   ")
        pg.close()
    b.close()
