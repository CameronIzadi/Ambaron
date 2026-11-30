// The texting provider's word on a buyer's chat, and how it paces the texts the buyer did not
// ask for (docs/alerts.md, "Pacing"). The provider is the stand-in, which reports what a test sets;
// the shapes of Linq's own deliveries and answers are tested in test/linq.test.ts.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordChatHealth } from "../src/alerts/store.js";
import type { Database } from "../src/db/client.js";
import { conversations, customers } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { storedPacing } from "../src/timers/pacing.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const at = (iso: string) => new Date(iso);

/** The buyer's stored conversation rows, as the owner reads them. */
async function threads(h: Harness, scope: Scope) {
  return systemRun(h.ambaron.db, (tx) =>
    tx
      .select({
        health: conversations.providerHealth,
        healthAt: conversations.providerHealthAt,
        pacedSince: conversations.pacedSince,
      })
      .from(conversations)
      .where(eq(conversations.customerId, scope.customerId)),
  );
}

/** A buyer who has texted once on a chat of their own, so that their conversation knows its id. */
async function buyerWithChat(h: Harness) {
  const phone = newPhone();
  const chatId = randomUUID();
  await h.text(phone, "hi", { chatId });
  return { phone, chatId, scope: await h.scopeFor(phone) };
}

