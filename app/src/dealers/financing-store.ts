// Storing the loan offers a buyer has, and reading them back for the financing comparison
// (docs/pass.md, "The financing comparison"). The one write is here, as the owner role, because
// what a stored offer holds must be code's and never a run's: the run role has no INSERT on
// financing_offers (the financing offers' rights migration), and the store is given the figures
// code read from the tool's text and nothing it found. Under the buyer's lock and the run's claim,
// it finds every figure in the words they were taken from, as whole tokens read by the same strict
// readers (src/dealers/financing-terms.ts): the buyer's own stored message, or the dealership's own
// email in the run's thread. A buyer's offer not found in the buyer's words is refused, so a model
// cannot invent an offer the buyer did not state.
//
// No credit application, no credit pull and no lender is reached from here or from anything that
// calls it. There is nowhere to put a credit score, an income or anything a credit application
// asks.

import { and, asc, desc, eq } from "drizzle-orm";
import { payeeKey } from "../agent/policy.js";
import type { PlanSettings } from "../billing/entitlements.js";
import { cleanLabel } from "../core/clean.js";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import {
  dealerEmails,
  dealerQuotes,
  dealerThreads,
  type FinancingPaymentCheck,
  type FinancingSource,
  type FinancingSourceCheck,
  financingOffers,
} from "../db/schema/pass.js";
import { listings, messages } from "../db/schema.js";
import { type Claim, renewClaim, systemRun } from "../db/scope.js";
import { checkStatedPayment } from "./financing-math.js";
import { passLiveNow } from "./financing-pass.js";
import {
  isLenderName,
  LENDER_MAX,
  type OfferFigures,
  statesOffer,
  TERM_MONTHS_MAX,
  TERM_MONTHS_MIN,
} from "./financing-terms.js";
import { currentQuote, passes } from "./quote-facts.js";
import { type StoredQuote, threadQuotes } from "./quote-store.js";
import { isDealershipSender } from "./sender.js";

/** How many of the buyer's own latest messages an offer's figures are looked for in. */
export const BUYER_MESSAGES_LOOKED_AT = 6;

/** A stored offer, as the readers give it back. */
export interface StoredOffer {
  id: string;
  source: FinancingSource;
  lender: string;
  aprThousandths: number;
  termMonths: number;
  amountCents: number | null;
  monthlyCents: number | null;
  paymentCheck: FinancingPaymentCheck | null;
  paymentDifferenceCents: number | null;
  threadId: string | null;
  sourceCheck: FinancingSourceCheck;
  recordedAt: Date;
}

/** What both saves are given: the run's hold and the figures code read, nothing it found. */
interface OfferToSave {
  customerId: string;
  /** The run's hold on its event: the write is made only while the run still has it. */
  claim: Claim;
  figures: OfferFigures;
}

/** A buyer's own offer: the lender's name as they gave it, and where their words are. */
export interface BuyerOfferToSave extends OfferToSave {
  conversationId: string;
  lender: string;
}

/** A dealer's written terms: the stored email they were read from. */
export interface DealerOfferToSave extends OfferToSave {
  emailId: string;
  /** The attachment's number in the email's list, 1 for the first; null for the email's words. */
  attachmentNumber: number | null;
}

export type SaveAnswer =
  /** Stored now; `withdrew` is the earlier offer it corrects, withdrawn in the same step. */
  | { status: "saved"; offer: StoredOffer; withdrew: string | null }
  /** The same offer, with the same figures, is already current: nothing was stored again. */
  | { status: "already_saved"; offer: StoredOffer }
  /** The buyer's Buying Pass is not live at the moment of the write. */
  | { status: "no_live_pass" }
  /** The term is not a whole number of months from 12 to 96. */
  | { status: "not_a_term" }
  /** The lender's name is nothing once cleaned. */
  | { status: "no_lender" }
  /** Not every figure is in the buyer's own latest messages. */
  | { status: "not_in_buyer_words" }
  /** Not every figure is in the dealer's email's own words. */
  | { status: "not_in_email" }
  /** The buyer already has FINANCING_OFFERS_MAX current offers. */
  | { status: "too_many" }
  /** The run has no dealer's email of its own. */
  | { status: "no_thread" }
  /** The email is not an inbound email of the run's own thread. */
  | { status: "not_this_thread" }
  /** The email is not the dealership's own authenticated email (src/dealers/sender.ts). */
  | { status: "not_dealership" }
  /** The email lists no attachment with that number. */
  | { status: "no_such_attachment" }
  /** No stored car of the thread's quotes names the dealer, so the offer has no lender's name. */
  | { status: "no_dealer_name" };

