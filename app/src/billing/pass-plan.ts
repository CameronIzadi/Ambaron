// The plan of first emails to dealers and its one approval (docs/pass.md, "The plan and the one
// approval"). Owner-role code: the run role may read a plan and write none.
//
// A plan is made from the reach of the buyer's search, the dealers ordered by an agreed address
// first and then by the kept car's price, at most PASS_DEALERS_MAX of them in two waves of
// PASS_WAVE_SIZE; its outreach.start action, which names each dealer, its car and its first email
// word for word, waits for the buyer's one tap. The approval text shows the plan and carries the
// link; it is recorded with the link, sealed, in the transaction that makes the approval (rule 2).
// The tap releases the plan (releasePlan, through the outbox); each first email is recorded later,
// in dealers' hours, with its own grant, by housekeeping. Making, sending or releasing a plan
// records no email to a dealer, so nothing here makes outreachBegun true: a cancel after the tap
// and before the first email is claimed still refunds in full.

import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { ActionRow, Outbox, PlanRelease } from "../actions/outbox.js";
import { OUTREACH_PLAN_DEALERS_MAX, OutreachStartPayload } from "../actions/payloads.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import type { Approvals } from "../approvals/service.js";
import type { Config } from "../config.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import { eachWithProgress } from "../core/progress.js";
import type { Db, Tx } from "../db/client.js";
import { ensureCustomerConversation, lockCustomer } from "../db/queries.js";
import {
  dealers,
  passAsks,
  passes,
  passPlanDealers,
  passPlans,
  type ReachMember,
} from "../db/schema/pass.js";
import { actions, approvals, customers, listings } from "../db/schema.js";
import { type Claim, customerScope, renewClaimForBuyer, systemRun } from "../db/scope.js";
import { passLocked } from "../dealers/acceptances.js";
import { lockDealerKeys } from "../dealers/locks.js";
import { newsWaitsOnPacing } from "../dealers/news.js";
import { passAllowingOutreach } from "../dealers/open-thread.js";
import {
  type ApprovalInput,
  type ApprovalSettings,
  approvalSummary,
  approvalText,
  firstEmail,
  noDealerText,
  OUTREACH_APPROVAL_LINK,
} from "../dealers/outreach-wording.js";
import { dealerById, reachOfDealer } from "../dealers/reach.js";
import { websiteHost } from "../listings/desk.js";
import { carName } from "../listings/wording.js";
import { isForSale } from "../searches/check.js";
import type { SearchRow } from "../searches/fields.js";
import { DEFAULT_PACING, type PacingSettings } from "../timers/pacing.js";
import { DEFAULT_TIMEZONE, mustWait, type TimerSettings } from "../timers/settings.js";
import type { PlanSettings } from "./entitlements.js";
import { passSearchOf } from "./pass-asks.js";
import { passZipOf } from "./pass-florida.js";
import type { ReachResult } from "./pass-reach.js";
import type { PassAppliedBy } from "./pass-refund-store.js";

/** The settings a plan is made and shown by. */
export type PassPlanSettings = PlanSettings &
  ApprovalSettings &
  Pick<Config, "PASS_DEALERS_MAX" | "PASS_WAVE_SIZE"> &
  // Whether the first emails carry the Desk link's line (docs/desk.md). Left out, they do not.
  Partial<Pick<Config, "DESK_LINK">>;

/**
 * Why releasing a plan was refused, in fixed words: stored as its outreach.start action's error
 * when the outbox fails it (Outbox.sendOutreachStart). Never shown to the buyer.
 */
export const PLAN_NOT_RELEASED = {
  noPlan: "no plan of first emails names this action, so nothing was released",
  notWaiting: "the plan of first emails was replaced or made void before it was released",
  passNotLive:
    "the Buying Pass was no longer live when the plan of first emails was to be released",
  notTapped: "no link of the plan of first emails was used, so nothing was released",
  accepted: "the buyer had accepted a dealer's quote, so the plan of first emails was not released",
} as const;

/** Whether a link of this action was used: the buyer's tap, the one thing that releases a plan. */
async function tappedFor(tx: Tx, customerId: string, actionId: string): Promise<boolean> {
  const [used] = await tx
    .select({ id: approvals.id })
    .from(approvals)
    .where(
      and(
        eq(approvals.actionId, actionId),
        eq(approvals.customerId, customerId),
        isNotNull(approvals.usedAt),
      ),
    )
    .limit(1);
  return used !== undefined;
}

/**
 * The one line logged when the plan could not be made or sent right after a payment: the reach
 * failed or the database went away. Housekeeping makes it later (PassPlans.planOwed). The payment's
 * own handling is never failed by it.
 */
export const PLAN_AFTER_PAYMENT_FAILED =
  "pass: the plan of first emails was not made or sent after a payment, so housekeeping makes it later";

/** Why a plan was not made or sent by housekeeping: logged in fixed words, and tried again later. */
export const PLAN_OWED_FAILED =
  "pass: the plan of first emails owed to a live pass was not made or sent, so the next housekeeping tries again";

/** The most passes housekeeping makes a plan for in one pass of housekeeping (planOwed). */
export const PLANS_OWED_PER_PASS = 5;

/** The most passes planOwed looks at, oldest first, to find the five it works. */
export const OWED_LOOKED_AT = 50;

