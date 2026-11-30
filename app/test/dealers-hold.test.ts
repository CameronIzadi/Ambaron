// A dealer's no and the day's cap, enforced in both places code checks an email to a dealer
// (docs/dealers.md, "A dealer's no"): the grant, which is given the facts as code found them, and
// the outbox's claim, in the one step that moves the email to sending. Nothing reaches the network.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEALER_EMAIL_HELD } from "../src/actions/outbox.js";
import { idempotencyKey } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import { actions } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { DEALER_EMAIL_REFUSED, recordDealerEmail } from "../src/dealers/outgoing.js";
import { isSuppressed } from "../src/dealers/reach.js";
import { openThread } from "../src/dealers/threads.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

let n = 0;

async function setUp(perDay?: string) {
  const h = harness(database, {
    script: replyOnce("hello"),
    settings: {
      DEALER_EMAIL: "stand-in",
      ...(perDay ? { DEALER_EMAILS_PER_THREAD_PER_DAY: perDay } : {}),
    },
    dealerOutreach: { mayContact: async () => true },
  });
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  n += 1;
  const theirAddress = `sales${n}-${randomUUID().slice(0, 6)}@hold.example`;
  const thread = await scope.run((tx) =>
    openThread(tx, {
      customerId: scope.customerId,
      counterparty: "dealer",
      theirAddress,
      domain: "deals.example.org",
    }),
  );
  return { h, scope, thread, theirAddress };
}

function record(h: Harness, scope: Scope, threadId: string, key = randomUUID()) {
  return scope.run((tx) =>
    recordDealerEmail(
      tx,
      {
        outbox: h.ambaron.outbox,
        channelOn: true,
        outreach: { mayContact: async () => true },
        emailsPerDay: h.ambaron.config.DEALER_EMAILS_PER_THREAD_PER_DAY,
      },
      {
        customerId: scope.customerId,
        idempotencyKey: idempotencyKey("dealer-hold-test", key),
        threadId,
        subject: "Out-the-door price request",
        text: "Hello,\n\nCould you send an itemized out-the-door price?\n",
      },
    ),
  );
}

async function suppressAddress(address: string) {
  await systemRun(database.db, (tx) =>
    tx.execute(
      sql`insert into dealer_suppressions (scope, address, reason) values ('address', ${address}, 'opt_out')`,
    ),
  );
}

async function statusOf(scope: Scope, id: string) {
  const [row] = await scope.run((tx) => tx.select().from(actions).where(eq(actions.id, id)));
  return row;
}

describe("the one check of a dealer's no", () => {
  it("answers for a dealer, for an address in any case, for either, and for neither", async () => {
    const { theirAddress } = await setUp();
    await suppressAddress(theirAddress);
    await systemRun(database.db, async (tx) => {
      expect(await isSuppressed(tx, { address: theirAddress.toUpperCase() })).toBe(true);
      expect(await isSuppressed(tx, { address: "other@hold.example" })).toBe(false);
      expect(await isSuppressed(tx, { dealerId: randomUUID() })).toBe(false);
      expect(await isSuppressed(tx, {})).toBe(false);
    });
  });
});

describe("an email to a dealer whose address said no", () => {
  it("is not granted, and nothing is recorded", async () => {
    const { h, scope, thread, theirAddress } = await setUp();
    await suppressAddress(theirAddress);
    expect(await record(h, scope, thread.id)).toEqual({
      status: "refused",
      reason: DEALER_EMAIL_REFUSED.suppressed,
    });
    const rows = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "email.send")),
    );
    expect(rows).toEqual([]);
  });

  it("is not sent when it was approved before the no, and is settled as not sent for good", async () => {
    const { h, scope, thread, theirAddress } = await setUp();
    const recorded = await record(h, scope, thread.id);
    if (recorded.status !== "recorded") {
      throw new Error("the email should be recorded before the no");
    }
    await suppressAddress(theirAddress);
    const fake = h.ambaron.fakeDealerEmail;
    expect(await h.ambaron.outbox.dispatch(scope, recorded.action.id)).toEqual({
      status: "failed",
      error: DEALER_EMAIL_HELD.suppressed,
    });
    expect(await statusOf(scope, recorded.action.id)).toMatchObject({
      status: "failed",
      error: DEALER_EMAIL_HELD.suppressed,
    });
    expect(fake?.sent.filter((sent) => sent.email.to === theirAddress)).toEqual([]);
    // Never tried again: housekeeping finds nothing to send.
    await h.ambaron.housekeeping();
    expect(fake?.sent.filter((sent) => sent.email.to === theirAddress)).toEqual([]);
  });
});

describe("the emails of one thread in a day", () => {
  it("are three at most: the fourth is refused by the grant, and one approved past the cap is held at the claim", async () => {
    const { h, scope, thread } = await setUp();
    for (let sent = 0; sent < 3; sent += 1) {
      const recorded = await record(h, scope, thread.id);
      if (recorded.status !== "recorded") {
        throw new Error(`email ${sent + 1} should be recorded`);
      }
      expect((await h.ambaron.outbox.dispatch(scope, recorded.action.id)).status).toBe("sent");
    }
    expect(await record(h, scope, thread.id)).toEqual({
      status: "refused",
      reason: DEALER_EMAIL_REFUSED.dailyCap,
    });
    // A day later the thread may have three more.
    h.clock.advanceMinutes(24 * 60 + 1);
    const later = await record(h, scope, thread.id);
    expect(later.status).toBe("recorded");
  });

  it("counts approved emails at the grant, and holds at the claim one past the cap", async () => {
    const { h, scope, thread } = await setUp();
    const approved: string[] = [];
    const keys = [randomUUID(), randomUUID(), randomUUID()];
    for (const key of keys) {
      const recorded = await record(h, scope, thread.id, key);
      if (recorded.status !== "recorded") {
        throw new Error("recorded");
      }
      approved.push(recorded.action.id);
    }
    // Three approved and none sent: the grant counts them, so no fourth is approved.
    expect((await record(h, scope, thread.id)).status).toBe("refused");
    // The same key asked again is the same email, and is not held against itself.
    const again = await record(h, scope, thread.id, keys[2]);
    expect(again).toMatchObject({ status: "recorded", created: false });
    for (const id of approved) {
      expect((await h.ambaron.outbox.dispatch(scope, id)).status).toBe("sent");
    }
    // One approved by some other path past the cap is held when it is claimed.
    const [extra] = await scope.run((tx) =>
      tx
        .insert(actions)
        .values({
          customerId: scope.customerId,
          kind: "email.send",
          idempotencyKey: idempotencyKey("dealer-hold-extra", randomUUID()),
          payload: { threadId: thread.id, subject: "Hello", text: "Hello" },
          status: "approved",
          policyReason: "for a test",
          createdAt: h.clock.now(),
          updatedAt: h.clock.now(),
        })
        .returning({ id: actions.id }),
    );
    expect(await h.ambaron.outbox.dispatch(scope, extra?.id ?? "")).toEqual({
      status: "failed",
      error: DEALER_EMAIL_HELD.dailyCap,
    });
  });

  it("is a setting", async () => {
    const { h, scope, thread } = await setUp("1");
    const first = await record(h, scope, thread.id);
    expect(first.status).toBe("recorded");
    expect(await record(h, scope, thread.id)).toEqual({
      status: "refused",
      reason: DEALER_EMAIL_REFUSED.dailyCap,
    });
  });
});
