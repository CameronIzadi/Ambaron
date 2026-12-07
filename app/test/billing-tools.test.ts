// The tools for the buyer's plan, manage_plan and redeem_free_quarter (docs/billing.md, rule 5
// and "The tools"), and how payments are wired at start (rule 10). upgrade_to_plus went with Plus
// on 2026-12-06: no tool sells a plan, and a plan is bought on the account page only.

import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { LINKS_PER_HOUR } from "../src/account/service.js";
import { call } from "../src/agent/models/scripted.js";
import {
  executeTool,
  keyMaker,
  type ToolContext,
  toolMarks,
  toolsFor,
} from "../src/agent/tools.js";
import { createAmbaron } from "../src/app.js";
import type { CreditRedeemed } from "../src/billing/pass-credit.js";
import type { FakePayments } from "../src/billing/payments.js";
import { CREDIT_METADATA_KEY, TRIAL_METADATA_KEY } from "../src/billing/stripe.js";
import { LINK_REPLY_FIRST, reportRedeemed } from "../src/billing/tools.js";
import type { PlanLinks } from "../src/billing/types.js";
import {
  MANAGE_PLAN_LIMIT_TEXT,
  MANAGE_PLAN_TEXT,
  NO_PLAN_TO_MANAGE_TEXT,
} from "../src/billing/wording.js";
import { FakeMessaging } from "../src/channels/fake.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import {
  actions,
  customers,
  events,
  messages,
  type Plan,
  runSteps,
  runs,
  signinLinks,
} from "../src/db/schema.js";
import { ClaimLost, customerScope, systemRun } from "../src/db/scope.js";
import { secretPlaceholder } from "../src/secrets/vault.js";
import {
  byBuyerText,
  everythingTheModelSaw,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
} from "./helpers.js";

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

function fake(h: Harness): FakePayments {
  if (!h.ambaron.fakePayments) {
    throw new Error("the harness should have the stand-in payment provider");
  }
  return h.ambaron.fakePayments;
}

/** A model that greets, calls one plan tool when asked, and stops once the tool has answered. */
const planScript = byBuyerText(
  {
    "start my free quarter": (_request, outputs) =>
      outputs.length === 0 ? [call("redeem_free_quarter", {})] : undefined,
    // Not one of the whole messages code acts on alone (rule 11), so the model is asked.
    "please cancel my plan for me": (_request, outputs) =>
      outputs.length === 0 ? [call("manage_plan", {})] : undefined,
  },
  (_request, outputs) =>
    outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

/** What the plan tools answered the model in this harness so far. */
function planOutputs(h: Harness): Record<string, unknown>[] {
  return h.model.requests.flatMap((request) =>
    request.messages.flatMap((message) =>
      message.role === "tool" ? [JSON.parse(message.content) as Record<string, unknown>] : [],
    ),
  );
}

async function setPlan(h: Harness, phone: string, plan: Plan): Promise<void> {
  const { customerId } = await h.scopeFor(phone);
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(customers).set({ plan }).where(eq(customers.id, customerId)),
  );
}

