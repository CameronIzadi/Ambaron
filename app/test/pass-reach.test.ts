// The reach shown before paying (docs/pass.md, "The reach shown before paying"): what a reach
// counts and stores, the dealers it cannot settle, what it reuses, the tool around it, and the
// record of who asked. On the stand-in listings provider and the stand-in or a held reader of
// dealers' sites: nothing reaches the network.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { executeTool, keyMaker, type ToolContext } from "../src/agent/tools.js";
import { askCounts, type ReachCounts, recordPassAsk } from "../src/billing/pass-asks.js";
import { PassReach, type ReachSettings, releaseClaim } from "../src/billing/pass-reach.js";
import {
  PASS_NEEDS_SEARCH,
  PASS_REACH_FAILED,
  PASS_SEARCH_NOT_YOURS,
} from "../src/billing/pass-tools.js";
import {
  PASS_LINK,
  passOfferText,
  passReachText,
  passTooFewText,
} from "../src/billing/pass-wording.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import {
  dealerSuppressions,
  dealers,
  passAsks,
  passDealers,
  passes,
} from "../src/db/schema/pass.js";
import { customers, listings, runs, searches } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { ensureDealer, logReply, storeSiteReading } from "../src/dealers/directory.js";
import { FakeSiteReader } from "../src/dealers/fake-site.js";
import { isFloridaDealerState } from "../src/dealers/florida.js";
import { StandInMailServers } from "../src/dealers/mail-servers.js";
import { dealerById, reachOfDealer, recordReach } from "../src/dealers/reach.js";
import { type DealerSiteReader, SITE_REASONS, type SiteReading } from "../src/dealers/site.js";
import { ListingCalls } from "../src/listings/calls.js";
import { ListingDesk } from "../src/listings/desk.js";
import { FAKE_POSTAL_CODE, FakeListings } from "../src/listings/fake.js";
import { storeListings } from "../src/listings/store.js";
import { secretPlaceholder } from "../src/secrets/vault.js";
import { readingWith } from "./dealer-list-fixtures.js";
import {
  byBuyerText,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  refusal,
  toolOutputs,
} from "./helpers.js";
import { listingQuery } from "./listing-fixtures.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const SETTINGS: ReachSettings = {
  PASS_REACH_DEALERS: 20,
  PASS_REACH_SECONDS: 20,
  PASS_REACH_READS_AT_ONCE: 5,
  PASS_REACH_FRESH_HOURS: 24,
  DEALER_SITE_REREAD_DAYS: 30,
};

let made = 0;
/** A provider id no made-up dealer of the stand-in has. */
function newRef(): string {
  made += 1;
  return `00000000-0000-4000-8000-${String(10_000 + made).padStart(12, "0")}`;
}

/** A deadline the test fires itself. */
function heldDeadline() {
  const fire: (() => void)[] = [];
  return {
    after: (_ms: number, _cancel: AbortSignal) =>
      new Promise<void>((resolve) => {
        fire.push(resolve);
      }),
    fire: () => {
      for (const one of fire) {
        one();
      }
    },
  };
}

/** A reach over the stand-in provider with no car of its own: each test adds the cars it needs. */
function setUp(
  options: {
    settings?: Partial<ReachSettings>;
    reader?: DealerSiteReader | null;
    budgetCents?: number;
  } = {},
) {
  const clock = new ManualClock();
  const provider = new FakeListings({ clock, cars: [] });
  const desk = new ListingDesk({
    provider,
    ledger: new ListingCalls(database.db),
    clock,
    dailyBudgetCents: options.budgetCents ?? 200,
    photosMinForReal: 4,
    log: () => {},
  });
  const reader = options.reader === undefined ? new FakeSiteReader() : options.reader;
  const deadline = heldDeadline();
  const reach = new PassReach({
    db: database.db,
    desk,
    siteReader: reader ?? undefined,
    mailServers: new StandInMailServers(),
    clock,
    settings: { ...SETTINGS, ...options.settings },
    after: deadline.after,
  });
  return { clock, provider, desk, reader, reach, deadline };
}

type Setup = ReturnType<typeof setUp>;

/** A buyer with one active search for Hondas around Miami. */
async function newBuyer() {
  return systemRun(database.db, async (tx) => {
    const [customer] = await tx.insert(customers).values({}).returning({ id: customers.id });
    const customerId = customer?.id ?? "";
    const [search] = await tx
      .insert(searches)
      .values({
        customerId,
        status: "active",
        makes: ["Honda"],
        postalCode: FAKE_POSTAL_CODE,
        radiusMiles: 100,
      })
      .returning();
    if (!search) {
      throw new Error("no search was stored");
    }
    return { customerId, search };
  });
}

/** A dealer the provider knows, with a car matching the buyer's search. */
function dealerWithCar(
  s: Setup,
  options: {
    ref?: string;
    name?: string;
    website?: string | null;
    state?: string;
    miles?: number;
    price?: number;
    known?: boolean;
  } = {},
) {
  const ref = options.ref ?? newRef();
  const name = options.name ?? `Dealer ${ref.slice(-4)}`;
  const website =
    options.website === undefined
      ? `https://www.dealer-${ref.slice(-4)}.example/`
      : options.website;
  if (options.known !== false && !s.provider.dealers.some((dealer) => dealer.dealer_id === ref)) {
    s.provider.dealers.push({
      dealer_id: ref,
      name,
      city: "Miami",
      state: "FL",
      postal_code: "33101",
      website,
      address: {
        line1: "1 Example Way",
        city: "Miami",
        state: "FL",
        postal_code: "33101",
        country: "US",
      },
    });
  }
  const car = s.provider.add({
    make: "Honda",
    model: "CR-V",
    inventory_type: "used",
    inventory_status: "active",
    dealer_id: ref,
    dealer_name: name,
    city: "Miami",
    state: options.state ?? "FL",
    distance_miles: options.miles ?? 5,
    price: options.price ?? 25_000,
    price_with_fees: (options.price ?? 25_000) + 1_000,
  });
  return { ref, name, website, car };
}

/** Puts a dealer on the list, as a reading or an agreement already stored it. */
async function onList(
  found: { ref: string; name: string; website: string | null },
  as: "published" | "staff" | "agreed" | "read_nothing" | "unread",
) {
  const dealer = await ensureDealer(database.db, {
    provider: "stand-in",
    providerRef: found.ref,
    name: found.name,
    website: found.website,
  });
  const address = `sales@${found.ref.slice(-4)}.example`;
  if (as === "published") {
    await storeSiteReading(database.db, dealer.id, readingWith(address), {
      mailServers: new StandInMailServers(),
    });
  } else if (as === "staff") {
    await storeSiteReading(database.db, dealer.id, readingWith(address, "internet_sales_staff"), {
      mailServers: new StandInMailServers(),
    });
  } else if (as === "read_nothing") {
    await storeSiteReading(
      database.db,
      dealer.id,
      { ...readingWith(address), address: null },
      { mailServers: new StandInMailServers() },
    );
  } else if (as === "agreed") {
    await storeSiteReading(
      database.db,
      dealer.id,
      { ...readingWith(address), address: null },
      { mailServers: new StandInMailServers() },
    );
    await systemRun(database.db, (tx) =>
      tx.execute(sql`update dealers set agreed_address = ${`quotes@${found.ref.slice(-4)}.example`},
        agreed_via = 'invite', agreed_at = now(), agreed_optin_id = gen_random_uuid()
        where id = ${dealer.id}`),
    );
  }
  return dealer;
}

