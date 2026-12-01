// Reading a dealer's own site (docs/dealers.md, "Reading a dealer's own site"): what one reading
// found, and the seam a reader is built behind. The real reader is own-site.ts; the stand-in for
// tests and the demo is fake-site.ts, which only the app's wiring names.
//
// A reading is evidence about how a dealer can be reached: a sales address a visitor can see,
// the inquiry form and what it asks for, who made the site, and whether the site refused. The
// form is read as evidence and never submitted. Storing a reading, once for a dealer, is a later
// piece's; nothing here keeps one.

/** What kind of field an inquiry form asks for, from fixed lists. */
export type FormFieldKind =
  | "first_name"
  | "last_name"
  | "full_name"
  | "email"
  | "phone"
  | "zip"
  | "message"
  | "consent"
  | "other";

export interface FormField {
  kind: FormFieldKind;
  /**
   * For a field of kind "other" only: its visible label, cleaned and cut to 40 characters, so a
   * reading holds no more of the page's words than says what the field asks. Null otherwise.
   */
  label: string | null;
  /** Required by the HTML as it is served: the attribute or aria-required. */
  required: boolean;
}

export interface SiteAddress {
  /** Lower case, in the form the dealer channel writes to. */
  address: string;
  /** role: a published sales address; internet_sales_staff: one beside an internet-sales title. */
  kind: "role" | "internet_sales_staff";
  /** The page it was read on, without its query or fragment. */
  sourceUrl: string;
  /** For internet_sales_staff: the title's words, from a fixed form. Never a person's name. */
  title: string | null;
}

export interface SiteForm {
  /** The page the form is on, without its query or fragment. */
  url: string;
  fields: readonly FormField[];
  /** False when the form had more fields than are read: what it demands is then not known. */
  complete: boolean;
  /** True when the form or its page loads a known challenge script. Recorded, never acted on. */
  challenge: boolean;
}

/** Where a reading that did not finish stopped. */
export type SiteStep = "robots" | "home" | "later_page";

export interface SiteReading {
  /**
   * read: the home page was read, and no page refused. refused: the site said no, at the step
   * named (a refusal on a later page keeps what the earlier pages showed). unreadable: it could
   * not be read for another reason, at the step named.
   */
  state: "read" | "refused" | "unreadable";
  stoppedAt: SiteStep | null;
  /** For refused and unreadable: why, in fixed words (SITE_REASONS). */
  reason: string | null;
  /**
   * The pages that were read, in order, at most three, as each was finally answered, without
   * their query or fragment.
   */
  pages: readonly string[];
  /** A sales address a visitor can see, when there is one. */
  address: SiteAddress | null;
  /** The inquiry form, when a page's own HTML shows one. */
  form: SiteForm | null;
  /** True when a contact page seems to build its form by script, so its HTML shows none. */
  formByScript: boolean;
  /** The maker of the site, from a fixed list of names (SITE_MAKERS), or null. */
  siteMaker: string | null;
  /** True when an address was seen only where a visitor cannot see it, and so was not taken. */
  hiddenAddressSeen: boolean;
  readAt: Date;
}

export interface DealerSiteReader {
  readonly name: string;
  /**
   * Reads one dealer's own site. Never throws for anything the site does: it answers. A `signal`
   * that aborts stops the reading where it is: no further request is made, the one in flight is
   * let go, and the answer is not a reading of the site (the caller that aborted keeps none).
   */
  read(site: { website: string }, options?: { signal?: AbortSignal }): Promise<SiteReading>;
}

/** The makers of dealer sites the reader names, in the order they are tried. */
export const SITE_MAKERS = [
  "Dealer.com",
  "DealerOn",
  "Dealer Inspire",
  "Team Velocity",
  "Sincro or CDK",
  "Dealer eProcess",
  "Jazel",
  "DealerSync",
  "DealerCarSearch",
  "Carsforsale.com",
  "Automatrix",
  "SavvyDealer",
  "eBizAutos",
  "DealerCenter",
  "WordPress",
] as const;

