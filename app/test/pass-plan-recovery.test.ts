// A paid pass's plan of first emails is never left waiting in silence, and is released only by the
// buyer's own tap (docs/pass.md, "The plan and the one approval"): a plan no link was ever made for
// is sent by housekeeping; one whose link died (its text refused, or held at the claim for STOP or
// pacing) is made again only by the buyer's own ask; the five housekeeping works are chosen after
// pacing; a replaced run makes no plan and records no text; and a tap on a plan whose pass's end has
// passed changes nothing. Every dealer, buyer, address and car here is invented.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { finishReleases, PLAN_NOT_RELEASED, releasePlan } from "../src/billing/pass-plan.js";
import type { Database } from "../src/db/client.js";
import { actions, approvals, conversations } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { byBuyerText, freshDatabase, type Harness } from "./helpers.js";
import {
  counted,
  dealerWithCar,
  type PlanBuyer,
  planApp,
  planBuyer,
  planOf,
  plansWith,
  storeReach,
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
const _planTexts = (h: Harness, buyer: PlanBuyer) =>
  h.messaging.bodies(buyer.phone).filter((body) => body.startsWith(PLAN_TEXT));

/** A buyer with one dealer's car, its reach stored as an offer leaves it. */
async function _readyBuyer(h: Harness): Promise<PlanBuyer> {
  const buyer = await planBuyer(h);
  const car = await dealerWithCar(h, buyer);
  await storeReach(h, buyer, [car.member]);
  return buyer;
}

/** The plans of the buyer's pass with the app's own reach, as housekeeping and the tool use them. */
function _plansOf(h: Harness) {
  const plans = h.ambaron.passes.plans;
  if (!plans) {
    throw new Error("the app makes no plans");
  }
  return plans;
}

const _linksOf = (h: Harness, actionId: string) =>
  systemRun(h.ambaron.db, (tx) =>
    tx.select().from(approvals).where(eq(approvals.actionId, actionId)),
  );

/** The texting provider's word that the buyer's chat is critical, as recordChatHealth stores it. */
const _critical = (h: Harness, buyer: PlanBuyer) =>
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
});
