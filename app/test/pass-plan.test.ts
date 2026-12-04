// The plan of first emails to dealers and its one approval (docs/pass.md, "The plan and the one
// approval"): the plan made from the reach in its order and waves, the dealers left out, a plan
// replaced, the approval text and page in code's words with the link sealed, the tap that releases
// the plan and sends nothing to a dealer, the cancel after the tap that still refunds in full, quiet
// hours, and housekeeping's plans owed. The tools are in test/pass-plan-tools.test.ts and the plan
// in the note in test/pass-plan-note.test.ts. Every dealer, buyer, address and car here is invented.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContext } from "../src/agent/context.js";
import { call } from "../src/agent/models/scripted.js";
import {
  APPROVAL_TEXT_MOST,
  fittedApprovalText,
  noDealerTextKey,
  orderForPlan,
  PLAN_NOT_RELEASED,
  releasePlan,
} from "../src/billing/pass-plan.js";
import { endLivePass, outreachBegun } from "../src/billing/pass-store.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation, lockCustomer } from "../src/db/queries.js";
import { dealerSuppressions, dealerThreads, passes } from "../src/db/schema/pass.js";
import { actions, listings, messages, runs, searches } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  approvalText,
  OUTREACH_APPROVAL_RESULT,
  OUTREACH_APPROVAL_TITLE,
  OUTREACH_APPROVE_BUTTON,
} from "../src/dealers/outreach-wording.js";
import { listedDealer } from "./dealer-list-fixtures.js";
import { byBuyerText, freshDatabase } from "./helpers.js";
import { fake, floridaBuyer, paidState, reachOfTwo } from "./pass-helpers.js";
import {
  actionOf,
  boughtWithPlan,
  counted,
  dealerWithCar,
  emailsOf,
  madeAndSent,
  type PlanBuyer,
  planApp,
  planBuyer,
  planOf,
  planRows,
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

const CANCEL = "cancel my pass";
const script = byBuyerText(
  {
    [CANCEL]: (_request, outputs) =>
      outputs.length === 0 ? [call("end_buying_pass", { reason: "cancel" })] : undefined,
  },
  (_request, outputs) =>
    outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

const app = (settings: Record<string, string> = {}) => planApp(database, script, settings);

describe("the plan's order and waves", () => {
  it("orders an agreed address first, then by price with no price last, one dealer a store, at most the most", () => {
    const candidates = [
      { dealerId: "a", store: "host:a", agreed: false, price: 30_000, at: 0 },
      { dealerId: "b", store: "host:b", agreed: true, price: 33_000, at: 1 },
      { dealerId: "c", store: "host:c", agreed: false, price: null, at: 2 },
      { dealerId: "d", store: "host:d", agreed: false, price: 21_000, at: 3 },
      { dealerId: "e", store: "host:d", agreed: false, price: 20_000, at: 4 },
      { dealerId: "f", store: "host:f", agreed: true, price: 32_000, at: 5 },
      { dealerId: "g", store: "host:g", agreed: false, price: 21_000, at: 6 },
    ];
    expect(orderForPlan(candidates, 10).map((one) => one.dealerId)).toEqual([
      "f",
      "b",
      "e",
      "g",
      "a",
      "c",
    ]);
    expect(orderForPlan(candidates, 3).map((one) => one.dealerId)).toEqual(["f", "b", "e"]);
  });

  it("names ten of twelve dealers, cheapest first, five in each wave, and records no email", async () => {
    const h = app();
    const buyer = await planBuyer(h);
    const cars: Awaited<ReturnType<typeof dealerWithCar>>[] = [];
    for (let at = 0; at < 12; at += 1) {
      cars.push(await dealerWithCar(h, buyer, { price: 30_000 - at * 500 }));
    }
    // The car with no price goes after every priced one.
    cars.push(await dealerWithCar(h, buyer, { price: null }));
    const plans = plansWith(h, async () =>
      counted(
        h,
        cars.map((car) => car.member),
      ),
    );
    const made = await plans.make(buyer.customerId, { asked: false });
    expect(made.kind).toBe("made");
    if (made.kind !== "made") {
      return;
    }
    const rows = await planRows(h, made.planId);
    // The twelve priced cars, cheapest first: the last added is the cheapest.
    const cheapest = [...cars.slice(0, 12)].reverse().slice(0, 10);
    expect(rows.map((row) => row.listingId)).toEqual(cheapest.map((car) => car.listingId));
    expect(rows.map((row) => row.wave)).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 2, 2]);
    expect(rows.every((row) => row.state === "planned")).toBe(true);
    expect(await planOf(h, made.planId)).toMatchObject({
      state: "waiting",
      searchId: buyer.searchId,
    });
    const action = await actionOf(h, made.actionId);
    expect(action).toMatchObject({ kind: "outreach.start", status: "awaiting_approval" });
    // The first email word for word, for the buyer's ZIP code, in the action's payload.
    const payload = action?.payload as { dealers: { subject: string; text: string }[] };
    expect(payload.dealers[0]?.subject).toMatch(
      /^Out-the-door price request: 2023 Honda CR-V EX-L, VIN /,
    );
    expect(payload.dealers[0]?.text).toContain("for registration in ZIP 33139?");
    // Making a plan opens no thread and records no email: outreach has not begun.
    expect(await emailsOf(h, buyer.customerId)).toEqual([]);
    const threads = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(dealerThreads).where(eq(dealerThreads.customerId, buyer.customerId)),
    );
    expect(threads).toEqual([]);
  });

  it("leaves out a dealer that said no after the reach, a car gone, sold or no longer kept, and a second dealer of one store", async () => {
    const h = app();
    const buyer = await planBuyer(h);
    const good = await dealerWithCar(h, buyer, { price: 25_000, stockNumber: "H12345" });
    const saidNo = await dealerWithCar(h, buyer, { price: 20_000 });
    const gone = await dealerWithCar(h, buyer, { price: 20_500, status: "gone" });
    const sold = await dealerWithCar(h, buyer, { price: 21_000, inventoryStatus: "sold" });
    const swept = await dealerWithCar(h, buyer, { price: 21_500 });
    await systemRun(h.ambaron.db, async (tx) => {
      await tx.insert(dealerSuppressions).values({
        scope: "dealer",
        dealerId: saidNo.dealer.id,
        reason: "opt_out",
      });
      await tx.delete(listings).where(eq(listings.id, swept.listingId));
    });
    // A second dealer of the good one's website is the same store: only one of them is asked.
    const twin = await listedDealer(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx.execute(sql`update dealers set website = ${good.dealer.website} where id = ${twin.id}`),
    );
    const twinCar = await dealerWithCar(h, buyer, {
      price: 26_000,
      dealer: { ...twin, website: good.dealer.website },
    });
    const plans = plansWith(h, async () =>
      counted(
        h,
        [good, saidNo, gone, sold, swept, twinCar].map((car) => car.member),
      ),
    );
    const made = await plans.make(buyer.customerId, { asked: false });
    if (made.kind !== "made") {
      throw new Error(made.kind);
    }
    const rows = await planRows(h, made.planId);
    expect(rows.map((row) => row.dealerId)).toEqual([good.dealer.id]);
    // With a stock number, the subject names it.
    const action = await actionOf(h, made.actionId);
    const dealersOf = (action?.payload ?? { dealers: [] }) as { dealers: { subject: string }[] };
    expect(dealersOf.dealers[0]?.subject).toBe(
      "Out-the-door price request: 2023 Honda CR-V EX-L, stock H12345",
    );
  });

  it("makes no plan and texts the 'none' text once for the pass when no dealer can be emailed", async () => {
    const h = app();
    const buyer = await planBuyer(h);
    const gone = await dealerWithCar(h, buyer, { status: "gone" });
    const plans = plansWith(h, async () => counted(h, [gone.member]));
    const first = await plans.make(buyer.customerId, { asked: false });
    expect(first).toMatchObject({ kind: "none", earlier: false });
    if (first.kind !== "none" || !first.text) {
      throw new Error("the none text");
    }
    await h.ambaron.outbox.dispatch(buyer.scope, first.text.id);
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(
      "Your Buying Pass is live, but right now I can't email any dealer that has a car matching your search. No dealer has been contacted. If you'd like to cancel for a full refund of your $199, just tell me.",
    );
    expect(await plansOfPass(h, buyer.passId)).toEqual([]);
    // Once for the pass: asked again, the same text is found and nothing more is sent.
    expect(await plans.make(buyer.customerId, { asked: false })).toMatchObject({
      kind: "none",
      earlier: true,
    });
    expect(
      h.messaging
        .bodies(buyer.phone)
        .filter((body) => body.startsWith("Your Buying Pass is live, but")),
    ).toHaveLength(1);
    // A pass a code made free: no sum.
    const free = await planBuyer(h, 0);
    const freeGone = await dealerWithCar(h, free, { status: "gone" });
    const made = await plansWith(h, async () => counted(h, [freeGone.member])).make(
      free.customerId,
      { asked: false },
    );
    if (made.kind !== "none" || !made.text) {
      throw new Error("the none text");
    }
    expect(made.text.payload.body).toBe(
      "Your Buying Pass is live, but right now I can't email any dealer that has a car matching your search. No dealer has been contacted. If you'd like to cancel, just tell me.",
    );
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .select({ key: actions.idempotencyKey })
          .from(actions)
          .where(eq(actions.id, made.text?.id ?? "")),
      ),
    ).toEqual([{ key: noDealerTextKey(free.passId) }]);
  });

  it("makes nothing when the reach fails, and nothing for a pass that ended", async () => {
    const h = app();
    const buyer = await planBuyer(h);
    const car = await dealerWithCar(h, buyer);
    expect(
      await plansWith(h, async () => ({ kind: "failed" })).make(buyer.customerId, { asked: false }),
    ).toEqual({ kind: "reach_failed" });
    const plans = plansWith(h, async () => counted(h, [car.member]));
    const made = await plans.make(buyer.customerId, { asked: false });
    if (made.kind !== "made") {
      throw new Error(made.kind);
    }
    await systemRun(h.ambaron.db, async (tx) => {
      await lockCustomer(tx, buyer.customerId);
      await endLivePass(tx, {
        passId: buyer.passId,
        customerId: buyer.customerId,
        reason: "purchased",
      });
    });
    // Not made, not sent, not released.
    expect(await plans.make(buyer.customerId, { asked: true })).toEqual({ kind: "no_pass" });
    expect(await plans.send(buyer.customerId, made.planId, { asked: true })).toEqual({
      kind: "not_waiting",
    });
    // endLivePass made the waiting plan void in its own transaction (docs/dealers.md, "Sending the
    // first emails", rule 6), so its link releases nothing.
    expect(await planOf(h, made.planId)).toMatchObject({ state: "void" });
    expect(await releasePlan(h.ambaron.db, made.actionId)).toEqual({
      status: "refused",
      reason: PLAN_NOT_RELEASED.notWaiting,
    });
    // A pass past its end whose row housekeeping has not yet ended: its plan is still waiting, and
    // is released by nothing, on the database's clock.
    const late = await planBuyer(h);
    const lateCar = await dealerWithCar(h, late);
    const lateMade = await plansWith(h, async () => counted(h, [lateCar.member])).make(
      late.customerId,
      { asked: false },
    );
    if (lateMade.kind !== "made") {
      throw new Error(lateMade.kind);
    }
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({ endsAt: sql`now() - interval '1 minute'` })
        .where(eq(passes.id, late.passId)),
    );
    expect(await releasePlan(h.ambaron.db, lateMade.actionId)).toEqual({
      status: "refused",
      reason: PLAN_NOT_RELEASED.passNotLive,
    });
    expect(await planOf(h, lateMade.planId)).toMatchObject({ state: "waiting" });
  });
});

