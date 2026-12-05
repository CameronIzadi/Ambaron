// What the Buying Pass's billing does (docs/pass.md). A pass changes only from what the payment
// provider says when asked, by the rule a plan follows (docs/billing.md, rule 12): a delivery
// or a buyer's ask is only a prompt, the latest ask wins, and housekeeping asks again for every
// pass an answer is still owed for. A pass.changed event asks no model: code applies the answer
// and sends fixed wording. The checkout link is made by code and sealed at once.

import type { ActionRow, Outbox } from "../actions/outbox.js";
import type { Config } from "../config.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import { eachWithProgress } from "../core/progress.js";
import type { Db } from "../db/client.js";
import { ensureCustomerConversation } from "../db/queries.js";
import { type Claim, customerScope, type Scope } from "../db/scope.js";
import { lockDealerKeys } from "../dealers/locks.js";
import type { ReplyAsks } from "../dealers/reply-asks.js";
import type { PassChanged } from "../events/types.js";
import type { SearchRow } from "../searches/fields.js";
import type { Vault } from "../secrets/vault.js";
import type { PacingSettings } from "../timers/pacing.js";
import { eventArrival, type ReachCounts, recordPassAskIn, type StoredReach } from "./pass-asks.js";
import { recordPassDecision } from "./pass-decide.js";
import type { PassPlans } from "./pass-plan.js";
import { countMembers, type PassReach, type ReachResult } from "./pass-reach.js";
import type { PassAppliedBy } from "./pass-refund-store.js";
import {
  applyPassAnswer,
  askToEndPass,
  claimPassLookup,
  databaseNow,
  type EndAskRefused,
  endExpiredFor,
  endExpiredPasses,
  type OfferRefused,
  openPasses,
  passesDue,
  passesOwed,
  passesWithFailedEmails,
  passForPayment,
  passForSession,
  type RefundNow,
  refundDeadlines,
  refundForOurFailure,
  refundNow,
  type StoredPass,
  sessionStored,
  startPassLookup,
  storeOffer,
} from "./pass-store.js";
import { type EndAsk, type PassSettings, passOfferText } from "./pass-wording.js";
import {
  type PassCheckout,
  type PassPresent,
  type PaymentsAdapter,
  PaymentsError,
  type ProviderRefundRecord,
} from "./payments.js";
import {
  RECONCILE_AGAIN_MINUTES,
  RECONCILE_BATCH,
  RECONCILE_FIRST_MINUTES,
  type ReconcilePass,
} from "./service.js";
import { providerCustomerOf } from "./store.js";
import type { PassPrompt } from "./stripe.js";

/**
 * When an offered pass is asked about again if nothing has been heard of it: a day and an hour,
 * so the ask comes after the 24 hours Stripe gives a checkout before it expires, when its answer
 * is paid or expired. Set when the checkout is made, and again after an answer that it is still
 * open or still processing.
 */
export const OFFER_ASK_AGAIN_MINUTES = 25 * 60;

/** The most passes of one buyer asked about for one event. A buyer has one or two at most. */
const PASSES_PER_EVENT = 5;

/**
 * Why a checkout the provider made cannot be offered, in fixed words, or undefined when it can:
 * it must be the bound customer's, a one-time payment, in US dollars, and at the price the offer
 * states before any promotion code. STRIPE_PRICE_PASS and PASS_PRICE_DOLLARS are kept the same by
 * hand, so this is what stops a text that states one price for a checkout that charges another.
 */
export function checkoutFault(
  made: PassCheckout,
  providerCustomerId: string,
  priceDollars: number,
): string | undefined {
  if (made.providerCustomerId !== providerCustomerId) {
    return "the pass checkout is not for the buyer's provider customer";
  }
  if (made.mode !== "payment") {
    return "the pass checkout is not a one-time payment";
  }
  if (made.currency !== "usd") {
    return "the pass checkout is not in US dollars";
  }
  if (made.amountSubtotalCents !== priceDollars * 100) {
    return "the pass checkout's price is not the price the offer states";
  }
  return undefined;
}

