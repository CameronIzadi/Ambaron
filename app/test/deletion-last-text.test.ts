// The last text of a buyer's deletion (docs/deletion.md, "The last text"): one fixed text, recorded
// once under a key made from the deletion's id, never for a buyer who said STOP, never sent again
// whatever became of it, and the one text the outbox lets through for a closing buyer.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { actions, customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { lastTextKey } from "../src/deletion/closing.js";
import { LAST_TEXT } from "../src/deletion/wording.js";
import {
  type Buyer,
  deletionApp,
  deletionRow,
  deletionsOf,
  payments,
  textedBuyer,
} from "./deletion-fixtures.js";
import { freshDatabase, type Harness, type TestDatabase } from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** The deletion's last text as stored, by its key. */
async function lastText(h: Harness, deletionId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(actions)
      .where(eq(actions.idempotencyKey, lastTextKey(deletionId))),
  );
  return row;
}

/**
 * Deletes the buyer, and answers the last text's stored state as the step left it, read just after
 * that step moved the job on and before the rows went: "none" when nothing was recorded.
 */
async function deleted(h: Harness, buyer: Buyer): Promise<string | undefined> {
  let state: string | undefined;
  const deletions = deletionsOf(h, {
    afterStep: async (step, deletionId) => {
      if (step === "last_text") {
        state = (await lastText(h, deletionId))?.status ?? "none";
      }
    },
  });
  const answer = await deletions.deleteBuyer(buyer.customerId);
  expect(answer).toMatchObject({ status: "deleted" });
  return state;
}

