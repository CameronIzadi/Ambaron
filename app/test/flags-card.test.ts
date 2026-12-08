// The line of red flags on a card (docs/listings.md, "Red flags"): for a buyer whose plan has
// them, every card that shows a car ends its facts with the line, worked out by the outbox from
// the stored row when it writes the card; a Free buyer's cards never carry it, nor any word of
// a plan; and nothing of it is stored. The check looks across customers, so each test has a
// database of its own.

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelRequest, ModelResponse } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { ALERT_NOTE_HEAD } from "../src/alerts/runner.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { listings, searches } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { cleanListing } from "../src/listings/desk.js";
import { markDropsPassed, markListingsShown, storeListings } from "../src/listings/store.js";
import { NO_PHOTOS_LINE } from "../src/listings/wording.js";
import { freshDatabase, type Harness, harness, newPhone, toolOutputs } from "./helpers.js";
import { DOT, visorRow } from "./listing-fixtures.js";
import {
  CRV,
  carsOf,
  checkFor,
  fakeListings,
  greetedBuyer,
  once,
  PAST_OVERLAP_MINUTES,
  runningSearch,
  says,
  searchesOf,
  searchScript,
  setPlan,
} from "./search-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const WORDS = "Want a closer look at any of these?";
const isFlags = (line: string) => line.startsWith("Flags: ");

/** What the alerts model answers: the first car of the note, once. */
function alertOrTalk(talk: ReturnType<typeof searchScript>) {
  return (request: ModelRequest, turn: number): ModelResponse => {
    if (!request.tools.some((tool) => tool.name === "send_alert")) {
      return (talk as (request: ModelRequest, turn: number) => ModelResponse)(request, turn);
    }
    if (toolOutputs(request).length > 0) {
      return { toolCalls: [] };
    }
    const note = request.messages.find(
      (message) => message.role === "user" && message.content.startsWith(ALERT_NOTE_HEAD),
    );
    const content = note?.role === "user" ? note.content : "";
    const marker = "within each kind of news:\n";
    const cars = JSON.parse(content.slice(content.indexOf(marker) + marker.length)) as {
      listing_id: string;
    }[];
    return {
      toolCalls: [
        call("send_alert", {
          listing_ids: cars.slice(0, 1).map((car) => car.listing_id),
          message: "This one came up.",
        }),
      ],
    };
  };
}

/** A greeted buyer with one running search from 33101, on the plan given. */
async function buyerOn(h: Harness, plan: "free" | "owner_small") {
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  await setPlan(h, scope, plan);
  const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId));
  const [search] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(searches)
      .values({ customerId: scope.customerId, postalCode: "33101", status: "active" })
      .returning({ id: searches.id }),
  );
  return { phone, scope, conversationId, searchId: search?.id ?? "" };
}

type Buyer = Awaited<ReturnType<typeof buyerOn>>;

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
  addresses = false,
): Promise<string[][]> {
  const { action } = await buyer.scope.run((tx) =>
    h.ambaron.outbox.record(tx, {
      customerId: buyer.scope.customerId,
      kind: "message.send",
      idempotencyKey: `cards-${Math.random()}`,
      payload: {
        conversationId: buyer.conversationId,
        body: WORDS,
        cars: { items, ...(addresses ? { addresses: true } : {}) },
      },
      status: "approved",
      grant: allowMessageToCustomer(),
    }),
  );
  const result = await h.ambaron.outbox.dispatch(buyer.scope, action.id);
  expect(result.status).toBe("sent");
  const body = h.messaging.bodies(buyer.phone).at(-1) ?? "";
  return body
    .slice(0, -`\n\n${WORDS}`.length)
    .split("\n\n")
    .map((card) => card.split("\n"));
}

/** A car with no flag but those its fields give: a clean title, a dealer that charges no fee. */
const PLAIN = {
  price: 25_000,
  price_with_fees: 25_000,
  previous_use: "personal",
  fee_disclosure: "no_dealer_fees",
  days_on_market: 3,
};

