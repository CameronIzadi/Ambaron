"""Pictures for the build 17 proof page: each new part of the pricing, sign-in and account pages as built, and
the reference screenshots they were built against (from ../source/refs), all saved as JPEGs in img/.
Run after ../source/assemble.py:  python capture_ours.py, then python make_sources.py"""
import io
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
BUILD = HERE.parent
REFS = BUILD / "source" / "refs"
OUT = HERE / "img"
OUT.mkdir(exist_ok=True)
HIDE_NAV = ".kt-nav { visibility: hidden !important }"


def save(im, name, maxw=1200):
    if isinstance(im, bytes):
        im = Image.open(io.BytesIO(im))
    im = im.convert("RGB")
    if im.width > maxw:
        im = im.resize((maxw, round(im.height * maxw / im.width)), Image.LANCZOS)
    im.save(OUT / f"{name}.jpg", "JPEG", quality=84, optimize=True)
    print(name, im.size)


def page(br, file, hash_="", phone=False, h=900):
    ctx = br.new_context(viewport={"width": 390, "height": 844} if phone else {"width": 1440, "height": h},
                         is_mobile=phone, has_touch=phone, device_scale_factor=2 if phone else 1, reduced_motion="reduce")
    pg = ctx.new_page()
    pg.goto((BUILD / file).as_uri() + (f"#{hash_}" if hash_ else ""))
    pg.wait_for_timeout(1800)
    return ctx, pg


with sync_playwright() as p:
    br = p.chromium.launch()

    # references
    for src, name in (("granola-pricing-plans", "r-granola-plans"), ("clay-pricing-wide-card", "r-clay-wide-card"),
                      ("granola-pricing-compare", "r-granola-compare"), ("granola-pricing-questions", "r-granola-questions"),
                      ("claude-signin", "r-claude-signin"), ("lovable-signin", "r-lovable-signin"), ("harvey-signin", "r-harvey-signin"),
                      ("lovable-account-plan", "r-lovable-plan"), ("granola-account-rows", "r-granola-rows"),
                      ("granola-account-switch", "r-granola-switch"), ("granola-account-delete", "r-granola-delete")):
        save(Image.open(next(REFS.glob(f"{src}.*"))), name)

    # pricing
    ctx, pg = page(br, "pricing.html")
    save(pg.screenshot(), "ours-pricing-head")
    pg.add_style_tag(content=HIDE_NAV)
    for sel, name in (("#pass", "ours-pricing-pass"), ("#compare", "ours-pricing-compare"), ("#questions", "ours-pricing-questions")):
        pg.locator(sel).scroll_into_view_if_needed()
        pg.wait_for_timeout(900)
        save(pg.locator(sel).screenshot(), name)
    ctx.close()
    ctx, pg = page(br, "pricing.html", phone=True)
    save(pg.screenshot(), "ours-pricing-phone", maxw=600)
    pg.add_style_tag(content=HIDE_NAV)
    pg.locator("#pass").scroll_into_view_if_needed()
    pg.wait_for_timeout(900)
    save(pg.screenshot(), "ours-pricing-pass-phone", maxw=600)
    ctx.close()

    # sign in
    for state, name in (("", "ours-signin-form"), ("sent", "ours-signin-sent"), ("join", "ours-signin-join"), ("start", "ours-signin-start"), ("link", "ours-signin-link")):
        ctx, pg = page(br, "signin.html", state, h=880)
        save(pg.screenshot(), name)
        ctx.close()
    for state, name in (("", "ours-signin-form-phone"), ("join", "ours-signin-join-phone"), ("link", "ours-signin-link-phone"), ("expired", "ours-signin-expired-phone"), ("start", "ours-signin-start-phone")):
        ctx, pg = page(br, "signin.html", state, phone=True)
        save(pg.screenshot(full_page=(state == "start")), name, maxw=600)
        ctx.close()

    # account
    ctx, pg = page(br, "account.html")
    pg.add_style_tag(content=HIDE_NAV)
    groups = pg.locator(".kt-account__group")
    save(groups.nth(0).screenshot(), "ours-account-plan")
    save(groups.nth(1).screenshot(), "ours-account-cars")
    box3, box5 = groups.nth(2).bounding_box(), groups.nth(4).bounding_box()
    full = Image.open(io.BytesIO(pg.screenshot(full_page=True)))
    save(full.crop((int(box3["x"]) - 16, int(box3["y"]) - 16, int(box3["x"] + box3["width"]) + 16, int(box5["y"] + box5["height"]) + 16)), "ours-account-rows")
    ctx.close()
    ctx, pg = page(br, "account.html", "plus", phone=True)
    save(pg.screenshot(), "ours-account-phone", maxw=600)
    ctx.close()

    # the home page: the nav's links now lead somewhere, and the phone menu
    ctx, pg = page(br, "ambaron-standalone.html", phone=True)
    pg.tap("#nav-menu-btn")
    pg.wait_for_timeout(400)
    save(pg.screenshot(), "ours-home-menu-phone", maxw=600)
    ctx.close()
    br.close()
