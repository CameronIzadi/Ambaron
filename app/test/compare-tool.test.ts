// The compare_cars tool (docs/listings.md, "The side-by-side comparison"): on Plus, code texts the
// buyer two or three of their cars side by side, each line the card's own, worked out from the
// stored rows; on the free plan code texts the Plus offer instead and reads no car. The model is
// handed no amount. The figures below were worked out by hand.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Outbox, type OutboxDeps, PLAN_LACKS_FEATURE } from "../src/actions/outbox.js";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import {
  executeTool,
  keyMaker,
  MAX_TEXTS_PER_RUN,
  type ToolContext,
  toolsFor,
} from "../src/agent/tools.js";
import type { FakePayments } from "../src/billing/payments.js";
import { LINK_REPLY_FIRST } from "../src/billing/tools.js";
import { comparisonOfferText, upgradeText } from "../src/billing/wording.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { actions, customers, listings, runs, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { COMPARISON_CLOSING } from "../src/listings/compare.js";
import { comparisonKey, comparisonOfferKey } from "../src/listings/compare-tool.js";
import { cleanListing } from "../src/listings/desk.js";
import { storeListings } from "../src/listings/store.js";
import { REPLY_FIRST } from "../src/searches/tools.js";
import { secretPlaceholder } from "../src/secrets/vault.js";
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
const LINK = secretPlaceholder("plan_link");
/** The middle dot of a card's lines, written as an escape so this file stays ASCII. */
const DOT = " \u00b7 ";

// Three cars, all from a Miami ZIP code's search. The first two are at Florida dealers that list
// no fee of their own; the third is at a dealer in Georgia.
const MAZDA = { price: 30_000, price_with_fees: 30_000, fee_disclosure: "not_disclosed" };
const TOYOTA = {
  year: 2023,
  make: "Toyota",
  model: "RAV4",
  trim: "XLE",
  price: 28_000,
  price_with_fees: 28_000,
  miles: 27_812,
  fee_disclosure: "not_disclosed",
  dealer_name: "Coral Way Auto",
  distance_miles: 9,
};
const HONDA = {
  year: 2022,
  make: "Honda",
  model: "CR-V",
  trim: "EX",
  price: 26_000,
  price_with_fees: 26_000,
  miles: 40_000,
  fee_disclosure: "not_disclosed",
  dealer_name: "Peach State Honda",
  state: "GA",
  distance_miles: 352,
};

/**
 * The Mazda's block, worked by hand for ZIP 33101 (Miami-Dade, a 1% surtax on the first $5,000:
 * $50), the dealer's fee the typical $1,000 to $1,300, the plate not known ($80 to $391): $30,000
 * + fee + 6% of $31,000 to $31,300 ($1,860 to $1,878) + $50 + state fees, so $32,990 to $33,619,
 * which the card rounds to $33,000 and $33,600. The dealer lists no fee: the one flag on Plus.
 */
const MAZDA_LINES = [
  "2025 Mazda CX-5 2.5 S Select",
  `$30,000${DOT}18,612 miles`,
  "Out the door: about $33,000 to $33,600",
  "Example Mazda, 1 mile away",
  "Flags: dealer fee not listed",
];
/** The same for the RAV4: $28,000 + fee + $1,740 to $1,758 + $50 + fees, so $30,870 to $31,499. */
const TOYOTA_LINES = [
  "2023 Toyota RAV4 XLE",
  `$28,000${DOT}27,812 miles`,
  "Out the door: about $30,900 to $31,500",
  "Coral Way Auto, 9 miles away",
  "Flags: dealer fee not listed",
];
/**
 * The CR-V at a Georgia dealer: Florida's sales tax alone, 6% of $26,000 ($1,560), so $27,560,
 * rounded to $27,600. A dealer's fee outside Florida is not flagged.
 */
const HONDA_LINES = [
  "2022 Honda CR-V EX",
  `$26,000${DOT}40,000 miles`,
  "With state sales tax: about $27,600",
  "Local taxes and fees not included",
  "Peach State Honda, 352 miles away",
];

type Buyer = Awaited<ReturnType<typeof buyerWithCars>>;

/** A greeted buyer with one running search from ZIP 33101 and these stored cars. */
async function buyerWithCars(
  h: Harness,
  plan: "free" | "plus",
  cars: Record<string, unknown>[] = [MAZDA, TOYOTA, HONDA],
  greet = true,
) {
  const phone = newPhone();
  await h.text(phone, greet ? "hi" : "say nothing");
  const scope = await h.scopeFor(phone);
  await setPlan(h, scope, plan);
  const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId));
  const [search] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(searches)
      .values({ customerId: scope.customerId, postalCode: "33101", status: "active" })
      .returning({ id: searches.id }),
  );
  const now = h.clock.now();
  const cleaned = cars.map((fields) => {
    const car = cleanListing(visorRow(fields), { provider: "visor", now, photosMinForReal: 4 });
    if (!car) {
      throw new Error("the fixture did not clean");
    }
    return car;
  });
  const rows = await scope.run((tx) =>
    storeListings(tx, scope.customerId, search?.id ?? "", cleaned, now),
  );
  const [run] = await scope.run((tx) => tx.select().from(runs).limit(1));
  if (!run || rows.length !== cars.length) {
    throw new Error("the buyer should have a run and every car");
  }
  return { phone, scope, conversationId, run, ids: rows.map((row) => row.id) };
}

async function setPlan(h: Harness, scope: Scope, plan: "free" | "plus"): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(customers).set({ plan }).where(eq(customers.id, scope.customerId)),
  );
}

/** A tool context for the buyer's first run, as the runner builds one. Another event id is a later event. */
function contextFor(
  h: Harness,
  buyer: Buyer,
  over: Partial<ToolContext> = {},
  eventId = buyer.run.eventId,
): ToolContext {
  return {
    scope: buyer.scope,
    trust: "customer",
    runId: buyer.run.id,
    eventId,
    conversationId: buyer.conversationId,
    clock: h.clock,
    outbox: h.ambaron.outbox,
    approvals: h.ambaron.approvals,
    plans: h.ambaron.plans,
    listings: h.ambaron.listings,
    planSettings: h.ambaron.config,
    flagSettings: h.ambaron.config,
    buyerWords: [],
    nextKey: keyMaker(eventId),
    replied: false,
    textsTried: 0,
    textUnconfirmed: false,
    approvalsAsked: 0,
    toolErrors: [],
    ...over,
  };
}

