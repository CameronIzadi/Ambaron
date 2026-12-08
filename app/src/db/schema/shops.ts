// Tables of repair shops and calls to them (docs/shops.md): Ambaron's own list of shops, the same
// for every customer; the day's record of what the shop searches cost; and, for each customer,
// the shops a search found, the question that asked them to approve calls, and each call. How a
// table is added here is said at the top of pass.ts in this folder, and holds for every file of it.

import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { actions, customers } from "../schema.js";

const ts = (name: string) => timestamp(name, { withTimezone: true });

/** What a shop is, as code decided it from the search's answer and its name (src/shops/checks.ts). */
export type ShopKind = "independent" | "chain" | "dealer" | "unknown";

/**
 * What became of reading a shop's own site for its number (src/shops/site-check.ts):
 * "confirmed", the number was printed there; "not_on_site", the pages were read and it was not;
 * "refused", the site or its robots file refused us; "unreadable", the site could not be read;
 * "no_site", the search gave no site of the shop's own; "not_checked", no reader is configured.
 */
export type ShopSiteState =
  | "confirmed"
  | "not_on_site"
  | "refused"
  | "unreadable"
  | "no_site"
  | "not_checked";

/** Where a shop's hours came from: its own page, or the weekday hours of SHOPS_DEFAULT_HOURS. */
export type ShopHoursSource = "page" | "default";

/**
 * A week of opening hours on the shop's own clock: for each day from Sunday (0) to Saturday (6),
 * the minutes after midnight it opens and closes, or null when it is closed all day.
 */
export type WeeklyHours = readonly (readonly [number, number] | null)[];

/**
 * Ambaron's own list of repair shops (docs/shops.md, "The shop list"): each shop once, by its
 * number in E.164, with what code established about it. A shared table, as `dealers` is: it has no
 * customer id and names nothing of a person, only a business, so a shop is checked once and its
 * "do not call" (asked_not_to_call_at) and a wrong number (phone_bad_at) hold for every customer.
 * The run role may read the columns a run shows and write nothing; every write is owner-role code
 * in src/shops/store.ts.
 */
export const shops = pgTable(
  "shops",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    street: text("street"),
    city: text("city"),
    /** Five digits, as the search gave it and code checked it against the ZIP list. */
    zip: text("zip"),
    /** +1 and ten digits, by libphonenumber-js, never a number a model composed unchecked. */
    phone: text("phone").notNull(),
    /** When the number was found printed on the shop's own site. Null while it is not. */
    phoneConfirmedAt: ts("phone_confirmed_at"),
    /** When a call reached someone who said it is not this shop. Never called again. */
    phoneBadAt: ts("phone_bad_at"),
    /** The shop's own site, https, as the desk's address checks hold it. Null for none. */
    website: text("website"),
    /** A page the search read for this shop, kept for the link under its card when it has no site. */
    sourceUrl: text("source_url"),
    kind: text("kind").$type<ShopKind>().notNull(),
    siteState: text("site_state").$type<ShopSiteState>().notNull(),
    hours: jsonb("hours").$type<WeeklyHours>().notNull(),
    hoursSource: text("hours_source").$type<ShopHoursSource>().notNull(),
    /** The IANA zone the shop's hours are read on, from its ZIP (or the asker's when it has none). */
    timeZone: text("time_zone").notNull(),
    /** When code last checked the shop: its site read, its hours set. */
    checkedAt: ts("checked_at").notNull(),
    /** When the shop asked not to be called. Holds for every customer, for good. */
    askedNotToCallAt: ts("asked_not_to_call_at"),
    /** When a call or a page said the shop is closed for good. */
    closedAt: ts("closed_at"),
    /** Calls with an outcome, and the last outcome's kind and time. */
    callsCount: integer("calls_count").notNull().default(0),
    lastOutcome: text("last_outcome"),
    lastOutcomeAt: ts("last_outcome_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("shops_phone").on(t.phone)],
);

/**
 * What each search for shops cost and how it ended, for the day's caps (SHOPS_SEARCHES_DAILY_MAX,
 * SHOPS_DAILY_SPEND_MICROS). It names no customer and no shop: a row says only when, what it cost
 * and how it ended, so it outlives a customer's deletion and the day's count stays whole. Closed:
 * only src/shops/store.ts reaches it, as the owner; the run role has no right on it.
 */
export const shopLookups = pgTable(
  "shop_lookups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    at: ts("at").notNull().defaultNow(),
    /** "asking" until the search answers; then "ok" or "failed". */
    state: text("state").notNull(),
    /** Millionths of a dollar, from the answer's own counts; null until known. */
    costMicros: integer("cost_micros"),
  },
  (t) => [index("shop_lookups_at").on(t.at)],
);

/** Where a customer's search for shops stands: being asked, answered with shops, or failed. */
export type ShopSearchState = "asking" | "done" | "failed";

/** One shop a search found, as it was shown: its row, its place in the list, its distance and link. */
export interface ShopShown {
  shopId: string;
  /** 1 to SHOPS_RESULTS_MAX, the order of the cards. */
  place: number;
  /** Miles between the two ZIP codes' centres, rounded; null when the shop's ZIP is not known. */
  miles: number | null;
  /** The link under the card: the shop's own site, or the page the search read. */
  link: string;
}

/**
 * One search for repair shops a customer's own text asked for (docs/shops.md, "The search"): the
 * vehicle as code read it from the customer's saved vehicle, the job in the customer's own words,
 * the ZIP code, and once answered the shops shown and why the others were left out. Keyed to the
 * text that asked (search_key), so a second try of the event asks nobody again. The run role may
 * read its own customer's rows and write none: src/shops/store.ts writes them, as the owner.
 */
