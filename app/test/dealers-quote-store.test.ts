// Storing a dealer's written quote (src/dealers/quote-store.ts, drizzle/0014_written_quote_rights.sql):
// the check stored is checkQuote's own, a second reading of one source stores nothing, the run
// role can read quotes and write none, a quote is never changed, and its place in the order is
// the database's to give, for every role. Every dealer, buyer and car here is invented.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import {
  dealerEmails,
  dealerQuoteLines,
  dealerQuotes,
  dealerThreads,
} from "../src/db/schema/pass.js";
import { customers, events, listings, searches } from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { QUOTE_FLAGS, TAX_REASONS } from "../src/dealers/quote-facts.js";
import {
  currentQuotesForSearch,
  QuoteStore,
  type QuoteToRecord,
  threadQuotes,
} from "../src/dealers/quote-store.js";
import { checkQuote, type QuoteLine, quoteLabel } from "../src/dealers/quotes.js";
import { openThread } from "../src/dealers/threads.js";
import { freshDatabase, refusal } from "./helpers.js";

let database: Database;
let store: QuoteStore;
const NOW = new Date("2026-11-29T17:00:00Z");
beforeAll(async () => {
  database = await freshDatabase();
  store = new QuoteStore({ db: database.db, clock: { now: () => NOW }, toleranceCents: 500 });
});
afterAll(async () => {
  await database.close();
});

let counter = 0;
const unique = (prefix: string) => {
  counter += 1;
  return `${prefix}-${counter}`;
};

async function newScope(): Promise<Scope> {
  const [customer] = await systemRun(database.db, (tx) =>
    tx.insert(customers).values({}).returning({ id: customers.id }),
  );
  return customerScope(database.db, customer?.id ?? "");
}

/** A thread of the buyer's and one inbound email of it, with two attachments listed. */
async function threadWithEmail(scope: Scope) {
  const thread = await scope.run((tx) =>
    openThread(tx, {
      customerId: scope.customerId,
      counterparty: "dealer",
      theirAddress: "sales@coral-springs-honda.example",
      domain: "deals.example.org",
    }),
  );
  const emailId = await addInbound(scope, thread.id, thread.ourAddress);
  return { threadId: thread.id, ourAddress: thread.ourAddress, emailId };
}

async function addInbound(scope: Scope, threadId: string, to: string): Promise<string> {
  const [event] = await systemRun(database.db, (tx) =>
    tx
      .insert(events)
      .values({
        customerId: scope.customerId,
        type: "dealer.message",
        source: "test",
        dedupeKey: unique("dealer-event"),
        trust: "dealer",
        payload: { to },
      })
      .returning({ id: events.id }),
  );
  const [email] = await scope.run((tx) =>
    tx
      .insert(dealerEmails)
      .values({
        customerId: scope.customerId,
        threadId,
        direction: "in",
        fromAddress: "sales@coral-springs-honda.example",
        toAddress: to,
        subject: "Re: 2023 Honda CR-V EX-L",
        text: "Your out-the-door price is attached.",
        attachments: [
          { ref: "ses:abc:1", name: "quote.pdf", contentType: "application/pdf", bytes: 4_000 },
          { ref: "ses:abc:2", name: "order.jpg", contentType: "image/jpeg", bytes: 9_000 },
        ],
        eventId: event?.id ?? "",
        verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "pass" },
        senderMatches: true,
        afterClose: false,
      })
      .returning({ id: dealerEmails.id }),
  );
  return email?.id ?? "";
}

