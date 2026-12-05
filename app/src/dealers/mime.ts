// Reading a raw message with mailparser, whichever provider stored it, in two ways that see the
// same parts in the same order: the reader's (summarizeRawMessage), which counts each
// attachment's bytes and keeps none of them, and fetching one attachment (parseRawMessage),
// which keeps them. At most MAIL_AT_ONCE messages are read and parsed at a time, the rest wait,
// so a burst of large mail cannot hold more than that many in memory (withMailSlot).

import { type AddressObject, MailParser, type ParsedMail, simpleParser } from "mailparser";

/** The most raw messages fetched and parsed at once, across the process. */
export const MAIL_AT_ONCE = 2;
/** An HTML part longer than this is not turned into text: its words take the marker. */
export const HTML_TO_TEXT_MAX = 2 * 1024 * 1024;

const OPTIONS = {
  // The HTML is never kept, so its images are not inlined into it, and nothing is hashed.
  keepCidLinks: true,
  skipTextToHtml: true,
  skipTextLinks: true,
  checksumAlgo: false as const,
  maxHtmlLengthToParse: HTML_TO_TEXT_MAX,
};

let running = 0;
const waiting: (() => void)[] = [];

/**
 * Runs work that fetches and parses one raw message once fewer than MAIL_AT_ONCE others are
 * running, so that what is held in memory at once has a bound. Work beyond that waits its turn.
 */
export async function withMailSlot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= MAIL_AT_ONCE) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    running += 1;
  }
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) {
      // The slot passes straight to the next in line, so the count stays as it is.
      next();
    } else {
      running -= 1;
    }
  }
}

/** A whole parse, attachments' bytes kept: for fetching one attachment. */
export async function parseRawMessage(bytes: Uint8Array): Promise<ParsedMail> {
  return simpleParser(Buffer.from(bytes), OPTIONS);
}

/** What the reader takes of a message. No attachment's bytes, only its name, type and size. */
export interface MailSummary {
  text: string | undefined;
  html: string | undefined;
  /** True when the library could not turn an HTML part into text (too long, too deep, or broken). */
  htmlUnreadable: boolean;
  subject: string | undefined;
  /** The one mailbox the message is from; undefined unless it names exactly one (oneFromAddress). */
  fromAddress: string | undefined;
  messageId: string | undefined;
  inReplyTo: string | undefined;
  references: string[];
  attachments: { filename: string | undefined; contentType: string; size: number }[];
  /**
   * The `d=` tag of each DKIM-Signature header of the message itself, in the order they came, as
   * written, read from the raw header by RFC 6376's rules (dkimDomainsOf); undefined for one whose
   * tag list cannot be read; empty when it has none.
   */
  dkimSigners: (string | undefined)[];
}

/** One header line as the library keeps it: its lower-cased name, and the whole raw line. */
export interface RawHeaderLine {
  key: string;
  line: string;
}

// RFC 6376, section 3.2: tag-spec = [FWS] tag-name [FWS] "=" [FWS] tag-value [FWS], with
// tag-name = ALPHA *(ALPHA / DIGIT / "_") and tag-value = [ tval *( 1*WSP tval ) ], tval =
// 1*VALCHAR, VALCHAR = %x21-3A / %x3C-7E. The line is unfolded first, so FWS is WSP here.
const DKIM_TAG_SPEC =
  /^[ \t]*([A-Za-z][A-Za-z0-9_]*)[ \t]*=[ \t]*((?:[\x21-\x3a\x3c-\x7e]+(?:[ \t]+[\x21-\x3a\x3c-\x7e]+)*)?)[ \t]*$/;

/**
 * The `d=` tag of one raw DKIM-Signature header line, read by RFC 6376's tag-list rules (section
 * 3.2): tag names are case-sensitive, so `D=` is not `d=`, and a list in which any tag name occurs
 * twice is invalid whole. Undefined for a header with no `d=`, two of them, an empty `d=`, or a
 * list that is not a tag-list. Nothing else of the signature is read, and nothing is checked here.
 */
export function dkimDomainOf(rawLine: string): string | undefined {
  const colon = rawLine.indexOf(":");
  if (colon < 0) {
    return undefined;
  }
  // Unfolded: a line break followed by white space is that white space (RFC 5322, 2.2.3).
  const value = rawLine.slice(colon + 1).replace(/\r?\n(?=[ \t])/g, "");
  if (/[\r\n]/.test(value)) {
    return undefined;
  }
  const specs = value.split(";");
  // One ";" may end the list (tag-list = tag-spec *( ";" tag-spec ) [ ";" ]).
  if (specs.length > 1 && /^[ \t]*$/.test(specs.at(-1) ?? "")) {
    specs.pop();
  }
  const seen = new Set<string>();
  let domain: string | undefined;
  for (const spec of specs) {
    const tag = DKIM_TAG_SPEC.exec(spec);
    if (!tag?.[1] || seen.has(tag[1])) {
      return undefined;
    }
    seen.add(tag[1]);
    if (tag[1] === "d") {
      domain = tag[2];
    }
  }
  return domain === "" ? undefined : domain;
}

