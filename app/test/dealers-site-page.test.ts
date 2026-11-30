// What the reader of dealers' sites takes from one page's HTML (src/dealers/site-page.ts): the
// bounds on the work, what counts as seen, which tokens are addresses, the staff entry an address
// stands in, and the forms. Pages are strings written here, with invented names on .example.

import { describe, expect, it } from "vitest";
import { SITE_REASONS } from "../src/dealers/site.js";
import { PAGE_BOUNDS, readPage, wholeMailbox } from "../src/dealers/site-page.js";

const page = (body: string, head = "") =>
  `<!doctype html><html><head><title>Northside Motors</title>${head}</head><body>${body}</body></html>`;
const addressesOf = (body: string) => readPage(page(body)).addresses.map((seen) => seen.address);

describe("the work one page is given", () => {
  it("reads a page nested deeper than the bound as unreadable, without recursing", () => {
    const depth = 100_000;
    const read = readPage(
      `${"<div>".repeat(depth)}sales@northside-motors.example${"</div>".repeat(depth)}`,
    );
    expect(read.unreadable).toBe(SITE_REASONS.tooComplex);
    expect(read.addresses).toEqual([]);
    // Stopped while parsing, at the bound: the parser's own stack never grew past it.
    expect(read.work.parsed).toBe(PAGE_BOUNDS.depth + 1);
    expect(read.work.nodes).toBe(0);
  });

  it("reads within bounds a page nested just under the bound", () => {
    const depth = PAGE_BOUNDS.depth - 3;
    const read = readPage(
      page(
        `${"<div>".repeat(depth)}<p>Sales: sales@northside-motors.example</p>${"</div>".repeat(depth)}`,
      ),
    );
    expect(read.unreadable).toBeNull();
    expect(read.addresses.map((seen) => seen.address)).toEqual(["sales@northside-motors.example"]);
  });

  it("tests no token of an enormous address-like run with no @, in one pass", () => {
    const run = "a.b-c_d".repeat(120_000);
    const read = readPage(page(`<p>${run}</p><p>${run}@</p>`));
    expect(read.unreadable).toBeNull();
    expect(read.addresses).toEqual([]);
    // The run with an "@" is far longer than an address, so it is not tested either.
    expect(read.work.tokens).toBe(0);
    expect(read.work.characters).toBeLessThanOrEqual(PAGE_BOUNDS.text);
  });

  it("stops at the bound on elements for a page of a hundred thousand mailto links", () => {
    const links = Array.from(
      { length: 100_000 },
      (_, at) => `<a href="mailto:p${at}@northside-motors.example">p${at}</a>`,
    ).join("");
    const read = readPage(page(links));
    expect(read.unreadable).toBe(SITE_REASONS.tooComplex);
    expect(read.work.parsed).toBe(PAGE_BOUNDS.nodes + 1);
    expect(read.work.tokens).toBe(0);
  });

  it("stops at the bound on text gathered, and reads no attribute past its bound", () => {
    const read = readPage(page(`<p>${"x ".repeat(PAGE_BOUNDS.text)}</p>`));
    expect(read.unreadable).toBe(SITE_REASONS.tooComplex);
    const attributes = Array.from({ length: 500 }, (_, at) => `data-a${at}="x"`).join(" ");
    const many = readPage(page(`<p ${attributes}>Sales: sales@northside-motors.example</p>`));
    expect(many.unreadable).toBeNull();
    expect(many.work.attributes).toBeLessThanOrEqual(PAGE_BOUNDS.attributesPerElement + 10);
  });

  it("keeps facts, never the page's tree", () => {
    const read = readPage(page(`<p>Sales: sales@northside-motors.example</p>`));
    expect(JSON.stringify(read)).not.toContain("<p>");
    expect(Object.keys(read).sort()).toEqual(
      [
        "addresses",
        "base",
        "formScriptMarks",
        "forms",
        "hiddenAddressSeen",
        "isChallenge",
        "links",
        "siteMaker",
        "title",
        "unreadable",
        "work",
      ].sort(),
    );
  });
});

