import type { Trust } from "../db/schema.js";

/**
 * The model proposes and this file decides. Every rule here is plain code with a test.
 */

declare const granted: unique symbol;

/**
 * Proof that policy allowed an action. Only this file makes one, and the action record
 * will not store an action as "approved" without it. It guards against a code path that
 * forgets to ask policy. It is a type-level guard, not a defence against hostile code.
 */
export interface Grant {
  readonly [granted]: true;
  readonly reason: string;
}

function grant(reason: string): Grant {
  return { reason } as Grant;
}

/**
 * Which email to a dealer a grant was made for: a dealer's run's reply (allowDealerEmail), or one
 * of code's own emails, each with its own grant: the first email of a plan the buyer approved
 * (allowFirstDealerEmail), a follow-up (allowDealerFollowUp) or the closing note when a pass
 * ends (allowClosingNote). The names are DealerEmailPayload.codeKind's, and "reply" for none.
 */
export type DealerEmailGrantKind = "reply" | "first" | "follow_up" | "closing" | "buyer_yes";

/**
 * The grants those four functions made, and no other object, with the kind each was made for:
 * an email to a dealer is stored as approved only with one of these, checked at run time by the
 * action record (Outbox.record), so neither another kind's grant nor an object shaped like one
 * will do, and an email of one kind is never approved with another kind's grant.
 */
const DEALER_EMAIL_GRANTS = new WeakMap<Grant, DealerEmailGrantKind>();

/** Whether this grant was made for an email to a dealer, of any of the four kinds, and nothing else. */
export function isDealerEmailGrant(given: Grant): boolean {
  return DEALER_EMAIL_GRANTS.has(given);
}

/** Which email to a dealer this grant was made for, or undefined when it was made for none. */
export function dealerEmailGrantKind(given: Grant): DealerEmailGrantKind | undefined {
  return DEALER_EMAIL_GRANTS.get(given);
}

/**
 * The grants allowPassRefund made, and no other object: a refund is stored as approved only with
 * one of these, checked at run time by the action record (Outbox.record), as an email to a
 * dealer is.
 */
const PASS_REFUND_GRANTS = new WeakSet<Grant>();

/** Whether this grant was made by allowPassRefund, for a refund of a pass and nothing else. */
export function isPassRefundGrant(given: Grant): boolean {
  return PASS_REFUND_GRANTS.has(given);
}

/**
 * The grant for one refund of a Buying Pass's payment, in full (docs/pass.md, rule 12). Code
 * refunds in exactly two cases, decided from stored rows before this is asked: the buyer
 * cancelled before any dealer email went out, or a failure of ours kept outreach from starting.
 * It grants only when that case is recorded on a pass that has ended, the refund is still owed
 * (not gone through, stopped or the owner's), and no send of it is on its way. No model's word
 * is among the facts, and no amount: what is refunded is the amount fixed when it was decided.
 */
export function allowPassRefund(facts: {
  refundCase: "cancel_before_outreach" | "our_failure" | undefined;
  passEnded: boolean;
  refundOwed: boolean;
  refundInFlight: boolean;
}): Grant | undefined {
  if (!facts.refundCase || !facts.passEnded || !facts.refundOwed || facts.refundInFlight) {
    return undefined;
  }
  const made = grant(
    facts.refundCase === "cancel_before_outreach"
      ? "a full refund of a Buying Pass the buyer cancelled before any dealer was emailed"
      : "a full refund of a Buying Pass whose outreach a failure of ours prevented",
  );
  PASS_REFUND_GRANTS.add(made);
  return made;
}

export type Decision =
  | { decision: "allow"; reason: string; grant: Grant }
  | { decision: "needs_approval"; reason: string }
  | { decision: "deny"; reason: string };

