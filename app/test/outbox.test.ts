import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  Outbox,
  type OutboxDeps,
  PLAN_LACKS_FEATURE,
  UNASKED_HELD,
} from "../src/actions/outbox.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { actions } from "../src/db/schema.js";
import type { Scope } from "../src/db/scope.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness, newPhone, paymentGrant } from "./helpers.js";
import { webCustomer } from "./watch-mail-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** What the buyer is told when a payment fails, and when one could not be confirmed. */
const PAYMENT_FAILED = "I could not pay Halo Nails. No money moved.";
const PAYMENT_UNKNOWN =
  "I tried to pay Halo Nails, but I could not confirm the payment went through. I have not tried again.";
/** Why an approved action that waited too long is not sent. */
const TOO_OLD = "it waited too long to be sent";

function statusOf(scope: Scope, id: string) {
  return async () => {
    const [row] = await scope.run((tx) => tx.select().from(actions).where(eq(actions.id, id)));
    return row?.status;
  };
}

async function errorOf(scope: Scope, id: string) {
  const [row] = await scope.run((tx) => tx.select().from(actions).where(eq(actions.id, id)));
  return row?.error;
}

/**
 * A customer with a payment recorded as approved, as after the buyer's tap, and not yet sent. No
 * payment provider is connected, so sending one always fails before any provider is
 * reached, and the buyer is told.
 */
async function withRecordedPayment(h: Harness) {
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const { action } = await scope.run((tx) =>
    h.ambaron.outbox.record(tx, {
      customerId: scope.customerId,
      kind: "payment.make",
      idempotencyKey: `test-payment-${phone}`,
      payload: { amountCents: 4500, payee: "Halo Nails", reason: "a gel manicure" },
      status: "approved",
      grant: paymentGrant(),
    }),
  );
  const allActions = () => scope.run((tx) => tx.select().from(actions).orderBy(actions.createdAt));
  return { phone, scope, action, status: statusOf(scope, action.id), allActions };
}

/**
 * A customer with a text to the buyer recorded as approved and not yet sent. A text is the one
 * action that reaches a provider, so the tests of what a provider answers use one.
 */
async function withRecordedText(h: Harness, body = "Your list is ready.") {
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId));
  const { action } = await scope.run((tx) =>
    h.ambaron.outbox.record(tx, {
      customerId: scope.customerId,
      kind: "message.send",
      idempotencyKey: `test-text-${phone}`,
      payload: { conversationId, body },
      status: "approved",
      grant: allowMessageToCustomer(),
    }),
  );
  return { phone, scope, conversationId, action, status: statusOf(scope, action.id) };
}