export const shopSearches = pgTable(
  "shop_searches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    /** The key of the text and the vehicle and job it named (shopSearchKey). */
    searchKey: text("search_key").notNull(),
    state: text("state").$type<ShopSearchState>().notNull(),
    /**
     * The saved vehicle the search was for, by its id in household_cars. Not a link: a vehicle can
     * be removed while its search is kept, and its facts are copied below.
     */
    carId: uuid("car_id"),
    modelYear: integer("model_year").notNull(),
    make: text("make").notNull(),
    model: text("model").notNull(),
    trim: text("trim"),
    job: text("job").notNull(),
    zip: text("zip").notNull(),
    shown: jsonb("shown").$type<ShopShown[]>().notNull().default(sql`'[]'::jsonb`),
    /** The reason codes of the shops left out, one for each (src/shops/checks.ts, LEFT_OUT). */
    leftOut: text("left_out").array().notNull().default(sql`'{}'::text[]`),
    costMicros: integer("cost_micros"),
    /** Fixed words of why a search failed; null otherwise. */
    failure: text("failure"),
    createdAt: ts("created_at").notNull().defaultNow(),
    settledAt: ts("settled_at"),
  },
  (t) => [
    uniqueIndex("shop_searches_key").on(t.customerId, t.searchKey),
    index("shop_searches_customer").on(t.customerId, t.createdAt),
  ],
);

/** Why a call is made. The port's purposes (src/shops/caller.ts). */
export type ShopCallPurposeColumn = "quote" | "book" | "confirm_open";

/** Where a question that asks to approve calls stands. */
export type ShopCallAskState = "waiting" | "yes" | "no" | "lapsed" | "void";

/**
 * The one fixed question that asks a customer to approve calls to shops (docs/shops.md, "The
 * approval"): which search, which shops, why, what will be shared, and the digest of all of it as
 * it was shown, checked again at the YES and at the placing. At most one waits for a customer; a
 * new one voids the last. Written by the owner only; the run role may read its own.
 */
export const shopCallAsks = pgTable(
  "shop_call_asks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    searchId: uuid("search_id")
      .notNull()
      .references(() => shopSearches.id),
    /** The thread the question went to, where the answer and the outcomes go. */
    conversationId: uuid("conversation_id").notNull(),
    /** The key of the text whose run asked (shopAskKey), so a second try asks once. */
    askKey: text("ask_key").notNull(),
    shopIds: uuid("shop_ids").array().notNull(),
    purpose: text("purpose").$type<ShopCallPurposeColumn>().notNull(),
    /** The customer's first name, when they allowed it to be said; null otherwise. */
    firstName: text("first_name"),
    /** sha256 of what the question showed (askDigest in src/shops/store.ts). */
    digest: text("digest").notNull(),
    questionActionId: uuid("question_action_id").references(() => actions.id),
    state: text("state").$type<ShopCallAskState>().notNull().default("waiting"),
    /** The customer's event whose whole-message YES or NO settled it. */
    answerEventId: uuid("answer_event_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
    settledAt: ts("settled_at"),
    // Step 4: owner agent. The time the owner named for a booking, as they wrote it, for purpose
    // book only (docs/owner-agent.md, "Booking a time"); null for any other ask.
    bookWhen: text("book_when"),
  },
  (t) => [
    uniqueIndex("shop_call_asks_key").on(t.customerId, t.askKey),
    uniqueIndex("shop_call_asks_one_waiting").on(t.customerId).where(sql`${t.state} = 'waiting'`),
  ],
);

/** Where a call stands: approved and not yet handed to the caller, handed over, refused, or done. */
export type ShopCallState = "approved" | "placing" | "placed" | "refused" | "done";

/**
 * One call to one shop (docs/shops.md, "Calls"): its id is the call's idempotency key at the
 * caller. Made only from an approval (a customer's YES to a question of shop_call_asks, or the
 * approval of another part of the app, named by origin), placed once, and given one outcome, which
 * is final once stored. The number is the shop list's, copied when the call was approved. Written
 * by the owner only; the run role may read its own.
 */
export const shopCalls = pgTable(
  "shop_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    /** Who asked for the call and is told its outcome: "text" (a YES in the thread) or another part. */
    origin: text("origin").notNull(),
    /** The other part's own reference for the call, when origin is not "text". */
    originRef: text("origin_ref"),
    askId: uuid("ask_id").references(() => shopCallAsks.id),
    shopId: uuid("shop_id")
      .notNull()
      .references(() => shops.id),
    purpose: text("purpose").$type<ShopCallPurposeColumn>().notNull(),
    phone: text("phone").notNull(),
    /** Whether the number was confirmed on the shop's own site when the call was approved. */
    phoneConfirmed: boolean("phone_confirmed").notNull(),
    job: text("job").notNull(),
    modelYear: integer("model_year").notNull(),
    make: text("make").notNull(),
    model: text("model").notNull(),
    trim: text("trim"),
    mileage: integer("mileage"),
    firstName: text("first_name"),
    notBefore: ts("not_before").notNull(),
    notAfter: ts("not_after").notNull(),
    state: text("state").$type<ShopCallState>().notNull().default("approved"),
    /** The caller's refusal (ShopCallRefusal), when it refused. */
    refusal: text("refusal"),
    placedAt: ts("placed_at"),
    /** The outcome's kind and the outcome as recorded (a ShopCallOutcome), once and for good. */
    outcomeKind: text("outcome_kind"),
    outcome: jsonb("outcome").$type<Record<string, unknown>>(),
    outcomeAt: ts("outcome_at"),
    /** The text that told the customer, for origin "text". */
    toldActionId: uuid("told_action_id").references(() => actions.id),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("shop_calls_customer").on(t.customerId, t.createdAt),
    index("shop_calls_ask").on(t.askId),
    index("shop_calls_shop").on(t.shopId),
  ],
);
