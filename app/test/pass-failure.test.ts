// Case (b) of the two refunds (docs/pass.md, "When a failure of ours prevents outreach"): a live
// pass that a failure of ours has kept from every dealer for PASS_OUTREACH_FAILURE_DAYS is
// cancelled and refunded in full by housekeeping, with one apology, once; never for an email held
// because the pass itself stopped allowing outreach, and never for a buyer who approved nothing.

import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEALER_EMAIL_HELD } from "../src/actions/outbox.js";
import { REFUND_READ_AFTER_MINUTES } from "../src/billing/pass-refund-store.js";
import { outreachFailureText, refundGoneThroughText } from "../src/billing/pass-wording.js";
import type { Database } from "../src/db/client.js";
import { type ActionStatus, actions } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { openThread } from "../src/dealers/threads.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { type Buyer, bought, fake, passRow } from "./pass-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const DAY_MINUTES = 24 * 60;

/** An email to a dealer of the buyer's, recorded now on the database's clock and in this state. */
async function email(h: Harness, who: Buyer, status: ActionStatus, error: string | null = null) {
  await systemRun(h.ambaron.db, async (tx) => {
    const thread = await openThread(tx, {
      customerId: who.customerId,
      counterparty: "dealer",
      theirAddress: `sales@${Math.random().toString(36).slice(2, 8)}.example`,
      domain: "deals.ambaron.test",
    });
    await tx.insert(actions).values({
      customerId: who.customerId,
      kind: "email.send",
      idempotencyKey: `email-${Math.random()}`,
      payload: { threadId: thread.id, subject: "A price, please", text: "Hello" },
      status,
      error,
      policyReason: "for a test",
      createdAt: sql`now()`,
      // When it failed, on the app's clock, as the outbox writes it.
      updatedAt: h.clock.now(),
    });
  });
}

async function refunds(h: Harness, customerId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(actions)
      .where(and(eq(actions.customerId, customerId), eq(actions.kind, "refund.make"))),
  );
}

describe("a pass a failure of ours kept from every dealer", () => {
  it("is cancelled and refunded in full once PASS_OUTREACH_FAILURE_DAYS have passed since the first failure, with one apology, once", async () => {
    const h = harness(database);
    const who = await bought(h);
    await email(h, who, "failed", "the provider refused the email");
    h.clock.advanceMinutes(2 * DAY_MINUTES);
    expect((await h.ambaron.housekeeping()).passFailures).toBe(0);
    expect((await passRow(h, who.passId)).status).toBe("live");
    h.clock.advanceMinutes(DAY_MINUTES);
    const from = h.messaging.bodies(who.phone).length;
    expect((await h.ambaron.housekeeping()).passFailures).toBe(1);
    expect(await passRow(h, who.passId)).toMatchObject({
      status: "ended",
      endReason: "refunded",
      refundCase: "our_failure",
    });
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([outreachFailureText(19_900, false)]);
    expect(outreachFailureText(19_900, false)).toBe(
      "I couldn't reach dealers for you because of a problem on my side, so I've cancelled your Buying Pass and started a full refund of your $199. I'll text you when it has gone through.",
    );
    expect(fake(h).refunds).toHaveLength(1);
    // Asked again once the refund has had time: Stripe's record says it went through, and the
    // buyer is told so once.
    h.clock.advanceMinutes(REFUND_READ_AFTER_MINUTES + 1);
    await h.ambaron.housekeeping();
    h.clock.advanceMinutes(DAY_MINUTES);
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([
      outreachFailureText(19_900, false),
      refundGoneThroughText(19_900),
    ]);
    expect(await refunds(h, who.customerId)).toHaveLength(1);
    expect(fake(h).refunds).toHaveLength(1);
  });

  it("counts the channel being off and an email that waited too long as failures of ours", async () => {
    const h = harness(database);
    for (const error of [DEALER_EMAIL_HELD.off, "it waited too long to be sent"]) {
      const who = await bought(h);
      await email(h, who, "failed", error);
      h.clock.advanceMinutes(3 * DAY_MINUTES);
      await h.ambaron.housekeeping();
      expect((await passRow(h, who.passId)).refundCase, error).toBe("our_failure");
    }
  });

  it("never fires for an email held because the pass or its thread no longer allowed it, for a buyer who approved nothing, or once a dealer was reached", async () => {
    const h = harness(database);
    const held = await bought(h);
    await email(h, held, "failed", DEALER_EMAIL_HELD.outreach);
    const closed = await bought(h);
    await email(h, closed, "failed", DEALER_EMAIL_HELD.closed);
    const nothing = await bought(h);
    const reached = await bought(h);
    await email(h, reached, "failed", "the provider refused the email");
    await email(h, reached, "sent");
    const unknown = await bought(h);
    await email(h, unknown, "failed", "the provider refused the email");
    await email(h, unknown, "unknown");
    h.clock.advanceMinutes(10 * DAY_MINUTES);
    expect((await h.ambaron.housekeeping()).passFailures).toBe(0);
    for (const who of [held, closed, nothing, reached, unknown]) {
      expect((await passRow(h, who.passId)).status).toBe("live");
      expect(await refunds(h, who.customerId)).toEqual([]);
    }
  });

  it("refunds at once in the buyer's quiet hours, and holds the apology to the morning", async () => {
    const h = harness(database);
    const who = await bought(h);
    await email(h, who, "failed", "the provider refused the email");
    // Three days on, and 03:00 in New York: the money goes back now; the text waits.
    h.clock.advanceMinutes(3 * DAY_MINUTES + 17 * 60);
    const from = h.messaging.bodies(who.phone).length;
    expect((await h.ambaron.housekeeping()).passFailures).toBe(1);
    expect((await passRow(h, who.passId)).refundCase).toBe("our_failure");
    expect(fake(h).refunds).toHaveLength(1);
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([]);
    h.clock.advanceMinutes(6 * 60);
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(who.phone).slice(from)[0]).toBe(outreachFailureText(19_900, false));
    expect(fake(h).refunds).toHaveLength(1);
  });
});
