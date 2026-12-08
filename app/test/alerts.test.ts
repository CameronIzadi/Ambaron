// Alerts and the opt-out words (docs/alerts.md): a check reports, a model run at the alert
// level picks cars by id and writes a short message or sends nothing, code writes every fact
// and holds every limit, and a row's state moves only when its alert is settled. The check
// looks across customers, so each test has a database of its own.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UNASKED_HELD } from "../src/actions/outbox.js";
import { type ModelRequest, type ModelResponse, stateNoteOf } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { allowAlert } from "../src/agent/policy.js";
import {
  executeTool,
  type ToolContext,
  toolEndsRun,
  toolMarks,
  toolsFor,
} from "../src/agent/tools.js";
import { optOutGate, readOptOut } from "../src/alerts/opt-out.js";
import { ALERT_NOTE_HEAD } from "../src/alerts/runner.js";
import { optOutTextKey } from "../src/alerts/store.js";
import {
  ALERTS_OFF_TEXT,
  ALERTS_ON_TEXT,
  alertMessage,
  CANCEL_PLAN_LINE,
  OPT_IN_WORDS,
  OPT_OUT_CORES,
  OPT_OUT_PHRASES,
  OPT_OUT_QUESTIONS,
  OPT_OUT_WORDS,
  POLITE_AFTER,
  POLITE_BEFORE,
  plainMessage,
  REPLACEMENT_LINES,
} from "../src/alerts/wording.js";
import {
  MANAGE_PLAN_WORDS,
  registerPlanCommands,
  WholeMessageCommands,
} from "../src/billing/allowance.js";
import { monthStartOnClock, textsRunSince } from "../src/billing/meter.js";
import { FakeMessaging } from "../src/channels/fake.js";
import { isLinqOptOutKeyword } from "../src/channels/linq.js";
import { RecipientOptedOut } from "../src/channels/types.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import {
  actions,
  conversations,
  customers,
  events,
  listings,
  messages,
  runSteps,
  runs,
  searches,
  timers,
} from "../src/db/schema.js";
import { ClaimLost, customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { cardText, dollars, dropLine } from "../src/listings/wording.js";
import { registerSearchCommands } from "../src/searches/commands.js";
import { alertTextKey, timerTextKey } from "../src/timers/unasked.js";
import {
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  startedBy,
  toolOutputs,
} from "./helpers.js";
import { listingQuery } from "./listing-fixtures.js";
import {
  alertsHandled,
  carsOf,
  checkFor,
  fakeListings,
  greetedBuyer,
  PAST_OVERLAP_MINUTES,
  runningSearch,
  searchScript,
  setPlan,
} from "./search-helpers.js";
import { advanceTo, DAY } from "./timer-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await database.close();
});

/** What the alerts model answers on one turn of an alert run. */
type AlertAnswer = (
  request: ModelRequest,
  outputs: Record<string, unknown>[],
) => ModelResponse | Promise<ModelResponse>;

/** Whether a request is an alert run's: it is offered the alert tools. */
const isAlertRun = (request: ModelRequest) =>
  request.tools.some((tool) => tool.name === "send_alert");

/** The cars in the note code wrote for an alert run, as the model reads them. */
function noteCars(request: ModelRequest): { listing_id: string; kind: string; price: number }[] {
  const note = request.messages.find(
    (message) => message.role === "user" && message.content.startsWith(ALERT_NOTE_HEAD),
  );
  if (note?.role !== "user") {
    throw new Error("the alert run was given no note");
  }
  const marker = "within each kind of news:\n";
  return JSON.parse(note.content.slice(note.content.indexOf(marker) + marker.length));
}

/** Sends the first three cars of the note with these words, once, and then says nothing. */
const sendCars =
  (message = "These look like a good fit for you.", pick?: (ids: string[]) => string[]) =>
  (request: ModelRequest, outputs: Record<string, unknown>[]): ModelResponse => {
    if (outputs.length > 0) {
      return { toolCalls: [] };
    }
    const ids = noteCars(request).map((car) => car.listing_id);
    return {
      toolCalls: [
        call("send_alert", { listing_ids: (pick ?? ((all) => all))(ids).slice(0, 3), message }),
      ],
    };
  };

/** Sends nothing, once. */
const nothing =
  (reason = "None of these fit what the buyer asked for.") =>
  (_request: ModelRequest, outputs: Record<string, unknown>[]): ModelResponse =>
    outputs.length > 0 ? { toolCalls: [] } : { toolCalls: [call("send_nothing", { reason })] };

interface Setup {
  h: Harness;
  phone: string;
  scope: Scope;
  /** What the alerts model answers. Set by each test; says nothing at first. */
  answer: { now: AlertAnswer };
}

async function setup(options: { settings?: Record<string, string> } = {}): Promise<Setup> {
  const answer: { now: AlertAnswer } = { now: () => ({ toolCalls: [] }) };
  const talk = searchScript({}) as (request: ModelRequest, turn: number) => ModelResponse;
  const h = harness(database, {
    ...(options.settings ? { settings: options.settings } : {}),
    script: (request, turn) =>
      isAlertRun(request) ? answer.now(request, toolOutputs(request)) : talk(request, turn),
  });
  const buyer = await greetedBuyer(h);
  // The stand-in lists its own made-up cars at the moment it is made. An hour past the check's
  // overlap, none of them is new to a search made now, so each test adds the cars it means.
  h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
  return { h, ...buyer, answer };
}

/** A new car for the stand-in to list now, of the search's make and model. */
const newCar = (h: Harness, over: Record<string, unknown> = {}) =>
  fakeListings(h).add({ make: "Honda", model: "CR-V", ...over });

/**
 * Makes searches due a minute on and runs one pass of the check. A check never runs in the
 * moment its search was made: the first check time is set after it.
 */
async function checkNow(h: Harness, ...ids: string[]) {
  h.clock.advanceMinutes(1);
  for (const id of ids) {
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(searches).set({ nextCheckAt: h.clock.now() }).where(eq(searches.id, id)),
    );
  }
  return checkFor(h).run();
}

/** A car stored for a search as shown at a price, as an earlier text left it. */
async function shownCar(h: Harness, scope: Scope, searchId: string, price = 25_000) {
  const car = newCar(h, { year: 2023, inventory_type: "used", price, price_with_fees: price });
  const found = await h.ambaron.listings.search(listingQuery({ vins: [car.vin], limit: 1 }));
  const { storeListings, markListingsShown } = await import("../src/listings/store.js");
  const [row] = await scope.run((tx) =>
    storeListings(tx, scope.customerId, searchId, found.listings, h.clock.now()),
  );
  await scope.run((tx) =>
    markListingsShown(tx, [{ id: row?.id ?? "", price, seq: 1 }], h.clock.now()),
  );
  return { vin: car.vin, id: row?.id ?? "" };
}

const rowOf = async (h: Harness, id: string) =>
  (await systemRun(h.ambaron.db, (tx) => tx.select().from(listings).where(eq(listings.id, id))))[0];

const alertRequests = (h: Harness) => h.model.requests.filter(isAlertRun);

const searchRow = async (h: Harness, id: string) =>
  (await systemRun(h.ambaron.db, (tx) => tx.select().from(searches).where(eq(searches.id, id))))[0];

/** The outputs the alert tools gave in the last alert run, oldest first. */
function lastAlertOutputs(h: Harness): Record<string, unknown>[] {
  const last = alertRequests(h).at(-1);
  return last ? toolOutputs(last) : [];
}

