/**
 * The reader of a dealer's own site (docs/dealers.md, "Reading a dealer's own site").
 *
 * NEVER RUN AGAINST A DEALER'S SITE, OR ANY SITE. Nothing in this file has fetched a real page:
 * its tests pass their own fetch and their own name lookup and serve pages written for the tests,
 * on invented names under .example and .test. What a real dealer site looks like and how it
 * refuses comes from the research of 2026-11-29 (35 Florida dealers read by hand), not from this
 * code.
 *
 * What it does: the robots file first, under an honest agent name (DEALER_SITE_USER_AGENT); then
 * at most three pages of the dealer's own site, one request at a time with a pause before each but
 * the first, every link and redirect checked in full before anything is asked for on its behalf,
 * each address held to the public web, and each request made once to an address that was checked.
 * Only a usable robots answer, or an explicit 404 or 410, lets a page be read. A refusal is an
 * answer: it is recorded with its step, and nothing more is asked of the site. It reads what a
 * visitor can see and runs no script.
 *
 * Read for it on 2026-11-29: RFC 9309 (the robots exclusion protocol) for how a robots file is
 * read and what its answers mean, and the README of robots-parser for how it matches an agent.
 */

import { FREE_MAIL_DOMAINS } from "./free-mail.js";
import {
  agentNameFault,
  agentToken,
  type DealerSiteReader,
  type FormField,
  SITE_REASONS,
  type SiteAddress,
  type SiteForm,
  type SiteReading,
  type SiteStep,
} from "./site.js";
import {
  isPublicAddress,
  mediaType,
  pinnedFetch,
  publicSiteUrl,
  readCapped,
  type SiteFetch,
  type SiteLookup,
  type SiteResponse,
  sameSite,
  systemLookup,
} from "./site-net.js";
import {
  bodyShowsChallenge,
  type Page,
  type PageForm,
  readPage,
  type SeenAddress,
} from "./site-page.js";
import { ROBOTS_BOUNDS, type RobotsRules, robotsAllow, robotsRules } from "./site-robots.js";
import { emailFault } from "./types.js";

/** The most pages read on one site. */
export const SITE_PAGES_MAX = 3;
/** The most redirects followed for one request. */
const REDIRECTS_MAX = 2;
/** The most hosts whose robots files one reading asks for: the site's name and its www form. */
const ROBOTS_HOSTS_MAX = 2;
/** How long one request may take, its lookup and its body included. */
const TIMEOUT_MS = 10_000;

/** The local parts that mark a sales address, compared with dots, dashes and underscores taken out. */
export const SALES_LOCAL_PARTS = [
  "sales",
  "internetsales",
  "internet",
  "esales",
  "websales",
  "leads",
];
/** Local parts never taken, whatever their label says: other departments, and info@. */
const NOT_SALES_LOCAL_PARTS = [
  "info",
  "service",
  "parts",
  "finance",
  "accounting",
  "billing",
  "hr",
  "jobs",
  "careers",
  "employment",
  "recruiting",
  "support",
  "admin",
  "webmaster",
  "noreply",
  "donotreply",
  "office",
  "marketing",
  "privacy",
  "title",
  "collections",
  "bodyshop",
  "collision",
];
/** Free mail domains (src/dealers/free-mail.ts): an address on one is taken only as a published sales address. */
const FREE_MAIL = new Set(FREE_MAIL_DOMAINS);

/** The pages tried after the home page, by their link's words or path, in order of preference. */
const PAGE_KINDS: { kind: "contact" | "staff" | "about" | "sales"; test: RegExp }[] = [
  { kind: "contact", test: /\bcontact(?:o|[-_ ]?us)?\b/ },
  {
    kind: "staff",
    test: /\bstaff\b|\bour[-_ ]team\b|\bmeet[-_ ](?:our|the)[-_ ](?:team|staff)\b|\bteam\b/,
  },
  { kind: "about", test: /\babout(?:[-_ ]us)?\b/ },
  { kind: "sales", test: /\bsales[-_ ](?:team|department|staff)\b/ },
];

/** The marks of forms that are not the inquiry form, matched on its words and its fields' keys. */
const NEWSLETTER =
  /newsletter|subscri|e-?mail (?:specials|offers|updates)|mailing list|opt.?in list/;
