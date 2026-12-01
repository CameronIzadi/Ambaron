// A pass's threads with dealers (docs/dealers.md, "The caps and the waves"): openDealerThread and
// its fixed refusals, the ten dealers and the waves of five counted over the whole pass, the
// second wave after three business days on Florida's clock, the record of every dealer looked at,
// and the counts Cameron reads. Nothing reaches the network.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { dealerThreads, passDealers } from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import { reachCounts } from "../src/dealers/directory.js";
import {
  businessDaysBetween,
  FLORIDA_TIMEZONE,
  OPEN_THREAD_REFUSED,
  type OpenedThread,
  openDealerThread,
  secondWaveMayOpen,
} from "../src/dealers/open-thread.js";
import {
  carAt,
  DOMAIN,
  listApp,
  listedDealer,
  livePass,
  newBuyer,
  sendInThread,
  unique,
} from "./dealer-list-fixtures.js";
import { freshDatabase, type Harness } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

type Buyer = Awaited<ReturnType<typeof newBuyer>>;

function open(
  h: Harness,
  buyer: Buyer,
  listingId: string,
  wave: 1 | 2 = 1,
  fullQuote?: () => Promise<boolean>,
) {
  return openDealerThread(
    h.ambaron.db,
    {
      settings: h.ambaron.config,
      domain: DOMAIN,
      now: h.clock.now(),
      ...(fullQuote ? { fullQuote } : {}),
    },
    { customerId: buyer.scope.customerId, listingId, wave },
  );
}

function opened(result: OpenedThread) {
  if (result.status !== "opened") {
    throw new Error(
      `expected a thread, but: ${result.status === "refused" ? result.reason : "it exists"}`,
    );
  }
  return result.thread;
}

/** A buyer with a live pass in Florida and a car at a new dealer with a published address. */
async function ready(h: Harness) {
  const buyer = await newBuyer(h);
  const passId = await livePass(h, buyer.scope);
  return { buyer, passId };
}

async function carAtNewDealer(
  h: Harness,
  buyer: Buyer,
  options: Parameters<typeof listedDealer>[1] = {},
) {
  const dealer = await listedDealer(h, options);
  return { dealer, listingId: await carAt(h, buyer, dealer) };
}

async function recordsOf(passId: string) {
  return systemRun(database.db, (tx) =>
    tx.select().from(passDealers).where(eq(passDealers.passId, passId)),
  );
}

