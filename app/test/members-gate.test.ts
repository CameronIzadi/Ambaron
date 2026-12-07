// Texting is for members (docs/account.md, "Who may text"): a customer whose plan does not include
// texting is answered with one fixed line, at most once a day, and no model is asked; STOP, HELP
// and a number that is no customer's are answered as before. The answer to who may text is the
// harness's stand-in here (mayTextFor), as src/app.ts takes one from the plans.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { helpText } from "../src/account/help.js";
import {
  MEMBERS_LINE_EVERY_MS,
  MEMBERS_ONLY_TEXT_FIRST,
  membersOnlyText,
} from "../src/account/members-gate.js";
import { signUpText, storeSignUp } from "../src/account/signups.js";
import { WELCOME_TEXT } from "../src/account/welcome.js";
import { ALERTS_OFF_TEXT } from "../src/alerts/wording.js";
import type { Database } from "../src/db/client.js";
import { systemRun } from "../src/db/scope.js";
import { TURNED_AWAY_TEXT } from "../src/events/router.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const SITE = "https://ambaron.test";
const LINE = membersOnlyText(SITE);

/** The app as it is wired for real, with who may text decided by the test. */
function wired(mayText: (customerId: string) => Promise<boolean>, welcome = true): Harness {
  return harness(database, {
    script: replyOnce("Hi!"),
    signUpRequired: true,
    welcome,
    mayTextFor: mayText,
  });
}

/** A typed sign-up's code, texted from a new phone: the ordinary way a number becomes a customer. */
async function signedUp(h: Harness): Promise<{ phone: string; customerId: string }> {
  const code = await systemRun(h.ambaron.db, (tx) =>
    storeSignUp(tx, {
      email: "member.test@example.com",
      addressHash: undefined,
      now: h.clock.now(),
    }),
  );
  const phone = newPhone();
  await h.text(phone, signUpText(code));
  return { phone, customerId: (await h.scopeFor(phone)).customerId };
}

/** How many times a phone was sent the line, in either form. */
function linesTo(h: Harness, phone: string): number {
  return h.messaging
    .bodies(phone)
    .filter((body) => body === LINE || body === MEMBERS_ONLY_TEXT_FIRST).length;
}

describe("a customer who may not text", () => {
  it("is answered with the line at most once a day, and no model is asked", async () => {
    const mayText = vi.fn(async () => false);
    const h = wired(mayText);
    const { phone, customerId } = await signedUp(h);
    // A text of the code alone is answered with code's welcome, before this gate.
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT]);
    await h.text(phone, "is the CR-V still there?");
    expect(mayText).toHaveBeenCalledWith(customerId);
    // The line follows, with the address, since the welcome opened the chat.
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT, LINE]);
    h.clock.advanceMinutes(60);
    await h.text(phone, "hello?");
    expect(linesTo(h, phone)).toBe(1);
    expect(h.model.requests).toHaveLength(0);
    // A day on, one more.
    h.clock.advanceMinutes(MEMBERS_LINE_EVERY_MS / 60_000);
    await h.text(phone, "anyone there");
    expect(linesTo(h, phone)).toBe(2);
    expect(h.model.requests).toHaveLength(0);
  });

  it("is sent the line with no address when no text of ours is in the thread yet", async () => {
    const h = wired(async () => false, false);
    const { phone } = await signedUp(h);
    expect(h.messaging.bodies(phone)).toEqual([MEMBERS_ONLY_TEXT_FIRST]);
    expect(MEMBERS_ONLY_TEXT_FIRST).not.toMatch(/https?:|\.test|\.ai/);
  });

  it("still gets HELP's answer and STOP's confirmation, and no line in their place", async () => {
    const h = wired(async () => false);
    const { phone } = await signedUp(h);
    const before = linesTo(h, phone);
    h.clock.advanceMinutes(MEMBERS_LINE_EVERY_MS / 60_000 + 1);
    await h.text(phone, "HELP");
    expect(h.messaging.bodies(phone).at(-1)).toBe(helpText(SITE));
    await h.text(phone, "STOP");
    expect(h.messaging.bodies(phone).at(-1)).toBe(ALERTS_OFF_TEXT);
    expect(linesTo(h, phone)).toBe(before);
    expect(h.model.requests).toHaveLength(0);
  });
});

describe("a customer who may text", () => {
  it("goes on to the model, with no line", async () => {
    const h = wired(async () => true);
    const { phone } = await signedUp(h);
    await h.text(phone, "a 2021 RAV4 under 25k");
    expect(linesTo(h, phone)).toBe(0);
    expect(h.model.requests.length).toBeGreaterThan(0);
  });
});

describe("a number that is no customer's", () => {
  it("is turned away as before, and never sent the line", async () => {
    const mayText = vi.fn(async () => false);
    const h = wired(mayText);
    const phone = newPhone();
    await h.text(phone, "hi");
    expect(h.messaging.bodies(phone)).toEqual([TURNED_AWAY_TEXT]);
    expect(mayText).not.toHaveBeenCalled();
  });
});
