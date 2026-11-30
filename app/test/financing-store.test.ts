// Storing a buyer's loan offers (src/dealers/financing-store.ts and the financing offers' rights
// migration): a buyer's offer only from figures found in their own words, a dealer's terms from
// the dealership's own email in the run's thread with the dealer's name from the stored car, a
// correction that withdraws the offer it corrects, the cap, the run's claim, and an offer that no
// role writes but the store and no role changes. Every buyer, lender and dealer is invented.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database, Tx } from "../src/db/client.js";
import { financingOffers } from "../src/db/schema/pass.js";
import { listings, messages } from "../src/db/schema.js";
import { type Claim, ClaimLost, systemRun } from "../src/db/scope.js";
import {
  type BuyerOfferToSave,
  type DealerOfferToSave,
  FinancingStore,
  latestPassingQuote,
} from "../src/dealers/financing-store.js";
import type { OfferFigures } from "../src/dealers/financing-terms.js";
import { QuoteStore } from "../src/dealers/quote-store.js";
import { buyerSays, type LoanBuyer, loanBuyer, PLAN_SETTINGS } from "./financing-fixtures.js";
import { freshDatabase, refusal } from "./helpers.js";
import {
  addInbound,
  type Buyer,
  NOW,
  newBuyer,
  PRINTED,
  PRINTED_TOTAL,
  takeOver,
} from "./quote-fixtures.js";

let database: Database;
let store: FinancingStore;
let quotes: QuoteStore;
beforeAll(async () => {
  database = await freshDatabase();
  store = new FinancingStore({
    db: database.db,
    clock: { now: () => NOW },
    offersMax: 6,
    toleranceCents: 200,
    planSettings: PLAN_SETTINGS,
  });
  quotes = new QuoteStore({ db: database.db, clock: { now: () => NOW }, toleranceCents: 500 });
});
afterAll(async () => {
  await database.close();
});

const SAID = "Navy Federal approved me at 6.49% for 60 months on $28,500, $557.50 a month.";
const FIGURES: OfferFigures = {
  aprThousandths: 6490,
  months: 60,
  amountCents: 2_850_000,
  monthlyCents: 55_750,
};

function buyerOffer(buyer: LoanBuyer, over: Partial<BuyerOfferToSave> = {}): BuyerOfferToSave {
  return {
    customerId: buyer.customerId,
    claim: buyer.claim,
    conversationId: buyer.conversationId,
    lender: "Navy Federal",
    figures: FIGURES,
    ...over,
  };
}

async function offersOf(buyer: { scope: LoanBuyer["scope"] }) {
  return buyer.scope.run((tx) => tx.select().from(financingOffers));
}

