// What code keeps of a reading (src/check/normalize.ts): its own parse of every printed figure,
// a figure that disagrees taken as unreadable, labels cleaned and cut, and the VIN cut to eleven.

import { describe, expect, it } from "vitest";
import {
  cleanText,
  keptLabel,
  normalizeCarQuote,
  normalizeMoney,
  normalizeNumber,
  normalizeRate,
  normalizeRepair,
  normalizeText,
  normalizeVin,
  parseMoney,
  parseNumber,
  parseRate,
} from "../src/check/normalize.js";
import { LABEL_MAX, type MoneyField } from "../src/check/types.js";
import { carQuote, money, notOn, rate, repair, text } from "./check-fixtures.js";

describe("parseMoney", () => {
  it.each([
    ["$1,299.00", 129_900],
    ["1299", 129_900],
    ["$ 1,299", 129_900],
    ["0.00", 0],
    ["$0", 0],
    ["1,234,567.89", 123_456_789],
    ["(500.00)", -50_000],
    ["($500.00)", -50_000],
    ["-500.00", -50_000],
    ["-$500.00", -50_000],
    ["$-500.00", -50_000],
    ["500.00-", -50_000],
    ["500.00 CR", -50_000],
    ["500.00CR", -50_000],
    ["N/C", 0],
    ["No Charge", 0],
    ["-0.00", 0],
  ])("reads %s as %i cents", (printed, cents) => {
    expect(parseMoney(printed)).toBe(cents);
  });

  it.each([
    "",
    "$",
    "12,99",
    "1,2999",
    "1.299,00",
    "1299.5",
    "1299.500",
    "1 299",
    "--500",
    "(-500)",
    "-(500)",
    "-500 CR",
    "EUR 500",
    "500 USD",
    "$1,299.00 approx",
    "abc",
    "$100,000,000.01",
    "Infinity",
  ])("refuses %s", (printed) => {
    expect(parseMoney(printed)).toBeNull();
  });
});

describe("parseNumber and parseRate", () => {
  it("reads numbers into thousandths and refuses the ambiguous", () => {
    expect(parseNumber("1.5")).toBe(1_500);
    expect(parseNumber("4")).toBe(4_000);
    expect(parseNumber("0.125")).toBe(125);
    expect(parseNumber("-1")).toBe(-1_000);
    expect(parseNumber("12,500")).toBe(12_500_000);
    expect(parseNumber("1,5")).toBeNull();
    expect(parseNumber("1.2345")).toBeNull();
    expect(parseNumber("two")).toBeNull();
    expect(parseNumber("1000001")).toBeNull();
  });

  it("reads rates into basis points and refuses the ambiguous", () => {
    expect(parseRate("6.9%")).toBe(690);
    expect(parseRate("6.900 %")).toBe(690);
    expect(parseRate("6.875")).toBe(687.5);
    expect(parseRate("6.9375%")).toBe(693.75);
    expect(parseRate("0%")).toBe(0);
    expect(parseRate("100%")).toBe(10_000);
    expect(parseRate("100.01%")).toBeNull();
    expect(parseRate("6,9%")).toBeNull();
    expect(parseRate("-6.9%")).toBeNull();
    expect(parseRate("6.90001%")).toBeNull();
  });
});

describe("normalizeMoney", () => {
  it("keeps a read amount that its printed text gives", () => {
    expect(normalizeMoney(money("$1,299.00", 129_900, "Doc Fee"))).toMatchObject({
      state: "read",
      amountCents: 129_900,
      printed: "$1,299.00",
      label: "Doc Fee",
    });
  });

  it("makes a read amount unreadable when the parse disagrees, is refused or is missing", () => {
    const disagree = normalizeMoney(money("$1,299.00", 12_990));
    expect(disagree).toMatchObject({ state: "unreadable", amountCents: null });
    const refused = normalizeMoney(money("12,99", 1_299));
    expect(refused).toMatchObject({ state: "unreadable", amountCents: null, printed: null });
    const noAmount = normalizeMoney({ ...money("$5.00", 500), amountCents: null });
    expect(noAmount.state).toBe("unreadable");
    const noPrinted = normalizeMoney({ ...money("$5.00", 500), printed: null });
    expect(noPrinted.state).toBe("unreadable");
  });

  it("never lets a field that is not read carry an amount", () => {
    const field: MoneyField = { ...money("$5.00", 500), state: "unreadable" };
    expect(normalizeMoney(field).amountCents).toBeNull();
    const absent: MoneyField = { ...money("$5.00", 500), state: "not_on_document" };
    expect(normalizeMoney(absent)).toMatchObject({ amountCents: null, printed: null });
  });

  it("refuses an amount above ten million dollars", () => {
    expect(normalizeMoney(money("$10,000,000.01", 1_000_000_001)).state).toBe("unreadable");
    expect(normalizeMoney(money("$10,000,000.00", 1_000_000_000)).state).toBe("read");
  });
});

