// Database tables. Keep this file free of local imports: drizzle-kit loads it by itself.
// The tables each later part of phase 1 adds go in that part's own file in src/db/schema/
// (pass.ts says how), which imports from here and is never imported by this file.
//
// Every table that holds a customer's data has a customer_id column. Row security on that
// column, grants and CHECK constraints are added in a hand-written migration
// (drizzle/*_row_security.sql), not here.

import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * How far the content that started a run is trusted. "alert" is a run started by a check of
 * car listings that code made (docs/alerts.md): the cars it reads are a provider's data, and
 * it may send one alert or nothing. It writes no task and no observation, so the CHECKs on
 * those two tables leave it out.
 *
 * "dealer" is a dealer's email (the dealer channel, docs/dealers.md). Its event is stored and
 * starts no model run yet, and it is offered no tool. events_trust_check and runs_trust_check
 * (drizzle/0012_dealer_channel_rights.sql) name these five, and test/db-rights.test.ts holds
 * the two to each other. It writes no task and no observation either.
 */
export type Trust = "customer" | "third_party" | "system" | "alert" | "dealer";
/**
 * The kinds of run that may write a task or an observation: every trust but "alert" and
 * "dealer", as the CHECKs say.
 */
export type Source = Exclude<Trust, "alert" | "dealer">;
/**
 * What a customer pays for (docs/billing.md, "Plans"). "free" pays nothing; "owner_small" and
 * "owner_household" are the owner plan for fewer cars and for more (each billed every three months
 * or yearly, a Stripe price each); "fleet" is for a small business's vehicles, priced in a later
 * step. A CHECK in drizzle/0057_owner_plans.sql holds the column to these words. The names a
 * buyer or a visitor reads are in PLAN_NAMES (src/billing/plan-names.ts), never here.
 */
export type Plan = "free" | "owner_small" | "owner_household" | "fleet";
/** Every plan, from the least to the most. */
export const PLANS: readonly Plan[] = ["free", "owner_small", "owner_household", "fleet"];
/** A plan that is paid for. */
export type PaidPlan = Exclude<Plan, "free">;
export type Channel = "imessage" | "sms";
/**
 * The texting provider's own word on a conversation's health, as its webhooks and its answers to
 * a send carry it (Linq's HEALTHY, AT_RISK, CRITICAL and OPTED_OUT, lower-cased). The CHECK on
 * conversations.provider_health names these four.
 */
export type ProviderHealth = "healthy" | "at_risk" | "critical" | "opted_out";
/**
 * "email.send" is an email to a dealer or a shipper in one of the buyer's threads (docs/dealers.md).
 * "refund.make" is a refund of a Buying Pass's payment, in full (docs/pass.md, rule 12).
 * "outreach.start" is a plan of first emails to dealers the buyer approves by one tap: sending it
 * sends nothing, it releases the plan (src/billing/pass-plan.ts), and only the owner records one.
 * "dealer_text.send" is a text to a dealer from one of our numbers, in a pass's thread
 * (docs/reaching.md); only the owner records one.
 */
export type ActionKind =
  | "message.send"
  | "payment.make"
  | "signin.link"
  | "contact.share"
  | "email.send"
  | "refund.make"
  | "outreach.start"
  | "mail.send"
  // Step 4: a one-off repair job's refund, in full (docs/repair-job.md). Only the owner records one.
  | "refund.repair_job"
  | "dealer_text.send";
export type ActionStatus =
  | "awaiting_approval"
  | "approved"
  | "sending"
  | "sent"
  | "unknown"
  | "failed"
  | "cancelled";
/**
 * Why an email to a dealer failed, when the failure is the service's own (docs/pass.md, "When a
 * failure of ours prevents outreach"): the provider refused the request for a reason of ours, code
 * wrote an email the adapter would not offer, the dealer channel was off, or the email waited past
 * six hours unsent. Written beside the fixed words of `error`, and only on a failed email.send.
 */
export type OurFailureCode = "provider_refused" | "email_fault" | "channel_off" | "waited_too_long";
export const OUR_FAILURE_CODES: readonly OurFailureCode[] = [
  "provider_refused",
  "email_fault",
  "channel_off",
  "waited_too_long",
];
export type EventStatus = "received" | "processing" | "done" | "failed" | "dropped";
export type BasisRef = { type: "message" | "action" | "event"; id: string };

/** One person who texts Ambaron. */
export const customers = pgTable("customers", {
  id: id(),
  timezone: text("timezone").notNull().default("America/New_York"),
  /**
   * When the buyer switched off the use of their conversations to improve Ambaron. Null means it
   * is on. While it is set, no run_steps rows are written for the buyer's runs.
   */
  improvementOffAt: ts("improvement_off_at"),
  /**
   * What the buyer pays for (docs/billing.md). Changed only by the owner role, when a
   * billing.changed event from a verified provider delivery is handled: the run role has no
   * right to write it, nor plan_changed_at.
   */
  plan: text("plan").$type<Plan>().notNull().default("free"),
  planChangedAt: ts("plan_changed_at"),
  /**
   * When the buyer turned unasked texts off with one word, such as "stop" (docs/alerts.md,
   * rule 11). Null means they are on. While it is set, no check raises an event for them.
   * The run role has no right to write it.
   */
  unaskedOffAt: ts("unasked_off_at"),
  /**
   * When the buyer's deletion closed the door on them (docs/deletion.md): from then on nothing
   * of theirs is stored, run, checked or sent but the deletion's own last text, and the job
   * removes their rows. Null for every other customer. Written only by the owner role in
   * src/deletion/; the run role may read it and never write it.
   */
  closingAt: ts("closing_at"),
  /**
   * When the customer stopped all email from Ambaron but sign-in codes, by the button on an
   * email's stop page (docs/alerts.md, "Alerts by email"). Null means email goes. Written only by
   * the owner role, from that page; the run role may read it and never write it.
   */
  mailOffAt: ts("mail_off_at"),
  /**
   * The customer's last sign of reading their email alerts: a press of a car's link in one, a
   * visit to the account while signed in, or a change to a search. Opens are never counted.
   * Read by the idle pause by email (docs/alerts.md, "Alerts by email"). Written only by the
   * owner role.
   */
  mailActiveAt: ts("mail_active_at"),
  createdAt: createdAt(),
});

