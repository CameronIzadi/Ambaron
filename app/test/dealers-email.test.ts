// The dealer channel's seam (src/dealers/types.ts), its stand-in, and the setting that switches
// it on. Nothing sends through it yet: these pin the shape the Buying Pass builds on, and that
// with the setting off the app is as it was.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAmbaron } from "../src/app.js";
import { DefiniteFailure } from "../src/channels/types.js";
import { type Config, loadConfig, SETTING_NAMES, SettingsError } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { FakeDealerEmail } from "../src/dealers/fake.js";
import {
  ATTACHMENT_MAX_BYTES,
  DealerEmailError,
  EMAIL_TEXT_MAX,
  emailFault,
  type OutboundEmail,
  REFERENCES_MAX,
  SUBJECT_MAX,
} from "../src/dealers/types.js";
import { freshDatabase } from "./helpers.js";

const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;
const CR = String.fromCharCode(13);
const LF = String.fromCharCode(10);
const NUL = String.fromCharCode(0);

const email = (over: Partial<OutboundEmail> = {}): OutboundEmail => ({
  from: "t-3f9a2c@threads.ambaron.test",
  to: "sales@dealer.example",
  counterparty: "dealer",
  subject: "2024 Honda CR-V EX, stock 12345",
  text: `Hello,${LF}${LF}Could you send an itemised out-the-door price?${LF}`,
  ...over,
});

describe("what is checked before an email is offered to a provider", () => {
  it("passes an email code writes, with or without threading", () => {
    expect(emailFault(email())).toBeUndefined();
    expect(
      emailFault(
        email({
          counterparty: "shipper",
          inReplyTo: "<abc.123@mail.dealer.example>",
          references: ["<first@x.example>", "<abc.123@mail.dealer.example>"],
          text: `Line one${CR}${LF}Line two`,
        }),
      ),
    ).toBeUndefined();
  });

  it("refuses an address code would not write", () => {
    for (const to of [
      "",
      "sales",
      "sales@dealer",
      "Sales <sales@dealer.example>",
      "sales@dealer.example, other@x.example",
      `sales@dealer.example${LF}Bcc: a@b.example`,
      "sa les@dealer.example",
      `${"a".repeat(65)}@dealer.example`,
    ]) {
      expect(emailFault(email({ to })), to).toBe("the other side's address is not one code writes");
    }
    expect(emailFault(email({ from: "not an address" }))).toBe(
      "our address is not one code writes",
    );
    expect(emailFault(email({ counterparty: "lender" as never }))).toBe(
      "the other side is not a dealer or a shipper",
    );
  });

  it("refuses a subject that could write a header of its own, or is empty or too long", () => {
    for (const subject of [
      `Quote${CR}${LF}Bcc: a@b.example`,
      `Quote${LF}`,
      `Quote${NUL}`,
      `a${String.fromCharCode(0x7f)}`,
    ]) {
      expect(emailFault(email({ subject })), JSON.stringify(subject)).toBe(
        "the subject is not one line",
      );
    }
    for (const subject of ["", "   ", "x".repeat(SUBJECT_MAX + 1)]) {
      expect(emailFault(email({ subject }))).toBe("the subject is empty or too long");
    }
    expect(emailFault(email({ subject: "x".repeat(SUBJECT_MAX) }))).toBeUndefined();
  });

  it("refuses a body that is empty, too long or holds a control character", () => {
    expect(emailFault(email({ text: " " }))).toBe("the text is empty or too long");
    expect(emailFault(email({ text: "x".repeat(EMAIL_TEXT_MAX + 1) }))).toBe(
      "the text is empty or too long",
    );
    expect(emailFault(email({ text: `a${NUL}b` }))).toBe("the text holds a control character");
    expect(emailFault(email({ text: `a${CR}b` }))).toBe("the text holds a control character");
  });

  it("refuses threading ids that are not Message-IDs", () => {
    for (const inReplyTo of ["abc@x.example", "<abc>", `<a@b>${LF}X: y`, "<a b@c>"]) {
      expect(emailFault(email({ inReplyTo })), inReplyTo).toBe(
        "the email it answers is not named by a Message-ID",
      );
    }
    const many = Array.from({ length: REFERENCES_MAX + 1 }, (_, at) => `<id${at}@x.example>`);
    expect(emailFault(email({ references: many }))).toBe(
      "the thread's references are not Message-IDs, or are too many",
    );
    expect(emailFault(email({ references: ["plain"] }))).toBe(
      "the thread's references are not Message-IDs, or are too many",
    );
  });

  it("refuses a stop link that would break a header, and takes one code writes", () => {
    const fine = "https://ambaron.example/dealer-stop/x.y";
    expect(emailFault(email({ unsubscribeUrl: fine }))).toBeUndefined();
    expect(emailFault(email({ unsubscribeUrl: "http://localhost:3000/dealer-stop/x.y" }))).toBe(
      undefined,
    );
    for (const unsubscribeUrl of [
      "mailto:stop@ambaron.example",
      `${fine}>, <https://elsewhere.example/`,
      `${fine}${LF}X-Other: y`,
      `${fine} more`,
      `https://ambaron.example/${"x".repeat(500)}`,
      "",
    ]) {
      expect(emailFault(email({ unsubscribeUrl })), JSON.stringify(unsubscribeUrl)).toBe(
        "the stop link is not an address code writes",
      );
    }
  });
});

