// The free check's share page (src/check/share-page.ts): the result as the page's head, no
// business named, no script, and the link-preview tags that make a pasted link show the card.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dollars } from "../src/check/card.js";
import { CARD_HEIGHT, CARD_WIDTH } from "../src/check/card-render.js";
import type { WordsOf } from "../src/check/pages.js";
import { SHARE_WORDS, sharePage, sharePreviewTags } from "../src/check/share-page.js";
import type { StoredCheck } from "../src/check/store.js";
import type { Finding } from "../src/check/types.js";
import type { Database } from "../src/db/client.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import { freshDatabase, harness } from "./helpers.js";

const TOKEN = "a".repeat(43);
const BASE = "https://ambaron.test";

const finding = (code: Finding["code"], severity: Finding["severity"]): Finding => ({
  code,
  severity,
  figures: {},
  words: {},
  source: null,
});

const read = (value: string) => ({ state: "read" as const, value, page: 1 });

/** A stored check with what the share page reads filled in. */
function stored(options: {
  kind?: "car_quote" | "repair";
  total?: number | null;
  findings?: Finding[];
  make?: string;
}): StoredCheck {
  const total = options.total === undefined ? 3_429_300 : options.total;
  const reading = {
    total:
      total === null
        ? { state: "not_on_document", printed: null, amountCents: null, label: null, page: null }
        : { state: "read", printed: dollars(total), amountCents: total, label: null, page: 1 },
    dealer: { name: read("Made Up Motors"), city: read("Fresno"), state: read("CA") },
    shop: { name: read("Made Up Auto Care"), city: read("Orlando"), state: read("FL") },
    vehicle: {
      year: read("2024"),
      make: read(options.make ?? "Honda"),
      model: read("CR-V"),
      trim: { state: "not_on_document", value: null, page: null },
    },
  };
  return {
    id: "00000000-0000-4000-8000-000000000000",
    result: {
      kind: options.kind ?? "car_quote",
      documentType: options.kind === "repair" ? "repair_estimate" : "dealer_quote",
      reading: reading as never,
      findings: options.findings ?? [],
      checkedAt: "2026-12-06T15:00:00.000Z",
    } as StoredCheck["result"],
    state: options.kind === "repair" ? "FL" : "CA",
    shareToken: TOKEN,
    createdAt: new Date("2026-12-06T15:00:00Z"),
    expiresAt: new Date("2027-01-05T15:00:00Z"),
  };
}

const wordsOf: WordsOf = (f) => ({
  headline: `Title of ${f.code}`,
  detail: `Sentence of ${f.code}`,
});

describe("the share page", () => {
  it("opens on the result: the kind, the total, what it is and the counts, then the actions", () => {
    const html = sharePage(
      stored({
        findings: [finding("total_does_not_add_up", "check"), finding("add_ons_found", "note")],
      }),
      TOKEN,
      wordsOf,
    );
    const head = html.slice(html.indexOf('class="kt-share__head"'), html.indexOf('id="findings"'));
    expect(head).toContain(SHARE_WORDS.titleCar);
    expect(head).toContain("$34,293");
    expect(head).toContain("2024 Honda CR-V");
    expect(head).toContain("California");
    expect(head).toContain(SHARE_WORDS.checked("December 6, 2026"));
    expect(head).toContain("kt-share__count--check");
    expect(head).toContain(`href="/check"`);
    expect(head).toContain(SHARE_WORDS.own);
    expect(html).toMatch(/<link rel="stylesheet" href="[^"]*check-share[^"]*\.css"/);
    expect(html).toContain("kt-share--car");
    // The findings follow, in full.
    expect(html).toContain("Sentence of total_does_not_add_up");
    expect(html).toContain("Sentence of add_ons_found");
  });

  it("names no business or city, loads no script and no picture", () => {
    const html = sharePage(stored({}), TOKEN, wordsOf, BASE);
    for (const word of ["Made Up Motors", "Fresno", "Made Up Auto Care", "Orlando"]) {
      expect(html).not.toContain(word);
    }
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toMatch(/ style=| on[a-z]+=/i);
  });

  it("gives a zero count no problem colour, and a repair its own ground", () => {
    const clean = sharePage(
      stored({ findings: [finding("add_ons_found", "note")] }),
      TOKEN,
      wordsOf,
    );
    expect(clean).not.toContain("kt-share__count--check");
    expect(clean).toContain("Nothing to check");
    const repair = sharePage(stored({ kind: "repair" }), TOKEN, wordsOf);
    expect(repair).toContain("kt-share--repair");
    expect(repair).toContain(SHARE_WORDS.titleRepair);
    expect(repair).toContain("Florida");
  });

  it("says the total was not read, and leaves out a vehicle line too long to be one", () => {
    const html = sharePage(stored({ total: null, make: "x".repeat(80) }), TOKEN, wordsOf);
    expect(html).toContain("Total not read");
    expect(html).not.toContain("x".repeat(80));
  });

  it("escapes what was read off the page", () => {
    const html = sharePage(stored({ make: '<x-make>"Honda"' }), TOKEN, wordsOf);
    expect(html).not.toContain("<x-make>");
    expect(html).toContain("&lt;x-make&gt;&quot;Honda&quot;");
  });
});

