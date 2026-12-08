/**
 * Reading a shop's own site for its number and hours (docs/shops.md, "The number on the shop's own
 * site").
 *
 * NEVER RUN AGAINST A REAL SITE. Nothing in this file has fetched a real page: its tests pass their
 * own fetch and name lookup and serve pages written for the tests on invented .example names. The
 * lead's test of 2026-12-08 read 20 shops' sites with a script of its own, not with this file.
 *
 * It reads honestly, through the dealer reader's own request (OwnSiteReader.once in
 * src/dealers/own-site.ts, imported and not changed): our own agent name (DEALER_SITE_USER_AGENT),
 * the robots file first, every address held to the public web and each request made once to an
 * address that was checked, a refusal or a bot check taken as the answer, and no script run. At
 * most two pages of one shop (its home page, then one contact page when the number is not on the
 * home page), a pause before every request but the first, and a redirect followed only to the same
 * site. Directory and map sites (Yelp, Google, Yellow Pages and the like) are never read: a shop's
 * number counts as confirmed only on the shop's own site.
 */

import { Parser } from "htmlparser2";
import type { ShopSiteState, WeeklyHours } from "../db/schema/shops.js";
import { OwnSiteReader, sameSiteTarget } from "../dealers/own-site.js";
import { agentToken } from "../dealers/site.js";
import { mediaType, publicSiteUrl, type SiteFetch, type SiteLookup } from "../dealers/site-net.js";
import { bodyShowsChallenge } from "../dealers/site-page.js";
import { type RobotsRules, robotsAllow, robotsRules } from "../dealers/site-robots.js";
import { readHoursSpecification, readOpeningHours } from "./hours.js";
import { numbersInText } from "./phone.js";

/** What reading a shop's site found. */
export interface ShopSiteResult {
  state: Exclude<ShopSiteState, "no_site" | "not_checked">;
  /** The week's hours, when a page states them in schema.org's terms. */
  hours?: WeeklyHours | undefined;
  /** True when a page read says the shop is permanently closed. */
  closed?: boolean | undefined;
}

/** Reads a shop's own site. Tests use FakeShopSiteReader. */
export interface ShopSiteReader {
  readonly name: string;
  read(site: { website: string; phone: string }): Promise<ShopSiteResult>;
}

/**
 * Hosts that list businesses and are never a shop's own site: a number found there is a
 * directory's word, and their terms bar reading them by machine. A site under one of them is
 * treated as no site of the shop's own. Matched on the host and every parent domain.
 */
export const DIRECTORY_HOSTS = [
  "yelp.com",
  "google.com",
  "goo.gl",
  "g.page",
  "yellowpages.com",
  "superpages.com",
  "bbb.org",
  "facebook.com",
  "instagram.com",
  "x.com",
  "twitter.com",
  "linkedin.com",
  "nextdoor.com",
  "mapquest.com",
  "apple.com",
  "bing.com",
  "foursquare.com",
  "tripadvisor.com",
  "angi.com",
  "angieslist.com",
  "homeadvisor.com",
  "thumbtack.com",
  "repairpal.com",
  "carfax.com",
  "cargurus.com",
  "cars.com",
  "kbb.com",
  "edmunds.com",
  "openbay.com",
  "mechanicadvisor.com",
  "manta.com",
  "chamberofcommerce.com",
  "birdeye.com",
  "loc8nearme.com",
  "cylex.us.com",
  "merchantcircle.com",
  "dexknows.com",
  "wheree.com",
  "waze.com",
] as const;

/** Whether a host is a directory's, by itself or any parent domain. */
export function isDirectoryHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return DIRECTORY_HOSTS.some((domain) => name === domain || name.endsWith(`.${domain}`));
}

/** The most requests one reading makes: two robots files, two pages and one redirect. */
const REQUESTS_MAX = 5;
/** The most pages read. */
const PAGES_MAX = 2;

export interface OwnShopSiteOptions {
  /** DEALER_SITE_USER_AGENT. */
  userAgent: string;
  /** DEALER_SITE_PAGE_MAX_BYTES. */
  pageMaxBytes: number;
  /** DEALER_SITE_PAUSE_MS: the pause before every request to the site but the first. */
  pauseMs: number;
  timeoutMs?: number;
  fetch?: SiteFetch;
  lookup?: SiteLookup;
  sleep?: (ms: number) => Promise<void>;
}

type Answer = Awaited<ReturnType<OwnSiteReader["once"]>>;

