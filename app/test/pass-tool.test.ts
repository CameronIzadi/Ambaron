// The tool that sells the Buying Pass, start_buying_pass (docs/pass.md, rules 4 to 6): who may
// buy one, decided by code from stored rows; one open checkout at a time; the link sealed and
// put in at send time; and the runs that are never offered it. The reach shown before paying is
// tested in test/pass-reach.test.ts: here PASS_REACH_MIN is 0, so the pass is offered whatever
// the stand-in's dealers can be reached by.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { executeTool, type ToolContext, toolMarks, toolsFor } from "../src/agent/tools.js";
import { isFloridaZip } from "../src/billing/pass-florida.js";
import { OFFER_ASK_AGAIN_MINUTES } from "../src/billing/pass-service.js";
import {
  PASS_EARLIER_UNCHECKED,
  PASS_NEEDS_SEARCH,
  PASS_NOT_ON_SALE,
  PASS_PROCESSING,
} from "../src/billing/pass-tools.js";
import {
  PASS_LINK,
  passLiveText,
  passNotInStateText,
  passNotOnSaleText,
  passOfferText,
} from "../src/billing/pass-wording.js";
import { FakePayments } from "../src/billing/payments.js";
import type { Database } from "../src/db/client.js";
import { passAsks, passes } from "../src/db/schema/pass.js";
import { customers, messages, runSteps, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { secretPlaceholder } from "../src/secrets/vault.js";
import {
  byBuyerText,
  everythingTheModelSaw,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  toolOutputs,
} from "./helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const LINK = secretPlaceholder(PASS_LINK);
const ASK = "please contact dealers for me";
/** The pass is offered whatever the reach: these tests are about the checkout. */
const OFFER_ANYWAY = { PASS_REACH_MIN: "0" };

/** The offer as it was texted: the reach stored with the buyer's ask, then the fixed words. */
async function offerTextFor(h: Harness, customerId: string): Promise<string> {
  const [ask] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passAsks).where(eq(passAsks.customerId, customerId)),
  );
  if (!ask || ask.reachAt === null) {
    throw new Error("no reach was recorded with the ask");
  }
  return passOfferText(h.ambaron.config, {
    dealersWithCar: ask.dealersWithCar ?? 0,
    dealersWithCarFloor: ask.dealersWithCarFloor === true,
    dealersLooked: ask.dealersLooked ?? 0,
    reachable: ask.reachable ?? 0,
    byAgreed: ask.byAgreed ?? 0,
    byPublished: ask.byPublished ?? 0,
    notReachable: ask.notReachable ?? 0,
    saidNo: ask.saidNo ?? 0,
    notKnown: ask.notKnown ?? 0,
  });
}

async function askOf(h: Harness, customerId: string) {
  const [ask] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passAsks).where(eq(passAsks.customerId, customerId)),
  );
  return ask;
}

/** A model that greets, calls the pass's tool when asked, and stops once the tool has answered. */
const passScript = byBuyerText(
  {
    [ASK]: (_request, outputs) =>
      outputs.length === 0 ? [call("start_buying_pass", {})] : undefined,
  },
  (_request, outputs) =>
    outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

function fake(h: Harness): FakePayments {
  if (!h.ambaron.fakePayments) {
    throw new Error("the harness should have the stand-in payment provider");
  }
  return h.ambaron.fakePayments;
}

/** What the tools answered the model in this harness so far, oldest first. */
function passOutputs(h: Harness): Record<string, unknown>[] {
  return h.model.requests.flatMap((request) => toolOutputs(request));
}

/** A buyer who has been greeted, with a saved search around this ZIP code, or none. */
async function buyer(
  h: Harness,
  zip: string | null = "33101",
): Promise<{ phone: string; customerId: string; scope: Scope }> {
  const phone = newPhone();
  await h.text(phone, "hello");
  const scope = await h.scopeFor(phone);
  if (zip) {
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(searches).values({
        customerId: scope.customerId,
        status: "active",
        makes: ["Honda"],
        models: ["CR-V"],
        postalCode: zip,
      }),
    );
  }
  return { phone, customerId: scope.customerId, scope };
}