function compare(ctx: ToolContext, ids: unknown) {
  return executeTool(ctx, "compare_cars", JSON.stringify({ listing_ids: ids }));
}

function fake(h: Harness): FakePayments {
  if (!h.ambaron.fakePayments) {
    throw new Error("the harness should have the stand-in payment provider");
  }
  return h.ambaron.fakePayments;
}

const sent = (h: Harness, buyer: Buyer) => h.messaging.bodies(buyer.phone);

/** The texts recorded for the buyer whose words open with a comparison's. */
async function comparisonsOf(buyer: Buyer) {
  const recorded = await buyer.scope.run((tx) => tx.select().from(actions));
  return recorded.filter((action) =>
    String((action.payload as { body?: string }).body).startsWith("Side by side:"),
  );
}

/** The texts recorded for the buyer that carry the Plus offer, from either tool. */
async function offersOf(h: Harness, buyer: Buyer) {
  const recorded = await buyer.scope.run((tx) => tx.select().from(actions));
  return recorded.filter((action) => {
    const body = (action.payload as { body?: string }).body;
    return body === comparisonOfferText(h.ambaron.config) || body === upgradeText(h.ambaron.config);
  });
}

/**
 * A second row of one of the buyer's cars, under a second search of theirs: what a changed
 * search keeps for a car the old one held, with the same VIN.
 */
async function twinRow(h: Harness, buyer: Buyer, listingId: string): Promise<string> {
  const [row] = await buyer.scope.run((tx) =>
    tx.select().from(listings).where(eq(listings.id, listingId)),
  );
  const [search] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(searches)
      .values({ customerId: buyer.scope.customerId, postalCode: "33101", status: "active" })
      .returning({ id: searches.id }),
  );
  if (!row || !search) {
    throw new Error("the fixture should have a row and a second search");
  }
  const { id: _id, ...copy } = row;
  const [twin] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(listings)
      .values({ ...copy, searchId: search.id })
      .returning({ id: listings.id }),
  );
  if (!twin) {
    throw new Error("the twin row should have been stored");
  }
  return twin.id;
}

const ALREADY = {
  ok: true,
  status: "already_texted",
  note: "Code has already texted the buyer the comparison of these cars in this turn. Do not repeat it, do not type any figure of these cars yourself, and do not call compare_cars again for them now.",
};

describe("a Plus buyer's comparison", () => {
  it("texts both cars' blocks as their cards have them, the differences and the closing", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    const [mazda = "", toyota = ""] = buyer.ids;
    const answer = await compare(contextFor(h, buyer), [mazda, toyota]);
    expect(sent(h, buyer).at(-1)).toBe(
      [
        "Side by side:",
        "",
        ...MAZDA_LINES,
        "",
        ...TOYOTA_LINES,
        "",
        "Lowest price: the 2023 Toyota RAV4 XLE, by $2,000.",
        "Fewest miles: the 2025 Mazda CX-5 2.5 S Select, by 9,200 miles.",
        "Newest: the 2025 Mazda CX-5 2.5 S Select.",
        "Lowest out the door: the 2023 Toyota RAV4 XLE.",
        "",
        COMPARISON_CLOSING,
      ].join("\n"),
    );
    expect(answer).toEqual({
      ok: true,
      status: "texted",
      compared: [
        { listing_id: mazda, name: "2025 Mazda CX-5 2.5 S Select" },
        { listing_id: toyota, name: "2023 Toyota RAV4 XLE" },
      ],
      note: "Code has texted the buyer these cars side by side, with every figure and how they differ, and that it is not a recommendation. Do not repeat it, and do not type any figure of these cars yourself: no price, no mileage, no estimate and no fee. You may add one short line of your own.",
    });
  });

  it("texts three cars, with a tax-only car among them and so no out-the-door difference", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    await compare(contextFor(h, buyer), buyer.ids);
    expect(sent(h, buyer).at(-1)).toBe(
      [
        "Side by side:",
        "",
        ...MAZDA_LINES,
        "",
        ...TOYOTA_LINES,
        "",
        ...HONDA_LINES,
        "",
        "Lowest price: the 2022 Honda CR-V EX, by $2,000.",
        "Fewest miles: the 2025 Mazda CX-5 2.5 S Select, by 9,200 miles.",
        "Newest: the 2025 Mazda CX-5 2.5 S Select.",
        "",
        COMPARISON_CLOSING,
      ].join("\n"),
    );
  });

  it("carries the number a car was last shown with while it carries on, and none after", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    const [mazda = "", toyota = ""] = buyer.ids;
    const now = h.clock.now();
    await systemRun(h.ambaron.db, async (tx) => {
      await tx
        .update(listings)
        .set({ status: "shown", shownSeq: 2, shownAt: new Date(now.getTime() - 3_600_000) })
        .where(eq(listings.id, mazda));
      await tx
        .update(listings)
        .set({ status: "shown", shownSeq: 1, shownAt: new Date(now.getTime() - 3 * 86_400_000) })
        .where(eq(listings.id, toyota));
    });
    await compare(contextFor(h, buyer), [toyota, mazda]);
    const blocks = sent(h, buyer).at(-1)?.split("\n\n") ?? [];
    // In the order asked: the RAV4's number is three days old and no longer names it.
    expect(blocks[1]?.split("\n")[0]).toBe("2023 Toyota RAV4 XLE");
    expect(blocks[2]?.split("\n")[0]).toBe("2. 2025 Mazda CX-5 2.5 S Select");
  });

  it("tells two cars of one name apart by their dealers in the differences", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus", [
      MAZDA,
      { ...MAZDA, price: 29_000, price_with_fees: 29_000, dealer_name: "Bayside Motors" },
    ]);
    await compare(contextFor(h, buyer), buyer.ids);
    expect(sent(h, buyer).at(-1)).toContain(
      "\n\nLowest price: the 2025 Mazda CX-5 2.5 S Select at Bayside Motors, by $1,000.\n",
    );
  });

  it("reads a price of 0 as no price, as the card does: no $0, no estimate and no price difference", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus", [
      // A price with fees above the price of 0 is no fee of $29,000: the flag says the fee is not
      // listed, not that it is above the usual range.
      { ...MAZDA, price: 0, price_with_fees: 29_000 },
      TOYOTA,
    ]);
    await compare(contextFor(h, buyer), buyer.ids);
    expect(sent(h, buyer).at(-1)).toBe(
      [
        "Side by side:",
        "",
        "2025 Mazda CX-5 2.5 S Select",
        "18,612 miles",
        "Example Mazda, 1 mile away",
        "Flags: dealer fee not listed",
        "",
        ...TOYOTA_LINES,
        "",
        "Fewest miles: the 2025 Mazda CX-5 2.5 S Select, by 9,200 miles.",
        "Newest: the 2025 Mazda CX-5 2.5 S Select.",
        "",
        COMPARISON_CLOSING,
      ].join("\n"),
    );
  });

  it("reads a stored median of 0 as no median, as the card does, and shows a real one", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    const [mazda = "", toyota = ""] = buyer.ids;
    await systemRun(h.ambaron.db, async (tx) => {
      await tx
        .update(listings)
        .set({ similarMedian: 0, similarCount: 12 })
        .where(eq(listings.id, mazda));
      await tx
        .update(listings)
        .set({ similarMedian: 29_000, similarCount: 12 })
        .where(eq(listings.id, toyota));
    });
    await compare(contextFor(h, buyer), [mazda, toyota]);
    const [, mazdaBlock, toyotaBlock] = sent(h, buyer).at(-1)?.split("\n\n") ?? [];
    // Not "About $30,000 over similar cars" for the Mazda.
    expect(mazdaBlock).toBe(MAZDA_LINES.join("\n"));
    // $28,000 against $29,000: the RAV4's card line, after its estimate.
    expect(toyotaBlock).toBe(
      [
        ...TOYOTA_LINES.slice(0, 3),
        "About $1,000 under similar cars",
        ...TOYOTA_LINES.slice(3),
      ].join("\n"),
    );
  });

  it("gives no line of flags when the run has no thresholds, as a card gets none", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    await compare(contextFor(h, buyer, { flagSettings: undefined }), buyer.ids.slice(0, 2));
    expect(sent(h, buyer).at(-1)).not.toContain("Flags:");
  });

  it("hands the model no amount: nothing but the ids and the names has a digit", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    const answer = await compare(contextFor(h, buyer), buyer.ids);
    expect(answer).toMatchObject({ ok: true, status: "texted" });
    let told = JSON.stringify(answer);
    for (const car of (answer.compared ?? []) as { listing_id: string; name: string }[]) {
      told = told.replaceAll(car.listing_id, "").replaceAll(car.name, "");
    }
    expect(told).not.toMatch(/\d|\$/);
  });

  it("is called by the model on the buyer's question, and the run says nothing more", async () => {
    const ask = "compare the first two side by side";
    const ids: string[] = [];
    const h = harness(database, {
      script: byBuyerText(
        {
          [ask]: (_request, outputs) =>
            outputs.length === 0 ? [call("compare_cars", { listing_ids: ids })] : undefined,
        },
        (_request, outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Hello.", finished: true })]
            : undefined,
      ),
    });
    const buyer = await buyerWithCars(h, "plus");
    ids.push(...buyer.ids.slice(0, 2));
    const before = sent(h, buyer).length;
    await h.text(buyer.phone, ask);
    expect(sent(h, buyer).length - before).toBe(1);
    expect(sent(h, buyer).at(-1)?.startsWith("Side by side:\n\n")).toBe(true);
    // The runner gives the run the thresholds, so the cards' flags are there.
    expect(sent(h, buyer).at(-1)).toContain("Flags: dealer fee not listed");
    const outputs = toolOutputs(h.model.requests.at(-1) as never);
    expect(outputs.at(-1)).toMatchObject({ ok: true, status: "texted" });
  });
});

