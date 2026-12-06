// Whether an email the buyer was shown still rests on what they were shown (docs/dealers.md,
// "Negotiation"): no email from the dealer stored in the thread after the one it was written after,
// and every quote it names still its own thread's current quote. Asked at the buyer's YES
// (replyMayStillGo) and again in the outbox's claim, so an email approved and then left unsent by a
// crash is never sent later on a basis that changed. It imports no outbox, so the outbox can ask it.

import { and, eq, gt } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { dealerEmails, dealerQuotes, dealerReplyAsks } from "../db/schema/pass.js";
import { currentQuote } from "./quote-facts.js";
import { threadQuotes } from "./quote-store.js";

/** Why an email the buyer said YES to may not go now, or that it may. */
export type StillGo = { go: true } | { go: false; cause: "dealer_wrote" | "changed" };

type AskRow = typeof dealerReplyAsks.$inferSelect;

export async function askStillAsShown(
  tx: Tx,
  ask: Pick<AskRow, "customerId" | "threadId" | "basisEmailId" | "quoteIds">,
): Promise<StillGo> {
  const [basis] = ask.basisEmailId
    ? await tx
        .select({ seq: dealerEmails.seq })
        .from(dealerEmails)
        .where(eq(dealerEmails.id, ask.basisEmailId))
        .limit(1)
    : [];
  const [newer] = await tx
    .select({ id: dealerEmails.id })
    .from(dealerEmails)
    .where(
      and(
        eq(dealerEmails.threadId, ask.threadId),
        eq(dealerEmails.direction, "in"),
        ...(basis ? [gt(dealerEmails.seq, basis.seq)] : []),
      ),
    )
    .limit(1);
  if (newer) {
    return { go: false, cause: "dealer_wrote" };
  }
  for (const quoteId of ask.quoteIds) {
    const [quote] = await tx
      .select({ threadId: dealerQuotes.threadId })
      .from(dealerQuotes)
      .where(and(eq(dealerQuotes.id, quoteId), eq(dealerQuotes.customerId, ask.customerId)))
      .limit(1);
    const current = quote ? currentQuote(await threadQuotes(tx, quote.threadId)) : undefined;
    if (current?.id !== quoteId) {
      return { go: false, cause: "changed" };
    }
  }
  return { go: true };
}

/** The ask an email that waits for the buyer's YES belongs to, by the email's id. */
export async function askOfEmail(
  tx: Tx,
  customerId: string,
  actionId: string,
): Promise<AskRow | undefined> {
  const [row] = await tx
    .select()
    .from(dealerReplyAsks)
    .where(and(eq(dealerReplyAsks.customerId, customerId), eq(dealerReplyAsks.actionId, actionId)))
    .limit(1);
  return row;
}
