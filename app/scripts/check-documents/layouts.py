"""The layouts: each turns a case spec into one or more HTML pages.

Every keyed figure is drawn by V(), N(), R() or T(), which wrap the printed text in an element
marked data-f="<fid>". The renderer finds those elements to learn which page a field is on and
where, so the key never states a page or a position by hand. Text that the key does not hold (the
customer's name, address and phone, a stock number, fine print) is drawn as plain text.
"""

from __future__ import annotations

import html
from pathlib import Path
from string import Template

from keys import Money, Num, Rate, Text

HERE = Path(__file__).resolve().parent
TEMPLATES = HERE / "templates"


def esc(s) -> str:
    return html.escape(str(s), quote=True)


class Draw:
    """Drawing helpers bound to one case, so corrections by hand apply wherever a field is drawn."""

    def __init__(self, spec):
        self.spec = spec
        self.corr = spec.extras.get("corrections", {})

    def V(self, m: Money | None, cls: str = "") -> str:
        if m is None:
            return ""
        c = f' class="{cls}"' if cls else ""
        if m.fid in self.corr:
            return (
                f'<span class="struck">{esc(self.corr[m.fid])}</span>'
                f'<span class="hand" data-f="{m.fid}">{esc(m.printed)}</span>'
            )
        return f'<span{c} data-f="{m.fid}">{esc(m.printed)}</span>'

    def N(self, n: Num | None) -> str:
        return "" if n is None else f'<span data-f="{n.fid}">{esc(n.printed)}</span>'

    def R(self, r: Rate | None) -> str:
        return "" if r is None else f'<span data-f="{r.fid}">{esc(r.printed)}</span>'

    def T(self, t: Text | None) -> str:
        return "" if t is None else f'<span data-f="{t.fid}">{esc(t.value)}</span>'

    def X(self, key: str, default: str = "") -> str:
        return esc(self.spec.extras.get(key, default))


def page_html(body: str, css_name: str, body_class: str = "", title: str = "document") -> str:
    shell = Template((TEMPLATES / "page.tpl").read_text(encoding="utf-8"))
    return shell.substitute(
        title=esc(title),
        base_css=(TEMPLATES / "base.css").read_text(encoding="utf-8"),
        css=(TEMPLATES / f"{css_name}.css").read_text(encoding="utf-8"),
        body_class=body_class,
        body=body,
    )


def paginate(blocks, spec, wrap):
    """Splits named blocks into pages at the case's page breaks; wrap(page_no, pages, inner)."""
    breaks = spec.extras.get("page_breaks", [])
    pages, cur = [], []
    for name, h in blocks:
        if name in breaks and cur:
            pages.append(cur)
            cur = []
        cur.append(h)
    pages.append(cur)
    n = len(pages)
    assert n == spec.pages, f"{spec.id}: layout made {n} pages, spec says {spec.pages}"
    return [wrap(i + 1, n, "".join(p)) for i, p in enumerate(pages)]


def scribbles(spec) -> str:
    out = []
    for s in spec.extras.get("scribbles", []):
        cls = "scribble circle" if s.get("circle") else "scribble"
        out.append(f'<div class="{cls}" style="left:{s["x"]}px;top:{s["y"]}px">{esc(s["text"])}</div>')
    for s in spec.extras.get("stamps", []):
        out.append(f'<div class="stamp" style="left:{s["x"]}px;top:{s["y"]}px">{esc(s["text"])}</div>')
    return "".join(out)


FL_DEALER_FEE = (
    "This charge represents costs and profit to the dealer for items such as inspecting, cleaning, "
    "and adjusting vehicles, and preparing documents related to the sale."
)


def notes_html(spec, cls="notes") -> str:
    notes = spec.extras.get("notes", [])
    if not notes:
        return ""
    return f'<div class="{cls}">' + "".join(f"<p>{esc(n)}</p>" for n in notes) + "</div>"


# ============================================================================================
# Car quotes
# ============================================================================================


def _rows(d: Draw, lines, cls="") -> str:
    out = []
    for m in lines:
        rate = f" @ {d.R(m.rate)}" if getattr(m, "rate", None) is not None else ""
        out.append(f'<tr class="{cls}"><td class="l">{esc(m.label)}{rate}</td><td class="num">{d.V(m)}</td></tr>')
    return "".join(out)


def _row(d: Draw, m, cls="") -> str:
    if m is None:
        return ""
    return f'<tr class="{cls}"><td class="l">{esc(m.label)}</td><td class="num">{d.V(m)}</td></tr>'


def _vehicle_line(d: Draw, v) -> str:
    trim = f" {d.T(v.trim)}" if v.trim else ""
    return f"{d.T(v.year)} {d.T(v.make)} {d.T(v.model)}{trim}"


