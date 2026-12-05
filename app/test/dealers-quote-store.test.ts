// Storing a dealer's written quote (src/dealers/quote-store.ts and the written quotes' rights
// migration): the check stored is checkQuote's own, what code established about the source and
// the car, a second reading of one source, the dealership and the run's claim, a stored quote
// sealed for every role, and its place in the order given by the database. Every dealer, buyer
// and car here is invented.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { dealerEmails, dealerQuoteLines, dealerQuotes } from "../src/db/schema/pass.js";
import { actions, listings } from "../src/db/schema.js";
import { ClaimLost, systemRun } from "../src/db/scope.js";
import { QUOTE_FLAGS, TAX_REASONS } from "../src/dealers/quote-facts.js";
import {
  amountsIn,
  currentQuotesForSearch,
  QuoteStore,
  type QuoteToRecord,
  threadQuotes,
  vinsIn,
} from "../src/dealers/quote-store.js";
import { checkQuote, type QuoteLine, quoteLabel } from "../src/dealers/quotes.js";
import { freshDatabase, refusal } from "./helpers.js";
import {
  addInbound,
  type Buyer,
  NOW,
  newBuyer,
  PRINTED,
  PRINTED_TOTAL,
  QUOTE_TEXT,
  takeOver,
  VIN,
} from "./quote-fixtures.js";

let database: Database;
let store: QuoteStore;
beforeAll(async () => {
  database = await freshDatabase();
  store = new QuoteStore({ db: database.db, clock: { now: () => NOW }, toleranceCents: 500 });
});
afterAll(async () => {
  await database.close();
});

const line = (kind: QuoteLine["kind"], cents: number, label = "Line"): QuoteLine => ({
  kind,
  label,
  cents,
});

function draft(buyer: Buyer, over: Partial<QuoteToRecord> = {}): QuoteToRecord {
  return {
    customerId: buyer.scope.customerId,
    claim: buyer.claim,
    emailId: buyer.emailId,
    attachmentNumber: null,
    vinHint: null,
    statedTotalCents: PRINTED_TOTAL,
    lines: PRINTED,
    ...over,
  };
}

async function quotesOf(buyer: Buyer) {
  return buyer.scope.run((tx) => tx.select().from(dealerQuotes));
}

describe("reading the email's own words", () => {
  it("finds every printed amount, as the strict parser reads it, and every whole VIN", () => {
    const found = amountsIn(QUOTE_TEXT);
    for (const entry of PRINTED) {
      expect(found.has(entry.cents), String(entry.cents)).toBe(true);
    }
    expect(found.has(PRINTED_TOTAL)).toBe(true);
    expect([...amountsIn("Credit ($500.00), fee -$99.00; and 1,2345 or 12.5")].sort()).toEqual(
      [-50_000, -9_900].sort(),
    );
    expect(vinsIn(`vin ${VIN.toLowerCase()}, not X${VIN} nor ${VIN}9`)).toEqual(new Set([VIN]));
  });
});

