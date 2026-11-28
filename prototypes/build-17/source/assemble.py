"""Assembles build 17: four pages from base.css, the shared parts in shared/ and each page's own parts.

For every page it writes a complete file one folder up, for opening locally or sending as a file
(ambaron-standalone.html, pricing.html, signin.html, account.html), and the fragment the artifact host
wraps (../ambaron.html for the home page, as before, and ../fragments/<page>.html for the others).

Parts refer to images as @@name@@: each becomes a data URI of ../assets/<name>.jpg.
Parts link to pages as @@href:page@@ or @@href:page#anchor@@. In a complete file that is the other file's
name. In a fragment it is that page's published address from links.json, when there is one.
@@href:start@@ is the email field: the page's own where it has one, the home page's otherwise.
A part can keep markup for some pages only: <!--@if flag-->...<!--@end--> and <!--@if !flag-->...<!--@end-->.
A page's flags are its name and whatever its entry in PAGES adds.

Run: python assemble.py"""
import base64
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BUILD = HERE.parent
ASSETS = BUILD / "assets"
FONTS = ('<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500&family=Inter:wght@400;500;600'
         '&family=Newsreader:opsz,wght@6..72,400;6..72,500&display=swap">\n')

# name -> the complete file, the fragment, the two titles, the parts in order ("*" is every file of a
# folder in name order; "<main>" and "</main>" are written as they stand) and the page's extra flags.
PAGES = {
    "home": dict(file="ambaron-standalone.html", fragment="ambaron.html", title="Ambaron", artifact_title="Ambaron Mock Website",
                 parts=["shared/nav.html", "<main>", "sections/*", "shared/close.html", "</main>", "shared/foot.html"],
                 flags={"has-close"}),
    "pricing": dict(file="pricing.html", fragment="fragments/pricing.html", title="Pricing | Ambaron", artifact_title="Ambaron Pricing Page",
                    parts=["shared/nav.html", "<main>", "pages/pricing/*", "shared/close.html", "</main>", "shared/foot.html"],
                    flags={"has-close"}),
    "signin": dict(file="signin.html", fragment="fragments/signin.html", title="Sign in | Ambaron", artifact_title="Ambaron Sign-in Pages",
                   parts=["shared/nav.html", "<main>", "pages/signin/*", "</main>", "shared/foot.html"],
                   flags={"plain"}),
    "account": dict(file="account.html", fragment="fragments/account.html", title="Your account | Ambaron", artifact_title="Ambaron Account Page",
                    parts=["shared/nav.html", "<main>", "pages/account/*", "</main>", "shared/foot.html"],
                    flags={"plain", "signed-in"}),
}


def inline_images(text, where):
    def uri(m):
        f = ASSETS / f"{m.group(1)}.jpg"
        if not f.exists():
            sys.exit(f"{where}: no asset for @@{m.group(1)}@@")
        return "data:image/jpeg;base64," + base64.b64encode(f.read_bytes()).decode("ascii")
    return re.sub(r"@@([a-z0-9-]+)@@", uri, text)


def published():
    """The pages' published addresses. Each is written into markup and into a script, so only a plain
    claude.ai artifact address is taken."""
    f = HERE / "links.json"
    urls = json.loads(f.read_text(encoding="utf-8")) if f.exists() else {}
    for name, url in urls.items():
        if name not in PAGES or not re.fullmatch(r"https://claude\.ai/[A-Za-z0-9/_-]+", url):
            sys.exit(f"links.json: {name!r} is not a page with a claude.ai artifact address")
    return urls


