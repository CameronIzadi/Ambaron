// What the buyer's account page shows, read in one transaction and handed to the page as plain
// values, so that the page (src/account/account-page.ts) is a plain function of them and a test
// can build one by hand.
//
// It is read inside the buyer's own scope (Account.settings in src/account/service.ts opens it),
// so row security holds every query here to one buyer: nothing here names another customer, and
// nothing here could reach another's rows if it did. Every figure is the one code already
// decides with: the plan's limits from entitlementsFor, the month's texts as the allowance gate
// counts them, the searches as the search tools count places taken.

import { and, asc, count, desc, eq, gt, inArray } from "drizzle-orm";
import { entitlementsFor, type PlanSettings } from "../billing/entitlements.js";
import { monthStartOnClock, textsRunSince } from "../billing/meter.js";
import type { Tx } from "../db/client.js";
import { customerPhone } from "../db/queries.js";
import {
  customerCards,
  customers,
  listings,
  type Plan,
  searches as searchesTable,
} from "../db/schema.js";
import type { ListingRow } from "../listings/store.js";
import { cardText } from "../listings/wording.js";
import { fieldsOf, type SearchFields } from "../searches/fields.js";
import { buyerSearches, placesTaken } from "../searches/store.js";
import { readBackText } from "../searches/wording.js";
import { DEFAULT_TIMEZONE } from "../timers/settings.js";
import { maskPhone } from "./phone.js";

/** At most this many cars are shown under each search: as many as the design draws. */
export const CARS_PER_SEARCH = 3;

/** The buyer's plan and the month's use of it. Every number is one code decides with. */
export interface PlanFacts {
  plan: Plan;
  /** PLUS_PRICE_DOLLARS: what Plus costs a month. */
  plusPriceDollars: number;
  /** How many searches the plan lets run at once. */
  searchesMax: number;
  /** How many searches take a place under that limit now (placesTaken). */
  searchesRunning: number;
  /** How many times a day each search is checked. */
  checksPerDay: number;
  /** The buyer's texts this calendar month, on their clock, that a model answered. */
  textsUsed: number;
  /** How many the plan answers before the notice. */
  textsAllowed: number;
}

/** One car Ambaron has shown for a search, in the card's own words. */
export interface ShownCar {
  /** "2022 Honda CR-V EX". */
  name: string;
  /** "$25,480", a middle dot and "28,450 miles", or undefined when the row has neither. */
  priceAndMiles: string | undefined;
  /** "Miami, FL", or undefined when the row has no town. */
  town: string | undefined;
  /**
   * The price against similar cars for sale, in the card's own words ("About $1,100 under similar
   * cars"), and where the price stands on the page's scale: 0 to 100 in steps of 5, with 50 at the
   * middle price of the similar cars. The design draws it; readAccountView does not read it yet
   * (the stored figure is on the listing's row), so a page built from a real buyer shows none.
   */
  against?: { words: string; step: number } | undefined;
  /**
   * The card's out-the-door line ("Out the door: about $30,300 to $30,600"). The design draws it;
   * readAccountView does not work it out yet, so a page built from a real buyer shows none.
   */
  outTheDoor?: string | undefined;
}

/** One of the buyer's searches, as Ambaron read it back to them. */
export interface SearchFacts {
  /** What is watched, in the read-back's own words: "Used 2022 or newer Honda CR-V". */
  title: string;
  /** The read-back's second line: "Under $28,000. Within 50 miles of 33133." */
  details: string;
  state: "watching" | "paused";
  /** Newest first, at most CARS_PER_SEARCH. */
  cars: ShownCar[];
}

/** Everything the account page shows but the session's form token. */
export interface AccountFacts {
  maskedPhone: string | undefined;
  /**
   * The address the buyer gave when they signed up, typed or taken from their Google account. Not
   * verified by anything here: the account page works out its tag when it is read, from the
   * buyer's connected Google account (docs/account.md, "Signing in with Google").
   */
  email: string | undefined;
  improvementOn: boolean;
  plan: PlanFacts;
  /** Active ones newest first, then paused ones newest first, at most SEARCHES_SHOWN. */
  searches: SearchFacts[];
  /** How many active and paused searches the buyer has, shown or not. */
  searchesKept: number;
  /** The buyer's clock, which the month's count is read on and the plan's dates are written on. */
  timezone: string;
  /** When the page was read: a date is written with its year only when that is not this year. */
  now: Date;
}

/** At most this many searches are listed on the page: running ones first, then paused ones. */
export const SEARCHES_SHOWN = 20;

/** The fixed opening of a read-back's first line, which the page leaves to the search's state. */
const READ_BACK_OPENING = "Watching for: ";

/**
 * What the search is, in the words its read-back gave the buyer. The search's stored fields are
 * the truth the read-back was written from, and a changed search is a new row, so readBackText
 * over them gives the same two lines the buyer was texted. Only the first two are taken: the
 * third (how often it is checked) and the lead into the cars were true when it was sent and may
 * not be now. "Watching for:" is left off, because a paused search is not being watched, and the
 * page says its state beside it.
 */