function minutesFrom(at: Date, minutes: number): Date {
  return new Date(at.getTime() + minutes * 60_000);
}

/** A pass.changed event, as the runner hands it over. */
export interface PassEventInput {
  /** The buyer's scope, holding the event's claim: every transaction renews it. */
  scope: Scope;
  eventId: string;
  event: PassChanged;
}

/** What a pass.changed event does. No model is asked. */
export interface PassEvents {
  apply(input: PassEventInput): Promise<{ replied: boolean }>;
}

/** What became of the buyer's earlier checkout, settled before a new one may be made. */
export type EarlierCheckout =
  /** None is open now: a new checkout may be made. */
  | { kind: "none" }
  /** The buyer has a live pass, made live just now (with its text) or before. */
  | { kind: "live"; text?: ActionRow | undefined }
  /** A payment for it is still going through: no second checkout. */
  | { kind: "processing" }
  /** Its state could not be read, or it could not be expired: no new checkout either. */
  | { kind: "unchecked" };

/**
 * The pass's links and checkouts, as start_buying_pass reaches them. Neither the tool nor anything
 * it returns holds a checkout's address in the clear, so none can reach a tool's output, the
 * trace or the model.
 */
export interface PassLinks {
  /** True only while PASS_SALES is on and payments are connected. Off, nothing reaches a provider. */
  readonly onSale: boolean;
  /**
   * The pass's price and length, for its texts, and the second wave's numbers, which the note
   * states (src/billing/pass-note.ts).
   */
  readonly settings: PassNoteSettings;
  /**
   * The plans of first emails (src/billing/pass-plan.ts), which send_dealer_plan reaches. Left out
   * while the dealer channel is off: no plan is made, and none is owed.
   */
  readonly plans: PassPlans | undefined;
  /** QUOTES_SIDE_BY_SIDE_MAX: the most quotes show_quotes puts side by side. */
  readonly quotesSideBySideMax: number;
  /**
   * The emails to a dealer that wait for the buyer's YES (src/dealers/reply-asks.ts), which
   * ask_dealer and answer_dealer reach. Left out while the dealer channel is off.
   */
  readonly replyAsks?: ReplyAsks | undefined;
  /**
   * Asks the provider about the buyer's open checkout, if there is one, and settles it before a
   * new one may be made (docs/pass.md, rule 2): paid, it is applied and no new checkout is made;
   * still open, it is expired at the provider first; unreadable, or not expired, nothing new is
   * made.
   */
  settleEarlier(customerId: string): Promise<EarlierCheckout>;
  /**
   * Ends the buyer's live pass if the database's clock has reached its end, as housekeeping
   * would, so a pass that ran out before housekeeping came round neither blocks a new one nor is
   * reported as live.
   */
  endIfOver(customerId: string): Promise<void>;
  /**
   * Where the buyer stands under the refund rule now: which case a live pass is in, or where the
   * latest ended pass's refund stands.
   */
  refundNow(customerId: string): Promise<RefundNow | undefined>;
  /**
   * Records the one question that says what ending the buyer's live pass now would mean, and the
   * request it answers (docs/pass.md, "Ending on the buyer's word"). Changes nothing else.
   */
  askToEnd(input: {
    customerId: string;
    reason: EndAsk;
    textKey: string;
    runId: string;
    conversationId: string;
  }): Promise<{ action: ActionRow } | { refused: EndAskRefused }>;
  /**
   * Makes a pass checkout for the buyer and stores it as an offered pass, with the text that
   * offers it and the buyer's ask, in one transaction (docs/pass.md, rule 2, and "One decision an
   * event"). Refused before the provider is asked when the reach is below PASS_REACH_MIN, and in
   * the transaction when the reach counted again under the dealers' locks is: `counts` is then
   * the reach the too-few text is written from. Throws when the provider fails.
   */
  offer(input: OfferInput): Promise<OfferResult>;
  /** PASS_REACH_MIN: the fewest reachable dealers the pass is offered with. */
  readonly reachMin: number;
  /**
   * The reach for one of the buyer's searches, worked out by code as the owner
   * (src/billing/pass-reach.ts). "failed" when the listings query failed or no reach is wired.
   */
  reach(input: { customerId: string; search: SearchRow }): Promise<ReachResult>;
  /** Records a decision that is not an offer, as the owner (src/billing/pass-decide.ts). */
  decide(input: Parameters<typeof recordPassDecision>[2]): ReturnType<typeof recordPassDecision>;
}

