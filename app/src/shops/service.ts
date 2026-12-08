// Repair shops and calls to them, as the rest of the app reaches them (docs/shops.md, "The
// service"). The API is kept small for the two callers it has: the owner's own texts (the tools in
// src/shops/tools.ts and the gate in src/shops/call-gate.ts) and the repair job of step 4, which
// the lead wires at merge.
//
//   findShops       a search for a vehicle, a job and a ZIP code, checked by code and stored; with
//                   a thread, its text of cards is recorded too.
//   askToCall       the one fixed question that asks the owner to approve calls (the thread only).
//   answer          the owner's YES or NO to it (the gate).
//   approveFor      calls another part approved by its own means, by its origin.
//   placeApproved   each approved call handed to the caller once.
//   results         the ShopCallResults the caller reports outcomes to; outcomes of another
//                   part's calls go to its hook, chosen by the call's origin.
//   callFacts       a call's number and the list's marks now, for step 3's caller to read.

import type { ActionRow, Outbox } from "../actions/outbox.js";
import type { ShopSettings } from "../config.js";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { type Claim, customerScope } from "../db/scope.js";
import type { ShopCaller, ShopCallOutcome, ShopCallPurpose, ShopCallRefusal } from "./caller.js";
import { checkShops, type LeftOut } from "./checks.js";
import { zipPlace } from "./distance.js";
import { defaultHours } from "./hours.js";
import { searchCostCeilingMicros } from "./searcher-openai.js";
import type { ShopSiteReader } from "./site-check.js";
import { type AfterOutcome, type CallFacts, type CallRow, ShopStore } from "./store.js";
import type { ShopSearcher, ShopSearchFailure, ShopVehicle } from "./types.js";
import { SHOP_SEARCH_FAILURES } from "./types.js";

/** What another part is told about its own calls, chosen by the call's origin. Idempotent by callId. */
export interface ShopCallHook {
  /** The caller, or this part's own check at placing, refused the call. */
  refused(call: CallRow, refusal: ShopCallRefusal | "changed"): Promise<void>;
  /** The call's outcome, once recorded; asked again when the caller reports it again. */
  outcome(call: CallRow, outcome: ShopCallOutcome): Promise<void>;
}

export interface ShopServiceDeps {
  db: Db;
  outbox: Outbox;
  clock: Clock;
  settings: ShopSettings;
  searcher: ShopSearcher;
  /** Left out, no shop's site is read and every number is stored unconfirmed. */
  siteReader?: ShopSiteReader | undefined;
  caller: ShopCaller;
  /** Whether the customer may use shop calls now (members only), asked inside a transaction. */
  mayUse: (tx: Tx, customerId: string) => Promise<boolean>;
  /**
   * Whether the customer's plan covers this saved vehicle for car work. A seam the vehicles'
   * coverage fills at merge; left out, every vehicle is covered.
   */
  coveredCar?: ((tx: Tx, customerId: string, carId: string) => Promise<boolean>) | undefined;
  /** Another part's hook for its own calls, by the origin it gave them. */
  hooks?: Record<string, ShopCallHook> | undefined;
  // Step 4: owner agent. Asked in the transaction that records a call's outcome, the first time
  // only, so the owner's savings are counted with a booking or not at all (docs/owner-agent.md,
  // "The yearly tally"). Left out, nothing more is written.
  afterOutcome?: AfterOutcome | undefined;
}

/** A shop a search showed, for the model and for another part. */
export interface ShownShop {
  shopId: string;
  place: number;
  name: string;
  miles: number | null;
  link: string;
}

export type FindOutcome =
  | { kind: "found"; shown: ShownShop[]; leftOut: LeftOut[]; text: ActionRow | undefined }
  | {
      kind: "failed";
      failure: ShopSearchFailure | "unfinished";
      code: number;
      text: ActionRow | undefined;
    }
  | { kind: "capped"; which: "daily" | "spend" | "customer" }
  | { kind: "no_zip" };

export class ShopService {
  readonly store: ShopStore;

  constructor(private readonly deps: ShopServiceDeps) {
    this.store = new ShopStore({
      db: deps.db,
      outbox: deps.outbox,
      clock: deps.clock,
      // Step 4: owner agent.
      afterOutcome: deps.afterOutcome,
      entitled: {
        mayUse: deps.mayUse,
        coveredCar: (tx, customerId, carId) => this.coveredCar(tx, customerId, carId),
      },
    });
    if (!defaultHours(deps.settings.SHOPS_DEFAULT_HOURS)) {
      throw new Error("SHOPS_DEFAULT_HOURS could not be read as a week of hours");
    }
  }

