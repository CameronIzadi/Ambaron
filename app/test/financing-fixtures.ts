// A buyer with their own words in a thread, a run's claim on their message's event, and a live
// Buying Pass when a test wants one, as the tests of the financing comparison need them. Every
// buyer, lender and figure here is invented.

import { sql } from "drizzle-orm";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { passes } from "../src/db/schema/pass.js";
import { conversations, customers, events, messages } from "../src/db/schema.js";
import { type Claim, customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { NOW, unique } from "./quote-fixtures.js";

/** The plans' settings as their defaults give them, for the store's one reading of the pass. */
export const PLAN_SETTINGS = loadConfig({} as NodeJS.ProcessEnv);

export interface LoanBuyer {
  customerId: string;
  /** The buyer's scope as the run role, with no claim: for the fixtures' own writes and reads. */
  scope: Scope;
  /** The run's hold on the event of the buyer's latest message. */
  claim: Claim;
  /** The buyer's scope as the run has it, with its claim. */
  runScope: Scope;
  conversationId: string;
  eventId: string;
  /** The stored messages' ids, in the order given. */
  messageIds: string[];
}

/** A message.received event of the buyer's, being processed by a run on its first attempt. */
async function addEvent(database: Database, customerId: string): Promise<string> {
  const [event] = await systemRun(database.db, (tx) =>
    tx
      .insert(events)
      .values({
        customerId,
        type: "message.received",
        source: "test",
        dedupeKey: unique("buyer-event"),
        trust: "customer",
        payload: {},
        status: "processing",
        attempts: 1,
        claimedAt: NOW,
      })
      .returning({ id: events.id }),
  );
  return event?.id ?? "";
}

/** Stores more of the buyer's own words in their thread, as the router would. */
export async function buyerSays(
  database: Database,
  buyer: Pick<LoanBuyer, "customerId" | "conversationId">,
  ...said: string[]
): Promise<string[]> {
  const ids: string[] = [];
  for (const body of said) {
    const [row] = await systemRun(database.db, (tx) =>
      tx
        .insert(messages)
        .values({
          customerId: buyer.customerId,
          conversationId: buyer.conversationId,
          direction: "in",
          senderKind: "customer",
          body,
        })
        .returning({ id: messages.id }),
    );
    ids.push(row?.id ?? "");
  }
  return ids;
}

/**
 * A buyer whose thread holds these words of theirs, and whose run holds its event, with a live
 * Buying Pass unless the test says otherwise.
 */
export async function loanBuyer(
  database: Database,
  said: string[],
  over: { customerId?: string; pass?: "live" | "past_end" | "ended" | "none" } = {},
): Promise<LoanBuyer> {
  const customerId =
    over.customerId ??
    (
      await systemRun(database.db, (tx) =>
        tx.insert(customers).values({}).returning({ id: customers.id }),
      )
    )[0]?.id ??
    "";
  const [conversation] = await systemRun(database.db, (tx) =>
    tx
      .insert(conversations)
      .values({ customerId, channel: "imessage" })
      .onConflictDoNothing()
      .returning({ id: conversations.id }),
  );
  const conversationId =
    conversation?.id ??
    (
      await systemRun(database.db, (tx) =>
        tx
          .select({ id: conversations.id })
          .from(conversations)
          .where(sql`${conversations.customerId} = ${customerId}`),
      )
    )[0]?.id ??
    "";
  const pass = over.pass ?? "live";
  if (pass !== "none" && over.customerId === undefined) {
    await givePass(database, customerId, pass);
  }
  const messageIds = await buyerSays(database, { customerId, conversationId }, ...said);
  const eventId = await addEvent(database, customerId);
  const claim: Claim = { eventId, attempt: 1, now: () => NOW };
  return {
    customerId,
    scope: customerScope(database.db, customerId),
    claim,
    runScope: customerScope(database.db, customerId, claim),
    conversationId,
    eventId,
    messageIds,
  };
}

/** A pass of the buyer's as a paid answer leaves one: live for a day, or already past its end. */
export async function givePass(
  database: Database,
  customerId: string,
  kind: "live" | "past_end" | "ended" = "live",
): Promise<void> {
  await systemRun(database.db, (tx) =>
    tx.insert(passes).values({
      customerId,
      provider: "stand-in",
      providerSessionId: unique("cs_test"),
      offeredAt: new Date(),
      status: kind === "ended" ? "ended" : "live",
      boughtAt: sql`now() - interval '2 days'`,
      startsAt: sql`now() - interval '2 days'`,
      endsAt: kind === "live" ? sql`now() + interval '1 day'` : sql`now() - interval '1 hour'`,
      ...(kind === "ended" ? { endReason: "expired" as const, endedAt: sql`now()` } : {}),
    }),
  );
}