/** The two calls that store an offer, as the financing tools' context holds them. */
export interface FinancingRecorder {
  saveBuyerOffer(input: BuyerOfferToSave): Promise<SaveAnswer>;
  recordDealerOffer(input: DealerOfferToSave): Promise<SaveAnswer>;
}

type OfferRow = typeof financingOffers.$inferSelect;

function storedOffer(row: OfferRow): StoredOffer {
  return {
    id: row.id,
    source: row.source,
    lender: row.lender,
    aprThousandths: row.aprThousandths,
    termMonths: row.termMonths,
    amountCents: row.amountCents,
    monthlyCents: row.monthlyCents,
    paymentCheck: row.paymentCheck,
    paymentDifferenceCents: row.paymentDifferenceCents,
    threadId: row.threadId,
    sourceCheck: row.sourceCheck,
    recordedAt: row.recordedAt,
  };
}

/** The buyer's current offers, oldest first. Works as either role. */
async function currentRows(tx: Tx, customerId: string): Promise<OfferRow[]> {
  return tx
    .select()
    .from(financingOffers)
    .where(and(eq(financingOffers.customerId, customerId), eq(financingOffers.status, "current")))
    .orderBy(asc(financingOffers.recordedAt), asc(financingOffers.id));
}

/** Whether a stored offer has exactly these figures. */
function sameFigures(row: OfferRow, figures: OfferFigures, months: number): boolean {
  return (
    row.aprThousandths === figures.aprThousandths &&
    row.termMonths === months &&
    row.amountCents === figures.amountCents &&
    row.monthlyCents === figures.monthlyCents
  );
}

/** Whether a number of months is a term this comparison takes. */
const isTerm = (months: number) =>
  Number.isSafeInteger(months) && months >= TERM_MONTHS_MIN && months <= TERM_MONTHS_MAX;

/** Stores financing offers, as the owner role, with what code established about each. */
export class FinancingStore implements FinancingRecorder {
  constructor(
    private readonly deps: {
      db: Db;
      clock: Clock;
      /** FINANCING_OFFERS_MAX. */
      offersMax: number;
      /** FINANCING_PAYMENT_TOLERANCE_CENTS. */
      toleranceCents: number;
      /** The plan's settings, for the one reading of the pass (src/dealers/financing-pass.ts). */
      planSettings: PlanSettings;
    },
  ) {}

  saveBuyerOffer(input: BuyerOfferToSave): Promise<SaveAnswer> {
    const { months } = input.figures;
    if (!isTerm(months)) {
      return Promise.resolve({ status: "not_a_term" });
    }
    // A name and nothing else: letters, spaces and & . ' -, no digit (isLenderName).
    const lender = isLenderName(input.lender) ? cleanLabel(input.lender, LENDER_MAX) : "";
    if (lender === "") {
      return Promise.resolve({ status: "no_lender" });
    }
    const { customerId } = input;
    return systemRun(this.deps.db, async (tx): Promise<SaveAnswer> => {
      // The buyer's lock first, then the run's claim, held to the end of the write: a run that
      // was replaced finds out here and stores nothing, and two saves never race past the cap.
      await lockCustomer(tx, customerId);
      await renewClaim(tx, input.claim);
      // The pass is decided here, in the write, after the lock: never in a transaction before it.
      if (!(await passLiveNow(tx, customerId, this.deps.planSettings))) {
        return { status: "no_live_pass" };
      }
      // The buyer's own latest messages in the run's thread, newest first: the offer must be
      // stated in one span of one of them, with its lender's name (statesOffer).
      const said = await tx
        .select({ id: messages.id, body: messages.body })
        .from(messages)
        .where(
          and(
            eq(messages.customerId, customerId),
            eq(messages.conversationId, input.conversationId),
            eq(messages.direction, "in"),
            eq(messages.senderKind, "customer"),
          ),
        )
        .orderBy(desc(messages.seq))
        .limit(BUYER_MESSAGES_LOOKED_AT);
      const found = said.find((message) => statesOffer(message.body, input.figures, lender));
      if (!found) {
        return { status: "not_in_buyer_words" };
      }
      const current = await currentRows(tx, customerId);
      const key = payeeKey(lender);
      const earlier = current.find(
        (row) =>
          row.source === "buyer" && row.termMonths === months && payeeKey(row.lender) === key,
      );
      return this.store(tx, {
        customerId,
        months,
        figures: input.figures,
        current,
        earlier,
        values: {
          source: "buyer",
          lender,
          messageId: found.id,
          sourceCheck: "in_buyer_words",
        },
      });
    });
  }