describe("the dealer channel's stand-in", () => {
  it("keeps what it took and reports a Message-ID of the provider's own", async () => {
    const fake = new FakeDealerEmail();
    expect(fake.name).toBe("stand-in");
    expect(fake.idempotent).toBe(false);
    const first = await fake.send(email(), "key-1");
    const second = await fake.send(email(), "key-2");
    expect(first.messageId).toMatch(/^<[0-9a-f-]{36}@stand-in\.invalid>$/);
    expect(first.messageId).not.toBe(second.messageId);
    expect(first.providerRef).not.toBe(second.providerRef);
    expect(fake.sent.map((entry) => entry.idempotencyKey)).toEqual(["key-1", "key-2"]);
    expect(fake.sent[0]?.email).toEqual(email());
    // Changing the result handed back does not change what was recorded.
    first.messageId = "<changed@x.example>";
    expect(fake.sent[0]?.result.messageId).not.toBe("<changed@x.example>");
  });

  it("refuses an email that fails the check as a definite failure, and keeps nothing", async () => {
    const fake = new FakeDealerEmail();
    await expect(fake.send(email({ subject: `a${LF}b` }), "k")).rejects.toBeInstanceOf(
      DefiniteFailure,
    );
    expect(fake.sent).toEqual([]);
    expect(fake.attempts).toBe(1);
  });

  it("can refuse, which is definite, or not answer, which is unknown", async () => {
    const fake = new FakeDealerEmail();
    fake.mode = "refuse";
    await expect(fake.send(email(), "k")).rejects.toBeInstanceOf(DefiniteFailure);
    fake.mode = "unknown";
    const unknown = await fake.send(email(), "k").catch((error: unknown) => error);
    expect(unknown).toBeInstanceOf(Error);
    expect(unknown).not.toBeInstanceOf(DefiniteFailure);
    expect(fake.sent).toEqual([]);
  });

  it("hands back an attachment by reference, up to the cap, and refuses one past it", async () => {
    const fake = new FakeDealerEmail();
    const bytes = new Uint8Array([37, 80, 68, 70]);
    fake.holdAttachment("att-1", { bytes, contentType: "application/pdf" });
    const got = await fake.fetchAttachment("att-1");
    expect(got).toEqual({ bytes, contentType: "application/pdf" });
    got.bytes[0] = 0;
    expect((await fake.fetchAttachment("att-1")).bytes[0]).toBe(37);
    await expect(fake.fetchAttachment("att-1", 3)).rejects.toEqual(
      new DealerEmailError("the attachment is larger than the most that is read", { status: 413 }),
    );
    expect((await fake.fetchAttachment("att-1", 4)).bytes.byteLength).toBe(4);
    await expect(fake.fetchAttachment("att-2")).rejects.toBeInstanceOf(DealerEmailError);
    expect(ATTACHMENT_MAX_BYTES).toBe(10 * 1024 * 1024);
  });
});