/**
 * What a run may do depends on whose words started it.
 *  - customer: the buyer's own text. The run may act for the buyer.
 *  - third_party: a report from outside: someone else's words. The run may tell the buyer and
 *    take notes. It may not pay or act in any other way, whatever that content says.
 *  - system: a timer. Same limits as third_party.
 *  - alert: a check of car listings. The run may send the buyer one alert or nothing, and is
 *    offered only the tools that list "alert" in their trust (docs/alerts.md).
 *  - dealer: a dealer's email. Offered only the tools that list "dealer", and none does yet. It
 *    may not start an outside action here: the Buying Pass decides what it may do.
 */
export function mayStartOutsideActions(trust: Trust): boolean {
  return trust === "customer";
}

/** A text to the customer themselves is always allowed. Tools cap how many a run may send. */
export function allowMessageToCustomer(reason = "a message to the customer themselves"): Grant {
  return grant(reason);
}

/**
 * The grant for sharing the line's contact card into the buyer's chat, after their text has been
 * answered. Only a run started by the buyer's own message may do it: a run started by a report
 * from outside or a timer gets no grant, so it can share nothing.
 */
export function allowContactCard(trust: Trust): Grant | undefined {
  return trust === "customer"
    ? grant(
        "the line's contact card, shared once into the buyer's own chat after their text was answered",
      )
    : undefined;
}

/**
 * The grant for one alert: a text the buyer did not ask for, carrying cars a check found
 * (docs/alerts.md). Only a run started by a check of car listings gets one. Every other kind
 * of run gets none, so no tool of a buyer's run, a report or a timer can record an alert. The
 * limits on an unasked text are code's, checked when the alert is recorded.
 */
export function allowAlert(trust: Trust): Grant | undefined {
  return trust === "alert"
    ? grant("an alert about the cars a scheduled check found, inside the limits on unasked texts")
    : undefined;
}

/**
 * The text with a sign-in link, asked for on the website by someone who typed the buyer's number,
 * or in the chat by the buyer's own text (the plan words and manage_plan, docs/billing.md,
 * rule 11). It goes only to the buyer's own number, and the website's code limits how many go
 * out, whichever way asked. The reason stored with the action says which.
 */
export function allowSignInLink(from: "website" | "chat" = "website"): Grant {
  return grant(
    from === "chat"
      ? "a sign-in link to the account page that the buyer's own text asked for, sent to their own number"
      : "a sign-in link the buyer asked for on the website, sent to their own number",
  );
}

/**
 * The grant for one email to a dealer or a shipper (docs/dealers.md), the only way such an action
 * is stored as approved. It takes what code has already found to be true and grants only when
 * all of it is: the dealer channel is on, the thread is the buyer's own and open, and the Buying
 * Pass allows Ambaron to contact dealers for the buyer now. Nothing a model wrote is among them.
 * It is the grant of a dealer's run's reply, which needs no tap of the buyer's (Cameron's decision
 * of 2026-11-29: after the first email, plain answers go without asking). The first email needs
 * the buyer's one tap on the plan and is recorded only with allowFirstDealerEmail; a follow-up and
 * the closing note have grants of their own too.
 *
 * The dealer list's two facts (docs/dealers.md, "A dealer's no"): neither the thread's dealer nor
 * its address asked not to be contacted (isSuppressed in src/dealers/reach.ts), and the thread is
 * under DEALER_EMAILS_PER_THREAD_PER_DAY in the last 24 hours.
 */
export function allowDealerEmail(facts: {
  channelOn: boolean;
  ownThread: boolean;
  threadOpen: boolean;
  outreachAllowed: boolean;
  notSuppressed: boolean;
  underDailyCap: boolean;
}): Grant | undefined {
  if (
    !(
      facts.channelOn &&
      facts.ownThread &&
      facts.threadOpen &&
      facts.outreachAllowed &&
      facts.notSuppressed &&
      facts.underDailyCap
    )
  ) {
    return undefined;
  }
  const made = grant(
    "an email in the buyer's own open thread, while the Buying Pass allows dealer outreach",
  );
  DEALER_EMAIL_GRANTS.set(made, "reply");
  return made;
}

