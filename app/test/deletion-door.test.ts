// The door of a buyer's deletion (docs/deletion.md, "The door"): from the commit of its one
// transaction nothing of the buyer's is stored, run, checked or sent but the deletion's own last
// text. Each test holds the job at the provider step, so the door is closed and the rows are there.

import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lastSaid } from "../src/agent/model.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { CUSTOMER_METADATA_KEY } from "../src/billing/stripe.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import {
  actions,
  approvals,
  billingAccounts,
  customers,
  events,
  googleLinks,
  messages,
  signinLinks,
  signups,
  timers,
  webSessions,
} from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { CLOSING_NOT_RUN, CLOSING_NOT_SENT } from "../src/deletion/closing.js";
import { carryFailedLine } from "../src/deletion/deletions.js";
import { DELETED_NUMBER_PURPOSE } from "../src/deletion/door.js";
import { NO_CUSTOMER_REASON, TURNED_AWAY_TEXT } from "../src/events/router.js";
import type { InboundEvent } from "../src/events/types.js";
import type { Vault } from "../src/secrets/vault.js";
import {
  type Buyer,
  customerRow,
  deletionApp,
  deletionRows,
  deletionsOf,
  holdAtProvider,
  payments,
  textedBuyer,
} from "./deletion-fixtures.js";
import { freshDatabase, type Harness, type TestDatabase } from "./helpers.js";
import { checkFor, fakeListings, runningSearch } from "./search-helpers.js";
import { addTimer } from "./timer-helpers.js";

let database: TestDatabase;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

/** Asks for a sign-in link for the number, taps it, and answers the session's secret. */
async function signIn(h: Harness, phone: string): Promise<string> {
  h.ambaron.account.requestLink(phone);
  await h.ambaron.account.settled();
  const body = h.messaging.bodies(phone).at(-1) ?? "";
  const token = /sign-in-link\/([A-Za-z0-9_-]{43})/.exec(body)?.[1];
  if (!token) {
    throw new Error("no sign-in link was texted");
  }
  const secret = await h.ambaron.account.redeemLink(token);
  if (!secret) {
    throw new Error("the sign-in link did not work");
  }
  return secret;
}

/** Every event row, as the owner reads it. */
const allEvents = (h: Harness) => systemRun(h.ambaron.db, (tx) => tx.select().from(events));

/** The buyer's deletion, started and held at the provider step. */
async function closed(h: Harness, buyer: Buyer): Promise<string> {
  await holdAtProvider(h, buyer);
  const answer = await h.ambaron.deletions.deleteBuyer(buyer.customerId);
  if (answer.status !== "started") {
    throw new Error(`expected the deletion to wait, got ${answer.status}`);
  }
  expect(answer.waitingOn).toBe("provider");
  return answer.deletionId;
}

/** Every kind of event but a text that names its customer, about this one. */
function naming(customerId: string): InboundEvent[] {
  const id = randomUUID();
  return [
    { type: "outside.report", source: "test", externalId: id, customerId, summary: "An update." },
    {
      type: "timer.fired",
      source: "schedule",
      externalId: id,
      customerId,
      kind: "still_looking",
      data: { timerId: randomUUID() },
    },
    {
      type: "approval.granted",
      source: "approval",
      externalId: id,
      customerId,
      actionId: randomUUID(),
    },
    {
      type: "search.found",
      source: "check",
      externalId: id,
      customerId,
      searchId: randomUUID(),
      checkCount: 1,
      items: [{ listingId: randomUUID(), kind: "new" }],
    },
    {
      type: "billing.changed",
      source: "billing",
      externalId: id,
      customerId,
      provider: "stand-in",
      providerCustomerId: null,
      providerSubscriptionId: null,
    },
    {
      type: "pass.changed",
      source: "pass",
      externalId: id,
      customerId,
      provider: "stand-in",
      providerCustomerId: null,
      providerPaymentId: null,
    },
  ] as InboundEvent[];
}

