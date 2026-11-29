// What one page of a dealer's own site shows, read from its HTML with htmlparser2 (never a
// regular expression over raw HTML for its structure): the links a visitor can follow, the
// addresses a visitor can see, whether an address was there only where a visitor cannot see it,
// the forms, the marks of a challenge or of a form built by script, and the maker of the site.
// No script is run. What is chosen from all of it is own-site.ts's.

import type { ChildNode, Document, Element } from "domhandler";
import { isComment, isTag, isText } from "domhandler";
import { parseDocument } from "htmlparser2";
import { cleanLabel } from "../core/clean.js";
import type { FormField, FormFieldKind } from "./site.js";
import { SITE_MAKERS } from "./site.js";

/** An address as it appears in visible text or a mailto link. Checked later, not here. */
const ADDRESS_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

/** Elements whose content no visitor sees as text on the page. */
const UNSEEN_TAGS = new Set(["head", "script", "style", "noscript", "template", "meta", "title"]);

/** The most of a page's links, addresses and fields that are looked at. */
const LINKS_MAX = 500;
const ADDRESSES_MAX = 300;
const FIELDS_MAX = 40;

/** A link a visitor can follow, resolved against the page. */
export interface PageLink {
  url: string;
  text: string;
}

/** An address a visitor can see, with where it stands. */
export interface SeenAddress {
  /** Lower case, as printed: not yet checked. */
  address: string;
  /** The words of its own link, when it is a link. */
  linkText: string;
  /** The words of the element it stands in, when they are short. */
  label: string;
  /** Its element, for finding the staff entry it belongs to. */
  element: Element;
  fromMailto: boolean;
}

export interface PageForm {
  fields: FormField[];
  /** The form's own words, id, class and action, lower case: what its kind is judged from. */
  ownWords: string;
  /** The fields' names, ids, autocompletes and labels, lower case. */
  fieldKeys: string;
  hasEmail: boolean;
  hasMessage: boolean;
  hasName: boolean;
  searchMarked: boolean;
  /** True when the form or its page loads a known challenge script. */
  challenge: boolean;
}

export interface Page {
  document: Document;
  title: string;
  /** The page is a challenge meant to stop automated readers (fixed markers). */
  isChallenge: boolean;
  links: PageLink[];
  addresses: SeenAddress[];
  /** An address appeared only where a visitor cannot see it, or behind a script. */
  hiddenAddressSeen: boolean;
  forms: PageForm[];
  /** Marks of a form a script builds: an empty element named for a form, a form script. */
  formScriptMarks: boolean;
  siteMaker: string | null;
}

/** Titles of the pages that challenge services serve instead of the page asked for. */
const CHALLENGE_TITLES = ["just a moment...", "access denied", "attention required"];
/** Paths and hosts of the scripts such a page loads instead of the page asked for. */
const CHALLENGE_SCRIPTS = [
  "/cdn-cgi/challenge-platform/",
  "/_sec/cp_challenge/",
  "captcha-delivery.com",
  "captcha.px-cdn.net",
];
/** Scripts and marks of a challenge on a form: reCAPTCHA, hCaptcha, Turnstile. */
const FORM_CHALLENGE_SCRIPTS = [
  "google.com/recaptcha",
  "gstatic.com/recaptcha",
  "recaptcha.net",
  "hcaptcha.com",
  "challenges.cloudflare.com/turnstile",
];
const FORM_CHALLENGE_CLASSES = ["g-recaptcha", "h-captcha", "cf-turnstile"];
/** How a page protects an address so that only a script shows it (Cloudflare's, the common one). */
const PROTECTED_ADDRESS_MARKS = ["/cdn-cgi/l/email-protection", "__cf_email__"];

/**
 * The marks of each maker in SITE_MAKERS: words in the footer or the generator, and the hosts of
 * the scripts it serves. Written from what dealer sites commonly show, not read from the makers.
 */
const MAKER_MARKS: Readonly<
  Record<(typeof SITE_MAKERS)[number], { words: RegExp; hosts: string[]; paths?: string[] }>
