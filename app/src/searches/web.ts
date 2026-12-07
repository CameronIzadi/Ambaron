// A search kept from the website (docs/searches.md, "The search on the website"): the customer's
// own form on /account/search makes, changes, pauses, resumes or stops a search, with no model in
// the way. The page is the read-back: a search saved here is active at once, and its first email
// goes at once with up to five cars that match now (docs/alerts.md, "Alerts by email").
//
// Every write is the owner's (the run role may not make a search active without a texted
// read-back, the trigger searches_read_back_first), so every statement here names the customer
// itself: row security does not apply to the owner. The customer is always the signed-in session's,
// handed in by src/http/searches.ts; nothing in a request names one. The provider is asked once
// before anything is stored, as save_search asks it, and a refusal stores nothing.

import { and, desc, eq, inArray, ne, or } from "drizzle-orm";
import { mailAddressOf } from "../account/service.js";
import type { Outbox } from "../actions/outbox.js";
import { MAIL_CARS_MAX } from "../actions/payloads.js";
import { allowMessageToCustomer } from "../agent/policy.js";
import { MAIL_WORDS } from "../alerts/mail.js";
import { markMailActiveIn, searchMailOnIn } from "../alerts/mail-store.js";
import type { PlanSettings } from "../billing/entitlements.js";
import { entitlementsIn } from "../billing/standing.js";
import type { Clock } from "../core/clock.js";
import type { Db, Tx } from "../db/client.js";
import { lockCustomer } from "../db/queries.js";
import { actions, customers, type SearchStatus, searches } from "../db/schema.js";
import { customerScope, systemRun } from "../db/scope.js";
import type { FoundListings, ListingDesk } from "../listings/desk.js";
import { carryShown, shownVins, storeListings } from "../listings/store.js";
import type { UnderstoodSearch } from "../listings/types.js";
import { DEFAULT_TIMEZONE } from "../timers/settings.js";
import {
  checkFields,
  columnsOf,
  type FieldArgs,
  fieldsOf,
  queryOf,
  RADIUS_DEFAULT,
  RADIUS_MAX,
  type SearchFields,
  type SearchRow,
} from "./fields.js";
import { timezoneOfZip } from "./timezone.js";
import { FIRST_RESULTS } from "./tools.js";
import { detailSentences, watchingWords } from "./wording.js";

/** The page's form, as typed: every field a string, empty when left blank. */
export interface SearchForm {
  make: string;
  model: string;
  yearFrom: string;
  yearTo: string;
  priceMax: string;
  milesMax: string;
  /** "new", "used" or "either". */
  condition: string;
  zip: string;
  miles: string;
}

export const EMPTY_FORM: SearchForm = {
  make: "",
  model: "",
  yearFrom: "",
  yearTo: "",
  priceMax: "",
  milesMax: "",
  condition: "either",
  zip: "",
  miles: String(RADIUS_DEFAULT),
};

/** Which field of the form is wrong, as the page names it. */
export type FormProblem = "make" | "years" | "price" | "mileage" | "zip" | "miles";

/** The longest a make or a model may be typed. */
export const NAME_MAX = 40;
/** The highest price or mileage the form takes, as a search's fields hold it. */
const FIGURE_MAX = 2_000_000;

/** A whole number typed into a field, with "$", "," and spaces allowed; null when left blank. */
function figureOf(typed: string, max: number): number | null | "bad" {
  const plain = typed.replace(/[$,\s]/g, "");
  if (plain === "") {
    return null;
  }
  if (!/^\d{1,9}$/.test(plain)) {
    return "bad";
  }
  const value = Number(plain);
  return value >= 1 && value <= max ? value : "bad";
}

