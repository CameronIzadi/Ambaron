// A figure read from a dealer's web page is kept only when its printed text is on the page
// (src/check/page-evidence.ts, docs/check.md "Reading the document").

import { describe, expect, it } from "vitest";
import { onlyPrintedOnPage } from "../src/check/page-evidence.js";
import type { Reading } from "../src/check/types.js";
import { sampleQuote } from "./check-sample.js";

describe("a link's figures", () => {
  it("keeps a figure the page prints and marks one it does not print unreadable", () => {
    const reading: Reading = { kind: "car_quote", reading: sampleQuote() };
    const total = reading.reading.total;
    if (total.state !== "read" || total.printed === null)
      throw new Error("the sample reads its total");
    const page = `Your quote\n${total.printed}\n`;
    const kept = onlyPrintedOnPage(reading, page);
    if (kept.kind !== "car_quote") throw new Error("still a car quote");
    expect(kept.reading.total).toEqual(total);
    // The doc fee's printed text is not on this page, so the model's figure for it is not kept.
    const fees = kept.reading.fees;
    expect(fees.length).toBeGreaterThan(0);
    for (const fee of fees) {
      expect(fee.state).toBe("unreadable");
      expect(fee.amountCents).toBeNull();
      expect(fee.printed).toBeNull();
    }
    // The reading it was given is not changed.
    expect(reading.reading.fees[0]?.state).toBe("read");
  });

  it("compares printed text with case and runs of space ignored", () => {
    const reading: Reading = { kind: "car_quote", reading: sampleQuote() };
    const total = reading.reading.total;
    if (total.state !== "read" || total.printed === null)
      throw new Error("the sample reads its total");
    const spaced = total.printed.toUpperCase().split("").join("");
    const kept = onlyPrintedOnPage(reading, `Total:   ${spaced.replace(/ /g, "\n  ")}`);
    if (kept.kind !== "car_quote") throw new Error("still a car quote");
    expect(kept.reading.total.state).toBe("read");
  });
});