describe("a comparison with a far-away car (long distance)", () => {
  /** A RAV4 at a Florida dealer 298 miles from the buyer's Miami ZIP code, listing no fee. */
  const FAR = {
    ...TOYOTA,
    year: 2022,
    price: 26_000,
    price_with_fees: 26_000,
    miles: 40_000,
    dealer_name: "First Coast Toyota",
    city: "Jacksonville",
    distance_miles: 298,
  };
  const withShipping = (h: Harness, buyer: Buyer) =>
    contextFor(h, buyer, { longDistance: h.ambaron.config });

  it("shows the far car's all-in line, as its card does, and calls the lowest total all in", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus", [MAZDA, FAR]);
    await compare(withShipping(h, buyer), buyer.ids);
    // The RAV4 by hand: $26,000 + the typical $1,000 to $1,300 + 6% of $27,000 to $27,300
    // ($1,620 to $1,638) + $50 + $80 to $391, and $450 to $850 for a haul of 251 to 450 miles:
    // $29,200 to $30,229, rounded to $29,200 and $30,200. Its high end is more than $100 under
    // the Mazda's low end, $32,990 out the door, so the RAV4 costs least to get, all in.
    expect(sent(h, buyer).at(-1)).toBe(
      [
        "Side by side:",
        "",
        ...MAZDA_LINES,
        "",
        "2022 Toyota RAV4 XLE",
        `$26,000${DOT}40,000 miles`,
        "All in, with shipping: about $29,200 to $30,200",
        "First Coast Toyota, 298 miles away",
        "Flags: dealer fee not listed",
        "",
        "Lowest price: the 2022 Toyota RAV4 XLE, by $4,000.",
        "Fewest miles: the 2025 Mazda CX-5 2.5 S Select, by 21,388 miles.",
        "Newest: the 2025 Mazda CX-5 2.5 S Select.",
        "Lowest all in: the 2022 Toyota RAV4 XLE.",
        "",
        COMPARISON_CLOSING,
      ].join("\n"),
    );
  });

  it("compares two near cars as before, out the door, with the setting given", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    await compare(withShipping(h, buyer), buyer.ids.slice(0, 2));
    const text = sent(h, buyer).at(-1) ?? "";
    expect(text).toContain("\nLowest out the door: the 2023 Toyota RAV4 XLE.\n");
    expect(text).not.toMatch(/hipping|all in/i);
  });

  it("gives a far car at a Georgia dealer no shipping, and the three-car comparison is unchanged", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    await compare(contextFor(h, buyer), buyer.ids);
    const without = sent(h, buyer).at(-1);
    // The same cars for another buyer, with the setting: the same text, the Georgia CR-V's two
    // tax-only lines in it, 352 miles away and no shipping.
    const second = await buyerWithCars(h, "plus");
    await compare(withShipping(h, second), second.ids);
    expect(sent(h, second).at(-1)).toBe(without);
    expect(without).toContain(HONDA_LINES.join("\n"));
  });

  it("counts no shipping for a run whose context has no long-distance settings, as a card", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus", [MAZDA, FAR]);
    await compare(contextFor(h, buyer), buyer.ids);
    const text = sent(h, buyer).at(-1) ?? "";
    // $29,200 to $30,229 less the $450 to $850 of shipping: $28,750 to $29,379.
    expect(text).toContain("\nOut the door: about $28,800 to $29,400\n");
    expect(text).toContain("\nLowest out the door: the 2022 Toyota RAV4 XLE.\n");
    expect(text).not.toMatch(/hipping|all in/i);
  });

  describe("the same as the card, at a setting other than the default", () => {
    /** Sends a card of one stored car to the buyer through the outbox, as any text with cars. */
    async function cardOf(h: Harness, buyer: Buyer, listing: string): Promise<string> {
      const { action } = await buyer.scope.run((tx) =>
        h.ambaron.outbox.record(tx, {
          customerId: buyer.scope.customerId,
          kind: "message.send",
          idempotencyKey: `card-${randomUUID()}`,
          payload: {
            conversationId: buyer.conversationId,
            body: "Here it is.",
            cars: { items: [{ listing }] },
          },
          status: "approved",
          grant: allowMessageToCustomer(),
        }),
      );
      expect((await h.ambaron.outbox.dispatch(buyer.scope, action.id)).status).toBe("sent");
      return sent(h, buyer).at(-1) ?? "";
    }
    const estimateLine = (text: string) =>
      text.split("\n").filter((line) => /^(Out the door|All in, with shipping): /.test(line));

    it("counts shipping from SHIPPING_FROM_MILES=200 on the card and in the comparison alike", async () => {
      const h = harness(database, {
        script: replyOnce("Hello."),
        settings: { SHIPPING_FROM_MILES: "200" },
      });
      // 180 miles, under the setting: the RAV4 is $26,000 + the typical $1,000 to $1,300 +
      // $1,620 to $1,638 + $50 + $80 to $391, so $28,750 to $29,379, out the door, on both.
      const near = await buyerWithCars(h, "plus", [MAZDA, { ...FAR, distance_miles: 180 }]);
      const nearCard = await cardOf(h, near, near.ids[1] ?? "");
      await compare(withShipping(h, near), near.ids);
      const nearComparison = sent(h, near).at(-1) ?? "";
      expect(estimateLine(nearCard)).toEqual(["Out the door: about $28,800 to $29,400"]);
      expect(estimateLine(nearComparison)).toEqual([
        "Out the door: about $33,000 to $33,600",
        "Out the door: about $28,800 to $29,400",
      ]);
      // 220 miles, past the setting, in the first band: plus $350 to $625, so $29,100 to
      // $30,004, the same all-in line on both.
      const far = await buyerWithCars(h, "plus", [MAZDA, { ...FAR, distance_miles: 220 }]);
      const farCard = await cardOf(h, far, far.ids[1] ?? "");
      await compare(withShipping(h, far), far.ids);
      const farComparison = sent(h, far).at(-1) ?? "";
      expect(estimateLine(farCard)).toEqual(["All in, with shipping: about $29,100 to $30,000"]);
      expect(estimateLine(farComparison)).toEqual([
        "Out the door: about $33,000 to $33,600",
        "All in, with shipping: about $29,100 to $30,000",
      ]);
    });
  });

  describe("a car whose distance is not stored", () => {
    // The review's pair, for ZIP 33101, both at Florida dealers that charge no fee of their own,
    // the plate not known. The RAV4: $25,500 + 6% ($1,530) + $50 + $80 to $391, so $27,160 to
    // $27,471 out the door, with no distance stored. The Mazda, 150 miles away: $26,000 + $1,560 +
    // $50 + $80 to $391 + $350 to $625 of shipping, so $28,040 to $28,626 all in.
    const NO_DISTANCE = {
      ...TOYOTA,
      price: 25_500,
      price_with_fees: 25_500,
      fee_disclosure: "no_dealer_fees",
      distance_miles: null,
    };
    const AT_150 = {
      ...MAZDA,
      price: 26_000,
      price_with_fees: 26_000,
      fee_disclosure: "no_dealer_fees",
      distance_miles: 150,
    };
    const lowestOf = (text: string) =>
      text.split("\n").filter((line) => line.startsWith("Lowest "));

    it("names no lowest total when shipping is counted, since its shipping cannot be known", async () => {
      const h = harness(database, { script: replyOnce("Hello.") });
      const buyer = await buyerWithCars(h, "plus", [NO_DISTANCE, AT_150]);
      await compare(withShipping(h, buyer), buyer.ids);
      const text = sent(h, buyer).at(-1) ?? "";
      expect(text).toContain("\nOut the door: about $27,200 to $27,500\n");
      expect(text).toContain("\nAll in, with shipping: about $28,000 to $28,600\n");
      // Its $27,471 is more than $100 under $28,040, and still no car is called lowest.
      expect(lowestOf(text)).toEqual(["Lowest price: the 2023 Toyota RAV4 XLE, by $500."]);
    });

    it("behaves as before once both distances are known, and when no shipping is counted", async () => {
      const h = harness(database, { script: replyOnce("Hello.") });
      // 500 miles away: $27,160 to $27,471 and $600 to $1,000, so $27,760 to $28,471, which
      // overlaps the Mazda's $28,040 to $28,626: no lowest total.
      const far = await buyerWithCars(h, "plus", [{ ...NO_DISTANCE, distance_miles: 500 }, AT_150]);
      await compare(withShipping(h, far), far.ids);
      expect(lowestOf(sent(h, far).at(-1) ?? "")).toEqual([
        "Lowest price: the 2023 Toyota RAV4 XLE, by $500.",
      ]);
      // 20 miles away: no shipping, $27,471 is more than $100 under $28,040, all in.
      const near = await buyerWithCars(h, "plus", [{ ...NO_DISTANCE, distance_miles: 20 }, AT_150]);
      await compare(withShipping(h, near), near.ids);
      expect(lowestOf(sent(h, near).at(-1) ?? "")).toEqual([
        "Lowest price: the 2023 Toyota RAV4 XLE, by $500.",
        "Lowest all in: the 2023 Toyota RAV4 XLE.",
      ]);
      // No long-distance settings: nothing changes for the distance that is not stored. The
      // Mazda is $27,690 to $28,001 without shipping, more than $100 above $27,471.
      const plain = await buyerWithCars(h, "plus", [NO_DISTANCE, AT_150]);
      await compare(contextFor(h, plain), plain.ids);
      expect(lowestOf(sent(h, plain).at(-1) ?? "")).toEqual([
        "Lowest price: the 2023 Toyota RAV4 XLE, by $500.",
        "Lowest out the door: the 2023 Toyota RAV4 XLE.",
      ]);
    });
  });
});