def four_square(spec):
    d = Draw(spec)
    s, v, dl, c = spec, spec.vehicle, spec.dealer, spec.customer
    fin = s.finance or {}
    trade = s.trade
    if trade:
        trade_box = (
            f'<div class="tv">{d.X("trade_vehicle")}</div><table class="lines">'
            + _row(d, trade["allowance"])
            + _row(d, trade["payoff"])
            + _row(d, trade["net"], "strong")
            + "</table>"
        )
    else:
        trade_box = '<div class="empty">NO TRADE</div>'
    price_box = (
        '<table class="lines">'
        + _rows(d, s.price)
        + _rows(d, s.fees)
        + _rows(d, s.addons)
        + _row(d, s.subtotal, "strong rule")
        + _rows(d, s.government)
        + _row(d, s.total, "total rule")
        + _row(d, s.balance, "strong")
        + "</table>"
    )
    down = fin.get("downPayment")
    down_box = f'<div class="big">{d.V(down)}</div><div class="sub">{d.X("down_note", "cash / card")}</div>' if down else '<div class="empty">—</div>'
    if fin.get("monthlyPayment"):
        pay_box = (
            f'<div class="big">{d.V(fin["monthlyPayment"])}<span class="mo">/mo</span></div>'
            f'<div class="sub">{d.N(fin["termMonths"])} months @ {d.R(fin["apr"])} APR</div>'
            f'<table class="lines small">{_row(d, fin["amountFinanced"])}{_row(d, fin.get("financeCharge"))}'
            f'{_row(d, fin.get("totalOfPayments"))}</table>'
        )
    else:
        pay_box = '<div class="empty">CASH DEAL</div>'
    trim = d.T(v.trim) if v.trim else ""
    odo = d.N(v.odometer) if v.odometer else ""
    cond = esc(v.condition_text) if v.condition_text else ""
    body = f"""
<div class="sheet letter fs">
  <header>
    <div class="dealer">
      <div class="dname">{d.T(dl.name)}</div>
      <div>{esc(dl.street)}</div>
      <div>{d.T(dl.city)}, {d.T(dl.state)} {esc(dl.zip)}</div>
      <div>{esc(dl.phone)}</div>
    </div>
    <div class="title">
      <h1>DEAL WORKSHEET</h1>
      <table class="meta">
        <tr><td>Date</td><td>{d.X("date")}</td></tr>
        <tr><td>Salesperson</td><td>{d.X("salesperson")}</td></tr>
        <tr><td>Deal #</td><td>{d.X("deal_no")}</td></tr>
      </table>
    </div>
  </header>
  <table class="cust">
    <tr><th>Customer</th><td>{esc(c.name)}</td><th>Phone</th><td>{esc(c.phone)}</td></tr>
    <tr><th>Address</th><td colspan="3">{esc(c.street)}, {esc(c.city_line)}</td></tr>
  </table>
  <table class="veh">
    <tr><th>Stock #</th><th>Year</th><th>Make</th><th>Model</th><th>Trim</th><th>Color</th><th>Miles</th><th>N/U</th></tr>
    <tr><td>{esc(v.stock)}</td><td>{d.T(v.year)}</td><td>{d.T(v.make)}</td><td>{d.T(v.model)}</td><td>{trim}</td>
        <td>{esc(v.color)}</td><td>{odo}</td><td>{cond}</td></tr>
    <tr><th>VIN</th><td colspan="7" class="vin">{d.T(v.vin)}</td></tr>
  </table>
  <div class="square">
    <div class="q"><h2>Trade-In</h2>{trade_box}</div>
    <div class="q price"><h2>Purchase Price</h2>{price_box}</div>
    <div class="q"><h2>Down Payment</h2>{down_box}</div>
    <div class="q"><h2>Monthly Payment</h2>{pay_box}</div>
  </div>
  {notes_html(s)}
  <div class="sign">
    <div><span class="line"></span>Customer approval</div>
    <div><span class="line"></span>Sales manager</div>
  </div>
  <p class="fine">{d.X("fine", "Worksheet only. Not a contract. Figures are estimates subject to credit approval, final paperwork and verification of trade payoff. Taxes and fees are calculated on the information available at the time of printing.")}</p>
  {scribbles(s)}
</div>"""
    return [page_html(body, "four_square", title=s.id)]


