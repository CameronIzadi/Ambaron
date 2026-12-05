// The buyer's own moves in a negotiation (docs/dealers.md, "Negotiation"): the asks the stored
// quotes support (supportedAsks), the emails and texts in code's fixed words, ask_dealer and
// answer_dealer as the model calls them, the email that waits for the buyer's whole-message YES
// (ReplyAsks and the reply-ask gate), what may still go at the YES (replyMayStillGo), the rights
// the database holds the asks to, the offer line after a quote, and the note. Every buyer, dealer,
// address and car here is invented; nothing reaches the network.

import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import {
  allowBuyerApprovedEmail,
  allowDealerEmail,
  allowMessageToCustomer,
  dealerEmailGrantKindFor,
} from "../src/agent/policy.js";
import { ANSWER_NOTHING_GIVEN, askNotSupported } from "../src/billing/pass-move-tools.js";
import { passForModel, WAITING_EMAIL } from "../src/billing/pass-note.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { dealerReplyAsks, dealers, dealerThreads } from "../src/db/schema/pass.js";
import { actions, events } from "../src/db/schema.js";
import { type Claim, systemRun } from "../src/db/scope.js";
import { offerLineFor, supportedAsks } from "../src/dealers/moves.js";
import {
  ASK_ANSWERS,
  ASK_CLOSING,
  askQuestionText,
  negotiationEmailText,
  offerLine,
} from "../src/dealers/negotiation-wording.js";
import { newsText } from "../src/dealers/news-wording.js";
import type { StoredQuote } from "../src/dealers/quote-store.js";
import { QuoteStore } from "../src/dealers/quote-store.js";
import type { QuoteLine } from "../src/dealers/quotes.js";
import type { ReplyAsks } from "../src/dealers/reply-asks.js";
import { DEALER_STOP_SHOWN, REPLY_OPT_OUT, REPLY_SIGN_OFF } from "../src/dealers/reply-wording.js";
import { openThread } from "../src/dealers/threads.js";
import { anotherEmail, type DealerBuyer, dealerBuyer, finishEvent } from "./dealer-run-fixtures.js";
import { byBuyerText, freshDatabase, type Harness, harness, refusal } from "./helpers.js";
import { addInbound, addListing, NOW, PRINTED, PRINTED_TOTAL, unique } from "./quote-fixtures.js";

let database: Database;
let store: QuoteStore;
beforeAll(async () => {
  database = await freshDatabase();
  store = new QuoteStore({ db: database.db, clock: { now: () => NOW }, toleranceCents: 500 });
});
afterAll(async () => {
  await database.close();
});

const DEALER_NAME = "Coral Springs Honda";
const CAR = "2023 Honda CR-V EX-L";

/** What the scripted model does next: a tool call, or a short reply. */
let next: { name: string; args: Record<string, unknown> } | undefined;
/** The tool outputs the model was shown in the last run that used a tool. */
let seen: Record<string, unknown>[] = [];
const script = byBuyerText({}, (_request, outputs) => {
  if (outputs.length > 0) {
    seen = outputs;
    return undefined;
  }
  return next
    ? [call(next.name, next.args)]
    : [call("reply_to_customer", { text: "hi", finished: true })];
});

function app(): Harness {
  return harness(database, {
    script,
    settings: { DEALER_EMAIL: "stand-in" },
    dealerOutreach: { mayContact: async () => true },
  });
}

function asksOf(h: Harness): ReplyAsks {
  const asks = h.ambaron.passes.replyAsks;
  if (!asks) {
    throw new Error("the reply asks are not wired");
  }
  return asks;
}

/** A quote of another dealer's, $1,000 lower than the example: it adds up, as printed. */
const LOWER: QuoteLine[] = [
  { kind: "price", label: "Selling price", cents: 2_750_000 },
  ...PRINTED.slice(1),
];
const LOWER_TOTAL = PRINTED_TOTAL - 100_000;
const LOWER_TEXT = `Your quote:
Selling price $27,500.00
Dealer fee $999.00
Protection package $495.00
Sales tax $1,849.00
Tag and title $338.00
Out the door: $31,181.00.`;
/** A reading with a misread tag fee: it adds up, and a better reading of the same email replaces it. */
const misread = (lines: QuoteLine[]): QuoteLine[] => [
  ...lines.slice(0, 4),
  { kind: "state_fee", label: "Tag and title", cents: 33_900 },
];

async function record(
  customerId: string,
  source: { emailId: string; claim: Claim },
  lines: QuoteLine[],
  total: number,
): Promise<StoredQuote> {
  const answer = await store.record({
    customerId,
    claim: source.claim,
    emailId: source.emailId,
    attachmentNumber: null,
    vinHint: null,
    statedTotalCents: total,
    lines,
  });
  if (answer.status !== "recorded" && answer.status !== "replaced") {
    throw new Error(`the quote was not stored: ${answer.status}`);
  }
  return answer.quote;
}