/** The six facts every email to a dealer in an open thread of a live pass rests on. */
type OpenThreadFacts = Parameters<typeof allowDealerEmail>[0];

const allOpenThreadFacts = (facts: OpenThreadFacts) =>
  facts.channelOn &&
  facts.ownThread &&
  facts.threadOpen &&
  facts.outreachAllowed &&
  facts.notSuppressed &&
  facts.underDailyCap;

/**
 * The grant for the first email to one dealer of a plan (docs/pass.md, "Asking dealers"), the one
 * email Cameron decided needs the buyer's tap first. The buyer's tap released one outreach.start
 * action of this pass that shows the exact email and the dealers it goes to; code records each
 * first email later, inside dealers' send hours, with this grant, granted only when every fact
 * holds: allowDealerEmail's six, and `released` (an outreach.start action of this pass was
 * released by the buyer's tap), `namedByApproval` (that action's payload names this dealer and
 * this car, and the subject and text are its own, word for word), `inSendHours`
 * (inDealerSendHours, on Florida's clock) and `notLocked` (no accepted quote locks the pass, by
 * passLocked). Nothing a model wrote is among them.
 */
export function allowFirstDealerEmail(
  facts: OpenThreadFacts & {
    released: boolean;
    namedByApproval: boolean;
    inSendHours: boolean;
    notLocked: boolean;
  },
): Grant | undefined {
  if (
    !(
      allOpenThreadFacts(facts) &&
      facts.released &&
      facts.namedByApproval &&
      facts.inSendHours &&
      facts.notLocked
    )
  ) {
    return undefined;
  }
  const made = grant(
    "the first email to a dealer the buyer approved by their tap, word for word, in dealers' hours",
  );
  DEALER_EMAIL_GRANTS.set(made, "first");
  return made;
}

/**
 * The grant for one follow-up to a dealer who has not answered (docs/pass.md, "Asking dealers"):
 * code's fixed words, which go without asking once the buyer approved the first email (Cameron's
 * decision of 2026-11-29). Granted only when every fact holds: allowDealerEmail's six, and
 * `released` (the plan the first email went under was released by the buyer's tap),
 * `firstEmailSent` (the thread's first email is recorded as sent), `noReplyYet` (no email came
 * into the thread from the dealership's own sender, and the thread has no reply), `followUpsLeft`
 * (fewer than DEALER_FOLLOW_UPS_MAX are recorded), `gapPassed` (DEALER_FOLLOW_UP_AFTER_BUSINESS_DAYS
 * since the last email code sent), `inSendHours` and `notLocked` (no accepted quote locks the
 * pass).
 */
export function allowDealerFollowUp(
  facts: OpenThreadFacts & {
    released: boolean;
    firstEmailSent: boolean;
    noReplyYet: boolean;
    followUpsLeft: boolean;
    gapPassed: boolean;
    inSendHours: boolean;
    notLocked: boolean;
  },
): Grant | undefined {
  if (
    !(
      allOpenThreadFacts(facts) &&
      facts.released &&
      facts.firstEmailSent &&
      facts.noReplyYet &&
      facts.followUpsLeft &&
      facts.gapPassed &&
      facts.inSendHours &&
      facts.notLocked
    )
  ) {
    return undefined;
  }
  const made = grant(
    "a follow-up in code's words to a dealer who has not answered the email the buyer approved",
  );
  DEALER_EMAIL_GRANTS.set(made, "follow_up");
  return made;
}

