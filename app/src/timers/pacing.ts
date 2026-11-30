// How the texting provider's word on a buyer's chat paces the texts the buyer did not ask for
// (docs/alerts.md, "Pacing"; Cameron's decision of 2026-11-30, "Yes, pace them"). Read from the
// buyer's stored rows alone, by every place that decides an unasked text. Every query names the
// customer itself, so it gives the same answer as the owner role and in the buyer's scope; read
// it under the buyer's lock where a text is then written.

import { and, eq, max } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { conversations, messages, type ProviderHealth } from "../db/schema.js";

/**
 * What is stored about the buyer's chats: the provider's latest word, from the conversation
 * whose reading is newest, and the stretch of pacing. A buyer may have a conversation for each
 * channel, and the provider may keep one chat for both, so the latest reading of any of them is
 * the buyer's, and the latest start of a stretch on any of them is the stretch.
 *
 * A stretch is in force while the buyer has sent no message since it began: their latest
 * incoming message, on any channel, is not later than `pacedSince`. It ends by the buyer's own
 * text alone, never by the provider's status going back to healthy: the provider counts sends in
 * a rolling week, so a buyer who never answers would go back to healthy by our own slowing down,
 * be sent three more texts and go at risk again, for ever.
 */
export interface StoredPacing {
  status: ProviderHealth | null;
  statusAt: Date | null;
  pacedSince: Date | null;
  inForce: boolean;
}

export async function storedPacing(tx: Tx, customerId: string): Promise<StoredPacing> {
  const rows = await tx
    .select({
      status: conversations.providerHealth,
      statusAt: conversations.providerHealthAt,
      pacedSince: conversations.pacedSince,
    })
    .from(conversations)
    .where(eq(conversations.customerId, customerId));
  let status: ProviderHealth | null = null;
  let statusAt: Date | null = null;
  let pacedSince: Date | null = null;
  for (const row of rows) {
    if (row.status && row.statusAt && (!statusAt || row.statusAt.getTime() > statusAt.getTime())) {
      status = row.status;
      statusAt = row.statusAt;
    }
    if (row.pacedSince && (!pacedSince || row.pacedSince.getTime() > pacedSince.getTime())) {
      pacedSince = row.pacedSince;
    }
  }
  if (!pacedSince) {
    return { status, statusAt, pacedSince, inForce: false };
  }
  const [latest] = await tx
    .select({ at: max(messages.createdAt) })
    .from(messages)
    .where(and(eq(messages.customerId, customerId), eq(messages.direction, "in")));
  const lastIn = latest?.at ?? null;
  return {
    status,
    statusAt,
    pacedSince,
    inForce: lastIn === null || lastIn.getTime() <= pacedSince.getTime(),
  };
}