async function passRows(h: Harness, customerId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passes).where(eq(passes.customerId, customerId)).orderBy(passes.offeredAt),
  );
}

async function onlyPass(h: Harness, customerId: string) {
  const rows = await passRows(h, customerId);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (!row) {
    throw new Error("no pass was stored");
  }
  return row;
}

const paid = () => ({
  kind: "paid" as const,
  providerPaymentId: "pi_Paid1",
  amountPaidCents: 19_900,
  promotionCode: null,
  refundedCents: 0,
  disputed: false,
  capturedCents: 19_900,
});

/** A buyer offered the pass through the tool, with the checkout the stand-in made. */
async function offered(h: Harness, zip?: string) {
  const who = await buyer(h, zip);
  await h.text(who.phone, ASK);
  const checkout = fake(h).passCheckouts.at(-1);
  if (!checkout) {
    throw new Error("no pass checkout was made");
  }
  return { ...who, checkout, bound: FakePayments.customerIdFor(who.customerId) };
}

describe("start_buying_pass", () => {
  it("makes one checkout for the bound customer, stores the pass offered before the link goes out, and texts the fixed words with a link that no stored message, step or model holds", async () => {
    const h = harness(database, { script: passScript, settings: OFFER_ANYWAY });
    // At the send boundary: what is stored at the moment the text with the link is handed to
    // the texting provider.
    const atSend: { session: string | undefined; rows: { status: string; session: string }[] }[] =
      [];
    h.messaging.whileSending = async (message) => {
      if (!message.body.includes(`https://${fake(h).host}/pass/`)) {
        return;
      }
      const rows = await systemRun(h.ambaron.db, (tx) =>
        tx.select({ status: passes.status, session: passes.providerSessionId }).from(passes),
      );
      atSend.push({ session: /\/pass\/(\S+)/.exec(message.body)?.[1], rows });
    };
    const { phone, customerId, scope, checkout, bound } = await offered(h);
    expect(atSend).toHaveLength(1);
    expect(atSend[0]?.session).toBe(checkout.sessionId);
    expect(atSend[0]?.rows).toContainEqual({ status: "offered", session: checkout.sessionId });
    expect(fake(h).passCheckouts).toHaveLength(1);
    expect(checkout.customerRef).toBe(customerId);
    expect(checkout.providerCustomerId).toBe(bound);
    const pass = await onlyPass(h, customerId);
    expect(pass).toMatchObject({
      status: "offered",
      endReason: null,
      provider: "stand-in",
      providerSessionId: checkout.sessionId,
      offeredAt: h.clock.now(),
      // Asked about again a day and an hour on if nothing has been heard: after the 24 hours a
      // checkout lasts at the provider.
      reconcileDueAt: new Date(h.clock.now().getTime() + OFFER_ASK_AGAIN_MINUTES * 60_000),
      boughtAt: null,
      startsAt: null,
      endsAt: null,
    });
    const offer = await offerTextFor(h, customerId);
    expect(offer).toMatch(/^I found \d+ Florida dealers? with a car that matches your search\./);
    expect(h.messaging.bodies(phone)).toEqual(["hi", offer.replace(LINK, checkout.url)]);
    expect(await askOf(h, customerId)).toMatchObject({
      outcome: "offered",
      zip: "33101",
      state: "FL",
      asks: 1,
    });
    expect(passOutputs(h)).toContainEqual(expect.objectContaining({ ok: true, status: "sent" }));
    const out = await scope.run((tx) =>
      tx.select({ body: messages.body }).from(messages).where(eq(messages.direction, "out")),
    );
    expect(out.map((row) => row.body)).toEqual(["hi", offer]);
    const steps = await scope.run((tx) => tx.select().from(runSteps));
    expect(steps.some((step) => step.toolName === "start_buying_pass")).toBe(true);
    for (const seen of [
      JSON.stringify(steps),
      JSON.stringify(out),
      everythingTheModelSaw(h.model),
    ]) {
      expect(seen).not.toContain(fake(h).host);
      expect(seen).not.toContain(checkout.sessionId);
    }
  });

  it("offers nothing and makes no checkout to a buyer with no search, one outside Florida, or while pass sales are off, and texts and records the last two", async () => {
    const h = harness(database, { script: passScript, settings: OFFER_ANYWAY });
    const noSearch = await buyer(h, null);
    await h.text(noSearch.phone, ASK);
    expect(passOutputs(h).at(-1)).toEqual(PASS_NEEDS_SEARCH);
    expect(h.messaging.bodies(noSearch.phone)).toEqual(["hi"]);
    expect(await askOf(h, noSearch.customerId)).toBeUndefined();
    const georgia = await buyer(h, "30303");
    await h.text(georgia.phone, ASK);
    // The armed forces' codes are not Florida's, though they sit among Florida's numbers.
    const military = await buyer(h, "34002");
    await h.text(military.phone, ASK);
    expect(h.messaging.bodies(georgia.phone)).toEqual(["hi", passNotInStateText("GA")]);
    expect(passNotInStateText("GA")).toBe(
      "The Buying Pass isn't available in Georgia yet: for now it's only for buyers in Florida. I've put you on the list for it.",
    );
    expect(await askOf(h, georgia.customerId)).toMatchObject({
      outcome: "not_in_state",
      state: "GA",
      zip: "30303",
      reachAt: null,
      dealersWithCar: null,
    });
    expect((await askOf(h, military.customerId))?.outcome).toBe("not_in_state");
    expect(h.messaging.bodies(military.phone).at(-1)).toBe(
      passNotInStateText((await askOf(h, military.customerId))?.state),
    );
    expect(passOutputs(h)).toContainEqual(
      expect.objectContaining({
        ok: true,
        status: "sent",
        note: expect.stringContaining("not in their state yet"),
      }),
    );
    expect(fake(h).passCheckouts).toEqual([]);
    // Nothing was looked up for them: no listings query, no lookup.
    expect(h.ambaron.fakeListings?.queries).toEqual([]);
    for (const who of [noSearch, georgia, military]) {
      expect(await passRows(h, who.customerId)).toEqual([]);
    }

    const off = harness(database, { script: passScript, settings: { PASS_SALES: "off" } });
    const floridian = await buyer(off, "33101");
    await off.text(floridian.phone, ASK);
    expect(off.messaging.bodies(floridian.phone)).toEqual(["hi", passNotOnSaleText()]);
    expect(await askOf(off, floridian.customerId)).toMatchObject({
      outcome: "not_on_sale",
      state: "FL",
      reachAt: null,
    });
    expect(off.ambaron.fakePayments?.passCheckouts).toEqual([]);
    expect(off.ambaron.fakePayments?.customersAsked).toEqual([]);
    expect(off.ambaron.fakeListings?.queries).toEqual([]);
    expect(await passRows(off, floridian.customerId)).toEqual([]);
    // Outside Florida with sales off, the state's words, recorded as such.
    const ohio = await buyer(off, "43004");
    await off.text(ohio.phone, ASK);
    expect(off.messaging.bodies(ohio.phone).at(-1)).toBe(passNotInStateText("OH"));
    expect((await askOf(off, ohio.customerId))?.outcome).toBe("not_in_state");
  });

  it("expires an open checkout at the provider before it makes a second, so never two can be paid", async () => {
    const h = harness(database, { script: passScript, settings: OFFER_ANYWAY });
    const { phone, customerId, checkout } = await offered(h);
    h.clock.advanceMinutes(10);
    await h.text(phone, ASK);
    expect(fake(h).expired).toEqual([checkout.sessionId]);
    expect(fake(h).passCheckouts).toHaveLength(2);
    const [first, second] = await passRows(h, customerId);
    expect(first).toMatchObject({
      providerSessionId: checkout.sessionId,
      status: "ended",
      endReason: "checkout_expired",
      reconcileDueAt: null,
    });
    expect(second).toMatchObject({
      providerSessionId: fake(h).passCheckouts[1]?.sessionId,
      status: "offered",
    });
    expect(h.messaging.bodies(phone)).toHaveLength(3);
  });

  it("makes no new checkout when the earlier one was paid, and makes the pass live with its one text", async () => {
    const h = harness(database, { script: passScript, settings: OFFER_ANYWAY });
    const { phone, customerId, checkout } = await offered(h);
    // Paid, and no delivery has come yet.
    fake(h).passPresent.set(checkout.sessionId, paid());
    await h.text(phone, ASK);
    expect(fake(h).passCheckouts).toHaveLength(1);
    expect(fake(h).expired).toEqual([]);
    const pass = await onlyPass(h, customerId);
    expect(pass.status).toBe("live");
    const timezone = await timezoneOf(h, customerId);
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      passLiveText(pass.endsAt as Date, timezone, h.ambaron.config),
    );
    expect(passOutputs(h).at(-1)).toMatchObject({ ok: true, status: "sent" });
    // And a pass that is live is not offered again, in words that carry its end.
    await h.text(phone, ASK);
    expect(passOutputs(h).at(-1)).toEqual({
      ok: false,
      error: expect.stringMatching(
        /^the buyer already has a live Buying Pass, until [A-Z][a-z]+ \d{1,2}\. Do not offer another\.$/,
      ),
    });
    expect(fake(h).passCheckouts).toHaveLength(1);
    expect(h.messaging.bodies(phone)).toHaveLength(3);
  });

  it("makes no new checkout while a payment is still going through, or when the earlier checkout cannot be read or expired", async () => {
    const h = harness(database, { script: passScript, settings: OFFER_ANYWAY });
    const processing = await offered(h);
    fake(h).passPresent.set(processing.checkout.sessionId, { kind: "processing" });
    await h.text(processing.phone, ASK);
    expect(passOutputs(h).at(-1)).toEqual(PASS_PROCESSING);

    const unread = await offered(h);
    fake(h).passPresent.delete(unread.checkout.sessionId);
    await h.text(unread.phone, ASK);
    expect(passOutputs(h).at(-1)).toEqual(PASS_EARLIER_UNCHECKED);

    const stuck = await offered(h);
    fake(h).expireCheckout = async () => {
      throw new Error("the provider refused to expire it");
    };
    await h.text(stuck.phone, ASK);
    expect(passOutputs(h).at(-1)).toEqual(PASS_EARLIER_UNCHECKED);

    expect(fake(h).passCheckouts).toHaveLength(3);
    for (const who of [processing, unread, stuck]) {
      expect((await onlyPass(h, who.customerId)).status).toBe("offered");
    }
  });
});

