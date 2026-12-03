"""The page the owner opens: the examination of other companies' backgrounds, then the options.

python -I sitepages3-index.py <site-pages-3 folder>
The words are in sitepages3-content.py beside this file; the options' pictures are made by
sitepages3-pictures.py; each reference's picture is copied here from refs/<folder>/ as a JPEG (a see-through
file is laid on the ground its page has; nothing is enlarged; the long side is held to 2400 px).
Everything the page asks for is inside the folder.
"""
import html, importlib.util, json, pathlib, sys

here = pathlib.Path(__file__).parent
root = pathlib.Path(sys.argv[1])
spec = importlib.util.spec_from_file_location("content", here / "sitepages3-content.py")
C = importlib.util.module_from_spec(spec); spec.loader.exec_module(C)
weights = json.loads((root / "img" / "weights.json").read_text(encoding="utf-8"))
e = html.escape


def para(text):
    return "".join(f"<p>{e(p)}</p>" for p in text.strip().split("\n\n"))


def pic(src, alt, cls=""):
    if not (root / src).exists():
        raise SystemExit(f"missing picture: {src}")
    return f'<a class="pic {cls}" href="{e(src)}" target="_blank" rel="noopener"><img src="{e(src)}" alt="{e(alt)}" loading="lazy"></a>'


def refpic(path, ground=(255, 255, 255)):
    """refs/<folder>/<file> -> img/ref-<folder>-<file>.jpg, once."""
    from PIL import Image
    src = here / "refs" / path
    name = "ref-" + path.replace("/", "-").rsplit(".", 1)[0] + ".jpg"
    dst = root / "img" / name
    if not src.exists():
        raise SystemExit(f"missing reference picture: {src}")
    if not dst.exists() or dst.stat().st_mtime < src.stat().st_mtime:
        im = Image.open(src)
        if im.mode in ("RGBA", "LA", "P"):
            im = im.convert("RGBA"); base = Image.new("RGBA", im.size, ground + (255,)); base.alpha_composite(im); im = base
        im = im.convert("RGB"); im.thumbnail((2400, 2400), Image.LANCZOS)
        im.save(dst, quality=86, optimize=True, progressive=True)
    return "img/" + name


def kb(n):
    return f"{n / 1024:.0f} KB" if n < 1024 * 1024 else f"{n / 1024 / 1024:.1f} MB"