/** Puts an event back in a run's hands, as its claim expects, so a quote can be stored on it. */
async function reopen(eventId: string): Promise<void> {
  await systemRun(database.db, (tx) =>
    tx
      .update(events)
      .set({ status: "processing", attempts: 1, claimedAt: NOW })
      .where(eq(events.id, eventId)),
  );
}

/** Another dealer's open thread of the buyer's pass, with one email from it unless `text` is null. */
async function otherDealer(buyer: DealerBuyer, name: string, text: string | null = LOWER_TEXT) {
  const address = `${unique("sales")}@${unique("store")}.example`;
  const [dealer] = await systemRun(database.db, (tx) =>
    tx
      .insert(dealers)
      .values({
        provider: "stand-in",
        providerRef: unique("dealer"),
        name,
        publishedAddress: address,
        addressKind: "role",
        addressVisible: true,
        addressMail: "accepts",
        addressMailCheckedAt: new Date(),
      })
      .returning({ id: dealers.id }),
  );
  const { listingId } = await addListing(database, buyer.customerId, { dealerName: name });
  const thread = await systemRun(database.db, async (tx) => {
    const opened = await openThread(tx, {
      customerId: buyer.customerId,
      counterparty: "dealer",
      theirAddress: address,
      domain: "deals.example.org",
    });
    await tx
      .update(dealerThreads)
      .set({
        passId: buyer.passId,
        listingId,
        dealerId: dealer?.id ?? null,
        wave: 1,
        reachedBy: "published_sales_address",
      })
      .where(eq(dealerThreads.id, opened.id));
    return opened;
  });
  if (text === null) {
    const none: Claim = { eventId: "", attempt: 1, now: () => NOW };
    return {
      threadId: thread.id,
      dealerId: dealer?.id ?? "",
      eventId: "",
      emailId: "",
      claim: none,
    };
  }
  const { eventId, emailId } = await addInbound(
    database,
    buyer.scope,
    thread.id,
    thread.ourAddress,
    { text, from: address, theirAddress: address },
  );
  const claim: Claim = { eventId, attempt: 1, now: () => NOW };
  return { threadId: thread.id, dealerId: dealer?.id ?? "", eventId, emailId, claim };
}

async function conversationOf(buyer: DealerBuyer): Promise<string> {
  return buyer.scope.run((tx) => ensureCustomerConversation(tx, buyer.customerId));
}

/** An email waiting for the buyer's YES, and its question texted to them now. */
async function asked(
  h: Harness,
  buyer: DealerBuyer,
  over: { threadId?: string; quoteIds?: string[]; dispatch?: boolean } = {},
) {
  h.clock.advanceMinutes(1);
  const result = await asksOf(h).create({
    customerId: buyer.customerId,
    threadId: over.threadId ?? buyer.threadId,
    kind: "counter",
    emailKey: unique("ask-email"),
    text: negotiationEmailText({ kind: "best_price", car: CAR }),
    quoteIds: over.quoteIds ?? [],
    question: {
      by: "reply",
      key: unique("ask-question"),
      conversationId: await conversationOf(buyer),
    },
  });
  if (result.status !== "created" || !result.question) {
    throw new Error(`no ask was made: ${JSON.stringify(result)}`);
  }
  if (over.dispatch !== false) {
    await h.ambaron.outbox.dispatch(buyer.scope, result.question.id);
  }
  return { askId: result.askId, emailId: result.email.id, questionId: result.question.id };
}

async function askState(askId: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(dealerReplyAsks).where(eq(dealerReplyAsks.id, askId)),
  );
  return row;
}

async function actionOf(actionId: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(actions).where(eq(actions.id, actionId)),
  );
  return row;
}

/** A buyer whose dealer has sent the example quote, stored, with nothing of theirs still running. */
async function quoted(h: Harness) {
  const buyer = await dealerBuyer(h, database);
  const quote = await record(buyer.customerId, buyer, PRINTED, PRINTED_TOTAL);
  await finishEvent(database, buyer.eventId);
  return { buyer, quote };
}

const lastText = (h: Harness, buyer: DealerBuyer) => h.messaging.bodies(buyer.phone).at(-1);

