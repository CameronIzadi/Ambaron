// The pricing page's Personal | Business tabs and the Business panel (src/site/pricing.ts,
// site/parts/pricing/10-pricing.html, site/css/pricing.css, the tabs' block of site/js/site.js).
// The page is built with no server: the tabs are the WAI-ARIA pattern in the markup, both panels are
// in it with no hidden attribute, every figure comes from the settings, and "Contact us" writes to
// SUPPORT_EMAIL.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { siteAssets } from "../src/site/assets.js";
import {
  billedLine,
  carsRange,
  monthOfQuarter,
  pricingFlags,
  pricingPage,
  yearSavingPercent,
} from "../src/site/pricing.js";
import { defaultSiteSettings, type SiteSettings } from "../src/site/settings.js";

const SCRIPT = readFileSync(new URL("../site/js/site.js", import.meta.url), "utf8");
const CSS = new TextDecoder().decode(siteAssets().get("css/pricing.css")?.body);

/** The page's main part, with the bar and the footer left out. */
function mainOf(html: string): string {
  return html.slice(html.indexOf("<main"), html.indexOf("</main>"));
}

/** The visible words, one space apart. */
function words(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ");
}

/**
 * One panel's markup, from its opening tag to the next panel, or for the last panel to the end of its
 * one section (the closing's email field follows it, outside both panels).
 */
function panel(html: string, id: "personal" | "business"): string {
  const start = html.indexOf(`<div class="kt-pricing__panel`, html.indexOf(`id="${id}"`) - 60);
  const next = html.indexOf(`<div class="kt-pricing__panel`, start + 10);
  return html.slice(start, next < 0 ? html.indexOf("</section>", start) : next);
}

const WITH_SUPPORT: SiteSettings = {
  ...defaultSiteSettings(),
  SUPPORT_EMAIL: "help@example.org",
};