describe("the door", () => {
  it("closes in one step: the buyer closing, the deletion with the number's keyed hash, sessions ended, links gone, events dropped, approved actions failed and approval links expired", async () => {
    const h = deletionApp(database, { queueMode: "manual" });
    const buyer = await textedBuyer(h);
    const secret = await signIn(h, buyer.phone);
    // A text that waits for its run, an approved text not yet sent, one being sent, and a payment
    // waiting for the buyer's tap on its link.
    await h.text(buyer.phone, "are you there?");
    const conversationId = await buyer.scope.run((tx) =>
      ensureCustomerConversation(tx, buyer.customerId),
    );
    const { approved, sending, link } = await systemRun(h.ambaron.db, async (tx) => {
      const row = (key: string, status: "approved" | "sending" | "awaiting_approval") =>
        tx
          .insert(actions)
          .values({
            customerId: buyer.customerId,
            kind: status === "awaiting_approval" ? "payment.make" : "message.send",
            idempotencyKey: key,
            payload: { conversationId, body: "A text." },
            status,
            policyReason: "for a test",
          })
          .returning({ id: actions.id });
      const [a] = await row(`door-approved-${randomUUID()}`, "approved");
      const [s] = await row(`door-sending-${randomUUID()}`, "sending");
      const [w] = await row(`door-waiting-${randomUUID()}`, "awaiting_approval");
      const [l] = await tx
        .insert(approvals)
        .values({
          customerId: buyer.customerId,
          actionId: w?.id ?? "",
          tokenHash: "a".repeat(64),
          actionDigest: "b".repeat(64),
          summary: { title: "Pay", lines: [] },
          expiresAt: new Date(h.clock.now().getTime() + 600_000),
        })
        .returning({ id: approvals.id });
      return { approved: a?.id ?? "", sending: s?.id ?? "", link: l?.id ?? "" };
    });

    const deletionId = await closed(h, buyer);

    const [row] = await deletionRows(h);
    expect(row).toMatchObject({
      id: deletionId,
      customerId: buyer.customerId,
      step: "provider",
      requestedAt: h.clock.now(),
      phoneHash: h.ambaron.vault.keyedHash(DELETED_NUMBER_PURPOSE, buyer.phone),
      doneAt: null,
      stuckAt: null,
    });
    expect(row?.phoneHash).not.toContain(buyer.phone.slice(1));
    const state = await systemRun(h.ambaron.db, async (tx) => ({
      buyer: (
        await tx
          .select({ closingAt: customers.closingAt })
          .from(customers)
          .where(eq(customers.id, buyer.customerId))
      )[0],
      links: await tx
        .select()
        .from(signinLinks)
        .where(eq(signinLinks.customerId, buyer.customerId)),
      sessions: await tx
        .select({ endedAt: webSessions.endedAt })
        .from(webSessions)
        .where(eq(webSessions.customerId, buyer.customerId)),
      waiting: await tx
        .select({ status: events.status, error: events.error })
        .from(events)
        .where(and(eq(events.customerId, buyer.customerId), eq(events.type, "message.received"))),
      actions: await tx
        .select({ id: actions.id, status: actions.status, error: actions.error })
        .from(actions)
        .where(eq(actions.customerId, buyer.customerId)),
      link: (
        await tx
          .select({ expiresAt: approvals.expiresAt })
          .from(approvals)
          .where(eq(approvals.id, link))
      )[0],
    }));
    expect(state.buyer?.closingAt).toEqual(h.clock.now());
    expect(state.links).toEqual([]);
    expect(state.sessions).toEqual([{ endedAt: h.clock.now() }]);
    expect(await h.ambaron.account.session(secret)).toBeUndefined();
    // The first text ran before the door; the one that waited is ended unrun.
    expect(state.waiting).toContainEqual({ status: "dropped", error: CLOSING_NOT_RUN });
    expect(
      state.waiting.filter((event) => event.status !== "done" && event.status !== "dropped"),
    ).toEqual([]);
    expect(state.actions.find((action) => action.id === approved)).toMatchObject({
      status: "failed",
      error: CLOSING_NOT_SENT,
    });
    expect(state.actions.find((action) => action.id === sending)?.status).toBe("sending");
    expect(state.link?.expiresAt).toEqual(h.clock.now());
  });

  it("is closed once: a second call carries the same deletion on and starts none", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const first = await closed(h, buyer);
    h.clock.advanceMinutes(5);
    expect(await h.ambaron.deletions.deleteBuyer(buyer.customerId)).toEqual({
      status: "started",
      deletionId: first,
      waitingOn: "provider",
    });
    expect((await deletionRows(h)).map((row) => row.id)).toEqual([first]);
    expect((await deletionRows(h))[0]?.requestedAt).toEqual(
      new Date(h.clock.now().getTime() - 5 * 60_000),
    );
  });

  it("answers not_found for an id that is nobody's or not an id, and changes nothing", async () => {
    const h = deletionApp(database);
    expect(await h.ambaron.deletions.deleteBuyer(randomUUID())).toEqual({ status: "not_found" });
    expect(await h.ambaron.deletions.deleteBuyer("not-an-id")).toEqual({ status: "not_found" });
    expect(await h.ambaron.deletions.check(randomUUID())).toEqual({
      allowed: false,
      reason: "not_found",
    });
    expect(await deletionRows(h)).toEqual([]);
  });

  it("is checked before the button with the buyer's plan, and a closing buyer is no longer found", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    expect(await h.ambaron.deletions.check(buyer.customerId)).toEqual({
      allowed: true,
      plan: "free",
    });
    await closed(h, buyer);
    expect(await h.ambaron.deletions.check(buyer.customerId)).toEqual({
      allowed: false,
      reason: "not_found",
    });
  });
});