  recordDealerOffer(input: DealerOfferToSave): Promise<SaveAnswer> {
    const { months } = input.figures;
    if (!isTerm(months)) {
      return Promise.resolve({ status: "not_a_term" });
    }
    const { customerId } = input;
    return systemRun(this.deps.db, async (tx): Promise<SaveAnswer> => {
      await lockCustomer(tx, customerId);
      await renewClaim(tx, input.claim);
      // The run's own thread, from the dealer's email that started it, as a written quote finds it.
      const [own] = await tx
        .select({ threadId: dealerEmails.threadId })
        .from(dealerEmails)
        .where(
          and(
            eq(dealerEmails.eventId, input.claim.eventId),
            eq(dealerEmails.customerId, customerId),
            eq(dealerEmails.direction, "in"),
          ),
        )
        .limit(1);
      if (!own) {
        return { status: "no_thread" };
      }
      const [found] = await tx
        .select({ email: dealerEmails, theirAddress: dealerThreads.theirAddress })
        .from(dealerEmails)
        .innerJoin(
          dealerThreads,
          and(
            eq(dealerThreads.id, dealerEmails.threadId),
            eq(dealerThreads.customerId, dealerEmails.customerId),
          ),
        )
        .where(
          and(
            eq(dealerEmails.id, input.emailId),
            eq(dealerEmails.customerId, customerId),
            eq(dealerEmails.threadId, own.threadId),
            eq(dealerEmails.direction, "in"),
          ),
        )
        .limit(1);
      if (!found) {
        return { status: "not_this_thread" };
      }
      const { email } = found;
      if (!isDealershipSender(email, { theirAddress: found.theirAddress })) {
        return { status: "not_dealership" };
      }
      let attachmentRef: string | null = null;
      if (input.attachmentNumber !== null) {
        // The reference stored is the one on the stored email, never anything the model gave.
        const listed = email.attachments[input.attachmentNumber - 1];
        if (!listed) {
          return { status: "no_such_attachment" };
        }
        attachmentRef = listed.ref;
      } else if (!statesOffer(email.text, input.figures, null)) {
        // Terms read from the email's own words are held to them: code can read those words, so
        // a figure that is not there was not the dealer's.
        return { status: "not_in_email" };
      }
      const dealer = await dealerNameOf(tx, customerId, own.threadId);
      if (dealer === "") {
        return { status: "no_dealer_name" };
      }
      const current = await currentRows(tx, customerId);
      const earlier = current.find(
        (row) =>
          row.source === "dealer" && row.threadId === own.threadId && row.termMonths === months,
      );
      return this.store(tx, {
        customerId,
        months,
        figures: input.figures,
        current,
        earlier,
        values: {
          source: "dealer",
          lender: dealer,
          threadId: own.threadId,
          emailId: email.id,
          attachmentRef,
          sourceCheck: attachmentRef === null ? "amounts_in_text" : "not_checked",
        },
      });
    });
  }

