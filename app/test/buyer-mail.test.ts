// The sign-in mail (src/account/buyer-mail.ts) and its two senders: the stand-in and Amazon SES
// (src/account/buyer-mail-ses.ts), with a fetch of the test's own. Nothing here reaches the network.
// What SES answers is written from its API reference and has never been compared with the service.

import { describe, expect, it } from "vitest";
import {
  mailHeaderFault,
  SIGN_IN_MAIL_IGNORE_LINE,
  SIGN_IN_MAIL_LIFE_LINE,
  SIGN_IN_MAIL_SUBJECT,
  signInCodeMail,
} from "../src/account/buyer-mail.js";
import { FakeBuyerMail } from "../src/account/buyer-mail-fake.js";
import { SesBuyerMail, type SesBuyerMailOptions } from "../src/account/buyer-mail-ses.js";

const LF = String.fromCharCode(10);

describe("the sign-in mail", () => {
  it("is the design's words, with the code and nothing else of anyone's", () => {
    expect(signInCodeMail("042917")).toEqual({
      subject: "Your Ambaron sign-in code",
      text: [
        "Your Ambaron sign-in code is 042917",
        "",
        "It works once, for 10 minutes, on the page where you asked for it.",
        "",
        "If you did not ask for it, you can ignore this email. Nobody can sign in without the code, and Ambaron will never ask you for it.",
      ].join(LF),
    });
    expect(SIGN_IN_MAIL_SUBJECT).toBe("Your Ambaron sign-in code");
    expect(SIGN_IN_MAIL_LIFE_LINE).toBe(
      "It works once, for 10 minutes, on the page where you asked for it.",
    );
    expect(SIGN_IN_MAIL_IGNORE_LINE).toContain("Ambaron will never ask you for it.");
  });

  it("holds no link, and is built from a code alone", () => {
    const mail = signInCodeMail("123456");
    expect(mail.text).not.toMatch(/https?:|www\.|\.ai\b|\.com\b/);
    for (const wrong of ["12345", "1234567", "12 456", "abcdef", "", "123456\n"]) {
      expect(() => signInCodeMail(wrong), JSON.stringify(wrong)).toThrow(
        "a sign-in mail is built only from a code",
      );
    }
    expect(signInCodeMail.length).toBe(1);
  });
});

// Made up: they only look like an access key and its secret.
const ACCESS_KEY = "AKIAEXAMPLEEXAMPLE00";
const SECRET = "looks/like+a/secret/access/key/0000000000";
const SES_ID = "010001929c4b0a3e-6b2a5f1c-1d2e-4f3a-9b8c-7d6e5f4a3b2c-000000";
const TO = "buyer@example.org";

type Call = { url: string; method: string; headers: Headers; body: string | undefined };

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

function sender(fetch: typeof globalThis.fetch, over: Partial<SesBuyerMailOptions> = {}) {
  return new SesBuyerMail({
    region: "us-east-1",
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET,
    from: "signin@ambaron.ai",
    fetch,
    ...over,
  });
}

const MAIL = { to: TO, ...signInCodeMail("042917") };

describe("sign-in mail through SES", () => {
  it("is one signed request to SendEmail, with exactly the mail, one address and no configuration set", async () => {
    const { calls, fetch } = stubFetch({
      status: 200,
      body: JSON.stringify({ MessageId: SES_ID }),
    });
    const outcome = await sender(fetch, { region: "eu-west-1" }).send(MAIL);
    expect(outcome).toEqual({ status: "sent", ref: SES_ID });
    expect(calls).toHaveLength(1);
    const [call] = calls as [Call];
    expect(call.url).toBe("https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails");
    expect(call.method).toBe("POST");
    expect(call.headers.get("authorization")).toMatch(
      new RegExp(
        `^AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/[0-9]{8}/eu-west-1/ses/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$`,
      ),
    );
    expect(JSON.stringify([...call.headers]) + (call.body ?? "")).not.toContain(SECRET);
    expect(JSON.parse(call.body ?? "")).toEqual({
      FromEmailAddress: "signin@ambaron.ai",
      Destination: { ToAddresses: [TO] },
      Content: {
        Simple: {
          Subject: { Data: "Your Ambaron sign-in code", Charset: "UTF-8" },
          Body: { Text: { Data: MAIL.text, Charset: "UTF-8" } },
        },
      },
    });
  });

  it("reads each documented refusal as failed, with its status, our code and whether it is the account's, in one request", async () => {
    // Sending paused and the account suspended are the whole account's, as the dealer adapter
    // reads them (src/dealers/ses.ts); a bad or invalid request is this one mail's.
    const cases: [string, number, number, boolean][] = [
      ["AccountSuspendedException", 400, 4, true],
      ["BadRequestException", 400, 1, false],
      ["LimitExceededException", 400, 6, true],
      ["MailFromDomainNotVerifiedException", 400, 3, true],
      ["MessageRejected", 400, 2, true],
      ["NotFoundException", 404, 9, true],
      ["SendingPausedException", 400, 5, true],
      ["AccessDeniedException", 403, 12, true],
      ["UnrecognizedClientException", 403, 15, true],
      ["ValidationError", 400, 7, false],
    ];
    for (const [type, status, code, account] of cases) {
      const { calls, fetch } = stubFetch({
        status,
        body: JSON.stringify({ message: `Email address is not verified: ${TO}` }),
        headers: { "x-amzn-ErrorType": `${type}:http://internal` },
      });
      const outcome = await sender(fetch).send(MAIL);
      expect(outcome, type).toEqual({ status: "failed", httpStatus: status, code, account });
      expect(JSON.stringify(outcome)).not.toContain(TO);
      expect(calls).toHaveLength(1);
    }
  });

  it("takes a throttle, a server error, a 200 with no message id and a timeout as unknown, never sending again", async () => {
    const answers: { status: number; body?: string; headers?: Record<string, string> }[] = [
      { status: 429, body: JSON.stringify({ message: "Too many requests" }) },
      { status: 500, body: "Internal error" },
      { status: 503, body: "" },
      { status: 200, body: "{}" },
      { status: 200, body: "not json" },
      { status: 200, body: JSON.stringify({ MessageId: "short" }) },
      { status: 500, headers: { "x-amzn-ErrorType": "MessageRejected" }, body: "{}" },
      {
        status: 400,
        headers: { "x-amzn-ErrorType": "MessageRejected" },
        body: JSON.stringify({ MessageId: SES_ID }),
      },
    ];
    for (const answer of answers) {
      const { calls, fetch } = stubFetch(answer);
      expect(await sender(fetch).send(MAIL), JSON.stringify(answer)).toEqual({
        status: "unknown",
      });
      expect(calls, JSON.stringify(answer)).toHaveLength(1);
    }
    const slow = stubFetch(
      () =>
        new Promise<Response>((_resolve, reject) =>
          setTimeout(() => reject(new Error(`timed out at ${TO}`)), 20),
        ),
    );
    expect(await sender(slow.fetch, { timeoutMs: 5 }).send(MAIL)).toEqual({ status: "unknown" });
    expect(slow.calls).toHaveLength(1);
    const thrown = stubFetch(() => Promise.reject(new TypeError("fetch failed")));
    expect(await sender(thrown.fetch).send(MAIL)).toEqual({ status: "unknown" });
  });
});

