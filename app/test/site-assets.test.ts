// The website's files (src/site/assets.ts) and the reader of its parts (src/site/parts.ts): what is
// served and how, what is refused, and that every file the pages name is in the repository, beside
// the build and outside what a deploy removes.

import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { registerSite } from "../src/http/site.js";
import {
  ASSET_NOT_FOUND,
  addressStylesheet,
  assetNamed,
  assetPath,
  SITE_FOLDER,
  SiteFileError,
  siteAssets,
} from "../src/site/assets.js";
import { homePage } from "../src/site/home.js";
import { sitePage } from "../src/site/layout.js";
import { checkPart, fillPart } from "../src/site/parts.js";
import { pricingPage } from "../src/site/pricing.js";

const APP = fileURLToPath(new URL("../", import.meta.url));

function app(): Hono {
  const served = new Hono();
  registerSite(served, { baseUrl: "https://ambaron.test" });
  return served;
}

describe("the site's files", () => {
  it("are served at an address with a hash of their bytes, kept for a year", async () => {
    const address = assetPath("css/base.css");
    expect(address).toMatch(/^\/assets\/base\.[0-9a-f]{10}\.css$/);
    const response = await app().request(address);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("answers an address it does not serve, or one that tries to leave the folder, with 404", async () => {
    const served = app();
    for (const path of [
      "/assets/base.0000000000.css",
      "/assets/nothing.css",
      "/assets/..%2f..%2fpackage.json",
      "/assets/..%2fparts%2fshared%2fnav.html",
      "/assets/%2e%2e%2f%2e%2e%2fpackage.json",
      "/assets/",
    ]) {
      const response = await served.request(path);
      expect(response.status, path).toBe(404);
      if (path !== "/assets/") {
        expect(await response.text(), path).toBe(ASSET_NOT_FOUND);
      }
    }
    expect(assetNamed("../../package.json")).toBeUndefined();
  });

  it("serve the card page's script as a script, and the layout gives scripts to a card page alone", async () => {
    const address = assetPath("js/card.js");
    expect(address).toMatch(/^\/assets\/card\.[0-9a-f]{10}\.js$/);
    const response = await app().request(address);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    for (const kind of ["public", "private"] as const) {
      expect(() => sitePage({ title: "x", kind, body: "", scripts: ["js/card.js"] })).toThrow(
        /only a card page/,
      );
    }
    expect(() =>
      sitePage({ title: "x", kind: "card", body: "", scripts: ["js/nothing.js"] }),
    ).toThrow(SiteFileError);
  });

  it("serves each painted ground as AVIF with a JPEG behind it, chosen by the stylesheet alone", async () => {
    const served = app();
    const css = await (await served.request(assetPath("css/signin.css"))).text();
    const address = (file: string) => `url("${assetPath(file)}")`;
    for (const name of ["up", "in", "code", "asked", "step"]) {
      const jpeg = address(`img/dawn-${name}.jpg`);
      const small = address(`img/dawn-${name}.avif`);
      const large = address(`img/dawn-${name}-l.avif`);
      // a plain rule first, for a browser that reads no image-set(), then a rule with the set
      const selector = `.kt-signin__side--dawn-${name} .kt-signin__sky {`;
      const rules = css
        .split(selector)
        .slice(1)
        .map((rest) => rest.slice(0, rest.indexOf("}")).replace(/\s+/g, " ").trim());
      expect(rules[0], name).toBe(`background-image: ${jpeg};`);
      expect(rules[1], name).toContain(
        `background-image: image-set( ${small} type("image/avif") 1x, ${large} type("image/avif") 1.5x, ${jpeg} type("image/jpeg") 1x );`,
      );
      for (const [file, type] of [
        [`img/dawn-${name}.jpg`, "image/jpeg"],
        [`img/dawn-${name}.avif`, "image/avif"],
        [`img/dawn-${name}-l.avif`, "image/avif"],
      ] as const) {
        const response = await served.request(assetPath(file));
        expect(response.status, file).toBe(200);
        expect(response.headers.get("content-type"), file).toBe(type);
        expect(response.headers.get("x-content-type-options"), file).toBe("nosniff");
      }
      // what a panel shows on an ordinary screen: about a third of the 200 KB a ground was as made
      expect(siteAssets().get(`img/dawn-${name}.avif`)?.body.byteLength, name).toBeLessThan(70_000);
    }
    // from 1680 wide a panel is wider than the small cut: the painting's own pixels, at any density
    const wide = css.slice(css.indexOf("@media (min-width: 1680px)"));
    for (const name of ["up", "in", "code", "asked", "step"]) {
      const rule = wide.split(`.kt-signin__side--dawn-${name} .kt-signin__sky {`)[1] ?? "";
      expect(rule.slice(0, rule.indexOf("}")).replace(/\s+/g, " ").trim(), name).toBe(
        `background-image: image-set( ${address(`img/dawn-${name}-l.avif`)} type("image/avif") 1x, ${address(`img/dawn-${name}.jpg`)} type("image/jpeg") 1x );`,
      );
    }
    // the ground behind a notice: one size, the same two formats in the same order of rules
    const notice = css
      .split(".kt-signin__ground .kt-signin__sky {")
      .slice(1)
      .map((rest) => rest.slice(0, rest.indexOf("}")).replace(/\s+/g, " ").trim());
    expect(notice[0]).toBe(`background-image: ${address("img/dawn-notice.jpg")};`);
    expect(notice[1]).toBe(
      `background-image: image-set( ${address("img/dawn-notice.avif")} type("image/avif"), ${address("img/dawn-notice.jpg")} type("image/jpeg") );`,
    );
    for (const [file, type] of [
      ["img/dawn-notice.jpg", "image/jpeg"],
      ["img/dawn-notice.avif", "image/avif"],
    ] as const) {
      const response = await served.request(assetPath(file));
      expect(response.status, file).toBe(200);
      expect(response.headers.get("content-type"), file).toBe(type);
    }
    // five panels and the notice's ground: six cuts, and none of the grounds they replace
    const cuts = [...siteAssets().keys()].filter((file) => /^img\/dawn-[a-z]+\.avif$/.test(file));
    expect(cuts.sort()).toEqual(
      ["asked", "code", "in", "notice", "step", "up"].map((name) => `img/dawn-${name}.avif`),
    );
    expect([...siteAssets().keys()].filter((file) => /^img\/d-\d/.test(file))).toEqual([]);
  });

  it("throws for a file a page names that does not exist", () => {
    expect(() => assetPath("css/nothing.css")).toThrow(SiteFileError);
    expect(() => assetPath("../package.json")).toThrow(SiteFileError);
    expect(() =>
      sitePage({ title: "x", kind: "public", body: "", styles: ["css/nothing.css"] }),
    ).toThrow(SiteFileError);
  });

  it("serves the fonts from the app, with each url() in a sheet rewritten to its address", async () => {
    const css = await (await app().request(assetPath("css/fonts.css"))).text();
    const urls = [...css.matchAll(/url\("([^"]+)"\)/g)].map((m) => String(m[1]));
    expect(urls).toHaveLength(5);
    for (const url of urls) {
      expect(url).toMatch(/^\/assets\/[a-z0-9-]+\.[0-9a-f]{10}\.woff2$/);
    }
    expect(css).toContain("font-display: swap");
    // A url() to anything the site does not serve stops the start.
    for (const bad of [
      'a { background: url("data:image/svg+xml;utf8,<svg/>") }',
      'a { background: url("https://fonts.gstatic.com/x.woff2") }',
      'a { background: url("/assets/x.woff2") }',
      'a { background: url("../fonts/missing.woff2") }',
    ]) {
      expect(() => addressStylesheet("css/x.css", bad), bad).toThrow(SiteFileError);
    }
    // CSS reads url( in any case, and so does the loader: a capital URL( is held to the same rule,
    // and a good one is rewritten like any other.
    for (const bad of [
      'a { background: URL("https://fonts.gstatic.com/x.woff2") }',
      'a { background: Url("../fonts/missing.woff2") }',
      "a { background: URL(data:image/png;base64,AAAA) }",
    ]) {
      expect(() => addressStylesheet("css/x.css", bad), bad).toThrow(SiteFileError);
    }
    const good = addressStylesheet("css/x.css", 'a { background: URL("../img/grain.svg") }');
    expect(good).toMatch(/^a \{ background: url\("\/assets\/grain\.[0-9a-f]{10}\.svg"\) \}$/);
    // An @import names a sheet without url(): any one stops the start, whatever it names.
    for (const bad of [
      '@import "https://fonts.googleapis.com/css2?family=Inter";',
      "@import url(../css/base.css);",
      '@IMPORT "base.css";',
    ]) {
      expect(() => addressStylesheet("css/x.css", bad), bad).toThrow(SiteFileError);
    }
    // A comment that mentions url() is not read as one.
    expect(addressStylesheet("css/x.css", "/* url() */ a { color: red }")).not.toContain("url(");
  });

  it("names no other host in any stylesheet", () => {
    for (const asset of siteAssets().values()) {
      if (asset.file.endsWith(".css")) {
        const text = new TextDecoder().decode(asset.body);
        expect(text, asset.file).not.toMatch(/(?:https?:)?\/\/[a-z0-9]/i);
        expect(text, asset.file).not.toMatch(/@import/);
      }
    }
  });

  it("are found from the module, so the built server finds the same folder", () => {
    expect(posix.normalize(SITE_FOLDER.replaceAll("\\", "/"))).toBe(
      posix.normalize(join(APP, "site/").replaceAll("\\", "/")),
    );
    // dist/site/assets.js is as far below app/ as src/site/assets.ts is.
    const fromDist = fileURLToPath(
      new URL("../../site/", pathToFileURL(join(APP, "dist", "site", "assets.js"))),
    );
    expect(fromDist.replaceAll("\\", "/")).toBe(join(APP, "site/").replaceAll("\\", "/"));
  });

  it("are all in the repository: none is ignored by git", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else files.push(relative(APP, path).replaceAll("\\", "/"));
      }
    };
    walk(SITE_FOLDER);
    expect(files.length).toBeGreaterThan(20);
    for (const file of [
      "site/css/fonts.css",
      "site/css/signin.css",
      "site/js/site.js",
      "site/js/card.js",
      "site/img/p-01.jpg",
      "site/parts/shared/nav.html",
      "site/fonts/inter-OFL.txt",
    ]) {
      expect(files).toContain(file);
    }
    // git check-ignore lists the paths it ignores and exits 1 when it ignores none.
    let ignored = "";
    try {
      ignored = execFileSync("git", ["check-ignore", "--", ...files], {
        cwd: APP,
        encoding: "utf8",
      });
    } catch (error) {
      const status = (error as { status?: number }).status;
      expect(status).toBe(1);
    }
    expect(ignored).toBe("");
  });
});