describe("what deleteBuyer throws", () => {
  it("throws for a failure at the door, with nothing changed, so the page says try again", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const broken = deletionsOf(h, {
      vault: {
        keyedHash: () => {
          throw new Error("the vault failed");
        },
      } as unknown as Vault,
    });
    await expect(broken.deleteBuyer(buyer.customerId)).rejects.toThrow("the vault failed");
    expect((await customerRow(h, buyer.customerId))?.closingAt).toBeNull();
    expect(await deletionRows(h)).toEqual([]);
    expect(await h.ambaron.deletions.check(buyer.customerId)).toMatchObject({ allowed: true });
  });

  it("never throws once the door has committed: a later step's failure is logged as its class and answered as started", async () => {
    const lines: string[] = [];
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const failing = deletionsOf(h, {
      log: (line) => lines.push(line),
      afterStep: (step) => {
        if (step === "provider") {
          throw new TypeError("a later step failed with the buyer's number +15550000000");
        }
      },
    });
    const answer = await failing.deleteBuyer(buyer.customerId);
    expect(answer).toMatchObject({ status: "started", waitingOn: "last_text" });
    if (answer.status !== "started") {
      throw new Error("expected the deletion to be started");
    }
    expect(lines).toEqual([carryFailedLine(answer.deletionId, new TypeError("x"))]);
    expect(lines[0]).toContain("(TypeError)");
    expect(lines.join("\n")).not.toContain("+1555");
    expect((await h.ambaron.deletions.continueAll()).finished).toBe(1);
  });
});

