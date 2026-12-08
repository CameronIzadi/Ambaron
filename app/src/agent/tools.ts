import { and, desc, eq, gt, inArray, or } from "drizzle-orm";
import { z } from "zod";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { MessagePayload, PaymentPayload } from "../actions/payloads.js";
import { stopTools } from "../alerts/stop-tool.js";
import { alertTools } from "../alerts/tools.js";
import type { AlertFacts, UnaskedTextsSwitch } from "../alerts/types.js";
import type { ApprovalSummary, Approvals } from "../approvals/service.js";
import type { PlanSettings } from "../billing/entitlements.js";
import { passMoveTools } from "../billing/pass-move-tools.js";
import type { PassLinks } from "../billing/pass-service.js";
import { passTools } from "../billing/pass-tools.js";
import { billingTools } from "../billing/tools.js";
import type { PlanLinks } from "../billing/types.js";
import type { LongDistanceSettings } from "../config.js";
import { cleanLabel } from "../core/clean.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Tx } from "../db/client.js";
import { lockCustomer, threadHasOurText } from "../db/queries.js";
import {
  type ActionStatus,
  actions,
  customerCards,
  messages,
  observations,
  runs,
  type Source,
  type Trust,
  tasks,
} from "../db/schema.js";
import { ClaimLost, type Scope } from "../db/scope.js";
import type { QuoteRecorder } from "../dealers/quote-store.js";
import { type DealerRunState, dealerRunTools } from "../dealers/run-tools.js";
import { dealerTools } from "../dealers/tools.js";
import { estimateTools } from "../estimate/tools.js";
import { compareTools } from "../listings/compare-tool.js";
import type { ListingDesk } from "../listings/desk.js";
import type { FlagSettings } from "../listings/flags.js";
// Step 4: owner agent: the member's car work (docs/owner-agent.md, "The tools").
import { type OwnerAgentContext, ownerAgentTools } from "../owner-agent/tools.js";
// Step 4: owner alerts: the renewal dates by text (docs/owner-alerts.md, "The tool").
import { ownerAlertTools } from "../owner-alerts/tools.js";
// End of step 4: owner alerts.
import { type ReachingTools, reachingTools } from "../reaching/tools.js";
import type { RecallDesk } from "../recalls/desk.js";
import { searchTools } from "../searches/tools.js";
import { holdsCardNumber, safeErrorText } from "../secrets/redact.js";
import { secretPlaceholder } from "../secrets/vault.js";
// Step 4: repair shops and calls to them (docs/shops.md).
import type { ShopService } from "../shops/service.js";
import { shopTools } from "../shops/tools.js";
import type { Cars } from "../vehicles/cars.js";
import { carTools } from "../vehicles/tools.js";
import { readArguments } from "./arguments.js";
import type { ToolSpec } from "./model.js";
import {
  allowMessageToCustomer,
  decidePayment,
  type Earlier,
  namedByBuyer,
  type PaymentDecision,
  payeeKey,
} from "./policy.js";
import {
  holdsAddress,
  holdToStoredAddresses,
  linksRemovedNote,
  storedPageAddresses,
} from "./reply-addresses.js";

