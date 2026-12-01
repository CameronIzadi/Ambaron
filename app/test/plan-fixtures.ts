// What the tests of the plan of first emails share (docs/pass.md, "The plan and the one
// approval"): an app with the dealer channel's stand-in, a buyer with a live pass, dealers with
// cars of the buyer's search, a reach the test gives or stores with the buyer's ask, and a dealer's
// quote stored by code. Every dealer, buyer, address and car here is invented.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { expect } from "vitest";
import type { Script } from "../src/agent/models/scripted.js";
import { type ReachCounts, recordPassAsk } from "../src/billing/pass-asks.js";
import { PassPlans } from "../src/billing/pass-plan.js";
import type { ReachResult } from "../src/billing/pass-reach.js";
import type { Database } from "../src/db/client.js";
import { passes, passPlanDealers, passPlans, type ReachMember } from "../src/db/schema/pass.js";
import { actions, events, listings, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { QuoteStore } from "../src/dealers/quote-store.js";
import type { DealerRow } from "../src/dealers/reach.js";
import { openThread } from "../src/dealers/threads.js";
import { timerSettingsFrom } from "../src/timers/settings.js";
import { listedDealer } from "./dealer-list-fixtures.js";
import { type Harness, harness, newPhone } from "./helpers.js";
import { newVin } from "./listing-fixtures.js";
import { type Buyer, bought } from "./pass-helpers.js";
import { addInbound, NOW, PRINTED, PRINTED_TOTAL, QUOTE_TEXT } from "./quote-fixtures.js";

export const DOMAIN = "deals.example.org";

/** An app with the dealer channel's stand-in on, so plans are made. */
export function planApp(
  database: Database,
  script: Script,
  settings: Record<string, string> = {},
): Harness {
  return harness(database, {
    script,
    settings: { DEALER_EMAIL: "stand-in", DEALER_EMAIL_DOMAIN: DOMAIN, ...settings },
  });
}

export interface PlanBuyer {
  phone: string;
  customerId: string;
  scope: Scope;
  searchId: string;
  passId: string;
}

/** A buyer who texted, with a search around Miami Beach and a live pass that started an hour ago. */
export async function planBuyer(h: Harness, amountCents = 19_900): Promise<PlanBuyer> {
  const phone = newPhone();
  await h.text(phone, "hello");
  const scope = await h.scopeFor(phone);
  return systemRun(h.ambaron.db, async (tx) => {
    const [search] = await tx
      .insert(searches)
      .values({
        customerId: scope.customerId,
        status: "active",
        makes: ["Honda"],
        models: ["CR-V"],
        postalCode: "33139",
      })
      .returning({ id: searches.id });
    const [pass] = await tx
      .insert(passes)
      .values({
        customerId: scope.customerId,
        provider: "stand-in",
        providerSessionId: `cs_plan_${randomUUID().replaceAll("-", "")}`,
        offeredAt: new Date(),
        status: "live",
        boughtAt: sql`now() - interval '1 hour'`,
        startsAt: sql`now() - interval '1 hour'`,
        endsAt: sql`now() + interval '89 days'`,
        amountPaidCents: amountCents,
        providerPaymentId: amountCents > 0 ? `pi_${randomUUID().slice(0, 12)}` : null,
      })
      .returning({ id: passes.id });
    return {
      phone,
      customerId: scope.customerId,
      scope,
      searchId: search?.id ?? "",
      passId: pass?.id ?? "",
    };
  });
}

/** A dealer on the list that publishes a sales email, with a car of the buyer's search. */
export async function dealerWithCar(
  h: Harness,
  buyer: { customerId: string; searchId: string },
  over: Partial<typeof listings.$inferInsert> & { dealer?: DealerRow } = {},
): Promise<{ dealer: DealerRow; listingId: string; member: ReachMember }> {
  const { dealer: given, ...car } = over;
  const dealer = given ?? (await listedDealer(h));
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(listings)
      .values({
        customerId: buyer.customerId,
        searchId: buyer.searchId,
        provider: "stand-in",
        providerRef: `car-${randomUUID().slice(0, 8)}`,
        vin: newVin(),
        year: 2023,
        make: "Honda",
        model: "CR-V",
        trim: "EX-L",
        price: 27_000,
        dealerRef: dealer.providerRef,
        dealerName: dealer.name,
        dealerState: "FL",
        origin: "reach",
        expiresAt: new Date(Date.now() + 7 * 86_400_000),
        ...car,
      })
      .returning({ id: listings.id }),
  );
  const listingId = row?.id ?? "";
  return {
    dealer,
    listingId,
    member: { providerRef: dealer.providerRef, dealerId: dealer.id, listingId, settled: true },
  };
}

export const NO_COUNTS: ReachCounts = {
  dealersWithCar: 0,
  dealersWithCarFloor: false,
  dealersLooked: 0,
  reachable: 0,
  byAgreed: 0,
  byPublished: 0,
  notReachable: 0,
  saidNo: 0,
  notKnown: 0,
};

export const counted = (h: Harness, members: ReachMember[]): ReachResult => ({
  kind: "counted",
  counts: {
    ...NO_COUNTS,
    dealersWithCar: members.length,
    dealersLooked: members.length,
    reachable: members.length,
    byPublished: members.length,
  },
  members,
  found: { dealersFound: members.length, floor: false },
  at: h.clock.now(),
});

