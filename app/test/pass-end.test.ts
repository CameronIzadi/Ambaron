// How a Buying Pass ends (docs/pass.md, rule 7): at its time, by the database's own
// clock, whatever its row says; housekeeping's bookkeeping of it; the dealer threads every end
// closes; and a pass that ran out before housekeeping came round, which neither blocks a new pass
// nor is reported as live.

import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PASS_TIMER_HELD, UNASKED_HELD } from "../src/actions/outbox.js";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { passOutreach } from "../src/billing/pass-outreach.js";
import { passNoticesOwed, readBuyerPass } from "../src/billing/pass-store.js";
import { KEPT_FOR_CATCH_UP } from "../src/billing/pass-timers.js";
import {
  HELD_NOTICES_OPENING,
  PASS_ENDED_TEXT,
  passEndingText,
} from "../src/billing/pass-wording.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { dealerThreads, passes } from "../src/db/schema/pass.js";
import {
  actions,
  conversations,
  customers,
  type ProviderHealth,
  searches,
  timers,
} from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { openThread } from "../src/dealers/threads.js";
import { pacingNow } from "../src/timers/pacing.js";
import { byBuyerText, freshDatabase, type Harness, harness, newPhone } from "./helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const ASK = "please contact dealers for me";

const passScript = byBuyerText(
  {
    [ASK]: (_request, outputs) =>
      outputs.length === 0 ? [call("start_buying_pass", {})] : undefined,
  },
  (_request, outputs) =>
    outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

/** A buyer who has been greeted, with a saved search in Florida. */
async function buyer(h: Harness): Promise<{ phone: string; customerId: string; scope: Scope }> {
  const phone = newPhone();
  await h.text(phone, "hello");
  const scope = await h.scopeFor(phone);
  await systemRun(h.ambaron.db, (tx) =>
    tx.insert(searches).values({
      customerId: scope.customerId,
      status: "active",
      makes: ["Honda"],
      models: ["CR-V"],
      postalCode: "33101",
    }),
  );
  return { phone, customerId: scope.customerId, scope };
}

/**
 * A live pass of the buyer's, stored as the provider's paid answer would leave it, ending
 * `endsIn` (a Postgres interval, such as '-1 minute' or '30 days') from the database's now().
 */
async function livePass(h: Harness, customerId: string, endsIn: string): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(passes)
      .values({
        customerId,
        provider: "stand-in",
        providerSessionId: `cs_${customerId.slice(0, 8)}_${Math.random().toString(36).slice(2)}`,
        // One payment is one pass's (the unique index `passes_payment`).
        providerPaymentId: `pi_${Math.random().toString(36).slice(2)}`,
        offeredAt: new Date(),
        status: "live",
        boughtAt: sql`now() - interval '90 days'`,
        startsAt: sql`now() - interval '90 days'`,
        endsAt: sql`now() + ${endsIn}::interval`,
        amountPaidCents: 19_900,
      })
      .returning({ id: passes.id }),
  );
  if (!row) {
    throw new Error("no pass was stored");
  }
  return row.id;
}

async function passRow(h: Harness, passId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passes).where(eq(passes.id, passId)),
  );
  if (!row) {
    throw new Error("no such pass");
  }
  return row;
}

async function thread(h: Harness, customerId: string, dealer: string) {
  return systemRun(h.ambaron.db, (tx) =>
    openThread(tx, {
      customerId,
      counterparty: "dealer",
      theirAddress: `sales@${dealer}.example`,
      domain: "deals.ambaron.test",
    }),
  );
}

async function threadStatus(h: Harness, threadId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ status: dealerThreads.status, closedAt: dealerThreads.closedAt })
      .from(dealerThreads)
      .where(eq(dealerThreads.id, threadId)),
  );
  return row;
}