async function sayNo(dealerId: string) {
  await systemRun(database.db, (tx) =>
    tx.insert(dealerSuppressions).values({ scope: "dealer", dealerId, reason: "opt_out" }),
  );
}

function counted(result: Awaited<ReturnType<PassReach["workOut"]>>): ReachCounts {
  if (result.kind !== "counted") {
    throw new Error("the reach should have been counted");
  }
  return result.counts;
}

describe("the reach's numbers", () => {
  it("counts every kind of reachOf answer, leaves out a dealer outside Florida, and counts a pending opt-in as no address", async () => {
    const s = setUp({ reader: null });
    const buyer = await newBuyer();
    const agreed = dealerWithCar(s, { miles: 1 });
    await onList(agreed, "agreed");
    const published = dealerWithCar(s, { miles: 2 });
    await onList(published, "published");
    const staff = dealerWithCar(s, { miles: 3 });
    await onList(staff, "staff");
    const nothing = dealerWithCar(s, { miles: 4 });
    await onList(nothing, "read_nothing");
    const saidNo = dealerWithCar(s, { miles: 5 });
    await sayNo((await onList(saidNo, "published")).id);
    // An opt-in waiting for its confirmation is used for nobody.
    const pending = dealerWithCar(s, { miles: 6 });
    const pendingRow = await onList(pending, "read_nothing");
    await logReply(database.db, {
      dealerId: pendingRow.id,
      address: `leads@${pending.ref.slice(-4)}.example`,
      from: `leads@${pending.ref.slice(-4)}.example`,
      name: "Pat",
      role: "BDC",
      at: new Date(),
      words: "yes",
    });
    // Not on the list yet, and with no website: put on it by one lookup, and not reachable.
    const noWebsite = dealerWithCar(s, { miles: 7, website: null });
    const georgia = dealerWithCar(s, { miles: 2, state: "GA" });

    const counts = counted(await s.reach.workOut(buyer));
    expect(counts).toEqual({
      dealersWithCar: 7,
      dealersWithCarFloor: false,
      dealersLooked: 7,
      reachable: 3,
      byAgreed: 1,
      byPublished: 2,
      notReachable: 3,
      saidNo: 1,
      notKnown: 0,
    });
    // One lookup, for the one dealer not on the list; none for the Georgia dealer's.
    expect(s.provider.dealerLookups).toEqual([{ ref: noWebsite.ref }]);
    const listed = await systemRun(database.db, (tx) =>
      tx
        .select({ ref: dealers.providerRef })
        .from(dealers)
        .where(eq(dealers.providerRef, georgia.ref)),
    );
    expect(listed).toEqual([]);
    const recorded = await systemRun(database.db, (tx) =>
      tx.select().from(passDealers).where(eq(passDealers.searchId, buyer.search.id)),
    );
    expect(recorded).toHaveLength(7);
    expect(recorded.every((row) => row.passId === null && row.listingId !== null)).toBe(true);
  });

  it("stores a mail server's reason with no refused step for a site that refused a later page after its address was read", async () => {
    const s = setUp({ reader: null });
    const buyer = await newBuyer();
    const found = dealerWithCar(s);
    const listed = await ensureDealer(database.db, {
      provider: "stand-in",
      providerRef: found.ref,
      name: found.name,
      website: found.website,
    });
    await systemRun(database.db, (tx) =>
      tx.execute(sql`update dealers set published_address = 'sales@refusing.example',
        address_kind = 'role', address_visible = true, address_mail = 'no_mx',
        address_mail_checked_at = now(), site_state = 'refused', site_refused_step = 'later_page'
        where id = ${listed.id}`),
    );
    await systemRun(database.db, async (tx) => {
      const dealer = await dealerById(tx, listed.id);
      if (!dealer) {
        throw new Error("no dealer");
      }
      const reach = await reachOfDealer(tx, dealer);
      expect(reach).toMatchObject({ reason: "no_mail_server", refusedAt: null });
      await recordReach(tx, {
        customerId: buyer.customerId,
        key: { searchId: buyer.search.id },
        dealer,
        listingId: null,
        reach,
        at: new Date(),
      });
    });
    const [row] = await systemRun(database.db, (tx) =>
      tx.select().from(passDealers).where(eq(passDealers.searchId, buyer.search.id)),
    );
    expect([row?.reachReason, row?.refusedStep]).toEqual(["no_mail_server", null]);
  });

  it("counts two cars at one dealer once, keeps the cheaper, and stores only the cars it keeps", async () => {
    const s = setUp({ reader: null });
    const buyer = await newBuyer();
    const one = dealerWithCar(s, { price: 30_000 });
    await onList(one, "published");
    const cheaper = s.provider.add({
      make: "Honda",
      model: "CR-V",
      inventory_type: "used",
      inventory_status: "active",
      dealer_id: one.ref,
      dealer_name: one.name,
      state: "FL",
      distance_miles: 5,
      price: 27_000,
      price_with_fees: 28_000,
    });
    const other = dealerWithCar(s, { price: 26_000 });
    await onList(other, "published");
    const counts = counted(await s.reach.workOut(buyer));
    expect(counts).toMatchObject({ dealersWithCar: 2, dealersLooked: 2, reachable: 2 });
    const stored = await systemRun(database.db, (tx) =>
      tx
        .select({ vin: listings.vin, status: listings.status, origin: listings.origin })
        .from(listings)
        .where(eq(listings.searchId, buyer.search.id)),
    );
    expect(stored.map((row) => row.vin).sort()).toEqual([cheaper.vin, other.car.vin].sort());
    expect(stored.every((row) => row.status === "considered" && row.origin === "reach")).toBe(true);
  });

  it("looks at no more dealers than the cap, nearest first, and still counts every dealer with a car", async () => {
    const s = setUp({ reader: null, settings: { PASS_REACH_DEALERS: 2 } });
    const buyer = await newBuyer();
    const far = dealerWithCar(s, { miles: 30 });
    const near = dealerWithCar(s, { miles: 3 });
    const middle = dealerWithCar(s, { miles: 10 });
    for (const dealer of [far, near, middle]) {
      await onList(dealer, "published");
    }
    const counts = counted(await s.reach.workOut(buyer));
    expect(counts).toMatchObject({ dealersWithCar: 3, dealersLooked: 2, reachable: 2 });
    const recorded = await systemRun(database.db, (tx) =>
      tx
        .select({ ref: dealers.providerRef })
        .from(passDealers)
        .innerJoin(dealers, eq(dealers.id, passDealers.dealerId))
        .where(eq(passDealers.searchId, buyer.search.id)),
    );
    expect(recorded.map((row) => row.ref).sort()).toEqual([near.ref, middle.ref].sort());
  });

  it("counts nothing when the listings query fails or the day's cap is reached", async () => {
    const s = setUp();
    const buyer = await newBuyer();
    dealerWithCar(s);
    s.provider.mode = "fail";
    expect(await s.reach.workOut(buyer)).toEqual({ kind: "failed" });
    const capped = setUp({ budgetCents: 0 });
    dealerWithCar(capped);
    expect(await capped.reach.workOut(buyer)).toEqual({ kind: "failed" });
  });
});

