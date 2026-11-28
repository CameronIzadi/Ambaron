// The seams the listing, search, alert and billing slices are built on: the two events our own
// code raises and where their runs go, the trust level of an alert run, and the gates a
// buyer's text passes before any model is asked.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { GateInput, MessageGate } from "../src/agent/gates.js";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { executeTool, type ToolContext, toolMarks, toolsFor } from "../src/agent/tools.js";
import { optOutGate } from "../src/alerts/opt-out.js";
import { StandInAlerts } from "../src/alerts/stand-in.js";
import { allowanceGate, WholeMessageCommands } from "../src/billing/allowance.js";
import { Billing } from "../src/billing/service.js";
import { NOW_PLUS_TEXT } from "../src/billing/wording.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { customers, events, messages, runs } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  replyOnce,
  toolOutputs,
} from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** A buyer made by their first text, and their customer id. */
async function buyer(h: Harness): Promise<{ phone: string; customerId: string }> {
  const phone = newPhone();
  await h.text(phone, "hello");
  return { phone, customerId: (await h.scopeFor(phone)).customerId };
}

function searchFound(customerId: string, externalId = `check-${randomUUID()}`) {
  return {
    type: "search.found" as const,
    source: "check" as const,
    externalId,
    customerId,
    searchId: randomUUID(),
    checkCount: 1,
    items: [{ listingId: randomUUID(), kind: "new" as const }],
  };
}

function billingChanged(customerId: string, externalId = `evt_${randomUUID()}`) {
  return {
    type: "billing.changed" as const,
    source: "billing" as const,
    externalId,
    customerId,
    plan: "plus" as const,
    provider: "stand-in",
    providerCustomerId: "cus_123",
    providerSubscriptionId: null,
    status: "active",
  };
}

async function storedEvent(h: Harness, eventId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ status: events.status, trust: events.trust, attempts: events.attempts })
      .from(events)
      .where(eq(events.id, eventId)),
  );
  return row;
}