> = {
  "Dealer.com": { words: /\bdealer\.com\b/, hosts: ["dealer.com"] },
  DealerOn: { words: /\bdealeron\b/, hosts: ["dealeron.com"] },
  "Dealer Inspire": { words: /\bdealer\s*inspire\b/, hosts: ["dealerinspire.com"] },
  "Team Velocity": {
    words: /\bteam\s*velocity\b/,
    hosts: ["teamvelocitymarketing.com", "teamvelocity.com"],
  },
  "Sincro or CDK": {
    words: /\b(?:sincro|cdk\s+global)\b/,
    hosts: ["sincrodigital.com", "cdkglobal.com"],
  },
  "Dealer eProcess": { words: /\bdealer\s*e-?process\b/, hosts: ["dealereprocess.com"] },
  Jazel: { words: /\bjazel\b/, hosts: ["jazelauto.com", "jazel.com"] },
  DealerSync: { words: /\bdealersync\b/, hosts: ["dealersync.com"] },
  DealerCarSearch: { words: /\bdealer\s*car\s*search\b/, hosts: ["dealercarsearch.com"] },
  "Carsforsale.com": { words: /\bcarsforsale\.com\b/, hosts: ["carsforsale.com"] },
  Automatrix: { words: /\bautomatrix\b/, hosts: ["automatrix.com", "automatrixcrm.com"] },
  SavvyDealer: { words: /\bsavvy\s*dealer\b/, hosts: ["savvydealer.com"] },
  eBizAutos: { words: /\bebizautos\b/, hosts: ["ebizautos.com"] },
  DealerCenter: { words: /\bdealer\s*center\b/, hosts: ["dealercenter.net", "dealercenter.com"] },
  WordPress: { words: /\bwordpress\b/, hosts: [], paths: ["/wp-content/", "/wp-includes/"] },
};

function attr(element: Element, name: string): string {
  return element.attribs[name] ?? "";
}

/** Whether an element, and so all it holds, is kept from a visitor's sight in the HTML itself. */
function isHidden(element: Element): boolean {
  if (UNSEEN_TAGS.has(element.name)) {
    return true;
  }
  if (
    element.attribs.hidden !== undefined ||
    attr(element, "aria-hidden").toLowerCase() === "true"
  ) {
    return true;
  }
  if (element.name === "input" && attr(element, "type").toLowerCase() === "hidden") {
    return true;
  }
  const style = attr(element, "style").toLowerCase().replace(/\s+/g, "");
  return style.includes("display:none") || style.includes("visibility:hidden");
}

/** The visible words an element holds, joined by single spaces. */
function visibleText(node: ChildNode): string {
  const words: string[] = [];
  const walk = (at: ChildNode) => {
    if (isText(at)) {
      words.push(at.data);
    } else if (isTag(at) && !isHidden(at)) {
      for (const child of at.children) {
        walk(child);
      }
    }
  };
  walk(node);
  return words.join(" ").replace(/\s+/g, " ").trim();
}

function every(
  document: { children: ChildNode[] },
  test: (element: Element) => boolean,
): Element[] {
  const found: Element[] = [];
  const walk = (nodes: readonly ChildNode[]) => {
    for (const node of nodes) {
      if (isTag(node)) {
        if (test(node)) {
          found.push(node);
        }
        walk(node.children);
      }
    }
  };
  walk(document.children);
  return found;
}

/** Whether a node, or any element it stands in, is hidden. */
function inHidden(node: ChildNode): boolean {
  for (let at: ChildNode | null = node; at; at = at.parent as ChildNode | null) {
    if (isTag(at) && isHidden(at)) {
      return true;
    }
  }
  return false;
}

/** Every address in a piece of text, lower-cased. */
function addressesIn(text: string): string[] {
  return (text.match(ADDRESS_IN_TEXT) ?? []).map((found) => found.toLowerCase());
}

