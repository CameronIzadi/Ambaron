// Housekeeping's alerts about the vehicles owners saved (docs/owner-alerts.md): safety recalls
// NHTSA lists for a vehicle's model year, make and model, reminders before the renewal dates the
// owner added, and the typical asking price of similar vehicles for sale. Code alone: no model
// writes a word of it, and every word is fixed (src/owner-alerts/wording.ts).
//
// Owner role, and the one file of this part that uses systemRun (test/architecture.test.ts): the
// passes find what is due across customers, and the rows they write (vehicle_watch,
// vehicle_recall_campaigns, a renewal's told step, the stop of vehicle emails) are the owner's
// alone (drizzle/0087_vehicle_alerts_rights.sql). Every statement names its customer.
//
// The shape is the check's (src/searches/check.ts) and the mail housekeeping's: find what is due
// in batches, call the desks outside any transaction, then write the outcome and its message in
// one transaction under the customer's lock, and send the message after it commits. Every message
// is recorded once under a key of its own, so a crash or a second pass never tells twice, and an
// unknown outcome is never tried again (rule 3). A lookup that could not be made is never read as
// "no recalls" or as a price: it writes nothing, and the next pass asks again.

import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { mailAddressOf } from "../account/service.js";
import type { Outbox } from "../actions/outbox.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import type { AlertChannel, ChannelOf } from "../alerts/channel.js";
import { mailStopOf } from "../alerts/mail-store.js";
import type { Clock } from "../core/clock.js";
import { idempotencyKey } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { ensureCustomerConversation, lockCustomer } from "../db/queries.js";
import {
  vehicleAlertPrefs,
  vehicleRecallCampaigns,
  vehicleRenewals,
  vehicleWatch,
} from "../db/schema/ownership.js";
import { householdCars } from "../db/schema/vehicles.js";
import { customers, searches } from "../db/schema.js";
import { customerScope, systemRun } from "../db/scope.js";
import type { ListingDesk } from "../listings/desk.js";
import { SIMILAR_MIN } from "../listings/wording.js";
import type { RecallDesk } from "../recalls/desk.js";
import type { RecallCampaign, RecallCampaignsResult } from "../recalls/types.js";
import { type PacingSettings, pacingNow } from "../timers/pacing.js";
import { mustWait, type TimerSettings } from "../timers/settings.js";
import { unaskedTextsToday } from "../timers/unasked.js";
import { carName } from "../vehicles/cars.js";
import { addDays, daysBetween, stepFor, stepOwed, todayOn } from "./days.js";
import type { VehicleMailKind } from "./payload.js";
import {
  campaignLine,
  kindName,
  OWNER_ALERT_WORDS,
  recallNews,
  recallSummary,
  recallWarning,
  renewalReminder,
  valueLine,
  valueMoved,
} from "./wording.js";

const DAY_MS = 24 * 60 * 60_000;
/** The most vehicles one pass reads to find the model years, makes and models to look up. */
const RECALL_CARS_READ = 500;
/** The most vehicles with untold campaigns one pass tells of. */
const TELL_PER_PASS = 100;
/** The most renewal dates one pass reads. */
const RENEWALS_PER_PASS = 200;
/** The most campaigns an email or a text names one by one; the count says the rest. */
const CAMPAIGNS_NAMED = 5;

/** The settings the passes read (src/config.ts, "Step 4: owner alerts", and the limits). */
export interface OwnerAlertSettings {
  VEHICLE_RECALLS_EVERY_DAYS: number;
  VEHICLE_RECALLS_FIRST: "summary" | "baseline";
  VEHICLE_RECALLS_TELL: "all" | "warning";
  VEHICLE_RECALL_LOOKUPS_PER_PASS: number;
  VEHICLE_RENEWAL_DAYS: readonly number[];
  VEHICLE_VALUE_EVERY_DAYS: number;
  VEHICLE_VALUE_MIN_DOLLARS: number;
  VEHICLE_VALUE_MIN_PERCENT: number;
  VEHICLE_VALUE_RADIUS_MILES: number;
  VEHICLE_VALUE_LOOKUPS_PER_PASS: number;
  VEHICLE_ALERT_MAIL_TO_MEMBERS: "on" | "off";
  UNASKED_TEXTS_PER_DAY: number;
}

