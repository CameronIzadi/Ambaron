// Telnyx's webhooks for dealer texts (src/reaching/telnyx-inbound.ts): the signature first, then
// each kind of event, and the stand-in provider and delivery builders (src/reaching/fake.ts).
// Every key and number here is made up; the keys are made in the test.

import { generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DefiniteFailure } from "../src/channels/types.js";
import { DEALER_TEXT_BODY_MAX } from "../src/events/types.js";
import {
  rawPublicKeyBase64,
  StandInDealerTexts,
  signTelnyxDelivery,
  telnyxEnvelope,
  telnyxReceived,
  telnyxStatus,
} from "../src/reaching/fake.js";
import { DealerTextStopped } from "../src/reaching/provider.js";
import {
  DEALER_TEXT_PICTURES_ONLY,
  DEALER_TEXT_TOO_LONG,
  TelnyxDeliveries,
  telnyxPublicKey,
} from "../src/reaching/telnyx-inbound.js";

const keys = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const PUBLIC = rawPublicKeyBase64(keys.publicKey);
const NOW = new Date("2026-12-08T12:00:00Z");
const SECONDS = Math.floor(NOW.getTime() / 1000);
const DEALER = "+13055550199";
const OURS = "+13055550101";

const reader = new TelnyxDeliveries(PUBLIC);

function delivered(rawBody: string, at = SECONDS, privateKey = keys.privateKey) {
  return reader.read({ rawBody, headers: signTelnyxDelivery(privateKey, rawBody, at), now: NOW });
}

describe("the key", () => {
  it("is 32 bytes in base64, and anything else is refused without its value", () => {
    expect(PUBLIC).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    for (const bad of ["", "not base64!", Buffer.alloc(31).toString("base64"), `${PUBLIC}AA`]) {
      expect(() => telnyxPublicKey(bad)).toThrow(
        "TELNYX_PUBLIC_KEY must be 32 bytes in base64, as Telnyx shows it",
      );
    }
  });
});

describe("the signature", () => {
  const body = telnyxReceived({ from: DEALER, to: OURS, text: "Yes it is available" });

  it("lets a delivery signed with Telnyx's key over the raw body through", async () => {
    expect((await delivered(body))?.kind).toBe("text");
  });

  it("refuses another key, a changed body, and a timestamp off by more than five minutes", async () => {
    expect(await delivered(body, SECONDS, other.privateKey)).toBeUndefined();
    const headers = signTelnyxDelivery(keys.privateKey, body, SECONDS);
    const changed = body.replace("available", "sold");
    expect(await reader.read({ rawBody: changed, headers, now: NOW })).toBeUndefined();
    expect(await reader.read({ rawBody: `${body} `, headers, now: NOW })).toBeUndefined();
    expect(await delivered(body, SECONDS - 301)).toBeUndefined();
    expect(await delivered(body, SECONDS + 301)).toBeUndefined();
    expect((await delivered(body, SECONDS - 300))?.kind).toBe("text");
    expect((await delivered(body, SECONDS + 300))?.kind).toBe("text");
  });

  it("is checked over the bytes as they came, not over a decoding of them", async () => {
    const bytes = (text: string) => new Uint8Array(Buffer.from(text, "utf8"));
    // The same body as bytes passes, as the route hands it.
    expect(
      (
        await reader.read({
          rawBody: bytes(body),
          headers: signTelnyxDelivery(keys.privateKey, body, SECONDS),
          now: NOW,
        })
      )?.kind,
    ).toBe("text");
    // A byte that is not UTF-8, inside the words: a decoding replaces it with U+FFFD, so a
    // signature over the decoded text would have passed. Over the bytes it does not.
    const at = body.indexOf("available");
    const bad = new Uint8Array([...bytes(body.slice(0, at)), 0xff, ...bytes(body.slice(at))]);
    const decoded = new TextDecoder().decode(bad);
    expect(
      await reader.read({
        rawBody: bad,
        headers: signTelnyxDelivery(keys.privateKey, decoded, SECONDS),
        now: NOW,
      }),
    ).toBeUndefined();
    // A byte-order mark: a text decoding drops it. Signed without it, the body with it is refused.
    const withMark = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes(body)]);
    expect(
      await reader.read({
        rawBody: withMark,
        headers: signTelnyxDelivery(keys.privateKey, body, SECONDS),
        now: NOW,
      }),
    ).toBeUndefined();
  });

  it("refuses missing headers, a timestamp that is not seconds, and a signature not 64 bytes", async () => {
    const good = signTelnyxDelivery(keys.privateKey, body, SECONDS);
    const without = (name: string) => {
      const headers = new Headers(good);
      headers.delete(name);
      return headers;
    };
    const replaced = (name: string, value: string) => {
      const headers = new Headers(good);
      headers.set(name, value);
      return headers;
    };
    for (const headers of [
      without("telnyx-signature-ed25519"),
      without("telnyx-timestamp"),
      replaced("telnyx-timestamp", `${SECONDS}.0`),
      replaced("telnyx-timestamp", "-1"),
      replaced("telnyx-signature-ed25519", Buffer.alloc(63).toString("base64")),
      replaced("telnyx-signature-ed25519", "not base64"),
    ]) {
      expect(await reader.read({ rawBody: body, headers, now: NOW })).toBeUndefined();
    }
  });

  it("reads nothing of a body over its limit, signed or not", async () => {
    const huge = telnyxReceived({ from: DEALER, to: OURS, text: "x".repeat(300_000) });
    expect(await delivered(huge)).toBeUndefined();
  });

  it("refuses a signed body that is not Telnyx's envelope", async () => {
    for (const raw of ["not json", "[]", JSON.stringify({ data: { event_type: "x" } })]) {
      expect(await delivered(raw)).toBeUndefined();
    }
  });
});

