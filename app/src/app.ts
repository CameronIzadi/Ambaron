import type { Hono } from "hono";
import { hasPhone } from "./account/account-customer.js";
import { FakeBuyerMail } from "./account/buyer-mail-fake.js";
import { SesBuyerMail } from "./account/buyer-mail-ses.js";
import { registerDeleteCommands } from "./account/delete-command.js";
import { emailDoor } from "./account/email-door.js";
import type { EmailDoor } from "./account/email-types.js";
import { GoogleFlow, googleDoor } from "./account/google.js";
import { googleConnectGate } from "./account/google-connect.js";
import type { GoogleDoor } from "./account/google-types.js";
import { helpGate } from "./account/help.js";
import { membersGate } from "./account/members-gate.js";
import { Account, hasMailAddress, mailAddressOf } from "./account/service.js";
import { welcomeGate } from "./account/welcome.js";
import { Outbox } from "./actions/outbox.js";
import type { MessageGate } from "./agent/gates.js";
import type { ModelClient } from "./agent/model.js";
import { DemoModel } from "./agent/models/demo.js";
import { OpenAIModel } from "./agent/models/openai.js";
import { RETRY_COOLDOWN_SECONDS, RETRY_TOO_SOON, Runner } from "./agent/runner.js";
import { TraceSweep } from "./agent/trace-sweep.js";
import { type ChannelOf, channelDecider } from "./alerts/channel.js";
import { MailHousekeeping } from "./alerts/mail-housekeeping.js";
import { readCarToken, readResumeToken, readStopToken } from "./alerts/mail-links.js";
import { MAIL_PAGE_WORDS } from "./alerts/mail-pages.js";
import { carTarget, markMailActive, stopAllMail, stopSearchMail } from "./alerts/mail-store.js";
import { optOutGate } from "./alerts/opt-out.js";
import { Alerts } from "./alerts/runner.js";
import { type ChatHealthRecorded, recordChatHealth, unaskedTextsSwitch } from "./alerts/store.js";
import type { AlertRunner } from "./alerts/types.js";
import { Approvals } from "./approvals/service.js";
import {
  allowanceGate,
  planCommandsGate,
  registerPlanCommands,
  WholeMessageCommands,
} from "./billing/allowance.js";
import { usePassCredits } from "./billing/pass-credit.js";
import { heldNoticesGate, passEndGate } from "./billing/pass-end-gate.js";
import { passOutreach } from "./billing/pass-outreach.js";
import { finishReleases, PassPlans, planMayBeReleased, releasePlan } from "./billing/pass-plan.js";
import { PassReach } from "./billing/pass-reach.js";
import { PassRefunder } from "./billing/pass-refunds.js";
import { PassSending } from "./billing/pass-send.js";
import { Passes } from "./billing/pass-service.js";
import { useClosingNotes } from "./billing/pass-store.js";
import { passTimerHandlers } from "./billing/pass-timers.js";
import { sweepPassWaitlist } from "./billing/pass-waitlist.js";
import { FakePayments, type PaymentsAdapter } from "./billing/payments.js";
import { planPricesFrom } from "./billing/prices.js";
import { Billing, type ReconcilePass } from "./billing/service.js";
import { carsMaxFor as carsMaxOfPlan, textingIn } from "./billing/standing.js";
import type { PassPrompt } from "./billing/stripe.js";
import { StripePayments } from "./billing/stripe.js";
import type { PlanLinks, ProviderChange } from "./billing/types.js";
import { FakeMessaging } from "./channels/fake.js";
import { type LinqHealthReading, LinqMessaging } from "./channels/linq.js";
import type { Adapters, PictureSource } from "./channels/types.js";
import { codeExaminer } from "./check/examine.js";
import { LinkReader } from "./check/intake.js";
// Step 4: owner agent.
import { CHECK_PATH } from "./check/pages.js";
import type { DocumentReader } from "./check/reader.js";
import { OpenAIDocumentReader } from "./check/reader-openai.js";
import { CheckService } from "./check/service.js";
import { standInReader } from "./check/stand-in.js";
import { sweepChecks } from "./check/store.js";
import { findingWords } from "./check/wording.js";
import {
  type Config,
  googleSignInOn,
  listingsFrom,
  NO_TEXTING_PROVIDER,
  paymentsFrom,
  recallsFrom,
  SettingsError,
  vinDecoderFrom,
} from "./config.js";
import { type Clock, systemClock } from "./core/clock.js";
import { tellProgress } from "./core/progress.js";
import { createDatabase, type Database, type Db, type Tx } from "./db/client.js";
import { customerScope } from "./db/scope.js";
import { DealerRuns } from "./dealers/dealer-runs.js";
import { deskUrl } from "./dealers/desk-link.js";
import { DeskStore } from "./dealers/desk-store.js";
import {
  acceptDealerInvite,
  applyDeliveryReport,
  applyOptOutReply,
  applyPendingReports,
  applyStopLink,
  confirmDealerAddress,
  readDealerConfirmation,
  readDealerInvite,
  sendDealerConfirmations,
} from "./dealers/directory.js";
import { FakeDealerEmail, STAND_IN_DOMAIN, STAND_IN_SES } from "./dealers/fake.js";
import { FakeSiteReader } from "./dealers/fake-site.js";
import { DnsMailServers, type MailServers, StandInMailServers } from "./dealers/mail-servers.js";
import { DealerNewsDesk, newsWaitsOnPacing } from "./dealers/news.js";
import { closingNoteRecorder } from "./dealers/outgoing.js";
import type { DealerOutreach } from "./dealers/outreach.js";
import { OwnSiteReader } from "./dealers/own-site.js";
import { QuoteStore } from "./dealers/quote-store.js";
import { replyAskGate } from "./dealers/reply-ask-gate.js";
import { ReplyAsks } from "./dealers/reply-asks.js";
import { S3MailStore, SesDealerEmail } from "./dealers/ses.js";
import type { SesInboundOptions } from "./dealers/ses-inbound.js";
import { agentNameFault, type DealerSiteReader } from "./dealers/site.js";
import type { SiteFetch, SiteLookup } from "./dealers/site-net.js";
import { SnsVerifier } from "./dealers/sns.js";
import { dealerOfStopToken, dealerStopUrl } from "./dealers/stop-link.js";
import { type DeletionPass, Deletions } from "./deletion/deletions.js";
import { PASS_REFUSAL_TEXT } from "./deletion/wording.js";
import { Router } from "./events/router.js";
import type { InboundEvent } from "./events/types.js";
import { createHttpApp } from "./http/app.js";
import type { CheckHttpDeps } from "./http/check.js";
import { databaseHealth } from "./http/health.js";
import { ListingCalls } from "./listings/calls.js";
import { ListingDesk } from "./listings/desk.js";
import { FakeListings } from "./listings/fake.js";
import { DealerPhotoSource } from "./listings/photo-fetch.js";
import { ListingSweep } from "./listings/sweep.js";
import type { ListingProvider } from "./listings/types.js";
import { VisorListings } from "./listings/visor.js";
import { FakeOwnerMail } from "./owner/fake-mail.js";
import type { OwnerMail } from "./owner/mail.js";
import { sendOwnerFaults } from "./owner/send.js";
import { SesOwnerMail } from "./owner/ses-mail.js";
import { tellOwnerNow } from "./owner/tell.js";
// Step 4: owner agent: the vehicles a plan covers, and the savings a booking counts.
import { isCarCovered } from "./owner-agent/coverage.js";
import { recordSavingOnBooking } from "./owner-agent/savings.js";
import { accountCoverage } from "./owner-agent/web.js";
// Step 4: owner alerts: recalls, renewals and prices of the vehicles owners saved.
import { readVehicleStopToken } from "./owner-alerts/mail.js";
import { OwnerAlerts, stopVehicleMail } from "./owner-alerts/owner.js";
import { accountVehicleAlerts } from "./owner-alerts/web.js";
// End of step 4: owner alerts.
import { ReachAsks } from "./reaching/asks.js";
import type { DealerTextDoor } from "./reaching/door.js";
import { StandInDealerTexts } from "./reaching/fake.js";
import { DealerCalls, dealerCallStands } from "./reaching/first-call.js";
import { FirstTexts } from "./reaching/first-text.js";
import type { DealerTextProvider } from "./reaching/provider.js";
import { reachAskGate } from "./reaching/reach-ask-gate.js";
import { TelnyxDealerTexts } from "./reaching/telnyx.js";
import { TelnyxDeliveries } from "./reaching/telnyx-inbound.js";
import { DealerTextDesk } from "./reaching/texts.js";
import { RecallDesk } from "./recalls/desk.js";
import { FakeRecalls } from "./recalls/fake.js";
import { NhtsaRecalls } from "./recalls/nhtsa.js";
import type { RecallProvider } from "./recalls/types.js";
// Step 4: the repair job (docs/repair-job.md).
import { RepairJobRefunder } from "./repair-jobs/refunds.js";
import { RepairJobs } from "./repair-jobs/service.js";
import {
  REPAIR_JOB_ORIGIN,
  repairJobShopHook,
  ShopsRepairJobWork,
} from "./repair-jobs/shops-work.js";
import { JOB_WORDS } from "./repair-jobs/wording.js";
import { type RepairJobWork, StandInRepairJobWork } from "./repair-jobs/work.js";
import { type CheckPass, type PaceClock, RequestPace, SearchCheck } from "./searches/check.js";
import { registerSearchCommands } from "./searches/commands.js";
import { WebSearches } from "./searches/web.js";
import { Vault } from "./secrets/vault.js";
import { shopCallGate } from "./shops/call-gate.js";
import {
  FakeShopCaller,
  NoShopCaller,
  type ShopCaller,
  type ShopCallResults,
} from "./shops/caller.js";
import { renderShopCard } from "./shops/card-render.js";
import { ShopCallResultsService } from "./shops/results.js";
import { FakeShopSearcher } from "./shops/searcher-fake.js";
import { OpenAIShopSearcher } from "./shops/searcher-openai.js";
import { type ShopCallHook, ShopService, type ShopServiceDeps } from "./shops/service.js";
import { OwnShopSiteReader, type ShopSiteReader } from "./shops/site-check.js";
import { shopNameOf } from "./shops/store.js";
import type { ShopSearcher } from "./shops/types.js";
import { strictTransportHeader } from "./site/policy.js";
import { TimerHandlers } from "./timers/handlers.js";
import { pacingSettingsFrom } from "./timers/pacing.js";
import { timerSettingsFrom } from "./timers/settings.js";
import { TimerSweep } from "./timers/sweep.js";
import { Cars, type CarsMaxFor, customerCars } from "./vehicles/cars.js";
import { VinDesk } from "./vehicles/desk.js";
import { FakeVinDecoder } from "./vehicles/fake.js";
import { NhtsaVpic } from "./vehicles/nhtsa.js";
import type { VinDecoder } from "./vehicles/types.js";
import { VoiceEngine } from "./voice/engine.js";
import type { CallPlacer, LineLookup } from "./voice/provider.js";
import { RetellCalls } from "./voice/retell.js";
import { RetellReports } from "./voice/retell-inbound.js";
import { shopResultsDelivery, VoiceShopCaller } from "./voice/shop-caller.js";
import { SimulatedCalls } from "./voice/simulated.js";
import { StandInLineLookup } from "./voice/stand-in-lookup.js";
import { TelnyxLineLookup } from "./voice/telnyx-lookup.js";
import { type PoolStopped, WorkerPool } from "./workflows/pool.js";
import { type EventQueue, InlineQueue } from "./workflows/queue.js";
import { Ticker } from "./workflows/ticker.js";

