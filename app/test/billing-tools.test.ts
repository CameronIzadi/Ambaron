// The tools for the buyer's plan, upgrade_to_plus and manage_plan (docs/billing.md, rule 5 and
// "The tools"), and how payments are wired at start (rule 10).

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import {
  executeTool,
  keyMaker,
  type ToolContext,
  toolMarks,
  toolsFor,
} from "../src/agent/tools.js";
import { createAmbaron } from "../src/app.js";
import { type FakePayments, PaymentsError } from "../src/billing/payments.js";
import { LINK_REPLY_FIRST } from "../src/billing/tools.js";
import { MANAGE_PLAN_TEXT, NO_PLAN_TO_MANAGE_TEXT, upgradeText } from "../src/billing/wording.js";
import { FakeMessaging } from "../src/channels/fake.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { customers, messages, runSteps, runs } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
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

const LINK = secretPlaceholder("plan_link");

function fake(h: Harness): FakePayments {
  if (!h.ambaron.fakePayments) {
    throw new Error("the harness should have the stand-in payment provider");
  }
  return h.ambaron.fakePayments;
}

/** A model that greets, calls one plan tool when asked, and stops once the tool has answered. */
const planScript = byBuyerText(
  {
    "I want Plus": (_request, outputs) =>
      outputs.length === 0 ? [call("upgrade_to_plus", {})] : undefined,
    // Not one of the whole messages code acts on alone (rule 11), so the model is asked.
    "please cancel Plus for me": (_request, outputs) =>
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

async function setPlan(h: Harness, phone: string, plan: "free" | "plus"): Promise<void> {
  const { customerId } = await h.scopeFor(phone);
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(customers).set({ plan }).where(eq(customers.id, customerId)),
  );
}

describe("upgrade_to_plus", () => {
  it("texts the fixed words with a checkout made for the buyer, and the address reaches no stored text, step or model", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    await h.text(phone, "I want Plus");
    const { customerId } = await h.scopeFor(phone);
    expect(fake(h).checkouts).toHaveLength(1);
    const checkout = fake(h).checkouts[0];
    expect(checkout?.customerRef).toBe(customerId);
    expect(h.messaging.bodies(phone)).toEqual([
      "hi",
      upgradeText(h.ambaron.config).replace(LINK, checkout?.url ?? ""),
    ]);
    expect(planOutputs(h)).toContainEqual(expect.objectContaining({ ok: true, status: "sent" }));

    const host = fake(h).host;
    const scope = await h.scopeFor(phone);
    const out = await scope.run((tx) =>
      tx.select({ body: messages.body }).from(messages).where(eq(messages.direction, "out")),
    );
    expect(out.map((row) => row.body)).toEqual(["hi", upgradeText(h.ambaron.config)]);
    const steps = await scope.run((tx) => tx.select().from(runSteps));
    expect(steps.some((step) => step.toolName === "upgrade_to_plus")).toBe(true);
    for (const seen of [JSON.stringify(steps), everythingTheModelSaw(h.model)]) {
      expect(seen).not.toContain(host);
      expect(seen).not.toContain(checkout?.sessionId);
    }
  });

  it("refuses a buyer already on Plus, and a link as the first text of the thread", async () => {
    const h = harness(database, { script: planScript });
    const first = newPhone();
    await h.text(first, "I want Plus");
    expect(planOutputs(h)).toContainEqual(LINK_REPLY_FIRST);
    expect(h.messaging.bodies(first)).toEqual([]);

    const plus = newPhone();
    await h.text(plus, "hello");
    await setPlan(h, plus, "plus");
    await h.text(plus, "I want Plus");
    expect(planOutputs(h)).toContainEqual({
      ok: false,
      error: "the buyer is already on Plus. To change the card or cancel, use manage_plan.",
    });
    expect(h.messaging.bodies(plus)).toEqual(["hi"]);
    expect(fake(h).checkouts).toEqual([]);
  });

  it("makes one checkout and one text when the event is run again", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const scope = await h.scopeFor(phone);
    const [run] = await scope.run((tx) => tx.select().from(runs));
    if (!run) {
      throw new Error("no run was kept");
    }
    const conversationId = await scope.run(async (tx) => {
      const [row] = await tx.select({ id: messages.conversationId }).from(messages).limit(1);
      return row?.id ?? "";
    });
    // Two runs of one event: each starts its keys again from the event's id.
    const context = (): ToolContext => ({
      scope,
      trust: "customer",
      runId: run.id,
      eventId: run.eventId,
      conversationId,
      clock: h.clock,
      outbox: h.ambaron.outbox,
      approvals: h.ambaron.approvals,
      plans: h.ambaron.billing,
      planSettings: h.ambaron.config,
      buyerWords: [],
      nextKey: keyMaker(run.eventId),
      replied: false,
      textsTried: 0,
      textUnconfirmed: false,
      approvalsAsked: 0,
      toolErrors: [],
    });
    expect(await executeTool(context(), "upgrade_to_plus", "{}")).toMatchObject({
      ok: true,
      status: "sent",
    });
    expect(await executeTool(context(), "upgrade_to_plus", "{}")).toMatchObject({
      ok: true,
      status: "sent",
    });
    expect(fake(h).checkouts).toHaveLength(1);
    expect(h.messaging.bodies(phone).filter((body) => body.includes(fake(h).host))).toHaveLength(1);
  });

  it("says the tool failed, in its own words, when the provider is down", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    fake(h).failing = true;
    await h.text(phone, "I want Plus");
    expect(planOutputs(h)).toContainEqual({
      ok: false,
      error: "the tool failed. Do not try it again in this run.",
    });
    expect(h.messaging.bodies(phone)).toEqual(["hi"]);
  });

  it("keeps a refusal's status and code on the run's record, and tells the model only that it failed", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    fake(h).createCheckout = async () => {
      throw new PaymentsError("Stripe refused the request", { status: 404, code: 4 });
    };
    await h.text(phone, "I want Plus");
    const failed = { ok: false, error: "the tool failed. Do not try it again in this run." };
    expect(planOutputs(h)).toContainEqual(failed);
    const scope = await h.scopeFor(phone);
    const outcomes = (await scope.run((tx) => tx.select({ outcome: runs.outcome }).from(runs))).map(
      (row) => row.outcome ?? "",
    );
    expect(outcomes).toContainEqual(
      expect.stringContaining(
        "error in upgrade_to_plus: Stripe refused the request (HTTP 404, code 4)",
      ),
    );
    const told = everythingTheModelSaw(h.model);
    expect(told).not.toContain("HTTP 404");
    expect(told).not.toContain("Stripe refused");
    expect(h.messaging.bodies(phone)).toEqual(["hi"]);
  });
});

