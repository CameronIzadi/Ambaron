"""Take a live public page apart into files a person and a model can read.

For each width it opens the page as a visitor would, walks it from top to bottom, and writes:
  outline.json   the page's sections in order: box, ground, padding, content width, headings
  layout.json    every grid and flex container: the tracks, gaps and sizes the browser computed, each
                 item's box, and for the main ones the rules the page wrote for them (with breakpoints)
  type.json      each kind of text: family, size, weight, line height, letter spacing, where it is used
  motion.json    declared (keyframes, transitions, animation rules, hover rules, scroll rules, easing
                 and duration tokens), computed (what is set on the elements that exist), ran (every
                 transition and animation that started, on load, while scrolling and on hover, with the
                 place in the window where it began), script (animations made with Element.animate,
                 inline styles written by script, observers, scroll and pointer listeners, with the
                 file, line and column that did it), and how the page answered the wheel
  scripts.json   the libraries found, every script with what it holds and what motion it started, and
                 the source around each call that started a motion
  media.json     videos, large images, canvases, frames
  controls.json  navigation, footer, forms, fields and buttons (read only, never filled in)
  text.txt       the page's visible words
  page.jpg, top.jpg, load-sheet.jpg, walk-sheet.jpg (frames cut with ffmpeg from a recording)
and beside the widths one reading.md that puts the three widths side by side.

It only reads. It never types, submits or signs in. It clicks one thing: a button that declines a consent
banner, and at phone width the button that opens the navigation menu. A page that answers with a bot
check is written down as blocked and left alone.

Usage:
  python take_apart.py <out dir> <url> [--widths 1440,1024,390] [--no-hover] [--no-video] [--plain]
  The hover pass and the kept recording are made at the first width given.
  --plain   leave the page's functions unwrapped (for a page that minds the instruments); the script
            section is then empty
A file: address, localhost or 127.0.0.1 is treated as our own page: every other host is refused before
the first request.
"""
import argparse
import ipaddress
import json
import re
import statistics
import subprocess
import sys
import time
from datetime import date
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
PAGE_JS = (HERE / "take_apart.js").read_text(encoding="utf-8")
HEIGHTS = {1440: 900, 1366: 650, 1280: 800, 1024: 768, 768: 1024, 430: 932, 390: 844, 360: 780, 320: 640}
DECLINE = ["Deny Non-Essential", "Decline optional", "Reject all", "Reject All", "Reject non-essential", "Reject optional", "Decline", "Decline all",
           "Reject", "Only necessary", "Necessary only", "Deny", "Deny all", "Refuse all", "Essential only", "Use necessary cookies only", "Do not accept"]
BLOCKED = re.compile(r"just a moment|verify you are human|verifying you are human|security verification|checking your browser|attention required|are you a robot|access denied|unusual traffic|press and hold|enable javascript and cookies to continue|captcha", re.I)
REFUSED = (401, 403, 407, 429, 451, 503)
CONSENT_JS = r"""(labels) => {
  for (const b of document.querySelectorAll('button')) {
    const name = (b.innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    if (!labels.includes(name) || b.type === 'submit' || b.form || b.closest('form, a[href], [download]')) continue;
    let box = b;
    for (let i = 0; i < 7 && box.parentElement; i++) {
      box = box.parentElement;
      const t = box.innerText || '';
      if (/cookie|consent|privacy|tracking/i.test(t) && t.length < 2500) {
        const r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
        if (r.width > 8 && hit && (hit === b || b.contains(hit))) return {x, y, name};
        break;
      }
    }
  }
  return null;
}"""
MENU_JS = r"""() => {
  const b = [...document.querySelectorAll('header button, nav button, [role=banner] button')].filter(e => {
    const r = e.getBoundingClientRect();
    return r.width > 16 && r.top < 110 && r.top >= 0 && e.type !== 'submit' && !e.form && !e.closest('form, a[href]') && getComputedStyle(e).visibility !== 'hidden';
  }).find(e => {
    const says = (e.getAttribute('aria-label') || '') + ' ' + (e.innerText || '');
    if (/\b(menu|navigation)\b/i.test(says)) return true;
    return e.getAttribute('aria-expanded') === 'false' && !/(cart|bag|checkout|buy|sign|log|search|account|language|download|subscribe)/i.test(says);
  });
  if (!b) return null;
  const r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
  if (!hit || !(hit === b || b.contains(hit))) return null;
  return {x, y, label: b.getAttribute('aria-label') || b.innerText.slice(0, 30), w: r.width, h: r.height};
}"""
STRIP = """() => { let n = 0; for (const el of document.querySelectorAll('body *')) { const cs = getComputedStyle(el);
  if ((cs.position === 'fixed' || cs.position === 'sticky') && /cookie|we value your privacy|consent/i.test(el.innerText || '') && el.offsetHeight < innerHeight * 0.75 && el.offsetHeight > 30 && !el.querySelector('nav, header') && !el.matches('nav, header')) { el.remove(); n++; } } return n; }"""
# Words that name a motion library or a way of driving motion, looked for in each script's text.
MARKERS = {
    "gsap": r"gsap\.|GreenSock|_gsScope", "ScrollTrigger": r"ScrollTrigger", "ScrollSmoother": r"ScrollSmoother", "SplitText": r"SplitText",
    "framer-motion / motion": r"framer-motion|motion-dom|MotionValue|whileInView", "lenis": r"new Lenis\(|lenis-smooth|lenis-stopped", "locomotive": r"locomotive-scroll|LocomotiveScroll",
    "lottie": r"lottie-web|bodymovin|dotlottie", "rive": r"@rive-app|rive\.wasm|RiveFile", "three.js": r"THREE\.|three\.module|WebGLRenderer", "webgl": r"getContext\(\"webgl|getContext\('webgl",
    "swiper": r"swiper-wrapper|new Swiper", "embla": r"embla-carousel|EmblaCarousel", "splide": r"new Splide|splide__", "keen-slider": r"keen-slider", "aos": r"data-aos", "anime.js": r"animejs|anime\.timeline",
    "Webflow interactions": r"Webflow\.require\([\"']ix[23]", "barba / swup": r"barba\.init|new Swup|data-swup", "view transitions": r"startViewTransition",
    "IntersectionObserver": r"IntersectionObserver", "requestAnimationFrame": r"requestAnimationFrame", "Element.animate": r"\.animate\(", "ScrollTimeline": r"new ScrollTimeline|new ViewTimeline",
    "matchMedia reduced motion": r"prefers-reduced-motion",
}


def hexc(text):
    """rgb(…) written as #rrggbb, so that lines stay short."""
    def one(m):
        r, g, b = int(float(m.group(1))), int(float(m.group(2))), int(float(m.group(3)))
        a = m.group(4)
        return f"#{r:02x}{g:02x}{b:02x}" + (f"/{float(a):g}" if a is not None and float(a) < 1 else "")
    return pill(re.sub(r"rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)", one, str(text)))


def pill(text):
    """A corner radius the browser reports as a huge number is a pill."""
    return re.sub(r"\d\.\d+e\+\d+px|\d{4,}px", "pill", str(text))