/** Parts a test or a script may swap in. Anything left out gets its default. */
export interface Overrides {
  // Step 4: shops (docs/shops.md). Tests pass their own search, site reader, caller, hooks for
  // other parts' calls and coverage seam; left out, the settings choose.
  shopSearcher?: ShopSearcher;
  shopSiteReader?: ShopSiteReader;
  shopCaller?: ShopCaller;
  shopHooks?: Record<string, ShopCallHook>;
  coveredCar?: (tx: Tx, customerId: string, carId: string) => Promise<boolean>;
  database?: Database;
  model?: ModelClient;
  adapters?: Adapters;
  /** The listings provider, in place of the one LISTINGS names. `fakeListings` is then undefined. */
  listingProvider?: ListingProvider;
  /** Where the listings desk's line about the spending cap goes. For tests. */
  listingsLog?: (line: string) => void;
  /** The reader of dealers' sites, in place of the one DEALER_SITE_READER names. For tests. */
  siteReader?: DealerSiteReader;
  /** The MX lookup of a published address's domain, in place of the one the reader implies. For tests. */
  mailServers?: MailServers;
  /** The reach's deadline timer (docs/pass.md, "The reach shown before paying"). For tests. */
  reachAfter?: (ms: number, cancel: AbortSignal) => Promise<void>;
  /** The recalls provider, in place of the one RECALLS names. `fakeRecalls` is then undefined. */
  recallProvider?: RecallProvider;
  /** Where the recalls desk's line about its daily cap goes. For tests. */
  recallsLog?: (line: string) => void;
  /** The VIN decoder, in place of the one VIN_DECODER names. `fakeVins` is then undefined. */
  vinDecoder?: VinDecoder;
  /** Where the VIN desk's line about its daily cap goes. For tests. */
  vinsLog?: (line: string) => void;
  /** How many cars a customer may keep, in place of the plan's. For tests. */
  carsMaxFor?: CarsMaxFor;
  /**
   * Whether the owner plan is on sale, for the Cars view's line at the limit, in place of
   * OWNER_SALES with payments. For tests.
   */
  ownerSales?: () => boolean;
  /**
   * Whether a customer may text Ambaron (docs/account.md, "Who may text"), in place of the answer
   * wired here. For tests, the eval and the demo, whose buyers text without a pass.
   */
  mayTextFor?: (customerId: string) => Promise<boolean>;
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
   * Where the Linq adapter reads a photo with PHOTO_DELIVERY=upload. Tests pass one built on their
   * own lookup and transport, so no photo host is asked.
   */
  photoSource?: PictureSource;
  /**
   * The lookup and the transport of the one PUT of a picture's bytes to Linq's presigned address.
   * Tests pass their own, so no upload host is asked.
   */
  uploadTransport?: { lookup: SiteLookup; fetch: SiteFetch };
  /**
   * The gates a buyer's text passes before any model is asked, in place of the ones wired
   * here. Only for tests of the runner's seam. Nothing else may pass it.
   */
  gates?: readonly MessageGate[];
  /**
   * For the server only: events are run by a worker pool that answers the
   * router at once and polls the database (src/workflows/pool.ts), in place of the inline
   * queue, and start() and stop() run the poll and housekeeping on a schedule. Tests, the demo
   * and the eval leave it out and keep the inline queue. A test may pass the timings.
   */
  background?: boolean | BackgroundTimings;
  /**
   * Whether the Buying Pass allows dealer outreach for a buyer now, in place of the answer wired
   * here, which is the pass's own (src/billing/pass-outreach.ts). For tests.
   */
  dealerOutreach?: DealerOutreach;
  /**
   * The random numbers that spread a failed event's next try (nextTryAt in
   * src/agent/runner.ts), from 0 up to 1, in place of Math.random. For tests, which fix it.
   */
  retrySpread?: () => number;
  /**
   * A made-up publishable key, so the stand-in's account page offers its card page. For the
   * script that takes pictures of the pages and for tests; nothing else may pass it, and it is
   * ignored with Stripe, whose key is STRIPE_PUBLISHABLE_KEY.
   */
  standInPublishableKey?: string;
  /**
   * What "Continue with Google" sends its requests to Google with (src/account/google.ts). Tests
   * pass their own, a stand-in Google, so nothing reaches the network; unset in production.
   */
  googleFetch?: typeof fetch;
  /**
   * The number the pages show a visitor to text, where no texting provider is connected. For a
   * local walk of the website (scripts/site-walk.ts), so that "One step left" is drawn as a
   * visitor sees it. A connected line's own number comes first, and src/server.ts passes none.
   */
  lineNumber?: string;
  /**
   * Step 4: the shops side of a repair job (src/repair-jobs/work.ts), in place of the stand-in.
   * Without it, REPAIR_JOB=on uses the shops service (src/repair-jobs/shops-work.ts).
   */
  repairJobWork?: RepairJobWork;
}

/** How often the background work runs. Left out, the pool's POLL_EVERY_MS and HOUSEKEEPING_EVERY_MS. */
export interface BackgroundTimings {
  pollEveryMs?: number;
  housekeepingEveryMs?: number;
  /** Where the pool's and housekeeping's fixed failure lines go. */
  log?: (line: string) => void;
  /** The clock the health check reads their silence on, in place of performance.now. */
  now?: () => number;
}

/** How often the server runs housekeeping. */
export const HOUSEKEEPING_EVERY_MS = 60_000;

