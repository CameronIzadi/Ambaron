// The cars a household keeps (docs/vehicles.md, "The service"): list, add by VIN, add by year,
// make and model, and remove. The page and the text tools both come through here, so the rules are
// kept in one place:
//
// - Every write runs in the customer's own scope (row security) under the customer's lock, and
//   checks there that the account is open, that the car limit is not reached and that the VIN is
//   not kept already. Two adds at once take turns, so a household never holds more than its limit.
// - A car added by VIN carries only what the decoder said of it (vin.ts checks the VIN, the desk
//   reads the answer). A typed car carries the year, make and model the customer gave, cleaned and
//   held to the table's lengths, and nothing else.
// - The limit is asked of an injected function, so that whoever owns plans decides it.
//
// A car's facts are never changed: the run role cannot update a row (drizzle/0061). A change is a
// removal and an add.

import { and, asc, count, eq } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { householdCars } from "../db/schema/vehicles.js";
import { customerScope, type Scope } from "../db/scope.js";
import { standingOf } from "../deletion/closing.js";
import {
  cleanCarName,
  FIELD_MAX,
  latestModelYear,
  MODELS_FROM_YEAR,
  type VinDesk,
  YEAR_MIN,
} from "./desk.js";
import { type DecodedCar, VEHICLE_TYPES, type VinNotAskedReason } from "./types.js";
import { checkVin, type VinProblem } from "./vin.js";

/** One kept car, as the page and the tools show it. */
export interface Car {
  id: string;
  /** Null for a car typed by its year, make and model. */
  vin: string | null;
  modelYear: number;
  make: string;
  model: string;
  trim: string | null;
  bodyClass: string | null;
  fuel: string | null;
  entered: "vin" | "typed";
  createdAt: Date;
}

/** What the customer typed for a car with no VIN. */
export interface TypedCar {
  year: unknown;
  make: unknown;
  model: unknown;
}

/**
 * Why an add was refused. Each is a fixed reason; the page and the tools word it.
 *
 * - `at_limit`: the household keeps as many cars as its plan allows (`max`).
 * - `vin_invalid`: the VIN failed code's own check (`problem`); nothing was asked.
 * - `not_decoded`: the decoder answered and could not tell the car.
 * - `decoder_unavailable`: the decoder could not be asked (`reason`: off, over its cap, failed).
 * - `already_kept`: this VIN is one of the household's cars already.
 * - `typed_invalid`: a year, make or model that cannot be kept (`field`).
 * - `closing`: the account is being deleted.
 */
export type CarRefusal =
  | { refused: "at_limit"; max: number }
  | { refused: "vin_invalid"; problem: VinProblem }
  | { refused: "not_decoded" }
  | { refused: "decoder_unavailable"; reason: VinNotAskedReason }
  | { refused: "already_kept" }
  | { refused: "typed_invalid"; field: "year" | "make" | "model" }
  | { refused: "closing" };

/** What a VIN looks up to, before it is kept: the decoder's car, or why there is none. */
export type LookUpOutcome = { found: DecodedCar } | CarRefusal;

export type AddOutcome = { added: Car } | CarRefusal;

export type RemoveOutcome = { removed: Car } | { refused: "not_found" } | { refused: "closing" };

/**
 * The most cars a customer may keep, asked in the customer's own transaction: under the customer's
 * lock when a car is added, so that the plan read and the count beside it are of one moment.
 */
export type CarsMaxFor = (tx: Tx, customerId: string) => Promise<number>;

export interface CarsDeps {
  vins: VinDesk;
  carsMaxFor: CarsMaxFor;
  clock: Clock;
}

type Row = typeof householdCars.$inferSelect;

function carOf(row: Row): Car {
  return {
    id: row.id,
    vin: row.vin,
    modelYear: row.modelYear,
    make: row.make,
    model: row.model,
    trim: row.trim,
    bodyClass: row.bodyClass,
    fuel: row.fuel,
    entered: row.entered,
    createdAt: row.createdAt,
  };
}

/** Words that stay in capitals when a make is shown: initials, not names. */
const MAKE_INITIALS = new Set(["BMW", "GMC", "MG", "AMC", "BYD", "VW", "DS"]);

