// Code's one offer to look across Florida, in a search's read-back (docs/searches.md, "The offer
// to look across Florida"): when it is made, which rests on the provider's own total; what it
// says, which rests on the cars code holds for the search; each of its forms word for word in the
// whole read-back; and that save_search and change_search make it with no second listing search.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import type { Database } from "../src/db/client.js";
import { RADIUS_MAX, type SearchFields } from "../src/searches/fields.js";
import { WIDER_ASK, widerOfferFor, widerOfferText } from "../src/searches/wider.js";
import { readBackText } from "../src/searches/wording.js";
import { freshDatabase, harness } from "./helpers.js";
import {
  fakeListings,
  greetedBuyer,
  once,
  says,
  searchesOf,
  searchScript,
} from "./search-helpers.js";

const SETTINGS = { WIDER_OFFER_UNDER: 3 };
const MIAMI = { postalCode: "33101", radiusMiles: 50 };
const OFFER_2_AT_50 =
  "Only 2 cars match within 50 miles. Want me to look across Florida? For a car far away at a Florida dealer, I show the all-in price with shipping.";

describe("whether the offer is made", () => {
  it("is made for a Florida buyer's search that matched fewer than the setting within less than the most", () => {
    for (const total of [0, 1, 2]) {
      expect(widerOfferFor(MIAMI, total, total, SETTINGS)).toEqual({
        held: total,
        radiusMiles: 50,
      });
    }
    expect(widerOfferFor({ postalCode: "32501", radiusMiles: 499 }, 0, 0, SETTINGS)).toEqual({
      held: 0,
      radiusMiles: 499,
    });
  });

  it("rests on the provider's total and says the cars held: a total of one whose row was dropped holds none", () => {
    expect(widerOfferFor(MIAMI, 1, 0, SETTINGS)).toEqual({ held: 0, radiusMiles: 50 });
    // Held cars never make an offer the total does not.
    expect(widerOfferFor(MIAMI, 3, 1, SETTINGS)).toBeUndefined();
  });

  it("is not made at or past the setting, and never with the setting at 0", () => {
    expect(widerOfferFor(MIAMI, 3, 3, SETTINGS)).toBeUndefined();
    expect(widerOfferFor(MIAMI, 40, 20, SETTINGS)).toBeUndefined();
    expect(widerOfferFor(MIAMI, 0, 0, { WIDER_OFFER_UNDER: 0 })).toBeUndefined();
    expect(widerOfferFor(MIAMI, 9, 9, { WIDER_OFFER_UNDER: 10 })).toEqual({
      held: 9,
      radiusMiles: 50,
    });
  });

  it("is not made for a search already at the most a search can reach", () => {
    expect(widerOfferFor({ ...MIAMI, radiusMiles: RADIUS_MAX }, 0, 0, SETTINGS)).toBeUndefined();
  });

  it("is never made for a buyer in another state, or a ZIP code the lookup does not know", () => {
    for (const postalCode of ["30303", "75201", "10001", "00000", "3310"]) {
      expect(
        widerOfferFor({ postalCode, radiusMiles: 50 }, 0, 0, SETTINGS),
        postalCode,
      ).toBeUndefined();
    }
  });

  it("is not made without the settings, nor for a total or a count that is not a count", () => {
    expect(widerOfferFor(MIAMI, 0, 0, undefined)).toBeUndefined();
    for (const count of [-1, 1.5, Number.NaN]) {
      expect(widerOfferFor(MIAMI, count, 0, SETTINGS), `total ${count}`).toBeUndefined();
      expect(widerOfferFor(MIAMI, 1, count, SETTINGS), `held ${count}`).toBeUndefined();
    }
  });
});

/** A search for a Forester under $26,000 around Miami, as stored. */
const FORESTER: SearchFields = {
  postalCode: "33101",
  makes: ["Subaru"],
  models: ["Forester"],
  trims: [],
  bodyTypes: [],
  yearMin: null,
  yearMax: null,
  inventory: ["used"],
  priceMax: 26_000,
  milesMax: null,
  colors: [],
  excludeColors: [],
  drivetrains: [],
  fuelTypes: [],
  transmissions: [],
  features: [],
  excludePreviousUse: [],
  radiusMiles: 50,
  wishes: "",
};

const HEAD = [
  "Watching for: used Subaru Forester.",
  "Under $26,000 before taxes and fees. Within 50 miles of 33101.",
  "I check once a day and text you when something is worth a look.",
].join("\n");

const readBack = (
  cars: number,
  total: number,
  held: number,
  extra: Partial<Parameters<typeof readBackText>[1]> = {},
) =>
  readBackText(FORESTER, {
    checksPerDay: 1,
    cars,
    change: false,
    widerOffer: widerOfferFor(FORESTER, total, held, SETTINGS),
    ...extra,
  });

