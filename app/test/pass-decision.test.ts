// One decision an event about a buyer's ask for the Buying Pass (docs/pass.md, "One decision an
// event"): the decision's key is the event's, so a second call in the run and a retry of the event
// report the first decision in its own words; an offer recorded and not yet sent goes out only
// while it is still true; the ask is recorded even when no more texts may go; and who may buy is
// decided by the one ZIP code the pass is sold by, whatever search the model names. Through the
// runner on the stand-ins: nothing reaches the network.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { executeTool, keyMaker, type ToolContext } from "../src/agent/tools.js";
import { passDecisionKey } from "../src/billing/pass-decide.js";
import type { PassLinks } from "../src/billing/pass-service.js";
import { passNotInStateText } from "../src/billing/pass-wording.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { passAsks, passes } from "../src/db/schema/pass.js";
import { actions, events, runs, searches } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { ensureDealer, storeSiteReading } from "../src/dealers/directory.js";
import { StandInMailServers } from "../src/dealers/mail-servers.js";
import { FAKE_POSTAL_CODE } from "../src/listings/fake.js";
import { readingWith } from "./dealer-list-fixtures.js";
import {
  byBuyerText,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  toolOutputs,
} from "./helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const ASK = "please contact dealers for me";
const OFFER = /Start here: https:\/\//;

/** A model that calls start_buying_pass `times` times when asked, with `args`, then stops. */
function askingScript(times: number, args: () => Record<string, unknown> = () => ({})) {
  return byBuyerText(
    {
      [ASK]: (_request, outputs) =>
        outputs.length < times ? [call("start_buying_pass", args())] : undefined,
    },
    (_request, outputs) =>
      outputs.length === 0
        ? [call("reply_to_customer", { text: "hi", finished: true })]
        : undefined,
  );
}

/** A greeted buyer with a Honda search around the stand-in's cars' ZIP code, or the one given. */
async function greeted(h: Harness, zip = FAKE_POSTAL_CODE) {
  const phone = newPhone();
  await h.text(phone, "hello");
  const scope = await h.scopeFor(phone);
  const [search] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(searches)
      .values({ customerId: scope.customerId, status: "active", makes: ["Honda"], postalCode: zip })
      .returning(),
  );
  return { phone, scope, customerId: scope.customerId, searchId: search?.id ?? "" };
}

/** Two of the stand-in's dealers publish a sales address, so the pass can be offered. */
async function twoReachable(h: Harness) {
  for (const ref of [
    "00000000-0000-4000-8000-000000000001",
    "00000000-0000-4000-8000-000000000002",
  ]) {
    const found = h.ambaron.fakeListings?.dealers.find((dealer) => dealer.dealer_id === ref);
    const row = await ensureDealer(h.ambaron.db, {
      provider: "stand-in",
      providerRef: ref,
      name: found?.name ?? "x",
      website: found?.website ?? null,
    });
    await storeSiteReading(h.ambaron.db, row.id, readingWith(`sales@${ref.slice(-4)}.example`), {
      mailServers: new StandInMailServers(),
    });
  }
}

async function askOf(h: Harness, customerId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passAsks).where(eq(passAsks.customerId, customerId)),
  );
  return row;
}

function outputsOf(h: Harness): Record<string, unknown>[] {
  return h.model.requests.flatMap((request) => toolOutputs(request));
}

/** The outbox's dispatch fails once, as a process that dies just after the decision was stored. */
function dieOnceOnDispatch(h: Harness) {
  const dispatch = h.ambaron.outbox.dispatch.bind(h.ambaron.outbox);
  let died = false;
  h.ambaron.outbox.dispatch = async (scope, actionId) => {
    if (!died) {
      died = true;
      throw new Error("the process died");
    }
    return dispatch(scope, actionId);
  };
}

/** Puts the event back to be run again, as the queue does after a crash, and runs it. */
async function runAgain(h: Harness, eventId: string) {
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(events).set({ status: "received" }).where(eq(events.id, eventId)),
  );
  await h.ambaron.runner.processEvent(eventId);
}

