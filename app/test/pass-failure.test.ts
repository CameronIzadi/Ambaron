// Case (b) of the two refunds (docs/pass.md, "When a failure of ours prevents outreach"): a live
// pass that a failure of ours has kept from every dealer for PASS_OUTREACH_FAILURE_DAYS is
// cancelled and refunded in full by housekeeping, with one apology, once. Only the pass's own dealer
// emails count, and only failures whose stored code says they are ours: never an email held
// because the pass itself stopped allowing outreach, a failure with no code, another thread's
// email, or a buyer who approved nothing.

import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEALER_EMAIL_HELD } from "../src/actions/outbox.js";
import { REFUND_READ_AFTER_MINUTES } from "../src/billing/pass-refund-store.js";
import { Passes, type PassesDeps } from "../src/billing/pass-service.js";
import { outreachFailureText, refundGoneThroughText } from "../src/billing/pass-wording.js";
import type { Database } from "../src/db/client.js";
import { type ActionStatus, actions, type OurFailureCode } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { sendInThread } from "./dealer-list-fixtures.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { type Buyer, bought, fake, passRow, passThread } from "./pass-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const DAY_MINUTES = 24 * 60;

type Bought = Buyer & { passId: string };

/** A failure of ours, as the outbox writes it: its fixed words and its code. */
const REFUSED = { error: "the provider refused the email", code: "provider_refused" } as const;

/**
 * An email to a dealer in a thread of the buyer's (the pass's own unless told otherwise), in this
 * state, with this failure when it failed, written as the outbox leaves one: when it failed, on
 * the app's clock.
 */
