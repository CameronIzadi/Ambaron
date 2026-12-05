// A dealer's run, end to end through the app as wired (docs/dealers.md, "A dealer's run"): a
// dealer's email delivered as the webhook delivers one, the gate, the run on MODEL_DEALER with a
// scripted model, its tools as the real model sends them, code's fixed reply into the thread's own
// address, the email's class, and the buyer's news in code's words. Every buyer, dealer and car is
// invented; nothing reaches a network or a model.

import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lastSaid } from "../src/agent/model.js";
import { call, type Script } from "../src/agent/models/scripted.js";
import { DEALER_RUN_RULES } from "../src/agent/rules/dealer-run.js";
import { passOutreach } from "../src/billing/pass-outreach.js";
import type { Database } from "../src/db/client.js";
import {
  dealerEmails,
  dealerOptins,
  dealerQuotes,
  dealers,
  dealerThreads,
} from "../src/db/schema/pass.js";
import { actions, customers, events, runSteps, runs, searches } from "../src/db/schema.js";
import { ClaimLost, type Scope, systemRun } from "../src/db/scope.js";
import { DEALER_RUN_NOT_STARTED, DealerRuns } from "../src/dealers/dealer-runs.js";
import { addDealerNo } from "../src/dealers/directory.js";
import { NEWS_SENTENCES } from "../src/dealers/news-wording.js";
import { isSuppressed } from "../src/dealers/reach.js";
import { dealerReplyText } from "../src/dealers/reply-wording.js";
import { openThread } from "../src/dealers/threads.js";
import { givePass } from "./dealer-run-fixtures.js";
import {
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  setCard,
  type Turn,
  toolOutputs,
} from "./helpers.js";
import { addListing, unique, VIN } from "./quote-fixtures.js";
import { asSent } from "./stop-link-helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const CAR = "2023 Honda CR-V EX-L";
const FACTS = { car: CAR, vin: VIN, zip: "33101" };
const SUBJECT = `Re: Out-the-door price request: ${CAR}`;
const PASS_VERDICTS = { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "pass" };
const NOT_CLASSED = "record what this email is with record_dealer_reply first. Nothing was done.";

/** A script that answers a dealer's run by a phrase of the dealer's email it was started by. */
function byDealerEmail(turns: Record<string, Turn>): Script {
  return (request) => {
    const last = [...request.messages].reverse().find((message) => message.role === "user");
    const text = last && "content" in last ? String(last.content) : "";
    const key = Object.keys(turns).find((phrase) => text.includes(phrase));
    return { toolCalls: (key ? turns[key]?.(request, toolOutputs(request)) : undefined) ?? [] };
  };
}

/** The id of the email the run is about, from code's line in front of it. */
function emailIdOf(request: Parameters<Turn>[0]): string {
  const last = [...request.messages].reverse().find((message) => message.role === "user");
  const text = last && "content" in last ? String(last.content) : "";
  return /email ([0-9a-f-]{36})/.exec(text)?.[1] ?? "";
}

/** One answer of tool calls on the first step of the run, then nothing. */
const once =
  (calls: (request: Parameters<Turn>[0]) => ReturnType<typeof call>[]): Turn =>
  (request, outputs) =>
    outputs.length === 0 ? calls(request) : undefined;

interface Setup {
  h: Harness;
  phone: string;
  scope: Scope;
  passId: string | null;
  threadId: string;
  ourAddress: string;
  dealerId: string;
  theirAddress: string;
}

/** A dealer and an open thread of the buyer's pass with it, about the buyer's stored car. */
async function openDealerThread(
  scope: Scope,
  passId: string | null,
  name: string,
): Promise<{ threadId: string; ourAddress: string; dealerId: string; theirAddress: string }> {
  // An address of each thread's own: a dealer's no holds for every buyer, so one test's opt-out
  // must not reach the next test's dealer.
  const theirAddress = `${unique("sales")}@coral-springs-honda.example`;
  const [dealer] = await systemRun(database.db, (tx) =>
    tx
      .insert(dealers)
      .values({
        provider: "stand-in",
        providerRef: unique("dealer"),
        name,
        // Reached at the published sales address the thread is to, as openDealerThread does.
        publishedAddress: theirAddress,
        addressKind: "role",
        addressVisible: true,
        addressMail: "accepts",
        addressMailCheckedAt: new Date(),
      })
      .returning({ id: dealers.id }),
  );
  const { listingId, searchId } = await addListing(database, scope.customerId, {
    pageUrl: "https://coral-springs-honda.example/cr-v",
    dealerName: name,
  });
  // A search read back to the buyer, whose ZIP code the pass is sold by and a reply names.
  await systemRun(database.db, (tx) =>
    tx.update(searches).set({ status: "active" }).where(eq(searches.id, searchId)),
  );
  const thread = await systemRun(database.db, async (tx) => {
    const opened = await openThread(tx, {
      customerId: scope.customerId,
      counterparty: "dealer",
      theirAddress,
      domain: "deals.example.org",
    });
    await tx
      .update(dealerThreads)
      .set({
        passId,
        listingId,
        dealerId: dealer?.id ?? null,
        ...(passId ? { wave: 1, reachedBy: "published_sales_address" as const } : {}),
      })
      .where(eq(dealerThreads.id, opened.id));
    return opened;
  });
  return {
    threadId: thread.id,
    ourAddress: thread.ourAddress,
    dealerId: dealer?.id ?? "",
    theirAddress,
  };
}

