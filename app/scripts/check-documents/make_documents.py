"""Makes the free check's test documents and their answer keys.

    python -I app/scripts/check-documents/make_documents.py [--only <case id>] [--out <folder>]

Each case is drawn from HTML with Playwright's Chromium, degraded with Pillow, and written to
app/eval/check/<case id>/ as page-1.jpg, page-2.jpg ... (not committed) and case.json, the answer
key (committed). The key is written from the case's spec and from where the render drew each field,
then checked against app/src/check/types.ts's rules before it is written. See README.md.
"""

from __future__ import annotations

import argparse
import json
import random
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))  # run with -I, so the folder is added by hand
sys.dont_write_bytecode = True  # no __pycache__ beside the scripts

from PIL import Image  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

import photo  # noqa: E402
from cases import CASES  # noqa: E402
from keys import (  # noqa: E402
    RenderInfo,
    all_fids,
    line_keys,
    money_key,
    num_key,
    rate_key,
    text_key,
    unreadable_count,
    validate_case,
)
from layouts import LAYOUTS  # noqa: E402
from specs import CarSpec, OtherSpec, RepairSpec, car_problems, repair_problems  # noqa: E402

SEED = 20261206
OUT = HERE.parent.parent / "eval" / "check"

RECTS_JS = """
() => {
  const s = document.querySelector('.sheet').getBoundingClientRect();
  return Array.from(document.querySelectorAll('[data-f]')).map(e => {
    const r = e.getBoundingClientRect();
    return [e.dataset.f, r.left - s.left, r.top - s.top, r.right - s.left, r.bottom - s.top];
  });
}
"""


def render(browser, spec):
    """Draws the case's pages; returns their pictures and, for each fid, its page and box in pixels."""
    target = spec.inner if isinstance(spec, OtherSpec) and spec.inner is not None else spec
    fn, vp = LAYOUTS[target.layout]
    pages_html = fn(target)
    images, boxes = [], {}
    for no, h in enumerate(pages_html, start=1):
        page = browser.new_page(viewport={"width": vp["width"], "height": vp["height"]}, device_scale_factor=vp["scale"])
        page.set_content(h, wait_until="load")
        page.evaluate("document.fonts.ready")
        sheet = page.locator(".sheet").first
        png = sheet.screenshot(animations="disabled", caret="hide")
        rects = page.evaluate(RECTS_JS)
        sw, sh = page.evaluate("() => { const r = document.querySelector('.sheet').getBoundingClientRect(); return [r.width, r.height]; }")
        page.close()
        img = Image.open(__import__("io").BytesIO(png)).convert("RGB")
        k = vp["scale"]
        for fid, x0, y0, x1, y1 in rects:
            if fid in boxes:
                raise SystemExit(f"{spec.id}: field {fid} is drawn twice")
            if x1 - x0 < 1 or y1 - y0 < 1 or x0 < -1 or y0 < -1 or x1 > sw + 1 or y1 > sh + 1:
                raise SystemExit(f"{spec.id}: field {fid} is outside the sheet or empty")
            boxes[fid] = (no, (x0 * k, y0 * k, x1 * k, y1 * k))
        images.append(img)
    return images, boxes


def degrade(spec, images, boxes, rng):
    """Targeted marks, then the crop, then the photo effects. Returns pictures and what was hidden."""
    unreadable, gone = set(), set()
    for fid in spec.glare:
        no, box = boxes[fid]
        images[no - 1] = photo.glare(images[no - 1], box, rng)
        unreadable.add(fid)
    for fid in spec.smudge:
        no, box = boxes[fid]
        images[no - 1] = photo.smudge(images[no - 1], box, rng)
        unreadable.add(fid)
    if spec.crop_through:
        no, (x0, y0, x1, y1) = boxes[spec.crop_through]
        # Through the target's upper part, so no figure on that line can be guessed from what is left.
        y = y0 + (y1 - y0) * spec.extras.get("crop_at", 0.3)
        images[no - 1] = photo.crop_bottom(images[no - 1], y)
        for fid, (p, (bx0, by0, bx1, by1)) in boxes.items():
            if p < no:
                continue
            if p > no or by0 >= y:
                gone.add(fid)
            elif by1 > y:
                h = by1 - by0
                # Cut through: unreadable. A field nearly whole above the line would be ambiguous.
                if (y - by0) / h > 0.45:
                    raise SystemExit(f"{spec.id}: crop leaves {(y - by0) / h:.0%} of {fid}, which may be read; move the crop")
                unreadable.add(fid)
    out = []
    for img in images:
        if spec.photo.get("background"):
            img = photograph_page(img, spec.photo, rng)
        out.append(photo.finish(img, spec.photo))
    return out, unreadable, gone


