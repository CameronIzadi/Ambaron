// The Desk link's pages through its routes and the real store (src/http/desk.ts,
// src/dealers/desk-pages.ts, docs/desk.md): the form opens with the car and changes nothing, a
// refusal is checked on the server and shown in the GOV.UK manner, the review shows the lines
// added up before anything is stored, Submit quote stores it and says what happens next, a dead
// link and a form from another site change nothing, and no token reaches a page or a log. Every
// buyer, dealer and car is invented; nothing reaches a network or a model.

import { readFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { passOutreach } from "../src/billing/pass-outreach.js";
import type { Database } from "../src/db/client.js";
import { dealerEmails } from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import { deskToken } from "../src/dealers/desk-link.js";
import { deskFormPage } from "../src/dealers/desk-pages.js";
import { DeskStore } from "../src/dealers/desk-store.js";
import { DESK_ERRORS, DESK_FORM, DESK_REVIEW, DESK_SENT } from "../src/dealers/desk-wording.js";
import { DealerNewsDesk } from "../src/dealers/news.js";
import { registerDeskRoutes } from "../src/http/desk.js";
import { escapeHtml } from "../src/site/html.js";
import { registerEveryAnswersHeaders } from "../src/site/policy.js";
import { timerSettingsFrom } from "../src/timers/settings.js";
import { type DealerBuyer, dealerBuyer } from "./dealer-run-fixtures.js";
import { freshDatabase, harness, replyOnce } from "./helpers.js";
import { NOW, VIN } from "./quote-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const LEVELS = ["log", "info", "warn", "error", "debug"] as const;

/** Adds up: 28,500 + 999 + 1,770 + 425.10 = 31,694.10. */
const FILLED = {
  price: "28,500",
  fee_label_1: "Doc fee",
  fee_amount_1: "999",
  tax: "1,770",
  gov_fees: "425.10",
  total: "31,694.10",
  vin: VIN,
  stock: "",
};

function setUp(submitsPerDay = 5) {
  const h = harness(database, { script: replyOnce("Hello."), env: { PASS_NEWS_PER_DAY: "6" } });
  const store = new DeskStore({
    db: database.db,
    clock: { now: () => NOW },
    vault: h.ambaron.vault,
    toleranceCents: 500,
    outreach: passOutreach(h.ambaron.config),
    news: new DealerNewsDesk({
      db: database.db,
      clock: h.clock,
      outbox: h.ambaron.outbox,
      timerSettings: timerSettingsFrom(h.ambaron.config),
      newsPerDay: 6,
      secondWaveMinQuotes: 2,
    }),
    submitsPerDay,
  });
  const app = new Hono();
  registerEveryAnswersHeaders(app);
  registerDeskRoutes(app, {
    baseUrl: "https://ambaron.test",
    readDesk: (token) => store.read(token),
    submitDesk: (token, quote) => store.submit(token, quote),
  });
  return { h, app };
}

function form(fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  };
}

async function deskRows(buyer: DealerBuyer) {
  return systemRun(database.db, (tx) =>
    tx
      .select({ id: dealerEmails.id })
      .from(dealerEmails)
      .where(and(eq(dealerEmails.threadId, buyer.threadId), eq(dealerEmails.via, "desk"))),
  );
}

async function opened() {
  const set = setUp();
  const buyer = await dealerBuyer(set.h, database);
  const token = deskToken(set.h.ambaron.vault, buyer.threadId);
  const ask = async (init?: RequestInit) => {
    const response = await set.app.request(`/desk/${token}`, init);
    return { status: response.status, html: await response.text(), response };
  };
  return { ...set, buyer, token, ask };
}

