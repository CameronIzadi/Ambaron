// The monthly allowance of texts and the meter behind it (docs/billing.md, rules 3 and 4).

import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { LINKS_PER_HOUR } from "../src/account/service.js";
import type { MessageGate } from "../src/agent/gates.js";
import type { ModelRequest, ModelResponse } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { ALERT_NOTE_HEAD } from "../src/alerts/runner.js";
import {
  allowanceGate,
  registerPlanCommands,
  WholeMessageCommands,
  wholeMessage,
} from "../src/billing/allowance.js";
import { entitlementsFor } from "../src/billing/entitlements.js";
import { monthStartOnClock, textsRunSince } from "../src/billing/meter.js";
import type { FakePayments } from "../src/billing/payments.js";
import type { PlanLinks } from "../src/billing/types.js";
import {
  MANAGE_PLAN_LIMIT_TEXT,
  MANAGE_PLAN_TEXT,
  NO_PLAN_TO_MANAGE_TEXT,
  PAST_GRACE_FREE,
  PAST_GRACE_LINES,
  PAST_GRACE_PAID,
  PAST_GRACE_STOP,
} from "../src/billing/wording.js";
import type { Database } from "../src/db/client.js";
import {
  customers,
  events,
  messages,
  type Plan,
  runSteps,
  runs,
  searches,
  signinLinks,
} from "../src/db/schema.js";
import { ClaimLost, customerScope, systemRun } from "../src/db/scope.js";
import {
  NO_SEARCH_TO_END,
  NO_SEARCH_TO_PAUSE,
  NO_SEARCH_TO_RESUME,
} from "../src/searches/wording.js";
import { secretPlaceholder } from "../src/secrets/vault.js";
import {
  everythingTheModelSaw,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  replyOnce,
  toolOutputs,
} from "./helpers.js";
import {
  carsOf,
  checkFor,
  fakeListings,
  PAST_OVERLAP_MINUTES,
  runningSearch,
} from "./search-helpers.js";

/** Whether a request is an alert run's: it is offered the alert tools. */
const isAlertRun = (request: ModelRequest) =>
  request.tools.some((tool) => tool.name === "send_alert");

/** The alerts model: sends the first car of code's note with fixed words, once. */
function alertOnce(request: ModelRequest): ModelResponse {
  if (toolOutputs(request).length > 0) {
    return { toolCalls: [] };
  }
  const note = request.messages.find(
    (message) => message.role === "user" && message.content.startsWith(ALERT_NOTE_HEAD),
  );
  if (note?.role !== "user") {
    throw new Error("the alert run was given no note");
  }
  const marker = "within each kind of news:\n";
  const cars = JSON.parse(note.content.slice(note.content.indexOf(marker) + marker.length)) as {
    listing_id: string;
  }[];
  return {
    toolCalls: [
      call("send_alert", {
        listing_ids: cars.slice(0, 1).map((car) => car.listing_id),
        message: "This one fits what you asked for.",
      }),
    ],
  };
}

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

const SIGNIN_LINK = secretPlaceholder("signin_link");

/** The tokens of the sign-in links texted to one number, oldest first. */
function linkTokens(h: Harness, phone: string): string[] {
  return h.messaging
    .bodies(phone)
    .flatMap((body) => [
      ...body.matchAll(/https:\/\/ambaron\.test\/sign-in-link\/([A-Za-z0-9_-]+)/g),
    ])
    .map((match) => String(match[1]));
}

/** The account page's text as the buyer receives it, with the latest sign-in link in it. */
function withSignInLink(h: Harness, phone: string): string {
  const token = linkTokens(h, phone).at(-1);
  if (!token) {
    throw new Error("no sign-in link was texted");
  }
  return MANAGE_PLAN_TEXT.replace(SIGNIN_LINK, `https://ambaron.test/sign-in-link/${token}`);
}

/** How many sign-in links are stored for the buyer, as the owner sees them. */
async function linksMadeFor(h: Harness, phone: string): Promise<number> {
  const { customerId } = await h.scopeFor(phone);
  return systemRun(h.ambaron.db, (tx) =>
    tx.$count(signinLinks, eq(signinLinks.customerId, customerId)),
  );
}
/** Three texts a month and two of grace, so that a test does not need a hundred and seventy texts. */
const SMALL = { TEXTS_PER_MONTH_PAID: "3", TEXTS_GRACE_PAID: "2" };
const DAY_MINUTES = 24 * 60;

function fake(h: Harness): FakePayments {
  if (!h.ambaron.fakePayments) {
    throw new Error("the harness should have the stand-in payment provider");
  }
  return h.ambaron.fakePayments;
}

/** Texts from one buyer, one after another, the first of which makes them a customer. */
async function texts(h: Harness, phone: string, bodies: string[]): Promise<void> {
  for (const body of bodies) {
    const result = await h.text(phone, body);
    if (result.status !== "accepted") {
      throw new Error(`a text was not accepted: ${result.status}`);
    }
  }
}

const numbered = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, at) => `text ${from + at}`);

/** Stores a paid plan for the buyer, as a verified delivery from the provider would. */
async function setPaid(h: Harness, phone: string, plan: Plan = "owner_small"): Promise<void> {
  const { customerId } = await h.scopeFor(phone);
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(customers).set({ plan }).where(eq(customers.id, customerId)),
  );
}