describe("what the tool refuses", () => {
  const notTheBuyers = {
    ok: false,
    error:
      "that is not one of the buyer's cars, or it is no longer kept. Use a listing_id from cars_shown_recently.",
  };

  it("refuses another buyer's car, a car that has run out and one no longer listed, and texts nothing", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const first = await buyerWithCars(h, "plus");
    const second = await buyerWithCars(h, "plus");
    const texts = sent(h, second).length;
    const [mine = "", other = ""] = second.ids;
    expect(await compare(contextFor(h, second), [mine, first.ids[0]])).toEqual(notTheBuyers);

    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ expiresAt: new Date(h.clock.now().getTime() - 1_000) })
        .where(eq(listings.id, other)),
    );
    const later = contextFor(h, second, {}, randomUUID());
    expect(await compare(later, [mine, other])).toEqual(notTheBuyers);

    const [, , third = ""] = second.ids;
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(listings).set({ status: "gone" }).where(eq(listings.id, third)),
    );
    expect(await compare(contextFor(h, second, {}, randomUUID()), [mine, third])).toEqual({
      ok: false,
      status: "no_longer_listed",
      error:
        "one of those cars is no longer listed, so nothing was compared and nothing was sent. Tell the buyer it is no longer for sale; its status in cars_shown_recently says which.",
    });
    expect(sent(h, second)).toHaveLength(texts);
    expect(await comparisonsOf(second)).toEqual([]);
  });

  it("refuses a shown car the provider has reported sold, before the gone alert has settled it", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    const [a = "", b = ""] = buyer.ids;
    const texts = sent(h, buyer).length;
    for (const [word, refused] of [
      ["sold", true],
      ["pending", true],
      ["ACTIVE", false],
    ] as const) {
      // As a check leaves it: the provider's word stored, the row still shown.
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .update(listings)
          .set({ status: "shown", inventoryStatus: word })
          .where(eq(listings.id, b)),
      );
      const answer = await compare(contextFor(h, buyer, {}, randomUUID()), [a, b]);
      if (refused) {
        expect(answer, word).toEqual({
          ok: false,
          status: "no_longer_listed",
          error:
            "one of those cars is no longer listed, so nothing was compared and nothing was sent. Tell the buyer it is no longer for sale; its status in cars_shown_recently says which.",
        });
      } else {
        expect(answer, word).toMatchObject({ ok: true, status: "texted" });
      }
    }
    expect(sent(h, buyer).length - texts).toBe(1);
  });

  it("refuses one id, four ids, a repeated id and the all-zeros id among them, as the real model sends them", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus", [MAZDA, TOYOTA, HONDA, MAZDA]);
    const ctx = contextFor(h, buyer);
    const [a = "", b = ""] = buyer.ids;
    expect((await compare(ctx, [a])).error).toMatch(/^invalid arguments: /);
    expect((await compare(ctx, buyer.ids)).error).toMatch(/^invalid arguments: /);
    expect((await compare(ctx, [])).error).toMatch(/^invalid arguments: /);
    expect((await compare(ctx, null)).error).toMatch(/^invalid arguments: /);
    expect(await compare(ctx, [a, a])).toEqual({ ok: false, error: "name each car once." });
    expect(await compare(ctx, [a, a.toUpperCase()])).toEqual({
      ok: false,
      error: "name each car once.",
    });
    for (const ids of [
      [a, ZERO],
      [ZERO, b],
      [a, b, ZERO],
    ]) {
      expect(await compare(ctx, ids), JSON.stringify(ids)).toEqual({
        ok: false,
        error:
          "listing_ids was the all-zeros placeholder, which is never a real id. Give an id from what you know or from a tool's answer, or do not use this tool.",
      });
    }
    expect(await comparisonsOf(buyer)).toEqual([]);
  });

  it("refuses two rows of the one car as one car named twice", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    const [mazda = ""] = buyer.ids;
    const twin = await twinRow(h, buyer, mazda);
    expect(await compare(contextFor(h, buyer), [mazda, twin])).toEqual({
      ok: false,
      error: "name each car once.",
    });
  });

  it("is never the first text of the buyer's thread", async () => {
    const h = harness(database, { script: byBuyerText({}) });
    const buyer = await buyerWithCars(h, "plus", [MAZDA, TOYOTA], false);
    expect(sent(h, buyer)).toEqual([]);
    expect(await compare(contextFor(h, buyer), buyer.ids)).toEqual(REPLY_FIRST);
    expect(sent(h, buyer)).toEqual([]);
  });

  it("is offered only to a run the buyer's own text started, and refused to any other", async () => {
    expect(toolsFor("customer").map((tool) => tool.name)).toContain("compare_cars");
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    const texts = sent(h, buyer).length;
    for (const trust of ["third_party", "system", "alert", "dealer"] as const) {
      expect(
        toolsFor(trust, { payOnBehalf: true }).map((tool) => tool.name),
        trust,
      ).not.toContain("compare_cars");
      expect(await compare(contextFor(h, buyer, { trust }), buyer.ids.slice(0, 2)), trust).toEqual({
        ok: false,
        error: 'the tool "compare_cars" is not available in this run',
      });
    }
    expect(sent(h, buyer)).toHaveLength(texts);
  });
});