describe("message.received", () => {
  it("is a dealer's text with the message's id, the two numbers and the words", async () => {
    const id = randomUUID();
    const read = await delivered(
      telnyxReceived({ id, from: DEALER, to: OURS, text: "Still here" }),
    );
    expect(read).toEqual({
      kind: "text",
      event: {
        type: "dealer.text",
        source: "telnyx",
        externalId: id,
        to: OURS,
        from: DEALER,
        text: "Still here",
        media: 0,
        providerStop: false,
      },
    });
  });

  it("keeps the message's id through a redelivery under a new event id", async () => {
    const id = randomUUID();
    const first = await delivered(telnyxReceived({ id, from: DEALER, to: OURS, text: "Hi" }));
    const again = await delivered(telnyxReceived({ id, from: DEALER, to: OURS, text: "Hi" }));
    expect(first?.kind === "text" && first.event.externalId).toBe(id);
    expect(again?.kind === "text" && again.event.externalId).toBe(id);
  });

  it("marks Telnyx's own STOP, and nothing else, as the provider's stop", async () => {
    const stop = await delivered(
      telnyxReceived({ from: DEALER, to: OURS, text: "STOP", autoresponseType: "STOP" }),
    );
    expect(stop?.kind === "text" && stop.event.providerStop).toBe(true);
    for (const type of ["HELP", "START", "stop"]) {
      const read = await delivered(
        telnyxReceived({ from: DEALER, to: OURS, text: "x", autoresponseType: type }),
      );
      expect(read?.kind === "text" && read.event.providerStop).toBe(false);
    }
  });

  it("counts pictures without their addresses, and marks a text of pictures alone", async () => {
    const read = await delivered(telnyxReceived({ from: DEALER, to: OURS, text: "", media: 2 }));
    expect(read?.kind === "text" && read.event).toMatchObject({
      text: DEALER_TEXT_PICTURES_ONLY,
      media: 2,
    });
    expect(JSON.stringify(read)).not.toContain("media.example.invalid");
    const many = await delivered(telnyxReceived({ from: DEALER, to: OURS, text: "a", media: 25 }));
    expect(many?.kind === "text" && many.event.media).toBe(20);
  });

  it("replaces an overlong text whole and never cuts it", async () => {
    const exact = "y".repeat(DEALER_TEXT_BODY_MAX);
    const fits = await delivered(telnyxReceived({ from: DEALER, to: OURS, text: exact }));
    expect(fits?.kind === "text" && fits.event.text).toBe(exact);
    const over = await delivered(telnyxReceived({ from: DEALER, to: OURS, text: `${exact}y` }));
    expect(over?.kind === "text" && over.event.text).toBe(DEALER_TEXT_TOO_LONG);
  });

  it("makes what the database cannot hold U+FFFD", async () => {
    const nul = String.fromCharCode(0);
    const half = String.fromCharCode(0xd800);
    const read = await delivered(
      telnyxReceived({ from: DEALER, to: OURS, text: `a${nul}b${half}c` }),
    );
    const fffd = String.fromCharCode(0xfffd);
    expect(read?.kind === "text" && read.event.text).toBe(`a${fffd}b${fffd}c`);
  });

  it("ignores a number off the North American plan, a group text, an empty one and our own", async () => {
    for (const body of [
      telnyxReceived({ from: "+447700900123", to: OURS, text: "hi" }),
      telnyxReceived({ from: DEALER, to: "+15551234", text: "hi" }),
      telnyxReceived({ from: "Dealer", to: OURS, text: "hi" }),
      telnyxReceived({ from: DEALER, to: OURS, text: "   " }),
      telnyxEnvelope("message.received", {
        id: randomUUID(),
        direction: "inbound",
        from: { phone_number: DEALER },
        to: [{ phone_number: OURS }, { phone_number: "+13055550122" }],
        text: "group",
      }),
      telnyxEnvelope("message.received", {
        id: randomUUID(),
        direction: "outbound",
        from: { phone_number: DEALER },
        to: [{ phone_number: OURS }],
        text: "echo",
      }),
    ]) {
      expect(await delivered(body)).toEqual({ kind: "ignored" });
    }
  });

  it("refuses a text with no id, no recipients, or words that are not text", async () => {
    for (const payload of [
      { direction: "inbound", from: { phone_number: DEALER }, to: [{ phone_number: OURS }] },
      { id: randomUUID(), direction: "inbound", from: { phone_number: DEALER }, to: [] },
      {
        id: randomUUID(),
        direction: "inbound",
        from: { phone_number: DEALER },
        to: [{ phone_number: OURS }],
        text: 42,
      },
    ]) {
      expect(await delivered(telnyxEnvelope("message.received", payload))).toBeUndefined();
    }
  });
});