/** The address of a mailto link, when its address is one plain address. */
function mailtoAddress(href: string): string | undefined {
  if (!/^mailto:/i.test(href.trim())) {
    return undefined;
  }
  let target = href.trim().slice(7).split("?")[0] ?? "";
  try {
    target = decodeURIComponent(target);
  } catch {
    return undefined;
  }
  const found = addressesIn(target);
  return found.length === 1 && found[0] === target.trim().toLowerCase() ? found[0] : undefined;
}

/** A field's kind from its type, name, id, autocomplete and label, against fixed lists. */
function fieldKind(element: Element, key: string): FormFieldKind {
  const type = attr(element, "type").toLowerCase();
  const autocomplete = attr(element, "autocomplete").toLowerCase();
  if (type === "checkbox") {
    return /consent|agree|terms|privacy|opt.?in|tcpa|permission/.test(key) ? "consent" : "other";
  }
  if (type === "email" || autocomplete === "email" || /e-?mail/.test(key)) {
    return "email";
  }
  if (
    type === "tel" ||
    autocomplete.startsWith("tel") ||
    /phone|\btel\b|mobile|\bcell\b/.test(key)
  ) {
    return "phone";
  }
  if (autocomplete === "given-name" || /first.?name|\bfname\b|given/.test(key)) {
    return "first_name";
  }
  if (autocomplete === "family-name" || /last.?name|\blname\b|surname|family.?name/.test(key)) {
    return "last_name";
  }
  if (autocomplete === "postal-code" || /\bzip\b|zip.?code|postal|post.?code/.test(key)) {
    return "zip";
  }
  if (element.name === "textarea" || /message|comment|question|inquiry|enquiry/.test(key)) {
    return "message";
  }
  if (autocomplete === "name" || /^(?:full.?)?name\b|\byour.?name\b|\bname\b/.test(key)) {
    return "full_name";
  }
  return "other";
}

/** A field's visible label: its label element, an enclosing label, aria-label, placeholder, or name. */
function fieldLabel(document: Document, element: Element): string {
  const id = attr(element, "id");
  if (id) {
    const [label] = every(document, (at) => at.name === "label" && attr(at, "for") === id);
    if (label) {
      const text = visibleText(label);
      if (text) {
        return text;
      }
    }
  }
  for (let at = element.parent; at; at = at.parent) {
    if (isTag(at as ChildNode) && (at as Element).name === "label") {
      const text = visibleText(at as Element);
      if (text) {
        return text;
      }
    }
  }
  return attr(element, "aria-label") || attr(element, "placeholder") || attr(element, "name") || "";
}

function readForm(document: Document, form: Element, pageChallenge: boolean): PageForm {
  const controls = every(form, (at) => ["input", "select", "textarea"].includes(at.name)).slice(
    0,
    FIELDS_MAX,
  );
  const fields: FormField[] = [];
  const keys: string[] = [];
  let searchMarked = attr(form, "role").toLowerCase() === "search";
  for (const control of controls) {
    const type = attr(control, "type").toLowerCase();
    if (control.name === "input" && ["submit", "button", "reset", "image"].includes(type)) {
      continue;
    }
    if (inHidden(control)) {
      continue;
    }
    const label = fieldLabel(document, control);
    const key = [attr(control, "name"), attr(control, "id"), attr(control, "autocomplete"), label]
      .join(" ")
      .toLowerCase();
    keys.push(key);
    if (type === "search" || /^(?:q|s|search|keyword|keywords)$/i.test(attr(control, "name"))) {
      searchMarked = true;
    }
    const kind = fieldKind(control, key);
    const required =
      control.attribs.required !== undefined ||
      attr(control, "aria-required").toLowerCase() === "true";
    // A field of no kind is listed only when it is required: it is then something a submission
    // would have to fill.
    if (kind === "other" && !required) {
      continue;
    }
    fields.push({ kind, label: cleanLabel(label, 60), required });
  }
  const ownWords = [
    visibleText(form),
    attr(form, "id"),
    attr(form, "class"),
    attr(form, "action"),
    attr(form, "name"),
  ]
    .join(" ")
    .toLowerCase();
  const formChallenge =
    every(
      form,
      (at) =>
        FORM_CHALLENGE_CLASSES.some((name) => attr(at, "class").split(/\s+/).includes(name)) ||
        at.attribs["data-sitekey"] !== undefined ||
        (at.name === "script" &&
          FORM_CHALLENGE_SCRIPTS.some((mark) => attr(at, "src").includes(mark))),
    ).length > 0;
  const kinds = new Set(fields.map((field) => field.kind));
  return {
    fields,
    ownWords,
    fieldKeys: keys.join(" | "),
    hasEmail: kinds.has("email"),
    hasMessage: kinds.has("message"),
    hasName: kinds.has("first_name") || kinds.has("last_name") || kinds.has("full_name"),
    searchMarked,
    challenge: formChallenge || pageChallenge,
  };
}