/** A verified phone number or email address that identifies a customer. */
export const customerIdentities = pgTable(
  "customer_identities",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    kind: text("kind").$type<"phone" | "email">().notNull(),
    value: text("value").notNull(),
    verifiedAt: ts("verified_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("customer_identities_kind_value").on(t.kind, t.value)],
);

/** What the buyer has told Ambaron about themselves. Only the buyer's own words change it. */
export const customerCards = pgTable("customer_cards", {
  customerId: uuid("customer_id")
    .primaryKey()
    .references(() => customers.id),
  data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** The thread between Ambaron and the customer, one per channel the buyer uses. */
export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    channel: text("channel").$type<Channel>().notNull(),
    /**
     * The texting provider's own id for this chat, as the buyer's latest text carried it. The
     * line's contact card is shared into a chat by this id. Null until a text brings one.
     */
    providerChatId: text("provider_chat_id"),
    /**
     * The provider's latest word on this chat's health, and the time the provider says it last
     * changed (its updated_at), as owner-role code recorded them from a verified webhook or a
     * send's answer (recordChatHealth in src/alerts/store.ts). The run role may read both and
     * write neither. Null until a reading arrives.
     */
    providerHealth: text("provider_health").$type<ProviderHealth>(),
    providerHealthAt: ts("provider_health_at"),
    /**
     * Our own clock when a stretch of pacing began: a reading of at_risk or critical recorded
     * while none was in force. The stretch is in force while the buyer has sent nothing since
     * (src/timers/pacing.ts). Written by the same owner-role code, never by a run.
     */
    pacedSince: ts("paced_since"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("conversations_customer_channel").on(t.customerId, t.channel)],
);

/**
 * Every message, kept as stored: nothing is edited or deleted later. Card numbers and
 * approval links are removed from an incoming text before it is stored (see redact.ts).
 */
export const messages = pgTable(
  "messages",
  {
    id: id(),
    /** The order messages were stored in. Two messages can share a timestamp, never a seq. */
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id),
    direction: text("direction").$type<"in" | "out">().notNull(),
    senderKind: text("sender_kind").$type<"customer" | "ambaron">().notNull(),
    /** For outgoing messages this is the text with secrets left as placeholders. */
    body: text("body").notNull(),
    externalId: text("external_id"),
    createdAt: createdAt(),
  },
  (t) => [
    index("messages_conversation_seq").on(t.conversationId, t.seq),
    uniqueIndex("messages_customer_external").on(t.customerId, t.externalId),
  ],
);

/** Every inbound event, stored once. The dedupe key stops a repeat from running twice. */
export const events = pgTable(
  "events",
  {
    id: id(),
    customerId: uuid("customer_id").references(() => customers.id),
    type: text("type").notNull(),
    source: text("source").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    trust: text("trust").$type<Trust>().notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").$type<EventStatus>().notNull().default("received"),
    /** How many times a run has been started for this event. */
    attempts: integer("attempts").notNull().default(0),
    /** When the latest run claimed it. A claim that goes stale can be taken over. */
    claimedAt: ts("claimed_at"),
    /**
     * When a failed event may be tried again, from the runner's clock (rule 7): the spaced wait
     * after its try, or the model provider's Retry-After when that is later. Written only by the
     * owner role, in the write that records the failed try. Null on a row a run has not failed,
     * and on a failed row stored before the column, which is due RETRY_COOLDOWN_SECONDS after its
     * claim as before.
     */
    retryAt: ts("retry_at"),
    /**
     * Why the latest failed try's model request failed, when the model adapter said
     * (ModelRequestFailed in src/agent/model.ts; the CHECK holds it to that closed list), so that
     * the next failed try can tell whether the provider refused us twice in a row for a cause of
     * ours (docs/owner.md, model_provider_refusing). Written only by the owner role; kept by a
     * claim of a failed event for the try it starts, cleared by a claim of any other and by a try
     * that succeeds.
     */
    failureCause: text("failure_cause"),
    error: text("error"),
    receivedAt: ts("received_at").notNull().defaultNow(),
    /**
     * The order events were stored in, given by the database and never by code. Two
     * events can share a time of arrival, and the clock can be set back. This cannot tie
     * and only grows, so it is what "the buyer's oldest unfinished event" is read from.
     */
    arrival: bigint("arrival", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
    processedAt: ts("processed_at"),
  },
  (t) => [
    uniqueIndex("events_dedupe_key").on(t.dedupeKey),
    index("events_customer_arrival").on(t.customerId, t.arrival),
    // The unfinished events only, which stay few however long the table grows: what the
    // worker pool's poll reads every few seconds, and what a job reads to find a buyer's
    // oldest waiting event.
    index("events_unfinished")
      .on(t.customerId, t.arrival)
      .where(sql`${t.status} in ('received', 'failed', 'processing')`),
  ],
);

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  /**
   * Input tokens the provider read from its prompt cache, and input tokens it wrote there.
   * Both are parts of inputTokens. Left out on runs from before 2026-11-16, and when the
   * model's answers did not say.
   */
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
}

export interface RunUsage extends Partial<TokenCounts> {
  /** Left out on runs from before 2026-11-15, which had one model each. */
  byModel?: Record<string, TokenCounts>;
}

/** One short model run for one event. */
export const runs = pgTable(
  "runs",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id),
    model: text("model").notNull(),
    trust: text("trust").$type<Trust>().notNull(),
    steps: integer("steps").notNull().default(0),
    outcome: text("outcome"),
    /** Token totals for the run, and under `byModel` the same counts for each model that answered. */
    usage: jsonb("usage").$type<RunUsage>(),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [index("runs_customer").on(t.customerId)],
);