describe("a pass at its end", () => {
  it("gives no outreach from the moment the database's clock reaches its end, before housekeeping marks it", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, scope } = await buyer(h);
    const passId = await livePass(h, customerId, "-1 second");
    const outreach = passOutreach(h.ambaron.config);
    expect(await scope.run((tx) => outreach.mayContact(tx, customerId))).toBe(false);
    // The row still says live: the bookkeeping has not run.
    expect((await passRow(h, passId)).status).toBe("live");
    // And a pass with a day left still gives it.
    const other = await buyer(h);
    await livePass(h, other.customerId, "1 day");
    expect(await other.scope.run((tx) => outreach.mayContact(tx, other.customerId))).toBe(true);
  });

  it("is ended by housekeeping with the reason expired, and every open dealer thread of the buyer's is closed and no one else's", async () => {
    const h = harness(database, { script: passScript });
    const { customerId } = await buyer(h);
    const other = await buyer(h);
    const passId = await livePass(h, customerId, "-1 minute");
    const keptId = await livePass(h, other.customerId, "10 days");
    const open = await thread(h, customerId, "north");
    const second = await thread(h, customerId, "south");
    const theirs = await thread(h, other.customerId, "east");
    expect((await h.ambaron.housekeeping()).passEnds).toBe(1);
    const ended = await passRow(h, passId);
    expect(ended).toMatchObject({ status: "ended", endReason: "expired", refundCase: null });
    expect(ended.endedAt).toBeInstanceOf(Date);
    for (const id of [open.id, second.id]) {
      const row = await threadStatus(h, id);
      expect(row?.status).toBe("closed");
      expect(row?.closedAt).toBeInstanceOf(Date);
    }
    expect((await threadStatus(h, theirs.id))?.status).toBe("open");
    expect((await passRow(h, keptId)).status).toBe("live");
    // Once ended, a second housekeeping changes nothing.
    expect((await h.ambaron.housekeeping()).passEnds).toBe(0);
    expect(await systemRun(h.ambaron.db, (tx) => readBuyerPass(tx, customerId))).toEqual({
      kind: "ended",
    });
  });

  it("does not block a new pass: a buyer whose pass ran out a minute ago, before housekeeping has run, is offered a new one", async () => {
    // Whatever the reach: this is about the run-out pass, not how many dealers can be emailed.
    const h = harness(database, { script: passScript, settings: { PASS_REACH_MIN: "0" } });
    const { phone, customerId } = await buyer(h);
    const passId = await livePass(h, customerId, "-1 minute");
    await h.text(phone, ASK);
    expect((await passRow(h, passId)).endReason).toBe("expired");
    const offered = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: passes.id })
        .from(passes)
        .where(and(eq(passes.customerId, customerId), eq(passes.status, "offered"))),
    );
    expect(offered).toHaveLength(1);
    expect(h.ambaron.fakePayments?.passCheckouts).toHaveLength(1);
  });

  it("leaves the rest of housekeeping to run when one of the pass's steps fails, and logs one fixed line", async () => {
    const h = harness(database, { script: passScript });
    const { customerId } = await buyer(h);
    const passId = await livePass(h, customerId, "5 days");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ended = vi
      .spyOn(h.ambaron.passes, "endExpired")
      .mockRejectedValueOnce(new Error("the database is away, with a buyer's words in it"));
    try {
      const done = await h.ambaron.housekeeping();
      expect(done.passEnds).toBe(0);
      // The timer pass still ran, and planned the notice.
      expect(done.timers.planned).toBe(1);
      expect(error.mock.calls.map((call) => String(call[0]))).toContain(
        "pass: ending the passes that have run out failed, and the next housekeeping runs it again (Error)",
      );
    } finally {
      ended.mockRestore();
      error.mockRestore();
    }
    expect((await passRow(h, passId)).status).toBe("live");
  });

  it("is still reported as live to a buyer whose pass has time left, and no new one is made", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId } = await buyer(h);
    const passId = await livePass(h, customerId, "1 hour");
    await h.text(phone, ASK);
    expect((await passRow(h, passId)).status).toBe("live");
    expect(h.ambaron.fakePayments?.passCheckouts).toHaveLength(0);
  });
});