describe("one decision an event", () => {
  it("is made once when the model calls start_buying_pass twice in a run: one reach, one checkout, one text", async () => {
    const h = harness(database, { script: askingScript(2) });
    const who = await greeted(h);
    await twoReachable(h);
    await h.text(who.phone, ASK);
    expect(h.ambaron.fakeListings?.queries).toHaveLength(1);
    expect(h.ambaron.fakePayments?.passCheckouts).toHaveLength(1);
    expect(h.messaging.bodies(who.phone).filter((body) => OFFER.test(body))).toHaveLength(1);
    expect((await askOf(h, who.customerId))?.asks).toBe(1);
    const [first, second] = outputsOf(h).slice(-2);
    expect(first).toMatchObject({ ok: true, status: "sent" });
    expect(second).toMatchObject({ ok: true, status: "sent" });
  });

  it("is reported again in its own words, too few dealers included, by a second call", async () => {
    // The stand-in's dealers publish nothing: too few to compare.
    const h = harness(database, { script: askingScript(2) });
    const who = await greeted(h);
    await h.text(who.phone, ASK);
    expect(h.ambaron.fakeListings?.queries).toHaveLength(1);
    const too = h.messaging.bodies(who.phone).filter((body) => body.includes("too few to compare"));
    expect(too).toHaveLength(1);
    const [, second] = outputsOf(h).slice(-2);
    expect(second).toMatchObject({
      ok: true,
      status: "sent",
      note: expect.stringContaining("that it is too few to compare"),
    });
    expect(await askOf(h, who.customerId)).toMatchObject({ outcome: "too_few_dealers", asks: 1 });
  });

  it("is kept across a crash after it was stored: the retry sends the stored offer once, with no second reach or checkout", async () => {
    const h = harness(database, { script: askingScript(1) });
    const who = await greeted(h);
    await twoReachable(h);
    dieOnceOnDispatch(h);
    const result = await h.text(who.phone, ASK);
    if (result.status !== "accepted") {
      throw new Error("the text should have been accepted");
    }
    // The decision is stored whole: the ask, the offered pass and its text, not yet sent.
    expect(await askOf(h, who.customerId)).toMatchObject({
      outcome: "offered",
      lastAskKey: passDecisionKey(result.eventId),
    });
    expect(h.messaging.bodies(who.phone).filter((body) => OFFER.test(body))).toEqual([]);
    // The queue runs the event again, as it does after a crash.
    await runAgain(h, result.eventId);
    expect(h.ambaron.fakeListings?.queries).toHaveLength(1);
    expect(h.ambaron.fakePayments?.passCheckouts).toHaveLength(1);
    expect(h.messaging.bodies(who.phone).filter((body) => OFFER.test(body))).toHaveLength(1);
    const stored = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(passes).where(eq(passes.customerId, who.customerId)),
    );
    expect(stored.map((row) => row.status)).toEqual(["offered"]);
    expect((await askOf(h, who.customerId))?.asks).toBe(1);
  });

  it("sends nothing of an offer stored and not yet sent once sales are off, ends it unsent, and tells the model why", async () => {
    const h = harness(database, { script: askingScript(1) });
    const who = await greeted(h);
    await twoReachable(h);
    dieOnceOnDispatch(h);
    const result = await h.text(who.phone, ASK);
    if (result.status !== "accepted") {
      throw new Error("the text should have been accepted");
    }
    const key = passDecisionKey(result.eventId);
    const [run] = await who.scope.run((tx) =>
      tx.select().from(runs).where(eq(runs.eventId, result.eventId)).limit(1),
    );
    const conversationId = await who.scope.run((tx) =>
      ensureCustomerConversation(tx, who.customerId),
    );
    // The same event's call, in a run where sales have been switched off.
    const off = Object.create(h.ambaron.passes, { onSale: { value: false } }) as PassLinks;
    const context: ToolContext = {
      scope: customerScope(h.ambaron.db, who.customerId),
      trust: "customer",
      runId: run?.id ?? randomUUID(),
      eventId: result.eventId,
      conversationId,
      clock: h.clock,
      outbox: h.ambaron.outbox,
      approvals: h.ambaron.approvals,
      passes: off,
      buyerWords: [],
      nextKey: keyMaker(result.eventId),
      replied: false,
      textsTried: 0,
      textUnconfirmed: false,
      approvalsAsked: 0,
      toolErrors: [],
    };
    const answer = await executeTool(context, "start_buying_pass", "{}");
    expect(answer).toMatchObject({
      ok: false,
      error: expect.stringContaining("because the pass is no longer on sale"),
    });
    const [offer] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(actions).where(eq(actions.idempotencyKey, key)),
    );
    expect(offer).toMatchObject({
      status: "failed",
      payload: expect.objectContaining({ passDecision: "offer" }),
    });
    expect(h.messaging.bodies(who.phone).filter((body) => OFFER.test(body))).toEqual([]);
    // A later run of the event finds the decision, and sends nothing of it either.
    await runAgain(h, result.eventId);
    expect(h.messaging.bodies(who.phone).filter((body) => OFFER.test(body))).toEqual([]);
  });
});

