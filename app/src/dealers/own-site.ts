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
  pinnedFetch,
  publicSiteUrl,
  type ResolvedAddress,
  readCapped,
  type SiteFetch,
  type SiteLookup,
  sameSite,
  systemLookup,
} from "./site-net.js";
import { entryOf, type Page, type PageForm, readPage, type SeenAddress } from "./site-page.js";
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
/** A title that reads as internet sales manager or director, and only that. */
export const INTERNET_SALES_TITLE = /\binternet\s+(?:sales\s+)?(?:manager|director)\b/i;
/** The words of a person's title, which make a "sales" label a person's and not the sales desk's. */
const PERSON_TITLE_WORDS =
  /\b(?:consultant|associate|manager|representative|rep|specialist|director|advisor|adviser|professional|executive|agent|guide|coordinator|counselor|expert)\b/i;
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

const NEWSLETTER = /newsletter|subscribe|e-?mail (?:specials|offers|updates)|mailing list/;
const FINANCE =
  /\bssn\b|social.?security|date.?of.?birth|\bdob\b|birth.?date|income|employer|employment|credit.?app|co-?applicant|housing|mortgage|finance application|apply for financing|pre-?approv|pre-?qualif/;
const TRADE = /\bvin\b|odometer|mileage|payoff|trade-?in|value your trade/;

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
}

type Stop = { state: "refused" | "unreadable"; reason: string };
type Got = { body: Uint8Array; contentType: string; url: string };
type Rules = { isAllowed(url: string, ua?: string): boolean | undefined };

export class OwnSiteReader implements DealerSiteReader {
  readonly name = "own-site";
  private readonly fetch: SiteFetch;
  private readonly lookup: SiteLookup;
  private readonly now: () => Date;
  private readonly token: string;

  constructor(private readonly options: OwnSiteOptions) {
    this.fetch = options.fetch ?? pinnedFetch;
    this.lookup = options.lookup ?? systemLookup;
    this.now = options.now ?? (() => new Date());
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
        await new Promise((resolve) => setTimeout(resolve, this.options.pauseMs));
      }
      const checked = publicSiteUrl(at.href);
      if (!checked) {
        return { state: "unreadable", reason: SITE_REASONS.notHttps };
      }
      let found: readonly ResolvedAddress[];
      try {
        found = await this.lookup(checked.hostname);
      } catch {
        return { state: "unreadable", reason: SITE_REASONS.noName };
      }
      // Every address the name leads to must be public, and the request goes to one of them.
      const pinned = found[0];
      if (!pinned || !found.every((entry) => isPublicAddress(entry.address))) {
        return { state: "unreadable", reason: SITE_REASONS.notPublic };
      }
      const answer = await this.request(checked, accept, maxBytes, pinned);
      if ("state" in answer) {
        return answer;
      }
      if (answer.status >= 300 && answer.status < 400 && answer.location !== null) {
        if (redirects >= REDIRECTS_MAX) {
          return { state: "unreadable", reason: SITE_REASONS.tooManyRedirects };
        }
        let next: URL;
        try {
          next = new URL(answer.location, checked);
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
      return { body: answer.body, contentType: answer.contentType, url: checked.href };
    }
  }