describe("the last text", () => {
  it("is sent once with the fixed words, and never again", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const before = h.messaging.bodies(buyer.phone).length;
    expect(await deleted(h, buyer)).toBe("sent");
    expect(h.messaging.bodies(buyer.phone).slice(before)).toEqual([LAST_TEXT]);
    expect(LAST_TEXT).toBe(
      "Your Ambaron data is deleted and your account is closed. Thanks for trying Ambaron.",
    );
    expect(await h.ambaron.deletions.deleteBuyer(buyer.customerId)).toEqual({
      status: "not_found",
    });
    h.clock.advanceMinutes(10);
    await h.ambaron.outbox.sweepApproved();
    await h.ambaron.outbox.sweepStuck();
    expect(h.messaging.bodies(buyer.phone).slice(before)).toEqual([LAST_TEXT]);
  });

  it("is not recorded for a buyer whose STOP was still waiting for its run when the door closed", async () => {
    const h = deletionApp(database, { queueMode: "manual" });
    const buyer = await textedBuyer(h);
    await h.text(buyer.phone, "STOP");
    const sent = h.messaging.sent.length;
    expect(await deleted(h, buyer)).toBe("none");
    expect(h.messaging.sent.length).toBe(sent);
  });

  it("is sent when a STOP waiting at the door was followed by a START", async () => {
    const h = deletionApp(database, { queueMode: "manual" });
    const buyer = await textedBuyer(h);
    await h.text(buyer.phone, "stop");
    await h.text(buyer.phone, "start");
    expect(await deleted(h, buyer)).toBe("sent");
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(LAST_TEXT);
  });

  it("is not recorded when the START after a STOP waiting at the door was recovered late", async () => {
    const h = deletionApp(database, { queueMode: "manual" });
    const buyer = await textedBuyer(h);
    h.clock.advanceMinutes(24 * 60);
    await h.text(buyer.phone, "stop");
    // Sent before the STOP and delivered after it: it turns nothing on (src/alerts/opt-out.ts).
    const late = await h.text(buyer.phone, "start", {
      late: { sentAt: new Date(h.clock.now().getTime() - 3 * 3_600_000) },
    });
    expect(late.status).toBe("accepted");
    const sent = h.messaging.sent.length;
    expect(await deleted(h, buyer)).toBe("none");
    expect(h.messaging.sent.length).toBe(sent);
  });

  it("records nothing for a caller that read a step the job has since left, even once the rows are gone", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const answer = await h.ambaron.deletions.deleteBuyer(buyer.customerId);
    if (answer.status !== "deleted") {
      throw new Error("expected the deletion to finish");
    }
    const sent = h.messaging.sent.length;
    // A second caller that read the job at the last text's step before the rows went.
    const stale = deletionsOf(h) as unknown as {
      lastTextStep(row: {
        id: string;
        customerId: string;
        step: "last_text";
        waitingReason: null;
      }): Promise<boolean>;
    };
    await expect(
      stale.lastTextStep({
        id: answer.deletionId,
        customerId: buyer.customerId,
        step: "last_text",
        waitingReason: null,
      }),
    ).resolves.toBe(true);
    expect(h.messaging.sent.length).toBe(sent);
    expect(await lastText(h, answer.deletionId)).toBeUndefined();
  });

  it("is not recorded for a buyer who said STOP", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ unaskedOffAt: h.clock.now() })
        .where(eq(customers.id, buyer.customerId)),
    );
    const sent = h.messaging.sent.length;
    expect(await deleted(h, buyer)).toBe("none");
    expect(h.messaging.sent.length).toBe(sent);
  });

  for (const mode of ["unknown", "refuse"] as const) {
    it(`ends the step on a ${mode === "refuse" ? "refused" : "unknown"} send and never sends it again`, async () => {
      const h = deletionApp(database);
      const buyer = await textedBuyer(h);
      h.messaging.mode = mode;
      const attempts = h.messaging.attempts;
      expect(await deleted(h, buyer)).toBe(mode === "refuse" ? "failed" : "unknown");
      expect(h.messaging.attempts).toBe(attempts + 1);
      h.messaging.mode = "ok";
      await h.ambaron.deletions.deleteBuyer(buyer.customerId);
      h.clock.advanceMinutes(10);
      await h.ambaron.outbox.sweepApproved();
      expect(h.messaging.attempts).toBe(attempts + 1);
      expect(h.messaging.bodies(buyer.phone)).not.toContain(LAST_TEXT);
    });
  }

  it("waits while another worker is sending it, and moves on once its outcome is known", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    // The text is recorded and then held mid-send by another worker.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inside: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      inside = resolve;
    });
    h.messaging.whileSending = async () => {
      inside();
      await held;
    };
    const first = h.ambaron.deletions.deleteBuyer(buyer.customerId);
    await reached;
    h.messaging.whileSending = undefined;
    // A second carrying-on while the first is sending finds it sending and waits.
    const second = await h.ambaron.deletions.deleteBuyer(buyer.customerId);
    expect(second).toMatchObject({ status: "started", waitingOn: "last_text" });
    if (second.status === "started") {
      expect((await deletionRow(h, second.deletionId))?.waitingReason).toBe("last_text_sending");
    }
    release();
    const done = await first;
    expect(done).not.toMatchObject({ waitingOn: "last_text" });
    expect(h.messaging.bodies(buyer.phone).filter((body) => body === LAST_TEXT)).toHaveLength(1);
  });

  it("is the only text of theirs that goes out once the door has closed", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    // Held at the provider step, with a text of theirs approved after the door.
    await h.ambaron.billing.providerCustomerFor(buyer.customerId);
    payments(h).failing = true;
    await h.ambaron.deletions.deleteBuyer(buyer.customerId);
    const conversationId = await buyer.scope.run((tx) =>
      ensureCustomerConversation(tx, buyer.customerId),
    );
    await systemRun(h.ambaron.db, (tx) =>
      h.ambaron.outbox.record(tx, {
        customerId: buyer.customerId,
        kind: "message.send",
        idempotencyKey: `other-${randomUUID()}`,
        payload: { conversationId, body: "Another text.", notice: true },
        status: "approved",
        grant: allowMessageToCustomer("for a test"),
      }),
    );
    const before = h.messaging.bodies(buyer.phone).length;
    payments(h).failing = false;
    await h.ambaron.deletions.deleteBuyer(buyer.customerId);
    h.clock.advanceMinutes(10);
    await h.ambaron.outbox.sweepApproved();
    expect(h.messaging.bodies(buyer.phone).slice(before)).toEqual([LAST_TEXT]);
  });
});
