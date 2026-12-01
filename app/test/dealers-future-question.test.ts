// The one question about future requests (docs/dealers.md, "A dealer's run"): code decides, where a
// run's reply is recorded and under the dealer's lock, whether the reply asks a dealer whether
// requests from Ambaron's other buyers may come to its address; once for a dealer, ever, never to
// a dealer with an agreed address or one waiting for its confirmation, and marked only once the
// email that asks it is recorded as sent. Every buyer, dealer and car is invented; nothing reaches
// a network or a model.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DealerEmailPayload } from "../src/actions/payloads.js";
import { passOutreach } from "../src/billing/pass-outreach.js";
import type { Database } from "../src/db/client.js";
import { dealerFutureQuestions, dealers, dealerThreads } from "../src/db/schema/pass.js";
import { actions } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { DealerRuns } from "../src/dealers/dealer-runs.js";
import { confirmByHand, logReply } from "../src/dealers/directory.js";
import { FUTURE_REQUESTS_PARAGRAPH as NAMED_IN_OUTREACH } from "../src/dealers/outreach-wording.js";
import {
  type DealerReplyKind,
  dealerReplyText,
  FUTURE_REQUESTS_PARAGRAPH,
  REPLY_OPT_OUT,
} from "../src/dealers/reply-wording.js";
import { type DealerBuyer, dealerBuyer } from "./dealer-run-fixtures.js";
import { freshDatabase, type Harness, harness, replyOnce } from "./helpers.js";
import { NOW, unique, VIN } from "./quote-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const FACTS = { car: "2023 Honda CR-V EX-L", vin: VIN, zip: "33101" };

function setUp() {
  const h = harness(database, {
    script: replyOnce("Hello."),
    settings: { DEALER_EMAIL: "stand-in" },
  });
  const desk = new DealerRuns({
    db: database.db,
    outreach: passOutreach(h.ambaron.config),
    runsPerDay: 6,
  });
  return { h, desk };
}

/** A run's reply recorded as the tool records it, with a key of its own. */
function reply(
  h: Harness,
  desk: DealerRuns,
  buyer: DealerBuyer,
  kind: DealerReplyKind = "ask_again",
  unfit?: string,
) {
  return desk.recordReply({
    customerId: buyer.customerId,
    claim: buyer.claim,
    deps: {
      outbox: h.ambaron.outbox,
      channelOn: true,
      outreach: passOutreach(h.ambaron.config),
      emailsPerDay: 10,
      now: NOW,
    },
    reply: {
      idempotencyKey: unique("reply-key"),
      threadId: buyer.threadId,
      subject: "Re: Out-the-door price request: 2023 Honda CR-V EX-L",
      answers: buyer.emailId,
      kind,
      facts: FACTS,
      unfit,
    },
  });
}

async function recorded(answer: Awaited<ReturnType<typeof reply>>) {
  if (answer.status !== "recorded") {
    throw new Error(`the reply was refused: ${answer.reason}`);
  }
  return { action: answer.action, payload: DealerEmailPayload.parse(answer.action.payload) };
}

const dealerNow = (dealerId: string) =>
  systemRun(database.db, async (tx) => {
    const [row] = await tx.select().from(dealers).where(eq(dealers.id, dealerId));
    return row;
  });
const questionsOf = (dealerId: string) =>
  systemRun(database.db, (tx) =>
    tx.select().from(dealerFutureQuestions).where(eq(dealerFutureQuestions.dealerId, dealerId)),
  );

/** Points a buyer's thread at another buyer's dealer: two buyers' threads with one dealer. */
async function sameDealer(buyer: DealerBuyer, dealerId: string) {
  await systemRun(database.db, (tx) =>
    tx.update(dealerThreads).set({ dealerId }).where(eq(dealerThreads.id, buyer.threadId)),
  );
}

describe("the paragraph", () => {
  it("is one, named the same in the outreach wording, after the reply's own paragraphs and before the opt-out line", () => {
    expect(NAMED_IN_OUTREACH).toBe(FUTURE_REQUESTS_PARAGRAPH);
    for (const kind of ["ask_again", "about_ambaron", "quote_received"] as const) {
      const plain = dealerReplyText(kind, FACTS);
      const asking = dealerReplyText(kind, FACTS, true);
      expect(asking).toBe(
        plain.replace(REPLY_OPT_OUT, `${FUTURE_REQUESTS_PARAGRAPH}\n\n${REPLY_OPT_OUT}`),
      );
    }
    expect(dealerReplyText("ask_again", FACTS, true)).toContain(
      'One more question: may I send out-the-door price requests from Ambaron\'s other buyers to this address in the future? A yes or no in your reply is enough, and you can withdraw a yes at any time by replying "stop".',
    );
  });
});

