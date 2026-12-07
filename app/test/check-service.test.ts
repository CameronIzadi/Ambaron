// One free check from start to end (docs/check.md, "One check"), and its routes and pages.

import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { codeExaminer, stateOf } from "../src/check/examine.js";
import type { LinkReader } from "../src/check/intake.js";
import { REFUSAL_WORDS } from "../src/check/pages.js";
import { FakeDocumentReader } from "../src/check/reader-fake.js";
import { type CheckExaminer, CheckService } from "../src/check/service.js";
import { type CheckStoreSettings, checkById, READ_RESERVE_MICROS } from "../src/check/store.js";
import type { Finding, Reading } from "../src/check/types.js";
import { checkAttempts, checkDemand, checkLinesKept, checks } from "../src/db/schema/check.js";
import { CHECKS_AT_ONCE, registerCheck } from "../src/http/check.js";
import { PRIVATE_CSP, PUBLIC_CSP } from "../src/site/policy.js";
import { sampleQuote, sampleRepair } from "./check-sample.js";
import { freshDatabase, type TestDatabase } from "./helpers.js";

const SETTINGS: CheckStoreSettings = {
  CHECK_PER_ADDRESS_10MIN: 3,
  CHECK_PER_ADDRESS_DAY: 10,
  CHECK_DAILY_MAX: 100,
  CHECK_DAILY_SPEND_MICROS: 1_000_000,
  CHECK_KEEP_DAYS: 30,
  CHECK_LINES_KEEP_DAYS: 365,
};
const NOW = new Date("2026-12-06T15:00:00Z");

const jpeg = (tag: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, tag, 0, 0, 0]);
/** The fake reader is keyed by the first picture's tag byte, or "link" for a page's words. */
const keyOf = (input: Parameters<FakeDocumentReader["read"]>[0]) =>
  "pages" in input ? String(input.pages[0]?.bytes[4]) : "link";

const FEE_FINDING: Finding = {
  code: "doc_fee_against_typical",
  severity: "check",
  figures: { feeCents: 99_900 },
  words: {},
  source: { citation: "A made-up source", readOn: "2026-12-06" },
};
const contexts: Parameters<CheckExaminer["carQuote"]>[1][] = [];
/** Stands in for the checks: the doc fee is always worth asking about. */
const examine: CheckExaminer = {
  carQuote: (reading, context) => {
    contexts.push(context);
    return { reading, findings: [FEE_FINDING] };
  },
  repair: (reading) => ({ reading, findings: [] }),
};

const quote: Reading = { kind: "car_quote", reading: sampleQuote() };
const repair: Reading = { kind: "repair", reading: sampleRepair() };
const usage = (costMicros: number) => ({
  inputTokens: 1000,
  cachedInputTokens: 0,
  outputTokens: 100,
  costMicros,
});

let database: TestDatabase;
let reader: FakeDocumentReader;
let linkAnswer: Awaited<ReturnType<LinkReader["read"]>>;
const linksRead: string[] = [];
const links = {
  read: async (typed: string) => {
    linksRead.push(typed);
    return linkAnswer;
  },
} as unknown as LinkReader;

function service(withLinks = true) {
  return new CheckService({
    db: database.db,
    settings: SETTINGS,
    reader,
    links: withLinks ? links : null,
    examine,
    now: () => NOW,
  });
}

beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await database.db.delete(checkDemand);
  await database.db.delete(checks);
  await database.db.delete(checkAttempts);
  await database.db.delete(checkLinesKept);
  reader = new FakeDocumentReader(
    {
      "1": { ok: true, reading: quote, usage: usage(1500) },
      "2": { ok: true, reading: repair, usage: usage(900) },
      "3": {
        ok: true,
        reading: { kind: "none", documentType: "not_a_quote_or_estimate", legibility: "clear" },
        usage: usage(400),
      },
      "4": { ok: false, cause: "refused", usage: usage(300) },
      link: { ok: true, reading: quote, usage: usage(800) },
    },
    keyOf,
  );
  linkAnswer = { ok: true, text: "Selling price $32000.00", host: "dealer.example" };
  linksRead.length = 0;
});

async function attempts() {
  return database.db.select().from(checkAttempts);
}