/** How long after a pass went live before housekeeping makes the plan it is owed. */
export const PLAN_OWED_AFTER_MINUTES = 5;

/**
 * The most characters the approval text may have before its sealed link is put in: the texting
 * provider takes at most 10,000 in one text (MAX_BODY_LENGTH in src/channels/linq.ts), and the
 * link, put in at send time, is well under 500.
 */
export const APPROVAL_TEXT_MOST = 9_500;

/** The key of the text that says no dealer can be emailed for the buyer's search: once a pass. */
export function noDealerTextKey(passId: string): string {
  return idempotencyKey("pass-plan-none", passId);
}

/** The key of a plan's outreach.start action: from the plan's own id. */
export function outreachStartKey(planId: string): string {
  return idempotencyKey("outreach-plan", planId);
}

/**
 * Releases the plan of first emails that an approved outreach.start action names, as the owner
 * under the buyer's lock, only while its pass is live by the database's clock: waiting to released,
 * released_at the database's now(). A plan this action already released answers released again
 * (idempotent), so the outbox and housekeeping's finishReleases may both call it. Refused, changing
 * nothing, for a plan replaced or made void, or a pass no longer live.
 */
export async function releasePlan(db: Db, actionId: string): Promise<PlanRelease> {
  return systemRun(db, async (tx): Promise<PlanRelease> => {
    const [named] = await tx
      .select({ customerId: passPlans.customerId })
      .from(passPlans)
      .where(eq(passPlans.actionId, actionId))
      .limit(1);
    if (!named) {
      return { status: "refused", reason: PLAN_NOT_RELEASED.noPlan };
    }
    await lockCustomer(tx, named.customerId);
    const [plan] = await tx
      .select({ id: passPlans.id, state: passPlans.state, passId: passPlans.passId })
      .from(passPlans)
      .where(and(eq(passPlans.actionId, actionId), eq(passPlans.customerId, named.customerId)))
      .limit(1);
    if (!plan) {
      return { status: "refused", reason: PLAN_NOT_RELEASED.noPlan };
    }
    if (plan.state === "released") {
      return { status: "released" };
    }
    if (plan.state !== "waiting") {
      return { status: "refused", reason: PLAN_NOT_RELEASED.notWaiting };
    }
    const [pass] = await tx
      .select({ id: passes.id })
      .from(passes)
      .where(
        and(
          eq(passes.id, plan.passId),
          eq(passes.customerId, named.customerId),
          eq(passes.status, "live"),
          sql`${passes.endsAt} > clock_timestamp()`,
        ),
      )
      .limit(1);
    if (!pass) {
      return { status: "refused", reason: PLAN_NOT_RELEASED.passNotLive };
    }
    if (await passLocked(tx, named.customerId, plan.passId)) {
      return { status: "refused", reason: PLAN_NOT_RELEASED.accepted };
    }
    // Only the buyer's tap releases a plan: a link of this action that was used. The database holds
    // every role but the owner to the same (actions_outreach_owner_records).
    if (!(await tappedFor(tx, named.customerId, actionId))) {
      return { status: "refused", reason: PLAN_NOT_RELEASED.notTapped };
    }
    const [released] = await tx
      .update(passPlans)
      .set({ state: "released", releasedAt: sql`now()` })
      .where(and(eq(passPlans.id, plan.id), eq(passPlans.state, "waiting")))
      .returning({ id: passPlans.id });
    return released
      ? { status: "released" }
      : { status: "refused", reason: PLAN_NOT_RELEASED.notWaiting };
  });
}

/**
 * Whether the plan an outreach.start action names can be released now, as the tap asks before its
 * link is marked used (Approvals.redeem): the buyer's pass allows outreach on the database's clock
 * (passAllowingOutreach: live, its end not passed, the plan's entitlement) and the plan is still
 * waiting under that pass. In the buyer's scope or as the owner, under the buyer's lock.
 */
export async function planMayBeReleased(
  tx: Tx,
  input: { customerId: string; actionId: string },
  settings: PlanSettings,
): Promise<boolean> {
  const passId = await passAllowingOutreach(tx, input.customerId, settings);
  if (!passId) {
    return false;
  }
  const [plan] = await tx
    .select({ state: passPlans.state, passId: passPlans.passId })
    .from(passPlans)
    .where(and(eq(passPlans.actionId, input.actionId), eq(passPlans.customerId, input.customerId)))
    .limit(1);
  return (
    plan?.state === "waiting" &&
    plan.passId === passId &&
    !(await passLocked(tx, input.customerId, passId))
  );
}

/**
 * What a crash left half done between the buyer's tap and the release: every plan still waiting
 * whose outreach.start action is being sent, was sent or ended unknown is released the same way
 * (releasePlan). An action that failed (as stale, say) releases nothing. Housekeeping's sending
 * step calls it first. Returns how many plans it released.
 */