async function email(
  h: Harness,
  who: Bought,
  status: ActionStatus,
  failure: { error: string; code?: OurFailureCode } | null = null,
  thread: "pass" | "no_pass" | "shipper" = "pass",
) {
  const threadId = await passThread(h, who, thread);
  await systemRun(h.ambaron.db, (tx) =>
    tx.insert(actions).values({
      customerId: who.customerId,
      kind: "email.send",
      idempotencyKey: `email-${Math.random()}`,
      payload: { threadId, subject: "A price, please", text: "Hello" },
      status,
      error: failure?.error ?? null,
      failureCode: failure?.code ?? null,
      // The code and when it was found, as the outbox's owner write leaves them.
      failureAt: failure?.code ? h.clock.now() : null,
      policyReason: "for a test",
      createdAt: sql`now()`,
      updatedAt: h.clock.now(),
    }),
  );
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
    await email(h, who, "failed", REFUSED);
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

  it("tells onProgress once for each pass it looks at, and a sign that throws changes nothing", async () => {
    const h = harness(database);
    const buyers = [await bought(h), await bought(h)];
    for (const who of buyers) {
      await email(h, who, "failed", REFUSED);
    }
    h.clock.advanceMinutes(3 * DAY_MINUTES);
    const deps = (h.ambaron.passes as unknown as { deps: PassesDeps }).deps;
    const onProgress = vi.fn(() => {
      throw new Error("a sign that fails");
    });
    const own = new Passes({ ...deps, onProgress });
    expect(await own.refundOurFailures()).toBe(2);
    expect(onProgress).toHaveBeenCalledTimes(2);
    for (const who of buyers) {
      expect(await passRow(h, who.passId)).toMatchObject({
        status: "ended",
        refundCase: "our_failure",
      });
    }
    expect(fake(h).refunds).toHaveLength(2);
  });

  it("counts each structured code of ours: refused for a reason of ours, an email code would not offer, the channel off, and an email that waited too long", async () => {
    const h = harness(database);
    for (const failure of [
      REFUSED,
      { error: "the email was not sent: the subject is empty or too long", code: "email_fault" },
      { error: DEALER_EMAIL_HELD.off, code: "channel_off" },
      { error: "it waited too long to be sent", code: "waited_too_long" },
    ] as const) {
      const who = await bought(h);
      await email(h, who, "failed", failure);
      h.clock.advanceMinutes(3 * DAY_MINUTES);
      await h.ambaron.housekeeping();
      expect((await passRow(h, who.passId)).refundCase, failure.code).toBe("our_failure");
    }
  });

  it("never fires for a hold of the pass's or the dealer's, a failure with no code, another thread's email, a buyer who approved nothing, or once a dealer was reached", async () => {
    const h = harness(database);
    const held = await bought(h);
    await email(h, held, "failed", { error: DEALER_EMAIL_HELD.outreach });
    const closed = await bought(h);
    await email(h, closed, "failed", { error: DEALER_EMAIL_HELD.closed });
    // The dealer said no: the dealer's side, not ours.
    const suppressed = await bought(h);
    await email(h, suppressed, "failed", { error: DEALER_EMAIL_HELD.suppressed });
    // The same words with no code: never counted.
    const uncoded = await bought(h);
    await email(h, uncoded, "failed", { error: REFUSED.error });
    // A failure of ours in a thread that is not this pass's: a shipper's, or one with no pass.
    const shipper = await bought(h);
    await email(h, shipper, "failed", REFUSED, "shipper");
    const other = await bought(h);
    await email(h, other, "failed", REFUSED, "no_pass");
    const nothing = await bought(h);
    const reached = await bought(h);
    await email(h, reached, "failed", REFUSED);
    await email(h, reached, "sent");
    const unknown = await bought(h);
    await email(h, unknown, "failed", REFUSED);
    await email(h, unknown, "unknown");
    h.clock.advanceMinutes(10 * DAY_MINUTES);
    expect((await h.ambaron.housekeeping()).passFailures).toBe(0);
    for (const who of [
      held,
      closed,
      suppressed,
      uncoded,
      shipper,
      other,
      nothing,
      reached,
      unknown,
    ]) {
      expect((await passRow(h, who.passId)).status).toBe("live");
      expect(await refunds(h, who.customerId)).toEqual([]);
    }
  });

  it("is reached through the real writers: the outbox codes the provider's refusal and the channel being off as ours", async () => {
    const h = harness(database, {
      settings: { DEALER_EMAIL: "stand-in", DEALER_EMAIL_DOMAIN: "deals.ambaron.test" },
    });
    const who = await bought(h);
    const threadId = await passThread(h, who);
    const stand = h.ambaron.fakeDealerEmail;
    if (!stand) {
      throw new Error("the stand-in should be on");
    }
    stand.mode = "refuse";
    expect((await sendInThread(h, who.scope, threadId)).status).toBe("failed");
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ error: actions.error, failureCode: actions.failureCode })
        .from(actions)
        .where(and(eq(actions.customerId, who.customerId), eq(actions.kind, "email.send"))),
    );
    expect(row).toEqual({ error: REFUSED.error, failureCode: "provider_refused" });
    h.clock.advanceMinutes(3 * DAY_MINUTES);
    expect((await h.ambaron.housekeeping()).passFailures).toBe(1);
    expect((await passRow(h, who.passId)).refundCase).toBe("our_failure");
    // With the channel off, the outbox's claim holds the email and codes it as ours.
    const off = harness(database);
    const later = await bought(off);
    const offThread = await passThread(off, later);
    expect((await sendInThread(off, later.scope, offThread)).status).toBe("failed");
    const [held] = await systemRun(off.ambaron.db, (tx) =>
      tx
        .select({ error: actions.error, failureCode: actions.failureCode })
        .from(actions)
        .where(and(eq(actions.customerId, later.customerId), eq(actions.kind, "email.send"))),
    );
    expect(held).toEqual({ error: DEALER_EMAIL_HELD.off, failureCode: "channel_off" });
  });

  it("refunds at once in the buyer's quiet hours, and holds the apology to the morning", async () => {
    const h = harness(database);
    const who = await bought(h);
    await email(h, who, "failed", REFUSED);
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
