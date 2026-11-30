// A dealer's run, end to end through the app as wired (docs/dealers.md, "A dealer's run"): a
// dealer's email delivered as the webhook delivers one, the gate, the run on MODEL_DEALER with a
// scripted model, its tools as the real model sends them, the reply into the thread's own address
// with code's sign-off, the email's class, and the buyer's news. Every buyer, dealer and car is
// invented; nothing reaches a network or a model.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lastSaid } from "../src/agent/model.js";
import { call, type Script } from "../src/agent/models/scripted.js";
import type { Database } from "../src/db/client.js";
import { dealerEmails, dealerQuotes, dealers, dealerThreads } from "../src/db/schema/pass.js";
import { actions, customers, runSteps, runs } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { DEALER_RUN_NOT_STARTED } from "../src/dealers/dealer-runs.js";
import { addDealerNo } from "../src/dealers/directory.js";
import { NEWS_SENTENCES } from "../src/dealers/news-wording.js";
import { isSuppressed } from "../src/dealers/reach.js";
import { REPLY_SIGN_OFF } from "../src/dealers/reply-guard.js";
import { openThread } from "../src/dealers/threads.js";
import { givePass } from "./dealer-run-fixtures.js";
import {
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  type Turn,
  toolOutputs,
} from "./helpers.js";
import { addListing, unique, VIN } from "./quote-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const CAR = "2023 Honda CR-V EX-L";
const PASS_VERDICTS = { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "pass" };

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
  threadId: string;
  ourAddress: string;
  dealerId: string;
  theirAddress: string;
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
  // An address of each test's own: a dealer's no holds for every buyer, so one test's opt-out
  // must not reach the next test's dealer.
  const theirAddress = `${unique("sales")}@coral-springs-honda.example`;
  const [dealer] = await systemRun(database.db, (tx) =>
    tx
      .insert(dealers)
      .values({
        provider: "stand-in",
        providerRef: unique("dealer"),
        name: "Coral Springs Honda",
        // Reached at the published sales address the thread is to, as openDealerThread does.
        publishedAddress: theirAddress,
        addressKind: "role",
        addressVisible: true,
      })
      .returning({ id: dealers.id }),
  );
  const { listingId } = await addListing(database, scope.customerId, {
    pageUrl: "https://coral-springs-honda.example/cr-v",
  });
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
    h,
    phone,
    scope,
    threadId: thread.id,
    ourAddress: thread.ourAddress,
    dealerId: dealer?.id ?? "",
    theirAddress,
  };
}