export async function finishReleases(db: Db): Promise<number> {
  const owed = await systemRun(db, (tx) =>
    tx
      .select({ actionId: passPlans.actionId })
      .from(passPlans)
      .innerJoin(
        actions,
        and(eq(actions.id, passPlans.actionId), eq(actions.customerId, passPlans.customerId)),
      )
      .where(
        and(
          eq(passPlans.state, "waiting"),
          inArray(actions.status, ["sending", "sent", "unknown"]),
          // Only a plan the buyer tapped: releasePlan asks the same again.
          sql`exists (select 1 from ${approvals} where ${approvals.actionId} = ${passPlans.actionId}
            and ${approvals.customerId} = ${passPlans.customerId} and ${approvals.usedAt} is not null)`,
        ),
      )
      .orderBy(asc(passPlans.madeAt))
      .limit(50),
  );
  let released = 0;
  for (const row of owed) {
    if ((await releasePlan(db, row.actionId)).status === "released") {
      released += 1;
    }
  }
  return released;
}

/**
 * The search a plan is made from: the one the buyer's latest ask for the pass counted dealers for,
 * when that ask was an offer and the search is still one of theirs that has not ended (active or
 * paused); otherwise their most recent such search (passSearchOf). In any scope that may read them.
 */
export async function planSearchOf(tx: Tx, customerId: string): Promise<SearchRow | undefined> {
  const [ask] = await tx
    .select({ searchId: passAsks.searchId, outcome: passAsks.outcome })
    .from(passAsks)
    .where(eq(passAsks.customerId, customerId))
    .limit(1);
  if (ask?.outcome === "offered" && ask.searchId) {
    const asked = await passSearchOf(tx, customerId, ask.searchId);
    if (asked) {
      return asked;
    }
  }
  return passSearchOf(tx, customerId);
}

/** One dealer chosen for a plan, in its order. */
interface Chosen {
  dealerId: string;
  name: string;
  listingId: string;
  car: { year: number; make: string; model: string; trim: string | null };
  stockNumber: string | null;
  vin: string;
}

/**
 * The dealers of a plan, from a reach's members, read now under the locks the caller holds: each
 * settled member whose dealer reachOf says can be written to now and whose car's row is the buyer's,
 * for sale and with a VIN. Dealers of one website are one store: a store any of whose dealers said
 * no is left out, and otherwise its best dealer is kept. Ordered by an agreed address first, then
 * by the car's listed price, lowest first (a car with no price after every priced one), ties in the
 * reach's own order; at most `most`.
 */
async function chooseDealers(
  tx: Tx,
  customerId: string,
  members: readonly ReachMember[],
  most: number,
): Promise<Chosen[]> {
  const saidNo = new Set<string>();
  const candidates: (Chosen & {
    store: string;
    agreed: boolean;
    price: number | null;
    at: number;
  })[] = [];
  for (const [at, member] of members.entries()) {
    if (!member.settled || !member.dealerId) {
      continue;
    }
    const dealer = await dealerById(tx, member.dealerId);
    if (!dealer) {
      continue;
    }
    const host = dealer.website ? websiteHost(dealer.website) : undefined;
    const store = host ? `host:${host}` : `dealer:${dealer.id}`;
    const reach = await reachOfDealer(tx, dealer);
    if (reach.kind === "suppressed") {
      saidNo.add(store);
      continue;
    }
    if (!("address" in reach) || !member.listingId) {
      continue;
    }
    const [car] = await tx
      .select({
        id: listings.id,
        year: listings.year,
        make: listings.make,
        model: listings.model,
        trim: listings.trim,
        vin: listings.vin,
        stockNumber: listings.stockNumber,
        price: listings.price,
        status: listings.status,
        inventoryStatus: listings.inventoryStatus,
      })
      .from(listings)
      .where(and(eq(listings.id, member.listingId), eq(listings.customerId, customerId)))
      .limit(1);
    if (
      !car ||
      car.status === "gone" ||
      !isForSale({ inventoryStatus: car.inventoryStatus }) ||
      car.vin.trim() === ""
    ) {
      continue;
    }
    candidates.push({
      dealerId: dealer.id,
      name: dealer.name,
      listingId: car.id,
      car: { year: car.year, make: car.make, model: car.model, trim: car.trim },
      stockNumber: car.stockNumber,
      vin: car.vin,
      store,
      agreed: reach.kind === "agreed_address",
      price: car.price,
      at,
    });
  }
  return orderForPlan(
    candidates.filter((candidate) => !saidNo.has(candidate.store)),
    most,
  ).map(({ store: _store, agreed: _agreed, price: _price, at: _at, ...kept }) => kept);
}

/** What the plan's order is decided from, for each dealer that may be written to. */
export interface PlanCandidate {
  dealerId: string;
  /** The store: the dealer's website host, or the dealer itself with none. */
  store: string;
  /** Whether the dealer is reached at an address it agreed to. */
  agreed: boolean;
  /** The kept car's listed price, or null. */
  price: number | null;
  /** Its place in the reach's own order. */
  at: number;
}

/**
 * The plan's order, a plain function of its candidates: an agreed address first, then the car's
 * listed price, lowest first (no price after every priced one), ties in the reach's order; one
 * dealer of a store and each dealer once; at most `most`.
 */
export function orderForPlan<C extends PlanCandidate>(candidates: readonly C[], most: number): C[] {
  const ordered = [...candidates].sort(
    (a, b) =>
      Number(b.agreed) - Number(a.agreed) ||
      (a.price ?? Number.POSITIVE_INFINITY) - (b.price ?? Number.POSITIVE_INFINITY) ||
      a.at - b.at,
  );
  const stores = new Set<string>();
  const dealersSeen = new Set<string>();
  const chosen: C[] = [];
  for (const candidate of ordered) {
    if (chosen.length >= most) {
      break;
    }
    if (stores.has(candidate.store) || dealersSeen.has(candidate.dealerId)) {
      continue;
    }
    stores.add(candidate.store);
    dealersSeen.add(candidate.dealerId);
    chosen.push(candidate);
  }
  return chosen;
}