/** What Passes.offer is given. */
export interface OfferInput {
  customerId: string;
  /** The event's decision key (passDecisionKey): the text's, and the ask's. */
  textKey: string;
  runId: string;
  conversationId: string;
  /** The reach the offer's text begins with (docs/pass.md, "The reach shown before paying"). */
  reach: StoredReach;
  /** The event's claim, renewed in the offer's transaction. */
  claim?: Claim | undefined;
  /** The ask recorded with the offer, in its transaction; left out only by tests of the offer alone. */
  ask?: { eventId: string; searchId: string; zip: string; at: Date } | undefined;
}

/** What came of Passes.offer. */
export type OfferResult =
  | { action: ActionRow }
  | { refused: OfferRefused; stored: boolean; counts?: ReachCounts | undefined };

/** The pass's settings the note reads beside its price and length. */
export type PassNoteSettings = PassSettings &
  Partial<
    Pick<
      Config,
      | "PASS_SECOND_WAVE_MIN_QUOTES"
      | "PASS_SECOND_WAVE_AFTER_BUSINESS_DAYS"
      | "QUOTES_SIDE_BY_SIDE_MAX"
    >
  >;

export interface PassesDeps {
  db: Db;
  outbox: Outbox;
  vault: Vault;
  clock: Clock;
  /** The payment provider. Left out when payments are off: then no pass can be sold. */
  payments?: PaymentsAdapter | undefined;
  /** The one place a buyer is bound to a provider customer (docs/billing.md, rule 8). */
  billing: { providerCustomerFor(customerId: string): Promise<string> };
  settings: PassNoteSettings & {
    PASS_SALES: "on" | "off";
    PASS_OUTREACH_FAILURE_DAYS: number;
    PASS_REFUND_REPLAY_MARGIN_MINUTES: number;
  };
  /** The reach shown before paying. Left out, every reach "failed" and nothing is offered. */
  reach?: PassReach | undefined;
  /** PASS_REACH_MIN. Left out, 2, the setting's default. */
  reachMin?: number | undefined;
  /** The ladder of pacing, for the live text (newsWaitsOnPacing). Left out, the provider's. */
  pacing?: PacingSettings | undefined;
  /**
   * The plans of first emails (src/billing/pass-plan.ts): made and sent for the buyer's approval
   * right after a pass becomes live, and by housekeeping when owed. Left out (the dealer channel
   * off), no plan is made.
   */
  plans?: PassPlans | undefined;
  /** The emails that wait for the buyer's YES. Left out (the dealer channel off), none is made. */
  replyAsks?: ReplyAsks | undefined;
  /**
   * Told after each pass reconcile asked about, and after each pass refundOurFailures looked at,
   * that housekeeping has moved on.
   */
  onProgress?: (() => void) | undefined;
}

export class Passes implements PassEvents, PassLinks {
  constructor(private readonly deps: PassesDeps) {}

  get onSale(): boolean {
    return this.deps.settings.PASS_SALES === "on" && this.deps.payments !== undefined;
  }

  get reachMin(): number {
    return this.deps.reachMin ?? 2;
  }

  reach(input: { customerId: string; search: SearchRow }): Promise<ReachResult> {
    return this.deps.reach
      ? this.deps.reach.workOut(input)
      : Promise.resolve({ kind: "failed" as const });
  }