def buyers_order(spec):
    d = Draw(spec)
    s, v, dl, c = spec, spec.vehicle, spec.dealer, spec.customer
    fin = s.finance or {}
    lines = []
    n = 1
    for m in s.price + s.fees + s.addons:
        lines.append((n, m))
        n += 1
    rows = "".join(
        f'<tr><td class="no">{i}</td><td class="l">{esc(m.label)}</td><td class="amt">{d.V(m)}</td></tr>' for i, m in lines
    )
    sub = f'<tr class="strong"><td class="no">{n}</td><td class="l">{esc(s.subtotal.label)}</td><td class="amt">{d.V(s.subtotal)}</td></tr>' if s.subtotal else ""
    n += 1
    gov_rows = ""
    for m in s.government:
        rate = f' <span class="rate">({d.R(m.rate)})</span>' if m.rate else ""
        gov_rows += f'<tr><td class="no">{n}</td><td class="l">{esc(m.label)}{rate}</td><td class="amt">{d.V(m)}</td></tr>'
        n += 1
    trade = s.trade
    trade_rows = ""
    if trade:
        for m in (trade["allowance"], trade["payoff"], trade["net"]):
            if m is not None:
                trade_rows += f'<tr><td class="l">{esc(m.label)}</td><td class="amt">{d.V(m)}</td></tr>'
    else:
        trade_rows = '<tr><td class="l" colspan="2">None</td></tr>'
    tail = ""
    for m in (s.total, fin.get("downPayment"), s.balance):
        if m is not None:
            tail += f'<tr class="strong"><td class="l" colspan="2">{esc(m.label)}</td><td class="amt">{d.V(m)}</td></tr>'
    fin_html = ""
    if fin.get("amountFinanced"):
        fin_html = f"""
      <div class="box fin">
        <div class="cap">FINANCING (ESTIMATE — SUBJECT TO LENDER APPROVAL)</div>
        <table class="grid">
          <tr><td class="l">{esc(fin["amountFinanced"].label)}</td><td class="amt">{d.V(fin["amountFinanced"])}</td></tr>
          <tr><td class="l">Annual Percentage Rate</td><td class="amt">{d.R(fin["apr"])}</td></tr>
          <tr><td class="l">Term (months)</td><td class="amt">{d.N(fin["termMonths"])}</td></tr>
          <tr><td class="l">{esc(fin["monthlyPayment"].label)}</td><td class="amt">{d.V(fin["monthlyPayment"])}</td></tr>
          {_row(d, fin.get("financeCharge"))}{_row(d, fin.get("totalOfPayments"))}
        </table>
      </div>"""
    new = "&#9746;" if v.condition == "new" else "&#9744;"
    used = "&#9746;" if v.condition in ("used", "certified") else "&#9744;"
    cond = (
        f'<span class="cb">{new} NEW</span> <span class="cb">{used} {"CERTIFIED" if v.condition == "certified" else "USED"}</span>'
        if v.condition_text
        else ""
    )
    odo = d.N(v.odometer) if v.odometer else ""
    trim = d.T(v.trim) if v.trim else ""
    disclosure = f'<p class="fine">{esc(FL_DEALER_FEE)}</p>' if s.extras.get("fl_disclosure") else ""
    body = f"""
<div class="sheet letter bo">
  <div class="top">
    <div class="dealer">
      <div class="dname">{d.T(dl.name)}</div>
      <div>{esc(dl.street)} &bull; {d.T(dl.city)}, {d.T(dl.state)} {esc(dl.zip)} &bull; {esc(dl.phone)}</div>
      <div class="lic">{d.X("license")}</div>
    </div>
    <div class="doc">
      <div class="dt">{d.X("form_title", "RETAIL BUYER'S ORDER")}</div>
      <div class="no">No. {d.X("deal_no")}</div>
      <div class="date">Date {d.X("date")}</div>
    </div>
  </div>
  <div class="row">
    <div class="box w60"><div class="cap">PURCHASER'S NAME</div><div class="val">{esc(c.name)}</div></div>
    <div class="box w40"><div class="cap">PHONE</div><div class="val">{esc(c.phone)}</div></div>
  </div>
  <div class="row">
    <div class="box w100"><div class="cap">ADDRESS</div><div class="val">{esc(c.street)}, {esc(c.city_line)}</div></div>
  </div>
  <div class="row">
    <div class="box w12"><div class="cap">YEAR</div><div class="val">{d.T(v.year)}</div></div>
    <div class="box w18"><div class="cap">MAKE</div><div class="val">{d.T(v.make)}</div></div>
    <div class="box w20"><div class="cap">MODEL</div><div class="val">{d.T(v.model)}</div></div>
    <div class="box w20"><div class="cap">BODY / TRIM</div><div class="val">{trim}</div></div>
    <div class="box w15"><div class="cap">COLOR</div><div class="val">{esc(v.color)}</div></div>
    <div class="box w15"><div class="cap">STOCK NO.</div><div class="val">{esc(v.stock)}</div></div>
  </div>
  <div class="row">
    <div class="box w50"><div class="cap">VEHICLE IDENTIFICATION NUMBER</div><div class="val vin">{d.T(v.vin)}</div></div>
    <div class="box w20"><div class="cap">ODOMETER</div><div class="val">{odo}</div></div>
    <div class="box w30"><div class="cap">CONDITION</div><div class="val">{cond}</div></div>
  </div>
  <div class="cols">
    <div class="left">
      <div class="box">
        <div class="cap">TRADE-IN</div>
        <div class="val small">{d.X("trade_vehicle")}</div>
        <table class="grid">{trade_rows}</table>
      </div>
      {fin_html}
      {notes_html(s)}
    </div>
    <div class="right">
      <table class="items">
        <tr class="hd"><td></td><td>DESCRIPTION</td><td class="amt">AMOUNT</td></tr>
        {rows}{sub}{gov_rows}{tail}
      </table>
    </div>
  </div>
  {disclosure}
  <p class="fine">{d.X("fine", "Purchaser agrees that this Order includes all of the terms and conditions on both the face and reverse side hereof, that this Order cancels and supersedes any prior agreement, and that it comprises the complete agreement relating to the subject matter. Purchaser acknowledges receipt of a copy of this Order. This Order is not binding until accepted by an authorized officer of Dealer.")}</p>
  <div class="sigs">
    <div><span class="line"></span>PURCHASER</div><div><span class="line"></span>CO-PURCHASER</div><div><span class="line"></span>ACCEPTED BY DEALER</div>
  </div>
  {scribbles(s)}
</div>"""
    return [page_html(body, "buyers_order", title=s.id)]


def email_quote(spec):
    d = Draw(spec)
    s, v, dl, c = spec, spec.vehicle, spec.dealer, spec.customer
    fin = s.finance or {}
    lines = []

    def ln(m, strong=False):
        if m is None:
            return
        rate = f" ({d.R(m.rate)})" if getattr(m, "rate", None) is not None else ""
        cls = ' class="strong"' if strong else ""
        lines.append(f"<tr{cls}><td>{esc(m.label)}{rate}</td><td class='num'>{d.V(m)}</td></tr>")

    for m in s.price + s.fees + s.addons:
        ln(m)
    ln(s.subtotal, True)
    for m in s.government:
        ln(m)
    if s.trade:
        ln(s.trade["allowance"])
        ln(s.trade["payoff"])
        ln(s.trade["net"])
    ln(s.total, True)
    ln(fin.get("downPayment"))
    ln(s.balance, True)
    fin_par = ""
    if fin.get("monthlyPayment"):
        fin_par = (
            f"<p>If you finance {d.V(fin['amountFinanced'])} at {d.R(fin['apr'])} APR for {d.N(fin['termMonths'])} months, "
            f"your payment would be {d.V(fin['monthlyPayment'])} a month with approved credit.</p>"
        )
    paras = "".join(f"<p>{esc(p)}</p>" for p in s.extras.get("paragraphs", []))
    odo = f" &middot; {d.N(v.odometer)} miles" if v.odometer else ""
    cond = f"{esc(v.condition_text)} " if v.condition_text else ""
    city = f"{d.T(dl.city)}, {d.T(dl.state)} {esc(dl.zip)}" if s.extras.get("sig_city", True) else ""
    folders = "".join(
        f'<li class="{"on" if f == "Inbox" else ""}">{f}<span>{n}</span></li>'
        for f, n in (("Inbox", "14"), ("Starred", ""), ("Sent", ""), ("Drafts", "2"), ("Spam", ""), ("Car stuff", "6"))
    )
    body = f"""
<div class="sheet win">
  <div class="bar">
    <div class="dots"><i></i><i></i><i></i></div>
    <div class="search">Search mail</div>
    <div class="me">{esc(c.name[:1])}</div>
  </div>
  <div class="main">
    <ul class="side"><li class="compose">Compose</li>{folders}</ul>
    <div class="msg">
      <div class="tools"><span>&larr;</span><span>Archive</span><span>Report</span><span>Delete</span><span>Mark unread</span><span class="r">{d.X("position", "3 of 14")}</span></div>
      <h1>{d.X("subject")}</h1>
      <div class="from">
        <div class="av">{esc(s.extras.get("sender", "S")[:1])}</div>
        <div class="who"><b>{d.X("sender")}</b> <span class="addr">&lt;{d.X("sender_email")}&gt;</span><div class="to">to me</div></div>
        <div class="when">{d.X("sent")}</div>
      </div>
      <div class="body">
        <p>{d.X("greeting", "Hi,")}</p>
        {paras}
        <p class="veh">{cond}{_vehicle_line(d, v)}{odo}<br>VIN {d.T(v.vin)} &middot; Stock {esc(v.stock)}</p>
        <table class="quote">{"".join(lines)}</table>
        {fin_par}
        {notes_html(s, "pnotes")}
        <p>{d.X("closing", "Let me know if you have any questions.")}</p>
        <div class="sig">
          <div>{d.X("sender")}</div><div>{d.X("sender_title", "Internet Sales Manager")}</div>
          <div class="dn">{d.T(dl.name)}</div>
          <div>{esc(dl.street)}</div><div>{city}</div><div>{esc(dl.phone)}</div>
        </div>
      </div>
    </div>
  </div>
</div>"""
    return [page_html(body, "email_quote", title=s.id)]


