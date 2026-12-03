"""Place a photographed object where a panel leaves room for it.

python sitepages3-place.py <kit dir> <mocks/assets/bg dir>
A panel is 676 by 806 and its cards cover most of it, so a photograph of an object on a plain sweep is
scaled and moved until the object stands in the part the cards leave open; the sweep beyond the
photograph's own edge is continued from its edge pixels (it is plain paper) and softened.
Coordinates are the panel's own pixels; files are written at twice that, JPEG quality 84.
"""
import pathlib, sys
import numpy as np
from PIL import Image, ImageFilter
kit, out = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])

def place(name, src, box, to, size=(676, 806), mirror=False, gain=1.1):
    """box: the object's box in the source (x0, y0, x1, y1). to: where its left, and its bottom, go in
    the panel, and how wide it is there: (left, bottom, width)."""
    im = Image.open(kit / src).convert("RGB")
    if mirror:
        im = im.transpose(Image.FLIP_LEFT_RIGHT); box = (im.width - box[2], box[1], im.width - box[0], box[3])
    W, H = size[0] * 2, size[1] * 2
    s = (to[2] * 2) / (box[2] - box[0])
    im = im.resize((round(im.width * s), round(im.height * s)), Image.LANCZOS)
    dx, dy = round(to[0] * 2 - box[0] * s), round(to[1] * 2 - box[3] * s)
    a = np.asarray(im)
    # the part of the photograph that lands inside the panel
    x0, y0 = max(0, -dx), max(0, -dy)
    x1, y1 = min(a.shape[1], W - dx), min(a.shape[0], H - dy)
    part = a[y0:y1, x0:x1]
    pad = ((max(0, dy), max(0, H - (dy + a.shape[0]))), (max(0, dx), max(0, W - (dx + a.shape[1]))), (0, 0))
    full = np.pad(part, pad, mode="edge")
    # soften the continued paper so no streaks show, and keep the photograph itself sharp
    soft = np.asarray(Image.fromarray(full).filter(ImageFilter.GaussianBlur(40)))
    mask = np.zeros((H, W), np.float32); mask[pad[0][0]:H - pad[0][1], pad[1][0]:W - pad[1][1]] = 1
    mask = np.asarray(Image.fromarray((mask * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(30))) / 255.0
    inner = np.zeros((H, W), np.float32)
    m = 60
    inner[pad[0][0] + (m if pad[0][0] else 0):H - pad[0][1] - (m if pad[0][1] else 0), pad[1][0] + (m if pad[1][0] else 0):W - pad[1][1] - (m if pad[1][1] else 0)] = 1
    inner = np.asarray(Image.fromarray((inner * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(30))) / 255.0
    res = full * inner[..., None] + soft * (1 - inner[..., None])
    res = np.clip(res * gain + np.array([2, 0, -3]), 0, 255)
    # a little of the photograph's grain back on the continued paper
    rng = np.random.default_rng(3); res = np.clip(res + rng.normal(0, 1.6, res.shape[:2])[..., None] * (1 - inner[..., None]), 0, 255)
    Image.fromarray(res.astype(np.uint8)).save(out / name, quality=84, optimize=True, progressive=True)
    print(name, (W, H), (out / name).stat().st_size // 1024, "KB")

M = "gen/model-1/"
# sign-up: the coral model stands at the lower left, its roof tucked behind the car card
place("o-01.jpg", M + "model-01.png", (102, 624, 653, 925), (14, 786, 282))
# sign-in: the indigo model stands in the open upper right, above the note
place("o-02.jpg", M + "model-02.png", (842, 138, 1380, 425), (404, 176, 256))
# the email: the three models, for the block of picture
place("o-03b.jpg", M + "model-03.png", (32, 344, 765, 717), (20, 420, 330), size=(338, 532))
# texts: the coral model large, entering from the left edge behind the sheet
place("o-04.jpg", M + "model-05.png", (0, 205, 823, 935), (-230, 800, 330))
# one step left: the apricot model at the lower right, beside the phone
place("o-05.jpg", M + "model-04.png", (833, 623, 1277, 866), (486, 790, 180))
# the notice's stage: the three models at the left
place("o-wide.jpg", M + "model-03.png", (32, 344, 765, 717), (60, 640, 560), size=(1416, 806))
# the email's flat ground: paper alone
Image.new("RGB", (16, 16), (233, 227, 219)).save(out / "o-03.jpg", quality=90)
