// The dealer channel's webhook (POST /webhooks/dealer-email) and what the router and the runner
// do with a dealer's email: deliveries signed by the stand-in as SNS signs them, carrying mail
// the stand-in keeps as SES's receipt rule keeps it. Nothing reaches the network.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ScriptedModel } from "../src/agent/models/scripted.js";
import { createAmbaron } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { dealerEmails, dealerThreads } from "../src/db/schema/pass.js";
import { customers, events, messages, runs } from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { FakeDealerEmail, STAND_IN_SES, signSnsMessage } from "../src/dealers/fake.js";
import { DEALER_EMAIL_REFUSED, recordDealerEmail } from "../src/dealers/outgoing.js";
import { NO_THREAD_DROPPED } from "../src/dealers/ses-inbound.js";
import { openThread } from "../src/dealers/threads.js";
import { SIGNUP_CODE_REMOVED } from "../src/events/router.js";
import { Vault } from "../src/secrets/vault.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";
import { rawMail } from "./mail-fixtures.js";
import { TEST_SNS_CERT_PEM, TEST_SNS_KEY_PEM } from "./sns-test-authority.js";

const DOMAIN = "deals.example.com";
const ROUTE = "/webhooks/dealer-email";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

interface Buyer {
  scope: Scope;
  thread: typeof dealerThreads.$inferSelect;
}

function channel(queueMode: "immediate" | "manual" = "immediate"): {
  h: Harness;
  fake: FakeDealerEmail;
} {
  const h = harness(database, {
    queueMode,
    script: replyOnce("hello"),
    settings: { DEALER_EMAIL: "stand-in", DEALER_EMAIL_DOMAIN: DOMAIN },
    dealerOutreach: { mayContact: async () => true },
  });
  const fake = h.ambaron.fakeDealerEmail;
  if (!fake) {
    throw new Error("the stand-in should be on");
  }
  return { h, fake };
}

async function buyer(h: Harness, theirAddress = "sales@dealer.example"): Promise<Buyer> {
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const thread = await scope.run((tx) =>
    openThread(tx, {
      customerId: scope.customerId,
      counterparty: "dealer",
      theirAddress,
      domain: DOMAIN,
    }),
  );
  return { scope, thread };
}

function post(h: Harness, body: string) {
  return h.ambaron.http.request(ROUTE, {
    method: "POST",
    body,
    headers: { "content-type": "text/plain; charset=UTF-8" },
  });
}

async function counts(h: Harness) {
  return systemRun(h.ambaron.db, async (tx) => ({
    events: (await tx.select({ id: events.id }).from(events)).length,
    messages: (await tx.select({ id: messages.id }).from(messages)).length,
    runs: (await tx.select({ id: runs.id }).from(runs)).length,
    emails: (await tx.select({ id: dealerEmails.id }).from(dealerEmails)).length,
  }));
}

async function emailsOf(b: Buyer) {
  return b.scope.run((tx) =>
    tx.select().from(dealerEmails).where(eq(dealerEmails.threadId, b.thread.id)),
  );
}