  decide(input: Parameters<typeof recordPassDecision>[2]): ReturnType<typeof recordPassDecision> {
    return recordPassDecision(this.deps.db, this.deps.outbox, input);
  }

  get settings(): PassNoteSettings {
    return this.deps.settings;
  }

  get plans(): PassPlans | undefined {
    return this.deps.plans;
  }

  get replyAsks(): ReplyAsks | undefined {
    return this.deps.replyAsks;
  }

  get quotesSideBySideMax(): number {
    return this.deps.settings.QUOTES_SIDE_BY_SIDE_MAX ?? 4;
  }

  /**
   * Housekeeping's plans owed (PassPlans.planOwed), after the passes that have run out are ended:
   * none while no plan is wired.
   */
  planOwed(): Promise<number> {
    return this.deps.plans ? this.deps.plans.planOwed() : Promise.resolve(0);
  }

  /**
   * After an answer made a pass live and its texts were dispatched: the plan of first emails is
   * made and sent for approval (PassPlans.afterLive), which never throws.
   */
  private async afterLive(
    done: { madeLive?: true | undefined } | undefined,
    customerId: string,
    appliedBy: PassAppliedBy,
  ): Promise<void> {
    if (done?.madeLive && this.deps.plans) {
      await this.deps.plans.afterLive(customerId, appliedBy);
    }
  }

  async apply(input: PassEventInput): Promise<{ replied: boolean }> {
    const { scope, event } = input;
    // The route matched the event to this buyer from the stored pass, and the runner opened their
    // scope from it. A scope for anyone else would change the wrong buyer's pass.
    if (event.customerId !== scope.customerId) {
      throw new Error("a pass event was handed to another buyer's scope");
    }
    const payments = this.deps.payments;
    if (!payments || payments.name !== event.provider) {
      console.warn(
        "pass: a pass event names no checkout of the connected provider, so nothing changed",
      );
      return { replied: false };
    }
    // Found in the buyer's own scope, which renews the event's hold first, so a run that was
    // replaced stops here, before the owner's writes.
    const conversationId = await scope.run((tx) =>
      ensureCustomerConversation(tx, scope.customerId),
    );
    // The event names the buyer and not the pass: the session's id is carried nowhere. The
    // delivery marked its pass owed, so every owed pass of the buyer's is asked about.
    const owed = await passesOwed(this.deps.db, {
      customerId: scope.customerId,
      provider: payments.name,
      limit: PASSES_PER_EVENT,
    });
    let replied = false;
    for (const pass of owed) {
      const lookupSeq = await startPassLookup(this.deps.db, {
        passId: pass.id,
        customerId: pass.customerId,
        due: minutesFrom(this.deps.clock.now(), RECONCILE_FIRST_MINUTES),
      });
      if (lookupSeq === undefined) {
        continue;
      }
      const done = await this.askAndApply(payments, pass, lookupSeq, conversationId, {
        appliedBy: "delivery",
      });
      replied = (await this.sendWhatWasRecorded(scope, done)) || replied;
      await this.afterLive(done, pass.customerId, "delivery");
    }
    return { replied };
  }