/** A name typed into a field: control characters out, spaces folded, empty when blank. */
function nameOf(typed: string): string {
  return typed
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The form held to what a search may be, or the first field that is wrong. The fields are then
 * held once more by checkFields, the rule every search is saved by.
 */
export function readForm(form: SearchForm, now: Date): SearchFields | { problem: FormProblem } {
  const make = nameOf(form.make);
  const model = nameOf(form.model);
  if (make === "" || make.length > NAME_MAX || model.length > NAME_MAX) {
    return { problem: "make" };
  }
  const yearFrom = figureOf(form.yearFrom, 9999);
  const yearTo = figureOf(form.yearTo, 9999);
  if (yearFrom === "bad" || yearTo === "bad") {
    return { problem: "years" };
  }
  const priceMax = figureOf(form.priceMax, FIGURE_MAX);
  if (priceMax === "bad") {
    return { problem: "price" };
  }
  const milesMax = figureOf(form.milesMax, FIGURE_MAX);
  if (milesMax === "bad") {
    return { problem: "mileage" };
  }
  const zip = form.zip.trim();
  if (!/^\d{5}$/.test(zip)) {
    return { problem: "zip" };
  }
  const radius = figureOf(form.miles, RADIUS_MAX);
  if (radius === "bad") {
    return { problem: "miles" };
  }
  const args: FieldArgs = {
    makes: [make],
    ...(model === "" ? {} : { models: [model] }),
    ...(yearFrom === null ? {} : { year_min: yearFrom }),
    ...(yearTo === null ? {} : { year_max: yearTo }),
    ...(priceMax === null ? {} : { price_max: priceMax }),
    ...(milesMax === null ? {} : { miles_max: milesMax }),
    // "Used" is every car that is not new, certified ones included (inventoryAsked).
    inventory: form.condition === "new" ? ["new"] : form.condition === "used" ? ["used"] : [],
    postal_code: zip,
    radius_miles: radius ?? RADIUS_DEFAULT,
  };
  const fields = checkFields(args, now);
  if ("refused" in fields) {
    // Past the checks above only the years can be refused: out of range, or the wrong way round.
    return { problem: "years" };
  }
  return fields;
}

/** A stored search as the form shows it, for Change. */
export function formOf(fields: SearchFields): SearchForm {
  const figure = (value: number | null) => (value === null ? "" : String(value));
  return {
    make: fields.makes[0] ?? "",
    model: fields.models[0] ?? "",
    yearFrom: figure(fields.yearMin),
    yearTo: figure(fields.yearMax),
    priceMax: figure(fields.priceMax),
    milesMax: figure(fields.milesMax),
    condition: fields.inventory.includes("new")
      ? fields.inventory.includes("used")
        ? "either"
        : "new"
      : fields.inventory.includes("used")
        ? "used"
        : "either",
    zip: fields.postalCode,
    miles: String(fields.radiusMiles),
  };
}

/** What the provider read from a sentence, laid into the form. A ZIP typed with it wins. */
export function formOfUnderstood(read: UnderstoodSearch, typedZip: string): SearchForm {
  const figure = (value: number | null) => (value === null ? "" : String(value));
  const zip = /^\d{5}$/.test(typedZip.trim()) ? typedZip.trim() : (read.postalCode ?? "");
  return {
    make: read.make ?? "",
    model: read.model ?? "",
    yearFrom: figure(read.yearMin),
    yearTo: figure(read.yearMax),
    priceMax: figure(read.priceMax),
    milesMax: figure(read.milesMax),
    condition: read.inventory ?? "either",
    zip,
    miles: String(read.radiusMiles ?? RADIUS_DEFAULT),
  };
}

/** One of the customer's searches as the page shows it: its words and its state, never a car. */
export interface WebSearchView {
  id: string;
  status: "active" | "paused";
  /** What it watches for, in the words the texts use (watchingWords). */
  words: string;
  /** The rest of the fields, a sentence each (detailSentences). */
  details: string[];
  /** When it is checked next; null for a search not yet given its first time. */
  nextCheckAt: Date | null;
  /** Whether the customer has stopped this search's emails. */
  mailOff: boolean;
  form: SearchForm;
}

export interface WebSearchList {
  searches: WebSearchView[];
  /** The most searches the plan keeps running. */
  max: number;
  /** Whether the customer has stopped every email from Ambaron. */
  allMailOff: boolean;
  /** The customer's timezone, for the next check's time. */
  timezone: string;
}

export type SaveOutcome =
  | { saved: string }
  | { problem: FormProblem }
  | {
      /** "not_found": the provider matched nothing to the make or model as typed. */
      refused: "not_connected" | "at_limit" | "provider" | "not_found" | "gone" | "closing";
    };

export type UnderstandOutcome =
  | { form: SearchForm }
  | { refused: "too_short" | "not_read" | "not_connected" };

export type StatusOutcome = "done" | "not_found" | "at_limit" | "closing";

export interface WebSearchDeps {
  db: Db;
  clock: Clock;
  listings: ListingDesk;
  outbox: Outbox;
  planSettings: PlanSettings;
  /** Whether email to customers is on: the first email is recorded only then. */
  mailOn: boolean;
}

/** The statuses of a search the page shows and acts on. */
const SHOWN: readonly SearchStatus[] = ["active", "paused"];

/**
 * How many of the customer's searches take a place under the plan's limit, as placesTaken counts
 * them in the buyer's scope (src/searches/store.ts), with the customer named for the owner.
 */
async function placesOf(tx: Tx, customerId: string, leavingOut?: string): Promise<number> {
  const rows = await tx
    .select({ id: searches.id })
    .from(searches)
    .leftJoin(actions, eq(actions.id, searches.readBackActionId))
    .where(
      and(
        eq(searches.customerId, customerId),
        inArray(searches.status, ["active", "pending"]),
        or(
          ne(searches.status, "pending"),
          inArray(actions.status, ["approved", "sending", "sent"]),
        ),
        leavingOut ? ne(searches.id, leavingOut) : undefined,
      ),
    );
  return rows.length;
}

/** The customer's search by id, only theirs. */
async function searchOf(tx: Tx, customerId: string, id: string): Promise<SearchRow | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return undefined;
  }
  const [row] = await tx
    .select()
    .from(searches)
    .where(and(eq(searches.id, id), eq(searches.customerId, customerId)))
    .limit(1);
  return row;
}

