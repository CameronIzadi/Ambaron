// The home page: the design's sections in order, with the closing's email field at the end. It
// holds nothing of anyone's and is built once, when the server starts. Its one value, the Buying
// Pass's price, comes from the settings the server runs with, as the pricing page's prices do, so
// the two pages never state two prices.

import { sitePage } from "./layout.js";
import { fillPart } from "./parts.js";
import { fillWords } from "./policies.js";
import { defaultSiteSettings, dollars, type SiteSettings } from "./settings.js";

/** The sections, each a part in site/parts/home/ with its own stylesheet in site/css/. */
const SECTIONS = [
  { part: "home/10-hero.html", style: "css/hero.css" },
  { part: "home/15-statement.html", style: "css/statement.css" },
  { part: "home/20-steps.html", style: "css/steps.css" },
  { part: "home/25-rows.html", style: "css/rows.css" },
  { part: "home/30-sheet.html", style: "css/sheet.css" },
  { part: "home/50-channels.html", style: "css/channels.css" },
] as const;

/**
 * The whole page, with the settings' defaults when none are given. Throws for a part, a word, a
 * picture or a stylesheet the site does not have.
 */
export function homePage(settings: SiteSettings = defaultSiteSettings()): string {
  const context = { page: "home", closing: true, signedIn: false } as const;
  const words = { "pass-price": dollars(settings.PASS_PRICE_DOLLARS) };
  return sitePage({
    title: "Ambaron",
    kind: "public",
    current: "home",
    closing: true,
    // The hero's thread, How it works and the deal sheet are made up.
    examples: true,
    body: SECTIONS.map((section) =>
      fillWords(section.part, fillPart(section.part, context), words),
    ).join("\n"),
    // The scenes of the steps and the rows share one sheet, ahead of their own.
    styles: ["css/scene.css", "css/device.css", ...SECTIONS.map((section) => section.style)],
  });
}