/**
 * A make as a person writes it. vPIC writes every make in capitals ("HONDA", "LAND ROVER",
 * "MERCEDES-BENZ"), so a make wholly in capitals is shown with each word capitalised ("Honda",
 * "Land Rover", "Mercedes-Benz"), except initials ("BMW", "GMC"). A make typed in mixed case is
 * shown as typed. Only for showing: the stored make is the decoder's.
 */
export function makeLabel(make: string): string {
  if (make !== make.toUpperCase()) {
    return make;
  }
  return make.replace(/[A-Z0-9]+/g, (word) =>
    MAKE_INITIALS.has(word) ? word : word.charAt(0) + word.slice(1).toLowerCase(),
  );
}

/** A car's name: "2003 Honda Accord", with the trim when the decoder gave one. */
export function carName(car: Pick<Car, "modelYear" | "make" | "model" | "trim">): string {
  const base = `${car.modelYear} ${makeLabel(car.make)} ${car.model}`;
  return car.trim ? `${base} ${car.trim}` : base;
}

/** Reads a typed model year: a whole number from YEAR_MIN to next year. */
export function readTypedYear(value: unknown, now: Date): number | undefined {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value : "";
  const trimmed = text.trim();
  if (!/^\d{4}$/.test(trimmed)) {
    return undefined;
  }
  const year = Number(trimmed);
  return year >= YEAR_MIN && year <= latestModelYear(now) ? year : undefined;
}

/**
 * Reads a typed make or model: cleaned as every outside name is, and refused (never cut) when it
 * is longer than the table keeps or nothing is left.
 */
export function readTypedName(value: unknown, max: number): string | undefined {
  if (typeof value !== "string" || value.trim().length > max) {
    return undefined;
  }
  return cleanCarName(value.trim(), max);
}

/** A name from a list, matched without regard to case or the spaces around it. */
function inList(names: readonly string[], typed: string): string | undefined {
  const wanted = typed.trim().toUpperCase();
  return names.find((name) => name.toUpperCase() === wanted);
}

export class Cars {
  constructor(private readonly deps: CarsDeps) {}

  /** The customer's cars, oldest first. */
  async list(scope: Scope): Promise<Car[]> {
    const rows = await scope.run((tx) =>
      tx
        .select()
        .from(householdCars)
        .where(eq(householdCars.customerId, scope.customerId))
        .orderBy(asc(householdCars.createdAt), asc(householdCars.id)),
    );
    return rows.map(carOf);
  }

  /** How many cars the customer may keep. */
  maxFor(scope: Scope): Promise<number> {
    return scope.run((tx) => this.deps.carsMaxFor(tx, scope.customerId));
  }

  /**
   * What a typed VIN stands for, without keeping it: checked, then refused at the limit or when it
   * is kept already (so no request is spent on a car that could not be added), then decoded.
   */
  async lookUp(scope: Scope, typedVin: unknown): Promise<LookUpOutcome> {
    const checked = checkVin(typeof typedVin === "string" ? typedVin : "");
    if (!checked.ok) {
      return { refused: "vin_invalid", problem: checked.problem };
    }
    const early = await this.roomFor(scope, checked.vin);
    if (early) {
      return early;
    }
    const decoded = await this.deps.vins.decode(checked.vin);
    if (decoded.outcome === "decoded") {
      return { found: decoded.car };
    }
    if (decoded.outcome === "not_decoded") {
      return { refused: "not_decoded" };
    }
    return { refused: "decoder_unavailable", reason: decoded.reason };
  }

  /**
   * Keeps a car by its VIN: looked up (a day's answer is cached), then written under the lock. With
   * a text's key (`addedKey`), a car that key already added is the answer, and nothing is asked.
   */
  async addByVin(scope: Scope, typedVin: unknown, addedKey?: string): Promise<AddOutcome> {
    const before = addedKey ? await this.addedBy(scope, addedKey) : undefined;
    if (before) {
      return { added: before };
    }
    const looked = await this.lookUp(scope, typedVin);
    if (!("found" in looked)) {
      return looked;
    }
    const car = looked.found;
    return this.write(scope, car.vin, addedKey, {
      vin: car.vin,
      modelYear: car.modelYear,
      make: car.make,
      model: car.model,
      trim: car.trim,
      bodyClass: car.bodyClass,
      fuel: car.fuel,
      entered: "vin",
      decodeCodes: car.codes,
      decodedAt: car.checkedAt,
    });
  }

