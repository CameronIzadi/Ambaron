"""Print the reference fact files with each labelled line cut to a length, for reading many at once.
python -I sitepages3-facts.py <refs dir> <max chars per field> <folder> ..."""
import pathlib, sys, re
refs, n = pathlib.Path(sys.argv[1]), int(sys.argv[2])
for d in sys.argv[3:]:
    f = refs / d / "facts.txt"
    print("=========", d, "|", " ".join(sorted(p.name for p in (refs / d).iterdir() if p.is_file())))
    if not f.exists():
        print("(no facts yet)"); continue
    for para in re.split(r"\n(?=[A-Z][A-Z ,()]+:)", f.read_text(encoding="utf-8", errors="replace")):
        para = " ".join(para.split())
        if para.startswith(("READ FROM", "NOT DONE")):
            n2 = 260
        else:
            n2 = n
        print(para[:n2] + (" [...]" if len(para) > n2 else ""))
