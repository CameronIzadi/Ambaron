// The out_the_door tool (docs/estimate.md, "The card and the tool"): code texts the buyer the
// items behind a card's line, in fixed words worked out from the stored row, and the model is
// handed no amount at all. The figures below were worked by hand.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { executeTool, keyMaker, type ToolContext, toolsFor } from "../src/agent/tools.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { actions, listings, runs, searches } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { breakdownKey } from "../src/estimate/tools.js";
import {
  FULL_LEAVES_OUT,
  FULL_NOT_A_QUOTE,
  SHIPPING_TYPICAL,
  TAX_ONLY_LEAVES_OUT,
  TAX_ONLY_NOT_A_QUOTE,
  unavailableText,
} from "../src/estimate/wording.js";
import { cleanListing } from "../src/listings/desk.js";
import { storeListings } from "../src/listings/store.js";
import {
  byBuyerText,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  replyOnce,
  toolOutputs,
} from "./helpers.js";
import { visorRow } from "./listing-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const ZERO = "00000000-0000-0000-0000-000000000000";
const CAR_NAME = "2025 Mazda CX-5 2.5 S Select";
const CAR = { price: 30_000, price_with_fees: 30_000, fee_disclosure: "not_disclosed" };

/** A greeted buyer with one running search from this ZIP code and one stored car, or more. */
async function buyerWithCar(
  h: Harness,
  postalCode: string,
  over: Record<string, unknown> = {},
  others: Record<string, unknown>[] = [],
) {
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId));
  const [search] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(searches)
      .values({ customerId: scope.customerId, postalCode, status: "active" })
      .returning({ id: searches.id }),
  );
  const now = h.clock.now();
  const cars = [over, ...others].map((fields) => {
    const car = cleanListing(visorRow({ ...CAR, ...fields }), {
      provider: "visor",
      now,
      photosMinForReal: 4,
    });
    if (!car) {
      throw new Error("the fixture did not clean");
    }
    return car;
  });
  const [row, ...rest] = await scope.run((tx) =>
    storeListings(tx, scope.customerId, search?.id ?? "", cars, now),
  );
  const [run] = await scope.run((tx) => tx.select().from(runs).limit(1));
  if (!run || !row) {
    throw new Error("the buyer should have a run and a car");
  }
  return { phone, scope, conversationId, run, listingId: row.id, otherIds: rest.map((r) => r.id) };
}

/** The breakdowns recorded for the buyer, whatever run or event recorded them. */
async function breakdownsOf(buyer: Buyer) {
  const recorded = await buyer.scope.run((tx) => tx.select().from(actions));
  return recorded.filter((action) =>
    String((action.payload as { body?: string }).body).startsWith("What the "),
  );
}

type Buyer = Awaited<ReturnType<typeof buyerWithCar>>;

/**
 * A tool context for the buyer's first run, as the runner builds one. A new one is a new try of
 * the same event; one with another event id stands for a later event, whose breakdown is its own.
 */
function contextFor(
  h: Harness,
  buyer: Buyer,
  trust: ToolContext["trust"] = "customer",
  eventId = buyer.run.eventId,
): ToolContext {
  return {
    scope: buyer.scope,
    trust,
    runId: buyer.run.id,
    eventId,
    conversationId: buyer.conversationId,
    clock: h.clock,
    outbox: h.ambaron.outbox,
    approvals: h.ambaron.approvals,
    listings: h.ambaron.listings,
    planSettings: h.ambaron.config,
    buyerWords: [],
    nextKey: keyMaker(buyer.run.eventId),
    replied: false,
    textsTried: 0,
    textUnconfirmed: false,
    approvalsAsked: 0,
    toolErrors: [],
  };
}

