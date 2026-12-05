// The reader of what SES delivers once the SNS check has passed (src/dealers/ses-inbound.ts),
// over mail kept by the stand-in as SES's receipt rule keeps it in S3. Nothing reaches the
// network. The notifications' shapes are those of SES's developer guide, read on 2026-11-29.

import { describe, expect, it } from "vitest";
import {
  cleanFileName,
  cleanMailText,
  cleanSubject,
  DEALER_NO_SENDER,
  DEALER_TOO_LONG_SUBJECT,
  DEALER_TOO_LONG_TEXT,
  DEALER_UNREADABLE_TEXT,
} from "../src/dealers/clean-mail.js";
import { FakeDealerEmail, STAND_IN_SES } from "../src/dealers/fake.js";
import { HTML_TO_TEXT_MAX, MAIL_AT_ONCE } from "../src/dealers/mime.js";
import type { RawMailStore } from "../src/dealers/ses.js";
import {
  NO_THREAD_DROPPED,
  readSesNotice,
  type SesInboundOptions,
  VIRUS_DROPPED,
} from "../src/dealers/ses-inbound.js";
import { DEALER_TEXT_MAX, type DealerMessage } from "../src/events/types.js";
import { rawMail, someBytes } from "./mail-fixtures.js";

const DOMAIN = "deals.example.org";
const OURS = "q-abcdefghijkmnpqr@deals.example.org";
const NUL = String.fromCharCode(0);
const FFFD = String.fromCharCode(0xfffd);
const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);

/** The stand-in's store, counting what is read from it. */
function counted(fake: FakeDealerEmail): RawMailStore & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    get: async (key: string) => {
      reads.push(key);
      return fake.store.get(key);
    },
  };
}

function options(store: RawMailStore, over: Partial<SesInboundOptions> = {}): SesInboundOptions {
  return {
    domain: DOMAIN,
    bucket: STAND_IN_SES.bucket,
    inboundTopic: STAND_IN_SES.topicArn,
    eventsTopic: STAND_IN_SES.topicArn,
    store,
    source: "ses",
    // Every address at our domain is taken to be a thread's here, unless a test says otherwise.
    threads: async (addresses) => new Set(addresses),
    ...over,
  };
}

/** The Message of the signed body the stand-in would post. */
function messageOf(body: string): string {
  return (JSON.parse(body) as { Message: string }).Message;
}

async function deliver(
  raw: Uint8Array,
  recipients: readonly string[] = [OURS],
  verdicts?: Partial<Record<"spam" | "virus" | "spf" | "dkim" | "dmarc", string>>,
) {
  const fake = new FakeDealerEmail();
  const store = counted(fake);
  const { body, sesId } = fake.receive(raw, recipients, verdicts ? { verdicts } : {});
  const notice = await readSesNotice(options(store), STAND_IN_SES.topicArn, messageOf(body));
  return { notice, sesId, store };
}

function onlyEvent(notice: Awaited<ReturnType<typeof readSesNotice>>): DealerMessage {
  if (notice.kind !== "mail" || notice.events.length !== 1) {
    throw new Error(`expected one mail event, got ${JSON.stringify(notice).slice(0, 200)}`);
  }
  return notice.events[0] as DealerMessage;
}

