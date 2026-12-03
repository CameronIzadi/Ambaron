"""The grounds that are drawn in code, written as SVG files. The files are the source.

python sitepages3-grounds.py <out dir>
Writes  f-01..f-05.svg and f-wide.svg   hours of one dawn, set side by side as slices of sky
        m-01..m-05.svg and m-wide.svg   a lot seen from above: small marks, a few of them lit
Each panel file is drawn on the panel's own 676 by 806; the wide file on the notice's stage.
"""
import math, pathlib, random, sys
import numpy as np
from skimage import color

out = pathlib.Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)

def hexrgb(h):
    h = h.lstrip("#"); return np.array([int(h[i:i + 2], 16) for i in (0, 2, 4)]) / 255.0
def mix(a, b, t):
    la, lb = color.rgb2lab(hexrgb(a)[None, None])[0, 0], color.rgb2lab(hexrgb(b)[None, None])[0, 0]
    rgb = np.clip(color.lab2rgb((la + (lb - la) * t)[None, None])[0, 0], 0, 1)
    return "#%02x%02x%02x" % tuple((rgb * 255).round().astype(int))

GRAIN = ('<filter id="g" filterUnits="userSpaceOnUse" x="0" y="0" width="{w}" height="{h}">'
         '<feTurbulence type="fractalNoise" baseFrequency="{f}" numOctaves="2" seed="{s}" result="n"/>'
         '<feColorMatrix in="n" values="0 0 0 0 {r}  0 0 0 0 {gg}  0 0 0 0 {b}  0 0 0 {a} {o}"/></filter>')

# ---------- F: hours of one dawn, as slices ----------
# A sky at five moments from night to just after sunrise, each a column of five colours top to bottom.
HOURS = [
    ["#0d0c26", "#131235", "#1a1846", "#231f58", "#2c2566"],   # night
    ["#12113a", "#1c1a52", "#2f2468", "#4a2c74", "#6a3577"],   # the first change
    ["#191848", "#33256c", "#6b3179", "#a9456f", "#dc6558"],   # colour low down
    ["#262a6b", "#5a3a86", "#b0527f", "#ee7a5c", "#fbb072"],   # ten minutes before
    ["#3d4a93", "#8c6aa6", "#e58a86", "#fbb47c", "#ffe0b0"],   # sunrise
]
def sky_at(t):
    x = t * (len(HOURS) - 1); i = min(int(x), len(HOURS) - 2); u = x - i
    return [mix(HOURS[i][k], HOURS[i + 1][k], u) for k in range(5)]

def slices(name, w, h, widths, t0, t1, seed, stops=(0, .34, .62, .84, 1), tilt=0):
    """widths: relative widths of the slices left to right; t runs t0..t1 across them."""
    tot = sum(widths); n = len(widths)
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" width="{w}" height="{h}" viewBox="0 0 {w} {h}" preserveAspectRatio="xMidYMid slice">', "<defs>"]
    x = 0; rects = []
    for i, ww in enumerate(widths):
        t = t0 + (t1 - t0) * (i / (n - 1))
        cols = sky_at(t)
        parts.append(f'<linearGradient id="s{i}" x1="0" y1="0" x2="0" y2="1">' + "".join(
            f'<stop offset="{o}" stop-color="{c}"/>' for o, c in zip(stops, cols)) + "</linearGradient>")
        px = w * ww / tot
        rects.append(f'<rect x="{x:.2f}" y="-40" width="{px + .6:.2f}" height="{h + 80}" fill="url(#s{i})"/>')
        # the lit edge of each slice: a hairline of the next hour's light down its left side
        rects.append(f'<rect x="{x:.2f}" y="-40" width="1" height="{h + 80}" fill="#fff" opacity="{0.05 + 0.09 * t:.3f}"/>')
        x += px
    parts.append(GRAIN.format(w=w, h=h, f=0.95, s=seed, r=1, gg=.96, b=.9, a=.5, o=-.19))
    parts.append("</defs>")
    g = f'<g transform="rotate({tilt} {w/2} {h/2})">' if tilt else "<g>"
    parts.append(g + "".join(rects) + "</g>")
    parts.append(f'<rect width="{w}" height="{h}" filter="url(#g)" opacity=".5" style="mix-blend-mode:soft-light"/>')
    parts.append("</svg>")
    (out / name).write_text("\n".join(parts), encoding="utf-8")

W, H = 676, 806
slices("f-01.svg", W, H, [1.5, 1.2, 1, 1, .9, .9, .8, .8, .7, .7], 0.05, 1.0, 3)           # sign-up: night to sunrise
slices("f-02.svg", W, H, [.8, .8, 1, 1.2, 1.5, 2.2], 0.95, 0.12, 5)                        # sign-in: morning at the left, the night it came from
slices("f-03.svg", W, H, [1, 1, 1, 1, 1, 1, 1, 1], 0.2, 0.8, 7)                            # the code: the middle of it
slices("f-04.svg", W, H, [2.4, 1.6, 1.1, .8, .6, .5, .4, .4, .4, .4, .4, .4], 0.0, 0.9, 9)  # texts: quickening
slices("f-05.svg", W, H, [1, 1, 1, 1, 1.4, 2], 0.35, 1.0, 11)                              # one step left: nearly day
slices("f-wide.svg", 1416, 806, [2, 1.6, 1.3, 1.1, 1, 1, .9, .9, .8, .8, .7, .7, .6, .6], 0.0, 1.0, 13)

