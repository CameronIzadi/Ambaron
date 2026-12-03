// What only a real Postgres server can show of the Buying Pass's sending step (docs/dealers.md,
// "Sending the first emails"): two connections at the same moment. PGlite has one connection, so
// there every transaction already waits for the one before. Skipped unless TEST_DATABASE_URL names a
// server (npm run test:postgres starts one). Nothing reaches the network.

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { endLivePass, outreachBegun } from "../src/billing/pass-store.js";
import type { Database } from "../src/db/client.js";
import { lockCustomer } from "../src/db/queries.js";
import { dealerSuppressions } from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import type { FakeDealerEmail } from "../src/dealers/fake.js";
import { lockDealerKeys } from "../src/dealers/locks.js";
import { listApp } from "./dealer-list-fixtures.js";
import { freshDatabase } from "./helpers.js";
import {
  emailActions,
  endEarlierPasses,
  members,
  passBuyer,
  planRows,
  storePlan,
} from "./pass-plan-fixtures.js";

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
beforeEach(async () => {
  if (onServer) {
    await endEarlierPasses(database);
  }
});

function gate(): { opened: Promise<void>; open(): void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

async function waitingForLock(): Promise<number> {
  const rows = (await database.db.execute(
    sql`select count(*)::int as waiting from pg_locks
      where locktype = 'advisory' and not granted
        and database = (select oid from pg_database where datname = current_database())`,
  )) as unknown as { waiting: number }[];
  return rows[0]?.waiting ?? 0;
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

/** Holds the stand-in's next send after its claim committed, until let go. */
function holdNextSend(fake: FakeDealerEmail) {
  const reached = gate();
  const letGo = gate();
  const send = fake.send.bind(fake);
  fake.send = async (email, key) => {
    fake.send = send;
    reached.open();
    await letGo.opened;
    return send(email, key);
  };
  return { reached: reached.opened, letGo: letGo.open };
}

describe.skipIf(!onServer)("the Buying Pass's sending step on a real Postgres server", () => {
  it("sends no first email whose dealer's no committed while the step waited for its lock", async () => {
    const { h, fake } = listApp(database);
    const buyer = await passBuyer(h);
    const [member] = await members(h, buyer, 1);
    if (!member) {
      throw new Error("a dealer of the plan");
    }
    const plan = await storePlan(h, buyer, [member]);
    const held = gate();
    const letGo = gate();
    const no = systemRun(database.db, async (tx) => {
      await lockDealerKeys(tx, {
        dealerIds: [member.dealer.id],
        addresses: [member.dealer.publishedAddress],
      });
      await tx
        .insert(dealerSuppressions)
        .values({ scope: "dealer", dealerId: member.dealer.id, reason: "opt_out" });
      held.open();
      await letGo.opened;
    });
    await held.opened;
    const step = h.ambaron.passSending.sendDealerEmails();
    try {
      await until(async () => (await waitingForLock()) >= 1, "the step waits for the no");
    } finally {
      letGo.open();
      await no;
    }
    await step;
    expect(fake.sent).toEqual([]);
    expect((await planRows(database.db, plan.planId)).map((row) => row.reason)).toEqual([
      "suppressed",
    ]);
  });

  it("sends a first email its claim took before the dealer's no, once", async () => {
    const { h, fake } = listApp(database);
    const buyer = await passBuyer(h);
    const [member] = await members(h, buyer, 1);
    if (!member) {
      throw new Error("a dealer of the plan");
    }
    await storePlan(h, buyer, [member]);
    const hold = holdNextSend(fake);
    const step = h.ambaron.passSending.sendDealerEmails();
    await hold.reached;
    // The claim committed: the no that comes now waits for nothing, and stops only later emails.
    await systemRun(database.db, async (tx) => {
      await lockDealerKeys(tx, { dealerIds: [member.dealer.id] });
      await tx
        .insert(dealerSuppressions)
        .values({ scope: "dealer", dealerId: member.dealer.id, reason: "opt_out" });
    });
    hold.letGo();
    await step;
    expect(fake.sent).toHaveLength(1);
    expect(
      (await emailActions(database.db, buyer.scope.customerId)).map((one) => one.status),
    ).toEqual(["sent"]);
  });

  it("sends each first email once when two passes of housekeeping run at once", async () => {
    const { h, fake } = listApp(database);
    const buyer = await passBuyer(h);
    await storePlan(h, buyer, await members(h, buyer, 4));
    await Promise.all([
      h.ambaron.passSending.sendDealerEmails(),
      h.ambaron.passSending.sendDealerEmails(),
    ]);
    expect(fake.sent).toHaveLength(4);
    const recorded = await emailActions(database.db, buyer.scope.customerId);
    expect(recorded).toHaveLength(4);
    expect(new Set(recorded.map((one) => one.key)).size).toBe(4);
  });

  it("records nothing when the pass's end takes the buyer's lock first", async () => {
    const { h, fake } = listApp(database);
    const buyer = await passBuyer(h);
    await storePlan(h, buyer, await members(h, buyer, 2));
    const held = gate();
    const letGo = gate();
    const end = systemRun(database.db, async (tx) => {
      await lockCustomer(tx, buyer.scope.customerId);
      await endLivePass(tx, {
        passId: buyer.passId,
        customerId: buyer.scope.customerId,
        reason: "cancelled",
      });
      held.open();
      await letGo.opened;
    });
    await held.opened;
    const step = h.ambaron.passSending.sendDealerEmails();
    try {
      await until(async () => (await waitingForLock()) >= 1, "the step waits for the end");
    } finally {
      letGo.open();
      await end;
    }
    await step;
    expect(fake.sent).toEqual([]);
    expect(await emailActions(database.db, buyer.scope.customerId)).toEqual([]);
  });

  it("counts outreach as begun for a cancel that comes after the step's claim", async () => {
    const { h, fake } = listApp(database);
    const buyer = await passBuyer(h);
    await storePlan(h, buyer, await members(h, buyer, 1));
    const hold = holdNextSend(fake);
    const step = h.ambaron.passSending.sendDealerEmails();
    await hold.reached;
    const begun = await systemRun(database.db, async (tx) => {
      await lockCustomer(tx, buyer.scope.customerId);
      const before = await outreachBegun(tx, buyer.scope.customerId, buyer.passId);
      await endLivePass(tx, {
        passId: buyer.passId,
        customerId: buyer.scope.customerId,
        reason: "cancelled",
      });
      return before;
    });
    hold.letGo();
    await step;
    expect(begun).toBe(true);
    expect(fake.sent).toHaveLength(1);
  });
});
