// The phone's side of tying a Google account to a buyer (docs/account.md, "Signing in with
// Google"). A Google account with no phone yet is shown a code; the text that carries it may come
// from a phone that is not its owner's, since a code on a page can be read out or forwarded to
// another person (RFC 8628, section 5.4, "Remote Phishing"). So the text ties nothing: the router
// only records that it carried the code (recordGoogleQuestion), and this gate asks the phone, in
// fixed words that name the Google account, to reply YES. Only that phone's whole-message YES,
// while the question is live, ties the account to the buyer, as WhatsApp's main phone confirms a
// device it is told the name of before it is linked. A YES counts for the question only by the
// tests the Buying Pass's gate holds its own question to: the question went out and was not
// reported undelivered, the YES was received after it and in its time, and no other text of ours
// went out between, so a YES meant for another text never ties an account.
//
// google_accounts has no grant for the run role, so every read and write here is the owner's, in
// its own transaction, and renews the event's hold first (rule 7), as the opt-out gate's write
// does. Every query names the customer itself: row security does not apply to the owner. The
// gate decides from rows its own action does not flip, or from the texts it keyed from the
// event's id, so a second try of the event gives the same answer (src/agent/gates.ts).

import { and, eq, gt, isNotNull, isNull, ne, type SQL, sql } from "drizzle-orm";
import type { ActionRow } from "../actions/outbox.js";
import type { GateAnswer, GateDeps, GateInput, MessageGate } from "../agent/gates.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { wholeMessage } from "../billing/allowance.js";
import { PASS_END_YES_WORDS } from "../billing/pass-end-gate.js";
import { anotherTextBetween } from "../billing/pass-store.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockArrival, lockCustomer } from "../db/queries.js";
import { customerIdentities, events, webAccounts, webSessions } from "../db/schema.js";
import { type Claim, customerScope, renewClaimForBuyer, systemRun } from "../db/scope.js";
import { isClosing } from "../deletion/closing.js";
import { isBare, removeBareCustomer } from "./account-customer.js";
import { accountAddress } from "./account-types.js";
import { GOOGLE_QUESTION_LIFE_MS, lockGoogleAccounts } from "./google-store.js";
import { foldPhoneCustomer, isFoldable } from "./phone-fold.js";
import { claimSignUpWithTime, expireGoogleCodes } from "./signups.js";
import { lockCap } from "./waitlist.js";
import { isSignUpTextOnly, welcomeKey } from "./welcome.js";

/**
 * The question on the phone, with the account's address (accountAddress: the address a mailed
 * code proved, else the Google account's) put in by code from the account's row and never from the
 * text. One wording for an account opened by Google and one opened by a mailed code. It names the
 * account so that a person who was handed someone else's code can see it is not theirs. Fixed
 * wording, for the owner to approve. The name keeps "google" because the stored action keys do.
 */
export function googleQuestionText(email: string): string {
  return `Reply YES to connect the Ambaron account signed in as ${email} to this number, so that you can open your account on the website. If that is not your address, do not reply YES.`;
}

/** The answer to a YES that tied the account. Fixed wording, for the owner to approve. */
export const GOOGLE_CONNECTED_TEXT =
  "Connected. You can now open your Ambaron account on the website.";

/**
 * Sent in place of the question, or in answer to the YES, when this number's account already
 * has a sign-in on the website: one customer has one web account (google_accounts_customer).
 * Fixed wording, for the owner to approve.
 */
export const GOOGLE_ALREADY_TEXT =
  "This number's Ambaron account already has a sign-in on the website. Sign in there to add another way.";

/**
 * Sent in place of the question, or in answer to the YES, when the number is another Ambaron
 * account's, one with searches, cars or a plan of its own: a number is never moved off an account
 * that holds anything (src/account/phone-fold.ts). Fixed wording, for the owner to approve.
 */
export const PHONE_TAKEN_TEXT =
  "This number is already on another Ambaron account, so it was not connected. To use that account, sign in on the website with this number.";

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

/** The key of the "taken" line one event is answered with, a code's or a YES's. */
export function phoneTakenKey(eventId: string): string {
  return idempotencyKey("google.taken", eventId);
}

/**
 * An account with no phone yet: its customer (its own, or none on a row from before drizzle/0062)
 * has no phone identity. Only such an account's code asks a question, and only such an account is
 * tied by a YES.
 */
const accountHasNoPhone: SQL = sql`not exists (select 1 from ${customerIdentities} where ${customerIdentities.customerId} = ${webAccounts.customerId} and ${customerIdentities.kind} = 'phone')`;