describe("a quote, as code stores it", () => {
  it("stores the lines, checkQuote's own answer, the source checked and the car found by code", async () => {
    const buyer = await newBuyer(database);
    const answer = await store.record(draft(buyer));
    expect(answer).toMatchObject({ status: "recorded", car: "matched" });
    const expected = checkQuote({
      lines: PRINTED,
      statedTotalCents: PRINTED_TOTAL,
      source: { kind: "email_text", emailRef: buyer.emailId },
    });
    const [row] = await quotesOf(buyer);
    expect(row).toMatchObject({
      listingId: buyer.listingId,
      threadId: buyer.threadId,
      sourceCheck: "amounts_in_text",
      supersedesId: null,
      itemised: expected.itemised,
      sums: expected.sums,
      differenceCents: expected.differenceCents,
      problems: [...expected.problems],
      // Base $29,499 to $29,994: tax $1,820 to $1,850, widened by $2 for rounding.
      flags: ["tax_within_range", "has_add_ons"],
      expectedTaxLowCents: 181_800,
      expectedTaxHighCents: 185_200,
      taxReason: null,
      lineCount: 5,
    });
  });

  it("says the source was not checked for an attachment, or when an amount is not in the words", async () => {
    const buyer = await newBuyer(database);
    const fromFile = await store.record(draft(buyer, { attachmentNumber: 1 }));
    expect(fromFile.status === "recorded" && fromFile.quote).toMatchObject({
      sourceCheck: "not_checked",
      attachmentRef: "ses:abc:1",
    });
    const other = await newBuyer(database);
    const misread = await store.record(
      draft(other, {
        lines: [...PRINTED.slice(0, 4), line("state_fee", 33_900, "Tag and title")],
        statedTotalCents: PRINTED_TOTAL + 100,
      }),
    );
    expect(misread.status === "recorded" && misread.quote.sourceCheck).toBe("not_checked");
  });

  it("takes a discount or trade-in printed with no sign as the credit it is, and says so in a flag", async () => {
    const buyer = await newBuyer(database, {
      text: "Price 30,000.00 Discount 500.00 Dealer fee 999.00 Tax 1,800.00 Total 32,299.00",
    });
    const answer = await store.record(
      draft(buyer, {
        lines: [
          line("price", 3_000_000),
          line("discount", 50_000),
          line("dealer_fee", 99_900),
          line("tax", 180_000),
        ],
        statedTotalCents: 3_229_900,
      }),
    );
    expect(answer.status === "recorded" && answer.quote).toMatchObject({
      sourceCheck: "amounts_in_text",
      sums: true,
    });
    if (answer.status !== "recorded") throw new Error("not recorded");
    expect(answer.quote.lines[1]?.cents).toBe(-50_000);
    expect(answer.quote.flags).toContain("sign_assumed");
  });

  it("stores what does not add up by a cent, has no total, two prices, or a total and no lines", async () => {
    const buyer = await newBuyer(database);
    const cases: [Partial<QuoteToRecord>, Record<string, unknown>][] = [
      [
        { statedTotalCents: PRINTED_TOTAL + 1 },
        { itemised: true, sums: false, differenceCents: 1, problems: ["lines_do_not_sum"] },
      ],
      [
        { statedTotalCents: null, attachmentNumber: 1 },
        { itemised: false, differenceCents: null, problems: ["no_total"] },
      ],
      [
        {
          lines: [...PRINTED, line("price", 100_000, "Second price")],
          statedTotalCents: PRINTED_TOTAL + 100_000,
          attachmentNumber: 2,
        },
        { itemised: false, sums: true, differenceCents: 0, problems: ["two_prices"] },
      ],
    ];
    for (const [over, expected] of cases) {
      const answer = await store.record(draft(buyer, over));
      expect(answer.status, JSON.stringify(over).slice(0, 40)).toBe("recorded");
      if (answer.status === "recorded") {
        expect(answer.quote).toMatchObject(expected);
      }
    }
    const totalOnly = await newBuyer(database);
    const bare = await store.record(draft(totalOnly, { lines: [], statedTotalCents: 3_100_000 }));
    expect(bare.status === "recorded" && bare.quote).toMatchObject({
      itemised: false,
      lines: [],
      problems: ["no_lines", "no_price", "no_tax_or_fee"],
    });
  });

  it("stores a difference past a 32-bit integer", async () => {
    const buyer = await newBuyer(database);
    const lines = Array.from({ length: 60 }, () => line("other", 100_000_000));
    const answer = await store.record(draft(buyer, { lines, statedTotalCents: 100 }));
    expect(answer.status === "recorded" && answer.quote.differenceCents).toBe(100 - 6_000_000_000);
  });

  it("cleans a hostile label before it is stored", async () => {
    const buyer = await newBuyer(database);
    const hostile = [
      "Doc fee‮eef",
      "Fee, see https://evil.example/pay now",
      `Fee ${"x".repeat(500)}`,
    ];
    const answer = await store.record(
      draft(buyer, {
        lines: [
          line("price", 2_850_000, hostile[0]),
          line("dealer_fee", 99_900, hostile[1]),
          line("tax", 184_900, hostile[2]),
        ],
        statedTotalCents: 2_850_000 + 99_900 + 184_900,
      }),
    );
    if (answer.status !== "recorded") throw new Error("not recorded");
    expect(answer.quote.problems).not.toContain("label_not_clean");
    expect(answer.quote.lines.map((entry) => entry.label)).toEqual(hostile.map(quoteLabel));
  });
});