/** A greeted buyer with a live pass (unless told otherwise) and an open thread with a dealer. */
async function setUp(
  turns: Record<string, Turn>,
  over: { pass?: "live" | "none"; settings?: Record<string, string> } = {},
): Promise<Setup> {
  const h = harness(database, {
    script: byDealerEmail(turns),
    settings: { DEALER_EMAIL: "stand-in", ...over.settings },
  });
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const passId = over.pass === "none" ? null : await givePass(database, scope.customerId);
  const thread = await openDealerThread(scope, passId, "Coral Springs Honda");
  return { h, phone, scope, passId, ...thread };
}

/** A dealer's email, delivered as the webhook delivers one. */
function deliver(
  s: Pick<Setup, "h" | "ourAddress" | "theirAddress">,
  text: string,
  over: Record<string, unknown> = {},
) {
  return s.h.ambaron.router.ingestExternal({
    type: "dealer.message",
    source: "stand-in",
    externalId: `email-${randomUUID()}`,
    to: s.ourAddress,
    from: s.theirAddress,
    subject: "Re: 2023 Honda CR-V EX-L",
    text,
    attachments: [],
    messageId: `<${randomUUID()}@coral-springs-honda.example>`,
    verdicts: PASS_VERDICTS,
    ...over,
  });
}

const runsOf = (s: Setup) =>
  systemRun(database.db, (tx) =>
    tx.select().from(runs).where(eq(runs.customerId, s.scope.customerId)),
  );
const emailsOf = (s: Setup) =>
  systemRun(database.db, (tx) =>
    tx
      .select()
      .from(dealerEmails)
      .where(eq(dealerEmails.threadId, s.threadId))
      .orderBy(dealerEmails.seq),
  );
const threadOf = (s: Setup) =>
  systemRun(database.db, async (tx) => {
    const [row] = await tx.select().from(dealerThreads).where(eq(dealerThreads.id, s.threadId));
    return row;
  });
const sentToDealer = (s: Setup) => s.h.ambaron.fakeDealerEmail?.sent ?? [];
/** The outputs of a buyer's dealer runs' tool calls, in order, from the trace. */
const dealerToolOutputs = (s: Setup) =>
  systemRun(database.db, async (tx) => {
    const steps = await tx
      .select({ content: runSteps.content, step: runSteps.step })
      .from(runSteps)
      .innerJoin(runs, eq(runs.id, runSteps.runId))
      .where(
        and(
          eq(runSteps.customerId, s.scope.customerId),
          eq(runs.trust, "dealer"),
          eq(runSteps.kind, "tool_result"),
        ),
      )
      .orderBy(runSteps.step);
    return steps.map((row) => (row.content as { output?: Record<string, unknown> }).output);
  });
/** The requests the scripted model was sent for dealers' runs. */
const dealerRequests = (s: Setup) =>
  s.h.model.requests.filter((request) => String(request.system).startsWith(DEALER_RUN_RULES));

const QUOTE = `Here is your quote for VIN ${VIN}:
Selling price $28,500.00
Dealer fee $999.00
Protection package $495.00
Sales tax $1,849.00
Tag and title $338.00
Out the door: $32,181.00.`;

const QUOTE_LINES = [
  { kind: "price", label: "Selling price", amount: "28,500.00" },
  { kind: "dealer_fee", label: "Dealer fee", amount: "999.00" },
  { kind: "add_on", label: "Protection package", amount: "495.00" },
  { kind: "tax", label: "Sales tax", amount: "1,849.00" },
  { kind: "state_fee", label: "Tag and title", amount: "338.00" },
];

