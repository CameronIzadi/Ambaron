// The out-the-door line on a card (docs/estimate.md, "The card and the tool"): the outbox works
// it out when it writes the card, from the stored row and the ZIP code of the row's own search,
// at the outbox's clock, and stores none of it. The figures below were worked by hand from the
// table in docs/estimate.md, so a change to the arithmetic or the wording shows here.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { listings, searches } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { dealerStateOf, storedCarCardLines } from "../src/estimate/listing.js";
import { cleanListing } from "../src/listings/desk.js";
import { storeListings } from "../src/listings/store.js";
import { type CardFacts, cardText } from "../src/listings/wording.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";
import { DOT, visorRow } from "./listing-fixtures.js";
import { setPlan } from "./search-helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const WORDS = "Want a closer look at any of these?";

/** A greeted buyer with one running search from this ZIP code. */
async function buyerAt(h: Harness, postalCode: string) {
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
  return { phone, scope, conversationId, searchId: search?.id ?? "" };
}

type Buyer = Awaited<ReturnType<typeof buyerAt>>;

/** One car stored for the buyer's search, from a Visor row with these fields. */
async function storedCar(h: Harness, buyer: Buyer, over: Record<string, unknown>) {
  const now = h.clock.now();
  const car = cleanListing(visorRow(over), { provider: "visor", now, photosMinForReal: 4 });
  if (!car) {
    throw new Error("the fixture did not clean");
  }
  const [row] = await buyer.scope.run((tx) =>
    storeListings(tx, buyer.scope.customerId, buyer.searchId, [car], now),
  );
  return row?.id ?? "";
}

/** Sends a text with these cars and returns the lines of each card, as the buyer read them. */
async function cardsSent(
  h: Harness,
  buyer: Buyer,
  items: { listing: string; gone?: boolean; drop?: boolean }[],
): Promise<string[][]> {
  const { action } = await buyer.scope.run((tx) =>
    h.ambaron.outbox.record(tx, {
      customerId: buyer.scope.customerId,
      kind: "message.send",
      idempotencyKey: `cards-${Math.random()}`,
      payload: { conversationId: buyer.conversationId, body: WORDS, cars: { items } },
      status: "approved",
      grant: allowMessageToCustomer(),
    }),
  );
  const result = await h.ambaron.outbox.dispatch(buyer.scope, action.id);
  expect(result.status).toBe("sent");
  const body = h.messaging.bodies(buyer.phone).at(-1) ?? "";
  expect(body.endsWith(`\n\n${WORDS}`)).toBe(true);
  return body
    .slice(0, -`\n\n${WORDS}`.length)
    .split("\n\n")
    .map((card) => card.split("\n"));
}

/** The one card of a text with one car, sent for a car stored with these fields. */
async function oneCard(h: Harness, buyer: Buyer, over: Record<string, unknown>) {
  const id = await storedCar(h, buyer, over);
  const [card] = await cardsSent(h, buyer, [{ listing: id }]);
  return card ?? [];
}

const estimateLinesOf = (card: readonly string[]) =>
  card.filter(
    (line) =>
      line.startsWith("Out the door:") ||
      line.startsWith("With state sales tax:") ||
      line === "Local taxes and fees not included",
  );

const CAR = { price: 30_000, price_with_fees: 30_000, estimated_dealer_fees: null };

