"""Degradations, with Pillow: what a phone photo or a poor scan does to a page.

Targeted marks (a smudge or a glare patch over one field, a crop through one line) are made on the
flat render, where the field's box is known. The photo effects (the page on a desk, turned,
skewed, unevenly lit, blurred, saved small) follow on the whole picture. Every random choice comes
from the case's own seeded generator, so the same bytes are made each run.
"""

from __future__ import annotations

import io
import math
import random

from PIL import Image, ImageDraw, ImageFilter

LONG_SIDE_MAX = 2048
BYTES_MAX = 1_500_000


def _ellipse_mask(size, box, feather):
    m = Image.new("L", size, 0)
    ImageDraw.Draw(m).ellipse(box, fill=255)
    return m.filter(ImageFilter.GaussianBlur(feather))


def glare(img: Image.Image, box, rng: random.Random, strength=0.8):
    """A bright, washed-out patch over a box, as a ceiling light on glossy paper.

    The core over the box is blown out to white, so no stroke of the figure survives; the halo
    around it fades the paper without hiding the lines beside it.
    """
    x0, y0, x1, y1 = box
    w, h = x1 - x0, y1 - y0
    cx, cy = (x0 + x1) / 2 + rng.uniform(-0.08, 0.08) * w, (y0 + y1) / 2
    rx, ry = w * 1.5 + 40, h * 2.0 + 20
    halo = _ellipse_mask(img.size, (cx - rx, cy - ry, cx + rx, cy + ry), feather=max(8, ry * 0.3))
    halo = halo.point(lambda v: int(v * strength * 0.6))
    core = Image.new("L", img.size, 0)
    ImageDraw.Draw(core).rounded_rectangle((x0 - 8, y0 - 5, x1 + 8, y1 + 5), radius=10, fill=255)
    core = core.filter(ImageFilter.GaussianBlur(2))
    mask = Image.composite(core, halo, core)
    white = Image.new("RGB", img.size, (253, 253, 250))
    return Image.composite(white, img, mask)