/** What a tool gets. Note what is missing: no tool can name a customer. The scope is fixed by code. */
export interface ToolContext {
  scope: Scope;
  trust: Trust;
  runId: string;
  eventId: string;
  conversationId: string;
  clock: Clock;
  outbox: Outbox;
  approvals: Approvals;
  /**
   * The buyer's own recent messages, as stored. Empty unless the buyer's message started this run.
   * Code checks a claim about what the buyer said against these, never the model's word.
   */
  buyerWords: string[];
  /** A stable key for the nth use of a tool in this event, so a re-run does not send twice. */
  nextKey(label: string): string;
  /** Set when the customer has been sent a text in this run, or already had it from an earlier run. */
  replied: boolean;
  /** How many replies this run has tried to send the buyer. Capped, so a run cannot flood the buyer. */
  textsTried: number;
  /** Set when a text to the buyer could not be confirmed. No more texts go out for this event. */
  textUnconfirmed: boolean;
  /**
   * Set when the texting provider refused a text of this run because the buyer opted out with
   * it (DispatchResult.optedOut). No more texts go out in this run: a later one could reach the
   * buyer once their next message lifts the provider's block, repeating what they refused.
   */
  textOptedOut?: boolean;
  /** How many approval links this run has sent the buyer. Capped too. */
  approvalsAsked: number;
  /**
   * Makes the buyer's plan links, sealed (docs/billing.md). The only way a tool reaches the
   * payment provider. Left out, none is connected.
   */
  plans?: PlanLinks | undefined;
  /**
   * The Buying Pass's checkouts, made by code and sealed (docs/pass.md). The only way a tool
   * reaches a pass. Left out, none can be bought.
   */
  passes?: PassLinks | undefined;
  /**
   * Turns the buyer's unasked texts off, as the owner, with the opt-out gate's own write and
   * confirmation (docs/alerts.md, rule 11). The only way a tool reaches that write, and it cannot
   * turn texts on. Left out, turn_off_texts turns nothing off.
   */
  unaskedTexts?: UnaskedTextsSwitch | undefined;
  /**
   * The one caller of the listings provider (docs/listings.md). The only way a tool reaches
   * car listings. Left out, none is connected.
   */
  listings?: ListingDesk | undefined;
  /**
   * The one caller of the recalls provider (docs/recalls.md). The only way a tool reaches
   * safety recalls: a save or change of a Plus buyer's search looks up its first cards' model
   * years through it. Left out, none is connected.
   */
  recalls?: RecallDesk | undefined;
  /**
   * The household's cars (docs/vehicles.md): the only way a tool reaches them, each call in the
   * run's own scope. Left out, add_car, remove_car and list_cars change and show nothing.
   */
  cars?: Cars | undefined;
  /**
   * Step 4: repair shops and calls to them (docs/shops.md): the only way a tool searches for
   * shops or asks the owner to approve calls. Left out, find_shops and ask_to_call_shops do
   * nothing.
   */
  shops?: ShopService | undefined;
  /**
   * Step 4: owner agent (docs/owner-agent.md): what the member's car tools need beyond the rest of
   * this context, the free check's address. Left out, check_estimate texts nothing.
   */
  ownerAgent?: OwnerAgentContext | undefined;
  /**
   * RECALL_LOOKUPS_AT_SAVE: the most recall lookups a save or change of a Plus buyer's search
   * makes for its first cards (docs/recalls.md). Left out, a save makes none.
   */
  recallLookupsAtSave?: number | undefined;
  /** The settings each plan's limits are made from (docs/billing.md, rule 2). */
  planSettings?: PlanSettings | undefined;
  /**
   * Stores a dealer's written quote, with the check and the facts code works out
   * (docs/dealers.md, "The written quote"). The only way a tool stores one. Left out, none can be.
   */
  quotes?: QuoteRecorder | undefined;
  /**
   * The thresholds of the red flags (docs/listings.md, "Red flags"). Given with planSettings,
   * car_details hands a buyer whose plan has red flags each car's flags in code's words. Left
   * out, it hands none.
   */
  flagSettings?: FlagSettings | undefined;
  /**
   * SIMILAR_CALLS_AT_SAVE: the most statistics calls a save or change of a search makes for the
   * figure against similar cars on its first cards (docs/searches.md, "The tools"). Left out,
   * a save makes none.
   */
  similarCallsAtSave?: number | undefined;
  /**
   * Long distance's settings: where a far-away car's estimate starts counting shipping, and when
   * a read-back offers to look across Florida. Left out, neither is ever done.
   */
  longDistance?: LongDistanceSettings | undefined;
  /**
   * What the last reply_to_customer call that reached its handler gave as `finished`. The
   * runner clears it before it carries out an answer and reads it afterwards, to decide
   * whether the model is asked again. It decides nothing else: no tool and no check
   * reads it.
   */
  replyFinished?: boolean | undefined;
  /**
   * Reaching a dealer or a shop by phone (docs/reaching.md, docs/voice.md): the first text to a
   * dealer and the calls, each waiting for the buyer's YES. Left out, none can be proposed.
   */
  reaching?: ReachingTools | undefined;
  /** Tool failures, kept for the run's record. The model is told only that the tool failed. */
  toolErrors: string[];
  /** Set by executeTool for the length of one tool call: whether that tool is marked `acts`. */
  actingTool?: boolean;
  /**
   * True when PAY_ON_BEHALF is "stand-in": propose_payment is then offered and may run.
   * Left out or false, it is neither offered nor run.
   */
  payOnBehalf?: boolean | undefined;
  /**
   * In an alert run only: the search and the items of the search.found event, as the alert
   * runner checked them against the buyer's stored rows. The alert tools take listing ids
   * from the model and accept only these. Nothing a model says sets it.
   */
  alert?: AlertFacts | undefined;
  /**
   * In a dealer's run only: its thread and email, and the owner's desks its tools write through
   * (docs/dealers.md, "A dealer's run"). Set by the runner from stored rows; nothing a model says
   * sets it.
   */
  dealerRun?: DealerRunState | undefined;
  /**
   * Set by a tool, from what code stored, when the run must end after the call that set it: a
   * dealer's opt-out. Read by the runner as it reads a tool's endsRun; never set from anything a
   * model wrote.
   */
  endRun?: boolean | undefined;
  /**
   * Set by turn_off_texts only, from what code did, when the tool has settled everything the
   * buyer is told for this message: code's one confirmation, or nothing when their texts were
   * already off. Read by the runner only: the run then owes no never-silent line and shares no
   * contact card. Never set from anything a model wrote, and never read as the run having replied.
   */
  owedNoLine?: boolean | undefined;
}

/** The most replies one run may try to send the customer. Interrupt rarely. */
export const MAX_TEXTS_PER_RUN = 3;
/** The most approval links one run may send the buyer. */
export const MAX_APPROVALS_PER_RUN = 2;
/** How long a payment that could not be confirmed makes a repeat need the buyer's tap. */
const UNCONFIRMED_WINDOW_MS = 24 * 60 * 60_000;
export type ToolOutput = Record<string, unknown>;

/**
 * What a run that used a tool was for, as the development pages show it (runLabel in
 * src/http/dev-viewer.ts, which also holds which label wins when a run used tools of several).
 * Never shown to a model or a buyer. Add a label there and here together.
 */
export type ToolLabel =
  | "alerting"
  | "searching"
  | "shopping"
  | "plan"
  | "estimating"
  | "tracking"
  | "cars"
  | "remembering"
  | "talk only";

export interface ToolDef<Args> {
  name: string;
  description: string;
  args: z.ZodType<Args>;
  /** Which kinds of run may use this tool. */
  trust: readonly Trust[];
  /**
   * What a run that used it was for, on the development pages. Every tool says, so that a new
   * one is never shown as talk by being left out of a list: only replying is "talk only".
   */
  label: ToolLabel;
  /**
   * True for a tool that can pay or otherwise act: one that reaches someone other than
   * the buyer or spends money. In this code that is every tool whose handler goes
   * through `propose`. The runner hands the step to the acting model when the first model
   * asks for one (see runModel in src/agent/runner.ts). `propose` refuses a tool that is
   * not marked, and test/architecture.test.ts fails on one, so the mark is not kept right
   * by memory.
   */
  acts?: true;
  /**
   * Set for a tool that is offered, and may run, only while a setting is on. Neither the
   * model nor the run can turn it on: the runner reads it from the settings.
   */
  onlyWith?: "payOnBehalf";
  /**
   * True for a tool whose call, when it answers ok, is the last thing the run does: the
   * runner carries out no later call and asks the model nothing more. Read from this
   * declaration only, never from anything the model wrote. A call that was refused does not
   * end the run.
   */
  endsRun?: true;
  run(ctx: ToolContext, args: Args): Promise<ToolOutput>;
}

function tool<Args>(def: ToolDef<Args>): ToolDef<Args> {
  return def;
}

// "alert" is left out on purpose: an alert run is offered only the tools that name it
// (docs/alerts.md, rule 2), so no tool of a buyer's run, a report or a timer reaches it.
// "dealer" is left out the same way: a run a dealer's email started is offered only the tools
// that name it (record_quote, in src/dealers/tools.ts).
const ANY_RUN: readonly Trust[] = ["customer", "third_party", "system"];
const BUYER_WORDS_ONLY: readonly Trust[] = ["customer"];

/**
 * The source a task or an observation is stored with. An alert run and a dealer's run are never
 * offered the tools that write one (ANY_RUN leaves them out), and the database's CHECKs refuse
 * both, so reaching here from one is a fault in code and is stopped before the write.
 */