/** The tool called as the real model calls it: every optional argument given, as null when unsaid. */
async function outTheDoor(
  h: Harness,
  buyer: Buyer,
  args: { listing_id?: string; plate?: string | null } = {},
  ctx = contextFor(h, buyer),
) {
  return executeTool(
    ctx,
    "out_the_door",
    JSON.stringify({ listing_id: buyer.listingId, plate: null, ...args }),
  );
}

const lastText = (h: Harness, buyer: Buyer) => h.messaging.bodies(buyer.phone).at(-1);

describe("the items behind a card's line", () => {
  it("texts the full breakdown for a Florida buyer at a Florida dealer, in fixed words", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCar(h, "33101");
    const answer = await outTheDoor(h, buyer);
    expect(lastText(h, buyer)).toBe(
      [
        `What the ${CAR_NAME} would cost out the door:`,
        "Price: $30,000",
        "Dealer's fee, the typical range for Florida dealers: $1,000 to $1,300",
        "Florida sales tax, 6%: $1,860 to $1,878",
        "County surtax, 1% of the first $5,000 (Miami-Dade County): $50",
        "Title and registration: $80 to $97 if you move a plate you have, or $356 to $391 for a new plate",
        "Total: $32,990 to $33,619",
        "The dealer's fee is the typical range for Florida dealers, since this dealer does not list its own.",
        "Title and registration cover both cases, since it is not known whether you have a plate to move.",
        FULL_LEAVES_OUT,
        FULL_NOT_A_QUOTE,
      ].join("\n"),
    );
    expect(answer).toEqual({
      ok: true,
      status: "texted",
      coverage: "full",
      assumptions: ["dealer_fee_typical", "plate_unknown"],
      note: "Code has texted the buyer every item of the estimate and its total, with what it leaves out and that it is not the dealer's quote. Do not repeat them, and do not type any figure of it yourself: no total, no tax and no fee.",
    });
  });

  it.each([
    ["moved", "Title and registration, moving your plate: $80 to $97", "Total: $32,990 to $33,325"],
    ["none", "Title and registration, new plate: $356 to $391", "Total: $33,266 to $33,619"],
  ] as const)(
    "narrows title and registration to one case when the plate is %s",
    async (plate, line, total) => {
      const h = harness(database, { script: replyOnce("Hello.") });
      const buyer = await buyerWithCar(h, "33101");
      const answer = await outTheDoor(h, buyer, { plate });
      const text = lastText(h, buyer)?.split("\n") ?? [];
      expect(text).toContain(line);
      expect(text).toContain(total);
      expect(text.some((entry) => entry.includes("cover both cases"))).toBe(false);
      expect(answer).toMatchObject({ coverage: "full", assumptions: ["dealer_fee_typical"] });
    },
  );

  it("texts the dealer's own fee when the listing discloses it", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCar(h, "33101", {
      price_with_fees: 30_799,
      fee_disclosure: "itemized",
    });
    const answer = await outTheDoor(h, buyer, { plate: "moved" });
    // $30,000 + $799 + $1,848 + $50 + $80 to $97.
    expect(lastText(h, buyer)?.split("\n").slice(1, 7)).toEqual([
      "Price: $30,000",
      "Dealer's fee, the dealer's own figure: $799",
      "Florida sales tax, 6%: $1,848",
      "County surtax, 1% of the first $5,000 (Miami-Dade County): $50",
      "Title and registration, moving your plate: $80 to $97",
      "Total: $32,777 to $32,794",
    ]);
    expect(answer).toMatchObject({ coverage: "full", assumptions: [] });
  });

  it("texts the tax-only breakdown for a Florida buyer at a dealer in Georgia", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCar(h, "33101", { state: "GA" });
    const answer = await outTheDoor(h, buyer, { plate: "none" });
    expect(lastText(h, buyer)).toBe(
      [
        `What the ${CAR_NAME} would cost with Florida sales tax:`,
        "Price: $30,000",
        "Florida sales tax, 6%: $1,800",
        "Total: $31,800",
        TAX_ONLY_LEAVES_OUT,
        TAX_ONLY_NOT_A_QUOTE,
      ].join("\n"),
    );
    expect(answer).toMatchObject({
      ok: true,
      status: "texted",
      coverage: "tax_only",
      assumptions: [],
    });
  });

  it("texts why there is none, in fixed words, for a buyer in a state with no fair single rate", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCar(h, "30303");
    const answer = await outTheDoor(h, buyer);
    expect(lastText(h, buyer)).toBe(unavailableText("no_single_rate"));
    expect(answer).toEqual({
      ok: true,
      status: "texted",
      coverage: null,
      reason: "no_single_rate",
      note: "Code has texted the buyer, in fixed words, why there is no estimate for this car. Do not repeat them, and do not type any figure of it yourself: no total, no tax and no fee.",
    });
  });

  it("texts why there is none for a car with no price", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCar(h, "33101", { price: null, price_with_fees: null });
    expect(await outTheDoor(h, buyer)).toMatchObject({ coverage: null, reason: "no_price" });
    expect(lastText(h, buyer)).toBe(unavailableText("no_price"));
  });

  it("hands the model no digit at all, whatever the estimate", async () => {
    for (const [zip, over] of [
      ["33101", {}],
      ["33101", { price_with_fees: 31_299, fee_disclosure: "itemized" }],
      ["33101", { state: "GA" }],
      ["75201", {}],
      ["30303", {}],
    ] as const) {
      const h = harness(database, { script: replyOnce("Hello.") });
      const buyer = await buyerWithCar(h, zip, over);
      for (const plate of [null, "moved", "none"]) {
        // Each as an event of its own, so that each plate is worked out and texted.
        const ctx = contextFor(h, buyer, "customer", randomUUID());
        const answer = await outTheDoor(h, buyer, { plate }, ctx);
        expect(answer, `${zip} ${plate}`).toMatchObject({ ok: true, status: "texted" });
        expect(JSON.stringify(answer), `${zip} ${plate}`).not.toMatch(/\d/);
      }
    }
  });
});

