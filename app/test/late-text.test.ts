// A text the texting provider recovered late (Linq's `reconciled_at`, src/channels/linq.ts) is
// kept as history and not answered: stored as the buyer's, dated when they sent it, and shown to
// the model on their next run. The two exceptions: a stop is honoured, and the buyer's first text
// is welcomed as a live one. The adapter's half is tested in test/linq.test.ts.

import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WELCOME_TEXT } from "../src/account/welcome.js";
import { sentLine } from "../src/agent/context.js";
import type { MessageGate } from "../src/agent/gates.js";
import { LATE_TEXT_KEPT_LOG } from "../src/agent/runner.js";
import { optOutTextKey } from "../src/alerts/store.js";
import { ALERTS_OFF_TEXT, ALERTS_ON_TEXT } from "../src/alerts/wording.js";
import { textsRunSince } from "../src/billing/meter.js";
import type { Database } from "../src/db/client.js";
import { ownerFaults } from "../src/db/schema/live.js";
import { actions, customers, events, messages, runs, turnedAway } from "../src/db/schema.js";
import type { Scope } from "../src/db/scope.js";
import { systemRun } from "../src/db/scope.js";
import { LATE_BEFORE_ACCOUNT_REASON } from "../src/events/router.js";
import { lastTextReceived } from "../src/timers/pacing.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const HOUR_MS = 60 * 60_000;

function hoursAgo(h: Harness, hours: number): Date {
  return new Date(h.clock.now().getTime() - hours * HOUR_MS);
}

function accepted(result: Awaited<ReturnType<Harness["text"]>>): string {
  if (result.status !== "accepted") {
    throw new Error(`expected the text to be accepted, not ${result.status}`);
  }
  return result.eventId;
}

async function counts(scope: Scope) {
  return scope.run(async (tx) => ({
    runs: (await tx.select({ id: runs.id }).from(runs)).length,
    actions: (await tx.select({ id: actions.id }).from(actions)).length,
  }));
}

/** A buyer who has texted once, live, and been answered. */
async function buyer(options: Parameters<typeof harness>[1] = {}) {
  const h = harness(database, { script: replyOnce("Got it."), ...options });
  const phone = newPhone();
  accepted(await h.text(phone, "Looking for a CR-V under 30k"));
  const scope = await h.scopeFor(phone);
  // A day on: a text recovered late in these tests was sent after the account began, so it is
  // this buyer's (one sent before it is not kept, as its own test shows).
  h.clock.advanceMinutes(24 * 60);
  return { h, phone, scope };
}

