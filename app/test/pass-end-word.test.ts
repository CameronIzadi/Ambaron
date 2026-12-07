// Ending a Buying Pass on the buyer's word (docs/pass.md, "Ending on the buyer's word"): the tool
// that asks one fixed question and changes nothing, the gate that takes the buyer's whole-message
// YES or NO to that question only while it is our latest text and under a day old, the outcome
// decided at the YES from the rows as they are then, and the refund recorded once.

import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEALER_EMAIL_HELD } from "../src/actions/outbox.js";
import { call } from "../src/agent/models/scripted.js";
import { toolsFor } from "../src/agent/tools.js";
import {
  answerEndQuestion,
  passEndAnswerKey,
  passRefundProviderKey,
} from "../src/billing/pass-store.js";
import {
  cancelledWithRefundText,
  endQuestionText,
  PASS_ENDED_ON_WORD_TEXT,
  PASS_ENDED_SINCE_CONTACTED_TEXT,
  PASS_STAYS_OPEN_TEXT,
} from "../src/billing/pass-wording.js";
import type { Database } from "../src/db/client.js";
import { dealerThreads } from "../src/db/schema/pass.js";
import { type ActionStatus, actions, customers, events, messages } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { byBuyerText, freshDatabase, type Harness, harness } from "./helpers.js";
import { type Buyer, bought, fake, passRow, passThread, withCreditOffer } from "./pass-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const CANCEL = "please cancel my buying pass";
const BOUGHT = "i bought a car yesterday";

/** A model that ends the pass when asked, and otherwise says hi. */
const script = byBuyerText(
  {
    [CANCEL]: (_request, outputs) =>
      outputs.length === 0 ? [call("end_buying_pass", { reason: "cancel" })] : undefined,
    [BOUGHT]: (_request, outputs) =>
      outputs.length === 0 ? [call("end_buying_pass", { reason: "bought_a_car" })] : undefined,
  },
  (_request, outputs) =>
    outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

const withDealerEmail = {
  DEALER_EMAIL: "stand-in",
  DEALER_EMAIL_DOMAIN: "deals.ambaron.test",
};

/** The texts the buyer has had since `from`. */
function since(h: Harness, who: Buyer, from: number): string[] {
  return h.messaging.bodies(who.phone).slice(from);
}

/** An email to a dealer in a thread of the buyer's pass (or of no pass), in this state. */
async function dealerEmail(
  h: Harness,
  who: Buyer & { passId: string },
  status: ActionStatus,
  thread: "pass" | "no_pass" = "pass",
) {
  const threadId = await passThread(h, who, thread);
  return systemRun(h.ambaron.db, async (tx) => {
    const [row] = await tx
      .insert(actions)
      .values({
        customerId: who.customerId,
        kind: "email.send",
        idempotencyKey: `email-${Math.random()}`,
        payload: { threadId, subject: "A price, please", text: "Hello" },
        status,
        policyReason: "for a test",
        createdAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .returning({ id: actions.id });
    return { threadId, actionId: row?.id ?? "" };
  });
}

async function threadStatus(h: Harness, threadId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ status: dealerThreads.status })
      .from(dealerThreads)
      .where(eq(dealerThreads.id, threadId)),
  );
  return row?.status;
}

describe("end_buying_pass", () => {
  it("texts one fixed question that says what ending means, and changes nothing else", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    const from = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, CANCEL);
    expect(since(h, who, from)).toEqual([endQuestionText("cancel", false, 19_900)]);
    expect(endQuestionText("cancel", false, 19_900)).toBe(
      "I can cancel your Buying Pass and refund your $199 in full, because no dealer has been contacted yet. Reply YES to cancel it.",
    );
    const pass = await passRow(h, who.passId);
    expect(pass).toMatchObject({
      status: "live",
      endReason: null,
      endAskedReason: "cancel",
      refundCase: null,
    });
    expect(fake(h).refunds).toEqual([]);
  });

  it("asks the buyer who says they bought a car whether they did, worded so that keeping the pass means saying no", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    const from = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, BOUGHT);
    expect(since(h, who, from)).toEqual([
      "Did you buy the car? Reply YES and I'll close your Buying Pass and stop writing to dealers for you. Reply NO if you're still looking.",
    ]);
  });

  it("is offered only to a run the buyer's own text started", () => {
    for (const trust of ["third_party", "system", "alert", "dealer"] as const) {
      expect(
        toolsFor(trust).map((tool) => tool.name),
        trust,
      ).not.toContain("end_buying_pass");
    }
    expect(toolsFor("customer").map((tool) => tool.name)).toContain("end_buying_pass");
  });
});

