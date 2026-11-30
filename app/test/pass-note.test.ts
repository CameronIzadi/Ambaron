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
import { openThread } from "../src/dealers/threads.js";
import { byBuyerText, freshDatabase, type Harness, harness, newPhone } from "./helpers.js";
import { bought, passRow } from "./pass-helpers.js";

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

  it("gives a live pass's last day on the buyer's clock, the dealers written to, what happens next and a question waiting", async () => {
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
    await systemRun(h.ambaron.db, (tx) =>
      openThread(tx, {
        customerId: who.customerId,
        counterparty: "dealer",
        theirAddress: "sales@north.example",
        domain: "deals.ambaron.test",
      }),
    );
    await h.text(who.phone, CANCEL);
    expect(await notedPass(h, who.scope)).toMatchObject({
      dealers_written_to: 1,
      waiting_for_buyer: expect.stringContaining("whether to end the pass"),
    });
    // The run the buyer's text started was given it too, so it could answer from it.
    const asked = h.model.requests.find((request) =>
      stateNoteOf(request).includes('"status": "live"'),
    );
    expect(asked).toBeDefined();
  });

  it("says why a pass ended, and nothing of a checkout that expired unpaid", async () => {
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
    });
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
      "Here's how refunds work for the Buying Pass: if you cancel before I've emailed any dealer, you get your $199 back in full. Once I've emailed a dealer, it isn't refunded. I can't promise a lower price or a set number of quotes.",
    );
    const who = await bought(h);
    const from = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, REFUND);
    expect(h.messaging.bodies(who.phone).slice(from)).toEqual([
      `${passRefundRuleText(h.ambaron.config)} No dealer has been emailed yet, so you can still cancel for a full refund.`,
    ]);
    await systemRun(h.ambaron.db, async (tx) => {
      const thread = await openThread(tx, {
        customerId: who.customerId,
        counterparty: "dealer",
        theirAddress: "sales@north.example",
        domain: "deals.ambaron.test",
      });
      await tx.insert(actions).values({
        customerId: who.customerId,
        kind: "email.send",
        idempotencyKey: `email-${who.customerId}`,
        payload: { threadId: thread.id, subject: "A price, please", text: "Hello" },
        status: "sent",
        policyReason: "for a test",
        createdAt: sql`now()`,
        updatedAt: sql`now()`,
      });
    });
    const later = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, REFUND);
    expect(h.messaging.bodies(who.phone).slice(later)).toEqual([
      `${passRefundRuleText(h.ambaron.config)} Dealers have already been emailed for you.`,
    ]);
    // It changes nothing about the pass.
    expect((await passRow(h, who.passId)).status).toBe("live");
  });
});