describe("a dealer's email that starts a run", () => {
  it("records a quote, tells the buyer of it by code with its card, and thanks the dealer in code's words", async () => {
    const s = await setUp({
      "Here is your quote": once((request) => [
        call("record_dealer_reply", { kind: "partial_price" }),
        call("record_quote", {
          email_id: emailIdOf(request),
          attachment: null,
          stated_total: "32,181.00",
          vin: null,
          lines: QUOTE_LINES,
        }),
        call("reply_to_dealer", { kind: "quote_received" }),
        call("finish", { reason: "quote recorded" }),
      ]),
    });
    const before = s.h.messaging.bodies(s.phone).length;
    await deliver(s, QUOTE);
    const [run] = (await runsOf(s)).filter((row) => row.trust === "dealer");
    expect(run?.model).toBe("gpt-6.2-sol");
    const quotes = await s.scope.run((tx) => tx.select().from(dealerQuotes));
    expect(quotes.map((quote) => [quote.itemised, quote.sums, quote.sourceCheck])).toEqual([
      [true, true, "amounts_in_text"],
    ]);
    const [email] = await emailsOf(s);
    expect(email?.replyClass).toBe("full_quote");
    expect((await threadOf(s))?.reply).toBe("full_quote");
    const told = s.h.messaging.bodies(s.phone).slice(before);
    expect(told).toHaveLength(1);
    expect(told[0]?.split("\n").slice(0, 4)).toEqual([
      NEWS_SENTENCES.quoteArrived("Coral Springs Honda"),
      "Coral Springs Honda",
      CAR,
      "Out the door: $32,181",
    ]);
    expect(sentToDealer(s).map((one) => one.email.text)).toEqual([
      asSent(s.h.ambaron, s.dealerId, dealerReplyText("quote_received", FACTS, true)),
    ]);
  });

  it("sends one fixed reply to a dodge, into the thread's own address, and tells the buyer it was sent", async () => {
    const s = await setUp({
      "price in person": once(() => [
        call("record_dealer_reply", { kind: "visit_required" }),
        call("reply_to_dealer", { kind: "ask_again" }),
        call("reply_to_dealer", { kind: "ask_again" }),
        call("note_for_buyer", { kind: "visit_required", topic: null }),
        call("finish", { reason: "asked again" }),
      ]),
    });
    const before = s.h.messaging.bodies(s.phone).length;
    await deliver(s, "We only give a price in person. Come on down.");
    const outputs = await dealerToolOutputs(s);
    expect(outputs[1]).toMatchObject({ ok: true, status: "sent" });
    expect(outputs[2]).toEqual({
      ok: false,
      error: "this run has already written to the dealer. One reply a run: nothing more was sent.",
    });
    const sent = sentToDealer(s);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.email).toMatchObject({
      from: s.ourAddress,
      to: s.theirAddress,
      subject: SUBJECT,
      text: asSent(s.h.ambaron, s.dealerId, dealerReplyText("ask_again", FACTS, true)),
    });
    expect(s.h.messaging.bodies(s.phone).slice(before)).toEqual([
      `${NEWS_SENTENCES.visitRequired("Coral Springs Honda")} ${NEWS_SENTENCES.askedAgainInWriting}`,
    ]);
    expect((await threadOf(s))?.reply).toBe("visit_required");
  });

  it("refuses a reply that does not answer the email's class, and records nothing", async () => {
    const s = await setUp({
      "has sold": once(() => [
        call("record_dealer_reply", { kind: "car_gone" }),
        call("reply_to_dealer", { kind: "ask_again" }),
        call("reply_to_dealer", { kind: "passed_on" }),
      ]),
    });
    await deliver(s, "Sorry, the car has sold.");
    const outputs = await dealerToolOutputs(s);
    for (const output of outputs.slice(1, 3)) {
      expect(String(output?.error)).toMatch(/^that reply does not answer this email/);
    }
    expect(sentToDealer(s)).toEqual([]);
    const recorded = await s.scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "email.send")),
    );
    expect(recorded).toEqual([]);
  });

  it("refuses a reply, news and finish until the email is classed, and classes it other when the run did not", async () => {
    const s = await setUp({
      "Quick note": once(() => [
        call("reply_to_dealer", { kind: "ask_again" }),
        call("note_for_buyer", { kind: "needs_buyer", topic: "other" }),
        call("finish", { reason: "nothing" }),
      ]),
    });
    await deliver(s, "Quick note: we got your email.");
    expect(await dealerToolOutputs(s)).toEqual([
      { ok: false, error: NOT_CLASSED },
      { ok: false, error: NOT_CLASSED },
      { ok: false, error: NOT_CLASSED },
    ]);
    expect(sentToDealer(s)).toEqual([]);
    expect((await emailsOf(s))[0]?.replyClass).toBe("other");
  });

  it("refuses news its class does not say: no sold car for an email classed other", async () => {
    const s = await setUp({
      "anything else": once(() => [
        call("record_dealer_reply", { kind: "other" }),
        call("note_for_buyer", { kind: "car_gone", topic: null }),
        call("finish", { reason: "done" }),
      ]),
    });
    const before = s.h.messaging.bodies(s.phone).length;
    await deliver(s, "Is there anything else we can help with?");
    expect((await dealerToolOutputs(s))[1]).toEqual({
      ok: false,
      error:
        "this email's recorded class does not say that, so the buyer was not told it. Nothing was sent.",
    });
    expect(s.h.messaging.bodies(s.phone).slice(before)).toEqual([]);
  });

  it("tells the buyer of a request to talk with the listing's link, never the number in the email", async () => {
    const s = await setUp({
      "call me": once(() => [
        call("record_dealer_reply", { kind: "asked_for_phone_or_call" }),
        call("reply_to_dealer", { kind: "email_only" }),
        call("note_for_buyer", { kind: "asked_to_talk", topic: null }),
        call("finish", { reason: "told the buyer" }),
      ]),
    });
    const before = s.h.messaging.bodies(s.phone).length;
    await deliver(s, "Just call me at 954-555-0142 and we'll work it out.");
    const told = s.h.messaging.bodies(s.phone).slice(before);
    expect(told).toEqual([
      [
        NEWS_SENTENCES.askedToTalk("Coral Springs Honda", CAR),
        NEWS_SENTENCES.toldEmailOnly,
        NEWS_SENTENCES.callThemWithLink("https://coral-springs-honda.example/cr-v"),
      ].join(" "),
    ]);
    expect(told.join(" ")).not.toContain("954");
    expect(sentToDealer(s).map((one) => one.email.text)).toEqual([
      asSent(s.h.ambaron, s.dealerId, dealerReplyText("email_only", FACTS, true)),
    ]);
    expect((await threadOf(s))?.reply).toBe("asked_for_phone_or_call");
  });

  it("records no quote from an attachment, asks for it in the email, and tells the buyer so", async () => {
    const s = await setUp({
      "See attached": once((request) => [
        call("record_quote", {
          email_id: emailIdOf(request),
          attachment: 1,
          stated_total: "32,181.00",
          vin: null,
          lines: QUOTE_LINES,
        }),
        call("record_dealer_reply", { kind: "quote_in_attachment" }),
        call("reply_to_dealer", { kind: "in_the_email" }),
        call("note_for_buyer", { kind: "quote_in_attachment", topic: null }),
        call("finish", { reason: "asked for it in the email" }),
      ]),
    });
    const before = s.h.messaging.bodies(s.phone).length;
    await deliver(s, "See attached for your out-the-door numbers.", {
      attachments: [
        { ref: "ses:x:1", name: "quote.pdf", contentType: "application/pdf", bytes: 40_000 },
      ],
    });
    expect((await dealerToolOutputs(s))[0]).toEqual({
      ok: false,
      error:
        "code cannot open attachments yet, so a quote is recorded only from the email's own words. Nothing was stored. Class the email quote_in_attachment and reply in_the_email.",
    });
    expect(await s.scope.run((tx) => tx.select().from(dealerQuotes))).toEqual([]);
    expect(sentToDealer(s).map((one) => one.email.text)).toEqual([
      asSent(s.h.ambaron, s.dealerId, dealerReplyText("in_the_email", FACTS, true)),
    ]);
    expect(s.h.messaging.bodies(s.phone).slice(before)).toEqual([
      `${NEWS_SENTENCES.quoteInAttachment("Coral Springs Honda", CAR)} ${NEWS_SENTENCES.askedForItInTheEmail}`,
    ]);
    expect((await threadOf(s))?.reply).toBe("quote_in_attachment");
  });

  it("sends nothing to the dealer for an email no fixed reply answers, and tells the buyer by code", async () => {
    const s = await setUp({
      veteran: once(() => [
        call("record_dealer_reply", { kind: "needs_free_text" }),
        call("reply_to_dealer", { kind: "ask_again" }),
        call("finish", { reason: "no fixed reply fits" }),
      ]),
    });
    const before = s.h.messaging.bodies(s.phone).length;
    await deliver(s, "Is the buyer a veteran or a first responder? We have programs for both.");
    expect(sentToDealer(s)).toEqual([]);
    expect(s.h.messaging.bodies(s.phone).slice(before)).toEqual([
      NEWS_SENTENCES.needsBuyer.other("Coral Springs Honda", CAR),
    ]);
    expect((await threadOf(s))?.reply).toBe("needs_free_text");
  });

  it("tells a dealer who asks who Ambaron is in the seventh reply, and texts the buyer nothing", async () => {
    const s = await setUp({
      "Who is this": once(() => [
        call("record_dealer_reply", { kind: "asked_about_ambaron" }),
        call("reply_to_dealer", { kind: "ask_again" }),
        call("reply_to_dealer", { kind: "about_ambaron" }),
        call("finish", { reason: "told them who we are" }),
      ]),
    });
    const before = s.h.messaging.bodies(s.phone).length;
    await deliver(
      s,
      "Who is this? Is this a real customer or some kind of lead service? Do we get charged for this?",
    );
    const outputs = await dealerToolOutputs(s);
    // No other reply answers the class: the seventh, or nothing.
    expect(String(outputs[1]?.error)).toMatch(/^that reply does not answer this email/);
    expect(outputs[2]).toMatchObject({ ok: true, status: "sent" });
    expect(sentToDealer(s).map((one) => one.email.text)).toEqual([
      asSent(s.h.ambaron, s.dealerId, dealerReplyText("about_ambaron", FACTS, true)),
    ]);
    expect(s.h.messaging.bodies(s.phone).slice(before)).toEqual([]);
    expect((await emailsOf(s))[0]?.replyClass).toBe("asked_about_ambaron");
    expect((await threadOf(s))?.reply).toBe("asked_about_ambaron");
  });

  it("takes an opt-out as the dealer's no and ends the run there", async () => {
    const s = await setUp({
      "off your list": once(() => [
        call("record_dealer_reply", { kind: "opt_out" }),
        call("reply_to_dealer", { kind: "ask_again" }),
      ]),
    });
    await deliver(s, "Take us off your list, we don't work with bots.");
    expect(sentToDealer(s)).toEqual([]);
    const outputs = await dealerToolOutputs(s);
    expect(outputs[1]).toEqual({
      ok: false,
      error: "the run ended with an earlier call. Nothing more is done.",
    });
    const thread = await threadOf(s);
    expect([thread?.status, thread?.reply]).toEqual(["closed", "opt_out"]);
    expect(await systemRun(database.db, (tx) => isSuppressed(tx, { dealerId: s.dealerId }))).toBe(
      true,
    );
  });

  it("stays on MODEL_DEALER when it calls a tool that acts, and sends no plain text to anyone", async () => {
    const s = await setUp(
      {
        "Any questions": (_request, outputs) =>
          outputs.length === 0
            ? [
                call("record_dealer_reply", { kind: "other" }),
                call("reply_to_dealer", { kind: "ask_again" }),
              ]
            : undefined,
      },
      { settings: { MODEL_ACT: "gpt-6.1-act-test", MODEL_DEALER: "gpt-6.2-dealer-test" } },
    );
    const before = s.h.messaging.bodies(s.phone).length;
    await deliver(s, "Any questions for us?");
    const requests = dealerRequests(s);
    expect(requests.length).toBeGreaterThan(0);
    expect(new Set(requests.map((request) => request.model))).toEqual(
      new Set(["gpt-6.2-dealer-test"]),
    );
    expect(s.h.messaging.bodies(s.phone).slice(before)).toEqual([]);
    expect(lastSaid(requests.at(-1) as never)?.role).toBe("tool");
  });

  it("refuses a reply to a dealer that said no, and one past the thread's emails of the day", async () => {
    const turns = {
      Checking: once(() => [
        call("record_dealer_reply", { kind: "other" }),
        call("reply_to_dealer", { kind: "ask_again" }),
        call("finish", { reason: "done" }),
      ]),
    };
    const suppressed = await setUp(turns);
    await addDealerNo(database.db, {
      dealerId: suppressed.dealerId,
      reason: "manual",
      source: { note: "a test" },
    });
    await deliver(suppressed, "Checking in on your request.");
    expect((await dealerToolOutputs(suppressed))[1]).toEqual({
      ok: false,
      error: "this dealer asked not to be written to, so nothing was sent. Do not try again.",
    });
    const capped = await setUp(turns, { settings: { DEALER_EMAILS_PER_THREAD_PER_DAY: "1" } });
    await deliver(capped, "Checking in, first.");
    await deliver(capped, "Checking in, second.");
    const outputs = await dealerToolOutputs(capped);
    expect(outputs.filter((output) => output?.status === "sent")).toHaveLength(1);
    expect(outputs).toContainEqual({
      ok: false,
      error:
        "this thread has sent as many emails as it may today, so nothing was sent. Do not try again in this run.",
    });
    expect(sentToDealer(capped)).toHaveLength(1);
  });
});

