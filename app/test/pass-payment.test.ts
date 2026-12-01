// The Buying Pass and its payment (docs/pass.md, rules 1 to 4): the checkout made for the buyer,
// the pass stored before its link is texted, and the pass changed only by what the payment
// provider says when asked, after a signed delivery or in housekeeping, by the rule a plan
// follows. Deliveries are signed by the stand-in exactly as Stripe signs them, and go through the
// same route and checks as Stripe's would.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAmbaron } from "../src/app.js";
import { entitlementsFor } from "../src/billing/entitlements.js";
import type { StoredReach } from "../src/billing/pass-asks.js";
import { countMembers } from "../src/billing/pass-reach.js";
import { OFFER_ASK_AGAIN_MINUTES, Passes, type PassesDeps } from "../src/billing/pass-service.js";
import {
  applyPassAnswer,
  buyerPassOf,
  PAID_ASK_AGAIN_MINUTES,
  passLiveKey,
  readBuyerPass,
  startPassLookup,
} from "../src/billing/pass-store.js";
import { PASS_LINK, passLiveText, passOfferText } from "../src/billing/pass-wording.js";
import { FakePayments } from "../src/billing/payments.js";
import { RECONCILE_AGAIN_MINUTES, RECONCILE_FIRST_MINUTES } from "../src/billing/service.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { dealerSuppressions, passes } from "../src/db/schema/pass.js";
import { actions, billingAccounts, customers, events, runs, searches } from "../src/db/schema.js";
import { ClaimLost, type Scope, systemRun } from "../src/db/scope.js";
import { secretPlaceholder } from "../src/secrets/vault.js";
import { listedDealer } from "./dealer-list-fixtures.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

/** When a pass that went live now is asked about once more (PAID_ASK_AGAIN_MINUTES on). */
const askedAgain = (h: Harness) =>
  new Date(h.clock.now().getTime() + PAID_ASK_AGAIN_MINUTES * 60_000);

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const LINK = secretPlaceholder(PASS_LINK);

/** A model that greets and does nothing else: the pass is offered here by code alone. */
const passScript = replyOnce("hi");

function fake(h: Harness): FakePayments {
  if (!h.ambaron.fakePayments) {
    throw new Error("the harness should have the stand-in payment provider");
  }
  return h.ambaron.fakePayments;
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

const eventId = () => `evt_${randomUUID().replaceAll("-", "")}`;

/** A delivery about one checkout, as Stripe sends one. What it says of payment is never read. */
function checkoutEvent(type: string, sessionId: string, customer: string, id = eventId()) {
  return {
    id,
    type,
    data: {
      object: {
        id: sessionId,
        object: "checkout.session",
        mode: "payment",
        status: "complete",
        payment_status: "paid",
        customer,
        client_reference_id: randomUUID(),
      },
    },
  };
}

async function deliver(h: Harness, event: unknown): Promise<Response> {
  const signed = fake(h).signedDelivery(event, h.clock.now());
  return h.ambaron.http.request("/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signed.signature },
    body: signed.body,
  });
}

async function eventTypes(h: Harness): Promise<string[]> {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx.select({ type: events.type }).from(events).orderBy(events.arrival),
  );
  return rows.map((row) => row.type);
}

const paid = (
  over: Partial<{ amount: number; code: string | null; payment: string | null }> = {},
) => ({
  kind: "paid" as const,
  providerPaymentId: over.payment === undefined ? "pi_Paid1" : over.payment,
  amountPaidCents: over.amount ?? 19_900,
  promotionCode: over.code === undefined ? null : over.code,
  refundedCents: 0,
  disputed: false,
  capturedCents: over.amount ?? 19_900,
});

/**
 * A buyer offered the pass, by the steps start_buying_pass takes once it has decided the buyer may
 * buy one: the earlier checkout settled, then the new one made, stored and texted.
 */
async function offered(h: Harness, zip?: string) {
  const who = await buyer(h, zip);
  const [run] = await who.scope.run((tx) => tx.select({ id: runs.id }).from(runs).limit(1));
  if (!run) {
    throw new Error("no run was kept");
  }
  const conversationId = await who.scope.run((tx) =>
    ensureCustomerConversation(tx, who.customerId),
  );
  expect(await h.ambaron.passes.settleEarlier(who.customerId)).toEqual({ kind: "none" });
  const reach = await reachOfTwo(h);
  const made = await h.ambaron.passes.offer({
    customerId: who.customerId,
    textKey: `offer-${randomUUID()}`,
    runId: run.id,
    conversationId,
    reach,
  });
  if (!("action" in made)) {
    throw new Error("the pass was not offered");
  }
  await h.ambaron.outbox.dispatch(who.scope, made.action.id);
  const checkout = fake(h).passCheckouts.at(-1);
  if (!checkout) {
    throw new Error("no pass checkout was made");
  }
  return { ...who, checkout, reach, bound: FakePayments.customerIdFor(who.customerId) };
}

/**
 * A reach of two dealers on the list that publish a sales email, as the offer is made with: no
 * checkout is made without a reach at or above PASS_REACH_MIN (2 here, the setting's default).
 */
async function reachOfTwo(h: Harness): Promise<StoredReach> {
  const two = [await listedDealer(h), await listedDealer(h)];
  const members = two.map((dealer) => ({
    providerRef: dealer.providerRef,
    dealerId: dealer.id,
    listingId: null,
    settled: true,
  }));
  const found = { dealersFound: 2, floor: false };
  const counts = await systemRun(h.ambaron.db, (tx) => countMembers(tx, members, found));
  expect(counts.reachable).toBe(2);
  return { counts, members, found, at: h.clock.now() };
}