/**
 * Who asks for a plan to be made or sent: code by itself (`asked` false), or the buyer's own run
 * (send_dealer_plan), whose claim on its event is renewed inside each write, so a run that was
 * replaced makes no plan and records no text.
 */
export interface PlanAsk {
  asked: boolean;
  runId?: string | undefined;
  conversationId?: string | undefined;
  claim?: Claim | undefined;
}

/** What making a plan came to. */
export type PlanMade =
  /** A plan was made, waiting for the buyer's tap; any earlier waiting plan was replaced. */
  | { kind: "made"; planId: string; actionId: string }
  /**
   * No dealer of the search can be emailed now. `text` is the "none" text, recorded now or earlier
   * (`earlier`), or undefined when it was not recorded by itself for a buyer who said STOP or whom
   * pacing holds.
   */
  | { kind: "none"; text: ActionRow | undefined; earlier: boolean }
  /** No live pass that allows outreach. */
  | { kind: "no_pass" }
  /** The pass's plan is released already: no tool or model changes it. */
  | { kind: "released" }
  /** An accepted quote locks the pass: no plan is made (docs/pass.md). */
  | { kind: "accepted" }
  /** The buyer has no search that has not ended. */
  | { kind: "no_search" }
  /** The reach could not be worked out (the listings query failed or was refused). */
  | { kind: "reach_failed" };

/** What sending a plan for approval came to. */
export type PlanSent =
  /** The approval text was recorded with its sealed link: dispatch it. */
  | { kind: "recorded"; text: ActionRow }
  /** Not recorded by itself for a buyer who said STOP or whom pacing holds. */
  | { kind: "held" }
  /** The plan is no longer waiting, its action no longer awaits the tap, or the pass is not live. */
  | { kind: "not_waiting" };

/** Where the buyer's plan stands, as send_dealer_plan decides from. */
export type PlanNow =
  | { kind: "no_pass" }
  | { kind: "none_made" }
  | { kind: "released" }
  | { kind: "waiting"; planId: string; madeAt: Date; actionWaiting: boolean };

export interface PassPlansDeps {
  db: Db;
  outbox: Outbox;
  approvals: Approvals;
  clock: Clock;
  settings: PassPlanSettings;
  /** The buyer's quiet hours, for housekeeping's planOwed and a reconcile's payment at night. */
  timerSettings: TimerSettings;
  /** The reach of one of the buyer's searches (PassReach.workOut, through Passes.reach). */
  reach: (input: { customerId: string; search: SearchRow }) => Promise<ReachResult>;
  /** The ladder of pacing, for newsWaitsOnPacing. Left out, the provider's documented one. */
  pacing?: PacingSettings | undefined;
  /** Told after each pass planOwed looks at, that housekeeping has moved on. */
  onProgress?: (() => void) | undefined;
}

/** The plans of first emails: made, sent for approval, and owed by housekeeping. */
export class PassPlans {
  constructor(private readonly deps: PassPlansDeps) {}

  /** PASS_APPROVAL_HOURS: how long an approval link of a plan works, and a plan is sent again. */
  get approvalHours(): number {
    return this.deps.settings.PASS_APPROVAL_HOURS;
  }

  /** The most dealers a plan names: PASS_DEALERS_MAX, within two waves and the payload's bound. */
  private get most(): number {
    return Math.min(
      this.deps.settings.PASS_DEALERS_MAX,
      2 * this.deps.settings.PASS_WAVE_SIZE,
      OUTREACH_PLAN_DEALERS_MAX,
    );
  }

  /**
   * Whether a text the buyer did not ask for may not be recorded for them now by itself: they said
   * STOP, or pacing holds their unasked texts (newsWaitsOnPacing). Under the buyer's lock.
   */
  private async heldForBuyer(tx: Tx, customerId: string, now: Date): Promise<boolean> {
    const [buyer] = await tx
      .select({ off: customers.unaskedOffAt, timezone: customers.timezone })
      .from(customers)
      .where(eq(customers.id, customerId))
      .limit(1);
    if (!buyer || buyer.off) {
      return true;
    }
    return newsWaitsOnPacing(
      tx,
      { customerId, timezone: buyer.timezone ?? DEFAULT_TIMEZONE, now },
      this.deps.pacing ?? DEFAULT_PACING,
    );
  }