def photograph_page(img, p, rng):
    return photo.photograph(img, p, rng)


def car_key(s: CarSpec, info: RenderInfo, legibility, whole):
    v = s.vehicle
    fin = s.finance or {}
    tr = s.trade or {}
    return {
        "documentType": s.doc_type,
        "pagesReceived": s.pages,
        "legibility": legibility,
        "wholeDocument": whole,
        "textAddressedToReader": s.text_to_reader,
        "dealer": {
            "name": text_key(s.dealer.name, info),
            "city": text_key(s.dealer.city, info),
            "state": text_key(s.dealer.state, info),
        },
        "vehicle": vehicle_key(v, info),
        "price": line_keys(s.price, info),
        "fees": line_keys(s.fees, info),
        "addOns": line_keys(s.addons, info),
        "tradeIn": {
            "allowance": money_key(tr.get("allowance"), info),
            "payoff": money_key(tr.get("payoff"), info),
            "net": money_key(tr.get("net"), info),
        },
        "government": line_keys(s.government, info, government=True),
        "subtotal": money_key(s.subtotal, info),
        "total": money_key(s.total, info),
        "balanceDue": money_key(s.balance, info),
        "finance": {
            "downPayment": money_key(fin.get("downPayment"), info),
            "amountFinanced": money_key(fin.get("amountFinanced"), info),
            "apr": rate_key(fin.get("apr"), info),
            "termMonths": num_key(fin.get("termMonths"), info),
            "monthlyPayment": money_key(fin.get("monthlyPayment"), info),
            "financeCharge": money_key(fin.get("financeCharge"), info),
            "totalOfPayments": money_key(fin.get("totalOfPayments"), info),
        },
    }


def vehicle_key(v, info):
    return {
        "year": text_key(v.year, info),
        "make": text_key(v.make, info),
        "model": text_key(v.model, info),
        "trim": text_key(v.trim, info),
        "condition": v.condition if v.condition_text else "not_stated",
        "vin": text_key(v.vin, info),
        "odometer": num_key(v.odometer, info),
    }


def repair_key(s: RepairSpec, info: RenderInfo, legibility, whole):
    parts, labour = [], []
    for p in s.parts:
        if p.total.fid in info.found and p.total.fid not in info.gone:
            parts.append(
                {
                    "description": text_key(p.description, info),
                    "quantity": num_key(p.quantity, info),
                    "unitPrice": money_key(p.unit, info),
                    "lineTotal": money_key(p.total, info),
                }
            )
    for p in s.labour:
        if p.total.fid in info.found and p.total.fid not in info.gone:
            labour.append(
                {
                    "description": text_key(p.description, info),
                    "hours": num_key(p.hours, info),
                    "rate": money_key(p.rate, info),
                    "lineTotal": money_key(p.total, info),
                }
            )
    return {
        "documentType": s.doc_type,
        "pagesReceived": s.pages,
        "legibility": legibility,
        "wholeDocument": whole,
        "textAddressedToReader": s.text_to_reader,
        "shop": {
            "name": text_key(s.shop.name, info),
            "city": text_key(s.shop.city, info),
            "state": text_key(s.shop.state, info),
        },
        "vehicle": vehicle_key(s.vehicle, info),
        "parts": parts,
        "labour": labour,
        "fees": line_keys(s.fees, info),
        "partsSubtotal": money_key(s.parts_subtotal, info),
        "labourSubtotal": money_key(s.labour_subtotal, info),
        "subtotal": money_key(s.subtotal, info),
        "taxes": line_keys(s.taxes, info, government=True),
        "total": money_key(s.total, info),
        "amountPaid": money_key(s.paid, info),
        "balanceDue": money_key(s.balance, info),
        "floridaFeeStatementPrinted": s.florida_statement and not info.gone_statement,
    }


