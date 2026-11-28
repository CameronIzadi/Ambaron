"""Builds index.html for build 17: each new part of the pricing, sign-in and account pages beside the reference
section it was built against, with what was taken from it and what could not be traced.
Run: python capture_ours.py, then python make_sources.py"""
from html import escape
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
IMG = HERE / "img"

# page heading, then parts: (title, paragraphs, table (head, rows) or None, [(image, caption, kind)])
# kind: "ref" a reference site, "ours" build 17, "phone" build 17 on a phone (drawn narrow)
PAGES = [
    ("Pricing page", [
        ("The head and the two plans",
         ["How the plans state what you get follows the reference sites that are products you talk to: Claude, Cursor and Mistral say \"limited\" and a multiple (\"5x Pro usage\", \"4x Plus\") and print no message count, where the sites that sell metered credits (Lovable, Clay, ElevenLabs) print the number. So texts are \"Limited\" on Free and \"5x the texts of Free\" on Plus, with the counts only in the questions. Searches and checks a day are plan features and stay as numbers.",
          "Built against Granola's pricing page: a centred serif head with one line under it, then plan cards that each give the plan's name and who it is for, a hairline, the price, a full-width pill button and a checklist with a round tick per line. The second plan's list opens with \"Everything in Free, plus\", as Granola's does.",
          "Ours has two cards, not three: the Buying Pass is bought once on either plan, so it is not a third tier (your choice). Both buttons lead to the email field at the foot of the page, because an account starts on Free and Plus is bought from the thread. The line under the cards says so."],
         (["", "Granola (measured from the screenshot)", "Ambaron, build 17"], [
             ("Head", "serif, about 72px, centred, one grey line under it", "serif, 72px, centred, one line under it"),
             ("Gap from the line to the cards", "about 116px", "112px"),
             ("Card", "name and one line, hairline, price with a small unit, pill button, checklist", "the same order; prices, buttons and lists line up across the two cards"),
             ("Button", "full width, about 56px, pill", "full width, 52px, pill; outline on Free, dark on Plus"),
             ("Tick", "a pale green circle with a dark tick", "a pale green circle with a green tick, from the page's own accent"),
         ]),
         [("r-granola-plans", "Granola: pricing head and plan cards", "ref"), ("ours-pricing-head", "Ambaron, build 17", "ours")]),
        ("The Buying Pass",
         ["Built against Clay's pricing page for one thing: a single wide card directly under the row of plans, as its own object. Clay's card is a centred heading with two bullets and two buttons. Ours carries more: the price, the heading, and the six things the pass covers, from the pricing document.",
          "It is the one place on the page with colour: the home page's Dawn ground, with the six items on the frosted material of the email field. There is no button, because the pass starts in the thread. The last line says who is paid for the car."],
         None,
         [("r-clay-wide-card", "Clay: one wide card under the plans", "ref"), ("ours-pricing-pass", "Ambaron, build 17", "ours"), ("ours-pricing-pass-phone", "On a phone", "phone")]),
        ("Compare Free and Plus",
         ["Built against Granola's \"Compare plans\": a centred serif heading, one bordered table with rounded corners, a head row with the plans' names, tinted band rows that name each group, and a round tick or a short dash in each cell. Ours has two plans and sentence-case bands. It fits three columns on a 320px phone without scrolling sideways."],
         None,
         [("r-granola-compare", "Granola: Compare plans", "ref"), ("ours-pricing-compare", "Ambaron, build 17", "ours")]),
        ("Questions",
         ["Built against Granola's questions: a centred serif heading, then a list about 768px wide with a hairline between rows, each question in the serif at about 24px with a chevron at the right. Ours opens and closes without any script, and the first question starts open."],
         None,
         [("r-granola-questions", "Granola: questions", "ref"), ("ours-pricing-questions", "Ambaron, build 17", "ours"), ("ours-pricing-phone", "The page's opening on a phone", "phone")]),
    ]),
    ("Sign-in pages", [
        ("The form",
         ["Built against Claude's sign-in page: a serif heading, one line, one white rounded panel holding the field and a dark full-width button, and a rounded picture card on the right. The right side takes Lovable's idea: its own product on its own colour ground. Ours is the iPhone from the home page on the Dawn ground, showing what the sign-in text looks like.",
          "The panel opens with \"Continue with Google\" and \"or\", as Claude's and Lovable's do, above the server's own way in: the phone number, a texted link and no password. A phone gets the form alone."],
         (["", "Claude (measured from the screenshot)", "Ambaron, build 17"], [
             ("Left column", "about 450px wide, centred in its half", "420px wide, centred in its half, text aligned left as on Lovable's"),
             ("Panel", "white, about 24px corners, a 1px edge, a soft shadow", "white, 24px corners, a 1px edge, a soft shadow, 28px padding"),
             ("Button", "dark, full width", "dark pill, full width, 52px"),
             ("Picture card", "about 604 x 755, rounded", "about 533 x 780, 28px corners"),
         ]),
         [("r-claude-signin", "Claude: sign in", "ref"), ("r-lovable-signin", "Lovable: log in", "ref"), ("ours-signin-form", "Ambaron, build 17", "ours"), ("ours-signin-form-phone", "On a phone", "phone")]),
        ("Check your texts",
         ["Not traced to a screenshot. Seeing a reference site's version of this page means submitting an address on its sign-in form, which I did not do. It keeps the form's layout: the same heading position, the line, and one small line with \"Try again\".",
          "The page is the same whatever was typed and never says whether a number is known. The drawn phone is the same picture before and after the form is sent, and it does not move: an example text that arrived just after the form was sent could be read as proof that a link went out. A check sends two different numbers and compares the page byte for byte."],
         None,
         [("ours-signin-sent", "Ambaron, build 17", "ours")]),
        ("The page a texted link opens, and a link that no longer works",
         ["No reference site shows these pages publicly. They follow Harvey's sign-in for its shape: one centred column and one button. Both are opened from a text, so they are designed for a phone first: one white panel on the Dawn ground with the avatar from the thread, the heading, one line and the button.",
          "A used, expired or unknown link gets the one page, which does not say which it was."],
         None,
         [("r-harvey-signin", "Harvey: one field, one button", "ref"), ("ours-signin-link", "Ambaron, build 17: the texted link", "ours"), ("ours-signin-link-phone", "The texted link on a phone", "phone"), ("ours-signin-expired-phone", "A link that no longer works", "phone")]),
        ("Get started",
         ["Built against the same two sign-in pages, for the buyer who has no account: \"Continue with Google\", \"or\", one email field and one button. Seven of the eleven sign-in pages captured offer Google.",
          "No phone number is typed. After Google or the email field comes \"One step left\", where the buyer's first text supplies the number, so nobody can attach another person's number to an account and Ambaron never texts a number that has not texted it. The home page keeps its one email field."],
         None,
         [("ours-signin-join", "Ambaron, build 17", "ours"), ("ours-signin-join-phone", "On a phone", "phone")]),
        ("One step left",
         ["Not traced: none of the fourteen sites has a page that hands a visitor to a text message. It takes the sign-in form's layout, and its content is the server's own page: a QR code that opens the buyer's messages with the first text ready, a button that does the same on a phone, and the number and text written out for a phone that opens neither.",
          "The QR code is a real one, drawn with the package the server uses at the server's settings. It holds a made-up number and the example code from the server's notes. A wide screen gets the QR code first and a phone gets the button first, as the server does."],
         None,
         [("ours-signin-start", "Ambaron, build 17", "ours"), ("ours-signin-start-phone", "On a phone", "phone")]),
    ]),
    ("Account page", [
        ("The plan and this month's use",
         ["Built against Lovable's \"Plans & credit usage\" card, from its public help pages: the plan's name with a small outline button beside it, one line under the name, then an inner panel with the amount used at the right, a bar, a note, and rows with a label on the left and a figure on the right. Lovable's \"Need more credits?\" box under the panel is where ours puts the Buying Pass."],
         (["", "Lovable (from its help page)", "Ambaron, build 17"], [
             ("Head", "\"Lovable Pro\" with a \"Manage\" pill beside it", "\"Ambaron Free\" with \"See Plus\"; on Plus, \"Manage plan\""),
             ("Use", "\"Credits\", \"170 left\", a thick bar", "\"Texts this month\", \"12 of 30\", an 8px bar"),
             ("Rows", "label left, \"5 left\" right", "\"Saved searches\" and \"1 of 1\"; \"Listing checks\" and \"Once a day\""),
             ("Box under the panel", "\"Need more credits?\" with a button", "\"Buying Pass\", \"Not started\", a link to what it covers"),
         ]),
         [("r-lovable-plan", "Lovable: Plans & credit usage", "ref"), ("ours-account-plan", "Ambaron, build 17", "ours")]),
        ("Cars you asked Ambaron to find",
         ["Your words were \"any cars they asked to look for\". I read that as the buyer's searches, each shown as Ambaron read it back, with the cars it has shown for that search so far. If you meant the searches alone, the three small cards come out.",
          "The rows follow Granola's settings rows. Nothing here edits, pauses or deletes a search: on the server only the buyer's own text changes one, and the last line says so."],
         None,
         [("ours-account-cars", "Ambaron, build 17", "ours"), ("ours-account-phone", "On a phone, on the Plus plan", "phone")]),
        ("The conversations setting, the buyer's details, and deleting their data",
         ["Built against Granola's settings pages, from its public help pages: a small group label above one bordered card, rows with the name on the left and the value or control on the right, a switch with one sentence under its name, and a delete row with a quiet red button.",
          "The sentence beside the switch is the server's. The email address is shown with \"Not verified\" and cannot be changed here, because nothing has checked it. Delete asks first, in place."],
         None,
         [("r-granola-switch", "Granola: a switch with one sentence", "ref"), ("r-granola-rows", "Granola: rows", "ref"), ("r-granola-delete", "Granola: the delete row", "ref"), ("ours-account-rows", "Ambaron, build 17", "ours")]),
    ]),
    ("Home page", [
        ("What changed on the home page",
         ["Its links: Pricing opens the pricing page and Log in opens the sign-in page, in the bar, in the phone menu and in the footer. Its email fields: a well-formed address now leads to \"One step left\", where the mock used to say an email would follow, which the server does not send. Nothing else changed: before those two changes the rebuilt page matched build 16 pixel for pixel at 1440 and 390 wide."],
         None,
         [("ours-home-menu-phone", "The phone menu, whose links now lead somewhere", "phone")]),
    ]),
]


