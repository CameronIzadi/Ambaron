"""Pictures of the website as the running server sends it.

Reads the walk that app/scripts/site-walk.ts writes (the server's address, a texted sign-in
link, a signed-in buyer's cookie, the Google start addresses) and takes a picture of each page
state at each size, in Chromium through Playwright, against that server only.

    python -I prototypes/tools/site_walk.py <walk.json> <out dir>
        [--sizes 1440x900,1280x720] [--pages signup,signin,...] [--phone 390|landscape]
        [--reduced-motion] [--wait 3.2] [--full]

Every request to a host that is not this machine is aborted before anything loads, and counted
and printed. Each page state is loaded once in a browser context of its own, so no state's
cookies reach another; then for each size the viewport is set, the fonts are waited for and then
--wait seconds for the arrival animations, and <page>-<W>x<H>.png is saved (the viewport only;
with --full also <page>-<W>x<H>-full.png). With --phone W the context is a touch phone
(is_mobile, has_touch, device scale 3, an iPhone's user agent) at W by 844, or 844 by 390 for --phone landscape, and the
pictures are whole pages named <page>-phone-<W>.png (or -phone-landscape.png).

<out dir>/facts.json holds, for every page and size, the page's scrollWidth against the
viewport's width, and once a page: how many <script> and <style> elements and style attributes
the served HTML holds, and its Content-Security-Policy and Cache-Control headers. A state that
is a plain GET is fetched again with the context's request API for that; a state reached by a
form's POST or by redirects is read from the browser's own answer, so no form is sent twice.
It also lists every stylesheet, font or picture that answered 400 or more or failed to load
(`failed_files`), since such a page shows unstyled. Runs into one folder add to one facts.json
(a phone's sizes are keyed phone-<W>).
"""

import argparse
import json
import re
import sys
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

PHONE_AGENT = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
)
LOCAL_HOSTS = {"127.0.0.1", "localhost", "[::1]", "::1"}
ALL_PAGES = [
    "signup",
    "signin",
    "step",
    "asked",
    "dead",
    "link",
    "google-step",
    "google-failed",
    "home",
    "pricing",
    "calculator",
    "privacy",
    "terms",
    "account",
]
PUBLIC_PATHS = {
    "signup": "/signup",
    "signin": "/signin",
    "home": "/",
    "pricing": "/pricing",
    "calculator": "/calculator",
    "privacy": "/privacy",
    "terms": "/terms",
}


def parse_sizes(text):
    sizes = []
    for part in text.split(","):
        match = re.fullmatch(r"\s*(\d{3,4})x(\d{3,4})\s*", part)
        if not match:
            raise SystemExit(f"site_walk: a size is width x height, like 1440x900: {part!r}")
        sizes.append((int(match.group(1)), int(match.group(2))))
    return sizes


def is_local(url):
    parts = urlsplit(url)
    if parts.scheme in ("data", "blob", "about"):
        return True
    return parts.scheme in ("http", "https") and (parts.hostname or "") in LOCAL_HOSTS


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """The refresh is one request to the walk's own server: an answer that points elsewhere is refused."""

    def redirect_request(self, *args, **kwargs):
        return None


def local_paths(value, where="walk"):
    """Every address in the walk is a path on its own server: none names a host."""
    if isinstance(value, dict):
        for key, inner in value.items():
            if key not in ("base", "buyerCookie"):
                local_paths(inner, f"{where}.{key}")
    elif isinstance(value, str) and value.startswith(("/", "http:", "https:")):
        if not value.startswith("/") or value.startswith("//") or "\\" in value:
            raise SystemExit(f"site_walk: {where} is not a path on the walk's own server")


def load_walk(path):
    walk = json.loads(Path(path).read_text(encoding="utf-8"))
    base = walk["base"]
    if not is_local(base):
        raise SystemExit("site_walk: the walk's server is not on this machine")
    # A texted link lives ten minutes: the server hands out one made in the last five. The answer
    # is also the proof that the server at this address is the walk's own and no other program's
    # that has taken its port since: without it no page is opened and no form is sent.
    refresh = walk.get("refresh")
    if not isinstance(refresh, str) or not refresh.startswith("/") or refresh.startswith("//"):
        raise SystemExit("site_walk: the walk names no address to refresh it from")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
    try:
        with opener.open(base + refresh, timeout=60) as answer:
            fresh = json.loads(answer.read().decode("utf-8"))
    except (OSError, ValueError) as error:
        raise SystemExit(
            f"site_walk: the walk's server did not answer at {base} ({error.__class__.__name__}); "
            "start app/scripts/site-walk.ts again"
        ) from None
    if not isinstance(fresh, dict) or fresh.get("base") != base:
        raise SystemExit("site_walk: the server at the walk's address is not the walk's own")
    local_paths(fresh)
    return fresh