describe("one comparison of the same cars per event", () => {
  it("is keyed from the event and the set of cars' VINs, in any order", () => {
    const event = randomUUID();
    const [a, b, c] = ["1HGCV1F30LA000001", "2T3P1RFV5MC000002", "JM3KFBCM1N0000003"];
    expect(comparisonKey(event, [a, b])).toBe(comparisonKey(event, [b, a]));
    expect(comparisonKey(event, [a, b, c])).toBe(comparisonKey(event, [c, a, b]));
    expect(comparisonKey(event, [a, b])).toMatch(/^[0-9a-f]{40}$/);
    expect(comparisonKey(event, [a, c])).not.toBe(comparisonKey(event, [a, b]));
    expect(comparisonKey(event, [a, b, c])).not.toBe(comparisonKey(event, [a, b]));
    expect(comparisonKey(randomUUID(), [a, b])).not.toBe(comparisonKey(event, [a, b]));
    expect(comparisonOfferKey(event)).not.toBe(comparisonKey(event, [a, b]));
  });

  it("sends one text for two calls in one run, in either order, and sends another set of cars", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    const [a = "", b = "", c = ""] = buyer.ids;
    const ctx = contextFor(h, buyer);
    const before = sent(h, buyer).length;
    expect(await compare(ctx, [a, b])).toMatchObject({ ok: true, status: "texted" });
    expect(await compare(ctx, [b, a])).toEqual(ALREADY);
    expect(await compare(ctx, [a.toUpperCase(), b])).toEqual(ALREADY);
    expect(sent(h, buyer).length - before).toBe(1);
    expect(await compare(ctx, [a, c])).toMatchObject({ ok: true, status: "texted" });
    expect(sent(h, buyer).length - before).toBe(2);
    expect(await comparisonsOf(buyer)).toHaveLength(2);
  });

  it("sends nothing when the event is replayed, and refuses a replay after a row ran out", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    const [a = "", b = ""] = buyer.ids;
    await compare(contextFor(h, buyer), [a, b]);
    const texts = sent(h, buyer).length;
    expect(await compare(contextFor(h, buyer), [b, a])).toEqual(ALREADY);
    // The key is the cars' VINs, read from the rows, so a row that has run out is refused as
    // any car that is not kept is: nothing is sent either way.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ expiresAt: new Date(h.clock.now().getTime() - 1_000) })
        .where(eq(listings.id, a)),
    );
    expect(await compare(contextFor(h, buyer), [b, a])).toMatchObject({ ok: false });
    expect(sent(h, buyer)).toHaveLength(texts);
  });

  it("is one comparison for two rows of one car under two searches", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    const [a = "", b = ""] = buyer.ids;
    const twin = await twinRow(h, buyer, a);
    const ctx = contextFor(h, buyer);
    const before = sent(h, buyer).length;
    expect(await compare(ctx, [a, b])).toMatchObject({ ok: true, status: "texted" });
    expect(await compare(ctx, [b, twin])).toEqual(ALREADY);
    expect(sent(h, buyer).length - before).toBe(1);
    expect(await comparisonsOf(buyer)).toHaveLength(1);
  });

  it("reports a comparison that failed, on a replay, as not sent, and sends nothing", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    h.messaging.mode = "refuse";
    expect(await compare(contextFor(h, buyer), buyer.ids)).toMatchObject({
      ok: false,
      status: "not_sent",
    });
    h.messaging.mode = "ok";
    const texts = sent(h, buyer).length;
    expect(await compare(contextFor(h, buyer), buyer.ids)).toMatchObject({
      ok: false,
      status: "not_sent",
    });
    expect(sent(h, buyer)).toHaveLength(texts);
  });

  it("sends one text for two calls in one answer of the model, through the runner", async () => {
    const ask = "compare these two twice";
    const ids: string[] = [];
    const h = harness(database, {
      script: byBuyerText(
        {
          [ask]: (_request, outputs) =>
            outputs.length === 0
              ? [
                  call("compare_cars", { listing_ids: ids }),
                  call("compare_cars", { listing_ids: [...ids].reverse() }),
                ]
              : undefined,
        },
        (_request, outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Hello.", finished: true })]
            : undefined,
      ),
    });
    const buyer = await buyerWithCars(h, "plus");
    ids.push(...buyer.ids.slice(0, 2));
    const before = sent(h, buyer).length;
    await h.text(buyer.phone, ask);
    expect(sent(h, buyer).length - before).toBe(1);
    const outputs = toolOutputs(h.model.requests.at(-1) as never);
    expect(outputs).toHaveLength(2);
    expect(outputs[0]).toMatchObject({ ok: true, status: "texted" });
    expect(outputs[1]).toEqual(ALREADY);
  });

  it("sends nothing at the run's cap on texts, and records nothing", async () => {
    const ask = "say three things and then compare";
    const ids: string[] = [];
    const reply = (text: string) => call("reply_to_customer", { text, finished: false });
    const h = harness(database, {
      script: byBuyerText(
        {
          [ask]: (_request, outputs) =>
            outputs.length === 0
              ? [
                  reply("One."),
                  reply("Two."),
                  reply("Three."),
                  call("compare_cars", { listing_ids: ids }),
                ]
              : undefined,
        },
        (_request, outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Hello.", finished: true })]
            : undefined,
      ),
    });
    const buyer = await buyerWithCars(h, "plus");
    ids.push(...buyer.ids.slice(0, 2));
    const before = sent(h, buyer).length;
    await h.text(buyer.phone, ask);
    expect(sent(h, buyer).slice(before)).toEqual(["One.", "Two.", "Three."]);
    const outputs = toolOutputs(h.model.requests.at(-1) as never);
    expect(outputs.at(-1)).toEqual({
      ok: false,
      error: "no more texts can go to the buyer in this run. Stop here.",
    });
    expect(await comparisonsOf(buyer)).toEqual([]);
  });

  it("sends the comparison again in a new event", async () => {
    const ask = "compare them";
    const ids: string[] = [];
    const h = harness(database, {
      script: byBuyerText(
        {
          [ask]: (_request, outputs) =>
            outputs.length === 0 ? [call("compare_cars", { listing_ids: ids })] : undefined,
        },
        (_request, outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "Hello.", finished: true })]
            : undefined,
      ),
    });
    const buyer = await buyerWithCars(h, "plus");
    ids.push(...buyer.ids.slice(0, 2));
    const before = sent(h, buyer).length;
    await h.text(buyer.phone, ask);
    h.clock.advanceMinutes(5);
    await h.text(buyer.phone, ask);
    expect(sent(h, buyer).length - before).toBe(2);
    expect(await comparisonsOf(buyer)).toHaveLength(2);
  });
});

