// Accepting a dealer's quote with the Buying Pass, the lock it puts on the pass, and the one
// reopening when the deal falls through (docs/dealers.md, "Negotiation"; docs/pass.md, "The
// accepted-quote lock"): accept_quote's email in code's words with the buyer's name and phone, the
// acceptance written with the YES, each lock point, deal_fell_through and its question, and what the
// database holds the acceptances to. Every buyer, dealer, address and car here is invented; nothing
// reaches the network.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEALER_EMAIL_HELD } from "../src/actions/outbox.js";
import { call } from "../src/agent/models/scripted.js";
import { DEALER_RUN_RULES } from "../src/agent/rules/dealer-run.js";
import {
  ACCEPT_NO_NAME,
  ACCEPT_OTHER_CAR,
  acceptedAlready,
  FELL_NONE_ACCEPTED,
  FELL_REOPENED_ONCE,
  QUOTE_NOT_CHECKED,
} from "../src/billing/pass-move-tools.js";
import { ACCEPTED_NOTE, passForModel } from "../src/billing/pass-note.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import {
  dealerEmails,
  dealerReplyAsks,
  dealerThreads,
  passAcceptances,
} from "../src/db/schema/pass.js";
import { actions, runSteps, runs } from "../src/db/schema.js";
import { type Claim, systemRun } from "../src/db/scope.js";
import { acceptedLock, passLocked } from "../src/dealers/acceptances.js";
import {
  ACCEPT_EMAIL_SHOWN,
  BUYER_NAME_SHOWN,
  BUYER_PHONE_SHOWN,
} from "../src/dealers/contact-redact.js";
import { offerLineFor } from "../src/dealers/moves.js";
import {
  ACCEPT_WORDS,
  ASK_ANSWERS,
  askQuestionText,
  negotiationEmailText,
  usPhone,
} from "../src/dealers/negotiation-wording.js";
import {
  OPEN_THREAD_REFUSED,
  openDealerThread,
  secondWaveMayOpen,
} from "../src/dealers/open-thread.js";
import { QuoteStore } from "../src/dealers/quote-store.js";
import type { QuoteLine } from "../src/dealers/quotes.js";
import { openThread } from "../src/dealers/threads.js";
import { carAt, listedDealer, sendInThread } from "./dealer-list-fixtures.js";
import { anotherEmail, type DealerBuyer, dealerBuyer, finishEvent } from "./dealer-run-fixtures.js";
import { rowsOf } from "./deletion-fixtures.js";
import { byBuyerText, freshDatabase, type Harness, harness, refusal, setCard } from "./helpers.js";
import {
  clockTo,
  emailActions,
  endEarlierPasses,
  MIAMI,
  members,
  type PlanBuyer,
  passBuyer,
  planRows,
  storePlan,
  threadOf,
} from "./pass-plan-fixtures.js";
import {
  addInbound,
  addListing,
  DEALER,
  NOW,
  PRINTED,
  PRINTED_TOTAL,
  QUOTE_TEXT,
  unique,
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

const DEALER_NAME = "Coral Springs Honda";
const OTHER_NAME = "Boca Toyota";
const CAR = "2023 Honda CR-V EX-L";
/** The other dealer's car's VIN, in its email. */
const OTHER_VIN = "2T3P1RFV5PW123456";
const NAME = "Jordan Rivera";
const DOMAIN = "deals.example.org";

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

function app(settings: Record<string, string> = {}): Harness {
  return harness(database, {
    script,
    settings: { DEALER_EMAIL: "stand-in", DEALER_EMAIL_DOMAIN: DOMAIN, ...settings },
    dealerOutreach: { mayContact: async () => true },
  });
}

/** A lower quote of another dealer's, as printed. */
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
const misread = (lines: QuoteLine[]): QuoteLine[] => [
  ...lines.slice(0, 4),
  { kind: "state_fee", label: "Tag and title", cents: 33_900 },
];

async function record(
  customerId: string,
  source: { emailId: string; claim: Claim },
  lines: QuoteLine[],
  total: number,
) {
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

/** A buyer whose dealer sent the example quote, stored, with a name on their card. */
async function quoted(h: Harness, named = true) {
  const buyer = await dealerBuyer(h, database);
  const quote = await record(buyer.customerId, buyer, PRINTED, PRINTED_TOTAL);
  await finishEvent(database, buyer.eventId);
  if (named) {
    await setCard(buyer.scope, { name: NAME });
  }
  return { buyer, quote };
}

/** Another dealer's open thread of the buyer's pass, with its lower quote stored. */
async function otherDealer(h: Harness, buyer: DealerBuyer) {
  const dealer = await listedDealer(h);
  await systemRun(database.db, (tx) =>
    tx.execute(sql`update dealers set name = ${OTHER_NAME} where id = ${dealer.id}`),
  );
  const listingId = await carAt(h, { scope: buyer.scope, searchId: buyer.searchId }, dealer);
  // The car's own VIN, in the dealer's email, so the quote is matched to the thread's car.
  await systemRun(database.db, (tx) =>
    tx.execute(sql`update listings set vin = ${OTHER_VIN} where id = ${listingId}`),
  );
  const address = dealer.publishedAddress ?? "";
  const thread = await systemRun(database.db, (tx) =>
    openThread(tx, {
      customerId: buyer.customerId,
      counterparty: "dealer",
      theirAddress: address,
      domain: DOMAIN,
      about: {
        passId: buyer.passId ?? "",
        listingId,
        dealerId: dealer.id,
        wave: 1,
        reachedBy: "published_sales_address",
      },
    }),
  );
  const { eventId, emailId } = await addInbound(
    database,
    buyer.scope,
    thread.id,
    thread.ourAddress,
    {
      text: `VIN ${OTHER_VIN}
${LOWER_TEXT}`,
      from: address,
      theirAddress: address,
    },
  );
  const quote = await record(
    buyer.customerId,
    { emailId, claim: { eventId, attempt: 1, now: () => NOW } },
    LOWER,
    LOWER_TOTAL,
  );
  await finishEvent(database, eventId);
  return { threadId: thread.id, quote };
}

const lastText = (h: Harness, buyer: { phone: string }) => h.messaging.bodies(buyer.phone).at(-1);

/** The model calls a tool for the buyer's text; what the tool answered is in `seen`. */
async function calls(
  h: Harness,
  buyer: { phone: string },
  name: string,
  args: Record<string, unknown>,
) {
  next = { name, args };
  seen = [];
  await h.text(buyer.phone, "please");
  next = undefined;
}

/** The buyer's YES or NO, a minute after the question. */
async function says(h: Harness, buyer: { phone: string }, words: string) {
  h.clock.advanceMinutes(1);
  await h.text(buyer.phone, words);
}

async function acceptancesOf(customerId: string) {
  return systemRun(database.db, (tx) =>
    tx
      .select()
      .from(passAcceptances)
      .where(eq(passAcceptances.customerId, customerId))
      .orderBy(passAcceptances.ordinal),
  );
}

/** The acceptance email code writes for the example quote. */
async function acceptEmail(buyer: DealerBuyer): Promise<string> {
  const [source] = await systemRun(database.db, (tx) =>
    tx
      .select({ at: dealerEmails.createdAt })
      .from(dealerEmails)
      .where(eq(dealerEmails.id, buyer.emailId)),
  );
  return negotiationEmailText({
    kind: "accept",
    car: CAR,
    vin: VIN,
    totalCents: PRINTED_TOTAL,
    quotedAt: source?.at ?? new Date(0),
    name: NAME,
    phone: buyer.phone,
  });
}

/** The buyer accepts the example quote and says YES. */
async function accepted(h: Harness) {
  const { buyer, quote } = await quoted(h);
  await calls(h, buyer, "accept_quote", { thread: buyer.threadId });
  await says(h, buyer, "YES");
  return { buyer, quote };
}

function note(h: Harness, buyer: DealerBuyer) {
  return buyer.scope.run((tx) =>
    passForModel(tx, {
      customerId: buyer.customerId,
      onSale: true,
      settings: h.ambaron.config,
      timezone: "America/New_York",
      now: h.clock.now(),
    }),
  );
}

/** An acceptance written by hand, as the owner, with the waiting acceptance email it names. */
async function acceptByHand(
  buyer: { customerId: string; passId: string },
  threadId: string,
  quoteId: string,
  ordinal: number,
) {
  return systemRun(database.db, async (tx) => {
    const [email] = await tx
      .insert(actions)
      .values({
        customerId: buyer.customerId,
        kind: "email.send",
        idempotencyKey: unique("accept-by-hand"),
        payload: { threadId, subject: "s", text: "t", askKind: "accept" },
        status: "awaiting_approval",
        policyReason: "for a test",
      })
      .returning({ id: actions.id });
    const [row] = await tx
      .insert(passAcceptances)
      .values({
        customerId: buyer.customerId,
        passId: buyer.passId,
        threadId,
        quoteId,
        actionId: email?.id ?? "",
        ordinal,
        acceptedAt: new Date(),
      })
      .returning();
    return row;
  });
}

describe("accept_quote and the YES", () => {
  it("texts the acceptance email word for word, and on YES sends it and writes the acceptance", async () => {
    const h = app();
    const { buyer, quote } = await quoted(h);
    await calls(h, buyer, "accept_quote", { thread: buyer.threadId });
    const email = await acceptEmail(buyer);
    expect(email).toContain(`The buyer is ${NAME}, and their phone number is (555) `);
    expect(usPhone(buyer.phone)).toMatch(/^\(555\) \d{3}-\d{4}$/);
    expect(email).toContain("$32,181");
    expect(email).toContain(`VIN ${VIN}`);
    expect(lastText(h, buyer)).toBe(
      askQuestionText({
        dealer: DEALER_NAME,
        car: CAR,
        emailText: email,
        closing: ACCEPT_WORDS.closing(DEALER_NAME),
      }),
    );
    expect(await acceptancesOf(buyer.customerId)).toEqual([]);
    await says(h, buyer, "YES");
    expect(lastText(h, buyer)).toBe(ACCEPT_WORDS.sent(DEALER_NAME));
    const [sent] = await emailActions(database.db, buyer.customerId);
    expect(sent).toMatchObject({ status: "sent" });
    expect(sent?.payload).toMatchObject({ text: email, askKind: "accept" });
    const rows = await acceptancesOf(buyer.customerId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      passId: buyer.passId,
      threadId: buyer.threadId,
      quoteId: quote.id,
      actionId: sent?.id,
      ordinal: 1,
      fellThroughAt: null,
    });
    // The note names the dealer and the lock, with no figure, name or phone.
    const told = await note(h, buyer);
    expect(told.accepted).toEqual({
      dealer: DEALER_NAME,
      thread: buyer.threadId,
      new_dealers: ACCEPTED_NOTE.reopenable,
    });
    const said = JSON.stringify(told);
    expect(said).not.toContain("$");
    expect(said).not.toContain(NAME);
    expect(said).not.toContain(buyer.phone.slice(2));
  });

  it("puts the buyer's name and phone in the acceptance email and its question only", async () => {
    const h = app();
    const { buyer } = await accepted(h);
    const digits = buyer.phone.slice(-4);
    const rows = await systemRun(database.db, (tx) =>
      tx.select().from(actions).where(eq(actions.customerId, buyer.customerId)),
    );
    const carrying = rows.filter((row) => {
      const payload = JSON.stringify(row.payload);
      return payload.includes(NAME) || payload.includes(`-${digits}`);
    });
    expect(carrying.map((row) => row.kind).sort()).toEqual(["email.send", "message.send"]);
    const [question] = carrying.filter((row) => row.kind === "message.send");
    expect(question?.payload).toMatchObject({
      body: askQuestionText({
        dealer: DEALER_NAME,
        car: CAR,
        emailText: await acceptEmail(buyer),
        closing: ACCEPT_WORDS.closing(DEALER_NAME),
      }),
    });
    // No ask row, thread or stored email of the dealer's side keeps them.
    const threads = await systemRun(database.db, (tx) =>
      tx.select().from(dealerThreads).where(eq(dealerThreads.customerId, buyer.customerId)),
    );
    expect(JSON.stringify(threads)).not.toContain(NAME);
    const asks = await systemRun(database.db, (tx) =>
      tx.select().from(dealerReplyAsks).where(eq(dealerReplyAsks.customerId, buyer.customerId)),
    );
    expect(JSON.stringify(asks)).not.toContain(NAME);
  });

  it("shows a dealer's run neither the name nor the phone, when the dealer quotes the acceptance back", async () => {
    const h = app();
    const { buyer } = await accepted(h);
    const national = buyer.phone.replace(/\D/g, "").slice(-10);
    const [a, b, c] = [national.slice(0, 3), national.slice(3, 6), national.slice(6)];
    const forms = [
      usPhone(buyer.phone),
      national,
      buyer.phone,
      `+1 ${a} ${b} ${c}`,
      `${a}.${b}.${c}`,
      `${a}-${b}-${c}`,
      `1-${a}-${b}-${c}`,
    ];
    const asked = h.model.requests.length;
    await h.ambaron.router.ingestExternal({
      type: "dealer.message",
      source: "stand-in",
      externalId: `email-${randomUUID()}`,
      to: buyer.ourAddress,
      from: DEALER,
      subject: `Re: ${NAME}`,
      text: [
        `Thanks, we'll call ${NAME.toUpperCase()} today. Mr. Rivera, is ${forms.join(" or ")} best?`,
        "",
        "> " + (await acceptEmail(buyer)).split("\n").join("\n> "),
      ].join("\n"),
      attachments: [],
      messageId: `<${randomUUID()}@coral-springs-honda.example>`,
      verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "pass" },
    });
    const requests = h.model.requests
      .slice(asked)
      .filter((request) => String(request.system).startsWith(DEALER_RUN_RULES));
    expect(requests.length).toBeGreaterThan(0);
    const traced = await systemRun(database.db, (tx) =>
      tx
        .select({ content: runSteps.content })
        .from(runSteps)
        .innerJoin(runs, eq(runs.id, runSteps.runId))
        .where(and(eq(runSteps.customerId, buyer.customerId), eq(runs.trust, "dealer"))),
    );
    expect(traced.length).toBeGreaterThan(0);
    for (const seenBy of [JSON.stringify(requests), JSON.stringify(traced)]) {
      expect(seenBy).not.toContain("Jordan");
      expect(seenBy).not.toContain("Rivera");
      expect(seenBy.toLowerCase()).not.toContain(NAME.toLowerCase());
      for (const form of forms) {
        expect(seenBy).not.toContain(form);
      }
    }
    const shown = JSON.stringify(requests.at(-1));
    expect(shown).toContain(ACCEPT_EMAIL_SHOWN);
    expect(shown).toContain(BUYER_NAME_SHOWN);
    expect(shown).toContain(BUYER_PHONE_SHOWN);
  });

  it("asks the model for the buyer's name when the card has none, and records nothing", async () => {
    const h = app();
    const { buyer } = await quoted(h, false);
    await calls(h, buyer, "accept_quote", { thread: buyer.threadId });
    expect(seen).toEqual([ACCEPT_NO_NAME]);
    const asks = await systemRun(database.db, (tx) =>
      tx.select().from(dealerReplyAsks).where(eq(dealerReplyAsks.customerId, buyer.customerId)),
    );
    expect(asks).toEqual([]);
  });

  it("accepts no quote code could not check against the dealer's email, nor one for another car", async () => {
    const h = app();
    // A reading whose tag fee is not in the email: not every amount was found there.
    const buyer = await dealerBuyer(h, database);
    const unchecked = await record(buyer.customerId, buyer, misread(PRINTED), PRINTED_TOTAL + 100);
    expect(unchecked.sourceCheck).toBe("not_checked");
    await finishEvent(database, buyer.eventId);
    await setCard(buyer.scope, { name: NAME });
    await calls(h, buyer, "accept_quote", { thread: buyer.threadId });
    expect(seen).toEqual([QUOTE_NOT_CHECKED]);
    // A checked quote code matched to a stored car that is not the thread's.
    const other = await quoted(h);
    expect(other.quote.listingId).toBe(other.buyer.listingId);
    const { listingId: elsewhere } = await addListing(database, other.buyer.customerId, {
      vin: OTHER_VIN,
    });
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`update dealer_threads set listing_id = ${elsewhere} where id = ${other.buyer.threadId}`,
      ),
    );
    await calls(h, other.buyer, "accept_quote", { thread: other.buyer.threadId });
    expect(seen).toEqual([ACCEPT_OTHER_CAR]);
    for (const one of [buyer, other.buyer]) {
      const asks = await systemRun(database.db, (tx) =>
        tx.select().from(dealerReplyAsks).where(eq(dealerReplyAsks.customerId, one.customerId)),
      );
      expect(asks).toEqual([]);
    }
  });

  it("takes a checked quote whose email names no VIN as the thread's car, and its email states that car and VIN", async () => {
    const h = app();
    // The dealer's reply does not repeat the VIN: the common case. The thread is about one car.
    const buyer = await dealerBuyer(h, database, {
      text: QUOTE_TEXT.replace(` for VIN ${VIN}`, ""),
    });
    const quote = await record(buyer.customerId, buyer, PRINTED, PRINTED_TOTAL);
    expect(quote.listingId).toBeNull();
    expect(quote.sourceCheck).toBe("amounts_in_text");
    await finishEvent(database, buyer.eventId);
    await setCard(buyer.scope, { name: NAME });
    await calls(h, buyer, "accept_quote", { thread: buyer.threadId });
    const email = await acceptEmail(buyer);
    expect(email).toContain(`${CAR} (VIN ${VIN})`);
    expect(lastText(h, buyer)).toBe(
      askQuestionText({
        dealer: DEALER_NAME,
        car: CAR,
        emailText: email,
        closing: ACCEPT_WORDS.closing(DEALER_NAME),
      }),
    );
    await says(h, buyer, "YES");
    expect(lastText(h, buyer)).toBe(ACCEPT_WORDS.sent(DEALER_NAME));
    const rows = await acceptancesOf(buyer.customerId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ threadId: buyer.threadId, quoteId: quote.id, ordinal: 1 });
  });

  it("refuses a quote with no car whose email names a VIN that is none of the buyer's cars", async () => {
    const h = app();
    const buyer = await dealerBuyer(h, database, {
      text: QUOTE_TEXT.replace(`VIN ${VIN}`, `VIN ${OTHER_VIN}`),
    });
    const quote = await record(buyer.customerId, buyer, PRINTED, PRINTED_TOTAL);
    expect(quote.listingId).toBeNull();
    expect(quote.sourceCheck).toBe("amounts_in_text");
    await finishEvent(database, buyer.eventId);
    await setCard(buyer.scope, { name: NAME });
    await calls(h, buyer, "accept_quote", { thread: buyer.threadId });
    expect(seen).toEqual([ACCEPT_OTHER_CAR]);
    const asks = await systemRun(database.db, (tx) =>
      tx.select().from(dealerReplyAsks).where(eq(dealerReplyAsks.customerId, buyer.customerId)),
    );
    expect(asks).toEqual([]);
  });

  it("refuses a quote with no car whose email names two stored cars' VINs", async () => {
    const h = app();
    const buyer = await dealerBuyer(h, database, {
      text: QUOTE_TEXT.replace(`VIN ${VIN}`, `VIN ${VIN} or VIN ${OTHER_VIN}`),
    });
    await addListing(database, buyer.customerId, { vin: OTHER_VIN });
    const quote = await record(buyer.customerId, buyer, PRINTED, PRINTED_TOTAL);
    expect(quote.listingId).toBeNull();
    expect(quote.sourceCheck).toBe("amounts_in_text");
    await finishEvent(database, buyer.eventId);
    await setCard(buyer.scope, { name: NAME });
    await calls(h, buyer, "accept_quote", { thread: buyer.threadId });
    expect(seen).toEqual([ACCEPT_OTHER_CAR]);
    const asks = await systemRun(database.db, (tx) =>
      tx.select().from(dealerReplyAsks).where(eq(dealerReplyAsks.customerId, buyer.customerId)),
    );
    expect(asks).toEqual([]);
  });

  it("sends nothing when the dealer wrote again before the YES", async () => {
    const h = app();
    const { buyer } = await quoted(h);
    await calls(h, buyer, "accept_quote", { thread: buyer.threadId });
    const later = await anotherEmail(database, buyer, "Any questions about the quote?");
    await finishEvent(database, later.eventId);
    await says(h, buyer, "YES");
    expect(lastText(h, buyer)).toBe(ASK_ANSWERS.dealerWrote(DEALER_NAME));
    const [email] = await emailActions(database.db, buyer.customerId);
    expect(email?.status).toBe("cancelled");
    expect(await acceptancesOf(buyer.customerId)).toEqual([]);
  });

  it("writes the acceptance only once its email went or may have gone, and holds the lock while it is on its way", async () => {
    for (const mode of ["refuse", "unknown", "pending"] as const) {
      const h = app();
      const { buyer } = await quoted(h);
      await calls(h, buyer, "accept_quote", { thread: buyer.threadId });
      const fake = h.ambaron.fakeDealerEmail;
      if (!fake) throw new Error("the stand-in should be on");
      const dispatch = vi.spyOn(h.ambaron.outbox, "dispatch");
      if (mode === "pending") {
        // The worker stops after the YES was taken and before the email went.
        dispatch.mockImplementation(async () => {
          throw new Error("the worker stopped");
        });
      } else {
        fake.mode = mode;
      }
      await says(h, buyer, "YES");
      dispatch.mockRestore();
      const passId = buyer.passId ?? "";
      const locked = await systemRun(database.db, (tx) => passLocked(tx, buyer.customerId, passId));
      const rows = await acceptancesOf(buyer.customerId);
      if (mode === "refuse") {
        expect(lastText(h, buyer), mode).toBe(ASK_ANSWERS.refused(DEALER_NAME));
        expect(rows, mode).toEqual([]);
        expect(locked, mode).toBe(false);
      } else if (mode === "unknown") {
        expect(lastText(h, buyer), mode).toBe(ASK_ANSWERS.unconfirmed(DEALER_NAME));
        expect(
          rows.map((row) => row.ordinal),
          mode,
        ).toEqual([1]);
        expect(locked, mode).toBe(true);
      } else {
        // Approved and not yet sent: no row, and still locked, so no new dealer is contacted.
        expect(rows, mode).toEqual([]);
        expect(locked, mode).toBe(true);
        expect((await note(h, buyer)).accepted, mode).toEqual({
          dealer: DEALER_NAME,
          thread: buyer.threadId,
          new_dealers: ACCEPTED_NOTE.reopenable,
        });
        const dealer = await listedDealer(h);
        const listingId = await carAt(h, { scope: buyer.scope, searchId: buyer.searchId }, dealer);
        expect(
          await openDealerThread(
            database.db,
            { settings: h.ambaron.config, domain: DOMAIN, now: h.clock.now() },
            { customerId: buyer.customerId, listingId, wave: 1 },
          ),
          mode,
        ).toEqual({ status: "refused", reason: OPEN_THREAD_REFUSED.accepted });
      }
    }
  });
});

