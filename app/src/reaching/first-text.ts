// The first text to a dealer, proposed in the buyer's own run (text_dealer) and recorded waiting for
// their YES (docs/reaching.md, "The first text"). As the owner, under the buyer's lock and the
// dealer's with the run's claim renewed inside, in one transaction: the text, its ask and the
// question that shows it to the buyer word for word with the number it goes to. Nothing goes to the
// dealer here; the reach-ask gate sends it on their YES.

import { and, eq, ne, sql } from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { passZipOf } from "../billing/pass-florida.js";
import { cleanLabel } from "../core/clean.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db } from "../db/client.js";
import { dealerThreads } from "../db/schema/pass.js";
import { actions, listings, searches } from "../db/schema.js";
import { type Claim, systemRun } from "../db/scope.js";
import { passLocked } from "../dealers/acceptances.js";
import { threadNames } from "../dealers/news.js";
import { waitingAskOf } from "../dealers/reply-asks.js";
import { carName } from "../listings/wording.js";
import type { ReachAsks } from "./asks.js";
import { textablePhone } from "./numbers.js";
import { DealerTextPayload } from "./payloads.js";
import {
  type DealerTextDesk,
  dealerRowsIn,
  heldBy,
  lockForText,
  threadEmailSent,
} from "./texts.js";
import { firstDealerText, textQuestion } from "./wording.js";

/** Why proposeFirstText recorded nothing: fixed words the tool turns into a line for the model. */
export const FIRST_TEXT_REFUSED = {
  off: "texts to dealers are off",
  thread: "that is not one of the buyer's open dealer threads of their live Buying Pass",
  outreach: "the Buying Pass does not allow dealer outreach for the buyer now",
  suppressed: "the dealer asked not to be contacted",
  locked: "the buyer accepted a quote, so no new contact is started",
  already: "a first text to this dealer was already sent or is on its way",
  noPhone: "the dealer publishes no number that takes texts, or it asked not to be texted",
  noCar: "the car of this thread is no longer stored, so its VIN cannot be named",
  dailyCap: "the thread has had as many texts as it may in a day",
  noEmail:
    "Ambaron's first email to this dealer has not gone out yet, and a text only follows that email",
} as const;
export type FirstTextRefusal = keyof typeof FIRST_TEXT_REFUSED;

export type FirstTextResult =
  | { status: "created"; question: ActionRow; again: boolean }
  | { status: "refused"; reason: FirstTextRefusal }
  | { status: "other_waiting"; name: string };

export class FirstTexts {
  constructor(
    private readonly deps: { db: Db; outbox: Outbox; texts: DealerTextDesk; asks: ReachAsks },
  ) {}