# ---------- M: the lot seen from above ----------
PAPER = "#f6f3ec"
def lot(name, w, h, seed, angle, scale, lit, origin=(0, 0)):
    """Rows of parked cars seen from straight above, as a dealer's lot is: two rows nose to nose, an
    aisle, two rows more. Each car is a body with a darker glass house. Nearly all are the paper's own
    colour a step darker, so the field is calm under the cards; a few are lit: the ones found."""
    rnd = random.Random(seed)
    cw, ch, gap = 21 * scale, 44 * scale, 8 * scale       # a car stands nose up: narrow and long
    pair, aisle = 7 * scale, 46 * scale
    tones = ["#ece8df", "#e8e3d9", "#e4dfd4", "#e9e5dc"]
    marks = []; cells = []
    span = int(math.hypot(w, h) / 2) + 120
    y = -span; row = 0
    while y < span:
        x = -span
        while x < span:
            cells.append((x, y, row)); x += cw + gap
        y += ch + (pair if row % 2 == 0 else aisle); row += 1
    def to_panel(x, y):
        a = math.radians(angle); cx, cy = w / 2 + origin[0], h / 2 + origin[1]
        return cx + x * math.cos(a) - y * math.sin(a), cy + x * math.sin(a) + y * math.cos(a)
    lit_ids = {}
    for (lx, ly, colr) in lit:
        best = min(range(len(cells)), key=lambda i: (to_panel(cells[i][0] + cw / 2, cells[i][1] + ch / 2)[0] - lx) ** 2 + (to_panel(cells[i][0] + cw / 2, cells[i][1] + ch / 2)[1] - ly) ** 2)
        lit_ids[best] = colr
    def car(x, y, row, body, glass, extra=""):
        r = 6.5 * scale
        # the glass house sits towards the tail; rows of a pair stand nose to nose
        gy = y + ch * (0.30 if row % 2 == 0 else 0.22)
        return (f'<rect x="{x:.1f}" y="{y:.1f}" width="{cw:.1f}" height="{ch:.1f}" rx="{r:.1f}" fill="{body}"{extra}/>'
                f'<rect x="{x + cw*0.14:.1f}" y="{gy:.1f}" width="{cw*0.72:.1f}" height="{ch*0.48:.1f}" rx="{r*0.6:.1f}" fill="{glass}"{extra}/>')
    for i, (x, y, row) in enumerate(cells):
        r = rnd.random()
        if i in lit_ids:
            body, glass = lit_ids[i]
            marks.append(f'<rect x="{x - 7*scale:.1f}" y="{y - 7*scale:.1f}" width="{cw + 14*scale:.1f}" height="{ch + 14*scale:.1f}" rx="{12*scale:.1f}" fill="{body}" opacity=".16"/>')
            marks.append(car(x, y, row, body, glass)); continue
        if r < 0.07:
            continue                                         # an empty space
        t = tones[int(rnd.random() * len(tones))]
        marks.append(car(x, y, row, t, mix(t, "#b9b2a4", 0.34)))
    svg = [f'<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" width="{w}" height="{h}" viewBox="0 0 {w} {h}" preserveAspectRatio="xMidYMid slice">',
           "<defs>",
           f'<radialGradient id="dawn" cx="92%" cy="100%" r="90%"><stop offset="0" stop-color="#ffcf9e" stop-opacity=".9"/><stop offset=".4" stop-color="#f8d2da" stop-opacity=".5"/><stop offset="1" stop-color="#d3e0f7" stop-opacity="0"/></radialGradient>',
           GRAIN.format(w=w, h=h, f=0.9, s=seed, r=.2, gg=.18, b=.14, a=.5, o=-.2),
           "</defs>",
           f'<rect width="{w}" height="{h}" fill="{PAPER}"/>',
           f'<g transform="translate({w/2 + origin[0]} {h/2 + origin[1]}) rotate({angle})">' + "".join(marks) + "</g>",
           f'<rect width="{w}" height="{h}" fill="url(#dawn)" style="mix-blend-mode:multiply"/>',
           f'<rect width="{w}" height="{h}" filter="url(#g)" opacity=".3"/>',
           "</svg>"]
    (out / name).write_text(chr(10).join(svg), encoding="utf-8")

CORAL, INDIGO, GREEN = ("#ee6a3e", "#b84a26"), ("#343a8c", "#1f2460"), ("#1e5b3c", "#123a26")
lot("m-01.svg", W, H, 21, 28, 1.6, [(590, 400, CORAL), (150, 735, INDIGO), (150, 40, GREEN)])
lot("m-02.svg", W, H, 22, 28, 1.6, [(570, 90, CORAL), (56, 520, INDIGO), (56, 330, GREEN)])
lot("m-03.svg", W, H, 23, 28, 1.6, [(120, 150, CORAL), (560, 720, INDIGO), (300, 760, GREEN)])
lot("m-04.svg", W, H, 24, 28, 1.6, [(46, 240, CORAL), (630, 600, INDIGO)])
lot("m-05.svg", W, H, 25, 28, 1.6, [(70, 330, CORAL), (610, 470, INDIGO), (86, 700, GREEN)])
lot("m-wide.svg", 1416, 806, 26, 28, 1.6, [(180, 200, CORAL), (1240, 620, INDIGO), (300, 640, GREEN), (1100, 140, CORAL)])
print("wrote", sorted(p.name for p in out.glob("*.svg")))
