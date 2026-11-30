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
 * at most three pages of the dealer's own site, one request at a time with a pause between, each
 * address held to the public web before the request and after every redirect, and each request
 * made to an address that was checked. A refusal is an answer: it is recorded with its step, and
 * nothing is tried again or around it. It reads what a visitor can see and runs no script.
 *
 * Read for it on 2026-11-29: RFC 9309 (the robots exclusion protocol) for how a robots file is
 * read and what its answers mean, and the README of robots-parser for how it matches an agent.
 */

import robotsModule from "robots-parser";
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
import { emailFault } from "./types.js";

// robots-parser is a CommonJS module whose own types call its export a default one: under
// Node's ES modules the default import is the function itself, under some loaders it sits on
// .default. Either way the same function is called.
const robotsParser = ((robotsModule as unknown as { default?: unknown }).default ??
  robotsModule) as unknown as (url: string, text: string) => Rules;

/** The most pages read on one site. */
export const SITE_PAGES_MAX = 3;
/** The most redirects followed for one request. */
const REDIRECTS_MAX = 2;
/** The largest robots file read. RFC 9309 asks a reader to take at least 500 KiB. */
const ROBOTS_MAX_BYTES = 512 * 1024;
/** How long one request may take, its body included. */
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
/** Free mail domains: an address on one is taken only as a published sales address. */
const FREE_MAIL = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "ymail.com",
  "hotmail.com",
  "outlook.com",
  "live.com",
  "msn.com",
  "aol.com",
  "icloud.com",
  "me.com",
  "comcast.net",
  "att.net",
  "proton.me",
  "protonmail.com",
]);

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
type Got = { body: Uint8Array; contentType: string | null; url: string };
/** What one request came back with. */
type Answer =
  | { kind: "stop"; stop: Stop }
  | { kind: "status"; status: number; location: string | null }
  | { kind: "body"; status: number; contentType: string | null; body: Uint8Array };
type Rules = { isAllowed(url: string, ua?: string): boolean | undefined };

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

  async read(site: { website: string }): Promise<SiteReading> {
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
      await new Visit(this, site.website, reading).run();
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

  /** For Visit: one request, through the checks, with redirects followed by hand. */
  async get(
    url: URL,
    accept: string,
    maxBytes: number,
    first: boolean,
    /** Asked before a redirect is followed: the robots rules of where it leads. */
    mayFollow: (next: URL) => Promise<Stop | undefined> = async () => undefined,
  ): Promise<Got | Stop> {
    let at = url;
    for (let redirects = 0; ; redirects += 1) {
      if (!first || redirects > 0) {
        await this.sleep(this.options.pauseMs);
      }
      const answer = await this.once(at, accept, maxBytes);
      if (answer.kind === "stop") {
        return answer.stop;
      }
      if (answer.kind === "status") {
        const { status, location } = answer;
        if (status >= 300 && status < 400 && location !== null) {
          if (redirects >= REDIRECTS_MAX) {
            return { state: "unreadable", reason: SITE_REASONS.tooManyRedirects };
          }
          let next: URL;
          try {
            next = new URL(location, at);
          } catch {
            return { state: "unreadable", reason: SITE_REASONS.redirectAway };
          }
          if (next.protocol !== "https:" || !sameSite(next.hostname, url.hostname)) {
            return { state: "unreadable", reason: SITE_REASONS.redirectAway };
          }
          next.hash = "";
          // The page it leads to is read only when that host's robots rules allow it too.
          const held = await mayFollow(next);
          if (held) {
            return held;
          }
          at = next;
          continue;
        }
        return status === 401 || status === 403 || status === 429
          ? { state: "refused", reason: `status:${status}` }
          : { state: "unreadable", reason: `status:${status}` };
      }
      return { body: answer.body, contentType: answer.contentType, url: at.href };
    }
  }

  /**
   * One request and what came back, inside one deadline that covers the name's lookup, the
   * connection, the headers and the body: the address held to the public web, its name looked up
   * and every address it leads to checked, one dispatch to a checked address, and the body read
   * under the cap. A lookup that answers after the deadline dispatches nothing. Nothing here
   * retries, a status is decided before anything is cleaned up, and the connection is let go on
   * every way out.
   */
  async once(url: URL, accept: string, maxBytes: number): Promise<Answer> {
    const checked = publicSiteUrl(url.href);
    if (!checked) {
      return { kind: "stop", stop: { state: "unreadable", reason: SITE_REASONS.notHttps } };
    }
    const failed: Answer = {
      kind: "stop",
      stop: { state: "unreadable", reason: SITE_REASONS.failed },
    };
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => {
        abort.abort();
        resolve("late");
      }, this.options.timeoutMs ?? TIMEOUT_MS);
    });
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

/** One reading of one site: the robots files, the pages, and what is chosen from them. */
class Visit {
  private requests = 0;
  private readonly robots = new Map<string, Rules | null | Stop>();
  private readonly read: { page: Page; url: string; kind: string }[] = [];

  constructor(
    private readonly reader: OwnSiteReader,
    private readonly website: string,
    private readonly reading: SiteReading,
  ) {}

  private stop(step: SiteStep, stop: Stop): void {
    this.reading.state = stop.state;
    this.reading.stoppedAt = step;
    this.reading.reason = stop.reason.startsWith("status:")
      ? stop.state === "refused"
        ? step === "robots"
          ? SITE_REASONS.robotsRefused
          : SITE_REASONS.refused
        : step === "robots"
          ? SITE_REASONS.robotsFailed
          : SITE_REASONS.failed
      : step === "robots" && stop.reason === SITE_REASONS.failed
        ? SITE_REASONS.robotsFailed
        : stop.reason;
  }

