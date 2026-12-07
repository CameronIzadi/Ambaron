// Shared by the tests of searches and their checks (docs/searches.md). The check and the idle
// question look across customers, so the tests of those have a database of their own each.

import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import type { ModelRequest } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { actions, customers, events, listings, type Plan, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { SearchFound } from "../src/events/types.js";
import type { FakeListings } from "../src/listings/fake.js";
import { OVERLAP_MS, type PaceClock, RequestPace, SearchCheck } from "../src/searches/check.js";
import { byBuyerText, type Harness, newPhone, type Turn, toolOutputs } from "./helpers.js";

/**
 * Minutes to move the clock on after the stand-in is made, so that none of its made-up cars
 * (the newest listed at that moment) is new to a search made then: an hour past the check's
 * overlap.
 */
export const PAST_OVERLAP_MINUTES = OVERLAP_MS / 60_000 + 60;

/** A search for one model around the stand-in's ZIP code, as the model gives it. */
export const CRV = { postal_code: "33101", makes: ["Honda"], models: ["CR-V"] };

/** One tool call on the model's first turn for a text, and nothing once it has answered. */
export const once =
  (name: string, args: Record<string, unknown>): Turn =>
  (_request, outputs) =>
    outputs.length === 0 ? [call(name, args)] : undefined;

/** A reply that ends the run. */
export const reply = (text: string) => call("reply_to_customer", { text, finished: true });

/**
 * A script that greets "hi" and otherwise does what `turns` says for each text: a thread
 * needs a text of ours before a text with cars can go into it.
 */
export function searchScript(turns: Record<string, Turn>) {
  return byBuyerText({
    hi: (_request, outputs) => (outputs.length === 0 ? [reply("Hello.")] : undefined),
    ...turns,
  });
}

/** A buyer who has texted "hi" and been answered. */
export async function greetedBuyer(h: Harness): Promise<{ phone: string; scope: Scope }> {
  const phone = newPhone();
  await h.text(phone, "hi");
  await h.ambaron.inlineQueue?.drain();
  return { phone, scope: await h.scopeFor(phone) };
}

/** Delivers a text and lets the queue run it. */
export async function says(h: Harness, phone: string, body: string): Promise<void> {
  await h.text(phone, body);
  await h.ambaron.inlineQueue?.drain();
}

/** What the last tool of the run answered the model, from the last request it was shown. */
export function lastOutput(h: Harness): Record<string, unknown> {
  const request = h.model.requests.at(-1) as ModelRequest | undefined;
  return (request ? toolOutputs(request).at(-1) : undefined) ?? {};
}

/** The buyer's searches, oldest first, as the owner reads them. */
export async function searchesOf(h: Harness, scope: Scope) {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(searches).where(eq(searches.customerId, scope.customerId)),
  );
  return rows.sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1),
  );
}

/** The cars stored for a search, as the owner reads them. */
export function carsOf(h: Harness, searchId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx.select().from(listings).where(eq(listings.searchId, searchId)),
  );
}

export function fakeListings(h: Harness): FakeListings {
  if (!h.ambaron.fakeListings) {
    throw new Error("the harness should have the stand-in listings provider");
  }
  return h.ambaron.fakeListings;
}

/** The search.found events the checks raised, oldest first, as they were stored. */
export async function alertsHandled(h: Harness): Promise<SearchFound[]> {
  const rows = await systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ payload: events.payload })
      .from(events)
      .where(eq(events.type, "search.found"))
      .orderBy(asc(events.arrival)),
  );
  return rows.map((row) => SearchFound.parse(row.payload));
}

/** A clock for the pace of requests that moves only when a check waits, and notes each wait. */
export class FakePace implements PaceClock {
  at = 0;
  readonly waits: number[] = [];
  now(): number {
    return this.at;
  }
  async sleep(ms: number): Promise<void> {
    this.waits.push(ms);
    this.at += ms;
  }
}

/** A check over the harness's own pieces, with a pace that never really waits. */
export function checkFor(h: Harness, pace = new FakePace(), log?: (line: string) => void) {
  return new SearchCheck({
    db: h.ambaron.db,
    clock: h.clock,
    listings: h.ambaron.listings,
    recalls: h.ambaron.recalls,
    settings: h.ambaron.config,
    ingest: (event) => h.ambaron.router.ingest(event),
    pace: new RequestPace(pace),
    ...(log ? { log } : {}),
  });
}

/**
 * A running search, as the step that records its read-back as sent leaves it: active, with a
 * text of ours recorded as sent in the buyer's thread. Written as the owner role.
 */
export async function runningSearch(
  h: Harness,
  scope: Scope,
  over: Partial<typeof searches.$inferInsert> = {},
): Promise<string> {
  const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, scope.customerId));
  return systemRun(h.ambaron.db, async (tx) => {
    const id = over.id ?? randomUUID();
    const [text] = await tx
      .insert(actions)
      .values({
        customerId: scope.customerId,
        kind: "message.send",
        idempotencyKey: `read-back-${id}`,
        payload: { conversationId, body: "Watching for: a test.", readBack: { search: id } },
        status: "sent",
        policyReason: allowMessageToCustomer().reason,
      })
      .returning({ id: actions.id });
    await tx.insert(searches).values({
      id,
      customerId: scope.customerId,
      status: "active",
      makes: ["Honda"],
      models: ["CR-V"],
      postalCode: "33101",
      readBackActionId: text?.id,
      createdAt: h.clock.now(),
      ...over,
    });
    return id;
  });
}

/** Sets the buyer's plan, as a verified delivery from the payment provider would. */
export async function setPlan(h: Harness, scope: Scope, plan: Plan): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(customers).set({ plan }).where(eq(customers.id, scope.customerId)),
  );
}

/** The same as `once`, with arguments read when the model is asked, for an id a test learns later. */
export const onceWith =
  (name: string, args: () => Record<string, unknown>): Turn =>
  (_request, outputs) =>
    outputs.length === 0 ? [call(name, args())] : undefined;