describe("the asks the stored quotes support", () => {
  const quote = (over: Partial<StoredQuote>): StoredQuote =>
    ({
      id: unique("quote"),
      itemised: true,
      sums: true,
      statedTotalCents: PRINTED_TOTAL,
      lines: PRINTED.map((line, at) => ({ ...line, position: at })),
      ...over,
    }) as unknown as StoredQuote;

  it("support nothing without a quote, and best_price only with a stated total", () => {
    expect(supportedAsks(undefined, [])).toEqual({ asks: [], addOns: [], fees: [] });
    const bare = quote({ statedTotalCents: null, lines: [] });
    expect(supportedAsks(bare, []).asks).toEqual([]);
  });

  it("name every add-on and dealer fee above zero, and the lowest other quote that passes", () => {
    const current = quote({});
    const lower = quote({ statedTotalCents: LOWER_TOTAL });
    const lowest = quote({ statedTotalCents: LOWER_TOTAL - 5_000 });
    const failing = quote({ statedTotalCents: LOWER_TOTAL - 9_000, sums: false });
    const higher = quote({ statedTotalCents: PRINTED_TOTAL + 1 });
    const support = supportedAsks(current, [
      { threadId: "a", quote: lower },
      { threadId: "b", quote: lowest },
      { threadId: "c", quote: failing },
      { threadId: "d", quote: higher },
    ]);
    expect(support).toEqual({
      asks: ["beat_best_quote", "remove_add_ons", "lower_dealer_fee", "best_price"],
      beat: { threadId: "b", quoteId: lowest.id, totalCents: LOWER_TOTAL - 5_000 },
      addOns: [{ label: "Protection package", cents: 49_500 }],
      fees: [{ label: "Dealer fee", cents: 99_900 }],
    });
    // No lower quote that passes, no add-on, a zero fee: only best_price.
    const plain = quote({
      lines: [
        { kind: "price", label: "Selling price", cents: 3_000_000 },
        { kind: "dealer_fee", label: "Dealer fee", cents: 0 },
      ] as StoredQuote["lines"],
    });
    expect(supportedAsks(plain, [{ threadId: "c", quote: failing }])).toEqual({
      asks: ["best_price"],
      addOns: [],
      fees: [],
    });
  });
});

describe("the fixed words", () => {
  it("write each email from stored figures, with the stop line and sign-off", () => {
    const end = `\n\n${REPLY_OPT_OUT}\n\n${REPLY_SIGN_OFF}`;
    expect(
      negotiationEmailText({ kind: "beat_best_quote", car: CAR, otherTotalCents: 3_118_100 }),
    ).toBe(
      `Hello,\n\nThank you for the quote. The buyer has a written out-the-door price of $31,181 from another dealer for a comparable car. Can you beat it? If you can, please send your itemized out-the-door price in writing.${end}`,
    );
    expect(
      negotiationEmailText({
        kind: "remove_add_ons",
        car: CAR,
        addOns: [{ label: "Protection package", cents: 49_500 }],
      }),
    ).toBe(
      `Hello,\n\nThank you for the quote. It includes Protection package at $495. The buyer does not want it. Could you send the itemized out-the-door price without it?${end}`,
    );
    expect(
      negotiationEmailText({
        kind: "remove_add_ons",
        car: CAR,
        addOns: [
          { label: "Protection package", cents: 49_500 },
          { label: "Nitrogen tires", cents: 19_950 },
          { label: "Door edge guards", cents: 9_900 },
        ],
      }),
    ).toBe(
      `Hello,\n\nThank you for the quote. It includes Protection package at $495, Nitrogen tires at $199.50 and Door edge guards at $99. The buyer does not want them. Could you send the itemized out-the-door price without them?${end}`,
    );
    expect(
      negotiationEmailText({
        kind: "lower_dealer_fee",
        car: CAR,
        fees: [{ label: "Dealer fee", cents: 99_900 }],
      }),
    ).toBe(
      `Hello,\n\nThank you for the quote. It lists a dealer fee of $999. Can you lower it, or take the same amount off the price of the car? Please send the revised itemized out-the-door price in writing.${end}`,
    );
    expect(
      negotiationEmailText({
        kind: "lower_dealer_fee",
        car: CAR,
        fees: [
          { label: "Dealer fee", cents: 99_900 },
          { label: "Electronic filing", cents: 19_900 },
        ],
      }),
    ).toBe(
      `Hello,\n\nThank you for the quote. It lists dealer fees of $1,198. Can you lower them, or take the same amount off the price of the car? Please send the revised itemized out-the-door price in writing.${end}`,
    );
    expect(negotiationEmailText({ kind: "best_price", car: CAR })).toBe(
      `Hello,\n\nThank you for the quote. Is this your best out-the-door price for the ${CAR}? The buyer is ready to buy and is comparing written quotes from a few dealers.${end}`,
    );
    expect(
      negotiationEmailText({
        kind: "answer",
        car: CAR,
        payment: "own_financing",
        tradeIn: "yes",
        programs: ["military", "first_responder", "military"],
      }),
    ).toBe(
      `Hello,\n\nThank you for your question. The buyer has arranged their own financing. The buyer has a trade-in and will go over it with you directly. The buyer may qualify for these programs: military and first responder.\n\nPlease send the itemized out-the-door price on that basis.${end}`,
    );
    expect(negotiationEmailText({ kind: "answer", car: CAR, programs: ["owns_same_make"] })).toBe(
      `Hello,\n\nThank you for your question. The buyer may qualify for this program: loyalty (owns the same make).\n\nPlease send the itemized out-the-door price on that basis.${end}`,
    );
  });

  it("show the buyer the email word for word, with the link shown and never given", () => {
    const email = negotiationEmailText({ kind: "best_price", car: CAR });
    const question = askQuestionText({ dealer: DEALER_NAME, car: CAR, emailText: email });
    expect(question).toBe(
      `Here is the email I'd send ${DEALER_NAME} about the ${CAR}:\n\n${email.replace("{{dealer_stop_link}}", DEALER_STOP_SHOWN)}\n\n${ASK_CLOSING}`,
    );
    expect(ASK_CLOSING).toBe("Reply YES and I'll send it. Reply NO and I won't.");
    expect(question).not.toContain("{{dealer_stop_link}}");
    expect(askQuestionText({ dealer: "", car: null, emailText: "Hello" })).toBe(
      `Here is the email I'd send the dealer about the car you asked about:\n\nHello\n\n${ASK_CLOSING}`,
    );
    expect(ASK_ANSWERS.sent(DEALER_NAME)).toBe(
      "Sent. I'll text you when Coral Springs Honda answers.",
    );
    expect(ASK_ANSWERS.notSent).toBe("Okay, I won't send it.");
    expect(ASK_ANSWERS.dealerWrote(DEALER_NAME)).toBe(
      "I didn't send that email: Coral Springs Honda has written again since I showed it to you.",
    );
    expect(ASK_ANSWERS.changed(DEALER_NAME)).toBe(
      "I didn't send that email: things have changed with Coral Springs Honda since I showed it to you.",
    );
  });

  it("offer one move after a quote, by its stored figures", () => {
    expect(
      offerLine(DEALER_NAME, {
        move: "beat_best_quote",
        otherDealer: "Boca Toyota",
        otherTotalCents: 3_118_100,
      }),
    ).toBe("I can ask Coral Springs Honda to beat Boca Toyota's $31,181. Want me to?");
    expect(offerLine(DEALER_NAME, { move: "remove_add_ons", addOnsCents: 49_500 })).toBe(
      "I can ask Coral Springs Honda to take off the add-ons, $495 in all. Want me to?",
    );
    expect(offerLine(DEALER_NAME, { move: "lower_dealer_fee", feeCents: 99_900, fees: 1 })).toBe(
      "I can ask Coral Springs Honda to lower their $999 dealer fee. Want me to?",
    );
    expect(offerLine(DEALER_NAME, { move: "lower_dealer_fee", feeCents: 119_800, fees: 2 })).toBe(
      "I can ask Coral Springs Honda to lower their dealer fees, $1,198 in all. Want me to?",
    );
    expect(
      newsText({
        kind: "quote_arrived",
        dealer: DEALER_NAME,
        car: CAR,
        pageUrl: null,
        replySent: false,
        quoteCard: "CARD",
        offer: "OFFER",
      }),
    ).toBe("Coral Springs Honda sent a written quote:\nCARD\n\nOFFER");
  });
});

