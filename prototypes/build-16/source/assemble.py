"""Assembles build 12: base.css + sections/*.html (in name order) -> ../ambaron.html (the fragment the artifact
host wraps) and ../ambaron-standalone.html (a complete page for opening locally or sending as a file).
Sections refer to images as @@name@@; each token becomes a data URI of ../assets/<name>.jpg.
Run: python assemble.py"""
import base64
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ASSETS = HERE.parent / "assets"
FONTS = ('<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500&family=Inter:wght@400;500;600'
         '&family=Newsreader:opsz,wght@6..72,400;6..72,500&display=swap">\n')


def inline_images(text, where):
    def uri(m):
        f = ASSETS / f"{m.group(1)}.jpg"
        if not f.exists():
            sys.exit(f"{where}: no asset for @@{m.group(1)}@@")
        return "data:image/jpeg;base64," + base64.b64encode(f.read_bytes()).decode("ascii")
    return re.sub(r"@@([a-z0-9-]+)@@", uri, text)


def build():
    css = (HERE / "base.css").read_text(encoding="utf-8").rstrip() + "\n"
    sections = sorted((HERE / "sections").glob("*.html"))
    body = "".join(f"\n<!-- {p.name} -->\n{inline_images(p.read_text(encoding='utf-8').strip(), p.name)}\n" for p in sections)
    head = '<meta name="claude:viewport-fit-sides" content="cover">\n' + FONTS
    fragment = "<title>Ambaron Mock Website</title>\n" + head + "<style>\n" + css + "</style>\n" + body
    (HERE.parent / "ambaron.html").write_text(fragment, encoding="utf-8", newline="\n")
    standalone = ('<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n'
                  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n<title>Ambaron</title>\n'
                  + head + "<style>body{margin:0}img{max-width:100%}</style>\n<style>\n" + css + "</style>\n</head>\n<body>\n" + body + "\n</body>\n</html>\n")
    (HERE.parent / "ambaron-standalone.html").write_text(standalone, encoding="utf-8", newline="\n")
    print(f"Assembled {len(sections)} sections: {[p.name for p in sections]} -> ambaron.html ({len(fragment.encode('utf-8')) // 1024} KB)")


if __name__ == "__main__":
    build()