describe("the out-the-door line on a card a Florida buyer gets for a Florida dealer", () => {
  it("carries the dealer's own fee when the price with fees discloses it", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    // $30,000 + $799 + 6% of $30,799 ($1,848) + 1% of $5,000 ($50) + $80 to $391.
    const card = await oneCard(h, buyer, {
      ...CAR,
      price_with_fees: 30_799,
      fee_disclosure: "itemized",
    });
    expect(estimateLinesOf(card)).toEqual(["Out the door: about $32,800 to $33,100"]);
  });

  it("carries the typical Florida range when the dealer does not disclose its fee", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    // The contract's worked example: $32,990 to $33,619.
    const card = await oneCard(h, buyer, { ...CAR, fee_disclosure: "not_disclosed" });
    expect(estimateLinesOf(card)).toEqual(["Out the door: about $33,000 to $33,600"]);
    // A disclosure the provider does not document counts as none given.
    const odd = await oneCard(h, buyer, { ...CAR, fee_disclosure: null });
    expect(estimateLinesOf(odd)).toEqual(["Out the door: about $33,000 to $33,600"]);
  });

  it("carries no dealer's fee when the dealer charges none", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    // $30,000 + $1,800 + $50 + $80 to $391.
    const card = await oneCard(h, buyer, { ...CAR, fee_disclosure: "no_dealer_fees" });
    expect(estimateLinesOf(card)).toEqual(["Out the door: about $31,900 to $32,200"]);
    const included = await oneCard(h, buyer, { ...CAR, fee_disclosure: "included" });
    expect(estimateLinesOf(included)).toEqual(["Out the door: about $31,900 to $32,200"]);
  });

  it("goes straight after the price lines and before the comparison with similar cars", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    const id = await storedCar(h, buyer, {
      ...CAR,
      price_with_fees: 30_799,
      fee_disclosure: "itemized",
    });
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ similarMedian: 31_000, similarCount: 12 })
        .where(eq(listings.id, id)),
    );
    const [card] = await cardsSent(h, buyer, [{ listing: id }]);
    expect(card?.slice(0, 6)).toEqual([
      "2025 Mazda CX-5 2.5 S Select",
      `$30,000${DOT}18,612 miles`,
      "$30,799 with dealer fees",
      "Out the door: about $32,800 to $33,100",
      "About $1,000 under similar cars",
      `Red${DOT}Example Mazda`,
    ]);
  });

  it.each(["Florida", "fl", " FL ", "FLORIDA"])(
    "reads a dealer's state of %j as Florida",
    async (state) => {
      const h = harness(database, { script: replyOnce("Hello.") });
      const buyer = await buyerAt(h, "33101");
      const id = await storedCar(h, buyer, { ...CAR, fee_disclosure: "no_dealer_fees" });
      // Written as the owner role, so the stored value is exactly this, untrimmed.
      await systemRun(h.ambaron.db, (tx) =>
        tx.update(listings).set({ dealerState: state }).where(eq(listings.id, id)),
      );
      const [card] = await cardsSent(h, buyer, [{ listing: id }]);
      expect(estimateLinesOf(card ?? [])).toEqual(["Out the door: about $31,900 to $32,200"]);
    },
  );

  it("uses the rates in force when the card is sent: Broward's 2027 surtax from 1 January", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    // 33301 is Fort Lauderdale, all in Broward: 1% in 2026, 1.25% from 2027.
    const buyer = await buyerAt(h, "33301");
    const id = await storedCar(h, buyer, {
      ...CAR,
      price: 30_010,
      price_with_fees: 30_010,
      fee_disclosure: "no_dealer_fees",
    });
    // $30,010 + $1,801 + $50 + $80 to $391: $31,941 to $32,252.
    const [before] = await cardsSent(h, buyer, [{ listing: id }]);
    expect(estimateLinesOf(before ?? [])).toEqual(["Out the door: about $31,900 to $32,300"]);
    // Midnight on 1 January 2027 in Florida. The row is kept alive past its usual end, so the
    // same stored row is sent again: nothing of the first card's estimate was kept.
    const newYear = new Date("2027-01-01T05:00:00.000Z");
    h.clock.advanceMinutes((newYear.getTime() - h.clock.now().getTime()) / 60_000);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ expiresAt: new Date("2027-02-01T00:00:00.000Z") })
        .where(eq(listings.id, id)),
    );
    // The surtax is now $63 (1.25% of $5,000): $31,954 to $32,265.
    const [after] = await cardsSent(h, buyer, [{ listing: id }]);
    expect(estimateLinesOf(after ?? [])).toEqual(["Out the door: about $32,000 to $32,300"]);
  });
});

