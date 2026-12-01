// `npm run passes -- <verb>` (docs/pass.md, "The owner's command"): the refunds that are the
// company's to act on, listed with why and our own customer id and nothing of the buyer's; and the
// record that a refund the bank returned was paid another way, which moves no money.

import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OWED_BECAUSE, runPasses } from "../scripts/passes-lib.js";
import type { Database } from "../src/db/client.js";
import { passes, type RefundReason, type RefundState } from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase, harness } from "./helpers.js";
import { bought, passRow } from "./pass-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

/** Runs a verb, at a terminal where the person types `typed`, or in no terminal at all. */
async function run(db: Database["db"], argv: string[], typed?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const code = await runPasses(argv, {
    db,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    terminal: {
      interactive: typed !== undefined,
      ask: async (question) => {
        asked.push(question);
        return typed ?? "";
      },
    },
  });
  return { code, out, err, asked };
}

describe("npm run passes", () => {
  it("lists only the refunds that need the owner, with why, our customer id and nothing of the buyer's", async () => {
    const h = harness(database);
    const refund = async (state: RefundState, reason: RefundReason | null) => {
      const who = await bought(h);
      await systemRun(h.ambaron.db, async (tx) => {
        await tx
          .update(passes)
          .set({
            status: "ended",
            endReason: "refunded",
            endedAt: sql`now()`,
            refundCase: "cancel_before_outreach",
            refundDecidedAt: sql`now()`,
            refundState: state,
            refundReason: reason,
            refundAmountCents: 19_900,
          })
          .where(eq(passes.id, who.passId));
      });
      return who;
    };
    expect((await run(h.ambaron.db, ["owed"])).out).toEqual(["No refund needs you."]);
    const short = await refund("needs_owner", "balance_short");
    const returned = await refund("needs_owner", "returned");
    const started = await refund("requested", null);
    const through = await refund("gone_through", null);
    const listed = await run(h.ambaron.db, ["owed"]);
    expect(listed.code).toBe(0);
    expect(listed.out).toHaveLength(2);
    expect(listed.out[0]).toContain(`pass ${short.passId}  customer ${short.customerId}  $199.00`);
    expect(listed.out[0]).toContain(OWED_BECAUSE.balance_short);
    expect(listed.out[1]).toContain(`pass ${returned.passId}`);
    expect(listed.out[1]).toContain(OWED_BECAUSE.returned);
    const all = listed.out.join("\n");
    for (const hidden of [started.passId, through.passId, short.phone, returned.phone]) {
      expect(all).not.toContain(hidden);
    }
  });

  it("records a returned refund as paid another way, in the owner's words, and nothing else", async () => {
    const h = harness(database);
    const who = await bought(h);
    const other = await bought(h);
    for (const [passId, reason] of [
      [who.passId, "returned"],
      [other.passId, "balance_short"],
    ] as const) {
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .update(passes)
          .set({
            status: "ended",
            endReason: "refunded",
            endedAt: sql`now()`,
            refundCase: "cancel_before_outreach",
            refundDecidedAt: sql`now()`,
            refundState: "needs_owner",
            refundReason: reason,
            refundAmountCents: 19_900,
          })
          .where(eq(passes.id, passId)),
      );
    }
    // A balance that is short is Stripe's to complete: it cannot be closed this way.
    const refused = await run(
      h.ambaron.db,
      ["paid-another-way", other.passId, "--by", "Cameron", "Zelle"],
      "199.00",
    );
    expect(refused.code).toBe(1);
    expect((await passRow(h, other.passId)).refundState).toBe("needs_owner");
    // Wrong or missing words are refused before anything is read.
    for (const argv of [
      ["paid-another-way", who.passId, "Zelle"],
      ["paid-another-way", "not-a-pass", "--by", "Cameron", "Zelle"],
      ["paid-another-way", who.passId, "--by", "Cameron"],
      ["refund", who.passId],
    ]) {
      expect((await run(h.ambaron.db, argv)).code, argv.join(" ")).toBe(2);
    }
    const argv = [
      "paid-another-way",
      who.passId,
      "--by",
      "Cameron",
      "sent $199 by Zelle\non 2026-12-02",
    ];
    // Only at a terminal, and only with the refund's amount typed back.
    expect((await run(h.ambaron.db, argv)).code).toBe(2);
    const wrong = await run(h.ambaron.db, argv, "100");
    expect(wrong.code).toBe(1);
    expect(wrong.asked).toEqual([
      "Type the refund's amount, $199.00, to record that you paid it another way: ",
    ]);
    expect((await passRow(h, who.passId)).refundState).toBe("needs_owner");
    const done = await run(h.ambaron.db, argv, "$199.00");
    expect(done.code).toBe(0);
    expect(await passRow(h, who.passId)).toMatchObject({
      refundState: "stopped",
      refundReason: "paid_another_way",
      paidAnotherWayBy: "Cameron",
      paidAnotherWayHow: "sent $199 by Zelle on 2026-12-02",
      paidAnotherWayAt: expect.any(Date),
    });
    expect((await run(h.ambaron.db, ["owed"])).out.join("\n")).not.toContain(who.passId);
  });
});
