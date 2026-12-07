// The buyer's account on the website: sign-ups, sign-in links, sessions and accounts (one opened
// by "Continue with Google", one opened by a code mailed to an address, or one that holds both).
//
// This is the one file that reaches the three tables behind the website for the website's own
// pages, and google_accounts beside them (webAccounts in the code: the table keeps its first name
// while a deploy runs; src/account/google-connect.ts reaches it
// and signups too, for the question on the phone and the YES that ties a phone to a Google
// account). None of them has a grant for the run role, so every query here runs as the owner, through
// systemRun, and a link or a session is found by its hash before any customer is known.
// That is why this file is on the short list in test/architecture.test.ts. Nothing here is
// handed to a tool. One method, accountLink, is reached from the chat, through billing's
// PlanLinks: a fixed command or a plan tool can ask code to text the buyer a link to their
// account page, and the link is made here, sealed here and put into the text by the outbox, so
// no model run ever holds it (docs/account.md, rule 3).

import { timingSafeEqual } from "node:crypto";
import {
  type AnyColumn,
  and,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowSignInLink } from "../agent/policy.js";
import type { PlanSettings } from "../billing/entitlements.js";
import type { AccountLinkAnswer } from "../billing/types.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey, newToken, sha256Hex } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import {
  ensureCustomerConversation,
  lockCustomer,
  lockKey,
  setImprovementUse,
} from "../db/queries.js";
import {
  actions,
  customerIdentities,
  customers,
  type SessionVia,
  signinLinks,
  signups,
  webAccounts,
  webSessions,
} from "../db/schema.js";
import { type Claim, customerScope, renewClaimForBuyer, systemRun } from "../db/scope.js";
import { isClosing } from "../deletion/closing.js";
import { tellOwner } from "../owner/tell.js";
import type { Vault } from "../secrets/vault.js";
import { secretPlaceholder } from "../secrets/vault.js";
import { hasPhone, isBare, makeAccountCustomer, removeBareCustomer } from "./account-customer.js";
import {
  accountAddress,
  type EmailSignInAnswer,
  type PhoneStep,
  type ProveAnswer,
} from "./account-types.js";
import { type AccountFacts, readAccountView } from "./account-view.js";
import type { BuyerMailOutcome } from "./buyer-mail.js";
import {
  deleteEmailCodesFor,
  emailRequestIsOpen,
  recordEmailCodeMail,
  type StoredEmailCode,
  storeEmailCode,
  sweepEmailCodes,
  tryEmailCode,
} from "./email-codes.js";
import type { EmailIntent, EmailRedeemed } from "./email-types.js";
import { GOOGLE_CODE_LIFE_MS, GOOGLE_CODES_PER_DAY, lockGoogleAccounts } from "./google-store.js";
import type {
  GoogleAccountView,
  GoogleConnectAnswer,
  GoogleConnectSession,
  GoogleProof,
  GoogleSignInAnswer,
} from "./google-types.js";
import {
  cleanSignUpEmail,
  expireGoogleCodes,
  isGoogleSub,
  storeSignUp,
  sweepSignUps,
} from "./signups.js";
import {
  type CapSettings,
  listFromForm,
  lockCap,
  placesTaken,
  sweepWaitlist,
  waitlistRowsSince,
} from "./waitlist.js";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** How long a sign-in link works, counted from when it was asked for. */
export const LINK_LIFE_MINUTES = 10;
/** A link's text that has not gone out this long after it was asked for is not sent. */
const LINK_SEND_WITHIN_MS = 2 * MINUTE_MS;
export const LINKS_PER_HOUR = 3;
export const LINKS_PER_DAY = 10;
export const SESSION_LIFE_MS = 30 * DAY_MS;
export const SESSION_IDLE_MS = 14 * DAY_MS;
/**
 * How far in the future a session's making may seem and still count as recent: two servers' clocks
 * can differ by a little. A minute, and no more (Account.signedInWithin).
 */
export const SESSION_CLOCK_SKEW_MS = MINUTE_MS;
/** How often a session's last use is written down. Not on every page, to spare the writes. */
const SESSION_TOUCH_MS = 5 * MINUTE_MS;
/** Sign-ups one network address may make in a day, and all addresses together. */
export const SIGNUPS_PER_ADDRESS = 10;
export const SIGNUPS_IN_ALL = 2000;

/**
 * The keyed hash of a visitor's network address that the limits on sign-ups count by
 * (signups.address_hash). The Buying Pass's waitlist from the website keeps the same hash for its
 * own limits (docs/pass-waitlist.md), so one address is one hash on both.
 */
export function signUpAddressHash(vault: Pick<Vault, "keyedHash">, address: string): string {
  return vault.keyedHash("ambaron sign-up address", address);
}

/**
 * Which way asked for a sign-in link: the website's form, where anyone can type a buyer's number,
 * or the buyer's own text in the chat (accountLink). Each way is held to the limits on its own.
 */
export type LinkVia = "form" | "chat";

/** The name of the sealed value a sign-in link is kept under in a text's payload. */
const SIGNIN_LINK = "signin_link";

/** The words of the text that carries the link. Fixed, with the link put in at send time. */
export const SIGNIN_TEXT = `Your Ambaron sign-in link: ${secretPlaceholder(SIGNIN_LINK)} It works once and expires in ${LINK_LIFE_MINUTES} minutes. If you did not ask for it, ignore this text.`;

/**
 * The text that carries a sign-in link to the account page when the buyer asks in the chat to
 * cancel their plan or change their card (docs/billing.md, rule 11). Billing's texts are in
 * src/billing/wording.ts, which exports this one too. It is written here, beside SIGNIN_TEXT,
 * because it is a sign-in text like that one, with the same placeholder and the same minutes:
 * this file uses it, so were it written there, each file would import the other, and the
 * minutes could be read before they were set.
 */
export const MANAGE_PLAN_TEXT = `You can change your card or cancel your plan on your account page. Sign in here: ${secretPlaceholder(SIGNIN_LINK)} The link works once and expires in ${LINK_LIFE_MINUTES} minutes.`;

/**
 * The text that carries a sign-in link to the account page when the buyer texts "delete my data"
 * (src/account/delete-command.ts; docs/account.md, rule 3). Nothing is deleted in the chat: the
 * buyer deletes on the page, after a fresh sign-in, which this link is.
 */
export const DELETE_DATA_TEXT = `You can delete your data on your account page. Sign in here: ${secretPlaceholder(SIGNIN_LINK)} The link works once and expires in ${LINK_LIFE_MINUTES} minutes.`;

/** Which of the chat's two sign-in texts `accountLink` records: managing a plan, or deleting. */
export type AccountLinkText = "plan" | "delete";

/**
 * What asking for a fresh sign-in from the delete page came to (Account.deleteSignIn), read from
 * what the outbox recorded for the text: it was sent, or is still on its way or of unknown outcome
 * ("sent"); the texting provider definitely refused it, or it was ended unsent ("not_sent"); the
 * chat's sign-in limits are reached for now; or the buyer is not one a link may go to (their
 * deletion has closed the door); or the buyer has no phone to text a link to ("no_phone": an
 * account opened on the website alone, whose fresh sign-in is the website's own).
 */
export type DeleteSignIn = "sent" | "not_sent" | "limit" | "not_found" | "no_phone";

/**
 * Where a texted sign-in link points. A path of its own that no shop's address has, so
 * that the filter which removes a pasted sign-in link from the buyer's texts (src/secrets/redact.ts,
 * which spells this path out) can never take a shop's link for one.
 */
export const SIGNIN_LINK_PATH = "/sign-in-link";

/** A token or a session's secret as newToken makes it: 32 random bytes, base64url. */
const SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export interface AccountDeps {
  db: Db;
  clock: Clock;
  vault: Vault;
  outbox: Outbox;
  /** Where the pages are served, such as https://ambaron.example. */
  baseUrl: string;
  /** The sign-up cap's settings (docs/signup-cap.md). With none, or no SIGNUP_CAP, there is no cap. */
  cap?: CapSettings | undefined;
  /** The settings the plans are made from, for the account page's plan and its limits. */
  plans: PlanSettings;
  /**
   * Whether "Continue with Google" is on: both GOOGLE_ settings are given. Off, the account
   * page's Sign-in row is "off" (googleAccountOf).
   */
  googleEnabled?: boolean | undefined;
}

/**
 * A buyer's session: one a texted link started, or one an account tied to them started (by
 * "Continue with Google" or by a mailed code).
 */
export interface Session {
  /** The session row's own id: what a Google connect is bound to (docs/account.md). */
  id: string;
  customerId: string;
  /** What every form on a signed-in page must carry back. */
  formToken: string;
  /** How the session was started (sessionVia). */
  via: SessionVia;
  /** True exactly when `via` is "link": a texted link's tap started this session. */
  byTextedLink: boolean;
  /**
   * When the session was made: by the tap on a texted link, by "Continue with Google" or by a
   * mailed code, so this is when the buyer last signed in. "Delete my data" asks for one made in
   * the last minutes.
   */
  signedInAt: Date;
}

/**
 * Who a session cookie names: always a buyer, since every account has a customer from the moment
 * it is made (docs/account.md, "Every account has a customer"). An account made before that, with
 * no customer, opens nothing: it signs in again, and the sign-in gives it its customer.
 */
export type Visitor = {
  kind: "buyer";
  session: Session;
  /** The account the session names, for a session Google or a mailed code started. */
  accountId?: string | undefined;
};

/**
 * How a session was started, read from its row: its `via`, or for a row the server of the version
 * before this one wrote, which writes none, "link" when it names a customer and "google" otherwise,
 * which is true of every row that version writes (drizzle/0044_web_accounts_rights.sql).
 */
export function sessionVia(row: { via: SessionVia | null; customerId: string | null }): SessionVia {
  return row.via ?? (row.customerId !== null ? "link" : "google");
}

export type SignUpResult =
  | { ok: true; code: string }
  | { ok: false; reason: "email" | "limit" }
  /**
   * Every place under SIGNUP_CAP is taken, so the address is on the waitlist. The token is for
   * the waitlist page's state form, and is kept nowhere.
   */
  | { ok: false; reason: "full"; stateToken: string };

/**
 * Ends every web session of one customer and removes their sign-in links, in the caller's owner
 * transaction: the deletion's door (docs/deletion.md, docs/account.md). The links go first, so a
 * tap on one that is being redeemed at this moment has committed its session before the sessions
 * are ended, and that session is ended too. The sessions of their account (Google's or a mailed
 * code's) are ended with the ones a texted link started: such a session names the account and no
 * customer. The account's row is locked first, so a sign-in in flight, which holds it, has committed
 * its session before the sessions are ended, and that one is ended too.
 */