/** What a stop found when its grace ran out, or when the last work ended. */
export interface StopReport {
  /** Jobs still running at the deadline. */
  stillRunning: number;
  /** Events let go, for another server to take at once. */
  released: number;
  /**
   * Events this process still held and did not let go, because a text of the buyer's was
   * being sent or the row could not be reached. Each waits for its claim to go stale.
   */
  kept: number;
  /** True when a housekeeping pass was still running at the deadline and was cut off. */
  housekeepingCutOff: boolean;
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
  /**
   * "Continue with Google": the flow and the account's side of it, as the routes reach them
   * (src/account/google-types.ts). Off, with no button and routes that answer 404, unless both
   * GOOGLE_ settings are given.
   */
  google: GoogleDoor;
  /**
   * Signing in by email: a code mailed to an address, as the routes reach it
   * (src/account/email-types.ts). Off, with no email way drawn and routes that answer 404, unless
   * BUYER_MAIL is set.
   */
  email: EmailDoor;
  /**
   * A buyer's deletion (docs/deletion.md): the one function behind "Delete my data", for the page
   * that takes the customer id from the signed-in session. Never reachable from a run.
   */
  deletions: Deletions;
  vault: Vault;
  /** What a search.found event does (docs/alerts.md). */
  alerts: AlertRunner;
  /** What a billing.changed event does, and the maker of the buyer's plan links. */
  billing: Billing;
  /**
   * What the plan tools and the allowance gate are handed: billing's checkout and its ask of
   * the provider, and the account service's sign-in link to the account page (docs/billing.md,
   * rule 11).
   */
  plans: PlanLinks;
  /** What a pass.changed event does, and the maker of the Buying Pass's checkouts (docs/pass.md). */
  passes: Passes;
  /**
   * Whether the Buying Pass allows dealer outreach for a buyer now: the one seam the dealer
   * channel asks, wired to the pass (src/billing/pass-outreach.ts). Hand it to whatever records
   * an email to a dealer.
   */
  dealerOutreach: DealerOutreach;
  /**
   * The three functions the going-live stream's invite and confirmation pages call, bound to this
   * app's database and settings (src/dealers/directory.ts): call these, not the bare ones, so the
   * page's door refuses an address on our own mail domain.
   */
  dealerInvitePage: {
    readDealerInvite: (token: string) => ReturnType<typeof readDealerInvite>;
    acceptDealerInvite: (
      input: Parameters<typeof acceptDealerInvite>[1],
    ) => ReturnType<typeof acceptDealerInvite>;
    readDealerConfirmation: (token: string) => ReturnType<typeof readDealerConfirmation>;
    confirmDealerAddress: (token: string) => ReturnType<typeof confirmDealerAddress>;
    /**
     * The press of a dealership's stop link (docs/dealers.md, "The stop link"): "stopped" when the
     * token's mac checks and names a dealer on the list, whose no is then recorded for every buyer;
     * else "invalid", with nothing recorded.
     */
    stopDealer: (token: string) => Promise<"stopped" | "invalid">;
  };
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
  /** The trace's pass of housekeeping, by itself: steps past TRACE_KEPT_DAYS. For tests. */
  traceSweep: TraceSweep;
  /**
   * The one caller of the recalls provider (docs/recalls.md). Not connected when RECALLS works
   * out as off. Handed to the search tools and the scheduled check, which look up a paying
   * buyer's cars through it.
   */
  recalls: RecallDesk;
  /** The stand-in recalls provider, when it is the one in use. Never in production. */
  fakeRecalls: FakeRecalls | undefined;
  /**
   * The one caller of the VIN decoder (docs/vehicles.md). Not connected when VIN_DECODER works out
   * as off. Handed to the household's cars, on the website and in a payer's text.
   */
  vins: VinDesk;
  /** The stand-in VIN decoder, when it is the one in use. Never in production. */
  fakeVins: FakeVinDecoder | undefined;
  /** The cars a household keeps (docs/vehicles.md): the page's and a payer's tools' one way in. */
  cars: Cars;
  /**
   * Step 4: repair shops and calls to them (docs/shops.md), when SHOPS is not off: the service the
   * tools, the gate and the repair job reach, and the ShopCallResults step 3's caller reports to.
   */
  shops: ShopService | undefined;
  shopResults: ShopCallResults | undefined;
  /** The in-process queue, when one is in use. */
  inlineQueue: InlineQueue | undefined;
  /** The server's worker pool, when it is built with `background`. */
  pool: WorkerPool | undefined;
  /** The stand-in providers, when no real ones are connected. */
  fakes: { messaging: FakeMessaging } | undefined;
  /** The dealer channel's stand-in, when DEALER_EMAIL is "stand-in". Never in production. */
  fakeDealerEmail: FakeDealerEmail | undefined;
  /** The stand-in for texts to dealers, when DEALER_TEXT is "stand-in". Never in production. */
  fakeDealerTexts: StandInDealerTexts | undefined;
  /** The voice engine (docs/voice.md): every call, and the shop-call port's engine. */
  voiceEngine: VoiceEngine;
  /** The simulated calls and line lookup, when VOICE and LINE_LOOKUP are "stand-in". Never in production. */
  fakeCalls: SimulatedCalls | undefined;
  fakeLineLookup: StandInLineLookup | undefined;
  /** The owner's alerts' stand-in, when OWNER_ALERTS is "stand-in". Never in production. */
  fakeOwnerMail: FakeOwnerMail | undefined;
  /** Sign-in mail's stand-in, when BUYER_MAIL is "stand-in". Never in production. */
  fakeBuyerMail: FakeBuyerMail | undefined;
  /** Which way a buyer's alerts go (src/alerts/channel.ts), as the check and the alert run ask it. */
  channelOf: ChannelOf;
  /**
   * The reader of a dealer's own site, when DEALER_SITE_READER names one (docs/dealers.md,
   * "Reading a dealer's own site"). The reach shown before paying reads dealers' sites with it.
   */
  siteReader: DealerSiteReader | undefined;
  /**
   * Recovers what a crash left half done: actions stuck mid-send, actions approved but
   * never sent, and events that never finished. Safe to run at any time, and often.
   * It runs the timer pass first: the timers that are owed are written and the due ones
   * are handed to the router.
   */
  housekeeping(): Promise<{
    /** How many Buying Passes that had run out were ended (docs/pass.md). */
    passEnds: number;
    /** How many live passes a failure of ours kept from every dealer were refunded. */
    passFailures: number;
    refundDeadlines: number;
    /** How many first emails and follow-ups to dealers were recorded and sent (docs/dealers.md). */
    dealerEmails: number;
    timers: { planned: number; raised: number };
    /** The scheduled check of buyers' searches (docs/searches.md). */
    checks: CheckPass;
    /** The pass that asks the payment provider again for a buyer's plan (docs/billing.md). */
    plans: ReconcilePass;
    /** The same for the Buying Pass's checkouts (docs/pass.md). */
    passes: ReconcilePass;
    /** Buyers' deletions carried on, the owner told of, and removed (docs/deletion.md). */
    deletions: DeletionPass;
    stuck: number;
    /** How many held reports of bounces and complaints were applied (docs/dealers.md). */
    reports: number;
    released: number;
    requeued: number;
  }>;
  /** The timer pass of housekeeping, by itself. For tests. */
  timerSweep: TimerSweep;
  /** The Buying Pass's sending step of housekeeping, by itself. For tests. */
  passSending: PassSending;
  /**
   * What the texting provider's webhook route does with the chat's health a verified delivery
   * carried: recordChatHealth, on this app's database and clock. The test harness records a
   * reading through it, as the route would.
   */
  recordChatHealth: (reading: LinqHealthReading) => Promise<ChatHealthRecorded>;
  /** The check of buyers' searches, by itself. For tests. */
  searchCheck: SearchCheck;
  /**
   * Step 4: the repair job (docs/repair-job.md), undefined while REPAIR_JOB is off. The shops side
   * reports through recordJobOutcome and callsDone.
   */
  repairJobs: RepairJobs | undefined;
  /**
   * Starts the background work, when the app was built with `background`: the pool's poll and
   * housekeeping, a pass of each at once and then on their schedules. A second call does
   * nothing.
   */
  start(): void;
  /**
   * Takes no new work, ends the poll and housekeeping's schedule, and waits up to `graceMs` for
   * running jobs and the housekeeping pass in flight. Then lets go of every event this process
   * still holds, so another server picks it up at once. Does not close the database: the caller
   * does that after. A second call returns the first call's promise.
   */
  stop(graceMs: number): Promise<StopReport>;
  /** True from the first call of stop(). */
  stopping(): boolean;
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
    throw new SettingsError(NO_TEXTING_PROVIDER);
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
            ...(overrides.uploadTransport
              ? {
                  uploadLookup: overrides.uploadTransport.lookup,
                  uploadFetch: overrides.uploadTransport.fetch,
                }
              : {}),
            // PHOTO_DELIVERY=upload: the app reads each photo and hands Linq the bytes.
            ...(config.PHOTO_DELIVERY === "upload"
              ? { pictures: overrides.photoSource ?? new DealerPhotoSource() }
              : {}),
          }),
        }
      : (fakes as Adapters));
  // Which addresses are our threads', asked by the dealer channel's reader before it fetches a
  // mail. The router is built further down; the lookup is only called when a delivery comes in.
  let router: Router | undefined;
  const threadsOf = (addresses: readonly string[]): Promise<ReadonlySet<string>> =>
    router ? router.threadAddresses(addresses) : Promise.resolve(new Set());
  // Amazon SES, when DEALER_EMAIL is ses. loadConfig has let it through only with every SES
  // setting and the domain.
  const ses =
    !overrides.adapters && config.DEALER_EMAIL === "ses"
      ? sesFrom(config, overrides, threadsOf)
      : undefined;
  const dealerAdapter = ses?.adapter ?? fakeDealerEmail;
  // The owner's alerts (docs/owner.md): their own mail adapter, never the dealer channel's.
  const fakeOwnerMail = config.OWNER_ALERTS === "stand-in" ? new FakeOwnerMail() : undefined;
  if (fakeOwnerMail && config.AMBARON_ENV === "production") {
    throw new SettingsError("production needs OWNER_ALERTS to be off or ses");
  }
  const ownerMail: OwnerMail | undefined =
    config.OWNER_ALERTS === "ses" ? ownerSesFrom(config, overrides) : fakeOwnerMail;
  const adapters: Adapters = dealerAdapter ? { ...texting, dealerEmail: dealerAdapter } : texting;
  // How the dealer channel's webhook checks and reads a delivery: SNS's check through the network
  // for SES, and through the stand-in's own fetch, with its own certificate, for the stand-in.
  const dealerInbound = ses
    ? ses.inbound
    : fakeDealerEmail
      ? {
          verifier: new SnsVerifier({
            region: STAND_IN_SES.region,
            topics: [STAND_IN_SES.topicArn],
            // Only here is the stand-in's own certificate taken: SES's verifier refuses it.
            acceptStandIn: true,
            fetch: fakeDealerEmail.fetch,
            now: () => clock.now(),
          }),
          inbound: {
            domain: config.DEALER_EMAIL_DOMAIN ?? STAND_IN_DOMAIN,
            bucket: STAND_IN_SES.bucket,
            inboundTopic: STAND_IN_SES.topicArn,
            eventsTopic: STAND_IN_SES.topicArn,
            store: fakeDealerEmail.store,
            source: fakeDealerEmail.name,
            threads: threadsOf,
          },
        }
      : undefined;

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
    // The owner is told once a day, across processes by the fault's key (docs/owner.md).
    onBudgetReached: (day) => tellOwnerNow(db, { fault: "listings_budget_reached", about: day }),
  });
  const listingSweep = new ListingSweep({ db, clock });
  const traceSweep = new TraceSweep({ db, clock, keptDays: config.TRACE_KEPT_DAYS });

  // How Ambaron is paid for a plan and the Buying Pass, and how a pass is refunded. Built before the
  // outbox, which sends a pass's refund through the refunder. Not PAY_ON_BEHALF, which is the
  // agent paying for the buyer.
  const paymentsMode = paymentsFrom(config);
  const fakePayments = paymentsMode === "stand-in" ? new FakePayments() : undefined;
  let payments: PaymentsAdapter | undefined = fakePayments;
  if (paymentsMode === "stripe") {
    // loadConfig lets PAYMENTS=stripe through only with the Stripe settings that go together.
    if (!config.STRIPE_SECRET_KEY || !config.STRIPE_WEBHOOK_SECRET) {
      throw new SettingsError("PAYMENTS=stripe needs all of the STRIPE_ settings");
    }
    payments = new StripePayments({
      secretKey: config.STRIPE_SECRET_KEY,
      // The owner plan's four prices, or none (checkPlanSettings in src/config.ts).
      planPrices: planPricesFrom(config),
      pricePass: config.STRIPE_PRICE_PASS,
      // Step 4: the repair job's one price (docs/repair-job.md).
      priceRepairJob: config.STRIPE_PRICE_REPAIR_JOB,
      returnUrl: config.PUBLIC_BASE_URL,
      ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    });
  }
  // A made-up checkout would take a buyer's word for a payment that never happened.
  if (fakePayments && config.AMBARON_ENV === "production") {
    throw new SettingsError("production needs PAYMENTS to be stripe or unset");
  }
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

  // The VIN decoder (docs/vehicles.md), in the manner of recalls: vPIC when VIN_DECODER says so,
  // the stand-in's made-up answers outside production, and nothing in production unless vPIC is
  // named. loadConfig refuses VIN_DECODER=stand-in in production, and this refuses it again here.
  const vinSource = vinDecoderFrom(config);
  if (!overrides.vinDecoder && vinSource === "stand-in" && config.AMBARON_ENV === "production") {
    throw new SettingsError("production needs VIN_DECODER to be nhtsa or unset");
  }
  const fakeVins =
    !overrides.vinDecoder && vinSource === "stand-in" ? new FakeVinDecoder() : undefined;
  const vinDecoder: VinDecoder | undefined =
    overrides.vinDecoder ??
    (vinSource === "nhtsa"
      ? new NhtsaVpic({
          baseUrl: config.VPIC_BASE_URL,
          ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
        })
      : fakeVins);
  const vins = new VinDesk({
    decoder: vinDecoder,
    clock,
    dailyMax: config.VIN_DECODES_DAILY_MAX,
    ...(overrides.vinsLog ? { log: overrides.vinsLog } : {}),
  });
  // The plan's own limit (`Entitlements.carsMax`: the free plan's, or the cars a paid plan or a
  // live grant covers when that is more), read in the customer's transaction under its lock.
  const carsMaxFor: CarsMaxFor =
    overrides.carsMaxFor ?? ((tx, customerId) => carsMaxOfPlan(tx, customerId, config));
  const cars = new Cars({ vins, carsMaxFor, clock });

  const timerSettings = timerSettingsFrom(config);
  // The ladder of unasked texts while the provider marks a chat as one-sided (docs/alerts.md,
  // rule 13), read by the alert runner and its tool, the check and the timers.
  const pacingSettings = pacingSettingsFrom(config);
  // Whether the Buying Pass allows dealer outreach for a buyer now (src/billing/pass-outreach.ts).
  // A test may pass its own. noOutreach stays the default of anything not wired to the pass.
  const dealerOutreach: DealerOutreach = overrides.dealerOutreach ?? passOutreach(config);
  // Housekeeping's sign that its pass has moved on, for the health check (Ticker.beat). Its
  // ticker is built below; until then, and with no ticker at all, a sign does nothing. It is
  // given after each step of a pass and after each item of a step that waits on a provider once
  // an item, and it never throws into the work.
  const beat = () => tellProgress(() => housekeepingTicker?.beat());
  // Mail to a buyer, only with BUYER_MAIL set: sign-in codes (the email door, below) and emails to
  // customers (the outbox), through one sender of its own, never the dealer channel's or the
  // owner's (docs/account.md, "Signing in by email"; docs/alerts.md, "Alerts by email").
  const fakeBuyerMail = config.BUYER_MAIL === "stand-in" ? new FakeBuyerMail() : undefined;
  if (fakeBuyerMail && config.AMBARON_ENV === "production") {
    throw new SettingsError("production needs BUYER_MAIL to be ses");
  }
  const buyerMail = config.BUYER_MAIL === "ses" ? buyerSesFrom(config, overrides) : fakeBuyerMail;
  // Texts to dealers (docs/reaching.md): off unless DEALER_TEXT names a provider. The desk is made
  // after the outbox, which sends through it, hence the door that forwards to it.
  const fakeDealerTexts =
    !overrides.adapters && config.DEALER_TEXT === "stand-in" ? new StandInDealerTexts() : undefined;
  const dealerTextProvider: DealerTextProvider | undefined =
    config.DEALER_TEXT === "telnyx" &&
    config.TELNYX_API_KEY !== undefined &&
    config.TELNYX_MESSAGING_PROFILE_ID !== undefined
      ? new TelnyxDealerTexts({
          apiKey: config.TELNYX_API_KEY,
          messagingProfileId: config.TELNYX_MESSAGING_PROFILE_ID,
        })
      : fakeDealerTexts;
  let dealerTextDesk: DealerTextDesk | undefined;
  const dealerTextDoor: DealerTextDoor | undefined = dealerTextProvider && {
    hold: (tx, input) => (dealerTextDesk as DealerTextDesk).hold(tx, input),
    send: (text) => (dealerTextDesk as DealerTextDesk).send(text),
  };
  const outbox = new Outbox({
    onProgress: beat,
    db,
    adapters,
    vault,
    clock,
    contactCard: config.CONTACT_CARD === "on",
    // An unasked text is checked against quiet hours again when it is sent.
    quietHours: timerSettings,
    // News from a dealer's run is held at its claim once the day of its send has had its cap.
    passNewsPerDay: config.PASS_NEWS_PER_DAY,
    photosMinForReal: config.PHOTOS_MIN_FOR_REAL,
    // A paying buyer's cards end their facts with the line of red flags.
    planSettings: config,
    flags: config,
    // The dealer channel asks the Buying Pass this when an email to a dealer is claimed for
    // sending: yes only while the buyer's pass is live, read on the database's clock.
    dealerOutreach,
    // A text to a dealer is asked again and sent only through this door (docs/reaching.md).
    dealerTexts: dealerTextDoor,
    // A Buying Pass's refund is sent by reading the pass's own payment (docs/pass.md).
    refunds: new PassRefunder({
      db,
      clock,
      payments,
      marginMinutes: config.PASS_REFUND_REPLAY_MARGIN_MINUTES,
    }),
    // Step 4: a repair job's refund, read from the job's own payment (docs/repair-job.md).
    repairJobRefunds: new RepairJobRefunder({ db, clock, payments }),
    // Waits on counsel: off unless set, and nothing turns it on (docs/pass.md, rule 14).
    moneyNoticesAfterStop: config.PASS_NOTICES_AFTER_STOP === "on",
    // Pacing holds a notice about money as it holds dealers' news: the one function decides both.
    passTextsWaitOnPacing: (tx, input) => newsWaitsOnPacing(tx, input, pacingSettings),
    // The dealer list (docs/dealers.md): the day's cap asked again at the claim, and a bounce or
    // a complaint that came before an email's row applied once the row is stored.
    dealerEmailsPerDay: config.DEALER_EMAILS_PER_THREAD_PER_DAY,
    // The dealership's stop link, put into every email of code's at send time (docs/dealers.md,
    // "The stop link").
    dealerStopLink: (dealerId) => dealerStopUrl(config.PUBLIC_BASE_URL, vault, dealerId),
    // The thread's Desk link (docs/desk.md), put in at send time in place of its marker. Wired
    // whatever DESK_LINK says, since an email approved with the marker is sent byte for byte.
    dealerDeskLink: (threadId) => deskUrl(config.PUBLIC_BASE_URL, vault, threadId),
    // A closing note to a dealer goes only within these hours of its pass's end.
    closingNoteHours: config.PASS_CLOSING_NOTE_HOURS,
    onDealerEmailSent: (storedRef) => {
      const at = storedRef.indexOf(":");
      return applyPendingReports(db, {
        provider: storedRef.slice(0, at),
        providerRef: storedRef.slice(at + 1),
      });
    },
    shippingFromMiles: config.SHIPPING_FROM_MILES,
    // Step 4: shops. A text of repair shops draws each shop's card at send time from the stored
    // rows (docs/shops.md, "The cards"); with SHOPS off no such text is ever recorded.
    ...(config.SHOPS !== "off" ? { shopCardPicture: renderShopCard } : {}),
    // Email to customers, through the buyer mail sender (docs/alerts.md, "Alerts by email").
    customerMail: buyerMail && {
      mail: buyerMail,
      baseUrl: config.PUBLIC_BASE_URL,
      postalAddress: config.ALERT_MAIL_POSTAL_ADDRESS,
      dailyMax: config.ALERT_MAIL_DAILY_MAX,
      addressOf: mailAddressOf,
    },
    // The buyer's tap on the plan of first emails releases the plan, and sends nothing
    // (docs/pass.md, "The plan and the one approval").
    releasePlan: (actionId) => releasePlan(db, actionId),
    // The chat's health a send's answer carried, recorded against the thread the text was for
    // (docs/alerts.md, "Pacing").
    onChatHealth: ({ customerId, conversationId, health }) =>
      recordChatHealth(db, {
        where: { customerId, conversationId },
        status: health.status,
        updatedAt: health.updatedAt,
        now: clock.now(),
      }),
  });
  // The same for a verified webhook, which names the chat by the provider's id alone.
  const chatHealthFromWebhook = (reading: LinqHealthReading) =>
    recordChatHealth(db, {
      where: { chatId: reading.chatId },
      status: reading.status,
      updatedAt: reading.updatedAt,
      now: clock.now(),
    });
  // The voice engine (docs/voice.md): every call to a shop or a dealer. With VOICE or LINE_LOOKUP
  // off it records each call as refused "not_configured" and places none.
  const fakeCalls =
    !overrides.adapters && config.VOICE === "stand-in"
      ? new SimulatedCalls({ now: () => clock.now() })
      : undefined;
  const callPlacer: CallPlacer | undefined =
    config.VOICE === "retell" &&
    config.RETELL_API_KEY !== undefined &&
    config.RETELL_AGENT_ID !== undefined &&
    config.RETELL_FROM_NUMBER !== undefined
      ? new RetellCalls({
          apiKey: config.RETELL_API_KEY,
          agentId: config.RETELL_AGENT_ID,
          fromNumber: config.RETELL_FROM_NUMBER,
        })
      : fakeCalls;
  const fakeLineLookup =
    !overrides.adapters && config.LINE_LOOKUP === "stand-in" ? new StandInLineLookup() : undefined;
  const lineLookup: LineLookup | undefined =
    config.LINE_LOOKUP === "telnyx" && config.TELNYX_API_KEY !== undefined
      ? new TelnyxLineLookup({ apiKey: config.TELNYX_API_KEY })
      : fakeLineLookup;
  let dealerCalls: DealerCalls | undefined;
  const voiceEngine = new VoiceEngine({
    db,
    clock,
    placer: callPlacer,
    lookup: lineLookup,
    settings: {
      callVoip: config.VOICE_CALL_VOIP === "on",
      perBusinessPerDay: config.VOICE_CALLS_PER_BUSINESS_PER_DAY,
      unreachedPerBusinessPerDay: config.VOICE_UNREACHED_PER_BUSINESS_PER_DAY,
      perCustomerPerDay: config.VOICE_CALLS_PER_CUSTOMER_PER_DAY,
      dailySpendCents: config.VOICE_DAILY_SPEND_CENTS,
      maxCallSeconds: config.VOICE_MAX_CALL_SECONDS,
      startHour: config.VOICE_CALL_START_HOUR,
      endHour: config.VOICE_CALL_END_HOUR,
      lineFreshHours: config.VOICE_LINE_LOOKUP_FRESH_HOURS,
      centsPerMinuteCeiling: config.VOICE_CENTS_PER_MINUTE_CEILING,
    },
    // A pass's call is asked again at the buyer's YES and at its claim (docs/voice.md).
    dealerCallStands: dealerCallStands(dealerOutreach),
    // A dealer's call goes to the buyer as news. A shop's goes to step 4's results through the
    // shop-call port (src/voice/shop-caller.ts), once the shops service below is built.
    deliver: async (call, outcome) => {
      if (call.partyKind === "dealer") {
        await dealerCalls?.deliver(call, outcome);
      } else if (shopResults) {
        await shopResultsDelivery(shopResults)(call, outcome);
      }
    },
  });
  // The shop-call port's caller: the voice engine, when it can place calls and a business can be
  // given a number to call back on. Otherwise SHOPS_CALLER's stand-in or none, as before.
  const voiceShopCaller =
    voiceEngine.on && config.VOICE_CALLBACK_NUMBER !== undefined
      ? new VoiceShopCaller({
          engine: voiceEngine,
          shopNameOf: (shopId) => shopNameOf(db, shopId),
          callbackNumber: config.VOICE_CALLBACK_NUMBER,
        })
      : undefined;
  // Step 4: shops (docs/shops.md). Built only when SHOPS is on: the search, the site reader, the
  // caller (the voice engine above when it is on; otherwise none, or the stand-in), and the
  // service the tools, the gate and the repair job reach. Members only, by mayTextFor's rule.
  const shops: ShopService | undefined =
    config.SHOPS === "off"
      ? undefined
      : shopServiceFrom(config, overrides, voiceShopCaller, {
          db,
          outbox,
          clock,
          // mayTextFor's own rule, read in the caller's transaction; a test's answer in its place.
          mayUse: overrides.mayTextFor
            ? (_tx, customerId) => overrides.mayTextFor?.(customerId) ?? Promise.resolve(false)
            : (tx, customerId) => textingIn(tx, customerId, config),
          // Step 4: a repair job's calls report to the job (src/repair-jobs/shops-work.ts). The
          // job's service is built further down; the hook reads it when a call reports.
          hooks: {
            ...(config.REPAIR_JOB === "off"
              ? {}
              : {
                  [REPAIR_JOB_ORIGIN]: repairJobShopHook({
                    shops: (): ShopService | undefined => shops,
                    jobs: () => repairJobs,
                  }),
                }),
            ...overrides.shopHooks,
          },
        });
  const shopResults = shops ? new ShopCallResultsService(shops) : undefined;
  const approvals = new Approvals({
    db,
    clock,
    vault,
    baseUrl: config.PUBLIC_BASE_URL,
    ttlMinutes: config.APPROVAL_TTL_MINUTES,
    // A plan of first emails is approved only while it can be released now (docs/pass.md).
    outreachMayRelease: (tx, input) => planMayBeReleased(tx, input, config),
  });
  // With SIGNUP_CAP set, a full email field puts the address on the waitlist (docs/signup-cap.md).
  const account = new Account({
    db,
    clock,
    vault,
    outbox,
    baseUrl: config.PUBLIC_BASE_URL,
    cap: config,
    plans: config,
    googleEnabled: googleSignInOn(config),
  });
  // "Continue with Google", only with both of its settings (docs/account.md, "Signing in with
  // Google"). The flow makes no request until a visitor comes back from Google.
  const google = googleDoor(
    config.GOOGLE_CLIENT_ID !== undefined && config.GOOGLE_CLIENT_SECRET !== undefined
      ? new GoogleFlow({
          clientId: config.GOOGLE_CLIENT_ID,
          clientSecret: config.GOOGLE_CLIENT_SECRET,
          baseUrl: config.PUBLIC_BASE_URL,
          vault,
          clock,
          fetch: overrides.googleFetch,
        })
      : undefined,
    account,
  );
  // Signing in by email, only with BUYER_MAIL set (docs/account.md, "Signing in by email"): its own
  // mail sender, never the dealer channel's or the owner's. Off, the door is off.
  const email = emailDoor({
    account,
    vault,
    clock,
    mail: buyerMail,
    dailyMax: config.BUYER_MAIL_DAILY_MAX,
  });
  // Which way a buyer's alerts go, one answer for the check and the alert run
  // (src/alerts/channel.ts): by text to a phone the plan lets Ambaron text, else by email to an
  // address the web account proved, while email to customers is on.
  const channelOf = channelDecider({
    mayText: (customerId) => mayTextFor(customerId),
    hasPhone: (customerId) => customerScope(db, customerId).run((tx) => hasPhone(tx, customerId)),
    hasAddress: buyerMail ? (customerId) => hasMailAddress(db, customerId) : undefined,
  });
  // What a search.found event does: code checks the event and the limits, and the alerts
  // model may send one alert or nothing.
  const alerts: AlertRunner = new Alerts({
    channelOf,
    outbox,
    clock,
    limits: {
      ...timerSettings,
      PRICE_DROP_MIN_DOLLARS: config.PRICE_DROP_MIN_DOLLARS,
      PRICE_DROP_MIN_PERCENT: config.PRICE_DROP_MIN_PERCENT,
      pacing: pacingSettings,
    },
    lateHours: config.CHECK_LATE_HOURS,
    // A paying buyer's alert run is shown each car's red flags, so that it can weigh them.
    planSettings: config,
    flags: config,
  });

  // Step 4: the repair job, built once billing is (below). Undefined while REPAIR_JOB is off.
  let repairJobs: RepairJobs | undefined;
  const billing = new Billing({
    db,
    outbox,
    vault,
    clock,
    payments,
    settings: config,
    alertsByMail: buyerMail
      ? async (tx, customerId) => (await mailAddressOf(tx, customerId)) !== undefined
      : undefined,
    onProgress: beat,
    // Stripe's own. The stand-in has none unless the picture script or a test gives it one.
    publishableKey:
      paymentsMode === "stripe"
        ? config.STRIPE_PUBLISHABLE_KEY
        : fakePayments
          ? overrides.standInPublishableKey
          : undefined,
  });
  // Billing cannot hold the account service, so the plan tool and the gate get one object that
  // takes the ask of the provider from billing and the sign-in link to the account page, where a
  // plan is bought and managed, from the account service (docs/billing.md, rule 11).
  const plans: PlanLinks = {
    get connected() {
      return billing.connected;
    },
    hasProviderCustomer: (customerId) => billing.hasProviderCustomer(customerId),
    refresh: (customerId) => billing.refresh(customerId),
    accountLink: (input) => account.accountLink(input),
    redeemCredit: (customerId, eventId) => billing.redeemCredit(customerId, eventId),
  };
  const deletions = new Deletions({
    db,
    clock,
    vault,
    outbox,
    payments,
    stuckMinutes: config.DELETION_STUCK_MINUTES,
    onProgress: beat,
  });
  // The reader of dealers' sites: one for the app, which the reach shown before paying reads with.
  const siteReader = overrides.siteReader ?? siteReaderFrom(config);
  // The real lookup goes with the real reader; the stand-in reader's sites are all made up.
  const mailServers =
    overrides.mailServers ??
    (config.DEALER_SITE_READER === "own-site" ? new DnsMailServers() : new StandInMailServers());
  const passReach = new PassReach({
    db,
    desk: listings,
    siteReader,
    mailServers,
    clock,
    settings: config,
    ...(overrides.reachAfter ? { after: overrides.reachAfter } : {}),
  });
  // The plans of first emails to dealers, made and sent for the buyer's one approval after a pass
  // becomes live (docs/pass.md, "The plan and the one approval"): only while the dealer channel is
  // on, since no dealer can be written to while it is off.
  const passPlans =
    config.DEALER_EMAIL === "off"
      ? undefined
      : new PassPlans({
          db,
          outbox,
          approvals,
          clock,
          settings: config,
          timerSettings,
          reach: (input) => passReach.workOut(input),
          pacing: pacingSettings,
          onProgress: beat,
        });
  // The emails to a dealer that wait for the buyer's YES (docs/dealers.md, "Negotiation"): only
  // while the dealer channel is on, since none can be sent while it is off.
  const replyAsks =
    config.DEALER_EMAIL === "off"
      ? undefined
      : new ReplyAsks({
          db,
          outbox,
          clock,
          channelOn: true,
          outreach: dealerOutreach,
          emailsPerDay: config.DEALER_EMAILS_PER_THREAD_PER_DAY,
          approvalHours: config.PASS_REPLY_APPROVAL_HOURS,
        });
  // The buyer's news from dealers (docs/dealers.md, "A dealer's run" and "News of a dealer's text
  // or call"): a dealer's run's, a dealer's text's and a call's, which housekeeping sends when it
  // waited.
  const dealerNews = new DealerNewsDesk({
    db,
    clock,
    outbox,
    timerSettings,
    newsPerDay: config.PASS_NEWS_PER_DAY,
    secondWaveMinQuotes: config.PASS_SECOND_WAVE_MIN_QUOTES,
    pacing: pacingSettings,
    // A drafted reply's question is news, bound to its ask as it is recorded.
    asks: replyAsks,
  });
  // Texts to dealers (docs/reaching.md): the desk that sends and answers them, the buyer's YES to a
  // first text, and the tool that offers one. All absent while DEALER_TEXT is off.
  dealerTextDesk = dealerTextProvider
    ? new DealerTextDesk({
        db,
        clock,
        outbox,
        provider: dealerTextProvider,
        outreach: dealerOutreach,
        settings: {
          textsPerThreadPerDay: config.DEALER_TEXTS_PER_THREAD_PER_DAY,
          deskLink: config.DESK_LINK === "on",
        },
        deskLinkOf: (threadId) => deskUrl(config.PUBLIC_BASE_URL, vault, threadId),
        news: dealerNews,
      })
    : undefined;
  // Telnyx's signed webhooks. The stand-in has none: tests hand the desk events through the router.
  const dealerTextReader =
    dealerTextDesk && config.DEALER_TEXT === "telnyx" && config.TELNYX_PUBLIC_KEY !== undefined
      ? new TelnyxDeliveries(config.TELNYX_PUBLIC_KEY)
      : undefined;
  const reachAsks =
    dealerTextDesk || (voiceEngine.on && config.VOICE_CALLBACK_NUMBER !== undefined)
      ? new ReachAsks({
          db,
          clock,
          outbox,
          texts: dealerTextDesk,
          calls: voiceEngine,
          approvalHours: config.REACH_APPROVAL_HOURS,
        })
      : undefined;
  dealerCalls =
    reachAsks && voiceEngine.on && config.VOICE_CALLBACK_NUMBER !== undefined
      ? new DealerCalls({
          db,
          clock,
          outbox,
          engine: voiceEngine,
          asks: reachAsks,
          outreach: dealerOutreach,
          callbackNumber: config.VOICE_CALLBACK_NUMBER,
          deskLink: config.DESK_LINK === "on",
          news: dealerNews,
        })
      : undefined;
  const firstTexts =
    dealerTextDesk && reachAsks
      ? new FirstTexts({ db, outbox, texts: dealerTextDesk, asks: reachAsks })
      : undefined;
  const passes = new Passes({
    onProgress: beat,
    db,
    outbox,
    vault,
    clock,
    payments,
    billing,
    settings: config,
    reachMin: config.PASS_REACH_MIN,
    // The live text is held by pacing only as newsWaitsOnPacing says.
    pacing: pacingSettings,
    reach: passReach,
    plans: passPlans,
    replyAsks,
  });
  const commands = new WholeMessageCommands();
  registerPlanCommands(commands, { outbox, plans, config });
  // "delete my data": a sign-in link to the account page, where deleting is done (docs/account.md).
  registerDeleteCommands(commands, { outbox, plans });
  // "pause", "resume" and "end my search" past the allowance (docs/billing.md, rule 4).
  registerSearchCommands(commands, { outbox, clock, config });
  // In this order: a buyer must always be able to stop, so the opt-out words are read before
  // the allowance can hold a text back (docs/billing.md, rule 4).
  const gateDeps = { outbox, clock, config };
  const googleGate = googleConnectGate({ ...gateDeps, db });
  // Who may text Ambaron (docs/account.md, "Who may text"): `Entitlements.texting`, so a live
  // Buying Pass, a paid plan or a live grant (a redeemed free quarter), read in the customer's
  // own scope as every other reader of the plan reads it (src/billing/standing.ts).
  const mayTextFor =
    overrides.mayTextFor ??
    ((customerId: string): Promise<boolean> =>
      customerScope(db, customerId).run((tx) => textingIn(tx, customerId, config)));
  // The welcome comes after the opt-out words, so "stop" as a first text is not welcomed, and
  // before the allowance, so the first text is welcomed whatever the month's count says.
  const gates: readonly MessageGate[] = overrides.gates ?? [
    // First of all, on every message but an opt-out word: the buyer is told what about their
    // Buying Pass they were not told while Ambaron was silent or asleep (docs/pass.md, rule 14).
    heldNoticesGate({ ...gateDeps, db, settings: config }),
    optOutGate({ ...gateDeps, db }),
    // The welcome asks the Google gate itself when it handles the sign-up text alone, so the
    // question on the phone follows the welcome and the contact card.
    ...(overrides.welcome === false ? [] : [welcomeGate(gateDeps, googleGate)]),
    helpGate(gateDeps),
    // The question that names a Google account whose code the buyer's text carried, and the YES
    // that ties it (src/account/google-connect.ts). Before the pass's end gate, so that when both
    // questions are open a YES answers the Google one: it is the newer in every real case, since
    // it is asked of the very text the buyer sent from the website's page minutes before.
    googleGate,
    // The buyer's YES or NO to the question before a Buying Pass ends: before the allowance, so a
    // buyer past their month's messages can still end a pass (docs/pass.md).
    passEndGate({
      ...gateDeps,
      db,
      settings: config,
      afterEnd: (customerId) => passes.workOwed(customerId),
    }),
    // The buyer's YES or NO to the question that showed them an email to a dealer word for word:
    // after the pass's end gate, so its question is answered first when it is the text before, and
    // before the allowance, so a buyer past their month's messages can still answer.
    ...(replyAsks ? [replyAskGate({ ...gateDeps, asks: replyAsks })] : []),
    // The buyer's YES or NO to a first text to a dealer, shown word for word (docs/reaching.md):
    // beside the reply asks, since only one question of either kind waits at a time.
    ...(reachAsks ? [reachAskGate({ ...gateDeps, asks: reachAsks, calls: voiceEngine })] : []),
    // Step 4: shops. The owner's YES or NO to the question that names the shops to call: after
    // every other YES-taking gate, so their questions are answered first, and before the members
    // gate, which answers a YES that is not ours (docs/shops.md, "How a YES finds its question").
    ...(shops ? [shopCallGate({ ...gateDeps, shops })] : []),
    // The whole-message plan commands ("manage plan", "cancel my subscription" and the rest):
    // before the members gate, so a buyer whose subscription the provider stopped retrying, who is
    // stored as Free and so no member, can still reach the page that changes the card or cancels.
    planCommandsGate({ commands }),
    // Texting is for members: anyone else gets one fixed line a day and no model, after every
    // question above has had its answer and before the allowance (src/account/members-gate.ts).
    membersGate({ ...gateDeps, mayTextFor }),
    allowanceGate({ ...gateDeps, plans, commands }),
  ];
  // A dealer's run (docs/dealers.md, "A dealer's run"): the owner's gate and class desk. The
  // buyer's news from it (dealerNews) is made above, beside the texts' desk and the calls.
  const dealerRunDesk = new DealerRuns({
    db,
    outreach: dealerOutreach,
    runsPerDay: config.DEALER_RUNS_PER_THREAD_PER_DAY,
  });
  // Every end of a pass records the dealers' closing notes in its own transaction (docs/dealers.md,
  // "The closing note"). Handed to the pass's store here, since it records through the outbox.
  useClosingNotes(closingNoteRecorder({ outbox, channelOn: config.DEALER_EMAIL !== "off" }));
  // The Desk link's store (docs/desk.md): a quote a dealership types, written as an emailed one is.
  const deskStore = new DeskStore({
    db,
    clock,
    vault,
    toleranceCents: config.QUOTE_TAX_TOLERANCE_CENTS,
    outreach: dealerOutreach,
    news: dealerNews,
    submitsPerDay: config.DESK_SUBMITS_PER_THREAD_PER_DAY,
  });
  // The Buying Pass's free quarter (docs/billing.md, "The free quarter with a Buying Pass"): how
  // long it runs, how long it can be redeemed, and when its reminder is due.
  usePassCredits({
    days: config.PASS_CREDIT_DAYS,
    months: config.PASS_CREDIT_MONTHS,
    reminderDays: config.PASS_CREDIT_REMINDER_DAYS,
  });
  // Housekeeping's sending of the passes' first emails and follow-ups, and "no reply".
  const passSending = new PassSending({
    db,
    outbox,
    clock,
    settings: config,
    channelOn: config.DEALER_EMAIL !== "off",
    outreach: dealerOutreach,
    domain: config.DEALER_EMAIL_DOMAIN ?? STAND_IN_DOMAIN,
    news: dealerNews,
    // A plan whose tap was taken and whose release a crash cut short is released first, by the
    // same function the tap's own action calls (docs/pass.md, "The plan and the one approval").
    finishReleases: async () => {
      await finishReleases(db);
    },
    onProgress: beat,
  });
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
    // A dealer's no, read from its reply's first line (docs/dealers.md).
    dealerReply: (input) => applyOptOutReply(db, input),
    dealerRuns: {
      desk: dealerRunDesk,
      news: dealerNews,
      channelOn: config.DEALER_EMAIL !== "off",
      outreach: dealerOutreach,
      emailsPerDay: config.DEALER_EMAILS_PER_THREAD_PER_DAY,
      modelCalls: config.DEALER_MODEL_CALLS,
      asks: replyAsks,
      draftMaxChars: config.DEALER_DRAFT_MAX_CHARS,
    },
    approvals,
    // turn_off_texts's one way to the owner's write of the opt-out: it can only turn unasked
    // texts off, and its confirmation never asks the provider to override a block.
    unaskedTexts: unaskedTextsSwitch(db, outbox),
    payOnBehalf: config.PAY_ON_BEHALF === "stand-in",
    listings,
    recalls,
    // The household's cars: add_car, remove_car and list_cars reach them only through this.
    cars,
    // Step 4: shops. find_shops and ask_to_call_shops reach the shop list only through this.
    shops,
    // Step 4: owner agent. The free check's page, which check_estimate texts while it is on.
    ownerAgent: {
      checkAddress:
        config.CHECK === "off" ? undefined : new URL(CHECK_PATH, config.PUBLIC_BASE_URL).toString(),
    },
    // A dealer's text, stored and answered in code's fixed words, and the first text's tool.
    dealerTexts: dealerTextDesk,
    reaching: { firstTexts, dealerCalls },
    planSettings: config,
    // A dealer's written quotes, stored with code's own check. Only record_quote reaches it, and
    // only a dealer's run is offered that, which nothing starts yet.
    quotes: new QuoteStore({ db, clock, toleranceCents: config.QUOTE_TAX_TOLERANCE_CENTS }),
    similarCallsAtSave: config.SIMILAR_CALLS_AT_SAVE,
    recallLookupsAtSave: config.RECALL_LOOKUPS_AT_SAVE,
    flags: config,
    longDistance: config,
    timers: new TimerHandlers({
      outbox,
      clock,
      settings: timerSettings,
      // The notice before a Buying Pass ends and the text once it has (docs/pass.md).
      pacing: pacingSettings,
      more: passTimerHandlers({
        outbox,
        clock,
        settings: timerSettings,
        pass: config,
        db,
        pacing: pacingSettings,
      }),
    }),
    alerts,
    billing,
    plans,
    passes,
    gates,
    clock,
    // The three tries of a failed event, spaced (rule 7).
    retries: {
      secondTrySeconds: config.RETRY_SECOND_TRY_SECONDS,
      thirdTrySeconds: config.RETRY_THIRD_TRY_SECONDS,
      retryAfterMaxSeconds: config.RETRY_AFTER_MAX_SECONDS,
      random: overrides.retrySpread ?? Math.random,
    },
    ...(overrides.nothingSaidLine === false ? { nothingSaidLine: false } : {}),
  });

  // The router is built after the queue, and housekeeping needs the router, hence the late binding
  // (`router` is declared above, with the dealer channel's lookup of thread addresses).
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
    passTimers: { noticeDays: config.PASS_ENDING_NOTICE_DAYS },
    pacing: pacingSettings,
    channelOf,
  });
  // Housekeeping's emails to customers (docs/alerts.md, "Alerts by email"), only with buyer mail on.
  const mailHousekeeping = buyerMail
    ? new MailHousekeeping({
        db,
        clock,
        outbox,
        channelOf,
        idleDays: config.MAIL_IDLE_PAUSE_DAYS,
        baseUrl: config.PUBLIC_BASE_URL,
      })
    : undefined;
  // Step 4: owner alerts (docs/owner-alerts.md): the recall, renewal and price alerts of the
  // vehicles owners saved, by email on every plan and to a member by text, code alone. A failure
  // is logged in fixed words and leaves the rest of housekeeping to go on: every message is
  // recorded once under its key, and a lookup that failed wrote nothing, so the next pass does
  // what this one could not.
  const ownerAlerts = new OwnerAlerts({
    db,
    clock,
    outbox,
    channelOf,
    recalls,
    listings,
    settings: config,
    timers: timerSettings,
    pacing: pacingSettings,
    onProgress: beat,
  });
  const ownerAlertsStep = async (): Promise<void> => {
    try {
      await ownerAlerts.pass();
    } catch (error) {
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      console.error(
        `vehicle alerts: the pass failed, and the next housekeeping runs it again (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
      );
    }
  };
  // End of step 4: owner alerts.
  // A failure is logged in fixed words and leaves the rest of housekeeping to go on: each email is
  // recorded once under its key, so the next pass does what this one could not.
  const mailStep = async (what: string, run: () => Promise<number>): Promise<number> => {
    try {
      return await run();
    } catch (error) {
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      console.error(
        `mail: ${what} failed, and the next housekeeping runs it again (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
      );
      return 0;
    }
  };
  const searchCheck = new SearchCheck({
    onProgress: beat,
    db,
    clock,
    listings,
    recalls,
    settings: config,
    ingest,
    channelOf,
    ...(overrides.checkPace ? { pace: new RequestPace(overrides.checkPace) } : {}),
  });
  repairJobs = repairJobsFrom({
    config,
    overrides,
    db,
    clock,
    outbox,
    payments,
    billing,
    shops,
    jobs: () => repairJobs,
  });
  const housekeeping = async () => {
    // News from dealers' runs that waited for the morning, the cap or a pass of its own: sent
    // first, oldest first, so the sweeps below see its texts. Never to a buyer who said STOP.
    await dealerNewsPass();
    const done = {
      // Before the timer pass, so the text that tells the buyer their pass has ended is planned
      // in this same housekeeping (docs/pass.md, rule 7).
      passEnds: await passStep("ending the passes that have run out", () =>
        passes.endExpired(),
      ).finally(beat),
      // The plans of first emails owed to live passes, outside the buyers' quiet hours
      // (docs/pass.md, "The plan and the one approval").
      passPlans: await passStep("making the plans of first emails owed to live passes", () =>
        passes.planOwed(),
      ).finally(beat),
      // Passes a failure of ours kept from every dealer are cancelled and refunded (docs/pass.md).
      passFailures: await passStep("refunding the passes a failure of ours kept from dealers", () =>
        passes.refundOurFailures(),
      ).finally(beat),
      // Refunds whose outcome is still not known as the key's day runs out go to the owner,
      // with no provider call (docs/pass.md, rule 12).
      refundDeadlines: await passStep("handing unknown refunds to the owner at the deadline", () =>
        passes.refundDeadlines(),
      ).finally(beat),
      // After the pass's other steps, so a pass that ended above sends nothing, and before the
      // timer pass: the first emails of the plans the buyer approved, the follow-ups and "no
      // reply" (docs/dealers.md, "Sending the first emails").
      dealerEmails: await passStep("sending the passes' emails to dealers", async () => {
        const sent = await passSending.sendDealerEmails();
        return sent.first + sent.followUps;
      }).finally(beat),
      // First of the rest, so that a text a timer wrote down in this pass is seen by the sweeps
      // below.
      timers: await timerSweep.run().finally(beat),
      // Beside the timer pass: a check of a search is code alone, and may raise an event.
      checks: await searchCheck.run().finally(beat),
      stuck: await outbox.sweepStuck().finally(beat),
      // Reports of bounces and complaints held back are reconciled before approved mail is
      // released, so an email to an address that bounced is not sent first (docs/dealers.md).
      reports: await dealerReports().finally(beat),
      released: await outbox.sweepApproved().finally(beat),
      requeued: router ? await router.requeueStale().finally(beat) : 0,
    };
    // After the checks: a search paused here is not checked again, and its email goes now.
    if (mailHousekeeping) {
      await mailStep("pausing the searches whose emails go unread", () =>
        mailHousekeeping.idlePause(),
      ).finally(beat);
      await mailStep("reminding of free quarters about to lapse", () =>
        mailHousekeeping.creditReminders(),
      ).finally(beat);
    }
    // Step 4: owner alerts: after the checks and the emails above, so a customer's day's cap
    // already counts what they were sent today.
    await ownerAlertsStep().finally(beat);
    // End of step 4: owner alerts.
    // Old sign-ups, links and ended sessions are removed. Nothing waits on this.
    await account.sweep().finally(beat);
    // And the Buying Pass's waitlist rows from the website that have been kept long enough
    // (docs/pass-waitlist.md).
    await sweepPassWaitlist(db, {
      now: clock.now(),
      keepDays: config.PASS_WAITLIST_KEEP_DAYS,
    }).finally(beat);
    // And the free check's results, attempts and kept lines whose time is up (docs/check.md).
    await sweepChecks(db, clock.now(), config).finally(beat);
    // So is what was kept about numbers that were turned away a month ago.
    await router?.sweepTurnedAway().finally(beat);
    // And the stored cars whose time is up (docs/listings.md, rule 4).
    await listingSweep.run().finally(beat);
    // And the pictures uploaded to the texting provider that are due for deletion there, each
    // asked about once (docs/listings.md, "Photos sent as bytes"). It never throws.
    await outbox.deletePictureUploads({ onProgress: beat }).finally(beat);
    // And the trace's steps past TRACE_KEPT_DAYS, a batch a pass.
    await tracePass().finally(beat);
    // The dealer list (docs/dealers.md): the confirmation emails recorded and not sent, which
    // wait while the channel is off.
    await dealerListPass().finally(beat);
    // Buyers' deletions (docs/deletion.md): each unfinished one carried on, the owner told of one
    // that has not finished in time, and a finished one's row removed after thirty days. Before the
    // owner's faults, so a fault it stores is emailed in this same pass.
    const deleting = await deletionPass().finally(beat);
    // The owner's faults (docs/owner.md): at most one email a pass, or the stored list alone.
    await ownerFaultsPass().finally(beat);
    // Last: the asks of the payment provider that are owed (docs/billing.md, rule 12). Each may
    // wait on the provider for its ten seconds, so nothing above waits on them. A text it
    // writes and cannot send now is sent by the outbox's sweep of the next pass.
    // The Buying Pass's checkouts are asked about in the same step and by the same rules.
    // Step 4: and the repair jobs' asks, the shops side asked and the jobs to end.
    if (repairJobs) {
      await repairJobs
        .housekeeping()
        .catch(() =>
          console.error(
            "repair job: housekeeping's step failed, and the next housekeeping runs it again",
          ),
        )
        .finally(beat);
    }
    return {
      ...done,
      deletions: deleting,
      plans: await reconcileAsks("plans", () => billing.reconcile()).finally(beat),
      passes: await reconcileAsks("passes", () => passes.reconcile()).finally(beat),
    };
  };
  // A failure of one of the Buying Pass's steps is logged and leaves the rest of housekeeping
  // to run, as the scheduled pass runs every few minutes: each step is keyed and under the
  // buyer's lock, so the next housekeeping does what this one could not.
  const passStep = async (what: string, run: () => Promise<number>): Promise<number> => {
    try {
      return await run();
    } catch (error) {
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      console.error(
        `pass: ${what} failed, and the next housekeeping runs it again (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
      );
      return 0;
    }
  };
  // A failure is logged in fixed words and leaves the rest of housekeeping to go on: each step
  // here is safe to run again at the next pass.
  const dealerReports = async (): Promise<number> => {
    try {
      return (await applyPendingReports(db)).applied;
    } catch {
      console.error(
        "dealers: the reports held back could not be reconciled, and the next housekeeping tries again",
      );
      return 0;
    }
  };
  const dealerNewsPass = async () => {
    try {
      await dealerNews.sendWaiting();
    } catch {
      console.error(
        "dealers: the news that waited could not be sent, and the next housekeeping tries again",
      );
    }
  };
  const dealerListPass = async () => {
    try {
      // Our numbers lent to threads that have since closed go back to the pool (docs/reaching.md).
      await dealerTextDesk?.releaseIdle();
      // The stand-in's call reports, as Retell's webhook would bring them, then the engine's own
      // step: calls due, unknown calls past their wait, outcomes not yet handed on (docs/voice.md).
      await fakeCalls?.drain((report) => voiceEngine.report(report));
      await voiceEngine.housekeeping();
      if (dealerAdapter) {
        await sendDealerConfirmations(db, {
          adapter: dealerAdapter,
          baseUrl: config.PUBLIC_BASE_URL,
          domain: config.DEALER_EMAIL_DOMAIN ?? STAND_IN_DOMAIN,
          localPart: config.DEALER_NOTICES_LOCAL_PART,
          confirmDays: config.DEALER_CONFIRM_DAYS,
          otherDomain: config.DEALER_CONFIRM_OTHER_DOMAIN,
        });
      }
    } catch (error) {
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      console.error(
        `dealers: the dealer list's step of housekeeping failed, and the next housekeeping runs it again (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
      );
    }
  };
  const deletionPass = async (): Promise<DeletionPass> => {
    try {
      return await deletions.continueAll();
    } catch (error) {
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      console.error(
        `deletion: the step of housekeeping that carries deletions on failed, and the next housekeeping runs it again (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
      );
      return { carried: 0, finished: 0, stuck: 0, removed: 0 };
    }
  };
  // The steps it could not delete are still past their time at the next pass, which deletes them.
  const tracePass = async () => {
    try {
      await traceSweep.run();
    } catch (error) {
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      console.error(
        `trace: the step of housekeeping that deletes old steps of runs failed, and the next housekeeping runs it again (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
      );
    }
  };
  const ownerFaultsPass = async () => {
    try {
      await sendOwnerFaults({ db, mail: ownerMail });
    } catch (error) {
      const kind = error instanceof Error ? error.constructor.name : typeof error;
      console.error(
        `owner: the step of housekeeping that sends the owner's faults failed, and the next housekeeping runs it again (${/^\w{1,60}$/.test(kind) ? kind : "Error"})`,
      );
    }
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
  let pool: WorkerPool | undefined;
  const background: BackgroundTimings =
    typeof overrides.background === "object" ? overrides.background : {};

  if (overrides.background) {
    pool = new WorkerPool({
      workers: config.QUEUE_WORKERS,
      handler: async (customerId) => {
        try {
          await runner.processWaiting(customerId);
        } catch (error) {
          // Not a failure: the buyer's oldest event failed and its next try is not due yet,
          // and the poll comes back to it. The throw would only fill the log.
          if (!(error instanceof Error && error.message === RETRY_TOO_SOON)) {
            throw error;
          }
        }
      },
      // The router is built below, after the queue it is handed.
      findWaiting: () =>
        router ? router.waitingCustomers(RETRY_COOLDOWN_SECONDS) : Promise.resolve([]),
      ...(background.pollEveryMs !== undefined ? { pollEveryMs: background.pollEveryMs } : {}),
      ...(background.log ? { log: background.log } : {}),
      ...(background.now ? { now: background.now } : {}),
    });
    queue = pool;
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
    // The cap holds at the first text too, where a number becomes a customer's.
    signUpCap: config.SIGNUP_CAP,
  });

  // The server's schedule for housekeeping, with the pool.
  const housekeepingTicker = pool
    ? new Ticker({
        everyMs: background.housekeepingEveryMs ?? HOUSEKEEPING_EVERY_MS,
        work: housekeeping,
        // A database error carries the query's values, which can be the buyer's text, their
        // number or an approval link's sealed text, so the ticker prints only its class.
        failure: "housekeeping failed",
        ...(background.log ? { log: background.log } : {}),
        ...(background.now ? { now: background.now } : {}),
      })
    : undefined;
  let started = false;
  let stopped: Promise<StopReport> | undefined;
  const start = () => {
    if (started || stopped) {
      return;
    }
    started = true;
    pool?.start();
    housekeepingTicker?.start();
  };
  const stop = (graceMs: number): Promise<StopReport> => {
    stopped ??= (async () => {
      const deadline = Date.now() + graceMs;
      // A job finishes the event it holds and does not start the buyer's next one, which is
      // left in the database for another server.
      runner.stopClaiming();
      const pass = housekeepingTicker?.stop() ?? Promise.resolve();
      const jobs: PoolStopped = pool ? await pool.stop(graceMs) : { stillRunning: [] };
      const passEnded = await settledBy(pass, deadline);
      // Without a pool (tests, the demo, the eval) a run still in flight is waited for here.
      while (runner.holding() > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const held = runner.holding();
      const stillRunning = pool ? jobs.stillRunning.length : held;
      const released = await runner.releaseHeld();
      return {
        stillRunning,
        released,
        kept: Math.max(0, held - released),
        housekeepingCutOff: !passEnded,
      };
    })();
    return stopped;
  };

  const dealerInvitePage: Ambaron["dealerInvitePage"] = {
    readDealerInvite: (token) => readDealerInvite(db, token),
    acceptDealerInvite: (input) =>
      acceptDealerInvite(db, input, {
        ourMailDomain: config.DEALER_EMAIL_DOMAIN,
        otherDomain: config.DEALER_CONFIRM_OTHER_DOMAIN,
        // Housekeeping sends the confirmations only while the dealer channel has an adapter.
        channelOn: dealerAdapter !== undefined,
      }),
    readDealerConfirmation: (token) => readDealerConfirmation(db, token),
    confirmDealerAddress: (token) => confirmDealerAddress(db, token),
    stopDealer: async (token) => {
      const dealerId = dealerOfStopToken(vault, token);
      if (!dealerId) {
        return "invalid";
      }
      return (await applyStopLink(db, dealerId)) === "stopped" ? "stopped" : "invalid";
    },
  };

  // The links in an email to a customer (docs/alerts.md, "Alerts by email"). The token's mac is
  // each link's authority; the customer is the one it names.
  // The website's own searches (docs/searches.md, "The search on the website"), written by the owner.
  const webSearches = new WebSearches({
    db,
    clock,
    listings,
    outbox,
    planSettings: config,
    mailOn: buyerMail !== undefined,
  });
  const mailPages: NonNullable<Parameters<typeof createHttpApp>[0]["mailPages"]> = {
    followCar: async (token, press) => {
      const named = readCarToken(vault, token);
      if (!named) {
        return undefined;
      }
      const now = clock.now();
      const target = await carTarget(db, { ...named, now });
      if (target && press) {
        await markMailActive(db, target.customerId, now);
      }
      return target && { pageUrl: target.pageUrl };
    },
    readStop: (token) => {
      const named = readStopToken(vault, token);
      return named && { forSearch: named.searchId !== null };
    },
    stopMail: async (token, what) => {
      const named = readStopToken(vault, token);
      if (!named) {
        return undefined;
      }
      const now = clock.now();
      if (what === "search" && named.searchId !== null) {
        await stopSearchMail(db, { customerId: named.customerId, searchId: named.searchId, now });
      } else {
        await stopAllMail(db, named.customerId, now);
      }
      return "stopped";
    },
    // The idle pause's Resume (docs/alerts.md, "Alerts by email"): the button resumes the search
    // the link names, only for the customer it names and only while the one pause it names is the
    // search's state, and leaves the search's email as it is (resumeIdle).
    resume: {
      read: (token) => readResumeToken(vault, token) !== undefined,
      press: async (token) => {
        const named = readResumeToken(vault, token);
        if (!named) {
          return undefined;
        }
        const outcome = await webSearches.resumeIdle(
          named.customerId,
          named.searchId,
          named.pausedAt,
        );
        switch (outcome) {
          case "done":
            return { status: "resumed" };
          case "at_limit":
            return { status: "refused", reason: MAIL_PAGE_WORDS.notResumedLimit };
          case "not_found":
            return { status: "refused", reason: MAIL_PAGE_WORDS.notResumedEnded };
          case "closing":
            return undefined;
        }
      },
    },
  };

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
            passFor: (prompt: PassPrompt) => passes.passFor(prompt),
            // Step 4: a delivery about a repair job's checkout or payment.
            repairJobFor: repairJobs
              ? (prompt: PassPrompt) => (repairJobs as RepairJobs).prompt(prompt)
              : undefined,
            cardSetups: {
              buyerOf: (providerCustomerId: string) =>
                billing.buyerOfProviderCustomer(providerCustomerId),
              applyCard: (customerId: string, setupId: string) =>
                billing.applyCard(customerId, setupId),
            },
          }
        : undefined;
    })(),
    account: {
      account,
      // The account page's plan block and its routes reach the payment provider only through
      // billing (docs/billing.md, "Managing a plan on the account page").
      plans: billing,
      // The four "Get" buttons of the owner plan, only while it is on sale (checkPlanSettings in
      // src/config.ts refuses OWNER_SALES=on in production and without payments).
      ownerSales: config.OWNER_SALES === "on" && paymentsMode !== "off",
      // The dollars the checkout's panel names, kept the same as the provider's prices.
      planSettings: config,
      // "Delete my data" (docs/deletion.md): the page asks whether a buyer may be deleted, and
      // deletes, always for the session's customer. This file is the one that reaches
      // src/deletion/, so the refusal's sentence is handed over from here too.
      deletions: {
        check: (customerId: string) => deletions.check(customerId),
        deleteBuyer: (customerId: string) => deletions.deleteBuyer(customerId),
        refusedText: PASS_REFUSAL_TEXT,
        // Step 4: a buyer refused for a repair job's unsettled money (docs/repair-job.md).
        repairJobRefusedText: JOB_WORDS.deleteRefused,
      },
      baseUrl: config.PUBLIC_BASE_URL,
      // The number the buyer texts is shown only when a real line is connected.
      lineNumber: linq?.fromNumber ?? overrides.lineNumber,
      clientAddressHeader: config.CLIENT_ADDRESS_HEADER,
      google,
      // Signing in by email (docs/account.md, "Signing in by email"): off unless BUYER_MAIL is set.
      email,
      // The Cars view (docs/vehicles.md, "The page"), each call in the session's customer's scope.
      cars: {
        customers: customerCars(cars, db),
        // As the Plan view's "Get" buttons: the owner plan on sale, with payments connected.
        ownerSales:
          overrides.ownerSales ?? (() => config.OWNER_SALES === "on" && paymentsMode !== "off"),
        // The line at the limit names the plans only when one holds more than the buyer's limit.
        mostCarsOnAPlan: Math.max(config.CARS_MAX_OWNER_SMALL, config.CARS_MAX_OWNER_HOUSEHOLD),
        // Step 4: owner alerts: each vehicle's recalls, renewal dates and typical price.
        alerts: accountVehicleAlerts(db, clock),
        // End of step 4: owner alerts.
        // Step 4: owner agent: the vehicles the plan covers, chosen here, and the year's savings.
        coverage: accountCoverage(db, clock, config),
        // End of step 4: owner agent.
      },
      // "One step left" is offered only to a buyer who may text (docs/account.md, "Who may text").
      mayTextFor,
      // The search page (docs/searches.md, "The search on the website"), written by the owner.
      searches: webSearches,
      // A signed-in visit is a sign the customer reads what Ambaron sends (docs/alerts.md).
      visited: (customerId) => markMailActive(db, customerId, clock.now()),
    },
    waitlist: {
      db,
      now: () => clock.now(),
      settings: config,
      account: {
        baseUrl: config.PUBLIC_BASE_URL,
        lineNumber: linq?.fromNumber ?? overrides.lineNumber,
      },
    },
    // The Buying Pass's waitlist from the website (docs/pass-waitlist.md).
    passWaitlist: { db, now: () => clock.now(), settings: config, vault },
    // The free check (docs/check.md): served only while CHECK is set.
    check: withRepairJobOffer(
      checkHttpFrom(config, overrides, db, vault, () => clock.now()),
      repairJobs,
    ),
    // Step 4: the repair job's pages, served only while REPAIR_JOB is set.
    repairJobs: repairJobs
      ? {
          db,
          now: () => clock.now(),
          baseUrl: config.PUBLIC_BASE_URL,
          account,
          jobs: repairJobs,
          priceCents: config.REPAIR_JOB_PRICE_CENTS,
        }
      : undefined,
    dealerPages: dealerInvitePage,
    mailPages,
    // Step 4: owner alerts: a vehicle email's stop link stops vehicle emails or all email, for
    // the customer its mac names and nobody else.
    vehicleStop: {
      readStop: (token) => readVehicleStopToken(vault, token) !== undefined,
      stop: async (token, what) => {
        const customerId = readVehicleStopToken(vault, token);
        if (customerId === undefined) {
          return undefined;
        }
        const now = clock.now();
        if (what === "all") {
          await stopAllMail(db, customerId, now);
          return "stopped";
        }
        return (await stopVehicleMail(db, customerId, now)) ? "stopped" : undefined;
      },
    },
    // End of step 4: owner alerts.
    onDeliveryFailed: (providerRef) => outbox.markUndelivered("linq", providerRef),
    // The pictures a text carried are deleted at Linq once it is delivered or has failed for good.
    onMessageSettled: (providerRef) => outbox.markPicturesDue(providerRef),
    onChatHealth: chatHealthFromWebhook,
    // A bounce or a complaint is recorded on the stored email and acted on: the dealer list's
    // no (docs/dealers.md). One that matches no stored email yet is held and applied later.
    dealerEmail:
      dealerInbound && dealerAdapter
        ? {
            ...dealerInbound,
            onOutcome: (outcome) => applyDeliveryReport(db, dealerAdapter.name, outcome),
          }
        : undefined,
    // The Desk link's pages (docs/desk.md), served only while DESK_LINK is on.
    desk:
      config.DESK_LINK === "on"
        ? {
            readDesk: (token) => deskStore.read(token),
            submitDesk: (token, quote) => deskStore.submit(token, quote),
          }
        : undefined,
    // Telnyx's reports of texts to and from dealers (docs/reaching.md).
    reaching: {
      texts:
        dealerTextDesk && dealerTextReader
          ? {
              inbound: dealerTextReader,
              onStatus: (input) => (dealerTextDesk as DealerTextDesk).markDelivery(input),
            }
          : undefined,
      calls:
        config.VOICE === "retell" && config.RETELL_API_KEY !== undefined
          ? {
              inbound: new RetellReports({ apiKey: config.RETELL_API_KEY }),
              onReport: (report) => voiceEngine.report(report),
            }
          : undefined,
      now: () => clock.now(),
    },
    now: () => clock.now(),
    siteSettings: config,
    // Unhealthy from the moment a stop begins, so the host sends this instance nothing more.
    // Unhealthy too once the scheduled work has not moved on for HOUSEKEEPING_SILENT_MINUTES,
    // so the host restarts the server and emails the owner (docs/deploy.md). Only the server's
    // own schedule is watched, once started: without `background`, none is.
    health: databaseHealth(db, {
      stopping: () => stopped !== undefined,
      scheduledWork: [housekeepingTicker, pool].flatMap((work) =>
        work
          ? [
              {
                silentMs: () => work.silentMs(),
                limitMs: config.HOUSEKEEPING_SILENT_MINUTES * 60_000,
              },
            ]
          : [],
      ),
      ...(background.now ? { now: background.now } : {}),
    }),
    // Browsers go only to the secure address once they have seen it, when the site is https.
    strictTransport: strictTransportHeader(config.PUBLIC_BASE_URL, config.HSTS_MAX_AGE_SECONDS),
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
    google,
    email,
    deletions,
    vault,
    alerts,
    billing,
    plans,
    passes,
    dealerOutreach,
    dealerInvitePage,
    commands,
    fakePayments,
    listings,
    fakeListings,
    listingSweep,
    traceSweep,
    recalls,
    fakeRecalls,
    vins,
    fakeVins,
    cars,
    // Step 4: shops.
    shops,
    shopResults,
    inlineQueue,
    pool,
    fakes,
    fakeDealerEmail,
    fakeDealerTexts,
    voiceEngine,
    fakeCalls,
    fakeLineLookup,
    fakeOwnerMail,
    fakeBuyerMail,
    channelOf,
    siteReader,
    housekeeping,
    timerSweep,
    passSending,
    recordChatHealth: chatHealthFromWebhook,
    searchCheck,
    // Step 4: the repair job, and its seam for the shops side (recordJobOutcome, callsDone).
    repairJobs,
    start,
    stop,
    stopping: () => stopped !== undefined,
    migrate: () => database.migrate(),
    close: () => database.close(),
  };
}