out = []
w = out.append
w(f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The backgrounds behind the pictures</title>
<link rel="stylesheet" href="mocks/assets/{C.FONTS_CSS}">
<style>
:root {{ --paper: #faf9f6; --ink: #141412; --ink2: #55524a; --line: #e2dfd6; --card: #ffffff; --green: #1e5b3c;
  --serif: "Newsreader", "Iowan Old Style", Georgia, serif; --sans: "Inter", -apple-system, "Segoe UI", Arial, sans-serif; }}
* {{ box-sizing: border-box; }}
section, .dir {{ scroll-margin-top: 96px; }}
body {{ margin: 0; background: var(--paper); color: var(--ink); font: 400 18px/1.55 var(--sans); -webkit-font-smoothing: antialiased; }}
a {{ color: inherit; }}
.wrap {{ width: min(100% - 48px, 1480px); margin: 0 auto; }}
.text {{ max-width: 46em; }}
header.top {{ padding: 72px 0 40px; }}
h1 {{ font: 400 64px/1.04 var(--serif); letter-spacing: -0.02em; margin: 0 0 20px; text-wrap: balance; }}
h2 {{ font: 400 46px/1.08 var(--serif); letter-spacing: -0.015em; margin: 0 0 16px; text-wrap: balance; }}
h3 {{ font: 400 34px/1.12 var(--serif); letter-spacing: -0.01em; margin: 0 0 12px; text-wrap: balance; }}
h4 {{ font: 600 19px/1.3 var(--sans); margin: 0 0 6px; }}
p {{ margin: 0 0 14px; text-wrap: pretty; }}
.lead {{ font-size: 21px; color: var(--ink2); }}
nav.toc {{ position: sticky; top: 0; z-index: 5; background: rgb(250 249 246 / 0.92); backdrop-filter: blur(10px); border-bottom: 1px solid var(--line); }}
nav.toc .wrap {{ display: flex; flex-wrap: wrap; gap: 6px 22px; padding: 12px 0; font-size: 16px; }}
nav.toc a {{ text-decoration: none; color: var(--ink2); }}
nav.toc a:hover {{ color: var(--ink); text-decoration: underline; }}
section {{ padding: 64px 0; border-top: 1px solid var(--line); }}
section.part {{ border-top: 0; padding-bottom: 8px; }}
.kind > .text {{ margin-bottom: 36px; }}
.appeal {{ background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 22px 26px 10px; margin: 18px 0 0; }}
.ref {{ display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr); gap: 32px; align-items: start; padding: 28px 0; border-top: 1px solid var(--line); }}
.ref .pics {{ display: grid; gap: 12px; }}
.ref dl {{ margin: 0; }}
.ref dt {{ font-weight: 600; font-size: 16px; color: var(--ink2); margin-top: 12px; }}
.ref dd {{ margin: 2px 0 0; }}
.ref .verdict {{ margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--line); }}
.pic {{ display: block; line-height: 0; border: 1px solid var(--line); border-radius: 6px; overflow: hidden; background: #fff; }}
.pic img {{ width: 100%; height: auto; display: block; }}
.pic.bare {{ border: 0; background: none; border-radius: 0; }}
.note {{ font-size: 16px; color: var(--ink2); }}
.two {{ display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; }}
.lists {{ display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 40px; }}
.lists li {{ margin-bottom: 10px; }}
.dir {{ padding: 72px 0; border-top: 1px solid var(--line); }}
.dir .made {{ font-size: 17px; color: var(--ink2); margin: 0 0 26px; }}
.dir .pages {{ display: grid; gap: 20px; }}
.dir figure {{ margin: 0; }}
.dir figcaption, figcaption {{ font-size: 16px; color: var(--ink2); margin-top: 8px; }}
.facts {{ display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 28px 36px; margin-top: 36px; }}
.facts .wide {{ grid-column: span 3; max-width: 46em; }}
.facts .src {{ font-size: 16px; color: var(--ink2); margin-top: 6px; }}
.open a {{ display: inline-block; margin: 0 14px 6px 0; }}
.choose {{ display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 24px; }}
.choose figure {{ margin: 0; }}
.choose figcaption {{ color: var(--ink); font-size: 17px; }}
ol.order {{ padding-left: 1.3em; }}
ol.order li {{ margin-bottom: 16px; }}
table {{ border-collapse: collapse; width: 100%; font-size: 16px; }}
th, td {{ text-align: left; vertical-align: top; padding: 9px 14px 9px 0; border-top: 1px solid var(--line); }}
th {{ font-weight: 600; color: var(--ink2); }}
footer {{ padding: 48px 0 96px; color: var(--ink2); font-size: 16px; border-top: 1px solid var(--line); }}
@media (max-width: 1000px) {{ .ref, .two, .lists, .facts {{ grid-template-columns: 1fr; }} .facts .wide {{ grid-column: auto; }} .choose {{ grid-template-columns: repeat(2, minmax(0, 1fr)); }} h1 {{ font-size: 44px; }} h2 {{ font-size: 36px; }} }}
</style>
</head>
<body>
<header class="top"><div class="wrap"><div class="text">
<h1>The backgrounds behind the pictures</h1>
{para(C.INTRO)}
</div></div></header>
<nav class="toc"><div class="wrap">
<a href="#part1">Part 1: why they appeal</a>
""")
for k in C.KINDS:
    w(f'<a href="#kind-{k["id"]}">{e(k["short"])}</a>')
w('<a href="#round-two">Round two\'s sun</a><a href="#do">Do and avoid</a><a href="#part2">Part 2: the options</a>')
for d in C.DIRECTIONS:
    w(f'<a href="#dir-{d["key"]}">{e(d["letter"])}</a>')
w('<a href="#choose">Side by side</a><a href="#order">My order</a><a href="#passed">Passed over</a></div></nav>')

# ---- Part 1
w(f'<section class="part" id="part1"><div class="wrap"><div class="text"><h2>Part 1. Why other companies\' backgrounds appeal</h2>{para(C.PART1_INTRO)}</div></div></section>')
n_refs = 0
for k in C.KINDS:
    w(f'<section class="kind" id="kind-{k["id"]}"><div class="wrap"><div class="text"><h3>{e(k["title"])}</h3>{para(k["what"])}<div class="appeal"><h4>What gives this kind its appeal</h4>{para(k["appeal"])}</div></div>')
    for r in k["refs"]:
        n_refs += 1
        pics = "".join(pic(refpic(p, r.get("ground", (255, 255, 255))), f"{r['company']}: {cap}") + (f'<p class="note">{e(cap)}</p>' if cap else "") for p, cap in r["pics"])
        w(f'<div class="ref"><div class="pics">{pics}</div><div><h4>{e(r["company"])}</h4><p class="note">{e(r["where"])}</p><dl>'
          f'<dt>What it is</dt><dd>{e(r["what"])}</dd><dt>How it is made</dt><dd>{e(r["made"])}</dd>'
          f'<dt>Where else, and whose it is</dt><dd>{e(r["own"])}</dd><dt>What stands on it</dt><dd>{e(r["on"])}</dd></dl>'
          f'<p class="verdict">{e(r["verdict"])}</p></div></div>')
    w("</div></section>")
w(f'<section id="round-two"><div class="wrap"><div class="text"><h3>Round two\'s sun shapes, judged the same way</h3>{para(C.R2_TEXT)}</div>'
  f'<div class="two" style="margin-top:28px">{pic("img/p-r2-signup.jpg", "Round two, sign-up panel")}{pic("img/p-r2-signin.jpg", "Round two, sign-in panel")}</div></div></section>')
w('<section id="do"><div class="wrap"><div class="text"><h3>What this tells us to do and to avoid</h3></div><div class="lists"><div><h4>Do</h4><ul>'
  + "".join(f"<li>{e(x)}</li>" for x in C.DO) + "</ul></div><div><h4>Avoid</h4><ul>" + "".join(f"<li>{e(x)}</li>" for x in C.AVOID) + "</ul></div></div></div></section>")

# ---- Part 2
w(f'<section class="part" id="part2"><div class="wrap"><div class="text"><h2>Part 2. Six backgrounds to choose from</h2>{para(C.PART2_INTRO)}</div></div></section>')
for d in C.DIRECTIONS:
    k = d["key"]
    files = weights.get(k, {})
    total = sum(files.values())
    made = f'{d["label"]} · {kb(total)} for the {len(files)} ground files ({kb(min(files.values()))} to {kb(max(files.values()))} each)'
    w(f'<div class="dir" id="dir-{k}"><div class="wrap"><div class="text"><h3>{e(d["letter"])}. {e(d["name"])}</h3><p class="made">{e(made)} · {e(d["tone"])}</p>{para(d["what"])}</div>'
      f'<div class="pages"><figure>{pic(f"img/d-{k}-signup.jpg", d["name"] + ", sign-up page")}<figcaption>The sign-up page at 1440 by 900.</figcaption></figure>'
      f'<figure>{pic(f"img/d-{k}-signin.jpg", d["name"] + ", sign-in page")}<figcaption>The sign-in page at 1440 by 900. The two notes at the top are the ones that were see-through in round two.</figcaption></figure>'
      f'<figure>{pic(f"img/d-{k}-rest.jpg", d["name"] + ", the other panels")}<figcaption>The direction carried to the other panels: the emailed code, Check your texts, One step left, and the ground the notice stands in front of.</figcaption></figure>'
      f'<figure>{pic(f"img/d-{k}-home.jpg", d["name"] + ", beside the home page")}<figcaption>The home page\'s opening and this sign-up page at the same scale.</figcaption></figure></div>'
      f'<div class="facts">'
      f'<div><h4>Role</h4><p>{e(d["role"])}</p><p class="src">{e(d["role_src"])}</p></div>'
      f'<div><h4>Composition</h4><p>{e(d["comp"])}</p><p class="src">{e(d["comp_src"])}</p></div>'
      f'<div><h4>Motif</h4><p>{e(d["motif"])}</p><p class="src">{e(d["motif_src"])}</p></div>'
      f'<div class="wide"><h4>The company whose approach it follows</h4>{para(d["follows"])}</div>'
      f'<div class="wide"><h4>How it is made</h4>{para(d["made"])}</div>'
      f'<div class="wide"><h4>Why it suits Ambaron</h4>{para(d["suits"])}</div>'
      f'<div class="wide"><h4>Where it is weaker than its reference</h4>{para(d["weaker"])}</div>'
      f'<div class="wide open"><h4>Open the pages</h4><p>' + "".join(f'<a href="mocks/{k}-{p}.html" target="_blank" rel="noopener">{e(t)}</a>' for p, t in C.PAGES) + "</p></div>"
      "</div></div></div>")

w(f'<section id="choose"><div class="wrap"><div class="text"><h3>Every direction side by side</h3>{para(C.CHOOSE_TEXT)}</div>')
for page, title in (("signup", "Sign-up"), ("signin", "Sign-in")):
    w(f'<h4 style="margin:28px 0 14px">{title} <a class="note" href="img/choose-{page}.jpg" target="_blank" rel="noopener">(open as one sheet)</a></h4><div class="choose">')
    w(f'<figure>{pic(f"img/p-r2-{page}.jpg", "Round two")}<figcaption>Round two, as it is</figcaption></figure>')
    for d in C.DIRECTIONS:
        w(f'<figure>{pic("img/p-" + d["key"] + "-" + page + ".jpg", d["name"])}<figcaption>{e(d["letter"])}. {e(d["name"])}<br><span class="note">{e(d["label"])} · {e(d["tone"])}</span></figcaption></figure>')
    w("</div>")
w("</div></section>")
w(f'<section id="order"><div class="wrap"><div class="text"><h3>My own order, and why</h3>{para(C.ORDER_INTRO)}<ol class="order">'
  + "".join(f"<li><strong>{e(t)}</strong> {e(x)}</li>" for t, x in C.ORDER) + "</ol></div></div></section>")
w(f'<section id="passed"><div class="wrap"><div class="text"><h3>Looked at and passed over</h3>{para(C.PASSED_INTRO)}<ul>'
  + "".join(f"<li>{e(x)}</li>" for x in C.PASSED) + "</ul></div></div></section>")
w(f'<footer><div class="wrap"><div class="text">{para(C.FOOT)}</div></div></footer></body></html>')
(root / "index.html").write_text("\n".join(out), encoding="utf-8")
print("index.html", (root / "index.html").stat().st_size // 1024, "KB;", n_refs, "references;", len(C.DIRECTIONS), "directions")