describe("opening a thread with a dealer for a pass", () => {
  it("opens one at the address reachOf chooses, records how it was reached, and gives the same thread again", async () => {
    const { h } = listApp(database);
    const { buyer, passId } = await ready(h);
    const { dealer, listingId } = await carAtNewDealer(h, buyer);
    const thread = opened(await open(h, buyer, listingId));
    expect(thread).toMatchObject({
      passId,
      listingId,
      dealerId: dealer.id,
      wave: 1,
      reachedBy: "published_sales_address",
      theirAddress: dealer.publishedAddress,
      status: "open",
    });
    expect(thread.ourAddress.endsWith(`@${DOMAIN}`)).toBe(true);
    expect(await recordsOf(passId)).toEqual([
      expect.objectContaining({
        dealerId: dealer.id,
        listingId,
        reach: "published_sales_address",
        reachReason: null,
      }),
    ]);
    // Another of the dealer's cars is the same thread: one a pass and a dealer.
    const another = await carAt(h, buyer, dealer);
    expect(await open(h, buyer, another)).toEqual({ status: "exists", thread });
  });

  it("refuses with no live pass, another buyer's car, a dealer or a buyer outside Florida, and a dealer not on the list", async () => {
    const { h } = listApp(database);
    const noPass = await newBuyer(h);
    const car = await carAtNewDealer(h, noPass);
    expect(await open(h, noPass, car.listingId)).toEqual({
      status: "refused",
      reason: OPEN_THREAD_REFUSED.noPass,
    });
    const { buyer } = await ready(h);
    expect(await open(h, buyer, car.listingId)).toEqual({
      status: "refused",
      reason: OPEN_THREAD_REFUSED.listing,
    });
    const elsewhere = await listedDealer(h);
    const georgia = await carAt(h, buyer, elsewhere, "GA");
    expect(await open(h, buyer, georgia)).toEqual({
      status: "refused",
      reason: OPEN_THREAD_REFUSED.dealerState,
    });
    const northern = await newBuyer(h, "10001");
    await livePass(h, northern.scope);
    const theirs = await carAtNewDealer(h, northern);
    expect(await open(h, northern, theirs.listingId)).toEqual({
      status: "refused",
      reason: OPEN_THREAD_REFUSED.buyerState,
    });
    const unknown = await carAt(h, buyer, {
      ...elsewhere,
      providerRef: unique("not-listed-"),
    });
    expect(await open(h, buyer, unknown)).toEqual({
      status: "refused",
      reason: OPEN_THREAD_REFUSED.notOnList,
    });
  });

  it("refuses a dealer that said no, and records it", async () => {
    const { h } = listApp(database);
    const { buyer, passId } = await ready(h);
    const { dealer, listingId } = await carAtNewDealer(h, buyer);
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`insert into dealer_suppressions (scope, dealer_id, reason) values ('dealer', ${dealer.id}, 'opt_out')`,
      ),
    );
    expect(await open(h, buyer, listingId)).toEqual({
      status: "refused",
      reason: OPEN_THREAD_REFUSED.suppressed,
    });
    expect((await recordsOf(passId))[0]).toMatchObject({ reach: "suppressed" });
  });

  it("opens no thread to a dealer it cannot write to, and records why, with its form's facts", async () => {
    const { h } = listApp(database);
    const { buyer, passId } = await ready(h);
    const refused = await carAtNewDealer(h, buyer, {
      address: null,
      reading: {
        state: "refused",
        stoppedAt: "robots",
        reason: "the robots file forbids it",
        pages: [],
        address: null,
        form: null,
        formByScript: false,
        siteMaker: null,
        hiddenAddressSeen: false,
        readAt: new Date(),
      },
    });
    const withForm = await carAtNewDealer(h, buyer, {
      address: null,
      reading: {
        state: "read",
        stoppedAt: null,
        reason: null,
        pages: ["https://dealer.example/", "https://dealer.example/contact"],
        address: null,
        form: {
          url: "https://dealer.example/contact",
          fields: [
            { kind: "email", label: "Email", required: true },
            { kind: "phone", label: "Phone", required: true },
          ],
          challenge: false,
          complete: true,
        },
        formByScript: false,
        siteMaker: "DealerOn",
        hiddenAddressSeen: false,
        readAt: new Date(),
      },
    });
    for (const car of [refused, withForm]) {
      expect(await open(h, buyer, car.listingId)).toEqual({
        status: "refused",
        reason: OPEN_THREAD_REFUSED.notReachable,
      });
    }
    const records = await recordsOf(passId);
    expect(records.find((row) => row.dealerId === refused.dealer.id)).toMatchObject({
      reach: "not_reachable",
      reachReason: "site_refused",
      refusedStep: "robots",
      hasForm: "unknown",
      formDemandsPhone: "unknown",
    });
    expect(records.find((row) => row.dealerId === withForm.dealer.id)).toMatchObject({
      reach: "not_reachable",
      reachReason: "no_visible_address",
      hasForm: "yes",
      formDemandsPhone: "yes",
    });
    const threads = await systemRun(database.db, (tx) =>
      tx.select().from(dealerThreads).where(eq(dealerThreads.passId, passId)),
    );
    expect(threads).toEqual([]);
  });
});