describe("a dealer the reach cannot settle", () => {
  it("is not known when the provider knows no dealer by its id, or the lookup fails", async () => {
    const s = setUp({ reader: null });
    const buyer = await newBuyer();
    const known = dealerWithCar(s);
    await onList(known, "published");
    dealerWithCar(s, { known: false });
    const failing = dealerWithCar(s);
    const lookup = s.provider.dealer.bind(s.provider);
    s.provider.dealer = async (ref) => {
      if (ref === failing.ref) {
        throw new Error("the provider is down");
      }
      return lookup(ref);
    };
    const counts = counted(await s.reach.workOut(buyer));
    expect(counts).toMatchObject({ dealersLooked: 3, reachable: 1, notKnown: 2 });
    expect(passReachText(counts)).toBe(
      "I found 3 Florida dealers with a car that matches your search. I checked 1 of them. I can email that one, because it publishes a sales email. I couldn't check 2 of the 3 just now.",
    );
  });

  it("is not known once the day's cap is reached part of the way through the lookups", async () => {
    // One cent: the search's two thousandths of a cent and eight lookups of a thousandth each.
    const s = setUp({ reader: null, budgetCents: 1, settings: { PASS_REACH_READS_AT_ONCE: 1 } });
    const buyer = await newBuyer();
    const reachable = dealerWithCar(s, { miles: 1 });
    await onList(reachable, "published");
    for (let n = 0; n < 10; n += 1) {
      dealerWithCar(s, { miles: 2 + n, website: null });
    }
    const counts = counted(await s.reach.workOut(buyer));
    expect(counts).toMatchObject({
      dealersWithCar: 11,
      dealersLooked: 11,
      reachable: 1,
      notReachable: 8,
      notKnown: 2,
    });
    expect(passReachText(counts)).toBe(
      "I found 11 Florida dealers with a car that matches your search. I checked 9 of them. I can email 1 of those 9, because it publishes a sales email. I can't email the other 8 of the 9. I couldn't check 2 of the 11 just now.",
    );
  });

  it("is not known when its site is still being read at the deadline: the reading is aborted, not stored, and the claim let go", async () => {
    const signals: AbortSignal[] = [];
    const hanging: DealerSiteReader = {
      name: "held",
      read: (_site, options) =>
        new Promise<SiteReading>(() => {
          if (options?.signal) {
            signals.push(options.signal);
          }
        }),
    };
    // One dealer at a time, nearest first: the published dealer has settled before the other's
    // reading starts, whatever the database's speed, so only the reading is cut off.
    const s = setUp({ reader: hanging, settings: { PASS_REACH_READS_AT_ONCE: 1 } });
    const buyer = await newBuyer();
    const published = dealerWithCar(s, { miles: 1 });
    await onList(published, "published");
    const unread = dealerWithCar(s, { miles: 2 });
    const unreadRow = await onList(unread, "unread");
    const working = s.reach.workOut(buyer);
    for (let tries = 0; signals.length === 0 && tries < 200; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(signals).toHaveLength(1);
    s.deadline.fire();
    const counts = counted(await working);
    expect(counts).toMatchObject({ dealersLooked: 2, reachable: 1, notKnown: 1 });
    expect(signals[0]?.aborted).toBe(true);
    for (let tries = 0; tries < 200; tries += 1) {
      const [row] = await systemRun(database.db, (tx) =>
        tx.select().from(dealers).where(eq(dealers.id, unreadRow.id)),
      );
      if (row?.siteClaimedUntil === null) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const [row] = await systemRun(database.db, (tx) =>
      tx.select().from(dealers).where(eq(dealers.id, unreadRow.id)),
    );
    expect(row).toMatchObject({
      siteState: "unread",
      siteReadAt: null,
      siteClaimedUntil: null,
      siteClaimToken: null,
    });
    expect(passReachText(counts)).toContain("I couldn't check 1 of the 2 just now.");
  });

  it("counts nothing unsettled as reachable when the deadline falls on dealers worked on side by side, whichever has settled", async () => {
    // Which dealers have settled when the deadline fires depends on timing: only the floor is
    // promised, so only what holds under any order is asserted here.
    let asked = 0;
    const hanging: DealerSiteReader = {
      name: "held",
      read: () =>
        new Promise<SiteReading>(() => {
          asked += 1;
        }),
    };
    const s = setUp({ reader: hanging, settings: { PASS_REACH_READS_AT_ONCE: 5 } });
    const buyer = await newBuyer();
    await onList(dealerWithCar(s, { miles: 1 }), "published");
    await onList(dealerWithCar(s, { miles: 2 }), "unread");
    const working = s.reach.workOut(buyer);
    for (let tries = 0; asked === 0 && tries < 400; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    s.deadline.fire();
    const counts = counted(await working);
    expect(counts.dealersLooked).toBe(2);
    // The dealer whose site was still being read is never counted as reachable.
    expect(counts.reachable).toBeLessThanOrEqual(1);
    expect(counts.notKnown).toBeGreaterThanOrEqual(1);
    expect(counts.reachable + counts.notKnown).toBe(2);
    expect(passReachText(counts)).toMatch(/I couldn't check (any of them|1 of the 2) just now\./);
  });

  it("is not known while another reach holds the claim on reading its site, and that site is not read twice", async () => {
    const s = setUp();
    const buyer = await newBuyer();
    const claimed = dealerWithCar(s);
    const row = await onList(claimed, "unread");
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`update dealers set site_claimed_until = now() + interval '1 minute' where id = ${row.id}`,
      ),
    );
    const counts = counted(await s.reach.workOut(buyer));
    expect(counts).toMatchObject({ dealersLooked: 1, reachable: 0, notKnown: 1 });
    expect((s.reader as FakeSiteReader).asked).toEqual([]);
    expect(passReachText(counts)).toBe(
      "I found 1 Florida dealer with a car that matches your search. I couldn't check it just now.",
    );
  });
});

describe("what a reach reuses", () => {
  it("counts again from what was stored inside the fresh window, with no query, lookup or site request, and respects a no given since", async () => {
    const s = setUp();
    const buyer = await newBuyer();
    const one = dealerWithCar(s, { miles: 1 });
    const oneRow = await onList(one, "published");
    const two = dealerWithCar(s, { miles: 2 });
    (s.reader as FakeSiteReader).hold(
      two.website ?? "",
      readingWith(`sales@${two.ref.slice(-4)}.example`),
    );
    const worked = await s.reach.workOut(buyer);
    expect(counted(worked)).toMatchObject({ reachable: 2, byPublished: 2 });
    const asked = {
      queries: s.provider.queries.length,
      lookups: s.provider.dealerLookups.length,
      sites: (s.reader as FakeSiteReader).asked.length,
    };
    expect(asked).toEqual({ queries: 1, lookups: 1, sites: 1 });
    // The reach's numbers and members are kept with the ask, which the tool records.
    const firstAt = s.clock.now();
    await recordFor(buyer, worked);
    await sayNo(oneRow.id);
    s.clock.advanceMinutes(60);
    const again = await s.reach.workOut(buyer);
    expect(counted(again)).toMatchObject({ reachable: 1, saidNo: 1, dealersLooked: 2 });
    expect(again.kind === "counted" && again.at.getTime()).toBe(firstAt.getTime());
    expect({
      queries: s.provider.queries.length,
      lookups: s.provider.dealerLookups.length,
      sites: (s.reader as FakeSiteReader).asked.length,
    }).toEqual(asked);
    // Past the window it is worked out afresh.
    s.clock.advanceMinutes(24 * 60);
    await s.reach.workOut(buyer);
    expect(s.provider.queries.length).toBe(2);
  });

  it("reads a dealer's site once for every buyer: a second buyer's reach reads it not again", async () => {
    const s = setUp();
    const site = dealerWithCar(s);
    (s.reader as FakeSiteReader).hold(
      site.website ?? "",
      readingWith(`sales@${site.ref.slice(-4)}.example`),
    );
    const first = await newBuyer();
    const second = await newBuyer();
    expect(counted(await s.reach.workOut(first)).reachable).toBe(1);
    expect(counted(await s.reach.workOut(second)).reachable).toBe(1);
    expect((s.reader as FakeSiteReader).asked).toEqual([site.website]);
    // A refusal counts as a reading, and is not tried again sooner.
    const refused = setUp();
    const refusing = dealerWithCar(refused);
    (refused.reader as FakeSiteReader).hold(refusing.website ?? "", {
      ...readingWith("x@x.example"),
      state: "refused",
      stoppedAt: "robots",
      reason: SITE_REASONS.robotsRefused,
      address: null,
    });
    const third = await newBuyer();
    const fourth = await newBuyer();
    await refused.reach.workOut(third);
    expect(counted(await refused.reach.workOut(fourth)).notReachable).toBe(1);
    expect((refused.reader as FakeSiteReader).asked).toEqual([refusing.website]);
  });
});

let arrivals = 0;
/** Records an offered ask with the reach worked out, as the offer's transaction does. */
async function recordFor(
  buyer: Awaited<ReturnType<typeof newBuyer>>,
  result: Awaited<ReturnType<PassReach["workOut"]>>,
) {
  if (result.kind !== "counted") {
    throw new Error("the reach should have been counted");
  }
  arrivals += 1;
  await recordPassAsk(database.db, {
    customerId: buyer.customerId,
    searchId: buyer.search.id,
    zip: buyer.search.postalCode,
    outcome: "offered",
    key: `test-${randomUUID()}`,
    arrival: arrivals,
    at: result.at,
    reach: result,
  });
}

describe("the reach in words", () => {
  const base: ReachCounts = {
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
  const reach = (over: Partial<ReachCounts>): ReachCounts => {
    const counts = { ...base, ...over };
    return { ...counts, reachable: counts.byAgreed + counts.byPublished };
  };
  const FOUND = (n: number) =>
    n === 1
      ? "I found 1 Florida dealer with a car that matches your search."
      : `I found ${n} Florida dealers with a car that matches your search.`;
  const AGREED = "agreed to take price requests from Ambaron's buyers";

  it.each([
    [
      "none with a car",
      reach({}),
      "I found no Florida dealer with a car that matches your search.",
    ],
    [
      "none with a car among an answer cut at its page",
      reach({ dealersWithCarFloor: true }),
      "I found no Florida dealer with a car that matches your search among the nearest cars I looked at.",
    ],
    [
      "one dealer, by an agreed address",
      reach({ dealersWithCar: 1, dealersLooked: 1, byAgreed: 1 }),
      `${FOUND(1)} I can email it, because it has ${AGREED}.`,
    ],
    [
      "one dealer, by a published address",
      reach({ dealersWithCar: 1, dealersLooked: 1, byPublished: 1 }),
      `${FOUND(1)} I can email it, because it publishes a sales email.`,
    ],
    [
      "one dealer it cannot email",
      reach({ dealersWithCar: 1, dealersLooked: 1, notReachable: 1 }),
      `${FOUND(1)} I can't email it.`,
    ],
    [
      "one dealer it could not check",
      reach({ dealersWithCar: 1, dealersLooked: 1, notKnown: 1 }),
      `${FOUND(1)} I couldn't check it just now.`,
    ],
    [
      "two it cannot email",
      reach({ dealersWithCar: 2, dealersLooked: 2, notReachable: 1, saidNo: 1 }),
      `${FOUND(2)} I can't email either of them.`,
    ],
    [
      "all by agreed addresses",
      reach({ dealersWithCar: 3, dealersLooked: 3, byAgreed: 3 }),
      `${FOUND(3)} I can email 3 of them, because they have ${AGREED}.`,
    ],
    [
      "all by published addresses",
      reach({ dealersWithCar: 2, dealersLooked: 2, byPublished: 2 }),
      `${FOUND(2)} I can email 2 of them, because they publish a sales email.`,
    ],
    [
      "a mix, singular each",
      reach({ dealersWithCar: 3, dealersLooked: 3, byAgreed: 1, byPublished: 1, notReachable: 1 }),
      `${FOUND(3)} I can email 2 of them: 1 has ${AGREED}, and 1 publishes a sales email. I can't email the other one of the 3.`,
    ],
    [
      "a mix, plural each",
      reach({
        dealersWithCar: 9,
        dealersLooked: 9,
        byAgreed: 2,
        byPublished: 3,
        notReachable: 3,
        saidNo: 1,
      }),
      `${FOUND(9)} I can email 5 of them: 2 have ${AGREED}, and 3 publish a sales email. I can't email the other 4 of the 9.`,
    ],
    [
      "one reachable of several",
      reach({ dealersWithCar: 4, dealersLooked: 4, byPublished: 1, notReachable: 3 }),
      `${FOUND(4)} I can email 1 of them, because it publishes a sales email. I can't email the other 3 of the 4.`,
    ],
    [
      "some not known",
      reach({ dealersWithCar: 5, dealersLooked: 5, byPublished: 2, notReachable: 2, notKnown: 1 }),
      `${FOUND(5)} I checked 4 of them. I can email 2 of those 4, because they publish a sales email. I can't email the other 2 of the 4. I couldn't check 1 of the 5 just now.`,
    ],
    [
      "the rest not known",
      reach({ dealersWithCar: 3, dealersLooked: 3, byAgreed: 1, notKnown: 2 }),
      `${FOUND(3)} I checked 1 of them. I can email that one, because it has ${AGREED}. I couldn't check 2 of the 3 just now.`,
    ],
    [
      "none reachable and some not known",
      reach({ dealersWithCar: 4, dealersLooked: 4, notReachable: 3, notKnown: 1 }),
      `${FOUND(4)} I checked 3 of them. I can't email any of those 3. I couldn't check 1 of the 4 just now.`,
    ],
    [
      "none checked",
      reach({ dealersWithCar: 3, dealersLooked: 3, notKnown: 3 }),
      `${FOUND(3)} I couldn't check any of them just now.`,
    ],
    [
      "more dealers with a car than were looked at",
      reach({ dealersWithCar: 25, dealersLooked: 20, byPublished: 4, notReachable: 16 }),
      `${FOUND(25)} I checked the 20 nearest. I can email 4 of those 20, because they publish a sales email. I can't email the other 16 of the 20.`,
    ],
    [
      "more than were looked at, and some of those not known",
      reach({
        dealersWithCar: 25,
        dealersLooked: 20,
        byPublished: 4,
        notReachable: 14,
        notKnown: 2,
      }),
      `${FOUND(25)} I checked 18 of them. I can email 4 of those 18, because they publish a sales email. I can't email the other 14 of the 18. I couldn't check 2 of the 20 nearest just now. I didn't check the 5 farther away.`,
    ],
    [
      "an answer cut at the provider's page",
      reach({
        dealersWithCar: 40,
        dealersWithCarFloor: true,
        dealersLooked: 20,
        byPublished: 5,
        notReachable: 15,
      }),
      "I found at least 40 Florida dealers with a car that matches your search. I checked the 20 nearest. I can email 5 of those 20, because they publish a sales email. I can't email the other 15 of the 20.",
    ],
    [
      "an answer cut at the provider's page, with some not known",
      reach({
        dealersWithCar: 40,
        dealersWithCarFloor: true,
        dealersLooked: 20,
        byPublished: 5,
        notReachable: 14,
        notKnown: 1,
      }),
      "I found at least 40 Florida dealers with a car that matches your search. I checked 19 of them. I can email 5 of those 19, because they publish a sales email. I can't email the other 14 of the 19. I couldn't check 1 of the 20 nearest just now. I didn't check the others, which are farther away.",
    ],
    [
      "one looked at of several",
      reach({ dealersWithCar: 6, dealersLooked: 1, byPublished: 1 }),
      `${FOUND(6)} I checked the nearest one. I can email that one, because it publishes a sales email.`,
    ],
  ])("is right for %s", (_what, counts, words) => {
    expect(passReachText(counts)).toBe(words);
    // No number but code's: every digit in the text is one of the counts, or the dealers checked
    // (looked at less not known), or those never started (found less looked at).
    const allowed = new Set(
      [
        ...Object.values(counts).filter((value) => typeof value === "number"),
        counts.notReachable + counts.saidNo,
        counts.dealersLooked - counts.notKnown,
        counts.dealersWithCar - counts.dealersLooked,
      ].map(String),
    );
    for (const digits of words.match(/\d+/g) ?? []) {
      expect(allowed.has(digits), digits).toBe(true);
    }
  });

  it("says too few, and that nothing was charged, with the numbers and nothing more", () => {
    expect(
      passTooFewText(
        reach({ dealersWithCar: 4, dealersLooked: 4, byPublished: 1, notReachable: 3 }),
      ),
    ).toBe(
      "I found 4 Florida dealers with a car that matches your search. I can email 1 of them, because it publishes a sales email. I can't email the other 3 of the 4. That's too few to compare prices, so I haven't offered you the Buying Pass, and nothing was charged.",
    );
    expect(passTooFewText(reach({}))).toBe(
      "I found no Florida dealer with a car that matches your search. So I haven't offered you the Buying Pass, and nothing was charged.",
    );
    // None could be checked: nothing was found to be too few.
    expect(passTooFewText(reach({ dealersWithCar: 2, dealersLooked: 2, notKnown: 2 }))).toBe(
      "I found 2 Florida dealers with a car that matches your search. I couldn't check any of them just now. So I haven't offered you the Buying Pass, and nothing was charged.",
    );
    for (const text of [
      passTooFewText(reach({})),
      passReachText(reach({ dealersWithCar: 2, dealersLooked: 2, notReachable: 2 })),
    ]) {
      expect(text).not.toMatch(/growing|later|soon|will text|guarantee/i);
    }
  });

  it("puts the reach before the offer, which promises only what the pass does", () => {
    const counts = reach({ dealersWithCar: 6, dealersLooked: 6, byPublished: 3, notReachable: 3 });
    expect(passOfferText({ PASS_PRICE_DOLLARS: 199, PASS_DAYS: 90 }, counts)).toBe(
      `${passReachText(counts)} With a Buying Pass I email dealers I can reach for you, ask for their out-the-door prices in writing, and negotiate. Dealers don't get your name or number until you accept a quote. It's $199 once and lasts 90 days or until you buy a car. Start here: ${secretPlaceholder(PASS_LINK)}`,
    );
  });
});

const ASK = "please contact dealers for me";
const passScript = byBuyerText(
  {
    [ASK]: (_request, outputs) =>
      outputs.length === 0 ? [call("start_buying_pass", { search: null })] : undefined,
  },
  (_request, outputs) =>
    outputs.length === 0 ? [call("reply_to_customer", { text: "hi", finished: true })] : undefined,
);

/** A greeted buyer of the harness with a Honda search around Miami, the stand-in's cars' ZIP. */
async function harnessBuyer(h: Harness, zip = FAKE_POSTAL_CODE) {
  const phone = newPhone();
  await h.text(phone, "hello");
  const scope = await h.scopeFor(phone);
  const [search] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(searches)
      .values({ customerId: scope.customerId, status: "active", makes: ["Honda"], postalCode: zip })
      .returning(),
  );
  return { phone, scope, customerId: scope.customerId, search };
}

async function askOf(h: Harness, customerId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passAsks).where(eq(passAsks.customerId, customerId)),
  );
  return row;
}