async function timezoneOf(h: Harness, customerId: string): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select({ timezone: customers.timezone }).from(customers).where(eq(customers.id, customerId)),
  );
  return row?.timezone ?? "";
}

describe("a pass offered by code", () => {
  it("is stored offered, for a checkout made for the bound customer, before its text goes out with the sealed link", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId, checkout, bound, reach } = await offered(h);
    expect(checkout.customerRef).toBe(customerId);
    expect(checkout.providerCustomerId).toBe(bound);
    expect(await onlyPass(h, customerId)).toMatchObject({
      status: "offered",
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
    expect(h.messaging.bodies(phone)).toEqual([
      "hi",
      passOfferText(h.ambaron.config, reach.counts).replace(LINK, checkout.url),
    ]);
  });

  it("is refused before the provider is asked when the reach is below PASS_REACH_MIN, and in its transaction when a no given meanwhile takes it below", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, scope } = await buyer(h);
    const [run] = await scope.run((tx) => tx.select({ id: runs.id }).from(runs).limit(1));
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    const input = { customerId, runId: run?.id ?? "", conversationId };
    const reach = await reachOfTwo(h);
    // Below the minimum as worked out: no checkout is made at all.
    const one = { ...reach, counts: { ...reach.counts, reachable: 1, byPublished: 1 } };
    expect(await h.ambaron.passes.offer({ ...input, textKey: "below", reach: one })).toEqual({
      refused: "reach_below_minimum",
      stored: false,
      counts: one.counts,
    });
    expect(fake(h).passCheckouts).toHaveLength(0);
    // At the minimum as worked out, but one of its dealers says no while the checkout is made:
    // counted again in the offer's transaction, it is below, so nothing is stored and the
    // checkout is expired.
    const make = fake(h).createPassCheckout.bind(fake(h));
    fake(h).createPassCheckout = async (asked) => {
      const checkout = await make(asked);
      await systemRun(h.ambaron.db, (tx) =>
        tx.insert(dealerSuppressions).values({
          scope: "dealer",
          dealerId: reach.members[0]?.dealerId ?? "",
          reason: "opt_out",
        }),
      );
      return checkout;
    };
    const refused = await h.ambaron.passes.offer({ ...input, textKey: "meanwhile", reach });
    expect(refused).toMatchObject({ refused: "reach_below_minimum", stored: false });
    expect("counts" in refused && refused.counts).toMatchObject({ reachable: 1, saidNo: 1 });
    expect(fake(h).passCheckouts).toHaveLength(1);
    expect(fake(h).expired).toEqual([fake(h).passCheckouts[0]?.sessionId]);
    expect(await passRows(h, customerId)).toHaveLength(0);
  });

  it("expires the checkout, and stores nothing, when the offer's transaction fails", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, scope } = await buyer(h);
    const [run] = await scope.run((tx) => tx.select({ id: runs.id }).from(runs).limit(1));
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    const reach = await reachOfTwo(h);
    // A claim no event holds: the transaction's first step throws, as it does for a run replaced.
    const lost = { eventId: randomUUID(), attempt: 1, now: () => h.clock.now() };
    await expect(
      h.ambaron.passes.offer({
        customerId,
        textKey: "lost",
        runId: run?.id ?? "",
        conversationId,
        reach,
        claim: lost,
      }),
    ).rejects.toThrow(ClaimLost);
    expect(fake(h).passCheckouts).toHaveLength(1);
    expect(fake(h).expired).toEqual([fake(h).passCheckouts[0]?.sessionId]);
    expect(await passRows(h, customerId)).toHaveLength(0);
  });

  it("is refused, storing nothing, while the buyer has a live pass or another open checkout", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, scope } = await offered(h);
    const [run] = await scope.run((tx) => tx.select({ id: runs.id }).from(runs).limit(1));
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    const again = await h.ambaron.passes.offer({
      customerId,
      textKey: "a second offer",
      runId: run?.id ?? "",
      conversationId,
      reach: await reachOfTwo(h),
    });
    expect(again).toEqual({ refused: "has_open_checkout", stored: false });
    // The checkout made for it was never texted, and is expired at the provider as well.
    const spare = fake(h).passCheckouts.at(-1)?.sessionId ?? "";
    expect(fake(h).expired).toEqual([spare]);
    expect(await passRows(h, customerId)).toHaveLength(1);

    // And while the buyer has a live pass.
    const first = fake(h).passCheckouts[0]?.sessionId ?? "";
    fake(h).passPresent.set(first, paid());
    await deliver(
      h,
      checkoutEvent("checkout.session.completed", first, FakePayments.customerIdFor(customerId)),
    );
    expect((await passRows(h, customerId)).map((row) => row.status)).toEqual(["live"]);
    const whileLive = await h.ambaron.passes.offer({
      customerId,
      textKey: "a third offer",
      runId: run?.id ?? "",
      conversationId,
      reach: await reachOfTwo(h),
    });
    expect(whileLive).toEqual({ refused: "has_live_pass", stored: false });
    expect(fake(h).expired).toEqual([spare, fake(h).passCheckouts.at(-1)?.sessionId]);
    expect(await passRows(h, customerId)).toHaveLength(1);
  });
});

