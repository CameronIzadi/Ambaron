// The financing comparison's tools (src/dealers/financing-tools.ts), called as the real model
// calls them: every optional argument given, as null when unsaid. The buyer's two tools run
// through the app as wired, from the buyer's own texts, with a scripted model; the dealer's tool,
// which nothing starts yet, through executeTool with a run's context built by hand. Every buyer,
// lender and dealer is invented; nothing reaches a network or a model.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import {
  CREDIT_DETAIL_NOT_ON_CARD_ERROR,
  executeTool,
  keyMaker,
  type ToolContext,
  toolsFor,
} from "../src/agent/tools.js";
import type { Database } from "../src/db/client.js";
import { financingOffers } from "../src/db/schema/pass.js";
import { customerCards, events, type Trust } from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { FinancingStore } from "../src/dealers/financing-store.js";
import {
  CREDIT_DETAILS_NOT_KEPT,
  comparisonKey,
  LENDER_NOT_A_NAME,
  NO_LIVE_PASS,
} from "../src/dealers/financing-tools.js";
import { comparisonText } from "../src/dealers/financing-wording.js";
import { QuoteStore } from "../src/dealers/quote-store.js";
import { openThread } from "../src/dealers/threads.js";
import { givePass, PLAN_SETTINGS } from "./financing-fixtures.js";
import {
  byBuyerText,
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  type Turn,
  toolOutputs,
} from "./helpers.js";
import {
  addInbound,
  addListing,
  type Buyer,
  NOW,
  newBuyer,
  PRINTED,
  PRINTED_TOTAL,
} from "./quote-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const OFFER_TEXT = "Navy Federal pre-approved me: 6.49% for 60 months on $28,500, $557.50 a month";
const SAVE = {
  lender: "Navy Federal",
  rate: "6.49%",
  term: "60",
  term_unit: "months",
  amount: "$28,500",
  monthly_payment: "$557.50",
};

/** One tool call on the buyer's text, then nothing: what a model that used one tool does. */
const once =
  (name: string, args: Record<string, unknown>): Turn =>
  (_request, outputs) =>
    outputs.length === 0 ? [call(name, args)] : undefined;

/** A greeted buyer of the app as wired, answering their texts with these turns. */
async function buyerWith(
  turns: Record<string, Turn>,
  pass: "live" | "past_end" | "ended" | "none" = "live",
) {
  const h = harness(database, {
    script: byBuyerText(turns, (_request, outputs) =>
      outputs.length === 0
        ? [call("reply_to_customer", { text: "Hello.", finished: true })]
        : undefined,
    ),
  });
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  if (pass !== "none") {
    await givePass(database, scope.customerId, pass);
  }
  return { h, phone, scope };
}

/** What the tool answered on the buyer's last text. */
const lastAnswer = (h: Harness) => toolOutputs(h.model.requests.at(-1) as never).at(-1);
const offersOf = (scope: Scope) => scope.run((tx) => tx.select().from(financingOffers));

/** A dealer's thread of the buyer's, with a written quote that adds up and the car it names. */
async function quoteFor(scope: Scope, total = PRINTED_TOTAL) {
  // Opened as the owner, as openDealerThread opens a pass's thread: a run may not insert one.
  const thread = await systemRun(database.db, (tx) =>
    openThread(tx, {
      customerId: scope.customerId,
      counterparty: "dealer",
      theirAddress: "sales@coral-springs-honda.example",
      domain: "deals.example.org",
    }),
  );
  const { eventId, emailId } = await addInbound(database, scope, thread.id, thread.ourAddress);
  await addListing(database, scope.customerId);
  const answer = await new QuoteStore({
    db: database.db,
    clock: { now: () => NOW },
    toleranceCents: 500,
  }).record({
    customerId: scope.customerId,
    claim: { eventId, attempt: 1, now: () => NOW },
    emailId,
    attachmentNumber: null,
    vinHint: null,
    statedTotalCents: total,
    lines: PRINTED,
  });
  expect(answer.status).toBe("recorded");
  // The dealer's run is over: the buyer's later texts wait behind no unfinished event of theirs.
  await systemRun(database.db, (tx) =>
    tx.update(events).set({ status: "done" }).where(eq(events.id, eventId)),
  );
}

