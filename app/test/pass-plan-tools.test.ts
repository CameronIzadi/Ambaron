import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import {
  PLAN_APPROVED_ALREADY,
  PLAN_NO_LIVE_PASS,
  SHOW_QUOTES_NONE,
  SHOW_QUOTES_NOT_A_THREAD,
} from "../src/billing/pass-tools.js";
import type { Database } from "../src/db/client.js";
import { searches } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { byBuyerText, freshDatabase, newPhone } from "./helpers.js";
import {
  boughtWithPlan,
  dealerWithCar,
  planApp,
  planBuyer,
  plansOfPass,
  quotedThread,
  storeReach,
  tap,
  tokenIn,
} from "./plan-fixtures.js";
import { lastOutput } from "./search-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
  vi.restoreAllMocks();
});

const SEND_PLAN = "send me the dealer emails to approve";
const QUOTES = "what did they quote?";
const CANCEL = "cancel my pass";
const ONE_QUOTE = "show me that one quote";
let namedThread = "";
const script = byBuyerText(
  {
    [SEND_PLAN]: (_request, outputs) =>
      outputs.length === 0 ? [call("send_dealer_plan", {})] : undefined,
    [QUOTES]: (_request, outputs) => (outputs.length === 0 ? [call("show_quotes", {})] : undefined),
    [ONE_QUOTE]: (_request, outputs) =>
      outputs.length === 0 ? [call("show_quotes", { thread: namedThread })] : undefined,
    [CANCEL]: (_request, outputs) =>
      outputs.length === 0 ? [call("end_buying_pass", { reason: "cancel" })] : undefined,
  },
  (_request, outputs) =>
    outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

const app = (settings: Record<string, string> = {}) => planApp(database, script, settings);

describe("send_dealer_plan", () => {
  it("sends no plan by itself to a buyer who said STOP, and the tool sends it when they ask", async () => {
    const h = app();
    const who = await boughtWithPlan(h, async (buyer) => {
      await h.text(buyer.phone, "stop");
    });
    expect(h.messaging.bodies(who.phone).some((body) => body.startsWith("Here's my plan"))).toBe(
      false,
    );
    // The plan is made, and waits with no link for the buyer's own ask.
    const [plan] = await plansOfPass(h, who.passId);
    expect(plan?.state).toBe("waiting");
    await h.text(who.phone, SEND_PLAN);
    expect(
      h.messaging.bodies(who.phone).at(-1)?.startsWith("Here's my plan for your Buying Pass."),
    ).toBe(true);
  });

  it("refuses with no live pass, and once the plan is approved", async () => {
    const h = app();
    const phone = newPhone();
    await h.text(phone, "hello");
    await h.text(phone, SEND_PLAN);
    expect(lastOutput(h)).toEqual(PLAN_NO_LIVE_PASS);
    const who = await boughtWithPlan(h);
    await tap(h, tokenIn(h.messaging.bodies(who.phone).at(-1)));
    await h.text(who.phone, SEND_PLAN);
    expect(lastOutput(h)).toEqual(PLAN_APPROVED_ALREADY);
  });

  it("sends a waiting plan again with a fresh link, voiding the old, and makes it again once it is a day old", async () => {
    const h = app();
    const who = await boughtWithPlan(h);
    const [first] = await plansOfPass(h, who.passId);
    const oldLink = tokenIn(h.messaging.bodies(who.phone).at(-1));
    await h.text(who.phone, SEND_PLAN);
    const freshLink = tokenIn(h.messaging.bodies(who.phone).at(-1));
    expect(freshLink).not.toBe(oldLink);
    // The same plan, sent again: the old link releases nothing, the fresh one would.
    expect((await plansOfPass(h, who.passId)).map((plan) => plan.id)).toEqual([first?.id]);
    expect((await tap(h, oldLink)).status).toBe(409);
    expect((await plansOfPass(h, who.passId))[0]?.state).toBe("waiting");
    // A day on, the plan is made again from what is true now.
    h.clock.advanceMinutes(25 * 60);
    const [search] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: searches.id }).from(searches).where(eq(searches.customerId, who.customerId)),
    );
    await storeReach(
      h,
      { customerId: who.customerId, searchId: search?.id ?? "" },
      who.cars.map((car) => car.member),
    );
    await h.text(who.phone, SEND_PLAN);
    const plans = await plansOfPass(h, who.passId);
    expect(plans.map((plan) => plan.state)).toEqual(["replaced", "waiting"]);
    expect((await tap(h, tokenIn(h.messaging.bodies(who.phone).at(-1)))).status).toBe(200);
    expect((await plansOfPass(h, who.passId)).map((plan) => plan.state)).toEqual([
      "replaced",
      "released",
    ]);
  });

  it("makes the plan when none is made yet, and is offered to a buyer's own run alone", async () => {
    const h = app();
    const buyer = await planBuyer(h);
    const car = await dealerWithCar(h, buyer);
    await storeReach(h, buyer, [car.member]);
    await h.text(buyer.phone, SEND_PLAN);
    expect(await plansOfPass(h, buyer.passId)).toHaveLength(1);
    expect(h.messaging.bodies(buyer.phone).at(-1)).toContain(
      "I'll email this dealer about the car it has:",
    );
    const { toolsFor } = await import("../src/agent/tools.js");
    for (const trust of ["third_party", "system", "alert", "dealer"] as const) {
      const names = toolsFor(trust).map((tool) => tool.name);
      expect(names, trust).not.toContain("send_dealer_plan");
      expect(names, trust).not.toContain("show_quotes");
    }
  });
});