  /** The settings' caps on calls. */
  get callCaps() {
    return {
      perDay: this.deps.settings.SHOPS_CALLS_PER_DAY,
      perMonth: this.deps.settings.SHOPS_CALLS_PER_MONTH,
    };
  }

  /** Whether the customer's plan covers the vehicle for car work (the seam's default is yes). */
  coveredCar(tx: Tx, customerId: string, carId: string): Promise<boolean> {
    return this.deps.coveredCar
      ? this.deps.coveredCar(tx, customerId, carId)
      : Promise.resolve(true);
  }

  /** Whether the customer may use shop calls now. */
  mayUse(tx: Tx, customerId: string): Promise<boolean> {
    return this.deps.mayUse(tx, customerId);
  }

  /**
   * Finds shops for a vehicle, a job and a ZIP code: the day's caps checked and the search started
   * as the owner, the search asked outside any transaction, every shop checked by code and the
   * nearest kept, then stored. Keyed by `searchKey`, so a second try asks nobody: it finds the
   * first's answer, and a search a crash left asking is recorded as failed and never asked again.
   * With `text`, the text of cards (or that none was found, or that the search failed) is recorded
   * for the caller to dispatch.
   */
  async findShops(input: {
    customerId: string;
    claim?: Claim | undefined;
    searchKey: string;
    carId: string | null;
    vehicle: ShopVehicle;
    job: string;
    zip: string;
    text?: { conversationId: string; runId?: string | undefined } | undefined;
  }): Promise<FindOutcome> {
    const settings = this.deps.settings;
    const place = zipPlace(input.zip);
    if (!place) {
      return { kind: "no_zip" };
    }
    const started = await this.store.startSearch({
      customerId: input.customerId,
      claim: input.claim,
      searchKey: input.searchKey,
      carId: input.carId,
      vehicle: input.vehicle,
      job: input.job,
      zip: input.zip,
      caps: {
        dailyMax: settings.SHOPS_SEARCHES_DAILY_MAX,
        dailySpendMicros: settings.SHOPS_DAILY_SPEND_MICROS,
        perCustomerDay: settings.SHOPS_SEARCHES_PER_CUSTOMER_DAY,
        unknownCostMicros: searchCostCeilingMicros(
          settings.SHOPS_MODEL,
          settings.SHOPS_MAX_TOOL_CALLS,
        ),
      },
    });
    if (started.kind === "capped") {
      return started;
    }
    if (started.kind === "earlier") {
      const { search } = started;
      if (search.state === "done") {
        return {
          kind: "found",
          shown: search.shown.map((shown) => ({
            shopId: shown.shopId,
            place: shown.place,
            name: started.names.get(shown.shopId) ?? "",
            miles: shown.miles,
            link: shown.link,
          })),
          leftOut: search.leftOut as LeftOut[],
          text: started.text,
        };
      }
      if (search.state === "failed") {
        return { kind: "failed", failure: "unfinished", code: 0, text: started.text };
      }
      // Left asking by a try that ended before its answer was stored: never asked again.
      const text = await this.store.failSearch({
        customerId: input.customerId,
        claim: input.claim,
        searchId: search.id,
        searchKey: input.searchKey,
        lookupId: null,
        failure: "the search's try ended before its answer was stored",
        costMicros: null,
        text: input.text,
      });
      return { kind: "failed", failure: "unfinished", code: 0, text };
    }
    let outcome: Awaited<ReturnType<ShopSearcher["search"]>>;
    try {
      outcome = await this.deps.searcher.search({
        vehicle: input.vehicle,
        job: input.job,
        zip: input.zip,
        city: place.city,
        state: place.state,
        timeZone: place.timeZone ?? null,
      });
    } catch {
      outcome = { ok: false, failure: "unknown" };
    }
    const costMicros = outcome.usage?.costMicros ?? null;
    if (!outcome.ok) {
      const failure = SHOP_SEARCH_FAILURES[outcome.failure];
      const text = await this.store.failSearch({
        customerId: input.customerId,
        claim: input.claim,
        searchId: started.searchId,
        searchKey: input.searchKey,
        lookupId: started.lookupId,
        failure: outcome.httpStatus
          ? `${failure.words} (status ${outcome.httpStatus})`
          : failure.words,
        costMicros,
        text: input.text,
      });
      return { kind: "failed", failure: outcome.failure, code: failure.code, text };
    }
    const checked = await checkShops(outcome.answer.shops, {
      zip: input.zip,
      ownerTimeZone: place.timeZone ?? "America/New_York",
      radiusMiles: settings.SHOPS_RADIUS_MILES,
      resultsMax: settings.SHOPS_RESULTS_MAX,
      defaultHours: defaultHours(settings.SHOPS_DEFAULT_HOURS) ?? [],
      siteReader: this.deps.siteReader,
    });
    const finished = await this.store.finishSearch({
      customerId: input.customerId,
      claim: input.claim,
      searchId: started.searchId,
      searchKey: input.searchKey,
      lookupId: started.lookupId,
      kept: checked.kept,
      leftOut: checked.leftOut,
      costMicros,
      text: input.text,
    });
    return {
      kind: "found",
      shown: finished.shown.map((shown) => ({
        shopId: shown.shopId,
        place: shown.place,
        name: shown.name,
        miles: shown.miles,
        link: shown.link,
      })),
      leftOut: checked.leftOut,
      text: finished.text,
    };
  }