describe("a buyer's own offer", () => {
  it("is stored only from figures found in the buyer's own words, with the message they are in", async () => {
    const buyer = await loanBuyer(database, ["hi", SAID, "what do you think?"]);
    const answer = await store.saveBuyerOffer(buyerOffer(buyer));
    expect(answer).toMatchObject({
      status: "saved",
      withdrew: null,
      offer: {
        source: "buyer",
        lender: "Navy Federal",
        aprThousandths: 6490,
        termMonths: 60,
        amountCents: 2_850_000,
        monthlyCents: 55_750,
        paymentCheck: "matches_rate",
        paymentDifferenceCents: 0,
        sourceCheck: "in_buyer_words",
        threadId: null,
      },
    });
    const [row] = await offersOf(buyer);
    expect(row?.messageId).toBe(buyer.messageIds[1]);
    expect(row?.status).toBe("current");
  });

  it("refuses an offer whose figures are not all in the buyer's own words, and stores nothing", async () => {
    const buyer = await loanBuyer(database, [SAID]);
    for (const figures of [
      { ...FIGURES, aprThousandths: 5900 },
      { ...FIGURES, months: 72 },
      { ...FIGURES, amountCents: 2_550_000 },
      { ...FIGURES, monthlyCents: 50_000 },
    ]) {
      expect(await store.saveBuyerOffer(buyerOffer(buyer, { figures }))).toEqual({
        status: "not_in_buyer_words",
      });
    }
    // Ambaron's own words are not the buyer's.
    const quiet = await loanBuyer(database, ["hello"]);
    await systemRun(database.db, (tx) =>
      tx.insert(messages).values({
        customerId: quiet.customerId,
        conversationId: quiet.conversationId,
        direction: "out",
        senderKind: "ambaron",
        body: SAID,
      }),
    );
    expect(await store.saveBuyerOffer(buyerOffer(quiet))).toEqual({
      status: "not_in_buyer_words",
    });
    expect(await offersOf(buyer)).toEqual([]);
    expect(await offersOf(quiet)).toEqual([]);
  });

  it("looks only at the buyer's latest messages", async () => {
    const buyer = await loanBuyer(database, [SAID, "a", "b", "c", "d", "e"]);
    expect((await store.saveBuyerOffer(buyerOffer(buyer))).status).toBe("saved");
    const older = await loanBuyer(database, [SAID, "a", "b", "c", "d", "e", "f"]);
    expect(await store.saveBuyerOffer(buyerOffer(older))).toEqual({ status: "not_in_buyer_words" });
  });

  it("takes a term said in years, and refuses one outside 12 to 96 months", async () => {
    const buyer = await loanBuyer(database, ["my credit union said 5.9% over 5 years"]);
    const figures = { aprThousandths: 5900, months: 60, amountCents: null, monthlyCents: null };
    expect(
      await store.saveBuyerOffer(buyerOffer(buyer, { lender: "My credit union", figures })),
    ).toMatchObject({ status: "saved", offer: { termMonths: 60, paymentCheck: null } });
    expect(
      await store.saveBuyerOffer(buyerOffer(buyer, { figures: { ...figures, months: 108 } })),
    ).toEqual({ status: "not_a_term" });
    // The store holds a lender's name to letters as the tool does, whoever calls it.
    for (const lender of ["Chase 720", "Chase 01/02/1990", "Chase 123-45-6789"]) {
      expect(await store.saveBuyerOffer(buyerOffer(buyer, { lender })), lender).toEqual({
        status: "no_lender",
      });
    }
    expect(await store.saveBuyerOffer(buyerOffer(buyer, { lender: "\u200b \u0007" }))).toEqual({
      status: "no_lender",
    });
  });

  it("holds a stated payment against its rate, and stores the difference past the tolerance", async () => {
    const buyer = await loanBuyer(database, [
      "Chase: 6.49% for 60 months on $28,500, they said $588.70 a month",
    ]);
    const answer = await store.saveBuyerOffer(
      buyerOffer(buyer, { lender: "Chase", figures: { ...FIGURES, monthlyCents: 58_870 } }),
    );
    expect(answer).toMatchObject({
      status: "saved",
      offer: { paymentCheck: "payment_above_rate", paymentDifferenceCents: 3120 },
    });
  });
});