describe("a text recovered late", () => {
  it("is kept as the buyer's, dated when it was sent, and answered by nothing", async () => {
    const { h, phone, scope } = await buyer();
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    const asked = h.model.requests.length;
    const sent = h.messaging.sent.length;
    const before = await counts(scope);
    const sentAt = hoursAgo(h, 1);

    const eventId = accepted(await h.text(phone, "Actually make it a RAV4", { late: { sentAt } }));

    expect(await h.eventStatus(eventId)).toBe("done");
    const kept = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.direction, "in")).orderBy(asc(messages.seq)),
    );
    expect(kept.map((row) => row.body)).toEqual([
      "Looking for a CR-V under 30k",
      "Actually make it a RAV4",
    ]);
    expect(kept.at(-1)?.createdAt).toEqual(sentAt);
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.sent).toHaveLength(sent);
    expect(await counts(scope)).toEqual(before);
    expect(logged.mock.calls).toEqual([[LATE_TEXT_KEPT_LOG]]);
  });

  it("is shown to the next run under the time it was sent, after what was stored before it", async () => {
    const { h, phone, scope } = await buyer();
    const sentAt = hoursAgo(h, 3);
    accepted(await h.text(phone, "Blue if you can", { late: { sentAt } }));
    h.clock.advanceMinutes(5);
    accepted(await h.text(phone, "Any news?"));

    const request = h.model.requests.at(-1);
    const said = (request?.messages ?? []).flatMap((message) =>
      message.role === "user" ? [message.content] : [],
    );
    const [customer] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ timezone: customers.timezone })
        .from(customers)
        .where(eq(customers.id, scope.customerId)),
    );
    const lateAt = said.findIndex((content) => content.endsWith("Blue if you can"));
    expect(said[lateAt]).toBe(`${sentLine(sentAt, customer?.timezone)}\nBlue if you can`);
    expect(said.findIndex((content) => content.endsWith("Looking for a CR-V under 30k"))).toBe(
      lateAt - 1,
    );
    expect(said.findIndex((content) => content.endsWith("Any news?"))).toBeGreaterThan(lateAt);
    // That next run is the only run the two texts made.
    const made = await scope.run((tx) => tx.select({ id: runs.id }).from(runs));
    expect(made).toHaveLength(2);
  });

  it("with no readable time is dated when it was stored", async () => {
    const { h, phone, scope } = await buyer();
    accepted(await h.text(phone, "hello again", { late: {} }));
    const [kept] = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.body, "hello again")),
    );
    expect(kept?.createdAt).toEqual(h.clock.now());
  });

  it("that is a stop turns unasked texts off and records the one confirmation", async () => {
    const { h, phone, scope } = await buyer();
    const asked = h.model.requests.length;
    const eventId = accepted(await h.text(phone, "STOP", { late: { sentAt: hoursAgo(h, 2) } }));

    expect(await h.eventStatus(eventId)).toBe("done");
    const [customer] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(customers).where(eq(customers.id, scope.customerId)),
    );
    expect(customer?.unaskedOffAt).toEqual(h.clock.now());
    const confirmations = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.idempotencyKey, optOutTextKey(eventId))),
    );
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]?.payload).toMatchObject({ body: ALERTS_OFF_TEXT });
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    expect(h.model.requests).toHaveLength(asked);
  });

  it("that is a start turns nothing back on after a live stop", async () => {
    const { h, phone, scope } = await buyer();
    accepted(await h.text(phone, "STOP"));
    const texts = h.messaging.bodies(phone).length;
    const asked = h.model.requests.length;
    h.clock.advanceMinutes(10);

    const eventId = accepted(await h.text(phone, "START", { late: { sentAt: hoursAgo(h, 1) } }));

    expect(await h.eventStatus(eventId)).toBe("done");
    const [customer] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(customers).where(eq(customers.id, scope.customerId)),
    );
    expect(customer?.unaskedOffAt).not.toBeNull();
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect(h.messaging.bodies(phone)).not.toContain(ALERTS_ON_TEXT);
    expect(h.model.requests).toHaveLength(asked);
  });

  it("that is the buyer's first is welcomed and answered as a live one", async () => {
    const h = harness(database, { script: replyOnce("Happy to help."), welcome: true });
    const phone = newPhone();
    const eventId = accepted(
      await h.text(phone, "Hi, I want a used Civic", { late: { sentAt: hoursAgo(h, 5) } }),
    );

    expect(await h.eventStatus(eventId)).toBe("done");
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT, "Happy to help."]);
    expect(h.model.requests).toHaveLength(1);
  });

  it("is not counted by the month's meter", async () => {
    const { h, phone, scope } = await buyer();
    accepted(await h.text(phone, "one more thing", { late: { sentAt: hoursAgo(h, 1) } }));
    const counted = await scope.run((tx) => textsRunSince(tx, { since: new Date(0) }));
    expect(counted).toBe(1);
  });

  it("does the same when its event is tried again", async () => {
    let lateTries = 0;
    // Fails the first try of the late text's event, after its message was stored.
    const flaky: MessageGate = {
      name: "flaky",
      readsLateTexts: true,
      async check(input) {
        if (input.late) {
          lateTries += 1;
          if (lateTries === 1) {
            throw new Error("the first try fails");
          }
        }
        return "go_on";
      },
    };
    const { h, phone, scope } = await buyer({ gates: [flaky] });
    const asked = h.model.requests.length;
    const sent = h.messaging.sent.length;
    const before = await counts(scope);
    const eventId = accepted(
      await h.text(phone, "never mind the color", { late: { sentAt: hoursAgo(h, 1) } }),
    );
    expect(await h.eventStatus(eventId)).toBe("failed");

    h.clock.advanceMinutes(1);
    await h.ambaron.runner.processEvent(eventId);

    expect(await h.eventStatus(eventId)).toBe("done");
    const kept = await scope.run((tx) =>
      tx.select().from(messages).where(eq(messages.body, "never mind the color")),
    );
    expect(kept).toHaveLength(1);
    expect(lateTries).toBe(2);
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.sent).toHaveLength(sent);
    expect(await counts(scope)).toEqual(before);
  });

  it("that is a start turns nothing on even as the buyer's first stored text", async () => {
    // The first-text exception opens the other gates; the opt-out gate still hears it is late.
    const h = harness(database, { script: replyOnce("Hello."), welcome: true });
    const phone = newPhone();
    const eventId = accepted(await h.text(phone, "START", { late: { sentAt: hoursAgo(h, 2) } }));

    expect(await h.eventStatus(eventId)).toBe("done");
    expect(h.messaging.bodies(phone)).not.toContain(ALERTS_ON_TEXT);
    expect(h.messaging.bodies(phone)[0]).toBe(WELCOME_TEXT);
  });

  it("sent before the account's first event is not kept: it was not this account's", async () => {
    const h = harness(database, { script: replyOnce("Got it.") });
    const phone = newPhone();
    accepted(await h.text(phone, "Looking for a CR-V under 30k"));
    const scope = await h.scopeFor(phone);
    const before = await counts(scope);
    const asked = h.model.requests.length;
    const sent = h.messaging.sent.length;
    h.clock.advanceMinutes(30);

    // Sent an hour ago, half an hour before this account's first text arrived: an earlier,
    // deleted account's text, or a stranger's.
    const result = await h.text(phone, "my old address is 12 Elm St", {
      late: { sentAt: hoursAgo(h, 1) },
    });

    expect(result).toEqual({ status: "dropped", reason: LATE_BEFORE_ACCOUNT_REASON });
    const kept = await scope.run((tx) =>
      tx.select({ body: messages.body }).from(messages).where(eq(messages.direction, "in")),
    );
    expect(kept.map((row) => row.body)).toEqual(["Looking for a CR-V under 30k"]);
    const held = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: events.id }).from(events).where(eq(events.customerId, scope.customerId)),
    );
    expect(held).toHaveLength(1);
    expect(await counts(scope)).toEqual(before);
    expect(h.model.requests).toHaveLength(asked);
    expect(h.messaging.sent).toHaveLength(sent);
    // One sent after the account began is kept, as is one with no readable time.
    accepted(await h.text(phone, "blue please", { late: { sentAt: hoursAgo(h, 0.4) } }));
    accepted(await h.text(phone, "or grey", { late: {} }));
  });

  it("is not the buyer's text that pacing counts", async () => {
    const { h, phone, scope } = await buyer();
    const live = await scope.run((tx) => lastTextReceived(tx, scope.customerId));
    h.clock.advanceMinutes(60);
    accepted(await h.text(phone, "still there?", { late: { sentAt: hoursAgo(h, 0.5) } }));
    accepted(await h.text(phone, "hello?", { late: {} }));

    expect(await scope.run((tx) => lastTextReceived(tx, scope.customerId))).toEqual(live);
    accepted(await h.text(phone, "a live one"));
    expect(await scope.run((tx) => lastTextReceived(tx, scope.customerId))).toEqual(h.clock.now());
  });

  it("is given up on with no apology, and the owner is told", async () => {
    const broken: MessageGate = {
      name: "broken",
      readsLateTexts: true,
      async check(input) {
        if (input.late) {
          throw new Error("the gate is down");
        }
        return "go_on";
      },
    };
    const { h, phone, scope } = await buyer({ gates: [broken] });
    const sent = h.messaging.sent.length;
    const before = await counts(scope);
    const eventId = accepted(await h.text(phone, "one more", { late: { sentAt: hoursAgo(h, 1) } }));
    expect(await h.eventStatus(eventId)).toBe("failed");
    h.clock.advanceMinutes(1);
    await expect(h.ambaron.runner.processEvent(eventId)).rejects.toThrow("the gate is down");
    h.clock.advanceMinutes(5);
    await expect(h.ambaron.runner.processEvent(eventId)).rejects.toThrow("the gate is down");

    expect(await h.eventStatus(eventId)).toBe("dropped");
    expect(h.messaging.sent).toHaveLength(sent);
    expect((await counts(scope)).actions).toBe(before.actions);
    const faults = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(ownerFaults).where(eq(ownerFaults.about, eventId)),
    );
    expect(faults.map((fault) => fault.fault)).toEqual(["event_given_up"]);
    // The buyer's words are still on the event's row.
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ payload: events.payload }).from(events).where(eq(events.id, eventId)),
    );
    expect(event?.payload).toMatchObject({ body: "one more", late: true });
  });
});

describe("a text recovered late from a number that has not signed up", () => {
  it("is turned away with no answer and nothing kept", async () => {
    const h = harness(database, { signUpRequired: true });
    const phone = newPhone();
    const result = await h.text(phone, "hello?", { late: { sentAt: hoursAgo(h, 1) } });
    expect(result).toEqual({ status: "turned_away", answered: "late" });
    expect(h.messaging.sent).toHaveLength(0);
    const kept = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(turnedAway).where(eq(turnedAway.phone, phone)),
    );
    expect(kept).toHaveLength(0);

    // A live text from the number afterwards is answered as a first one would be.
    const live = await h.text(phone, "hello?");
    expect(live).toEqual({ status: "turned_away", answered: "sent" });
  });
});
