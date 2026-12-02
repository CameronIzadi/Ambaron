// A paid pass's plan of first emails is never left waiting in silence, and is released only by the
// buyer's own tap (docs/pass.md, "The plan and the one approval"): a plan no link was ever made for
// is sent by housekeeping; one whose link died (its text refused, or held at the claim for STOP or
// pacing) is made again only by the buyer's own ask; the five housekeeping works are chosen after
// pacing; a replaced run makes no plan and records no text; and a tap on a plan whose pass's end has
// passed changes nothing. Every dealer, buyer, address and car here is invented.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVAL_TEXT_HELD } from "../src/actions/outbox.js";
import { call } from "../src/agent/models/scripted.js";
import { finishReleases, PLAN_NOT_RELEASED, releasePlan } from "../src/billing/pass-plan.js";
import type { Database } from "../src/db/client.js";
import { passes } from "../src/db/schema/pass.js";
import { actions, approvals, conversations } from "../src/db/schema.js";
import { ClaimLost, systemRun } from "../src/db/scope.js";
import { OUTREACH_APPROVAL_RESULT } from "../src/dealers/outreach-wording.js";
import { byBuyerText, freshDatabase, type Harness } from "./helpers.js";
import {
  actionOf,
  counted,
  dealerWithCar,
  type PlanBuyer,
  planApp,
  planBuyer,
  planOf,
  plansOfPass,
  plansWith,
  storeReach,
  tap,
  tokenIn,
} from "./plan-fixtures.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
  vi.restoreAllMocks();
});

const SEND_PLAN = "send me the dealer emails to approve";
const script = byBuyerText(
  {
    [SEND_PLAN]: (_request, outputs) =>
      outputs.length === 0 ? [call("send_dealer_plan", {})] : undefined,
  },
  (_request, outputs) =>
    outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

const app = (settings: Record<string, string> = {}) => planApp(database, script, settings);

const PLAN_TEXT = "Here's my plan for your Buying Pass.";
const planTexts = (h: Harness, buyer: PlanBuyer) =>
  h.messaging.bodies(buyer.phone).filter((body) => body.startsWith(PLAN_TEXT));

/** A buyer with one dealer's car, its reach stored as an offer leaves it. */
async function readyBuyer(h: Harness): Promise<PlanBuyer> {
  const buyer = await planBuyer(h);
  const car = await dealerWithCar(h, buyer);
  await storeReach(h, buyer, [car.member]);
  return buyer;
}

/** The plans of the buyer's pass with the app's own reach, as housekeeping and the tool use them. */
function plansOf(h: Harness) {
  const plans = h.ambaron.passes.plans;
  if (!plans) {
    throw new Error("the app makes no plans");
  }
  return plans;
}

const linksOf = (h: Harness, actionId: string) =>
  systemRun(h.ambaron.db, (tx) =>
    tx.select().from(approvals).where(eq(approvals.actionId, actionId)),
  );

/** The texting provider's word that the buyer's chat is critical, as recordChatHealth stores it. */
const critical = (h: Harness, buyer: PlanBuyer) =>
  systemRun(h.ambaron.db, (tx) =>
    tx
      .update(conversations)
      .set({ providerHealth: "critical", providerHealthAt: h.clock.now() })
      .where(eq(conversations.customerId, buyer.customerId)),
  );

describe("releasing a plan", () => {
  it("releases nothing without a used link of its own, a crash's finish included", async () => {
    const h = app();
    const buyer = await planBuyer(h);
    const car = await dealerWithCar(h, buyer);
    const made = await plansWith(h, async () => counted(h, [car.member])).make(buyer.customerId, {
      asked: false,
    });
    if (made.kind !== "made") {
      throw new Error(made.kind);
    }
    expect(await releasePlan(h.ambaron.db, made.actionId)).toEqual({
      status: "refused",
      reason: PLAN_NOT_RELEASED.notTapped,
    });
    // An action taken for sent with no tap (only the owner can move it so): housekeeping's finish
    // of a crash's release releases nothing either.
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(actions).set({ status: "sent" }).where(eq(actions.id, made.actionId)),
    );
    expect(await finishReleases(h.ambaron.db)).toBe(0);
    expect(await planOf(h, made.planId)).toMatchObject({ state: "waiting" });
    // With the buyer's tap on record, the finish releases it.
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(approvals).values({
        customerId: buyer.customerId,
        actionId: made.actionId,
        tokenHash: `tap-${randomUUID()}`,
        actionDigest: "digest",
        summary: { title: "t", lines: [] },
        expiresAt: new Date(h.clock.now().getTime() + 3_600_000),
        usedAt: h.clock.now(),
      }),
    );
    expect(await finishReleases(h.ambaron.db)).toBe(1);
    expect(await planOf(h, made.planId)).toMatchObject({ state: "released" });
  });

  it("is not approved by a tap once the pass's end has passed, though its row still says live", async () => {
    const h = app();
    const buyer = await readyBuyer(h);
    expect(await h.ambaron.passes.planOwed()).toBe(1);
    const [plan] = await plansOfPass(h, buyer.passId);
    const token = tokenIn(planTexts(h, buyer).at(-1));
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({
          startsAt: sql`now() - interval '90 days'`,
          endsAt: sql`now() - interval '1 minute'`,
        })
        .where(eq(passes.id, buyer.passId)),
    );
    const tapped = await tap(h, token);
    expect(tapped.status).toBe(409);
    const page = await tapped.text();
    expect(page).toContain(OUTREACH_APPROVAL_RESULT.noLongerValid);
    expect(page).not.toContain(OUTREACH_APPROVAL_RESULT.approved.replaceAll("'", "&#39;"));
    // Nothing changed: the link unused, the action waiting, the plan waiting.
    expect((await linksOf(h, plan?.actionId ?? "")).map((link) => link.usedAt)).toEqual([null]);
    expect(await actionOf(h, plan?.actionId ?? "")).toMatchObject({
      status: "awaiting_approval",
    });
    expect(await planOf(h, plan?.id ?? "")).toMatchObject({ state: "waiting" });
  });
});

