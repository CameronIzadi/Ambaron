"""Record the first seconds of a page load as video, split it into frames with ffmpeg, and measure how the
colour of chosen regions changes over time. Usage: python record.py <name> <url-or-file> <seconds> x,y,w,h [x,y,w,h ...]"""
import shutil, subprocess, sys
from pathlib import Path
from PIL import Image, ImageStat
from playwright.sync_api import sync_playwright
name, target, secs = sys.argv[1], sys.argv[2], float(sys.argv[3])
regions = [tuple(int(v) for v in r.split(",")) for r in sys.argv[4:]]
out = Path(__file__).resolve().parent / name
shutil.rmtree(out, ignore_errors=True); (out / "frames").mkdir(parents=True)
url = target if target.startswith("http") else Path(target).as_uri()
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
with sync_playwright() as p:
    br = p.chromium.launch(args=["--disable-blink-features=AutomationControlled"])
    ctx = br.new_context(viewport={"width": 1440, "height": 900}, record_video_dir=str(out), record_video_size={"width": 1440, "height": 900}, user_agent=UA)
    pg = ctx.new_page()
    pg.goto(url, wait_until="commit")
    pg.wait_for_timeout(int(secs * 1000))
    ctx.close(); br.close()
video = next(out.glob("*.webm"))
subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(video), "-vf", "fps=10", str(out / "frames" / "f%03d.png")], check=True)
frames = sorted((out / "frames").glob("*.png"))
print(name, "frames:", len(frames))
def stat(im, box):
    x, y, w, h = box
    r, g, b = ImageStat.Stat(im.crop((x, y, x + w, y + h)).convert("RGB")).mean
    mx, mn = max(r, g, b), min(r, g, b)
    return (round(r), round(g), round(b)), round((mx - mn) / mx * 100) if mx else 0
for i, f in enumerate(frames):
    im = Image.open(f)
    print("  t=%4.1fs " % (i / 10), "  ".join("rgb%s sat%2d%%" % stat(im, b) for b in regions))
# a strip of every third frame for a visual check
pick = frames[::3][:12]
strip = Image.new("RGB", (len(pick) * 364, 225), "#777")
for i, f in enumerate(pick):
    strip.paste(Image.open(f).convert("RGB").resize((360, 225)), (i * 364, 0))
strip.save(out / "strip.jpg", quality=80)