/** The plans of first emails with a reach the test gives, as the app builds them otherwise. */
export function plansWith(h: Harness, reach: () => Promise<ReachResult>): PassPlans {
  return new PassPlans({
    db: h.ambaron.db,
    outbox: h.ambaron.outbox,
    approvals: h.ambaron.approvals,
    clock: h.clock,
    settings: h.ambaron.config,
    timerSettings: timerSettingsFrom(h.ambaron.config),
    reach,
  });
}

/** The reach the app's own plans count again: stored with the buyer's ask, as an offer leaves it. */
export async function storeReach(
  h: Harness,
  buyer: { customerId: string; searchId: string },
  members: ReachMember[],
) {
  const reach = counted(h, members);
  if (reach.kind !== "counted") {
    throw new Error("counted");
  }
  await recordPassAsk(h.ambaron.db, {
    customerId: buyer.customerId,
    searchId: buyer.searchId,
    zip: "33139",
    outcome: "offered",
    key: `ask-${randomUUID()}`,
    arrival: 1,
    at: h.clock.now(),
    reach: { counts: reach.counts, members: reach.members, found: reach.found, at: reach.at },
  });
}

export async function planRows(h: Harness, planId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(passPlanDealers)
      .where(eq(passPlanDealers.planId, planId))
      .orderBy(passPlanDealers.position),
  );
}

export async function planOf(h: Harness, planId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passPlans).where(eq(passPlans.id, planId)),
  );
  return row;
}

export async function plansOfPass(h: Harness, passId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passPlans).where(eq(passPlans.passId, passId)).orderBy(passPlans.madeAt),
  );
}

export async function actionOf(h: Harness, id: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(actions).where(eq(actions.id, id)),
  );
  return row;
}

export async function emailsOf(h: Harness, customerId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(actions)
      .where(and(eq(actions.customerId, customerId), eq(actions.kind, "email.send"))),
  );
}

/** Makes a plan and sends it for approval, as the payment's path does, and dispatches its text. */
export async function madeAndSent(h: Harness, plans: PassPlans, buyer: PlanBuyer) {
  const made = await plans.make(buyer.customerId, { asked: false });
  if (made.kind !== "made") {
    throw new Error(`no plan was made: ${made.kind}`);
  }
  const sent = await plans.send(buyer.customerId, made.planId, { asked: false });
  if (sent.kind !== "recorded") {
    throw new Error(`the plan was not sent: ${sent.kind}`);
  }
  await h.ambaron.outbox.dispatch(buyer.scope, sent.text.id);
  return { ...made, text: sent.text };
}

export const tokenIn = (body: string | undefined) =>
  /\/a\/([A-Za-z0-9_-]+)/.exec(body ?? "")?.[1] ?? "";
export const tap = (h: Harness, token: string) =>
  h.ambaron.http.request(`/a/${token}`, { method: "POST" });

/** A bought pass whose plan has dealers with cars of the buyer's search, from the stored reach. */
export async function boughtWithPlan(
  h: Harness,
  before?: (who: Buyer & { searchId: string }) => Promise<unknown>,
) {
  let cars: Awaited<ReturnType<typeof dealerWithCar>>[] = [];
  const who = await bought(h, {}, async (buyer) => {
    const [search] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: searches.id })
        .from(searches)
        .where(eq(searches.customerId, buyer.customerId)),
    );
    const searchId = search?.id ?? "";
    cars = [
      await dealerWithCar(h, { customerId: buyer.customerId, searchId }, { price: 20_000 }),
      await dealerWithCar(h, { customerId: buyer.customerId, searchId }, { price: 21_000 }),
    ];
    await storeReach(
      h,
      { customerId: buyer.customerId, searchId },
      cars.map((car) => car.member),
    );
    await before?.({ ...buyer, searchId });
  });
  return { ...who, cars };
}

/** A thread of the buyer's live pass with a dealer, its email holding a quote, stored by code. */
export async function quotedThread(
  database: Database,
  h: Harness,
  buyer: PlanBuyer,
  text = QUOTE_TEXT,
  total = PRINTED_TOTAL,
) {
  const car = await dealerWithCar(h, buyer);
  const theirAddress = car.dealer.publishedAddress ?? "sales@dealer.example";
  const thread = await systemRun(h.ambaron.db, async (tx) => {
    const opened = await openThread(tx, {
      customerId: buyer.customerId,
      counterparty: "dealer",
      theirAddress,
      domain: DOMAIN,
      about: {
        passId: buyer.passId,
        listingId: car.listingId,
        dealerId: car.dealer.id,
        wave: 1,
        reachedBy: "published_sales_address",
      },
    });
    return opened;
  });
  const { eventId, emailId } = await addInbound(
    database,
    buyer.scope,
    thread.id,
    thread.ourAddress,
    {
      text,
      from: theirAddress,
      theirAddress,
    },
  );
  const store = new QuoteStore({
    db: h.ambaron.db,
    clock: { now: () => NOW },
    toleranceCents: 500,
  });
  const answer = await store.record({
    customerId: buyer.customerId,
    claim: { eventId, attempt: 1, now: () => NOW },
    emailId,
    attachmentNumber: null,
    vinHint: null,
    statedTotalCents: total,
    lines: PRINTED,
  });
  expect(answer.status).toBe("recorded");
  // The dealer's event was held for the seeding alone: marked done, so the buyer's next text runs.
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(events).set({ status: "done" }).where(eq(events.id, eventId)),
  );
  return { threadId: thread.id, dealer: car.dealer };
}