function sourceOf(trust: Trust): Source {
  if (trust === "alert" || trust === "dealer") {
    throw new Error("an alert run or a dealer's run writes no task and no observation");
  }
  return trust;
}

const shortText = (max: number) => z.string().trim().min(1).max(max);

// What update_card refuses to keep. The buyer's card is kept in plain text, and nothing here
// needs a card number, a password, an identity number, a date of birth or a driver's licence
// number. This is a few plain checks, not a parser: a bare date or number under a field name
// that says nothing about it is kept, because it cannot be told from a budget or a model year
// (README.md, known limits).
//
// A field name is matched with its punctuation and spaces taken out, in lower case, so
// "D.O.B.", "date-of-birth" and "Date of birth" are one name.
const fieldKey = (field: string) => field.toLowerCase().replace(/[^a-z0-9]/g, "");
// Names that are refused whatever the value. Short names are held to the start or the end of
// the field, so that "middle name", "business name" and "shipping" are kept.
const SECRET_FIELD =
  /card|cvv|cvc|social|passw|passcode|birth|bday|^ssn|ssn$|^dob|dob$|^born|pin$|^pincode|^pinnumber/;
// A licence field is refused only when what it holds looks like a licence number, so a state
// or a note about needing one is kept. A licence plate is not a licence.
const LICENCE_FIELD = /licen[cs]e(?!plate)|^dln?(number|num|no|id)?$/;

/** At least five characters, letters or digits only once spaces and dashes are out, one a digit. */
function looksLikeLicenceNumber(text: string): boolean {
  const bare = text.trim().replace(/[\s-]/g, "");
  return bare.length >= 5 && /^[a-z0-9]+$/i.test(bare) && /\d/.test(bare);
}

// Under any field name: a licence named in words, and what follows it.
const LICENCE_WORDS =
  /(?:licen[cs]e|\bdln?\b)(?:[\s_-]*(?:number|num|no\.?|#))?[\s:#.-]*(?:is[\s:]+)?/gi;

/** Whether a value names a licence and then gives something that looks like its number. */
function licenceNumberFollows(value: string): boolean {
  for (const match of value.matchAll(LICENCE_WORDS)) {
    const rest = value.slice(match.index + match[0].length).trim();
    // The words that follow and each hold a digit, up to the first that does not or that
    // ends in punctuation: "S530 4827 1190" is one number, "for the test drive" is none.
    const run: string[] = [];
    for (const word of rest.split(/\s+/)) {
      const bare = word.replace(/[,.;:)]+$/, "");
      if (!/\d/.test(bare)) {
        break;
      }
      run.push(bare);
      if (bare !== word) {
        break;
      }
    }
    if (looksLikeLicenceNumber(run.join(" "))) {
      return true;
    }
  }
  return false;
}

// Under any field name: a date of birth said in words and followed by something that looks
// like a date. The words alone are kept: "the lender will ask for my date of birth".
const DOB_VALUE =
  /(?:date[\s_-]*of[\s_-]*birth|\bd\.?\s?o\.?\s?b\b\.?|\bborn[\s_-]+on)[\s:,-]*(?:is[\s:]+)?(?:\d{1,4}[/.-]\d{1,2}(?:[/.-]\d{2,4})?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}|\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|(?:19|20)\d{2})/i;
