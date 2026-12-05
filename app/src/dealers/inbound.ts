// What a dealer.message event does once the router has stored it (docs/dealers.md): no model
// run yet. In the buyer's own scope the email is stored in its thread, once, as the router
// cleaned it. Nothing is sent to anyone and the buyer is told nothing: the run that reads a
// dealer's email, with its rules and tools, is a later piece.

import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Clock } from "../core/clock.js";
import { dealerEmails, dealerThreads } from "../db/schema/pass.js";
import { events } from "../db/schema.js";
import type { Scope } from "../db/scope.js";
import { DealerMessage } from "../events/types.js";
import { comparedAddress } from "./threads.js";

/**
 * The stored event, read back. The router's cleaning can lengthen the words (a card number
 * becomes a marker), so the caps the reader held them to are not asked again here.
 */
const StoredDealerMessage = DealerMessage.extend({ subject: z.string(), text: z.string() });

const NO_VERDICTS = {
  spam: "unknown",
  virus: "unknown",
  spf: "unknown",
  dkim: "unknown",
  dmarc: "unknown",
} as const;

/**
 * Stores one inbound email in the buyer's thread whose address it was sent to, open or closed,
 * once for its event. Marks whether its sender is the thread's other side and whether it came
 * after the thread was closed. Throws when the thread is gone, so the event is tried again and
 * then given up on, as any event whose work fails.
 */
export async function storeInboundEmail(
  scope: Scope,
  input: { eventId: string; payload: unknown; clock: Clock },
): Promise<void> {
  const email = StoredDealerMessage.parse(input.payload);
  await scope.run(async (tx) => {
    const [thread] = await tx
      .select()
      .from(dealerThreads)
      .where(eq(dealerThreads.ourAddress, comparedAddress(email.to)))
      .limit(1);
    if (!thread) {
      throw new Error("the dealer email's thread is not the buyer's");
    }
    // When the mail came is when its event was stored, not when the queue reached it: mail that
    // arrived before a thread closed is not marked as after the close for being handled late.
    const [event] = await tx
      .select({ receivedAt: events.receivedAt })
      .from(events)
      .where(eq(events.id, input.eventId))
      .limit(1);
    if (!event) {
      throw new Error("the dealer email's event is not the buyer's");
    }
    const afterClose = thread.closedAt !== null && event.receivedAt >= thread.closedAt;
    await tx
      .insert(dealerEmails)
      .values({
        customerId: scope.customerId,
        threadId: thread.id,
        direction: "in",
        fromAddress: email.from,
        toAddress: thread.ourAddress,
        subject: email.subject,
        text: email.text,
        attachments: email.attachments,
        messageId: email.messageId ?? null,
        inReplyTo: email.inReplyTo ?? null,
        providerRef: `${email.source}:${email.externalId}`,
        verdicts: email.verdicts ?? NO_VERDICTS,
        // Kept as the event carries them, lower case: only compared, never acted on alone.
        envelopeDomain: email.envelopeDomain?.trim().toLowerCase() || null,
        dkimDomains: (email.dkimDomains ?? []).map((signer) => signer.trim().toLowerCase()),
        senderMatches: comparedAddress(email.from) === thread.theirAddress,
        afterClose,
        eventId: input.eventId,
        createdAt: input.clock.now(),
      })
      // A retry of the event finds its email stored and stores nothing more.
      .onConflictDoNothing({ target: dealerEmails.eventId });
  });
}
