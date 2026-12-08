// The shop-call port wired through the app (docs/shops.md, "The shop-call port"; docs/voice.md):
// with VOICE and LINE_LOOKUP on and a callback number set, a call the owner approved by YES is
// placed through the voice engine, under the shop's name from the list, and what the call came to
// reaches the shops' results once, so the owner is told in code's words. Every provider is a
// stand-in; nothing reaches the network.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { voiceCalls } from "../src/db/schema/reaching.js";
import { shopCalls, shopSearches, shops } from "../src/db/schema/shops.js";
import { householdCars } from "../src/db/schema/vehicles.js";
import { systemRun } from "../src/db/scope.js";
import { SHOP_WORDS } from "../src/shops/wording.js";
import { script } from "../src/voice/simulated.js";
import {
  byBuyerText,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  type TestDatabase,
} from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const FIND = "find a shop for brake pads near 33130";
const CALL_TWO = "call the first two for a price";

function voiceHarness(picks: { carId: string; shopIds: string[] }): Harness {
  return harness(database, {
    settings: {
      SHOPS: "stand-in",
      // Off, so that only the voice engine can be the one that places the calls.
      SHOPS_CALLER: "off",
      VOICE: "stand-in",
      LINE_LOOKUP: "stand-in",
      VOICE_CALLBACK_NUMBER: "+13055550100",
    },
    script: byBuyerText({
      [FIND]: (_request, outputs) =>
        outputs.length === 0
          ? [call("find_shops", { car_id: picks.carId, job: "brake pads", zip: "33130" })]
          : undefined,
      [CALL_TWO]: (_request, outputs) =>
        outputs.length === 0
          ? [call("ask_to_call_shops", { shop_ids: picks.shopIds.slice(0, 2), purpose: "quote" })]
          : undefined,
    }),
  });
}

describe("a shop call through the voice engine", () => {
  it("is placed by the engine under the shop's listed name, and its outcome told once", async () => {
    const picks = { carId: "", shopIds: [] as string[] };
    const h = voiceHarness(picks);
    const phone = newPhone();
    await h.text(phone, "hello");
    const scope = await h.scopeFor(phone);
    const [car] = await scope.run((tx) =>
      tx
        .insert(householdCars)
        .values({
          customerId: scope.customerId,
          modelYear: 2019,
          make: "Honda",
          model: "CR-V",
          entered: "typed",
        })
        .returning({ id: householdCars.id }),
    );
    picks.carId = car?.id ?? "";
    await h.text(phone, FIND);
    const [search] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(shopSearches).where(eq(shopSearches.customerId, scope.customerId)),
    );
    picks.shopIds = (search?.shown ?? []).map((shown) => shown.shopId);
    for (const number of ["+13055550141", "+13055550142"]) {
      h.ambaron.fakeLineLookup?.set(number, "landline");
      h.ambaron.fakeCalls?.setScript(number, script.quotes(18_950));
    }
    await h.text(phone, CALL_TWO);
    h.clock.advanceMinutes(1);
    await h.text(phone, "YES");

    const calls = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(shopCalls).where(eq(shopCalls.customerId, scope.customerId)),
    );
    expect(calls.map((one) => one.state)).toEqual(["placed", "placed"]);
    // One engine call for each shop call, keyed by the shop call's id, to the shop's number.
    const engineCalls = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(voiceCalls).where(eq(voiceCalls.customerId, scope.customerId)),
    );
    expect(engineCalls.map((one) => [one.callKey, one.partyKind, one.partyRef]).sort()).toEqual(
      calls.map((one) => [one.id, "shop", one.shopId]).sort(),
    );
    const listed = await systemRun(h.ambaron.db, (tx) => tx.select().from(shops));
    const placed = h.ambaron.fakeCalls?.placed ?? [];
    expect(placed.map((one) => one.to).sort()).toEqual(["+13055550141", "+13055550142"]);
    for (const one of placed) {
      const shop = listed.find((row) => row.phone === one.to);
      expect(one.brief.businessName).toBe(shop?.name);
    }

    // The simulated shops answer; housekeeping reads their reports and hands each outcome on.
    await h.ambaron.housekeeping();
    const after = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(shopCalls).where(eq(shopCalls.customerId, scope.customerId)),
    );
    expect(after.map((one) => [one.state, one.outcomeKind])).toEqual([
      ["done", "quoted"],
      ["done", "quoted"],
    ]);
    const said = h.messaging.bodies(phone).join("\n");
    for (const one of after) {
      const shop = listed.find((row) => row.id === one.shopId);
      expect(said).toContain(SHOP_WORDS.quoted(shop?.name ?? "", 18_950));
    }
    // A second pass tells nothing more.
    const sent = h.messaging.bodies(phone).length;
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(phone).length).toBe(sent);
  });
});
