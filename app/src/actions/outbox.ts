import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { BuyerMail } from "../account/buyer-mail.js";
import {
  allowContactCard,
  allowMessageToCustomer,
  dealerEmailGrantKind,
  dealerEmailGrantKindFor,
  dealerTextGrantKind,
  type Grant,
  isDealerEmailGrant,
  isDealerTextGrant,
  isPassRefundGrant,
  isRepairJobRefundGrant,
} from "../agent/policy.js";
import { type MailCard, writeMail } from "../alerts/mail.js";
import { carLink, resumeLink, stopLink } from "../alerts/mail-links.js";
import { lastMailStop, mailSentSince, mailStopOf } from "../alerts/mail-store.js";
import type { PlanSettings } from "../billing/entitlements.js";
import { passNoticeStillTrue } from "../billing/pass-notice-truth.js";
import type { PassRefunds } from "../billing/pass-refunds.js";
import { entitlementsIn } from "../billing/standing.js";
import { sendablePhoto } from "../channels/pictures.js";
import {
  type Adapters,
  type ChatHealth,
  DefiniteFailure,
  isProviderTraceId,
  type OutboundPart,
  type PictureLeftOut,
  type PictureLeftOutCause,
  type ProviderRefusal,
  RecipientOptedOut,
  type SendResult,
  type SendUploads,
  type UploadDeletion,
  uploadsOf,
  withUploads,
} from "../channels/types.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import { eachWithProgress, tellProgress } from "../core/progress.js";
import type { Db, Tx } from "../db/client.js";
import {
  customerPhone,
  ensureCustomerConversation,
  lockCustomer,
  threadHasOurText,
} from "../db/queries.js";
import { pictureUploads } from "../db/schema/live.js";
import { dealerEmails, passes } from "../db/schema/pass.js";
import {
  type ActionKind,
  actions,
  approvals,
  conversations,
  customers,
  messages,
  type OurFailureCode,
  searches,
  type Trust,
} from "../db/schema.js";
import { customerScope, type Scope, systemRun } from "../db/scope.js";
import { passLocked, recordAcceptance } from "../dealers/acceptances.js";
import { askOfEmail, askStillAsShown } from "../dealers/ask-still.js";
import { deskLinkSecrets } from "../dealers/desk-link.js";
import {
  markFutureQuestionSent,
  settleEmailReceipt,
  startEmailReceipt,
} from "../dealers/directory.js";
import { lockDealerKeys } from "../dealers/locks.js";
import {
  closingNoteKey,
  DEALER_EMAILS_PER_DAY_DEFAULT,
  dealerEmailFor,
  emailsInDay,
  IN_CONVERSATION,
} from "../dealers/outgoing.js";
import { type DealerOutreach, noOutreach } from "../dealers/outreach.js";
import { dealerById, isSuppressed, reachOfDealer } from "../dealers/reach.js";
import { isDealershipSender } from "../dealers/sender.js";
import { stopLinkSecrets } from "../dealers/stop-link.js";
import { threadById } from "../dealers/threads.js";
import { CLOSING_NOT_SENT, closingTextKey, isClosing } from "../deletion/closing.js";
import { storedCarCardLines } from "../estimate/listing.js";
import { type FlagSettings, flagsLine, redFlags } from "../listings/flags.js";
import {
  type ListingRow,
  loadListings,
  markListingsGone,
  markListingsShown,
  nextListNumber,
} from "../listings/store.js";
import { cardText, goneCardText } from "../listings/wording.js";
import { tellOwner } from "../owner/tell.js";
// Step 4: owner alerts.
import { vehicleMailPart, vehicleStopLink } from "../owner-alerts/mail.js";
import { isVehicleMailKind } from "../owner-alerts/payload.js";
import type { DealerTextDoor } from "../reaching/door.js";
// Step 4: the repair job.
import type { RepairJobRefunds } from "../repair-jobs/refunds.js";
import { repairJobMailSubject } from "../repair-jobs/wording.js";
import { fieldsOf } from "../searches/fields.js";
import { activateReadBack, readBackNoLongerDue } from "../searches/store.js";
import { watchingWords } from "../searches/wording.js";
import { safeErrorText } from "../secrets/redact.js";
import { insertSecrets, type Vault } from "../secrets/vault.js";
// Step 4: a text that carries a search's repair shops (docs/shops.md, "The cards").
import type { ShopCardData } from "../shops/card-render.js";
import { inShopOrder, shopCardsOf, shopParts } from "../shops/cards.js";
import { storedPacing } from "../timers/pacing.js";
import { DEFAULT_TIMEZONE, isQuiet, type TimerSettings } from "../timers/settings.js";
import { passNewsToday } from "../timers/unasked.js";
import {
  ContactCardPayload,
  DealerEmailPayload,
  MailPayload,
  MessagePayload,
  OutreachStartPayload,
  PaymentPayload,
  RefundPayload,
  RepairJobRefundPayload,
  SignInPayload,
} from "./payloads.js";

export type ActionRow = typeof actions.$inferSelect;

/** Why a text to a dealer failed unsent when no door for it was handed to the outbox. */
export const DEALER_TEXT_NOT_CONNECTED = "texts to dealers are not connected";

/**
 * An action to write down. It can be stored as "approved" only with a grant from policy,
 * so no code path can skip the decision. Otherwise it waits for the buyer's tap on a link.
 */
export type NewAction = {
  customerId: string;
  runId?: string | undefined;
  kind: ActionKind;
  idempotencyKey: string;
  payload: Record<string, unknown>;
} & ({ status: "approved"; grant: Grant } | { status: "awaiting_approval"; reason: string });

export type DispatchResult =
  // "notice" is set when sending the action also sent the buyer a text, such as a confirmation.
  | { status: "sent"; providerRef: string; notice?: NoticeOutcome }
  | {
      status: "failed" | "unknown";
      error: string;
      notice?: NoticeOutcome;
      /**
       * Set when the texting provider refused the text because the buyer opted out with it
       * (RecipientOptedOut). A run that sees it sends the buyer nothing more.
       */
      optedOut?: true;
    }
  | { status: "skipped" };

/** What became of the text that tells the buyer an action failed or could not be confirmed. */
export type NoticeOutcome = "sent" | "failed" | "unknown" | "skipped";

export interface OutboxDeps {
  db: Db;
  adapters: Adapters;
  vault: Vault;
  clock: Clock;
  /**
   * Step 4: draws a repair shop's card as PNG bytes for a text that carries a search's shops
   * (renderShopCard in src/shops/card-render.ts; docs/shops.md, "The cards"). Left out, such a
   * text goes as its words alone.
   */
  shopCardPicture?: ((card: ShopCardData) => Promise<Uint8Array>) | undefined;
  /**
   * True once a contact card has been set up for the line with the texting provider. Left
   * out or false, no card is ever shared.
   */
  contactCard?: boolean | undefined;
  /**
   * The buyer's quiet hours (QUIET_HOURS_START and QUIET_HOURS_END), read when a text tagged
   * `unasked` is claimed for sending. Required, so that no outbox can be built that skips
   * the check.
   */
  quietHours: Pick<TimerSettings, "quietStartHour" | "quietEndHour">;
  /**
   * PHOTOS_MIN_FOR_REAL, the desk's own threshold, so a card says the dealer has no photos only
   * of a car that has fewer than that (docs/listings.md, "The card").
   */
  photosMinForReal: number;
  /**
   * The settings each plan is made from, and the thresholds of the red flags. Given both, a card
   * for a buyer whose plan has red flags (entitlementsFor(...).redFlags) ends its facts with the
   * line of them (docs/listings.md, "Red flags"). A caller that passes neither gets no flag line
   * on any card.
   */
  planSettings?: PlanSettings | undefined;
  flags?: FlagSettings | undefined;
  /**
   * Whether the Buying Pass allows dealer outreach for a buyer now (src/dealers/outreach.ts),
   * asked again in the step that claims an email to a dealer for sending. Left out, the answer
   * is no, and no such email is sent.
   */
  dealerOutreach?: DealerOutreach | undefined;
  /**
   * What refunds a Buying Pass's payment when a refund.make action is sent
   * (src/billing/pass-refunds.ts). Left out, every refund fails before anything is asked.
   */
  refunds?: PassRefunds | undefined;
  /**
   * Step 4: what refunds a repair job's payment when a refund.repair_job action is sent
   * (src/repair-jobs/refunds.ts). Left out, every such refund fails before anything is asked.
   */
  repairJobRefunds?: RepairJobRefunds | undefined;
  /**
   * What releases a plan of first emails to dealers when its outreach.start action is sent, after
   * the buyer's tap (docs/pass.md, "Asking dealers"): the plan waiting to released, as the owner,
   * only while its pass is live, and the same answer again for a plan already released by this
   * action. Sending such an action sends nothing else. Left out, every one fails in fixed words
   * (OUTREACH_NOT_RELEASED) and nothing is released, so none is ever taken for sent without a
   * release.
   */
  releasePlan?: ((actionId: string) => Promise<PlanRelease>) | undefined;
  /**
   * The door for a text to a dealer (src/reaching/door.ts, docs/reaching.md): asked again in the
   * step that claims one, and the one way it is sent. Left out, every dealer_text.send fails in
   * fixed words (DEALER_TEXT_NOT_CONNECTED) and nothing is offered to a provider.
   */
  dealerTexts?: DealerTextDoor | undefined;
  /**
   * PASS_NOTICES_AFTER_STOP: true lets the money notices go to a buyer who said STOP. Off unless
   * set, and nothing turns it on: it waits on counsel's answer about what a STOP revokes.
   */
  moneyNoticesAfterStop?: boolean | undefined;
  /**
   * Whether pacing holds a notice about money of a Buying Pass's now (docs/pass.md, rule 14),
   * asked under the buyer's lock in the claim. The app hands it newsWaitsOnPacing
   * (src/dealers/news.ts), the one place that decides it for dealers' news and the pass's texts
   * alike; it is handed in, not imported, because that file imports this one. Left out, pacing
   * holds no such notice.
   */
  passTextsWaitOnPacing?:
    | ((tx: Tx, input: { customerId: string; timezone: string; now: Date }) => Promise<boolean>)
    | undefined;
  /**
   * Makes the stop link of a dealer on the list (dealerStopUrl in src/dealers/stop-link.ts), put
   * into an email to a dealer at send time in place of its marker. Left out, an email that carries
   * the marker fails before anything is offered to the provider, and none goes out with the marker.
   */
  dealerStopLink?: ((dealerId: string) => string) | undefined;
  /**
   * Makes a thread's Desk link (deskUrl in src/dealers/desk-link.ts, docs/desk.md), put into an
   * email to a dealer at send time in place of its marker. Left out, an email that carries the
   * marker fails before anything is offered to the provider.
   */
  dealerDeskLink?: ((threadId: string) => string) | undefined;
  /**
   * Email to customers (docs/alerts.md, "Alerts by email"): the mail adapter shared with sign-in
   * codes, the site's address for the email's links, ALERT_MAIL_POSTAL_ADDRESS, ALERT_MAIL_DAILY_MAX,
   * and the reader of the customer's proved address (owner-role code in src/account/service.ts,
   * called in an owner transaction). Left out, every mail.send fails in fixed words, unsent.
   */
  customerMail?:
    | {
        mail: BuyerMail;
        baseUrl: string;
        postalAddress: string | undefined;
        dailyMax: number;
        addressOf: (tx: Tx, customerId: string) => Promise<string | undefined>;
      }
    | undefined;
  /**
   * DEALER_EMAILS_PER_THREAD_PER_DAY, asked again when an email to a dealer is claimed.
   * DEALER_EMAILS_PER_DAY_DEFAULT when left out.
   */
  dealerEmailsPerDay?: number | undefined;
  /**
   * PASS_CLOSING_NOTE_HOURS: a closing note to a dealer is sent only while its pass ended less
   * than this long ago, on the database's clock (docs/dealers.md, "The closing note").
   * CLOSING_NOTE_HOURS_DEFAULT when left out.
   */
  closingNoteHours?: number | undefined;
  /**
   * Called with an email's stored provider reference once it is recorded as sent, so a bounce or
   * a complaint that came before its row is applied at once (applyPendingReports in
   * src/dealers/directory.ts). Housekeeping applies it otherwise. Its failure changes nothing.
   */
  onDealerEmailSent?: ((storedRef: string) => Promise<unknown>) | undefined;
  /**
   * SHIPPING_FROM_MILES, so a far-away car's card at a Florida dealer for a Florida buyer
   * carries the all-in number with a typical cost of shipping (docs/estimate.md, "Shipping
   * across distance"). Left out, no card counts shipping.
   */
  shippingFromMiles?: number | undefined;
  /**
   * PASS_NEWS_PER_DAY, asked again when a text of news from a dealer's run (`passNews`) is claimed,
   * for the buyer's calendar day it is actually sent on (docs/dealers.md, "A dealer's run"). Left
   * out, no such cap is asked at the claim.
   */
  passNewsPerDay?: number | undefined;
  /**
   * Told, after a text to the buyer is recorded as sent, the chat's health that the texting
   * provider's answer carried (SendResult.chatHealth), with the thread the text was for. The app
   * wires it to recordChatHealth (src/alerts/store.ts), owner-role code. A failure is logged in
   * fixed words and changes nothing about the send. Left out, nothing is recorded.
   */
  onChatHealth?:
    | ((input: {
        customerId: string;
        conversationId: string;
        health: ChatHealth;
      }) => Promise<unknown>)
    | undefined;
  /** Told after each action the two sweeps settle or send, that housekeeping has moved on. */
  onProgress?: (() => void) | undefined;
}

/**
 * Why a text tagged `unasked` was ended unsent when its turn came to be sent (docs/alerts.md,
 * rule 6; docs/timers.md). Fixed words, stored as the action's error; a timer's outcome is
 * read back from them.
 */
export const UNASKED_HELD = {
  off: "unasked texts were turned off before it was sent",
  quiet: "it was the buyer's quiet hours when it was to be sent",
  newsCap: "the buyer had had as many texts of news as they may that day when it was to be sent",
  paced: "the texting provider marked the buyer's chat critical or opted out before it was sent",
} as const;

/**
 * Why an email to a dealer was ended unsent when its turn came (docs/dealers.md). Fixed words,
 * stored as the action's error. Neither raises a text to the buyer.
 */
