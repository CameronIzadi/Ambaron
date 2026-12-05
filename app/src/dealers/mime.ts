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
  fromAddress: string | undefined;
  messageId: string | undefined;
  inReplyTo: string | undefined;
  references: string[];
  attachments: { filename: string | undefined; contentType: string; size: number }[];
  /**
   * The `d=` tag of each DKIM-Signature header of the message itself, in the order they came, as
   * written (dkimDomainsOf); empty when it has none.
   */
  dkimSigners: (string | undefined)[];
}

/**
 * The `d=` tag of each DKIM-Signature header, from the value mailparser gives for the header:
 * the library parses its tag list (libmime's parseHeaderValue, comments kept), the first tag as
 * `value` and the rest in `params` by lower-cased name. Undefined for a header with no `d=` that
 * can be read. Nothing else of the signature is read, and nothing is checked here.
 */
export function dkimDomainsOf(header: unknown): (string | undefined)[] {
  const list = header === undefined ? [] : Array.isArray(header) ? header : [header];
  return list.map((entry) => {
    if (typeof entry !== "object" || entry === null) {
      return undefined;
    }
    const { value, params } = entry as { value?: unknown; params?: Record<string, unknown> };
    const tagged = params?.d;
    if (typeof tagged === "string") {
      return tagged;
    }
    // A signature whose first tag is d= (the order of tags is free): the library keeps the first
    // as the header's value.
    const first = typeof value === "string" ? /^\s*d\s*=(.*)$/i.exec(value) : null;
    return first?.[1];
  });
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
        fromAddress: from?.value?.[0]?.address,
        messageId: one(header("message-id")),
        inReplyTo: one(header("in-reply-to")),
        references: (Array.isArray(references) ? references : [references]).filter(
          (value): value is string => typeof value === "string",
        ),
        attachments,
        dkimSigners: dkimDomainsOf(header("dkim-signature")),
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