describe("the action record", () => {
  it("returns the first record when the same key is recorded twice", async () => {
    const h = harness(database);
    const { scope, action } = await withRecordedPayment(h);
    const again = await scope.run((tx) =>
      h.ambaron.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "payment.make",
        idempotencyKey: action.idempotencyKey,
        payload: { amountCents: 99_900, payee: "Someone Else", reason: "anything" },
        status: "approved",
        grant: paymentGrant(),
      }),
    );
    expect(again.created).toBe(false);
    expect(again.action.id).toBe(action.id);
    expect(again.action.payload).toEqual(action.payload);
  });

  it("will not record an approved action without a grant from policy", async () => {
    const h = harness(database);
    const { scope } = await withRecordedPayment(h);
    await expect(
      scope.run((tx) =>
        h.ambaron.outbox.record(tx, {
          customerId: scope.customerId,
          kind: "payment.make",
          idempotencyKey: "no-grant",
          payload: { amountCents: 4500, payee: "Halo Nails", reason: "a gel manicure" },
          status: "approved",
          // A caller that skipped policy has nothing to put here.
        } as never),
      ),
    ).rejects.toThrow(/only with a grant from policy/);
  });

  it("sends an action once, however many times it is dispatched", async () => {
    const h = harness(database);
    const { scope, action, status } = await withRecordedText(h);
    const results = await Promise.all([
      h.ambaron.outbox.dispatch(scope, action.id),
      h.ambaron.outbox.dispatch(scope, action.id),
    ]);
    const third = await h.ambaron.outbox.dispatch(scope, action.id);
    expect(results.map((result) => result.status).sort()).toEqual(["sent", "skipped"]);
    expect(third.status).toBe("skipped");
    expect(h.messaging.attempts).toBe(1);
    expect(h.messaging.sent[0]?.idempotencyKey).toBe(action.idempotencyKey);
    expect(await status()).toBe("sent");
  });

  it("tries a payment once, however many times it is dispatched, and tells the buyer once", async () => {
    const h = harness(database);
    const { scope, action, status } = await withRecordedPayment(h);
    const results = await Promise.all([
      h.ambaron.outbox.dispatch(scope, action.id),
      h.ambaron.outbox.dispatch(scope, action.id),
    ]);
    const third = await h.ambaron.outbox.dispatch(scope, action.id);
    expect(results.map((result) => result.status).sort()).toEqual(["failed", "skipped"]);
    expect(third.status).toBe("skipped");
    expect(await status()).toBe("failed");
    expect(h.messaging.bodies()).toEqual([PAYMENT_FAILED]);
  });

  it("has the action marked as being sent before the provider is reached", async () => {
    const h = harness(database);
    const { scope, action, status } = await withRecordedText(h);
    let seenWhileSending: string | undefined;
    h.messaging.whileSending = async () => {
      seenWhileSending = await status();
    };
    await h.ambaron.outbox.dispatch(scope, action.id);
    expect(seenWhileSending).toBe("sending");
    expect(await status()).toBe("sent");
  });

  it("does not try again when the outcome is unknown", async () => {
    const h = harness(database);
    const { scope, action, status } = await withRecordedText(h);
    h.messaging.mode = "unknown";
    const result = await h.ambaron.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("unknown");
    expect(await status()).toBe("unknown");

    h.messaging.mode = "ok";
    const retry = await h.ambaron.outbox.dispatch(scope, action.id);
    expect(retry.status).toBe("skipped");
    expect(h.messaging.attempts).toBe(1);
    // A text that did not go through raises no further text.
    expect(h.messaging.sent).toHaveLength(0);
  });

  it("marks a clear refusal as failed, and tells the buyer", async () => {
    const h = harness(database);
    const { scope, action, status } = await withRecordedPayment(h);
    const result = await h.ambaron.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("failed");
    expect(await status()).toBe("failed");
    // In fixed words: no payment provider is connected.
    expect(await errorOf(scope, action.id)).toBe("payments are not connected yet");
    expect(h.messaging.bodies()).toEqual([PAYMENT_FAILED]);
  });

  it("marks a text the provider refused as failed", async () => {
    const h = harness(database);
    const { scope, action, status } = await withRecordedText(h);
    h.messaging.mode = "refuse";
    const result = await h.ambaron.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("failed");
    expect(await status()).toBe("failed");
    expect(h.messaging.attempts).toBe(1);
  });

  it("treats a failure before the provider is reached as definite, not unknown", async () => {
    const h = harness(database);
    const { scope, conversationId } = await withRecordedText(h);
    // A text whose secret is missing cannot be put together, so nothing can have gone out.
    const { action } = await scope.run((tx) =>
      h.ambaron.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `missing-secret-${scope.customerId}`,
        payload: { conversationId, body: "Approve here: {{secret:approval_link}}" },
        status: "approved",
        grant: allowMessageToCustomer(),
      }),
    );
    const result = await h.ambaron.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("failed");
    expect(h.messaging.attempts).toBe(0);
  });

  it("keeps the notice on the record even when the notice itself cannot be sent", async () => {
    const h = harness(database);
    const { scope, action, allActions } = await withRecordedPayment(h);
    h.messaging.mode = "unknown";
    await h.ambaron.outbox.dispatch(scope, action.id);
    const recorded = await allActions();
    expect(recorded.map((row) => `${row.kind} ${row.status}`).sort()).toEqual([
      "message.send unknown",
      "payment.make failed",
    ]);
    // A text that did not go through raises no further text.
    expect(recorded).toHaveLength(2);
  });

  it("sends a notice that was written but never sent, when housekeeping next runs", async () => {
    const h = harness(database);
    const { phone, scope, action } = await withRecordedPayment(h);
    // Pretend the process died right after marking the payment unknown and writing the notice.
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    await scope.run(async (tx) => {
      await tx.update(actions).set({ status: "unknown" }).where(eq(actions.id, action.id));
      await h.ambaron.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `orphan-notice-${action.id}`,
        payload: { conversationId, body: "I could not confirm the payment.", notice: true },
        status: "approved",
        grant: allowMessageToCustomer(),
      });
    });
    expect(h.messaging.sent).toHaveLength(0);
    h.clock.advanceMinutes(3);
    expect(await h.ambaron.outbox.sweepApproved(2)).toBeGreaterThanOrEqual(1);
    // The sweep works across customers, so look only at what went to the buyer.
    expect(h.messaging.bodies(phone)).toEqual(["I could not confirm the payment."]);
  });

  it("will not send an action that is still waiting for approval", async () => {
    const h = harness(database);
    const { phone, scope, action, status } = await withRecordedPayment(h);
    await scope.run((tx) =>
      tx.update(actions).set({ status: "awaiting_approval" }).where(eq(actions.id, action.id)),
    );
    const result = await h.ambaron.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("skipped");
    h.clock.advanceMinutes(10);
    await h.ambaron.outbox.sweepApproved(2);
    expect(await status()).toBe("awaiting_approval");
    // The sweep works across customers, so look only at what went to the buyer.
    expect(h.messaging.bodies(phone)).toEqual([]);
  });

  it("finds an action stuck mid-send after a crash, marks it unknown and tells the buyer", async () => {
    const h = harness(database);
    const { scope, action, status } = await withRecordedPayment(h);
    // Pretend the process died right after claiming the action.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(actions)
        .set({ status: "sending", updatedAt: h.clock.now() })
        .where(eq(actions.id, action.id)),
    );
    expect(await h.ambaron.outbox.sweepStuck(10)).toBe(0);
    h.clock.advanceMinutes(11);
    expect(await h.ambaron.outbox.sweepStuck(10)).toBeGreaterThanOrEqual(1);
    expect(await status()).toBe("unknown");
    expect(h.messaging.bodies()).toContain(PAYMENT_UNKNOWN);
    // It is not tried again.
    expect((await h.ambaron.outbox.dispatch(scope, action.id)).status).toBe("skipped");
  });

  it("keeps secrets out of the stored error when a provider's error repeats what it was sent", async () => {
    const h = harness(database);
    const { scope, conversationId, action } = await withRecordedText(h);
    const link = "https://ambaron.test/a/SECRETTOKEN0123456789abcdefghijklmnopqrstu";
    const { action: text } = await scope.run((tx) =>
      h.ambaron.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `echo-${action.id}`,
        payload: {
          conversationId,
          body: "Approve here: {{secret:approval_link}}",
          sealed: { approval_link: h.ambaron.vault.seal(link) },
        },
        status: "approved",
        grant: allowMessageToCustomer(),
      }),
    );
    h.messaging.send = async (message) => {
      throw new Error(`upstream rejected the message: ${message.body}`);
    };
    const result = await h.ambaron.outbox.dispatch(scope, text.id);
    expect(result.status).toBe("unknown");
    const stored = await errorOf(scope, text.id);
    expect(stored).toContain("upstream rejected the message");
    expect(stored).not.toContain("SECRETTOKEN");
    expect(JSON.stringify(result)).not.toContain("SECRETTOKEN");
  });

  it("treats a stored action that cannot be read as a definite failure", async () => {
    const h = harness(database);
    const { scope } = await withRecordedText(h);
    const { action } = await scope.run((tx) =>
      h.ambaron.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `malformed-${scope.customerId}`,
        payload: { conversationId: "not an id", body: "" },
        status: "approved",
        grant: allowMessageToCustomer(),
      }),
    );
    const result = await h.ambaron.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("failed");
    expect(h.messaging.attempts).toBe(0);
  });

  it("does not send an approved action that has waited for hours, and tells the buyer", async () => {
    const h = harness(database);
    const { phone, scope, action, status } = await withRecordedPayment(h);
    // Recorded as approved, then nothing ran for a day.
    h.clock.advanceMinutes(25 * 60);
    expect(await h.ambaron.outbox.sweepApproved(2)).toBeGreaterThanOrEqual(1);
    expect(await status()).toBe("failed");
    expect(await errorOf(scope, action.id)).toBe(TOO_OLD);
    // The sweep works across customers, so look only at what went to the buyer.
    expect(h.messaging.bodies(phone)).toEqual([PAYMENT_FAILED]);
    // And it stays that way.
    expect((await h.ambaron.outbox.dispatch(scope, action.id)).status).toBe("skipped");
    expect(h.messaging.bodies(phone)).toEqual([PAYMENT_FAILED]);
  });

  it("does not send a text that has waited for hours", async () => {
    const h = harness(database);
    const { phone, scope, action, status } = await withRecordedText(h);
    h.clock.advanceMinutes(25 * 60);
    await h.ambaron.outbox.sweepApproved(2);
    expect(await status()).toBe("failed");
    expect(await errorOf(scope, action.id)).toBe(TOO_OLD);
    expect(h.messaging.bodies(phone)).toEqual([]);
  });

  it("still sends an approved action that has waited only a few minutes", async () => {
    const h = harness(database);
    const { phone, status } = await withRecordedText(h);
    h.clock.advanceMinutes(5);
    await h.ambaron.outbox.sweepApproved(2);
    expect(await status()).toBe("sent");
    expect(h.messaging.bodies(phone)).toEqual(["Your list is ready."]);
  });

  it("does not send an action exactly six hours old, and sends one a minute younger", async () => {
    const h = harness(database);
    const young = await withRecordedText(h);
    h.clock.advanceMinutes(6 * 60 - 1);
    expect((await h.ambaron.outbox.dispatch(young.scope, young.action.id)).status).toBe("sent");

    const old = await withRecordedText(h);
    h.clock.advanceMinutes(6 * 60);
    const result = await h.ambaron.outbox.dispatch(old.scope, old.action.id);
    expect(result).toMatchObject({ status: "failed", error: TOO_OLD });
    expect(await old.status()).toBe("failed");
  });

  it("holds an unasked text whose send began before quiet hours and was claimed after they began", async () => {
    const h = harness(database);
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    // 7:59:59 PM in New York, the buyer's clock: a second before quiet hours begin at 8 PM.
    h.clock.advanceMinutes(
      (new Date("2026-11-14T00:59:59.000Z").getTime() - h.clock.now().getTime()) / 60_000,
    );
    const { action } = await scope.run((tx) =>
      h.ambaron.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `test-unasked-${phone}`,
        payload: { conversationId, body: "A car you may like.", unasked: true },
        status: "approved",
        grant: allowMessageToCustomer(),
      }),
    );
    // The dispatch begins at 7:59:59 and the claim waits two seconds behind the buyer's lock
    // before it first reads the clock: by then quiet hours have begun. (The dispatch reads no
    // clock before the claim's lock since the dealer channel's fix of 2026-11-29.)
    const read = h.clock.now.bind(h.clock);
    vi.spyOn(h.clock, "now").mockImplementationOnce(() => {
      h.clock.advanceMinutes(2 / 60);
      return read();
    });
    const result = await h.ambaron.outbox.dispatch(scope, action.id);
    expect(result).toMatchObject({ status: "failed", error: UNASKED_HELD.quiet });
    expect(h.messaging.bodies(phone)).toEqual([]);
  });

  it("will not send an action approved hours ago, whoever asks for it to be sent", async () => {
    const h = harness(database);
    const { scope, action, status } = await withRecordedText(h);
    // Approved, then its release sat in a queue for seven hours. No housekeeping ran.
    h.clock.advanceMinutes(7 * 60);
    const result = await h.ambaron.outbox.dispatch(scope, action.id);
    expect(result.status).toBe("failed");
    expect(await status()).toBe("failed");
    expect(await errorOf(scope, action.id)).toBe(TOO_OLD);
    expect(h.messaging.attempts).toBe(0);

    // The same for a payment, and the buyer is told.
    const paid = await withRecordedPayment(h);
    h.clock.advanceMinutes(7 * 60);
    expect((await h.ambaron.outbox.dispatch(paid.scope, paid.action.id)).status).toBe("failed");
    expect(await errorOf(paid.scope, paid.action.id)).toBe(TOO_OLD);
    expect(h.messaging.bodies(paid.phone)).toEqual([PAYMENT_FAILED]);
  });

  it("keeps a link's token out of the stored error even when the provider repeats the token alone", async () => {
    const h = harness(database);
    const { scope, conversationId, action } = await withRecordedText(h);
    const token = "SECRETTOKEN0123456789abcdefghijklmnopqrstu";
    const { action: text } = await scope.run((tx) =>
      h.ambaron.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `bare-token-${action.id}`,
        payload: {
          conversationId,
          body: "Approve here: {{secret:approval_link}}",
          sealed: { approval_link: h.ambaron.vault.seal(`https://ambaron.test/a/${token}`) },
        },
        status: "approved",
        grant: allowMessageToCustomer(),
      }),
    );
    h.messaging.send = async () => {
      throw new Error(`URL token rejected: ${token}`);
    };
    await h.ambaron.outbox.dispatch(scope, text.id);
    const stored = await errorOf(scope, text.id);
    expect(stored).toContain("URL token rejected");
    expect(stored).not.toContain("SECRETTOKEN");
  });

  it("says what became of the notice when a payment did not go through", async () => {
    const h = harness(database);
    const { scope, action } = await withRecordedPayment(h);
    h.messaging.mode = "unknown";
    const result = await h.ambaron.outbox.dispatch(scope, action.id);
    expect(result).toMatchObject({ status: "failed", notice: "unknown" });
  });
});

