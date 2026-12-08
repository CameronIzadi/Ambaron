// Texts to dealers (docs/reaching.md): the first text waits for the buyer's YES, goes from a line
// lent to that thread alone and to the dealer's own published number; a dealer's text is stored and
// answered in fixed words; a STOP holds for every buyer. Every number is in the 555 area code and
// every name is invented. The provider is an in-memory stand-in: nothing reaches the network.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Outbox, type OutboxDeps } from "../src/actions/outbox.js";
import { DefiniteFailure } from "../src/channels/types.js";
import type { Tx } from "../src/db/client.js";
import { dealerEmails, dealerThreads } from "../src/db/schema/pass.js";
import {
  dealerPhones,
  dealerTextLines,
  dealerTexts,
  phoneSuppressions,
  reachAsks,
} from "../src/db/schema/reaching.js";
import { actions, events } from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { threadNames } from "../src/dealers/news.js";
import type { DealerText } from "../src/events/types.js";
import { ReachAsks } from "../src/reaching/asks.js";
import { FIRST_TEXT_REFUSED, FirstTexts, firstTextKey } from "../src/reaching/first-text.js";
import { lockTextStop, recordTextStop } from "../src/reaching/lines.js";
import { releaseLinesTo, retireTextNumber } from "../src/reaching/numbers.js";
import {
  type DealerTextProvider,
  DealerTextStopped,
  type OutgoingDealerText,
} from "../src/reaching/provider.js";
import { DEALER_TEXT_HELD, DealerTextDesk } from "../src/reaching/texts.js";
import { TEXT_ADDRESS_MARKER, TEXT_ANSWERS } from "../src/reaching/wording.js";
import { boundThread } from "./dealer-list-fixtures.js";
import { freshDatabase, type Harness, harness, newPhone, type TestDatabase } from "./helpers.js";
import { addListing } from "./quote-fixtures.js";
import { newNumber, ourNumber } from "./reaching-fixtures.js";

let database: TestDatabase;

beforeAll(async () => {
  database = await freshDatabase();
});

afterAll(async () => {
  await database.close();
});

/** The texting provider as code sees it, keeping what it was asked to send. */
class Provider implements DealerTextProvider {
  readonly name = "stand-in" as const;
  sent: OutgoingDealerText[] = [];
  refuse: "stop" | "other" | undefined;
  async send(text: OutgoingDealerText): Promise<{ providerRef: string }> {
    if (this.refuse === "stop") {
      throw new DealerTextStopped("the number opted out at the provider");
    }
    if (this.refuse === "other") {
      throw new DefiniteFailure("refused");
    }
    this.sent.push(text);
    return { providerRef: `msg-${this.sent.length}-${randomUUID().slice(0, 8)}` };
  }
}

interface World {
  h: Harness;
  scope: Scope;
  provider: Provider;
  desk: DealerTextDesk;
  asks: ReachAsks;
  firstTexts: FirstTexts;
  outbox: Outbox;
  threadId: string;
  dealerId: string;
  dealerPhone: string;
  conversationId: string;
}