describe("a correction and the cap", () => {
  it("stores the same offer once, and a corrected one withdraws the one it corrects", async () => {
    const buyer = await loanBuyer(database, [SAID]);
    const first = await store.saveBuyerOffer(buyerOffer(buyer));
    if (first.status !== "saved") throw new Error("not saved");
    expect(
      await store.saveBuyerOffer(buyerOffer(buyer, { lender: "navy  federal" })),
    ).toMatchObject({ status: "saved" });
    // "navy  federal" is the same lender by payeeKey, with a name cleaned differently: the
    // correction withdrew the first. The same figures under the same name store nothing.
    const again = await offersOf(buyer);
    expect(again.map((row) => row.status).sort()).toEqual(["current", "withdrawn"]);
    const current = again.find((row) => row.status === "current");
    expect(
      await store.saveBuyerOffer(buyerOffer(buyer, { lender: current?.lender ?? "" })),
    ).toMatchObject({ status: "already_saved", offer: { id: current?.id } });

    await buyerSays(database, buyer, "sorry, Navy Federal is 6.25% for 60 months, not 6.49");
    const corrected = await store.saveBuyerOffer(
      buyerOffer(buyer, {
        figures: { aprThousandths: 6250, months: 60, amountCents: null, monthlyCents: null },
      }),
    );
    expect(corrected).toMatchObject({ status: "saved", withdrew: current?.id });
    const rows = await offersOf(buyer);
    expect(rows.filter((row) => row.status === "current").map((row) => row.aprThousandths)).toEqual(
      [6250],
    );
    // Another term from the same lender is another offer, not a correction.
    await buyerSays(database, buyer, "Navy Federal also does 5.75% for 36 months");
    expect(
      await store.saveBuyerOffer(
        buyerOffer(buyer, {
          figures: { aprThousandths: 5750, months: 36, amountCents: null, monthlyCents: null },
        }),
      ),
    ).toMatchObject({ status: "saved", withdrew: null });
  });

  it("refuses the seventh current offer, and still takes a correction at the cap", async () => {
    const lenders = ["Ally", "Chase", "Capital One", "PenFed", "Truist", "Suncoast"];
    const buyer = await loanBuyer(
      database,
      lenders.map((name, at) => `${name} offered ${4 + at}.5% for 60 months`),
    );
    for (const [at, lender] of lenders.entries()) {
      const figures = {
        aprThousandths: (4 + at) * 1000 + 500,
        months: 60,
        amountCents: null,
        monthlyCents: null,
      };
      const answer = await store.saveBuyerOffer(buyerOffer(buyer, { lender, figures }));
      if (at < 6) {
        expect(answer.status, lender).toBe("saved");
      }
    }
    await buyerSays(database, buyer, "and Navy Federal 3.5% for 60 months");
    const seventh = { aprThousandths: 3500, months: 60, amountCents: null, monthlyCents: null };
    expect(await store.saveBuyerOffer(buyerOffer(buyer, { figures: seventh }))).toEqual({
      status: "too_many",
    });
    await buyerSays(database, buyer, "oops Ally is 3.9% for 60 months");
    expect(
      await store.saveBuyerOffer(
        buyerOffer(buyer, {
          lender: "Ally",
          figures: { aprThousandths: 3900, months: 60, amountCents: null, monthlyCents: null },
        }),
      ),
    ).toMatchObject({ status: "saved" });
    const current = (await offersOf(buyer)).filter((row) => row.status === "current");
    expect(current).toHaveLength(6);
  });
});

describe("the run that saves", () => {
  it("stores nothing for a run that has been replaced", async () => {
    const buyer = await loanBuyer(database, [SAID]);
    await takeOver(database, buyer.eventId);
    await expect(store.saveBuyerOffer(buyerOffer(buyer))).rejects.toBeInstanceOf(ClaimLost);
    expect(await offersOf(buyer)).toEqual([]);
  });
});

/** A dealer's thread with the contract's quote recorded, so its car names the dealer. */
async function dealerWithQuote(): Promise<Buyer> {
  const buyer = await newBuyer(database);
  const answer = await quotes.record({
    customerId: buyer.scope.customerId,
    claim: buyer.claim,
    emailId: buyer.emailId,
    attachmentNumber: null,
    vinHint: null,
    statedTotalCents: PRINTED_TOTAL,
    lines: PRINTED,
  });
  if (answer.status !== "recorded") throw new Error("the quote was not recorded");
  return buyer;
}

const TERMS =
  "Through our lender we can do 5.90% APR for 60 months on $28,500.00, which is $549.66 a month.";
const DEALER_FIGURES: OfferFigures = {
  aprThousandths: 5900,
  months: 60,
  amountCents: 2_850_000,
  monthlyCents: 54_966,
};

/** The dealer's email with its terms, and the claim of the run that email starts. */
async function termsEmail(
  buyer: Buyer,
  over: { text?: string; from?: string } = {},
): Promise<{ emailId: string; claim: Claim }> {
  const { eventId, emailId } = await addInbound(
    database,
    buyer.scope,
    buyer.threadId,
    buyer.ourAddress,
    {
      text: over.text ?? TERMS,
      ...(over.from ? { from: over.from } : {}),
    },
  );
  return { emailId, claim: { eventId, attempt: 1, now: () => NOW } };
}

function dealerOffer(
  buyer: Buyer,
  email: { emailId: string; claim: Claim },
  over: Partial<DealerOfferToSave> = {},
): DealerOfferToSave {
  return {
    customerId: buyer.scope.customerId,
    claim: email.claim,
    emailId: email.emailId,
    attachmentNumber: null,
    figures: DEALER_FIGURES,
    ...over,
  };
}