describe("save_financing_offer, from the buyer's own text", () => {
  it("saves an offer stated in the buyer's words, and tells the model no figure", async () => {
    const { h, phone, scope } = await buyerWith({
      [OFFER_TEXT]: once("save_financing_offer", SAVE),
    });
    await h.text(phone, OFFER_TEXT);
    const answer = lastAnswer(h);
    expect(answer).toEqual({
      ok: true,
      status: "saved",
      source_check: "in_buyer_words",
      payment_check: "matches_rate",
      replaced_earlier: false,
      note: "Code saved this offer. Do not restate or correct its figures. When the buyer asks how their offers compare, call compare_financing.",
    });
    expect(JSON.stringify(answer)).not.toMatch(/\d/);
    const [row] = await offersOf(scope);
    expect(row).toMatchObject({ lender: "Navy Federal", aprThousandths: 6490, termMonths: 60 });
  });

  it("takes null and blanks as unsaid, and a term in years", async () => {
    const said = "my credit union does 5.9% over 5 years";
    const { h, phone, scope } = await buyerWith({
      [said]: once("save_financing_offer", {
        lender: "My credit union",
        rate: "5.9%",
        term: "5",
        term_unit: "years",
        amount: null,
        monthly_payment: "  ",
      }),
    });
    await h.text(phone, said);
    expect(lastAnswer(h)).toMatchObject({ ok: true, status: "saved", payment_check: null });
    expect((await offersOf(scope))[0]).toMatchObject({ termMonths: 60, amountCents: null });
  });

  it("refuses an offer the buyer did not state, a figure it cannot read, and a credit detail", async () => {
    const cases: [string, Record<string, unknown>, string | RegExp][] = [
      [
        "they told me 6.49% for 60 months",
        { ...SAVE, rate: "5.49%", amount: null, monthly_payment: null },
        /that offer is not stated in one of the buyer's own latest messages/,
      ],
      [
        "they told me 6.49% for 60 months",
        { ...SAVE, amount: null, monthly_payment: null, rate: "six percent" },
        /the rate could not be read/,
      ],
      [
        "they told me 6.49% for 60 months",
        { ...SAVE, amount: null, monthly_payment: null, term: "60mo" },
        /the term could not be read/,
      ],
      [
        "they told me 6.49% for 60 months",
        { ...SAVE, amount: null, monthly_payment: null, term: "10", term_unit: "years" },
        /only from 12 to 96 months/,
      ],
      [
        "they told me 6.49% for 60 months",
        { ...SAVE, amount: "-$5", monthly_payment: null },
        /the amount financed could not be read/,
      ],
      [
        "they told me 6.49% for 60 months",
        { ...SAVE, amount: null, monthly_payment: "lots" },
        /the monthly payment could not be read/,
      ],
      [
        "my score is 720, Navy Federal said 6.49% for 60 months",
        { ...SAVE, lender: "Navy Federal (credit score 720)", amount: null, monthly_payment: null },
        CREDIT_DETAILS_NOT_KEPT.error as string,
      ],
      // A score, a date, an identity number or an income riding in on the lender's name.
      ...["Chase 720", "Chase 01/02/1990", "Chase 123-45-6789", "Chase $85,000", "Chase: 742"].map(
        (lender): [string, Record<string, unknown>, string] => [
          `${lender}: 6.49% for 60 months`,
          { ...SAVE, lender, amount: null, monthly_payment: null },
          LENDER_NOT_A_NAME.error as string,
        ],
      ),
      [
        "Chase income 6.49% for 60 months",
        { ...SAVE, lender: "Chase income", amount: null, monthly_payment: null },
        CREDIT_DETAILS_NOT_KEPT.error as string,
      ],
      // A score read as money: neither an amount nor a payment by its words.
      [
        "my score is 742 and I make $85,000. Navy Federal said 6.49% for 60 months",
        { ...SAVE, amount: "$85,000", monthly_payment: null },
        /that offer is not stated in one of the buyer's own latest messages/,
      ],
    ];
    for (const [said, args, refusal] of cases) {
      const { h, phone, scope } = await buyerWith({ [said]: once("save_financing_offer", args) });
      await h.text(phone, said);
      const answer = lastAnswer(h);
      expect(answer?.ok, JSON.stringify(args)).toBe(false);
      if (typeof refusal === "string") {
        expect(answer?.error).toBe(refusal);
      } else {
        expect(String(answer?.error)).toMatch(refusal);
      }
      expect(await offersOf(scope)).toEqual([]);
    }
  });

  it("refuses a buyer with no pass, a pass past its end, and an ended pass", async () => {
    for (const pass of ["none", "past_end", "ended"] as const) {
      const { h, phone, scope } = await buyerWith(
        { [OFFER_TEXT]: once("save_financing_offer", SAVE) },
        pass,
      );
      await h.text(phone, OFFER_TEXT);
      expect(lastAnswer(h), pass).toEqual(NO_LIVE_PASS);
      expect(await offersOf(scope)).toEqual([]);
    }
  });
});

