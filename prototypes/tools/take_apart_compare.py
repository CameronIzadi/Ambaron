"""Put the pages that take_apart.py has read side by side: one table for each measure, a row for each site.

Usage: python take_apart_compare.py <root dir> <page name> [<page name> ...] [--out <file.md>]
  <root dir> holds <site>/<page name>/<width>/*.json as take_apart_many.py writes them.
  Several page names are read as the same kind of page (for example `signin signup`).
It prints Markdown: the frame (content width, edges, section rhythm), the type scale, the navigation, the
buttons, the cards and grids at each width, and the motion (reveals, hover, header, what drives it).
Every number is the browser's own, read from the files; nothing is estimated here.
"""
import json
import re
import statistics
import sys
from collections import Counter
from pathlib import Path


def scrub(v):
    """Strings made safe to sit in a Markdown table."""
    if isinstance(v, str):
        return v.replace("|", "\u00a6").replace("![", "[").replace("\r", " ").replace("\n", " ")
    if isinstance(v, list):
        return [scrub(x) for x in v]
    if isinstance(v, dict):
        return {k: scrub(x) for k, x in v.items()}
    return v


def load(folder, name):
    try:
        return scrub(json.loads((folder / name).read_text(encoding="utf-8")))
    except Exception:
        return None


def num(v):
    try:
        f = float(str(v).replace("px", ""))
        return str(int(round(f))) if abs(f - round(f)) < 0.05 else f"{f:.1f}"
    except (TypeError, ValueError):
        return str(v)


def hexc(text):
    def one(m):
        r, g, b = int(float(m.group(1))), int(float(m.group(2))), int(float(m.group(3)))
        a = m.group(4)
        return f"#{r:02x}{g:02x}{b:02x}" + (f"/{float(a):g}" if a is not None and float(a) < 1 else "")
    return re.sub(r"rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)", one, str(text))


def kind_for(kinds, tags, biggest=True):
    """The kind of text most used on the given tags (the largest one for headings)."""
    rows = [k for k in kinds if any(t in k["tags"] for t in tags)]
    if not rows:
        return None
    return max(rows, key=lambda k: (float(k["size"].replace("px", "")), k["chars"])) if biggest else max(rows, key=lambda k: k["chars"])


def type_cell(k):
    if not k or not float(k["size"].replace("px", "")):
        return ""
    size = float(k["size"].replace("px", ""))
    lh = k["lineHeight"]
    lhr = f"{float(lh.replace('px', '')) / size:.2f}" if lh.endswith("px") else lh
    ls = k["letterSpacing"]
    lsr = f", {float(ls.replace('px', '')) / size:+.3f}em" if ls.endswith("px") and abs(float(ls.replace("px", ""))) > 0.01 else ""
    return f"{k['family'][:18]} {num(size)}/{k['weight']}, lh {lhr}{lsr}"