describe("the Desk page", () => {
  it("opens with the dealership, the car and its VIN filled in, and stores nothing", async () => {
    const { ask, buyer, token } = await opened();
    const page = await ask();
    expect(page.status).toBe(200);
    expect(page.html).toContain("<title>Submit an out-the-door quote | Ambaron</title>");
    expect(page.html).toContain(escapeHtml(DESK_FORM.lead("Coral Springs Honda", "33101")));
    // The buyer's ZIP, the one the first text and the first call give the dealer.
    expect(page.html).toContain(
      `<div><dt>${DESK_FORM.zipLabel}</dt><dd class="kt-desk__mono">33101</dd></div>`,
    );
    expect(page.html).toContain("2023 Honda CR-V EX-L");
    expect(page.html).toContain(`name="vin" type="text"`);
    expect(page.html).toContain(`value="${VIN}"`);
    expect(page.html).toContain('<input type="hidden" name="step" value="review">');
    expect(page.html).not.toContain(token);
    expect(page.html).not.toContain(buyer.threadId);
    expect(await deskRows(buyer)).toEqual([]);
  });

  it("shows each refusal at the top with a link to its field, and beside the field", async () => {
    const { ask, buyer } = await opened();
    const page = await ask(form({ step: "review", fee_label_1: "Doc fee", vin: VIN }));
    expect(page.status).toBe(400);
    expect(page.html).toContain("<title>Error: Submit an out-the-door quote | Ambaron</title>");
    expect(page.html).toContain('role="alert" aria-labelledby="desk-summary-title"');
    expect(page.html).toContain(
      `<a href="#desk-price">${escapeHtml(DESK_ERRORS.priceMissing)}</a>`,
    );
    expect(page.html).toContain(
      `<a href="#desk-fee-amount-1">${escapeHtml(DESK_ERRORS.rowAmountMissing.fee)}</a>`,
    );
    expect(page.html).toContain(
      `<p class="kt-desk__error" id="desk-price-error"><span class="sr">Error:</span> ${escapeHtml(DESK_ERRORS.priceMissing)}</p>`,
    );
    expect(page.html).toMatch(
      /id="desk-price" name="price"[^>]*aria-describedby="desk-price-hint desk-price-error" aria-invalid="true"/,
    );
    // What was typed is written back.
    expect(page.html).toContain(
      'name="fee_label_1" type="text" autocomplete="off" maxlength="60" value="Doc fee"',
    );
    expect(await deskRows(buyer)).toEqual([]);
  });

  it("escapes everything typed when it writes it back", async () => {
    const { ask } = await opened();
    const page = await ask(
      form({ ...FILLED, step: "review", price: '"><script>alert(1)</script>' }),
    );
    expect(page.status).toBe(400);
    expect(page.html).not.toContain("<script>");
    expect(page.html).toContain("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    const review = await ask(form({ ...FILLED, step: "review", fee_label_1: "<b>Doc</b> & fee" }));
    expect(review.html).not.toContain("<b>");
    expect(review.html).toContain('value="&lt;b&gt;Doc&lt;/b&gt; &amp; fee"');
  });

  it("shows the quote back, added up, before anything is stored", async () => {
    const { ask, buyer } = await opened();
    const page = await ask(form({ ...FILLED, step: "review" }));
    expect(page.status).toBe(200);
    expect(page.html).toContain(DESK_REVIEW.heading);
    expect(page.html).toContain("<title>Submit an out-the-door quote | Ambaron</title>");
    expect(page.html).toContain(`<dt>${DESK_FORM.zipLabel}</dt>`);
    expect(page.html).toContain('<th scope="row">Doc fee</th>');
    expect(page.html).toContain("$31,694.10");
    expect(page.html).toContain(DESK_REVIEW.addsUp);
    expect(page.html).toContain(DESK_REVIEW.lead);
    expect(page.html).not.toContain(escapeHtml(DESK_REVIEW.leadMismatch));
    expect(page.html).toContain('<input type="hidden" name="step" value="send">');
    expect(page.html).toContain('<input type="hidden" name="step" value="edit">');
    expect(page.html).not.toMatch(/verified|checked/i);
    expect(await deskRows(buyer)).toEqual([]);

    const off = await ask(form({ ...FILLED, step: "review", total: "31,700" }));
    expect(off.html).toContain(escapeHtml(DESK_REVIEW.doesNotAddUp("$5.90")));
    expect(off.html).not.toContain('value="send"');
    // No Submit button, so the lead names none.
    expect(off.html).toContain(escapeHtml(DESK_REVIEW.leadMismatch));
    expect(off.html).not.toContain(escapeHtml(DESK_REVIEW.lead));
  });

  it("takes the form back to change it, as typed", async () => {
    const { ask } = await opened();
    const page = await ask(form({ ...FILLED, step: "edit" }));
    expect(page.status).toBe(200);
    expect(page.html).toContain(DESK_FORM.heading);
    expect(page.html).toContain('value="31,694.10"');
    expect(page.html).not.toContain("Error:");
  });

  it("stores the quote on Submit quote, says what happens next, and starts the form from it", async () => {
    const { ask, buyer, token } = await opened();
    const logged = LEVELS.map((level) => vi.spyOn(console, level));
    const page = await ask(form({ ...FILLED, step: "send" }));
    expect(page.status).toBe(200);
    for (const line of DESK_SENT.lines) {
      expect(page.html).toContain(escapeHtml(line));
    }
    expect(await deskRows(buyer)).toHaveLength(1);
    const again = await ask();
    expect(again.html).toContain('value="28,500.00"');
    expect(again.html).toContain('value="Doc fee"');
    for (const spy of logged) {
      for (const call of spy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain(token.split(".")[1]);
      }
    }
  });

  it("refuses a sent quote whose lines do not add up, and stores nothing", async () => {
    const { ask, buyer } = await opened();
    const page = await ask(form({ ...FILLED, step: "send", total: "31,700" }));
    expect(page.status).toBe(400);
    expect(page.html).toContain(DESK_REVIEW.heading);
    expect(await deskRows(buyer)).toEqual([]);
  });

  it("refuses a VIN that is not the car's beside the field", async () => {
    const { ask, buyer } = await opened();
    const page = await ask(form({ ...FILLED, step: "send", vin: "2HGCV1F30PA000999" }));
    expect(page.status).toBe(400);
    expect(page.html).toContain(`<a href="#desk-vin">${escapeHtml(DESK_ERRORS.vinOther)}</a>`);
    expect(await deskRows(buyer)).toEqual([]);
  });

  it("says to try tomorrow past the day's limit", async () => {
    const set = setUp(1);
    const buyer = await dealerBuyer(set.h, database);
    const path = `/desk/${deskToken(set.h.ambaron.vault, buyer.threadId)}`;
    expect((await set.app.request(path, form({ ...FILLED, step: "send" }))).status).toBe(200);
    // A different quote: the same one sent again is kept as stored and uses none of the limit.
    const changed = { ...FILLED, price: "28,400", total: "31,594.10", step: "send" };
    const capped = await set.app.request(path, form(changed));
    expect(capped.status).toBe(429);
    expect(await capped.text()).toContain("Daily limit reached");
    expect(await deskRows(buyer)).toHaveLength(1);
  });

  it("answers a dead link the same way on every path and method", async () => {
    const { app, buyer, h } = await opened();
    const bad = `${buyer.threadId}.${"0".repeat(32)}`;
    const pages = await Promise.all([
      app.request(`/desk/${bad}`),
      app.request(`/desk/${bad}`, form({ ...FILLED, step: "send" })),
      app.request("/desk/"),
      app.request(`/desk/${deskToken(h.ambaron.vault, buyer.threadId)}/more`),
    ]);
    const bodies = await Promise.all(pages.map((page) => page.text()));
    expect(pages.map((page) => page.status)).toEqual([404, 404, 404, 404]);
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).toContain("This link doesn&#39;t work");
    expect(await deskRows(buyer)).toEqual([]);
  });

  it("refuses a form posted from another site, and stores nothing", async () => {
    const { ask, buyer } = await opened();
    const page = await ask(form({ ...FILLED, step: "send" }, { "sec-fetch-site": "cross-site" }));
    expect(page.status).toBe(403);
    expect(page.html).toContain("Nothing was changed");
    expect(await deskRows(buyer)).toEqual([]);
  });
});