  /**
   * The housekeeping pass for passes (docs/pass.md, rule 2), beside Billing.reconcile and by its
   * rules: at most RECONCILE_BATCH passes whose ask is due, the longest due first, each claimed
   * with its time moved out by RECONCILE_AGAIN_MINUTES before the provider is asked outside any
   * transaction, and its answer applied only while no later ask has started.
   */
  async reconcile(): Promise<ReconcilePass> {
    const done: ReconcilePass = { asked: 0, applied: 0, postponed: 0 };
    const payments = this.deps.payments;
    if (!payments) {
      return done;
    }
    const due = await passesDue(this.deps.db, {
      provider: payments.name,
      now: this.deps.clock.now(),
      limit: RECONCILE_BATCH,
    });
    for (const pass of eachWithProgress(due, this.deps.onProgress)) {
      const now = this.deps.clock.now();
      const lookupSeq = await claimPassLookup(this.deps.db, {
        passId: pass.id,
        customerId: pass.customerId,
        now,
        until: minutesFrom(now, RECONCILE_AGAIN_MINUTES),
      });
      if (lookupSeq === undefined) {
        continue;
      }
      done.asked += 1;
      try {
        const scope = customerScope(this.deps.db, pass.customerId);
        const conversationId = await scope.run((tx) =>
          ensureCustomerConversation(tx, pass.customerId),
        );
        const result = await this.askAndApply(payments, pass, lookupSeq, conversationId, {
          appliedBy: "reconcile",
        });
        if (!result.asked) {
          done.postponed += 1;
          console.warn(
            `pass: a pass could not be asked about again, so it is asked again later (customer ${pass.customerId})`,
          );
          continue;
        }
        if (result.applied) {
          done.applied += 1;
        }
        await this.sendWhatWasRecorded(scope, result);
        await this.afterLive(result, pass.customerId, "reconcile");
      } catch {
        // Claiming the ask has put it off already, so a later pass tries again.
        done.postponed += 1;
        console.warn(
          `pass: a pass could not be asked about again, so it is asked again later (customer ${pass.customerId})`,
        );
      }
    }
    return done;
  }

  askToEnd(input: {
    customerId: string;
    reason: EndAsk;
    textKey: string;
    runId: string;
    conversationId: string;
  }): Promise<{ action: ActionRow } | { refused: EndAskRefused }> {
    return askToEndPass(this.deps.db, this.deps.outbox, { ...input, now: this.deps.clock.now() });
  }

  refundNow(customerId: string): Promise<RefundNow | undefined> {
    return refundNow(this.deps.db, customerId);
  }

  async endIfOver(customerId: string): Promise<void> {
    await endExpiredFor(this.deps.db, customerId);
  }

  /**
   * Housekeeping's hand-over to the owner of every refund whose outcome is still not known as the
   * key's 24 hours run out, less the margin (docs/pass.md, rule 12): no provider call, so it is
   * reached whether or not the provider can be read.
   */
  refundDeadlines(): Promise<number> {
    return refundDeadlines(this.deps.db, this.deps.settings.PASS_REFUND_REPLAY_MARGIN_MINUTES);
  }

  /**
   * Housekeeping's end of the passes that have run out (docs/pass.md, rule 7):
   * before the timer pass, so the text that tells the buyer is planned in the same housekeeping.
   */
  endExpired(): Promise<number> {
    return endExpiredPasses(this.deps.db);
  }

  /**
   * Housekeeping's case (b) of the two refunds (docs/pass.md, "When a failure of ours prevents
   * outreach"): every live pass whose buyer has a failed email to a dealer is looked at, and one
   * that a failure of ours has kept from any dealer for PASS_OUTREACH_FAILURE_DAYS is cancelled and
   * refunded, with one apology, outside the buyer's quiet hours. Returns how many it ended.
   */
  async refundOurFailures(): Promise<number> {
    let ended = 0;
    const due = {
      now: this.deps.clock.now(),
      days: this.deps.settings.PASS_OUTREACH_FAILURE_DAYS,
    };
    // Each pass waits on the texting and payment providers, so housekeeping gives its sign after
    // each one (src/core/progress.ts).
    for (const pass of eachWithProgress(
      await passesWithFailedEmails(this.deps.db, due),
      this.deps.onProgress,
    )) {
      const send = await refundForOurFailure(this.deps.db, this.deps.outbox, {
        ...pass,
        days: this.deps.settings.PASS_OUTREACH_FAILURE_DAYS,
        now: this.deps.clock.now(),
      });
      if (send.length === 0) {
        continue;
      }
      ended += 1;
      const scope = customerScope(this.deps.db, pass.customerId);
      for (const action of send) {
        // The apology is a money notice: the outbox holds it through the night and keeps it for a
        // buyer who said STOP. If a send does not happen now, the outbox's sweep sends it.
        await this.deps.outbox.dispatch(scope, action.id);
      }
      // The refund it opened is worked now, once the payment's present state is read.
      await this.workOwed(pass.customerId);
    }
    return ended;
  }

