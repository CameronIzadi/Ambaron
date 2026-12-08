// The Desk link's reads and its one write (src/dealers/desk-store.ts, docs/desk.md): a token's
// page is open only while its thread is an open thread of the buyer's live pass that may contact
// dealers, no one said no, the car is stored and the buyer is not being deleted, with one answer
// for every other case; a typed quote is stored as a Desk row of code's words with its quote
// checked against those words, the thread's reply raised and the buyer told as for an email's
// quote; a VIN that is not the thread's car's, lines that do not add up and the day's limit
// store nothing; and each new quote becomes the current one. Every buyer, dealer, address and
// car is invented; nothing reaches a network or a model.

import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { passOutreach } from "../src/billing/pass-outreach.js";
import type { Database } from "../src/db/client.js";
import {
  dealerEmails,
  dealerNews,
  dealerSuppressions,
  dealerThreads,
} from "../src/db/schema/pass.js";
import { actions, customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import type { DeskQuote } from "../src/dealers/desk-form.js";
import { deskText } from "../src/dealers/desk-form.js";
import { deskToken } from "../src/dealers/desk-link.js";
import { DeskStore } from "../src/dealers/desk-store.js";
import { DealerNewsDesk } from "../src/dealers/news.js";
import { NEWS_SENTENCES } from "../src/dealers/news-wording.js";
import { noOutreach } from "../src/dealers/outreach.js";
import { currentQuote } from "../src/dealers/quote-facts.js";
import { threadQuotes } from "../src/dealers/quote-store.js";
import { Vault } from "../src/secrets/vault.js";
import { timerSettingsFrom } from "../src/timers/settings.js";
import { type DealerBuyer, dealerBuyer } from "./dealer-run-fixtures.js";
import { freshDatabase, type Harness, harness, refusal, replyOnce } from "./helpers.js";
import { NOW, unique, VIN } from "./quote-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** A quote that adds up: 28,500 + 999 + 495 - 500 + 1,770 + 425.10 = 31,689.10. */
const QUOTE: DeskQuote = {
  priceCents: 2_850_000,
  fees: [{ label: "Doc fee", cents: 99_900 }],
  addOns: [{ label: "Protection package", cents: 49_500 }],
  credits: [{ label: "Loyalty rebate", cents: 50_000 }],
  taxCents: 177_000,
  governmentFeesCents: 42_510,
  totalCents: 3_168_910,
  vin: VIN,
  stockNumber: "H1234",
};

function setUp(over: { submitsPerDay?: number; outreach?: "pass" | "none" } = {}) {
  const h = harness(database, {
    script: replyOnce("Hello."),
    env: { PASS_NEWS_PER_DAY: "6" },
  });
  const news = new DealerNewsDesk({
    db: database.db,
    clock: h.clock,
    outbox: h.ambaron.outbox,
    timerSettings: timerSettingsFrom(h.ambaron.config),
    newsPerDay: 6,
    secondWaveMinQuotes: 2,
  });
  const vault = h.ambaron.vault;
  const store = new DeskStore({
    db: database.db,
    clock: { now: () => NOW },
    vault,
    toleranceCents: 500,
    outreach: over.outreach === "none" ? noOutreach : passOutreach(h.ambaron.config),
    news,
    submitsPerDay: over.submitsPerDay ?? 5,
  });
  return { h, store, vault };
}

type Set = ReturnType<typeof setUp>;

const tokenOf = (set: Set, buyer: DealerBuyer) => deskToken(set.vault, buyer.threadId);

async function deskRows(buyer: DealerBuyer) {
  return systemRun(database.db, (tx) =>
    tx
      .select()
      .from(dealerEmails)
      .where(and(eq(dealerEmails.threadId, buyer.threadId), eq(dealerEmails.via, "desk")))
      .orderBy(dealerEmails.seq),
  );
}

async function emailCount(buyer: DealerBuyer): Promise<number> {
  const [row] = await systemRun(database.db, (tx) =>
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(dealerEmails)
      .where(eq(dealerEmails.threadId, buyer.threadId)),
  );
  return row?.count ?? 0;
}

/** QUOTE with its price and total lowered by `n` hundred dollars: a different quote that adds up. */
function lowered(n: number): DeskQuote {
  return {
    ...QUOTE,
    priceCents: QUOTE.priceCents - n * 10_000,
    totalCents: QUOTE.totalCents - n * 10_000,
  };
}

/** How many texts are recorded for the buyer: the buyer's news of a Desk quote is one. */
async function textsTo(buyer: DealerBuyer): Promise<number> {
  const [row] = await systemRun(database.db, (tx) =>
    tx
      .select({ count: sql<number>`count(*)::int` })
      .from(actions)
      .where(and(eq(actions.customerId, buyer.customerId), eq(actions.kind, "message.send"))),
  );
  return row?.count ?? 0;
}

async function newBuyer(set: Set, over: Parameters<typeof dealerBuyer>[2] = {}) {
  return dealerBuyer(set.h as Harness, database, over);
}

describe("reading a Desk link", () => {
  it("shows the dealership and the thread's car, and changes nothing", async () => {
    const set = setUp();
    const buyer = await newBuyer(set);
    const before = await emailCount(buyer);
    const read = await set.store.read(tokenOf(set, buyer));
    expect(read).toEqual({
      status: "open",
      dealershipName: "Coral Springs Honda",
      car: { year: 2023, make: "Honda", model: "CR-V", trim: "EX-L", vin: VIN, stockNumber: null },
      // The ZIP the first text and the first call give the dealer: the buyer's search's.
      zip: "33101",
      current: null,
    });
    expect(await emailCount(buyer)).toBe(before);
  });

  it("gives one answer to a token that is not a link of ours", async () => {
    const set = setUp();
    const buyer = await newBuyer(set);
    const other = new Vault(Buffer.alloc(32, 7));
    for (const token of [
      "",
      "nonsense",
      `${buyer.threadId}.${"0".repeat(32)}`,
      deskToken(other, buyer.threadId),
      deskToken(set.vault, "00000000-0000-4000-8000-000000000000"),
    ]) {
      expect(await set.store.read(token)).toEqual({ status: "closed" });
      expect(await set.store.submit(token, QUOTE)).toEqual({ status: "closed" });
    }
    expect(await deskRows(buyer)).toEqual([]);
  });

  it("is closed once the thread is closed", async () => {
    const set = setUp();
    const buyer = await newBuyer(set);
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: new Date() })
        .where(eq(dealerThreads.id, buyer.threadId)),
    );
    expect(await set.store.read(tokenOf(set, buyer))).toEqual({ status: "closed" });
    expect(await set.store.submit(tokenOf(set, buyer), QUOTE)).toEqual({ status: "closed" });
    expect(await deskRows(buyer)).toEqual([]);
  });

  it("is closed when the pass has ended, or is past its end by the database's clock", async () => {
    const set = setUp();
    for (const pass of ["ended", "past_end"] as const) {
      const buyer = await newBuyer(set, { pass });
      expect(await set.store.read(tokenOf(set, buyer))).toEqual({ status: "closed" });
      expect(await set.store.submit(tokenOf(set, buyer), QUOTE)).toEqual({ status: "closed" });
      expect(await deskRows(buyer)).toEqual([]);
    }
  });

  it("is closed when the pass may not contact dealers", async () => {
    const set = setUp({ outreach: "none" });
    const buyer = await newBuyer(set);
    expect(await set.store.read(tokenOf(set, buyer))).toEqual({ status: "closed" });
    expect(await set.store.submit(tokenOf(set, buyer), QUOTE)).toEqual({ status: "closed" });
  });

  it("is closed when the dealer said no, or the thread's dealer address did", async () => {
    const set = setUp();
    const byDealer = await newBuyer(set);
    await systemRun(database.db, (tx) =>
      tx
        .insert(dealerSuppressions)
        .values({ scope: "dealer", dealerId: byDealer.dealerId, reason: "manual" }),
    );
    expect(await set.store.read(tokenOf(set, byDealer))).toEqual({ status: "closed" });
    expect(await set.store.submit(tokenOf(set, byDealer), QUOTE)).toEqual({ status: "closed" });

    const byAddress = await newBuyer(set);
    const address = `${unique("sales")}@coral-springs-honda.example`;
    await systemRun(database.db, async (tx) => {
      await tx
        .update(dealerThreads)
        .set({ theirAddress: address })
        .where(eq(dealerThreads.id, byAddress.threadId));
      await tx.insert(dealerSuppressions).values({ scope: "address", address, reason: "manual" });
    });
    expect(await set.store.read(tokenOf(set, byAddress))).toEqual({ status: "closed" });
    expect(await set.store.submit(tokenOf(set, byAddress), QUOTE)).toEqual({ status: "closed" });
  });

  it("is closed while the buyer is being deleted", async () => {
    const set = setUp();
    const buyer = await newBuyer(set);
    await systemRun(database.db, (tx) =>
      tx.update(customers).set({ closingAt: new Date() }).where(eq(customers.id, buyer.customerId)),
    );
    expect(await set.store.read(tokenOf(set, buyer))).toEqual({ status: "closed" });
    expect(await set.store.submit(tokenOf(set, buyer), QUOTE)).toEqual({ status: "closed" });
  });
});

