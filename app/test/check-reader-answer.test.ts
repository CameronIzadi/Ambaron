// What code makes of a model's answer before it is a Reading (src/check/reader-answer.ts), what a
// read costs, and the scripted reader. Nothing here reaches the network.

import { describe, expect, it } from "vitest";
import { costMicros, type PageImage, type ReaderOutcome } from "../src/check/reader.js";
import { readingFromText } from "../src/check/reader-answer.js";
import { FAKE_UNSCRIPTED, FakeDocumentReader, readerKey } from "../src/check/reader-fake.js";
import type { CarQuoteReading, Reading } from "../src/check/types.js";
import { carAnswer } from "./check-reader-fixtures.js";

const JPEG: PageImage = {
  bytes: new Uint8Array([0xff, 0xd8, 0xff, 0x01, 0x02]),
  type: "image/jpeg",
};
const PNG: PageImage = { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), type: "image/png" };

describe("code's settling of a reading", () => {
  function settled(
    edit: (answer: ReturnType<typeof carAnswer>) => void,
    pages = 2,
  ): CarQuoteReading {
    const answer = carAnswer();
    edit(answer);
    const reading = readingFromText(JSON.stringify(answer), pages);
    if (reading?.kind !== "car_quote") {
      throw new Error("expected a car quote");
    }
    return reading.reading;
  }

  it("lowers an amount to unreadable when its printed text does not say the same cents", () => {
    const reading = settled((answer) => {
      const quote = answer.carQuote as NonNullable<typeof answer.carQuote>;
      quote.total = { ...quote.total, amountCents: 3_793_300 };
      (quote.fees[0] as { printed: string | null }).printed = "about 1300";
      quote.subtotal = { ...quote.subtotal, printed: null };
    });
    expect(reading.total).toMatchObject({
      state: "unreadable",
      amountCents: null,
      printed: "$37,933.75",
    });
    expect(reading.fees[0]).toMatchObject({
      state: "unreadable",
      amountCents: null,
      category: "doc_fee",
    });
    expect(reading.subtotal).toMatchObject({ state: "unreadable", amountCents: null });
  });

  it("keeps no number on a field that is not read", () => {
    const reading = settled((answer) => {
      const quote = answer.carQuote as NonNullable<typeof answer.carQuote>;
      quote.balanceDue = {
        state: "not_on_document",
        printed: "$0.00",
        amountCents: 0,
        label: null,
        page: null,
      };
      quote.tradeIn.payoff = {
        state: "unreadable",
        printed: "$1,2",
        amountCents: 120_000,
        label: "Payoff",
        page: 1,
      };
      quote.vehicle.trim = { state: "not_on_document", value: "EX", page: 1 };
      quote.vehicle.make = { state: "read", value: null, page: 1 };
    });
    expect(reading.balanceDue).toEqual({
      state: "not_on_document",
      printed: null,
      amountCents: null,
      label: null,
      page: null,
    });
    expect(reading.tradeIn.payoff).toMatchObject({
      state: "unreadable",
      amountCents: null,
      printed: "$1,2",
    });
    expect(reading.vehicle.trim.value).toBeNull();
    expect(reading.vehicle.make.state).toBe("unreadable");
  });

  it("checks rates and measures against their printed text", () => {
    const reading = settled((answer) => {
      const quote = answer.carQuote as NonNullable<typeof answer.carQuote>;
      quote.finance.apr = { ...quote.finance.apr, basisPoints: 690 };
      quote.vehicle.odometer = { ...quote.vehicle.odometer, milli: 12 };
    });
    expect(reading.finance.apr).toMatchObject({ state: "unreadable", basisPoints: null });
    expect(reading.vehicle.odometer).toMatchObject({ state: "unreadable", milli: null });
    // The ones the fixture prints agree: 6.875% and 60 months.
    expect(settled(() => undefined).finance.termMonths.state).toBe("read");
    expect(settled(() => undefined).finance.apr.basisPoints).toBe(687.5);
  });

  it("cuts a long label, makes it one plain line and drops a page that was not given", () => {
    const reading = settled((answer) => {
      const quote = answer.carQuote as NonNullable<typeof answer.carQuote>;
      (quote.addOns[0] as { label: string }).label = `Paint\n\u202eProtection ${"x".repeat(80)}`;
      quote.total = { ...quote.total, page: 5 };
      quote.vehicle.make = { ...quote.vehicle.make, value: "   " };
    });
    const label = reading.addOns[0]?.label as string;
    expect(label.length).toBeLessThanOrEqual(60);
    expect(label.startsWith("Paint Protection x")).toBe(true);
    expect(reading.total.page).toBeNull();
    expect(reading.vehicle.make).toMatchObject({ state: "unreadable", value: null });
  });

  it("keeps the flag for words aimed at the reader", () => {
    const reading = settled((answer) => {
      answer.textAddressedToReader = true;
    });
    expect(reading.textAddressedToReader).toBe(true);
  });
});