async function world(
  options: {
    numbers?: number;
    database?: TestDatabase;
    shareDealerOf?: World;
    /** Whether the thread's first email has gone (it has unless a test says not). */
    emailed?: boolean;
  } = {},
): Promise<World> {
  const db = options.database ?? database;
  const h = harness(db);
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const provider = new Provider();
  const deps = (h.ambaron.outbox as unknown as { deps: OutboxDeps }).deps;
  const outreach = { mayContact: async () => true };
  // The outbox and the desk need each other: the desk records through the outbox, and the outbox
  // sends through the desk's door.
  let desk: DealerTextDesk | undefined;
  const outbox = new Outbox({
    ...deps,
    dealerOutreach: outreach,
    dealerTexts: {
      hold: (tx, input) => (desk as DealerTextDesk).hold(tx, input),
      send: (text) => (desk as DealerTextDesk).send(text),
    },
  });
  desk = new DealerTextDesk({
    db: h.ambaron.db,
    clock: h.clock,
    outbox,
    provider,
    outreach,
    settings: { textsPerThreadPerDay: 3, deskLink: false },
  });
  const asks = new ReachAsks({ db: h.ambaron.db, clock: h.clock, outbox, texts: desk });
  const firstTexts = new FirstTexts({ db: h.ambaron.db, outbox, texts: desk, asks });
  const shared = options.shareDealerOf;
  const thread = await boundThread(
    h.ambaron.db,
    scope.customerId,
    shared ? { dealer: { id: shared.dealerId } } : {},
  );
  const { listingId } = await addListing(db, scope.customerId);
  const dealerPhone = shared?.dealerPhone ?? newNumber();
  await systemRun(h.ambaron.db, async (tx) => {
    await tx.update(dealerThreads).set({ listingId }).where(eq(dealerThreads.id, thread.id));
    if (options.emailed !== false) {
      // The thread's first email, recorded as sent: a first text only follows it.
      await tx.insert(actions).values({
        customerId: scope.customerId,
        kind: "email.send",
        idempotencyKey: `first-email-${randomUUID()}`,
        payload: { threadId: thread.id, subject: "s", text: "t" },
        status: "sent",
        policyReason: "the first email of a test's thread",
      });
    }
    if (shared) {
      return;
    }
    await tx.insert(dealerPhones).values({
      dealerId: thread.dealerId ?? "",
      phone: dealerPhone,
      purpose: "sales",
      source: "site",
      sourceUrl: "https://dealer.example/contact",
      takesTexts: true,
    });
  });
  for (let n = 0; n < (options.numbers ?? 1); n++) {
    await ourNumber(h.ambaron.db);
  }
  const conversationId = await conversationOf(h, scope.customerId);
  return {
    h,
    scope,
    provider,
    desk,
    asks,
    firstTexts,
    outbox,
    threadId: thread.id,
    dealerId: thread.dealerId ?? "",
    dealerPhone,
    conversationId,
  };
}

async function conversationOf(h: Harness, customerId: string): Promise<string> {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx.execute<{ conversation_id: string }>(
      `select conversation_id from messages where customer_id = '${customerId}' limit 1` as never,
    ),
  );
  // The postgres driver answers an array, PGlite an object with rows.
  const list = (Array.isArray(rows) ? rows : (rows as unknown as { rows: unknown[] }).rows) as {
    conversation_id: string;
  }[];
  return list[0]?.conversation_id ?? "";
}

/** A buyer's text event, received now on the harness's clock, being handled on its first try. */
async function buyerSaid(w: World): Promise<string> {
  const [event] = await systemRun(w.h.ambaron.db, (tx) =>
    tx
      .insert(events)
      .values({
        customerId: w.scope.customerId,
        type: "message.received",
        source: "test",
        dedupeKey: `said-${randomUUID()}`,
        trust: "customer",
        payload: {},
        status: "processing",
        attempts: 1,
        receivedAt: w.h.clock.now(),
        claimedAt: w.h.clock.now(),
      })
      .returning({ id: events.id }),
  );
  return event?.id ?? "";
}

async function propose(w: World) {
  const eventId = await buyerSaid(w);
  const result = await w.firstTexts.offer({
    customerId: w.scope.customerId,
    threadId: w.threadId,
    textKey: firstTextKey(w.threadId, eventId),
    questionKey: `q-${randomUUID()}`,
    conversationId: w.conversationId,
  });
  if (result.status !== "created") {
    throw new Error(`not proposed: ${JSON.stringify(result)}`);
  }
  await w.outbox.dispatch(w.scope, result.question.id);
  return result;
}

/** The buyer's YES or NO, through the asks as the gate asks, dispatching what it approves. */
async function answer(w: World, yes: boolean) {
  w.h.clock.advanceMinutes(1);
  const eventId = await buyerSaid(w);
  const ask = () =>
    w.asks.answer({
      customerId: w.scope.customerId,
      eventId,
      conversationId: w.conversationId,
      yes,
    });
  let result = await ask();
  if (result.kind === "text") {
    await w.outbox.dispatch(w.scope, result.text.id);
    result = await ask();
  }
  return result;
}

function bodyOf(row: { payload: unknown } | undefined): string {
  return (row?.payload as { body?: string } | undefined)?.body ?? "";
}

/** The dealer's name as the buyer's texts give it. */
async function dealerName(w: World): Promise<string> {
  return systemRun(
    w.h.ambaron.db,
    async (tx) => (await threadNames(tx, w.scope.customerId, w.threadId)).dealer,
  );
}

/**
 * Proposes the first text and says YES to it, then runs `between` as the owner before the text's
 * claim, dispatches the text and asks the gate again: what the claim did and the buyer's answer.
 */
