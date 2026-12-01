// The dealer channel's one question of the Buying Pass, wired to the pass (docs/pass.md, rule 5;
// docs/dealers.md, rule 3): an email to a dealer is sent only while the buyer's pass is live, as
// readBuyerPass reads it on the database's own clock, and is held unsent otherwise, whatever the
// pass's row says of its status.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEALER_EMAIL_HELD } from "../src/actions/outbox.js";
import { passOutreach } from "../src/billing/pass-outreach.js";
import { idempotencyKey } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import { passes } from "../src/db/schema/pass.js";
import { actions } from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { FakeDealerEmail } from "../src/dealers/fake.js";
import { DEALER_EMAIL_REFUSED, recordDealerEmail } from "../src/dealers/outgoing.js";
import { type DealerOutreach, noOutreach } from "../src/dealers/outreach.js";
import { boundThread } from "./dealer-list-fixtures.js";
import { freshDatabase, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** A buyer of the app as wired, with the dealer channel on its stand-in and one open thread. */
async function setUp() {
  const h = harness(database, {
    script: replyOnce("hello"),
    settings: { DEALER_EMAIL: "stand-in" },
  });
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const thread = await boundThread(h.ambaron.db, scope.customerId, {
    theirAddress: "sales@dealer.example",
    domain: "deals.example.org",
    passStatus: "offered",
  });
  const fake = h.ambaron.fakeDealerEmail ?? new FakeDealerEmail();
  return { h, scope, thread, fake };
}

type Setup = Awaited<ReturnType<typeof setUp>>;

/** Records an email to the thread's dealer through the grant, asking this seam. */
function record(s: Setup, outreach: DealerOutreach) {
  return s.scope.run((tx) =>
    recordDealerEmail(
      tx,
      { outbox: s.h.ambaron.outbox, channelOn: true, outreach },
      {
        customerId: s.scope.customerId,
        idempotencyKey: idempotencyKey("pass-outreach-test", randomUUID()),
        threadId: s.thread.id,
        subject: "2024 Honda CR-V EX, stock 12345",
        text: "Hello,\n\nCould you send an itemised out-the-door price?\n",
      },
    ),
  );
}

/**
 * The buyer's pass made live, as a paid answer leaves one, ending in a day: the offered pass the
 * thread was opened under (boundThread), so the thread stays bound to the buyer's live pass.
 */
async function livePass(s: Setup): Promise<string> {
  const [row] = await systemRun(database.db, (tx) =>
    tx
      .update(passes)
      .set({
        status: "live",
        boughtAt: sql`now()`,
        startsAt: sql`now()`,
        endsAt: sql`now() + interval '1 day'`,
        // A pass bought has its payment's id unless a code made it free (passes_bought_has_payment).
        amountPaidCents: 0,
      })
      .where(and(eq(passes.customerId, s.scope.customerId), eq(passes.status, "offered")))
      .returning({ id: passes.id }),
  );
  if (!row) {
    throw new Error("the pass was not made live");
  }
  return row.id;
}

/** An approved email, recorded while the seam said yes, as one approved while a pass was live. */
async function approvedEmail(s: Setup): Promise<string> {
  const made = await record(s, { mayContact: async () => true });
  if (made.status !== "recorded") {
    throw new Error("the email should be recorded");
  }
  return made.action.id;
}

async function outcome(s: Setup, actionId: string) {
  const [row] = await s.scope.run((tx) =>
    tx
      .select({ status: actions.status, error: actions.error })
      .from(actions)
      .where(eq(actions.id, actionId)),
  );
  return row;
}

describe("the dealer channel's question of the Buying Pass, as the app wires it", () => {
  it("is the pass's own answer, not noOutreach", () => {
    const s = harness(database, { settings: { DEALER_EMAIL: "stand-in" } });
    expect(s.ambaron.dealerOutreach).not.toBe(noOutreach);
  });

  it("lets an approved email go out while the buyer's pass is live", async () => {
    const s = await setUp();
    await livePass(s);
    // The grant asks the same seam, and with a live pass it grants.
    const made = await record(s, s.h.ambaron.dealerOutreach);
    if (made.status !== "recorded") {
      throw new Error("the email should be recorded while the pass is live");
    }
    const sent = await s.h.ambaron.outbox.dispatch(s.scope, made.action.id);
    expect(sent.status).toBe("sent");
    expect(s.fake.sent).toHaveLength(1);
    expect(await outcome(s, made.action.id)).toMatchObject({ status: "sent" });
  });

  it("holds an approved email unsent with no pass, with a pass past its end whose row still says live, and with an ended pass", async () => {
    const cases: [string, (s: Setup) => Promise<void>][] = [
      ["no pass", async () => {}],
      [
        "a pass past its end, its row still live",
        async (s) => {
          const id = await livePass(s);
          await systemRun(database.db, (tx) =>
            tx
              .update(passes)
              .set({
                startsAt: sql`now() - interval '91 days'`,
                boughtAt: sql`now() - interval '91 days'`,
                endsAt: sql`now() - interval '1 second'`,
              })
              .where(eq(passes.id, id)),
          );
        },
      ],
      [
        "an ended pass",
        async (s) => {
          const id = await livePass(s);
          await systemRun(database.db, (tx) =>
            tx
              .update(passes)
              .set({ status: "ended", endReason: "expired", endedAt: sql`now()` })
              .where(and(eq(passes.id, id), eq(passes.status, "live"))),
          );
        },
      ],
    ];
    for (const [what, pass] of cases) {
      const s = await setUp();
      const actionId = await approvedEmail(s);
      await pass(s);
      const result = await s.h.ambaron.outbox.dispatch(s.scope, actionId);
      expect(result.status, what).toBe("failed");
      expect(await outcome(s, actionId), what).toEqual({
        status: "failed",
        error: DEALER_EMAIL_HELD.outreach,
      });
      expect(s.fake.sent, what).toEqual([]);
      // And the grant asks the same seam: no new email is recorded for this buyer now.
      expect(await record(s, s.h.ambaron.dealerOutreach), what).toEqual({
        status: "refused",
        reason: DEALER_EMAIL_REFUSED.outreach,
      });
    }
  });

  it("answers from the pass in the buyer's own scope as the run role, as the outbox's claim asks it, and as the owner", async () => {
    const s = await setUp();
    const seam = passOutreach(s.h.ambaron.config);
    const asRun = (scope: Scope) => scope.run((tx) => seam.mayContact(tx, scope.customerId));
    const asOwner = () => systemRun(database.db, (tx) => seam.mayContact(tx, s.scope.customerId));
    expect([await asRun(s.scope), await asOwner()]).toEqual([false, false]);
    await livePass(s);
    expect([await asRun(s.scope), await asOwner()]).toEqual([true, true]);
    // Another buyer's scope sees no pass of this buyer's, and allows nothing for them.
    const other = await setUp();
    expect(await asRun(customerScope(database.db, other.scope.customerId))).toBe(false);
    expect(await other.scope.run((tx) => seam.mayContact(tx, s.scope.customerId))).toBe(false);
  });
});