def img(name, alt):
    w, h = Image.open(IMG / f"{name}.jpg").size
    return f'<img src="img/{name}.jpg" alt="{escape(alt)}" width="{w}" height="{h}" loading="lazy" decoding="async">'


def figure(name, caption, kind):
    return f'<figure class="fig fig--{kind}">{img(name, caption)}<figcaption>{escape(caption)}</figcaption></figure>'


used, toc, out, n = set(), [], [], 0
for heading, parts in PAGES:
    items = []
    cards = []
    for title, paras, table, images in parts:
        n += 1
        anchor = f"part-{n}"
        items.append(f'<li><a href="#{anchor}">{escape(title)}</a></li>')
        body = "".join(f"<p>{escape(t)}</p>" for t in paras)
        tbl = ""
        if table:
            head, rows = table
            ths = "".join(f'<th scope="col">{escape(h)}</th>' for h in head)
            trs = "".join("<tr>" + f'<th scope="row">{escape(r[0])}</th>' + "".join(f"<td>{escape(c)}</td>" for c in r[1:]) + "</tr>" for r in rows)
            tbl = f'<div class="scroller" tabindex="0" role="region" aria-label="{escape(title)}"><table><thead><tr>{ths}</tr></thead><tbody>{trs}</tbody></table></div>'
        used.update(name for name, _, _ in images)
        wide = "".join(figure(*i) for i in images if i[2] != "phone")
        phones = "".join(figure(*i) for i in images if i[2] == "phone")
        figs = (f'<div class="figs">{wide}</div>' if wide else "") + (f'<div class="figs figs--phone">{phones}</div>' if phones else "")
        cards.append(f'''
<article class="part" id="{anchor}">
  <h3>{escape(title)}</h3>
  <div class="prose">{body}</div>
  {figs}
  {tbl}
</article>''')
    toc.append(f"<li>{escape(heading)}<ol>{''.join(items)}</ol></li>")
    out.append(f'<section class="page"><h2>{escape(heading)}</h2>{"".join(cards)}</section>')