describe("two runs of one event offering the pass", () => {
  it("leaves the checkout the replacement run stored and texted, when the replaced run resumes after it", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId, scope } = await buyer(h);
    const [run] = await scope.run((tx) => tx.select({ id: runs.id }).from(runs).limit(1));
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    // Both runs of the event make the offer under the one key a retry of the event gives.
    const input = {
      customerId,
      textKey: "the event's offer",
      runId: run?.id ?? "",
      conversationId,
      reach: await reachOfTwo(h),
    };
    // The first run stalls just after the provider made its checkout.
    const make = fake(h).createPassCheckout.bind(fake(h));
    let resume: () => void = () => {};
    const stalled = new Promise<void>((done) => {
      resume = done;
    });
    let calls = 0;
    fake(h).createPassCheckout = async (made) => {
      const checkout = await make(made);
      calls += 1;
      if (calls === 1) {
        await stalled;
      }
      return checkout;
    };
    expect(await h.ambaron.passes.settleEarlier(customerId)).toEqual({ kind: "none" });
    const first = h.ambaron.passes.offer(input);
    while (calls === 0) {
      await new Promise((tick) => setTimeout(tick, 1));
    }
    // The replacement makes the same checkout, stores it with its text, and sends it.
    const second = await h.ambaron.passes.offer(input);
    if (!("action" in second)) {
      throw new Error("the replacement's offer was refused");
    }
    await h.ambaron.outbox.dispatch(scope, second.action.id);
    // The first resumes: it finds its own offer stored, and expires nothing.
    resume();
    const resumed = await first;
    expect(resumed).toEqual({ action: expect.objectContaining({ id: second.action.id }) });
    expect(fake(h).passCheckouts).toHaveLength(1);
    expect(fake(h).expired).toEqual([]);
    expect(await onlyPass(h, customerId)).toMatchObject({
      status: "offered",
      providerSessionId: fake(h).passCheckouts[0]?.sessionId,
    });
    expect(h.messaging.bodies(phone)).toHaveLength(2);
    // And the checkout that was texted can still be paid.
    expect(
      await fake(h).presentPass({
        providerCustomerId: FakePayments.customerIdFor(customerId),
        sessionId: fake(h).passCheckouts[0]?.sessionId ?? "",
      }),
    ).toEqual({ kind: "open" });
  });
});

describe("a checkout the provider made", () => {
  /** Offers the pass by code to a buyer, for a checkout the stand-in makes as told. */
  async function offerTo(h: Harness) {
    const who = await buyer(h);
    const [run] = await who.scope.run((tx) => tx.select({ id: runs.id }).from(runs).limit(1));
    const conversationId = await who.scope.run((tx) =>
      ensureCustomerConversation(tx, who.customerId),
    );
    const reach = await reachOfTwo(h);
    const offer = h.ambaron.passes.offer({
      customerId: who.customerId,
      textKey: `offer-${randomUUID()}`,
      runId: run?.id ?? "",
      conversationId,
      reach,
    });
    return { ...who, offer };
  }

  it("is not offered, and is expired at the provider, when its price, its currency, its customer or its mode is not the pass's", async () => {
    const cases: [(fake: FakePayments) => void, string][] = [
      [
        (f) => (f.passPriceCents = 9_900),
        "the pass checkout's price is not the price the offer states",
      ],
      [(f) => (f.passCurrency = "eur"), "the pass checkout is not in US dollars"],
      [
        (f) => {
          const make = f.createPassCheckout.bind(f);
          f.createPassCheckout = async (input) => ({
            ...(await make(input)),
            mode: "subscription",
          });
        },
        "the pass checkout is not a one-time payment",
      ],
      [
        (f) => {
          const make = f.createPassCheckout.bind(f);
          f.createPassCheckout = async (input) => ({
            ...(await make(input)),
            providerCustomerId: "cus_SomeoneElse1",
          });
        },
        "the pass checkout is not for the buyer's provider customer",
      ],
    ];
    for (const [change, words] of cases) {
      const h = harness(database, { script: passScript });
      change(fake(h));
      const { phone, customerId, offer } = await offerTo(h);
      await expect(offer, words).rejects.toThrow(words);
      const made = fake(h).passCheckouts.at(-1)?.sessionId;
      expect(fake(h).expired, words).toEqual([made]);
      expect(await passRows(h, customerId), words).toEqual([]);
      expect(h.messaging.bodies(phone), words).toEqual(["hi"]);
    }
  });
});