// Under any field name: an SSN in its printed shape, or a nine-digit number right after its name.
const SSN_SHAPE = /(?<!\d)\d{3}([ .-])\d{2}\1\d{4}(?!\d)/;
const SSN_LABELLED =
  /\b(?:ssn|social[\s_-]*security(?:[\s_-]*(?:number|no\.?|#))?)\b\D{0,12}(?<!\d)\d{9}(?!\d)/i;

/** Whether update_card must refuse this field and value. */
function notForTheCard(field: string, value: string): boolean {
  const key = fieldKey(field);
  if (SECRET_FIELD.test(key)) {
    return true;
  }
  if (LICENCE_FIELD.test(key) && value.split(/[,;]/).some(looksLikeLicenceNumber)) {
    return true;
  }
  return (
    holdsCardNumber(value) ||
    SSN_SHAPE.test(value) ||
    SSN_LABELLED.test(value) ||
    DOB_VALUE.test(value) ||
    licenceNumberFollows(value)
  );
}

export type TextStatus = "sent" | "already_sent" | "in_progress" | "failed" | "unknown";

/** What became of a text that an earlier run of this event already recorded. */
function settled(status: ActionStatus): TextStatus {
  switch (status) {
    case "sent":
      return "already_sent";
    case "unknown":
      return "unknown";
    case "failed":
    case "cancelled":
      return "failed";
    default:
      return "in_progress";
  }
}

/** Writes a text to the customer down, ready to send. Call inside the buyer's scope. */
function recordText(
  ctx: ToolContext,
  tx: Tx,
  key: string,
  body: string,
  extra: {
    sealed?: Record<string, string>;
    approval?: { id: string; actionId: string; ttlMinutes: number };
    cars?: MessagePayload["cars"];
    readBack?: MessagePayload["readBack"];
    needs?: MessagePayload["needs"];
  } = {},
) {
  return ctx.outbox.record(tx, {
    customerId: ctx.scope.customerId,
    runId: ctx.runId,
    kind: "message.send",
    idempotencyKey: key,
    payload: { conversationId: ctx.conversationId, body, ...extra },
    status: "approved",
    grant: allowMessageToCustomer(),
  });
}

/** Whether this run may still try to send the buyer a text of any kind. */
function mayText(ctx: ToolContext): boolean {
  return !ctx.textUnconfirmed && !optedOut(ctx) && ctx.textsTried < MAX_TEXTS_PER_RUN;
}

/**
 * Whether a text of this run was refused because the buyer opted out. A function, read fresh,
 * because a send in between can set it.
 */
function optedOut(ctx: ToolContext): boolean {
  return ctx.textOptedOut === true;
}

/** What the model is told when a text is refused after the buyer opted out. Fixed words. */
export const OPTED_OUT_REPLY_ERROR =
  "the buyer has opted out of texts with the texting provider, so no more texts go to them in this run. Stop here.";

/** Notes on the run what became of a text to the buyer. */
function noteText(ctx: ToolContext, status: TextStatus): TextStatus {
  if (status === "unknown") {
    ctx.textUnconfirmed = true;
  } else if (status !== "failed") {
    ctx.replied = true;
  }
  return status;
}

/**
 * Sends a recorded text. Every send counts against the run's limit on texts, whoever wrote
 * the words: a reply from the model or an approval text from code.
 */
async function dispatchText(ctx: ToolContext, action: ActionRow): Promise<TextStatus> {
  ctx.textsTried += 1;
  const result = await ctx.outbox.dispatch(ctx.scope, action.id);
  if (result.status === "failed" && result.optedOut === true) {
    ctx.textOptedOut = true;
  }
  // "skipped" means there was nothing left to send: an earlier try got here first.
  return noteText(ctx, result.status === "skipped" ? settled(action.status) : result.status);
}

/** Records a text to the customer and sends it. A re-run of the event finds the first record. */
async function sendToCustomer(ctx: ToolContext, key: string, body: string): Promise<TextStatus> {
  const { action } = await ctx.scope.run((tx) => recordText(ctx, tx, key, body));
  return dispatchText(ctx, action);
}

export interface EarlierActions {
  state: Earlier;
  /** Requests of this kind to this payee that are still waiting for the buyer's tap. */
  waiting: ActionRow[];
  /** One of those that this same event asked for. It is pointed at, not replaced. */
  askedThisEvent: ActionRow | undefined;
}

/**
 * What already happened with this kind of action to this payee. Code checks this, so
 * "do not try again" is never left to the model.
 */
async function earlierActions(
  tx: Tx,
  kind: "payment.make",
  payee: string,
  now: Date,
  eventId: string,
): Promise<EarlierActions> {
  const wanted = payeeKey(payee);
  const since = new Date(now.getTime() - UNCONFIRMED_WINDOW_MS);
  // Everything of this kind that is still open, however old, and everything whose state
  // last changed inside the window. The window runs from the last change, not from when
  // the action was first recorded, so a send that was delayed does not shorten it.
  const candidates = await tx
    .select()
    .from(actions)
    .where(
      and(
        eq(actions.kind, kind),
        or(
          gt(actions.updatedAt, since),
          inArray(actions.status, ["awaiting_approval", "approved", "sending"]),
        ),
      ),
    );
  const rows = candidates.filter((row) => {
    const stored = PaymentPayload.safeParse(row.payload);
    return stored.success && payeeKey(stored.data.payee) === wanted;
  });
  const sameEvent = await tx.select({ id: runs.id }).from(runs).where(eq(runs.eventId, eventId));
  const runIds = new Set(sameEvent.map((run) => run.id));
  const fromThisEvent = (row: ActionRow) => row.runId !== null && runIds.has(row.runId);

  const waiting = rows.filter((row) => row.status === "awaiting_approval");
  const askedThisEvent = waiting.find(fromThisEvent);
  const result = (state: Earlier): EarlierActions => ({ state, waiting, askedThisEvent });

  if (rows.some((row) => row.status === "approved" || row.status === "sending")) {
    return result("in_flight");
  }
  const unknown = rows.filter((row) => row.status === "unknown");
  if (unknown.some(fromThisEvent)) {
    return result("unknown_this_event");
  }
  return result(unknown.length > 0 ? "unknown_recently" : "none");
}

/** What the model is told about an action that already exists. */
function describeExisting(action: ActionRow): ToolOutput {
  switch (action.status) {
    case "awaiting_approval":
      return {
        ok: true,
        status: "waiting_for_buyer_approval",
        note: "The buyer has been sent an approval link. Do not ask again.",
      };
    case "approved":
    case "sending":
      return { ok: true, status: "in_progress" };
    case "sent":
      return { ok: true, status: "sent" };
    case "unknown":
      return {
        ok: false,
        status: "unknown",
        note: "It could not be confirmed. It is not tried again. The buyer has been told.",
      };
    case "cancelled":
      return {
        ok: false,
        status: "withdrawn",
        note: "This request was withdrawn. Nothing is waiting.",
      };
    default:
      return {
        ok: false,
        status: action.status,
        note: "The buyer has been told. Do not try again.",
      };
  }
}

/**
 * The words on the approval page. Built by code from the stored action, never from what
 * the model said this time, so the page always describes the action the buyer's tap will release.
 * It names the amount and the payee.
 */
function summaryFor(action: ActionRow): ApprovalSummary {
  const payload = PaymentPayload.parse(action.payload);
  const lines = [`To: ${payload.payee}.`, `For: ${payload.reason}.`];
  if (payload.repeatAfterUnknown) {
    lines.push("An earlier payment could not be confirmed, so it may have gone through.");
  }
  const amount = `$${(payload.amountCents / 100).toFixed(2)}`;
  return {
    title: payload.repeatAfterUnknown
      ? `Pay ${amount} to ${payload.payee} again?`
      : `Pay ${amount} to ${payload.payee}?`,
    lines,
    amountCents: payload.amountCents,
  };
}

/**
 * Makes sure an action that is waiting for the buyer has one live approval link, and that the buyer
 * has been sent it. Code writes the text that carries the link, and the link is sealed
 * until send time. The model sees neither.
 */
async function ensureApprovalLink(ctx: ToolContext, action: ActionRow): Promise<ToolOutput> {
  if (action.status !== "awaiting_approval") {
    return describeExisting(action);
  }
  const canText = mayText(ctx);
  const step = await ctx.scope.run(async (tx) => {
    const live = await ctx.approvals.liveApproval(tx, action.id);
    if (live) {
      // A link exists already. Find the text that carries it, to see what became of it.
      const text = await ctx.outbox.findByKey(tx, idempotencyKey("approval-link", live.id));
      const sameEvent = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.eventId, ctx.eventId));
      const ours = text?.runId != null && sameEvent.some((run) => run.id === text.runId);
      return { text, fresh: false, ours };
    }
    if (!canText) {
      return "no_texts_left" as const;
    }
    if (ctx.approvalsAsked >= MAX_APPROVALS_PER_RUN) {
      return "out_of_links" as const;
    }
    const summary = summaryFor(action);
    const created = await ctx.approvals.create(tx, { action, summary });
    // The link and the text that carries it are written in one step. A crash cannot
    // leave a live link that no text will ever deliver: housekeeping sends what is recorded.
    const body = [
      summary.title,
      ...summary.lines,
      `Approve here: ${secretPlaceholder("approval_link")}`,
      `The link works once and expires in ${created.ttlMinutes} minutes.`,
    ].join("\n");
    const { action: text } = await recordText(
      ctx,
      tx,
      idempotencyKey("approval-link", created.approvalId),
      body,
      // The outbox starts the link's clock when this text is sent, refuses to send it once
      // the request has stopped waiting, and withdraws the request if the send clearly fails.
      {
        sealed: { approval_link: created.sealedLink },
        approval: { id: created.approvalId, actionId: action.id, ttlMinutes: created.ttlMinutes },
      },
    );
    return { text, fresh: true, ours: true };
  });
  if (step === "no_texts_left") {
    return {
      ok: false,
      error:
        "no more texts can go to the buyer in this run, so the buyer cannot be sent an approval link. Stop here.",
    };
  }
  if (step === "out_of_links") {
    return {
      ok: false,
      error: "this run has already asked the buyer to approve enough. Stop here.",
    };
  }
  if (step.fresh) {
    ctx.approvalsAsked += 1;
  }
  if (!step.text) {
    // A live link with no text on record can never be delivered. Withdraw the request.
    await ctx.scope.run(async (tx) => {
      await lockCustomer(tx, ctx.scope.customerId);
      await ctx.outbox.cancelWaiting(tx, action.id, "its approval link had no text to carry it");
      await ctx.approvals.voidFor(tx, action.id);
    });
    return NOT_SENT;
  }
  let status: TextStatus;
  if (step.text.status !== "approved") {
    // The text was dealt with earlier. Report what became of it. Only a text this same
    // event sent counts against this run: an older event's trouble is not this run's.
    status = settled(step.text.status);
    if (step.ours) {
      noteText(ctx, status);
    }
  } else if (canText) {
    status = await dispatchText(ctx, step.text);
  } else {
    // It is written down and housekeeping will send it. This run sends no more texts.
    return {
      ok: true,
      status: "waiting_for_buyer_approval",
      note: "The buyer's approval link has not gone out yet. It will be sent shortly. Do not ask again.",
    };
  }
  if (status === "failed") {
    // The outbox withdrew the request in the same step that marked the text as failed.
    return NOT_SENT;
  }
  if (status === "unknown") {
    return {
      ok: true,
      status: "waiting_for_buyer_approval",
      note: "The text with the buyer's approval link could not be confirmed. The buyer may not have it. Do not send another.",
    };
  }
  return describeExisting(action);
}

const NOT_SENT: ToolOutput = {
  ok: false,
  status: "not_sent",
  note: "The text with the buyer's approval link could not be sent, so nothing is waiting. Do not try again in this run.",
};

export type Proposal = { kind: "denied"; reason: string } | { kind: "action"; action: ActionRow };

/**
 * What one proposal is about, loaded inside the deciding transaction: what happened before
 * with the same payee, how policy decides, and what would be written down.
 */
export interface Subject {
  before: EarlierActions;
  decide(earlier: Earlier): Promise<PaymentDecision>;
  /** The payload to store. "repeat" is true when an earlier try could not be confirmed. */
  payload(repeat: boolean): Record<string, unknown>;
}

/**
 * Records a payment, or finds the one already recorded. Everything is
 * decided in one transaction: what happened before, what policy says, and what is written
 * down. Transactions for one customer take turns, so two requests that arrive together
 * cannot both find nothing and both go ahead.
 */
export async function propose(
  ctx: ToolContext,
  input: {
    kind: "payment.make";
    key: string;
    load(tx: Tx, now: Date): Promise<Subject>;
  },
): Promise<Proposal> {
  mustBeActing(ctx);
  const now = ctx.clock.now();
  return ctx.scope.run(async (tx): Promise<Proposal> => {
    await lockCustomer(tx, ctx.scope.customerId);
    // A re-run of this event reaches the same key. Report what already happened.
    const existing = await ctx.outbox.findByKey(tx, input.key);
    if (existing) {
      return { kind: "action", action: existing };
    }
    // Texting is how the buyer is told how a payment went. Once a text to the buyer could not
    // be confirmed, this run starts no more of them: it could not tell them the outcome,
    // and each failure would send them another notice.
    if (ctx.textUnconfirmed) {
      return {
        kind: "denied",
        reason:
          "a text to the buyer could not be confirmed, so nothing more is started for this event",
      };
    }
    const subject = await input.load(tx, now);
    const before = subject.before;
    // Asked twice while handling one event: point at the request that is already waiting.
    if (before.askedThisEvent) {
      return { kind: "action", action: before.askedThisEvent };
    }
    const verdict = await subject.decide(before.state);
    if (verdict.decision === "deny") {
      return { kind: "denied", reason: verdict.reason };
    }
    if (verdict.decision === "needs_approval" && ctx.approvalsAsked >= MAX_APPROVALS_PER_RUN) {
      return { kind: "denied", reason: "this run has already asked the buyer to approve enough" };
    }
    // Asking the buyer takes a text. A run that may send no more texts cannot ask.
    if (verdict.decision === "needs_approval" && !mayText(ctx)) {
      return {
        kind: "denied",
        reason:
          "this needs the buyer's approval, and no more texts can go to the buyer in this run",
      };
    }
    // The buyer's newer request replaces an older one still waiting for their tap, and ends its link.
    // But not while that link may still be on its way to them: a text cannot be called
    // back, and it would arrive carrying a dead link. That covers a text being sent right
    // now, and one whose outcome is unknown while its link is still live.
    const inDoubt = await tx
      .select({ payload: actions.payload, status: actions.status })
      .from(actions)
      .where(
        and(eq(actions.kind, "message.send"), inArray(actions.status, ["sending", "unknown"])),
      );
    for (const old of before.waiting) {
      let linkMayArrive = false;
      for (const text of inDoubt) {
        const carried = MessagePayload.safeParse(text.payload);
        const link = carried.success ? carried.data.approval : undefined;
        if (link?.actionId !== old.id) {
          continue;
        }
        if (text.status === "sending" || (await ctx.approvals.isLive(tx, link.id))) {
          linkMayArrive = true;
        }
      }
      if (linkMayArrive) {
        return { kind: "action", action: old };
      }
      if (!(await ctx.outbox.cancelWaiting(tx, old.id, "replaced by a newer request"))) {
        return {
          kind: "denied",
          reason: "the buyer has just approved an earlier request, and it is going out",
        };
      }
      await ctx.approvals.voidFor(tx, old.id);
    }
    const base = {
      customerId: ctx.scope.customerId,
      runId: ctx.runId,
      kind: input.kind,
      idempotencyKey: input.key,
      payload: subject.payload(before.state === "unknown_recently"),
    };
    // Policy never allows a payment outright, so every one is recorded to wait for the buyer's tap.
    const { action } = await ctx.outbox.record(tx, {
      ...base,
      status: "awaiting_approval",
      reason: verdict.reason,
    });
    return { kind: "action", action };
  });
}

/** Sends an approved action, or makes sure the buyer has the link for one that waits for them. */
async function carryOut(ctx: ToolContext, proposal: Proposal): Promise<ToolOutput> {
  if (proposal.kind === "denied") {
    return { ok: false, reason: proposal.reason };
  }
  const action = proposal.action;
  if (action.status === "awaiting_approval") {
    return ensureApprovalLink(ctx, action);
  }
  if (action.status !== "approved") {
    return describeExisting(action);
  }
  const result = await ctx.outbox.dispatch(ctx.scope, action.id);
  switch (result.status) {
    case "sent":
      return describeExisting({ ...action, status: "sent" });
    case "skipped":
      return { ok: true, status: "in_progress" };
    default:
      // Code sent the buyer a notice. If that could not be confirmed either, this run texts no more.
      if (result.notice === "unknown") {
        ctx.textUnconfirmed = true;
      }
      return {
        ok: false,
        status: result.status,
        note:
          result.notice === "sent"
            ? "The buyer has been told. Do not try again."
            : "Do not try again. The text telling the buyer may not have reached them.",
      };
  }
}

/** The answer when a reply with a web address would be the first text of the buyer's thread. */
export const FIRST_TEXT_ADDRESS_ERROR =
  "this would be the first text you send the buyer, and the first text cannot hold a web address. Answer in words first, with no web address; an address can go in a later text.";

const replyToCustomer = tool({
  name: "reply_to_customer",
  description:
    "Send a text message to the customer. This is the only way to speak to the buyer. A reply with finished true ends the work on this message at once: you are not asked again. If other tools are still needed, call them in the same answer as the reply, or send the reply with finished false and call them next.",
  args: z.object({
    text: shortText(1200),
    finished: z
      .boolean()
      .describe(
        "True when this text is the last thing you do for this message: the work ends at once and you are not asked again. False when you will call another tool after it.",
      ),
  }),
  trust: ANY_RUN,
  label: "talk only",
  async run(ctx, args) {
    // Noted for the runner, before anything can refuse the reply: it is what this call
    // said, whatever becomes of the text. It changes nothing about what is sent.
    ctx.replyFinished = args.finished;
    if (ctx.textUnconfirmed) {
      return {
        ok: false,
        error:
          "a text to the buyer could not be confirmed, so no more are sent for this event. Stop here.",
      };
    }
    if (optedOut(ctx)) {
      return { ok: false, error: OPTED_OUT_REPLY_ERROR };
    }
    if (ctx.textsTried >= MAX_TEXTS_PER_RUN) {
      return { ok: false, error: "this run has already sent the buyer enough texts. Stop here." };
    }
    // A reply may carry no web address but the stored page address of one of the buyer's own
    // cars (docs/listings.md, rule 11): every other one is taken out before anything else is
    // decided. Then the texting provider refuses a link in the first text of a thread, as cards
    // and plan links already know (threadHasOurText), so a reply that still holds one is
    // refused there. Both are read only when the reply holds an address, so an ordinary reply
    // costs no query.
    let text = args.text;
    let removed = 0;
    if (holdsAddress(args.text)) {
      const held = await ctx.scope.run(async (tx) => {
        const stored = await storedPageAddresses(tx, ctx.scope.customerId, ctx.clock.now());
        const reply = holdToStoredAddresses(args.text, stored);
        const refused =
          holdsAddress(reply.text) && !(await threadHasOurText(tx, ctx.conversationId));
        return { ...reply, refused };
      });
      if (held.refused) {
        return { ok: false, error: FIRST_TEXT_ADDRESS_ERROR };
      }
      text = held.text;
      removed = held.removed;
    }
    // What the model is told of the addresses taken out, when there were any: the count, and
    // the fixed note after any note the answer already has. Not for a reply an earlier run of
    // this event sent: its words were held when it was recorded, and this call sent nothing.
    const told = (answer: ToolOutput, delivered: boolean): ToolOutput => {
      if (removed === 0) {
        return answer;
      }
      const said = linksRemovedNote(removed, delivered);
      const note = typeof answer.note === "string" ? `${answer.note} ${said}` : said;
      return { ...answer, links_removed: removed, note };
    };
    // Tries are counted, not successes, so a provider that is failing is not hammered.
    const status = await sendToCustomer(ctx, ctx.nextKey("reply"), text);
    switch (status) {
      case "sent":
      case "in_progress":
        return told({ ok: true, status: "sent" }, true);
      case "already_sent":
        return {
          ok: true,
          status: "already_sent",
          note: "An earlier run of this event already sent the buyer this reply. Do not repeat it.",
        };
      case "unknown":
        return told(
          {
            ok: false,
            status: "unknown",
            note: "It could not be confirmed, and the buyer may have received it. Do not send it again.",
          },
          false,
        );
      default:
        return told(
          optedOut(ctx)
            ? { ok: false, status: "failed", note: `It did not go out: ${OPTED_OUT_REPLY_ERROR}` }
            : { ok: false, status: "failed", note: "It did not go out." },
          false,
        );
    }
  },
});

/** The longest name kept on the buyer's card. */
const NAME_MAX = 40;

/** The answer when the model tries to write the buyer's email. Fixed words. */
export const EMAIL_NOT_ON_CARD_ERROR =
  "the buyer's email address comes from their sign-up on the Ambaron website and cannot be set or changed in the chat. Do not store it here. If the buyer asks to change it, say that it cannot be changed yet.";

/**
 * Whether a field names the buyer's email or whether it is verified. Read loosely: any field with
 * the word email in it ("Email", "e-mail", "email address", "email_verified", "verified email"),
 * because the card's email comes only from the sign-up on the website, and a near spelling would
 * put a second, model-written address, or a model-written "verified", beside it for the next run
 * to read.
 */
function namesTheEmail(field: string): boolean {
  const key = field
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "_");
  return /(^|_)e_?mails?(_|$)/.test(key);
}