describe("policy", () => {
  const open = {
    channelOn: true,
    ownThread: true,
    threadOpen: true,
    outreachAllowed: true,
    notSuppressed: true,
    underDailyCap: true,
  };

  it("grants an email the buyer said YES to only with every fact, and only that grant approves it", async () => {
    expect(
      allowBuyerApprovedEmail({ ...open, answeredYes: true, stillAsShown: true }),
    ).toBeDefined();
    for (const missing of [
      "channelOn",
      "ownThread",
      "threadOpen",
      "outreachAllowed",
      "notSuppressed",
      "underDailyCap",
      "answeredYes",
      "stillAsShown",
    ]) {
      expect(
        allowBuyerApprovedEmail({
          ...open,
          answeredYes: true,
          stillAsShown: true,
          [missing]: false,
        }),
        missing,
      ).toBeUndefined();
    }
    expect(dealerEmailGrantKindFor({ askKind: "counter" })).toBe("buyer_yes");
    expect(dealerEmailGrantKindFor({ codeKind: "first" })).toBe("first");
    expect(dealerEmailGrantKindFor({})).toBe("reply");

    const h = app();
    const { buyer } = await quoted(h);
    const { emailId } = await asked(h, buyer, { dispatch: false });
    await systemRun(database.db, async (tx) => {
      // No other grant approves it, and the buyer's grant records no such email as approved.
      const reply = allowDealerEmail(open);
      if (!reply) throw new Error("no grant");
      await expect(h.ambaron.outbox.approveWaitingEmail(tx, emailId, reply)).rejects.toThrow();
      await expect(
        h.ambaron.outbox.approveWaitingEmail(tx, emailId, allowMessageToCustomer("a test")),
      ).rejects.toThrow();
    });
    const yes = allowBuyerApprovedEmail({ ...open, answeredYes: true, stillAsShown: true });
    if (!yes) throw new Error("no grant");
    await expect(
      systemRun(database.db, (tx) =>
        h.ambaron.outbox.record(tx, {
          customerId: buyer.customerId,
          kind: "email.send",
          idempotencyKey: unique("approved-ask"),
          payload: { threadId: buyer.threadId, subject: "s", text: "t", askKind: "counter" },
          status: "approved",
          grant: yes,
        }),
      ),
    ).rejects.toThrow();
    expect((await actionOf(emailId))?.status).toBe("awaiting_approval");
  });
});