def keep_for(text, flags, where):
    """Drops the <!--@if flag--> blocks that are not for this page and the markers of the ones that are."""
    known = set(PAGES) | {f for p in PAGES.values() for f in p["flags"]}

    def block(m):
        flag = m.group(1)
        if flag.lstrip("!") not in known:
            sys.exit(f"{where}: no page or flag called {flag.lstrip('!')!r}")
        wanted = flag[1:] not in flags if flag.startswith("!") else flag in flags
        return m.group(2) if wanted else ""
    # innermost blocks first, so a block can sit inside another
    inner = re.compile(r"<!--@if (!?[a-z-]+)-->((?:(?!<!--@if ).)*?)<!--@end-->", re.S)
    out, n = inner.subn(block, text)
    while n:
        out, n = inner.subn(block, out)
    if "<!--@" in out:
        sys.exit(f"{where}: an @if block is not closed")
    return out


def link(text, page, kind, where):
    """Fills @@href:...@@. kind is "file" for a complete file and "fragment" for the artifact host."""
    urls = published()

    def href(m):
        target, _, anchor = m.group(1).partition("#")
        if target == "start":
            if "has-close" in PAGES[page]["flags"]:
                return "#start" if page == "home" else "#close"
            target, anchor = "home", "start"
        if target not in PAGES:
            sys.exit(f"{where}: no page called {target!r}")
        if target == page:
            return "#" + (anchor or "top")
        base = urls.get(target) if kind == "fragment" else None
        return (base or PAGES[target]["file"]) + ("#" + anchor if anchor else "")
    return re.sub(r"@@href:([a-z]+(?:#[a-z0-9-]+)?)@@", href, text)


def part(path, page, kind):
    """One part of a page, ready to write: its blocks chosen, its links and its images filled."""
    text = (HERE / path).read_text(encoding="utf-8").strip()
    text = keep_for(text, {page} | PAGES[page]["flags"], path)
    text = link(text, page, kind, path)
    bad = re.search(r"@@href:[^@]*@@", text)
    if bad:
        sys.exit(f"{path}: cannot read the link {bad.group(0)!r}")
    return inline_images(text, path)


def paths_of(page):
    out = []
    for p in PAGES[page]["parts"]:
        if p.endswith("/*"):
            found = sorted((HERE / p[:-2]).glob("*.html"))
            if not found:
                sys.exit(f"{page}: nothing in {p}")
            out += [f.relative_to(HERE).as_posix() for f in found]
        else:
            out.append(p)
    return out


def body_of(page, kind):
    out = []
    for p in paths_of(page):
        out.append(f"\n{p}\n" if p in ("<main>", "</main>") else f"\n<!-- {p} -->\n{part(p, page, kind)}\n")
    return "".join(out)


def complete(title, css, body):
    head = '<meta name="claude:viewport-fit-sides" content="cover">\n' + FONTS
    return ('<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n'
            '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n<title>' + title + '</title>\n'
            + head + "<style>body{margin:0}img{max-width:100%}</style>\n<style>\n" + css + "</style>\n</head>\n<body>\n" + body + "\n</body>\n</html>\n")


def build(only=None):
    css = (HERE / "base.css").read_text(encoding="utf-8").rstrip() + "\n"
    head = '<meta name="claude:viewport-fit-sides" content="cover">\n' + FONTS
    urls = published()
    for name, page in PAGES.items():
        if only and name not in only:
            continue
        if not all((HERE / p[:-2]).is_dir() for p in page["parts"] if p.endswith("/*")):
            print(f"{name}: skipped, its parts are not written yet")
            continue
        fragment = f"<title>{page['artifact_title']}</title>\n" + head + "<style>\n" + css + "</style>\n" + body_of(name, "fragment")
        f = BUILD / page["fragment"]
        f.parent.mkdir(exist_ok=True)
        f.write_text(fragment, encoding="utf-8", newline="\n")
        (BUILD / page["file"]).write_text(complete(page["title"], css, body_of(name, "file")), encoding="utf-8", newline="\n")
        note = "" if name in urls else "  (no address in links.json: its fragment's links to it are file names)"
        print(f"{name}: {len(paths_of(name))} parts -> {page['file']} and {page['fragment']} ({len(fragment.encode('utf-8')) // 1024} KB){note}")


if __name__ == "__main__":
    build(set(sys.argv[1:]))