/** A stored car of the buyer's, in a Miami-Dade search, at a Florida dealer, for $28,500. */
async function addListing(scope: Scope, over: Partial<typeof listings.$inferInsert> = {}) {
  return systemRun(database.db, async (tx) => {
    const [search] = await tx
      .insert(searches)
      .values({ customerId: scope.customerId, postalCode: "33101" })
      .returning({ id: searches.id });
    const [car] = await tx
      .insert(listings)
      .values({
        customerId: scope.customerId,
        searchId: search?.id ?? "",
        provider: "stand-in",
        providerRef: unique("ref"),
        vin: unique("VIN"),
        year: 2023,
        make: "Honda",
        model: "CR-V",
        trim: "EX-L",
        price: 28_500,
        dealerName: "Coral Springs Honda",
        dealerState: "FL",
        expiresAt: new Date(NOW.getTime() + 30 * 86_400_000),
        ...over,
      })
      .returning({ id: listings.id, searchId: listings.searchId });
    return { listingId: car?.id ?? "", searchId: car?.searchId ?? "" };
  });
}

const line = (kind: QuoteLine["kind"], cents: number, label = "Line"): QuoteLine => ({
  kind,
  label,
  cents,
});

/** The quote of the contract's example: it adds up and its tax is as expected. */
const GOOD: QuoteLine[] = [
  line("price", 2_850_000, "Selling price"),
  line("dealer_fee", 99_900, "Dealer fee"),
  line("add_on", 49_500, "Protection package"),
  line("tax", 184_900, "Sales tax"),
  line("state_fee", 33_800, "Tag and title"),
];
const GOOD_TOTAL = GOOD.reduce((sum, entry) => sum + entry.cents, 0);

function draft(
  ids: { threadId: string; emailId: string },
  scope: Scope,
  over: Partial<QuoteToRecord> = {},
): QuoteToRecord {
  return {
    customerId: scope.customerId,
    threadId: ids.threadId,
    emailId: ids.emailId,
    attachmentRef: null,
    listingId: null,
    statedTotalCents: GOOD_TOTAL,
    lines: GOOD,
    ...over,
  };
}

