// The phone's side of tying a Google account to a buyer (docs/account.md, "Signing in with
// Google"): a text that carries a Google account's code ties nothing; Ambaron asks that phone, in
// fixed words that name the account, to reply YES, and only that YES, while the question is live,
// ties the account. The accounts and their codes are made here directly as the owner role, as
// Account.googleSignIn and Account.phoneStep make them, so these tests stand apart from the
// website's half.

import { randomUUID } from "node:crypto";
import { desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  GOOGLE_ALREADY_TEXT,
  GOOGLE_CONNECTED_TEXT,
  googleConnectGate,
  googleQuestionKey,
  googleQuestionText,
  isGoogleYes,
} from "../src/account/google-connect.js";
import { GOOGLE_CODE_LIFE_MS, GOOGLE_QUESTION_LIFE_MS } from "../src/account/google-store.js";
import { signUpText, storeSignUp } from "../src/account/signups.js";
import { WELCOME_TEXT } from "../src/account/welcome.js";
import { CONTACT_CARD_LINE } from "../src/actions/outbox.js";
import type { StoredMessage } from "../src/agent/gates.js";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { endQuestionText } from "../src/billing/pass-wording.js";
import type { Database } from "../src/db/client.js";
import { passes } from "../src/db/schema/pass.js";
import {
  actions,
  customerCards,
  customerIdentities,
  events,
  messages,
  runs,
  signups,
  webAccounts,
  webSessions,
} from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { SIGNUP_CODE_REMOVED } from "../src/events/router.js";
import {
  byBuyerText,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  replyOnce,
} from "./helpers.js";
import { bought } from "./pass-helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const CHAT = "8f392755-6865-4b18-880a-227f9d8b458f";

/** The app as it is wired for real: sign-up required, a contact card, and the welcome gate. */
function wired(reply = "Hi!"): Harness {
  return harness(database, {
    script: replyOnce(reply),
    signUpRequired: true,
    contactCard: true,
    welcome: true,
  });
}

let subs = 0;

/**
 * A Google account with no phone and no customer: a row as the version before drizzle/0062 made
 * it, which the phone's YES still ties to the number's buyer. An account made since has a customer
 * of its own from its first sign-in; its YES is test/account-phone-yes.test.ts's.
 */
async function googleAccount(h: Harness, email = `person${subs + 1}@gmail.com`): Promise<string> {
  subs += 1;
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(webAccounts)
      .values({
        googleSub: `google-sub-${subs}-${randomUUID()}`,
        googleEmail: email,
        googleAuthoritative: true,
      })
      .returning({ id: webAccounts.id }),
  );
  if (!row) {
    throw new Error("the Google account was not made");
  }
  return row.id;
}

/** The code "One step left" shows a Google account, as Account.phoneStep makes it. */
async function googleCode(h: Harness, accountId: string, webSessionId?: string): Promise<string> {
  const account = await accountRow(h, accountId);
  return systemRun(h.ambaron.db, (tx) =>
    storeSignUp(tx, {
      email: String(account.googleEmail),
      addressHash: undefined,
      now: h.clock.now(),
      accountId: accountId,
      lifeMs: GOOGLE_CODE_LIFE_MS,
      webSessionId,
    }),
  );
}

/** A browser signed in to a Google account, as Account.googleSignIn starts one. */
async function googleSession(h: Harness, accountId: string): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(webSessions)
      .values({
        accountId: accountId,
        secretHash: randomUUID(),
        expiresAt: new Date(h.clock.now().getTime() + 24 * 60 * 60_000),
        lastUsedAt: h.clock.now(),
      })
      .returning({ id: webSessions.id }),
  );
  if (!row) {
    throw new Error("the session was not made");
  }
  return row.id;
}

/** The ids of the sessions a Google account has. */
async function sessionsOf(h: Harness, accountId: string): Promise<string[]> {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx.select({ id: webSessions.id }).from(webSessions).where(eq(webSessions.accountId, accountId)),
  );
  return rows.map((row) => row.id).sort();
}

/** The question a code's event asked, as the outbox stored it. */
async function questionOf(h: Harness, codeEvent: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(actions)
      .where(eq(actions.idempotencyKey, googleQuestionKey(codeEvent))),
  );
  return row;
}

/** A typed sign-up's code, as the website's email field makes it. */
async function typedCode(h: Harness, email: string): Promise<string> {
  return systemRun(h.ambaron.db, (tx) =>
    storeSignUp(tx, { email, addressHash: undefined, now: h.clock.now() }),
  );
}

async function accountRow(h: Harness, id: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(webAccounts).where(eq(webAccounts.id, id)),
  );
  if (!row) {
    throw new Error("no such Google account");
  }
  return row;
}

