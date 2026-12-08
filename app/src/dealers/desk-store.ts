// The Desk link's reads and its one write (docs/desk.md), as the owner role, because a Desk row
// and its quote are code's and never a run's: the run role may not insert a Desk row
// (dealer_emails_run_stores_email) nor anything of a quote.
//
// The token names a thread and nothing else (src/dealers/desk-link.ts), so whether the link still
// works is asked of the thread's own rows every time the page is opened or posted (`liveThread`):
// the thread is an open dealer thread of the buyer's live Buying Pass, the pass allows outreach on
// the database's clock, neither the dealer nor the thread's dealer address has said no, the
// thread's car is still stored, and the buyer is not being deleted. Every way it fails gives the
// one answer "closed", so a page can never tell an unknown thread from a closed one.
//
// A submission is one transaction under the buyer's lock and the dealer keys' order
// (lockDealerKeys): the link is asked again under the locks, the day's limit is counted from the
// thread's own Desk rows on the database's clock, the typed VIN is held to the thread's car, then
// one row of dealer_emails with via "desk" whose words are code's setting-out of the typed lines
// (deskText), the quote by the same write an email's quote takes (storeReading), the thread's
// reply as an email's quote raises it (settleThreadReply), and the buyer's news as a quote read
// from an email raises it (DealerNewsDesk.recordDeskQuote). A text of news recorded to go now is
// sent once the transaction has committed.

import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import type { ActionRow } from "../actions/outbox.js";
import { passZipOf } from "../billing/pass-florida.js";
import { cleanLabel } from "../core/clean.js";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { dealerEmails, dealerQuotes, dealers, dealerThreads, passes } from "../db/schema/pass.js";
import { listings, searches } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { isClosing } from "../deletion/closing.js";
import { carName } from "../listings/wording.js";
import type { Vault } from "../secrets/vault.js";
import { settleThreadReply } from "./dealer-runs.js";
import { type DeskQuote, deskLines, deskSumCents, deskText } from "./desk-form.js";
import { threadOfDeskToken } from "./desk-link.js";
import { deskSubject } from "./desk-wording.js";
import { lockDealerKeys } from "./locks.js";
import type { DealerNewsDesk } from "./news.js";
import type { DealerOutreach } from "./outreach.js";
import { storeReading, threadQuotes } from "./quote-store.js";
import { isSuppressed } from "./reach.js";

/** The car a Desk page shows, from the thread's stored listing. */
export interface DeskCar {
  year: number;
  make: string;
  model: string;
  trim: string | null;
  vin: string;
  stockNumber: string | null;
}

export type DeskRead =
  | {
      status: "open";
      /** The dealership's name on Ambaron's list. */
      dealershipName: string;
      car: DeskCar;
      /**
       * The buyer's ZIP code the first text and the first call name (passZipOf, else the car's
       * search's), cleaned as they clean it; null when none is stored.
       */
      zip: string | null;
      /** The newest quote typed on this thread's Desk page, to start the form from; else null. */
      current: DeskQuote | null;
    }
  /** One answer for every token or thread that cannot take a quote now. */
  | { status: "closed" };

export type DeskSubmitAnswer =
  /** Stored, and the buyer's news recorded; or the same quote as the current Desk row, kept. */
  | { status: "stored" }
  | { status: "closed" }
  /** DESK_SUBMITS_PER_THREAD_PER_DAY Desk rows of this thread in the last 24 hours already. */
  | { status: "cap" }
  /** The typed VIN is not the thread's car's. */
  | { status: "wrong_vin" }
  /** The lines do not add up to the typed total: never stored (docs/desk.md, "Choices"). */
  | { status: "not_summed"; differenceCents: number };

export interface DeskStoreDeps {
  db: Db;
  clock: Clock;
  vault: Vault;
  /** QUOTE_TAX_TOLERANCE_CENTS, as QuoteStore is given it. */
  toleranceCents: number;
  /** The pass's answer to whether Ambaron may contact dealers for the buyer now (passOutreach). */
  outreach: DealerOutreach;
  news: Pick<DealerNewsDesk, "recordDeskQuote" | "dispatchNow">;
  /** DESK_SUBMITS_PER_THREAD_PER_DAY. */
  submitsPerDay: number;
}

interface LiveThread {
  customerId: string;
  threadId: string;
  dealerId: string;
  dealershipName: string;
  ourAddress: string;
  theirAddress: string;
  listingId: string;
  car: DeskCar;
  zip: string | null;
}