async function yesThen(w: World, between: (tx: Tx) => Promise<void>) {
  await propose(w);
  w.h.clock.advanceMinutes(1);
  const eventId = await buyerSaid(w);
  const ask = () =>
    w.asks.answer({
      customerId: w.scope.customerId,
      eventId,
      conversationId: w.conversationId,
      yes: true,
    });
  const result = await ask();
  expect(result.kind).toBe("text");
  await systemRun(w.h.ambaron.db, between);
  const sent =
    result.kind === "text" ? await w.outbox.dispatch(w.scope, result.text.id) : undefined;
  const again = await ask();
  return { sent, after: again.kind === "answered" ? bodyOf(again.send[0]) : "" };
}

/** Marks the thread's emails as never sent. */
async function unsendEmails(tx: Tx, w: World): Promise<void> {
  await tx
    .update(actions)
    .set({ status: "failed" })
    .where(and(eq(actions.customerId, w.scope.customerId), eq(actions.kind, "email.send")));
}

/** The dealership writes in the thread: an email, or a quote typed on the Desk page. */
async function dealerWrote(tx: Tx, w: World, via: "email" | "desk"): Promise<void> {
  const words = {
    customerId: w.scope.customerId,
    threadId: w.threadId,
    direction: "in" as const,
    fromAddress: "sales@dealer.example",
    toAddress: "q-test@deals.example",
    subject: "Re: your request",
    text: "Please call us.",
  };
  if (via === "desk") {
    await tx.insert(dealerEmails).values({ ...words, via, senderMatches: true, afterClose: false });
    return;
  }
  const eventId = await dealerEvent(tx, w, "dealer.message");
  await tx
    .insert(dealerEmails)
    .values({ ...words, via, eventId, senderMatches: true, afterClose: false });
}

/** The stored event a dealer's email or text came as. */
async function dealerEvent(
  tx: Tx,
  w: World,
  type: "dealer.message" | "dealer.text",
): Promise<string> {
  const [event] = await tx
    .insert(events)
    .values({
      customerId: w.scope.customerId,
      type,
      source: "test",
      dedupeKey: `dealer-${randomUUID()}`,
      trust: "dealer",
      payload: {},
      status: "done",
      receivedAt: w.h.clock.now(),
    })
    .returning({ id: events.id });
  return event?.id ?? "";
}

/** The thread's lines, live or released. */
async function linesOf(w: World) {
  return systemRun(w.h.ambaron.db, (tx) =>
    tx.select().from(dealerTextLines).where(eq(dealerTextLines.threadId, w.threadId)),
  );
}