describe("the lock", () => {
  it("opens no new dealer, plan or wave, offers no move, and keeps open threads and moves working", async () => {
    const h = app();
    const { buyer, quote } = await accepted(h);
    const passId = buyer.passId ?? "";
    // No new thread.
    const dealer = await listedDealer(h);
    const listingId = await carAt(h, { scope: buyer.scope, searchId: buyer.searchId }, dealer);
    const open = () =>
      openDealerThread(
        database.db,
        { settings: h.ambaron.config, domain: DOMAIN, now: h.clock.now() },
        { customerId: buyer.customerId, listingId, wave: 1 },
      );
    expect(await open()).toEqual({ status: "refused", reason: OPEN_THREAD_REFUSED.accepted });
    // No second wave, plan or offer line.
    expect(
      await systemRun(database.db, (tx) =>
        secondWaveMayOpen(tx, {
          customerId: buyer.customerId,
          passId,
          now: h.clock.now(),
          settings: h.ambaron.config,
        }),
      ),
    ).toBe(false);
    expect(await h.ambaron.passes.plans?.make(buyer.customerId, { asked: false })).toEqual({
      kind: "accepted",
    });
    expect(
      await systemRun(database.db, (tx) =>
        offerLineFor(tx, {
          customerId: buyer.customerId,
          threadId: buyer.threadId,
          quoteId: quote.id,
        }),
      ),
    ).toBeUndefined();
    // The tools that start something new with dealers say why, in fixed words.
    await calls(h, buyer, "start_buying_pass", {});
    expect(seen).toEqual([acceptedLock(DEALER_NAME, true)]);
    await calls(h, buyer, "send_dealer_plan", {});
    expect(seen).toEqual([acceptedLock(DEALER_NAME, true)]);
    await calls(h, buyer, "accept_quote", { thread: buyer.threadId });
    expect(seen).toEqual([acceptedAlready(DEALER_NAME, true)]);
    // An open thread still takes an email in it, and the buyer's own moves still work.
    expect((await sendInThread(h, buyer.scope, buyer.threadId)).status).toBe("sent");
    await calls(h, buyer, "ask_dealer", { thread: buyer.threadId, ask: "remove_add_ons" });
    expect(lastText(h, buyer)).toContain("Reply YES");
    const [waiting] = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(dealerReplyAsks)
        .where(
          and(
            eq(dealerReplyAsks.customerId, buyer.customerId),
            eq(dealerReplyAsks.state, "waiting"),
          ),
        ),
    );
    expect(waiting?.kind).toBe("counter");
  });

  it("records no first email of a released plan while locked, and sends them once the deal fell through", async () => {
    await endEarlierPasses(database);
    const h = app();
    const buyer = await passBuyer(h);
    const locking = await lockedThread(h, buyer);
    const plan = await storePlan(h, buyer, await members(h, buyer, 2));
    const done = await h.ambaron.passSending.sendDealerEmails();
    expect(done.first).toBe(0);
    expect((await planRows(database.db, plan.planId)).map((row) => row.state)).toEqual([
      "planned",
      "planned",
    ]);
    await systemRun(database.db, (tx) =>
      tx
        .update(passAcceptances)
        .set({ fellThroughAt: new Date() })
        .where(eq(passAcceptances.id, locking.acceptanceId)),
    );
    expect((await h.ambaron.passSending.sendDealerEmails()).first).toBe(2);
  });

  it("sends no follow-up while locked, and holds one recorded before the lock at its claim", async () => {
    for (const when of ["before", "after"] as const) {
      await endEarlierPasses(database);
      const h = app();
      const buyer = await passBuyer(h);
      const plan = await storePlan(h, buyer, await members(h, buyer, 1));
      await h.ambaron.passSending.sendDealerEmails();
      expect(await threadOf(h, plan.rows[0]?.id ?? "")).toBeDefined();
      const followUps = async () =>
        (await emailActions(database.db, buyer.scope.customerId)).filter(
          (one) => (one.payload as { codeKind?: string }).codeKind === "follow_up",
        );
      if (when === "before") {
        await lockedThread(h, buyer);
        clockTo(h, MIAMI.tuesday10);
        await h.ambaron.passSending.sendDealerEmails();
        expect(await followUps(), when).toHaveLength(0);
      } else {
        clockTo(h, MIAMI.tuesday10);
        const skipped = vi
          .spyOn(h.ambaron.outbox, "dispatch")
          .mockResolvedValueOnce({ status: "skipped" });
        await h.ambaron.passSending.sendDealerEmails();
        skipped.mockRestore();
        expect((await followUps())[0]?.status, when).toBe("approved");
        await lockedThread(h, buyer);
        h.clock.advanceMinutes(3);
        await h.ambaron.outbox.sweepApproved();
        expect((await followUps())[0], when).toMatchObject({
          status: "failed",
          error: DEALER_EMAIL_HELD.accepted,
        });
      }
    }
  });

  it("holds at its claim a first email recorded before the lock", async () => {
    await endEarlierPasses(database);
    const h = app();
    const buyer = await passBuyer(h);
    await storePlan(h, buyer, await members(h, buyer, 1));
    const firsts = async () =>
      (await emailActions(database.db, buyer.scope.customerId)).filter(
        (one) => (one.payload as { codeKind?: string }).codeKind === "first",
      );
    const skipped = vi
      .spyOn(h.ambaron.outbox, "dispatch")
      .mockResolvedValueOnce({ status: "skipped" });
    await h.ambaron.passSending.sendDealerEmails();
    skipped.mockRestore();
    expect((await firsts())[0]?.status).toBe("approved");
    await lockedThread(h, buyer);
    h.clock.advanceMinutes(3);
    await h.ambaron.outbox.sweepApproved();
    expect((await firsts())[0]).toMatchObject({
      status: "failed",
      error: DEALER_EMAIL_HELD.accepted,
    });
  });
});