  /**
   * Makes the plan of first emails for the buyer's live pass (docs/pass.md, "The plan and the one
   * approval"). The reach is worked out outside any transaction (it reuses the stored members of a
   * fresh one); then, in one owner transaction under the buyer's lock and the dealers' (the one
   * order of src/dealers/locks.ts): the pass still live and allowing outreach, no released plan,
   * the dealers chosen as they stand now, any earlier waiting plan replaced (its rows not asked,
   * its action cancelled, its links voided), and the outreach.start action recorded, then the plan,
   * then its rows. With no dealer to write to, no plan and no action: the "none" text is recorded
   * once for the pass, unless the buyer did not ask and said STOP or pacing holds them.
   */
  async make(customerId: string, options: PlanAsk): Promise<PlanMade> {
    const { db, settings } = this.deps;
    const start = await systemRun(db, async (tx) => {
      const passId = await passAllowingOutreach(tx, customerId, settings);
      if (!passId) {
        return { kind: "no_pass" } as const;
      }
      const [released] = await tx
        .select({ id: passPlans.id })
        .from(passPlans)
        .where(and(eq(passPlans.passId, passId), eq(passPlans.state, "released")))
        .limit(1);
      if (released) {
        return { kind: "released" } as const;
      }
      if (await passLocked(tx, customerId, passId)) {
        return { kind: "accepted" } as const;
      }
      const search = await planSearchOf(tx, customerId);
      return search ? ({ kind: "go", passId, search } as const) : ({ kind: "no_search" } as const);
    });
    if (start.kind !== "go") {
      return start;
    }
    const reach = await this.deps.reach({ customerId, search: start.search });
    if (reach.kind === "failed") {
      return { kind: "reach_failed" };
    }
    return systemRun(db, async (tx): Promise<PlanMade> => {
      // A run that was replaced makes no plan: its claim is renewed inside the write, after the
      // buyer's lock, the one order with the deletion's door (docs/deletion.md, "The door").
      // lockDealerKeys below takes the buyer's lock again, at no cost, before the dealers'.
      await lockCustomer(tx, customerId);
      if (options.claim) {
        await renewClaimForBuyer(tx, customerId, options.claim);
      }
      await lockDealerKeys(tx, {
        customerId,
        dealerIds: reach.members.map((member) => member.dealerId),
      });
      const passId = await passAllowingOutreach(tx, customerId, settings);
      if (!passId || passId !== start.passId) {
        return { kind: "no_pass" };
      }
      const inForce = await tx
        .select({ id: passPlans.id, state: passPlans.state, actionId: passPlans.actionId })
        .from(passPlans)
        .where(
          and(eq(passPlans.passId, passId), inArray(passPlans.state, ["waiting", "released"])),
        );
      if (inForce.some((plan) => plan.state === "released")) {
        return { kind: "released" };
      }
      if (await passLocked(tx, customerId, passId)) {
        return { kind: "accepted" };
      }
      const chosen = await chooseDealers(tx, customerId, reach.members, this.most);
      // A plan made now takes the place of one still waiting, whose link can then release nothing.
      for (const old of inForce) {
        await tx
          .update(passPlanDealers)
          .set({ state: "not_asked", reason: "plan_replaced", decidedAt: sql`now()` })
          .where(and(eq(passPlanDealers.planId, old.id), eq(passPlanDealers.state, "planned")));
        await tx
          .update(passPlans)
          .set({ state: "replaced", endedAt: sql`now()` })
          .where(and(eq(passPlans.id, old.id), eq(passPlans.state, "waiting")));
        await this.deps.outbox.cancelWaiting(
          tx,
          old.actionId,
          "a newer plan of first emails took its place",
        );
        await this.deps.approvals.voidFor(tx, old.actionId);
      }
      if (chosen.length === 0) {
        return this.recordNone(tx, customerId, passId, options);
      }
      const zip = (await passZipOf(tx, customerId)) ?? start.search.postalCode;
      const planId = randomUUID();
      const wave = this.deps.settings.PASS_WAVE_SIZE;
      const rows = chosen.map((dealer, index) => {
        const email = firstEmail(
          {
            car: carName(dealer.car),
            stockNumber: dealer.stockNumber,
            vin: dealer.vin,
            zip,
          },
          { deskLink: this.deps.settings.DESK_LINK === "on" },
        );
        return {
          planDealerId: randomUUID(),
          dealerId: dealer.dealerId,
          listingId: dealer.listingId,
          wave: (index < wave ? 1 : 2) as 1 | 2,
          subject: email.subject,
          text: email.text,
        };
      });
      const payload = OutreachStartPayload.parse({ passId, planId, dealers: rows });
      // The action first, then the plan, then its rows: the database holds a plan to its own
      // action (pass_plans_moves), and a row to a plan still waiting (pass_plan_dealers_moves).
      const { action } = await this.deps.outbox.record(tx, {
        customerId,
        kind: "outreach.start",
        idempotencyKey: outreachStartKey(planId),
        payload,
        status: "awaiting_approval",
        reason: "the plan of first emails to dealers waits for the buyer's tap",
      });
      await tx.insert(passPlans).values({
        id: planId,
        customerId,
        passId,
        actionId: action.id,
        searchId: start.search.id,
        // On the app's clock, as the approval's link time is: send_dealer_plan compares the two.
        madeAt: this.deps.clock.now(),
      });
      await tx.insert(passPlanDealers).values(
        rows.map((row, index) => ({
          id: row.planDealerId,
          customerId,
          planId,
          passId,
          dealerId: row.dealerId,
          listingId: row.listingId,
          wave: row.wave,
          position: index + 1,
        })),
      );
      return { kind: "made", planId, actionId: action.id };
    });
  }