async function customerOf(h: Harness, phone: string): Promise<string | undefined> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ customerId: customerIdentities.customerId })
      .from(customerIdentities)
      .where(eq(customerIdentities.value, phone)),
  );
  return row?.customerId;
}

async function cardOf(h: Harness, customerId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(customerCards).where(eq(customerCards.customerId, customerId)),
  );
  return row?.data;
}

/** How many sign-ups with this code's row are unused: the code is found by its stored address. */
async function unusedSignUps(h: Harness, email: string): Promise<number> {
  return systemRun(h.ambaron.db, (tx) =>
    tx.$count(signups, sql`${signups.email} = ${email} and ${signups.usedAt} is null`),
  );
}

/** The event a text made. */
function eventOf(result: Awaited<ReturnType<Harness["text"]>>): string {
  if (result.status !== "accepted") {
    throw new Error(`the text was not taken: ${result.status}`);
  }
  return result.eventId;
}

/** The buyer's latest stored incoming message, as a gate reads it. */
async function latestIn(scope: Scope): Promise<StoredMessage> {
  const [row] = await scope.run((tx) =>
    tx
      .select()
      .from(messages)
      .where(eq(messages.direction, "in"))
      .orderBy(desc(messages.seq))
      .limit(1),
  );
  if (!row) {
    throw new Error("no message was stored");
  }
  return { ...row, channel: "imessage" };
}

/** The gate as the app builds it, to ask by hand as a second try of an event would. */
function gateOf(h: Harness) {
  return googleConnectGate({
    outbox: h.ambaron.outbox,
    clock: h.clock,
    config: h.ambaron.config,
    db: h.ambaron.db,
  });
}

/** A buyer who signed up by a typed address and has texted once, so their thread is open. */
async function buyer(
  h: Harness,
  email = "maya@example.com",
): Promise<{ phone: string; customerId: string }> {
  const phone = newPhone();
  await h.text(phone, signUpText(await typedCode(h, email)), { chatId: CHAT });
  const customerId = await customerOf(h, phone);
  if (!customerId) {
    throw new Error("the buyer was not made");
  }
  return { phone, customerId };
}

