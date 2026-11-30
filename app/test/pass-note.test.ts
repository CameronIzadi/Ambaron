// What a buyer's run is told about the Buying Pass (docs/pass.md, "What the model is told"): the
// pass in the note code writes, from stored rows, whether it is on sale, live and until when,
// how many dealers have been written to, what happens next, why one ended and any question
// waiting; and explain_pass_refund, which texts the refund rule in code's words.

import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildContext } from "../src/agent/context.js";
import { stateNoteOf } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { PASS_NEXT_STEP } from "../src/billing/pass-note.js";
import { passEndDate, passRefundRuleText } from "../src/billing/pass-wording.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { passes } from "../src/db/schema/pass.js";
import { actions } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { byBuyerText, freshDatabase, type Harness, harness, newPhone } from "./helpers.js";
import { bought, passRow, passThread } from "./pass-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const REFUND = "do i get my money back?";
const CANCEL = "cancel my pass";
const script = byBuyerText(
  {
    [REFUND]: (_request, outputs) =>
      outputs.length === 0 ? [call("explain_pass_refund", {})] : undefined,
    [CANCEL]: (_request, outputs) =>
      outputs.length === 0 ? [call("end_buying_pass", { reason: "cancel" })] : undefined,
  },
  (_request, outputs) =>
    outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

/** The buyer's pass as the note of a run of this kind gives it. */
async function notedPass(h: Harness, scope: Scope, trust: "customer" | "alert" = "customer") {
  const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId));
  const note = stateNoteOf(
    await buildContext(scope, {
      trust,
      clock: h.clock,
      conversationId,
      planSettings: h.ambaron.config,
      pass: { onSale: h.ambaron.passes.onSale, settings: h.ambaron.config },
    }),
  );
  const known = JSON.parse(note.slice(note.indexOf("{", note.indexOf("What you know, as JSON:"))));
  return (known as { buyer_pass?: Record<string, unknown> }).buyer_pass;
}

/** An email to a dealer of the buyer's in this thread, in this state. */
async function emailIn(
  h: Harness,
  who: { customerId: string },
  threadId: string,
  status: "sending" | "sent" | "unknown" | "failed",
) {
  await systemRun(h.ambaron.db, (tx) =>
    tx.insert(actions).values({
      customerId: who.customerId,
      kind: "email.send",
      idempotencyKey: `email-${Math.random()}`,
      payload: { threadId, subject: "A price, please", text: "Hello" },
      status,
      policyReason: "for a test",
      createdAt: sql`now()`,
      updatedAt: sql`now()`,
    }),
  );
}

describe("the pass in the note", () => {
  it("says whether the pass is on sale, for a buyer with none", async () => {
    const on = harness(database, { script });
    const phone = newPhone();
    await on.text(phone, "hello");
    expect(await notedPass(on, await on.scopeFor(phone))).toEqual({
      on_sale: true,
      status: "none",
    });
    const off = harness(database, { script, settings: { PASS_SALES: "off" } });
    const other = newPhone();
    await off.text(other, "hello");
    expect(await notedPass(off, await off.scopeFor(other))).toEqual({
      on_sale: false,
      status: "none",
    });
  });

  it("gives a live pass's last day on the buyer's clock, the dealers an email went out to, what happens next and a question only while it can be answered", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    const row = await passRow(h, who.passId);
    const until = passEndDate(row.endsAt ?? new Date(), "America/New_York", h.ambaron.config);
    expect(await notedPass(h, who.scope)).toEqual({
      on_sale: true,
      status: "live",
      live_until: until,
      dealers_written_to: 0,
      next_step: PASS_NEXT_STEP,
    });
    // A thread with no email that went out is no dealer written to; an email being sent, sent or
    // whose outcome is unknown is; a failed one, and one in a thread of no pass, are not.
    await passThread(h, who);
    await emailIn(h, who, await passThread(h, who), "sent");
    await emailIn(h, who, await passThread(h, who), "unknown");
    await emailIn(h, who, await passThread(h, who), "sending");
    await emailIn(h, who, await passThread(h, who), "failed");
    await emailIn(h, who, await passThread(h, who, "no_pass"), "sent");
    await h.text(who.phone, CANCEL);
    const noted = await notedPass(h, who.scope);
    expect(noted).toMatchObject({
      dealers_written_to: 3,
      waiting_for_buyer: expect.stringContaining("whether to end the pass"),
    });
    // The first approval is behind the buyer once a dealer has been written to.
    expect(noted).not.toHaveProperty("next_step");
    // The run the buyer's text started was given it too, so it could answer from it.
    const asked = h.model.requests.find((request) =>
      stateNoteOf(request).includes('"status": "live"'),
    );
    expect(asked).toBeDefined();
    // A question older than a day can no longer be answered: the note no longer says it waits.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({ endAskedAt: new Date(h.clock.now().getTime() - 25 * 3_600_000) })
        .where(eq(passes.id, who.passId)),
    );
    expect(await notedPass(h, who.scope)).not.toHaveProperty("waiting_for_buyer");
  });

  it("reports a pass past its end as ended, read on the database's clock, before housekeeping marks it", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({ startsAt: sql`now() - interval '2 days'`, endsAt: sql`now() - interval '1 minute'` })
        .where(eq(passes.id, who.passId)),
    );
    expect((await passRow(h, who.passId)).status).toBe("live");
    expect(await notedPass(h, who.scope)).toEqual({
      on_sale: true,
      status: "ended",
      ended_because: "it reached the end of its time",
      refund: "no refund",
    });
  });

  it("says why a pass ended and where its refund stands, in fixed labels, and nothing of a checkout that expired unpaid", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({ status: "ended", endReason: "purchased", endedAt: sql`now()` })
        .where(eq(passes.id, who.passId)),
    );
    expect(await notedPass(h, who.scope)).toEqual({
      on_sale: true,
      status: "ended",
      ended_because: "the buyer confirmed they bought a car",
      refund: "no refund",
    });
    // A cancel with a refund: "started" while it is on its way, never "refunded in full" at the
    // moment it was decided; "gone through" only once Stripe's record says so.
    const refunded = await bought(h);
    const label = async (state: string, reason: string | null = null) => {
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .update(passes)
          .set({
            status: "ended",
            endReason: "refunded",
            endedAt: sql`now()`,
            refundCase: "cancel_before_outreach",
            refundDecidedAt: sql`now()`,
            refundState: state as never,
            refundReason: reason as never,
            refundAmountCents: 19_900,
          })
          .where(eq(passes.id, refunded.passId)),
      );
      return (await notedPass(h, refunded.scope))?.refund;
    };
    expect(await label("requested")).toBe("refund started");
    expect(await label("gone_through")).toBe("refund gone through");
    expect(await label("needs_owner", "balance_short")).toBe("refund not gone through yet");
    expect(await label("needs_owner", "refused")).toBe("refund not gone through yet");
    expect(await label("needs_owner", "returned")).toBe("refund not gone through yet");
    expect(await label("stopped", "disputed")).toBe("no refund");
    expect((await notedPass(h, refunded.scope))?.ended_because).toBe(
      "it was cancelled with a full refund of what was paid; refund says where that stands",
    );
  });

  it("is not given to an alert run", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    expect(await notedPass(h, who.scope, "alert")).toBeUndefined();
  });
});

