"""Record how one part of a page responds to the pointer and to focus: runs a short list of actions while
recording video, splits it into frames with ffmpeg, saves a contact sheet of the region, and prints the
computed styles of the elements named. Nothing is typed and nothing is submitted.

Usage: python record_interaction.py <out dir> <url or file> <region selector> <step> [<step> ...]
Steps:  wait:<ms>   hover:<selector>   away   focus:<selector>   blur   style:<selector>
Example: python record_interaction.py out https://example.com "form" wait:800 style:input hover:button wait:600 away focus:input wait:800
"""
import json
import shutil
import subprocess
import sys
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

out = Path(sys.argv[1]).resolve()
target, region_sel, steps = sys.argv[2], sys.argv[3], sys.argv[4:]
shutil.rmtree(out, ignore_errors=True)
(out / "frames").mkdir(parents=True)
url = target if target.startswith("http") else Path(target).resolve().as_uri()
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
W, H, FPS, SETTLE = 1440, 900, 20, 4000
STYLE = """(sel) => { const e = document.querySelector(sel); if (!e) return null; const c = getComputedStyle(e), r = e.getBoundingClientRect();
  return {box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], radius: c.borderRadius, background: c.backgroundColor,
    backgroundImage: c.backgroundImage.slice(0, 120), border: c.border, shadow: c.boxShadow.slice(0, 140), font: c.fontSize + ' / ' + c.fontWeight + ' / ' + c.fontFamily.slice(0, 40),
    color: c.color, padding: c.padding, transition: c.transition.slice(0, 140), outline: c.outline, backdrop: c.backdropFilter || c.webkitBackdropFilter || '',
    placeholder: e.getAttribute && (e.getAttribute('placeholder') || ''), text: (e.value || e.innerText || '').trim().slice(0, 40)}; }"""

marks = []
with sync_playwright() as p:
    br = p.chromium.launch(args=["--disable-blink-features=AutomationControlled"])
    ctx = br.new_context(viewport={"width": W, "height": H}, record_video_dir=str(out), record_video_size={"width": W, "height": H}, user_agent=UA, locale="en-US")
    pg = ctx.new_page()
    pg.goto(url, wait_until="domcontentloaded", timeout=45000)
    pg.wait_for_timeout(SETTLE)
    loc = pg.locator(region_sel).first
    loc.scroll_into_view_if_needed()
    pg.wait_for_timeout(300)
    b = loc.bounding_box()
    region = [max(0, int(b["x"]) - 24), max(0, int(b["y"]) - 24), int(b["width"]) + 48, int(b["height"]) + 48]
    t0 = pg.evaluate("performance.now()")
    for step in steps:
        kind, _, arg = step.partition(":")
        marks.append((round(pg.evaluate("performance.now()") - t0), step))
        if kind == "wait":
            pg.wait_for_timeout(int(arg))
        elif kind == "hover":
            pg.locator(arg).first.hover()
        elif kind == "away":
            pg.mouse.move(8, 8)
        elif kind == "focus":
            pg.locator(arg).first.click()
        elif kind == "blur":
            pg.evaluate("document.activeElement && document.activeElement.blur()")
        elif kind == "style":
            print("STYLE", arg, json.dumps(pg.evaluate(STYLE, arg), indent=1))
    pg.wait_for_timeout(300)
    ctx.close()
    br.close()

video = next(out.glob("*.webm"))
x, y, w, h = region
w, h = min(w, W - x), min(h, H - y)
subprocess.run(["ffmpeg", "-loglevel", "error", "-ss", f"{SETTLE / 1000 + 0.3:.2f}", "-i", str(video), "-vf", f"fps={FPS},crop={w}:{h}:{x}:{y}", str(out / "frames" / "f%04d.png")], check=True)
frames = sorted((out / "frames").glob("*.png"))
print("region", region, "| frames", len(frames), "at", FPS, "fps")
for t, s in marks:
    print(f"  {t:6d} ms  {s}")
if frames:
    step = max(1, len(frames) // 40)
    pick = frames[::step][:40]
    first = Image.open(pick[0])
    tw = 520
    th = round(first.height * tw / first.width)
    cols = 4
    rows = -(-len(pick) // cols)
    sheet = Image.new("RGB", (cols * (tw + 6), rows * (th + 6)), "#666")
    for i, f in enumerate(pick):
        sheet.paste(Image.open(f).convert("RGB").resize((tw, th)), ((i % cols) * (tw + 6), (i // cols) * (th + 6)))
    sheet.save(out / "sheet.jpg", quality=84)
    print("sheet: one frame every", round(step / FPS, 2), "s;", cols, "per row")