/** The thread a token names, when the link may take a quote now; else undefined. */
async function liveThread(
  tx: Tx,
  outreach: DealerOutreach,
  threadId: string,
): Promise<LiveThread | undefined> {
  const [thread] = await tx
    .select({
      customerId: dealerThreads.customerId,
      counterparty: dealerThreads.counterparty,
      status: dealerThreads.status,
      passId: dealerThreads.passId,
      listingId: dealerThreads.listingId,
      dealerId: dealerThreads.dealerId,
      ourAddress: dealerThreads.ourAddress,
      theirAddress: dealerThreads.theirAddress,
    })
    .from(dealerThreads)
    .where(eq(dealerThreads.id, threadId))
    .limit(1);
  if (
    thread?.counterparty !== "dealer" ||
    thread.status !== "open" ||
    thread.passId === null ||
    thread.listingId === null ||
    thread.dealerId === null
  ) {
    return undefined;
  }
  const { customerId, passId, listingId, dealerId } = thread;
  // The thread's own pass, live by its row and by the database's clock, whatever the row says.
  const [pass] = await tx
    .select({ id: passes.id })
    .from(passes)
    .where(
      and(
        eq(passes.id, passId),
        eq(passes.customerId, customerId),
        eq(passes.status, "live"),
        gt(passes.endsAt, sql`now()`),
      ),
    )
    .limit(1);
  if (!pass || !(await outreach.mayContact(tx, customerId))) {
    return undefined;
  }
  if (await isSuppressed(tx, { dealerId, address: thread.theirAddress })) {
    return undefined;
  }
  if (await isClosing(tx, customerId)) {
    return undefined;
  }
  const [dealer] = await tx
    .select({ name: dealers.name })
    .from(dealers)
    .where(eq(dealers.id, dealerId))
    .limit(1);
  const [car] = await tx
    .select({
      year: listings.year,
      make: listings.make,
      model: listings.model,
      trim: listings.trim,
      vin: listings.vin,
      stockNumber: listings.stockNumber,
      searchId: listings.searchId,
    })
    .from(listings)
    .where(and(eq(listings.id, listingId), eq(listings.customerId, customerId)))
    .limit(1);
  if (!dealer || !car) {
    return undefined;
  }
  // The ZIP the first text and the first call give the dealer (src/reaching/first-call.ts).
  const [search] = await tx
    .select({ postalCode: searches.postalCode })
    .from(searches)
    .where(and(eq(searches.id, car.searchId), eq(searches.customerId, customerId)))
    .limit(1);
  const zip = (await passZipOf(tx, customerId)) ?? search?.postalCode;
  const { searchId: _searchId, ...shown } = car;
  return {
    customerId,
    threadId,
    dealerId,
    dealershipName: dealer.name,
    ourAddress: thread.ourAddress,
    theirAddress: thread.theirAddress,
    listingId,
    car: shown,
    zip: zip ? cleanLabel(zip, 10) || null : null,
  };
}

/** The Desk row of the newest quote typed on the thread's Desk page, or undefined. */
async function currentDeskRow(
  tx: Tx,
  live: LiveThread,
): Promise<{ emailId: string; text: string } | undefined> {
  const [row] = await tx
    .select({ emailId: dealerEmails.id, text: dealerEmails.text })
    .from(dealerEmails)
    .innerJoin(dealerQuotes, eq(dealerQuotes.emailId, dealerEmails.id))
    .where(
      and(
        eq(dealerEmails.threadId, live.threadId),
        eq(dealerEmails.customerId, live.customerId),
        eq(dealerEmails.via, "desk"),
        isNull(dealerQuotes.supersedesId),
      ),
    )
    .orderBy(desc(dealerEmails.seq))
    .limit(1);
  return row;
}

/**
 * Whether a typed quote has exactly the lines, labels, amounts and total of a stored Desk row:
 * deskText's words after its heading, which alone names the VIN and stock number (the VIN is held
 * to the thread's car before this is asked).
 */
function sameAsDeskRow(quote: DeskQuote, rowText: string): boolean {
  const lines = (text: string) => text.split("\n").slice(1).join("\n");
  return lines(deskText(quote)) === lines(rowText);
}

/** The newest quote typed on the thread's Desk page, as the form's values; else null. */
async function currentDeskQuote(tx: Tx, live: LiveThread): Promise<DeskQuote | null> {
  const row = await currentDeskRow(tx, live);
  if (!row) {
    return null;
  }
  const quote = (await threadQuotes(tx, live.threadId)).find((one) => one.emailId === row.emailId);
  if (!quote || quote.statedTotalCents === null) {
    return null;
  }
  const items = (kind: string, sign: 1 | -1) =>
    quote.lines
      .filter((line) => line.kind === kind)
      .map((line) => ({ label: line.label, cents: sign * line.cents }));
  const one = (kind: string) => quote.lines.find((line) => line.kind === kind)?.cents ?? 0;
  return {
    priceCents: one("price"),
    fees: items("dealer_fee", 1),
    addOns: items("add_on", 1),
    credits: items("discount", -1),
    taxCents: one("tax"),
    governmentFeesCents: one("state_fee"),
    totalCents: quote.statedTotalCents,
    vin: live.car.vin,
    stockNumber: live.car.stockNumber,
  };
}