describe("a text that carries a Google account's code", () => {
  it("from a stranger makes a buyer as a typed code does, then the welcome, the card and the question, and ties nothing", async () => {
    const h = wired();
    const accountId = await googleAccount(h, "dana@gmail.com");
    const code = await googleCode(h, accountId);
    const phone = newPhone();
    await h.text(phone, signUpText(code), { chatId: CHAT });

    const customerId = await customerOf(h, phone);
    expect(customerId).toBeDefined();
    expect(await cardOf(h, customerId ?? "")).toEqual({
      email: "dana@gmail.com",
      email_verified: false,
    });
    expect(h.messaging.bodies(phone)).toEqual([
      WELCOME_TEXT,
      CONTACT_CARD_LINE,
      googleQuestionText("dana@gmail.com"),
    ]);
    expect(h.model.requests).toHaveLength(0);
    const scope = await h.scopeFor(phone);
    expect(await scope.run((tx) => tx.select().from(runs))).toEqual([]);
    const row = await accountRow(h, accountId);
    expect(row.customerId).toBeNull();
    expect(row.askedCustomerId).toBe(customerId);
    expect(await questionOf(h, row.askedEventId ?? "")).toMatchObject({ status: "sent" });
    expect(row.askedUntil?.getTime()).toBe(h.clock.now().getTime() + GOOGLE_QUESTION_LIFE_MS);
  });

  it("writes the question in fixed words that name the account, one wording for either kind", () => {
    expect(googleQuestionText("dana@gmail.com")).toBe(
      "Reply YES to connect the Ambaron account signed in as dana@gmail.com to this number, so that you can open your account on the website. If that is not your address, do not reply YES.",
    );
    expect(GOOGLE_CONNECTED_TEXT).toBe(
      "Connected. You can now open your Ambaron account on the website.",
    );
    expect(GOOGLE_ALREADY_TEXT).toBe(
      "This number's Ambaron account already has a sign-in on the website. Sign in there to add another way.",
    );
  });

  it("is tied by a whole-message YES, which is answered once, and a second try of either event does nothing twice", async () => {
    const h = wired();
    const accountId = await googleAccount(h, "lee@gmail.com");
    const phone = newPhone();
    const codeEvent = eventOf(
      await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT }),
    );
    const scope = await h.scopeFor(phone);
    const codeMessage = await latestIn(scope);
    h.clock.advanceMinutes(2);
    const yesEvent = eventOf(await h.text(phone, " Yes ", { chatId: CHAT }));
    const yesMessage = await latestIn(scope);

    const customerId = await customerOf(h, phone);
    const tied = await accountRow(h, accountId);
    expect(tied.customerId).toBe(customerId);
    expect(tied.connectedEventId).toBe(yesEvent);
    expect(tied.connectedAt).not.toBeNull();
    expect(tied).toMatchObject({
      askedCustomerId: null,
      askedUntil: null,
      askedEventId: null,
      askedSessionId: null,
    });
    expect(h.messaging.bodies(phone).slice(-1)).toEqual([GOOGLE_CONNECTED_TEXT]);
    expect(h.model.requests).toHaveLength(0);

    const before = h.messaging.bodies(phone).length;
    const gate = gateOf(h);
    expect(await gate.check({ scope, eventId: yesEvent, message: yesMessage })).toBe("handled");
    expect(await gate.check({ scope, eventId: codeEvent, message: codeMessage })).toBe("handled");
    expect(h.messaging.bodies(phone)).toHaveLength(before);
    expect(await accountRow(h, accountId)).toEqual(tied);
    const questions = await scope.run((tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.idempotencyKey, googleQuestionKey(codeEvent))),
    );
    expect(questions).toHaveLength(1);
  });

  it("takes the same short list of whole messages as YES as the pass's question, and nothing longer", () => {
    for (const yes of ["yes", "Y", " YES please ", "confirm"]) {
      expect(isGoogleYes(yes), yes).toBe(true);
    }
    for (const no of ["yes, and find me a truck", "yeah", "no", "ok"]) {
      expect(isGoogleYes(no), no).toBe(false);
    }
  });

  it("ties nothing without a YES, nor for a YES after the question's time, which goes on to the model", async () => {
    const h = wired("Sure.");
    const accountId = await googleAccount(h);
    const phone = newPhone();
    await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT });
    await h.text(phone, "what can you do?", { chatId: CHAT });
    expect((await accountRow(h, accountId)).customerId).toBeNull();

    h.clock.advanceMinutes(GOOGLE_QUESTION_LIFE_MS / 60_000 + 1);
    const requests = h.model.requests.length;
    await h.text(phone, "yes", { chatId: CHAT });
    expect((await accountRow(h, accountId)).customerId).toBeNull();
    expect(h.model.requests.length).toBe(requests + 1);
    expect(h.messaging.bodies(phone)).not.toContain(GOOGLE_CONNECTED_TEXT);
  });

  it("ties nothing to a YES when the question was refused by the texting provider", async () => {
    const h = wired();
    const accountId = await googleAccount(h);
    const phone = newPhone();
    // The welcome and the card go; the question is refused.
    h.messaging.whileSending = async (message) => {
      if (message.body.startsWith("Reply YES to connect")) {
        h.messaging.mode = "refuse";
      }
    };
    await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT });
    h.messaging.whileSending = undefined;
    h.messaging.mode = "ok";
    const row = await accountRow(h, accountId);
    expect(await questionOf(h, row.askedEventId ?? "")).toMatchObject({ status: "failed" });
    expect(row.askedCustomerId).toBe(await customerOf(h, phone));

    await h.text(phone, "yes", { chatId: CHAT });
    expect((await accountRow(h, accountId)).customerId).toBeNull();
    expect(h.messaging.bodies(phone)).not.toContain(GOOGLE_CONNECTED_TEXT);
  });

  it("from someone who is already a buyer makes nothing, leaves their card, asks, and their YES ties it to them", async () => {
    const h = wired();
    const { phone, customerId } = await buyer(h, "typed@example.com");
    const card = await cardOf(h, customerId);
    const customersBefore = await systemRun(h.ambaron.db, (tx) => tx.$count(customerIdentities));
    const accountId = await googleAccount(h, "same.person@gmail.com");
    const code = await googleCode(h, accountId);

    await h.text(phone, signUpText(code), { chatId: CHAT });
    expect(await systemRun(h.ambaron.db, (tx) => tx.$count(customerIdentities))).toBe(
      customersBefore,
    );
    expect(await cardOf(h, customerId)).toEqual(card);
    expect(h.messaging.bodies(phone).slice(-1)).toEqual([
      googleQuestionText("same.person@gmail.com"),
    ]);
    expect(await unusedSignUps(h, "same.person@gmail.com")).toBe(0);

    await h.text(phone, "YES", { chatId: CHAT });
    expect((await accountRow(h, accountId)).customerId).toBe(customerId);
    expect(h.messaging.bodies(phone).slice(-1)).toEqual([GOOGLE_CONNECTED_TEXT]);
    expect(await cardOf(h, customerId)).toEqual(card);
  });

  it("from someone who is already a buyer, a typed sign-up's code changes nothing and stays unused", async () => {
    const h = wired("Hello again.");
    const { phone, customerId } = await buyer(h, "first@example.com");
    const card = await cardOf(h, customerId);
    const code = await typedCode(h, "second@example.com");
    await h.text(phone, signUpText(code), { chatId: CHAT });
    expect(await unusedSignUps(h, "second@example.com")).toBe(1);
    expect(await cardOf(h, customerId)).toEqual(card);
    expect(h.messaging.bodies(phone).some((body) => body.startsWith("Reply YES"))).toBe(false);
  });

  it("from a buyer who already has a Google account, sends the fixed 'already' line, ties nothing and clears the asking", async () => {
    const h = wired();
    const { phone, customerId } = await buyer(h);
    const theirs = await googleAccount(h, "theirs@gmail.com");
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(webAccounts)
        .set({ customerId, connectedAt: h.clock.now() })
        .where(eq(webAccounts.id, theirs)),
    );
    const other = await googleAccount(h, "other@gmail.com");
    await h.text(phone, signUpText(await googleCode(h, other)), { chatId: CHAT });
    expect(h.messaging.bodies(phone).slice(-1)).toEqual([GOOGLE_ALREADY_TEXT]);
    const row = await accountRow(h, other);
    expect(row.customerId).toBeNull();
    expect(row).toMatchObject({ askedCustomerId: null, askedEventId: null, askedSessionId: null });

    await h.text(phone, "yes", { chatId: CHAT });
    expect((await accountRow(h, other)).customerId).toBeNull();
    expect((await accountRow(h, theirs)).customerId).toBe(customerId);
  });

  it("forwarded to another person who never says YES: that person is a buyer, and the account still has no phone", async () => {
    const h = wired("Hi!");
    // Person A signs in with Google and is shown a code; person B texts it from B's phone.
    const accountA = await googleAccount(h, "a.person@gmail.com");
    const code = await googleCode(h, accountA);
    const phoneB = newPhone();
    await h.text(phoneB, signUpText(code), { chatId: CHAT });
    await h.text(phoneB, "who is this?", { chatId: CHAT });
    h.clock.advanceMinutes(60);
    await h.text(phoneB, "ok", { chatId: CHAT });

    const buyerB = await customerOf(h, phoneB);
    expect(buyerB).toBeDefined();
    expect(h.messaging.bodies(phoneB)).toContain(googleQuestionText("a.person@gmail.com"));
    const row = await accountRow(h, accountA);
    // A's sessions read the account's customer: none, so they still see only the step.
    expect(row.customerId).toBeNull();
    expect(row.connectedAt).toBeNull();
  });

  it("works once: a second phone that texts the same code is any text without a live code", async () => {
    const h = wired();
    const accountId = await googleAccount(h);
    const code = await googleCode(h, accountId);
    const first = newPhone();
    await h.text(first, signUpText(code), { chatId: CHAT });
    const second = newPhone();
    const result = await h.text(second, signUpText(code), { chatId: CHAT });
    expect(result.status).toBe("turned_away");
    expect(await customerOf(h, second)).toBeUndefined();
    expect((await accountRow(h, accountId)).askedCustomerId).toBe(await customerOf(h, first));
  });

  it("asks nothing for an account that was tied since its code was shown", async () => {
    const h = wired("Noted.");
    const { phone } = await buyer(h);
    const accountId = await googleAccount(h);
    const code = await googleCode(h, accountId);
    // Connect Google from another buyer's account page tied it meanwhile.
    const { customerId: someoneElse } = await buyer(h, "else@example.com");
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(webAccounts)
        .set({ customerId: someoneElse, connectedAt: h.clock.now() })
        .where(eq(webAccounts.id, accountId)),
    );
    await h.text(phone, signUpText(code), { chatId: CHAT });
    const row = await accountRow(h, accountId);
    expect(row.customerId).toBe(someoneElse);
    expect(row.askedCustomerId).toBeNull();
    expect(h.messaging.bodies(phone).some((body) => body.startsWith("Reply YES"))).toBe(false);
  });

  it("records one question for a repeat delivery of the same text, and uses up no second code", async () => {
    const h = harness(database, {
      script: replyOnce("Hi!"),
      signUpRequired: true,
      queueMode: "manual",
    });
    const { phone, customerId } = await (async () => {
      const phone = newPhone();
      await h.text(phone, signUpText(await typedCode(h, "x@example.com")));
      return { phone, customerId: (await customerOf(h, phone)) ?? "" };
    })();
    const one = await googleAccount(h);
    const two = await googleAccount(h);
    const codeOne = await googleCode(h, one);
    const codeTwo = await googleCode(h, two);
    const body = `${codeOne} ${codeTwo}`;
    const first = await h.text(phone, body, { externalId: "the-same-delivery" });
    expect(first.status).toBe("accepted");
    const again = await h.text(phone, body, { externalId: "the-same-delivery" });
    expect(again.status).toBe("duplicate");
    expect((await accountRow(h, one)).askedCustomerId).toBe(customerId);
    // The repeat's claim of the second code was undone with its transaction.
    const unused = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ usedAt: signups.usedAt }).from(signups).where(eq(signups.accountId, two)),
    );
    expect(unused).toEqual([{ usedAt: null }]);
    expect((await accountRow(h, two)).askedCustomerId).toBeNull();
  });

  it("never stores the code: the marker stands where it was written", async () => {
    const h = wired();
    const accountId = await googleAccount(h);
    const code = await googleCode(h, accountId);
    const phone = newPhone();
    await h.text(phone, signUpText(code), { chatId: CHAT });
    const { phone: known } = await buyer(h);
    const other = await googleAccount(h);
    const otherCode = await googleCode(h, other);
    await h.text(known, `here ${otherCode.toLowerCase()} it is`, { chatId: CHAT });
    for (const written of [code, otherCode]) {
      const found = await systemRun(h.ambaron.db, async (tx) => {
        const inEvents = await tx.$count(
          events,
          sql`upper(${events.payload}::text) like ${`%${written}%`}`,
        );
        const inMessages = await tx.$count(
          messages,
          sql`upper(${messages.body}) like ${`%${written}%`}`,
        );
        return inEvents + inMessages;
      });
      expect(found, written).toBe(0);
    }
    const scope = await h.scopeFor(phone);
    expect((await latestIn(scope)).body).toBe(signUpText(SIGNUP_CODE_REMOVED));
  });

  it("is answered by a YES only when it is the last question Ambaron sent: either way round with the pass's question", async () => {
    const CANCEL = "please cancel my buying pass";
    const passScript = () =>
      byBuyerText(
        {
          [CANCEL]: (_request, outputs) =>
            outputs.length === 0 ? [call("end_buying_pass", { reason: "cancel" })] : undefined,
        },
        (_request, outputs) =>
          outputs.length === 0
            ? [call("reply_to_customer", { text: "hi", finished: true })]
            : undefined,
      );
    const passStatus = async (h: Harness, passId: string) => {
      const [pass] = await systemRun(h.ambaron.db, (tx) =>
        tx.select({ status: passes.status }).from(passes).where(eq(passes.id, passId)),
      );
      return pass?.status;
    };

    // The pass's question first, then the Google question: the YES ties the Google account and
    // leaves the pass as it was.
    const first = harness(database, { script: passScript() });
    const one = await bought(first);
    await first.text(one.phone, CANCEL);
    expect(first.messaging.bodies(one.phone).slice(-1)).toEqual([
      endQuestionText("cancel", false, 19_900),
    ]);
    first.clock.advanceMinutes(1);
    const accountOne = await googleAccount(first, "pass.buyer@gmail.com");
    await first.text(one.phone, signUpText(await googleCode(first, accountOne)));
    expect(first.messaging.bodies(one.phone).slice(-1)).toEqual([
      googleQuestionText("pass.buyer@gmail.com"),
    ]);
    first.clock.advanceMinutes(1);
    await first.text(one.phone, "yes");
    expect((await accountRow(first, accountOne)).customerId).toBe(one.customerId);
    expect(first.messaging.bodies(one.phone).slice(-1)).toEqual([GOOGLE_CONNECTED_TEXT]);
    expect(await passStatus(first, one.passId)).toBe("live");

    // The Google question first, then the pass's: the YES answers the pass's question, and the
    // Google account is tied to nobody.
    const second = harness(database, { script: passScript() });
    const two = await bought(second);
    const accountTwo = await googleAccount(second, "other.buyer@gmail.com");
    await second.text(two.phone, signUpText(await googleCode(second, accountTwo)));
    expect(second.messaging.bodies(two.phone).slice(-1)).toEqual([
      googleQuestionText("other.buyer@gmail.com"),
    ]);
    second.clock.advanceMinutes(1);
    await second.text(two.phone, CANCEL);
    expect(second.messaging.bodies(two.phone).slice(-1)).toEqual([
      endQuestionText("cancel", false, 19_900),
    ]);
    second.clock.advanceMinutes(1);
    await second.text(two.phone, "yes");
    expect((await accountRow(second, accountTwo)).customerId).toBeNull();
    expect(second.messaging.bodies(two.phone)).not.toContain(GOOGLE_CONNECTED_TEXT);
    expect(await passStatus(second, two.passId)).not.toBe("live");
  });
});