describe("a verified delivery about a pass's checkout", () => {
  it("makes the pass live only from Stripe's own answer: a delivery that says paid while Stripe says open changes nothing", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId, checkout, bound } = await offered(h);
    const asked = h.model.requests.length;
    const before = h.messaging.bodies(phone).length;

    const early = await deliver(
      h,
      checkoutEvent("checkout.session.completed", checkout.sessionId, bound),
    );
    expect(await early.json()).toEqual({ status: "received" });
    expect((await onlyPass(h, customerId)).status).toBe("offered");
    expect(h.messaging.bodies(phone)).toHaveLength(before);
    // A pass's event alone: no plan's event for the same delivery.
    expect(await eventTypes(h)).not.toContain("billing.changed");
    expect((await eventTypes(h)).filter((type) => type === "pass.changed")).toHaveLength(1);

    fake(h).passPresent.set(checkout.sessionId, paid({ code: "FRIEND-50​<script>" }));
    const answer = await deliver(
      h,
      checkoutEvent("checkout.session.completed", checkout.sessionId, bound),
    );
    expect(await answer.json()).toEqual({ status: "received" });
    const pass = await onlyPass(h, customerId);
    expect(pass).toMatchObject({
      status: "live",
      providerPaymentId: "pi_Paid1",
      amountPaidCents: 19_900,
      // Cleaned as any label from someone else's system is.
      promotionCode: "FRIEND-50 script",
      // Asked once more a little later, for a delivery that came before the payment was stored.
      reconcileDueAt: askedAgain(h),
    });
    const starts = pass.startsAt as Date;
    expect(pass.boughtAt).toEqual(starts);
    expect((pass.endsAt as Date).getTime() - starts.getTime()).toBe(
      h.ambaron.config.PASS_DAYS * 86_400_000,
    );
    expect(h.messaging.bodies(phone).slice(before)).toEqual([
      passLiveText(pass.endsAt as Date, await timezoneOf(h, customerId), h.ambaron.config),
    ]);
    // No model was asked about either delivery.
    expect(h.model.requests).toHaveLength(asked);
  });

  it("changes nothing and texts nothing twice when the same delivery, or another about the same payment, comes again", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId, checkout, bound } = await offered(h);
    fake(h).passPresent.set(checkout.sessionId, paid());
    const event = checkoutEvent("checkout.session.completed", checkout.sessionId, bound);
    await deliver(h, event);
    const live = await onlyPass(h, customerId);
    expect(live).toMatchObject({ status: "live", reconcileDueAt: askedAgain(h) });
    const texts = h.messaging.bodies(phone).length;
    h.clock.advanceMinutes(1);
    expect(await (await deliver(h, event)).json()).toEqual({ status: "received" });
    // The repeat is dropped by the router, but the route has marked the pass owed and moved its
    // sequence on before that (a known limit, as for a plan): housekeeping's ask settles it.
    const replayed = await onlyPass(h, customerId);
    expect(replayed.lookupSeq).toBe(live.lookupSeq + 1);
    expect(replayed.reconcileDueAt).toEqual(
      new Date(h.clock.now().getTime() + RECONCILE_FIRST_MINUTES * 60_000),
    );
    await deliver(
      h,
      checkoutEvent("checkout.session.async_payment_succeeded", checkout.sessionId, bound),
    );
    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES + 1);
    await h.ambaron.housekeeping();
    const settled = await onlyPass(h, customerId);
    expect(settled).toMatchObject({
      status: "live",
      startsAt: live.startsAt,
      endsAt: live.endsAt,
      reconcileDueAt: null,
    });
    expect(settled.lookupSeq).toBeGreaterThan(replayed.lookupSeq);
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
  });

  it("changes nothing for a delivery with a bad signature, even about a checkout Stripe would answer paid", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId, checkout, bound } = await offered(h);
    fake(h).passPresent.set(checkout.sessionId, paid());
    const before = await onlyPass(h, customerId);
    const texts = h.messaging.bodies(phone).length;
    const event = checkoutEvent("checkout.session.completed", checkout.sessionId, bound);
    const forged = new FakePayments({ webhookSecret: "whsec_not_the_endpoints_secret" });
    const signed = forged.signedDelivery(event, h.clock.now());
    const answer = await h.ambaron.http.request("/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": signed.signature },
      body: signed.body,
    });
    expect(answer.status).toBe(400);
    expect(await onlyPass(h, customerId)).toEqual(before);
    expect(await eventTypes(h)).not.toContain("pass.changed");
    expect(fake(h).passAsked).toEqual([]);
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
  });

  it("is put right by housekeeping when its event fails every time and is dropped", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId, checkout, bound } = await offered(h);
    fake(h).passPresent.set(checkout.sessionId, paid());
    const apply = vi
      .spyOn(h.ambaron.passes, "apply")
      .mockRejectedValue(new Error("the conversation could not be prepared"));
    const event = checkoutEvent("checkout.session.completed", checkout.sessionId, bound);
    expect(await (await deliver(h, event)).json()).toEqual({ status: "received" });
    const [stored] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: events.id }).from(events).where(eq(events.type, "pass.changed")),
    );
    const statusOf = async () => {
      const [row] = await systemRun(h.ambaron.db, (tx) =>
        tx
          .select({ status: events.status })
          .from(events)
          .where(eq(events.id, stored?.id ?? "")),
      );
      return row?.status;
    };
    for (let tries = 0; tries < 5 && (await statusOf()) !== "dropped"; tries += 1) {
      h.clock.advanceMinutes(1);
      await h.ambaron.runner.processWaiting(customerId).catch(() => undefined);
    }
    expect(await statusOf()).toBe("dropped");
    apply.mockRestore();
    expect((await onlyPass(h, customerId)).status).toBe("offered");
    // The mark the webhook left stands: housekeeping asks and applies Stripe's answer, once.
    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES);
    expect((await h.ambaron.housekeeping()).passes).toEqual({ asked: 1, applied: 1, postponed: 0 });
    const pass = await onlyPass(h, customerId);
    expect(pass).toMatchObject({ status: "live", reconcileDueAt: askedAgain(h) });
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      passLiveText(pass.endsAt as Date, await timezoneOf(h, customerId), h.ambaron.config),
    );
  });

  it("raises an event that holds none of the provider's ids, which the buyer's own run could read", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, scope, checkout, bound } = await offered(h);
    fake(h).passPresent.set(checkout.sessionId, paid());
    await deliver(h, checkoutEvent("checkout.session.completed", checkout.sessionId, bound));
    // A second, once the payment's id is on record.
    await deliver(h, checkoutEvent("checkout.session.completed", checkout.sessionId, bound));
    expect((await onlyPass(h, customerId)).providerPaymentId).toBe("pi_Paid1");
    const stored = await scope.run((tx) =>
      tx.select({ payload: events.payload }).from(events).where(eq(events.type, "pass.changed")),
    );
    expect(stored).toHaveLength(2);
    for (const { payload } of stored) {
      expect(payload).toMatchObject({ providerCustomerId: null, providerPaymentId: null });
      const said = JSON.stringify(payload);
      for (const id of [bound, "pi_Paid1", checkout.sessionId]) {
        expect(said).not.toContain(id);
      }
    }
  });

  it("ends an offered pass whose checkout Stripe says expired, and sends nothing", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId, checkout, bound } = await offered(h);
    const texts = h.messaging.bodies(phone).length;
    fake(h).passPresent.set(checkout.sessionId, { kind: "expired" });
    await deliver(h, checkoutEvent("checkout.session.expired", checkout.sessionId, bound));
    expect(await onlyPass(h, customerId)).toMatchObject({
      status: "ended",
      endReason: "checkout_expired",
      reconcileDueAt: null,
    });
    expect((await onlyPass(h, customerId)).endedAt).toBeInstanceOf(Date);
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
    expect(await buyerPassOf(h.ambaron.db, customerId)).toEqual({ kind: "ended" });
  });

  it("lets a delivery about a checkout no pass names go the way it always went", async () => {
    const h = harness(database, { script: passScript });
    const { customerId } = await offered(h);
    const bound = FakePayments.customerIdFor(customerId);
    // A Plus checkout of the same bound customer: a prompt to ask for the plan, as before.
    const plus = checkoutEvent("checkout.session.completed", "cs_test_plus1", bound);
    plus.data.object.mode = "subscription";
    expect(await (await deliver(h, plus)).json()).toEqual({ status: "received" });
    expect(await eventTypes(h)).toContain("billing.changed");
    expect(await eventTypes(h)).not.toContain("pass.changed");
    // An expiry of a checkout no pass names is no prompt for a plan, and is acknowledged.
    const before = (await eventTypes(h)).length;
    expect(
      await (
        await deliver(h, checkoutEvent("checkout.session.expired", "cs_test_nobody", bound))
      ).json(),
    ).toEqual({ status: "ignored" });
    expect(await eventTypes(h)).toHaveLength(before);
    expect((await onlyPass(h, customerId)).status).toBe("offered");
  });

  it("takes a pass a 100%-off code made free as bought, for nothing", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, checkout, bound } = await offered(h);
    fake(h).passPresent.set(
      checkout.sessionId,
      paid({ amount: 0, code: "CREATOR100", payment: null }),
    );
    await deliver(h, checkoutEvent("checkout.session.completed", checkout.sessionId, bound));
    expect(await onlyPass(h, customerId)).toMatchObject({
      status: "live",
      amountPaidCents: 0,
      providerPaymentId: null,
      promotionCode: "CREATOR100",
    });
  });

  it("changes nothing for a checkout that is not the buyer's bound customer's", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, phone } = await buyer(h);
    // A stored pass whose checkout the provider made for someone else's customer.
    const stray = await fake(h).createPassCheckout({
      customerRef: customerId,
      idempotencyKey: "stray",
      providerCustomerId: "cus_SomeoneElse1",
    });
    fake(h).passPresent.set(stray.sessionId, paid());
    await h.ambaron.billing.providerCustomerFor(customerId);
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(passes).values({
        customerId,
        provider: "stand-in",
        providerSessionId: stray.sessionId,
        offeredAt: h.clock.now(),
      }),
    );
    const texts = h.messaging.bodies(phone).length;
    await deliver(
      h,
      checkoutEvent("checkout.session.completed", stray.sessionId, "cus_SomeoneElse1"),
    );
    const pass = await onlyPass(h, customerId);
    expect(pass.status).toBe("offered");
    // Still owed: the refusal is not an answer.
    expect(pass.reconcileDueAt).not.toBeNull();
    expect(h.messaging.bodies(phone)).toHaveLength(texts);
  });
});