describe("the approval text and page", () => {
  it("texts the plan for one, five and ten dealers through the real recorder, with the link sealed", async () => {
    for (const count of [1, 5, 10]) {
      const h = app();
      const buyer = await planBuyer(h);
      const cars: Awaited<ReturnType<typeof dealerWithCar>>[] = [];
      for (let at = 0; at < count; at += 1) {
        cars.push(await dealerWithCar(h, buyer, { price: 20_000 + at * 100 }));
      }
      const plans = plansWith(h, async () =>
        counted(
          h,
          cars.map((car) => car.member),
        ),
      );
      const made = await madeAndSent(h, plans, buyer);
      const body = h.messaging.bodies(buyer.phone).at(-1) ?? "";
      const token = tokenIn(body);
      expect(token, `${count}`).not.toBe("");
      expect(
        body.startsWith(
          "Here's my plan for your Buying Pass. Nothing goes to a dealer until you approve it.",
        ),
      ).toBe(true);
      expect(body).toContain("Approve here: https://ambaron.test/a/");
      expect(body).toContain("(the link works for 24 hours)");
      expect(body).toContain(
        "until the first email goes out you can cancel for a full refund of your $199.",
      );
      expect(body.length).toBeLessThan(APPROVAL_TEXT_MOST);
      if (count === 1) {
        expect(body).toContain("I'll email this dealer about the car it has:");
        expect(body).toContain("This is the email, word for word:");
        expect(body).toContain("follow up once if the dealer doesn't answer");
      } else if (count === 5) {
        expect(body).toContain("I'll email these 5 dealers, each about the car it has:\n1. ");
        expect(body).not.toContain("as well:");
      } else {
        expect(body).toContain("I'll email these 5 dealers first, each about the car it has:\n1. ");
        expect(body).toContain(
          "If fewer than 2 of them send a full written price within 3 business days, I'll email these 5 as well:\n6. ",
        );
      }
      // The link is in no stored message, in no stored action and in nothing the model is given.
      const stored = await systemRun(h.ambaron.db, (tx) =>
        tx
          .select({ body: messages.body })
          .from(messages)
          .where(eq(messages.customerId, buyer.customerId)),
      );
      expect(stored.some((row) => row.body.includes(token))).toBe(false);
      expect(stored.some((row) => row.body.includes("{{secret:approval_link}}"))).toBe(true);
      expect(JSON.stringify(made.text.payload)).not.toContain(token);
      const conversationId = await buyer.scope.run((tx) =>
        ensureCustomerConversation(tx, buyer.customerId),
      );
      const built = await buildContext(buyer.scope, {
        trust: "customer",
        clock: h.clock,
        conversationId,
        pass: { onSale: true, settings: h.ambaron.config },
      });
      expect(JSON.stringify(built)).not.toContain(token);
    }
  });

  it("lists the dealers past what one text holds as a count, and the page lists every one", () => {
    const dealers = Array.from({ length: 50 }, (_, at) => ({
      name: `${"Very Long Dealership Name ".repeat(3)}${at}`,
      car: `2023 Honda CR-V EX-L ${"with a long trim name ".repeat(4)}`,
      wave: (at < 25 ? 1 : 2) as 1 | 2,
    }));
    const input = {
      dealers,
      email: { subject: "Out-the-door price request", text: "Hello,\n\nA request." },
      amountPaidCents: 19_900,
      settings: {
        PASS_SECOND_WAVE_MIN_QUOTES: 2,
        PASS_SECOND_WAVE_AFTER_BUSINESS_DAYS: 3,
        DEALER_FOLLOW_UPS_MAX: 1,
        PASS_APPROVAL_HOURS: 24,
      },
    };
    expect(approvalText(input).length).toBeGreaterThan(APPROVAL_TEXT_MOST);
    const fitted = fittedApprovalText(input);
    expect(fitted.length).toBeLessThanOrEqual(APPROVAL_TEXT_MOST);
    expect(fitted).toMatch(/and \d+ more, listed on the page/);
    expect(fitted).toContain("I'll email these 25 dealers first");
  });

  it("shows the page from the stored action, with no script, and the tap releases the plan and sends nothing to a dealer", async () => {
    const h = app();
    const buyer = await planBuyer(h);
    const one = await dealerWithCar(h, buyer, { price: 20_000 });
    const two = await dealerWithCar(h, buyer, { price: 21_000 });
    const made = await madeAndSent(
      h,
      plansWith(h, async () => counted(h, [one.member, two.member])),
      buyer,
    );
    const token = tokenIn(h.messaging.bodies(buyer.phone).at(-1));
    const page = await (await h.ambaron.http.request(`/a/${token}`)).text();
    expect(page).toContain(OUTREACH_APPROVAL_TITLE);
    expect(page).toContain(`1. ${one.dealer.name}: 2023 Honda CR-V EX-L`);
    expect(page).toContain(`2. ${two.dealer.name}: 2023 Honda CR-V EX-L`);
    // The email as a letter: its subject in the bar, its text under it, word for word.
    expect(page).toContain(
      '<span class="kt-approve__label">Subject</span> <span class="kt-approve__subject">Out-the-door price request: 2023 Honda CR-V EX-L, VIN ',
    );
    expect(page).toMatch(/<pre class="kt-approve__text">[^<]*AI assistant/);
    expect(page).toContain(OUTREACH_APPROVE_BUTTON);
    expect(page).toContain(
      "After you approve, I email dealers during their business hours, follow up once with a dealer who doesn&#39;t answer, and reply to dealers&#39; routine emails without asking you again.",
    );
    expect(page).not.toContain("<script");
    const tapped = await tap(h, token);
    expect(tapped.status).toBe(200);
    expect(await tapped.text()).toContain(
      OUTREACH_APPROVAL_RESULT.approved.replaceAll("'", "&#39;"),
    );
    expect(await planOf(h, made.planId)).toMatchObject({ state: "released" });
    expect(await actionOf(h, made.actionId)).toMatchObject({ status: "sent" });
    expect(await emailsOf(h, buyer.customerId)).toEqual([]);
    expect(h.ambaron.fakeDealerEmail?.sent ?? []).toEqual([]);
    // A used link.
    const again = await tap(h, token);
    expect(again.status).toBe(409);
    expect(await again.text()).toContain(OUTREACH_APPROVAL_RESULT.used);
    // The release is idempotent: asked again, it answers released and changes nothing.
    expect(await releasePlan(h.ambaron.db, made.actionId)).toEqual({ status: "released" });
  });

  it("refuses an expired link, a changed plan's link and a replaced plan's link, releasing nothing", async () => {
    const h = app();
    const buyer = await planBuyer(h);
    const car = await dealerWithCar(h, buyer);
    const plans = plansWith(h, async () => counted(h, [car.member]));
    // Expired.
    const first = await madeAndSent(h, plans, buyer);
    const expired = tokenIn(h.messaging.bodies(buyer.phone).at(-1));
    h.clock.advanceMinutes(24 * 60 + 1);
    const late = await tap(h, expired);
    expect(late.status).toBe(409);
    expect(await late.text()).toContain(OUTREACH_APPROVAL_RESULT.expired.replaceAll("'", "&#39;"));
    expect(await planOf(h, first.planId)).toMatchObject({ state: "waiting" });
    // Replaced: a new plan takes the waiting one's place, and the old link releases nothing.
    const second = await madeAndSent(h, plans, buyer);
    const oldLink = tokenIn(h.messaging.bodies(buyer.phone).at(-1));
    const third = await madeAndSent(h, plans, buyer);
    expect(await planOf(h, second.planId)).toMatchObject({ state: "replaced" });
    expect((await planRows(h, second.planId)).map((row) => [row.state, row.reason])).toEqual([
      ["not_asked", "plan_replaced"],
    ]);
    expect(await actionOf(h, second.actionId)).toMatchObject({ status: "cancelled" });
    const replaced = await tap(h, oldLink);
    expect(replaced.status).toBe(409);
    expect(await replaced.text()).toContain(OUTREACH_APPROVAL_RESULT.noLongerValid);
    expect(await releasePlan(h.ambaron.db, second.actionId)).toEqual({
      status: "refused",
      reason: PLAN_NOT_RELEASED.notWaiting,
    });
    // Changed: the stored action no longer matches what its link showed.
    const changing = tokenIn(h.messaging.bodies(buyer.phone).at(-1));
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(actions)
        .set({ payload: sql`jsonb_set(${actions.payload}, '{dealers,0,subject}', '"Changed"')` })
        .where(eq(actions.id, third.actionId)),
    );
    const changed = await tap(h, changing);
    expect(changed.status).toBe(409);
    expect(await changed.text()).toContain(OUTREACH_APPROVAL_RESULT.noLongerValid);
    expect(await planOf(h, third.planId)).toMatchObject({ state: "waiting" });
  });
});

