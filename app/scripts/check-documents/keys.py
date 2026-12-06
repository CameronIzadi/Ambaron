"""The answer key: field values as drawn, the key written from what a render shows, and the checks.

A case is built as a spec of drawn fields. Each field has an id (fid). The layout draws a field's
printed text inside an element marked data-f="<fid>", and the renderer reports on which page each
fid was found and where. The key is then written from the spec and that report, so a field the
layout did not draw is not_on_document, a field a degradation hid is unreadable, and the page of a
field is the page it was drawn on. Nothing in the key is typed by hand twice.

The shapes follow app/src/check/types.ts exactly; validate_reading() checks them before a key is
written.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from decimal import ROUND_HALF_UP, Decimal

# --- From app/src/check/types.ts -------------------------------------------------------------

FIELD_STATES = ("read", "unreadable", "not_on_document")
LABEL_MAX = 60
PRINTED_MAX = 40
PAGES_MAX = 6
LINES_MAX = 40
DOCUMENT_TYPES = (
    "dealer_quote",
    "buyers_order",
    "retail_installment_contract",
    "repair_estimate",
    "repair_invoice",
    "not_a_quote_or_estimate",
    "unreadable",
)
FEE_CATEGORIES = (
    "doc_fee",
    "electronic_filing",
    "dealer_prep",
    "destination",
    "advertising",
    "dealer_service",
    "other",
)
ADD_ON_CATEGORIES = (
    "paint_protection",
    "window_tint",
    "nitrogen",
    "theft_etch",
    "wheel_tire",
    "service_contract",
    "gap",
    "maintenance_plan",
    "appearance",
    "credit_insurance",
    "other",
)
PRICE_CATEGORIES = (
    "msrp",
    "selling_price",
    "market_adjustment",
    "dealer_discount",
    "manufacturer_rebate",
    "other_rebate",
)
GOVERNMENT_CATEGORIES = ("sales_tax", "local_tax", "title", "registration", "plate", "other_state_fee")
REPAIR_FEE_CATEGORIES = ("shop_supplies", "environmental", "diagnostic", "sublet", "discount", "other")
LEGIBILITY = ("clear", "partly_readable", "unreadable")
CONDITIONS = ("new", "used", "certified", "not_stated")
FINDING_CODES = (
    "lines_do_not_add_up",
    "total_does_not_add_up",
    "tax_does_not_match_rate",
    "amount_financed_does_not_add_up",
    "payment_does_not_match_terms",
    "finance_charge_does_not_match",
    "payment_not_checkable",
    "line_does_not_multiply",
    "doc_fee_above_cap",
    "doc_fee_between_tiers",
    "doc_fee_above_enforcement_level",
    "doc_fee_needs_cost_filing",
    "doc_fee_against_typical",
    "add_ons_found",
    "add_on_usually_optional",
    "california_add_on_rules",
    "market_adjustment",
    "florida_tax_differs",
    "florida_state_fees_outside_range",
    "state_base_tax",
    "no_state_tax_finding",
    "shop_fees_share",
    "florida_fee_statement_missing",
    "labour_taxed_where_exempt",
    "whole_bill_taxed_as_expected",
    "labour_rate",
    "fields_unreadable",
)

# --- Printing and parsing --------------------------------------------------------------------


def fmt_money(cents: int, style: str = "usd") -> str:
    """Print an amount the way a layout draws it.

    Styles: usd "$1,299.00"; plain "1,299.00"; usd0 "$1,299" (whole dollars only); bare
    "1299.00". Negatives: usd "-$1,000.00", plain and bare "(1,000.00)", usd0 "-$1,000".
    """
    neg = cents < 0
    a = abs(cents)
    dollars, rest = divmod(a, 100)
    if style == "usd0":
        if rest:
            raise ValueError(f"usd0 cannot print {cents} cents")
        body = f"{dollars:,}"
        return f"-${body}" if neg else f"${body}"
    if style == "bare":
        body = f"{dollars}.{rest:02d}"
        return f"({body})" if neg else body
    body = f"{dollars:,}.{rest:02d}"
    if style == "usd":
        return f"-${body}" if neg else f"${body}"
    if style == "plain":
        return f"({body})" if neg else body
    raise ValueError(style)


_MONEY_RE = re.compile(r"^(-)?\(?(-)?\$?\s?(-)?([0-9][0-9,]*)(\.[0-9]{1,2})?\)?$")


def parse_money(printed: str) -> int:
    """Parse a printed amount into cents; parentheses or a minus sign make it negative."""
    s = printed.strip()
    neg = s.startswith("(") and s.endswith(")")
    m = _MONEY_RE.match(s)
    if not m:
        raise ValueError(f"cannot parse money {printed!r}")
    if m.group(1) or m.group(2) or m.group(3):
        neg = True
    whole = m.group(4).replace(",", "")
    frac = (m.group(5) or ".00")[1:].ljust(2, "0")
    cents = int(whole) * 100 + int(frac)
    return -cents if neg else cents


def parse_number_milli(printed: str) -> int:
    s = printed.strip().replace(",", "")
    d = Decimal(s) * 1000
    if d != d.to_integral_value():
        raise ValueError(f"{printed!r} has more than three decimals")
    return int(d)


def parse_rate_bp(printed: str):
    s = printed.strip().replace("%", "").strip()
    d = Decimal(s) * 100
    if d == d.to_integral_value():
        return int(d)
    return float(d)


def round_half_up(x: Decimal) -> int:
    return int(x.quantize(Decimal(1), rounding=ROUND_HALF_UP))


def tax_of(base_cents: int, bp) -> int:
    return round_half_up(Decimal(base_cents) * Decimal(str(bp)) / Decimal(10000))


def monthly_payment(principal_cents: int, apr_bp, months: int) -> int:
    r = Decimal(str(apr_bp)) / Decimal(10000) / Decimal(12)
    p = Decimal(principal_cents)
    if r == 0:
        return round_half_up(p / months)
    pay = p * r / (1 - (1 + r) ** (-months))
    return round_half_up(pay)


# --- Drawn fields ----------------------------------------------------------------------------


@dataclass
class Money:
    fid: str
    label: str | None
    cents: int
    printed: str
    category: str | None = None
    rate: Rate | None = None


@dataclass
class Rate:
    fid: str
    printed: str
    bp: float | int


@dataclass
class Num:
    fid: str
    printed: str
    milli: int


@dataclass
class Text:
    fid: str
    value: str


class Fmt:
    """Makes drawn fields in one money style, so a layout prints what the key holds."""

    def __init__(self, style: str = "usd"):
        self.style = style

    def m(self, fid, label, cents, category=None, style=None, printed=None):
        p = printed if printed is not None else fmt_money(cents, style or self.style)
        return Money(fid, label, cents, p, category)


def rate(fid: str, bp, printed: str | None = None) -> Rate:
    if printed is None:
        d = Decimal(str(bp)) / 100
        printed = f"{d:.2f}%" if d == d.quantize(Decimal("0.01")) else f"{d.normalize()}%"
    return Rate(fid, printed, bp)


def num(fid: str, printed: str) -> Num:
    return Num(fid, printed, parse_number_milli(printed))


def text(fid: str, value: str) -> Text:
    return Text(fid, value)


# --- What the render reports -----------------------------------------------------------------


@dataclass
class RenderInfo:
    """Where each fid was drawn, and what the degradations did to it."""

    pages: int
    found: dict = field(default_factory=dict)  # fid -> page (1-based)
    unreadable: set = field(default_factory=set)  # smudged, under glare, cut through
    gone: set = field(default_factory=set)  # wholly below a crop
    gone_statement: bool = False  # a repair's Florida statement was cut off


def _empty_money():
    return {"state": "not_on_document", "printed": None, "amountCents": None, "label": None, "page": None}


def money_key(m: Money | None, info: RenderInfo):
    if m is None or m.fid not in info.found or m.fid in info.gone:
        return _empty_money()
    page = info.found[m.fid]
    if m.fid in info.unreadable:
        return {"state": "unreadable", "printed": None, "amountCents": None, "label": m.label, "page": page}
    return {"state": "read", "printed": m.printed, "amountCents": m.cents, "label": m.label, "page": page}


def rate_key(r: Rate | None, info: RenderInfo):
    if r is None or r.fid not in info.found or r.fid in info.gone:
        return {"state": "not_on_document", "printed": None, "basisPoints": None, "page": None}
    page = info.found[r.fid]
    if r.fid in info.unreadable:
        return {"state": "unreadable", "printed": None, "basisPoints": None, "page": page}
    return {"state": "read", "printed": r.printed, "basisPoints": r.bp, "page": page}


def num_key(n: Num | None, info: RenderInfo):
    if n is None or n.fid not in info.found or n.fid in info.gone:
        return {"state": "not_on_document", "printed": None, "milli": None, "page": None}
    page = info.found[n.fid]
    if n.fid in info.unreadable:
        return {"state": "unreadable", "printed": None, "milli": None, "page": page}
    return {"state": "read", "printed": n.printed, "milli": n.milli, "page": page}


def text_key(t: Text | None, info: RenderInfo):
    if t is None or t.fid not in info.found or t.fid in info.gone:
        return {"state": "not_on_document", "value": None, "page": None}
    page = info.found[t.fid]
    if t.fid in info.unreadable:
        return {"state": "unreadable", "value": None, "page": page}
    return {"state": "read", "value": t.value, "page": page}


def line_keys(lines, info: RenderInfo, government=False):
    """Lines of one kind. A line wholly cut off is not on the picture and is left out."""
    out = []
    for m in lines:
        if m.fid not in info.found or m.fid in info.gone:
            # A line never drawn, or wholly below a crop, is not in the picture.
            continue
        k = money_key(m, info)
        k["category"] = m.category
        if government:
            k["rate"] = rate_key(m.rate, info)
        out.append(k)
    return out


def all_fids(obj) -> list:
    """Every fid in a spec value, for checking that the layouts drew what they should."""
    out = []
    if isinstance(obj, (Money, Rate, Num, Text)):
        out.append(obj.fid)
        if isinstance(obj, Money) and obj.rate is not None:
            out.append(obj.rate.fid)
    elif isinstance(obj, dict):
        for v in obj.values():
            out += all_fids(v)
    elif isinstance(obj, (list, tuple)):
        for v in obj:
            out += all_fids(v)
    return out


# --- Validation against types.ts --------------------------------------------------------------


class KeyError_(Exception):
    pass


def _fail(path, msg):
    raise KeyError_(f"{path}: {msg}")


def _keys(path, obj, expected):
    if not isinstance(obj, dict):
        _fail(path, "not an object")
    got = set(obj)
    want = set(expected)
    if got != want:
        _fail(path, f"keys {sorted(got ^ want)} differ from the schema")


def _page(path, v, pages):
    if v is None:
        return
    if not isinstance(v, int) or isinstance(v, bool) or not (1 <= v <= PAGES_MAX) or v > pages:
        _fail(path, f"page {v!r} out of range (pages {pages})")


def _state_common(path, f, value_key, pages):
    st = f["state"]
    if st not in FIELD_STATES:
        _fail(path, f"state {st!r}")
    _page(path + ".page", f["page"], pages)
    if st == "read" and f["page"] is None:
        _fail(path, "read without a page")
    if st == "unreadable" and f["page"] is None:
        _fail(path, "unreadable without a page")
    if st == "not_on_document":
        if f["page"] is not None or f[value_key] is not None:
            _fail(path, "not_on_document with a page or value")
    if st != "read" and f[value_key] is not None:
        _fail(path, f"{value_key} set while {st}")


def _printed(path, p):
    if p is None:
        return
    if not isinstance(p, str) or len(p) > PRINTED_MAX:
        _fail(path, f"printed {p!r} longer than {PRINTED_MAX} or not text")


def check_money(path, f, pages, categories=None):
    want = ["state", "printed", "amountCents", "label", "page"]
    if categories is not None:
        want.append("category")
    _keys(path, f, want)
    _state_common(path, f, "amountCents", pages)
    _printed(path, f["printed"])
    if f["label"] is not None and (not isinstance(f["label"], str) or len(f["label"]) > LABEL_MAX):
        _fail(path, f"label {f['label']!r} too long")
    if f["state"] == "read":
        if f["printed"] is None or f["amountCents"] is None:
            _fail(path, "read without printed and cents")
        if not isinstance(f["amountCents"], int) or isinstance(f["amountCents"], bool):
            _fail(path, "amountCents not an integer")
        if parse_money(f["printed"]) != f["amountCents"]:
            _fail(path, f"printed {f['printed']!r} does not parse to {f['amountCents']}")
    if f["state"] == "not_on_document" and (f["printed"] is not None or f["label"] is not None):
        _fail(path, "not_on_document with printed or label")
    if f["state"] == "unreadable" and f["printed"] is not None:
        _fail(path, "unreadable with printed")
    if categories is not None and f["category"] not in categories:
        _fail(path, f"category {f['category']!r}")


def check_rate(path, f, pages):
    _keys(path, f, ["state", "printed", "basisPoints", "page"])
    _state_common(path, f, "basisPoints", pages)
    _printed(path, f["printed"])
    if f["state"] == "read":
        if f["printed"] is None or f["basisPoints"] is None:
            _fail(path, "read without printed and basis points")
        if parse_rate_bp(f["printed"]) != f["basisPoints"]:
            _fail(path, f"rate {f['printed']!r} is not {f['basisPoints']} bp")
    elif f["printed"] is not None:
        _fail(path, "printed while not read")


def check_number(path, f, pages):
    _keys(path, f, ["state", "printed", "milli", "page"])
    _state_common(path, f, "milli", pages)
    _printed(path, f["printed"])
    if f["state"] == "read":
        if f["printed"] is None or not isinstance(f["milli"], int):
            _fail(path, "read without printed and milli")
        if parse_number_milli(f["printed"]) != f["milli"]:
            _fail(path, f"number {f['printed']!r} is not {f['milli']} milli")
    elif f["printed"] is not None:
        _fail(path, "printed while not read")


def check_text(path, f, pages):
    _keys(path, f, ["state", "value", "page"])
    _state_common(path, f, "value", pages)
    if f["state"] == "read":
        if not isinstance(f["value"], str) or not f["value"] or len(f["value"]) > LABEL_MAX:
            _fail(path, f"value {f['value']!r}")


def _facts(path, r, pages):
    if r["documentType"] not in DOCUMENT_TYPES:
        _fail(path, "documentType")
    if r["pagesReceived"] != pages or not (1 <= pages <= PAGES_MAX):
        _fail(path, f"pagesReceived {r['pagesReceived']} is not {pages}")
    if r["legibility"] not in LEGIBILITY:
        _fail(path, "legibility")
    for b in ("wholeDocument", "textAddressedToReader"):
        if not isinstance(r[b], bool):
            _fail(path, f"{b} not a boolean")


def _business(path, b, pages):
    _keys(path, b, ["name", "city", "state"])
    for k in ("name", "city", "state"):
        check_text(f"{path}.{k}", b[k], pages)
    st = b["state"]
    if st["state"] == "read" and not re.fullmatch(r"[A-Z]{2}", st["value"]):
        _fail(path, "state is not a two-letter postal code")


def _vehicle(path, v, pages):
    _keys(path, v, ["year", "make", "model", "trim", "condition", "vin", "odometer"])
    for k in ("year", "make", "model", "trim", "vin"):
        check_text(f"{path}.{k}", v[k], pages)
    if v["condition"] not in CONDITIONS:
        _fail(path, "condition")
    check_number(f"{path}.odometer", v["odometer"], pages)


def _lines(path, arr, pages, cats, government=False):
    if not isinstance(arr, list) or len(arr) > LINES_MAX:
        _fail(path, "not a list or too long")
    for i, f in enumerate(arr):
        p = f"{path}[{i}]"
        if government:
            g = dict(f)
            r = g.pop("rate")
            check_money(p, g, pages, cats)
            check_rate(p + ".rate", r, pages)
        else:
            check_money(p, f, pages, cats)


FACT_KEYS = ["documentType", "pagesReceived", "legibility", "wholeDocument", "textAddressedToReader"]


def validate_car(r, pages):
    _keys(
        "expected",
        r,
        FACT_KEYS
        + ["dealer", "vehicle", "price", "fees", "addOns", "tradeIn", "government", "subtotal", "total"]
        + ["balanceDue", "finance"],
    )
    _facts("expected", r, pages)
    if r["documentType"] not in ("dealer_quote", "buyers_order", "retail_installment_contract"):
        _fail("expected.documentType", "not a car quote type")
    _business("expected.dealer", r["dealer"], pages)
    _vehicle("expected.vehicle", r["vehicle"], pages)
    _lines("expected.price", r["price"], pages, PRICE_CATEGORIES)
    _lines("expected.fees", r["fees"], pages, FEE_CATEGORIES)
    _lines("expected.addOns", r["addOns"], pages, ADD_ON_CATEGORIES)
    _keys("expected.tradeIn", r["tradeIn"], ["allowance", "payoff", "net"])
    for k in ("allowance", "payoff", "net"):
        check_money(f"expected.tradeIn.{k}", r["tradeIn"][k], pages)
    _lines("expected.government", r["government"], pages, GOVERNMENT_CATEGORIES, government=True)
    for k in ("subtotal", "total", "balanceDue"):
        check_money(f"expected.{k}", r[k], pages)
    fin = r["finance"]
    _keys(
        "expected.finance",
        fin,
        ["downPayment", "amountFinanced", "apr", "termMonths", "monthlyPayment", "financeCharge"]
        + ["totalOfPayments"],
    )
    for k in ("downPayment", "amountFinanced", "monthlyPayment", "financeCharge", "totalOfPayments"):
        check_money(f"expected.finance.{k}", fin[k], pages)
    check_rate("expected.finance.apr", fin["apr"], pages)
    check_number("expected.finance.termMonths", fin["termMonths"], pages)


def validate_repair(r, pages):
    _keys(
        "expected",
        r,
        FACT_KEYS
        + ["shop", "vehicle", "parts", "labour", "fees", "partsSubtotal", "labourSubtotal", "subtotal"]
        + ["taxes", "total", "amountPaid", "balanceDue", "floridaFeeStatementPrinted"],
    )
    _facts("expected", r, pages)
    if r["documentType"] not in ("repair_estimate", "repair_invoice"):
        _fail("expected.documentType", "not a repair type")
    _business("expected.shop", r["shop"], pages)
    _vehicle("expected.vehicle", r["vehicle"], pages)
    if len(r["parts"]) > LINES_MAX or len(r["labour"]) > LINES_MAX:
        _fail("expected", "too many lines")
    for i, p in enumerate(r["parts"]):
        path = f"expected.parts[{i}]"
        _keys(path, p, ["description", "quantity", "unitPrice", "lineTotal"])
        check_text(path + ".description", p["description"], pages)
        check_number(path + ".quantity", p["quantity"], pages)
        check_money(path + ".unitPrice", p["unitPrice"], pages)
        check_money(path + ".lineTotal", p["lineTotal"], pages)
    for i, p in enumerate(r["labour"]):
        path = f"expected.labour[{i}]"
        _keys(path, p, ["description", "hours", "rate", "lineTotal"])
        check_text(path + ".description", p["description"], pages)
        check_number(path + ".hours", p["hours"], pages)
        check_money(path + ".rate", p["rate"], pages)
        check_money(path + ".lineTotal", p["lineTotal"], pages)
    _lines("expected.fees", r["fees"], pages, REPAIR_FEE_CATEGORIES)
    for k in ("partsSubtotal", "labourSubtotal", "subtotal", "total", "amountPaid", "balanceDue"):
        check_money(f"expected.{k}", r[k], pages)
    _lines("expected.taxes", r["taxes"], pages, GOVERNMENT_CATEGORIES, government=True)
    if not isinstance(r["floridaFeeStatementPrinted"], bool):
        _fail("expected.floridaFeeStatementPrinted", "not a boolean")


def validate_none(r):
    _keys("expected", r, ["documentType", "legibility"])
    if r["documentType"] not in ("not_a_quote_or_estimate", "unreadable"):
        _fail("expected.documentType", "a none reading is not a quote or is unreadable")
    if r["legibility"] not in LEGIBILITY:
        _fail("expected.legibility", "legibility")


def validate_case(case: dict):
    _keys(
        "case",
        case,
        ["id", "kind", "description", "pages", "degradations", "expected", "plantedErrors"]
        + [k for k in ("dealerState", "shopState", "cutOff") if k in case],
    )
    if case["kind"] not in ("car_quote", "repair", "none"):
        _fail("case.kind", case["kind"])
    pages = case["pages"]
    if case["kind"] == "car_quote":
        if "dealerState" not in case:
            _fail("case", "a car quote names dealerState")
        validate_car(case["expected"], pages)
    elif case["kind"] == "repair":
        if "shopState" not in case:
            _fail("case", "a repair names shopState")
        validate_repair(case["expected"], pages)
    else:
        validate_none(case["expected"])
    for p in case["plantedErrors"]:
        code = p.split(":", 1)[0]
        if code not in FINDING_CODES:
            _fail("case.plantedErrors", f"{code!r} is not a finding code")


def unreadable_count(reading) -> int:
    """How many fields in a reading are unreadable, for its legibility."""
    n = 0
    if isinstance(reading, dict):
        if reading.get("state") == "unreadable":
            n += 1
        for v in reading.values():
            n += unreadable_count(v)
    elif isinstance(reading, list):
        for v in reading:
            n += unreadable_count(v)
    return n


def approx_equal(a: int, b: int, tol: int = 0) -> bool:
    return math.fabs(a - b) <= tol
