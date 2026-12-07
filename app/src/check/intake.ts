/**
 * What the free check takes in (docs/check.md, "What is taken in"): one to six pictures of a
 * document, or one link to a page of it. Nothing here keeps a byte: pictures are checked and
 * handed on in memory, and a page's words are read once and handed on.
 *
 * A picture is typed from its bytes alone. JPEG, PNG and WebP are taken, the three the model
 * provider reads that a phone or a scanner makes; HEIC is refused in its own words, since an
 * iPhone's Safari converts a photo to JPEG when a page asks for a file and the provider does not
 * read HEIC (the design's choice B4: a real phone checks it after the build).
 *
 * A link is read once, by our own agent name, only where the site's robots file lets that name
 * read the page, through the dealer channel's checked path (`src/dealers/site-net.ts`): https, a
 * public host, every address the name leads to public, one dispatch to a checked address, at
 * most `LINK_REDIRECTS_MAX` redirects each checked in full and its host's robots file read, one
 * deadline over the whole reading, HTML only, at most `LINK_PAGE_MAX_BYTES`. A challenge page, a
 * 401, 403 or 429 is a refusal and nothing more is asked of the site. Nothing of it has met a
 * live site.
 */

import type { ChildNode } from "domhandler";
import { DomHandler, isTag, isText } from "domhandler";
import { Parser } from "htmlparser2";
import { agentToken } from "../dealers/site.js";
import {
  isPublicAddress,
  mediaType,
  pinnedFetch,
  publicSiteUrl,
  readCapped,
  type SiteFetch,
  type SiteLookup,
  type SiteResponse,
  systemLookup,
} from "../dealers/site-net.js";
import { bodyShowsChallenge } from "../dealers/site-page.js";
import { type RobotsRules, robotsAllow, robotsRules } from "../dealers/site-robots.js";

/** The pictures one check takes, and their sizes. */
export const PICTURES_MAX = 6;
export const PICTURE_MAX_BYTES = 10 * 1024 * 1024;
export const PICTURES_TOTAL_MAX_BYTES = 30 * 1024 * 1024;

/** A picture the check reads, typed from its bytes. */
export type CheckPictureType = "image/jpeg" | "image/png" | "image/webp";
export interface CheckPicture {
  type: CheckPictureType;
  bytes: Uint8Array;
}

/** Why pictures were not taken. Each has one sentence on the page (`INTAKE_WORDS`). */
export type PictureRefusal =
  | "no_picture"
  | "too_many"
  | "too_large"
  | "total_too_large"
  | "heic"
  | "not_a_picture";

/** A picture's type from its first bytes, "heic" for HEIC or HEIF, undefined for anything else. */
export function sniffPicture(bytes: Uint8Array): CheckPictureType | "heic" | undefined {
  const at = (offset: number, ...expected: number[]) =>
    expected.every((value, index) => bytes[offset + index] === value);
  const ascii = (offset: number, text: string) =>
    at(offset, ...[...text].map((character) => character.charCodeAt(0)));
  if (bytes.length >= 3 && at(0, 0xff, 0xd8, 0xff)) {
    return "image/jpeg";
  }
  if (bytes.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return "image/png";
  }
  if (bytes.length >= 12 && ascii(0, "RIFF") && ascii(8, "WEBP")) {
    return "image/webp";
  }
  if (
    bytes.length >= 12 &&
    ascii(4, "ftyp") &&
    ["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"].some((brand) =>
      ascii(8, brand),
    )
  ) {
    return "heic";
  }
  return undefined;
}

/**
 * The pictures of one check, or why they were not taken. An empty file is no picture; the count
 * is checked first, then each file's size, the whole size and each type, so the answer never
 * depends on reading a file that was over a limit.
 */
export function takePictures(
  files: readonly Uint8Array[],
): { ok: true; pictures: CheckPicture[] } | { ok: false; refusal: PictureRefusal } {
  const given = files.filter((file) => file.byteLength > 0);
  if (given.length === 0) {
    return { ok: false, refusal: "no_picture" };
  }
  if (given.length > PICTURES_MAX) {
    return { ok: false, refusal: "too_many" };
  }
  if (given.some((file) => file.byteLength > PICTURE_MAX_BYTES)) {
    return { ok: false, refusal: "too_large" };
  }
  if (given.reduce((sum, file) => sum + file.byteLength, 0) > PICTURES_TOTAL_MAX_BYTES) {
    return { ok: false, refusal: "total_too_large" };
  }
  const pictures: CheckPicture[] = [];
  for (const bytes of given) {
    const type = sniffPicture(bytes);
    if (type === "heic") {
      return { ok: false, refusal: "heic" };
    }
    if (type === undefined) {
      return { ok: false, refusal: "not_a_picture" };
    }
    pictures.push({ type, bytes });
  }
  return { ok: true, pictures };
}

/** The most bytes of a page that are read, the most redirects followed, and the one deadline. */
export const LINK_PAGE_MAX_BYTES = 1024 * 1024;
export const LINK_REDIRECTS_MAX = 3;
export const LINK_TIMEOUT_MS = 10_000;
/** The most characters of a page's words handed on: a quote is never longer. */
export const LINK_TEXT_MAX_CHARS = 20_000;
const ROBOTS_MAX_BYTES = 500 * 1024;