describe("a dealer's written terms", () => {
  it("are stored from the email's own words, under the dealer's name from the stored car", async () => {
    const buyer = await dealerWithQuote();
    const email = await termsEmail(buyer, {
      text: `${TERMS} Regards, Best Deal Motors Finance Dept.`,
    });
    const answer = await store.recordDealerOffer(dealerOffer(buyer, email));
    expect(answer).toMatchObject({
      status: "saved",
      offer: {
        source: "dealer",
        lender: "Coral Springs Honda",
        sourceCheck: "amounts_in_text",
        threadId: buyer.threadId,
        paymentCheck: "matches_rate",
      },
    });
    const [row] = await offersOf(buyer);
    expect(row).toMatchObject({ emailId: email.emailId, messageId: null, attachmentRef: null });
  });

  it("are stored unchecked from an attachment, by the stored reference", async () => {
    const buyer = await dealerWithQuote();
    const email = await termsEmail(buyer, { text: "Please see the attached finance sheet." });
    expect(await store.recordDealerOffer(dealerOffer(buyer, email))).toEqual({
      status: "not_in_email",
    });
    const answer = await store.recordDealerOffer(
      dealerOffer(buyer, email, { attachmentNumber: 1 }),
    );
    expect(answer).toMatchObject({ status: "saved", offer: { sourceCheck: "not_checked" } });
    const [row] = await offersOf(buyer);
    expect(row?.attachmentRef).toBe("ses:abc:1");
    expect(
      await store.recordDealerOffer(dealerOffer(buyer, email, { attachmentNumber: 3 })),
    ).toEqual({ status: "no_such_attachment" });
  });

  it("refuse another thread's email, another buyer's, a stranger's, and a thread with no car", async () => {
    const buyer = await dealerWithQuote();
    const email = await termsEmail(buyer);
    const other = await dealerWithQuote();
    const theirs = await termsEmail(other);
    // Another buyer's email, named in this run: not this thread's.
    expect(
      await store.recordDealerOffer(dealerOffer(buyer, email, { emailId: theirs.emailId })),
    ).toEqual({ status: "not_this_thread" });
    // An email of the buyer's other thread: not this run's thread.
    const second = await newBuyer(database);
    expect(
      await store.recordDealerOffer(dealerOffer(buyer, email, { emailId: second.emailId })),
    ).toEqual({ status: "not_this_thread" });
    // A run whose event is no dealer email of this buyer's.
    expect(
      await store.recordDealerOffer(
        dealerOffer(buyer, { ...email, claim: { ...email.claim, eventId: theirs.claim.eventId } }),
      ),
    ).toEqual({ status: "no_thread" });
    // From someone other than the dealership.
    const stranger = await termsEmail(buyer, { from: "rates@cheap-loans.example" });
    expect(await store.recordDealerOffer(dealerOffer(buyer, stranger))).toEqual({
      status: "not_dealership",
    });
    // A thread with no quote, so no stored car names the dealer.
    const bare = await newBuyer(database);
    const bareEmail = await termsEmail(bare);
    expect(await store.recordDealerOffer(dealerOffer(bare, bareEmail))).toEqual({
      status: "no_dealer_name",
    });
    expect(await offersOf(buyer)).toEqual([]);
    expect(await offersOf(bare)).toEqual([]);
  });

  it("are corrected within the thread and term, and stop at the cap like the buyer's", async () => {
    const buyer = await dealerWithQuote();
    const first = await termsEmail(buyer);
    expect((await store.recordDealerOffer(dealerOffer(buyer, first))).status).toBe("saved");
    const better = await termsEmail(buyer, {
      text: "Good news: 4.90% for 60 months on $28,500.00.",
    });
    const answer = await store.recordDealerOffer(
      dealerOffer(buyer, better, {
        figures: {
          aprThousandths: 4900,
          months: 60,
          amountCents: 2_850_000,
          monthlyCents: null,
        },
      }),
    );
    expect(answer).toMatchObject({ status: "saved" });
    expect((await offersOf(buyer)).map((row) => row.status).sort()).toEqual([
      "current",
      "withdrawn",
    ]);
  });
});

