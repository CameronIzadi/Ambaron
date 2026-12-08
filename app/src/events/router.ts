import { and, eq, inArray, isNotNull, isNull, lt, lte, min, or, sql } from "drizzle-orm";
import {
  type ClaimedGoogleCode,
  claimGoogleCode,
  recordGoogleQuestion,
} from "../account/google-connect.js";
import { claimSignUpWithTime, isSignUpCode, SIGNUP_CODE_SHAPE } from "../account/signups.js";
import { listFromClaim, lockCap, mayJoinAtClaim } from "../account/waitlist.js";
import { DefiniteFailure, type MessagingAdapter, RecipientOptedOut } from "../channels/types.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockArrival, lockKey } from "../db/queries.js";
import { dealerThreads } from "../db/schema/pass.js";
import {
  customerCards,
  customerIdentities,
  customers,
  events,
  type Trust,
  type TurnedAwayStatus,
  turnedAway,
} from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { comparedAddress } from "../dealers/threads.js";
import { standingOf } from "../deletion/closing.js";
import { isTextStop, lineOwner, lockTextStop, recordTextStop } from "../reaching/lines.js";
import { releaseLinesTo } from "../reaching/numbers.js";
import { redactInbound } from "../secrets/redact.js";
import type { EventQueue } from "../workflows/queue.js";
import { ExternalEvent, type InboundEvent } from "./types.js";

export type IngestResult =
  | { status: "accepted"; eventId: string; customerId: string }
  | { status: "duplicate" }
  | { status: "dropped"; reason: string }
  /**
   * A text from a number that has not signed up. Nothing of it was kept. "answered" says
   * what became of the fixed answer, "not_again" when the number was answered already
   * within the day, or "late" when the text was recovered late and is owed no answer.
   */
  | {
      status: "turned_away";
      answered: TurnedAwayStatus | "not_again" | "late";
      /**
       * Present when the text held a live code but every place under SIGNUP_CAP was taken: the
       * code was used up and its address put on the waitlist (docs/signup-cap.md).
       */
      waitlisted?: true;
    };

/** What ingest's own transaction hands back: a result, or an answer still to be sent. */
type Stored =
  | IngestResult
  | {
      status: "to_answer";
      to: string;
      channel: "imessage" | "sms";
      key: string;
      body: string;
      waitlisted: boolean;
    };

/** What whoTexted says of a text from a number that is no customer's and is made none. */
type NoCustomer = "not_signed_up" | "waitlisted";

type Message = Extract<InboundEvent, { type: "message.received" }>;

/**
 * The one text a number that has not signed up is answered with. Fixed, written by code.
 * It holds no web address: the texting provider refuses a link in a chat's first message.
 */
export const TURNED_AWAY_TEXT =
  "Hi, this is Ambaron. I can only chat with people who have signed up. Sign up on the Ambaron website, then text me from the button there.";
/**
 * The one text a first text with a live code is answered with when every place under SIGNUP_CAP
 * is taken (docs/signup-cap.md). Fixed, written by code, and with no web address for the same reason.
 * It never says waitlist or list: the waitlist is the Buying Pass's list by state, not this.
 */
export const WAITLISTED_TEXT =
  "Hi, this is Ambaron. The pilot is full right now, so I've saved your email address. When a place opens, an invitation may come to it by email.";
/**
 * Logged when the texting provider refuses that answer because the number opted out with it
 * (RecipientOptedOut). Fixed words, with no number.
 */
export const STRANGER_OPTED_OUT_LOG =
  "router: the answer to a number that has not signed up was refused by the texting provider as a text to a number that opted out";
/** A number that has not signed up is answered at most once in this long. */
export const TURNED_AWAY_ANSWER_EVERY_MS = 24 * 60 * 60_000;
/** What is kept about such a number is removed this long after it was last answered. */
export const TURNED_AWAY_KEPT_MS = 30 * 24 * 60 * 60_000;
/** How long the provider may take over that answer before its outcome is called unknown. */
const ANSWER_TIMEOUT_MS = 60_000;
/** How many things shaped like a sign-up code may be tried as one in a first text. */
const MOST_CODES_TRIED = 3;
/** What stands in a stored text where a sign-up code was written. */
// Nine characters, the length of a code, so that putting it in never makes a text longer:
// a text at the length limit with a code in it would otherwise be refused by the run.
export const SIGNUP_CODE_REMOVED = "[removed]";
/**
 * How many different code-shaped words in one text are looked up to see whether each is
 * a code. Past this many, the rest are removed unasked: a text like that is no ordinary
 * text, and no code may be stored for want of a lookup.
 */
const MOST_CODES_CHECKED = 20;
// A code standing alone, in the text as the buyer wrote it. The shape is the one a code has
// and nothing looser, with each of its letters allowed in lower case too: the text is
// never upper-cased whole, because that turns other characters (the long s, U+017F)
// into a code's letters. No letter or digit of any script may stand against it.
const CODE_IN_TEXT = new RegExp(
  `(?<![\\p{L}\\p{N}])${SIGNUP_CODE_SHAPE.source.replace(
    /\[([^\]]+)\]/g,
    (_class, inside: string) => `[${inside}${inside.toLowerCase()}]`,
  )}(?![\\p{L}\\p{N}])`,
  "gu",
);