describe("message.sent and message.finalized", () => {
  const id = randomUUID();

  it("reports delivered and failed, with the failure's code as digits", async () => {
    expect(
      await delivered(telnyxStatus({ id, status: "delivered", from: OURS, to: DEALER })),
    ).toEqual({ kind: "status", providerRef: id, delivery: "delivered", failureCode: null });
    for (const status of ["delivery_failed", "sending_failed"]) {
      expect(
        await delivered(telnyxStatus({ id, status, from: OURS, to: DEALER, errorCode: "40001" })),
      ).toEqual({ kind: "status", providerRef: id, delivery: "failed", failureCode: "40001" });
    }
    expect(
      await delivered(
        telnyxStatus({ id, status: "delivery_failed", from: OURS, to: DEALER, errorCode: "abc" }),
      ),
    ).toEqual({ kind: "status", providerRef: id, delivery: "failed", failureCode: null });
  });

  it("ignores what is not final", async () => {
    for (const [eventType, status] of [
      ["message.sent", "sent"],
      ["message.finalized", "delivery_unconfirmed"],
      ["message.finalized", "queued"],
    ] as const) {
      expect(
        await delivered(telnyxStatus({ id, eventType, status, from: OURS, to: DEALER })),
      ).toEqual({ kind: "ignored" });
    }
  });

  it("refuses a report with no message id in its form", async () => {
    expect(
      await delivered(telnyxStatus({ id: "nope", status: "delivered", from: OURS, to: DEALER })),
    ).toBeUndefined();
  });
});

describe("other events", () => {
  it("are ignored", async () => {
    expect(await delivered(telnyxEnvelope("call.initiated", { id: randomUUID() }))).toEqual({
      kind: "ignored",
    });
  });
});

describe("the stand-in provider", () => {
  const text = { from: OURS, to: DEALER, text: "Is it available?", idempotencyKey: "k".repeat(40) };

  it("records a text it takes, and answers a repeated key with the same id once", async () => {
    const stand = new StandInDealerTexts();
    const first = await stand.send(text);
    const again = await stand.send(text);
    expect(again).toEqual(first);
    expect(stand.sent).toHaveLength(1);
    expect(stand.attempts).toBe(2);
    await expect(stand.send({ ...text, text: "other words" })).rejects.toBeInstanceOf(
      DefiniteFailure,
    );
  });

  it("refuses, stops and leaves the outcome unknown as told", async () => {
    const stand = new StandInDealerTexts();
    stand.mode = "stop";
    await expect(stand.send(text)).rejects.toBeInstanceOf(DealerTextStopped);
    stand.mode = "refuse_account";
    const refused = await stand.send(text).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(DefiniteFailure);
    expect((refused as DefiniteFailure).accountRefused).toBe(true);
    stand.mode = "unknown";
    const unknown = await stand.send(text).catch((error: unknown) => error);
    expect(unknown).not.toBeInstanceOf(DefiniteFailure);
    stand.mode = "send";
    stand.stopped.add(DEALER);
    await expect(stand.send(text)).rejects.toBeInstanceOf(DealerTextStopped);
    expect(stand.sent).toHaveLength(0);
  });
});
