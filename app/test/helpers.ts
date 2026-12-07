import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import type { MessageGate } from "../src/agent/gates.js";
import {
  lastSaid,
  type ModelRequest,
  type ModelResponse,
  stateNoteOf,
  withoutSentLine,
} from "../src/agent/model.js";
import { type Script, ScriptedModel } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer, type Grant } from "../src/agent/policy.js";
import { type Ambaron, createAmbaron } from "../src/app.js";
import type { FakeMessaging } from "../src/channels/fake.js";
import type { ChatHealth } from "../src/channels/types.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import { createDatabase, type Database } from "../src/db/client.js";
import { customerCards, customerIdentities, events } from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
import type { DealerOutreach } from "../src/dealers/outreach.js";
import type { IngestResult } from "../src/events/router.js";
import { Vault } from "../src/secrets/vault.js";

/**
 * One Postgres with the migrations applied. Share it across the tests in a file.
 *
 * It is in-process (PGlite) unless TEST_DATABASE_URL names a real server, as an admin
 * connection string. Then each call makes a database of its own on that server.
 */
export async function freshDatabase(): Promise<TestDatabase> {
  const serverUrl = process.env.TEST_DATABASE_URL;
  if (serverUrl) {
    return freshServerDatabase(serverUrl);
  }
  const database = createDatabase();
  await database.migrate();
  return database;
}

/**
 * A test's database. On a real server it also gives its address, so that a test of two
 * servers can open a second pool of connections of its own on the same database.
 */
export type TestDatabase = Database & { url?: string };

/** Any fixed number: every test file must ask for the same lock. */
const MIGRATE_LOCK = 4_815_162_342;

/**
 * The settings after the ? that the tests' address may carry: a short list of ones known
 * to be safe. Every other setting is refused, because the postgres driver forwards
 * whatever it does not use itself in the message that opens the connection, after the
 * user and the database, and some forwarded names change the database, the user, the
 * role or the search path (?database=x, ?user=y, ?options=, ?role=, ?search_path=).
 */
const SAFE_ADDRESS_SETTINGS = new Set([
  "sslmode",
  "ssl",
  "sslrootcert",
  "sslcert",
  "sslkey",
  "sslnegotiation",
  "channel_binding",
  "connect_timeout",
  "target_session_attrs",
  "application_name",
]);

/**
 * The address of one new test database on the server TEST_DATABASE_URL names. Its errors
 * use fixed words, because the address holds a password.
 */
export function testDatabaseUrl(serverUrl: string, name: string): string {
  // A fresh error with no cause each time: the parser's own error carries the whole
  // address, password included.
  const invalid = () => new Error("TEST_DATABASE_URL is not a valid connection address");
  let url: URL;
  try {
    url = new URL(serverUrl);
  } catch {
    throw invalid();
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw invalid();
  }
  for (const setting of url.searchParams.keys()) {
    if (!SAFE_ADDRESS_SETTINGS.has(setting)) {
      throw new Error(
        "TEST_DATABASE_URL has a setting after the ? that could send the migrations to another database or user. Remove it",
      );
    }
  }
  url.pathname = `/${name}`;
  // An address with no // after the scheme keeps its old path without complaint, and
  // the driver would then read the database from it.
  if (url.pathname !== `/${name}`) {
    throw invalid();
  }
  return url.href;
}

async function freshServerDatabase(serverUrl: string): Promise<TestDatabase> {
  const name = `ambaron_test_${randomUUID().replaceAll("-", "")}`;
  const url = testDatabaseUrl(serverUrl, name);
  // One connection, because a session lock belongs to the connection that took it.
  const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
  let database: Database | undefined;
  let created = false;
  try {
    await admin.unsafe(`create database ${name}`);
    created = true;
    database = createDatabase({ url });
    // Roles belong to the whole server, and test files run side by side. Two migrations
    // that create and grant ambaron_app at the same moment can fail, so they take turns.
    await admin`select pg_advisory_lock(${MIGRATE_LOCK})`;
    try {
      await database.migrate();
    } finally {
      await admin`select pg_advisory_unlock(${MIGRATE_LOCK})`;
    }
  } catch (error) {
    // Setup failed part-way, and the caller gets nothing to close. So close the new
    // database's connections here and remove it, as far as that can be done.
    await database?.close().catch(() => {});
    if (created) {
      await admin.unsafe(`drop database if exists ${name} with (force)`).catch(() => {});
    }
    throw error;
  } finally {
    await admin.end({ timeout: 5 });
  }
  const ready = database;
  return {
    db: ready.db,
    url,
    migrate: () => ready.migrate(),
    async close() {
      await ready.close();
      // Best effort: a database left behind does no harm to the next run.
      const cleaner = postgres(serverUrl, { max: 1, onnotice: () => {} });
      try {
        await cleaner.unsafe(`drop database if exists ${name} with (force)`);
      } catch {
        // left in place
      } finally {
        await cleaner.end({ timeout: 5 });
      }
    },
  };
}