const FINANCE =
  /\bssn\b|social.?security|date.?of.?birth|\bdob\b|birth.?date|income|employer|employment|credit.?(?:app|score|check|report)|co-?applicant|housing|mortgage|finance application|apply for financing|pre-?approv|pre-?qualif/;
const TRADE = /\bvin\b|odometer|mileage|payoff|trade-?in|value your trade|apprais/;

export interface OwnSiteOptions {
  /** DEALER_SITE_USER_AGENT: our own name, with an address for more. */
  userAgent: string;
  /** DEALER_SITE_PAGE_MAX_BYTES. */
  pageMaxBytes: number;
  /** DEALER_SITE_PAUSE_MS: the pause between two requests to the site. */
  pauseMs: number;
  /** How long one request may take. Ten seconds unless a test sets it shorter. */
  timeoutMs?: number;
  /** Tests pass their own, so nothing reaches the network. */
  fetch?: SiteFetch;
  lookup?: SiteLookup;
  now?: () => Date;
  /** The pause itself. Tests pass a clock of their own, to see each pause between requests. */
  sleep?: (ms: number) => Promise<void>;
}

type Stop = { state: "refused" | "unreadable"; reason: string };
/** What one request came back with. */
type Answer =
  | { kind: "stop"; stop: Stop }
  | { kind: "status"; status: number; location: string | null }
  | { kind: "body"; status: number; contentType: string | null; body: Uint8Array };

export class OwnSiteReader implements DealerSiteReader {
  readonly name = "own-site";
  private readonly fetch: SiteFetch;
  private readonly lookup: SiteLookup;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly token: string;

  constructor(private readonly options: OwnSiteOptions) {
    this.fetch = options.fetch ?? pinnedFetch;
    this.lookup = options.lookup ?? systemLookup;
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    // The settings check passed this name already; the reader checks it a last time with the
    // same test, so no way of building it can give it a browser's name.
    const fault = agentNameFault(options.userAgent);
    if (fault) {
      throw new Error(`the reader's agent name ${fault}`);
    }
    // robots files name an agent by its product token, the part before its version.
    this.token = agentToken(options.userAgent);
  }

  async read(
    site: { website: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteReading> {
    const readAt = this.now();
    const reading: SiteReading = {
      state: "read",
      stoppedAt: null,
      reason: null,
      pages: [],
      address: null,
      form: null,
      formByScript: false,
      siteMaker: null,
      hiddenAddressSeen: false,
      readAt,
    };
    try {
      await new Visit(this, site.website, reading, options.signal).run();
    } catch {
      // Whatever went wrong in our own code, the site is answered for as unreadable here.
      if (reading.state === "read") {
        Object.assign(reading, {
          state: "unreadable",
          stoppedAt: reading.pages.length === 0 ? "home" : "later_page",
          reason: SITE_REASONS.other,
        });
      }
    }
    return reading;
  }

  /**
   * For Visit: the pause before every request to the site but the first. It ends at once when
   * the caller's signal aborts, and no request follows it then.
   */
  pause(signal?: AbortSignal): Promise<void> {
    const sleeping = this.sleep(this.options.pauseMs);
    if (!signal) {
      return sleeping;
    }
    return new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
      sleeping.then(resolve, resolve);
    });
  }