def ric_tila(spec):
    d = Draw(spec)
    s, v, dl, c = spec, spec.vehicle, spec.dealer, spec.customer
    fin = s.finance
    trim = d.T(v.trim) if v.trim else ""
    odo = d.N(v.odometer) if v.odometer else ""
    cond = esc(v.condition_text) if v.condition_text else ""
    item_rows = []
    letter = iter("ABCDEFGHIJKLMNOPQRSTUV")
    for m in s.price + s.fees + s.addons:
        item_rows.append(f'<tr><td class="k">{next(letter)}</td><td>{esc(m.label)}</td><td class="num">{d.V(m)}</td></tr>')
    for m in s.government:
        rate = f" ({d.R(m.rate)})" if m.rate else ""
        item_rows.append(f'<tr><td class="k">{next(letter)}</td><td>{esc(m.label)}{rate}</td><td class="num">{d.V(m)}</td></tr>')
    tr = s.trade
    blocks = []
    blocks.append(
        (
            "head",
            f"""
  <div class="head">
    <h1>RETAIL INSTALLMENT SALE CONTRACT</h1><div class="sub">SIMPLE FINANCE CHARGE &mdash; {d.X("contract_state_name")}</div>
    <div class="cno">Contract No. {d.X("deal_no")}</div>
  </div>
  <table class="parties">
    <tr><th>Buyer Name and Address</th><th>Co-Buyer Name and Address</th><th>Seller-Creditor (Name and Address)</th></tr>
    <tr><td>{esc(c.name)}<br>{esc(c.street)}<br>{esc(c.city_line)}<br>{esc(c.phone)}</td><td>None</td>
        <td>{d.T(dl.name)}<br>{esc(dl.street)}<br>{d.T(dl.city)}, {d.T(dl.state)} {esc(dl.zip)}<br>{esc(dl.phone)}</td></tr>
  </table>
  <p class="small">You, the Buyer, may buy the vehicle below for cash or on credit. By signing this contract, you choose to buy the vehicle on credit under the agreements in this contract. You agree to pay the Seller-Creditor the Amount Financed and Finance Charge according to the payment schedule below.</p>
  <table class="veh">
    <tr><th>New/Used</th><th>Year</th><th>Make</th><th>Model</th><th>Trim</th><th>Vehicle Identification Number</th><th>Odometer</th></tr>
    <tr><td>{cond}</td><td>{d.T(v.year)}</td><td>{d.T(v.make)}</td><td>{d.T(v.model)}</td><td>{trim}</td><td class="vin">{d.T(v.vin)}</td><td>{odo}</td></tr>
  </table>""",
        )
    )
    blocks.append(
        (
            "tila",
            f"""
  <div class="tila">
    <div class="tl-title">FEDERAL TRUTH-IN-LENDING DISCLOSURES</div>
    <div class="cells">
      <div class="cell"><b>ANNUAL PERCENTAGE RATE</b><i>The cost of your credit as a yearly rate.</i><div class="fig">{d.R(fin["apr"])}</div></div>
      <div class="cell"><b>FINANCE CHARGE</b><i>The dollar amount the credit will cost you.</i><div class="fig">{d.V(fin.get("financeCharge"))}</div></div>
      <div class="cell"><b>Amount Financed</b><i>The amount of credit provided to you or on your behalf.</i><div class="fig">{d.V(fin["amountFinanced"])}</div></div>
      <div class="cell"><b>Total of Payments</b><i>The amount you will have paid after you have made all payments as scheduled.</i><div class="fig">{d.V(fin.get("totalOfPayments"))}</div></div>
      <div class="cell"><b>Total Sale Price</b><i>The total cost of your purchase on credit, including your down payment of {esc(fin["downPayment"].printed if fin.get("downPayment") else "$0.00")}.</i><div class="fig">{esc(s.extras.get("total_sale_price", ""))}</div></div>
    </div>
    <table class="sched">
      <tr><th>Number of Payments</th><th>Amount of Payments</th><th>When Payments Are Due</th></tr>
      <tr><td>{d.N(fin["termMonths"])}</td><td>{d.V(fin["monthlyPayment"])}</td><td>Monthly beginning {d.X("first_due")}</td></tr>
    </table>
    <p class="small">Late Charge. If payment is not received in full within 10 days after it is due, you will pay a late charge of 5% of the part of the payment that is late. Prepayment. If you pay off all your debt early, you will not have to pay a penalty. Security Interest. You are giving a security interest in the vehicle being purchased.</p>
  </div>""",
        )
    )
    blocks.append(
        (
            "items",
            f"""
  <div class="item">
    <div class="it-title">ITEMIZATION OF AMOUNT FINANCED</div>
    <table class="items">
      <tr class="sec"><td colspan="3">1. Cash Price (including any accessories, services and taxes)</td></tr>
      {"".join(item_rows)}
    </table>
  </div>""",
        )
    )
    trade_rows = ""
    if tr:
        trade_rows = (
            f'<tr class="sec"><td colspan="3">3. Trade-In</td></tr>'
            f'<tr><td class="k">a</td><td>{esc(tr["allowance"].label)} &mdash; {d.X("trade_vehicle")}</td><td class="num">{d.V(tr["allowance"])}</td></tr>'
            + (f'<tr><td class="k">b</td><td>{esc(tr["payoff"].label)}</td><td class="num">{d.V(tr["payoff"])}</td></tr>' if tr["payoff"] else "")
            + (f'<tr><td class="k">c</td><td>{esc(tr["net"].label)}</td><td class="num">{d.V(tr["net"])}</td></tr>' if tr["net"] else "")
        )
    blocks.append(
        (
            "totals",
            f"""
  <div class="item">
    <table class="items">
      <tr class="strong"><td class="k">2</td><td>{esc(s.total.label)}</td><td class="num">{d.V(s.total)}</td></tr>
      {trade_rows}
      <tr><td class="k">4</td><td>{esc(fin["downPayment"].label)}</td><td class="num">{d.V(fin["downPayment"])}</td></tr>
      <tr class="strong"><td class="k">5</td><td>{esc(s.balance.label) if s.balance else ""}</td><td class="num">{d.V(s.balance)}</td></tr>
      <tr class="strong"><td class="k">6</td><td>{esc(fin["amountFinanced"].label)} (5 plus amounts paid to others, if any)</td><td class="num">{esc(fin["amountFinanced"].printed)}</td></tr>
    </table>
  </div>
  {notes_html(s)}
  <div class="sigs"><div><span class="line"></span>Buyer signs</div><div><span class="line"></span>Co-Buyer signs</div><div><span class="line"></span>Seller signs</div></div>
  <p class="small">NOTICE TO THE BUYER: Do not sign this contract before you read it or if it contains any blank spaces to be filled in. You are entitled to an exact copy of the contract you sign. Keep it to protect your legal rights.</p>""",
        )
    )

    def wrap(no, n, inner):
        foot = f'<div class="foot">Page {no} of {n} &middot; Contract No. {d.X("deal_no")}</div>'
        cont = '<div class="cont">(continued from page 1)</div>' if no > 1 else ""
        return page_html(f'<div class="sheet letter ric">{cont}{inner}{foot}{scribbles(s) if no == 1 else ""}</div>', "ric_tila", title=s.id)

    return paginate(blocks, s, wrap)