export interface OwnerAlertDeps {
  db: Db;
  clock: Clock;
  outbox: Outbox;
  /** Which way a customer's alerts go: a text, an email, or nowhere (src/alerts/channel.ts). */
  channelOf: ChannelOf;
  recalls: RecallDesk;
  /** The listings desk, for the typical price; none when listings are off. */
  listings: ListingDesk | undefined;
  settings: OwnerAlertSettings;
  timers: TimerSettings;
  pacing: PacingSettings;
  /** Called after each provider call, so housekeeping's health check sees a long pass moving. */
  onProgress?: (() => void) | undefined;
}

/** What one pass did. */
export interface OwnerAlertPass {
  recallLookups: number;
  recallsTold: number;
  renewalsTold: number;
  valueLookups: number;
}

/** How a message about a vehicle may reach its owner now. */
type Reach =
  | { how: "send"; text: boolean; mail: boolean }
  /** Not now (quiet hours, the day's cap, pacing): the next pass asks again. */
  | { how: "wait" }
  /** Never, for this news: nobody to reach, a STOP, or vehicle emails stopped. */
  | { how: "drop" };

/** A message about one vehicle: the email's lead and lines, and the text's words. */
interface VehicleMessage {
  kind: VehicleMailKind;
  carId: string;
  /** What the message is about, for its key: the same news always gives the same key. */
  about: string;
  lead: string;
  lines: string[];
  nhtsa: boolean;
  text: string;
}

/** The keys of a vehicle message: one for its text, one for its email. 40 hexadecimal each. */
export function vehicleMessageKeys(message: Pick<VehicleMessage, "kind" | "carId" | "about">) {
  return {
    text: idempotencyKey("vehicle-alert-text", message.kind, message.carId, message.about),
    mail: idempotencyKey("vehicle-alert-mail", message.kind, message.carId, message.about),
  };
}

export class OwnerAlerts {
  constructor(private readonly deps: OwnerAlertDeps) {}

  /** One housekeeping pass: the lookups first, so news they find is told in the same pass. */
  async pass(): Promise<OwnerAlertPass> {
    const recallLookups = await this.lookUpRecalls();
    const recallsTold = await this.tellRecalls();
    const renewalsTold = await this.remindRenewals();
    const valueLookups = await this.watchValues();
    return { recallLookups, recallsTold, renewalsTold, valueLookups };
  }

  /**
   * Looks up the recalls of the saved vehicles that are due (never looked up, or not for
   * VEHICLE_RECALLS_EVERY_DAYS), each distinct model year, make and model once, at most
   * VEHICLE_RECALL_LOOKUPS_PER_PASS of them, and stores what each vehicle's answer lists. A lookup
   * that could not be made ends the step with nothing written for it: the desk's daily cap, or the
   * provider down, would refuse the next one too. Returns how many lookups it made.
   */
  async lookUpRecalls(): Promise<number> {
    const most = this.deps.settings.VEHICLE_RECALL_LOOKUPS_PER_PASS;
    if (most <= 0 || !this.deps.recalls.connected) {
      return 0;
    }
    const now = this.deps.clock.now();
    const cutoff = new Date(now.getTime() - this.deps.settings.VEHICLE_RECALLS_EVERY_DAYS * DAY_MS);
    const due = await systemRun(this.deps.db, (tx) =>
      tx
        .select({
          carId: householdCars.id,
          customerId: householdCars.customerId,
          modelYear: householdCars.modelYear,
          make: householdCars.make,
          model: householdCars.model,
        })
        .from(householdCars)
        .innerJoin(customers, eq(customers.id, householdCars.customerId))
        .leftJoin(vehicleWatch, eq(vehicleWatch.carId, householdCars.id))
        .where(
          and(
            isNull(customers.closingAt),
            or(isNull(vehicleWatch.recallsCheckedAt), lte(vehicleWatch.recallsCheckedAt, cutoff)),
          ),
        )
        .orderBy(
          sql`${vehicleWatch.recallsCheckedAt} asc nulls first`,
          asc(householdCars.createdAt),
        )
        .limit(RECALL_CARS_READ),
    );
    const groups = new Map<string, typeof due>();
    for (const car of due) {
      const key = JSON.stringify([car.modelYear, car.make.toLowerCase(), car.model.toLowerCase()]);
      const group = groups.get(key);
      if (group) {
        group.push(car);
      } else if (groups.size < most) {
        groups.set(key, [car]);
      }
    }
    let lookups = 0;
    for (const cars of groups.values()) {
      const [first] = cars;
      if (!first) {
        continue;
      }
      const result = await this.deps.recalls.lookUpCampaigns({
        year: first.modelYear,
        make: first.make,
        model: first.model,
      });
      this.deps.onProgress?.();
      if (result.outcome === "not_asked" && result.reason === "bad_query") {
        // A query no provider would take (a model year before NHTSA's list starts, say) will be
        // refused on every pass. Breaking here left that row first in line for good, and no
        // vehicle behind it was ever checked; it is stored as not matched, checked now, instead.
        for (const car of cars) {
          await this.storeRecalls(car, notMatchedAt(now), now);
        }
        continue;
      }
      if (result.outcome === "not_asked") {
        break;
      }
      lookups += 1;
      for (const car of cars) {
        await this.storeRecalls(car, result, now);
      }
    }
    return lookups;
  }

