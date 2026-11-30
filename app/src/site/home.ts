// The home page: the design's sections in order, with the closing's email field at the end. It
// holds nothing of anyone's and has no values, so it is built once, when the server starts.

import { sitePage } from "./layout.js";
import { fillPart } from "./parts.js";

/** The sections, each a part in site/parts/home/ with its own stylesheet in site/css/. */
const SECTIONS = [
  { part: "home/10-hero.html", style: "css/hero.css" },
  { part: "home/15-points.html", style: "css/points.css" },
  { part: "home/20-how.html", style: "css/how.css" },
  { part: "home/30-sheet.html", style: "css/sheet.css" },
  { part: "home/40-proof.html", style: "css/proof.css" },
  { part: "home/50-channels.html", style: "css/channels.css" },
] as const;

/** The whole page. Throws for a part, a picture or a stylesheet the site does not have. */
export function homePage(): string {
  const context = { page: "home", closing: true, signedIn: false } as const;
  return sitePage({
    title: "Ambaron",
    kind: "public",
    current: "home",
    closing: true,
    // The hero's thread, How it works and the deal sheet are made up.
    examples: true,
    body: SECTIONS.map((section) => fillPart(section.part, context)).join("\n"),
    styles: SECTIONS.map((section) => section.style),
  });
}