describe("start_buying_pass with the reach", () => {
  it("makes no checkout with fewer reachable dealers than the minimum, records too_few_dealers, and texts the numbers", async () => {
    // The stand-in's made-up dealers publish no address, so none can be emailed.
    const h = harness(database, { script: passScript });
    const who = await harnessBuyer(h);
    await h.text(who.phone, ASK);
    expect(h.ambaron.fakePayments?.passCheckouts).toEqual([]);
    const ask = await askOf(h, who.customerId);
    expect(ask).toMatchObject({ outcome: "too_few_dealers", reachable: 0, state: "FL", asks: 1 });
    const last = h.messaging.bodies(who.phone).at(-1) ?? "";
    expect(last).toMatch(/^I found \d+ Florida dealers? with a car that matches your search\./);
    expect(last).toContain(
      "That's too few to compare prices, so I haven't offered you the Buying Pass, and nothing was charged.",
    );
    const outputs = h.model.requests.flatMap((request) => toolOutputs(request));
    expect(outputs).toContainEqual(
      expect.objectContaining({
        ok: true,
        status: "sent",
        note: expect.stringContaining("do not state or guess a number of dealers"),
      }),
    );
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(passes).where(eq(passes.customerId, who.customerId)),
      ),
    ).toEqual([]);
  });

  it("offers the pass with the reach and one link when enough dealers can be emailed, and records the offer", async () => {
    const h = harness(database, { script: passScript });
    const who = await harnessBuyer(h);
    // Two of the stand-in's dealers publish a sales address.
    for (const ref of [
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
    ]) {
      const found = h.ambaron.fakeListings?.dealers.find((dealer) => dealer.dealer_id === ref);
      const row = await ensureDealer(h.ambaron.db, {
        provider: "stand-in",
        providerRef: ref,
        name: found?.name ?? "x",
        website: found?.website ?? null,
      });
      await storeSiteReading(h.ambaron.db, row.id, readingWith(`sales@${ref.slice(-4)}.example`), {
        mailServers: new StandInMailServers(),
      });
    }
    await h.text(who.phone, ASK);
    const checkouts = h.ambaron.fakePayments?.passCheckouts ?? [];
    expect(checkouts).toHaveLength(1);
    const ask = await askOf(h, who.customerId);
    expect(ask).toMatchObject({ outcome: "offered", byPublished: 2, reachable: 2 });
    const last = h.messaging.bodies(who.phone).at(-1) ?? "";
    expect(last).toContain("I can email 2 of them, because they publish a sales email.");
    expect(last.match(/https:\/\//g)).toHaveLength(1);
    expect(last).toContain(checkouts[0]?.url ?? "no checkout");
  });

  it("makes neither a second checkout nor a second reach when the same event is tried again", async () => {
    const h = harness(database, { script: passScript, settings: { PASS_REACH_MIN: "0" } });
    const who = await harnessBuyer(h);
    const conversationId = await who.scope.run((tx) =>
      ensureCustomerConversation(tx, who.customerId),
    );
    // An earlier text, so a link may go.
    await h.text(who.phone, "hello again");
    const [run] = await who.scope.run((tx) => tx.select().from(runs).limit(1));
    const eventId = run?.eventId ?? randomUUID();
    const context = (): ToolContext => ({
      scope: customerScope(h.ambaron.db, who.customerId),
      trust: "customer",
      runId: run?.id ?? randomUUID(),
      eventId,
      conversationId,
      clock: h.clock,
      outbox: h.ambaron.outbox,
      approvals: h.ambaron.approvals,
      passes: h.ambaron.passes,
      buyerWords: [],
      nextKey: keyMaker(eventId),
      replied: false,
      textsTried: 0,
      textUnconfirmed: false,
      approvalsAsked: 0,
      toolErrors: [],
    });
    const first = await executeTool(context(), "start_buying_pass", '{"search":null}');
    expect(first).toMatchObject({ ok: true, status: "sent" });
    const queries = h.ambaron.fakeListings?.queries.length ?? 0;
    const again = await executeTool(context(), "start_buying_pass", '{"search":null}');
    expect(again).toMatchObject({ ok: true, status: "sent" });
    expect(h.ambaron.fakePayments?.passCheckouts).toHaveLength(1);
    expect(h.ambaron.fakeListings?.queries.length).toBe(queries);
    expect((await askOf(h, who.customerId))?.asks).toBe(1);

    // The search argument: another buyer's, an ended one and garbage are refused.
    const other = await harnessBuyer(h);
    const ended = await systemRun(h.ambaron.db, async (tx) => {
      const [row] = await tx
        .insert(searches)
        .values({
          customerId: who.customerId,
          status: "ended",
          postalCode: "33101",
          endedAt: new Date(),
        })
        .returning({ id: searches.id });
      return row?.id ?? "";
    });
    // Another event each: in this one, the decision is made, and a call reports it.
    const fresh = () => {
      const id = randomUUID();
      return { ...context(), eventId: id, nextKey: keyMaker(id) };
    };
    expect(
      await executeTool(fresh(), "start_buying_pass", JSON.stringify({ search: other.search?.id })),
    ).toEqual(PASS_SEARCH_NOT_YOURS);
    expect(
      await executeTool(fresh(), "start_buying_pass", JSON.stringify({ search: ended })),
    ).toEqual(PASS_SEARCH_NOT_YOURS);
    expect(
      await executeTool(fresh(), "start_buying_pass", '{"search":"the red one"}'),
    ).toMatchObject({ ok: false, error: expect.stringContaining("invalid arguments") });
    // A buyer with no search at all is asked for one, as before.
    const none = await systemRun(h.ambaron.db, async (tx) => {
      const [row] = await tx.insert(customers).values({}).returning({ id: customers.id });
      return row?.id ?? "";
    });
    expect(
      await executeTool(
        { ...fresh(), scope: customerScope(h.ambaron.db, none) },
        "start_buying_pass",
        "{}",
      ),
    ).toEqual(PASS_NEEDS_SEARCH);
  });

  it("tells the model it could not check dealers, and records nothing, when the listings query fails", async () => {
    const h = harness(database, { script: passScript });
    const who = await harnessBuyer(h);
    if (h.ambaron.fakeListings) {
      h.ambaron.fakeListings.mode = "fail";
    }
    await h.text(who.phone, ASK);
    const outputs = h.model.requests.flatMap((request) => toolOutputs(request));
    expect(outputs).toContainEqual(PASS_REACH_FAILED);
    expect(await askOf(h, who.customerId)).toBeUndefined();
    expect(h.ambaron.fakePayments?.passCheckouts).toEqual([]);
  });
});