describe("manage_plan", () => {
  const SIGNIN_LINK = secretPlaceholder("signin_link");
  const LINK_SENT = {
    ok: true,
    status: "sent",
    note: "Code has texted the buyer the link. Do not write a web address or repeat the text.",
  };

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

  async function linksMadeFor(h: Harness, customerId: string): Promise<number> {
    return systemRun(h.ambaron.db, (tx) =>
      tx.$count(signinLinks, eq(signinLinks.customerId, customerId)),
    );
  }

  /** A paying buyer with a provider customer on record, as a verified delivery leaves them. */
  async function paidOnRecord(h: Harness, phone: string): Promise<void> {
    const { customerId } = await h.scopeFor(phone);
    // Bound as before a checkout, and on the plan by the provider's present word.
    const providerCustomerId = await h.ambaron.billing.providerCustomerFor(customerId);
    fake(h).present.set(providerCustomerId, {
      plan: "owner_small",
      providerSubscriptionId: "sub_Fake1",
      status: "active",
    });
    await h.ambaron.router.ingest({
      type: "billing.changed",
      source: "billing",
      externalId: `evt_${randomUUID()}`,
      customerId,
      provider: "stand-in",
      providerCustomerId,
      providerSubscriptionId: "sub_Fake1",
    });
  }

  /**
   * A tool context for the buyer's first run. Each call is one try of one event: give the same
   * event to try it again, or another to stand for the buyer's next text.
   */
  async function contextFor(
    h: Harness,
    phone: string,
    options: { eventId?: string; channel?: "sms" } = {},
  ): Promise<ToolContext> {
    const scope = await h.scopeFor(phone);
    const [run] = await scope.run((tx) => tx.select().from(runs).limit(1));
    if (!run) {
      throw new Error("no run was kept");
    }
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId, options.channel),
    );
    const eventId = options.eventId ?? run.eventId;
    return {
      scope,
      trust: "customer",
      runId: run.id,
      eventId,
      conversationId,
      clock: h.clock,
      outbox: h.ambaron.outbox,
      approvals: h.ambaron.approvals,
      plans: h.ambaron.plans,
      planSettings: h.ambaron.config,
      buyerWords: [],
      nextKey: keyMaker(eventId),
      replied: false,
      textsTried: 0,
      textUnconfirmed: false,
      approvalsAsked: 0,
      toolErrors: [],
    };
  }

  it("texts a paying buyer a sign-in link to their account page, once the provider has been asked for the plan, and the link reaches no output, step or model", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    await paidOnRecord(h, phone);
    const { customerId } = await h.scopeFor(phone);
    const refresh = vi.spyOn(h.ambaron.plans, "refresh");
    const accountLink = vi.spyOn(h.ambaron.plans, "accountLink");
    await h.text(phone, "please cancel my plan for me");

    expect(h.messaging.bodies(phone).at(-1)).toBe(withSignInLink(h, phone));
    expect(planOutputs(h)).toContainEqual(LINK_SENT);
    expect(refresh.mock.calls).toEqual([[customerId]]);
    expect(refresh.mock.invocationCallOrder[0]).toBeLessThan(
      accountLink.mock.invocationCallOrder[0] ?? 0,
    );
    // The text is a sign-in text, recorded for the run that asked for it.
    const scope = await h.scopeFor(phone);
    const texted = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ kind: actions.kind, runId: actions.runId, body: actions.payload })
        .from(actions)
        .where(and(eq(actions.customerId, customerId), eq(actions.kind, "signin.link"))),
    );
    expect(texted).toHaveLength(1);
    const token = linkTokens(h, phone).at(-1) ?? "";
    const steps = await scope.run((tx) => tx.select().from(runSteps));
    const asking = steps.find((step) => step.toolName === "manage_plan");
    expect(asking).toBeDefined();
    expect(texted[0]?.runId).toBe(asking?.runId);
    for (const seen of [
      JSON.stringify(steps),
      JSON.stringify(texted),
      JSON.stringify(planOutputs(h)),
      everythingTheModelSaw(h.model),
    ]) {
      expect(seen).not.toContain(token);
      expect(seen).not.toContain("ambaron.test/sign-in-link");
    }
  });

  it("texts the link to a buyer stored as free who has a provider customer on record", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    // As when the stored plan is wrongly free while the provider still charges.
    await h.ambaron.billing.providerCustomerFor(customerId);
    const refresh = vi.spyOn(h.ambaron.plans, "refresh");
    await h.text(phone, "please cancel my plan for me");
    expect(refresh.mock.calls).toEqual([[customerId]]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(withSignInLink(h, phone));
    expect(await linksMadeFor(h, customerId)).toBe(1);
  });

  it("still texts the link when the provider cannot be asked for the plan", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    await h.ambaron.billing.providerCustomerFor(customerId);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(h.ambaron.plans, "refresh").mockRejectedValue(new Error("the provider is down"));
    await h.text(phone, "please cancel my plan for me");
    expect(h.messaging.bodies(phone).at(-1)).toBe(withSignInLink(h, phone));
    expect(planOutputs(h)).toContainEqual(LINK_SENT);
  });

  it("makes one link and sends one text when the event is run again, and counts the text against the run", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    await h.ambaron.billing.providerCustomerFor(customerId);
    const eventId = randomUUID();
    const first = await contextFor(h, phone, { eventId });
    expect(await executeTool(first, "manage_plan", "{}")).toEqual(LINK_SENT);
    expect(first.textsTried).toBe(1);
    expect(first.replied).toBe(true);
    const again = await contextFor(h, phone, { eventId });
    expect(await executeTool(again, "manage_plan", "{}")).toEqual(LINK_SENT);
    expect(again.textsTried).toBe(1);
    expect(await linksMadeFor(h, customerId)).toBe(1);
    expect(linkTokens(h, phone)).toHaveLength(1);
  });

  it("shares one key for the event with the whole-message command, so a try by the other path makes no second link", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    await h.ambaron.billing.providerCustomerFor(customerId);
    const command = h.ambaron.commands.find("manage plan");
    if (!command) {
      throw new Error("manage plan is not registered");
    }
    const scope = await h.scopeFor(phone);
    const [message] = await scope.run((tx) =>
      tx
        .select()
        .from(messages)
        .where(eq(messages.direction, "in"))
        .orderBy(desc(messages.createdAt))
        .limit(1),
    );
    if (!message) {
      throw new Error("the buyer's text is not stored");
    }
    const asCommand = (eventId: string) =>
      command({
        scope,
        eventId,
        message: {
          id: message.id,
          conversationId: message.conversationId,
          channel: "imessage",
          body: "manage plan",
          createdAt: message.createdAt,
        },
        plan: "free",
      });
    // The tool first, as when the gate saw no provider customer; then the command, on a retry.
    const toolFirst = randomUUID();
    expect(
      await executeTool(await contextFor(h, phone, { eventId: toolFirst }), "manage_plan", "{}"),
    ).toEqual(LINK_SENT);
    expect(await asCommand(toolFirst)).toBe("done");
    expect(await linksMadeFor(h, customerId)).toBe(1);
    // The command first; then the tool, on a retry that reached the model.
    const commandFirst = randomUUID();
    expect(await asCommand(commandFirst)).toBe("done");
    expect(
      await executeTool(await contextFor(h, phone, { eventId: commandFirst }), "manage_plan", "{}"),
    ).toEqual(LINK_SENT);
    expect(await linksMadeFor(h, customerId)).toBe(2);
    expect(linkTokens(h, phone)).toHaveLength(2);
  });

  it("makes one link when the model calls it twice in one run: one key for the event", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    await h.ambaron.billing.providerCustomerFor(customerId);
    const refresh = vi.spyOn(h.ambaron.plans, "refresh");
    const context = await contextFor(h, phone, { eventId: randomUUID() });
    expect(await executeTool(context, "manage_plan", "{}")).toEqual(LINK_SENT);
    // The same run, so the same context and its key maker: the second call finds the first text.
    expect(await executeTool(context, "manage_plan", "{}")).toEqual(LINK_SENT);
    expect(await linksMadeFor(h, customerId)).toBe(1);
    expect(linkTokens(h, phone)).toHaveLength(1);
    // The provider was asked once: the second call had its text already.
    expect(refresh).toHaveBeenCalledTimes(1);
    // A third, in the same run, still makes none, and uses up no slot of the chat's limits.
    expect(await executeTool(context, "manage_plan", "{}")).toEqual(LINK_SENT);
    expect(await linksMadeFor(h, customerId)).toBe(1);
  });

  it("makes no link for a run whose event was taken over while the provider was being asked", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    await h.ambaron.billing.providerCustomerFor(customerId);
    const base = await contextFor(h, phone);
    // The run holds its event: processing, at its attempt.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(events)
        .set({ status: "processing", attempts: 1 })
        .where(eq(events.id, base.eventId)),
    );
    const claim = { eventId: base.eventId, attempt: 1, now: () => h.clock.now() };
    const context: ToolContext = { ...base, scope: customerScope(h.ambaron.db, customerId, claim) };
    // While the provider is asked, another worker takes the event on.
    vi.spyOn(h.ambaron.plans, "refresh").mockImplementation(async () => {
      await systemRun(h.ambaron.db, (tx) =>
        tx.update(events).set({ attempts: 2 }).where(eq(events.id, base.eventId)),
      );
      return true;
    });
    const accountLink = vi.spyOn(h.ambaron.plans, "accountLink");
    await expect(executeTool(context, "manage_plan", "{}")).rejects.toBeInstanceOf(ClaimLost);
    expect(accountLink).not.toHaveBeenCalled();
    expect(await linksMadeFor(h, customerId)).toBe(0);
    expect(linkTokens(h, phone)).toEqual([]);
  });

  it("names the limit's line and the no-plan line in notes of their own when their send did not succeed, never as the link", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    // The no-plan line, its send refused by the provider.
    h.messaging.mode = "refuse";
    const noPlan = await executeTool(
      await contextFor(h, phone, { eventId: randomUUID() }),
      "manage_plan",
      "{}",
    );
    h.messaging.mode = "ok";
    expect(noPlan).toEqual({
      ok: false,
      status: "not_sent",
      note: "The text saying there is no paid plan on the buyer's account did not go out.",
    });
    // The limit's line, its send refused.
    const { customerId } = await h.scopeFor(phone);
    await h.ambaron.billing.providerCustomerFor(customerId);
    for (let ask = 0; ask < LINKS_PER_HOUR; ask += 1) {
      await executeTool(await contextFor(h, phone, { eventId: randomUUID() }), "manage_plan", "{}");
    }
    h.messaging.mode = "refuse";
    const limit = await executeTool(
      await contextFor(h, phone, { eventId: randomUUID() }),
      "manage_plan",
      "{}",
    );
    h.messaging.mode = "ok";
    expect(limit).toEqual({
      ok: false,
      status: "not_sent",
      note: "The text saying another sign-in link cannot be sent just yet did not go out.",
    });
    for (const said of [noPlan, limit]) {
      expect(JSON.stringify(said)).not.toMatch(/the link/);
    }
  });

  it("texts the limit's words once, makes no link and tells the model not to repeat them, at the fourth ask in an hour", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    await h.ambaron.billing.providerCustomerFor(customerId);
    for (let ask = 0; ask < LINKS_PER_HOUR; ask += 1) {
      const context = await contextFor(h, phone, { eventId: randomUUID() });
      expect(await executeTool(context, "manage_plan", "{}")).toEqual(LINK_SENT);
    }
    const sent = h.messaging.bodies(phone).length;
    const fourth = randomUUID();
    const told = {
      ok: true,
      status: "sent",
      note: "Code has texted the buyer that it cannot send another sign-in link just yet, and to use the newest one if it still works or ask again later. Do not repeat it, and do not call manage_plan again in this run.",
    };
    expect(
      await executeTool(await contextFor(h, phone, { eventId: fourth }), "manage_plan", "{}"),
    ).toEqual(told);
    // A second try of that event sends nothing more.
    expect(
      await executeTool(await contextFor(h, phone, { eventId: fourth }), "manage_plan", "{}"),
    ).toEqual(told);
    expect(h.messaging.bodies(phone).slice(sent)).toEqual([MANAGE_PLAN_LIMIT_TEXT]);
    expect(await linksMadeFor(h, customerId)).toBe(LINKS_PER_HOUR);
  });

  it("refuses a link as the first text of a thread, in words that say it is not a failure", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const scope = await h.scopeFor(phone);
    await h.ambaron.billing.providerCustomerFor(scope.customerId);
    // A thread on the other channel, where Ambaron has not texted yet.
    const context = await contextFor(h, phone, { channel: "sms" });
    const refresh = vi.spyOn(h.ambaron.plans, "refresh");
    expect(await executeTool(context, "manage_plan", "{}")).toEqual(LINK_REPLY_FIRST);
    expect(LINK_REPLY_FIRST.error).toMatch(
      /\. This is not a failure, and it is not something to tell the buyer\.$/,
    );
    expect(refresh).not.toHaveBeenCalled();
    expect(await linksMadeFor(h, scope.customerId)).toBe(0);
    expect(h.messaging.bodies(phone)).toEqual(["hi"]);
  });

  it("tells a buyer with no payment account on record, free or paid, in fixed words that there is no paid plan to manage", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    await h.text(phone, "please cancel my plan for me");
    const told = {
      ok: true,
      status: "sent",
      note: "Code has texted the buyer that there is no paid plan on their account to change or cancel. Do not repeat it.",
    };
    expect(planOutputs(h)).toContainEqual(told);
    await setPlan(h, phone, "owner_small");
    await h.text(phone, "please cancel my plan for me");
    expect(planOutputs(h).filter((output) => output.note === told.note)).toHaveLength(2);
    expect(await linksMadeFor(h, (await h.scopeFor(phone)).customerId)).toBe(0);
    expect(h.messaging.bodies(phone)).toEqual([
      "hi",
      NO_PLAN_TO_MANAGE_TEXT,
      NO_PLAN_TO_MANAGE_TEXT,
    ]);
  });
});