describe("the dealer's answer to the question about future requests", () => {
  const ASKED = once(() => [
    call("record_dealer_reply", { kind: "visit_required" }),
    call("reply_to_dealer", { kind: "ask_again" }),
    call("finish", { reason: "asked again" }),
  ]);
  const answered = (answer: "yes" | "no") =>
    once(() => [
      call("record_dealer_reply", { kind: "other" }),
      call("record_future_answer", { answer }),
      call("record_future_answer", { answer }),
      call("finish", { reason: "answered" }),
    ]);
  const dealerOf = (s: Setup) =>
    systemRun(database.db, async (tx) => {
      const [row] = await tx.select().from(dealers).where(eq(dealers.id, s.dealerId));
      return row;
    });
  const optinsOf = (s: Setup) =>
    systemRun(database.db, (tx) =>
      tx.select().from(dealerOptins).where(eq(dealerOptins.dealerId, s.dealerId)),
    );
  /** Delivers a dealer's email, and gives the outputs of the run it started, in order. */
  const deliverAndRead = async (s: Setup, text: string, over: Record<string, unknown> = {}) => {
    const dealerRuns = async () =>
      (await runsOf(s)).filter((row) => row.trust === "dealer").map((row) => row.id);
    const before = new Set(await dealerRuns());
    await deliver(s, text, over);
    const started = (await dealerRuns()).filter((id) => !before.has(id));
    if (started.length === 0) {
      return [];
    }
    const steps = await systemRun(database.db, (tx) =>
      tx
        .select({ content: runSteps.content })
        .from(runSteps)
        .where(and(inArray(runSteps.runId, started), eq(runSteps.kind, "tool_result")))
        .orderBy(runSteps.step),
    );
    return steps.map((row) => (row.content as { output?: Record<string, unknown> }).output);
  };

  it("takes a yes from the dealership's own sender after the question, for the address it came from, once", async () => {
    const s = await setUp({ "come in": ASKED, "Yes, you can send": answered("yes") });
    await deliver(s, "We'd rather you come in for the numbers.");
    // The question went in the first reply, and is marked asked now that it was sent.
    expect(sentToDealer(s).map((one) => one.email.text)).toEqual([
      asSent(s.h.ambaron, s.dealerId, dealerReplyText("ask_again", FACTS, true)),
    ]);
    expect((await dealerOf(s))?.askedAboutFutureAt).not.toBeNull();
    const outputs = await deliverAndRead(
      s,
      "Yes, you can send future requests to this address. Price to follow.",
    );
    expect(outputs[1]).toMatchObject({ ok: true, status: "recorded" });
    expect(outputs[2]).toEqual({
      ok: false,
      error: "the dealer's answer was already recorded in this run. Nothing more was done.",
    });
    expect(await dealerOf(s)).toMatchObject({ agreedAddress: s.theirAddress, agreedVia: "thread" });
    expect(await optinsOf(s)).toHaveLength(1);
    // A yes said again in a later email changes nothing.
    const again = await deliverAndRead(s, "Yes, you can send them here, as I said.");
    expect(again[1]).toMatchObject({ ok: true, status: "not_recorded" });
    expect(await optinsOf(s)).toHaveLength(1);
    // Nothing more went to the dealer: the answer changes nothing else the run does.
    expect(sentToDealer(s)).toHaveLength(1);
  });

  it("records a yes only while the run still holds its event, in the one write that renews it", async () => {
    const s = await setUp({
      "come in": ASKED,
      // The run that read the yes records nothing itself here: the test answers for it below.
      "Yes, you can send": once(() => [
        call("record_dealer_reply", { kind: "other" }),
        call("finish", { reason: "read" }),
      ]),
    });
    await deliver(s, "We'd rather you come in for the numbers.");
    await deliver(s, "Yes, you can send future requests to this address.");
    const yes = (await emailsOf(s)).filter((email) => email.direction === "in").at(-1);
    const [event] = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(events)
        .where(eq(events.id, yes?.eventId ?? "")),
    );
    const desk = new DealerRuns({
      db: database.db,
      outreach: passOutreach(s.h.ambaron.config),
      runsPerDay: 6,
    });
    const answer = () =>
      desk.recordFutureAnswer({
        customerId: s.scope.customerId,
        claim: { eventId: event?.id ?? "", attempt: event?.attempts ?? 0, now: () => new Date() },
        emailId: yes?.id ?? "",
        saidYes: true,
      });
    // The run is over (the event is done): a run whose hold went records nothing.
    await expect(answer()).rejects.toBeInstanceOf(ClaimLost);
    expect(await optinsOf(s)).toEqual([]);
    expect((await dealerOf(s))?.agreedAddress).toBeNull();
    // Held again, as a run holds it: the yes is recorded.
    await systemRun(database.db, (tx) =>
      tx
        .update(events)
        .set({ status: "processing" })
        .where(eq(events.id, event?.id ?? "")),
    );
    expect(await answer()).toBe("recorded");
    expect(await optinsOf(s)).toHaveLength(1);
    await systemRun(database.db, (tx) =>
      tx
        .update(events)
        .set({ status: "done" })
        .where(eq(events.id, event?.id ?? "")),
    );
  });

  it("records nothing for a yes before any question was asked", async () => {
    const s = await setUp({ "Yes, you can send": answered("yes") });
    const outputs = await deliverAndRead(s, "Yes, you can send future requests to this address.");
    expect(outputs[1]).toMatchObject({ ok: true, status: "not_recorded" });
    expect((await dealerOf(s))?.agreedAddress).toBeNull();
    expect(await optinsOf(s)).toEqual([]);
  });

  it("records no opt-in and no suppression for a no", async () => {
    const s = await setUp({ "come in": ASKED, "rather not": answered("no") });
    await deliver(s, "We'd rather you come in for the numbers.");
    const outputs = await deliverAndRead(
      s,
      "We'd rather not get requests from other buyers, but here's this one soon.",
    );
    expect(outputs[1]).toMatchObject({ ok: true, status: "not_recorded" });
    expect((await dealerOf(s))?.agreedAddress).toBeNull();
    expect(await optinsOf(s)).toEqual([]);
    expect(
      await systemRun(database.db, (tx) =>
        isSuppressed(tx, { dealerId: s.dealerId, address: s.theirAddress }),
      ),
    ).toBe(false);
  });

  it("takes a yes from another of the dealership's addresses for that address alone, and none from a stranger", async () => {
    const s = await setUp({ "come in": ASKED, "Yes, you can send": answered("yes") });
    await deliver(s, "We'd rather you come in for the numbers.");
    // A stranger's yes starts no run at all.
    expect(
      await deliverAndRead(s, "Yes, you can send future requests to this address.", {
        from: "someone@other-domain.example",
      }),
    ).toEqual([]);
    expect((await dealerOf(s))?.agreedAddress).toBeNull();
    const manager = `manager-${randomUUID().slice(0, 8)}@coral-springs-honda.example`;
    await deliver(s, "Yes, you can send future requests to this address.", { from: manager });
    expect(await dealerOf(s)).toMatchObject({ agreedAddress: manager, agreedVia: "thread" });
    expect((await dealerOf(s))?.agreedAddress).not.toBe(s.theirAddress);
  });
});