describe("compare_financing", () => {
  const ASK = "how do my loan offers compare?";

  it("texts the comparison on the latest written quote's total, in code's words", async () => {
    const dealerTerms = "and Chase said 5.90% for 60 months";
    const { h, phone, scope } = await buyerWith({
      [OFFER_TEXT]: once("save_financing_offer", SAVE),
      [dealerTerms]: once("save_financing_offer", {
        lender: "Chase",
        rate: "5.90%",
        term: "60",
        term_unit: "months",
        amount: null,
        monthly_payment: null,
      }),
      [ASK]: once("compare_financing", { down_payment: null }),
    });
    await quoteFor(scope);
    await h.text(phone, OFFER_TEXT);
    await h.text(phone, dealerTerms);
    await h.text(phone, ASK);
    const answer = lastAnswer(h);
    expect(answer).toEqual({
      ok: true,
      status: "texted",
      offers: 2,
      amount_from: "written_quote",
      down_payment_used: false,
      ranked: true,
      note: "Code has texted the buyer the comparison in fixed words. Do not repeat or work out any figure of it, and do not say which loan to take, that one is good, or what rate the buyer could get.",
    });
    const offers = await offersOf(scope);
    const text = h.messaging.bodies(phone).at(-1) ?? "";
    expect(text.startsWith("On $32,181 financed:\n(your latest written quote's\ntotal)")).toBe(
      true,
    );
    expect(text).toContain("Lowest interest:\nChase\n");
    expect(offers).toHaveLength(2);
  });

  it("takes a down payment only as the buyer wrote it, and less than the quote's total", async () => {
    const withDown = "compare them, I'm putting $3,000 down";
    const { h, phone, scope } = await buyerWith({
      [OFFER_TEXT]: once("save_financing_offer", SAVE),
      [withDown]: once("compare_financing", { down_payment: "$3,000" }),
      "compare with $5,000 down": once("compare_financing", { down_payment: "$4,000" }),
      "compare with $40,000 down": once("compare_financing", { down_payment: "$40,000" }),
    });
    await quoteFor(scope);
    await h.text(phone, OFFER_TEXT);
    await h.text(phone, "compare with $5,000 down");
    expect(String(lastAnswer(h)?.error)).toMatch(/do not state that amount as a down payment/);
    await h.text(phone, "compare with $40,000 down");
    expect(String(lastAnswer(h)?.error)).toMatch(/not less than the written quote's total/);
    await h.text(phone, withDown);
    expect(lastAnswer(h)).toMatchObject({ ok: true, down_payment_used: true });
    expect(h.messaging.bodies(phone).at(-1)).toContain(
      "On $29,181 financed:\n(your latest written quote's\ntotal, less your $3,000 down)",
    );
  });

  it("uses the buyer's own amount when no quote adds up, and says when there is none", async () => {
    const bare = "Ally said 4.9% for 36 months";
    const { h, phone, scope } = await buyerWith({
      [bare]: once("save_financing_offer", {
        lender: "Ally",
        rate: "4.9%",
        term: "36",
        term_unit: "months",
        amount: null,
        monthly_payment: null,
      }),
      [OFFER_TEXT]: once("save_financing_offer", SAVE),
      [ASK]: once("compare_financing", { down_payment: null }),
      "compare again": once("compare_financing", { down_payment: null }),
    });
    await h.text(phone, ASK);
    expect(String(lastAnswer(h)?.error)).toMatch(/the buyer has no loan offers saved/);
    await h.text(phone, bare);
    await h.text(phone, "compare again");
    expect(String(lastAnswer(h)?.error)).toMatch(/there is no amount to compare the offers on/);
    await h.text(phone, OFFER_TEXT);
    await h.text(phone, ASK);
    expect(lastAnswer(h)).toMatchObject({ ok: true, amount_from: "buyer_offer", ranked: false });
    const text = h.messaging.bodies(phone).at(-1) ?? "";
    expect(text).toContain("On $28,500 financed:\n(the amount you gave me)");
    expect(text).toContain(
      "These run for different\nlengths, so the totals aren't\nlike for like.",
    );
    const offers = await scope.run((tx) => tx.select().from(financingOffers));
    expect(offers).toHaveLength(2);
  });

  it("texts one comparison an event, however often it is called", async () => {
    const { h, phone, scope } = await buyerWith({
      [OFFER_TEXT]: once("save_financing_offer", SAVE),
      [ASK]: (_request, outputs) =>
        outputs.length === 0
          ? [
              call("compare_financing", { down_payment: null }),
              call("compare_financing", { down_payment: null }),
            ]
          : undefined,
    });
    await quoteFor(scope);
    await h.text(phone, OFFER_TEXT);
    const before = h.messaging.bodies(phone).length;
    await h.text(phone, ASK);
    expect(h.messaging.bodies(phone).length).toBe(before + 1);
    expect(lastAnswer(h)).toMatchObject({ ok: true, status: "already_texted" });
  });

  it("refuses a buyer with no live pass, and texts nothing", async () => {
    for (const pass of ["none", "past_end", "ended"] as const) {
      const { h, phone } = await buyerWith(
        { [ASK]: once("compare_financing", { down_payment: null }) },
        pass,
      );
      const before = h.messaging.bodies(phone).length;
      await h.text(phone, ASK);
      expect(lastAnswer(h), pass).toEqual(NO_LIVE_PASS);
      expect(h.messaging.bodies(phone).length).toBe(before);
    }
  });

  it("keys the text from the event alone", () => {
    expect(comparisonKey("a")).toBe(comparisonKey("a"));
    expect(comparisonKey("a")).not.toBe(comparisonKey("b"));
  });
});

describe("record_dealer_financing, in a dealer's run", () => {
  let store: FinancingStore;
  beforeAll(() => {
    store = new FinancingStore({
      db: database.db,
      clock: { now: () => NOW },
      offersMax: 6,
      toleranceCents: 200,
      planSettings: PLAN_SETTINGS,
    });
  });

  function contextFor(buyer: Buyer, eventId: string, trust: Trust = "dealer"): ToolContext {
    return {
      scope: customerScope(database.db, buyer.scope.customerId, {
        eventId,
        attempt: 1,
        now: () => NOW,
      }),
      trust,
      runId: "00000000-0000-4000-8000-000000000009",
      eventId,
      conversationId: "00000000-0000-4000-8000-000000000008",
      clock: { now: () => NOW },
      outbox: undefined as unknown as ToolContext["outbox"],
      approvals: undefined as unknown as ToolContext["approvals"],
      financing: store,
      buyerWords: [],
      nextKey: keyMaker(eventId),
      replied: false,
      textsTried: 0,
      textUnconfirmed: false,
      approvalsAsked: 0,
      toolErrors: [],
    };
  }

  it("records the dealer's terms from its email, as the real model calls it", async () => {
    const buyer = await newBuyer(database);
    const recorded = await new QuoteStore({
      db: database.db,
      clock: { now: () => NOW },
      toleranceCents: 500,
    }).record({
      customerId: buyer.scope.customerId,
      claim: buyer.claim,
      emailId: buyer.emailId,
      attachmentNumber: null,
      vinHint: null,
      statedTotalCents: PRINTED_TOTAL,
      lines: PRINTED,
    });
    expect(recorded.status).toBe("recorded");
    const { eventId, emailId } = await addInbound(
      database,
      buyer.scope,
      buyer.threadId,
      buyer.ourAddress,
      { text: "We can finance at 5.90% APR for 60 months." },
    );
    const args = {
      email_id: emailId,
      attachment: null,
      rate: "5.90%",
      term: "60",
      term_unit: "months",
      amount: null,
      monthly_payment: null,
    };
    const answer = await executeTool(
      contextFor(buyer, eventId),
      "record_dealer_financing",
      JSON.stringify(args),
    );
    expect(answer).toEqual({
      ok: true,
      status: "saved",
      source_check: "amounts_in_text",
      payment_check: null,
      replaced_earlier: false,
      note: "Code saved this offer. Nothing was sent to the buyer or the dealer.",
    });
    const rows = await buyer.scope.run((tx) =>
      tx.select().from(financingOffers).where(eq(financingOffers.emailId, emailId)),
    );
    expect(rows[0]?.lender).toBe("Coral Springs Honda");
    // Not in the email's words: refused.
    expect(
      await executeTool(
        contextFor(buyer, eventId),
        "record_dealer_financing",
        JSON.stringify({ ...args, rate: "4.90%" }),
      ),
    ).toMatchObject({
      ok: false,
      error: expect.stringMatching(/those terms are not stated in one place in the email/),
    });
    // A buyer's run may not call it, and a dealer's run may not call the buyer's.
    expect(
      await executeTool(
        contextFor(buyer, eventId, "customer"),
        "record_dealer_financing",
        JSON.stringify(args),
      ),
    ).toEqual({
      ok: false,
      error: 'the tool "record_dealer_financing" is not available in this run',
    });
    for (const name of ["save_financing_offer", "compare_financing"]) {
      expect(await executeTool(contextFor(buyer, eventId), name, "{}")).toEqual({
        ok: false,
        error: `the tool "${name}" is not available in this run`,
      });
    }
  });
});

describe("who is offered the financing tools", () => {
  it("offers the buyer's two to a buyer's run alone, and the dealer's to a dealer's run alone", () => {
    const offered = (trust: Trust) =>
      toolsFor(trust, { payOnBehalf: true }).map((tool) => tool.name);
    for (const trust of ["customer", "third_party", "system", "alert", "dealer"] as const) {
      for (const name of ["save_financing_offer", "compare_financing"]) {
        expect(offered(trust).includes(name), `${trust} ${name}`).toBe(trust === "customer");
      }
      expect(offered(trust).includes("record_dealer_financing"), trust).toBe(trust === "dealer");
    }
  });

  it("gives no tool a place for a credit score, an income or anything a credit application asks", () => {
    const every = (["customer", "third_party", "system", "alert", "dealer"] as const).flatMap(
      (trust) => toolsFor(trust, { payOnBehalf: true }),
    );
    for (const tool of every) {
      const names = Object.keys(
        (tool.parameters as { properties?: Record<string, unknown> }).properties ?? {},
      );
      for (const name of names) {
        expect(name, `${tool.name}.${name}`).not.toMatch(
          /credit|score|fico|income|salary|wage|ssn|social|birth|dob|employ|address/i,
        );
      }
    }
  });

  it("writes the same text the tool texts", () => {
    // The comparison's words are the wording's own: nothing here adds or changes a line.
    expect(
      comparisonText({ kind: "buyer", amountCents: 2_850_000 }, [
        {
          id: "x",
          source: "buyer",
          lender: "Navy Federal",
          aprThousandths: 6490,
          termMonths: 60,
          amountCents: 2_850_000,
          monthlyCents: 55_750,
          paymentCheck: "matches_rate",
          paymentDifferenceCents: 0,
          threadId: null,
          sourceCheck: "in_buyer_words",
          recordedAt: NOW,
        },
      ]),
    ).toContain("$557.50 a month");
  });
});

describe("update_card and what a credit application asks", () => {
  it("keeps no credit score, income, date of birth or SSN on the card, by the same list", async () => {
    for (const [field, value] of [
      ["credit score", "720"],
      ["FICO", "742"],
      ["notes", "my income is $85,000 a year"],
      ["salary", "85k"],
      ["notes", "date of birth 1/2/1990"],
      ["SSN", "on file"],
    ] as const) {
      const said = `please remember my ${field}`;
      const { h, phone, scope } = await buyerWith({
        [said]: once("update_card", { field, value }),
      });
      await h.text(phone, said);
      // A date of birth and an identity number keep the card's older refusal, which is asked first.
      const older = field === "SSN" || value.startsWith("date of birth");
      expect(lastAnswer(h)?.ok, field).toBe(false);
      if (!older) {
        expect(lastAnswer(h), field).toEqual({ ok: false, error: CREDIT_DETAIL_NOT_ON_CARD_ERROR });
      }
      const cards = await scope.run((tx) => tx.select().from(customerCards));
      expect(JSON.stringify(cards), field).not.toContain(value);
    }
    // A budget is still kept.
    const said = "remember my budget";
    const { h, phone } = await buyerWith({
      [said]: once("update_card", { field: "budget", value: "$30,000" }),
    });
    await h.text(phone, said);
    expect(lastAnswer(h)).toMatchObject({ ok: true });
  });
});
