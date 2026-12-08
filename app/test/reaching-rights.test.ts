// The database's own rules for reaching dealers and shops by phone (drizzle/0077, docs/reaching.md,
// docs/voice.md): what each role may write, the shapes a row may take, and the moves it may make.
// Every number is in the 555 area code and every name is invented.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dealerPhones,
  dealerTextLines,
  dealerTexts,
  phoneLines,
  phoneSuppressions,
  reachAsks,
  textNumbers,
  voiceCalls,
} from "../src/db/schema/reaching.js";
import { actions, events } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { freshDatabase, refusal, type TestDatabase } from "./helpers.js";
import {
  anotherThread,
  buyerWithThread,
  lentLine,
  newNumber,
  ourNumber,
  type ThreadBuyer,
} from "./reaching-fixtures.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** An outgoing text's action, as the owner records one. */
async function textAction(buyer: ThreadBuyer, status: "approved" | "sent" = "sent") {
  const [row] = await systemRun(database.db, (tx) =>
    tx
      .insert(actions)
      .values({
        customerId: buyer.customerId,
        kind: "dealer_text.send",
        idempotencyKey: `t-${randomUUID()}`,
        payload: { threadId: buyer.threadId },
        status,
        policyReason: "for a test",
      })
      .returning({ id: actions.id }),
  );
  return row?.id ?? "";
}

/** A call as the voice engine records one, for a shop. */
function shopCall(customerId: string, over: Partial<typeof voiceCalls.$inferInsert> = {}) {
  return {
    customerId,
    callKey: `call-${randomUUID()}`,
    purpose: "quote" as const,
    partyKind: "shop" as const,
    partyRef: `shop-${randomUUID().slice(0, 8)}`,
    phone: newNumber(),
    status: "approved" as const,
    brief: { job: "brakes" },
    notBefore: new Date("2026-12-08T14:00:00Z"),
    notAfter: new Date("2026-12-08T21:00:00Z"),
    ...over,
  };
}

describe("the shared tables", () => {
  it("holds a number to the North American plan, and a published one to where it was read", async () => {
    const buyer = await buyerWithThread(database.db);
    const ok = await systemRun(database.db, (tx) =>
      tx
        .insert(dealerPhones)
        .values({
          dealerId: buyer.dealerId,
          phone: newNumber(),
          purpose: "sales",
          source: "site",
          sourceUrl: "https://dealer.example/contact",
        })
        .returning({ id: dealerPhones.id }),
    );
    expect(ok).toHaveLength(1);
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(dealerPhones).values({
            dealerId: buyer.dealerId,
            phone: "+15551234567",
            purpose: "sales",
            source: "site",
            sourceUrl: "https://dealer.example/contact",
          }),
        ),
      ),
    ).toContain("dealer_phones_values_check");
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(dealerPhones).values({
            dealerId: buyer.dealerId,
            phone: newNumber(),
            purpose: "sales",
            source: "owner",
            sourceUrl: null,
          }),
        ),
      ),
    ).toContain("dealer_phones_values_check");
  });

  it("never changes or deletes a do-not-text or do-not-call row, whoever asks", async () => {
    const phone = newNumber();
    await systemRun(database.db, (tx) =>
      tx
        .insert(phoneSuppressions)
        .values({ scope: "phone", channel: "text", phone, reason: "stop" }),
    );
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.delete(phoneSuppressions).where(eq(phoneSuppressions.phone, phone)),
        ),
      ),
    ).toContain("never changed or deleted");
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx
            .update(phoneSuppressions)
            .set({ reason: "manual" })
            .where(eq(phoneSuppressions.phone, phone)),
        ),
      ),
    ).toContain("never changed or deleted");
    // A party's no names a party and no number.
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(phoneSuppressions).values({
            scope: "party",
            channel: "call",
            phone,
            partyKind: "shop",
            partyRef: "shop-1",
            reason: "asked_not_to_call",
          }),
        ),
      ),
    ).toContain("phone_suppressions_values_check");
  });

  it("gives a run no right on them at all", async () => {
    const buyer = await buyerWithThread(database.db);
    const scope = customerScope(database.db, buyer.customerId);
    for (const table of [dealerPhones, phoneLines, phoneSuppressions, textNumbers]) {
      expect(await refusal(scope.run((tx) => tx.select().from(table).limit(1)))).toContain(
        "permission denied",
      );
    }
  });
});