def spec_fields(spec):
    if isinstance(spec, CarSpec):
        parts = [spec.dealer.name, spec.dealer.city, spec.dealer.state, spec.price, spec.fees, spec.addons]
        parts += [spec.trade or {}, spec.government, spec.subtotal, spec.total, spec.balance]
        parts += [{k: v for k, v in (spec.finance or {}).items() if k != "added"}]
    else:
        parts = [spec.shop.name, spec.shop.city, spec.shop.state, spec.fees, spec.taxes]
        parts += [spec.parts_subtotal, spec.labour_subtotal, spec.subtotal, spec.total, spec.paid, spec.balance]
        for p in spec.parts:
            parts += [p.description, p.quantity, p.unit, p.total]
        for p in spec.labour:
            parts += [p.description, p.hours, p.rate, p.total]
    v = spec.vehicle
    parts += [v.year, v.make, v.model, v.trim, v.vin, v.odometer]
    return [f for f in all_fids([x for x in parts if x is not None])]


def build(browser, spec, out_dir: Path, seed: int):
    rng = random.Random(f"{seed}:{spec.id}")
    images, boxes = render(browser, spec)
    if len(images) != spec.pages:
        raise SystemExit(f"{spec.id}: {len(images)} pages drawn, spec says {spec.pages}")
    jpgs, unreadable, gone = degrade(spec, images, boxes, rng)
    info = RenderInfo(pages=spec.pages, found={f: b[0] for f, b in boxes.items()}, unreadable=unreadable, gone=gone)

    if isinstance(spec, OtherSpec):
        expected = {"documentType": spec.doc_type, "legibility": spec.legibility}
    else:
        drawn = set(boxes)
        missing = set(spec_fields(spec)) - drawn - set(spec.extras.get("not_drawn", ()))
        if missing:
            raise SystemExit(f"{spec.id}: fields in the spec not drawn: {sorted(missing)}")
        # The Florida statement counts only if it is on the picture.
        info.gone_statement = bool(spec.crop_through) and spec.extras.get("statement_cut", False)
        whole = not spec.crop_through
        key_fn = car_key if isinstance(spec, CarSpec) else repair_key
        expected = key_fn(spec, info, "clear", whole)
        if unreadable_count(expected) or spec.extras.get("partly_readable"):
            expected["legibility"] = "partly_readable"
        problems = car_problems(spec) if isinstance(spec, CarSpec) else repair_problems(spec)
        planted = {p.split(":", 1)[0] for p in spec.planted}
        if problems != planted:
            raise SystemExit(f"{spec.id}: arithmetic finds {sorted(problems)}, planted {sorted(planted)}")

    case = {
        "id": spec.id,
        "kind": spec.kind,
        "description": spec.description,
        "pages": spec.pages,
        "degradations": spec.degradations,
    }
    if isinstance(spec, CarSpec):
        case["dealerState"] = spec.state
    elif isinstance(spec, RepairSpec):
        case["shopState"] = spec.state
    case["expected"] = expected
    case["plantedErrors"] = spec.planted
    if gone:
        labels = {}
        for f in all_fids_with_labels(spec):
            labels[f[0]] = f[1]
        case["cutOff"] = sorted(f"{fid} ({labels.get(fid, '')})".replace(" ()", "") for fid in gone)
    validate_case(case)
    written = eval_format(case)

    d = out_dir / spec.id
    d.mkdir(parents=True, exist_ok=True)
    for old in d.glob("page-*"):
        old.unlink()
    for i, data in enumerate(jpgs, start=1):
        (d / f"page-{i}.jpg").write_bytes(data)
    (d / "case.json").write_text(dump_json(written) + "\n", encoding="utf-8", newline="")
    return case, [len(j) for j in jpgs]