def scan_html(html):
    return {
        "script": len(re.findall(r"<script\b", html, re.I)),
        "style_element": len(re.findall(r"<style\b", html, re.I)),
        "style_attribute": len(re.findall(r"<[^>]*\sstyle\s*=", html, re.I)),
    }


class Blocker:
    def __init__(self):
        self.blocked = []

    def __call__(self, route):
        url = route.request.url
        if is_local(url):
            route.continue_()
        else:
            self.blocked.append(url)
            print(f"site_walk: blocked a request to another host: {url}")
            route.abort()


def reach(page, key, walk, base):
    """Loads one page state. Returns (response to read the HTML from, how it was reached)."""
    if key in PUBLIC_PATHS:
        response = page.goto(base + PUBLIC_PATHS[key], wait_until="load")
        return response, "get", PUBLIC_PATHS[key]
    if key == "account":
        response = page.goto(base + "/account", wait_until="load")
        return response, "get", "/account"
    if key == "dead":
        response = page.goto(base + walk["deadLink"], wait_until="load")
        return response, "get", walk["deadLink"]
    if key == "link":
        # GET only: the button is never pressed here, so the link stays unused.
        response = page.goto(base + walk["textedLink"], wait_until="load")
        return response, "get", walk["textedLink"]
    if key == "google-failed":
        response = page.goto(base + walk["googleFailed"], wait_until="load")
        return response, "get", walk["googleFailed"]
    if key == "google-step":
        # Through the stand-in Google: start, its page that agrees at once, the callback, /account.
        response = page.goto(base + walk["googleStart"]["signup"], wait_until="load")
        return response, "browser", "/account"
    if key == "step":
        page.goto(base + "/signup", wait_until="load")
        page.fill('input[name="email"]', walk.get("signUpEmail", "walk.signup@example.com"))
        with page.expect_navigation(wait_until="load") as navigation:
            page.locator('form[action="/signup"] button[type="submit"], form[action="/signup"] button').first.click()
        return navigation.value, "browser", "/signup (POST)"
    if key == "asked":
        page.goto(base + "/signin", wait_until="load")
        page.fill('input[name="phone"]', walk.get("askedPhone", "(305) 555-0199"))
        with page.expect_navigation(wait_until="load") as navigation:
            page.locator('form[action="/signin"] button[type="submit"], form[action="/signin"] button').first.click()
        return navigation.value, "browser", "/signin (POST)"
    raise SystemExit(f"site_walk: no such page key: {key}")


def served(context, response, how, base, path):
    """The served HTML and headers: fetched again for a plain GET, else the browser's answer."""
    if how == "get":
        again = context.request.get(base + path, max_redirects=0, fail_on_status_code=False)
        html, headers, status = again.text(), again.headers, again.status
    else:
        html = response.text() if response else ""
        headers = response.headers if response else {}
        status = response.status if response else None
    return {
        "status": status,
        "url_path": path,
        "counts": scan_html(html),
        "csp": headers.get("content-security-policy"),
        "cache_control": headers.get("cache-control"),
    }


def settle(page, wait):
    page.evaluate("document.fonts.ready.then(() => true)")
    page.wait_for_timeout(int(wait * 1000))


