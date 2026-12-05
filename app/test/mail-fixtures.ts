// Raw messages, written out by hand, as a dealer's mail system might send them and as SES's
// receipt rule would store them in S3. For the tests of the inbound reader and of fetching an
// attachment. The parsing is mailparser's.

const CRLF = `${String.fromCharCode(13)}${String.fromCharCode(10)}`;

export interface RawMailParts {
  from?: string;
  to?: string;
  subject?: string;
  messageId?: string | undefined;
  inReplyTo?: string | undefined;
  references?: string | undefined;
  /** The plain-text part. Left out, the mail has none. */
  text?: string | undefined;
  /** The HTML part. Left out, the mail has none. */
  html?: string | undefined;
  attachments?: { name: string; contentType: string; bytes: Uint8Array; inline?: boolean }[];
  /** Whole DKIM-Signature header values, each written as its own header above the rest. */
  dkimSignatures?: string[];
}

/** A whole message in MIME, as bytes. */
export function rawMail(parts: RawMailParts): Uint8Array {
  const boundary = "----=_Part_0_ambaron_test";
  const alternative = "----=_Alt_0_ambaron_test";
  const headers = [
    ...(parts.dkimSignatures ?? []).map((value) => `DKIM-Signature: ${value}`),
    `From: ${parts.from ?? "Pat at Northside <sales@dealer.example>"}`,
    `To: ${parts.to ?? "q-abcdefghijkmnpqr@deals.example.org"}`,
    `Subject: ${parts.subject ?? "Re: 2024 Honda CR-V EX"}`,
    "Date: Sun, 29 Nov 2026 15:00:00 +0000",
    ...(parts.messageId === undefined ? [] : [`Message-ID: ${parts.messageId}`]),
    ...(parts.inReplyTo === undefined ? [] : [`In-Reply-To: ${parts.inReplyTo}`]),
    ...(parts.references === undefined ? [] : [`References: ${parts.references}`]),
    "MIME-Version: 1.0",
  ];
  const textPart = (type: string, body: string) => [
    `Content-Type: ${type}; charset=UTF-8`,
    "Content-Transfer-Encoding: base64",
    "",
    wrap(Buffer.from(body, "utf8").toString("base64")),
  ];
  const bodies: string[][] = [];
  if (parts.text !== undefined && parts.html !== undefined) {
    bodies.push([
      `Content-Type: multipart/alternative; boundary="${alternative}"`,
      "",
      `--${alternative}`,
      ...textPart("text/plain", parts.text),
      `--${alternative}`,
      ...textPart("text/html", parts.html),
      `--${alternative}--`,
    ]);
  } else if (parts.text !== undefined) {
    bodies.push(textPart("text/plain", parts.text));
  } else if (parts.html !== undefined) {
    bodies.push(textPart("text/html", parts.html));
  }
  for (const attachment of parts.attachments ?? []) {
    bodies.push([
      `Content-Type: ${attachment.contentType}; name="${attachment.name}"`,
      `Content-Disposition: ${attachment.inline ? "inline" : "attachment"}; filename="${attachment.name}"`,
      ...(attachment.inline ? [`Content-ID: <${attachment.name}@dealer.example>`] : []),
      "Content-Transfer-Encoding: base64",
      "",
      wrap(Buffer.from(attachment.bytes).toString("base64")),
    ]);
  }
  let lines: string[];
  if (bodies.length === 1 && (parts.attachments ?? []).length === 0) {
    lines = [...headers, ...(bodies[0] ?? [])];
  } else {
    lines = [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      ...bodies.flatMap((body) => [`--${boundary}`, ...body]),
      `--${boundary}--`,
    ];
  }
  return new Uint8Array(Buffer.from(`${lines.join(CRLF)}${CRLF}`, "utf8"));
}

function wrap(base64: string): string {
  return (base64.match(/.{1,76}/g) ?? [""]).join(CRLF);
}

/** Bytes of a given length that read the same each time. */
export function someBytes(length: number, seed = 7): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let at = 0; at < length; at += 1) {
    bytes[at] = (at * 31 + seed) % 256;
  }
  return bytes;
}