describe("housekeeping's plans owed", () => {
  it("sends a waiting plan no link was ever made for, once, and makes no second plan", async () => {
    const h = app();
    const buyer = await readyBuyer(h);
    // A crash between making the plan and sending it: the plan waits, with no link.
    const made = await plansOf(h).make(buyer.customerId, { asked: false });
    if (made.kind !== "made") {
      throw new Error(made.kind);
    }
    expect(await linksOf(h, made.actionId)).toEqual([]);
    expect(await h.ambaron.passes.planOwed()).toBe(1);
    expect(planTexts(h, buyer)).toHaveLength(1);
    expect((await plansOfPass(h, buyer.passId)).map((plan) => [plan.id, plan.state])).toEqual([
      [made.planId, "waiting"],
    ]);
    expect(await linksOf(h, made.actionId)).toHaveLength(1);
    // Its link was made: nothing more is owed.
    expect(await h.ambaron.passes.planOwed()).toBe(0);
    expect(planTexts(h, buyer)).toHaveLength(1);
  });

  it("chooses its five after pacing, so five older passes it holds never keep a sixth waiting", async () => {
    const h = app();
    const buyers: PlanBuyer[] = [];
    for (let at = 0; at < 6; at += 1) {
      buyers.push(await readyBuyer(h));
    }
    for (const buyer of buyers.slice(0, 5)) {
      await critical(h, buyer);
    }
    expect(await h.ambaron.passes.planOwed()).toBe(1);
    const made = [];
    for (const buyer of buyers) {
      made.push((await plansOfPass(h, buyer.passId)).length);
    }
    expect(made).toEqual([0, 0, 0, 0, 0, 1]);
  });

  it("makes nothing for a plan whose approval text the provider refused, and the buyer's ask makes a fresh one", async () => {
    const h = app();
    const buyer = await readyBuyer(h);
    h.messaging.mode = "refuse";
    expect(await h.ambaron.passes.planOwed()).toBe(1);
    h.messaging.mode = "ok";
    const [dead] = await plansOfPass(h, buyer.passId);
    // The refused text ended its link and withdrew the plan's action: the plan is dead.
    expect(dead?.state).toBe("waiting");
    expect(await actionOf(h, dead?.actionId ?? "")).toMatchObject({ status: "cancelled" });
    expect(planTexts(h, buyer)).toEqual([]);
    // Housekeeping does not send it again by itself, nor make another.
    expect(await h.ambaron.passes.planOwed()).toBe(0);
    expect(await plansOfPass(h, buyer.passId)).toHaveLength(1);
    expect(planTexts(h, buyer)).toEqual([]);
    // The buyer's own ask makes and sends a fresh plan, which the tap releases.
    await h.text(buyer.phone, SEND_PLAN);
    const plans = await plansOfPass(h, buyer.passId);
    expect(plans.map((plan) => plan.state)).toEqual(["replaced", "waiting"]);
    expect(planTexts(h, buyer)).toHaveLength(1);
    expect((await tap(h, tokenIn(planTexts(h, buyer).at(-1)))).status).toBe(200);
    expect(await planOf(h, plans[1]?.id ?? "")).toMatchObject({ state: "released" });
  });
});