async function timezoneOf(h: Harness, customerId: string): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select({ timezone: customers.timezone }).from(customers).where(eq(customers.id, customerId)),
  );
  return row?.timezone ?? "";
}

describe("who may buy a pass", () => {
  it("is a buyer whose five-digit ZIP code the Florida table or the zipcodes package places in Florida, and no one else (through the tool: test/pass-decision.test.ts)", () => {
    for (const zip of ["32003", "32099", "33101", "33480", "34102", "34997", "32399"]) {
      expect(isFloridaZip(zip), zip).toBe(true);
    }
    for (const zip of [
      // Another state's.
      "30303",
      "31999",
      "35001",
      // The armed forces' (APO and FPO, the Americas), among Florida's numbers.
      "34002",
      // Codes with a Florida prefix that have not been assigned.
      "34301",
      "34501",
      "34801",
      "33998",
      "32098",
      // Not a five-digit code.
      "3310",
      "331011",
      "33l01",
      " 33101",
      "",
    ]) {
      expect(isFloridaZip(zip), zip).toBe(false);
    }
  });

  it("is decided by the most recent search that has not ended or been replaced", async () => {
    const h = harness(database, { script: passScript, settings: OFFER_ANYWAY });
    const { phone, customerId } = await buyer(h, "30303");
    // Newer searches in Florida that ended, or were replaced, decide nothing.
    for (const status of ["ended", "replaced"] as const) {
      await systemRun(h.ambaron.db, (tx) =>
        tx.insert(searches).values({
          customerId,
          status,
          postalCode: "33101",
          createdAt: new Date(Date.now() + 60_000),
          endedAt: new Date(),
        }),
      );
    }
    await h.text(phone, ASK);
    expect((await askOf(h, customerId))?.outcome).toBe("not_in_state");
    // A newer one that is paused does.
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(searches).values({
        customerId,
        status: "paused",
        postalCode: "33101",
        createdAt: new Date(Date.now() + 120_000),
      }),
    );
    await h.text(phone, ASK);
    expect(passOutputs(h).at(-1)).toMatchObject({ ok: true, status: "sent" });
  });
});