let phoneCounter = 0;
/** A phone number no other test uses, so tests in one file do not touch each other's customer. */
export function newPhone(): string {
  phoneCounter += 1;
  return `+1555${String(1_000_000 + phoneCounter)}`;
}

export interface Harness {
  ambaron: Ambaron;
  clock: ManualClock;
  model: ScriptedModel;
  messaging: FakeMessaging;
  /**
   * Delivers a text from a customer, as the texting provider would. With `health` (which needs
   * `chatId`), the delivery also carries the chat's health, recorded after the text was handed
   * to the router, as the provider's webhook route records it (recordChatHealth).
   */
  text(
    from: string,
    body: string,
    options?: {
      externalId?: string;
      channel?: "imessage" | "sms";
      chatId?: string;
      health?: ChatHealth;
      /** Marks the text as recovered late by the provider, sent at `sentAt` when given. */
      late?: { sentAt?: Date };
      /**
       * When the provider says a live text was sent: the clock's time unless given, and none at
       * all when null, as a delivery whose `sent_at` cannot be read.
       */
      sentAt?: Date | null;
    },
  ): Promise<IngestResult>;
  /** The scope of the customer who owns this phone number. */
  scopeFor(phone: string): Promise<Scope>;
  /** The approval link in the most recent text that has one. */
  lastApprovalToken(): string;
  /** The stored state of an event. */
  eventStatus(eventId: string): Promise<string | undefined>;
}

let textCounter = 0;