describe("a check's search.found event", () => {
  it("is trusted as an alert, reaches the alert runner once, and asks no model of its own", async () => {
    const h = harness(database, { script: replyOnce("hi"), nothingSaidLine: true });
    const { customerId } = await buyer(h);
    const asked = h.model.requests.length;
    const texts = h.messaging.sent.length;
    const event = searchFound(customerId);
    const billing = vi.spyOn(h.ambaron.billing, "apply");

    const first = await h.ambaron.router.ingest(event);
    if (first.status !== "accepted") {
      throw new Error("the event was not accepted");
    }
    expect(await storedEvent(h, first.eventId)).toEqual({
      status: "done",
      trust: "alert",
      attempts: 1,
    });
    expect(h.ambaron.alerts).toBeInstanceOf(StandInAlerts);
    expect((h.ambaron.alerts as StandInAlerts).handled).toEqual([event]);

    // The same check handed over again is dropped by its id.
    expect(await h.ambaron.router.ingest(event)).toEqual({ status: "duplicate" });
    expect((h.ambaron.alerts as StandInAlerts).handled).toHaveLength(1);
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.sent).toHaveLength(texts);
    expect(billing).not.toHaveBeenCalled();
  });

  it("is dropped when it names nobody, and refused when its items are not 1 to 8", async () => {
    const h = harness(database);
    expect(await h.ambaron.router.ingest(searchFound(randomUUID()))).toEqual({
      status: "dropped",
      reason: "no customer matched this event",
    });
    const none = { ...searchFound((await buyer(h)).customerId), items: [] };
    const nine = {
      ...searchFound((await buyer(h)).customerId),
      items: Array.from({ length: 9 }, () => ({ listingId: randomUUID(), kind: "gone" as const })),
    };
    // One buyer each: a buyer's failed event holds their later ones back for a moment.
    for (const wrong of [none, nine]) {
      // The router takes our own code's events as typed. The runner reads each against its
      // schema, so a malformed one fails and never reaches the alert runner.
      const stored = await h.ambaron.router.ingest(wrong);
      if (stored.status !== "accepted") {
        throw new Error("the event was not stored");
      }
      expect((await storedEvent(h, stored.eventId))?.status).toBe("failed");
    }
    expect((h.ambaron.alerts as StandInAlerts).handled).toEqual([]);
  });

  it("is dropped in silence after three failed tries: an unasked text has no apology", async () => {
    const h = harness(database, { script: replyOnce("hi"), nothingSaidLine: true });
    const { customerId } = await buyer(h);
    const texts = h.messaging.sent.length;
    const failing = vi
      .spyOn(h.ambaron.alerts, "handle")
      .mockRejectedValue(new Error("the alert runner is down"));

    const result = await h.ambaron.router.ingest(searchFound(customerId));
    if (result.status !== "accepted") {
      throw new Error("the event was not accepted");
    }
    expect((await storedEvent(h, result.eventId))?.status).toBe("failed");
    await expect(h.ambaron.runner.processEvent(result.eventId)).rejects.toThrow(
      "the alert runner is down",
    );
    await expect(h.ambaron.runner.processEvent(result.eventId)).rejects.toThrow(
      "the alert runner is down",
    );
    expect(await storedEvent(h, result.eventId)).toMatchObject({ status: "dropped", attempts: 3 });
    expect(failing).toHaveBeenCalledTimes(3);
    // Nothing was written down to send, and nothing was sent.
    expect(h.messaging.sent).toHaveLength(texts);
    await h.ambaron.housekeeping();
    expect(h.messaging.sent).toHaveLength(texts);
  });

  it("hands the alert runner a model run on the alerts model, at the alert level, offered no tool it does not name", async () => {
    const h = harness(database, {
      settings: { MODEL_ALERTS: "alerts-model", MODEL_ALERTS_EFFORT: "low" },
      script: (request) => {
        const answered = request.messages.some((message) => message.role === "tool");
        if (request.model === "alerts-model") {
          // An alert run that tries to reply freely, then to say it in plain text: the tool
          // is not offered and is refused both times.
          return answered
            ? { toolCalls: [], text: "Look at this car!" }
            : {
                toolCalls: [
                  call("reply_to_customer", { text: "Look at this car!", finished: true }),
                ],
              };
        }
        return answered
          ? { toolCalls: [] }
          : { toolCalls: [call("reply_to_customer", { text: "hi", finished: true })] };
      },
      nothingSaidLine: true,
    });
    const { phone, customerId } = await buyer(h);
    const texts = h.messaging.sent.length;
    vi.spyOn(h.ambaron.alerts, "handle").mockImplementation(async (input) => {
      const conversationId = await input.scope.run((tx) =>
        ensureCustomerConversation(tx, input.scope.customerId),
      );
      return input.runModel({
        conversationId,
        eventNote: "[The cars a check found, written by code.]",
      });
    });

    const result = await h.ambaron.router.ingest(searchFound(customerId));
    expect(result.status).toBe("accepted");
    const alertRequests = h.model.requests.filter((request) => request.model === "alerts-model");
    expect(alertRequests.length).toBeGreaterThan(0);
    for (const request of alertRequests) {
      expect(request.effort).toBe("low");
      expect(request.tools).toEqual([]);
      expect(request.system).toContain("This run was started by a check of car listings");
      expect(JSON.stringify(request.messages)).toContain(
        "[The cars a check found, written by code.]",
      );
    }
    // The free reply was refused, and its plain-text fallback too: nothing reached the buyer,
    // and no fixed line was sent for a run the buyer did not start.
    expect(h.messaging.sent).toHaveLength(texts);
    const scope = await h.scopeFor(phone);
    const kept = await scope.run((tx) => tx.select().from(runs));
    expect(kept.map((run) => run.trust).sort()).toEqual(["alert", "customer"]);
    expect(kept.find((run) => run.trust === "alert")?.model).toBe("alerts-model");
    expect(alertRequests.flatMap(toolOutputs)).toContainEqual({
      ok: false,
      error: 'the tool "reply_to_customer" is not available in this run',
    });
  });
});