def n(v):
    """A number without a needless .0"""
    try:
        f = float(str(v).replace("px", ""))
        return str(int(round(f))) if abs(f - round(f)) < 0.05 else f"{f:.1f}"
    except ValueError:
        return str(v)


def short(addr):
    """file.js:line:col from a full script address."""
    m = re.match(r"(.*?):(\d+):(\d+)$", addr or "")
    if not m:
        return addr or ""
    return f"{urlparse(m.group(1)).path.rsplit('/', 1)[-1][:46] or '(the page itself)'}:{m.group(2)}:{m.group(3)}"


def is_own(url):
    """True only for a file on this machine or a loopback address, read strictly: an address with a
    backslash or an @ in it, a file: address that names a host, and a name that merely starts with
    localhost are all somebody else's."""
    if "\\" in url or "@" in url:
        return False
    u = urlparse(url)
    if u.scheme == "file":
        return u.netloc in ("", "localhost")
    if u.scheme not in ("http", "https") or not u.hostname:
        return False
    if u.hostname == "localhost":
        return True
    try:
        return ipaddress.ip_address(u.hostname).is_loopback
    except ValueError:
        return False


def sheet(video, out, start, seconds, frames, cols, tile_w):
    """Cut `frames` frames from `seconds` of the recording, beginning at `start`, into one picture."""
    if seconds <= 0:
        return
    fps = max(0.2, frames / seconds)
    rows = -(-frames // cols)
    cmd = ["ffmpeg", "-loglevel", "error", "-y", "-ss", f"{start:.2f}", "-t", f"{seconds:.2f}", "-i", str(video),
           "-vf", f"fps={fps:.3f},scale={tile_w}:-1,tile={cols}x{rows}:padding=4:color=0x666666", "-frames:v", "1", "-q:v", "4", str(out)]
    try:
        subprocess.run(cmd, check=True, timeout=180)
    except Exception as e:  # the pictures are a help, never a reason to lose the measurements
        print("   sheet not made:", type(e).__name__, str(e)[:100])


def take(pw, url, out, width, opts, shared):
    height = HEIGHTS.get(width, 900)
    phone = width < 700
    out.mkdir(parents=True, exist_ok=True)
    for stale in ("outline.json", "layout.json", "type.json", "motion.json", "scripts.json", "media.json", "controls.json", "text.txt", "blocked.txt", "blocked.jpg", "top.jpg", "page.jpg", "menu.jpg", "load-sheet.jpg", "walk-sheet.jpg"):
        (out / stale).unlink(missing_ok=True)
    own = is_own(url)
    # The browser says what it is: no borrowed name and nothing that hides the mark of an automated
    # browser. A site that refuses such a reader is written down as blocked and left alone.
    launch = {}
    if own:
        # Our own page: nothing leaves this machine. Three locks, since a route sees only the first
        # address of a redirect and not a socket: no name but this machine's resolves, every other
        # address is sent to a proxy port where nothing listens, and the route refuses what is left.
        launch = dict(args=["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--dns-prefetch-disable"],
                      proxy={"server": "http://127.0.0.1:9", "bypass": "localhost,127.0.0.1,[::1]"})
    browser = pw.chromium.launch(**launch)
    ctx_args = dict(viewport={"width": width, "height": height}, locale="en-US", accept_downloads=False)
    if own:
        ctx_args.update(service_workers="block")
    if phone:
        ctx_args.update(is_mobile=True, has_touch=True, device_scale_factor=1)
    if not opts.no_video:
        ctx_args.update(record_video_dir=str(out), record_video_size={"width": width, "height": height})
    ctx = browser.new_context(**ctx_args)
    if own:
        ctx.route("**/*", lambda route: route.continue_() if is_own(route.request.url) or route.request.url.startswith(("data:", "blob:", "about:")) else route.abort())
    ctx.add_init_script(("window.__taPlain = true;\n" if opts.plain else "") + PAGE_JS)
    page = ctx.new_page()
    t_open = time.time()
    responses = []
    page.on("response", lambda r: responses.append(r))
    result = {"url": url, "width": width, "height": height, "read": date.today().isoformat(), "status": None, "blocked": None}
    running, steps, header = {}, [], {}

    def add_running():
        try:
            for a in page.evaluate("window.__ta ? window.__ta.running() : []"):
                key = "|".join(str(a.get(k)) for k in ("kind", "name", "el", "dur", "delay"))
                running.setdefault(key, a)
        except Exception:
            pass

    def phase(name):
        try:
            page.evaluate("(p) => { if (window.__ta) window.__ta.phase = p; }", name)
        except Exception:
            pass

    try:
        resp = page.goto(url, wait_until="domcontentloaded", timeout=60000)
        result["status"] = resp.status if resp else None
        result["finalUrl"] = page.url
        page.wait_for_timeout(350); add_running()
        try:
            page.wait_for_load_state("load", timeout=12000)
        except Exception:
            pass
        page.wait_for_timeout(1200); add_running()
        page.wait_for_timeout(2200); add_running()
        t_loaded = time.time() - t_open
        title, words = page.evaluate("[document.title, (document.body ? document.body.innerText : '').slice(0, 2500)]")
        if (result["status"] or 200) in REFUSED or BLOCKED.search(title) or (BLOCKED.search(words) and len(words) < 2400):
            result["blocked"] = f"status {result['status']}; the page says: {(title + ' ' + words)[:200]!r}"
            (out / "blocked.txt").write_text(result["blocked"] + "\n", encoding="utf-8")
            try:
                page.screenshot(path=str(out / "blocked.jpg"), type="jpeg", quality=60)
            except Exception:
                pass
            return result
        # The one click on a page at any width: a plain button, outside any form and any link, inside
        # a block that speaks of cookies or consent, whose whole name is one of the decline labels,
        # and only when the click lands on that button.
        try:
            pt = page.evaluate(CONSENT_JS, DECLINE)
            if pt:
                page.mouse.click(pt["x"], pt["y"]); page.wait_for_timeout(600); result["consent"] = f"declined with the button {pt['name']!r}"
        except Exception:
            pass
        removed = page.evaluate(STRIP)
        if removed and "consent" not in result:
            result["consent"] = "a cookie notice was taken out of the view without answering it"
        page.screenshot(path=str(out / "top.jpg"), type="jpeg", quality=72)
        header["top"] = page.evaluate("window.__ta.header()")

        # the walk: wheel down the page as a visitor does, noting how far each turn of the wheel moved it
        phase("walk")
        page.evaluate("window.__ta.mutOn = true")
        t_walk = time.time() - t_open
        page.mouse.move(width / 2, height / 2)
        step, asked, still, last = (140 if not phone else 160), 0, 0, -1
        y_start = page.evaluate("Math.round(scrollY)")
        steps.append([0, y_start])
        for i in range(520):
            if phone:
                page.evaluate("(d) => scrollBy({top: d, behavior: 'instant'})", step)
            else:
                page.mouse.wheel(0, step)
            asked += step
            page.wait_for_timeout(110)
            y, total = page.evaluate("[Math.round(scrollY), document.documentElement.scrollHeight]")
            steps.append([asked, y])
            if i % 6 == 0:
                add_running()
            if "after 840 px" not in header and asked >= 840:
                header["after 840 px"] = page.evaluate("window.__ta.header()")
            still = still + 1 if y == last else 0
            last = y
            if y + height >= total - 2 or still >= 14 or y > 40000:
                break
        page.wait_for_timeout(500); add_running()
        header["at the end"] = page.evaluate("window.__ta.header()")
        result["walk"] = {"asked": asked, "moved": last - y_start, "endedAt": last, "pageHeight": page.evaluate("document.documentElement.scrollHeight"), "steps": len(steps)}
        # a short way back up: headers that hide on the way down often return on the way up
        phase("walk-up")
        for _ in range(4):
            page.evaluate("scrollBy({top: -160, behavior: 'instant'})") if phone else page.mouse.wheel(0, -160)
            page.wait_for_timeout(110)
        page.wait_for_timeout(350)
        header["after scrolling back up 640 px"] = page.evaluate("window.__ta.header()")
        t_walk_end = time.time() - t_open
        page.evaluate("window.__ta.mutOn = false; scrollTo({top: 0, behavior: 'instant'})")
        page.wait_for_timeout(900)
        phase("rest")
        page.evaluate(STRIP)

        # style sheets the page cannot read itself (another host) are read from their text
        css_text, js_text = {}, {}
        if width == shared.get("first"):
            held = 0
            for r in responses:
                try:
                    kind = r.request.resource_type
                    if kind not in ("stylesheet", "script") or r.status != 200:
                        continue
                    if int(r.headers.get("content-length") or 0) > 12_000_000 or held > 150_000_000:
                        continue
                    body = r.body()
                    if len(body) < 12_000_000:
                        held += len(body)
                        (css_text if kind == "stylesheet" else js_text)[r.url] = body.decode("utf-8", "ignore")
                        shared.setdefault("bytes", {})[r.url] = len(body)
                except Exception:
                    pass
            shared["css"], shared["js"] = css_text, js_text
        css_text, js_text = shared.get("css", {}), shared.get("js", {})
        unreadable = page.evaluate("window.__ta.unreadableSheets()")
        extra = [{"url": u, "text": css_text[u]} for u in unreadable if u in css_text]
        data = page.evaluate("(a) => window.__ta.extract(a)", {"extraCss": extra})
        try:
            page.screenshot(path=str(out / "page.jpg"), type="jpeg", quality=62, full_page=True)
        except Exception as e:
            print("   full-page picture not made:", str(e)[:100])

        hover, menus, menu = [], [], None
        if not phone and not opts.no_hover and width == shared.get("first"):
            try:
                targets = page.evaluate("window.__ta.hoverTargets()")
                for tg in targets:
                    phase(f"hover:{tg['i']}")
                    pt = page.evaluate("(i) => window.__ta.hoverPoint(i)", tg["i"])
                    page.mouse.move(pt["x"], pt["y"], steps=4)
                    page.wait_for_timeout(520)
                    tg["changes"] = page.evaluate("(i) => window.__ta.hoverDiff(i)", tg["i"])
                    if tg["kind"] == "nav" and len(menus) < 4:
                        opened = page.evaluate("""() => [...document.querySelectorAll('body *')].filter(e => { const s = getComputedStyle(e), r = e.getBoundingClientRect(); return (s.position === 'absolute' || s.position === 'fixed') && s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0.5 && r.top > 30 && r.top < 200 && r.height > 140 && r.width > 220 && e.querySelectorAll('a').length >= 3; }).slice(0, 1).map(e => { const s = getComputedStyle(e), r = e.getBoundingClientRect(); return {el: window.__ta.P(e), x: r.left, y: r.top, w: r.width, h: r.height, bg: s.backgroundColor, radius: s.borderRadius, shadow: s.boxShadow.slice(0, 160), border: s.border, pad: s.padding, links: e.querySelectorAll('a').length, text: e.innerText.replace(/\\s+/g, ' ').slice(0, 300)}; })""")
                        if opened:
                            opened[0]["under"] = tg["text"]
                            page.screenshot(path=str(out / f"nav-menu-{len(menus) + 1}.jpg"), type="jpeg", quality=70, clip={"x": 0, "y": 0, "width": width, "height": min(height, 760)})
                            menus.append(opened[0])
                    hover.append(tg)
                    page.mouse.move(2, height - 2)
                    page.wait_for_timeout(160)
                page.evaluate("scrollTo({top: 0, behavior: 'instant'})")
            except Exception as e:
                print("   hover pass stopped:", str(e)[:120])
        if phone:
            try:
                phase("menu")
                pt = page.evaluate(MENU_JS)
                if pt:
                    page.touchscreen.tap(pt["x"], pt["y"])
                    page.wait_for_timeout(900)
                    page.screenshot(path=str(out / "menu.jpg"), type="jpeg", quality=70)
                    menu = page.evaluate("""() => { const c = [...document.querySelectorAll('body *')].filter(e => { const s = getComputedStyle(e), r = e.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && r.width >= innerWidth * 0.7 && r.height >= innerHeight * 0.35 && r.top < 140 && e.querySelectorAll('a').length >= 3 && !e.querySelector('main, h1') && (s.position === 'fixed' || s.position === 'absolute' || e.closest('header, nav')); }).pop(); if (!c) return null; const s = getComputedStyle(c), r = c.getBoundingClientRect(); return {el: window.__ta.P(c), x: r.left, y: r.top, w: r.width, h: r.height, position: s.position, bg: s.backgroundColor, backdrop: s.backdropFilter, pad: s.padding, items: [...c.querySelectorAll('a, button')].filter(a => a.getBoundingClientRect().height > 0).slice(0, 30).map(a => { const q = getComputedStyle(a), b = a.getBoundingClientRect(); return {text: a.innerText.replace(/\\s+/g, ' ').trim().slice(0, 40), size: q.fontSize, weight: q.fontWeight, h: Math.round(b.height), w: Math.round(b.width), y: Math.round(b.top)}; })}; }""")
                    if menu:
                        menu["button"] = pt
            except Exception as e:
                print("   menu pass stopped:", str(e)[:120])
        dump = page.evaluate("window.__ta.dump()")
    finally:
        video = page.video
        ctx.close()
        browser.close()

    # ---- which script did what
    drives = {}

    def drive(addr, what, k=1):
        m = re.match(r"(.*?):(\d+):(\d+)$", addr or "")
        u = m.group(1) if m else (addr or "inline")
        drives.setdefault(u, {}).setdefault(what, 0)
        drives[u][what] += k

    sites = {}
    for a in dump["animate"]:
        drive(a["from"], "Element.animate"); sites.setdefault(a["from"], set()).add("Element.animate")
    for o in dump["io"]:
        drive(o["from"], "IntersectionObserver"); sites.setdefault(o["from"], set()).add("IntersectionObserver")
    for w in dump["writes"]:
        for prop, r in w["props"].items():
            drive(r["from"], "inline style writes", r["n"])
            if r["phases"].get("walk") or r["phases"].get("load", 0) > 3:
                sites.setdefault(r["from"], set()).add(f"writes {prop}")
    for l in dump["listeners"]:
        drive(l["from"], f"{l['type']} listeners", l["n"])
        if l["type"] in ("scroll", "wheel", "mousemove", "pointermove"):
            sites.setdefault(l["from"], set()).add(f"{l['type']} listener")
    for addr, k in dump["raf"].items():
        drive(addr, "requestAnimationFrame", k)
    call_sites = []
    for addr, uses in sorted(sites.items(), key=lambda kv: -len(kv[1]))[:40]:
        m = re.match(r"(.*?):(\d+):(\d+)$", addr)
        snippet = None
        if m and m.group(1) in js_text:
            lines = js_text[m.group(1)].split("\n")
            ln, col = int(m.group(2)) - 1, int(m.group(3)) - 1
            if 0 <= ln < len(lines):
                line = lines[ln]
                snippet = line[max(0, col - 260): col + 460] if len(line) > 800 else "\n".join(lines[max(0, ln - 6): ln + 8])[:1400]
        call_sites.append({"from": addr, "used for": sorted(uses), "source": snippet})
    script_list = []
    for u, text in js_text.items():
        found = {name: sum(1 for _ in re.finditer(rx, text)) for name, rx in MARKERS.items()}
        script_list.append({"url": u, "bytes": shared.get("bytes", {}).get(u, len(text)), "holds": {k: v for k, v in found.items() if v}, "drives": drives.get(u)})
    libraries = sorted({k for s in script_list for k in s["holds"] if k not in ("IntersectionObserver", "requestAnimationFrame", "Element.animate", "matchMedia reduced motion")})
    if width == shared.get("first"):
        shared["scripts"], shared["libraries"] = script_list, libraries
    scripts = {"marks": {k: v for k, v in data["marks"].items() if v}, "generator": data.get("generator"), "librariesNamedInScripts": shared.get("libraries", libraries),
               "drives": {u: d for u, d in sorted(drives.items(), key=lambda kv: -sum(kv[1].values()))}, "callSites": call_sites,
               "scripts": sorted(shared.get("scripts", script_list), key=lambda s: -s["bytes"]), "tags": data["scripts"]}

    motion = data["motion"]
    motion["ran"] = {"transitions": dump["transitions"], "animations": dump["animations"], "alive": list(running.values())}
    motion["script"] = {"elementAnimate": dump["animate"], "observers": dump["io"], "listeners": dump["listeners"], "inlineWrites": dump["writes"],
                        "classChanges": dump["classChanges"], "requestAnimationFrame": {"calls": dump["rafCalls"], "from": dump["raf"]}}
    motion["scroll"] = {"walk": result.get("walk"), "steps": steps, "header": header}
    motion["hover"] = hover

    def put(name, value):
        (out / name).write_text(json.dumps(value, indent=1, ensure_ascii=False), encoding="utf-8")

    put("outline.json", {"url": data["url"], "title": data["title"], "viewport": data["viewport"], "page": data["page"], "elements": data["elements"], "sections": data["outline"]})
    put("layout.json", data["containers"])
    put("type.json", {"kinds": data["type"], "fonts": data["fonts"]})
    put("motion.json", motion)
    put("scripts.json", scripts)
    put("media.json", data["media"])
    put("controls.json", {"nav": data["nav"], "navMenus": menus, "phoneMenu": menu, "footer": data["footer"], **data["controls"]})
    (out / "text.txt").write_text(data["text"], encoding="utf-8")

    if video and not opts.no_video:
        try:
            src = Path(video.path())
            dst = out / "walk.webm"
            if dst.exists():
                dst.unlink()
            src.rename(dst)
            tile = 200 if phone else 360
            sheet(dst, out / "load-sheet.jpg", 0.0, min(t_loaded + 0.5, 6.0), 32, 8, tile)  # the first seconds, 8 a row
            sheet(dst, out / "walk-sheet.jpg", t_walk, max(1.0, t_walk_end - t_walk), 60, 6 if not phone else 10, tile)
            if width != shared.get("first"):
                dst.unlink()  # one recording a page is kept, at the first width
        except Exception as e:
            print("   recording not kept:", str(e)[:120])
    result.update(title=data["title"], pageHeight=data["page"]["h"], sections=len(data["outline"]), containers=len(data["containers"]))
    result["_data"], result["_scripts"], result["_menus"], result["_menu"] = data, scripts, menus, menu
    return result


# ---- the reading: one page of text that puts the widths side by side ----------------------------------

def scrub(v):
    """A copy with every string made safe to sit in a Markdown table: no cell breaks, no picture marks."""
    if isinstance(v, str):
        return v.replace("|", "\u00a6").replace("![", "[").replace("\r", " ").replace("\n", " ")
    if isinstance(v, list):
        return [scrub(x) for x in v]
    if isinstance(v, dict):
        return {k: scrub(x) for k, x in v.items()}
    return v


def reading(url, results, widths):
    results = [{k: (scrub(v) if k.startswith("_") or k in ("blocked", "error", "title", "consent") else v) for k, v in r.items()} for r in results]
    ok = [r for r in results if not r.get("blocked") and r.get("_data")]
    L = []
    w = L.append
    if not ok:
        w(f"# {url}\n\nRead {date.today().isoformat()}. Not taken apart:")
        for r in results:
            w(f"- at {r['width']}: {r.get('blocked') or r.get('error')}")
        return "\n".join(L) + "\n"
    first = ok[0]
    d0 = first["_data"]
    w(f"# {d0['title']}\n")
    w(f"{url}" + (f" (arrived at {first['finalUrl']})" if first.get("finalUrl") and first["finalUrl"].rstrip("/") != url.rstrip("/") else ""))
    w(f"Read {first['read']} at {', '.join(str(r['width']) for r in ok)} wide. " + " ".join(f"At {r['width']}: {r.get('blocked') or r.get('error')}." for r in results if r not in ok))
    if first.get("consent"):
        w(f"Consent: {first['consent']}.")
    w("All sizes are CSS pixels as the browser computed them. `y` is the distance from the top of the page.\n")

    sc = first["_scripts"]
    w("## What it is built with\n")
    w(f"- Marks in the page: {', '.join(sc['marks']) or 'none found'}" + (f"; generator `{sc['generator']}`" if sc.get("generator") else ""))
    w(f"- Words of motion libraries found in its script text (a weak sign; the marks above and the table below are firmer): {', '.join(sc['librariesNamedInScripts']) or 'none found'}")
    fam = {}
    for f in d0["fonts"]["loaded"]:
        fam.setdefault(f["family"], set()).add(f"{f['weight']}{' italic' if f['style'] == 'italic' else ''}")
    w("- Fonts loaded: " + ("; ".join(f"{k} ({', '.join(sorted(v))})" for k, v in fam.items()) or "none (system fonts)"))
    hosts = sorted({urlparse(u).hostname or "" for u in re.findall(r"url\([\"']?(https?://[^\"')]+)", " ".join(f["src"] for f in d0["fonts"]["faces"]))})
    if hosts:
        w(f"- Font files come from: {', '.join(hosts)}")
    w(f"- {d0['elements']} elements; {len(sc['tags'])} script tags; {d0['motion']['declared']['rules']} style rules read")
    if sc["drives"]:
        w("\nScripts that start motion (counted by the instruments, at the first width):\n")
        w("| script | what it did |\n|---|---|")
        for u, dr in list(sc["drives"].items())[:12]:
            w(f"| `{urlparse(u).path.rsplit('/', 1)[-1][:60] or u[:60]}` | " + ", ".join(f"{k} x{v}" for k, v in sorted(dr.items(), key=lambda kv: -kv[1])) + " |")

    # outline
    for r in ok:
        d = r["_data"]
        w(f"\n## Outline at {r['width']} (page {n(d['page']['h'])} tall, {len(d['outline'])} sections)\n")
        w("| # | y | height | ground | padding top / bottom | content width (left edge) | headings | holds |\n|---|---|---|---|---|---|---|---|")
        for s in d["outline"]:
            c = s.get("content")
            heads = "; ".join(f"{h['tag']} {n(h['size'])}px \"{h['text'][:50]}\"" for h in s["headings"][:2]) or f"\"{s['text'][:50]}\""
            holds = ", ".join(f"{v} {k}" for k, v in s["counts"].items() if v)
            w(f"| {s['i']} `{s['tag']}`{' ' + s['position'] if s['position'] not in ('static', 'relative') else ''} | {n(s['y'])} | {n(s['h'])} | {hexc(s['bg'])[:40]} | {n(s['padTop'])} / {n(s['padBottom'])} | " + (f"{n(c['w'])} ({n(c['x'])}), max {c['maxWidth']}" if c else "full width") + f" | {heads} | {holds} |")

    # layout, matched across widths by the element's address
    w("\n## Layout: the main grid and flex containers\n")
    w("Each container is shown at the first width, then the same element at the others. `placed` is what came out: items in the first row, their widths, the gaps between them.\n")
    others = [(r["width"], {c["el"]: c for c in reversed(r["_data"]["containers"])}) for r in ok[1:]]
    majors = [c for c in d0["containers"] if c.get("major")]
    sec_names = {s["i"]: (s["headings"][0]["text"][:60] if s["headings"] else s["text"][:60]) for s in d0["outline"]}

    def placed(c):
        p = c["placed"]
        return f"{p['perRow']} in a row" + (f" x {p['rows']} rows" if p["rows"] > 1 else "") + f", widths {' '.join(n(x) for x in p['widths'][:8])}" + (f", gaps across {' '.join(n(x) for x in p['gapsX'][:7])}" if p["gapsX"] else "") + (f", gaps down {' '.join(n(x) for x in p['gapsY'][:4])}" if p["gapsY"] else "") + f", row heights {' '.join(n(x) for x in p['heights'][:4])}"

    last_sec = None
    for c in majors[:70]:
        if c["section"] != last_sec:
            last_sec = c["section"]
            w(f"\n### Section {c['section']}: {sec_names.get(c['section'], '')}\n")
        kind = "grid" if "grid" in c["display"] else f"flex {c.get('direction', '')}{' wrap' if c.get('wrap') == 'wrap' else ''}"
        w(f"- **{kind}** `{c['el']}` at y {n(c['y'])}, {n(c['w'])} x {n(c['h'])}, {c['children']} items; gap {c['gap']}" + (f"; columns `{c['columns'][:120]}`" if c.get("columns") and c["columns"] != "none" else "") + f"; justify {c['justify']}, align {c['align']}" + "".join(f"; {k} {hexc(c[k])[:70]}" for k in ("pad", "bg", "radius", "border", "maxWidth") if c.get(k)))
        w(f"  - {first['width']}: {placed(c)}")
        for ow, table in others:
            o = table.get(c["el"])
            w(f"  - {ow}: " + (f"{n(o['w'])} wide, {placed(o)}" + (f"; columns `{o['columns'][:90]}`" if o.get("columns") and o["columns"] != "none" else f"; {o.get('direction', '')}") if o else "not a grid or flex container here, or hidden"))
        it = c["items"][0]
        extra = "".join(f", {k} {hexc(it[k])[:60]}" for k in ("radius", "bg", "border", "pad", "shadow", "gridColumn", "flex") if it.get(k))
        w(f"  - first item `{it['el']}` {n(it['w'])} x {n(it['h'])}{extra}" + (f"; holds a {it['media']['kind']} {n(it['media']['w'])} x {n(it['media']['h'])} (ratio {it['media']['ratio']})" if it.get("media") else "") + (f"; heading {n(it['heading']['size'])}px" if it.get("heading") else "") + (f"; \"{it['text'][:40]}\"" if it.get("text") else ""))
        spans = [f"{x['el']}: {x.get('gridColumn') or x.get('flex')}" for x in c["items"][1:] if x.get("gridColumn") or x.get("flex")]
        if spans:
            w(f"  - other items' placement: {'; '.join(spans[:6])}")
        rules = [a for a in (c.get("authored") or []) if any(k in a for k in ("grid-template-columns", "grid-template-areas", "flex-direction", "flex-wrap", "gap", "column-gap", "max-width", "columns", "grid-auto-flow"))]
        for a in rules[:6]:
            w(f"  - as written: `{a['sel'][:70]}` {{ " + "; ".join(f"{k}: {v}" for k, v in a.items() if k not in ("sel", "media"))[:220] + " }" + (f" @media {a['media'][:80]}" if a.get("media") else ""))
        irules = [a for a in (c.get("itemAuthored") or []) if any(k in a for k in ("grid-column", "grid-row", "flex", "flex-basis", "width", "aspect-ratio", "max-width", "grid-area"))]
        for a in irules[:3]:
            w(f"  - item as written: `{a['sel'][:70]}` {{ " + "; ".join(f"{k}: {v}" for k, v in a.items() if k not in ("sel", "media"))[:200] + " }" + (f" @media {a['media'][:80]}" if a.get("media") else ""))
    bp = sorted(d0["motion"]["declared"]["media"].items(), key=lambda kv: -kv[1])
    if bp:
        w("\nBreakpoints the style sheets use (condition, rules inside): " + "; ".join(f"`{k[:60]}` {v}" for k, v in bp[:14]))

    # type
    for r in ok:
        d = r["_data"]
        if r is not first and r["width"] > 700:
            continue
        w(f"\n## Type at {r['width']}\n")
        w("| family | size | weight | line height | letter spacing | used on | characters | measure | example |\n|---|---|---|---|---|---|---|---|---|")
        for k in d["type"][:22]:
            size = float(k["size"].replace("px", ""))
            lh = k["lineHeight"]
            lhs = f"{n(lh)} ({float(lh.replace('px', '')) / size:.2f})" if lh.endswith("px") and size else lh
            ls = k["letterSpacing"]
            lss = f"{n(ls)} ({float(ls.replace('px', '')) / size:.3f}em)" if ls.endswith("px") and size and float(ls.replace("px", "")) else "0"
            tags = ", ".join(f"{t}" for t, _ in sorted(k["tags"].items(), key=lambda kv: -kv[1])[:4])
            meas = f"{n(statistics.median(k['widths']))}px" if k["widths"] else ""
            col = hexc(max(k["colors"].items(), key=lambda kv: kv[1])[0])
            w(f"| {k['family'][:26]} | {n(size)} | {k['weight']} | {lhs} | {lss} | {tags} | {k['chars']} | {meas} | {col} \"{(k['samples'] or [''])[0][:44]}\"" + (f" {k['transform']}" if k.get("transform") else "") + " |")

    # motion
    m = d0["motion"]
    dec, comp, ran, scr = m["declared"], m["computed"], m["ran"], m["script"]
    w(f"\n## Motion (measured at {first['width']})\n")
    tok = {k: v for k, v in dec["tokens"].items() if re.search(r"cubic-bezier|linear\(|^[\d.]+m?s$|ease", v) and not re.search(r"font|leading|size", k)}
    if tok:
        w("Easing and duration tokens: " + "; ".join(f"`{k}: {v[:60]}`" for k, v in list(tok.items())[:24]) + "\n")
    w("### Transitions set on elements (computed, grouped)\n")
    w("| property | duration | delay | easing | elements | example |\n|---|---|---|---|---|---|")
    for g in comp["transitions"][:18]:
        w(f"| {g['property'][:60]} | {g['duration'][:40]} | {g['delay'][:30]} | {g['easing'][:70]} | {g['count']} | `{g['samples'][0][-70:]}` |")

    def group(rows, keys):
        out = {}
        for r in rows:
            k = tuple(str(r.get(x)) for x in keys)
            g = out.setdefault(k, {"n": 0, "tops": [], "ex": r["el"], "ts": []})
            g["n"] += 1; g["tops"].append(r.get("top", 0)); g["ts"].append(r.get("t", 0))
        return sorted(out.items(), key=lambda kv: -kv[1]["n"])

    for ph, title in (("load", "on load"), ("walk", "while scrolling down"), ("hover", "on hover")):
        rows = [t for t in ran["transitions"] if t["phase"].split(":")[0] == ph]
        if rows:
            w(f"\n### Transitions that ran {title}\n")
            w("| property | duration | delay | easing | elements | " + ("began at (ms after navigation) | " if ph == "load" else "began with the element's top at (share of window height, median) | " if ph == "walk" else "") + "example |\n|---|---|---|---|---|---|" + ("---|" if ph != "hover" else ""))
            for k, g in group(rows, ("prop", "dur", "delay", "ease"))[:16]:
                mid = f"{min(g['ts'])} to {max(g['ts'])} | " if ph == "load" else f"{statistics.median(g['tops']):.2f} | " if ph == "walk" else ""
                w(f"| {k[0][:40]} | {k[1]} | {k[2]} | {k[3][:60]} | {g['n']} | {mid}`{g['ex'][-64:]}` |")
    for ph, title in (("load", "on load"), ("walk", "while scrolling down")):
        rows = [a for a in ran["animations"] if a["phase"].split(":")[0] == ph]
        if rows:
            w(f"\n### Keyframe animations that started {title}\n")
            w("| name | duration | delay | easing | repeats | fill | elements | " + ("began at ms" if ph == "load" else "element top at start (median)") + " | example |\n|---|---|---|---|---|---|---|---|---|")
            for k, g in group(rows, ("name", "dur", "delay", "ease", "iter", "fill"))[:18]:
                mid = f"{min(g['ts'])} to {max(g['ts'])}" if ph == "load" else f"{statistics.median(g['tops']):.2f}"
                w(f"| {k[0][:40]} | {k[1]} | {k[2]} | {k[3][:50]} | {k[4]} | {k[5]} | {g['n']} | {mid} | `{g['ex'][-56:]}` |")
    used = {a["name"] for a in ran["animations"]} | {x.strip() for a in comp["animations"] for x in a["name"].split(",")}
    kf = {k: v for k, v in dec["keyframes"].items() if k in used}
    if kf:
        w("\nThe keyframes of those animations, as written:\n")
        for name, v in list(kf.items())[:22]:
            w(f"- `@keyframes {name}` " + " ".join(f"{f['at']} {{ {f['style'][:110]} }}" for f in v["frames"][:6]))
    w(f"\n{len(dec['keyframes'])} `@keyframes` are declared in all, {len(kf)} of them in use on this page.")
    still = [a for a in comp["animations"] if a["iterations"] == "infinite" and a["visible"]]
    if still:
        w("\nAnimations that repeat for ever: " + "; ".join(f"`{a['name']}` {a['duration']} {a['easing'][:30]} on `{a['el'][-50:]}`" for a in still[:10]))
    tl = [a for a in ran["alive"] if a["timeline"] not in ("DocumentTimeline", "none")]
    if tl or dec["scroll"]:
        w("\n### Scroll-driven effects written in styles\n")
        for a in tl[:14]:
            w(f"- `{a['el'][-60:]}` {a['kind']} `{a['name']}` on a {a['timeline']}" + (f" (axis {a['axis']})" if a.get("axis") else "") + (f", subject `{a['subject'][-40:]}`" if a.get("subject") else "") + f", range {a.get('rangeStart')} to {a.get('rangeEnd')}; keyframes {json.dumps(a['keyframes'])[:240]}")
        for s in dec["scroll"][:26]:
            w(f"- `{s['sel'][:80]}` {{ " + "; ".join(f"{k}: {v}" for k, v in s.items() if k not in ("sel", "media", "matches")) + f" }} on {s['matches']} elements" + (f" @media {s['media'][:50]}" if s.get("media") else ""))
    waapi = [a for a in ran["alive"] if a["kind"] == "Animation"]
    if scr["elementAnimate"] or waapi:
        w("\n### Animations made by script (Element.animate)\n")
        seen = set()
        for a in scr["elementAnimate"][:60]:
            key = (json.dumps(a["keyframes"])[:80], json.dumps(a["options"])[:60])
            if key in seen:
                continue
            seen.add(key)
            w(f"- `{a['el'][-56:]}` {json.dumps(a['keyframes'])[:240]} with {json.dumps(a['options'])[:160]}; phase {a['phase']}, from `{short(a['from'])}`")
            if len(seen) >= 14:
                break
        for a in waapi[:8]:
            w(f"- alive: `{a['el'][-56:]}` {n(a['dur'])} ms, delay {a['delay']}, {a['ease']}, repeats {a['iter']}; {json.dumps(a['keyframes'])[:200]}")
    writes = []
    for x in scr["inlineWrites"]:
        for prop, r in x["props"].items():
            if r["phases"].get("walk", 0) >= 3:
                writes.append((r["phases"]["walk"], x["el"], prop, r))
    if writes:
        w("\n### Styles written by script while scrolling (a scroll-linked effect the styles do not explain)\n")
        w("| element | property | writes | first value | last value | between y | written by |\n|---|---|---|---|---|---|---|")
        for k, el, prop, r in sorted(writes, key=lambda x: -x[0])[:24]:
            w(f"| `{el[-56:]}` | {prop} | {k} | {r['first'][:44]} | {r['last'][:44]} | {r['y0']} to {r['y1']} | `{short(r['from'])}` |")
    loadw = []
    for x in scr["inlineWrites"]:
        for prop, r in x["props"].items():
            if r["phases"].get("load", 0) + r["phases"].get("rest", 0) >= 12:
                loadw.append((r["phases"].get("load", 0) + r["phases"].get("rest", 0), x["el"], prop, r))
    if loadw:
        w("\n### Styles written by script on its own clock (not tied to scrolling)\n")
        w("| element | property | writes | first value | last value | written by |\n|---|---|---|---|---|---|")
        for k, el, prop, r in sorted(loadw, key=lambda x: -x[0])[:14]:
            w(f"| `{el[-56:]}` | {prop} | {k} | {r['first'][:44]} | {r['last'][:44]} | `{short(r['from'])}` |")
    cls = {}
    for x in scr["classChanges"]:
        for ch in x["changes"]:
            if ch["phase"] != "walk":
                continue
            for tkn in ch["add"]:
                g = cls.setdefault(("+", tkn), {"n": 0, "tops": [], "ex": x["el"]}); g["n"] += 1; g["tops"].append(ch["top"])
            for tkn in ch["rem"]:
                g = cls.setdefault(("-", tkn), {"n": 0, "tops": [], "ex": x["el"]}); g["n"] += 1; g["tops"].append(ch["top"])
    if cls:
        w("\n### Classes added or removed while scrolling (how a reveal is switched on)\n")
        w("| change | elements | element's top at the moment (share of window height, median) | example |\n|---|---|---|---|")
        for (sign, tkn), g in sorted(cls.items(), key=lambda kv: -kv[1]["n"])[:16]:
            w(f"| {sign}`{tkn[:40]}` | {g['n']} | {statistics.median(g['tops']):.2f} | `{g['ex'][-60:]}` |")
    if scr["observers"]:
        w("\n### Observers that watch elements enter the window\n")
        seen = {}
        for o in scr["observers"]:
            k = (o["rootMargin"], json.dumps(o["thresholds"]), short(o["from"]))
            g = seen.setdefault(k, {"n": 0, "targets": 0, "ex": ""}); g["n"] += 1; g["targets"] += o["targets"]; g["ex"] = g["ex"] or (o["samples"] or [""])[0]
        w("| root margin | thresholds | observers | elements watched | made by | example |\n|---|---|---|---|---|---|")
        for k, g in sorted(seen.items(), key=lambda kv: -kv[1]["targets"])[:12]:
            w(f"| {k[0]} | {k[1][:40]} | {g['n']} | {g['targets']} | `{k[2]}` | `{g['ex'][-50:]}` |")
    ls = [l for l in scr["listeners"] if l["type"] in ("scroll", "wheel", "touchmove", "mousemove", "pointermove")]
    if ls:
        w("\n### Scroll and pointer listeners\n")
        for l in sorted(ls, key=lambda l: -l["n"])[:14]:
            w(f"- {l['type']} on {l['target']}" + (f" `{l['sample'][-40:]}`" if l["target"] == "element" else "") + f", passive {l['passive']}, x{l['n']}, from `{short(l['from'])}`")
    w("\n### How the page answered the wheel\n")
    wk = m["scroll"]["walk"] or {}
    stuck = sum(1 for a, b in zip(m["scroll"]["steps"], m["scroll"]["steps"][1:]) if b[1] == a[1])
    w(f"- Asked for {wk.get('asked')} px in {wk.get('steps')} turns of the wheel; the page moved {wk.get('moved')} px of {wk.get('pageHeight')}. Turns on which it did not move: {stuck}.")
    w(f"- `scroll-behavior` {comp['page']['scrollBehavior']}; snap {comp['page']['snap']}; html classes `{comp['page']['htmlClass'][:80]}`")
    st = [s for s in comp["sticky"] if s["position"] == "sticky"]
    fx = [s for s in comp["sticky"] if s["position"] == "fixed"]
    if st:
        w("- Sticky: " + "; ".join(f"`{s['el'][-44:]}` top {s['top']} ({n(s['w'])} x {n(s['h'])}, section {s['section']})" for s in st[:10]))
    if fx:
        w("- Fixed: " + "; ".join(f"`{s['el'][-44:]}` ({n(s['w'])} x {n(s['h'])} at y {n(s['y'])})" for s in fx[:8]))
    hd = m["scroll"]["header"]
    if hd.get("top"):
        w("\n### The header as the page scrolls\n")
        base = hd["top"]
        w(f"- at the top: `{base['el'][-50:]}` {base.get('position')}, {n(base['w'])} x {n(base['h'])}, ground {hexc(base.get('bg'))}, backdrop {base.get('backdrop')}, shadow {hexc(base.get('shadow'))[:60]}, border {hexc(base.get('border'))}")
        for name in ("after 840 px", "at the end", "after scrolling back up 640 px"):
            h = hd.get(name)
            if not h:
                w(f"- {name}: no fixed or sticky header found"); continue
            diff = {k: v for k, v in h.items() if k not in ("y", "el") and base.get(k) != v}
            w(f"- {name}: " + (", ".join(f"{k} {hexc(v)[:60]}" for k, v in diff.items()) or "unchanged"))
    if m["hover"]:
        w("\n### Hover\n")
        hov_t = {}
        for t in ran["transitions"]:
            if t["phase"].startswith("hover:"):
                hov_t.setdefault(t["phase"].split(":")[1], []).append(t)
        for h in m["hover"]:
            ch = h.get("changes") or []
            ts = hov_t.get(str(h["i"]), [])
            timing = "; ".join(sorted({f"{t['prop']} {t['dur']} {t['ease'][:36]}" + (f" after {t['delay']}" if t["delay"] not in ("0s", "0ms") else "") for t in ts}))[:260]
            w(f"- {h['kind']} \"{h['text'][:36]}\" ({n(h['w'])} x {n(h['h'])}): " + ("; ".join(f"{c['el']} {c['prop']} {hexc(c['from'])[:36]} -> {hexc(c['to'])[:36]}" for c in ch[:6]) or "no change seen") + (f". Timing: {timing}" if timing else ""))
    w(f"\nReduced motion: {dec['reducedMotionRules']} rules sit inside `prefers-reduced-motion` blocks.")
    if sc["callSites"]:
        w("\n### The source behind the script-driven motion\n")
        w("The text around each call is in `scripts.json` under `callSites`. The calls:\n")
        for c in sc["callSites"][:14]:
            w(f"- `{short(c['from'])}`: {', '.join(c['used for'][:6])}")

    # media
    md = d0["media"]
    w("\n## Media\n")
    w(f"{len(md['videos'])} videos, {md['imgCount']} images ({len(md['images'])} of them 160 px or wider), {md['svgCount']} inline SVGs, {len(md['canvases'])} canvases, {len(md['iframes'])} frames, {len(md['lottie'])} Lottie players.")
    for v in md["videos"][:12]:
        w(f"- video in section {v['section']}: {n(v['w'])} x {n(v['h'])} at y {n(v['y'])}" + (f", file {v['videoW']} x {v['videoH']}, {v['duration']} s" if v["videoW"] else "") + f"; autoplay {v['autoplay']}, loop {v['loop']}, muted {v['muted']}, controls {v['controls']}, poster {v['poster']}, fit {v['fit']}, radius {v['radius']}; `{v['src'].rsplit('/', 1)[-1][:50]}`")
    ratios = {}
    for im in md["images"]:
        ratios[round(im["ratio"], 1)] = ratios.get(round(im["ratio"], 1), 0) + 1
    if ratios:
        w("- image shapes (width / height, count): " + ", ".join(f"{k} x{v}" for k, v in sorted(ratios.items(), key=lambda kv: -kv[1])[:8]) + "; formats: " + ", ".join(sorted({str(im.get('format')) for im in md['images']})))
    for c in md["canvases"][:6]:
        w(f"- canvas in section {c['section']}: {n(c['w'])} x {n(c['h'])} at y {n(c['y'])}")

    # navigation, footer, forms
    for r in ok:
        d = r["_data"]
        nav = d["nav"]
        if not nav:
            continue
        w(f"\n## Navigation at {r['width']}\n")
        w(f"`{nav['el'][-60:]}` {nav['position']}, {n(nav['w'])} x {n(nav['h'])}" + "".join(f", {k} {hexc(nav[k])[:50]}" for k in ("bg", "backdrop", "border", "radius", "pad") if nav.get(k)))
        for it in nav["items"][:18]:
            w(f"- \"{it['text'][:34]}\" `{it['tag']}` at x {n(it['x'])}, {n(it['w'])} x {n(it['h'])}, {n(it['size'])}px/{it['weight']} {hexc(it['color'])}" + "".join(f", {k} {hexc(it[k])[:44]}" for k in ("bg", "radius", "border", "pad") if it.get(k)) + (f", opens a menu" if it.get("popup") else "") + (f" -> {it['href'][:60]}" if it.get("href") else ""))
        for mn in r.get("_menus") or []:
            w(f"- menu under \"{mn['under'][:30]}\": {n(mn['w'])} x {n(mn['h'])} at ({n(mn['x'])}, {n(mn['y'])}), ground {hexc(mn['bg'])}, radius {mn['radius']}, shadow {hexc(mn['shadow'])[:70]}, {mn['links']} links")
        mn = r.get("_menu")
        if mn:
            w(f"- the menu a tap opens: `{mn['el'][-50:]}` {mn['position']}, {n(mn['w'])} x {n(mn['h'])} at y {n(mn['y'])}, ground {hexc(mn['bg'])}, backdrop {mn['backdrop']}; items: " + "; ".join(f"\"{i['text'][:20]}\" {n(i['size'])}px/{i['weight']} {i['h']} tall" for i in mn["items"][:12]))
    ft = d0["footer"]
    if ft:
        w(f"\n## Footer at {first['width']}\n")
        w(f"`{ft['el'][-60:]}` {n(ft['w'])} x {n(ft['h'])} at y {n(ft['y'])}, ground {hexc(ft['bg'])[:40]}, text {hexc(ft['color'])}, padding {ft['pad']}, {ft['links']} links")
        if ft["headings"]:
            w("- column headings: " + ", ".join(ft["headings"][:12]))
        for c in ft["columns"]:
            w(f"- columns: {c['perRow']} in a row, widths {' '.join(n(x) for x in c['widths'])}, gap {c['gap']}")
    for r in ok:
        ctl = r["_data"]["controls"]
        if not ctl["fields"]:
            continue
        w(f"\n## Fields and buttons at {r['width']} (read, never filled in)\n")
        for f in ctl["fields"][:14]:
            w(f"- field `{f['tag']}[{f['type']}]`" + (f" \"{f['label'][:40]}\"" if f["label"] else "") + (f" placeholder \"{f['placeholder'][:40]}\"" if f.get("placeholder") else "") + f": {n(f['w'])} x {n(f['h'])} at ({n(f['x'])}, {n(f['y'])}), {n(f['size'])}px" + "".join(f", {k} {hexc(f[k])[:50]}" for k in ("bg", "border", "radius", "pad") if f.get(k)) + (f", autocomplete {f['autocomplete']}" if f.get("autocomplete") else ""))
        for b in [b for b in ctl["buttons"] if b["h"] >= 28][:22]:
            w(f"- button \"{b['text'][:44]}\" `{b['tag']}`: {n(b['w'])} x {n(b['h'])} at ({n(b['x'])}, {n(b['y'])}), {n(b['size'])}px/{b['weight']} {hexc(b['color'])}" + "".join(f", {k} {hexc(b[k])[:50]}" for k in ("bg", "border", "radius", "pad") if b.get(k)) + (", with an icon" if b.get("icon") else ""))
    w("")
    return "\n".join(L)


def main():
    ap = argparse.ArgumentParser(description="Take a public page apart into files.")
    ap.add_argument("out"); ap.add_argument("url")
    ap.add_argument("--widths", default="1440,1024,390")
    ap.add_argument("--no-hover", action="store_true"); ap.add_argument("--no-video", action="store_true"); ap.add_argument("--plain", action="store_true")
    opts = ap.parse_args()
    out = Path(opts.out).resolve()
    url = opts.url if re.match(r"^(https?|file):", opts.url) else Path(opts.url).resolve().as_uri()
    widths = [int(x) for x in opts.widths.split(",")]
    host = urlparse(url).hostname or ""
    if "\\" in url or "@" in url or (re.fullmatch(r"[0-9.]+|0x[0-9a-fA-F.x]+", host) and not is_own(url) and host.split(".")[0] in ("127", "0", "0x7f")):
        sys.exit("address not accepted: write a page of ours as http://127.0.0.1:<port>/ or http://localhost:<port>/")
    shared = {"first": widths[0]}
    results = []
    with sync_playwright() as pw:
        for width in widths:
            t0 = time.time()
            try:
                r = take(pw, url, out / str(width), width, opts, shared)
            except Exception as e:
                r = {"url": url, "width": width, "error": f"{type(e).__name__}: {str(e)[:300]}"}
            results.append(r)
            if r.get("blocked") and width == widths[0]:
                print(f"{width}: {r['blocked'][:160]}")
                for other in widths[1:]:
                    results.append({"url": url, "width": other, "blocked": "not asked again: the page refused this reader at the first width"})
                break
            print(f"{width}: " + (r.get("blocked") or r.get("error") or f"{r.get('sections')} sections, {r.get('containers')} containers, page {r.get('pageHeight')} tall") + f" ({time.time() - t0:.0f} s)")
    (out / "reading.md").write_text(reading(url, results, widths), encoding="utf-8")
    summary = [{k: v for k, v in r.items() if not k.startswith("_")} for r in results]
    (out / "run.json").write_text(json.dumps(summary, indent=1), encoding="utf-8")
    print("reading:", out / "reading.md")
    return 0 if any(not r.get("blocked") and not r.get("error") for r in results) else 1


if __name__ == "__main__":
    sys.exit(main())