describe("the buyer's YES or NO", () => {
  it("sends the email on a whole-message YES directly after the question, and answers in fixed words", async () => {
    const h = app();
    const { buyer, quote } = await quoted(h);
    const ask = await asked(h, buyer, { quoteIds: [quote.id] });
    const question = await actionOf(ask.questionId);
    expect(question?.status).toBe("sent");
    expect(question?.payload.body).toBe(
      askQuestionText({
        dealer: DEALER_NAME,
        car: CAR,
        emailText: negotiationEmailText({ kind: "best_price", car: CAR }),
      }),
    );
    expect((await actionOf(ask.emailId))?.status).toBe("awaiting_approval");
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, " Yes ");
    expect((await actionOf(ask.emailId))?.status).toBe("sent");
    expect(await askState(ask.askId)).toMatchObject({ state: "yes" });
    expect(lastText(h, buyer)).toBe(ASK_ANSWERS.sent(DEALER_NAME));
    // A second YES has no question left to answer: the model gets it.
    await h.text(buyer.phone, "yes");
    expect(lastText(h, buyer)).toBe("hi");
  });

  it("withdraws the email on NO", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    const ask = await asked(h, buyer);
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "no");
    expect((await actionOf(ask.emailId))?.status).toBe("cancelled");
    expect(await askState(ask.askId)).toMatchObject({ state: "no" });
    expect(lastText(h, buyer)).toBe(ASK_ANSWERS.notSent);
  });

  it("takes only a whole message: a yes inside a longer text goes to the model and approves nothing", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    const ask = await asked(h, buyer);
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "yes, and ask the other one too");
    expect(lastText(h, buyer)).toBe("hi");
    expect((await actionOf(ask.emailId))?.status).toBe("awaiting_approval");
    expect(await askState(ask.askId)).toMatchObject({ state: "waiting" });
  });

  it("asks again in full when another text of ours came between, and then takes the YES", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    const ask = await asked(h, buyer);
    const question = await actionOf(ask.questionId);
    // An alert of ours went out after the question.
    await systemRun(database.db, (tx) =>
      tx.insert(actions).values({
        customerId: buyer.customerId,
        kind: "message.send",
        idempotencyKey: unique("alert"),
        payload: { conversationId: question?.payload.conversationId, body: "A new car for you" },
        status: "sent",
        policyReason: "for a test",
        sentAt: new Date(h.clock.now().getTime() + 30_000),
        updatedAt: new Date(h.clock.now().getTime() + 30_000),
      }),
    );
    h.clock.advanceMinutes(2);
    await h.text(buyer.phone, "YES");
    expect(lastText(h, buyer)).toBe(question?.payload.body);
    expect((await actionOf(ask.emailId))?.status).toBe("awaiting_approval");
    expect(await askState(ask.askId)).toMatchObject({ state: "waiting" });
    // The question sent again is the one to answer.
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "YES");
    expect((await actionOf(ask.emailId))?.status).toBe("sent");
    expect(lastText(h, buyer)).toBe(ASK_ANSWERS.sent(DEALER_NAME));
  });

  it("counts a sign-in link sent after the question as a text between", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    const ask = await asked(h, buyer);
    const question = await actionOf(ask.questionId);
    await systemRun(database.db, (tx) =>
      tx.insert(actions).values({
        customerId: buyer.customerId,
        kind: "signin.link",
        idempotencyKey: unique("signin"),
        payload: { conversationId: question?.payload.conversationId, body: "Sign in here" },
        status: "sent",
        policyReason: "for a test",
        sentAt: new Date(h.clock.now().getTime() + 30_000),
        updatedAt: new Date(h.clock.now().getTime() + 30_000),
      }),
    );
    h.clock.advanceMinutes(2);
    await h.text(buyer.phone, "YES");
    expect(lastText(h, buyer)).toBe(question?.payload.body);
    expect((await actionOf(ask.emailId))?.status).toBe("awaiting_approval");
  });

  it("lets an ask expire after PASS_REPLY_APPROVAL_HOURS: the YES goes to the model and nothing is sent", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    const ask = await asked(h, buyer);
    h.clock.advanceMinutes(24 * 60);
    await h.text(buyer.phone, "yes");
    expect(lastText(h, buyer)).toBe("hi");
    expect((await actionOf(ask.emailId))?.status).toBe("cancelled");
    expect(await askState(ask.askId)).toMatchObject({ state: "expired" });
  });

  it("sends nothing when the dealer has written since the email was shown", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    const ask = await asked(h, buyer);
    const later = await anotherEmail(database, buyer, "Any questions about the quote?");
    await finishEvent(database, later.eventId);
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "YES");
    expect(lastText(h, buyer)).toBe(ASK_ANSWERS.dealerWrote(DEALER_NAME));
    expect((await actionOf(ask.emailId))?.status).toBe("cancelled");
    expect(await askState(ask.askId)).toMatchObject({ state: "void" });
  });

  it("sends nothing when a quote it names is no longer its thread's current one, this dealer's or another's", async () => {
    const h = app();
    // This dealer's quote, replaced by a better reading of the same email after the question.
    const buyer = await dealerBuyer(h, database);
    const first = await record(buyer.customerId, buyer, misread(PRINTED), PRINTED_TOTAL + 100);
    await finishEvent(database, buyer.eventId);
    const ask = await asked(h, buyer, { quoteIds: [first.id] });
    await reopen(buyer.eventId);
    await record(buyer.customerId, buyer, PRINTED, PRINTED_TOTAL);
    await finishEvent(database, buyer.eventId);
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "YES");
    expect(lastText(h, buyer)).toBe(ASK_ANSWERS.changed(DEALER_NAME));
    expect((await actionOf(ask.emailId))?.status).toBe("cancelled");

    // The other dealer's quote a counter names, replaced the same way.
    const { buyer: countering, quote } = await quoted(h);
    const other = await otherDealer(countering, "Boca Toyota");
    const theirs = await record(countering.customerId, other, misread(LOWER), LOWER_TOTAL + 100);
    await finishEvent(database, other.eventId);
    const counter = await asked(h, countering, { quoteIds: [quote.id, theirs.id] });
    await reopen(other.eventId);
    await record(countering.customerId, other, LOWER, LOWER_TOTAL);
    await finishEvent(database, other.eventId);
    h.clock.advanceMinutes(1);
    await h.text(countering.phone, "YES");
    expect(lastText(h, countering)).toBe(ASK_ANSWERS.changed(DEALER_NAME));
    expect((await actionOf(counter.emailId))?.status).toBe("cancelled");
    expect(await askState(counter.askId)).toMatchObject({ state: "void" });
  });

  it("gives a retried event the same answer, and sends the email once", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    const ask = await asked(h, buyer);
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "YES");
    const [event] = await systemRun(database.db, (tx) =>
      tx
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.customerId, buyer.customerId), eq(events.type, "message.received")))
        .orderBy(desc(events.receivedAt))
        .limit(1),
    );
    const before = h.messaging.bodies(buyer.phone).length;
    const again = await asksOf(h).answer({
      customerId: buyer.customerId,
      eventId: event?.id ?? "",
      conversationId: await conversationOf(buyer),
      yes: true,
    });
    expect(again.kind).toBe("answered");
    if (again.kind !== "answered") throw new Error("not answered");
    expect(again.send.map((text) => text.payload.body)).toEqual([ASK_ANSWERS.sent(DEALER_NAME)]);
    // The email has gone: nothing is left for a retry to send.
    expect(again.emails).toEqual([]);
    expect((await actionOf(ask.emailId))?.status).toBe("sent");
    expect(h.messaging.bodies(buyer.phone)).toHaveLength(before);
  });
});