describe("the tabs", () => {
  it("are a tablist of two tabs, Personal first and selected, each naming the panel it controls", () => {
    const html = pricingPage();
    expect(html).toContain(
      '<div class="kt-pricing__tabs" role="tablist" aria-label="Plans for">\n' +
        '          <button class="kt-pricing__tab" type="button" role="tab" id="tab-personal" aria-selected="true" aria-controls="personal" tabindex="0">Personal</button>\n' +
        '          <button class="kt-pricing__tab" type="button" role="tab" id="tab-business" aria-selected="false" aria-controls="business" tabindex="-1">Business</button>\n' +
        "        </div>",
    );
    expect(html).toContain(
      '<div class="kt-pricing__panel is-open" id="personal" role="tabpanel" aria-labelledby="tab-personal">',
    );
    expect(html).toContain(
      '<div class="kt-pricing__panel" id="business" role="tabpanel" aria-labelledby="tab-business">',
    );
    // The tabs come before both panels, and Personal before Business.
    const at = (text: string) => html.indexOf(text);
    expect(at('role="tablist"')).toBeLessThan(at('id="personal"'));
    expect(at('id="personal"')).toBeLessThan(at('id="business"'));
  });

  it("send both panels with no hidden attribute, so a browser with no script shows both, in order", () => {
    const html = pricingPage();
    expect(html).not.toMatch(/\shidden[\s>=]/);
    const personal = panel(html, "personal");
    const business = panel(html, "business");
    for (const id of ["plan-free", "plan-small", "plan-household", "pass-label", "compare-h"]) {
      expect(personal, id).toContain(`id="${id}"`);
      expect(business, id).not.toContain(`id="${id}"`);
    }
    for (const id of ["plan-fleet", "plan-enterprise"]) {
      expect(business, id).toContain(`id="${id}"`);
    }
    // Each panel's own heading, which only a page with no script shows.
    expect(personal).toContain('<h2 class="h2 kt-pricing__panel-h" id="personal-h">');
    expect(business).toContain('<h2 class="h2 kt-pricing__panel-h" id="business-h">');
  });

  it("are drawn only with script, which hides the panel not open; with none both headings show", () => {
    const enabled = /@media \(scripting: enabled\) \{([\s\S]*?)\n\}/.exec(CSS)?.[1] ?? "";
    expect(enabled).toMatch(/\.kt-pricing__switch \{\s*display: flex;/);
    expect(enabled).toMatch(/\.kt-pricing__panel:not\(\.is-open\) \{\s*display: none;/);
    const none = /@media \(scripting: none\) \{([\s\S]*?)\n\}/.exec(CSS)?.[1] ?? "";
    expect(none).toMatch(/\.kt-pricing__panel-h \{\s*display: block;/);
    expect(CSS).toMatch(/^\.kt-pricing__switch \{\s*display: none;\s*\}/m);
    expect(CSS).toMatch(/^\.kt-pricing__panel-h \{\s*display: none;\s*\}/m);
  });

  it("are run by the site's one script as WAI-ARIA tabs: arrow keys, Home and End, the address", () => {
    const block = SCRIPT.slice(SCRIPT.indexOf("The pricing page's Personal | Business tabs"));
    expect(block).toContain('querySelector(".kt-pricing__tabs")');
    for (const key of ['"ArrowRight"', '"ArrowLeft"', '"Home"', '"End"']) {
      expect(block, key).toContain(key);
    }
    expect(block).toContain('tab.setAttribute("aria-selected", on ? "true" : "false")');
    expect(block).toContain("tab.tabIndex = on ? 0 : -1");
    expect(block).toContain("history.replaceState(");
    expect(block).toContain('window.addEventListener("hashchange"');
    // Never a new history entry, never a style attribute.
    expect(block).not.toContain("pushState");
    expect(block).not.toMatch(/setAttribute\(\s*["']style/);
  });
});

describe("the Business panel", () => {
  it("states the fleet plan's price per vehicle and its range, and Enterprise past the largest fleet", () => {
    const text = words(panel(pricingPage(WITH_SUPPORT), "business"));
    expect(text).toContain(
      "Business For fleets of 5–40 vehicles $20 /vehicle/month 5-vehicle minimum Contact us",
    );
    expect(text).toContain("Up to 40 vehicles");
    expect(text).toContain("Enterprise More than 40 vehicles Let's talk Contact us");
  });

  it("offers Contact us to the support address on both cards while the fleet plan is not sold", () => {
    const html = pricingPage(WITH_SUPPORT);
    expect(pricingFlags(WITH_SUPPORT)).toMatchObject({
      "fleet-sales": false,
      "fleet-contact": true,
      contact: true,
    });
    expect(html).toContain(
      '<a class="btn btn--lg btn--block" href="mailto:help@example.org?subject=Ambaron%20Business">Contact us</a>',
    );
    expect(html).toContain(
      '<a class="btn btn--line btn--lg btn--block" href="mailto:help@example.org?subject=Ambaron%20Enterprise">Contact us</a>',
    );
    // No "Get started" on the fleet card, and nothing says why.
    const business = panel(html, "business");
    expect(business).not.toContain("/signup");
    expect(words(business)).not.toMatch(
      /not on sale|on sale yet|coming|would|once the|as planned/i,
    );
  });

  it("draws no button and no Let's talk on either card with no support address", () => {
    const business = panel(pricingPage(), "business");
    expect(business).not.toMatch(/mailto:|Contact us|Let's talk|\/signup/);
    expect(business).toContain('<div class="kt-pricing__act"></div>');
  });
});

describe("the page's words", () => {
  it("carry no hedge, on either panel, whatever the sale switches say", () => {
    for (const settings of [
      defaultSiteSettings(),
      WITH_SUPPORT,
      { ...WITH_SUPPORT, OWNER_SALES: "on" } as SiteSettings,
    ]) {
      const text = words(mainOf(pricingPage(settings)));
      expect(text).not.toMatch(
        /not on sale|on sale yet|when it is on sale|coming|\bwould\b(?! cost)|once the|as planned|opens first/i,
      );
    }
  });

  it("name the plans Free, Plus, Family, Business and Enterprise, and list Plus's features", () => {
    const text = words(mainOf(pricingPage()));
    for (const line of [
      "Free For checking a quote and keeping your vehicles $0",
      "Plus For one or two vehicles $10 /month",
      "Family For three to five vehicles $17 /month",
      "Blue-bubble texting with Ambaron, with about 150 of your texts answered a month",
      "Autonomous calls to repair shops for competing quotes",
      "Recall parts checks and booking",
      "Loan and insurance checks",
      "Everything in Plus, for three to five vehicles",
      "Dealer quote and repair estimate checks on the web",
      "Up to five vehicles, with recall and renewal alerts by email",
      "includes 90 days of Plus, yours to start within 6 months.",
    ]) {
      expect(text, line).toContain(line);
    }
  });
});

describe("the figures worked out from the settings", () => {
  it("lead with the month, to the nearest dollar", () => {
    expect(monthOfQuarter(30)).toBe("$10");
    expect(monthOfQuarter(50)).toBe("$17");
    expect(monthOfQuarter(31)).toBe("$10");
    expect(monthOfQuarter(1)).toBe("$0");
  });

  it("name a year's saving against four quarters as a whole percentage, and none when there is none", () => {
    expect(yearSavingPercent(30, 90)).toBe(25);
    expect(yearSavingPercent(50, 150)).toBe(25);
    expect(yearSavingPercent(31, 95)).toBe(23);
    expect(yearSavingPercent(30, 120)).toBe(0);
    expect(yearSavingPercent(30, 130)).toBe(0);
    expect(billedLine(30, 90)).toBe("billed $30 every 3 months, or $90 a year (save 25%)");
    expect(billedLine(30, 120)).toBe("billed $30 every 3 months, or $120 a year");
  });

  it("say the cars a plan is for from the first it covers to the most", () => {
    expect(carsRange(1, 2)).toBe("one or two vehicles");
    expect(carsRange(3, 5)).toBe("three to five vehicles");
    expect(carsRange(1, 1)).toBe("one vehicle");
    expect(carsRange(6, 5)).toBe("up to five vehicles");
    expect(carsRange(9, 12)).toBe("nine to 12 vehicles");
  });

  it("leave the garage line out when a free account keeps no car", () => {
    const html = pricingPage({ ...defaultSiteSettings(), CARS_MAX_FREE: 0 });
    expect(html).not.toContain("with recall and renewal alerts by email");
    expect(pricingFlags({ ...defaultSiteSettings(), CARS_MAX_FREE: 0 })["free-garage"]).toBe(false);
  });
});