/** Why a link was not read. Each has one sentence on the page (`INTAKE_WORDS`). */
export type LinkRefusal =
  | "not_a_link"
  | "links_off"
  | "robots_forbid"
  | "refused"
  | "not_a_page"
  | "page_too_large"
  | "unreadable"
  | "no_words";

export type LinkReading =
  | { ok: true; text: string; host: string }
  | { ok: false; refusal: LinkRefusal };

export interface LinkReaderOptions {
  /** Our own agent name (DEALER_SITE_USER_AGENT), checked by the settings already. */
  userAgent: string;
  timeoutMs?: number;
  /** Tests pass their own, so nothing reaches the network. */
  fetch?: SiteFetch;
  lookup?: SiteLookup;
}

type Answer =
  | { kind: "stop"; refusal: LinkRefusal }
  | { kind: "status"; status: number; location: string | null }
  | { kind: "body"; status: number; contentType: string | null; body: Uint8Array };

/** A link as typed, as the address it may be read at, or undefined. */
export function linkToRead(typed: string): URL | undefined {
  const written = typed.replace(/[\t\n\r]/g, "").trim();
  if (written === "" || !URL.canParse(written)) {
    return undefined;
  }
  const url = new URL(written);
  url.hash = "";
  return publicSiteUrl(url.href);
}

/** Reads one link's page for the check, by the rules at the top of this file. */
export class LinkReader {
  private readonly fetch: SiteFetch;
  private readonly lookup: SiteLookup;
  private readonly token: string;

  constructor(private readonly options: LinkReaderOptions) {
    this.fetch = options.fetch ?? pinnedFetch;
    this.lookup = options.lookup ?? systemLookup;
    this.token = agentToken(options.userAgent);
    if (this.token === "") {
      throw new Error("the link reader needs our own agent name");
    }
  }