/** Another thread of the plan buyer's pass with a stored quote, accepted by hand: the pass is locked. */
async function lockedThread(h: Harness, buyer: PlanBuyer) {
  const dealer = await listedDealer(h);
  const listingId = await carAt(h, { scope: buyer.scope, searchId: buyer.searchId }, dealer);
  const address = dealer.publishedAddress ?? "";
  const customerId = buyer.scope.customerId;
  const thread = await systemRun(database.db, (tx) =>
    openThread(tx, {
      customerId,
      counterparty: "dealer",
      theirAddress: address,
      domain: DOMAIN,
      about: {
        passId: buyer.passId,
        listingId,
        dealerId: dealer.id,
        wave: 1,
        reachedBy: "published_sales_address",
      },
    }),
  );
  const { eventId, emailId } = await addInbound(
    database,
    buyer.scope,
    thread.id,
    thread.ourAddress,
    { from: address, theirAddress: address },
  );
  const quote = await record(
    customerId,
    { emailId, claim: { eventId, attempt: 1, now: () => NOW } },
    PRINTED,
    PRINTED_TOTAL,
  );
  await finishEvent(database, eventId);
  const row = await acceptByHand({ customerId, passId: buyer.passId }, thread.id, quote.id, 1);
  return { threadId: thread.id, acceptanceId: row?.id ?? "" };
}

