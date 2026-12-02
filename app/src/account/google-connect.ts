// The phone's side of tying a Google account to a buyer (docs/account.md, "Signing in with
// Google"). A Google account with no phone yet is shown a code; the text that carries it may come
// from a phone that is not its owner's, since a code on a page can be read out or forwarded to
// another person (RFC 8628, section 5.4, "Remote Phishing"). So the text ties nothing: the router
// only records that it carried the code (recordGoogleQuestion), and this gate asks the phone, in
// fixed words that name the Google account, to reply YES. Only that phone's whole-message YES,
// while the question is live, ties the account to the buyer, as WhatsApp's main phone confirms a
// device it is told the name of before it is linked.
//
// google_accounts has no grant for the run role, so every read and write here is the owner's, in
// its own transaction, and renews the event's hold first (rule 7), as the opt-out gate's write
// does. Every query names the customer itself: row security does not apply to the owner. The
// gate decides from rows its own action does not flip, or from the texts it keyed from the
// event's id, so a second try of the event gives the same answer (src/agent/gates.ts).

import { and, eq, gt, isNotNull, isNull, ne } from "drizzle-orm";
import type { ActionRow } from "../actions/outbox.js";
import type { GateAnswer, GateDeps, MessageGate } from "../agent/gates.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { wholeMessage } from "../billing/allowance.js";
import { PASS_END_YES_WORDS } from "../billing/pass-end-gate.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { googleAccounts } from "../db/schema.js";
import { type Claim, renewClaim, systemRun } from "../db/scope.js";
import { GOOGLE_QUESTION_LIFE_MS, lockGoogleAccounts } from "./google-store.js";
import { claimSignUpWithTime } from "./signups.js";
import { isSignUpTextOnly } from "./welcome.js";

/**
 * The question on the phone, with the Google account's address put in by code from the account's
 * row and never from the text. It names the account so that a person who was handed someone
 * else's code can see it is not theirs. Fixed wording, for the owner to approve.
 */
export function googleQuestionText(email: string): string {
  return `Reply YES to connect the Google account ${email} to this number, so that you can open your Ambaron account on the website with it. If that is not your Google account, do not reply YES.`;
}

/** The answer to a YES that tied the Google account. Fixed wording, for the owner to approve. */
export const GOOGLE_CONNECTED_TEXT =
  "Connected. You can now sign in on the Ambaron website with Google.";

/**
 * Sent in place of the question, or in answer to the YES, when this number's account already
 * has a Google account: one customer has one Google account (google_accounts_customer). Fixed
 * wording, for the owner to approve.
 */
export const GOOGLE_ALREADY_TEXT =
  "This number's Ambaron account already signs in with another Google account. To change it, sign in on the website and disconnect that one first.";

/** Why a try of the gate failed: the question was still being sent by another worker. */
export const GOOGLE_QUESTION_IN_FLIGHT =
  "the question that names the Google account is still being sent by another worker";

/** The key of the question one event's code asks. */
export function googleQuestionKey(eventId: string): string {
  return idempotencyKey("google.question", eventId);
}

/** The key of the "already" line one event is answered with, a code's or a YES's. */
export function googleAlreadyKey(eventId: string): string {
  return idempotencyKey("google.already", eventId);
}

/** The key of the "connected" line the YES that tied the account is answered with. */
export function googleConnectedKey(eventId: string): string {
  return idempotencyKey("google.connected", eventId);
}

/** The columns of the question, cleared together. */
const NO_QUESTION = {
  askedCustomerId: null,
  askedUntil: null,
  askedEventId: null,
  askedSentAt: null,
} as const;

/**
 * For the router: takes a code-shaped word in a text from someone who is already a customer as a
 * Google account's code only, and uses it up. A typed sign-up's code is left unused, so it changes
 * nothing, as before. Returns the Google account's id. The caller holds the cap's lock, as for any
 * claim of a sign-up's row.
 */
export async function claimGoogleCode(
  tx: Tx,
  codeAsWritten: string,
  now: Date,
): Promise<string | undefined> {
  const claimed = await claimSignUpWithTime(tx, codeAsWritten, now, { googleOnly: true });
  return claimed?.googleAccountId ?? undefined;
}

/**
 * For the router, after the text's event is stored and in the same transaction: records that
 * the text carried this Google account's code, so that the gate asks this customer the question.
 * One conditional update, which writes nothing once the account has a customer (tied since its
 * code was shown). The latest question to a customer is the one that counts, so any other Google
 * account's question to them is cleared. The router takes neither the Google accounts' lock nor
 * the buyer's: the tie checks everything again under both.
 */