describe("which YES ties the account (the pass's own tests for its question)", () => {
  /** The real wiring with the queue run by hand, so that texts can be stored between steps. */
  function byHand(): Harness {
    return harness(database, {
      script: replyOnce("Hi!"),
      signUpRequired: true,
      contactCard: true,
      welcome: true,
      queueMode: "manual",
    });
  }

  async function knownBuyer(h: Harness): Promise<{ phone: string; customerId: string }> {
    const phone = newPhone();
    await h.text(phone, signUpText(await typedCode(h, "q@example.com")), { chatId: CHAT });
    await h.ambaron.inlineQueue?.drain();
    return { phone, customerId: (await customerOf(h, phone)) ?? "" };
  }

  it("ties nothing to a YES received before the question went out", async () => {
    const h = byHand();
    const { phone } = await knownBuyer(h);
    const accountId = await googleAccount(h, "early.yes@gmail.com");
    // The code's text and the YES are both stored while the question is still to be sent.
    await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT });
    await h.text(phone, "yes", { chatId: CHAT });
    h.clock.advanceMinutes(1);
    await h.ambaron.inlineQueue?.drain();
    expect(h.messaging.bodies(phone)).toContain(googleQuestionText("early.yes@gmail.com"));
    expect((await accountRow(h, accountId)).customerId).toBeNull();
    expect(h.messaging.bodies(phone)).not.toContain(GOOGLE_CONNECTED_TEXT);
  });

  it("ties nothing to a YES that arrives after the question but was sent before it, by the provider's time, and asks again", async () => {
    const h = wired();
    const accountId = await googleAccount(h, "sent.early@gmail.com");
    const phone = newPhone();
    await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT });
    const scope = await h.scopeFor(phone);
    const askedAt = h.clock.now();
    h.clock.advanceMinutes(3);
    // Recovered by the provider inside its fifteen minutes, so delivered as a live text: it was
    // sent a minute before the question went out.
    const lateYes = eventOf(
      await h.text(phone, "yes", { chatId: CHAT, sentAt: new Date(askedAt.getTime() - 60_000) }),
    );
    expect((await accountRow(h, accountId)).customerId).not.toBe(await customerOf(h, phone));
    expect(h.messaging.bodies(phone)).not.toContain(GOOGLE_CONNECTED_TEXT);
    const question = googleQuestionText("sent.early@gmail.com");
    expect(h.messaging.bodies(phone).filter((body) => body === question)).toHaveLength(2);
    expect((await accountRow(h, accountId)).askedEventId).toBe(lateYes);
    // A second try of that YES asks nothing more and is still settled by the gate.
    const before = h.messaging.bodies(phone).length;
    const yesMessage = await latestIn(scope);
    expect(await gateOf(h).check({ scope, eventId: lateYes, message: yesMessage })).toBe("handled");
    expect(h.messaging.bodies(phone)).toHaveLength(before);
    expect(h.model.requests).toHaveLength(0);

    // The YES sent after the question asked again ties the account.
    h.clock.advanceMinutes(1);
    await h.text(phone, "yes", { chatId: CHAT });
    expect((await accountRow(h, accountId)).customerId).toBe(await customerOf(h, phone));
    expect(h.messaging.bodies(phone).slice(-1)).toEqual([GOOGLE_CONNECTED_TEXT]);
  });

  it("ties nothing to a YES whose sending time the provider did not give, and asks again", async () => {
    const h = wired();
    const accountId = await googleAccount(h, "no.time@gmail.com");
    const phone = newPhone();
    await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT });
    h.clock.advanceMinutes(2);
    await h.text(phone, "yes", { chatId: CHAT, sentAt: null });
    expect((await accountRow(h, accountId)).customerId).not.toBe(await customerOf(h, phone));
    expect(h.messaging.bodies(phone)).not.toContain(GOOGLE_CONNECTED_TEXT);
    const question = googleQuestionText("no.time@gmail.com");
    expect(h.messaging.bodies(phone).filter((body) => body === question)).toHaveLength(2);
  });

  it("ties nothing to a YES to the first of two questions once the second is the current one", async () => {
    const h = byHand();
    const { phone } = await knownBuyer(h);
    const first = await googleAccount(h);
    const second = await googleAccount(h);
    await h.text(phone, signUpText(await googleCode(h, first)), { chatId: CHAT });
    await h.ambaron.inlineQueue?.drain();
    h.clock.advanceMinutes(1);
    // The second code's text is stored, then the YES meant for the first question, before the
    // second question goes out.
    await h.text(phone, signUpText(await googleCode(h, second)), { chatId: CHAT });
    h.clock.advanceMinutes(1);
    await h.text(phone, "yes", { chatId: CHAT });
    h.clock.advanceMinutes(1);
    await h.ambaron.inlineQueue?.drain();
    expect((await accountRow(h, first)).customerId).toBeNull();
    expect((await accountRow(h, first)).askedEventId).toBeNull();
    expect((await accountRow(h, second)).customerId).toBeNull();
    expect(h.messaging.bodies(phone)).not.toContain(GOOGLE_CONNECTED_TEXT);
  });

  it("ties nothing to a YES when the question was reported undelivered", async () => {
    const h = wired();
    const { phone } = await buyer(h);
    const accountId = await googleAccount(h);
    await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT });
    const question = await questionOf(h, (await accountRow(h, accountId)).askedEventId ?? "");
    expect(question?.status).toBe("sent");
    // The texting provider's report that the text did not go through, as the outbox records it.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(actions)
        .set({ undeliveredAt: h.clock.now() })
        .where(eq(actions.id, question?.id ?? "")),
    );
    h.clock.advanceMinutes(1);
    await h.text(phone, "yes", { chatId: CHAT });
    expect((await accountRow(h, accountId)).customerId).toBeNull();
    expect(h.messaging.bodies(phone)).not.toContain(GOOGLE_CONNECTED_TEXT);
  });

  it("is tied by a YES to a question housekeeping sent after a crash, with nothing marked by the gate", async () => {
    const h = byHand();
    const { phone, customerId } = await knownBuyer(h);
    const accountId = await googleAccount(h, "after.crash@gmail.com");
    const codeEvent = eventOf(
      await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT }),
    );
    // A try that recorded the question and stopped before its dispatch.
    await questionAsACrashedTryLeftIt(h, phone, codeEvent, "after.crash@gmail.com");
    h.clock.advanceMinutes(3);
    await h.ambaron.outbox.sweepApproved();
    expect((await questionOf(h, codeEvent))?.status).toBe("sent");
    await h.ambaron.inlineQueue?.drain();
    h.clock.advanceMinutes(1);
    await h.text(phone, "yes", { chatId: CHAT });
    await h.ambaron.inlineQueue?.drain();
    expect((await accountRow(h, accountId)).customerId).toBe(customerId);
    expect(h.messaging.bodies(phone).slice(-1)).toEqual([GOOGLE_CONNECTED_TEXT]);
    expect(
      h.messaging
        .bodies(phone)
        .filter((body) => body === googleQuestionText("after.crash@gmail.com")),
    ).toHaveLength(1);
  });

  it("does not send, on a second try, a question that can no longer be answered", async () => {
    const h = byHand();
    const { phone } = await knownBuyer(h);
    const accountId = await googleAccount(h, "too.late@gmail.com");
    const codeEvent = eventOf(
      await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT }),
    );
    await questionAsACrashedTryLeftIt(h, phone, codeEvent, "too.late@gmail.com");
    h.clock.advanceMinutes(GOOGLE_QUESTION_LIFE_MS / 60_000 + 1);
    await h.ambaron.inlineQueue?.drain();
    expect(h.messaging.bodies(phone)).not.toContain(googleQuestionText("too.late@gmail.com"));
    // Left approved: the outbox has no way for a gate to end an approved text unsent.
    expect((await questionOf(h, codeEvent))?.status).toBe("approved");
  });

  it("keeps only the session whose page showed the code, ends the account's others and stops its other codes", async () => {
    const h = wired();
    const { phone, customerId } = await buyer(h);
    const accountId = await googleAccount(h);
    const shown = await googleSession(h, accountId);
    const elsewhere = await googleSession(h, accountId);
    const texted = await googleCode(h, accountId, shown);
    // A load in the other browser made a code that was never texted.
    await googleCode(h, accountId, elsewhere);
    await h.text(phone, signUpText(texted), { chatId: CHAT });
    expect((await accountRow(h, accountId)).askedSessionId).toBe(shown);
    h.clock.advanceMinutes(1);
    await h.text(phone, "yes", { chatId: CHAT });

    expect((await accountRow(h, accountId)).customerId).toBe(customerId);
    expect(await sessionsOf(h, accountId)).toEqual([shown]);
    const live = await systemRun(h.ambaron.db, (tx) =>
      tx.$count(
        signups,
        sql`${signups.accountId} = ${accountId} and ${signups.usedAt} is null and ${signups.expiresAt} > ${h.clock.now().toISOString()}::timestamptz`,
      ),
    );
    expect(live).toBe(0);
  });

  it("ends every session of the account at the tie when no session showed the code", async () => {
    const h = wired();
    const { phone } = await buyer(h);
    const accountId = await googleAccount(h);
    await googleSession(h, accountId);
    await googleSession(h, accountId);
    await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT });
    h.clock.advanceMinutes(1);
    await h.text(phone, "yes", { chatId: CHAT });
    expect((await accountRow(h, accountId)).customerId).not.toBeNull();
    expect(await sessionsOf(h, accountId)).toEqual([]);
  });
});

