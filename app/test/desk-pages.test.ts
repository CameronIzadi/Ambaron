// The Desk link's pages through its routes and the real store (src/http/desk.ts,
// src/dealers/desk-pages.ts, docs/desk.md): the form opens with the car and changes nothing, a
// refusal is checked on the server and shown in the GOV.UK manner, the review shows the lines
// added up before anything is stored, Send quote stores it and says what happens next, a dead
// link and a form from another site change nothing, and no token reaches a page or a log. Every
// buyer, dealer and car is invented; nothing reaches a network or a model.

import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { passOutreach } from "../src/billing/pass-outreach.js";
import type { Database } from "../src/db/client.js";
import { dealerEmails } from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import { deskToken } from "../src/dealers/desk-link.js";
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
    expect(page.html).toContain("<title>Send an out-the-door quote | Ambaron</title>");
    expect(page.html).toContain(escapeHtml(DESK_FORM.lead("Coral Springs Honda")));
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
    expect(page.html).toContain("<title>Error: Send an out-the-door quote | Ambaron</title>");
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
    expect(page.html).toContain("Dealer fee, Doc fee");
    expect(page.html).toContain("$31,694.10");
    expect(page.html).toContain(DESK_REVIEW.addsUp);
    expect(page.html).toContain('<input type="hidden" name="step" value="send">');
    expect(page.html).toContain('<input type="hidden" name="step" value="edit">');
    expect(page.html).not.toMatch(/verified|checked/i);
    expect(await deskRows(buyer)).toEqual([]);

    const off = await ask(form({ ...FILLED, step: "review", total: "31,700" }));
    expect(off.html).toContain(escapeHtml(DESK_REVIEW.doesNotAddUp("$5.90")));
    expect(off.html).not.toContain('value="send"');
  });

  it("takes the form back to change it, as typed", async () => {
    const { ask } = await opened();
    const page = await ask(form({ ...FILLED, step: "edit" }));
    expect(page.status).toBe(200);
    expect(page.html).toContain(DESK_FORM.heading);
    expect(page.html).toContain('value="31,694.10"');
    expect(page.html).not.toContain("Error:");
  });

  it("stores the quote on Send quote, says what happens next, and starts the form from it", async () => {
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
    const capped = await set.app.request(path, form({ ...FILLED, step: "send" }));
    expect(capped.status).toBe(429);
    expect(await capped.text()).toContain("Try again tomorrow");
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
    expect(bodies[0]).toContain("This link does not work");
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