describe("the tax-only lines, and none", () => {
  it("gives a Florida buyer the two tax-only lines for a dealer in Georgia", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    const card = await oneCard(h, buyer, { ...CAR, state: "GA", fee_disclosure: "itemized" });
    // Florida's 6% alone: $31,800.
    expect(estimateLinesOf(card)).toEqual([
      "With state sales tax: about $31,800",
      "Local taxes and fees not included",
    ]);
    expect(card[2]).toBe("With state sales tax: about $31,800");
    expect(card[3]).toBe("Local taxes and fees not included");
  });

  it("gives a Florida buyer the tax-only lines when the dealer's state is missing or unread", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    for (const state of [null, "", "Fla", "F L"]) {
      const id = await storedCar(h, buyer, CAR);
      await systemRun(h.ambaron.db, (tx) =>
        tx.update(listings).set({ dealerState: state }).where(eq(listings.id, id)),
      );
      const [card] = await cardsSent(h, buyer, [{ listing: id }]);
      expect(estimateLinesOf(card ?? []), String(state)).toEqual([
        "With state sales tax: about $31,800",
        "Local taxes and fees not included",
      ]);
    }
  });

  it("gives a Texas buyer the tax-only lines at Texas's rate, whatever the dealer's state", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "75201");
    // 6.25% of $30,000 is $1,875: $31,875, to the nearest $100.
    const card = await oneCard(h, buyer, CAR);
    expect(estimateLinesOf(card)).toEqual([
      "With state sales tax: about $31,900",
      "Local taxes and fees not included",
    ]);
  });

  it("gives a Georgia buyer none, and the card reads as it did before", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "30303");
    const card = await oneCard(h, buyer, CAR);
    expect(estimateLinesOf(card)).toEqual([]);
    expect(card.slice(0, 3)).toEqual([
      "2025 Mazda CX-5 2.5 S Select",
      `$30,000${DOT}18,612 miles`,
      `Red${DOT}Example Mazda`,
    ]);
  });

  it("gives a car with no price none", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    for (const price of [null, 0]) {
      const card = await oneCard(h, buyer, { price, price_with_fees: null });
      expect(estimateLinesOf(card), String(price)).toEqual([]);
    }
  });
});

describe("which cards carry it", () => {
  it("puts none on the one-line card of a car that is no longer listed", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    const id = await storedCar(h, buyer, CAR);
    const [card] = await cardsSent(h, buyer, [{ listing: id, gone: true }]);
    expect(card).toEqual(["2025 Mazda CX-5 2.5 S Select at Example Mazda is no longer listed."]);
  });

  it("puts it on a price drop's card, after the drop line, at the price now", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    const id = await storedCar(h, buyer, { ...CAR, fee_disclosure: "no_dealer_fees" });
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ status: "shown", shownAt: h.clock.now(), shownSeq: 1, shownPrice: 31_000 })
        .where(eq(listings.id, id)),
    );
    const [card] = await cardsSent(h, buyer, [{ listing: id, drop: true }]);
    expect(card?.slice(1, 4)).toEqual([
      `$30,000${DOT}18,612 miles`,
      "Down $1,000 from $31,000",
      "Out the door: about $31,900 to $32,200",
    ]);
  });

  it("works each car of a text out for its own search's ZIP code", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    const florida = await storedCar(h, buyer, { ...CAR, fee_disclosure: "no_dealer_fees" });
    const [texas] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .insert(searches)
        .values({ customerId: buyer.scope.customerId, postalCode: "75201", status: "active" })
        .returning({ id: searches.id }),
    );
    const other = await storedCar(h, { ...buyer, searchId: texas?.id ?? "" }, CAR);
    const cards = await cardsSent(h, buyer, [{ listing: florida }, { listing: other }]);
    expect(cards.map(estimateLinesOf)).toEqual([
      ["Out the door: about $31,900 to $32,200"],
      ["With state sales tax: about $31,900", "Local taxes and fees not included"],
    ]);
  });
});