describe("the record of every look, and openings at once", () => {
  it("keeps the form's facts for a reachable dealer too, and a later look refreshes the row", async () => {
    const { h } = listApp(database);
    const { buyer, passId } = await ready(h);
    const { dealer, listingId } = await carAtNewDealer(h, buyer, {
      reading: {
        state: "read",
        stoppedAt: null,
        reason: null,
        pages: ["https://dealer.example/"],
        address: {
          address: `sales@${unique("form")}.example`,
          kind: "role",
          sourceUrl: "https://dealer.example/contact",
          title: null,
        },
        form: {
          url: "https://dealer.example/contact",
          fields: [{ kind: "phone", label: null, required: true }],
          challenge: false,
          complete: true,
        },
        formByScript: false,
        siteMaker: null,
        hiddenAddressSeen: false,
        readAt: new Date(),
      },
    });
    opened(await open(h, buyer, listingId));
    const [first] = await recordsOf(passId);
    expect(first).toMatchObject({
      dealerId: dealer.id,
      reach: "published_sales_address",
      hasForm: "yes",
      formDemandsPhone: "yes",
    });
    h.clock.advanceMinutes(60);
    expect((await open(h, buyer, listingId)).status).toBe("exists");
    const [again] = await recordsOf(passId);
    expect(again?.lookedAt.getTime()).toBeGreaterThan(first?.lookedAt.getTime() ?? 0);
  });

  it("opens one of two at once when the wave has room for one", async () => {
    const { h } = listApp(database, { PASS_WAVE_SIZE: "1", PASS_SECOND_WAVE_MIN_QUOTES: "1" });
    const { buyer } = await ready(h);
    const a = await carAtNewDealer(h, buyer);
    const b = await carAtNewDealer(h, buyer);
    const both = await Promise.all([open(h, buyer, a.listingId), open(h, buyer, b.listingId)]);
    expect(both.map((one) => one.status).sort()).toEqual(["opened", "refused"]);
  });

  it("refuses a pass whose end has passed, though its row still says live", async () => {
    const { h } = listApp(database);
    const { buyer, passId } = await ready(h);
    const car = await carAtNewDealer(h, buyer);
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`update passes set starts_at = now() - interval '2 days', bought_at = now() - interval '2 days', ends_at = now() - interval '1 second' where id = ${passId}`,
      ),
    );
    expect(await open(h, buyer, car.listingId)).toEqual({
      status: "refused",
      reason: OPEN_THREAD_REFUSED.noPass,
    });
  });
});

describe("the caps of a pass", () => {
  it("opens five dealers in a wave and refuses the sixth", async () => {
    const { h } = listApp(database);
    const { buyer } = await ready(h);
    for (let n = 0; n < 5; n += 1) {
      const car = await carAtNewDealer(h, buyer);
      opened(await open(h, buyer, car.listingId));
    }
    const sixth = await carAtNewDealer(h, buyer);
    expect(await open(h, buyer, sixth.listingId)).toEqual({
      status: "refused",
      reason: OPEN_THREAD_REFUSED.waveFull,
    });
  });

  it("refuses the eleventh dealer, counting the threads that were closed", async () => {
    const { h } = listApp(database, { PASS_WAVE_SIZE: "10" });
    const { buyer, passId } = await ready(h);
    for (let n = 0; n < 10; n += 1) {
      const car = await carAtNewDealer(h, buyer);
      opened(await open(h, buyer, car.listingId));
    }
    // Every one closed, as a pass's end or a dealer's no would close them: they still count.
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: sql`now()` })
        .where(eq(dealerThreads.passId, passId)),
    );
    const eleventh = await carAtNewDealer(h, buyer);
    expect(await open(h, buyer, eleventh.listingId)).toEqual({
      status: "refused",
      reason: OPEN_THREAD_REFUSED.dealersMax,
    });
  });
});