describe("the first text to a dealer", () => {
  it("is shown to the buyer word for word with the dealer's number, and waits", async () => {
    const w = await world();
    const { question } = await propose(w);
    const body = bodyOf(question);
    expect(body).toContain("Ambaron, an AI assistant for a car buyer");
    expect(body).toContain("2023 Honda CR-V EX-L");
    expect(body).toContain("ZIP 33101");
    expect(body).toContain("Reply YES to send it, or NO.");
    expect(body).toContain("[the email address for this request]");
    expect(body).not.toContain(TEXT_ADDRESS_MARKER);
    expect(w.provider.sent).toHaveLength(0);
  });

  it("goes on the buyer's YES from a line lent to that thread, to the published number", async () => {
    const w = await world();
    await propose(w);
    const result = await answer(w, true);
    expect(result.kind).toBe("answered");
    expect(result.kind === "answered" && bodyOf(result.send[0])).toContain(
      TEXT_ANSWERS.sent("").trim().split(" ")[0] ?? "",
    );
    expect(w.provider.sent).toHaveLength(1);
    const [sent] = w.provider.sent;
    expect(sent?.to).toBe(w.dealerPhone);
    // The thread's address is written in at send time; the stored text keeps the marker.
    expect(sent?.text).toMatch(/@deals?\./);
    const [stored] = await systemRun(w.h.ambaron.db, (tx) =>
      tx.select().from(dealerTexts).where(eq(dealerTexts.threadId, w.threadId)),
    );
    expect(stored?.direction).toBe("out");
    expect(stored?.body).toContain(TEXT_ADDRESS_MARKER);
    expect(stored?.toPhone).toBe(w.dealerPhone);
  });

  it("is withdrawn by a NO, and nothing goes", async () => {
    const w = await world();
    await propose(w);
    const result = await answer(w, false);
    expect(result.kind === "answered" && bodyOf(result.send[0])).toContain("I won't text");
    expect(w.provider.sent).toHaveLength(0);
    const [ask] = await systemRun(w.h.ambaron.db, (tx) =>
      tx.select().from(reachAsks).where(eq(reachAsks.customerId, w.scope.customerId)),
    );
    expect(ask?.state).toBe("no");
  });

  it("is refused when the dealer publishes no number that takes texts", async () => {
    const w = await world();
    await systemRun(w.h.ambaron.db, (tx) =>
      tx
        .update(dealerPhones)
        .set({ takesTexts: false })
        .where(eq(dealerPhones.dealerId, w.dealerId)),
    );
    const eventId = await buyerSaid(w);
    const result = await w.firstTexts.offer({
      customerId: w.scope.customerId,
      threadId: w.threadId,
      textKey: firstTextKey(w.threadId, eventId),
      questionKey: `q-${randomUUID()}`,
      conversationId: w.conversationId,
    });
    expect(result).toEqual({ status: "refused", reason: "noPhone" });
  });

  it("needs a second number of ours when two buyers would text the same dealership", async () => {
    const own = await freshDatabase();
    try {
      const first = await world({ database: own, numbers: 1 });
      const second = await world({ database: own, numbers: 0, shareDealerOf: first });
      await propose(first);
      await answer(first, true);
      expect(first.provider.sent).toHaveLength(1);
      // The pool's one number already serves that dealership for the first buyer: the second
      // buyer's YES finds no line, and is told so in fixed words; nothing goes.
      await propose(second);
      const refused = await answer(second, true);
      expect(refused.kind === "answered" && bodyOf(refused.send[0])).toBe(
        TEXT_ANSWERS.failed(await dealerName(second), true),
      );
      expect(second.provider.sent).toHaveLength(0);
      // A second number is the fix: the owner adds one and the next YES goes from it.
      await ourNumber(own.db);
      second.h.clock.advanceMinutes(60 * 25);
      await propose(second);
      await answer(second, true);
      expect(second.provider.sent).toHaveLength(1);
      expect(second.provider.sent[0]?.from).not.toBe(first.provider.sent[0]?.from);
    } finally {
      await own.close();
    }
  });

  it("is held at its claim when the line was released before it went", async () => {
    const w = await world();
    await propose(w);
    // The buyer's YES lends the line; a stop from the dealer's number lands before the send.
    w.h.clock.advanceMinutes(1);
    const eventId = await buyerSaid(w);
    const result = await w.asks.answer({
      customerId: w.scope.customerId,
      eventId,
      conversationId: w.conversationId,
      yes: true,
    });
    expect(result.kind).toBe("text");
    await systemRun(w.h.ambaron.db, (tx) =>
      tx
        .update(dealerTextLines)
        .set({ releasedAt: new Date(), releaseReason: "thread_closed" })
        .where(eq(dealerTextLines.threadId, w.threadId)),
    );
    const sent =
      result.kind === "text" ? await w.outbox.dispatch(w.scope, result.text.id) : undefined;
    expect(sent?.status).toBe("failed");
    expect(sent && "error" in sent ? sent.error : "").toBe(DEALER_TEXT_HELD.noLine);
    expect(w.provider.sent).toHaveLength(0);
  });

  it("is held at its claim, as stopped, when the dealer's STOP came after the YES", async () => {
    const w = await world();
    const { sent, after } = await yesThen(w, async (tx) => {
      // What the router does with a STOP, in its own transaction, before any worker runs.
      await lockTextStop(tx, w.dealerPhone);
      await recordTextStop(tx, { phone: w.dealerPhone, sourceRef: "test:stop" });
      await releaseLinesTo(tx, w.dealerPhone, "stopped", w.h.clock.now());
    });
    expect(sent?.status).toBe("failed");
    expect(sent && "error" in sent ? sent.error : "").toBe(DEALER_TEXT_HELD.stopped);
    expect(w.provider.sent).toHaveLength(0);
    // A stop to texts leaves the email thread open, so the buyer is told it goes on.
    expect(after).toBe(TEXT_ANSWERS.optedOut(await dealerName(w), true));
  });

  it("is held at its claim, as retired, when its number was retired after the YES", async () => {
    const w = await world();
    const { sent } = await yesThen(w, async (tx) => {
      const [line] = await tx
        .select()
        .from(dealerTextLines)
        .where(eq(dealerTextLines.threadId, w.threadId));
      expect(await retireTextNumber(tx, line?.ourPhone ?? "", w.h.clock.now())).toBe(true);
    });
    expect(sent && "error" in sent ? sent.error : "").toBe(DEALER_TEXT_HELD.retired);
    expect(w.provider.sent).toHaveLength(0);
    // Retiring let the line go at once, not at housekeeping's next pass.
    const [line] = await systemRun(w.h.ambaron.db, (tx) =>
      tx.select().from(dealerTextLines).where(eq(dealerTextLines.threadId, w.threadId)),
    );
    expect(line?.releaseReason).toBe("number_retired");
  });

  it("is not offered before the thread's first email has gone", async () => {
    const w = await world({ emailed: false });
    const eventId = await buyerSaid(w);
    const result = await w.firstTexts.offer({
      customerId: w.scope.customerId,
      threadId: w.threadId,
      textKey: firstTextKey(w.threadId, eventId),
      questionKey: `q-${randomUUID()}`,
      conversationId: w.conversationId,
    });
    expect(result).toEqual({ status: "refused", reason: "noEmail" });
    expect(FIRST_TEXT_REFUSED.noEmail).toBe(
      "Ambaron's first email to this dealer has not gone out yet, and a text only follows that email",
    );
  });

  it("is held at its claim when the thread has no sent email by then", async () => {
    const w = await world();
    const { sent, after } = await yesThen(w, async (tx) => {
      await unsendEmails(tx, w);
    });
    expect(sent && "error" in sent ? sent.error : "").toBe(DEALER_TEXT_HELD.noEmail);
    expect(w.provider.sent).toHaveLength(0);
    expect(after).toBe(TEXT_ANSWERS.failed(await dealerName(w), false));
  });

  it("approves nothing at a YES when the thread has no sent email by then", async () => {
    const w = await world();
    await propose(w);
    await systemRun(w.h.ambaron.db, (tx) => unsendEmails(tx, w));
    const result = await answer(w, true);
    expect(result.kind === "answered" ? bodyOf(result.send[0]) : "").toBe(
      TEXT_ANSWERS.failed(await dealerName(w), false),
    );
    expect(await linesOf(w)).toHaveLength(0);
    expect(w.provider.sent).toHaveLength(0);
  });

  for (const how of ["email", "desk"] as const) {
    it(`approves nothing at a YES when the dealership wrote by ${how} after the question`, async () => {
      const w = await world();
      await propose(w);
      await systemRun(w.h.ambaron.db, (tx) => dealerWrote(tx, w, how));
      const result = await answer(w, true);
      expect(result.kind === "answered" ? bodyOf(result.send[0]) : "").toBe(
        `I held off on texting ${await dealerName(w)} because they've replied since I asked. Let me know if you still want me to send it.`,
      );
      const [ask] = await systemRun(w.h.ambaron.db, (tx) =>
        tx.select().from(reachAsks).where(eq(reachAsks.threadId, w.threadId)),
      );
      expect(ask?.state).toBe("void");
      expect(await linesOf(w)).toHaveLength(0);
      expect(w.provider.sent).toHaveLength(0);
    });
  }

  it("still goes when the dealership wrote before the question, not after", async () => {
    const w = await world();
    await systemRun(w.h.ambaron.db, (tx) => dealerWrote(tx, w, "email"));
    await propose(w);
    await answer(w, true);
    expect(w.provider.sent).toHaveLength(1);
  });

  it("is held at its claim when the dealership texted after the YES", async () => {
    const w = await world();
    const { sent, after } = await yesThen(w, async (tx) => {
      const [line] = await tx
        .select()
        .from(dealerTextLines)
        .where(eq(dealerTextLines.threadId, w.threadId));
      await tx.insert(dealerTexts).values({
        customerId: w.scope.customerId,
        threadId: w.threadId,
        lineId: line?.id ?? "",
        direction: "in",
        fromPhone: w.dealerPhone,
        toPhone: line?.ourPhone ?? "",
        body: "call me",
        eventId: await dealerEvent(tx, w, "dealer.text"),
        afterRelease: false,
      });
    });
    expect(sent && "error" in sent ? sent.error : "").toBe(DEALER_TEXT_HELD.dealerWrote);
    expect(w.provider.sent).toHaveLength(0);
    expect(after).toBe(
      `I held off on texting ${await dealerName(w)} because they've replied since I asked. Let me know if you still want me to send it.`,
    );
  });

  it("records the stop for every buyer when the provider refuses for an opt-out", async () => {
    const w = await world();
    await propose(w);
    w.provider.refuse = "stop";
    await answer(w, true);
    const stops = await systemRun(w.h.ambaron.db, (tx) =>
      tx.select().from(phoneSuppressions).where(eq(phoneSuppressions.phone, w.dealerPhone)),
    );
    expect(stops).toHaveLength(1);
    const live = await systemRun(w.h.ambaron.db, (tx) =>
      tx
        .select()
        .from(dealerTextLines)
        .where(and(eq(dealerTextLines.theirPhone, w.dealerPhone))),
    );
    expect(live.every((line) => line.releasedAt !== null)).toBe(true);
  });
});

