"""Measure one picture the same way every time, so backgrounds can be set beside each other.

python -I sitepages3-measure.py <image> [--boxes "x,y,w,h;x,y,w,h"] [--json out.json]
Prints (and writes as JSON): size and weight of the file; six palette colours with their share
(k-means in Lab); lightness L* (mean, 5th and 95th percentile); chroma; how far apart the main
colours are (largest Lab distance between palette colours that each hold 5% or more); the share of
the frame that is calm (cells of 1/30 of the width whose lightness varies by under 2 L*);
grain (the fine-scale variation of lightness inside calm cells, at 1.5 px and at 4 px);
and for each box given (in the picture's own pixels) the mean lightness and its spread.
A number here is something to look with, not a judgement.
"""
import argparse, json, os, sys
import numpy as np
from PIL import Image, ImageFilter
from skimage import color

ap = argparse.ArgumentParser()
ap.add_argument("image")
ap.add_argument("--boxes", default="")
ap.add_argument("--json", default="")
a = ap.parse_args()

im = Image.open(a.image)
fmt = im.format
frames = getattr(im, "n_frames", 1)
im = im.convert("RGBA")
bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
alpha_share = float((np.asarray(im)[..., 3] < 250).mean())
im = Image.alpha_composite(bg, im).convert("RGB")
W, H = im.size
out = {"file": os.path.basename(a.image), "format": fmt, "frames": frames, "width": W, "height": H,
       "bytes": os.path.getsize(a.image), "see_through_share": round(alpha_share, 3)}

small = im.resize((160, max(1, round(160 * H / W))), Image.LANCZOS)
lab = color.rgb2lab(np.asarray(small) / 255.0).reshape(-1, 3)
rng = np.random.default_rng(7)
k = 6
cent = lab[rng.choice(len(lab), k, replace=False)]
for _ in range(40):
    d = ((lab[:, None, :] - cent[None]) ** 2).sum(-1)
    lab_i = d.argmin(1)
    for j in range(k):
        if (lab_i == j).any():
            cent[j] = lab[lab_i == j].mean(0)
share = np.bincount(lab_i, minlength=k) / len(lab)
order = share.argsort()[::-1]
rgb = (np.clip(color.lab2rgb(cent[None])[0], 0, 1) * 255).round().astype(int)
out["palette"] = [{"hex": "#%02x%02x%02x" % tuple(rgb[j]), "share": round(float(share[j]), 3),
                   "L": round(float(cent[j][0]), 1)} for j in order]
main = [j for j in order if share[j] >= 0.05]
far = 0.0
for i in main:
    for j in main:
        far = max(far, float(np.linalg.norm(cent[i] - cent[j])))
out["main_colours"] = len(main)
out["farthest_apart"] = round(far, 1)

L = lab[:, 0]
C = np.hypot(lab[:, 1], lab[:, 2])
out["lightness"] = {"mean": round(float(L.mean()), 1), "p5": round(float(np.percentile(L, 5)), 1),
                    "p95": round(float(np.percentile(L, 95)), 1)}
out["chroma"] = {"mean": round(float(C.mean()), 1), "p95": round(float(np.percentile(C, 95)), 1)}

# calm share: on the picture at 720 wide, cells of 24 px
mid = im.resize((720, max(24, round(720 * H / W))), Image.LANCZOS)
Lm = color.rgb2lab(np.asarray(mid) / 255.0)[..., 0]
cells = []
for y in range(0, Lm.shape[0] - 23, 24):
    for x in range(0, Lm.shape[1] - 23, 24):
        cells.append(Lm[y:y + 24, x:x + 24].std())
cells = np.array(cells)
out["calm_share"] = round(float((cells < 2.0).mean()), 3)
out["busy_share"] = round(float((cells > 8.0).mean()), 3)

# grain at the picture's own size, in the calmest quarter of 64 px cells
Ln = color.rgb2lab(np.asarray(im) / 255.0)[..., 0]
def resid(r):
    b = np.asarray(Image.fromarray(np.clip(Ln * 2.55, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(r))) / 2.55
    return Ln - b
r15, r4 = resid(1.5), resid(4)
vals = []
for y in range(0, H - 63, 64):
    for x in range(0, W - 63, 64):
        vals.append((Ln[y:y + 64, x:x + 64].std(), r15[y:y + 64, x:x + 64].std(), r4[y:y + 64, x:x + 64].std()))
if vals:
    vals = np.array(sorted(vals, key=lambda v: v[0])[: max(1, len(vals) // 4)])
    out["grain"] = {"at_1.5px": round(float(vals[:, 1].mean()), 2), "at_4px": round(float(vals[:, 2].mean()), 2)}

boxes = []
for b in [b for b in a.boxes.split(";") if b.strip()]:
    x, y, w, h = [int(float(v)) for v in b.split(",")]
    reg = Ln[max(0, y):y + h, max(0, x):x + w]
    if reg.size:
        boxes.append({"box": [x, y, w, h], "L_mean": round(float(reg.mean()), 1), "L_spread": round(float(reg.std()), 1)})
out["under_boxes"] = boxes
txt = json.dumps(out, indent=1)
print(txt)
if a.json:
    open(a.json, "w", encoding="utf-8").write(txt)