describe("the setting that switches the dealer channel on", () => {
  const PRODUCTION = {
    AMBARON_ENV: "production",
    BUYER_MAIL: "ses",
    SES_REGION: "us-east-1",
    SES_ACCESS_KEY_ID: "AKIAUNUSEDUNUSED0000",
    SES_SECRET_ACCESS_KEY: "unused-secret",
    BUYER_MAIL_FROM: "signin@example.org",
    ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street, Miami, FL 33101",
    DATABASE_URL: "postgres://unused",
    AMBARON_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
    OPENAI_API_KEY: "unused",
    CLIENT_ADDRESS_HEADER: "true-client-ip",
    PUBLIC_BASE_URL: "https://ambaron.example",
  };

  it("is off unless set, and off is valid in production", () => {
    expect(SETTING_NAMES).toContain("DEALER_EMAIL");
    expect(loadConfig(env({})).DEALER_EMAIL).toBe("off");
    expect(loadConfig(env(PRODUCTION)).DEALER_EMAIL).toBe("off");
    expect(loadConfig(env({ ...PRODUCTION, DEALER_EMAIL: "off" })).DEALER_EMAIL).toBe("off");
  });

  it("takes the stand-in outside production and refuses it in production", () => {
    expect(loadConfig(env({ DEALER_EMAIL: "stand-in" })).DEALER_EMAIL).toBe("stand-in");
    expect(() => loadConfig(env({ ...PRODUCTION, DEALER_EMAIL: "stand-in" }))).toThrow(
      new SettingsError("production needs DEALER_EMAIL to be off or a real provider"),
    );
  });

  it("refuses any other value by name", () => {
    for (const value of ["on", "Stand-in", "smtp", ""]) {
      expect(() => loadConfig(env({ DEALER_EMAIL: value })), value).toThrow(
        "these settings are not valid: DEALER_EMAIL",
      );
    }
  });
});

describe("the app with the dealer channel off and on", () => {
  let database: Database;
  beforeAll(async () => {
    database = await freshDatabase();
  });
  afterAll(async () => {
    await database.close();
  });

  it("makes no dealer channel while it is off, and the stand-in while it is the stand-in", () => {
    const off = createAmbaron(loadConfig(env({})), { database });
    expect(off.fakeDealerEmail).toBeUndefined();
    const on = createAmbaron(loadConfig(env({ DEALER_EMAIL: "stand-in" })), { database });
    expect(on.fakeDealerEmail).toBeInstanceOf(FakeDealerEmail);
    expect(on.fakeDealerEmail?.sent).toEqual([]);
  });

  it("refuses the stand-in in production where it is wired, too", () => {
    const linq = {
      LINQ_API_KEY: "k",
      LINQ_WEBHOOK_SECRET: `whsec_${Buffer.alloc(32, 9).toString("base64")}`,
      LINQ_FROM_NUMBER: "+15550109999",
    };
    // Settings that got past loadConfig, with a texting provider so that the check of texting
    // does not stop it first.
    const forced: Config = {
      ...loadConfig(env(linq)),
      AMBARON_ENV: "production",
      BUYER_MAIL: "ses",
      SES_REGION: "us-east-1",
      SES_ACCESS_KEY_ID: "AKIAUNUSEDUNUSED0000",
      SES_SECRET_ACCESS_KEY: "unused-secret",
      BUYER_MAIL_FROM: "signin@example.org",
      ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street, Miami, FL 33101",
      DEALER_EMAIL: "stand-in",
    };
    expect(() => createAmbaron(forced, { database })).toThrow(
      new SettingsError("production needs DEALER_EMAIL to be off or a real provider"),
    );
    const off: Config = { ...forced, DEALER_EMAIL: "off" };
    expect(createAmbaron(off, { database }).fakeDealerEmail).toBeUndefined();
  });
});
