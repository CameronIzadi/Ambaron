// Every write to the shop tables, as the owner (docs/shops.md): the shared shop list, the day's
// record of search costs, and a customer's searches, questions and calls. The run role may read a
// customer's own rows and the shop list's shown columns and write none of them, so a run can never
// approve a call, change a shop's "do not call" or store a search's results itself. Each function
// takes the customer's lock (and renews a run's claim when it is given one) before it writes, and
// records the text it owes the customer in the same transaction, keyed, so a second try of the same
// event records nothing new and finds what the first recorded.

import {
  and,
  count,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  type SQL,
  sql,
  sum,
} from "drizzle-orm";
import type { ActionRow, Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { anotherTextBetween } from "../billing/pass-store.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey, sha256Hex } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer, lockKey } from "../db/queries.js";
import { dealerReplyAsks, passAcceptances, passes } from "../db/schema/pass.js";
import {
  type ShopCallAskState,
  type ShopShown,
  shopCallAsks,
  shopCalls,
  shopLookups,
  shopSearches,
  shops,
} from "../db/schema/shops.js";
import { actions, events } from "../db/schema.js";
import { type Claim, renewClaimForBuyer, systemRun } from "../db/scope.js";
import { carName } from "../vehicles/cars.js";
import type {
  ShopCallOutcome,
  ShopCallPurpose,
  ShopCallRefusal,
  ShopCallRequest,
} from "./caller.js";
import type { CheckedShop, LeftOut } from "./checks.js";
import { callWindow } from "./hours.js";
import type { ShopVehicle } from "./types.js";
import { bookedTime, jobWithTime, quotableSummary, SHOP_WORDS } from "./wording.js";

export type SearchRow = typeof shopSearches.$inferSelect;
export type AskRow = typeof shopCallAsks.$inferSelect;
export type CallRow = typeof shopCalls.$inferSelect;
export type ShopRow = typeof shops.$inferSelect;

/** The origin of a call made on a YES in the customer's own thread. */
export const TEXT_ORIGIN = "text";

/** The day's caps on searches, from the settings. */
export interface SearchCaps {
  /** SHOPS_SEARCHES_DAILY_MAX: searches by everyone in the last 24 hours. */
  dailyMax: number;
  /** SHOPS_DAILY_SPEND_MICROS: what they may cost together. */
  dailySpendMicros: number;
  /** SHOPS_SEARCHES_PER_CUSTOMER_DAY: one customer's searches in the last 24 hours. */
  perCustomerDay: number;
  /**
   * What a search whose cost is not known is counted at (searchCostCeilingMicros): one still
   * asking, or one that failed with no cost reported. Left out, such a search counts nothing.
   */
  unknownCostMicros?: number | undefined;
}

/** The caps on calls, from the settings. */
export interface CallCaps {
  /** SHOPS_CALLS_PER_DAY: a customer's calls in the last 24 hours. */
  perDay: number;
  /** SHOPS_CALLS_PER_MONTH: a customer's calls in the last 30 days. */
  perMonth: number;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * A vehicle as the owner reads it: "2019 Honda CR-V EX", by the vehicles list's own name (carName),
 * so a make the VIN decoder stored in capitals reads as on the Vehicles view.
 */
export function vehicleName(vehicle: ShopVehicle): string {
  return carName({ ...vehicle, trim: vehicle.trim === "" ? null : vehicle.trim });
}

/** The keys of the texts this part records, each from what it answers. */
export const shopKeys = {
  results: (searchKey: string) => idempotencyKey("shop.search.text", searchKey),
  question: (askKey: string) => idempotencyKey("shop.ask.question", askKey),
  answer: (eventId: string) => idempotencyKey("shop.ask.answer", eventId),
  refused: (callId: string) => idempotencyKey("shop.call.refused", callId),
  told: (callId: string) => idempotencyKey("shop.call.told", callId),
};

/** What a stored call's facts are, for step 3's caller to read before it dials (callFacts). */
export interface CallFacts {
  callId: string;
  customerId: string;
  shopId: string;
  phone: string;
  /** Whether the number was printed on the shop's own site when the call was approved. */
  phoneConfirmed: boolean;
  /** The shop list's marks now: a "do not call", a wrong number, closed for good. */
  shopAskedNotToCall: boolean;
  shopNumberBad: boolean;
  state: CallRow["state"];
}

// Step 4: owner agent. What the store asks, as the owner and in its own transaction, once a call's
// outcome is first recorded (docs/owner-agent.md, "The yearly tally").
export type AfterOutcome = (
  tx: Tx,
  call: CallRow,
  outcome: ShopCallOutcome,
  now: Date,
) => Promise<unknown>;

export class ShopStore {
  constructor(
    private readonly deps: {
      db: Db;
      outbox: Outbox;
      clock: Clock;
      // Step 4: owner agent.
      afterOutcome?: AfterOutcome | undefined;
      /**
       * What the customer's plan allows now, asked again when a call from the thread is claimed for
       * placing: shop calls at all (members only), and car work on the call's vehicle. Left out,
       * both are yes.
       */
      entitled?:
        | {
            mayUse: (tx: Tx, customerId: string) => Promise<boolean>;
            coveredCar: (tx: Tx, customerId: string, carId: string) => Promise<boolean>;
          }
        | undefined;
    },
  ) {}

  /** Takes the customer's lock and renews a run's claim, the start of every write here. */
  private async hold(tx: Tx, customerId: string, claim: Claim | undefined): Promise<void> {
    await lockCustomer(tx, customerId);
    if (claim) {
      await renewClaimForBuyer(tx, customerId, claim);
    }
  }

  /** Records a text to the customer, approved, under a key; the caller dispatches it. */
  private async text(
    tx: Tx,
    input: {
      customerId: string;
      conversationId: string;
      key: string;
      body: string;
      runId?: string | undefined;
      reason: string;
      shopCards?: { searchId: string } | undefined;
    },
  ): Promise<ActionRow> {
    const { action } = await this.deps.outbox.record(tx, {
      customerId: input.customerId,
      runId: input.runId,
      kind: "message.send",
      idempotencyKey: input.key,
      payload: {
        conversationId: input.conversationId,
        body: input.body,
        ...(input.shopCards ? { shopCards: input.shopCards } : {}),
      },
      status: "approved",
      grant: allowMessageToCustomer(input.reason),
    });
    return action;
  }

  // --- Searches ---

  /**
   * Starts a search, or finds the one this key started: a row on the day's ledger and the
   * customer's search, both "asking", written before anything is asked so the caps hold across
   * workers. A key that already has a search is never asked again.
   */
  async startSearch(input: {
    customerId: string;
    claim?: Claim | undefined;
    searchKey: string;
    carId: string | null;
    vehicle: ShopVehicle;
    job: string;
    zip: string;
    caps: SearchCaps;
  }): Promise<
    | {
        kind: "earlier";
        search: SearchRow;
        text: ActionRow | undefined;
        names: Map<string, string>;
      }
    | { kind: "capped"; which: "daily" | "spend" | "customer" }
    | { kind: "started"; searchId: string; lookupId: string }
  > {
    return systemRun(this.deps.db, async (tx) => {
      await this.hold(tx, input.customerId, input.claim);
      const [earlier] = await tx
        .select()
        .from(shopSearches)
        .where(
          and(
            eq(shopSearches.customerId, input.customerId),
            eq(shopSearches.searchKey, input.searchKey),
          ),
        )
        .limit(1);
      if (earlier) {
        const ids = earlier.shown.map((shown) => shown.shopId);
        const named =
          ids.length > 0
            ? await tx
                .select({ id: shops.id, name: shops.name })
                .from(shops)
                .where(inArray(shops.id, ids))
            : [];
        return {
          kind: "earlier" as const,
          search: earlier,
          text: await this.deps.outbox.findByKey(tx, shopKeys.results(input.searchKey)),
          names: new Map(named.map((row) => [row.id, row.name])),
        };
      }
      const now = this.deps.clock.now();
      const since = new Date(now.getTime() - DAY_MS);
      // Every worker's searches are counted under one lock of the ledger's, so two at once cannot
      // both take the last place.
      await lockKey(tx, "shop_lookups");
      const [day] = await tx
        .select({
          n: count(),
          spent: sum(
            sql`coalesce(${shopLookups.costMicros}, ${input.caps.unknownCostMicros ?? 0})`,
          ),
        })
        .from(shopLookups)
        .where(gte(shopLookups.at, since));
      if ((day?.n ?? 0) >= input.caps.dailyMax) {
        return { kind: "capped" as const, which: "daily" as const };
      }
      if (Number(day?.spent ?? 0) >= input.caps.dailySpendMicros) {
        return { kind: "capped" as const, which: "spend" as const };
      }
      const [mine] = await tx
        .select({ n: count() })
        .from(shopSearches)
        .where(
          and(eq(shopSearches.customerId, input.customerId), gte(shopSearches.createdAt, since)),
        );
      if ((mine?.n ?? 0) >= input.caps.perCustomerDay) {
        return { kind: "capped" as const, which: "customer" as const };
      }
      const [lookup] = await tx
        .insert(shopLookups)
        .values({ at: now, state: "asking" })
        .returning({ id: shopLookups.id });
      const [search] = await tx
        .insert(shopSearches)
        .values({
          customerId: input.customerId,
          searchKey: input.searchKey,
          state: "asking",
          carId: input.carId,
          modelYear: input.vehicle.modelYear,
          make: input.vehicle.make,
          model: input.vehicle.model,
          trim: input.vehicle.trim,
          job: input.job,
          zip: input.zip,
          createdAt: now,
        })
        .returning({ id: shopSearches.id });
      if (!lookup || !search) {
        throw new Error("a shop search could not be started");
      }
      return { kind: "started" as const, searchId: search.id, lookupId: lookup.id };
    });
  }

  /**
   * Stores what a search found, as the owner: each checked shop on the shared list (a shop already
   * there keeps its "do not call", its wrong number and its closing, which are left out), the
   * search's shops in their places, its left-out reasons and its cost, and, when a thread is given,
   * the text that carries the cards (or says none was found), recorded under the search's key.
   */
  async finishSearch(input: {
    customerId: string;
    claim?: Claim | undefined;
    searchId: string;
    searchKey: string;
    lookupId: string;
    kept: readonly CheckedShop[];
    leftOut: readonly LeftOut[];
    costMicros: number | null;
    text?: { conversationId: string; runId?: string | undefined } | undefined;
  }): Promise<{ shown: (ShopShown & { name: string })[]; text: ActionRow | undefined }> {
    return systemRun(this.deps.db, async (tx) => {
      await this.hold(tx, input.customerId, input.claim);
      const now = this.deps.clock.now();
      const [search] = await tx
        .select()
        .from(shopSearches)
        .where(
          and(eq(shopSearches.id, input.searchId), eq(shopSearches.customerId, input.customerId)),
        )
        .limit(1);
      if (!search) {
        throw new Error("a shop search to finish was not found");
      }
      const leftOut = [...input.leftOut];
      const shown: (ShopShown & { name: string })[] = [];
      for (const shop of input.kept) {
        const row = await this.putShop(tx, shop, now);
        if (row.askedNotToCallAt) {
          leftOut.push("do_not_call");
          continue;
        }
        if (row.phoneBadAt) {
          leftOut.push("wrong_number");
          continue;
        }
        if (row.closedAt) {
          leftOut.push("closed");
          continue;
        }
        if (shown.some((one) => one.shopId === row.id)) {
          leftOut.push("duplicate");
          continue;
        }
        shown.push({
          shopId: row.id,
          place: shown.length + 1,
          miles: shop.miles,
          link: (row.website ?? row.sourceUrl) as string,
          name: row.name,
        });
      }
      if (search.state === "asking") {
        await tx
          .update(shopSearches)
          .set({
            state: "done",
            shown: shown.map(({ name: _name, ...rest }) => rest),
            leftOut,
            costMicros: input.costMicros,
            settledAt: now,
          })
          .where(eq(shopSearches.id, search.id));
        await tx
          .update(shopLookups)
          .set({ state: "ok", costMicros: input.costMicros })
          .where(eq(shopLookups.id, input.lookupId));
      }
      let text: ActionRow | undefined;
      if (input.text) {
        const vehicle = vehicleName(search);
        text = await this.text(tx, {
          customerId: input.customerId,
          conversationId: input.text.conversationId,
          runId: input.text.runId,
          key: shopKeys.results(input.searchKey),
          body:
            shown.length > 0
              ? SHOP_WORDS.resultsIntro(shown.length, vehicle, search.job, search.zip)
              : SHOP_WORDS.noneFound(search.zip),
          reason: "the repair shops a search the customer asked for found",
          shopCards: shown.length > 0 ? { searchId: search.id } : undefined,
        });
      }
      return { shown, text };
    });
  }

  /** Records a search that failed, its cost when known, and the text that says so when a thread is given. */
  async failSearch(input: {
    customerId: string;
    claim?: Claim | undefined;
    searchId: string;
    searchKey: string;
    /** Null when the ledger's row is not known (a search a crash left asking). */
    lookupId: string | null;
    failure: string;
    costMicros: number | null;
    text?: { conversationId: string; runId?: string | undefined } | undefined;
  }): Promise<ActionRow | undefined> {
    return systemRun(this.deps.db, async (tx) => {
      await this.hold(tx, input.customerId, input.claim);
      const now = this.deps.clock.now();
      await tx
        .update(shopSearches)
        .set({
          state: "failed",
          failure: input.failure,
          costMicros: input.costMicros,
          settledAt: now,
        })
        .where(
          and(
            eq(shopSearches.id, input.searchId),
            eq(shopSearches.customerId, input.customerId),
            eq(shopSearches.state, "asking"),
          ),
        );
      if (input.lookupId) {
        await tx
          .update(shopLookups)
          .set({ state: "failed", costMicros: input.costMicros })
          .where(eq(shopLookups.id, input.lookupId));
      }
      if (!input.text) {
        return undefined;
      }
      return this.text(tx, {
        customerId: input.customerId,
        conversationId: input.text.conversationId,
        runId: input.text.runId,
        key: shopKeys.results(input.searchKey),
        body: SHOP_WORDS.searchFailed,
        reason: "the fixed answer that a shop search the customer asked for failed",
      });
    });
  }

  /**
   * Puts a checked shop on the shared list by its number, or brings the row there up to date. What
   * holds for every customer is never undone here: a "do not call", a wrong number, a closing.
   * A number once confirmed on the shop's own site stays confirmed only while the search names the
   * same site (by host): a number found again under another site, or none, takes this search's own
   * check, so a new name or site is never shown as checked on a site that was not read for it.
   * Hours from a page replace any; default hours replace only default hours.
   */
  private async putShop(tx: Tx, shop: CheckedShop, now: Date): Promise<ShopRow> {
    const confirmed = shop.siteState === "confirmed" ? now : null;
    const sameSite = sql`(${siteHost(sql`excluded.website`)} = ${siteHost(sql`${shops.website}`)})`;
    const [row] = await tx
      .insert(shops)
      .values({
        name: shop.name,
        street: shop.street,
        city: shop.city,
        zip: shop.zip,
        phone: shop.phone,
        phoneConfirmedAt: confirmed,
        website: shop.website,
        sourceUrl: shop.sourceUrl,
        kind: shop.kind,
        siteState: shop.siteState,
        hours: shop.hours,
        hoursSource: shop.hoursSource,
        timeZone: shop.timeZone,
        checkedAt: now,
      })
      .onConflictDoUpdate({
        target: shops.phone,
        set: {
          name: shop.name,
          street: sql`coalesce(excluded.street, ${shops.street})`,
          city: sql`coalesce(excluded.city, ${shops.city})`,
          zip: sql`coalesce(excluded.zip, ${shops.zip})`,
          website: sql`coalesce(excluded.website, ${shops.website})`,
          sourceUrl: sql`coalesce(excluded.source_url, ${shops.sourceUrl})`,
          kind: shop.kind,
          phoneConfirmedAt: sql`case when ${sameSite} is true then coalesce(${shops.phoneConfirmedAt}, excluded.phone_confirmed_at) else excluded.phone_confirmed_at end`,
          siteState: sql`case when ${sameSite} is true and ${shops.phoneConfirmedAt} is not null and excluded.site_state <> 'confirmed' then 'confirmed' else excluded.site_state end`,
          hours: sql`case when excluded.hours_source = 'page' or ${shops.hoursSource} = 'default' then excluded.hours else ${shops.hours} end`,
          hoursSource: sql`case when excluded.hours_source = 'page' or ${shops.hoursSource} = 'default' then excluded.hours_source else ${shops.hoursSource} end`,
          timeZone: shop.timeZone,
          checkedAt: now,
        },
      })
      .returning();
    if (!row) {
      throw new Error("a shop could not be put on the list");
    }
    return row;
  }

  /** The customer's last answered search, read as the owner. */
  async lastSearch(tx: Tx, customerId: string): Promise<SearchRow | undefined> {
    const [row] = await tx
      .select()
      .from(shopSearches)
      .where(and(eq(shopSearches.customerId, customerId), eq(shopSearches.state, "done")))
      .orderBy(sql`${shopSearches.createdAt} desc`)
      .limit(1);
    return row;
  }

  // --- The question that asks to approve calls ---

  /**
   * What a question shows, from the stored rows as they are now: the shops' names and numbers and
   * marks, the purpose, the vehicle and the job. Its digest is stored with the question and asked
   * again at the YES and at each call's placing; any change voids the approval.
   */
  private async askFacts(
    tx: Tx,
    input: {
      search: SearchRow;
      shopIds: readonly string[];
      purpose: ShopCallPurpose;
      firstName: string | null;
      // Step 4: owner agent. The owner's own time for a booking, part of what the question showed.
      bookWhen?: string | null | undefined;
    },
  ): Promise<{ digest: string; shops: ShopRow[] } | undefined> {
    const rows = await tx
      .select()
      .from(shops)
      .where(inArray(shops.id, [...input.shopIds]));
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ordered = input.shopIds.map((id) => byId.get(id));
    if (ordered.some((row) => row === undefined)) {
      return undefined;
    }
    const list = ordered as ShopRow[];
    const digest = sha256Hex(
      JSON.stringify({
        search: input.search.id,
        vehicle: vehicleName(input.search),
        job: input.search.job,
        purpose: input.purpose,
        firstName: input.firstName,
        // Step 4: owner agent. Only when set, so a question without one keeps its digest.
        ...(input.bookWhen ? { bookWhen: input.bookWhen } : {}),
        shops: list.map((row) => ({
          id: row.id,
          name: row.name,
          phone: row.phone,
          doNotCall: row.askedNotToCallAt !== null,
          bad: row.phoneBadAt !== null,
          closed: row.closedAt !== null,
        })),
      }),
    );
    return { digest, shops: list };
  }

  /**
   * Whether another question that a whole-message YES answers is open for the customer: a Buying
   * Pass's end question, a dealer email waiting for their YES, or "did the deal fall through?".
   * Their gates come before this part's and take a YES while their question is open, so this part
   * asks only when none is (docs/shops.md, "How a YES finds its question").
   */
  private async otherQuestionOpen(tx: Tx, customerId: string): Promise<boolean> {
    const [end] = await tx
      .select({ id: passes.id })
      .from(passes)
      .where(and(eq(passes.customerId, customerId), isNotNull(passes.endAskedReason)))
      .limit(1);
    if (end) {
      return true;
    }
    const [reply] = await tx
      .select({ id: dealerReplyAsks.id })
      .from(dealerReplyAsks)
      .where(and(eq(dealerReplyAsks.customerId, customerId), eq(dealerReplyAsks.state, "waiting")))
      .limit(1);
    if (reply) {
      return true;
    }
    const [fell] = await tx
      .select({ id: passAcceptances.id })
      .from(passAcceptances)
      .where(
        and(
          eq(passAcceptances.customerId, customerId),
          isNotNull(passAcceptances.fellQuestionActionId),
        ),
      )
      .limit(1);
    return fell !== undefined;
  }

  /** A customer's calls since a moment that were not refused, for the caps. */
  private async callsSince(tx: Tx, customerId: string, since: Date): Promise<number> {
    const [row] = await tx
      .select({ n: count() })
      .from(shopCalls)
      .where(
        and(
          eq(shopCalls.customerId, customerId),
          gte(shopCalls.createdAt, since),
          ne(shopCalls.state, "refused"),
        ),
      );
    return row?.n ?? 0;
  }

  /** Whether `adding` more calls would pass either cap. */
  private async overCaps(tx: Tx, customerId: string, adding: number, caps: CallCaps, now: Date) {
    const day = await this.callsSince(tx, customerId, new Date(now.getTime() - DAY_MS));
    const month = await this.callsSince(tx, customerId, new Date(now.getTime() - 30 * DAY_MS));
    return day + adding > caps.perDay || month + adding > caps.perMonth;
  }

  /**
   * Records the one fixed question that asks the customer to approve calls to shops of their last
   * search, and its text, as the owner. Refused when the shops are not that search's, while another
   * YES question is open, or when the calls would pass a cap. A newer question voids the one that
   * waited. The same key records once.
   */
  async recordAsk(input: {
    customerId: string;
    claim?: Claim | undefined;
    runId?: string | undefined;
    conversationId: string;
    askKey: string;
    shopIds: readonly string[];
    purpose: ShopCallPurpose;
    caps: CallCaps;
    // Step 4: owner agent. The time the owner named, for purpose book only (src/owner-agent/).
    bookWhen?: string | null | undefined;
  }): Promise<
    | { kind: "asked"; question: ActionRow }
    | {
        kind: "refused";
        why: "no_search" | "not_shown" | "other_question" | "capped" | "not_callable";
      }
  > {
    return systemRun(this.deps.db, async (tx) => {
      await this.hold(tx, input.customerId, input.claim);
      const [earlier] = await tx
        .select()
        .from(shopCallAsks)
        .where(
          and(eq(shopCallAsks.customerId, input.customerId), eq(shopCallAsks.askKey, input.askKey)),
        )
        .limit(1);
      const already = earlier?.questionActionId
        ? await actionById(tx, input.customerId, earlier.questionActionId)
        : undefined;
      if (already) {
        return { kind: "asked" as const, question: already };
      }
      const search = await this.lastSearch(tx, input.customerId);
      if (!search) {
        return { kind: "refused" as const, why: "no_search" as const };
      }
      const shownIds = new Set(search.shown.map((shown) => shown.shopId));
      if (input.shopIds.some((id) => !shownIds.has(id))) {
        return { kind: "refused" as const, why: "not_shown" as const };
      }
      if (await this.otherQuestionOpen(tx, input.customerId)) {
        return { kind: "refused" as const, why: "other_question" as const };
      }
      const now = this.deps.clock.now();
      if (await this.overCaps(tx, input.customerId, input.shopIds.length, input.caps, now)) {
        return { kind: "refused" as const, why: "capped" as const };
      }
      const facts = await this.askFacts(tx, {
        search,
        shopIds: input.shopIds,
        purpose: input.purpose,
        firstName: null,
        // Step 4: owner agent.
        bookWhen: input.bookWhen ?? null,
      });
      if (
        !facts ||
        facts.shops.some((row) => row.askedNotToCallAt || row.phoneBadAt || row.closedAt)
      ) {
        return { kind: "refused" as const, why: "not_callable" as const };
      }
      await tx
        .update(shopCallAsks)
        .set({ state: "void", settledAt: now })
        .where(
          and(eq(shopCallAsks.customerId, input.customerId), eq(shopCallAsks.state, "waiting")),
        );
      const [ask] = await tx
        .insert(shopCallAsks)
        .values({
          customerId: input.customerId,
          searchId: search.id,
          conversationId: input.conversationId,
          askKey: input.askKey,
          shopIds: [...input.shopIds],
          purpose: input.purpose,
          firstName: null,
          digest: facts.digest,
          createdAt: now,
          // Step 4: owner agent.
          bookWhen: input.bookWhen ?? null,
        })
        .returning();
      if (!ask) {
        throw new Error("a question to approve calls could not be stored");
      }
      const question = await this.text(tx, {
        customerId: input.customerId,
        conversationId: input.conversationId,
        runId: input.runId,
        key: shopKeys.question(input.askKey),
        body: SHOP_WORDS.callQuestion({
          shops: facts.shops,
          purpose: input.purpose,
          vehicle: vehicleName(search),
          job: search.job,
          // Step 4: owner agent.
          when: input.bookWhen ?? null,
        }),
        reason: "the fixed question that asks the customer to approve calls to repair shops",
      });
      await tx
        .update(shopCallAsks)
        .set({ questionActionId: question.id })
        .where(eq(shopCallAsks.id, ask.id));
      return { kind: "asked" as const, question };
    });
  }

  /**
   * The customer's whole-message YES or NO, when it answers this part's question (docs/shops.md,
   * "The approval"): a question that waits and was sent, not past SHOPS_APPROVAL_HOURS, with the
   * text sent at or after it and no other text of ours between. A YES or NO that does not directly
   * follow it is answered by sending the question again in full, and nothing is approved. A YES is
   * checked again against what the question showed (its digest), the caps and each shop's marks;
   * then a call is stored for each shop with a window inside its hours, approved and not placed.
   * Asked again for the same event, it finds its own answer and the calls it approved.
   */
  async answer(input: {
    customerId: string;
    eventId: string;
    claim?: Claim | undefined;
    conversationId: string;
    yes: boolean;
    approvalHours: number;
    caps: CallCaps;
    /** Whether the customer may use shop calls now (members only). */
    mayUse: (tx: Tx, customerId: string) => Promise<boolean>;
    /** Whether the customer's plan covers the search's vehicle for car work now. */
    coveredCar: (tx: Tx, customerId: string, carId: string) => Promise<boolean>;
  }): Promise<{ kind: "not_ours" } | { kind: "answered"; send: ActionRow[]; calls: string[] }> {
    return systemRun(this.deps.db, async (tx) => {
      await this.hold(tx, input.customerId, input.claim);
      const key = shopKeys.answer(input.eventId);
      const answered = await this.deps.outbox.findByKey(tx, key);
      if (answered) {
        const calls = await tx
          .select({ id: shopCalls.id })
          .from(shopCalls)
          .innerJoin(shopCallAsks, eq(shopCalls.askId, shopCallAsks.id))
          .where(
            and(
              eq(shopCallAsks.customerId, input.customerId),
              eq(shopCallAsks.answerEventId, input.eventId),
              eq(shopCalls.state, "approved"),
            ),
          );
        return { kind: "answered" as const, send: [answered], calls: calls.map((call) => call.id) };
      }
      const [ask] = await tx
        .select()
        .from(shopCallAsks)
        .where(
          and(eq(shopCallAsks.customerId, input.customerId), eq(shopCallAsks.state, "waiting")),
        )
        .limit(1);
      const question = ask?.questionActionId
        ? await actionById(tx, input.customerId, ask.questionActionId)
        : undefined;
      if (!ask || question?.status !== "sent" || !question.sentAt) {
        return { kind: "not_ours" as const };
      }
      const now = this.deps.clock.now();
      const settle = (state: ShopCallAskState) =>
        tx
          .update(shopCallAsks)
          .set({
            state,
            settledAt: now,
            ...(state === "yes" || state === "no" ? { answerEventId: input.eventId } : {}),
          })
          .where(eq(shopCallAsks.id, ask.id));
      if (now.getTime() - question.sentAt.getTime() >= input.approvalHours * 3_600_000) {
        await settle("lapsed");
        return { kind: "not_ours" as const };
      }
      if (!(await input.mayUse(tx, input.customerId))) {
        // Not a member now: the members' gate after this one answers them.
        return { kind: "not_ours" as const };
      }
      const record = (body: string) =>
        this.text(tx, {
          customerId: input.customerId,
          conversationId: input.conversationId,
          key,
          body,
          reason: "the fixed answer to the customer's word on calls to repair shops",
        });
      const at = await textTime(tx, input);
      if (!(await directlyAfter(tx, input.customerId, at, question))) {
        // Never approved on a guess: the question goes again in full, and is the one to answer.
        const again = await record(
          (question.payload as { body?: string }).body ?? SHOP_WORDS.changed,
        );
        await tx
          .update(shopCallAsks)
          .set({ questionActionId: again.id })
          .where(eq(shopCallAsks.id, ask.id));
        return { kind: "answered" as const, send: [again], calls: [] };
      }
      if (!input.yes) {
        await settle("no");
        return { kind: "answered" as const, send: [await record(SHOP_WORDS.no)], calls: [] };
      }
      const [search] = await tx
        .select()
        .from(shopSearches)
        .where(
          and(eq(shopSearches.id, ask.searchId), eq(shopSearches.customerId, input.customerId)),
        )
        .limit(1);
      const facts = search
        ? await this.askFacts(tx, {
            search,
            shopIds: ask.shopIds,
            purpose: ask.purpose,
            firstName: ask.firstName,
            // Step 4: owner agent.
            bookWhen: ask.bookWhen,
          })
        : undefined;
      if (!search || !facts || facts.digest !== ask.digest) {
        await settle("void");
        return { kind: "answered" as const, send: [await record(SHOP_WORDS.changed)], calls: [] };
      }
      // The plan may have changed since the question (Family to Plus, a vehicle chosen off): a
      // vehicle the plan no longer covers gets no calls.
      if (search.carId !== null && !(await input.coveredCar(tx, input.customerId, search.carId))) {
        await settle("void");
        return {
          kind: "answered" as const,
          send: [await record(SHOP_WORDS.notCovered(vehicleName(search)))],
          calls: [],
        };
      }
      if (await this.overCaps(tx, input.customerId, ask.shopIds.length, input.caps, now)) {
        await settle("void");
        return {
          kind: "answered" as const,
          send: [await record(SHOP_WORDS.capReached)],
          calls: [],
        };
      }
      const lines: string[] = [];
      const approved: { shop: ShopRow; window: { notBefore: Date; notAfter: Date } }[] = [];
      for (const shop of facts.shops) {
        const window = callWindow(shop.hours, shop.timeZone, now);
        if (!window) {
          lines.push(SHOP_WORDS.noWindow(shop.name));
          continue;
        }
        approved.push({ shop, window });
      }
      const calls: string[] = [];
      for (const { shop, window } of approved) {
        const [call] = await tx
          .insert(shopCalls)
          .values({
            customerId: input.customerId,
            origin: TEXT_ORIGIN,
            askId: ask.id,
            shopId: shop.id,
            purpose: ask.purpose,
            phone: shop.phone,
            phoneConfirmed: shop.phoneConfirmedAt !== null,
            // Step 4: owner agent. The port has no field for a time, so the owner's own words for
            // one travel in the job the caller reads (docs/owner-agent.md, "Booking a time").
            job: jobWithTime(search.job, ask.bookWhen),
            modelYear: search.modelYear,
            make: search.make,
            model: search.model,
            trim: search.trim,
            mileage: null,
            firstName: ask.firstName,
            notBefore: window.notBefore,
            notAfter: window.notAfter,
            state: "approved",
            createdAt: now,
          })
          .returning({ id: shopCalls.id });
        if (call) {
          calls.push(call.id);
        }
      }
      await settle("yes");
      const body = [...(calls.length > 0 ? [SHOP_WORDS.yes(calls.length)] : []), ...lines].join(
        "\n",
      );
      return { kind: "answered" as const, send: [await record(body)], calls };
    });
  }

  /**
   * Approves calls asked for by another part of the app (the repair job, by its origin), for shops
   * on the list: each one not marked "do not call", wrong or closed, inside the caps, with a window
   * inside its hours. That part's own approval is its own; this records the calls, approved and not
   * placed. Says which shops were left out and why.
   */
  async approveFor(input: {
    customerId: string;
    origin: string;
    originRef: string | null;
    shopIds: readonly string[];
    purpose: ShopCallPurpose;
    vehicle: ShopVehicle & { mileage: number | null };
    job: string;
    caps: CallCaps;
  }): Promise<
    | {
        kind: "approved";
        calls: { callId: string; shopId: string }[];
        skipped: { shopId: string; why: "not_callable" | "no_window" | "unknown_shop" }[];
      }
    | { kind: "capped" }
  > {
    if (input.origin === TEXT_ORIGIN || !/^[a-z_]{1,40}$/.test(input.origin)) {
      throw new Error("another part's calls need an origin of its own");
    }
    return systemRun(this.deps.db, async (tx) => {
      await this.hold(tx, input.customerId, undefined);
      // Step 4: the repair job. Another part's approval may arrive twice (a press sent again):
      // under the customer's lock, the calls stored for the same origin and reference are its
      // answer, and nothing more is stored or counted against the caps.
      if (input.originRef !== null) {
        const earlier = await tx
          .select({ callId: shopCalls.id, shopId: shopCalls.shopId })
          .from(shopCalls)
          .where(
            and(
              eq(shopCalls.customerId, input.customerId),
              eq(shopCalls.origin, input.origin),
              eq(shopCalls.originRef, input.originRef),
            ),
          );
        if (earlier.length > 0) {
          return { kind: "approved" as const, calls: earlier, skipped: [] };
        }
      }
      const now = this.deps.clock.now();
      if (await this.overCaps(tx, input.customerId, input.shopIds.length, input.caps, now)) {
        return { kind: "capped" as const };
      }
      const rows = await tx
        .select()
        .from(shops)
        .where(inArray(shops.id, [...input.shopIds]));
      const byId = new Map(rows.map((row) => [row.id, row]));
      const calls: { callId: string; shopId: string }[] = [];
      const skipped: { shopId: string; why: "not_callable" | "no_window" | "unknown_shop" }[] = [];
      for (const shopId of input.shopIds) {
        const shop = byId.get(shopId);
        if (!shop) {
          skipped.push({ shopId, why: "unknown_shop" });
          continue;
        }
        if (shop.askedNotToCallAt || shop.phoneBadAt || shop.closedAt) {
          skipped.push({ shopId, why: "not_callable" });
          continue;
        }
        const window = callWindow(shop.hours, shop.timeZone, now);
        if (!window) {
          skipped.push({ shopId, why: "no_window" });
          continue;
        }
        const [call] = await tx
          .insert(shopCalls)
          .values({
            customerId: input.customerId,
            origin: input.origin,
            originRef: input.originRef,
            shopId,
            purpose: input.purpose,
            phone: shop.phone,
            phoneConfirmed: shop.phoneConfirmedAt !== null,
            job: input.job,
            modelYear: input.vehicle.modelYear,
            make: input.vehicle.make,
            model: input.vehicle.model,
            trim: input.vehicle.trim,
            mileage: input.vehicle.mileage,
            firstName: null,
            notBefore: window.notBefore,
            notAfter: window.notAfter,
            state: "approved",
            createdAt: now,
          })
          .returning({ id: shopCalls.id });
        if (call) {
          calls.push({ callId: call.id, shopId });
        }
      }
      return { kind: "approved" as const, calls, skipped };
    });
  }

  // --- Step 4: the repair job (src/repair-jobs/shops-work.ts). ---

  /** Each shop's number, town and ZIP on the list, as a repair job's page shows them for approval. */
  async contactsOf(
    shopIds: readonly string[],
  ): Promise<Map<string, { phone: string; city: string | null; zip: string | null }>> {
    if (shopIds.length === 0) {
      return new Map();
    }
    const rows = await systemRun(this.deps.db, (tx) =>
      tx
        .select({ id: shops.id, phone: shops.phone, city: shops.city, zip: shops.zip })
        .from(shops)
        .where(inArray(shops.id, [...shopIds])),
    );
    return new Map(rows.map(({ id, ...contact }) => [id, contact]));
  }

  /** The calls another part stored under its origin and reference, with each one's state. */
  async callsOfOrigin(
    origin: string,
    originRef: string,
  ): Promise<{ callId: string; shopId: string; state: string }[]> {
    return systemRun(this.deps.db, (tx) =>
      tx
        .select({ callId: shopCalls.id, shopId: shopCalls.shopId, state: shopCalls.state })
        .from(shopCalls)
        .where(and(eq(shopCalls.origin, origin), eq(shopCalls.originRef, originRef))),
    );
  }

  /**
   * Refuses every call another part stored under its origin and reference that is approved and not
   * yet handed to the caller, as "changed", under each customer's lock: that part's approval no
   * longer holds (a repair job canceled or ended between its approval and its placing). A call
   * already placing, placed, refused or done is left as it is. No text: another part's calls are
   * told by that part. Answers the calls it refused.
   */
  async refuseOrigin(origin: string, originRef: string): Promise<string[]> {
    if (origin === TEXT_ORIGIN || !/^[a-z_]{1,40}$/.test(origin)) {
      throw new Error("another part's calls need an origin of its own");
    }
    return systemRun(this.deps.db, async (tx) => {
      const owners = await tx
        .selectDistinct({ customerId: shopCalls.customerId })
        .from(shopCalls)
        .where(and(eq(shopCalls.origin, origin), eq(shopCalls.originRef, originRef)));
      for (const { customerId } of owners.sort((a, b) =>
        a.customerId.localeCompare(b.customerId),
      )) {
        await this.hold(tx, customerId, undefined);
      }
      const refused = await tx
        .update(shopCalls)
        .set({ state: "refused", refusal: "changed" })
        .where(
          and(
            eq(shopCalls.origin, origin),
            eq(shopCalls.originRef, originRef),
            eq(shopCalls.state, "approved"),
          ),
        )
        .returning({ id: shopCalls.id });
      return refused.map((row) => row.id);
    });
  }

  // End of step 4: the repair job.

  // --- Calls ---

  /**
   * Claims an approved call for placing, once: approved becomes placing under the customer's lock,
   * after the shop's marks and, for a call from the thread, the question's digest are checked
   * again. A call in any other state is never placed again. What stops it is recorded as a refusal
   * of our own ("do_not_call" or "changed") with the text that tells the owner.
   */
  async claimCall(
    callId: string,
  ): Promise<
    | { kind: "place"; request: ShopCallRequest }
    | { kind: "stopped"; text: ActionRow | undefined; call: CallRow }
    | { kind: "not_placeable" }
  > {
    return systemRun(this.deps.db, async (tx) => {
      const [first] = await tx.select().from(shopCalls).where(eq(shopCalls.id, callId)).limit(1);
      if (!first) {
        return { kind: "not_placeable" as const };
      }
      await this.hold(tx, first.customerId, undefined);
      const [call] = await tx
        .select()
        .from(shopCalls)
        .where(and(eq(shopCalls.id, callId), eq(shopCalls.state, "approved")))
        .limit(1);
      if (!call) {
        return { kind: "not_placeable" as const };
      }
      const [shop] = await tx.select().from(shops).where(eq(shops.id, call.shopId)).limit(1);
      let stop: "do_not_call" | "changed" | "outside_window" | undefined;
      let body: string | undefined;
      if (!shop || shop.askedNotToCallAt) {
        stop = "do_not_call";
      } else if (shop.phoneBadAt || shop.closedAt || shop.phone !== call.phone) {
        stop = "changed";
      } else if (this.deps.clock.now().getTime() >= call.notAfter.getTime()) {
        // The caller refuses a time outside the window too; a call whose window has closed (a
        // placing put off past it) is never handed over.
        stop = "outside_window";
      } else if (call.askId) {
        const [ask] = await tx
          .select()
          .from(shopCallAsks)
          .where(eq(shopCallAsks.id, call.askId))
          .limit(1);
        const [search] = ask
          ? await tx.select().from(shopSearches).where(eq(shopSearches.id, ask.searchId)).limit(1)
          : [];
        const facts =
          ask && search
            ? await this.askFacts(tx, {
                search,
                shopIds: ask.shopIds,
                purpose: ask.purpose,
                firstName: ask.firstName,
                // Step 4: owner agent.
                bookWhen: ask.bookWhen,
              })
            : undefined;
        if (!ask || !facts || facts.digest !== ask.digest) {
          stop = "changed";
        } else if (call.origin === TEXT_ORIGIN && !(await this.stillEntitled(tx, call, search))) {
          // The plan changed after the YES (it ended, or no longer covers the vehicle): the call
          // the owner approved is not one their plan allows now.
          stop = "changed";
          body = SHOP_WORDS.notCovered(vehicleName(search as SearchRow));
        }
      }
      if (stop) {
        return {
          kind: "stopped" as const,
          ...(await this.refuseIn(tx, call, stop, shop, body)),
          call,
        };
      }
      await tx.update(shopCalls).set({ state: "placing" }).where(eq(shopCalls.id, call.id));
      return {
        kind: "place" as const,
        request: {
          callId: call.id,
          customerId: call.customerId,
          shopId: call.shopId,
          phoneE164: call.phone,
          purpose: call.purpose,
          vehicle: {
            year: call.modelYear,
            make: call.make,
            model: call.model,
            trim: call.trim,
            mileage: call.mileage,
          },
          job: call.job,
          firstName: call.firstName,
          window: {
            notBefore: call.notBefore.toISOString(),
            notAfter: call.notAfter.toISOString(),
          },
        },
      };
    });
  }

  /**
   * Whether the plan still allows a call from the thread at its placing: shop calls at all, and
   * car work on the vehicle of the call's search.
   */
  private async stillEntitled(tx: Tx, call: CallRow, search: SearchRow | undefined) {
    const entitled = this.deps.entitled;
    if (!entitled) {
      return true;
    }
    if (!(await entitled.mayUse(tx, call.customerId))) {
      return false;
    }
    return !search?.carId || entitled.coveredCar(tx, call.customerId, search.carId);
  }

  /** Marks a refusal on a call and, for a call from the thread, records the text that tells the owner. */
  private async refuseIn(
    tx: Tx,
    call: CallRow,
    refusal: ShopCallRefusal | "changed",
    shop: ShopRow | undefined,
    body?: string,
  ): Promise<{ text: ActionRow | undefined }> {
    await tx
      .update(shopCalls)
      .set({ state: "refused", refusal })
      .where(and(eq(shopCalls.id, call.id), isNull(shopCalls.outcomeKind)));
    const conversationId = await this.threadOf(tx, call);
    if (!conversationId) {
      return { text: undefined };
    }
    const text = await this.text(tx, {
      customerId: call.customerId,
      conversationId,
      key: shopKeys.refused(call.id),
      body:
        body ?? SHOP_WORDS.refused(refusal, { name: shop?.name ?? "The shop", phone: call.phone }),
      reason: "the fixed answer that a call the customer approved was not made",
    });
    return { text };
  }

  /** The thread a call from the customer's YES is told in; undefined for another part's call. */
  private async threadOf(tx: Tx, call: CallRow): Promise<string | undefined> {
    if (call.origin !== TEXT_ORIGIN || !call.askId) {
      return undefined;
    }
    const [ask] = await tx
      .select({ conversationId: shopCallAsks.conversationId })
      .from(shopCallAsks)
      .where(eq(shopCallAsks.id, call.askId))
      .limit(1);
    return ask?.conversationId;
  }

  /** What the caller answered a call it was handed: placed, or refused with its reason. */
  async afterPlace(
    callId: string,
    result: { accepted: true } | { accepted: false; refusal: ShopCallRefusal },
  ): Promise<{ text: ActionRow | undefined; call: CallRow | undefined }> {
    return systemRun(this.deps.db, async (tx) => {
      const [first] = await tx.select().from(shopCalls).where(eq(shopCalls.id, callId)).limit(1);
      if (!first) {
        return { text: undefined, call: undefined };
      }
      await this.hold(tx, first.customerId, undefined);
      const [call] = await tx
        .select()
        .from(shopCalls)
        .where(and(eq(shopCalls.id, callId), eq(shopCalls.state, "placing")))
        .limit(1);
      if (!call) {
        return { text: undefined, call: first };
      }
      if (result.accepted) {
        await tx
          .update(shopCalls)
          .set({ state: "placed", placedAt: this.deps.clock.now() })
          .where(eq(shopCalls.id, call.id));
        return { text: undefined, call };
      }
      const [shop] = await tx.select().from(shops).where(eq(shops.id, call.shopId)).limit(1);
      return { ...(await this.refuseIn(tx, call, result.refusal, shop)), call };
    });
  }

  /**
   * Records a call's outcome once, as the owner, with what it means for the shop list: a "do not
   * call" and a wrong number hold for every customer from then on. For a call from the thread, the
   * text that tells the owner is recorded in the same transaction; another part's call is handed
   * back for its own hook. A second outcome for the same call changes nothing (the database's
   * trigger refuses it too) and hands back the first one's text.
   */
  async recordOutcome(
    callId: string,
    outcome: ShopCallOutcome,
  ): Promise<
    | { kind: "unknown_call" }
    | { kind: "not_placed" }
    | { kind: "not_a_booking" }
    | { kind: "recorded" | "already"; call: CallRow; text: ActionRow | undefined }
  > {
    return systemRun(this.deps.db, async (tx) => {
      const [first] = await tx.select().from(shopCalls).where(eq(shopCalls.id, callId)).limit(1);
      if (!first) {
        return { kind: "unknown_call" as const };
      }
      await this.hold(tx, first.customerId, undefined);
      const [call] = await tx.select().from(shopCalls).where(eq(shopCalls.id, callId)).limit(1);
      if (!call) {
        return { kind: "unknown_call" as const };
      }
      if (call.outcomeKind !== null || call.state === "refused") {
        const told = call.toldActionId
          ? await actionById(tx, call.customerId, call.toldActionId)
          : undefined;
        return { kind: "already" as const, call, text: told };
      }
      // Only a call handed to the caller can have an outcome, and only a call to book can be
      // booked: anything else is a bad or forged report, and is never told or counted.
      if (call.state !== "placing" && call.state !== "placed") {
        return { kind: "not_placed" as const };
      }
      if (outcome.kind === "booked" && call.purpose !== "book") {
        return { kind: "not_a_booking" as const };
      }
      const now = this.deps.clock.now();
      await tx
        .update(shopCalls)
        .set({
          state: "done",
          outcomeKind: outcome.kind,
          outcome: outcome as unknown as Record<string, unknown>,
          outcomeAt: now,
        })
        .where(eq(shopCalls.id, call.id));
      await tx
        .update(shops)
        .set({
          callsCount: sql`${shops.callsCount} + 1`,
          lastOutcome: outcome.kind,
          lastOutcomeAt: now,
          ...(outcome.kind === "asked_not_to_call"
            ? {
                askedNotToCallAt: sql`coalesce(${shops.askedNotToCallAt}, ${now.toISOString()}::timestamptz)`,
              }
            : {}),
          ...(outcome.kind === "wrong_number"
            ? { phoneBadAt: sql`coalesce(${shops.phoneBadAt}, ${now.toISOString()}::timestamptz)` }
            : {}),
        })
        .where(eq(shops.id, call.shopId));
      // Step 4: owner agent. A booking's saving, written with the outcome or not at all.
      await this.deps.afterOutcome?.(tx, call, outcome, now);
      const conversationId = await this.threadOf(tx, call);
      const after = { ...call, state: "done" as const, outcomeKind: outcome.kind };
      if (!conversationId) {
        return { kind: "recorded" as const, call: after, text: undefined };
      }
      const [shop] = await tx
        .select({ name: shops.name, timeZone: shops.timeZone })
        .from(shops)
        .where(eq(shops.id, call.shopId))
        .limit(1);
      const text = await this.text(tx, {
        customerId: call.customerId,
        conversationId,
        key: shopKeys.told(call.id),
        body: outcomeWords(outcome, {
          name: shop?.name ?? "The shop",
          phone: call.phone,
          timeZone: shop?.timeZone ?? "America/New_York",
        }),
        reason: "what a call to a repair shop the customer approved came to",
      });
      await tx.update(shopCalls).set({ toldActionId: text.id }).where(eq(shopCalls.id, call.id));
      return { kind: "recorded" as const, call: { ...after, toldActionId: text.id }, text };
    });
  }

  /** A call's facts for step 3's caller, read as the owner: the number and what the list says now. */
  async callFacts(callId: string): Promise<CallFacts | undefined> {
    return systemRun(this.deps.db, async (tx) => {
      const [row] = await tx
        .select({ call: shopCalls, shop: shops })
        .from(shopCalls)
        .innerJoin(shops, eq(shops.id, shopCalls.shopId))
        .where(eq(shopCalls.id, callId))
        .limit(1);
      if (!row) {
        return undefined;
      }
      return {
        callId: row.call.id,
        customerId: row.call.customerId,
        shopId: row.shop.id,
        phone: row.call.phone,
        phoneConfirmed: row.call.phoneConfirmed,
        shopAskedNotToCall: row.shop.askedNotToCallAt !== null,
        shopNumberBad: row.shop.phoneBadAt !== null,
        state: row.call.state,
      };
    });
  }
}

/**
 * A shop's name as the list keeps it, read as the owner, for the voice engine's caller to say when
 * the call is answered (src/voice/shop-caller.ts). Undefined when the list has no such shop.
 */
export async function shopNameOf(db: Db, shopId: string): Promise<string | undefined> {
  return systemRun(db, async (tx) => {
    const [row] = await tx
      .select({ name: shops.name })
      .from(shops)
      .where(eq(shops.id, shopId))
      .limit(1);
    return row?.name;
  });
}

/**
 * The words that tell the owner what a call came to, every one fixed and every amount formatted by
 * code. A summary from the voice engine is outside content: quoted and labeled as the call's notes,
 * never said as Ambaron's own claim.
 */
export function outcomeWords(
  outcome: ShopCallOutcome,
  shop: { name: string; phone: string; timeZone: string },
): string {
  const notes = (summary: string) => {
    const quoted = quotableSummary(summary);
    return quoted === "" ? [] : [SHOP_WORDS.notes(quoted)];
  };
  switch (outcome.kind) {
    case "quoted": {
      const amount =
        outcome.amountCents !== null &&
        Number.isSafeInteger(outcome.amountCents) &&
        outcome.amountCents > 0 &&
        outcome.amountCents < 10_000_000
          ? outcome.amountCents
          : null;
      return [SHOP_WORDS.quoted(shop.name, amount), ...notes(outcome.summary)].join("\n");
    }
    case "booked": {
      const when = Date.parse(outcome.when);
      if (!Number.isFinite(when)) {
        return [SHOP_WORDS.quoted(shop.name, null), ...notes(outcome.summary)].join("\n");
      }
      return [
        SHOP_WORDS.booked(shop.name, bookedTime(new Date(when), shop.timeZone)),
        ...notes(outcome.summary),
      ].join("\n");
    }
    case "no_answer":
      return SHOP_WORDS.noAnswer(shop.name);
    case "voicemail":
      return SHOP_WORDS.voicemail(shop.name);
    case "busy":
      return SHOP_WORDS.busy(shop.name);
    case "wrong_number":
      return SHOP_WORDS.wrongNumber(shop.name);
    case "closed":
      return SHOP_WORDS.closed(shop.name);
    case "refused_ai":
      return SHOP_WORDS.refusedAi(shop.name, shop.phone);
    case "asked_not_to_call":
      return SHOP_WORDS.askedNotToCall(shop.name, shop.phone);
    case "failed":
      return SHOP_WORDS.failed(shop.name);
  }
}

/** A site's host in SQL, lower-cased and without "www.": null for no site or no host. */
function siteHost(url: SQL): SQL {
  return sql`regexp_replace(lower(substring(${url} from '^[A-Za-z][A-Za-z0-9+.-]*://(?:[^/?#@]*@)?([^/:?#]+)')), '^www[.]', '')`;
}

async function actionById(tx: Tx, customerId: string, id: string): Promise<ActionRow | undefined> {
  const [row] = await tx
    .select()
    .from(actions)
    .where(and(eq(actions.id, id), eq(actions.customerId, customerId)))
    .limit(1);
  return row;
}

/**
 * When the customer's text was sent, as far as the stored event says: the earlier of its receipt
 * and the provider's own sending time, which the texting adapter stores only for a text it delivers
 * late. The same reading as the dealer reply ask's (src/dealers/reply-asks.ts, textTime, private
 * there).
 */
async function textTime(
  tx: Tx,
  input: { customerId: string; eventId: string },
): Promise<Date | undefined> {
  const [event] = await tx
    .select({ receivedAt: events.receivedAt, payload: events.payload })
    .from(events)
    .where(and(eq(events.id, input.eventId), eq(events.customerId, input.customerId)))
    .limit(1);
  if (!event) {
    return undefined;
  }
  const said = event.payload.sentAt;
  const sentAt = typeof said === "string" ? Date.parse(said) : Number.NaN;
  return Number.isFinite(sentAt) && sentAt < event.receivedAt.getTime()
    ? new Date(sentAt)
    : event.receivedAt;
}

/**
 * Whether the customer's text directly follows the question: the question was sent and not reported
 * undelivered, the text was sent at or after it, and no other text of ours came between.
 */
async function directlyAfter(
  tx: Tx,
  customerId: string,
  at: Date | undefined,
  question: ActionRow,
): Promise<boolean> {
  const sentAt = question.status === "sent" ? question.sentAt : null;
  if (sentAt === null || question.undeliveredAt || !at) {
    return false;
  }
  return (
    at.getTime() >= sentAt.getTime() &&
    !(await anotherTextBetween(tx, customerId, question.id, sentAt, at))
  );
}