describe("the question beside the welcome", () => {
  it("still asks after a refused welcome, and settles the code's text with no model run", async () => {
    const h = wired("Hello there.");
    const accountId = await googleAccount(h, "refused.welcome@gmail.com");
    const phone = newPhone();
    h.messaging.whileSending = async (message) => {
      h.messaging.mode = message.body === WELCOME_TEXT ? "refuse" : "ok";
    };
    await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT });
    h.messaging.whileSending = undefined;
    expect(h.messaging.bodies(phone)).toContain(googleQuestionText("refused.welcome@gmail.com"));
    // The number's buyer is only the text so far (provisional): the question is the whole answer.
    expect(h.model.requests).toHaveLength(0);
    expect(h.messaging.bodies(phone)).not.toContain("Hello there.");
  });

  it("asks nothing when the welcome's outcome is unknown: the prepared text is settled in silence", async () => {
    const h = wired();
    const accountId = await googleAccount(h, "unknown.welcome@gmail.com");
    const phone = newPhone();
    h.messaging.whileSending = async (message) => {
      h.messaging.mode = message.body === WELCOME_TEXT ? "unknown" : "ok";
    };
    await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT });
    h.messaging.whileSending = undefined;
    expect(h.messaging.bodies(phone)).toEqual([]);
    expect(h.model.requests).toHaveLength(0);
    expect((await accountRow(h, accountId)).customerId).toBeNull();
    const asked = await questionOf(h, (await accountRow(h, accountId)).askedEventId ?? "");
    expect(asked).toBeUndefined();
  });
});

