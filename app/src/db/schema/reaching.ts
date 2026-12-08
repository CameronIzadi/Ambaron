// Tables of reaching a dealer or a shop by phone (restructure step 3): the phone numbers on
// Ambaron's list of dealers, what a number's line is, the do-not-text and do-not-call list that
// holds for every customer, Ambaron's own texting numbers and which buyer's thread each is lent
// to, the texts of a thread, the buyer's YES that a first text or a call waits for, and the calls
// the voice engine places. How a table is added here is said at the top of pass.ts in this folder.
//
// Shared tables (no customer id): dealer_phones, phone_lines, phone_suppressions, text_numbers.
// The run role has no right on any of them: only owner-role code reads or writes them, as for
// dealer_invites. The rest carry a customer id, with row security (the rights migration).

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { actions, customers, events } from "../schema.js";
import { dealers, dealerThreads, passes } from "./pass.js";

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Where a dealer's number came from. "site": shown on the dealership's own website, at
 * source_url. "dealer": named by the dealership itself (its invite page, or its own email or
 * text to Ambaron). "owner": logged by Cameron at a terminal, with where he saw it published.
 */
export type DealerPhoneSource = "site" | "dealer" | "owner";

/** What a number is for, as the dealership publishes it. */
export type DealerPhonePurpose = "sales" | "main";

/**
 * A phone number a dealership itself publishes, for its sales line or its main line (docs/
 * reaching.md, "A dealer's numbers"). Never a salesperson's own mobile unless the store lists it
 * as its sales number. Shared: one row a dealer and number, for every buyer.
 */
export const dealerPhones = pgTable(
  "dealer_phones",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    dealerId: uuid("dealer_id")
      .notNull()
      .references(() => dealers.id),
    /** E.164: "+1" and ten digits, for the United States. */
    phone: text("phone").notNull(),
    purpose: text("purpose").$type<DealerPhonePurpose>().notNull(),
    source: text("source").$type<DealerPhoneSource>().notNull(),
    /** Where it is published, for "site" and "owner": an https address. */
    sourceUrl: text("source_url"),
    /** True when the dealership says or shows that the number takes texts. */
    takesTexts: boolean("takes_texts").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("dealer_phones_dealer_phone").on(t.dealerId, t.phone),
    index("dealer_phones_phone").on(t.phone),
  ],
);

/** What kind of line a number is, as a lookup answered. "unknown" until one did. */
export type LineType = "landline" | "mobile" | "voip" | "toll_free" | "unknown";

/**
 * The answer of a line-type lookup for a number (docs/reaching.md, "The mobile check"): the
 * voice engine never calls a number whose line is mobile or not known. Shared, for dealers' and
 * shops' numbers alike, so one number is looked up once in its time.
 */
export const phoneLines = pgTable("phone_lines", {
  phone: text("phone").primaryKey(),
  lineType: text("line_type").$type<LineType>().notNull(),
  /** Which lookup answered: its adapter's name. */
  provider: text("provider").notNull(),
  checkedAt: ts("checked_at").notNull(),
});

/** Which channel a no is for. A STOP by text stops texts; a no on a call stops calls. */
export type PhoneChannel = "text" | "call";

/** Why a number or a business is not to be texted or called again. */
export type PhoneSuppressionReason =
  | "stop"
  | "asked_not_to_call"
  | "complaint"
  | "wrong_number"
  | "manual";

/**
 * Ambaron's do-not-text and do-not-call list (docs/reaching.md, "The do-not-call list"), for every
 * customer at once. Scope "phone" holds one number; scope "party" holds one dealer or shop by its
 * id on its own list, whatever its numbers. Nothing deletes a row. What it was read from is kept
 * as the provider's reference to the text or the call, never a customer's id.
 */
export const phoneSuppressions = pgTable(
  "phone_suppressions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scope: text("scope").$type<"phone" | "party">().notNull(),
    channel: text("channel").$type<PhoneChannel>().notNull(),
    /** For scope "phone": the number, E.164. */
    phone: text("phone"),
    /** For scope "party": "dealer" or "shop". */
    partyKind: text("party_kind").$type<"dealer" | "shop">(),
    /** For scope "party": the dealer's or the shop's id on its own list. */
    partyRef: text("party_ref"),
    reason: text("reason").$type<PhoneSuppressionReason>().notNull(),
    /** The provider's id of the text or the call it was read from, or null for one logged by hand. */
    sourceRef: text("source_ref"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("phone_suppressions_phone").on(t.phone, t.channel).where(sql`${t.scope} = 'phone'`),
    uniqueIndex("phone_suppressions_party")
      .on(t.partyKind, t.partyRef, t.channel)
      .where(sql`${t.scope} = 'party'`),
  ],
);