describe("the record of who asked", () => {
  it("is one row a buyer, of the latest ask, counted once for a second try of the same event, and never overwritten by an older event's attempt", async () => {
    const buyer = await newBuyer();
    const at = new Date("2026-11-30T15:00:00Z");
    const ask = {
      customerId: buyer.customerId,
      searchId: buyer.search.id,
      zip: buyer.search.postalCode,
    };
    await recordPassAsk(database.db, {
      ...ask,
      outcome: "not_on_sale",
      key: "k1",
      arrival: 10,
      at,
    });
    await recordPassAsk(database.db, {
      ...ask,
      outcome: "not_on_sale",
      key: "k1",
      arrival: 10,
      at,
    });
    await recordPassAsk(database.db, {
      ...ask,
      zip: "30303",
      outcome: "not_in_state",
      key: "k2",
      arrival: 11,
      at: new Date(at.getTime() + 60_000),
    });
    // An attempt of the older event that finishes late changes nothing, whatever its clock says.
    await recordPassAsk(database.db, {
      ...ask,
      outcome: "not_on_sale",
      key: "k1",
      arrival: 10,
      at: new Date(at.getTime() + 120_000),
    });
    const rows = await systemRun(database.db, (tx) =>
      tx.select().from(passAsks).where(eq(passAsks.customerId, buyer.customerId)),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      asks: 2,
      outcome: "not_in_state",
      state: "GA",
      zip: "30303",
      lastAskKey: "k2",
      lastAskArrival: 11,
      firstAskedAt: at,
      lastAskedAt: new Date(at.getTime() + 60_000),
    });
    expect(await askCounts(database.db)).toMatchObject({
      waitlistByState: [{ state: "GA", buyers: 1 }],
    });
  });

  it("is read by its buyer's run and written by none, nor read for another buyer", async () => {
    const mine = await newBuyer();
    const theirs = await newBuyer();
    for (const buyer of [mine, theirs]) {
      await recordPassAsk(database.db, {
        customerId: buyer.customerId,
        searchId: buyer.search.id,
        zip: buyer.search.postalCode,
        outcome: "not_on_sale",
        key: `k-${buyer.customerId}`,
        arrival: 1,
        at: new Date(),
      });
    }
    const scope = customerScope(database.db, mine.customerId);
    const seen = await scope.run((tx) =>
      tx.select({ customerId: passAsks.customerId }).from(passAsks),
    );
    expect(seen).toEqual([{ customerId: mine.customerId }]);
    for (const write of [
      () =>
        scope.run((tx) =>
          tx.insert(passAsks).values({
            customerId: mine.customerId,
            zip: "33101",
            outcome: "offered",
            lastAskKey: "x",
            lastAskArrival: 1,
            firstAskedAt: new Date(),
            lastAskedAt: new Date(),
          }),
        ),
      () =>
        scope.run((tx) =>
          tx.update(passAsks).set({ asks: 9 }).where(eq(passAsks.customerId, mine.customerId)),
        ),
      () => scope.run((tx) => tx.delete(passAsks).where(eq(passAsks.customerId, mine.customerId))),
    ]) {
      expect(await refusal(write())).toContain("permission denied");
    }
  });

  it("goes with its buyer's customers row, by the database's own cascade", async () => {
    const result = await systemRun(database.db, (tx) =>
      tx.execute(sql`
        select confdeltype from pg_constraint
         where conrelid = 'pass_asks'::regclass and contype = 'f'
           and confrelid = 'customers'::regclass`),
    );
    const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
      confdeltype: string;
    }[];
    expect(rows.map((row) => row.confdeltype)).toEqual(["c"]);
    // And a buyer whose row is deleted takes the ask with it, though the ask names one of their
    // searches, which goes in the same deletion (the paired key sets it null as the row goes).
    const buyer = await newBuyer();
    const customerId = buyer.customerId;
    await recordPassAsk(database.db, {
      customerId,
      searchId: buyer.search.id,
      zip: buyer.search.postalCode,
      outcome: "offered",
      key: "k",
      arrival: 1,
      at: new Date(),
      reach: {
        at: new Date(),
        members: [{ providerRef: "a", dealerId: null, listingId: null, settled: false }],
        found: { dealersFound: 1, floor: false },
        counts: {
          dealersWithCar: 1,
          dealersWithCarFloor: false,
          dealersLooked: 1,
          reachable: 0,
          byAgreed: 0,
          byPublished: 0,
          notReachable: 0,
          saidNo: 0,
          notKnown: 1,
        },
      },
    });
    const [linked] = await systemRun(database.db, (tx) =>
      tx.select().from(passAsks).where(eq(passAsks.customerId, customerId)),
    );
    expect(linked).toMatchObject({ searchId: buyer.search.id, outcome: "offered" });
    // Searches do not go with a customers row by themselves: a buyer's deletion takes them first,
    // in the same transaction, and the paired key leaves the ask with no search.
    await systemRun(database.db, async (tx) => {
      await tx.delete(searches).where(eq(searches.customerId, customerId));
      const [kept] = await tx.select().from(passAsks).where(eq(passAsks.customerId, customerId));
      expect(kept).toMatchObject({ searchId: null, customerId });
      await tx.delete(customers).where(eq(customers.id, customerId));
    });
    expect(
      await systemRun(database.db, (tx) =>
        tx
          .select()
          .from(passAsks)
          .where(and(eq(passAsks.customerId, customerId))),
      ),
    ).toEqual([]);
  });
});