/**
 * The grant for the one closing note to a dealer still in conversation when a pass ends
 * (docs/pass.md, "Asking dealers"; Cameron's decision of 2026-11-29). It is recorded in the
 * transaction that ends the pass, once every thread is closed, so it asks for no live pass and no
 * open thread. Granted only when every fact holds: `channelOn`; `ownThread` (the thread is the
 * buyer's and a dealer's); `passEndedJustNow` (the pass is ended in this same transaction);
 * `closedByThePassEnd` (the thread was closed by that end and by nothing else); `inConversation`
 * (the dealer answered and its thread's reply is still a conversation: not none, no reply, a no or
 * a sold car); and `notSuppressed` (neither the dealer nor its address asked not to be contacted).
 */
export function allowClosingNote(facts: {
  channelOn: boolean;
  ownThread: boolean;
  passEndedJustNow: boolean;
  closedByThePassEnd: boolean;
  inConversation: boolean;
  notSuppressed: boolean;
}): Grant | undefined {
  if (
    !(
      facts.channelOn &&
      facts.ownThread &&
      facts.passEndedJustNow &&
      facts.closedByThePassEnd &&
      facts.inConversation &&
      facts.notSuppressed
    )
  ) {
    return undefined;
  }
  const made = grant("one closing note to a dealer still in conversation when the pass ended");
  DEALER_EMAIL_GRANTS.set(made, "closing");
  return made;
}

/**
 * Which grant an email to a dealer needs, from its payload: one that waits for the buyer's YES
 * (askKind) needs allowBuyerApprovedEmail's; each of code's own its kind's; a run's reply a reply's.
 */
export function dealerEmailGrantKindFor(payload: {
  askKind?: string | undefined;
  codeKind?: "first" | "follow_up" | "closing" | undefined;
}): DealerEmailGrantKind {
  return payload.askKind !== undefined ? "buyer_yes" : (payload.codeKind ?? "reply");
}

/**
 * The grant for an email to a dealer that waited for the buyer's YES (docs/dealers.md,
 * "Negotiation"): a counter, an answer, an acceptance or a drafted reply, shown to the buyer word
 * for word in one fixed question. Granted only when every fact holds: allowDealerEmail's six, and
 * `answeredYes` (the buyer's whole-message YES directly followed that question, inside
 * PASS_REPLY_APPROVAL_HOURS, and its ask is recorded yes) and `stillAsShown` (replyMayStillGo: no
 * email from the dealer since, and every quote it names still its thread's current one). The
 * database approves such an email only for the owner, and only with its ask answered yes.
 */
export function allowBuyerApprovedEmail(
  facts: OpenThreadFacts & { answeredYes: boolean; stillAsShown: boolean },
): Grant | undefined {
  if (!(allOpenThreadFacts(facts) && facts.answeredYes && facts.stillAsShown)) {
    return undefined;
  }
  const made = grant(
    "an email to a dealer the buyer approved by replying YES to it, word for word, as it still stands",
  );
  DEALER_EMAIL_GRANTS.set(made, "buyer_yes");
  return made;
}

/**
 * A dealer's run's reply to its dealer (docs/dealers.md, "A dealer's run"): allowed or denied,
 * never sent for the buyer's tap in this build. The run chooses one of code's fixed replies and
 * code writes every word of it (src/dealers/reply-wording.ts). Denied when code found the chosen
 * reply does not fit the email it answers (replyFits: its stored class, what the buyer was told,
 * a quote that passes), whose reason reaches here and nothing a model wrote; otherwise as any
 * email to a dealer, by allowDealerEmail's facts, whose grant it carries.
 */
export function decideDealerReply(input: {
  unfit: string | undefined;
  facts: Parameters<typeof allowDealerEmail>[0];
}): Exclude<Decision, { decision: "needs_approval" }> {
  if (input.unfit !== undefined) {
    return {
      decision: "deny",
      reason: "the chosen reply does not fit the email it answers",
    };
  }
  const made = allowDealerEmail(input.facts);
  return made
    ? { decision: "allow", reason: made.reason, grant: made }
    : { decision: "deny", reason: "the thread, the pass or the dealer's no does not allow it now" };
}