describe("the car a quote is for", () => {
  it("is matched only from a whole VIN in the email's words that one stored car has", async () => {
    const hinted = await newBuyer(database);
    // A VIN the model gives that is not in the words matches nothing.
    const away = await store.record(draft(hinted, { vinHint: "1HGCV1F30PA999999" }));
    expect(away).toMatchObject({ status: "recorded", car: "vin_not_in_email" });
    expect(away.status === "recorded" && away.quote.listingId).toBeNull();
    const none = await newBuyer(database, { text: "Out the door: $32,181.00." });
    expect(await store.record(draft(none))).toMatchObject({ car: "no_vin_in_email" });
    const stranger = await newBuyer(database, { vin: "5J6RW2H89NA000777" });
    expect(await store.record(draft(stranger))).toMatchObject({ car: "no_stored_car" });
  });

  it("is ambiguous when the VIN leads to two stored cars, and the hint chooses among the words' VINs", async () => {
    const buyer = await newBuyer(database);
    const { addListing } = await import("./quote-fixtures.js");
    await addListing(database, buyer.scope.customerId);
    expect(await store.record(draft(buyer))).toMatchObject({ car: "ambiguous" });
    const OTHER = "5J6RW2H89NA000777";
    const two = await newBuyer(database, { text: `${QUOTE_TEXT}\nAlso in stock: ${OTHER}.` });
    const second = await addListing(database, two.scope.customerId, { vin: OTHER });
    expect(await store.record(draft(two))).toMatchObject({ car: "ambiguous" });
    const chosen = await store.record(draft(two, { attachmentNumber: 1, vinHint: OTHER }));
    expect(chosen.status === "recorded" && chosen.quote.listingId).toBe(second.listingId);
  });
});

describe("a second reading of one source", () => {
  it("stores nothing for the same lines, and leaves the first row's car as it was", async () => {
    const buyer = await newBuyer(database);
    await store.record(draft(buyer));
    const again = await store.record(draft(buyer, { vinHint: "1HGCV1F30PA999999" }));
    expect(again.status).toBe("already_recorded");
    const rows = await quotesOf(buyer);
    expect(rows.map((row) => row.listingId)).toEqual([buyer.listingId]);
  });

  it("replaces the first once, when better established, keeps the first, and refuses the rest", async () => {
    const buyer = await newBuyer(database);
    const typo = [...PRINTED.slice(0, 4), line("state_fee", 33_900, "Tag and title")];
    const first = await store.record(
      draft(buyer, { lines: typo, statedTotalCents: PRINTED_TOTAL + 100 }),
    );
    expect(first.status === "recorded" && first.quote.sourceCheck).toBe("not_checked");
    // Not better established: refused, the first stands.
    const worse = await store.record(
      draft(buyer, { lines: typo, statedTotalCents: PRINTED_TOTAL + 200 }),
    );
    expect(worse.status).toBe("different_reading");
    const better = await store.record(draft(buyer));
    expect(better.status).toBe("replaced");
    if (better.status !== "replaced" || first.status !== "recorded") throw new Error("not stored");
    expect(better.quote.supersedesId).toBe(first.quote.id);
    expect(
      await store.record(draft(buyer, { statedTotalCents: PRINTED_TOTAL + 300 })),
    ).toMatchObject({ status: "different_reading" });
    const rows = await quotesOf(buyer);
    expect(rows).toHaveLength(2);
    // An attachment that did not add up, replaced by a reading that does.
    const file = await store.record(
      draft(buyer, { attachmentNumber: 2, statedTotalCents: PRINTED_TOTAL + 5 }),
    );
    expect(file.status).toBe("recorded");
    expect((await store.record(draft(buyer, { attachmentNumber: 2 }))).status).toBe("replaced");
    // The other listed attachment is a source of its own.
    expect((await store.record(draft(buyer, { attachmentNumber: 1 }))).status).toBe("recorded");
  });
});

describe("which quote is a thread's current one", () => {
  it("is the latest source email's, however late an older email was read", async () => {
    const buyer = await newBuyer(database);
    const newer = await addInbound(database, buyer.scope, buyer.threadId, buyer.ourAddress, {
      text: QUOTE_TEXT.replace("32,181.00", "31,541.00").replace("999.00", "359.00"),
    });
    const later = await store.record(
      draft(buyer, {
        emailId: newer.emailId,
        lines: [
          PRINTED[0] as QuoteLine,
          line("dealer_fee", 35_900, "Dealer fee"),
          ...PRINTED.slice(2),
        ],
        statedTotalCents: 3_154_100,
      }),
    );
    // The older email read only now: stored later, and still not current.
    const older = await store.record(draft(buyer));
    const quotes = await buyer.scope.run((tx) => threadQuotes(tx, buyer.threadId));
    expect(quotes.map((quote) => quote.id)).toEqual([
      older.status === "recorded" ? older.quote.id : "",
      later.status === "recorded" ? later.quote.id : "",
    ]);
    const current = await buyer.scope.run((tx) => currentQuotesForSearch(tx, buyer.searchId));
    expect(current.map((entry) => entry.quote.id)).toEqual([
      later.status === "recorded" ? later.quote.id : "",
    ]);
    expect(current[0]).toMatchObject({ dealerName: "Coral Springs Honda", car: { model: "CR-V" } });
  });
});