describe("an ask when no more texts may go", () => {
  it("is recorded once by its event's key, and the model is told so in fixed words", async () => {
    const h = harness(database, { script: askingScript(0) });
    const who = await greeted(h, "30303");
    const result = await h.text(who.phone, "hello again");
    if (result.status !== "accepted") {
      throw new Error("the text should have been accepted");
    }
    const conversationId = await who.scope.run((tx) =>
      ensureCustomerConversation(tx, who.customerId),
    );
    const context = (): ToolContext => ({
      scope: customerScope(h.ambaron.db, who.customerId),
      trust: "customer",
      runId: randomUUID(),
      eventId: result.eventId,
      conversationId,
      clock: h.clock,
      outbox: h.ambaron.outbox,
      approvals: h.ambaron.approvals,
      passes: h.ambaron.passes,
      buyerWords: [],
      nextKey: keyMaker(result.eventId),
      replied: false,
      textsTried: 0,
      // A text could not be confirmed: no more texts go in this run.
      textUnconfirmed: true,
      approvalsAsked: 0,
      toolErrors: [],
    });
    const before = h.messaging.bodies(who.phone).length;
    for (let tries = 0; tries < 2; tries += 1) {
      expect(await executeTool(context(), "start_buying_pass", "{}")).toEqual({
        ok: false,
        status: "not_sent",
        note: "The buyer's ask for the Buying Pass was recorded, but no more texts can go to the buyer in this run, so code did not text them that the Buying Pass is not in their state yet and that they are on the list for it. Stop here.",
      });
    }
    expect(await askOf(h, who.customerId)).toMatchObject({
      outcome: "not_in_state",
      state: "GA",
      asks: 1,
      lastAskKey: passDecisionKey(result.eventId),
    });
    expect(h.messaging.bodies(who.phone)).toHaveLength(before);
  });
});

describe("who may buy, whatever search is named", () => {
  it("is decided by the most recent search's ZIP code: an older Florida search named does not make a Georgia buyer a Florida one", async () => {
    let named = "";
    const h = harness(database, {
      script: askingScript(1, () => ({ search: named })),
      settings: { PASS_REACH_MIN: "0" },
    });
    const who = await greeted(h, "33101");
    const florida = who.searchId;
    const [georgia] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .insert(searches)
        .values({
          customerId: who.customerId,
          status: "active",
          makes: ["Honda"],
          postalCode: "30303",
          createdAt: new Date(Date.now() + 60_000),
        })
        .returning({ id: searches.id }),
    );
    for (const search of [florida, georgia?.id ?? ""]) {
      named = search;
      await h.text(who.phone, ASK);
      expect(await askOf(h, who.customerId), search).toMatchObject({
        outcome: "not_in_state",
        state: "GA",
        zip: "30303",
        searchId: search,
      });
      expect(h.messaging.bodies(who.phone).at(-1)).toBe(passNotInStateText("GA"));
    }
    expect(h.ambaron.fakePayments?.passCheckouts).toEqual([]);
    expect(h.ambaron.fakeListings?.queries).toEqual([]);
  });

  it("counts the cars of an older search named, for a buyer the most recent search places in Florida", async () => {
    let named = "";
    const h = harness(database, {
      script: askingScript(1, () => ({ search: named })),
      settings: { PASS_REACH_MIN: "0" },
    });
    const who = await greeted(h, "30303");
    const georgia = who.searchId;
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(searches).values({
        customerId: who.customerId,
        status: "active",
        makes: ["Honda"],
        postalCode: FAKE_POSTAL_CODE,
        createdAt: new Date(Date.now() + 60_000),
      }),
    );
    named = georgia;
    await h.text(who.phone, ASK);
    expect(await askOf(h, who.customerId)).toMatchObject({
      outcome: "offered",
      zip: FAKE_POSTAL_CODE,
      state: "FL",
      searchId: georgia,
    });
  });
});

describe("a ZIP code at the edge of the two sources", () => {
  it("is Florida's when only the zipcodes package places it there, and nowhere named when neither source knows it", async () => {
    const h = harness(database, { script: askingScript(1), settings: { PASS_REACH_MIN: "0" } });
    // 32099: a code of post-office boxes, not in the table, marked FL by the package.
    const boxes = await greeted(h, "32099");
    await h.text(boxes.phone, ASK);
    expect((await askOf(h, boxes.customerId))?.outcome).toBe("offered");
    // 33100: five digits in neither source.
    const nowhere = await greeted(h, "33100");
    await h.text(nowhere.phone, ASK);
    expect(await askOf(h, nowhere.customerId)).toMatchObject({
      outcome: "not_in_state",
      state: null,
      zip: "33100",
    });
    expect(h.messaging.bodies(nowhere.phone).at(-1)).toBe(
      "The Buying Pass isn't available where you are yet: for now it's only for buyers in Florida. I've put you on the list for it.",
    );
    // Nothing was written for either beyond the asks.
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(passAsks)
        .where(and(eq(passAsks.zip, "33100"))),
    );
    expect(rows).toHaveLength(1);
  });
});
