"""Walks the four built pages the way a visitor would, on a desktop and on a phone (a touch context, 390 wide),
and says what each step found. It follows every link between the pages, sends both forms, and works every
control on the new pages. Run after assemble.py:  python check_flows.py
Exit code 1 when a step fails."""
import sys

from playwright.sync_api import sync_playwright

from assemble import BUILD

FAILED = []
# an address no page has in it, so that finding it anywhere means it was kept
TYPED = "flows.check@example.org"


def ok(cond, what):
    print(("  ok    " if cond else "  FAIL  ") + what)
    if not cond:
        FAILED.append(what)


def at(pg):
    url = pg.url
    return url.rsplit("/", 1)[-1]


def press(pg, phone, target):
    loc = pg.locator(target).first if isinstance(target, str) else target
    loc.scroll_into_view_if_needed()
    loc.tap() if phone else loc.click()
    pg.wait_for_timeout(350)


def open_menu(pg, phone):
    if phone and pg.locator("#nav-sheet").is_hidden():
        press(pg, phone, "#nav-menu-btn")


def nav_link(pg, phone, name):
    """A link of the nav: in the bar on a desktop, in the menu under it on a phone."""
    open_menu(pg, phone)
    scope = "#nav-sheet" if phone else ".kt-nav__in"
    return pg.locator(scope).get_by_role("link", name=name, exact=True)