describe("a free buyer", () => {
  const OFFERED = {
    ok: true,
    status: "plus_offered",
    note: "Side-by-side comparisons are part of Plus, and the buyer is on the free plan, so nothing was compared. Code has texted the buyer that, with the Plus offer and its link. Do not repeat it, do not write a web address, and do not call upgrade_to_plus as well. You may still give a one-line opinion on the cars in your own words, with no figure of either.",
  };

  it("is texted the Plus offer with a checkout made for them, and nothing is compared", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "free");
    const answer = await compare(contextFor(h, buyer), buyer.ids.slice(0, 2));
    expect(answer).toEqual(OFFERED);
    const checkout = fake(h).checkouts.at(-1);
    expect(checkout?.customerRef).toBe(buyer.scope.customerId);
    expect(sent(h, buyer).at(-1)).toBe(
      comparisonOfferText(h.ambaron.config).replace(LINK, checkout?.url ?? ""),
    );
    // The words, as the buyer reads them with the default settings.
    expect(comparisonOfferText(h.ambaron.config)).toBe(
      `Side-by-side comparisons of your cars are part of Plus. With Plus you get two checks a day instead of one, up to five searches at once, and five times the messages. It's $20 a month, and you can cancel anytime by texting "manage plan". Start here: ${LINK}`,
    );
    expect(await comparisonsOf(buyer)).toEqual([]);
    expect(JSON.stringify(answer)).not.toMatch(/\d|\$/);
  });

  it("reads no car: ids that are nobody's, or another buyer's, get the same offer", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const someone = await buyerWithCars(h, "plus");
    const buyer = await buyerWithCars(h, "free");
    expect(await compare(contextFor(h, buyer), [randomUUID(), randomUUID()])).toEqual(OFFERED);
    const again = contextFor(h, buyer, {}, randomUUID());
    expect(await compare(again, someone.ids.slice(0, 2))).toEqual(OFFERED);
    expect(sent(h, someone).filter((body) => body.startsWith("Side"))).toEqual([]);
  });

  it("makes no query of the listings at all: the run role may not read them, and the offer still goes", async () => {
    // A database of its own, since the run role's right to read the listings is taken away.
    const own = await freshDatabase();
    try {
      const h = harness(own, { script: replyOnce("Hello.") });
      const free = await buyerWithCars(h, "free");
      const plus = await buyerWithCars(h, "plus");
      await systemRun(h.ambaron.db, (tx) =>
        tx.execute(sql`REVOKE SELECT ON listings FROM ambaron_app`),
      );
      expect(await compare(contextFor(h, free), free.ids.slice(0, 2))).toEqual(OFFERED);
      // The control: a Plus buyer's comparison reads the listings, and so now fails.
      expect(await compare(contextFor(h, plus), plus.ids.slice(0, 2))).toEqual({
        ok: false,
        error: "the tool failed. Do not try it again in this run.",
      });
    } finally {
      await own.close();
    }
  });

  it("is sent the comparison's offer once in an event, however many calls, and again in a later one", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "free");
    const [a = "", b = "", c = ""] = buyer.ids;
    const ctx = contextFor(h, buyer);
    const before = sent(h, buyer).length;
    expect(await compare(ctx, [a, b])).toEqual(OFFERED);
    expect(await compare(ctx, [a, c])).toEqual(OFFERED);
    // A replay of the event sends nothing either.
    expect(await compare(contextFor(h, buyer), [b, c])).toEqual(OFFERED);
    expect(sent(h, buyer).length - before).toBe(1);
    expect(await offersOf(h, buyer)).toHaveLength(1);
    expect(fake(h).checkouts).toHaveLength(1);
    const later = contextFor(h, buyer, {}, randomUUID());
    expect(await compare(later, [a, b])).toEqual(OFFERED);
    expect(sent(h, buyer).length - before).toBe(2);
  });

  it("answers a replay from what became of the offer, and sends a failed one nothing more", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "free");
    const pair = buyer.ids.slice(0, 2);
    h.messaging.mode = "refuse";
    expect(await compare(contextFor(h, buyer), pair)).toMatchObject({
      ok: false,
      status: "not_sent",
    });
    h.messaging.mode = "ok";
    const texts = sent(h, buyer).length;
    expect(await compare(contextFor(h, buyer), pair)).toMatchObject({
      ok: false,
      status: "not_sent",
    });
    expect(sent(h, buyer)).toHaveLength(texts);
  });

  it("answers a later call from the offer already sent, even once the run has used up its texts", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "free");
    const ctx = contextFor(h, buyer);
    expect(await compare(ctx, buyer.ids.slice(0, 2))).toEqual(OFFERED);
    ctx.textsTried = MAX_TEXTS_PER_RUN;
    const texts = sent(h, buyer).length;
    expect(await compare(ctx, buyer.ids.slice(1, 3))).toEqual(OFFERED);
    expect(sent(h, buyer)).toHaveLength(texts);
    // A recorded offer still waiting is left to housekeeping when the run may not text, and is
    // reported as going out, not as never sent.
    const other = await buyerWithCars(h, "free");
    const held = Object.create(h.ambaron.outbox) as ToolContext["outbox"];
    held.dispatch = async () => ({ status: "skipped" });
    expect(
      await compare(contextFor(h, other, { outbox: held }), other.ids.slice(0, 2)),
    ).toMatchObject({ ok: true, status: "in_progress" });
    const capped = contextFor(h, other, { textsTried: MAX_TEXTS_PER_RUN });
    expect(await compare(capped, other.ids.slice(0, 2))).toMatchObject({
      ok: true,
      status: "in_progress",
    });
  });

  it("leaves upgrade_to_plus as it was: a model that calls both tools sends both, and is told not to", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "free");
    const ctx = contextFor(h, buyer);
    const answer = await compare(ctx, buyer.ids.slice(0, 2));
    expect(String(answer.note)).toContain("do not call upgrade_to_plus as well");
    expect(await executeTool(ctx, "upgrade_to_plus", "{}")).toMatchObject({
      ok: true,
      status: "sent",
    });
    expect(await offersOf(h, buyer)).toHaveLength(2);
  });

  it("says why no offer went out when payments are not connected, and as the first text of a thread", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "free");
    expect(
      await compare(contextFor(h, buyer, { plans: undefined }), buyer.ids.slice(0, 2)),
    ).toEqual({
      ok: false,
      error:
        "Side-by-side comparisons are part of Plus, and the buyer is on the free plan, so nothing was compared. No offer was texted: payments are not connected, so Plus cannot be bought or changed yet. Tell the buyer.",
    });
    const quiet = harness(database, { script: byBuyerText({}) });
    const first = await buyerWithCars(quiet, "free", [MAZDA, TOYOTA], false);
    expect(await compare(contextFor(quiet, first), first.ids)).toEqual(LINK_REPLY_FIRST);
    expect(sent(quiet, first)).toEqual([]);
    expect(fake(quiet).checkouts).toEqual([]);
  });

  it("is offered no Plus beside a subscription whose payment is overdue: no checkout and no text", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "free");
    const cus = await h.ambaron.billing.providerCustomerFor(buyer.scope.customerId);
    fake(h).present.set(cus, {
      plan: "free",
      providerSubscriptionId: "sub_due1",
      status: "unpaid",
    });
    expect(await h.ambaron.billing.refresh(buyer.scope.customerId)).toBe(true);
    const texts = sent(h, buyer).length;
    expect(await compare(contextFor(h, buyer), buyer.ids.slice(0, 2))).toEqual({
      ok: false,
      error:
        "Side-by-side comparisons are part of Plus, and the buyer is on the free plan, so nothing was compared. No offer was texted: the buyer has a Plus subscription whose payment is overdue, so no new one is sold. Use manage_plan: on their account page they can change the card or cancel it.",
    });
    expect(fake(h).checkouts).toEqual([]);
    expect(sent(h, buyer)).toHaveLength(texts);
    expect(await offersOf(h, buyer)).toEqual([]);
  });

  it("compares for a buyer whose payment Stripe is retrying, as for any Plus buyer, with no offer and no checkout", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "free");
    const cus = await h.ambaron.billing.providerCustomerFor(buyer.scope.customerId);
    fake(h).present.set(cus, {
      plan: "plus",
      providerSubscriptionId: "sub_retry1",
      status: "active",
    });
    expect(await h.ambaron.billing.refresh(buyer.scope.customerId)).toBe(true);
    fake(h).present.set(cus, {
      plan: "plus",
      providerSubscriptionId: "sub_retry1",
      status: "past_due",
    });
    expect(await h.ambaron.billing.refresh(buyer.scope.customerId)).toBe(true);
    expect(await compare(contextFor(h, buyer), buyer.ids.slice(0, 2))).toMatchObject({
      ok: true,
      status: "texted",
    });
    expect(sent(h, buyer).at(-1)?.startsWith("Side by side:\n\n")).toBe(true);
    expect(fake(h).checkouts).toEqual([]);
    expect(await offersOf(h, buyer)).toEqual([]);
  });

  it("gets the comparison in the next event once they are on Plus", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "free");
    const pair = buyer.ids.slice(0, 2);
    expect(await compare(contextFor(h, buyer), pair)).toEqual(OFFERED);
    await setPlan(h, buyer.scope, "plus");
    const later = contextFor(h, buyer, {}, randomUUID());
    expect(await compare(later, pair)).toMatchObject({ ok: true, status: "texted" });
    expect(sent(h, buyer).at(-1)?.startsWith("Side by side:\n\n")).toBe(true);
  });
});

