// The owner's email (docs/owner.md): what is built for each fault, and the Amazon SES sender
// (src/owner/ses-mail.ts) with a fetch of the test's own. Nothing here reaches the network. What
// SES answers is written from its API reference, read on 2026-12-01, and has never been compared
// with the live service.

import { describe, expect, it } from "vitest";
import { DefiniteFailure } from "../src/channels/types.js";
import { FakeOwnerMail } from "../src/owner/fake-mail.js";
import { OWNER_FAULT_NAMES, OWNER_FAULTS } from "../src/owner/faults.js";
import {
  OWNER_EMAIL_LAST_LINE,
  type OwnerEmail,
  OwnerMailRefused,
  ownerFaultEmail,
} from "../src/owner/mail.js";
import { readSesAnswer, SesOwnerMail, type SesOwnerMailOptions } from "../src/owner/ses-mail.js";

const LF = String.fromCharCode(10);
const ID = "3f6c2b1a-9d8e-4f7a-8b6c-5d4e3f2a1b0c";
const DAY = "2026-12-01";

describe("the email built for a fault", () => {
  it("holds exactly the fault's fixed words, its name and its one id, for every fault on the list", () => {
    expect(OWNER_FAULT_NAMES.length).toBeGreaterThan(0);
    for (const fault of OWNER_FAULT_NAMES) {
      const entry = OWNER_FAULTS[fault];
      const about = entry.about === "day" ? DAY : ID;
      const label = entry.about === "day" ? "Day" : "Id";
      expect(ownerFaultEmail(fault, about), fault).toEqual({
        subject: `Ambaron fault: ${fault}`,
        text: [
          entry.says,
          entry.toDo,
          "",
          `Fault: ${fault}`,
          `${label}: ${about}`,
          "",
          "Every stored fault is listed by npm run faults.",
        ].join(LF),
      });
    }
    expect(OWNER_EMAIL_LAST_LINE).toBe("Every stored fault is listed by npm run faults.");
  });

  it("is written in full for one fault, as the owner reads it", () => {
    expect(ownerFaultEmail("listings_budget_reached", DAY).text).toBe(
      [
        "The day's budget for car listings is used up. Searches and checks are refused until midnight UTC.",
        "Raise LISTINGS_DAILY_BUDGET_CENTS if the spending is expected, or read the log for what spent it.",
        "",
        "Fault: listings_budget_reached",
        "Day: 2026-12-01",
        "",
        "Every stored fault is listed by npm run faults.",
      ].join(LF),
    );
  });

  it("takes the name and the id and nothing else", () => {
    // Checked by the compiler, never run: each line below fails to compile without its mark.
    const neverRun = () => {
      // @ts-expect-error: the builder takes no third argument, so no caller can add a word.
      ownerFaultEmail("deletion_stuck", ID, "the buyer's name");
      // @ts-expect-error: and no name that is not on the list.
      ownerFaultEmail("refund_failed", ID);
    };
    expect(typeof neverRun).toBe("function");
    expect(ownerFaultEmail.length).toBe(2);
  });
});

// Made up: they only look like an access key and its secret.
const ACCESS_KEY = "AKIAEXAMPLEEXAMPLE00";
const SECRET = "looks/like+a/secret/access/key/0000000000";
const SES_ID = "010001929c4b0a3e-6b2a5f1c-1d2e-4f3a-9b8c-7d6e5f4a3b2c-000000";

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

function sender(fetch: typeof globalThis.fetch, over: Partial<SesOwnerMailOptions> = {}) {
  return new SesOwnerMail({
    region: "us-east-1",
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET,
    from: "owner@example.org",
    to: "owner@example.org",
    fetch,
    ...over,
  });
}

const EMAIL: OwnerEmail = ownerFaultEmail("deletion_stuck", ID);

