// Shared by test/timers.test.ts. The timer pass looks across customers, so each test in
// that file has a database of its own.

import { randomUUID } from "node:crypto";
import { and, asc, eq, max } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { events, messages, searches, timers } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { STILL_LOOKING_TEXT } from "../src/timers/wording.js";
import type { Harness } from "./helpers.js";
import { newPhone } from "./helpers.js";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** The words a still_looking timer sends. */
export const STILL_LOOKING = STILL_LOOKING_TEXT;

/** Moves the test clock forward to an instant. */
export function advanceTo(h: Harness, when: Date | string): void {
  h.clock.advanceMinutes((new Date(when).getTime() - h.clock.now().getTime()) / MINUTE);
}

/** A customer who has texted once. No script answers "hi", so the buyer has been sent nothing. */
export async function newCustomer(h: Harness): Promise<{ phone: string; scope: Scope }> {
  const phone = newPhone();
  await h.text(phone, "hi");
  await h.ambaron.inlineQueue?.drain();
  return { phone, scope: await h.scopeFor(phone) };
}

/**
 * A still_looking timer that asks whether the buyer is still looking, written as the owner
 * role, as the housekeeping pass would write one: about a running search of the buyer's, for
 * the quiet stretch since their last text. The search is made here, so the timer's run finds
 * what it checks for. The tests of how the pass plans one are in test/searches-idle.test.ts.
 */
export async function addTimer(
  db: Db,
  scope: Scope,
  input: { dueAt: Date | string; dedupeKey?: string },
): Promise<string> {
  const [row] = await systemRun(db, async (tx) => {
    const [search] = await tx
      .insert(searches)
      .values({
        customerId: scope.customerId,
        status: "active",
        makes: ["Honda"],
        postalCode: "33101",
      })
      .returning({ id: searches.id, createdAt: searches.createdAt });
    const [latest] = await tx
      .select({ at: max(messages.createdAt) })
      .from(messages)
      .where(and(eq(messages.customerId, scope.customerId), eq(messages.direction, "in")));
    return tx
      .insert(timers)
      .values({
        customerId: scope.customerId,
        kind: "still_looking",
        dueAt: new Date(input.dueAt),
        dedupeKey: input.dedupeKey ?? `test-${randomUUID()}`,
        subjectAt: latest?.at ?? search?.createdAt ?? new Date(0),
        data: { step: "ask", searchIds: [search?.id] },
      })
      .returning({ id: timers.id });
  });
  if (!row) {
    throw new Error("could not write the timer");
  }
  return row.id;
}

/** Every timer in the database, oldest due first. */
export const allTimers = (h: Harness) =>
  systemRun(h.ambaron.db, (tx) =>
    tx.select().from(timers).orderBy(asc(timers.dueAt), asc(timers.createdAt)),
  );

/** Every timer.fired event in the database. */
export const timerEvents = (h: Harness) =>
  systemRun(h.ambaron.db, (tx) => tx.select().from(events).where(eq(events.type, "timer.fired")));