/**
 * How a YES joins a number to an account (docs/account.md, "The phone's YES"), decided under the
 * caller's locks with the account's customer locked here:
 * - "tie": the account's customer holds nothing but the account (or the row has none, from before
 *   every account had one), so the account is moved onto the number's customer, as before, and its
 *   bare customer removed;
 * - "fold": the account's customer holds something (a pass, a search, a car) and the number's is
 *   provisional, so the number's customer is folded into the account's (src/account/phone-fold.ts);
 * - "taken": both hold something, so nothing is joined;
 * - undefined: the account's customer is closing.
 */
async function joinWay(
  tx: Tx,
  account: { customerId: string | null },
  numberCustomerId: string,
): Promise<"tie" | "fold" | "taken" | undefined> {
  if (account.customerId === null) {
    return "tie";
  }
  await lockCustomer(tx, account.customerId);
  if (await isClosing(tx, account.customerId)) {
    return undefined;
  }
  if (await isBare(tx, account.customerId)) {
    return "tie";
  }
  return (await isFoldable(tx, numberCustomerId)) ? "fold" : "taken";
}

/** The columns of the question, cleared together. */
const NO_QUESTION = {
  askedCustomerId: null,
  askedUntil: null,
  askedEventId: null,
  askedSessionId: null,
} as const;

/** A Google account's code a text used up: the account, and the session whose page showed it. */
export interface ClaimedGoogleCode {
  accountId: string;
  sessionId: string | null;
}

/**
 * For the router: takes a code-shaped word in a text from someone who is already a customer as a
 * Google account's code only, and uses it up. A typed sign-up's code is left unused, so it changes
 * nothing, as before. The caller holds the cap's lock, as for any claim of a sign-up's row.
 */
export async function claimGoogleCode(
  tx: Tx,
  codeAsWritten: string,
  now: Date,
): Promise<ClaimedGoogleCode | undefined> {
  const claimed = await claimSignUpWithTime(tx, codeAsWritten, now, { googleOnly: true });
  return claimed?.accountId
    ? { accountId: claimed.accountId, sessionId: claimed.webSessionId }
    : undefined;
}

/**
 * For the router, after the text's event is stored and in the same transaction: records that
 * the text carried this Google account's code, so that the gate asks this customer the question,
 * and which session's page showed the code, the one session the tie keeps. One conditional
 * update, which writes nothing once the account has a customer (tied since its code was shown).
 * The latest question to a customer is the one that counts, so any other Google account's question
 * to them is cleared. The router takes neither the Google accounts' lock nor the buyer's: the tie
 * checks everything again under both. The router holds the cap's lock here, and every step that
 * writes an account's row and changes a live code's row (the two ties, Disconnect, the sweep)
 * takes the cap's lock first, so none of them can be holding an account's row while it waits for
 * the code's row this ingest claimed. The question (askFor) changes no code's row, and the
 * deletion's last step changes only rows an ingest cannot hold (removeAccountRows says why).
 */
export async function recordGoogleQuestion(
  tx: Tx,
  input: {
    accountId: string;
    customerId: string;
    eventId: string;
    sessionId: string | null;
    now: Date;
  },
): Promise<boolean> {
  const asked = await tx
    .update(webAccounts)
    .set({
      askedCustomerId: input.customerId,
      askedUntil: new Date(input.now.getTime() + GOOGLE_QUESTION_LIFE_MS),
      askedEventId: input.eventId,
      askedSessionId: input.sessionId,
    })
    .where(
      and(
        eq(webAccounts.id, input.accountId),
        accountHasNoPhone,
        // An account is never asked about from its own customer.
        sql`${webAccounts.customerId} is distinct from ${input.customerId}::uuid`,
      ),
    )
    .returning({ id: webAccounts.id });
  if (asked.length === 0) {
    return false;
  }
  await tx
    .update(webAccounts)
    .set(NO_QUESTION)
    .where(
      and(eq(webAccounts.askedCustomerId, input.customerId), ne(webAccounts.id, input.accountId)),
    );
  return true;
}

/** Whether a stored message is a whole-message YES: the same short list the pass's question takes. */
export function isGoogleYes(body: string): boolean {
  return PASS_END_YES_WORDS.includes(wholeMessage(body));
}

/**
 * What this event's text asks: the question or the "already" line, and whether to send it now. A
 * question found still unsent on a second try is not sent once it can no longer be answered.
 */