describe("an alert run", () => {
  it("is offered send_alert and send_nothing and nothing else, and its text is the cards then the message", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    const car = newCar(h);
    answer.now = sendCars("This one matches what you asked for.");
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });

    const [request] = alertRequests(h);
    expect(request?.tools.map((tool) => tool.name).sort()).toEqual(["send_alert", "send_nothing"]);
    const [row] = await carsOf(h, id);
    expect(row).toMatchObject({ vin: car.vin, status: "shown" });
    // The card is the stored row's, every figure on it, with the out-the-door line worked out
    // from the row for the search's ZIP code (33101, Miami-Dade); then the model's words. The
    // stand-in's car, as stored:
    expect(row).toMatchObject({
      price: 33_714,
      priceWithFees: 33_714,
      estimatedDealerFees: null,
      feeDisclosure: "not_disclosed",
      dealerState: "FL",
    });
    // By hand: $33,714 + the typical fee $1,000 to $1,300 = $34,714 to $35,014; 6% of those is
    // $2,082.84 and $2,100.84, so $2,083 to $2,101; the surtax 1% of $5,000 is $50; title and
    // registration $80 to $391. Low $33,714 + $1,000 + $2,083 + $50 + $80 = $36,927, high
    // $33,714 + $1,300 + $2,101 + $50 + $391 = $37,556; to the nearest $100, $36,900 to $37,600.
    const estimateLines = ["Out the door: about $36,900 to $37,600"];
    const body = h.messaging.bodies(phone).at(-1);
    expect(body?.split("\n")[2]).toBe(estimateLines[0]);
    expect(body).toBe(
      `${cardText(row as never, { now: h.clock.now(), timezone: "America/New_York", withAddress: false, estimateLines })}\n\nThis one matches what you asked for.`,
    );
    expect(body).toContain(dollars(row?.price ?? 0));
    // The photo, when the car has one, went before its card.
    expect(h.messaging.partsSent(phone).at(-1)?.[0]).toMatchObject(
      row?.photoUrl ? { type: "media", url: row.photoUrl } : { type: "text" },
    );
    // It counts toward no monthly allowance: it is not one of the buyer's texts.
    const since = monthStartOnClock(h.clock.now(), "America/New_York");
    const kept = await scope.run((tx) => tx.select({ trust: runs.trust }).from(runs));
    expect(kept.map((entry) => entry.trust)).toContain("alert");
    expect(await scope.run((tx) => textsRunSince(tx, { since }))).toBe(1);
  });

  it("is given the alert rules, the same words for every buyer, and the cars as data in a note of code's", async () => {
    const { h, scope, answer } = await setup();
    const other = await greetedBuyer(h);
    const one = await runningSearch(h, scope, { wishes: "no sunroof" });
    const two = await runningSearch(h, other.scope);
    newCar(h);
    answer.now = nothing();
    await checkNow(h, one, two);
    const [first, second] = alertRequests(h);
    expect(first?.system).toBe(second?.system);
    const rules = first?.system ?? "";
    expect(rules).toContain("End the run with exactly one tool call: send_alert or send_nothing.");
    expect(rules).toContain("Prefer send_nothing when no car clearly fits");
    expect(rules).toContain("This run: This run was started by a check of car listings");
    // Not the rules of a buyer's run, which say to speak through reply_to_customer.
    expect(rules).not.toContain("reply_to_customer");
    expect(rules).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    // The note comes after the conversation and before the state note, which is last.
    const roles = first?.messages.map((message) => message.role) ?? [];
    expect(roles.at(-1)).toBe("state");
    expect(roles.at(-2)).toBe("user");
    const note = first?.messages.at(-2);
    expect(note?.role === "user" && note.content.startsWith(ALERT_NOTE_HEAD)).toBe(true);
    // Each run's note holds its own search, wishes and all.
    const notes = [first, second].map((request) => {
      const own = request?.messages.at(-2);
      return own?.role === "user" ? own.content : "";
    });
    expect(notes.filter((text) => text.includes('"wishes": "no sunroof"'))).toHaveLength(1);
    expect(noteCars(first as ModelRequest)[0]).toMatchObject({ kind: "new", make: "Honda" });
  });

  it("refuses an id that is not one of the check's cars, and goes on", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    const texts = h.messaging.bodies(phone).length;
    answer.now = (request, outputs) =>
      outputs.length === 0
        ? {
            toolCalls: [
              call("send_alert", { listing_ids: [randomUUID()], message: "Look at this one." }),
            ],
          }
        : outputs.length === 1
          ? {
              toolCalls: [
                call("send_alert", {
                  listing_ids: [noteCars(request)[0]?.listing_id],
                  message: "Look at this one.",
                }),
              ],
            }
          : { toolCalls: [] };
    await checkNow(h, id);
    // The refusal was shown to the model, which was asked again and sent a real one.
    expect(lastAlertOutputs(h)).toEqual([
      {
        ok: false,
        error:
          "a listing id is not one of the cars of this check. Use only the listing ids in this check's note.",
      },
    ]);
    expect(alertRequests(h)).toHaveLength(2);
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
  });

  it("replaces a message with an amount in words, an overlong word, or an address written with other full stops", () => {
    for (const written of [
      "Only twenty thousand dollars",
      "Thousands below what others ask.",
      "About a GRAND under the rest.",
      "Five bucks less than last week.",
      "Ten percent off now.",
      "Solo veinte mil dólares.",
      "Bajo diez por ciento.",
      "Un millón de razones.",
      "Cien pesos menos.",
      "See example。com today",
      "See example．com today",
      "See example｡com today",
      "See example․com today",
      "See example﹒com today",
      "See ｅｘａｍｐｌｅ.com today",
      "a".repeat(31),
      `Look at ${"b".repeat(40)} now`,
      "It's under twenty K.",
      "Thirty under the others.",
      "Forty-five less than before.",
      "Fifty, sixty, seventy, eighty or ninety: all cheaper.",
      "Under twenty-five k now.",
      "Cuesta treinta menos.",
      "Veinte, cuarenta, cincuenta, sesenta, setenta, ochenta o noventa.",
    ]) {
      expect(alertMessage(written, ["new"]), written).toEqual({
        body: REPLACEMENT_LINES.new,
        replaced: true,
      });
    }
    // The small number words are ordinary speech, and a word that holds an amount word is not one.
    for (const written of [
      "This one looks like a fit, and so do the other two.",
      "A grandson could drive this one.",
      "Centered on what you asked for.",
      "One or two of these are worth a look, OK?",
      "Kept clean, and the kind of car you asked for.",
      "a".repeat(30),
    ]) {
      expect(alertMessage(written, ["new"]), written).toEqual({ body: written, replaced: false });
    }
  });

  it("replaces a message with a figure, a dollar sign or a web address with the fixed line, and the cards still go out", async () => {
    for (const written of [
      "Only 2 of these left!",
      "A steal at $ off.",
      "See more at example.com",
      "Check www.dealer.test now",
      "Price is \u0661\u0662 lower",
    ]) {
      expect(alertMessage(written, ["new"]), written).toEqual({
        body: REPLACEMENT_LINES.new,
        replaced: true,
      });
    }
    expect(alertMessage("One drop, one gone.", ["price_drop", "gone"])).toEqual({
      body: "One drop, one gone.",
      replaced: false,
    });
    expect(alertMessage("A {{secret:approval_link}} here", ["gone"]).body).toBe(
      "A secret:approval_link here",
    );
    expect(alertMessage("Nice, see 1", ["price_drop", "gone"]).body).toBe(REPLACEMENT_LINES.mixed);

    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h, { price: 21_000, price_with_fees: 21_000 });
    // The model writes a price of its own. The card still carries the stored one.
    answer.now = sendCars("Just $19,999 today!");
    await checkNow(h, id);
    const [row] = await carsOf(h, id);
    const body = h.messaging.bodies(phone).at(-1) ?? "";
    expect(body.endsWith(`\n\n${REPLACEMENT_LINES.new}`)).toBe(true);
    expect(body).toContain("$21,000");
    expect(body).not.toContain("19,999");
    expect(row?.status).toBe("shown");
    // The trace records that it was replaced.
    const steps = await scope.run((tx) =>
      tx.select().from(runSteps).where(eq(runSteps.kind, "tool_result")),
    );
    expect(JSON.stringify(steps.map((step) => step.content))).toContain("message_replaced");
  });

  it("sends one alert for one check: a second send_alert in the same answer is not carried out", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    newCar(h);
    const texts = h.messaging.bodies(phone).length;
    answer.now = (request, outputs) => {
      if (outputs.length > 0) {
        return { toolCalls: [] };
      }
      const [a, b] = noteCars(request).map((car) => car.listing_id);
      return {
        toolCalls: [
          call("send_alert", { listing_ids: [a], message: "The first." }),
          call("send_alert", { listing_ids: [b], message: "The second." }),
          call("send_nothing", { reason: "changed my mind" }),
        ],
      };
    };
    await checkNow(h, id);
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
    const outputs = lastAlertOutputs(h);
    // The run ended on the first: the model was not asked again.
    expect(outputs).toEqual([]);
    expect(alertRequests(h)).toHaveLength(1);
    const statuses = (await carsOf(h, id)).map((row) => row.status).sort();
    // The one the model left out of the alert it sent is settled as passed.
    expect(statuses).toEqual(["passed", "shown"]);
  });

  it("refuses a second alert once one is recorded for the event, whatever the tool is asked", async () => {
    const { h, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    await checkNow(h, id);
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.type, "search.found")),
    );
    const [row] = await carsOf(h, id);
    const ctx = alertContext(h, scope, event?.id ?? "", {
      searchId: id,
      items: [{ listingId: row?.id ?? "", kind: "new" }],
    });
    for (const [name, args] of [
      ["send_alert", { listing_ids: [row?.id], message: "Again." }],
      ["send_nothing", { reason: "again" }],
    ] as const) {
      expect(await executeTool(ctx, name, JSON.stringify(args))).toEqual({
        ok: false,
        error: "this check's alert has already been decided. Nothing more is done for it.",
      });
    }
    expect((await rowOf(h, row?.id ?? ""))?.status).toBe("shown");
  });

  it("sends nothing on send_nothing and marks the cars passed, and a passed car is not offered again", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    newCar(h);
    const texts = h.messaging.bodies(phone).length;
    answer.now = nothing("Both are over the buyer's budget.");
    await checkNow(h, id);
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect((await carsOf(h, id)).map((row) => row.status)).toEqual(["passed", "passed"]);
    expect(lastAlertOutputs(h)).toEqual([]);
    const steps = await scope.run((tx) =>
      tx.select().from(runSteps).where(eq(runSteps.kind, "tool_result")),
    );
    expect(JSON.stringify(steps.map((step) => step.content))).toContain(
      "Both are over the buyer's budget.",
    );

    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ checked: 1, found: 0 });
    expect(await alertsHandled(h)).toHaveLength(1);
  });

  it("leaves the cars unsettled and sends nothing when the model answers in plain text", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    const texts = h.messaging.bodies(phone).length;
    answer.now = () => ({ toolCalls: [], text: "Here is a great CR-V for you!" });
    await checkNow(h, id);
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect((await carsOf(h, id)).map((row) => row.status)).toEqual(["considered"]);
    // The event finished: a model call is not tried again for the same answer.
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.type, "search.found")),
    );
    expect(event?.status).toBe("done");
    expect(alertRequests(h)).toHaveLength(1);

    // The next check offers the same car again, and this time the model sends it.
    answer.now = sendCars();
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    const offered = (await alertsHandled(h)).at(-1);
    expect(offered?.items).toEqual([{ listingId: (await carsOf(h, id))[0]?.id, kind: "new" }]);
    expect((await carsOf(h, id))[0]?.status).toBe("shown");
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
  });

  it("leaves the cars considered when the send fails, and the next check offers them again", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    h.messaging.mode = "refuse";
    await checkNow(h, id);
    expect((await carsOf(h, id))[0]?.status).toBe("considered");
    expect(lastAlertOutputs(h)).toEqual([]);
    h.messaging.mode = "ok";
    const texts = h.messaging.bodies(phone).length;
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect((await carsOf(h, id))[0]?.status).toBe("shown");
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
  });

  it("asks no model when a retried event has its alert recorded, and only sends it", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    // The first try records the alert and dies before it is sent.
    const dispatch = h.ambaron.outbox.dispatch.bind(h.ambaron.outbox);
    let failed = false;
    vi.spyOn(h.ambaron.outbox, "dispatch").mockImplementation(async (s, actionId) => {
      if (!failed) {
        failed = true;
        throw new Error("the process died");
      }
      return dispatch(s, actionId);
    });
    const texts = h.messaging.bodies(phone).length;
    await checkNow(h, id);
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    const asked = alertRequests(h).length;
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.type, "search.found")),
    );
    const [recorded] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.idempotencyKey, alertTextKey(event?.id ?? ""))),
    );
    expect(recorded?.status).toBe("approved");
    // Run the event again, as a retry would.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(events)
        .set({ status: "failed", claimedAt: new Date(0) })
        .where(eq(events.id, event?.id ?? "")),
    );
    await h.ambaron.runner.processEvent(event?.id ?? "");
    expect(alertRequests(h)).toHaveLength(asked);
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
    expect((await carsOf(h, id))[0]?.status).toBe("shown");
  });
});

/** A tool context for an alert run, for calling the alert tools directly. */
function alertContext(
  h: Harness,
  scope: Scope,
  eventId: string,
  facts: { searchId: string; items: { listingId: string; kind: "new" | "price_drop" | "gone" }[] },
  trust: ToolContext["trust"] = "alert",
): ToolContext {
  return {
    scope,
    trust,
    runId: randomUUID(),
    eventId,
    conversationId: randomUUID(),
    clock: h.clock,
    outbox: h.ambaron.outbox,
    approvals: h.ambaron.approvals,
    buyerWords: [],
    nextKey: (label) => `${eventId}:${label}`,
    replied: false,
    textsTried: 0,
    textUnconfirmed: false,
    approvalsAsked: 0,
    toolErrors: [],
    alert: {
      ...facts,
      limits: {
        quietStartHour: 21,
        quietEndHour: 8,
        unaskedPerDay: 3,
        PRICE_DROP_MIN_DOLLARS: 250,
        PRICE_DROP_MIN_PERCENT: 1,
      },
    },
  };
}