export async function endEverySession(tx: Tx, customerId: string, now: Date): Promise<void> {
  await tx.delete(signinLinks).where(eq(signinLinks.customerId, customerId));
  const google = (
    await tx
      .select({ id: webAccounts.id })
      .from(webAccounts)
      .where(eq(webAccounts.customerId, customerId))
      .for("update")
  ).map((row) => row.id);
  await tx
    .update(webSessions)
    .set({ endedAt: now })
    .where(
      and(
        isNull(webSessions.endedAt),
        google.length > 0
          ? or(eq(webSessions.customerId, customerId), inArray(webSessions.accountId, google))
          : eq(webSessions.customerId, customerId),
      ),
    );
}

/**
 * Removes what the website holds of one customer, in the caller's owner transaction: the
 * deletion's last step (docs/deletion.md). In this order:
 * - their sign-in links, and the sessions a texted link started, which name the customer;
 * - their account, with its Google side and the address a code proved on it (one row), whose codes
 *   are removed first and whose sessions go with it by the
 *   foreign key's cascade: a session it started names it and no customer. The codes go first in
 *   the order the router takes the two (a code's row, then the account's). None of them is a row
 *   a text's ingest can hold locked while it waits on this buyer: an ingest locks only a live
 *   code's row, every tie ends the account's live codes (expireGoogleCodes, at the phone's YES and
 *   at Connect Google), and no code is made for an account that has a buyer (phoneStep reads
 *   the account FOR SHARE, so a tie waits for a code being made and then ends it);
 * - the question on the phone of any other account that was asked of this customer
 *   (`asked_customer_id`), taken off that account, which is someone else's and stays;
 * - every USED sign-up whose email is the one on their card, compared as signups stores it
 *   (cleaned when it was taken): a sign-up holds no customer id, so the address is how it is
 *   found. An unused one may be another person's who typed the same address, and its code still
 *   works for them: it is left to go by its own expiry within a day;
 * - every code mailed to prove an address (email_codes) for the address their account proved, its
 *   Google address and the address on their card, compared in lower case. A code holds no customer
 *   id and no account: the address is how it is found, and each holds one. They go before the
 *   account, whose addresses are read first, and with no lock of their own: a try at a code holds
 *   its row only while its transaction runs, and this waits for it.
 */
export async function removeAccountRows(
  tx: Tx,
  input: { customerId: string; email: string | undefined },
): Promise<void> {
  await tx.delete(signinLinks).where(eq(signinLinks.customerId, input.customerId));
  await tx.delete(webSessions).where(eq(webSessions.customerId, input.customerId));
  const accounts = await tx
    .select({
      id: webAccounts.id,
      provedEmail: webAccounts.provedEmail,
      googleEmail: webAccounts.googleEmail,
    })
    .from(webAccounts)
    .where(eq(webAccounts.customerId, input.customerId));
  const own = accounts.map((row) => row.id);
  const addresses = [
    ...accounts.flatMap((row) => [row.provedEmail, row.googleEmail]),
    input.email,
  ].filter((email): email is string => typeof email === "string" && email.length > 0);
  await deleteEmailCodesFor(tx, addresses);
  if (own.length > 0) {
    await tx.delete(signups).where(inArray(signups.accountId, own));
    await tx.delete(webAccounts).where(inArray(webAccounts.id, own));
  }
  await tx
    .update(webAccounts)
    .set({ askedCustomerId: null, askedUntil: null, askedEventId: null, askedSessionId: null })
    .where(eq(webAccounts.askedCustomerId, input.customerId));
  if (input.email !== undefined) {
    await tx.delete(signups).where(and(eq(signups.email, input.email), isNotNull(signups.usedAt)));
  }
}

/** The token a signed-in form carries. Worked out from the session's secret, so nothing is stored. */
function formTokenFor(secret: string): string {
  return sha256Hex(`ambaron form token\u001f${secret}`);
}