describe("whether a reply asks about future requests", () => {
  it("asks in the first reply to a dealer never asked, and marks it only once that reply is sent", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database);
    const { action, payload } = await recorded(await reply(h, desk, buyer));
    expect(payload.asksFuture).toBe(true);
    expect(payload.text).toBe(dealerReplyText("ask_again", FACTS, true));
    // Approved and not yet sent: nothing is marked.
    expect((await dealerNow(buyer.dealerId))?.askedAboutFutureAt).toBeNull();
    expect(await questionsOf(buyer.dealerId)).toEqual([]);
    expect((await h.ambaron.outbox.dispatch(buyer.runScope, action.id)).status).toBe("sent");
    expect((await dealerNow(buyer.dealerId))?.askedAboutFutureAt).not.toBeNull();
    const [question] = await questionsOf(buyer.dealerId);
    expect(question).toMatchObject({ threadId: buyer.threadId, customerId: buyer.customerId });
    // The second reply in the same thread does not ask again.
    const again = await recorded(await reply(h, desk, buyer, "email_only"));
    expect(again.payload.asksFuture).toBeUndefined();
    expect(again.payload.text).toBe(dealerReplyText("email_only", FACTS));
  });

  it("asks no later reply to that dealer in another buyer's thread", async () => {
    const { h, desk } = setUp();
    const first = await dealerBuyer(h, database);
    const { action } = await recorded(await reply(h, desk, first));
    await h.ambaron.outbox.dispatch(first.runScope, action.id);
    const second = await dealerBuyer(h, database);
    await sameDealer(second, first.dealerId);
    const later = await recorded(await reply(h, desk, second, "about_ambaron"));
    expect(later.payload.asksFuture).toBeUndefined();
    expect(later.payload.text).toBe(dealerReplyText("about_ambaron", FACTS));
  });

  it("never asks twice when two buyers' runs reply to one dealer at once: the second finds the first's approved email", async () => {
    const { h, desk } = setUp();
    const first = await dealerBuyer(h, database);
    const second = await dealerBuyer(h, database);
    await sameDealer(second, first.dealerId);
    const one = await recorded(await reply(h, desk, first));
    // The first is approved and not sent yet; the dealer is not marked.
    expect((await dealerNow(first.dealerId))?.askedAboutFutureAt).toBeNull();
    const two = await recorded(await reply(h, desk, second));
    expect([one.payload.asksFuture, two.payload.asksFuture]).toEqual([true, undefined]);
    // Sent, and being sent, count as well as approved.
    for (const status of ["sending", "sent"] as const) {
      await systemRun(database.db, (tx) =>
        tx.update(actions).set({ status }).where(eq(actions.id, one.action.id)),
      );
      const third = await dealerBuyer(h, database);
      await sameDealer(third, first.dealerId);
      expect((await recorded(await reply(h, desk, third))).payload.asksFuture, status).toBe(
        undefined,
      );
    }
  });

  it("marks nothing for a failed or unknown send, and the dealer may then be asked again", async () => {
    const { h, desk } = setUp();
    const fake = h.ambaron.fakeDealerEmail;
    if (!fake) {
      throw new Error("the stand-in dealer channel is not wired");
    }
    for (const mode of ["refuse", "unknown"] as const) {
      const buyer = await dealerBuyer(h, database);
      const { action } = await recorded(await reply(h, desk, buyer));
      fake.mode = mode;
      expect((await h.ambaron.outbox.dispatch(buyer.runScope, action.id)).status).toBe(
        mode === "refuse" ? "failed" : "unknown",
      );
      fake.mode = "ok";
      expect((await dealerNow(buyer.dealerId))?.askedAboutFutureAt, mode).toBeNull();
      expect(await questionsOf(buyer.dealerId), mode).toEqual([]);
      // A known limit after an unknown send: the next reply asks once more.
      expect((await recorded(await reply(h, desk, buyer))).payload.asksFuture, mode).toBe(true);
    }
  });

  it("never asks a dealer whose yes waits for its confirmation, nor one with an agreed address", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database);
    const logged = await logReply(database.db, {
      dealerId: buyer.dealerId,
      address: "quotes@coral-springs-honda.example",
      from: "manager@coral-springs-honda.example",
      name: "Pat",
      role: "Internet sales manager",
      at: NOW,
      words: "Yes, send them to quotes@.",
    });
    expect(logged.status).toBe("recorded");
    expect((await recorded(await reply(h, desk, buyer))).payload.asksFuture).toBeUndefined();
    expect((await confirmByHand(database.db, buyer.dealerId)).status).toBe("confirmed");
    expect((await dealerNow(buyer.dealerId))?.agreedAddress).toBe(
      "quotes@coral-springs-honda.example",
    );
    expect(
      (await recorded(await reply(h, desk, buyer, "email_only"))).payload.asksFuture,
    ).toBeUndefined();
  });

  it("never asks in a reply that does not fit its email, which is refused", async () => {
    const { h, desk } = setUp();
    const buyer = await dealerBuyer(h, database);
    expect(await reply(h, desk, buyer, "this_car", "this reply does not answer")).toMatchObject({
      status: "refused",
    });
    expect(await questionsOf(buyer.dealerId)).toEqual([]);
  });
});