/**
 * One of Ambaron's own numbers for texting dealers, on its one 10DLC campaign (docs/reaching.md,
 * "The numbers"). Added by the owner's command once the number is bought and assigned to the
 * campaign at the provider; retired, never deleted.
 */
export const textNumbers = pgTable(
  "text_numbers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    phone: text("phone").notNull(),
    status: text("status").$type<"active" | "retired">().notNull().default("active"),
    addedAt: ts("added_at").notNull().defaultNow(),
    retiredAt: ts("retired_at"),
  },
  (t) => [uniqueIndex("text_numbers_phone").on(t.phone)],
);

/** Why a number stopped serving a thread. */
export type TextLineRelease = "thread_closed" | "pass_ended" | "stopped" | "number_retired";

/**
 * One of Ambaron's numbers lent to one buyer's thread with one dealer (docs/reaching.md, "One
 * number never serves two buyers for one dealer"). While a line is live, the database lets no
 * other live line pair the same number with the same dealer or the same dealer number, so a
 * dealer never sees one number used for two buyers at once, and an inbound text from a dealer's
 * number to ours names one thread.
 */
export const dealerTextLines = pgTable(
  "dealer_text_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => dealerThreads.id),
    dealerId: uuid("dealer_id")
      .notNull()
      .references(() => dealers.id),
    numberId: uuid("number_id")
      .notNull()
      .references(() => textNumbers.id),
    /** Our number, copied from text_numbers so the router can match an inbound text by it. */
    ourPhone: text("our_phone").notNull(),
    /** The dealership's number, from dealer_phones. */
    theirPhone: text("their_phone").notNull(),
    openedAt: ts("opened_at").notNull().defaultNow(),
    releasedAt: ts("released_at"),
    releaseReason: text("release_reason").$type<TextLineRelease>(),
  },
  (t) => [
    uniqueIndex("dealer_text_lines_live_number_dealer")
      .on(t.numberId, t.dealerId)
      .where(sql`${t.releasedAt} is null`),
    uniqueIndex("dealer_text_lines_live_number_phone")
      .on(t.ourPhone, t.theirPhone)
      .where(sql`${t.releasedAt} is null`),
    uniqueIndex("dealer_text_lines_live_thread").on(t.threadId).where(sql`${t.releasedAt} is null`),
    index("dealer_text_lines_pair").on(t.ourPhone, t.theirPhone, t.openedAt),
  ],
);

/**
 * Every text of a dealer's thread, in and out, kept as stored (as dealer_emails are): an outgoing
 * one written in the step that records its action as sent, an inbound one from its dealer.text
 * event. Written by the owner only.
 */
export const dealerTexts = pgTable(
  "dealer_texts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => dealerThreads.id),
    lineId: uuid("line_id")
      .notNull()
      .references(() => dealerTextLines.id),
    direction: text("direction").$type<"out" | "in">().notNull(),
    fromPhone: text("from_phone").notNull(),
    toPhone: text("to_phone").notNull(),
    body: text("body").notNull(),
    /** The provider's id for the message. */
    providerRef: text("provider_ref"),
    /** The outgoing text's action. */
    actionId: uuid("action_id").references(() => actions.id),
    /** The inbound text's event. */
    eventId: uuid("event_id").references(() => events.id),
    /** For an inbound text: true when its line had been released when it came. */
    afterRelease: boolean("after_release"),
    /** For an outgoing text: what the provider last reported of its delivery. */
    delivery: text("delivery").$type<"delivered" | "failed">(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("dealer_texts_action").on(t.actionId),
    uniqueIndex("dealer_texts_event").on(t.eventId),
    index("dealer_texts_thread").on(t.threadId, t.createdAt),
    index("dealer_texts_provider_ref").on(t.providerRef),
  ],
);

/** What a reach ask waits to start: a first text to a dealer, or a call. */
export type ReachAskKind = "text" | "call";
export type ReachAskState = "waiting" | "yes" | "no" | "void" | "expired";

/**
 * A first text to a dealer or a call that waits for the buyer's whole-message YES to a question
 * that shows it to them (docs/reaching.md, "The buyer's YES"). One question waits for a buyer at a
 * time, across these and the emails of dealer_reply_asks. Written by the owner only.
 */