describe("who a quote is from, and which run", () => {
  it("refuses an email of another thread, an outgoing one, an unlisted attachment, or a run with no email", async () => {
    const buyer = await newBuyer(database);
    const other = await newBuyer(database);
    expect(await store.record(draft(buyer, { emailId: other.emailId }))).toEqual({
      status: "not_this_thread",
    });
    // An outgoing email of the thread's own, resting on its sent email action, as code stores one.
    const outgoingId = await systemRun(database.db, async (tx) => {
      const [action] = await tx
        .insert(actions)
        .values({
          customerId: buyer.scope.customerId,
          kind: "email.send",
          idempotencyKey: `quote-test-${buyer.threadId}`,
          payload: { threadId: buyer.threadId },
          status: "sent",
          policyReason: "for a test",
        })
        .returning({ id: actions.id });
      const [email] = await tx
        .insert(dealerEmails)
        .values({
          customerId: buyer.scope.customerId,
          threadId: buyer.threadId,
          direction: "out",
          fromAddress: buyer.ourAddress,
          toAddress: "sales@coral-springs-honda.example",
          subject: "Your quote",
          text: QUOTE_TEXT,
          actionId: action?.id ?? "",
        })
        .returning({ id: dealerEmails.id });
      return email?.id ?? "";
    });
    expect(outgoingId).not.toBe("");
    expect(await store.record(draft(buyer, { emailId: outgoingId }))).toEqual({
      status: "not_this_thread",
    });
    expect(await store.record(draft(buyer, { attachmentNumber: 3 }))).toEqual({
      status: "no_such_attachment",
    });
    expect(
      await store.record(draft(buyer, { claim: { ...buyer.claim, eventId: other.eventId } })),
    ).toEqual({ status: "no_thread" });
    expect(await quotesOf(buyer)).toEqual([]);
  });

  it("takes an email whose DMARC was gray when SPF or DKIM passed for the From domain itself", async () => {
    const gray = { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "gray" } as const;
    for (const over of [
      { verdicts: gray, envelopeDomain: "coral-springs-honda.example", dkimDomains: [] },
      { verdicts: gray, envelopeDomain: null, dkimDomains: ["mail.coral-springs-honda.example"] },
    ]) {
      const buyer = await newBuyer(database, over);
      expect((await store.record(draft(buyer))).status, JSON.stringify(over)).toBe("recorded");
    }
  });

  it("refuses an email that is not the dealership's own, and so does the database", async () => {
    const gray = { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "gray" } as const;
    for (const over of [
      { from: "someone@other-domain.example" },
      {
        verdicts: {
          spam: "pass",
          virus: "pass",
          spf: "pass",
          dkim: "pass",
          dmarc: "fail",
        } as const,
      },
      // DMARC gray, and neither SPF nor DKIM for the From domain: the dealer's mail vendor's.
      {
        verdicts: gray,
        envelopeDomain: "bounce.dealer-crm.example",
        dkimDomains: ["dealer-crm.example"],
      },
      // Stored before the two facts were kept.
      { verdicts: gray, envelopeDomain: null, dkimDomains: [] },
    ]) {
      const buyer = await newBuyer(database, over);
      expect(await store.record(draft(buyer)), JSON.stringify(over)).toEqual({
        status: "not_dealership",
      });
      expect(
        await refusal(
          systemRun(database.db, (tx) =>
            tx.insert(dealerQuotes).values({
              customerId: buyer.scope.customerId,
              threadId: buyer.threadId,
              emailId: buyer.emailId,
              sourceCheck: "not_checked",
              itemised: false,
              sums: false,
              problems: [],
              flags: [],
              taxReason: "no_listing",
              lineCount: 0,
              recordedAt: NOW,
            }),
          ),
        ),
      ).toContain("only from the dealership's own authenticated email");
    }
  });

  it("on a dealer's free mail address, takes only that exact address, in code and in the database", async () => {
    const theirAddress = "coralspringshondasales@gmail.com";
    const colleague = await newBuyer(database, { theirAddress, from: "someone.else@gmail.com" });
    expect(await store.record(draft(colleague))).toEqual({ status: "not_dealership" });
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(dealerQuotes).values({
            customerId: colleague.scope.customerId,
            threadId: colleague.threadId,
            emailId: colleague.emailId,
            sourceCheck: "not_checked",
            itemised: false,
            sums: false,
            problems: [],
            flags: [],
            taxReason: "no_listing",
            lineCount: 0,
            recordedAt: NOW,
          }),
        ),
      ),
    ).toContain("only from the dealership's own authenticated email");
    const dealer = await newBuyer(database, { theirAddress });
    expect((await store.record(draft(dealer))).status).toBe("recorded");
  });

  it("stores nothing for a run that has been replaced", async () => {
    const buyer = await newBuyer(database);
    await takeOver(database, buyer.eventId);
    await expect(store.record(draft(buyer))).rejects.toBeInstanceOf(ClaimLost);
    expect(await quotesOf(buyer)).toEqual([]);
    expect(
      (await store.record(draft(buyer, { claim: { ...buyer.claim, attempt: 2 } }))).status,
    ).toBe("recorded");
  });
});