describe("one question at a time", () => {
  it("replaces a waiting ask of the same dealer, and refuses one about another dealer until it is answered", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    const other = await otherDealer(buyer, "Boca Toyota");
    await finishEvent(database, other.eventId);
    const first = await asked(h, buyer, { dispatch: false });
    const second = await asked(h, buyer, { dispatch: false });
    expect(await askState(first.askId)).toMatchObject({ state: "void" });
    expect((await actionOf(first.emailId))?.status).toBe("cancelled");
    expect(await askState(second.askId)).toMatchObject({ state: "waiting" });
    const refused = await asksOf(h).create({
      customerId: buyer.customerId,
      threadId: other.threadId,
      kind: "counter",
      emailKey: unique("ask-email"),
      text: negotiationEmailText({ kind: "best_price", car: CAR }),
      quoteIds: [],
      question: { by: "reply", key: unique("q"), conversationId: await conversationOf(buyer) },
    });
    expect(refused).toEqual({ status: "refused", reason: "otherWaiting", dealer: DEALER_NAME });
    // A question past its hours waits no longer: a request about the other dealer then goes ahead.
    const late = await quoted(h);
    const elsewhere = await otherDealer(late.buyer, "Boca Toyota");
    await finishEvent(database, elsewhere.eventId);
    const stale = await asked(h, late.buyer);
    h.clock.advanceMinutes(24 * 60);
    const fresh = await asked(h, late.buyer, { threadId: elsewhere.threadId, dispatch: false });
    expect(await askState(stale.askId)).toMatchObject({ state: "expired" });
    expect((await actionOf(stale.emailId))?.status).toBe("cancelled");
    expect(await askState(fresh.askId)).toMatchObject({ state: "waiting" });
    // The same key records once.
    const key = unique("ask-email");
    const make = async () =>
      asksOf(h).create({
        customerId: buyer.customerId,
        threadId: buyer.threadId,
        kind: "counter",
        emailKey: key,
        text: negotiationEmailText({ kind: "best_price", car: CAR }),
        quoteIds: [],
        question: { by: "news" },
      });
    const made = await make();
    const repeated = await make();
    expect(made).toMatchObject({ status: "created", again: false });
    expect(repeated).toMatchObject({
      status: "created",
      again: true,
      askId: made.status === "created" ? made.askId : "",
    });
  });
});