describe("the line on a card the outbox writes", () => {
  it("goes last among a paying buyer's car's facts: after where and when, before the address", async () => {
    const h = harness(database, { script: searchScript({}) });
    const buyer = await buyerOn(h, "owner_small");
    const id = await storedCar(h, buyer, { ...PLAIN, previous_use: "rental", days_on_market: 97 });
    const [card] = await cardsSent(h, buyer, [{ listing: id }], true);
    const at = card?.findIndex(isFlags) ?? -1;
    expect(card?.[at]).toBe("Flags: former rental, 97 days on the market");
    expect(card?.[at - 1]).toMatch(/^1 mile away/);
    expect(card?.[at + 1]).toBe("https://www.example-dealer.test/inventory/used-2025-mazda-cx-5");
    expect(card?.at(-1)).toBe("https://www.example-dealer.test/inventory/used-2025-mazda-cx-5");
  });

  it("comes before the line that says the dealer has no photos", async () => {
    const h = harness(database, { script: searchScript({}) });
    const buyer = await buyerOn(h, "owner_small");
    const id = await storedCar(h, buyer, { ...PLAIN, previous_use: "fleet", photo_urls: [] });
    const [card] = await cardsSent(h, buyer, [{ listing: id }]);
    expect(card?.slice(-2)).toEqual(["Flags: former fleet car", NO_PHOTOS_LINE]);
  });

  it("flags each brand word and each use as the provider writes it, through the desk's cleaning to the card", async () => {
    const h = harness(database, { script: searchScript({}) });
    const buyer = await buyerOn(h, "owner_small");
    const words = [
      ["salvage", "salvage title"],
      ["rebuilt", "rebuilt title"],
      ["lemon", "lemon-law title"],
      ["flood_fire_hail", "flood, fire, or hail title"],
      ["odometer", "odometer-brand title"],
      ["branded", "branded title"],
      ["unknown", "title not stated"],
      ["FLOOD_FIRE_HAIL", "flood, fire, or hail title"],
      ["Flood-Fire-Hail", "flood, fire, or hail title"],
    ] as const;
    const ids: string[] = [];
    for (const [title] of words) {
      ids.push(await storedCar(h, buyer, { ...PLAIN, title_status: title }));
    }
    // The cleaner turns the provider's underscores into spaces: that is what is stored.
    const [flood] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(listings)
        .where(eq(listings.id, ids[3] ?? "")),
    );
    expect(flood?.titleStatus).toBe("flood fire hail");
    const cards = await cardsSent(
      h,
      buyer,
      ids.map((listing) => ({ listing })),
    );
    expect(cards.map((card) => card.filter(isFlags))).toEqual(
      words.map(([, line]) => [`Flags: ${line}`]),
    );
    const uses: string[] = [];
    for (const use of ["rental", "Rental", "FLEET", " fleet "]) {
      uses.push(await storedCar(h, buyer, { ...PLAIN, previous_use: use }));
    }
    const used = await cardsSent(
      h,
      buyer,
      uses.map((listing) => ({ listing })),
    );
    expect(used.map((card) => card.filter(isFlags))).toEqual([
      ["Flags: former rental"],
      ["Flags: former rental"],
      ["Flags: former fleet car"],
      ["Flags: former fleet car"],
    ]);
  });

  it("names one, three, and three and how many more", async () => {
    const h = harness(database, { script: searchScript({}) });
    const buyer = await buyerOn(h, "owner_small");
    const one = await storedCar(h, buyer, { ...PLAIN, title_status: "unknown" });
    const three = await storedCar(h, buyer, {
      ...PLAIN,
      title_status: "rebuilt",
      previous_use: "rental",
      fee_disclosure: "not_disclosed",
    });
    const five = await storedCar(h, buyer, {
      ...PLAIN,
      title_status: "salvage",
      previous_use: "rental",
      days_on_market: 120,
      fee_disclosure: "not_disclosed",
    });
    // The recall answer is written as the owner role, as the check would.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ recallCount: 2, recallPark: true, recallsCheckedAt: h.clock.now() })
        .where(eq(listings.id, five)),
    );
    const cards = await cardsSent(h, buyer, [
      { listing: one },
      { listing: three },
      { listing: five },
    ]);
    expect(cards.map((card) => card.filter(isFlags))).toEqual([
      ["Flags: title not stated"],
      ["Flags: rebuilt title, former rental, dealer fee not listed"],
      [
        "Flags: salvage title, 2 recalls on this model year, with a park warning among them, former rental and 2 more",
      ],
    ]);
  });

  it("is on no card of a Free buyer's, and no card of theirs mentions a plan", async () => {
    const h = harness(database, { script: searchScript({}) });
    const buyer = await buyerOn(h, "free");
    const id = await storedCar(h, buyer, {
      ...PLAIN,
      title_status: "salvage",
      previous_use: "rental",
      days_on_market: 200,
      fee_disclosure: "not_disclosed",
    });
    const [card] = await cardsSent(h, buyer, [{ listing: id }], true);
    expect(card?.some(isFlags)).toBe(false);
    expect(card?.join("\n")).not.toMatch(/plus|flag|recall/i);
  });

  it("is decided when the card is written, by the plan then, not when the text was recorded", async () => {
    const h = harness(database, { script: searchScript({}) });
    const buyer = await buyerOn(h, "owner_small");
    const id = await storedCar(h, buyer, { ...PLAIN, previous_use: "rental" });
    const record = async () => {
      const { action } = await buyer.scope.run((tx) =>
        h.ambaron.outbox.record(tx, {
          customerId: buyer.scope.customerId,
          kind: "message.send",
          idempotencyKey: `split-${Math.random()}`,
          payload: {
            conversationId: buyer.conversationId,
            body: WORDS,
            cars: { items: [{ listing: id }] },
          },
          status: "approved",
          grant: allowMessageToCustomer(),
        }),
      );
      return action.id;
    };
    const send = async (actionId: string) => {
      expect((await h.ambaron.outbox.dispatch(buyer.scope, actionId)).status).toBe("sent");
      return h.messaging.bodies(buyer.phone).at(-1) ?? "";
    };
    // Recorded on a paid plan, sent once the buyer is on the free plan: no line.
    const onPlus = await record();
    await setPlan(h, buyer.scope, "free");
    expect(await send(onPlus)).not.toContain("Flags:");
    // Recorded on the free plan, sent once the buyer is on a paid plan: the line.
    const onFree = await record();
    await setPlan(h, buyer.scope, "owner_small");
    expect((await send(onFree)).split("\n").filter(isFlags)).toEqual(["Flags: former rental"]);
  });

  it("is on the next card once the buyer is on a paid plan, and off once they leave it, with no stored row changed", async () => {
    const h = harness(database, { script: searchScript({}) });
    const buyer = await buyerOn(h, "free");
    const id = await storedCar(h, buyer, { ...PLAIN, previous_use: "rental" });
    const before = await carsOf(h, buyer.searchId);
    const [free] = await cardsSent(h, buyer, [{ listing: id }]);
    expect(free?.some(isFlags)).toBe(false);
    await setPlan(h, buyer.scope, "owner_small");
    const [plus] = await cardsSent(h, buyer, [{ listing: id }]);
    expect(plus?.filter(isFlags)).toEqual(["Flags: former rental"]);
    await setPlan(h, buyer.scope, "free");
    const [again] = await cardsSent(h, buyer, [{ listing: id }]);
    expect(again?.some(isFlags)).toBe(false);
    // Nothing of the line is stored: the row is as it was but for what showing it changes.
    const strip = (rows: typeof before) =>
      rows.map(({ status: _s, shownAt: _a, shownSeq: _q, shownPrice: _p, ...rest }) => rest);
    expect(strip(await carsOf(h, buyer.searchId))).toEqual(strip(before));
  });

  it("says the price went up from the last price settled, which may be one the buyer was not told of", async () => {
    const h = harness(database, { script: searchScript({}) });
    const buyer = await buyerOn(h, "owner_small");
    const id = await storedCar(h, buyer, { ...PLAIN, price: 28_618, price_with_fees: 28_618 });
    await buyer.scope.run((tx) =>
      markListingsShown(tx, [{ id, price: 28_618, seq: 1 }], h.clock.now()),
    );
    // A drop to $27,618 that an alert left out: settled without the buyer being told.
    const setPrice = (price: number) =>
      systemRun(h.ambaron.db, (tx) =>
        tx.update(listings).set({ price, priceWithFees: price }).where(eq(listings.id, id)),
      );
    await setPrice(27_618);
    await buyer.scope.run((tx) => markDropsPassed(tx, [id]));
    await setPrice(28_118);
    const [card] = await cardsSent(h, buyer, [{ listing: id }]);
    // $500 above the settled price and still under what the buyer was shown: true as worded.
    expect(card?.filter(isFlags)).toEqual(["Flags: price went up $500"]);
    expect(card?.join("\n")).not.toMatch(/since I showed/);
  });

  it("is on a paying buyer's price-drop card, and never on the card of a car no longer listed", async () => {
    const h = harness(database, { script: searchScript({}) });
    const buyer = await buyerOn(h, "owner_small");
    const dropped = await storedCar(h, buyer, { ...PLAIN, previous_use: "rental", price: 24_000 });
    const gone = await storedCar(h, buyer, { ...PLAIN, previous_use: "rental" });
    await buyer.scope.run((tx) =>
      markListingsShown(
        tx,
        [
          { id: dropped, price: 25_000, seq: 1 },
          { id: gone, price: 25_000, seq: 2 },
        ],
        h.clock.now(),
      ),
    );
    const [drop, left] = await cardsSent(h, buyer, [
      { listing: dropped, drop: true },
      { listing: gone, gone: true },
    ]);
    expect(drop?.slice(1, 3)).toEqual([`$24,000${DOT}18,612 miles`, "Down $1,000 from $25,000"]);
    // The price went down, so the flag of a price that went up cannot hold.
    expect(drop?.filter(isFlags)).toEqual(["Flags: former rental"]);
    expect(left).toEqual(["2025 Mazda CX-5 2.5 S Select at Example Mazda is no longer listed."]);
  });

  it("is left off when the outbox is given no plan settings or no thresholds", async () => {
    const h = harness(database, { script: searchScript({}) });
    const buyer = await buyerOn(h, "owner_small");
    const id = await storedCar(h, buyer, { ...PLAIN, previous_use: "rental" });
    const { Outbox } = await import("../src/actions/outbox.js");
    for (const extra of [{}, { planSettings: h.ambaron.config }, { flags: h.ambaron.config }]) {
      const outbox = new Outbox({
        db: h.ambaron.db,
        adapters: { messaging: h.messaging },
        vault: h.ambaron.vault,
        clock: h.clock,
        quietHours: { quietStartHour: 21, quietEndHour: 8 },
        photosMinForReal: 4,
        ...extra,
      });
      const { action } = await buyer.scope.run((tx) =>
        outbox.record(tx, {
          customerId: buyer.scope.customerId,
          kind: "message.send",
          idempotencyKey: `bare-${Math.random()}`,
          payload: {
            conversationId: buyer.conversationId,
            body: WORDS,
            cars: { items: [{ listing: id }] },
          },
          status: "approved",
          grant: allowMessageToCustomer(),
        }),
      );
      expect((await outbox.dispatch(buyer.scope, action.id)).status).toBe("sent");
      expect(h.messaging.bodies(buyer.phone).at(-1)).not.toContain("Flags:");
    }
  });
});