/** Whether the customer is being deleted: nothing is written for them then. */
async function closing(tx: Tx, customerId: string): Promise<boolean> {
  const [row] = await tx
    .select({ closingAt: customers.closingAt })
    .from(customers)
    .where(eq(customers.id, customerId));
  return !row || row.closingAt !== null;
}

/** The key of a search's first email: one for each search, so a second press sends nothing more. */
export function firstMailKey(searchId: string): string {
  return `mail-first:${searchId}`;
}

export class WebSearches {
  constructor(private readonly deps: WebSearchDeps) {}

  /** The customer's running and paused searches, newest first, and the plan's limit. */
  async list(customerId: string): Promise<WebSearchList> {
    return systemRun(this.deps.db, async (tx) => {
      const rows = await tx
        .select()
        .from(searches)
        .where(and(eq(searches.customerId, customerId), inArray(searches.status, [...SHOWN])))
        .orderBy(desc(searches.createdAt), desc(searches.id))
        .limit(20);
      const allowed = await entitlementsIn(tx, customerId, this.deps.planSettings);
      const [customer] = await tx
        .select({ mailOffAt: customers.mailOffAt, timezone: customers.timezone })
        .from(customers)
        .where(eq(customers.id, customerId));
      return {
        searches: rows.map((row) => {
          const fields = fieldsOf(row);
          return {
            id: row.id,
            status: row.status === "paused" ? "paused" : "active",
            words: watchingWords(fields),
            details: detailSentences(fields),
            nextCheckAt: row.status === "active" ? row.nextCheckAt : null,
            mailOff: row.mailOffAt !== null,
            form: formOf(fields),
          };
        }),
        max: allowed.searchesMax,
        allMailOff: customer?.mailOffAt != null,
        timezone: customer?.timezone ?? DEFAULT_TIMEZONE,
      };
    });
  }

  /** One sentence read by the listings provider into the form. Nothing is stored. */
  async understand(
    customerId: string,
    sentence: string,
    typedZip: string,
  ): Promise<UnderstandOutcome> {
    if (!this.deps.listings.connected) {
      return { refused: "not_connected" };
    }
    if (Array.from(sentence.trim()).length < 2) {
      return { refused: "too_short" };
    }
    try {
      const read = await this.deps.listings.understand(
        sentence,
        /^\d{5}$/.test(typedZip.trim()) ? typedZip.trim() : null,
        this.deps.clock.now(),
        { customerId },
      );
      if (read.make === null && read.model === null) {
        return { refused: "not_read" };
      }
      return { form: formOfUnderstood(read, typedZip) };
    } catch {
      return { refused: "not_read" };
    }
  }

