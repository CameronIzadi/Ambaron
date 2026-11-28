"""Checks the built pages of build 17 the way the notes ask: each page at 1440 wide and as a phone (a touch
context) at 320, 360, 390 and 430 wide and once in landscape.

For every page and width it reports: sideways overflow, console and page errors, any control under 44px
tall or wide that a finger has to hit, and it saves the screens at full size into preview/checks/ (not
committed). Under 960 wide it opens the nav's menu, checks that every link in it is on screen and saves
that too. Last it checks that every link in every complete file leads to a file and an id that exist.

Run after assemble.py:  python check_pages.py            (every page)
                        python check_pages.py pricing    (one page)
A page with states (sign-in) is opened once per state: its states are the ids in STATES."""
import re
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

from assemble import BUILD, HERE, PAGES

OUT = HERE / "preview" / "checks"
STATES = {"signin": ["", "sent", "link", "expired", "join", "start"], "account": ["", "plus"]}
# what a page with states shows when it is opened with no state
FIRST = {"signin": "form", "account": "free"}
VIEWS = [("1440", 1440, 900, False), ("320", 320, 568, True), ("360", 360, 740, True), ("390", 390, 844, True),
         ("430", 430, 932, True), ("land", 844, 390, True)]
# A control may be drawn smaller than 44px and still take a thumb: its ::after is laid over it as the area
# that is hit (the account page's small pills). So the larger of the box and its ::after is what is measured.
# A label is not counted: the field it names is the target.
SMALL = """() => [...document.querySelectorAll('a[href], button, input:not([type=hidden]), summary, [role=button]')]
  .filter(e => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); const af = getComputedStyle(e, '::after');
    const hit = af.content !== 'none' && af.position === 'absolute';
    const w = Math.max(r.width, hit ? parseFloat(af.width) || 0 : 0), h = Math.max(r.height, hit ? parseFloat(af.height) || 0 : 0);
    return r.width > 0 && r.height > 0 && !e.classList.contains('sr') && cs.visibility !== 'hidden' && !e.closest('[hidden]') && (h < 43.5 || w < 43.5)
      && !(cs.display === 'inline' && e.closest('p, li, dd, figcaption, td')); })
  .map(e => (e.textContent || e.getAttribute('aria-label') || e.tagName).trim().slice(0, 40) + ' ' + Math.round(e.getBoundingClientRect().width) + 'x' + Math.round(e.getBoundingClientRect().height))"""


def links_ok(only):
    bad = []
    ids = {}
    owner = {page["file"]: name for name, page in PAGES.items()}
    for name, page in PAGES.items():
        f = BUILD / page["file"]
        if f.exists():
            ids[page["file"]] = set(re.findall(r'\sid="([^"]+)"', f.read_text(encoding="utf-8")))
        elif not only or name in only:
            bad.append(f"{page['file']}: not built")
    for name, page in PAGES.items():
        if (only and name not in only) or page["file"] not in ids:
            continue
        text = (BUILD / page["file"]).read_text(encoding="utf-8")
        for href in set(re.findall(r'<a\b[^>]*\shref="([^"]+)"', text)):
            if href.startswith(("http:", "https:", "sms:", "data:")):
                continue
            file, _, anchor = href.partition("#")
            file = file or page["file"]
            if file not in ids:
                bad.append(f"{page['file']}: {href} -> no such file")
            elif anchor and anchor not in ids[file] and anchor not in STATES.get(owner[file], []):
                bad.append(f"{page['file']}: {href} -> no id {anchor!r} in {file}")
    return bad


def run(only):
    OUT.mkdir(parents=True, exist_ok=True)
    problems = 0
    with sync_playwright() as p:
        br = p.chromium.launch()
        for name, page in PAGES.items():
            f = BUILD / page["file"]
            if (only and name not in only) or not f.exists():
                continue
            for state in STATES.get(name, [""]):
                for label, w, h, phone in VIEWS:
                    ctx = br.new_context(viewport={"width": w, "height": h}, is_mobile=phone, has_touch=phone,
                                         device_scale_factor=2 if phone else 1)
                    pg = ctx.new_page()
                    errors = []
                    pg.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
                    pg.on("pageerror", lambda e: errors.append(str(e)))
                    pg.goto(f.as_uri() + (f"#{state}" if state else ""))
                    pg.wait_for_timeout(1800)
                    total = pg.evaluate("document.documentElement.scrollHeight")
                    for y in range(0, total, 600):  # walk the page so reveals have played
                        pg.evaluate("(y) => scrollTo({top: y, behavior: 'instant'})", y)
                        pg.wait_for_timeout(120)
                    pg.evaluate("scrollTo({top: 0, behavior: 'instant'})")
                    pg.wait_for_timeout(500)
                    info = pg.evaluate("({sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth})")
                    shown = pg.evaluate("(document.querySelector('[data-view]') || {dataset: {}}).dataset.view || ''")
                    small = pg.evaluate(SMALL) if phone else []
                    stem = f"{name}{'-' + state if state else ''}-{label}"
                    pg.screenshot(path=str(OUT / f"{stem}.png"), full_page=True)
                    notes = []
                    if name in STATES and shown != (state or FIRST[name]):
                        notes.append(f"STATE asked for {state or FIRST[name]!r}, the page shows {shown!r}")
                    if info["sw"] > info["cw"]:
                        notes.append(f"OVERFLOW {info['sw']} > {info['cw']}")
                    if errors:
                        notes.append(f"ERRORS {errors}")
                    if small:
                        notes.append(f"SMALL TARGETS {small}")
                    if w < 960:
                        btn = pg.locator("#nav-menu-btn")
                        if btn.count() and btn.is_visible():
                            btn.tap() if phone else btn.click()
                            pg.wait_for_timeout(350)
                            sheet = pg.locator("#nav-sheet")
                            if not sheet.is_visible():
                                notes.append("MENU did not open")
                            else:
                                off = pg.evaluate("""() => [...document.querySelectorAll('#nav-sheet a')].filter(a => { const r = a.getBoundingClientRect();
                                    return r.bottom > innerHeight + 1 || r.right > innerWidth + 1 || r.left < -1; }).map(a => a.textContent.trim())""")
                                scrolls = pg.evaluate("(() => { const s = document.getElementById('nav-sheet'); return s.scrollHeight > s.clientHeight + 1; })()")
                                if off and not scrolls:
                                    notes.append(f"MENU links off screen {off}")
                                pg.screenshot(path=str(OUT / f"{stem}-menu.png"))
                        else:
                            notes.append("MENU button missing")
                    problems += len(notes)
                    print(f"{stem}: height {total}  " + ("ok" if not notes else "; ".join(notes)))
                    ctx.close()
        br.close()
    bad = links_ok(only)
    for b in bad:
        print("LINK", b)
    print(f"{problems + len(bad)} problem(s). Screens are in {OUT}")
    return problems + len(bad)


if __name__ == "__main__":
    sys.exit(1 if run(set(sys.argv[1:])) else 0)
