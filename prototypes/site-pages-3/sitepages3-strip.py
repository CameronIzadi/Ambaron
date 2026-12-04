"""Sheets for looking: every panel of one direction in a row, cut from the 1440 x 900 pictures.
python -I sitepages3-strip.py <shots dir> <out dir> <key> ...
"""
import pathlib, sys
from PIL import Image
shots, out = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)
BOX = (744, 72, 1436, 894)
for key in sys.argv[3:]:
    tiles = [Image.open(shots / f"{key}-{p}-1440.jpg").convert("RGB").crop(BOX) for p in ("signup", "signin", "code", "asked", "step")]
    w, h = tiles[0].size
    sheet = Image.new("RGB", (5 * w + 4 * 12, h), (236, 236, 236))
    for i, t in enumerate(tiles):
        sheet.paste(t, (i * (w + 12), 0))
    sheet.resize((sheet.width // 2, sheet.height // 2), Image.LANCZOS).save(out / f"sitepages3-strip-{key}.jpg", quality=86)
    print(key)