describe("what a dealer's run never has, and never sends", () => {
  it("shows the model and the dealer nothing of the buyer's but what code writes, across a whole run", async () => {
    const SECRETS = {
      name: "Priya Ramaswamy",
      phone: "+1 305 555 0199",
      email: "priya.ramaswamy@example.com",
      address: "1200 Brickell Bay Drive, Apt 4",
      budget: "$31,750",
      payment: "paying cash",
      tradeIn: "trading in my 2015 Civic",
    };
    const RIVALS = ["Kendall Toyota Rival", "Doral Mazda Other", "Hialeah Nissan Third"];
    const s = await setUp({
      // One call a step, so the model is asked again after each and every request is scanned.
      "How will the buyer pay": (_request, outputs) =>
        [
          [call("record_dealer_reply", { kind: "other" })],
          [call("note_for_buyer", { kind: "needs_buyer", topic: "payment" })],
          [call("reply_to_dealer", { kind: "passed_on" })],
          [call("finish", { reason: "passed to the buyer" })],
        ][outputs.length],
      "Rival quote": once(() => [
        call("record_dealer_reply", { kind: "other" }),
        call("finish", { reason: "nothing" }),
      ]),
      // The seventh reply, scanned the same way.
      "Who is this": (_request, outputs) =>
        [
          [call("record_dealer_reply", { kind: "asked_about_ambaron" })],
          [call("reply_to_dealer", { kind: "about_ambaron" })],
          [call("finish", { reason: "said who we are" })],
        ][outputs.length],
    });
    await setCard(s.scope, {
      name: SECRETS.name,
      phone: SECRETS.phone,
      email: SECRETS.email,
      address: SECRETS.address,
      budget: SECRETS.budget,
      payment: SECRETS.payment,
      trade_in: SECRETS.tradeIn,
    });
    await s.h.text(
      s.phone,
      `I'm ${SECRETS.name}, my budget is ${SECRETS.budget}, I'm ${SECRETS.payment} and ${SECRETS.tradeIn}. Email ${SECRETS.email}, ${SECRETS.address}.`,
    );
    // Three other dealers in other threads of the same pass, each with an email of its own.
    for (const rival of RIVALS) {
      const other = await openDealerThread(s.scope, s.passId, rival);
      await deliver({ h: s.h, ...other }, `Rival quote from ${rival}: $29,999 out the door.`);
    }
    const asked = dealerRequests(s).length;
    await deliver(s, "How will the buyer pay, and what's their name and budget?");
    await deliver(s, "Who is this? Is the buyer real, and what's their name and number?");
    const requests = dealerRequests(s).slice(asked);
    expect(requests.length).toBeGreaterThan(1);
    const seen = JSON.stringify(requests);
    const sent = JSON.stringify(sentToDealer(s));
    for (const [what, value] of Object.entries(SECRETS)) {
      expect(seen, `model ${what}`).not.toContain(value);
      expect(sent, `email ${what}`).not.toContain(value);
    }
    for (const rival of RIVALS) {
      expect(seen, rival).not.toContain(rival);
      expect(sent, rival).not.toContain(rival);
    }
    expect(seen).not.toContain("29,999");
    expect(sent).not.toContain("29,999");
    // The two emails that went to this dealer are code's, word for word: the first carries the
    // question about future requests, and the seventh reply after it does not ask again.
    const mine = sentToDealer(s).filter((one) => one.email.to === s.theirAddress);
    expect(mine.map((one) => one.email.text)).toEqual([
      asSent(s.h.ambaron, s.dealerId, dealerReplyText("passed_on", FACTS, true)),
      asSent(s.h.ambaron, s.dealerId, dealerReplyText("about_ambaron", FACTS)),
    ]);
  });
});