  /** Stores one vehicle's answer, under its customer's lock. */
  private async storeRecalls(
    car: { carId: string; customerId: string },
    result: Exclude<RecallCampaignsResult, { outcome: "not_asked" }>,
    now: Date,
  ): Promise<void> {
    const settings = this.deps.settings;
    await systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, car.customerId);
      if (!(await this.stillSaved(tx, car))) {
        return;
      }
      const [watch] = await tx
        .select({ listed: vehicleWatch.recallsListed })
        .from(vehicleWatch)
        .where(eq(vehicleWatch.carId, car.carId));
      if (result.outcome === "not_matched") {
        await this.upsertWatch(tx, car, {
          recallsCheckedAt: now,
          recallsMatched: false,
          recallsListed: null,
        });
        return;
      }
      const known = new Set(
        (
          await tx
            .select({ campaign: vehicleRecallCampaigns.campaign })
            .from(vehicleRecallCampaigns)
            .where(eq(vehicleRecallCampaigns.carId, car.carId))
        ).map((row) => row.campaign),
      );
      // The vehicle's first answer that listed anything at all: what it lists is told once, as
      // a summary, or kept as the baseline, by VEHICLE_RECALLS_FIRST.
      const first = (watch?.listed ?? null) === null && known.size === 0;
      const fresh = result.list.filter((campaign) => !known.has(campaign.campaign));
      if (fresh.length > 0) {
        await tx
          .insert(vehicleRecallCampaigns)
          .values(
            fresh.map((campaign) => ({
              carId: car.carId,
              customerId: car.customerId,
              campaign: campaign.campaign,
              reportedOn: campaign.reportedOn,
              parkWarning: campaign.parkWarning,
              foundFirst: first,
              news: newsOf(campaign, first, settings),
              seenAt: now,
            })),
          )
          .onConflictDoNothing();
      }
      await this.upsertWatch(tx, car, {
        recallsCheckedAt: now,
        recallsMatched: true,
        recallsListed: result.facts.campaigns,
      });
    });
  }

  /**
   * Tells each owner of the campaigns still to be told for their vehicles: one message for a
   * vehicle, by the way its owner is reached. Campaigns told, or that can never be told (nobody
   * to reach, a STOP, vehicle emails stopped), are marked so in the transaction that records the
   * message; ones that must wait (quiet hours, the day's cap, pacing) stay to be told by a later
   * pass. Returns how many vehicles it told of.
   */
  async tellRecalls(): Promise<number> {
    const due = await systemRun(this.deps.db, (tx) =>
      tx
        .selectDistinct({
          carId: vehicleRecallCampaigns.carId,
          customerId: vehicleRecallCampaigns.customerId,
        })
        .from(vehicleRecallCampaigns)
        .innerJoin(customers, eq(customers.id, vehicleRecallCampaigns.customerId))
        .where(and(eq(vehicleRecallCampaigns.news, "pending"), isNull(customers.closingAt)))
        .limit(TELL_PER_PASS),
    );
    const channels = new Map<string, AlertChannel>();
    let told = 0;
    for (const car of due) {
      const channel = await this.channelFor(channels, car.customerId);
      const now = this.deps.clock.now();
      const recorded = await systemRun(this.deps.db, async (tx) => {
        await lockCustomer(tx, car.customerId);
        const [saved] = await tx
          .select({
            modelYear: householdCars.modelYear,
            make: householdCars.make,
            model: householdCars.model,
            listed: vehicleWatch.recallsListed,
          })
          .from(householdCars)
          .leftJoin(vehicleWatch, eq(vehicleWatch.carId, householdCars.id))
          .where(
            and(eq(householdCars.id, car.carId), eq(householdCars.customerId, car.customerId)),
          );
        const pending = await tx
          .select()
          .from(vehicleRecallCampaigns)
          .where(
            and(
              eq(vehicleRecallCampaigns.carId, car.carId),
              eq(vehicleRecallCampaigns.news, "pending"),
            ),
          );
        if (!saved || pending.length === 0) {
          return undefined;
        }
        const message = recallMessage(car.carId, saved, pending);
        const outcome = await this.tell(tx, car.customerId, channel, message, now);
        if (outcome.how === "wait") {
          return undefined;
        }
        await tx
          .update(vehicleRecallCampaigns)
          .set(
            outcome.how === "send"
              ? { news: "told", toldAt: now }
              : { news: "dropped", toldAt: null },
          )
          .where(
            and(
              eq(vehicleRecallCampaigns.carId, car.carId),
              eq(vehicleRecallCampaigns.news, "pending"),
              inArray(
                vehicleRecallCampaigns.campaign,
                pending.map((row) => row.campaign),
              ),
            ),
          );
        return outcome.how === "send" ? outcome.actions : [];
      });
      if (recorded && recorded.length > 0) {
        told += 1;
        await this.dispatch(car.customerId, recorded);
      }
    }
    return told;
  }

  /**
   * Reminds each owner of a registration or insurance renewal date as it reaches each step of
   * VEHICLE_RENEWAL_DAYS on their own clock, once a step. A reminder that can never go is marked
   * told all the same, so it is not asked about again; one that must wait is asked about by the
   * next pass, and once a nearer step is reached that one is told in its place. A date that has
   * passed sends nothing. Returns how many it recorded.
   */
  async remindRenewals(): Promise<number> {
    const steps = this.deps.settings.VEHICLE_RENEWAL_DAYS;
    const farthest = Math.max(...steps);
    const now = this.deps.clock.now();
    // A day on either side of the UTC date, since the customer's own day may differ from it.
    const utcToday = now.toISOString().slice(0, 10);
    const due = await systemRun(this.deps.db, (tx) =>
      tx
        .select({
          id: vehicleRenewals.id,
          customerId: vehicleRenewals.customerId,
          dueOn: vehicleRenewals.dueOn,
          toldDays: vehicleRenewals.toldDays,
          timezone: customers.timezone,
        })
        .from(vehicleRenewals)
        .innerJoin(customers, eq(customers.id, vehicleRenewals.customerId))
        .where(
          and(
            isNull(customers.closingAt),
            sql`${vehicleRenewals.dueOn} >= ${addDays(utcToday, -1)}::date`,
            sql`${vehicleRenewals.dueOn} <= ${addDays(utcToday, farthest + 1)}::date`,
            or(
              isNull(vehicleRenewals.toldDays),
              sql`${vehicleRenewals.toldDays} > ${Math.min(...steps)}`,
            ),
          ),
        )
        .orderBy(asc(vehicleRenewals.dueOn))
        .limit(RENEWALS_PER_PASS),
    );
    const channels = new Map<string, AlertChannel>();
    let told = 0;
    for (const renewal of due) {
      const step = stepFor(daysBetween(todayOn(now, renewal.timezone), renewal.dueOn), steps);
      if (step === undefined || !stepOwed(step, renewal.toldDays)) {
        continue;
      }
      const channel = await this.channelFor(channels, renewal.customerId);
      const recorded = await systemRun(this.deps.db, async (tx) => {
        await lockCustomer(tx, renewal.customerId);
        const [row] = await tx
          .select({
            kind: vehicleRenewals.kind,
            dueOn: vehicleRenewals.dueOn,
            toldDays: vehicleRenewals.toldDays,
            carId: householdCars.id,
            modelYear: householdCars.modelYear,
            make: householdCars.make,
            model: householdCars.model,
            trim: householdCars.trim,
          })
          .from(vehicleRenewals)
          .innerJoin(householdCars, eq(householdCars.id, vehicleRenewals.carId))
          .where(
            and(
              eq(vehicleRenewals.id, renewal.id),
              eq(vehicleRenewals.customerId, renewal.customerId),
            ),
          );
        // Read again under the lock: the owner may have changed or cleared the date since.
        if (!row || row.dueOn !== renewal.dueOn || !stepOwed(step, row.toldDays)) {
          return undefined;
        }
        const [customer] = await tx
          .select({ timezone: customers.timezone })
          .from(customers)
          .where(eq(customers.id, renewal.customerId));
        const daysLeft = daysBetween(todayOn(now, customer?.timezone ?? ""), row.dueOn);
        if (stepFor(daysLeft, steps) !== step) {
          return undefined;
        }
        const words = renewalReminder(carName(row), row.kind, row.dueOn, daysLeft);
        const outcome = await this.tell(
          tx,
          renewal.customerId,
          channel,
          {
            kind: "vehicle_renewal",
            carId: row.carId,
            about: `${row.kind}:${row.dueOn}:${step}`,
            lead: words.lead,
            lines: [OWNER_ALERT_WORDS.renewalNextMail],
            nhtsa: false,
            text: words.text,
          },
          now,
        );
        if (outcome.how === "wait") {
          return undefined;
        }
        await tx
          .update(vehicleRenewals)
          .set({ toldDays: step, toldAt: now })
          .where(and(eq(vehicleRenewals.id, renewal.id), eq(vehicleRenewals.dueOn, row.dueOn)));
        return outcome.how === "send" ? outcome.actions : [];
      });
      if (recorded && recorded.length > 0) {
        told += 1;
        await this.dispatch(renewal.customerId, recorded);
      }
    }
    return told;
  }

  /**
   * Looks up the typical asking price of the saved vehicles that are due (never looked at, or not
   * for VEHICLE_VALUE_EVERY_DAYS), at most VEHICLE_VALUE_LOOKUPS_PER_PASS, near the ZIP code the
   * owner set on the Vehicles view, else their newest search's. The first figure is stored and
   * shown on the Vehicles view; a later one is told, and stored in its place, only when it moved
   * by VEHICLE_VALUE_MIN_DOLLARS and VEHICLE_VALUE_MIN_PERCENT both. A vehicle whose news would
   * have to wait now is not looked up this pass. A failed lookup ends the step with nothing
   * written. Returns how many lookups it made.
   */
  async watchValues(): Promise<number> {
    const settings = this.deps.settings;
    const most = settings.VEHICLE_VALUE_LOOKUPS_PER_PASS;
    const desk = this.deps.listings;
    if (most <= 0 || !desk) {
      return 0;
    }
    const now = this.deps.clock.now();
    const cutoff = new Date(now.getTime() - settings.VEHICLE_VALUE_EVERY_DAYS * DAY_MS);
    const searchZip = sql<
      string | null
    >`(select ${searches.postalCode} from ${searches} where ${searches.customerId} = ${householdCars.customerId} order by ${searches.createdAt} desc limit 1)`;
    const zip = sql<string | null>`coalesce(${vehicleAlertPrefs.postalCode}, ${searchZip})`;
    const due = await systemRun(this.deps.db, (tx) =>
      tx
        .select({
          carId: householdCars.id,
          customerId: householdCars.customerId,
          modelYear: householdCars.modelYear,
          make: householdCars.make,
          model: householdCars.model,
          postal: zip,
          told: vehicleWatch.valueMedian,
        })
        .from(householdCars)
        .innerJoin(customers, eq(customers.id, householdCars.customerId))
        .leftJoin(vehicleWatch, eq(vehicleWatch.carId, householdCars.id))
        .leftJoin(vehicleAlertPrefs, eq(vehicleAlertPrefs.customerId, householdCars.customerId))
        .where(
          and(
            isNull(customers.closingAt),
            or(isNull(vehicleWatch.valueCheckedAt), lte(vehicleWatch.valueCheckedAt, cutoff)),
            sql`${zip} is not null`,
          ),
        )
        .orderBy(sql`${vehicleWatch.valueCheckedAt} asc nulls first`, asc(householdCars.createdAt))
        .limit(most * 4),
    );
    const channels = new Map<string, AlertChannel>();
    let lookups = 0;
    for (const car of due) {
      if (lookups >= most) {
        break;
      }
      const postal = car.postal;
      if (postal === null || !/^\d{5}$/.test(postal)) {
        continue;
      }
      const channel = await this.channelFor(channels, car.customerId);
      // A figure already told can only become news: asked first whether news could go now,
      // so no lookup is spent on news that would have to wait.
      if (car.told !== null) {
        const reach = await systemRun(this.deps.db, (tx) =>
          this.reach(tx, car.customerId, channel, "vehicle_value", now),
        );
        if (reach.how === "wait") {
          continue;
        }
      }
      const radius = settings.VEHICLE_VALUE_RADIUS_MILES;
      let stats: { count: number; median: number | null };
      try {
        stats = await desk.priceStats(
          {
            makes: [car.make],
            models: [car.model],
            trims: [],
            years: [car.modelYear],
            inventory: ["used", "certified"],
            bodyTypes: [],
            drivetrains: [],
            fuelTypes: [],
            transmissions: [],
            priceMax: null,
            milesMax: null,
            colors: [],
            excludeColors: [],
            features: [],
            excludePreviousUse: [],
            postalCode: postal,
            radiusMiles: radius,
            listedAfter: null,
            vins: [],
            sort: "newest",
            limit: 1,
          },
          { customerId: car.customerId },
        );
      } catch {
        // The desk's budget, or the provider: the next lookup would fail the same way.
        break;
      } finally {
        this.deps.onProgress?.();
      }
      lookups += 1;
      const recorded = await systemRun(this.deps.db, (tx) =>
        this.storeValue(tx, { ...car, postal, radius }, stats, channel, this.deps.clock.now()),
      );
      if (recorded && recorded.length > 0) {
        await this.dispatch(car.customerId, recorded);
      }
    }
    return lookups;
  }

  /** Stores one vehicle's figure, and tells of it when it moved enough. The actions to send. */
  private async storeValue(
    tx: Tx,
    car: {
      carId: string;
      customerId: string;
      modelYear: number;
      make: string;
      model: string;
      postal: string;
      radius: number;
    },
    stats: { count: number; median: number | null },
    channel: AlertChannel,
    now: Date,
  ): Promise<string[] | undefined> {
    await lockCustomer(tx, car.customerId);
    if (!(await this.stillSaved(tx, car))) {
      return undefined;
    }
    const checkedOnly = { valueCheckedAt: now };
    if (stats.median === null || stats.count < SIMILAR_MIN) {
      // Too few similar vehicles for sale to say what is typical: nothing is told or kept.
      await this.upsertWatch(tx, car, checkedOnly);
      return undefined;
    }
    const figure = {
      valueCheckedAt: now,
      valueMedian: stats.median,
      valueCount: stats.count,
      valuePostal: car.postal,
      valueRadius: car.radius,
      valueAt: now,
    };
    const [watch] = await tx
      .select({
        median: vehicleWatch.valueMedian,
        postal: vehicleWatch.valuePostal,
        radius: vehicleWatch.valueRadius,
        at: vehicleWatch.valueAt,
      })
      .from(vehicleWatch)
      .where(eq(vehicleWatch.carId, car.carId));
    // The first figure, or one counted in another place than the last: shown on the page, not news.
    if (
      !watch ||
      watch.median === null ||
      watch.at === null ||
      watch.postal !== car.postal ||
      watch.radius !== car.radius
    ) {
      await this.upsertWatch(tx, car, figure);
      return undefined;
    }
    if (!movedEnough(watch.median, stats.median, this.deps.settings)) {
      await this.upsertWatch(tx, car, checkedOnly);
      return undefined;
    }
    const words = valueMoved({
      name: kindName(car),
      radius: car.radius,
      postal: car.postal,
      median: stats.median,
      previous: watch.median,
      previousAt: watch.at,
      count: stats.count,
    });
    const outcome = await this.tell(
      tx,
      car.customerId,
      channel,
      {
        kind: "vehicle_value",
        carId: car.carId,
        about: `${watch.median}:${stats.median}:${now.toISOString().slice(0, 10)}`,
        lead: words.lead,
        lines: [valueLine(stats.count)],
        nhtsa: false,
        text: words.text,
      },
      now,
    );
    if (outcome.how === "wait") {
      // Asked again next pass, with nothing kept of this figure.
      return undefined;
    }
    // Told, or shown on the page alone when no message can reach the owner.
    await this.upsertWatch(tx, car, figure);
    return outcome.how === "send" ? outcome.actions : [];
  }

  /**
   * Whether a message about a vehicle may reach its owner now, and how. Read under the
   * customer's lock, with the same rules as the check and the timers (docs/alerts.md): nothing to
   * a customer whose deletion has begun, who texted STOP or who has no way to be reached; a text
   * only outside quiet hours, under the day's cap and while pacing is open; an email under the
   * day's cap and while neither all email nor vehicle emails are stopped.
   */
  private async reach(
    tx: Tx,
    customerId: string,
    channel: AlertChannel,
    kind: VehicleMailKind,
    now: Date,
  ): Promise<Reach> {
    const [customer] = await tx
      .select({
        timezone: customers.timezone,
        unaskedOffAt: customers.unaskedOffAt,
        closingAt: customers.closingAt,
      })
      .from(customers)
      .where(eq(customers.id, customerId));
    if (!customer || customer.closingAt !== null || customer.unaskedOffAt !== null) {
      return { how: "drop" };
    }
    if (channel === "none") {
      return { how: "drop" };
    }
    const cap = this.deps.settings.UNASKED_TEXTS_PER_DAY;
    const today = await unaskedTextsToday(tx, {
      customerId,
      timezone: customer.timezone,
      now,
    });
    if (channel === "mail") {
      if ((await mailStopOf(tx, customerId, undefined, kind)) !== undefined) {
        return { how: "drop" };
      }
      return today < cap ? { how: "send", text: false, mail: true } : { how: "wait" };
    }
    if (mustWait(now, customer.timezone, this.deps.timers)) {
      return { how: "wait" };
    }
    const pacing = await pacingNow(
      tx,
      { customerId, timezone: customer.timezone, now },
      this.deps.pacing,
    );
    if (pacing.state === "opted_out") {
      return { how: "drop" };
    }
    if (pacing.state !== "open" || today >= cap) {
      return { how: "wait" };
    }
    // A member gets the text; the email too only with VEHICLE_ALERT_MAIL_TO_MEMBERS on, an
    // address to write to, no stop, and room under the day's cap for both.
    const mail =
      this.deps.settings.VEHICLE_ALERT_MAIL_TO_MEMBERS === "on" &&
      today + 2 <= cap &&
      (await mailStopOf(tx, customerId, undefined, kind)) === undefined &&
      (await mailAddressOf(tx, customerId)) !== undefined;
    return { how: "send", text: true, mail };
  }

  /** Records a message the way reach allows, in the caller's transaction. */
  private async tell(
    tx: Tx,
    customerId: string,
    channel: AlertChannel,
    message: VehicleMessage,
    now: Date,
  ): Promise<{ how: "send"; actions: string[] } | { how: "wait" } | { how: "drop" }> {
    const reach = await this.reach(tx, customerId, channel, message.kind, now);
    if (reach.how !== "send") {
      return reach;
    }
    const keys = vehicleMessageKeys(message);
    const actions: string[] = [];
    if (reach.text) {
      const { action } = await this.deps.outbox.record(tx, {
        customerId,
        kind: "message.send",
        idempotencyKey: keys.text,
        payload: {
          conversationId: await ensureCustomerConversation(tx, customerId),
          body: message.text,
          // A text of code's own; if it fails, no second text about that is raised.
          notice: true,
          // Unasked: the outbox checks the opt-out and quiet hours again at its claim, and the
          // day's cap counts it.
          unasked: true,
          // Texting is for members: a plan that ends between the record and the send (or a crash
          // that leaves the text to housekeeping) fails it unsent at the outbox.
          needs: "texting",
        },
        status: "approved",
        grant: allowMessageToCustomer(`an alert about the customer's own saved vehicle`),
      });
      actions.push(action.id);
    }
    if (reach.mail) {
      const { action } = await this.deps.outbox.record(tx, {
        customerId,
        kind: "mail.send",
        idempotencyKey: keys.mail,
        payload: {
          kind: message.kind,
          lead: message.lead,
          unasked: true,
          vehicle: { carId: message.carId, lines: message.lines, nhtsa: message.nhtsa },
        },
        status: "approved",
        grant: allowMessageToCustomer(`an email about the customer's own saved vehicle`),
      });
      actions.push(action.id);
    }
    return { how: "send", actions };
  }

  private async channelFor(
    known: Map<string, AlertChannel>,
    customerId: string,
  ): Promise<AlertChannel> {
    const found = known.get(customerId);
    if (found) {
      return found;
    }
    // Asked outside any transaction, with the check's own function.
    const channel = await this.deps.channelOf(customerId);
    known.set(customerId, channel);
    return channel;
  }

  /** Sends what was recorded, after its transaction committed. A failure stays on its action. */
  private async dispatch(customerId: string, actionIds: readonly string[]): Promise<void> {
    for (const id of actionIds) {
      await this.deps.outbox.dispatch(customerScope(this.deps.db, customerId), id);
    }
  }

  /** Whether the vehicle is still saved by the customer, whose deletion has not begun. */
  private async stillSaved(tx: Tx, car: { carId: string; customerId: string }): Promise<boolean> {
    const [row] = await tx
      .select({ id: householdCars.id })
      .from(householdCars)
      .innerJoin(customers, eq(customers.id, householdCars.customerId))
      .where(
        and(
          eq(householdCars.id, car.carId),
          eq(householdCars.customerId, car.customerId),
          isNull(customers.closingAt),
        ),
      );
    return row !== undefined;
  }

  private async upsertWatch(
    tx: Tx,
    car: { carId: string; customerId: string },
    set: Partial<typeof vehicleWatch.$inferInsert>,
  ): Promise<void> {
    await tx
      .insert(vehicleWatch)
      .values({ carId: car.carId, customerId: car.customerId, ...set })
      .onConflictDoUpdate({ target: vehicleWatch.carId, set });
  }
}