/** What one page held: its words with its tel: links, hours, a contact link, a closing. */
interface PageFacts {
  numbers: Set<string>;
  hours: WeeklyHours | undefined;
  closed: boolean;
  contact: string | undefined;
}

export class OwnShopSiteReader implements ShopSiteReader {
  readonly name = "own-site";
  private readonly reader: OwnSiteReader;
  private readonly token: string;

  constructor(private readonly options: OwnShopSiteOptions) {
    // The dealer reader checks the agent name with agentNameFault and throws on a bad one.
    this.reader = new OwnSiteReader({
      userAgent: options.userAgent,
      pageMaxBytes: options.pageMaxBytes,
      pauseMs: options.pauseMs,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.lookup ? { lookup: options.lookup } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    });
    this.token = agentToken(options.userAgent);
  }

  async read(site: { website: string; phone: string }): Promise<ShopSiteResult> {
    try {
      return await this.visit(site);
    } catch {
      // Whatever went wrong in our own code, the site is answered for as unreadable.
      return { state: "unreadable" };
    }
  }

  private async visit(site: { website: string; phone: string }): Promise<ShopSiteResult> {
    const home = publicSiteUrl(site.website);
    if (!home || isDirectoryHost(home.hostname)) {
      return { state: "unreadable" };
    }
    let requests = 0;
    const ask = async (url: URL, accept: string): Promise<Answer | "budget"> => {
      if (requests >= REQUESTS_MAX) {
        return "budget";
      }
      if (requests > 0) {
        await this.reader.pause();
      }
      requests += 1;
      return this.reader.once(url, accept, this.options.pageMaxBytes);
    };
    const robots = new Map<string, RobotsRules | null | "refused" | "unreadable">();
    const allowed = async (url: URL): Promise<true | "refused" | "unreadable"> => {
      if (!robots.has(url.host)) {
        robots.set(url.host, await this.robotsOf(url, ask));
      }
      const rules = robots.get(url.host);
      if (rules === "refused" || rules === "unreadable" || rules === undefined) {
        return rules ?? "unreadable";
      }
      return rules === null || robotsAllow(rules, url, this.token) ? true : "refused";
    };
    const found: ShopSiteResult = { state: "not_on_site" };
    const seen = new Set<string>();
    let next: URL | undefined = home;
    let pages = 0;
    let redirected = false;
    while (next && pages < PAGES_MAX) {
      const page: URL = next;
      next = undefined;
      seen.add(page.href);
      const may = await allowed(page);
      if (may !== true) {
        return pages === 0 ? { state: may } : found;
      }
      const answer = await ask(page, "text/html");
      if (answer === "budget") {
        return found;
      }
      if (answer.kind === "stop") {
        return pages === 0 ? { state: answer.stop.state } : found;
      }
      if (answer.kind === "status") {
        if ([401, 403, 429].includes(answer.status)) {
          return pages === 0 ? { state: "refused" } : found;
        }
        // One redirect in a whole reading, and only to the same site.
        const target =
          answer.status >= 300 && answer.status < 400 && answer.location && !redirected
            ? sameSiteTarget(answer.location, page, home)
            : undefined;
        if (target && !seen.has(target.href)) {
          redirected = true;
          next = target;
          continue;
        }
        return pages === 0 ? { state: "unreadable" } : found;
      }
      pages += 1;
      const text = new TextDecoder("utf-8", { fatal: false }).decode(answer.body);
      if (bodyShowsChallenge(text)) {
        return pages === 1 ? { state: "refused" } : found;
      }
      if (!["text/html", "application/xhtml+xml"].includes(mediaType(answer.contentType))) {
        return pages === 1 ? { state: "unreadable" } : found;
      }
      const facts = pageFacts(text);
      found.hours ??= facts.hours;
      found.closed = found.closed === true || facts.closed;
      if (facts.numbers.has(site.phone)) {
        found.state = "confirmed";
        return found;
      }
      const contact = facts.contact ? sameSiteTarget(facts.contact, page, home) : undefined;
      if (contact && !seen.has(contact.href)) {
        next = contact;
      }
    }
    return found;
  }

