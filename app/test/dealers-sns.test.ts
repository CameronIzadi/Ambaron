// The check of an SNS message (src/dealers/sns.ts), against messages signed here with the
// stand-in's certificate and with a key of the test's own. Nothing reaches the network: the
// certificate is served by a fetch of the test's own.

import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STAND_IN_SES, signSnsMessage } from "../src/dealers/fake.js";
import { SNS_MAX_BODY_BYTES, SnsVerifier } from "../src/dealers/sns.js";
import { STAND_IN_CERT_PEM } from "../src/dealers/stand-in-authority.js";
import { TEST_SNS_CERT_PEM, TEST_SNS_KEY_PEM } from "./sns-test-authority.js";

const NOW = new Date("2026-11-29T15:00:00.000Z");
const TOPIC = STAND_IN_SES.topicArn;
const SENTINEL = "sales@dealer.example says 4111 1111 1111 1111";

afterEach(() => {
  vi.restoreAllMocks();
});

/** A fetch that serves the stand-in's certificate at its address, and counts every request. */
function certFetch(served: string = STAND_IN_CERT_PEM) {
  const asked: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const address = String(input);
    asked.push(address);
    if (address === STAND_IN_SES.certUrl) {
      return new Response(served, { status: 200 });
    }
    if (address.startsWith("https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription")) {
      return new Response("<ConfirmSubscriptionResponse/>", { status: 200 });
    }
    return new Response("", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}

/** The stand-in's own verifier, which alone takes the stand-in's certificate. */
function verifier(fetch: typeof globalThis.fetch, now = NOW) {
  return new SnsVerifier({
    region: "us-east-1",
    topics: [TOPIC],
    fetch,
    now: () => now,
    acceptStandIn: true,
  });
}

/** A verifier as SES's wiring makes it: the stand-in's certificate is refused. */
function sesVerifier(fetch: typeof globalThis.fetch) {
  return new SnsVerifier({ region: "us-east-1", topics: [TOPIC], fetch, now: () => NOW });
}

const OTHER_CERT_URL = "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-other.pem";

/** A fetch that serves the test authority's certificate, and the stand-in's, each at its address. */
function twoCerts() {
  const asked: { address: string; redirect: string | undefined }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const address = String(input);
    asked.push({ address, redirect: init?.redirect });
    // A tick before answering, so that two checks that start together both miss the cache.
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (address === OTHER_CERT_URL) {
      return new Response(TEST_SNS_CERT_PEM, { status: 200 });
    }
    if (address === STAND_IN_SES.certUrl) {
      return new Response(STAND_IN_CERT_PEM, { status: 200 });
    }
    return new Response("", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}

const notification = (over: Record<string, string> = {}) => ({
  Type: "Notification",
  MessageId: randomUUID(),
  TopicArn: TOPIC,
  Subject: "Amazon SES Email Receipt Notification",
  Message: JSON.stringify({ notificationType: "Received", note: SENTINEL }),
  Timestamp: NOW.toISOString(),
  ...over,
});

const bytes = (value: unknown) => new Uint8Array(Buffer.from(JSON.stringify(value), "utf8"));

describe("a message signed as SNS signs one", () => {
  it("passes in signature version 2, with and without a subject", async () => {
    const { fetch } = certFetch();
    const signed = signSnsMessage(notification(), { version: "2" });
    const check = await verifier(fetch).check(bytes(signed));
    expect(check).toEqual({
      ok: true,
      message: {
        type: "Notification",
        messageId: signed.MessageId,
        topicArn: TOPIC,
        timestamp: NOW.toISOString(),
        message: signed.Message,
      },
    });
    const { Subject: _left, ...without } = notification();
    expect((await verifier(fetch).check(bytes(signSnsMessage(without)))).ok).toBe(true);
  });

  it("refuses signature version 1 for every type, though its SHA1 signature is good", async () => {
    const { fetch, asked } = certFetch();
    const confirmation = {
      Type: "SubscriptionConfirmation",
      MessageId: "165545c9-2a5c-472c-8df2-7ff2be2b3b1b",
      Token: "2336412f37fb687f5d51e6e241d09c805a5a57b30d712f794cc5f6a988666d92768dd60a747ba6f3",
      TopicArn: TOPIC,
      Message: "You have chosen to subscribe to the topic.",
      SubscribeURL: `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=2336412f`,
      Timestamp: NOW.toISOString(),
    };
    for (const message of [
      notification(),
      confirmation,
      { ...confirmation, Type: "UnsubscribeConfirmation" },
    ]) {
      const check = await verifier(fetch).check(bytes(signSnsMessage(message, { version: "1" })));
      expect(check, message.Type).toEqual({
        ok: false,
        reason: "the signature's version is not 2",
      });
    }
    // Refused before any certificate is fetched.
    expect(asked).toHaveLength(0);
  });

  it("builds the string to sign the way AWS's page shows it", async () => {
    // The page's own example, in order, each name and value on its own line, with one newline
    // at the end: signed here by hand, it must pass.
    const fields = {
      Message: "My Test Message",
      MessageId: "4d4dc071-ddbf-465d-bba8-08f81c89da64",
      Subject: "My subject",
      Timestamp: NOW.toISOString(),
      TopicArn: TOPIC,
      Type: "Notification",
    };
    const { createSign } = await import("node:crypto");
    const { STAND_IN_KEY_PEM } = await import("../src/dealers/stand-in-authority.js");
    const toSign = `Message\nMy Test Message\nMessageId\n4d4dc071-ddbf-465d-bba8-08f81c89da64\nSubject\nMy subject\nTimestamp\n${NOW.toISOString()}\nTopicArn\n${TOPIC}\nType\nNotification\n`;
    const signature = createSign("RSA-SHA256")
      .update(toSign, "utf8")
      .sign(STAND_IN_KEY_PEM, "base64");
    const message = {
      ...fields,
      SignatureVersion: "2",
      Signature: signature,
      SigningCertURL: STAND_IN_SES.certUrl,
    };
    expect((await verifier(certFetch().fetch).check(bytes(message))).ok).toBe(true);
  });

  it("passes a subscription's confirmation, whose signature covers its address and token", async () => {
    const signed = signSnsMessage({
      Type: "SubscriptionConfirmation",
      MessageId: randomUUID(),
      Token: "2336412f37fb687f5d51e6e2425f004aed",
      TopicArn: TOPIC,
      Message: "You have chosen to subscribe to the topic.",
      SubscribeURL: `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=2336412f37fb687f5d51e6e2425f004aed`,
      Timestamp: NOW.toISOString(),
    });
    const check = await verifier(certFetch().fetch).check(bytes(signed));
    expect(check.ok && check.message.type).toBe("SubscriptionConfirmation");
    // Its address changed after signing is refused like any other field.
    const moved = { ...signed, SubscribeURL: "https://sns.us-east-1.amazonaws.com/?Action=Other" };
    expect((await verifier(certFetch().fetch).check(bytes(moved))).ok).toBe(false);
  });

  it("fetches a certificate once and keeps it by its address", async () => {
    const { fetch, asked } = certFetch();
    const check = verifier(fetch);
    for (let at = 0; at < 3; at += 1) {
      expect((await check.check(bytes(signSnsMessage(notification())))).ok).toBe(true);
    }
    expect(asked).toEqual([STAND_IN_SES.certUrl]);
  });

  it("keeps certificates apart by address, shares one request between checks that miss together, and never follows a redirect", async () => {
    const { fetch, asked } = twoCerts();
    const check = sesVerifier(fetch);
    const other = () =>
      bytes(signSnsMessage(notification(), { key: TEST_SNS_KEY_PEM, certUrl: OTHER_CERT_URL }));
    const results = await Promise.all([
      check.check(other()),
      check.check(other()),
      check.check(other()),
    ]);
    expect(results.map((result) => result.ok)).toEqual([true, true, true]);
    expect(asked).toEqual([{ address: OTHER_CERT_URL, redirect: "error" }]);
    // Signed by the test authority but naming the stand-in's address: that address's own
    // certificate is fetched, and the signature is not its.
    const crossed = bytes(
      signSnsMessage(notification(), { key: TEST_SNS_KEY_PEM, certUrl: STAND_IN_SES.certUrl }),
    );
    expect(await check.check(crossed)).toMatchObject({ ok: false });
    expect(asked.map((ask) => ask.address)).toEqual([OTHER_CERT_URL, STAND_IN_SES.certUrl]);
    // An answer that redirects is not followed, and no certificate is had from it.
    const redirecting = (async () =>
      new Response("", {
        status: 301,
        headers: { location: OTHER_CERT_URL },
      })) as unknown as typeof globalThis.fetch;
    expect(await sesVerifier(redirecting).check(other())).toEqual({
      ok: false,
      reason: "the signing certificate could not be had",
    });
  });

  it("refuses the stand-in's certificate outside the stand-in's own wiring, whatever serves it", async () => {
    const { fetch } = certFetch();
    expect(await sesVerifier(fetch).check(bytes(signSnsMessage(notification())))).toEqual({
      ok: false,
      reason: "the signing certificate could not be had",
    });
    // The same certificate served at another SNS address is refused too.
    const elsewhere = (async () =>
      new Response(STAND_IN_CERT_PEM, { status: 200 })) as unknown as typeof globalThis.fetch;
    expect(
      await sesVerifier(elsewhere).check(
        bytes(signSnsMessage(notification(), { certUrl: OTHER_CERT_URL })),
      ),
    ).toMatchObject({ ok: false });
  });

  it("stops reading a certificate past its byte cap", async () => {
    let pulled = 0;
    const endless = (async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulled += 1;
              controller.enqueue(new Uint8Array(4096).fill(0x41));
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 200 },
      )) as unknown as typeof globalThis.fetch;
    expect(await verifier(endless).check(bytes(signSnsMessage(notification())))).toEqual({
      ok: false,
      reason: "the signing certificate could not be had",
    });
    // Sixteen kilobytes and one chunk more, and no further.
    expect(pulled).toBeLessThanOrEqual(6);
  });
});