export function harness(
  database: Database,
  options: {
    script?: Script;
    queueMode?: "immediate" | "manual";
    /** Settings on top of the harness's own. The same as `settings`, and applied after it. */
    env?: Record<string, string>;
    /** Settings on top of the harness's own, such as different models for talking and acting. */
    settings?: Record<string, string>;
    /** Turns on the rule that a number must have signed up. Off unless a test asks. */
    signUpRequired?: boolean;
    /** Says a contact card is set up for the line. Off unless a test asks. */
    contactCard?: boolean;
    /**
     * Sends the fixed line when a run the buyer's text started told them nothing. Off unless a test
     * asks: the scripted model often says nothing on purpose, and a real one does not.
     */
    nothingSaidLine?: boolean;
    /**
     * Answers the buyer's first text with code's fixed welcome, as the app always does. Off
     * unless a test asks: the scripted model in most tests answers a first text itself.
     */
    welcome?: boolean;
    /** Gates for the buyer's texts, in place of the ones the app wires. For tests of that seam. */
    gates?: readonly MessageGate[];
    /** Whether the Buying Pass allows dealer outreach, in place of the app's answer, which is no. */
    dealerOutreach?: DealerOutreach;
    /** A stand-in Google for "Continue with Google" (test/account-google.test.ts): no network. */
    googleFetch?: typeof fetch;
    /**
     * The random numbers that spread a failed event's next try. Left out, always 0.5, which
     * spreads nothing: the second try comes exactly RETRY_SECOND_TRY_SECONDS after a failed
     * first, and the provider's Retry-After gets a tenth on top.
     */
    retrySpread?: () => number;
    /**
     * Whether a customer may text Ambaron (src/account/members-gate.ts). Left out, everyone may, so
     * the many tests of a buyer's conversation run as they did before texting was for members.
     * "wired" leaves the app's own answer from the plans (src/billing/standing.ts, textingIn).
     */
    mayTextFor?: ((customerId: string) => Promise<boolean>) | "wired";
  } = {},
): Harness {
  const clock = new ManualClock();
  const model = new ScriptedModel(options.script ?? []);
  const config = loadConfig({
    AMBARON_ENV: "test",
    PUBLIC_BASE_URL: "https://ambaron.test",
    // Nearly every test makes its customer by texting. The rule that turns away a number
    // that has not signed up is switched on by the tests that are about it.
    SIGNUP_REQUIRED: options.signUpRequired ? "on" : "off",
    CONTACT_CARD: options.contactCard ? "on" : "off",
    // One model for talking and acting, so a run never moves between models. The scripts
    // in these tests are one model's answers in order, and the rules they test are checked
    // by code whichever model proposed. The move itself is tested in test/runner.test.ts.
    MODEL_TALK: "gpt-6.1-sol",
    // The payment tool is the one tool that acts, and many rules are tested on it. A test
    // about the setting itself turns it off.
    PAY_ON_BEHALF: "stand-in",
    // The Buying Pass is sold through the stand-in payment provider. A test about the setting
    // itself turns it off.
    PASS_SALES: "on",
    ...options.settings,
    ...options.env,
  } as NodeJS.ProcessEnv);
  const ambaron = createAmbaron(config, {
    database,
    model,
    clock,
    vault: Vault.ephemeral(),
    inlineQueueMode: options.queueMode ?? "immediate",
    nothingSaidLine: options.nothingSaidLine === true,
    welcome: options.welcome === true,
    ...(options.gates ? { gates: options.gates } : {}),
    ...(options.dealerOutreach ? { dealerOutreach: options.dealerOutreach } : {}),
    ...(options.googleFetch ? { googleFetch: options.googleFetch } : {}),
    retrySpread: options.retrySpread ?? (() => 0.5),
    ...(options.mayTextFor === "wired"
      ? {}
      : { mayTextFor: options.mayTextFor ?? (async () => true) }),
  });
  if (!ambaron.fakes) {
    throw new Error("the test harness expects the stand-in providers");
  }
  const { messaging } = ambaron.fakes;
  return {
    ambaron,
    clock,
    model,
    messaging,
    async text(from, body, textOptions = {}) {
      textCounter += 1;
      if (textOptions.health && !textOptions.chatId) {
        throw new Error("a text that carries the chat's health needs the chat's id");
      }
      // The provider sees the text before we do: it may lift, or set, its own opt-out block.
      messaging.heard(from, body);
      const result = await ambaron.router.ingestExternal({
        type: "message.received",
        source: "test",
        externalId: textOptions.externalId ?? `text-${textCounter}`,
        channel: textOptions.channel ?? "imessage",
        from,
        body,
        ...(textOptions.chatId ? { chatId: textOptions.chatId } : {}),
        ...(textOptions.late
          ? {
              late: true,
              ...(textOptions.late.sentAt ? { sentAt: textOptions.late.sentAt.toISOString() } : {}),
            }
          : textOptions.sentAt === null
            ? {}
            : { sentAt: (textOptions.sentAt ?? clock.now()).toISOString() }),
      });
      if (textOptions.health && textOptions.chatId) {
        await ambaron.recordChatHealth({ chatId: textOptions.chatId, ...textOptions.health });
      }
      return result;
    },
    async scopeFor(phone) {
      const [identity] = await systemRun(ambaron.db, (tx) =>
        tx
          .select({ customerId: customerIdentities.customerId })
          .from(customerIdentities)
          .where(eq(customerIdentities.value, phone))
          .limit(1),
      );
      if (!identity) {
        throw new Error(`no customer has the phone number ${phone}`);
      }
      return customerScope(ambaron.db, identity.customerId);
    },
    lastApprovalToken() {
      for (const body of [...messaging.bodies()].reverse()) {
        const match = /\/a\/([A-Za-z0-9_-]+)/.exec(body);
        if (match?.[1]) {
          return match[1];
        }
      }
      throw new Error("no text with an approval link was sent");
    },
    async eventStatus(eventId) {
      const [row] = await systemRun(ambaron.db, (tx) =>
        tx.select({ status: events.status }).from(events).where(eq(events.id, eventId)),
      );
      return row?.status;
    },
  };
}

