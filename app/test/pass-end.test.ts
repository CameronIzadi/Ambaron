// How a Buying Pass ends (docs/pass.md, "When a pass ends"): at its time, by the database's own
// clock, whatever its row says; housekeeping's bookkeeping of it; the dealer threads every end
// closes; and a pass that ran out before housekeeping came round, which neither blocks a new pass
// nor is reported as live.

import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { passOutreach } from "../src/billing/pass-outreach.js";
import { readBuyerPass } from "../src/billing/pass-store.js";
import type { Database } from "../src/db/client.js";
import { dealerThreads, passes } from "../src/db/schema/pass.js";
import { searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { openThread } from "../src/dealers/threads.js";
import { byBuyerText, freshDatabase, type Harness, harness, newPhone } from "./helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const ASK = "please contact dealers for me";

const passScript = byBuyerText(
  {
    [ASK]: (_request, outputs) =>
      outputs.length === 0 ? [call("start_buying_pass", {})] : undefined,
  },
  (_request, outputs) =>
    outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

/** A buyer who has been greeted, with a saved search in Florida. */
async function buyer(h: Harness): Promise<{ phone: string; customerId: string; scope: Scope }> {
  const phone = newPhone();
  await h.text(phone, "hello");
  const scope = await h.scopeFor(phone);
  await systemRun(h.ambaron.db, (tx) =>
    tx.insert(searches).values({
      customerId: scope.customerId,
      status: "active",
      makes: ["Honda"],
      models: ["CR-V"],
      postalCode: "33101",
    }),
  );
  return { phone, customerId: scope.customerId, scope };
}

/**
 * A live pass of the buyer's, stored as the provider's paid answer would leave it, ending
 * `endsIn` (a Postgres interval, such as '-1 minute' or '30 days') from the database's now().
 */
async function livePass(h: Harness, customerId: string, endsIn: string): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(passes)
      .values({
        customerId,
        provider: "stand-in",
        providerSessionId: `cs_${customerId.slice(0, 8)}_${Math.random().toString(36).slice(2)}`,
        providerPaymentId: "pi_Paid1",
        offeredAt: new Date(),
        status: "live",
        boughtAt: sql`now() - interval '90 days'`,
        startsAt: sql`now() - interval '90 days'`,
        endsAt: sql`now() + ${endsIn}::interval`,
        amountPaidCents: 19_900,
      })
      .returning({ id: passes.id }),
  );
  if (!row) {
    throw new Error("no pass was stored");
  }
  return row.id;
}

async function passRow(h: Harness, passId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passes).where(eq(passes.id, passId)),
  );
  if (!row) {
    throw new Error("no such pass");
  }
  return row;
}

async function thread(h: Harness, customerId: string, dealer: string) {
  return systemRun(h.ambaron.db, (tx) =>
    openThread(tx, {
      customerId,
      counterparty: "dealer",
      theirAddress: `sales@${dealer}.example`,
      domain: "deals.ambaron.test",
    }),
  );
}

async function threadStatus(h: Harness, threadId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ status: dealerThreads.status, closedAt: dealerThreads.closedAt })
      .from(dealerThreads)
      .where(eq(dealerThreads.id, threadId)),
  );
  return row;
}

describe("a pass at its end", () => {
  it("gives no outreach from the moment the database's clock reaches its end, before housekeeping marks it", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, scope } = await buyer(h);
    const passId = await livePass(h, customerId, "-1 second");
    const outreach = passOutreach(h.ambaron.config);
    expect(await scope.run((tx) => outreach.mayContact(tx, customerId))).toBe(false);
    // The row still says live: the bookkeeping has not run.
    expect((await passRow(h, passId)).status).toBe("live");
    // And a pass with a day left still gives it.
    const other = await buyer(h);
    await livePass(h, other.customerId, "1 day");
    expect(await other.scope.run((tx) => outreach.mayContact(tx, other.customerId))).toBe(true);
  });

  it("is ended by housekeeping with the reason expired, and every open dealer thread of the buyer's is closed and no one else's", async () => {
    const h = harness(database, { script: passScript });
    const { customerId } = await buyer(h);
    const other = await buyer(h);
    const passId = await livePass(h, customerId, "-1 minute");
    const keptId = await livePass(h, other.customerId, "10 days");
    const open = await thread(h, customerId, "north");
    const second = await thread(h, customerId, "south");
    const theirs = await thread(h, other.customerId, "east");
    expect((await h.ambaron.housekeeping()).passEnds).toBe(1);
    const ended = await passRow(h, passId);
    expect(ended).toMatchObject({ status: "ended", endReason: "expired", refundCase: null });
    expect(ended.endedAt).toBeInstanceOf(Date);
    for (const id of [open.id, second.id]) {
      const row = await threadStatus(h, id);
      expect(row?.status).toBe("closed");
      expect(row?.closedAt).toBeInstanceOf(Date);
    }
    expect((await threadStatus(h, theirs.id))?.status).toBe("open");
    expect((await passRow(h, keptId)).status).toBe("live");
    // Once ended, a second housekeeping changes nothing.
    expect((await h.ambaron.housekeeping()).passEnds).toBe(0);
    expect(await systemRun(h.ambaron.db, (tx) => readBuyerPass(tx, customerId))).toEqual({
      kind: "ended",
    });
  });

  it("does not block a new pass: a buyer whose pass ran out a minute ago, before housekeeping has run, is offered a new one", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId } = await buyer(h);
    const passId = await livePass(h, customerId, "-1 minute");
    await h.text(phone, ASK);
    expect((await passRow(h, passId)).endReason).toBe("expired");
    const offered = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: passes.id })
        .from(passes)
        .where(and(eq(passes.customerId, customerId), eq(passes.status, "offered"))),
    );
    expect(offered).toHaveLength(1);
    expect(h.ambaron.fakePayments?.passCheckouts).toHaveLength(1);
  });

  it("is still reported as live to a buyer whose pass has time left, and no new one is made", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId } = await buyer(h);
    const passId = await livePass(h, customerId, "1 hour");
    await h.text(phone, ASK);
    expect((await passRow(h, passId)).status).toBe("live");
    expect(h.ambaron.fakePayments?.passCheckouts).toHaveLength(0);
  });
});
