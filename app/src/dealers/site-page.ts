// What one page of a dealer's own site shows, read from its HTML with htmlparser2 (never a
// regular expression over raw HTML for its structure): the links a visitor can follow, the
// addresses a visitor can see, whether an address was there only where a visitor cannot see it,
// the forms, the marks of a challenge or of a form built by script, and the maker of the site.
// No script is run. What is chosen from all of it is own-site.ts's.
//
// The page is outside content, so the work done on it is bounded as well as its bytes: one walk
// over the tree with a stack of its own (no recursion), with caps on the elements, the depth, the
// attributes read and the text gathered, past any of which the page is unreadable. Addresses are
// found by cutting visible text into bounded tokens and testing each whole token, never by a
// regular expression run over long text. What is returned is facts; the tree is let go.

import type { ChildNode, Document, Element } from "domhandler";
import { DomHandler, isComment, isTag, isText } from "domhandler";
import { Parser } from "htmlparser2";
import { cleanLabel } from "../core/clean.js";
import type { FormField, FormFieldKind } from "./site.js";
import { SITE_MAKERS, SITE_REASONS } from "./site.js";

/** The most work one page is given. Past any of these the page is unreadable (tooComplex). */
export const PAGE_BOUNDS = {
  /** Elements, text nodes and comments visited. */
  nodes: 50_000,
  /** How deeply elements may stand inside one another. */
  depth: 256,
  /** Attributes read on one element; the rest are not read. */
  attributesPerElement: 64,
  /** Attributes read on the whole page. */
  attributes: 100_000,
  /** Characters of one attribute value scanned for an address. */
  attributeValue: 2048,
  /** Characters of text, comments and attribute values gathered on the whole page. */
  text: 2_000_000,
} as const;

/** The most of each kind of fact kept from one page. */
const LINKS_MAX = 500;
const ADDRESSES_MAX = 300;
const FIELDS_MAX = 40;
const FORMS_MAX = 50;
const CONTROLS_MAX = 400;
const SCRIPTS_MAX = 200;
/** An address is at most 254 characters, so a longer run of text is never one. */
const MAILBOX_MAX = 254;

/** How much work a page took: what a test of the bounds counts, rather than time. */
export interface PageWork {
  /** Elements, text and comments the parser made before the tree was walked. */
  parsed: number;
  nodes: number;
  attributes: number;
  characters: number;
  /** Tokens that held an "@" and were tested whole as an address. */
  tokens: number;
}

/** A link a visitor can follow, as written: own-site.ts resolves and checks it. */
export interface PageLink {
  href: string;
  text: string;
}

/** The internet-sales titles a staff entry may carry, in their one written form. */
export const STAFF_TITLES = [
  "Internet Sales Manager",
  "Internet Sales Director",
  "Internet Manager",
  "Internet Director",
] as const;
export type StaffTitle = (typeof STAFF_TITLES)[number];

/** An address a visitor can see, with the facts about where it stands. */
export interface SeenAddress {
  /** Lower case, the whole token as printed: not yet checked by the dealer channel. */
  address: string;
  fromMailto: boolean;
  /** Its own label or link says, in fixed words, that it is the sales desk's. */
  salesLabel: boolean;
  /** Its label, link or nearest heading names a department other than sales. */
  otherDepartment: boolean;
  /** The internet-sales title of the one staff entry it stands in, or null. */
  staffTitle: StaffTitle | null;
}

export interface PageForm {
  /** The fields a visitor fills, eligible ones only, at most FIELDS_MAX. */
  fields: FormField[];
  /** False when the form had more eligible fields than were read. */
  complete: boolean;
  hasEmail: boolean;
  hasMessage: boolean;
  hasPassword: boolean;
  searchMarked: boolean;
  /** True when the form or its page loads a known challenge script. */
  challenge: boolean;
  /** The form's own words, id, class, name and action and its controls' keys, lower case. */
  words: string;
  /** Its action as written, so a link to the same address is not followed. */
  action: string;
}