/** Why a reading stopped, in fixed words. A later text to the buyer or a record is built from these. */
export const SITE_REASONS = {
  notHttps: "the website is not an https address on the public web",
  notPublic: "the site's name does not lead to an address on the public web",
  noName: "the site's name could not be looked up",
  robotsForbids: "the site's robots file does not allow the pages to be read",
  robotsRefused: "the site refused its robots file",
  robotsFailed: "the site's robots file could not be read",
  robotsTooComplex: "the site's robots file is larger or more tangled than the most that is read",
  refused: "the site refused the page",
  challenge: "the site answered with a check meant to stop automated readers",
  failed: "the page could not be read: the site failed or did not answer in time",
  tooLarge: "the page is larger than the most that is read",
  tooComplex: "the page is built more deeply or more densely than the most that is read",
  compressed: "the site answered in a compressed form, which is not read",
  notHtml: "the page is not an HTML page",
  redirectAway: "the page sent the reader to another site, or to an address that is not https",
  tooManyRedirects: "the page sent the reader on more than twice",
  repeated: "the page sent the reader back to an address already asked for",
  other: "the site could not be read",
} as const;

/**
 * Words no agent name of ours may hold anywhere, in any case: the names browsers, search engines,
 * other crawlers and common tools give themselves. The reader says what it is and never borrows
 * another's name, so a site's rules for those never apply to it by mistake.
 */
export const AGENT_NAME_REFUSED_WORDS = [
  "mozilla",
  "chrome",
  "chromium",
  "safari",
  "firefox",
  "edg",
  "opera",
  "applewebkit",
  "gecko",
  "googlebot",
  "bingbot",
  "msnbot",
  "yandex",
  "baiduspider",
  "duckduckbot",
  "slurp",
  "applebot",
  "facebookexternalhit",
  "ahrefsbot",
  "semrushbot",
  "petalbot",
  "gptbot",
  "ccbot",
  "curl",
  "wget",
  "python",
  "node",
] as const;

/** One product token and its version, then one parenthesised https address, and nothing else. */
const AGENT_NAME =
  /^([A-Za-z][A-Za-z0-9-]{1,30})\/([0-9]{1,4}(?:\.[0-9]{1,4}){0,3}) \(\+([^\s()]{12,200})\)$/;

/**
 * What is wrong with an agent name for the reader of dealers' sites, in fixed words, or undefined
 * when it is one: the shape "AmbaronBot/1.0 (+https://ambaron.ai/bot)", an address that parses
 * as https with a host and no credentials, none of AGENT_NAME_REFUSED_WORDS, and not ambaron.com.
 * The settings check and the reader's constructor both use this one test.
 */
export function agentNameFault(value: string): string | undefined {
  const match = AGENT_NAME.exec(value);
  if (!match) {
    return "must be one product token and its version, then (+https://...) and nothing else";
  }
  const lower = value.toLowerCase();
  if (AGENT_NAME_REFUSED_WORDS.some((word) => lower.includes(word))) {
    return "must be our own name, not a browser's, a search engine's, another crawler's or a tool's";
  }
  if (/ambaron\.com/.test(lower)) {
    return "must not name ambaron.com";
  }
  const address = match[3] ?? "";
  if (!URL.canParse(address)) {
    return "must give an https address that parses";
  }
  const url = new URL(address);
  if (
    url.protocol !== "https:" ||
    !url.hostname.includes(".") ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== ""
  ) {
    return "must give an https address with a host name, no credentials and no port";
  }
  return undefined;
}

/** The product token of an agent name agentNameFault passed: what robots files name it by. */
export function agentToken(value: string): string {
  return AGENT_NAME.exec(value)?.[1] ?? "";
}

/** Whether the reading found an inquiry form in a page's own HTML. */
export function hasInquiryForm(reading: SiteReading): boolean {
  return reading.form !== null;
}

/**
 * Whether the dealer's inquiry form demands a phone number, as far as the pages read show it:
 * true or false from the form's HTML; "unknown" when the page builds its form by script, when
 * no form was found at all, or when the form had more fields than are read and none of those
 * read demands one. A phone field that only a script makes required is not seen.
 */
export function formDemandsPhone(reading: SiteReading): boolean | "unknown" {
  if (!reading.form) {
    return "unknown";
  }
  if (reading.form.fields.some((field) => field.kind === "phone" && field.required)) {
    return true;
  }
  // A form read only in part may demand a phone among the fields not read: never false then.
  return reading.form.complete ? false : "unknown";
}

/** A fact the three pages may or may not show: true, false, or "unknown" when they cannot say. */
export type SiteFact = boolean | "unknown";