describe("the all-in line of a far-away car (long distance)", () => {
  const allInOf = (card: readonly string[]) =>
    card.filter((line) => line.startsWith("All in, with shipping:"));

  it("replaces the out-the-door line on a Florida buyer's card for a Florida dealer from 150 miles, in its place", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    // $30,000 + $1,800 + $50 + $80 to $391, and $450 to $850 for 352 miles: $32,380 to $33,091.
    const card = await oneCard(h, buyer, {
      ...CAR,
      fee_disclosure: "no_dealer_fees",
      city: "Jacksonville",
      distance_miles: 352,
    });
    expect(card.slice(1, 5)).toEqual([
      `$30,000${DOT}18,612 miles`,
      "All in, with shipping: about $32,400 to $33,100",
      `Red${DOT}Example Mazda`,
      `352 miles away${DOT}listed today`,
    ]);
    expect(estimateLinesOf(card)).toEqual([]);
  });

  it("is not on the card of a car nearer than 150 miles, nor at a Georgia dealer far away", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    const near = await oneCard(h, buyer, {
      ...CAR,
      fee_disclosure: "no_dealer_fees",
      distance_miles: 149.4,
    });
    expect(allInOf(near)).toEqual([]);
    expect(estimateLinesOf(near)).toEqual(["Out the door: about $31,900 to $32,200"]);
    const georgia = await oneCard(h, buyer, {
      ...CAR,
      state: "GA",
      fee_disclosure: "itemized",
      distance_miles: 352,
    });
    expect(allInOf(georgia)).toEqual([]);
    expect(estimateLinesOf(georgia)).toEqual([
      "With state sales tax: about $31,800",
      "Local taxes and fees not included",
    ]);
  });

  it("follows the setting, and a Texas buyer's card for a far-away Florida dealer has none", async () => {
    const h = harness(database, {
      script: replyOnce("Hello."),
      settings: { SHIPPING_FROM_MILES: "400" },
    });
    const buyer = await buyerAt(h, "33101");
    const at352 = await oneCard(h, buyer, {
      ...CAR,
      fee_disclosure: "no_dealer_fees",
      distance_miles: 352,
    });
    expect(allInOf(at352)).toEqual([]);
    // 420 miles is past the setting, in the second band.
    const at420 = await oneCard(h, buyer, {
      ...CAR,
      fee_disclosure: "no_dealer_fees",
      distance_miles: 420,
    });
    expect(allInOf(at420)).toEqual(["All in, with shipping: about $32,400 to $33,100"]);
    const texan = await buyerAt(h, "75201");
    const texas = await oneCard(h, texan, { ...CAR, distance_miles: 420 });
    expect(allInOf(texas)).toEqual([]);
  });

  it("is on a price drop's card too, at the price now", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    const id = await storedCar(h, buyer, {
      ...CAR,
      fee_disclosure: "no_dealer_fees",
      distance_miles: 500,
    });
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ status: "shown", shownAt: h.clock.now(), shownSeq: 1, shownPrice: 31_000 })
        .where(eq(listings.id, id)),
    );
    const [card] = await cardsSent(h, buyer, [{ listing: id, drop: true }]);
    // $31,930 to $32,241, and $600 to $1,000 for 500 miles: $32,530 to $33,241.
    expect(card?.slice(1, 4)).toEqual([
      `$30,000${DOT}18,612 miles`,
      "Down $1,000 from $31,000",
      "All in, with shipping: about $32,500 to $33,200",
    ]);
  });

  it("gives a paying buyer's far-away card the all-in line and the same flags as the car nearby", async () => {
    const h = harness(database, { script: replyOnce("Hello.") });
    const buyer = await buyerAt(h, "33101");
    await setPlan(h, buyer.scope, "owner_small");
    // A dealer's own fee of $1,500, above the typical Florida range, and a price far under the
    // similar cars' median: two flags that read the price and the fee, which shipping must not
    // move.
    const facts = { ...CAR, price_with_fees: 31_500, fee_disclosure: "itemized" };
    const near = await storedCar(h, buyer, { ...facts, distance_miles: 20 });
    const far = await storedCar(h, buyer, { ...facts, distance_miles: 352 });
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(listings).set({ similarMedian: 40_000, similarCount: 12 }),
    );
    const [nearCard = [], farCard = []] = await cardsSent(h, buyer, [
      { listing: near },
      { listing: far },
    ]);
    const flagsOf = (card: readonly string[]) => card.filter((line) => line.startsWith("Flags: "));
    expect(flagsOf(farCard)).toEqual(flagsOf(nearCard));
    expect(flagsOf(farCard)).toEqual([
      "Flags: priced far under similar cars, dealer fee above the usual range",
    ]);
    // $30,000 + $1,500 + 6% of $31,500 ($1,890) + $50 + $80 to $391: $33,520 to $33,831, and
    // $450 to $850 for 352 miles: $33,970 to $34,681.
    expect(estimateLinesOf(nearCard)).toEqual(["Out the door: about $33,500 to $33,800"]);
    expect(farCard).toEqual([
      "2025 Mazda CX-5 2.5 S Select",
      `$30,000${DOT}18,612 miles`,
      "$31,500 with dealer fees",
      "All in, with shipping: about $34,000 to $34,700",
      "About $10,000 under similar cars",
      `Red${DOT}Example Mazda`,
      `352 miles away${DOT}listed today`,
      "Flags: priced far under similar cars, dealer fee above the usual range",
    ]);
  });
});

