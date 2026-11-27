"""Capture a reference site's home page as viewport tiles while scrolling (so scroll reveals have played),
plus one contact sheet per site. Usage: python capture.py name=url [name=url ...]"""
import sys
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

OUT = Path(__file__).resolve().parent
W, H, STEP, MAX_TILES = 1440, 900, 820, 22
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
DECLINE = ["Deny Non-Essential", "Decline optional", "Reject all", "Reject All", "Decline", "Decline all", "Reject", "Only necessary", "Necessary only", "Deny", "Refuse"]

with sync_playwright() as p:
    br = p.chromium.launch(args=["--disable-blink-features=AutomationControlled"])
    for arg in sys.argv[1:]:
        name, url = arg.split("=", 1)
        d = OUT / name
        d.mkdir(exist_ok=True)
        ctx = br.new_context(viewport={"width": W, "height": H}, user_agent=UA, locale="en-US")
        pg = ctx.new_page()
        try:
            pg.goto(url, wait_until="domcontentloaded", timeout=45000)
            pg.wait_for_timeout(4500)
            for label in DECLINE:
                try:
                    b = pg.get_by_role("button", name=label, exact=True)
                    if b.count() and b.first.is_visible():
                        b.first.click(timeout=1500)
                        pg.wait_for_timeout(600)
                        break
                except Exception:
                    pass
            title = pg.title()
            total = pg.evaluate("Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)")
            tiles, y = [], 0
            while y < total and len(tiles) < MAX_TILES:
                pg.evaluate("(y) => window.scrollTo({top: y, behavior: 'instant'})", y)
                pg.wait_for_timeout(900)
                f = d / f"t{len(tiles):02d}.png"
                pg.screenshot(path=str(f))
                tiles.append(f)
                y += STEP
                total = pg.evaluate("Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)")
            cols = 4
            tw, th = 480, 300
            rows = -(-len(tiles) // cols)
            sheet = Image.new("RGB", (cols * tw + (cols - 1) * 6, rows * th + (rows - 1) * 6), "#666")
            for i, f in enumerate(tiles):
                im = Image.open(f).convert("RGB").resize((tw, th), Image.LANCZOS)
                sheet.paste(im, ((i % cols) * (tw + 6), (i // cols) * (th + 6)))
            sheet.save(d / "sheet.jpg", quality=80)
            print(f"{name}: {len(tiles)} tiles, page {total}px, title {title[:60]!r}")
        except Exception as e:
            print(f"{name}: FAILED {type(e).__name__}: {str(e)[:160]}")
        finally:
            ctx.close()
    br.close()