describe("a mail SES received for one of our addresses", () => {
  it("is read from its plain-text part, with its threading ids and SES's verdicts", async () => {
    const { notice, sesId, store } = await deliver(
      rawMail({
        text: "Out the door is $27,412.50.\nThanks, Pat",
        messageId: "<reply.1@mail.dealer.example>",
        inReplyTo: "<first@email.amazonses.com>",
        references: "<first@email.amazonses.com> <reply.0@mail.dealer.example>",
      }),
      [OURS.toUpperCase()],
      { spam: "GRAY", dmarc: "FAIL", dkim: "PROCESSING_FAILED" },
    );
    expect(store.reads).toEqual([sesId]);
    expect(onlyEvent(notice)).toEqual({
      type: "dealer.message",
      source: "ses",
      externalId: `${sesId}:q-abcdefghijkmnpqr`,
      to: OURS,
      from: "sales@dealer.example",
      subject: "Re: 2024 Honda CR-V EX",
      text: "Out the door is $27,412.50.\nThanks, Pat",
      attachments: [],
      messageId: "<reply.1@mail.dealer.example>",
      inReplyTo: "<first@email.amazonses.com>",
      references: ["<first@email.amazonses.com>", "<reply.0@mail.dealer.example>"],
      verdicts: { spam: "gray", virus: "pass", spf: "pass", dkim: "unknown", dmarc: "fail" },
      // The stand-in's envelope sender is bounce@dealer.example; the mail carries no signature.
      envelopeDomain: "dealer.example",
    });
  });

  it("keeps the envelope sender's domain from the notice and every DKIM signature's d= domain", async () => {
    const fake = new FakeDealerEmail();
    const { body } = fake.receive(
      rawMail({
        text: "Hello",
        dkimSignatures: [
          "v=1; a=rsa-sha256; c=relaxed/relaxed; d=Mail.Dealer.example; s=sel;\r\n h=from:to; bh=abc=; b=xyz",
          "d=amazonses.com; v=1; a=rsa-sha256; s=x; b=q",
          "v=1; a=rsa-sha256; s=nodomain; b=q",
          "v=1; d=not a domain; b=q",
        ],
      }),
      [OURS],
      { source: "Bounces+123@Bounce.Dealer.example" },
    );
    const event = onlyEvent(
      await readSesNotice(options(fake.store), STAND_IN_SES.topicArn, messageOf(body)),
    );
    expect(event.envelopeDomain).toBe("bounce.dealer.example");
    expect(event.dkimDomains).toEqual(["mail.dealer.example", "amazonses.com", "", ""]);
  });

  it("keeps no envelope domain for an empty or unreadable envelope sender, and no list when unsigned", async () => {
    for (const source of ["", "<>", "no-at-sign", "x@under_score.example", "x@-bad.example"]) {
      const fake = new FakeDealerEmail();
      const { body } = fake.receive(rawMail({ text: "Hello" }), [OURS], { source });
      const event = onlyEvent(
        await readSesNotice(options(fake.store), STAND_IN_SES.topicArn, messageOf(body)),
      );
      expect(event.envelopeDomain, source).toBeUndefined();
      expect(event.dkimDomains, source).toBeUndefined();
    }
  });

  it("marks a list of signatures cut at the cap, so that it can never be read as all aligned", async () => {
    const fake = new FakeDealerEmail();
    const many = Array.from({ length: 12 }, () => "v=1; d=dealer.example; b=q");
    const { body } = fake.receive(rawMail({ text: "Hello", dkimSignatures: many }), [OURS]);
    const event = onlyEvent(
      await readSesNotice(options(fake.store), STAND_IN_SES.topicArn, messageOf(body)),
    );
    expect(event.dkimDomains).toHaveLength(10);
    expect(event.dkimDomains?.at(-1)).toBe("");
  });

  it("reads d= by RFC 6376's tag-list rules: names in their case, a repeated tag or a broken list unread", async () => {
    const fake = new FakeDealerEmail();
    const { body } = fake.receive(
      rawMail({
        text: "Hello",
        dkimSignatures: [
          "v=1; D=shop.example; d=other.example; b=q",
          "v=1; D=shop.example; b=q",
          "v=1; d=shop.example; d=other.example; b=q",
          "v=1; d=dealer.example; b=q; b=r",
          "v=1;; d=dealer.example; b=q",
          "v=1; d=dealer.example; =x",
          "v=1; 1x=y; d=dealer.example",
          "v=1; d=; b=q",
          "v=1; a=rsa-sha256; d=dealer.example;\r\n\ts=sel; b=q;",
        ],
      }),
      [OURS],
    );
    const event = onlyEvent(
      await readSesNotice(options(fake.store), STAND_IN_SES.topicArn, messageOf(body)),
    );
    expect(event.dkimDomains).toEqual([
      "other.example",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "dealer.example",
    ]);
  });

  it("reads no sender from a mail that does not name exactly one mailbox in exactly one From", async () => {
    const twoFroms = (raw: Uint8Array) =>
      new Uint8Array(Buffer.concat([Buffer.from("From: sales@other.example\r\n"), raw]));
    for (const raw of [
      rawMail({ text: "Hello", from: "sales@dealer.example, sender@other.example" }),
      rawMail({ text: "Hello", from: "Dealers: sales@dealer.example;" }),
      rawMail({ text: "Hello", from: "undisclosed" }),
      twoFroms(rawMail({ text: "Hello" })),
    ]) {
      expect(onlyEvent((await deliver(raw)).notice).from).toBe(DEALER_NO_SENDER);
    }
    expect(onlyEvent((await deliver(rawMail({ text: "Hello" }))).notice).from).toBe(
      "sales@dealer.example",
    );
  });

  it("takes the plain text over the HTML, and the library's text when there is only HTML", async () => {
    const both = onlyEvent(
      (await deliver(rawMail({ text: "The plain words.", html: "<p>The <b>HTML</b> words.</p>" })))
        .notice,
    );
    expect(both.text).toBe("The plain words.");
    const htmlOnly = onlyEvent(
      (
        await deliver(
          rawMail({
            html: '<html><body><p>Out the door: <b>$27,412</b></p><script>alert(1)</script><a href="https://x.example">see</a></body></html>',
          }),
        )
      ).notice,
    );
    expect(htmlOnly.text).toContain("Out the door: $27,412");
    expect(htmlOnly.text).not.toMatch(/<[a-z/]/i);
    expect(htmlOnly.text).not.toContain("alert(1)");
  });

  it("lists two attachments by reference, name, type and size, and reads neither", async () => {
    const quote = someBytes(48_213);
    const order = someBytes(9_000, 2);
    const { notice, sesId } = await deliver(
      rawMail({
        text: "Attached.",
        attachments: [
          { name: "quote.pdf", contentType: "application/pdf", bytes: quote },
          { name: "scans/order.jpg", contentType: "IMAGE/JPEG", bytes: order, inline: true },
        ],
      }),
    );
    expect(onlyEvent(notice).attachments).toEqual([
      { ref: `ses:${sesId}:1`, name: "quote.pdf", contentType: "application/pdf", bytes: 48_213 },
      { ref: `ses:${sesId}:2`, name: "order.jpg", contentType: "image/jpeg", bytes: 9_000 },
    ]);
  });

  it("can then fetch either attachment by its reference, through the stand-in", async () => {
    const fake = new FakeDealerEmail();
    const quote = someBytes(48_213);
    const { body } = fake.receive(
      rawMail({
        text: "Attached.",
        attachments: [{ name: "quote.pdf", contentType: "application/pdf", bytes: quote }],
      }),
      [OURS],
    );
    const event = onlyEvent(
      await readSesNotice(options(fake.store), STAND_IN_SES.topicArn, messageOf(body)),
    );
    const fetched = await fake.fetchAttachment(event.attachments[0]?.ref ?? "");
    expect(Buffer.from(fetched.bytes).equals(Buffer.from(quote))).toBe(true);
  });

  it("replaces words over the cap whole with the marker, and never cuts them", async () => {
    const long = `${"x".repeat(DEALER_TEXT_MAX)} and the end`;
    const event = onlyEvent((await deliver(rawMail({ text: long }))).notice);
    expect(event.text).toBe(DEALER_TOO_LONG_TEXT);
    const fits = "y".repeat(DEALER_TEXT_MAX);
    expect(onlyEvent((await deliver(rawMail({ text: fits }))).notice).text).toBe(fits);
    expect(
      onlyEvent((await deliver(rawMail({ text: "ok", subject: "s".repeat(201) }))).notice).subject,
    ).toBe(DEALER_TOO_LONG_SUBJECT);
  });

  it("makes a NUL, a lone surrogate and unseen characters fit to store", async () => {
    const event = onlyEvent(
      (
        await deliver(
          rawMail({ text: `Price${NUL} is ${RLO}fixed${ZWSP}.`, subject: `Re:${RLO} quote` }),
        )
      ).notice,
    );
    expect(event.text).toBe(`Price${FFFD} is fixed.`);
    expect(event.subject).toBe("Re: quote");
    // A lone surrogate cannot travel in UTF-8 mail; the cleaning that catches one is the same.
    const lone = `a${String.fromCharCode(0xd800)}b`;
    expect(cleanMailText(lone)).toBe(`a${FFFD}b`);
    expect(cleanSubject(lone)).toBe(`a${FFFD}b`);
    expect(cleanMailText(`one\r\ntwo\rthree${String.fromCharCode(0x2028)}four`)).toBe(
      "one\ntwo\nthree\nfour",
    );
    expect(cleanFileName(`../../${RLO}evil.pdf`)).toBe("evil.pdf");
  });

  it("drops a mail whose virus verdict is not a pass, reading nothing of it", async () => {
    for (const status of ["FAIL", "GRAY", "PROCESSING_FAILED"]) {
      const { notice, store } = await deliver(rawMail({ text: "hello" }), [OURS], {
        virus: status,
      });
      expect(notice, status).toEqual({ kind: "dropped", reason: VIRUS_DROPPED });
      expect(store.reads, status).toEqual([]);
    }
    expect(VIRUS_DROPPED).not.toMatch(/@/);
  });

  it("raises one event for each of our addresses it was for, and none for another domain's", async () => {
    const second = "q-zyxwvutsrqpnmkjh@deals.example.org";
    const { notice, sesId } = await deliver(rawMail({ text: "To both of you." }), [
      OURS,
      "someone@elsewhere.example",
      second,
      OURS,
      "q-abcdefghijkmnpqr@deals.example.org.evil.example",
    ]);
    if (notice.kind !== "mail") {
      throw new Error("expected mail");
    }
    expect(notice.events.map((event) => [event.to, event.externalId])).toEqual([
      [OURS, `${sesId}:q-abcdefghijkmnpqr`],
      [second, `${sesId}:q-zyxwvutsrqpnmkjh`],
    ]);
    const { notice: none, store } = await deliver(rawMail({ text: "hi" }), [
      "q-abcdefghijkmnpqr@other.example",
    ]);
    expect(none.kind).toBe("dropped");
    expect(store.reads).toEqual([]);
  });

  it("drops a threading id that is not a Message-ID, and marks a sender it cannot read", async () => {
    const event = onlyEvent(
      (
        await deliver(
          rawMail({
            from: "not an address",
            text: "hi",
            messageId: "no-brackets@x.example",
            inReplyTo: "<a b@x.example>",
          }),
        )
      ).notice,
    );
    // The library writes an id without brackets with them, which is then in our form.
    expect(event.messageId).toBe("<no-brackets@x.example>");
    expect(event.inReplyTo).toBeUndefined();
    expect(event.from).toBe(DEALER_NO_SENDER);
  });

  it("refuses a receipt whose action is not the S3 action of our bucket, before reading anything", async () => {
    const fake = new FakeDealerEmail();
    const store = counted(fake);
    const { body, sesId } = fake.receive(rawMail({ text: "hi" }), [OURS]);
    const message = JSON.parse(messageOf(body));
    for (const action of [
      { ...message.receipt.action, type: "SNS" },
      { ...message.receipt.action, bucketName: "someone-elses" },
      { ...message.receipt.action, objectKey: `prefix/${sesId}` },
    ]) {
      const notice = await readSesNotice(
        options(store),
        STAND_IN_SES.topicArn,
        JSON.stringify({ ...message, receipt: { ...message.receipt, action } }),
      );
      expect(notice.kind).toBe("unreadable");
    }
    expect(store.reads).toEqual([]);
  });

  it("takes a receipt only from the inbound topic", async () => {
    const fake = new FakeDealerEmail();
    const { body } = fake.receive(rawMail({ text: "hi" }), [OURS]);
    const notice = await readSesNotice(
      options(fake.store, { inboundTopic: "arn:aws:sns:us-east-1:000000000000:other" }),
      STAND_IN_SES.topicArn,
      messageOf(body),
    );
    expect(notice.kind).toBe("ignored");
  });
});