async function runCount(h: Harness, phone: string): Promise<number> {
  const scope = await h.scopeFor(phone);
  return (await scope.run((tx) => tx.select({ id: runs.id }).from(runs))).length;
}

describe("the allowance, as the contract sets it", () => {
  it("gives every buyer who texts the same allowance and grace, the paid plan's, by default", () => {
    const h = harness(database, { script: replyOnce("ok") });
    const free = entitlementsFor("free", h.ambaron.config);
    const paid = entitlementsFor("owner_small", h.ambaron.config);
    expect([free.textsPerMonth, free.textsGrace]).toEqual([150, 20]);
    expect([paid.textsPerMonth, paid.textsGrace]).toEqual([150, 20]);
  });

  it("answers the text that reaches the allowance and every text of the grace with nothing added, and makes no checkout", async () => {
    const h = harness(database, { script: replyOnce("ok"), settings: SMALL });
    const phone = newPhone();
    await texts(h, phone, numbered(1, 5));
    expect(h.messaging.bodies(phone)).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    expect(fake(h).checkouts).toEqual([]);
  });
});

describe("the allowance, its grace and past it", () => {
  it("answers inside the grace, then starts no model run and sends the fixed line once in 24 hours", async () => {
    const h = harness(database, { script: replyOnce("ok"), settings: SMALL });
    const phone = newPhone();
    await texts(h, phone, numbered(1, 5));
    expect(h.messaging.bodies(phone)).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    const asked = h.model.requests.length;
    const ran = await runCount(h, phone);

    await texts(h, phone, ["text 6"]);
    expect(h.model.requests).toHaveLength(asked);
    expect(await runCount(h, phone)).toBe(ran);
    expect(h.messaging.bodies(phone).slice(5)).toEqual([PAST_GRACE_FREE]);

    // Inside the 24 hours: nothing at all, and still no model run.
    h.clock.advanceMinutes(DAY_MINUTES - 1);
    await texts(h, phone, ["text 7", "text 8"]);
    expect(h.messaging.bodies(phone)).toHaveLength(6);
    h.clock.advanceMinutes(2);
    await texts(h, phone, ["text 9"]);
    expect(h.messaging.bodies(phone).slice(6)).toEqual([PAST_GRACE_FREE]);
    expect(h.model.requests).toHaveLength(asked);
    expect(await runCount(h, phone)).toBe(ran);

    // Every one of those texts was stored and its event finished.
    const scope = await h.scopeFor(phone);
    const inbound = await scope.run((tx) =>
      tx.select({ body: messages.body }).from(messages).where(eq(messages.direction, "in")),
    );
    expect(inbound).toHaveLength(9);
    const states = await scope.run((tx) => tx.select({ status: events.status }).from(events));
    expect(states.every((row) => row.status === "done")).toBe(true);
  });

  it("does not count a past-the-grace line that surely never arrived, and does count one that may have", async () => {
    const h = harness(database, { script: replyOnce("ok"), settings: SMALL });
    const refused = newPhone();
    await texts(h, refused, numbered(1, 5));
    const sent = h.messaging.bodies(refused).length;
    h.messaging.mode = "refuse";
    await texts(h, refused, ["text 6"]);
    h.messaging.mode = "ok";
    expect(h.messaging.bodies(refused)).toHaveLength(sent);
    // Inside the 24 hours, and the line is sent: the one before it never reached the buyer.
    await texts(h, refused, ["text 7"]);
    expect(h.messaging.bodies(refused).slice(sent)).toEqual([PAST_GRACE_FREE]);
    await texts(h, refused, ["text 8"]);
    expect(h.messaging.bodies(refused)).toHaveLength(sent + 1);

    const unknown = newPhone();
    await texts(h, unknown, numbered(1, 5));
    const before = h.messaging.bodies(unknown).length;
    h.messaging.mode = "unknown";
    await texts(h, unknown, ["text 6"]);
    h.messaging.mode = "ok";
    await texts(h, unknown, ["text 7"]);
    // It may have arrived, so nothing more inside the 24 hours.
    expect(h.messaging.bodies(unknown)).toHaveLength(before);
  });

  it("texts no link to a checkout and asks the provider for none, at the allowance or past it", async () => {
    const h = harness(database, { script: replyOnce("ok"), settings: SMALL });
    const phone = newPhone();
    await texts(h, phone, numbered(1, 6));
    const host = fake(h).host;
    expect(fake(h).checkouts).toEqual([]);
    expect(h.messaging.bodies(phone).filter((body) => body.includes(host))).toEqual([]);
    const scope = await h.scopeFor(phone);
    const stored = await scope.run((tx) =>
      tx.select({ body: messages.body }).from(messages).where(eq(messages.direction, "out")),
    );
    expect(stored.map((row) => row.body)).toContain(PAST_GRACE_FREE);
    expect(JSON.stringify(stored)).not.toContain(host);
    expect(JSON.stringify(stored)).not.toContain(secretPlaceholder("plan_link"));
    expect(everythingTheModelSaw(h.model)).not.toContain("cs_test_");
  });

  it("counts a text the gate answered alone, an alert and a fixed text as nothing, and a real alert still reaches a buyer past the grace", async () => {
    // The check looks across customers, so this test has a database of its own.
    const own = await freshDatabase();
    try {
      const talk = replyOnce("ok") as (request: ModelRequest, turn: number) => ModelResponse;
      const h = harness(own, {
        settings: SMALL,
        script: (request, turn) => (isAlertRun(request) ? alertOnce(request) : talk(request, turn)),
      });
      const phone = newPhone();
      await texts(h, phone, numbered(1, 7));
      const scope = await h.scopeFor(phone);
      const since = monthStartOnClock(h.clock.now(), "America/New_York");
      expect(await scope.run((tx) => textsRunSince(tx, { since }))).toBe(5);
      // Past the grace: the buyer's last text got nothing at all.
      const sent = h.messaging.bodies(phone).length;
      expect(h.messaging.bodies(phone).at(-1)).toBe(PAST_GRACE_FREE);

      // The stand-in lists its made-up cars when it is made; an hour past the check's overlap,
      // none is new to a search made now, so the car added next is the one the check finds.
      h.clock.advanceMinutes(PAST_OVERLAP_MINUTES);
      const searchId = await runningSearch(h, scope);
      const car = fakeListings(h).add({ make: "Honda", model: "CR-V" });
      h.clock.advanceMinutes(1);
      await systemRun(h.ambaron.db, (tx) =>
        tx.update(searches).set({ nextCheckAt: h.clock.now() }).where(eq(searches.id, searchId)),
      );
      expect(await checkFor(h).run()).toMatchObject({ found: 1 });

      // The real alert runner ran a model at the alert level and its text went out.
      expect(h.model.requests.filter(isAlertRun)).toHaveLength(1);
      expect(h.messaging.bodies(phone)).toHaveLength(sent + 1);
      expect(h.messaging.bodies(phone).at(-1)).toMatch(/\n\nThis one fits what you asked for\.$/);
      const [row] = await carsOf(h, searchId);
      expect(row).toMatchObject({ vin: car.vin, status: "shown" });
      const kinds = await scope.run((tx) => tx.select({ trust: runs.trust }).from(runs));
      expect(kinds.filter((entry) => entry.trust === "alert")).toHaveLength(1);
      // And the meter did not count it.
      expect(await scope.run((tx) => textsRunSince(tx, { since }))).toBe(5);
    } finally {
      await own.close();
    }
  });

  it("takes plus and upgrade past the grace as any other text: no offer, and nothing more inside the 24 hours", async () => {
    const h = harness(database, { script: replyOnce("ok"), settings: SMALL });
    const phone = newPhone();
    await texts(h, phone, numbered(1, 5));
    const asked = h.model.requests.length;
    await texts(h, phone, ["  PLUS "]);
    expect(h.messaging.bodies(phone).slice(5)).toEqual([PAST_GRACE_FREE]);
    await texts(h, phone, ["Upgrade", "plus"]);
    expect(h.messaging.bodies(phone)).toHaveLength(6);
    expect(h.model.requests).toHaveLength(asked);
    expect(fake(h).checkouts).toEqual([]);
  });

  it("runs a command registered by another slice past the grace, and only for the whole message", async () => {
    const h = harness(database, { script: replyOnce("ok"), settings: SMALL });
    // The searches slice registers "pause", "resume" and "end my search" (src/searches/commands.ts),
    // and the account's deletion "delete my data" and "delete my account"
    // (src/account/delete-command.ts). No word sells a plan.
    expect(h.ambaron.commands.words()).toEqual([
      "billing",
      "cancel my plan",
      "cancel my subscription",
      "cancel plan",
      "delete my account",
      "delete my data",
      "end my search",
      "manage my plan",
      "manage plan",
      "pause",
      "resume",
    ]);
    expect(() => h.ambaron.commands.register(" Pause", async () => "done")).toThrow(
      'the command "pause" is registered already',
    );
    const phone = newPhone();
    // Inside the allowance a command's words are the model's to answer.
    await texts(h, phone, ["pause", "text 2", "text 3", "text 4", "text 5"]);
    const asked = h.model.requests.length;
    const sent = h.messaging.bodies(phone).length;
    expect(h.messaging.bodies(phone)).not.toContain(NO_SEARCH_TO_PAUSE);

    await texts(h, phone, ["pause please, and also find me a truck"]);
    expect(h.messaging.bodies(phone).slice(sent)).toEqual([PAST_GRACE_FREE]);
    await texts(h, phone, ["Pause", "end my search ", "RESUME"]);
    // Each command answered in its own fixed words, and the past-the-grace line is not sent again.
    expect(h.messaging.bodies(phone).slice(sent + 1)).toEqual([
      NO_SEARCH_TO_PAUSE,
      NO_SEARCH_TO_END,
      NO_SEARCH_TO_RESUME,
    ]);
    expect(h.model.requests).toHaveLength(asked);
  });

  it("gives a buyer on each paid plan the allowance and grace too, with the line that names manage plan", async () => {
    for (const plan of ["owner_small", "owner_household", "fleet"] as const) {
      const h = harness(database, {
        script: replyOnce("ok"),
        settings: { TEXTS_PER_MONTH_PAID: "2", TEXTS_GRACE_PAID: "1" },
      });
      const phone = newPhone();
      await texts(h, phone, ["hello"]);
      await setPaid(h, phone, plan);
      await texts(h, phone, ["text 2", "text 3"]);
      expect(h.messaging.bodies(phone), plan).toEqual(["ok", "ok", "ok"]);
      const asked = h.model.requests.length;
      await texts(h, phone, ["plus", "text 5"]);
      expect(h.messaging.bodies(phone).slice(3), plan).toEqual([PAST_GRACE_PAID]);
      expect(h.model.requests).toHaveLength(asked);
      expect(fake(h).checkouts).toEqual([]);
    }
  });

  it("turns the month on the buyer's own clock", async () => {
    const h = harness(database, {
      script: replyOnce("ok"),
      settings: { TEXTS_PER_MONTH_PAID: "2", TEXTS_GRACE_PAID: "0" },
    });
    // From 13 November 15:00 to 30 November 10:00, UTC: 23:00 that day in Auckland.
    h.clock.advanceMinutes(16 * DAY_MINUTES + 19 * 60);
    const newYork = newPhone();
    const auckland = newPhone();
    await texts(h, newYork, ["hello"]);
    await texts(h, auckland, ["hello"]);
    const { customerId } = await h.scopeFor(auckland);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ timezone: "Pacific/Auckland" })
        .where(eq(customers.id, customerId)),
    );
    await texts(h, newYork, ["text 2"]);
    await texts(h, auckland, ["text 2"]);
    // 11:30 UTC: 1 December 00:30 in Auckland, still 30 November in New York.
    h.clock.advanceMinutes(90);
    await texts(h, newYork, ["text 3"]);
    await texts(h, auckland, ["text 3"]);
    expect(h.messaging.bodies(newYork).at(-1)).toBe(PAST_GRACE_FREE);
    expect(h.messaging.bodies(auckland).at(-1)).toBe("ok");
    expect(h.messaging.bodies(auckland).filter((body) => body === "ok")).toHaveLength(3);
  });

  it("sends each fixed text once when the gate is asked again for the same event", async () => {
    let h: Harness | undefined;
    const twice: MessageGate = {
      name: "allowance, asked twice",
      async check(input) {
        if (!h) {
          throw new Error("no app yet");
        }
        const gate = allowanceGate({
          outbox: h.ambaron.outbox,
          clock: h.clock,
          config: h.ambaron.config,
          plans: h.ambaron.plans,
          commands: h.ambaron.commands,
        });
        await gate.check(input);
        return gate.check(input);
      },
    };
    h = harness(database, { script: replyOnce("ok"), settings: SMALL, gates: [twice] });
    const phone = newPhone();
    await texts(h, phone, numbered(1, 6));
    expect(h.messaging.bodies(phone)).toEqual(["ok", "ok", "ok", "ok", "ok", PAST_GRACE_FREE]);
    expect(fake(h).checkouts).toEqual([]);
  });

  it("treats a buyer whose payment Stripe is retrying as on the plan: the paid line past the grace", async () => {
    const h = harness(database, {
      script: replyOnce("ok"),
      settings: { TEXTS_PER_MONTH_PAID: "2", TEXTS_GRACE_PAID: "1" },
    });
    const phone = newPhone();
    await texts(h, phone, ["hello"]);
    const { customerId } = await h.scopeFor(phone);
    const cus = await h.ambaron.billing.providerCustomerFor(customerId);
    fake(h).present.set(cus, {
      plan: "owner_small",
      providerSubscriptionId: "sub_retry1",
      status: "active",
    });
    expect(await h.ambaron.billing.refresh(customerId)).toBe(true);
    fake(h).present.set(cus, {
      plan: "owner_small",
      providerSubscriptionId: "sub_retry1",
      status: "past_due",
    });
    expect(await h.ambaron.billing.refresh(customerId)).toBe(true);
    const sent = h.messaging.bodies(phone).length;

    await texts(h, phone, ["text 2", "text 3"]);
    expect(h.messaging.bodies(phone).slice(sent)).toEqual(["ok", "ok"]);
    // Past the grace: the paid plan's own line, which names "manage plan".
    await texts(h, phone, ["text 4"]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(PAST_GRACE_PAID);
    for (const body of h.messaging.bodies(phone)) {
      expect(body).not.toContain(fake(h).host);
    }
    expect(fake(h).checkouts).toEqual([]);
  });

  it("gives a buyer whose subscription Stripe stopped retrying the free line, and manage plan still reaches the page", async () => {
    const h = harness(database, { script: replyOnce("ok"), settings: SMALL });
    const phone = newPhone();
    await texts(h, phone, ["text 1", "text 2"]);
    const { customerId } = await h.scopeFor(phone);
    const cus = await h.ambaron.billing.providerCustomerFor(customerId);
    fake(h).present.set(cus, {
      plan: "free",
      providerSubscriptionId: "sub_due1",
      status: "unpaid",
    });
    expect(await h.ambaron.billing.refresh(customerId)).toBe(true);

    await texts(h, phone, ["text 3", "text 4", "text 5"]);
    expect(h.messaging.bodies(phone)).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    // Past the grace: the line that offers nothing.
    await texts(h, phone, ["text 6"]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(PAST_GRACE_FREE);
    expect(fake(h).checkouts).toEqual([]);

    // "manage plan" still texts the page that changes the card or cancels.
    await texts(h, phone, ["manage plan"]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(withSignInLink(h, phone));
    expect(fake(h).checkouts).toEqual([]);
  });

  it("lets a buyer whose subscription is unpaid, and so no member, reach the page past the members gate", async () => {
    // Who may text as the app wires it: an unpaid subscription is stored as Free, which is no member.
    const h = harness(database, { script: replyOnce("ok"), mayTextFor: "wired" });
    const phone = newPhone();
    await texts(h, phone, ["text 1"]);
    const { customerId } = await h.scopeFor(phone);
    const cus = await h.ambaron.billing.providerCustomerFor(customerId);
    fake(h).present.set(cus, {
      plan: "free",
      providerSubscriptionId: "sub_unpaid1",
      status: "unpaid",
    });
    expect(await h.ambaron.billing.refresh(customerId)).toBe(true);
    const requests = h.model.requests.length;

    // Any other text gets the members line and no model.
    await texts(h, phone, ["is the CR-V still there?"]);
    expect(h.messaging.bodies(phone).at(-1)).toContain("Texting with Ambaron is for members.");

    // The billing words reach the page that changes the card or cancels, not the members line.
    for (const words of ["cancel my subscription", "billing"]) {
      await texts(h, phone, [words]);
      expect(h.messaging.bodies(phone).at(-1), words).toBe(withSignInLink(h, phone));
    }
    expect(h.model.requests.length).toBe(requests);
  });

  it("offers nothing that cannot be given when payments are off", async () => {
    const off: PlanLinks = {
      connected: false,
      hasProviderCustomer: async () => false,
      refresh: async () => false,
      accountLink: async () => {
        throw new Error("payments are off, so no link is asked for");
      },
    };
    let h: Harness | undefined;
    const gate: MessageGate = {
      name: "allowance with payments off",
      async check(input) {
        if (!h) {
          throw new Error("no app yet");
        }
        const commands = new WholeMessageCommands();
        registerPlanCommands(commands, {
          outbox: h.ambaron.outbox,
          plans: off,
          config: h.ambaron.config,
        });
        return allowanceGate({
          outbox: h.ambaron.outbox,
          clock: h.clock,
          config: h.ambaron.config,
          plans: off,
          commands,
        }).check(input);
      },
    };
    h = harness(database, { script: replyOnce("ok"), settings: SMALL, gates: [gate] });
    const phone = newPhone();
    await texts(h, phone, numbered(1, 6));
    expect(h.messaging.bodies(phone)).toEqual(["ok", "ok", "ok", "ok", "ok", PAST_GRACE_FREE]);
    // Found again by its words inside the 24 hours, so nothing more.
    await texts(h, phone, ["text 7"]);
    expect(h.messaging.bodies(phone)).toHaveLength(6);
    h.clock.advanceMinutes(DAY_MINUTES + 1);
    await texts(h, phone, ["plus"]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(PAST_GRACE_FREE);
    // "manage plan" is any other text while payments are off: inside the 24 hours, nothing.
    const sent = h.messaging.bodies(phone).length;
    await texts(h, phone, ["manage plan"]);
    expect(h.messaging.bodies(phone)).toHaveLength(sent);
    expect(await linksMadeFor(h, phone)).toBe(0);
  });

  it("ends each past-the-grace line with the word that turns unasked texts off, and names no plan", () => {
    expect(PAST_GRACE_STOP).toBe("Text STOP to stop the texts I send first.");
    expect(PAST_GRACE_FREE).toBe(
      "You've reached this month's messages. Your matches keep coming, and I can answer again when the month turns. Text STOP to stop the texts I send first.",
    );
    expect(PAST_GRACE_PAID).toBe(
      `You've reached this month's messages. Your matches keep coming, and I can answer again when the month turns. To change or cancel your plan, text "manage plan". Text STOP to stop the texts I send first.`,
    );
    // The once-in-24-hours rule finds either by these same words.
    expect([...PAST_GRACE_LINES].sort()).toEqual([PAST_GRACE_FREE, PAST_GRACE_PAID].sort());
    for (const line of PAST_GRACE_LINES) {
      expect(line.endsWith(` ${PAST_GRACE_STOP}`)).toBe(true);
      expect(line).not.toMatch(/plus/i);
      expect(line).not.toContain("{{");
    }
  });
});

describe("the way to the page that cancels a plan", () => {
  /** A paying buyer with a provider customer on record, as a verified delivery leaves them. */
  async function paidOnRecord(h: Harness, phone: string): Promise<void> {
    const { customerId } = await h.scopeFor(phone);
    const tail = randomUUID().replaceAll("-", "").slice(0, 16);
    // Bound as before a checkout, and on the plan by the provider's present word.
    const providerCustomerId = await h.ambaron.billing.providerCustomerFor(customerId);
    fake(h).present.set(providerCustomerId, {
      plan: "owner_small",
      providerSubscriptionId: `sub_${tail}`,
      status: "active",
    });
    await h.ambaron.router.ingest({
      type: "billing.changed",
      source: "billing",
      externalId: `evt_${tail}`,
      customerId,
      provider: "stand-in",
      providerCustomerId,
      providerSubscriptionId: `sub_${tail}`,
    });
  }

  /** The allowance gate, asked twice for each event, as a retried event asks it again. */
  function askedTwice(get: () => Harness | undefined): MessageGate {
    return {
      name: "allowance, asked twice",
      async check(input) {
        const h = get();
        if (!h) {
          throw new Error("no app yet");
        }
        const gate = allowanceGate({
          outbox: h.ambaron.outbox,
          clock: h.clock,
          config: h.ambaron.config,
          plans: h.ambaron.plans,
          commands: h.ambaron.commands,
        });
        await gate.check(input);
        return gate.check(input);
      },
    };
  }

  /** Watches the plan links the app hands the gate: which was asked, in what order. */
  function watch(h: Harness) {
    return {
      refresh: vi.spyOn(h.ambaron.plans, "refresh"),
      accountLink: vi.spyOn(h.ambaron.plans, "accountLink"),
    };
  }

  it("is texted to a paying buyer at any point in the month, inside the allowance and past the grace, with no model run, once the provider has been asked for the plan", async () => {
    const h = harness(database, {
      script: replyOnce("ok"),
      settings: { TEXTS_PER_MONTH_PAID: "2", TEXTS_GRACE_PAID: "1" },
    });
    const phone = newPhone();
    await texts(h, phone, ["hello"]);
    await paidOnRecord(h, phone);
    const { customerId } = await h.scopeFor(phone);
    const asked = h.model.requests.length;
    const sent = h.messaging.bodies(phone).length;
    const seen = watch(h);

    await texts(h, phone, [" Cancel my subscription"]);
    expect(h.messaging.bodies(phone).slice(sent)).toEqual([withSignInLink(h, phone)]);
    expect(h.model.requests).toHaveLength(asked);
    // The provider was asked for the buyer's plan, by our own id for them, before the link.
    expect(seen.refresh.mock.calls).toEqual([[customerId]]);
    expect(seen.refresh.mock.invocationCallOrder[0]).toBeLessThan(
      seen.accountLink.mock.invocationCallOrder[0] ?? 0,
    );
    // Past the grace: the line names the words, and the words still work.
    await texts(h, phone, ["text 3", "text 4", "text 5"]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(PAST_GRACE_PAID);
    expect(PAST_GRACE_PAID).toContain('To change or cancel your plan, text "manage plan".');
    const askedBefore = h.model.requests.length;
    for (const words of [
      "MANAGE PLAN",
      "manage my plan",
      "Cancel Plan",
      "cancel my subscription ",
      "cancel my plan",
      "billing",
    ]) {
      // Apart enough that the sign-in links' hourly limit, which these share, is never met.
      h.clock.advanceMinutes(21);
      await texts(h, phone, [words]);
      expect(h.messaging.bodies(phone).at(-1), words).toBe(withSignInLink(h, phone));
    }
    expect(linkTokens(h, phone)).toHaveLength(7);
    expect(new Set(linkTokens(h, phone)).size).toBe(7);
    expect(await linksMadeFor(h, phone)).toBe(7);
    expect(h.model.requests).toHaveLength(askedBefore);
  });

  it("is texted to a buyer stored as free who has a provider customer on record, as when the stored plan is wrong while the provider still charges", async () => {
    const h = harness(database, { script: replyOnce("ok"), settings: SMALL });
    const phone = newPhone();
    await texts(h, phone, ["hello"]);
    const { customerId } = await h.scopeFor(phone);
    const providerCustomerId = await h.ambaron.billing.providerCustomerFor(customerId);
    const asked = h.model.requests.length;
    const seen = watch(h);
    await texts(h, phone, ["cancel my plan"]);
    expect(h.messaging.bodies(phone)).toEqual(["ok", withSignInLink(h, phone)]);
    expect(seen.refresh.mock.calls).toEqual([[customerId]]);
    expect(h.model.requests).toHaveLength(asked);

    // The provider still charges: the ask before the link puts the stored plan right, so the
    // page the link opens shows the plan.
    fake(h).present.set(providerCustomerId, {
      plan: "owner_household",
      providerSubscriptionId: `sub_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      status: "active",
    });
    const asks = fake(h).presentAsked.length;
    await texts(h, phone, ["billing"]);
    expect(fake(h).presentAsked.slice(asks)).toEqual([providerCustomerId]);
    const [stored] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ plan: customers.plan }).from(customers).where(eq(customers.id, customerId)),
    );
    expect(stored?.plan).toBe("owner_household");
    expect(h.messaging.bodies(phone).at(-1)).toBe(withSignInLink(h, phone));
  });

  it("still sends the link when the provider cannot be asked for the plan", async () => {
    const h = harness(database, { script: replyOnce("ok"), settings: SMALL });
    const phone = newPhone();
    await texts(h, phone, ["hello"]);
    await h.ambaron.billing.providerCustomerFor((await h.scopeFor(phone)).customerId);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const refresh = vi.spyOn(h.ambaron.plans, "refresh");
    // The ask answers that it could not be made, and then throws: the link goes out each time.
    refresh.mockResolvedValueOnce(false);
    await texts(h, phone, ["manage plan"]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(withSignInLink(h, phone));
    refresh.mockRejectedValueOnce(new Error("the provider is down"));
    await texts(h, phone, ["billing"]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(withSignInLink(h, phone));
    expect(linkTokens(h, phone)).toHaveLength(2);
    expect(warned.mock.calls).toEqual([
      ["billing: the plan could not be asked for before the account page's link (Error)"],
    ]);
  });

  it("lets the words of a buyer with no provider customer on record, free or paid, through to the model: they are a command only for a buyer who has paid", async () => {
    const h = harness(database, { script: replyOnce("ok"), settings: SMALL });
    const free = newPhone();
    await texts(h, free, ["hello"]);
    const asked = h.model.requests.length;
    const seen = watch(h);
    await texts(h, free, ["billing"]);
    expect(h.messaging.bodies(free)).toEqual(["ok", "ok"]);
    expect(h.model.requests).toHaveLength(asked + 1);
    const unrecorded = newPhone();
    await texts(h, unrecorded, ["hello"]);
    await setPaid(h, unrecorded);
    await texts(h, unrecorded, ["manage plan"]);
    expect(h.messaging.bodies(unrecorded)).toEqual(["ok", "ok"]);
    expect(h.model.requests).toHaveLength(asked + 3);
    // A bare "cancel" is still the opt-out word, not the way to the page.
    await texts(h, unrecorded, ["cancel"]);
    expect(h.messaging.bodies(unrecorded).at(-1)).not.toBe(NO_PLAN_TO_MANAGE_TEXT);
    expect(seen.refresh).not.toHaveBeenCalled();
    expect(seen.accountLink).not.toHaveBeenCalled();
    expect(await linksMadeFor(h, free)).toBe(0);
    expect(await linksMadeFor(h, unrecorded)).toBe(0);
  });

  it("is any other text in a thread that has no text of ours yet: a link is never a chat's first text", async () => {
    const h = harness(database, { script: replyOnce("ok"), settings: SMALL });
    const phone = newPhone();
    await texts(h, phone, ["hello"]);
    await paidOnRecord(h, phone);
    const asked = h.model.requests.length;
    // The buyer's first text on SMS, where Ambaron has not texted yet.
    const result = await h.text(phone, "manage plan", { channel: "sms" });
    expect(result.status).toBe("accepted");
    expect(h.model.requests).toHaveLength(asked + 1);
    expect(linkTokens(h, phone)).toEqual([]);
    expect(await linksMadeFor(h, phone)).toBe(0);
  });

  it("is sent once, with one link, when the gate is asked again for the same event", async () => {
    let h: Harness | undefined;
    h = harness(database, { script: replyOnce("ok"), gates: [askedTwice(() => h)] });
    const phone = newPhone();
    await texts(h, phone, ["hello"]);
    await paidOnRecord(h, phone);
    await texts(h, phone, ["manage plan"]);
    expect(linkTokens(h, phone)).toHaveLength(1);
    expect(await linksMadeFor(h, phone)).toBe(1);
    expect(
      h.messaging.bodies(phone).filter((body) => body === withSignInLink(h as Harness, phone)),
    ).toHaveLength(1);
  });

  it("texts the limit's words once, and makes no link, when the buyer asks a fourth time in an hour", async () => {
    let h: Harness | undefined;
    h = harness(database, { script: replyOnce("ok"), gates: [askedTwice(() => h)] });
    const phone = newPhone();
    await texts(h, phone, ["hello"]);
    await paidOnRecord(h, phone);
    for (const words of ["manage plan", "billing", "cancel plan"]) {
      await texts(h, phone, [words]);
    }
    expect(linkTokens(h, phone)).toHaveLength(LINKS_PER_HOUR);
    const sent = h.messaging.bodies(phone).length;
    await texts(h, phone, ["manage plan"]);
    expect(h.messaging.bodies(phone).slice(sent)).toEqual([MANAGE_PLAN_LIMIT_TEXT]);
    expect(await linksMadeFor(h, phone)).toBe(LINKS_PER_HOUR);
    // An hour after the first, the buyer can ask again.
    h.clock.advanceMinutes(61);
    await texts(h, phone, ["manage plan"]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(withSignInLink(h, phone));
  });

  it("makes no link for a worker whose event was taken over while the provider was being asked", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(h, phone, ["hello"]);
    await paidOnRecord(h, phone);
    const { customerId } = await h.scopeFor(phone);
    // The buyer's latest text, held by this worker: processing, at its attempt.
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.customerId, customerId), eq(events.type, "message.received")))
        .orderBy(desc(events.arrival))
        .limit(1),
    );
    if (!event) {
      throw new Error("the buyer has no text on record");
    }
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(events).set({ status: "processing", attempts: 1 }).where(eq(events.id, event.id)),
    );
    const scope = customerScope(h.ambaron.db, customerId, {
      eventId: event.id,
      attempt: 1,
      now: () => h.clock.now(),
    });
    const message = await scope.run(async (tx) => {
      const [row] = await tx
        .select()
        .from(messages)
        .where(eq(messages.direction, "in"))
        .orderBy(desc(messages.createdAt))
        .limit(1);
      return row;
    });
    if (!message) {
      throw new Error("the buyer's text is not stored");
    }
    // While the provider is asked, another worker takes the event on.
    vi.spyOn(h.ambaron.plans, "refresh").mockImplementation(async () => {
      await systemRun(h.ambaron.db, (tx) =>
        tx.update(events).set({ attempts: 2 }).where(eq(events.id, event.id)),
      );
      return true;
    });
    const accountLink = vi.spyOn(h.ambaron.plans, "accountLink");
    const command = h.ambaron.commands.find("manage plan");
    if (!command) {
      throw new Error("manage plan is not registered");
    }
    await expect(
      command({
        scope,
        eventId: event.id,
        message: {
          id: message.id,
          conversationId: message.conversationId,
          channel: "imessage",
          body: "manage plan",
          createdAt: message.createdAt,
        },
        plan: "owner_small",
      }),
    ).rejects.toBeInstanceOf(ClaimLost);
    expect(accountLink).not.toHaveBeenCalled();
    expect(await linksMadeFor(h, phone)).toBe(0);
    expect(linkTokens(h, phone)).toEqual([]);
  });

  it("opens the account page when tapped, once, and the link is in no stored message, step or model context", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(h, phone, ["hello"]);
    await paidOnRecord(h, phone);
    const { customerId } = await h.scopeFor(phone);
    await texts(h, phone, ["manage plan"]);
    const token = linkTokens(h, phone).at(-1) ?? "";
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // Stored as a sign-in text: the fixed words with the placeholder, never the link.
    const scope = await h.scopeFor(phone);
    const out = await scope.run((tx) =>
      tx.select({ body: messages.body }).from(messages).where(eq(messages.direction, "out")),
    );
    expect(out.map((row) => row.body)).toContain(MANAGE_PLAN_TEXT);
    // A later run is never shown it, and a link pasted back is removed before it is stored.
    await texts(h, phone, [`is this the right page? https://ambaron.test/sign-in-link/${token}`]);
    const steps = await scope.run((tx) => tx.select().from(runSteps));
    expect(steps.length).toBeGreaterThan(0);
    const stored = await scope.run((tx) => tx.select({ body: messages.body }).from(messages));
    for (const seen of [
      JSON.stringify(stored),
      JSON.stringify(steps),
      everythingTheModelSaw(h.model),
    ]) {
      expect(seen).not.toContain(token);
    }
    expect(JSON.stringify(stored)).toContain("/sign-in-link/[link removed]");

    // The tap signs the buyer in and lands on the account page; the link works once.
    const tapped = await h.ambaron.http.request(`/sign-in-link/${token}`, { method: "POST" });
    expect(tapped.status).toBe(303);
    expect(tapped.headers.get("location")).toBe("/account");
    const secret = /__Host-ambaron_session=([^;]+)/.exec(
      tapped.headers.get("set-cookie") ?? "",
    )?.[1];
    expect((await h.ambaron.account.session(secret))?.customerId).toBe(customerId);
    const again = await h.ambaron.http.request(`/sign-in-link/${token}`, { method: "POST" });
    expect(again.status).toBe(404);
    expect(again.headers.get("set-cookie")).toBe(null);
  });
});

describe("the meter", () => {
  it("finds the start of the month on the buyer's clock, across a change of the clocks", () => {
    // New York left summer time at 2:00 on 1 November 2026: midnight was still UTC-4.
    expect(monthStartOnClock(new Date("2026-11-13T15:00:00Z"), "America/New_York")).toEqual(
      new Date("2026-11-01T04:00:00Z"),
    );
    expect(monthStartOnClock(new Date("2026-03-20T15:00:00Z"), "America/New_York")).toEqual(
      new Date("2026-03-01T05:00:00Z"),
    );
    // Already December in Auckland.
    expect(monthStartOnClock(new Date("2026-11-30T11:30:00Z"), "Pacific/Auckland")).toEqual(
      new Date("2026-11-30T11:00:00Z"),
    );
    expect(monthStartOnClock(new Date("2026-11-30T10:30:00Z"), "Pacific/Auckland")).toEqual(
      new Date("2026-10-31T11:00:00Z"),
    );
    expect(monthStartOnClock(new Date("2027-01-01T00:30:00Z"), "UTC")).toEqual(
      new Date("2027-01-01T00:00:00Z"),
    );
    // A timezone that cannot be read is taken as New York's, as the timers take it.
    expect(monthStartOnClock(new Date("2026-11-13T15:00:00Z"), "Mars/Olympus")).toEqual(
      new Date("2026-11-01T04:00:00Z"),
    );
  });

  it("counts a text once however many tries it took, in the month of its first try, and can leave one out", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(h, phone, ["one", "two", "three"]);
    const scope = await h.scopeFor(phone);
    const since = monthStartOnClock(h.clock.now(), "America/New_York");
    const kept = await scope.run((tx) =>
      tx.select({ eventId: runs.eventId, model: runs.model }).from(runs),
    );
    expect(kept).toHaveLength(3);
    const [first, second] = kept;
    if (!first || !second) {
      throw new Error("the runs were not kept");
    }
    // A second try of the first text.
    await scope.run((tx) =>
      tx.insert(runs).values({
        customerId: scope.customerId,
        eventId: first.eventId,
        model: first.model,
        trust: "customer",
        startedAt: h.clock.now(),
      }),
    );
    expect(await scope.run((tx) => textsRunSince(tx, { since }))).toBe(3);
    expect(await scope.run((tx) => textsRunSince(tx, { since, leavingOut: first.eventId }))).toBe(
      2,
    );
    // A text first tried last month belongs to last month, even if a later try is in this one.
    await scope.run((tx) =>
      tx.insert(runs).values({
        customerId: scope.customerId,
        eventId: second.eventId,
        model: second.model,
        trust: "customer",
        startedAt: new Date(since.getTime() - 60_000),
      }),
    );
    expect(await scope.run((tx) => textsRunSince(tx, { since }))).toBe(2);
  });

  it("compares the whole message, trimmed and lower-cased, and nothing looser", () => {
    expect(wholeMessage("  PLUS\n")).toBe("plus");
    expect(wholeMessage("End My Search")).toBe("end my search");
    const commands = new WholeMessageCommands();
    const handler = async () => "done" as const;
    commands.register("plus", handler);
    expect(commands.find(" Plus ")).toBe(handler);
    for (const body of ["plus!", "plus please", "get plus", "p l u s", "pluss"]) {
      expect(commands.find(body), body).toBeUndefined();
    }
    expect(() => commands.register("   ", handler)).toThrow("a command needs words");
  });
});