describe("the offer's words in the read-back", () => {
  it("asks only, after the line that says nothing matches, when code holds no car", () => {
    expect(readBack(0, 0, 0)).toBe(
      [
        HEAD,
        "Nothing matches right now, so I will keep looking.",
        "Want me to look across Florida? For a car far away at a Florida dealer, I show the all-in price with shipping.",
      ].join("\n\n"),
    );
    expect(widerOfferText({ held: 0, radiusMiles: 50 })).toBe(WIDER_ASK);
  });

  it("says nothing of a count when the provider reported one match and its row was dropped", () => {
    // The review's case: a total of one, no usable row, so no card and no car held.
    expect(readBack(0, 1, 0)).toBe(
      [
        HEAD,
        "Nothing matches right now, so I will keep looking.",
        "Want me to look across Florida? For a car far away at a Florida dealer, I show the all-in price with shipping.",
      ].join("\n\n"),
    );
  });

  it("says one car matched, before the lead-in to its card", () => {
    expect(readBack(1, 1, 1)).toBe(
      [
        HEAD,
        "Only one car matches within 50 miles. Want me to look across Florida? For a car far away at a Florida dealer, I show the all-in price with shipping.",
        "Here is the newest match.",
      ].join("\n\n"),
    );
  });

  it("says how many matched, with the search's own radius, before the lead-in to the cards", () => {
    expect(readBack(2, 2, 2)).toBe(
      [HEAD, OFFER_2_AT_50, "Here are the newest matches."].join("\n\n"),
    );
    const wider = readBackText(
      { ...FORESTER, radiusMiles: 120 },
      {
        checksPerDay: 1,
        cars: 2,
        change: true,
        widerOffer: widerOfferFor({ ...FORESTER, radiusMiles: 120 }, 2, 2, SETTINGS),
      },
    );
    expect(wider.split("\n\n")[1]).toMatch(/^Only 2 cars match within 120 miles\. /);
    expect(wider).toMatch(/^Changed\. Watching for: /);
  });

  it("counts the cars held, not the cards: a change whose two matches were both shown already", () => {
    expect(
      readBack(0, 2, 2, { change: true, carriedOver: 2, numbersKept: true }).split("\n\n"),
    ).toEqual([
      `Changed. ${HEAD}`,
      OFFER_2_AT_50,
      "Nothing new to show you right now: the newest matches are cars you have already seen. They keep their numbers.",
    ]);
  });

  it("is not in the read-back when it is not made", () => {
    expect(readBack(3, 3, 3)).toBe([HEAD, "Here are the newest matches."].join("\n\n"));
    expect(readBackText(FORESTER, { checksPerDay: 1, cars: 0, change: false })).toBe(
      [HEAD, "Nothing matches right now, so I will keep looking."].join("\n\n"),
    );
  });
});

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** The words of the buyer's last text, before its cards. */
const wordsOf = (body: string | undefined) => (body ?? "").split(/\n\n(?=\[photo|\d+\. )/)[0] ?? "";

describe("save_search and change_search", () => {
  // Two of the stand-in's cars are used Foresters under $26,000 within 50 miles of Miami, and
  // none is under $20,000.
  const NARROW = {
    postal_code: "33101",
    makes: ["Subaru"],
    models: ["Forester"],
    price_max: 26_000,
  };

  it("make the offer from the provider's total, with no second listing search", async () => {
    const h = harness(database, {
      script: searchScript({ "a forester": once("save_search", NARROW) }),
    });
    const buyer = await greetedBuyer(h);
    // The save's statistics calls for the figure against similar cars are its own: the offer
    // adds no search of listings.
    const searched = () => fakeListings(h).queries.filter((query) => query.kind === "search");
    const asked = searched().length;
    await says(h, buyer.phone, "a forester");
    expect(searched().length - asked).toBe(1);
    const words = wordsOf(h.messaging.bodies(buyer.phone).at(-1));
    expect(words.split("\n\n").slice(1)).toEqual([
      "Only 2 cars match within 50 miles. Want me to look across Florida? For a car far away at a Florida dealer, I show the all-in price with shipping.",
      "Here are the newest matches.",
    ]);
  });

  it("say nothing of a count when the provider's one match is a row the desk drops", async () => {
    const h = harness(database, {
      script: searchScript({
        "an outback": once("save_search", {
          postal_code: "33101",
          makes: ["Subaru"],
          models: ["Outback"],
        }),
      }),
    });
    // The only Outback the stand-in holds, with a VIN of no valid form: the provider counts it,
    // and the desk keeps no row of it.
    fakeListings(h).add({ make: "Subaru", model: "Outback", vin: "NOT-A-VIN", distance_miles: 12 });
    const buyer = await greetedBuyer(h);
    await says(h, buyer.phone, "an outback");
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(
      [
        [
          "Watching for: Subaru Outback.",
          "Within 50 miles of 33101.",
          "I check once a day and text you when something is worth a look.",
        ].join("\n"),
        "Nothing matches right now, so I will keep looking.",
        WIDER_ASK,
      ].join("\n\n"),
    );
  });

  it("decide by the provider's total, not the cars held or the cards: one match is not under a setting of one", async () => {
    const h = harness(database, {
      script: searchScript({
        "an outback": once("save_search", {
          postal_code: "33101",
          makes: ["Subaru"],
          models: ["Outback"],
        }),
      }),
      settings: { WIDER_OFFER_UNDER: "1" },
    });
    // The same dropped row: the provider's total is one, and code holds no car and sends no card.
    // Zero is under one and one is not, so a gate on the cars held or the cards would offer.
    fakeListings(h).add({ make: "Subaru", model: "Outback", vin: "NOT-A-VIN", distance_miles: 12 });
    const buyer = await greetedBuyer(h);
    await says(h, buyer.phone, "an outback");
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(
      [
        [
          "Watching for: Subaru Outback.",
          "Within 50 miles of 33101.",
          "I check once a day and text you when something is worth a look.",
        ].join("\n"),
        "Nothing matches right now, so I will keep looking.",
      ].join("\n\n"),
    );
  });

  it("make it on a change below the widest radius whose two matches were both shown already, with no new card", async () => {
    let searchId = "";
    const h = harness(database, {
      script: searchScript({
        "a forester": once("save_search", NARROW),
        "within 100 miles": (_request, outputs) =>
          outputs.length === 0
            ? [call("change_search", { search_id: searchId, radius_miles: 100 })]
            : undefined,
      }),
    });
    const buyer = await greetedBuyer(h);
    await says(h, buyer.phone, "a forester");
    searchId = (await searchesOf(h, buyer.scope))[0]?.id ?? "";
    await says(h, buyer.phone, "within 100 miles");
    // Both matches were shown under the first search, so the change has no card: the condition
    // is the provider's total of two, and the count is the two cars the change holds.
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(
      [
        [
          "Changed. Watching for: Subaru Forester.",
          "Under $26,000 before taxes and fees. Within 100 miles of 33101.",
          "I check once a day and text you when something is worth a look.",
        ].join("\n"),
        "Only 2 cars match within 100 miles. Want me to look across Florida? For a car far away at a Florida dealer, I show the all-in price with shipping.",
        "Nothing new to show you right now: the newest matches are cars you have already seen. They keep their numbers.",
      ].join("\n\n"),
    );
  });

  it("make it with nothing found, after the line that says so", async () => {
    const h = harness(database, {
      script: searchScript({
        "a cheap forester": once("save_search", { ...NARROW, price_max: 20_000 }),
      }),
    });
    const buyer = await greetedBuyer(h);
    await says(h, buyer.phone, "a cheap forester");
    expect(h.messaging.bodies(buyer.phone).at(-1)?.split("\n\n").slice(1)).toEqual([
      "Nothing matches right now, so I will keep looking.",
      WIDER_ASK,
    ]);
  });

  it("make none once the buyer has widened to the most, none for a Georgia buyer, and none past the setting", async () => {
    let searchId = "";
    const h = harness(database, {
      script: searchScript({
        "a forester": once("save_search", NARROW),
        "look across florida": (_request, outputs) =>
          outputs.length === 0
            ? [call("change_search", { search_id: searchId, radius_miles: RADIUS_MAX })]
            : undefined,
        "a forester near atlanta": once("save_search", { ...NARROW, postal_code: "30303" }),
      }),
    });
    const buyer = await greetedBuyer(h);
    const phone = buyer.phone;
    await says(h, phone, "a forester");
    searchId = (await searchesOf(h, buyer.scope))[0]?.id ?? "";
    await says(h, phone, "look across florida");
    const changed = h.messaging.bodies(phone).at(-1) ?? "";
    expect(changed).toMatch(/^Changed\. Watching for: /);
    expect(changed).toContain(`Within ${RADIUS_MAX} miles of 33101.`);
    expect(changed).not.toContain("look across Florida");

    const georgian = await greetedBuyer(h);
    await says(h, georgian.phone, "a forester near atlanta");
    expect(h.messaging.bodies(georgian.phone).at(-1)).not.toContain("look across Florida");

    const offOrPast = harness(database, {
      script: searchScript({ "a forester": once("save_search", NARROW) }),
      settings: { WIDER_OFFER_UNDER: "2" },
    });
    const other = await greetedBuyer(offOrPast);
    await says(offOrPast, other.phone, "a forester");
    expect(offOrPast.messaging.bodies(other.phone).at(-1)).not.toContain("look across Florida");
  });
});