  /**
   * Keeps a car by the year, make and model the customer gave. For a model year from 1996, a make
   * or model found in the decoder's lists takes the list's spelling; one not found, or a list that
   * could not be read, keeps the customer's own words, cleaned. With a text's key (`addedKey`), a
   * car that key already added is the answer.
   */
  async addTyped(scope: Scope, typed: TypedCar, addedKey?: string): Promise<AddOutcome> {
    const before = addedKey ? await this.addedBy(scope, addedKey) : undefined;
    if (before) {
      return { added: before };
    }
    const now = this.deps.clock.now();
    const year = readTypedYear(typed.year, now);
    if (year === undefined) {
      return { refused: "typed_invalid", field: "year" };
    }
    let make = readTypedName(typed.make, FIELD_MAX.make);
    if (make === undefined) {
      return { refused: "typed_invalid", field: "make" };
    }
    let model = readTypedName(typed.model, FIELD_MAX.model);
    if (model === undefined) {
      return { refused: "typed_invalid", field: "model" };
    }
    const early = await this.roomFor(scope, null);
    if (early) {
      return early;
    }
    if (year >= MODELS_FROM_YEAR) {
      const known = await this.knownMake(make);
      if (known) {
        make = known;
        const models = await this.deps.vins.models(known, year);
        if (models.outcome === "listed") {
          model = inList(models.names, model) ?? model;
        }
      }
    }
    return this.write(scope, null, addedKey, {
      vin: null,
      modelYear: year,
      make,
      model,
      trim: null,
      bodyClass: null,
      fuel: null,
      entered: "typed",
      decodeCodes: null,
      decodedAt: null,
    });
  }

  /** Removes one of the customer's cars by its id. Row security keeps it to their own. */
  async remove(scope: Scope, carId: unknown): Promise<RemoveOutcome> {
    if (typeof carId !== "string" || !/^[0-9a-f-]{36}$/i.test(carId)) {
      return { refused: "not_found" };
    }
    return scope.run(async (tx): Promise<RemoveOutcome> => {
      await lockCustomer(tx, scope.customerId);
      if ((await standingOf(tx, scope.customerId)) !== "open") {
        return { refused: "closing" };
      }
      const [row] = await tx
        .delete(householdCars)
        .where(and(eq(householdCars.id, carId), eq(householdCars.customerId, scope.customerId)))
        .returning();
      return row ? { removed: carOf(row) } : { refused: "not_found" };
    });
  }

  /**
   * The makes the decoder lists for cars, multipurpose vehicles and trucks together, once each and
   * sorted, or undefined when none of the three could be read. A household's car may be any of
   * them: Jeep and Ram list no "car".
   */
  async makes(): Promise<string[] | undefined> {
    const lists = await Promise.all(VEHICLE_TYPES.map((type) => this.deps.vins.makes(type)));
    const names = new Map<string, string>();
    let read = false;
    for (const list of lists) {
      if (list.outcome !== "listed") {
        continue;
      }
      read = true;
      for (const name of list.names) {
        if (!names.has(name.toUpperCase())) {
          names.set(name.toUpperCase(), name);
        }
      }
    }
    return read ? [...names.values()].sort((a, b) => a.localeCompare(b)) : undefined;
  }

  /** The models the decoder lists for a make in a year from 1996, or undefined. */
  async models(make: string, year: number): Promise<string[] | undefined> {
    if (year < MODELS_FROM_YEAR) {
      return undefined;
    }
    const list = await this.deps.vins.models(make, year);
    return list.outcome === "listed" ? list.names : undefined;
  }

  /** The latest model year a car may have: next year's. */
  latestYear(): number {
    return latestModelYear(this.deps.clock.now());
  }

  /** A typed make as the decoder's list spells it, or as typed when the list has no such make. */
  async spelledMake(make: string): Promise<string> {
    return (await this.knownMake(make)) ?? make;
  }

  private async knownMake(make: string): Promise<string | undefined> {
    const makes = await this.makes();
    return makes ? inList(makes, make) : undefined;
  }

  /**
   * Refuses early, before a request is spent: at the limit, or a VIN kept already. Read without
   * the lock, so write() asks both again under it.
   */
  private async roomFor(scope: Scope, vin: string | null): Promise<CarRefusal | undefined> {
    return scope.run(async (tx) => {
      if ((await standingOf(tx, scope.customerId)) !== "open") {
        return { refused: "closing" } as const;
      }
      const max = await this.deps.carsMaxFor(tx, scope.customerId);
      return this.refusalIn(tx, scope.customerId, vin, max);
    });
  }

