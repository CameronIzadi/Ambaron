// The welcome gate (docs/account.md, "Signing up, and the buyer's first text"): code answers
// the buyer's first text with one fixed welcome before any model is asked, and answers the
// sign-up text alone, with the contact card after the welcome.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { signUpText } from "../src/account/signups.js";
import {
  isSignUpTextOnly,
  WELCOME_DISCLOSURE,
  WELCOME_GREETING,
  WELCOME_IN_FLIGHT,
  WELCOME_TEXT,
  welcomeGate,
} from "../src/account/welcome.js";
import { CONTACT_CARD_LINE } from "../src/actions/outbox.js";
import { FIRST_MESSAGE_NOTE, WELCOMED_FIRST_MESSAGE_NOTE } from "../src/agent/context.js";
import type { StoredMessage } from "../src/agent/gates.js";
import { stateNoteOf } from "../src/agent/model.js";
import { call, type Script } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { holdsAddress } from "../src/agent/reply-addresses.js";
import { NOTHING_SAID_TEXT } from "../src/agent/runner.js";
import { ALERTS_OFF_TEXT } from "../src/alerts/wording.js";
import { textsRunSince } from "../src/billing/meter.js";
import { MAX_BODY_LENGTH as LINQ_MAX_BODY_LENGTH } from "../src/channels/linq.js";
import { idempotencyKey } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import {
  actions,
  conversations,
  customerIdentities,
  customers,
  events,
  messages,
  runs,
} from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { SIGNUP_CODE_REMOVED, TURNED_AWAY_TEXT } from "../src/events/router.js";
import {
  byBuyerText,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  replyOnce,
} from "./helpers.js";
import { CRV } from "./search-helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const CHAT = "8f392755-6865-4b18-880a-227f9d8b458f";

/** The app as it is wired for real: sign-up required, a contact card, and the welcome gate. */
function welcoming(options: { script?: Script } = {}): Harness {
  return harness(database, {
    script: options.script ?? replyOnce("Hi!"),
    signUpRequired: true,
    contactCard: true,
    welcome: true,
  });
}

/** A sign-up as the website makes one. Returns its code. */
async function signUp(h: Harness): Promise<string> {
  const result = await h.ambaron.account.signUp("maya@example.com", undefined);
  if (!result.ok) {
    throw new Error("the sign-up was refused");
  }
  return result.code;
}

/** The texts recorded for the buyer in the welcome's words. */
async function welcomes(h: Harness, phone: string) {
  const scope = await h.scopeFor(phone);
  return scope.run((tx) =>
    tx.select().from(actions).where(sql`${actions.payload}->>'body' = ${WELCOME_TEXT}`),
  );
}

/** How many welcomes the app has sent, to anyone. */
async function welcomesAnywhere(h: Harness): Promise<number> {
  return h.messaging.bodies().filter((body) => body === WELCOME_TEXT).length;
}

async function runsOf(h: Harness, phone: string) {
  const scope = await h.scopeFor(phone);
  return scope.run((tx) => tx.select().from(runs));
}

describe("the welcome's words", () => {
  it("end with the disclosures a first message carries: how often, rates, HELP and STOP", () => {
    expect(WELCOME_TEXT).toBe(`${WELCOME_GREETING} ${WELCOME_DISCLOSURE}`);
    expect(WELCOME_TEXT.endsWith(WELCOME_DISCLOSURE)).toBe(true);
    expect(WELCOME_DISCLOSURE).toBe(
      "How often I text varies, message and data rates may apply, and you can text HELP for help or STOP to stop the texts I send first.",
    );
    for (const word of ["How often", "rates may apply", "HELP", "STOP"]) {
      expect(WELCOME_DISCLOSURE).toContain(word);
    }
  });

  it("hold no web address and stay inside the texting provider's limit on one message", () => {
    // The first text of a chat: the provider refuses a link there.
    expect(holdsAddress(WELCOME_TEXT)).toBe(false);
    expect(WELCOME_TEXT).not.toMatch(/https?:|www\.|\.(?:ai|com|co|io|app)\b/i);
    expect(WELCOME_TEXT.length).toBeLessThanOrEqual(LINQ_MAX_BODY_LENGTH);
    // Plain ASCII, as every source file and fixed text is.
    expect(WELCOME_TEXT).toMatch(/^[\x20-\x7e]+$/);
  });
});