export async function recordGoogleQuestion(
  tx: Tx,
  input: { accountId: string; customerId: string; eventId: string; now: Date },
): Promise<boolean> {
  const asked = await tx
    .update(googleAccounts)
    .set({
      askedCustomerId: input.customerId,
      askedUntil: new Date(input.now.getTime() + GOOGLE_QUESTION_LIFE_MS),
      askedEventId: input.eventId,
      askedSentAt: null,
    })
    .where(and(eq(googleAccounts.id, input.accountId), isNull(googleAccounts.customerId)))
    .returning({ id: googleAccounts.id });
  if (asked.length === 0) {
    return false;
  }
  await tx
    .update(googleAccounts)
    .set(NO_QUESTION)
    .where(
      and(
        eq(googleAccounts.askedCustomerId, input.customerId),
        ne(googleAccounts.id, input.accountId),
      ),
    );
  return true;
}

/** Whether a stored message is a whole-message YES: the same short list the pass's question takes. */
export function isGoogleYes(body: string): boolean {
  return PASS_END_YES_WORDS.includes(wholeMessage(body));
}

type Asked = { action: ActionRow; question: boolean } | undefined;

/**
 * The gate. Asked after the opt-out, welcome and help gates, and before the Buying Pass's end
 * gate (src/app.ts). The welcome gate also asks it, after the welcome and the contact card, when
 * it handles a first text that is the sign-up text alone, since no later gate runs then.
 */
export function googleConnectGate(deps: GateDeps & { db: Db }): MessageGate {
  return {
    name: "google_connect",
    async check(input): Promise<GateAnswer> {
      const customerId = input.scope.customerId;
      const claim = input.scope.claim;
      const asked = await askFor(deps, { customerId, claim, input });
      if (asked) {
        await deps.outbox.dispatch(input.scope, asked.action.id);
        // Read back from the stored action, as the welcome gate does, so a retry answers the same.
        const after = await input.scope.run((tx) =>
          deps.outbox.findByKey(tx, asked.action.idempotencyKey),
        );
        if (after?.status === "approved" || after?.status === "sending") {
          // Another worker holds the send. Answering now would leave the question unmarked as
          // sent, and a YES to it would tie nothing, so this try fails and is asked again.
          throw new Error(GOOGLE_QUESTION_IN_FLIGHT);
        }
        if (asked.question && after?.status === "sent") {
          await markSent(deps.db, {
            eventId: input.eventId,
            customerId,
            claim,
            now: deps.clock.now(),
          });
        }
        // The prepared sign-up text says nothing more, so nothing more is owed. A refused or
        // unknown question is not sent again: the buyer loads the website's page for a new code.
        return isSignUpTextOnly(input.message.body) ? "handled" : "go_on";
      }
      if (!isGoogleYes(input.message.body)) {
        return "go_on";
      }
      const answer = await answerYes(deps, { customerId, claim, input });
      if (!answer) {
        // No live question: the YES is the next gate's, or the model's.
        return "go_on";
      }
      await deps.outbox.dispatch(input.scope, answer.id);
      return "handled";
    },
  };
}

/**
 * The question this event's text asks, recorded once, or the "already" line in its place; or
 * undefined when the text carried no live Google code. Found again on a second try by its key,
 * whatever has become of the account since.
 */
async function askFor(
  deps: GateDeps & { db: Db },
  input: {
    customerId: string;
    claim: Claim | undefined;
    input: { eventId: string; message: { conversationId: string } };
  },
): Promise<Asked> {
  const { eventId, message } = input.input;
  return systemRun(deps.db, async (tx): Promise<Asked> => {
    if (input.claim) {
      await renewClaim(tx, input.claim);
    }
    // Nearly every text carries no code. Read first, with no lock, whether this event has
    // anything here (a question the router recorded, or a line an earlier try keyed from it), so
    // that the one lock of all Google accounts is taken only for a text that did carry a code.
    const [recorded] = await tx
      .select({ id: googleAccounts.id })
      .from(googleAccounts)
      .where(eq(googleAccounts.askedEventId, eventId))
      .limit(1);
    if (
      !recorded &&
      !(await deps.outbox.findByKey(tx, googleQuestionKey(eventId))) &&
      !(await deps.outbox.findByKey(tx, googleAlreadyKey(eventId)))
    ) {
      return undefined;
    }
    // The tie's order, so the answer reads what a tie would.
    await lockGoogleAccounts(tx);
    await lockCustomer(tx, input.customerId);
    const question = await deps.outbox.findByKey(tx, googleQuestionKey(eventId));
    if (question) {
      return { action: question, question: true };
    }
    const already = await deps.outbox.findByKey(tx, googleAlreadyKey(eventId));
    if (already) {
      return { action: already, question: false };
    }
    const now = deps.clock.now();
    const [account] = await tx
      .select({
        id: googleAccounts.id,
        email: googleAccounts.email,
        until: googleAccounts.askedUntil,
      })
      .from(googleAccounts)
      .where(
        and(
          eq(googleAccounts.askedEventId, eventId),
          eq(googleAccounts.askedCustomerId, input.customerId),
          isNull(googleAccounts.customerId),
        ),
      )
      .limit(1);
    if (!account) {
      return undefined;
    }
    if (!account.until || account.until <= now) {
      // Run so late that the question could no longer be answered: nothing is asked.
      await tx
        .update(googleAccounts)
        .set(NO_QUESTION)
        .where(and(eq(googleAccounts.id, account.id), eq(googleAccounts.askedEventId, eventId)));
      return undefined;
    }
    if (await hasGoogle(tx, input.customerId)) {
      await tx
        .update(googleAccounts)
        .set(NO_QUESTION)
        .where(and(eq(googleAccounts.id, account.id), eq(googleAccounts.askedEventId, eventId)));
      return {
        action: await recordLine(deps, tx, {
          customerId: input.customerId,
          conversationId: message.conversationId,
          key: googleAlreadyKey(eventId),
          body: GOOGLE_ALREADY_TEXT,
          why: "the fixed line that this number's account already has a Google account",
        }),
        question: false,
      };
    }
    return {
      action: await recordLine(deps, tx, {
        customerId: input.customerId,
        conversationId: message.conversationId,
        key: googleQuestionKey(eventId),
        body: googleQuestionText(account.email),
        why: "the fixed question that names the Google account the buyer's text carried a code of",
      }),
      question: true,
    };
  });
}