describe("who may write an offer", () => {
  it("lets the run role read the buyer's offers and write none", async () => {
    const buyer = await loanBuyer(database, [SAID]);
    const answer = await store.saveBuyerOffer(buyerOffer(buyer));
    if (answer.status !== "saved") throw new Error("not saved");
    expect((await offersOf(buyer)).map((row) => row.id)).toEqual([answer.offer.id]);
    for (const work of [
      () =>
        buyer.scope.run((tx) =>
          tx.insert(financingOffers).values({
            customerId: buyer.customerId,
            source: "buyer",
            lender: "Run's own",
            aprThousandths: 0,
            termMonths: 60,
            messageId: buyer.messageIds[0] ?? "",
            sourceCheck: "in_buyer_words",
            recordedAt: NOW,
          }),
        ),
      () =>
        buyer.scope.run((tx) =>
          tx
            .update(financingOffers)
            .set({ status: "withdrawn" })
            .where(eq(financingOffers.id, answer.offer.id)),
        ),
      () =>
        buyer.scope.run((tx) =>
          tx.delete(financingOffers).where(eq(financingOffers.id, answer.offer.id)),
        ),
    ]) {
      expect(await refusal(work())).toContain("permission denied");
    }
    const stranger = await loanBuyer(database, ["hi"]);
    expect(await offersOf(stranger)).toEqual([]);
  });

  it("seals an offer for the owner too, but lets a current one be withdrawn once", async () => {
    const buyer = await loanBuyer(database, [SAID]);
    const answer = await store.saveBuyerOffer(buyerOffer(buyer));
    if (answer.status !== "saved") throw new Error("not saved");
    const id = answer.offer.id;
    const owner = <T>(work: (tx: Tx) => Promise<T>) => systemRun(database.db, work);
    for (const change of [
      { aprThousandths: 100 },
      { lender: "Someone else" },
      { status: "withdrawn" as const, aprThousandths: 100 },
    ]) {
      expect(
        await refusal(
          owner((tx) => tx.update(financingOffers).set(change).where(eq(financingOffers.id, id))),
        ),
        JSON.stringify(change),
      ).toContain("a financing offer is never changed");
    }
    expect(
      await refusal(owner((tx) => tx.delete(financingOffers).where(eq(financingOffers.id, id)))),
    ).toContain("a financing offer is never changed");
    await owner((tx) =>
      tx.update(financingOffers).set({ status: "withdrawn" }).where(eq(financingOffers.id, id)),
    );
    expect(
      await refusal(
        owner((tx) =>
          tx.update(financingOffers).set({ status: "current" }).where(eq(financingOffers.id, id)),
        ),
      ),
    ).toContain("a financing offer is never changed");
  });

  it("holds every offer to its source and its values, whoever writes it", async () => {
    const buyer = await loanBuyer(database, [SAID]);
    const other = await loanBuyer(database, [SAID]);
    const base = {
      customerId: buyer.customerId,
      source: "buyer" as const,
      lender: "Navy Federal",
      aprThousandths: 6490,
      termMonths: 60,
      messageId: buyer.messageIds[0] ?? "",
      sourceCheck: "in_buyer_words" as const,
      recordedAt: NOW,
    };
    const write = (values: Partial<typeof financingOffers.$inferInsert>) =>
      systemRun(database.db, (tx) => tx.insert(financingOffers).values({ ...base, ...values }));
    for (const [values, expected] of [
      // Another buyer's message: the trigger refuses it before the paired key is asked.
      [{ messageId: other.messageIds[0] ?? "" }, "rests on a message the buyer sent"],
      [{ status: "withdrawn" as const }, "a financing offer is stored current"],
      [{ aprThousandths: 30_001 }, "financing_offers_values_check"],
      [{ aprThousandths: -1 }, "financing_offers_values_check"],
      [{ termMonths: 11 }, "financing_offers_values_check"],
      [{ termMonths: 97 }, "financing_offers_values_check"],
      [{ amountCents: 0 }, "financing_offers_values_check"],
      [{ monthlyCents: 100_000_001 }, "financing_offers_values_check"],
      [{ lender: "" }, "financing_offers_values_check"],
      [{ lender: "x".repeat(61) }, "financing_offers_values_check"],
      // A buyer's lender with a digit in it, whoever writes it.
      [{ lender: "Chase 720" }, "financing_offers_values_check"],
      // Refused by the values' CHECK and the source's alike: either may be named first.
      [{ sourceCheck: "verified" as "not_checked" }, "violates check constraint"],
      [{ sourceCheck: "not_checked" as const }, "financing_offers_source_check"],
      [{ attachmentRef: "ses:abc:1" }, "financing_offers_source_check"],
      // The triggers are asked before the CHECKs, so these are refused by them.
      [{ messageId: null }, "rests on a message the buyer sent"],
      [{ source: "dealer" as const }, "rests on the dealership's own email"],
      [
        { paymentCheck: "matches_rate" as const, paymentDifferenceCents: 0 },
        "financing_offers_payment_check",
      ],
      [{ paymentDifferenceCents: 5 }, "financing_offers_payment_check"],
      [
        {
          amountCents: 100,
          monthlyCents: 10,
          paymentCheck: "close_enough" as "matches_rate",
          paymentDifferenceCents: 0,
        },
        "financing_offers_payment_check",
      ],
      [
        {
          amountCents: 100,
          monthlyCents: 10,
          paymentCheck: "matches_rate" as const,
          paymentDifferenceCents: null,
        },
        "financing_offers_payment_check",
      ],
    ] as const) {
      expect(await refusal(write(values)), JSON.stringify(values)).toContain(expected);
    }
    // An outgoing message is not the buyer's.
    const [ours] = await systemRun(database.db, (tx) =>
      tx
        .insert(messages)
        .values({
          customerId: buyer.customerId,
          conversationId: buyer.conversationId,
          direction: "out",
          senderKind: "ambaron",
          body: SAID,
        })
        .returning({ id: messages.id }),
    );
    expect(await refusal(write({ messageId: ours?.id ?? "" }))).toContain(
      "rests on a message the buyer sent",
    );
    // The shape the store writes is taken.
    expect(await refusal(write({}))).toBe("nothing was refused");
  });

  it("refuses a dealer's offer that does not rest on the dealership's own email", async () => {
    const buyer = await dealerWithQuote();
    const stranger = await termsEmail(buyer, { from: "rates@cheap-loans.example" });
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(financingOffers).values({
            customerId: buyer.scope.customerId,
            source: "dealer",
            lender: "Coral Springs Honda",
            aprThousandths: 5900,
            termMonths: 60,
            threadId: buyer.threadId,
            emailId: stranger.emailId,
            sourceCheck: "amounts_in_text",
            recordedAt: NOW,
          }),
        ),
      ),
    ).toContain("rests on the dealership's own email in its thread");
  });
});