describe("the parts", () => {
  it("are filled for the page they are on", () => {
    const nav = fillPart("shared/nav.html", { page: "pricing", closing: true, signedIn: false });
    expect(nav).toContain('<a class="kt-nav__top" href="/pricing" aria-current="page">Pricing</a>');
    expect(nav).toContain('<a class="kt-nav__go" href="/#what"><b>How it works</b>');
    expect(nav).toContain('<a class="kt-nav__go" href="/pricing" aria-current="page"><b>Plans</b>');
    expect(nav).toContain('<a class="btn btn--sm" href="/signup">Get started</a>');
    expect(nav).not.toContain("Account");
    const signedIn = fillPart("shared/nav.html", {
      page: "account",
      closing: false,
      signedIn: true,
    });
    expect(signedIn).toContain('href="/account" aria-current="page">Account</a>');
    expect(signedIn).not.toContain("Log in");
    // "Get started" is the sign-up page from every page, and never an anchor on the home page:
    // from the sign-in page that landed a visitor halfway down the home page (3 December 2026).
    for (const context of [
      { page: "home", closing: true, signedIn: false },
      { page: "signin", closing: false, signedIn: false },
      { closing: false, signedIn: false },
    ] as const) {
      for (const part of ["shared/nav.html", "shared/foot.html"]) {
        const filled = fillPart(part, context);
        expect(filled).toContain('href="/signup">Get started</a>');
        expect(filled).not.toMatch(/href="[^"]*#(?:start|close)"/);
        expect(filled).not.toMatch(/@@|<!--@/);
      }
    }
    const onSignUp = fillPart("shared/nav.html", {
      page: "signup",
      closing: false,
      signedIn: false,
    });
    expect(onSignUp).toContain(
      '<a class="btn btn--sm" href="/signup" aria-current="page">Get started</a>',
    );
  });

  it("refuse, by the part's name, a token, a flag or a block they cannot read", () => {
    for (const bad of [
      "@@img:nothing@@",
      "@@href:nowhere@@",
      "@@p-01@@",
      "<!--@if nobody-->x<!--@end-->",
      "<!--@if pricing-->x",
      "@@href:home#Bad Anchor@@",
    ]) {
      expect(() => checkPart("test/part.html", bad), bad).toThrow(/test\/part\.html/);
    }
    expect(() => checkPart("test/part.html", '<img src="@@img:p-01@@">')).not.toThrow();
  });

  it("build both public pages, with every token filled", () => {
    for (const html of [homePage(), pricingPage()]) {
      expect(html).not.toMatch(/@@|<!--@|biome-ignore/);
    }
  });
});
