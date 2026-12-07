// The pricing page's Personal | Business tabs and the Business panel (src/site/pricing.ts,
// site/parts/pricing/10-pricing.html, site/css/pricing.css, the tabs' block of site/js/site.js).
// The page is built with no server: the tabs are the WAI-ARIA pattern in the markup, both panels are
// in it with no hidden attribute, every figure comes from the settings, and "Contact us" writes to
// SUPPORT_EMAIL.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { siteAssets } from "../src/site/assets.js";
import {
  pricingFlags,
  pricingPage,
  yearSaveWords,
  yearSavingPercent,
} from "../src/site/pricing.js";
import { carsRange, defaultSiteSettings, type SiteSettings } from "../src/site/settings.js";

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

describe("the Personal cards", () => {
  it("feature the smaller owner plan: its card is lifted and its button the one solid one", () => {
    const personal = panel(
      pricingPage({ ...defaultSiteSettings(), OWNER_SALES: "on" } as SiteSettings),
      "personal",
    );
    const opening = (id: string) => {
      const at = personal.indexOf(`aria-labelledby="${id}"`);
      return personal.slice(personal.lastIndexOf("<article", at), at);
    };
    const button = (id: string) => {
      const start = personal.indexOf(`aria-labelledby="${id}"`);
      const card = personal.slice(start, personal.indexOf("</article>", start));
      return /<div class="kt-pricing__act">(?:\{\{[^}]*\}\})?<a class="([^"]*)"/.exec(card)?.[1];
    };
    expect(opening("plan-small")).toContain("kt-pricing__plan--lift");
    for (const id of ["plan-free", "plan-household"]) {
      expect(opening(id), id).not.toContain("kt-pricing__plan--lift");
    }
    expect(button("plan-small")).toBe("btn btn--lg btn--block");
    expect(button("plan-free")).toBe("btn btn--line btn--lg btn--block");
    expect(button("plan-household")).toBe("btn btn--line btn--lg btn--block");
  });
});