describe("mail to one of our thread addresses", () => {
  it("is stored once in that buyer's thread at trust dealer, with no model run and no text to the buyer", async () => {
    const { h, fake } = channel();
    const b = await buyer(h);
    const modelCalls = h.model.requests.length;
    const textsBefore = h.messaging.sent.length;
    const { body, sesId } = fake.receive(
      rawMail({
        to: b.thread.ourAddress,
        text: "Out the door is $27,412.50.",
        messageId: "<reply.1@mail.dealer.example>",
      }),
      [b.thread.ourAddress],
      { at: h.clock.now(), verdicts: { dmarc: "FAIL" } },
    );
    const response = await post(h, body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "received" });
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.customerId, b.scope.customerId)),
    ).then((rows) => rows.filter((row) => row.type === "dealer.message"));
    expect(event?.trust).toBe("dealer");
    expect(event?.status).toBe("done");
    const stored = await emailsOf(b);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      direction: "in",
      fromAddress: "sales@dealer.example",
      toAddress: b.thread.ourAddress,
      text: "Out the door is $27,412.50.",
      messageId: "<reply.1@mail.dealer.example>",
      senderMatches: true,
      afterClose: false,
      eventId: event?.id,
      providerRef: `stand-in:${sesId}:${b.thread.ourAddress.split("@")[0]}`,
      verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "fail" },
    });
    expect(h.model.requests).toHaveLength(modelCalls);
    expect(h.messaging.sent).toHaveLength(textsBefore);
    // The same delivery again, as SNS retries: stored once.
    const again = await post(h, body);
    expect(again.status).toBe(200);
    expect(await emailsOf(b)).toHaveLength(1);
    const dealerRuns = await b.scope.run((tx) =>
      tx.select().from(runs).where(eq(runs.trust, "dealer")),
    );
    expect(dealerRuns).toEqual([]);
  });

  it("has a dealer's card number and one of our own links removed before it is stored", async () => {
    const { h, fake } = channel();
    const b = await buyer(h);
    const link = `https://ambaron.test/a/${"x".repeat(43)}`;
    const { body } = fake.receive(
      rawMail({
        text: `Card on file 4111 1111 1111 1111. Approve here: ${link}`,
        subject: "Re: card 4111 1111 1111 1111",
      }),
      [b.thread.ourAddress],
      { at: h.clock.now() },
    );
    expect((await post(h, body)).status).toBe(200);
    const [stored] = await emailsOf(b);
    expect(stored?.text).not.toContain("4111");
    expect(stored?.text).not.toContain("x".repeat(43));
    expect(stored?.subject).not.toContain("4111");
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.customerId, b.scope.customerId)),
    ).then((rows) => rows.filter((row) => row.type === "dealer.message"));
    expect(JSON.stringify(event?.payload)).not.toContain("4111");
  });

  it("has a sign-up code removed from its subject and words before the event is stored", async () => {
    const { h, fake } = channel();
    const b = await buyer(h);
    const signedUp = await h.ambaron.account.signUp("pat@example.com", undefined);
    if (!signedUp.ok) {
      throw new Error("the sign-up was refused");
    }
    const code = signedUp.code;
    const { body } = fake.receive(
      rawMail({ text: `Forwarding the code ${code} you sent.`, subject: `Code ${code}` }),
      [b.thread.ourAddress],
      { at: h.clock.now() },
    );
    expect((await post(h, body)).status).toBe(200);
    const [stored] = await emailsOf(b);
    expect(stored?.text).toBe(`Forwarding the code ${SIGNUP_CODE_REMOVED} you sent.`);
    expect(stored?.subject).toBe(`Code ${SIGNUP_CODE_REMOVED}`);
    const kept = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.customerId, b.scope.customerId)),
    );
    expect(JSON.stringify(kept)).not.toContain(code);
  });

  it("from another sender, or after the thread closed, is stored and marked so", async () => {
    const { h, fake } = channel();
    const b = await buyer(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: h.clock.now() })
        .where(eq(dealerThreads.id, b.thread.id)),
    );
    const { body } = fake.receive(
      rawMail({ from: "Someone <someone@elsewhere.example>", text: "Still interested?" }),
      [b.thread.ourAddress.toUpperCase()],
      { at: h.clock.now() },
    );
    expect((await post(h, body)).status).toBe(200);
    const [stored] = await emailsOf(b);
    expect(stored).toMatchObject({
      fromAddress: "someone@elsewhere.example",
      senderMatches: false,
      afterClose: true,
    });
  });

  it("that arrived before its thread closed is not marked as after the close, however late it is handled", async () => {
    const { h, fake } = channel("manual");
    const b = await buyer(h);
    await h.ambaron.inlineQueue?.drain();
    const { body } = fake.receive(rawMail({ text: "Here is the price." }), [b.thread.ourAddress], {
      at: h.clock.now(),
    });
    expect((await post(h, body)).status).toBe(200);
    // The thread closes after the mail came and before the queue reaches it.
    h.clock.advanceMinutes(5);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: h.clock.now() })
        .where(eq(dealerThreads.id, b.thread.id)),
    );
    await h.ambaron.inlineQueue?.drain();
    const [stored] = await emailsOf(b);
    expect(stored?.afterClose).toBe(false);
  });

  it("for two buyers' addresses is stored in each buyer's own thread", async () => {
    const { h, fake } = channel();
    const [one, two] = [await buyer(h), await buyer(h)];
    const { body } = fake.receive(
      rawMail({ text: "To you both." }),
      [one.thread.ourAddress, two.thread.ourAddress],
      { at: h.clock.now() },
    );
    expect((await post(h, body)).status).toBe(200);
    expect(await emailsOf(one)).toHaveLength(1);
    expect(await emailsOf(two)).toHaveLength(1);
    // Neither buyer's scope sees the other's.
    const seen = await one.scope.run((tx) => tx.select().from(dealerEmails));
    expect(seen.every((email) => email.customerId === one.scope.customerId)).toBe(true);
  });
});