describe("the items of a far-away car's all-in number (long distance)", () => {
  const withShipping = (h: Harness, buyer: Buyer, eventId = buyer.run.eventId): ToolContext => ({
    ...contextFor(h, buyer, "customer", eventId),
    longDistance: h.ambaron.config,
  });

  it("texts the shipping line and the total with shipping, and names shipping_typical as a code", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCar(h, "33101", { distance_miles: 352 });
    const answer = await outTheDoor(h, buyer, { plate: "moved" }, withShipping(h, buyer));
    // $30,000 + $1,000 to $1,300 + $1,860 to $1,878 + $50 + $80 to $97, and $450 to $850.
    expect(lastText(h, buyer)?.split("\n")).toEqual([
      `What the ${CAR_NAME} would cost out the door:`,
      "Price: $30,000",
      "Dealer's fee, the typical range for Florida dealers: $1,000 to $1,300",
      "Florida sales tax, 6%: $1,860 to $1,878",
      "County surtax, 1% of the first $5,000 (Miami-Dade County): $50",
      "Title and registration, moving your plate: $80 to $97",
      "Shipping, a typical open-carrier haul of this distance: $450 to $850",
      "Total, with shipping: $33,440 to $34,175",
      "The dealer's fee is the typical range for Florida dealers, since this dealer does not list its own.",
      SHIPPING_TYPICAL,
      FULL_LEAVES_OUT,
      FULL_NOT_A_QUOTE,
    ]);
    expect(answer).toEqual({
      ok: true,
      status: "texted",
      coverage: "full",
      assumptions: ["dealer_fee_typical", "shipping_typical"],
      note: "Code has texted the buyer every item of the estimate and its total, with what it leaves out and that it is not the dealer's quote. Do not repeat them, and do not type any figure of it yourself: no total, no tax and no fee.",
    });
    expect(JSON.stringify(answer)).not.toMatch(/\d/);
  });

  it("counts no shipping for a car at a Georgia dealer far away, nor for a run handed no setting", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const georgia = await buyerWithCar(h, "33101", { state: "GA", distance_miles: 352 });
    const answer = await outTheDoor(h, georgia, {}, withShipping(h, georgia));
    expect(answer).toMatchObject({ coverage: "tax_only", assumptions: [] });
    expect(lastText(h, georgia)).not.toMatch(/hipping/);
    const far = await buyerWithCar(h, "33101", { distance_miles: 352 });
    expect(await outTheDoor(h, far)).toMatchObject({
      assumptions: ["dealer_fee_typical", "plate_unknown"],
    });
    expect(lastText(h, far)).not.toMatch(/hipping/);
  });

  it("is what the model's own call texts in a buyer's run, where the runner hands the setting over", async () => {
    const ask = "what would it cost to get that one down here?";
    let listingId = "";
    const h = harness(database, {
      script: byBuyerText(
        {
          [ask]: (_request, outputs) =>
            outputs.length === 0
              ? [call("out_the_door", { listing_id: listingId, plate: null })]
              : undefined,
        },
        (_request, outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Hello.", finished: true })]
            : undefined,
      ),
    });
    const buyer = await buyerWithCar(h, "33101", { distance_miles: 352 });
    listingId = buyer.listingId;
    await h.text(buyer.phone, ask);
    expect(lastText(h, buyer)).toContain("\nTotal, with shipping: $33,440 to $34,469\n");
    const outputs = toolOutputs(h.model.requests.at(-1) as never);
    expect(outputs.at(-1)).toMatchObject({
      assumptions: ["dealer_fee_typical", "plate_unknown", "shipping_typical"],
    });
    expect(JSON.stringify(outputs.at(-1))).not.toMatch(/\d/);
  });
});