describe("a pass through the Stripe adapter, with a fetch of the test's own", () => {
  it("goes live once when Stripe confirms the payment and the promotion code's words cannot be read, keeping Stripe's id for the code", async () => {
    const secret = "whsec_passflowsecret1234";
    const sessionId = "cs_test_passflow1";
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const sessionAnswer = (over: Record<string, unknown>) => ({
      id: sessionId,
      object: "checkout.session",
      mode: "payment",
      customer: "cus_Flow1",
      ...over,
    });
    const promotionAsks: string[] = [];
    const send = (async (url: unknown) => {
      const address = String(url);
      if (address.endsWith("/v1/customers")) {
        return json({ id: "cus_Flow1", object: "customer" });
      }
      if (address.endsWith("/v1/checkout/sessions")) {
        return json(
          sessionAnswer({
            status: "open",
            payment_status: "unpaid",
            payment_intent: null,
            amount_subtotal: 19_900,
            amount_total: 19_900,
            currency: "usd",
            url: `https://checkout.stripe.com/c/pay/${sessionId}`,
          }),
        );
      }
      if (address.includes(`/v1/checkout/sessions/${sessionId}?`)) {
        return json(
          sessionAnswer({
            status: "complete",
            payment_status: "paid",
            // Expanded with its charge, as the adapter asks.
            payment_intent: {
              id: "pi_Flow1",
              latest_charge: {
                id: "ch_Flow1",
                amount: 14_900,
                amount_captured: 14_900,
                amount_refunded: 0,
                refunded: false,
                disputed: false,
              },
            },
            amount_total: 14_900,
            total_details: {
              breakdown: { discounts: [{ discount: { promotion_code: "promo_Flow1" } }] },
            },
          }),
        );
      }
      if (address.includes("/v1/refunds?payment_intent=pi_Flow1")) {
        // The payment's refunds, read beside its state: none.
        return json({ object: "list", data: [], has_more: false });
      }
      if (address.includes("/v1/promotion_codes/")) {
        promotionAsks.push(address);
        // As a restricted key without that permission would be answered, every time.
        return json({ error: { type: "invalid_request_error" } }, 403);
      }
      return json({ error: { type: "invalid_request_error" } }, 404);
    }) as typeof fetch;
    // A buyer of this database's, made by a text through the harness.
    const h = harness(database, { script: passScript });
    const { customerId, scope } = await buyer(h);
    const stripe = createAmbaron(
      loadConfig({
        AMBARON_ENV: "test",
        PUBLIC_BASE_URL: "https://ambaron.test",
        SIGNUP_REQUIRED: "off",
        PAYMENTS: "stripe",
        STRIPE_SECRET_KEY: "sk_test_abcdefghijklmnop",
        STRIPE_WEBHOOK_SECRET: secret,
        STRIPE_PRICE_PLUS: "price_Plus1",
        STRIPE_PUBLISHABLE_KEY: "pk_test_abcdefghijklmnop",
        STRIPE_PRICE_PASS: "price_Pass1",
        PASS_SALES: "on",
      } as NodeJS.ProcessEnv),
      { database, fetch: send },
    );
    const [run] = await scope.run((tx) => tx.select({ id: runs.id }).from(runs).limit(1));
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    const made = await stripe.passes.offer({
      customerId,
      textKey: "offer-through-stripe",
      runId: run?.id ?? "",
      conversationId,
      reach: await reachOfTwo(h),
    });
    expect("action" in made).toBe(true);
    const signer = new FakePayments({ webhookSecret: secret });
    const delivery = async () => {
      const signed = signer.signedDelivery(
        checkoutEvent("checkout.session.completed", sessionId, "cus_Flow1"),
        new Date(),
      );
      return stripe.http.request("/webhooks/stripe", {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": signed.signature },
        body: signed.body,
      });
    };
    expect(await (await delivery()).json()).toEqual({ status: "received" });
    const pass = await onlyPass(h, customerId);
    expect(pass).toMatchObject({
      status: "live",
      provider: "stripe",
      providerPaymentId: "pi_Flow1",
      amountPaidCents: 14_900,
      // Stripe's id for the code, cleaned as every label is, so the sale can be attributed by hand.
      promotionCode: "promo Flow1",
      // This app runs on the real clock: asked once more, later.
      reconcileDueAt: expect.any(Date),
    });
    expect(promotionAsks).toHaveLength(1);
    // Another delivery about the same payment changes nothing and texts nothing more.
    await delivery();
    await stripe.housekeeping();
    const texts = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: actions.id })
        .from(actions)
        .where(eq(actions.idempotencyKey, passLiveKey(pass.id))),
    );
    expect(texts).toHaveLength(1);
    expect((await onlyPass(h, customerId)).startsAt).toEqual(pass.startsAt);
  });
});