/** A dealer's email, delivered as the webhook delivers one. */
function deliver(s: Setup, text: string, over: Record<string, unknown> = {}) {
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

const QUOTE = `Here is your quote for VIN ${VIN}:
Selling price $28,500.00
Dealer fee $999.00
Protection package $495.00
Sales tax $1,849.00
Tag and title $338.00
Out the door: $32,181.00.`;

describe("a dealer's email that starts a run", () => {
  it("records a quote exactly as written, classes it by code, and tells the buyer with the card", async () => {
    const s = await setUp({
      "Here is your quote": once((request) => [
        call("record_quote", {
          email_id: emailIdOf(request),
          attachment: null,
          stated_total: "32,181.00",
          vin: null,
          lines: [
            { kind: "price", label: "Selling price", amount: "28,500.00" },
            { kind: "dealer_fee", label: "Dealer fee", amount: "999.00" },
            { kind: "add_on", label: "Protection package", amount: "495.00" },
            { kind: "tax", label: "Sales tax", amount: "1,849.00" },
            { kind: "state_fee", label: "Tag and title", amount: "338.00" },
          ],
        }),
        call("record_dealer_reply", { kind: "other" }),
        call("note_for_buyer", { kind: "quote_arrived", message: null }),
        call("finish", { reason: "quote recorded" }),
      ]),
    });
    const before = s.h.messaging.bodies(s.phone).length;
    await deliver(s, QUOTE);
    const [run] = (await runsOf(s)).filter((row) => row.trust === "dealer");
    expect(run?.model).toBe("gpt-6.2-sol");
    expect(run?.outcome).toContain("record_quote, record_dealer_reply, note_for_buyer, finish");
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
    // No reply judged the quote: nothing was written to the dealer.
    expect(sentToDealer(s)).toEqual([]);
  });

  it("replies once to a dodge, into the thread's own address, with code's sign-off", async () => {
    const ask =
      "Thank you. I work by email only. Could you send the itemized out-the-door price for this car in writing?";
    const s = await setUp({
      "test drive": once(() => [
        call("reply_to_dealer", { text: ask }),
        call("reply_to_dealer", { text: `${ask} Again.` }),
        call("record_dealer_reply", { kind: "visit_required" }),
        call("finish", { reason: "asked again" }),
      ]),
    });
    await deliver(s, "When can you come in for a test drive?");
    const outputs = await dealerToolOutputs(s);
    expect(outputs[0]).toMatchObject({ ok: true, status: "sent" });
    const sent = sentToDealer(s);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.email).toMatchObject({
      from: s.ourAddress,
      to: s.theirAddress,
      subject: "Re: 2023 Honda CR-V EX-L",
      text: `${ask}\n\n${REPLY_SIGN_OFF}`,
    });
    expect(outputs[1]).toEqual({
      ok: false,
      error: "this run has already written to the dealer. One reply a run: nothing more was sent.",
    });
    const emails = await emailsOf(s);
    expect(emails.map((email) => [email.direction, email.replyClass])).toEqual([
      ["in", "visit_required"],
      ["out", null],
    ]);
    expect((await threadOf(s))?.reply).toBe("visit_required");
  });

  it("refuses a reply that holds a figure or an agreement, and records nothing", async () => {
    const s = await setUp({
      "hold this price": once(() => [
        call("reply_to_dealer", { text: "We accept, the buyer will do $31,500 out the door." }),
      ]),
    });
    await deliver(s, "I can only hold this price if you say yes today.");
    expect(sentToDealer(s)).toEqual([]);
    const output = toolOutputs(s.h.model.requests.at(-1) as never)[0];
    expect(output?.ok).toBe(false);
    expect(String(output?.error)).toMatch(/the reply was not sent: it holds a figure/);
    const recorded = await s.scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "email.send")),
    );
    expect(recorded).toEqual([]);
  });

  it("tells the buyer of a request to talk with the listing's link, never the number in the email", async () => {
    const s = await setUp({
      "call me": once(() => [
        call("reply_to_dealer", {
          text: "Thank you. I work by email only, so I can't take a call. Could you send the price here in writing?",
        }),
        call("record_dealer_reply", { kind: "asked_for_phone_or_call" }),
        call("note_for_buyer", { kind: "asked_to_talk", message: "Call them at 954-555-0142." }),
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
    expect((await threadOf(s))?.reply).toBe("asked_for_phone_or_call");
  });

  it("takes an opt-out as the dealer's no and ends the run there", async () => {
    const s = await setUp({
      "off your list": once(() => [
        call("record_dealer_reply", { kind: "opt_out" }),
        call("reply_to_dealer", {
          text: "Understood, we will not write to you again about this car.",
        }),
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
                call("reply_to_dealer", {
                  text: "Thank you. Could you send the itemized out-the-door price in writing, please?",
                }),
              ]
            : undefined,
      },
      { settings: { MODEL_ACT: "gpt-6.1-act-test", MODEL_DEALER: "gpt-6.2-dealer-test" } },
    );
    const before = s.h.messaging.bodies(s.phone).length;
    await deliver(s, "Any questions for us?");
    const dealerRequests = s.h.model.requests.filter((request) =>
      String(request.system).startsWith(
        "You are Ambaron, the AI advocate for car buyers. In this run you write by email",
      ),
    );
    expect(dealerRequests.length).toBeGreaterThan(0);
    expect(new Set(dealerRequests.map((request) => request.model))).toEqual(
      new Set(["gpt-6.2-dealer-test"]),
    );
    expect(s.h.messaging.bodies(s.phone).slice(before)).toEqual([]);
    expect(lastSaid(dealerRequests.at(-1) as never)?.role).toBe("tool");
  });

  it("refuses a reply to a dealer that said no, and one past the thread's emails of the day", async () => {
    const text = "Thank you. Could you send the itemized out-the-door price in writing, please?";
    const suppressed = await setUp({
      Checking: once(() => [call("reply_to_dealer", { text }), call("finish", { reason: "done" })]),
    });
    await addDealerNo(database.db, {
      dealerId: suppressed.dealerId,
      reason: "manual",
      source: { note: "a test" },
    });
    await deliver(suppressed, "Checking in on your request.");
    expect((await dealerToolOutputs(suppressed))[0]).toEqual({
      ok: false,
      error: "this dealer asked not to be written to, so nothing was sent. Do not try again.",
    });
    const capped = await setUp(
      {
        Checking: once(() => [
          call("reply_to_dealer", { text }),
          call("finish", { reason: "done" }),
        ]),
      },
      { settings: { DEALER_EMAILS_PER_THREAD_PER_DAY: "1" } },
    );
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
      { Hello: once(() => [call("finish", { reason: "nothing to do" })]) },
      { settings: { DEALER_RUNS_PER_THREAD_PER_DAY: "1" } },
    );
    await deliver(capped, "Hello, first.");
    await deliver(capped, "Hello, second.");
    expect((await runsOf(capped)).filter((row) => row.trust === "dealer")).toHaveLength(1);
    expect((await emailsOf(capped))[1]?.noRunReason).toBe(DEALER_RUN_NOT_STARTED.dayCap);
  });

  it("starts none for a buyer whose pass ended, and news is never sent after STOP", async () => {
    const s = await setUp({
      sold: once(() => [
        call("record_dealer_reply", { kind: "car_gone" }),
        call("note_for_buyer", { kind: "car_gone", message: null }),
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
  });
});
