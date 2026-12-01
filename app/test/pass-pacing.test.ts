// The design that holds the Buying Pass's unasked texts and dealers' news to pacing in one place
// (docs/pass.md, rule 14; docs/dealers.md, "A dealer's run", rule 14): every text of the pass the
// buyer did not ask for asks newsWaitsOnPacing (src/dealers/news.ts), and nothing of the pass
// decides pacing by itself. Here that one function is made to answer "wait" on a chat with no
// stored status and no stretch, for buyers who have not said STOP, outside quiet hours: the live
// text, both timer texts and a notice about money are each kept for the catch-up, so changing that
// function's one line changes them all. What the function itself answers is tested once, with
// news (test/dealers-run-store.test.ts), and not here.

import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MONEY_NOTICE_PACED } from "../src/actions/outbox.js";
import { call } from "../src/agent/models/scripted.js";
import { openRefund, REFUND_READ_AFTER_MINUTES } from "../src/billing/pass-refund-store.js";
import { endLivePass } from "../src/billing/pass-store.js";
import { KEPT_FOR_CATCH_UP } from "../src/billing/pass-timers.js";
import type { Database } from "../src/db/client.js";
import { lockCustomer } from "../src/db/queries.js";
import { passes, passNotices } from "../src/db/schema/pass.js";
import { actions, timers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { byBuyerText, freshDatabase, type Harness, harness } from "./helpers.js";
import { bought } from "./pass-helpers.js";

/** Whether the one function is made to say wait, and how often it was asked. */
const pacing = vi.hoisted(() => ({ holds: false, asked: 0 }));

vi.mock("../src/dealers/news.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/dealers/news.js")>();
  return {
    ...real,
    newsWaitsOnPacing: async (...args: Parameters<typeof real.newsWaitsOnPacing>) => {
      pacing.asked += 1;
      return pacing.holds || real.newsWaitsOnPacing(...args);
    },
  };
});

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
  pacing.holds = false;
  pacing.asked = 0;
});
afterEach(async () => {
  await database.close();
});

const script = byBuyerText({}, (_request, outputs) =>
  outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

/** The pass's notices as stored, with the error of each one's own text when it has one. */
const noticesOf = (h: Harness, passId: string) =>
  systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ kind: passNotices.kind, error: actions.error })
      .from(passNotices)
      .leftJoin(actions, eq(actions.id, passNotices.actionId))
      .where(eq(passNotices.passId, passId)),
  );

const outcomeOf = async (h: Harness, customerId: string, kind: "pass_ending" | "pass_ended") =>
  (
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ outcome: timers.outcome })
        .from(timers)
        .where(and(eq(timers.customerId, customerId), eq(timers.kind, kind))),
    )
  ).map((row) => row.outcome);

describe("the pass's texts the buyer did not ask for, and pacing", () => {
  it("are each kept for the catch-up when newsWaitsOnPacing says wait, whatever the chat's status: nothing of the pass decides pacing by itself", async () => {
    const h = harness(database, { script });
    pacing.holds = true;
    let from = 0;
    const who = await bought(h, {}, async (buyer) => {
      from = h.messaging.bodies(buyer.phone).length;
    });
    // The live text: asked of the function, kept, never recorded.
    expect(pacing.asked).toBe(1);
    expect(await noticesOf(h, who.passId)).toEqual([{ kind: "pass_live", error: null }]);

    // The notice before the end: asked of the function, kept by its handler, not planned again.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({ endsAt: sql`now() + interval '5 days'` })
        .where(eq(passes.id, who.passId)),
    );
    await h.ambaron.housekeeping();
    expect(await outcomeOf(h, who.customerId, "pass_ending")).toEqual([KEPT_FOR_CATCH_UP]);

    // A notice about money: the claim asks the function, and keeps it as for STOP.
    await systemRun(h.ambaron.db, async (tx) => {
      await lockCustomer(tx, who.customerId);
      await endLivePass(tx, {
        passId: who.passId,
        customerId: who.customerId,
        reason: "refunded",
        refundCase: "cancel_before_outreach",
      });
      await openRefund(tx, { passId: who.passId, customerId: who.customerId, now: h.clock.now() });
    });
    await h.ambaron.passes.workOwed(who.customerId);
    h.clock.advanceMinutes(REFUND_READ_AFTER_MINUTES);
    await h.ambaron.housekeeping();
    expect(await noticesOf(h, who.passId)).toEqual(
      expect.arrayContaining([
        { kind: "pass_live", error: null },
        { kind: "pass_ending", error: null },
        { kind: "refund_gone_through", error: MONEY_NOTICE_PACED },
      ]),
    );

    // The text after an end at its time, for another buyer: kept by its handler too.
    const other = await bought(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({ startsAt: sql`now() - interval '2 days'`, endsAt: sql`now() - interval '1 minute'` })
        .where(eq(passes.id, other.passId)),
    );
    await h.ambaron.housekeeping();
    expect(await outcomeOf(h, other.customerId, "pass_ended")).toEqual([KEPT_FOR_CATCH_UP]);
    expect(await noticesOf(h, other.passId)).toEqual(
      expect.arrayContaining([
        { kind: "pass_live", error: null },
        { kind: "pass_ended", error: null },
      ]),
    );

    // Not one of them reached the buyer: only the offer, the answer to their own ask, went.
    expect(h.messaging.bodies(who.phone).slice(from)).toHaveLength(1);
  });
});