describe("printed figures", () => {
  /** One field of the car fixture settled with these printed text and number. */
  function total(printed: string, amountCents: number) {
    const answer = carAnswer();
    const quote = answer.carQuote as NonNullable<typeof answer.carQuote>;
    quote.total = { ...quote.total, printed, amountCents };
    const reading = readingFromText(JSON.stringify(answer), 2);
    if (reading?.kind !== "car_quote") {
      throw new Error("expected a car quote");
    }
    return reading.reading.total;
  }

  it("are read by normalize.ts's own parsers, so one text has one reading at both steps", () => {
    // "N/C" with 0 cents is kept as read, as the normalizer reads it (the review's finding 17).
    expect(total("N/C", 0)).toMatchObject({ state: "read", amountCents: 0 });
    expect(total("(500.00)", -50_000)).toMatchObject({ state: "read", amountCents: -50_000 });
    expect(total("500.00 CR", -50_000)).toMatchObject({ state: "read" });
    // Text the normalizer refuses is refused here too, whatever number came with it.
    expect(total("2 x 300", 60_000)).toMatchObject({ state: "unreadable", amountCents: null });
    expect(total("1,29,9.00", 129_900)).toMatchObject({ state: "unreadable" });
    expect(total("N/A", 0)).toMatchObject({ state: "unreadable" });
  });

  it("hold measures and rates to the same parsers", () => {
    const answer = carAnswer();
    const quote = answer.carQuote as NonNullable<typeof answer.carQuote>;
    quote.finance.termMonths = { ...quote.finance.termMonths, printed: "60 mo" };
    quote.finance.apr = { ...quote.finance.apr, printed: "APR 6.875" };
    const reading = readingFromText(JSON.stringify(answer), 2);
    if (reading?.kind !== "car_quote") {
      throw new Error("expected a car quote");
    }
    expect(reading.reading.finance.termMonths).toMatchObject({ state: "unreadable", milli: null });
    expect(reading.reading.finance.apr).toMatchObject({ state: "unreadable", basisPoints: null });
  });
});

describe("cost", () => {
  it("is the counts times the list prices, in whole micro-dollars rounded up", () => {
    expect(
      costMicros("gpt-6.1-terra", {
        inputTokens: 1_000_000,
        cachedInputTokens: 0,
        outputTokens: 0,
      }),
    ).toBe(1_000_000);
    expect(
      costMicros("gpt-6.1-terra", { inputTokens: 3, cachedInputTokens: 3, outputTokens: 0 }),
    ).toBe(1);
    expect(
      costMicros("gpt-6.2-sol", { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 }),
    ).toBe(300);
    expect(() =>
      costMicros("gpt-unknown", { inputTokens: 1, cachedInputTokens: 0, outputTokens: 0 }),
    ).toThrow();
  });
});

describe("the scripted reader", () => {
  const carReading = readingFromText(JSON.stringify(carAnswer()), 1);

  it("answers by a hash of what it was given, and with its fallback for anything else", async () => {
    if (!carReading) {
      throw new Error("the fixture must read");
    }
    const key = readerKey({ pages: [JPEG] });
    const fake = new FakeDocumentReader({ [key]: carReading });
    expect(await fake.read({ pages: [JPEG] }, { kindHint: "car_quote" })).toEqual({
      ok: true,
      reading: carReading,
      usage: null,
    });
    expect(await fake.read({ pages: [PNG] })).toEqual(FAKE_UNSCRIPTED);
    expect(fake.reads.map((read) => read.key)).toEqual([key, readerKey({ pages: [PNG] })]);
    expect(fake.reads[0]?.options).toEqual({ kindHint: "car_quote" });
    // The same bytes under another type, or the pages in another order, are another key.
    expect(readerKey({ pages: [{ ...JPEG, type: "image/png" }] })).not.toBe(key);
    expect(readerKey({ pages: [JPEG, PNG] })).not.toBe(readerKey({ pages: [PNG, JPEG] }));
  });

  it("answers a given outcome by a key of the caller's, and a copy each time", async () => {
    if (!carReading) {
      throw new Error("the fixture must read");
    }
    const fake = new FakeDocumentReader(
      new Map<string, ReaderOutcome | Reading>([
        ["refused", { ok: false, cause: "refused" }],
        ["car", carReading],
      ]),
      (input) => ("pageText" in input ? input.pageText : "car"),
    );
    expect(await fake.read({ pageText: "refused", url: "https://dealer.example" })).toEqual({
      ok: false,
      cause: "refused",
    });
    const first = await fake.read({ pages: [JPEG] });
    if (!first.ok || first.reading.kind !== "car_quote") {
      throw new Error("expected a car quote");
    }
    first.reading.reading.total.amountCents = 1;
    const second = await fake.read({ pages: [JPEG] });
    expect(second).toEqual({ ok: true, reading: carReading, usage: null });
  });
});