export const DEALER_EMAIL_HELD = {
  outreach: "the Buying Pass did not allow dealer outreach when it was to be sent",
  off: "the dealer channel is off, so the email was not sent",
  closed: "the email's thread was closed, or is not the buyer's, when it was to be sent",
  suppressed: "the dealer or its address asked not to be contacted, so the email was not sent",
  dailyCap: "the thread had had as many emails as it may in a day, so the email was not sent",
  unbound:
    "the email's thread is no longer bound to the buyer's live Buying Pass and its dealer's address, so the email was not sent",
  closingNote:
    "the closing note's thread was not closed by its pass's end alone, or the pass ended too long ago, so it was not sent",
  answered:
    "the dealer had answered in the thread before the follow-up was to be sent, so it was not sent",
  accepted:
    "the buyer had accepted a dealer's quote before the email to a new dealer was to be sent, so it was not sent",
  askDealerWrote:
    "the dealer wrote again after the buyer was shown the email and before it was sent, so it was not sent",
  askChanged: "what the buyer was shown changed before the email was sent, so it was not sent",
} as const;

/**
 * Why a plan's approval text that code sent by itself was ended unsent when its turn came
 * (MessagePayload.byItself). Fixed words, stored as the action's error; the buyer is not told, and
 * their own ask (send_dealer_plan) brings a fresh link.
 */
export const APPROVAL_TEXT_HELD = {
  off: "unasked texts were turned off before the plan's approval text was sent, so it was not sent",
  paced:
    "the texting provider marked the buyer's chat critical or opted out before the plan's approval text was sent, so it was not sent",
} as const;

/** PASS_CLOSING_NOTE_HOURS's default, for an outbox built without the setting. */
export const CLOSING_NOTE_HOURS_DEFAULT = 24;

/**
 * Why a money notice was not sent: the buyer had said STOP. It is kept, as this failed action,
 * and told at their next text (docs/pass.md, rule 14).
 */
export const MONEY_NOTICE_HELD = "kept for a buyer who turned unasked texts off";

/**
 * Why a money notice was not sent: pacing held it (the texting provider marked the buyer's chat
 * critical or opted out). It is kept, as for STOP, and told at their next text (docs/pass.md, rule
 * 14).
 */
export const MONEY_NOTICE_PACED =
  "kept because the texting provider marked the buyer's chat critical or opted out";

/** Why a text about a pass was not sent: what it said was no longer true when it was to go. */
export const PASS_NOTICE_UNTRUE =
  "what it said of the Buying Pass was no longer true when it was to be sent";

/** Why a pass's timer text was not sent when its turn came: its pass or its moment had gone. */
export const PASS_TIMER_HELD = "the Buying Pass's text was no longer due when it was to be sent";

/**
 * Why a text that needs a plan's feature (MessagePayload.needs) was not sent: the buyer's plan
 * did not have it when the text's turn came. Fixed words, stored as the action's error.
 */
export const PLAN_LACKS_FEATURE =
  "the buyer's plan no longer has what this text needs, so it was not sent";

/**
 * Whether an email from the dealership's own sender is stored in the thread (isDealershipSender, the
 * test housekeeping decides a follow-up by): a stranger's or an unauthenticated email does not
 * count. In the buyer's scope.
 */
async function dealershipWroteIn(
  tx: Tx,
  thread: { id: string; customerId: string; theirAddress: string },
): Promise<boolean> {
  const inbound = await tx
    .select({
      direction: dealerEmails.direction,
      fromAddress: dealerEmails.fromAddress,
      verdicts: dealerEmails.verdicts,
      envelopeDomain: dealerEmails.envelopeDomain,
      dkimDomains: dealerEmails.dkimDomains,
    })
    .from(dealerEmails)
    .where(
      and(
        eq(dealerEmails.threadId, thread.id),
        eq(dealerEmails.customerId, thread.customerId),
        eq(dealerEmails.direction, "in"),
      ),
    );
  return inbound.some((email) => isDealershipSender(email, thread));
}

/**
 * Why an email that waited for the buyer's YES may not go at its claim, or undefined when it may:
 * its ask must be answered yes, and what the buyer was shown must still hold (askStillAsShown: no
 * newer email from the dealer, every quote it names still current). Asked under the buyer's and the
 * dealer's locks, which holdDealerEmail took, so an email approved and then left unsent by a crash
 * is never sent later on a basis that changed.
 */
async function askHold(tx: Tx, customerId: string, actionId: string): Promise<string | undefined> {
  const ask = await askOfEmail(tx, customerId, actionId);
  if (ask?.state !== "yes") {
    return DEALER_EMAIL_HELD.askChanged;
  }
  const still = await askStillAsShown(tx, ask);
  return still.go
    ? undefined
    : still.cause === "dealer_wrote"
      ? DEALER_EMAIL_HELD.askDealerWrote
      : DEALER_EMAIL_HELD.askChanged;
}

/**
 * Whether a thread is still what it was opened to (openDealerThread): a thread of the buyer's
 * pass whose row is live now (whether it still allows outreach is the seam's, asked just before),
 * with its dealer on the list, whose address reachOf gives now is the thread's. In the buyer's
 * scope, reading only what the run role may read.
 */
export async function threadStillBound(
  tx: Tx,
  customerId: string,
  thread: { passId: string | null; dealerId: string | null; theirAddress: string },
): Promise<boolean> {
  if (!thread.passId || !thread.dealerId) {
    return false;
  }
  const [pass] = await tx
    .select({ id: passes.id })
    .from(passes)
    .where(
      and(
        eq(passes.id, thread.passId),
        eq(passes.customerId, customerId),
        eq(passes.status, "live"),
      ),
    )
    .limit(1);
  const dealer = pass ? await dealerById(tx, thread.dealerId) : undefined;
  if (!dealer) {
    return false;
  }
  const reach = await reachOfDealer(tx, dealer);
  return "address" in reach && reach.address === thread.theirAddress;
}

/** The one line sent after the contact card has been shared. Fixed, written by code. */
export const CONTACT_CARD_LINE =
  "I sent you my contact card too. Save it and you can text me here anytime.";

/**
 * What releasing a plan answered: released (now, or already by this action), or refused with the
 * fixed words the action fails with, having changed nothing.
 */
export type PlanRelease = { status: "released" } | { status: "refused"; reason: string };

/** Why an outreach.start action failed when nothing could release its plan. */
export const OUTREACH_NOT_RELEASED = "the plan could not be released";

/**
 * What a send hands back: the provider's reference, and what to save in the same step as
 * "sent". That step may write down a text for the buyer, which is then sent straight after.
 */
interface Sent {
  providerRef: string;
  /** Kept as the sent action's `error`: today only that its pictures were left out. */
  note?: string | undefined;
  finalize?: (tx: Tx) => Promise<ActionRow | undefined>;
  /** The chat's health the provider's answer carried, with the buyer's thread the text was for. */
  chatHealth?: { conversationId: string; health: ChatHealth } | undefined;
  /** The pictures the send uploaded to the provider, to be deleted there (SendResult.uploads). */
  uploads?: SendUploads | undefined;
}

/**
 * Kept on a text recorded as sent whose pictures the provider refused, so that it went out as
 * its words alone (SendResult.picturesLeftOut): fixed words, the two numbers of the refusal and
 * the provider's id for the refused request when it is in the one shape isProviderTraceId
 * takes (32 hexadecimal characters), so that the refusal can be looked up with the provider; never the provider's words. The
 * status stays "sent", which is what every reader of an action goes by; the note is for a person
 * reading the record.
 */
export function picturesLeftOutNote(refusal: ProviderRefusal): string {
  const numbers = [
    ...(smallWhole(refusal.status) ? [`HTTP ${refusal.status}`] : []),
    ...(smallWhole(refusal.code) ? [`code ${refusal.code}`] : []),
    ...(isProviderTraceId(refusal.traceId) ? [`trace ${refusal.traceId}`] : []),
  ];
  return `${PICTURES_LEFT_OUT}${numbers.length > 0 ? ` (${numbers.join(", ")})` : ""}`;
}

/** The fixed start of picturesLeftOutNote, and the words of its one log line. */
export const PICTURES_LEFT_OUT =
  "sent without its pictures, which the texting provider refused; the words went out alone";

/** The fixed start of picturesNotSentNote. */
export const PICTURES_NOT_SENT = "sent with pictures left out before sending, their words kept";

/** Our fixed words for each cause of a picture left out before sending. */
export const PICTURE_LEFT_OUT_WORDS: Readonly<Record<PictureLeftOutCause, string>> = {
  not_https: "not a plain https address",
  private_address: "its address is not on the public internet",
  unreachable: "its host could not be reached",
  host_refused: "refused by its host",
  too_large: "too large",
  not_a_type: "not a picture type the texting provider takes",
  timed_out: "not ready in time",
  upload_refused: "its upload was refused",
  upload_unknown: "its upload's outcome is not known",
  too_many: "more pictures than one text prepares",
};

/**
 * A host name cut to its last two labels ("vehicle-images.dealer.com" is "dealer.com"), or
 * undefined for anything that is not a plain host name.
 */
function siteOf(host: string | undefined): string | undefined {
  if (typeof host !== "string" || !/^[a-z0-9.-]{1,253}$/.test(host)) {
    return undefined;
  }
  const labels = host.split(".").filter((label) => label !== "");
  return labels.length > 0 ? labels.slice(-2).join(".") : undefined;
}

/**
 * Kept on a text recorded as sent with pictures left out before it was sent
 * (SendResult.picturesNotSent): fixed words, then for each picture in the text's order its
 * cause in fixed words, the last two labels of its address's host when there was one (never the
 * whole host name or the rest of the address), and its numbers: the HTTP status, the provider's code and the provider's id for its
 * request when it passes isProviderTraceId. Never anyone's words.
 */
export function picturesNotSentNote(leftOut: readonly PictureLeftOut[]): string {
  const each = leftOut.map((picture) => {
    const words = PICTURE_LEFT_OUT_WORDS[picture.cause] ?? PICTURE_LEFT_OUT_WORDS.upload_unknown;
    const numbers = [
      ...(smallWhole(picture.status) ? [`HTTP ${picture.status}`] : []),
      ...(smallWhole(picture.code) ? [`code ${picture.code}`] : []),
      ...(isProviderTraceId(picture.traceId) ? [`trace ${picture.traceId}`] : []),
    ];
    const site = siteOf(picture.host);
    const host = site ? `${site}: ` : "";
    return `${host}${words}${numbers.length > 0 ? ` (${numbers.join(", ")})` : ""}`;
  });
  return `${PICTURES_NOT_SENT}: ${each.join("; ")}`;
}

/** The note of a sent text, from what its send reported about its pictures, or undefined. */
export function picturesNote(
  result: Pick<SendResult, "picturesLeftOut" | "picturesNotSent">,
): string | undefined {
  const notes = [
    ...(result.picturesNotSent && result.picturesNotSent.length > 0
      ? [picturesNotSentNote(result.picturesNotSent)]
      : []),
    ...(result.picturesLeftOut ? [picturesLeftOutNote(result.picturesLeftOut)] : []),
  ];
  return notes.length > 0 ? notes.join(". ") : undefined;
}

/**
 * The longest a picture uploaded for a text that went out, or may have, is kept at the texting
 * provider when no report of the text's delivery comes: a report comes only for iMessage with
 * delivery receipts. Linq's own short-lived tier removes an upload within 24 to 48 hours of it.
 */
export const PICTURE_UPLOAD_KEEP_HOURS = 48;

/** How long a row whose picture the one request did not delete is kept for the owner to read. */
export const PICTURE_UPLOAD_RECORD_DAYS = 7;

/** The most pictures one pass of housekeeping deletes at the provider, and how many at once. */
export const PICTURE_DELETES_PER_PASS = 30;
const PICTURE_DELETES_AT_ONCE = 3;

/**
 * Our fixed words for a picture whose one delete request did not delete it, with the provider's
 * status, code and id for the request (isProviderTraceId), kept on its row and in the log line.
 * Never the provider's words. It is never asked again.
 */
export function pictureDeleteNote(
  result: Extract<UploadDeletion, { outcome: "refused" | "unknown" }>,
): string {
  const numbers = [
    ...(smallWhole(result.status) ? [`HTTP ${result.status}`] : []),
    ...(smallWhole(result.code) ? [`code ${result.code}`] : []),
    ...(isProviderTraceId(result.traceId) ? [`trace ${result.traceId}`] : []),
  ];
  return `${PICTURE_DELETE_WORDS[result.outcome]}${
    numbers.length > 0 ? ` (${numbers.join(", ")})` : ""
  }`;
}

/** The log lines when what became of the pictures could not be written down. Fixed words. */
export const PICTURE_UPLOADS_NOT_KEPT =
  "the pictures its send uploaded could not be written down, so they are not deleted at the texting provider";
export const PICTURE_UPLOADS_NOT_CLAIMED =
  "the pictures due for deletion at the texting provider could not be claimed; the next pass asks again";
export const PICTURE_OUTCOME_NOT_KEPT =
  "what became of its one delete request could not be written down; it is not asked again";

/** The fixed start of pictureDeleteNote for each outcome. */
export const PICTURE_DELETE_WORDS = {
  refused: "the texting provider refused to delete it; it is not asked again",
  unknown: "it is not known whether the texting provider deleted it; it is not asked again",
} as const;

/**
 * The one line logged when the texting provider refuses a text because the buyer opted out with
 * it (RecipientOptedOut: Linq's 403 with code 2024). Fixed words after the action's id, nothing
 * the provider or the buyer wrote. The text is failed and never sent again, like any definite
 * refusal; the line is there so that a person can see the case code does not settle by itself:
 * the provider holds an opt-out our own switch does not (`unknownHere`), which nothing here can
 * turn off, since the run role cannot write customers.unasked_off_at; or the opt-out's own
 * confirmation was refused though it asked the provider to let it through (`confirmation`).
 */
export const OPTED_OUT_AT_PROVIDER = {
  confirmation:
    "was the opt-out's confirmation, and the texting provider refused it as a text to a buyer who opted out, though it asked to override that",
  unknownHere:
    "was refused by the texting provider as a text to a buyer who opted out, while their unasked texts are still on here",
  knownHere:
    "was refused by the texting provider as a text to a buyer who opted out, and their unasked texts are off here too",
} as const;

function smallWhole(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < 1_000_000;
}

/** The cars of an outgoing text, after their stored rows have been found. */
interface ResolvedCars {
  /** In the text's order: each car's photo, or null, and its card. */
  cards: { photo: string | null; text: string }[];
  /** The cars to mark shown once the text is recorded as sent, with what their cards said. */
  shown: { id: string; price: number | null; seq: number | null }[];
  /** The cars the text says are no longer listed, marked gone once it is recorded as sent. */
  gone: string[];
}

/** Linq takes at most this many parts in one message. */
const MOST_PARTS = 100;

/**
 * The parts of a text that carries cars: for each car its photo, when it has one, and its
 * card, and then the text's own words, or, with `wordsFirst`, the words and then the cars.
 * Linq refuses two text parts in a row, so words that would follow a text part go into it,
 * after a blank line: the card of a car with no photo that follows another card or the
 * opening words, and the closing words after the last card.
 */
