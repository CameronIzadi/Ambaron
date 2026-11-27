"""Record one part of a page as video, split it into frames with ffmpeg, and save a contact sheet of that part
over time, so an animation on a reference site (or on ours) can be read frame by frame.
It also samples the text of the first visible text input every 50 ms (its placeholder, its value and the
text around it), which gives the exact timing of a typewriter effect.

Usage: python record_region.py <out dir> <url or file> <seconds> [css selector | x,y,w,h] [fps] [settle ms]
  - with no selector, the region is the box around the first visible textarea, text input or contenteditable
  - frames are written to <out dir>/frames, the sheet to <out dir>/sheet.jpg, the text samples to <out dir>/text.txt
"""
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

out = Path(sys.argv[1]).resolve()
target = sys.argv[2]
secs = float(sys.argv[3])
where = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] != "-" else ""
fps = int(sys.argv[5]) if len(sys.argv) > 5 else 20
settle = int(sys.argv[6]) if len(sys.argv) > 6 else 2500
shutil.rmtree(out, ignore_errors=True)
(out / "frames").mkdir(parents=True)
url = target if target.startswith("http") else Path(target).resolve().as_uri()
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
W, H = 1440, 900

FIND = """(sel) => {
  const vis = e => { const r = e.getBoundingClientRect(); return r.width > 120 && r.height > 16 && r.top < innerHeight && r.bottom > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  let box = sel ? document.querySelector(sel) : null;
  const field = [...document.querySelectorAll('textarea, input[type=text], input:not([type]), [contenteditable=true], [contenteditable=""]')].find(vis) || null;
  window.__field = field;
  if (!box && field) { box = field; for (let i = 0; i < 6 && box.parentElement; i++) { const r = box.parentElement.getBoundingClientRect(); if (r.height > 260 || r.width > 1000) break; box = box.parentElement; } }
  window.__box = box;
  if (!box) return null;
  const r = box.getBoundingClientRect();
  return [Math.max(0, Math.round(r.left) - 16), Math.max(0, Math.round(r.top) - 16), Math.round(r.width) + 32, Math.round(r.height) + 32];
}"""
SAMPLE = """() => { const f = window.__field, b = window.__box;
  return JSON.stringify({p: f ? (f.getAttribute('placeholder') || '') : '', v: f ? (f.value || f.innerText || '') : '', t: b ? b.innerText.replace(/\\s+/g, ' ').trim().slice(0, 160) : ''}); }"""

samples = []
with sync_playwright() as p:
    br = p.chromium.launch(args=["--disable-blink-features=AutomationControlled"])
    ctx = br.new_context(viewport={"width": W, "height": H}, record_video_dir=str(out), record_video_size={"width": W, "height": H}, user_agent=UA, locale="en-US")
    pg = ctx.new_page()
    pg.goto(url, wait_until="domcontentloaded", timeout=45000)
    pg.wait_for_timeout(settle)
    region = None
    if re.fullmatch(r"\d+,\d+,\d+,\d+", where):
        region = [int(v) for v in where.split(",")]
        pg.evaluate(FIND, "")
    else:
        region = pg.evaluate(FIND, where)
    t0 = pg.evaluate("performance.now()")
    last = None
    while True:
        now = pg.evaluate("performance.now()")
        if now - t0 > secs * 1000:
            break
        s = pg.evaluate(SAMPLE)
        if s != last:
            samples.append((round(now - t0), s))
            last = s
        pg.wait_for_timeout(45)
    started = settle / 1000
    ctx.close()
    br.close()

(out / "text.txt").write_text("\n".join(f"{t:6d} ms  {s}" for t, s in samples) + "\n", encoding="utf-8")
video = next(out.glob("*.webm"))
vf = f"fps={fps}"
if region:
    x, y, w, h = region
    w, h = min(w, W - x), min(h, H - y)
    vf += f",crop={w}:{h}:{x}:{y}"
# skip the settle time so frame 1 lines up with the first text sample
subprocess.run(["ffmpeg", "-loglevel", "error", "-ss", f"{started:.2f}", "-i", str(video), "-vf", vf, str(out / "frames" / "f%04d.png")], check=True)
frames = sorted((out / "frames").glob("*.png"))
print("region", region, "| frames", len(frames), "at", fps, "fps | text states", len(samples))

# contact sheet: every k-th frame, in rows, each labelled by its time in the file name order
if frames:
    step = max(1, len(frames) // 48)
    pick = frames[::step][:48]
    first = Image.open(pick[0])
    tw = 460
    th = round(first.height * tw / first.width)
    cols = 4
    rows = -(-len(pick) // cols)
    sheet = Image.new("RGB", (cols * (tw + 6), rows * (th + 6)), "#666")
    for i, f in enumerate(pick):
        sheet.paste(Image.open(f).convert("RGB").resize((tw, th)), ((i % cols) * (tw + 6), (i // cols) * (th + 6)))
    sheet.save(out / "sheet.jpg", quality=84)
    print("sheet: every", step, "frames =", round(step / fps, 2), "s apart;", cols, "per row")