describe("a dealer's text", () => {
  async function texted(w: World, text: string) {
    await propose(w);
    await answer(w, true);
    const [line] = await systemRun(w.h.ambaron.db, (tx) =>
      tx.select().from(dealerTextLines).where(eq(dealerTextLines.threadId, w.threadId)),
    );
    const eventId = await buyerSaid(w);
    const event: DealerText = {
      type: "dealer.text",
      source: "test",
      externalId: `in-${randomUUID()}`,
      to: line?.ourPhone ?? "",
      from: line?.theirPhone ?? "",
      text,
      media: 0,
      providerStop: false,
    };
    const scope = customerScope(w.h.ambaron.db, w.scope.customerId);
    const handled = await w.desk.handle({ scope, eventId, event });
    return { handled, line, eventId };
  }

  it("is stored and answered once in fixed words that ask for the price in writing", async () => {
    const w = await world();
    const { handled } = await texted(w, "Call me, I have a better one on the lot");
    expect(handled.replied).toBe(true);
    expect(w.provider.sent).toHaveLength(2);
    // Word for word, with the thread's address written in: it thanks the dealer and asks for the
    // price, and never says the dealer's words will reach the buyer, who is told only that they texted.
    const [thread] = await systemRun(w.h.ambaron.db, (tx) =>
      tx.select().from(dealerThreads).where(eq(dealerThreads.id, w.threadId)),
    );
    expect(w.provider.sent[1]?.text).toBe(
      `Thanks for the reply. I can't take quotes or questions by text, so please email your itemized out-the-door price to ${thread?.ourAddress}.`,
    );
    const stored = await systemRun(w.h.ambaron.db, (tx) =>
      tx
        .select()
        .from(dealerTexts)
        .where(and(eq(dealerTexts.threadId, w.threadId), eq(dealerTexts.direction, "in"))),
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]?.body).toBe("Call me, I have a better one on the lot");
  });

  it("STOP suppresses the number for every buyer, releases its lines and sends nothing back", async () => {
    const w = await world();
    const { handled } = await texted(w, "  STOP ");
    expect(handled.replied).toBe(false);
    expect(w.provider.sent).toHaveLength(1);
    const stops = await systemRun(w.h.ambaron.db, (tx) =>
      tx.select().from(phoneSuppressions).where(eq(phoneSuppressions.phone, w.dealerPhone)),
    );
    expect(stops.map((one) => one.channel)).toEqual(["text"]);
    const lines = await systemRun(w.h.ambaron.db, (tx) =>
      tx.select().from(dealerTextLines).where(eq(dealerTextLines.theirPhone, w.dealerPhone)),
    );
    expect(lines.every((line) => line.releaseReason === "stopped")).toBe(true);
  });

  it("HELP gets code's one fixed answer", async () => {
    const w = await world();
    await texted(w, "help");
    expect(w.provider.sent[1]?.text).toContain(
      "Ambaron is an AI assistant that gets written quotes from dealers",
    );
  });
});

describe("housekeeping's release of idle lines", () => {
  it("lets go of a line once its thread has closed, so the number serves another buyer", async () => {
    const w = await world();
    await propose(w);
    await answer(w, true);
    await systemRun(w.h.ambaron.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: new Date() })
        .where(eq(dealerThreads.id, w.threadId)),
    );
    expect(await w.desk.releaseIdle()).toBeGreaterThanOrEqual(1);
    const [line] = await systemRun(w.h.ambaron.db, (tx) =>
      tx.select().from(dealerTextLines).where(eq(dealerTextLines.threadId, w.threadId)),
    );
    // The pass is still live, so the thread was closed on its own.
    expect(line?.releaseReason).toBe("thread_closed");
    expect(await w.desk.releaseIdle()).toBe(0);
  });
});