/** A not-matched answer made by code, for a vehicle whose query no provider would take. */
function notMatchedAt(checkedAt: Date): Extract<RecallCampaignsResult, { outcome: "not_matched" }> {
  return {
    outcome: "not_matched",
    facts: { matched: false, campaigns: 0, parkWarning: false, newestReportedOn: null, checkedAt },
  };
}

/** What a newly found campaign is: news to tell, or the baseline. */
export function newsOf(
  campaign: Pick<RecallCampaign, "parkWarning">,
  first: boolean,
  settings: Pick<OwnerAlertSettings, "VEHICLE_RECALLS_FIRST" | "VEHICLE_RECALLS_TELL">,
): "pending" | "baseline" {
  if (first) {
    return settings.VEHICLE_RECALLS_FIRST === "summary" ? "pending" : "baseline";
  }
  return settings.VEHICLE_RECALLS_TELL === "all" || campaign.parkWarning ? "pending" : "baseline";
}

/** Whether the typical price moved by both minimums since the figure told last. */
export function movedEnough(
  told: number,
  now: number,
  settings: Pick<OwnerAlertSettings, "VEHICLE_VALUE_MIN_DOLLARS" | "VEHICLE_VALUE_MIN_PERCENT">,
): boolean {
  const moved = Math.abs(now - told);
  return (
    moved > 0 &&
    moved >= settings.VEHICLE_VALUE_MIN_DOLLARS &&
    told > 0 &&
    (moved * 100) / told >= settings.VEHICLE_VALUE_MIN_PERCENT
  );
}