describe("what the tool refuses", () => {
  it("refuses another buyer's car, a car that has run out and one no longer listed, and texts nothing", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const first = await buyerWithCar(h, "33101");
    const second = await buyerWithCar(h, "33101");
    const refused = {
      ok: false,
      error:
        "that is not one of the buyer's cars, or it is no longer kept. Use a listing_id from cars_shown_recently.",
    };
    const texts = h.messaging.bodies(second.phone).length;
    expect(await outTheDoor(h, second, { listing_id: first.listingId })).toEqual(refused);

    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ expiresAt: new Date(h.clock.now().getTime() - 1_000) })
        .where(eq(listings.id, second.listingId)),
    );
    expect(await outTheDoor(h, second)).toEqual(refused);

    const third = await buyerWithCar(h, "33101");
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(listings).set({ status: "gone" }).where(eq(listings.id, third.listingId)),
    );
    expect(await outTheDoor(h, third)).toEqual({
      ok: false,
      status: "no_longer_listed",
      error:
        "that car is no longer listed, so there is nothing to estimate and nothing was sent. Tell the buyer it is no longer for sale.",
    });
    expect(h.messaging.bodies(second.phone)).toHaveLength(texts);
    expect(h.messaging.bodies(third.phone)).toHaveLength(1);
  });

  it("is offered only to a run the buyer's own text started, and refused to any other", async () => {
    expect(toolsFor("customer").map((tool) => tool.name)).toContain("out_the_door");
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCar(h, "33101");
    const texts = h.messaging.bodies(buyer.phone).length;
    for (const trust of ["third_party", "system", "alert", "dealer"] as const) {
      expect(
        toolsFor(trust, { payOnBehalf: true }).map((tool) => tool.name),
        trust,
      ).not.toContain("out_the_door");
      expect(await outTheDoor(h, buyer, {}, contextFor(h, buyer, trust)), trust).toEqual({
        ok: false,
        error: 'the tool "out_the_door" is not available in this run',
      });
    }
    expect(h.messaging.bodies(buyer.phone)).toHaveLength(texts);
  });

  it("takes the arguments as the real model sends them, and refuses the all-zeros id", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCar(h, "33101");
    expect(await outTheDoor(h, buyer, { plate: null })).toMatchObject({
      ok: true,
      coverage: "full",
    });
    // A blank plate is no plate said, as any optional argument left empty is. A later event, so
    // that the breakdown is worked out again.
    const later = contextFor(h, buyer, "customer", randomUUID());
    expect(await outTheDoor(h, buyer, { plate: "" }, later)).toMatchObject({
      ok: true,
      status: "texted",
      assumptions: ["dealer_fee_typical", "plate_unknown"],
    });
    expect(await outTheDoor(h, buyer, { listing_id: ZERO })).toEqual({
      ok: false,
      error:
        "listing_id was the all-zeros placeholder, which is never a real id. Give an id from what you know or from a tool's answer, or do not use this tool.",
    });
    expect((await outTheDoor(h, buyer, { plate: "transfer" })).error).toMatch(
      /^invalid arguments: /,
    );
  });
});

