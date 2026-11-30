// The website's public pages and its files: the home page, the pricing page and /assets/. Every
// page is built here once, when the server starts, so a page that names a file or a part the site
// does not have stops the start instead of serving a dead link. The private pages (signing up,
// signing in, the account) are in src/http/account.ts.

import type { Hono } from "hono";
import { refusedPage } from "../account/pages.js";
import { ASSET_CACHE_CONTROL, ASSET_NOT_FOUND, assetNamed, siteAssets } from "../site/assets.js";
import { homePage } from "../site/home.js";
import { registerPagePath } from "../site/policy.js";
import { pricingPage } from "../site/pricing.js";

export interface SiteHttpDeps {
  /** Where the pages are served, which a posted form's Origin is compared with. */
  baseUrl: string;
}

/** Adds the public pages and the site's files to the app. */
export function registerSite(app: Hono, deps: SiteHttpDeps): void {
  siteAssets();
  const home = homePage();
  const pricing = pricingPage();
  const policy = { baseUrl: deps.baseUrl, refused: refusedPage };

  registerPagePath(app, "/", "public", policy);
  registerPagePath(app, "/pricing", "public", policy);

  app.get("/", (c) => c.html(home));
  app.get("/pricing", (c) => c.html(pricing));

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