describe("the deal fell through", () => {
  it("asks once, and on YES reopens the pass to new dealers", async () => {
    const h = app();
    const { buyer } = await accepted(h);
    await calls(h, buyer, "deal_fell_through", {});
    expect(lastText(h, buyer)).toBe(ACCEPT_WORDS.fellQuestion(DEALER_NAME));
    const [asked] = await acceptancesOf(buyer.customerId);
    expect(asked?.fellQuestionActionId).not.toBeNull();
    await says(h, buyer, "yes");
    expect(lastText(h, buyer)).toBe(ACCEPT_WORDS.reopened);
    const [row] = await acceptancesOf(buyer.customerId);
    expect(row?.fellThroughAt).not.toBeNull();
    expect((await note(h, buyer)).accepted).toBeUndefined();
    // Nothing was emailed to the dealer: the acceptance email is the only one.
    expect(await emailActions(database.db, buyer.customerId)).toHaveLength(1);
    // A new dealer can be written to again.
    const dealer = await listedDealer(h);
    const listingId = await carAt(h, { scope: buyer.scope, searchId: buyer.searchId }, dealer);
    const opened = await openDealerThread(
      database.db,
      { settings: h.ambaron.config, domain: DOMAIN, now: h.clock.now() },
      { customerId: buyer.customerId, listingId, wave: 1 },
    );
    expect(opened.status).toBe("opened");
    // With nothing locked, deal_fell_through has nothing to ask about.
    await calls(h, buyer, "deal_fell_through", {});
    expect(seen).toEqual([FELL_NONE_ACCEPTED]);
  });

  it("takes the YES as the answer to the question sent last, never to one that has not gone", async () => {
    const h = app();
    const { buyer } = await accepted(h);
    await calls(h, buyer, "deal_fell_through", {});
    // A request to the same dealer is recorded after it, its question not yet sent.
    h.clock.advanceMinutes(1);
    const unsent = await h.ambaron.passes.replyAsks?.create({
      customerId: buyer.customerId,
      threadId: buyer.threadId,
      kind: "counter",
      emailKey: unique("ask-email"),
      text: negotiationEmailText({ kind: "best_price", car: CAR }),
      quoteIds: [],
      question: {
        by: "reply",
        key: unique("ask-question"),
        conversationId: await buyer.scope.run((tx) =>
          ensureCustomerConversation(tx, buyer.customerId),
        ),
      },
    });
    if (unsent?.status !== "created") throw new Error("no ask was made");
    await says(h, buyer, "YES");
    expect(lastText(h, buyer)).toBe(ACCEPT_WORDS.reopened);
    const [email] = (await emailActions(database.db, buyer.customerId)).filter(
      (one) => one.id === unsent.email.id,
    );
    expect(email?.status).toBe("awaiting_approval");
  });

  it("is not the gate's once the pass has passed its end, and the question is cleared", async () => {
    const h = app();
    const { buyer } = await accepted(h);
    await calls(h, buyer, "deal_fell_through", {});
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`update passes set starts_at = ${new Date(h.clock.now().getTime() - 90 * 86_400_000)}, ends_at = ${new Date(h.clock.now().getTime() - 60_000)} where id = ${buyer.passId}`,
      ),
    );
    await says(h, buyer, "YES");
    expect(lastText(h, buyer)).toBe("hi");
    const [row] = await acceptancesOf(buyer.customerId);
    expect(row).toMatchObject({ fellThroughAt: null, fellQuestionActionId: null });
  });

  it("changes nothing on NO", async () => {
    const h = app();
    const { buyer } = await accepted(h);
    await calls(h, buyer, "deal_fell_through", {});
    await says(h, buyer, "no");
    expect(lastText(h, buyer)).toBe(ACCEPT_WORDS.unchanged);
    const [row] = await acceptancesOf(buyer.customerId);
    expect(row).toMatchObject({ fellThroughAt: null, fellQuestionActionId: null });
    // A later YES answers nothing of ours: the model gets it.
    await says(h, buyer, "yes");
    expect(lastText(h, buyer)).toBe("hi");
  });

  it("locks for good after a second acceptance", async () => {
    const h = app();
    const { buyer } = await accepted(h);
    await calls(h, buyer, "deal_fell_through", {});
    await says(h, buyer, "YES");
    const other = await otherDealer(h, buyer);
    await calls(h, buyer, "accept_quote", { thread: other.threadId });
    expect(lastText(h, buyer)).toContain(ACCEPT_WORDS.closing(OTHER_NAME));
    await says(h, buyer, "YES");
    expect(lastText(h, buyer)).toBe(ACCEPT_WORDS.sent(OTHER_NAME));
    const rows = await acceptancesOf(buyer.customerId);
    expect(rows.map((row) => [row.ordinal, row.threadId, row.fellThroughAt === null])).toEqual([
      [1, buyer.threadId, false],
      [2, other.threadId, true],
    ]);
    expect((await note(h, buyer)).accepted).toEqual({
      dealer: OTHER_NAME,
      thread: other.threadId,
      new_dealers: ACCEPTED_NOTE.final,
    });
    await calls(h, buyer, "deal_fell_through", {});
    expect(seen).toEqual([FELL_REOPENED_ONCE]);
    await calls(h, buyer, "accept_quote", { thread: buyer.threadId });
    expect(seen).toEqual([acceptedAlready(OTHER_NAME, false)]);
    await calls(h, buyer, "start_buying_pass", {});
    expect(seen).toEqual([acceptedLock(OTHER_NAME, false)]);
  });
});