  /** A host's robots file: its rules, null for none (an explicit 404 or 410), or a stop. */
  private async robotsOf(
    url: URL,
    ask: (url: URL, accept: string) => Promise<Answer | "budget">,
  ): Promise<RobotsRules | null | "refused" | "unreadable"> {
    const robotsUrl = new URL("/robots.txt", url.origin);
    const answer = await ask(robotsUrl, "text/plain");
    if (answer === "budget") {
      return "unreadable";
    }
    if (answer.kind === "stop") {
      return answer.stop.state;
    }
    if (answer.kind === "status") {
      if (answer.status === 404 || answer.status === 410) {
        return null;
      }
      return [401, 403, 429].includes(answer.status) ? "refused" : "unreadable";
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(answer.body);
    if (bodyShowsChallenge(text)) {
      return "refused";
    }
    const rules = robotsRules(text, robotsUrl.href);
    return rules === "tooComplex" ? "unreadable" : rules;
  }
}

/** Words that say a shop is closed for good, as a page or a listing says it. */
const CLOSED_FOR_GOOD = /\bpermanently closed\b|\bclosed permanently\b|\bclosed for good\b/i;

/**
 * What one page holds for the check, read in one pass of htmlparser2: the words a visitor sees and
 * every tel: link (for the number), schema.org hours in JSON-LD or in microdata, whether it says the
 * shop is closed for good, and the first link whose words or address say "contact".
 */
export function pageFacts(html: string): PageFacts {
  const words: string[] = [];
  const scripts: string[] = [];
  const microHours: string[] = [];
  let contact: string | undefined;
  let skip = 0;
  let script: string[] | undefined;
  let link: { href: string; words: string[] } | undefined;
  const parser = new Parser(
    {
      onopentag(name, attribs) {
        if (name === "script") {
          script = (attribs.type ?? "").toLowerCase() === "application/ld+json" ? [] : undefined;
          skip += 1;
          return;
        }
        if (name === "style" || name === "noscript" || name === "template") {
          skip += 1;
          return;
        }
        if (name === "a" && attribs.href) {
          const href = attribs.href.trim();
          if (/^tel:/i.test(href)) {
            // A tel: link's digits alone, set apart so they are read as one number.
            words.push(
              ` ${href
                .slice(4)
                .replace(/%20/g, " ")
                .replace(/[^\d+()\-. ]/g, "")} `,
            );
          }
          link = { href, words: [] };
        }
        if (attribs.itemprop === "openingHours") {
          const value = attribs.content ?? attribs.datetime;
          if (value) {
            microHours.push(value);
          }
        }
      },
      ontext(text) {
        if (script) {
          script.push(text);
          return;
        }
        if (skip > 0) {
          return;
        }
        words.push(text);
        link?.words.push(text);
      },
      onclosetag(name) {
        if (name === "script") {
          if (script) {
            scripts.push(script.join(""));
          }
          script = undefined;
          skip = Math.max(0, skip - 1);
          return;
        }
        if (name === "style" || name === "noscript" || name === "template") {
          skip = Math.max(0, skip - 1);
          return;
        }
        if (name === "a" && link) {
          const said = `${link.words.join(" ")} ${link.href}`.toLowerCase();
          if (!contact && /\bcontact/.test(said) && !/^(mailto|tel|javascript):/i.test(link.href)) {
            contact = link.href;
          }
          link = undefined;
        }
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();
  const text = words.join(" ").replace(/\s+/g, " ");
  return {
    numbers: numbersInText(text),
    hours: hoursFromScripts(scripts) ?? readOpeningHours(microHours.length > 0 ? microHours : null),
    closed: CLOSED_FOR_GOOD.test(text),
    contact,
  };
}

/** The first week of hours stated in a page's JSON-LD, at any depth, or undefined. */
function hoursFromScripts(scripts: readonly string[]): WeeklyHours | undefined {
  for (const raw of scripts) {
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      continue;
    }
    const stack: unknown[] = [data];
    let looked = 0;
    while (stack.length > 0 && looked < 500) {
      looked += 1;
      const node = stack.pop();
      if (Array.isArray(node)) {
        stack.push(...node);
        continue;
      }
      if (typeof node !== "object" || node === null) {
        continue;
      }
      const record = node as Record<string, unknown>;
      const hours =
        (record.openingHoursSpecification !== undefined
          ? readHoursSpecification(record.openingHoursSpecification)
          : undefined) ??
        (record.openingHours !== undefined ? readOpeningHours(record.openingHours) : undefined);
      if (hours) {
        return hours;
      }
      stack.push(...Object.values(record));
    }
  }
  return undefined;
}

/** The stand-in: what a test says each site holds, by its address. Reaches nothing. */
export class FakeShopSiteReader implements ShopSiteReader {
  readonly name = "stand-in";
  readonly asked: string[] = [];

  constructor(private readonly sites: Record<string, ShopSiteResult> = {}) {}

  async read(site: { website: string; phone: string }): Promise<ShopSiteResult> {
    this.asked.push(site.website);
    return this.sites[site.website] ?? { state: "confirmed" };
  }
}
