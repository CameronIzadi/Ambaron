// Which buyer a dealer's text is for, and the stop of a number no line knows (docs/reaching.md,
// "A dealer's text"). Owner-role code: the router calls these inside its own owner transaction,
// before anything of the text is stored.

import { and, desc, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { dealerTextLines, phoneSuppressions } from "../db/schema/reaching.js";

/**
 * The buyer a text from `theirs` to `ours` is for: the line those two numbers name that is open,
 * else the one opened last. A pair of numbers is lent to one thread at a time (a unique index on
 * the open lines), so the open line is never two buyers'; a text after every line of the pair was
 * released goes to the buyer who had it last, and code answers it in fixed words alone. Undefined
 * when no line ever paired the two.
 */
export async function lineOwner(tx: Tx, ours: string, theirs: string): Promise<string | undefined> {
  const [line] = await tx
    .select({ customerId: dealerTextLines.customerId })
    .from(dealerTextLines)
    .where(and(eq(dealerTextLines.ourPhone, ours), eq(dealerTextLines.theirPhone, theirs)))
    .orderBy(
      // Open lines first, then the newest.
      sql`${dealerTextLines.releasedAt} is null desc`,
      desc(dealerTextLines.openedAt),
    )
    .limit(1);
  return line?.customerId;
}

/**
 * Records that a number said stop to our texts, for every buyer, once: a stop is kept whatever
 * else becomes of the text, even when no line knows the number. The texting provider blocks the
 * number on its side too; this is ours, so that no code records a text to it.
 */
export async function recordTextStop(
  tx: Tx,
  input: { phone: string; sourceRef: string | null; reason?: "stop" | "complaint" },
): Promise<void> {
  await tx
    .insert(phoneSuppressions)
    .values({
      scope: "phone",
      channel: "text",
      phone: input.phone,
      reason: input.reason ?? "stop",
      sourceRef: input.sourceRef,
    })
    .onConflictDoNothing();
}

/**
 * The whole messages after which the texting provider blocks a number (Telnyx's opt-out keywords,
 * matched without case or surrounding spaces), which we take as a stop of our own too.
 */
export const TEXT_STOP_WORDS: ReadonlySet<string> = new Set([
  "stop",
  "stopall",
  "stop all",
  "unsubscribe",
  "cancel",
  "end",
  "quit",
  "revoke",
  "opt out",
  "optout",
  "opt-out",
]);

/** Whether a dealer's text is a stop: the provider said so, or the whole message is a keyword. */
export function isTextStop(input: { text: string; providerStop: boolean }): boolean {
  return input.providerStop || TEXT_STOP_WORDS.has(input.text.trim().toLowerCase());
}