export interface RouterDeps {
  db: Db;
  queue: EventQueue;
  clock: Clock;
  /** Sends the one fixed answer to a number that has not signed up. Nothing else here sends. */
  messaging: MessagingAdapter;
  /**
   * True when Ambaron talks only with people who have signed up on the website. False only
   * in development and tests: a first text from any number then makes a customer.
   */
  signUpRequired: boolean;
  /**
   * SIGNUP_CAP: at a first text with a live code, no customer is made once the customers who
   * can text have reached it (docs/signup-cap.md). Undefined for no cap. A first text with no code,
   * let through while signUpRequired is false, is not held to it.
   */
  signUpCap?: number | undefined;
}

/** The key a second delivery of the same event is told by. */
const dedupeKeyOf = (event: InboundEvent) => `${event.type}:${event.source}:${event.externalId}`;

/** How many times one event may be run before it is given up on. */
export const MAX_ATTEMPTS = 3;
/** A run that has held an event this long without renewing its hold is taken to have died. */
export const STALE_CLAIM_MINUTES = 10;
/**
 * How long a stored event is left to the server that stored it before another server's poll
 * may start it (waitingCustomers). That server's queue starts it at once, so without this
 * every server's poll would race it for each new text.
 */
export const POLL_HEAD_START_SECONDS = 5;
/** The most buyers one poll hands back. The rest are found by the next one. */
export const WAITING_PER_POLL = 50;

const TRUST: Record<InboundEvent["type"], Trust> = {
  "message.received": "customer",
  "outside.report": "third_party",
  "timer.fired": "system",
  "approval.granted": "system",
  // A check of car listings found something. Its run reads a provider's data and may send
  // one alert or nothing (docs/alerts.md).
  "search.found": "alert",
  // A change of plan from a verified payment delivery. Its run asks no model.
  "billing.changed": "system",
  // A dealer's email: someone else's words, offered only the tools that name "dealer".
  "dealer.message": "dealer",
  // A payment provider's word about a Buying Pass. Like a change of plan, it asks no model.
  "pass.changed": "system",
  // A dealer's text to one of our numbers (docs/reaching.md): code stores it and answers in
  // fixed words, and no model is asked.
  "dealer.text": "system",
};

/**
 * Kinds of event the router does not take in yet, and drops before anything of them is
 * stored: no event, no message, no run. Nothing is on it now: the Buying Pass's payment took
 * "pass.changed" off it (docs/pass.md), and the dealer channel took "dealer.message" off it
 * (docs/dealers.md, whose migration allows its trust on events and runs). It is kept for the
 * next kind of event that is shaped before what handles it is built.
 */
export const NOT_TAKEN_IN: ReadonlySet<InboundEvent["type"]> = new Set<InboundEvent["type"]>();
/** What the router answers for one of them. */
export const NOT_TAKEN_IN_REASON = "this kind of event is not taken in yet";
/** What the router answers for a dealer's email to an address that is no thread's. */
export const NO_THREAD_REASON = "no thread has this address";
/** What the router answers for a text to our number from a number no line of ours paired it with. */
export const NO_LINE_REASON = "no line pairs these numbers";
/**
 * What the router answers for an event about a customer who does not exist or whose account is
 * closing (docs/deletion.md): the same words for both, and nothing of it is stored.
 */
export const NO_CUSTOMER_REASON = "no customer matched this event";
/** Why a text recovered late was not kept: it was sent before this account's first event. */
export const LATE_BEFORE_ACCOUNT_REASON = "a text recovered late, sent before this account began";

/**
 * The front door for every event. It stores the event once, works out which customer it
 * belongs to and how far its content can be trusted, and queues one run for it.
 *
 * This is one of the few places that works across customers, because the customer is not
 * known until the sender has been matched.
 *
 * A text from a number that is not a customer's makes one only if it holds a live sign-up
 * code. Otherwise, while sign-up is required, it is turned away: nothing of it is stored,
 * and code answers it with one fixed text at most once a day.
 *
 * One buyer's events are stored one at a time, under a lock of their own (lockArrival), so
 * each takes its arrival number only after the one before it has committed and a run never
 * sees a later event of the buyer's without the earlier ones.
 *
 * It does not check that an event is genuine. Each provider's webhook route must verify
 * the provider's signature before calling ingestExternal.
 */
export class Router {
  constructor(private readonly deps: RouterDeps) {}

  /** For webhooks. Accepts only the event types an outside party may deliver. */
  async ingestExternal(raw: unknown): Promise<IngestResult> {
    const parsed = ExternalEvent.safeParse(raw);
    if (!parsed.success) {
      return { status: "dropped", reason: "the event did not match a known shape" };
    }
    return this.ingest(parsed.data);
  }