export class Account {
  /** Requests for a link that are still being worked on. Tests wait for them. */
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly deps: AccountDeps) {}

  /**
   * Takes a sign-up. The limits are counted in the database, one request at a time, so
   * two that arrive together cannot both slip under one. Whether the address is held by
   * another sign-up or a customer is never asked: the answer is the same either way.
   */
  async signUp(typedEmail: unknown, address: string | undefined): Promise<SignUpResult> {
    const email = cleanSignUpEmail(typedEmail);
    if (!email) {
      return { ok: false, reason: "email" };
    }
    return this.signUpAs(email, address);
  }

  private async signUpAs(email: string, address: string | undefined): Promise<SignUpResult> {
    const now = this.deps.clock.now();
    const addressHash =
      address === undefined ? undefined : signUpAddressHash(this.deps.vault, address);
    return systemRun(this.deps.db, async (tx): Promise<SignUpResult> => {
      // The cap's lock before the sign-ups key and before any row, in the one order every path
      // keeps (CAP_LOCK in src/account/waitlist.ts), so the count and the insert below are one
      // consistent reading. It is taken with no cap set too: the order is the same either way.
      await lockCap(tx);
      await lockKey(tx, "ambaron sign-ups");
      await sweepSignUps(tx, now);
      const since = new Date(now.getTime() - DAY_MS);
      // A code shown to a signed-in Google account is not a sign-up of the form's: it needs a
      // Google sign-in to be made, lives minutes and replaces the account's earlier one
      // (phoneStep), so it is not counted against the form's limits.
      const [all] = await tx
        .select({ total: count() })
        .from(signups)
        .where(and(gt(signups.createdAt, since), isNull(signups.accountId)));
      // A row the form put on the waitlist counts as a sign-up does (docs/signup-cap.md).
      if ((all?.total ?? 0) + (await waitlistRowsSince(tx, since)) >= SIGNUPS_IN_ALL) {
        return { ok: false, reason: "limit" };
      }
      if (addressHash !== undefined) {
        const [own] = await tx
          .select({ total: count() })
          .from(signups)
          .where(and(eq(signups.addressHash, addressHash), gt(signups.createdAt, since)));
        if (
          (own?.total ?? 0) + (await waitlistRowsSince(tx, since, addressHash)) >=
          SIGNUPS_PER_ADDRESS
        ) {
          return { ok: false, reason: "limit" };
        }
      }
      const cap = this.deps.cap?.SIGNUP_CAP;
      if (cap !== undefined) {
        // An ordinary sign-up holds no place and promises none: while there is room it is made,
        // and the first to text gets a free place (docs/signup-cap.md). No room, the waitlist.
        const taken = await placesTaken(tx, now);
        if (taken.customers + taken.held >= cap) {
          return {
            ok: false,
            reason: "full",
            stateToken: await listFromForm(tx, { email, addressHash, now }),
          };
        }
      }
      return { ok: true, code: await storeSignUp(tx, { email, addressHash, now }) };
    });
  }

  /**
   * Asks for a sign-in link for a number. Returns at once and says nothing: the work goes
   * on behind the answer, so that the page comes back the same, and as fast, whether or
   * not the number is a customer's. Nothing about the number is logged.
   */
  requestLink(phone: string): void {
    const work: Promise<void> = this.sendLink(phone)
      .catch((error: unknown) => {
        // The class only. A database error carries the values of its query, and one of
        // them here is the number.
        const kind = error instanceof Error ? error.constructor.name : typeof error;
        console.error(
          `account: a request for a sign-in link failed (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
        );
      })
      .finally(() => {
        this.pending.delete(work);
      });
    this.pending.add(work);
  }

  /** Resolves when every request for a link made so far has been dealt with. For tests. */
  async settled(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  private async sendLink(phone: string): Promise<void> {
    const [identity] = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ customerId: customerIdentities.customerId })
        .from(customerIdentities)
        .where(
          and(
            eq(customerIdentities.kind, "phone"),
            eq(customerIdentities.value, phone),
            isNotNull(customerIdentities.verifiedAt),
          ),
        )
        .limit(1),
    );
    if (!identity) {
      // Not a customer's number. Ambaron never texts a number that has not texted it.
      return;
    }
    const customerId = identity.customerId;
    const scope = customerScope(this.deps.db, customerId);
    // The buyer's thread is found inside their own scope: asked as the owner, the same question
    // would look across every customer's messages. A buyer whose deletion has closed the door gets
    // no thread made here (docs/deletion.md); the check under the lock below settles a door that
    // closes in between.
    const conversationId = await scope.run(async (tx) =>
      (await isClosing(tx, customerId)) ? undefined : ensureCustomerConversation(tx, customerId),
    );
    if (conversationId === undefined) {
      return;
    }
    const now = this.deps.clock.now();
    const actionId = await systemRun(this.deps.db, async (tx) => {
      // Requests for one customer take turns, the form's and the chat's alike, so neither way's
      // limits can be raced.
      await lockCustomer(tx, customerId);
      // A buyer whose deletion has closed the door is sent nothing, as a number that is nobody's
      // (docs/deletion.md). Read under the lock the door takes too.
      if (await isClosing(tx, customerId)) {
        return undefined;
      }
      if (!(await this.underLinkLimits(tx, customerId, "form", now))) {
        return undefined;
      }
      // The provider said the buyer's last text did not reach them. This one would not either.
      const [last] = await tx
        .select({ undeliveredAt: actions.undeliveredAt })
        .from(actions)
        .where(
          and(
            eq(actions.customerId, customerId),
            eq(actions.kind, "message.send"),
            eq(actions.status, "sent"),
          ),
        )
        .orderBy(desc(actions.sentAt), desc(actions.createdAt))
        .limit(1);
      if (last?.undeliveredAt) {
        return undefined;
      }
      const action = await this.recordLinkText(tx, {
        customerId,
        conversationId,
        body: SIGNIN_TEXT,
        now,
        via: "form",
      });
      return action.id;
    });
    if (actionId) {
      // If this send does not happen now, housekeeping finds the text too old and drops it.
      await this.deps.outbox.dispatch(scope, actionId);
    }
  }

  /**
   * Makes a sign-in link to the buyer's account page and writes down the text that carries it,
   * when the buyer asked in the chat to cancel their plan or change their card (docs/billing.md, rule
   * 11). It is the form's link in all but its words and its count: the same limits, but counted
   * from the chat's own links (`via = "chat"`), so the form, where anyone can type a buyer's
   * number, cannot use up the links the buyer's own text may ask for; the same ten minutes, the
   * same deadline for the text, and an action of the same kind, with the link sealed and put in
   * by the outbox. It sends nothing: the caller dispatches the action it answers, as it does
   * every text.
   *
   * The customer id is the run's or the gate's own scope's, never one a model gave, and the
   * text goes to the buyer's own verified number, which the outbox reads when it sends. The key
   * is the caller's, one for the event, and is looked up under the buyer's lock before anything
   * is made: a second call or a second try of the event finds the first text, and makes no second
   * link. Whatever was recorded under the key is answered, a fixed text of the caller's among
   * them, since the caller keys its other texts for the event the same way.
   *
   * When the caller holds an event (`claim`, the scope's), the hold is renewed in this same
   * transaction, under the buyer's lock, before anything is read or written: a worker that lost
   * its event while the provider was being asked makes no link and uses up no limit.
   *
   * The form's check that the buyer's last text reached them is not made here: that check is
   * for a number typed into a form, which may be out of reach. Here the buyer has just texted
   * from it, and this text answers theirs.
   */
  async accountLink(input: {
    customerId: string;
    conversationId: string;
    key: string;
    runId?: string | undefined;
    claim?: Claim | undefined;
    /** Which text carries the link: managing a plan (the default), or "delete my data". */
    text?: AccountLinkText | undefined;
  }): Promise<AccountLinkAnswer> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx): Promise<AccountLinkAnswer> => {
      await lockCustomer(tx, input.customerId);
      if (input.claim) {
        await renewClaimForBuyer(tx, input.customerId, input.claim);
      }
      const earlier = await this.deps.outbox.findByKey(tx, input.key);
      if (earlier) {
        // Asked as the owner, so across customers: a key is made from one buyer's event, and
        // one found on another buyer's action is a fault, never something to send.
        if (earlier.customerId !== input.customerId) {
          throw new Error("an action with this key belongs to another customer");
        }
        return { kind: "recorded", action: earlier };
      }
      if (!(await this.underLinkLimits(tx, input.customerId, "chat", now))) {
        return { kind: "limit" };
      }
      const action = await this.recordLinkText(tx, {
        customerId: input.customerId,
        conversationId: input.conversationId,
        body: input.text === "delete" ? DELETE_DATA_TEXT : MANAGE_PLAN_TEXT,
        now,
        via: "chat",
        key: input.key,
        runId: input.runId,
      });
      return { kind: "recorded", action };
    });
  }

  /**
   * Texts a new sign-in link to a signed-in buyer whose session is too old to delete their data
   * (`POST /account/delete/sign-in`). The customer id is the session's and nothing else's. The
   * link is the form's in its words (SIGNIN_TEXT) and the chat's in its count (`via = "chat"`): it is
   * counted with the links the buyer asks for themself, so someone who types the buyer's number into
   * the public form cannot use up the links that let the buyer delete. It lands on /account, as
   * every sign-in link does. The form's check that the last text reached the buyer is not made, as
   * for the chat's: the buyer has just proved the session, and the page says only that a link is
   * on its way.
   */
  async deleteSignIn(customerId: string): Promise<DeleteSignIn> {
    const scope = customerScope(this.deps.db, customerId);
    // The buyer's thread is found inside their own scope, as sendLink finds it; a buyer whose
    // deletion has closed the door gets none (docs/deletion.md).
    // A buyer with no phone is never texted, and no thread is made for them (docs/account.md,
    // "Every account has a customer").
    const conversationId = await scope.run(
      async (tx): Promise<string | "not_found" | "no_phone"> => {
        if (await isClosing(tx, customerId)) {
          return "not_found";
        }
        if (!(await hasPhone(tx, customerId))) {
          return "no_phone";
        }
        return ensureCustomerConversation(tx, customerId);
      },
    );
    if (conversationId === "not_found" || conversationId === "no_phone") {
      return conversationId;
    }
    const now = this.deps.clock.now();
    const answer = await systemRun(
      this.deps.db,
      async (tx): Promise<{ kind: "limit" | "not_found" } | { kind: "sent"; id: string }> => {
        // The same lock every request for a link takes, so the limits cannot be raced.
        await lockCustomer(tx, customerId);
        if (await isClosing(tx, customerId)) {
          return { kind: "not_found" };
        }
        if (!(await this.underLinkLimits(tx, customerId, "chat", now))) {
          return { kind: "limit" };
        }
        const action = await this.recordLinkText(tx, {
          customerId,
          conversationId,
          body: SIGNIN_TEXT,
          now,
          via: "chat",
          grantFrom: "website",
        });
        return { kind: "sent", id: action.id };
      },
    );
    if (answer.kind !== "sent") {
      return answer.kind;
    }
    // If this send does not happen now, housekeeping finds the text too old and drops it. It is
    // sent once: a refusal is answered on the page, never by sending again.
    await this.deps.outbox.dispatch(scope, answer.id);
    // The page's answer is what the outbox recorded for this text, not what this dispatch hoped:
    // another worker may hold the send, and a refusal (the buyer's STOP at the provider, say) is
    // only known from the record.
    const [recorded] = await scope.run((tx) =>
      tx.select({ status: actions.status }).from(actions).where(eq(actions.id, answer.id)),
    );
    return recorded?.status === "failed" || recorded?.status === "cancelled" ? "not_sent" : "sent";
  }

  /**
   * Whether another link may be made for the buyer now by this way (the form or the chat): at
   * most LINKS_PER_HOUR in an hour and LINKS_PER_DAY in a day of that way's own stored links. The
   * two ways are counted apart, so the form, which anyone can fill in with a buyer's number, cannot
   * use up the links the buyer's own text may ask for (docs/account.md, rule 5). Call under the
   * buyer's lock, so that two requests, of one way or of both, cannot both slip under a limit.
   */
  private async underLinkLimits(
    tx: Tx,
    customerId: string,
    via: LinkVia,
    now: Date,
  ): Promise<boolean> {
    const [inDay] = await tx
      .select({ total: count() })
      .from(signinLinks)
      .where(
        and(
          eq(signinLinks.customerId, customerId),
          eq(signinLinks.via, via),
          gt(signinLinks.createdAt, new Date(now.getTime() - DAY_MS)),
        ),
      );
    const [inHour] = await tx
      .select({ total: count() })
      .from(signinLinks)
      .where(
        and(
          eq(signinLinks.customerId, customerId),
          eq(signinLinks.via, via),
          gt(signinLinks.createdAt, new Date(now.getTime() - 60 * MINUTE_MS)),
        ),
      );
    return (inDay?.total ?? 0) < LINKS_PER_DAY && (inHour?.total ?? 0) < LINKS_PER_HOUR;
  }

  /**
   * Stores a new link, by its hash, with the way it was asked for, and writes down the text that
   * carries it, in one step, as the owner. The text is on record before anything is sent, and only
   * the sealed link is in it: the outbox keeps it sealed until the text is sent. With no key
   * given, the key is made from the link's own id.
   */
  private async recordLinkText(
    tx: Tx,
    input: {
      customerId: string;
      conversationId: string;
      body: string;
      now: Date;
      via: LinkVia;
      key?: string | undefined;
      runId?: string | undefined;
      /** Who asked, for the grant's stored reason, when it is not what `via` says. */
      grantFrom?: "website" | "chat" | undefined;
    },
  ): Promise<ActionRow> {
    const { now } = input;
    const token = newToken();
    const [link] = await tx
      .insert(signinLinks)
      .values({
        customerId: input.customerId,
        tokenHash: sha256Hex(token),
        expiresAt: new Date(now.getTime() + LINK_LIFE_MINUTES * MINUTE_MS),
        via: input.via,
        createdAt: now,
      })
      .returning({ id: signinLinks.id });
    if (!link) {
      throw new Error("could not store the sign-in link");
    }
    const { action } = await this.deps.outbox.record(tx, {
      customerId: input.customerId,
      ...(input.runId ? { runId: input.runId } : {}),
      kind: "signin.link",
      idempotencyKey: input.key ?? idempotencyKey("signin-link", link.id),
      payload: {
        conversationId: input.conversationId,
        body: input.body,
        sealed: {
          [SIGNIN_LINK]: this.deps.vault.seal(
            `${this.deps.baseUrl.replace(/\/$/, "")}${SIGNIN_LINK_PATH}/${token}`,
          ),
        },
        sendBy: new Date(now.getTime() + LINK_SEND_WITHIN_MS).toISOString(),
      },
      status: "approved",
      grant: allowSignInLink(input.grantFrom ?? (input.via === "form" ? "website" : "chat")),
    });
    return action;
  }

  /** Whether a link could still be used. Changes nothing: a preview may fetch the page. */
  async linkIsLive(token: string): Promise<boolean> {
    if (!SECRET_SHAPE.test(token)) {
      return false;
    }
    const now = this.deps.clock.now();
    const [row] = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ id: signinLinks.id })
        .from(signinLinks)
        .where(
          and(
            eq(signinLinks.tokenHash, sha256Hex(token)),
            isNull(signinLinks.usedAt),
            gt(signinLinks.expiresAt, now),
          ),
        )
        .limit(1),
    );
    return row !== undefined;
  }

  /**
   * The tap. Uses the link up and starts a session, both or neither. Returns the new
   * session's secret, which goes into the cookie and is stored only as a hash. A used,
   * expired and unknown link all return undefined.
   */
  async redeemLink(token: string): Promise<string | undefined> {
    if (!SECRET_SHAPE.test(token)) {
      return undefined;
    }
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx) => {
      // Only one tap can win this update.
      const [used] = await tx
        .update(signinLinks)
        .set({ usedAt: now })
        .where(
          and(
            eq(signinLinks.tokenHash, sha256Hex(token)),
            isNull(signinLinks.usedAt),
            gt(signinLinks.expiresAt, now),
          ),
        )
        .returning({ customerId: signinLinks.customerId });
      if (!used) {
        return undefined;
      }
      return startSession(tx, { customerId: used.customerId }, now);
    });
  }

  /**
   * "Continue with Google" on the sign-in or the sign-up page, for a Google account Google has
   * just proved (docs/account.md, "Signing in with Google"). Both pages get the same answer: by
   * Google's id for the account alone, a Google account not seen before is made, one seen before
   * is found, and a session is started for it. The session names the Google account and no
   * customer: it is the session of whichever buyer the account is tied to when it is read, or of
   * nobody yet, and then its one page is "One step left". No address is read to find anyone.
   *
   * Two first presses together make one row: the insert does nothing when the id is there, and
   * the row is then read, locked for the step, so a Disconnect waits for it and then deletes the
   * new session with the account (web_sessions.google_account_id, ON DELETE CASCADE), and the
   * sweep passes it by (it takes its candidates SKIP LOCKED). When the sweep had locked the row
   * first and removed it, the read finds nothing, and the account is made again in this same step,
   * as a press just after the sweep would make it. When Google's address or its authority differs
   * from what the account keeps, the account is brought up to date in the same step; the email's
   * tag follows it when the account page is read. A Google account tied to a buyer whose deletion
   * has closed the door signs nobody in (`closed`), and nothing is made or changed. Nothing here
   * takes the cap's lock (lockGoogleAccounts says why that matters).
   *
   * One join, and only one (docs/account.md, "One account, two ways to prove it"): a Google account
   * not seen before, for an address Google is authoritative for, is added to the account a mailed
   * code proved that address on, when that account has no Google account yet, instead of a new
   * account being made. Both sides then prove the same inbox. That account's row is read FOR UPDATE
   * and written only while it still has no Google account, so two first presses together add one
   * and the other finds it by Google's id. An address Google is not authoritative for joins nothing.
   */
  async googleSignIn(proof: GoogleProof): Promise<GoogleSignInAnswer> {
    const email = cleanSignUpEmail(proof.email);
    if (!isGoogleSub(proof.sub) || !email) {
      throw new Error("a Google account's proof was not in the shape the flow makes");
    }
    const authoritative = proof.authoritative === true;
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx): Promise<GoogleSignInAnswer> => {
      const google = {
        googleSub: proof.sub,
        googleEmail: email,
        googleAuthoritative: authoritative,
      };
      if (authoritative) {
        const joined = await joinGoogleToProved(tx, google);
        if (joined === "closed") {
          return { kind: "closed" };
        }
        if (joined !== undefined) {
          return {
            kind: "session",
            secret: await startSession(tx, { accountId: joined, via: "google" }, now),
          };
        }
      }
      const find = async () => {
        const [row] = await tx
          .select({
            id: webAccounts.id,
            customerId: webAccounts.customerId,
            email: webAccounts.googleEmail,
            authoritative: webAccounts.googleAuthoritative,
          })
          .from(webAccounts)
          .where(eq(webAccounts.googleSub, proof.sub))
          .limit(1)
          .for("update");
        return row;
      };
      // A Google account not seen before is made with its own customer, in this transaction
      // (docs/account.md, "Every account has a customer"). When another first press made it at the
      // same moment, the insert does nothing and the customer made for it here is removed again.
      const makeOrFind = async () => {
        const found = await find();
        if (found) {
          return found;
        }
        const customerId = await makeAccountCustomer(tx, { email, now });
        const [made] = await tx
          .insert(webAccounts)
          .values({ ...google, customerId, createdAt: now })
          .onConflictDoNothing({ target: webAccounts.googleSub })
          .returning({ id: webAccounts.id });
        if (!made) {
          await removeBareCustomer(tx, customerId);
        }
        return find();
      };
      const found = (await makeOrFind()) ?? (await makeOrFind());
      if (!found) {
        throw new Error("the Google account was neither made nor found");
      }
      const account = { ...found, customerId: await ownCustomer(tx, found, email, now) };
      // A buyer whose deletion has closed the door opens nothing on the website (docs/deletion.md).
      // `visitor` holds a session a sign-in at the door's own moment made, as it does a texted link's.
      if (await isClosing(tx, account.customerId)) {
        return { kind: "closed" };
      }
      if (account.email !== email || account.authoritative !== authoritative) {
        await tx
          .update(webAccounts)
          .set({ googleEmail: email, googleAuthoritative: authoritative })
          .where(eq(webAccounts.id, account.id));
      }
      return {
        kind: "session",
        secret: await startSession(tx, { accountId: account.id, via: "google" }, now),
      };
    });
  }

  /**
   * "One step left": the step a signed-in buyer who may text and has no phone yet is shown
   * (docs/account.md, rule 28), for one load of the page in the session `sessionId`: the address of
   * the account that opens them (accountAddress) and a sign-up code made now. Whether the buyer may
   * text (a payer) is the route's to ask (mayTextFor) before it calls this. The code names the
   * account and that session, works once and lives GOOGLE_CODE_LIFE_MS. An earlier code is left to
   * run its course: a second load, even one another site's link caused, must not end the code on a
   * page the person is reading. Undefined when the buyer has no account or has a phone by now (the
   * route then sends them to the Plan view). `limit` when the account has been made
   * GOOGLE_CODES_PER_DAY codes in the last day, used or not, and then none is made: each is kept
   * for a day (sweepSignUps), so without it one account could fill the table.
   *
   * Under the cap's lock, first, as every path that changes a sign-up row takes it (CAP_LOCK in
   * src/account/waitlist.ts), and then the account's row FOR SHARE: the phone's YES updates that
   * row, so it waits for a code being made here and then ends it (expireGoogleCodes), or this read
   * waits for the tie, then finds the phone and makes none. The row holds no place, has no network
   * address's hash, and is not counted against the form's limits (signUpAs).
   */
  async phoneStep(customerId: string, sessionId: string): Promise<PhoneStep | undefined> {
    if (!UUID.test(customerId)) {
      return undefined;
    }
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx): Promise<PhoneStep | undefined> => {
      await lockCap(tx);
      const [row] = await tx
        .select({
          id: webAccounts.id,
          provedEmail: webAccounts.provedEmail,
          googleEmail: webAccounts.googleEmail,
        })
        .from(webAccounts)
        .where(eq(webAccounts.customerId, customerId))
        .limit(1)
        .for("share");
      const email = row ? accountAddress(row) : undefined;
      if (!row || email === undefined || (await hasPhone(tx, customerId))) {
        return undefined;
      }
      const accountId = row.id;
      const account = { email };
      const [made] = await tx
        .select({ total: count() })
        .from(signups)
        .where(
          and(
            eq(signups.accountId, accountId),
            gt(signups.createdAt, new Date(now.getTime() - DAY_MS)),
          ),
        );
      if ((made?.total ?? 0) >= GOOGLE_CODES_PER_DAY) {
        return { email: account.email, limit: true };
      }
      const code = await storeSignUp(tx, {
        email: account.email,
        addressHash: undefined,
        now,
        accountId,
        webSessionId: UUID.test(sessionId) ? sessionId : undefined,
        lifeMs: GOOGLE_CODE_LIFE_MS,
      });
      return { email: account.email, code };
    });
  }

  /**
   * The return of "Connect Google" started from a buyer's account page: the Google account Google
   * proved becomes this buyer's, for the one session that started it. Both ids come from the
   * session and from nowhere else.
   *
   * That session must still be live and the buyer's: one a texted link started for them, or one a
   * Google account of theirs started ("no_session" otherwise). Its row is read FOR UPDATE, so a
   * sign-out of it and this step take turns: one that ended it first leaves nothing to connect.
   * A buyer who has a Google account already is refused ("has_google"): they disconnect it first.
   * A Google account that is another buyer's is refused ("taken"). One that has no buyer yet, made
   * by a sign-in with no phone after it, becomes this buyer's: its sessions are deleted, since they
   * were started before this tie, perhaps in another browser that proved the account long ago, and
   * the browser connecting it is the buyer's own; and its codes that are still waiting are ended
   * (expireGoogleCodes). One never seen before, or one the sweep removed after it was read, is made
   * as this buyer's. Only "connected" writes: the card is never written here.
   *
   * Locks: the cap's lock first, since the step ends the account's codes and every step that
   * changes a sign-up's row takes it before anything (CAP_LOCK in src/account/waitlist.ts; without
   * it, a text claiming another of the account's codes and this step could each hold the row the
   * other waits for); then the one lock of all Google accounts, then the buyer's own lock, and never
   * another customer's lock (lockGoogleAccounts in src/account/google-store.ts says why); then the
   * session's row, and the holder's row FOR UPDATE.
   */
  async googleConnect(
    session: GoogleConnectSession,
    proof: GoogleProof,
  ): Promise<GoogleConnectAnswer> {
    const email = cleanSignUpEmail(proof.email);
    if (!email || !isGoogleSub(proof.sub)) {
      throw new Error("a Google account's proof was not in the shape the flow makes");
    }
    if (!UUID.test(session.customerId) || !UUID.test(session.sessionId)) {
      return "no_session";
    }
    const authoritative = proof.authoritative === true;
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx): Promise<GoogleConnectAnswer> => {
      await lockCap(tx);
      await lockGoogleAccounts(tx);
      await lockCustomer(tx, session.customerId);
      if (!(await isBuyersLiveSession(tx, session, now))) {
        return "no_session";
      }
      const google = {
        googleSub: proof.sub,
        googleEmail: email,
        googleAuthoritative: authoritative,
      };
      const [own] = await tx
        .select({ id: webAccounts.id, googleSub: webAccounts.googleSub })
        .from(webAccounts)
        .where(eq(webAccounts.customerId, session.customerId))
        .limit(1)
        .for("update");
      if (own && own.googleSub !== null) {
        return "has_google";
      }
      const [holder] = await tx
        .select({
          id: webAccounts.id,
          customerId: webAccounts.customerId,
          provedEmailKey: webAccounts.provedEmailKey,
        })
        .from(webAccounts)
        .where(eq(webAccounts.googleSub, proof.sub))
        .limit(1)
        .for("update");
      // An account whose customer holds anything is another person's Ambaron account. One whose
      // customer holds nothing yet (isBare: no phone, no search, no car, no plan) is the account a
      // "Continue with Google" made and left, and comes to this buyer, its bare customer removed.
      if (holder && holder.customerId !== null && !(await lockedBare(tx, holder.customerId))) {
        return "taken";
      }
      if (own) {
        // The buyer's account has a proved address and no Google account: Google is added to it.
        // A Google account with no buyer yet that holds a proved address of its own cannot join
        // it, since an account holds one proved address. One that holds only Google is removed
        // (its codes first, in the order the router takes the two, and its sessions with it by
        // the foreign key's cascade), as a session of it that was started before this tie must not
        // come into the buyer's account; its Google account is then the buyer's.
        if (holder) {
          if (holder.provedEmailKey !== null) {
            return "taken";
          }
          await tx.delete(signups).where(eq(signups.accountId, holder.id));
          await tx.delete(webAccounts).where(eq(webAccounts.id, holder.id));
          if (holder.customerId !== null) {
            await removeBareCustomer(tx, holder.customerId);
          }
        }
        const [added] = await tx
          .update(webAccounts)
          .set(google)
          .where(and(eq(webAccounts.id, own.id), isNull(webAccounts.googleSub)))
          .returning({ id: webAccounts.id });
        if (!added) {
          throw new Error("the buyer's account changed while its row was locked");
        }
        return "connected";
      }
      if (holder) {
        // An account whose customer holds nothing yet, read and locked under the lock every tie
        // takes. Its question on a phone, if one is being asked, is over: it is this buyer's now,
        // and its bare customer is removed.
        const [adopted] = await tx
          .update(webAccounts)
          .set({
            customerId: session.customerId,
            connectedAt: now,
            googleEmail: email,
            googleAuthoritative: authoritative,
            askedCustomerId: null,
            askedUntil: null,
            askedEventId: null,
            askedSessionId: null,
          })
          .where(
            and(
              eq(webAccounts.id, holder.id),
              holder.customerId === null
                ? isNull(webAccounts.customerId)
                : eq(webAccounts.customerId, holder.customerId),
            ),
          )
          .returning({ id: webAccounts.id });
        if (adopted) {
          if (holder.customerId !== null) {
            await removeBareCustomer(tx, holder.customerId);
          }
          await tx.delete(webSessions).where(eq(webSessions.accountId, adopted.id));
          await expireGoogleCodes(tx, adopted.id, now);
          return "connected";
        }
        // The row is gone (the sweep took it before this step locked it): made anew below, as for
        // a Google account never seen.
      }
      await tx.insert(webAccounts).values({
        ...google,
        customerId: session.customerId,
        connectedAt: now,
        createdAt: now,
      });
      return "connected";
    });
  }

  /**
   * Removes the buyer's Google account that the account page's form names. The card is never
   * written here. A form that names another account, or an account with no Google account,
   * changes nothing. False when nothing was removed.
   *
   * An account that has only Google is removed whole: every session it started is deleted with it,
   * in the database itself, the browser's own among them when the buyer is signed in with it, and
   * its codes go first, in the order the router takes the two (removeAccountRows says why). An
   * account that also has an address a mailed code proved is kept, tied to the buyer as before:
   * only its Google side is cleared, and the sessions "Continue with Google" started for it are
   * deleted (sessionVia: a row that names no customer and no via is Google's), while the ones a
   * code started go on. The row is read FOR UPDATE, so a code that proves an address on it at the
   * same moment is not lost by removing a row it was read as Google's alone.
   */
  async googleDisconnect(input: { customerId: string; accountId: string }): Promise<boolean> {
    if (!UUID.test(input.customerId) || !UUID.test(input.accountId)) {
      return false;
    }
    const mine = and(
      eq(webAccounts.id, input.accountId),
      eq(webAccounts.customerId, input.customerId),
      isNotNull(webAccounts.googleSub),
    );
    return systemRun(this.deps.db, async (tx) => {
      // The cap's lock first, as every step that changes a sign-up's row takes it (CAP_LOCK in
      // src/account/waitlist.ts), then the Google accounts' lock and the buyer's, as a tie takes them.
      await lockCap(tx);
      await lockGoogleAccounts(tx);
      await lockCustomer(tx, input.customerId);
      const [account] = await tx
        .select({ id: webAccounts.id, provedEmailKey: webAccounts.provedEmailKey })
        .from(webAccounts)
        .where(mine)
        .limit(1)
        .for("update");
      if (!account) {
        return false;
      }
      if (account.provedEmailKey !== null) {
        const [cleared] = await tx
          .update(webAccounts)
          .set({ googleSub: null, googleEmail: null, googleAuthoritative: null })
          .where(mine)
          .returning({ id: webAccounts.id });
        await tx
          .delete(webSessions)
          .where(
            and(
              eq(webSessions.accountId, account.id),
              or(eq(webSessions.via, "google"), isNull(webSessions.via)),
            ),
          );
        return cleared !== undefined;
      }
      // Google is the account's only way in. With no phone to text a sign-in link to, removing it
      // would leave the buyer's searches and cars behind a door nobody can open: nothing changes
      // (the Account view offers no Disconnect then, onlyWayIn).
      if (!(await hasPhone(tx, input.customerId))) {
        return false;
      }
      await tx.delete(signups).where(eq(signups.accountId, account.id));
      const [removed] = await tx.delete(webAccounts).where(mine).returning({ id: webAccounts.id });
      return removed !== undefined;
    });
  }

  /**
   * The account page's Sign-in row for the session's customer: off when Google sign-in is not
   * enabled; otherwise none, or their Google account's id, address and whether Google is
   * authoritative for it (for the email's tag). Read as the owner: the run role has no right on
   * the table.
   */
  async googleAccountOf(customerId: string): Promise<GoogleAccountView> {
    if (this.deps.googleEnabled !== true) {
      return { state: "off" };
    }
    if (!UUID.test(customerId)) {
      return { state: "none" };
    }
    const read = await systemRun(this.deps.db, async (tx) => {
      const [row] = await tx
        .select({
          id: webAccounts.id,
          email: webAccounts.googleEmail,
          authoritative: webAccounts.googleAuthoritative,
          provedEmail: webAccounts.provedEmail,
        })
        .from(webAccounts)
        .where(and(eq(webAccounts.customerId, customerId), isNotNull(webAccounts.googleSub)))
        .limit(1);
      return row ? { row, phone: await hasPhone(tx, customerId) } : undefined;
    });
    const account = read?.row;
    // The Google columns are set together (google_accounts_google_together_check), so a row with
    // Google's id has its address and its authority.
    return read && account && account.email !== null && account.authoritative !== null
      ? {
          state: "connected",
          id: account.id,
          email: account.email,
          authoritative: account.authoritative,
          onlyWayIn: account.provedEmail === null && !read.phone,
        }
      : { state: "none" };
  }

  /**
   * The address a mailed code proved on the session's customer's account, for the account page's
   * Email row ("Verified") and its Verify button; undefined when none is. Read as the owner, from
   * the session's customer and from nowhere else: the run role has no right on the table.
   */
  async provedAddressOf(customerId: string): Promise<string | undefined> {
    if (!UUID.test(customerId)) {
      return undefined;
    }
    const [account] = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ email: webAccounts.provedEmail })
        .from(webAccounts)
        .where(eq(webAccounts.customerId, customerId))
        .limit(1),
    );
    return account?.email ?? undefined;
  }

  /**
   * Every way the session's customer signs in on the website, for the Account view while signing
   * in by email is on, in one read: the address a mailed code proved (undefined when none is), and
   * their Google account as googleAccountOf answers it ("off" while Google sign-in is off). A
   * customer has at most one account (google_accounts_customer). Read as the owner, from the
   * session's customer and from nowhere else: the run role has no right on the table.
   */
  async signInWaysOf(
    customerId: string,
  ): Promise<{ provedEmail: string | undefined; google: GoogleAccountView }> {
    const googleOn = this.deps.googleEnabled === true;
    if (!UUID.test(customerId)) {
      return { provedEmail: undefined, google: googleOn ? { state: "none" } : { state: "off" } };
    }
    const read = await systemRun(this.deps.db, async (tx) => {
      const [row] = await tx
        .select({
          id: webAccounts.id,
          sub: webAccounts.googleSub,
          googleEmail: webAccounts.googleEmail,
          authoritative: webAccounts.googleAuthoritative,
          provedEmail: webAccounts.provedEmail,
        })
        .from(webAccounts)
        .where(eq(webAccounts.customerId, customerId))
        .limit(1);
      return { row, phone: await hasPhone(tx, customerId) };
    });
    const account = read.row;
    let google: GoogleAccountView = { state: "off" };
    if (googleOn) {
      // The Google columns are set together (google_accounts_google_together_check).
      google =
        account &&
        account.sub !== null &&
        account.googleEmail !== null &&
        account.authoritative !== null
          ? {
              state: "connected",
              id: account.id,
              email: account.googleEmail,
              authoritative: account.authoritative,
              onlyWayIn: account.provedEmail === null && !read.phone,
            }
          : { state: "none" };
    }
    return { provedEmail: account?.provedEmail ?? undefined, google };
  }

  /**
   * Signs a browser in by an address a mailed code has just proved: the email sign-in's last step
   * (docs/account.md, "One account, two ways to prove it"). The code itself, its one use, its
   * binding to the browser that asked and its limits are the caller's; this is what the proof
   * does. In one owner transaction it finds or makes the account by the rules of
   * `accountForProvedAddress` and starts a session for it that records it was started by a code
   * (`via = 'email'`). A caller that redeems the code in a transaction of its own uses
   * `signInByProvedAddress` inside it, so that the code is used up and the session made both or
   * neither.
   */
  async emailSignIn(email: string): Promise<EmailSignInAnswer> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, (tx) => signInByProvedAddress(tx, { email, now }));
  }

  /**
   * Proves the address on a signed-in buyer's card for their account (the account page's Verify,
   * docs/account.md, "One account, two ways to prove it"), once a code mailed to it was typed in
   * that buyer's session. Both ids come from the session and from nowhere else; the code is the
   * caller's, as for emailSignIn. A caller that redeems the code in a transaction of its own uses
   * `proveAddressForBuyer` inside it, as its first step.
   */
  async proveForBuyer(session: GoogleConnectSession, email: string): Promise<ProveAnswer> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, (tx) => proveAddressForBuyer(tx, { session, email, now }));
  }

  /**
   * Stores a request for a code mailed to an address that cleanSignUpEmail keeps, under the
   * limits (storeEmailCode), and commits it before anything is sent: a code to mail, its row at
   * "sending", or a row whose mail a limit withheld. The network address is kept only as its keyed
   * hash, as a sign-up's is. Only src/account/email-door.ts calls it.
   */
  async askEmailCode(input: {
    email: string;
    intent: EmailIntent;
    address: string | undefined;
    dailyMax: number;
  }): Promise<StoredEmailCode> {
    const now = this.deps.clock.now();
    const addressHash =
      input.address === undefined ? undefined : signUpAddressHash(this.deps.vault, input.address);
    return systemRun(this.deps.db, (tx) =>
      storeEmailCode(tx, {
        vault: this.deps.vault,
        email: provedAddress(input.email),
        intent: input.intent,
        addressHash,
        dailyMax: input.dailyMax,
        now,
      }),
    );
  }

  /**
   * Writes what became of a code's one mail, once, while its row still says "sending". When the
   * provider refused the whole account, the owner is told in the same transaction:
   * sign_in_mail_refused, about the UTC day, so once a day however many mails it refuses. Nothing
   * of the mail or its address goes with it.
   */
  async emailCodeMailed(id: string, outcome: BuyerMailOutcome): Promise<void> {
    if (!UUID.test(id)) {
      return;
    }
    const day = this.deps.clock.now().toISOString().slice(0, 10);
    await systemRun(this.deps.db, async (tx) => {
      const written = await recordEmailCodeMail(
        tx,
        outcome.status === "sent"
          ? { id, status: "sent", ref: outcome.ref }
          : { id, status: outcome.status },
      );
      if (written && outcome.status === "failed" && outcome.account) {
        await tellOwner(tx, { fault: "sign_in_mail_refused", about: day });
      }
    });
  }

  /** Whether a request for a code is still open for the code page (emailRequestIsOpen). */
  async emailRequestOpen(id: string): Promise<boolean> {
    if (!UUID.test(id)) {
      return false;
    }
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, (tx) => emailRequestIsOpen(tx, { id, now }));
  }

  /**
   * One try at a code, and what a right one proves, in one owner transaction, so that a code's use
   * and what it does happen together or not at all. `id` and `intent` come from the browser's
   * sealed cookie, and for verify `session` is the route's own live session, the one the cookie
   * names.
   *
   * - "signin": the try (tryEmailCode); a right code for a sign-in request signs the browser in to
   *   the account its address opens (signInByProvedAddress), or "closed".
   * - "verify": the locks Connect Google takes, in its order (the cap's, the one lock of all
   *   accounts, the buyer's), then the session must be the buyer's and live, or nothing is tried
   *   ("over"); then the try, and a right code for a verify request proves its address on the
   *   buyer's account (proveAddressForBuyer, which takes the same locks again: they are held).
   *
   * A right code whose row says another intent is "over"; it cannot be, since the cookie is sealed
   * with the row's own intent.
   */
  async redeemEmailCode(
    input:
      | { intent: "signin"; id: string; typed: unknown }
      | { intent: "verify"; id: string; typed: unknown; session: GoogleConnectSession },
  ): Promise<EmailRedeemed> {
    if (!UUID.test(input.id)) {
      return { kind: "over" };
    }
    const now = this.deps.clock.now();
    const { vault } = this.deps;
    return systemRun(this.deps.db, async (tx): Promise<EmailRedeemed> => {
      if (input.intent === "signin") {
        const tried = await tryEmailCode(tx, { vault, id: input.id, typed: input.typed, now });
        if (tried.kind !== "right") {
          return tried;
        }
        if (tried.intent !== "signin") {
          return { kind: "over" };
        }
        return signInByProvedAddress(tx, { email: tried.email, now });
      }
      const { session } = input;
      if (!UUID.test(session.customerId) || !UUID.test(session.sessionId)) {
        return { kind: "over" };
      }
      await lockCap(tx);
      await lockGoogleAccounts(tx);
      await lockCustomer(tx, session.customerId);
      if (!(await isBuyersLiveSession(tx, session, now))) {
        return { kind: "over" };
      }
      const tried = await tryEmailCode(tx, { vault, id: input.id, typed: input.typed, now });
      if (tried.kind !== "right") {
        return tried;
      }
      if (tried.intent !== "verify") {
        return { kind: "over" };
      }
      const proved = await proveAddressForBuyer(tx, { session, email: tried.email, now });
      switch (proved) {
        case "proved":
        case "already":
          return { kind: "verified" };
        case "taken":
          return { kind: "taken" };
        case "has_other":
          return { kind: "has_other" };
        case "no_session":
          return { kind: "over" };
      }
    });
  }

  /**
   * Who the cookie's value names, if its session is still good: a buyer. One read of the session
   * with its account and its buyer, who is the session's own customer for a texted link's and the
   * account's own customer for one an account started (every account has one from the moment it
   * is made, docs/account.md). A buyer whose deletion has closed the door opens no
   * session (their sessions were ended at the door; this holds one a sign-in made at the same
   * moment).
   */
  async visitor(secret: string | undefined): Promise<Visitor | undefined> {
    if (secret === undefined || !SECRET_SHAPE.test(secret)) {
      return undefined;
    }
    const now = this.deps.clock.now();
    const row = await systemRun(this.deps.db, async (tx) => {
      const [found] = await tx
        .select({
          id: webSessions.id,
          lastUsedAt: webSessions.lastUsedAt,
          createdAt: webSessions.createdAt,
          accountId: webSessions.accountId,
          customerId: webSessions.customerId,
          via: webSessions.via,
          buyerId: customers.id,
        })
        .from(webSessions)
        .leftJoin(webAccounts, eq(webAccounts.id, webSessions.accountId))
        .leftJoin(
          customers,
          eq(customers.id, sql`coalesce(${webSessions.customerId}, ${webAccounts.customerId})`),
        )
        .where(
          and(
            eq(webSessions.secretHash, sha256Hex(secret)),
            isNull(customers.closingAt),
            isNull(webSessions.endedAt),
            gt(webSessions.expiresAt, now),
            gt(webSessions.lastUsedAt, new Date(now.getTime() - SESSION_IDLE_MS)),
          ),
        )
        .limit(1);
      if (found && now.getTime() - found.lastUsedAt.getTime() > SESSION_TOUCH_MS) {
        await tx.update(webSessions).set({ lastUsedAt: now }).where(eq(webSessions.id, found.id));
      }
      return found;
    });
    if (!row) {
      return undefined;
    }
    const formToken = formTokenFor(secret);
    const via = sessionVia(row);
    if (row.buyerId !== null) {
      return {
        kind: "buyer",
        session: {
          id: row.id,
          customerId: row.buyerId,
          formToken,
          via,
          byTextedLink: via === "link",
          signedInAt: row.createdAt,
        },
        ...(row.accountId !== null ? { accountId: row.accountId } : {}),
      };
    }
    // An account made before every account had a customer (drizzle/0062) opens nothing: signing in
    // again gives it its customer (ownCustomer).
    return undefined;
  }

  /** The buyer's session a cookie's value names, if it is still good. */
  async session(secret: string | undefined): Promise<Session | undefined> {
    const visitor = await this.visitor(secret);
    return visitor?.kind === "buyer" ? visitor.session : undefined;
  }

  /**
   * Whether the session was made no longer than `ms` ago, on the clock this service makes sessions
   * by. "Delete my data" asks it at the page and again at the button (src/http/account.ts). A
   * session dated after now is fresh only by SESSION_CLOCK_SKEW_MS: one server may have made it by
   * a clock a little ahead of this one's, and anything more would stretch the minutes without end.
   */
  signedInWithin(session: Session, ms: number): boolean {
    const age = this.deps.clock.now().getTime() - session.signedInAt.getTime();
    return age >= -SESSION_CLOCK_SKEW_MS && age <= ms;
  }

  /** Whether a form carried the token of this session or visitor. Compared in constant time. */
  formTokenMatches(session: { formToken: string }, given: unknown): boolean {
    if (typeof given !== "string") {
      return false;
    }
    const a = Buffer.from(sha256Hex(given), "hex");
    const b = Buffer.from(sha256Hex(session.formToken), "hex");
    return timingSafeEqual(a, b);
  }

  /**
   * What the buyer's account page shows (src/account/account-view.ts). Read inside the buyer's
   * own scope: the run role may read all of it, so nothing here needs the owner.
   */
  async settings(customerId: string): Promise<AccountFacts | undefined> {
    return customerScope(this.deps.db, customerId).run((tx) =>
      readAccountView(tx, { customerId, now: this.deps.clock.now(), plans: this.deps.plans }),
    );
  }

  /**
   * Turns the use of the buyer's conversations to improve Ambaron off or on, as the owner role. The
   * customer id must come from the session and from nowhere else.
   */
  async setImprovement(customerId: string, on: boolean): Promise<boolean> {
    return systemRun(this.deps.db, (tx) =>
      setImprovementUse(tx, customerId, on, this.deps.clock.now()),
    );
  }

  /** Ends the one session a cookie's value names. The buyer's other sessions go on. */
  async signOut(secret: string | undefined): Promise<void> {
    if (secret === undefined || !SECRET_SHAPE.test(secret)) {
      return;
    }
    await systemRun(this.deps.db, (tx) =>
      tx
        .update(webSessions)
        .set({ endedAt: this.deps.clock.now() })
        .where(and(eq(webSessions.secretHash, sha256Hex(secret)), isNull(webSessions.endedAt))),
    );
  }

  /**
   * Removes what is over: old sign-ups, old links, sessions that have ended, and a Google account
   * that signed in and never got a phone. Such an account is removed once it has no session left
   * (the sessions' own sweep runs first, here), no question about it is being asked on a phone now,
   * and it was made more than a day ago; pressing "Continue with Google" again makes it again. A
   * Google account tied to a buyer is never swept: it goes by Disconnect or by the buyer's
   * deletion.
   *
   * Locks: the cap's lock, then the one lock of all Google accounts, both before any row, so that
   * no Connect or tie on the phone runs between this step's read of an account and its delete, and
   * no tie waits on a code's row this step has touched (the sessions' delete below empties
   * signups.web_session_id). The ties, Connect and Disconnect take the two in the same order, and
   * nothing takes the Google accounts' lock and then the cap's. The candidates are taken FOR UPDATE SKIP LOCKED: a sign-in holds its
   * account's row while it makes a session, and such an account is left for the next pass. The
   * delete tests again that no session names the account.
   */
  async sweep(): Promise<void> {
    const now = this.deps.clock.now();
    await systemRun(this.deps.db, async (tx) => {
      // The cap's lock first, as every path that changes a sign-up or a waitlist row takes it
      // (CAP_LOCK in src/account/waitlist.ts): without it, this and inviteNext could take the same
      // rows in opposite orders. A Google account's codes go with it below, under this lock too.
      await lockCap(tx);
      await lockGoogleAccounts(tx);
      await sweepSignUps(tx, now);
      // State tokens and invitations from the waitlist that have run out. The rows stay.
      await sweepWaitlist(tx, now);
      // A link is kept for two days after it was made, because the daily limit counts them.
      await tx
        .delete(signinLinks)
        .where(lt(signinLinks.createdAt, new Date(now.getTime() - 2 * DAY_MS)));
      await tx
        .delete(webSessions)
        .where(
          or(
            isNotNull(webSessions.endedAt),
            lt(webSessions.expiresAt, now),
            lt(webSessions.lastUsedAt, new Date(now.getTime() - SESSION_IDLE_MS)),
          ),
        );
      // Only an account with no customer is ever swept: a row from before every account had one
      // (drizzle/0062). An account with a customer is a free account, kept until its own deletion.
      const noSession = notExists(
        tx
          .select({ id: webSessions.id })
          .from(webSessions)
          .where(eq(webSessions.accountId, webAccounts.id)),
      );
      const abandoned = (
        await tx
          .select({ id: webAccounts.id })
          .from(webAccounts)
          .where(
            and(
              isNull(webAccounts.customerId),
              or(isNull(webAccounts.askedUntil), lt(webAccounts.askedUntil, now)),
              lt(webAccounts.createdAt, new Date(now.getTime() - DAY_MS)),
              noSession,
            ),
          )
          .for("update", { skipLocked: true })
      ).map((row) => row.id);
      if (abandoned.length > 0) {
        await tx
          .delete(webAccounts)
          .where(
            and(inArray(webAccounts.id, abandoned), isNull(webAccounts.customerId), noSession),
          );
      }
    });
    // The codes mailed to prove an address, a day after each was asked for. A transaction of its
    // own: it takes none of the locks above, and a try at a code holds its row only briefly.
    await systemRun(this.deps.db, (tx) => sweepEmailCodes(tx, now));
  }
}

/** A uuid as the database writes one: what a form or a cookie must name before it is looked up. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Starts a session and returns its secret, which goes into the cookie and is stored only as a
 * hash. The one place a session is made, for exactly one of two (a CHECK holds it): a customer, by
 * a texted link's tap (`via = 'link'`); or an account, by "Continue with Google" (`'google'`) or a
 * mailed code (`'email'`), with no customer of its own, so that it opens whichever buyer's page
 * the account is tied to when it is read, and so that removing the account deletes the session
 * (web_sessions.google_account_id, ON DELETE CASCADE). Every session this version makes records
 * its way in; only the server of the version before it writes none (sessionVia).
 */
async function startSession(
  tx: Tx,
  owner: { customerId: string } | { accountId: string; via: "google" | "email" },
  now: Date,
): Promise<string> {
  const secret = newToken();
  await tx.insert(webSessions).values({
    customerId: "customerId" in owner ? owner.customerId : null,
    accountId: "accountId" in owner ? owner.accountId : null,
    via: "accountId" in owner ? owner.via : "link",
    secretHash: sha256Hex(secret),
    expiresAt: new Date(now.getTime() + SESSION_LIFE_MS),
    lastUsedAt: now,
    createdAt: now,
  });
  return secret;
}

/**
 * Whether another account's customer holds nothing yet (isBare), read under that customer's own
 * lock, so that nothing of theirs (a search or a car made on the website) is written between this
 * answer and the removal of the bare customer that follows it. The callers hold the cap's lock, the
 * one lock of all accounts and the buyer's own, which nothing that writes such a customer's rows
 * takes, so taking this customer's lock after them waits on nobody who waits on them.
 */
async function lockedBare(tx: Tx, customerId: string): Promise<boolean> {
  await lockCustomer(tx, customerId);
  return isBare(tx, customerId);
}

/**
 * The customer an account opens, in the caller's owner transaction, its row already read FOR
 * UPDATE: its own. An account made before every account had a customer (drizzle/0062) is given one
 * here, at its sign-in, with its address on the card.
 */
async function ownCustomer(
  tx: Tx,
  account: { id: string; customerId: string | null },
  email: string,
  now: Date,
): Promise<string> {
  if (account.customerId !== null) {
    return account.customerId;
  }
  const customerId = await makeAccountCustomer(tx, { email, now });
  const [given] = await tx
    .update(webAccounts)
    .set({ customerId })
    .where(and(eq(webAccounts.id, account.id), isNull(webAccounts.customerId)))
    .returning({ id: webAccounts.id });
  if (given) {
    return customerId;
  }
  await removeBareCustomer(tx, customerId);
  const [current] = await tx
    .select({ customerId: webAccounts.customerId })
    .from(webAccounts)
    .where(eq(webAccounts.id, account.id))
    .limit(1);
  if (!current?.customerId) {
    throw new Error("an account's customer was neither given nor found");
  }
  return current.customerId;
}

/** The key an address is found by: the whole address in lower case. A cleaned address is ASCII. */
function addressKey(email: string): string {
  return email.toLowerCase();
}

/** An address a caller says a code proved, held to what cleanSignUpEmail keeps, or a fault. */
function provedAddress(email: string): string {
  const clean = cleanSignUpEmail(email);
  if (clean === undefined || clean !== email) {
    throw new Error("a proved address was not one cleanSignUpEmail keeps");
  }
  return clean;
}

/**
 * For "Continue with Google" with a Google account not seen before whose address Google is
 * authoritative for: adds it to the account a mailed code proved that address on, when that
 * account has no Google account yet (docs/account.md, "One account, two ways to prove it"). The
 * account's row is read FOR UPDATE and written only while it still has none. Undefined when there
 * is no such account (or the Google account is not new, which the caller finds by its id); the
 * account's id when it was joined; "closed", with nothing written, when the account is a buyer's
 * whose deletion has closed the door.
 */
async function joinGoogleToProved(
  tx: Tx,
  google: { googleSub: string; googleEmail: string; googleAuthoritative: boolean },
): Promise<string | "closed" | undefined> {
  if (!google.googleAuthoritative) {
    return undefined;
  }
  const [known] = await tx
    .select({ id: webAccounts.id })
    .from(webAccounts)
    .where(eq(webAccounts.googleSub, google.googleSub))
    .limit(1);
  if (known) {
    return undefined;
  }
  const [proved] = await tx
    .select({ id: webAccounts.id, customerId: webAccounts.customerId })
    .from(webAccounts)
    .where(
      and(
        eq(webAccounts.provedEmailKey, addressKey(google.googleEmail)),
        isNull(webAccounts.googleSub),
      ),
    )
    .limit(1)
    .for("update");
  if (!proved) {
    return undefined;
  }
  if (proved.customerId !== null && (await isClosing(tx, proved.customerId))) {
    return "closed";
  }
  const [joined] = await tx
    .update(webAccounts)
    .set(google)
    .where(and(eq(webAccounts.id, proved.id), isNull(webAccounts.googleSub)))
    .returning({ id: webAccounts.id });
  return joined?.id;
}

/** The account an address a mailed code proved signs in to, and how it was found. */
export type ProvedAddressAccount =
  | {
      kind: "account";
      accountId: string;
      /** The customer it opens: its own, made with it (docs/account.md, "Every account has a customer"). */
      customerId: string;
      /**
       * "proved": the address was proved on it before; "joined": it is the Google account Google
       * is authoritative for that address on, and the address is proved on it now; "made": it is
       * new (or another request made it at the same moment).
       */
      how: "proved" | "joined" | "made";
    }
  | { kind: "closed" };

/**
 * Finds or makes the account for an address a mailed code has just proved, in the caller's owner
 * transaction (docs/account.md, "One account, two ways to prove it"). In this order, and by
 * nothing else:
 * 1. the account that has this address proved;
 * 2. else the one account whose Google address is this address and for which Google is
 *    authoritative, with no proved address yet: the address is proved on it now, and it is the
 *    same account Google opens. When two such accounts exist (Google gave one address to two of
 *    its ids, which a recycled Workspace address can), neither is joined;
 * 3. else a new account that holds the proved address and nothing else.
 * An address on a buyer's card, a sign-up's, the waitlist's, and a Google address Google is not
 * authoritative for are never matched. The row found is read FOR UPDATE. An account tied to a buyer
 * whose deletion has closed the door answers "closed", and nothing is written. This changes no
 * buyer, no customer_id and no session: joining a proved address to an account is not a tie.
 *
 * Takes no advisory lock: the caller may hold a code's row of its own first. Two requests for one
 * new address make one account (the insert does nothing on the unique key, and the row is then
 * read). Known limit: a "Continue with Google" for that address and a code for it at the same
 * moment can make two accounts, one Google's and one the code's; the code's then answers later
 * codes, and the unique key keeps the address on one of them.
 */
export async function accountForProvedAddress(
  tx: Tx,
  input: { email: string; now: Date },
): Promise<ProvedAddressAccount> {
  const email = provedAddress(input.email);
  const key = addressKey(email);
  const proved = { provedEmail: email, provedEmailKey: key, emailProvedAt: input.now };
  const answer = async (
    row: { id: string; customerId: string | null },
    how: "proved" | "joined" | "made",
  ): Promise<ProvedAddressAccount> => {
    if (row.customerId !== null && (await isClosing(tx, row.customerId))) {
      return { kind: "closed" };
    }
    // An account made before every account had a customer gets its own here.
    const customerId = await ownCustomer(tx, row, email, input.now);
    return { kind: "account", accountId: row.id, customerId, how };
  };
  const byKey = async () =>
    (
      await tx
        .select({ id: webAccounts.id, customerId: webAccounts.customerId })
        .from(webAccounts)
        .where(eq(webAccounts.provedEmailKey, key))
        .limit(1)
        .for("update")
    )[0];
  const found = await byKey();
  if (found) {
    return answer(found, "proved");
  }
  const google = await tx
    .select({ id: webAccounts.id, customerId: webAccounts.customerId })
    .from(webAccounts)
    .where(
      and(
        sql`lower(${webAccounts.googleEmail}) = ${key}::text`,
        eq(webAccounts.googleAuthoritative, true),
        isNull(webAccounts.provedEmailKey),
      ),
    )
    .limit(2)
    .for("update");
  const [only] = google;
  if (google.length === 1 && only) {
    if (only.customerId !== null && (await isClosing(tx, only.customerId))) {
      return { kind: "closed" };
    }
    const [joined] = await tx
      .update(webAccounts)
      .set(proved)
      .where(and(eq(webAccounts.id, only.id), isNull(webAccounts.provedEmailKey)))
      .returning({ id: webAccounts.id, customerId: webAccounts.customerId });
    if (joined) {
      return answer(joined, "joined");
    }
  }
  // A new account and its own customer are made together, in this
  // transaction; when another request made the account first, the customer
  // made here is removed again.
  const customerId = await makeAccountCustomer(tx, { email, now: input.now });
  const [inserted] = await tx
    .insert(webAccounts)
    .values({ ...proved, customerId, createdAt: input.now })
    .onConflictDoNothing({ target: webAccounts.provedEmailKey })
    .returning({ id: webAccounts.id });
  if (!inserted) {
    await removeBareCustomer(tx, customerId);
  }
  const made = await byKey();
  if (!made) {
    throw new Error("the account for a proved address was neither made nor found");
  }
  return answer(made, "made");
}

/**
 * Signs a browser in by an address a mailed code has just proved, in the caller's owner
 * transaction: the account `accountForProvedAddress` finds or makes, and a session for it started
 * by a code (`via = 'email'`). The session names the account and no customer, as a Google one
 * does: it opens the buyer the account is tied to when it is read, or "One step left". "closed"
 * starts nothing. Earlier sessions of the account are left as they are: this is a sign-in, not a
 * tie, and nobody new comes into the account by it.
 */
export async function signInByProvedAddress(
  tx: Tx,
  input: { email: string; now: Date },
): Promise<EmailSignInAnswer> {
  const account = await accountForProvedAddress(tx, input);
  if (account.kind === "closed") {
    return { kind: "closed" };
  }
  return {
    kind: "session",
    secret: await startSession(tx, { accountId: account.accountId, via: "email" }, input.now),
  };
}

/**
 * Proves an address on a signed-in buyer's account, in the caller's owner transaction, once a code
 * mailed to it was typed in that buyer's own session: the account page's Verify (docs/account.md,
 * "One account, two ways to prove it"). The address is the one on the buyer's card; the caller
 * reads it from the card and never from a form. The answers are `ProveAnswer`'s.
 *
 * - The buyer has an account with this address proved: "already". With another proved: "has_other".
 * - The address is proved on another account: "taken" when it has a buyer. One with no buyer yet
 *   is the buyer's from now on when they have no account (adopted); when they have one, it is
 *   merged into theirs only when it holds nothing but the proved address (it is removed, its codes
 *   first, and its sessions by the cascade), and is otherwise "taken".
 * - Else the one account whose Google address it is, Google being authoritative for it: when that
 *   is the buyer's own, the address is proved on it; one with no buyer yet, when the buyer has no
 *   account, is adopted and the address proved on it; one that is another buyer's is "taken"; and
 *   when the buyer has an account and that one has no buyer, it is left alone and the address is
 *   proved on the buyer's.
 * - Else the address is proved on the buyer's account, or on one made now and tied to them.
 *
 * An account adopted here was opened before this tie, perhaps in another browser: every session
 * it had is deleted and its waiting codes are ended (expireGoogleCodes), as at the phone's YES and
 * Connect Google, so that no earlier browser comes into the buyer's account. The buyer's own
 * session is not an account's session and is not touched.
 *
 * Locks, as Connect Google takes them, first in the transaction, before any row of a sign-up, an
 * account or a code: the cap's lock (an adoption ends codes, CAP_LOCK in src/account/waitlist.ts),
 * the one lock of all accounts (lockGoogleAccounts), the buyer's lock, then the session's row and
 * the accounts' rows FOR UPDATE.
 */
export async function proveAddressForBuyer(
  tx: Tx,
  input: { session: GoogleConnectSession; email: string; now: Date },
): Promise<ProveAnswer> {
  const email = provedAddress(input.email);
  const key = addressKey(email);
  const { session, now } = input;
  if (!UUID.test(session.customerId) || !UUID.test(session.sessionId)) {
    return "no_session";
  }
  await lockCap(tx);
  await lockGoogleAccounts(tx);
  await lockCustomer(tx, session.customerId);
  if (!(await isBuyersLiveSession(tx, session, now))) {
    return "no_session";
  }
  const proved = { provedEmail: email, provedEmailKey: key, emailProvedAt: now };
  const accountColumns = {
    id: webAccounts.id,
    customerId: webAccounts.customerId,
    provedEmailKey: webAccounts.provedEmailKey,
    googleSub: webAccounts.googleSub,
  };
  const [own] = await tx
    .select(accountColumns)
    .from(webAccounts)
    .where(eq(webAccounts.customerId, session.customerId))
    .limit(1)
    .for("update");
  if (own?.provedEmailKey === key) {
    return "already";
  }
  if (own && own.provedEmailKey !== null) {
    return "has_other";
  }
  const proveOnOwn = async (ownId: string): Promise<ProveAnswer> => {
    const [done] = await tx
      .update(webAccounts)
      .set(proved)
      .where(and(eq(webAccounts.id, ownId), isNull(webAccounts.provedEmailKey)))
      .returning({ id: webAccounts.id });
    if (!done) {
      throw new Error("the buyer's account changed while its row was locked");
    }
    return "proved";
  };
  const adopt = async (
    account: { id: string; customerId: string | null },
    alsoProve: boolean,
  ): Promise<ProveAnswer> => {
    const accountId = account.id;
    const [adopted] = await tx
      .update(webAccounts)
      .set({
        customerId: session.customerId,
        connectedAt: now,
        askedCustomerId: null,
        askedUntil: null,
        askedEventId: null,
        askedSessionId: null,
        ...(alsoProve ? proved : {}),
      })
      .where(
        and(
          eq(webAccounts.id, accountId),
          account.customerId === null
            ? isNull(webAccounts.customerId)
            : eq(webAccounts.customerId, account.customerId),
        ),
      )
      .returning({ id: webAccounts.id });
    if (!adopted) {
      throw new Error("an account with no buyer changed while its row was locked");
    }
    // The account's own customer held nothing but the account: it goes.
    if (account.customerId !== null) {
      await removeBareCustomer(tx, account.customerId);
    }
    await tx.delete(webSessions).where(eq(webSessions.accountId, accountId));
    await expireGoogleCodes(tx, accountId, now);
    return "proved";
  };
  // An account is another buyer's when its customer holds anything beyond the account itself
  // (docs/account.md, "Every account has a customer"); a bare one is nobody's yet.
  const othersBuyer = async (row: { customerId: string | null }): Promise<boolean> =>
    row.customerId !== null &&
    row.customerId !== session.customerId &&
    !(await lockedBare(tx, row.customerId));
  const [holder] = await tx
    .select(accountColumns)
    .from(webAccounts)
    .where(eq(webAccounts.provedEmailKey, key))
    .limit(1)
    .for("update");
  if (holder) {
    if (await othersBuyer(holder)) {
      return "taken";
    }
    if (!own) {
      return adopt(holder, false);
    }
    if (holder.googleSub !== null) {
      return "taken";
    }
    await tx.delete(signups).where(eq(signups.accountId, holder.id));
    await tx.delete(webAccounts).where(eq(webAccounts.id, holder.id));
    if (holder.customerId !== null) {
      await removeBareCustomer(tx, holder.customerId);
    }
    return proveOnOwn(own.id);
  }
  const google = await tx
    .select(accountColumns)
    .from(webAccounts)
    .where(
      and(
        sql`lower(${webAccounts.googleEmail}) = ${key}::text`,
        eq(webAccounts.googleAuthoritative, true),
      ),
    )
    .limit(2)
    .for("update");
  for (const row of google) {
    if (await othersBuyer(row)) {
      return "taken";
    }
  }
  if (own) {
    return proveOnOwn(own.id);
  }
  const [only] = google;
  if (google.length === 1 && only && only.provedEmailKey === null) {
    return adopt(only, true);
  }
  await tx.insert(webAccounts).values({
    ...proved,
    customerId: session.customerId,
    connectedAt: now,
    createdAt: now,
  });
  return "proved";
}

/**
 * Whether a session is live now and is this buyer's: one a texted link started for them, or one
 * their own Google account started. Read from its row, under the caller's locks, for a connect,
 * and the row is locked FOR UPDATE: a sign-out of this session updates the row, so the two take
 * turns, and one that committed first leaves no live session here. A buyer whose deletion has
 * closed the door has no live session.
 */
async function isBuyersLiveSession(
  tx: Tx,
  session: GoogleConnectSession,
  now: Date,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: webSessions.id })
    .from(webSessions)
    .leftJoin(webAccounts, eq(webAccounts.id, webSessions.accountId))
    .where(
      and(
        eq(webSessions.id, session.sessionId),
        or(
          eq(webSessions.customerId, session.customerId),
          eq(webAccounts.customerId, session.customerId),
        ),
        isNull(webSessions.endedAt),
        gt(webSessions.expiresAt, now),
        gt(webSessions.lastUsedAt, new Date(now.getTime() - SESSION_IDLE_MS)),
      ),
    )
    .limit(1)
    .for("update", { of: webSessions });
  return row !== undefined && !(await isClosing(tx, session.customerId));
}

// ---------- Email to a customer (docs/alerts.md, "Alerts by email") ----------

/**
 * The address an email to the customer goes to: the address a mailed code proved on their web
 * account, or else the address Google gave for it only when Google is authoritative for it
 * (`email_authoritative`: a Gmail address, or a Workspace account's, by its `hd` claim);
 * undefined otherwise. Google's "Verify the Google ID token" page: "When email does not contain a
 * @gmail.com suffix and hd is absent, Google is not authoritative", and email_verified may be true
 * only because Google verified the address when the account was made, so the mailbox may since
 * have changed hands, and an alert would carry the buyer's search and their stop and resume links
 * to whoever holds it now. Read by the owner, in the caller's transaction, when an email is sent
 * and when the channel is chosen; never stored on the email's action.
 */
export async function mailAddressOf(tx: Tx, customerId: string): Promise<string | undefined> {
  const rows = await tx
    .select({
      proved: webAccounts.provedEmail,
      google: webAccounts.googleEmail,
      authoritative: webAccounts.googleAuthoritative,
    })
    .from(webAccounts)
    .where(eq(webAccounts.customerId, customerId))
    .orderBy(webAccounts.createdAt);
  for (const row of rows) {
    const address = row.proved ?? (row.authoritative === true ? row.google : null);
    if (address) {
      return address;
    }
  }
  return undefined;
}

/**
 * The same test as mailAddressOf, as a condition on a query of the owner's: true where the customer
 * in `customerId` has an address an email may go to. The idle pause filters on it before its limit
 * (src/alerts/mail-housekeeping.ts), so that the web accounts' table is still named only here.
 */
export function mailAddressExists(customerId: AnyColumn): SQL {
  return sql`exists (select 1 from ${webAccounts} where ${webAccounts.customerId} = ${customerId} and (${webAccounts.provedEmail} is not null or (${webAccounts.googleEmail} is not null and ${webAccounts.googleAuthoritative})))`;
}

/**
 * Whether an email to the customer has an address to go to, for the choice of the way their alerts
 * go (src/alerts/channel.ts). Read as the owner, since the web accounts' table is the owner's alone.
 */
export function hasMailAddress(db: Db, customerId: string): Promise<boolean> {
  return systemRun(db, async (tx) => (await mailAddressOf(tx, customerId)) !== undefined);
}