describe("the sweeps' signs of progress", () => {
  it("tell onProgress once for each action they send or settle, and a sign that throws changes nothing", async () => {
    // A database of its own: the sweeps work across customers, and the count must be exact.
    const own = await freshDatabase();
    try {
      const h = harness(own);
      const deps = (h.ambaron.outbox as unknown as { deps: OutboxDeps }).deps;
      const onProgress = vi.fn(() => {
        throw new Error("a sign that fails");
      });
      const outbox = new Outbox({ ...deps, onProgress });

      const texts = [await withRecordedText(h, "First."), await withRecordedText(h, "Second.")];
      h.clock.advanceMinutes(3);
      expect(await outbox.sweepApproved(2)).toBe(2);
      expect(onProgress).toHaveBeenCalledTimes(2);
      for (const text of texts) {
        expect(await text.status()).toBe("sent");
      }
      expect(h.messaging.bodies()).toEqual(expect.arrayContaining(["First.", "Second."]));

      onProgress.mockClear();
      const payments = [await withRecordedPayment(h), await withRecordedPayment(h)];
      for (const { action } of payments) {
        await systemRun(h.ambaron.db, (tx) =>
          tx
            .update(actions)
            .set({ status: "sending", updatedAt: h.clock.now() })
            .where(eq(actions.id, action.id)),
        );
      }
      h.clock.advanceMinutes(11);
      expect(await outbox.sweepStuck(10)).toBe(2);
      expect(onProgress).toHaveBeenCalledTimes(2);
      for (const { status } of payments) {
        expect(await status()).toBe("unknown");
      }
      expect(h.messaging.bodies()).toContain(PAYMENT_UNKNOWN);
    } finally {
      await own.close();
    }
  });
});