describe("what an event is trusted for", () => {
  it("starts no run for a listing of another buyer's, or of the same buyer's other search", async () => {
    const { h, scope, answer } = await setup({ settings: {} });
    await setPlan(h, scope, "owner_small");
    const mine = await runningSearch(h, scope);
    const myOther = await runningSearch(h, scope, { models: ["Civic"] });
    const stranger = await greetedBuyer(h);
    const theirs = await runningSearch(h, stranger.scope);
    const { storeListings } = await import("../src/listings/store.js");
    const store = async (who: Scope, searchId: string) => {
      const car = newCar(h);
      const found = await h.ambaron.listings.search(listingQuery({ vins: [car.vin], limit: 1 }));
      // Stored a minute after the search was made, as a check would.
      h.clock.advanceMinutes(1);
      const [row] = await who.run((tx) =>
        storeListings(tx, who.customerId, searchId, found.listings, h.clock.now()),
      );
      return row?.id ?? "";
    };
    const strangers = await store(stranger.scope, theirs);
    const otherSearch = await store(scope, myOther);
    const good = await store(scope, mine);
    answer.now = sendCars();
    const raise = (items: { listingId: string; kind: "new" }[]) =>
      h.ambaron.router.ingest({
        type: "search.found",
        source: "check",
        externalId: `test-${randomUUID()}`,
        customerId: scope.customerId,
        searchId: mine,
        checkCount: 1,
        items,
      });
    await raise([
      { listingId: strangers, kind: "new" },
      { listingId: otherSearch, kind: "new" },
    ]);
    expect(alertRequests(h)).toEqual([]);
    // Beside a car that stands, only that one is in the note, and the others are refused.
    answer.now = (request, outputs) =>
      outputs.length === 0
        ? {
            toolCalls: [
              call("send_alert", { listing_ids: [strangers], message: "Look." }),
              call("send_alert", { listing_ids: [otherSearch], message: "Look." }),
            ],
          }
        : outputs.length === 2
          ? {
              toolCalls: [
                call("send_alert", {
                  listing_ids: noteCars(request).map((car) => car.listing_id),
                  message: "Look.",
                }),
              ],
            }
          : { toolCalls: [] };
    await raise([
      { listingId: strangers, kind: "new" },
      { listingId: good, kind: "new" },
      { listingId: otherSearch, kind: "new" },
    ]);
    const [request] = alertRequests(h);
    expect(noteCars(request as ModelRequest).map((car) => car.listing_id)).toEqual([good]);
    expect(lastAlertOutputs(h).slice(0, 2)).toEqual([
      expect.objectContaining({ ok: false }),
      expect.objectContaining({ ok: false }),
    ]);
    expect((await rowOf(h, good))?.status).toBe("shown");
    expect((await rowOf(h, strangers))?.status).toBe("considered");
    expect((await rowOf(h, otherSearch))?.status).toBe("considered");
  });

  it("starts no run for a search that is not active, or a buyer who turned alerts off", async () => {
    const { h, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    // The check finds the car; the event is run after the search was paused.
    const ingest = h.ambaron.router.ingest.bind(h.ambaron.router);
    vi.spyOn(h.ambaron.router, "ingest").mockImplementationOnce(async (event) => {
      await systemRun(h.ambaron.db, (tx) =>
        tx.update(searches).set({ status: "paused" }).where(eq(searches.id, id)),
      );
      return ingest(event);
    });
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect(alertRequests(h)).toEqual([]);
    expect((await carsOf(h, id))[0]?.status).toBe("considered");
  });

  it("holds an event queued for a search the plan no longer covers, leaves the older search active, and offers the car again back on a paid plan", async () => {
    const { h, phone, scope, answer } = await setup();
    await setPlan(h, scope, "owner_small");
    const first = await runningSearch(h, scope);
    h.clock.advanceMinutes(1);
    const second = await runningSearch(h, scope, { models: ["RAV4"], makes: ["Toyota"] });
    fakeListings(h).add({ make: "Toyota", model: "RAV4" });
    answer.now = sendCars();
    const texts = h.messaging.bodies(phone).length;
    // The check runs on a paid plan; the buyer leaves it before the router runs its event, so
    // the newer search is past Free's limit of one.
    const ingest = h.ambaron.router.ingest.bind(h.ambaron.router);
    vi.spyOn(h.ambaron.router, "ingest").mockImplementationOnce(async (event) => {
      await setPlan(h, scope, "free");
      return ingest(event);
    });
    expect(await checkNow(h, second)).toMatchObject({ found: 1 });
    expect(alertRequests(h)).toEqual([]);
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect((await carsOf(h, second)).map((car) => car.status)).toEqual(["considered"]);
    // The older search, inside the limit, stays active.
    expect((await searchRow(h, first))?.status).toBe("active");

    // Back on a paid plan, the next check offers the same car, and it goes.
    await setPlan(h, scope, "owner_small");
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, second)).toMatchObject({ found: 1 });
    expect((await carsOf(h, second))[0]?.status).toBe("shown");
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
  });
});

describe("the limits on an alert", () => {
  it("holds an alert in quiet hours with no model run and no row changed, and the next check offers the cars again", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    // 7:45 PM in New York: the check runs, and the queue holds its event past 8 PM.
    advanceTo(h, "2026-11-14T00:45:00.000Z");
    let held: unknown;
    const ingest = h.ambaron.router.ingest.bind(h.ambaron.router);
    vi.spyOn(h.ambaron.router, "ingest").mockImplementationOnce(async (event) => {
      advanceTo(h, "2026-11-14T01:05:00.000Z");
      held = await ingest(event);
      return held as never;
    });
    const texts = h.messaging.bodies(phone).length;
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect(held).toMatchObject({ status: "accepted" });
    expect(alertRequests(h)).toEqual([]);
    expect((await carsOf(h, id))[0]?.status).toBe("considered");
    expect(h.messaging.bodies(phone)).toHaveLength(texts);

    // A check in quiet hours does not run at all: no provider call.
    const asked = fakeListings(h).queries.length;
    expect(await checkNow(h, id)).toMatchObject({ held: 1, checked: 0 });
    expect(fakeListings(h).queries).toHaveLength(asked);

    // 9:00 AM: the morning's check offers the same car again, and it goes.
    advanceTo(h, "2026-11-14T14:00:00.000Z");
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect((await carsOf(h, id))[0]?.status).toBe("shown");
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
  });

  it("drops a held car that is gone by morning: it is passed and not offered", async () => {
    const { h, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    const car = newCar(h);
    answer.now = () => ({ toolCalls: [] });
    await checkNow(h, id);
    expect((await carsOf(h, id))[0]?.status).toBe("considered");
    // Sold: the recheck returns it as no longer for sale. (One merely missing from an answer
    // only starts its clock: docs/searches.md, rule 8.)
    fakeListings(h).sell(car.vin);
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ checked: 1, found: 0 });
    expect((await carsOf(h, id))[0]?.status).toBe("passed");
  });

  it("holds the cap across two searches of one buyer checked in the same pass, with no provider call for the second", async () => {
    const { h, phone, scope, answer } = await setup({
      settings: { UNASKED_TEXTS_PER_DAY: "1" },
    });
    await setPlan(h, scope, "owner_small");
    const one = await runningSearch(h, scope);
    const two = await runningSearch(h, scope, { models: ["RAV4"], makes: ["Toyota"] });
    newCar(h);
    fakeListings(h).add({ make: "Toyota", model: "RAV4" });
    answer.now = sendCars();
    const texts = h.messaging.bodies(phone).length;
    const newest = () =>
      fakeListings(h).queries.filter(
        (entry) => entry.kind === "search" && entry.query.vins.length === 0,
      ).length;
    const asked = newest();
    expect(await checkNow(h, one, two)).toMatchObject({ checked: 1, found: 1, held: 1 });
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
    // One check asked the provider for its newest cars, the other asked nothing.
    expect(newest() - asked).toBe(1);
    const rows = [await searchRow(h, one), await searchRow(h, two)];
    expect(rows.filter((row) => row?.lastCheckedAt === null)).toHaveLength(1);
    expect(rows.every((row) => row?.checkCount === 1)).toBe(true);

    // The next day the held one runs, from where it last checked, and finds its car.
    advanceTo(h, new Date(h.clock.now().getTime() + DAY));
    expect(await checkNow(h, one, two)).toMatchObject({ found: 1 });
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 2);
  });

  it("holds an alert at the cap when the tool is called, with no text and no row changed", async () => {
    const { h, phone, scope, answer } = await setup({ settings: { UNASKED_TEXTS_PER_DAY: "1" } });
    const id = await runningSearch(h, scope);
    newCar(h);
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    // While the model decides, another unasked text goes out to the buyer: a timer's.
    answer.now = async (request, outputs) => {
      if (outputs.length > 0) {
        return { toolCalls: [] };
      }
      await systemRun(h.ambaron.db, async (tx) => {
        const [timer] = await tx
          .insert(timers)
          .values({
            customerId: scope.customerId,
            kind: "still_looking",
            dueAt: h.clock.now(),
            dedupeKey: `test-${randomUUID()}`,
            raisedAt: h.clock.now(),
            handledAt: h.clock.now(),
            outcome: "sent",
          })
          .returning({ id: timers.id });
        await tx.insert(actions).values({
          customerId: scope.customerId,
          kind: "message.send",
          idempotencyKey: timerTextKey(timer?.id ?? ""),
          payload: { conversationId, body: "A timer's text.", unasked: true },
          status: "sent",
          policyReason: "a timer's text a test records as sent",
          createdAt: h.clock.now(),
        });
      });
      return {
        toolCalls: [
          call("send_alert", {
            listing_ids: [noteCars(request)[0]?.listing_id],
            message: "Have a look.",
          }),
        ],
      };
    };
    const texts = h.messaging.bodies(phone).length;
    await checkNow(h, id);
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect((await carsOf(h, id))[0]?.status).toBe("considered");
    const steps = await scope.run((tx) =>
      tx.select().from(runSteps).where(eq(runSteps.kind, "tool_result")),
    );
    expect(JSON.stringify(steps.map((step) => step.content))).toContain('"status":"held"');
    // The held answer ended the run: the model was asked once.
    expect(alertRequests(h)).toHaveLength(1);
  });

  it("does not count an alert against the buyer's monthly texts, and the buyer's reply does count", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    const since = monthStartOnClock(h.clock.now(), "America/New_York");
    const before = await scope.run((tx) => textsRunSince(tx, { since }));
    await checkNow(h, id);
    expect(alertRequests(h)).toHaveLength(1);
    expect(await scope.run((tx) => textsRunSince(tx, { since }))).toBe(before);
    await h.text(phone, "hi");
    expect(await scope.run((tx) => textsRunSince(tx, { since }))).toBe(before + 1);
  });
});