type Asked =
  | {
      action: ActionRow;
      send: boolean;
      /**
       * The number's customer is provisional (isFoldable): a number that has only ever texted a
       * code. The code's text is then settled here whatever else it said, since such a number may
       * not text Ambaron yet and the question is all it is owed.
       */
      provisional: boolean;
    }
  | undefined;

/**
 * The gate. Asked after the opt-out, welcome and help gates, and before the Buying Pass's end
 * gate (src/app.ts). The welcome gate also asks it, after the welcome and the contact card, when
 * its welcome to a first text that is the sign-up text alone went out, since no later gate runs
 * then.
 */
export function googleConnectGate(deps: GateDeps & { db: Db }): MessageGate {
  return {
    name: "google_connect",
    async check(input): Promise<GateAnswer> {
      const customerId = input.scope.customerId;
      const claim = input.scope.claim;
      const asked = await askFor(deps, { customerId, claim, input });
      if (asked) {
        if (asked.send) {
          await deps.outbox.dispatch(input.scope, asked.action.id);
          // Read back from the stored action, as the welcome gate does, so a retry answers the
          // same. While another worker holds the send, this try fails and is asked again, so the
          // buyer's next text is run only once the question's outcome is known.
          const after = await input.scope.run((tx) =>
            deps.outbox.findByKey(tx, asked.action.idempotencyKey),
          );
          if (after?.status === "approved" || after?.status === "sending") {
            throw new Error(GOOGLE_QUESTION_IN_FLIGHT);
          }
        }
        // A refused or unknown question is not sent again: the buyer loads the website's page
        // for a new code.
        // A YES that was asked the question again (answerYes) is settled by it on a second try too.
        return asked.provisional ||
          isGoogleYes(input.message.body) ||
          (await answerForCode(deps, input))
          ? "handled"
          : "go_on";
      }
      if (!isGoogleYes(input.message.body)) {
        return "go_on";
      }
      const answer = await answerYes(deps, { customerId, claim, input });
      if (!answer) {
        // No live question: the YES is the next gate's, or the model's.
        return "go_on";
      }
      // A YES that folded the number into the account's customer recorded its line for that
      // customer, and the event is that customer's now: the line is sent in its scope, under the
      // same claim (renewed by the event's id).
      const scope =
        answer.customerId === input.scope.customerId
          ? input.scope
          : customerScope(deps.db, answer.customerId, claim);
      await deps.outbox.dispatch(scope, answer.id);
      return "handled";
    },
  };
}

/**
 * Whether the text that carried the code is settled here: only the prepared sign-up text, which
 * says nothing more, and not when this event's welcome is on record and did not go out (refused,
 * or ended unsent). Then the model answers the first text itself, as rule 13 has it. Read from the
 * stored message and the welcome's stored outcome, so a second try answers the same.
 */
