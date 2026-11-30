// What a reading of a dealer's own site found (docs/dealers.md, "Reading a dealer's own site").
// The reader itself is a piece of its own; this file holds the result it hands back, which the
// dealer list stores once for the dealer (storeSiteReading in src/dealers/directory.ts), and the
// two questions the evidence the pass records asks of it. The types are written exactly as the
// reader's piece declares them, so the two files merge into one.

export interface SiteReading {
  /** read: at least the home page was read. refused: the site said no. unreadable: it could not be read for another reason. */
  state: "read" | "refused" | "unreadable";
  /** For refused and unreadable: where it stopped, and why, in fixed words. */
  stoppedAt: "robots" | "home" | "later_page" | null;
  reason: string | null;
  /** The pages that were read, in order, at most three. */
  pages: readonly string[];
  /** A sales address a visitor can see, when there is one. */
  address: {
    address: string;
    kind: "role" | "internet_sales_staff";
    sourceUrl: string;
    title: string | null;
  } | null;
  /** The inquiry form, when the page's own HTML shows one. */
  form: { url: string; fields: readonly FormField[]; challenge: boolean } | null;
  /** True when a page seems to build its form by script, so the HTML shows none. */
  formByScript: boolean;
  /** The maker of the site, as the pages state it, from a fixed list of names; or null. */
  siteMaker: string | null;
  /** True when an address was seen only in the page's data and so was not taken. Counted, never stored. */
  hiddenAddressSeen: boolean;
  readAt: Date;
}

export interface FormField {
  kind:
    | "first_name"
    | "last_name"
    | "full_name"
    | "email"
    | "phone"
    | "zip"
    | "message"
    | "consent"
    | "other";
  /** The field's visible label, cleaned and capped. */
  label: string;
  required: boolean;
}

/** A fact the three pages may or may not show: true, false, or "unknown" when they cannot say. */
export type SiteFact = boolean | "unknown";

/**
 * Whether the dealer's site has an inquiry form, as far as the reading shows. A form found in the
 * HTML is true whatever else happened. A site read with no form in its HTML is false, unless a
 * page seemed to build one by script, which the reader cannot see: then unknown. A site that
 * refused or could not be read says nothing either way.
 */
export function hasInquiryForm(reading: SiteReading): SiteFact {
  if (reading.form !== null) {
    return true;
  }
  if (reading.state !== "read") {
    return "unknown";
  }
  return reading.formByScript ? "unknown" : false;
}

/**
 * Whether the inquiry form demands a phone number: true when it has a phone field marked
 * required, false when it has a form and no such field, or no form at all. Unknown whenever
 * hasInquiryForm is. A required field that only a script enforces is not seen (a known limit).
 */
export function formDemandsPhone(reading: SiteReading): SiteFact {
  const form = hasInquiryForm(reading);
  if (form !== true) {
    return form;
  }
  return (reading.form?.fields ?? []).some((field) => field.kind === "phone" && field.required);
}