def otd_sheet(spec):
    d = Draw(spec)
    s, v, dl, c = spec, spec.vehicle, spec.dealer, spec.customer
    fin = s.finance or {}

    def section(title, lines, total=None):
        if not lines and total is None:
            return ""
        rows = ""
        for m in lines:
            rate = f'<span class="rate">{d.R(m.rate)}</span>' if getattr(m, "rate", None) is not None else ""
            rows += f'<tr><td>{esc(m.label)} {rate}</td><td class="num">{d.V(m)}</td></tr>'
        if total is not None:
            rows += f'<tr class="st"><td>{esc(total.label)}</td><td class="num">{d.V(total)}</td></tr>'
        return f'<div class="sec"><h3>{esc(title)}</h3><table>{rows}</table></div>'

    tr = s.trade
    trade_lines = [m for m in ((tr["allowance"], tr["payoff"], tr["net"]) if tr else ()) if m is not None]
    sec_titles = s.extras.get(
        "sections", {"price": "Vehicle price", "fees": "Dealer fees", "addons": "Accessories & protection", "gov": "Taxes & government fees", "trade": "Trade-in"}
    )
    blocks = []
    trim = d.T(v.trim) if v.trim else ""
    odo = f"<div><span>Mileage</span>{d.N(v.odometer)}</div>" if v.odometer else ""
    cond = f"<div><span>Condition</span>{esc(v.condition_text)}</div>" if v.condition_text else ""
    blocks.append(
        (
            "head",
            f"""
  <header>
    <div class="brand"><div class="mark">{d.X("mark", "M")}</div><div><div class="dname">{d.T(dl.name)}</div>
      <div class="addr">{esc(dl.street)}, {d.T(dl.city)}, {d.T(dl.state)} {esc(dl.zip)} &middot; {esc(dl.phone)}</div></div></div>
    <div class="right"><div class="doc">{d.X("doc_title", "Out-the-Door Price Summary")}</div><div class="meta">Quote {d.X("deal_no")} &middot; {d.X("date")}</div></div>
  </header>
  <div class="cards">
    <div class="card"><h4>Prepared for</h4><div class="big">{esc(c.name)}</div><div>{esc(c.street)}</div><div>{esc(c.city_line)}</div><div>{esc(c.phone)}</div></div>
    <div class="card wide"><h4>Vehicle</h4><div class="big">{_vehicle_line(d, v)}</div>
      <div class="kv"><div><span>VIN</span>{d.T(v.vin)}</div><div><span>Stock</span>{esc(v.stock)}</div><div><span>Color</span>{esc(v.color)}</div>{odo}{cond}</div></div>
  </div>""",
        )
    )
    blocks.append(("price", section(sec_titles["price"], s.price)))
    blocks.append(("fees", section(sec_titles["fees"], s.fees)))
    blocks.append(("addons", section(sec_titles["addons"], s.addons, s.subtotal)))
    blocks.append(("trade", section(sec_titles["trade"], trade_lines)))
    blocks.append(("gov", section(sec_titles["gov"], s.government)))
    tot = ""
    for m in (s.total, fin.get("downPayment"), s.balance):
        if m is not None:
            tot += f'<div class="trow {"grand" if m is s.total else ""}"><span>{esc(m.label)}</span><span class="num">{d.V(m)}</span></div>'
    fin_html = ""
    if fin.get("monthlyPayment"):
        fin_html = f"""
    <div class="finbox"><h4>Estimated financing</h4>
      <div class="kv"><div><span>{esc(fin["amountFinanced"].label)}</span>{d.V(fin["amountFinanced"])}</div>
      <div><span>APR</span>{d.R(fin["apr"])}</div><div><span>Term</span>{d.N(fin["termMonths"])} mo</div>
      <div><span>{esc(fin["monthlyPayment"].label)}</span>{d.V(fin["monthlyPayment"])}</div></div></div>"""
    disclosure = f'<p class="fine">{esc(FL_DEALER_FEE)}</p>' if s.extras.get("fl_disclosure") else ""
    blocks.append(
        (
            "totals",
            f"""
  <div class="totals">{tot}</div>
  {fin_html}
  {notes_html(s)}
  {disclosure}
  <p class="fine">{d.X("fine", "Prices exclude any applicable manufacturer incentives not listed above. Quote valid for 48 hours. All figures subject to verification at signing.")}</p>""",
        )
    )

    def wrap(no, n, inner):
        foot = f'<div class="foot">{d.X("deal_no")} &middot; page {no}/{n}</div>' if n > 1 else ""
        return page_html(f'<div class="sheet letter otd">{inner}{foot}{scribbles(s) if no == 1 else ""}</div>', "otd_sheet", title=s.id)

    return paginate(blocks, s, wrap)