def smudge(img: Image.Image, box, rng: random.Random):
    """A greasy thumb smear over a box: the figure blurred out and darkened."""
    x0, y0, x1, y1 = (int(v) for v in box)
    pad = 10
    region = (max(0, x0 - pad), max(0, y0 - pad), min(img.width, x1 + pad), min(img.height, y1 + pad))
    patch = img.crop(region).filter(ImageFilter.GaussianBlur(9)).filter(ImageFilter.GaussianBlur(6))
    out = img.copy()
    mask = Image.new("L", patch.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((2, 2, patch.width - 3, patch.height - 3), radius=12, fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(3))
    out.paste(patch, region[:2], mask)
    # A grey-brown smear of ink and grease across it.
    smear = Image.new("RGB", img.size, (118, 108, 96))
    sm = Image.new("L", img.size, 0)
    d = ImageDraw.Draw(sm)
    w, h = x1 - x0, y1 - y0
    for _ in range(5):
        ox, oy = rng.uniform(-0.15, 0.15) * w, rng.uniform(-0.3, 0.3) * h
        d.ellipse((x0 - 8 + ox, y0 - 4 + oy, x1 + 8 + ox, y1 + 4 + oy), fill=rng.randint(70, 110))
    sm = sm.filter(ImageFilter.GaussianBlur(6))
    return Image.composite(smear, out, sm)


def crop_bottom(img: Image.Image, y: int):
    return img.crop((0, 0, img.width, int(y)))


def _noise_texture(size, rng, base, spread, grain=6):
    """A fine paper or wood grain from seeded random values, scaled up."""
    w, h = max(1, size[0] // grain), max(1, size[1] // grain)
    small = Image.new("RGB", (w, h))
    px = []
    for _ in range(w * h):
        n = rng.randint(-spread, spread)
        px.append(tuple(max(0, min(255, c + n)) for c in base))
    small.putdata(px)
    return small.resize(size, Image.BICUBIC)


def _wood(size, rng, base):
    tex = _noise_texture(size, rng, base, 10, grain=8)
    d = ImageDraw.Draw(tex)
    y = 0
    while y < size[1]:
        shade = rng.randint(-18, 8)
        col = tuple(max(0, min(255, c + shade)) for c in base)
        hgt = rng.randint(2, 7)
        d.rectangle((0, y, size[0], y + hgt), fill=col)
        y += hgt + rng.randint(6, 26)
    return tex.filter(ImageFilter.GaussianBlur(1.6))


BACKGROUNDS = {
    "desk": lambda s, r: _wood(s, r, (150, 112, 78)),
    "light_desk": lambda s, r: _wood(s, r, (196, 168, 130)),
    "counter": lambda s, r: _noise_texture(s, r, (182, 184, 180), 14, grain=3).filter(ImageFilter.GaussianBlur(0.8)),
    "dark_counter": lambda s, r: _noise_texture(s, r, (58, 60, 64), 10, grain=3).filter(ImageFilter.GaussianBlur(0.8)),
    "car_seat": lambda s, r: _noise_texture(s, r, (40, 40, 44), 12, grain=2),
}


def _solve(a, b):
    """Gaussian elimination for the eight perspective coefficients."""
    n = len(b)
    m = [row[:] + [b[i]] for i, row in enumerate(a)]
    for c in range(n):
        p = max(range(c, n), key=lambda r: abs(m[r][c]))
        m[c], m[p] = m[p], m[c]
        for r in range(n):
            if r != c:
                f = m[r][c] / m[c][c]
                for k in range(c, n + 1):
                    m[r][k] -= f * m[c][k]
    return [m[i][n] / m[i][i] for i in range(n)]


def _perspective_coeffs(src, dst):
    """Coefficients that map each output point in dst back to src, as Image.transform wants."""
    a, b = [], []
    for (x, y), (u, v) in zip(dst, src):
        a.append([x, y, 1, 0, 0, 0, -u * x, -u * y])
        a.append([0, 0, 0, x, y, 1, -v * x, -v * y])
        b += [u, v]
    return _solve(a, b)


def lighting(img: Image.Image, rng: random.Random, strength=0.35):
    """A light fall-off from one corner to the other, as a lamp to one side."""
    w, h = img.size
    sw, sh = max(1, w // 16), max(1, h // 16)
    grad = Image.new("L", (sw, sh))
    ang = rng.uniform(0, 2 * math.pi)
    dx, dy = math.cos(ang), math.sin(ang)
    vals = []
    for y in range(sh):
        for x in range(sw):
            t = ((x / sw - 0.5) * dx + (y / sh - 0.5) * dy) + 0.5
            vals.append(int(255 * max(0.0, min(1.0, t))))
    grad.putdata(vals)
    grad = grad.resize((w, h), Image.BICUBIC)
    dark = Image.new("RGB", (w, h), (0, 0, 0))
    m = grad.point(lambda v: int(v * strength))
    return Image.composite(dark, img, m)


def warm_cast(img: Image.Image, amount=0.06):
    r, g, b = img.split()
    r = r.point(lambda v: min(255, int(v * (1 + amount))))
    b = b.point(lambda v: int(v * (1 - amount)))
    return Image.merge("RGB", (r, g, b))


def photograph(img: Image.Image, p: dict, rng: random.Random) -> Image.Image:
    """The page as a phone photo: on a surface, turned and skewed, lit unevenly."""
    margin = p.get("margin", 0.06)
    bg_name = p.get("background", "desk")
    w, h = img.size
    mw, mh = int(w * margin) + 20, int(h * margin) + 20
    size = (w + 2 * mw, h + 2 * mh)
    canvas = BACKGROUNDS[bg_name](size, rng)
    # A soft shadow under the sheet.
    shadow = Image.new("L", size, 0)
    ImageDraw.Draw(shadow).rectangle((mw + 8, mh + 10, mw + w + 8, mh + h + 10), fill=120)
    shadow = shadow.filter(ImageFilter.GaussianBlur(12))
    canvas = Image.composite(Image.new("RGB", size, (20, 18, 16)), canvas, shadow)
    canvas.paste(img, (mw, mh))
    out = canvas
    if p.get("rotate"):
        bg = out.getpixel((2, 2))
        out = out.rotate(p["rotate"], resample=Image.BICUBIC, expand=False, fillcolor=bg)
    if p.get("perspective"):
        s = p["perspective"]
        W, H = out.size
        j = lambda: rng.uniform(0.6, 1.0) * s  # noqa: E731
        # The top edge further away than the bottom, as a phone held over a desk at an angle.
        dst = [(W * j(), H * j() * 0.4), (W - W * j(), H * j() * 0.3), (W - W * j() * 0.2, H), (W * j() * 0.25, H)]
        src = [(0, 0), (W, 0), (W, H), (0, H)]
        coeffs = _perspective_coeffs(src, dst)
        bg = out.getpixel((2, 2))
        out = out.transform((W, H), Image.PERSPECTIVE, coeffs, Image.BICUBIC, fillcolor=bg)
    if p.get("lighting"):
        out = lighting(out, rng, p["lighting"])
    if p.get("warm"):
        out = warm_cast(out, p["warm"])
    if p.get("glare_spot"):
        # A decorative glare spot where it covers no keyed field (given as fractions of the page).
        fx, fy, fr = p["glare_spot"]
        W, H = out.size
        cx, cy, r = W * fx, H * fy, W * fr
        mask = _ellipse_mask(out.size, (cx - r, cy - r * 0.7, cx + r, cy + r * 0.7), r * 0.4)
        out = Image.composite(Image.new("RGB", out.size, (255, 255, 250)), out, mask.point(lambda v: int(v * 0.8)))
    return out


def finish(img: Image.Image, p: dict) -> bytes:
    """Blur, size and JPEG quality; at most 2048 px on the long side and under 1.5 MB."""
    if p.get("blur"):
        img = img.filter(ImageFilter.GaussianBlur(p["blur"]))
    long_side = max(img.size)
    target = min(LONG_SIDE_MAX, p.get("long_side", LONG_SIDE_MAX))
    if long_side > target:
        k = target / long_side
        img = img.resize((round(img.width * k), round(img.height * k)), Image.LANCZOS)
    if p.get("downscale"):
        k = p["downscale"]
        small = img.resize((round(img.width * k), round(img.height * k)), Image.BILINEAR)
        img = small
    q = p.get("quality", 88)
    while True:
        buf = io.BytesIO()
        img.convert("RGB").save(buf, "JPEG", quality=q, optimize=True)
        data = buf.getvalue()
        if len(data) < BYTES_MAX or q <= 40:
            return data
        q -= 6
