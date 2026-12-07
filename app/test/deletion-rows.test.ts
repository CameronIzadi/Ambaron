// A buyer's whole deletion (docs/deletion.md, "The rows"): a buyer with every kind of row is gone,
// asked of the database's own catalogue and not of a list written by hand, and their neighbour is
// whole. Every number, address and provider id here is invented.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordPassAsk } from "../src/billing/pass-asks.js";
import { joinPassWaitlist } from "../src/billing/pass-waitlist.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { householdCars } from "../src/db/schema/vehicles.js";
import {
  actions,
  approvals,
  billingAccounts,
  customers,
  events,
  listingCalls,
  listings,
  observations,
  searches,
  signups,
  tasks,
  timers,
  turnedAway,
  webAccounts,
} from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { deletionApp, deletionRows, payments, rowsOf } from "./deletion-fixtures.js";
import { freshDatabase, type Harness, type TestDatabase } from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

async function ask<Row>(h: Harness, query: ReturnType<typeof sql>): Promise<Row[]> {
  return rowsOf<Row>(await systemRun(h.ambaron.db, (tx) => tx.execute(query)));
}

interface Made {
  phone: string;
  email: string;
  customerId: string;
  cus: string;
  accountId: string;
  /** Another person's Google account, whose question on a phone was asked of this buyer. */
  otherSub: string;
}

/** How many sessions name this Google account: such a session names no customer. */
async function googleSessions(h: Harness, accountId: string): Promise<number> {
  const [row] = await ask<{ n: number }>(
    h,
    sql`select count(*)::int as n from web_sessions where google_account_id = ${accountId}::uuid`,
  );
  return row?.n ?? 0;
}

/**
 * A buyer with every kind of row: an identity, a card with an email, a conversation with messages
 * both ways, events finished, waiting and dropped, runs with steps, observations, tasks, actions
 * sent, approved and failed, an approval, timers raised and not, two searches of which one replaced
 * the other, cars shown and considered, listings calls, a billing account with a subscription at
 * the stand-in, sign-in links and a session, a connected Google account with a session it started
 * (which names the account and no customer) and an unused code of its own, another person's Google
 * account whose question on a phone was asked of this buyer, a pass_asks row, two rows on the
 * Buying Pass's waitlist from the website, a turned_away row for the number and signups for the
 * email.
 */