# ============================================================================================
# Repairs
# ============================================================================================


def _florida(spec) -> str:
    from specs import FLORIDA_STATEMENT

    return f'<p class="flstmt">{esc(FLORIDA_STATEMENT)}</p>' if spec.florida_statement else ""


def dealer_ro(spec):
    d = Draw(spec)
    s, v, sh, c = spec, spec.vehicle, spec.shop, spec.customer
    jobs = s.extras.get("jobs")  # list of (title, [labour indexes], [part indexes])
    body_rows = []
    for j, (title, li, pi) in enumerate(jobs):
        body_rows.append(f'<tr class="job"><td colspan="6">LINE {chr(65 + j)}  {esc(title)}</td></tr>')
        for i in li:
            L = s.labour[i]
            body_rows.append(
                f'<tr><td>LABOR</td><td>{esc(L.code)}</td><td class="desc">{d.T(L.description)}</td>'
                f'<td class="num">{d.N(L.hours)}</td><td class="num">{d.V(L.rate)}</td><td class="num">{d.V(L.total)}</td></tr>'
            )
        for i in pi:
            P = s.parts[i]
            body_rows.append(
                f'<tr><td>PARTS</td><td>{esc(P.number)}</td><td class="desc">{d.T(P.description)}</td>'
                f'<td class="num">{d.N(P.quantity)}</td><td class="num">{d.V(P.unit)}</td><td class="num">{d.V(P.total)}</td></tr>'
            )
    tot = []
    for m in (s.labour_subtotal, s.parts_subtotal):
        if m is not None:
            tot.append(f'<tr><td>{esc(m.label)}</td><td class="num">{d.V(m)}</td></tr>')
    for m in s.fees:
        tot.append(f'<tr><td>{esc(m.label)}</td><td class="num">{d.V(m)}</td></tr>')
    if s.subtotal:
        tot.append(f'<tr class="rule"><td>{esc(s.subtotal.label)}</td><td class="num">{d.V(s.subtotal)}</td></tr>')
    for m in s.taxes:
        rate = f" {d.R(m.rate)}" if m.rate else ""
        tot.append(f'<tr><td>{esc(m.label)}{rate}</td><td class="num">{d.V(m)}</td></tr>')
    for m in (s.total, s.paid, s.balance):
        if m is not None:
            cls = "grand" if m is s.total else ""
            tot.append(f'<tr class="{cls}"><td>{esc(m.label)}</td><td class="num">{d.V(m)}</td></tr>')
    trim = d.T(v.trim) if v.trim else ""
    blocks = [
        (
            "head",
            f"""
  <div class="hd">
    <div><div class="dname">{d.T(sh.name)}</div><div>SERVICE DEPARTMENT</div><div>{esc(sh.street)}</div>
      <div>{d.T(sh.city)}, {d.T(sh.state)} {esc(sh.zip)}</div><div>{esc(sh.phone)}</div></div>
    <div class="ro"><div class="t">{d.X("ro_title", "REPAIR ORDER")}</div><div>RO# {d.X("ro_no")}</div><div>{d.X("date")}</div><div>ADVISOR {d.X("advisor")}</div><div>TAG {d.X("tag")}</div></div>
  </div>
  <table class="info">
    <tr><th>CUSTOMER</th><td>{esc(c.name)}</td><th>PHONE</th><td>{esc(c.phone)}</td></tr>
    <tr><th>ADDRESS</th><td colspan="3">{esc(c.street)} {esc(c.city_line)}</td></tr>
    <tr><th>VEHICLE</th><td>{d.T(v.year)} {d.T(v.make)} {d.T(v.model)} {trim}</td><th>MILEAGE IN</th><td>{d.N(v.odometer)}</td></tr>
    <tr><th>VIN</th><td>{d.T(v.vin)}</td><th>LICENSE</th><td>{esc(v.plate)}</td></tr>
  </table>""",
        ),
        (
            "lines",
            f"""
  <table class="lines">
    <tr class="th"><td>TYPE</td><td>OP / PART NO.</td><td>DESCRIPTION</td><td class="num">HRS/QTY</td><td class="num">RATE/PRICE</td><td class="num">AMOUNT</td></tr>
    {"".join(body_rows)}
  </table>""",
        ),
        (
            "totals",
            f"""
  <div class="bottom">
    <div class="terms">{notes_html(s)}<p>{d.X("terms", "I hereby authorize the above repair work to be done along with the necessary material. You and your employees may operate the vehicle for testing and inspection. An express mechanic's lien is acknowledged on the vehicle to secure the amount of repairs thereto.")}</p>
      {_florida(s)}<div class="sig"><span class="line"></span>CUSTOMER SIGNATURE</div></div>
    <table class="tot">{"".join(tot)}</table>
  </div>""",
        ),
    ]

    def wrap(no, n, inner):
        foot = f'<div class="foot">RO# {d.X("ro_no")}   PAGE {no} OF {n}</div>'
        return page_html(f'<div class="sheet letter dro">{inner}{foot}{scribbles(s) if no == 1 else ""}</div>', "dealer_ro", title=s.id)

    return paginate(blocks, s, wrap)


