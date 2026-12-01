// The buyer's account on the website: sign-ups, sign-in links, sessions and Google links.
//
// This is the one file that reaches the tables behind the website (with signups.ts and
// waitlist.ts beside it). None of them
// has a grant for the run role, so every query here runs as the owner, through
// systemRun, and a link or a session is found by its hash before any customer is known.
// That is why this file is on the short list in test/architecture.test.ts. Nothing here is
// handed to a tool. One method, accountLink, is reached from the chat, through billing's
// PlanLinks: a fixed command or a plan tool can ask code to text the buyer a link to their
// account page, and the link is made here, sealed here and put into the text by the outbox, so
// no model run ever holds it (docs/account.md, rule 3).

import { timingSafeEqual } from "node:crypto";
import { and, count, desc, eq, gt, isNotNull, isNull, lt, or } from "drizzle-orm";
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
  customerCards,
  customerIdentities,
  googleLinks,
  signinLinks,
  signups,
  webSessions,
} from "../db/schema.js";
import { type Claim, customerScope, renewClaim, systemRun } from "../db/scope.js";
import type { Vault } from "../secrets/vault.js";
import { secretPlaceholder } from "../secrets/vault.js";
import { type AccountFacts, readAccountView } from "./account-view.js";
import type { GoogleLinkView, GoogleProof, GoogleSignInAnswer } from "./google-types.js";
import { cleanSignUpEmail, isGoogleSub, storeSignUp, sweepSignUps } from "./signups.js";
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
/** How often a session's last use is written down. Not on every page, to spare the writes. */
const SESSION_TOUCH_MS = 5 * MINUTE_MS;
/** Sign-ups one network address may make in a day, and all addresses together. */
export const SIGNUPS_PER_ADDRESS = 10;
export const SIGNUPS_IN_ALL = 2000;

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
 * cancel Plus or change their card (docs/billing.md, rule 11). Billing's texts are in
 * src/billing/wording.ts, which exports this one too. It is written here, beside SIGNIN_TEXT,
 * because it is a sign-in text like that one, with the same placeholder and the same minutes:
 * this file uses it, so were it written there, each file would import the other, and the
 * minutes could be read before they were set.
 */
export const MANAGE_PLAN_TEXT = `You can change your card or cancel Plus on your account page. Sign in here: ${secretPlaceholder(SIGNIN_LINK)} The link works once and expires in ${LINK_LIFE_MINUTES} minutes.`;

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
  /** The sign-up cap's settings (docs/waitlist.md). With none, or no SIGNUP_CAP, there is no cap. */
  cap?: CapSettings | undefined;
  /** The settings the plans are made from, for the account page's plan and its limits. */
  plans: PlanSettings;
  /**
   * Whether "Continue with Google" is on: both GOOGLE_ settings are given. Off, the account
   * page's Google row is "off" (googleLinkOf).
   */
  googleEnabled?: boolean | undefined;
}

export interface Session {
  customerId: string;
  /** What every form on a signed-in page must carry back. */
  formToken: string;
}

