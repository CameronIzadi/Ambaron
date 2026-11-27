"""Targeted captures: for each reference site, find a section by a phrase of its visible text, scroll it into
frame and screenshot the viewport. Usage: python target.py site [site ...]"""
import sys
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

OUT = Path(__file__).resolve().parent / "shots"
OUT.mkdir(exist_ok=True)
W, H = 1440, 900
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
URLS = {"granola": "https://www.granola.ai/", "lovable": "https://lovable.dev/", "decagon": "https://decagon.ai/", "mistral": "https://mistral.ai/",
        "harvey": "https://www.harvey.ai/", "cursor": "https://cursor.com/", "modal": "https://modal.com/", "elevenlabs": "https://elevenlabs.io/",
        "sierra": "https://sierra.ai/", "abridge": "https://www.abridge.com/", "baseten": "https://www.baseten.co/", "clay": "https://www.clay.com/",
        "anthropic": "https://www.anthropic.com/"}
# site -> [(shot name, phrase, pixels of page kept above the phrase, which match: "first" or "last")]
SHOTS = {
    "granola": [("statement", "Granola helps you before, during", 260, "first"), ("tabs", "Start your meeting prepared", 330, "first"),
                ("quotes", "Helping busy people through busy days", 200, "first"), ("closing", "Unlimited meeting notes for free", 330, "last")],
    "lovable": [("three", "One platform. Endless", 150, "first"), ("dark", "For building and beyond", 220, "first"), ("stats", "Millions count on Lovable", 220, "first"),
                ("stories", "The proof is in production", 150, "first"), ("closing", "Ready to bring your idea to life", 400, "last")],
    "decagon": [("statement", "Move past complex configuration", 320, "first"), ("dark", "Define your workflows with natural-language", 360, "first"),
                ("stats", "Instant ROI on the metrics that matter", 170, "first"), ("closing", "The AI concierge for every customer", 400, "last")],
    "mistral": [("statement", "Mistral lets you decide", 220, "first"), ("strings", "No one else should hold", 280, "first"), ("columns", "Go deeper", 130, "first"),
                ("customers", "See Sovereign AI at work", 150, "first")],
    "harvey": [("list", "Product Innovation for the Best Legal Minds", 130, "first"), ("collage", "Introducing Harvey II", 170, "first"),
               ("videos", "Real Impact for Real Clients", 190, "first"), ("rows", "Helping Teams Stay Focused", 220, "first"),
               ("security", "Enterprise-Grade Security", 220, "first"), ("quote", "What we have seen at Reed Smith", 330, "first"),
               ("closing", "Unlock Professional Class AI", 330, "last")],
    "cursor": [("twotone", "In every tool, at every step", 430, "first"), ("three", "Stay on the frontier", 150, "first"),
               ("quotes", "The new way to build software", 170, "first"), ("closing", "Try Cursor now", 330, "last")],
    "modal": [("tabs", "Container infrastructure that won", 170, "first"), ("three", "Infrastructure reimagined", 170, "first"),
              ("four", "Globally distributed capacity", 440, "first"), ("cards", "Production-ready", 170, "first"),
              ("quote", "At DoorDash, we have to ship", 320, "first"), ("closing", "month free compute", 520, "last")],
    "elevenlabs": [("safety", "Safety, built in", 170, "first"), ("api", "Or build anything with", 170, "first"), ("media", "Showcasing the global", 100, "first"),
                   ("updates", "Latest updates", 150, "first"), ("closing", "AI Communication Platform", 330, "last")],
    "sierra": [("cards", "Standout customer experiences", 150, "first"), ("four", "Use AI to improve your AI", 150, "first"),
               ("quotes", "The results speak for themselves", 150, "first"), ("closing", "Discover what Sierra can do for you", 330, "last"), ("hero", None, 0, "first")],
    "abridge": [("statement", "140M+ conversations", 260, "first"), ("three", "from start of visit to follow-up", 130, "first"),
                ("photo", "See what truly deep partnership", 540, "first"), ("figures", "User Retention Rates", 320, "first"), ("care", "Intelligence for care teams", 520, "first")],
    "baseten": [("statement", "Scale beyond the frontier", 270, "first"), ("figures", "Daily inference calls", 540, "first"), ("tabs", "Built for every AI workload", 150, "first"),
                ("outcomes", "Keep serving", 220, "first"), ("closing", "Built to scale.", 220, "last")],
    "clay": [("videos", "Hear from the teams that grow with Clay", 150, "first"), ("closing", "Turn your growth ideas into reality today", 330, "last")],
    "anthropic": [("hero", None, 0, "first")],
}
DECLINE = ["Deny Non-Essential", "Decline optional", "Reject all", "Reject All", "Decline", "Decline all", "Reject", "Only necessary", "Necessary only", "Deny"]
# take cookie notices out of this headless view without accepting anything
STRIP = """() => { for (const el of document.querySelectorAll('body *')) { const cs = getComputedStyle(el);
  if ((cs.position === 'fixed' || cs.position === 'sticky') && /cookie|we value your privacy/i.test(el.innerText || '') && el.offsetHeight < innerHeight * 0.75 && el.offsetHeight > 30) el.remove(); } }"""

with sync_playwright() as p:
    br = p.chromium.launch(args=["--disable-blink-features=AutomationControlled"])
    for site in sys.argv[1:]:
        ctx = br.new_context(viewport={"width": W, "height": H}, user_agent=UA, locale="en-US")
        pg = ctx.new_page()
        try:
            pg.goto(URLS[site], wait_until="domcontentloaded", timeout=45000)
            pg.wait_for_timeout(4500)
            for label in DECLINE:
                try:
                    b = pg.get_by_role("button", name=label, exact=True)
                    if b.count() and b.first.is_visible():
                        b.first.click(timeout=1500); pg.wait_for_timeout(600); break
                except Exception:
                    pass
            total = pg.evaluate("document.documentElement.scrollHeight")
            y = 0
            while y < min(total, 20000):  # walk the page so lazy sections exist and reveals have played
                pg.evaluate("(y) => scrollTo({top: y, behavior: 'instant'})", y); pg.wait_for_timeout(260); y += 700
                total = pg.evaluate("document.documentElement.scrollHeight")
            pg.evaluate(STRIP)
            for name, phrase, above, which in SHOTS[site]:
                try:
                    if phrase is None:
                        top = 0
                    else:
                        loc = pg.get_by_text(phrase)
                        n = loc.count()
                        if not n:
                            print(f"{site}/{name}: NOT FOUND {phrase!r}"); continue
                        el = loc.last if which == "last" else loc.first
                        top = el.evaluate("e => e.getBoundingClientRect().top + scrollY")
                    pg.evaluate("(y) => scrollTo({top: Math.max(0, y), behavior: 'instant'})", top - above)
                    pg.wait_for_timeout(1500)
                    pg.evaluate(STRIP)
                    f = OUT / f"{site}-{name}.png"
                    pg.screenshot(path=str(f))
                    print(f"{site}/{name}: ok at {int(top)}")
                except Exception as e:
                    print(f"{site}/{name}: FAILED {type(e).__name__}: {str(e)[:120]}")
        except Exception as e:
            print(f"{site}: FAILED {type(e).__name__}: {str(e)[:160]}")
        finally:
            ctx.close()
    br.close()