  private async get(
    url: URL,
    accept: string,
    maxBytes: number,
    mayFollow?: (next: URL) => Promise<Stop | undefined>,
  ): Promise<Got | Stop> {
    const first = this.requests === 0;
    this.requests += 1;
    return this.reader.get(url, accept, maxBytes, first, mayFollow);
  }

  /** A redirect of a page is followed only where the robots rules of its host allow it. */
  private readonly mayFollow = async (next: URL): Promise<Stop | undefined> => {
    const may = await this.allowed(next);
    return may === true
      ? undefined
      : may === false
        ? { state: "refused", reason: SITE_REASONS.robotsForbids }
        : may;
  };

  /** The robots rules for a host, read once: null means none (a 404), a Stop means do not read. */
  private async robotsFor(host: string): Promise<Rules | null | Stop> {
    const kept = this.robots.get(host);
    if (kept !== undefined) {
      return kept;
    }
    const found = await this.fetchRobots(host);
    this.robots.set(host, found);
    return found;
  }

  private async fetchRobots(host: string): Promise<Rules | null | Stop> {
    const url = new URL(`https://${host}/robots.txt`);
    const got = await this.get(url, "text/plain", ROBOTS_MAX_BYTES);
    if ("state" in got) {
      // A robots file that is not there is no rules (RFC 9309, "unavailable").
      return got.reason === "status:404" || got.reason === "status:410" ? null : got;
    }
    const text = new TextDecoder().decode(got.body);
    if (mediaType(got.contentType).includes("html")) {
      // A challenge served in the robots file's place is a refusal; any other HTML is no rules.
      return bodyShowsChallenge(text) ? { state: "refused", reason: SITE_REASONS.challenge } : null;
    }
    return robotsParser(url.href, text);
  }

  /** Whether the robots rules let our agent and every agent read this page. */
  private async allowed(page: URL): Promise<boolean | Stop> {
    const rules = await this.robotsFor(page.hostname);
    if (rules && "state" in rules) {
      return rules;
    }
    if (!rules) {
      return true;
    }
    const { token } = this.reader.agent;
    return rules.isAllowed(page.href, token) === true && rules.isAllowed(page.href, "*") === true;
  }

  async run(): Promise<void> {
    const site = publicSiteUrl(this.website);
    if (!site) {
      this.stop("home", { state: "unreadable", reason: SITE_REASONS.notHttps });
      return;
    }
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
    for (const next of this.nextPages(first)) {
      if (this.reading.pages.length >= SITE_PAGES_MAX) {
        break;
      }
      const url = new URL(next.url);
      const may = await this.allowed(url);
      if (may !== true) {
        if (may !== false && may.state === "refused") {
          this.stop("later_page", may);
          break;
        }
        // A page the rules keep from us, or another host's rules we could not read: not read.
        continue;
      }
      const read = await this.page(url, next.kind);
      if (read === "refused") {
        break;
      }
    }
    this.choose();
  }

  /** Reads one page. Undefined when the home page stopped the reading; "refused" on a refusal. */
  private async page(url: URL, kind: string): Promise<Page | "refused" | undefined> {
    const step: SiteStep = kind === "home" ? "home" : "later_page";
    const { maxBytes } = this.reader.agent;
    const got = await this.get(url, "text/html", maxBytes, this.mayFollow);
    if ("state" in got) {
      if (got.state === "refused" || step === "home") {
        this.stop(step, got);
        return got.state === "refused" ? "refused" : undefined;
      }
      return undefined;
    }
    // The media type exactly, its parameters aside: "text/html-extra" is not HTML.
    if (!["text/html", "application/xhtml+xml"].includes(mediaType(got.contentType))) {
      if (step === "home") {
        this.stop(step, { state: "unreadable", reason: SITE_REASONS.notHtml });
      }
      return undefined;
    }
    const page = readPage(new TextDecoder().decode(got.body));
    if (page.isChallenge) {
      this.stop(step, { state: "refused", reason: SITE_REASONS.challenge });
      return "refused";
    }
    if (page.unreadable) {
      // A page over the bounds of the work given to it is not read; nothing of it is kept.
      if (step === "home") {
        this.stop(step, { state: "unreadable", reason: page.unreadable });
      }
      return undefined;
    }
    this.reading.pages = [...this.reading.pages, got.url];
    this.read.push({ page, url: got.url, kind });
    return page;
  }

  /** At most two more pages from the home page's own links: a contact page and a staff page first. */
  private nextPages(home: Page): { url: string; kind: string }[] {
    const homeUrl = this.reading.pages[0] ?? "";
    const host = new URL(homeUrl).hostname;
    const byKind = new Map<string, string>();
    // Relative links are resolved against the page's base element when it has one.
    let base = new URL(homeUrl);
    if (home.base !== null && URL.canParse(home.base, homeUrl)) {
      base = new URL(home.base, homeUrl);
    }
    for (const link of home.links) {
      let url: URL;
      try {
        url = new URL(link.href, base);
      } catch {
        continue;
      }
      url.hash = "";
      if (url.protocol !== "https:" || !sameSite(url.hostname, host) || url.href === homeUrl) {
        continue;
      }
      const words = `${link.text} ${decodeURIComponentSafe(url.pathname)}`.toLowerCase();
      for (const { kind, test } of PAGE_KINDS) {
        if (!byKind.has(kind) && test.test(words)) {
          byKind.set(kind, url.href);
          break;
        }
      }
    }
    const chosen: { url: string; kind: string }[] = [];
    for (const kind of ["contact", "staff", "about", "sales"]) {
      const url = byKind.get(kind);
      if (url && !chosen.some((entry) => entry.url === url) && chosen.length < SITE_PAGES_MAX - 1) {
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