/** Marks the question confirmed sent, only while it is still this event's. */
async function markSent(
  db: Db,
  input: { eventId: string; customerId: string; claim: Claim | undefined; now: Date },
): Promise<void> {
  await systemRun(db, async (tx) => {
    if (input.claim) {
      await renewClaim(tx, input.claim);
    }
    await tx
      .update(googleAccounts)
      .set({ askedSentAt: input.now })
      .where(
        and(
          eq(googleAccounts.askedEventId, input.eventId),
          eq(googleAccounts.askedCustomerId, input.customerId),
          isNull(googleAccounts.customerId),
          isNull(googleAccounts.askedSentAt),
        ),
      );
  });
}

/**
 * The YES: ties the Google account the live question to this customer names, under the Google
 * accounts' lock and then the buyer's, and records the "connected" line; or the "already" line
 * when the customer has a Google account by now. Undefined when no question to them is live.
 */
async function answerYes(
  deps: GateDeps & { db: Db },
  input: {
    customerId: string;
    claim: Claim | undefined;
    input: { eventId: string; message: { conversationId: string } };
  },
): Promise<ActionRow | undefined> {
  const { eventId, message } = input.input;
  return systemRun(deps.db, async (tx) => {
    if (input.claim) {
      await renewClaim(tx, input.claim);
    }
    await lockGoogleAccounts(tx);
    await lockCustomer(tx, input.customerId);
    // A second try of the YES finds the line its first try recorded with the tie.
    const done =
      (await deps.outbox.findByKey(tx, googleConnectedKey(eventId))) ??
      (await deps.outbox.findByKey(tx, googleAlreadyKey(eventId)));
    if (done) {
      return done;
    }
    const now = deps.clock.now();
    const [account] = await tx
      .select({ id: googleAccounts.id })
      .from(googleAccounts)
      .where(
        and(
          eq(googleAccounts.askedCustomerId, input.customerId),
          gt(googleAccounts.askedUntil, now),
          isNotNull(googleAccounts.askedSentAt),
          isNull(googleAccounts.customerId),
        ),
      )
      .limit(1);
    if (!account) {
      return undefined;
    }
    if (await hasGoogle(tx, input.customerId)) {
      await tx.update(googleAccounts).set(NO_QUESTION).where(eq(googleAccounts.id, account.id));
      return recordLine(deps, tx, {
        customerId: input.customerId,
        conversationId: message.conversationId,
        key: googleAlreadyKey(eventId),
        body: GOOGLE_ALREADY_TEXT,
        why: "the fixed line that this number's account already has a Google account",
      });
    }
    const tied = await tx
      .update(googleAccounts)
      .set({
        customerId: input.customerId,
        connectedAt: now,
        connectedEventId: eventId,
        ...NO_QUESTION,
      })
      .where(and(eq(googleAccounts.id, account.id), isNull(googleAccounts.customerId)))
      .returning({ id: googleAccounts.id });
    if (tied.length === 0) {
      return undefined;
    }
    return recordLine(deps, tx, {
      customerId: input.customerId,
      conversationId: message.conversationId,
      key: googleConnectedKey(eventId),
      body: GOOGLE_CONNECTED_TEXT,
      why: "the fixed line that the buyer's YES connected their Google account",
    });
  });
}

async function hasGoogle(tx: Tx, customerId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: googleAccounts.id })
    .from(googleAccounts)
    .where(eq(googleAccounts.customerId, customerId))
    .limit(1);
  return row !== undefined;
}

/** One of this gate's fixed texts, in answer to the buyer's own text: a notice, not unasked. */
async function recordLine(
  deps: GateDeps,
  tx: Tx,
  input: { customerId: string; conversationId: string; key: string; body: string; why: string },
): Promise<ActionRow> {
  const { action } = await deps.outbox.record(tx, {
    customerId: input.customerId,
    kind: "message.send",
    idempotencyKey: input.key,
    payload: { conversationId: input.conversationId, body: input.body, notice: true },
    status: "approved",
    grant: allowMessageToCustomer(input.why),
  });
  return action;
}