/** Waits for a promise until a moment on the real clock, and no longer. True when it ended in time. */
async function settledBy(work: Promise<unknown>, deadline: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The reader of dealers' sites DEALER_SITE_READER names, from settings loadConfig has checked.
 * The real one reaches the network through its own pinned fetch and Node's lookup, so nothing
 * here gives it a test's fetch: its tests build it themselves.
 */
function siteReaderFrom(config: Config): DealerSiteReader | undefined {
  if (config.DEALER_SITE_READER === "stand-in") {
    if (config.AMBARON_ENV === "production") {
      throw new SettingsError("production needs DEALER_SITE_READER to be off or own-site");
    }
    return new FakeSiteReader();
  }
  if (config.DEALER_SITE_READER === "own-site") {
    if (!config.DEALER_SITE_USER_AGENT) {
      throw new SettingsError("DEALER_SITE_READER=own-site needs DEALER_SITE_USER_AGENT");
    }
    // A Config built by hand has not been through loadConfig, so the name is checked here as
    // well, by the same test, before the reader's constructor checks it a last time.
    const fault = agentNameFault(config.DEALER_SITE_USER_AGENT);
    if (fault) {
      throw new SettingsError(`DEALER_SITE_USER_AGENT ${fault}`);
    }
    return new OwnSiteReader({
      userAgent: config.DEALER_SITE_USER_AGENT,
      pageMaxBytes: config.DEALER_SITE_PAGE_MAX_BYTES,
      pauseMs: config.DEALER_SITE_PAUSE_MS,
    });
  }
  return undefined;
}

/**
 * Amazon SES for the dealer channel, from settings loadConfig has checked: the adapter, and what
 * its webhook checks and reads deliveries with. Requests go through the fetch a test passes.
 */
function sesFrom(
  config: Config,
  overrides: Overrides,
  threads: (addresses: readonly string[]) => Promise<ReadonlySet<string>>,
): {
  adapter: SesDealerEmail;
  inbound: { verifier: SnsVerifier; inbound: SesInboundOptions };
} {
  const {
    SES_REGION: region,
    SES_ACCESS_KEY_ID: accessKeyId,
    SES_SECRET_ACCESS_KEY: secretAccessKey,
    SES_INBOUND_BUCKET: bucket,
    SES_INBOUND_TOPIC_ARN: inboundTopic,
    DEALER_EMAIL_DOMAIN: domain,
  } = config;
  if (!region || !accessKeyId || !secretAccessKey || !bucket || !inboundTopic || !domain) {
    throw new SettingsError(
      "DEALER_EMAIL=ses needs all of the SES_ settings and DEALER_EMAIL_DOMAIN",
    );
  }
  const options = {
    region,
    accessKeyId,
    secretAccessKey,
    fromName: config.DEALER_EMAIL_FROM_NAME,
    configurationSet: config.SES_CONFIGURATION_SET,
    inboundBucket: bucket,
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
  };
  const eventsTopic = config.SES_EVENTS_TOPIC_ARN ?? inboundTopic;
  return {
    adapter: new SesDealerEmail(options),
    inbound: {
      verifier: new SnsVerifier({
        region,
        topics: [...new Set([inboundTopic, eventsTopic])],
        ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
        ...(overrides.clock ? { now: () => (overrides.clock as Clock).now() } : {}),
      }),
      inbound: {
        domain,
        bucket,
        inboundTopic,
        eventsTopic,
        store: new S3MailStore(options),
        source: "ses",
        threads,
      },
    },
  };
}

/**
 * Amazon SES for the owner's alerts, from settings loadConfig has checked: the three sending
 * settings and the two addresses. A file and an adapter of its own (src/owner/ses-mail.ts), never
 * the dealer channel's. Its request goes through the fetch a test passes.
 */
/**
 * Amazon SES for sign-in mail, from settings loadConfig has checked: the three sending settings and
 * BUYER_MAIL_FROM. An adapter of its own (src/account/buyer-mail-ses.ts), neither the dealer
 * channel's nor the owner's. Its request goes through the fetch a test passes.
 */
function buyerSesFrom(config: Config, overrides: Overrides): SesBuyerMail {
  const {
    SES_REGION: region,
    SES_ACCESS_KEY_ID: accessKeyId,
    SES_SECRET_ACCESS_KEY: secretAccessKey,
    BUYER_MAIL_FROM: from,
  } = config;
  if (!region || !accessKeyId || !secretAccessKey || !from) {
    throw new SettingsError(
      "BUYER_MAIL=ses needs SES_REGION, SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY and BUYER_MAIL_FROM",
    );
  }
  return new SesBuyerMail({
    region,
    accessKeyId,
    secretAccessKey,
    from,
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
  });
}

// Step 4: shops (docs/shops.md). The search is OpenAI's web search or the stand-in's made-up
// shops; a shop's own site is read only under our own agent name; and the caller is step 3's
// voice engine when it is on, the stand-in outside production, or none, which refuses every call
// in fixed words.
function shopServiceFrom(
  config: Config,
  overrides: Overrides,
  voiceCaller: ShopCaller | undefined,
  base: Pick<ShopServiceDeps, "db" | "outbox" | "clock" | "mayUse" | "hooks">,
): ShopService {
  const searcher =
    overrides.shopSearcher ??
    (config.SHOPS === "openai"
      ? new OpenAIShopSearcher({
          apiKey: config.OPENAI_API_KEY ?? "",
          model: config.SHOPS_MODEL,
          maxToolCalls: config.SHOPS_MAX_TOOL_CALLS,
          timeoutMs: config.SHOPS_SEARCH_TIMEOUT_MS,
          ...(config.OPENAI_BASE_URL ? { baseUrl: config.OPENAI_BASE_URL } : {}),
          ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
        })
      : new FakeShopSearcher());
  const siteReader =
    overrides.shopSiteReader ??
    (config.SHOPS_SITE_READER === "own-site" && config.DEALER_SITE_USER_AGENT
      ? new OwnShopSiteReader({
          userAgent: config.DEALER_SITE_USER_AGENT,
          pageMaxBytes: config.DEALER_SITE_PAGE_MAX_BYTES,
          pauseMs: config.DEALER_SITE_PAUSE_MS,
        })
      : undefined);
  const caller =
    overrides.shopCaller ??
    voiceCaller ??
    (config.SHOPS_CALLER === "stand-in" ? new FakeShopCaller() : new NoShopCaller());
  return new ShopService({
    ...base,
    settings: config,
    searcher,
    siteReader,
    caller,
    // Step 4: owner agent. The vehicles the plan covers (docs/owner-agent.md); a test's answer in
    // its place, and a test that answers who is a member by itself covers every saved vehicle, as
    // mayUse above takes its answer. And a booking's saving, counted with its outcome.
    coveredCar:
      overrides.coveredCar ??
      (overrides.mayTextFor
        ? async () => true
        : (tx, customerId, carId) => isCarCovered(tx, customerId, carId, config)),
    afterOutcome: recordSavingOnBooking,
  });
}

function ownerSesFrom(config: Config, overrides: Overrides): SesOwnerMail {
  const {
    SES_REGION: region,
    SES_ACCESS_KEY_ID: accessKeyId,
    SES_SECRET_ACCESS_KEY: secretAccessKey,
    OWNER_ALERTS_TO: to,
    OWNER_ALERTS_FROM: from,
  } = config;
  if (!region || !accessKeyId || !secretAccessKey || !to || !from) {
    throw new SettingsError(
      "OWNER_ALERTS=ses needs SES_REGION, SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY, OWNER_ALERTS_TO and OWNER_ALERTS_FROM",
    );
  }
  return new SesOwnerMail({
    region,
    accessKeyId,
    secretAccessKey,
    to,
    from,
    ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
  });
}

/**
 * The free check's routes' dependencies, or undefined while CHECK is off (docs/check.md). The
 * stand-in reads every document as one made-up quote; production refuses it in loadConfig. Links
 * are read only under our own agent name, DEALER_SITE_USER_AGENT, checked by the same test the
 * dealer-site reader's is.
 */
function checkHttpFrom(
  config: Config,
  overrides: Overrides,
  db: Database["db"],
  vault: Vault,
  now: () => Date,
): CheckHttpDeps | undefined {
  if (config.CHECK === "off") {
    return undefined;
  }
  if (config.CHECK === "stand-in" && config.AMBARON_ENV === "production") {
    throw new SettingsError("production needs CHECK to be off or openai");
  }
  let reader: DocumentReader;
  if (config.CHECK === "openai") {
    if (!config.OPENAI_API_KEY) {
      throw new SettingsError("CHECK=openai needs OPENAI_API_KEY");
    }
    reader = new OpenAIDocumentReader({
      apiKey: config.OPENAI_API_KEY,
      model: config.CHECK_MODEL,
      baseUrl: config.OPENAI_BASE_URL,
      ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    });
  } else {
    reader = standInReader();
  }
  const agent = config.DEALER_SITE_USER_AGENT;
  const links =
    agent !== undefined && agentNameFault(agent) === undefined
      ? new LinkReader({ userAgent: agent })
      : null;
  const service = new CheckService({
    db,
    settings: config,
    reader,
    links,
    examine: codeExaminer,
    now,
  });
  return {
    db,
    now,
    baseUrl: config.PUBLIC_BASE_URL,
    clientAddressHeader: config.CLIENT_ADDRESS_HEADER,
    vault,
    check: service,
    wordsOf: (finding, options) => {
      const words = findingWords(finding, options);
      return { headline: words.title, detail: words.sentence };
    },
    keepDays: config.CHECK_KEEP_DAYS,
  };
}

// Step 4: the repair job (docs/repair-job.md).

/**
 * The repair job's service, or undefined while REPAIR_JOB is off. The shops side is the
 * override's, else the stand-in with REPAIR_JOB=stand-in (which loadConfig refuses in
 * production); REPAIR_JOB=on finds and calls shops through the shops service (SHOPS on).
 */
function repairJobsFrom(input: {
  config: Config;
  overrides: Overrides;
  db: Database["db"];
  clock: Clock;
  outbox: Outbox;
  payments: PaymentsAdapter | undefined;
  billing: Billing;
  /** Step 4: the shops service, which REPAIR_JOB=on finds and calls shops through. */
  shops: ShopService | undefined;
  /** The job service once built, for the shops side to report to. */
  jobs: () => RepairJobs | undefined;
}): RepairJobs | undefined {
  const { config } = input;
  if (config.REPAIR_JOB === "off") {
    return undefined;
  }
  const work =
    input.overrides.repairJobWork ??
    (config.REPAIR_JOB === "stand-in"
      ? new StandInRepairJobWork()
      : input.shops
        ? new ShopsRepairJobWork({ shops: input.shops, jobs: input.jobs })
        : undefined);
  if (!work) {
    throw new SettingsError("REPAIR_JOB=on needs SHOPS on: a job finds and calls shops");
  }
  return new RepairJobs({
    db: input.db,
    clock: input.clock,
    outbox: input.outbox,
    payments: input.payments,
    billing: input.billing,
    work,
    settings: config,
  });
}

/** The free check's routes, told to lead a repair estimate to the job's offer while it is on. */
function withRepairJobOffer(
  check: CheckHttpDeps | undefined,
  repairJobs: RepairJobs | undefined,
): CheckHttpDeps | undefined {
  return check && repairJobs ? { ...check, repairJobOffer: true } : check;
}
