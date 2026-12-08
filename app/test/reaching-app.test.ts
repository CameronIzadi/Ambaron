// Texts to dealers through the whole app, with DEALER_TEXT=stand-in (docs/reaching.md): the model
// offers a first text with text_dealer, the buyer is shown it word for word, and their YES sends it
// through the outbox's door to the stand-in provider. A dealer's reply comes in through the router
// and is answered in code's fixed words. Nothing reaches a network.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import type { Database } from "../src/db/client.js";
import { dealerPhones, dealerTextLines, dealerTexts } from "../src/db/schema/reaching.js";
import { actions } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { TEXT_ANSWERS } from "../src/reaching/wording.js";
import { dealerBuyer, finishEvent } from "./dealer-run-fixtures.js";
import { byBuyerText, freshDatabase, type Harness, harness } from "./helpers.js";
import { newNumber, ourNumber } from "./reaching-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

let next: { name: string; args: Record<string, unknown> } | undefined;
const script = byBuyerText({}, (_request, outputs) => {
  if (outputs.length > 0) {
    return undefined;
  }
  return next
    ? [call(next.name, next.args)]
    : [call("reply_to_customer", { text: "hi", finished: true })];
});

function app(): Harness {
  return harness(database, {
    script,
    settings: { DEALER_EMAIL: "stand-in", DEALER_TEXT: "stand-in" },
    dealerOutreach: { mayContact: async () => true },
  });
}

/** The thread's first email, recorded as sent: a first text only follows it. */
async function emailed(buyer: { customerId: string; threadId: string }): Promise<void> {
  await systemRun(database.db, (tx) =>
    tx.insert(actions).values({
      customerId: buyer.customerId,
      kind: "email.send",
      idempotencyKey: `first-email-${randomUUID()}`,
      payload: { threadId: buyer.threadId, subject: "s", text: "t" },
      status: "sent",
      policyReason: "the first email of a test's thread",
    }),
  );
}

describe("a first text to a dealer, through the app", () => {
  it("is offered by the model, shown to the buyer, and sent on their YES; the dealer's reply is answered", async () => {
    const h = app();
    const provider = h.ambaron.fakeDealerTexts;
    expect(provider).toBeDefined();
    const buyer = await dealerBuyer(h, database);
    await finishEvent(database, buyer.eventId);
    const dealerPhone = newNumber();
    await systemRun(database.db, (tx) =>
      tx.insert(dealerPhones).values({
        dealerId: buyer.dealerId,
        phone: dealerPhone,
        purpose: "sales",
        source: "site",
        sourceUrl: "https://dealer.example/contact",
        takesTexts: true,
      }),
    );
    await ourNumber(database.db);
    await emailed(buyer);

    next = { name: "text_dealer", args: { thread: buyer.threadId } };
    await h.text(buyer.phone, "can you text them instead?");
    next = undefined;
    const question = h.messaging.bodies(buyer.phone).at(-1) ?? "";
    expect(question).toContain("(");
    expect(question).toContain("Reply YES to send it, or NO.");
    expect(provider?.sent).toHaveLength(0);

    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "YES");
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(TEXT_ANSWERS.sent("Coral Springs Honda"));
    expect(provider?.sent).toHaveLength(1);
    const sent = provider?.sent[0]?.text;
    expect(sent?.to).toBe(dealerPhone);
    expect(sent?.text).toContain("an AI assistant for a car buyer");
    expect(sent?.text).toContain(buyer.ourAddress);

    // The dealer answers from its number to ours: stored, answered once in fixed words.
    const [line] = await systemRun(database.db, (tx) =>
      tx.select().from(dealerTextLines).where(eq(dealerTextLines.threadId, buyer.threadId)),
    );
    const routed = await h.ambaron.router.ingestExternal({
      type: "dealer.text",
      source: "stand-in",
      externalId: "in-1",
      to: line?.ourPhone,
      from: dealerPhone,
      text: "Yes it's here, when can they come in?",
      media: 0,
      providerStop: false,
    });
    expect(routed.status).toBe("accepted");
    const inbound = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(dealerTexts)
        .where(and(eq(dealerTexts.threadId, buyer.threadId), eq(dealerTexts.direction, "in"))),
    );
    expect(inbound).toHaveLength(1);
    expect(provider?.sent).toHaveLength(2);
    expect(provider?.sent[1]?.text.text).toContain(
      "so please email your itemized out-the-door price to",
    );
  });
});

describe("the Desk link, through the app", () => {
  it("is written into a first text with DESK_LINK on, and its page takes the dealership's quote form", async () => {
    const h = harness(database, {
      script,
      settings: { DEALER_EMAIL: "stand-in", DEALER_TEXT: "stand-in", DESK_LINK: "on" },
      dealerOutreach: { mayContact: async () => true },
    });
    const provider = h.ambaron.fakeDealerTexts;
    const buyer = await dealerBuyer(h, database);
    await finishEvent(database, buyer.eventId);
    await systemRun(database.db, (tx) =>
      tx.insert(dealerPhones).values({
        dealerId: buyer.dealerId,
        phone: newNumber(),
        purpose: "sales",
        source: "site",
        sourceUrl: "https://dealer.example/contact",
        takesTexts: true,
      }),
    );
    await ourNumber(database.db);
    await emailed(buyer);

    next = { name: "text_dealer", args: { thread: buyer.threadId } };
    await h.text(buyer.phone, "text them please");
    next = undefined;
    h.clock.advanceMinutes(1);
    const before = provider?.sent.length ?? 0;
    await h.text(buyer.phone, "YES");
    const sent = provider?.sent.at(-1)?.text.text ?? "";
    expect(provider?.sent.length).toBe(before + 1);
    const link = /https:\/\/ambaron\.test(\/desk\/[^\s]+)/.exec(sent)?.[1];
    expect(link).toBeDefined();
    expect(sent).not.toContain("{{");

    const page = await h.ambaron.http.request(link ?? "/desk/none");
    expect(page.status).toBe(200);
    expect(page.headers.get("x-robots-tag")).toBe("noindex");
    const closed = await h.ambaron.http.request("/desk/not-a-token");
    expect(closed.status).toBe(404);
  });
});