describe("show_quotes", () => {
  it("texts one quote's card, every current quote side by side, and refuses with none or another buyer's thread", async () => {
    const h = app();
    const buyer = await planBuyer(h);
    await h.text(buyer.phone, QUOTES);
    expect(lastOutput(h)).toEqual(SHOW_QUOTES_NONE);
    const one = await quotedThread(database, h, buyer);
    await h.text(buyer.phone, QUOTES);
    const card = h.messaging.bodies(buyer.phone).at(-1) ?? "";
    expect(card.split("\n")[0]).toBe(one.dealer.name);
    expect(card).toContain("Out the door: $32,181");
    const two = await quotedThread(database, h, buyer);
    await h.text(buyer.phone, QUOTES);
    const both = h.messaging.bodies(buyer.phone).at(-1) ?? "";
    expect(both).toContain(one.dealer.name);
    expect(both).toContain(two.dealer.name);
    // Each car is named, so two quotes are shown as what they are.
    expect(both.match(/2023 Honda CR-V EX-L/g) ?? []).toHaveLength(2);
    // One thread named.
    namedThread = two.threadId;
    await h.text(buyer.phone, ONE_QUOTE);
    expect((h.messaging.bodies(buyer.phone).at(-1) ?? "").split("\n")[0]).toBe(two.dealer.name);
    // Another buyer's thread is not one of this buyer's.
    const other = await planBuyer(h);
    const theirs = await quotedThread(database, h, other);
    namedThread = theirs.threadId;
    const sentBefore = h.messaging.bodies(buyer.phone).length;
    await h.text(buyer.phone, ONE_QUOTE);
    expect(lastOutput(h)).toEqual(SHOW_QUOTES_NOT_A_THREAD);
    expect(h.messaging.bodies(buyer.phone).slice(sentBefore)).toEqual(["hi"].slice(0, 0));
  });

  it("answers a buyer who said STOP, since the quotes answer their own text", async () => {
    const h = app();
    const buyer = await planBuyer(h);
    await quotedThread(database, h, buyer);
    await h.text(buyer.phone, "stop");
    await h.text(buyer.phone, QUOTES);
    expect(h.messaging.bodies(buyer.phone).at(-1)).toContain("Out the door: $32,181");
  });
});
