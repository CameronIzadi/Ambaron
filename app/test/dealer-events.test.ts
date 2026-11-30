// The two events the Buying Pass handles: a dealer's email in (dealer.message) and a payment
// provider's word about a pass (pass.changed). Their shapes are fixed, and the router takes
// both in: a pass's change asks no model (docs/pass.md), and a dealer's email is stored in its
// thread (test/dealers-route.test.ts). A dealer's email to an address that is no thread's is
// dropped before anything of it is stored.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { events, messages, runs } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { NO_THREAD_REASON, NOT_TAKEN_IN } from "../src/events/router.js";
import {
  DEALER_TEXT_MAX,
  DealerMessage,
  ExternalEvent,
  InboundEvent,
  PassChanged,
} from "../src/events/types.js";
import { freshDatabase, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const dealerEmail = (over: Record<string, unknown> = {}) => ({
  type: "dealer.message",
  source: "stand-in",
  externalId: `email-${randomUUID()}`,
  to: "t-3f9a2c@threads.ambaron.test",
  from: "sales@dealer.example",
  subject: "Re: 2024 Honda CR-V EX",
  text: "Out the door is $27,412.50, card 4111 1111 1111 1111 on file.",
  attachments: [{ ref: "att-1", name: "quote.pdf", contentType: "application/pdf", bytes: 48_213 }],
  messageId: "<reply.1@mail.dealer.example>",
  inReplyTo: "<first@threads.ambaron.test>",
  references: ["<first@threads.ambaron.test>"],
  ...over,
});

async function counts(db: Database["db"]) {
  return systemRun(db, async (tx) => ({
    events: (await tx.select({ id: events.id }).from(events)).length,
    messages: (await tx.select({ id: messages.id }).from(messages)).length,
    runs: (await tx.select({ id: runs.id }).from(runs)).length,
  }));
}

describe("the shape of a dealer's email and of a pass's change", () => {
  it("takes a dealer's email as a webhook may deliver it, and a pass's change only from code", () => {
    expect(ExternalEvent.safeParse(dealerEmail()).success).toBe(true);
    expect(InboundEvent.safeParse(dealerEmail()).success).toBe(true);
    const pass = {
      type: "pass.changed",
      source: "pass",
      externalId: "evt_1",
      customerId: randomUUID(),
      provider: "stripe",
      providerCustomerId: "cus_1",
      providerPaymentId: null,
    };
    expect(PassChanged.safeParse(pass).success).toBe(true);
    expect(InboundEvent.safeParse(pass).success).toBe(true);
    // A webhook cannot deliver one: it is raised by code after the provider is asked.
    expect(ExternalEvent.safeParse(pass).success).toBe(false);
  });

  it("holds a dealer's email to its caps", () => {
    expect(
      DealerMessage.safeParse(dealerEmail({ text: "x".repeat(DEALER_TEXT_MAX) })).success,
    ).toBe(true);
    for (const over of [
      { text: "x".repeat(DEALER_TEXT_MAX + 1) },
      { subject: "x".repeat(201) },
      { externalId: "" },
      { to: "" },
      {
        attachments: Array.from({ length: 21 }, (_, at) => ({
          ref: `a${at}`,
          name: "",
          contentType: "",
          bytes: 0,
        })),
      },
      { attachments: [{ ref: "a", name: "q.pdf", contentType: "application/pdf", bytes: -1 }] },
      { references: ["<a@b>", ""] },
    ]) {
      expect(
        DealerMessage.safeParse(dealerEmail(over)).success,
        JSON.stringify(over).slice(0, 60),
      ).toBe(false);
    }
  });
});

describe("the router, now that it takes both in", () => {
  it("has nothing on the list of kinds it does not take in yet", () => {
    expect([...NOT_TAKEN_IN]).toEqual([]);
  });

  it("drops a dealer's email to an address that is no thread's, and stores no event, no message and no run", async () => {
    const h = harness(database, { script: replyOnce("should never be sent") });
    const before = await counts(h.ambaron.db);
    expect(await h.ambaron.router.ingestExternal(dealerEmail())).toEqual({
      status: "dropped",
      reason: NO_THREAD_REASON,
    });
    // The same through the door code uses.
    expect(await h.ambaron.router.ingest(DealerMessage.parse(dealerEmail()))).toEqual({
      status: "dropped",
      reason: NO_THREAD_REASON,
    });
    expect(await counts(h.ambaron.db)).toEqual(before);
    expect(h.model.requests).toHaveLength(0);
    expect(h.messaging.sent).toEqual([]);
  });

  it("takes in a pass's change for a real buyer, as a system event that asks no model and, with no pass to ask about, sends nothing", async () => {
    const h = harness(database, { script: replyOnce("hello") });
    const accepted = await h.text(newPhone(), "hi");
    if (accepted.status !== "accepted") {
      throw new Error("the buyer's text should be accepted");
    }
    const before = await counts(h.ambaron.db);
    const sentBefore = h.messaging.sent.length;
    expect(
      await h.ambaron.router.ingest({
        type: "pass.changed",
        source: "pass",
        externalId: "evt_pass_1",
        customerId: accepted.customerId,
        provider: "stand-in",
        providerCustomerId: null,
        providerPaymentId: null,
      }),
    ).toMatchObject({ status: "accepted", customerId: accepted.customerId });
    const after = await counts(h.ambaron.db);
    expect(after).toEqual({ ...before, events: before.events + 1 });
    const [stored] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.type, "pass.changed")),
    );
    expect(stored).toMatchObject({ trust: "system", status: "done" });
    expect(h.messaging.sent).toHaveLength(sentBefore);
  });

  it("still drops a dealer's email that is not in the shape, as any other", async () => {
    const h = harness(database);
    expect(await h.ambaron.router.ingestExternal(dealerEmail({ text: 5 }))).toEqual({
      status: "dropped",
      reason: "the event did not match a known shape",
    });
  });
});