describe("the buyer's YES or NO", () => {
  it("cancels a pass before any dealer email with a full refund, once, and answers in fixed words", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    await h.text(who.phone, CANCEL);
    const from = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, "  YES ");
    expect(since(h, who, from)).toEqual([cancelledWithRefundText(19_900, false)]);
    expect(cancelledWithRefundText(19_900, false)).toBe(
      "Your Buying Pass is cancelled. I've started your $199 refund and will text you when it has gone through.",
    );
    expect(cancelledWithRefundText(19_900, true)).toBe(
      "Your Buying Pass is cancelled, and I've started your $199 refund. Ask me anytime and I'll tell you where it stands.",
    );
    expect(await passRow(h, who.passId)).toMatchObject({
      status: "ended",
      endReason: "refunded",
      refundCase: "cancel_before_outreach",
      endAskedReason: null,
      // One request for the whole amount, under the key made from the pass.
      refundAmountCents: 19_900,
      providerRefundId: expect.any(String),
    });
    expect(fake(h).refunds).toHaveLength(1);
    expect(fake(h).refunds[0]?.idempotencyKey).toBe(passRefundProviderKey(who.passId));
    // A second YES has no question to answer: the model gets it, and nothing more is refunded.
    await h.text(who.phone, "yes");
    expect(fake(h).refunds).toHaveLength(1);
    expect(h.messaging.bodies(who.phone).at(-1)).toBe("hi");
  });

  it("gives the same answer to a retried event and refunds nothing more", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    await h.text(who.phone, CANCEL);
    await h.text(who.phone, "yes");
    const [yes] = await who.scope.run((tx) =>
      tx
        .select()
        .from(messages)
        .where(and(eq(messages.direction, "in"), eq(messages.body, "yes"))),
    );
    const [answer] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ eventId: actions.idempotencyKey })
        .from(actions)
        .where(eq(actions.kind, "refund.make")),
    );
    expect(answer).toBeDefined();
    // Find the event the YES came in by: its answer's key is made from it.
    const keyed = await systemRun(h.ambaron.db, (tx) =>
      tx.execute(sql`select id from events where customer_id = ${who.customerId}`),
    );
    const eventIds = (
      Array.isArray(keyed) ? keyed : (keyed as { rows: { id: string }[] }).rows
    ).map((row) => (row as { id: string }).id);
    let found: string | undefined;
    for (const id of eventIds) {
      const [text] = await systemRun(h.ambaron.db, (tx) =>
        tx
          .select()
          .from(actions)
          .where(eq(actions.idempotencyKey, passEndAnswerKey(id))),
      );
      if (text) {
        found = id;
      }
    }
    expect(found).toBeDefined();
    const again = await answerEndQuestion(h.ambaron.db, h.ambaron.outbox, {
      customerId: who.customerId,
      eventId: found ?? "",
      message: { conversationId: yes?.conversationId ?? "" },
      yes: true,
      settings: h.ambaron.config,
      now: h.clock.now(),
    });
    expect(again.kind === "answered" ? again.send.map((action) => action.kind) : again).toEqual([
      "message.send",
    ]);
    expect(fake(h).refunds).toHaveLength(1);
    const refunds = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(actions).where(eq(actions.kind, "refund.make")),
    );
    expect(refunds).toHaveLength(1);
  });

  it("is taken only while the question is our latest text and under a day old, and only as a whole message", async () => {
    const h = harness(database, { script });
    // Another text of ours since the question: the YES answers that, not the question.
    const talked = await bought(h);
    await h.text(talked.phone, CANCEL);
    // A minute on, as it would be: the answer goes out after the question.
    h.clock.advanceMinutes(1);
    await h.text(talked.phone, "what happens next?");
    await h.text(talked.phone, "yes");
    expect((await passRow(h, talked.passId)).status).toBe("live");
    // A day later.
    const late = await bought(h);
    await h.text(late.phone, CANCEL);
    h.clock.advanceMinutes(24 * 60);
    await h.text(late.phone, "yes");
    expect((await passRow(h, late.passId)).status).toBe("live");
    // Not a whole YES.
    const more = await bought(h);
    await h.text(more.phone, CANCEL);
    await h.text(more.phone, "yes, and find me a truck");
    expect((await passRow(h, more.passId)).status).toBe("live");
    expect(fake(h).refunds).toEqual([]);
  });

  it("matches a YES only to a question sent before it was received, with nothing else of ours between and the question delivered", async () => {
    const h = harness(database, { script });
    /** A buyer with the question sent now, and a YES received `after` minutes later. */
    const asked = async () => {
      const who = await bought(h);
      await h.text(who.phone, CANCEL);
      const [question] = await systemRun(h.ambaron.db, (tx) =>
        tx
          .select()
          .from(actions)
          .where(and(eq(actions.customerId, who.customerId), eq(actions.kind, "message.send")))
          .orderBy(sql`${actions.createdAt} desc`)
          .limit(1),
      );
      const conversationId = String(question?.payload.conversationId ?? "");
      const yes = async (after: number) => {
        const [event] = await systemRun(h.ambaron.db, (tx) =>
          tx
            .insert(events)
            .values({
              customerId: who.customerId,
              type: "message.received",
              source: "test",
              dedupeKey: `yes-${Math.random()}`,
              trust: "customer",
              payload: {},
              receivedAt: new Date(h.clock.now().getTime() + after * 60_000),
            })
            .returning({ id: events.id }),
        );
        return answerEndQuestion(h.ambaron.db, h.ambaron.outbox, {
          customerId: who.customerId,
          eventId: event?.id ?? "",
          message: { conversationId },
          yes: true,
          settings: h.ambaron.config,
          now: h.clock.now(),
        });
      };
      /** Another text of ours to the buyer, in this state, half a minute after the question. */
      const other = (status: "sent" | "unknown") =>
        systemRun(h.ambaron.db, (tx) =>
          tx.insert(actions).values({
            customerId: who.customerId,
            kind: "message.send",
            idempotencyKey: `alert-${Math.random()}`,
            payload: { conversationId, body: "A new car for you", unasked: true },
            status,
            policyReason: "for a test",
            updatedAt: new Date(h.clock.now().getTime() + 30_000),
            ...(status === "sent" ? { sentAt: new Date(h.clock.now().getTime() + 30_000) } : {}),
          }),
        );
      return { who, question, yes, other };
    };
    // Already on its way when the question went out: received before it.
    const queued = await asked();
    expect((await queued.yes(-1)).kind).toBe("not_ours");
    // An alert went out between the question and the YES.
    const alerted = await asked();
    await alerted.other("sent");
    expect((await alerted.yes(1)).kind).toBe("not_ours");
    // An alert whose outcome is not known, between them.
    const unknown = await asked();
    await unknown.other("unknown");
    expect((await unknown.yes(1)).kind).toBe("not_ours");
    // The question was reported undelivered: it cannot be answered, and is cleared.
    const lost = await asked();
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(actions)
        .set({ undeliveredAt: h.clock.now() })
        .where(eq(actions.id, lost.question?.id ?? "")),
    );
    expect((await lost.yes(1)).kind).toBe("not_ours");
    expect((await passRow(h, lost.who.passId)).endAskedReason).toBeNull();
    for (const who of [queued.who, alerted.who, unknown.who, lost.who]) {
      expect((await passRow(h, who.passId)).status).toBe("live");
    }
    // And with none of these, the same YES is the question's.
    const clean = await asked();
    expect((await clean.yes(1)).kind).toBe("answered");
    expect((await passRow(h, clean.who.passId)).endReason).toBe("refunded");
  });

  it("answers a YES from a buyer who said STOP and is past their allowance, and promises no later text", async () => {
    const h = harness(database, {
      script,
      // "hello" uses the allowance up and the cancel the grace: the YES is past both.
      settings: { TEXTS_PER_MONTH_PAID: "1", TEXTS_GRACE_PAID: "1" },
    });
    const who = await bought(h);
    await h.text(who.phone, CANCEL);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ unaskedOffAt: h.clock.now() })
        .where(eq(customers.id, who.customerId)),
    );
    const from = h.messaging.bodies(who.phone).length;
    // The allowance's notice went out with the cancel, before the question and at its instant on
    // this test's still clock: it is not a text after the question.
    h.clock.advanceMinutes(1);
    await h.text(who.phone, "yes");
    expect(since(h, who, from)).toEqual([cancelledWithRefundText(19_900, true)]);
    expect((await passRow(h, who.passId)).endReason).toBe("refunded");
  });

  it("keeps the pass open on a NO, clearing the question", async () => {
    const h = harness(database, { script });
    const who = await bought(h);
    await h.text(who.phone, BOUGHT);
    const from = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, "not yet");
    expect(since(h, who, from)).toEqual([PASS_STAYS_OPEN_TEXT]);
    expect(await passRow(h, who.passId)).toMatchObject({ status: "live", endAskedReason: null });
    // The question is answered: a YES now goes to the model.
    await h.text(who.phone, "yes");
    expect((await passRow(h, who.passId)).status).toBe("live");
  });

  it("ends the pass as purchased on a YES that the buyer bought a car, with no refund", async () => {
    const h = harness(database, { script, settings: withDealerEmail });
    const who = await bought(h);
    const { threadId } = await dealerEmail(h, who, "sent");
    await h.text(who.phone, BOUGHT);
    const from = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, "y");
    // With the free quarter's offer for the new car, since the pass's credit is still open.
    expect(since(h, who, from)).toEqual([
      await withCreditOffer(h, who, PASS_ENDED_ON_WORD_TEXT, true),
    ]);
    expect(await passRow(h, who.passId)).toMatchObject({
      status: "ended",
      endReason: "purchased",
      refundCase: null,
    });
    expect(await threadStatus(h, threadId)).toBe("closed");
    expect(fake(h).refunds).toEqual([]);
  });

  it("refunds nothing once a dealer email was sent, or ended unknown, and says so in the question", async () => {
    for (const status of ["sent", "unknown", "sending"] as const) {
      const h = harness(database, { script, settings: withDealerEmail });
      const who = await bought(h);
      await dealerEmail(h, who, status);
      const from = h.messaging.bodies(who.phone).length;
      await h.text(who.phone, CANCEL);
      await h.text(who.phone, "yes");
      expect(since(h, who, from), status).toEqual([
        endQuestionText("cancel", true, 19_900),
        await withCreditOffer(h, who, PASS_ENDED_ON_WORD_TEXT, false),
      ]);
      expect(await passRow(h, who.passId), status).toMatchObject({
        status: "ended",
        endReason: "cancelled",
        refundCase: null,
      });
      expect(fake(h).refunds, status).toEqual([]);
    }
  });

  it("decides the outcome at the YES: a dealer emailed after the question means no refund, and the answer says why", async () => {
    const h = harness(database, { script, settings: withDealerEmail });
    const who = await bought(h);
    await h.text(who.phone, CANCEL);
    await dealerEmail(h, who, "sent");
    const from = h.messaging.bodies(who.phone).length;
    await h.text(who.phone, "yes");
    expect(since(h, who, from)).toEqual([
      await withCreditOffer(h, who, PASS_ENDED_SINCE_CONTACTED_TEXT, false),
    ]);
    expect((await passRow(h, who.passId)).endReason).toBe("cancelled");
    expect(fake(h).refunds).toEqual([]);
  });

  it("does not send an email approved before the cancel, and closes its thread: the whole chain", async () => {
    const h = harness(database, { script, settings: withDealerEmail });
    const who = await bought(h);
    const { actionId, threadId } = await dealerEmail(h, who, "approved");
    await h.text(who.phone, CANCEL);
    await h.text(who.phone, "yes");
    // Approved and not claimed does not count as outreach: the cancel is refunded.
    expect((await passRow(h, who.passId)).endReason).toBe("refunded");
    expect(await threadStatus(h, threadId)).toBe("closed");
    const sent = await h.ambaron.outbox.dispatch(who.scope, actionId);
    expect(sent).toMatchObject({ status: "failed" });
    expect([DEALER_EMAIL_HELD.closed, DEALER_EMAIL_HELD.outreach]).toContain(
      "error" in sent ? sent.error : "",
    );
  });
});
