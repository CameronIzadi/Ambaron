// What the buyer's account pages show, read in one transaction and handed to the page as plain
// values, so that each view (src/account/account-page.ts) is a plain function of them and a test
// can build one by hand. Nothing of a search's words and nothing of a car is read: no view shows
// either.
//
// It is read inside the buyer's own scope (Account.settings in src/account/service.ts opens it),
// so row security holds every query here to one buyer: nothing here names another customer, and
// nothing here could reach another's rows if it did. Every figure is the one code already
// decides with: the plan's limits from entitlementsFor, the month's texts as the allowance gate
// counts them, the running searches as the search tools count places taken.

import { count, eq, inArray } from "drizzle-orm";
import { entitlementsFor, type PlanSettings } from "../billing/entitlements.js";
import { monthStartOnClock, textsRunSince } from "../billing/meter.js";
import type { Tx } from "../db/client.js";
import { customerPhone } from "../db/queries.js";
import { customerCards, customers, type Plan, searches as searchesTable } from "../db/schema.js";
import { placesTaken } from "../searches/store.js";
import { DEFAULT_TIMEZONE } from "../timers/settings.js";
import { maskPhone } from "./phone.js";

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
  /**
   * How many searches the buyer has that are not ended or replaced: running, paused, or still
   * waiting for their read-back to go out. A count and nothing of any search: the Plan view
   * chooses one fixed line by whether it is zero, and no view shows a search's words or a car.
   */
  searchesKept: number;
  /** The buyer's clock, which the month's count is read on and the plan's dates are written on. */
  timezone: string;
  /** When the page was read: a date is written with its year only when that is not this year. */
  now: Date;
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

  // Counted in the buyer's own scope, so row security holds it to their searches. A search whose
  // read-back has not gone out yet (pending) is counted, as it is among the places taken: the line
  // under the plan card never says "No searches yet" beside a count of one running.
  const [kept] = await tx
    .select({ total: count() })
    .from(searchesTable)
    .where(inArray(searchesTable.status, ["pending", "active", "paused"]));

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
    searchesKept: Number(kept?.total ?? 0),
    timezone,
    now: input.now,
  };
}