  async ingest(input: InboundEvent): Promise<IngestResult> {
    // Before anything is opened or written: a kind of event nothing handles yet is not kept.
    if (NOT_TAKEN_IN.has(input.type)) {
      return { status: "dropped", reason: NOT_TAKEN_IN_REASON };
    }
    const now = this.deps.clock.now();
    const dedupeKey = dedupeKeyOf(input);
    const stored = await this.store(input, now, dedupeKey);
    if (stored.status === "to_answer") {
      const answered = await this.answerStranger(stored);
      return stored.waitlisted
        ? { status: "turned_away", answered, waitlisted: true }
        : { status: "turned_away", answered };
    }
    if (stored.status === "accepted") {
      await this.deps.queue.enqueue({ eventId: stored.eventId, customerId: stored.customerId });
    }
    return stored;
  }

  /** Stores the event in one owner-role transaction, or settles what it is instead. */
  private async store(input: InboundEvent, now: Date, dedupeKey: string): Promise<Stored> {
    try {
      return await this.storeOnce(input, now, dedupeKey);
    } catch (error) {
      if (error instanceof DuplicateUsedACode) {
        return { status: "duplicate" };
      }
      throw error;
    }
  }

  private async storeOnce(input: InboundEvent, now: Date, dedupeKey: string): Promise<Stored> {
    return systemRun(this.deps.db, async (tx): Promise<Stored> => {
      // Who a text is from is settled before anything of it is stored: a text from a
      // number that has not signed up leaves no event and none of its words.
      let texter: string | undefined;
      // The Google account whose code the text carried and used up, if any (src/account/google-connect.ts).
      let google: ClaimedGoogleCode | undefined;
      if (input.type === "message.received") {
        const who = await this.whoTexted(tx, input, now);
        if (who.customerId === undefined) {
          return this.turnAway(tx, input, now, who.none === "waitlisted");
        }
        texter = who.customerId;
        google = who.google;
      }
      // A dealer's email likewise: mail to an address that is no thread's leaves nothing.
      if (input.type === "dealer.message") {
        texter = await this.threadOwner(tx, input.to);
        if (texter === undefined) {
          // Fixed words: no address, no id, nothing of the mail.
          console.info("router: a dealer email to an address that is no thread's was not kept");
          return { status: "dropped", reason: NO_THREAD_REASON };
        }
        // The buyer is known here, from the thread, before the event is inserted: the buyer's
        // arrival lock is taken on it below, as for a text, in this same transaction.
      }
      // A dealer's text likewise, from the line its two numbers name (docs/reaching.md). A stop is
      // kept here, for every buyer, whether or not a line knows the number, and every line to the
      // number is let go with it: it holds from the moment it arrives, not from when the buyer's
      // worker handles the stored event, and the claim of a text still waiting for that number
      // finds its line released. Taken before the arrival lock, under the number's own stop lock
      // (lockTextStop), which the claim of a text and the YES that lends a line also take, under
      // the buyer's and the dealer's locks that no ingest takes; nothing that holds it waits on an
      // arrival lock. From a number no line knows, nothing else of the text is kept.
      if (input.type === "dealer.text") {
        if (isTextStop(input)) {
          await lockTextStop(tx, input.from);
          await recordTextStop(tx, {
            phone: input.from,
            sourceRef: `${input.source}:${input.externalId}`,
          });
          await releaseLinesTo(tx, input.from, "stopped", now);
        }
        texter = await lineOwner(tx, input.to, input.from);
        if (texter === undefined) {
          console.info(
            "router: a text to our number from a number no line pairs it with was not kept",
          );
          return { status: "dropped", reason: NO_LINE_REASON };
        }
      }
      // Cleaned before anything is written, so the stored event never holds these.
      // A dealer's email may hold a forwarded sign-up code: it is removed from its subject and
      // its words as from a text (AGENTS.md, rule 4).
      const event = this.cleaned(
        input.type === "message.received"
          ? { ...input, body: await this.withoutSignUpCodes(tx, input.body) }
          : input.type === "dealer.message"
            ? {
                ...input,
                subject: await this.withoutSignUpCodes(tx, input.subject),
                text: await this.withoutSignUpCodes(tx, input.text),
              }
            : input,
      );
      // Rule 7: the buyer's events must take their arrival numbers in the order they become
      // visible, so this is held from before the insert numbers the event until it commits.
      // No deadlock: an ingest takes its locks in one order (the phone lock in whoTexted, for a
      // text with a word of a code's shape the cap's lock after it and before any sign-up's row,
      // this one, then the insert, which can wait only on a concurrent insert of the same dedupe
      // key and, for the foreign key, on the customer's row); a text from someone who is already
      // a customer takes no phone lock, only the cap's lock when it has a word of a code's shape,
      // so it keeps the same order; no other code takes a phone: or arrival: key, and code that
      // holds the cap's lock (src/account/waitlist.ts) waits on neither; so nothing an ingest
      // waits on can be waiting on an ingest. Recording a Google account's question after the
      // insert is one conditional update of its row, under neither the Google accounts' lock nor
      // the buyer's: it can wait only on another writer of that row. Such a writer that also
      // changes a code's row (the phone's YES, Connect Google, Disconnect, the account's sweep)
      // takes the cap's lock before anything, so it cannot hold the account's row while this
      // ingest holds the cap's lock and a claimed code's row; the others (the question on the
      // phone, a sign-in, the deletion's last step) wait on no code's row an ingest holds, nor on a
      // phone: or arrival: key.
      let arrivalOf = texter ?? claimedCustomer(event);
      if (arrivalOf !== undefined) {
        await lockArrival(tx, arrivalOf);
        if (
          input.type === "message.received" &&
          texter !== undefined &&
          (await standingOf(tx, texter, { keyShare: true })) === "gone"
        ) {
          // The phone's YES may have just folded the number's provisional customer into a website
          // account's own (src/account/phone-fold.ts, which holds this arrival lock while it does):
          // the number is that customer's now, and the text is theirs. Looked up once.
          const current = await this.customerOf(tx, input.from);
          if (current !== undefined && current !== texter) {
            texter = current;
            arrivalOf = current;
            await lockArrival(tx, arrivalOf);
          }
        }
        // A buyer whose deletion has closed the door, or whose rows are gone, has nothing stored
        // here (docs/deletion.md, rule 4): their text is turned away as a number's that has not
        // signed up, and any other event leaves no row at all. Such a text claimed no typed
        // sign-up's code, since the number still had its identity, and a Google account's code
        // only when the buyer's standing, read without a lock before the claim (customerTexted),
        // was still open: a door that closed between that read and this one leaves that code used
        // and records no question. Read after the arrival lock, waiting for a door that is closing
        // now.
        if ((await standingOf(tx, arrivalOf, { keyShare: true })) !== "open") {
          return input.type === "message.received"
            ? this.turnAway(tx, input, now, false)
            : { status: "dropped", reason: NO_CUSTOMER_REASON };
        }
      }
      if (input.type === "message.received" && input.late && input.sentAt && texter) {
        // A text recovered late that was sent before anything of this account existed is not this
        // account's: the number signed up after it was sent, perhaps after deleting an earlier
        // account whose text it was (docs/deletion.md). It is treated as the stranger's text it
        // was when sent, of which nothing is kept, and a late text is owed no answer. Read under
        // the arrival lock, so the account's first event is committed or is this one (none yet,
        // and then the text is kept: it is the buyer's first).
        const [first] = await tx
          .select({ at: min(events.receivedAt) })
          .from(events)
          .where(eq(events.customerId, texter));
        if (first?.at && new Date(input.sentAt).getTime() < first.at.getTime()) {
          return { status: "dropped", reason: LATE_BEFORE_ACCOUNT_REASON };
        }
      }
      const [stored] = await tx
        .insert(events)
        .values({
          type: event.type,
          source: event.source,
          dedupeKey,
          trust: TRUST[event.type],
          payload: event,
          receivedAt: now,
        })
        .onConflictDoNothing({ target: events.dedupeKey })
        .returning({ id: events.id });
      if (!stored) {
        if (google !== undefined) {
          // A second delivery of a text already stored used up a Google account's code that the
          // first did not: undone whole, so a repeat uses up nothing and asks nothing.
          throw new DuplicateUsedACode();
        }
        return { status: "duplicate" };
      }
      if (google !== undefined && texter !== undefined) {
        // The event's id is known only now. The question itself is the gate's to send.
        await recordGoogleQuestion(tx, {
          accountId: google.accountId,
          sessionId: google.sessionId,
          customerId: texter,
          eventId: stored.id,
          now,
        });
      }
      const customerId = texter ?? (await this.resolveCustomer(tx, event));
      if (!customerId) {
        const reason = NO_CUSTOMER_REASON;
        await tx
          .update(events)
          .set({ status: "dropped", error: reason, processedAt: now })
          .where(eq(events.id, stored.id));
        return { status: "dropped", reason };
      }
      await tx.update(events).set({ customerId }).where(eq(events.id, stored.id));
      return { status: "accepted", eventId: stored.id, customerId };
    });
  }