  /**
   * One request and what came back, inside one deadline that covers the name's lookup, the
   * connection, the headers and the body: the address held to the public web, its name looked up
   * and every address it leads to checked, one dispatch to a checked address, and the body read
   * under the cap. A lookup that answers after the deadline dispatches nothing. Nothing here
   * retries, a status is decided before anything is cleaned up, and the connection is let go on
   * every way out.
   */
  async once(url: URL, accept: string, maxBytes: number, signal?: AbortSignal): Promise<Answer> {
    const checked = publicSiteUrl(url.href);
    if (!checked) {
      return { kind: "stop", stop: { state: "unreadable", reason: SITE_REASONS.notHttps } };
    }
    const failed: Answer = {
      kind: "stop",
      stop: { state: "unreadable", reason: SITE_REASONS.failed },
    };
    if (signal?.aborted) {
      return failed;
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopLate = () => {};
    const late = new Promise<"late">((resolve) => {
      stopLate = () => {
        abort.abort();
        resolve("late");
      };
      timer = setTimeout(stopLate, this.options.timeoutMs ?? TIMEOUT_MS);
    });
    // The caller's abort ends this request as its own deadline would.
    signal?.addEventListener("abort", stopLate, { once: true });
    let response: SiteResponse | undefined;
    try {
      const looked = this.lookup(checked.hostname).catch(() => "noName" as const);
      const found = await Promise.race([looked, late]);
      if (found === "late" || abort.signal.aborted) {
        return failed;
      }
      if (found === "noName") {
        return { kind: "stop", stop: { state: "unreadable", reason: SITE_REASONS.noName } };
      }
      // Every address the name leads to must be public, and the request goes to one of them.
      const pinned = found[0];
      if (!pinned || !found.every((entry) => isPublicAddress(entry.address))) {
        return { kind: "stop", stop: { state: "unreadable", reason: SITE_REASONS.notPublic } };
      }
      const sent = this.fetch(
        checked.href,
        {
          headers: {
            "User-Agent": this.options.userAgent,
            Accept: accept,
            // A compressed body would be larger than the bytes the cap counts.
            "Accept-Encoding": "identity",
          },
          signal: abort.signal,
        },
        pinned,
      );
      const answered = await Promise.race([sent, late]);
      if (answered === "late") {
        // An answer that comes after the deadline is let go unread.
        sent.then(
          (later) => later.release(),
          () => {},
        );
        return failed;
      }
      response = answered;
      const status = response.status;
      if (status < 200 || status >= 300) {
        const location = status >= 300 && status < 400 ? response.headers.get("location") : null;
        return { kind: "status", status, location };
      }
      const encoding = (response.headers.get("content-encoding") ?? "").trim().toLowerCase();
      if (encoding !== "" && encoding !== "identity") {
        return { kind: "stop", stop: { state: "unreadable", reason: SITE_REASONS.compressed } };
      }
      const reading = readCapped(response, maxBytes);
      reading.catch(() => {});
      const body = await Promise.race([reading, late]);
      if (body === "late") {
        return failed;
      }
      if (body === "tooLarge") {
        return { kind: "stop", stop: { state: "unreadable", reason: SITE_REASONS.tooLarge } };
      }
      return { kind: "body", status, contentType: response.headers.get("content-type"), body };
    } catch {
      return failed;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stopLate);
      if (response) {
        try {
          await response.release();
        } catch {
          // Letting go never changes what the answer was.
        }
      }
    }
  }

  /** For Visit: the agent's product token and its whole name. */
  get agent(): { token: string; maxBytes: number } {
    return { token: this.token, maxBytes: this.options.pageMaxBytes };
  }
}

/** A robots file's answer for a host: its rules, none (an explicit 404 or 410), or a stop. */
type RobotsAnswer = { rules: RobotsRules | null } | Stop;

/** A page's address as a reading keeps it: no query and no fragment. */
const kept = (url: URL) => `${url.origin}${url.pathname}`;

const isHtml = (contentType: string | null) =>
  ["text/html", "application/xhtml+xml"].includes(mediaType(contentType));

/**
 * A link or a redirect's target, checked in full before anything is asked for on its behalf,
 * its robots file included: resolved against `base`, https, no credentials and no port as
 * written (an explicit ":443" too, which the parser would drop), held to the public web and to
 * the same site. Undefined when it is not one to follow. The fragment is dropped.
 */
