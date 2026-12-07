// Alerts by email (docs/alerts.md, "Alerts by email"): one function decides whether a customer's
// news goes by text, by email or nowhere; a customer of the website alone, with a proved address and
// no phone, has their search checked and its news judged by the alert run and sent as an email
// through the outbox, at any hour and with no conversation made; and the email's own stops and the
// day's cap hold it. The listings provider, the model and the mail provider are stand-ins, and the
// customers and cars are made up.

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelRequest, ModelResponse } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { channelDecider } from "../src/alerts/channel.js";
import { stopSearchMail } from "../src/alerts/mail-store.js";
import { ALERT_NOTE_BY_EMAIL, ALERT_NOTE_HEAD } from "../src/alerts/runner.js";
import type { Database } from "../src/db/client.js";
import { actions, conversations, events, listings, searches } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { RequestPace, SearchCheck } from "../src/searches/check.js";
import { mustWait, timerSettingsFrom } from "../src/timers/settings.js";
import { alertTextKey } from "../src/timers/unasked.js";
import { freshDatabase, type Harness, harness, toolOutputs } from "./helpers.js";
import { FakePace, fakeListings, PAST_OVERLAP_MINUTES } from "./search-helpers.js";
import { advanceTo } from "./timer-helpers.js";
import { activeSearch, webCustomer } from "./watch-mail-fixtures.js";

const POSTAL = "100 Example Street, Miami, FL 33101";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const isAlertRun = (request: ModelRequest) =>
  request.tools.some((tool) => tool.name === "send_alert");

/** The listing ids in the note of an alert run, as the model reads them. */
function noteIds(request: ModelRequest): string[] {
  const note = request.messages.find(
    (message) => message.role === "user" && message.content.startsWith(ALERT_NOTE_HEAD),
  );
  if (note?.role !== "user") {
    throw new Error("the alert run was given no note");
  }
  const marker = "within each kind of news:\n";
  const cars = JSON.parse(note.content.slice(note.content.indexOf(marker) + marker.length));
  return (cars as { listing_id: string }[]).map((car) => car.listing_id);
}

interface Setup {
  h: Harness;
  answer: { now: (request: ModelRequest, outputs: Record<string, unknown>[]) => ModelResponse };
}

/** A harness with email to customers on, the app's own answer on texting, and a scripted model. */
function setup(settings: Record<string, string> = {}): Setup {
  const answer: Setup["answer"] = { now: () => ({ toolCalls: [] }) };
  const h = harness(database, {
    mayTextFor: "wired",
    settings: { BUYER_MAIL: "stand-in", ALERT_MAIL_POSTAL_ADDRESS: POSTAL, ...settings },
    script: (request) =>
      isAlertRun(request) ? answer.now(request, toolOutputs(request)) : { toolCalls: [] },
  });
  // The stand-in lists its own made-up cars when it is made: none of them is new an hour past
  // the check's overlap, so each test adds the car it means.
  h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
  return { h, answer };
}

/** Sends the note's cars with these words, once. */
const sendCars =
  (message = "This one has the low miles you asked for.") =>
  (request: ModelRequest, outputs: Record<string, unknown>[]): ModelResponse =>
    outputs.length > 0
      ? { toolCalls: [] }
      : { toolCalls: [call("send_alert", { listing_ids: noteIds(request).slice(0, 3), message })] };

/** A check over the harness's pieces, asking the app's own channel. */
function check(h: Harness) {
  return new SearchCheck({
    db: h.ambaron.db,
    clock: h.clock,
    listings: h.ambaron.listings,
    settings: h.ambaron.config,
    ingest: (event) => h.ambaron.router.ingest(event),
    pace: new RequestPace(new FakePace()),
    channelOf: h.ambaron.channelOf,
  });
}

/** Makes the search due now and runs one pass of the check. */
async function checkNow(h: Harness, searchId: string) {
  h.clock.advanceMinutes(1);
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(searches).set({ nextCheckAt: h.clock.now() }).where(eq(searches.id, searchId)),
  );
  const pass = await check(h).run();
  await h.ambaron.inlineQueue?.drain();
  return pass;
}

/** A customer of the website alone, with a running search for a Honda CR-V near 33101. */
async function emailBuyer(h: Harness) {
  const { customerId, email } = await webCustomer(h.ambaron.db);
  const searchId = await activeSearch(h.ambaron.db, customerId, {
    makes: ["Honda"],
    models: ["CR-V"],
    createdAt: h.clock.now(),
  });
  return { customerId, email, searchId };
}

/** The next 23:30 in New York, inside the default quiet hours. */
function lateEvening(h: Harness): Date {
  const at = new Date(h.clock.now());
  at.setUTCHours(4, 30, 0, 0);
  if (at.getTime() <= h.clock.now().getTime()) {
    at.setUTCDate(at.getUTCDate() + 1);
  }
  return at;
}

const fakeMail = (h: Harness) => {
  const fake = h.ambaron.fakeBuyerMail;
  if (!fake) {
    throw new Error("the stand-in should be on");
  }
  return fake;
};

