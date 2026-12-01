// What arrives after a buyer's rows are gone (docs/deletion.md, "What arrives afterwards"): each is
// dropped with no row left, and nothing of the buyer is logged. A dealer's email to a thread that no
// longer exists, and a bounce for a deleted email, cannot happen for a pilot buyer, who has no
// thread: an address that is no thread's is tested in test/dealer-events.test.ts ("drops a dealer's
// email to an address that is no thread's, and stores no event, no message and no run") and
// test/dealers-route.test.ts ("to an address that is no thread's is not read from the store, and
// stores no event, no email and no run, with one fixed line"), and a report that matches no
// receipt in test/dealers-no.test.ts ("matches nothing, and is dropped once its time is up, when
// nothing it names is ours").

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { turnedAway } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { NO_CUSTOMER_REASON, TURNED_AWAY_TEXT } from "../src/events/router.js";
import type { InboundEvent } from "../src/events/types.js";
import { deletionApp, payments, rowsOf } from "./deletion-fixtures.js";
import { freshDatabase, type Harness, type TestDatabase } from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Every line written to the console from now on, as one text per line. */
function captureLog(): string[] {
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(
        args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
      );
    });
  }
  return lines;
}

/** How many rows the tables an arrival could write to hold. */
async function stored(h: Harness) {
  const [row] = rowsOf<Record<string, number>>(
    await systemRun(h.ambaron.db, (tx) =>
      tx.execute(sql`select
        (select count(*)::int from events) as events,
        (select count(*)::int from messages) as messages,
        (select count(*)::int from customers) as customers,
        (select count(*)::int from conversations) as conversations,
        (select count(*)::int from actions) as actions,
        (select count(*)::int from billing_accounts) as billing`),
    ),
  );
  return row;
}

async function deliver(h: Harness, event: unknown) {
  const signed = payments(h).signedDelivery(event, h.clock.now());
  const response = await h.ambaron.http.request("/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signed.signature },
    body: signed.body,
  });
  return response.json();
}

const evt = () => `evt_${randomUUID().replaceAll("-", "")}`;

describe("after a buyer's rows are gone", () => {
  it("drops each arrival with no row left and logs nothing of the buyer", async () => {
    const lines = captureLog();
    const h = deletionApp(database, { signUpRequired: true });
    const email = "pat.after@example.org";
    const phone = "+15550005555";
    const chatId = randomUUID();
    const signUp = await h.ambaron.account.signUp(email, undefined);
    if (!signUp.ok) {
      throw new Error("the sign-up was refused");
    }
    await h.text(phone, signUp.code, { chatId });
    await h.ambaron.inlineQueue?.drain();
    const customerId = (await h.scopeFor(phone)).customerId;
    const cus = await h.ambaron.billing.providerCustomerFor(customerId);
    const reply = h.messaging.sent.find((entry) => entry.message.to === phone);
    if (!reply) {
      throw new Error("the buyer was sent nothing");
    }
    expect(await h.ambaron.deletions.deleteBuyer(customerId)).toMatchObject({ status: "deleted" });
    const before = await stored(h);

    // Signed payment deliveries about their old provider customer.
    for (const event of [
      {
        id: evt(),
        type: "customer.subscription.deleted",
        data: { object: { id: "sub_after1234567890", status: "canceled", customer: cus } },
      },
      { id: evt(), type: "customer.deleted", data: { object: { id: cus, object: "customer" } } },
      {
        id: evt(),
        type: "charge.dispute.created",
        data: { object: { id: "dp_after1234567890", charge: "ch_after1234567890", customer: cus } },
      },
    ]) {
      expect(await deliver(h, event), event.type).toEqual({ status: "ignored" });
    }
    expect(await stored(h)).toEqual(before);

    // A text from their old number, handled as any number's that has not signed up: answered once
    // a day in fixed words, and the number kept in turned_away for 30 days, as for every such
    // number. That row is the one thing an arrival leaves, and it holds nothing of the account.
    expect(await systemRun(h.ambaron.db, (tx) => tx.select().from(turnedAway))).toEqual([]);
    expect(await h.text(phone, "hello again")).toEqual({ status: "turned_away", answered: "sent" });
    expect(h.messaging.bodies(phone).at(-1)).toBe(TURNED_AWAY_TEXT);
    expect(await h.text(phone, "and again")).toEqual({
      status: "turned_away",
      answered: "not_again",
    });
    expect(await stored(h)).toEqual(before);
    const kept = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({
          phone: turnedAway.phone,
          texts: turnedAway.texts,
          status: turnedAway.answerStatus,
        })
        .from(turnedAway),
    );
    expect(kept).toEqual([{ phone, texts: 2, status: "sent" }]);
    h.clock.advanceMinutes(30 * 24 * 60 + 1);
    await h.ambaron.router.sweepTurnedAway();
    expect(await systemRun(h.ambaron.db, (tx) => tx.select().from(turnedAway))).toEqual([]);

    // A delivery-failed report and a chat-health reading for their old chat.
    expect(await h.ambaron.outbox.markUndelivered("linq", reply.providerRef)).toBe(false);
    expect(
      await h.ambaron.recordChatHealth({ chatId, status: "critical", updatedAt: h.clock.now() }),
    ).toBe("no conversation");

    // A timer and a check's find naming their id.
    const late: InboundEvent[] = [
      {
        type: "timer.fired",
        source: "schedule",
        externalId: randomUUID(),
        customerId,
        kind: "still_looking",
        data: { timerId: randomUUID() },
      },
      {
        type: "search.found",
        source: "check",
        externalId: randomUUID(),
        customerId,
        searchId: randomUUID(),
        checkCount: 1,
        items: [{ listingId: randomUUID(), kind: "new" }],
      },
    ];
    for (const event of late) {
      expect(await h.ambaron.router.ingest(event)).toEqual({
        status: "dropped",
        reason: NO_CUSTOMER_REASON,
      });
    }
    expect(await stored(h)).toEqual(before);

    // Nothing of the buyer was logged, from the deletion on.
    const said = lines.join("\n");
    for (const value of [phone, email, customerId, cus, chatId]) {
      expect(said, value).not.toContain(value);
    }
    expect(lines.some((line) => line.startsWith("deletion "))).toBe(true);
  });
});