async function everyKindOfRow(h: Harness, phone: string, email: string): Promise<Made> {
  const signUp = await h.ambaron.account.signUp(email, undefined);
  if (!signUp.ok) {
    throw new Error("the sign-up was refused");
  }
  const first = await h.text(phone, `hi ${signUp.code}`, { chatId: randomUUID() });
  expect(first.status, JSON.stringify(first)).toBe("accepted");
  await h.ambaron.inlineQueue?.drain();
  const scope = await h.scopeFor(phone);
  const customerId = scope.customerId;
  // A text that waits for its run.
  await h.text(phone, "and one more thing");
  // Signed in once, and a link asked for and not used.
  h.ambaron.account.requestLink(phone);
  await h.ambaron.account.settled();
  const token = /sign-in-link\/([A-Za-z0-9_-]{43})/.exec(
    h.messaging.bodies(phone).at(-1) ?? "",
  )?.[1];
  const secret = await h.ambaron.account.redeemLink(token ?? "");
  h.ambaron.account.requestLink(phone);
  await h.ambaron.account.settled();
  // A Google account connected from that session, and a session it started: that session names the
  // account and no customer (web_sessions.google_account_id), so it is found only through the
  // account, and the order of the two is tested.
  const session = await h.ambaron.account.session(secret);
  if (!session) {
    throw new Error("the texted link opened no session");
  }
  const proof = { sub: `google-${phone}`, email, authoritative: false };
  expect(
    await h.ambaron.account.googleConnect(
      { customerId: session.customerId, sessionId: session.id },
      proof,
    ),
  ).toBe("connected");
  const signedIn = await h.ambaron.account.googleSignIn(proof);
  expect(signedIn).toMatchObject({ kind: "session" });
  const [account] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ id: webAccounts.id })
      .from(webAccounts)
      .where(eq(webAccounts.customerId, session.customerId)),
  );
  // Another person's Google account, signed in with no phone yet, whose code this buyer's phone
  // texted: the question that names it was asked of this buyer (asked_customer_id). Written as the
  // owner, as the phone's step writes it (src/account/google-connect.ts). That account stays; only
  // the question goes.
  // Its id says nothing of this buyer: it stays after their deletion.
  const otherSub = `google-other-${randomUUID()}`;
  const other = await h.ambaron.account.googleSignIn({
    sub: otherSub,
    email: `other.${phone.slice(-4)}@example.net`,
    authoritative: false,
  });
  expect(other).toMatchObject({ kind: "session" });
  await systemRun(h.ambaron.db, (tx) =>
    tx
      .update(webAccounts)
      .set({
        askedCustomerId: session.customerId,
        askedUntil: new Date(h.clock.now().getTime() + 15 * 60_000),
        askedEventId: randomUUID(),
      })
      .where(eq(webAccounts.googleSub, otherSub)),
  );
  // An unused code of the buyer's own Google account, as "One step left" made one before the
  // account was connected: written as the owner, since the step makes none for a tied account.
  await systemRun(h.ambaron.db, (tx) =>
    tx.insert(signups).values({
      codeHash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
      email,
      accountId: account?.id ?? "",
      expiresAt: new Date(h.clock.now().getTime() + 15 * 60_000),
    }),
  );
  // A provider customer with a subscription at the stand-in, and Plus.
  const cus = await h.ambaron.billing.providerCustomerFor(customerId);
  const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
  const now = h.clock.now();
  await systemRun(h.ambaron.db, async (tx) => {
    await tx
      .update(billingAccounts)
      .set({ providerSubscriptionId: `sub_${randomUUID().slice(0, 12)}`, status: "active" })
      .where(eq(billingAccounts.customerId, customerId));
    await tx.update(customers).set({ plan: "owner_small" }).where(eq(customers.id, customerId));
    const action = (status: "approved" | "failed" | "awaiting_approval") =>
      tx
        .insert(actions)
        .values({
          customerId,
          kind: status === "awaiting_approval" ? "payment.make" : "message.send",
          idempotencyKey: `rows-${randomUUID()}`,
          payload: { conversationId, body: "A text." },
          status,
          policyReason: "for a test",
        })
        .returning({ id: actions.id });
    await action("approved");
    await action("failed");
    const [waiting] = await action("awaiting_approval");
    await tx.insert(approvals).values({
      customerId,
      actionId: waiting?.id ?? "",
      tokenHash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
      actionDigest: "d".repeat(64),
      summary: { title: "Pay", lines: [] },
      expiresAt: new Date(now.getTime() + 600_000),
    });
    await tx.insert(events).values({
      customerId,
      type: "outside.report",
      source: "test",
      dedupeKey: `rows-dropped-${randomUUID()}`,
      trust: "third_party",
      payload: { type: "outside.report", customerId, summary: "An update." },
      status: "dropped",
      error: "for a test",
    });
    // An event stored as dropped with no customer, naming the buyer, as the router once stored one.
    await tx.insert(events).values({
      type: "timer.fired",
      source: "schedule",
      dedupeKey: `rows-nobody-${randomUUID()}`,
      trust: "system",
      payload: { type: "timer.fired", customerId },
      status: "dropped",
      error: "no customer matched this event",
    });
    await tx.insert(observations).values({ customerId, source: "customer", content: "Has a dog." });
    await tx.insert(tasks).values({ customerId, title: "Look for a CR-V", source: "customer" });
    const [old] = await tx
      .insert(searches)
      .values({ customerId, status: "replaced", postalCode: "33101", endedAt: now })
      .returning({ id: searches.id });
    const [current] = await tx
      .insert(searches)
      .values({ customerId, status: "active", postalCode: "33101", replaces: old?.id })
      .returning({ id: searches.id });
    for (const status of ["shown", "considered"] as const) {
      await tx.insert(listings).values({
        customerId,
        searchId: current?.id ?? "",
        provider: "stand-in",
        providerRef: `car-${randomUUID()}`,
        vin: `VIN${randomUUID().replaceAll("-", "").slice(0, 14).toUpperCase()}`,
        year: 2023,
        make: "Honda",
        model: "CR-V",
        status,
        ...(status === "shown" ? { shownAt: now, shownSeq: 1, shownPrice: 27_000 } : {}),
        expiresAt: new Date(now.getTime() + 7 * 86_400_000),
      });
    }
    // A car the household keeps, by its VIN, and one typed in.
    await tx.insert(householdCars).values([
      {
        customerId,
        vin: "1HGCM82653A004353",
        modelYear: 2003,
        make: "HONDA",
        model: "Accord",
        entered: "vin",
        decodeCodes: "0",
        decodedAt: now,
      },
      { customerId, modelYear: 1972, make: "Ford", model: "Mustang", entered: "typed" },
    ]);
    await tx.insert(listingCalls).values([
      { customerId, searchId: current?.id, kind: "search", costMicros: 1_200 },
      { customerId, searchId: old?.id, kind: "price_stats", costMicros: 800 },
    ]);
    for (const raisedAt of [now, null]) {
      await tx.insert(timers).values({
        customerId,
        kind: "still_looking",
        dueAt: now,
        dedupeKey: `rows-timer-${randomUUID()}`,
        raisedAt,
      });
    }
    await tx.insert(turnedAway).values({
      phone,
      lastAnsweredAt: now,
      answerKey: randomUUID(),
      answerStatus: "sent",
      lastTextAt: now,
    });
    return current?.id ?? "";
  }).then((searchId) =>
    recordPassAsk(h.ambaron.db, {
      customerId,
      searchId,
      zip: "33101",
      outcome: "not_on_sale",
      key: `rows-ask-${randomUUID()}`,
      arrival: 1,
      at: now,
    }),
  );
  // Two states on the Buying Pass's waitlist from the website, joined signed in.
  for (const state of ["GA", "NJ"]) {
    expect(
      await joinPassWaitlist(h.ambaron.db, {
        who: { customerId },
        state,
        addressHash: undefined,
        now,
        settings: h.ambaron.config,
      }),
    ).toBe("joined");
  }
  return { phone, email, customerId, cus, accountId: account?.id ?? "", otherSub };
}

