// The phone's YES for an account that has a customer of its own (docs/account.md, "The phone's
// YES"): every account made since drizzle/0062 has one from its first sign-in. A phone's code text
// ties nothing; only a whole-message YES to the question, while it is live, joins the number to the
// account. An account whose customer holds nothing yet is moved to the number's customer; one that
// holds something takes the number's customer in, when that customer is only the code's text so
// far; and when both hold something, the number is refused. Nothing of a number that said NO, or
// never answered, is ever on the account's customer. The accounts are made by the account's own
// service, by a mailed code's proof, as the website makes them.

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tablesHolding } from "../src/account/account-customer.js";
import {
  GOOGLE_ALREADY_TEXT,
  GOOGLE_CONNECTED_TEXT,
  googleQuestionText,
  PHONE_TAKEN_TEXT,
} from "../src/account/google-connect.js";
import { GOOGLE_QUESTION_LIFE_MS } from "../src/account/google-store.js";
import { signUpText, storeSignUp } from "../src/account/signups.js";
import { WELCOME_TEXT } from "../src/account/welcome.js";
import type { Database } from "../src/db/client.js";
import { householdCars } from "../src/db/schema/vehicles.js";
import {
  conversations,
  customerCards,
  customerIdentities,
  customers,
  messages,
  webAccounts,
} from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { SIGNUP_CODE_REMOVED } from "../src/events/router.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** The app as it is wired for real: sign-up required and the welcome gate. */
function wired(): Harness {
  return harness(database, { script: replyOnce("Hi!"), signUpRequired: true, welcome: true });
}

let ids = 0;

interface Made {
  accountId: string;
  customerId: string;
  sessionId: string;
  email: string;
  secret: string;
}

/** An account made by a mailed code's proof, signed in: its own customer, and no phone. */
async function madeAccount(h: Harness, local: string): Promise<Made> {
  ids += 1;
  const email = `${local}.${ids}@example.com`;
  const answer = await h.ambaron.account.emailSignIn(email);
  if (answer.kind !== "session") {
    throw new Error("expected a session");
  }
  const visitor = await h.ambaron.account.visitor(answer.secret);
  if (!visitor?.accountId) {
    throw new Error("expected an account");
  }
  return {
    accountId: visitor.accountId,
    customerId: visitor.session.customerId,
    sessionId: visitor.session.id,
    email,
    secret: answer.secret,
  };
}

/** The code "One step left" shows the account's browser. */
async function stepCode(h: Harness, made: Made): Promise<string> {
  const step = await h.ambaron.account.phoneStep(made.customerId, made.sessionId);
  if (!step || !("code" in step)) {
    throw new Error("expected a code");
  }
  return step.code;
}

/** Gives a customer a car, so that it holds something of its own. */
async function keepsACar(h: Harness, customerId: string): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(householdCars)
      .values({ customerId, modelYear: 2021, make: "Honda", model: "CR-V", entered: "typed" }),
  );
}

/** A buyer who signed up by a typed address and has texted once, with a car of their own. */
async function establishedBuyer(h: Harness): Promise<{ phone: string; customerId: string }> {
  ids += 1;
  const code = await systemRun(h.ambaron.db, (tx) =>
    storeSignUp(tx, {
      email: `typed.${ids}@example.com`,
      addressHash: undefined,
      now: h.clock.now(),
    }),
  );
  const phone = newPhone();
  await h.text(phone, signUpText(code));
  const customerId = (await h.scopeFor(phone)).customerId;
  await keepsACar(h, customerId);
  return { phone, customerId };
}

async function accountRow(h: Harness, id: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(webAccounts).where(eq(webAccounts.id, id)),
  );
  if (!row) {
    throw new Error("no such account");
  }
  return row;
}

async function exists(h: Harness, customerId: string): Promise<boolean> {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx.select({ id: customers.id }).from(customers).where(eq(customers.id, customerId)),
  );
  return rows.length === 1;
}

/** The customer a phone is an identity of. */
async function ownerOf(h: Harness, phone: string): Promise<string | undefined> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ customerId: customerIdentities.customerId })
      .from(customerIdentities)
      .where(and(eq(customerIdentities.kind, "phone"), eq(customerIdentities.value, phone))),
  );
  return row?.customerId;
}

/** The tables that hold a row for a customer, as the fold reads them. */
async function holding(h: Harness, customerId: string): Promise<string[]> {
  return [...(await systemRun(h.ambaron.db, (tx) => tablesHolding(tx, customerId)))].sort();
}