describe("the provider's word on a chat, as it is recorded", () => {
  it("is kept for the conversation the chat id names, with the provider's time", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { chatId, scope } = await buyerWithChat(h);
    expect(await threads(h, scope)).toEqual([{ health: null, healthAt: null, pacedSince: null }]);
    const changed = at("2026-11-30T10:00:00.000Z");
    expect(
      await h.ambaron.recordChatHealth({ chatId, status: "healthy", updatedAt: changed }),
    ).toBe("recorded");
    expect(await threads(h, scope)).toEqual([
      { health: "healthy", healthAt: changed, pacedSince: null },
    ]);
    // A chat id that is no conversation's writes nothing.
    expect(
      await h.ambaron.recordChatHealth({
        chatId: randomUUID(),
        status: "critical",
        updatedAt: changed,
      }),
    ).toBe("no conversation");
  });

  it("is never overwritten by an older reading, and a reading of the same time is taken again", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { chatId, scope } = await buyerWithChat(h);
    const newer = at("2026-11-30T12:00:00.000Z");
    await h.ambaron.recordChatHealth({ chatId, status: "critical", updatedAt: newer });
    expect(
      await h.ambaron.recordChatHealth({
        chatId,
        status: "healthy",
        updatedAt: at("2026-11-30T11:59:59.999Z"),
      }),
    ).toBe("older");
    expect((await threads(h, scope))[0]).toMatchObject({ health: "critical", healthAt: newer });
    expect(await h.ambaron.recordChatHealth({ chatId, status: "at_risk", updatedAt: newer })).toBe(
      "recorded",
    );
    expect((await threads(h, scope))[0]).toMatchObject({ health: "at_risk", healthAt: newer });
  });

  it("starts a stretch on at risk or critical, keeps it through healthy, and ends it on the buyer's text", async () => {
    const h = harness(database, { script: replyOnce("Noted.") });
    const { phone, chatId, scope } = await buyerWithChat(h);
    const read = () => scope.run((tx) => storedPacing(tx, scope.customerId));

    h.clock.advanceMinutes(60);
    const began = h.clock.now();
    await h.ambaron.recordChatHealth({ chatId, status: "at_risk", updatedAt: began });
    expect(await read()).toMatchObject({ status: "at_risk", pacedSince: began, inForce: true });

    // Back to healthy by the provider's rolling week: the stretch stands.
    h.clock.advanceMinutes(60 * 24 * 8);
    await h.ambaron.recordChatHealth({ chatId, status: "healthy", updatedAt: h.clock.now() });
    expect(await read()).toMatchObject({ status: "healthy", pacedSince: began, inForce: true });
    // A second reading of at risk while one is in force does not move its start.
    await h.ambaron.recordChatHealth({ chatId, status: "critical", updatedAt: h.clock.now() });
    expect(await read()).toMatchObject({ status: "critical", pacedSince: began, inForce: true });

    // The buyer's own text ends it, whatever the provider says.
    h.clock.advanceMinutes(5);
    await h.text(phone, "still here", { chatId });
    expect(await read()).toMatchObject({ status: "critical", pacedSince: began, inForce: false });

    // The next reading of at risk starts a new one, from our clock.
    h.clock.advanceMinutes(5);
    await h.ambaron.recordChatHealth({ chatId, status: "at_risk", updatedAt: h.clock.now() });
    expect(await read()).toMatchObject({ pacedSince: h.clock.now(), inForce: true });
  });

  it("starts a new stretch from the reading a buyer's own text carries while the provider still says at risk", async () => {
    const h = harness(database, { script: replyOnce("Noted.") });
    const { phone, chatId, scope } = await buyerWithChat(h);
    await h.ambaron.recordChatHealth({ chatId, status: "at_risk", updatedAt: h.clock.now() });
    const first = (await scope.run((tx) => storedPacing(tx, scope.customerId))).pacedSince;
    h.clock.advanceMinutes(60);
    await h.text(phone, "yes", {
      chatId,
      health: { status: "at_risk", updatedAt: h.clock.now() },
    });
    const now = await scope.run((tx) => storedPacing(tx, scope.customerId));
    expect(now.pacedSince?.getTime()).toBeGreaterThan(first?.getTime() ?? 0);
    expect(now.inForce).toBe(true);
  });

  it("gives the same stretch for one delivery whether the route records its reading before the text's run or after it", async () => {
    // Sol's point F: the same chat, the same reading, the same clock, in the two orders the
    // server's workers can take. The old stretch ends, and a new one starts at step 0 with the
    // reading the reply carried.
    const results: { pacedSince: number | undefined; inForce: boolean }[] = [];
    for (const order of ["route first", "run first"] as const) {
      const h = harness(database, {
        script: replyOnce("Hello."),
        ...(order === "route first" ? { queueMode: "manual" as const } : {}),
      });
      const phone = newPhone();
      const chatId = randomUUID();
      await h.text(phone, "hi", { chatId });
      await h.ambaron.inlineQueue?.drain();
      const scope = await h.scopeFor(phone);
      const began = h.clock.now();
      await h.ambaron.recordChatHealth({ chatId, status: "at_risk", updatedAt: began });
      h.clock.advanceMinutes(60 * 24);
      const reading = { status: "at_risk" as const, updatedAt: h.clock.now() };
      if (order === "route first") {
        // The router stores the event; the route records the reading; the run comes after.
        await h.text(phone, "yes", { chatId, health: reading });
        await h.ambaron.inlineQueue?.drain();
      } else {
        // The run stores the message before the route records the reading.
        await h.text(phone, "yes", { chatId });
        await h.ambaron.recordChatHealth({ chatId, ...reading });
      }
      const stored = await scope.run((tx) => storedPacing(tx, scope.customerId));
      expect(stored.pacedSince?.getTime(), order).toBeGreaterThan(began.getTime());
      results.push({ pacedSince: stored.pacedSince?.getTime(), inForce: stored.inForce });
    }
    expect(results[0]).toEqual(results[1]);
    expect(results[0]?.inForce).toBe(true);
  });

  it("is taken from what the provider answers to a text sent to the buyer", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const phone = newPhone();
    const changed = at("2026-11-30T09:00:00.000Z");
    h.messaging.setChatHealth(phone, "at_risk", changed);
    // No chat id is needed: the text was for the buyer's own thread.
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    expect(await threads(h, scope)).toEqual([
      { health: "at_risk", healthAt: changed, pacedSince: h.clock.now() },
    ]);
  });

  it("writes nothing when the chat id is held by more than one buyer's conversations", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const one = await buyerWithChat(h);
    const two = await buyerWithChat(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(conversations)
        .set({ providerChatId: one.chatId })
        .where(eq(conversations.customerId, two.scope.customerId)),
    );
    expect(
      await h.ambaron.recordChatHealth({
        chatId: one.chatId,
        status: "critical",
        updatedAt: h.clock.now(),
      }),
    ).toBe("no conversation");
    expect((await threads(h, one.scope))[0]?.health).toBeNull();
    expect((await threads(h, two.scope))[0]?.health).toBeNull();
  });

  it("names a thread of the customer it was told, and no other", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const { scope } = await buyerWithChat(h);
    const [other] = await systemRun(h.ambaron.db, (tx) =>
      tx.insert(customers).values({}).returning({ id: customers.id }),
    );
    const [conversation] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.customerId, scope.customerId)),
    );
    expect(
      await recordChatHealth(h.ambaron.db, {
        where: { customerId: other?.id ?? "", conversationId: conversation?.id ?? "" },
        status: "critical",
        updatedAt: h.clock.now(),
        now: h.clock.now(),
      }),
    ).toBe("no conversation");
    expect((await threads(h, scope))[0]?.health).toBeNull();
  });
});
