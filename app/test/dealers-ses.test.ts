// The Amazon SES adapter's send (src/dealers/ses.ts), with a fetch of the test's own: nothing
// here reaches the network. What SES answers is written from its API reference, read on
// 2026-11-29, and has never been compared with the live service.

import { describe, expect, it } from "vitest";
import { DefiniteFailure } from "../src/channels/types.js";
import {
  attachmentRef,
  oneClickHeaders,
  RAW_MESSAGE_MAX_BYTES,
  SesDealerEmail,
  type SesOptions,
  sentMessageId,
} from "../src/dealers/ses.js";
import { DealerEmailError, type OutboundEmail } from "../src/dealers/types.js";
import { rawMail, someBytes } from "./mail-fixtures.js";

const LF = String.fromCharCode(10);

// Made up: they only look like an access key and its secret.
const ACCESS_KEY = "AKIAEXAMPLEEXAMPLE00";
const SECRET = "looks/like+a/secret/access/key/0000000000";

type Call = { url: string; method: string; headers: Headers; body: string | undefined };

/** A fetch that records each request and answers with the given status, body and headers. */
function stubFetch(
  answer:
    | { status: number; body?: string; headers?: Record<string, string> }
    | (() => Promise<Response>),
) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    if (typeof answer === "function") {
      return answer();
    }
    return new Response(answer.body ?? "", {
      status: answer.status,
      headers: answer.headers ?? {},
    });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

function adapter(fetch: typeof globalThis.fetch, over: Partial<SesOptions> = {}) {
  return new SesDealerEmail({
    region: "us-east-1",
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET,
    fromName: "Ambaron",
    inboundBucket: "deals-inbound-example",
    fetch,
    ...over,
  });
}

const email = (over: Partial<OutboundEmail> = {}): OutboundEmail => ({
  from: "q-abcdefghijkmnpqr@deals.example.org",
  to: "sales@dealer.example",
  counterparty: "dealer",
  subject: "2024 Honda CR-V EX, stock 12345",
  text: `Hello,${LF}${LF}Could you send an itemised out-the-door price?${LF}`,
  inReplyTo: "<reply.2@mail.dealer.example>",
  references: ["<first@email.amazonses.com>", "<reply.2@mail.dealer.example>"],
  ...over,
});

const SES_ID = "010001929c4b0a3e-6b2a5f1c-1d2e-4f3a-9b8c-7d6e5f4a3b2c-000000";

