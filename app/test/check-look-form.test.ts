// The look of the free check's form (src/check/pages.ts, example.ts, view.ts): the page's own
// file field over the canvas, the example drawn by code from code's own findings, and the site
// script's part for the form, which reads no field and sends nothing (docs/site.md).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { exampleResult } from "../src/check/example.js";
import { CHECK_PAGE_WORDS, checkFormPage } from "../src/check/pages.js";
import { DROP_WORDS } from "../src/check/view.js";
import { findingWords } from "../src/check/wording.js";
import { SITE_FOLDER } from "../src/site/assets.js";

const asOf = new Date("2026-12-06T12:00:00.000Z");

describe("the form's look", () => {
  const html = checkFormPage(undefined, asOf);

  it("lays the page's own file field over the canvas, with the canvas's words and the hint", () => {
    const canvas = /<div class="kt-drop">([\s\S]*?)<\/div>\s*<div class="kt-up__eg/.exec(html)?.[1];
    expect(canvas).toBeDefined();
    expect(canvas).toContain(
      '<input class="kt-drop__input" id="check-pictures" name="pictures" type="file" multiple',
    );
    expect(canvas).toContain(DROP_WORDS.button);
    expect(canvas).toContain(DROP_WORDS.drop);
    expect(canvas).toContain(`id="check-pictures-hint">${CHECK_PAGE_WORDS.picturesHint}`);
    expect(canvas).toContain(DROP_WORDS.reading);
    expect(html).toContain(DROP_WORDS.dragging);
    expect(html).not.toMatch(/\sstyle=|<style|\son[a-z]+=/i);
  });

  it("shows the example's check as code finds it, and says its quotes are examples", () => {
    const example = exampleResult(asOf);
    const check = example.findings.find((finding) => finding.severity === "check");
    expect(check?.code).toBe("total_does_not_add_up");
    if (check) {
      const words = findingWords(check);
      expect(html).toContain(words.title);
      expect(html).toContain(words.sentence);
    }
    expect(html).toContain("$30,394.00");
    expect(html).toContain("illustrative examples");
    // The example's card is not a place on the page: it carries no id and no link.
    const example_ = /<ul class="kt-up__eg kt-up__eg--card"[\s\S]*?<\/ul>/.exec(html)?.[0] ?? "";
    expect(example_).not.toMatch(/\sid=|href=/);
  });

  it("keeps the refused form private: no script, and the sentence above the canvas", () => {
    const refused = checkFormPage("no_picture", asOf);
    expect(refused).not.toContain("<script");
    expect(refused).toContain('role="alert"');
  });
});

describe("the site script's part for the form", () => {
  const script = readFileSync(`${SITE_FOLDER}js/site.js`, "utf8");
  const part = script.slice(script.indexOf("/* The free check's form"));

  it("touches no file, submits nothing itself and only sets classes", () => {
    expect(part.length).toBeGreaterThan(0);
    expect(part).not.toMatch(/\.files\b|\.value\b|requestSubmit|\.submit\(|dataTransfer\.files/);
    expect(part).not.toMatch(/\.style\b|setAttribute/);
  });
});
