// The public out-the-door calculator (docs/site.md, "The calculator") as the app serves it: every
// figure and word on its answer is the estimate's own (computed here from calculatorEstimate for the
// same input and instant, never typed), what it refuses, how it escapes and where what was typed
// goes (into the answer, and nowhere else), and the headers of its GET and of its POST's answer.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "../src/db/client.js";
import { CALCULATOR_PRICE_MAX, calculatorEstimate, dollarText } from "../src/estimate/index.js";
import { CALCULATOR_EXAMPLE, EXAMPLE_LABEL } from "../src/site/calculator.js";
import { escapeHtml } from "../src/site/html.js";
import { MAX_FORM_BYTES, PRIVATE_CSP, PUBLIC_CSP } from "../src/site/policy.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";

// The estimate's function is the real one, watched: the tests below read what the page asked it,
// so that an example kept from an earlier request, or an estimate worked out from a refused field
// and thrown away, cannot pass.
vi.mock("../src/estimate/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/estimate/index.js")>();
  return { ...actual, calculatorEstimate: vi.fn(actual.calculatorEstimate) };
});
const asked = vi.mocked(calculatorEstimate);

let database: Database;
let h: Harness;
beforeAll(async () => {
  database = await freshDatabase();
  h = harness(database);
});
afterAll(async () => {
  await database.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const PRICE_PROBLEM = `Enter the price in whole dollars, from $1 to ${dollarText(CALCULATOR_PRICE_MAX)}.`;
const ZIP_PROBLEM = "Enter a five-digit ZIP code.";

function form(fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  };
}

async function post(
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<{ status: number; html: string; response: Response }> {
  const response = await h.ambaron.http.request("/calculator", form(fields, headers));
  return { status: response.status, html: await response.text(), response };
}

/** The answer's receipt: the part of the page from the result's section to its end. */
function receipt(html: string): string {
  const start = html.indexOf('id="result"');
  expect(start, "the page has a result").toBeGreaterThan(0);
  return html.slice(start, html.indexOf("</section>", start));
}

/** The estimate's card, whichever estimate it holds: from its section to that section's end. */
function card(html: string): string {
  const start = html.indexOf('<section class="kt-calc__card');
  expect(start, "the page has a card").toBeGreaterThan(0);
  return html.slice(start, html.indexOf("</section>", start));
}

/** The example's price as the page writes it, in the price field's placeholder and the card's head. */
const EXAMPLE_PRICE = dollarText(CALCULATOR_EXAMPLE.priceDollars);

/** Every dollar figure the example's estimate gives for an instant, and the example's own price. */
function exampleFigures(asOf: Date): Set<string> {
  const example = calculatorEstimate(CALCULATOR_EXAMPLE, asOf);
  return new Set([
    EXAMPLE_PRICE,
    ...[
      ...example.lines.map((line) => line.text),
      ...example.assumptions,
      ...example.notes,
    ].flatMap((text) => dollars(text)),
  ]);
}

/** Every dollar figure written in a piece of the page. */
function dollars(html: string): string[] {
  return [...html.matchAll(/\$\d[\d,]*/g)].map((m) => m[0]);
}

describe("the empty page (GET)", () => {
  it("is a public page with an empty form that posts to itself", async () => {
    const response = await h.ambaron.http.request("/calculator");
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(PUBLIC_CSP);
    expect(response.headers.get("cache-control")).toBe(null);
    // It posts to the answer's own id, so the browser scrolls to the total on a small phone.
    expect(html).toContain(
      '<form class="kt-calc__form" method="post" action="/calculator#result">',
    );
    expect(html).toContain('name="price"');
    expect(html).toContain('name="zip"');
    // Both fields are empty, and each shows the example's value as its placeholder.
    expect(html).toContain(`placeholder="${EXAMPLE_PRICE}" value=""`);
    expect(html).toContain(`placeholder="${CALCULATOR_EXAMPLE.zip}" value=""`);
    // Its one script is the site's file; no inline script or style.
    expect(html.match(/<script\b/g)).toHaveLength(1);
    expect(html).not.toMatch(/<style|\sstyle=|\son[a-z]+=/i);
  });

  it("shows the example's estimate beside the form, headed as the example's and worked out by the function", async () => {
    const expected = calculatorEstimate(CALCULATOR_EXAMPLE, h.clock.now());
    expect(expected.estimate.available && expected.estimate.coverage).toBe("full");
    const html = await (await h.ambaron.http.request("/calculator")).text();
    // It is not what the form's address names: nothing on this page is a visitor's result.
    expect(html).not.toContain('id="result"');
    const part = card(html);
    // Headed as an example, in so many words, with its car and ZIP code: never with the words of a
    // visitor's own total.
    expect(EXAMPLE_LABEL).toBe("Example estimate for a $25,480 car in 33130");
    expect(EXAMPLE_LABEL).toContain(EXAMPLE_PRICE);
    expect(EXAMPLE_LABEL).toContain(CALCULATOR_EXAMPLE.zip);
    expect(part).toContain(
      `<h2 class="kt-calc__k" id="calc-total">${escapeHtml(EXAMPLE_LABEL)}</h2>`,
    );
    const total = expected.lines.find((line) => line.kind === "total");
    expect(part).toContain(`<p class="kt-calc__total">${escapeHtml(total?.amount ?? "?")}</p>`);
    for (const line of expected.lines.filter((one) => one.kind !== "total")) {
      expect(part, line.label).toContain(`<dt>${escapeHtml(line.label)}`);
      expect(part, line.amount).toContain(`<dd>${escapeHtml(line.amount)}</dd>`);
    }
    for (const sentence of [...expected.assumptions, ...expected.notes]) {
      expect(part, sentence).toContain(`<li>${escapeHtml(sentence)}</li>`);
    }
    // Every dollar figure on the whole page is the example's price or one the function gave for it.
    const given = exampleFigures(h.clock.now());
    for (const figure of dollars(html)) {
      expect(given.has(figure), figure).toBe(true);
    }
  });

  it("works the example out with the app's clock on each request, not once at start", async () => {
    // A rate in the tables changes with the date (the next block's Broward surtax), so an example
    // worked out once, when the server started, could show a figure the form no longer gives.
    const DAYS_60 = 60 * 24 * 60;
    for (const minutes of [0, DAYS_60]) {
      h.clock.advanceMinutes(minutes);
      asked.mockClear();
      const html = await (await h.ambaron.http.request("/calculator")).text();
      // One estimate, the example's, at the clock's instant. A page kept from an earlier request
      // would ask for none.
      expect(asked.mock.calls).toEqual([[CALCULATOR_EXAMPLE, h.clock.now()]]);
      const total = calculatorEstimate(CALCULATOR_EXAMPLE, h.clock.now()).lines.find(
        (line) => line.kind === "total",
      );
      expect(card(html)).toContain(
        `<p class="kt-calc__total">${escapeHtml(total?.amount ?? "?")}</p>`,
      );
    }
    expect(h.clock.now().getUTCFullYear()).toBe(2027);
    h.clock.advanceMinutes(-DAYS_60);
  });

  it("is built once when the app is made as well, so a file it names that is missing stops the start", () => {
    asked.mockClear();
    harness(database);
    expect(asked.mock.calls.map(([input]) => input)).toEqual([CALCULATOR_EXAMPLE]);
  });
});

describe("an estimate (POST)", () => {
  it("gives a Florida ZIP code the full estimate: the total, then every line, assumption and note as the function words them", async () => {
    const expected = calculatorEstimate({ priceDollars: 30_000, zip: "33101" }, h.clock.now());
    expect(expected.estimate.available && expected.estimate.coverage).toBe("full");
    const { status, html } = await post({ price: "30000", zip: "33101" });
    expect(status).toBe(200);
    const part = receipt(html);
    const total = expected.lines.find((line) => line.kind === "total");
    expect(part).toContain(
      `<h2 class="kt-calc__k" id="calc-total">${escapeHtml(total?.label ?? "?")}</h2>`,
    );
    expect(part).toContain(`<p class="kt-calc__total">${escapeHtml(total?.amount ?? "?")}</p>`);
    // The visitor's own estimate takes the example's place: one card, and not headed as an example.
    expect(html.match(/<section class="kt-calc__card/g)).toHaveLength(1);
    expect(html).not.toContain(escapeHtml(EXAMPLE_LABEL));
    // Every line in its order, label and amount, the total first of all.
    let at = part.indexOf('class="kt-calc__total"');
    for (const line of expected.lines.filter((one) => one.kind !== "total")) {
      const label = part.indexOf(`<dt>${escapeHtml(line.label)}`, at);
      expect(label, line.label).toBeGreaterThan(at);
      const amount = part.indexOf(`<dd>${escapeHtml(line.amount)}</dd>`, label);
      expect(amount, line.amount).toBeGreaterThan(label);
      at = amount;
    }
    for (const sentence of [...expected.assumptions, ...expected.notes]) {
      const found = part.indexOf(`<li>${escapeHtml(sentence)}</li>`, at);
      expect(found, sentence).toBeGreaterThan(at);
      at = found;
    }
    // Title and registration when the plate is not known: both cases, in the line's own words.
    const fees = expected.lines.find((line) => line.kind === "state_fees");
    expect(fees && fees.text !== `${fees.label}: ${fees.amount}`).toBe(true);
    expect(part).toContain(escapeHtml(fees?.text.slice((fees?.label.length ?? 0) + 2) ?? "?"));
    // Every figure on the receipt is one the function gave.
    const given = new Set(
      [
        ...expected.lines.map((line) => line.text),
        ...expected.assumptions,
        ...expected.notes,
      ].flatMap((text) => dollars(text)),
    );
    for (const figure of dollars(part)) {
      expect(given.has(figure), figure).toBe(true);
    }
  });

  it("uses the app's own clock: a Broward ZIP code gets 2027's surtax once the clock is in 2027", async () => {
    const before = h.clock.now();
    const asked = await post({ price: "30000", zip: "33301" });
    const was = calculatorEstimate({ priceDollars: 30_000, zip: "33301" }, before);
    expect(receipt(asked.html)).toContain(
      escapeHtml(was.lines.find((line) => line.kind === "total")?.amount ?? "?"),
    );
    h.clock.advanceMinutes(60 * 24 * 60);
    const later = h.clock.now();
    expect(later.getUTCFullYear()).toBe(2027);
    const now = calculatorEstimate({ priceDollars: 30_000, zip: "33301" }, later);
    const surtax = (result: typeof now) =>
      result.lines.find((line) => line.kind === "county_surtax")?.amount;
    expect(surtax(now)).not.toBe(surtax(was));
    const part = receipt((await post({ price: "30000", zip: "33301" })).html);
    expect(part).toContain(`<dd>${escapeHtml(surtax(now) ?? "?")}</dd>`);
    h.clock.advanceMinutes(-60 * 24 * 60);
  });

  it("gives a state with one statewide rate the tax-only figure, labelled by the estimate's own note under it", async () => {
    const expected = calculatorEstimate({ priceDollars: 30_000, zip: "75201" }, h.clock.now());
    expect(expected.estimate.available && expected.estimate.coverage).toBe("tax_only");
    const { status, html } = await post({ price: "30000", zip: "75201" });
    expect(status).toBe(200);
    const part = receipt(html);
    const [leavesOut = "?", notAQuote = "?"] = expected.notes;
    const total = expected.lines.find((line) => line.kind === "total");
    // The figure, then straight under it what is not in it.
    expect(part).toMatch(
      new RegExp(
        `<p class="kt-calc__total">${escapeRe(escapeHtml(total?.amount ?? "?"))}</p>\\s*<p class="kt-calc__scope">${escapeRe(escapeHtml(leavesOut))}</p>`,
      ),
    );
    for (const line of expected.lines.filter((one) => one.kind !== "total")) {
      expect(part).toContain(`<dt>${escapeHtml(line.label)}</dt>`);
      expect(part).toContain(`<dd>${escapeHtml(line.amount)}</dd>`);
    }
    expect(part).toContain(`<li>${escapeHtml(notAQuote)}</li>`);
    // Once only: the note under the figure is not repeated below.
    expect(part.split(escapeHtml(leavesOut))).toHaveLength(2);
  });

  it("gives a state with no estimate the function's own sentence and no figure, with the price typed kept in its field", async () => {
    const expected = calculatorEstimate({ priceDollars: 28_500, zip: "30301" }, h.clock.now());
    expect(expected.unavailable).not.toBe(null);
    const { status, html } = await post({ price: "$28,500", zip: "30301" });
    expect(status).toBe(200);
    expect(receipt(html)).toContain(escapeHtml(expected.unavailable ?? "?"));
    // No estimate is shown in its place, the example's included: the card holds the sentence alone.
    expect(html.match(/<section class="kt-calc__card/g)).toHaveLength(1);
    expect(dollars(card(html))).toEqual([]);
    expect(html).not.toContain(escapeHtml(EXAMPLE_LABEL));
    // The dollar figures on the page are the price field's placeholder and the price as typed.
    expect(dollars(html)).toEqual([EXAMPLE_PRICE, "$28,500"]);
    expect(html).toContain('value="$28,500"');
    expect(html).toContain('value="30301"');
    // The email field is still there, below.
    expect(html.indexOf('id="result"')).toBeLessThan(html.indexOf('action="/signup"'));
  });

  it("reads a price with a dollar sign, commas in the thousands and spaces around as the same price written plainly", async () => {
    const plain = receipt((await post({ price: "28500", zip: "33101" })).html);
    for (const typed of ["$28,500", " $28,500 ", "$ 28,500", "28500 ", "\t$28500"]) {
      const { status, html } = await post({ price: typed, zip: "33101" });
      expect(status, typed).toBe(200);
      expect(receipt(html), typed).toBe(plain);
    }
  });
});

describe("what the page refuses", () => {
  const cases: [string, Record<string, string>, string[]][] = [
    ["a price that is not whole dollars", { price: "28,500.00", zip: "33101" }, [PRICE_PROBLEM]],
    ["a comma out of a thousands place", { price: "28,50", zip: "33101" }, [PRICE_PROBLEM]],
    ["commas in the wrong groups", { price: "2,85,00", zip: "33101" }, [PRICE_PROBLEM]],
    ["a leading comma", { price: ",28500", zip: "33101" }, [PRICE_PROBLEM]],
    ["a trailing comma", { price: "28500,", zip: "33101" }, [PRICE_PROBLEM]],
    ["a space inside the figure", { price: "28 500", zip: "33101" }, [PRICE_PROBLEM]],
    ["two dollar signs", { price: "$$28500", zip: "33101" }, [PRICE_PROBLEM]],
    ["a dollar sign after the figure", { price: "28500$", zip: "33101" }, [PRICE_PROBLEM]],
    ["a price with words in it", { price: "28k", zip: "33101" }, [PRICE_PROBLEM]],
    ["a price of nothing", { price: "$0", zip: "33101" }, [PRICE_PROBLEM]],
    ["a negative price", { price: "-5000", zip: "33101" }, [PRICE_PROBLEM]],
    ["a price over the maximum", { price: "10,000,001", zip: "33101" }, [PRICE_PROBLEM]],
    ["a ZIP code of four digits", { price: "28500", zip: "3310" }, [ZIP_PROBLEM]],
    ["a ZIP code of six digits", { price: "28500", zip: "331011" }, [ZIP_PROBLEM]],
    ["a ZIP code with letters", { price: "28500", zip: "33l01" }, [ZIP_PROBLEM]],
    ["an empty form", { price: "", zip: "" }, [PRICE_PROBLEM, ZIP_PROBLEM]],
    ["a form with no fields", {}, [PRICE_PROBLEM, ZIP_PROBLEM]],
  ];

  for (const [what, fields, sentences] of cases) {
    it(`refuses ${what} with its fixed sentence and 400, and works nothing out`, async () => {
      asked.mockClear();
      const { status, html } = await post(fields);
      expect(status).toBe(400);
      // The one estimate asked for is the example's: none from what was typed, not even one that
      // is thrown away.
      expect(asked.mock.calls.map(([input]) => input)).toEqual([CALCULATOR_EXAMPLE]);
      // Each refused field is marked and points at its own sentence; a field that was taken is not.
      for (const [name, sentence] of [
        ["price", PRICE_PROBLEM],
        ["zip", ZIP_PROBLEM],
      ] as const) {
        const input = new RegExp(`<input id="calc-${name}"[^>]*>`).exec(html)?.[0] ?? "";
        if (sentences.includes(sentence)) {
          expect(input, name).toContain(
            `aria-invalid="true" aria-describedby="calc-${name}-problem"`,
          );
          expect(html, name).toContain(
            `<p class="kt-calc__problem" id="calc-${name}-problem">${escapeHtml(sentence)}</p>`,
          );
        } else {
          expect(input, name).not.toContain("aria-invalid");
          expect(html, name).not.toContain(`id="calc-${name}-problem"`);
        }
      }
      for (const sentence of sentences) {
        expect(html).toContain(escapeHtml(sentence));
      }
      for (const sentence of [PRICE_PROBLEM, ZIP_PROBLEM].filter((s) => !sentences.includes(s))) {
        expect(html).not.toContain(escapeHtml(sentence));
      }
      // Nothing is the visitor's result, so the page stays at its top, on the fields.
      expect(html).not.toContain('id="result"');
      expect(html).toContain('aria-invalid="true"');
      // The example stays beside the refused fields, headed as the example's, and every dollar
      // figure outside the fields is its own: nothing was worked out from what was typed.
      expect(card(html)).toContain(escapeHtml(EXAMPLE_LABEL));
      const given = exampleFigures(h.clock.now());
      for (const figure of dollars(html.replace(/ value="[^"]*"/g, ""))) {
        expect(given.has(figure) || sentences.some((s) => s.includes(figure)), figure).toBe(true);
      }
    });
  }

  it("heads the example as an example even when the refused form names its very price and ZIP code", async () => {
    // "$25,480.00" is refused (not whole dollars), and the example beside it is a $25,480 car in
    // the same ZIP code: its head must say it is an example, or it reads as the visitor's answer.
    const { status, html } = await post({ price: "$25,480.00", zip: "33130" });
    expect(status).toBe(400);
    expect(html).not.toContain('id="result"');
    expect(card(html)).toContain(
      '<h2 class="kt-calc__k" id="calc-total">Example estimate for a $25,480 car in 33130</h2>',
    );
  });

  it("takes the highest price the estimate allows", async () => {
    const { status } = await post({ price: dollarText(CALCULATOR_PRICE_MAX), zip: "33101" });
    expect(status).toBe(200);
  });
});

describe("what was typed", () => {
  it("is written back into the fields escaped, and nowhere else raw", async () => {
    const hostile = `"><script>alert(1)</script>`;
    const { status, html } = await post({ price: hostile, zip: `33101"><b>` });
    expect(status).toBe(400);
    expect(html).not.toContain("<script>alert");
    // The page has bold words of its own (the nav's panel): what must not be there is the visitor's.
    expect(html).not.toContain('33101"><b>');
    expect(html).toContain(`value="${escapeHtml(hostile)}"`);
    expect(html).toContain(`value="${escapeHtml(`33101"><b>`)}"`);
    // Each is on the page once, in its own field, and in no sentence or card.
    expect(html.split(escapeHtml(hostile))).toHaveLength(2);
    expect(html.split(escapeHtml(`33101"><b>`))).toHaveLength(2);
  });

  it("goes into no address and no log line", async () => {
    const levels = ["log", "info", "warn", "error", "debug"] as const;
    const spies = levels.map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const { status, response } = await post({ price: "$31,337", zip: "33101" });
    await post({ price: "31x337", zip: "33101" });
    expect(status).toBe(200);
    // The answer is the page itself, not a move to an address that could carry the fields.
    expect(response.headers.get("location")).toBe(null);
    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        const line = call.map(String).join(" ");
        expect(line).not.toContain("31,337");
        expect(line).not.toContain("31337");
        expect(line).not.toContain("31x337");
      }
    }
    // The form names its address with nothing of a visitor's in it: the path and the answer's id.
    const empty = await (await h.ambaron.http.request("/calculator")).text();
    expect(empty).toContain('action="/calculator#result">');
  });
});

describe("the POST's answer", () => {
  it("carries the private class's headers and holds no script, whatever the outcome", async () => {
    for (const fields of [
      { price: "30000", zip: "33101" },
      { price: "30000", zip: "48226" },
      { price: "30000", zip: "30301" },
      { price: "bad", zip: "bad" },
    ]) {
      const { response, html } = await post(fields);
      expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/<style|\sstyle=/i);
      expect(html).toContain('<meta name="robots" content="noindex">');
    }
  });

  it("refuses a form from another site, and one that is too large, with the same headers", async () => {
    const cross = await post({ price: "30000", zip: "33101" }, { "sec-fetch-site": "cross-site" });
    expect(cross.status).toBe(403);
    expect(cross.html).not.toContain('id="result"');
    // Its one button goes back to the calculator, not to the account page.
    expect(cross.html).toContain('href="/calculator">Go back and try again</a>');
    const large = await post({ price: "1".repeat(MAX_FORM_BYTES + 1), zip: "33101" });
    expect(large.status).toBe(413);
    for (const one of [cross, large]) {
      expect(one.response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
      expect(one.response.headers.get("cache-control")).toBe("no-store");
      expect(one.response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(one.response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(one.html).not.toMatch(/<script/i);
    }
  });
});

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