describe("a quote, as code stores it", () => {
  it("stores the lines, checkQuote's own answer and the facts, with a car code matched", async () => {
    const scope = await newScope();
    const ids = await threadWithEmail(scope);
    const { listingId } = await addListing(scope);
    const answer = await store.record(draft(ids, scope, { listingId, attachmentRef: "ses:abc:1" }));
    expect(answer.status).toBe("recorded");
    const expected = checkQuote({
      lines: GOOD,
      statedTotalCents: GOOD_TOTAL,
      source: { kind: "attachment", emailRef: ids.emailId, attachmentRef: "ses:abc:1" },
    });
    const [row] = await scope.run((tx) => tx.select().from(dealerQuotes));
    expect(row).toMatchObject({
      listingId,
      attachmentRef: "ses:abc:1",
      statedTotalCents: GOOD_TOTAL,
      itemised: expected.itemised,
      sums: expected.sums,
      differenceCents: expected.differenceCents,
      problems: [...expected.problems],
      // Base $28,500 + $999, and up to $495 more if the package is taxed: $29,499 to $29,994.
      // Tax $1,770 + $50 to $1,800 + $50: $1,820 to $1,850. The quote's $1,849 is inside.
      flags: ["tax_as_expected", "has_add_ons"],
      expectedTaxLowCents: 182_000,
      expectedTaxHighCents: 185_000,
      taxReason: null,
      recordedAt: NOW,
    });
    expect(expected.itemised && expected.sums).toBe(true);
    const lines = await scope.run((tx) =>
      tx.select().from(dealerQuoteLines).orderBy(dealerQuoteLines.position),
    );
    expect(lines.map((entry) => [entry.position, entry.kind, entry.label, entry.cents])).toEqual(
      GOOD.map((entry, at) => [at, entry.kind, entry.label, entry.cents]),
    );
  });

  it("stores what does not add up by a cent, has no total or two prices, as checkQuote says", async () => {
    const scope = await newScope();
    const ids = await threadWithEmail(scope);
    const cases: [Partial<QuoteToRecord>, Partial<typeof dealerQuotes.$inferSelect>][] = [
      [
        { statedTotalCents: GOOD_TOTAL + 1 },
        { itemised: true, sums: false, differenceCents: 1, problems: ["lines_do_not_sum"] },
      ],
      [
        { statedTotalCents: null, attachmentRef: "ses:abc:1" },
        { itemised: false, sums: false, differenceCents: null, problems: ["no_total"] },
      ],
      [
        {
          lines: [...GOOD, line("price", 100_000, "Second price")],
          statedTotalCents: GOOD_TOTAL + 100_000,
          attachmentRef: "ses:abc:2",
        },
        { itemised: false, sums: true, differenceCents: 0, problems: ["two_prices"] },
      ],
    ];
    for (const [over, expected] of cases) {
      const answer = await store.record(draft(ids, scope, over));
      expect(answer.status).toBe("recorded");
      expect(answer.quote, JSON.stringify(over).slice(0, 60)).toMatchObject(expected);
      const quote = draft(ids, scope, over);
      const check = checkQuote({
        lines: quote.lines,
        statedTotalCents: quote.statedTotalCents,
        source: { kind: "email_text", emailRef: quote.emailId },
      });
      expect(answer.quote.problems).toEqual(check.problems);
      // Not judged: a quote that is not itemised for that alone, and otherwise for want of a car.
      expect(answer.quote).toMatchObject({
        taxReason: answer.quote.itemised ? "no_listing" : "quote_not_itemised",
        expectedTaxLowCents: null,
      });
    }
  });

  it("cleans a hostile label before it is stored, so the check finds no unclean label", async () => {
    const scope = await newScope();
    const ids = await threadWithEmail(scope);
    const hostile = [
      "Doc fee\u202Eeef",
      "Fee, see https://evil.example/pay now",
      `Fee ${"x".repeat(500)}`,
    ];
    const answer = await store.record(
      draft(ids, scope, {
        lines: [
          line("price", 2_850_000, hostile[0]),
          line("dealer_fee", 99_900, hostile[1]),
          line("tax", 184_900, hostile[2]),
        ],
        statedTotalCents: 2_850_000 + 99_900 + 184_900,
      }),
    );
    expect(answer.quote.problems).not.toContain("label_not_clean");
    expect(answer.quote.lines.map((entry) => entry.label)).toEqual(hostile.map(quoteLabel));
    for (const label of answer.quote.lines.map((entry) => entry.label)) {
      expect(label).not.toContain("\u202E");
      expect(label).not.toContain("https://");
      expect(label.length).toBeLessThanOrEqual(80);
    }
  });

  it("stores nothing twice for one source, and refuses a different reading of it", async () => {
    const scope = await newScope();
    const ids = await threadWithEmail(scope);
    expect((await store.record(draft(ids, scope))).status).toBe("recorded");
    const again = await store.record(draft(ids, scope));
    expect(again.status).toBe("already_recorded");
    const other = await store.record(draft(ids, scope, { statedTotalCents: GOOD_TOTAL + 100 }));
    expect(other.status).toBe("different_reading");
    expect(other.quote.statedTotalCents).toBe(GOOD_TOTAL);
    const relabelled = await store.record(
      draft(ids, scope, { lines: [...GOOD.slice(0, 4), line("state_fee", 33_800, "Tag")] }),
    );
    expect(relabelled.status).toBe("different_reading");
    const rows = await scope.run((tx) => tx.select().from(dealerQuotes));
    expect(rows).toHaveLength(1);
    // The email's own words and each attachment are sources of their own.
    expect((await store.record(draft(ids, scope, { attachmentRef: "ses:abc:1" }))).status).toBe(
      "recorded",
    );
  });

  it("refuses a quote on an email of another thread, an outgoing one, or an attachment it does not list", async () => {
    const scope = await newScope();
    const ids = await threadWithEmail(scope);
    const other = await threadWithEmail(scope);
    expect(await refusal(store.record(draft(ids, scope, { emailId: other.emailId })))).toContain(
      "a quote rests on an inbound email of its thread",
    );
    expect(
      await refusal(store.record(draft(ids, scope, { attachmentRef: "ses:abc:9" }))),
    ).toContain("a quote rests on an inbound email of its thread");
    // Another buyer's thread or email: the paired keys refuse it.
    const stranger = await newScope();
    const theirs = await threadWithEmail(stranger);
    expect(await refusal(store.record(draft(theirs, scope)))).not.toBe("nothing was refused");
    expect(
      await refusal(
        store.record(draft({ threadId: ids.threadId, emailId: theirs.emailId }, scope)),
      ),
    ).not.toBe("nothing was refused");
  });

  it("gives each quote its place in the order from the database, a thread's latest being its current one", async () => {
    const scope = await newScope();
    const ids = await threadWithEmail(scope);
    const second = await addInbound(scope, ids.threadId, ids.ourAddress);
    const first = await store.record(draft(ids, scope));
    const corrected = await store.record(
      draft({ ...ids, emailId: second }, scope, {
        statedTotalCents: GOOD_TOTAL - 64_000,
        lines: [...GOOD.slice(0, 1), line("dealer_fee", 35_900, "Dealer fee"), ...GOOD.slice(2)],
      }),
    );
    expect(corrected.quote.seq).toBeGreaterThan(first.quote.seq);
    const quotes = await scope.run((tx) => threadQuotes(tx, ids.threadId));
    expect(quotes.map((quote) => quote.id)).toEqual([first.quote.id, corrected.quote.id]);
  });
});

