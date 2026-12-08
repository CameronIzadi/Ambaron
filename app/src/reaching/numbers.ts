// Ambaron's own texting numbers and the lines lent from them (docs/reaching.md, "The numbers").
// One 10DLC campaign, one number at launch; a second number is used only when every number we have
// already serves a live thread with the same dealership, so a dealer never sees one of our numbers
// used for two buyers at once, and a dealer's text to our number names one thread. At most
// TEXT_NUMBERS_MAX numbers (T-Mobile's 49 a campaign without a number pool). Owner-role code: the
// run role has no right on text_numbers, dealer_phones or phone_suppressions, and reads lines only.

import { and, asc, eq, isNull, notExists, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { lockKey } from "../db/queries.js";
import {
  dealerPhones,
  dealerTextLines,
  phoneSuppressions,
  type TextLineRelease,
  textNumbers,
} from "../db/schema/reaching.js";

/**
 * The one lock every lending and retiring of a number takes, after the buyer's, the dealer's and
 * a number's stop's (lockTextStop in src/reaching/lines.ts). The claim of a text takes it too, so a
 * number retired after the claim read its line waits for that claim.
 */
const POOL_LOCK = "reaching:text-number-pool";

/** Takes the pool's lock (POOL_LOCK), in the order it names. */
export async function lockPool(tx: Tx): Promise<void> {
  await lockKey(tx, POOL_LOCK);
}

/** Why lendLine lent nothing. */
export type LendRefusal = "no_number" | "dealer_phone_taken";

/**
 * Lends the thread a line, or answers the one it has: one of our active numbers that serves no live
 * line with this dealer and none with this dealer's number, the oldest first. Under the pool's lock,
 * taken after the buyer's and the dealer's (src/dealers/locks.ts, then this): the database's unique
 * indexes on the live lines hold the same rule if two lenders race.
 */
export async function lendLine(
  tx: Tx,
  input: { customerId: string; threadId: string; dealerId: string; theirPhone: string },
): Promise<{ lineId: string; ourPhone: string; theirPhone: string } | { refused: LendRefusal }> {
  await lockKey(tx, POOL_LOCK);
  const [live] = await tx
    .select()
    .from(dealerTextLines)
    .where(and(eq(dealerTextLines.threadId, input.threadId), isNull(dealerTextLines.releasedAt)))
    .limit(1);
  if (live) {
    return { lineId: live.id, ourPhone: live.ourPhone, theirPhone: live.theirPhone };
  }
  const busy = (numberId: typeof textNumbers.id) =>
    notExists(
      tx
        .select({ one: sql`1` })
        .from(dealerTextLines)
        .where(
          and(
            eq(dealerTextLines.numberId, numberId),
            isNull(dealerTextLines.releasedAt),
            or(
              eq(dealerTextLines.dealerId, input.dealerId),
              eq(dealerTextLines.theirPhone, input.theirPhone),
            ),
          ),
        ),
    );
  const [number] = await tx
    .select({ id: textNumbers.id, phone: textNumbers.phone })
    .from(textNumbers)
    .where(and(eq(textNumbers.status, "active"), busy(textNumbers.id)))
    .orderBy(asc(textNumbers.addedAt), asc(textNumbers.id))
    .limit(1);
  if (!number) {
    return { refused: "no_number" };
  }
  const [line] = await tx
    .insert(dealerTextLines)
    .values({
      customerId: input.customerId,
      threadId: input.threadId,
      dealerId: input.dealerId,
      numberId: number.id,
      ourPhone: number.phone,
      theirPhone: input.theirPhone,
    })
    .returning({ id: dealerTextLines.id });
  if (!line) {
    throw new Error("the line was not stored");
  }
  return { lineId: line.id, ourPhone: number.phone, theirPhone: input.theirPhone };
}

/** Releases every live line that pairs one of our numbers with this number of a dealer's. */
export async function releaseLinesTo(
  tx: Tx,
  phone: string,
  reason: TextLineRelease,
  now: Date,
): Promise<number> {
  const released = await tx
    .update(dealerTextLines)
    .set({ releasedAt: now, releaseReason: reason })
    .where(and(eq(dealerTextLines.theirPhone, phone), isNull(dealerTextLines.releasedAt)))
    .returning({ id: dealerTextLines.id });
  return released.length;
}

/**
 * Housekeeping's release of the lines whose thread is no longer open (a pass ended, a thread closed)
 * or whose number was retired. Owner-role, in one statement each; a line is released once, for good.
 */
export async function releaseIdleLines(tx: Tx, now: Date): Promise<number> {
  const closed = await tx.execute(sql`
    update dealer_text_lines l
       set released_at = ${now.toISOString()}::timestamptz,
           release_reason = case
             when exists (select 1 from passes p where p.id = t.pass_id and p.status <> 'live')
             then 'pass_ended' else 'thread_closed' end
      from dealer_threads t
     where t.id = l.thread_id and l.released_at is null and t.status <> 'open'
    returning l.id`);
  const retired = await tx.execute(sql`
    update dealer_text_lines l
       set released_at = ${now.toISOString()}::timestamptz, release_reason = 'number_retired'
      from text_numbers n
     where n.id = l.number_id and l.released_at is null and n.status = 'retired'
    returning l.id`);
  return returned(closed) + returned(retired);
}

/**
 * How many rows a raw statement's `returning` gave: the postgres driver answers an array and
 * PGlite an object with `rows` (as src/dealers/directory.ts reads them). A row count is not used,
 * because the two drivers name it differently.
 */
function returned(result: unknown): number {
  return (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows).length;
}

/** Whether a number may not be texted, or a dealer or shop not texted or called, for every customer. */
export async function phoneSuppressed(
  tx: Tx,
  input: {
    channel: "text" | "call";
    phone: string;
    party?: { kind: "dealer" | "shop"; ref: string } | undefined;
  },
): Promise<boolean> {
  const conditions = [
    and(eq(phoneSuppressions.scope, "phone"), eq(phoneSuppressions.phone, input.phone)),
  ];
  if (input.party) {
    conditions.push(
      and(
        eq(phoneSuppressions.scope, "party"),
        eq(phoneSuppressions.partyKind, input.party.kind),
        eq(phoneSuppressions.partyRef, input.party.ref),
      ),
    );
  }
  const [row] = await tx
    .select({ id: phoneSuppressions.id })
    .from(phoneSuppressions)
    .where(and(eq(phoneSuppressions.channel, input.channel), or(...conditions)))
    .limit(1);
  return row !== undefined;
}

/**
 * The dealership's own number to text: one it publishes, that it says takes texts, not suppressed
 * for texts, its sales line before its main line. Never a number that is not on the list for this
 * dealer, so never a salesperson's own mobile unless the store lists it as its sales number.
 */
export async function textablePhone(tx: Tx, dealerId: string): Promise<string | undefined> {
  const phones = await tx
    .select({ phone: dealerPhones.phone, purpose: dealerPhones.purpose })
    .from(dealerPhones)
    .where(and(eq(dealerPhones.dealerId, dealerId), eq(dealerPhones.takesTexts, true)))
    .orderBy(sql`${dealerPhones.purpose} = 'sales' desc`, asc(dealerPhones.createdAt));
  for (const one of phones) {
    if (
      !(await phoneSuppressed(tx, {
        channel: "text",
        phone: one.phone,
        party: { kind: "dealer", ref: dealerId },
      }))
    ) {
      return one.phone;
    }
  }
  return undefined;
}

/** What adding one of our numbers did (the owner's command, docs/reaching.md, "The owner's command"). */
export type NumberAdded = "added" | "already" | "full";

/**
 * Adds one of our numbers, or brings a retired one back, never past `max` active numbers. Under
 * the pool's lock, so the count and the write are one step against a lender or another add.
 */
export async function addTextNumber(tx: Tx, phone: string, max: number): Promise<NumberAdded> {
  await lockKey(tx, POOL_LOCK);
  const [existing] = await tx
    .select({ status: textNumbers.status })
    .from(textNumbers)
    .where(eq(textNumbers.phone, phone))
    .limit(1);
  if (existing?.status === "active") {
    return "already";
  }
  const [active] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(textNumbers)
    .where(eq(textNumbers.status, "active"));
  if ((active?.n ?? 0) >= max) {
    return "full";
  }
  if (existing) {
    await tx
      .update(textNumbers)
      .set({ status: "active", retiredAt: null })
      .where(eq(textNumbers.phone, phone));
  } else {
    await tx.insert(textNumbers).values({ phone });
  }
  return "added";
}

/**
 * Retires one of our active numbers: no new line is lent from it, and its live lines are let go at
 * once, in the same transaction, so the claim of a text still waiting on one of them finds it
 * released (DEALER_TEXT_HELD.retired) and nothing goes from a retired number. Answers whether a
 * number was retired.
 */
export async function retireTextNumber(tx: Tx, phone: string, now: Date): Promise<boolean> {
  await lockKey(tx, POOL_LOCK);
  const retired = await tx
    .update(textNumbers)
    .set({ status: "retired", retiredAt: now })
    .where(and(eq(textNumbers.phone, phone), eq(textNumbers.status, "active")))
    .returning({ id: textNumbers.id });
  for (const number of retired) {
    await tx
      .update(dealerTextLines)
      .set({ releasedAt: now, releaseReason: "number_retired" })
      .where(and(eq(dealerTextLines.numberId, number.id), isNull(dealerTextLines.releasedAt)));
  }
  return retired.length > 0;
}