describe("a line", () => {
  it("is lent only to an open thread with its own dealer, on one of our active numbers", async () => {
    const buyer = await buyerWithThread(database.db);
    const other = await buyerWithThread(database.db);
    expect(await refusal(lentLine(database.db, { ...buyer, dealerId: other.dealerId }))).toContain(
      "its own dealer",
    );
    const retired = await ourNumber(database.db);
    await systemRun(database.db, (tx) =>
      tx
        .update(textNumbers)
        .set({ status: "retired", retiredAt: new Date() })
        .where(eq(textNumbers.id, retired.id)),
    );
    expect(await refusal(lentLine(database.db, buyer, { number: retired }))).toContain(
      "active numbers",
    );
  });

  it("pairs one of our numbers with one dealer for one buyer at a time", async () => {
    const buyer = await buyerWithThread(database.db);
    const number = await ourNumber(database.db);
    const theirs = newNumber();
    await lentLine(database.db, buyer, { number, theirs });
    // A second buyer's thread with the same dealer number on the same number of ours is refused:
    // the dealer would see one number for two buyers.
    const second = await buyerWithThread(database.db);
    expect(await refusal(lentLine(database.db, second, { number, theirs }))).toContain(
      "dealer_text_lines_live_number_phone",
    );
    // One thread has one open line.
    const another = await ourNumber(database.db);
    expect(await refusal(lentLine(database.db, buyer, { number: another }))).toContain(
      "dealer_text_lines_live_thread",
    );
  });

  it("changes only by its release, once", async () => {
    const buyer = await buyerWithThread(database.db);
    const line = await lentLine(database.db, buyer);
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerTextLines)
        .set({ releasedAt: new Date(), releaseReason: "thread_closed" })
        .where(eq(dealerTextLines.id, line.lineId)),
    );
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx
            .update(dealerTextLines)
            .set({ releaseReason: "stopped" })
            .where(eq(dealerTextLines.id, line.lineId)),
        ),
      ),
    ).toContain("by its release, once");
  });

  it("is read by its own buyer's run and written by none", async () => {
    const buyer = await buyerWithThread(database.db);
    const other = await anotherThread(database.db, await buyerWithThread(database.db));
    await lentLine(database.db, buyer);
    await lentLine(database.db, other);
    const scope = customerScope(database.db, buyer.customerId);
    const seen = await scope.run((tx) => tx.select().from(dealerTextLines));
    expect(seen.map((row) => row.customerId)).toEqual([buyer.customerId]);
    expect(
      await refusal(
        scope.run((tx) =>
          tx
            .update(dealerTextLines)
            .set({ releasedAt: new Date(), releaseReason: "stopped" })
            .where(eq(dealerTextLines.customerId, buyer.customerId)),
        ),
      ),
    ).toContain("permission denied");
  });
});