page = f'''<title>Ambaron Sources</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500&family=Inter:wght@400;500;600&family=Newsreader:opsz,wght@6..72,400&display=swap">
<style>
/* Layout: one column. A page heading, then each of its parts: what it was built against, the reference beside ours, a table of what was measured. */
:root {{
  --bg: #FAF9F6; --card: #FFFFFF; --mat: #EFEDE7; --ink: #141412; --ink-2: #3A3935; --ink-3: #68655E; --line: #E4E1DA; --accent: #1E5B3C;
  --serif: "Newsreader", "Iowan Old Style", Georgia, serif;
  --sans: "Inter", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
  --mono: "Geist Mono", ui-monospace, "SF Mono", Menlo, monospace;
}}
@media (prefers-color-scheme: dark) {{
  :root:not([data-theme="light"]) {{ --bg: #141412; --card: #1C1B19; --mat: #23211E; --ink: #F2F0EA; --ink-2: #CFCBC3; --ink-3: #A39F97; --line: #2F2D29; --accent: #8FD1A4; color-scheme: dark }}
}}
:root[data-theme="dark"] {{ --bg: #141412; --card: #1C1B19; --mat: #23211E; --ink: #F2F0EA; --ink-2: #CFCBC3; --ink-3: #A39F97; --line: #2F2D29; --accent: #8FD1A4; color-scheme: dark }}
* {{ box-sizing: border-box }}
body {{ margin: 0; background: var(--bg); color: var(--ink); font: 400 16px/1.55 var(--sans); letter-spacing: -.006em; -webkit-font-smoothing: antialiased }}
p, h1, h2, h3, figure, ol {{ margin: 0 }}
a {{ color: inherit; text-decoration-color: var(--line); text-underline-offset: 3px }}
a:hover {{ text-decoration-color: currentColor }}
:focus-visible {{ outline: 2px solid var(--ink); outline-offset: 3px; border-radius: 4px }}
.wrap {{
  max-width: 1180px; margin-inline: auto; padding-block: clamp(40px, 6vw, 80px);
  padding-left: max(20px, env(safe-area-inset-left, 0px)); padding-right: max(20px, env(safe-area-inset-right, 0px));
  display: grid; gap: clamp(40px, 5vw, 64px);
}}
.wrap > * {{ min-width: 0 }}
.intro {{ display: grid; gap: 18px; max-width: 70ch }}
h1 {{ font: 400 clamp(34px, 4.4vw, 54px)/1.06 var(--serif); letter-spacing: -.018em; text-wrap: balance }}
.intro p {{ color: var(--ink-2); font-size: 17px; text-wrap: pretty }}
.intro ol {{ padding-left: 1.2em; color: var(--ink-2); display: grid; gap: 4px }}
.intro ol ol {{ margin-top: 4px; list-style: lower-alpha }}
.intro .date {{ font: 400 12.5px/1.5 var(--mono); color: var(--ink-3) }}
.page {{ display: grid; gap: clamp(40px, 5vw, 64px); padding-top: clamp(28px, 3vw, 40px); border-top: 1px solid var(--ink) }}
.page > * {{ min-width: 0 }}
h2 {{ font: 400 clamp(30px, 3.6vw, 44px)/1.1 var(--serif); letter-spacing: -.016em }}
.part {{ display: grid; gap: 20px; scroll-margin-top: 24px }}
.part > * {{ min-width: 0 }}
.part + .part {{ padding-top: clamp(28px, 3vw, 40px); border-top: 1px solid var(--line) }}
h3 {{ font: 400 clamp(23px, 2.4vw, 29px)/1.15 var(--serif); letter-spacing: -.012em; text-wrap: balance }}
.prose {{ display: grid; gap: 12px; max-width: 76ch; color: var(--ink-2) }}
.prose p {{ text-wrap: pretty }}
.scroller {{ overflow-x: auto; border: 1px solid var(--line); border-radius: 12px; background: var(--card) }}
table {{ width: 100%; min-width: 680px; border-collapse: collapse; font-size: 14.5px }}
th, td {{ padding: 11px 16px; text-align: left; vertical-align: top; border-top: 1px solid var(--line) }}
thead th {{ border-top: 0; font: 500 12.5px/1.3 var(--mono); color: var(--ink-3) }}
tbody th {{ font-weight: 500; min-width: 130px }}
td {{ color: var(--ink-2); text-wrap: pretty }}
.figs {{ display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; align-items: start }}
@media (min-width: 760px) {{ .figs {{ grid-template-columns: repeat(2, minmax(0, 1fr)) }} }}
.figs--phone {{ grid-template-columns: repeat(auto-fill, minmax(min(240px, 100%), 280px)) }}
figure {{ display: grid; gap: 8px; min-width: 0; align-content: start }}
figure img {{ display: block; width: 100%; height: auto; border-radius: 10px; border: 1px solid var(--line); background: var(--mat) }}
figcaption {{ font: 400 12.5px/1.4 var(--mono); color: var(--ink-3) }}
.fig--ours figcaption, .fig--phone figcaption {{ color: var(--accent) }}
</style>

<main class="wrap">
  <header class="intro">
    <h1>Build 17: each new part beside the reference it was built against</h1>
    <p>Three new pages: pricing, sign-in and account. For each part: which reference section it follows, what was taken from it, and the two side by side. Where a part could not be traced to a reference, it says so and why.</p>
    <ol>{"".join(toc)}</ol>
    <p class="date">References captured live on 28 November 2026 at 1440px wide. The account references are pictures from the sites' public help pages, because their account screens are behind a login. Phone pictures are a 390px touch screen.</p>
  </header>
  {"".join(out)}
</main>
'''
(HERE / "index.html").write_text(page, encoding="utf-8", newline="\n")
(HERE / "files.txt").write_text("\n".join(f"img/{name}.jpg" for name in sorted(used)) + "\n", encoding="utf-8")
unused = sorted(p.stem for p in IMG.glob("*.jpg") if p.stem not in used)
print("wrote index.html,", len(page) // 1024, "KB; parts:", n, "; images used:", len(used), "; not used:", unused)