describe("after the door has closed", () => {
  it("(a) stores nothing for them: their text is turned away and claims no sign-up code, and any other event leaves no row", async () => {
    const h = deletionApp(database, { signUpRequired: true });
    const first = await h.ambaron.account.signUp("pat@example.org", undefined);
    if (!first.ok) {
      throw new Error("the sign-up was refused");
    }
    const phone = "+15550001111";
    await h.text(phone, first.code);
    await h.ambaron.inlineQueue?.drain();
    const scope = await h.scopeFor(phone);
    const buyer: Buyer = { phone, customerId: scope.customerId, scope };
    await closed(h, buyer);
    const before = await allEvents(h);
    const messagesBefore = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: messages.id }).from(messages),
    );

    // A new sign-up's code, texted from their number: turned away, and the code is not used.
    const second = await h.ambaron.account.signUp("sam@example.org", undefined);
    if (!second.ok) {
      throw new Error("the sign-up was refused");
    }
    expect(await h.text(phone, `hi ${second.code}`)).toEqual({
      status: "turned_away",
      answered: "sent",
    });
    expect(h.messaging.bodies(phone).at(-1)).toBe(TURNED_AWAY_TEXT);
    const unused = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ usedAt: signups.usedAt })
        .from(signups)
        .where(eq(signups.email, "sam@example.org")),
    );
    expect(unused).toEqual([{ usedAt: null }]);

    for (const event of naming(buyer.customerId)) {
      expect(await h.ambaron.router.ingest(event), event.type).toEqual({
        status: "dropped",
        reason: NO_CUSTOMER_REASON,
      });
    }
    expect(await allEvents(h)).toEqual(before);
    expect(
      await systemRun(h.ambaron.db, (tx) => tx.select({ id: messages.id }).from(messages)),
    ).toEqual(messagesBefore);
  });

  it("(b) starts no run of theirs: a text that waited for its run is never run", async () => {
    const h = deletionApp(database, { queueMode: "manual" });
    const buyer = await textedBuyer(h);
    await h.text(buyer.phone, "one more thing");
    const asked = h.model.requests.length;
    await closed(h, buyer);
    await h.ambaron.inlineQueue?.drain();
    expect(await h.ambaron.runner.processWaiting(buyer.customerId)).toEqual({ ran: 0 });
    expect(await h.ambaron.router.requeueStale(0)).toBe(0);
    expect(await h.ambaron.router.waitingCustomers(0)).toEqual([]);
    expect(h.model.requests.length).toBe(asked);
  });

  it("(b) a run in flight when the door closes writes nothing more and sends no apology", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inside: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      inside = resolve;
    });
    const h = deletionApp(database, {
      queueMode: "manual",
      script: async (request) => {
        if (lastSaid(request)?.role === "tool") {
          return { toolCalls: [] };
        }
        inside();
        await held;
        return {
          toolCalls: [
            {
              id: "reply_1",
              name: "reply_to_customer",
              arguments: JSON.stringify({ text: "Here is what I found.", finished: true }),
            },
          ],
        };
      },
    });
    const phone = "+15550002222";
    await h.text(phone, "hello");
    const running = h.ambaron.inlineQueue?.drain();
    await reached;
    const scope = await h.scopeFor(phone);
    const buyer: Buyer = { phone, customerId: scope.customerId, scope };
    const count = () =>
      systemRun(h.ambaron.db, async (tx) => ({
        actions: (
          await tx
            .select({ id: actions.id })
            .from(actions)
            .where(eq(actions.customerId, scope.customerId))
        ).length,
        messages: (
          await tx
            .select({ id: messages.id })
            .from(messages)
            .where(eq(messages.customerId, scope.customerId))
        ).length,
      }));
    await closed(h, buyer);
    const atDoor = await count();
    release();
    await running;
    expect(await count()).toEqual(atDoor);
    expect(h.messaging.bodies(phone)).toEqual([]);
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ status: events.status, error: events.error })
        .from(events)
        .where(eq(events.customerId, scope.customerId)),
    );
    expect(event).toEqual({ status: "dropped", error: CLOSING_NOT_RUN });
  });

  it("(c) the scheduled check and the timer pass skip them: no provider call, no new timer, no unasked text", async () => {
    const h = deletionApp(database);
    const [buyer, neighbour] = [await textedBuyer(h), await textedBuyer(h)];
    const due = new Date(h.clock.now().getTime() - 60_000);
    await runningSearch(h, buyer.scope, { postalCode: "33101", nextCheckAt: due });
    await runningSearch(h, neighbour.scope, { postalCode: "33139", nextCheckAt: due });
    const timer = await addTimer(h.ambaron.db, buyer.scope, { dueAt: due });
    await closed(h, buyer);

    const listings = fakeListings(h);
    const asked = listings.queries.length;
    await checkFor(h).run();
    const zips = listings.queries.slice(asked).map((entry) => entry.query.postalCode);
    // The neighbour's search was checked; the closing buyer's was not.
    expect(zips).toContain("33139");
    expect(zips).not.toContain("33101");

    h.clock.advanceMinutes(30 * 24 * 60);
    await h.ambaron.timerSweep.run();
    const own = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(timers).where(eq(timers.customerId, buyer.customerId)),
    );
    expect(own.map((row) => [row.id, row.raisedAt])).toEqual([[timer, null]]);
    expect(h.messaging.bodies(buyer.phone).length).toBe(1);
  });

  it("(d) the outbox sends nothing of theirs: an approved text is ended unsent wherever it is sent from", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    await closed(h, buyer);
    const conversationId = await buyer.scope.run((tx) =>
      ensureCustomerConversation(tx, buyer.customerId),
    );
    const record = (key: string) =>
      systemRun(h.ambaron.db, async (tx) => {
        const { action } = await h.ambaron.outbox.record(tx, {
          customerId: buyer.customerId,
          kind: "message.send",
          idempotencyKey: key,
          payload: { conversationId, body: "A late text.", notice: true },
          status: "approved",
          grant: allowMessageToCustomer("for a test"),
        });
        return action.id;
      });
    const sent = h.messaging.sent.length;
    const direct = await record(`late-${randomUUID()}`);
    expect(await h.ambaron.outbox.dispatch(buyer.scope, direct)).toEqual({
      status: "failed",
      error: CLOSING_NOT_SENT,
    });
    const swept = await record(`late-${randomUUID()}`);
    h.clock.advanceMinutes(5);
    await h.ambaron.outbox.sweepApproved();
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ status: actions.status, error: actions.error })
        .from(actions)
        .where(eq(actions.id, swept)),
    );
    expect(row).toEqual({ status: "failed", error: CLOSING_NOT_SENT });
    expect(h.messaging.sent.length).toBe(sent);
  });

  it("(d) sends a closing buyer's text only by its deletion's key: with no key found, nothing goes", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    // Closing, with no deletion stored: no key can be found.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ closingAt: h.clock.now() })
        .where(eq(customers.id, buyer.customerId)),
    );
    const conversationId = await buyer.scope.run((tx) =>
      ensureCustomerConversation(tx, buyer.customerId),
    );
    const id = await systemRun(h.ambaron.db, async (tx) => {
      const { action } = await h.ambaron.outbox.record(tx, {
        customerId: buyer.customerId,
        kind: "message.send",
        idempotencyKey: `no-key-${randomUUID()}`,
        payload: { conversationId, body: "A text.", notice: true },
        status: "approved",
        grant: allowMessageToCustomer("for a test"),
      });
      return action.id;
    });
    const sent = h.messaging.sent.length;
    expect(await h.ambaron.outbox.dispatch(buyer.scope, id)).toEqual({
      status: "failed",
      error: CLOSING_NOT_SENT,
    });
    expect(h.messaging.sent.length).toBe(sent);
  });

  it("makes no owner read when it sends an ordinary buyer's text", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const conversationId = await buyer.scope.run((tx) =>
      ensureCustomerConversation(tx, buyer.customerId),
    );
    const id = await systemRun(h.ambaron.db, async (tx) => {
      const { action } = await h.ambaron.outbox.record(tx, {
        customerId: buyer.customerId,
        kind: "message.send",
        idempotencyKey: `ordinary-${randomUUID()}`,
        payload: { conversationId, body: "An ordinary text.", notice: true },
        status: "approved",
        grant: allowMessageToCustomer("for a test"),
      });
      return action.id;
    });
    // Every transaction opened from here, and whether it ran in the buyer's scope.
    const db = h.ambaron.db as unknown as {
      transaction: (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => Promise<unknown>;
    };
    const open = db.transaction.bind(db);
    let owner = 0;
    let scoped = 0;
    db.transaction = (fn, ...rest) =>
      open(
        async (tx) => {
          const runner = tx as { execute: (query: unknown) => Promise<unknown> };
          const execute = runner.execute.bind(runner);
          let asBuyer = false;
          runner.execute = (query: unknown) => {
            if (JSON.stringify(query).includes("set local role")) {
              asBuyer = true;
            }
            return execute(query);
          };
          try {
            return await fn(tx);
          } finally {
            if (asBuyer) {
              scoped += 1;
            } else {
              owner += 1;
            }
          }
        },
        ...rest,
      );
    try {
      expect(await h.ambaron.outbox.dispatch(buyer.scope, id)).toMatchObject({ status: "sent" });
    } finally {
      db.transaction = open;
    }
    expect(scoped).toBeGreaterThan(0);
    expect(owner).toBe(0);
  });

  it("(e) their session cookie opens nothing, and a sign-in link asked for their number sends nothing", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const secret = await signIn(h, buyer.phone);
    expect(await h.ambaron.account.session(secret)).toMatchObject({
      customerId: buyer.customerId,
    });
    await closed(h, buyer);
    expect(await h.ambaron.account.session(secret)).toBeUndefined();
    const texts = h.messaging.sent.length;
    h.ambaron.account.requestLink(buyer.phone);
    await h.ambaron.account.settled();
    expect(h.messaging.sent.length).toBe(texts);
    const links = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(signinLinks).where(eq(signinLinks.customerId, buyer.customerId)),
    );
    expect(links).toEqual([]);
    // Answered as for a number that is nobody's: the same, with nothing stored for either.
    h.ambaron.account.requestLink("+15559998888");
    await h.ambaron.account.settled();
    expect(h.messaging.sent.length).toBe(texts);
  });

  it("(e) their Google link signs nobody in, its session opens nothing, and the chat makes them no link to the account page", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const session = await h.ambaron.account.session(await signIn(h, buyer.phone));
    if (!session) {
      throw new Error("the texted link opened no session");
    }
    // A Google account connected and allowed from that session, as the account page does it.
    const proof = { sub: "google-sub-closing", email: "pat@example.org", authoritative: true };
    expect(
      await h.ambaron.account.googleAsk(
        { customerId: buyer.customerId, sessionId: session.id },
        proof,
      ),
    ).toBe("asked");
    const [link] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: googleLinks.id })
        .from(googleLinks)
        .where(eq(googleLinks.customerId, buyer.customerId)),
    );
    expect(
      await h.ambaron.account.googleAllow({
        customerId: buyer.customerId,
        sessionId: session.id,
        linkId: link?.id ?? "",
      }),
    ).toBe(true);
    const before = await h.ambaron.account.googleSignIn(proof);
    if (before.kind !== "session") {
      throw new Error(`expected the allowed link to sign in, got ${before.kind}`);
    }
    expect(await h.ambaron.account.session(before.secret)).toMatchObject({
      customerId: buyer.customerId,
      byTextedLink: false,
    });
    const conversationId = await (await h.scopeFor(buyer.phone)).run((tx) =>
      ensureCustomerConversation(tx, buyer.customerId),
    );

    await closed(h, buyer);
    // The session Google started opens nothing, and the link signs nobody in, as a link on no
    // account. The link itself stays until the rows.
    expect(await h.ambaron.account.session(before.secret)).toBeUndefined();
    expect(await h.ambaron.account.googleSignIn(proof)).toEqual({ kind: "unknown" });
    const open = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: webSessions.id })
        .from(webSessions)
        .where(and(eq(webSessions.customerId, buyer.customerId), isNull(webSessions.endedAt))),
    );
    expect(open).toEqual([]);
    // The chat's way to the account page makes no link and records no text.
    expect(
      await h.ambaron.account.accountLink({
        customerId: buyer.customerId,
        conversationId,
        key: `closing-account-link-${randomUUID()}`,
      }),
    ).toEqual({ kind: "limit" });
    const links = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(signinLinks).where(eq(signinLinks.customerId, buyer.customerId)),
    );
    expect(links).toEqual([]);
  });

  it("(f) the plan's and the pass's passes ask the provider nothing, and a payment delivery changes and stores nothing", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const cus = await holdAtProvider(h, buyer);
    payments(h).failing = false;
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(billingAccounts)
        .set({ reconcileDueAt: new Date(h.clock.now().getTime() - 60_000) })
        .where(eq(billingAccounts.customerId, buyer.customerId)),
    );
    payments(h).failing = true;
    await h.ambaron.deletions.deleteBuyer(buyer.customerId);
    payments(h).failing = false;
    const fake = payments(h);
    const [presentBefore, passBefore] = [fake.presentAsked.length, fake.passAsked.length];
    await h.ambaron.billing.reconcile();
    await h.ambaron.passes.reconcile();
    expect(fake.presentAsked.slice(presentBefore)).not.toContain(cus);
    expect(fake.passAsked.length).toBe(passBefore);

    const [account] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(billingAccounts).where(eq(billingAccounts.customerId, buyer.customerId)),
    );
    const before = await allEvents(h);
    const delivery = {
      id: `evt_${randomUUID().replaceAll("-", "")}`,
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_door1234567890",
          status: "active",
          customer: cus,
          metadata: { [CUSTOMER_METADATA_KEY]: buyer.customerId },
        },
      },
    };
    const signed = fake.signedDelivery(delivery, h.clock.now());
    const response = await h.ambaron.http.request("/webhooks/stripe", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": signed.signature },
      body: signed.body,
    });
    expect(await response.json()).toEqual({ status: "ignored" });
    expect(await allEvents(h)).toEqual(before);
    const [after] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(billingAccounts).where(eq(billingAccounts.customerId, buyer.customerId)),
    );
    expect(after).toEqual(account);
  });
});