describe("one check", () => {
  it("reads, checks, stores the result and settles the attempt with what the read cost", async () => {
    contexts.length = 0;
    const answer = await service().check(
      { pictures: [jpeg(1)], kindHint: "car_quote", buyerZip: "33602" },
      "addr",
    );
    expect(contexts).toEqual([{ asOf: NOW, buyerZip: "33602" }]);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const stored = await checkById(database.db, answer.checkId, NOW);
    expect(stored?.result.kind).toBe("car_quote");
    expect(stored?.result.findings).toEqual([FEE_FINDING]);
    expect(reader.reads[0]?.options.kindHint).toBe("car_quote");
    expect(await attempts()).toMatchObject([{ outcome: "read", costMicros: 1500 }]);
    expect(await database.db.select().from(checkLinesKept)).toHaveLength(1);
  });

  it("refuses wrong pictures before any attempt is counted or anything is read", async () => {
    const heic = new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypheic"), 0, 0]);
    expect(await service().check({ pictures: [heic] }, "addr")).toEqual({
      ok: false,
      refusal: "heic",
    });
    expect(await service().check({ pictures: [] }, "addr")).toEqual({
      ok: false,
      refusal: "no_picture",
    });
    expect(await attempts()).toHaveLength(0);
    expect(reader.reads).toHaveLength(0);
  });

  it("stores nothing for a page that is neither, and settles what each outcome spent", async () => {
    expect(await service().check({ pictures: [jpeg(3)] }, "addr")).toEqual({
      ok: false,
      refusal: "not_a_document",
    });
    expect(await service().check({ pictures: [jpeg(4)] }, "addr")).toEqual({
      ok: false,
      refusal: "not_read",
    });
    expect(await service().check({ pictures: [jpeg(9)] }, "addr")).toEqual({
      ok: false,
      refusal: "not_read",
    });
    expect(await database.db.select().from(checks)).toHaveLength(0);
    const outcomes = (await attempts()).map((row) => [row.outcome, row.costMicros]).sort();
    expect(outcomes).toEqual([
      // A read whose cost the answer does not give keeps the reserve it was begun with.
      ["failed", READ_RESERVE_MICROS],
      ["not_a_document", 400],
      ["refused", 300],
    ]);
  });

  it("answers the limits before reading, and counts a failed read against them", async () => {
    for (let i = 0; i < 3; i += 1) {
      await service().check({ pictures: [jpeg(9)] }, "addr");
    }
    expect(await service().check({ pictures: [jpeg(1)] }, "addr")).toEqual({
      ok: false,
      refusal: "limit_address",
    });
    expect(reader.reads).toHaveLength(3);
  });

  it("reads a link only once the limits allow it, and never when links are off", async () => {
    const answer = await service().check({ link: "https://dealer.example/q" }, "addr");
    expect(answer.ok).toBe(true);
    // The page prints only the selling price: a figure it does not print is not kept.
    if (!answer.ok) throw new Error("expected a result");
    const stored = await checkById(database.db, answer.checkId, NOW);
    expect(stored?.result.reading.total.state).toBe("unreadable");
    if (stored?.result.kind !== "car_quote") throw new Error("expected a car quote");
    expect(stored.result.reading.price[0]?.state).toBe("read");
    expect(linksRead).toEqual(["https://dealer.example/q"]);
    expect(reader.reads[0]?.input).toEqual({
      pageText: "Selling price $32000.00",
      url: "dealer.example",
    });
    linkAnswer = { ok: false, refusal: "robots_forbid" };
    expect(await service().check({ link: "https://dealer.example/r" }, "addr")).toEqual({
      ok: false,
      refusal: "robots_forbid",
    });
    expect(await service(false).check({ link: "https://dealer.example/s" }, "addr")).toEqual({
      ok: false,
      refusal: "links_off",
    });
    expect(linksRead).toHaveLength(2);
    expect((await attempts()).map((row) => row.outcome).sort()).toEqual(["failed", "read"]);
  });
});