describe("ask_dealer and answer_dealer, as the model calls them", () => {
  it("texts the email of a supported ask and sends it on YES", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    next = { name: "ask_dealer", args: { thread: buyer.threadId, ask: "remove_add_ons" } };
    await h.text(buyer.phone, "ask them to take off the add-ons");
    next = undefined;
    const email = negotiationEmailText({
      kind: "remove_add_ons",
      car: CAR,
      addOns: [{ label: "Protection package", cents: 49_500 }],
    });
    expect(lastText(h, buyer)).toBe(
      askQuestionText({ dealer: DEALER_NAME, car: CAR, emailText: email }),
    );
    h.clock.advanceMinutes(1);
    await h.text(buyer.phone, "YES");
    expect(lastText(h, buyer)).toBe(ASK_ANSWERS.sent(DEALER_NAME));
    const [sent] = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(and(eq(actions.customerId, buyer.customerId), eq(actions.kind, "email.send"))),
    );
    expect(sent).toMatchObject({ status: "sent" });
    expect(sent?.payload).toMatchObject({ text: email, askKind: "counter" });
  });

  it("refuses an ask the stored quotes do not support, with the ones they do, and records nothing", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    next = { name: "ask_dealer", args: { thread: buyer.threadId, ask: "beat_best_quote" } };
    await h.text(buyer.phone, "ask them to beat the other price");
    next = undefined;
    expect(seen).toEqual([askNotSupported(["remove_add_ons", "lower_dealer_fee", "best_price"])]);
    const rows = await systemRun(database.db, (tx) =>
      tx.select().from(dealerReplyAsks).where(eq(dealerReplyAsks.customerId, buyer.customerId)),
    );
    expect(rows).toEqual([]);
  });

  it("answers for the buyer with what they said, every optional argument null as the real model sends it", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    next = {
      name: "answer_dealer",
      args: { thread: buyer.threadId, payment: null, trade_in: "no", programs: null },
    };
    await h.text(buyer.phone, "tell them I have no trade-in");
    const email = negotiationEmailText({ kind: "answer", car: CAR, tradeIn: "no" });
    expect(lastText(h, buyer)).toBe(
      askQuestionText({ dealer: DEALER_NAME, car: CAR, emailText: email }),
    );
    // Nothing given at all: refused.
    const empty = await quoted(h);
    next = {
      name: "answer_dealer",
      args: { thread: empty.buyer.threadId, payment: null, trade_in: null, programs: null },
    };
    seen = [];
    await h.text(empty.buyer.phone, "tell them");
    expect(seen).toEqual([ANSWER_NOTHING_GIVEN]);
    // The all-zeros id is no thread: the call is refused before the tool runs.
    next = {
      name: "answer_dealer",
      args: {
        thread: "00000000-0000-0000-0000-000000000000",
        payment: "cash",
        trade_in: null,
        programs: null,
      },
    };
    seen = [];
    await h.text(empty.buyer.phone, "tell them cash");
    next = undefined;
    expect(seen).toHaveLength(1);
    expect(seen[0]?.ok).toBe(false);
    const rows = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(dealerReplyAsks)
        .where(eq(dealerReplyAsks.customerId, empty.buyer.customerId)),
    );
    expect(rows).toEqual([]);
  });
});

describe("the offer line after a quote", () => {
  it("offers the first supported move by its stored figures, and nothing once the quote is not current or the thread closed", async () => {
    const h = app();
    const { buyer, quote } = await quoted(h);
    const line = () =>
      systemRun(database.db, (tx) =>
        offerLineFor(tx, {
          customerId: buyer.customerId,
          threadId: buyer.threadId,
          quoteId: quote.id,
        }),
      );
    expect(await line()).toBe(
      "I can ask Coral Springs Honda to take off the add-ons, $495 in all. Want me to?",
    );
    const other = await otherDealer(buyer, "Boca Toyota");
    const theirs = await record(buyer.customerId, other, LOWER, LOWER_TOTAL);
    await finishEvent(database, other.eventId);
    expect(await line()).toBe(
      "I can ask Coral Springs Honda to beat Boca Toyota's $31,181. Want me to?",
    );
    // A quote that is not the thread's current one is not offered on: here, the other dealer's.
    expect(
      await systemRun(database.db, (tx) =>
        offerLineFor(tx, {
          customerId: buyer.customerId,
          threadId: buyer.threadId,
          quoteId: theirs.id,
        }),
      ),
    ).toBeUndefined();
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: new Date() })
        .where(eq(dealerThreads.id, buyer.threadId)),
    );
    expect(await line()).toBeUndefined();
  });
});

