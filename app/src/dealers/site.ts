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
  /** The field's visible label, cleaned and capped. */
  label: string;
  /** Required by the HTML as it is served: the attribute or aria-required. */
  required: boolean;
}

export interface SiteAddress {
  /** Lower case, in the form the dealer channel writes to. */
  address: string;
  /** role: a published sales address; internet_sales_staff: one beside an internet-sales title. */
  kind: "role" | "internet_sales_staff";
  /** The page it was read on. */
  sourceUrl: string;
  /** For internet_sales_staff: the title's words, from a fixed form. Never a person's name. */
  title: string | null;
}

export interface SiteForm {
  /** The page the form is on. */
  url: string;
  fields: readonly FormField[];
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
  /** The pages that were read, in order, at most three, as each was finally answered. */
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
  /** Reads one dealer's own site. Never throws for anything the site does: it answers. */
  read(site: { website: string }): Promise<SiteReading>;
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
  refused: "the site refused the page",
  challenge: "the site answered with a check meant to stop automated readers",
  failed: "the page could not be read: the site failed or did not answer in time",
  tooLarge: "the page is larger than the most that is read",
  notHtml: "the page is not an HTML page",
  redirectAway: "the page sent the reader to another site, or to an address that is not https",
  tooManyRedirects: "the page sent the reader on more than twice",
  other: "the site could not be read",
} as const;

/** Whether the reading found an inquiry form in a page's own HTML. */
export function hasInquiryForm(reading: SiteReading): boolean {
  return reading.form !== null;
}

/**
 * Whether the dealer's inquiry form demands a phone number, as far as the pages read show it:
 * true or false from the form's HTML; "unknown" when the page builds its form by script, or
 * when no form was found at all. A phone field that only a script makes required is not seen.
 */
export function formDemandsPhone(reading: SiteReading): boolean | "unknown" {
  if (!reading.form) {
    return "unknown";
  }
  return reading.form.fields.some((field) => field.kind === "phone" && field.required);
}