describe("mail that leaves nothing", () => {
  it("to an address that is no thread's is not read from the store, and stores no event, no email and no run, with one fixed line", async () => {
    const { h, fake } = channel();
    await buyer(h);
    const before = await counts(h);
    const info = vi.spyOn(console, "info");
    const reads = vi.spyOn(fake.store, "get");
    const { body } = fake.receive(rawMail({ text: "hello" }), [`q-nobodyhere23456@${DOMAIN}`], {
      at: h.clock.now(),
    });
    expect((await post(h, body)).status).toBe(200);
    expect(reads).not.toHaveBeenCalled();
    expect(await counts(h)).toEqual(before);
    const lines = info.mock.calls.map((call) => String(call[0]));
    expect(lines).toContain(`dealer-email: dropped: ${NO_THREAD_DROPPED}`);
    expect(lines.join("\n")).not.toContain("nobodyhere");
  });

  it("with a virus verdict that is not a pass stores nothing", async () => {
    const { h, fake } = channel();
    const b = await buyer(h);
    const before = await counts(h);
    const { body } = fake.receive(rawMail({ text: "open the file" }), [b.thread.ourAddress], {
      at: h.clock.now(),
      verdicts: { virus: "FAIL" },
    });
    const response = await post(h, body);
    expect(response.status).toBe(200);
    expect(await counts(h)).toEqual(before);
  });

  it("that fails the signature check gets one fixed 400 and reaches nothing", async () => {
    const { h, fake } = channel();
    const b = await buyer(h);
    const before = await counts(h);
    const reads = vi.spyOn(fake.store, "get");
    const { body } = fake.receive(rawMail({ text: "hello" }), [b.thread.ourAddress], {
      at: h.clock.now(),
    });
    const signed = JSON.parse(body) as Record<string, string>;
    const forged = [
      { ...signed, Message: `${signed.Message} ` },
      { ...signed, TopicArn: "arn:aws:sns:us-east-1:111111111111:other" },
      { ...signed, SigningCertURL: "https://evil.example/cert.pem" },
      // Signed rightly, but an hour and more old.
      JSON.parse(
        fake.receive(rawMail({ text: "old" }), [b.thread.ourAddress], {
          at: new Date(h.clock.now().getTime() - 70 * 60_000),
        }).body,
      ),
    ];
    for (const delivery of forged) {
      const response = await post(h, JSON.stringify(delivery));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "the delivery was refused" });
    }
    const huge = await post(h, "x".repeat(2 * 1024 * 1024));
    expect(huge.status).toBe(400);
    expect(await counts(h)).toEqual(before);
    // Nothing of a refused delivery was read from the store either.
    expect(reads).not.toHaveBeenCalled();
  });

  it("of an unknown kind is acknowledged and dropped", async () => {
    const { h } = channel();
    const before = await counts(h);
    const body = JSON.stringify(
      signSnsMessage({
        Type: "Notification",
        MessageId: randomUUID(),
        TopicArn: STAND_IN_SES.topicArn,
        Message: JSON.stringify({ eventType: "Open", mail: { messageId: "abc" } }),
        Timestamp: h.clock.now().toISOString(),
      }),
    );
    const response = await post(h, body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ignored" });
    expect(await counts(h)).toEqual(before);
  });
});