  async read(typed: string): Promise<LinkReading> {
    let at = linkToRead(typed);
    if (!at) {
      return { ok: false, refusal: "not_a_link" };
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.options.timeoutMs ?? LINK_TIMEOUT_MS);
    const robots = new Map<string, RobotsRules | null>();
    try {
      for (let redirects = 0; ; redirects += 1) {
        const allowed = await this.allowed(at, robots, abort.signal);
        if (allowed !== true) {
          return { ok: false, refusal: allowed };
        }
        const answer = await this.once(at, "text/html", LINK_PAGE_MAX_BYTES, abort.signal);
        if (answer.kind === "stop") {
          return { ok: false, refusal: answer.refusal };
        }
        if (answer.kind === "status") {
          const { status, location } = answer;
          if (status === 401 || status === 403 || status === 429) {
            return { ok: false, refusal: "refused" };
          }
          if (status < 300 || status >= 400 || location === null) {
            return { ok: false, refusal: "unreadable" };
          }
          if (redirects >= LINK_REDIRECTS_MAX) {
            return { ok: false, refusal: "unreadable" };
          }
          const next = redirectTarget(location, at);
          if (!next) {
            return { ok: false, refusal: "unreadable" };
          }
          at = next;
          continue;
        }
        const html = new TextDecoder().decode(answer.body);
        if (bodyShowsChallenge(html)) {
          return { ok: false, refusal: "refused" };
        }
        const type = mediaType(answer.contentType);
        if (answer.status !== 200 || !["text/html", "application/xhtml+xml"].includes(type)) {
          return { ok: false, refusal: "not_a_page" };
        }
        const text = visibleText(html);
        if (text.replace(/\s/g, "").length < 20) {
          return { ok: false, refusal: "no_words" };
        }
        return { ok: true, text, host: at.hostname };
      }
    } catch {
      return { ok: false, refusal: "unreadable" };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Whether the host's robots file lets our name read the page; a refusal otherwise. */
  private async allowed(
    page: URL,
    known: Map<string, RobotsRules | null>,
    signal: AbortSignal,
  ): Promise<true | LinkRefusal> {
    let rules = known.get(page.hostname);
    if (rules === undefined) {
      const robotsUrl = new URL(`https://${page.hostname}/robots.txt`);
      const answer = await this.once(robotsUrl, "text/plain", ROBOTS_MAX_BYTES, signal);
      if (answer.kind === "stop") {
        return answer.refusal === "not_a_link" ? "not_a_link" : "unreadable";
      }
      if (answer.kind === "status") {
        if (answer.status === 404 || answer.status === 410) {
          rules = null;
        } else if (answer.status === 401 || answer.status === 403 || answer.status === 429) {
          return "refused";
        } else {
          // A robots file that redirects or fails is not an answer: the page is not read.
          return "unreadable";
        }
      } else {
        const text = new TextDecoder().decode(answer.body);
        if (bodyShowsChallenge(text)) {
          return "refused";
        }
        // Only a plain-text answer is a robots file; a page, JSON or anything else is no answer.
        const type = mediaType(answer.contentType);
        if (answer.status !== 200 || (type !== "text/plain" && type !== "")) {
          return "unreadable";
        }
        const read = robotsRules(text, robotsUrl.href);
        if (read === "tooComplex") {
          return "unreadable";
        }
        rules = read;
      }
      known.set(page.hostname, rules);
    }
    if (rules !== null && !robotsAllow(rules, page, this.token)) {
      return "robots_forbid";
    }
    return true;
  }

  /**
   * One request: the address held to the public web, its name looked up and every address it
   * leads to checked, one dispatch to a checked address, the body read under the cap. Nothing is
   * retried, and the connection is let go on every way out.
   */
  private async once(
    url: URL,
    accept: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Answer> {
    const checked = publicSiteUrl(url.href);
    if (!checked) {
      return { kind: "stop", refusal: "not_a_link" };
    }
    // The name's lookup is held to the reading's one deadline too: a slow resolver is let go.
    const found = await untilAborted(this.lookup(checked.hostname), signal);
    if (found === undefined || signal.aborted) {
      return { kind: "stop", refusal: "unreadable" };
    }
    const pinned = found[0];
    if (!pinned || !found.every((entry) => isPublicAddress(entry.address))) {
      return { kind: "stop", refusal: "not_a_link" };
    }
    let response: SiteResponse | undefined;
    try {
      response = await this.fetch(
        checked.href,
        {
          headers: {
            "User-Agent": this.options.userAgent,
            Accept: accept,
            "Accept-Encoding": "identity",
          },
          signal,
        },
        pinned,
      );
      const status = response.status;
      if (status < 200 || status >= 300) {
        const location = status >= 300 && status < 400 ? response.headers.get("location") : null;
        return { kind: "status", status, location };
      }
      const encoding = (response.headers.get("content-encoding") ?? "").trim().toLowerCase();
      if (encoding !== "" && encoding !== "identity") {
        return { kind: "stop", refusal: "unreadable" };
      }
      const body = await readCapped(response, maxBytes);
      if (body === "tooLarge") {
        return { kind: "stop", refusal: "page_too_large" };
      }
      return { kind: "body", status, contentType: response.headers.get("content-type"), body };
    } finally {
      if (response) {
        await response.release().catch(() => {});
      }
    }
  }
}

// A run of spaces and no-break spaces, written by code point: source files stay plain ASCII.
const SPACES = new RegExp(`[ ${String.fromCodePoint(0xa0)}]+`, "g");

/** What a promise gives, or undefined once the signal aborts first. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.resolve(undefined);
  }
  return new Promise<T | undefined>((resolve, reject) => {
    const stop = () => resolve(undefined);
    signal.addEventListener("abort", stop, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", stop);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", stop);
        reject(error);
      },
    );
  });
}

/** A redirect's target, checked in full before anything is asked for on its behalf. */
function redirectTarget(location: string, base: URL): URL | undefined {
  const written = location.replace(/[\t\n\r]/g, "").trim();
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
  return publicSiteUrl(url.href);
}

/** Elements whose words a visitor does not read. */
const UNSEEN = new Set([
  "head",
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
  "object",
  "canvas",
  "select",
  "button",
]);
/** Elements that start a line of their own. */
const BLOCKS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "div",
  "dl",
  "dt",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

/**
 * A page's words as a visitor reads them, a line for each block, at most `LINK_TEXT_MAX_CHARS`:
 * nothing of a script, a style, a hidden element or an attribute. A table's cells are kept on
 * their row's line with a tab between, so a quote's label and amount stay together.
 */
export function visibleText(html: string): string {
  const handler = new DomHandler();
  const parser = new Parser(handler, { decodeEntities: true });
  parser.write(html);
  parser.end();
  const lines: string[] = [];
  let line = "";
  let length = 0;
  const flush = () => {
    const clean = line.replace(SPACES, " ").trim();
    if (clean !== "") {
      lines.push(clean);
      length += clean.length + 1;
    }
    line = "";
  };
  const walk = (nodes: ChildNode[], depth: number) => {
    for (const node of nodes) {
      if (length > LINK_TEXT_MAX_CHARS || depth > 200) {
        return;
      }
      if (isText(node)) {
        line += node.data.replace(/\s+/g, " ");
        continue;
      }
      if (!isTag(node)) {
        continue;
      }
      const name = node.name.toLowerCase();
      const attributes = node.attribs;
      const style = (attributes.style ?? "").replace(/\s/g, "").toLowerCase();
      if (
        UNSEEN.has(name) ||
        "hidden" in attributes ||
        attributes["aria-hidden"] === "true" ||
        (name === "input" && (attributes.type ?? "").toLowerCase() === "hidden") ||
        style.includes("display:none") ||
        style.includes("visibility:hidden")
      ) {
        continue;
      }
      if (name === "td" || name === "th") {
        line += "\t";
        walk(node.children, depth + 1);
        continue;
      }
      const block = BLOCKS.has(name);
      if (block) {
        flush();
      }
      walk(node.children, depth + 1);
      if (block) {
        flush();
      }
    }
  };
  walk(handler.root.children, 0);
  flush();
  return lines.join("\n").slice(0, LINK_TEXT_MAX_CHARS);
}