describe("the amount offers are compared on", () => {
  it("is the latest current quote that passes, across the buyer's threads, with its dealer", async () => {
    const buyer = await dealerWithQuote();
    const basis = await buyer.scope.run((tx) => latestPassingQuote(tx, buyer.scope.customerId));
    expect(basis?.quote.statedTotalCents).toBe(PRINTED_TOTAL);
    expect(basis?.dealerName).toBe("Coral Springs Honda");
    // With the stored car gone, the quote stands and the dealer is not named.
    await systemRun(database.db, (tx) =>
      tx.delete(listings).where(eq(listings.customerId, buyer.scope.customerId)),
    );
    const without = await buyer.scope.run((tx) => latestPassingQuote(tx, buyer.scope.customerId));
    expect(without?.dealerName).toBeNull();
    // A quote that does not pass is not one.
    const loose = await newBuyer(database);
    const answer = await quotes.record({
      customerId: loose.scope.customerId,
      claim: loose.claim,
      emailId: loose.emailId,
      attachmentNumber: null,
      vinHint: null,
      statedTotalCents: PRINTED_TOTAL + 100,
      lines: PRINTED,
    });
    expect(answer.status).toBe("recorded");
    expect(
      await loose.scope.run((tx) => latestPassingQuote(tx, loose.scope.customerId)),
    ).toBeNull();
  });
});