describe("the latest ask about a pass", () => {
  it("wins: an answer whose ask has been passed by a later one changes nothing", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, scope, checkout, bound } = await offered(h);
    const pass = await onlyPass(h, customerId);
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    const due = new Date(h.clock.now().getTime() + 60_000);
    const older = await startPassLookup(h.ambaron.db, { passId: pass.id, customerId, due });
    const newer = await startPassLookup(h.ambaron.db, { passId: pass.id, customerId, due });
    if (older === undefined || newer === undefined) {
      throw new Error("an ask did not start");
    }
    const apply = (lookupSeq: number, present: Parameters<typeof applyPassAnswer>[2]["present"]) =>
      applyPassAnswer(h.ambaron.db, h.ambaron.outbox, {
        passId: pass.id,
        customerId,
        sessionId: checkout.sessionId,
        provider: "stand-in",
        providerCustomerId: bound,
        present,
        lookupSeq,
        conversationId,
        settings: h.ambaron.config,
        refunds: [],
        readBegunAt: new Date(),
        refundMarginMinutes: 60,
        again: due,
        now: h.clock.now(),
      });
    // The later ask read "expired"; the earlier one, resuming with an older "paid", is dropped.
    expect((await apply(newer, { kind: "expired" })).applied).toBe(true);
    expect(await apply(older, paid())).toEqual({ applied: false });
    expect(await onlyPass(h, customerId)).toMatchObject({
      status: "ended",
      endReason: "checkout_expired",
    });
    // An answer about another checkout than the row's is never applied to it.
    const again = await startPassLookup(h.ambaron.db, { passId: pass.id, customerId, due });
    expect(
      await applyPassAnswer(h.ambaron.db, h.ambaron.outbox, {
        passId: pass.id,
        customerId,
        sessionId: "cs_test_other",
        provider: "stand-in",
        providerCustomerId: bound,
        present: paid(),
        lookupSeq: again ?? -1,
        conversationId,
        settings: h.ambaron.config,
        refunds: [],
        readBegunAt: new Date(),
        refundMarginMinutes: 60,
        again: due,
        now: h.clock.now(),
      }),
    ).toEqual({ applied: false });
  });

  it("drops a stale answer when a newer ask started and then failed, and leaves the ask owed", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, scope, checkout, bound } = await offered(h);
    const pass = await onlyPass(h, customerId);
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    const due = new Date(h.clock.now().getTime() + 60_000);
    const older = await startPassLookup(h.ambaron.db, { passId: pass.id, customerId, due });
    // A newer ask starts, and the provider then fails it: it applies nothing.
    const newer = await startPassLookup(h.ambaron.db, { passId: pass.id, customerId, due });
    expect(newer).toBe((older ?? 0) + 1);
    // The older ask's answer comes back afterwards, and is not applied.
    expect(
      await applyPassAnswer(h.ambaron.db, h.ambaron.outbox, {
        passId: pass.id,
        customerId,
        sessionId: checkout.sessionId,
        provider: "stand-in",
        providerCustomerId: bound,
        present: paid(),
        lookupSeq: older ?? -1,
        conversationId,
        settings: h.ambaron.config,
        refunds: [],
        readBegunAt: new Date(),
        refundMarginMinutes: 60,
        again: due,
        now: h.clock.now(),
      }),
    ).toEqual({ applied: false });
    expect(await onlyPass(h, customerId)).toMatchObject({
      status: "offered",
      lookupSeq: newer,
      reconcileDueAt: due,
    });
    // Housekeeping's later ask applies what the provider says then.
    fake(h).passPresent.set(checkout.sessionId, paid());
    h.clock.advanceMinutes(2);
    expect((await h.ambaron.housekeeping()).passes).toEqual({ asked: 1, applied: 1, postponed: 0 });
    expect((await onlyPass(h, customerId)).status).toBe("live");
  });

  it("is not applied when the pass's provider is not the connected one, or the buyer's binding changed while the provider was asked", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, scope, checkout, bound } = await offered(h);
    const pass = await onlyPass(h, customerId);
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    const due = new Date(h.clock.now().getTime() + 60_000);
    const answer = async (over: { provider?: string; providerCustomerId?: string }) => {
      const lookupSeq = await startPassLookup(h.ambaron.db, { passId: pass.id, customerId, due });
      return applyPassAnswer(h.ambaron.db, h.ambaron.outbox, {
        passId: pass.id,
        customerId,
        sessionId: checkout.sessionId,
        provider: "stand-in",
        providerCustomerId: bound,
        present: paid(),
        lookupSeq: lookupSeq ?? -1,
        conversationId,
        settings: h.ambaron.config,
        refunds: [],
        readBegunAt: new Date(),
        refundMarginMinutes: 60,
        again: due,
        now: h.clock.now(),
        ...over,
      });
    };
    expect(await answer({ provider: "stripe" })).toEqual({ applied: false });
    expect(await answer({ providerCustomerId: "cus_EarlierBinding1" })).toEqual({ applied: false });
    // The binding replaced between the ask and its answer, as by a move to another provider.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(billingAccounts)
        .set({ providerCustomerId: "cus_NewBinding1" })
        .where(eq(billingAccounts.customerId, customerId)),
    );
    expect(await answer({})).toEqual({ applied: false });
    expect((await onlyPass(h, customerId)).status).toBe("offered");
  });

  it("leaves the pass offered and owed while the provider is down, and housekeeping applies its answer once it is back, with one text", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId, checkout, bound } = await offered(h);
    const texts = h.messaging.bodies(phone).length;
    fake(h).passPresent.set(checkout.sessionId, paid());
    fake(h).failing = true;
    expect(
      (await deliver(h, checkoutEvent("checkout.session.completed", checkout.sessionId, bound)))
        .status,
    ).toBe(200);
    const owed = await onlyPass(h, customerId);
    expect(owed.status).toBe("offered");
    expect(owed.reconcileDueAt).toEqual(
      new Date(h.clock.now().getTime() + RECONCILE_FIRST_MINUTES * 60_000),
    );
    // Still down when housekeeping asks: put off, and nothing changes.
    h.clock.advanceMinutes(RECONCILE_FIRST_MINUTES + 1);
    expect((await h.ambaron.housekeeping()).passes).toEqual({ asked: 1, applied: 0, postponed: 1 });
    expect(await onlyPass(h, customerId)).toMatchObject({
      status: "offered",
      reconcileDueAt: new Date(h.clock.now().getTime() + RECONCILE_AGAIN_MINUTES * 60_000),
    });
    // Back.
    fake(h).failing = false;
    h.clock.advanceMinutes(RECONCILE_AGAIN_MINUTES + 1);
    expect((await h.ambaron.housekeeping()).passes).toEqual({ asked: 1, applied: 1, postponed: 0 });
    expect(await onlyPass(h, customerId)).toMatchObject({
      status: "live",
      reconcileDueAt: askedAgain(h),
    });
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies(phone)).toHaveLength(texts + 1);
  });

  it("asks once more about an offered pass a day after it was offered, so a lost delivery cannot leave a paid pass unlive", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId, checkout } = await offered(h);
    fake(h).passPresent.set(checkout.sessionId, paid());
    h.clock.advanceMinutes(OFFER_ASK_AGAIN_MINUTES - 1);
    expect((await h.ambaron.housekeeping()).passes.asked).toBe(0);
    h.clock.advanceMinutes(2);
    expect((await h.ambaron.housekeeping()).passes).toEqual({ asked: 1, applied: 1, postponed: 0 });
    const pass = await onlyPass(h, customerId);
    expect(pass.status).toBe("live");
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      passLiveText(pass.endsAt as Date, await timezoneOf(h, customerId), h.ambaron.config),
    );
  });

  it("tells onProgress once for each pass it asks about, and a sign that throws changes nothing", async () => {
    const h = harness(database, { script: passScript });
    const { phone, customerId, checkout } = await offered(h);
    fake(h).passPresent.set(checkout.sessionId, paid());
    const deps = (h.ambaron.passes as unknown as { deps: PassesDeps }).deps;
    const onProgress = vi.fn(() => {
      throw new Error("a sign that fails");
    });
    const own = new Passes({ ...deps, onProgress });
    h.clock.advanceMinutes(OFFER_ASK_AGAIN_MINUTES + 1);
    expect(await own.reconcile()).toEqual({ asked: 1, applied: 1, postponed: 0 });
    expect(onProgress).toHaveBeenCalledTimes(1);
    const pass = await onlyPass(h, customerId);
    expect(pass.status).toBe("live");
    expect(h.messaging.bodies(phone).at(-1)).toBe(
      passLiveText(pass.endsAt as Date, await timezoneOf(h, customerId), h.ambaron.config),
    );
  });

  it("asks again a day on about a checkout still open, and ends it once Stripe says it expired", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, checkout } = await offered(h);
    h.clock.advanceMinutes(OFFER_ASK_AGAIN_MINUTES + 1);
    await h.ambaron.housekeeping();
    expect(await onlyPass(h, customerId)).toMatchObject({
      status: "offered",
      reconcileDueAt: new Date(h.clock.now().getTime() + OFFER_ASK_AGAIN_MINUTES * 60_000),
    });
    fake(h).passPresent.set(checkout.sessionId, { kind: "expired" });
    h.clock.advanceMinutes(OFFER_ASK_AGAIN_MINUTES + 1);
    await h.ambaron.housekeeping();
    expect(await onlyPass(h, customerId)).toMatchObject({
      status: "ended",
      endReason: "checkout_expired",
    });
  });
});