describe("the second wave", () => {
  it("opens only three business days after the first wave's first email, over a weekend", async () => {
    // The harness's clock starts on Friday 13 November 2026 at 15:00 UTC, ten in the morning in Miami.
    const { h } = listApp(database);
    const { buyer, passId } = await ready(h);
    const first = await carAtNewDealer(h, buyer);
    const thread = opened(await open(h, buyer, first.listingId));
    const second = await carAtNewDealer(h, buyer);
    // No email out yet: no second wave.
    expect(await open(h, buyer, second.listingId, 2)).toEqual({
      status: "refused",
      reason: OPEN_THREAD_REFUSED.secondWaveClosed,
    });
    expect((await sendInThread(h, buyer.scope, thread.id)).status).toBe("sent");
    // Monday and Tuesday are two business days; Wednesday at 9:59 is still two.
    h.clock.advanceMinutes((4 * 24 + 23) * 60 + 59);
    expect(await open(h, buyer, second.listingId, 2)).toMatchObject({
      reason: OPEN_THREAD_REFUSED.secondWaveClosed,
    });
    h.clock.advanceMinutes(1);
    const later = opened(await open(h, buyer, second.listingId, 2));
    expect(later).toMatchObject({ wave: 2, passId });
  });

  it("stays shut when enough of the first wave gave a full written quote", async () => {
    const { h } = listApp(database);
    const { buyer, passId } = await ready(h);
    for (let n = 0; n < 2; n += 1) {
      const car = await carAtNewDealer(h, buyer);
      const thread = opened(await open(h, buyer, car.listingId));
      expect((await sendInThread(h, buyer.scope, thread.id)).status).toBe("sent");
    }
    h.clock.advanceMinutes(7 * 24 * 60);
    const asked = (quotes: boolean) =>
      buyer.scope.run((tx) =>
        secondWaveMayOpen(tx, {
          customerId: buyer.scope.customerId,
          passId,
          now: h.clock.now(),
          settings: h.ambaron.config,
          fullQuote: async () => quotes,
        }),
      );
    expect(await asked(true)).toBe(false);
    expect(await asked(false)).toBe(true);
    // A quote predicate passed to the opening counts the same way.
    const car = await carAtNewDealer(h, buyer);
    expect(await open(h, buyer, car.listingId, 2, async () => true)).toMatchObject({
      reason: OPEN_THREAD_REFUSED.secondWaveClosed,
    });
  });
});

describe("business days on Florida's clock", () => {
  const at = (iso: string) => new Date(iso);
  it("keeps milliseconds at the boundary", () => {
    const friday = at("2026-11-13T15:00:00.500Z");
    expect(businessDaysBetween(friday, at("2026-11-18T15:00:00.499Z"), FLORIDA_TIMEZONE)).toBe(2);
    expect(businessDaysBetween(friday, at("2026-11-18T15:00:00.500Z"), FLORIDA_TIMEZONE)).toBe(3);
  });

  it("counts Monday to Friday after the first moment, a day only once its time of day is reached", () => {
    // Friday 13 November 2026, 10:00 in Miami.
    const friday = at("2026-11-13T15:00:00Z");
    expect(businessDaysBetween(friday, at("2026-11-14T15:00:00Z"), FLORIDA_TIMEZONE)).toBe(0);
    expect(businessDaysBetween(friday, at("2026-11-16T15:00:00Z"), FLORIDA_TIMEZONE)).toBe(1);
    expect(businessDaysBetween(friday, at("2026-11-18T14:59:00Z"), FLORIDA_TIMEZONE)).toBe(2);
    expect(businessDaysBetween(friday, at("2026-11-18T15:00:00Z"), FLORIDA_TIMEZONE)).toBe(3);
    // A Saturday start counts from Monday.
    const saturday = at("2026-11-14T15:00:00Z");
    expect(businessDaysBetween(saturday, at("2026-11-18T15:00:00Z"), FLORIDA_TIMEZONE)).toBe(3);
    // Late on a Friday in Miami is already Saturday in UTC: the dates and times are Miami's. By
    // UTC's clock Monday evening would make a business day; by Miami's it is not one until 22:00.
    const lateFriday = at("2026-11-14T03:00:00Z");
    expect(businessDaysBetween(lateFriday, at("2026-11-16T23:00:00Z"), FLORIDA_TIMEZONE)).toBe(0);
    expect(businessDaysBetween(lateFriday, at("2026-11-17T03:00:00Z"), FLORIDA_TIMEZONE)).toBe(1);
    expect(businessDaysBetween(friday, friday, FLORIDA_TIMEZONE)).toBe(0);
  });
});