const updateCard = tool({
  name: "update_card",
  description:
    "Save a fact the buyer has just told you about themselves, such as their name, a size, a shade or a budget. Use only for what the buyer said in their own message. Never for payment details, a password, a date of birth or an identity number such as a driver's licence. Never for their email address or whether it is verified: the address comes from their sign-up on the Ambaron website and cannot be changed in the chat.",
  args: z.object({ field: shortText(60), value: shortText(500) }),
  trust: BUYER_WORDS_ONLY,
  label: "remembering",
  async run(ctx, args) {
    if (namesTheEmail(args.field)) {
      return { ok: false, error: EMAIL_NOT_ON_CARD_ERROR };
    }
    if (notForTheCard(args.field, args.value)) {
      return {
        ok: false,
        error:
          "payment details, passwords and identity numbers are not kept in the buyer's card, and nor is a date of birth or a driver's licence. Do not store them here.",
      };
    }
    // What the buyer is called is kept under one key, cleaned and cut, because it is later
    // shown to the model and in texts code writes.
    const isName = args.field.trim().toLowerCase() === "name";
    const field = isName ? "name" : args.field;
    const value = isName ? cleanLabel(args.value, NAME_MAX) : args.value;
    if (isName && !value) {
      return {
        ok: false,
        error: "that is not a name that can be kept. Ask the buyer what to call them.",
      };
    }
    await ctx.scope.run(async (tx) => {
      const [card] = await tx
        .select()
        .from(customerCards)
        .where(eq(customerCards.customerId, ctx.scope.customerId))
        .limit(1);
      const data = { ...(card?.data ?? {}), [field]: value };
      if (card) {
        await tx
          .update(customerCards)
          .set({ data, updatedAt: ctx.clock.now() })
          .where(eq(customerCards.customerId, ctx.scope.customerId));
      } else {
        await tx.insert(customerCards).values({ customerId: ctx.scope.customerId, data });
      }
    });
    return { ok: true };
  },
});