describe("the one place that says whether a buyer has a pass", () => {
  it("gives outreach for a live pass, read on the database's clock, and none at its end, after it, or with no pass", async () => {
    const h = harness(database, { script: passScript });
    const { customerId, scope, checkout, bound } = await offered(h);
    const settings = h.ambaron.config;
    // A checkout not yet paid is no pass.
    expect(await buyerPassOf(h.ambaron.db, customerId)).toEqual({ kind: "none" });
    fake(h).passPresent.set(checkout.sessionId, paid());
    await deliver(h, checkoutEvent("checkout.session.completed", checkout.sessionId, bound));
    // Inside the buyer's own run, under the run role's grants, as well as for the owner.
    for (const read of [
      () => scope.run((tx) => readBuyerPass(tx, customerId)),
      () => buyerPassOf(h.ambaron.db, customerId),
    ]) {
      const pass = await read();
      expect(pass.kind).toBe("live");
      expect(entitlementsFor("free", settings, pass).outreach).toBe("pass");
      expect(entitlementsFor("plus", settings, pass).outreach).toBe("pass");
    }
    // Read at its very end: the end set to the transaction's own start, and read in it. The
    // clock is read at the statement (clock_timestamp()), not at the transaction's start, so a
    // transaction that began before the end and read after it sees the pass over.
    const atEnd = await systemRun(h.ambaron.db, async (tx) => {
      await tx
        .update(passes)
        .set({ endsAt: sql`now()` })
        .where(and(eq(passes.customerId, customerId), eq(passes.status, "live")));
      return readBuyerPass(tx, customerId);
    });
    expect(atEnd.kind).toBe("live");
    expect(atEnd.kind === "live" && atEnd.asOf.getTime() >= atEnd.endsAt.getTime()).toBe(true);
    expect(entitlementsFor("free", settings, atEnd).outreach).toBe("none");
    // And after it, in a later transaction.
    expect(
      entitlementsFor("free", settings, await buyerPassOf(h.ambaron.db, customerId)).outreach,
    ).toBe("none");
  });
});

