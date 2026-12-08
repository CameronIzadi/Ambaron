// A dealer's text to one of our numbers reaches the buyer the line names and nobody else, and a
// stop from a number no line knows is still kept for every buyer (docs/reaching.md, "A dealer's
// text"). Every number is in the 555 area code.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dealerTextLines, phoneSuppressions } from "../src/db/schema/reaching.js";
import { events } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { NO_LINE_REASON } from "../src/events/router.js";
import type { DealerText } from "../src/events/types.js";
import { freshDatabase, harness, replyOnce, type TestDatabase } from "./helpers.js";
import { buyerWithThread, lentLine, newNumber } from "./reaching-fixtures.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

function text(to: string, from: string, words: string, over: Partial<DealerText> = {}): DealerText {
  return {
    type: "dealer.text",
    source: "stand-in",
    externalId: `in-${randomUUID()}`,
    to,
    from,
    text: words,
    media: 0,
    providerStop: false,
    ...over,
  };
}

describe("a dealer's text", () => {
  it("is stored for the buyer whose line pairs the two numbers, once", async () => {
    const h = harness(database, { script: replyOnce("hello") });
    const buyer = await buyerWithThread(database.db);
    const line = await lentLine(database.db, buyer);
    const delivered = text(line.ours, line.theirs, "Still here. Call me.");
    const first = await h.ambaron.router.ingest(delivered);
    expect(first).toMatchObject({ status: "accepted", customerId: buyer.customerId });
    expect(await h.ambaron.router.ingest(delivered)).toEqual({ status: "duplicate" });
    const stored = await systemRun(database.db, (tx) =>
      tx.select().from(events).where(eq(events.customerId, buyer.customerId)),
    );
    expect(stored.filter((event) => event.type === "dealer.text")).toHaveLength(1);
    expect(stored.find((event) => event.type === "dealer.text")?.trust).toBe("system");
  });

  it("goes to the buyer who had the pair last once every line of it was released", async () => {
    const h = harness(database, { script: replyOnce("hello") });
    const buyer = await buyerWithThread(database.db);
    const line = await lentLine(database.db, buyer);
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerTextLines)
        .set({ releasedAt: new Date(), releaseReason: "thread_closed" })
        .where(eq(dealerTextLines.id, line.lineId)),
    );
    const later = await h.ambaron.router.ingest(text(line.ours, line.theirs, "Any update?"));
    expect(later).toMatchObject({ status: "accepted", customerId: buyer.customerId });
  });

  it("leaves nothing when no line pairs the numbers, and keeps a stop from such a number", async () => {
    const h = harness(database, { script: replyOnce("hello") });
    const stranger = newNumber();
    const ours = newNumber();
    expect(await h.ambaron.router.ingest(text(ours, stranger, "Who is this?"))).toEqual({
      status: "dropped",
      reason: NO_LINE_REASON,
    });
    const quiet = await systemRun(database.db, (tx) =>
      tx.select().from(phoneSuppressions).where(eq(phoneSuppressions.phone, stranger)),
    );
    expect(quiet).toEqual([]);
    expect(await h.ambaron.router.ingest(text(ours, stranger, "  STOP "))).toEqual({
      status: "dropped",
      reason: NO_LINE_REASON,
    });
    const kept = await systemRun(database.db, (tx) =>
      tx.select().from(phoneSuppressions).where(eq(phoneSuppressions.phone, stranger)),
    );
    expect(kept).toMatchObject([{ scope: "phone", channel: "text", reason: "stop" }]);
    // The provider's own word counts as a stop too, and a second stop changes nothing.
    await h.ambaron.router.ingest(text(ours, stranger, "please no", { providerStop: true }));
    const still = await systemRun(database.db, (tx) =>
      tx.select().from(phoneSuppressions).where(eq(phoneSuppressions.phone, stranger)),
    );
    expect(still).toHaveLength(1);
  });

  it("keeps a stop from a number a line knows, and lets every line to it go, as it arrives", async () => {
    const h = harness(database, { script: replyOnce("hello") });
    const first = await buyerWithThread(database.db);
    const second = await buyerWithThread(database.db);
    const one = await lentLine(database.db, first);
    const two = await lentLine(database.db, second, { theirs: one.theirs });
    const stop = text(one.ours, one.theirs, "STOP");
    // Only the router's own transaction: the buyer's worker has not run, and need not have.
    const routed = await h.ambaron.router.ingest(stop);
    expect(routed).toMatchObject({ status: "accepted", customerId: first.customerId });
    const kept = await systemRun(database.db, (tx) =>
      tx.select().from(phoneSuppressions).where(eq(phoneSuppressions.phone, one.theirs)),
    );
    expect(kept).toMatchObject([
      { scope: "phone", channel: "text", sourceRef: `stand-in:${stop.externalId}` },
    ]);
    const lines = await systemRun(database.db, (tx) =>
      tx.select().from(dealerTextLines).where(eq(dealerTextLines.theirPhone, one.theirs)),
    );
    expect(lines.map((line) => line.id).sort()).toEqual([one.lineId, two.lineId].sort());
    expect(lines.every((line) => line.releaseReason === "stopped")).toBe(true);
  });

  it("refuses a number that is not a whole North American number", async () => {
    const h = harness(database, { script: replyOnce("hello") });
    const result = await h.ambaron.router.ingestExternal({
      ...text(newNumber(), newNumber(), "hi"),
      from: "+44 20 7946 0000",
    });
    expect(result.status).toBe("dropped");
  });
});
