// A refund or a dispute made in Stripe without our code (docs/pass.md, rule 13): a verified
// delivery about a stored pass's payment is a prompt to ask, found by the payment's id alone, and
// the pass follows Stripe's present word: refunded in full ends it with one text, refunded in part
// changes nothing but the amount, and a dispute ends it with one text.

import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { passRefundProviderKey } from "../src/billing/pass-store.js";
import {
  PASS_DISPUTED_TEXT,
  PASS_REFUNDED_AT_PROVIDER_TEXT,
  refundGoneThroughText,
} from "../src/billing/pass-wording.js";
import { readPassPrompt } from "../src/billing/stripe.js";
import type { Database } from "../src/db/client.js";
import { ownerFaults } from "../src/db/schema/live.js";
import { dealerThreads, passes } from "../src/db/schema/pass.js";
import { events } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { openThread } from "../src/dealers/threads.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { bought, deliver, eventId, fake, paidState, passRow } from "./pass-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
  vi.restoreAllMocks();
});

type Bought = Awaited<ReturnType<typeof bought>>;

/** Stripe's word about the buyer's payment, from now on. */
function stripeSays(h: Harness, who: Bought, over: Parameters<typeof paidState>[0]) {
  fake(h).passPresent.set(who.sessionId, paidState({ providerPaymentId: who.paymentId, ...over }));
}

/** A refund made by hand in Stripe's Dashboard, as Stripe would list it: in this status. */
function handRefund(
  h: Harness,
  who: Bought,
  cents: number,
  status: "succeeded" | "pending" | "failed" = "succeeded",
): string {
  const id = `re_hand_${Math.random().toString(36).slice(2, 10)}`;
  fake(h).addRefundRecord(who.paymentId ?? "", {
    id,
    amountCents: cents,
    status,
    passId: null,
    pendingReason: null,
    failureReason: null,
    createdAt: new Date(),
  });
  return id;
}

/** A delivery about the buyer's payment, of one of the kinds a pass is prompted by. */
function aboutPayment(type: string, paymentId: string | null) {
  const object =
    type === "charge.refunded"
      ? { id: "ch_1", object: "charge", payment_intent: paymentId, refunded: true }
      : type.startsWith("charge.dispute")
        ? {
            id: "du_1",
            object: "dispute",
            charge: "ch_1",
            payment_intent: paymentId,
            status: "won",
          }
        : {
            id: "re_1",
            object: "refund",
            charge: "ch_1",
            payment_intent: paymentId,
            status: "succeeded",
          };
  return { id: eventId(), type, data: { object } };
}

/** The owner's faults stored about one pass, by name (docs/owner.md). */
async function faultsAbout(h: Harness, passId: string): Promise<string[]> {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx.select({ fault: ownerFaults.fault }).from(ownerFaults).where(eq(ownerFaults.about, passId)),
  );
  return rows.map((row) => row.fault).sort();
}

async function thread(h: Harness, customerId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    openThread(tx, {
      customerId,
      counterparty: "dealer",
      theirAddress: "sales@north.example",
      domain: "deals.ambaron.test",
    }),
  );
}