export interface Page {
  /** Null, or SITE_REASONS.tooComplex when the page was over a bound: then nothing else is set. */
  unreadable: string | null;
  work: PageWork;
  title: string;
  /** The page is a challenge meant to stop automated readers (fixed markers). */
  isChallenge: boolean;
  /** The href of the page's first base element, as written. */
  base: string | null;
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

/** Elements a browser does not render, and so nothing in them is seen. */
const UNRENDERED_TAGS = new Set([
  "head",
  "title",
  "meta",
  "link",
  "base",
  "script",
  "style",
  "noscript",
  "template",
]);
/** Elements that render, but whose text is not a printed address: embeds, drawings, controls. */
const TEXT_NOT_SOURCE_TAGS = new Set([
  "iframe",
  "object",
  "embed",
  "svg",
  "math",
  "canvas",
  "select",
  "option",
  "optgroup",
  "datalist",
  "textarea",
]);
/** Classes that sites and their frameworks use to hide an element from sight. */
const HIDING_CLASSES = new Set([
  "sr-only",
  "visually-hidden",
  "screen-reader-text",
  "hidden",
  "d-none",
  "hide",
  "invisible",
]);
/** Elements that do not start a new run of text: their words join their neighbours'. */
const INLINE_TAGS = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "big",
  "cite",
  "code",
  "data",
  "dfn",
  "em",
  "font",
  "i",
  "img",
  "kbd",
  "label",
  "mark",
  "nobr",
  "q",
  "s",
  "samp",
  "small",
  "span",
  "strike",
  "strong",
  "sub",
  "sup",
  "time",
  "tt",
  "u",
  "var",
  "wbr",
]);
/** Elements that are never where a script builds a form, though their class may say "form". */
const NOT_A_FORM_HOLDER = new Set([
  "input",
  "select",
  "textarea",
  "button",
  "option",
  "img",
  "br",
  "hr",
  "label",
  "form",
]);
/** Elements whose words name what follows them: headings and labels. */
const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "dt", "th", "legend", "label"]);

/** A label that says, in its own words and nothing more, that an address is the sales desk's. */
const SALES_LABELS = new Set(["sales", "sales department", "internet sales", "contact sales"]);
/** Words that name a department other than sales. */
const OTHER_DEPARTMENT = /\b(?:service|parts|finance|financing|body\s*shop|collision|rentals?)\b/i;
/** An internet-sales title, matched on text whose white space is already single spaces. */
const INTERNET_SALES_TITLE = /\binternet (?:sales )?(?:manager|director)\b/gi;