describe("after a payment", () => {
  it("texts the live text and then the plan, and a cancel after the tap still refunds in full: no email was ever recorded", async () => {
    const h = app();
    const who = await boughtWithPlan(h);
    const texts = h.messaging.bodies(who.phone);
    expect(texts.at(-2)).toMatch(/^Your Buying Pass is live until /);
    expect(texts.at(-1)?.startsWith("Here's my plan for your Buying Pass.")).toBe(true);
    const [plan] = await plansOfPass(h, who.passId);
    expect(plan?.state).toBe("waiting");
    expect((await tap(h, tokenIn(texts.at(-1)))).status).toBe(200);
    expect((await plansOfPass(h, who.passId))[0]?.state).toBe("released");
    expect(await emailsOf(h, who.customerId)).toEqual([]);
    expect(
      await systemRun(h.ambaron.db, (tx) => outreachBegun(tx, who.customerId, who.passId)),
    ).toBe(false);
    await h.text(who.phone, CANCEL);
    expect(h.messaging.bodies(who.phone).at(-1)).toBe(
      "I can cancel your Buying Pass and refund your $199 in full, because no dealer has been contacted yet. Reply YES to cancel it.",
    );
    h.clock.advanceMinutes(1);
    await h.text(who.phone, "YES");
    const [pass] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(passes).where(eq(passes.id, who.passId)),
    );
    expect(pass).toMatchObject({
      status: "ended",
      endReason: "refunded",
      refundCase: "cancel_before_outreach",
    });
    expect(await emailsOf(h, who.customerId)).toEqual([]);
  });

  it("sends the live text and the plan at once after a delivery at 23:00 on the buyer's clock", async () => {
    const h = app();
    // 10:00 in Miami to 23:00.
    h.clock.advanceMinutes(13 * 60);
    const who = await boughtWithPlan(h);
    const texts = h.messaging.bodies(who.phone);
    expect(texts.at(-2)).toMatch(/^Your Buying Pass is live until /);
    expect(texts.at(-1)?.startsWith("Here's my plan for your Buying Pass.")).toBe(true);
  });

  it("holds both until the morning when housekeeping's reconcile finds the payment at 03:00", async () => {
    const h = app();
    // 10:00 in Miami to 02:00 the next night: the offer is made then.
    h.clock.advanceMinutes(16 * 60);
    const buyer = await floridaBuyer(h);
    const [run] = await buyer.scope.run((tx) => tx.select({ id: runs.id }).from(runs).limit(1));
    const conversationId = await buyer.scope.run((tx) =>
      ensureCustomerConversation(tx, buyer.customerId),
    );
    const offered = await h.ambaron.passes.offer({
      customerId: buyer.customerId,
      textKey: `offer-${randomUUID()}`,
      runId: run?.id ?? "",
      conversationId,
      reach: await reachOfTwo(h),
    });
    if (!("action" in offered)) {
      throw new Error("the pass was not offered");
    }
    await h.ambaron.outbox.dispatch(buyer.scope, offered.action.id);
    const checkout = fake(h).passCheckouts.at(-1);
    fake(h).passPresent.set(
      checkout?.sessionId ?? "",
      paidState({ providerPaymentId: "pi_night" }),
    );
    // Its delivery was lost: housekeeping asks a day and an hour after the offer, at 03:00.
    h.clock.advanceMinutes(25 * 60);
    const before = h.messaging.bodies(buyer.phone).length;
    await h.ambaron.passes.reconcile();
    const [pass] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(passes).where(eq(passes.customerId, buyer.customerId)),
    );
    expect(pass?.status).toBe("live");
    // Neither the live text nor the plan goes at night.
    expect(h.messaging.bodies(buyer.phone).slice(before)).toEqual([]);
    expect(await plansOfPass(h, pass?.id ?? "")).toEqual([]);
    // The morning, 09:30, past the quiet hours' end at 09:00: the cars of the search, and the reach
    // stored with the ask, as an offer leaves it.
    h.clock.advanceMinutes(6 * 60 + 30);
    const [search] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: searches.id })
        .from(searches)
        .where(eq(searches.customerId, buyer.customerId)),
    );
    const place = { customerId: buyer.customerId, searchId: search?.id ?? "" };
    const car = await dealerWithCar(h, place);
    await storeReach(h, place, [car.member]);
    // The pass went live more than five minutes ago on the database's clock.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(passes)
        .set({ startsAt: sql`now() - interval '10 minutes'` })
        .where(eq(passes.id, pass?.id ?? "")),
    );
    await h.ambaron.housekeeping();
    // The live text first, by the sweep of approved texts; the plan waits for it.
    expect(h.messaging.bodies(buyer.phone).slice(before)).toEqual([
      expect.stringMatching(/^Your Buying Pass is live until /),
    ]);
    await h.ambaron.housekeeping();
    const after = h.messaging.bodies(buyer.phone).slice(before);
    expect(after).toHaveLength(2);
    expect(after[1]?.startsWith("Here's my plan for your Buying Pass.")).toBe(true);
  });
});