/** The alert text recorded for the latest search.found event, as the owner reads it. */
async function latestAlert(h: Harness) {
  const found = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(events).where(eq(events.type, "search.found")).orderBy(events.arrival),
  );
  const event = found.at(-1);
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(actions)
      .where(eq(actions.idempotencyKey, alertTextKey(event?.id ?? ""))),
  );
  return { event, alert: row };
}

const actionRow = async (h: Harness, id: string) =>
  (await systemRun(h.ambaron.db, (tx) => tx.select().from(actions).where(eq(actions.id, id))))[0];

/**
 * Runs a check whose alert is recorded and, as after a crash between the record and the send,
 * not sent: it is left approved, for the sweep of approved actions.
 */
async function recordedNotSent(h: Harness, searchId: string) {
  vi.spyOn(h.ambaron.outbox, "dispatch").mockImplementationOnce(async () => ({
    status: "skipped",
  }));
  expect(await checkNow(h, searchId)).toMatchObject({ found: 1 });
  const { event, alert } = await latestAlert(h);
  expect(alert).toMatchObject({ status: "approved", payload: { unasked: true } });
  expect(event?.status).toBe("done");
  return alert as NonNullable<typeof alert>;
}

describe("how an alert run ends", () => {
  for (const change of ["alerts off", "search paused"] as const) {
    it(`settles nothing on send_nothing once it is ${change}`, async () => {
      const { h, scope, answer } = await setup();
      const id = await runningSearch(h, scope);
      newCar(h);
      // While the model decides, the buyer texts STOP, or the search is paused.
      answer.now = async (_request, outputs) => {
        if (outputs.length > 0) {
          return { toolCalls: [] };
        }
        await systemRun(h.ambaron.db, (tx) =>
          change === "alerts off"
            ? tx
                .update(customers)
                .set({ unaskedOffAt: h.clock.now() })
                .where(eq(customers.id, scope.customerId))
            : tx.update(searches).set({ status: "paused" }).where(eq(searches.id, id)),
        );
        return { toolCalls: [call("send_nothing", { reason: "None fits." })] };
      };
      await checkNow(h, id);
      expect((await carsOf(h, id))[0]?.status, change).toBe("considered");
      expect(alertRequests(h), change).toHaveLength(1);
      const steps = await scope.run((tx) =>
        tx.select().from(runSteps).where(eq(runSteps.kind, "tool_result")),
      );
      expect(JSON.stringify(steps.map((step) => step.content)), change).toContain(
        '"status":"held"',
      );
    });
  }

  it("asks the model at most twice: once more after a refused call, and no more", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    const texts = h.messaging.bodies(phone).length;
    // Every answer names a car that is not of this check.
    answer.now = () => ({
      toolCalls: [call("send_alert", { listing_ids: [randomUUID()], message: "Look." })],
    });
    await checkNow(h, id);
    expect(alertRequests(h)).toHaveLength(2);
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect((await carsOf(h, id))[0]?.status).toBe("considered");
  });

  it("never hands a plain-text answer to reply_to_customer", async () => {
    const { h, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = () => ({ toolCalls: [], text: "Here is a great CR-V for you!" });
    await checkNow(h, id);
    const [run] = await scope.run((tx) => tx.select().from(runs).where(eq(runs.trust, "alert")));
    expect(run?.outcome).toBe("no action");
    const tried = await scope.run((tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.runId, run?.id ?? "")),
    );
    expect(tried).toEqual([]);
  });
});

describe("an alert checked again when it is sent", () => {
  it("is not sent by the sweep after the buyer texts STOP, leaves its cars unsettled, and they are offered after START", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    const alert = await recordedNotSent(h, id);
    await h.text(phone, "stop");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    const texts = h.messaging.bodies(phone).length;
    const recorded = (await systemRun(h.ambaron.db, (tx) => tx.select().from(actions))).length;

    h.clock.advanceMinutes(3);
    await h.ambaron.outbox.sweepApproved();
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect(await actionRow(h, alert.id)).toMatchObject({
      status: "failed",
      error: UNASKED_HELD.off,
    });
    // No notice was written about it.
    expect(await systemRun(h.ambaron.db, (tx) => tx.select().from(actions))).toHaveLength(recorded);
    expect((await carsOf(h, id))[0]?.status).toBe("considered");

    await h.text(phone, "start");
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect((await carsOf(h, id))[0]?.status).toBe("shown");
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 2);
  });

  for (const status of ["critical", "opted_out"] as const) {
    it(`is not sent by the sweep once the provider's stored word is ${status}, and its cars are offered by the next check that runs`, async () => {
      const { h, phone, scope, answer } = await setup();
      const id = await runningSearch(h, scope);
      newCar(h);
      answer.now = sendCars();
      const alert = await recordedNotSent(h, id);
      const word = (value: "critical" | "opted_out" | "healthy") =>
        systemRun(h.ambaron.db, (tx) =>
          tx
            .update(conversations)
            .set({ providerHealth: value, providerHealthAt: h.clock.now() })
            .where(eq(conversations.customerId, scope.customerId)),
        );
      await word(status);
      const texts = h.messaging.bodies(phone).length;
      h.clock.advanceMinutes(3);
      await h.ambaron.outbox.sweepApproved();
      expect(h.messaging.bodies(phone)).toHaveLength(texts);
      expect(await actionRow(h, alert.id)).toMatchObject({
        status: "failed",
        error: UNASKED_HELD.paced,
      });
      expect((await carsOf(h, id))[0]?.status).toBe("considered");
      // A later reading lifts it, and the next check offers the same car.
      h.clock.advanceMinutes(60);
      await word("healthy");
      expect(await checkNow(h, id)).toMatchObject({ found: 1 });
      expect((await carsOf(h, id))[0]?.status).toBe("shown");
    });
  }

  it("does not tell the buyer's next run of a held alert as a text that did not go through", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    const alert = await recordedNotSent(h, id);
    await h.text(phone, "stop");
    h.clock.advanceMinutes(3);
    await h.ambaron.outbox.sweepApproved();
    expect(await actionRow(h, alert.id)).toMatchObject({ status: "failed" });

    await h.text(phone, "any news?");
    const shown = stateNoteOf(h.model.requests.at(-1) ?? { messages: [] });
    expect(shown).toContain("texts_to_buyer_that_did_not_go_through");
    expect(shown).not.toContain(String(alert.payload.body));
  });

  it("is not sent by the sweep once the buyer's quiet hours have begun, and the morning's check offers its cars", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    // 7:00 PM in New York: the alert is recorded and not sent.
    advanceTo(h, "2026-11-14T00:00:00.000Z");
    const alert = await recordedNotSent(h, id);
    const texts = h.messaging.bodies(phone).length;
    // 8:05 PM: the sweep finds it approved.
    advanceTo(h, "2026-11-14T01:05:00.000Z");
    await h.ambaron.outbox.sweepApproved();
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect(await actionRow(h, alert.id)).toMatchObject({
      status: "failed",
      error: UNASKED_HELD.quiet,
    });
    expect((await carsOf(h, id))[0]?.status).toBe("considered");

    advanceTo(h, "2026-11-14T14:00:00.000Z");
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect((await carsOf(h, id))[0]?.status).toBe("shown");
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
  });

  it("is not sent by the alert runner's retry of its event once the buyer has turned alerts off", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    // The first try records the alert and dies before it is sent.
    vi.spyOn(h.ambaron.outbox, "dispatch").mockRejectedValueOnce(new Error("the process died"));
    const texts = h.messaging.bodies(phone).length;
    await checkNow(h, id);
    const { event, alert } = await latestAlert(h);
    expect(alert?.status).toBe("approved");
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ unaskedOffAt: h.clock.now() })
        .where(eq(customers.id, scope.customerId)),
    );
    const asked = alertRequests(h).length;
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(events)
        .set({ status: "failed", claimedAt: new Date(0) })
        .where(eq(events.id, event?.id ?? "")),
    );
    expect(await h.ambaron.runner.processEvent(event?.id ?? "")).toMatchObject({
      status: "done",
      replied: false,
    });
    expect(alertRequests(h)).toHaveLength(asked);
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect(await actionRow(h, alert?.id ?? "")).toMatchObject({
      status: "failed",
      error: UNASKED_HELD.off,
    });
    expect((await carsOf(h, id))[0]?.status).toBe("considered");
  });
});