describe("the stand-in", () => {
  it("keeps what it was asked, takes it, or refuses or answers unknown when told to", async () => {
    const fake = new FakeBuyerMail();
    expect(await fake.send(MAIL)).toEqual({ status: "sent", ref: "stand-in-1" });
    expect(fake.lastCode(TO)).toBe("042917");
    fake.answer = "failed";
    expect(await fake.send(MAIL)).toEqual({
      status: "failed",
      httpStatus: 400,
      code: 0,
      account: false,
    });
    fake.answer = "account_refused";
    expect(await fake.send(MAIL)).toMatchObject({ status: "failed", account: true });
    fake.answer = "unknown";
    expect(await fake.send(MAIL)).toEqual({ status: "unknown" });
    expect(fake.asked).toHaveLength(4);
    expect(fake.sent).toEqual([MAIL]);
    expect(fake.lastCode("someone@example.org")).toBeUndefined();
  });
});

describe("an alert email through SES: an HTML part and headers", () => {
  const ALERT = {
    to: TO,
    subject: "New cars for your search",
    text: "Two new cars match.",
    html: "<p>Two new cars match.</p>",
    headers: [
      { name: "List-Unsubscribe", value: "<https://ambaron.ai/mail-stop/abc>" },
      { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
    ],
  };

  it("sends the text and the HTML as the two bodies, and the headers in Simple.Headers", async () => {
    const { calls, fetch } = stubFetch({
      status: 200,
      body: JSON.stringify({ MessageId: SES_ID }),
    });
    expect(await sender(fetch).send(ALERT)).toEqual({ status: "sent", ref: SES_ID });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]?.body ?? "").Content).toEqual({
      Simple: {
        Subject: { Data: "New cars for your search", Charset: "UTF-8" },
        Body: {
          Text: { Data: "Two new cars match.", Charset: "UTF-8" },
          Html: { Data: "<p>Two new cars match.</p>", Charset: "UTF-8" },
        },
        Headers: [
          { Name: "List-Unsubscribe", Value: "<https://ambaron.ai/mail-stop/abc>" },
          { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
        ],
      },
    });
  });

  it("offers SES nothing when a header breaks its rules, and says failed with code 0", async () => {
    const wrong = [
      [{ name: "List:Unsubscribe", value: "x" }],
      [{ name: "", value: "x" }],
      [{ name: "X-One", value: "" }],
      [{ name: "X-One", value: "line\nbreak" }],
      [{ name: "X-One", value: "café" }],
      [{ name: "X-One", value: "a".repeat(996) }],
      [{ name: "X".repeat(127), value: "a" }],
      [{ name: "X".repeat(100), value: "a".repeat(897) }],
      Array.from({ length: 16 }, (_, at) => ({ name: `X-${at}`, value: "a" })),
    ];
    for (const headers of wrong) {
      const { calls, fetch } = stubFetch({
        status: 200,
        body: JSON.stringify({ MessageId: SES_ID }),
      });
      expect(await sender(fetch).send({ ...ALERT, headers })).toEqual({
        status: "failed",
        httpStatus: 0,
        code: 0,
        account: false,
      });
      expect(calls).toHaveLength(0);
    }
    const fifteen = Array.from({ length: 15 }, (_, at) => ({ name: `X-${at}`, value: "a" }));
    expect(mailHeaderFault(fifteen)).toBeUndefined();
    expect(mailHeaderFault([{ name: "X".repeat(100), value: "a".repeat(896) }])).toBeUndefined();
  });
});