  /**
   * The step both saves end in, under the lock they took: the same offer again stores nothing;
   * past the cap nothing is stored; otherwise the offer it corrects is withdrawn and the new one
   * stored, with its stated payment held against its rate.
   */
  private async store(
    tx: Tx,
    input: {
      customerId: string;
      months: number;
      figures: OfferFigures;
      current: OfferRow[];
      earlier: OfferRow | undefined;
      values: Pick<
        typeof financingOffers.$inferInsert,
        "source" | "lender" | "threadId" | "emailId" | "attachmentRef" | "messageId" | "sourceCheck"
      >;
    },
  ): Promise<SaveAnswer> {
    const { figures, months, earlier } = input;
    if (
      earlier &&
      sameFigures(earlier, figures, months) &&
      earlier.lender === input.values.lender
    ) {
      return { status: "already_saved", offer: storedOffer(earlier) };
    }
    // A correction replaces one current offer, so it never counts against the cap.
    if (!earlier && input.current.length >= this.deps.offersMax) {
      return { status: "too_many" };
    }
    const stated =
      figures.amountCents !== null && figures.monthlyCents !== null
        ? checkStatedPayment({
            amountCents: figures.amountCents,
            aprThousandths: figures.aprThousandths,
            months,
            statedMonthlyCents: figures.monthlyCents,
            toleranceCents: this.deps.toleranceCents,
          })
        : null;
    if (earlier) {
      await tx
        .update(financingOffers)
        .set({ status: "withdrawn" })
        .where(
          and(eq(financingOffers.id, earlier.id), eq(financingOffers.customerId, input.customerId)),
        );
    }
    const [row] = await tx
      .insert(financingOffers)
      .values({
        customerId: input.customerId,
        ...input.values,
        aprThousandths: figures.aprThousandths,
        termMonths: months,
        amountCents: figures.amountCents,
        monthlyCents: figures.monthlyCents,
        paymentCheck: stated?.check ?? null,
        paymentDifferenceCents: stated?.differenceCents ?? null,
        recordedAt: this.deps.clock.now(),
      })
      .returning();
    if (!row) {
      throw new Error("a financing offer was not stored");
    }
    return { status: "saved", offer: storedOffer(row), withdrew: earlier?.id ?? null };
  }
}

/**
 * The dealer's name for a thread's offer: the stored car of the thread's latest quote that has
 * one, never the email's words. Empty when no quote of the thread names a car that names a dealer.
 */
async function dealerNameOf(tx: Tx, customerId: string, threadId: string): Promise<string> {
  const [row] = await tx
    .select({ dealerName: listings.dealerName })
    .from(dealerQuotes)
    .innerJoin(
      listings,
      and(
        eq(listings.id, dealerQuotes.listingId),
        eq(listings.customerId, dealerQuotes.customerId),
      ),
    )
    .where(and(eq(dealerQuotes.customerId, customerId), eq(dealerQuotes.threadId, threadId)))
    .orderBy(desc(dealerQuotes.seq))
    .limit(1);
  return cleanLabel(row?.dealerName ?? "", LENDER_MAX);
}

/** The buyer's current offers, oldest first. Read in the buyer's scope. */
export async function currentOffers(tx: Tx, customerId: string): Promise<StoredOffer[]> {
  return (await currentRows(tx, customerId)).map(storedOffer);
}

/** The written quote the comparison's amount is taken from, with the dealer's name when known. */
export interface QuoteBasis {
  quote: StoredQuote;
  dealerName: string | null;
}

/**
 * The buyer's latest current written quote that passes checkQuote, across all their threads: each
 * thread's current quote (currentQuote, by the order of its source emails), and of those that pass,
 * the one whose source email was stored last. Null when none passes. Read in the buyer's scope.
 */
export async function latestPassingQuote(tx: Tx, customerId: string): Promise<QuoteBasis | null> {
  const threads = await tx
    .selectDistinct({ threadId: dealerQuotes.threadId })
    .from(dealerQuotes)
    .where(eq(dealerQuotes.customerId, customerId));
  let best: StoredQuote | null = null;
  for (const { threadId } of threads) {
    const current = currentQuote(await threadQuotes(tx, threadId));
    if (current && passes(current) && (best === null || current.emailSeq > best.emailSeq)) {
      best = current;
    }
  }
  if (best === null) {
    return null;
  }
  const [car] =
    best.listingId === null
      ? []
      : await tx
          .select({ dealerName: listings.dealerName })
          .from(listings)
          .where(and(eq(listings.id, best.listingId), eq(listings.customerId, customerId)))
          .limit(1);
  const name = cleanLabel(car?.dealerName ?? "", LENDER_MAX);
  return { quote: best, dealerName: name === "" ? null : name };
}