describe("a send through SES", () => {
  it("signs one request and posts it once, from the thread's address, with the threading headers", async () => {
    const { calls, fetch } = stubFetch({
      status: 200,
      body: JSON.stringify({ MessageId: SES_ID }),
    });
    const result = await adapter(fetch, { configurationSet: "deals" }).send(email(), "key-1");
    expect(calls).toHaveLength(1);
    const [call] = calls as [Call];
    expect(call.url).toBe("https://email.us-east-1.amazonaws.com/v2/email/outbound-emails");
    expect(call.method).toBe("POST");
    expect(call.headers.get("authorization")).toMatch(
      new RegExp(
        `^AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/[0-9]{8}/us-east-1/ses/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$`,
      ),
    );
    expect(call.headers.get("x-amz-date")).toMatch(/^[0-9]{8}T[0-9]{6}Z$/);
    // The secret is used to sign and never sent.
    expect(JSON.stringify([...call.headers]) + (call.body ?? "")).not.toContain(SECRET);
    expect(JSON.parse(call.body ?? "")).toEqual({
      FromEmailAddress: '"Ambaron" <q-abcdefghijkmnpqr@deals.example.org>',
      Destination: { ToAddresses: ["sales@dealer.example"] },
      Content: {
        Simple: {
          Subject: { Data: "2024 Honda CR-V EX, stock 12345", Charset: "UTF-8" },
          Body: { Text: { Data: email().text, Charset: "UTF-8" } },
          Headers: [
            { Name: "In-Reply-To", Value: "<reply.2@mail.dealer.example>" },
            {
              Name: "References",
              Value: "<first@email.amazonses.com> <reply.2@mail.dealer.example>",
            },
          ],
        },
      },
      ConfigurationSetName: "deals",
    });
    expect(result).toEqual({
      providerRef: SES_ID,
      messageId: `<${SES_ID}@email.amazonses.com>`,
    });
  });

  it("sends no HTML and no threading headers for a first email, and no configuration set unless one is set", async () => {
    const { calls, fetch } = stubFetch({
      status: 200,
      body: JSON.stringify({ MessageId: SES_ID }),
    });
    await adapter(fetch).send(email({ inReplyTo: undefined, references: undefined }), "key-2");
    const sent = JSON.parse(calls[0]?.body ?? "");
    expect(sent.Content.Simple).toEqual({
      Subject: { Data: "2024 Honda CR-V EX, stock 12345", Charset: "UTF-8" },
      Body: { Text: { Data: email().text, Charset: "UTF-8" } },
    });
    expect(sent).not.toHaveProperty("ConfigurationSetName");
    expect(sent).not.toHaveProperty("ReplyToAddresses");
  });

  it("adds the one-click unsubscribe pair for an email with a stop link, after the threading headers", async () => {
    const { calls, fetch } = stubFetch({
      status: 200,
      body: JSON.stringify({ MessageId: SES_ID }),
    });
    const link = `https://ambaron.example/dealer-stop/${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.${"a".repeat(32)}`;
    await adapter(fetch).send(email({ unsubscribeUrl: link }), "key-4");
    await adapter(fetch).send(
      email({ unsubscribeUrl: link, inReplyTo: undefined, references: undefined }),
      "key-5",
    );
    const [threaded, first] = calls.map(
      (call) => JSON.parse(call.body ?? "").Content.Simple.Headers,
    );
    expect(threaded).toEqual([
      { Name: "In-Reply-To", Value: "<reply.2@mail.dealer.example>" },
      { Name: "References", Value: "<first@email.amazonses.com> <reply.2@mail.dealer.example>" },
      { Name: "List-Unsubscribe", Value: `<${link}>` },
      { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
    ]);
    expect(first).toEqual([
      { Name: "List-Unsubscribe", Value: `<${link}>` },
      { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
    ]);
  });

  it("names no mailto and sends the pair only for an https link", () => {
    const link = "https://ambaron.example/dealer-stop/x";
    expect(oneClickHeaders(link)).toEqual([
      { Name: "List-Unsubscribe", Value: `<${link}>` },
      { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
    ]);
    expect(JSON.stringify(oneClickHeaders(link))).not.toContain("mailto");
    // RFC 8058 asks for an https address; a server on http (development) sends no pair.
    expect(oneClickHeaders("http://localhost:3000/dealer-stop/x")).toEqual([]);
    expect(oneClickHeaders(undefined)).toEqual([]);
    // Decided on the parsed scheme: in any case an https address carries the pair, and anything
    // that does not parse as an address carries none.
    expect(oneClickHeaders("HTTPS://ambaron.example/dealer-stop/x")).toHaveLength(2);
    for (const other of ["HTTP://ambaron.example/x", "https//ambaron.example/x", "not a link"]) {
      expect(oneClickHeaders(other), other).toEqual([]);
    }
  });

  it("keeps the first reference and the latest that fit inside SES's limit on a header", async () => {
    const ids = Array.from(
      { length: 20 },
      (_, at) => `<${"m".repeat(60)}.${at}@mail.dealer.example>`,
    );
    const { calls, fetch } = stubFetch({
      status: 200,
      body: JSON.stringify({ MessageId: SES_ID }),
    });
    await adapter(fetch).send(email({ references: ids }), "key-3");
    const headers: { Name: string; Value: string }[] = JSON.parse(calls[0]?.body ?? "").Content
      .Simple.Headers;
    const value = headers.find((header) => header.Name === "References")?.Value ?? "";
    expect("References".length + value.length).toBeLessThanOrEqual(996);
    const kept = value.split(" ");
    expect(kept[0]).toBe(ids[0]);
    expect(kept.at(-1)).toBe(ids.at(-1));
    expect(kept.length).toBeLessThan(ids.length);
    // Oldest first, with nothing out of order.
    expect(kept.slice(1)).toEqual(ids.slice(ids.length - (kept.length - 1)));
  });

  it("refuses an email emailFault faults, definitely, and reaches no fetch", async () => {
    const { calls, fetch } = stubFetch({
      status: 200,
      body: JSON.stringify({ MessageId: SES_ID }),
    });
    for (const over of [
      { to: "Sales <sales@dealer.example>" },
      { from: "q-abc@deals.example.org, x@y.example" },
      { subject: `Hi${LF}Bcc: a@b.example` },
      { text: "" },
      { inReplyTo: "not-a-message-id" },
    ]) {
      await expect(adapter(fetch).send(email(over), "key"), JSON.stringify(over)).rejects.toThrow(
        DefiniteFailure,
      );
    }
    expect(calls).toEqual([]);
  });
});

describe("what SES's answer means", () => {
  const refusals: [string, number][] = [
    ["BadRequestException", 400],
    ["MessageRejected", 400],
    ["MailFromDomainNotVerifiedException", 400],
    ["AccountSuspendedException", 400],
    ["SendingPausedException", 400],
    ["LimitExceededException", 400],
    ["NotFoundException", 404],
    ["AccessDeniedException", 403],
    ["UnrecognizedClientException", 403],
    ["IncompleteSignature", 403],
    ["NotAuthorized", 401],
    ["RequestEntityTooLargeException", 413],
  ];

  it("takes each documented refusal, with its own status, as definite, in fixed words", async () => {
    for (const [type, status] of refusals) {
      const { fetch } = stubFetch({
        status,
        // SES's own words, which must not reach an error.
        body: JSON.stringify({ message: "Email address is not verified: sales@dealer.example" }),
        headers: {
          "x-amzn-ErrorType": `${type}:http://internal.amazon.com/coral/com.amazonaws.sesv2/`,
        },
      });
      const error = await adapter(fetch)
        .send(email(), "key")
        .catch((caught: unknown) => caught);
      expect(error, type).toBeInstanceOf(DefiniteFailure);
      expect(String((error as Error).message), type).toMatch(
        new RegExp(`^SES refused the email and nothing went out: HTTP ${status}, code [0-9]+$`),
      );
    }
  });

  it("marks the account's own refusals, and no other, beside provider_refused on every one", async () => {
    const all: [string, number, boolean][] = [
      ["BadRequestException", 400, false],
      ["MessageRejected", 400, true],
      ["MailFromDomainNotVerifiedException", 400, true],
      ["AccountSuspendedException", 400, true],
      ["SendingPausedException", 400, true],
      ["LimitExceededException", 400, true],
      ["ValidationError", 400, false],
      ["MalformedHttpRequestException", 400, false],
      ["NotFoundException", 404, true],
      ["UnknownOperationException", 404, false],
      ["NotAuthorized", 401, true],
      ["AccessDeniedException", 403, true],
      ["ExpiredTokenException", 403, true],
      ["IncompleteSignature", 403, true],
      ["UnrecognizedClientException", 403, true],
      ["OptInRequired", 403, true],
      ["RequestEntityTooLargeException", 413, false],
    ];
    for (const [type, status, account] of all) {
      const { fetch } = stubFetch({
        status,
        body: JSON.stringify({ message: "Sending paused for this account." }),
        headers: { "x-amzn-ErrorType": type },
      });
      const error = await adapter(fetch)
        .send(email(), "key")
        .catch((caught: unknown) => caught);
      expect(error, type).toBeInstanceOf(DefiniteFailure);
      expect((error as DefiniteFailure).failureCode, type).toBe("provider_refused");
      expect((error as DefiniteFailure).accountRefused, type).toBe(account);
    }
    // An email emailFault refuses is the request's own, never the account's.
    const { fetch } = stubFetch({ status: 200, body: JSON.stringify({ MessageId: SES_ID }) });
    const faulted = await adapter(fetch)
      .send(email({ text: "" }), "key")
      .catch((caught: unknown) => caught);
    expect((faulted as DefiniteFailure).accountRefused).toBe(false);
  });

  it("reads the type from the body when the header is missing", async () => {
    const { fetch } = stubFetch({
      status: 400,
      body: JSON.stringify({ __type: "com.amazonaws.sesv2#MessageRejected", message: "x" }),
    });
    await expect(adapter(fetch).send(email(), "key")).rejects.toThrow(DefiniteFailure);
  });

  it("leaves a throttle, a 5xx, a refusal under the wrong status and an unreadable answer unknown", async () => {
    const answers: { status: number; body?: string; headers?: Record<string, string> }[] = [
      { status: 429, headers: { "x-amzn-ErrorType": "TooManyRequestsException" } },
      { status: 400, headers: { "x-amzn-ErrorType": "ThrottlingException" } },
      { status: 500, headers: { "x-amzn-ErrorType": "InternalFailure" } },
      { status: 503, body: "<html>Service Unavailable</html>" },
      { status: 502 },
      // A refusal's type with a status SES does not give it.
      { status: 500, headers: { "x-amzn-ErrorType": "MessageRejected" } },
      { status: 400, body: "not json" },
      { status: 400, headers: { "x-amzn-ErrorType": "SomethingNew" } },
      // Taken, but with no id in SES's form: it probably went out and cannot be matched.
      { status: 200, body: "not json" },
      { status: 200, body: JSON.stringify({ MessageId: "<sales@dealer.example>" }) },
      { status: 200, body: JSON.stringify({}) },
      { status: 202, body: JSON.stringify({ MessageId: SES_ID }) },
    ];
    for (const answer of answers) {
      const { fetch } = stubFetch(answer);
      const error = await adapter(fetch)
        .send(email(), "key")
        .catch((caught: unknown) => caught);
      expect(error, JSON.stringify(answer)).toBeInstanceOf(Error);
      expect(error, JSON.stringify(answer)).not.toBeInstanceOf(DefiniteFailure);
      expect(String((error as Error).message)).not.toContain("sales@dealer.example");
      expect(String((error as Error).message)).not.toContain("Service Unavailable");
    }
  });

  it("leaves a request that failed on the way or timed out unknown, in fixed words", async () => {
    for (const failure of [
      new TypeError("fetch failed: ECONNRESET sales@dealer.example"),
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    ]) {
      const { calls, fetch } = stubFetch(() => Promise.reject(failure));
      const error = await adapter(fetch)
        .send(email(), "key")
        .catch((caught: unknown) => caught);
      expect(error).not.toBeInstanceOf(DefiniteFailure);
      expect((error as Error).message).toBe(
        "SES could not be reached or did not answer in time, so it is not known whether the email went out",
      );
      expect(calls).toHaveLength(1);
    }
  });

  it("aborts a request that runs past its time limit, and calls the outcome unknown", async () => {
    let signal: AbortSignal | undefined;
    // SES that never answers: the request ends only when its signal aborts it.
    const fetch = ((_input: unknown, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal?.reason));
      });
    }) as typeof globalThis.fetch;
    const error = await adapter(fetch, { timeoutMs: 20 })
      .send(email(), "key")
      .catch((caught: unknown) => caught);
    expect(signal?.aborted).toBe(true);
    expect(error).not.toBeInstanceOf(DefiniteFailure);
    expect((error as Error).message).toBe(
      "SES could not be reached or did not answer in time, so it is not known whether the email went out",
    );
  });

  it("calls a refusal unknown unless the whole answer is readable and agrees with itself", async () => {
    const header = { "x-amzn-ErrorType": "MessageRejected:http://internal.amazon.com/" };
    const answers: {
      name: string;
      status: number;
      body: string;
      headers?: Record<string, string>;
    }[] = [
      {
        name: "a refusal's header with a body that cannot be read",
        status: 400,
        body: "<html>",
        headers: header,
      },
      { name: "a refusal's header with no body", status: 400, body: "", headers: header },
      {
        name: "a refusal's header with a body that names a message id",
        status: 400,
        body: JSON.stringify({ MessageId: SES_ID, message: "x" }),
        headers: header,
      },
      {
        name: "a header and a body that name different types",
        status: 400,
        body: JSON.stringify({ __type: "com.amazonaws.sesv2#BadRequestException" }),
        headers: header,
      },
      {
        name: "a type in the body that is not a string",
        status: 400,
        body: JSON.stringify({ __type: { toString: 1 } }),
      },
      {
        name: "a type that is a list",
        status: 400,
        body: JSON.stringify({ __type: ["MessageRejected"] }),
      },
      {
        name: "a 200 whose body names an error beside its id",
        status: 200,
        body: JSON.stringify({ MessageId: SES_ID, message: "Throttling" }),
      },
      {
        name: "a 200 whose body names an error type beside its id",
        status: 200,
        body: JSON.stringify({ MessageId: SES_ID, __type: "MessageRejected" }),
      },
      {
        name: "a 200 whose body is a list",
        status: 200,
        body: JSON.stringify([{ MessageId: SES_ID }]),
      },
    ];
    for (const answer of answers) {
      const { fetch } = stubFetch(answer);
      const error = await adapter(fetch)
        .send(email(), "key")
        .catch((caught: unknown) => caught);
      expect(error, answer.name).toBeInstanceOf(Error);
      expect(error, answer.name).not.toBeInstanceOf(DefiniteFailure);
      // Only the adapter's own fixed words: nothing thrown by reading the answer.
      expect((error as Error).constructor, answer.name).toBe(Error);
      expect((error as Error).message, answer.name).toMatch(
        /^(HTTP [0-9]{3} is not a clear refusal by SES|SES answered HTTP 200 without a message id)/,
      );
    }
  });
});