/**
 * "model_set_aside" is an answer from the first model that asked for a tool that acts.
 * None of it was carried out or sent: the step was asked again of the acting model. It
 * has a kind of its own so that nothing reading "model" steps takes its tool calls for
 * ones that ran.
 */
export type RunStepKind = "context" | "model" | "model_set_aside" | "tool_result";

/**
 * How a run got to its reply: what the model was given, each answer it gave and what code
 * handed back for each tool call, in order. Only what the model saw and said: sealed
 * values and approval links never reach the model, so they are never here. Rows are added
 * and never changed. None is written while the buyer has the use of their conversations off.
 * Housekeeping deletes a step TRACE_KEPT_DAYS after it was written (src/agent/trace-sweep.ts).
 */
export const runSteps = pgTable(
  "run_steps",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id),
    /** The step's place within its run, from 1. */
    step: integer("step").notNull(),
    kind: text("kind").$type<RunStepKind>().notNull(),
    /** The tool a result belongs to. Null for the context and for the model's answers. */
    toolName: text("tool_name"),
    content: jsonb("content").$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("run_steps_run_step").on(t.runId, t.step),
    index("run_steps_customer").on(t.customerId),
    // For housekeeping's sweep of the steps past TRACE_KEPT_DAYS, oldest first.
    index("run_steps_created").on(t.createdAt),
  ],
);

/** What other people, emails and web pages say. Kept apart from the buyer's card until the buyer confirms it. */
export const observations = pgTable(
  "observations",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    /** Which kind of run wrote it. Anything but "customer" is someone else's claim. */
    source: text("source").$type<Source>().notNull(),
    content: text("content").notNull(),
    confirmedAt: ts("confirmed_at"),
    createdAt: createdAt(),
  },
  (t) => [index("observations_customer").on(t.customerId)],
);

/** Open items. Each one records what it rests on, so a change underneath can cancel it. */
export const tasks = pgTable(
  "tasks",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    title: text("title").notNull(),
    status: text("status").$type<"open" | "done" | "cancelled">().notNull().default("open"),
    /** Which kind of run wrote it. Anything but "customer" is not the buyer's request. */
    source: text("source").$type<Source>().notNull(),
    dueAt: ts("due_at"),
    basis: jsonb("basis").$type<BasisRef[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [index("tasks_customer_status").on(t.customerId, t.status)],
);

/** The action record. Every outgoing action is written here, with one key, before it is sent. */
export const actions = pgTable(
  "actions",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    runId: uuid("run_id").references(() => runs.id),
    kind: text("kind").$type<ActionKind>().notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").$type<ActionStatus>().notNull(),
    /** Why policy allowed it, or why it had to wait for the buyer. */
    policyReason: text("policy_reason").notNull(),
    providerRef: text("provider_ref"),
    error: text("error"),
    /**
     * The structured reason beside `error` when a failed email to a dealer is ours
     * (OurFailureCode), and when it was found: both written by owner code alone, since they are
     * what a refund for a failure of ours rests on (docs/pass.md).
     */
    failureCode: text("failure_code").$type<OurFailureCode>(),
    failureAt: ts("failure_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    sentAt: ts("sent_at"),
    /**
     * Set when a provider took a text and later reported that it did not reach the buyer. The
     * action still went out, once, and its status stays "sent": this is a later fact about
     * it, kept beside the record and not written over it. Only the owner role sets it on
     * an action that exists: the run role's right to update does not name this column.
     */
    undeliveredAt: ts("undelivered_at"),
    /**
     * The Buying Pass a refund.make action refunds, read by the database from its payload, so
     * that a foreign key paired with the customer id, and the index that lets one refund of a
     * pass be on its way at a time, hold on a typed column (docs/pass.md, rule 12). Null for
     * every other kind; a refund.make without one is refused by a CHECK.
     */
    refundPassId: uuid("refund_pass_id").generatedAlwaysAs(
      sql`case when kind = 'refund.make' then (payload ->> 'passId')::uuid end`,
    ),
  },
  (t) => [
    uniqueIndex("actions_idempotency_key").on(t.idempotencyKey),
    index("actions_customer_status").on(t.customerId, t.status),
  ],
);

/** One approval releases one stored action. Only a hash of the link's token is kept. */
export const approvals = pgTable(
  "approvals",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id),
    tokenHash: text("token_hash").notNull(),
    /** A hash of the action as it stood when the link was made. A changed action cannot be released. */
    actionDigest: text("action_digest").notNull(),
    summary: jsonb("summary")
      .$type<{ title: string; lines: string[]; amountCents?: number }>()
      .notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("approvals_token_hash").on(t.tokenHash),
    index("approvals_action").on(t.actionId),
  ],
);

/**
 * still_looking: the idle question (docs/searches.md). pass_ending: the notice before a Buying
 * Pass ends, and pass_ended: the text once it has ended at its time (docs/pass.md).
 */
export type TimerKind = "still_looking" | "pass_ending" | "pass_ended";

