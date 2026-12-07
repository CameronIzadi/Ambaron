import { describe, expect, it } from "vitest";
import { CARD_LINE_MAX_CHARS, CARD_WORDS, cardDataOf, dollars } from "../src/check/card.js";
import { CARD_GROUNDS, CARD_HEIGHT, CARD_WIDTH, renderCard } from "../src/check/card-render.js";
import type { CheckResult } from "../src/check/store.js";
import type { Finding } from "../src/check/types.js";

const money = (amountCents: number | null) =>
  amountCents === null
    ? {
        state: "not_on_document" as const,
        printed: null,
        amountCents: null,
        label: null,
        page: null,
      }
    : { state: "read" as const, printed: dollars(amountCents), amountCents, label: null, page: 1 };

const finding = (code: Finding["code"], severity: Finding["severity"]): Finding => ({
  code,
  severity,
  figures: {},
  words: {},
  source: null,
});

/** A stored result with only what the card reads filled in. */
function result(total: number | null, findings: Finding[]): CheckResult {
  return {
    kind: "car_quote",
    documentType: "dealer_quote",
    reading: { total: money(total) } as never,
    findings,
    checkedAt: "2026-12-06T12:00:00.000Z",
  };
}

const headline = (f: Finding) => `Headline of ${f.code}`;

describe("the card's words", () => {
  it("writes dollars as the pages do", () => {
    expect(dollars(3_120_000)).toBe("$31,200");
    expect(dollars(99_950)).toBe("$999.50");
    expect(dollars(-50_000)).toBe("-$500");
  });

  it("puts checks before notes, at most three lines, and never the unreadable-fields note", () => {
    const card = cardDataOf(
      result(3_120_000, [
        finding("fields_unreadable", "note"),
        finding("add_ons_found", "note"),
        finding("doc_fee_above_cap", "check"),
        finding("total_does_not_add_up", "check"),
        finding("state_base_tax", "note"),
      ]),
      headline,
    );
    expect(card.title).toBe(CARD_WORDS.carQuote);
    expect(card.total).toBe("$31,200");
    expect(card.kind).toBe("car_quote");
    expect(card.checks).toBe("2 things to check");
    expect(card.checkCount).toBe(2);
    expect(card.notes).toBe("3 notes");
    expect(card.mark).toBe(CARD_WORDS.mark);
    expect(card.lines.map((line) => line.text)).toEqual([
      "Headline of doc_fee_above_cap",
      "Headline of total_does_not_add_up",
      "Headline of add_ons_found",
    ]);
  });

  it("says the total was not read, and gives the all-clear line when nothing was found", () => {
    const card = cardDataOf(result(null, []), headline);
    expect(card.total).toBeNull();
    expect(card.totalLabel).toBe(CARD_WORDS.noTotal);
    expect(card.checks).toBe("Nothing to check");
    expect(card.checkCount).toBe(0);
    expect(card.notes).toBeNull();
    expect(card.lines).toEqual([{ severity: "note", text: CARD_WORDS.allClear }]);
  });

  it("gives no all-clear when the only finding is that figures could not be read", () => {
    const card = cardDataOf(result(null, [finding("fields_unreadable", "note")]), headline);
    expect(card.lines).toEqual([{ severity: "note", text: CARD_WORDS.partlyRead }]);
  });

  it("cuts a long headline at a word", () => {
    const card = cardDataOf(result(1, [finding("add_ons_found", "note")]), () =>
      "word ".repeat(40),
    );
    const text = card.lines[0]?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(CARD_LINE_MAX_CHARS);
    expect(text.endsWith("word…")).toBe(true);
  });
});

describe("the card's picture", () => {
  it("is a PNG of the share card's size, drawn with the fonts on disk", async () => {
    const card = cardDataOf(
      result(3_120_000, [finding("doc_fee_above_cap", "check"), finding("add_ons_found", "note")]),
      headline,
    );
    const png = await renderCard(card);
    expect([...png.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer, png.byteOffset);
    expect(view.getUint32(16)).toBe(CARD_WIDTH);
    expect(view.getUint32(20)).toBe(CARD_HEIGHT);
  }, 30_000);

  it("draws each kind on its own ground, and a card with no total and no finding", async () => {
    expect(Object.keys(CARD_GROUNDS).sort()).toEqual(["car_quote", "repair"]);
    const repair = { ...result(128_450, []), kind: "repair" as const } as unknown as CheckResult;
    const drawn = [
      await renderCard(cardDataOf(repair, headline)),
      await renderCard(cardDataOf(result(null, []), headline)),
    ];
    for (const png of drawn) {
      expect(png.byteLength).toBeGreaterThan(10_000);
    }
  }, 30_000);
});
