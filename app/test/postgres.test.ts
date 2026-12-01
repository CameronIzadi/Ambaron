import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { call } from "../src/agent/models/scripted.js";
import { answerEndQuestion } from "../src/billing/pass-store.js";
import { idempotencyKey } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation, lockArrival, lockCustomer } from "../src/db/queries.js";
import {
  actions,
  customerIdentities,
  customers,
  events,
  messages,
  observations,
  runs,
} from "../src/db/schema.js";
import { ClaimLost, systemRun } from "../src/db/scope.js";
import { recordDealerEmail } from "../src/dealers/outgoing.js";
import { QuoteStore } from "../src/dealers/quote-store.js";
import { openThread } from "../src/dealers/threads.js";
import { byBuyerText, freshDatabase, harness, newPhone, replyOnce } from "./helpers.js";
import { bought, fake, passRow, passThread } from "./pass-helpers.js";
import { NOW, newBuyer, PRINTED, PRINTED_TOTAL, takeOver } from "./quote-fixtures.js";

// What only a real Postgres server can show: several connections at the same moment.
// PGlite has one connection, so there every transaction already waits for the one before.
// Skipped unless TEST_DATABASE_URL names a server (see freshDatabase in helpers.ts).
const onServer = Boolean(process.env.TEST_DATABASE_URL);

let database: Database;
beforeAll(async () => {
  if (onServer) {
    database = await freshDatabase();
  }
});
afterAll(async () => {
  await database?.close();
});