describe("two dealers, two stores", () => {
  it("counts the dealers of one website once, and a store any of whose dealers said no as said no", async () => {
    const s = setUp({ reader: null });
    const buyer = await newBuyer();
    const first = dealerWithCar(s, { miles: 1, website: "https://www.one-store.example/" });
    const second = dealerWithCar(s, { miles: 2, website: "https://one-store.example/used/" });
    await onList(first, "published");
    const secondRow = await onList(second, "published");
    expect(counted(await s.reach.workOut(buyer))).toMatchObject({
      dealersWithCar: 1,
      dealersLooked: 1,
      reachable: 1,
      saidNo: 0,
    });
    await sayNo(secondRow.id);
    const after = await newBuyer();
    expect(counted(await s.reach.workOut(after))).toMatchObject({
      dealersWithCar: 1,
      dealersLooked: 1,
      reachable: 0,
      saidNo: 1,
    });
  });

  it("leaves out a car that is not for sale, and counts a dealer whose state is written out, by the rule outreach opens a thread by", async () => {
    const s = setUp({ reader: null });
    const buyer = await newBuyer();
    // A dealer whose only matching car is sold.
    const soldRef = newRef();
    s.provider.add({
      make: "Honda",
      model: "CR-V",
      inventory_type: "used",
      inventory_status: "sold",
      dealer_id: soldRef,
      dealer_name: "Sold Motors",
      city: "Miami",
      state: "FL",
      distance_miles: 1,
      price: 20_000,
      price_with_fees: 21_000,
    });
    await onList(
      { ref: soldRef, name: "Sold Motors", website: "https://sold.example/" },
      "published",
    );
    const spelled = dealerWithCar(s, { miles: 2, state: "Florida" });
    await onList(spelled, "published");
    expect(counted(await s.reach.workOut(buyer))).toMatchObject({
      dealersWithCar: 1,
      dealersLooked: 1,
      reachable: 1,
    });
    for (const state of ["FL", " fl ", "Florida", "FLORIDA"]) {
      expect(isFloridaDealerState(state), state).toBe(true);
    }
    for (const state of ["GA", "Fla", "", null, undefined]) {
      expect(isFloridaDealerState(state), String(state)).toBe(false);
    }
  });

  it("never changes a car another path stored: its origin and its expiry stay as they were", async () => {
    const s = setUp({ reader: null });
    const buyer = await newBuyer();
    const dealer = dealerWithCar(s);
    await onList(dealer, "published");
    const answer = await s.desk
      .search(listingQuery({ vins: [dealer.car.vin], limit: 1 }), {
        customerId: buyer.customerId,
        searchId: buyer.search.id,
      })
      .catch(() => undefined);
    const stored = answer?.listings ?? [];
    expect(stored).toHaveLength(1);
    await customerScope(database.db, buyer.customerId).run((tx) =>
      storeListings(tx, buyer.customerId, buyer.search.id, stored, s.clock.now(), "saved"),
    );
    const before = await systemRun(database.db, (tx) =>
      tx.select().from(listings).where(eq(listings.searchId, buyer.search.id)),
    );
    s.clock.advanceMinutes(120);
    expect(counted(await s.reach.workOut(buyer)).reachable).toBe(1);
    const after = await systemRun(database.db, (tx) =>
      tx.select().from(listings).where(eq(listings.searchId, buyer.search.id)),
    );
    expect(after).toEqual(before);
  });
});