describe("a bounce or a complaint about one of our sends", () => {
  const SENT = "010001929c4b0a3e-6b2a5f1c-1d2e-4f3a-9b8c-7d6e5f4a3b2c-000000";

  it("names the send by SES's id, and says whether a bounce is permanent", async () => {
    const fake = new FakeDealerEmail();
    const read = (body: string) =>
      readSesNotice(options(fake.store), STAND_IN_SES.topicArn, messageOf(body));
    expect(await read(fake.report(SENT, "Bounce"))).toEqual({
      kind: "outcome",
      outcome: { providerRef: SENT, kind: "bounce", permanent: true },
    });
    expect(await read(fake.report(SENT, "Bounce", { bounceType: "Transient" }))).toEqual({
      kind: "outcome",
      outcome: { providerRef: SENT, kind: "bounce", permanent: false },
    });
    expect(await read(fake.report(SENT, "Complaint"))).toEqual({
      kind: "outcome",
      outcome: { providerRef: SENT, kind: "complaint", permanent: false },
    });
  });

  it("reads one without event publishing too, and ignores the other kinds of event", async () => {
    const read = (message: unknown, topic = STAND_IN_SES.topicArn) =>
      readSesNotice(options(new FakeDealerEmail().store), topic, JSON.stringify(message));
    expect(
      await read({ notificationType: "Complaint", mail: { messageId: SENT }, complaint: {} }),
    ).toEqual({
      kind: "outcome",
      outcome: { providerRef: SENT, kind: "complaint", permanent: false },
    });
    for (const eventType of ["Delivery", "Send", "Open", "Click", "DeliveryDelay"]) {
      expect((await read({ eventType, mail: { messageId: SENT } })).kind, eventType).toBe(
        "ignored",
      );
    }
    expect((await read({ eventType: "Bounce", mail: { messageId: "<x@y>" } })).kind).toBe(
      "unreadable",
    );
    expect(
      (
        await readSesNotice(
          options(new FakeDealerEmail().store, {
            eventsTopic: "arn:aws:sns:us-east-1:000000000000:events",
          }),
          STAND_IN_SES.topicArn,
          JSON.stringify({ eventType: "Bounce", mail: { messageId: SENT }, bounce: {} }),
        )
      ).kind,
    ).toBe("ignored");
  });
});