describe("the texts about a pass's end", () => {
  const settings = { PASS_PRICE_DOLLARS: 199, PASS_DAYS: 90 };

  async function endsAt(h: Harness, passId: string): Promise<Date> {
    const row = await passRow(h, passId);
    if (!row.endsAt) {
      throw new Error("the pass has no end");
    }
    return row.endsAt;
  }

  it("sends the notice once, PASS_ENDING_NOTICE_DAYS before the end, in fixed words with the day on the buyer's clock", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId } = await buyer(h);
    const passId = await livePass(h, customerId, "5 days");
    const before = h.messaging.bodies(phone).length;
    await h.ambaron.housekeeping();
    const notice = passEndingText(await endsAt(h, passId), "America/New_York", settings);
    expect(notice).toMatch(/^Your Buying Pass ends on [A-Z][a-z]+ \d{1,2}\. I'll keep working/);
    expect(h.messaging.bodies(phone).slice(before)).toEqual([notice]);
    await h.ambaron.housekeeping();
    h.clock.advanceMinutes(24 * 60);
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(phone).slice(before)).toEqual([notice]);
  });

  it("sends no notice to a pass more than the notice's days from its end, or within a day of it", async () => {
    const h = harness(database, { script: passScript });
    const far = await buyer(h);
    await livePass(h, far.customerId, "8 days");
    const near = await buyer(h);
    await livePass(h, near.customerId, "20 hours");
    const counts = [h.messaging.bodies(far.phone).length, h.messaging.bodies(near.phone).length];
    await h.ambaron.housekeeping();
    expect([h.messaging.bodies(far.phone).length, h.messaging.bodies(near.phone).length]).toEqual(
      counts,
    );
  });

  it("sends no notice to a buyer who turned unasked texts off, keeps it, and tells it once at their next text", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId } = await buyer(h);
    const passId = await livePass(h, customerId, "5 days");
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(customers).set({ unaskedOffAt: h.clock.now() }).where(eq(customers.id, customerId)),
    );
    const before = h.messaging.bodies(phone).length;
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(phone).length).toBe(before);
    await h.text(phone, "anything new?");
    const notice = passEndingText(await endsAt(h, passId), "America/New_York", settings);
    expect(h.messaging.bodies(phone).slice(before)).toEqual([
      `${HELD_NOTICES_OPENING}\n${notice}`,
      "hi",
    ]);
    await h.text(phone, "ok");
    expect(h.messaging.bodies(phone).slice(before)).toEqual([
      `${HELD_NOTICES_OPENING}\n${notice}`,
      "hi",
      "hi",
    ]);
  });

  it("keeps the text that a pass has ended for a buyer who said STOP, and tells it at their next text", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId } = await buyer(h);
    await livePass(h, customerId, "-1 minute");
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(customers).set({ unaskedOffAt: h.clock.now() }).where(eq(customers.id, customerId)),
    );
    const before = h.messaging.bodies(phone).length;
    await h.ambaron.housekeeping();
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(phone).length).toBe(before);
    await h.text(phone, "hello again");
    expect(h.messaging.bodies(phone).slice(before)).toEqual([
      `${HELD_NOTICES_OPENING}\n${PASS_ENDED_TEXT}`,
      "hi",
    ]);
  });

  it("keeps a notice the provider refused because the buyer opted out there, never sends it again by itself, and tells it once at their next text", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId } = await buyer(h);
    const passId = await livePass(h, customerId, "5 days");
    // The provider holds an opt-out for the number that Ambaron's own switch does not know of.
    h.messaging.optOutAtProvider(phone);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const before = h.messaging.bodies(phone).length;
    const notice = passEndingText(await endsAt(h, passId), "America/New_York", settings);
    const refused = () =>
      h.messaging.refusedAsOptedOut
        .filter((entry) => entry.message.to === phone)
        .map((entry) => entry.message.body);
    await h.ambaron.housekeeping();
    expect(refused()).toEqual([notice]);
    // No timer is planned again for it, however many days of its window are left.
    for (const hours of [1, 24, 48]) {
      h.clock.advanceMinutes(hours * 60);
      await h.ambaron.housekeeping();
    }
    expect(refused()).toEqual([notice]);
    expect(h.messaging.bodies(phone).length).toBe(before);
    // The buyer's next text lifts the provider's block: the catch-up tells it, before the model.
    await h.text(phone, "anything new?");
    expect(h.messaging.bodies(phone).slice(before)).toEqual([
      `${HELD_NOTICES_OPENING}\n${notice}`,
      "hi",
    ]);
    await h.text(phone, "ok");
    expect(h.messaging.bodies(phone).slice(before)).toEqual([
      `${HELD_NOTICES_OPENING}\n${notice}`,
      "hi",
      "hi",
    ]);
    expect(refused()).toEqual([notice]);
  });

  it("holds the notice through the buyer's quiet hours and sends it once they are over", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId } = await buyer(h);
    const passId = await livePass(h, customerId, "5 days");
    // 03:00 in New York, where the buyer's clock is.
    h.clock.advanceMinutes(17 * 60);
    const before = h.messaging.bodies(phone).length;
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(phone).length).toBe(before);
    h.clock.advanceMinutes(6 * 60);
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(phone).slice(before)).toEqual([
      passEndingText(await endsAt(h, passId), "America/New_York", settings),
    ]);
  });

  it("drops a notice whose pass has ended or is within a day of its end by the time it is handled, and never sends it late", async () => {
    const h = harness(database, { script: passScript });
    const ended = await buyer(h);
    const endedPass = await livePass(h, ended.customerId, "5 days");
    const late = await buyer(h);
    const latePass = await livePass(h, late.customerId, "5 days");
    await h.ambaron.timerSweep.plan();
    await systemRun(h.ambaron.db, async (tx) => {
      await tx
        .update(passes)
        .set({ status: "ended", endReason: "purchased", endedAt: sql`now()` })
        .where(eq(passes.id, endedPass));
      // Held back until twelve hours before the end: the timer is about that same end.
      const [moved] = await tx
        .update(passes)
        .set({ endsAt: sql`now() + interval '12 hours'` })
        .where(eq(passes.id, latePass))
        .returning({ endsAt: passes.endsAt });
      await tx
        .update(timers)
        .set({ subjectAt: moved?.endsAt })
        .where(and(eq(timers.kind, "pass_ending"), eq(timers.customerId, late.customerId)));
    });
    const before = [h.messaging.bodies(ended.phone), h.messaging.bodies(late.phone)];
    await h.ambaron.timerSweep.raise();
    const outcomes = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ customerId: timers.customerId, outcome: timers.outcome })
        .from(timers)
        .where(eq(timers.kind, "pass_ending")),
    );
    expect(outcomes).toEqual(
      expect.arrayContaining([
        { customerId: ended.customerId, outcome: "skipped: the pass is not live" },
        { customerId: late.customerId, outcome: "skipped: too late: the pass ends within a day" },
      ]),
    );
    expect([h.messaging.bodies(ended.phone), h.messaging.bodies(late.phone)]).toEqual(before);
    // And neither is planned again.
    expect(await h.ambaron.timerSweep.plan()).toBe(0);
  });

  it("carries its pass, its kind and its last moment, and is not sent once the pass has ended or that moment has passed when its turn comes", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId, scope } = await buyer(h);
    const passId = await livePass(h, customerId, "5 days");
    await h.ambaron.housekeeping();
    const [sent] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ payload: actions.payload })
        .from(actions)
        .where(and(eq(actions.customerId, customerId), sql`${actions.payload} ? 'passTimer'`)),
    );
    expect(sent?.payload.passTimer).toEqual({
      passId,
      kind: "pass_ending",
      until: new Date((await endsAt(h, passId)).getTime() - 24 * 3_600_000).toISOString(),
    });
    // A notice recorded and not yet sent, held at its claim: its pass has ended since.
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    const waiting = (until: string, kind: "pass_ending" | "pass_ended") =>
      systemRun(h.ambaron.db, async (tx) => {
        const { action } = await h.ambaron.outbox.record(tx, {
          customerId,
          kind: "message.send",
          idempotencyKey: `timer-text-${Math.random()}`,
          payload: {
            conversationId,
            body: "a pass's timer text",
            notice: true,
            unasked: true,
            passTimer: { passId, kind, until },
          },
          status: "approved",
          grant: allowMessageToCustomer("a test"),
        });
        return action.id;
      });
    const soon = new Date(Date.now() + 86_400_000).toISOString();
    const gone = await waiting(soon, "pass_ending");
    const late = await waiting(new Date(Date.now() - 60_000).toISOString(), "pass_ended");
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({ status: "ended", endReason: "purchased", endedAt: sql`now()` })
        .where(eq(passes.id, passId)),
    );
    const before = h.messaging.bodies(phone).length;
    for (const id of [gone, late]) {
      expect(await h.ambaron.outbox.dispatch(scope, id)).toEqual({
        status: "failed",
        error: PASS_TIMER_HELD,
      });
    }
    // The end text of a pass that has ended, inside its window, goes.
    const due = await waiting(soon, "pass_ended");
    expect((await h.ambaron.outbox.dispatch(scope, due)).status).toBe("sent");
    expect(h.messaging.bodies(phone).slice(before)).toEqual(["a pass's timer text"]);
  });

  describe("and pacing by the texting provider's word, as newsWaitsOnPacing says", () => {
    /** The provider's word on the buyer's chat as stored, and a stretch of pacing from `since`. */
    const setHealth = (
      h: Harness,
      customerId: string,
      status: ProviderHealth,
      since: Date | null,
    ) =>
      systemRun(h.ambaron.db, (tx) =>
        tx
          .update(conversations)
          .set({ providerHealth: status, providerHealthAt: h.clock.now(), pacedSince: since })
          .where(eq(conversations.customerId, customerId)),
      );

    /** An alert of the buyer's, sent at this moment: the ladder counts it. */
    const alertSent = (h: Harness, customerId: string, at: Date) =>
      systemRun(h.ambaron.db, async (tx) => {
        const conversationId = await ensureCustomerConversation(tx, customerId);
        await tx.insert(actions).values({
          customerId,
          kind: "message.send",
          idempotencyKey: `alert-${Math.random()}`,
          payload: { conversationId, body: "An alert.", notice: true, unasked: true },
          status: "sent",
          sentAt: at,
          createdAt: at,
          policyReason: allowMessageToCustomer().reason,
        });
      });

    const ladder = (h: Harness, customerId: string) =>
      systemRun(h.ambaron.db, (tx) =>
        pacingNow(tx, { customerId, timezone: "America/New_York", now: h.clock.now() }),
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

    it("sends both texts on a healthy or an at-risk status in the middle of a stretch, and the ladder counts them", async () => {
      for (const status of ["healthy", "at_risk"] as const) {
        for (const kind of ["pass_ending", "pass_ended"] as const) {
          const h = harness(database, { script: passScript });
          const { phone, customerId } = await buyer(h);
          const passId = await livePass(
            h,
            customerId,
            kind === "pass_ending" ? "5 days" : "-1 minute",
          );
          // A stretch that began after the buyer's text, with one alert since: the ladder says wait.
          h.clock.advanceMinutes(10);
          const began = h.clock.now();
          h.clock.advanceMinutes(10);
          await alertSent(h, customerId, new Date(began.getTime() + 60_000));
          await setHealth(h, customerId, status, began);
          expect((await ladder(h, customerId)).state, `${status} ${kind}`).toBe("wait");
          const before = h.messaging.bodies(phone).length;
          await h.ambaron.housekeeping();
          const text =
            kind === "pass_ending"
              ? passEndingText(await endsAt(h, passId), "America/New_York", settings)
              : PASS_ENDED_TEXT;
          expect(h.messaging.bodies(phone).slice(before), `${status} ${kind}`).toEqual([text]);
          expect(await outcomeOf(h, customerId, kind), `${status} ${kind}`).toEqual(["sent"]);
          // Counted by the ladder among the buyer's unasked texts: two since the stretch began.
          expect((await ladder(h, customerId)).state, `${status} ${kind} after`).toBe("question");
        }
      }
    });

    it("keeps both texts on a stored critical or opted_out status, sends neither, plans neither again, and tells each once at the buyer's next text", async () => {
      for (const status of ["critical", "opted_out"] as const) {
        for (const kind of ["pass_ending", "pass_ended"] as const) {
          const h = harness(database, { script: passScript });
          const { phone, customerId } = await buyer(h);
          const passId = await livePass(
            h,
            customerId,
            kind === "pass_ending" ? "5 days" : "-1 minute",
          );
          h.clock.advanceMinutes(10);
          await setHealth(h, customerId, status, null);
          const before = h.messaging.bodies(phone).length;
          await h.ambaron.housekeeping();
          expect(await outcomeOf(h, customerId, kind), `${status} ${kind}`).toEqual([
            KEPT_FOR_CATCH_UP,
          ]);
          // Nothing recorded for it, and no timer planned again, however long the window stays open.
          for (const hours of [24, 48]) {
            h.clock.advanceMinutes(hours * 60);
            await h.ambaron.housekeeping();
          }
          expect(await outcomeOf(h, customerId, kind), `${status} ${kind}`).toEqual([
            KEPT_FOR_CATCH_UP,
          ]);
          expect(h.messaging.bodies(phone).length, `${status} ${kind}`).toBe(before);
          const text =
            kind === "pass_ending"
              ? passEndingText(await endsAt(h, passId), "America/New_York", settings)
              : PASS_ENDED_TEXT;
          // The buyer's text: the catch-up answers it first, whatever the status, and once.
          await h.text(phone, "anything new?");
          await h.text(phone, "ok");
          expect(h.messaging.bodies(phone).slice(before), `${status} ${kind}`).toEqual([
            `${HELD_NOTICES_OPENING}\n${text}`,
            "hi",
            "hi",
          ]);
        }
      }
    });

    it("keeps a text the outbox held at its claim for a status that turned critical, and does not plan it again", async () => {
      const h = harness(database, { script: passScript });
      const { phone, customerId } = await buyer(h);
      const passId = await livePass(h, customerId, "5 days");
      h.clock.advanceMinutes(10);
      // Healthy when it is recorded; critical by the time the outbox claims it.
      const dispatch = h.ambaron.outbox.dispatch.bind(h.ambaron.outbox);
      vi.spyOn(h.ambaron.outbox, "dispatch").mockImplementationOnce(async (scope, id) => {
        await setHealth(h, customerId, "critical", null);
        return dispatch(scope, id);
      });
      const before = h.messaging.bodies(phone).length;
      await h.ambaron.housekeeping();
      expect(await outcomeOf(h, customerId, "pass_ending")).toEqual([KEPT_FOR_CATCH_UP]);
      const [held] = await systemRun(h.ambaron.db, (tx) =>
        tx
          .select({ status: actions.status, error: actions.error })
          .from(actions)
          .where(and(eq(actions.customerId, customerId), sql`${actions.payload} ? 'passTimer'`)),
      );
      expect(held).toEqual({ status: "failed", error: UNASKED_HELD.paced });
      h.clock.advanceMinutes(24 * 60);
      await h.ambaron.housekeeping();
      expect(await outcomeOf(h, customerId, "pass_ending")).toEqual([KEPT_FOR_CATCH_UP]);
      expect(h.messaging.bodies(phone).length).toBe(before);
      await h.text(phone, "anything new?");
      expect(h.messaging.bodies(phone).slice(before)).toEqual([
        `${HELD_NOTICES_OPENING}\n${passEndingText(await endsAt(h, passId), "America/New_York", settings)}`,
        "hi",
      ]);
    });
  });

  it("chooses the passes still owed a text before it limits them, so ones already planned crowd out none", async () => {
    const h = harness(database, { script: passScript });
    const first = await buyer(h);
    const firstPass = await livePass(h, first.customerId, "4 days");
    const second = await buyer(h);
    const secondPass = await livePass(h, second.customerId, "5 days");
    const owed = (limit: number) =>
      systemRun(h.ambaron.db, (tx) =>
        passNoticesOwed(tx, {
          noticeDays: 7,
          lastHours: 24,
          limit,
          tryAgain: ["skipped: quiet hours"],
        }),
      );
    expect((await owed(1)).map((row) => row.passId)).toEqual([firstPass]);
    // Planned for the first: the one place left goes to the second.
    await h.ambaron.timerSweep.plan();
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .delete(timers)
        .where(and(eq(timers.customerId, second.customerId), eq(timers.kind, "pass_ending"))),
    );
    expect((await owed(1)).map((row) => row.passId)).toEqual([secondPass]);
    // A timer held back by the limits on texting leaves its pass owed again.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(timers)
        .set({ outcome: "skipped: quiet hours" })
        .where(and(eq(timers.customerId, first.customerId), eq(timers.kind, "pass_ending"))),
    );
    expect((await owed(2)).map((row) => row.passId)).toEqual([firstPass, secondPass]);
  });

  it("tells the buyer once that a pass has ended at its time, and only for that end", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId } = await buyer(h);
    await livePass(h, customerId, "-1 minute");
    const before = h.messaging.bodies(phone).length;
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(phone).slice(before)).toEqual([PASS_ENDED_TEXT]);
    expect(PASS_ENDED_TEXT).toBe(
      "Your Buying Pass has ended, so I've stopped writing to dealers for you. Your searches and alerts carry on as before.",
    );
    await h.ambaron.housekeeping();
    h.clock.advanceMinutes(24 * 60);
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(phone).slice(before)).toEqual([PASS_ENDED_TEXT]);
    // A pass that ended for any other reason gets no such text: what ended it said so.
    const other = await buyer(h);
    const otherPass = await livePass(h, other.customerId, "10 days");
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({ status: "ended", endReason: "purchased", endedAt: sql`now()` })
        .where(eq(passes.id, otherPass)),
    );
    const otherBefore = h.messaging.bodies(other.phone).length;
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(other.phone).length).toBe(otherBefore);
  });
});