  /** The "none" text, once for the pass (noDealerTextKey), in the plan's transaction. */
  private async recordNone(
    tx: Tx,
    customerId: string,
    passId: string,
    options: PlanAsk,
  ): Promise<PlanMade> {
    const key = noDealerTextKey(passId);
    const earlier = await this.deps.outbox.findByKey(tx, key);
    if (earlier) {
      return { kind: "none", text: earlier, earlier: true };
    }
    if (!options.asked && (await this.heldForBuyer(tx, customerId, this.deps.clock.now()))) {
      return { kind: "none", text: undefined, earlier: false };
    }
    const [pass] = await tx
      .select({ amount: passes.amountPaidCents })
      .from(passes)
      .where(eq(passes.id, passId))
      .limit(1);
    const { action } = await this.deps.outbox.record(tx, {
      customerId,
      runId: options.runId,
      kind: "message.send",
      idempotencyKey: key,
      payload: {
        conversationId:
          options.conversationId ?? (await ensureCustomerConversation(tx, customerId)),
        body: noDealerText(pass?.amount ?? 0),
      },
      status: "approved",
      grant: allowMessageToCustomer(
        "a fixed text that no dealer with a car matching the buyer's search can be emailed",
      ),
    });
    return { kind: "none", text: action, earlier: false };
  }

  /**
   * Sends a waiting plan for the buyer's approval (docs/pass.md, "The plan and the one approval"),
   * in one owner transaction under the buyer's lock: the pass live and allowing outreach, the plan
   * waiting and its action waiting for the tap; any earlier link of the action voided; the approval
   * made with a summary built from the stored action and PASS_APPROVAL_HOURS; and the approval text
   * recorded with the sealed link, keyed from the approval's id, in the same transaction. Not
   * tagged unasked: after a payment it answers what the buyer just did, and from the tool their own
   * text. Not recorded by itself (`asked` false) for a buyer who said STOP or whom pacing holds.
   */
  async send(customerId: string, planId: string, options: PlanAsk): Promise<PlanSent> {
    return systemRun(this.deps.db, async (tx): Promise<PlanSent> => {
      await lockCustomer(tx, customerId);
      // A run that was replaced records no text: its claim is renewed inside the write.
      if (options.claim) {
        await renewClaimForBuyer(tx, customerId, options.claim);
      }
      const passId = await passAllowingOutreach(tx, customerId, this.deps.settings);
      const [plan] = await tx
        .select()
        .from(passPlans)
        .where(and(eq(passPlans.id, planId), eq(passPlans.customerId, customerId)))
        .limit(1);
      if (
        !passId ||
        plan?.passId !== passId ||
        plan.state !== "waiting" ||
        (await passLocked(tx, customerId, passId))
      ) {
        return { kind: "not_waiting" };
      }
      const [action] = await tx
        .select()
        .from(actions)
        .where(eq(actions.id, plan.actionId))
        .limit(1);
      if (action?.kind !== "outreach.start" || action.status !== "awaiting_approval") {
        return { kind: "not_waiting" };
      }
      if (!options.asked && (await this.heldForBuyer(tx, customerId, this.deps.clock.now()))) {
        return { kind: "held" };
      }
      // One live link at a time: a link sent before for this plan releases nothing from now on.
      await this.deps.approvals.voidFor(tx, action.id);
      const input = await this.approvalInput(tx, customerId, plan.id, action, passId);
      const created = await this.deps.approvals.create(tx, {
        action,
        summary: approvalSummary(input),
        ttlMinutes: this.deps.settings.PASS_APPROVAL_HOURS * 60,
      });
      const { action: text } = await this.deps.outbox.record(tx, {
        customerId,
        runId: options.runId,
        kind: "message.send",
        idempotencyKey: idempotencyKey("approval-link", created.approvalId),
        payload: {
          conversationId:
            options.conversationId ?? (await ensureCustomerConversation(tx, customerId)),
          body: fittedApprovalText(input),
          sealed: { [OUTREACH_APPROVAL_LINK]: created.sealedLink },
          // The outbox starts the link's clock when this text is sent, refuses to send it once the
          // plan's action has stopped waiting, and withdraws the action if the send clearly fails.
          approval: { id: created.approvalId, actionId: action.id, ttlMinutes: created.ttlMinutes },
          // Sent by itself: the claim holds it for STOP and pacing, which may come after this.
          ...(options.asked ? {} : { byItself: true as const }),
        },
        status: "approved",
        grant: allowMessageToCustomer("the plan of first emails to dealers, for the buyer's tap"),
      });
      return { kind: "recorded", text };
    });
  }

  /**
   * What the approval text and page are written from, every value a stored row's: each dealer of
   * the plan in its order with its name on the list and its car's words, the first email exactly as
   * the action holds it, and what the buyer paid.
   */
  private async approvalInput(
    tx: Tx,
    customerId: string,
    planId: string,
    action: ActionRow,
    passId: string,
  ): Promise<ApprovalInput> {
    const payload = OutreachStartPayload.parse(action.payload);
    const rows = await tx
      .select({
        id: passPlanDealers.id,
        wave: passPlanDealers.wave,
        name: dealers.name,
        year: listings.year,
        make: listings.make,
        model: listings.model,
        trim: listings.trim,
      })
      .from(passPlanDealers)
      .innerJoin(dealers, eq(dealers.id, passPlanDealers.dealerId))
      .leftJoin(
        listings,
        and(
          eq(listings.id, passPlanDealers.listingId),
          eq(listings.customerId, passPlanDealers.customerId),
        ),
      )
      .where(and(eq(passPlanDealers.planId, planId), eq(passPlanDealers.customerId, customerId)))
      .orderBy(asc(passPlanDealers.position));
    const first = payload.dealers[0];
    if (!first) {
      throw new Error("a plan of first emails names no dealer");
    }
    const [pass] = await tx
      .select({ amount: passes.amountPaidCents })
      .from(passes)
      .where(eq(passes.id, passId))
      .limit(1);
    return {
      dealers: rows.map((row) => ({
        name: row.name,
        car:
          row.year !== null && row.make !== null && row.model !== null
            ? carName({ year: row.year, make: row.make, model: row.model, trim: row.trim })
            : "",
        wave: row.wave === 2 ? 2 : 1,
      })),
      email: { subject: first.subject, text: first.text },
      amountPaidCents: pass?.amount ?? 0,
      settings: this.deps.settings,
    };
  }