// The page's look (docs/desk.md, "The pages"): a quote sheet whose lines are each one row of label
// and amount, a group's further rows folded away unless they hold something, the review grouped
// by kind, and the dealership's notices on a ground that shows nothing of a buyer's.
describe("the Desk page's quote sheet", () => {
  const STYLES = readFileSync(new URL("../site/css/desk.css", import.meta.url), "utf8");

  /** The markup between a group's fold and its end, or null when the group has no fold. */
  function fold(html: string, kind: string): { open: boolean; body: string } | null {
    const at = html.indexOf(
      `<summary class="kt-desk__moresum">`,
      html.indexOf(`desk-${kind}-hint`),
    );
    if (at < 0) {
      return null;
    }
    const start = html.lastIndexOf("<details", at);
    return {
      open: /^<details[^>]*\sopen[\s>]/.test(html.slice(start, at)),
      body: html.slice(start, html.indexOf("</details>", at)),
    };
  }

  it("keeps a row's label and amount on one line at every width, amounts right-aligned", () => {
    // Two columns for a row and a fixed line, and no media query that stacks them on a phone.
    expect(STYLES).toMatch(
      /\.kt-desk__row,\s*\.kt-desk__line \{[^}]*grid-template-columns: minmax\(0, 1fr\) var\(--amt\);/,
    );
    for (const block of STYLES.split("@media").slice(1)) {
      const rules = (block.split(/\n\}\n/)[0] ?? "").matchAll(/([^{}]+)\{([^{}]*)\}/g);
      for (const [, selector = "", body = ""] of rules) {
        if (/\.kt-desk__(row|line)(?![\w-])/.test(selector)) {
          expect(body, selector.trim()).not.toContain("grid-template-columns");
        }
      }
    }
    expect(STYLES).toMatch(
      /\.kt-desk__money \.kt-desk__input \{[^}]*text-align: right;[^}]*font-variant-numeric: tabular-nums;/,
    );
  });

  it('never shows a field\'s "Error:" on screen, at any width', async () => {
    expect(STYLES).not.toMatch(/\.sr\b/);
    const { ask } = await opened();
    const page = await ask(form({ ...FILLED, step: "review", fee_amount_1: "" }));
    expect(page.html).toContain(
      `<p class="kt-desk__error" id="desk-fee-amount-1-error"><span class="sr">Error:</span> ${escapeHtml(DESK_ERRORS.rowAmountMissing.fee)}</p>`,
    );
  });

  it("shows one row of each group and folds the rest away until they hold something", async () => {
    const { ask } = await opened();
    const first = await ask();
    for (const [kind, rows] of [
      ["fee", 3],
      ["addon", 6],
      ["credit", 3],
    ] as const) {
      const folded = fold(first.html, kind);
      expect(folded, kind).not.toBeNull();
      expect(folded?.open, kind).toBe(false);
      expect(folded?.body).not.toContain(`name="${kind}_label_1"`);
      for (let n = 2; n <= rows; n += 1) {
        expect(folded?.body).toContain(`name="${kind}_label_${n}"`);
        expect(folded?.body).toContain(`name="${kind}_amount_${n}"`);
      }
    }
    expect(first.html).toContain(escapeHtml(DESK_FORM.more.fee));

    // A value typed in a folded row, or a refusal of one, keeps its fold open.
    const typed = await ask(
      form({ ...FILLED, step: "edit", fee_label_2: "Electronic filing fee", fee_amount_2: "249" }),
    );
    expect(fold(typed.html, "fee")?.open).toBe(true);
    expect(fold(typed.html, "addon")?.open).toBe(false);
    const refused = await ask(form({ ...FILLED, step: "review", addon_label_4: "Tint" }));
    expect(refused.status).toBe(400);
    expect(fold(refused.html, "addon")?.open).toBe(true);
    expect(refused.html).toContain(`<a href="#desk-addon-amount-4">`);
    expect(fold(refused.html, "credit")?.open).toBe(false);
  });

  it("gives the sales tax a hint that says how to type none", async () => {
    const { ask } = await opened();
    const page = await ask();
    expect(page.html).toContain(
      `<p class="kt-desk__hint" id="desk-tax-hint">${escapeHtml(DESK_FORM.taxHint)}</p>`,
    );
    expect(page.html).toMatch(/id="desk-tax" name="tax"[^>]*aria-describedby="desk-tax-hint"/);
  });

  it("titles a review that does not add up as an error, on the review and on a refused send", async () => {
    const { ask } = await opened();
    for (const step of ["review", "send"]) {
      const page = await ask(form({ ...FILLED, step, total: "31,700" }));
      expect(page.status, step).toBe(step === "send" ? 400 : 200);
      expect(page.html, step).toContain(
        "<title>Error: Submit an out-the-door quote | Ambaron</title>",
      );
      expect(page.html, step).toContain(escapeHtml(DESK_REVIEW.leadMismatch));
    }
  });

  it("names each line of the review once, under its kind", async () => {
    const { ask } = await opened();
    const page = await ask(
      form({
        ...FILLED,
        step: "review",
        addon_label_1: "Paint protection",
        addon_amount_1: "895",
        credit_label_1: "Dealer discount",
        credit_amount_1: "895",
      }),
    );
    expect(page.status).toBe(200);
    expect(page.html).not.toMatch(/Dealer fee, |Add-on, |Discount or rebate, /);
    const order = [
      '<th scope="row">Vehicle price</th>',
      `<th scope="rowgroup" colspan="2">${DESK_FORM.sections.fees}</th>`,
      '<th scope="row">Doc fee</th>',
      `<th scope="rowgroup" colspan="2">${DESK_FORM.sections.addOns}</th>`,
      '<th scope="row">Paint protection</th>',
      `<th scope="rowgroup" colspan="2">${DESK_FORM.sections.credits}</th>`,
      '<th scope="row">Dealer discount</th><td>-$895.00</td>',
      `<th scope="rowgroup" colspan="2">${DESK_FORM.sections.government}</th>`,
      '<th scope="row">Sales tax</th>',
    ].map((part) => page.html.indexOf(part));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("puts the dealership's notices on the sky alone, with nothing of a buyer's behind them", async () => {
    const set = setUp(1);
    const buyer = await dealerBuyer(set.h, database);
    const path = `/desk/${deskToken(set.h.ambaron.vault, buyer.threadId)}`;
    const sent = await set.app.request(path, form({ ...FILLED, step: "send" }));
    // A different quote: the same one sent again stores nothing and uses none of the day's limit.
    const other = { ...FILLED, fee_amount_1: "899", total: "31,594.10" };
    const capped = await set.app.request(path, form({ ...other, step: "send" }));
    const closed = await set.app.request(`/desk/${buyer.threadId}.${"0".repeat(32)}`);
    expect([sent.status, capped.status, closed.status]).toEqual([200, 429, 404]);
    for (const response of [sent, capped, closed]) {
      const html = await response.text();
      expect(html).toContain('<span class="kt-signin__sky"></span>');
      expect(html).toContain('<div class="kt-signin__card">');
      expect(html).not.toMatch(/class="pc[\s"]/);
      expect(html).not.toContain("pictures");
    }
  });

  it("leaves the ZIP row out, and names the buyer's ZIP code without digits, when none is stored", () => {
    const facts = {
      dealershipName: "Coral Springs Honda",
      car: { year: 2023, make: "Honda", model: "CR-V", trim: "EX-L", vin: VIN, stockNumber: null },
      zip: null,
    };
    const html = deskFormPage(facts, {});
    expect(html).toContain(escapeHtml(DESK_FORM.lead("Coral Springs Honda", null)));
    expect(DESK_FORM.lead("Coral Springs Honda", null)).toContain(
      "on this vehicle, registered in the buyer's ZIP code.",
    );
    expect(html).not.toContain(DESK_FORM.zipLabel);
  });
});