describe("a fresh reach counted again", () => {
  it("is counted from the members the owner stored, not from the dealers recorded for the search", async () => {
    const s = setUp({ reader: null });
    const buyer = await newBuyer();
    await onList(dealerWithCar(s, { miles: 1 }), "published");
    await onList(dealerWithCar(s, { miles: 2 }), "published");
    const worked = await s.reach.workOut(buyer);
    await recordFor(buyer, worked);
    // The dealers recorded for the search are evidence only: gone, they change no count.
    await systemRun(database.db, (tx) =>
      tx.delete(passDealers).where(eq(passDealers.searchId, buyer.search.id)),
    );
    s.clock.advanceMinutes(30);
    const again = await s.reach.workOut(buyer);
    expect(counted(again)).toEqual(counted(worked));
    expect(s.provider.queries).toHaveLength(1);
  });

  it("keeps a member that was not settled not known, even once its dealer could be emailed", async () => {
    const s = setUp();
    const buyer = await newBuyer();
    const claimed = dealerWithCar(s);
    const row = await onList(claimed, "unread");
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`update dealers set site_claimed_until = now() + interval '1 minute', site_claim_token = gen_random_uuid() where id = ${row.id}`,
      ),
    );
    const worked = await s.reach.workOut(buyer);
    expect(counted(worked)).toMatchObject({ reachable: 0, notKnown: 1 });
    await recordFor(buyer, worked);
    await storeSiteReading(
      database.db,
      row.id,
      readingWith(`sales@${claimed.ref.slice(-4)}.example`),
      { mailServers: new StandInMailServers() },
    );
    s.clock.advanceMinutes(30);
    expect(counted(await s.reach.workOut(buyer))).toMatchObject({ reachable: 0, notKnown: 1 });
  });
});