describe("the billing switch", () => {
  it("is a radio group named Billing period, inside the Personal panel only, Every 3 months first", () => {
    const html = pricingPage();
    const personal = panel(html, "personal");
    expect(personal).toContain(
      '<div class="kt-pricing__period" role="radiogroup" aria-label="Billing period">\n' +
        '          <button class="kt-pricing__period-opt" type="button" role="radio" aria-checked="true" tabindex="0" data-period="quarter">Every 3 months</button>\n' +
        '          <button class="kt-pricing__period-opt" type="button" role="radio" aria-checked="false" tabindex="-1" data-period="year">Yearly <span class="kt-pricing__save">save 25%</span></button>\n' +
        "        </div>",
    );
    // Above the cards, and nowhere on Business.
    expect(personal.indexOf("kt-pricing__period")).toBeLessThan(personal.indexOf('id="plan-free"'));
    expect(panel(html, "business")).not.toContain("kt-pricing__period");
    expect(html.match(/role="radiogroup"/g)).toHaveLength(1);
  });

  it("has each paid card carry both billed figures, with no figure a month anywhere", () => {
    const html = pricingPage();
    const card = (id: string) => {
      const start = html.indexOf(`aria-labelledby="${id}"`);
      return html.slice(start, html.indexOf("</article>", start));
    };
    for (const [id, quarter, year] of [
      ["plan-small", "$30", "$90"],
      ["plan-household", "$50", "$150"],
    ] as const) {
      expect(card(id), id).toContain(
        `<p class="kt-pricing__price"><span class="kt-pricing__per" data-period="quarter"><span class="kt-pricing__fig">${quarter}</span> <span class="kt-pricing__unit">/ 3 months</span></span> <span class="kt-pricing__per" data-period="year"><span class="kt-pricing__fig">${year}</span> <span class="kt-pricing__unit">/ year</span></span></p>`,
      );
    }
    // Free is the same in both states.
    expect(card("plan-free")).toContain(
      '<p class="kt-pricing__price"><span class="kt-pricing__fig">$0</span></p>',
    );
    const personal = words(panel(html, "personal"));
    expect(personal).not.toMatch(/\/month|\/mo\b|a month billed|\$10\b|\$17\b/);
    // The table states both periods, with no script needed.
    expect(personal).toContain("Plus $30 every 3 months or $90 a year");
    expect(personal).toContain("Family $50 every 3 months or $150 a year");
  });

  it("is drawn only with script, which hides the other figure; with none both figures show", () => {
    expect(CSS).toMatch(/^\.kt-pricing__period \{\s*display: none;\s*\}/m);
    const blocks = [...CSS.matchAll(/@media \(scripting: enabled\) \{([\s\S]*?)\n\}/g)].map(
      (m) => m[1],
    );
    const enabled = blocks.find((b) => b?.includes("kt-pricing__period")) ?? "";
    expect(enabled).toMatch(/\.kt-pricing__period \{\s*display: flex;/);
    expect(enabled).toContain(
      '#personal:not([data-period="year"]) .kt-pricing__per[data-period="year"],\n' +
        '  #personal[data-period="year"] .kt-pricing__per[data-period="quarter"] {\n' +
        "    display: none;",
    );
    // No hidden attribute, so a page with no script shows both.
    expect(pricingPage()).not.toMatch(/\shidden[\s>=]/);
  });

  it("is run by the site's one script as a WAI-ARIA radio group that only marks the panel", () => {
    const block = SCRIPT.slice(
      SCRIPT.indexOf("The Personal panel's billing switch"),
      SCRIPT.indexOf("The free check's form"),
    );
    expect(block).toContain('document.querySelector(".kt-pricing__period")');
    for (const key of [
      '"ArrowRight"',
      '"ArrowLeft"',
      '"ArrowDown"',
      '"ArrowUp"',
      '"Home"',
      '"End"',
    ]) {
      expect(block, key).toContain(key);
    }
    expect(block).toContain('option.setAttribute("aria-checked", on ? "true" : "false")');
    expect(block).toContain('panel.dataset.period = "year"');
    // Not in the address, not remembered, never a style attribute, never a field.
    expect(block).not.toMatch(
      /history\.|location|localStorage|sessionStorage|cookie|\.value\b|\.checked\b/,
    );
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
      "Free For checking a quote and saving your vehicles $0",
      "Plus For one or two vehicles $30 / 3 months $90 / year",
      "Family For three to five vehicles $50 / 3 months $150 / year",
      "Text Ambaron from any phone, 150 texts a month",
      "Calls repair shops for competing quotes",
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
  it("name a year's saving against four quarters as a whole percentage, and none when there is none", () => {
    expect(yearSavingPercent(30, 90)).toBe(25);
    expect(yearSavingPercent(50, 150)).toBe(25);
    expect(yearSavingPercent(31, 95)).toBe(23);
    expect(yearSavingPercent(30, 120)).toBe(0);
    expect(yearSavingPercent(30, 130)).toBe(0);
  });

  it("put one saving on the switch: the same for both plans, the most when they differ, none at all", () => {
    expect(yearSaveWords(defaultSiteSettings())).toBe("save 25%");
    expect(
      yearSaveWords({
        ...defaultSiteSettings(),
        OWNER_SMALL_YEAR_DOLLARS: 95,
        OWNER_HOUSEHOLD_YEAR_DOLLARS: 140,
      }),
    ).toBe("save up to 30%");
    const none = {
      ...defaultSiteSettings(),
      OWNER_SMALL_YEAR_DOLLARS: 120,
      OWNER_HOUSEHOLD_YEAR_DOLLARS: 200,
    };
    expect(yearSaveWords(none)).toBe("");
    expect(pricingFlags(none)["year-saves"]).toBe(false);
    const html = pricingPage(none);
    expect(html).toContain('data-period="year">Yearly</button>');
    expect(html).not.toContain("kt-pricing__save");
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