describe("who may write a quote", () => {
  it("lets the run role read the buyer's quotes and lines and write neither", async () => {
    const scope = await newScope();
    const ids = await threadWithEmail(scope);
    const { quote } = await store.record(draft(ids, scope));
    const [seen] = await scope.run((tx) => tx.select().from(dealerQuotes));
    expect(seen?.id).toBe(quote.id);
    // No insert at all, so a run cannot store a quote whose check it chose itself.
    expect(
      await refusal(
        scope.run((tx) =>
          tx.insert(dealerQuotes).values({
            customerId: scope.customerId,
            threadId: ids.threadId,
            emailId: ids.emailId,
            attachmentRef: "ses:abc:2",
            statedTotalCents: 1,
            itemised: true,
            sums: true,
            differenceCents: 0,
            problems: [],
            flags: ["tax_as_expected"],
            expectedTaxLowCents: 0,
            expectedTaxHighCents: 0,
            recordedAt: NOW,
          }),
        ),
      ),
    ).toContain("permission denied");
    expect(
      await refusal(
        scope.run((tx) =>
          tx.insert(dealerQuoteLines).values({
            customerId: scope.customerId,
            quoteId: quote.id,
            position: 9,
            kind: "discount",
            label: "Run's own",
            cents: -100_000,
          }),
        ),
      ),
    ).toContain("permission denied");
    for (const work of [
      (s: Scope) =>
        s.run((tx) =>
          tx.update(dealerQuotes).set({ itemised: false }).where(eq(dealerQuotes.id, quote.id)),
        ),
      (s: Scope) => s.run((tx) => tx.delete(dealerQuotes).where(eq(dealerQuotes.id, quote.id))),
      (s: Scope) =>
        s.run((tx) =>
          tx
            .update(dealerQuoteLines)
            .set({ cents: 1 })
            .where(eq(dealerQuoteLines.quoteId, quote.id)),
        ),
      (s: Scope) =>
        s.run((tx) => tx.delete(dealerQuoteLines).where(eq(dealerQuoteLines.quoteId, quote.id))),
    ]) {
      expect(await refusal(work(scope))).toContain("permission denied");
    }
    // Another buyer sees none of it.
    const stranger = await newScope();
    expect(await stranger.run((tx) => tx.select().from(dealerQuotes))).toEqual([]);
    expect(await stranger.run((tx) => tx.select().from(dealerQuoteLines))).toEqual([]);
  });

  it("never changes a quote or a line, whoever asks, except the car the database lets go", async () => {
    const scope = await newScope();
    const ids = await threadWithEmail(scope);
    const { listingId } = await addListing(scope);
    const { quote } = await store.record(draft(ids, scope, { listingId }));
    for (const change of [
      (tx: Parameters<Parameters<typeof systemRun>[1]>[0]) =>
        tx.update(dealerQuotes).set({ statedTotalCents: 1 }).where(eq(dealerQuotes.id, quote.id)),
      (tx: Parameters<Parameters<typeof systemRun>[1]>[0]) =>
        tx.update(dealerQuotes).set({ flags: [] }).where(eq(dealerQuotes.id, quote.id)),
      (tx: Parameters<Parameters<typeof systemRun>[1]>[0]) =>
        tx
          .update(dealerQuoteLines)
          .set({ label: "Changed" })
          .where(eq(dealerQuoteLines.quoteId, quote.id)),
    ]) {
      expect(await refusal(systemRun(database.db, change))).toContain(
        "a written quote is never changed",
      );
    }
    // The stored car's time is up and the housekeeping deletes its row: the quote stays, carless.
    await systemRun(database.db, (tx) => tx.delete(listings).where(eq(listings.id, listingId)));
    const [kept] = await scope.run((tx) =>
      tx.select().from(dealerQuotes).where(eq(dealerQuotes.id, quote.id)),
    );
    expect(kept).toMatchObject({ listingId: null, statedTotalCents: GOOD_TOTAL, seq: quote.seq });
  });

  it("refuses a seq that is not the one the database just gave, for the owner role too", async () => {
    const scope = await newScope();
    const ids = await threadWithEmail(scope);
    const { quote } = await store.record(draft(ids, scope));
    const insertWith = (seq: number, ref: string) =>
      systemRun(database.db, (tx) =>
        tx.execute(sql`insert into dealer_quotes (seq, customer_id, thread_id, email_id,
          attachment_ref, stated_total_cents, itemised, sums, difference_cents, problems, flags,
          tax_reason, recorded_at)
          overriding system value
          values (${seq}, ${scope.customerId}, ${ids.threadId}, ${ids.emailId}, ${ref}, 100,
            false, false, null, '{}', '{}', 'no_listing', now())`),
      );
    expect(await refusal(insertWith(quote.seq + 1000, "ses:abc:1"))).toContain(
      "a quote's place in the order is the database's to give",
    );
    expect(await refusal(insertWith(quote.seq, "ses:abc:2"))).toMatch(
      /database's to give|dealer_quotes_seq_unique/,
    );
  });

  it("runs the seq check with its owner's right, a fixed search path, and nobody's EXECUTE", async () => {
    const [fn] = await systemRun(database.db, async (tx) => {
      const result = await tx.execute(sql`
        select p.prosecdef as definer, p.proconfig as config,
               has_function_privilege('ambaron_app', p.oid, 'EXECUTE') as run_executes,
               exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                        where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_executes,
               has_sequence_privilege('ambaron_app', 'dealer_quotes_seq_seq', 'USAGE')
                 or has_sequence_privilege('ambaron_app', 'dealer_quotes_seq_seq', 'SELECT') as run_on_sequence
          from pg_proc p where p.proname = 'dealer_quotes_seq_given'`);
      return (result as unknown as { rows: Record<string, unknown>[] }).rows ?? result;
    });
    expect(fn).toEqual({
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
      run_executes: false,
      public_executes: false,
      run_on_sequence: false,
    });
  });
});