def main():
    args = sys.argv[1:]
    out_file = None
    if "--out" in args:
        i = args.index("--out")
        out_file = Path(args[i + 1])
        del args[i:i + 2]
    root = Path(args[0]).resolve()
    names = args[1:]
    pages = []  # (label, folder)
    for site in sorted(p for p in root.iterdir() if p.is_dir()):
        for name in names:
            folder = site / name
            if (folder / "run.json").exists():
                pages.append((f"{site.name}/{name}" if len(names) > 1 else site.name, folder))
    L = []
    w = L.append
    w(f"# Side by side: {', '.join(names)} ({len(pages)} pages)\n")
    widths = sorted({int(d.name) for _, f in pages for d in f.iterdir() if d.is_dir() and d.name.isdigit()}, reverse=True)
    if not pages or not widths:
        sys.exit("no pages found under " + str(root) + " for " + ", ".join(names))
    blocked = []
    for label, f in pages:
        run = load(f, "run.json") or []
        for r in run:
            if r.get("blocked") or r.get("error"):
                blocked.append(f"{label} at {r['width']}: {(r.get('blocked') or r.get('error'))[:110]}")
    if blocked:
        w("Not read:\n")
        for b in blocked:
            w(f"- {b}")
        w("")

    w("## Built with\n")
    w("| site | marks in the page | motion libraries named in scripts | fonts loaded |\n|---|---|---|---|")
    for label, f in pages:
        s = load(f / str(widths[0]), "scripts.json")
        t = load(f / str(widths[0]), "type.json")
        if not s or not t:
            continue
        fam = sorted({x["family"] for x in t["fonts"]["loaded"]})
        w(f"| {label} | {', '.join(s['marks'])} | {', '.join(s['librariesNamedInScripts'])} | {', '.join(fam)[:90]} |")

    w("\n## The frame: content width, edges and section rhythm\n")
    w("Content width is the commonest width of the inner container across the page's sections, with the distance from the window's left edge. Section padding is the median over sections taller than 200 px that carry 16 px or more of their own; `on inner blocks` means the sections carry none and an inner block does.\n")
    w("| site | " + " | ".join(f"content at {x}" for x in widths) + " | " + " | ".join(f"section padding at {x}" for x in widths) + " | " + " | ".join(f"page height at {x}" for x in widths) + " |\n|---|" + "---|" * (3 * len(widths)))
    for label, f in pages:
        cells, pads, heights = [], [], []
        for x in widths:
            o = load(f / str(x), "outline.json")
            if not o:
                cells.append(""); pads.append(""); heights.append(""); continue
            cw = Counter((round(s["content"]["w"]), round(s["content"]["x"])) for s in o["sections"] if s.get("content") and s["h"] > 200)
            cells.append(f"{cw.most_common(1)[0][0][0]} ({cw.most_common(1)[0][0][1]})" if cw else "full")
            pt = [float(s["padTop"].replace("px", "")) for s in o["sections"] if float(s["padTop"].replace("px", "")) >= 16 and s["h"] > 200]
            pb = [float(s["padBottom"].replace("px", "")) for s in o["sections"] if float(s["padBottom"].replace("px", "")) >= 16 and s["h"] > 200]
            pads.append(f"{num(statistics.median(pt))} / {num(statistics.median(pb))}" if pt and pb else "on inner blocks")
            heights.append(f"{num(o['page']['h'])} in {len(o['sections'])}")
        w(f"| {label} | " + " | ".join(cells + pads + heights) + " |")

    for x in (widths[0], widths[-1]):
        w(f"\n## Type at {x}\n")
        w("Family, size / weight, line height as a ratio, letter spacing in em.\n")
        w("| site | h1 | h2 | body (the most text) | smallest in use |\n|---|---|---|---|---|")
        for label, f in pages:
            t = load(f / str(x), "type.json")
            if not t:
                continue
            kinds = t["kinds"]
            body = max((k for k in kinds if k["chars"] > 0 and not any(h in k["tags"] for h in ("h1", "h2", "h3"))), key=lambda k: k["chars"], default=None)
            small = min((k for k in kinds if k["chars"] > 60), key=lambda k: float(k["size"].replace("px", "")), default=None)
            w(f"| {label} | {type_cell(kind_for(kinds, ['h1']))} | {type_cell(kind_for(kinds, ['h2']))} | {type_cell(body)} | {type_cell(small)} |")

    w(f"\n## Navigation at {widths[0]}\n")
    w("| site | bar | at the top | after 840 px | links in the bar | call to action |\n|---|---|---|---|---|---|")
    for label, f in pages:
        c = load(f / str(widths[0]), "controls.json")
        m = load(f / str(widths[0]), "motion.json")
        if not c or not c.get("nav") or not m:
            continue
        nav = c["nav"]
        hd = m["scroll"]["header"]
        top, later = hd.get("top") or {}, hd.get("after 840 px") or {}
        look = lambda h: f"{hexc(h.get('bg'))}, blur {'yes' if h.get('backdrop') not in (None, 'none') else 'no'}, {num(h.get('h'))} tall" + (f", moved {h.get('transform')[:30]}" if h.get("transform") not in (None, "none") else "") if h else "none found"
        cta = [i for i in nav["items"] if i.get("bg") and i["w"] < 260]
        ctas = "; ".join(f"\"{i['text'][:18]}\" {num(i['w'])}x{num(i['h'])} r {i.get('radius', '0')} {hexc(i['bg'])}" for i in cta[-2:])
        texts = [i for i in nav["items"] if not i.get("bg") and i["text"]]
        w(f"| {label} | {nav.get('position')} {num(nav['w'])}x{num(nav['h'])} | {look(top)} | {look(later)} | {len(texts)} ({', '.join(i['text'][:12] for i in texts[:7])}) {num(texts[0]['size']) if texts else ''}px | {ctas} |")

    w(f"\n## Buttons and fields at {widths[0]}\n")
    w("The first filled button on the page below the bar, and the first field.\n")
    w("| site | button | field |\n|---|---|---|")
    for label, f in pages:
        c = load(f / str(widths[0]), "controls.json")
        if not c:
            continue
        b = next((b for b in c["buttons"] if b.get("bg") and b["y"] > 60 and 28 <= b["h"] <= 80 and b["w"] < 420), None)
        fl = next((x for x in c["fields"] if x["h"] >= 28), None)
        bc = f"\"{b['text'][:20]}\" {num(b['w'])}x{num(b['h'])}, r {b.get('radius', '0')}, pad {b.get('pad', '')}, {num(b['size'])}/{b['weight']}, {hexc(b['bg'])[:30]} on {hexc(b['color'])}" if b else ""
        fc = f"{fl['type']} {num(fl['w'])}x{num(fl['h'])}, r {fl.get('radius', '0')}, {num(fl['size'])}px, border {hexc(fl.get('border', 'none'))[:28]}, {hexc(fl.get('bg', 'clear'))[:24]}" if fl else ""
        w(f"| {label} | {bc} | {fc} |")

    w("\n## Grids of cards: how many in a row at each width\n")
    w("Each row is one container with three or more like items, followed across the widths by its address. Items in a row, item width, gap; then the first item's corner radius, ground, border and padding.\n")
    w("| site | section | " + " | ".join(f"at {x}" for x in widths) + " | the item |\n|---|---|" + "---|" * (len(widths) + 1))
    for label, f in pages:
        lay = {x: load(f / str(x), "layout.json") or [] for x in widths}
        o = load(f / str(widths[0]), "outline.json") or {"sections": []}
        names_ = {s["i"]: (s["headings"][0]["text"] if s["headings"] else s["text"])[:36] for s in o["sections"]}
        shown = 0
        for c in lay[widths[0]]:
            p = c["placed"]
            if not c.get("major") or c["children"] < 3 or p["perRow"] < 2 or shown >= 7:
                continue
            ws = p["widths"]
            if max(ws) - min(ws) > 0.25 * max(ws) and p["perRow"] < 3:
                continue
            cells = []
            for x in widths:
                oc = next((y for y in lay[x] if y["el"] == c["el"]), None)
                if not oc:
                    cells.append("hidden or stacked another way")
                    continue
                q = oc["placed"]
                cells.append(f"{q['perRow']} x {num(statistics.median(q['widths']))}, gap {num(q['gapsX'][0]) if q['gapsX'] else '-'}" + (f" / {num(q['gapsY'][0])} down" if q["gapsY"] else ""))
            it = c["items"][0]
            item = ", ".join(f"{k} {hexc(it[k])[:34]}" for k in ("radius", "bg", "border", "pad") if it.get(k)) + f", {num(it['h'])} tall"
            w(f"| {label} | {names_.get(c['section'], '')} | " + " | ".join(cells) + f" | {item} |")
            shown += 1

    w(f"\n## Motion at {widths[0]}\n")
    w("### What reveals content as the page scrolls\n")
    w("The commonest transitions and animations that started during the walk down, with the place in the window where the element's top was when they began (1.00 is the bottom edge).\n")
    w("| site | how | property | duration | delay | easing | elements | began at |\n|---|---|---|---|---|---|---|---|")
    for label, f in pages:
        m = load(f / str(widths[0]), "motion.json")
        if not m:
            continue
        groups = {}
        for t in m["ran"]["transitions"]:
            if t["phase"] == "walk" and t["prop"] in ("opacity", "transform", "translate", "filter", "clip-path", "scale"):
                g = groups.setdefault(("transition", t["prop"], t["dur"], t["delay"], t["ease"]), []); g.append(t["top"])
        for a in m["ran"]["animations"]:
            if a["phase"] == "walk" and a["iter"] != "infinite":
                g = groups.setdefault(("@keyframes " + a["name"][:24], "", a["dur"], a["delay"], a["ease"]), []); g.append(a["top"])
        wr = [(x["el"], p, r) for x in m["script"]["inlineWrites"] for p, r in x["props"].items() if r["phases"].get("walk", 0) >= 3 and p in ("opacity", "transform", "translate", "filter", "clipPath", "cssText", "scale")]
        rows = sorted(groups.items(), key=lambda kv: -len(kv[1]))[:3]
        for (how, prop, dur, delay, ease), tops in rows:
            w(f"| {label} | {how} | {prop} | {dur} | {delay} | {ease[:44]} | {len(tops)} | {statistics.median(tops):.2f} |")
        if wr:
            froms = Counter(re.sub(r":\d+:\d+$", "", r["from"]).rsplit("/", 1)[-1][:40] for _, _, r in wr)
            w(f"| {label} | script writes inline styles | {', '.join(sorted({p for _, p, _ in wr}))} | per frame | | | {len({e for e, _, _ in wr})} | by `{froms.most_common(1)[0][0]}` |")
        if not rows and not wr:
            w(f"| {label} | nothing started while scrolling | | | | | | |")

    w("\n### Hover on the first filled button, and what the wheel met\n")
    w("| site | button hover | wheel: asked / moved / turns with no movement | sticky or fixed parts | repeating animations | rules for reduced motion |\n|---|---|---|---|---|---|")
    for label, f in pages:
        m = load(f / str(widths[0]), "motion.json")
        if not m:
            continue
        hv = next((h for h in m["hover"] if h["kind"] in ("button", "nav") and any(c["prop"] == "backgroundColor" for c in h.get("changes") or [])), None)
        ts = [t for t in m["ran"]["transitions"] if hv and t["phase"] == f"hover:{hv['i']}"]
        hov = ("; ".join(f"{c['prop']} {hexc(c['from'])[:18]} -> {hexc(c['to'])[:18]}" for c in hv["changes"][:3]) + (" in " + ", ".join(sorted({f"{t['dur']} {t['ease'][:30]}" for t in ts}))[:70] if ts else " at once")) if hv else ""
        wk = m["scroll"]["walk"] or {}
        steps = m["scroll"]["steps"]
        stuck = sum(1 for a, b in zip(steps, steps[1:]) if a[1] == b[1])
        st = sum(1 for s in m["computed"]["sticky"] if s["position"] == "sticky"), sum(1 for s in m["computed"]["sticky"] if s["position"] == "fixed")
        rep = Counter(a["name"][:22] for a in m["computed"]["animations"] if a["iterations"] == "infinite" and a["visible"])
        w(f"| {label} | {hov} | {wk.get('asked')} / {wk.get('moved')} / {stuck} | {st[0]} sticky, {st[1]} fixed | {', '.join(f'{k} x{v}' for k, v in rep.most_common(4))} | {m['declared']['reducedMotionRules']} |")

    w("\n### Videos and other moving media\n")
    w("| site | videos (autoplaying) | canvases | Lottie | large images | commonest image shapes |\n|---|---|---|---|---|---|")
    for label, f in pages:
        md = load(f / str(widths[0]), "media.json")
        if not md:
            continue
        shapes = Counter(round(i["ratio"], 1) for i in md["images"])
        w(f"| {label} | {len(md['videos'])} ({sum(1 for v in md['videos'] if v['autoplay'])}) | {len(md['canvases'])} | {len(md['lottie'])} | {len(md['images'])} | {', '.join(f'{k} x{v}' for k, v in shapes.most_common(3))} |")

    text = "\n".join(L) + "\n"
    if out_file:
        out_file.write_text(text, encoding="utf-8")
        print("written:", out_file)
    else:
        sys.stdout.reconfigure(encoding="utf-8")
        print(text)


if __name__ == "__main__":
    main()