describe("a subscription's confirmation", () => {
  const confirmation = (h: Harness, subscribeUrl: string) =>
    JSON.stringify(
      signSnsMessage({
        Type: "SubscriptionConfirmation",
        MessageId: randomUUID(),
        Token: "token123",
        TopicArn: STAND_IN_SES.topicArn,
        Message: "You have chosen to subscribe to the topic.",
        SubscribeURL: subscribeUrl,
        Timestamp: h.clock.now().toISOString(),
      }),
    );

  it("is confirmed with one GET, only when its address is on the SNS host", async () => {
    const { h, fake } = channel();
    const good = `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${STAND_IN_SES.topicArn}&Token=token123`;
    const response = await post(h, confirmation(h, good));
    expect(await response.json()).toEqual({ status: "confirmed" });
    expect(fake.confirmed).toEqual([good]);
    const elsewhere = await post(
      h,
      confirmation(h, "https://evil.example/?Action=ConfirmSubscription"),
    );
    expect(await elsewhere.json()).toEqual({ status: "not_confirmed" });
    expect(fake.confirmed).toEqual([good]);
  });

  it("is answered 503, so that SNS sends it again, when SNS's own answer to the GET is a 5xx", async () => {
    const { h, fake } = channel();
    fake.confirmStatus = 503;
    const good = `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=token123`;
    const response = await post(h, confirmation(h, good));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "the subscription could not be confirmed yet" });
    // The next time SNS sends it, it is confirmed.
    fake.confirmStatus = 200;
    expect(await (await post(h, confirmation(h, good))).json()).toEqual({ status: "confirmed" });
  });

  it("is not confirmed when its signature does not pass", async () => {
    const { h, fake } = channel();
    const good = `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=t`;
    const signed = JSON.parse(confirmation(h, good)) as Record<string, string>;
    const response = await post(h, JSON.stringify({ ...signed, Token: "changed" }));
    expect(response.status).toBe(400);
    expect(fake.confirmed).toEqual([]);
  });
});

describe("a bounce or a complaint delivered to the webhook", () => {
  it("marks the outgoing email it is about", async () => {
    const { h, fake } = channel();
    for (const kind of ["Bounce", "Complaint"] as const) {
      // An address of its own: a bounce or a complaint suppresses its address for every buyer
      // that shares this file's database (docs/dealers.md, "A dealer's no").
      const b = await buyer(h, `sales-${kind.toLowerCase()}@reported.example`);
      const recorded = await b.scope.run((tx) =>
        recordDealerEmail(
          tx,
          {
            outbox: h.ambaron.outbox,
            channelOn: true,
            outreach: { mayContact: async () => true },
          },
          {
            customerId: b.scope.customerId,
            idempotencyKey: randomUUID().replaceAll("-", ""),
            threadId: b.thread.id,
            subject: "2024 Honda CR-V",
            text: "Hello",
          },
        ),
      );
      if (recorded.status !== "recorded") {
        throw new Error(`not recorded: ${recorded.status === "refused" ? recorded.reason : ""}`);
      }
      expect(Object.values(DEALER_EMAIL_REFUSED)).not.toContain(recorded.status);
      await h.ambaron.outbox.dispatch(b.scope, recorded.action.id);
      const ref = fake.sent.at(-1)?.result.providerRef ?? "";
      const response = await post(h, fake.report(ref, kind, { at: h.clock.now() }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "received" });
      const [stored] = await emailsOf(b);
      expect(stored?.delivery).toBe(kind === "Bounce" ? "bounced" : "complained");
    }
  });
});