export const reachAsks = pgTable(
  "reach_asks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    passId: uuid("pass_id").references(() => passes.id, { onDelete: "cascade" }),
    threadId: uuid("thread_id").references(() => dealerThreads.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ReachAskKind>().notNull(),
    /** For "text": the dealer_text.send that waits. */
    actionId: uuid("action_id").references(() => actions.id),
    /** For "call": the call that waits. */
    callId: uuid("call_id"),
    /** The text that asks the buyer YES or NO; the latest, as a question sent again replaces it. */
    questionActionId: uuid("question_action_id").references(() => actions.id),
    /**
     * For "text": how many rows the dealer had written into the thread (its emails, its Desk rows
     * and its texts) when the ask was recorded. A YES approves nothing once there are more, since
     * the buyer was shown the text before the dealer's newest word. A count, never a time, because
     * those rows are stamped by different clocks. Null for a call, and for an ask an earlier server
     * recorded: such a text is never approved.
     */
    inboundBasis: integer("inbound_basis"),
    state: text("state").$type<ReachAskState>().notNull().default("waiting"),
    yesEventId: uuid("yes_event_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
    settledAt: ts("settled_at"),
  },
  (t) => [
    uniqueIndex("reach_asks_one_waiting").on(t.customerId).where(sql`${t.state} = 'waiting'`),
    uniqueIndex("reach_asks_action").on(t.actionId),
    uniqueIndex("reach_asks_call").on(t.callId),
  ],
);

/** What a call is for. The first three are a shop's (the shop-call port); the last, the pass's. */
export type CallPurpose = "quote" | "book" | "confirm_open" | "dealer_car_and_quote";

/**
 * Where a call stands (docs/reaching.md, "A call's life"). "awaiting_approval": recorded, waits
 * for the customer's YES. "approved": may be placed. "placing": a worker has claimed it and is
 * asking the provider. "placed": the provider took it. "ended": its outcome is stored. "refused":
 * code would not place it (refusal says why). "failed": the provider refused it, or it was
 * withdrawn. "unknown": the provider's answer to the request never came: it is never placed again.
 */
export type CallStatus =
  | "awaiting_approval"
  | "approved"
  | "placing"
  | "placed"
  | "ended"
  | "refused"
  | "failed"
  | "unknown";

/**
 * Every call the voice engine places or is asked to place, recorded once before it is placed and
 * placed once (AGENTS.md, rule 3, as for an action). The key is the caller's own: the shop-call
 * port's callId, or code's key for a pass's call. Written by the owner only.
 */
export const voiceCalls = pgTable(
  "voice_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    callKey: text("call_key").notNull(),
    purpose: text("purpose").$type<CallPurpose>().notNull(),
    partyKind: text("party_kind").$type<"shop" | "dealer">().notNull(),
    /** The shop's or the dealer's id on its own list. */
    partyRef: text("party_ref").notNull(),
    /** For a pass's call: the buyer's thread with the dealer. */
    threadId: uuid("thread_id"),
    /** The number dialled, E.164: one code confirmed, never one a model composed. */
    phone: text("phone").notNull(),
    status: text("status").$type<CallStatus>().notNull(),
    refusal: text("refusal"),
    /** What the call may say, as code assembled it (CallBrief in src/voice/types.ts). */
    brief: jsonb("brief").$type<Record<string, unknown>>().notNull(),
    notBefore: ts("not_before").notNull(),
    notAfter: ts("not_after").notNull(),
    provider: text("provider"),
    providerCallId: text("provider_call_id"),
    /** The outcome as code read it from the provider's report (CallOutcome in src/voice/types.ts). */
    outcomeKind: text("outcome_kind"),
    outcome: jsonb("outcome").$type<Record<string, unknown>>(),
    /** True when the call reached a person or a machine; false for no answer, busy and the like. */
    connected: boolean("connected"),
    durationSeconds: integer("duration_seconds"),
    /** What the provider reported the call cost, in cents. */
    costCents: integer("cost_cents"),
    error: text("error"),
    createdAt: ts("created_at").notNull().defaultNow(),
    approvedAt: ts("approved_at"),
    /**
     * When a worker claimed the call to place it (moved it to "placing"): the moment it counts
     * against the caps and the day's spend from, and the moment housekeeping's waits run from.
     * Null for a call never claimed (waiting, refused before its claim, or withdrawn).
     */
    claimedAt: ts("claimed_at"),
    placedAt: ts("placed_at"),
    endedAt: ts("ended_at"),
    /** Which report last moved it: "call_ended" then "call_analyzed". */
    reportSeq: bigint("report_seq", { mode: "number" }).notNull().default(0),
    /**
     * When the outcome was handed to whoever asked for the call (the shop-call port's results, or
     * the buyer's news). Null for an ended call until then: housekeeping hands on what a crash or a
     * failure left, so an outcome is never lost in silence.
     */
    outcomeDeliveredAt: ts("outcome_delivered_at"),
  },
  (t) => [
    uniqueIndex("voice_calls_key").on(t.callKey),
    uniqueIndex("voice_calls_provider_call")
      .on(t.provider, t.providerCallId)
      .where(sql`${t.providerCallId} is not null`),
    index("voice_calls_customer").on(t.customerId, t.createdAt),
    index("voice_calls_party").on(t.partyKind, t.partyRef, t.createdAt),
    index("voice_calls_status").on(t.status),
  ],
);
