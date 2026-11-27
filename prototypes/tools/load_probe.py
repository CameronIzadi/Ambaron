"""Sample the hero's geometry every frame for the first 4.5 seconds of a page load, with web fonts delayed
the way a real network delays them, and list every layout shift the browser reports."""
import json, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright
page_path = Path(sys.argv[1]).resolve(); w, h = int(sys.argv[2]), int(sys.argv[3]); font_delay = int(sys.argv[4]) if len(sys.argv) > 4 else 900
INIT = """
window.__s = []; window.__ls = [];
new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__ls.push({t: Math.round(e.startTime), v: +e.value.toFixed(4), src: (e.sources || []).map(s => (s.node && (s.node.id || s.node.className || s.node.nodeName)) + ' ' + JSON.stringify([Math.round(s.previousRect.y), Math.round(s.previousRect.height), Math.round(s.currentRect.y), Math.round(s.currentRect.height)]))}); }).observe({type: 'layout-shift', buffered: true});
const sel = {scene: '.kt-hero__scene', phone: '#phone', h1: '.kt-hero__h1', lead: '.kt-hero__lead', form: '#ask', glow: '.kt-hero__glow', nav: '.kt-nav__in'};
function tick() { const o = {t: Math.round(performance.now())}; for (const k in sel) { const e = document.querySelector(sel[k]); if (e) { const r = e.getBoundingClientRect(); o[k] = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; } } o.fonts = document.fonts ? document.fonts.status : ''; window.__s.push(o); if (performance.now() < 4500) requestAnimationFrame(tick); }
document.addEventListener('DOMContentLoaded', () => requestAnimationFrame(tick));
"""
with sync_playwright() as p:
    br = p.chromium.launch()
    ctx = br.new_context(viewport={"width": w, "height": h})
    pg = ctx.new_page()
    def slow(route):
        time.sleep(font_delay / 1000); route.continue_()
    pg.route("**/fonts.gstatic.com/**", slow)
    pg.add_init_script(INIT)
    pg.goto(page_path.as_uri()); pg.wait_for_timeout(5200)
    s = pg.evaluate("window.__s"); ls = pg.evaluate("window.__ls")
    print(f"{page_path.name} {w}x{h} font delay {font_delay}ms: {len(s)} frames, mode {pg.evaluate('document.compatMode')}")
    prev = None
    for o in s:
        key = {k: o[k] for k in ("scene", "phone", "h1", "lead", "form", "nav") if k in o}
        if key != prev:
            print("  t=%4d fonts=%-7s %s" % (o["t"], o["fonts"], " ".join(f"{k}{v}" for k, v in key.items())))
            prev = key
    print("  layout shifts:", json.dumps(ls)[:1500])
    br.close()