describe("a message that is refused", () => {
  async function refusedFor(message: unknown, fetch = certFetch().fetch, now = NOW) {
    const said = vi.spyOn(console, "log");
    const warned = vi.spyOn(console, "warn");
    const erred = vi.spyOn(console, "error");
    const infoed = vi.spyOn(console, "info");
    const check = await verifier(fetch, now).check(
      message instanceof Uint8Array ? message : bytes(message),
    );
    // Nothing of a refused body is logged, and the reason is our own words.
    for (const spy of [said, warned, erred, infoed]) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(check.ok).toBe(false);
    const reason = check.ok ? "" : check.reason;
    expect(reason).not.toContain("dealer.example");
    expect(reason).not.toContain("4111");
    return reason;
  }

  it("refuses a field changed after signing", async () => {
    for (const field of ["Message", "MessageId", "Subject", "Type"]) {
      const signed = signSnsMessage(notification());
      const changed = {
        ...signed,
        [field]: field === "Type" ? "UnsubscribeConfirmation" : `${signed[field]}x`,
      };
      expect(await refusedFor(changed), field).not.toBe("");
    }
    expect(await refusedFor({ ...signSnsMessage(notification()), Message: "{}" })).toBe(
      "the signature does not match",
    );
  });

  it("refuses a signed Subject absorbed into MessageId, whose string to sign is the same bytes", async () => {
    const signed = signSnsMessage(notification({ Subject: "My subject" }));
    const { Subject: _absorbed, ...rest } = signed;
    // "MessageId\n<id>\nSubject\nMy subject\n" reads the same whether Subject is a field or a
    // tail of MessageId's value.
    const absorbed = { ...rest, MessageId: `${signed.MessageId}\nSubject\nMy subject` };
    expect(await refusedFor(absorbed)).toBe("a field the signature covers is not in its form");
  });

  it("refuses each covered field out of its form: a line break, a long or non-ASCII subject, a topic that is no ARN", async () => {
    const outOfForm: Record<string, string>[] = [
      { MessageId: "not-a-uuid" },
      { Subject: `two${String.fromCharCode(10)}lines` },
      { Subject: "s".repeat(100) },
      { Subject: ` leading space` },
      { Subject: `caf${String.fromCharCode(0xe9)}` },
      { TopicArn: "arn:aws:sqs:us-east-1:000000000000:ambaron-stand-in" },
      { Timestamp: `${NOW.toISOString()}${String.fromCharCode(10)}` },
    ];
    for (const over of outOfForm) {
      expect(await refusedFor(signSnsMessage(notification(over))), JSON.stringify(over)).toMatch(
        /not in its form|not ours/,
      );
    }
    // A subject of 99 printable characters is in its form.
    expect(
      (
        await verifier(certFetch().fetch).check(
          bytes(signSnsMessage(notification({ Subject: "s".repeat(99) }))),
        )
      ).ok,
    ).toBe(true);
  });

  it("refuses a message signed by a key that is not the certificate's", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const signed = signSnsMessage(notification(), {
      key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    });
    expect(await refusedFor(signed)).toBe("the signature does not match");
  });

  it("refuses a message from a topic that is not ours, before fetching anything", async () => {
    const { fetch, asked } = certFetch();
    const other = "arn:aws:sns:us-east-1:111111111111:someone-else";
    expect(await refusedFor(signSnsMessage(notification({ TopicArn: other })), fetch)).toBe(
      "the message is from a topic that is not ours",
    );
    expect(asked).toEqual([]);
  });

  it("refuses a message older than SNS's hour of retries, or from the future, and takes one inside them", async () => {
    const old = new Date(NOW.getTime() - 66 * 60_000).toISOString();
    expect(await refusedFor(signSnsMessage(notification({ Timestamp: old })))).toBe(
      "the message's time is too far from now",
    );
    const ahead = new Date(NOW.getTime() + 6 * 60_000).toISOString();
    expect(await refusedFor(signSnsMessage(notification({ Timestamp: ahead })))).toBe(
      "the message's time is too far from now",
    );
    expect(await refusedFor(signSnsMessage(notification({ Timestamp: "yesterday" })))).toBe(
      "a field the signature covers is not in its form",
    );
    const retried = new Date(NOW.getTime() - 60 * 60_000).toISOString();
    expect(
      (
        await verifier(certFetch().fetch).check(
          bytes(signSnsMessage(notification({ Timestamp: retried }))),
        )
      ).ok,
    ).toBe(true);
  });

  it("refuses a certificate address that is not on our region's SNS host, before any request", async () => {
    const { fetch, asked } = certFetch();
    for (const certUrl of [
      "https://sns.us-east-1.amazonaws.com.evil.example/cert.pem",
      "https://evil.example/SimpleNotificationService-1.pem",
      "https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-1.pem",
      "https://sns.us-east-1.amazonaws.com:8443/SimpleNotificationService-1.pem",
      "http://sns.us-east-1.amazonaws.com/SimpleNotificationService-1.pem",
      "https://user:pass@sns.us-east-1.amazonaws.com/SimpleNotificationService-1.pem",
      "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-1.pem?x=1",
      "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-1.pem#x",
      "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-1.txt",
      "https://sns.us-east-1.amazonaws.com/a/../b.pem",
      "not an address",
    ]) {
      expect(await refusedFor(signSnsMessage(notification(), { certUrl }), fetch), certUrl).toMatch(
        /^the certificate's address/,
      );
    }
    expect(asked).toEqual([]);
  });

  it("refuses a body over 1 MB before it is parsed", async () => {
    const large = new Uint8Array(2 * 1024 * 1024).fill(0x7b);
    expect(large.byteLength).toBeGreaterThan(SNS_MAX_BODY_BYTES);
    expect(await refusedFor(large)).toBe("the body is too large");
  });

  it("refuses what is not an SNS message, an unknown version and a missing field", async () => {
    expect(await refusedFor(new Uint8Array(Buffer.from("not json")))).toBe("the body is not JSON");
    expect(await refusedFor([1, 2])).toBe("the body is not a JSON object");
    expect(await refusedFor({ ...signSnsMessage(notification()), Type: "Other" })).toBe(
      "the message is of no type SNS signs",
    );
    expect(await refusedFor({ ...signSnsMessage(notification()), SignatureVersion: "3" })).toBe(
      "the signature's version is not 2",
    );
    const { Message: _gone, ...noMessage } = signSnsMessage(notification());
    expect(await refusedFor(noMessage)).toBe("a field the signature covers is missing or not text");
    expect(await refusedFor({ ...signSnsMessage(notification()), Signature: "!!" })).toBe(
      "the signature is not base64",
    );
  });

  it("refuses when the certificate cannot be had or is not a certificate", async () => {
    expect(
      await refusedFor(signSnsMessage(notification()), certFetch("not a certificate").fetch),
    ).toBe("the signing certificate could not be had");
    const failing = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof globalThis.fetch;
    expect(await refusedFor(signSnsMessage(notification()), failing)).toBe(
      "the signing certificate could not be had",
    );
  });

  it("refuses a certificate outside its dates", async () => {
    // The stand-in's certificate runs from 2020 to 2120.
    const before = new Date("2019-06-01T00:00:00.000Z");
    expect(
      await refusedFor(
        signSnsMessage(notification({ Timestamp: before.toISOString() })),
        certFetch().fetch,
        before,
      ),
    ).toBe("the signing certificate could not be had");
  });
});