describe("the counts Cameron reads", () => {
  it("counts dealers by reach, the not reachable with a form and a phone, and what came back, by site maker", async () => {
    const own = await freshDatabase();
    try {
      const { h } = listApp(own);
      const { buyer, passId } = await ready(h);
      const reachable = await carAtNewDealer(h, buyer);
      const formOnly = await carAtNewDealer(h, buyer, {
        address: null,
        reading: {
          state: "read",
          stoppedAt: null,
          reason: null,
          pages: ["https://dealer.example/"],
          address: null,
          form: {
            url: "https://dealer.example/contact",
            fields: [{ kind: "phone", label: "Phone", required: true }],
            challenge: false,
            complete: true,
          },
          formByScript: false,
          siteMaker: "DealerOn",
          hiddenAddressSeen: false,
          readAt: new Date(),
        },
      });
      const noSite = await carAtNewDealer(h, buyer, { address: null });
      await systemRun(own.db, (tx) =>
        tx.execute(sql`update dealers set website = null where id = ${noSite.dealer.id}`),
      );
      const thread = opened(await open(h, buyer, reachable.listingId));
      // Written to only once an email of the thread went out.
      expect((await sendInThread(h, buyer.scope, thread.id)).status).toBe("sent");
      await open(h, buyer, formOnly.listingId);
      await open(h, buyer, noSite.listingId);
      await systemRun(own.db, (tx) =>
        tx
          .update(dealerThreads)
          .set({ reply: "asked_for_phone_or_call" })
          .where(eq(dealerThreads.id, thread.id)),
      );
      expect(passId).toBeTruthy();
      const counts = await reachCounts(own.db);
      expect(counts.byReach).toEqual([
        { reach: "not_reachable", reason: "no_visible_address", dealers: 1 },
        { reach: "not_reachable", reason: "no_website", dealers: 1 },
        { reach: "published_sales_address", reason: null, dealers: 1 },
      ]);
      expect(counts.notReachable).toEqual({ dealers: 2, withForm: 1, formDemandsPhone: 1 });
      expect(counts.writtenTo).toEqual({
        dealers: 1,
        byReply: [{ reply: "asked_for_phone_or_call", dealers: 1 }],
      });
      expect(counts.emailsByClass).toEqual([]);
      expect(counts.bySiteMaker).toEqual([
        {
          siteMaker: "Dealer.com",
          dealers: 1,
          notReachable: 0,
          withForm: 0,
          writtenTo: 1,
          noReply: 0,
          askedForCallOrText: 1,
          needsFreeText: 0,
          quoteInAttachment: 0,
          askedAboutAmbaron: 0,
        },
        {
          siteMaker: "DealerOn",
          dealers: 1,
          notReachable: 1,
          withForm: 1,
          writtenTo: 0,
          noReply: 0,
          askedForCallOrText: 0,
          needsFreeText: 0,
          quoteInAttachment: 0,
          askedAboutAmbaron: 0,
        },
        {
          siteMaker: "unknown",
          dealers: 1,
          notReachable: 1,
          withForm: 0,
          writtenTo: 0,
          noReply: 0,
          askedForCallOrText: 0,
          needsFreeText: 0,
          quoteInAttachment: 0,
          askedAboutAmbaron: 0,
        },
      ]);
    } finally {
      await own.close();
    }
  });
});