export class DeskStore {
  constructor(private readonly deps: DeskStoreDeps) {}

  /** What the page for a token shows, or "closed". Changes nothing. */
  async read(token: string): Promise<DeskRead> {
    const threadId = threadOfDeskToken(this.deps.vault, token);
    if (!threadId) {
      return { status: "closed" };
    }
    return systemRun(this.deps.db, async (tx): Promise<DeskRead> => {
      const live = await liveThread(tx, this.deps.outreach, threadId);
      if (!live) {
        return { status: "closed" };
      }
      return {
        status: "open",
        dealershipName: live.dealershipName,
        car: live.car,
        zip: live.zip,
        current: await currentDeskQuote(tx, live),
      };
    });
  }

  /** Stores a quote the dealership typed, for the thread its token names (docs/desk.md). */
  async submit(token: string, quote: DeskQuote): Promise<DeskSubmitAnswer> {
    const threadId = threadOfDeskToken(this.deps.vault, token);
    if (!threadId) {
      return { status: "closed" };
    }
    const differenceCents = quote.totalCents - deskSumCents(quote);
    if (differenceCents !== 0) {
      return { status: "not_summed", differenceCents };
    }
    // The keys to lock are read first without a lock; under the locks everything is asked again.
    const keys = await systemRun(this.deps.db, (tx) =>
      liveThread(tx, this.deps.outreach, threadId),
    );
    if (!keys) {
      return { status: "closed" };
    }
    const texts: ActionRow[] = [];
    const answer = await systemRun(this.deps.db, async (tx): Promise<DeskSubmitAnswer> => {
      await lockDealerKeys(tx, {
        customerId: keys.customerId,
        dealerIds: [keys.dealerId],
        addresses: [keys.theirAddress],
      });
      const live = await liveThread(tx, this.deps.outreach, threadId);
      if (
        !live ||
        live.customerId !== keys.customerId ||
        live.dealerId !== keys.dealerId ||
        live.theirAddress.toLowerCase() !== keys.theirAddress.toLowerCase()
      ) {
        return { status: "closed" };
      }
      if (quote.vin.trim().toUpperCase() !== live.car.vin.trim().toUpperCase()) {
        return { status: "wrong_vin" };
      }
      // The same quote sent again (a second press, a reload) is the one already stored: nothing is
      // stored, no news goes, and none of the day's submissions is used.
      const current = await currentDeskRow(tx, live);
      if (current && sameAsDeskRow(quote, current.text)) {
        return { status: "stored" };
      }
      const [today] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(dealerEmails)
        .where(
          and(
            eq(dealerEmails.threadId, threadId),
            eq(dealerEmails.customerId, live.customerId),
            eq(dealerEmails.via, "desk"),
            sql`${dealerEmails.createdAt} > now() - interval '24 hours'`,
          ),
        );
      if ((today?.count ?? 0) >= this.deps.submitsPerDay) {
        return { status: "cap" };
      }

      const text = deskText(quote);
      const [row] = await tx
        .insert(dealerEmails)
        .values({
          customerId: live.customerId,
          threadId,
          direction: "in",
          via: "desk",
          fromAddress: live.theirAddress,
          toAddress: live.ourAddress,
          subject: deskSubject(carName(live.car)),
          text,
          senderMatches: true,
          afterClose: false,
          // Code raises it to full_quote below when the quote passes, as it does for an email's.
          replyClass: "partial_price",
        })
        .returning({ id: dealerEmails.id, seq: dealerEmails.seq });
      if (!row) {
        throw new Error("the Desk row was not stored");
      }
      const stored = await storeReading(
        tx,
        { clock: this.deps.clock, toleranceCents: this.deps.toleranceCents },
        {
          customerId: live.customerId,
          threadId,
          email: { id: row.id, seq: row.seq, text },
          attachmentRef: null,
          printed: deskLines(quote),
          statedTotalCents: quote.totalCents,
          car: { kind: "thread", listingId: live.listingId },
        },
      );
      if (stored.status !== "recorded") {
        // A new row is a new source, read once: anything else is a fault of ours.
        throw new Error(`the Desk quote was not recorded: ${stored.status}`);
      }
      await settleThreadReply(tx, live.customerId, threadId);
      const news = await this.deps.news.recordDeskQuote(tx, {
        customerId: live.customerId,
        threadId,
        emailId: row.id,
      });
      if (news) {
        texts.push(news);
      }
      return { status: "stored" };
    });
    if (answer.status === "stored") {
      await this.deps.news.dispatchNow(keys.customerId, texts);
    }
    return answer;
  }
}