describe("a billing.changed event", () => {
  it("is trusted as system, reaches billing once, changes the plan in fixed words and asks no model", async () => {
    const h = harness(database, { script: replyOnce("hi"), nothingSaidLine: true });
    const { phone, customerId } = await buyer(h);
    const asked = h.model.requests.length;
    const texts = h.messaging.sent.length;
    const event = billingChanged(customerId);
    const applied = vi.spyOn(h.ambaron.billing, "apply");

    const first = await h.ambaron.router.ingest(event);
    if (first.status !== "accepted") {
      throw new Error("the event was not accepted");
    }
    expect(await storedEvent(h, first.eventId)).toEqual({
      status: "done",
      trust: "system",
      attempts: 1,
    });
    expect(h.ambaron.billing).toBeInstanceOf(Billing);
    expect(applied).toHaveBeenCalledTimes(1);
    expect(applied.mock.calls[0]?.[0].event).toEqual(event);

    expect(await h.ambaron.router.ingest(event)).toEqual({ status: "duplicate" });
    expect(applied).toHaveBeenCalledTimes(1);
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.sent).toHaveLength(texts + 1);
    expect(h.messaging.bodies(phone).at(-1)).toBe(NOW_PLUS_TEXT);
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ plan: customers.plan }).from(customers).where(eq(customers.id, customerId)),
    );
    expect(row?.plan).toBe("plus");
    expect((h.ambaron.alerts as StandInAlerts).handled).toEqual([]);
  });

  it("is dropped when it names nobody, and is never one a webhook may deliver", async () => {
    const h = harness(database);
    const applied = vi.spyOn(h.ambaron.billing, "apply");
    expect(await h.ambaron.router.ingest(billingChanged(randomUUID()))).toEqual({
      status: "dropped",
      reason: "no customer matched this event",
    });
    const { customerId } = await buyer(h);
    for (const raised of [billingChanged(customerId), searchFound(customerId)]) {
      expect(await h.ambaron.router.ingestExternal(raised)).toEqual({
        status: "dropped",
        reason: "the event did not match a known shape",
      });
    }
    expect(applied).not.toHaveBeenCalled();
    expect((h.ambaron.alerts as StandInAlerts).handled).toEqual([]);
  });
});

describe("the tools an alert run is offered", () => {
  it("are only those that name the alert level: none yet", () => {
    expect(toolsFor("alert")).toEqual([]);
    expect(toolsFor("alert", { payOnBehalf: true })).toEqual([]);
  });

  it("refuses every tool there is to an alert run, before anything happens", async () => {
    let opened = 0;
    const ctx = {
      trust: "alert",
      payOnBehalf: true,
      toolErrors: [] as string[],
      clock: { now: () => new Date() },
      scope: {
        customerId: randomUUID(),
        run: async () => {
          opened += 1;
          throw new Error("reached the database");
        },
      },
    } as unknown as ToolContext;
    const names = toolMarks().map((tool) => tool.name);
    expect(names).toContain("reply_to_customer");
    expect(names).toContain("propose_payment");
    for (const name of names) {
      expect(await executeTool(ctx, name, "{}"), name).toEqual({
        ok: false,
        error: `the tool "${name}" is not available in this run`,
      });
    }
    expect(opened).toBe(0);
    expect(ctx.toolErrors).toEqual([]);
  });

  it("offers no run of any other kind a tool that names the alert level", () => {
    for (const trust of ["customer", "third_party", "system"] as const) {
      const offered = toolsFor(trust, { payOnBehalf: true }).map((tool) => tool.name);
      expect(offered.length, trust).toBeGreaterThan(0);
      for (const name of offered) {
        expect(toolsFor("alert").map((tool) => tool.name)).not.toContain(name);
      }
    }
  });
});

/** A gate for these tests: it notes what it was asked and answers as told. */
function testGate(
  name: string,
  answer: "go_on" | "handled",
  asked: { name: string; input: GateInput }[],
  work?: (input: GateInput) => Promise<void>,
): MessageGate {
  return {
    name,
    async check(input) {
      asked.push({ name, input });
      await work?.(input);
      return answer;
    },
  };
}