/** A whole token that is one address the dealer channel can write to, lower case. */
const MAILBOX = /^[a-z0-9._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;

/**
 * The address a whole token is, or undefined: one "@", ASCII only, the channel's shape, no dot at
 * either end of the local part or two together, and a last label of letters (so no punycode one).
 * Only full stops and closing marks after it are trimmed, which can end no domain.
 */
export function wholeMailbox(token: string): string | undefined {
  let end = token.length;
  while (end > 0 && ".,!?'’".includes(token.charAt(end - 1))) {
    end -= 1;
  }
  const value = token.slice(0, end).toLowerCase();
  if (value.length > MAILBOX_MAX || value.indexOf("@") !== value.lastIndexOf("@")) {
    return undefined;
  }
  if (!MAILBOX.test(value)) {
    return undefined;
  }
  const local = value.slice(0, value.indexOf("@"));
  if (local.startsWith(".") || local.endsWith(".") || value.includes("..")) {
    return undefined;
  }
  return value;
}

const SPECIALS = new Set([...'()<>[]:;,"\\'].map((char) => char.charCodeAt(0)));

/** White space, and the characters that cannot stand in an unquoted address: tokens end there. */
function endsVisibleToken(code: number): boolean {
  return (
    code <= 32 ||
    code === 0xa0 ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x3000 ||
    (code >= 0x2000 && code <= 0x200b) ||
    SPECIALS.has(code)
  );
}

/** For hidden places a looser cut: anything an address of the channel's shape cannot hold. */
function endsHiddenToken(code: number): boolean {
  const letter = (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
  const digit = code >= 48 && code <= 57;
  // . _ % + @ -
  return !(
    letter ||
    digit ||
    code === 46 ||
    code === 95 ||
    code === 37 ||
    code === 43 ||
    code === 64 ||
    code === 45
  );
}

/**
 * Calls `found` with each token of `text` that holds an "@" and is short enough to be an address,
 * and where it starts. One pass over the characters; nothing longer than MAILBOX_MAX is tested.
 */
function eachAddressToken(
  text: string,
  ends: (code: number) => boolean,
  work: PageWork,
  found: (token: string, start: number) => void,
): void {
  let start = 0;
  let at = false;
  for (let index = 0; index <= text.length; index += 1) {
    const code = index < text.length ? text.charCodeAt(index) : 32;
    if (index < text.length && !ends(code)) {
      if (code === 64) {
        at = true;
      }
      continue;
    }
    const length = index - start;
    if (at && length >= 3 && length <= MAILBOX_MAX + 4) {
      work.tokens += 1;
      found(text.slice(start, index), start);
    }
    start = index + 1;
    at = false;
  }
}

/** Single spaces for every run of white space, trimmed. */
function squeeze(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Whether an inline style hides its element: written out, conservatively. */
function styleHides(style: string): boolean {
  const declarations = new Map<string, string>();
  for (const part of style
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/!important/g, "")
    .split(";")) {
    const colon = part.indexOf(":");
    if (colon > 0) {
      declarations.set(part.slice(0, colon), part.slice(colon + 1));
    }
  }
  const zero = (value: string | undefined) =>
    value !== undefined && /^0(?:\.0+)?(?:px|em|rem|%|vw|vh|pt|ch)?$/.test(value);
  const negative = (value: string | undefined) => value?.startsWith("-") ?? false;
  const value = (name: string) => declarations.get(name);
  if (value("display") === "none") {
    return true;
  }
  if (value("visibility") === "hidden" || value("visibility") === "collapse") {
    return true;
  }
  const opacity = value("opacity");
  if (opacity !== undefined && Number.parseFloat(opacity) === 0) {
    return true;
  }
  if (
    ["width", "height", "max-width", "max-height", "font-size"].some((name) => zero(value(name)))
  ) {
    return true;
  }
  const clip = value("clip");
  if (clip !== undefined && clip !== "auto") {
    return true;
  }
  const clipPath = value("clip-path");
  if (clipPath !== undefined && clipPath !== "none") {
    return true;
  }
  if (negative(value("text-indent"))) {
    return true;
  }
  const position = value("position");
  if (
    (position === "absolute" || position === "fixed") &&
    ["left", "top", "right", "bottom"].some((name) => negative(value(name)))
  ) {
    return true;
  }
  return /scale\(0(?:\.0+)?\)/.test(value("transform") ?? "");
}

/** A field's kind from its type, name, id, autocomplete and label, against fixed lists. */
function fieldKind(tag: string, type: string, autocomplete: string, key: string): FormFieldKind {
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
  if (tag === "textarea" || /message|comment|question|inquiry|enquiry/.test(key)) {
    return "message";
  }
  if (autocomplete === "name" || /^(?:full.?)?name\b|\byour.?name\b|\bname\b/.test(key)) {
    return "full_name";
  }
  return "other";
}

/** The maker of the site from its footer's visible words, its generator meta and its scripts. */
function makerOf(
  footerWords: string,
  generator: string,
  scripts: readonly string[],
): string | null {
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

/**
 * Whether a body, of whatever type, carries a challenge service's marks: its title or its script.
 * Read with indexOf over a body already capped in bytes, so it is linear.
 */
export function bodyShowsChallenge(text: string): boolean {
  const lower = text.toLowerCase();
  if (CHALLENGE_SCRIPTS.some((mark) => lower.includes(mark))) {
    return true;
  }
  for (let at = lower.indexOf("<title"); at >= 0; at = lower.indexOf("<title", at + 6)) {
    const close = lower.indexOf(">", at);
    if (close < 0) {
      return false;
    }
    const title = lower.slice(close + 1, close + 60).trimStart();
    if (CHALLENGE_TITLES.some((mark) => title.startsWith(mark))) {
      return true;
    }
    at = close;
  }
  return false;
}

/** Whether a mailto link's words are one of the fixed sales labels, and nothing more. */
function isSalesLabel(words: string): boolean {
  const bare = squeeze(words.toLowerCase().replace(/[:\-–—|•·]+/g, " "));
  return SALES_LABELS.has(bare);
}

interface ElementState {
  id: number;
  tag: string;
  parent: ElementState | null;
  depth: number;
  /** Not rendered, or hidden from sight: nothing in it is seen. */
  hidden: boolean;
  /** Rendered, but its text is not a printed address. */
  notSource: boolean;
  inFooter: boolean;
  form: number;
  label: number;
  /** For an open link or label: where its words start in the run of text, and what came before. */
  words: { start: number; owner: number; generation: number; prefix: string } | null;
  /** For a link: its href as written. */
  href: string | null;
}

interface Run {
  owner: number;
  text: string;
  /** Counts the flushes, so a position taken before one is known to be stale after it. */
  generation: number;
}

interface Control {
  form: number;
  formAttribute: string;
  tag: string;
  type: string;
  autocomplete: string;
  keys: string;
  id: string;
  label: number;
  fallbackLabel: string;
  required: boolean;
  eligible: boolean;
}

interface FormState {
  idAttribute: string;
  words: string;
  hasPassword: boolean;
  searchRole: boolean;
  challenge: boolean;
  action: string;
}

class TooComplex extends Error {}

/**
 * The tree builder, stopped while the page is still being parsed once it is deeper, larger or
 * wordier than the bounds. htmlparser2 keeps its stack of open elements with unshift, so a page
 * of a hundred thousand nested elements costs it quadratic time: the depth has to be bounded
 * here, before that stack grows, and not only in the walk afterwards.
 */
class BoundedHandler extends DomHandler {
  private depth = 0;
  private characters = 0;

  constructor(private readonly work: PageWork) {
    super();
  }

  private count(): void {
    this.work.parsed += 1;
    if (this.work.parsed > PAGE_BOUNDS.nodes) {
      throw new TooComplex();
    }
  }

  override onopentag(name: string, attribs: { [key: string]: string }): void {
    this.count();
    this.depth += 1;
    if (this.depth > PAGE_BOUNDS.depth) {
      throw new TooComplex();
    }
    super.onopentag(name, attribs);
  }

  override onclosetag(): void {
    this.depth -= 1;
    super.onclosetag();
  }

  override ontext(data: string): void {
    this.characters += data.length;
    if (this.characters > PAGE_BOUNDS.text) {
      throw new TooComplex();
    }
    super.ontext(data);
  }

  override oncomment(data: string): void {
    this.count();
    this.characters += data.length;
    if (this.characters > PAGE_BOUNDS.text) {
      throw new TooComplex();
    }
    super.oncomment(data);
  }
}

/** Reads one page's HTML. Never throws. */
export function readPage(html: string): Page {
  const work: PageWork = { parsed: 0, nodes: 0, attributes: 0, characters: 0, tokens: 0 };
  const empty = (unreadable: string | null): Page => ({
    unreadable,
    work,
    title: "",
    isChallenge: false,
    base: null,
    links: [],
    addresses: [],
    hiddenAddressSeen: false,
    forms: [],
    formScriptMarks: false,
    siteMaker: null,
  });
  try {
    const handler = new BoundedHandler(work);
    new Parser(handler).end(html);
    return new PageWalk(work).read(handler.root);
  } catch (error) {
    return empty(error instanceof TooComplex ? SITE_REASONS.tooComplex : SITE_REASONS.other);
  }
}

/** One walk over one page's tree. Its arrays are indexed by an element's number. */
class PageWalk {
  private readonly parentOf: number[] = [];
  private readonly shapeOf: string[] = [];
  private readonly tagOf: string[] = [];
  private readonly firstAddress: (string | undefined)[] = [];
  private readonly manyAddresses: boolean[] = [];
  private readonly titleCount: number[] = [];
  private readonly titleText: (StaffTitle | undefined)[] = [];
  private readonly hasContent: boolean[] = [];
  private readonly namedForm: boolean[] = [];
  private readonly headingText: string[] = [];
  private readonly siblingShapes = new Map<string, number>();
  private readonly headings: { text: string; scope: number }[] = [];
  private readonly runs: Run[] = [];

  private title = "";
  private base: string | null = null;
  private generator = "";
  private footerWords = "";
  private readonly scripts: string[] = [];
  private pageChallengeScript = false;
  private formScriptMarks = false;
  private hiddenAddressSeen = false;
  private readonly hiddenAddresses = new Set<string>();
  private readonly links: PageLink[] = [];
  private readonly found: {
    address: string;
    element: number;
    prefix: string;
    link: string;
    mailto: boolean;
    heading: string;
  }[] = [];
  private readonly forms: FormState[] = [];
  private readonly controls: Control[] = [];
  private readonly labelText = new Map<number, string>();
  private readonly labelFor = new Map<string, string>();
  private readonly labelForOf = new Map<number, string>();
  private readonly passwordFor = new Set<string>();
  private controlsOverflow = false;

  constructor(private readonly work: PageWork) {}

  private gather(characters: number): void {
    this.work.characters += characters;
    if (this.work.characters > PAGE_BOUNDS.text) {
      throw new TooComplex();
    }
  }

  private visit(): void {
    this.work.nodes += 1;
    if (this.work.nodes > PAGE_BOUNDS.nodes) {
      throw new TooComplex();
    }
  }

  /** Addresses in a place a visitor does not see: they set the flag, and are never taken. */
  private scanHidden(text: string): void {
    eachAddressToken(text, endsHiddenToken, this.work, (token) => {
      const address = wholeMailbox(token);
      if (address) {
        this.hiddenAddresses.add(address);
      }
    });
  }

  private get run(): Run {
    const run = this.runs[this.runs.length - 1];
    if (!run) {
      throw new Error("no run of text is open");
    }
    return run;
  }

  /** Ends the open run of text: its addresses and titles are found, and it starts empty. */
  private flush(): void {
    const run = this.run;
    if (run.text === "") {
      return;
    }
    const text = squeeze(run.text);
    run.text = "";
    run.generation += 1;
    if (text === "") {
      return;
    }
    if (HEADING_TAGS.has(this.tagOf[run.owner] ?? "")) {
      this.headingText[run.owner] = `${this.headingText[run.owner] ?? ""} ${text}`.slice(0, 200);
    }
    INTERNET_SALES_TITLE.lastIndex = 0;
    for (let count = 0; count < 10; count += 1) {
      const match = INTERNET_SALES_TITLE.exec(text);
      if (!match) {
        break;
      }
      this.titleCount[run.owner] = (this.titleCount[run.owner] ?? 0) + 1;
      this.titleText[run.owner] ??= staffTitleOf(match[0]);
    }
    eachAddressToken(text, endsVisibleToken, this.work, (token, start) => {
      const address = wholeMailbox(token);
      if (!address) {
        return;
      }
      this.addAddress(run.owner, address);
      if (this.found.length < ADDRESSES_MAX) {
        this.found.push({
          address,
          element: run.owner,
          prefix: text.slice(Math.max(0, start - 120), start),
          link: "",
          mailto: false,
          heading: this.headings[this.headings.length - 1]?.text ?? "",
        });
      }
    });
  }

  private addAddress(element: number, address: string): void {
    const first = this.firstAddress[element];
    if (first === undefined) {
      this.firstAddress[element] = address;
    } else if (first !== address) {
      this.manyAddresses[element] = true;
    }
  }

  read(document: Document): Page {
    this.runs.push({ owner: -1, text: "", generation: 0 });
    const frames: { node: Document | Element; state: ElementState | null; next: number }[] = [
      { node: document, state: null, next: 0 },
    ];
    while (frames.length > 0) {
      const frame = frames[frames.length - 1] as (typeof frames)[number];
      const child = frame.node.children[frame.next];
      if (child === undefined) {
        frames.pop();
        if (frame.state) {
          this.exit(frame.state);
        }
        continue;
      }
      frame.next += 1;
      this.visit();
      const state = this.enter(child, frame.state);
      if (state) {
        frames.push({ node: child as Element, state, next: 0 });
      }
    }
    this.flush();
    return this.facts();
  }

  /** One node met in document order. An element's state, when its children are to be walked. */
  private enter(node: ChildNode, parent: ElementState | null): ElementState | null {
    if (isComment(node)) {
      this.gather(node.data.length);
      this.scanHidden(node.data);
      return null;
    }
    if (isText(node)) {
      this.text(node.data, parent);
      return null;
    }
    if (!isTag(node)) {
      return null;
    }
    return this.element(node, parent);
  }

  private text(data: string, parent: ElementState | null): void {
    this.gather(data.length);
    if (parent && parent.tag === "title" && this.title.length < 300) {
      this.title = squeeze(`${this.title} ${data}`).slice(0, 300);
    }
    if (!parent || parent.hidden || parent.notSource) {
      this.scanHidden(data);
      return;
    }
    if (data.trim() !== "") {
      this.hasContent[parent.id] = true;
    }
    this.run.text += data;
    if (parent.inFooter && this.footerWords.length < 5000) {
      this.footerWords += ` ${data.toLowerCase().slice(0, 5000)}`;
    }
    if (parent.form >= 0) {
      const form = this.forms[parent.form];
      if (form && form.words.length < 1000) {
        form.words += ` ${data.toLowerCase().slice(0, 1000)}`;
      }
    }
  }

  private element(node: Element, parent: ElementState | null): ElementState {
    const depth = (parent?.depth ?? 0) + 1;
    if (depth > PAGE_BOUNDS.depth) {
      throw new TooComplex();
    }
    const id = this.parentOf.length;
    const tag = node.name.toLowerCase();
    const attributes = new Map<string, string>();
    let read = 0;
    for (const name in node.attribs) {
      if (read >= PAGE_BOUNDS.attributesPerElement) {
        break;
      }
      read += 1;
      this.work.attributes += 1;
      if (this.work.attributes > PAGE_BOUNDS.attributes) {
        throw new TooComplex();
      }
      const value = (node.attribs[name] ?? "").slice(0, PAGE_BOUNDS.attributeValue);
      this.gather(value.length);
      attributes.set(name.toLowerCase(), value);
    }
    const attr = (name: string) => attributes.get(name) ?? "";
    const classes = attr("class").toLowerCase().split(/\s+/).filter(Boolean);
    const type = attr("type").toLowerCase();

    const hiddenHere =
      UNRENDERED_TAGS.has(tag) ||
      attributes.has("hidden") ||
      attr("aria-hidden").toLowerCase() === "true" ||
      (tag === "input" && type === "hidden") ||
      classes.some((name) => HIDING_CLASSES.has(name)) ||
      styleHides(attr("style"));
    const hidden = (parent?.hidden ?? false) || hiddenHere;
    const notSource = hidden || (parent?.notSource ?? false) || TEXT_NOT_SOURCE_TAGS.has(tag);
    const shape = `${tag}.${[...classes].sort().join(".")}`.slice(0, 120);
    const parentId = parent?.id ?? -1;
    this.parentOf.push(parentId);
    this.shapeOf.push(shape);
    this.tagOf.push(tag);
    const shapeKey = `${parentId}|${shape}`;
    this.siblingShapes.set(shapeKey, (this.siblingShapes.get(shapeKey) ?? 0) + 1);
    if (parent) {
      this.hasContent[parent.id] = true;
    }
    // An empty element named for a form is where a script builds one (controls are never that).
    this.namedForm[id] =
      !NOT_A_FORM_HOLDER.has(tag) && /form/.test(`${attr("id")} ${attr("class")}`.toLowerCase());
    if (tag === "label" && attr("for") !== "") {
      this.labelForOf.set(id, attr("for"));
    }

    // Words a visitor never sees as text: any attribute, but a mailto link's own href, which is
    // read as a link below.
    for (const [name, value] of attributes) {
      if (PROTECTED_ADDRESS_MARKS.some((mark) => value.includes(mark)) || name === "data-cfemail") {
        this.hiddenAddressSeen = true;
      }
      if (!(name === "href" && tag === "a" && /^\s*mailto:/i.test(value))) {
        this.scanHidden(value);
      }
    }

    const state: ElementState = {
      id,
      tag,
      parent,
      depth,
      hidden,
      notSource,
      inFooter:
        (parent?.inFooter ?? false) ||
        tag === "footer" ||
        /footer/.test(`${attr("id")} ${attr("class")}`.toLowerCase()),
      form: parent?.form ?? -1,
      label: tag === "label" ? id : (parent?.label ?? -1),
      words: null,
      href: null,
    };

    if (tag === "base" && this.base === null && attributes.has("href")) {
      this.base = attr("href");
    }
    if (tag === "meta" && attr("name").toLowerCase() === "generator") {
      this.generator = `${this.generator} ${attr("content").toLowerCase()}`.slice(0, 400);
    }
    if (tag === "script" && attr("src") !== "" && this.scripts.length < SCRIPTS_MAX) {
      const src = attr("src").toLowerCase();
      this.scripts.push(src);
      if (FORM_CHALLENGE_SCRIPTS.some((mark) => src.includes(mark))) {
        this.pageChallengeScript = true;
      }
      if (/form/.test(src)) {
        this.formScriptMarks = true;
      }
    }
    if (tag === "iframe" && /form/i.test(attr("src"))) {
      this.formScriptMarks = true;
    }

    if (tag === "form" && !hidden && this.forms.length < FORMS_MAX) {
      state.form = this.forms.length;
      this.forms.push({
        idAttribute: attr("id"),
        words: ` ${attr("id")} ${attr("class")} ${attr("action")} ${attr("name")}`.toLowerCase(),
        hasPassword: false,
        searchRole: attr("role").toLowerCase() === "search",
        challenge: false,
        action: attr("action"),
      });
    }
    const form = state.form >= 0 ? this.forms[state.form] : undefined;
    if (
      form &&
      (classes.some((name) => FORM_CHALLENGE_CLASSES.includes(name)) ||
        attributes.has("data-sitekey") ||
        (tag === "script" && FORM_CHALLENGE_SCRIPTS.some((mark) => attr("src").includes(mark))))
    ) {
      form.challenge = true;
    }
    if (["input", "select", "textarea"].includes(tag)) {
      this.control(tag, type, attr, attributes, state);
    }

    if (tag === "a" && attributes.has("href")) {
      const href = attr("href");
      if (hidden || notSource) {
        // A link no visitor can see is followed nowhere; a mailto one only sets the flag.
        if (/^\s*mailto:/i.test(href)) {
          this.scanHidden(href);
        }
      } else {
        state.href = href;
      }
    }
    if ((state.href !== null || tag === "label") && !hidden) {
      const run = this.run;
      state.words = {
        start: run.text.length,
        owner: run.owner,
        generation: run.generation,
        prefix: squeeze(run.text.slice(-200)),
      };
    }
    if (tag === "br") {
      this.run.text += " ";
    }
    if (!INLINE_TAGS.has(tag)) {
      this.flush();
      this.runs.push({ owner: id, text: "", generation: 0 });
    }
    return state;
  }

  /** An inline element's own words: what its run gained since it opened, if the run is unbroken. */
  private ownWords(words: NonNullable<ElementState["words"]>): string {
    const run = this.run;
    return run.owner === words.owner && run.generation === words.generation
      ? squeeze(run.text.slice(words.start)).slice(0, 200)
      : "";
  }

  private control(
    tag: string,
    type: string,
    attr: (name: string) => string,
    attributes: Map<string, string>,
    state: ElementState,
  ): void {
    const form = state.form >= 0 ? this.forms[state.form] : undefined;
    if (type === "password") {
      // A password field anywhere marks its form, or any form that names it, as a sign-in.
      if (form) {
        form.hasPassword = true;
      }
      if (attr("form") !== "") {
        this.passwordFor.add(attr("form"));
      }
    }
    if (tag === "input" && ["submit", "button", "reset", "image"].includes(type)) {
      return;
    }
    if (this.controls.length >= CONTROLS_MAX) {
      // Past the most controls looked at, a form's later fields are unknown: none is complete.
      this.controlsOverflow = true;
      return;
    }
    const hidden = state.hidden;
    const keys = [
      attr("name"),
      attr("id"),
      attr("autocomplete"),
      attr("placeholder"),
      attr("aria-label"),
    ]
      .join(" ")
      .toLowerCase()
      .slice(0, 300);
    this.controls.push({
      form: state.form,
      formAttribute: attr("form"),
      tag,
      type,
      autocomplete: attr("autocomplete").toLowerCase(),
      keys,
      id: attr("id"),
      label: state.label,
      fallbackLabel: attr("aria-label") || attr("placeholder") || attr("name"),
      required: attributes.has("required") || attr("aria-required").toLowerCase() === "true",
      // A control a visitor cannot fill is no demand: hidden, disabled or read only.
      eligible: !hidden && !attributes.has("disabled") && !attributes.has("readonly"),
    });
  }

  private exit(state: ElementState): void {
    if (!INLINE_TAGS.has(state.tag)) {
      this.flush();
      this.runs.pop();
    }
    const id = state.id;
    const words = state.words ? this.ownWords(state.words) : "";
    if (state.href !== null && state.words) {
      this.endLink(state, state.href, words, state.words.prefix);
    }
    if (state.tag === "label") {
      this.labelText.set(id, words);
      const target = this.labelForOf.get(id);
      if (target !== undefined && !this.labelFor.has(target)) {
        this.labelFor.set(target, words);
      }
    }
    if (HEADING_TAGS.has(state.tag)) {
      const text = state.tag === "label" ? words : squeeze(this.headingText[id] ?? "");
      if (text !== "" && state.parent && !state.hidden) {
        this.headings.push({ text, scope: state.parent.id });
      }
    }
    while (this.headings.length > 0 && this.headings[this.headings.length - 1]?.scope === id) {
      this.headings.pop();
    }
    if (this.namedForm[id] && !this.hasContent[id] && !state.hidden) {
      this.formScriptMarks = true;
    }
    // What an element holds is added to its parent's: one address or many, and its titles.
    const parent = this.parentOf[id] ?? -1;
    if (parent >= 0) {
      if (this.manyAddresses[id]) {
        this.manyAddresses[parent] = true;
      } else if (this.firstAddress[id] !== undefined) {
        this.addAddress(parent, this.firstAddress[id] as string);
      }
      this.titleCount[parent] = (this.titleCount[parent] ?? 0) + (this.titleCount[id] ?? 0);
      this.titleText[parent] ??= this.titleText[id];
    }
  }

  private endLink(state: ElementState, href: string, words: string, prefix: string): void {
    if (!/^\s*mailto:/i.test(href)) {
      if (this.links.length < LINKS_MAX) {
        this.links.push({ href: href.trim().slice(0, 2000), text: words });
      }
      return;
    }
    const target = mailtoTarget(href);
    for (const text of target.ignored) {
      this.scanHidden(text);
    }
    if (!target.address) {
      return;
    }
    this.addAddress(state.id, target.address);
    if (this.found.length < ADDRESSES_MAX) {
      this.found.push({
        address: target.address,
        element: state.id,
        prefix,
        link: words,
        mailto: true,
        heading: this.headings[this.headings.length - 1]?.text ?? "",
      });
    }
  }

  /** The nearest staff entry an address stands in, and its title when it holds just one of each. */
  private staffTitle(element: number, address: string): StaffTitle | null {
    for (let at = element; at >= 0; at = this.parentOf[at] ?? -1) {
      const parent = this.parentOf[at] ?? -1;
      const repeated =
        this.tagOf[at] === "li" ||
        (this.siblingShapes.get(`${parent}|${this.shapeOf[at]}`) ?? 0) >= 2;
      if (!repeated) {
        continue;
      }
      // The nearest item of a repeated structure is the entry, whatever it holds.
      if (
        !this.manyAddresses[at] &&
        this.firstAddress[at] === address &&
        this.titleCount[at] === 1
      ) {
        return this.titleText[at] ?? null;
      }
      return null;
    }
    return null;
  }

  private facts(): Page {
    const visible = new Set(this.found.map((entry) => entry.address));
    const hiddenAddressSeen =
      this.hiddenAddressSeen || [...this.hiddenAddresses].some((address) => !visible.has(address));
    const addresses: SeenAddress[] = this.found.map((entry) => {
      // An address's own label is the words just before it, after any earlier address.
      const before = entry.prefix.split(" ");
      let last = before.length - 1;
      while (last >= 0 && !(before[last] ?? "").includes("@")) {
        last -= 1;
      }
      const label = before.slice(last + 1).join(" ");
      return {
        address: entry.address,
        fromMailto: entry.mailto,
        salesLabel: isSalesLabel(label) || (entry.mailto && isSalesLabel(entry.link)),
        otherDepartment: [label, entry.link, entry.heading].some((words) =>
          OTHER_DEPARTMENT.test(words),
        ),
        staffTitle: this.staffTitle(entry.element, entry.address),
      };
    });
    const isChallenge =
      CHALLENGE_TITLES.some((mark) => this.title.toLowerCase().startsWith(mark)) ||
      this.scripts.some((src) => CHALLENGE_SCRIPTS.some((mark) => src.includes(mark)));
    return {
      unreadable: null,
      work: this.work,
      title: this.title,
      isChallenge,
      base: this.base,
      links: this.links,
      addresses,
      hiddenAddressSeen,
      forms: this.formFacts(),
      formScriptMarks: this.formScriptMarks,
      siteMaker: makerOf(this.footerWords, this.generator, this.scripts),
    };
  }

  private formFacts(): PageForm[] {
    const byId = new Map<string, number>();
    this.forms.forEach((form, index) => {
      if (form.idAttribute !== "" && !byId.has(form.idAttribute)) {
        byId.set(form.idAttribute, index);
      }
    });
    return this.forms.map((form, index) => {
      // A control belongs to the form its form attribute names, or else to the one it is in.
      const mine = this.controls.filter((control) =>
        control.formAttribute !== ""
          ? byId.get(control.formAttribute) === index
          : control.form === index,
      );
      const eligible = mine.filter((control) => control.eligible);
      const fields: FormField[] = [];
      const kinds = new Set<FormFieldKind>();
      const keys: string[] = mine.map((control) => control.keys);
      let textFields = 0;
      let searchNamed = false;
      for (const control of eligible.slice(0, FIELDS_MAX)) {
        const label =
          squeeze(
            (control.id !== "" ? this.labelFor.get(control.id) : undefined) ??
              (control.label >= 0 ? this.labelText.get(control.label) : undefined) ??
              "",
          ) || control.fallbackLabel;
        const key = `${control.keys} ${label.toLowerCase()}`;
        keys.push(label.toLowerCase().slice(0, 100));
        if (control.tag === "input" && ["", "text", "search"].includes(control.type)) {
          textFields += 1;
          if (/(?:^|\s)(?:q|s|search|keyword|keywords|query)(?:\s|$)/.test(control.keys)) {
            searchNamed = true;
          }
        }
        if (control.type === "search") {
          searchNamed = true;
        }
        const kind = fieldKind(control.tag, control.type, control.autocomplete, key);
        kinds.add(kind);
        // A field of no kind is listed only when it is required: it is then something a
        // submission would have to fill. Only its label is kept, cut short.
        if (kind === "other" && !control.required) {
          continue;
        }
        fields.push({
          kind,
          label: kind === "other" ? cleanLabel(label, 40) : null,
          required: control.required,
        });
      }
      return {
        fields,
        complete: eligible.length <= FIELDS_MAX && !this.controlsOverflow,
        hasEmail: kinds.has("email"),
        hasMessage: kinds.has("message"),
        hasPassword: form.hasPassword || this.passwordFor.has(form.idAttribute),
        searchMarked:
          form.searchRole ||
          (searchNamed && textFields === 1) ||
          eligible.some((control) => control.type === "search"),
        challenge: form.challenge || this.pageChallengeScript,
        words: `${form.words} ${keys.join(" | ")}`.slice(0, 6000),
        action: form.action,
      };
    });
  }
}

/** The one written form of an internet-sales title matched in text. */
function staffTitleOf(match: string): StaffTitle {
  const words = squeeze(match.toLowerCase());
  const sales = words.includes(" sales ");
  const director = words.endsWith("director");
  return sales
    ? director
      ? "Internet Sales Director"
      : "Internet Sales Manager"
    : director
      ? "Internet Director"
      : "Internet Manager";
}

/**
 * A mailto link's one recipient, when it has exactly one and no other recipient in its query;
 * and every other text it carries, which is only scanned for the hidden-address flag.
 */
export function mailtoTarget(href: string): { address?: string; ignored: string[] } {
  const value = href.trim().replace(/^mailto:/i, "");
  const question = value.indexOf("?");
  const rawTarget = question < 0 ? value : value.slice(0, question);
  const query = question < 0 ? "" : value.slice(question + 1);
  const decode = (text: string) => {
    try {
      return decodeURIComponent(text);
    } catch {
      return undefined;
    }
  };
  const ignored: string[] = [];
  let otherRecipients = false;
  for (const pair of query.split("&").slice(0, 20)) {
    const equals = pair.indexOf("=");
    const name = (decode(equals < 0 ? pair : pair.slice(0, equals)) ?? "").toLowerCase().trim();
    const text = decode(equals < 0 ? "" : pair.slice(equals + 1)) ?? pair;
    if (["to", "cc", "bcc"].includes(name)) {
      otherRecipients = true;
    }
    ignored.push(text);
  }
  const target = decode(rawTarget);
  if (target === undefined) {
    ignored.push(rawTarget);
    return { ignored };
  }
  const address = otherRecipients || target.includes(",") ? undefined : wholeMailbox(target.trim());
  if (!address) {
    ignored.push(target);
    return { ignored };
  }
  return { address, ignored };
}