describe("news a check reports until its alert settles it", () => {
  it("reports a gone car whose alert was held again, and one sent or passed no more", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    const sent = await shownCar(h, scope, id);
    fakeListings(h).sell(sent.vin);
    answer.now = () => ({ toolCalls: [] });
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect((await rowOf(h, sent.id))?.status).toBe("shown");

    answer.now = sendCars("That one has sold.");
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect((await rowOf(h, sent.id))?.status).toBe("gone");
    const body = h.messaging.bodies(phone).at(-1) ?? "";
    expect(body).toMatch(/is no longer listed\.\n\nThat one has sold\.$/);
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ checked: 1, found: 0 });

    // One the alert left out is settled as gone too.
    const passed = await shownCar(h, scope, id);
    fakeListings(h).sell(passed.vin);
    answer.now = nothing();
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect((await rowOf(h, passed.id))?.status).toBe("gone");
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ checked: 1, found: 0 });
  });

  it("keeps what a check wrote when its event cannot be handed over, and the next check offers the car", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    const texts = h.messaging.bodies(phone).length;
    const lines: string[] = [];
    vi.spyOn(h.ambaron.router, "ingest").mockRejectedValueOnce(new Error("the database went away"));
    h.clock.advanceMinutes(1);
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(searches).set({ nextCheckAt: h.clock.now() }).where(eq(searches.id, id)),
    );
    expect(await checkFor(h, undefined, (line) => lines.push(line)).run()).toMatchObject({
      found: 1,
    });
    expect(lines).toEqual([
      "searches: a check found cars and its event could not be handed to the router",
    ]);
    // The result was committed before the hand-over: the car is stored, unsettled, and the
    // search has moved on.
    expect((await carsOf(h, id)).map((car) => car.status)).toEqual(["considered"]);
    expect((await searchRow(h, id))?.lastCheckedAt).not.toBeNull();
    expect(alertRequests(h)).toEqual([]);

    // The next check finds no fresh car, and offers this one from the backlog.
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect((await carsOf(h, id))[0]?.status).toBe("shown");
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
  });

  it("puts the drop under the price on its card, from the stored row, and measures the next from the new price", async () => {
    expect(dropLine(24_880, 25_480)).toBe("Down $600 from $25,480");
    expect(dropLine(25_480, 25_480)).toBeNull();
    expect(dropLine(25_600, 25_480)).toBeNull();
    expect(dropLine(null, 25_480)).toBeNull();
    expect(dropLine(24_880, null)).toBeNull();

    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    const car = await shownCar(h, scope, id, 25_480);
    fakeListings(h).setPrice(car.vin, 24_880);
    answer.now = sendCars("The price came down on this one.");
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([
      { listingId: car.id, kind: "price_drop" },
    ]);
    const lines = (h.messaging.bodies(phone).at(-1) ?? "").split("\n");
    const priceLine = lines.findIndex((line) => line.startsWith("$24,880"));
    expect(priceLine).toBeGreaterThan(0);
    expect(lines[priceLine + 1]).toBe("Down $600 from $25,480");
    expect(await rowOf(h, car.id)).toMatchObject({
      status: "shown",
      price: 24_880,
      shownPrice: 24_880,
    });
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ checked: 1, found: 0 });
  });

  it("does not offer a passed drop again until the price falls by enough from the passed price", async () => {
    const { h, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    const car = await shownCar(h, scope, id, 25_000);
    fakeListings(h).setPrice(car.vin, 24_700);
    answer.now = nothing("Still over budget.");
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect(await rowOf(h, car.id)).toMatchObject({ status: "shown", shownPrice: 24_700 });
    // $100 less than the passed price is not enough.
    fakeListings(h).setPrice(car.vin, 24_600);
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ checked: 1, found: 0 });
    // $300 less is.
    fakeListings(h).setPrice(car.vin, 24_400);
    h.clock.advanceMinutes(60);
    expect(await checkNow(h, id)).toMatchObject({ found: 1 });
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([
      { listingId: car.id, kind: "price_drop" },
    ]);
  });

  it("offers the cars of earlier checks with fresh ones, newest first, and never a search's first results", async () => {
    const { h, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    // The search's first results, stored by the tool that saved it at the moment it was made.
    const first = newCar(h);
    const found = await h.ambaron.listings.search(listingQuery({ vins: [first.vin], limit: 1 }));
    const search = await searchRow(h, id);
    const { storeListings } = await import("../src/listings/store.js");
    await scope.run((tx) =>
      storeListings(tx, scope.customerId, id, found.listings, search?.createdAt ?? new Date()),
    );
    h.clock.advanceMinutes(30);
    const earlier = newCar(h);
    answer.now = () => ({ toolCalls: [] });
    await checkNow(h, id);
    const cars = await carsOf(h, id);
    const earlierRow = cars.find((row) => row.vin === earlier.vin);
    const firstRow = cars.find((row) => row.vin === first.vin);
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([
      { listingId: earlierRow?.id, kind: "new" },
    ]);

    h.clock.advanceMinutes(60);
    const fresh = newCar(h);
    await checkNow(h, id);
    const freshRow = (await carsOf(h, id)).find((row) => row.vin === fresh.vin);
    expect((await alertsHandled(h)).at(-1)?.items).toEqual([
      { listingId: freshRow?.id, kind: "new" },
      { listingId: earlierRow?.id, kind: "new" },
    ]);
    // The first result is neither offered nor passed: it is the buyer's to ask for.
    expect((await rowOf(h, firstRow?.id ?? ""))?.status).toBe("considered");
    const rechecks = fakeListings(h).queries.filter((entry) => entry.query.vins.length > 0);
    expect(rechecks.at(-1)?.query.vins).toEqual([earlier.vin]);
  });
});

describe("the alert tools", () => {
  it("are reachable at the alert level only, and no other tool is reachable there", async () => {
    const offered = (trust: ToolContext["trust"]) => toolsFor(trust).map((tool) => tool.name);
    for (const trust of ["customer", "third_party", "system"] as const) {
      expect(offered(trust)).not.toContain("send_alert");
      expect(offered(trust)).not.toContain("send_nothing");
    }
    expect(offered("alert").sort()).toEqual(["send_alert", "send_nothing"]);
    const { h, scope } = await setup();
    for (const trust of ["customer", "third_party", "system"] as const) {
      const ctx = alertContext(
        h,
        scope,
        randomUUID(),
        { searchId: randomUUID(), items: [] },
        trust,
      );
      for (const [name, args] of [
        ["send_alert", { listing_ids: [randomUUID()], message: "Hi." }],
        ["send_nothing", { reason: "none" }],
      ] as const) {
        expect(await executeTool(ctx, name, JSON.stringify(args)), `${trust} ${name}`).toEqual({
          ok: false,
          error: `the tool "${name}" is not available in this run`,
        });
      }
    }
    expect(allowAlert("customer")).toBeUndefined();
    expect(allowAlert("alert")?.reason).toBeTruthy();
  });

  it("are, with the Buying Pass's four tools that text code's own words, turn_off_texts and a dealer's run's finish, the only tools that end a run, by their own declaration", () => {
    // end_buying_pass's question must stay Ambaron's latest text for the buyer's YES to count;
    // explain_pass_refund's rule, send_dealer_plan's plan and show_quotes's quotes are code's words
    // with nothing added after them (docs/pass.md); turn_off_texts's confirmation, or nothing, is
    // the whole answer to a stop (rule 11). ask_dealer's, answer_dealer's, accept_quote's and
    // deal_fell_through's question must stay Ambaron's latest text for the buyer's YES to count
    // (docs/dealers.md, "Negotiation"). text_dealer's and call_dealer's question must stay
    // Ambaron's latest text for the buyer's YES to count (docs/reaching.md, docs/voice.md).
    const ending = [
      "send_alert",
      "send_nothing",
      "ask_dealer",
      "answer_dealer",
      "accept_quote",
      "deal_fell_through",
      "end_buying_pass",
      "explain_pass_refund",
      "send_dealer_plan",
      "show_quotes",
      "turn_off_texts",
      "text_dealer",
      "call_dealer",
      "finish",
      // Step 4: find_shops's cards and ask_to_call_shops's question are code's words, and the
      // question must stay the owner's latest text for their YES to count (docs/shops.md).
      "find_shops",
      "ask_to_call_shops",
      // Step 4: owner agent: the member's tools whose text is code's whole answer.
      "check_estimate",
      "show_shop_quotes",
      "note_estimate",
      "car_recalls",
      "renewal_dates",
      "savings_tally",
      // End of step 4: owner agent.
    ];
    for (const { name } of toolMarks()) {
      expect(toolEndsRun(name), name).toBe(ending.includes(name));
    }
    expect(toolEndsRun("a_tool_the_model_made_up")).toBe(false);
  });

  it("take what the real model sends, and refuse the all-zeros id among the listing ids", async () => {
    const { h, scope } = await setup();
    const ctx = alertContext(h, scope, randomUUID(), { searchId: randomUUID(), items: [] });
    const zero = "00000000-0000-0000-0000-000000000000";
    expect(
      await executeTool(
        ctx,
        "send_alert",
        JSON.stringify({ listing_ids: [zero], message: "A good one." }),
      ),
    ).toEqual({
      ok: false,
      error:
        "listing_ids was the all-zeros placeholder, which is never a real id. Give an id from what you know or from a tool's answer, or do not use this tool.",
    });
    for (const wrong of [
      { listing_ids: [], message: "A good one." },
      { listing_ids: [randomUUID(), randomUUID(), randomUUID(), randomUUID()], message: "Four." },
      { listing_ids: [randomUUID()], message: "x".repeat(321) },
      { listing_ids: [randomUUID()], message: "   " },
    ]) {
      expect(String((await executeTool(ctx, "send_alert", JSON.stringify(wrong))).error)).toMatch(
        /^invalid arguments: /,
      );
    }
    expect(
      String(
        (await executeTool(ctx, "send_nothing", JSON.stringify({ reason: "x".repeat(201) }))).error,
      ),
    ).toMatch(/^invalid arguments: /);
    // A real model's call with an id of this check's: it is checked against the event's items.
    const same = randomUUID();
    expect(
      await executeTool(
        ctx,
        "send_alert",
        JSON.stringify({ listing_ids: [same, same], message: "Twice." }),
      ),
    ).toEqual({ ok: false, error: "name each car once." });
  });
});

/**
 * Messages left out of the set on purpose (2026-11-30): a stop of some cars or one search, an
 * answer to a car and not to the texts, the plan, "stop it", a wrong number, and a longer
 * message that only holds a phrase of the set.
 */
const NOT_A_STOP = [
  "stop sending white cars",
  "stop sending me white cars",
  "stop showing me hondas",
  "stop looking",
  "stop my search",
  "cancel my search",
  "end my search",
  "pause alerts",
  "not interested",
  "no thanks",
  "no",
  "pass",
  "cancel plus",
  "cancel my plan",
  "cancel my subscription",
  "stop it",
  // After an alert or a question these can mean one car or one search.
  "stop sending me these",
  "stop sending these",
  "can you stop",
  // Punctuation that changes the meaning: "skip that, and text me", and questions about
  // the word.
  "Don't, text me.",
  "'STOP'?",
  "optout?",
  "stop?",
  "unsubscribe?",
  "wrong number",
  "please stop texting me about the civic",
  "ok stop texting me now thanks",
] as const;