def run(phone):
    label = "phone 390 (touch)" if phone else "desktop 1440"
    print(label)
    ctx = br.new_context(viewport={"width": 390, "height": 844} if phone else {"width": 1440, "height": 900},
                         is_mobile=phone, has_touch=phone)
    pg = ctx.new_page()
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    home = (BUILD / "ambaron-standalone.html").as_uri()

    # home -> pricing -> sign in, by the nav
    pg.goto(home); pg.wait_for_timeout(1200)
    press(pg, phone, nav_link(pg, phone, "Pricing"))
    ok(at(pg) == "pricing.html", "home: Pricing in the nav opens pricing.html")
    if phone:
        ok(pg.locator("#nav-sheet").is_hidden(), "pricing: the menu is closed on arrival")
    press(pg, phone, nav_link(pg, phone, "Product"))
    ok(at(pg) == "ambaron-standalone.html#what", "pricing: Product in the nav opens the home page at #what")
    pg.go_back(); pg.wait_for_timeout(400)
    press(pg, phone, pg.locator(".kt-nav__brand"))
    ok(at(pg).startswith("ambaron-standalone.html"), "pricing: the name in the nav opens the home page")
    pg.go_back(); pg.wait_for_timeout(400)

    # pricing: both plan buttons, the questions, the footer
    for plan in ("Free", "Plus"):
        btn = pg.locator(".kt-pricing__plan", has=pg.get_by_role("heading", name=plan, exact=True)).get_by_role("link", name="Get started")
        press(pg, phone, btn)
        ok(at(pg) == "pricing.html#close", f"pricing: Get started on {plan} goes to the email field at the foot")
        ok(pg.locator("#ask-2-email").is_visible(), f"pricing: the email field is on screen after Get started on {plan}")
    qs = pg.locator(".kt-pricing details")
    n = qs.count()
    ok(n == 6 and qs.nth(0).evaluate("e => e.open"), "pricing: six questions, the first open")
    for i in range(n):
        s = qs.nth(i).locator("summary")
        was = qs.nth(i).evaluate("e => e.open")
        press(pg, phone, s)
        ok(qs.nth(i).evaluate("e => e.open") != was, f"pricing: question {i + 1} opens and closes")
    press(pg, phone, pg.locator(".kt-foot").get_by_role("link", name="Ownership"))
    ok(at(pg) == "ambaron-standalone.html#after", "pricing: Ownership in the footer opens the home page at #after")
    pg.go_back(); pg.wait_for_timeout(400)

    # pricing's closing email field -> One step left
    pg.locator("#ask-2-email").scroll_into_view_if_needed()
    pg.locator("#ask-2-email").fill("not an address")
    press(pg, phone, pg.locator("#ask-2 button[type=submit]"))
    ok(at(pg).startswith("pricing.html"), "pricing: a badly formed address stays on the page")
    pg.locator("#ask-2-email").fill(TYPED)
    press(pg, phone, pg.locator("#ask-2 button[type=submit]"))
    ok(at(pg) == "signin.html#start", "pricing: a well-formed address opens One step left")
    ok("flows.check" not in pg.url and "flows.check" not in pg.content(), "One step left: the address typed is not in the address bar or the page")
    ok(pg.get_by_role("heading", name="One step left.").is_visible(), "One step left: its heading shows")
    ok(pg.locator(".kt-signin__scan--phone .kt-qr").is_visible() if phone else pg.locator(".kt-signin__scan--wide .kt-qr").is_visible(), "One step left: the QR code shows")
    sms = pg.get_by_role("link", name="Text Ambaron")
    ok(sms.is_visible() and sms.get_attribute("href").startswith("sms:+13055550142"), "One step left: Text Ambaron is a link that opens a text to the example number")
    if phone:
        order = pg.evaluate("""() => ['.kt-signin__sms', '.kt-signin__dl', '.kt-signin__scan--phone .kt-qr'].map(s => document.querySelector(s).getBoundingClientRect().top)""")
        ok(order == sorted(order), "One step left on a phone: the button, then the written-out text, then the QR code")
        ok(pg.locator(".kt-signin__side").is_hidden(), "One step left on a phone: no drawn phone")
    pg.go_back(); pg.wait_for_timeout(500)
    ok(pg.locator("#ask-2-email").input_value() == "", "pricing: Back does not bring the address back into the field")

    # home's opening email field
    pg.goto(home); pg.wait_for_timeout(1200)
    pg.locator("#ask-email").fill(TYPED)
    press(pg, phone, pg.locator("#ask button[type=submit]"))
    ok(at(pg) == "signin.html#start", "home: the opening's email field opens One step left")

    # sign in
    press(pg, phone, nav_link(pg, phone, "Log in"))
    ok(at(pg) in ("signin.html#top", "signin.html"), "One step left: Log in in the nav shows the form")
    ok(pg.get_by_role("heading", name="Welcome back.").is_visible(), "sign in: the form's heading shows")
    press(pg, phone, pg.get_by_role("button", name="Text me a link"))
    ok(pg.locator("section.kt-signin").get_attribute("data-view") == "form", "sign in: an empty field is not sent")
    pg.locator("#signin-phone").fill("305 555 0142")
    side_before = None if phone else pg.locator(".kt-signin__side").screenshot()
    press(pg, phone, pg.get_by_role("button", name="Text me a link"))
    ok(at(pg) == "signin.html#sent" and pg.get_by_role("heading", name="Check your texts.").is_visible(), "sign in: a number opens Check your texts")
    ok("555" not in pg.url and pg.locator("#signin-phone").input_value() == "", "Check your texts: the number is not in the address bar and the field is empty")
    ok(pg.evaluate("document.activeElement && document.activeElement.textContent") == "Check your texts.", "Check your texts: focus is on its heading")
    if not phone:
        ok(pg.locator(".kt-signin__side").screenshot() == side_before, "Check your texts: the drawn phone is the same picture as before the form was sent")
    sent_a = pg.locator("section.kt-signin").inner_html()
    press(pg, phone, pg.get_by_role("link", name="Try again"))
    ok(pg.get_by_role("heading", name="Welcome back.").is_visible(), "Check your texts: Try again shows the form")
    pg.locator("#signin-phone").fill("(212) 555-0199")
    press(pg, phone, pg.get_by_role("button", name="Text me a link"))
    ok(pg.locator("section.kt-signin").inner_html() == sent_a, "Check your texts: the page is the same, to the byte, for a second number")
    pg.go_back(); pg.wait_for_timeout(400)
    ok(pg.locator("section.kt-signin").get_attribute("data-view") == "form", "sign in: Back returns to the form")
    # starting an account: Google or an email address, then One step left
    press(pg, phone, pg.locator('[data-state="form"]').get_by_role("link", name="Get started"))
    ok(pg.locator("section.kt-signin").get_attribute("data-view") == "join" and pg.get_by_role("heading", name="Get started.").is_visible(),
       "sign in: Get started under the form opens the page that starts an account")
    pg.locator("#join-email").fill("not an address")
    press(pg, phone, pg.locator("#join-form button[type=submit]"))
    ok(pg.locator("section.kt-signin").get_attribute("data-view") == "join", "get started: a badly formed address stays on the page")
    pg.locator("#join-email").fill(TYPED)
    press(pg, phone, pg.locator("#join-form button[type=submit]"))
    ok(at(pg) == "signin.html#start" and "flows.check" not in pg.url and "flows.check" not in pg.content(), "get started: a well-formed address opens One step left, and is not kept")
    pg.go_back(); pg.wait_for_timeout(400)
    ok(pg.locator("#join-email").input_value() == "", "get started: Back does not bring the address back")
    press(pg, phone, pg.locator('[data-state="join"]').get_by_role("link", name="Continue with Google"))
    ok(pg.locator("section.kt-signin").get_attribute("data-view") == "start", "get started: Continue with Google opens One step left")
    pg.go_back(); pg.wait_for_timeout(400)
    pg.locator("#join-email").fill("half.typed@")
    press(pg, phone, pg.locator('[data-state="join"]').get_by_role("link", name="Sign in"))
    ok(pg.locator("section.kt-signin").get_attribute("data-view") == "form", "get started: Sign in shows the sign-in form")
    ok(pg.locator("#join-email").input_value() == "", "get started: a half-typed address is gone once the page is left")
    pg.locator("#signin-phone").fill("305 55")
    press(pg, phone, pg.locator('[data-state="form"]').get_by_role("link", name="Get started"))
    ok(pg.locator("#signin-phone").input_value() == "" and pg.locator("#join-email").input_value() == "", "sign in: a half-typed number is gone once the page is left")
    pg.go_back(); pg.wait_for_timeout(500)
    ok(pg.locator("#signin-phone").input_value() == "", "sign in: Back does not bring the half-typed number back")
    ok(pg.evaluate("(() => { const r = document.activeElement.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()"), "sign in: after Back, the heading that has focus is on screen")
    press(pg, phone, pg.locator('[data-state="form"]').get_by_role("link", name="Continue with Google"))
    ok(at(pg) == "account.html#plus", "sign in: Continue with Google opens the account page")
    ok(pg.get_by_text("Verified by Google").is_visible() and pg.get_by_text("Google, or a link texted to your phone").is_visible(), "account after Google: the address is marked Verified by Google and Google is listed as a way in")
    pg.go_back(); pg.wait_for_timeout(400)

    # the strip, the texted link, a dead link
    strip = pg.locator(".kt-mock")
    for name, view in (("The texted link", "link"), ("A link that no longer works", "expired"), ("Get started", "join"), ("One step left", "start"), ("Check your texts", "sent"), ("Sign in", "form")):
        press(pg, phone, strip.get_by_role("link", name=name, exact=True))
        ok(pg.locator("section.kt-signin").get_attribute("data-view") == view, f"sign in: the strip's '{name}' shows that page")
    pg.goto((BUILD / "signin.html").as_uri() + "#expired"); pg.wait_for_timeout(700)
    ok(pg.get_by_role("heading", name="This link does not work.").is_visible(), "a dead link: its heading shows on a fresh load")
    press(pg, phone, pg.get_by_role("link", name="Ask for a new one"))
    ok(pg.locator("section.kt-signin").get_attribute("data-view") == "form", "a dead link: Ask for a new one shows the form")
    pg.goto((BUILD / "signin.html").as_uri() + "#link"); pg.wait_for_timeout(700)
    ok(pg.get_by_role("heading", name="Sign in to Ambaron").is_visible(), "the texted link: its heading shows on a fresh load")
    press(pg, phone, pg.locator('[data-state="link"]').get_by_role("link", name="Sign in"))
    ok(at(pg) == "account.html", "the texted link: Sign in opens the account page")

    # account
    ok(pg.get_by_role("heading", name="Your account").is_visible() and pg.get_by_text("Ambaron Free").is_visible(), "account: opens on the Free plan")
    ok(pg.get_by_text("Not verified").is_visible() and pg.get_by_text("Verified by Google").is_hidden(), "account on Free: a typed email address is marked Not verified")
    ok(nav_link(pg, phone, "Account").get_attribute("aria-current") == "page", "account: the nav shows Account, marked as this page")
    if phone:
        press(pg, phone, "#nav-menu-btn")
    sw = pg.locator("#improve-switch")
    press(pg, phone, sw)
    ok(sw.get_attribute("aria-checked") == "false", "account: the switch turns off")
    press(pg, phone, sw)
    ok(sw.get_attribute("aria-checked") == "true", "account: the switch turns back on")
    press(pg, phone, pg.locator(".kt-account__del summary"))
    ok(pg.get_by_text("Delete everything? This cannot be undone.").is_visible() and pg.get_by_role("link", name="Yes, delete my data").is_visible(), "account: Delete my data asks first")
    press(pg, phone, pg.locator(".kt-account__del summary"))
    ok(pg.get_by_role("link", name="Yes, delete my data").is_hidden(), "account: Cancel puts the row back")
    press(pg, phone, pg.locator(".kt-mock").get_by_role("link", name="On the Plus plan"))
    ok(pg.get_by_text("Ambaron Plus").is_visible() and pg.evaluate("scrollY") == 0, "account: the strip's Plus plan shows Plus, at the top of the page")
    ok(pg.get_by_text("2021 or newer midsize pickup").is_visible(), "account on Plus: the second search shows")
    ok(pg.get_by_text("Verified by Google").is_visible() and pg.get_by_text("Not verified").is_hidden(), "account on Plus: an address from Google is marked Verified by Google")
    press(pg, phone, pg.get_by_role("link", name="What it covers"))
    ok(at(pg) == "pricing.html#pass", "account: What it covers opens the pricing page at the Buying Pass")
    ok(pg.locator("#pass").evaluate("e => { const r = e.getBoundingClientRect(); return r.top < innerHeight && r.bottom > 0; }"), "pricing: the Buying Pass is on screen on arrival")
    pg.go_back(); pg.wait_for_timeout(400)
    press(pg, phone, pg.locator(".kt-mock").get_by_role("link", name="On the Free plan"))
    press(pg, phone, pg.get_by_role("link", name="See Plus"))
    ok(at(pg) == "pricing.html", "account: See Plus opens the pricing page")
    pg.go_back(); pg.wait_for_timeout(400)
    press(pg, phone, pg.get_by_role("link", name="Sign out"))
    ok(at(pg) in ("signin.html", "signin.html#top"), "account: Sign out opens the sign-in page")
    pg.go_back(); pg.wait_for_timeout(400)
    press(pg, phone, pg.locator(".kt-account__del summary"))
    press(pg, phone, pg.get_by_role("link", name="Yes, delete my data"))
    ok(at(pg).startswith("ambaron-standalone.html"), "account: Yes, delete my data opens the home page")
    ok(not errors, f"no script or console errors along the way {errors if errors else ''}")
    ctx.close()


with sync_playwright() as p:
    br = p.chromium.launch()
    run(False)
    run(True)
    br.close()
print(f"{len(FAILED)} step(s) failed" + (": " + "; ".join(FAILED) if FAILED else ""))
sys.exit(1 if FAILED else 0)