describe("the pages", () => {
  const BASE = "https://ambaron.test";
  function app() {
    const hono = new Hono();
    registerCheck(hono, {
      db: database.db,
      now: () => NOW,
      baseUrl: BASE,
      clientAddressHeader: undefined,
      vault: { keyedHash: (_label: string, value: string) => `hash:${value}` },
      check: service(),
      wordsOf: (finding, options) => ({
        headline: `Headline ${finding.code}`,
        detail: options?.share ? "Shared line." : "Detail line.",
      }),
      keepDays: 30,
    });
    return hono;
  }
  const post = (hono: Hono, path: string, body?: FormData) =>
    hono.request(`${BASE}${path}`, {
      method: "POST",
      body: body ?? new FormData(),
      headers: { "sec-fetch-site": "same-origin" },
    });

  it("serves the form as a public page and its answer as a private one", async () => {
    const hono = app();
    const form = await hono.request(`${BASE}/check`);
    expect(form.status).toBe(200);
    expect(form.headers.get("content-security-policy")).toBe(PUBLIC_CSP);
    const html = await form.text();
    expect(html).toContain('enctype="multipart/form-data"');
    expect(html).not.toMatch(/\bcapture\b/);
    const refused = await post(hono, "/check");
    expect(refused.status).toBe(400);
    expect(refused.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    expect(refused.headers.get("cache-control")).toBe("no-store");
    expect(await refused.text()).toContain(REFUSAL_WORDS.no_picture.replace(/'/g, "&#39;"));
  });

  it("refuses a form posted from another site", async () => {
    const response = await app().request(`${BASE}/check`, {
      method: "POST",
      body: new FormData(),
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(response.status).toBe(403);
  });

  it("takes pictures over the ordinary form limit and sends the visitor to the result", async () => {
    const hono = app();
    const body = new FormData();
    const big = new Uint8Array(200 * 1024);
    big.set(jpeg(1));
    body.append("pictures", new File([big], "page.jpg", { type: "image/jpeg" }));
    body.append("kind", "car_quote");
    const answer = await post(hono, "/check", body);
    expect(answer.status).toBe(303);
    const where = answer.headers.get("location") ?? "";
    expect(where).toMatch(/^\/check\/r\/[0-9a-f-]{36}$/);

    const result = await hono.request(`${BASE}${where}`);
    expect(result.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    expect(result.headers.get("cache-control")).toBe("no-store");
    const html = await result.text();
    expect(html).toContain("From Made Up Motors");
    expect(html).toContain("Headline doc_fee_against_typical");
    expect(html).toContain("Detail line.");
    expect(html).toContain('<meta name="robots" content="noindex">');

    const card = await hono.request(`${BASE}${where}/card.png`);
    expect(card.headers.get("content-type")).toBe("image/png");
    expect(card.headers.get("cache-control")).toBe("no-store");
    expect(card.headers.get("x-robots-tag")).toBe("noindex");

    const shared = await post(hono, `${where}/share`);
    expect(shared.status).toBe(303);
    const sharePath = shared.headers.get("location") ?? "";
    expect(sharePath).toMatch(/^\/c\/[A-Za-z0-9_-]{43}$/);
    const share = await (await hono.request(`${BASE}${sharePath}`)).text();
    expect(share).toContain("Headline doc_fee_against_typical");
    expect(share).not.toContain("Made Up Motors");
    expect(share).not.toContain("Tampa");
    // The share page takes the findings' share form, which carries no label read off the page.
    expect(share).toContain("Shared line.");
    expect(share).not.toContain("Detail line.");
    expect(share).toContain('<meta name="robots" content="noindex">');

    const quotes = await post(hono, `${where}/quotes`);
    expect(quotes.status).toBe(200);
    expect(await quotes.text()).toContain('href="/signup"');
    expect(await database.db.select().from(checkDemand)).toHaveLength(1);
  });

  it("reads at most a few forms at once, and turns the next away before reading it", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = 0;
    const hono = new Hono();
    registerCheck(hono, {
      db: database.db,
      now: () => NOW,
      baseUrl: BASE,
      clientAddressHeader: undefined,
      vault: { keyedHash: (_label: string, value: string) => `hash:${value}` },
      check: {
        check: async () => {
          asked += 1;
          await held;
          return { ok: false, refusal: "not_read" };
        },
      } as unknown as CheckService,
      wordsOf: (finding) => ({ headline: finding.code, detail: "" }),
      keepDays: 30,
    });
    const busy = Array.from({ length: CHECKS_AT_ONCE }, () => post(hono, "/check"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const turned = await post(hono, "/check");
    expect(turned.status).toBe(429);
    expect(await turned.text()).toContain(REFUSAL_WORDS.limit_everyone.replace(/'/g, "&#39;"));
    expect(asked).toBe(CHECKS_AT_ONCE);
    release();
    await Promise.all(busy);
    // Once they are done, the next form is read again.
    await post(hono, "/check");
    expect(asked).toBe(CHECKS_AT_ONCE + 1);
  });

  it("answers a check that is not there, or has expired, as not found", async () => {
    const hono = app();
    expect((await hono.request(`${BASE}/check/r/not-an-id`)).status).toBe(404);
    expect(
      (await hono.request(`${BASE}/check/r/00000000-0000-4000-8000-000000000000`)).status,
    ).toBe(404);
    expect((await hono.request(`${BASE}/c/${"x".repeat(43)}`)).status).toBe(404);
    expect((await post(hono, "/check/r/00000000-0000-4000-8000-000000000000/share")).status).toBe(
      404,
    );
  });
});

describe("the examiner the app hands in", () => {
  it("cleans the reading before it is stored and checks it by the dealer's state as read", () => {
    const { reading, findings } = codeExaminer.carQuote(sampleQuote(), { asOf: NOW });
    expect(reading.vehicle.vin.value?.length ?? 0).toBeLessThanOrEqual(11);
    expect(findings.length).toBeGreaterThan(0);
    expect(
      findings.every((finding) => finding.severity === "check" || finding.severity === "note"),
    ).toBe(true);
    const repaired = codeExaminer.repair(sampleRepair(), { asOf: NOW });
    expect(repaired.reading.shop.name.value).toBe("Made Up Auto Care");
  });

  it("takes a state only as two letters read on the page", () => {
    expect(stateOf({ state: "read", value: " fl ", page: 1 })).toBe("FL");
    expect(stateOf({ state: "read", value: "Florida", page: 1 })).toBe("");
    expect(stateOf({ state: "unreadable", value: null, page: 1 })).toBe("");
  });
});