describe("housekeeping's plans owed", () => {
  it("makes at most five a pass, never in quiet hours, never for a buyer who said STOP, and never twice for a pass", async () => {
    const h = app();
    const buyers: PlanBuyer[] = [];
    for (let at = 0; at < 7; at += 1) {
      const buyer = await planBuyer(h);
      const car = await dealerWithCar(h, buyer);
      await storeReach(h, buyer, [car.member]);
      buyers.push(buyer);
    }
    // The seventh said STOP.
    const stopped = buyers[6] as PlanBuyer;
    await h.text(stopped.phone, "stop");
    const plansFor = async () => {
      const made = [];
      for (const buyer of buyers) {
        made.push((await plansOfPass(h, buyer.passId)).length);
      }
      return made;
    };
    // 10:00 to 22:00: quiet hours, nothing.
    h.clock.advanceMinutes(12 * 60);
    expect(await h.ambaron.passes.planOwed()).toBe(0);
    // 22:00 to 09:30 the next day, past the quiet hours' end at 09:00.
    h.clock.advanceMinutes(11 * 60 + 30);
    expect(await h.ambaron.passes.planOwed()).toBe(5);
    expect(await h.ambaron.passes.planOwed()).toBe(1);
    expect(await h.ambaron.passes.planOwed()).toBe(0);
    expect(await plansFor()).toEqual([1, 1, 1, 1, 1, 1, 0]);
    for (const buyer of buyers.slice(0, 6)) {
      expect(
        h.messaging.bodies(buyer.phone).filter((body) => body.startsWith("Here's my plan")),
      ).toHaveLength(1);
    }
  });
});