/**
 * What the database itself said when it refused something. Drizzle wraps the database's
 * error in its own, so the real reason is one or more causes down.
 */
export async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    const said: string[] = [];
    for (let at: unknown = error; at instanceof Error; at = at.cause) {
      said.push(at.message);
    }
    return said.join(" <- ");
  }
  return "nothing was refused";
}

/**
 * A grant, for tests that record an approved payment directly. Policy never allows a
 * payment without the buyer's tap, so such a test stands in for the tap with this one.
 */
export function paymentGrant(): Grant {
  return allowMessageToCustomer(
    "a payment a test records as approved, in place of the buyer's tap",
  );
}

/** The arguments of a propose_payment call, as the real model sends them. */
export function paymentArgs(
  payee = "Halo Nails",
  amountCents = 4500,
  reason = "a gel manicure",
): string {
  return JSON.stringify({ amount_cents: amountCents, payee, reason });
}

/** A script for a model that sends one reply per run and then stops, as a real model would. */
export function replyOnce(text: string): Script {
  return (request) =>
    lastSaid(request)?.role === "tool"
      ? { toolCalls: [] }
      : {
          toolCalls: [
            {
              id: `reply_${request.messages.length}`,
              name: "reply_to_customer",
              arguments: JSON.stringify({ text, finished: true }),
            },
          ],
        };
}

/**
 * A message of a request with the line code puts in front of the buyer's words taken off, so a
 * test can say what the buyer said. The line itself is tested in test/context-layout.test.ts.
 */
export function asSaid<M extends { role: string }>(message: M | undefined): M | undefined {
  return message && message.role === "user" && "content" in message
    ? { ...message, content: withoutSentLine(String(message.content)) }
    : message;
}

/** The parsed outputs of the tool calls the model has been shown so far, oldest first. */
export function toolOutputs(request: ModelRequest): Record<string, unknown>[] {
  return request.messages.flatMap((message) =>
    message.role === "tool" ? [JSON.parse(message.content) as Record<string, unknown>] : [],
  );
}

/** Everything the model was shown across a whole test, as one string, for "never saw X" checks. */
export function everythingTheModelSaw(model: ScriptedModel): string {
  return JSON.stringify(model.requests);
}

/** What a run was told it knows: the JSON that follows "What you know, as JSON:" in the note code wrote for it. */
export function whatTheModelKnows(request: ModelRequest): Record<string, unknown> {
  const marker = "What you know, as JSON:";
  const note = stateNoteOf(request);
  const at = note.indexOf(marker);
  if (at < 0) {
    throw new Error("the request holds no note with the JSON of what the model knows");
  }
  return JSON.parse(note.slice(at + marker.length)) as Record<string, unknown>;
}

/** The text that started this run: the buyer's message, or the note about a report or a timer. */
export function startedBy(request: ModelRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i];
    if (message?.role === "user") {
      return withoutSentLine(message.content);
    }
  }
  return "";
}

/** What a scripted model does on one turn of a run. Nothing returned ends the run. */
export type Turn = (
  request: ModelRequest,
  /** The outputs of the tools this run has used so far, oldest first. */
  outputs: Record<string, unknown>[],
) => ModelResponse["toolCalls"] | undefined;

/**
 * A script that picks what to do from the text that started the run. A run started by a
 * text that is not listed does nothing, as a model with nothing to do would.
 */
export function byBuyerText(turns: Record<string, Turn>, otherwise?: Turn): Script {
  return (request) => {
    const turn = turns[startedBy(request)] ?? otherwise;
    return { toolCalls: turn?.(request, toolOutputs(request)) ?? [] };
  };
}

/** Sets facts on the buyer's card, as update_card would, keeping what is there. */
export async function setCard(scope: Scope, facts: Record<string, string>): Promise<void> {
  await scope.run(async (tx) => {
    const [card] = await tx
      .select()
      .from(customerCards)
      .where(eq(customerCards.customerId, scope.customerId))
      .limit(1);
    const data = { ...(card?.data ?? {}), ...facts };
    if (card) {
      await tx
        .update(customerCards)
        .set({ data })
        .where(eq(customerCards.customerId, scope.customerId));
    } else {
      await tx.insert(customerCards).values({ customerId: scope.customerId, data });
    }
  });
}