/** Every table with a customer_id, and how many rows each holds for this customer. */
async function countsFor(h: Harness, customerId: string): Promise<Record<string, number>> {
  const tables = await ask<{ table: string }>(
    h,
    sql`select table_name as table from information_schema.columns
         where table_schema = 'public' and column_name = 'customer_id' order by 1`,
  );
  const counts: Record<string, number> = {};
  for (const { table } of tables) {
    const [row] = await ask<{ n: number }>(
      h,
      sql`select count(*)::int as n from ${sql.identifier(table)} where customer_id = ${customerId}::uuid`,
    );
    counts[table] = row?.n ?? 0;
  }
  return counts;
}

/** The columns of every table, of the types that can hold an id, a number or an address, where a value appears. */
async function whereFound(h: Harness, value: string): Promise<string[]> {
  const columns = await ask<{ table: string; column: string }>(
    h,
    sql`select table_name as table, column_name as column from information_schema.columns
         where table_schema = 'public'
           and data_type in ('uuid', 'text', 'jsonb', 'json', 'character varying', 'ARRAY')
         order by 1, 2`,
  );
  const found: string[] = [];
  for (const { table, column } of columns) {
    const [row] = await ask<{ n: number }>(
      h,
      sql`select count(*)::int as n from ${sql.identifier(table)}
           where position(${value} in ${sql.identifier(column)}::text) > 0`,
    );
    if ((row?.n ?? 0) > 0) {
      found.push(`${table}.${column}`);
    }
  }
  return found;
}