describe("a payment link the buyer pastes back", () => {
  it("is removed before the text is stored or shown to the model", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    const link = "https://checkout.stripe.com/c/pay/cs_live_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsT#fidabc";
    await h.text(phone, `is this right? ${link}`);
    const scope = await h.scopeFor(phone);
    const stored = await scope.run((tx) =>
      tx.select({ body: messages.body }).from(messages).where(eq(messages.direction, "in")),
    );
    expect(stored.map((row) => row.body)).toEqual(["is this right? [link removed]"]);
    expect(everythingTheModelSaw(h.model)).not.toContain("cs_live_");
    expect(everythingTheModelSaw(h.model)).not.toContain("checkout.stripe.com");
  });
});

describe("who is offered the plan tools", () => {
  it("offers them only to a run the buyer's own text started, and marks neither as acting", async () => {
    expect(toolsFor("customer").map((tool) => tool.name)).not.toContain("upgrade_to_plus");
    for (const name of ["manage_plan", "redeem_free_quarter"]) {
      expect(toolsFor("customer").map((tool) => tool.name)).toContain(name);
      for (const trust of ["third_party", "system", "alert"] as const) {
        expect(toolsFor(trust, { payOnBehalf: true }).map((tool) => tool.name)).not.toContain(name);
        expect(
          await executeTool({ trust, toolErrors: [] } as unknown as ToolContext, name, "{}"),
        ).toEqual({ ok: false, error: `the tool "${name}" is not available in this run` });
      }
      expect(toolMarks().find((mark) => mark.name === name)?.acts).toBe(false);
    }
  });

  it("refuses each when payments are not connected, before anything is asked of a provider", async () => {
    const ctx = {
      trust: "customer",
      toolErrors: [],
      plans: undefined,
      scope: {
        customerId: randomUUID(),
        run: async () => {
          throw new Error("reached the database");
        },
      },
    } as unknown as ToolContext;
    expect(await executeTool(ctx, "manage_plan", "{}")).toEqual({
      ok: false,
      error: "payments are not connected, so a plan cannot be changed yet. Tell the buyer.",
    });
    expect(await executeTool(ctx, "redeem_free_quarter", "{}")).toEqual({
      ok: false,
      error: "the 90 days of the plan can't be started here. Tell the buyer.",
    });
  });
});