  async offer(input: {
    customerId: string;
    claim?: Claim | undefined;
    runId?: string | undefined;
    threadId: string;
    /** The text's key and the question's: the tool's own, from the event. */
    textKey: string;
    questionKey: string;
    conversationId: string;
  }): Promise<FirstTextResult> {
    return systemRun(this.deps.db, async (tx): Promise<FirstTextResult> => {
      const [thread] = await tx
        .select()
        .from(dealerThreads)
        .where(
          and(eq(dealerThreads.id, input.threadId), eq(dealerThreads.customerId, input.customerId)),
        )
        .limit(1);
      await lockForText(tx, {
        customerId: input.customerId,
        dealerId: thread?.dealerId,
        claim: input.claim,
      });
      const earlier = await this.deps.outbox.findByKey(tx, input.textKey);
      if (earlier) {
        const question = await this.deps.outbox.findByKey(tx, input.questionKey);
        return question
          ? { status: "created", question, again: true }
          : { status: "refused", reason: "already" };
      }
      if (!this.deps.texts.channelOn) {
        return { status: "refused", reason: "off" };
      }
      if (!thread?.dealerId || !thread.passId) {
        return { status: "refused", reason: "thread" };
      }
      const facts = await this.deps.texts.factsOf(tx, input.customerId, thread);
      // The line is lent only at the YES, so lineLive is not asked here.
      const held = heldBy({ ...facts, lineLive: true });
      const refusal: FirstTextRefusal | undefined =
        held === undefined
          ? undefined
          : !facts.ownThread || !facts.threadOpen
            ? "thread"
            : !facts.notSuppressed
              ? "suppressed"
              : !facts.outreachAllowed
                ? "outreach"
                : !facts.underDailyCap
                  ? "dailyCap"
                  : "off";
      if (refusal) {
        return { status: "refused", reason: refusal };
      }
      if (await passLocked(tx, input.customerId, thread.passId)) {
        return { status: "refused", reason: "locked" };
      }
      if (!(await threadEmailSent(tx, input.customerId, thread.id))) {
        return { status: "refused", reason: "noEmail" };
      }
      const [before] = await tx
        .select({ id: actions.id })
        .from(actions)
        .where(
          and(
            eq(actions.customerId, input.customerId),
            eq(actions.kind, "dealer_text.send"),
            sql`${actions.payload} ->> 'threadId' = ${thread.id}`,
            sql`${actions.payload} ->> 'textKind' = 'first'`,
            ne(actions.status, "cancelled"),
            ne(actions.status, "failed"),
            ne(actions.status, "awaiting_approval"),
          ),
        )
        .limit(1);
      if (before) {
        return { status: "refused", reason: "already" };
      }
      const other = await this.deps.asks.otherWaitingName(tx, input.customerId, thread.id);
      const replyWaiting = await waitingAskOf(tx, input.customerId);
      if (other !== undefined || replyWaiting) {
        return {
          status: "other_waiting",
          name:
            other ??
            (replyWaiting
              ? (await threadNames(tx, input.customerId, replyWaiting.threadId)).dealer
              : "another dealer"),
        };
      }
      const phone = await textablePhone(tx, thread.dealerId);
      if (!phone) {
        return { status: "refused", reason: "noPhone" };
      }
      const [car] = thread.listingId
        ? await tx
            .select()
            .from(listings)
            .where(
              and(eq(listings.id, thread.listingId), eq(listings.customerId, input.customerId)),
            )
            .limit(1)
        : [];
      const [search] = car
        ? await tx
            .select({ postalCode: searches.postalCode })
            .from(searches)
            .where(eq(searches.id, car.searchId))
            .limit(1)
        : [];
      const zip = car ? ((await passZipOf(tx, input.customerId)) ?? search?.postalCode) : undefined;
      if (!car || !zip) {
        return { status: "refused", reason: "noCar" };
      }
      const body = firstDealerText({
        car: {
          name: cleanLabel(carName(car), 80),
          vin: cleanLabel(car.vin, 20),
          stockNumber: car.stockNumber,
        },
        zip: cleanLabel(zip, 10),
        deskLink: this.deps.texts.deskLinkOn,
      });
      const { action: text } = await this.deps.outbox.record(tx, {
        customerId: input.customerId,
        runId: input.runId,
        kind: "dealer_text.send",
        idempotencyKey: input.textKey,
        payload: DealerTextPayload.parse({
          threadId: thread.id,
          body,
          textKind: "first",
          toPhone: phone,
        }),
        status: "awaiting_approval",
        reason: "waits for the buyer's YES to the text shown to them word for word",
      });
      const names = await threadNames(tx, input.customerId, thread.id);
      const { action: question } = await this.deps.outbox.record(tx, {
        customerId: input.customerId,
        runId: input.runId,
        kind: "message.send",
        idempotencyKey: input.questionKey,
        payload: {
          conversationId: input.conversationId,
          body: textQuestion({ dealer: names.dealer, dealerPhone: phone, text: body }),
        },
        status: "approved",
        grant: allowMessageToCustomer(
          "the fixed question that shows the buyer a text to a dealer before it is sent",
        ),
      });
      await this.deps.asks.record(tx, {
        customerId: input.customerId,
        kind: "text",
        passId: thread.passId,
        threadId: thread.id,
        actionId: text.id,
        questionActionId: question.id,
        inboundBasis: await dealerRowsIn(tx, input.customerId, thread.id),
      });
      return { status: "created", question, again: false };
    });
  }
}

/** The key of a thread's first text, so that two runs for one thread record one. */
export function firstTextKey(threadId: string, eventId: string): string {
  return idempotencyKey("dealer_text_first", threadId, eventId);
}