  /**
   * The customer a text is from, or undefined when its number is nobody's and must be
   * turned away. A number becomes a customer's here, in the same transaction that uses up
   * the buyer's sign-up code, so the buyer never has an account without their sign-up's email or a
   * used code without an account. A customer who already exists is never turned away, signed up or not.
   *
   * `google` is the Google account whose code the text used up (src/account/google-connect.ts):
   * the code a signed-in Google account with no phone yet is shown. A stranger's text uses it as
   * any sign-up's code; a customer's text is looked at for that kind of code alone, and it makes
   * nothing and changes nothing on their card. Either way the phone is then asked to say YES.
   */
  private async whoTexted(
    tx: Tx,
    message: Message,
    now: Date,
  ): Promise<
    | { customerId: string; google?: ClaimedGoogleCode | undefined; none?: never }
    | { customerId?: never; none: NoCustomer }
  > {
    const known = () => this.customerOf(tx, message.from);
    const already = await known();
    if (already) {
      return this.customerTexted(tx, already, message, now);
    }
    // Two first texts from one number can arrive together. They take turns here, so the
    // second finds the account the first one made, or the answer the first one was given.
    await lockKey(tx, `phone:${message.from}`);
    const made = await known();
    if (made) {
      return this.customerTexted(tx, made, message, now);
    }
    // The cap's lock before the claim changes the sign-up's row, in the one order every path
    // keeps (CAP_LOCK in src/account/waitlist.ts). Only a text with a word of a code's shape can
    // claim one, so no other stranger's text waits on it.
    if (this.codesTried(message.body).length > 0) {
      await lockCap(tx);
    }
    const signUp = await this.claimCodeIn(tx, message.body, now);
    if (!signUp && this.deps.signUpRequired) {
      return { none: "not_signed_up" };
    }
    // The texting provider's limit is on numbers that text, so the cap holds here, where a
    // number becomes a customer's (docs/signup-cap.md): the first to text gets a free place, a
    // sign-up from an invitation comes on its own, and nobody takes a place an invitation holds.
    // Otherwise the code stays used up, and its address goes on the waitlist with its place from
    // when the sign-up was made.
    if (
      signUp &&
      this.deps.signUpCap !== undefined &&
      !(await mayJoinAtClaim(tx, {
        cap: this.deps.signUpCap,
        holdsPlace: signUp.holdsPlace,
        now,
      }))
    ) {
      await listFromClaim(tx, { email: signUp.email, signedUpAt: signUp.createdAt });
      return { none: "waitlisted" };
    }
    // The buyer's first text is their agreement to be texted. It creates the buyer's account.
    const [customer] = await tx.insert(customers).values({ createdAt: now }).returning();
    if (!customer) {
      throw new Error("could not create the customer");
    }
    await tx.insert(customerIdentities).values({
      customerId: customer.id,
      kind: "phone",
      value: message.from,
      verifiedAt: now,
    });
    // The email address was cleaned when the sign-up took it. It goes on the card marked
    // unverified and never into customer_identities: nothing proves it is this buyer's, and
    // that table's unique index would make a second customer with the same address fail.
    await tx.insert(customerCards).values({
      customerId: customer.id,
      data: signUp ? { email: signUp.email, email_verified: false } : {},
    });
    return {
      customerId: customer.id,
      google: signUp?.accountId
        ? { accountId: signUp.accountId, sessionId: signUp.webSessionId }
        : undefined,
    };
  }