describe("redeem_free_quarter", () => {
  it("is offered only to a run the buyer's own text started, acts for nobody else, and names the plan from one place", () => {
    const tool = toolsFor("customer").find((entry) => entry.name === "redeem_free_quarter");
    expect(toolsFor("third_party").map((entry) => entry.name)).not.toContain("redeem_free_quarter");
    expect(tool?.description).toContain("90 days of Plus");
    expect(tool?.description).not.toMatch(/Garage|Individual/);
    expect(toolMarks().find((mark) => mark.name === "redeem_free_quarter")?.acts).toBe(false);
  });

  it("tells the model in a note of its own how the redeem ended, for each kind", () => {
    const endsAt = new Date("2027-03-06T15:00:00.000Z");
    const cases: [CreditRedeemed, Record<string, unknown>][] = [
      [
        { kind: "granted", startsAt: new Date("2026-12-06T15:00:00.000Z"), endsAt },
        {
          ok: true,
          status: "started",
          until: "2027-03-06T15:00:00.000Z",
          note: "The buyer's 90 days of Plus are on until the time given. Tell them they've started and until when, as a day.",
        },
      ],
      [
        { kind: "credited", cents: 2_900 },
        {
          ok: true,
          status: "credited",
          note: "The buyer already pays for a plan, so their 90 days of Plus were put on their account as $29 that comes off their next bill. Tell them so.",
        },
      ],
      [
        { kind: "none" },
        {
          ok: false,
          status: "none",
          note: "The buyer has no 90 days of Plus to start: they were already used, they lapsed, or their Buying Pass was refunded. Tell them so, without guessing which.",
        },
      ],
      [
        { kind: "plan_ending" },
        {
          ok: false,
          status: "plan_ending",
          note: "The buyer's paid plan is set to end, so their 90 days of Plus weren't used. They can start them once the plan has ended, or after they keep their plan on the account page. Tell them so.",
        },
      ],
      [
        { kind: "not_reached" },
        {
          ok: false,
          status: "not_reached",
          note: "The 90 days of Plus couldn't be started just now, and nothing changed. Tell the buyer to try again from their account page later.",
        },
      ],
      [
        { kind: "card_first" },
        {
          ok: false,
          status: "card_first",
          note: "The buyer's last payment for their plan didn't go through, so their 90 days of Plus weren't used. Tell them to change their card on their account page first, and then start them.",
        },
      ],
      [
        { kind: "not_confirmed" },
        {
          ok: false,
          status: "not_confirmed",
          note: "Starting the 90 days of Plus couldn't be confirmed. Don't call this again in this run. Tell the buyer it'll show on their account page once it's confirmed.",
        },
      ],
    ];
    for (const [result, told] of cases) {
      expect(reportRedeemed(result), result.kind).toEqual(told);
    }
    // A balance credit is said in whole dollars, from the cents code was given.
    expect(reportRedeemed({ kind: "credited", cents: 4_900 }).note).toContain("$49 that comes off");
  });

  it("redeems for the buyer of the run and no one else, and texts nothing itself", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const scope = await h.scopeFor(phone);
    const { customerId } = scope;
    const eventsOfRuns = () =>
      scope
        .run((tx) => tx.select({ eventId: runs.eventId }).from(runs))
        .then((rows) => rows.map((row) => row.eventId));
    const before = await eventsOfRuns();
    const redeem = vi.spyOn(h.ambaron.plans as Required<PlanLinks>, "redeemCredit");
    const sent = h.messaging.bodies(phone).length;
    await h.text(phone, "start my free quarter");
    // A buyer with no Buying Pass has no free quarter: the model is told so.
    expect(planOutputs(h)).toContainEqual(expect.objectContaining({ ok: false, status: "none" }));
    // Keyed to the run's own event, so a retry of the event takes no second credit.
    const added = (await eventsOfRuns()).filter((eventId) => !before.includes(eventId));
    expect(new Set(added).size).toBe(1);
    expect(redeem.mock.calls).toEqual([[customerId, added[0]]]);
    // The tool itself texts nothing: telling the buyer is the model's, in its own words.
    expect(h.messaging.bodies(phone).slice(sent)).toEqual([]);
  });

  it("says it cannot start the quarter where no billing is wired", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const scope = await h.scopeFor(phone);
    const [run] = await scope.run((tx) => tx.select().from(runs).limit(1));
    if (!run) {
      throw new Error("no run was kept");
    }
    const ctx = {
      scope,
      trust: "customer",
      runId: run.id,
      eventId: run.eventId,
      toolErrors: [],
      nextKey: keyMaker(run.eventId),
      plans: { ...h.ambaron.plans, redeemCredit: undefined },
    } as unknown as ToolContext;
    expect(await executeTool(ctx, "redeem_free_quarter", "{}")).toEqual({
      ok: false,
      error: "the 90 days of the plan can't be started here. Tell the buyer.",
    });
  });
});