describe("a dealer's email that starts no run", () => {
  it("starts none from a stranger, with no pass, or past the day's runs, and stores why", async () => {
    const stranger = await setUp({});
    await deliver(stranger, "Hello from someone else.", { from: "rates@cheap-loans.example" });
    expect((await runsOf(stranger)).filter((row) => row.trust === "dealer")).toEqual([]);
    expect((await emailsOf(stranger))[0]?.noRunReason).toBe(DEALER_RUN_NOT_STARTED.notDealership);

    const noPass = await setUp({}, { pass: "none" });
    await deliver(noPass, "Here is a price.");
    expect((await runsOf(noPass)).filter((row) => row.trust === "dealer")).toEqual([]);
    expect((await emailsOf(noPass))[0]?.noRunReason).toBe(DEALER_RUN_NOT_STARTED.noPass);

    const capped = await setUp(
      {
        Hello: once(() => [
          call("record_dealer_reply", { kind: "other" }),
          call("finish", { reason: "nothing to do" }),
        ]),
      },
      { settings: { DEALER_RUNS_PER_THREAD_PER_DAY: "1" } },
    );
    await deliver(capped, "Hello, first.");
    await deliver(capped, "Hello, second.");
    expect((await runsOf(capped)).filter((row) => row.trust === "dealer")).toHaveLength(1);
    expect((await emailsOf(capped))[1]?.noRunReason).toBe(DEALER_RUN_NOT_STARTED.dayCap);
    // A no in plain words over the cap is still read, by code.
    await deliver(capped, "Hello again. Please remove us from your list.");
    expect(
      await systemRun(database.db, (tx) => isSuppressed(tx, { dealerId: capped.dealerId })),
    ).toBe(true);
  });

  it("sends no news after STOP, and keeps it", async () => {
    const s = await setUp({
      sold: once(() => [
        call("record_dealer_reply", { kind: "car_gone" }),
        call("note_for_buyer", { kind: "car_gone", topic: null }),
        call("finish", { reason: "told" }),
      ]),
    });
    await systemRun(database.db, (tx) =>
      tx
        .update(customers)
        .set({ unaskedOffAt: sql`now()` })
        .where(eq(customers.id, s.scope.customerId)),
    );
    const before = s.h.messaging.bodies(s.phone).length;
    await deliver(s, "Sorry, that one sold yesterday.");
    expect(s.h.messaging.bodies(s.phone).slice(before)).toEqual([]);
    await s.h.ambaron.housekeeping();
    expect(s.h.messaging.bodies(s.phone).slice(before)).toEqual([]);
    expect((await threadOf(s))?.reply).toBe("car_gone");
    expect((await dealerToolOutputs(s))[1]).toMatchObject({ ok: true, status: "queued_for_later" });
  });
});