describe("a text the provider recovered late (MessageReceived.late)", () => {
  it("from a buyer uses up no code and leaves the question they were asked: their YES still ties it", async () => {
    const h = wired("Hi!");
    const { phone, customerId } = await buyer(h);
    const asked = await googleAccount(h, "asked@gmail.com");
    await h.text(phone, signUpText(await googleCode(h, asked)), { chatId: CHAT });
    expect(h.messaging.bodies(phone).slice(-1)).toEqual([googleQuestionText("asked@gmail.com")]);
    const before = await accountRow(h, asked);
    h.clock.advanceMinutes(1);

    // A text with another account's live code, recovered late with a sending time that cannot be
    // read: history, which the runner answers with nothing and asks no gate about but the stop's.
    const other = await googleAccount(h, "other@gmail.com");
    const code = await googleCode(h, other);
    const sent = h.messaging.bodies(phone).length;
    vi.spyOn(console, "info").mockImplementation(() => {});
    const late = eventOf(await h.text(phone, signUpText(code), { chatId: CHAT, late: {} }));
    vi.restoreAllMocks();

    expect(await h.eventStatus(late)).toBe("done");
    expect(h.messaging.bodies(phone)).toHaveLength(sent);
    expect(await unusedSignUps(h, "other@gmail.com")).toBe(1);
    expect(await accountRow(h, other)).toMatchObject({
      customerId: null,
      askedCustomerId: null,
      askedEventId: null,
    });
    expect(await accountRow(h, asked)).toEqual(before);
    // The code is still not stored: the marker stands where it was written.
    const scope = await h.scopeFor(phone);
    expect((await latestIn(scope)).body).toBe(signUpText(SIGNUP_CODE_REMOVED));

    // The question the buyer was sent is still the one their YES answers.
    h.clock.advanceMinutes(1);
    await h.text(phone, "yes", { chatId: CHAT });
    expect((await accountRow(h, asked)).customerId).toBe(customerId);
    expect(h.messaging.bodies(phone).slice(-1)).toEqual([GOOGLE_CONNECTED_TEXT]);
    expect((await accountRow(h, other)).customerId).toBeNull();
  });

  it("from a number that has not texted before still makes a buyer, welcomed and asked", async () => {
    const h = wired();
    const accountId = await googleAccount(h, "late.first@gmail.com");
    const phone = newPhone();
    await h.text(phone, signUpText(await googleCode(h, accountId)), { chatId: CHAT, late: {} });

    const customerId = await customerOf(h, phone);
    expect(customerId).toBeDefined();
    expect(h.messaging.bodies(phone)).toEqual([
      WELCOME_TEXT,
      CONTACT_CARD_LINE,
      googleQuestionText("late.first@gmail.com"),
    ]);
    expect((await accountRow(h, accountId)).askedCustomerId).toBe(customerId);
  });
});

/** The question as a try of the code's event records it before a crash: approved, never sent. */
async function questionAsACrashedTryLeftIt(
  h: Harness,
  phone: string,
  codeEvent: string,
  email: string,
): Promise<void> {
  const scope = await h.scopeFor(phone);
  const message = await latestIn(scope);
  await systemRun(h.ambaron.db, (tx) =>
    h.ambaron.outbox.record(tx, {
      customerId: scope.customerId,
      kind: "message.send",
      idempotencyKey: googleQuestionKey(codeEvent),
      payload: {
        conversationId: message.conversationId,
        body: googleQuestionText(email),
        notice: true,
      },
      status: "approved",
      grant: allowMessageToCustomer("a test's question, as a crashed try left it"),
    }),
  );
}