describe("confirming a subscription", () => {
  const confirmation = (subscribeUrl: string) => ({
    type: "SubscriptionConfirmation" as const,
    messageId: randomUUID(),
    topicArn: TOPIC,
    timestamp: NOW.toISOString(),
    subscribeUrl,
  });

  it("asks once, only for an address on our region's SNS host", async () => {
    const { fetch, asked } = certFetch();
    const url = `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=abc`;
    expect(await verifier(fetch).confirm(confirmation(url))).toBe("confirmed");
    expect(asked).toEqual([url]);
    for (const other of [
      "https://evil.example/?Action=ConfirmSubscription",
      "http://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription",
      "https://sns.us-east-1.amazonaws.com:444/?Action=ConfirmSubscription",
      "https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription",
    ]) {
      expect(await verifier(fetch).confirm(confirmation(other)), other).toBe("refused");
    }
    expect(asked).toEqual([url]);
  });

  it("says to retry when SNS does not answer, fails on the way or answers 5xx or 429, and not for another 4xx", async () => {
    const url = "https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc";
    const answering = (status: number) =>
      (async () => new Response("", { status })) as unknown as typeof globalThis.fetch;
    for (const status of [500, 503, 429]) {
      expect(await verifier(answering(status)).confirm(confirmation(url)), String(status)).toBe(
        "retry",
      );
    }
    expect(await verifier(answering(404)).confirm(confirmation(url))).toBe("refused");
    const failing = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof globalThis.fetch;
    expect(await verifier(failing).confirm(confirmation(url))).toBe("retry");
    let aborted = false;
    const silent = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(init.signal?.reason);
        });
      })) as typeof globalThis.fetch;
    const quick = new SnsVerifier({
      region: "us-east-1",
      topics: [TOPIC],
      fetch: silent,
      now: () => NOW,
      timeoutMs: 20,
    });
    expect(await quick.confirm(confirmation(url))).toBe("retry");
    expect(aborted).toBe(true);
  });
});