describe("the Message-ID an email goes out under", () => {
  it("is SES's id at SES's host for the region, in angle brackets", () => {
    expect(sentMessageId(SES_ID, "us-east-1")).toBe(`<${SES_ID}@email.amazonses.com>`);
    expect(sentMessageId(SES_ID, "us-west-2")).toBe(`<${SES_ID}@us-west-2.amazonses.com>`);
    expect(sentMessageId(SES_ID, "eu-west-1")).toBe(`<${SES_ID}@eu-west-1.amazonses.com>`);
  });

  it("is what a send in another region reports", async () => {
    const { calls, fetch } = stubFetch({
      status: 200,
      body: JSON.stringify({ MessageId: SES_ID }),
    });
    const result = await adapter(fetch, { region: "us-west-2" }).send(email(), "key");
    expect(calls[0]?.url).toBe("https://email.us-west-2.amazonaws.com/v2/email/outbound-emails");
    expect(result.messageId).toBe(`<${SES_ID}@us-west-2.amazonses.com>`);
  });

  it("says the adapter is not idempotent, so an unknown send is never tried again", () => {
    const { fetch } = stubFetch({ status: 200 });
    expect(adapter(fetch).idempotent).toBe(false);
    expect(adapter(fetch).name).toBe("ses");
  });
});