/** The maker of the site from its footer's visible words, its generator meta and its scripts. */
function makerOf(document: Document): string | null {
  const footerWords = every(
    document,
    (at) => at.name === "footer" || /footer/i.test(`${attr(at, "id")} ${attr(at, "class")}`),
  )
    .map(visibleText)
    .join(" ")
    .toLowerCase();
  const generator = every(
    document,
    (at) => at.name === "meta" && attr(at, "name").toLowerCase() === "generator",
  )
    .map((at) => attr(at, "content"))
    .join(" ")
    .toLowerCase();
  const scripts = every(document, (at) => at.name === "script" && attr(at, "src") !== "").map(
    (at) => attr(at, "src").toLowerCase(),
  );
  const hostOf = (src: string) => {
    try {
      return new URL(src, "https://site.invalid/").hostname;
    } catch {
      return "";
    }
  };
  for (const maker of SITE_MAKERS) {
    const marks = MAKER_MARKS[maker];
    if (marks.words.test(footerWords) || marks.words.test(generator)) {
      return maker;
    }
    for (const src of scripts) {
      const host = hostOf(src);
      if (marks.hosts.some((mark) => host === mark || host.endsWith(`.${mark}`))) {
        return maker;
      }
      if (marks.paths?.some((path) => src.includes(path))) {
        return maker;
      }
    }
  }
  return null;
}

