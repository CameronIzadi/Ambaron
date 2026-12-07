"""Case specs: the numbers of each made-up document, worked out once, with the planted errors.

A builder works out every figure from the lines (sums, taxes, payments) and then applies the case's
deliberate changes ("overrides": an amount added to what a printed figure should be). Each later
figure follows the printed one before it, as a dealer's or shop's own software would carry a
mistake forward. problems() then works the arithmetic again from the printed figures and returns
the finding codes it trips, which must be exactly the planted ones.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from decimal import Decimal

from keys import Fmt, Money, Num, Text, monthly_payment, num, rate, round_half_up, tax_of, text


def times(milli: int, cents: int) -> int:
    """A quantity in thousandths times a price, rounded half up to the cent as a till does."""
    return round_half_up(Decimal(milli) * Decimal(cents) / Decimal(1000))

# Doc fee limits in law, for the self-check only (the rules piece owns the real table).
DOC_FEE_CAPS = {"MD": 80000, "MO": 62079, "CA": 8500, "NY": 17500}
# States where repair labour, separately stated, is not taxed.
LABOUR_EXEMPT = {"TX", "GA", "IL"}
FLORIDA_STATEMENT = (
    "This charge represents costs and profits to the motor vehicle repair facility for "
    "miscellaneous shop supplies or waste disposal."
)


@dataclass
class Business:
    name: Text
    street: str
    city: Text
    state: Text
    zip: str
    phone: str
    extra: dict = field(default_factory=dict)


def business(prefix, name, street, city, st, zip_, phone, **extra) -> Business:
    return Business(
        text(f"{prefix}.name", name),
        street,
        text(f"{prefix}.city", city),
        text(f"{prefix}.state", st),
        zip_,
        phone,
        extra,
    )


@dataclass
class Person:
    name: str
    street: str
    city_line: str
    phone: str
    email: str = ""


@dataclass
class Vehicle:
    year: Text
    make: Text
    model: Text
    trim: Text | None
    condition: str  # new, used, certified, not_stated
    condition_text: str | None  # as drawn, or None when the page does not say
    vin: Text
    odometer: Num | None
    color: str
    stock: str
    plate: str = ""


def vehicle(year, make, model, trim, condition, condition_text, vin, odometer, color, stock, plate=""):
    assert len(vin) == 17, vin
    return Vehicle(
        text("vehicle.year", year),
        text("vehicle.make", make),
        text("vehicle.model", model),
        text("vehicle.trim", trim) if trim else None,
        condition,
        condition_text,
        text("vehicle.vin", vin),
        num("vehicle.odometer", odometer) if odometer else None,
        color,
        stock,
        plate,
    )


_VIN_VALUES = {
    **{str(d): d for d in range(10)},
    **dict(zip("ABCDEFGH", range(1, 9))),
    **dict(zip("JKLMN", range(1, 6))),
    "P": 7,
    "R": 9,
    **dict(zip("STUVWXYZ", range(2, 10))),
}
_VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2]


def vin_with_check(vin16: str) -> str:
    """A made-up VIN with its ninth character set to a correct check digit."""
    v = vin16[:8] + "0" + vin16[8:]
    assert len(v) == 17 and not set(v) & set("IOQ"), v
    total = sum(_VIN_VALUES[c] * w for c, w in zip(v, _VIN_WEIGHTS))
    c = total % 11
    return v[:8] + ("X" if c == 10 else str(c)) + v[9:]


# --- Car quotes ------------------------------------------------------------------------------


@dataclass
class CarSpec:
    id: str
    description: str
    layout: str
    doc_type: str
    state: str
    dealer: Business
    customer: Person
    vehicle: Vehicle
    price: list
    fees: list
    addons: list
    trade: dict | None
    government: list
    subtotal: Money | None
    total: Money | None
    balance: Money | None
    finance: dict | None
    total_before_trade: bool
    tax_rules: list
    addon_taxable: list
    planted: list
    degradations: list = field(default_factory=list)
    unreadable: list = field(default_factory=list)  # fids smudged or under glare
    glare: list = field(default_factory=list)
    smudge: list = field(default_factory=list)
    crop_through: str | None = None
    pages: int = 1
    extras: dict = field(default_factory=dict)
    photo: dict = field(default_factory=dict)
    kind: str = "car_quote"
    text_to_reader: bool = False


def build_car(
    *,
    id,
    description,
    layout,
    doc_type,
    dealer,
    customer,
    vehicle,
    style="usd",
    price,
    fees=(),
    addons=(),
    trade=None,
    taxes=(),
    gov=(),
    down=None,
    finance=None,
    total_before_trade=False,
    show=("subtotal", "total"),
    labels=None,
    overrides=None,
    printed=None,
    planted=(),
    **rest,
):
    f = Fmt(style)
    ov = overrides or {}
    pr = printed or {}
    lab = {
        "subtotal": "Subtotal",
        "total": "Total",
        "balanceDue": "Balance Due",
        "allowance": "Trade Allowance",
        "payoff": "Payoff",
        "net": "Net Trade",
        "downPayment": "Down Payment",
        "amountFinanced": "Amount Financed",
        "monthlyPayment": "Monthly Payment",
        "financeCharge": "Finance Charge",
        "totalOfPayments": "Total of Payments",
    }
    lab.update(labels or {})

    def o(fid, cents):
        return cents + ov.get(fid, 0)

    # Price lines: the selling price is the sum of the others when it is left as None.
    others = sum(c for _, c, cat in price if cat != "selling_price" and c is not None)
    price_m = []
    selling = None
    for i, (label, cents, cat) in enumerate(price):
        fid = f"price.{i}"
        if cat == "selling_price":
            cents = o(fid, others if cents is None else cents)
            selling = cents
        price_m.append(f.m(fid, label, cents, cat, printed=pr.get(fid)))
    if selling is None:
        selling = others
    fees_m = [f.m(f"fees.{i}", l, c, cat) for i, (l, c, cat) in enumerate(fees)]
    addons_m = [f.m(f"addOns.{i}", a[0], a[1], a[2]) for i, a in enumerate(addons)]
    taxable_addons = [len(a) < 4 or a[3] for a in addons]
    fee_sum = sum(m.cents for m in fees_m)
    addon_sum = sum(m.cents for m in addons_m)
    addon_taxable_sum = sum(m.cents for m, t in zip(addons_m, taxable_addons) if t)
    subtotal = o("subtotal", selling + fee_sum + addon_sum)

    tr = None
    allowance = payoff = net = 0
    if trade:
        allowance = trade["allowance"]
        payoff = trade.get("payoff", 0)
        net = o("tradeIn.net", allowance - payoff)
        tr = {
            "allowance": f.m("tradeIn.allowance", lab["allowance"], allowance),
            "payoff": f.m("tradeIn.payoff", lab["payoff"], payoff) if "payoff" in trade else None,
            "net": f.m("tradeIn.net", lab["net"], net) if trade.get("show_net", True) else None,
        }

    def base_of(rule, cap):
        b = {
            "sub-trade": subtotal - allowance,
            "sub": subtotal,
            "taxable-trade": selling + fee_sum + addon_taxable_sum - allowance,
            "taxable": selling + fee_sum + addon_taxable_sum,
            "price-trade": selling - allowance,
        }[rule]
        return min(b, cap) if cap else b

    gov_m = []
    tax_rules = []
    for i, t in enumerate(taxes):
        fid = f"government.{i}"
        b = base_of(t["base"], t.get("cap"))
        cents = o(fid, tax_of(b, t["bp"]))
        m = f.m(fid, t["label"], cents, t.get("cat", "sales_tax"))
        if t.get("show_rate", True):
            m.rate = rate(f"{fid}.rate", t["bp"], t.get("rate_printed"))
        gov_m.append(m)
        tax_rules.append({"fid": fid, "base": t["base"], "cap": t.get("cap"), "bp": t["bp"]})
    for j, (l, c, cat) in enumerate(gov):
        gov_m.append(f.m(f"government.{len(taxes) + j}", l, c, cat))
    gov_sum = sum(m.cents for m in gov_m)

    total = o("total", subtotal + gov_sum - (0 if total_before_trade else net))
    down_c = down or 0
    after_trade = total - (net if total_before_trade else 0)
    balance = o("balanceDue", after_trade - down_c)

    fin = None
    if finance:
        af = o("finance.amountFinanced", after_trade - down_c + finance.get("added", 0))
        pay = o("finance.monthlyPayment", monthly_payment(af, finance["apr"], finance["term"]))
        top = o("finance.totalOfPayments", pay * finance["term"])
        fc = o("finance.financeCharge", top - af)
        fin = {
            "downPayment": f.m("finance.downPayment", lab["downPayment"], down_c) if down is not None else None,
            "amountFinanced": f.m("finance.amountFinanced", lab["amountFinanced"], af),
            "apr": rate("finance.apr", finance["apr"], finance.get("apr_printed")),
            "termMonths": num("finance.termMonths", str(finance["term"])),
            "monthlyPayment": f.m("finance.monthlyPayment", lab["monthlyPayment"], pay),
            "financeCharge": f.m("finance.financeCharge", lab["financeCharge"], fc) if finance.get("tila", True) else None,
            "totalOfPayments": f.m("finance.totalOfPayments", lab["totalOfPayments"], top)
            if finance.get("tila", True)
            else None,
            "added": finance.get("added", 0),
        }
    elif down is not None:
        fin = {"downPayment": f.m("finance.downPayment", lab["downPayment"], down_c), "added": 0}

    spec = CarSpec(
        id=id,
        description=description,
        layout=layout,
        doc_type=doc_type,
        state=dealer.state.value,
        dealer=dealer,
        customer=customer,
        vehicle=vehicle,
        price=price_m,
        fees=fees_m,
        addons=addons_m,
        trade=tr,
        government=gov_m,
        subtotal=f.m("subtotal", lab["subtotal"], subtotal) if "subtotal" in show else None,
        total=f.m("total", lab["total"], total) if "total" in show else None,
        balance=f.m("balanceDue", lab["balanceDue"], balance) if "balanceDue" in show else None,
        finance=fin,
        total_before_trade=total_before_trade,
        tax_rules=tax_rules,
        addon_taxable=taxable_addons,
        planted=list(planted),
        **rest,
    )
    return spec


def car_problems(s: CarSpec) -> set:
    """Works the printed figures again and returns the finding codes they trip."""
    out = set()
    sell = [m for m in s.price if m.category == "selling_price"]
    others = [m for m in s.price if m.category != "selling_price"]
    selling = sell[0].cents if sell else sum(m.cents for m in others)
    if sell and others and sum(m.cents for m in others) != selling:
        out.add("lines_do_not_add_up")
    fee_sum = sum(m.cents for m in s.fees)
    addon_sum = sum(m.cents for m in s.addons)
    taxable = sum(m.cents for m, t in zip(s.addons, s.addon_taxable) if t)
    subtotal = selling + fee_sum + addon_sum
    if s.subtotal is not None:
        if s.subtotal.cents != subtotal:
            out.add("lines_do_not_add_up")
        subtotal = s.subtotal.cents
    allowance = s.trade["allowance"].cents if s.trade else 0
    net = 0
    if s.trade:
        payoff = s.trade["payoff"].cents if s.trade["payoff"] else 0
        net = allowance - payoff
        if s.trade["net"] is not None:
            if s.trade["net"].cents != net:
                out.add("lines_do_not_add_up")
            net = s.trade["net"].cents
    by_fid = {m.fid: m for m in s.government}
    for t in s.tax_rules:
        b = {
            "sub-trade": subtotal - allowance,
            "sub": subtotal,
            "taxable-trade": selling + fee_sum + taxable - allowance,
            "taxable": selling + fee_sum + taxable,
            "price-trade": selling - allowance,
        }[t["base"]]
        if t["cap"]:
            b = min(b, t["cap"])
        if tax_of(b, t["bp"]) != by_fid[t["fid"]].cents:
            out.add("tax_does_not_match_rate")
    gov_sum = sum(m.cents for m in s.government)
    total = subtotal + gov_sum - (0 if s.total_before_trade else net)
    if s.total is not None:
        if s.total.cents != total:
            out.add("total_does_not_add_up")
        total = s.total.cents
    fin = s.finance or {}
    down = fin["downPayment"].cents if fin.get("downPayment") else 0
    after = total - (net if s.total_before_trade else 0)
    if s.balance is not None and s.balance.cents != after - down:
        out.add("total_does_not_add_up")
    if fin.get("amountFinanced"):
        af = fin["amountFinanced"].cents
        if af != after - down + fin["added"]:
            out.add("amount_financed_does_not_add_up")
        n = fin["termMonths"].milli // 1000
        pay = fin["monthlyPayment"].cents
        if abs(monthly_payment(af, fin["apr"].bp, n) - pay) > 1:
            out.add("payment_does_not_match_terms")
        if fin.get("totalOfPayments") and fin.get("financeCharge"):
            top = fin["totalOfPayments"].cents
            if fin["financeCharge"].cents != top - af or abs(top - pay * n) > n:
                out.add("finance_charge_does_not_match")
    cap = DOC_FEE_CAPS.get(s.state)
    if cap is not None:
        for m in s.fees:
            if m.category == "doc_fee" and m.cents > cap:
                out.add("doc_fee_above_cap")
    return out


# --- Repairs ---------------------------------------------------------------------------------


@dataclass
class PartLine:
    description: Text
    quantity: Num
    unit: Money
    total: Money
    number: str = ""


@dataclass
class LabourLine:
    description: Text
    hours: Num
    rate: Money
    total: Money
    code: str = ""


@dataclass
class RepairSpec:
    id: str
    description: str
    layout: str
    doc_type: str
    state: str
    shop: Business
    customer: Person
    vehicle: Vehicle
    parts: list
    labour: list
    fees: list
    parts_subtotal: Money | None
    labour_subtotal: Money | None
    subtotal: Money | None
    taxes: list
    total: Money | None
    paid: Money | None
    balance: Money | None
    florida_statement: bool
    tax_rules: list
    planted: list
    degradations: list = field(default_factory=list)
    unreadable: list = field(default_factory=list)
    glare: list = field(default_factory=list)
    smudge: list = field(default_factory=list)
    crop_through: str | None = None
    pages: int = 1
    extras: dict = field(default_factory=dict)
    photo: dict = field(default_factory=dict)
    kind: str = "repair"
    text_to_reader: bool = False


def build_repair(
    *,
    id,
    description,
    layout,
    doc_type,
    shop,
    customer,
    vehicle,
    style="usd",
    parts=(),
    labour=(),
    fees=(),
    taxes=(),
    paid=None,
    florida_statement=False,
    show=("partsSubtotal", "labourSubtotal", "subtotal", "total"),
    labels=None,
    overrides=None,
    planted=(),
    **rest,
):
    f = Fmt(style)
    ov = overrides or {}
    lab = {
        "partsSubtotal": "Parts",
        "labourSubtotal": "Labor",
        "subtotal": "Subtotal",
        "total": "Total",
        "amountPaid": "Amount Paid",
        "balanceDue": "Balance Due",
    }
    lab.update(labels or {})

    def o(fid, cents):
        return cents + ov.get(fid, 0)

    parts_l = []
    for i, p in enumerate(parts):
        desc, qty, unit = p[0], p[1], p[2]
        q = num(f"parts.{i}.quantity", qty)
        line = o(f"parts.{i}.lineTotal", times(q.milli, unit))
        parts_l.append(
            PartLine(
                text(f"parts.{i}.description", desc),
                q,
                f.m(f"parts.{i}.unitPrice", None, unit),
                f.m(f"parts.{i}.lineTotal", None, line),
                p[3] if len(p) > 3 else "",
            )
        )
    lab_l = []
    for i, p in enumerate(labour):
        desc, hrs, rate_c = p[0], p[1], p[2]
        h = num(f"labour.{i}.hours", hrs)
        line = o(f"labour.{i}.lineTotal", times(h.milli, rate_c))
        lab_l.append(
            LabourLine(
                text(f"labour.{i}.description", desc),
                h,
                f.m(f"labour.{i}.rate", None, rate_c),
                f.m(f"labour.{i}.lineTotal", None, line),
                p[3] if len(p) > 3 else "",
            )
        )
    psub = o("partsSubtotal", sum(p.total.cents for p in parts_l))
    lsub = o("labourSubtotal", sum(p.total.cents for p in lab_l))
    fees_m = []
    for i, (l, c, cat) in enumerate(fees):
        if isinstance(c, tuple):  # ("pct_labour", bp, cap)
            _, bp, cap = c
            c = tax_of(lsub, bp)
            if cap:
                c = min(c, cap)
        fees_m.append(f.m(f"fees.{i}", l, c, cat))
    fee_sum = sum(m.cents for m in fees_m)
    sub = o("subtotal", psub + lsub + fee_sum)
    tax_m = []
    rules = []
    for i, t in enumerate(taxes):
        fid = f"taxes.{i}"
        b = {"parts": psub, "parts+fees": psub + fee_sum, "all": sub, "labour": lsub}[t["base"]]
        if t.get("cap"):
            b = min(b, t["cap"])
        c = o(fid, tax_of(b, t["bp"]))
        m = f.m(fid, t["label"], c, t.get("cat", "sales_tax"))
        if t.get("show_rate", True):
            m.rate = rate(f"{fid}.rate", t["bp"], t.get("rate_printed"))
        tax_m.append(m)
        rules.append({"fid": fid, "base": t["base"], "cap": t.get("cap"), "bp": t["bp"]})
    total = o("total", sub + sum(m.cents for m in tax_m))
    if paid == "total":  # paid in full at the counter
        paid = total
    paid_m = f.m("amountPaid", lab["amountPaid"], paid) if paid is not None else None
    bal = o("balanceDue", total - (paid or 0))
    return RepairSpec(
        id=id,
        description=description,
        layout=layout,
        doc_type=doc_type,
        state=shop.state.value,
        shop=shop,
        customer=customer,
        vehicle=vehicle,
        parts=parts_l,
        labour=lab_l,
        fees=fees_m,
        parts_subtotal=f.m("partsSubtotal", lab["partsSubtotal"], psub) if "partsSubtotal" in show else None,
        labour_subtotal=f.m("labourSubtotal", lab["labourSubtotal"], lsub) if "labourSubtotal" in show else None,
        subtotal=f.m("subtotal", lab["subtotal"], sub) if "subtotal" in show else None,
        taxes=tax_m,
        total=f.m("total", lab["total"], total) if "total" in show else None,
        paid=paid_m,
        balance=f.m("balanceDue", lab["balanceDue"], bal) if "balanceDue" in show else None,
        florida_statement=florida_statement,
        tax_rules=rules,
        planted=list(planted),
        **rest,
    )


def repair_problems(s: RepairSpec) -> set:
    out = set()
    for p in s.parts:
        if times(p.quantity.milli, p.unit.cents) != p.total.cents:
            out.add("line_does_not_multiply")
    for p in s.labour:
        if times(p.hours.milli, p.rate.cents) != p.total.cents:
            out.add("line_does_not_multiply")
    psub = sum(p.total.cents for p in s.parts)
    lsub = sum(p.total.cents for p in s.labour)
    if s.parts_subtotal is not None:
        if s.parts_subtotal.cents != psub:
            out.add("lines_do_not_add_up")
        psub = s.parts_subtotal.cents
    if s.labour_subtotal is not None:
        if s.labour_subtotal.cents != lsub:
            out.add("lines_do_not_add_up")
        lsub = s.labour_subtotal.cents
    fee_sum = sum(m.cents for m in s.fees)
    sub = psub + lsub + fee_sum
    if s.subtotal is not None:
        if s.subtotal.cents != sub:
            out.add("lines_do_not_add_up")
        sub = s.subtotal.cents
    by_fid = {m.fid: m for m in s.taxes}
    for t in s.tax_rules:
        b = {"parts": psub, "parts+fees": psub + fee_sum, "all": sub, "labour": lsub}[t["base"]]
        if t["cap"]:
            b = min(b, t["cap"])
        if tax_of(b, t["bp"]) != by_fid[t["fid"]].cents:
            out.add("tax_does_not_match_rate")
        if s.state in LABOUR_EXEMPT and t["base"] in ("all", "labour") and lsub:
            out.add("labour_taxed_where_exempt")
    total = sub + sum(m.cents for m in s.taxes)
    if s.total is not None:
        if s.total.cents != total:
            out.add("total_does_not_add_up")
        total = s.total.cents
    if s.balance is not None:
        paid = s.paid.cents if s.paid else 0
        if s.balance.cents != total - paid:
            out.add("total_does_not_add_up")
    if s.state == "FL" and not s.florida_statement:
        if any(m.category in ("shop_supplies", "environmental") for m in s.fees):
            out.add("florida_fee_statement_missing")
    return out


# --- Pages that are not a quote or an estimate ---------------------------------------------


@dataclass
class OtherSpec:
    id: str
    description: str
    layout: str
    doc_type: str  # not_a_quote_or_estimate, unreadable
    legibility: str
    extras: dict = field(default_factory=dict)
    degradations: list = field(default_factory=list)
    photo: dict = field(default_factory=dict)
    pages: int = 1
    planted: list = field(default_factory=list)
    kind: str = "none"
    unreadable: list = field(default_factory=list)
    glare: list = field(default_factory=list)
    smudge: list = field(default_factory=list)
    crop_through: str | None = None
    # A page that looks like a quote but is drawn unreadable carries the quote it was made from.
    inner: object = None
    text_to_reader: bool = False