/** What the model is told when the car's breakdown is already recorded for the event. */
const ALREADY = {
  ok: true,
  status: "already_texted",
  note: "Code has already texted the buyer this car's estimate in this turn. Do not repeat it, do not type any figure of it yourself, and do not call out_the_door again for this car now.",
};

describe("one breakdown per car per event", () => {
  it("is keyed from the event and the car alone", () => {
    const [event, car, other] = [randomUUID(), randomUUID(), randomUUID()];
    expect(breakdownKey(event, car)).toBe(breakdownKey(event, car));
    expect(breakdownKey(event, car)).toMatch(/^[0-9a-f]{40}$/);
    expect(breakdownKey(event, other)).not.toBe(breakdownKey(event, car));
    expect(breakdownKey(randomUUID(), car)).not.toBe(breakdownKey(event, car));
  });

  it("sends one text when the model calls the tool four times for one car in one run", async () => {
    const ask = "what would it cost out the door?";
    let listingId = "";
    const h = harness(database, {
      script: byBuyerText(
        {
          [ask]: (_request, outputs) =>
            outputs.length === 0
              ? Array.from({ length: 4 }, () =>
                  call("out_the_door", { listing_id: listingId, plate: null }),
                )
              : undefined,
        },
        (_request, outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Hello.", finished: true })]
            : undefined,
      ),
    });
    const buyer = await buyerWithCar(h, "33101");
    listingId = buyer.listingId;
    const before = h.messaging.bodies(buyer.phone).length;
    await h.text(buyer.phone, ask);
    expect(h.messaging.bodies(buyer.phone).length - before).toBe(1);
    expect(await breakdownsOf(buyer)).toHaveLength(1);
    const outputs = toolOutputs(h.model.requests.at(-1) as never);
    expect(outputs).toHaveLength(4);
    expect(outputs[0]).toMatchObject({ ok: true, status: "texted", coverage: "full" });
    for (const output of outputs.slice(1)) {
      expect(output).toEqual(ALREADY);
    }
  });

  it("sends one text for each of two cars in one run", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCar(h, "33101", {}, [{ price: 28_000, price_with_fees: 28_000 }]);
    const [other = ""] = buyer.otherIds;
    const ctx = contextFor(h, buyer);
    const before = h.messaging.bodies(buyer.phone).length;
    expect(await outTheDoor(h, buyer, {}, ctx)).toMatchObject({ status: "texted" });
    expect(await outTheDoor(h, buyer, { listing_id: other }, ctx)).toMatchObject({
      status: "texted",
    });
    expect(await outTheDoor(h, buyer, {}, ctx)).toEqual(ALREADY);
    expect(h.messaging.bodies(buyer.phone).length - before).toBe(2);
  });

  it("sends nothing and claims nothing of the plate when the event is replayed with another", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCar(h, "33101");
    expect(await outTheDoor(h, buyer, { plate: null })).toMatchObject({
      assumptions: ["dealer_fee_typical", "plate_unknown"],
    });
    const texts = h.messaging.bodies(buyer.phone).length;
    // The same event tried again, this time with a plate: the text sent covers both plates,
    // and the answer says nothing of either.
    const again = await outTheDoor(h, buyer, { plate: "moved" }, contextFor(h, buyer));
    expect(again).toEqual(ALREADY);
    expect(h.messaging.bodies(buyer.phone)).toHaveLength(texts);
    expect(await breakdownsOf(buyer)).toHaveLength(1);
  });

  it("is not refused when the event is replayed after the row ran out", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCar(h, "33101");
    await outTheDoor(h, buyer);
    const texts = h.messaging.bodies(buyer.phone).length;
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ expiresAt: new Date(h.clock.now().getTime() - 1_000) })
        .where(eq(listings.id, buyer.listingId)),
    );
    expect(await outTheDoor(h, buyer, {}, contextFor(h, buyer))).toEqual(ALREADY);
    expect(h.messaging.bodies(buyer.phone)).toHaveLength(texts);
  });

  it("reports a breakdown that failed, on a replay, as not sent, and sends nothing", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCar(h, "33101");
    h.messaging.mode = "refuse";
    expect(await outTheDoor(h, buyer)).toMatchObject({ ok: false, status: "not_sent" });
    h.messaging.mode = "ok";
    const texts = h.messaging.bodies(buyer.phone).length;
    expect(await outTheDoor(h, buyer, {}, contextFor(h, buyer))).toMatchObject({
      ok: false,
      status: "not_sent",
    });
    expect(h.messaging.bodies(buyer.phone)).toHaveLength(texts);
  });

  it("sends the breakdown again for the same car in a new event", async () => {
    const ask = "what would it cost out the door?";
    let listingId = "";
    const h = harness(database, {
      script: byBuyerText(
        {
          [ask]: (_request, outputs) =>
            outputs.length === 0
              ? [call("out_the_door", { listing_id: listingId, plate: null })]
              : undefined,
        },
        (_request, outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Hello.", finished: true })]
            : undefined,
      ),
    });
    const buyer = await buyerWithCar(h, "33101");
    listingId = buyer.listingId;
    const before = h.messaging.bodies(buyer.phone).length;
    await h.text(buyer.phone, ask);
    h.clock.advanceMinutes(5);
    await h.text(buyer.phone, ask);
    expect(h.messaging.bodies(buyer.phone).length - before).toBe(2);
    expect(await breakdownsOf(buyer)).toHaveLength(2);
  });
});

describe("in a buyer's run", () => {
  it("is called by the model on the buyer's question, and the run says nothing more", async () => {
    const ask = "what would it cost out the door?";
    let listingId = "";
    const h = harness(database, {
      script: byBuyerText(
        {
          [ask]: (_request, outputs) =>
            outputs.length === 0
              ? [call("out_the_door", { listing_id: listingId, plate: null })]
              : undefined,
        },
        (_request, outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Hello.", finished: true })]
            : undefined,
      ),
    });
    const buyer = await buyerWithCar(h, "33101");
    listingId = buyer.listingId;
    const before = h.messaging.bodies(buyer.phone).length;
    await h.text(buyer.phone, ask);
    const sent = h.messaging.bodies(buyer.phone);
    // The breakdown, and nothing else: the run added exactly one text.
    expect(sent.length - before).toBe(1);
    expect(sent.at(-1)?.startsWith(`What the ${CAR_NAME} would cost out the door:\n`)).toBe(true);
    const outputs = toolOutputs(h.model.requests.at(-1) as never);
    expect(outputs.at(-1)).toMatchObject({ ok: true, status: "texted", coverage: "full" });
    expect(JSON.stringify(outputs.at(-1))).not.toMatch(/\d/);
  });
});
