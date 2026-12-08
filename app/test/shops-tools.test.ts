// find_shops and ask_to_call_shops refuse before anything is searched or asked (docs/shops.md, "The
// tools"): a job or a ZIP code not in the owner's own words, a vehicle not theirs, an owner who is no
// member, a vehicle their plan does not cover. And another part's calls (the repair job's), approved
// by its own means, are placed once and their outcome handed to that part's hook by origin, with no
// text to the owner. The search and the caller are the stand-ins.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildContext } from "../src/agent/context.js";
import { stateNoteOf } from "../src/agent/model.js";
import { executeTool, type ToolContext } from "../src/agent/tools.js";
import { loadConfig } from "../src/config.js";
import { idempotencyKey } from "../src/core/ids.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { shopCalls } from "../src/db/schema/shops.js";
import { householdCars } from "../src/db/schema/vehicles.js";
import { systemRun } from "../src/db/scope.js";
import { FakeShopCaller, type ShopCallOutcome } from "../src/shops/caller.js";
import { ShopCallResultsService } from "../src/shops/results.js";
import { FakeShopSearcher } from "../src/shops/searcher-fake.js";
import { type ShopCallHook, ShopService } from "../src/shops/service.js";
import { jobInOwnersWords, zipInOwnersWords } from "../src/shops/tools.js";
import { freshDatabase, type Harness, harness, newPhone, type TestDatabase } from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const SETTINGS = loadConfig({ SHOPS: "stand-in", SHOPS_CALLER: "stand-in" } as NodeJS.ProcessEnv);

function service(
  h: Harness,
  over: {
    member?: boolean;
    covered?: boolean;
    caller?: FakeShopCaller;
    hooks?: Record<string, ShopCallHook>;
  } = {},
): ShopService {
  return new ShopService({
    db: h.ambaron.db,
    outbox: h.ambaron.outbox,
    clock: h.clock,
    settings: SETTINGS,
    searcher: new FakeShopSearcher(),
    caller: over.caller ?? new FakeShopCaller(),
    mayUse: async () => over.member ?? true,
    coveredCar: async () => over.covered ?? true,
    hooks: over.hooks,
  });
}

/** An owner with one saved vehicle, and a run's context for their words. */
async function ownerRun(h: Harness, buyerWords: string[], shops: ShopService) {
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
  const eventId = randomUUID();
  const ctx: ToolContext = {
    scope,
    trust: "customer",
    runId: randomUUID(),
    eventId,
    conversationId: randomUUID(),
    clock: h.clock,
    outbox: h.ambaron.outbox,
    approvals: h.ambaron.approvals,
    cars: h.ambaron.cars,
    shops,
    buyerWords,
    nextKey: (label: string) => `${eventId}:${label}`,
    replied: false,
    textsTried: 0,
    textUnconfirmed: false,
    approvalsAsked: 0,
    toolErrors: [],
  };
  return { ctx, carId: car?.id ?? "", customerId: scope.customerId };
}

const run = (ctx: ToolContext, name: string, args: Record<string, unknown>) =>
  executeTool(ctx, name, JSON.stringify(args));

describe("the owner's own words", () => {
  it("hold a job when its words are among theirs, and a ZIP code only as written", () => {
    expect(jobInOwnersWords(["my brakes squeal, need brake pads"], "brake pads")).toBe(true);
    expect(jobInOwnersWords(["need an oil change"], "transmission rebuild")).toBe(false);
    expect(zipInOwnersWords(["I'm near 33130"], "33130")).toBe(true);
    expect(zipInOwnersWords(["call 333-1305"], "33130")).toBe(false);
  });
});

describe("find_shops refuses before anything is searched", () => {
  const h = () => harness(database, { settings: { SHOPS: "stand-in" } });

  it("for a job or a ZIP code the owner did not write, or a vehicle not theirs", async () => {
    const owner = await ownerRun(h(), ["brake pads near 33130"], service(h()));
    expect(
      await run(owner.ctx, "find_shops", { car_id: owner.carId, job: "engine swap", zip: null }),
    ).toMatchObject({ ok: false, status: "job_not_in_owners_words" });
    expect(
      await run(owner.ctx, "find_shops", { car_id: owner.carId, job: "brake pads", zip: "90210" }),
    ).toMatchObject({ ok: false, status: "zip_not_in_owners_words" });
    expect(
      await run(owner.ctx, "find_shops", { car_id: randomUUID(), job: "brake pads", zip: null }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/^that is not one of the owner/) });
    // No ZIP code given and none on file.
    expect(
      await run(owner.ctx, "find_shops", { car_id: owner.carId, job: "brake pads", zip: null }),
    ).toMatchObject({ ok: false, status: "zip_needed" });
  });

  it("for an owner who is no member, or a vehicle their plan does not cover", async () => {
    const harnessed = h();
    const words = ["brake pads near 33130"];
    const notMember = await ownerRun(harnessed, words, service(harnessed, { member: false }));
    expect(
      await run(notMember.ctx, "find_shops", {
        car_id: notMember.carId,
        job: "brake pads",
        zip: "33130",
      }),
    ).toMatchObject({ ok: false, status: "not_a_member" });
    const notCovered = await ownerRun(harnessed, words, service(harnessed, { covered: false }));
    expect(
      await run(notCovered.ctx, "find_shops", {
        car_id: notCovered.carId,
        job: "brake pads",
        zip: "33130",
      }),
    ).toMatchObject({ ok: false, status: "vehicle_not_covered" });
  });

  it("and ask_to_call_shops asks nothing with no cards to call from", async () => {
    const harnessed = h();
    const owner = await ownerRun(harnessed, ["call them"], service(harnessed));
    expect(
      await run(owner.ctx, "ask_to_call_shops", { shop_ids: [randomUUID()], purpose: "quote" }),
    ).toMatchObject({ ok: false, status: "no_search" });
  });
});