describe("every card that shows a car to a paying buyer", () => {
  it.each(["owner_small", "free"] as const)(
    "carries the line on a read-back and on show_matches for a %s buyer only",
    async (plan) => {
      {
        const h = harness(database, {
          script: searchScript({
            "find me a cr-v": once("save_search", CRV),
            "show me more": (_request, outputs) =>
              outputs.length === 0
                ? [call("show_matches", { search_id: SEARCH_ID.value, count: 3 })]
                : undefined,
          }),
        });
        const { phone, scope } = await greetedBuyer(h);
        await setPlan(h, scope, plan);
        await says(h, phone, "find me a cr-v");
        const readBack = h.messaging.bodies(phone).at(-1) ?? "";
        const [search] = await searchesOf(h, scope);
        SEARCH_ID.value = search?.id ?? "";
        await says(h, phone, "show me more");
        const matches = h.messaging.bodies(phone).at(-1) ?? "";
        expect(matches, plan).not.toBe(readBack);
        if (plan === "free") {
          expect(readBack).not.toContain("Flags:");
          expect(matches).not.toContain("Flags:");
          return;
        }
        // The stand-in's CR-Vs are all former rentals, at Florida dealers. The read-back's three
        // (a 2019, a 2024 and a 2021) were looked up at the save: the stand-in lists recalls for
        // each year, with a park warning among them for 2019 and 2021 only, so only those two
        // carry the recall flag. The 2019's and 2021's dealers give a fee, the 2024's none.
        expect(readBack.split("\n").filter(isFlags)).toEqual([
          "Flags: 3 recalls on this model year, with a park warning among them, former rental",
          "Flags: former rental",
          "Flags: 2 recalls on this model year, with a park warning among them, former rental",
        ]);
        // show_matches's cars were not looked up, since the save asks only for the read-back's.
        const matchFlags = matches.split("\n").filter(isFlags);
        expect(matchFlags.length).toBeGreaterThan(0);
        for (const line of matchFlags) {
          expect(line).toMatch(/^Flags: former rental/);
        }
      }
    },
  );

  it("carries the line on an alert's new car and on its price-drop card", async () => {
    const h = harness(database, { script: alertOrTalk(searchScript({})) });
    const { phone, scope } = await greetedBuyer(h);
    await setPlan(h, scope, "owner_small");
    h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
    const id = await runningSearch(h, scope);
    const car = fakeListings(h).add({
      year: 2021,
      make: "Honda",
      model: "CR-V",
      price: 26_000,
      price_with_fees: 26_000,
      previous_use: "rental",
    });
    const due = async () => {
      h.clock.advanceMinutes(1);
      await systemRun(h.ambaron.db, (tx) =>
        tx.update(searches).set({ nextCheckAt: h.clock.now() }).where(eq(searches.id, id)),
      );
      await checkFor(h).run();
      await h.ambaron.inlineQueue?.drain();
    };
    await due();
    const alert = h.messaging.bodies(phone).at(-1) ?? "";
    // Looked up at the check: the stand-in lists two campaigns for a 2021 CR-V, one with a
    // do-not-drive warning, so the card carries the recall flag.
    expect(alert.split("\n").filter(isFlags)).toEqual([
      "Flags: 2 recalls on this model year, with a park warning among them, former rental, dealer fee not listed",
    ]);
    fakeListings(h).setPrice(car.vin, 25_000);
    await due();
    const drop = h.messaging.bodies(phone).at(-1) ?? "";
    expect(drop).toContain("Down $1,000 from $26,000");
    expect(drop.split("\n").filter(isFlags)).toEqual([
      "Flags: 2 recalls on this model year, with a park warning among them, former rental, dealer fee not listed",
    ]);
  });

  it("carries no recall flag on an alert's car whose model year lists recalls with no park warning", async () => {
    const h = harness(database, { script: alertOrTalk(searchScript({})) });
    const { phone, scope } = await greetedBuyer(h);
    await setPlan(h, scope, "owner_small");
    h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
    const id = await runningSearch(h, scope);
    fakeListings(h).add({
      year: 2022,
      make: "Honda",
      model: "CR-V",
      price: 26_000,
      price_with_fees: 26_000,
      previous_use: "rental",
    });
    h.clock.advanceMinutes(1);
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(searches).set({ nextCheckAt: h.clock.now() }).where(eq(searches.id, id)),
    );
    await checkFor(h).run();
    await h.ambaron.inlineQueue?.drain();
    // The stand-in lists three campaigns for a 2022 CR-V and no warning among them: looked up
    // and stored, and no flag under FLAG_RECALLS=park_warning.
    const [row] = await carsOf(h, id);
    expect(row).toMatchObject({ recallCount: 3, recallPark: false });
    expect((h.messaging.bodies(phone).at(-1) ?? "").split("\n").filter(isFlags)).toEqual([
      "Flags: former rental, dealer fee not listed",
    ]);
  });

  it("carries the recall flag with no warning when FLAG_RECALLS is listed", async () => {
    const h = harness(database, { script: searchScript({}), settings: { FLAG_RECALLS: "listed" } });
    const buyer = await buyerOn(h, "owner_small");
    const id = await storedCar(h, buyer, PLAIN);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ recallCount: 3, recallPark: false, recallsCheckedAt: h.clock.now() })
        .where(eq(listings.id, id)),
    );
    const [card] = await cardsSent(h, buyer, [{ listing: id }]);
    expect(card?.filter(isFlags)).toEqual(["Flags: 3 recalls on this model year"]);
  });
});

/** The id the scripts above name, set by each test before the text that uses it. */
const SEARCH_ID = { value: "" };