  /** Where the buyer's plan for their live pass stands now. As the owner. */
  async now(customerId: string): Promise<PlanNow> {
    return systemRun(this.deps.db, async (tx): Promise<PlanNow> => {
      const passId = await passAllowingOutreach(tx, customerId, this.deps.settings);
      if (!passId) {
        return { kind: "no_pass" };
      }
      const [plan] = await tx
        .select({
          id: passPlans.id,
          state: passPlans.state,
          madeAt: passPlans.madeAt,
          actionStatus: actions.status,
        })
        .from(passPlans)
        .innerJoin(
          actions,
          and(eq(actions.id, passPlans.actionId), eq(actions.customerId, passPlans.customerId)),
        )
        .where(and(eq(passPlans.passId, passId), inArray(passPlans.state, ["waiting", "released"])))
        .limit(1);
      if (!plan) {
        return { kind: "none_made" };
      }
      if (plan.state === "released") {
        return { kind: "released" };
      }
      return {
        kind: "waiting",
        planId: plan.id,
        madeAt: plan.madeAt,
        actionWaiting: plan.actionStatus === "awaiting_approval",
      };
    });
  }

  /**
   * Right after a pass became live and its live text was dispatched (Passes, after
   * applyPassAnswer): the plan is made and sent for the buyer's approval, or the "none" text sent.
   * When housekeeping's reconcile applied the payment during the buyer's quiet hours, nothing is
   * done now: housekeeping makes the plan once they are over (planOwed). Never throws: a failure
   * (the reach failed, the database gone) is logged in one fixed line and left to planOwed.
   */
  async afterLive(customerId: string, appliedBy: PassAppliedBy): Promise<void> {
    try {
      if (appliedBy === "reconcile") {
        const quiet = await systemRun(this.deps.db, async (tx) => {
          const [buyer] = await tx
            .select({ timezone: customers.timezone })
            .from(customers)
            .where(eq(customers.id, customerId))
            .limit(1);
          return mustWait(
            this.deps.clock.now(),
            buyer?.timezone ?? DEFAULT_TIMEZONE,
            this.deps.timerSettings,
          );
        });
        if (quiet) {
          return;
        }
      }
      if (!(await this.makeAndSend(customerId))) {
        console.warn(PLAN_AFTER_PAYMENT_FAILED);
      }
    } catch {
      console.warn(PLAN_AFTER_PAYMENT_FAILED);
    }
  }

  /**
   * Makes the plan and sends it, or the "none" text, by itself (not asked): the payment's path and
   * housekeeping's. False when nothing could be made now (the reach failed).
   */
  private async makeAndSend(customerId: string): Promise<boolean> {
    const made = await this.make(customerId, { asked: false });
    const scope = customerScope(this.deps.db, customerId);
    if (made.kind === "made") {
      const sent = await this.send(customerId, made.planId, { asked: false });
      if (sent.kind === "recorded") {
        // If this send does not happen now, the outbox's sweep sends the recorded text.
        await this.deps.outbox.dispatch(scope, sent.text.id);
      }
      return true;
    }
    if (made.kind === "none") {
      if (made.text && !made.earlier) {
        await this.deps.outbox.dispatch(scope, made.text.id);
      }
      return true;
    }
    return made.kind !== "reach_failed";
  }

