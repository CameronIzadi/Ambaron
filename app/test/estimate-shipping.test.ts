// The table of what shipping a car typically costs inside Florida (src/estimate/shipping.ts;
// docs/estimate.md, "Shipping across distance"): its bands, where the setting starts them, and
// that every figure carries its source and the day it was read.

import { describe, expect, it } from "vitest";
import {
  SHIPPING_BANDS,
  SHIPPING_SOURCES,
  shippingBand,
  shippingLine,
} from "../src/estimate/shipping.js";

const FROM = 150;

describe("the shipping bands", () => {
  it("are three, nearest first, in whole dollars, low first", () => {
    expect(SHIPPING_BANDS.map((band) => [band.fromMiles, band.toMiles, band.cost.value])).toEqual([
      [150, 250, { low: 350, high: 625 }],
      [251, 450, { low: 450, high: 850 }],
      [451, null, { low: 600, high: 1_000 }],
    ]);
  });

  it("each carry a citation and the day they were read, and so does every source", () => {
    for (const source of [
      ...SHIPPING_BANDS.map((band) => band.cost.source),
      ...Object.values(SHIPPING_SOURCES),
    ]) {
      expect(source.citation.length).toBeGreaterThan(40);
      expect(source.readOn).toBe("2026-11-29");
    }
    // Each band names at least one of the brokers whose own shipments it rests on.
    for (const band of SHIPPING_BANDS) {
      expect(band.cost.source.citation).toMatch(/Sherpa Auto Transport/);
    }
  });

  it("give each edge of the bands its own band, by the default setting", () => {
    const at = (miles: number | null) => shippingBand(miles, FROM)?.cost.value ?? null;
    expect(at(149)).toBeNull();
    expect(at(150)).toEqual({ low: 350, high: 625 });
    expect(at(250)).toEqual({ low: 350, high: 625 });
    expect(at(251)).toEqual({ low: 450, high: 850 });
    expect(at(450)).toEqual({ low: 450, high: 850 });
    expect(at(451)).toEqual({ low: 600, high: 1_000 });
    expect(at(677)).toEqual({ low: 600, high: 1_000 });
  });

  it("round a fraction of a mile as the card does, so the band agrees with the miles shown", () => {
    const at = (miles: number) => shippingBand(miles, FROM)?.toMiles;
    expect(shippingBand(149.4, FROM)).toBeUndefined();
    expect(at(149.5)).toBe(250);
    expect(at(250.4)).toBe(250);
    expect(at(250.5)).toBe(450);
    expect(at(450.49)).toBe(450);
    expect(at(450.5)).toBeNull();
  });

  it("give no band for a distance that is missing, negative or not a number", () => {
    for (const miles of [null, undefined, -1, -0.4, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(shippingBand(miles, FROM), String(miles)).toBeUndefined();
    }
    // A car down the road is never shipped, whatever the setting.
    expect(shippingBand(0, 50)).toBeUndefined();
  });

  it("start where the setting says: below 150 it stretches the first band, above it cuts it", () => {
    const at = (miles: number, from: number) => shippingBand(miles, from)?.cost.value ?? null;
    // 50: the first band reaches down to 50 miles.
    expect(at(49, 50)).toBeNull();
    expect(at(50, 50)).toEqual({ low: 350, high: 625 });
    expect(at(149, 50)).toEqual({ low: 350, high: 625 });
    // 200: the first band is 200 to 250.
    expect(at(199, 200)).toBeNull();
    expect(at(200, 200)).toEqual({ low: 350, high: 625 });
    expect(at(251, 200)).toEqual({ low: 450, high: 850 });
    // 300: shipping starts inside the second band, and the first is never used.
    expect(at(250, 300)).toBeNull();
    expect(at(299, 300)).toBeNull();
    expect(at(300, 300)).toEqual({ low: 450, high: 850 });
    expect(at(451, 300)).toEqual({ low: 600, high: 1_000 });
    // 500: only the last band, from 500 miles.
    expect(at(499, 500)).toBeNull();
    expect(at(500, 500)).toEqual({ low: 600, high: 1_000 });
  });

  it("refuse a setting outside 50 to 500 whole miles as a fault in the caller", () => {
    for (const from of [49, 501, 150.5, Number.NaN]) {
      expect(() => shippingBand(300, from), String(from)).toThrow(RangeError);
    }
  });
});

describe("the shipping line", () => {
  it("is the band as an untaxed line of the seam, or nothing", () => {
    expect(shippingLine(352, FROM)).toEqual({
      kind: "shipping",
      low: 450,
      high: 850,
      taxed: false,
    });
    expect(shippingLine(12, FROM)).toBeUndefined();
    expect(shippingLine(null, FROM)).toBeUndefined();
  });
});
