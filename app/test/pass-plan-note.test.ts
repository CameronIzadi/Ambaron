// The plan of first emails in the note a buyer's own run is given (docs/pass.md, "What the model
// is told"): where it stands in each state, its dealers with no thread yet, read in the buyer's own
// scope, with no figure. Every dealer, buyer, address and car here is invented.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { passForModel } from "../src/billing/pass-note.js";
import type { Database } from "../src/db/client.js";
import { customerScope } from "../src/db/scope.js";
import { freshDatabase, type Harness, replyOnce } from "./helpers.js";
import {
  counted,
  dealerWithCar,
  type PlanBuyer,
  planApp,
  planBuyer,
  plansWith,
  tap,
  tokenIn,
} from "./plan-fixtures.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const app = () => planApp(database, replyOnce("hi"));

describe("the plan in the note", () => {
  const noteOf = (h: Harness, buyer: PlanBuyer) =>
    customerScope(h.ambaron.db, buyer.customerId).run((tx) =>
      passForModel(tx, {
        customerId: buyer.customerId,
        onSale: true,
        settings: h.ambaron.config,
        timezone: "America/New_York",
        now: h.clock.now(),
      }),
    );

  it("says where the plan stands in each state, in the buyer's own scope", async () => {
    const h = app();
    const buyer = await planBuyer(h);
    expect((await noteOf(h, buyer)).plan).toEqual({ state: "not made yet" });
    const one = await dealerWithCar(h, buyer, { price: 20_000 });
    const cars = [one];
    for (let at = 1; at < 7; at += 1) {
      cars.push(await dealerWithCar(h, buyer, { price: 20_000 + at * 100 }));
    }
    const plans = plansWith(h, async () =>
      counted(
        h,
        cars.map((car) => car.member),
      ),
    );
    // Made, and its text not sent: no link the buyer holds.
    const made = await plans.make(buyer.customerId, { asked: false });
    if (made.kind !== "made") {
      throw new Error(made.kind);
    }
    const waiting = await noteOf(h, buyer);
    expect(waiting.plan?.state).toBe(
      "waiting for the buyer's approval; no link is live, call send_dealer_plan",
    );
    expect(waiting.plan?.first?.[0]).toEqual({
      dealer: one.dealer.name,
      car: "2023 Honda CR-V EX-L",
      stands: "will be emailed once the buyer approves",
    });
    expect(waiting.plan?.first).toHaveLength(5);
    expect(waiting.plan?.then?.[0]?.stands).toBe(
      "will be emailed once the buyer approves, and then only if fewer than 2 of the first group send a full written price within 3 business days",
    );
    // Sent: the link works until a moment on the buyer's clock.
    const sent = await plans.send(buyer.customerId, made.planId, { asked: false });
    if (sent.kind !== "recorded") {
      throw new Error(sent.kind);
    }
    await h.ambaron.outbox.dispatch(buyer.scope, sent.text.id);
    expect((await noteOf(h, buyer)).plan?.state).toMatch(
      /^waiting for the buyer's approval; a link was texted and works until November \d+ at \d+:\d\d [AP]M$/,
    );
    // Approved.
    await tap(h, tokenIn(h.messaging.bodies(buyer.phone).at(-1)));
    const approved = await noteOf(h, buyer);
    expect(approved.plan?.state).toMatch(/^approved on [A-Z][a-z]+ \d+$/);
    expect(approved.plan?.first?.[0]?.stands).toBe("will be emailed in dealers' business hours");
    expect(approved.plan?.then?.[0]?.stands).toBe(
      "will be emailed only if fewer than 2 of the first group send a full written price within 3 business days",
    );
    // No figure of anything in it.
    expect(JSON.stringify(approved.plan)).not.toMatch(/\$/);
    // None to email: no plan, and the note says so.
    const lone = await planBuyer(h);
    const gone = await dealerWithCar(h, lone, { status: "gone" });
    await plansWith(h, async () => counted(h, [gone.member])).make(lone.customerId, {
      asked: true,
    });
    expect((await noteOf(h, lone)).plan).toEqual({
      state: "no dealer can be emailed for this search right now",
    });
  });
});