  /**
   * Asks the provider about every pass of the buyer's that is owed an ask, at most five, and
   * sends what the answers record: a refund's one request, money notices, a live text. The pass's
   * gate calls it after a YES opens a refund, so the refund need not wait for housekeeping.
   */
  async workOwed(customerId: string): Promise<void> {
    const payments = this.deps.payments;
    if (!payments) {
      return;
    }
    const scope = customerScope(this.deps.db, customerId);
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    const owed = await passesOwed(this.deps.db, {
      customerId,
      provider: payments.name,
      limit: PASSES_PER_EVENT,
    });
    for (const pass of owed) {
      const lookupSeq = await startPassLookup(this.deps.db, {
        passId: pass.id,
        customerId,
        due: minutesFrom(this.deps.clock.now(), RECONCILE_FIRST_MINUTES),
      });
      if (lookupSeq === undefined) {
        continue;
      }
      const done = await this.askAndApply(payments, pass, lookupSeq, conversationId, {
        appliedBy: "reconcile",
      });
      await this.sendWhatWasRecorded(scope, done);
      await this.afterLive(done, customerId, "reconcile");
    }
  }

  /** Sends what applying an answer recorded: the refund's request first, then the texts. */
  private async sendWhatWasRecorded(
    scope: Scope,
    done: {
      refund?: ActionRow | undefined;
      text?: ActionRow | undefined;
      texts?: ActionRow[] | undefined;
    },
  ): Promise<boolean> {
    let replied = false;
    if (done.refund) {
      await this.deps.outbox.dispatch(scope, done.refund.id);
    }
    for (const text of [...(done.texts ?? []), ...(done.text ? [done.text] : [])]) {
      // If this send does not happen now, the outbox's sweep sends the recorded text.
      const sent = await this.deps.outbox.dispatch(scope, text.id);
      replied ||= sent.status === "sent";
    }
    return replied;
  }

  /**
   * The pass event a verified delivery about this checkout, or this payment, is a prompt for, if
   * a stored pass names it.
   */
  passFor(prompt: PassPrompt): Promise<PassChanged | undefined> {
    const payments = this.deps.payments;
    if (!payments) {
      return Promise.resolve(undefined);
    }
    const owedBy = minutesFrom(this.deps.clock.now(), RECONCILE_FIRST_MINUTES);
    if (prompt.paymentId !== undefined) {
      return passForPayment(this.deps.db, {
        provider: payments.name,
        paymentId: prompt.paymentId,
        eventId: prompt.eventId,
        owedBy,
      });
    }
    return passForSession(this.deps.db, {
      provider: payments.name,
      sessionId: prompt.sessionId,
      eventId: prompt.eventId,
      owedBy,
    });
  }