describe("the reach's deadline", () => {
  it("covers the listings query: a query that has not answered by the deadline fails the reach, and nothing is stored", async () => {
    const s = setUp({ reader: null });
    const buyer = await newBuyer();
    dealerWithCar(s);
    let asked = false;
    s.provider.search = () => {
      asked = true;
      return new Promise(() => {});
    };
    const working = s.reach.workOut(buyer);
    for (let tries = 0; !asked && tries < 200; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(asked).toBe(true);
    s.deadline.fire();
    expect(await working).toEqual({ kind: "failed" });
    expect(
      await systemRun(database.db, (tx) =>
        tx.select().from(listings).where(eq(listings.searchId, buyer.search.id)),
      ),
    ).toEqual([]);
  });

  it("writes nothing for a dealer whose lookup answers after the deadline", async () => {
    const s = setUp({ reader: null });
    const buyer = await newBuyer();
    const late = dealerWithCar(s);
    let answer: () => void = () => {};
    const lookup = s.provider.dealer.bind(s.provider);
    let looking = false;
    s.provider.dealer = async (ref) => {
      looking = true;
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return lookup(ref);
    };
    const working = s.reach.workOut(buyer);
    for (let tries = 0; !looking && tries < 200; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    s.deadline.fire();
    expect(counted(await working)).toMatchObject({ dealersLooked: 1, notKnown: 1 });
    answer();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const listed = await systemRun(database.db, (tx) =>
      tx.select().from(dealers).where(eq(dealers.providerRef, late.ref)),
    );
    expect(listed).toEqual([]);
    expect(
      await systemRun(database.db, (tx) =>
        tx.select().from(passDealers).where(eq(passDealers.searchId, buyer.search.id)),
      ),
    ).toEqual([]);
  });
});

describe("a claim on reading a site", () => {
  it("is taken by one of two reaches that race for it: the site is read once", async () => {
    let reads = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: DealerSiteReader = {
      name: "slow",
      read: async () => {
        reads += 1;
        await gate;
        return readingWith("sales@race.example");
      },
    };
    const s = setUp({ reader: slow });
    const raced = new PassReach({
      db: database.db,
      desk: s.desk,
      siteReader: slow,
      mailServers: new StandInMailServers(),
      clock: s.clock,
      settings: SETTINGS,
      after: s.deadline.after,
    });
    const dealer = dealerWithCar(s);
    await onList(dealer, "unread");
    const one = await newBuyer();
    const two = await newBuyer();
    const both = Promise.all([s.reach.workOut(one), raced.workOut(two)]);
    for (let tries = 0; reads === 0 && tries < 200; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Give the other reach the time to find the claim taken.
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const [first, second] = await both;
    expect(reads).toBe(1);
    const results = [counted(first), counted(second)];
    expect(results.filter((counts) => counts.reachable === 1)).not.toHaveLength(0);
    expect(results.every((counts) => counts.reachable + counts.notKnown === 1)).toBe(true);
  });

  it("is taken over once it has lapsed, and the late holder of the old token changes nothing", async () => {
    const s = setUp();
    const buyer = await newBuyer();
    const dealer = dealerWithCar(s);
    const row = await onList(dealer, "unread");
    const old = randomUUID();
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`update dealers set site_claimed_until = now() - interval '1 minute', site_claim_token = ${old} where id = ${row.id}`,
      ),
    );
    (s.reader as FakeSiteReader).hold(
      dealer.website ?? "",
      readingWith(`sales@${dealer.ref.slice(-4)}.example`),
    );
    expect(counted(await s.reach.workOut(buyer)).reachable).toBe(1);
    expect((s.reader as FakeSiteReader).asked).toEqual([dealer.website]);
    // The holder of the lapsed claim comes back late: its reading is not stored, and it lets go
    // of nothing.
    const [before] = await systemRun(database.db, (tx) =>
      tx.select().from(dealers).where(eq(dealers.id, row.id)),
    );
    expect(
      await storeSiteReading(
        database.db,
        row.id,
        { ...readingWith("x@late.example"), address: null },
        {
          mailServers: new StandInMailServers(),
          claim: { token: old, website: dealer.website ?? "" },
        },
      ),
    ).toBe(false);
    expect(await releaseClaim(database.db, row.id, old)).toBe(false);
    const [after] = await systemRun(database.db, (tx) =>
      tx.select().from(dealers).where(eq(dealers.id, row.id)),
    );
    expect(after).toEqual(before);
  });
});