describe("a text to a dealer", () => {
  it("is recorded by the owner alone", async () => {
    const buyer = await buyerWithThread(database.db);
    const scope = customerScope(database.db, buyer.customerId);
    expect(
      await refusal(
        scope.run((tx) =>
          tx.insert(actions).values({
            customerId: buyer.customerId,
            kind: "dealer_text.send",
            idempotencyKey: `t-${randomUUID()}`,
            payload: { threadId: buyer.threadId },
            status: "approved",
            policyReason: "for a test",
          }),
        ),
      ),
    ).toContain("by the owner alone");
  });

  it("is moved by a run only forward, through the outbox's own steps", async () => {
    const buyer = await buyerWithThread(database.db);
    const scope = customerScope(database.db, buyer.customerId);
    const id = await textAction(buyer, "approved");
    const move = (status: "sending" | "sent" | "approved" | "awaiting_approval") =>
      scope.run((tx) => tx.update(actions).set({ status }).where(eq(actions.id, id)));
    await move("sending");
    await move("sent");
    expect(await refusal(move("approved"))).toContain("by the owner alone");
    const waiting = await textAction(buyer, "approved");
    expect(
      await refusal(
        scope.run((tx) =>
          tx
            .update(actions)
            .set({ payload: { threadId: buyer.threadId, body: "Other words." } })
            .where(eq(actions.id, waiting)),
        ),
      ),
      // The column grant refuses it before the trigger can.
    ).toMatch(/permission denied|by the owner alone/);
  });

  it("is stored by a run only once its own action is sent, on the thread's own line", async () => {
    const buyer = await buyerWithThread(database.db);
    const line = await lentLine(database.db, buyer);
    const scope = customerScope(database.db, buyer.customerId);
    const row = (actionId: string) => ({
      customerId: buyer.customerId,
      threadId: buyer.threadId,
      lineId: line.lineId,
      direction: "out" as const,
      fromPhone: line.ours,
      toPhone: line.theirs,
      body: "Hello from Ambaron.",
      actionId,
    });
    const waiting = await textAction(buyer, "approved");
    expect(await refusal(scope.run((tx) => tx.insert(dealerTexts).values(row(waiting))))).toContain(
      "only the text it has just sent",
    );
    const sent = await textAction(buyer, "sent");
    expect(
      await refusal(
        scope.run((tx) => tx.insert(dealerTexts).values({ ...row(sent), toPhone: newNumber() })),
      ),
    ).toContain("only the text it has just sent");
    await scope.run((tx) => tx.insert(dealerTexts).values(row(sent)));
    // And then never changed.
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx
            .update(dealerTexts)
            .set({ body: "Other words." })
            .where(eq(dealerTexts.actionId, sent)),
        ),
      ),
    ).toContain("kept as stored");
  });

  it("is in or out, and carries only what its direction has", async () => {
    const buyer = await buyerWithThread(database.db);
    const line = await lentLine(database.db, buyer);
    const sent = await textAction(buyer);
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(dealerTexts).values({
            customerId: buyer.customerId,
            threadId: buyer.threadId,
            lineId: line.lineId,
            direction: "in",
            fromPhone: line.theirs,
            toPhone: line.ours,
            body: "Yes it's here.",
            actionId: sent,
            afterRelease: false,
          }),
        ),
      ),
    ).toContain("dealer_texts_values_check");
  });
});

describe("a call", () => {
  it("is to a shop for the shop's purposes, or to a dealer of a thread for the pass's", async () => {
    const buyer = await buyerWithThread(database.db);
    await systemRun(database.db, (tx) => tx.insert(voiceCalls).values(shopCall(buyer.customerId)));
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx
            .insert(voiceCalls)
            .values(shopCall(buyer.customerId, { partyKind: "dealer", purpose: "quote" })),
        ),
      ),
    ).toContain("voice_calls_values_check");
    await systemRun(database.db, (tx) =>
      tx.insert(voiceCalls).values(
        shopCall(buyer.customerId, {
          partyKind: "dealer",
          purpose: "dealer_car_and_quote",
          threadId: buyer.threadId,
          partyRef: buyer.dealerId,
        }),
      ),
    );
  });

  it("moves forward only, and what it says and to whom never changes", async () => {
    const buyer = await buyerWithThread(database.db);
    const [call] = await systemRun(database.db, (tx) =>
      tx.insert(voiceCalls).values(shopCall(buyer.customerId)).returning({ id: voiceCalls.id }),
    );
    const id = call?.id ?? "";
    const set = (values: Partial<typeof voiceCalls.$inferInsert>) =>
      systemRun(database.db, (tx) =>
        tx.update(voiceCalls).set(values).where(eq(voiceCalls.id, id)),
      );
    expect(await refusal(set({ phone: newNumber() }))).toContain("never changes");
    // A claim records when it was made (migration 0079): the caps and housekeeping count from it.
    expect(await refusal(set({ status: "placing" }))).toContain("voice_calls_claimed_check");
    await set({ status: "placing", claimedAt: new Date() });
    expect(await refusal(set({ status: "approved" }))).toContain("never approved again");
    await set({ status: "ended", outcomeKind: "no_answer", outcome: { kind: "no_answer" } });
    expect(await refusal(set({ status: "failed" }))).toContain("stays so");
  });

  it("is read by its own buyer's run and written by none", async () => {
    const buyer = await buyerWithThread(database.db);
    const scope = customerScope(database.db, buyer.customerId);
    expect(
      await refusal(scope.run((tx) => tx.insert(voiceCalls).values(shopCall(buyer.customerId)))),
    ).toContain("permission denied");
  });
});