describe("an email the provider refused", () => {
  it("records no text to the customer about it: only a payment raises a notice", async () => {
    const h = harness(database, {
      settings: { BUYER_MAIL: "stand-in", ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street" },
    });
    const fake = h.ambaron.fakeBuyerMail;
    if (!fake) {
      throw new Error("the stand-in should be on");
    }
    const { customerId } = await webCustomer(h.ambaron.db);
    for (const answer of ["failed", "unknown"] as const) {
      fake.answer = answer;
      const scope = customerScope(h.ambaron.db, customerId);
      const { action } = await scope.run((tx) =>
        h.ambaron.outbox.record(tx, {
          customerId,
          kind: "mail.send",
          idempotencyKey: `mail-refused-${answer}`,
          payload: { kind: "credit_reminder", lead: "x y" },
          status: "approved",
          grant: allowMessageToCustomer("an email to the customer's own address, for a test"),
        }),
      );
      expect(await h.ambaron.outbox.dispatch(scope, action.id)).toMatchObject({ status: answer });
    }
    const texts = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(and(eq(actions.customerId, customerId), eq(actions.kind, "message.send"))),
    );
    expect(texts).toEqual([]);
  });
});

describe("an unasked text only a customer who may be texted may receive", () => {
  it("is not sent once the plan no longer includes texting", async () => {
    const h = harness(database);
    const phone = newPhone();
    await h.text(phone, "hello");
    const scope = await h.scopeFor(phone);
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    const sent = h.messaging.bodies(phone).length;
    // A Free customer: the plan has no texting, as after a downgrade between record and send.
    const { action } = await scope.run((tx) =>
      h.ambaron.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: "needs-texting-1",
        payload: {
          conversationId,
          body: "A recall was listed for your vehicle.",
          unasked: true,
          needs: "texting",
        },
        status: "approved",
        grant: allowMessageToCustomer("an alert about the customer's own saved vehicle"),
      }),
    );
    expect(await h.ambaron.outbox.dispatch(scope, action.id)).toMatchObject({ status: "failed" });
    expect(await errorOf(scope, action.id)).toBe(PLAN_LACKS_FEATURE);
    expect(h.messaging.bodies(phone).length).toBe(sent);
  });
});