describe("the approval text code sends by itself", () => {
  /** A plan made and its approval text recorded by itself, not yet sent. */
  async function recordedByItself(h: Harness, buyer: PlanBuyer) {
    const plans = plansOf(h);
    const made = await plans.make(buyer.customerId, { asked: false });
    if (made.kind !== "made") {
      throw new Error(made.kind);
    }
    const sent = await plans.send(buyer.customerId, made.planId, { asked: false });
    if (sent.kind !== "recorded") {
      throw new Error(sent.kind);
    }
    return { ...made, textId: sent.text.id };
  }

  for (const why of ["stop", "pacing"] as const) {
    it(`is held at the claim for ${why} after it was recorded, its link with it, and the buyer's ask brings a fresh one`, async () => {
      const h = app();
      const buyer = await readyBuyer(h);
      const recorded = await recordedByItself(h, buyer);
      if (why === "stop") {
        await h.text(buyer.phone, "stop");
      } else {
        await critical(h, buyer);
      }
      expect(await h.ambaron.outbox.dispatch(buyer.scope, recorded.textId)).toEqual({
        status: "failed",
        error: why === "stop" ? APPROVAL_TEXT_HELD.off : APPROVAL_TEXT_HELD.paced,
      });
      expect(planTexts(h, buyer)).toEqual([]);
      // Its plan is dead: the link ended, the action withdrawn.
      const [link] = await linksOf(h, recorded.actionId);
      expect(link?.expiresAt.getTime()).toBeLessThanOrEqual(h.clock.now().getTime());
      expect(await actionOf(h, recorded.actionId)).toMatchObject({ status: "cancelled" });
      // The buyer's own ask is not held: it answers their own text.
      await h.text(buyer.phone, SEND_PLAN);
      expect(planTexts(h, buyer)).toHaveLength(1);
    });
  }

  it("is not held for quiet hours: it answers the payment", async () => {
    const h = app();
    const buyer = await readyBuyer(h);
    // Recorded at 21:50 on the buyer's clock, and claimed at 22:10, in their quiet hours.
    h.clock.advanceMinutes(11 * 60 + 50);
    const recorded = await recordedByItself(h, buyer);
    h.clock.advanceMinutes(20);
    expect(await h.ambaron.outbox.dispatch(buyer.scope, recorded.textId)).toMatchObject({
      status: "sent",
    });
    expect(planTexts(h, buyer)).toHaveLength(1);
  });
});

describe("a run that was replaced", () => {
  it("makes no plan and records no text: the claim is renewed inside each write", async () => {
    const h = app();
    const buyer = await readyBuyer(h);
    const plans = plansOf(h);
    // A claim no run holds any more: another worker took the event over.
    const lost = { eventId: randomUUID(), attempt: 1, now: () => h.clock.now() };
    await expect(plans.make(buyer.customerId, { asked: true, claim: lost })).rejects.toBeInstanceOf(
      ClaimLost,
    );
    expect(await plansOfPass(h, buyer.passId)).toEqual([]);
    const made = await plans.make(buyer.customerId, { asked: true });
    if (made.kind !== "made") {
      throw new Error(made.kind);
    }
    await expect(
      plans.send(buyer.customerId, made.planId, { asked: true, claim: lost }),
    ).rejects.toBeInstanceOf(ClaimLost);
    expect(await linksOf(h, made.actionId)).toEqual([]);
    const texts = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(
          and(
            eq(actions.customerId, buyer.customerId),
            sql`${actions.payload} -> 'approval' ->> 'actionId' = ${made.actionId}`,
          ),
        ),
    );
    expect(texts).toEqual([]);
  });
});