describe("the share page's link preview", () => {
  it("names the card by its whole address, with its size and alt, and the large card", () => {
    const tags = sharePreviewTags(
      stored({ findings: [finding("total_does_not_add_up", "check")] }),
      TOKEN,
      wordsOf,
      BASE,
    );
    expect(tags).toContain(`<meta property="og:image" content="${BASE}/c/${TOKEN}/card.png">`);
    expect(tags).toContain(`<meta property="og:url" content="${BASE}/c/${TOKEN}">`);
    expect(tags).toContain(`<meta property="og:image:width" content="${CARD_WIDTH}">`);
    expect(tags).toContain(`<meta property="og:image:height" content="${CARD_HEIGHT}">`);
    expect(tags).toContain(`<meta property="og:title" content="${SHARE_WORDS.titleCar}">`);
    expect(tags).toContain(
      `<meta property="og:description" content="${SHARE_WORDS.previewCar("1 thing to check")}">`,
    );
    expect(tags).toContain(
      '<meta property="og:image:alt" content="Dealer quote, checked: $34,293. 1 thing to check.">',
    );
    expect(tags).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(tags).not.toContain("Made Up Motors");
  });

  it("goes into the page's head whole, a dollar sign in the total included", () => {
    const html = sharePage(stored({ total: 1_234_500 }), TOKEN, wordsOf, BASE);
    const head = html.slice(0, html.indexOf("</head>"));
    expect(head).toContain('content="Dealer quote, checked: $12,345. Nothing to check."');
    expect(head).toContain(`<meta property="og:image" content="${BASE}/c/${TOKEN}/card.png">`);
    // Without an address, no tags: a page drawn for a test or a preview has none.
    expect(sharePage(stored({}), TOKEN, wordsOf)).not.toContain("og:image");
  });
});

describe("the share page in the app", () => {
  let database: Database;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database.close();
  });

  it("is a private page whose preview names the card on PUBLIC_BASE_URL, and the card is served", async () => {
    const h = harness(database, { settings: { CHECK: "stand-in" } });
    const body = new FormData();
    body.append(
      "pictures",
      new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])], "page.jpg", {
        type: "image/jpeg",
      }),
    );
    const answer = await h.ambaron.http.request("/check", {
      method: "POST",
      body,
      headers: { "sec-fetch-site": "same-origin" },
    });
    const result = answer.headers.get("location") ?? "";
    const shared = await h.ambaron.http.request(`${result}/share`, {
      method: "POST",
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(shared.status).toBe(303);
    const address = shared.headers.get("location") ?? "";
    const page = await h.ambaron.http.request(address);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    const html = await page.text();
    expect(html).toContain(
      `<meta property="og:image" content="${h.ambaron.config.PUBLIC_BASE_URL}${address}/card.png">`,
    );
    expect(html).not.toContain("Example Motors");
    const card = await h.ambaron.http.request(`${address}/card.png`);
    expect(card.status).toBe(200);
    expect(card.headers.get("content-type")).toBe("image/png");
  }, 30_000);
});