describe("the fixed codes of a stored quote", () => {
  it("are the code's own lists, each taken by the database, and nothing else is", async () => {
    const scope = await newScope();
    const ids = await threadWithEmail(scope);
    // Each write rests on an email of its own, so the one source each has is never taken twice.
    const write = async (values: Record<string, unknown>) => {
      const emailId = await addInbound(scope, ids.threadId, ids.ourAddress);
      return systemRun(database.db, (tx) =>
        tx.insert(dealerQuotes).values({
          customerId: scope.customerId,
          threadId: ids.threadId,
          emailId,
          attachmentRef: null,
          statedTotalCents: 100,
          itemised: false,
          sums: false,
          problems: [],
          flags: [],
          taxReason: "no_listing",
          recordedAt: NOW,
          ...values,
        }),
      );
    };
    const problems = checkQuote({
      lines: [],
      statedTotalCents: null,
      source: { kind: "email_text", emailRef: "e" },
    }).problems;
    expect(problems.length).toBeGreaterThan(0);
    for (const problem of [
      "no_lines",
      "too_many_lines",
      "amount_not_real",
      "wrong_sign",
      "label_not_clean",
      "no_price",
      "two_prices",
      "no_tax_or_fee",
      "no_total",
      "total_not_real",
      "lines_do_not_sum",
    ]) {
      expect(await refusal(write({ problems: [problem] })), problem).toBe("nothing was refused");
    }
    for (const flag of QUOTE_FLAGS) {
      expect(await refusal(write({ flags: [flag] })), flag).toBe("nothing was refused");
    }
    for (const reason of TAX_REASONS) {
      expect(await refusal(write({ taxReason: reason })), reason).toBe("nothing was refused");
    }
    expect(await refusal(write({ flags: ["great_deal"] }))).toContain("dealer_quotes_codes_check");
    expect(await refusal(write({ problems: ["fine"] }))).toContain("dealer_quotes_codes_check");
    expect(await refusal(write({ taxReason: "close_enough" }))).toContain(
      "dealer_quotes_tax_check",
    );
    // A tax judged has both ends and no reason; one not judged has a reason and neither end.
    expect(
      await refusal(write({ taxReason: null, expectedTaxLowCents: 10, expectedTaxHighCents: 20 })),
    ).toBe("nothing was refused");
    expect(
      await refusal(
        write({ taxReason: "no_listing", expectedTaxLowCents: 10, expectedTaxHighCents: 20 }),
      ),
    ).toContain("dealer_quotes_tax_check");
    expect(
      await refusal(write({ taxReason: null, expectedTaxLowCents: 30, expectedTaxHighCents: 20 })),
    ).toContain("dealer_quotes_tax_check");
    // What checkQuote cannot answer is refused too.
    expect(await refusal(write({ sums: true, differenceCents: 5 }))).toContain(
      "dealer_quotes_check_check",
    );
    expect(await refusal(write({ itemised: true, statedTotalCents: null }))).toContain(
      "dealer_quotes_check_check",
    );
  });
});