describe("the route with Amazon SES configured", () => {
  it("checks SNS and reads S3 through the app's fetch alone, and stores the mail in its thread", async () => {
    // SNS and S3 behind the fetch the app is given: a test authority's certificate at an
    // address on the SNS host (the stand-in's own certificate is refused in ses mode), and the
    // mail the stand-in keeps at the bucket's address.
    const amazon = new FakeDealerEmail();
    const asked: string[] = [];
    const otherCertUrl = "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-other.pem";
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const address = String(input);
      asked.push(`${init?.method ?? "GET"} ${address}`);
      const s3 = `https://${STAND_IN_SES.bucket}.s3.us-east-1.amazonaws.com/`;
      if (address.startsWith(s3)) {
        return new Response(new Uint8Array(await amazon.store.get(address.slice(s3.length))), {
          status: 200,
        });
      }
      if (address === otherCertUrl) {
        return new Response(TEST_SNS_CERT_PEM, { status: 200 });
      }
      return amazon.fetch(input, init);
    }) as typeof globalThis.fetch;
    /** The same delivery, signed by the test authority as SNS would sign it. */
    const resigned = (body: string) => {
      const {
        Signature: _signature,
        SignatureVersion: _version,
        SigningCertURL: _cert,
        ...fields
      } = JSON.parse(body) as Record<string, string>;
      return JSON.stringify(
        signSnsMessage(fields, { key: TEST_SNS_KEY_PEM, certUrl: otherCertUrl }),
      );
    };
    const clock = new ManualClock();
    const config = loadConfig({
      AMBARON_ENV: "test",
      SIGNUP_REQUIRED: "off",
      DEALER_EMAIL: "ses",
      DEALER_EMAIL_DOMAIN: DOMAIN,
      SES_REGION: "us-east-1",
      SES_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE00",
      SES_SECRET_ACCESS_KEY: "looks/like+a/secret/access/key/0000000000",
      SES_INBOUND_BUCKET: STAND_IN_SES.bucket,
      SES_INBOUND_TOPIC_ARN: STAND_IN_SES.topicArn,
    } as NodeJS.ProcessEnv);
    const app = createAmbaron(config, {
      database,
      model: new ScriptedModel([]),
      clock,
      vault: Vault.ephemeral(),
      fetch,
      dealerOutreach: { mayContact: async () => true },
    });
    expect(app.fakeDealerEmail).toBeUndefined();
    const [customer] = await systemRun(app.db, (tx) =>
      tx.insert(customers).values({}).returning({ id: customers.id }),
    );
    const scope = customerScope(app.db, customer?.id ?? "");
    const thread = await scope.run((tx) =>
      openThread(tx, {
        customerId: scope.customerId,
        counterparty: "dealer",
        theirAddress: "sales@dealer.example",
        domain: DOMAIN,
      }),
    );
    const { body, sesId } = amazon.receive(
      rawMail({ text: "Out the door is $27,412." }),
      [thread.ourAddress],
      { at: clock.now() },
    );
    // Signed by the stand-in, as the stand-in signs: refused in ses mode, with nothing read.
    const standIn = await app.http.request(ROUTE, { method: "POST", body });
    expect(standIn.status).toBe(400);
    expect(asked).toEqual([`GET ${STAND_IN_SES.certUrl}`]);
    asked.length = 0;
    const response = await app.http.request(ROUTE, { method: "POST", body: resigned(body) });
    expect(response.status).toBe(200);
    expect(asked).toEqual([
      `GET ${otherCertUrl}`,
      `GET https://${STAND_IN_SES.bucket}.s3.us-east-1.amazonaws.com/${sesId}`,
    ]);
    const stored = await scope.run((tx) =>
      tx.select().from(dealerEmails).where(eq(dealerEmails.threadId, thread.id)),
    );
    expect(stored.map((email) => [email.text, email.providerRef])).toEqual([
      ["Out the door is $27,412.", `ses:${sesId}:${thread.ourAddress.split("@")[0]}`],
    ]);
  });

  it("sends an email through SES when the configured app's outbox dispatches it", async () => {
    const config = loadConfig({
      AMBARON_ENV: "test",
      SIGNUP_REQUIRED: "off",
      DEALER_EMAIL: "ses",
      DEALER_EMAIL_DOMAIN: DOMAIN,
      DEALER_EMAIL_FROM_NAME: "Ambaron",
      SES_REGION: "us-west-2",
      SES_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE00",
      SES_SECRET_ACCESS_KEY: "looks/like+a/secret/access/key/0000000000",
      SES_INBOUND_BUCKET: "deals-inbound",
      SES_INBOUND_TOPIC_ARN: "arn:aws:sns:us-west-2:123456789012:deals",
      SES_CONFIGURATION_SET: "deals",
    } as NodeJS.ProcessEnv);
    const sent: { url: string; body: string }[] = [];
    const sesId = "010101929c4b0a3e-6b2a5f1c-1d2e-4f3a-9b8c-7d6e5f4a3b2c-000000";
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ MessageId: sesId }), { status: 200 });
    }) as typeof globalThis.fetch;
    const app = createAmbaron(config, {
      database,
      model: new ScriptedModel([]),
      clock: new ManualClock(),
      vault: Vault.ephemeral(),
      fetch,
      dealerOutreach: { mayContact: async () => true },
    });
    expect(app.fakeDealerEmail).toBeUndefined();
    // The route is there, and refuses what is not a signed SNS message without any request.
    expect((await app.http.request(ROUTE, { method: "POST", body: "{}" })).status).toBe(400);
    expect(sent).toEqual([]);
    const [customer] = await systemRun(app.db, (tx) =>
      tx.insert(customers).values({}).returning({ id: customers.id }),
    );
    const scope = customerScope(app.db, customer?.id ?? "");
    const thread = await scope.run((tx) =>
      openThread(tx, {
        customerId: scope.customerId,
        counterparty: "dealer",
        theirAddress: "sales@dealer.example",
        domain: DOMAIN,
      }),
    );
    const recorded = await scope.run((tx) =>
      recordDealerEmail(
        tx,
        { outbox: app.outbox, channelOn: true, outreach: { mayContact: async () => true } },
        {
          customerId: scope.customerId,
          idempotencyKey: randomUUID().replaceAll("-", ""),
          threadId: thread.id,
          subject: "2024 Honda CR-V EX",
          text: "Could you send an itemised out-the-door price?",
        },
      ),
    );
    if (recorded.status !== "recorded") {
      throw new Error("the email should be recorded");
    }
    expect(await app.outbox.dispatch(scope, recorded.action.id)).toMatchObject({
      status: "sent",
      providerRef: `ses:${sesId}`,
    });
    expect(sent.map((request) => request.url)).toEqual([
      "https://email.us-west-2.amazonaws.com/v2/email/outbound-emails",
    ]);
    expect(JSON.parse(sent[0]?.body ?? "")).toMatchObject({
      FromEmailAddress: `"Ambaron" <${thread.ourAddress}>`,
      Destination: { ToAddresses: ["sales@dealer.example"] },
      ConfigurationSetName: "deals",
    });
    const [stored] = await scope.run((tx) =>
      tx.select().from(dealerEmails).where(eq(dealerEmails.threadId, thread.id)),
    );
    expect(stored).toMatchObject({
      direction: "out",
      messageId: `<${sesId}@us-west-2.amazonses.com>`,
      providerRef: `ses:${sesId}`,
    });
  });
});

describe("the route", () => {
  it("is not there while the dealer channel is off", async () => {
    const h = harness(database);
    const response = await h.ambaron.http.request(ROUTE, { method: "POST", body: "{}" });
    expect(response.status).toBe(404);
  });
});