describe("what a visitor sees", () => {
  it("takes no address from a hidden place, and says one was seen", () => {
    for (const body of [
      `<template><p>sales@northside-motors.example</p></template>`,
      `<noscript>sales@northside-motors.example</noscript>`,
      `<p style="opacity:0">sales@northside-motors.example</p>`,
      `<p style="opacity: 0.0">sales@northside-motors.example</p>`,
      `<p style="width:0;overflow:hidden">sales@northside-motors.example</p>`,
      `<p style="height: 0px">sales@northside-motors.example</p>`,
      `<p style="font-size:0">sales@northside-motors.example</p>`,
      `<p style="clip: rect(0 0 0 0); position: absolute">sales@northside-motors.example</p>`,
      `<p style="clip-path: inset(50%)">sales@northside-motors.example</p>`,
      `<p style="text-indent:-9999px">sales@northside-motors.example</p>`,
      `<p style="position:absolute; left:-10000px">sales@northside-motors.example</p>`,
      `<p style="position: fixed; top: -500px">sales@northside-motors.example</p>`,
      `<p style="visibility: collapse">sales@northside-motors.example</p>`,
      `<p style="DISPLAY: NONE !important">sales@northside-motors.example</p>`,
      ...[
        "sr-only",
        "visually-hidden",
        "screen-reader-text",
        "hidden",
        "d-none",
        "hide",
        "invisible",
      ].map((name) => `<div class="contact ${name}"><p>sales@northside-motors.example</p></div>`),
      `<select><option>sales@northside-motors.example</option></select>`,
      `<textarea>sales@northside-motors.example</textarea>`,
      `<iframe>sales@northside-motors.example</iframe>`,
      `<a href="https://northside-motors.example/?to=sales@northside-motors.example">Write</a>`,
      `<img alt="sales@northside-motors.example">`,
    ]) {
      const read = readPage(page(body));
      expect(read.addresses, body).toEqual([]);
      expect(read.hiddenAddressSeen, body).toBe(true);
    }
  });

  it("reads an address in plain visible text, with harmless styles and classes", () => {
    for (const body of [
      `<p style="opacity:1; width:100px">Sales: sales@northside-motors.example</p>`,
      `<p class="hidden-xs text-hide-not">Sales: sales@northside-motors.example</p>`,
      `<p style="text-indent: 2em; position: relative; left: -2px">Sales: sales@northside-motors.example</p>`,
    ]) {
      expect(addressesOf(body), body).toEqual(["sales@northside-motors.example"]);
    }
  });

  it("joins the words of adjacent inline elements before looking for an address", () => {
    expect(
      addressesOf(`<p>Sales: <span>sales</span><span>@</span><b>northside-motors</b>.example</p>`),
    ).toEqual(["sales@northside-motors.example"]);
    // Blocks are not joined: an address split across two paragraphs is no address.
    expect(addressesOf(`<p>sales@northside-</p><p>motors.example</p>`)).toEqual([]);
  });
});