describe("the channel", () => {
  const decide = (phone: boolean, mayText: boolean, address: boolean | undefined) =>
    channelDecider({
      mayText: async () => mayText,
      hasPhone: async () => phone,
      ...(address === undefined ? {} : { hasAddress: async () => address }),
    })("someone");

  it("is text for a phone the plan lets Ambaron text, else email to a proved address, else none", async () => {
    expect(await decide(true, true, true)).toBe("text");
    expect(await decide(true, true, false)).toBe("text");
    expect(await decide(true, false, true)).toBe("mail");
    expect(await decide(false, true, true)).toBe("mail");
    expect(await decide(false, false, false)).toBe("none");
    expect(await decide(true, false, false)).toBe("none");
    // Email to customers switched off: nobody's alerts go by email.
    expect(await decide(false, false, undefined)).toBe("none");
  });

  it("is the app's answer: a customer of the website alone, on Free, is reached by email", async () => {
    const { h } = setup();
    const { customerId } = await emailBuyer(h);
    expect(await h.ambaron.channelOf(customerId)).toBe("mail");
  });
});

describe("an alert by email", () => {
  it("is judged by the alert run, recorded once as mail.send and sent, in quiet hours, with no conversation made", async () => {
    const { h, answer } = setup();
    const { customerId, email, searchId } = await emailBuyer(h);
    advanceTo(h, lateEvening(h));
    expect(mustWait(h.clock.now(), "America/New_York", timerSettingsFrom(h.ambaron.config))).toBe(
      true,
    );
    fakeListings(h).add({ make: "Honda", model: "CR-V" });
    answer.now = sendCars();

    expect(await checkNow(h, searchId)).toMatchObject({ found: 1 });

    // The run was told, in code's words, that the alert goes by email and there is no thread.
    const request = h.model.requests.find(isAlertRun);
    expect(
      request?.messages.some(
        (message) => message.role === "user" && message.content.includes(ALERT_NOTE_BY_EMAIL),
      ),
    ).toBe(true);
    const recorded = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(actions).where(eq(actions.customerId, customerId)),
    );
    expect(recorded).toHaveLength(1);
    const [action] = recorded;
    expect(action).toMatchObject({ kind: "mail.send", status: "sent" });
    const [found] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: events.id }).from(events).where(eq(events.type, "search.found")),
    );
    expect(action?.idempotencyKey).toBe(alertTextKey(found?.id ?? ""));
    expect(action?.payload).toMatchObject({
      kind: "alert",
      searchId,
      lead: "This one has the low miles you asked for.",
      unasked: true,
    });
    const sent = fakeMail(h).sent.at(-1);
    expect(sent?.to).toBe(email);
    expect(sent?.text).toContain("This one has the low miles you asked for.");
    // The car is shown now, and no conversation was made for a buyer who has none.
    const [car] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(listings).where(eq(listings.searchId, searchId)),
    );
    expect(car?.status).toBe("shown");
    const threads = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(conversations).where(eq(conversations.customerId, customerId)),
    );
    expect(threads).toHaveLength(0);
  });

  it("is not sent when the run sends nothing, and the car is not offered again", async () => {
    const { h, answer } = setup();
    const { customerId, searchId } = await emailBuyer(h);
    fakeListings(h).add({ make: "Honda", model: "CR-V" });
    answer.now = (_request, outputs) =>
      outputs.length > 0
        ? { toolCalls: [] }
        : { toolCalls: [call("send_nothing", { reason: "Not what the buyer wants." })] };
    await checkNow(h, searchId);
    expect(fakeMail(h).sent).toHaveLength(0);
    const recorded = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(actions).where(eq(actions.customerId, customerId)),
    );
    expect(recorded).toHaveLength(0);
    const [car] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(listings).where(eq(listings.searchId, searchId)),
    );
    expect(car?.status).toBe("passed");
  });

  it("holds the check while the search's emails are stopped, and asks the provider nothing", async () => {
    const { h, answer } = setup();
    const { customerId, searchId } = await emailBuyer(h);
    await stopSearchMail(h.ambaron.db, { customerId, searchId, now: h.clock.now() });
    fakeListings(h).add({ make: "Honda", model: "CR-V" });
    answer.now = sendCars();
    expect(await checkNow(h, searchId)).toMatchObject({ found: 0, held: 1 });
    expect(h.model.requests.filter(isAlertRun)).toHaveLength(0);
    expect(fakeMail(h).sent).toHaveLength(0);
  });

  it("holds the check once the day's unasked messages are spent, emails counted", async () => {
    const { h, answer } = setup({ UNASKED_TEXTS_PER_DAY: "1" });
    const { searchId } = await emailBuyer(h);
    fakeListings(h).add({ make: "Honda", model: "CR-V" });
    answer.now = sendCars();
    expect(await checkNow(h, searchId)).toMatchObject({ found: 1 });
    fakeListings(h).add({ make: "Honda", model: "CR-V" });
    expect(await checkNow(h, searchId)).toMatchObject({ found: 0, held: 1 });
    expect(fakeMail(h).sent).toHaveLength(1);
  });

  it("holds the check of a customer with neither a phone to text nor a proved address", async () => {
    const { h } = setup({ BUYER_MAIL: "off" });
    const { customerId, searchId } = await emailBuyer(h);
    expect(await h.ambaron.channelOf(customerId)).toBe("none");
    fakeListings(h).add({ make: "Honda", model: "CR-V" });
    expect(await checkNow(h, searchId)).toMatchObject({ found: 0, held: 1 });
  });
});