/** The longest payee kept, and the longest reason. */
const PAYEE_MAX = 80;
const REASON_MAX = 200;

const proposePayment = tool({
  name: "propose_payment",
  description:
    "Ask to pay someone for the buyer. The buyer approves on a page before any money moves. Amount is in cents.",
  args: z.object({
    amount_cents: z.number().int().positive().max(500_000),
    payee: shortText(PAYEE_MAX).describe("Who is paid, as the buyer named them."),
    reason: shortText(REASON_MAX).describe("What the payment is for."),
  }),
  trust: BUYER_WORDS_ONLY,
  label: "shopping",
  acts: true,
  onlyWith: "payOnBehalf",
  async run(ctx, args) {
    // The payee is a name from the model's reading of the buyer's words. It is cleaned as any
    // name from outside is, because it is shown on the approval page and in their texts.
    const payee = cleanLabel(args.payee, PAYEE_MAX);
    if (!payee) {
      return {
        ok: false,
        error: "that is not a payee that can be shown. Ask the buyer who to pay.",
      };
    }
    const proposal = await propose(ctx, {
      kind: "payment.make",
      key: ctx.nextKey("payment"),
      load: async (tx, now) => ({
        before: await earlierActions(tx, "payment.make", payee, now, ctx.eventId),
        // The stored text of the buyer's own recent messages, read when the run began: never the
        // model's view of them, and never what the model says the buyer said.
        decide: async (earlier) =>
          decidePayment({
            trust: ctx.trust,
            namedByBuyer: namedByBuyer({ trust: ctx.trust, buyerWords: ctx.buyerWords, payee }),
            earlierPayment: earlier,
          }),
        payload: (repeat) => ({
          amountCents: args.amount_cents,
          payee,
          reason: args.reason,
          ...(repeat ? { repeatAfterUnknown: true } : {}),
        }),
      }),
    });
    return carryOut(ctx, proposal);
  },
});

