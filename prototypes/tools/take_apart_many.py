"""Run take_apart.py over a list of pages, a few at a time.

Usage: python take_apart_many.py <root dir> <list file> [jobs]
The list has one page a line: `<site> <page name> <url>`; a line starting with # is skipped. Each page is
written to <root dir>/<site>/<page name>/, and a page that already has a reading.md is left alone, so the
run can be stopped and started again. Lines are taken in order, so put first what is wanted first.
"""
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

root = Path(sys.argv[1]).resolve()
jobs = int(sys.argv[3]) if len(sys.argv) > 3 else 3
tool = Path(__file__).resolve().parent / "take_apart.py"
pages = [l.split(None, 2) for l in Path(sys.argv[2]).read_text(encoding="utf-8").splitlines() if l.strip() and not l.startswith("#")]
NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*$")
for row in pages:
    if len(row) != 3 or not NAME.match(row[0]) or not NAME.match(row[1]):
        sys.exit(f"not a `<site> <page> <url>` line with plain names: {row}")


def run(row):
    site, name, url = row
    out = root / site / name
    if (out / "reading.md").exists():
        return f"{site}/{name}: already there"
    out.mkdir(parents=True, exist_ok=True)
    try:
        p = subprocess.run([sys.executable, str(tool), str(out), url], capture_output=True, text=True, timeout=1500, encoding="utf-8", errors="replace")
        (out / "run.log").write_text(p.stdout + p.stderr, encoding="utf-8")
        return f"{site}/{name}: " + " | ".join(l for l in p.stdout.splitlines() if l[:1].isdigit())[:300]
    except subprocess.TimeoutExpired:
        return f"{site}/{name}: stopped after 25 minutes"


with ThreadPoolExecutor(jobs) as pool:
    for line in pool.map(run, pages):
        print(line, flush=True)