describe("whole addresses only", () => {
  it("takes a token only when the whole of it is one address", () => {
    expect(addressesOf(`<p>Write to foo!sales@northside-motors.example</p>`)).toEqual([]);
    expect(addressesOf(`<p>x+sales@northside-motors.example, today.</p>`)).toEqual([
      "x+sales@northside-motors.example",
    ]);
    expect(addressesOf(`<p>(sales@northside-motors.example).</p>`)).toEqual([
      "sales@northside-motors.example",
    ]);
    expect(addressesOf(`<p>Sales:sales@northside-motors.example</p>`)).toEqual([
      "sales@northside-motors.example",
    ]);
    for (const token of [
      "sales@nörthside-motors.example",
      "sales@northside-motors.xn--p1ai",
      "sales@northside@motors.example",
      "sälès@northside-motors.example",
      "sales@northside-motors",
      ".sales@northside-motors.example",
      "sales.@northside-motors.example",
      "sa..les@northside-motors.example",
    ]) {
      expect(addressesOf(`<p>${token}</p>`), token).toEqual([]);
      expect(wholeMailbox(token), token).toBeUndefined();
    }
  });

  it("takes a mailto link only with exactly one recipient and no other in its query", () => {
    expect(
      addressesOf(`<a href="mailto:Sales@Northside-Motors.example?subject=Hello">Write</a>`),
    ).toEqual(["sales@northside-motors.example"]);
    for (const href of [
      "mailto:sales@northside-motors.example?cc=boss@northside-motors.example",
      "mailto:sales@northside-motors.example?BCC=boss@northside-motors.example",
      "mailto:sales@northside-motors.example?to=boss@northside-motors.example",
      "mailto:sales@northside-motors.example,boss@northside-motors.example",
      "mailto:Sales%20Desk%20%3Csales@northside-motors.example%3E",
      "mailto:?to=sales@northside-motors.example",
    ]) {
      const read = readPage(page(`<a href="${href}">Write to us</a>`));
      expect(read.addresses, href).toEqual([]);
      expect(read.hiddenAddressSeen, href).toBe(true);
    }
    // An address only in a mailto's body is seen there, not taken.
    const body = readPage(
      page(
        `<a href="mailto:sales@northside-motors.example?body=or%20write%20to%20jo@northside-motors.example">Sales</a>`,
      ),
    );
    expect(body.addresses.map((seen) => seen.address)).toEqual(["sales@northside-motors.example"]);
    expect(body.hiddenAddressSeen).toBe(true);
  });
});

describe("the staff entry an address stands in", () => {
  const card = (title: string, address?: string) =>
    `<div class="card"><h3>Person</h3><p>${title}</p>${address ? `<a href="mailto:${address}">Email</a>` : ""}</div>`;

  it("is the nearest item of a repeated structure, holding just its one address and one title", () => {
    const read = readPage(
      page(
        `<section>${card("Sales Consultant", "a@northside-motors.example")}${card("Internet Sales Manager", "b@northside-motors.example")}</section>`,
      ),
    );
    expect(read.addresses.map((seen) => [seen.address, seen.staffTitle])).toEqual([
      ["a@northside-motors.example", null],
      ["b@northside-motors.example", "Internet Sales Manager"],
    ]);
  });

  it("is never an ancestor holding another person's entry", () => {
    // The manager's card has no address; the consultant's address must not take the title.
    const read = readPage(
      page(
        `<ul><li>${card("Internet Sales Manager")}</li><li>${card("Sales Consultant", "c@northside-motors.example")}</li></ul>`,
      ),
    );
    expect(read.addresses.map((seen) => seen.staffTitle)).toEqual([null]);
    const shared = readPage(
      page(
        `<div><p>Internet Sales Manager</p><p class="x">c@northside-motors.example</p><p class="x">Sales Consultant</p></div>`,
      ),
    );
    expect(shared.addresses.map((seen) => seen.staffTitle)).toEqual([null]);
  });

  it("takes no title from an entry holding two titles or two addresses", () => {
    const two = readPage(
      page(
        `<ol><li><p>Internet Sales Manager and Internet Director</p><a href="mailto:d@northside-motors.example">Email</a></li><li>Other</li></ol>`,
      ),
    );
    expect(two.addresses.map((seen) => seen.staffTitle)).toEqual([null]);
    const pair = readPage(
      page(
        `<ol><li><p>Internet Sales Manager</p><a href="mailto:d@northside-motors.example">d</a> <a href="mailto:e@northside-motors.example">e</a></li><li>Other</li></ol>`,
      ),
    );
    expect(pair.addresses.map((seen) => seen.staffTitle)).toEqual([null, null]);
  });

  it("writes the title in one of its fixed forms", () => {
    for (const [printed, title] of [
      ["INTERNET  SALES   MANAGER", "Internet Sales Manager"],
      ["internet sales director", "Internet Sales Director"],
      ["Internet Manager", "Internet Manager"],
      ["Our Internet Director", "Internet Director"],
    ]) {
      const read = readPage(
        page(
          `<ul><li><p>${printed}</p><a href="mailto:f@northside-motors.example">x</a></li></ul>`,
        ),
      );
      expect(read.addresses[0]?.staffTitle, printed).toBe(title);
    }
  });
});