  async settleEarlier(customerId: string): Promise<EarlierCheckout> {
    const payments = this.needPayments();
    // A live pass whose end has passed is ended first, so it does not stand in for a live one.
    await this.endIfOver(customerId);
    const open = await openPasses(this.deps.db, customerId);
    if (open.some((pass) => pass.status === "live")) {
      return { kind: "live" };
    }
    const offered = open.find((pass) => pass.status === "offered");
    if (!offered) {
      return { kind: "none" };
    }
    const lookupSeq = await startPassLookup(this.deps.db, {
      passId: offered.id,
      customerId,
      due: minutesFrom(this.deps.clock.now(), RECONCILE_FIRST_MINUTES),
    });
    if (lookupSeq === undefined) {
      return { kind: "unchecked" };
    }
    const scope = customerScope(this.deps.db, customerId);
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, customerId));
    // The buyer's own ask: the live text, if this makes the pass live, goes at once. The plan of
    // first emails is left to housekeeping (planOwed), so it follows the live text the tool sends.
    const result = await this.askAndApply(payments, offered, lookupSeq, conversationId, {
      expireOpen: true,
      appliedBy: "ask",
    });
    if (!result.asked || !result.applied) {
      return { kind: "unchecked" };
    }
    if (result.status === "live") {
      return { kind: "live", text: result.text };
    }
    if (result.status === "ended") {
      return { kind: "none" };
    }
    return result.present?.kind === "processing" ? { kind: "processing" } : { kind: "unchecked" };
  }

  async offer(input: OfferInput): Promise<OfferResult> {
    const payments = this.needPayments();
    // No checkout without a reach at or above the minimum (docs/pass.md, rule 2): asked before
    // the provider is, so no session is made for an offer that cannot be made.
    if (input.reach.counts.reachable < this.reachMin) {
      return { refused: "reach_below_minimum", stored: false, counts: input.reach.counts };
    }
    const providerCustomerId = await this.deps.billing.providerCustomerFor(input.customerId);
    // Its own key for the provider, made from the text's, so a second try of the same text gets
    // the same checkout back rather than a second one.
    const made = await payments.createPassCheckout({
      customerRef: input.customerId,
      idempotencyKey: idempotencyKey("pass-checkout", input.textKey),
      providerCustomerId,
    });
    const { url, sessionId } = made;
    // Checked before the link can be texted: a link is never sent for a checkout of another
    // customer's, one that is not a one-time payment, or a price the offer does not state.
    const fault = checkoutFault(made, providerCustomerId, this.deps.settings.PASS_PRICE_DOLLARS);
    if (fault) {
      if (!(await sessionStored(this.deps.db, payments.name, sessionId))) {
        await payments.expireCheckout({ providerCustomerId, sessionId }).catch(() => undefined);
      }
      throw new PaymentsError(fault);
    }
    const now = this.deps.clock.now();
    const reach = input.reach;
    const ask = input.ask;
    // The reach as counted again in the offer's transaction, under the dealers' locks.
    let recounted: ReachCounts | undefined;
    let stored: Awaited<ReturnType<typeof storeOffer>>;
    try {
      stored = await storeOffer(this.deps.db, this.deps.outbox, {
        customerId: input.customerId,
        provider: payments.name,
        sessionId,
        sealedLink: this.deps.vault.seal(url),
        textKey: input.textKey,
        runId: input.runId,
        conversationId: input.conversationId,
        claim: input.claim,
        // The buyer's lock is held (storeOffer takes it first); the dealers' come after it, by
        // the one order (src/dealers/locks.ts), so a no committed while the session was being
        // made is counted.
        body: async (tx) => {
          await lockDealerKeys(tx, { dealerIds: reach.members.map((member) => member.dealerId) });
          recounted = await countMembers(tx, reach.members, reach.found);
          return recounted.reachable < this.reachMin
            ? undefined
            : passOfferText(this.deps.settings, recounted);
        },
        alongside: ask
          ? async (tx) =>
              recordPassAskIn(tx, {
                customerId: input.customerId,
                searchId: ask.searchId,
                zip: ask.zip,
                outcome: "offered",
                key: input.textKey,
                arrival: await eventArrival(tx, ask.eventId),
                at: ask.at,
                reach: { ...reach, counts: recounted ?? reach.counts },
              })
          : undefined,
        askBy: minutesFrom(now, OFFER_ASK_AGAIN_MINUTES),
        now,
      });
    } catch (error) {
      // The transaction failed (the claim was lost, the database went away): no text carries the
      // checkout's link, so it is expired at the provider, as far as that can be done, unless a
      // stored pass names it.
      const named = await sessionStored(this.deps.db, payments.name, sessionId).catch(() => true);
      if (!named) {
        await payments.expireCheckout({ providerCustomerId, sessionId }).catch(() => undefined);
      }
      throw error;
    }
    if ("refused" in stored && !stored.stored) {
      // A pass or a checkout appeared meanwhile, or the reach counted again fell below the
      // minimum, and no stored pass names this checkout, so its link was never texted and it
      // cannot be paid; it is expired at the provider as well, as far as that can be done. One a
      // stored pass names is that pass's, and is left alone.
      await payments.expireCheckout({ providerCustomerId, sessionId }).catch(() => undefined);
    }
    if ("refused" in stored && stored.refused === "reach_below_minimum") {
      return { ...stored, counts: recounted ?? reach.counts };
    }
    return stored;
  }

  /**
   * Asks the provider about one pass, outside any transaction, and applies the answer under the
   * rule of the latest ask. With `expireOpen`, a checkout still open is expired at the provider
   * first, and the provider's answer to that is the one applied. `asked` is false when the
   * provider could not be asked or did not answer: nothing changed, and the ask stays owed.
   */
  private async askAndApply(
    payments: PaymentsAdapter,
    pass: StoredPass,
    lookupSeq: number,
    conversationId: string,
    options: { expireOpen?: boolean; appliedBy: PassAppliedBy },
  ): Promise<{
    asked: boolean;
    applied?: boolean;
    status?: StoredPass["status"] | undefined;
    present?: PassPresent;
    text?: ActionRow | undefined;
    refund?: ActionRow | undefined;
    texts?: ActionRow[] | undefined;
    madeLive?: true | undefined;
  }> {
    const binding = await providerCustomerOf(this.deps.db, pass.customerId);
    // A pass's checkout is the bound customer's; ids of another provider mean nothing here.
    if (!binding || binding.provider !== pass.provider || binding.provider !== payments.name) {
      console.warn(
        `pass: a pass's checkout is not of the buyer's bound provider customer, so nothing changed (pass ${pass.id})`,
      );
      return { asked: false };
    }
    const ask = {
      providerCustomerId: binding.providerCustomerId,
      sessionId: pass.providerSessionId,
    };
    // The database's clock as this ask begins, before the provider is read: a refund's replay is
    // allowed only by a read begun after the wait (docs/pass.md, rule 12).
    const readBegunAt = await databaseNow(this.deps.db);
    let present: PassPresent;
    let refunds: ProviderRefundRecord[] | undefined;
    try {
      present = await payments.presentPass(ask);
      if (options.expireOpen && present.kind === "open") {
        present = await payments.expireCheckout(ask);
      }
      // The payment's refunds, read beside its state: a refund of ours is settled by Stripe's own
      // record of it (docs/pass.md, rule 12). Unreadable, nothing about a refund is decided.
      const paymentId =
        present.kind === "paid" ? (present.providerPaymentId ?? pass.providerPaymentId) : null;
      if (paymentId) {
        refunds = await payments
          .listRefunds({ providerPaymentId: paymentId })
          .catch(() => undefined);
      }
    } catch {
      // The error's words are not kept: they can quote an address or a key.
      console.warn(
        `pass: the provider could not say what became of a pass's checkout, so it is asked again later (pass ${pass.id})`,
      );
      return { asked: false };
    }
    const result = await applyPassAnswer(this.deps.db, this.deps.outbox, {
      passId: pass.id,
      customerId: pass.customerId,
      sessionId: pass.providerSessionId,
      provider: payments.name,
      providerCustomerId: binding.providerCustomerId,
      present,
      refunds,
      readBegunAt,
      refundMarginMinutes: this.deps.settings.PASS_REFUND_REPLAY_MARGIN_MINUTES,
      lookupSeq,
      conversationId,
      settings: this.deps.settings,
      again: minutesFrom(this.deps.clock.now(), OFFER_ASK_AGAIN_MINUTES),
      now: this.deps.clock.now(),
      pacing: this.deps.pacing,
      appliedBy: options.appliedBy,
    });
    return { asked: true, ...result, present };
  }

  private needPayments(): PaymentsAdapter {
    if (!this.deps.payments || !this.onSale) {
      throw new PaymentsError("the Buying Pass is not on sale");
    }
    return this.deps.payments;
  }
}