describe("an ask of the buyer's YES", () => {
  it("is about a text to a dealer in its own thread, and moves out of waiting once", async () => {
    const buyer = await buyerWithThread(database.db);
    const other = await anotherThread(database.db, buyer);
    const text = await textAction(buyer, "approved");
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(reachAsks).values({
            customerId: buyer.customerId,
            passId: buyer.passId,
            threadId: other.threadId,
            kind: "text",
            actionId: text,
          }),
        ),
      ),
    ).toContain("in its own thread");
    const [ask] = await systemRun(database.db, (tx) =>
      tx
        .insert(reachAsks)
        .values({
          customerId: buyer.customerId,
          passId: buyer.passId,
          threadId: buyer.threadId,
          kind: "text",
          actionId: text,
        })
        .returning({ id: reachAsks.id }),
    );
    const id = ask?.id ?? "";
    await systemRun(database.db, (tx) =>
      tx.update(reachAsks).set({ state: "no", settledAt: new Date() }).where(eq(reachAsks.id, id)),
    );
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.update(reachAsks).set({ state: "void" }).where(eq(reachAsks.id, id)),
        ),
      ),
    ).toContain("out of waiting once");
  });
});

describe("the Desk's row of a thread", () => {
  it("is the owner's, inbound, with no event, verdicts or attachments", async () => {
    const buyer = await buyerWithThread(database.db);
    const [thread] = await systemRun(database.db, (tx) =>
      tx.execute(
        sql`select their_address, our_address from dealer_threads where id = ${buyer.threadId}`,
      ),
    ).then(
      (result) =>
        (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
          their_address: string;
          our_address: string;
        }[],
    );
    const desk = {
      customer_id: buyer.customerId,
      thread_id: buyer.threadId,
      from_address: thread?.their_address ?? "",
      to_address: thread?.our_address ?? "",
    };
    const insert = (over: string) =>
      sql.raw(`insert into dealer_emails (customer_id, thread_id, direction, from_address,
        to_address, subject, text, sender_matches, after_close, via${over ? ", event_id" : ""})
        values ('${desk.customer_id}', '${desk.thread_id}', 'in', '${desk.from_address}',
        '${desk.to_address}', 'Quote', 'Typed on the Desk page.', true, false, 'desk'${over})`);
    await systemRun(database.db, (tx) => tx.execute(insert("")));
    const [event] = await systemRun(database.db, (tx) =>
      tx.select({ id: events.id }).from(events).limit(1),
    );
    if (event) {
      expect(
        await refusal(systemRun(database.db, (tx) => tx.execute(insert(`, '${event.id}'`)))),
      ).toContain("dealer_emails_direction_check");
    }
    const scope = customerScope(database.db, buyer.customerId);
    expect(await refusal(scope.run((tx) => tx.execute(insert(""))))).toMatch(
      /never a row typed on the Desk page|rests on a dealer email event/,
    );
  });
});