describe("reading a mail with a bound on what is held", () => {
  it("reads nothing from the store for a mail for none of our threads, and only our threads' copies", async () => {
    const fake = new FakeDealerEmail();
    const store = counted(fake);
    const second = "q-zyxwvutsrqpnmkjh@deals.example.org";
    const { body } = fake.receive(rawMail({ text: "hi" }), [OURS, second]);
    const none = await readSesNotice(
      options(store, { threads: async () => new Set() }),
      STAND_IN_SES.topicArn,
      messageOf(body),
    );
    expect(none).toEqual({ kind: "dropped", reason: NO_THREAD_DROPPED });
    expect(store.reads).toEqual([]);
    const one = await readSesNotice(
      options(store, { threads: async () => new Set([second]) }),
      STAND_IN_SES.topicArn,
      messageOf(body),
    );
    expect(one.kind === "mail" && one.events.map((event) => event.to)).toEqual([second]);
  });

  it("fetches and parses at most MAIL_AT_ONCE mails at a time, the rest waiting their turn", async () => {
    const fake = new FakeDealerEmail();
    let inFlight = 0;
    let most = 0;
    const slow: RawMailStore = {
      get: async (key) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        const raw = await fake.store.get(key);
        inFlight -= 1;
        return raw;
      },
    };
    const bodies = Array.from({ length: 6 }, (_, at) =>
      messageOf(fake.receive(rawMail({ text: `mail ${at}` }), [OURS]).body),
    );
    const notices = await Promise.all(
      bodies.map((message) => readSesNotice(options(slow), STAND_IN_SES.topicArn, message)),
    );
    expect(notices.map((notice) => notice.kind)).toEqual(Array(6).fill("mail"));
    expect(most).toBe(MAIL_AT_ONCE);
  });

  it("lists each attachment at the place fetching it finds it, though the reader kept none of its bytes", async () => {
    const fake = new FakeDealerEmail();
    const parts = [someBytes(30_000, 1), someBytes(12_000, 2), someBytes(5_000, 3)];
    const { body } = fake.receive(
      rawMail({
        text: "Three attached.",
        attachments: parts.map((bytes, at) => ({
          name: `part-${at}.bin`,
          contentType: "application/octet-stream",
          bytes,
          inline: at === 1,
        })),
      }),
      [OURS],
    );
    const event = onlyEvent(
      await readSesNotice(options(fake.store), STAND_IN_SES.topicArn, messageOf(body)),
    );
    expect(event.attachments.map((attachment) => attachment.bytes)).toEqual([
      30_000, 12_000, 5_000,
    ]);
    for (const [at, listed] of event.attachments.entries()) {
      const fetched = await fake.fetchAttachment(listed.ref);
      expect(
        Buffer.from(fetched.bytes).equals(Buffer.from(parts[at] as Uint8Array)),
        listed.ref,
      ).toBe(true);
    }
  });
});