describe("explain_pass_refund", () => {
  it("texts the rule in code's words, and the case a buyer with a live pass is in now", async () => {
    const h = harness(database, { script });
    const phone = newPhone();
    await h.text(phone, "hello");
    const before = h.messaging.bodies(phone).length;
    await h.text(phone, REFUND);
    expect(h.messaging.bodies(phone).slice(before)).toEqual([passRefundRuleText(h.ambaron.config)]);
    expect(passRefundRuleText(h.ambaron.config)).toBe(
      "Here's how refunds work for the Buying Pass: if you cancel before I've emailed any dealer, you get your $199 back in full. If a problem on my side keeps me from reaching dealers, you get it back too. Once I've emailed a dealer, it isn't refunded. I can't promise a lower price or a set number of quotes.",
    );
    const who = await bought(h);
    const from = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, REFUND);
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([
      `${passRefundRuleText(h.ambaron.config)} No dealer has been emailed yet, so you can still cancel for a full refund.`,
    ]);
    await emailIn(h, who, await passThread(h, who), "sent");
    const later = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, REFUND);
    expect(h.messaging.bodies(who.phone).slice(later)).toEqual([
      `${passRefundRuleText(h.ambaron.config)} Dealers have already been emailed for you.`,
    ]);
    // It changes nothing about the pass.
    expect((await passRow(h, who.passId)).status).toBe("live");
  });

  it("does not end the run on its text when that text did not go out, so the model can still answer", async () => {
    const h = harness(database, { script });
    const phone = newPhone();
    await h.text(phone, "hello");
    h.messaging.mode = "refuse";
    const before = h.model.requests.length;
    await h.text(phone, REFUND);
    const asked = h.model.requests.slice(before);
    // Asked again after the tool's answer, which says the text did not go out (Sol's finding 19).
    expect(asked).toHaveLength(2);
    expect(JSON.stringify(asked.at(-1))).toContain("did not go out");
    // The same for end_buying_pass's question.
    h.messaging.mode = "ok";
    const who = await bought(h);
    h.messaging.mode = "refuse";
    const from = h.model.requests.length;
    await h.text(who.phone, CANCEL);
    const cancelled = h.model.requests.slice(from);
    expect(cancelled).toHaveLength(2);
    expect(JSON.stringify(cancelled.at(-1))).toContain("did not go out");
  });

  it("states the amount the buyer paid, and where a refund stands, with the bank's sentence only once it has gone through", async () => {
    const h = harness(database, { script });
    const who = await bought(h, { amountPaidCents: 14_900 });
    const from = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, REFUND);
    expect(h.messaging.bodies(who.phone).slice(from)[0]).toContain(
      "you get your $149 back in full.",
    );
    const ended = async (state: string) => {
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .update(passes)
          .set({
            status: "ended",
            endReason: "refunded",
            endedAt: sql`now()`,
            refundCase: "cancel_before_outreach",
            refundDecidedAt: sql`now()`,
            refundState: state as never,
            refundAmountCents: 14_900,
          })
          .where(eq(passes.id, who.passId)),
      );
      const at = h.messaging.bodies(who.phone).length;
      await h.text(who.phone, REFUND);
      return h.messaging.bodies(who.phone).slice(at)[0] ?? "";
    };
    const rule = passRefundRuleText(h.ambaron.config, {
      kind: "ended",
      refund: "no refund",
      amountCents: 14_900,
      paidCents: 14_900,
      stopped: false,
    });
    expect(await ended("requested")).toBe(`${rule} Your $149 refund has been started.`);
    expect(await ended("gone_through")).toBe(
      `${rule} Your $149 refund has gone through. If you can't see it after 10 business days, ask your bank: it can usually find it, even for a closed card.`,
    );
    // A buyer with no refund is never told about their bank.
    expect(passRefundRuleText(h.ambaron.config)).not.toContain("bank");
  });
});