  /**
   * A text from someone who is already a customer: its code-shaped words are tried as a Google
   * account's code only, under the cap's lock as any claim of a sign-up's row is. A typed
   * sign-up's code stays unused and nothing on the card is replaced. A buyer whose deletion has
   * closed the door, or whose rows are gone, uses up no code: their text is turned away below.
   *
   * A text the provider recovered late (`message.late`) uses up no code either. It is history
   * (src/channels/linq.ts): the runner asks it of no gate but the stop's, so the question a code
   * calls for would never be sent, and recording it would only spend the code and take the place of
   * the question the buyer was really sent. The code stays live for a text that arrives on time.
   * The runner's exception for a late first text is not lost: a customer is made only by
   * whoTexted, with the event of the text that made them, so a customer's later text is never the
   * first the runner stores for them, save when that first event was given up before its words
   * were stored, and then this text is welcomed and the code is simply not used.
   */
  private async customerTexted(
    tx: Tx,
    customerId: string,
    message: Message,
    now: Date,
  ): Promise<{ customerId: string; google?: ClaimedGoogleCode | undefined }> {
    const tried = message.late === true ? [] : this.codesTried(message.body);
    if (tried.length === 0) {
      return { customerId };
    }
    // Read with no lock, as a first look: the standing is read again under the arrival lock, and
    // a door that closes between the two leaves this code used and asks nothing.
    if ((await standingOf(tx, customerId)) !== "open") {
      return { customerId };
    }
    await lockCap(tx);
    for (const candidate of tried) {
      const google = await claimGoogleCode(tx, candidate, now);
      if (google) {
        return { customerId, google };
      }
    }
    return { customerId };
  }