describe("what the database holds acceptances to", () => {
  it("refuses a second live acceptance, a third in all, and changes to a stored one", async () => {
    const h = app();
    const { buyer, quote } = await quoted(h);
    const passId = buyer.passId ?? "";
    const who = { customerId: buyer.customerId, passId };
    const first = await acceptByHand(who, buyer.threadId, quote.id, 1);
    expect(
      await refusal(acceptByHand(who, buyer.threadId, quote.id, 2)),
      "a second live one",
    ).not.toBe("nothing was refused");
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx
            .update(passAcceptances)
            .set({ ordinal: 2 })
            .where(eq(passAcceptances.id, first?.id ?? "")),
        ),
      ),
      "its ordinal",
    ).not.toBe("nothing was refused");
    await systemRun(database.db, (tx) =>
      tx
        .update(passAcceptances)
        .set({ fellThroughAt: new Date() })
        .where(eq(passAcceptances.id, first?.id ?? "")),
    );
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx
            .update(passAcceptances)
            .set({ fellThroughAt: null })
            .where(eq(passAcceptances.id, first?.id ?? "")),
        ),
      ),
      "taking back a fall-through",
    ).not.toBe("nothing was refused");
    const second = await acceptByHand(who, buyer.threadId, quote.id, 2);
    expect(second?.ordinal).toBe(2);
    await systemRun(database.db, (tx) =>
      tx
        .update(passAcceptances)
        .set({ fellThroughAt: new Date() })
        .where(eq(passAcceptances.id, second?.id ?? "")),
    );
    expect(await refusal(acceptByHand(who, buyer.threadId, quote.id, 3)), "a third").not.toBe(
      "nothing was refused",
    );
    expect(
      await refusal(acceptByHand(who, buyer.threadId, quote.id, 1)),
      "the same ordinal twice",
    ).not.toBe("nothing was refused");
  });

  it("lets the run role read its own buyer's acceptances and write none", async () => {
    const h = app();
    const { buyer, quote } = await accepted(h);
    const theirs = await buyer.scope.run((tx) => tx.select().from(passAcceptances));
    expect(theirs).toHaveLength(1);
    const stranger = await quoted(h);
    expect(await stranger.buyer.scope.run((tx) => tx.select().from(passAcceptances))).toEqual([]);
    expect(
      await refusal(
        buyer.scope.run((tx) =>
          tx.insert(passAcceptances).values({
            customerId: buyer.customerId,
            passId: buyer.passId ?? "",
            threadId: buyer.threadId,
            quoteId: quote.id,
            actionId: theirs[0]?.actionId ?? "",
            ordinal: 2,
            acceptedAt: new Date(),
          }),
        ),
      ),
    ).not.toBe("nothing was refused");
    expect(
      await refusal(
        buyer.scope.run((tx) =>
          tx
            .update(passAcceptances)
            .set({ fellThroughAt: new Date() })
            .where(eq(passAcceptances.id, theirs[0]?.id ?? "")),
        ),
      ),
    ).not.toBe("nothing was refused");
    const [still] = await acceptancesOf(buyer.customerId);
    expect(still?.fellThroughAt).toBeNull();
  });

  it("goes with its buyer, its pass, its thread and its quote, and keeps its emails' actions", async () => {
    // A deleted thread or pass keeps other rows of its own, so the rule is read from the catalog:
    // 'c' is ON DELETE CASCADE, 'a' NO ACTION (docs/accounts.md, "Delete my data", for the buyer).
    const found = rowsOf<{ target: string; columns: string; action: string }>(
      await systemRun(database.db, (tx) =>
        tx.execute(sql`
        select c.confrelid::regclass::text as target,
               array_to_string(array(select a.attname from pg_attribute a
                 where a.attrelid = c.conrelid and a.attnum = any (c.conkey)
                 order by a.attname), ',') as columns,
               c.confdeltype::text as action
          from pg_constraint c
         where c.conrelid = 'pass_acceptances'::regclass and c.contype = 'f'
         order by 1, 2`),
      ),
    );
    const cascades = found
      .filter((row) => row.action === "c")
      .map((row) => `${row.target}(${row.columns})`);
    expect(cascades).toEqual(
      expect.arrayContaining([
        "customers(customer_id)",
        "passes(pass_id)",
        "passes(customer_id,pass_id)",
        "dealer_threads(thread_id)",
        "dealer_threads(customer_id,thread_id)",
        "dealer_quotes(quote_id)",
        "dealer_quotes(customer_id,quote_id)",
      ]),
    );
    expect(found.filter((row) => row.target === "actions").every((row) => row.action === "a")).toBe(
      true,
    );
  });
});
