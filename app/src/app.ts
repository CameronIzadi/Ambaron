import type { Handler, Hono } from "hono";
import { Account } from "./account/service.js";
import { welcomeGate } from "./account/welcome.js";
import { Outbox } from "./actions/outbox.js";
import type { MessageGate } from "./agent/gates.js";
import type { ModelClient } from "./agent/model.js";
import { DemoModel } from "./agent/models/demo.js";
import { OpenAIModel } from "./agent/models/openai.js";
import { Runner } from "./agent/runner.js";
import { optOutGate } from "./alerts/opt-out.js";
import { Alerts } from "./alerts/runner.js";
import type { AlertRunner } from "./alerts/types.js";
import { Approvals } from "./approvals/service.js";
import { allowanceGate, registerPlanCommands, WholeMessageCommands } from "./billing/allowance.js";
import { Passes } from "./billing/pass-service.js";
import { FakePayments, type PaymentsAdapter } from "./billing/payments.js";
import { Billing, type ReconcilePass } from "./billing/service.js";
import { StripePayments } from "./billing/stripe.js";
import type { ProviderChange } from "./billing/types.js";
import { FakeMessaging } from "./channels/fake.js";
import { LinqMessaging } from "./channels/linq.js";
import type { Adapters } from "./channels/types.js";
import { type Config, listingsFrom, paymentsFrom, recallsFrom, SettingsError } from "./config.js";
import { type Clock, systemClock } from "./core/clock.js";
import { createDatabase, type Database, type Db } from "./db/client.js";
import { FakeDealerEmail } from "./dealers/fake.js";
import { Router } from "./events/router.js";
import type { InboundEvent } from "./events/types.js";
import { createHttpApp } from "./http/app.js";
import { ListingCalls } from "./listings/calls.js";
import { ListingDesk } from "./listings/desk.js";
import { FakeListings } from "./listings/fake.js";
import { ListingSweep } from "./listings/sweep.js";
import type { ListingProvider } from "./listings/types.js";
import { VisorListings } from "./listings/visor.js";
import { RecallDesk } from "./recalls/desk.js";
import { FakeRecalls } from "./recalls/fake.js";
import { NhtsaRecalls } from "./recalls/nhtsa.js";
import type { RecallProvider } from "./recalls/types.js";
import { type CheckPass, type PaceClock, RequestPace, SearchCheck } from "./searches/check.js";
import { registerSearchCommands } from "./searches/commands.js";
import { Vault } from "./secrets/vault.js";
import { TimerHandlers } from "./timers/handlers.js";
import { timerSettingsFrom } from "./timers/settings.js";
import { TimerSweep } from "./timers/sweep.js";
import { createWorkflows } from "./workflows/inngest.js";
import { type EventQueue, InlineQueue } from "./workflows/queue.js";

/** Parts a test or a script may swap in. Anything left out gets its default. */
export interface Overrides {
  database?: Database;
  model?: ModelClient;
  adapters?: Adapters;
  /** The listings provider, in place of the one LISTINGS names. `fakeListings` is then undefined. */
  listingProvider?: ListingProvider;
  /** Where the listings desk's line about the spending cap goes. For tests. */
  listingsLog?: (line: string) => void;
  /** The recalls provider, in place of the one RECALLS names. `fakeRecalls` is then undefined. */
  recallProvider?: RecallProvider;
  /** Where the recalls desk's line about its daily cap goes. For tests. */
  recallsLog?: (line: string) => void;
  clock?: Clock;
  /**
   * The time the scheduled check paces its provider requests by, in place of the real one.
   * For the demo, whose clock the script moves: the real pace waits on a timer that does not
   * keep a short script's process alive, so the script would end mid-check.
   */
  checkPace?: PaceClock;
  vault?: Vault;
  /** "manual" holds events until the test calls queue.drain(). */
  inlineQueueMode?: "immediate" | "manual";
  /**
   * False leaves out the fixed line a run sends when the buyer's text got no answer. Only for
   * tests whose scripted model says nothing on purpose. Nothing else may pass it.
   */
  nothingSaidLine?: boolean;
  /**
   * False leaves out the welcome gate, which answers the buyer's first text with code's fixed
   * welcome. Only for tests whose scripted model answers a first text itself. Nothing else may
   * pass it.
   */
  welcome?: boolean;
  /** What the Linq adapter and the OpenAI client send their requests with. Tests pass their own, so nothing reaches the network. */
  fetch?: typeof fetch;
  /**
   * The gates a buyer's text passes before any model is asked, in place of the ones wired
   * here. Only for tests of the runner's seam. Nothing else may pass it.
   */
  gates?: readonly MessageGate[];
}

