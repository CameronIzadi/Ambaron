// The stand-in shop search (SHOPS=stand-in): made-up shops on .example names, with numbers in the
// 555-01xx block the numbering plan keeps for fiction, near the ZIP code it is asked about. It
// reaches nothing and costs nothing. Tests and the eval script it with answers of their own.

import type {
  FoundShop,
  ShopSearchAnswer,
  ShopSearcher,
  ShopSearchInput,
  ShopSearchOutcome,
} from "./types.js";

/** Three made-up shops near the asked ZIP code, the same every time for the same ZIP. */
export function madeUpShops(input: ShopSearchInput): ShopSearchAnswer {
  const area = "305";
  const shop = (n: number, name: string, kind: FoundShop["kind"]): FoundShop => {
    const host = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.example`;
    return {
      name,
      street_address: `${100 + n * 10} Example Street`,
      city: input.city,
      zip: input.zip,
      phone: `(${area}) 555-01${String(40 + n).padStart(2, "0")}`,
      website: `https://${host}/`,
      hours: "Mon-Fri 8am-5pm",
      kind,
      why: "A made-up shop for tests.",
      source_urls: [`https://${host}/`],
    };
  };
  return {
    shops: [
      shop(1, "Example Auto Care", "independent"),
      shop(2, "Sample Brake and Tire", "independent"),
      shop(3, "Placeholder Motors Service", "dealer"),
    ],
    notes: "Made-up shops.",
  };
}

export class FakeShopSearcher implements ShopSearcher {
  readonly name = "stand-in";
  /** Every search asked, in order, for tests to read. */
  readonly asked: ShopSearchInput[] = [];

  constructor(
    private readonly answer: (
      input: ShopSearchInput,
    ) => ShopSearchOutcome | Promise<ShopSearchOutcome> = (input) => ({
      ok: true,
      answer: madeUpShops(input),
      usage: {
        searches: 1,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        costMicros: 0,
      },
    }),
  ) {}

  async search(input: ShopSearchInput): Promise<ShopSearchOutcome> {
    this.asked.push(input);
    return this.answer(input);
  }
}