describe("the text that says a pass is live", () => {
  it("names the pass's last day on the buyer's own clock", () => {
    const settings = { PASS_PRICE_DOLLARS: 199, PASS_DAYS: 90 };
    // 03:00 on 28 February in London is still 27 February in Miami and in Los Angeles.
    const ends = new Date("2027-02-28T03:00:00Z");
    expect(passLiveText(ends, "America/New_York", settings)).toBe(
      "Your Buying Pass is live until February 27. Before I email any dealer, I'll text you the first email to approve.",
    );
    expect(passLiveText(ends, "America/Los_Angeles", settings)).toContain("until February 27.");
    expect(passLiveText(ends, "Europe/London", settings)).toContain("until February 28.");
    // A clock that cannot be read is the default one.
    expect(passLiveText(ends, "Not/AZone", settings)).toContain("until February 27.");
    // A pass of more than ten months names the year too.
    expect(passLiveText(ends, "America/New_York", { ...settings, PASS_DAYS: 365 })).toContain(
      "until February 27, 2027.",
    );
  });

  it("offers the pass with the reach first, and the price and length the settings give", () => {
    const two = {
      dealersWithCar: 2,
      dealersWithCarFloor: false,
      dealersLooked: 2,
      reachable: 2,
      byAgreed: 0,
      byPublished: 2,
      notReachable: 0,
      saidNo: 0,
      notKnown: 0,
    };
    expect(passOfferText({ PASS_PRICE_DOLLARS: 199, PASS_DAYS: 90 }, two)).toBe(
      `I found 2 Florida dealers with a car that matches your search. I can email 2 of them, because they publish a sales email. With a Buying Pass I email dealers I can reach for you, ask for their out-the-door prices in writing, and negotiate. Dealers don't get your name or number until you accept a quote. It's $199 once and lasts 90 days or until you buy a car. Start here: ${LINK}`,
    );
    expect(passOfferText({ PASS_PRICE_DOLLARS: 1250, PASS_DAYS: 1 }, two)).toContain(
      "It's $1,250 once and lasts 1 day or until you buy a car.",
    );
    // Nothing a pass does not promise.
    for (const words of [
      "refund",
      "guarantee",
      "save",
      "saving",
      "quotes from",
      "within",
      "hours",
    ]) {
      expect(
        passOfferText({ PASS_PRICE_DOLLARS: 199, PASS_DAYS: 90 }, two).toLowerCase(),
      ).not.toContain(words);
    }
  });
});