  /**
   * Which of these addresses are a thread's, open or closed, compared lower-cased and whole. The
   * dealer channel's reader asks this before it fetches a mail, so mail for no thread of ours is
   * never read (src/dealers/ses-inbound.ts). It names no buyer.
   */
  async threadAddresses(addresses: readonly string[]): Promise<ReadonlySet<string>> {
    const compared = [...new Set(addresses.map(comparedAddress))].slice(0, 50);
    if (compared.length === 0) {
      return new Set();
    }
    const rows = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ address: dealerThreads.ourAddress })
        .from(dealerThreads)
        .where(inArray(dealerThreads.ourAddress, compared)),
    );
    return new Set(rows.map((row) => row.address));
  }

  /**
   * The buyer whose thread, open or closed, has this address, found from the address alone,
   * compared lower-cased and whole (docs/dealers.md). Nothing else in an email names a buyer.
   */
  private async threadOwner(tx: Tx, to: string): Promise<string | undefined> {
    const [thread] = await tx
      .select({ customerId: dealerThreads.customerId })
      .from(dealerThreads)
      .where(eq(dealerThreads.ourAddress, comparedAddress(to)))
      .limit(1);
    return thread?.customerId;
  }

  /** The customer whose verified phone number this is, if there is one. */
  private async customerOf(tx: Tx, phone: string): Promise<string | undefined> {
    const [row] = await tx
      .select({ customerId: customerIdentities.customerId })
      .from(customerIdentities)
      .where(and(eq(customerIdentities.kind, "phone"), eq(customerIdentities.value, phone)))
      .limit(1);
    return row?.customerId;
  }

  /** The words in a text that are tried as a sign-up code: one shape, and the first few only. */
  private codesTried(body: string): string[] {
    // Only what matched is upper-cased, and it holds ASCII letters and digits only.
    return (body.match(CODE_IN_TEXT) ?? []).slice(0, MOST_CODES_TRIED);
  }

  /**
   * Looks in a first text for a live sign-up code and uses it up. Only the one shape a
   * code has is looked for, standing alone, in either case of letter, and only the first
   * few such things in a text are tried. A wrong, stale or used code finds nothing.
   */
  private async claimCodeIn(
    tx: Tx,
    body: string,
    now: Date,
  ): Promise<
    | {
        email: string;
        createdAt: Date;
        holdsPlace: boolean;
        accountId: string | null;
        webSessionId: string | null;
      }
    | undefined
  > {
    for (const candidate of this.codesTried(body)) {
      const claimed = await claimSignUpWithTime(tx, candidate, now);
      if (claimed) {
        return claimed;
      }
    }
    return undefined;
  }

  /**
   * The buyer's text with a fixed marker in the place of every sign-up code, so that a code is
   * never stored and never reaches the model: only its hash is kept, with the sign-up.
   * This runs after any code in the text has been used, for a new customer and for one
   * who already exists. A word is a code when a sign-up is on record for it, used or not.
   * Words that only have a code's shape ("make-sure") are left as the buyer wrote them.
   */
  private async withoutSignUpCodes(tx: Tx, body: string): Promise<string> {
    const written = [
      ...new Set((body.match(CODE_IN_TEXT) ?? []).map((code) => code.toUpperCase())),
    ];
    if (written.length === 0) {
      return body;
    }
    const codes = new Set<string>();
    for (const candidate of written.slice(0, MOST_CODES_CHECKED)) {
      if (await isSignUpCode(tx, candidate)) {
        codes.add(candidate);
      }
    }
    const unchecked = new Set(written.slice(MOST_CODES_CHECKED));
    return body.replace(CODE_IN_TEXT, (word) =>
      codes.has(word.toUpperCase()) || unchecked.has(word.toUpperCase())
        ? SIGNUP_CODE_REMOVED
        : word,
    );
  }

  /**
   * Writes down that a number which has not signed up wrote, and whether it is owed the
   * fixed answer. Its words are not kept. The answer is recorded here, with its key,
   * before it is sent, and the day until the next one counts from this moment, so an
   * answer whose outcome is never learned is not sent again. The caller holds the lock
   * on this number.
   */
  private async turnAway(
    tx: Tx,
    message: Message,
    now: Date,
    waitlisted: boolean,
  ): Promise<Stored> {
    if (message.late) {
      // A text the provider recovered late is history, and its provider says to suppress
      // auto-replies to it (src/channels/linq.ts): no fixed answer, and nothing of it is kept.
      return waitlisted
        ? { status: "turned_away", answered: "late", waitlisted: true }
        : { status: "turned_away", answered: "late" };
    }
    const [seen] = await tx
      .select({ lastAnsweredAt: turnedAway.lastAnsweredAt })
      .from(turnedAway)
      .where(eq(turnedAway.phone, message.from))
      .limit(1);
    if (seen && now.getTime() - seen.lastAnsweredAt.getTime() < TURNED_AWAY_ANSWER_EVERY_MS) {
      await tx
        .update(turnedAway)
        .set({ texts: sql`${turnedAway.texts} + 1`, lastTextAt: now })
        .where(eq(turnedAway.phone, message.from));
      return waitlisted
        ? { status: "turned_away", answered: "not_again", waitlisted: true }
        : { status: "turned_away", answered: "not_again" };
    }
    const key = idempotencyKey("turned-away", message.from, now.toISOString());
    await tx
      .insert(turnedAway)
      .values({
        phone: message.from,
        lastAnsweredAt: now,
        answerKey: key,
        answerStatus: "sending",
        lastTextAt: now,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: turnedAway.phone,
        set: {
          lastAnsweredAt: now,
          answerKey: key,
          answerStatus: "sending",
          texts: sql`${turnedAway.texts} + 1`,
          lastTextAt: now,
        },
      });
    return {
      status: "to_answer",
      to: message.from,
      channel: message.channel,
      key,
      // The same row, key and once a day for both answers: only the words differ.
      body: waitlisted ? WAITLISTED_TEXT : TURNED_AWAY_TEXT,
      waitlisted,
    };
  }

  /**
   * Sends the fixed answer that turnAway wrote down, once, and records what became of
   * it. Nothing of the provider's error is kept: only which of the three it was.
   */
  private async answerStranger(answer: {
    to: string;
    channel: "imessage" | "sms";
    key: string;
    body: string;
  }): Promise<TurnedAwayStatus> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), ANSWER_TIMEOUT_MS);
      timer.unref?.();
    });
    let outcome: TurnedAwayStatus;
    try {
      await Promise.race([
        this.deps.messaging.send(
          { to: answer.to, channel: answer.channel, body: answer.body },
          answer.key,
        ),
        tooLong,
      ]);
      outcome = "sent";
    } catch (error) {
      // A clear refusal, such as a number that asked the line to stop, is "failed".
      // Anything else is unknown. Neither is tried again inside the day.
      outcome = error instanceof DefiniteFailure ? "failed" : "unknown";
      if (error instanceof RecipientOptedOut) {
        // The one fixed line the outbox logs for such a refusal, here with no id: nothing of
        // this number is kept but the turned_away row, and the number is not logged.
        console.warn(STRANGER_OPTED_OUT_LOG);
      }
    } finally {
      clearTimeout(timer);
    }
    await systemRun(this.deps.db, (tx) =>
      tx
        .update(turnedAway)
        .set({ answerStatus: outcome })
        .where(and(eq(turnedAway.phone, answer.to), eq(turnedAway.answerKey, answer.key))),
    );
    return outcome;
  }

  /** Removes what is kept about numbers that were last answered thirty days ago or more. */
  async sweepTurnedAway(): Promise<number> {
    const cutoff = new Date(this.deps.clock.now().getTime() - TURNED_AWAY_KEPT_MS);
    const gone = await systemRun(this.deps.db, (tx) =>
      tx
        .delete(turnedAway)
        .where(lt(turnedAway.lastAnsweredAt, cutoff))
        .returning({ phone: turnedAway.phone }),
    );
    return gone.length;
  }

  /**
   * Queues again any event that was stored but did not finish: one that never ran, one
   * whose run died, or one whose run failed. Running an event twice is safe, because its
   * actions keep the same keys.
   *
   * There is no limit on attempts here on purpose. The runner counts them when it claims
   * the event, and it is the runner that gives up and tells the buyer. An event left out here
   * after its last run died would sit unfinished for ever, and the buyer would never hear.
   *
   * A failed event is queued only once its next try is due (`retry_at`, rule 7): its job would
   * otherwise only throw that it is too soon. A failed row with no time is due as before.
   */
  async requeueStale(olderThanMinutes = 5): Promise<number> {
    const at = this.deps.clock.now();
    const now = at.getTime();
    const cutoff = new Date(now - olderThanMinutes * 60_000);
    const deadClaim = new Date(now - STALE_CLAIM_MINUTES * 60_000);
    const stale = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ id: events.id, customerId: events.customerId })
        .from(events)
        .where(
          or(
            and(eq(events.status, "received"), lt(events.receivedAt, cutoff)),
            and(eq(events.status, "processing"), lt(events.claimedAt, deadClaim)),
            and(
              eq(events.status, "failed"),
              lt(events.claimedAt, deadClaim),
              or(isNull(events.retryAt), lte(events.retryAt, at)),
            ),
          ),
        ),
    );
    let queued = 0;
    for (const row of stale) {
      if (row.customerId) {
        await this.deps.queue.enqueue({ eventId: row.id, customerId: row.customerId });
        queued += 1;
      }
    }
    return queued;
  }

  /**
   * The buyers whose oldest unfinished event can be started now, for the worker pool's poll
   * (src/workflows/pool.ts): an event stored more than POLL_HEAD_START_SECONDS ago that no run
   * has claimed (or that a stop let go of), a failed one whose next try is due (its `retry_at`,
   * or for a row with none `retryCooldownSeconds` after its claim, passed in because the runner
   * already imports from here), and one whose run has not renewed its hold for
   * STALE_CLAIM_MINUTES. This is what makes the events table the queue: whatever a crash, a
   * deploy or a failed try left behind is found here, by any server.
   *
   * Only the buyer's oldest unfinished event is looked at (rule 7: a later event never overtakes
   * an earlier one). A buyer whose oldest is a failed event not yet due is not handed back,
   * whatever waits behind it: their job could only throw that it is too soon, every five seconds
   * for minutes. Nor is a buyer with an event a live run holds: their job would stop at it.
   *
   * The times are the router's clock, not the database's, as in requeueStale, so a test's
   * clock moves them.
   */
  async waitingCustomers(retryCooldownSeconds: number, most = WAITING_PER_POLL): Promise<string[]> {
    const at = this.deps.clock.now();
    const now = at.getTime();
    const storedBefore = new Date(now - POLL_HEAD_START_SECONDS * 1000);
    const failedBefore = new Date(now - retryCooldownSeconds * 1000);
    const deadClaim = new Date(now - STALE_CLAIM_MINUTES * 60_000);
    const found = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ customerId: events.customerId })
        .from(events)
        .where(
          and(
            isNotNull(events.customerId),
            or(
              and(eq(events.status, "received"), lt(events.receivedAt, storedBefore)),
              and(
                eq(events.status, "failed"),
                or(
                  lte(events.retryAt, at),
                  and(isNull(events.retryAt), lte(events.claimedAt, failedBefore)),
                ),
              ),
              and(eq(events.status, "processing"), lt(events.claimedAt, deadClaim)),
            ),
            // The buyer's oldest unfinished event: none of theirs came before it.
            sql`not exists (select 1 from ${events} earlier where earlier.customer_id = ${events.customerId} and earlier.status in ('received', 'failed', 'processing') and earlier.arrival < ${events.arrival})`,
            // A buyer with an event a live run holds cannot be started now: their job would
            // stop at that event. Left out, so that they do not fill the poll's bound and keep
            // a buyer who can run waiting behind them.
            sql`not exists (select 1 from ${events} held where held.customer_id = ${events.customerId} and held.status = 'processing' and held.claimed_at >= ${deadClaim.toISOString()}::timestamptz)`,
          ),
        )
        .orderBy(events.arrival)
        .limit(most),
    );
    return found.flatMap((row) => (row.customerId ? [row.customerId] : []));
  }

  /**
   * Removes what must not be stored from outside text: card numbers, approval links and
   * sign-in links from any text. A report's words are also made fit to store, since our own
   * code took them from someone else and the database would refuse the event on every try.
   */
  private cleaned(event: InboundEvent): InboundEvent {
    if (event.type === "message.received") {
      return { ...event, body: redactInbound(event.body) };
    }
    if (event.type === "outside.report") {
      return { ...event, summary: redactInbound(storable(event.summary)) };
    }
    if (event.type === "dealer.text") {
      // The reader made the words fit to store and capped them (src/reaching/telnyx-inbound.ts).
      return { ...event, text: redactInbound(storable(event.text)) };
    }
    if (event.type === "dealer.message") {
      // The reader made the words fit to store and capped them (src/dealers/ses-inbound.ts).
      return {
        ...event,
        subject: redactInbound(storable(event.subject)),
        text: redactInbound(storable(event.text)),
      };
    }
    return event;
  }

  private async resolveCustomer(tx: Tx, event: InboundEvent): Promise<string | undefined> {
    switch (event.type) {
      case "message.received":
        // Settled by whoTexted before the event was stored.
        return undefined;
      case "dealer.message":
        // Settled by threadOwner before the event was stored, from the address it was sent to.
        return undefined;
      case "dealer.text":
        // Settled by lineOwner before the event was stored, from the numbers it went between.
        return undefined;
      case "pass.changed":
      case "outside.report":
      case "timer.fired":
      case "approval.granted":
      case "search.found":
      case "billing.changed": {
        const [customer] = await tx
          .select({ id: customers.id })
          .from(customers)
          .where(eq(customers.id, event.customerId))
          .limit(1);
        return customer?.id;
      }
    }
  }
}

