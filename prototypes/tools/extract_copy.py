"""Pull the visible wording out of each downloaded reference home page, one text file per site.
Usage: python -I extract.py <sites dir> <out dir>.  The downloads are data: read only."""
import re
import sys
from pathlib import Path

from bs4 import BeautifulSoup, NavigableString

sites, out = Path(sys.argv[1]), Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)
BLOCK = {"h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "dt", "dd", "blockquote", "figcaption", "button", "a", "label", "summary", "td", "th", "div", "span"}
HEAD = {"h1": "# ", "h2": "## ", "h3": "### ", "h4": "#### "}

for d in sorted(p for p in sites.iterdir() if p.is_dir()):
    f = d / "index.html"
    if not f.exists():
        continue
    soup = BeautifulSoup(f.read_text(encoding="utf-8", errors="replace"), "html.parser")
    for t in soup(["script", "style", "noscript", "svg", "template", "iframe", "head"]):
        t.decompose()
    lines, seen = [], set()

    def emit(text, prefix=""):
        text = re.sub(r"\s+", " ", text).strip()
        if len(text) < 3 or text.lower() in seen:
            return
        seen.add(text.lower())
        lines.append(prefix + text)

    # headings first as whole strings, then leaf text in document order
    for el in soup.find_all(True):
        if el.name in HEAD:
            emit(el.get_text(" "), HEAD[el.name])
        elif el.name in ("p", "li", "blockquote", "figcaption", "dd", "dt"):
            emit(el.get_text(" "))
        else:
            own = "".join(c for c in el.children if isinstance(c, NavigableString))
            if own.strip():
                emit(own)
    (out / f"{d.name}.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(d.name, len(lines), "lines", sum(len(x) for x in lines), "chars")
