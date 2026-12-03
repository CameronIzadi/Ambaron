"""Cut the generated pictures to the panel's shape and save them as the options' ground files.

python sitepages3-crops.py <kit dir> <mocks/assets/bg dir> [<app/site/img dir>]
Each entry: output name, source file, the share of the source's free height (or width) at which the
crop starts (0 = top/left, 1 = bottom/right), mirror or not. A panel is 676 by 806; the notice's stage
is about 1416 by 806. Files are written at the source's own pixels (no enlarging), JPEG quality 84.
"""
import pathlib, sys
from PIL import Image, ImageOps
kit, out = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
PANEL, WIDE = 676 / 806, 1416 / 806
JOBS = [
    # painted dawn
    ("p-01.jpg", "gen/paint-2/paint-06.png", PANEL, 1.0, False),
    ("p-02.jpg", "gen/paint-2/paint-07.png", PANEL, 0.0, False),
    ("p-03.jpg", "gen/paint-2/paint-08.png", PANEL, 0.0, False),
    ("p-03b.jpg", "gen/paint-2/paint-08.png", PANEL, 0.0, False),
    ("p-04.jpg", "gen/paint-2/paint-09.png", PANEL, 0.5, False),
    ("p-05.jpg", "gen/paint-2/paint-08.png", PANEL, 1.0, True),
    ("p-wide.jpg", "gen/paint-2/paint-07.png", WIDE, 0.08, False),
    # a car's surface at first light
    ("c-01.jpg", "gen/car-1/car-01.png", PANEL, 0.55, True),
    ("c-02.jpg", "gen/car-1/car-05.png", PANEL, 0.25, True),
    ("c-03.jpg", "gen/car-1/car-03.png", PANEL, 0.3, False),
    ("c-03b.jpg", "gen/car-1/car-02.png", PANEL, 0.6, False),
    ("c-04.jpg", "gen/car-1/car-03.png", PANEL, 0.3, False),
    ("c-05.jpg", "gen/car-1/car-04.png", PANEL, 0.35, False),
    ("c-wide.jpg", "gen/car-1/car-04.png", WIDE, 0.42, False),
]
# the skies the merged site already has (the opening's and the feature rows'), re-cut to the panel
SITE = pathlib.Path(sys.argv[3]) if len(sys.argv) > 3 else None
if SITE:
    JOBS += [
        ("h-01.jpg", str(SITE / "h-ground.jpg"), PANEL, 0.62, False),
        ("h-02.jpg", str(SITE / "g-05.jpg"), PANEL, 0.5, False),
        ("h-03.jpg", str(SITE / "g-03.jpg"), PANEL, 0.5, False),
        ("h-03b.jpg", str(SITE / "g-03.jpg"), PANEL, 0.2, False),
        ("h-04.jpg", str(SITE / "g-01.jpg"), PANEL, 0.5, False),
        ("h-05.jpg", str(SITE / "g-02.jpg"), PANEL, 0.5, False),
        ("h-wide.jpg", str(SITE / "g-03.jpg"), WIDE, 0.8, False),
    ]
for name, src, ratio, at, mirror in JOBS:
    im = Image.open(kit / src).convert("RGB")
    if mirror: im = ImageOps.mirror(im)
    w, h = im.size
    if w / h > ratio:      # too wide: cut the width
        cw = round(h * ratio); x = round((w - cw) * at); im = im.crop((x, 0, x + cw, h))
    else:
        chh = round(w / ratio); y = round((h - chh) * at); im = im.crop((0, y, w, y + chh))
    im.save(out / name, quality=84, optimize=True, progressive=True)
    print(name, im.size, (out / name).stat().st_size // 1024, "KB")