describe("reading a search's current quotes", () => {
  it("gives each thread's latest quote for the search's cars, with the stored car's dealer", async () => {
    const scope = await newScope();
    const ids = await threadWithEmail(scope);
    const { listingId, searchId } = await addListing(scope);
    await store.record(draft(ids, scope, { listingId }));
    const later = await addInbound(scope, ids.threadId, ids.ourAddress);
    const latest = await store.record(
      draft({ ...ids, emailId: later }, scope, { listingId, statedTotalCents: GOOD_TOTAL + 5 }),
    );
    // A quote matched to no car is in no search.
    const loose = await threadWithEmail(scope);
    await store.record(draft(loose, scope));
    const current = await scope.run((tx) => currentQuotesForSearch(tx, searchId));
    expect(current.map((entry) => [entry.quote.id, entry.dealerName, entry.car?.model])).toEqual([
      [latest.quote.id, "Coral Springs Honda", "CR-V"],
    ]);
    expect(current[0]?.quote.lines).toHaveLength(GOOD.length);
  });

  it("keeps the thread's threads apart from another buyer's", async () => {
    const scope = await newScope();
    const ids = await threadWithEmail(scope);
    await store.record(draft(ids, scope));
    const stranger = await newScope();
    expect(await stranger.run((tx) => threadQuotes(tx, ids.threadId))).toEqual([]);
    const [thread] = await scope.run((tx) =>
      tx.select().from(dealerThreads).where(eq(dealerThreads.id, ids.threadId)),
    );
    expect(thread?.id).toBe(ids.threadId);
  });
});