def shop_estimate(spec):
    d = Draw(spec)
    s, v, sh, c = spec, spec.vehicle, spec.shop, spec.customer
    rows = []
    for job in s.extras.get("jobs"):
        title, li, pi = job
        rows.append(f'<tr class="job"><td colspan="5">{esc(title)}</td></tr>')
        for i in pi:
            P = s.parts[i]
            rows.append(
                f'<tr><td><span class="tag p">Part</span></td><td>{d.T(P.description)}<div class="pn">{esc(P.number)}</div></td>'
                f'<td class="num">{d.N(P.quantity)}</td><td class="num">{d.V(P.unit)}</td><td class="num">{d.V(P.total)}</td></tr>'
            )
        for i in li:
            L = s.labour[i]
            rows.append(
                f'<tr><td><span class="tag l">Labor</span></td><td>{d.T(L.description)}</td>'
                f'<td class="num">{d.N(L.hours)} hr</td><td class="num">{d.V(L.rate)}</td><td class="num">{d.V(L.total)}</td></tr>'
            )
    summ = []
    for m in (s.parts_subtotal, s.labour_subtotal):
        if m is not None:
            summ.append(f'<div class="r"><span>{esc(m.label)}</span><span class="num">{d.V(m)}</span></div>')
    for m in s.fees:
        summ.append(f'<div class="r"><span>{esc(m.label)}</span><span class="num">{d.V(m)}</span></div>')
    if s.subtotal:
        summ.append(f'<div class="r b"><span>{esc(s.subtotal.label)}</span><span class="num">{d.V(s.subtotal)}</span></div>')
    for m in s.taxes:
        rate = f" ({d.R(m.rate)})" if m.rate else ""
        summ.append(f'<div class="r"><span>{esc(m.label)}{rate}</span><span class="num">{d.V(m)}</span></div>')
    for m in (s.total, s.paid, s.balance):
        if m is not None:
            summ.append(f'<div class="r {"grand" if m is s.total else "b"}"><span>{esc(m.label)}</span><span class="num">{d.V(m)}</span></div>')
    trim = d.T(v.trim) if v.trim else ""
    odo = d.N(v.odometer) if v.odometer else ""
    body = f"""
<div class="sheet letter se">
  <header>
    <div><div class="dname">{d.T(sh.name)}</div><div class="addr">{esc(sh.street)} &middot; {d.T(sh.city)}, {d.T(sh.state)} {esc(sh.zip)}</div><div class="addr">{esc(sh.phone)} &middot; {d.X("shop_reg")}</div></div>
    <div class="doc"><div class="t">{d.X("doc_title", "Estimate")}</div><div>#{d.X("ro_no")}</div><div>{d.X("date")}</div></div>
  </header>
  <div class="panels">
    <div class="p"><h4>Customer</h4><div>{esc(c.name)}</div><div>{esc(c.street)}</div><div>{esc(c.city_line)}</div><div>{esc(c.phone)}</div></div>
    <div class="p"><h4>Vehicle</h4><div>{d.T(v.year)} {d.T(v.make)} {d.T(v.model)} {trim}</div><div>VIN {d.T(v.vin)}</div><div>Odometer {odo}</div><div>Plate {esc(v.plate)}</div></div>
  </div>
  <table class="items">
    <tr class="th"><td style="width:70px">Type</td><td>Description</td><td class="num">Qty/Hrs</td><td class="num">Price/Rate</td><td class="num">Total</td></tr>
    {"".join(rows)}
  </table>
  <div class="lower">
    <div class="note">{notes_html(s)}<p>{d.X("terms", "This estimate is valid for 30 days. Additional repairs will not be performed without your authorization. Estimate may change if hidden damage is found once work begins.")}</p>{_florida(s)}
      <div class="sig"><span class="line"></span>Authorized by customer</div></div>
    <div class="summary">{"".join(summ)}</div>
  </div>
  {scribbles(s)}
</div>"""
    return [page_html(body, "shop_estimate", title=s.id)]