  /** One request and what its answer means. Nothing here retries. */
  private async request(
    url: URL,
    accept: string,
    maxBytes: number,
    pinned: ResolvedAddress,
  ): Promise<
    { status: number; location: string | null; body: Uint8Array; contentType: string } | Stop
  > {
    const timeoutMs = this.options.timeoutMs ?? TIMEOUT_MS;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        abort.abort();
        resolve("timeout");
      }, timeoutMs);
    });
    try {
      const work = (async () => {
        const response = await this.fetch(
          url.href,
          {
            method: "GET",
            headers: { "User-Agent": this.options.userAgent, Accept: accept },
            redirect: "manual",
            signal: abort.signal,
          },
          pinned,
        );
        const status = response.status;
        if (status >= 300 && status < 400) {
          await response.body?.cancel();
          return {
            status,
            location: response.headers.get("location"),
            body: new Uint8Array(),
            contentType: "",
          };
        }
        if (status === 401 || status === 403 || status === 429) {
          await response.body?.cancel();
          return { state: "refused" as const, reason: `status:${status}` };
        }
        if (status < 200 || status >= 300) {
          await response.body?.cancel();
          return { state: "unreadable" as const, reason: `status:${status}` };
        }
        const body = await readCapped(response, maxBytes);
        if (!body) {
          return { state: "unreadable" as const, reason: SITE_REASONS.tooLarge };
        }
        return {
          status,
          location: null,
          body,
          contentType: (response.headers.get("content-type") ?? "").toLowerCase(),
        };
      })();
      const answer = await Promise.race([work, tooLong]);
      if (answer === "timeout") {
        work.catch(() => {});
        return { state: "unreadable", reason: SITE_REASONS.failed };
      }
      return answer;
    } catch {
      return { state: "unreadable", reason: SITE_REASONS.failed };
    } finally {
      clearTimeout(timer);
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
    if (got.contentType.includes("html")) {
      // A challenge served in the robots file's place is a refusal; any other HTML is no rules.
      return readPage(text, got.url).isChallenge
        ? { state: "refused", reason: SITE_REASONS.challenge }
        : null;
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
    if (!/^(?:text\/html|application\/xhtml\+xml)\b/.test(got.contentType)) {
      if (step === "home") {
        this.stop(step, { state: "unreadable", reason: SITE_REASONS.notHtml });
      }
      return undefined;
    }
    const page = readPage(new TextDecoder().decode(got.body), got.url);
    if (page.isChallenge) {
      this.stop(step, { state: "refused", reason: SITE_REASONS.challenge });
      return "refused";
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
    for (const link of home.links) {
      let url: URL;
      try {
        url = new URL(link.url);
      } catch {
        continue;
      }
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
    const inquiry = this.read
      .flatMap((entry) => entry.page.forms.map((form) => ({ form, url: entry.url })))
      .find((entry) => isInquiryForm(entry.form));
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

/** Whether a form is the inquiry form: an email field and a message or name, and none of the others. */
export function isInquiryForm(form: PageForm): boolean {
  if (!form.hasEmail || !(form.hasMessage || form.hasName) || form.searchMarked) {
    return false;
  }
  const words = `${form.ownWords} ${form.fieldKeys}`;
  return !NEWSLETTER.test(form.ownWords) && !FINANCE.test(words) && !TRADE.test(words);
}

function toSiteForm(form: PageForm, url: string): SiteForm {
  const fields: FormField[] = form.fields.map((field) => ({ ...field }));
  return { url, fields, challenge: form.challenge };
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

/** Whether an address's own link or label says it is the sales desk's, not a person's. */
function saysSales(seen: SeenAddress): boolean {
  return [seen.linkText, seen.label].some(
    (words) => /\bsales\b/i.test(words) && !PERSON_TITLE_WORDS.test(words),
  );
}

/**
 * The address taken, in order of preference: (1) a visible address presented as the sales
 * contact, by its local part or its own link's or label's words; (2) a visible address in the
 * same staff entry as an internet-sales title, the smallest element holding that title and
 * exactly one address. Nothing else is taken: not info@ or another department, not a person
 * with another title, not an address with no title beside it.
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
  const usable = (address: string) => {
    const checked = writable(address);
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
    const address = usable(seen.address);
    if (address && (SALES_LOCAL_PARTS.includes(localKey(address)) || saysSales(seen))) {
      return { address, kind: "role", sourceUrl: url, title: null };
    }
  }
  for (const { seen, url } of all) {
    const address = usable(seen.address);
    if (!address || FREE_MAIL.has(domainOf(address))) {
      continue;
    }
    const title = staffTitle(seen);
    if (title) {
      return { address, kind: "internet_sales_staff", sourceUrl: url, title };
    }
  }
  return null;
}

/** The internet-sales title of the staff entry an address stands in, in a fixed form, or null. */
function staffTitle(seen: SeenAddress): string | null {
  for (let at = seen.element; at; at = at.parent as typeof at) {
    if (!("attribs" in at)) {
      return null;
    }
    const entry = entryOf(at);
    if (entry.addresses.size > 1) {
      return null;
    }
    const match = INTERNET_SALES_TITLE.exec(entry.text);
    if (match && entry.addresses.has(seen.address)) {
      // The title's own words, in one form, and never a name beside them.
      return match[0]
        .toLowerCase()
        .split(/\s+/)
        .map((word) => `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`)
        .join(" ");
    }
  }
  return null;
}