  /**
   * Housekeeping's plans owed (docs/pass.md, "The plan and the one approval"): for each live pass
   * that went live more than PLAN_OWED_AFTER_MINUTES ago, has no plan waiting or released and no
   * "none" text, and whose buyer has not said STOP, is outside their quiet hours (mustWait) and is
   * not held by pacing: the plan is made and sent for approval. A plan still waiting for which no
   * link was ever made (a crash between make and send, or a send held for pacing that has lifted)
   * is sent for approval under the same conditions. A plan whose link was made and has died (its
   * text refused, or held at the claim) is not: the buyer's own ask makes a new one, so a refused
   * text is never sent again by itself. Up to OWED_LOOKED_AT candidates, oldest first, are looked
   * at, and the first PLANS_OWED_PER_PASS that pass the quiet hours, STOP and pacing are worked,
   * with a sign of progress after each, since a reach may wait on the providers. Returns how many
   * it made, sent or told.
   */
  async planOwed(): Promise<number> {
    const now = this.deps.clock.now();
    // A plan still waiting, its action waiting for the tap, for which no link was ever made.
    const unsentPlan = sql<string | null>`(
      select p.id from pass_plans p
        join actions a on a.id = p.action_id and a.customer_id = p.customer_id
       where p.pass_id = ${passes.id} and p.customer_id = ${passes.customerId}
         and p.state = 'waiting' and a.status = 'awaiting_approval'
         and not exists (select 1 from approvals ap
                          where ap.action_id = p.action_id and ap.customer_id = p.customer_id)
       limit 1)`;
    const candidates = await systemRun(this.deps.db, (tx) =>
      tx
        .select({
          passId: passes.id,
          customerId: passes.customerId,
          timezone: customers.timezone,
          unsentPlanId: unsentPlan,
        })
        .from(passes)
        .innerJoin(customers, eq(customers.id, passes.customerId))
        .where(
          and(
            eq(passes.status, "live"),
            sql`${passes.endsAt} > clock_timestamp()`,
            // On the database's clock, as the pass's own start was written.
            sql`${passes.startsAt} <= clock_timestamp() - make_interval(mins => ${PLAN_OWED_AFTER_MINUTES}::int)`,
            isNull(customers.unaskedOffAt),
            or(
              sql`not exists (
                select 1 from ${passPlans}
                where ${passPlans.passId} = ${passes.id}
                  and ${passPlans.state} in ('waiting', 'released')
              )`,
              sql`${unsentPlan} is not null`,
            ),
            // The live text goes first: one still waiting for the end of the buyer's quiet hours
            // (a payment the reconcile found) is sent by this housekeeping's sweep, and the plan
            // by the next.
            sql`not exists (
              select 1 from ${actions}
              where ${actions.customerId} = ${passes.customerId}
                and ${actions.status} = 'approved'
                and ${actions.payload} -> 'passNotice' ->> 'kind' = 'pass_live'
                and ${actions.payload} -> 'passNotice' ->> 'passId' = ${passes.id}::text
            )`,
          ),
        )
        .orderBy(asc(passes.startsAt))
        .limit(OWED_LOOKED_AT),
    );
    // A pass with no plan whose buyer was told no dealer can be emailed is owed nothing more by
    // housekeeping: the buyer's own ask (send_dealer_plan) makes the plan again.
    const told = new Set(
      candidates.length === 0
        ? []
        : (
            await systemRun(this.deps.db, (tx) =>
              tx
                .select({ key: actions.idempotencyKey })
                .from(actions)
                .where(
                  inArray(
                    actions.idempotencyKey,
                    candidates.map((row) => noDealerTextKey(row.passId)),
                  ),
                ),
            )
          ).map((row) => row.key),
    );
    const due = candidates
      .filter((row) => row.unsentPlanId !== null || !told.has(noDealerTextKey(row.passId)))
      .filter((row) => !mustWait(now, row.timezone ?? DEFAULT_TIMEZONE, this.deps.timerSettings));
    let done = 0;
    let worked = 0;
    // The five are chosen after pacing is asked, so passes it holds never fill the five.
    for (const row of eachWithProgress(due, this.deps.onProgress)) {
      if (worked >= PLANS_OWED_PER_PASS) {
        break;
      }
      try {
        const held = await systemRun(this.deps.db, (tx) =>
          this.heldForBuyer(tx, row.customerId, this.deps.clock.now()),
        );
        if (held) {
          continue;
        }
        worked += 1;
        const ok = row.unsentPlanId
          ? await this.sendUnsent(row.customerId, row.unsentPlanId)
          : await this.makeAndSend(row.customerId);
        if (ok) {
          done += 1;
        } else {
          console.warn(PLAN_OWED_FAILED);
        }
      } catch {
        console.warn(PLAN_OWED_FAILED);
      }
    }
    return done;
  }

  /**
   * Sends for approval, by itself, a plan still waiting for which no link was ever made, and
   * dispatches its text. True when its text was recorded, or the plan is no longer waiting.
   */
  private async sendUnsent(customerId: string, planId: string): Promise<boolean> {
    const sent = await this.send(customerId, planId, { asked: false });
    if (sent.kind === "recorded") {
      await this.deps.outbox.dispatch(customerScope(this.deps.db, customerId), sent.text.id);
    }
    return sent.kind !== "held";
  }
}

/**
 * The approval text, fitted into one text: the whole plan when it fits under APPROVAL_TEXT_MOST,
 * otherwise as many dealers as fit, the rest counted ("and 3 more, listed on the page"). The page
 * always lists every dealer.
 */
export function fittedApprovalText(input: ApprovalInput): string {
  const whole = approvalText(input);
  if (whole.length <= APPROVAL_TEXT_MOST) {
    return whole;
  }
  for (let listed = input.dealers.length - 1; listed >= 0; listed -= 1) {
    const fitted = approvalText(input, listed);
    if (fitted.length <= APPROVAL_TEXT_MOST) {
      return fitted;
    }
  }
  throw new Error("the plan of first emails does not fit in one text");
}

/** The approval link of a plan's action the buyer can still use, if any, in any scope. */
export async function liveLinkOf(
  tx: Tx,
  actionId: string,
  now: Date,
): Promise<{ expiresAt: Date } | undefined> {
  const [row] = await tx
    .select({ expiresAt: approvals.expiresAt })
    .from(approvals)
    .where(
      and(eq(approvals.actionId, actionId), isNull(approvals.usedAt), gt(approvals.expiresAt, now)),
    )
    .orderBy(desc(approvals.expiresAt))
    .limit(1);
  return row;
}