/** What a send threw, or undefined when it resolved. */
async function thrown(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("the owner's email through SES", () => {
  it("is one signed request to SES's SendEmail, with exactly the email, one address and nothing more", async () => {
    const { calls, fetch } = stubFetch({
      status: 200,
      body: JSON.stringify({ MessageId: SES_ID }),
    });
    await sender(fetch, { region: "eu-west-1", from: "alerts@ambaron.ai" }).send(EMAIL);
    expect(calls).toHaveLength(1);
    const [call] = calls as [Call];
    expect(call.url).toBe("https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails");
    expect(call.method).toBe("POST");
    expect(call.headers.get("authorization")).toMatch(
      new RegExp(
        `^AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/[0-9]{8}/eu-west-1/ses/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$`,
      ),
    );
    expect(call.headers.get("x-amz-date")).toMatch(/^[0-9]{8}T[0-9]{6}Z$/);
    expect(JSON.stringify([...call.headers]) + (call.body ?? "")).not.toContain(SECRET);
    // No configuration set, no custom header, no HTML, no reply-to, no tags.
    expect(JSON.parse(call.body ?? "")).toEqual({
      FromEmailAddress: "alerts@ambaron.ai",
      Destination: { ToAddresses: ["owner@example.org"] },
      Content: {
        Simple: {
          Subject: { Data: "Ambaron fault: deletion_stuck", Charset: "UTF-8" },
          Body: { Text: { Data: EMAIL.text, Charset: "UTF-8" } },
        },
      },
    });
  });

  it("reads each documented refusal as a definite failure with our word, and nothing of SES's own", async () => {
    // The type, its status, our word and our numeric code (the dealer adapter's, for one type).
    const cases: [string, number, string, number][] = [
      ["AccountSuspendedException", 400, "account_suspended", 4],
      ["BadRequestException", 400, "bad_request", 1],
      ["LimitExceededException", 400, "limit_exceeded", 6],
      ["MailFromDomainNotVerifiedException", 400, "mail_from_not_verified", 3],
      ["MessageRejected", 400, "message_rejected", 2],
      ["NotFoundException", 404, "not_found", 9],
      ["SendingPausedException", 400, "sending_paused", 5],
      ["AccessDeniedException", 403, "access_denied", 12],
      ["UnrecognizedClientException", 403, "unrecognized_client", 15],
      ["ValidationError", 400, "validation_error", 7],
    ];
    for (const [type, status, word, code] of cases) {
      const said = "Email address is not verified: owner@example.org (secret-detail)";
      for (const where of ["header", "body"] as const) {
        const { calls, fetch } = stubFetch({
          status,
          body: JSON.stringify(
            where === "body"
              ? { __type: `com.amazonaws.ses#${type}`, message: said }
              : { message: said },
          ),
          headers: where === "header" ? { "x-amzn-ErrorType": `${type}:http://internal` } : {},
        });
        const error = await thrown(sender(fetch).send(EMAIL));
        expect(error, `${type} ${where}`).toBeInstanceOf(OwnerMailRefused);
        expect(error).toBeInstanceOf(DefiniteFailure);
        expect((error as OwnerMailRefused).reason).toBe(word);
        // As the adapter rule asks: fixed wording, the status and our numeric code.
        expect((error as OwnerMailRefused).status).toBe(status);
        expect((error as OwnerMailRefused).code).toBe(code);
        expect((error as Error).message).toBe(
          `the mail provider refused the owner's email and nothing went out: HTTP ${status}, code ${code}`,
        );
        expect(String((error as Error).message)).not.toContain("secret-detail");
        expect(calls).toHaveLength(1);
      }
    }
  });

  it("takes a throttle, a 500, a 200 with no message id, a timeout and a refusal with the wrong status as unknown", async () => {
    const answers: { status: number; body?: string; headers?: Record<string, string> }[] = [
      { status: 429, body: JSON.stringify({ message: "Too many requests" }) },
      {
        status: 429,
        headers: { "x-amzn-ErrorType": "TooManyRequestsException" },
        body: "{}",
      },
      { status: 500, body: "Internal error" },
      { status: 503, body: "" },
      { status: 200, body: "{}" },
      { status: 200, body: "not json" },
      { status: 200, body: JSON.stringify({ MessageId: SES_ID, message: "but also an error" }) },
      { status: 200, body: JSON.stringify({ MessageId: "short" }) },
      // A refusal type with a status it is not documented with.
      { status: 500, headers: { "x-amzn-ErrorType": "MessageRejected" }, body: "{}" },
      // A header and a body that disagree.
      {
        status: 400,
        headers: { "x-amzn-ErrorType": "MessageRejected" },
        body: JSON.stringify({ __type: "BadRequestException" }),
      },
      // A refusal that also names a message.
      {
        status: 400,
        headers: { "x-amzn-ErrorType": "MessageRejected" },
        body: JSON.stringify({ MessageId: SES_ID }),
      },
    ];
    for (const answer of answers) {
      const { calls, fetch } = stubFetch(answer);
      const error = await thrown(sender(fetch).send(EMAIL));
      expect(error, JSON.stringify(answer)).toBeInstanceOf(Error);
      expect(error, JSON.stringify(answer)).not.toBeInstanceOf(DefiniteFailure);
      expect(calls, JSON.stringify(answer)).toHaveLength(1);
    }
    // No answer in time, and a network error: unknown too, and the runtime's words are not kept.
    const slow = stubFetch(
      () =>
        new Promise<Response>((_resolve, reject) =>
          setTimeout(() => reject(new Error("timed out at owner@example.org")), 20),
        ),
    );
    const late = await thrown(sender(slow.fetch, { timeoutMs: 5 }).send(EMAIL));
    expect(late).not.toBeInstanceOf(DefiniteFailure);
    expect(String((late as Error).message)).not.toContain("owner@example.org");
    expect(slow.calls).toHaveLength(1);
  });

  it("resolves on a 200 with SES's message id", async () => {
    const { fetch } = stubFetch({ status: 200, body: JSON.stringify({ MessageId: SES_ID }) });
    expect(await thrown(sender(fetch).send(EMAIL))).toBeUndefined();
    expect(readSesAnswer(200, null, { MessageId: SES_ID })).toEqual({ kind: "sent" });
  });

  it("marks sending paused and a suspended account as the whole account's, a bad request as not", () => {
    expect(readSesAnswer(400, "SendingPausedException", {})).toEqual({
      kind: "refused",
      word: "sending_paused",
      status: 400,
      code: 5,
      account: true,
    });
    expect(readSesAnswer(400, "AccountSuspendedException", {})).toMatchObject({
      word: "account_suspended",
      account: true,
    });
    expect(readSesAnswer(400, "BadRequestException", {})).toMatchObject({ account: false });
  });
});

describe("the stand-in", () => {
  it("keeps what it was asked, and refuses or fails unknown when told to", async () => {
    const fake = new FakeOwnerMail();
    await fake.send(EMAIL);
    fake.answer = { kind: "refuse", word: "message_rejected" };
    const refused = await thrown(fake.send(EMAIL));
    expect(refused).toBeInstanceOf(OwnerMailRefused);
    expect((refused as OwnerMailRefused).reason).toBe("message_rejected");
    fake.answer = { kind: "unknown" };
    expect(await thrown(fake.send(EMAIL))).not.toBeInstanceOf(DefiniteFailure);
    expect(fake.asked).toHaveLength(3);
    expect(fake.sent).toEqual([EMAIL]);
  });
});