describe("sending a quote on the Desk page", () => {
  it("stores code's words as a Desk row, checks the quote against them and tells the buyer", async () => {
    const set = setUp();
    const buyer = await newBuyer(set);
    expect(await set.store.submit(tokenOf(set, buyer), QUOTE)).toEqual({ status: "stored" });

    const [row, ...more] = await deskRows(buyer);
    expect(more).toEqual([]);
    expect(row).toMatchObject({
      direction: "in",
      via: "desk",
      text: deskText(QUOTE),
      subject: "Quote form: 2023 Honda CR-V EX-L",
      eventId: null,
      actionId: null,
      verdicts: null,
      senderMatches: true,
      afterClose: false,
      attachments: [],
      replyClass: "full_quote",
    });

    const quotes = await systemRun(database.db, (tx) => threadQuotes(tx, buyer.threadId));
    const quote = currentQuote(quotes);
    expect(quote).toMatchObject({
      emailId: row?.id,
      sourceCheck: "amounts_in_text",
      statedTotalCents: QUOTE.totalCents,
      listingId: buyer.listingId,
      differenceCents: 0,
    });
    expect(quote?.lines.find((line) => line.kind === "discount")?.cents).toBe(-50_000);

    const [thread] = await systemRun(database.db, (tx) =>
      tx
        .select({ reply: dealerThreads.reply })
        .from(dealerThreads)
        .where(eq(dealerThreads.id, buyer.threadId)),
    );
    expect(thread?.reply).toBe("full_quote");

    const news = await systemRun(database.db, (tx) =>
      tx.select().from(dealerNews).where(eq(dealerNews.threadId, buyer.threadId)),
    );
    expect(news).toHaveLength(1);
    expect(news[0]).toMatchObject({ kind: "quote_arrived", emailId: row?.id, quoteId: quote?.id });
    const [text] = await systemRun(database.db, (tx) =>
      tx
        .select({ payload: actions.payload, status: actions.status })
        .from(actions)
        .where(eq(actions.id, news[0]?.actionId ?? "")),
    );
    expect(String((text?.payload as { body?: unknown } | undefined)?.body).split("\n")[0]).toBe(
      NEWS_SENTENCES.quoteArrived("Coral Springs Honda"),
    );
    expect(text?.status).toBe("sent");
  });

  it("refuses a VIN that is not the thread's car's and stores nothing", async () => {
    const set = setUp();
    const buyer = await newBuyer(set);
    expect(
      await set.store.submit(tokenOf(set, buyer), { ...QUOTE, vin: "2HGCV1F30PA000999" }),
    ).toEqual({ status: "wrong_vin" });
    expect(await deskRows(buyer)).toEqual([]);
    // In any case, the VIN is the car's.
    expect(
      await set.store.submit(tokenOf(set, buyer), { ...QUOTE, vin: VIN.toLowerCase() }),
    ).toEqual({ status: "stored" });
  });

  it("refuses lines that do not add up to the total and stores nothing", async () => {
    const set = setUp();
    const buyer = await newBuyer(set);
    expect(
      await set.store.submit(tokenOf(set, buyer), { ...QUOTE, totalCents: QUOTE.totalCents + 100 }),
    ).toEqual({ status: "not_summed", differenceCents: 100 });
    expect(await deskRows(buyer)).toEqual([]);
  });

  it("takes each new quote as the current one, and starts the form from the newest", async () => {
    const set = setUp();
    const buyer = await newBuyer(set);
    const token = tokenOf(set, buyer);
    expect(await set.store.submit(token, QUOTE)).toEqual({ status: "stored" });
    const second: DeskQuote = {
      ...QUOTE,
      priceCents: QUOTE.priceCents - 100_000,
      totalCents: QUOTE.totalCents - 100_000,
      addOns: [],
    };
    const lower = { ...second, totalCents: second.totalCents - 49_500 };
    expect(await set.store.submit(token, lower)).toEqual({ status: "stored" });
    const quotes = await systemRun(database.db, (tx) => threadQuotes(tx, buyer.threadId));
    expect(quotes).toHaveLength(2);
    expect(currentQuote(quotes)?.statedTotalCents).toBe(lower.totalCents);
    const read = await set.store.read(token);
    expect(read.status === "open" && read.current).toEqual({
      ...lower,
      stockNumber: null,
    });
  });

  it("refuses past the day's limit of Desk rows on one thread", async () => {
    const set = setUp({ submitsPerDay: 2 });
    const buyer = await newBuyer(set);
    const token = tokenOf(set, buyer);
    expect(await set.store.submit(token, QUOTE)).toEqual({ status: "stored" });
    expect(await set.store.submit(token, lowered(1))).toEqual({ status: "stored" });
    expect(await set.store.submit(token, lowered(2))).toEqual({ status: "cap" });
    expect(await deskRows(buyer)).toHaveLength(2);
    // Rows older than a day no longer count.
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerEmails)
        .set({ createdAt: sql`now() - interval '25 hours'` })
        .where(and(eq(dealerEmails.threadId, buyer.threadId), eq(dealerEmails.via, "desk"))),
    );
    expect(await set.store.submit(token, lowered(2))).toEqual({ status: "stored" });
  });

  it("keeps the same quote sent again as the one stored, using none of the day's limit", async () => {
    const set = setUp({ submitsPerDay: 2 });
    const buyer = await newBuyer(set);
    const token = tokenOf(set, buyer);
    expect(await set.store.submit(token, QUOTE)).toEqual({ status: "stored" });
    const texts = await textsTo(buyer);
    // A second press, and the same lines typed with the VIN in lower case and no stock number.
    expect(await set.store.submit(token, QUOTE)).toEqual({ status: "stored" });
    expect(
      await set.store.submit(token, { ...QUOTE, vin: VIN.toLowerCase(), stockNumber: null }),
    ).toEqual({ status: "stored" });
    expect(await deskRows(buyer)).toHaveLength(1);
    expect(await systemRun(database.db, (tx) => threadQuotes(tx, buyer.threadId))).toHaveLength(1);
    expect(await textsTo(buyer)).toBe(texts);
    // The day's two are still there to use; a changed label is a new quote.
    const relabelled = { ...QUOTE, fees: [{ label: "Documentation fee", cents: 99_900 }] };
    expect(await set.store.submit(token, relabelled)).toEqual({ status: "stored" });
    expect(await set.store.submit(token, lowered(1))).toEqual({ status: "cap" });
    expect(await deskRows(buyer)).toHaveLength(2);
  });

  it("lets no run store a Desk row", async () => {
    const set = setUp();
    const buyer = await newBuyer(set);
    expect(
      await refusal(
        buyer.scope.run((tx) =>
          tx.insert(dealerEmails).values({
            customerId: buyer.customerId,
            threadId: buyer.threadId,
            direction: "in",
            via: "desk",
            fromAddress: "a@b.example",
            toAddress: buyer.ourAddress,
            subject: "x",
            text: "x",
            senderMatches: true,
            afterClose: false,
          }),
        ),
      ),
      // Whichever of the two triggers on the insert speaks first: an inbound row of a run's is an
      // email with its event, and a run never stores a Desk row.
    ).toMatch(/never a row typed on the Desk page|rests on a dealer email event/);
  });
});
