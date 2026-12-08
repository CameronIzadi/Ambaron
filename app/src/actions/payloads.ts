import { z } from "zod";
import type { DealerAskMove } from "../dealers/negotiation-wording.js";
import { DEALER_REPLY_KINDS } from "../dealers/reply-wording.js";
// Step 4: owner alerts.
import { VEHICLE_MAIL_KINDS, VehicleMailFacts } from "../owner-alerts/payload.js";

/** A text to the customer. The body may hold {{secret:name}} placeholders, filled at send time. */
export const MessagePayload = z.object({
  conversationId: z.uuid(),
  body: z.string().min(1),
  /** Sealed values for the placeholders. Opened by code only when the message is sent. */
  sealed: z.record(z.string(), z.string()).optional(),
  /** True for "I could not confirm that went through" notices, which never raise another notice. */
  notice: z.boolean().optional(),
  /**
   * True for a text the buyer did not ask for: a timer's or an alert's. Its limits are checked
   * when it is recorded and again at the moment it is claimed for sending, whoever sends it,
   * and the day's cap counts the texts that carry this mark (docs/alerts.md, rule 6;
   * docs/timers.md). A text that answers something the buyer did never carries it.
   */
  unasked: z.boolean().optional(),
  /**
   * Set on a text about a pass the buyer did not ask for (docs/pass.md, rule 14): a money notice,
   * the text that a pass is live, or a text about its end. Its row in pass_notices, which only the
   * owner writes, is what the catch-up reads; this is what the outbox's claim checks: the text
   * must still be true of the pass, is kept for a buyer who said STOP, waits through their quiet
   * hours and is never dropped for its wait.
   */
  passNotice: z
    .object({
      passId: z.uuid(),
      kind: z.enum([
        "refund_gone_through",
        "disputed",
        "refunded_elsewhere",
        "our_failure",
        "pass_live",
        "pass_ending",
        "pass_ended",
      ]),
      /**
       * For the live text alone: what applied the payment that made the pass live. "delivery" (the
       * provider's verified delivery) and "ask" (the buyer's own ask for the pass) answer what the
       * buyer just did, so the text goes at once, at any hour; "reconcile" (housekeeping found the
       * payment, a delivery having been lost) waits for the end of the buyer's quiet hours, as the
       * notices about money do (holdPassNotice, docs/pass.md, rule 14). Left out, it waits.
       */
      appliedBy: z.enum(["delivery", "ask", "reconcile"]).optional(),
    })
    .optional(),
  /**
   * The pass a timer's text is about, which kind of timer wrote it, and the last moment it may
   * still go (docs/pass.md, rule 9). The outbox checks them again when it claims the text: a
   * notice for a pass that is no longer live, or a text past its moment, is not sent.
   */
  passTimer: z
    .object({
      passId: z.uuid(),
      kind: z.enum(["pass_ending", "pass_ended"]),
      until: z.iso.datetime(),
    })
    .optional(),
  /**
   * True for a text of news from a dealer's run (docs/dealers.md, "A dealer's run"). It is
   * `unasked` too, so the outbox holds it for STOP and quiet hours like any unasked text; this
   * mark counts it against PASS_NEWS_PER_DAY and keeps it out of the alerts' cap.
   */
  passNews: z.boolean().optional(),
  /**
   * True only on the fixed confirmation the opt-out gate records when a buyer's opt-out word
   * turns unasked texts off (setUnaskedTexts in src/alerts/store.ts), and set nowhere else: not on
   * the same confirmation recorded by turn_off_texts, whose message made no block. The
   * texting provider may refuse every send to a number that has just sent such a word, so the
   * outbox hands the adapter `confirmsOptOut` for this text and no other, and the adapter asks
   * the provider to let this one request through (docs/alerts.md, rule 11).
   */
  confirmsOptOut: z.boolean().optional(),
  /**
   * Set for a text that only a plan with this feature may receive: a side-by-side comparison
   * (docs/listings.md, "The side-by-side comparison"), or an unasked text that only a customer
   * who may be texted may receive ("texting": an alert about a saved vehicle,
   * docs/owner-alerts.md, since texting is for members and a plan can end between recording and
   * sending). The outbox reads the buyer's plan again in the step that resolves the text, before
   * the provider is reached, and a text whose feature the plan no longer has is a definite
   * failure, never sent.
   */
  needs: z.enum(["comparisons", "texting"]).optional(),
  /**
   * Set on the one text start_buying_pass records for an event: what code decided about the
   * buyer's ask for the Buying Pass (docs/pass.md, "One decision an event"). A second call or a
   * retry of the event finds this text by its key and reports this decision, in its own words.
   */
  passDecision: z.enum(["offer", "too_few_dealers", "not_in_state", "not_on_sale"]).optional(),
  /**
   * Set when this text carries an approval link. The link's clock starts when the text is
   * really sent, and the text is not sent at all once its request has stopped waiting. If
   * the text clearly fails to send, its link is ended, and the request stops waiting
   * unless the buyer holds another live link for it.
   */
  approval: z
    .object({ id: z.uuid(), actionId: z.uuid(), ttlMinutes: z.number().int().positive() })
    .optional(),
  /**
   * True on a plan's approval text that code sent by itself, after a payment or from housekeeping's
   * plans owed, and not on the one the buyer's own ask sends (docs/pass.md, "The plan and the one
   * approval"). The outbox's claim ends it unsent when the buyer has said STOP or pacing holds them
   * (APPROVAL_TEXT_HELD), and its link with it; the buyer's own ask brings a fresh one. It is not
   * held for quiet hours: it answers a payment the buyer just made.
   */
  byItself: z.literal(true).optional(),
  /**
   * The cars this text carries, each named by its stored row in the buyer's search
   * (docs/listings.md, rule 3). The only way a picture goes on a text: never an address, a
   * price or a mileage. Code resolves each row
   * when the text is sent: for each car in this order its photo, when rule 10 gave it one,
   * then its card, and after the cars the text's own words (before them, with `wordsFirst`).
   * A car marked `gone` gets the
   * one-line card of a car no longer listed and no photo, and it is marked gone once this text
   * is recorded as sent. A car marked `drop` is a price drop (docs/alerts.md): its card has one
   * more line under the price, how far the stored price is below the price it was last shown
   * at, when it still is. A text whose cars cannot all be resolved is not sent. The cars count
   * as shown, at the prices on their cards, only once this text is recorded as sent.
   */
  cars: z
    .object({
      items: z
        .array(
          z.object({
            listing: z.uuid(),
            gone: z.boolean().optional(),
            drop: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(10)
        .refine((items) => new Set(items.map((item) => item.listing)).size === items.length, {
          message: "a car is named once in a text",
        }),
      /** Numbered cards, carrying on from the buyer's last list of the last two days. */
      numbered: z.boolean().optional(),
      /** Each card's page address on a line of its own. */
      addresses: z.boolean().optional(),
      /**
       * The text's words go before its cards, in the parts sent, the body sent and the body
       * stored alike. Set only on a search's read-back, which says what the search is before
       * it shows what it found (docs/searches.md, "The tools"); every other text with cars
       * has its cards first.
       */
      wordsFirst: z.boolean().optional(),
    })
    .optional(),
  /**
   * Set when this text reads a saved search back to the buyer (docs/searches.md, rule 2). The
   * step that records it as sent makes that search active, and the one it replaces
   * `replaced`. A text that fails or cannot be confirmed leaves the search pending.
   */
  readBack: z.object({ search: z.uuid(), replaces: z.uuid().optional() }).optional(),
  /**
   * Step 4: the repair shops a search of the customer's found (docs/shops.md, "The cards"), named
   * by the search alone. At send time the outbox reads the search's shops in the customer's own
   * scope, draws each one's card and sends it as a picture with its link under it, the body's
   * words first and the one closing question last. Never set with `cars`.
   */
  shopCards: z.object({ searchId: z.uuid() }).optional(),
});
export type MessagePayload = z.infer<typeof MessagePayload>;

/**
 * The text that carries a sign-in link to the website. Its words are fixed and written by
 * code, with a placeholder where the link goes. The link is sealed, and is opened only at
 * the moment the text is sent.
 */
export const SignInPayload = z.object({
  conversationId: z.uuid(),
  body: z.string().min(1),
  sealed: z.record(z.string(), z.string()),
  /**
   * The last moment this text may still go out. A link's ten minutes run from when it was
   * asked for, so a text that is late would carry a link that is nearly dead.
   */
  sendBy: z.iso.datetime(),
});
export type SignInPayload = z.infer<typeof SignInPayload>;

/**
 * Sharing the line's contact card into the buyer's chat. It says nothing: the card is the line's
 * own name and picture, set up outside this code. The chat is named by the provider's id.
 */
export const ContactCardPayload = z.object({
  conversationId: z.uuid(),
  chatId: z.uuid(),
});
export type ContactCardPayload = z.infer<typeof ContactCardPayload>;

/**
 * A payment the buyer must approve on a page before any money moves. The payee is a name and
 * nothing more: no id, no account and no number. It is cleaned before it is stored.
 */
export const PaymentPayload = z.object({
  amountCents: z.number().int().positive(),
  payee: z.string().min(1).max(80),
  reason: z.string().min(1).max(200),
  /** Set by code when an earlier payment to this payee could not be confirmed. */
  repeatAfterUnknown: z.boolean().optional(),
});
export type PaymentPayload = z.infer<typeof PaymentPayload>;

/**
 * A refund of a Buying Pass's payment, in full (docs/pass.md, rule 12). The pass and which of
 * the two cases code refunds, and nothing else: no amount and no payment id. When the outbox
 * sends it, code reads the pass's stored payment and refunds that payment in full.
 */
// --- Step 4: the one-off repair job (docs/repair-job.md). ---

/** What a repair job's emails tell of: each is one change of the job, emailed once. */
export const REPAIR_JOB_MAIL_EVENTS = [
  "paid",
  "saving_found",
  "no_saving",
  "cancelled",
  "not_started",
  "refunded_at_provider",
] as const;
export type RepairJobMailEvent = (typeof REPAIR_JOB_MAIL_EVENTS)[number];

/** A repair job's refund names its job and nothing else; the refunder reads the rest. */
export const RepairJobRefundPayload = z.strictObject({ jobId: z.uuid() });
export type RepairJobRefundPayload = z.infer<typeof RepairJobRefundPayload>;

export const RefundPayload = z.strictObject({
  passId: z.uuid(),
  case: z.enum(["cancel_before_outreach", "our_failure"]),
});
export type RefundPayload = z.infer<typeof RefundPayload>;

/**
 * The four kinds of email to a dealer that wait for the buyer's YES (docs/dealers.md,
 * "Negotiation"): a counter the buyer chose, an answer to a dealer's question, an acceptance of a
 * quote, and a reply drafted in a model's words. The same words as dealer_reply_asks.kind.
 */
export const DEALER_ASK_KINDS = ["counter", "answer", "accept", "draft"] as const;

/**
 * The buyer's moves a counter may be (DEALER_ASK_MOVES in src/dealers/negotiation-wording.ts, which
 * this module does not import at run time: test/dealers-negotiation.test.ts holds the two equal).
 */
export const DEALER_ASK_MOVE_NAMES = [
  "beat_best_quote",
  "remove_add_ons",
  "lower_dealer_fee",
  "best_price",
] as const satisfies readonly DealerAskMove[];

/**
 * An email to a dealer or a shipper, in one of the buyer's threads (docs/dealers.md). No address
 * is here, and none may be: the object is strict, so an extra field is refused. When the outbox
 * sends it, code reads the thread's row and writes the From and To addresses and the threading
 * headers itself, from the thread and its stored emails.
 */
export const DealerEmailPayload = z
  .strictObject({
    threadId: z.uuid(),
    /** One line. */
    subject: z.string().min(1).max(200),
    /** Plain text. */
    text: z.string().min(1).max(20_000),
    /** The stored email of the same thread this one answers, when it answers one. */
    answers: z.uuid().optional(),
    /**
     * For a dealer's run's reply: which of code's fixed replies it is (src/dealers/reply-wording.ts),
     * so the buyer's news says "I've asked them again" only after that reply was sent.
     */
    replyKind: z.enum(DEALER_REPLY_KINDS).optional(),
    /**
     * For an email code starts and writes in its own fixed words (src/dealers/outreach-wording.ts):
     * the first email of a plan the buyer approved, a follow-up, or the closing note when the pass
     * ends. Each is recorded only with its own grant (src/agent/policy.ts). A dealer's run's reply
     * never carries one: recordDealerEmail has no way to set it.
     */
    codeKind: z.enum(["first", "follow_up", "closing"]).optional(),
    /**
     * Set by code when this reply carries the one question whether future requests may come to
     * this address (FUTURE_REQUESTS_PARAGRAPH). Code decides it where the reply is recorded; once
     * the email is sent, the question is marked asked for its dealer.
     */
    asksFuture: z.literal(true).optional(),
    /** For a first email: the row of the buyer's approved plan it was recorded for. */
    planDealerId: z.uuid().optional(),
    /**
     * For an email that waits for the buyer's whole-message YES (docs/dealers.md, "Negotiation"):
     * what it is. Recorded by the owner alone, waiting, beside its ask (src/dealers/reply-asks.ts),
     * and approved only with the grant made from that ask answered yes. Never with a replyKind, a
     * codeKind or a plan's row.
     */
    askKind: z.enum(DEALER_ASK_KINDS).optional(),
    /**
     * For a counter (askKind "counter"): which of the buyer's moves it is, so the offer line after
     * a quote never offers again a move the buyer already said YES to with that dealer.
     */
    askMove: z.enum(DEALER_ASK_MOVE_NAMES).optional(),
  })
  .refine(
    (payload) =>
      payload.askKind === undefined ||
      (payload.replyKind === undefined &&
        payload.codeKind === undefined &&
        payload.planDealerId === undefined &&
        payload.asksFuture === undefined),
    { message: "an email that waits for the buyer's YES is no fixed reply and none of code's own" },
  )
  .refine((payload) => payload.askMove === undefined || payload.askKind === "counter", {
    message: "only a counter names a move",
  });
export type DealerEmailPayload = z.infer<typeof DealerEmailPayload>;

/** The kinds of email to a dealer that wait for the buyer's YES (DealerEmailPayload.askKind). */
export type DealerAskKind = NonNullable<DealerEmailPayload["askKind"]>;

/** Code's kinds of email to a dealer, each with a grant of its own (DealerEmailPayload.codeKind). */
export type DealerEmailCodeKind = NonNullable<DealerEmailPayload["codeKind"]>;

/**
 * The most dealers one plan may name. PASS_DEALERS_MAX is the setting, at most 50; the code that
 * makes a plan holds it to the setting, and this to the setting's own bound.
 */
export const OUTREACH_PLAN_DEALERS_MAX = 50;

/**
 * The plan of first emails the buyer approves by one tap (docs/pass.md, "Asking dealers"): the
 * pass, the plan, and for each dealer its row of the plan, the dealer on Ambaron's list, the car,
 * its wave and the first email exactly as it will be sent. Nothing is sent when this action is
 * sent: the outbox releases the plan, and each first email is recorded later, inside dealers'
 * hours, with its own grant, copying its subject and text from here. The approval's digest
 * covers the whole payload, so a changed plan is a different action and an old link cannot
 * release it. Strict, like every payload that leaves for a dealer.
 */
export const OutreachStartPayload = z.strictObject({
  passId: z.uuid(),
  planId: z.uuid(),
  dealers: z
    .array(
      z.strictObject({
        planDealerId: z.uuid(),
        dealerId: z.uuid(),
        listingId: z.uuid(),
        wave: z.union([z.literal(1), z.literal(2)]),
        /** One line, as DealerEmailPayload's. */
        subject: z.string().min(1).max(200),
        /** Plain text, as DealerEmailPayload's. */
        text: z.string().min(1).max(20_000),
      }),
    )
    .min(1)
    .max(OUTREACH_PLAN_DEALERS_MAX),
});
export type OutreachStartPayload = z.infer<typeof OutreachStartPayload>;

/** The most cars one email to a customer shows (docs/alerts.md, "Alerts by email"). */
export const MAIL_CARS_MAX = 5;

/**
 * An email to a customer's own proved address (docs/alerts.md, "Alerts by email"): a search's
 * alert, a new search's first cars, the note that the idle pause paused a search, or the reminder
 * of a free quarter of the owner plan. Recorded once, before it is sent, like a text. The address
 * is never in it: the outbox reads the customer's proved address when it sends. The cars are named
 * by their stored rows, and the email's cards, links and footer are written from them at send
 * time; nothing of a link is stored.
 */
export const MailPayload = z.strictObject({
  // Step 4: owner alerts: the kinds about a saved vehicle (docs/owner-alerts.md).
  kind: z.enum([
    "alert",
    "first",
    "paused",
    "credit_reminder",
    ...VEHICLE_MAIL_KINDS,
    "repair_job",
  ]),
  /** The search the email is about; none for the credit reminder. */
  searchId: z.uuid().optional(),
  /**
   * The email's lead-in: the alert run's own words, held by the alert rules' guard, or code's fixed
   * words for the other kinds. Plain text; the outbox escapes it into the HTML part.
   */
  lead: z.string().min(1).max(600),
  /** The cars shown, in this order, each by its stored row in the customer's search. */
  cars: z
    .array(z.uuid())
    .min(1)
    .max(MAIL_CARS_MAX)
    .refine((items) => new Set(items).size === items.length, {
      message: "a car is named once in an email",
    })
    .optional(),
  /**
   * True for an email the customer did not ask for at that moment: an alert, the paused note and
   * the reminder. The day's cap on unasked messages counts it beside unasked texts.
   */
  unasked: z.boolean().optional(),
  /** For the reminder: the credit it is about and the day the credit lapses. */
  credit: z.strictObject({ id: z.uuid(), lapsesAt: z.iso.datetime() }).optional(),
  // Step 4: owner alerts.
  /** For an email about a saved vehicle: the vehicle and code's lines (src/owner-alerts/payload.ts). */
  vehicle: VehicleMailFacts.optional(),
  /** Step 4: for a repair job's email, the job it is about and what changed (docs/repair-job.md). */
  repairJob: z.strictObject({ id: z.uuid(), event: z.enum(REPAIR_JOB_MAIL_EVENTS) }).optional(),
});
export type MailPayload = z.infer<typeof MailPayload>;
