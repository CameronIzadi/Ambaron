// A small reader of the design's part files (site/parts/), so a part of the design can be dropped
// in nearly as it is. It fills the same tokens the design's own build fills
// (prototypes/build-17/source/assemble.py), with the server's addresses in place of file names:
//
//   @@img:name@@            the address of site/img/name.jpg (or .svg)
//   @@href:page@@           the page's path, such as /pricing
//   @@href:page#anchor@@    the path and the anchor; only #anchor on that page itself
//   @@href:start@@          the page's email field: #start on the home page, #close on a page
//                           with the closing, /#start anywhere else
//   <!--@if flag-->...<!--@end-->, <!--@if !flag-->...<!--@end-->
//                           kept only on a page that has (or has not) the flag: a page's own
//                           name, has-close, signed-in, or examples (the page shows made-up
//                           listings, quotes or deal sheets)
//
// A part is read and checked once. A token it cannot fill, a flag nobody sets or an @if left open
// throws by the part's name, when the page is built at start.

import { posix } from "node:path";
import { readSiteFile, SiteFileError, siteAssets } from "./assets.js";

/** Every page a part may link to, by the name a part uses, and its path on this site. */
export const PAGE_PATHS = {
  home: "/",
  pricing: "/pricing",
  signin: "/signin",
  signup: "/signup",
  account: "/account",
  calculator: "/calculator",
  terms: "/terms",
  privacy: "/privacy",
  // The Buying Pass's waitlist (docs/pass-waitlist.md), linked from the pricing page.
  waitlist: "/waitlist",
} as const;

export type SitePageName = keyof typeof PAGE_PATHS;

/** The flags a page may set besides its own name. */
const OTHER_FLAGS = ["has-close", "signed-in", "examples"] as const;

const KNOWN_FLAGS: ReadonlySet<string> = new Set([...Object.keys(PAGE_PATHS), ...OTHER_FLAGS]);

/** What a part is filled for. */
export interface PartContext {
  /** The page the part is on, when it is one of the named pages: for its flag and its own anchors. */
  page?: SitePageName | undefined;
  /** Whether the page ends with the closing's email field (#close). */
  closing: boolean;
  /** Whether a buyer is signed in on this page. */
  signedIn: boolean;
  /** Whether the page shows made-up listings, quotes or deal sheets, which the footer then says. */
  examples?: boolean | undefined;
}

const IMG = /@@img:([a-z0-9-]+)@@/g;
const HREF = /@@href:([a-z]+)(?:#([a-z0-9-]+))?@@/g;
const IF_BLOCK = /<!--@if (!?)([a-z-]+)-->((?:(?!<!--@if )[\s\S])*?)<!--@end-->/;

const read = new Map<string, string>();

function picture(name: string, part: string): string {
  const assets = siteAssets();
  const found = assets.get(`img/${name}.jpg`) ?? assets.get(`img/${name}.svg`);
  if (found === undefined) {
    throw new SiteFileError(`site: ${part} names a picture that is not in site/img: ${name}`);
  }
  return found.address;
}

function isPage(name: string): name is SitePageName {
  return Object.hasOwn(PAGE_PATHS, name);
}

/** Checks every token of a part, so that one it cannot fill stops the start by the part's name. */
export function checkPart(part: string, text: string): void {
  for (const match of text.matchAll(IMG)) {
    picture(String(match[1]), part);
  }
  for (const match of text.matchAll(HREF)) {
    const target = String(match[1]);
    if (target !== "start" && !isPage(target)) {
      throw new SiteFileError(`site: ${part} links to a page the site does not know: ${target}`);
    }
  }
  for (const match of text.matchAll(/<!--@if !?([a-z-]+)-->/g)) {
    if (!KNOWN_FLAGS.has(String(match[1]))) {
      throw new SiteFileError(`site: ${part} has an @if for a flag no page sets: ${match[1]}`);
    }
  }
  let rest = text;
  for (let block = IF_BLOCK.exec(rest); block; block = IF_BLOCK.exec(rest)) {
    // A function, never a string: a part's own words hold "$", which a replacement string reads.
    const kept = block[3] ?? "";
    rest = rest.replace(IF_BLOCK, () => kept);
  }
  if (rest.includes("<!--@")) {
    throw new SiteFileError(
      `site: ${part} has an @if that is not closed, or a marker it cannot read`,
    );
  }
  const left = rest.replace(IMG, "").replace(HREF, "");
  if (left.includes("@@")) {
    throw new SiteFileError(`site: ${part} has a token the site cannot fill`);
  }
}

/** A note to the linter in a part's markup, which no visitor needs: taken out when the part is read. */
const LINT_NOTE = /[ \t]*<!-- biome-ignore [^>]*-->\r?\n?/g;

/** The part's text as written, read once and checked. part is a path inside site/parts/. */
export function readPart(part: string): string {
  let text = read.get(part);
  if (text === undefined) {
    text = readSiteFile(posix.join("parts", part)).toString("utf8").replace(LINT_NOTE, "").trim();
    checkPart(part, text);
    read.set(part, text);
  }
  return text;
}

function href(target: string, anchor: string | undefined, context: PartContext): string {
  if (target === "start") {
    if (context.page === "home") {
      return "#start";
    }
    return context.closing ? "#close" : "/#start";
  }
  if (anchor !== undefined && target === context.page) {
    return `#${anchor}`;
  }
  const path = PAGE_PATHS[target as SitePageName];
  return anchor === undefined ? path : `${path}#${anchor}`;
}

/** The part, filled for one page: its blocks chosen, its links and its pictures written in. */
export function fillPart(part: string, context: PartContext): string {
  const flags = new Set<string>();
  if (context.page !== undefined) {
    flags.add(context.page);
  }
  if (context.closing) {
    flags.add("has-close");
  }
  if (context.signedIn) {
    flags.add("signed-in");
  }
  if (context.examples === true) {
    flags.add("examples");
  }
  let text = readPart(part);
  // Innermost blocks first, so a block can sit inside another.
  for (let block = IF_BLOCK.exec(text); block; block = IF_BLOCK.exec(text)) {
    const wanted = block[1] === "!" ? !flags.has(String(block[2])) : flags.has(String(block[2]));
    const kept = wanted ? (block[3] ?? "") : "";
    text = text.replace(IF_BLOCK, () => kept);
  }
  return text
    .replace(IMG, (_whole, name: string) => picture(name, part))
    .replace(HREF, (_whole, target: string, anchor: string | undefined) =>
      href(target, anchor, context),
    );
}