/** The message about a vehicle's campaigns still to be told: a first summary, or the new ones. */
function recallMessage(
  carId: string,
  car: { modelYear: number; make: string; model: string; listed: number | null },
  pending: readonly (typeof vehicleRecallCampaigns.$inferSelect)[],
): VehicleMessage {
  const newest = [...pending].sort(
    (a, b) =>
      (b.reportedOn ?? "").localeCompare(a.reportedOn ?? "") ||
      a.campaign.localeCompare(b.campaign),
  );
  const named = newest.slice(0, CAMPAIGNS_NAMED);
  const warning = pending.some((row) => row.parkWarning);
  const name = kindName(car);
  const words = pending.some((row) => row.foundFirst)
    ? recallSummary(name, Math.max(car.listed ?? 0, pending.length), warning)
    : recallNews(
        name,
        named.map((row) => row.campaign),
        pending.length,
        warning,
      );
  return {
    kind: "vehicle_recall",
    carId,
    about: pending
      .map((row) => row.campaign)
      .sort()
      .join(","),
    lead: words.lead,
    lines: [
      ...(warning ? [recallWarning(pending.length)] : []),
      OWNER_ALERT_WORDS.recallCaveat,
      ...named.map(campaignLine),
    ],
    nhtsa: true,
    text: words.text,
  };
}

/** Stops vehicle emails for a customer, by a press of the stop link. Pressing again keeps the first. */
export async function stopVehicleMail(db: Db, customerId: string, now: Date): Promise<boolean> {
  return systemRun(db, async (tx) => {
    const [customer] = await tx
      .select({ id: customers.id })
      .from(customers)
      .where(eq(customers.id, customerId));
    if (!customer) {
      return false;
    }
    await tx
      .insert(vehicleAlertPrefs)
      .values({ customerId, mailOffAt: now })
      .onConflictDoUpdate({
        target: vehicleAlertPrefs.customerId,
        set: { mailOffAt: sql`coalesce(${vehicleAlertPrefs.mailOffAt}, ${now})` },
      });
    return true;
  });
}

/** Turns vehicle emails back on: the customer's own press on the Vehicles view, behind a session. */
export async function vehicleMailOn(db: Db, customerId: string): Promise<void> {
  await systemRun(db, (tx) =>
    tx
      .update(vehicleAlertPrefs)
      .set({ mailOffAt: null })
      .where(eq(vehicleAlertPrefs.customerId, customerId)),
  );
}