export function sameSiteTarget(raw: string, base: URL, site: URL): URL | undefined {
  // The parser drops tabs and line breaks anywhere in an address, so the check does too.
  const written = raw.replace(/[\t\n\r]/g, "").trim();
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(written);
  let authority: string | undefined;
  if (scheme) {
    authority = written
      .slice(scheme[0].length)
      .replace(/^[\\/]*/, "")
      .split(/[\\/?#]/)[0];
  } else if (/^[\\/]{2}/.test(written)) {
    authority = written.replace(/^[\\/]*/, "").split(/[\\/?#]/)[0];
  }
  if (authority !== undefined && /[@:]/.test(authority)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(written, base);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") {
    return undefined;
  }
  url.hash = "";
  const checked = publicSiteUrl(url.href);
  if (!checked || !sameSite(checked.hostname, site.hostname)) {
    return undefined;
  }
  return checked;
}

/**
 * One reading of one site: the robots files, the pages, and what is chosen from them. Every
 * request goes through `request`, which asks for no address twice and nothing at all once the
 * site has refused.
 */
class Visit {
  private site = new URL("https://site.invalid/");
  private requests = 0;
  private stopped = false;
  private readonly asked = new Set<string>();
  private readonly robots = new Map<string, RobotsAnswer>();
  private readonly robotsHosts = new Set<string>();
  private readonly read: { page: Page; url: string; kind: string }[] = [];

  constructor(
    private readonly reader: OwnSiteReader,
    private readonly website: string,
    private readonly reading: SiteReading,
    private readonly signal?: AbortSignal,
  ) {}

  /** Records where and why the reading stopped. A refusal ends every further request. */
  private stop(step: SiteStep, stop: Stop): void {
    this.reading.state = stop.state;
    this.reading.stoppedAt = step;
    this.reading.reason = stop.reason;
    if (stop.state === "refused") {
      this.stopped = true;
    }
  }

  /** One request, with the pause before it; "repeated" for an address already asked for. */
  private async request(url: URL, accept: string, maxBytes: number): Promise<Answer | "repeated"> {
    if (this.stopped) {
      throw new Error("no request is made after the site has refused");
    }
    if (this.signal?.aborted) {
      throw new Error("no request is made after the caller has given up the reading");
    }
    if (this.asked.has(url.href)) {
      return "repeated";
    }
    this.asked.add(url.href);
    if (this.requests > 0) {
      await this.reader.pause(this.signal);
      if (this.signal?.aborted) {
        throw new Error("no request is made after the caller has given up the reading");
      }
    }
    this.requests += 1;
    return this.reader.once(url, accept, maxBytes, this.signal);
  }

  /** The robots rules for a host, read once. */
  private async robotsFor(host: string): Promise<RobotsAnswer> {
    const known = this.robots.get(host);
    if (known !== undefined) {
      return known;
    }
    const found = await this.fetchRobots(host);
    this.robots.set(host, found);
    return found;
  }

  /** A robots host may be asked for only while fewer than ROBOTS_HOSTS_MAX have been. */
  private mayAskRobotsOf(host: string): boolean {
    if (this.robotsHosts.has(host)) {
      return true;
    }
    if (this.robotsHosts.size >= ROBOTS_HOSTS_MAX) {
      return false;
    }
    this.robotsHosts.add(host);
    return true;
  }

  /**
   * A host's robots file. Only a usable answer (a 200 that is not HTML, whole, carrying no
   * challenge's marks, and inside the bounds) gives rules, and only an explicit 404 or 410 means
   * there are none. A redirect is followed only to /robots.txt on the same site, checked in full
   * first. 401, 403, 429 or a challenge is a refusal; anything else leaves the site unread.
   */
  private async fetchRobots(host: string): Promise<RobotsAnswer> {
    const unreadable = (reason: string): Stop => ({ state: "unreadable", reason });
    if (!this.mayAskRobotsOf(host)) {
      return unreadable(SITE_REASONS.robotsFailed);
    }
    let at = new URL(`https://${host}/robots.txt`);
    for (let redirects = 0; ; redirects += 1) {
      const answer = await this.request(at, "text/plain", ROBOTS_BOUNDS.bytes);
      if (answer === "repeated") {
        return unreadable(SITE_REASONS.robotsFailed);
      }
      if (answer.kind === "stop") {
        const reason = answer.stop.reason;
        return unreadable(
          reason === SITE_REASONS.tooLarge
            ? SITE_REASONS.robotsTooComplex
            : reason === SITE_REASONS.failed
              ? SITE_REASONS.robotsFailed
              : reason,
        );
      }
      if (answer.kind === "status") {
        const { status, location } = answer;
        if (status === 404 || status === 410) {
          return { rules: null };
        }
        if (status === 401 || status === 403 || status === 429) {
          return { state: "refused", reason: SITE_REASONS.robotsRefused };
        }
        if (status < 300 || status >= 400 || location === null || redirects >= REDIRECTS_MAX) {
          return unreadable(SITE_REASONS.robotsFailed);
        }
        const next = sameSiteTarget(location, at, this.site);
        if (next === undefined || !(next.pathname === "/robots.txt" && next.search === "")) {
          return unreadable(SITE_REASONS.robotsFailed);
        }
        if (!this.mayAskRobotsOf(next.hostname)) {
          return unreadable(SITE_REASONS.robotsFailed);
        }
        at = next;
        continue;
      }
      const text = new TextDecoder().decode(answer.body);
      if (bodyShowsChallenge(text)) {
        return { state: "refused", reason: SITE_REASONS.challenge };
      }
      if (answer.status !== 200 || isHtml(answer.contentType)) {
        return unreadable(SITE_REASONS.robotsFailed);
      }
      const rules = robotsRules(text, `https://${host}/robots.txt`);
      if (rules === "tooComplex") {
        return unreadable(SITE_REASONS.robotsTooComplex);
      }
      if (at.hostname !== host && !this.robots.has(at.hostname)) {
        // The file a redirect led to is that host's own robots file too.
        const theirs = robotsRules(text, at.href);
        if (theirs !== "tooComplex") {
          this.robots.set(at.hostname, { rules: theirs });
        }
      }
      return { rules };
    }
  }

  /** Whether the robots rules let our agent read this page, or why it may not be asked. */
  private async allowed(page: URL): Promise<boolean | Stop> {
    const robots = await this.robotsFor(page.hostname);
    if ("state" in robots) {
      return robots;
    }
    return robots.rules === null || robotsAllow(robots.rules, page, this.reader.agent.token);
  }

  async run(): Promise<void> {
    const site = publicSiteUrl(this.website);
    if (!site) {
      this.stop("home", { state: "unreadable", reason: SITE_REASONS.notHttps });
      return;
    }
    this.site = site;
    const home = new URL("/", site);
    const mayRead = await this.allowed(home);
    if (mayRead !== true) {
      this.stop(
        "robots",
        mayRead === false ? { state: "refused", reason: SITE_REASONS.robotsForbids } : mayRead,
      );
      return;
    }
    const first = await this.page(home, "home");
    if (!first || first === "refused") {
      return;
    }
    for (const next of this.nextPages(first.page, first.url)) {
      if (this.stopped || this.reading.pages.length >= SITE_PAGES_MAX) {
        break;
      }
      if (this.asked.has(next.url.href)) {
        continue;
      }
      const may = await this.allowed(next.url);
      if (may !== true) {
        if (may !== false && may.state === "refused") {
          this.stop("robots", may);
          break;
        }
        // A page the rules keep from us, or another host's rules we could not read: not read.
        continue;
      }
      const read = await this.page(next.url, next.kind);
      if (read === "refused") {
        break;
      }
    }
    this.choose();
  }

  /**
   * Reads one page, following its redirects by hand. The page and where it ended, undefined when
   * it was not read, or "refused" when the site refused. Only the home page's failures stop the
   * reading; a later page that cannot be read is passed over.
   */
  private async page(
    url: URL,
    kind: string,
  ): Promise<{ page: Page; url: URL } | "refused" | undefined> {
    const step: SiteStep = kind === "home" ? "home" : "later_page";
    const fail = (reason: string) => {
      if (step === "home") {
        this.stop(step, { state: "unreadable", reason });
      }
      return undefined;
    };
    const refuse = (at: SiteStep, reason: string) => {
      this.stop(at, { state: "refused", reason });
      return "refused" as const;
    };
    let at = url;
    for (let redirects = 0; ; redirects += 1) {
      const answer = await this.request(
        at,
        "text/html, application/xhtml+xml",
        this.reader.agent.maxBytes,
      );
      if (answer === "repeated") {
        return fail(SITE_REASONS.repeated);
      }
      if (answer.kind === "stop") {
        return fail(answer.stop.reason);
      }
      if (answer.kind === "status") {
        const { status, location } = answer;
        // A refusal is decided from the status alone, and stays one.
        if (status === 401 || status === 403 || status === 429) {
          return refuse(step, SITE_REASONS.refused);
        }
        if (status < 300 || status >= 400 || location === null) {
          return fail(SITE_REASONS.failed);
        }
        if (redirects >= REDIRECTS_MAX) {
          return fail(SITE_REASONS.tooManyRedirects);
        }
        const next = sameSiteTarget(location, at, this.site);
        if (!next) {
          return fail(SITE_REASONS.redirectAway);
        }
        if (this.asked.has(next.href)) {
          return fail(SITE_REASONS.repeated);
        }
        // The page it leads to is read only when that host's robots rules allow it too.
        const may = await this.allowed(next);
        if (may === false) {
          return step === "home" ? refuse("robots", SITE_REASONS.robotsForbids) : undefined;
        }
        if (may !== true) {
          if (may.state === "refused") {
            return refuse("robots", may.reason);
          }
          if (step === "home") {
            this.stop("robots", may);
          }
          return undefined;
        }
        at = next;
        continue;
      }
      const text = new TextDecoder().decode(answer.body);
      if (!isHtml(answer.contentType)) {
        // A challenge is a refusal whatever type it is served as.
        return bodyShowsChallenge(text)
          ? refuse(step, SITE_REASONS.challenge)
          : fail(SITE_REASONS.notHtml);
      }
      const page = readPage(text);
      if (page.isChallenge) {
        return refuse(step, SITE_REASONS.challenge);
      }
      if (page.unreadable) {
        // A page over the bounds of the work given to it is not read; nothing of it is kept.
        return fail(page.unreadable);
      }
      this.reading.pages = [...this.reading.pages, kept(at)];
      this.read.push({ page, url: kept(at), kind });
      return { page, url: at };
    }
  }

  /**
   * At most two more pages from the home page's own links: a contact page and a staff page
   * first. Each link is checked in full before it is chosen; a link to the address a form sends
   * to is never followed, nor one to the home page itself.
   */
  private nextPages(home: Page, homeUrl: URL): { url: URL; kind: string }[] {
    // Relative links are resolved against the page's base element when it has one.
    let base = homeUrl;
    if (home.base !== null && URL.canParse(home.base.trim(), homeUrl.href)) {
      base = new URL(home.base.trim(), homeUrl);
    }
    const formTargets = new Set<string>();
    for (const form of home.forms) {
      if (URL.canParse(form.action.trim(), base.href)) {
        formTargets.add(kept(new URL(form.action.trim(), base)));
      }
    }
    const byKind = new Map<string, URL>();
    for (const link of home.links) {
      const url = sameSiteTarget(link.href, base, this.site);
      if (!url || kept(url) === kept(homeUrl) || formTargets.has(kept(url))) {
        continue;
      }
      const words = `${link.text} ${decodeURIComponentSafe(url.pathname)}`.toLowerCase();
      for (const { kind, test } of PAGE_KINDS) {
        if (!byKind.has(kind) && test.test(words)) {
          byKind.set(kind, url);
          break;
        }
      }
    }
    const chosen: { url: URL; kind: string }[] = [];
    for (const kind of ["contact", "staff", "about", "sales"]) {
      const url = byKind.get(kind);
      if (
        url &&
        !chosen.some((entry) => entry.url.href === url.href) &&
        chosen.length < SITE_PAGES_MAX - 1
      ) {
        chosen.push({ url, kind });
      }
    }
    return chosen;
  }

  /** What is taken from the pages read: the address, the form, the maker, the flags. */
  private choose(): void {
    const reading = this.reading;
    reading.hiddenAddressSeen = this.read.some((entry) => entry.page.hiddenAddressSeen);
    reading.siteMaker =
      this.read.map((entry) => entry.page.siteMaker).find((maker) => maker) ?? null;
    reading.address = chooseAddress(this.read);
    // When several pages show an inquiry form, the contact page's is the one taken.
    const inquiries = this.read
      .flatMap((entry) =>
        entry.page.forms.map((form) => ({ form, url: entry.url, kind: entry.kind })),
      )
      .filter((entry) => isInquiryForm(entry.form));
    const inquiry = inquiries.find((entry) => entry.kind === "contact") ?? inquiries[0];
    reading.form = inquiry ? toSiteForm(inquiry.form, inquiry.url) : null;
    reading.formByScript =
      !inquiry &&
      this.read.some(
        (entry) =>
          entry.kind === "contact" && entry.page.forms.length === 0 && entry.page.formScriptMarks,
      );
  }
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Whether a form is the inquiry form, on positive evidence: an email field and a message field,
 * and none of the marks of another form: a password field, a search, a newsletter, a finance or
 * credit application, a trade-in or appraisal.
 */
export function isInquiryForm(form: PageForm): boolean {
  if (!form.hasEmail || !form.hasMessage || form.hasPassword || form.searchMarked) {
    return false;
  }
  return !NEWSLETTER.test(form.words) && !FINANCE.test(form.words) && !TRADE.test(form.words);
}

function toSiteForm(form: PageForm, url: string): SiteForm {
  const fields: FormField[] = form.fields.map((field) => ({ ...field }));
  return { url, fields, complete: form.complete, challenge: form.challenge };
}

/** An address the dealer channel can write to, lower case, or undefined. */
function writable(address: string): string | undefined {
  const lower = address.toLowerCase();
  const [local, domain] = lower.split("@") as [string, string | undefined];
  if (
    !domain ||
    lower.length > 254 ||
    /\.\./.test(lower) ||
    /^[.]|[.]$/.test(local) ||
    domain.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    !/\.[a-z]{2,24}$/.test(domain)
  ) {
    return undefined;
  }
  const fault = emailFault({
    from: "q-check@deals.example.org",
    to: lower,
    counterparty: "dealer",
    subject: "x",
    text: "x",
  });
  return fault ? undefined : lower;
}

const localKey = (address: string) => (address.split("@")[0] ?? "").replace(/[._-]/g, "");
const domainOf = (address: string) => address.split("@")[1] ?? "";

/** The number of single-character edits from one text to another, up to a small bound. */
function editsBetween(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) {
    return 4;
  }
  let previous = Array.from({ length: b.length + 1 }, (_, at) => at);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

/**
 * Whether an address's domain reads as a misprint of another domain the pages use more often:
 * within two edits of it, or the same name under another ending. Printed staff addresses carry
 * such mistakes (the research, Part 2), and a misprinted address bounces.
 */
function looksMisprinted(address: string, counts: Map<string, number>): boolean {
  const domain = domainOf(address);
  const mine = counts.get(domain) ?? 0;
  const stem = (value: string) => value.slice(0, value.lastIndexOf("."));
  for (const [other, count] of counts) {
    if (other === domain || count <= mine) {
      continue;
    }
    if (editsBetween(domain, other) <= 2 || stem(domain) === stem(other)) {
      return true;
    }
  }
  return false;
}

/**
 * The address taken, in order of preference: (1) a visible address presented as the sales
 * contact, by its local part or by its own label or link being one of the fixed sales labels,
 * when nothing beside it names another department; (2) a visible address that is the one address
 * of a staff entry (the nearest item of a repeated structure) holding exactly one internet-sales
 * title. Nothing else is taken: not info@ or another department, not a person with another title,
 * not an address with no title beside it, not a free-mail address as a person's.
 */
function chooseAddress(read: readonly { page: Page; url: string }[]): SiteAddress | null {
  const all = read.flatMap((entry) =>
    entry.page.addresses.map((seen) => ({ seen, url: entry.url })),
  );
  const counts = new Map<string, number>();
  for (const address of new Set(all.map((entry) => entry.seen.address))) {
    const domain = domainOf(address);
    counts.set(domain, (counts.get(domain) ?? 0) + 1);
  }
  const usable = (seen: SeenAddress) => {
    const checked = writable(seen.address);
    if (
      !checked ||
      NOT_SALES_LOCAL_PARTS.includes(localKey(checked)) ||
      looksMisprinted(checked, counts)
    ) {
      return undefined;
    }
    return checked;
  };
  for (const { seen, url } of all) {
    const address = usable(seen);
    if (
      address &&
      !seen.otherDepartment &&
      (SALES_LOCAL_PARTS.includes(localKey(address)) || seen.salesLabel)
    ) {
      return { address, kind: "role", sourceUrl: url, title: null };
    }
  }
  for (const { seen, url } of all) {
    const address = usable(seen);
    if (!address || FREE_MAIL.has(domainOf(address)) || !seen.staffTitle) {
      continue;
    }
    // The title in its one written form, and never a name beside it.
    return { address, kind: "internet_sales_staff", sourceUrl: url, title: seen.staffTitle };
  }
  return null;
}
