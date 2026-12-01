// A buyer's deletion on a real Postgres server (docs/deletion.md), where several connections work at
// the same moment: a text, a timer and a payment delivery that arrive while the door's or the rows'
// transaction is open wait for it and then store nothing; a run in flight writes nothing more; and
// two requests for one buyer at once make one deletion. PGlite has one connection, so there every
// transaction already waits for the one before. Skipped unless TEST_DATABASE_URL names a server
// (see freshDatabase in helpers.ts).

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lastSaid } from "../src/agent/model.js";
import { CUSTOMER_METADATA_KEY } from "../src/billing/stripe.js";
import type { Database } from "../src/db/client.js";
import { customers, events } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { closeDoor } from "../src/deletion/door.js";
import { deleteRows } from "../src/deletion/rows.js";
import { LAST_TEXT } from "../src/deletion/wording.js";
import { NO_CUSTOMER_REASON } from "../src/events/router.js";
import { deletionApp, deletionRows, payments, rowsOf, textedBuyer } from "./deletion-fixtures.js";
import { freshDatabase, type Harness } from "./helpers.js";

const onServer = Boolean(process.env.TEST_DATABASE_URL);

let database: Database;
beforeAll(async () => {
  if (onServer) {
    database = await freshDatabase();
  }
});
afterAll(async () => {
  await database?.close();
});