describe("the card's words, handed the lines", () => {
  const facts: CardFacts = {
    year: 2022,
    make: "Honda",
    model: "CR-V",
    trim: "EX",
    price: 25_480,
    priceWithFees: 26_279,
    miles: 31_204,
    similarMedian: 26_380,
    similarCount: 14,
    baseExteriorColor: "Gray",
    dealerName: "North Shore Honda",
    distanceMiles: 12,
    listedAt: null,
    photoUrl: "https://photos.example.test/1.jpg",
    pageUrl: null,
  };
  const options = { now: new Date("2026-11-29T15:00:00Z"), timezone: "America/New_York" };

  it("is the card as it was when given no lines", () => {
    const plain = cardText(facts, { ...options, withAddress: false });
    expect(cardText(facts, { ...options, withAddress: false, estimateLines: [] })).toBe(plain);
    expect(plain).toBe(
      [
        "2022 Honda CR-V EX",
        `$25,480${DOT}31,204 miles`,
        "$26,279 with dealer fees",
        "About $900 under similar cars",
        `Gray${DOT}North Shore Honda`,
        "12 miles away",
      ].join("\n"),
    );
  });

  it("puts the lines it is given after the price lines, as given", () => {
    expect(
      cardText(facts, {
        ...options,
        withAddress: false,
        dropFrom: 26_000,
        estimateLines: ["With state sales tax: about $27,000", "Local taxes and fees not included"],
      }).split("\n"),
    ).toEqual([
      "2022 Honda CR-V EX",
      `$25,480${DOT}31,204 miles`,
      "Down $520 from $26,000",
      "$26,279 with dealer fees",
      "With state sales tax: about $27,000",
      "Local taxes and fees not included",
      "About $900 under similar cars",
      `Gray${DOT}North Shore Honda`,
      "12 miles away",
    ]);
  });
});

describe("reading a stored row for its estimate", () => {
  const row = {
    price: 30_000,
    priceWithFees: 30_000,
    estimatedDealerFees: null,
    feeDisclosure: "no_dealer_fees",
    dealerState: "FL",
  };
  const at = new Date("2026-11-29T15:00:00Z");

  it("reads FL and Florida in any case, trimmed, as Florida, and nothing else", () => {
    for (const said of ["FL", "fl", " Fl ", "Florida", "FLORIDA", "\tflorida\n"]) {
      expect(dealerStateOf(said), JSON.stringify(said)).toBe("FL");
    }
    for (const said of [null, "", "GA", "Fla", "Fla.", "F L", "Floridaa", "FL, US"]) {
      expect(dealerStateOf(said), JSON.stringify(said)).not.toBe("FL");
    }
  });

  it("gives no line when the search's ZIP code is not known", () => {
    expect(storedCarCardLines(row, undefined, at)).toEqual([]);
    expect(storedCarCardLines(row, "33101", at)).toEqual([
      "Out the door: about $31,900 to $32,200",
    ]);
  });

  it("gives no line, and does not throw, for an amount the estimator refuses", () => {
    expect(storedCarCardLines({ ...row, price: 30_000.5 }, "33101", at)).toEqual([]);
    expect(storedCarCardLines({ ...row, price: -1 }, "33101", at)).toEqual([]);
  });

  it("reads the fee fields as the contract's rule does", () => {
    expect(
      storedCarCardLines(
        { ...row, feeDisclosure: "not_disclosed", estimatedDealerFees: 799 },
        "33101",
        at,
      ),
    ).toEqual(["Out the door: about $32,800 to $33,100"]);
    // A disclosure the provider does not document is no disclosure: the typical range.
    expect(storedCarCardLines({ ...row, feeDisclosure: "No_Dealer_Fees" }, "33101", at)).toEqual([
      "Out the door: about $33,000 to $33,600",
    ]);
  });
});