describe("the gates before a buyer's text starts a model run", () => {
  it("lets the model answer as before when every gate says go on, asking each in order", async () => {
    const asked: { name: string; input: GateInput }[] = [];
    const h = harness(database, {
      script: replyOnce("Hello there."),
      nothingSaidLine: true,
      gates: [testGate("first", "go_on", asked), testGate("second", "go_on", asked)],
    });
    const phone = newPhone();
    const result = await h.text(phone, "is anyone there?");
    if (result.status !== "accepted") {
      throw new Error("the text was not accepted");
    }
    expect(asked.map((entry) => entry.name)).toEqual(["first", "second"]);
    expect(h.model.requests.length).toBeGreaterThan(0);
    expect(h.messaging.bodies(phone)).toEqual(["Hello there."]);

    // Each gate is handed the message as it was stored, in the buyer's own scope.
    const scope = await h.scopeFor(phone);
    const [stored] = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.direction, "in")),
    );
    for (const { input } of asked) {
      expect(input.scope.customerId).toBe(scope.customerId);
      expect(input.eventId).toBe(result.eventId);
      expect(input.message).toEqual({
        id: stored?.id,
        conversationId: stored?.conversationId,
        channel: "imessage",
        body: "is anyone there?",
        createdAt: stored?.createdAt,
      });
    }
  });

  it("ends the event when one gate handles the text: no model, no fixed line, no card, and later gates are not asked", async () => {
    const asked: { name: string; input: GateInput }[] = [];
    const h = harness(database, {
      script: replyOnce("This must not be sent."),
      nothingSaidLine: true,
      contactCard: true,
      gates: [
        testGate("first", "go_on", asked),
        testGate("settles", "handled", asked),
        testGate("never", "go_on", asked),
      ],
    });
    const phone = newPhone();
    const result = await h.text(phone, "stop", { chatId: "7d1c2a34-5b6e-4f80-9a1b-2c3d4e5f6a7b" });
    if (result.status !== "accepted") {
      throw new Error("the text was not accepted");
    }
    expect(asked.map((entry) => entry.name)).toEqual(["first", "settles"]);
    expect(h.model.requests).toEqual([]);
    expect(h.messaging.sent).toEqual([]);
    expect(h.messaging.cardsShared).toEqual([]);
    expect(await storedEvent(h, result.eventId)).toMatchObject({ status: "done", attempts: 1 });
    // The text itself is kept as stored, and no run was recorded for it.
    const scope = await h.scopeFor(phone);
    expect((await scope.run((tx) => tx.select().from(messages))).map((row) => row.body)).toEqual([
      "stop",
    ]);
    expect(await scope.run((tx) => tx.select().from(runs))).toEqual([]);
  });

  it("sends exactly the fixed text a gate that handles the text wrote down", async () => {
    const asked: { name: string; input: GateInput }[] = [];
    let h: Harness | undefined;
    const writesALine = testGate("writes", "handled", asked, async (input) => {
      const outbox = h?.ambaron.outbox;
      if (!outbox) {
        throw new Error("no app yet");
      }
      const { action } = await input.scope.run((tx) =>
        outbox.record(tx, {
          customerId: input.scope.customerId,
          kind: "message.send",
          idempotencyKey: `gate-line-${input.eventId}`,
          payload: {
            conversationId: input.message.conversationId,
            body: "A fixed line.",
            notice: true,
          },
          status: "approved",
          grant: allowMessageToCustomer("a fixed line a test gate wrote"),
        }),
      );
      await outbox.dispatch(input.scope, action.id);
    });
    h = harness(database, {
      script: replyOnce("This must not be sent."),
      nothingSaidLine: true,
      gates: [writesALine],
    });
    const phone = newPhone();
    await h.text(phone, "pause");
    expect(h.model.requests).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual(["A fixed line."]);
  });

  it("wires the opt-out gate, which says go on for now, and then the allowance gate", async () => {
    const config = loadConfig({} as NodeJS.ProcessEnv);
    const h = harness(database, { script: replyOnce("hi") });
    const deps = { outbox: h.ambaron.outbox, clock: h.clock, config };
    const input = {} as GateInput;
    expect(optOutGate(deps).name).toBe("opt-out");
    expect(
      allowanceGate({ ...deps, plans: h.ambaron.billing, commands: new WholeMessageCommands() })
        .name,
    ).toBe("allowance");
    expect(await optOutGate(deps).check(input)).toBe("go_on");
    // With the app's own gates, a text well inside the allowance is answered by the model as
    // before. The allowance gate's own tests are in test/billing-allowance.test.ts.
    const phone = newPhone();
    await h.text(phone, "stop");
    expect(h.messaging.bodies(phone)).toEqual(["hi"]);
  });
});