describe("normalizeNumber and normalizeRate", () => {
  it("keep a figure only when the printed text gives it", () => {
    expect(normalizeNumber({ state: "read", printed: "1.5", milli: 1_500, page: 1 })).toMatchObject(
      { state: "read", milli: 1_500 },
    );
    expect(
      normalizeNumber({ state: "read", printed: "1.5", milli: 15_000, page: 1 }),
    ).toMatchObject({ state: "unreadable", milli: null });
    expect(normalizeRate(rate("6.9%", 690))).toMatchObject({ state: "read", basisPoints: 690 });
    expect(normalizeRate(rate("6.9%", 69))).toMatchObject({
      state: "unreadable",
      basisPoints: null,
    });
    expect(normalizeRate({ ...rate("6.9%", 690), state: "not_on_document" })).toMatchObject({
      basisPoints: null,
      printed: null,
    });
  });
});

describe("cleaning texts", () => {
  it("takes out controls and direction marks, collapses space, and cuts to the limit", () => {
    expect(cleanText("  Dealer\u0000 Svc\n\tFee  ")).toBe("Dealer Svc Fee");
    // Built from code points: the formatter writes an escaped direction mark out as itself.
    expect(cleanText(`abc${String.fromCodePoint(0x202e)}dcba`)).toBe("abc dcba");
    expect(cleanText(String.fromCodePoint(0x200b, 0x200b))).toBeNull();
    expect(cleanText("x".repeat(LABEL_MAX + 10))).toHaveLength(LABEL_MAX);
    // A cut never splits a character outside the basic plane.
    const cut = cleanText(`${"x".repeat(LABEL_MAX - 1)}\u{1f697}\u{1f697}`) as string;
    expect(Array.from(cut)).toHaveLength(LABEL_MAX);
    expect(cut.endsWith("\u{1f697}")).toBe(true);
  });

  it("makes a read text with nothing left unreadable", () => {
    expect(normalizeText(text("\u0001  "))).toMatchObject({ state: "unreadable", value: null });
    expect(normalizeText(notOnText())).toMatchObject({ state: "not_on_document", value: null });
  });
});

function notOnText() {
  return { state: "not_on_document" as const, value: "ghost", page: null };
}

describe("keptLabel", () => {
  it("keeps an ordinary label", () => {
    expect(keptLabel("Doc Fee")).toBe("Doc Fee");
    expect(keptLabel("Dealer Svc Fee 2026")).toBe("Dealer Svc Fee 2026");
    expect(keptLabel("Stock #123456")).toBe("Stock #123456");
  });

  it("drops a label that can hold a person's details", () => {
    expect(keptLabel("Call 305-555-1234")).toBeNull();
    expect(keptLabel("Acct (305) 555 1234")).toBeNull();
    expect(keptLabel("1234567")).toBeNull();
    expect(keptLabel("jane@example.com")).toBeNull();
    expect(keptLabel("GAP for 1HGCM82633A004352")).toBeNull();
    expect(keptLabel("vin: 1hgcm82633a004352")).toBeNull();
  });

  it("is what normalize keeps of a money label and a text, and the VIN field is still cut", () => {
    expect(normalizeMoney(money("$5.00", 500, "Jane 305 555 1234")).label).toBeNull();
    expect(normalizeText(text("jane@example.com"))).toMatchObject({
      state: "unreadable",
      value: null,
    });
    expect(normalizeVin(text("1HGCM82633A004352")).value).toBe("1HGCM82633A");
  });
});

describe("the VIN", () => {
  it("keeps the first eleven characters only", () => {
    expect(normalizeVin(text("1hgcm82633a004352")).value).toBe("1HGCM82633A");
    expect(normalizeVin(text("1HG-CM8 2633A004352")).value).toBe("1HGCM82633A");
    expect(normalizeVin(text("---")).state).toBe("unreadable");
  });
});

describe("normalizeCarQuote and normalizeRepair", () => {
  it("normalize every field of a car quote", () => {
    const reading = carQuote({
      fees: [{ ...money("$999.00", 99_900, "Doc\u0007 Fee"), category: "doc_fee" }],
      finance: { ...carQuote().finance, apr: rate("6.9%", 6.9) },
    });
    const clean = normalizeCarQuote(reading);
    expect(clean.fees[0]).toMatchObject({
      label: "Doc Fee",
      amountCents: 99_900,
      category: "doc_fee",
    });
    expect(clean.finance.apr.state).toBe("unreadable");
    expect(clean.vehicle.vin.value).toHaveLength(11);
    expect(clean.dealer.state.value).toBe("FL");
  });

  it("refuses a state that is not two letters", () => {
    const reading = carQuote({
      dealer: { ...carQuote().dealer, state: text("Florida") },
    });
    expect(normalizeCarQuote(reading).dealer.state.state).toBe("unreadable");
  });

  it("normalize every field of a repair", () => {
    const reading = repair();
    const broken = {
      ...reading,
      parts: [{ ...reading.parts[0], lineTotal: money("$90.00", 9_001) }],
    } as typeof reading;
    const clean = normalizeRepair(broken);
    expect(clean.parts[0]?.lineTotal.state).toBe("unreadable");
    expect(clean.labour[0]?.rate.amountCents).toBe(15_000);
    expect(normalizeRepair(reading).total.amountCents).toBe(reading.total.amountCents);
  });

  it("leave a field not on the document as it is, with no amount", () => {
    const reading = carQuote({ subtotal: notOn() });
    expect(normalizeCarQuote(reading).subtotal).toMatchObject({
      state: "not_on_document",
      amountCents: null,
    });
  });
});