describe("a buyer with every kind of row", () => {
  it("is gone, from every table the catalogue names, and their neighbour is whole", async () => {
    const h = deletionApp(database, { queueMode: "manual", signUpRequired: true });
    const gone = await everyKindOfRow(h, "+15550003333", "pat.gone@example.org");
    const kept = await everyKindOfRow(h, "+15550004444", "sam.kept@example.org");
    const keptBefore = await countsFor(h, kept.customerId);
    const goneBefore = await countsFor(h, gone.customerId);
    // Every table that can hold one of the buyer's rows was given at least one.
    for (const table of [
      "actions",
      "approvals",
      "billing_accounts",
      "conversations",
      "customer_cards",
      "customer_identities",
      "events",
      "google_accounts",
      "household_cars",
      "listing_calls",
      "listings",
      "messages",
      "observations",
      "pass_asks",
      "pass_waitlist",
      "run_steps",
      "runs",
      "searches",
      "signin_links",
      "tasks",
      "timers",
      "web_sessions",
    ]) {
      expect(goneBefore[table], table).toBeGreaterThan(0);
    }
    const spending = async () =>
      (
        await ask<{ total: number; rows: number }>(
          h,
          sql`select coalesce(sum(cost_micros), 0)::int as total, count(*)::int as rows from listing_calls`,
        )
      )[0];
    const spentBefore = await spending();

    const answer = await h.ambaron.deletions.deleteBuyer(gone.customerId);
    expect(answer).toMatchObject({ status: "deleted" });
    // The provider's customer was deleted first.
    expect(payments(h).deletedCustomers.has(gone.cus)).toBe(true);
    expect(payments(h).deletedCustomers.has(kept.cus)).toBe(false);

    // The sessions their Google account started went with it, and the other person's Google
    // account stays, its question taken off.
    expect(await googleSessions(h, gone.accountId)).toBe(0);
    expect(await googleSessions(h, kept.accountId)).toBeGreaterThan(0);
    const askedOf = async (sub: string) =>
      (
        await ask<{ asked: string | null }>(
          h,
          sql`select asked_customer_id::text as asked from google_accounts where sub = ${sub}`,
        )
      ).map((row) => row.asked);
    expect(await askedOf(gone.otherSub)).toEqual([null]);
    expect(await askedOf(kept.otherSub)).toEqual([kept.customerId]);
    // No table has a row of theirs.
    const goneAfter = await countsFor(h, gone.customerId);
    expect(Object.entries(goneAfter).filter(([, n]) => n > 0)).toEqual([]);
    // No column of any table holds their id, their number or their email.
    expect(await whereFound(h, gone.customerId)).toEqual([]);
    expect(await whereFound(h, gone.phone)).toEqual([]);
    expect(await whereFound(h, gone.email)).toEqual([]);
    // The neighbour's rows are all there, and still hold their own.
    expect(await countsFor(h, kept.customerId)).toEqual(keptBefore);
    expect(await whereFound(h, kept.phone)).not.toEqual([]);
    expect(await whereFound(h, kept.email)).toContain("signups.email");
    // The listings calls are kept with both ids taken off, and the day's spending is whole.
    expect(await spending()).toEqual(spentBefore);
    const unlinked = await ask<{ n: number }>(
      h,
      sql`select count(*)::int as n from listing_calls where customer_id is null and search_id is null`,
    );
    expect(unlinked[0]?.n).toBe(2);
    // The deletion's row holds only what the contract names.
    const [row] = await deletionRows(h);
    expect(Object.keys(row ?? {}).sort()).toEqual(
      [
        "id",
        "customerId",
        "requestedAt",
        "step",
        "providerAskedAt",
        "waitingReason",
        "stuckAt",
        "doneAt",
        "phoneHash",
      ].sort(),
    );
    expect(row).toMatchObject({
      customerId: null,
      step: "done",
      waitingReason: null,
      stuckAt: null,
      requestedAt: h.clock.now(),
      doneAt: h.clock.now(),
    });
    expect(row?.phoneHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.providerAskedAt).toBeInstanceOf(Date);
    // And a second request finds nobody.
    expect(await h.ambaron.deletions.deleteBuyer(gone.customerId)).toEqual({ status: "not_found" });
  });

  it("leaves a neighbour's unused sign-up with the same email, whose code still works", async () => {
    const h = deletionApp(database, { signUpRequired: true });
    const email = "shared.address@example.org";
    const own = await h.ambaron.account.signUp(email, undefined);
    // Another person asks for a code with the same address, and has not texted it yet.
    const theirs = await h.ambaron.account.signUp(email, undefined);
    if (!own.ok || !theirs.ok) {
      throw new Error("a sign-up was refused");
    }
    const phone = "+15550006666";
    await h.text(phone, own.code);
    await h.ambaron.inlineQueue?.drain();
    const customerId = (await h.scopeFor(phone)).customerId;
    expect(await h.ambaron.deletions.deleteBuyer(customerId)).toMatchObject({ status: "deleted" });
    const left = await ask<{ used: boolean }>(
      h,
      sql`select used_at is not null as used from signups where email = ${email}`,
    );
    expect(left).toEqual([{ used: false }]);
    // Their code still makes them a customer.
    expect(await h.text("+15550007777", theirs.code)).toMatchObject({ status: "accepted" });
  });
});