export type SignUpResult =
  | { ok: true; code: string }
  | { ok: false; reason: "email" | "limit" }
  /**
   * Every place under SIGNUP_CAP is taken, so the address is on the waitlist. The token is for
   * the waitlist page's state form, and is kept nowhere.
   */
  | { ok: false; reason: "full"; stateToken: string };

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
    return this.signUpAs(email, undefined, address);
  }

  /**
   * A sign-up made with "Continue with Google" on the sign-up page: signUp's own path, with the
   * same cap, waitlist, limits and answer, for the address Google proved, and Google's id for the
   * account and whether Google is authoritative kept on the row beside it (docs/account.md,
   * "Signing in with Google"). Like a typed one it signs nobody in, and its code is claimed by the
   * buyer's first text, which leaves a pending Google link. The address is never matched against
   * anyone's: a typed sign-up or a customer with the same address is neither found nor touched.
   * When the cap puts the address on the waitlist, nothing of Google's is kept there.
   */
  async signUpWithGoogle(proof: GoogleProof, address: string | undefined): Promise<SignUpResult> {
    const email = cleanSignUpEmail(proof.email);
    if (!email || !isGoogleSub(proof.sub)) {
      return { ok: false, reason: "email" };
    }
    return this.signUpAs(
      email,
      { sub: proof.sub, authoritative: proof.authoritative === true },
      address,
    );
  }

  private async signUpAs(
    email: string,
    google: { sub: string; authoritative: boolean } | undefined,
    address: string | undefined,
  ): Promise<SignUpResult> {
    const now = this.deps.clock.now();
    const addressHash =
      address === undefined
        ? undefined
        : this.deps.vault.keyedHash("ambaron sign-up address", address);
    return systemRun(this.deps.db, async (tx): Promise<SignUpResult> => {
      // The cap's lock before the sign-ups key and before any row, in the one order every path
      // keeps (CAP_LOCK in src/account/waitlist.ts), so the count and the insert below are one
      // consistent reading. It is taken with no cap set too: the order is the same either way.
      await lockCap(tx);
      await lockKey(tx, "ambaron sign-ups");
      await sweepSignUps(tx, now);
      const since = new Date(now.getTime() - DAY_MS);
      const [all] = await tx
        .select({ total: count() })
        .from(signups)
        .where(gt(signups.createdAt, since));
      // A row the form put on the waitlist counts as a sign-up does (docs/waitlist.md).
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
        // and the first to text gets a free place (docs/waitlist.md). No room, the waitlist.
        const taken = await placesTaken(tx, now);
        if (taken.customers + taken.held >= cap) {
          return {
            ok: false,
            reason: "full",
            stateToken: await listFromForm(tx, { email, addressHash, now }),
          };
        }
      }
      return { ok: true, code: await storeSignUp(tx, { email, addressHash, now, google }) };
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
    // would look across every customer's messages.
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    const now = this.deps.clock.now();
    const actionId = await systemRun(this.deps.db, async (tx) => {
      // Requests for one customer take turns, the form's and the chat's alike, so neither way's
      // limits can be raced.
      await lockCustomer(tx, customerId);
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
   * when the buyer asked in the chat to cancel Plus or change their card (docs/billing.md, rule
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
  }): Promise<AccountLinkAnswer> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx): Promise<AccountLinkAnswer> => {
      await lockCustomer(tx, input.customerId);
      if (input.claim) {
        await renewClaim(tx, input.claim);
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
        body: MANAGE_PLAN_TEXT,
        now,
        via: "chat",
        key: input.key,
        runId: input.runId,
      });
      return { kind: "recorded", action };
    });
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
      grant: allowSignInLink(input.via === "form" ? "website" : "chat"),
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
      return startSession(tx, used.customerId, now);
    });
  }

  /**
   * "Continue with Google" on the sign-in or sign-up page, for a Google account Google has just
   * proved (docs/account.md, "Signing in with Google"). Looked up by Google's id for the account
   * alone, never by the address: allowed on an account, a new session for it, the same session a
   * texted link starts; asked for and not yet allowed, `pending`, which signs nobody in; on no
   * account, `unknown`. Changes nothing but the new session.
   */
  async googleSignIn(proof: GoogleProof): Promise<GoogleSignInAnswer> {
    if (!isGoogleSub(proof.sub)) {
      return { kind: "unknown" };
    }
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx): Promise<GoogleSignInAnswer> => {
      const [link] = await tx
        .select({ customerId: googleLinks.customerId, allowedAt: googleLinks.allowedAt })
        .from(googleLinks)
        .where(eq(googleLinks.sub, proof.sub))
        .limit(1);
      if (!link) {
        return { kind: "unknown" };
      }
      if (link.allowedAt === null) {
        return { kind: "pending" };
      }
      return { kind: "session", secret: await startSession(tx, link.customerId, now) };
    });
  }

  /**
   * Records, for the session's customer, that a Google account asked to sign in: a pending link,
   * which the buyer allows or removes on their account page. The customer id comes from the
   * session and from nowhere else.
   *
   * A Google account allowed on another customer is refused ("taken") and nothing is written. One
   * pending on another customer moves to this one: the session is the stronger claim. This
   * customer's own link for another Google account, pending or allowed, is replaced by the pending
   * one, so what the buyer allows is always what the page shows; its card is treated as `remove`
   * treats it. This customer's own link for the same account stays as it is when it is allowed,
   * and is asked again when it is pending.
   *
   * Locks: the one lock of all Google links first, then the buyer's own lock, and never another
   * customer's lock, so two customers' asks take turns and nothing waits in a circle. `allow` and
   * `remove` take the same two in the same order. The router's first text takes neither: it only
   * inserts a new customer's row and does nothing on a conflict, so the one thing that can cross
   * an ask is that insert taking the same Google account first; the ask's own insert then finds
   * the account taken and the ask throws, having changed nothing, and pressing again moves it.
   */
  async googleAsk(customerId: string, proof: GoogleProof): Promise<"asked" | "taken"> {
    const email = cleanSignUpEmail(proof.email);
    if (!email || !isGoogleSub(proof.sub)) {
      throw new Error("a Google account's proof was not in the shape the flow makes");
    }
    const authoritative = proof.authoritative === true;
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx): Promise<"asked" | "taken"> => {
      await lockKey(tx, GOOGLE_LINKS_LOCK);
      await lockCustomer(tx, customerId);
      const [holder] = await tx
        .select({ customerId: googleLinks.customerId, allowedAt: googleLinks.allowedAt })
        .from(googleLinks)
        .where(eq(googleLinks.sub, proof.sub))
        .limit(1);
      if (holder && holder.customerId !== customerId && holder.allowedAt !== null) {
        return "taken";
      }
      const [own] = await tx
        .select()
        .from(googleLinks)
        .where(eq(googleLinks.customerId, customerId))
        .limit(1);
      if (own && own.sub === proof.sub) {
        if (own.allowedAt === null) {
          await tx
            .update(googleLinks)
            .set({ email, emailAuthoritative: authoritative, askedAt: now })
            .where(eq(googleLinks.customerId, customerId));
        }
        return "asked";
      }
      if (holder && holder.customerId !== customerId) {
        // Pending on another customer, as read under the lock every writer but the first text
        // takes, and a first text never touches an existing row.
        await tx
          .delete(googleLinks)
          .where(and(eq(googleLinks.sub, proof.sub), isNull(googleLinks.allowedAt)));
      }
      if (own) {
        await tx.delete(googleLinks).where(eq(googleLinks.customerId, customerId));
        if (own.allowedAt !== null) {
          await unverifyCardFor(tx, customerId, own.email, now);
        }
      }
      const [written] = await tx
        .insert(googleLinks)
        .values({
          customerId,
          sub: proof.sub,
          email,
          emailAuthoritative: authoritative,
          askedAt: now,
          allowedAt: null,
        })
        .onConflictDoNothing()
        .returning({ customerId: googleLinks.customerId });
      if (!written) {
        throw new Error("the Google account was taken by another sign-up while it was asked for");
      }
      return "asked";
    });
  }

  /**
   * Allows the customer's pending Google link, from their account page, in a session a texted
   * link started. From then on, and only then, "Continue with Google" signs that Google account
   * in. In the same step, the card: when Google is authoritative for the link's address and it is
   * the card's address (compared without regard to case), the card's address becomes verified; a
   * card with no address takes the link's, verified exactly when Google is authoritative. Any
   * other card is left as it is. False when there is no pending link.
   */
  async googleAllow(customerId: string): Promise<boolean> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx) => {
      await lockKey(tx, GOOGLE_LINKS_LOCK);
      await lockCustomer(tx, customerId);
      const [allowed] = await tx
        .update(googleLinks)
        .set({ allowedAt: now })
        .where(and(eq(googleLinks.customerId, customerId), isNull(googleLinks.allowedAt)))
        .returning({ email: googleLinks.email, authoritative: googleLinks.emailAuthoritative });
      if (!allowed) {
        return false;
      }
      const card = await readCard(tx, customerId);
      const cardEmail = card.email;
      if (typeof cardEmail !== "string" || cardEmail.length === 0) {
        await writeCard(
          tx,
          customerId,
          { ...card, email: allowed.email, email_verified: allowed.authoritative },
          now,
        );
      } else if (allowed.authoritative && sameAddress(cardEmail, allowed.email)) {
        await writeCard(tx, customerId, { ...card, email_verified: true }, now);
      }
      return true;
    });
  }

  /**
   * Removes the customer's Google link, pending or allowed. When the card's address is the
   * link's (without regard to case), it is no longer marked verified: what verified it is gone.
   * False when there is no link.
   */
  async googleRemove(customerId: string): Promise<boolean> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx) => {
      await lockKey(tx, GOOGLE_LINKS_LOCK);
      await lockCustomer(tx, customerId);
      const [removed] = await tx
        .delete(googleLinks)
        .where(eq(googleLinks.customerId, customerId))
        .returning({ email: googleLinks.email });
      if (!removed) {
        return false;
      }
      await unverifyCardFor(tx, customerId, removed.email, now);
      return true;
    });
  }

  /**
   * The account page's Google row for the session's customer: off when Google sign-in is not
   * enabled; otherwise none, or the link's address and whether it is pending or allowed. Read as
   * the owner: the run role has no right on the table.
   */
  async googleLinkOf(customerId: string): Promise<GoogleLinkView> {
    if (this.deps.googleEnabled !== true) {
      return { state: "off" };
    }
    const [link] = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ email: googleLinks.email, allowedAt: googleLinks.allowedAt })
        .from(googleLinks)
        .where(eq(googleLinks.customerId, customerId))
        .limit(1),
    );
    if (!link) {
      return { state: "none" };
    }
    return link.allowedAt === null
      ? { state: "pending", email: link.email }
      : { state: "allowed", email: link.email };
  }

  /** The session a cookie's value names, if it is still good. */
  async session(secret: string | undefined): Promise<Session | undefined> {
    if (secret === undefined || !SECRET_SHAPE.test(secret)) {
      return undefined;
    }
    const now = this.deps.clock.now();
    const row = await systemRun(this.deps.db, async (tx) => {
      const [found] = await tx
        .select({
          id: webSessions.id,
          customerId: webSessions.customerId,
          lastUsedAt: webSessions.lastUsedAt,
        })
        .from(webSessions)
        .where(
          and(
            eq(webSessions.secretHash, sha256Hex(secret)),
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
    return row ? { customerId: row.customerId, formToken: formTokenFor(secret) } : undefined;
  }

  /** Whether a form carried the token of this session. Compared in constant time. */
  formTokenMatches(session: Session, given: unknown): boolean {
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

  /** Removes what is over: old sign-ups, old links and sessions that have ended. A Google link is never swept. */
  async sweep(): Promise<void> {
    const now = this.deps.clock.now();
    await systemRun(this.deps.db, async (tx) => {
      // The cap's lock first, as every path that changes a sign-up or a waitlist row takes it
      // (CAP_LOCK in src/account/waitlist.ts): without it, this and inviteNext could take the same
      // rows in opposite orders.
      await lockCap(tx);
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
    });
  }
}

/**
 * The one lock every change of a Google link but the first text's takes, before the buyer's own
 * (Account.googleAsk says why). Connecting Google is rare, so one lock for all costs nothing.
 */
const GOOGLE_LINKS_LOCK = "ambaron google links";

/**
 * Starts a session for a customer and returns its secret, which goes into the cookie and is
 * stored only as a hash. The one place a session is made: by a texted link's tap and by a Google
 * account allowed on the account.
 */
async function startSession(tx: Tx, customerId: string, now: Date): Promise<string> {
  const secret = newToken();
  await tx.insert(webSessions).values({
    customerId,
    secretHash: sha256Hex(secret),
    expiresAt: new Date(now.getTime() + SESSION_LIFE_MS),
    lastUsedAt: now,
    createdAt: now,
  });
  return secret;
}

/** Two addresses are one when they are the same without regard to case. */
function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** The buyer's card as stored, or an empty one. Owner role, under the buyer's lock. */
async function readCard(tx: Tx, customerId: string): Promise<Record<string, unknown>> {
  const [row] = await tx
    .select({ data: customerCards.data })
    .from(customerCards)
    .where(eq(customerCards.customerId, customerId))
    .limit(1);
  return row?.data ?? {};
}

/** Writes the buyer's whole card. Owner role, under the buyer's lock, after readCard. */
async function writeCard(
  tx: Tx,
  customerId: string,
  data: Record<string, unknown>,
  now: Date,
): Promise<void> {
  await tx
    .insert(customerCards)
    .values({ customerId, data, updatedAt: now })
    .onConflictDoUpdate({ target: customerCards.customerId, set: { data, updatedAt: now } });
}

/**
 * The card's address is no longer marked verified when it is this Google link's: the link that
 * verified it is gone. Any other card is left as it is.
 */
async function unverifyCardFor(
  tx: Tx,
  customerId: string,
  linkEmail: string,
  now: Date,
): Promise<void> {
  const card = await readCard(tx, customerId);
  if (typeof card.email === "string" && sameAddress(card.email, linkEmail)) {
    await writeCard(tx, customerId, { ...card, email_verified: false }, now);
  }
}
