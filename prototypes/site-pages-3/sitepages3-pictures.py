"""The pictures of the options that the examination page shows, made from the 1440 x 900 shots.

python -I sitepages3-pictures.py <shots dir> <out img dir> <mocks/assets/bg dir>
Writes for each direction: d-<k>-signup.jpg, d-<k>-signin.jpg (whole pages), d-<k>-rest.jpg (the other
three panels and the notice, in a row), d-<k>-home.jpg (the home page's opening and the sign-up page at
one scale), p-<k>-signup.jpg and p-<k>-signin.jpg (the panel alone); then choose-signup.jpg and
choose-signin.jpg (every direction's panel at one size, labelled). Prints each direction's file weights.
"""
import pathlib, sys, json
from PIL import Image, ImageDraw, ImageFont
shots, out, bg = (pathlib.Path(a) for a in sys.argv[1:4])
out.mkdir(parents=True, exist_ok=True)
DIRS = [("r2", "Round two, as it is"), ("p", "A · A painted dawn"), ("c", "B · A car's surface at first light"), ("o", "C · Studio models"),
        ("f", "D · One dawn, in slices"), ("m", "E · The lot, from above"), ("h", "F · The site's own skies")]
BOX = (744, 72, 1436, 894)
PAPER = (250, 249, 246)
def shot(k, page): return Image.open(shots / f"{k}-{page}-1440.jpg").convert("RGB")
def save(im, name, q=88): im.save(out / name, quality=q, optimize=True, progressive=True)
try:
    font = ImageFont.truetype("C:/Windows/Fonts/segoeui.ttf", 30); small = ImageFont.truetype("C:/Windows/Fonts/segoeui.ttf", 22)
except Exception:
    font = small = ImageFont.load_default()
home = shot("base", "home")
weights = {}
for k, name in DIRS:
    su, si = shot(k, "signup"), shot(k, "signin")
    save(su, f"d-{k}-signup.jpg"); save(si, f"d-{k}-signin.jpg")
    save(su.crop(BOX), f"p-{k}-signup.jpg"); save(si.crop(BOX), f"p-{k}-signin.jpg")
    panels = [shot(k, p).crop(BOX) for p in ("code", "asked", "step")]
    dead = shot(k, "dead"); dead = dead.resize((round(1440 * 822 / 900), 822), Image.LANCZOS)
    w = sum(p.width for p in panels) + dead.width + 3 * 20
    row = Image.new("RGB", (w, 822), PAPER); x = 0
    for p in panels + [dead]:
        row.paste(p, (x, 0)); x += p.width + 20
    save(row, f"d-{k}-rest.jpg", 86)
    pair = Image.new("RGB", (1440 * 2 + 24, 900), (226, 224, 218)); pair.paste(home, (0, 0)); pair.paste(su, (1464, 0))
    save(pair, f"d-{k}-home.jpg", 86)
    if k != "r2":
        weights[k] = {f.name: f.stat().st_size for f in sorted(bg.glob(f"{k}-*")) if f.suffix in (".jpg", ".svg")}
for page in ("signup", "signin"):
    tiles = [(name, shot(k, page).crop(BOX)) for k, name in DIRS]
    tw, th, pad, cap = 692, 822, 28, 64
    cols = 4; rows = 2
    sheet = Image.new("RGB", (cols * tw + (cols + 1) * pad, rows * (th + cap) + (rows + 1) * pad), PAPER)
    d = ImageDraw.Draw(sheet)
    for i, (name, t) in enumerate(tiles):
        x = pad + (i % cols) * (tw + pad); y = pad + (i // cols) * (th + cap + pad)
        sheet.paste(t, (x, y)); d.text((x + 4, y + th + 12), name, fill=(20, 20, 18), font=font)
    save(sheet, f"choose-{page}.jpg", 86)
(out / "weights.json").write_text(json.dumps(weights, indent=1), encoding="utf-8")
for k, v in weights.items():
    print(k, sum(v.values()) // 1024, "KB in", len(v), "files")
