"""The option pages: round two's exported pages with only the ground changed, one set for each direction.

python sitepages3-options.py <mocks folder>
Reads base-signup.html, base-signin.html, base-code.html, base-asked.html, base-step.html, base-dead.html
and writes <key>-<page>.html for every direction, with assets/bg.css (the few rules the options add:
none of this is in the app). The ground files are in assets/bg/.
"""
import pathlib, sys
root = pathlib.Path(sys.argv[1])

# key: (name, light?, photo?, {css variables})
DIRS = {
    "r2": ("Round two, as it is", False, False, None),
    "p": ("A painted dawn", True, True, dict(
        g1="p-01.jpg", g2="p-02.jpg", g3="p-03.jpg", g3b="p-03b.jpg", g4="p-04.jpg", g5="p-05.jpg", gw="p-wide.jpg",
        flat="#9fb6c7", block="linear-gradient(200deg,#f5d9bd 0%,#ecbfa6 60%,#cdb0bf 100%)", veil="rgba(24,30,48,.46)", stage="#9fb6c7")),
    "c": ("A car's surface at first light", False, True, dict(
        g1="c-01.jpg", g2="c-02.jpg", g3="c-03.jpg", g3b="c-03b.jpg", g4="c-04.jpg", g5="c-05.jpg", gw="c-wide.jpg",
        flat="#0d1326", block="linear-gradient(200deg,#f09a62 0%,#c9566a 55%,#3a3472 100%)", veil="rgba(8,10,24,.55)", stage="#0d1326")),
    "o": ("Studio models", True, True, dict(
        g1="o-01.jpg", g2="o-02.jpg", g3="o-03.jpg", g3b="o-03b.jpg", g4="o-04.jpg", g5="o-05.jpg", gw="o-wide.jpg",
        flat="#e9e3db", block="linear-gradient(200deg,#e98a64 0%,#d86f5a 100%)", veil="rgba(30,28,34,.48)", stage="#cfcac1")),
    "f": ("One dawn, in slices", False, False, dict(
        g1="f-01.svg", g2="f-02.svg", g3="f-03.svg", g3b="f-05.svg", g4="f-04.svg", g5="f-05.svg", gw="f-wide.svg",
        flat="#131235", block="linear-gradient(200deg,#fbb072 0%,#dc6558 55%,#6b3179 100%)", veil="rgba(10,9,32,.58)", stage="#131235")),
    "m": ("The lot, from above", True, False, dict(
        g1="m-01.svg", g2="m-02.svg", g3="m-03.svg", g3b="m-05.svg", g4="m-04.svg", g5="m-05.svg", gw="m-wide.svg",
        flat="#f6f3ec", block="linear-gradient(200deg,#f0683c 0%,#e98a64 100%)", veil="rgba(30,28,34,.46)", stage="#e9e5dc")),
    "h": ("The site's own skies", True, True, dict(
        g1="h-01.jpg", g2="h-02.jpg", g3="h-03.jpg", g3b="h-03b.jpg", g4="h-04.jpg", g5="h-05.jpg", gw="h-wide.jpg",
        flat="#e7e6ee", block="linear-gradient(200deg,#f6c7a6 0%,#eba894 60%,#b9a3bd 100%)", veil="rgba(26,28,40,.46)", stage="#b3aebf")),
}
EXTRA = {}   # per-direction rules added by hand below
PAGES = ["signup", "signin", "code", "asked", "step", "dead"]

css = ["/* Options for looking only: none of this is in the app. One ground family for each direction. */",
       "/* The one fix whatever the ground: the two see-through notes on the sign-in picture are given contrast. */",
       ".bg .pc-back__n3 { background: rgb(255 255 255 / 0.76); }",
       ".bg .pc-back__n1 { background: rgb(255 255 255 / 0.9); }",
       ".bg .pc--back .pc-note { -webkit-backdrop-filter: blur(16px); backdrop-filter: blur(16px); box-shadow: inset 0 0 0 1px rgb(255 255 255 / 0.55); }",
       ".bg .pc--back .pc-back__n2 { box-shadow: inset 0 0 0 2px #e6e8ec; }",
       ".bg-light .pc--back .pc-note { box-shadow: 0 0 0 1px rgb(var(--pc-shade) / 0.08), 0 10px 28px rgb(var(--pc-shade) / 0.14); }",
       ".bg-light .pc-back__list { box-shadow: 0 0 0 1px rgb(var(--pc-shade) / 0.1), 0 18px 50px rgb(var(--pc-shade) / 0.16); }",
       ".bg-photo .kt-signin__side::after { opacity: 0.0001; }"]
for k, (name, light, photo, v) in DIRS.items():
    if k.endswith("_off"):
        continue
    if not v:
        continue
    u = lambda f: f'url("bg/{f}")'
    css += [f"/* {k}: {name} */",
            "@media (min-width: 960px) {",
            f"  .bg-{k} .kt-signin__side {{ background: {v['flat']}; }}",
            f"  .bg-{k} .kt-signin__side--d-01 .kt-signin__sky {{ background-image: {u(v['g1'])}; background-position: 50% 50%; }}",
            f"  .bg-{k} .kt-signin__side--d-03 .kt-signin__sky {{ background-image: {u(v['g2'])}; background-position: 50% 50%; }}",
            f"  .bg-{k} .kt-signin__side--d-02 .kt-signin__sky {{ background-image: {u(v['g3'])}; }}",
            f"  .bg-{k} .kt-signin__side--d-06 .kt-signin__sky {{ background-image: {u(v['g4'])}; }}",
            f"  .bg-{k} .kt-signin__side--d-04 .kt-signin__sky {{ background-image: {u(v['g5'])}; }}",
            "}",
            f".bg-{k} .pc--mail {{ background: {v['flat']}; }}",
            f".bg-{k} .pc-mail__sky {{ background: {u(v['g3b'])} 50% 50% / cover no-repeat; }}",
            f".bg-{k} .pc-mail__block {{ background: {v['block']}; }}",
            f".bg-{k} .kt-signin__n {{ background: {v['stage']}; }}",
            f".bg-{k} .kt-signin__ground .kt-signin__sky {{ background-image: {u(v['gw'])}; background-position: 50% 50%; }}",
            f".bg-{k} .kt-signin__ground::after {{ background: {v['veil']}; }}"]
    css += EXTRA.get(k, [])
extra_file = root.parent.parent / "site-pages-3-kit" / "sitepages3-extra.css"
if extra_file.exists():
    css.append(extra_file.read_text(encoding="utf-8"))
(root / "assets" / "bg.css").write_text("\n".join(css) + "\n", encoding="utf-8")

for k, (name, light, photo, v) in DIRS.items():
    if k.endswith("_off"):
        continue
    for pg in PAGES:
        html = (root / f"base-{pg}.html").read_text(encoding="utf-8")
        cls = f"bg bg-{k}" + (" bg-light" if light else "") + (" bg-photo" if photo else "")
        if v:
            assert "<body" in html
            html = html.replace('<body class="', f'<body class="{cls} ', 1) if '<body class="' in html else html.replace("<body", f'<body class="{cls}"', 1)
            html = html.replace("</head>", '<link rel="stylesheet" href="assets/bg.css">\n</head>', 1)
        # links between the six pages of one direction stay inside it
        (root / f"{k}-{pg}.html").write_text(html, encoding="utf-8")
print("wrote", len(DIRS) * len(PAGES), "pages and assets/bg.css")