describe("the opt-out words", () => {
  it("read a whole message only, trimmed and in any case", () => {
    for (const word of OPT_OUT_WORDS) {
      expect(readOptOut(word), word).toBe("off");
      expect(readOptOut(`  ${word.toUpperCase()} `), word).toBe("off");
    }
    for (const word of OPT_IN_WORDS) {
      expect(readOptOut(word), word).toBe("on");
      expect(readOptOut(` ${word.toUpperCase()}\n`), word).toBe("on");
    }
    expect([...OPT_OUT_WORDS].sort()).toEqual(
      [
        "cancel",
        "end",
        "quit",
        "revoke",
        "stop",
        "stop all",
        "stopall",
        "unsubscribe",
        "optout",
        "opt out",
        "opt-out",
      ].sort(),
    );
    expect([...OPT_IN_WORDS].sort()).toEqual(
      ["start", "unstop", "optin", "opt in", "opt-in"].sort(),
    );
    for (const words of [
      "stop sending me white cars",
      "start a new search",
      "end my search",
      "cancel my plan",
      "opt out of white cars",
      "opt in to alerts please",
      "",
    ]) {
      expect(readOptOut(words), words).toBeUndefined();
    }
    // Read as ordinary messages until the stop in ordinary words (2026-11-30): made plain,
    // each is now one of the set, so each turns alerts off.
    for (const words of ["please stop", "stop!", "I want to opt out"]) {
      expect(readOptOut(words), words).toBe("off");
    }
    // A question about the word is still an ordinary message.
    for (const words of ["optout?", "stop?", "unsubscribe?"]) {
      expect(readOptOut(words), words).toBeUndefined();
    }
  });

  it("make a message plain by its fixed steps and no others", () => {
    expect(plainMessage("  STOP  ")).toBe("stop");
    expect(plainMessage("Don't text me")).toBe("dont text me");
    // The apostrophe an iPhone types.
    expect(plainMessage("Don\u2019t text me")).toBe("dont text me");
    // An apostrophe only between two letters: a quoted word keeps its quotes.
    expect(plainMessage("'STOP'")).toBe("'stop'");
    expect(plainMessage("\u2019stop\u2019")).toBe("\u2019stop\u2019");
    expect(plainMessage("dont' text me")).toBe("dont' text me");
    // A comma is never rewritten.
    expect(plainMessage("Stop, please.")).toBe("stop, please");
    expect(plainMessage("stop,please")).toBe("stop,please");
    expect(plainMessage("Don't, text me.")).toBe("dont, text me");
    expect(plainMessage("stop \t\n texting   me")).toBe("stop texting me");
    expect(plainMessage("Stop texting me!!!")).toBe("stop texting me");
    expect(plainMessage("stop! . ")).toBe("stop");
    // A question mark is never taken off: "stop?" asks about the word.
    expect(plainMessage("stop?")).toBe("stop?");
    expect(plainMessage("stop?!")).toBe("stop?");
    expect(plainMessage("'STOP'?")).toBe("'stop'?");
    // Only at the end: a stop inside the message stays, and so does every other character.
    expect(plainMessage("stop. thanks")).toBe("stop. thanks");
    expect(plainMessage("...stop")).toBe("...stop");
    expect(plainMessage("stop \u{1F64F}")).toBe("stop \u{1F64F}");
    expect(plainMessage("opt-out")).toBe("opt-out");
    expect(plainMessage("stop: texting me")).toBe("stop: texting me");
    expect(plainMessage("")).toBe("");
    expect(plainMessage(" !. ")).toBe("");
  });

  it("hold every core alone and with one polite word in front or behind, never both", () => {
    expect(POLITE_BEFORE).toEqual(["please", "pls", "plz"]);
    expect(POLITE_AFTER).toEqual(["please", "pls", "thanks", "thank you"]);
    expect(OPT_OUT_QUESTIONS).toEqual(["can you stop texting me", "could you stop texting me"]);
    // Every opt-out word is a core, so "Stop." and "please unsubscribe" count.
    for (const word of OPT_OUT_WORDS) {
      expect(OPT_OUT_CORES, word).toContain(word);
    }
    for (const question of OPT_OUT_QUESTIONS) {
      expect(OPT_OUT_CORES, question).toContain(question);
    }
    expect(new Set(OPT_OUT_CORES).size).toBe(OPT_OUT_CORES.length);
    // Each core is already plain, so it can be met at all.
    for (const core of OPT_OUT_CORES) {
      expect(plainMessage(core), core).toBe(core);
    }
    // Each core alone and in fourteen polite forms (seven words, joined with and without a
    // comma), and a question core's fifteen forms again with a closing "?".
    const forms = 1 + 2 * (POLITE_BEFORE.length + POLITE_AFTER.length);
    expect(OPT_OUT_PHRASES.size).toBe((OPT_OUT_CORES.length + OPT_OUT_QUESTIONS.length) * forms);
    expect(OPT_OUT_PHRASES.size).toBe(930);
    // A question mark ends only a question core's form.
    for (const phrase of OPT_OUT_PHRASES) {
      if (phrase.includes("?")) {
        expect(phrase.endsWith("?"), phrase).toBe(true);
        expect(
          OPT_OUT_QUESTIONS.some((question) => phrase.includes(question)),
          phrase,
        ).toBe(true);
      }
    }
    for (const core of OPT_OUT_CORES) {
      const asked = OPT_OUT_QUESTIONS.includes(core);
      for (const end of asked ? ["", "?"] : [""]) {
        expect(readOptOut(`${core}${end}`), `${core}${end}`).toBe("off");
        for (const before of POLITE_BEFORE) {
          for (const join of [" ", ", "]) {
            const words = `${before}${join}${core}${end}`;
            expect(readOptOut(words), words).toBe("off");
          }
          for (const after of POLITE_AFTER) {
            const both = `${before} ${core} ${after}${end}`;
            expect(readOptOut(both), both).toBeUndefined();
          }
        }
        for (const after of POLITE_AFTER) {
          for (const join of [" ", ", "]) {
            const words = `${core}${join}${after}${end}`;
            expect(readOptOut(words), words).toBe("off");
          }
        }
      }
      if (!asked) {
        expect(readOptOut(`${core}?`), `${core}?`).toBeUndefined();
      }
    }
    // As a buyer types them.
    for (const words of [
      "Stop.",
      "please unsubscribe",
      "Please stop texting me!",
      "Please, stop texting me!",
      "Don\u2019t text me anymore.",
      "Do not contact me",
      "STOP SENDING ME THESE MESSAGES",
      "Take me off your list, thanks.",
      "can you stop texting me",
      "can you stop texting me?",
      "Can you stop texting me please?",
      "Could you stop texting me, thanks?",
      "Pls, could you stop texting me?",
      "Leave me alone!!",
      "Turn off alerts pls",
      "no more texts, thank you",
      "I want to opt out",
    ]) {
      expect(readOptOut(words), words).toBe("off");
    }
    // A comma anywhere else, or one with no space after it, makes a different message.
    for (const words of ["stop texting, me", "stop texting me,thanks", "please ,stop texting me"]) {
      expect(readOptOut(words), words).toBeUndefined();
    }
  });

  it("leave out a stop of some cars or one search, an answer to a car, the plan, and a longer message", () => {
    for (const words of NOT_A_STOP) {
      expect(readOptOut(words), words).toBeUndefined();
    }
    // Turning texts back on stays exact: "start." is not made plain.
    expect(readOptOut("start.")).toBeUndefined();
    expect(readOptOut("please start")).toBeUndefined();
    expect(readOptOut("Start")).toBe("on");
  });

  it("hold no phrase that is one of the plan's or the searches' whole-message commands", () => {
    // The opt-out gate runs first, so a phrase of the set would take such a command's place.
    const commands = new WholeMessageCommands();
    registerPlanCommands(commands, {} as Parameters<typeof registerPlanCommands>[1]);
    registerSearchCommands(commands, {} as Parameters<typeof registerSearchCommands>[1]);
    const words = [...commands.words(), ...MANAGE_PLAN_WORDS];
    expect(words).toEqual(
      expect.arrayContaining(["pause", "resume", "end my search", "manage plan", "cancel my plan"]),
    );
    for (const word of words) {
      expect(OPT_OUT_PHRASES.has(plainMessage(word)), word).toBe(false);
      expect(readOptOut(word), word).toBeUndefined();
    }
  });

  it("turn alerts off for a stop in ordinary words exactly as for stop, and the second in silence", async () => {
    const { h, phone, scope } = await setup();
    h.messaging.readsOptOutKeywords = true;
    const asked = h.model.requests.length;
    const texts = h.messaging.bodies(phone).length;
    await h.text(phone, "Please stop texting me!");
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    expect(h.messaging.sent.at(-1)?.message.confirmsOptOut).toBe(true);
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
    const [buyer] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(customers).where(eq(customers.id, scope.customerId)),
    );
    expect(buyer?.unaskedOffAt).toEqual(h.clock.now());
    // A second stop, in other words, while texts are off: nothing recorded, no model run.
    h.clock.advanceMinutes(1);
    await h.text(phone, "Don\u2019t text me again.");
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
    // "start." is an ordinary message, and START turns them back on.
    await h.text(phone, "start.");
    expect(h.model.requests.length).toBeGreaterThan(asked);
    await h.text(phone, "START");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_ON_TEXT);
    // On a paid plan, the same confirmation as "cancel" gets, with the line on the plan.
    await setPlan(h, scope, "owner_small");
    await h.text(phone, "cancel my alerts please");
    expect(h.messaging.bodies(phone).at(-1)).toBe(`${ALERTS_OFF_TEXT} ${CANCEL_PLAN_LINE}`);
  });

  it("record the confirmation of a phrase under the event's own key, as for stop", async () => {
    const { h, scope } = await setup();
    const gate = optOutGate({
      outbox: h.ambaron.outbox,
      clock: h.clock,
      config: h.ambaron.config,
      db: h.ambaron.db,
    });
    const input = await gateInput(h, scope, "Take me off your list, thanks.");
    expect(await gate.check(input)).toBe("handled");
    const [recorded] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.idempotencyKey, optOutTextKey(input.eventId))),
    );
    expect(recorded?.payload).toMatchObject({ body: ALERTS_OFF_TEXT, confirmsOptOut: true });
  });

  it("let every message left out of the set through to the next gate, turning nothing off", async () => {
    const { h, phone, scope } = await setup();
    // A paid plan, so the month's texts do not run out before the list does.
    await setPlan(h, scope, "owner_small");
    const gate = optOutGate({
      outbox: h.ambaron.outbox,
      clock: h.clock,
      config: h.ambaron.config,
      db: h.ambaron.db,
    });
    for (const words of NOT_A_STOP) {
      expect(await gate.check(await gateInput(h, scope, words)), words).toBe("go_on");
    }
    for (const words of NOT_A_STOP) {
      const asked = h.model.requests.length;
      await h.text(phone, words);
      // The plan's words may be answered by their own command, which code acts on at any
      // time; every other one is answered by the model.
      if (!MANAGE_PLAN_WORDS.some((command) => command === words)) {
        expect(h.model.requests.length, words).toBeGreaterThan(asked);
      }
      expect(h.messaging.bodies(phone).at(-1), words).not.toBe(ALERTS_OFF_TEXT);
    }
    const [buyer] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(customers).where(eq(customers.id, scope.customerId)),
    );
    expect(buyer?.unaskedOffAt).toBeNull();
  });

  it("read the new opt-out and opt-in words in several casings", () => {
    for (const word of ["OPTOUT", "optout", "OptOut", "OPT OUT", "opt out", "Opt Out", "OPT-OUT"]) {
      expect(readOptOut(word), word).toBe("off");
      expect(readOptOut(`  ${word}\n`), word).toBe("off");
    }
    for (const word of ["opt-out", "Opt-out"]) {
      expect(readOptOut(word), word).toBe("off");
    }
    for (const word of ["OPTIN", "optin", "OptIn", "OPT IN", "opt in", "Opt-In", "opt-in"]) {
      expect(readOptOut(word), word).toBe("on");
    }
  });

  it("read every message after which the texting provider blocks the number, so no buyer it blocked is one we think wants texts", () => {
    // Written out here, as Linq's documentation and API contract were read on 2026-11-30, and
    // not taken from the constant: dropping a keyword from the code must fail this test, not
    // shrink it. The keyword is the whole trimmed message.
    const provider = [
      "STOP",
      "UNSUBSCRIBE",
      "CANCEL",
      "END",
      "QUIT",
      " STOP\n",
      "  QUIT ",
      // "opt out" in any casing, with a space, a hyphen or neither.
      "OPT OUT",
      "opt out",
      "Opt Out",
      "OPT-OUT",
      "opt-out",
      "Opt-Out",
      "oPt-OuT",
      "OPTOUT",
      "optout",
      "OptOut",
      " optout\n",
    ];
    for (const word of provider) {
      expect(isLinqOptOutKeyword(word), JSON.stringify(word)).toBe(true);
      expect(readOptOut(word), JSON.stringify(word)).toBe("off");
    }
    // Linq counts the five only in exact upper case; ours reads every casing. Neither reads a
    // sentence, and Linq reads no other joining of "opt out".
    for (const word of [
      "stop",
      "Stop",
      "Unsubscribe",
      "cancel",
      "End",
      "quit",
      "STOP!",
      "opt  out",
      "opt_out",
      "opt out please",
      "please stop texting me",
    ]) {
      expect(isLinqOptOutKeyword(word), word).toBe(false);
    }
  });

  it("have the stand-in texting adapter play the provider's block by the same keywords", () => {
    const fake = new FakeMessaging();
    fake.readsOptOutKeywords = true;
    const phone = newPhone();
    for (const word of [" STOP\n", "optout", "Opt-Out", "opt out", "QUIT"]) {
      fake.heard(phone, word);
      expect(fake.optedOutAtProvider.has(phone), JSON.stringify(word)).toBe(true);
      // Anything that is not a keyword lifts the block, a lower-case "stop" among them.
      fake.heard(phone, "stop");
      expect(fake.optedOutAtProvider.has(phone), JSON.stringify(word)).toBe(false);
    }
  });

  it("turn alerts off for OPTOUT and back on for OPTIN, with the same fixed texts and no model run", async () => {
    const { h, phone } = await setup();
    h.messaging.readsOptOutKeywords = true;
    const asked = h.model.requests.length;
    await h.text(phone, "OPTOUT");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    expect(h.messaging.sent.at(-1)?.message.confirmsOptOut).toBe(true);
    await h.text(phone, "Opt In");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_ON_TEXT);
    await h.text(phone, "opt-out");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    await h.text(phone, "optin");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_ON_TEXT);
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.refusedAsOptedOut).toEqual([]);
  });

  it("turn alerts off with no model run and one fixed text, keep the searches, and the check and the idle question skip the buyer", async () => {
    const { h, phone, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    answer.now = sendCars();
    const asked = h.model.requests.length;
    await h.text(phone, "  Stop ");
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    const [buyer] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(customers).where(eq(customers.id, scope.customerId)),
    );
    expect(buyer?.unaskedOffAt).toEqual(h.clock.now());
    // The searches are kept as they were.
    expect((await searchRow(h, id))?.status).toBe("active");
    // No check runs for the buyer, so no event is raised.
    newCar(h);
    const queries = fakeListings(h).queries.length;
    expect(await checkNow(h, id)).toMatchObject({ checked: 0, found: 0, held: 0 });
    expect(fakeListings(h).queries).toHaveLength(queries);
    expect(await alertsHandled(h)).toEqual([]);
    // Nor is the idle question planned, however long the buyer is quiet.
    h.clock.advanceMinutes(60 * 24 * 30);
    expect(await h.ambaron.timerSweep.plan()).toBe(0);
    // The conversation model is told, in the state note, that alerts are off.
    await h.text(phone, "hi");
    const note = JSON.stringify(h.model.requests.at(-1)?.messages.at(-1));
    expect(note).toContain("Alerts are off");
    expect(h.model.requests.at(-1)?.system).toContain("texting START turns them back on");

    // "start" turns them back on, and the check runs again from where it left off.
    await h.text(phone, "START");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_ON_TEXT);
    const [after] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(customers).where(eq(customers.id, scope.customerId)),
    );
    expect(after?.unaskedOffAt).toBeNull();
    await h.text(phone, "hi again");
    expect(JSON.stringify(h.model.requests.at(-1)?.messages.at(-1))).not.toContain(
      "Alerts are off",
    );
  });

  it("tell a buyer on a paid plan how to cancel the plan, and a free buyer nothing more", async () => {
    expect(CANCEL_PLAN_LINE).toBe('To cancel your plan, text "cancel my plan".');
    const { h, phone, scope } = await setup();
    await h.text(phone, "cancel");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    // Turning them back on says nothing about the plan.
    await h.text(phone, "start");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_ON_TEXT);
    await setPlan(h, scope, "owner_small");
    await h.text(phone, "cancel");
    expect(h.messaging.bodies(phone).at(-1)).toBe(`${ALERTS_OFF_TEXT} ${CANCEL_PLAN_LINE}`);
  });

  it("reads cancel and end as opt-out words before any other reader, and an ordinary message as one", async () => {
    const { h, phone } = await setup();
    for (const word of ["cancel", "END", "quit"]) {
      const asked = h.model.requests.length;
      await h.text(phone, word);
      expect(h.model.requests, word).toHaveLength(asked);
      expect(h.messaging.bodies(phone).at(-1), word).toBe(ALERTS_OFF_TEXT);
      // Back on, so the next word is a fresh opt-out with its own confirmation.
      await h.text(phone, "start");
    }
    const asked = h.model.requests.length;
    await h.text(phone, "stop sending me white cars");
    expect(h.model.requests.length).toBeGreaterThan(asked);
  });

  it("give the same answer and change nothing twice when the event is run again", async () => {
    const { h, phone, scope } = await setup();
    const gate = optOutGate({
      outbox: h.ambaron.outbox,
      clock: h.clock,
      config: h.ambaron.config,
      db: h.ambaron.db,
    });
    const [message] = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.direction, "in")).limit(1),
    );
    const input = {
      scope,
      eventId: randomUUID(),
      message: {
        id: message?.id ?? "",
        conversationId: message?.conversationId ?? "",
        channel: "imessage" as const,
        body: "stop",
        createdAt: h.clock.now(),
      },
    };
    const texts = h.messaging.bodies(phone).length;
    expect(await gate.check(input)).toBe("handled");
    const first = (
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(customers).where(eq(customers.id, scope.customerId)),
      )
    )[0]?.unaskedOffAt;
    h.clock.advanceMinutes(5);
    expect(await gate.check(input)).toBe("handled");
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
    const again = (
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(customers).where(eq(customers.id, scope.customerId)),
      )
    )[0]?.unaskedOffAt;
    expect(again).toEqual(first);
    // A second "stop" keeps the first moment, and is answered in silence: no text is recorded.
    const second = randomUUID();
    expect(await gate.check({ ...input, eventId: second })).toBe("handled");
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .select()
          .from(actions)
          .where(eq(actions.idempotencyKey, optOutTextKey(second))),
      ),
    ).toEqual([]);
    const kept = (
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(customers).where(eq(customers.id, scope.customerId)),
      )
    )[0]?.unaskedOffAt;
    expect(kept).toEqual(first);
    // An ordinary message of another event goes on. (This event's own confirmation is stored, so
    // the gate would settle any message of it: an event's message never changes.)
    expect(
      await gate.check({
        ...input,
        eventId: randomUUID(),
        message: { ...input.message, body: "hello" },
      }),
    ).toBe("go_on");
  });

  /** The gate's input for one event of this buyer whose whole message is `body`. */
  async function gateInput(h: Harness, scope: Scope, body: string, eventId: string = randomUUID()) {
    const [message] = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.direction, "in")).limit(1),
    );
    return {
      scope,
      eventId,
      message: {
        id: message?.id ?? "",
        conversationId: message?.conversationId ?? "",
        channel: "imessage" as const,
        body,
        createdAt: h.clock.now(),
      },
    };
  }

  const gateOf = (h: Harness) =>
    optOutGate({
      outbox: h.ambaron.outbox,
      clock: h.clock,
      config: h.ambaron.config,
      db: h.ambaron.db,
    });

  it("send the confirmation through the provider's block, asking it to override the opt-out once, and never again for that opt-out", async () => {
    const { h, phone, scope } = await setup();
    h.messaging.readsOptOutKeywords = true;
    await h.text(phone, "STOP");
    // The provider blocked the number on the keyword, and still the confirmation went out.
    expect(h.messaging.optedOutAtProvider.has(phone)).toBe(true);
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    expect(h.messaging.sent.at(-1)?.message.confirmsOptOut).toBe(true);
    expect(h.messaging.overridesAsked).toHaveLength(1);
    // The stored text carries the mark; no other text of the buyer's does.
    const texts = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(actions).where(eq(actions.customerId, scope.customerId)),
    );
    expect(texts.filter((text) => text.payload.confirmsOptOut === true)).toHaveLength(1);
    expect(h.messaging.sent.filter((sent) => sent.message.confirmsOptOut)).toHaveLength(1);

    // A retry of the first STOP's event finds its confirmation by its key, sent, and sends
    // nothing again.
    const gate = gateOf(h);
    const keys = new Set(texts.map((text) => text.idempotencyKey));
    const ours = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: events.id }).from(events).where(eq(events.customerId, scope.customerId)),
    );
    const first = ours.find((row) => keys.has(optOutTextKey(row.id)));
    const retry = await gateInput(h, scope, "STOP", first?.id);
    expect(await gate.check(retry)).toBe("handled");
    expect(await gate.check(retry)).toBe("handled");
    expect(h.messaging.overridesAsked).toHaveLength(1);

    // A second STOP, with the provider's block still in place, is answered in silence: no
    // second confirmation, so the override is asked for once for one opt-out.
    const sent = h.messaging.sent.length;
    await h.text(phone, "STOP");
    expect(h.messaging.sent).toHaveLength(sent);
    expect(h.messaging.overridesAsked).toHaveLength(1);

    // "start" lifts the provider's block with the message itself: its confirmation asks nothing.
    await h.text(phone, "START");
    expect(h.messaging.optedOutAtProvider.has(phone)).toBe(false);
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_ON_TEXT);
    expect(h.messaging.sent.at(-1)?.message).not.toHaveProperty("confirmsOptOut");
    // A STOP after START is a new opt-out, with one confirmation and one override of its own.
    await h.text(phone, "STOP");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    expect(h.messaging.overridesAsked).toHaveLength(2);
  });

  it("never sends the confirmation a second time once its outcome is unknown", async () => {
    const { h, scope } = await setup();
    const gate = gateOf(h);
    const input = await gateInput(h, scope, "stop");
    h.messaging.mode = "unknown";
    expect(await gate.check(input)).toBe("handled");
    expect(h.messaging.overridesAsked).toHaveLength(1);
    h.messaging.mode = "ok";
    expect(await gate.check(input)).toBe("handled");
    await h.ambaron.outbox.sweepApproved(0);
    expect(h.messaging.overridesAsked).toHaveLength(1);
    const [confirmation] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.idempotencyKey, optOutTextKey(input.eventId))),
    );
    expect(confirmation?.status).toBe("unknown");
  });

  it("log which case a refusal because the buyer opted out is: the confirmation itself, or a text while our switch is off too", async () => {
    const { h, phone } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const refusal = () =>
      new RecipientOptedOut("the provider refused the text: HTTP 403, code 2024", 403, 2024);
    const outboxLines = () =>
      warn.mock.calls.map((args) => String(args[0])).filter((line) => line.startsWith("outbox:"));
    // The provider refuses the confirmation though it asked for the override.
    vi.spyOn(h.messaging, "send").mockRejectedValueOnce(refusal());
    const stopped = await h.text(phone, "stop");
    if (stopped.status !== "accepted") {
      throw new Error("the stop was not taken");
    }
    // Each row by its own key or event: both are written at the fixed clock's one moment.
    const [confirmation] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.idempotencyKey, optOutTextKey(stopped.eventId))),
    );
    expect(confirmation?.payload.confirmsOptOut).toBe(true);
    expect(confirmation?.status).toBe("failed");
    expect(outboxLines()).toEqual([
      `outbox: text ${confirmation?.id} was the opt-out's confirmation, and the texting provider refused it as a text to a buyer who opted out, though it asked to override that`,
    ]);
    // A reply refused the same way while our switch is off: the line says ours is off too.
    vi.spyOn(h.messaging, "send").mockRejectedValueOnce(refusal());
    const asked = await h.text(phone, "hi");
    if (asked.status !== "accepted") {
      throw new Error("the question was not taken");
    }
    const replies = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: actions.id, status: actions.status })
        .from(actions)
        .innerJoin(runs, eq(runs.id, actions.runId))
        .where(and(eq(runs.eventId, asked.eventId), eq(actions.kind, "message.send"))),
    );
    expect(replies).toHaveLength(1);
    const [reply] = replies;
    expect(reply?.status).toBe("failed");
    expect(outboxLines().at(-1)).toBe(
      `outbox: text ${reply?.id} was refused by the texting provider as a text to a buyer who opted out, and their unasked texts are off here too`,
    );
  });

  it("take a refusal because the buyer opted out at the provider as final: one request, no words alone, and one fixed log line", async () => {
    const { h, phone, scope, answer } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    // The provider holds an opt-out that our own switch does not, and refuses pictures too.
    h.messaging.optOutAtProvider(phone);
    h.messaging.refusePictures = { status: 400, code: 1005 };
    const attempts = h.messaging.attempts;
    await checkNow(h, id);
    expect(alertRequests(h)).toHaveLength(1);
    expect(h.messaging.attempts).toBe(attempts + 1);
    expect(h.messaging.refusedAsOptedOut).toHaveLength(1);
    expect(h.messaging.refusedForPictures).toEqual([]);
    expect(h.messaging.overridesAsked).toEqual([]);
    const alerts = (
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(actions).where(eq(actions.customerId, scope.customerId)),
      )
    ).filter((action) => action.payload.unasked === true);
    expect(alerts).toHaveLength(1);
    const [alert] = alerts;
    expect(alert?.status).toBe("failed");
    expect(alert?.error).toContain("HTTP 403, code 2024");
    // The car was not shown: the next check offers it again.
    expect((await carsOf(h, id))[0]?.status).toBe("considered");
    const lines = warn.mock.calls
      .map((args) => String(args[0]))
      .filter((line) => line.startsWith("outbox:"));
    expect(lines).toEqual([
      `outbox: text ${alert?.id} was refused by the texting provider as a text to a buyer who opted out, while their unasked texts are still on here`,
    ]);
    // Nothing tries it again: not the sweep of approved actions, once it is due to look...
    h.clock.advanceMinutes(10);
    await h.ambaron.outbox.sweepApproved();
    expect(h.messaging.attempts).toBe(attempts + 1);
    // ...nor a replay of the check's event, which finds the alert recorded, failed, and asks
    // no model.
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.type, "search.found")),
    );
    expect(alert?.idempotencyKey).toBe(alertTextKey(event?.id ?? ""));
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(events)
        .set({ status: "failed", claimedAt: new Date(0) })
        .where(eq(events.id, event?.id ?? "")),
    );
    await h.ambaron.runner.processEvent(event?.id ?? "");
    expect(alertRequests(h)).toHaveLength(1);
    expect(h.messaging.attempts).toBe(attempts + 1);
    expect(h.messaging.refusedAsOptedOut).toHaveLength(1);
    const [after] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.id, alert?.id ?? "")),
    );
    expect(after?.status).toBe("failed");
  });

  it("after STOP answer the buyer's next question, since their message lifts the provider's block, and send nothing unasked until START", async () => {
    const { h, phone, scope, answer } = await setup();
    h.messaging.readsOptOutKeywords = true;
    const id = await runningSearch(h, scope);
    answer.now = sendCars();
    await h.text(phone, "STOP");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    expect(h.messaging.optedOutAtProvider.has(phone)).toBe(true);

    // The buyer asks something ordinary: the provider lifts its block, and the answer goes out.
    const sent = h.messaging.sent.length;
    await h.text(phone, "hi");
    expect(h.messaging.optedOutAtProvider.has(phone)).toBe(false);
    expect(h.messaging.bodies(phone).at(-1)).toBe("Hello.");
    expect(h.messaging.sent).toHaveLength(sent + 1);
    expect(h.messaging.refusedAsOptedOut).toEqual([]);

    // Our own switch still holds alerts back: a check finds a car and nothing is asked or sent.
    newCar(h);
    const attempts = h.messaging.attempts;
    expect(await checkNow(h, id)).toMatchObject({ checked: 0 });
    expect(alertRequests(h)).toEqual([]);
    expect(h.messaging.attempts).toBe(attempts);

    // START turns them back on, and the next check's alert goes out.
    await h.text(phone, "START");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_ON_TEXT);
    await checkNow(h, id);
    expect(alertRequests(h)).toHaveLength(1);
    expect((await carsOf(h, id)).some((car) => car.status === "shown")).toBe(true);
    expect(h.messaging.overridesAsked).toHaveLength(1);
  });

  it("fail the try, and do not answer handled, while another worker still holds the confirmation's send", async () => {
    const { h, scope } = await setup();
    const gate = gateOf(h);
    const input = await gateInput(h, scope, "stop");
    let second: unknown;
    h.messaging.whileSending = async () => {
      h.messaging.whileSending = undefined;
      // A second worker with the same event, while the first is still at the provider.
      second = await gate.check(input).then(
        (answer) => answer,
        (error: unknown) => error,
      );
    };
    expect(await gate.check(input)).toBe("handled");
    expect(second).toBeInstanceOf(Error);
    expect((second as Error).message).toBe(
      "the opt-out's confirmation is still being sent by another worker, so this try waits for it",
    );
    // One confirmation went out, once; asked again once it has settled, the gate answers.
    expect(h.messaging.overridesAsked).toHaveLength(1);
    expect(await gate.check(input)).toBe("handled");
    expect(h.messaging.overridesAsked).toHaveLength(1);
  });

  it("write nothing from a gate whose run lost its event: a stale STOP after a later START leaves alerts on and records no confirmation", async () => {
    const { h, phone, scope } = await setup();
    await h.text(phone, "stop");
    await h.text(phone, "start");
    // An event this run no longer holds: finished, as one dropped or taken over would be.
    const later = await h.text(phone, "hello there");
    if (later.status !== "accepted") {
      throw new Error("the text was not taken");
    }
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.id, later.eventId)),
    );
    expect(row?.status).not.toBe("processing");
    const stale = customerScope(h.ambaron.db, scope.customerId, {
      eventId: later.eventId,
      attempt: row?.attempts ?? 1,
      now: () => h.clock.now(),
    });
    const input = { ...(await gateInput(h, scope, "stop", later.eventId)), scope: stale };
    const sent = h.messaging.sent.length;
    await expect(gateOf(h).check(input)).rejects.toBeInstanceOf(ClaimLost);
    const [buyer] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(customers).where(eq(customers.id, scope.customerId)),
    );
    expect(buyer?.unaskedOffAt).toBeNull();
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .select()
          .from(actions)
          .where(eq(actions.idempotencyKey, optOutTextKey(later.eventId))),
      ),
    ).toEqual([]);
    // Housekeeping finds nothing of it to send.
    h.clock.advanceMinutes(5);
    await h.ambaron.outbox.sweepApproved(0);
    expect(h.messaging.sent).toHaveLength(sent);
  });

  it("send nothing more in a run once a text of it was refused because the buyer opted out: not a second reply, not the plain text, not the fixed line", async () => {
    const WORDS = "It is still listed.";
    const h = harness(database, {
      nothingSaidLine: true,
      script: (request) => {
        const outputs = toolOutputs(request);
        switch (startedBy(request)) {
          case "hi":
            return {
              toolCalls:
                outputs.length > 0
                  ? []
                  : [call("reply_to_customer", { text: "Hello.", finished: true })],
            };
          case "is the CR-V still there?":
            // The reviewer's sequence: two replies in one answer, then, asked again, the same
            // words as plain text.
            return outputs.length > 0
              ? { text: WORDS, toolCalls: [] }
              : {
                  toolCalls: [
                    call("reply_to_customer", { text: WORDS, finished: false }),
                    call("reply_to_customer", { text: WORDS, finished: true }),
                  ],
                };
          default:
            return { toolCalls: [] };
        }
      },
    });
    const phone = newPhone();
    await h.text(phone, "hi");
    const send = vi.spyOn(h.messaging, "send");
    send.mockRejectedValueOnce(
      new RecipientOptedOut("the provider refused the text: HTTP 403, code 2024", 403, 2024),
    );
    const sent = h.messaging.sent.length;
    const asked = await h.text(phone, "is the CR-V still there?");
    // One request reached the provider, and nothing was sent after its refusal.
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.messaging.sent).toHaveLength(sent);
    const outputs = toolOutputs(h.model.requests.at(-1) as ModelRequest);
    expect(outputs).toEqual([
      {
        ok: false,
        status: "failed",
        note: "It did not go out: the buyer has opted out of texts with the texting provider, so no more texts go to them in this run. Stop here.",
      },
      {
        ok: false,
        error:
          "the buyer has opted out of texts with the texting provider, so no more texts go to them in this run. Stop here.",
      },
    ]);
    // The refused reply stays failed, and no other text of the event was recorded: not the
    // runner's send of the plain text, not the never-silent line.
    if (asked.status !== "accepted") {
      throw new Error("the question was not taken");
    }
    const texts = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ status: actions.status, key: actions.idempotencyKey })
        .from(actions)
        .innerJoin(runs, eq(runs.id, actions.runId))
        .where(eq(runs.eventId, asked.eventId)),
    );
    expect(texts.map((text) => text.status)).toEqual(["failed"]);
  });

  it("starts no alert run for a buyer who turned alerts off after the check", async () => {
    const { h, scope, answer } = await setup();
    const id = await runningSearch(h, scope);
    newCar(h);
    answer.now = sendCars();
    const ingest = h.ambaron.router.ingest.bind(h.ambaron.router);
    vi.spyOn(h.ambaron.router, "ingest").mockImplementationOnce(async (event) => {
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .update(customers)
          .set({ unaskedOffAt: h.clock.now() })
          .where(eq(customers.id, scope.customerId)),
      );
      return ingest(event);
    });
    await checkNow(h, id);
    expect(alertRequests(h)).toEqual([]);
    expect((await carsOf(h, id))[0]?.status).toBe("considered");
    const alerts = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: actions.id })
        .from(actions)
        .innerJoin(runs, eq(runs.id, actions.runId))
        .where(and(eq(actions.customerId, scope.customerId), eq(runs.trust, "alert"))),
    );
    expect(alerts).toEqual([]);
  });
});