function readBackWords(fields: SearchFields): { title: string; details: string } {
  const [watching = "", details = ""] = readBackText(fields, {
    checksPerDay: 1,
    cars: 0,
    change: false,
  }).split("\n");
  if (!watching.startsWith(READ_BACK_OPENING) || !watching.endsWith(".")) {
    // The read-back's wording has changed: shown as it is, which is still true of the search.
    return { title: watching, details };
  }
  const what = watching.slice(READ_BACK_OPENING.length, -1);
  return { title: what.charAt(0).toUpperCase() + what.slice(1), details };
}

/**
 * A shown car in the words of its card (cardText), handed only the facts the page shows: the
 * name and the line of price and miles. The card's other lines need what the page leaves out
 * (the photo, the dealer, the distance, the estimate), so they are not asked for. The photo's
 * count is given as enough so that the card adds no line about photos: the page shows none.
 */
function shownCar(row: ListingRow, now: Date, timezone: string): ShownCar {
  const [name = "", second] = cardText(
    {
      year: row.year,
      make: row.make,
      model: row.model,
      trim: row.trim,
      price: row.price,
      miles: row.miles,
      priceWithFees: null,
      similarMedian: null,
      similarCount: null,
      baseExteriorColor: null,
      dealerName: null,
      distanceMiles: null,
      listedAt: null,
      photoUrl: null,
      photoCount: 0,
      pageUrl: null,
    },
    { now, timezone, withAddress: false, photosMinForReal: 0 },
  ).split("\n");
  const town = [row.dealerCity, row.dealerState]
    .map((part) => part?.trim() ?? "")
    .filter((part) => part !== "")
    .join(", ");
  return {
    name,
    priceAndMiles: row.price === null && row.miles === null ? undefined : second,
    town: town === "" ? undefined : town,
  };
}

/**
 * Everything the account page shows. Call inside the buyer's own scope, with the customer id
 * from the session. Undefined when the scope holds no customer.
 */
export async function readAccountView(
  tx: Tx,
  input: { customerId: string; now: Date; plans: PlanSettings },
): Promise<AccountFacts | undefined> {
  const [buyer] = await tx
    .select({
      offAt: customers.improvementOffAt,
      plan: customers.plan,
      timezone: customers.timezone,
    })
    .from(customers)
    .where(eq(customers.id, input.customerId))
    .limit(1);
  if (!buyer) {
    return undefined;
  }
  const phone = await customerPhone(tx);
  const [card] = await tx
    .select({ data: customerCards.data })
    .from(customerCards)
    .where(eq(customerCards.customerId, input.customerId))
    .limit(1);
  // The card's email is written only by the buyer's first text, from their sign-up: the model
  // cannot set it. It is still read as data and checked for its type.
  const email = card?.data.email;

  // The month as the allowance gate counts it (src/billing/allowance.ts): the same start, from
  // the same timezone, and the same count. No text is being decided, so none is left out.
  const timezone = buyer.timezone ?? DEFAULT_TIMEZONE;
  const textsUsed = await textsRunSince(tx, {
    since: monthStartOnClock(input.now, timezone),
  });
  const allowed = entitlementsFor(buyer.plan, input.plans);

  // The running searches first and then the paused, each newest first, at most SEARCHES_SHOWN in
  // all: paused searches take no place, so a buyer can have any number, and newer paused ones
  // must never push a running one off the page. When more are kept than shown, the page says so.
  const running = await buyerSearches(tx, ["active"], SEARCHES_SHOWN);
  const paused = await buyerSearches(tx, ["paused"], SEARCHES_SHOWN - running.length);
  const [kept] = await tx
    .select({ total: count() })
    .from(searchesTable)
    .where(inArray(searchesTable.status, ["active", "paused"]));
  const searches: SearchFacts[] = [];
  for (const row of [...running, ...paused]) {
    const cars = await tx
      .select()
      .from(listings)
      .where(
        and(
          eq(listings.searchId, row.id),
          eq(listings.status, "shown"),
          // A row past its end is no longer Ambaron's to show, even before the sweep removes it.
          gt(listings.expiresAt, input.now),
        ),
      )
      // The latest text's cars first, and the cars of one text in the order the buyer read them.
      .orderBy(desc(listings.shownAt), asc(listings.shownSeq), desc(listings.id))
      .limit(CARS_PER_SEARCH);
    searches.push({
      ...readBackWords(fieldsOf(row)),
      state: row.status === "paused" ? "paused" : "watching",
      cars: cars.map((car) => shownCar(car, input.now, timezone)),
    });
  }

  return {
    maskedPhone: phone === undefined ? undefined : maskPhone(phone),
    email: typeof email === "string" && email ? email : undefined,
    improvementOn: buyer.offAt === null,
    plan: {
      plan: buyer.plan === "plus" ? "plus" : "free",
      plusPriceDollars: input.plans.PLUS_PRICE_DOLLARS,
      searchesMax: allowed.searchesMax,
      searchesRunning: await placesTaken(tx),
      checksPerDay: allowed.checkTimes.length,
      textsUsed,
      textsAllowed: allowed.textsPerMonth,
    },
    searches,
    searchesKept: Math.max(Number(kept?.total ?? 0), searches.length),
    timezone,
    now: input.now,
  };
}