/** Reads one page's HTML, served at `url`. Never throws. */
export function readPage(html: string, url: string): Page {
  const document = parseDocument(html);
  const title = every(document, (at) => at.name === "title")
    .map((at) =>
      at.children
        .filter(isText)
        .map((text) => text.data)
        .join(""),
    )
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const scripts = every(document, (at) => at.name === "script");
  const scriptSources = scripts.map((at) => attr(at, "src").toLowerCase());
  const lowerTitle = title.toLowerCase();
  const isChallenge =
    CHALLENGE_TITLES.some((mark) => lowerTitle.startsWith(mark)) ||
    scriptSources.some((src) => CHALLENGE_SCRIPTS.some((mark) => src.includes(mark)));
  const pageChallenge = scriptSources.some((src) =>
    FORM_CHALLENGE_SCRIPTS.some((mark) => src.includes(mark)),
  );

  const links: PageLink[] = [];
  const addresses: SeenAddress[] = [];
  const seen = new Set<string>();
  let hiddenAddressSeen = false;
  const hiddenAddresses = new Set<string>();

  // Visible links and addresses, in the order a visitor meets them.
  const walk = (nodes: readonly ChildNode[], hidden: boolean) => {
    for (const node of nodes) {
      if (isComment(node)) {
        for (const found of addressesIn(node.data)) {
          hiddenAddresses.add(found);
        }
        continue;
      }
      if (isText(node)) {
        const parent = node.parent as Element | null;
        for (const found of addressesIn(node.data)) {
          if (hidden || !parent) {
            hiddenAddresses.add(found);
          } else if (addresses.length < ADDRESSES_MAX) {
            const link = closest(parent, "a");
            addresses.push({
              address: found,
              linkText: link ? visibleText(link) : "",
              label: shortLabel(parent),
              element: parent,
              fromMailto: false,
            });
          }
        }
        continue;
      }
      if (!isTag(node)) {
        continue;
      }
      const nowHidden = hidden || isHidden(node);
      // Words a visitor never sees as text: data, a meta's content, any attribute.
      for (const [name, value] of Object.entries(node.attribs)) {
        if (name === "href" && node.name === "a" && !nowHidden) {
          continue;
        }
        if (
          PROTECTED_ADDRESS_MARKS.some((mark) => value.includes(mark)) ||
          name === "data-cfemail"
        ) {
          hiddenAddressSeen = true;
        }
        for (const found of addressesIn(value)) {
          hiddenAddresses.add(found);
        }
      }
      if (node.name === "script" || node.name === "style") {
        const text = node.children
          .filter(isText)
          .map((child) => child.data)
          .join("");
        for (const found of addressesIn(text)) {
          hiddenAddresses.add(found);
        }
        continue;
      }
      if (node.name === "a") {
        const href = attr(node, "href");
        if (PROTECTED_ADDRESS_MARKS.some((mark) => href.includes(mark))) {
          hiddenAddressSeen = true;
        }
        const mailto = mailtoAddress(href);
        if (mailto && nowHidden) {
          hiddenAddresses.add(mailto);
        } else if (mailto && addresses.length < ADDRESSES_MAX) {
          addresses.push({
            address: mailto,
            linkText: visibleText(node),
            label: shortLabel(node.parent as Element | null),
            element: node,
            fromMailto: true,
          });
        } else if (!nowHidden && href && links.length < LINKS_MAX) {
          try {
            const target = new URL(href, url);
            target.hash = "";
            links.push({ url: target.href, text: visibleText(node) });
          } catch {
            // An href that does not parse is no link.
          }
        }
      }
      walk(node.children, nowHidden);
    }
  };
  walk(document.children, false);
  for (const entry of addresses) {
    seen.add(entry.address);
  }
  if ([...hiddenAddresses].some((address) => !seen.has(address))) {
    hiddenAddressSeen = true;
  }

  const forms = every(document, (at) => at.name === "form" && !inHidden(at)).map((form) =>
    readForm(document, form, pageChallenge),
  );
  const formScriptMarks =
    every(document, (at) => {
      const named = `${attr(at, "id")} ${attr(at, "class")}`.toLowerCase();
      return (
        named.includes("form") && at.children.filter(isTag).length === 0 && visibleText(at) === ""
      );
    }).length > 0 ||
    scriptSources.some((src) => /form/.test(src)) ||
    every(document, (at) => at.name === "iframe" && /form/i.test(attr(at, "src"))).length > 0;

  return {
    document,
    title,
    isChallenge,
    links,
    addresses,
    hiddenAddressSeen,
    forms,
    formScriptMarks,
    siteMaker: makerOf(document),
  };
}

function closest(element: Element | null, name: string): Element | null {
  for (let at: Element | null = element; at; at = at.parent as Element | null) {
    if (isTag(at as ChildNode) && at.name === name) {
      return at;
    }
  }
  return null;
}

/** The words of the element an address stands in, when they are short enough to be its label. */
function shortLabel(element: Element | null): string {
  if (!element) {
    return "";
  }
  const text = visibleText(element);
  return text.length <= 120 ? text : "";
}

/**
 * The visible words of an element and the visible addresses it holds, for finding the staff
 * entry an address belongs to: the smallest element that holds a title and one address.
 */
export function entryOf(element: Element): { text: string; addresses: Set<string> } {
  const text = visibleText(element);
  const addresses = new Set(addressesIn(text));
  for (const link of every(element, (at) => at.name === "a")) {
    const mailto = mailtoAddress(attr(link, "href"));
    if (mailto && !inHidden(link)) {
      addresses.add(mailto);
    }
  }
  return { text, addresses };
}