/**
 * Something to tell one customer at or after a time. Written only by the owner role in the
 * housekeeping pass, and handed to the router once as a timer.fired event whose id is this
 * row's id. See docs/timers.md.
 */
export const timers = pgTable(
  "timers",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    kind: text("kind").$type<TimerKind>().notNull(),
    dueAt: ts("due_at").notNull(),
    /** Unique for the thing the timer is about, so that planning it twice writes one row. */
    dedupeKey: text("dedupe_key").notNull(),
    /**
     * The instant the timer was made for, as the thing it is about stood then. If the row
     * underneath has moved since, the timer says nothing.
     */
    subjectAt: ts("subject_at"),
    /** Facts code fixed when it wrote the timer. */
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    /** Set when the event has been handed to the router. */
    raisedAt: ts("raised_at"),
    /** How it ended: "sent", or why nothing was sent. Written by the run that handled it. */
    outcome: text("outcome"),
    handledAt: ts("handled_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("timers_dedupe_key").on(t.dedupeKey),
    index("timers_due").on(t.raisedAt, t.dueAt),
    index("timers_customer_raised").on(t.customerId, t.raisedAt),
  ],
);

/**
 * A sign-up on the website: the email address the buyer typed and a hash of the short code their
 * first text carries. No customer exists yet, so there is no customer id here. Never read or
 * written by a run. Kept for a day.
 *
 * The email is not unique: nothing proves the address belongs to the person who typed it, so
 * two sign-ups may hold the same one, and a unique index would tell a visitor it is known.
 */