def widths(page):
    return page.evaluate(
        "({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth,"
        " clientWidth: document.documentElement.clientWidth })"
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("walk")
    parser.add_argument("out")
    parser.add_argument("--sizes", default="1440x900")
    parser.add_argument("--pages", default=",".join(ALL_PAGES))
    parser.add_argument("--phone", help="a width (390) or 'landscape' (844 by 390)")
    parser.add_argument("--reduced-motion", action="store_true")
    parser.add_argument("--wait", type=float, default=3.2)
    parser.add_argument("--full", action="store_true")
    options = parser.parse_args()

    pages = [key.strip() for key in options.pages.split(",") if key.strip()]
    unknown = [key for key in pages if key not in ALL_PAGES]
    if unknown:
        raise SystemExit(f"site_walk: unknown page keys {unknown}; known: {ALL_PAGES}")
    walk = load_walk(options.walk)
    base = walk["base"].rstrip("/")
    out = Path(options.out)
    out.mkdir(parents=True, exist_ok=True)

    if options.phone:
        if options.phone == "landscape":
            sizes, phone_name = [(844, 390)], "landscape"
        elif options.phone.isdigit():
            sizes, phone_name = [(int(options.phone), 844)], options.phone
        else:
            raise SystemExit("site_walk: --phone takes a width, like 390, or 'landscape'")
    else:
        sizes, phone_name = parse_sizes(options.sizes), None

    blocker = Blocker()
    facts = {"base": base, "phone": phone_name, "pages": {}}
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            # Every request that is not to this machine goes to a proxy that is not there, so it
            # fails in the browser itself: a redirect's destination and a worker's request too,
            # which the route below is never asked about.
            proxy={"server": "http://127.0.0.1:9", "bypass": "127.0.0.1,localhost,[::1]"},
            args=[
                "--disable-background-networking",
                "--disable-component-update",
                "--disable-sync",
                "--no-first-run",
                "--disable-domain-reliability",
            ]
        )
        try:
            for key in pages:
                first_w, first_h = sizes[0]
                context_options = {
                    "viewport": {"width": first_w, "height": first_h},
                    "reduced_motion": "reduce" if options.reduced_motion else "no-preference",
                    "service_workers": "block",
                }
                if phone_name:
                    # A phone's own name for itself, so that a page the server arranges for a phone
                    # ("One step left" puts the button before the code to scan) is the one drawn.
                    context_options.update(
                        is_mobile=True, has_touch=True, device_scale_factor=3, user_agent=PHONE_AGENT
                    )
                context = browser.new_context(**context_options)
                context.route("**/*", blocker)
                if key == "account":
                    cookie = walk["buyerCookie"]
                    context.add_cookies(
                        [
                            {
                                "name": cookie["name"],
                                "value": cookie["value"],
                                "domain": cookie.get("domain", urlsplit(base).hostname),
                                "path": cookie.get("path", "/"),
                                "httpOnly": bool(cookie.get("httpOnly", True)),
                                "secure": bool(cookie.get("secure", False)),
                                "sameSite": cookie.get("sameSite", "Lax"),
                            }
                        ]
                    )
                page = context.new_page()
                # A stylesheet, font or picture that fails leaves the page unstyled: listed.
                missing = []
                page.on(
                    "response",
                    lambda answer, missing=missing: missing.append(f"{answer.status} {urlsplit(answer.url).path}")
                    if answer.status >= 400 and answer.request.resource_type != "document"
                    else None,
                )
                page.on(
                    "requestfailed",
                    lambda request, missing=missing: missing.append(f"failed {urlsplit(request.url).path}")
                    if is_local(request.url)
                    else None,
                )
                try:
                    response, how, path = reach(page, key, walk, base)
                    record = served(context, response, how, base, path)
                    record["final_url_path"] = urlsplit(page.url).path
                    record["sizes"] = {}
                    for width, height in sizes:
                        page.set_viewport_size({"width": width, "height": height})
                        settle(page, options.wait)
                        if phone_name:
                            name = f"{key}-phone-{phone_name}"
                            page.screenshot(path=str(out / f"{name}.png"), full_page=True)
                        else:
                            name = f"{key}-{width}x{height}"
                            page.screenshot(path=str(out / f"{name}.png"))
                            if options.full:
                                page.screenshot(path=str(out / f"{name}-full.png"), full_page=True)
                        measured = widths(page)
                        measured["overflows"] = measured["scrollWidth"] > measured["innerWidth"]
                        size_key = f"phone-{phone_name}" if phone_name else f"{width}x{height}"
                        record["sizes"][size_key] = measured
                    record["failed_files"] = missing
                    facts["pages"][key] = record
                    print(
                        f"site_walk: {key}: {record['status']} at {record['final_url_path']}, "
                        f"scripts {record['counts']['script']}, styles {record['counts']['style_element']}, "
                        f"style attributes {record['counts']['style_attribute']}"
                        + (f", FILES FAILED {missing}" if missing else "")
                    )
                except Exception as error:  # one state failing does not stop the others
                    facts["pages"][key] = {"error": f"{error.__class__.__name__}: {error}"}
                    print(f"site_walk: {key}: FAILED ({error.__class__.__name__}: {error})")
                finally:
                    context.close()
        finally:
            browser.close()

    facts["blocked"] = blocker.blocked
    # Runs into one folder (desktop sizes, then a phone) add to one facts.json: a page's sizes
    # are merged, and what was read this run replaces the rest of its record.
    facts_file = out / "facts.json"
    if facts_file.exists():
        try:
            earlier = json.loads(facts_file.read_text(encoding="utf-8"))
        except ValueError:
            earlier = {}
        for key, record in facts["pages"].items():
            before = earlier.get("pages", {}).get(key, {})
            if "sizes" in record and "sizes" in before:
                record["sizes"] = {**before["sizes"], **record["sizes"]}
        facts["pages"] = {**earlier.get("pages", {}), **facts["pages"]}
        facts["blocked"] = earlier.get("blocked", []) + blocker.blocked
    facts_file.write_text(json.dumps(facts, indent=2) + "\n", encoding="utf-8")
    print(f"site_walk: blocked requests: {len(blocker.blocked)}")
    print(f"site_walk: pictures and facts.json in {out}")
    return 1 if any("error" in record for record in facts["pages"].values()) else 0


if __name__ == "__main__":
    sys.exit(main())