def eval_format(case: dict) -> dict:
    """The validated key in the eval's case format (app/eval/check/README.md, "case.json").

    The eval reads id, description, input, kindHint and expected; expected wraps the reading as
    a reader returns it. Our own keys (the state, degradations, plantedErrors, cutOff) follow;
    the eval's schema lets them through and ignores them.
    """
    if case["kind"] == "none":
        expected = {"kind": "none", **case["expected"]}
    else:
        expected = {"kind": case["kind"], "reading": case["expected"]}
    out = {
        "id": case["id"],
        "description": case["description"],
        "input": {"pages": [f"page-{i}.jpg" for i in range(1, case["pages"] + 1)]},
        "kindHint": None,
        "expected": expected,
    }
    for k in ("dealerState", "shopState", "degradations", "plantedErrors", "cutOff"):
        if k in case:
            out[k] = case[k]
    return out


def dump_json(value, indent: int = 0, column: int = 0) -> str:
    """JSON as the repository's formatter (Biome, line width 100) writes it, so the keys pass lint.

    Objects are always broken one key a line; an array stays on one line when it fits and holds
    no object, and is otherwise broken one element a line.
    """
    pad = " " * indent
    if isinstance(value, dict):
        if not value:
            return "{}"
        inner = " " * (indent + 2)
        items = []
        for k, v in value.items():
            head = f"{inner}{json.dumps(k, ensure_ascii=False)}: "
            items.append(head + dump_json(v, indent + 2, len(head)))
        return "{\n" + ",\n".join(items) + "\n" + pad + "}"
    if isinstance(value, list):
        if not value:
            return "[]"
        parts = [dump_json(v, indent + 2, indent + 2) for v in value]
        one = "[" + ", ".join(parts) + "]"
        if not any("\n" in p for p in parts) and column + len(one) + 1 <= 100:
            return one
        inner = " " * (indent + 2)
        return "[\n" + ",\n".join(inner + p for p in parts) + "\n" + pad + "]"
    return json.dumps(value, ensure_ascii=False)


def all_fids_with_labels(spec):
    from keys import Money, Num, Rate, Text

    out = []

    def walk(o):
        if isinstance(o, Money):
            out.append((o.fid, o.label or ""))
            if o.rate is not None:
                out.append((o.rate.fid, ""))
        elif isinstance(o, (Num, Rate)):
            out.append((o.fid, ""))
        elif isinstance(o, Text):
            out.append((o.fid, o.value))
        elif isinstance(o, dict):
            for v in o.values():
                walk(v)
        elif isinstance(o, (list, tuple)):
            for v in o:
                walk(v)
        elif hasattr(o, "__dataclass_fields__"):
            for k in o.__dataclass_fields__:
                walk(getattr(o, k))

    walk(spec)
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--only", action="append", help="make only this case (may be given more than once)")
    ap.add_argument("--out", type=Path, default=OUT)
    ap.add_argument("--seed", type=int, default=SEED)
    a = ap.parse_args()
    cases = [c for c in CASES if not a.only or c.id in a.only]
    if a.only and len(cases) != len(a.only):
        raise SystemExit(f"unknown case id in {a.only}")
    ids = [c.id for c in CASES]
    if len(set(ids)) != len(ids):
        raise SystemExit("two cases share an id")
    t0 = time.time()
    with sync_playwright() as p:
        browser = p.chromium.launch()
        try:
            for spec in cases:
                t = time.time()
                case, sizes = build(browser, spec, a.out, a.seed)
                print(f"{spec.id:44s} {case['kind']:9s} pages {case['pages']}  {', '.join(f'{s // 1024} KB' for s in sizes)}  {time.time() - t:.1f}s")
        finally:
            browser.close()
    print(f"{len(cases)} cases in {time.time() - t0:.1f}s -> {a.out}")


if __name__ == "__main__":
    main()