export interface Ambaron {
  config: Config;
  db: Db;
  http: Hono;
  router: Router;
  runner: Runner;
  outbox: Outbox;
  approvals: Approvals;
  /** Sign-ups, sign-in links and sessions for the website. Never reachable from a run. */
  account: Account;
  vault: Vault;
  /** What a search.found event does (docs/alerts.md). */
  alerts: AlertRunner;
  /** What a billing.changed event does, and the maker of the buyer's plan links. */
  billing: Billing;
  /** What a pass.changed event does, and the maker of the Buying Pass's checkouts (docs/pass.md). */
  passes: Passes;
  /**
   * The whole messages code acts on by itself past the allowance's grace. A later slice
   * registers its own words here (docs/billing.md, rule 4).
   */
  commands: WholeMessageCommands;
  /** The stand-in payment provider, when PAYMENTS is the stand-in. Never in production. */
  fakePayments: FakePayments | undefined;
  /**
   * The one caller of the listings provider (docs/listings.md). Not connected when LISTINGS
   * works out as off. The searches slice hands it to the tools and the check.
   */
  listings: ListingDesk;
  /** The stand-in listings provider, when it is the one in use. Never in production. */
  fakeListings: FakeListings | undefined;
  /** The listings pass of housekeeping, by itself. For tests. */
  listingSweep: ListingSweep;
  /**
   * The one caller of the recalls provider (docs/recalls.md). Not connected when RECALLS works
   * out as off. Handed to the search tools and the scheduled check, which look up a Plus
   * buyer's cars through it.
   */
  recalls: RecallDesk;
  /** The stand-in recalls provider, when it is the one in use. Never in production. */
  fakeRecalls: FakeRecalls | undefined;
  /** The in-process queue, when one is in use. */
  inlineQueue: InlineQueue | undefined;
  /** The stand-in providers, when no real ones are connected. */
  fakes: { messaging: FakeMessaging } | undefined;
  /** The dealer channel's stand-in, when DEALER_EMAIL is "stand-in". Never in production. */
  fakeDealerEmail: FakeDealerEmail | undefined;
  /**
   * Recovers what a crash left half done: actions stuck mid-send, actions approved but
   * never sent, and events that never finished. Safe to run at any time, and often.
   * It runs the timer pass first: the timers that are owed are written and the due ones
   * are handed to the router.
   */
  housekeeping(): Promise<{
    timers: { planned: number; raised: number };
    /** The scheduled check of buyers' searches (docs/searches.md). */
    checks: CheckPass;
    /** The pass that asks the payment provider again for a buyer's plan (docs/billing.md). */
    plans: ReconcilePass;
    /** The same for the Buying Pass's checkouts (docs/pass.md). */
    passes: ReconcilePass;
    stuck: number;
    released: number;
    requeued: number;
  }>;
  /** The timer pass of housekeeping, by itself. For tests. */
  timerSweep: TimerSweep;
  /** The check of buyers' searches, by itself. For tests. */
  searchCheck: SearchCheck;
  migrate(): Promise<void>;
  close(): Promise<void>;
}