describe("a refund or a dispute made in Stripe", () => {
  it("ends a live pass refunded in full at the provider, closes its threads, and texts once", async () => {
    const h = harness(database);
    const who = await bought(h);
    const open = await thread(h, who.customerId);
    handRefund(h, who, 19_900);
    const from = h.messaging.bodies(who.phone).length;
    expect((await deliver(h, aboutPayment("charge.refunded", who.paymentId))).status).toBe(200);
    expect(await passRow(h, who.passId)).toMatchObject({
      status: "ended",
      endReason: "refunded",
      refundCase: "at_provider",
      refundedCents: 19_900,
    });
    expect((await passRow(h, who.passId)).refundMadeAt).toBeInstanceOf(Date);
    const [closed] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(dealerThreads).where(eq(dealerThreads.id, open.id)),
    );
    expect(closed?.status).toBe("closed");
    for (const type of ["refund.created", "refund.updated"]) {
      await deliver(h, aboutPayment(type, who.paymentId));
    }
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([PASS_REFUNDED_AT_PROVIDER_TEXT]);
    // No refund of ours is made on top of it.
    expect(fake(h).refunds).toEqual([]);
  });

  it("records a refund in part and changes nothing else", async () => {
    const h = harness(database);
    const who = await bought(h);
    handRefund(h, who, 5_000);
    const from = h.messaging.bodies(who.phone).length;
    await deliver(h, aboutPayment("refund.created", who.paymentId));
    expect(await passRow(h, who.passId)).toMatchObject({
      status: "live",
      refundedCents: 5_000,
      refundCase: null,
    });
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([]);
  });

  it("ends a live pass whose payment is disputed, texts once, and a dispute closed later does not bring it back", async () => {
    const h = harness(database);
    const who = await bought(h);
    stripeSays(h, who, { disputed: true });
    const from = h.messaging.bodies(who.phone).length;
    await deliver(h, aboutPayment("charge.dispute.created", who.paymentId));
    expect(await passRow(h, who.passId)).toMatchObject({ status: "ended", endReason: "disputed" });
    expect((await passRow(h, who.passId)).disputedAt).toBeInstanceOf(Date);
    await deliver(h, aboutPayment("charge.dispute.closed", who.paymentId));
    expect((await passRow(h, who.passId)).status).toBe("ended");
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([PASS_DISPUTED_TEXT]);
    expect(PASS_DISPUTED_TEXT).toBe(
      "Your Buying Pass has been closed because the payment was disputed with your bank. If that wasn't you, reply here and I'll help.",
    );
  });

  it("stores payment_disputed once, when the dispute is first recorded: on a live pass, on an ended one, and on a first paid answer that was never live", async () => {
    const h = harness(database);
    const live = await bought(h);
    stripeSays(h, live, { disputed: true });
    await deliver(h, aboutPayment("charge.dispute.created", live.paymentId));
    expect(await faultsAbout(h, live.passId)).toEqual(["payment_disputed"]);
    // Read again, and closed: nothing more is stored.
    await deliver(h, aboutPayment("charge.dispute.updated", live.paymentId));
    await deliver(h, aboutPayment("charge.dispute.closed", live.paymentId));
    expect(await faultsAbout(h, live.passId)).toEqual(["payment_disputed"]);
    // An ended pass: the dispute is recorded and the owner told.
    const ended = await bought(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({
          startsAt: sql`now() - interval '90 days'`,
          endsAt: sql`now() - interval '1 minute'`,
        })
        .where(eq(passes.id, ended.passId)),
    );
    await h.ambaron.housekeeping();
    expect(await faultsAbout(h, ended.passId)).toEqual([]);
    stripeSays(h, ended, { disputed: true });
    await deliver(h, aboutPayment("charge.dispute.created", ended.paymentId));
    expect((await passRow(h, ended.passId)).disputedAt).toBeInstanceOf(Date);
    expect(await faultsAbout(h, ended.passId)).toEqual(["payment_disputed"]);
    // A payment already disputed when it is first read: the pass never goes live.
    await expect(bought(h, { disputed: true })).rejects.toThrow("the pass did not become live");
    const sessionId = fake(h).passCheckouts.at(-1)?.sessionId ?? "";
    const [never] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(passes).where(eq(passes.providerSessionId, sessionId)),
    );
    expect(never).toMatchObject({ status: "ended", endReason: "disputed" });
    expect(await faultsAbout(h, never?.id ?? "")).toEqual(["payment_disputed"]);
    await deliver(h, aboutPayment("charge.dispute.created", never?.providerPaymentId ?? null));
    expect(await faultsAbout(h, never?.id ?? "")).toEqual(["payment_disputed"]);
    // No dispute, no fault: a refund in part changes nothing.
    const partial = await bought(h);
    handRefund(h, partial, 5_000);
    await deliver(h, aboutPayment("refund.created", partial.paymentId));
    expect(await faultsAbout(h, partial.passId)).toEqual([]);
  });

  it("stores refund_returned_by_bank once when a refund made at the provider that closed the pass later fails", async () => {
    const h = harness(database);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const who = await bought(h);
    const hand = handRefund(h, who, 19_900);
    await deliver(h, aboutPayment("charge.refunded", who.paymentId));
    expect((await passRow(h, who.passId)).refundCase).toBe("at_provider");
    expect(await faultsAbout(h, who.passId)).toEqual([]);
    fake(h).settleRefund(hand, "failed");
    await deliver(h, aboutPayment("refund.failed", who.paymentId));
    expect(await passRow(h, who.passId)).toMatchObject({
      refundState: "needs_owner",
      refundReason: "provider_refund_failed",
    });
    expect(await faultsAbout(h, who.passId)).toEqual(["refund_returned_by_bank"]);
    await deliver(h, aboutPayment("refund.failed", who.paymentId));
    expect(await faultsAbout(h, who.passId)).toEqual(["refund_returned_by_bank"]);
  });

  it("records a refund or a dispute of a pass that had already ended, and texts about a refund only when none was sent", async () => {
    const h = harness(database);
    const expired = await bought(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({
          startsAt: sql`now() - interval '90 days'`,
          endsAt: sql`now() - interval '1 minute'`,
        })
        .where(eq(passes.id, expired.passId)),
    );
    await h.ambaron.housekeeping();
    handRefund(h, expired, 19_900);
    const from = h.messaging.bodies(expired.phone).length;
    await deliver(h, aboutPayment("charge.refunded", expired.paymentId));
    expect(await passRow(h, expired.passId)).toMatchObject({
      endReason: "expired",
      refundCase: "at_provider",
    });
    expect(h.messaging.bodies(expired.phone).slice(from)).toEqual([PASS_REFUNDED_AT_PROVIDER_TEXT]);
    // A pass refunded by us: Stripe's word marks our refund made, and sends nothing more.
    const ours = await bought(h);
    await h.text(ours.phone, "hello again");
    const { endLivePass } = await import("../src/billing/pass-store.js");
    const { openRefund } = await import("../src/billing/pass-refund-store.js");
    const { lockCustomer } = await import("../src/db/queries.js");
    await systemRun(h.ambaron.db, async (tx) => {
      await lockCustomer(tx, ours.customerId);
      await endLivePass(tx, {
        passId: ours.passId,
        customerId: ours.customerId,
        reason: "refunded",
        refundCase: "cancel_before_outreach",
      });
      await openRefund(tx, {
        passId: ours.passId,
        customerId: ours.customerId,
        now: h.clock.now(),
      });
    });
    await h.ambaron.passes.workOwed(ours.customerId);
    const oursFrom = h.messaging.bodies(ours.phone).length;
    await deliver(h, aboutPayment("charge.refunded", ours.paymentId));
    expect((await passRow(h, ours.passId)).refundMadeAt).toBeInstanceOf(Date);
    expect((await passRow(h, ours.passId)).refundCase).toBe("cancel_before_outreach");
    // Ours went through: the one text says so; the charge's own refund is not told twice.
    expect(h.messaging.bodies(ours.phone).slice(oursFrom)).toEqual([refundGoneThroughText(19_900)]);
    expect(fake(h).refunds.map((entry) => entry.idempotencyKey)).toEqual([
      passRefundProviderKey(ours.passId),
    ]);
  });

  it("changes nothing for a delivery about a payment that is no stored pass's", async () => {
    const h = harness(database);
    const who = await bought(h);
    const before = await systemRun(h.ambaron.db, (tx) => tx.select().from(events));
    for (const paymentId of ["pi_SomeoneElse1", null]) {
      expect((await deliver(h, aboutPayment("charge.refunded", paymentId))).status).toBe(200);
    }
    const after = await systemRun(h.ambaron.db, (tx) => tx.select().from(events));
    expect(after.filter((row) => row.type === "pass.changed").length).toBe(
      before.filter((row) => row.type === "pass.changed").length,
    );
    expect((await passRow(h, who.passId)).status).toBe("live");
  });
});

describe("what a delivery about a payment is read for", () => {
  it("reads the payment the charge, dispute or refund names, and nothing else", () => {
    for (const type of [
      "charge.refunded",
      "charge.dispute.created",
      "charge.dispute.closed",
      "refund.created",
      "refund.updated",
      "refund.failed",
    ]) {
      const event = aboutPayment(type, "pi_Paid1");
      expect(readPassPrompt(event), type).toEqual({ eventId: event.id, paymentId: "pi_Paid1" });
    }
    expect(readPassPrompt(aboutPayment("charge.refunded", null))).toBeUndefined();
    expect(readPassPrompt(aboutPayment("charge.refunded", "pi_1&x=1"))).toBeUndefined();
    expect(
      readPassPrompt({ ...aboutPayment("charge.refunded", "pi_Paid1"), type: "charge.updated" }),
    ).toBeUndefined();
  });
});