export function carParts(
  cards: readonly { photo: string | null; text: string }[],
  words: string,
  wordsFirst = false,
): OutboundPart[] {
  const parts: OutboundPart[] = [];
  const addText = (value: string) => {
    const last = parts.at(-1);
    if (last?.type === "text") {
      last.value = `${last.value}\n\n${value}`;
    } else {
      parts.push({ type: "text", value });
    }
  };
  if (wordsFirst) {
    addText(words);
  }
  for (const card of cards) {
    if (card.photo !== null) {
      parts.push({ type: "media", url: card.photo });
    }
    addText(card.text);
  }
  if (!wordsFirst) {
    addText(words);
  }
  if (parts.length > MOST_PARTS) {
    throw new DefiniteFailure("a text with cars has more parts than the provider takes");
  }
  return parts;
}

/**
 * The words of a text with cars, in the order its parts have: the cards and then the text's
 * words, or the words first. Used for the body sent and the body stored, so both read in the
 * order the buyer sees.
 */
export function inCarOrder(
  cards: readonly { text: string }[],
  words: string,
  wordsFirst = false,
): string {
  const cardWords = cards.map((card) => card.text);
  return (wordsFirst ? [words, ...cardWords] : [...cardWords, words]).join("\n\n");
}

/**
 * The ZIP code of each row's own search, by search id, read in the buyer's scope: the estimate
 * on a card is for the place the buyer searched from (docs/estimate.md, "The card and the tool").
 */
async function searchZips(
  tx: Tx,
  rows: readonly Pick<ListingRow, "searchId">[],
): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((row) => row.searchId))];
  if (ids.length === 0) {
    return new Map();
  }
  const found = await tx
    .select({ id: searches.id, postalCode: searches.postalCode })
    .from(searches)
    .where(inArray(searches.id, ids));
  return new Map(found.map((search) => [search.id, search.postalCode]));
}

/**
 * Wraps the work done before a provider is reached. Whatever goes wrong there, nothing has
 * gone out, so it is a definite failure and never "unknown".
 */
async function beforeSending<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof DefiniteFailure) {
      throw error;
    }
    throw new DefiniteFailure(safeErrorText(error));
  }
}

/**
 * Runs the call to a provider. A provider's error can echo what it was sent, so the
 * secrets that went into this send are removed from the error before it is passed on
 * and stored.
 */