describe("manage_plan", () => {
  it("texts a Plus buyer the provider's own page for the customer on record", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    // Bound as before a checkout link, and Plus by the provider's present word.
    const providerCustomerId = await h.ambaron.billing.providerCustomerFor(customerId);
    fake(h).present.set(providerCustomerId, {
      plan: "plus",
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
    await h.text(phone, "please cancel Plus for me");
    expect(fake(h).portals).toHaveLength(1);
    expect(fake(h).portals[0]?.providerCustomerId).toBe(providerCustomerId);
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      MANAGE_PLAN_TEXT.replace(LINK, fake(h).portals[0]?.url ?? ""),
    );
    expect(everythingTheModelSaw(h.model)).not.toContain(fake(h).host);
  });

  it("texts the page to a buyer stored as free who has a provider customer on record", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const { customerId } = await h.scopeFor(phone);
    // As when the stored plan is wrongly free while the provider still charges.
    const providerCustomerId = await h.ambaron.billing.providerCustomerFor(customerId);
    await h.text(phone, "please cancel Plus for me");
    expect(fake(h).portals.map((portal) => portal.providerCustomerId)).toEqual([
      providerCustomerId,
    ]);
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      MANAGE_PLAN_TEXT.replace(LINK, fake(h).portals[0]?.url ?? ""),
    );
  });

  it("refuses a link as the first text of a thread, in words that say it is not a failure", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    const scope = await h.scopeFor(phone);
    await h.ambaron.billing.providerCustomerFor(scope.customerId);
    const [run] = await scope.run((tx) => tx.select().from(runs).limit(1));
    if (!run) {
      throw new Error("no run was kept");
    }
    // A thread on the other channel, where Ambaron has not texted yet.
    const thread = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId, "sms"));
    const context: ToolContext = {
      scope,
      trust: "customer",
      runId: run.id,
      eventId: run.eventId,
      conversationId: thread,
      clock: h.clock,
      outbox: h.ambaron.outbox,
      approvals: h.ambaron.approvals,
      plans: h.ambaron.billing,
      planSettings: h.ambaron.config,
      buyerWords: [],
      nextKey: keyMaker(run.eventId),
      replied: false,
      textsTried: 0,
      textUnconfirmed: false,
      approvalsAsked: 0,
      toolErrors: [],
    };
    expect(await executeTool(context, "manage_plan", "{}")).toEqual(LINK_REPLY_FIRST);
    expect(LINK_REPLY_FIRST.error).toMatch(
      /\. This is not a failure, and it is not something to tell the buyer\.$/,
    );
    expect(fake(h).portals).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual(["hi"]);
  });

  it("tells a buyer with no payment account on record, free or Plus, in fixed words that there is no paid plan to manage", async () => {
    const h = harness(database, { script: planScript });
    const phone = newPhone();
    await h.text(phone, "hello");
    await h.text(phone, "please cancel Plus for me");
    const told = {
      ok: true,
      status: "sent",
      note: "Code has texted the buyer that there is no paid plan on their account to change or cancel. Do not repeat it.",
    };
    expect(planOutputs(h)).toContainEqual(told);
    await setPlan(h, phone, "plus");
    await h.text(phone, "please cancel Plus for me");
    expect(planOutputs(h).filter((output) => output.note === told.note)).toHaveLength(2);
    expect(fake(h).portals).toEqual([]);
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
    for (const name of ["upgrade_to_plus", "manage_plan"]) {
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

  it("refuses both when payments are not connected, before anything is asked of a provider", async () => {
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
    for (const name of ["upgrade_to_plus", "manage_plan"]) {
      expect(await executeTool(ctx, name, "{}")).toEqual({
        ok: false,
        error:
          "payments are not connected, so Plus cannot be bought or changed yet. Tell the buyer.",
      });
    }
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

  it("wires Stripe with the settings, and checks its route against Stripe's secret", async () => {
    const sent: string[] = [];
    const stripe = createAmbaron(
      testEnv({
        PAYMENTS: "stripe",
        STRIPE_SECRET_KEY: "sk_test_abcdefghijklmnop",
        STRIPE_WEBHOOK_SECRET: "whsec_abcdefghijklmnop",
        STRIPE_PRICE_PLUS: "price_Plus1",
      }),
      {
        database,
        fetch: (async (url: unknown, init?: RequestInit) => {
          sent.push(String(url));
          if (String(url).endsWith("/v1/customers")) {
            return new Response(JSON.stringify({ id: "cus_Made1", object: "customer" }));
          }
          sent.push(`customer=${new URLSearchParams(String(init?.body)).get("customer")}`);
          return new Response(
            JSON.stringify({ id: "cs_test_x", url: "https://checkout.stripe.com/c/pay/cs_test_x" }),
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
    await stripe.billing.sealedCheckout(customerId, "key");
    await stripe.billing.sealedCheckout(customerId, "again");
    // The buyer's Stripe customer is made once and stored, and every checkout is for it.
    expect(sent).toEqual([
      "https://api.stripe.com/v1/customers",
      "https://api.stripe.com/v1/checkout/sessions",
      "customer=cus_Made1",
      "https://api.stripe.com/v1/checkout/sessions",
      "customer=cus_Made1",
    ]);
    const unsigned = await stripe.http.request("/webhooks/stripe", { method: "POST", body: "{}" });
    expect(unsigned.status).toBe(400);
  });
});