async function answerForCode(deps: GateDeps, input: GateInput): Promise<boolean> {
  if (!isSignUpTextOnly(input.message.body)) {
    return false;
  }
  const welcome = await input.scope.run((tx) =>
    deps.outbox.findByKey(tx, welcomeKey(input.eventId)),
  );
  return !welcome || welcome.status === "sent" || welcome.status === "unknown";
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
    // Nearly every text carries no code. Read first, with no lock and without touching the
    // event's row, whether this event has anything here (a question the router recorded, or a
    // line an earlier try keyed from it), so that the claim is renewed and the one lock of all
    // Google accounts is taken only for a text that did carry a code.
    const [recorded] = await tx
      .select({ id: webAccounts.id })
      .from(webAccounts)
      .where(eq(webAccounts.askedEventId, eventId))
      .limit(1);
    if (
      !recorded &&
      !(await deps.outbox.findByKey(tx, googleQuestionKey(eventId))) &&
      !(await deps.outbox.findByKey(tx, googleAlreadyKey(eventId))) &&
      !(await deps.outbox.findByKey(tx, phoneTakenKey(eventId)))
    ) {
      return undefined;
    }
    // The tie's order, so the answer reads what a tie would: every Google account, then the
    // buyer. The claim is renewed after the buyer's lock and never before it, the one order
    // the deletion's door keeps (renewClaimForBuyer takes the buyer's lock itself).
    await lockGoogleAccounts(tx);
    if (input.claim) {
      await renewClaimForBuyer(tx, input.customerId, input.claim);
    } else {
      await lockCustomer(tx, input.customerId);
    }
    const now = deps.clock.now();
    const provisional = await isFoldable(tx, input.customerId);
    const question = await deps.outbox.findByKey(tx, googleQuestionKey(eventId));
    if (question) {
      if (question.status !== "approved") {
        return { action: question, send: true, provisional };
      }
      // Recorded and never sent (a try that stopped before its dispatch). Sent now only while it
      // can still be answered: still this account's latest question to this buyer, in its time,
      // and the account still has no phone. Otherwise it is left unsent here.
      const [live] = await tx
        .select({ id: webAccounts.id })
        .from(webAccounts)
        .where(
          and(
            eq(webAccounts.askedEventId, eventId),
            eq(webAccounts.askedCustomerId, input.customerId),
            accountHasNoPhone,
            gt(webAccounts.askedUntil, now),
          ),
        )
        .limit(1);
      return { action: question, send: live !== undefined, provisional };
    }
    const answered =
      (await deps.outbox.findByKey(tx, googleAlreadyKey(eventId))) ??
      (await deps.outbox.findByKey(tx, phoneTakenKey(eventId)));
    if (answered) {
      return { action: answered, send: true, provisional };
    }
    const [account] = await tx
      .select({
        id: webAccounts.id,
        customerId: webAccounts.customerId,
        provedEmail: webAccounts.provedEmail,
        googleEmail: webAccounts.googleEmail,
        until: webAccounts.askedUntil,
      })
      .from(webAccounts)
      .where(
        and(
          eq(webAccounts.askedEventId, eventId),
          eq(webAccounts.askedCustomerId, input.customerId),
          accountHasNoPhone,
        ),
      )
      .limit(1);
    // The account's address as every page names it (accountAddress), for either kind of account.
    const email = account ? accountAddress(account) : undefined;
    if (!account || email === undefined) {
      return undefined;
    }
    if (!account.until || account.until <= now) {
      // Run so late that the question could no longer be answered: nothing is asked.
      await tx
        .update(webAccounts)
        .set(NO_QUESTION)
        .where(and(eq(webAccounts.id, account.id), eq(webAccounts.askedEventId, eventId)));
      return undefined;
    }
    if (await hasGoogle(tx, input.customerId)) {
      await tx
        .update(webAccounts)
        .set(NO_QUESTION)
        .where(and(eq(webAccounts.id, account.id), eq(webAccounts.askedEventId, eventId)));
      return {
        action: await recordLine(deps, tx, {
          customerId: input.customerId,
          conversationId: message.conversationId,
          key: googleAlreadyKey(eventId),
          body: GOOGLE_ALREADY_TEXT,
          why: "the fixed line that this number's account already has a Google account",
        }),
        send: true,
        provisional,
      };
    }
    const way = await joinWay(tx, account, input.customerId);
    if (way === undefined || way === "taken") {
      // A YES could join nothing: the account is closing, or the number is another account's.
      await tx
        .update(webAccounts)
        .set(NO_QUESTION)
        .where(and(eq(webAccounts.id, account.id), eq(webAccounts.askedEventId, eventId)));
      if (way === undefined) {
        return undefined;
      }
      return {
        action: await recordLine(deps, tx, {
          customerId: input.customerId,
          conversationId: message.conversationId,
          key: phoneTakenKey(eventId),
          body: PHONE_TAKEN_TEXT,
          why: "the fixed line that this number is already another Ambaron account's",
        }),
        send: true,
        provisional,
      };
    }
    return {
      action: await recordLine(deps, tx, {
        customerId: input.customerId,
        conversationId: message.conversationId,
        key: googleQuestionKey(eventId),
        body: googleQuestionText(email),
        why: "the fixed question that names the Google account the buyer's text carried a code of",
      }),
      send: true,
      provisional,
    };
  });
}