const rememberObservation = tool({
  name: "remember_observation",
  description:
    "Note something someone else, an email or a web page said. It is kept apart from the buyer's card until the buyer confirms it.",
  args: z.object({ content: shortText(1000) }),
  trust: ANY_RUN,
  label: "remembering",
  async run(ctx, args) {
    await ctx.scope.run((tx) =>
      tx.insert(observations).values({
        customerId: ctx.scope.customerId,
        // The source is the kind of run, set by code. A note from outside stays marked as such.
        source: sourceOf(ctx.trust),
        content: args.content,
      }),
    );
    return { ok: true };
  },
});

const createTask = tool({
  name: "create_task",
  description: "Keep an open item for later, with an optional due time in ISO 8601 form.",
  args: z.object({
    title: shortText(200),
    due_at: z.iso.datetime({ offset: true }).optional().describe("Null when there is no due time."),
  }),
  trust: ANY_RUN,
  label: "tracking",
  async run(ctx, args) {
    const [row] = await ctx.scope.run((tx) =>
      tx
        .insert(tasks)
        .values({
          customerId: ctx.scope.customerId,
          title: args.title,
          source: sourceOf(ctx.trust),
          dueAt: args.due_at ? new Date(args.due_at) : null,
          // Every task records what it rests on, so a change underneath can cancel it.
          basis: [{ type: "event", id: ctx.eventId }],
        })
        .returning({ id: tasks.id }),
    );
    return { ok: true, task_id: row?.id };
  },
});

/**
 * The parts of this file that a folder's tools are built from. A folder's factory takes
 * this, so that it imports only types from here and the two files do not load each other.
 */
export interface ToolKit {
  recordText: typeof recordText;
  dispatchText: typeof dispatchText;
  mayText: typeof mayText;
  /** For a tool that acts without reaching propose (reply_to_dealer): asked by the tool itself. */
  mustBeActing: typeof mustBeActing;
}