  /**
   * Saves the form as a search, or as a change of one of the customer's searches (`replaces`),
   * active at once, and records and sends its first email. The provider is asked once first.
   */
  async save(customerId: string, form: SearchForm, replaces?: string): Promise<SaveOutcome> {
    const now = this.deps.clock.now();
    const fields = readForm(form, now);
    if ("problem" in fields) {
      return fields;
    }
    if (!this.deps.listings.connected) {
      return { refused: "not_connected" };
    }
    const early = await systemRun(this.deps.db, async (tx) => {
      const allowed = await entitlementsIn(tx, customerId, this.deps.planSettings);
      const old = replaces === undefined ? undefined : await searchOf(tx, customerId, replaces);
      return {
        max: allowed.searchesMax,
        taken: await placesOf(tx, customerId, old?.id),
        old,
        closing: await closing(tx, customerId),
      };
    });
    if (early.closing) {
      return { refused: "closing" };
    }
    if (replaces !== undefined && (!early.old || !SHOWN.includes(early.old.status))) {
      return { refused: "gone" };
    }
    if (early.taken >= early.max) {
      return { refused: "at_limit" };
    }
    let found: FoundListings;
    try {
      // Before the search is stored, so no search id is named: the desk records the cost
      // against the customer.
      found = await this.deps.listings.search(queryOf(fields, now, { limit: FIRST_RESULTS }), {
        customerId,
      });
    } catch {
      return { refused: "provider" };
    }
    if (found.warnings.length > 0) {
      return { refused: "not_found" };
    }
    const first = found.listings.slice(0, FIRST_RESULTS);
    const stored = await systemRun(
      this.deps.db,
      async (
        tx,
      ): Promise<
        { saved: string; mail?: string } | { refused: "at_limit" | "gone" | "closing" }
      > => {
        await lockCustomer(tx, customerId);
        if (await closing(tx, customerId)) {
          return { refused: "closing" };
        }
        // Asked again under the lock, where nothing can change between the check and the write.
        const allowed = await entitlementsIn(tx, customerId, this.deps.planSettings);
        const old = replaces === undefined ? undefined : await searchOf(tx, customerId, replaces);
        if (replaces !== undefined && (!old || !SHOWN.includes(old.status))) {
          return { refused: "gone" };
        }
        if ((await placesOf(tx, customerId, old?.id)) >= allowed.searchesMax) {
          return { refused: "at_limit" };
        }
        const [row] = await tx
          .insert(searches)
          .values({
            customerId,
            status: "active",
            ...columnsOf(fields),
            replaces: old?.id ?? null,
            createdAt: now,
          })
          .returning({ id: searches.id });
        if (!row) {
          throw new Error("the search was not stored");
        }
        const seen = old ? await shownVins(tx, old.id, now) : new Map<string, Date | null>();
        const cars = await storeListings(tx, customerId, row.id, first, now, "saved", {
          shownLife: new Set(seen.keys()),
        });
        if (old) {
          // The change replaces the old search, and the cars already shown for it are carried
          // over, so none is shown again (carryShown), as a texted change's read-back does.
          await tx
            .update(searches)
            .set({ status: "replaced", endedAt: now })
            .where(and(eq(searches.id, old.id), inArray(searches.status, [...SHOWN])));
          await carryShown(tx, { from: old.id, to: row.id }, now);
        }
        // The customer's clock, from the ZIP code, as a texted search sets it.
        const timezone = timezoneOfZip(fields.postalCode);
        if (timezone) {
          await tx.update(customers).set({ timezone }).where(eq(customers.id, customerId));
        }
        await markMailActiveIn(tx, customerId, now);
        // The first email: only with email to customers on and an address to send it to.
        if (!this.deps.mailOn || (await mailAddressOf(tx, customerId)) === undefined) {
          return { saved: row.id };
        }
        const shown = cars.filter((car) => !seen.has(car.vin)).slice(0, MAIL_CARS_MAX);
        const { action } = await this.deps.outbox.record(tx, {
          customerId,
          kind: "mail.send",
          idempotencyKey: firstMailKey(row.id),
          payload: {
            kind: "first",
            searchId: row.id,
            lead: shown.length > 0 ? MAIL_WORDS.firstLead : MAIL_WORDS.firstNoneLead,
            ...(shown.length > 0 ? { cars: shown.map((car) => car.id) } : {}),
          },
          status: "approved",
          grant: allowMessageToCustomer(
            "the first email of a search the customer saved on the website, to their own address",
          ),
        });
        return { saved: row.id, mail: action.id };
      },
    );
    if ("refused" in stored) {
      return stored;
    }
    if (stored.mail !== undefined) {
      // The outcome is the outbox's: a failure is kept on the action, and an unknown outcome is
      // never tried again. The search is saved whatever became of its email.
      await this.deps.outbox.dispatch(customerScope(this.deps.db, customerId), stored.mail);
    }
    return { saved: stored.saved };
  }