describe("another part's calls", () => {
  it("are placed once and their outcome handed to that part's hook, with no text to the owner", async () => {
    const harnessed = harness(database, { settings: { SHOPS: "stand-in" } });
    const outcomes: [string, ShopCallOutcome][] = [];
    const refusals: string[] = [];
    const caller = new FakeShopCaller();
    const shops = service(harnessed, {
      caller,
      hooks: {
        repair_job: {
          outcome: async (call, outcome) => {
            outcomes.push([call.originRef ?? "", outcome]);
          },
          refused: async (_call, refusal) => {
            refusals.push(refusal);
          },
        },
      },
    });
    const owner = await ownerRun(harnessed, ["brake pads"], shops);
    const found = await shops.findShops({
      customerId: owner.customerId,
      searchKey: idempotencyKey("test.search", randomUUID()),
      carId: owner.carId,
      vehicle: { modelYear: 2019, make: "Honda", model: "CR-V", trim: null },
      job: "brake pads",
      zip: "33130",
    });
    if (found.kind !== "found") {
      throw new Error(`the search did not find: ${found.kind}`);
    }
    expect(found.text).toBeUndefined();
    const approved = await shops.approveFor({
      customerId: owner.customerId,
      origin: "repair_job",
      originRef: "job-1",
      shopIds: [found.shown[0]?.shopId ?? ""],
      purpose: "quote",
      vehicle: { modelYear: 2019, make: "Honda", model: "CR-V", trim: null, mileage: 60_000 },
      job: "brake pads",
    });
    if (approved.kind !== "approved") {
      throw new Error("not approved");
    }
    const sentBefore = harnessed.messaging.sent.length;
    await shops.placeApproved(approved.calls.map((one) => one.callId));
    // A second placing of the same call hands it to the caller no more.
    await shops.placeApproved(approved.calls.map((one) => one.callId));
    expect(caller.placed).toHaveLength(1);
    expect(caller.placed[0]).toMatchObject({
      purpose: "quote",
      job: "brake pads",
      firstName: null,
      vehicle: { year: 2019, make: "Honda", model: "CR-V", trim: null, mileage: 60_000 },
    });
    const results = new ShopCallResultsService(shops);
    const callId = approved.calls[0]?.callId ?? "";
    await results.record(callId, { kind: "no_answer", transcriptId: null });
    await results.record(callId, { kind: "busy", transcriptId: null });
    expect(outcomes).toEqual([
      ["job-1", { kind: "no_answer", transcriptId: null }],
      ["job-1", { kind: "no_answer", transcriptId: null }],
    ]);
    expect(refusals).toEqual([]);
    expect(harnessed.messaging.sent.length).toBe(sentBefore);
    const [stored] = await systemRun(harnessed.ambaron.db, (tx) =>
      tx.select().from(shopCalls).where(eq(shopCalls.id, callId)),
    );
    expect(stored).toMatchObject({ origin: "repair_job", state: "done", outcomeKind: "no_answer" });
    await expect(
      shops.approveFor({
        customerId: owner.customerId,
        origin: "text",
        originRef: null,
        shopIds: [],
        purpose: "quote",
        vehicle: { modelYear: 2019, make: "Honda", model: "CR-V", trim: null, mileage: null },
        job: "brake pads",
      }),
    ).rejects.toThrow(/origin of its own/);
  });
});

describe("the note of the owner's next run", () => {
  it("lists the latest cards' shops by place, id and name, with no number or link, in their own runs only", async () => {
    const harnessed = harness(database, { settings: { SHOPS: "stand-in" } });
    const shops = service(harnessed);
    const owner = await ownerRun(harnessed, ["brake pads"], shops);
    owner.ctx.conversationId = await owner.ctx.scope.run((tx) =>
      ensureCustomerConversation(tx, owner.customerId),
    );
    const noteOf = async (trust: "customer" | "third_party") =>
      stateNoteOf(
        await buildContext(owner.ctx.scope, {
          trust,
          clock: harnessed.clock,
          conversationId: owner.ctx.conversationId,
        }),
      );
    expect(await noteOf("customer")).not.toContain("last_shop_search");
    const found = await shops.findShops({
      customerId: owner.customerId,
      searchKey: idempotencyKey("test.search", randomUUID()),
      carId: owner.carId,
      vehicle: { modelYear: 2019, make: "Honda", model: "CR-V", trim: null },
      job: "brake pads",
      zip: "33130",
    });
    if (found.kind !== "found" || found.shown.length < 2) {
      throw new Error(`the search did not find two shops: ${found.kind}`);
    }
    const note = await noteOf("customer");
    const known = JSON.parse(
      note.slice(note.indexOf("{", note.indexOf("What you know, as JSON:"))),
    );
    expect(known.last_shop_search).toEqual({
      job: "brake pads",
      shops: found.shown.map((shop) => ({
        shop_id: shop.shopId,
        place: shop.place,
        name: shop.name,
      })),
    });
    for (const shop of found.shown) {
      expect(note).not.toContain(shop.link);
    }
    expect(note).not.toMatch(/\+1\d{10}/);
    // A report from outside is not where shops are called from.
    expect(await noteOf("third_party")).not.toContain("last_shop_search");
  });
});