describe("the label beside an address", () => {
  it("is a sales label only in its own fixed words", () => {
    const labelled = (prefix: string) =>
      readPage(page(`<p>${prefix} jo.pell@northside-motors.example</p>`)).addresses[0]?.salesLabel;
    expect(labelled("Sales:")).toBe(true);
    expect(labelled("Internet Sales -")).toBe(true);
    expect(labelled("Sales Department:")).toBe(true);
    expect(labelled("Contact Sales:")).toBe(true);
    expect(labelled("Sales Owner:")).toBe(false);
    expect(labelled("Service Sales:")).toBe(false);
    expect(labelled("Our sales team is at")).toBe(false);
  });

  it("names another department from its label, its link or the nearest heading above", () => {
    const department = (body: string) =>
      readPage(page(body)).addresses.map((seen) => seen.otherDepartment);
    expect(department(`<p>Service: sales@northside-motors.example</p>`)).toEqual([true]);
    expect(
      department(
        `<section><h2>Parts Department</h2><p>sales@northside-motors.example</p></section>`,
      ),
    ).toEqual([true]);
    expect(
      department(`<dl><dt>Collision Center</dt><dd>sales@northside-motors.example</dd></dl>`),
    ).toEqual([true]);
    expect(department(`<a href="mailto:sales@northside-motors.example">Body Shop</a>`)).toEqual([
      true,
    ]);
    // A heading names only what stands under it.
    expect(
      department(
        `<section><h2>Service</h2><p>x</p></section><section><h2>Sales</h2><p>sales@northside-motors.example</p></section>`,
      ),
    ).toEqual([false]);
  });
});

describe("the forms of a page", () => {
  const form = (inner: string, attributes = "") =>
    readPage(page(`<form ${attributes}>${inner}</form>`)).forms[0];

  it("reads a password field, a single search field and controls joined by their form attribute", () => {
    expect(
      form(
        `<input type="email" name="email"><input type="password" name="pw"><textarea name="m"></textarea>`,
      )?.hasPassword,
    ).toBe(true);
    expect(
      form(`<input name="q"><input type="email" name="email"><textarea name="m"></textarea>`)
        ?.searchMarked,
    ).toBe(true);
    expect(
      form(`<input name="first"><input name="q"><input type="email" name="email">`)?.searchMarked,
    ).toBe(false);
    const outside = readPage(
      page(
        `<form id="lead"><input type="email" name="email"></form><textarea form="lead" name="comments"></textarea><input form="lead" type="tel" name="phone" required>`,
      ),
    ).forms[0];
    expect(outside?.hasMessage).toBe(true);
    expect(outside?.fields.map((field) => [field.kind, field.required])).toEqual([
      ["email", false],
      ["message", false],
      ["phone", true],
    ]);
  });

  it("counts no disabled, read-only or hidden control, and none of them uses the budget", () => {
    const hidden = Array.from(
      { length: 60 },
      (_, at) => `<input type="hidden" name="h${at}">`,
    ).join("");
    const read = form(
      `${hidden}<input type="tel" name="phone" required disabled><input type="tel" name="cell" required readonly><div hidden><input type="tel" name="mobile" required></div><input type="email" name="email"><textarea name="m"></textarea>`,
    );
    expect(read?.fields.map((field) => field.kind)).toEqual(["email", "message"]);
    expect(read?.complete).toBe(true);
  });

  it("says a form with more fields than are read is incomplete", () => {
    const many = Array.from({ length: 45 }, (_, at) => `<input name="f${at}">`).join("");
    expect(
      form(`<input type="email" name="email"><textarea name="m"></textarea>${many}`)?.complete,
    ).toBe(false);
  });

  it("keeps a label only for a field of no known kind, cut short", () => {
    const read = form(
      `<label for="x">Which of our many fine stores across the whole of the state</label><select id="x" name="store" required><option>A</option></select><label for="e">Your email, please</label><input id="e" type="email">`,
    );
    expect(read?.fields).toEqual([
      { kind: "other", label: "Which of our many fine stores across the", required: true },
      { kind: "email", label: null, required: false },
    ]);
  });
});