describe("fetching one attachment of a received message", () => {
  const RECEIVED = "d6iitobk75ur44p8kdnnp7g2n800";
  const quote = someBytes(48_213, 3);
  const scan = someBytes(120_000, 5);
  const raw = rawMail({
    text: "The quote and the buyer's order are attached.",
    attachments: [
      { name: "quote.pdf", contentType: "application/pdf", bytes: quote },
      { name: "order.jpg", contentType: "image/jpeg", bytes: scan },
    ],
  });

  /** A fetch that serves the stored message from the bucket, with or without its length. */
  function bucket(stored: Uint8Array | undefined, options: { length?: boolean } = {}) {
    let read = false;
    const calls: Call[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: undefined,
      });
      if (!stored) {
        return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      }
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            read = true;
            controller.enqueue(stored);
            controller.close();
          },
          // Nothing is pulled until a reader asks, so a body never read is never pulled.
        },
        { highWaterMark: 0 },
      );
      return new Response(body, {
        status: 200,
        headers: options.length === false ? {} : { "content-length": String(stored.byteLength) },
      });
    }) as typeof globalThis.fetch;
    return { fetch, calls, wasRead: () => read };
  }

  it("returns the right attachment's bytes and type, read with one signed GET from the bucket", async () => {
    const { fetch, calls } = bucket(raw);
    const second = await adapter(fetch).fetchAttachment(attachmentRef(RECEIVED, 2));
    expect(second.contentType).toBe("image/jpeg");
    expect(Buffer.from(second.bytes).equals(Buffer.from(scan))).toBe(true);
    const first = await adapter(fetch).fetchAttachment(attachmentRef(RECEIVED, 1));
    expect(first.contentType).toBe("application/pdf");
    expect(Buffer.from(first.bytes).equals(Buffer.from(quote))).toBe(true);
    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ["GET", `https://deals-inbound-example.s3.us-east-1.amazonaws.com/${RECEIVED}`],
      ["GET", `https://deals-inbound-example.s3.us-east-1.amazonaws.com/${RECEIVED}`],
    ]);
    expect(calls[0]?.headers.get("authorization")).toMatch(
      new RegExp(`^AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/[0-9]{8}/us-east-1/s3/aws4_request`),
    );
  });

  it("refuses a reference this code does not write, and reaches no fetch", async () => {
    const { fetch, calls } = bucket(raw);
    for (const ref of [
      "att-1",
      `ses:${RECEIVED}:0`,
      `ses:${RECEIVED}:x`,
      `ses:../${RECEIVED}:1`,
      `ses:${RECEIVED}/other:1`,
      `ses:${RECEIVED}:1:2`,
    ]) {
      const error = await adapter(fetch)
        .fetchAttachment(ref)
        .catch((caught: unknown) => caught);
      expect(error, ref).toBeInstanceOf(DealerEmailError);
    }
    expect(calls).toEqual([]);
  });

  it("refuses a reference to an attachment the message does not have, or a message the bucket does not have", async () => {
    const none = await adapter(bucket(raw).fetch)
      .fetchAttachment(attachmentRef(RECEIVED, 3))
      .catch((caught: unknown) => caught);
    expect(none).toEqual(
      new DealerEmailError("the stored message has no attachment by that reference", {
        status: 404,
      }),
    );
    const missing = await adapter(bucket(undefined).fetch)
      .fetchAttachment(attachmentRef(RECEIVED, 1))
      .catch((caught: unknown) => caught);
    expect(missing).toEqual(
      new DealerEmailError("S3 has no stored message by that key", { status: 404 }),
    );
  });

  it("refuses an attachment larger than the cap it is given", async () => {
    const error = await adapter(bucket(raw).fetch)
      .fetchAttachment(attachmentRef(RECEIVED, 2), 100_000)
      .catch((caught: unknown) => caught);
    expect(error).toEqual(
      new DealerEmailError("the attachment is larger than the most that is read", { status: 413 }),
    );
  });

  it("refuses a stored message over the cap by its length, before any of its body is read", async () => {
    const tooLarge = new Uint8Array(RAW_MESSAGE_MAX_BYTES + 1);
    const stored = bucket(tooLarge);
    const error = await adapter(stored.fetch)
      .fetchAttachment(attachmentRef(RECEIVED, 1))
      .catch((caught: unknown) => caught);
    expect(error).toEqual(
      new DealerEmailError("the stored message is larger than the most that is read", {
        status: 413,
      }),
    );
    expect(stored.wasRead()).toBe(false);
    // And one that does not say its length is stopped at the cap.
    const unsaid = await adapter(bucket(tooLarge, { length: false }).fetch)
      .fetchAttachment(attachmentRef(RECEIVED, 1))
      .catch((caught: unknown) => caught);
    expect(unsaid).toBeInstanceOf(DealerEmailError);
    expect((unsaid as DealerEmailError).details.status).toBe(413);
  });
});