describe("payments at start", () => {
  const testEnv = (extra: Record<string, string> = {}) =>
    loadConfig({
      AMBARON_ENV: "test",
      PUBLIC_BASE_URL: "https://ambaron.test",
      ...extra,
    } as NodeJS.ProcessEnv);

  it("refuses the stand-in in production, and has no webhook route and no links when payments are off", async () => {
    const adapters = { messaging: new FakeMessaging() };
    expect(() =>
      createAmbaron(
        { ...testEnv(), AMBARON_ENV: "production", PAYMENTS: "stand-in" },
        { database, adapters },
      ),
    ).toThrow("production needs PAYMENTS to be stripe or unset");
    const off = createAmbaron(
      { ...testEnv(), AMBARON_ENV: "production", PAYMENTS: undefined },
      { database, adapters },
    );
    expect(off.billing.connected).toBe(false);
    expect(off.fakePayments).toBeUndefined();
    expect(
      (await off.http.request("/webhooks/stripe", { method: "POST", body: "{}" })).status,
    ).toBe(404);
  });

  it("wires Stripe with the settings and the owner plan's four prices, and checks its route against Stripe's secret", async () => {
    const sent: string[] = [];
    const stripe = createAmbaron(
      testEnv({
        PAYMENTS: "stripe",
        STRIPE_SECRET_KEY: "sk_test_abcdefghijklmnop",
        STRIPE_WEBHOOK_SECRET: "whsec_abcdefghijklmnop",
        STRIPE_PUBLISHABLE_KEY: "pk_test_abcdefghijklmnop",
        STRIPE_PRICE_OWNER_SMALL_QUARTER: "price_SmallQ",
        STRIPE_PRICE_OWNER_SMALL_YEAR: "price_SmallY",
        STRIPE_PRICE_OWNER_HOUSEHOLD_QUARTER: "price_HouseQ",
        STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR: "price_HouseY",
      }),
      {
        database,
        fetch: (async (url: unknown, init?: RequestInit) => {
          const address = String(url);
          sent.push(`${init?.method ?? "GET"} ${new URL(address).pathname}`);
          if (address.endsWith("/v1/customers")) {
            return new Response(JSON.stringify({ id: "cus_Made1", object: "customer" }));
          }
          if (new URL(address).pathname === "/v1/subscriptions") {
            // No subscription yet: the buyer may be sold one.
            return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
          }
          if (address.endsWith("/v1/checkout/sessions/cs_test_x")) {
            // The earlier checkout, asked about: still open, so it is the one answered again.
            return new Response(
              JSON.stringify({
                id: "cs_test_x",
                object: "checkout.session",
                mode: "subscription",
                status: "open",
                customer: "cus_Made1",
                url: "https://checkout.stripe.com/c/pay/cs_test_x",
                // Made with no deferred first charge and no Buying Pass credit, as the create
                // below asked.
                metadata: { [TRIAL_METADATA_KEY]: "none", [CREDIT_METADATA_KEY]: "none" },
              }),
            );
          }
          const form = new URLSearchParams(String(init?.body));
          sent.push(`customer=${form.get("customer")} price=${form.get("line_items[0][price]")}`);
          return new Response(
            JSON.stringify({
              id: "cs_test_x",
              url: "https://checkout.stripe.com/c/pay/cs_test_x",
              // A day from the real clock, which this app runs on.
              expires_at: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
              // Stripe answers a create with the metadata it was given.
              metadata: {
                [TRIAL_METADATA_KEY]: form.get(`metadata[${TRIAL_METADATA_KEY}]`),
                [CREDIT_METADATA_KEY]: form.get(`metadata[${CREDIT_METADATA_KEY}]`),
              },
            }),
          );
        }) as typeof fetch,
      },
    );
    expect(stripe.billing.connected).toBe(true);
    expect(stripe.fakePayments).toBeUndefined();
    // A buyer of this database's, made by a text through the harness.
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    const page = { kind: "page", url: "https://checkout.stripe.com/c/pay/cs_test_x" };
    expect(await stripe.billing.planCheckout(customerId, "owner_household", "year")).toEqual(page);
    expect(await stripe.billing.planCheckout(customerId, "owner_household", "year")).toEqual(page);
    // The buyer's Stripe customer is made once and stored, the provider is asked for the plan
    // before each checkout, the checkout is for that customer at the price of the plan and term
    // asked for, and while it is open the second ask reads it and makes no new one.
    expect(sent).toEqual([
      "POST /v1/customers",
      "GET /v1/subscriptions",
      "POST /v1/checkout/sessions",
      "customer=cus_Made1 price=price_HouseY",
      "GET /v1/subscriptions",
      "GET /v1/checkout/sessions/cs_test_x",
    ]);
    const unsigned = await stripe.http.request("/webhooks/stripe", { method: "POST", body: "{}" });
    expect(unsigned.status).toBe(400);
  });
});