  private async refusalIn(
    tx: Tx,
    customerId: string,
    vin: string | null,
    max: number,
  ): Promise<CarRefusal | undefined> {
    if (vin !== null) {
      const [kept] = await tx
        .select({ id: householdCars.id })
        .from(householdCars)
        .where(and(eq(householdCars.customerId, customerId), eq(householdCars.vin, vin)))
        .limit(1);
      if (kept) {
        return { refused: "already_kept" };
      }
    }
    const [held] = await tx
      .select({ cars: count() })
      .from(householdCars)
      .where(eq(householdCars.customerId, customerId));
    if ((held?.cars ?? 0) >= max) {
      return { refused: "at_limit", max };
    }
    return undefined;
  }

  /** The car one text's key added, if it added one: a second try of that text finds it. */
  private async addedBy(scope: Scope, addedKey: string): Promise<Car | undefined> {
    const [row] = await scope.run((tx) => this.keptBy(tx, scope.customerId, addedKey));
    return row ? carOf(row) : undefined;
  }

  private keptBy(tx: Tx, customerId: string, addedKey: string): Promise<Row[]> {
    return tx
      .select()
      .from(householdCars)
      .where(and(eq(householdCars.customerId, customerId), eq(householdCars.addedKey, addedKey)))
      .limit(1);
  }

  private async write(
    scope: Scope,
    vin: string | null,
    addedKey: string | undefined,
    values: Omit<typeof householdCars.$inferInsert, "customerId" | "id" | "createdAt" | "addedKey">,
  ): Promise<AddOutcome> {
    return scope.run(async (tx): Promise<AddOutcome> => {
      await lockCustomer(tx, scope.customerId);
      if ((await standingOf(tx, scope.customerId)) !== "open") {
        return { refused: "closing" };
      }
      // Asked again under the lock: two tries of one text at once take turns here.
      const [kept] = addedKey ? await this.keptBy(tx, scope.customerId, addedKey) : [];
      if (kept) {
        return { added: carOf(kept) };
      }
      const max = await this.deps.carsMaxFor(tx, scope.customerId);
      const refusal = await this.refusalIn(tx, scope.customerId, vin, max);
      if (refusal) {
        return refusal;
      }
      const [row] = await tx
        .insert(householdCars)
        .values({
          ...values,
          customerId: scope.customerId,
          createdAt: this.deps.clock.now(),
          addedKey: addedKey ?? null,
        })
        .returning();
      if (!row) {
        throw new Error("the car was not stored");
      }
      return { added: carOf(row) };
    });
  }
}

/**
 * The service for a website, where a session names the customer: each call opens that customer's
 * own scope (row security) and nothing else. The page never chooses the customer.
 */
export interface CustomerCars {
  list(customerId: string): Promise<Car[]>;
  maxFor(customerId: string): Promise<number>;
  lookUp(customerId: string, vin: unknown): Promise<LookUpOutcome>;
  addByVin(customerId: string, vin: unknown): Promise<AddOutcome>;
  addTyped(customerId: string, typed: TypedCar): Promise<AddOutcome>;
  remove(customerId: string, carId: unknown): Promise<RemoveOutcome>;
  makes(): Promise<string[] | undefined>;
  models(make: string, year: number): Promise<string[] | undefined>;
  spelledMake(make: string): Promise<string>;
  latestYear(): number;
}

export function customerCars(cars: Cars, db: Db): CustomerCars {
  const scope = (customerId: string) => customerScope(db, customerId);
  return {
    list: (customerId) => cars.list(scope(customerId)),
    maxFor: (customerId) => cars.maxFor(scope(customerId)),
    lookUp: (customerId, vin) => cars.lookUp(scope(customerId), vin),
    addByVin: (customerId, vin) => cars.addByVin(scope(customerId), vin),
    addTyped: (customerId, typed) => cars.addTyped(scope(customerId), typed),
    remove: (customerId, carId) => cars.remove(scope(customerId), carId),
    makes: () => cars.makes(),
    models: (make, year) => cars.models(make, year),
    spelledMake: (make) => cars.spelledMake(make),
    latestYear: () => cars.latestYear(),
  };
}