describe("who may write a quote", () => {
  it("lets the run role read the buyer's quotes and lines and write neither", async () => {
    const buyer = await newBuyer(database);
    const answer = await store.record(draft(buyer));
    if (answer.status !== "recorded") throw new Error("not recorded");
    const { quote } = answer;
    expect((await quotesOf(buyer)).map((row) => row.id)).toEqual([quote.id]);
    for (const work of [
      () =>
        buyer.scope.run((tx) =>
          tx.insert(dealerQuoteLines).values({
            customerId: buyer.scope.customerId,
            quoteId: quote.id,
            position: 9,
            kind: "discount",
            label: "Run's own",
            cents: -100_000,
          }),
        ),
      () =>
        buyer.scope.run((tx) =>
          tx.update(dealerQuotes).set({ itemised: false }).where(eq(dealerQuotes.id, quote.id)),
        ),
      () => buyer.scope.run((tx) => tx.delete(dealerQuotes).where(eq(dealerQuotes.id, quote.id))),
      () =>
        buyer.scope.run((tx) =>
          tx.delete(dealerQuoteLines).where(eq(dealerQuoteLines.quoteId, quote.id)),
        ),
    ]) {
      expect(await refusal(work())).toContain("permission denied");
    }
    const stranger = await newBuyer(database);
    expect(await quotesOf(stranger)).toEqual([]);
  });

  it("seals a quote for the owner too: no change, no deletion, no line after, but the car the database lets go", async () => {
    const buyer = await newBuyer(database);
    const answer = await store.record(draft(buyer));
    if (answer.status !== "recorded") throw new Error("not recorded");
    const { quote } = answer;
    for (const work of [
      () =>
        systemRun(database.db, (tx) =>
          tx.update(dealerQuotes).set({ statedTotalCents: 1 }).where(eq(dealerQuotes.id, quote.id)),
        ),
      // A plain update of the car to null, while the car's row is still there.
      () =>
        systemRun(database.db, (tx) =>
          tx.update(dealerQuotes).set({ listingId: null }).where(eq(dealerQuotes.id, quote.id)),
        ),
      () =>
        systemRun(database.db, (tx) =>
          tx.delete(dealerQuotes).where(eq(dealerQuotes.id, quote.id)),
        ),
    ]) {
      expect(await refusal(work())).toContain("a written quote is sealed");
    }
    for (const work of [
      () =>
        systemRun(database.db, (tx) =>
          tx
            .update(dealerQuoteLines)
            .set({ cents: 1 })
            .where(eq(dealerQuoteLines.quoteId, quote.id)),
        ),
      () =>
        systemRun(database.db, (tx) =>
          tx.delete(dealerQuoteLines).where(eq(dealerQuoteLines.quoteId, quote.id)),
        ),
    ]) {
      expect(await refusal(work())).toContain("its lines are never changed");
    }
    // A line added after the quote's own transaction is refused when its transaction commits.
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(dealerQuoteLines).values({
            customerId: buyer.scope.customerId,
            quoteId: quote.id,
            position: 5,
            kind: "discount",
            label: "Late",
            cents: -100,
          }),
        ),
      ),
    ).toContain("all stored with it, and none after");
    // A quote stored with fewer lines than it says is refused at its commit.
    const lonely = await newBuyer(database);
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(dealerQuotes).values({
            customerId: lonely.scope.customerId,
            threadId: lonely.threadId,
            emailId: lonely.emailId,
            sourceCheck: "not_checked",
            itemised: false,
            sums: false,
            problems: [],
            flags: [],
            taxReason: "no_listing",
            lineCount: 2,
            recordedAt: NOW,
          }),
        ),
      ),
    ).toContain("all stored with it, and none after");
    // The stored car's time is up and the housekeeping deletes its row: the quote stays, carless.
    await systemRun(database.db, (tx) =>
      tx.delete(listings).where(eq(listings.id, buyer.listingId)),
    );
    const [kept] = await quotesOf(buyer);
    expect(kept).toMatchObject({
      listingId: null,
      statedTotalCents: PRINTED_TOTAL,
      seq: quote.seq,
    });
  });

  it("gives every quote its place in the order from the database, whatever an insert names", async () => {
    const buyer = await newBuyer(database);
    const first = await store.record(draft(buyer));
    if (first.status !== "recorded") throw new Error("not recorded");
    await systemRun(database.db, (tx) =>
      tx.execute(sql`insert into dealer_quotes (seq, customer_id, thread_id, email_id,
        attachment_ref, source_check, stated_total_cents, itemised, sums, difference_cents,
        problems, flags, tax_reason, line_count, recorded_at)
        values (${first.quote.seq}, ${buyer.scope.customerId}, ${buyer.threadId}, ${buyer.emailId},
          'ses:abc:1', 'not_checked', 100, false, false, null, '{}', '{}', 'no_listing', 0, now())`),
    );
    const rows = await buyer.scope.run((tx) =>
      tx.select({ seq: dealerQuotes.seq }).from(dealerQuotes).orderBy(dealerQuotes.seq),
    );
    expect(rows).toHaveLength(2);
    expect(rows[1]?.seq).toBeGreaterThan(first.quote.seq);
  });

  it("runs the order's trigger with its owner's right, a fixed search path, and nobody's EXECUTE", async () => {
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
    const buyer = await newBuyer(database);
    // Each write rests on an email of its own, so each is a first reading of its own source.
    const write = async (values: Record<string, unknown>) => {
      const { emailId } = await addInbound(database, buyer.scope, buyer.threadId, buyer.ourAddress);
      return systemRun(database.db, (tx) =>
        tx.insert(dealerQuotes).values({
          customerId: buyer.scope.customerId,
          threadId: buyer.threadId,
          emailId,
          sourceCheck: "not_checked",
          statedTotalCents: 100,
          itemised: false,
          sums: false,
          problems: [],
          flags: [],
          taxReason: "no_listing",
          lineCount: 0,
          recordedAt: NOW,
          ...values,
        }),
      );
    };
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
    expect(await refusal(write({ sourceCheck: "verified" }))).toContain(
      "dealer_quotes_codes_check",
    );
    expect(await refusal(write({ taxReason: "close_enough" }))).toContain(
      "dealer_quotes_tax_check",
    );
    // Each branch of the tax CHECK, a null reason with null ends among them.
    expect(
      await refusal(write({ taxReason: null, expectedTaxLowCents: 10, expectedTaxHighCents: 20 })),
    ).toBe("nothing was refused");
    for (const values of [
      { taxReason: null, expectedTaxLowCents: null, expectedTaxHighCents: null },
      { taxReason: null, expectedTaxLowCents: 10, expectedTaxHighCents: null },
      { taxReason: "no_listing", expectedTaxLowCents: 10, expectedTaxHighCents: 20 },
      { taxReason: null, expectedTaxLowCents: 30, expectedTaxHighCents: 20 },
    ]) {
      expect(await refusal(write(values)), JSON.stringify(values)).toContain(
        "dealer_quotes_tax_check",
      );
    }
    expect(await refusal(write({ sums: true, differenceCents: 5 }))).toContain(
      "dealer_quotes_check_check",
    );
    expect(await refusal(write({ sums: true, differenceCents: null }))).toContain(
      "dealer_quotes_check_check",
    );
    expect(await refusal(write({ itemised: true, statedTotalCents: null }))).toContain(
      "dealer_quotes_check_check",
    );
  });
});