/** A promise and the function that settles it, so a test can hold a transaction open. */
function gate(): { opened: Promise<void>; open(): void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** Rows of a raw query. The postgres driver hands back the rows themselves. */
async function rows<T>(query: ReturnType<typeof sql>): Promise<T[]> {
  return (await database.db.execute(query)) as unknown as T[];
}

/** How many sessions in this database are waiting for an advisory lock right now. */
async function waitingForLock(): Promise<number> {
  const [row] = await rows<{ waiting: number }>(sql`
    select count(*)::int as waiting from pg_locks
    where locktype = 'advisory' and not granted
      and database = (select oid from pg_database where datname = current_database())`);
  return row?.waiting ?? 0;
}

/** How many sessions in this database are waiting for a row's lock right now. */
async function waitingForRow(): Promise<number> {
  const [row] = await rows<{ waiting: number }>(sql`
    select count(*)::int as waiting from pg_locks
    where locktype in ('transactionid', 'tuple') and not granted
      and pid in (select pid from pg_stat_activity where datname = current_database())`);
  return row?.waiting ?? 0;
}

async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting until ${what}`);
}

describe.skipIf(!onServer)("on a real Postgres server", () => {
  it("applies the migrations a second time as a no-op, without printing anything", async () => {
    const applied = () =>
      rows<{ count: number }>(sql`select count(*)::int as count from drizzle.__drizzle_migrations`);
    const before = await applied();
    const printed = [vi.spyOn(console, "log"), vi.spyOn(console, "warn")];
    try {
      await database.migrate();
      for (const spy of printed) {
        expect(spy.mock.calls).toEqual([]);
      }
    } finally {
      for (const spy of printed) {
        spy.mockRestore();
      }
    }
    expect(await applied()).toEqual(before);
    expect(before[0]?.count).toBeGreaterThanOrEqual(2);
  });

  it("makes two simultaneous transactions for one customer take turns", async () => {
    const h = harness(database, { script: replyOnce("Hi.") });
    const phone = newPhone();
    await h.text(phone, "hello");
    const scope = await h.scopeFor(phone);

    const order: string[] = [];
    const firstHolds = gate();
    const letFirstFinish = gate();
    const first = scope.run(async (tx) => {
      await lockCustomer(tx, scope.customerId);
      order.push("first has the lock");
      firstHolds.open();
      await letFirstFinish.opened;
      order.push("first commits");
    });
    await firstHolds.opened;
    const second = scope.run(async (tx) => {
      await lockCustomer(tx, scope.customerId);
      order.push("second has the lock");
    });
    // The server itself says the second transaction is waiting, so this is not a guess
    // from timing.
    await until(async () => (await waitingForLock()) === 1, "the second transaction waits");
    expect(order).toEqual(["first has the lock"]);
    letFirstFinish.open();
    await Promise.all([first, second]);
    expect(order).toEqual(["first has the lock", "first commits", "second has the lock"]);
    expect(await waitingForLock()).toBe(0);
  });

  it("stores no written quote for a run replaced while its write waited for the buyer's lock", async () => {
    const buyer = await newBuyer(database);
    const store = new QuoteStore({
      db: database.db,
      clock: { now: () => NOW },
      toleranceCents: 500,
    });
    const draft = (attempt: number) => ({
      customerId: buyer.scope.customerId,
      claim: { ...buyer.claim, attempt },
      emailId: buyer.emailId,
      attachmentNumber: null,
      vinHint: null,
      statedTotalCents: PRINTED_TOTAL,
      lines: PRINTED,
    });
    // Another transaction holds the buyer's lock, as a second run's write would.
    const holds = gate();
    const letGo = gate();
    const holder = systemRun(database.db, async (tx) => {
      await lockCustomer(tx, buyer.scope.customerId);
      holds.open();
      await letGo.opened;
    });
    await holds.opened;
    const waiting = store.record(draft(1));
    await until(async () => (await waitingForLock()) === 1, "the quote's write waits for the lock");
    // While it waits, the event is taken over by a second run.
    await takeOver(database, buyer.eventId);
    letGo.open();
    await holder;
    await expect(waiting).rejects.toBeInstanceOf(ClaimLost);
    const none = await rows<{ count: number }>(
      sql`select count(*)::int as count from dealer_quotes where customer_id = ${buyer.scope.customerId}`,
    );
    expect(none[0]?.count).toBe(0);
    // The run that holds the claim now stores the first reading.
    expect((await store.record(draft(2))).status).toBe("recorded");
  });

  it("does not make transactions for different customers wait for each other", async () => {
    const h = harness(database, { script: replyOnce("Hi.") });
    const [phoneA, phoneB] = [newPhone(), newPhone()];
    await h.text(phoneA, "hello");
    await h.text(phoneB, "hello");
    const [a, b] = [await h.scopeFor(phoneA), await h.scopeFor(phoneB)];

    const aHolds = gate();
    const letAFinish = gate();
    const first = a.run(async (tx) => {
      await lockCustomer(tx, a.customerId);
      aHolds.open();
      await letAFinish.opened;
    });
    await aHolds.opened;
    // Customer B's whole transaction finishes while A still holds A's lock.
    await b.run((tx) => lockCustomer(tx, b.customerId));
    expect(await waitingForLock()).toBe(0);
    letAFinish.open();
    await first;
  });

  it("lets exactly one of several simultaneous workers run an event", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("Got it.") });
    const result = await h.text(newPhone(), "hello");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () => h.ambaron.runner.processEvent(result.eventId)),
    );
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      "done",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
    ]);
    expect(h.messaging.sent).toHaveLength(1);
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.id, result.eventId)),
    );
    expect(event?.status).toBe("done");
    expect(event?.attempts).toBe(1);
    const started = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: runs.id }).from(runs).where(eq(runs.eventId, result.eventId)),
    );
    expect(started).toHaveLength(1);
  });

  it("stores one event when a provider delivers the same text twice at once", async () => {
    const h = harness(database, { script: replyOnce("Got it.") });
    const phone = newPhone();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => h.text(phone, "hello", { externalId: "delivered-twice" })),
    );
    expect(results.map((result) => result.status).sort()).toEqual([
      "accepted",
      "duplicate",
      "duplicate",
      "duplicate",
    ]);
    expect(h.messaging.sent).toHaveLength(1);
  });

  it("makes one customer when a new number's first two texts arrive together", async () => {
    const h = harness(database, { script: replyOnce("Got it.") });
    const phone = newPhone();
    const results = await Promise.all([h.text(phone, "first"), h.text(phone, "second")]);
    expect(results.map((result) => result.status)).toEqual(["accepted", "accepted"]);
    const owners = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ customerId: customerIdentities.customerId })
        .from(customerIdentities)
        .where(eq(customerIdentities.value, phone)),
    );
    expect(owners).toHaveLength(1);
    const scope = await h.scopeFor(phone);
    const kept = await scope.run((tx) =>
      tx.select({ body: messages.body }).from(messages).where(eq(messages.direction, "in")),
    );
    expect(kept.map((row) => row.body).sort()).toEqual(["first", "second"]);
  });

  it("gives a buyer's second event its number only after the first has committed", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("Got it.") });
    const phone = newPhone();
    const made = await h.text(phone, "hello");
    if (made.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    await h.ambaron.inlineQueue?.drain();
    const customerId = made.customerId;
    // Sequences are not transactional, so this moves the moment an insert takes a number.
    const lastNumber = async () => {
      const [row] = await rows<{ last: string }>(
        sql`select last_value::text as last from events_arrival_seq`,
      );
      return Number(row?.last);
    };

    // The router reads the buyer's row for key share straight after it takes the arrival lock
    // and before it stores the event (docs/deletion.md, rule 4), which FOR UPDATE refuses. So
    // the first ingest stops there holding its arrival lock, with no number and nothing
    // committed.
    const rowHeld = gate();
    const letGo = gate();
    const holder = systemRun(h.ambaron.db, async (tx) => {
      await tx.execute(sql`select id from customers where id = ${customerId} for update`);
      rowHeld.open();
      await letGo.opened;
    });
    let first: ReturnType<typeof h.text> | undefined;
    let second: ReturnType<typeof h.text> | undefined;
    try {
      await rowHeld.opened;
      const before = await lastNumber();
      first = h.text(phone, "first");
      await until(async () => (await waitingForRow()) === 1, "the first event waits at the row");
      second = h.text(phone, "second");
      // Without the arrival lock this times out: the second ingest never waits for an advisory
      // lock, and stops at the buyer's row beside the first, to be let through in any order.
      await until(async () => (await waitingForLock()) === 1, "the second event waits");
      expect(await waitingForRow()).toBe(1);
      // Neither has a number while the first has not committed.
      expect(await lastNumber()).toBe(before);
    } finally {
      letGo.open();
      await holder;
      // Whatever failed above, neither delivery is left running into the next test.
      await Promise.allSettled([first, second]);
    }
    const [a, b] = await Promise.all([first, second]);
    if (a?.status !== "accepted" || b?.status !== "accepted") {
      throw new Error("expected both texts to be accepted");
    }
    const [one, two] = await Promise.all(
      [a.eventId, b.eventId].map(async (eventId) => {
        const [row] = await systemRun(h.ambaron.db, (tx) =>
          tx.select({ arrival: events.arrival }).from(events).where(eq(events.id, eventId)),
        );
        return row?.arrival ?? Number.NaN;
      }),
    );
    expect(one).toBeLessThan(two ?? Number.NaN);

    await h.ambaron.inlineQueue?.drain();
    const scope = await h.scopeFor(phone);
    const kept = await scope.run((tx) =>
      tx
        .select({ body: messages.body })
        .from(messages)
        .where(eq(messages.direction, "in"))
        .orderBy(asc(messages.seq)),
    );
    expect(kept.map((row) => row.body)).toEqual(["hello", "first", "second"]);
  });

  it("holds an event that names its buyer to the same lock, however the id is spelled", async () => {
    // Events our own code raises carry the buyer's id, and the database reads an id in
    // capitals as the same buyer. A key spelled another way would be another lock.
    const h = harness(database, { queueMode: "manual", script: replyOnce("Got it.") });
    const made = await h.text(newPhone(), "hello");
    if (made.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    const lockHeld = gate();
    const letGo = gate();
    const holder = systemRun(h.ambaron.db, async (tx) => {
      await lockArrival(tx, made.customerId);
      lockHeld.open();
      await letGo.opened;
    });
    let report: ReturnType<typeof h.ambaron.router.ingest> | undefined;
    try {
      await lockHeld.opened;
      report = h.ambaron.router.ingest({
        type: "outside.report",
        source: "test",
        externalId: "spelled-in-capitals",
        customerId: made.customerId.toUpperCase(),
        summary: "Your order has shipped.",
      });
      await until(async () => (await waitingForLock()) === 1, "the report waits for the lock");
    } finally {
      letGo.open();
      await holder;
      await Promise.allSettled([report]);
    }
    expect((await report)?.status).toBe("accepted");
  });

  it("holds a dealer's email to its thread's buyer's arrival lock", async () => {
    // A dealer's email names no buyer: the router finds the buyer from the thread its address
    // names, and must take that buyer's arrival lock before the insert, as for a text.
    const h = harness(database, { queueMode: "manual", script: replyOnce("Got it.") });
    const phone = newPhone();
    const made = await h.text(phone, "hello");
    if (made.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    const thread = await systemRun(h.ambaron.db, (tx) =>
      openThread(tx, {
        customerId: made.customerId,
        counterparty: "dealer",
        theirAddress: "sales@dealer.example",
        domain: "deals.example.com",
      }),
    );
    const lockHeld = gate();
    const letGo = gate();
    const holder = systemRun(h.ambaron.db, async (tx) => {
      await lockArrival(tx, made.customerId);
      lockHeld.open();
      await letGo.opened;
    });
    let email: ReturnType<typeof h.ambaron.router.ingest> | undefined;
    try {
      await lockHeld.opened;
      email = h.ambaron.router.ingest({
        type: "dealer.message",
        source: "stand-in",
        externalId: "waits-for-the-lock",
        to: thread.ourAddress,
        from: "sales@dealer.example",
        subject: "Re: the CR-V",
        text: "Out the door is $27,412.50.",
        attachments: [],
        verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "pass" },
      });
      await until(async () => (await waitingForLock()) === 1, "the email waits for the lock");
    } finally {
      letGo.open();
      await holder;
      await Promise.allSettled([email]);
    }
    expect((await email)?.status).toBe("accepted");
  });

  it("never lets a cancel and the claim of an email to a dealer interleave: whichever takes the buyer's lock first decides", async () => {
    // The cancel's YES decides under the buyer's lock whether outreach has begun, and ends the
    // pass; the outbox's claim of an email asks whether outreach is allowed under the same lock,
    // in the step that moves it to sending. Each is held at the lock behind a holder, the two
    // queued in a known order, and released together.
    const script = byBuyerText({
      "cancel my pass": (_request, outputs) =>
        outputs.length === 0 ? [call("end_buying_pass", { reason: "cancel" })] : undefined,
    });
    for (const first of ["cancel", "claim", "sending"] as const) {
      const h = harness(database, {
        script,
        settings: { DEALER_EMAIL: "stand-in", DEALER_EMAIL_DOMAIN: "deals.ambaron.test" },
      });
      const who = await bought(h);
      // The email as its real writer records it, in a thread of this pass's (Sol's finding 3).
      const threadId = await passThread(h, who);
      const recorded = await who.scope.run((tx) =>
        recordDealerEmail(
          tx,
          {
            outbox: h.ambaron.outbox,
            channelOn: true,
            outreach: h.ambaron.dealerOutreach,
            emailsPerDay: h.ambaron.config.DEALER_EMAILS_PER_THREAD_PER_DAY,
          },
          {
            customerId: who.customerId,
            idempotencyKey: idempotencyKey("pass-cancel-order", `${first}-${who.customerId}`),
            threadId,
            subject: "Out-the-door price request",
            text: "Hello,\n\nCould you send an itemized out-the-door price?\n",
          },
        ),
      );
      if (recorded.status !== "recorded") {
        throw new Error("the email was not recorded");
      }
      const actionId = recorded.action.id;
      await h.text(who.phone, "cancel my pass");
      const conversationId = await who.scope.run((tx) =>
        ensureCustomerConversation(tx, who.customerId),
      );
      // The YES as the router stores it, received a minute after the question went out.
      h.clock.advanceMinutes(1);
      const [yes] = await systemRun(h.ambaron.db, (tx) =>
        tx
          .insert(events)
          .values({
            customerId: who.customerId,
            type: "message.received",
            source: "test",
            dedupeKey: `yes-${first}-${who.customerId}`,
            trust: "customer",
            payload: {},
            receivedAt: h.clock.now(),
          })
          .returning({ id: events.id }),
      );
      const cancel = () =>
        answerEndQuestion(h.ambaron.db, h.ambaron.outbox, {
          customerId: who.customerId,
          eventId: yes?.id ?? "",
          message: { conversationId },
          yes: true,
          settings: h.ambaron.config,
          now: h.clock.now(),
        });
      const claim = () => h.ambaron.outbox.dispatch(who.scope, actionId);
      if (first === "sending") {
        // The email's transport held open: claimed and sending, it has not yet reached the
        // provider when the YES decides. Sending is the cutoff, so outreach has begun.
        const transport = gate();
        const inTransport = gate();
        const dealerEmail = h.ambaron.fakeDealerEmail;
        if (!dealerEmail) {
          throw new Error("the harness should have the stand-in dealer email");
        }
        const send = dealerEmail.send.bind(dealerEmail);
        const spy = vi.spyOn(dealerEmail, "send").mockImplementationOnce(async (...args) => {
          inTransport.open();
          await transport.opened;
          return send(...args);
        });
        const sending = claim();
        try {
          await inTransport.opened;
          const [during] = await systemRun(h.ambaron.db, (tx) =>
            tx.select({ status: actions.status }).from(actions).where(eq(actions.id, actionId)),
          );
          expect(during?.status).toBe("sending");
          await cancel();
        } finally {
          transport.open();
          await sending;
          spy.mockRestore();
        }
        await h.ambaron.passes.workOwed(who.customerId);
        const pass = await passRow(h, who.passId);
        expect(pass.endReason).toBe("cancelled");
        expect(pass.refundCase).toBeNull();
        expect(fake(h).refunds).toEqual([]);
        const [email] = await systemRun(h.ambaron.db, (tx) =>
          tx.select({ status: actions.status }).from(actions).where(eq(actions.id, actionId)),
        );
        expect(email?.status).toBe("sent");
        continue;
      }
      const held = gate();
      const letGo = gate();
      const holder = systemRun(h.ambaron.db, async (tx) => {
        await lockCustomer(tx, who.customerId);
        held.open();
        await letGo.opened;
      });
      let both: [Promise<unknown>, Promise<unknown>] | undefined;
      try {
        await held.opened;
        const one = first === "cancel" ? cancel() : claim();
        await until(async () => (await waitingForLock()) === 1, `the ${first} waits`);
        const two = first === "cancel" ? claim() : cancel();
        await until(async () => (await waitingForLock()) === 2, "both wait");
        both = [one, two];
      } finally {
        letGo.open();
        await holder;
      }
      await Promise.all(both ?? []);
      const [email] = await systemRun(h.ambaron.db, (tx) =>
        tx.select({ status: actions.status }).from(actions).where(eq(actions.id, actionId)),
      );
      const pass = await passRow(h, who.passId);
      // The YES driven through to the provider: the refund's one request, or none.
      await h.ambaron.passes.workOwed(who.customerId);
      if (first === "cancel") {
        // Cancelled first: nothing had begun, so it is refunded, and the email is not sent.
        expect(pass.endReason).toBe("refunded");
        expect(email?.status).toBe("failed");
        expect(fake(h).refunds).toEqual([
          expect.objectContaining({ providerPaymentId: who.paymentId, amountCents: 19_900 }),
        ]);
        expect(fake(h).passCalls.slice(-3)).toEqual(["present", "list", "refund"]);
      } else {
        // Claimed first: the email went, so outreach had begun and nothing is refunded.
        expect(email?.status).toBe("sent");
        expect(pass.endReason).toBe("cancelled");
        expect(pass.refundCase).toBeNull();
        expect(fake(h).refunds).toEqual([]);
      }
    }
  });

  it("never shows a later event of a buyer before an earlier one", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("Got it.") });
    const phone = newPhone();
    const made = await h.text(phone, "hello");
    if (made.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    const customerId = made.customerId;

    // A run reads the buyer's oldest unfinished event by arrival from what is committed. So
    // every number that becomes visible must be above every number already visible: a lower
    // one appearing later is an earlier event a run could have stepped over.
    // This looks as often as it can and can still miss a moment: the test above is the one
    // that fails for certain without the lock.
    const seen = new Set<number>();
    let highest = 0;
    const outOfOrder: { appeared: number; after: number }[] = [];
    let reads = 0;
    const look = async () => {
      const found = await systemRun(h.ambaron.db, (tx) =>
        tx
          .select({ arrival: events.arrival })
          .from(events)
          .where(eq(events.customerId, customerId))
          .orderBy(asc(events.arrival)),
      );
      reads += 1;
      for (const { arrival } of found) {
        if (seen.has(arrival)) {
          continue;
        }
        if (arrival < highest) {
          outOfOrder.push({ appeared: arrival, after: highest });
        }
        seen.add(arrival);
        highest = Math.max(highest, arrival);
      }
    };

    let settled = false;
    const poller = (async () => {
      while (!settled) {
        await look();
      }
    })();
    const count = 40;
    const results = await Promise.allSettled(
      Array.from({ length: count }, (_, index) =>
        h.text(phone, `text ${index}`, { externalId: `at-once-${index}` }),
      ),
    );
    settled = true;
    await poller;
    await look();

    expect(results.map((result) => result.status === "fulfilled" && result.value.status)).toEqual(
      Array.from({ length: count }, () => "accepted"),
    );
    expect(seen.size).toBe(count + 1);
    expect(reads).toBeGreaterThan(1);
    expect(outOfOrder).toEqual([]);
  });

  it("keeps the run role and the customer on one pooled connection, and leaves neither behind", async () => {
    // The driver keeps several connections. SET LOCAL must stay on the one connection its
    // transaction uses, and must be gone when that connection is handed to the next caller.
    const h = harness(database, { script: replyOnce("Hi.") });
    const phones = [newPhone(), newPhone(), newPhone()];
    for (const phone of phones) {
      await h.text(phone, "hello");
    }
    const scopes = await Promise.all(phones.map((phone) => h.scopeFor(phone)));
    for (const scope of scopes) {
      await scope.run((tx) =>
        tx
          .insert(observations)
          .values({ customerId: scope.customerId, source: "customer", content: scope.customerId }),
      );
    }
    const [owner] = await rows<{ name: string }>(sql`select current_user as name`);
    const asScope = (index: number) => {
      const scope = scopes[index % scopes.length];
      if (!scope) {
        throw new Error("no scope");
      }
      return scope.run(async (tx) => {
        const who = (await tx.execute(
          sql`select current_user as name, current_setting('app.customer_id', true) as customer`,
        )) as unknown as { name: string; customer: string }[];
        const seen = await tx.select({ name: observations.content }).from(observations);
        return { expected: scope.customerId, who: who[0], seen: seen.map((row) => row.name) };
      });
    };
    const asOwner = () =>
      systemRun(h.ambaron.db, async (tx) => {
        const who = (await tx.execute(
          sql`select current_user as name, current_setting('app.customer_id', true) as customer`,
        )) as unknown as { name: string; customer: string | null }[];
        const seen = await tx.select({ id: customers.id }).from(customers);
        return { who: who[0], seen: seen.length };
      });
    for (let round = 0; round < 3; round += 1) {
      const [scoped, owned] = await Promise.all([
        Promise.all(Array.from({ length: 30 }, (_, index) => asScope(index))),
        Promise.all(Array.from({ length: 30 }, asOwner)),
      ]);
      for (const result of scoped) {
        expect(result.who).toEqual({ name: "ambaron_app", customer: result.expected });
        expect(result.seen).toEqual([result.expected]);
      }
      for (const result of owned) {
        expect(result.who?.name).toBe(owner?.name);
        // A connection that has carried a scope reports '' here afterwards, never an id.
        expect(result.who?.customer ?? "").toBe("");
        expect(result.seen).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("lets the owner connection see every customer's rows, because row security is not forced", async () => {
    const h = harness(database, { script: replyOnce("Hi.") });
    await h.text(newPhone(), "hello");
    await h.text(newPhone(), "hello");
    const seen = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: customers.id }).from(customers),
    );
    expect(seen.length).toBeGreaterThanOrEqual(2);
    const forced = await rows<{ name: string }>(sql`
      select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and (c.relforcerowsecurity or not c.relrowsecurity)`);
    expect(forced).toEqual([]);
  });

  it("takes a Date written straight into a query, with no column to say what it is", async () => {
    // Drizzle writes a column's date as text itself and switches the driver's own writer
    // off, so a Date in a sql`` fragment reached the driver as an object and every such
    // query failed here while passing on PGlite: the day's count of unasked texts, the due
    // rows of the check and of the timer pass, the limit on sign-ups (src/db/client.ts).
    const at = new Date("2026-03-04T05:06:07.891Z");
    const [compared] = await rows<{ later: boolean; same: boolean }>(sql`
      select coalesce(e.claimed_at, e.received_at) >= ${new Date(0)} as later,
             ${at}::timestamptz = '2026-03-04 05:06:07.891+00'::timestamptz as same
        from (select null::timestamptz as claimed_at, now() as received_at) e`);
    expect(compared).toEqual({ later: true, same: true });
  });

  it("gets dates, JSON and message numbers back from the driver in the shapes the code expects", async () => {
    const h = harness(database, { script: replyOnce("Hi.") });
    const phone = newPhone();
    const result = await h.text(phone, "hello");
    if (result.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    const at = new Date("2026-03-04T05:06:07.891Z");
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(events).set({ claimedAt: at }).where(eq(events.id, result.eventId)),
    );
    const [event] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.id, result.eventId)),
    );
    expect(event?.claimedAt).toBeInstanceOf(Date);
    expect(event?.claimedAt?.toISOString()).toBe(at.toISOString());
    expect(event?.payload).toMatchObject({ type: "message.received", body: "hello" });
    const scope = await h.scopeFor(phone);
    const kept = await scope.run((tx) => tx.select().from(messages));
    expect(kept.length).toBeGreaterThan(0);
    for (const message of kept) {
      expect(typeof message.seq).toBe("number");
    }
  });
});
