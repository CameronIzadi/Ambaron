// An email to a dealer or a shipper as an action (docs/dealers.md, "The email as an action"):
// recorded once, approved only with the grant from policy, and sent once by the outbox. No
// address is ever taken from a payload, a tool or a model: the outbox writes From, To and the
// threading headers from the thread's row and its stored emails, here.

import { and, asc, eq, isNotNull } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { DealerEmailPayload } from "../actions/payloads.js";
import { allowDealerEmail } from "../agent/policy.js";
import { DefiniteFailure } from "../channels/types.js";
import type { Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { dealerEmails, type dealerThreads } from "../db/schema/pass.js";
import type { DealerOutreach } from "./outreach.js";
import { threadById } from "./threads.js";
import { type OutboundEmail, REFERENCES_MAX } from "./types.js";

/** Why an email to a dealer was not recorded. Fixed words, for the tool that asks (a later piece). */
export const DEALER_EMAIL_REFUSED = {
  off: "the dealer channel is off",
  thread: "the thread is not one of the buyer's",
  closed: "the thread is closed",
  outreach: "the Buying Pass does not allow dealer outreach for the buyer now",
  answers: "the email it answers is not in this thread",
  shape: "the email's subject or text is not in the form code sends",
} as const;

export type DealerEmailRecord =
  | { status: "recorded"; action: ActionRow; created: boolean }
  | { status: "refused"; reason: (typeof DEALER_EMAIL_REFUSED)[keyof typeof DEALER_EMAIL_REFUSED] };

/**
 * Records one email in one of the buyer's threads as approved, when policy grants it: the channel
 * is on, the thread is the buyer's own and open, and outreach is allowed now. Call it in the
 * buyer's scope; it takes the buyer's lock first. The same key records one action.
 */
export async function recordDealerEmail(
  tx: Tx,
  deps: { outbox: Outbox; channelOn: boolean; outreach: DealerOutreach },
  input: {
    customerId: string;
    runId?: string | undefined;
    idempotencyKey: string;
    threadId: string;
    subject: string;
    text: string;
    answers?: string | undefined;
  },
): Promise<DealerEmailRecord> {
  await lockCustomer(tx, input.customerId);
  const payload = DealerEmailPayload.safeParse({
    threadId: input.threadId,
    subject: input.subject,
    text: input.text,
    ...(input.answers ? { answers: input.answers } : {}),
  });
  if (!payload.success) {
    return { status: "refused", reason: DEALER_EMAIL_REFUSED.shape };
  }
  const thread = await threadById(tx, payload.data.threadId);
  const ownThread = thread !== undefined && thread.customerId === input.customerId;
  const grant = allowDealerEmail({
    channelOn: deps.channelOn,
    ownThread,
    threadOpen: thread?.status === "open",
    outreachAllowed: ownThread && (await deps.outreach.mayContact(tx, input.customerId)),
  });
  if (!grant) {
    return {
      status: "refused",
      reason: !deps.channelOn
        ? DEALER_EMAIL_REFUSED.off
        : !ownThread
          ? DEALER_EMAIL_REFUSED.thread
          : thread?.status !== "open"
            ? DEALER_EMAIL_REFUSED.closed
            : DEALER_EMAIL_REFUSED.outreach,
    };
  }
  if (
    payload.data.answers &&
    !(await emailOfThread(tx, payload.data.threadId, payload.data.answers))
  ) {
    return { status: "refused", reason: DEALER_EMAIL_REFUSED.answers };
  }
  const { action, created } = await deps.outbox.record(tx, {
    customerId: input.customerId,
    runId: input.runId,
    kind: "email.send",
    idempotencyKey: input.idempotencyKey,
    payload: payload.data,
    status: "approved",
    grant,
  });
  return { status: "recorded", action, created };
}

async function emailOfThread(tx: Tx, threadId: string, emailId: string) {
  const [email] = await tx
    .select({ id: dealerEmails.id, messageId: dealerEmails.messageId })
    .from(dealerEmails)
    .where(and(eq(dealerEmails.id, emailId), eq(dealerEmails.threadId, threadId)))
    .limit(1);
  return email;
}

/**
 * The email an email.send action sends, written by code from the stored rows: From is the
 * thread's address, To the other side's, In-Reply-To the Message-ID of the email it answers (or,
 * when it names none, the thread's latest), and References the thread's Message-IDs, oldest
 * first: the first and the latest, REFERENCES_MAX in all. Anything that cannot be written is a
 * DefiniteFailure, since nothing has been offered to a provider. Call it in the buyer's scope.
 */
export async function dealerEmailFor(
  tx: Tx,
  payload: DealerEmailPayload,
): Promise<{ email: OutboundEmail; thread: typeof dealerThreads.$inferSelect }> {
  const thread = await threadById(tx, payload.threadId);
  if (!thread) {
    throw new DefiniteFailure("the email's thread is not one of the buyer's");
  }
  if (thread.status !== "open") {
    throw new DefiniteFailure("the email's thread was closed before it was sent");
  }
  const ids = await tx
    .select({ id: dealerEmails.id, messageId: dealerEmails.messageId })
    .from(dealerEmails)
    .where(and(eq(dealerEmails.threadId, thread.id), isNotNull(dealerEmails.messageId)))
    .orderBy(asc(dealerEmails.seq));
  let inReplyTo: string | undefined;
  if (payload.answers) {
    const answered = await emailOfThread(tx, thread.id, payload.answers);
    if (!answered) {
      throw new DefiniteFailure("the email it answers is not in its thread");
    }
    inReplyTo = answered.messageId ?? undefined;
  } else {
    inReplyTo = ids.at(-1)?.messageId ?? undefined;
  }
  const all = [...new Set(ids.map((row) => row.messageId as string))];
  const references =
    all.length <= REFERENCES_MAX ? all : [all[0] as string, ...all.slice(-(REFERENCES_MAX - 1))];
  return {
    thread,
    email: {
      from: thread.ourAddress,
      to: thread.theirAddress,
      counterparty: thread.counterparty,
      subject: payload.subject,
      text: payload.text,
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references.length > 0 ? { references } : {}),
    },
  };
}