  /** Pauses a running search: it is not checked until resumed. */
  pause(customerId: string, id: string): Promise<StatusOutcome> {
    return this.move(customerId, id, ["active"], "paused");
  }

  /** Resumes a paused search, inside the plan's limit, and turns its emails back on. */
  resume(customerId: string, id: string): Promise<StatusOutcome> {
    return this.move(customerId, id, ["paused"], "active");
  }

  /**
   * Resumes a search from the Resume link of the idle pause's email (docs/alerts.md, "Alerts by
   * email"): only while the pause that email told of is the search's state (idle_paused_at is
   * the link's moment; any later change of status cleared it, drizzle/0074), inside the plan's
   * limit. A link is not the customer's own form on the website, and it may have been forwarded,
   * so it never turns a stopped search's email back on.
   */
  resumeIdle(customerId: string, id: string, pausedAt: Date): Promise<StatusOutcome> {
    return this.move(customerId, id, ["paused"], "active", { idlePausedAt: pausedAt });
  }

  /** Stops a search for good. */
  stop(customerId: string, id: string): Promise<StatusOutcome> {
    return this.move(customerId, id, ["active", "paused"], "ended");
  }

  /**
   * One change of state under the customer's lock. A search already in the state asked for is the
   * outcome the customer asked for, and answers "done".
   */
  private move(
    customerId: string,
    id: string,
    from: readonly SearchStatus[],
    to: "active" | "paused" | "ended",
    link?: { idlePausedAt: Date },
  ): Promise<StatusOutcome> {
    const now = this.deps.clock.now();
    return systemRun(this.deps.db, async (tx) => {
      await lockCustomer(tx, customerId);
      if (await closing(tx, customerId)) {
        return "closing";
      }
      const row = await searchOf(tx, customerId, id);
      if (!row) {
        return "not_found";
      }
      if (row.status === to) {
        return "done";
      }
      if (!from.includes(row.status)) {
        return "not_found";
      }
      // A Resume link works only for the one idle pause it was made for.
      if (link && row.idlePausedAt?.getTime() !== link.idlePausedAt.getTime()) {
        return "not_found";
      }
      if (to === "active") {
        const allowed = await entitlementsIn(tx, customerId, this.deps.planSettings);
        if ((await placesOf(tx, customerId)) >= allowed.searchesMax) {
          return "at_limit";
        }
      }
      await tx
        .update(searches)
        .set({
          status: to,
          ...(to === "ended" ? { endedAt: now } : {}),
          // The check counts lateness from a resume (docs/searches.md, rule 9).
          ...(to === "active" ? { resumedAt: now } : {}),
        })
        .where(and(eq(searches.id, row.id), inArray(searches.status, [...from])));
      await markMailActiveIn(tx, customerId, now);
      if (to === "active" && !link) {
        await searchMailOnIn(tx, customerId, row.id);
      }
      return "done";
    });
  }
}