/** Puts the pieces together. This is the only place that knows about all of them. */
export function createAmbaron(config: Config, overrides: Overrides = {}): Ambaron {
  const clock = overrides.clock ?? systemClock;
  const database =
    overrides.database ??
    createDatabase({ url: config.DATABASE_URL, pgliteDataDir: config.PGLITE_DATA_DIR });
  const db = database.db;

  const vault =
    overrides.vault ??
    (config.AMBARON_VAULT_KEY ? Vault.fromBase64(config.AMBARON_VAULT_KEY) : Vault.ephemeral());

  // loadConfig lets the three Linq settings through only together.
  const linq =
    !overrides.adapters &&
    config.LINQ_API_KEY &&
    config.LINQ_WEBHOOK_SECRET &&
    config.LINQ_FROM_NUMBER
      ? {
          apiKey: config.LINQ_API_KEY,
          webhookSecret: config.LINQ_WEBHOOK_SECRET,
          fromNumber: config.LINQ_FROM_NUMBER,
        }
      : undefined;

  // The texting stand-in reports success and sends nothing, so production must never
  // fall back to it.
  if (!overrides.adapters && !linq && config.AMBARON_ENV === "production") {
    throw new SettingsError("production needs a real texting provider, and none is connected");
  }
  // With Linq connected the texting stand-in is still made, so that `fakes` keeps one
  // shape. Nothing sends through it then.
  const fakes = overrides.adapters ? undefined : { messaging: new FakeMessaging() };
  // The dealer channel (src/dealers/types.ts) is off unless DEALER_EMAIL names a provider.
  // loadConfig refuses the stand-in in production, and so does this: a dealer must never be
  // told an email went out when none did. Adapters a test passes are taken as they are.
  const fakeDealerEmail =
    !overrides.adapters && config.DEALER_EMAIL === "stand-in" ? new FakeDealerEmail() : undefined;
  if (fakeDealerEmail && config.AMBARON_ENV === "production") {
    throw new SettingsError("production needs DEALER_EMAIL to be off or a real provider");
  }
  const texting: Adapters =
    overrides.adapters ??
    (linq
      ? {
          messaging: new LinqMessaging({
            apiKey: linq.apiKey,
            fromNumber: linq.fromNumber,
            baseUrl: config.LINQ_BASE_URL,
            ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
          }),
        }
      : (fakes as Adapters));
  const adapters: Adapters = fakeDealerEmail
    ? { ...texting, dealerEmail: fakeDealerEmail }
    : texting;

  const model: ModelClient =
    overrides.model ??
    (config.OPENAI_API_KEY
      ? new OpenAIModel({
          apiKey: config.OPENAI_API_KEY,
          baseUrl: config.OPENAI_BASE_URL,
          maxOutputTokens: config.MODEL_MAX_OUTPUT_TOKENS,
          ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
        })
      : new DemoModel());

  // Car listings: Visor when it is configured, the stand-in's made-up cars outside production,
  // and nothing at all in production unless Visor is. loadConfig refuses LISTINGS=stand-in in
  // production; this refuses it again here, since the stand-in's cars must never reach a
  // real buyer.
  const listingsSource = listingsFrom(config);
  if (
    !overrides.listingProvider &&
    listingsSource === "stand-in" &&
    config.AMBARON_ENV === "production"
  ) {
    throw new SettingsError("production needs LISTINGS to be visor or unset");
  }
  if (!overrides.listingProvider && listingsSource === "visor" && !config.VISOR_API_KEY) {
    throw new SettingsError("LISTINGS=visor needs VISOR_API_KEY");
  }
  const fakeListings =
    !overrides.listingProvider && listingsSource === "stand-in"
      ? new FakeListings({ clock })
      : undefined;
  const listingProvider: ListingProvider | undefined =
    overrides.listingProvider ??
    (listingsSource === "visor" && config.VISOR_API_KEY
      ? new VisorListings({
          apiKey: config.VISOR_API_KEY,
          baseUrl: config.VISOR_BASE_URL,
          ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
        })
      : fakeListings);
  const listings = new ListingDesk({
    provider: listingProvider,
    ledger: new ListingCalls(db),
    clock,
    dailyBudgetCents: config.LISTINGS_DAILY_BUDGET_CENTS,
    photosMinForReal: config.PHOTOS_MIN_FOR_REAL,
    ...(overrides.listingsLog ? { log: overrides.listingsLog } : {}),
  });
  const listingSweep = new ListingSweep({ db, clock });

  // Safety recalls, in the manner of listings: NHTSA when RECALLS says so, the stand-in's
  // made-up answers outside production, and nothing in production unless NHTSA is named.
  // loadConfig refuses RECALLS=stand-in in production, and this refuses it again here.
  const recallsSource = recallsFrom(config);
  if (
    !overrides.recallProvider &&
    recallsSource === "stand-in" &&
    config.AMBARON_ENV === "production"
  ) {
    throw new SettingsError("production needs RECALLS to be nhtsa or unset");
  }
  const fakeRecalls =
    !overrides.recallProvider && recallsSource === "stand-in" ? new FakeRecalls() : undefined;
  const recallProvider: RecallProvider | undefined =
    overrides.recallProvider ??
    (recallsSource === "nhtsa"
      ? new NhtsaRecalls({
          baseUrl: config.NHTSA_BASE_URL,
          ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
        })
      : fakeRecalls);
  const recalls = new RecallDesk({
    provider: recallProvider,
    clock,
    dailyMax: config.RECALLS_DAILY_MAX,
    ...(overrides.recallsLog ? { log: overrides.recallsLog } : {}),
  });

  const timerSettings = timerSettingsFrom(config);
  const outbox = new Outbox({
    db,
    adapters,
    vault,
    clock,
    contactCard: config.CONTACT_CARD === "on",
    // An unasked text is checked against quiet hours again when it is sent.
    quietHours: timerSettings,
    photosMinForReal: config.PHOTOS_MIN_FOR_REAL,
    // A Plus buyer's cards end their facts with the line of red flags.
    planSettings: config,
    flags: config,
  });
  const approvals = new Approvals({
    db,
    clock,
    vault,
    baseUrl: config.PUBLIC_BASE_URL,
    ttlMinutes: config.APPROVAL_TTL_MINUTES,
  });
  const account = new Account({ db, clock, vault, outbox, baseUrl: config.PUBLIC_BASE_URL });
  // What a search.found event does: code checks the event and the limits, and the alerts
  // model may send one alert or nothing.
  const alerts: AlertRunner = new Alerts({
    outbox,
    clock,
    limits: {
      ...timerSettings,
      PRICE_DROP_MIN_DOLLARS: config.PRICE_DROP_MIN_DOLLARS,
      PRICE_DROP_MIN_PERCENT: config.PRICE_DROP_MIN_PERCENT,
    },
    // A Plus buyer's alert run is shown each car's red flags, so that it can weigh them.
    planSettings: config,
    flags: config,
  });

  // How Ambaron is paid for Plus. Not PAY_ON_BEHALF, which is the agent paying for the buyer.
  const paymentsMode = paymentsFrom(config);
  const fakePayments = paymentsMode === "stand-in" ? new FakePayments() : undefined;
  let payments: PaymentsAdapter | undefined = fakePayments;
  if (paymentsMode === "stripe") {
    // loadConfig lets PAYMENTS=stripe through only with all three Stripe settings.
    if (!config.STRIPE_SECRET_KEY || !config.STRIPE_PRICE_PLUS || !config.STRIPE_WEBHOOK_SECRET) {
      throw new SettingsError("PAYMENTS=stripe needs all of the STRIPE_ settings");
    }
    payments = new StripePayments({
      secretKey: config.STRIPE_SECRET_KEY,
      pricePlus: config.STRIPE_PRICE_PLUS,
      pricePass: config.STRIPE_PRICE_PASS,
      returnUrl: config.PUBLIC_BASE_URL,
      ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    });
  }
  // A made-up checkout would take a buyer's word for a payment that never happened.
  if (fakePayments && config.AMBARON_ENV === "production") {
    throw new SettingsError("production needs PAYMENTS to be stripe or unset");
  }
  const billing = new Billing({ db, outbox, vault, clock, payments, settings: config });
  const passes = new Passes({ db, outbox, vault, clock, payments, billing, settings: config });
  const commands = new WholeMessageCommands();
  registerPlanCommands(commands, { outbox, plans: billing, config });
  // "pause", "resume" and "end my search" past the allowance (docs/billing.md, rule 4).
  registerSearchCommands(commands, { outbox, clock, config });
  // In this order: a buyer must always be able to stop, so the opt-out words are read before
  // the allowance can hold a text back (docs/billing.md, rule 4).
  const gateDeps = { outbox, clock, config };
  // The welcome comes after the opt-out words, so "stop" as a first text is not welcomed, and
  // before the allowance, so the first text is welcomed whatever the month's count says.
  const gates: readonly MessageGate[] = overrides.gates ?? [
    optOutGate({ ...gateDeps, db }),
    ...(overrides.welcome === false ? [] : [welcomeGate(gateDeps)]),
    allowanceGate({ ...gateDeps, plans: billing, commands }),
  ];
  const runner = new Runner({
    db,
    model,
    models: {
      talk: config.MODEL_TALK,
      act: config.MODEL_ACT,
      outside: config.MODEL_OUTSIDE,
      alerts: config.MODEL_ALERTS,
      dealer: config.MODEL_DEALER,
    },
    efforts: {
      talk: config.MODEL_TALK_EFFORT,
      act: config.MODEL_ACT_EFFORT,
      outside: config.MODEL_OUTSIDE_EFFORT,
      alerts: config.MODEL_ALERTS_EFFORT,
      dealer: config.MODEL_DEALER_EFFORT,
    },
    outbox,
    approvals,
    payOnBehalf: config.PAY_ON_BEHALF === "stand-in",
    listings,
    recalls,
    planSettings: config,
    similarCallsAtSave: config.SIMILAR_CALLS_AT_SAVE,
    recallLookupsAtSave: config.RECALL_LOOKUPS_AT_SAVE,
    flags: config,
    timers: new TimerHandlers({ outbox, clock, settings: timerSettings }),
    alerts,
    billing,
    plans: billing,
    passes,
    gates,
    clock,
    ...(overrides.nothingSaidLine === false ? { nothingSaidLine: false } : {}),
  });

  // The router is built after the queue, and housekeeping needs the router, hence the late binding.
  let router: Router | undefined;
  const ingest = (event: InboundEvent) => {
    if (!router) {
      throw new Error("the router is not built yet");
    }
    return router.ingest(event);
  };
  const timerSweep = new TimerSweep({
    db,
    clock,
    settings: timerSettings,
    ingest,
    idle: { askDays: config.IDLE_ASK_DAYS, pauseDays: config.IDLE_PAUSE_DAYS },
  });
  const searchCheck = new SearchCheck({
    db,
    clock,
    listings,
    recalls,
    settings: config,
    ingest,
    ...(overrides.checkPace ? { pace: new RequestPace(overrides.checkPace) } : {}),
  });
  const housekeeping = async () => {
    const done = {
      // First, so that a text a timer wrote down in this pass is seen by the sweeps below.
      timers: await timerSweep.run(),
      // Beside the timer pass: a check of a search is code alone, and may raise an event.
      checks: await searchCheck.run(),
      stuck: await outbox.sweepStuck(),
      released: await outbox.sweepApproved(),
      requeued: router ? await router.requeueStale() : 0,
    };
    // Old sign-ups, links and ended sessions are removed. Nothing waits on this.
    await account.sweep();
    // So is what was kept about numbers that were turned away a month ago.
    await router?.sweepTurnedAway();
    // And the stored cars whose time is up (docs/listings.md, rule 4).
    await listingSweep.run();
    // Last: the asks of the payment provider that are owed (docs/billing.md, rule 12). Each may
    // wait on the provider for its ten seconds, so nothing above waits on them. A text it
    // writes and cannot send now is sent by the outbox's sweep of the next pass.
    // The Buying Pass's checkouts are asked about in the same step and by the same rules.
    return {
      ...done,
      plans: await reconcileAsks("plans", () => billing.reconcile()),
      passes: await reconcileAsks("passes", () => passes.reconcile()),
    };
  };
  // A failure of the pass is logged and leaves the rest of housekeeping done. Each ask it
  // started is already put off, so the next housekeeping runs it again.
  const reconcileAsks = async (
    what: "plans" | "passes",
    run: () => Promise<ReconcilePass>,
  ): Promise<ReconcilePass> => {
    try {
      return await run();
    } catch (error) {
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      console.error(
        `${what === "plans" ? "billing: the pass that asks the payment provider again" : "pass: the pass that asks the payment provider again about Buying Passes"} failed, and the next housekeeping runs it again (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
      );
      return { asked: 0, applied: 0, postponed: 0 };
    }
  };

  let queue: EventQueue;
  let inlineQueue: InlineQueue | undefined;
  let inngestHandler: Handler | undefined;

  if (config.QUEUE === "inngest") {
    const workflows = createWorkflows(
      {
        processWaiting: (customerId) => runner.processWaiting(customerId),
        housekeeping,
      },
      {
        // Only production talks to Inngest's cloud, and there every request is signed.
        isDev: config.AMBARON_ENV !== "production",
        eventKey: config.INNGEST_EVENT_KEY,
        signingKey: config.INNGEST_SIGNING_KEY,
      },
    );
    queue = workflows.queue;
    inngestHandler = workflows.handler;
  } else {
    inlineQueue = new InlineQueue(overrides.inlineQueueMode ?? "immediate");
    inlineQueue.setHandler((job) => runner.processWaiting(job.customerId));
    queue = inlineQueue;
  }

  router = new Router({
    db,
    queue,
    clock,
    messaging: adapters.messaging,
    signUpRequired: config.SIGNUP_REQUIRED === "on",
  });

  const http = createHttpApp({
    router,
    approvals,
    // With a real texting provider there is no way to pose as a customer: a posed first
    // text would make Ambaron send a real text to a stranger's number.
    dev:
      config.AMBARON_ENV !== "production" && fakes
        ? { messaging: linq ? undefined : fakes.messaging }
        : undefined,
    // Reading every customer's conversations is for the developer's own machine. The
    // server listens on localhost in development and nowhere else is this registered.
    devViewer: config.AMBARON_ENV === "development" ? { db } : undefined,
    linq: linq ? { webhookSecret: linq.webhookSecret, ourNumber: linq.fromNumber } : undefined,
    // The stand-in signs its deliveries with a secret of its own, so a test goes through the
    // same checks as a delivery from Stripe.
    // Its events carry the ids of the adapter in use, so the stand-in's say "stand-in".
    stripe: (() => {
      const webhookSecret =
        paymentsMode === "stripe" ? config.STRIPE_WEBHOOK_SECRET : fakePayments?.webhookSecret;
      return webhookSecret && payments
        ? {
            webhookSecret,
            provider: payments.name,
            buyerFor: (change: ProviderChange) => billing.buyerFor(change),
            passFor: (prompt: { eventId: string; sessionId: string }) => passes.passFor(prompt),
          }
        : undefined;
    })(),
    account: {
      account,
      baseUrl: config.PUBLIC_BASE_URL,
      // The number the buyer texts is shown only when a real line is connected.
      lineNumber: linq?.fromNumber,
      clientAddressHeader: config.CLIENT_ADDRESS_HEADER,
    },
    onDeliveryFailed: (providerRef) => outbox.markUndelivered("linq", providerRef),
    now: () => clock.now(),
    inngestHandler,
  });

  return {
    config,
    db,
    http,
    router,
    runner,
    outbox,
    approvals,
    account,
    vault,
    alerts,
    billing,
    passes,
    commands,
    fakePayments,
    listings,
    fakeListings,
    listingSweep,
    recalls,
    fakeRecalls,
    inlineQueue,
    fakes,
    fakeDealerEmail,
    housekeeping,
    timerSweep,
    searchCheck,
    migrate: () => database.migrate(),
    close: () => database.close(),
  };
}