describe("a mail whose only words are HTML", () => {
  it("is stored with the HTML's words when the HTML part sits beside an attachment", async () => {
    const event = onlyEvent(
      (
        await deliver(
          rawMail({
            html: "<p>Out the door: <b>$27,412</b></p>",
            attachments: [
              { name: "quote.pdf", contentType: "application/pdf", bytes: someBytes(100) },
            ],
          }),
        )
      ).notice,
    );
    expect(event.text).toContain("Out the door: $27,412");
    expect(event.text).not.toMatch(/<[a-z/]/i);
  });

  it("is stored with the whole-body marker, never blank, when its HTML is over the limit", async () => {
    const huge = `<p>${"x ".repeat(HTML_TO_TEXT_MAX / 2 + 10)}</p>`;
    for (const raw of [
      rawMail({ html: huge }),
      rawMail({
        html: huge,
        attachments: [{ name: "a.pdf", contentType: "application/pdf", bytes: someBytes(10) }],
      }),
    ]) {
      expect(onlyEvent((await deliver(raw)).notice).text).toBe(DEALER_UNREADABLE_TEXT);
    }
  });
});

describe("caps counted in one unit", () => {
  it("keeps a file name of astral characters to 200 UTF-16 units, so the mail still passes the event's schema", async () => {
    // 150 characters outside the Basic Multilingual Plane: 150 code points, 300 code units.
    const astral = String.fromCodePoint(0x1f697).repeat(150);
    const name = cleanFileName(`${astral}.pdf`);
    expect(name.length).toBeLessThanOrEqual(200);
    expect(name.length % 2).toBe(0);
    const event = onlyEvent(
      (
        await deliver(
          rawMail({
            text: "attached",
            attachments: [
              { name: `${astral}.pdf`, contentType: "application/pdf", bytes: someBytes(10) },
            ],
          }),
        )
      ).notice,
    );
    expect(event.attachments[0]?.name.length).toBeLessThanOrEqual(200);
  });
});