  /** Records the one fixed question that asks the owner to approve calls (store.recordAsk). */
  askToCall(input: {
    customerId: string;
    claim?: Claim | undefined;
    runId?: string | undefined;
    conversationId: string;
    askKey: string;
    shopIds: readonly string[];
    purpose: ShopCallPurpose;
    // Step 4: owner agent. The time the owner named, for purpose book only.
    bookWhen?: string | null | undefined;
  }) {
    return this.store.recordAsk({ ...input, caps: this.callCaps });
  }

  /** The owner's whole-message YES or NO to the question (store.answer). */
  answer(input: {
    customerId: string;
    eventId: string;
    claim?: Claim | undefined;
    conversationId: string;
    yes: boolean;
  }) {
    return this.store.answer({
      ...input,
      approvalHours: this.deps.settings.SHOPS_APPROVAL_HOURS,
      caps: this.callCaps,
      mayUse: this.deps.mayUse,
      coveredCar: (tx, customerId, carId) => this.coveredCar(tx, customerId, carId),
    });
  }

  /** Calls another part approved by its own means, by its origin (store.approveFor). */
  approveFor(input: {
    customerId: string;
    origin: string;
    originRef: string | null;
    shopIds: readonly string[];
    purpose: ShopCallPurpose;
    vehicle: ShopVehicle & { mileage: number | null };
    job: string;
  }) {
    return this.store.approveFor({ ...input, caps: this.callCaps });
  }

  /**
   * Hands each approved call to the caller once: claimed for placing under the customer's lock with
   * its checks asked again, then `place`, then what the caller answered recorded. A refusal, the
   * caller's or our own, is told in fixed words in the thread for a call from it, or to the call's
   * origin's hook. A call the caller threw on is left "placing" and never placed again: whether it
   * was taken is not known.
   */
  async placeApproved(callIds: readonly string[]): Promise<void> {
    for (const callId of callIds) {
      const claimed = await this.store.claimCall(callId);
      if (claimed.kind === "not_placeable") {
        continue;
      }
      if (claimed.kind === "stopped") {
        await this.tell(claimed.call, claimed.text);
        await this.hookOf(claimed.call)?.refused(
          claimed.call,
          (claimed.call.refusal as ShopCallRefusal | "changed" | null) ?? "changed",
        );
        continue;
      }
      let result: Awaited<ReturnType<ShopCaller["place"]>>;
      try {
        result = await this.deps.caller.place(claimed.request);
      } catch {
        continue;
      }
      const after = await this.store.afterPlace(callId, result);
      if (!result.accepted && after.call) {
        await this.tell(after.call, after.text);
        await this.hookOf(after.call)?.refused(after.call, result.refusal);
      }
    }
  }

  /** The hook of a call's origin, for another part's call; undefined for the thread's. */
  hookOf(call: CallRow): ShopCallHook | undefined {
    return call.origin === "text" ? undefined : this.deps.hooks?.[call.origin];
  }

  /** Dispatches a text recorded for a call, in the customer's own scope. */
  async tell(call: CallRow, text: ActionRow | undefined): Promise<void> {
    if (text) {
      await this.deps.outbox.dispatch(customerScope(this.deps.db, call.customerId), text.id);
    }
  }

  /** A call's facts for step 3's caller (store.callFacts). */
  callFacts(callId: string): Promise<CallFacts | undefined> {
    return this.store.callFacts(callId);
  }
}