async function atProvider<T>(secrets: string[], work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A provider that never answers must not hold a run for ever. After this long the
  // outcome is unknown: the request may still go through, so it is not tried again.
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("the provider did not answer in time")),
      PROVIDER_TIMEOUT_MS,
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([work(), tooLong]);
  } catch (error) {
    const text = safeErrorText(error, secrets);
    // A refusal because the recipient opted out keeps its kind, so the outbox can tell it apart,
    // and a definite failure keeps the adapter's word that it was ours.
    // The pictures the send uploaded go with it, so that the outbox deletes them.
    throw withUploads(
      error instanceof RecipientOptedOut
        ? new RecipientOptedOut(text, error.status, error.code)
        : error instanceof DefiniteFailure
          ? new DefiniteFailure(text, {
              failureCode: error.failureCode,
              accountRefused: error.accountRefused,
            })
          : new Error(text),
      uploadsOf(error),
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The condition a refund's outcome is written under: the action is still `sending` under the
 * claim this worker made (its claim time unchanged), so a worker that was too late, whose action
 * the sweep of stuck sends has already settled, writes nothing (docs/pass.md, rule 12). Every other
 * kind of action is written as before.
 */
function stillClaimed(claimed: ActionRow) {
  return claimed.kind === "refund.make" || claimed.kind === "refund.repair_job"
    ? and(eq(actions.status, "sending"), eq(actions.updatedAt, claimed.updatedAt))
    : undefined;
}

/** An approved action that has waited this long without being sent is too old to send. */
const STALE_APPROVED_MS = 6 * 60 * 60_000;
export const STALE_REASON = "it waited too long to be sent";
/** How long a provider may take to answer one request. */
const PROVIDER_TIMEOUT_MS = 60_000;

/** The text that tells the buyer a payment failed or could not be confirmed. Written by code. */
function noticeText(outcome: "failed" | "unknown", who: string): string {
  return outcome === "unknown"
    ? `I tried to pay ${who}, but I could not confirm the payment went through. I have not tried again.`
    : `I could not pay ${who}. No money moved.`;
}

/**
 * The action record. Rules it enforces:
 *  - every outgoing action is written down, with one key, before it is sent;
 *  - an action goes out only from the "approved" state, and only once;
 *  - when a send's outcome is unknown it is not tried again. The customer is told, and the
 *    notice is written in the same step that marks the outcome, so it cannot be lost.
 */
export class Outbox {
  constructor(private readonly deps: OutboxDeps) {}

  /** The outbox's own clock, which the dealer channel counts a thread's day by. */
  now(): Date {
    return this.deps.clock.now();
  }

  /** Writes the action down. Recording the same key twice returns the first record. */
  async record(tx: Tx, input: NewAction): Promise<{ action: ActionRow; created: boolean }> {
    if (input.status === "approved" && typeof input.grant?.reason !== "string") {
      throw new Error("an action can be recorded as approved only with a grant from policy");
    }
    // An email to a dealer is approved only with the grant made for one, and that grant
    // approves nothing else (docs/dealers.md, rule 2).
    if (
      input.status === "approved" &&
      (input.kind === "email.send") !== isDealerEmailGrant(input.grant)
    ) {
      throw new Error(
        "an email to a dealer is recorded as approved only with its own grant, and that grant only for one",
      );
    }
    // And with the grant made for its own kind: a run's reply (no codeKind) with a reply's, and
    // each of code's own emails with the grant of its kind, so a first email is never approved by
    // a reply's facts, nor a reply by a first email's.
    if (input.status === "approved" && input.kind === "email.send") {
      // An email that waits for the buyer's YES is never recorded approved: it is recorded waiting
      // and approved by approveWaitingEmail with the grant of the YES (the database refuses too).
      const wanted = dealerEmailGrantKindFor(input.payload);
      if (wanted === "buyer_yes" || dealerEmailGrantKind(input.grant) !== wanted) {
        throw new Error(
          "an email to a dealer is recorded as approved only with the grant made for its own kind",
        );
      }
    }
    // And a refund of a pass only with the grant made for one (docs/pass.md, rule 12).
    if (
      input.status === "approved" &&
      (input.kind === "refund.make") !== isPassRefundGrant(input.grant)
    ) {
      throw new Error(
        "a refund is recorded as approved only with its own grant, and that grant only for one",
      );
    }
    // Step 4: and a repair job's refund only with the grant made for one (docs/repair-job.md).
    if (
      input.status === "approved" &&
      (input.kind === "refund.repair_job") !== isRepairJobRefundGrant(input.grant)
    ) {
      throw new Error(
        "a repair job's refund is recorded as approved only with its own grant, and that grant only for one",
      );
    }
    // A text to a dealer only with the grant made for one, and never a first one recorded approved:
    // that waits for the buyer's YES and is approved by approveWaitingDealerText (docs/reaching.md).
    if (
      input.status === "approved" &&
      ((input.kind === "dealer_text.send") !== isDealerTextGrant(input.grant) ||
        (input.kind === "dealer_text.send" && dealerTextGrantKind(input.grant) !== "answer"))
    ) {
      throw new Error(
        "a text to a dealer is recorded as approved only with its own grant, and that grant only for one",
      );
    }
    const now = this.deps.clock.now();
    const [created] = await tx
      .insert(actions)
      .values({
        customerId: input.customerId,
        runId: input.runId,
        kind: input.kind,
        idempotencyKey: input.idempotencyKey,
        payload: input.payload,
        status: input.status,
        policyReason: input.status === "approved" ? input.grant.reason : input.reason,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: actions.idempotencyKey })
      .returning();
    if (created) {
      return { action: created, created: true };
    }
    const existing = await this.findByKey(tx, input.idempotencyKey);
    if (!existing) {
      throw new Error("an action with this key exists but is not visible in this scope");
    }
    return { action: existing, created: false };
  }

  /**
   * Approves a first text to a dealer that waited for the buyer's YES (docs/reaching.md), only with
   * the grant allowBuyerApprovedText made, and only while it is still waiting. Called by the owner in
   * the transaction that records the ask answered yes (src/reaching/asks.ts). True when it moved.
   */
  async approveWaitingDealerText(tx: Tx, actionId: string, grant: Grant): Promise<boolean> {
    if (dealerTextGrantKind(grant) !== "buyer_yes") {
      throw new Error("a text that waited for the buyer's YES is approved only with that grant");
    }
    const [row] = await tx
      .update(actions)
      .set({ status: "approved", policyReason: grant.reason, updatedAt: this.deps.clock.now() })
      .where(
        and(
          eq(actions.id, actionId),
          eq(actions.kind, "dealer_text.send"),
          eq(actions.status, "awaiting_approval"),
        ),
      )
      .returning({ id: actions.id });
    return row !== undefined;
  }

  /**
   * Approves an email to a dealer that waited for the buyer's YES (docs/dealers.md, "Negotiation"),
   * only with the grant allowBuyerApprovedEmail made, and only while it is still waiting. Called by
   * the owner in the transaction that records the ask answered yes (src/dealers/reply-asks.ts); the
   * database refuses it to every other role and without that yes. True when it moved.
   */
  async approveWaitingEmail(tx: Tx, actionId: string, grant: Grant): Promise<boolean> {
    if (dealerEmailGrantKind(grant) !== "buyer_yes") {
      throw new Error("an email that waited for the buyer's YES is approved only with that grant");
    }
    const [row] = await tx
      .update(actions)
      .set({ status: "approved", policyReason: grant.reason, updatedAt: this.deps.clock.now() })
      .where(
        and(
          eq(actions.id, actionId),
          eq(actions.kind, "email.send"),
          eq(actions.status, "awaiting_approval"),
          sql`${actions.payload} ? 'askKind'`,
        ),
      )
      .returning({ id: actions.id });
    return row !== undefined;
  }

  async findByKey(tx: Tx, key: string): Promise<ActionRow | undefined> {
    const [row] = await tx.select().from(actions).where(eq(actions.idempotencyKey, key)).limit(1);
    return row;
  }

  /**
   * Withdraws an action that is still waiting for the buyer's approval. Nothing went out, so there
   * is nothing to tell the buyer. Returns false if it was no longer waiting, for example because
   * the buyer approved it a moment ago.
   */
  async cancelWaiting(tx: Tx, actionId: string, reason: string): Promise<boolean> {
    const [row] = await tx
      .update(actions)
      .set({ status: "cancelled", error: reason, updatedAt: this.deps.clock.now() })
      .where(and(eq(actions.id, actionId), eq(actions.status, "awaiting_approval")))
      .returning({ id: actions.id });
    return row !== undefined;
  }

  /**
   * Sends one approved action. Safe to call twice: the second call finds nothing to claim.
   *
   * An action that has been approved for too long is not sent, whoever asks: a late queue,
   * a retry or housekeeping. It is marked failed and the buyer is told.
   *
   * A text tagged `unasked` is not sent, whoever asks, when the buyer has turned unasked
   * texts off or it is their quiet hours at this moment. It is marked failed with a fixed
   * reason (UNASKED_HELD), raises no notice, and settles nothing: whatever it carried waits
   * for the next check or timer.
   */
  async dispatch(scope: Scope, actionId: string): Promise<DispatchResult> {
    return this.dispatchKnowing(scope, actionId, undefined);
  }

  /**
   * `dispatch`, knowing the key of the one text a closing buyer may still be sent (their
   * deletion's last text, docs/deletion.md) once it has been looked up. It is looked up only for a
   * buyer the claim finds closing, read as the owner since the run role has no right on
   * deletions: an ordinary buyer's dispatch makes no owner read at all.
   */
  private async dispatchKnowing(
    scope: Scope,
    actionId: string,
    closingText: { key: string | undefined } | undefined,
  ): Promise<DispatchResult> {
    const claim = await scope.run(async (tx) => {
      // Here, in the one step that claims an action, so that no path can send around it: a
      // direct send, the sweep of approved actions and a retry all come through. The run role
      // may read closing_at.
      if (await isClosing(tx, scope.customerId)) {
        if (closingText === undefined) {
          return { closingNeedsKey: true as const };
        }
        const closing = await this.holdClosing(tx, actionId, closingText.key);
        if (closing) {
          return { held: closing };
        }
      }
      const held = await this.holdUnasked(tx, scope.customerId, actionId);
      if (held) {
        return { held };
      }
      const timerHeld = await this.holdPassTimer(tx, actionId);
      if (timerHeld) {
        return { held: timerHeld };
      }
      const approvalHeld = await this.holdApprovalByItself(tx, scope.customerId, actionId);
      if (approvalHeld) {
        return { held: approvalHeld };
      }
      const money = await this.holdPassNotice(tx, scope.customerId, actionId);
      if (money === "wait") {
        return { waiting: true as const };
      }
      if (money) {
        return { held: money };
      }
      const heldEmail = await this.holdDealerEmail(tx, scope.customerId, actionId);
      if (heldEmail) {
        return { held: heldEmail };
      }
      const heldMail = await this.holdMail(tx, scope.customerId, actionId);
      if (heldMail) {
        return { held: heldMail };
      }
      const heldText = await this.holdDealerText(tx, scope.customerId, actionId);
      if (heldText) {
        return { held: heldText };
      }
      // Read now, after the holds above have taken the buyer's lock where they needed it: a
      // dispatch that waited for the lock must not judge the six hours by when it began.
      const now = this.deps.clock.now();
      const tooOld = new Date(now.getTime() - STALE_APPROVED_MS);
      const [fresh] = await tx
        .update(actions)
        .set({ status: "sending", updatedAt: now })
        .where(
          and(
            eq(actions.id, actionId),
            eq(actions.status, "approved"),
            // A money notice is never dropped for its wait (docs/pass.md, rule 14): it is held
            // through quiet hours however long they, or an outage, last. Nor is the buyer's tap on
            // a plan of first emails: releasing it sends nothing to anyone, and the release itself
            // asks that the pass is still live, so a tap the server was down for is never lost.
            or(
              gt(actions.updatedAt, tooOld),
              sql`${actions.payload} ? 'passNotice'`,
              eq(actions.kind, "outreach.start"),
            ),
          ),
        )
        .returning();
      if (fresh) {
        return { claimed: fresh };
      }
      // Nothing fresh to claim. If it is still approved, it has waited too long.
      await lockCustomer(tx, scope.customerId);
      const [stale] = await tx
        .update(actions)
        .set({ status: "failed", error: STALE_REASON, updatedAt: now })
        .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
        .returning();
      if (!stale) {
        return undefined;
      }
      return { expired: true as const, notice: await this.settleFailure(tx, stale, "failed") };
    });
    if (!claim) {
      return { status: "skipped" };
    }
    if ("closingNeedsKey" in claim) {
      // Nothing was changed: the claim is asked again with the key, which can only have come to
      // exist since the door closed, never gone away while the deletion is unfinished.
      const key = await systemRun(this.deps.db, (tx) => closingTextKey(tx, scope.customerId));
      return this.dispatchKnowing(scope, actionId, { key });
    }
    if ("waiting" in claim) {
      // A billing notice in the buyer's quiet hours: left approved for the sweep to send later.
      return { status: "skipped" };
    }
    if (claim.held !== undefined) {
      if (claim.held === DEALER_EMAIL_HELD.off) {
        // The channel being off is ours; every other hold is the pass's, the thread's or the
        // dealer's, and carries no code (docs/pass.md).
        await this.recordFailureCode(actionId, "channel_off");
      }
      return { status: "failed", error: claim.held };
    }
    if ("expired" in claim) {
      // For an email to a dealer, a failure of ours: it waited unsent (docs/pass.md).
      await this.recordFailureCode(actionId, "waited_too_long");
      const told = claim.notice ? await this.dispatch(scope, claim.notice.id) : undefined;
      return { status: "failed", error: STALE_REASON, ...(told ? { notice: told.status } : {}) };
    }
    const claimed = claim.claimed;

    let sent: Sent;
    try {
      sent = await this.send(scope, claimed);
    } catch (error) {
      const message = safeErrorText(error);
      const status = error instanceof DefiniteFailure ? "failed" : "unknown";
      // Written down before the outcome is marked, so that no picture the send uploaded is lost
      // to a crash between the two (docs/listings.md, "Photos sent as bytes").
      const uploads = uploadsOf(error);
      await this.keepUploads(claimed.id, uploads, undefined);
      if (claimed.kind === "email.send") {
        // Its receipt says what became of it; one left sending is taken as unknown later.
        await settleEmailReceipt(this.deps.db, { actionId: claimed.id, state: status }).catch(
          () => {
            console.warn(`outbox: email ${claimed.id}: its receipt is left as sending`);
          },
        );
      }
      if (claimed.kind === "email.send") {
        // An email to a dealer: its outcome, the code that says a failure is ours, its time and the
        // owner's fault in one owner transaction, so a crash keeps all of them or none of them
        // (what a refund for a failure of ours counts by, docs/pass.md). It raises no text.
        await this.settleDealerEmailFailure(claimed, status, message, error);
        if (status === "unknown") {
          await this.acceptanceSettled(claimed);
        }
        return { status, error: message };
      }
      // One step: mark the outcome and write the notice. A crash cannot separate them.
      const { notice, offHere } = await scope.run(async (tx) => {
        await lockCustomer(tx, claimed.customerId);
        await tx
          .update(actions)
          .set({ status, error: message, updatedAt: this.deps.clock.now() })
          .where(and(eq(actions.id, claimed.id), stillClaimed(claimed)));
        // Read only for the log line below, under the same lock.
        const [buyer] =
          error instanceof RecipientOptedOut
            ? await tx
                .select({ offAt: customers.unaskedOffAt })
                .from(customers)
                .where(eq(customers.id, claimed.customerId))
                .limit(1)
            : [];
        return {
          notice: await this.settleFailure(tx, claimed, status),
          offHere: Boolean(buyer?.offAt),
        };
      });
      // The pictures in no request that went out are deleted now that the outcome is known.
      await this.deleteUnusedUploads(uploads);
      if (status === "failed" && error instanceof DefiniteFailure && error.failureCode) {
        // The adapter's own word that the failure is ours, beside the words for an email to a
        // dealer, written by the owner (docs/pass.md); and, when the provider refused the whole
        // account, the owner's fault in the same step (docs/owner.md).
        await this.recordFailureCode(claimed.id, error.failureCode, error.accountRefused);
      }
      if (error instanceof RecipientOptedOut) {
        const confirmation =
          MessagePayload.safeParse(claimed.payload).data?.confirmsOptOut === true;
        // The action's own id and fixed words: nothing the provider or the buyer wrote.
        console.warn(
          `outbox: text ${claimed.id} ${
            confirmation
              ? OPTED_OUT_AT_PROVIDER.confirmation
              : offHere
                ? OPTED_OUT_AT_PROVIDER.knownHere
                : OPTED_OUT_AT_PROVIDER.unknownHere
          }`,
        );
      }
      // The caller is told what became of the notice. If it could not be confirmed either,
      // a run must stop texting the buyer, the same as after any text that could not be confirmed.
      const told = notice ? await this.dispatch(scope, notice.id) : undefined;
      return {
        status,
        error: message,
        ...(told ? { notice: told.status } : {}),
        ...(error instanceof RecipientOptedOut ? { optedOut: true as const } : {}),
      };
    }

    // Written down before the mark, as after a failure above, with the provider's id for the text.
    await this.keepUploads(claimed.id, sent.uploads, sent.providerRef);
    // One step: the mark "sent", what the send changed and the text that tells the buyer.
    // The mark goes first, so that what the send changed can rest on it: a search is made
    // active only once its read-back is recorded as sent, and the database checks that.
    const followUp = await scope.run(async (tx) => {
      await tx
        .update(actions)
        .set({
          status: "sent",
          providerRef: sent.providerRef,
          sentAt: this.deps.clock.now(),
          updatedAt: this.deps.clock.now(),
          ...(sent.note ? { error: sent.note } : {}),
        })
        .where(and(eq(actions.id, claimed.id), stillClaimed(claimed)));
      return sent.finalize?.(tx);
    });
    if (sent.note) {
      // The action's own id and the fixed note: nothing the provider or the buyer wrote.
      console.warn(`outbox: text ${claimed.id} ${sent.note}`);
    }
    await this.deleteUnusedUploads(sent.uploads);
    if (sent.chatHealth && this.deps.onChatHealth) {
      // After the mark: the reading is about the chat, and a send that went out stays sent
      // whatever becomes of it. The next reading, by webhook or send, brings it up to date.
      await this.deps
        .onChatHealth({ customerId: claimed.customerId, ...sent.chatHealth })
        .catch(() => {
          console.warn(`outbox: text ${claimed.id}: the chat's health it carried was not recorded`);
        });
    }
    if (claimed.kind === "email.send") {
      const at = sent.providerRef.indexOf(":");
      await settleEmailReceipt(this.deps.db, {
        actionId: claimed.id,
        state: "sent",
        providerRef: sent.providerRef.slice(at + 1),
      }).catch(() => {
        console.warn(`outbox: email ${claimed.id}: its receipt is left as sending`);
      });
    }
    if (claimed.kind === "email.send" && this.deps.onDealerEmailSent) {
      // A report about this email that came before its row was stored is applied now. If this
      // fails, housekeeping applies it at its next pass.
      await this.deps.onDealerEmailSent(sent.providerRef).catch(() => {
        console.warn(`outbox: email ${claimed.id}: reports held for it are left to housekeeping`);
      });
    }
    if (
      claimed.kind === "email.send" &&
      DealerEmailPayload.safeParse(claimed.payload).data?.asksFuture === true
    ) {
      // A reply that asked the dealer about future requests counts as asking only now that it is
      // recorded as sent, as the owner; a failed or unknown send marks nothing (docs/dealers.md,
      // "A dealer's run"). If this fails, the sent email itself keeps the dealer from being asked
      // again (futureQuestionDue counts it), but a yes in its thread is not taken.
      await markFutureQuestionSent(this.deps.db, {
        customerId: claimed.customerId,
        actionId: claimed.id,
      }).catch(() => {
        console.warn(`outbox: email ${claimed.id}: its question about future requests is unmarked`);
      });
    }
    await this.acceptanceSettled(claimed);
    // If this send does not happen now, housekeeping sends the recorded text later.
    const told = followUp ? await this.dispatch(scope, followUp.id) : undefined;
    // What became of the one text about this action.
    const notice = told?.status;
    return {
      status: "sent",
      providerRef: sent.providerRef,
      ...(notice ? { notice } : {}),
    };
  }

  /**
   * Records that a text the provider had taken did not reach the buyer, by the reference the
   * provider gave when it took it. The action is not rewritten: it went out, once, and
   * stays "sent". What changes is what the next run is told: the text is listed as one
   * that did not go through. Says whether a text of ours had that reference.
   *
   * A reference is one provider's own, so the text is found by both: only an action whose
   * stored outgoing message carries this provider's name with this reference is marked.
   */
  async markUndelivered(provider: string, providerRef: string): Promise<boolean> {
    const marked = await systemRun(this.deps.db, (tx) =>
      tx
        .update(actions)
        .set({ undeliveredAt: this.deps.clock.now() })
        .where(
          and(
            eq(actions.kind, "message.send"),
            eq(actions.status, "sent"),
            eq(actions.providerRef, providerRef),
            isNull(actions.undeliveredAt),
            sql`exists (select 1 from ${messages} where ${messages.customerId} = ${actions.customerId} and ${messages.direction} = 'out' and ${messages.externalId} = ${`${provider}:${providerRef}`})`,
          ),
        )
        .returning({ id: actions.id }),
    );
    return marked.length > 0;
  }

  /**
   * Writes down the pictures a send uploaded to the texting provider (docs/listings.md, "Photos
   * sent as bytes"), as the owner: those in no request that went out are due at once; those in
   * the request that went out, or may have, with the provider's id for the text when it took it,
   * are due PICTURE_UPLOAD_KEEP_HOURS from now, or earlier when the provider reports the text
   * delivered or failed (markPicturesDue). An id already written is left as it is. Never throws:
   * a failure is logged in fixed words, and the pictures it names are then kept at the provider.
   */
  private async keepUploads(
    actionId: string,
    uploads: SendUploads | undefined,
    messageRef: string | undefined,
  ): Promise<void> {
    if (!uploads || uploads.used.length + uploads.unused.length === 0) {
      return;
    }
    const now = this.deps.clock.now();
    const later = new Date(now.getTime() + PICTURE_UPLOAD_KEEP_HOURS * 3_600_000);
    const rows = [
      ...uploads.used.map((attachmentId) => ({
        attachmentId,
        actionId,
        messageRef: messageRef ?? null,
        dueAt: later,
      })),
      ...uploads.unused.map((attachmentId) => ({ attachmentId, actionId, dueAt: now })),
    ];
    try {
      await systemRun(this.deps.db, (tx) =>
        tx.insert(pictureUploads).values(rows).onConflictDoNothing(),
      );
    } catch {
      console.warn(`outbox: text ${actionId}: ${PICTURE_UPLOADS_NOT_KEPT}`);
    }
  }

  /** Deletes now the pictures of a send that went out in no request (keepUploads wrote them). */
  private async deleteUnusedUploads(uploads: SendUploads | undefined): Promise<void> {
    if (uploads && uploads.unused.length > 0) {
      await this.deletePictureUploads({ only: uploads.unused });
    }
  }

  /**
   * Makes due now the pictures of the text the texting provider has this id for, once it reports
   * the text delivered or failed for good (src/http/app.ts, onMessageSettled), and deletes them.
   * Says how many were deleted. A report that comes before the pictures were written down finds
   * none, and they wait for their PICTURE_UPLOAD_KEEP_HOURS.
   */
  async markPicturesDue(messageRef: string): Promise<number> {
    const due = await systemRun(this.deps.db, (tx) =>
      tx
        .update(pictureUploads)
        .set({ dueAt: this.deps.clock.now() })
        .where(and(eq(pictureUploads.messageRef, messageRef), isNull(pictureUploads.claimedAt)))
        .returning({ attachmentId: pictureUploads.attachmentId }),
    );
    if (due.length === 0) {
      return 0;
    }
    return this.deletePictureUploads({ only: due.map((row) => row.attachmentId) });
  }

  /**
   * Deletes at the texting provider the pictures that are due: those named in `only`, or else the
   * oldest due, at most PICTURE_DELETES_PER_PASS. Each row is claimed in one statement before its
   * one request, so no two servers ask about one picture and none is ever asked twice, whatever
   * came of it: deleted, or found gone already, removes its row; refused or unknown keeps the row
   * with its outcome and our fixed words (pictureDeleteNote) for PICTURE_UPLOAD_RECORD_DAYS and logs
   * one line for the owner. Without `only`, it also removes the rows kept that long. Says how
   * many pictures were deleted or found gone. Never throws.
   */
  async deletePictureUploads(
    options: { only?: readonly string[]; onProgress?: () => void } = {},
  ): Promise<number> {
    const adapter = this.deps.adapters.messaging;
    if (!adapter.deleteUpload) {
      return 0;
    }
    if (options.only !== undefined && options.only.length === 0) {
      return 0;
    }
    const remove = adapter.deleteUpload.bind(adapter);
    const now = this.deps.clock.now();
    let claimed: string[];
    try {
      claimed = await systemRun(this.deps.db, async (tx) => {
        if (options.only === undefined) {
          await tx
            .delete(pictureUploads)
            .where(
              and(
                isNotNull(pictureUploads.claimedAt),
                lt(
                  pictureUploads.claimedAt,
                  new Date(now.getTime() - PICTURE_UPLOAD_RECORD_DAYS * 86_400_000),
                ),
              ),
            );
        }
        const candidates = tx
          .select({ attachmentId: pictureUploads.attachmentId })
          .from(pictureUploads)
          .where(
            and(
              isNull(pictureUploads.claimedAt),
              lte(pictureUploads.dueAt, now),
              ...(options.only !== undefined
                ? [inArray(pictureUploads.attachmentId, [...options.only])]
                : []),
            ),
          )
          .orderBy(asc(pictureUploads.dueAt))
          .limit(PICTURE_DELETES_PER_PASS)
          .for("update", { skipLocked: true });
        const rows = await tx
          .update(pictureUploads)
          .set({ claimedAt: now })
          .where(
            and(inArray(pictureUploads.attachmentId, candidates), isNull(pictureUploads.claimedAt)),
          )
          .returning({ attachmentId: pictureUploads.attachmentId });
        return rows.map((row) => row.attachmentId);
      });
    } catch {
      console.warn(`outbox: ${PICTURE_UPLOADS_NOT_CLAIMED}`);
      return 0;
    }
    let done = 0;
    const queue = [...claimed];
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        const result = await remove(id).catch((): UploadDeletion => ({ outcome: "unknown" }));
        try {
          if (result.outcome === "deleted" || result.outcome === "gone") {
            await systemRun(this.deps.db, (tx) =>
              tx.delete(pictureUploads).where(eq(pictureUploads.attachmentId, id)),
            );
            done += 1;
          } else {
            const note = pictureDeleteNote(result);
            await systemRun(this.deps.db, (tx) =>
              tx
                .update(pictureUploads)
                .set({ outcome: result.outcome, note })
                .where(eq(pictureUploads.attachmentId, id)),
            );
            // The provider's id for the picture and our fixed words: nothing of a buyer's.
            console.warn(`outbox: picture ${id} at the texting provider: ${note}`);
          }
        } catch {
          console.warn(`outbox: picture ${id}: ${PICTURE_OUTCOME_NOT_KEPT}`);
        }
        tellProgress(options.onProgress);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(PICTURE_DELETES_AT_ONCE, claimed.length) }, worker),
    );
    return done;
  }

  /**
   * Records what the email provider reported about an email to a dealer that it had taken: a
   * bounce or a complaint, by the provider's reference for the send. The action is not rewritten:
   * it went out, once, and stays "sent". The stored email is marked, once; a later report about
   * the same email changes nothing. Says whether an email of ours had that reference. Runs as the
   * owner role, since no run may change a stored email.
   *
   * Acting on it (never writing to that address again, telling the run that owns the thread) is
   * the next piece's: it reads dealer_emails.delivery.
   */
  async markEmailDelivery(
    provider: string,
    providerRef: string,
    kind: "bounce" | "complaint",
  ): Promise<boolean> {
    const marked = await systemRun(this.deps.db, (tx) =>
      tx
        .update(dealerEmails)
        .set({ delivery: kind === "bounce" ? "bounced" : "complained" })
        .where(
          and(
            eq(dealerEmails.direction, "out"),
            eq(dealerEmails.providerRef, `${provider}:${providerRef}`),
            isNull(dealerEmails.delivery),
          ),
        )
        .returning({ id: dealerEmails.id }),
    );
    return marked.length > 0;
  }

  /**
   * Shares the line's contact card into the buyer's chat, once for a customer, and then sends the
   * one fixed line. Called when a run started by the buyer's own text has ended, so the reply to
   * that text has had its turn first. Nothing happens unless all of these hold: a card is
   * set up for the line, policy grants it for this kind of run, the thread is iMessage,
   * the provider's id for the chat is known, a text of ours is recorded as sent in that
   * thread (the provider shares a card only into a chat the line has written in), and no
   * share was ever recorded for the buyer. When one of them fails nothing is written down, so
   * a later text of the buyer's can still bring the card.
   *
   * The share is an action like any other: recorded once with a key before it is sent,
   * and never tried again when its outcome is unknown. The line is written down only in
   * the step that marks the share as sent, so a share that failed sends no line.
   */
  async shareContactCard(
    scope: Scope,
    input: { trust: Trust; conversationId: string; runId?: string | undefined },
  ): Promise<DispatchResult> {
    const grant = allowContactCard(input.trust);
    if (!this.deps.contactCard || !grant) {
      return { status: "skipped" };
    }
    const key = idempotencyKey("contact-card", scope.customerId);
    const recorded = await scope.run(async (tx) => {
      await lockCustomer(tx, scope.customerId);
      if (await this.findByKey(tx, key)) {
        return undefined;
      }
      const [thread] = await tx
        .select({ channel: conversations.channel, chatId: conversations.providerChatId })
        .from(conversations)
        .where(eq(conversations.id, input.conversationId))
        .limit(1);
      if (thread?.channel !== "imessage" || !thread.chatId) {
        return undefined;
      }
      const [written] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(eq(messages.conversationId, input.conversationId), eq(messages.direction, "out")),
        )
        .limit(1);
      if (!written) {
        return undefined;
      }
      const { action, created } = await this.record(tx, {
        customerId: scope.customerId,
        runId: input.runId,
        kind: "contact.share",
        idempotencyKey: key,
        payload: { conversationId: input.conversationId, chatId: thread.chatId },
        status: "approved",
        grant,
      });
      return created ? action : undefined;
    });
    return recorded ? this.dispatch(scope, recorded.id) : { status: "skipped" };
  }

  /**
   * Writes why a failed email to a dealer is a failure of ours, and when, as the owner: what a
   * refund for a failure of ours rests on is never the run role's to write (docs/pass.md, Sol's
   * finding 6). Only on a failed email.send with no code yet; anything else is left as it is.
   *
   * With `accountRefused`, the provider refused for the whole account (DefiniteFailure), and the
   * owner is told in the same transaction: dealer_mail_refused, about the UTC day, so once a day
   * however many emails the refusal fails. Nothing of the email, its thread, its dealer or its
   * buyer goes with it.
   */
  private async recordFailureCode(
    actionId: string,
    code: OurFailureCode,
    accountRefused = false,
  ): Promise<void> {
    const now = this.deps.clock.now();
    await systemRun(this.deps.db, async (tx) => {
      const settled = await tx
        .update(actions)
        .set({ failureCode: code, failureAt: now })
        .where(
          and(
            eq(actions.id, actionId),
            eq(actions.kind, "email.send"),
            eq(actions.status, "failed"),
            isNull(actions.failureCode),
          ),
        )
        .returning({ id: actions.id });
      if (accountRefused && settled.length > 0) {
        await tellOwner(tx, {
          fault: "dealer_mail_refused",
          about: now.toISOString().slice(0, 10),
        });
      }
    });
  }

  /**
   * After an acceptance email (askKind "accept") is recorded as sent or as unknown, writes its row of
   * pass_acceptances, as the owner under the buyer's lock (recordAcceptance, which writes nothing for
   * any other email, or twice). If this fails the pass stays locked all the same, since an acceptance
   * email sent or unknown with no row locks it (lockOf), and the buyer's gate writes the row when it
   * answers.
   */
  private async acceptanceSettled(
    email: Pick<ActionRow, "id" | "customerId" | "kind" | "payload">,
  ): Promise<void> {
    if (
      email.kind !== "email.send" ||
      DealerEmailPayload.safeParse(email.payload).data?.askKind !== "accept"
    ) {
      return;
    }
    await systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, email.customerId);
      await recordAcceptance(tx, {
        customerId: email.customerId,
        actionId: email.id,
        at: this.deps.clock.now(),
      });
    }).catch(() => {
      console.warn(`outbox: email ${email.id}: its acceptance is left for the buyer's gate`);
    });
  }

  /**
   * Settles an email to a dealer whose send failed or ended unknown, in one transaction as the
   * owner under the buyer's lock: the status and its words, and for a definite refusal the adapter
   * marked as ours, its code and time (actions.failure_code, failure_at), with the owner's
   * dealer_mail_refused when the provider refused the whole account. Only while the email is still
   * this worker's claim (sending, as the claim left it): one a sweep has since taken for unknown is
   * left as it is. Nothing of it raises a text to the buyer (recordNotice).
   */
  private async settleDealerEmailFailure(
    claimed: ActionRow,
    status: "failed" | "unknown",
    message: string,
    error: unknown,
  ): Promise<void> {
    const ours =
      status === "failed" && error instanceof DefiniteFailure ? error.failureCode : undefined;
    await systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, claimed.customerId);
      const now = this.deps.clock.now();
      const settled = await tx
        .update(actions)
        .set({
          status,
          error: message,
          updatedAt: now,
          ...(ours ? { failureCode: ours, failureAt: now } : {}),
        })
        .where(
          and(
            eq(actions.id, claimed.id),
            eq(actions.customerId, claimed.customerId),
            eq(actions.status, "sending"),
            eq(actions.updatedAt, claimed.updatedAt),
          ),
        )
        .returning({ id: actions.id });
      if (ours && settled.length > 0 && (error as DefiniteFailure).accountRefused) {
        await tellOwner(tx, {
          fault: "dealer_mail_refused",
          about: now.toISOString().slice(0, 10),
        });
      }
    });
  }

  /**
   * Finds actions left in "sending" by a crash and marks them unknown. They are not sent
   * again. Each customer is told. Runs across customers, so the search uses the system scope.
   */
  async sweepStuck(olderThanMinutes = 10): Promise<number> {
    const now = this.deps.clock.now();
    const cutoff = new Date(now.getTime() - olderThanMinutes * 60_000);
    const stuck = await systemRun(this.deps.db, (tx) =>
      tx
        .select({
          id: actions.id,
          customerId: actions.customerId,
          kind: actions.kind,
          payload: actions.payload,
        })
        .from(actions)
        .where(and(eq(actions.status, "sending"), lt(actions.updatedAt, cutoff))),
    );
    let swept = 0;
    for (const row of eachWithProgress(stuck, this.deps.onProgress)) {
      const scope = customerScope(this.deps.db, row.customerId);
      const outcome = await scope.run(async (tx) => {
        const [marked] = await tx
          .update(actions)
          .set({ status: "unknown", error: "no result was recorded", updatedAt: now })
          .where(and(eq(actions.id, row.id), eq(actions.status, "sending")))
          .returning();
        if (!marked) {
          return undefined;
        }
        return { notice: await this.settleFailure(tx, marked, "unknown") };
      });
      if (outcome) {
        swept += 1;
        await this.acceptanceSettled({
          id: row.id,
          customerId: row.customerId,
          kind: row.kind,
          payload: row.payload,
        });
        if (outcome.notice) {
          await this.dispatch(scope, outcome.notice.id);
        }
      }
    }
    return swept;
  }

  /**
   * Sends actions that were approved but never dispatched, such as after a crash between
   * the buyer's tap on an approval link and the send, or between writing a notice and sending it.
   */
  async sweepApproved(olderThanMinutes = 2): Promise<number> {
    const cutoff = new Date(this.deps.clock.now().getTime() - olderThanMinutes * 60_000);
    const waiting = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ id: actions.id, customerId: actions.customerId, kind: actions.kind })
        .from(actions)
        .where(and(eq(actions.status, "approved"), lt(actions.updatedAt, cutoff))),
    );
    let handled = 0;
    for (const row of eachWithProgress(waiting, this.deps.onProgress)) {
      // dispatch sends what is recent and expires what has waited too long.
      const result = await this.dispatch(customerScope(this.deps.db, row.customerId), row.id);
      if (result.status !== "skipped") {
        handled += 1;
      }
    }
    return handled;
  }

  /**
   * Ends an approved action of a buyer whose account is closing unsent, unless it is their
   * deletion's own last text (docs/deletion.md, rule 3), and says why. A closing buyer with no key
   * found is sent nothing. Called in the buyer's scope once the claim has found them closing.
   * Nothing is told: the buyer is being deleted.
   */
  private async holdClosing(
    tx: Tx,
    actionId: string,
    closingText: string | undefined,
  ): Promise<string | undefined> {
    const [ended] = await tx
      .update(actions)
      .set({ status: "failed", error: CLOSING_NOT_SENT, updatedAt: this.deps.clock.now() })
      .where(
        and(
          eq(actions.id, actionId),
          eq(actions.status, "approved"),
          closingText === undefined ? undefined : ne(actions.idempotencyKey, closingText),
        ),
      )
      .returning({ id: actions.id });
    return ended ? CLOSING_NOT_SENT : undefined;
  }

  /**
   * Ends an approved text tagged `unasked` unsent when it may not go now, and says why. Read
   * under the buyer's lock, so that a STOP that has been recorded is seen, and on the clock at
   * this moment: the ten minutes' margin before quiet hours is for recording a text, not for
   * sending one. The clock is read here, after the lock is taken, and not when the dispatch
   * began: a send that began at 8:59:59 and waited for the lock may be claiming after 9. Any
   * other action, and a text that may go, is left as it is.
   */
  private async holdUnasked(
    tx: Tx,
    customerId: string,
    actionId: string,
  ): Promise<string | undefined> {
    const [row] = await tx
      .select({ kind: actions.kind, payload: actions.payload })
      .from(actions)
      .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
      .limit(1);
    if (row?.kind !== "message.send" || row.payload.unasked !== true) {
      return undefined;
    }
    await lockCustomer(tx, customerId);
    const [buyer] = await tx
      .select({ unaskedOffAt: customers.unaskedOffAt, timezone: customers.timezone })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    const now = this.deps.clock.now();
    const timezone = buyer?.timezone ?? DEFAULT_TIMEZONE;
    // The provider's two statuses that hold everything (docs/alerts.md, rule 13), read here as
    // the buyer's own switch is. Not the ladder: a text counted when it was recorded would count
    // itself, and the ladder was asked then.
    const { status } = await storedPacing(tx, customerId);
    const reason =
      !buyer || buyer.unaskedOffAt
        ? UNASKED_HELD.off
        : isQuiet(now, timezone, this.deps.quietHours)
          ? UNASKED_HELD.quiet
          : status === "critical" || status === "opted_out"
            ? UNASKED_HELD.paced
            : // News from a dealer's run has its own cap, counted for the day it is sent.
              row.payload.passNews === true &&
                this.deps.passNewsPerDay !== undefined &&
                (await passNewsToday(tx, { customerId, timezone, now, except: actionId })) >=
                  this.deps.passNewsPerDay
              ? UNASKED_HELD.newsCap
              : undefined;
    if (!reason) {
      return undefined;
    }
    const [ended] = await tx
      .update(actions)
      .set({ status: "failed", error: reason, updatedAt: now })
      .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
      .returning({ id: actions.id });
    return ended ? reason : undefined;
  }

  /**
   * Ends an approved email to the customer unsent when they have since stopped all email but
   * sign-in codes, or stopped its search's alert email, by a link in an email (docs/alerts.md,
   * "Alerts by email"). Read in the claim's own transaction, so a press of the stop link before
   * the claim is never overtaken by an email recorded before it. Quiet hours and the texting
   * provider's pacing are a text's and do not hold an email.
   */
  private async holdMail(
    tx: Tx,
    customerId: string,
    actionId: string,
  ): Promise<string | undefined> {
    const [row] = await tx
      .select({ kind: actions.kind, payload: actions.payload })
      .from(actions)
      .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
      .limit(1);
    if (row?.kind !== "mail.send") {
      return undefined;
    }
    const searchId = typeof row.payload.searchId === "string" ? row.payload.searchId : undefined;
    // Step 4: owner alerts: the kind, so a vehicle's email is held by the stop of vehicle emails.
    const kind = typeof row.payload.kind === "string" ? row.payload.kind : undefined;
    const stop = await mailStopOf(tx, customerId, searchId, kind);
    if (!stop) {
      return undefined;
    }
    const reason = `the email was not sent: ${stop}`;
    const [ended] = await tx
      .update(actions)
      .set({ status: "failed", error: reason, updatedAt: this.deps.clock.now() })
      .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
      .returning({ id: actions.id });
    return ended ? reason : undefined;
  }

  /**
   * Ends an approved text a pass's timer wrote unsent when its moment has gone (docs/pass.md,
   * rule 9): a notice before the end for a pass that is no longer live or whose last moment has
   * passed, and the text after the end past its window. Read in the claim's own transaction.
   */
  private async holdPassTimer(tx: Tx, actionId: string): Promise<string | undefined> {
    const [row] = await tx
      .select({ kind: actions.kind, payload: actions.payload })
      .from(actions)
      .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
      .limit(1);
    const carried =
      row?.kind === "message.send" ? MessagePayload.safeParse(row.payload) : undefined;
    const timer = carried?.success ? carried.data.passTimer : undefined;
    if (!timer) {
      return undefined;
    }
    const now = this.deps.clock.now();
    // On the database's clock, read now, as the pass's own times were written.
    const [pass] = await tx
      .select({
        status: passes.status,
        late: sql<boolean>`clock_timestamp() > ${timer.until}::timestamptz`,
      })
      .from(passes)
      .where(eq(passes.id, timer.passId))
      .limit(1);
    const gone =
      !pass || (timer.kind === "pass_ending" ? pass.status !== "live" : pass.status !== "ended");
    if (!pass?.late && !gone) {
      return undefined;
    }
    const [ended] = await tx
      .update(actions)
      .set({ status: "failed", error: PASS_TIMER_HELD, updatedAt: now })
      .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
      .returning({ id: actions.id });
    return ended ? PASS_TIMER_HELD : undefined;
  }

  /**
   * What an approved text about a pass the buyer did not ask for may do now (docs/pass.md, rule
   * 14), read under the buyer's lock on the clock read now. One no longer true of the pass (a
   * "gone through" notice for a refund since sent back, the live text for a pass that has since
   * ended) is ended with PASS_NOTICE_UNTRUE and never sent. To a buyer who said STOP it is not
   * sent: it is ended with MONEY_NOTICE_HELD and kept for their next text (unless
   * PASS_NOTICES_AFTER_STOP is on, which waits on counsel); and when pacing holds it
   * (passTextsWaitOnPacing) it is kept the same way, ended with MONEY_NOTICE_PACED. In their quiet hours it waits: left
   * approved and sent by the sweep of approved actions once they are over. It is never dropped for
   * its wait: the six hours an approved action may wait do not apply to it.
   */
  private async holdPassNotice(
    tx: Tx,
    customerId: string,
    actionId: string,
  ): Promise<"wait" | string | undefined> {
    const [row] = await tx
      .select({ kind: actions.kind, payload: actions.payload })
      .from(actions)
      .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
      .limit(1);
    const carried =
      row?.kind === "message.send" ? MessagePayload.safeParse(row.payload) : undefined;
    const about = carried?.success ? carried.data.passNotice : undefined;
    if (!about) {
      return undefined;
    }
    await lockCustomer(tx, customerId);
    const [buyer] = await tx
      .select({ timezone: customers.timezone, unaskedOffAt: customers.unaskedOffAt })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    const [pass] = await tx
      .select({
        status: passes.status,
        endReason: passes.endReason,
        endsAt: passes.endsAt,
        refundCase: passes.refundCase,
        refundState: passes.refundState,
        refundReason: passes.refundReason,
        asOf: sql<Date>`clock_timestamp()`.mapWith(passes.endsAt),
      })
      .from(passes)
      .where(eq(passes.id, about.passId))
      .limit(1);
    const now = this.deps.clock.now();
    const end = async (reason: string) => {
      const [ended] = await tx
        .update(actions)
        .set({ status: "failed", error: reason, updatedAt: now })
        .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
        .returning({ id: actions.id });
      return ended ? reason : undefined;
    };
    if (!pass || !passNoticeStillTrue(about.kind, pass, pass.asOf)) {
      return end(PASS_NOTICE_UNTRUE);
    }
    if (buyer?.unaskedOffAt && !this.deps.moneyNoticesAfterStop) {
      return end(MONEY_NOTICE_HELD);
    }
    const timezone = buyer?.timezone ?? DEFAULT_TIMEZONE;
    // Pacing, as newsWaitsOnPacing says, and kept exactly as for STOP.
    if (await this.deps.passTextsWaitOnPacing?.(tx, { customerId, timezone, now })) {
      return end(MONEY_NOTICE_PACED);
    }
    // The live text answers a payment the buyer just made: applied from the provider's delivery or
    // the buyer's own ask, it goes at once at any hour. Found by housekeeping's reconcile (a lost
    // delivery, perhaps a day later), it waits for the morning as the notices about money do.
    if (
      about.kind === "pass_live" &&
      (about.appliedBy === "delivery" || about.appliedBy === "ask")
    ) {
      return undefined;
    }
    return isQuiet(now, timezone, this.deps.quietHours) ? "wait" : undefined;
  }

  /**
   * Ends an approved email to a dealer unsent when it may not go now, and says why: the channel
   * is off, or the Buying Pass does not allow outreach for the buyer at this moment. Asked under
   * the buyer's lock, as holdUnasked asks about an unasked text, so that an email approved while
   * the pass was live is not sent once it is not. Any other action is left as it is.
   */
  private async holdDealerEmail(
    tx: Tx,
    customerId: string,
    actionId: string,
  ): Promise<string | undefined> {
    const [row] = await tx
      .select({ kind: actions.kind, payload: actions.payload, key: actions.idempotencyKey })
      .from(actions)
      .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
      .limit(1);
    if (row?.kind !== "email.send") {
      return undefined;
    }
    // The thread is read here too, in the claim's own transaction: the claim is the cutoff
    // (docs/dealers.md, rule 3), and a thread closed before it holds the email. The locks are
    // taken in the one order (src/dealers/locks.ts): the buyer's, then the thread's dealer's and
    // its address's, so no suppression can commit between this check and this claim's commit.
    const payload = DealerEmailPayload.safeParse(row.payload);
    await lockCustomer(tx, customerId);
    const thread = payload.success ? await threadById(tx, payload.data.threadId) : undefined;
    await lockDealerKeys(tx, { dealerIds: [thread?.dealerId], addresses: [thread?.theirAddress] });
    // The one exception: a closing note goes into a thread its pass's end closed, after that end
    // (docs/dealers.md, "The closing note"). Every other email is held as before.
    const reason =
      payload.data?.codeKind === "closing"
        ? await this.holdClosingNote(tx, thread, row.key)
        : !this.deps.adapters.dealerEmail
          ? DEALER_EMAIL_HELD.off
          : thread?.status !== "open"
            ? DEALER_EMAIL_HELD.closed
            : // A dealer's no and the day's cap are asked again here, in the claim: an email
              // approved before the dealer said no is not sent after it (docs/dealers.md).
              (await isSuppressed(tx, { dealerId: thread.dealerId, address: thread.theirAddress }))
              ? DEALER_EMAIL_HELD.suppressed
              : !(await (this.deps.dealerOutreach ?? noOutreach).mayContact(tx, customerId))
                ? DEALER_EMAIL_HELD.outreach
                : !(await threadStillBound(tx, customerId, thread))
                  ? DEALER_EMAIL_HELD.unbound
                  : (await emailsInDay(tx, {
                        threadId: thread.id,
                        now: this.deps.clock.now(),
                        approved: false,
                        except: actionId,
                      })) >= (this.deps.dealerEmailsPerDay ?? DEALER_EMAILS_PER_DAY_DEFAULT)
                    ? DEALER_EMAIL_HELD.dailyCap
                    : // A follow-up is decided again here: one recorded before the dealer's own
                      // email was stored, or before a run classed a reply, is not sent after it.
                      payload.data?.codeKind === "follow_up" &&
                        (thread.reply !== null || (await dealershipWroteIn(tx, thread)))
                      ? DEALER_EMAIL_HELD.answered
                      : // And no first email or follow-up goes once an accepted quote locks the
                        // pass: both are to a dealer the buyer has not accepted.
                        (payload.data?.codeKind === "follow_up" ||
                            payload.data?.codeKind === "first") &&
                          thread.passId !== null &&
                          (await passLocked(tx, customerId, thread.passId))
                        ? DEALER_EMAIL_HELD.accepted
                        : payload.data?.askKind !== undefined
                          ? await askHold(tx, customerId, actionId)
                          : undefined;
    if (!reason) {
      return undefined;
    }
    const [ended] = await tx
      .update(actions)
      .set({ status: "failed", error: reason, updatedAt: this.deps.clock.now() })
      .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
      .returning({ id: actions.id });
    return ended ? reason : undefined;
  }

  /**
   * Why a closing note may not go now, or undefined when it may: the channel is on; the thread is
   * the buyer's (read in their scope), a dealer's, and closed with no reason of its own, so by its
   * pass's end and by nothing else; the dealer was in conversation (IN_CONVERSATION, the list the
   * recorder uses); the action is the closing note's own for that thread (its key is
   * closingNoteKey's), so nothing but the recorder's note is let in; that pass has ended, less than
   * PASS_CLOSING_NOTE_HOURS ago on the database's clock; and neither the dealer nor its address said
   * no. It asks for no live pass, no open thread and no room in the day's cap: those hold every other
   * email. Under the buyer's, the dealer's and the address's locks, which holdDealerEmail took.
   */
  private async holdClosingNote(
    tx: Tx,
    thread: Awaited<ReturnType<typeof threadById>>,
    key: string,
  ): Promise<string | undefined> {
    if (!this.deps.adapters.dealerEmail) {
      return DEALER_EMAIL_HELD.off;
    }
    if (
      !thread?.passId ||
      !thread.dealerId ||
      thread.counterparty !== "dealer" ||
      thread.status !== "closed" ||
      thread.closeReason !== null ||
      thread.reply === null ||
      !IN_CONVERSATION.includes(thread.reply) ||
      key !== closingNoteKey(thread.id)
    ) {
      return DEALER_EMAIL_HELD.closingNote;
    }
    if (await isSuppressed(tx, { dealerId: thread.dealerId, address: thread.theirAddress })) {
      return DEALER_EMAIL_HELD.suppressed;
    }
    const hours = this.deps.closingNoteHours ?? CLOSING_NOTE_HOURS_DEFAULT;
    const [pass] = await tx
      .select({
        fresh: sql<boolean>`${passes.endedAt} > clock_timestamp() - make_interval(hours => ${hours}::int)`,
      })
      .from(passes)
      .where(
        and(
          eq(passes.id, thread.passId),
          eq(passes.customerId, thread.customerId),
          eq(passes.status, "ended"),
        ),
      )
      .limit(1);
    return pass?.fresh === true ? undefined : DEALER_EMAIL_HELD.closingNote;
  }

  /**
   * What must happen in the same step as marking an action failed or unknown. A request
   * whose approval text clearly did not go out stops waiting. And the notice that tells
   * the buyer is written down.
   */
  private async settleFailure(
    tx: Tx,
    action: ActionRow,
    outcome: "failed" | "unknown",
  ): Promise<ActionRow | undefined> {
    if (outcome === "failed" && action.kind === "message.send") {
      const carried = MessagePayload.safeParse(action.payload);
      const link = carried.success ? carried.data.approval : undefined;
      if (link) {
        await this.endTextsLink(tx, link);
      }
    }
    return this.recordNotice(tx, action, outcome);
  }

  /**
   * A text with an approval link that did not go: its own link is dead, and the request stops
   * waiting only if the buyer holds no other link for it (a later text may have delivered a fresh
   * one).
   */
  private async endTextsLink(tx: Tx, link: { id: string; actionId: string }): Promise<void> {
    const now = this.deps.clock.now();
    await tx
      .update(approvals)
      .set({ expiresAt: now })
      .where(
        and(eq(approvals.id, link.id), isNull(approvals.usedAt), gt(approvals.expiresAt, now)),
      );
    const [other] = await tx
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        and(
          eq(approvals.actionId, link.actionId),
          isNull(approvals.usedAt),
          gt(approvals.expiresAt, now),
        ),
      )
      .limit(1);
    if (!other) {
      await this.cancelWaiting(
        tx,
        link.actionId,
        "the text with the approval link could not be sent",
      );
    }
  }

  /**
   * Ends a plan's approval text that code sent by itself (MessagePayload.byItself) unsent when the
   * buyer has said STOP or pacing holds them now (passTextsWaitOnPacing), read under the buyer's
   * lock, and its link with it, so the plan has no live link and the buyer's own ask brings a fresh
   * one (docs/pass.md, "The plan and the one approval"). Not held for quiet hours: it answers a
   * payment. Any other action is left as it is.
   */
  private async holdApprovalByItself(
    tx: Tx,
    customerId: string,
    actionId: string,
  ): Promise<string | undefined> {
    const [row] = await tx
      .select({ kind: actions.kind, payload: actions.payload })
      .from(actions)
      .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
      .limit(1);
    const carried =
      row?.kind === "message.send" ? MessagePayload.safeParse(row.payload) : undefined;
    const link = carried?.success ? carried.data.approval : undefined;
    if (!link || carried?.data?.byItself !== true) {
      return undefined;
    }
    await lockCustomer(tx, customerId);
    const [buyer] = await tx
      .select({ timezone: customers.timezone, unaskedOffAt: customers.unaskedOffAt })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    const now = this.deps.clock.now();
    const reason =
      !buyer || buyer.unaskedOffAt
        ? APPROVAL_TEXT_HELD.off
        : (await this.deps.passTextsWaitOnPacing?.(tx, {
              customerId,
              timezone: buyer.timezone ?? DEFAULT_TIMEZONE,
              now,
            }))
          ? APPROVAL_TEXT_HELD.paced
          : undefined;
    if (!reason) {
      return undefined;
    }
    const [ended] = await tx
      .update(actions)
      .set({ status: "failed", error: reason, updatedAt: now })
      .where(and(eq(actions.id, actionId), eq(actions.status, "approved")))
      .returning({ id: actions.id });
    if (!ended) {
      return undefined;
    }
    await this.endTextsLink(tx, link);
    return reason;
  }

  /**
   * Called just before a text with an approval link goes out, however late that is. The
   * text is refused if its request is no longer waiting or its link was used, so the buyer is
   * never sent a dead link. Otherwise the link's time starts now, which keeps the text's
   * "expires in N minutes" true.
   */
  private async startApprovalClock(
    tx: Tx,
    customerId: string,
    approval: { id: string; actionId: string; ttlMinutes: number },
  ): Promise<void> {
    if (!(await this.armApproval(tx, customerId, approval))) {
      throw new DefiniteFailure("the request this approval link was for is no longer waiting");
    }
  }

  /**
   * Sets a link's time to run from now, if its request is still waiting and the link is
   * unused. Returns false, and changes nothing, otherwise.
   */
  private async armApproval(
    tx: Tx,
    customerId: string,
    approval: { id: string; actionId: string; ttlMinutes: number },
  ): Promise<boolean> {
    await lockCustomer(tx, customerId);
    const [request] = await tx
      .select({ status: actions.status })
      .from(actions)
      .where(eq(actions.id, approval.actionId))
      .limit(1);
    if (request?.status !== "awaiting_approval") {
      return false;
    }
    const expiresAt = new Date(this.deps.clock.now().getTime() + approval.ttlMinutes * 60_000);
    const [armed] = await tx
      .update(approvals)
      .set({ expiresAt })
      .where(and(eq(approvals.id, approval.id), isNull(approvals.usedAt)))
      .returning({ id: approvals.id });
    return armed !== undefined;
  }

  private async send(scope: Scope, action: ActionRow): Promise<Sent> {
    switch (action.kind) {
      case "message.send":
        return this.sendMessage(scope, action);
      case "payment.make":
        throw new DefiniteFailure("payments are not connected yet");
      case "signin.link":
        return this.sendSignInLink(scope, action);
      case "contact.share":
        return this.sendContactCard(scope, action);
      case "email.send":
        return this.sendDealerEmail(scope, action);
      case "refund.make":
        return this.sendRefund(action);
      case "outreach.start":
        return this.sendOutreachStart(action);
      case "mail.send":
        return this.sendMail(scope, action);
      case "refund.repair_job":
        return this.sendRepairJobRefund(action);
      case "dealer_text.send":
        return this.sendDealerText(action);
    }
  }

  /**
   * Step 4: refunds a repair job's payment in full (docs/repair-job.md, "The refund"). The payload
   * names the job and nothing else: what is refunded is read from the stored job by the refunder.
   * One request; an unknown outcome is never sent again by the outbox, and the refunder's own read
   * of the provider settles it.
   */
  private async sendRepairJobRefund(action: ActionRow): Promise<Sent> {
    const refunds = this.deps.repairJobRefunds;
    if (!refunds) {
      throw new DefiniteFailure("repair job refunds are not connected");
    }
    const payload = await beforeSending(async () => RepairJobRefundPayload.parse(action.payload));
    const made = await atProvider([], () =>
      refunds.refund({
        customerId: action.customerId,
        jobId: payload.jobId,
        actionId: action.id,
        claimedAt: action.updatedAt,
      }),
    );
    return { providerRef: made.providerRef };
  }

  /**
   * Whether a text to a dealer may go now, asked of its door in the claim (docs/reaching.md). Only
   * for an action of that kind that is approved: anything else is not this hold's.
   */
  private async holdDealerText(
    tx: Tx,
    customerId: string,
    actionId: string,
  ): Promise<string | undefined> {
    const [row] = await tx
      .select({ kind: actions.kind, status: actions.status })
      .from(actions)
      .where(eq(actions.id, actionId))
      .limit(1);
    if (row?.kind !== "dealer_text.send" || row.status !== "approved") {
      return undefined;
    }
    const door = this.deps.dealerTexts;
    if (!door) {
      return DEALER_TEXT_NOT_CONNECTED;
    }
    return door.hold(tx, { customerId, actionId });
  }

  /** Sends a text to a dealer through its door: one request, never again after any outcome. */
  private async sendDealerText(action: ActionRow): Promise<Sent> {
    const door = this.deps.dealerTexts;
    if (!door) {
      throw new DefiniteFailure(DEALER_TEXT_NOT_CONNECTED);
    }
    const sent = await atProvider([], () =>
      door.send({
        id: action.id,
        customerId: action.customerId,
        idempotencyKey: action.idempotencyKey,
        payload: action.payload,
      }),
    );
    return {
      providerRef: sent.providerRef,
      finalize: async (tx) => {
        await sent.finalize(tx);
        return undefined;
      },
    };
  }

  /**
   * Releases the plan of first emails the buyer approved by their tap, and sends nothing: each
   * first email is recorded later, inside dealers' hours, with its own grant. A release that was
   * refused (the pass no longer live, say) fails the action in its fixed words and changed
   * nothing. One that threw may have committed, so it is unknown, and housekeeping finishes it the
   * same way, since a release is idempotent. Neither texts the buyer (recordNotice).
   */
  private async sendOutreachStart(action: ActionRow): Promise<Sent> {
    const release = this.deps.releasePlan;
    if (!release) {
      throw new DefiniteFailure(OUTREACH_NOT_RELEASED);
    }
    await beforeSending(async () => OutreachStartPayload.parse(action.payload));
    const released = await atProvider([], () => release(action.id));
    if (released.status !== "released") {
      throw new DefiniteFailure(released.reason);
    }
    // No provider is reached: the reference names what happened, for a person reading the record.
    return { providerRef: `plan-released:${action.id}` };
  }

  /**
   * Refunds a Buying Pass's payment in full. The payload names the pass and nothing else: what is
   * refunded is read from the stored pass by the refunder, never from the payload. One request,
   * under the action's own key; an unknown outcome is never sent again (rule 3), and the
   * provider's later answer about the payment settles it (docs/pass.md, rule 12).
   */
  private async sendRefund(action: ActionRow): Promise<Sent> {
    const refunds = this.deps.refunds;
    if (!refunds) {
      throw new DefiniteFailure("refunds are not connected");
    }
    const payload = await beforeSending(async () => RefundPayload.parse(action.payload));
    const made = await atProvider([], () =>
      refunds.refund({
        customerId: action.customerId,
        passId: payload.passId,
        // The door checks the claim is still this worker's, by the time the claim set.
        actionId: action.id,
        claimedAt: action.updatedAt,
        idempotencyKey: action.idempotencyKey,
      }),
    );
    return { providerRef: made.providerRef };
  }

  /**
   * Sends one email to a dealer or a shipper. Code writes its addresses and threading headers
   * from the thread's row and its stored emails (dealerEmailFor), never from the payload. In the
   * step that marks it as sent, the email is stored in its thread with the Message-ID and the
   * reference the provider reported.
   */
  private async sendDealerEmail(scope: Scope, action: ActionRow): Promise<Sent> {
    const adapter = this.deps.adapters.dealerEmail;
    if (!adapter) {
      throw new DefiniteFailure(DEALER_EMAIL_HELD.off, { failureCode: "channel_off" });
    }
    const payload = await beforeSending(async () => DealerEmailPayload.parse(action.payload));
    const { email, thread, deskUrl } = await beforeSending(() =>
      scope.run((tx) =>
        dealerEmailFor(tx, payload, {
          stopLink: this.deps.dealerStopLink,
          deskLink: this.deps.dealerDeskLink,
        }),
      ),
    );
    // What code itself records of the send, as the owner, before the request goes out: a report
    // about it is matched against this receipt and nothing a run wrote (docs/dealers.md).
    await beforeSending(() =>
      startEmailReceipt(this.deps.db, {
        provider: adapter.name,
        recipient: email.to,
        customerId: scope.customerId,
        threadId: thread.id,
        actionId: action.id,
        dealerId: thread.dealerId,
      }),
    );
    // The stop link went into this send's words and headers, and the Desk link into its words: an
    // error that echoes either keeps neither.
    const secrets = [...stopLinkSecrets(email.unsubscribeUrl), ...deskLinkSecrets(deskUrl)];
    const sent = await atProvider(secrets, () => adapter.send(email, action.idempotencyKey));
    // The provider's name with its reference, as a text's is kept, since two providers can hand
    // out the same one.
    const providerRef = `${adapter.name}:${sent.providerRef}`;
    return {
      providerRef,
      finalize: async (tx) => {
        await tx
          .insert(dealerEmails)
          .values({
            customerId: scope.customerId,
            threadId: thread.id,
            direction: "out",
            fromAddress: email.from,
            toAddress: email.to,
            subject: email.subject,
            // The payload's words, with the stop link's marker where the link went: no link is
            // stored (docs/dealers.md, "The stop link").
            text: payload.text,
            messageId: sent.messageId,
            inReplyTo: email.inReplyTo ?? null,
            providerRef,
            actionId: action.id,
            createdAt: this.deps.clock.now(),
          })
          .onConflictDoNothing({ target: dealerEmails.actionId });
        return undefined;
      },
    };
  }

  /**
   * Shares the contact card into the chat the action was recorded with. In the step that
   * marks it as sent, the one fixed line is written down, and it is sent straight after.
   */
  private async sendContactCard(scope: Scope, action: ActionRow): Promise<Sent> {
    const payload = await beforeSending(async () => ContactCardPayload.parse(action.payload));
    await atProvider([], () => this.deps.adapters.messaging.shareContactCard(payload.chatId));
    return {
      // The provider gives a share no id of its own.
      providerRef: `contact-card:${payload.chatId}`,
      finalize: async (tx) => {
        const { action: line } = await this.record(tx, {
          customerId: scope.customerId,
          runId: action.runId ?? undefined,
          kind: "message.send",
          idempotencyKey: idempotencyKey("contact-card-line", action.id),
          payload: { conversationId: payload.conversationId, body: CONTACT_CARD_LINE },
          status: "approved",
          grant: allowMessageToCustomer("the fixed line after the buyer's contact card was shared"),
        });
        return line;
      },
    };
  }

  /**
   * Sends the text that carries a sign-in link. The stored body keeps its placeholder and
   * the link goes in here, at send time, as an approval link does. The text is kept in
   * the buyer's thread with the placeholder, so the thread shows that a link was sent and never
   * what it was.
   */
  private async sendSignInLink(scope: Scope, action: ActionRow): Promise<Sent> {
    const payload = await beforeSending(async () => SignInPayload.parse(action.payload));
    const outgoing = await beforeSending(async () => {
      // A link lasts ten minutes from when it was asked for. A text that is this late,
      // sent by housekeeping after a crash say, would hand the buyer a link that is dead or
      // nearly so. The buyer asks again instead.
      if (this.deps.clock.now() > new Date(payload.sendBy)) {
        throw new DefiniteFailure("the sign-in link was too old to send");
      }
      const target = await scope.run(async (tx) => {
        const [conversation] = await tx
          .select({ channel: conversations.channel })
          .from(conversations)
          .where(eq(conversations.id, payload.conversationId))
          .limit(1);
        return { to: await customerPhone(tx), channel: conversation?.channel };
      });
      if (!target.to || !target.channel) {
        throw new DefiniteFailure("the customer has no verified phone number or thread");
      }
      const body = insertSecrets(payload.body, payload.sealed, this.deps.vault);
      const secrets = Object.values(payload.sealed).flatMap((sealed) => {
        const value = this.deps.vault.open(sealed);
        // A provider's error may repeat the token without the rest of the link.
        return [value, value.slice(value.lastIndexOf("/") + 1)];
      });
      return { message: { to: target.to, channel: target.channel, body }, secrets };
    });
    const { providerRef, chatHealth } = await atProvider(outgoing.secrets, () =>
      this.deps.adapters.messaging.send(outgoing.message, action.idempotencyKey),
    );
    return {
      providerRef,
      ...(chatHealth
        ? { chatHealth: { conversationId: payload.conversationId, health: chatHealth } }
        : {}),
      finalize: async (tx) => {
        await tx.insert(messages).values({
          customerId: scope.customerId,
          conversationId: payload.conversationId,
          direction: "out",
          senderKind: "ambaron",
          body: payload.body,
          externalId: `${this.deps.adapters.messaging.name}:${providerRef}`,
          createdAt: this.deps.clock.now(),
        });
        return undefined;
      },
    };
  }

  private async sendMessage(scope: Scope, action: ActionRow): Promise<Sent> {
    const payload = await beforeSending(async () => MessagePayload.parse(action.payload));
    const outgoing = await beforeSending(async () => {
      const target = await scope.run(async (tx) => {
        if (payload.approval) {
          await this.startApprovalClock(tx, action.customerId, payload.approval);
        }
        // A read-back sent late, by housekeeping or a second worker, must not start a search
        // the buyer has since ended, or a change of one: once the provider has it, the step
        // that records it as sent would make the search active.
        if (payload.readBack) {
          const stale = await readBackNoLongerDue(tx, payload.readBack);
          if (stale) {
            throw new DefiniteFailure(stale);
          }
        }
        // A text only a plan's feature may carry (a comparison) is held to the plan as it is
        // now, whoever sends it and however late: a buyer who left Plus after it was recorded
        // is never sent it.
        if (payload.needs && !(await this.planHas(tx, payload.needs))) {
          throw new DefiniteFailure(PLAN_LACKS_FEATURE);
        }
        const [conversation] = await tx
          .select({ channel: conversations.channel })
          .from(conversations)
          .where(eq(conversations.id, payload.conversationId))
          .limit(1);
        // Every car, and so every photo, is resolved here, from the buyer's own stored rows,
        // before the provider is reached. One that cannot be resolved stops the whole text.
        const cars = payload.cars
          ? await this.resolveCars(tx, payload.conversationId, payload.cars)
          : undefined;
        // Step 4: a search's repair shops, from the customer's own stored rows (docs/shops.md).
        const shopCards = payload.shopCards
          ? await shopCardsOf(tx, payload.shopCards.searchId)
          : undefined;
        if (payload.shopCards && !shopCards) {
          throw new DefiniteFailure("the shops of the text's search could not be read");
        }
        return { to: await customerPhone(tx), channel: conversation?.channel, cars, shopCards };
      });
      if (!target.to || !target.channel) {
        throw new DefiniteFailure("the customer has no verified phone number or thread");
      }
      // Secrets go in here, at send time. The stored body keeps its placeholders.
      const words = insertSecrets(payload.body, payload.sealed, this.deps.vault);
      const cars = target.cars;
      const wordsFirst = payload.cars?.wordsFirst === true;
      // A text with cars is its parts, in order. Its body is then what it says for the
      // record, in the same order: the cards and then the words, or the words first.
      // Step 4: each shop's card drawn outside the transaction; one that cannot be drawn is left
      // out and its words kept, as a car's photo that fails is (docs/shops.md, "The cards").
      const shopCards = target.shopCards
        ? await Promise.all(
            target.shopCards.map(async (card) => ({
              text: card.text,
              place: card.data.place,
              picture: this.deps.shopCardPicture
                ? await this.deps.shopCardPicture(card.data).catch(() => null)
                : null,
            })),
          )
        : undefined;
      const parts = cars
        ? carParts(cars.cards, words, wordsFirst)
        : shopCards
          ? shopParts(words, shopCards)
          : undefined;
      const body = cars
        ? inCarOrder(cars.cards, words, wordsFirst)
        : shopCards
          ? inShopOrder(words, shopCards)
          : words;
      const secrets = Object.values(payload.sealed ?? {}).flatMap((sealed) => {
        const value = this.deps.vault.open(sealed);
        // The last part of a link is its token. A provider's error may repeat the token
        // without the rest of the link, so it is looked for by itself as well.
        const tail = value.slice(value.lastIndexOf("/") + 1);
        return value.includes("/") && tail.length >= 16 ? [value, tail] : [value];
      });
      return {
        message: {
          to: target.to,
          channel: target.channel,
          body,
          ...(parts ? { parts } : {}),
          // Only the opt-out's confirmation carries it (MessagePayload.confirmsOptOut).
          ...(payload.confirmsOptOut === true ? { confirmsOptOut: true as const } : {}),
        },
        secrets,
        shownCars: cars?.shown ?? [],
        goneCars: cars?.gone ?? [],
        // What the thread keeps: the cards and the words with their placeholders.
        stored: cars
          ? inCarOrder(cars.cards, payload.body, wordsFirst)
          : shopCards
            ? inShopOrder(payload.body, shopCards)
            : payload.body,
      };
    });
    const { providerRef, picturesLeftOut, picturesNotSent, chatHealth, uploads } = await atProvider(
      outgoing.secrets,
      () => this.deps.adapters.messaging.send(outgoing.message, action.idempotencyKey),
    );
    return {
      providerRef,
      ...(chatHealth
        ? { chatHealth: { conversationId: payload.conversationId, health: chatHealth } }
        : {}),
      ...(uploads ? { uploads } : {}),
      // The cars are still marked shown below: the buyer read their cards, if not their photos.
      note: picturesNote({ picturesLeftOut, picturesNotSent }),
      finalize: async (tx) => {
        if (payload.approval) {
          // The provider has taken the text. The link's time is counted again from now, in
          // case the provider was slow, so "expires in N minutes" is true when the buyer reads it.
          await this.armApproval(tx, action.customerId, payload.approval);
        }
        const now = this.deps.clock.now();
        await tx.insert(messages).values({
          customerId: scope.customerId,
          conversationId: payload.conversationId,
          direction: "out",
          senderKind: "ambaron",
          body: outgoing.stored,
          externalId: `${this.deps.adapters.messaging.name}:${providerRef}`,
          createdAt: now,
        });
        // Only now has the buyer been shown these cars, at these prices.
        await markListingsShown(tx, outgoing.shownCars, now);
        // And only now has the buyer been told these cars are no longer listed.
        await markListingsGone(tx, outgoing.goneCars);
        // Only now has the buyer read the search back, so only now does it count.
        if (payload.readBack) {
          await activateReadBack(tx, action.id, payload.readBack, now);
        }
        return undefined;
      },
    };
  }

  /**
   * Sends an email to the customer's own proved address (docs/alerts.md, "Alerts by email"). The
   * address, the cards, the links and the footer are all read and written now, from stored rows,
   * and nothing of them is stored on the action. A car that is no longer stored, or gone, stops the
   * whole email, as a text's does. The mail provider's documented refusal is a failure; anything
   * else is unknown, and an email is never sent twice by code. The cars count as shown only once
   * the provider has taken the email.
   */
  private async sendMail(scope: Scope, action: ActionRow): Promise<Sent> {
    const payload = await beforeSending(async () => MailPayload.parse(action.payload));
    const settings = this.deps.customerMail;
    if (!settings) {
      throw new DefiniteFailure("email to customers is not connected");
    }
    const postalAddress = settings.postalAddress;
    const outgoing = await beforeSending(async () => {
      if (postalAddress === undefined) {
        throw new DefiniteFailure("no postal address is set for emails to customers");
      }
      const now = this.deps.clock.now();
      // The whole account's ceiling, across every customer, so read as the owner. This email is
      // counted among them, being claimed.
      const { address, sentToday } = await systemRun(this.deps.db, async (tx) => ({
        address: await settings.addressOf(tx, action.customerId),
        sentToday: await mailSentSince(tx, new Date(now.getTime() - 24 * 60 * 60_000)),
      }));
      if (sentToday > settings.dailyMax) {
        throw new DefiniteFailure("the day's ceiling on emails to customers is reached");
      }
      if (!address) {
        throw new DefiniteFailure("the customer has no proved email address");
      }
      return scope.run(async (tx) => {
        const ids = payload.cars ?? [];
        const rows = await loadListings(tx, ids, now);
        if (rows.length !== ids.length || rows.some((row) => row.status === "gone")) {
          throw new DefiniteFailure("a car this email shows is no longer listed or has run out");
        }
        const zips = await searchZips(tx, rows);
        const [search] = payload.searchId
          ? await tx.select().from(searches).where(eq(searches.id, payload.searchId)).limit(1)
          : [];
        if (payload.searchId && !search) {
          throw new DefiniteFailure("the search this email is about is not the customer's");
        }
        const cards: MailCard[] = rows.map((row) => ({
          car: row,
          link: carLink(settings.baseUrl, this.deps.vault, action.id, row.id),
          // Worked out now, from the row as stored and its own search's ZIP code, as a text's.
          estimateLines: storedCarCardLines(row, zips.get(row.searchId), now, {
            shippingFromMiles: this.deps.shippingFromMiles,
          }),
        }));
        // Step 4: owner alerts. An email about a saved vehicle is written with its own part and
        // its own stop link, and not at all once the vehicle is removed (docs/owner-alerts.md).
        const vehicle =
          payload.vehicle && isVehicleMailKind(payload.kind)
            ? await vehicleMailPart(tx, {
                customerId: action.customerId,
                facts: payload.vehicle,
                baseUrl: settings.baseUrl,
              })
            : undefined;
        if (isVehicleMailKind(payload.kind) && !vehicle) {
          throw new DefiniteFailure("the vehicle this email is about is no longer saved");
        }
        const stop = vehicle
          ? vehicleStopLink(settings.baseUrl, this.deps.vault, action.customerId)
          : stopLink(
              settings.baseUrl,
              this.deps.vault,
              action.customerId,
              payload.searchId ?? null,
            );
        const written = writeMail({
          vehicle,
          kind: payload.kind,
          lead: payload.lead,
          searchWords: search ? watchingWords(fieldsOf(search)) : undefined,
          cards,
          // Only while the idle pause this email tells of is still the search's state: the link
          // names that one pause (drizzle/0074), and a search resumed since gets none.
          resumeLink:
            payload.kind === "paused" && payload.searchId && search?.idlePausedAt
              ? resumeLink(
                  settings.baseUrl,
                  this.deps.vault,
                  action.customerId,
                  payload.searchId,
                  search.idlePausedAt,
                )
              : undefined,
          accountLink: new URL("/account", settings.baseUrl).href,
          stopLink: stop,
          postalAddress,
          // Step 4: a repair job's email links to its own page, under its event's subject.
          ...(payload.repairJob
            ? {
                jobLink: new URL(`/repair-jobs/${payload.repairJob.id}`, settings.baseUrl).href,
                subject: repairJobMailSubject(payload.repairJob.event),
              }
            : {}),
        });
        return {
          message: {
            to: address,
            ...written,
            headers: [
              { name: "List-Unsubscribe", value: `<${stop}>` },
              { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
            ],
          },
          shown: rows.map((row) => ({ id: row.id, price: row.price, seq: null })),
        };
      });
    });
    // Asked again at the last moment, after the address, the cards and the links were read and
    // written, and immediately before the provider is called: the claim checked the switches, and
    // a stop link pressed, or a STOP texted, since then would otherwise be overtaken by this email.
    const stopped = await systemRun(this.deps.db, (tx) =>
      lastMailStop(tx, action.customerId, payload),
    );
    if (stopped) {
      throw new DefiniteFailure(`the email was not sent: ${stopped}`);
    }
    // The address is kept out of any error the outbox stores.
    const outcome = await atProvider([outgoing.message.to], () =>
      settings.mail.send(outgoing.message),
    );
    if (outcome.status === "failed") {
      if (outcome.account) {
        // The same sender as sign-in codes: a refusal of the whole account stops those too, so the
        // owner is told as sign-in mail tells him, once a day (docs/owner.md).
        const day = this.deps.clock.now().toISOString().slice(0, 10);
        await systemRun(this.deps.db, (tx) =>
          tellOwner(tx, { fault: "sign_in_mail_refused", about: day }),
        );
      }
      throw new DefiniteFailure(
        `the mail provider refused the email (HTTP ${outcome.httpStatus}, code ${outcome.code})`,
        { accountRefused: outcome.account },
      );
    }
    if (outcome.status !== "sent") {
      throw new Error("the mail provider's answer could not be confirmed");
    }
    return {
      providerRef: `ses:${outcome.ref}`,
      finalize: async (tx) => {
        // Only now has the customer been shown these cars, at these prices.
        await markListingsShown(tx, outgoing.shown, this.deps.clock.now());
        return undefined;
      },
    };
  }

  /**
   * Whether the buyer's plan, read now in the buyer's scope, has this feature. An outbox given
   * no plan settings cannot tell, and says no: a text that needs a feature fails closed.
   */
  private async planHas(tx: Tx, feature: NonNullable<MessagePayload["needs"]>): Promise<boolean> {
    const settings = this.deps.planSettings;
    if (!settings) {
      return false;
    }
    // Row security shows the buyer's own row only. The plan as src/billing/standing.ts reads it:
    // the stored plan, a live grant and a live Buying Pass.
    const [customer] = await tx.select({ id: customers.id }).from(customers).limit(1);
    return (
      customer !== undefined && (await entitlementsIn(tx, customer.id, settings))[feature] === true
    );
  }

  /**
   * Finds the stored row behind each car a text names, in the buyer's scope, and writes its
   * card from that row (docs/listings.md, rule 3). A car must be the buyer's and not run out,
   * and one to be shown must not be gone. Anything else stops the text: nothing is sent with a
   * car left out. The errors name no id and no address.
   */
  private async resolveCars(
    tx: Tx,
    conversationId: string,
    named: NonNullable<MessagePayload["cars"]>,
  ): Promise<ResolvedCars> {
    // Rule 9: a photo or a web address is never in the first text of a thread, and a card
    // may hold either, so no text with cars is.
    if (!(await threadHasOurText(tx, conversationId))) {
      throw new DefiniteFailure("a text with cars cannot be the first text of the buyer's thread");
    }
    const now = this.deps.clock.now();
    const ids = named.items.map((item) => item.listing);
    const rows = await loadListings(tx, ids, now);
    if (rows.length !== ids.length) {
      throw new DefiniteFailure("a car this text shows is not the buyer's or has run out");
    }
    const [customer] = await tx
      .select({ id: customers.id, timezone: customers.timezone })
      .from(customers)
      .limit(1);
    const timezone = customer?.timezone ?? "America/New_York";
    const zips = await searchZips(tx, rows);
    // The plan as it is now, in the same transaction: a buyer who has just started paying gets
    // the line on the next card, and one who has stopped does not, with no stored row changed.
    const { planSettings, flags } = this.deps;
    const flagsFor =
      planSettings &&
      flags &&
      customer &&
      (await entitlementsIn(tx, customer.id, planSettings)).redFlags
        ? (row: ListingRow) => flagsLine(redFlags(row, flags, now))
        : undefined;
    let number = named.numbered ? await nextListNumber(tx, now) : undefined;
    const cards: ResolvedCars["cards"] = [];
    const shown: ResolvedCars["shown"] = [];
    const gone: string[] = [];
    named.items.forEach((item, at) => {
      const row = rows[at] as ListingRow;
      if (item.gone) {
        cards.push({ photo: null, text: goneCardText(row) });
        gone.push(row.id);
        return;
      }
      if (row.status === "gone") {
        throw new DefiniteFailure("a car this text shows is no longer listed");
      }
      const seq = number ?? null;
      // A row stored before the desk held photos to the types the texting provider lists can
      // hold one it does not, such as .webp. The card is then written as one with no photo,
      // so its words and its parts agree; with the stored count, a car whose dealer has a real
      // set is not said to have none.
      const photo = sendablePhoto(row.photoUrl);
      cards.push({
        photo,
        text: cardText(
          { ...row, photoUrl: photo },
          {
            now,
            timezone,
            withAddress: named.addresses === true,
            number,
            // Both figures of the drop are the stored row's, read at this moment.
            dropFrom: item.drop ? row.shownPrice : undefined,
            photosMinForReal: this.deps.photosMinForReal,
            // Worked out now, from the row as stored and the ZIP code of the row's own search,
            // and never stored: a card sent next year uses next year's rates.
            estimateLines: storedCarCardLines(row, zips.get(row.searchId), now, {
              shippingFromMiles: this.deps.shippingFromMiles,
            }),
            // The same: worked out from the row as stored, and never stored.
            flagsLine: flagsFor?.(row),
          },
        ),
      });
      shown.push({ id: row.id, price: row.price, seq });
      number = number === undefined ? undefined : number + 1;
    });
    return { cards, shown, gone };
  }

  /**
   * Writes the text that tells the buyer something failed or could not be confirmed. Call it in
   * the same transaction that marks the outcome. A failed text raises no further text: the
   * next run is shown it instead (see context.ts).
   */
  private async recordNotice(
    tx: Tx,
    action: ActionRow,
    outcome: "failed" | "unknown",
  ): Promise<ActionRow | undefined> {
    // A failed sign-in text raises no text either. The page the buyer asked on has already said
    // that a link is sent only if it can be, and a second text would say whose number it is.
    if (action.kind === "message.send" || action.kind === "signin.link") {
      return undefined;
    }
    // A card that could not be shared is nothing the buyer asked for, so it raises no text.
    if (action.kind === "contact.share") {
      return undefined;
    }
    // An email to a dealer that failed or could not be confirmed raises no text either: it is
    // left on the action's record for the run that owns its thread to see (docs/dealers.md).
    if (action.kind === "email.send") {
      return undefined;
    }
    // A refund that failed or could not be confirmed raises no text: the buyer was told one is
    // on its way when it was decided, and the provider's own word settles it (docs/pass.md).
    if (action.kind === "refund.make" || action.kind === "refund.repair_job") {
      return undefined;
    }
    // A plan of first emails that could not be released raises no text: the note tells the
    // buyer's next run that no approved plan is in force, and the buyer asks again.
    if (action.kind === "outreach.start") {
      return undefined;
    }
    // An email to a customer (an alert, a reminder, a repair job's receipt) and a text to a dealer
    // raise none: neither is a payment, and a customer on email alone has no thread to text.
    // Anything but a payment ends here, so a kind added later never sends the payment's words.
    if (action.kind !== "payment.make") {
      return undefined;
    }
    // A payment is the one action that raises a notice. Its payee was cleaned when it was
    // recorded.
    const payment = PaymentPayload.safeParse(action.payload);
    const body = noticeText(outcome, payment.success ? payment.data.payee : "the payee");
    const conversationId = await ensureCustomerConversation(tx, action.customerId);
    const { action: notice } = await this.record(tx, {
      customerId: action.customerId,
      runId: action.runId ?? undefined,
      kind: "message.send",
      idempotencyKey: idempotencyKey("notice", action.id),
      payload: {
        conversationId,
        body,
        notice: true,
      },
      status: "approved",
      grant: allowMessageToCustomer(`a notice about action ${action.id}`),
    });
    return notice;
  }
}