/**
 * The YES: ties the Google account the live question to this customer names, under the cap's lock,
 * the Google accounts' lock and then the buyer's, and records the "connected" line; or the "already" line
 * when the customer has a Google account by now. Undefined when the YES does not answer that
 * question: by the Buying Pass's own tests for its question (answerEndQuestion in
 * src/billing/pass-store.ts), the question's own action was sent and not reported undelivered, the
 * YES was received at or after it went out and before the question's time ran out, and no other
 * text of ours went out between them (anotherTextBetween). So the YES goes to whichever question
 * Ambaron sent last, and a YES received while the question was still on its way, or meant for a
 * newer text, ties nothing.
 *
 * At the tie the account's other sessions end, and only the one whose page showed the code this
 * phone texted stays signed in (asked_session_id): a browser that proved the Google account some
 * other day does not come into the buyer's account by a tie made elsewhere. The account's codes
 * that are left stop working.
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
    // Nearly every YES answers something else. Read first, with no lock and without touching
    // the event's row, whether this customer is being asked anything here or this event already
    // has a line of this gate's, so that the claim is renewed and the locks are taken only then.
    const [asking] = await tx
      .select({ id: webAccounts.id })
      .from(webAccounts)
      .where(eq(webAccounts.askedCustomerId, input.customerId))
      .limit(1);
    if (
      !asking &&
      !(await deps.outbox.findByKey(tx, googleConnectedKey(eventId))) &&
      !(await deps.outbox.findByKey(tx, googleAlreadyKey(eventId))) &&
      !(await deps.outbox.findByKey(tx, phoneTakenKey(eventId)))
    ) {
      return undefined;
    }
    // The cap's lock before the Google accounts' lock, as every step that changes a sign-up's row
    // takes it (CAP_LOCK in src/account/waitlist.ts): the tie writes the account's row and then
    // ends its codes, and a text's ingest claims a code's row under the cap's lock and then writes
    // the account's row, so without it each could hold the row the other waits for.
    await lockCap(tx);
    await lockGoogleAccounts(tx);
    if (input.claim) {
      await renewClaimForBuyer(tx, input.customerId, input.claim);
    } else {
      await lockCustomer(tx, input.customerId);
    }
    // A second try of the YES finds the line its first try recorded with the tie. After a fold
    // the event and the line are the account's customer's, which this try is run for now.
    const done =
      (await deps.outbox.findByKey(tx, googleConnectedKey(eventId))) ??
      (await deps.outbox.findByKey(tx, googleAlreadyKey(eventId))) ??
      (await deps.outbox.findByKey(tx, phoneTakenKey(eventId)));
    if (done) {
      return done;
    }
    const now = deps.clock.now();
    const [account] = await tx
      .select({
        id: webAccounts.id,
        customerId: webAccounts.customerId,
        askedEventId: webAccounts.askedEventId,
        askedUntil: webAccounts.askedUntil,
        askedSessionId: webAccounts.askedSessionId,
        provedEmail: webAccounts.provedEmail,
        googleEmail: webAccounts.googleEmail,
      })
      .from(webAccounts)
      .where(
        and(
          eq(webAccounts.askedCustomerId, input.customerId),
          isNotNull(webAccounts.askedEventId),
          accountHasNoPhone,
        ),
      )
      .limit(1);
    if (!account?.askedEventId || !account.askedUntil) {
      return undefined;
    }
    const question = await deps.outbox.findByKey(tx, googleQuestionKey(account.askedEventId));
    const [yes] = await tx
      .select({ receivedAt: events.receivedAt, payload: events.payload })
      .from(events)
      .where(and(eq(events.id, eventId), eq(events.customerId, input.customerId)))
      .limit(1);
    if (!question || question.customerId !== input.customerId || !yes) {
      return undefined;
    }
    const sentAt = question.sentAt;
    if (question.status !== "sent" || !sentAt || question.undeliveredAt) {
      return undefined;
    }
    // The same instant is taken as after, as the pass's gate takes it: the question's send is
    // recorded before a reply to it can be stored.
    if (yes.receivedAt < sentAt || yes.receivedAt >= account.askedUntil) {
      return undefined;
    }
    if (await anotherTextBetween(tx, input.customerId, question.id, sentAt, yes.receivedAt)) {
      return undefined;
    }
    // Arriving after the question is not enough: Linq delivers a text it recovered up to
    // LINQ_RECONCILED_MAX_AGE_MINUTES late as a live one, so a YES the buyer sent to something
    // else before the question went out can arrive after it. The YES counts only when the
    // provider's own sending time (MessageReceived.sentAt) is at or after the question's. One
    // with no time that can be read, or sent before the question, ties nothing, and the question
    // is asked again, keyed by this YES, which becomes the question the next YES answers.
    if (!sentAfter(yes.payload, sentAt)) {
      const email = accountAddress(account);

      if (email === undefined) {
        return undefined;
      }
      await tx
        .update(webAccounts)
        .set({
          askedEventId: eventId,
          askedUntil: new Date(now.getTime() + GOOGLE_QUESTION_LIFE_MS),
        })
        .where(
          and(eq(webAccounts.id, account.id), eq(webAccounts.askedEventId, account.askedEventId)),
        );
      return recordLine(deps, tx, {
        customerId: input.customerId,
        conversationId: message.conversationId,
        key: googleQuestionKey(eventId),
        body: googleQuestionText(email),
        why: "the fixed question asked again, since the YES was not sent after it by the provider's time",
      });
    }
    if (await hasGoogle(tx, input.customerId)) {
      await tx.update(webAccounts).set(NO_QUESTION).where(eq(webAccounts.id, account.id));
      return recordLine(deps, tx, {
        customerId: input.customerId,
        conversationId: message.conversationId,
        key: googleAlreadyKey(eventId),
        body: GOOGLE_ALREADY_TEXT,
        why: "the fixed line that this number's account already has a Google account",
      });
    }
    const way = await joinWay(tx, account, input.customerId);
    if (way === undefined) {
      return undefined;
    }
    if (way === "taken") {
      await tx.update(webAccounts).set(NO_QUESTION).where(eq(webAccounts.id, account.id));
      return recordLine(deps, tx, {
        customerId: input.customerId,
        conversationId: message.conversationId,
        key: phoneTakenKey(eventId),
        body: PHONE_TAKEN_TEXT,
        why: "the fixed line that this number is already another Ambaron account's",
      });
    }
    // Whose the account is from now on, and the thread its "connected" line goes in.
    let owner = input.customerId;
    let conversationId = message.conversationId;
    const sameCustomer =
      account.customerId === null
        ? isNull(webAccounts.customerId)
        : eq(webAccounts.customerId, account.customerId);
    if (way === "tie") {
      // The account's customer holds nothing but the account: the account moves onto the
      // number's customer, as an account with no customer always did, and its bare one goes.
      const tied = await tx
        .update(webAccounts)
        .set({
          customerId: input.customerId,
          connectedAt: now,
          connectedEventId: eventId,
          ...NO_QUESTION,
        })
        .where(and(eq(webAccounts.id, account.id), sameCustomer))
        .returning({ id: webAccounts.id });
      if (tied.length === 0) {
        return undefined;
      }
      if (account.customerId !== null) {
        await removeBareCustomer(tx, account.customerId);
      }
    } else {
      // The account's customer is the one that stays: the number's provisional customer is
      // folded into it, under the number's arrival lock, so no text of the number is being
      // stored under the provisional customer meanwhile (src/events/router.ts finds the number's
      // new customer when it finds the old one gone).
      const into = account.customerId;
      if (into === null) {
        throw new Error("a fold needs the account's customer");
      }
      await lockArrival(tx, input.customerId);
      // Every question asked of the number's customer ends first: asked_customer_id names it,
      // and the fold removes it.
      await tx
        .update(webAccounts)
        .set(NO_QUESTION)
        .where(eq(webAccounts.askedCustomerId, input.customerId));
      const moved = await foldPhoneCustomer(tx, { from: input.customerId, into });
      const tied = await tx
        .update(webAccounts)
        .set({ connectedAt: now, connectedEventId: eventId, ...NO_QUESTION })
        .where(and(eq(webAccounts.id, account.id), sameCustomer))
        .returning({ id: webAccounts.id });
      if (tied.length === 0) {
        throw new Error("the account changed while its customer was locked");
      }
      owner = into;
      conversationId = moved.get(message.conversationId) ?? conversationId;
    }
    // signups before web_sessions, the order the sweep takes them in, so the two cannot wait on
    // each other's rows.
    await expireGoogleCodes(tx, account.id, now);
    await tx
      .delete(webSessions)
      .where(
        and(
          eq(webSessions.accountId, account.id),
          account.askedSessionId ? ne(webSessions.id, account.askedSessionId) : undefined,
        ),
      );
    return recordLine(deps, tx, {
      customerId: owner,
      conversationId,
      key: googleConnectedKey(eventId),
      body: GOOGLE_CONNECTED_TEXT,
      why: "the fixed line that the buyer's YES connected their Google account",
    });
  });
}

/**
 * Whether a YES was sent at or after its question, by the provider's own sending time on the
 * stored event (MessageReceived.sentAt). No time, or one that cannot be read, is not after.
 */
function sentAfter(payload: Record<string, unknown>, questionSentAt: Date): boolean {
  const said = payload.sentAt;
  const at = typeof said === "string" ? Date.parse(said) : Number.NaN;
  return Number.isFinite(at) && at >= questionSentAt.getTime();
}

async function hasGoogle(tx: Tx, customerId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: webAccounts.id })
    .from(webAccounts)
    .where(eq(webAccounts.customerId, customerId))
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