describe("a comparison held to the buyer's plan when it is sent", () => {
  /** The buyer's outbox with its sends held back: a text is recorded and stays approved. */
  function paused(h: Harness): ToolContext["outbox"] {
    const outbox = Object.create(h.ambaron.outbox) as ToolContext["outbox"];
    outbox.dispatch = async () => ({ status: "skipped" });
    return outbox;
  }

  async function onlyComparison(buyer: Buyer) {
    const [comparison, ...others] = await comparisonsOf(buyer);
    expect(others).toEqual([]);
    if (!comparison) {
      throw new Error("a comparison should have been recorded");
    }
    return comparison;
  }

  const statusOf = async (buyer: Buyer, id: string) => {
    const [row] = await buyer.scope.run((tx) =>
      tx
        .select({ status: actions.status, error: actions.error })
        .from(actions)
        .where(eq(actions.id, id)),
    );
    return row;
  };

  it("is never sent to a buyer who left Plus after it was recorded, when the event is tried again", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    const pair = buyer.ids.slice(0, 2);
    const held = await compare(contextFor(h, buyer, { outbox: paused(h) }), pair);
    expect(held).toMatchObject({ ok: true, status: "in_progress" });
    const comparison = await onlyComparison(buyer);
    expect((comparison.payload as { needs?: string }).needs).toBe("comparisons");
    await setPlan(h, buyer.scope, "free");
    const texts = sent(h, buyer).length;
    // The same event again: the plan is read under the lock before the recorded text is
    // found, so it is not sent and the buyer is offered Plus instead.
    expect(await compare(contextFor(h, buyer), pair)).toMatchObject({
      ok: true,
      status: "plus_offered",
    });
    expect(sent(h, buyer).slice(texts)).toEqual([
      comparisonOfferText(h.ambaron.config).replace(LINK, fake(h).checkouts.at(-1)?.url ?? ""),
    ]);
    // Housekeeping's sweep then finds it waiting, and the outbox refuses it from the plan.
    h.clock.advanceMinutes(5);
    await h.ambaron.outbox.sweepApproved();
    expect(await statusOf(buyer, comparison.id)).toEqual({
      status: "failed",
      error: PLAN_LACKS_FEATURE,
    });
    expect(sent(h, buyer).some((body) => body.startsWith("Side by side:"))).toBe(false);
  });

  it("is refused by the outbox itself, whoever sends it, and goes out while the buyer is still on Plus", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    await compare(contextFor(h, buyer, { outbox: paused(h) }), buyer.ids.slice(0, 2));
    const first = await onlyComparison(buyer);
    await setPlan(h, buyer.scope, "free");
    expect(await h.ambaron.outbox.dispatch(buyer.scope, first.id)).toMatchObject({
      status: "failed",
    });
    expect(await statusOf(buyer, first.id)).toMatchObject({ error: PLAN_LACKS_FEATURE });

    // On Plus, a comparison held back and sent later by the sweep goes out with its flags.
    const other = await buyerWithCars(h, "plus");
    await compare(contextFor(h, other, { outbox: paused(h) }), other.ids.slice(0, 2));
    const second = await onlyComparison(other);
    h.clock.advanceMinutes(5);
    await h.ambaron.outbox.sweepApproved();
    expect(await statusOf(other, second.id)).toMatchObject({ status: "sent" });
    expect(sent(h, other).at(-1)).toContain("Flags: dealer fee not listed");
  });

  it("fails closed in an outbox given no plan settings", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerWithCars(h, "plus");
    await compare(contextFor(h, buyer, { outbox: paused(h) }), buyer.ids.slice(0, 2));
    const comparison = await onlyComparison(buyer);
    const deps = (h.ambaron.outbox as unknown as { deps: OutboxDeps }).deps;
    const blind = new Outbox({ ...deps, planSettings: undefined });
    expect(await blind.dispatch(buyer.scope, comparison.id)).toMatchObject({ status: "failed" });
    expect(await statusOf(buyer, comparison.id)).toMatchObject({ error: PLAN_LACKS_FEATURE });
  });
});