/**
 * What already happened with the same kind of action to the same payee.
 *  - in_flight: one is approved or being sent right now.
 *  - unknown_this_event: one could not be confirmed while handling this same event.
 *  - unknown_recently: one could not be confirmed a short while ago, in an earlier event.
 */
export type Earlier = "none" | "in_flight" | "unknown_this_event" | "unknown_recently";

/**
 * A payee as it is compared, kept apart from the cleaning that makes a name fit to show.
 * Compatibility forms folded together, lower case, and anything that is not a letter or a
 * digit treated as a space, so "Northside Auto." and "northside  auto" are one payee while
 * "A.B.C. Auto" and "X.Y.Z. Auto" stay two.
 */
export function payeeKey(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Did the buyer name this payee themselves? Code looks for it, as whole words, in the stored
 * text of their own recent messages. The model's word for it is not enough: a model that has
 * read a hostile report could otherwise invent their request. This shows the buyer wrote the
 * name. It cannot show who that name belongs to.
 */
export function namedByBuyer(input: {
  trust: Trust;
  buyerWords: string[];
  payee: string;
}): boolean {
  if (!mayStartOutsideActions(input.trust)) {
    return false;
  }
  const name = payeeKey(input.payee);
  return (
    name.length >= 3 &&
    input.buyerWords.some((words) => ` ${payeeKey(words)} `.includes(` ${name} `))
  );
}

/** What policy can say about a payment: it never allows one outright. */
export type PaymentDecision = Exclude<Decision, { decision: "allow" }>;

/**
 * A payment for the buyer. Only a run the buyer's own message started may propose one, only to
 * a payee the buyer named in their own words, and it always waits for their tap on an approval
 * page: there is no standing permission.
 */
export function decidePayment(input: {
  trust: Trust;
  namedByBuyer: boolean;
  earlierPayment: Earlier;
}): PaymentDecision {
  if (!mayStartOutsideActions(input.trust)) {
    return { decision: "deny", reason: "only the buyer's own message can start a payment" };
  }
  if (!input.namedByBuyer) {
    return {
      decision: "deny",
      reason: "the buyer has not named this payee in their own messages. Ask them who to pay",
    };
  }
  if (input.earlierPayment === "in_flight") {
    return { decision: "deny", reason: "a payment to this payee is already being sent" };
  }
  if (input.earlierPayment === "unknown_this_event") {
    return {
      decision: "deny",
      reason:
        "an earlier payment to this payee could not be confirmed. It is not tried again. The buyer has been told",
    };
  }
  if (input.earlierPayment === "unknown_recently") {
    return {
      decision: "needs_approval",
      reason:
        "an earlier payment to this payee could not be confirmed, so paying again needs the buyer's approval",
    };
  }
  return {
    decision: "needs_approval",
    reason: "anything that costs money needs the buyer's approval",
  };
}

// --- Step 4: the one-off repair job's refund (docs/repair-job.md, "The guarantee"). ---

const REPAIR_JOB_REFUND_GRANTS = new WeakSet<Grant>();

/** Whether this grant was made by allowRepairJobRefund, for a job's refund and nothing else. */
export function isRepairJobRefundGrant(given: Grant): boolean {
  return REPAIR_JOB_REFUND_GRANTS.has(given);
}

/**
 * The grant for one refund of a repair job's payment, in full. Code refunds in exactly three
 * cases, decided from stored rows before this is asked: no shop quoted below the estimate within
 * the job's days, the customer cancelled before approving the calls, or no shop could be found.
 * It grants only when the job has ended for one of them, its refund is still owed, and no send of
 * it is on its way. No model's word and no amount is among the facts.
 */
export function allowRepairJobRefund(facts: {
  endReason: "no_saving" | "cancelled" | "not_started" | undefined;
  refundOwed: boolean;
  refundInFlight: boolean;
}): Grant | undefined {
  if (!facts.endReason || !facts.refundOwed || facts.refundInFlight) {
    return undefined;
  }
  const made = grant(
    facts.endReason === "no_saving"
      ? "a full refund of a repair job that found no lower quote, as its guarantee says"
      : facts.endReason === "cancelled"
        ? "a full refund of a repair job the customer cancelled before any shop was called"
        : "a full refund of a repair job for which no shop could be found",
  );
  REPAIR_JOB_REFUND_GRANTS.add(made);
  return made;
}

/**
 * Which text to a dealer a grant was made for (docs/reaching.md): code's answer to a dealer's own
 * text or its HELP (allowDealerTextAnswer), or a first text the buyer approved by their YES
 * (allowBuyerApprovedText). A text to a dealer is stored as approved only with one of these, checked
 * at run time by the action record, and one that waits for the YES only with the YES's.
 */
const DEALER_TEXT_GRANTS = new WeakMap<Grant, "answer" | "buyer_yes">();

/** Whether this grant was made for a text to a dealer, and nothing else. */
export function isDealerTextGrant(given: Grant): boolean {
  return DEALER_TEXT_GRANTS.has(given);
}

/** Which text to a dealer this grant was made for, or undefined when it was made for none. */
export function dealerTextGrantKind(given: Grant): "answer" | "buyer_yes" | undefined {
  return DEALER_TEXT_GRANTS.get(given);
}

/** What has to hold before any text goes to a dealer: read from stored rows, under the buyer's lock. */
export interface DealerTextFacts {
  /** DEALER_TEXT is not off and a provider is connected. */
  channelOn: boolean;
  /** The thread is the buyer's own dealer thread of a Buying Pass. */
  ownThread: boolean;
  threadOpen: boolean;
  /** The Buying Pass allows outreach now (DealerOutreach.mayContact). */
  outreachAllowed: boolean;
  /** Neither the dealer nor its number said no. */
  notSuppressed: boolean;
  /** The thread has a live line, on one of our numbers, to the dealer's own published number. */
  lineLive: boolean;
  /** Under DEALER_TEXTS_PER_THREAD_PER_DAY. */
  underDailyCap: boolean;
}

function allDealerTextFacts(facts: DealerTextFacts): boolean {
  return (
    facts.channelOn &&
    facts.ownThread &&
    facts.threadOpen &&
    facts.outreachAllowed &&
    facts.notSuppressed &&
    facts.lineLive &&
    facts.underDailyCap
  );
}

/**
 * Code's fixed answer to a dealer's text, or to its HELP, in the thread the dealer texted on: no
 * model's word is in it. Granted only when every fact holds and `dealerTexted` (the answer is to an
 * inbound text of this thread's line, stored before it).
 */
export function allowDealerTextAnswer(
  facts: DealerTextFacts & { dealerTexted: boolean },
): Grant | undefined {
  if (!(allDealerTextFacts(facts) && facts.dealerTexted)) {
    return undefined;
  }
  const made = grant("code's fixed answer to a dealer's own text, in its own thread");
  DEALER_TEXT_GRANTS.set(made, "answer");
  return made;
}

/**
 * The first text to a dealer, shown to the buyer word for word with the number it goes to, and
 * approved by their whole-message YES directly after that question, inside REACH_APPROVAL_HOURS.
 * Granted only when every fact holds, `answeredYes`, and `notLocked` (no accepted quote locks the
 * pass: a first text is new contact, as a first email is).
 */
export function allowBuyerApprovedText(
  facts: DealerTextFacts & { answeredYes: boolean; notLocked: boolean },
): Grant | undefined {
  if (!(allDealerTextFacts(facts) && facts.answeredYes && facts.notLocked)) {
    return undefined;
  }
  const made = grant(
    "a first text to a dealer the buyer approved by replying YES to it, word for word",
  );
  DEALER_TEXT_GRANTS.set(made, "buyer_yes");
  return made;
}