describe("the search a pass is sold by", () => {
  it("is never a pending one, whose read-back has not gone out to the buyer", async () => {
    const h = harness(database, { script: passScript, settings: OFFER_ANYWAY });
    const { phone, customerId } = await buyer(h, null);
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(searches).values({ customerId, status: "pending", postalCode: "33101" }),
    );
    await h.text(phone, ASK);
    expect(passOutputs(h).at(-1)).toEqual(PASS_NEEDS_SEARCH);
    // A Georgia search that was read back decides, though a newer pending one is in Florida.
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(searches).values({
        customerId,
        status: "active",
        postalCode: "30303",
        createdAt: new Date(Date.now() - 60_000),
      }),
    );
    await h.text(phone, ASK);
    expect((await askOf(h, customerId))?.outcome).toBe("not_in_state");
    expect(fake(h).passCheckouts).toEqual([]);
  });
});

describe("who is offered start_buying_pass", () => {
  it("is a run the buyer's own text started, and no run of outside content, an alert, a timer or a dealer, and it is not marked as acting", async () => {
    expect(toolsFor("customer").map((tool) => tool.name)).toContain("start_buying_pass");
    for (const trust of ["third_party", "system", "alert", "dealer"] as const) {
      expect(toolsFor(trust, { payOnBehalf: true }).map((tool) => tool.name)).not.toContain(
        "start_buying_pass",
      );
      expect(
        await executeTool(
          { trust, toolErrors: [] } as unknown as ToolContext,
          "start_buying_pass",
          "{}",
        ),
      ).toEqual({ ok: false, error: 'the tool "start_buying_pass" is not available in this run' });
    }
    expect(toolMarks().find((mark) => mark.name === "start_buying_pass")?.acts).toBe(false);
  });

  it("takes no argument a model could use to change who pays, what is paid or who may buy: only which of the buyer's searches", async () => {
    const spec = toolsFor("customer").find((tool) => tool.name === "start_buying_pass");
    const parameters = spec?.parameters as { properties: object } | undefined;
    expect(Object.keys(parameters?.properties ?? {})).toEqual(["search"]);
    const ctx = {
      trust: "customer",
      toolErrors: [],
      passes: undefined,
      scope: {
        customerId: randomUUID(),
        run: async () => {
          throw new Error("reached the database");
        },
      },
    } as unknown as ToolContext;
    for (const args of [
      '{"price_cents":0}',
      '{"customer_id":"x"}',
      '{"zip":"33101"}',
      '{"search":"my newest one"}',
      '{"search":12}',
    ]) {
      expect(await executeTool(ctx, "start_buying_pass", args), args).toMatchObject({
        ok: false,
        error: expect.stringContaining("invalid arguments"),
      });
    }
    // As the real model sends it, with the search left out as null or the all-zeros id: refused
    // here, before any provider or the database is reached, because nothing of the pass is wired.
    for (const args of [
      "{}",
      '{"search":null}',
      '{"search":"00000000-0000-0000-0000-000000000000"}',
    ]) {
      expect(await executeTool(ctx, "start_buying_pass", args), args).toEqual(PASS_NOT_ON_SALE);
    }
  });
});