const KIT: ToolKit = { recordText, dispatchText, mayText, mustBeActing };

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
const ALL_TOOLS: ToolDef<any>[] = [
  replyToCustomer,
  updateCard,
  proposePayment,
  rememberObservation,
  createTask,
  // A buyer's saved searches (docs/searches.md), their plan (docs/billing.md) and the two
  // tools of an alert run (docs/alerts.md). Each folder owns its own list.
  ...searchTools(KIT),
  ...billingTools(KIT),
  // The Buying Pass's purchase (docs/pass.md).
  ...passTools(KIT),
  // The buyer's own moves with a dealer, each an email that waits for their YES (docs/dealers.md,
  // "Negotiation").
  ...passMoveTools(KIT),
  ...alertTools(KIT),
  // The buyer's own run's way to turn unasked texts off for a stop in words the opt-out gate does
  // not read (docs/alerts.md, rule 11).
  ...stopTools(KIT),
  // The out-the-door estimate and the plan's features built on it (the side-by-side
  // comparison has a list of its own, docs/listings.md), and the dealer channel with the
  // Buying Pass, which is empty until that part adds its tools.
  ...estimateTools(KIT),
  ...compareTools(KIT),
  ...dealerTools(KIT),
  // A dealer's run's own tools (docs/dealers.md, "A dealer's run").
  ...dealerRunTools(KIT),
  // The cars a household owns (docs/vehicles.md, "The tools").
  ...carTools(KIT),
  // Step 4: owner alerts: the renewal dates of a saved vehicle (docs/owner-alerts.md, "The tool").
  ...ownerAlertTools(KIT),
  // End of step 4: owner alerts.
  // Step 4: repair shops found for a saved vehicle, and the question that asks to approve calls
  // to them (docs/shops.md, "The tools").
  ...shopTools(KIT),
  // Step 4: owner agent: the member's car work beside the shops: the free check's link, the shops'
  // quotes so far and the owner's own estimate, recalls, loan arithmetic, renewal dates and the
  // year's savings (docs/owner-agent.md, "The tools").
  ...ownerAgentTools(KIT),
  // Texts and calls to dealers, each waiting for the buyer's YES (docs/reaching.md).
  ...reachingTools(KIT),
];

/**
 * Each tool's arguments as JSON Schema, made once from its zod schema. What the model is
 * shown and the step that reads its arguments back both work from this.
 */
const PARAMETERS = new Map<string, Record<string, unknown>>(
  ALL_TOOLS.map((def) => [def.name, z.toJSONSchema(def.args) as Record<string, unknown>]),
);

/** Whether a tool's setting allows it in this run. A tool with no setting always passes. */
function switchedOn(def: ToolDef<unknown>, on: { payOnBehalf?: boolean | undefined }): boolean {
  return def.onlyWith === undefined || on[def.onlyWith] === true;
}

/** The tools a run of this kind is offered. A run never sees a tool it may not use. */
export function toolsFor(trust: Trust, on: { payOnBehalf?: boolean | undefined } = {}): ToolSpec[] {
  return ALL_TOOLS.filter((def) => def.trust.includes(trust) && switchedOn(def, on)).map((def) => ({
    name: def.name,
    description: def.description,
    parameters: PARAMETERS.get(def.name) ?? {},
  }));
}

/**
 * Runs one tool call from the model. The name is checked against what this run may use and
 * the arguments are checked against the tool's schema before anything happens.
 *
 * Before that check, `readArguments` takes out every optional argument the model filled
 * with "nothing" (null, a blank, the all-zeros id). This is the only place a tool's
 * schema is applied, so no tool can be reached past that step.
 */
export async function executeTool(
  ctx: ToolContext,
  name: string,
  rawArguments: string,
  // Only a test passes this, to put a tool of its own through the same checks.
  // biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
  tools: readonly ToolDef<any>[] = ALL_TOOLS,
): Promise<ToolOutput> {
  const def = tools.find((candidate) => candidate.name === name);
  if (!def?.trust.includes(ctx.trust) || !switchedOn(def, ctx)) {
    return { ok: false, error: `the tool "${name}" is not available in this run` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return { ok: false, error: "the arguments were not valid JSON" };
  }
  // A tool a test passed in is not in the map, and is read from its own schema.
  const read = readArguments(PARAMETERS.get(def.name) ?? z.toJSONSchema(def.args), parsed);
  if (!read.ok) {
    return { ok: false, error: read.error };
  }
  const checked = def.args.safeParse(read.value);
  if (!checked.success) {
    return { ok: false, error: `invalid arguments: ${z.prettifyError(checked.error)}` };
  }
  ctx.actingTool = def.acts === true;
  try {
    return await def.run(ctx, checked.data);
  } catch (error) {
    if (error instanceof ClaimLost) {
      // Another run owns this event now. The whole run stops, not just this tool.
      throw error;
    }
    // The model is told only that it failed. The details can hold database text, so they
    // go on the run's record for a person to read, not into the conversation.
    ctx.toolErrors.push(`${name}: ${safeErrorText(error)}`);
    return { ok: false, error: "the tool failed. Do not try it again in this run." };
  }
}

/**
 * Stops a tool that is not marked `acts` from proposing an action. The mark is what sends
 * a step to the acting model, so a tool that got to `propose` without it would have its
 * action decided by whichever model happened to ask. executeTool turns the failure into
 * "the tool failed", and it is kept on the run's record.
 */
export function mustBeActing(ctx: Pick<ToolContext, "actingTool">): void {
  if (!ctx.actingTool) {
    throw new Error("a tool that is not marked as acting tried to propose an action");
  }
}

/**
 * Whether a tool call is for a tool that acts. Asked by the runner of the tool's own
 * declaration, never of the model: a model's word that its call is harmless, or that it
 * is important, decides nothing about which model answers.
 */
export function toolActs(name: string): boolean {
  return ALL_TOOLS.some((def) => def.name === name && def.acts === true);
}

/** Whether a call to this tool ends the run once it answers ok. Asked of the tool's own declaration. */
export function toolEndsRun(name: string): boolean {
  return ALL_TOOLS.some((def) => def.name === name && def.endsRun === true);
}

/** Every tool's name and whether it is marked as acting, for the test that checks the marks. */
export function toolMarks(): { name: string; acts: boolean }[] {
  return ALL_TOOLS.map((def) => ({ name: def.name, acts: def.acts === true }));
}

/** A tool's label from its own declaration, or undefined for a name that is no tool. */
export function toolLabel(name: string): ToolLabel | undefined {
  return ALL_TOOLS.find((def) => def.name === name)?.label;
}

/** Builds the per-run key maker: the nth use of a label in one event always gets the same key. */
export function keyMaker(eventId: string): (label: string) => string {
  const counts = new Map<string, number>();
  return (label) => {
    const n = (counts.get(label) ?? 0) + 1;
    counts.set(label, n);
    return idempotencyKey("event", eventId, label, n);
  };
}

/** The buyer's own most recent messages in a thread, newest first. Call inside the buyer's scope. */
export async function buyerRecentWords(
  tx: Tx,
  conversationId: string,
  limit = 6,
): Promise<string[]> {
  const rows = await tx
    .select({ body: messages.body })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.direction, "in")))
    .orderBy(desc(messages.seq))
    .limit(limit);
  return rows.map((row) => row.body);
}