def quick_lube(spec):
    d = Draw(spec)
    s, v, sh, c = spec, spec.vehicle, spec.shop, spec.customer
    rows = []
    for i, P in enumerate(s.parts):
        rows.append(
            f'<div class="it"><div class="d">{d.T(P.description)}</div><div class="q">{d.N(P.quantity)} @ {d.V(P.unit)}</div><div class="t">{d.V(P.total)}</div></div>'
        )
    for L in s.labour:
        rows.append(
            f'<div class="it"><div class="d">{d.T(L.description)}</div><div class="q">{d.N(L.hours)} HR @ {d.V(L.rate)}</div><div class="t">{d.V(L.total)}</div></div>'
        )
    tot = []
    for m in (s.parts_subtotal, s.labour_subtotal):
        if m is not None:
            tot.append(f'<div class="r"><span>{esc(m.label)}</span><span>{d.V(m)}</span></div>')
    for m in s.fees:
        tot.append(f'<div class="r"><span>{esc(m.label)}</span><span>{d.V(m)}</span></div>')
    if s.subtotal:
        tot.append(f'<div class="r b"><span>{esc(s.subtotal.label)}</span><span>{d.V(s.subtotal)}</span></div>')
    for m in s.taxes:
        rate = f" {d.R(m.rate)}" if m.rate else ""
        tot.append(f'<div class="r"><span>{esc(m.label)}{rate}</span><span>{d.V(m)}</span></div>')
    for m in (s.total, s.paid, s.balance):
        if m is not None:
            tot.append(f'<div class="r {"grand" if m is s.total else "b"}"><span>{esc(m.label)}</span><span>{d.V(m)}</span></div>')
    trim = d.T(v.trim) if v.trim else ""
    body = f"""
<div class="sheet ql">
  <div class="c dname">{d.T(sh.name)}</div>
  <div class="c">{esc(sh.street)}</div>
  <div class="c">{d.T(sh.city)}, {d.T(sh.state)} {esc(sh.zip)}</div>
  <div class="c">{esc(sh.phone)}</div>
  <div class="c doc">*** {d.X("doc_title", "INVOICE")} ***</div>
  <div class="kv"><span>INV#</span><span>{d.X("ro_no")}</span></div>
  <div class="kv"><span>DATE</span><span>{d.X("date")}</span></div>
  <div class="kv"><span>TECH</span><span>{d.X("advisor")}</span></div>
  <div class="hr"></div>
  <div>{esc(c.name.upper())}</div><div>{esc(c.phone)}</div>
  <div>{d.T(v.year)} {d.T(v.make)} {d.T(v.model)} {trim}</div>
  <div>VIN {d.T(v.vin)}</div>
  <div>MILES {d.N(v.odometer)}  NEXT DUE {d.X("next_due")}</div>
  <div class="hr"></div>
  {"".join(rows)}
  <div class="hr"></div>
  {"".join(tot)}
  <div class="hr"></div>
  <div>{d.X("tender")}</div>
  {notes_html(s)}
  {_florida(s)}
  <div class="c thanks">{d.X("thanks", "THANK YOU FOR YOUR BUSINESS")}</div>
  {scribbles(s)}
</div>"""
    return [page_html(body, "quick_lube", title=s.id)]


# ============================================================================================
# Not a quote
# ============================================================================================


def restaurant_receipt(spec):
    e = spec.extras
    items = "".join(f'<div class="it"><span>{esc(q)} {esc(n)}</span><span>{esc(p)}</span></div>' for q, n, p in e["items"])
    tots = "".join(f'<div class="it {cls}"><span>{esc(a)}</span><span>{esc(b)}</span></div>' for a, b, cls in e["totals"])
    body = f"""
<div class="sheet rr">
  <div class="c name">{esc(e["name"])}</div>
  <div class="c">{esc(e["street"])}</div><div class="c">{esc(e["city"])}</div><div class="c">{esc(e["phone"])}</div>
  <div class="hr"></div>
  <div class="kv"><span>Server: {esc(e["server"])}</span><span>{esc(e["date"])}</span></div>
  <div class="kv"><span>Table {esc(e["table"])}</span><span>Guests {esc(e["guests"])}</span></div>
  <div class="kv"><span>Check #{esc(e["check"])}</span><span>{esc(e["time"])}</span></div>
  <div class="hr"></div>
  {items}
  <div class="hr"></div>
  {tots}
  <div class="hr"></div>
  <div class="tip">Tip: ____________</div><div class="tip">Total: ____________</div>
  <div class="c thanks">{esc(e["thanks"])}</div>
</div>"""
    return [page_html(body, "restaurant_receipt", title=spec.id)]


def parking_ticket(spec):
    e = spec.extras
    rows = "".join(f'<tr><th>{esc(k)}</th><td>{esc(v)}</td></tr>' for k, v in e["rows"])
    body = f"""
<div class="sheet pt">
  <div class="band">{esc(e["city"])}</div>
  <div class="t">{esc(e["title"])}</div>
  <div class="no">No. {esc(e["no"])}</div>
  <table>{rows}</table>
  <div class="vio"><b>VIOLATION</b><div>{esc(e["violation"])}</div></div>
  <div class="fine"><span>FINE</span><span>{esc(e["fine"])}</span></div>
  <div class="fine late"><span>IF PAID AFTER {esc(e["late_date"])}</span><span>{esc(e["late_fine"])}</span></div>
  <p>{esc(e["text"])}</p>
  <div class="bar"></div>
  <div class="officer">Officer {esc(e["officer"])} &middot; Badge {esc(e["badge"])}</div>
</div>"""
    return [page_html(body, "parking_ticket", title=spec.id)]


LAYOUTS = {
    "four_square": (four_square, {"width": 816, "height": 1056, "scale": 1.85}),
    "buyers_order": (buyers_order, {"width": 816, "height": 1056, "scale": 1.85}),
    "email_quote": (email_quote, {"width": 1180, "height": 900, "scale": 1.25}),
    "ric_tila": (ric_tila, {"width": 816, "height": 1056, "scale": 1.85}),
    "otd_sheet": (otd_sheet, {"width": 816, "height": 1056, "scale": 1.85}),
    "dealer_ro": (dealer_ro, {"width": 816, "height": 1056, "scale": 1.85}),
    "shop_estimate": (shop_estimate, {"width": 816, "height": 1056, "scale": 1.85}),
    "quick_lube": (quick_lube, {"width": 400, "height": 900, "scale": 2.0}),
    "restaurant_receipt": (restaurant_receipt, {"width": 380, "height": 800, "scale": 2.0}),
    "parking_ticket": (parking_ticket, {"width": 420, "height": 860, "scale": 2.0}),
}
