// turn_off_texts (docs/alerts.md, rule 11): the buyer's own run turns their unasked texts off for
// a stop in words the opt-out gate does not read, with the gate's own write and confirmation under
// the same key, never asking the texting provider to override a block, ending the run with nothing
// added, and never able to turn texts back on. The check and the idle question look across
// customers, so each test has a database of its own.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { DONE_TEXT, NOTHING_SAID_TEXT } from "../src/agent/runner.js";
import {
  executeTool,
  keyMaker,
  type ToolContext,
  toolEndsRun,
  toolLabel,
  toolMarks,
  toolsFor,
} from "../src/agent/tools.js";
import { OPT_OUT_TEXT_IN_FLIGHT, optOutGate } from "../src/alerts/opt-out.js";
import {
  CONFIRMATION_DISPATCH_FAILED,
  TEXTS_ALREADY_OFF,
  TEXTS_NOT_TURNED_OFF,
  textsTurnedOff,
} from "../src/alerts/stop-tool.js";
import { optOutTextKey, unaskedTextsSwitch } from "../src/alerts/store.js";
import { ALERTS_OFF_TEXT, ALERTS_ON_TEXT, CANCEL_PLAN_LINE } from "../src/alerts/wording.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { actions, customers, events, runs, searches } from "../src/db/schema.js";
import { ClaimLost, customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness, newPhone } from "./helpers.js";
import {
  checkFor,
  fakeListings,
  once,
  PAST_OVERLAP_MINUTES,
  reply,
  runningSearch,
  searchScript,
  setPlan,
} from "./search-helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await database.close();
});

/** A stop in words the opt-out gate does not read: it reaches the model. */
const BLOWING_UP = "hey can you guys quit blowing up my phone";
/** The same, with the model's call followed by a reply in the same answer. */
const AND_MORE = "seriously quit texting me so much";
/** A buyer's text whose run the model answers with nothing at all. */
const SAYS_NOTHING = "hmm";
/** The same stop, with a reply of the model's before the call in the same answer. */
const REPLY_FIRST = "ok enough texts from you guys";

const script = searchScript({
  [BLOWING_UP]: once("turn_off_texts", {}),
  [REPLY_FIRST]: (_request, outputs) =>
    outputs.length === 0 ? [reply("Understood."), call("turn_off_texts", {})] : undefined,
  [AND_MORE]: (_request, outputs) =>
    outputs.length === 0
      ? [call("turn_off_texts", {}), reply("Anything else I can help with?")]
      : undefined,
  [SAYS_NOTHING]: () => undefined,
});

async function setup(options: { nothingSaidLine?: boolean } = {}) {
  const h = harness(database, { script, nothingSaidLine: options.nothingSaidLine === true });
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  // As the alerts' tests do: none of the stand-in's own cars is new to a search made from here.
  h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
  return { h, phone, scope };
}

async function offAt(h: Harness, scope: Scope): Promise<Date | null | undefined> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ offAt: customers.unaskedOffAt })
      .from(customers)
      .where(eq(customers.id, scope.customerId)),
  );
  return row?.offAt;
}

/** Every text recorded for the buyer, as the owner reads them. */
function textsOf(h: Harness, scope: Scope) {
  return systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(actions)
      .where(and(eq(actions.customerId, scope.customerId), eq(actions.kind, "message.send"))),
  );
}

/** The id of the event the buyer's last text started. */
async function eventOf(result: Awaited<ReturnType<Harness["text"]>>): Promise<string> {
  if (result.status !== "accepted") {
    throw new Error("the text was not taken");
  }
  return result.eventId;
}