export const signups = pgTable(
  "signups",
  {
    id: id(),
    /** A hash of the code. The code itself is shown once, on the page, and never stored. */
    codeHash: text("code_hash").notNull(),
    /** Cleaned when it was taken, with the domain in lower case. Not verified. */
    email: text("email").notNull(),
    /** A hash of the network address that signed up, for the limit. Null when it is not known. */
    addressHash: text("address_hash"),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    /**
     * True only for a sign-up made by taking an invitation from the waitlist (docs/signup-cap.md):
     * the one kind that holds a place under SIGNUP_CAP, until it is used or its day is over. An
     * ordinary sign-up from the form holds none, so the form cannot be used to fill the pilot, and
     * the first to text gets a free place.
     */
    holdsPlace: boolean("holds_place").notNull().default(false),
    /**
     * Set only for a code shown to a signed-in account that has no phone yet (docs/account.md,
     * "Signing in with Google"), whether Google or a mailed code opened it: the text that carries
     * it asks, on the phone, to connect that account to the number. Such a row lives minutes, not a
     * day, holds no place and is not counted against the limits on sign-ups. It goes with its
     * account. The column keeps the name it was made with (google_account_id): a server of the
     * version before this one reads it by that name while a deploy runs (AGENTS.md, "Schema
     * change"), so only the code's name for it changed.
     */
    accountId: uuid("google_account_id").references((): AnyPgColumn => webAccounts.id, {
      onDelete: "cascade",
    }),
    /**
     * For an account's code: the session whose page showed it. When the phone's YES ties the
     * account, that session alone stays signed in, and the account's other sessions are ended: a
     * browser that proved the account long ago does not come into a buyer's account by a tie made
     * elsewhere. Null once that session's row is gone.
     */
    webSessionId: uuid("web_session_id").references((): AnyPgColumn => webSessions.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("signups_code_hash").on(t.codeHash),
    index("signups_created").on(t.createdAt),
    index("signups_google_account").on(t.accountId),
  ],
);

/**
 * The waitlist (docs/signup-cap.md): an email address that came to sign up while every place under
 * SIGNUP_CAP was taken. Nobody's yet, so no customer id, and never read or written by a run.
 *
 * One address may be here more than once: every submission that lands on the list is a row of its
 * own, with its own state token, so a second submitter of an address can neither change the first
 * one's state nor stop their form, and the limits on sign-ups count each row as they count a
 * sign-up, so they say nothing about whether an address was known. An address takes its place in
 * the order by its earliest row, and gets one invitation however many rows it has. The address is
 * unverified and never goes to customer_identities.
 */
export const waitlist = pgTable(
  "waitlist",
  {
    id: id(),
    /** As cleanSignUpEmail keeps it. Not verified. */
    email: text("email").notNull(),
    /** The whole address in lower case, which groups an address's rows. Not unique. */
    emailKey: text("email_key").notNull(),
    /** Two letters, from the page's list. Null until the visitor gives it. */
    state: text("state"),
    /** As signups.address_hash, for the limits on sign-ups. Null when not known or not from the form. */
    addressHash: text("address_hash"),
    /** A hash of the token the page's state form carries, and when it stops working. */
    stateTokenHash: text("state_token_hash"),
    stateTokenExpiresAt: ts("state_token_expires_at"),
    /** An invitation from the list: when it was made, a hash of its token, and when it ends. */
    invitedAt: ts("invited_at"),
    inviteTokenHash: text("invite_token_hash"),
    inviteExpiresAt: ts("invite_expires_at"),
    /** The row's place in the order. */
    createdAt: createdAt(),
  },
  (t) => [
    index("waitlist_email_key").on(t.emailKey),
    uniqueIndex("waitlist_state_token_hash").on(t.stateTokenHash),
    uniqueIndex("waitlist_invite_token_hash").on(t.inviteTokenHash),
    index("waitlist_created").on(t.createdAt),
  ],
);

/** What a sign-in code is for: signing in (or up) by its address, or proving a buyer's own. */
export type EmailCodeIntent = "signin" | "verify";

/**
 * What became of a code's one mail: "sending" is written and committed before the one request is
 * made, and an outcome after it; a row left at "sending" is an outcome nobody knows. "withheld":
 * no mail went, because a limit was reached (src/account/email-codes.ts).
 */
export type EmailCodeMail = "sending" | "sent" | "failed" | "unknown" | "withheld";

/**
 * A six-digit code mailed to an address to prove it (docs/account.md, "Signing in by email"). Nobody's
 * until it is typed: no customer id and no account. Only a keyed hash of the code over the row's
 * id is kept (six digits are too few for a plain hash). Ended (`ended_at`) when a newer code goes to
 * its address or its tries run out, and kept a day either way, so that the limits on asking still
 * count it; housekeeping deletes it a day after it was made. Never read or written by a run.
 */
export const emailCodes = pgTable(
  "email_codes",
  {
    id: id(),
    /** As cleanSignUpEmail keeps it. */
    email: text("email").notNull(),
    /** The whole address in lower case: what the limits and a newer code find an address's rows by. */
    emailKey: text("email_key").notNull(),
    /** The code's keyed hash over this row's id. Null for a row whose mail was withheld: no code. */
    codeHash: text("code_hash"),
    intent: text("intent").$type<EmailCodeIntent>().notNull(),
    expiresAt: ts("expires_at").notNull(),
    /** Tries at the code, right or wrong, each counted in the statement that checks it. */
    attempts: integer("attempts").notNull().default(0),
    usedAt: ts("used_at"),
    /** A newer code went to the address, or the tries ran out. */
    endedAt: ts("ended_at"),
    /** As signups.address_hash, for the limit on one network address. Null when it is not known. */
    addressHash: text("address_hash"),
    mailStatus: text("mail_status").$type<EmailCodeMail>().notNull(),
    /** The mail provider's id for the mail it took. */
    mailRef: text("mail_ref"),
    createdAt: createdAt(),
  },
  (t) => [
    index("email_codes_email_key_created").on(t.emailKey, t.createdAt),
    index("email_codes_address_created").on(t.addressHash, t.createdAt),
    index("email_codes_created").on(t.createdAt),
  ],
);

/** One texted sign-in link. Only a hash of its token is kept. Never read or written by a run. */
export const signinLinks = pgTable(
  "signin_links",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    tokenHash: text("token_hash").notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    /**
     * Which way asked for the link: "form" (the sign-in page, where anyone can type a buyer's
     * number) or "chat" (the buyer's own text). Each is counted against its own limits, so the
     * form cannot use up the links a buyer's own text can ask for (docs/account.md, rule 5).
     */
    via: text("via", { enum: ["form", "chat"] })
      .notNull()
      .default("form"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("signin_links_token_hash").on(t.tokenHash),
    index("signin_links_customer_created").on(t.customerId, t.createdAt),
  ],
);

/**
 * An account on the website (docs/account.md, "Signing in with Google" and "One account, two ways
 * to prove it"): one thing whether Google or a mailed code opened it. It holds a Google account, an
 * address proved by a code, or both; a CHECK holds it to at least one. Nothing else of the person
 * is kept: no name, no picture, no token.
 *
 * The table keeps the name it was made with, `google_accounts`, and its columns theirs (`sub`,
 * `email`, `email_authoritative`): a server of the version before this one asks for them by those
 * names while a deploy runs (AGENTS.md, "Schema change"). The code's names say what each is now.
 *
 * Found three ways and no other (src/account/service.ts): by Google's `sub`, the key of a Google
 * account; by the proved address's key, which only a mailed code writes; and, for a code or a
 * Google press whose address is not yet on any account by those two, by the other side's address
 * only where that side proves the inbox: an address Google is authoritative for, or one a code
 * proved. A typed address on a buyer's card proves nothing and is never matched, and neither is a
 * Google address Google is not authoritative for. No page says whether an address is known.
 *
 * `customer_id` is null until a phone is tied: before its first text an account is this row and
 * its sessions and nothing else. It is set in three ways only: the buyer's YES on their phone to
 * the question that names this account (src/account/google-connect.ts), "Connect Google" from a
 * buyer's own session (Account.googleConnect), and a code that proves the address on a signed-in
 * buyer's card (Account.proveForBuyer). One account for a customer, and one customer for an
 * account. Removing the row ends every session it started (`web_sessions.google_account_id`, ON
 * DELETE CASCADE). Never read or written by a run.
 */
export const webAccounts = pgTable(
  "google_accounts",
  {
    /** What the account page's Disconnect form names, so a stale form changes nothing. */
    id: id(),
    /**
     * Google's id for the account (`sub`): unique among Google accounts and never reused. Null for
     * an account only a mailed code has opened, or one whose Google account was disconnected while
     * a proved address kept it.
     */
    googleSub: text("sub"),
    /**
     * The address Google called verified, cleaned as a typed one is (`email`). Matched to find an
     * account only when Google is authoritative for it. Null exactly when `sub` is.
     */
    googleEmail: text("email"),
    /**
     * Google is authoritative for its address (`email_authoritative`): a Gmail address, or a
     * Workspace account (`hd`). Null exactly when `sub` is.
     */
    googleAuthoritative: boolean("email_authoritative"),
    /**
     * The address a mailed code proved, cleaned as a typed one is; null until a code proves one.
     * One account has one, and one address is proved on one account.
     */
    provedEmail: text("proved_email"),
    /** `proved_email` in lower case: the key a code finds the account by. Unique. */
    provedEmailKey: text("proved_email_key"),
    /** When the code proved it. Set exactly when the address is. */
    emailProvedAt: ts("email_proved_at"),
    /** The buyer this account opens the account page of. Null until a phone is tied. */
    customerId: uuid("customer_id").references(() => customers.id),
    /** When the customer was tied, by the phone's YES or by Connect Google. */
    connectedAt: ts("connected_at"),
    /**
     * The question on the phone. A text that carried one of this account's codes came from this
     * customer's number, and Ambaron asks them there to reply YES: `asked_customer_id` is who was
     * asked, `asked_until` when the question stops counting, `asked_event_id` the text that
     * carried the code (the question's text is keyed from it, and whether it was sent, and when,
     * is read from that text's own action), and `asked_session_id` the session whose page showed
     * the code (signups.web_session_id). All four are cleared when the account is tied.
     * `connected_event_id` is the YES that tied it, so that a second try of that event answers as
     * the first did.
     */
    askedCustomerId: uuid("asked_customer_id").references(() => customers.id),
    askedUntil: ts("asked_until"),
    askedEventId: uuid("asked_event_id"),
    askedSessionId: uuid("asked_session_id"),
    connectedEventId: uuid("connected_event_id"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("google_accounts_sub").on(t.googleSub),
    // One account for a customer. Rows with no customer yet are not held to it.
    uniqueIndex("google_accounts_customer").on(t.customerId),
    index("google_accounts_asked_customer").on(t.askedCustomerId),
    // One account for a proved address.
    uniqueIndex("google_accounts_proved_email_key").on(t.provedEmailKey),
    // A code finds a Google account Google is authoritative for by its address in lower case. An
    // index on the expression, not a column: the server of the version before this one writes
    // Google's address and nothing else, and a column it never fills could not be held by a CHECK.
    index("google_accounts_google_email_key").on(sql`lower(${t.googleEmail})`),
  ],
);

/** How a web session was started: a texted link's tap, "Continue with Google", or a mailed code. */
export type SessionVia = "link" | "google" | "email";

/**
 * One signed-in browser. Only a hash of the cookie's value is kept. Never read or written by a run.
 *
 * A session is a customer's or an account's, exactly one of the two (a CHECK in the rights
 * migration): a texted link's tap starts one for the customer, with no account; "Continue with
 * Google" or a mailed code starts one for the account, with no customer of its own, and it is the
 * session of whichever customer that account is tied to when it is read, or of nobody yet.
 */
export const webSessions = pgTable(
  "web_sessions",
  {
    id: id(),
    /** The buyer a texted link signed in. Null for a session an account started. */
    customerId: uuid("customer_id").references(() => customers.id),
    secretHash: text("secret_hash").notNull(),
    expiresAt: ts("expires_at").notNull(),
    lastUsedAt: ts("last_used_at").notNull(),
    endedAt: ts("ended_at"),
    /**
     * The account a "Continue with Google" sign-in or a mailed code started this session for; null
     * for a session a texted link started. Removing the account deletes the session with it, in the
     * database itself (docs/account.md). The column keeps the name it was made with, as
     * signups.google_account_id does.
     */
    accountId: uuid("google_account_id").references(() => webAccounts.id, {
      onDelete: "cascade",
    }),
    /**
     * How the session was started. Null on a row the server of the version before this one wrote,
     * which writes none: such a row is read as `link` when it names a customer and `google`
     * otherwise (sessionVia in src/account/service.ts), which is true of every row that version
     * writes. No default, for the same reason: a default would be false of one of its two kinds.
     */
    via: text("via").$type<SessionVia>(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("web_sessions_secret_hash").on(t.secretHash),
    index("web_sessions_customer").on(t.customerId),
    index("web_sessions_google_account").on(t.accountId),
  ],
);

export type TurnedAwayStatus = "sending" | "sent" | "failed" | "unknown";

/**
 * A number that texted without having signed up. It is nobody's: no customer exists, and
 * none of its words are kept. What is kept is the number, when it was last answered and a
 * count, so that it is answered at most once a day. Never read or written by a run.
 * Swept thirty days after the last answer.
 */
export const turnedAway = pgTable(
  "turned_away",
  {
    phone: text("phone").primaryKey(),
    /** When the fixed answer was last written down to be sent. */
    lastAnsweredAt: ts("last_answered_at").notNull(),
    /** The key of that answer, recorded before it was sent. */
    answerKey: text("answer_key").notNull(),
    /** What became of that answer. "sending" that never changes is an unknown outcome. */
    answerStatus: text("answer_status").$type<TurnedAwayStatus>().notNull(),
    /** How many texts have come from this number without a sign-up. */
    texts: integer("texts").notNull().default(1),
    lastTextAt: ts("last_text_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("turned_away_last_answered").on(t.lastAnsweredAt)],
);

export type SearchStatus = "pending" | "active" | "paused" | "ended" | "replaced";

/**
 * A buyer's saved search for cars (docs/searches.md). Fields, not text: code builds the
 * provider's query from these columns and nothing else. A run may write one as "pending"
 * with its read-back, and may change only its status, when it ended and the read-back's
 * action. Everything a check writes is written by the owner role.
 */
export const searches = pgTable(
  "searches",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    status: text("status").$type<SearchStatus>().notNull().default("pending"),
    makes: jsonb("makes").$type<string[]>().notNull().default([]),
    models: jsonb("models").$type<string[]>().notNull().default([]),
    trims: jsonb("trims").$type<string[]>().notNull().default([]),
    /** "new", "used", "certified". */
    inventory: jsonb("inventory").$type<string[]>().notNull().default([]),
    bodyTypes: jsonb("body_types").$type<string[]>().notNull().default([]),
    drivetrains: jsonb("drivetrains").$type<string[]>().notNull().default([]),
    fuelTypes: jsonb("fuel_types").$type<string[]>().notNull().default([]),
    transmissions: jsonb("transmissions").$type<string[]>().notNull().default([]),
    colors: jsonb("colors").$type<string[]>().notNull().default([]),
    excludeColors: jsonb("exclude_colors").$type<string[]>().notNull().default([]),
    features: jsonb("features").$type<string[]>().notNull().default([]),
    excludePreviousUse: jsonb("exclude_previous_use").$type<string[]>().notNull().default([]),
    yearMin: integer("year_min"),
    yearMax: integer("year_max"),
    /** Whole dollars. */
    priceMax: integer("price_max"),
    milesMax: integer("miles_max"),
    postalCode: text("postal_code").notNull(),
    radiusMiles: integer("radius_miles").notNull().default(50),
    /** The buyer's free-text wishes, cleaned. Only the alert run reads them. */
    wishes: text("wishes").notNull().default(""),
    /** The search a change replaced. A change is a new row, so what the buyer was told about the old one stays true. */
    replaces: uuid("replaces").references((): AnyPgColumn => searches.id),
    /** The text that read the search back to the buyer. The step that records it as sent makes the search active. */
    readBackActionId: uuid("read_back_action_id").references(() => actions.id),
    nextCheckAt: ts("next_check_at"),
    lastCheckedAt: ts("last_checked_at"),
    /**
     * When the buyer last resumed the search, or turned unasked texts back on. The check counts
     * a late check from it (docs/searches.md, rule 9). Null until the first resume.
     */
    resumedAt: ts("resumed_at"),
    /** Moved on by the claim of each check, so two passes cannot run the same one. */
    checkCount: integer("check_count").notNull().default(0),
    /** Checks in a row that the provider failed. */
    failedChecks: integer("failed_checks").notNull().default(0),
    /** When code asked the buyer whether they are still looking. */
    idleAskedAt: ts("idle_asked_at"),
    /**
     * When the customer stopped this search's alert email by one click on its stop link
     * (docs/alerts.md, "Alerts by email"). Null means its alerts may be emailed. Written only by
     * the owner role, from that page.
     */
    mailOffAt: ts("mail_off_at"),
    /**
     * When the idle pause by email paused this search (src/alerts/mail-housekeeping.ts), while that
     * pause is the search's state: its Resume link names this moment and works only for it. Set
     * only by the owner role with the pause, and cleared by the database whenever the search's
     * status changes in any other statement (drizzle/0074), so a later resume, pause or end ends
     * the link.
     */
    idlePausedAt: ts("idle_paused_at"),
    createdAt: createdAt(),
    endedAt: ts("ended_at"),
  },
  (t) => [
    index("searches_customer_status").on(t.customerId, t.status),
    index("searches_due").on(t.status, t.nextCheckAt),
  ],
);

export type ListingStatus = "considered" | "shown" | "passed" | "gone";

/**
 * Where a stored car came from. "saved" is a first result, stored when a search was saved or
 * changed: the buyer's to ask for, never news. "check" is a car a scheduled check found: news
 * until an alert settles it. "reach" is the one car the reach shown before paying keeps at a
 * dealer (docs/pass.md): the check neither counts it as held nor offers it as news, and takes it
 * over as its own find when its newest cars name it, so the reach never changes an alert.
 */
export type ListingOrigin = "saved" | "check" | "reach";

/**
 * One car in one buyer's search, as cleaned by the listing desk (docs/listings.md). Only cars
 * shown to a buyer, or considered for one, are kept, and each row has an end. A text names
 * cars by these rows' ids, and code builds every fact on a card from the row.
 */
export const listings = pgTable(
  "listings",
  {
    id: id(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    searchId: uuid("search_id")
      .notNull()
      .references(() => searches.id),
    /** Which provider found it, such as "visor". */
    provider: text("provider").notNull(),
    /** The provider's own id for the listing. */
    providerRef: text("provider_ref").notNull(),
    vin: text("vin").notNull(),
    year: integer("year").notNull(),
    make: text("make").notNull(),
    model: text("model").notNull(),
    trim: text("trim"),
    bodyType: text("body_type"),
    drivetrain: text("drivetrain"),
    fuelType: text("fuel_type"),
    exteriorColor: text("exterior_color"),
    baseExteriorColor: text("base_exterior_color"),
    miles: integer("miles"),
    /** Whole dollars. */
    price: integer("price"),
    priceWithFees: integer("price_with_fees"),
    estimatedDealerFees: integer("estimated_dealer_fees"),
    feeDisclosure: text("fee_disclosure"),
    daysOnMarket: integer("days_on_market"),
    listedAt: ts("listed_at"),
    inventoryType: text("inventory_type"),
    titleStatus: text("title_status"),
    previousUse: text("previous_use"),
    inventoryStatus: text("inventory_status"),
    /**
     * The dealer's stock number for the car, as Visor gives it, kept only in the form the desk
     * takes (1 to 40 letters, digits and dashes); null when the listing has none. A CHECK holds
     * the database to the same form. The first email to a dealer names the car by it.
     */
    stockNumber: text("stock_number"),
    /** The listing's page: https, checked by the desk. Null when it had none that passed. */
    pageUrl: text("page_url"),
    /** The photo rule 10 of docs/listings.md chose, or null. */
    photoUrl: text("photo_url"),
    photoCount: integer("photo_count").notNull().default(0),
    dealerRef: text("dealer_ref"),
    dealerName: text("dealer_name"),
    dealerCity: text("dealer_city"),
    dealerState: text("dealer_state"),
    distanceMiles: doublePrecision("distance_miles"),
    status: text("status").$type<ListingStatus>().notNull().default("considered"),
    origin: text("origin").$type<ListingOrigin>().notNull().default("saved"),
    firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    /**
     * When a recheck first failed to find this car, and null while the provider answers for
     * it. A car missing from one answer is not gone: it is gone once it has stayed missing
     * long enough (docs/searches.md, rule 8). Written only by the scheduled check.
     */
    missingSince: ts("missing_since"),
    /** Set by code when the text that shows it is recorded as sent. */
    shownAt: ts("shown_at"),
    /** The number it had in the list the buyer was shown. */
    shownSeq: integer("shown_seq"),
    /** Its price, in whole dollars, when it was shown: what a price drop is measured from. */
    shownPrice: integer("shown_price"),
    /** The provider's median price for similar cars, in whole dollars, and how many it was taken over. */
    similarMedian: integer("similar_median"),
    similarCount: integer("similar_count"),
    /**
     * How many safety recall campaigns the US safety agency lists for the car's model year,
     * make and model. Null when it was not looked up or the name was not matched.
     */
    recallCount: integer("recall_count"),
    /** Whether any of them carries a park-it or park-outside warning. Null with a null count. */
    recallPark: boolean("recall_park"),
    recallsCheckedAt: ts("recalls_checked_at"),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    uniqueIndex("listings_search_vin").on(t.searchId, t.vin),
    index("listings_customer_status").on(t.customerId, t.status),
    index("listings_expires").on(t.expiresAt),
  ],
);

/**
 * What each call to a listings provider cost, as the provider reported it, so that code can
 * cap the day's spending. No grant for the run role: only owner-role code writes and reads it.
 * customer_id is null for a call no buyer caused.
 */
export const listingCalls = pgTable(
  "listing_calls",
  {
    id: id(),
    customerId: uuid("customer_id").references(() => customers.id),
    searchId: uuid("search_id").references(() => searches.id),
    /** "search", "price_stats", "dealer_lookup" or "understand". */
    kind: text("kind").notNull(),
    /** The provider's own word for how the call was charged. */
    usageClass: text("usage_class"),
    costMicros: integer("cost_micros").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index("listing_calls_created").on(t.createdAt)],
);

/**
 * The payment provider's ids for one buyer (docs/billing.md). Card details never touch
 * Ambaron: these are references only. No grant for the run role.
 */
export const billingAccounts = pgTable(
  "billing_accounts",
  {
    customerId: uuid("customer_id")
      .primaryKey()
      .references(() => customers.id),
    /** Such as "stripe". */
    provider: text("provider").notNull(),
    providerCustomerId: text("provider_customer_id"),
    providerSubscriptionId: text("provider_subscription_id"),
    /** The provider's word for the subscription's state, as its delivery gave it. */
    status: text("status").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /**
     * Set when the provider could not be asked what this buyer's plan is now, to the time it
     * should be asked again, and null once it has answered. Housekeeping asks again; a
     * delivery's own word is never applied in its place (docs/billing.md).
     */
    reconcileDueAt: ts("reconcile_due_at"),
    /**
     * Moved on by one each time anything starts to ask the provider for this buyer's plan.
     * An answer is applied only while the number is still the one its ask started with, so
     * the latest ask wins whatever order the answers come back in (docs/billing.md, rule 12).
     */
    lookupSeq: integer("lookup_seq").notNull().default(0),
    /**
     * The provider said, when last asked, that the subscription ends at the end of its paid
     * period. Written with the status whenever a provider's answer is applied, and by nothing
     * else; the account page shows it (docs/billing.md, "Managing Plus on the account page").
     */
    endsAtPeriodEnd: boolean("ends_at_period_end").notNull().default(false),
    /** When the subscription's paid period ends, as the provider said when last asked. */
    periodEndsAt: ts("period_ends_at"),
    /**
     * How often the paid subscription is billed, from its item's price when last asked: "quarter"
     * or "year" (`PlanTerm` in src/billing/prices.ts), or null when the plan is not a paid one.
     */
    planTerm: text("plan_term"),
    /**
     * The provider's id of the last checkout for a plan made for this buyer, when the provider
     * said it stops being payable, and the provider's price it was made for. A new one is made
     * only when this one can no longer be paid, or after it has been expired for another price,
     * so a buyer never holds two payable checkouts for a plan (docs/billing.md, "Managing the plan
     * on the account page").
     */
    planCheckoutId: text("plan_checkout_id"),
    planCheckoutExpiresAt: ts("plan_checkout_expires_at"),
    planCheckoutPrice: text("plan_checkout_price"),
    /**
     * The provider's id of the card set-up the card page last made for this buyer, and when its
     * card was given to the subscription. Only this set-up can be applied, once: an earlier one,
     * or one made for anyone else, never is.
     */
    cardSetupId: text("card_setup_id"),
    cardSetupAppliedAt: ts("card_setup_applied_at"),
    /**
     * Set while a cancel or a resume from the account page is being sent to the provider, to the
     * time by which it is surely over, and cleared when it ends. A second press before then sends
     * nothing, so two changes never cross.
     */
    changePendingUntil: ts("change_pending_until"),
  },
  // One buyer for each of the provider's customers and subscriptions. The billing code holds
  // this under a lock; these are the database's backstop for it.
  (t) => [
    uniqueIndex("billing_accounts_provider_customer")
      .on(t.provider, t.providerCustomerId)
      .where(sql`${t.providerCustomerId} IS NOT NULL`),
    uniqueIndex("billing_accounts_provider_subscription")
      .on(t.provider, t.providerSubscriptionId)
      .where(sql`${t.providerSubscriptionId} IS NOT NULL`),
  ],
);