/** Nothing of any number is on the account's customer: no phone, no thread, no message. */
async function expectNothingOfANumber(h: Harness, customerId: string): Promise<void> {
  const rows = await systemRun(h.ambaron.db, async (tx) => ({
    identities: await tx
      .select()
      .from(customerIdentities)
      .where(eq(customerIdentities.customerId, customerId)),
    threads: await tx.select().from(conversations).where(eq(conversations.customerId, customerId)),
    texts: await tx.select().from(messages).where(eq(messages.customerId, customerId)),
  }));
  expect(rows).toEqual({ identities: [], threads: [], texts: [] });
}

describe("the phone's YES for an account with a customer of its own", () => {
  it("moves an account whose customer holds nothing yet to the number's customer, and removes it", async () => {
    const h = wired();
    const made = await madeAccount(h, "bare");
    const phone = newPhone();
    await h.text(phone, signUpText(await stepCode(h, made)));
    const number = await ownerOf(h, phone);
    expect(number).toBeDefined();
    expect(number).not.toBe(made.customerId);
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT, googleQuestionText(made.email)]);
    // The code's text tied nothing.
    expect(await accountRow(h, made.accountId)).toMatchObject({
      customerId: made.customerId,
      connectedAt: null,
    });
    h.clock.advanceMinutes(1);
    await h.text(phone, "YES");
    expect(h.messaging.bodies(phone).at(-1)).toBe(GOOGLE_CONNECTED_TEXT);
    expect(await accountRow(h, made.accountId)).toMatchObject({
      customerId: number,
      connectedAt: h.clock.now(),
    });
    expect(await exists(h, made.customerId)).toBe(false);
    // The browser that showed the code is still signed in, now as the number's buyer.
    expect((await h.ambaron.account.session(made.secret))?.customerId).toBe(number);
    expect(h.model.requests).toHaveLength(0);
  });

  it("takes a new number's customer into an account that keeps a car, thread and all", async () => {
    const h = wired();
    const made = await madeAccount(h, "keeper");
    await keepsACar(h, made.customerId);
    const phone = newPhone();
    await h.text(phone, signUpText(await stepCode(h, made)));
    const number = String(await ownerOf(h, phone));
    // Until the YES, the number's customer is its own, and nothing of it is on the account's.
    await expectNothingOfANumber(h, made.customerId);
    h.clock.advanceMinutes(1);
    await h.text(phone, "yes");
    expect(h.messaging.bodies(phone)).toEqual([
      WELCOME_TEXT,
      googleQuestionText(made.email),
      GOOGLE_CONNECTED_TEXT,
    ]);
    // The account keeps its customer, which now has the phone; the number's customer is gone.
    expect(await accountRow(h, made.accountId)).toMatchObject({
      customerId: made.customerId,
      connectedAt: h.clock.now(),
    });
    expect(await ownerOf(h, phone)).toBe(made.customerId);
    expect(await exists(h, number)).toBe(false);
    expect(await holding(h, number)).toEqual([]);
    // The thread moved with it: the code's text, the welcome, the question, the YES, the answer.
    const texts = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(messages).where(eq(messages.customerId, made.customerId)),
    );
    expect(texts.map((row) => row.body).sort()).toEqual(
      [
        // The code itself is not kept in the stored text.
        signUpText(SIGNUP_CODE_REMOVED),
        WELCOME_TEXT,
        googleQuestionText(made.email),
        "yes",
        GOOGLE_CONNECTED_TEXT,
      ].sort(),
    );
    const threads = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(conversations).where(eq(conversations.customerId, made.customerId)),
    );
    expect(threads).toHaveLength(1);
    expect(new Set(texts.map((row) => row.conversationId))).toEqual(new Set([threads[0]?.id]));
    // The car stays, and the card keeps the account's address.
    expect(await holding(h, made.customerId)).toContain("household_cars");
    const [card] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(customerCards).where(eq(customerCards.customerId, made.customerId)),
    );
    expect(card?.data).toMatchObject({ email: made.email });
    // The next text is the account's buyer's, in the same thread.
    expect((await h.scopeFor(phone)).customerId).toBe(made.customerId);
    expect((await h.ambaron.account.session(made.secret))?.customerId).toBe(made.customerId);
  });

  it("keeps nothing of a number that answers NO", async () => {
    const h = wired();
    const made = await madeAccount(h, "says.no");
    await keepsACar(h, made.customerId);
    const phone = newPhone();
    await h.text(phone, signUpText(await stepCode(h, made)));
    const number = await ownerOf(h, phone);
    h.clock.advanceMinutes(1);
    await h.text(phone, "NO");
    expect(h.messaging.bodies(phone)).not.toContain(GOOGLE_CONNECTED_TEXT);
    expect(await accountRow(h, made.accountId)).toMatchObject({
      customerId: made.customerId,
      connectedAt: null,
    });
    await expectNothingOfANumber(h, made.customerId);
    expect(await ownerOf(h, phone)).toBe(number);
    expect(await holding(h, made.customerId)).toEqual([
      "customer_cards",
      "google_accounts",
      "household_cars",
    ]);
  });

  it("ties nothing once the question has run out", async () => {
    const h = wired();
    const made = await madeAccount(h, "too.late");
    await keepsACar(h, made.customerId);
    const phone = newPhone();
    await h.text(phone, signUpText(await stepCode(h, made)));
    const number = await ownerOf(h, phone);
    h.clock.advanceMinutes(GOOGLE_QUESTION_LIFE_MS / 60_000 + 1);
    await h.text(phone, "YES");
    expect(h.messaging.bodies(phone)).not.toContain(GOOGLE_CONNECTED_TEXT);
    expect(await accountRow(h, made.accountId)).toMatchObject({
      customerId: made.customerId,
      connectedAt: null,
    });
    await expectNothingOfANumber(h, made.customerId);
    expect(await ownerOf(h, phone)).toBe(number);
  });

  it("asks for the newest of two accounts' codes from one phone, and ties only that one", async () => {
    const h = wired();
    const first = await madeAccount(h, "first.of.two");
    const second = await madeAccount(h, "second.of.two");
    await keepsACar(h, first.customerId);
    await keepsACar(h, second.customerId);
    const phone = newPhone();
    await h.text(phone, signUpText(await stepCode(h, first)));
    h.clock.advanceMinutes(1);
    await h.text(phone, signUpText(await stepCode(h, second)));
    expect(h.messaging.bodies(phone)).toEqual([
      WELCOME_TEXT,
      googleQuestionText(first.email),
      googleQuestionText(second.email),
    ]);
    h.clock.advanceMinutes(1);
    await h.text(phone, "YES");
    expect(h.messaging.bodies(phone).at(-1)).toBe(GOOGLE_CONNECTED_TEXT);
    expect(await ownerOf(h, phone)).toBe(second.customerId);
    expect(await accountRow(h, second.accountId)).toMatchObject({
      customerId: second.customerId,
      connectedAt: h.clock.now(),
    });
    expect(await accountRow(h, first.accountId)).toMatchObject({
      customerId: first.customerId,
      connectedAt: null,
      askedCustomerId: null,
    });
    await expectNothingOfANumber(h, first.customerId);
    // A third account's code from the same phone now finds a number that has a sign-in.
    const third = await madeAccount(h, "third");
    h.clock.advanceMinutes(1);
    await h.text(phone, signUpText(await stepCode(h, third)));
    expect(h.messaging.bodies(phone).at(-1)).toBe(GOOGLE_ALREADY_TEXT);
    await expectNothingOfANumber(h, third.customerId);
  });

  it("refuses a phone already on another buyer's account when both keep something, and moves nothing", async () => {
    const h = wired();
    const buyer = await establishedBuyer(h);
    const made = await madeAccount(h, "both.keep");
    await keepsACar(h, made.customerId);
    const before = await holding(h, buyer.customerId);
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, signUpText(await stepCode(h, made)));
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(PHONE_TAKEN_TEXT);
    expect(h.messaging.bodies(buyer.phone)).not.toContain(googleQuestionText(made.email));
    expect(await accountRow(h, made.accountId)).toMatchObject({
      customerId: made.customerId,
      connectedAt: null,
      askedCustomerId: null,
    });
    // A YES now ties nothing either.
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "YES");
    expect(h.messaging.bodies(buyer.phone)).not.toContain(GOOGLE_CONNECTED_TEXT);
    await expectNothingOfANumber(h, made.customerId);
    expect(await ownerOf(h, buyer.phone)).toBe(buyer.customerId);
    expect(await holding(h, buyer.customerId)).toEqual(expect.arrayContaining(before));
  });

  it("ties an established buyer's phone to an account that holds nothing yet", async () => {
    const h = wired();
    const buyer = await establishedBuyer(h);
    const made = await madeAccount(h, "joins.buyer");
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, signUpText(await stepCode(h, made)));
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(googleQuestionText(made.email));
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "YES");
    expect(h.messaging.bodies(buyer.phone).at(-1)).toBe(GOOGLE_CONNECTED_TEXT);
    expect(await accountRow(h, made.accountId)).toMatchObject({
      customerId: buyer.customerId,
      connectedAt: h.clock.now(),
    });
    expect(await exists(h, made.customerId)).toBe(false);
    expect((await h.ambaron.account.session(made.secret))?.customerId).toBe(buyer.customerId);
  });
});