/**
 * The customer an event says it is for, as it claims it and before anything checks that the
 * customer exists: the arrival lock is taken on it, and a lock on an id nobody has is harmless.
 */
function claimedCustomer(event: InboundEvent): string | undefined {
  switch (event.type) {
    case "message.received":
      // Known from whoTexted, never from the event.
      return undefined;
    case "dealer.message":
      // Known from the thread its address names (threadOwner), never from the event: the
      // arrival lock is taken on that buyer, as on a texter.
      return undefined;
    case "dealer.text":
      // Known from the line its numbers name (lineOwner), never from the event.
      return undefined;
    case "pass.changed":
    case "outside.report":
    case "timer.fired":
    case "approval.granted":
    case "search.found":
    case "billing.changed":
      return event.customerId;
  }
}

/**
 * Thrown inside ingest's transaction to undo it when a repeat of a stored text used up a Google
 * account's code; caught at once and answered as any repeat. Never leaves the router.
 */
class DuplicateUsedACode extends Error {
  override readonly name = "DuplicateUsedACode";
}

/**
 * A string the database can hold. Postgres refuses a NUL and half of a surrogate pair, as
 * readLinqEvent says for an incoming text. Each becomes U+FFFD.
 */
function storable(text: string): string {
  // toWellFormed is in Node 20 and newer than this project's TypeScript library setting.
  const whole = (text as string & { toWellFormed(): string }).toWellFormed();
  return whole.replaceAll(String.fromCharCode(0), String.fromCharCode(0xfffd));
}