/** A tool context for one event of the buyer's own, as the runner builds one. */
async function contextFor(
  h: Harness,
  scope: Scope,
  over: Partial<ToolContext> = {},
  eventId: string = randomUUID(),
): Promise<ToolContext> {
  const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId));
  return {
    scope,
    trust: "customer",
    runId: randomUUID(),
    eventId,
    conversationId,
    clock: h.clock,
    outbox: h.ambaron.outbox,
    approvals: h.ambaron.approvals,
    unaskedTexts: unaskedTextsSwitch(h.ambaron.db, h.ambaron.outbox),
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

describe("turn_off_texts", () => {
  it("is offered to, and runs in, a run the buyer's own message started and no other", async () => {
    const offered = (trust: ToolContext["trust"]) =>
      [...toolsFor(trust), ...toolsFor(trust, { payOnBehalf: true })].map((tool) => tool.name);
    expect(offered("customer")).toContain("turn_off_texts");
    for (const trust of ["third_party", "system", "alert", "dealer"] as const) {
      expect(offered(trust), trust).not.toContain("turn_off_texts");
    }
    // It acts for nobody, ends the run, and is labelled with the alerts it turns off.
    expect(toolMarks().find((mark) => mark.name === "turn_off_texts")).toEqual({
      name: "turn_off_texts",
      acts: false,
    });
    expect(toolEndsRun("turn_off_texts")).toBe(true);
    expect(toolLabel("turn_off_texts")).toBe("alerting");

    const { h, scope } = await setup();
    for (const trust of ["third_party", "system", "alert", "dealer"] as const) {
      const ctx = await contextFor(h, scope, { trust });
      expect(await executeTool(ctx, "turn_off_texts", "{}"), trust).toEqual({
        ok: false,
        error: 'the tool "turn_off_texts" is not available in this run',
      });
    }
    expect(await offAt(h, scope)).toBeNull();
    expect(await textsOf(h, scope)).toHaveLength(1);
  });

  it("takes the arguments as the real model sends them: an empty object, and nothing else", async () => {
    const { h, scope } = await setup();
    const ctx = await contextFor(h, scope);
    expect(await executeTool(ctx, "turn_off_texts", '{"reason":"spam"}')).toMatchObject({
      ok: false,
    });
    expect(await offAt(h, scope)).toBeNull();
    expect(await executeTool(ctx, "turn_off_texts", "{}")).toEqual(textsTurnedOff("sent"));
    expect(await offAt(h, scope)).toEqual(h.clock.now());
  });

  it("turns the buyer's unasked texts off and records the gate's confirmation under the event's key, asking the provider for no override", async () => {
    const { h, phone, scope } = await setup();
    // The stand-in plays the provider's block: a phrase that is no keyword sets none.
    h.messaging.readsOptOutKeywords = true;
    const asked = h.model.requests.length;
    const eventId = await eventOf(await h.text(phone, BLOWING_UP));
    // One model call: the tool ended the run.
    expect(h.model.requests).toHaveLength(asked + 1);
    expect(await offAt(h, scope)).toEqual(h.clock.now());
    const texts = await textsOf(h, scope);
    const confirmation = texts.filter((text) => text.idempotencyKey === optOutTextKey(eventId));
    expect(confirmation).toHaveLength(1);
    expect(confirmation[0]?.payload).toEqual({
      conversationId: confirmation[0]?.payload.conversationId,
      body: ALERTS_OFF_TEXT,
      notice: true,
    });
    expect(confirmation[0]?.status).toBe("sent");
    // It went out as words with no request to override a block.
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    expect(h.messaging.sent.at(-1)?.message).not.toHaveProperty("confirmsOptOut");
    expect(h.messaging.overridesAsked).toEqual([]);
    expect(h.messaging.refusedAsOptedOut).toEqual([]);

    // The gate's own confirmation still asks for it, after START and a new STOP.
    await h.text(phone, "START");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_ON_TEXT);
    await h.text(phone, "STOP");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    expect(h.messaging.sent.at(-1)?.message.confirmsOptOut).toBe(true);
    expect(h.messaging.overridesAsked).toHaveLength(1);
  });

  it("adds the line on cancelling the plan for a buyer on a paid plan, as the gate does", async () => {
    const { h, phone, scope } = await setup();
    await setPlan(h, scope, "owner_small");
    await h.text(phone, BLOWING_UP);
    expect(h.messaging.bodies(phone).at(-1)).toBe(`${ALERTS_OFF_TEXT} ${CANCEL_PLAN_LINE}`);
  });

  it("ends the run: a later call in the same answer is not carried out, the model is not asked again, and no fixed line follows", async () => {
    const { h, phone, scope } = await setup({ nothingSaidLine: true });
    const asked = h.model.requests.length;
    const sent = h.messaging.sent.length;
    const eventId = await eventOf(await h.text(phone, AND_MORE));
    expect(h.model.requests).toHaveLength(asked + 1);
    expect(h.messaging.bodies(phone).slice(sent)).toEqual([ALERTS_OFF_TEXT]);
    const texts = await textsOf(h, scope);
    expect(texts.map((text) => text.payload.body)).not.toContain("Anything else I can help with?");
    expect(texts.map((text) => text.payload.body)).not.toContain(DONE_TEXT);
    expect(texts.map((text) => text.payload.body)).not.toContain(NOTHING_SAID_TEXT);
    expect(await h.eventStatus(eventId)).toBe("done");
  });

  it("shares no contact card in a run that turned texts off, though a reply of that run went out", async () => {
    const h = harness(database, { script, contactCard: true });
    const phone = newPhone();
    const chatId = randomUUID();
    // The first text carries no chat id, so no card can be shared into it.
    await h.text(phone, "hi");
    expect(h.messaging.cardsShared).toEqual([]);
    await h.text(phone, REPLY_FIRST, { chatId });
    expect(h.messaging.bodies(phone).slice(-2)).toEqual(["Understood.", ALERTS_OFF_TEXT]);
    expect(h.messaging.cardsShared).toEqual([]);
    // The card is shared after an ordinary answer, so it was this run that held it back.
    await h.text(phone, "hi", { chatId });
    expect(h.messaging.cardsShared).toEqual([chatId]);
  });

  it("owes the buyer no fixed line when its confirmation failed, and sends nothing a second time", async () => {
    const { h, phone, scope } = await setup({ nothingSaidLine: true });
    h.messaging.mode = "refuse";
    const attempts = h.messaging.attempts;
    const before = new Set((await textsOf(h, scope)).map((text) => text.id));
    const eventId = await eventOf(await h.text(phone, BLOWING_UP));
    h.messaging.mode = "ok";
    // The switch is off whatever became of the text.
    expect(await offAt(h, scope)).toEqual(h.clock.now());
    expect(h.messaging.attempts).toBe(attempts + 1);
    const ours = (await textsOf(h, scope)).filter((text) => !before.has(text.id));
    expect(ours.map((text) => [text.idempotencyKey, text.status])).toEqual([
      [optOutTextKey(eventId), "failed"],
    ]);
    // Housekeeping sends nothing of it later either.
    h.clock.advanceMinutes(5);
    await h.ambaron.outbox.sweepApproved(0);
    expect(h.messaging.attempts).toBe(attempts + 1);
  });

  it("answers in silence when the buyer's texts are already off: nothing recorded, nothing sent, no fixed line, and the run ends", async () => {
    const { h, phone, scope } = await setup({ nothingSaidLine: true });
    await h.text(phone, "stop");
    const first = await offAt(h, scope);
    expect(first).toEqual(h.clock.now());
    h.clock.advanceMinutes(10);
    const asked = h.model.requests.length;
    const sent = h.messaging.attempts;
    const before = (await textsOf(h, scope)).length;
    const eventId = await eventOf(await h.text(phone, BLOWING_UP));
    expect(h.model.requests).toHaveLength(asked + 1);
    expect(h.messaging.attempts).toBe(sent);
    expect(await textsOf(h, scope)).toHaveLength(before);
    expect(
      (await textsOf(h, scope)).filter((text) => text.idempotencyKey === optOutTextKey(eventId)),
    ).toEqual([]);
    // The first moment stays.
    expect(await offAt(h, scope)).toEqual(first);
    // What the tool answered, as code wrote it.
    const ctx = await contextFor(h, scope);
    expect(await executeTool(ctx, "turn_off_texts", "{}")).toEqual(TEXTS_ALREADY_OFF);
    expect(ctx.owedNoLine).toBe(true);
    expect(ctx.replied).toBe(false);
    expect(ctx.textsTried).toBe(0);
  });

  it("finds the first text by its key when called again for the same event, and sends nothing twice", async () => {
    const { h, phone, scope } = await setup();
    const eventId = randomUUID();
    const sent = h.messaging.sent.length;
    const ctx = await contextFor(h, scope, {}, eventId);
    expect(await executeTool(ctx, "turn_off_texts", "{}")).toEqual(textsTurnedOff("sent"));
    expect(ctx.replied).toBe(true);
    expect(ctx.textsTried).toBe(1);
    // A second call in the same event, then a retry of the event in a new run.
    expect(await executeTool(ctx, "turn_off_texts", "{}")).toEqual(textsTurnedOff("already_sent"));
    const retry = await contextFor(h, scope, {}, eventId);
    expect(await executeTool(retry, "turn_off_texts", "{}")).toEqual(
      textsTurnedOff("already_sent"),
    );
    expect(retry.owedNoLine).toBe(true);
    expect(h.messaging.bodies(phone).slice(sent)).toEqual([ALERTS_OFF_TEXT]);
    expect(
      (await textsOf(h, scope)).filter((text) => text.idempotencyKey === optOutTextKey(eventId)),
    ).toHaveLength(1);
  });

  /**
   * A buyer and one stored, unrun event of theirs whose earlier try turned texts off through the
   * tool and then failed: the switch is off and the confirmation is recorded under the event's
   * key, sent or not as `sent` says. The event's message is one the model would answer with
   * nothing, so a model run would show as a request and a never-silent line.
   */
  async function earlierTryTurnedOff(sent: boolean) {
    const h = harness(database, { script, nothingSaidLine: true, queueMode: "manual" });
    const phone = newPhone();
    await h.text(phone, "hi");
    await h.ambaron.inlineQueue?.drain();
    const scope = await h.scopeFor(phone);
    const eventId = await eventOf(await h.text(phone, SAYS_NOTHING));
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    const done = await unaskedTextsSwitch(h.ambaron.db, h.ambaron.outbox).turnOff({
      customerId: scope.customerId,
      eventId,
      conversationId,
      now: h.clock.now(),
      claim: undefined,
    });
    if (done.turned !== "off") {
      throw new Error("the switch should have turned texts off");
    }
    if (sent) {
      await h.ambaron.outbox.dispatch(scope, done.text.id);
    }
    return { h, phone, scope, eventId, conversationId };
  }

  it("settles a retry whose earlier try turned texts off and sent the confirmation in the gate: no model, nothing sent", async () => {
    const { h, scope, eventId } = await earlierTryTurnedOff(true);
    const asked = h.model.requests.length;
    const sent = h.messaging.attempts;
    await h.ambaron.inlineQueue?.drain();
    expect(await h.eventStatus(eventId)).toBe("done");
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.attempts).toBe(sent);
    const bodies = (await textsOf(h, scope)).map((text) => text.payload.body);
    expect(bodies).not.toContain(DONE_TEXT);
    expect(bodies).not.toContain(NOTHING_SAID_TEXT);
    expect(bodies.filter((body) => body === ALERTS_OFF_TEXT)).toHaveLength(1);
  });

  it("sends, once, the confirmation an earlier try recorded and did not send, asking no model", async () => {
    const { h, phone, scope, eventId } = await earlierTryTurnedOff(false);
    const asked = h.model.requests.length;
    const sent = h.messaging.sent.length;
    await h.ambaron.inlineQueue?.drain();
    expect(await h.eventStatus(eventId)).toBe("done");
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.bodies(phone).slice(sent)).toEqual([ALERTS_OFF_TEXT]);
    expect(h.messaging.sent.at(-1)?.message).not.toHaveProperty("confirmsOptOut");
    const [confirmation] = (await textsOf(h, scope)).filter(
      (text) => text.idempotencyKey === optOutTextKey(eventId),
    );
    expect(confirmation?.status).toBe("sent");
  });

  it("fails the try while another worker holds that confirmation's send, then answers handled once it has settled", async () => {
    const { h, scope, eventId, conversationId } = await earlierTryTurnedOff(false);
    const gate = optOutGate({
      outbox: h.ambaron.outbox,
      clock: h.clock,
      config: h.ambaron.config,
      db: h.ambaron.db,
    });
    const input = {
      scope,
      eventId,
      message: {
        id: randomUUID(),
        conversationId,
        channel: "imessage" as const,
        body: SAYS_NOTHING,
        createdAt: h.clock.now(),
      },
    };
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
    expect((second as Error).message).toBe(OPT_OUT_TEXT_IN_FLIGHT);
    expect(await gate.check(input)).toBe("handled");
    expect(h.messaging.bodies().filter((body) => body === ALERTS_OFF_TEXT)).toHaveLength(1);
  });

  it("lets an ordinary message with no such text go on to the model as before", async () => {
    const { h, phone, scope } = await setup();
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    const gate = optOutGate({
      outbox: h.ambaron.outbox,
      clock: h.clock,
      config: h.ambaron.config,
      db: h.ambaron.db,
    });
    const message = {
      id: randomUUID(),
      conversationId,
      channel: "imessage" as const,
      body: SAYS_NOTHING,
      createdAt: h.clock.now(),
    };
    expect(await gate.check({ scope, eventId: randomUUID(), message })).toBe("go_on");
    const asked = h.model.requests.length;
    await h.text(phone, "hi");
    expect(h.model.requests.length).toBeGreaterThan(asked);
    expect(await offAt(h, scope)).toBeNull();
  });

  it("writes nothing from a run whose claim was taken", async () => {
    const { h, phone, scope } = await setup();
    const later = await eventOf(await h.text(phone, "hello there"));
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.id, later)),
    );
    expect(row?.status).not.toBe("processing");
    const stale = customerScope(h.ambaron.db, scope.customerId, {
      eventId: later,
      attempt: row?.attempts ?? 1,
      now: () => h.clock.now(),
    });
    const ctx = await contextFor(h, scope, { scope: stale }, later);
    const sent = h.messaging.sent.length;
    await expect(executeTool(ctx, "turn_off_texts", "{}")).rejects.toBeInstanceOf(ClaimLost);
    expect(ctx.toolErrors).toEqual([]);
    expect(await offAt(h, scope)).toBeNull();
    expect(
      (await textsOf(h, scope)).filter((text) => text.idempotencyKey === optOutTextKey(later)),
    ).toEqual([]);
    h.clock.advanceMinutes(5);
    await h.ambaron.outbox.sweepApproved(0);
    expect(h.messaging.sent).toHaveLength(sent);
  });

  it("cannot turn texts on: only the buyer's own START does, and the check runs again after it", async () => {
    const { h, phone, scope } = await setup();
    // The switch the tool is handed has one method, and it turns texts off.
    expect(Object.keys(unaskedTextsSwitch(h.ambaron.db, h.ambaron.outbox))).toEqual(["turnOff"]);
    const id = await runningSearch(h, scope);
    await h.text(phone, BLOWING_UP);
    const off = await offAt(h, scope);
    expect(off).toEqual(h.clock.now());

    // While they are off, the scheduled check and the idle question skip the buyer.
    fakeListings(h).add({ make: "Honda", model: "CR-V" });
    const queries = fakeListings(h).queries.length;
    expect(await checkNow(h, id)).toMatchObject({ checked: 0, found: 0 });
    expect(fakeListings(h).queries).toHaveLength(queries);
    h.clock.advanceMinutes(60 * 24 * 30);
    expect(await h.ambaron.timerSweep.plan()).toBe(0);
    // A second stop in other words leaves them off, keeping the first moment.
    await h.text(phone, BLOWING_UP);
    expect(await offAt(h, scope)).toEqual(off);

    // START turns them on and records a resume of the active search, as after STOP.
    await h.text(phone, "start");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_ON_TEXT);
    expect(await offAt(h, scope)).toBeNull();
    const [search] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(searches).where(eq(searches.id, id)),
    );
    expect(search?.resumedAt).toEqual(h.clock.now());
    expect(await checkNow(h, id)).toMatchObject({ checked: 1 });
  });

  it("turns nothing off when no switch is wired, says so in fixed words, and does not end the run", async () => {
    const { h, scope } = await setup();
    const ctx = await contextFor(h, scope, { unaskedTexts: undefined });
    const answer = await executeTool(ctx, "turn_off_texts", "{}");
    expect(answer).toEqual(TEXTS_NOT_TURNED_OFF);
    expect(answer).toEqual({
      ok: false,
      error:
        "nothing was turned off: texts cannot be turned off from here. Tell the buyer that texting the one word STOP turns off every text Ambaron sends first, and that START turns them back on. Do not say it is done.",
    });
    // Not ok, so the runner carries on and the model answers (toolEndsRun counts only an ok).
    expect(ctx.owedNoLine).toBeUndefined();
    expect(ctx.textsTried).toBe(0);
    expect(await offAt(h, scope)).toBeNull();
    expect(await textsOf(h, scope)).toHaveLength(1);
  });

  it("turns texts off even when the run may send no more texts", async () => {
    const { h, phone, scope } = await setup();
    const sent = h.messaging.sent.length;
    const ctx = await contextFor(h, scope, { textsTried: 3 });
    expect(await executeTool(ctx, "turn_off_texts", "{}")).toEqual(textsTurnedOff("sent"));
    expect(await offAt(h, scope)).toEqual(h.clock.now());
    expect(h.messaging.bodies(phone).slice(sent)).toEqual([ALERTS_OFF_TEXT]);
  });

  it("answers ok in fixed words whatever became of the confirmation, and holds nothing of the buyer", () => {
    for (const status of ["sent", "already_sent", "in_progress", "failed", "unknown"] as const) {
      const answer = textsTurnedOff(status);
      expect(answer.ok, status).toBe(true);
      expect(answer.note, status).toMatch(/The run is over: add nothing/);
      expect(JSON.stringify(answer), status).not.toMatch(/\d/);
    }
    expect(TEXTS_ALREADY_OFF.note).toMatch(/nothing was sent/);
    // A send in another worker's hands may yet fail, so it is not called sent.
    expect(textsTurnedOff("in_progress")).toEqual({
      ok: true,
      status: "turned_off",
      text: "being_sent",
      note: "Code has turned off every text Ambaron sends the buyer first, and its confirmation is being sent. The run is over: add nothing.",
    });
  });

  it("ends the run when the confirmation's send throws after texts were turned off, and leaves the text for housekeeping", async () => {
    const { h, phone, scope } = await setup({ nothingSaidLine: true });
    const dispatch = vi.spyOn(h.ambaron.outbox, "dispatch");
    dispatch.mockRejectedValueOnce(new Error("the database went away"));
    const asked = h.model.requests.length;
    const sent = h.messaging.sent.length;
    const eventId = await eventOf(await h.text(phone, BLOWING_UP));
    // The model is not asked again, and no line of the runner's goes out.
    expect(h.model.requests).toHaveLength(asked + 1);
    expect(await h.eventStatus(eventId)).toBe("done");
    expect(await offAt(h, scope)).toEqual(h.clock.now());
    expect(h.messaging.sent).toHaveLength(sent);
    const ours = (await textsOf(h, scope)).filter(
      (text) => text.idempotencyKey === optOutTextKey(eventId),
    );
    expect(ours.map((text) => text.status)).toEqual(["approved"]);
    const bodies = (await textsOf(h, scope)).map((text) => text.payload.body);
    expect(bodies).not.toContain(DONE_TEXT);
    expect(bodies).not.toContain(NOTHING_SAID_TEXT);
    const [run] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ outcome: runs.outcome }).from(runs).where(eq(runs.eventId, eventId)),
    );
    expect(run?.outcome).toContain(CONFIRMATION_DISPATCH_FAILED);
    expect(run?.outcome).not.toContain("the database went away");
    // Housekeeping sends what was written down and not sent, once.
    h.clock.advanceMinutes(1);
    await h.ambaron.outbox.sweepApproved(0);
    expect(h.messaging.bodies(phone).slice(sent)).toEqual([ALERTS_OFF_TEXT]);
  });

  it("answers as for a send on its way when the dispatch throws, and lets ClaimLost go up", async () => {
    const { h, scope } = await setup();
    const dispatch = vi.spyOn(h.ambaron.outbox, "dispatch");
    dispatch.mockRejectedValueOnce(new Error("the database went away"));
    const ctx = await contextFor(h, scope);
    expect(await executeTool(ctx, "turn_off_texts", "{}")).toEqual(textsTurnedOff("in_progress"));
    expect(ctx.owedNoLine).toBe(true);
    expect(ctx.toolErrors).toEqual([CONFIRMATION_DISPATCH_FAILED]);

    dispatch.mockRejectedValueOnce(new ClaimLost("another run holds the event"));
    const other = await contextFor(h, scope);
    // Texts are off already, so turn them on again for a second write to dispatch.
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(customers).set({ unaskedOffAt: null }).where(eq(customers.id, scope.customerId)),
    );
    await expect(executeTool(other, "turn_off_texts", "{}")).rejects.toBeInstanceOf(ClaimLost);
    expect(other.toolErrors).toEqual([]);
  });

  it("leaves the gate's own words to the gate, with no model run and the override as before", async () => {
    const { h, phone } = await setup();
    const asked = h.model.requests.length;
    await h.text(phone, "please stop texting me");
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    expect(h.messaging.sent.at(-1)?.message.confirmsOptOut).toBe(true);
  });
});

/** Makes the search due a minute on and runs one pass of the check, as the alerts' tests do. */
async function checkNow(h: Harness, id: string) {
  h.clock.advanceMinutes(1);
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(searches).set({ nextCheckAt: h.clock.now() }).where(eq(searches.id, id)),
  );
  return checkFor(h).run();
}