function gate(): { opened: Promise<void>; open(): void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/**
 * How many sessions connected to this test's database are waiting for a lock right now, of any
 * kind: a row's (whose lock names no database) as well as an advisory one. Other test files run on
 * the same server at the same time, so the sessions are this database's only.
 */
async function waiting(): Promise<number> {
  const [row] = rowsOf<{ n: number }>(
    await database.db.execute(sql`
      select count(distinct l.pid)::int as n
        from pg_locks l join pg_stat_activity a on a.pid = l.pid
       where not l.granted and a.datname = current_database()`),
  );
  return row?.n ?? 0;
}

async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting until ${what}`);
}

async function deliver(h: Harness, cus: string, customerId: string) {
  const signed = payments(h).signedDelivery(
    {
      id: `evt_${randomUUID().replaceAll("-", "")}`,
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_pg1234567890",
          status: "active",
          customer: cus,
          metadata: { [CUSTOMER_METADATA_KEY]: customerId },
        },
      },
    },
    h.clock.now(),
  );
  const response = await h.ambaron.http.request("/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signed.signature },
    body: signed.body,
  });
  return response.json();
}

/** Every row anywhere that holds the customer's id, by table. */
async function rowsNaming(customerId: string): Promise<string[]> {
  const tables = rowsOf<{ table: string }>(
    await database.db.execute(sql`
      select table_name as table from information_schema.columns
       where table_schema = 'public' and column_name = 'customer_id'`),
  );
  const found: string[] = [];
  for (const { table } of tables) {
    const [row] = rowsOf<{ n: number }>(
      await database.db.execute(
        sql`select count(*)::int as n from ${sql.identifier(table)} where customer_id = ${customerId}::uuid`,
      ),
    );
    if ((row?.n ?? 0) > 0) {
      found.push(table);
    }
  }
  const [named] = rowsOf<{ n: number }>(
    await database.db.execute(
      sql`select count(*)::int as n from events where payload->>'customerId' = ${customerId}`,
    ),
  );
  return (named?.n ?? 0) > 0 ? [...found, "events.payload"] : found;
}

describe.skipIf(!onServer)("a buyer's deletion on a real Postgres server", () => {
  it("deletes a buyer whole while a run is in flight and a text, a timer and a payment delivery arrive between the door and the rows", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inside = () => {};
    const reached = new Promise<void>((resolve) => {
      inside = resolve;
    });
    let holdNext = false;
    const h = deletionApp(database, {
      queueMode: "manual",
      script: async (request) => {
        if (lastSaid(request)?.role === "tool") {
          return { toolCalls: [] };
        }
        if (holdNext) {
          inside();
          await held;
        }
        return {
          toolCalls: [
            {
              id: `reply_${request.messages.length}`,
              name: "reply_to_customer",
              arguments: JSON.stringify({ text: "Hello.", finished: true }),
            },
          ],
        };
      },
    });
    const buyer = await textedBuyer(h);
    const cus = await h.ambaron.billing.providerCustomerFor(buyer.customerId);
    // A run of the buyer's, held inside its model call.
    holdNext = true;
    await h.text(buyer.phone, "what about the red one?");
    const running = h.ambaron.inlineQueue?.drain();
    await reached;

    // The door's transaction, held open on one connection.
    const doorOpen = gate();
    const letDoorCommit = gate();
    const door = systemRun(database.db, async (tx) => {
      const answer = await closeDoor(tx, {
        customerId: buyer.customerId,
        now: h.clock.now(),
        vault: h.ambaron.vault,
      });
      doorOpen.open();
      await letDoorCommit.opened;
      return answer;
    });
    await doorOpen.opened;
    // A text and a timer arrive on other connections and wait for the door.
    const text = h.text(buyer.phone, "hello?");
    const timer = h.ambaron.router.ingest({
      type: "timer.fired",
      source: "schedule",
      externalId: randomUUID(),
      customerId: buyer.customerId,
      kind: "still_looking",
      data: { timerId: randomUUID() },
    });
    await until(async () => (await waiting()) >= 2, "the text and the timer wait for the door");
    letDoorCommit.open();
    const closed = await door;
    if (closed.kind !== "closed") {
      throw new Error("expected the door to close");
    }
    expect(await text).toMatchObject({ status: "turned_away" });
    expect(await timer).toEqual({ status: "dropped", reason: NO_CUSTOMER_REASON });
    // A payment delivery between the door and the rows changes and stores nothing.
    expect(await deliver(h, cus, buyer.customerId)).toEqual({ status: "ignored" });
    // The run in flight writes nothing more and sends nothing.
    const sentBefore = h.messaging.bodies(buyer.phone).length;
    release();
    await running;
    expect(h.messaging.bodies(buyer.phone).length).toBe(sentBefore);

    // The provider, the last text and the rows, carried on as the job does.
    const atRows = await h.ambaron.deletions.deleteBuyer(buyer.customerId);
    expect(atRows).toMatchObject({ status: "deleted" });
    expect(h.messaging.bodies(buyer.phone).filter((body) => body === LAST_TEXT)).toHaveLength(1);
    expect(payments(h).deletedCustomers.has(cus)).toBe(true);
    expect(await rowsNaming(buyer.customerId)).toEqual([]);
    const [done] = await deletionRows(h);
    expect(done).toMatchObject({ id: closed.deletionId, step: "done", customerId: null });
  });

  it("drops what waits on the rows' transaction once it commits, with nothing stored", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    // Closed and carried to the rows' step, where the job is then held by hand.
    const stopAtRows = await systemRun(database.db, (tx) =>
      closeDoor(tx, { customerId: buyer.customerId, now: h.clock.now(), vault: h.ambaron.vault }),
    );
    if (stopAtRows.kind !== "closed") {
      throw new Error("expected the door to close");
    }
    await database.db.execute(
      sql`update deletions set step = 'rows' where id = ${stopAtRows.deletionId}::uuid`,
    );
    const rowsOpen = gate();
    const letRowsCommit = gate();
    const rows = systemRun(database.db, async (tx) => {
      const answer = await deleteRows(tx, {
        customerId: buyer.customerId,
        deletionId: stopAtRows.deletionId,
        now: h.clock.now(),
      });
      rowsOpen.open();
      await letRowsCommit.opened;
      return answer;
    });
    await rowsOpen.opened;
    const text = h.text(buyer.phone, "still there?");
    const found = h.ambaron.router.ingest({
      type: "search.found",
      source: "check",
      externalId: randomUUID(),
      customerId: buyer.customerId,
      searchId: randomUUID(),
      checkCount: 1,
      items: [{ listingId: randomUUID(), kind: "new" }],
    });
    await until(async () => (await waiting()) >= 2, "the text and the find wait for the rows");
    letRowsCommit.open();
    expect(await rows).toBe("done");
    expect(await text).toMatchObject({ status: "turned_away" });
    expect(await found).toEqual({ status: "dropped", reason: NO_CUSTOMER_REASON });
    expect(await rowsNaming(buyer.customerId)).toEqual([]);
    const left = await systemRun(database.db, (tx) =>
      tx.select().from(customers).where(eq(customers.id, buyer.customerId)),
    );
    expect(left).toEqual([]);
    const stored = await systemRun(database.db, (tx) =>
      tx.select({ id: events.id }).from(events).where(eq(events.customerId, buyer.customerId)),
    );
    expect(stored).toEqual([]);
  });

  it("makes one deletion of two requests for one buyer at once", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    await h.ambaron.billing.providerCustomerFor(buyer.customerId);
    const before = (await deletionRows(h)).length;
    const answers = await Promise.all([
      h.ambaron.deletions.deleteBuyer(buyer.customerId),
      h.ambaron.deletions.deleteBuyer(buyer.customerId),
    ]);
    const ids = new Set(
      answers.flatMap((answer) => ("deletionId" in answer ? [answer.deletionId] : [])),
    );
    expect(ids.size).toBe(1);
    expect((await deletionRows(h)).length).toBe(before + 1);
    // Carried on to its end once more if one call left it waiting on the other's text.
    await h.ambaron.deletions.continueAll();
    expect(await rowsNaming(buyer.customerId)).toEqual([]);
    expect(h.messaging.bodies(buyer.phone).filter((body) => body === LAST_TEXT)).toHaveLength(1);
  });
});