describe("the welcome to the buyer's first text", () => {
  it("answers the sign-up text alone: the welcome, then the card and its line, with no model run and nothing counted", async () => {
    const h = welcoming();
    const phone = newPhone();
    const order: [string, number][] = [];
    h.messaging.whileSending = async (message) => {
      order.push([message.body, h.messaging.cardsShared.length]);
    };
    await h.text(phone, signUpText(await signUp(h)), { chatId: CHAT });

    expect(order).toEqual([
      [WELCOME_TEXT, 0],
      [CONTACT_CARD_LINE, 1],
    ]);
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT, CONTACT_CARD_LINE]);
    expect(h.messaging.cardsShared).toEqual([CHAT]);
    expect(h.model.requests).toHaveLength(0);
    expect(await runsOf(h, phone)).toEqual([]);
    const scope = await h.scopeFor(phone);
    expect(await scope.run((tx) => textsRunSince(tx, { since: new Date(0) }))).toBe(0);
    const [welcome] = await welcomes(h, phone);
    expect(welcome?.status).toBe("sent");
    expect(welcome?.payload).toMatchObject({ body: WELCOME_TEXT });
  });

  it("reads the sign-up text as a whole message, trimmed and in any case, and parses nothing", () => {
    const marked = signUpText(SIGNUP_CODE_REMOVED);
    expect(isSignUpTextOnly(marked)).toBe(true);
    expect(isSignUpTextOnly(`  ${marked.toUpperCase()}\n`)).toBe(true);
    expect(isSignUpTextOnly(`${marked} and find me a CR-V`)).toBe(false);
    expect(isSignUpTextOnly(signUpText("ABCD-EFGH"))).toBe(false);
    expect(isSignUpTextOnly("Hi Ambaron!")).toBe(false);
  });

  it("welcomes a first text that says more, and then the model answers it and the card follows", async () => {
    const h = welcoming();
    const phone = newPhone();
    const code = await signUp(h);
    await h.text(phone, `${signUpText(code)} I want a CR-V near 33101`, { chatId: CHAT });
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT, "Hi!", CONTACT_CARD_LINE]);
    expect(h.model.requests).toHaveLength(1);
    expect(await runsOf(h, phone)).toHaveLength(1);
  });

  it("tells the model the welcome has gone, in the note and not the rules, and only when it went", async () => {
    const h = welcoming();
    const phone = newPhone();
    await h.text(phone, `${signUpText(await signUp(h))} I want a CR-V`, { chatId: CHAT });
    const note = stateNoteOf(h.model.requests[0] ?? { messages: [] });
    expect(note).toContain(WELCOMED_FIRST_MESSAGE_NOTE);
    expect(note).not.toContain(FIRST_MESSAGE_NOTE);
    expect(h.model.requests[0]?.system).not.toContain("Code has already sent them the welcome");

    // A welcome that did not go out leaves the thread without a text of ours, and the model
    // gets the note that asks it to say who it is.
    const failed = welcoming();
    const other = newPhone();
    failed.messaging.mode = "refuse";
    await failed.text(other, `${signUpText(await signUp(failed))} I want a CR-V`, {
      chatId: CHAT,
    });
    const unwelcomed = stateNoteOf(failed.model.requests[0] ?? { messages: [] });
    expect(unwelcomed).toContain(FIRST_MESSAGE_NOTE);
    expect(unwelcomed).not.toContain(WELCOMED_FIRST_MESSAGE_NOTE);

    // A later text gets neither.
    await h.text(phone, "and a RAV4", { chatId: CHAT });
    const later = stateNoteOf(h.model.requests.at(-1) ?? { messages: [] });
    expect(later).not.toContain("This is the buyer's first message to you.");
  });

  it("still owes the buyer an answer after the welcome: a run that says nothing sends the fixed line", async () => {
    const h = harness(database, {
      script: () => ({ toolCalls: [] }),
      welcome: true,
      nothingSaidLine: true,
    });
    const phone = newPhone();
    await h.text(phone, "is anyone there?");
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT, NOTHING_SAID_TEXT]);
  });

  it("shares no card after a run whose reply failed, even though the welcome opened the chat", async () => {
    const h = welcoming();
    const phone = newPhone();
    h.messaging.whileSending = async (message) => {
      h.messaging.mode = message.body === WELCOME_TEXT ? "ok" : "refuse";
    };
    await h.text(phone, `${signUpText(await signUp(h))} find me a CR-V`, { chatId: CHAT });
    // The model was asked, and its reply was refused.
    expect(h.model.requests.length).toBeGreaterThan(0);
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT]);
    expect(h.messaging.cardAttempts).toBe(0);

    // The next text whose reply goes out brings the card.
    h.messaging.whileSending = undefined;
    h.messaging.mode = "ok";
    await h.text(phone, "hello?", { chatId: CHAT });
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT, "Hi!", CONTACT_CARD_LINE]);
  });

  it("chooses the first-message note from this event's welcome, not from any text of ours in the thread", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), welcome: true });
    const phone = newPhone();
    // A buyer whose thread already holds a sent text of ours, and none of theirs yet.
    await systemRun(h.ambaron.db, async (tx) => {
      const [customer] = await tx.insert(customers).values({}).returning({ id: customers.id });
      if (!customer) {
        throw new Error("no customer was made");
      }
      await tx
        .insert(customerIdentities)
        .values({ customerId: customer.id, kind: "phone", value: phone, verifiedAt: new Date() });
      // Written directly: outside a customer's scope the helper's lookups are not theirs alone.
      const [conversation] = await tx
        .insert(conversations)
        .values({ customerId: customer.id, channel: "imessage" })
        .returning({ id: conversations.id });
      await tx.insert(messages).values({
        customerId: customer.id,
        conversationId: conversation?.id ?? "",
        direction: "out",
        senderKind: "ambaron",
        body: "An earlier text of ours.",
      });
    });
    h.messaging.whileSending = async (message) => {
      h.messaging.mode = message.body === WELCOME_TEXT ? "refuse" : "ok";
    };
    await h.text(phone, "hi there");
    const [welcome] = await welcomes(h, phone);
    expect(welcome?.status).toBe("failed");
    const note = stateNoteOf(h.model.requests[0] ?? { messages: [] });
    expect(note).toContain(FIRST_MESSAGE_NOTE);
    expect(note).not.toContain(WELCOMED_FIRST_MESSAGE_NOTE);
  });

  it("gives a second text no welcome", async () => {
    const h = welcoming();
    const phone = newPhone();
    await h.text(phone, signUpText(await signUp(h)), { chatId: CHAT });
    await h.text(phone, "thanks", { chatId: CHAT });
    await h.text(phone, signUpText(SIGNUP_CODE_REMOVED), { chatId: CHAT });
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT, CONTACT_CARD_LINE, "Hi!", "Hi!"]);
    expect(await welcomes(h, phone)).toHaveLength(1);
    expect(h.model.requests).toHaveLength(2);
  });

  it("sends the welcome once when its event is run again", async () => {
    let tries = 0;
    const h = welcoming({
      script: () => {
        tries += 1;
        if (tries === 1) {
          throw new Error("the model is down");
        }
        return { toolCalls: [call("reply_to_customer", { text: "Hi!", finished: true })] };
      },
    });
    const phone = newPhone();
    const code = await signUp(h);
    await h.text(phone, `${signUpText(code)} hello`, { chatId: CHAT }).catch(() => undefined);
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT]);
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: events.id }).from(events).where(sql`${events.payload}->>'from' = ${phone}`),
    );
    for (let again = 0; again < 3 && !h.messaging.bodies(phone).includes("Hi!"); again += 1) {
      h.clock.advanceMinutes(30);
      await h.ambaron.runner.processEvent(event?.id ?? "").catch(() => undefined);
    }
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT, "Hi!", CONTACT_CARD_LINE]);
    expect(await welcomes(h, phone)).toHaveLength(1);
  });

  it("asked twice about one event, records and sends one welcome and answers the same", async () => {
    // A first text stored with the gate left out, so this test asks the gate by hand.
    const plain = harness(database, { script: replyOnce("Hi!") });
    const gate = welcomeGate({
      outbox: plain.ambaron.outbox,
      clock: plain.clock,
      config: plain.ambaron.config,
    });
    for (const [body, answer] of [
      [signUpText(SIGNUP_CODE_REMOVED), "handled"],
      ["hello there", "go_on"],
    ] as const) {
      const phone = newPhone();
      await plain.text(phone, body);
      const scope = await plain.scopeFor(phone);
      const [stored] = await scope.run((tx) =>
        tx.select().from(messages).where(eq(messages.direction, "in")),
      );
      if (!stored) {
        throw new Error("the first text was not stored");
      }
      const message: StoredMessage = { ...stored, channel: "imessage" };
      const eventId = randomUUID();
      expect(await gate.check({ scope, eventId, message })).toBe(answer);
      expect(await gate.check({ scope, eventId, message })).toBe(answer);
      expect(await welcomes(plain, phone)).toHaveLength(1);
      expect(plain.messaging.bodies(phone).filter((text) => text === WELCOME_TEXT)).toHaveLength(1);
    }
  });

  it("takes the event that has its welcome on record for the first text, whatever is stored after it", async () => {
    const plain = harness(database, { script: replyOnce("Hi!") });
    const gate = welcomeGate({
      outbox: plain.ambaron.outbox,
      clock: plain.clock,
      config: plain.ambaron.config,
    });
    const phone = newPhone();
    await plain.text(phone, signUpText(SIGNUP_CODE_REMOVED));
    const scope = await plain.scopeFor(phone);
    const incoming = () =>
      scope.run((tx) =>
        tx.select().from(messages).where(eq(messages.direction, "in")).orderBy(messages.seq),
      );
    const [first] = await incoming();
    if (!first) {
      throw new Error("the first text was not stored");
    }
    const firstEvent = randomUUID();
    const asFirst = {
      scope,
      eventId: firstEvent,
      message: { ...first, channel: "imessage" as const },
    };
    expect(await gate.check(asFirst)).toBe("handled");
    // A second text arrives and is stored before the first event's retry.
    await plain.text(phone, "and a CR-V");
    const [, second] = await incoming();
    if (!second) {
      throw new Error("the second text was not stored");
    }
    expect(await gate.check(asFirst)).toBe("handled");
    expect(
      await gate.check({
        scope,
        eventId: randomUUID(),
        message: { ...second, channel: "imessage" },
      }),
    ).toBe("go_on");
    expect(await welcomes(plain, phone)).toHaveLength(1);
  });

  it("leaves an opt-out word as a first text to the opt-out gate, with no welcome", async () => {
    // While sign-up is required a first text holds a code, so it is never the bare word: this
    // buyer is made by their first text with the rule off.
    const h = harness(database, { script: replyOnce("Hi!"), welcome: true, contactCard: true });
    const phone = newPhone();
    await h.text(phone, "STOP", { chatId: CHAT });
    expect(h.messaging.bodies(phone)).toEqual([ALERTS_OFF_TEXT]);
    expect(await welcomes(h, phone)).toEqual([]);
    expect(h.model.requests).toHaveLength(0);
  });

  it("hands a refused welcome's sign-up text to the model, whose reply can go out, and shares no card from the gate", async () => {
    const h = welcoming();
    const phone = newPhone();
    // The provider refuses the welcome and has recovered by the time the model's reply goes.
    h.messaging.whileSending = async (message) => {
      h.messaging.mode = message.body === WELCOME_TEXT ? "refuse" : "ok";
    };
    const taken = await h.text(phone, signUpText(await signUp(h)), { chatId: CHAT });
    const [welcome] = await welcomes(h, phone);
    expect(welcome?.status).toBe("failed");
    expect(h.model.requests).toHaveLength(1);
    expect(stateNoteOf(h.model.requests[0] ?? { messages: [] })).toContain(FIRST_MESSAGE_NOTE);
    // The buyer is answered, and only then is the card shared, by the runner after the run.
    expect(h.messaging.bodies(phone)).toEqual(["Hi!", CONTACT_CARD_LINE]);
    expect(await h.eventStatus("eventId" in taken ? taken.eventId : "")).toBe("done");
  });

  it("settles the sign-up text after a welcome whose outcome is unknown, with no card and nothing sent again", async () => {
    const h = welcoming();
    const phone = newPhone();
    h.messaging.mode = "unknown";
    const taken = await h.text(phone, signUpText(await signUp(h)), { chatId: CHAT });
    const eventId = "eventId" in taken ? taken.eventId : "";
    expect(await h.eventStatus(eventId)).toBe("done");
    expect(h.model.requests).toHaveLength(0);
    expect(h.messaging.cardAttempts).toBe(0);
    const [welcome] = await welcomes(h, phone);
    expect(welcome?.status).toBe("unknown");
    h.messaging.mode = "ok";
    h.clock.advanceMinutes(30);
    await h.ambaron.housekeeping();
    expect(h.messaging.attempts).toBe(1);

    // A first text that says more goes on to the model after an unknown welcome.
    const other = newPhone();
    h.messaging.whileSending = async (message) => {
      h.messaging.mode = message.body === WELCOME_TEXT ? "unknown" : "ok";
    };
    await h.text(other, `${signUpText(await signUp(h))} and a CR-V please`, { chatId: CHAT });
    expect(h.model.requests).toHaveLength(1);
    // The buyer may have the welcome, and a second introduction is worse than none.
    expect(stateNoteOf(h.model.requests[0] ?? { messages: [] })).toContain(
      WELCOMED_FIRST_MESSAGE_NOTE,
    );
    expect(h.messaging.bodies(other)).toEqual(["Hi!", CONTACT_CARD_LINE]);
  });

  /**
   * A buyer whose sign-up text is stored as an event and not yet run, with its welcome recorded
   * as a crash leaves it: still "sending" at the provider through housekeeping's sweep, or still
   * "approved" in another worker's hands.
   */
  async function welcomeInFlight(status: "sending" | "approved") {
    const h = harness(database, {
      script: replyOnce("Hi!"),
      signUpRequired: true,
      contactCard: true,
      welcome: true,
      queueMode: "manual",
    });
    const phone = newPhone();
    const taken = await h.text(phone, signUpText(await signUp(h)), { chatId: CHAT });
    if (taken.status !== "accepted") {
      throw new Error("the sign-up text was not taken in");
    }
    const scope = customerScope(h.ambaron.db, taken.customerId);
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, taken.customerId, "imessage"),
    );
    const welcomeId = await systemRun(h.ambaron.db, async (tx) => {
      const { action } = await h.ambaron.outbox.record(tx, {
        customerId: taken.customerId,
        kind: "message.send",
        idempotencyKey: idempotencyKey("welcome", taken.eventId),
        payload: { conversationId, body: WELCOME_TEXT, notice: true },
        status: "approved",
        grant: allowMessageToCustomer("a test's welcome"),
      });
      await tx.update(actions).set({ status }).where(eq(actions.id, action.id));
      return action.id;
    });
    return { h, phone, scope, eventId: taken.eventId, welcomeId };
  }

  it.each(["sending", "approved"] as const)(
    "fails the try while another worker holds the welcome (%s), and shares the card once its send has settled",
    async (status) => {
      const { h, phone, scope, eventId, welcomeId } = await welcomeInFlight(status);
      // While the welcome is "approved", another worker is about to send it: this try's own
      // send finds nothing to claim.
      const skipped = vi
        .spyOn(h.ambaron.outbox, "dispatch")
        .mockResolvedValueOnce({ status: "skipped" });
      await h.ambaron.inlineQueue?.drain().catch(() => undefined);
      skipped.mockRestore();
      const [event] = await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(events).where(eq(events.id, eventId)),
      );
      expect(event?.status).toBe("failed");
      expect(event?.error).toContain(WELCOME_IN_FLIGHT);
      expect(h.model.requests).toHaveLength(0);
      expect(h.messaging.cardAttempts).toBe(0);
      expect(h.messaging.bodies(phone)).toEqual([]);

      // The other worker's send settles as the outbox settles any send: it goes out from
      // "approved" and its outgoing message is stored.
      if (status === "sending") {
        await systemRun(h.ambaron.db, (tx) =>
          tx.update(actions).set({ status: "approved" }).where(eq(actions.id, welcomeId)),
        );
      }
      await h.ambaron.outbox.dispatch(scope, welcomeId);
      expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT]);

      // The next try answers as for any sent welcome: the card and its line, and no model run.
      h.clock.advanceMinutes(1);
      await h.ambaron.runner.processEvent(eventId);
      expect(await h.eventStatus(eventId)).toBe("done");
      expect(h.model.requests).toHaveLength(0);
      expect(h.messaging.cardsShared).toEqual([CHAT]);
      expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT, CONTACT_CARD_LINE]);
    },
  );

  it("gives the event up with the fixed apology when the welcome is still being sent on the third try", async () => {
    const { h, phone, scope, eventId } = await welcomeInFlight("sending");
    await h.ambaron.inlineQueue?.drain().catch(() => undefined);
    // Each try at its time: about 30 seconds, then about four minutes, after the one before.
    for (let again = 0; again < 2; again += 1) {
      h.clock.advanceMinutes(5);
      await h.ambaron.runner.processEvent(eventId).catch(() => undefined);
    }
    // The known limit as it behaves: three failed tries, then the apology, once.
    expect(await h.eventStatus(eventId)).toBe("dropped");
    expect(h.model.requests).toHaveLength(0);
    const apology = "Sorry, I hit a problem with your last message. Could you send it again?";
    expect(h.messaging.bodies(phone)).toEqual([apology]);
    const recorded = await scope.run((tx) =>
      tx.select().from(actions).where(sql`${actions.payload}->>'body' = ${apology}`),
    );
    expect(recorded).toHaveLength(1);
    expect(h.messaging.cardAttempts).toBe(0);
  });

  it("opens the thread, so the next text's search and account page link are not refused", async () => {
    const h = welcoming({
      script: byBuyerText({
        "find me a cr-v": (_request, outputs) =>
          outputs.length === 0 ? [call("save_search", CRV)] : undefined,
        "I want to change my card": (_request, outputs) =>
          outputs.length === 0 ? [call("manage_plan", {})] : undefined,
      }),
    });
    const phone = newPhone();
    await h.text(phone, signUpText(await signUp(h)), { chatId: CHAT });
    // Bound to the payment provider, so manage_plan texts the sign-in link and not the no-plan line.
    await h.ambaron.billing.providerCustomerFor((await h.scopeFor(phone)).customerId);
    await h.text(phone, "find me a cr-v", { chatId: CHAT });
    await h.text(phone, "I want to change my card", { chatId: CHAT });
    const outputs = h.model.requests.flatMap((request) =>
      request.messages.flatMap((message) =>
        message.role === "tool" ? [JSON.parse(message.content) as Record<string, unknown>] : [],
      ),
    );
    expect(outputs).toContainEqual(expect.objectContaining({ ok: true, status: "saved" }));
    expect(outputs).toContainEqual(expect.objectContaining({ ok: true, status: "sent" }));
    expect(outputs.filter((output) => output.ok === false)).toEqual([]);
  });

  it("leaves a number that has not signed up turned away, with nothing stored", async () => {
    const h = welcoming();
    const phone = newPhone();
    await h.text(phone, "hello", { chatId: CHAT });
    expect(h.messaging.bodies(phone)).toEqual([TURNED_AWAY_TEXT]);
    const known = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(customerIdentities).where(eq(customerIdentities.value, phone)),
    );
    expect(known).toEqual([]);
    const stored = await systemRun(h.ambaron.db, (tx) =>
      tx.$count(events, sql`${events.payload}->>'from' = ${phone}`),
    );
    expect(stored).toBe(0);
    expect(await welcomesAnywhere(h)).toBe(0);
    expect(h.model.requests).toHaveLength(0);
  });
});
