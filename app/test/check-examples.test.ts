// The free check's two examples (docs/check.md, "The examples"): public pages drawn by the result
// page's own functions from a made-up document that code checks on each request, with nothing
// stored or counted, no share link and the way back to the form.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXAMPLE_REPAIR, exampleRepairResult, exampleResult } from "../src/check/example.js";
import { markedResult } from "../src/check/marks.js";
import { checkFormPage, EXAMPLE_PATHS, EXAMPLE_WORDS, RESULT_WORDS } from "../src/check/pages.js";
import { documentFitClass } from "../src/check/view.js";
import { findingWords } from "../src/check/wording.js";
import type { Database } from "../src/db/client.js";
import { checkAttempts, checkDemand, checkLinesKept, checks } from "../src/db/schema/check.js";
import { PUBLIC_CSP } from "../src/site/policy.js";
import { freshDatabase, harness } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const asOf = new Date("2026-12-06T12:00:00.000Z");

async function rowCounts(): Promise<number[]> {
  return Promise.all(
    [checks, checkAttempts, checkLinesKept, checkDemand].map(
      async (table) => (await database.db.select().from(table)).length,
    ),
  );
}

describe("the examples' documents", () => {
  it("make the repair's one check a labour line charged a quarter hour over its hours and rate", () => {
    const result = exampleRepairResult(asOf);
    const checksFound = result.findings.filter((finding) => finding.severity === "check");
    expect(checksFound.map((finding) => finding.code)).toEqual(["line_does_not_multiply"]);
    expect(checksFound[0]?.figures).toMatchObject({
      quantityMilli: 1500,
      unitCents: 14_500,
      productCents: 21_750,
      lineCents: 25_375,
    });
    // Nothing else is off: the subtotals and the total agree with the lines as printed.
    expect(result.findings.map((finding) => finding.code).sort()).toEqual([
      "labour_rate",
      "line_does_not_multiply",
      "shop_fees_share",
    ]);
    expect(EXAMPLE_REPAIR.shop.state.state).toBe("not_on_document");
  });

  it("make the quote's one check a total $500 over its lines", () => {
    const result = exampleResult(asOf);
    const found = result.findings.filter((finding) => finding.severity === "check");
    expect(found.map((finding) => finding.code)).toEqual(["total_does_not_add_up"]);
    expect(found[0]?.figures.differenceCents).toBe(50_000);
  });
});

describe("the line under the form", () => {
  it("opens either example's page", () => {
    const html = checkFormPage(undefined, asOf);
    const line = /<p class="kt-up__try">[\s\S]*?<\/p>/.exec(html)?.[0] ?? "";
    expect(line).toContain(EXAMPLE_WORDS.try);
    expect(line).toContain(`href="${EXAMPLE_PATHS.car_quote}">${EXAMPLE_WORDS.tryCar}</a>`);
    expect(line).toContain(`href="${EXAMPLE_PATHS.repair}">${EXAMPLE_WORDS.tryRepair}</a>`);
  });
});

describe("the examples' pages in the app", () => {
  it("are not there while CHECK is off", async () => {
    const h = harness(database);
    for (const path of Object.values(EXAMPLE_PATHS)) {
      expect((await h.ambaron.http.request(path)).status, path).toBe(404);
    }
  });

  it("answer as public pages, say they are examples, and store and count nothing", async () => {
    const h = harness(database, { settings: { CHECK: "stand-in" } });
    const before = await rowCounts();
    for (const [kind, path] of Object.entries(EXAMPLE_PATHS)) {
      const response = await h.ambaron.http.request(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-security-policy"), path).toBe(PUBLIC_CSP);
      expect(response.headers.get("cache-control"), path).toBe(null);
      const html = await response.text();
      expect(html, path).toContain(`<p class="kt-res__eg">${EXAMPLE_WORDS.label}</p>`);
      expect(html, path).toContain(
        kind === "car_quote" ? EXAMPLE_WORDS.headingCar : EXAMPLE_WORDS.headingRepair,
      );
      expect(html, path).toContain(EXAMPLE_WORDS.about);
      // No share link, no button that records a press, no line about keeping, no card picture.
      expect(html, path).not.toContain("/share");
      expect(html, path).not.toContain("/quotes");
      expect(html, path).not.toContain("card.png");
      expect(html, path).not.toContain(RESULT_WORDS.shareButton);
      expect(html, path).not.toContain(RESULT_WORDS.kept(30));
      expect(html, path).not.toContain('kt-res__from">From ');
      // The way back to the form.
      expect(html, path).toContain(`href="/check">${EXAMPLE_WORDS.own}</a>`);
    }
    // Asked again, with a HEAD among them: still nothing stored or counted.
    await h.ambaron.http.request(EXAMPLE_PATHS.repair, { method: "HEAD" });
    expect(await rowCounts()).toEqual(before);
    expect(before).toEqual([0, 0, 0, 0]);
  });

  it("draw the repair's marks and cards as the result page draws them", async () => {
    const h = harness(database, { settings: { CHECK: "stand-in" } });
    const html = await (await h.ambaron.http.request(EXAMPLE_PATHS.repair)).text();
    const result = exampleRepairResult(asOf);
    const check = result.findings.find((finding) => finding.code === "line_does_not_multiply");
    expect(check).toBeDefined();
    if (check) {
      expect(html).toContain(findingWords(check).title);
      expect(html).toContain(findingWords(check).sentence.replaceAll('"', "&quot;"));
    }
    expect(html).toContain("kt-doc__mark kt-doc__mark--check");
    expect(html).toContain("$253.75");
    expect(html).toContain("$670.25");
    // The document carries the height class its stickiness is decided by.
    expect(html).toContain('class="kt-doc kt-res__doc kt-res__doc--fits-1000"');
  });

  it("refuse a form from another site, as every page path does", async () => {
    const h = harness(database, { settings: { CHECK: "stand-in" } });
    const response = await h.ambaron.http.request(EXAMPLE_PATHS.car_quote, {
      method: "POST",
      headers: {
        "sec-fetch-site": "cross-site",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "",
    });
    expect(response.status).toBe(403);
    expect(await rowCounts()).toEqual([0, 0, 0, 0]);
  });
});

describe("the document's height class", () => {
  it("gives a short document a small height, and a long one none, so it is never stuck", () => {
    expect(documentFitClass(markedResult(exampleResult(asOf)).document)).toBe(
      "kt-res__doc--fits-500",
    );
    expect(documentFitClass(markedResult(exampleRepairResult(asOf)).document)).toBe(
      "kt-res__doc--fits-1000",
    );
    const long = markedResult(exampleRepairResult(asOf)).document;
    const many = {
      ...long,
      sections: [...long.sections, ...long.sections, ...long.sections],
    };
    expect(documentFitClass(many)).toBe(null);
  });
});