describe("the note", () => {
  it("lists the supported asks for each open thread and the email waiting for YES first", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    const note = () =>
      buyer.scope.run((tx) =>
        passForModel(tx, {
          customerId: buyer.customerId,
          onSale: true,
          settings: h.ambaron.config,
          timezone: "America/New_York",
          now: h.clock.now(),
        }),
      );
    const before = await note();
    expect(before.waiting_for_yes).toBeUndefined();
    expect(before.dealers?.[0]?.can_ask).toEqual([
      "remove_add_ons",
      "lower_dealer_fee",
      "best_price",
    ]);
    await asked(h, buyer, { dispatch: false });
    const after = await note();
    expect(Object.keys(after)[0]).toBe("waiting_for_yes");
    expect(after.waiting_for_yes).toEqual({ dealer: DEALER_NAME, email: WAITING_EMAIL.counter });
    // No figure and no word of the email reaches the note.
    expect(JSON.stringify(after)).not.toContain("$");
  });
});

describe("the rights the database holds the asks to", () => {
  it("lets no run write an ask or such an email, and approves one only for the owner with its ask yes", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    const ask = await asked(h, buyer, { dispatch: false });
    const row = await askState(ask.askId);
    // The run role writes no ask.
    expect(
      await refusal(
        buyer.scope.run((tx) =>
          tx.insert(dealerReplyAsks).values({
            customerId: buyer.customerId,
            passId: row?.passId ?? "",
            threadId: buyer.threadId,
            actionId: ask.emailId,
            kind: "counter",
          }),
        ),
      ),
    ).not.toBe("nothing was refused");
    expect(
      await refusal(
        buyer.scope.run((tx) =>
          tx
            .update(dealerReplyAsks)
            .set({ state: "yes", settledAt: new Date() })
            .where(eq(dealerReplyAsks.id, ask.askId)),
        ),
      ),
    ).not.toBe("nothing was refused");
    // Nor an email that waits for the buyer's YES.
    expect(
      await refusal(
        buyer.scope.run((tx) =>
          tx.insert(actions).values({
            customerId: buyer.customerId,
            kind: "email.send",
            idempotencyKey: unique("run-ask"),
            payload: { threadId: buyer.threadId, subject: "s", text: "t", askKind: "counter" },
            status: "awaiting_approval",
            policyReason: "for a test",
          }),
        ),
      ),
    ).not.toBe("nothing was refused");
    // The owner may not record one approved, approve one whose ask is still waiting, or change its kind.
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(actions).values({
            customerId: buyer.customerId,
            kind: "email.send",
            idempotencyKey: unique("owner-ask"),
            payload: { threadId: buyer.threadId, subject: "s", text: "t", askKind: "counter" },
            status: "approved",
            policyReason: "for a test",
          }),
        ),
      ),
    ).not.toBe("nothing was refused");
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.update(actions).set({ status: "approved" }).where(eq(actions.id, ask.emailId)),
        ),
      ),
    ).not.toBe("nothing was refused");
    const email = await actionOf(ask.emailId);
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx
            .update(actions)
            .set({ payload: { ...email?.payload, askKind: "accept" } })
            .where(eq(actions.id, ask.emailId)),
        ),
      ),
    ).not.toBe("nothing was refused");
    // A settled ask stays settled.
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerReplyAsks)
        .set({ state: "no", settledAt: new Date() })
        .where(eq(dealerReplyAsks.id, ask.askId)),
    );
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.update(dealerReplyAsks).set({ state: "yes" }).where(eq(dealerReplyAsks.id, ask.askId)),
        ),
      ),
    ).not.toBe("nothing was refused");
    // The buyer's own scope reads their ask; another buyer's reads none of it.
    expect(
      await buyer.scope.run((tx) => tx.select({ id: dealerReplyAsks.id }).from(dealerReplyAsks)),
    ).toEqual([{ id: ask.askId }]);
    const stranger = await quoted(h);
    expect(
      await stranger.buyer.scope.run((tx) =>
        tx.select({ id: dealerReplyAsks.id }).from(dealerReplyAsks),
      ),
    ).toEqual([]);
  });

  it("leaves no ask once its thread's rows are deleted", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    // A thread with no email of the dealer's yet: its rows are the thread alone.
    const quiet = await otherDealer(buyer, "Boca Toyota", null);
    const ask = await asked(h, buyer, { threadId: quiet.threadId, dispatch: false });
    expect(await askState(ask.askId)).toMatchObject({ basisEmailId: null, state: "waiting" });
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.delete(dealerThreads).where(eq(dealerThreads.id, quiet.threadId)),
        ),
      ),
    ).toBe("nothing was refused");
    expect(await askState(ask.askId)).toBeUndefined();
  });
});