/** The `d=` tag of each DKIM-Signature header among the raw lines, in their order (dkimDomainOf). */
export function dkimDomainsOf(lines: readonly RawHeaderLine[]): (string | undefined)[] {
  return lines.filter((one) => one.key === "dkim-signature").map((one) => dkimDomainOf(one.line));
}

/**
 * The one mailbox a message is from, or undefined when it does not name exactly one: a message
 * with more than one From header, a From with more than one mailbox or with a group, or none. A
 * provider's DMARC verdict is about one From domain, and with two it cannot be told which.
 */
export function oneFromAddress(
  lines: readonly RawHeaderLine[],
  from: AddressObject | undefined,
): string | undefined {
  if (lines.filter((one) => one.key === "from").length !== 1) {
    return undefined;
  }
  const mailboxes = from?.value ?? [];
  const only = mailboxes[0];
  if (mailboxes.length !== 1 || !only || only.group !== undefined) {
    return undefined;
  }
  return only.address;
}

/**
 * Parses a raw message as a stream: each attachment's decoded bytes are counted as they pass
 * and dropped, so the parse holds the text and the headers and none of the attachments. The
 * parts are seen in the order parseRawMessage sees them, so an attachment's place is the same.
 */
export function summarizeRawMessage(bytes: Uint8Array): Promise<MailSummary> {
  return new Promise((resolve, reject) => {
    const parser = new MailParser(OPTIONS);
    let headers: Map<string, unknown> | undefined;
    let headerLines: RawHeaderLine[] = [];
    let text: string | undefined;
    let html: string | undefined;
    let htmlUnreadable = false;
    const attachments: MailSummary["attachments"] = [];
    let settled = false;
    const fail = (error: unknown) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    parser.on("error", fail);
    parser.on("headers", (given: Map<string, unknown>) => {
      headers = given;
    });
    // The message's own header lines, raw: emitted only for the root, as `headers` is.
    parser.on("headerLines", (given: RawHeaderLine[]) => {
      headerLines = given;
    });
    let reading = false;
    const read = (): void => {
      reading = true;
      const data = parser.read();
      if (data === null) {
        reading = false;
        return;
      }
      if (data.type === "text") {
        text = data.text;
        html = typeof data.html === "string" ? data.html : undefined;
        htmlUnreadable = data.textConversionError !== undefined;
        read();
        return;
      }
      let size = 0;
      data.content.on("data", (chunk: Buffer) => {
        size += chunk.length;
      });
      data.content.on("end", () => {
        attachments.push({ filename: data.filename, contentType: data.contentType, size });
        data.release?.();
        read();
      });
    };
    parser.on("readable", () => {
      if (!reading) {
        read();
      }
    });
    parser.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      const header = (name: string) => headers?.get(name);
      const one = (value: unknown) => (typeof value === "string" ? value : undefined);
      const from = header("from") as AddressObject | undefined;
      const references = header("references");
      resolve({
        text,
        html,
        htmlUnreadable,
        subject: one(header("subject")),
        fromAddress: oneFromAddress(headerLines, from),
        messageId: one(header("message-id")),
        inReplyTo: one(header("in-reply-to")),
        references: (Array.isArray(references) ? references : [references]).filter(
          (value): value is string => typeof value === "string",
        ),
        attachments,
        dkimSigners: dkimDomainsOf(headerLines),
      });
    });
    parser.end(Buffer.from(bytes));
  });
}

/**
 * HTML's words, by the library's own bounded conversion, for a mail whose HTML part the library
 * did not turn into text (an HTML part inside multipart/mixed with no plain text, say): the
 * HTML is read as a message of its own, whose root it then converts within the same limits of
 * length and depth. Undefined when it cannot be read or goes over them.
 */
export async function htmlAsText(html: string): Promise<string | undefined> {
  if (html.length > HTML_TO_TEXT_MAX) {
    return undefined;
  }
  const message = Buffer.concat([
    Buffer.from(
      "Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n",
    ),
    Buffer.from(Buffer.from(html, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n")),
  ]);
  try {
    const parsed = await simpleParser(message, OPTIONS);
    return parsed.textConversionError || typeof parsed.text !== "string" ? undefined : parsed.text;
  } catch {
    return undefined;
  }
}
