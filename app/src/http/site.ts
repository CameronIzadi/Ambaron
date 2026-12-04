// The website's public pages and its files: the home page, the pricing page and /assets/. Every
// page is built here once, when the server starts, so a page that names a file or a part the site
// does not have stops the start instead of serving a dead link. The private pages (signing up,
// signing in, the account) are in src/http/account.ts.

import type { Hono } from "hono";
import { refusedPage } from "../account/pages.js";
import { ASSET_CACHE_CONTROL, ASSET_NOT_FOUND, assetNamed, siteAssets } from "../site/assets.js";
import { calculatorAnswer, calculatorPage } from "../site/calculator.js";
import { homePage } from "../site/home.js";
import { policyPages } from "../site/policies.js";
import { PRIVATE_CSP, registerPagePath } from "../site/policy.js";
import { pricingPage } from "../site/pricing.js";
import { defaultSiteSettings, type SiteSettings } from "../site/settings.js";

export interface SiteHttpDeps {
  /** Where the pages are served, which a posted form's Origin is compared with. */
  baseUrl: string;
  /** The app's clock, for the calculator's estimate. Defaults to the system's. */
  now?: (() => Date) | undefined;
  /**
   * The settings the server runs with, which the pricing and policy pages state. Left out (a test
   * that builds the website by hand), the pages state the loader's defaults.
   */
  settings?: SiteSettings | undefined;
}

/** Adds the public pages and the site's files to the app. */
export function registerSite(app: Hono, deps: SiteHttpDeps): void {
  siteAssets();
  const settings = deps.settings ?? defaultSiteSettings();
  const home = homePage(settings);
  const pricing = pricingPage(settings);
  const policy = { baseUrl: deps.baseUrl, refused: refusedPage };

  registerPagePath(app, "/", "public", policy);
  registerPagePath(app, "/pricing", "public", policy);

  app.get("/", (c) => c.html(home));
  app.get("/pricing", (c) => c.html(pricing));

  // The privacy policy and the terms (docs/policies.md): public pages, drafts sent with noindex.
  for (const page of policyPages(settings)) {
    registerPagePath(app, page.path, "public", policy);
    app.get(page.path, (c) => c.html(page.html, 200, page.headers));
  }

  // The out-the-door calculator (docs/site.md). Its GET is a public page, built for each request so
  // that the example's estimate on it is the clock's own; the answer to its form holds what a
  // visitor typed, so every answer to a POST, a refusal and an error among them, leaves with the
  // private class's headers. This runs around the path's own policy, which is public: it rewrites
  // the two headers on the finished answer.
  const now = deps.now ?? (() => new Date());
  // Built once here too, and thrown away: a file the page names that does not exist stops the
  // start, as it does for every page built at start, and never fails a visitor's request.
  calculatorPage(now());
  app.use("/calculator", async (c, next) => {
    await next();
    if (c.req.method === "POST") {
      c.res.headers.set("Content-Security-Policy", PRIVATE_CSP);
      c.res.headers.set("Cache-Control", "no-store");
    }
  });
  registerPagePath(app, "/calculator", "public", {
    ...policy,
    refused: () => refusedPage("/calculator"),
  });
  app.get("/calculator", (c) => c.html(calculatorPage(now())));
  app.post("/calculator", async (c) => {
    // What was typed is read here and written only into the answer, escaped: never logged.
    const fields = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const answer = calculatorAnswer(fields, now());
    return c.html(answer.html, answer.status);
  });

  // The name is looked up in the map made at start, and nothing else: no path from a request
  // reaches the file system.
  app.get("/assets/:name", (c) => {
    c.header("X-Content-Type-Options", "nosniff");
    const asset = assetNamed(c.req.param("name"));
    if (asset === undefined) {
      return c.text(ASSET_NOT_FOUND, 404);
    }
    c.header("Content-Type", asset.type);
    c.header("Cache-Control", ASSET_CACHE_CONTROL);
    return c.body(asset.body as Uint8Array<ArrayBuffer>);
  });
}
