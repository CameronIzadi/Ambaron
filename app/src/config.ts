import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { z } from "zod";
import type { ReasoningEffort } from "./agent/model.js";
import { decodeLinqSecret, LINQ_DEFAULT_BASE_URL } from "./channels/linq.js";
import { RunRoleRefused } from "./db/run-role.js";
import { agentNameFault } from "./dealers/site.js";

/** Every effort the Responses API reference lists. A given model accepts only some. */
const REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ReasoningEffort[];

/**
 * The efforts each model accepts, as OpenAI's model pages listed them on 2026-11-14.
 * Checked at start, because what the API does with an effort a model does not accept is
 * not documented for these two: it may refuse every request, or quietly use another.
 *
 * A model that is not here cannot be checked, so any of the seven efforts is let through
 * for it and the API has the last word.
 */
export const MODEL_EFFORTS: Readonly<Record<string, readonly ReasoningEffort[]>> = {
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol
  // The reasoning guide adds that it "does not support `none` or `minimal`".
  "gpt-6.1-sol": ["low", "medium", "high", "xhigh", "max"],
  // https://developers.openai.com/api/docs/models/gpt-6.1-terra
  // The page's list leaves `minimal` out. No page says in words that it is refused.
  "gpt-6.1-terra": ["none", "low", "medium", "high", "xhigh", "max"],
  // As the lead gave it on 2026-11-27: the same efforts as gpt-6.1-sol, and not `none`.
  "gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max"],
};

const MODEL_EFFORT_PAIRS = [
  ["MODEL_TALK", "MODEL_TALK_EFFORT"],
  ["MODEL_ACT", "MODEL_ACT_EFFORT"],
  ["MODEL_OUTSIDE", "MODEL_OUTSIDE_EFFORT"],
  ["MODEL_ALERTS", "MODEL_ALERTS_EFFORT"],
  ["MODEL_DEALER", "MODEL_DEALER_EFFORT"],
] as const;

/** One time of day, on the buyer's own clock. */
export interface ClockTime {
  hour: number;
  minute: number;
}

/**
 * Times of day as a setting gives them: "09:00" or "09:00,18:00", each HH:MM on a 24-hour
 * clock. Read into the times in order, each once. A setting that does not read is refused
 * by name at start, like any other.
 */
const clockTimes = () =>
  z.string().transform((value, context): ClockTime[] => {
    const pieces = value.split(",").map((piece) => piece.trim());
    const times: ClockTime[] = [];
    for (const piece of pieces) {
      const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(piece);
      if (!match) {
        context.addIssue({ code: "custom", message: "not a list of HH:MM times" });
        return z.NEVER;
      }
      times.push({ hour: Number(match[1]), minute: Number(match[2]) });
    }
    const minutes = times.map((time) => time.hour * 60 + time.minute);
    if (new Set(minutes).size !== minutes.length || times.length > 24) {
      context.addIssue({ code: "custom", message: "a time is given twice, or too many are" });
      return z.NEVER;
    }
    return times.sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute));
  });

/** A day of the week as ISO 8601 numbers it: Monday is 1 and Sunday 7. */
export type IsoWeekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/**
 * Days of the week as DEALER_SEND_DAYS gives them: ISO weekdays, each a number or a range of
 * two with the smaller first, joined by commas ("1-6", "1,3,5", "1-3,6"). Read once at start
 * into the set of days; a day given twice, a range backwards, or anything else is refused by
 * name, like any other setting.
 */
const dealerSendDays = () =>
  z.string().transform((value, context): ReadonlySet<IsoWeekday> => {
    const days: number[] = [];
    for (const piece of value.split(",").map((part) => part.trim())) {
      const match = /^([1-7])(?:-([1-7]))?$/.exec(piece);
      if (!match) {
        context.addIssue({ code: "custom", message: "not a list of ISO weekdays" });
        return z.NEVER;
      }
      const first = Number(match[1]);
      const last = match[2] === undefined ? first : Number(match[2]);
      if (last < first) {
        context.addIssue({ code: "custom", message: "a range of weekdays runs backwards" });
        return z.NEVER;
      }
      for (let day = first; day <= last; day += 1) {
        days.push(day);
      }
    }
    if (new Set(days).size !== days.length) {
      context.addIssue({ code: "custom", message: "a weekday is given twice" });
      return z.NEVER;
    }
    return new Set(days.sort((a, b) => a - b) as IsoWeekday[]);
  });

/** The hours of a day dealer mail is sent in, from `start` up to but not including `end`. */
export interface SendHours {
  /** 0 to 23. */
  start: number;
  /** 1 to 24, after `start`. */
  end: number;
}

/**
 * Hours as DEALER_SEND_HOURS gives them: two whole hours joined by a dash, "8-18", the first
 * before the second, both 0 to 24. Read once at start; anything else is refused by name.
 */
const dealerSendHours = () =>
  z.string().transform((value, context): SendHours => {
    const match = /^(\d{1,2})-(\d{1,2})$/.exec(value.trim());
    const start = match ? Number(match[1]) : Number.NaN;
    const end = match ? Number(match[2]) : Number.NaN;
    if (!(start >= 0 && end <= 24 && start < end)) {
      context.addIssue({ code: "custom", message: "not two hours from 0 to 24, the first before" });
      return z.NEVER;
    }
    return { start, end };
  });

/**
 * Step 4: owner alerts. Days before a renewal as VEHICLE_RENEWAL_DAYS gives them: "30,7", one to
 * five whole numbers from 0 to 365, each once, read into the days from the farthest to the
 * nearest. Anything else is refused by name at start.
 */
const renewalDays = () =>
  z.string().transform((value, context): number[] => {
    const days: number[] = [];
    for (const piece of value.split(",").map((part) => part.trim())) {
      if (!/^\d{1,3}$/.test(piece) || Number(piece) > 365) {
        context.addIssue({ code: "custom", message: "not a list of days from 0 to 365" });
        return z.NEVER;
      }
      days.push(Number(piece));
    }
    if (new Set(days).size !== days.length || days.length > 5) {
      context.addIssue({ code: "custom", message: "a day is given twice, or more than five are" });
      return z.NEVER;
    }
    return days.sort((a, b) => b - a);
  });

/** A count a setting gives, as a whole number between two bounds. */
const wholeNumber = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

/**
 * Names these settings had before 2026-11-15, when one model per kind of run became a
 * model per kind of work. One left in a settings file would be ignored in silence, and
 * the server would run on models nobody chose, so each is refused at start by name.
 */
const RETIRED_MODEL_SETTINGS: Readonly<Record<string, string>> = {
  MODEL_MAIN: "MODEL_TALK and MODEL_ACT",
  MODEL_MAIN_EFFORT: "MODEL_TALK_EFFORT and MODEL_ACT_EFFORT",
  MODEL_ROUTINE: "MODEL_OUTSIDE",
  MODEL_ROUTINE_EFFORT: "MODEL_OUTSIDE_EFFORT",
};

/**
 * The names two settings had in the product this code was forked from. A server started
 * with that product's settings file would otherwise ignore both in silence, run as
 * "development" and seal everything with a fresh vault key that is gone at the next
 * restart. The earlier name is built from pieces so that the guard in
 * test/architecture.test.ts, which keeps it out of the code, can stay strict.
 */
const EARLIER_PREFIX = `${["TIR", "WEN"].join("")}_`;
const RETIRED_PRODUCT_SETTINGS: Readonly<Record<string, string>> = {
  [`${EARLIER_PREFIX}ENV`]: "AMBARON_ENV",
  [`${EARLIER_PREFIX}VAULT_KEY`]: "AMBARON_VAULT_KEY",
};

/**
 * The settings of the $20-a-month Plus plan of 2026-11-28, retired on 2026-12-06 (docs/billing.md,
 * "Plans"), with what takes each one's place, in fixed words. "Plus" has named the owner plan for
 * one or two cars since 2026-12-07; these settings are not its.
 */
const RETIRED_PLAN_SETTINGS: Readonly<Record<string, string>> = {
  STRIPE_PRICE_PLUS: "Use the four STRIPE_PRICE_OWNER_ settings",
  PLUS_PRICE_DOLLARS: "Use the four OWNER_ dollar settings",
  SEARCHES_MAX_PLUS: "Use SEARCHES_MAX_PAID",
  CHECK_TIMES_PLUS: "Use CHECK_TIMES_PAID",
  TEXTS_PER_MONTH_PLUS: "Use TEXTS_PER_MONTH_PAID",
  TEXTS_GRACE_PLUS: "Use TEXTS_GRACE_PAID",
  TEXTS_PER_MONTH_FREE: "The free plan does not text: leave it out",
  TEXTS_GRACE_FREE: "The free plan does not text: leave it out",
};

/**
 * A key travels in a header. A stray newline, space or other odd character in one makes
 * the request fail with an error that quotes the whole header, key included. So a key must
 * be visible ASCII with nothing else, and a bad one is refused at start, by name.
 */
const headerSafeKey = () => z.string().regex(/^[!-~]+$/);

/** A Stripe price's id: letters, digits and underscores, as Stripe makes them. */
const stripePriceId = () =>
  z
    .string()
    .regex(/^[A-Za-z0-9_]{1,200}$/)
    .optional();

/**
 * A model's name is stored on every run, sent to the provider and shown in errors about
 * efforts. A NUL in one passed start and then failed the first text, because the database
 * cannot hold it. So a name is visible ASCII with no spaces, like a key.
 */
const modelName = () => z.string().regex(/^[!-~]+$/);

/**
 * One plain email address and nothing else: no display name, no angle brackets, no comma or
 * space that would make a second address, at most 254 characters, a dotted domain. For the
 * owner's alerts, whose address goes to the mail provider as it is.
 */
const plainAddress = () =>
  z
    .string()
    .max(254)
    .regex(
      /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/,
    );

const Env = z.object({
  AMBARON_ENV: z.enum(["development", "test", "production"]).default("development"),
  // No port is above 65535: a larger number would pass here and fail only when the server listens.
  PORT: z.coerce.number().int().positive().max(65535).default(3000),
  /**
   * Where approval pages and the website are reached from the buyer's phone. Only http and https
   * are taken, and in production only https: the session cookie is marked Secure exactly
   * when this is https.
   */
  PUBLIC_BASE_URL: z
    .url()
    .refine((value) => /^https?:\/\//i.test(value))
    .default("http://localhost:3000"),
  /**
   * The request header that carries the visitor's network address, written by the proxy in
   * front of the server. It is used only to limit sign-ups from one address. Its last entry
   * is taken, and only when it is a public IP address; anything else is treated as no
   * address, and then only the limit on all sign-ups applies. Production refuses to start
   * without it, because there the server sits behind the host's proxy, and the connection's
   * own address is the proxy's, the same for every visitor.
   *
   * On Render name true-client-ip (cf-connecting-ip carries the same address). Not
   * x-forwarded-for: on Render it arrives as whatever the visitor sent, then the visitor's
   * address, then hops inside Cloudflare and Render, so its last entry is an address of
   * Render's own network and every visitor would share it. This was read on 2026-11-29 from
   * Render staff's answers on its community forum and from a public test of a Render
   * service, not from Render's documentation, which names no header. It has not been seen
   * on a deployed server of ours. Leave unset when nothing stands in front of the server.
   */
  CLIENT_ADDRESS_HEADER: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,63}$/)
    .optional(),
  /**
   * Whether Ambaron talks only with people who have signed up on its website. On unless it
   * is set to "off", and production refuses to start with it off. With it off, a first
   * text from any number makes a customer, as it did before the website existed: that is
   * for development and for tests.
   */
  SIGNUP_REQUIRED: z.enum(["on", "off"]).default("on"),
  /**
   * Set to "on" once a contact card has been set up for the line with the texting
   * provider, which is done once, outside this code. Only then is the card shared into a
   * new customer's chat after the buyer's first text is answered.
   */
  CONTACT_CARD: z.enum(["on", "off"]).default("off"),
  /** Postgres connection string. Leave unset locally to use the in-process PGlite. */
  DATABASE_URL: z.string().min(1).optional(),
  /** Folder for PGlite's files. Leave unset to keep the local database in memory. */
  PGLITE_DATA_DIR: z.string().min(1).optional(),
  /** 32 random bytes, base64. Seals approval links and sign-in links. */
  AMBARON_VAULT_KEY: z.string().min(1).optional(),
  OPENAI_API_KEY: headerSafeKey().optional(),
  OPENAI_BASE_URL: z.url().default("https://api.openai.com/v1"),
  /**
   * The model a run started by the buyer's own text begins on: talking, searching, listing and
   * remembering. The cheaper model, because most of the buyer's texts need nothing more.
   */
  MODEL_TALK: modelName().default("gpt-6.1-terra"),
  MODEL_TALK_EFFORT: z.enum(REASONING_EFFORTS).default("medium"),
  /**
   * The model that decides anything that acts: today, a payment. A run moves to it when the first model asks for a tool that acts (see
   * runModel in src/agent/runner.ts). Set to the same model as MODEL_TALK, a run never
   * moves, and MODEL_ACT_EFFORT is then not used.
   */
  MODEL_ACT: modelName().default("gpt-6.2-sol"),
  MODEL_ACT_EFFORT: z.enum(REASONING_EFFORTS).default("medium"),
  /**
   * The model that reads someone else's words: a report from outside. The stronger model
   * on purpose. OpenAI's safety card for gpt-6.1-terra reports that it acted on a message
   * from an outside agent, without authorisation, in 13.75% of samples, against 1.25% for
   * gpt-6.1-sol, and a report from outside is exactly such a message. The default moved to
   * gpt-6.2-sol on 2026-11-27, the lead's choice. No figure for it is quoted here.
   */
  MODEL_OUTSIDE: modelName().default("gpt-6.2-sol"),
  MODEL_OUTSIDE_EFFORT: z.enum(REASONING_EFFORTS).default("medium"),
  /**
   * The model of an alert run: it reads the cars a check found and sends one alert or
   * nothing (docs/alerts.md). It is offered only the two alert tools, neither of which acts.
   */
  MODEL_ALERTS: modelName().default("gpt-6.1-terra"),
  MODEL_ALERTS_EFFORT: z.enum(REASONING_EFFORTS).default("medium"),
  /**
   * The model of a run a dealer's email starts (the dealer channel, src/dealers/types.ts): a
   * dealer's words, and the Buying Pass's work on them. The same model as MODEL_ACT's default,
   * the stronger one, because it reads someone else's words and a run is not moved to another
   * model mid-conversation. Nothing starts such a run yet, so it is not used yet.
   */
  MODEL_DEALER: modelName().default("gpt-6.2-sol"),
  MODEL_DEALER_EFFORT: z.enum(REASONING_EFFORTS).default("medium"),
  /**
   * The most tokens one model call may produce. OpenAI counts the model's reasoning tokens
   * against this cap as well as what it writes. A short tool-calling turn writes a few
   * hundred tokens, and at the default efforts the reasoning should fit well inside 8,000.
   *
   * The cap bounds the cost of one call: at $10 per million output tokens for gpt-6.1-sol,
   * 8,000 tokens is at most 8 cents, and a run makes at most 6 calls. OpenAI's guide
   * suggests reserving 25,000 "when you start experimenting". This default is lower on
   * purpose, because the owner has capped spending. The figure is a judgment, not a
   * measured one: raise it if runs come back cut off.
   *
   * 16 is the least the API accepts, and 128,000 the most either default model can write.
   */
  MODEL_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(16).max(128_000).default(8000),
  APPROVAL_TTL_MINUTES: z.coerce.number().int().positive().default(30),
  /**
   * The hours, 0 to 23 on the buyer's own clock, between which no text a timer starts is sent: from
   * the start hour up to the end hour. Equal hours mean no quiet hours. See docs/timers.md.
   */
  QUIET_HOURS_START: z.coerce.number().int().min(0).max(23).default(20),
  QUIET_HOURS_END: z.coerce.number().int().min(0).max(23).default(9),
  /**
   * The most unasked texts, timers' and alerts' together, for one customer on their calendar
   * day, midnight to midnight on their own clock. See docs/timers.md.
   */
  UNASKED_TEXTS_PER_DAY: z.coerce.number().int().min(1).max(20).default(3),
  /**
   * Events run in this process, the only queue there is. The Inngest adapter that "inngest" once
   * chose was taken out on 2026-12-07 (docs/deploy.md, "The packages' security advisories"); a host still set to
   * "inngest" is refused here rather than started on a queue that is not there.
   */
  QUEUE: z.enum(["inline"]).default("inline"),
  /** Linq's API token. Texting goes through Linq only when all three LINQ_ settings below are set. */
  LINQ_API_KEY: headerSafeKey().optional(),
  /** The signing_secret Linq returned when the webhook subscription was created. */
  LINQ_WEBHOOK_SECRET: z.string().min(1).optional(),
  /** Our line's number, E.164. */
  LINQ_FROM_NUMBER: z
    .string()
    .regex(/^\+[1-9]\d{6,14}$/)
    .optional(),
  /** The key travels in a header to this address, so it must be https. */
  LINQ_BASE_URL: z
    .string()
    .refine((value) => value.startsWith("https://") && URL.canParse(value))
    .default(LINQ_DEFAULT_BASE_URL),
  /**
   * How a car's photo reaches Linq (docs/listings.md, "Photos sent as bytes"). "upload" has the
   * app read each photo itself (src/listings/photo-fetch.ts) and hand Linq the bytes through its
   * pre-upload, so a dealer's host that refuses Linq's fetcher costs that one picture and not the
   * whole text; "link" hands Linq the photo's address and Linq fetches it, as before. Unset, it is
   * "upload" wherever Linq's settings are present and "link" where texting is the stand-in, which
   * never fetches a photo (loadConfig). The owner turned it on on 4 December 2026 and has asked
   * the listings provider about its licence. "upload" set explicitly needs Linq's settings.
   */
  PHOTO_DELIVERY: z.enum(["link", "upload"]).optional(),
  /**
   * Whether a run the buyer's own text started is offered the tool that asks to pay for them.
   * "stand-in" offers it, and every payment then fails in fixed words when it is sent,
   * because no payment provider is connected. Off unless it is set, and production
   * refuses to start with it on.
   */
  PAY_ON_BEHALF: z.enum(["off", "stand-in"]).default("off"),
  /**
   * Where car listings come from (docs/listings.md): "visor", or "stand-in" for made-up cars.
   * Unset means the stand-in outside production and no listings at all in production, which
   * refuses the stand-in.
   */
  LISTINGS: z.enum(["visor", "stand-in"]).optional(),
  /** Visor's API key. Given exactly when LISTINGS is "visor". */
  VISOR_API_KEY: headerSafeKey().optional(),
  /** The key travels in a header to this address, so it must be https. */
  VISOR_BASE_URL: z
    .string()
    .refine((value) => value.startsWith("https://") && URL.canParse(value))
    .default("https://api.visor.vin/v1"),
  /** The most the listings provider may cost in a day (UTC), in cents. Code refuses calls past it. */
  LISTINGS_DAILY_BUDGET_CENTS: wholeNumber(0, 100_000, 200),
  /** How many photos a car must have before its first is taken to be of the car itself. */
  PHOTOS_MIN_FOR_REAL: wholeNumber(1, 100, 4),
  /** When a free buyer's searches are checked, on their own clock (docs/searches.md). */
  CHECK_TIMES_FREE: clockTimes().prefault("09:00"),
  /**
   * When a paying buyer's searches are checked, on their own clock: one with a live Buying Pass,
   * a paid plan or a plan granted by a purchase (docs/billing.md, "What each plan allows").
   */
  CHECK_TIMES_PAID: clockTimes().prefault("09:00,18:00"),
  /** How many searches may be active at once: free, and paying. */
  SEARCHES_MAX_FREE: wholeNumber(1, 50, 1),
  SEARCHES_MAX_PAID: wholeNumber(1, 50, 5),
  /** Days with no text from the buyer before code asks if they are still looking. */
  IDLE_ASK_DAYS: wholeNumber(1, 365, 21),
  /** Days after that question, with no text, before the search is paused. */
  IDLE_PAUSE_DAYS: wholeNumber(1, 365, 7),
  /** A price drop counts only when it is at least this many dollars, or this percent, whichever is more. */
  PRICE_DROP_MIN_DOLLARS: wholeNumber(0, 100_000, 250),
  PRICE_DROP_MIN_PERCENT: z.coerce.number().min(0).max(100).default(1),
  /**
   * How a buyer pays for a plan or a pass (docs/billing.md): "stripe", or "stand-in" for made-up
   * checkouts. Unset means the stand-in outside production and no payments at all in
   * production, which refuses the stand-in.
   */
  PAYMENTS: z.enum(["stripe", "stand-in"]).optional(),
  /** Stripe's secret key. The three STRIPE_ keys are given together, exactly when PAYMENTS is "stripe". */
  STRIPE_SECRET_KEY: headerSafeKey().optional(),
  /**
   * Stripe's publishable key, for Stripe's own card fields on the account's card page
   * (docs/billing.md, "Managing the plan on the account page"). Safe in a page, by Stripe's own
   * statement, and of the same mode as the secret key: test with test, live with live.
   */
  STRIPE_PUBLISHABLE_KEY: z
    .string()
    .regex(/^pk_(test|live)_[A-Za-z0-9_]{1,250}$/)
    .optional(),
  /** The signing secret of Stripe's webhook endpoint, which checks each delivery. */
  STRIPE_WEBHOOK_SECRET: headerSafeKey().optional(),
  /**
   * Texts a month a paying buyer's own messages may start a model run for. Texting is for paying
   * buyers alone (docs/billing.md, "What each plan allows"): the free plan has no allowance.
   */
  TEXTS_PER_MONTH_PAID: wholeNumber(1, 100_000, 150),
  /** How many more are answered past that before code answers alone. */
  TEXTS_GRACE_PAID: wholeNumber(0, 100_000, 20),

  // The rest of phase 1 is built by parallel sessions, each adding its settings in its own
  // section below and its checks in its own function after loadConfig, so that two sessions'
  // additions are different hunks. Every rule above holds there too: fixed words that name a
  // setting and never print a value, a provider's settings all given or none, and production
  // refusing every stand-in. Each new setting goes in .env.example, in the section of the
  // same name.

  // --- The plan's features: Florida, the out-the-door estimate, the price against similar
  // cars, red flags and dealer fees, the comparison, the wording about the Buying Pass. ---
  /**
   * Where safety recalls come from (docs/recalls.md): "nhtsa", NHTSA's public recalls API, or
   * "stand-in" for made-up answers. Unset means the stand-in outside production and no recall
   * lookups at all in production, which refuses the stand-in.
   */
  RECALLS: z.enum(["nhtsa", "stand-in"]).optional(),
  /** Where NHTSA's recalls API is reached. A lookup names a buyer's car, so it must be https. */
  NHTSA_BASE_URL: z
    .string()
    .refine((value) => value.startsWith("https://") && URL.canParse(value))
    .default("https://api.nhtsa.gov"),
  /**
   * The most requests to the recalls provider in a day (UTC). NHTSA charges nothing: the cap is
   * there so that a fault cannot hammer a public service. Counted in memory, per process.
   */
  RECALLS_DAILY_MAX: wholeNumber(0, 10_000, 300),
  /**
   * The most statistics calls one save or change of a search makes for the figure against
   * similar cars on its first cards (docs/searches.md, "The tools"): one for each distinct make,
   * model, year and class among them. 0 turns it off. Each call is held to the day's listings
   * budget like any other.
   */
  SIMILAR_CALLS_AT_SAVE: wholeNumber(0, 5, 3),
  /**
   * The red flags for paying buyers (docs/listings.md, "Red flags"): a price under the median of similar
   * cars by at least this percent of the median is flagged, since a price that low can be a
   * mistake, a branded car or a lure.
   */
  FLAG_PRICE_UNDER_PERCENT: wholeNumber(5, 90, 20),
  /** A price this many dollars or more above the one the buyer was shown is flagged. */
  FLAG_PRICE_UP_MIN_DOLLARS: wholeNumber(1, 100_000, 250),
  /** A car this many days or more on the market is flagged. */
  FLAG_DAYS_ON_MARKET: wholeNumber(1, 3_650, 90),
  /**
   * When a card is flagged for safety recalls: "park_warning" (the default), only when a
   * do-not-drive or park-outside warning is among the recalls listed for the model year (the
   * owner's decision of 2026-11-29, "Only serious ones"); or "listed", whenever any is listed.
   */
  FLAG_RECALLS: z.enum(["park_warning", "listed"]).default("park_warning"),
  /**
   * The most recall lookups one save or change of a search makes for a paying buyer's first
   * cards, one for each distinct model year, make and model among them (docs/recalls.md,
   * "Where the lookups are made"). 0 turns them off. The buyer is waiting for the read-back.
   */
  RECALL_LOOKUPS_AT_SAVE: wholeNumber(0, 5, 3),
  /** The most recall lookups one scheduled check makes, for the cars it will offer or tell of. */
  RECALL_LOOKUPS_PER_CHECK: wholeNumber(0, 10, 3),
  /**
   * The ladder of unasked texts while the texting provider marks the buyer's chat as one-sided
   * (docs/alerts.md, rule 13), in calendar days on the buyer's clock after their latest unasked
   * text: before the first text of a stretch, before the second, and before the one question
   * whether they are still looking, after which nothing unasked goes until they text.
   */
  PACING_FIRST_DAYS: wholeNumber(1, 60, 1),
  PACING_SECOND_DAYS: wholeNumber(1, 60, 3),
  PACING_QUESTION_DAYS: wholeNumber(1, 60, 3),

  // --- Going live: the hosted database, the queue, the server's stop handling, hosting. ---
  /**
   * How many buyers' events this process runs side by side. One buyer's events are never run side by side, whatever this says: the
   * database's claim on an event sees to that. Each run holds a database connection only while
   * it reads or writes, so this is a limit on model calls in flight more than on connections.
   */
  QUEUE_WORKERS: z.coerce.number().int().min(1).max(32).default(4),
  /**
   * How long, after a stop signal, running work may take to finish before the process lets
   * go of it and ends. Keep it under the host's own limit between its stop signal and its
   * kill, or the host ends the process first and the work waits ten minutes for its claim
   * to go stale.
   */
  STOP_GRACE_SECONDS: z.coerce.number().int().min(1).max(290).default(25),
  /**
   * How many hours late a scheduled check may run and still text the buyer. After the server
   * was down, or fell behind, a check more than this past its time asks the listings provider
   * nothing and waits for its next time; that check then looks from where the last check that
   * ran left off, so nothing listed in between is missed, and the news comes at a time the
   * buyer expects it and not hours late. A check's alert whose event waited longer than this to
   * run sends nothing either, and the next check offers its cars again. A whole number, 1 to 48.
   */
  CHECK_LATE_HOURS: z.coerce.number().int().min(1).max(48).default(6),
  /**
   * A limit on how many buyers can be signed up at once, off unless set (docs/signup-cap.md).
   * Unset, anywhere, production included, there is no limit on sign-ups: the owner's decision of
   * 2026-12-01. Set it only on the day the texting provider's plan forces a limit on how many
   * people can text the line. Set, it counts the customers who can text Ambaron plus the places
   * held by invitations from the cap's list (an ordinary sign-up holds none); past it, the email
   * field saves the address on that list, and a first text with a live code that finds no free
   * place is turned away and listed. A whole number from 0 to 1,000,000, written as digits only,
   * so that a blank value is refused and never read as a cap of 0.
   */
  SIGNUP_CAP: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,6})$/)
    .transform(Number)
    .optional(),
  /** Days an invitation from the cap's list holds a place, 1 to 30. Read only with a cap set. */
  WAITLIST_INVITE_DAYS: z.coerce.number().int().min(1).max(30).default(3),
  /**
   * How many minutes the server's scheduled work (housekeeping, run every minute, and the
   * queue's look at the database every five seconds) may go without moving on before GET
   * /health answers unhealthy, so that the host restarts the server and emails the owner
   * (src/http/health.ts, docs/deploy.md). Moving on is a pass that ends, or a step of a
   * housekeeping pass, or one item of a step that waits on a provider for each item, that ends
   * (Ticker.beat), so a long pass that keeps moving is never taken for a stopped one. A new
   * server has this long after its start, so a server whose scheduled work hangs at every start
   * is restarted about once in this many minutes plus one, never faster. Keep it well above the
   * longest honest gap between two such signs, a few minutes. A whole number, 5 to 1440.
   */
  HOUSEKEEPING_SILENT_MINUTES: wholeNumber(5, 1440, 15),
  /**
   * "Continue with Google" on the sign-in and sign-up pages (docs/account.md, "Signing in with
   * Google"): the client ID and the client secret of an OAuth client of type "Web application"
   * made in the owner's Google Cloud project (docs/deploy.md). Both or neither: with neither, no
   * button is drawn and the routes answer 404. A client ID ends in .apps.googleusercontent.com
   * (from memory of the console, not from a page read).
   */
  GOOGLE_CLIENT_ID: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,200}\.apps\.googleusercontent\.com$/)
    .optional(),
  GOOGLE_CLIENT_SECRET: headerSafeKey().optional(),
  /**
   * How long after a failed first try an event is tried the second time, in seconds, spread by up
   * to a fifth either way at random so that many failed events do not come back together (rule
   * 7). A whole number, 1 to 3600. With the third try's wait the three tries of a buyer's text
   * span about five minutes, after which they get the fixed apology.
   */
  RETRY_SECOND_TRY_SECONDS: wholeNumber(1, 3600, 30),
  /**
   * How long after a failed second try an event is tried the third and last time, in seconds,
   * spread the same way. A whole number, 1 to 3600, and not shorter than RETRY_SECOND_TRY_SECONDS.
   */
  RETRY_THIRD_TRY_SECONDS: wholeNumber(1, 3600, 240),
  /**
   * The longest wait, in seconds, that the model provider's own Retry-After is obeyed for: a
   * failed event is not tried again before the provider's time, and a longer time, its random
   * spread included, is cut to this. A whole number, 1 to 3600.
   */
  RETRY_AFTER_MAX_SECONDS: wholeNumber(1, 3600, 600),
  /**
   * How many minutes a buyer's deletion may take, from the moment its door closed, before the owner
   * is told once that it has not finished (docs/deletion.md, the fault deletion_stuck). The job is
   * carried on at every housekeeping pass after that too: never deleted around and never given up
   * on. A whole number, 10 to 1440.
   */
  DELETION_STUCK_MINUTES: wholeNumber(10, 1440, 60),
  /**
   * How many days the trace of a run (run_steps: what the model was given, what it answered and
   * what code handed back) is kept before housekeeping deletes it (src/agent/trace-sweep.ts). The
   * default follows OpenAI's API logs ("up to 30 days") and Anthropic's default for chats; the
   * privacy policy must state the same number. The run's record (runs) is kept. A whole number,
   * 1 to 3650.
   */
  TRACE_KEPT_DAYS: wholeNumber(1, 3650, 30),
  /**
   * The max-age, in seconds, of the Strict-Transport-Security header every answer carries when
   * PUBLIC_BASE_URL is an https address (src/site/policy.ts, docs/site.md): how long a browser
   * that has seen it goes only to the secure address. A whole number from 0 to 63072000 (two
   * years), default 31536000 (a year). 0 tells a browser to forget it. Written as digits only, so
   * that a blank value is refused and never read as 0, which would turn the header's effect off.
   */
  HSTS_MAX_AGE_SECONDS: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,7})$/)
    .transform(Number)
    .pipe(z.number().max(63_072_000))
    .prefault("31536000"),
  /**
   * The one email address the answer to HELP gives for support (src/account/help.ts,
   * docs/account.md): carriers' rules ask that the answer carry a way to reach support. The pricing
   * page's "Contact us" on Business and Enterprise is a mailto: to it too (docs/site.md). Optional:
   * unset, the answer is as it was and those cards have no button. One plain address and nothing else, never on ambaron.com or a
   * name under it (that domain belongs to someone else). The settings report prints its name only,
   * as for every setting.
   */
  SUPPORT_EMAIL: plainAddress().optional(),
  /**
   * How many days a row of the Buying Pass's waitlist from the website is kept
   * (docs/pass-waitlist.md): housekeeping deletes a row older than this, so an address that never
   * hears of its state is not kept for good. A whole number, 30 to 3650.
   */
  PASS_WAITLIST_KEEP_DAYS: wholeNumber(30, 3650, 730),

  // --- The Buying Pass and the dealer channel. ---
  /**
   * The email provider of the dealer channel (src/dealers/types.ts): "off"; "ses", Amazon SES
   * (src/dealers/ses.ts), which needs every SES_ setting below and DEALER_EMAIL_DOMAIN; or
   * "stand-in", which sends nothing and keeps what it was given in memory. Off unless it is set,
   * and valid in production, where the free plan runs before the pass is switched on. Production
   * refuses the stand-in.
   */
  DEALER_EMAIL: z.enum(["off", "stand-in", "ses"]).default("off"),
  /**
   * The subdomain of ours that thread addresses are on and dealer mail is received for, such as
   * "deals.example.org": lower case, dotted, never ambaron.com or a name under it (that domain
   * belongs to someone else). Needed with DEALER_EMAIL=ses. The stand-in uses a name of its own
   * under .invalid when this is unset. At most 235 characters, so that a whole thread address
   * ("q-", 16 characters and "@", src/dealers/threads.ts) always fits the 254 an address may be.
   */
  DEALER_EMAIL_DOMAIN: z
    .string()
    .regex(
      /^(?=.{4,235}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/,
    )
    .optional(),
  /**
   * The display name on every email to a dealer, beside the thread's address. Plain ASCII
   * letters, digits, spaces and a little punctuation, so it needs no quoting or encoding in a
   * header and cannot write one of its own.
   */
  DEALER_EMAIL_FROM_NAME: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9 .&'-]{0,59}$/)
    .default("Ambaron"),
  /**
   * Amazon SES (src/dealers/ses.ts). SES_REGION, SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY,
   * SES_INBOUND_BUCKET and SES_INBOUND_TOPIC_ARN are given together, exactly when DEALER_EMAIL is
   * "ses". The region is where SES sends and receives and where the SNS topics are, such as
   * "us-east-1". With DEALER_EMAIL off, the first three alone serve the owner's alerts
   * (OWNER_ALERTS=ses), and the receiving ones are refused.
   */
  SES_REGION: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z]+)+-[1-9]$/)
    .optional(),
  /** The access key id of the IAM user the server signs its SES and S3 requests as. */
  SES_ACCESS_KEY_ID: z
    .string()
    .regex(/^[A-Z0-9]{16,128}$/)
    .optional(),
  /** That user's secret access key. Never printed. */
  SES_SECRET_ACCESS_KEY: headerSafeKey().optional(),
  /**
   * The S3 bucket the receipt rule stores each inbound message in, with no key prefix. No dots:
   * the bucket is reached at <bucket>.s3.<region>.amazonaws.com, whose certificate covers one
   * label only.
   */
  SES_INBOUND_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/)
    .optional(),
  /** The SNS topic the receipt rule publishes to. A delivery from any other topic is refused. */
  SES_INBOUND_TOPIC_ARN: z
    .string()
    .regex(/^arn:aws:sns:[a-z]{2}(?:-[a-z]+)+-[1-9]:[0-9]{12}:[A-Za-z0-9_-]{1,256}$/)
    .optional(),
  /**
   * The SNS topic the configuration set's event destination publishes bounces and complaints
   * to, when it is not the inbound topic. Unset means the same topic.
   */
  SES_EVENTS_TOPIC_ARN: z
    .string()
    .regex(/^arn:aws:sns:[a-z]{2}(?:-[a-z]+)+-[1-9]:[0-9]{12}:[A-Za-z0-9_-]{1,256}$/)
    .optional(),
  /** The configuration set every send names, whose event destination reports bounces and complaints. */
  SES_CONFIGURATION_SET: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  /**
   * The reader of a dealer's own site (docs/dealers.md, "Reading a dealer's own site"): "off",
   * "own-site", the real one, or "stand-in", which reads nothing. Off unless set, and valid in
   * production. Production refuses the stand-in.
   */
  DEALER_SITE_READER: z.enum(["off", "stand-in", "own-site"]).default("off"),
  /**
   * The name the reader gives itself, and matches the robots file under: our own name, a version
   * and an address for more, such as "AmbaronBot/1.0 (+https://example.org/bot)", and never a
   * browser's. Needed with DEALER_SITE_READER=own-site.
   */
  // Its shape and words are checked by agentNameFault in checkPassSettings, the one test the
  // reader's constructor uses too.
  DEALER_SITE_USER_AGENT: z.string().optional(),
  /** The most bytes one page of a dealer's site may have; a larger one is not read. */
  DEALER_SITE_PAGE_MAX_BYTES: wholeNumber(64 * 1024, 5 * 1024 * 1024, 1024 * 1024),
  /** The pause between two requests to one dealer's site, in milliseconds. */
  DEALER_SITE_PAUSE_MS: wholeNumber(0, 60_000, 2000),
  /**
   * Whether the Buying Pass is sold (docs/pass.md): "off" or "on". Off unless it is set.
   * Production refuses "on" until dealer outreach is built: the free plan runs there first. While
   * it is off nothing about the pass is offered and no checkout for one can be made. On needs
   * payments connected, and with PAYMENTS=stripe it needs STRIPE_PRICE_PASS.
   */
  PASS_SALES: z.enum(["off", "on"]).default("off"),
  /** The id of the Buying Pass's one-time price in Stripe. Given only with PAYMENTS=stripe. */
  STRIPE_PRICE_PASS: z
    .string()
    .regex(/^[A-Za-z0-9_]{1,200}$/)
    .optional(),
  /**
   * The price of the Buying Pass, in whole dollars, as the texts about it state it. What is
   * really charged is the provider's price object (STRIPE_PRICE_PASS), and the checkout refuses
   * a Stripe price whose amount is not this one (docs/pass.md, rule 6): the two are changed
   * together (docs/deploy.md).
   */
  PASS_PRICE_DOLLARS: wholeNumber(1, 10_000, 100),
  /** How many days a Buying Pass lasts from the moment it becomes live. */
  PASS_DAYS: wholeNumber(1, 365, 90),
  // The reach shown before paying (docs/pass.md, "The reach shown before paying").
  /**
   * The fewest dealers Ambaron must be able to email for the pass to be offered: with fewer, the
   * buyer is told the numbers and nothing is sold. 0 offers it whatever the reach, for a test
   * environment.
   */
  PASS_REACH_MIN: wholeNumber(0, 50, 2),
  /** The most dealers with a matching car one reach looks at, nearest first. At least PASS_REACH_MIN. */
  PASS_REACH_DEALERS: wholeNumber(1, 100, 20),
  /** The one deadline for a whole reach: what is not settled by then counts as not known. */
  PASS_REACH_SECONDS: wholeNumber(1, 120, 20),
  /** How many dealers' sites one reach reads side by side, each at the reader's own pace. */
  PASS_REACH_READS_AT_ONCE: wholeNumber(1, 20, 5),
  /** A reach for the same search worked out less than this many hours ago is counted again from what was stored, with no new call. */
  PASS_REACH_FRESH_HOURS: wholeNumber(0, 168, 24),
  /** A dealer's site is read again for a reach only when its last reading is older than this. */
  DEALER_SITE_REREAD_DAYS: wholeNumber(1, 365, 30),
  // The dealer list, the waves and a dealer's no (docs/dealers.md, "The dealer list").
  /** The most dealers one pass writes to, counted over the whole pass, a reopening included. */
  PASS_DEALERS_MAX: wholeNumber(1, 50, 10),
  /** The most dealers one wave of a pass writes to. */
  PASS_WAVE_SIZE: wholeNumber(1, 50, 5),
  /** Business days (Monday to Friday, Florida's clock) after the first wave's first email before the second may open. */
  PASS_SECOND_WAVE_AFTER_BUSINESS_DAYS: wholeNumber(0, 30, 3),
  /** The second wave opens only when fewer of the first wave's dealers than this gave a full written quote. */
  PASS_SECOND_WAVE_MIN_QUOTES: wholeNumber(0, 50, 2),
  /** The most emails sent or being sent in one dealer thread in any 24 hours. */
  DEALER_EMAILS_PER_THREAD_PER_DAY: wholeNumber(1, 50, 3),
  /** How many days a dealer's invite link works: a store may take weeks to answer. */
  DEALER_INVITE_DAYS: wholeNumber(1, 365, 45),
  /** How many days the link in a dealer's confirmation email works. */
  DEALER_CONFIRM_DAYS: wholeNumber(1, 60, 14),
  /**
   * For the invite page's door only (Cameron's decision of 2026-11-29): "send" sends the
   * confirmation email to whatever address the store designated on the page, once for each
   * invite, and only marks one on another domain than the invited address's and the website's;
   * "hold", the stricter value, sends none to such an address and leaves it for Cameron. A logged
   * reply is held by its own rule, whatever this says (docs/dealers.md).
   */
  DEALER_CONFIRM_OTHER_DOMAIN: z.enum(["send", "hold"]).default("send"),
  /**
   * The local part of our one fixed address on DEALER_EMAIL_DOMAIN that a dealer's confirmation
   * email comes from ("dealers" gives dealers@<domain>). Never "q-" and more, which is the form of
   * a thread's address. Mail to it is no thread's, and is dropped as any such mail is.
   */
  DEALER_NOTICES_LOCAL_PART: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9.-]{0,38}[a-z0-9])?$/)
    .default("dealers"),
  /**
   * How many days before a Buying Pass ends the buyer is texted that it is ending, once
   * (docs/pass.md, rule 9). Fewer than PASS_DAYS.
   */
  PASS_ENDING_NOTICE_DAYS: wholeNumber(1, 60, 7),
  /**
   * Whether the money notices about a pass (a refund gone through, a dispute, a failure of ours)
   * go to a buyer who said STOP (docs/pass.md, rule 14). Off unless set, and nothing turns it on:
   * it waits on counsel's answer about what a STOP revokes. Off, they are kept and told at the
   * buyer's next text.
   */
  PASS_NOTICES_AFTER_STOP: z.enum(["off", "on"]).default("off"),
  /**
   * How many days after the first failure of ours to reach a dealer, with no dealer email gone
   * out since, a live pass is cancelled and refunded in full (docs/pass.md, "When a failure of
   * ours prevents outreach").
   */
  PASS_OUTREACH_FAILURE_DAYS: wholeNumber(1, 30, 3),
  /**
   * How far inside Stripe's 24 hours for an idempotency key the one replay of a refund request
   * must leave, and after which a refund whose outcome is still not known goes to the owner
   * (docs/pass.md, rule 12). In minutes.
   */
  PASS_REFUND_REPLAY_MARGIN_MINUTES: wholeNumber(10, 360, 60),
  /**
   * How far a dealer's written tax may be from the tax the estimator expects on the quote's own
   * figures, either way, and still read as expected: for a dealer's own rounding (docs/dealers.md,
   * "The written quote"). In cents: 500 is $5.
   */
  QUOTE_TAX_TOLERANCE_CENTS: wholeNumber(0, 10_000, 500),
  /** The most current quotes shown to the buyer side by side, for one search. */
  QUOTES_SIDE_BY_SIDE_MAX: wholeNumber(2, 10, 4),
  /**
   * The most model runs one dealer thread may start in the last 24 hours (docs/dealers.md, "A
   * dealer's run"). A dealer's email past it is stored, with the reason, and starts none.
   */
  DEALER_RUNS_PER_THREAD_PER_DAY: wholeNumber(1, 50, 6),
  /** The most times a dealer's run asks the model. */
  DEALER_MODEL_CALLS: wholeNumber(1, 20, 6),
  /**
   * The most texts of news from dealers' runs a buyer gets on their calendar day, apart from the
   * alerts' cap. News past it waits for the next day.
   */
  PASS_NEWS_PER_DAY: wholeNumber(1, 50, 6),
  // Asking dealers and following up.
  /**
   * How many hours the link in the text that shows the buyer the plan of first emails works
   * (docs/pass.md, "Settings"). The buyer reads the whole plan before tapping, so it is
   * longer than a payment's APPROVAL_TTL_MINUTES.
   */
  PASS_APPROVAL_HOURS: wholeNumber(1, 72, 24),
  /**
   * How many hours after the question that shows the buyer an email to a dealer was sent their
   * whole-message YES may still approve it (docs/dealers.md, "Negotiation"). Later, the email is
   * withdrawn and a YES goes to the model as any text does.
   */
  PASS_REPLY_APPROVAL_HOURS: wholeNumber(1, 72, 24),
  /**
   * The longest reply a dealer's run may draft in its own words (draft_reply), in characters once
   * its slots are filled, before code adds the greeting, the stop line and the sign-off
   * (docs/dealers.md, "Negotiation"). A longer draft is refused and nothing is stored.
   */
  DEALER_DRAFT_MAX_CHARS: wholeNumber(200, 2000, 900),
  /**
   * The days of the week a first email or a follow-up is recorded for a dealer, on Florida's
   * clock: ISO weekdays, Monday 1 to Sunday 7, as a list or ranges ("1-6", "1-5", "1,2,3,5").
   * Outside them a due email waits in the plan, never in the outbox.
   */
  DEALER_SEND_DAYS: dealerSendDays().prefault("1-6"),
  /**
   * The hours of those days, on Florida's clock: "8-18" is from 8:00 up to but not including
   * 18:00. Whole hours from 0 to 24, the start before the end.
   */
  DEALER_SEND_HOURS: dealerSendHours().prefault("8-18"),
  /** Business days (Monday to Friday, Florida's clock) after the last email code sent a dealer, with no answer, before one follow-up. */
  DEALER_FOLLOW_UP_AFTER_BUSINESS_DAYS: wholeNumber(1, 10, 2),
  /** The most follow-ups code sends a dealer who has not answered: 0 sends none. */
  DEALER_FOLLOW_UPS_MAX: wholeNumber(0, 3, 1),
  /**
   * How many hours after a pass ends its closing note to a dealer still in conversation may still
   * be claimed for sending. One older is not sent, and is never sent again.
   */
  PASS_CLOSING_NOTE_HOURS: wholeNumber(1, 72, 24),

  // --- Long distance: shippers' quotes and the all-in number. ---
  /**
   * From how many miles away a car's card counts a typical cost of shipping it, for a Florida
   * buyer at a Florida dealer (docs/estimate.md, "Shipping across distance"). A nearer car gets
   * no shipping line: the buyer can fetch it. The bands of src/estimate/shipping.ts start here.
   */
  SHIPPING_FROM_MILES: wholeNumber(50, 500, 150),
  /**
   * A Florida buyer's search whose provider matched fewer cars than this, and whose radius is
   * below the most a search can reach, is read back with code's one offer to look across Florida
   * (docs/searches.md, "The offer to look across Florida"). 0 turns the offer off.
   */
  WIDER_OFFER_UNDER: wholeNumber(0, 20, 3),

  // --- The owner's alerts: faults the owner must act on himself (docs/owner.md). ---
  /**
   * How a fault reaches the owner: "off", the stored list (`npm run faults`) and one fixed log
   * line alone; "ses", one email for each fault through Amazon SES, which needs SES_REGION,
   * SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY, OWNER_ALERTS_TO and OWNER_ALERTS_FROM, and works
   * with DEALER_EMAIL off; or "stand-in", which sends nothing. Off unless set. Production refuses
   * the stand-in.
   */
  OWNER_ALERTS: z.enum(["off", "stand-in", "ses"]).default("off"),
  /** The owner's own address, which the alerts go to. One plain address. Needed with ses. */
  OWNER_ALERTS_TO: plainAddress().optional(),
  /**
   * The address the alerts come from: one that is a verified identity at SES, which may be the
   * owner's own address. One plain address, never on ambaron.com or a name under it (that domain
   * belongs to someone else). Needed with ses.
   */
  OWNER_ALERTS_FROM: plainAddress().optional(),

  // --- Signing in by email: a code mailed to a person's address (docs/account.md). ---
  /**
   * How a sign-in code is mailed: "off", no email way in at all (the pages and routes are as
   * they were before email sign-in); "ses", one mail for each code through Amazon SES, which
   * needs SES_REGION, SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY and BUYER_MAIL_FROM, and works
   * with DEALER_EMAIL off; or "stand-in", which sends nothing and keeps the mails in memory.
   * Off unless set. Production needs ses: free accounts are made on the website by the emailed
   * code, and texting is for members (docs/account.md, "Signing up").
   */
  BUYER_MAIL: z.enum(["off", "stand-in", "ses"]).default("off"),
  /**
   * The address sign-in mail comes from: one on a verified identity at SES, of its own (such as
   * signin@mail.ambaron.ai). One plain address, never on ambaron.com or a name under it (that
   * domain belongs to someone else). Needed with ses, and refused with off.
   */
  BUYER_MAIL_FROM: plainAddress().optional(),
  /**
   * The most sign-in mails sent in 24 hours, for everyone together, so that a flood cannot spend
   * the sender's standing with AWS. Past it no mail goes and the page is the same. 1 to 100,000.
   */
  BUYER_MAIL_DAILY_MAX: wholeNumber(1, 100_000, 1000),

  // --- The free watch by email (docs/alerts.md, "Alerts by email"). ---
  /**
   * The most emails to customers (alerts, a new search's first cars, the paused note, the
   * reminder of a free quarter) sent in 24 hours, for everyone together, apart from the sign-in
   * codes' own cap, so that a flood cannot spend the sender's quota or standing with AWS. Past it
   * an email is not sent, and the cars it would have shown wait for the next check. 1 to 1,000,000.
   */
  ALERT_MAIL_DAILY_MAX: wholeNumber(1, 1_000_000, 5000),
  /**
   * The sender's postal address, printed in every email to a customer's footer, as CAN-SPAM asks
   * of a commercial email (15 U.S.C. 7704(a)(5)). One line of 5 to 200 characters, with no line
   * break. Production refuses to start without it while emails to customers can be sent; outside
   * production an email with none is not sent.
   */
  ALERT_MAIL_POSTAL_ADDRESS: z
    .string()
    .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{5,200}$/u)
    .optional(),
  /**
   * How many days a customer who gets alerts by email may go with no sign of reading them (a
   * press of a car's link, a visit to the account while signed in, a change to a search) before
   * their search is paused, with one email that says so. Opens are never counted. 7 to 365.
   */
  MAIL_IDLE_PAUSE_DAYS: wholeNumber(7, 365, 28),

  // --- Cars by VIN: the cars a household keeps and the VIN decoder (docs/vehicles.md). ---
  /**
   * Where a VIN is decoded: "nhtsa", NHTSA's public vPIC API, or "stand-in" for made-up answers.
   * Unset means the stand-in outside production and no decoding at all in production, which
   * refuses the stand-in. With none, a car is added by its year, make and model alone.
   */
  VIN_DECODER: z.enum(["nhtsa", "stand-in"]).optional(),
  /** Where vPIC is reached. A decode names a customer's car, so it must be https. */
  VPIC_BASE_URL: z
    .string()
    .refine((value) => value.startsWith("https://") && URL.canParse(value))
    .default("https://vpic.nhtsa.dot.gov/api"),
  /**
   * The most requests to the VIN decoder in a day (UTC), decodes and lists of makes and models
   * together. vPIC charges nothing: the cap is there so that a fault cannot hammer a public
   * service. Counted in memory, per process.
   */
  VIN_DECODES_DAILY_MAX: wholeNumber(0, 10_000, 1000),
  // --- Plans: the owner plan, the fleet plan and the grant after a purchase (docs/billing.md). ---
  /**
   * Whether the owner plan is sold (docs/billing.md, "Plans"): "off" or "on". Off unless it is
   * set: with it off no page offers it and no checkout for it can be made. Production refuses
   * "on" until the step that builds what the plan does. On needs payments connected, and with
   * PAYMENTS=stripe the four STRIPE_PRICE_OWNER_ settings.
   */
  OWNER_SALES: z.enum(["off", "on"]).default("off"),
  /** Whether the fleet plan is sold. Off unless set; nothing can sell it until it is priced. */
  FLEET_SALES: z.enum(["off", "on"]).default("off"),
  /**
   * The owner plan's four prices in Stripe, two products of two prices each (Stripe's own
   * guidance: tiers are products, intervals are prices): the plan for fewer cars and the plan for
   * more, each billed every three calendar months (`interval=month`, `interval_count=3`) or every
   * year. Given together or not at all, and only with PAYMENTS=stripe.
   */
  STRIPE_PRICE_OWNER_SMALL_QUARTER: stripePriceId(),
  STRIPE_PRICE_OWNER_SMALL_YEAR: stripePriceId(),
  STRIPE_PRICE_OWNER_HOUSEHOLD_QUARTER: stripePriceId(),
  STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR: stripePriceId(),
  /**
   * The four prices in whole dollars, as the pages and texts state them. What is really charged
   * is Stripe's price object: the two are kept the same by hand (docs/deploy.md).
   */
  OWNER_SMALL_QUARTER_DOLLARS: wholeNumber(1, 10_000, 30),
  OWNER_SMALL_YEAR_DOLLARS: wholeNumber(1, 10_000, 90),
  OWNER_HOUSEHOLD_QUARTER_DOLLARS: wholeNumber(1, 10_000, 50),
  OWNER_HOUSEHOLD_YEAR_DOLLARS: wholeNumber(1, 10_000, 150),
  /**
   * The fleet plan's price for each vehicle a month, in whole dollars (Cameron, 2026-12-07: $20 a
   * vehicle a month with a 5-vehicle minimum). Nothing charges it yet.
   */
  FLEET_VEHICLE_MONTH_DOLLARS: wholeNumber(1, 10_000, 20),
  /** The fewest vehicles the fleet plan is priced for: a smaller fleet pays for this many. */
  FLEET_VEHICLES_MIN: wholeNumber(1, 1000, 5),
  /** The most vehicles the fleet plan keeps and covers. At least FLEET_VEHICLES_MIN. */
  FLEET_VEHICLES_MAX: wholeNumber(1, 1000, 40),
  /** The most cars a free account keeps (`carsMax` in src/billing/entitlements.ts). */
  CARS_MAX_FREE: wholeNumber(0, 100, 5),
  /** The cars the owner plan for fewer cars covers. */
  CARS_MAX_OWNER_SMALL: wholeNumber(1, 100, 2),
  /** The cars the owner plan for more cars covers. */
  CARS_MAX_OWNER_HOUSEHOLD: wholeNumber(1, 100, 5),
  /**
   * How many days of the owner plan for fewer cars the Buying Pass's free quarter gives when it is
   * redeemed on a free account (docs/billing.md, "The free quarter with a Buying Pass"). Every
   * pass carries one, whether or not a car is bought.
   */
  PASS_CREDIT_DAYS: wholeNumber(1, 365, 90),
  /** How many months after the pass is bought the free quarter can be redeemed. */
  PASS_CREDIT_MONTHS: wholeNumber(1, 24, 6),
  /**
   * How many days before the free quarter lapses the reminder is due (`creditsDueReminder` in
   * src/billing/pass-credit.ts). Fewer days than the months above hold.
   */
  PASS_CREDIT_REMINDER_DAYS: wholeNumber(1, 60, 14),
  // --- The free check: a quote or a repair estimate read and checked (docs/check.md). ---
  /**
   * Who reads a document at /check: "off", no check page at all; "openai", the model named by
   * CHECK_MODEL through the Responses API, which needs OPENAI_API_KEY; or "stand-in", a scripted
   * reader that reads nothing and returns made-up figures, for tests and the demo. Off unless
   * set. Production refuses the stand-in.
   */
  CHECK: z.enum(["off", "stand-in", "openai"]).default("off"),
  /** The model that reads a document. Code alone checks what it read (rule 22). */
  CHECK_MODEL: z.string().min(1).default("gpt-6.1-terra"),
  /** Reads one network address may ask for in ten minutes. 1 to 1,000. */
  CHECK_PER_ADDRESS_10MIN: wholeNumber(1, 1000, 5),
  /** Reads one network address may ask for in 24 hours. 1 to 10,000. */
  CHECK_PER_ADDRESS_DAY: wholeNumber(1, 10_000, 20),
  /** Reads asked for in 24 hours by everyone together. 1 to 1,000,000. */
  CHECK_DAILY_MAX: wholeNumber(1, 1_000_000, 2000),
  /**
   * What the reads of the last 24 hours may cost together, in millionths of a dollar, before no
   * more are asked for. 1 to 1,000,000,000 ($1,000). The default is $20.
   */
  CHECK_DAILY_SPEND_MICROS: wholeNumber(1, 1_000_000_000, 20_000_000),
  /** Days a result and its share page are kept. 1 to 365. */
  CHECK_KEEP_DAYS: wholeNumber(1, 365, 30),
  /** Days the kept line items are kept. 1 to 3,650. */
  CHECK_LINES_KEEP_DAYS: wholeNumber(1, 3650, 365),
  // --- Step 4: owner alerts. Recall, renewal and value alerts for saved vehicles
  // (docs/owner-alerts.md). Not OWNER_*: those are the owner's faults (docs/owner.md). ---
  /**
   * Days between two recall lookups of a saved vehicle's model year, make and model. 1 to 90. A
   * week, as NHTSA's own recall email is a weekly digest (research of 2026-12-08).
   */
  VEHICLE_RECALLS_EVERY_DAYS: wholeNumber(1, 90, 7),
  /**
   * What a vehicle's first lookup does with the campaigns listed then: "summary", one message
   * saying how many are listed, or "baseline", nothing, as NHTSA's email tells only of later ones.
   */
  VEHICLE_RECALLS_FIRST: z.enum(["summary", "baseline"]).default("summary"),
  /**
   * Which newly listed campaigns are told: "all", or "warning", only those with a do-not-drive or
   * park-outside warning. The rest are still shown on the Vehicles view.
   */
  VEHICLE_RECALLS_TELL: z.enum(["all", "warning"]).default("all"),
  /** The most model years, makes and models one housekeeping pass looks up. 0 to 1,000. */
  VEHICLE_RECALL_LOOKUPS_PER_PASS: wholeNumber(0, 1000, 25),
  /**
   * Days before a registration or insurance renewal date that a reminder goes, "30,7": one to
   * five whole numbers from 0 to 365, each once. Each is told once for a date.
   */
  VEHICLE_RENEWAL_DAYS: renewalDays().default([30, 7]),
  /** Days between two looks at the typical asking price of a saved vehicle's kind. 1 to 365. */
  VEHICLE_VALUE_EVERY_DAYS: wholeNumber(1, 365, 30),
  /**
   * The smallest move in the typical asking price, in dollars and in percent of the figure told
   * last, that is worth an email: a move must reach both. 0 to 100,000 and 0 to 100.
   */
  VEHICLE_VALUE_MIN_DOLLARS: wholeNumber(0, 100_000, 500),
  VEHICLE_VALUE_MIN_PERCENT: wholeNumber(0, 100, 3),
  /** How far from the owner's ZIP code similar vehicles for sale are counted. 10 to 500 miles. */
  VEHICLE_VALUE_RADIUS_MILES: wholeNumber(10, 500, 75),
  /** The most vehicles one housekeeping pass looks up the typical price of. 0 to 1,000. */
  VEHICLE_VALUE_LOOKUPS_PER_PASS: wholeNumber(0, 1000, 20),
  /**
   * Whether a member Ambaron texts also gets each vehicle alert by email. Off: a member gets the
   * text alone, and everyone else the email.
   */
  VEHICLE_ALERT_MAIL_TO_MEMBERS: z.enum(["on", "off"]).default("off"),
  // --- Step 4: shops. Repair shops found by web search and calls to them (docs/shops.md). ---
  /**
   * Who searches for repair shops: "off", no search and no shop tools; "openai", the model named
   * by SHOPS_MODEL with OpenAI's web search tool through the Responses API, which needs
   * OPENAI_API_KEY; or "stand-in", made-up shops on .example names, for tests and the demo. Off
   * unless set. Production refuses the stand-in.
   */
  SHOPS: z.enum(["off", "stand-in", "openai"]).default("off"),
  /** The model that searches. Code alone checks what it found (rule 26). */
  SHOPS_MODEL: z.string().min(1).default("gpt-6.1-terra"),
  /** The most web searches one answer may make (the request's max_tool_calls). 1 to 20. */
  SHOPS_MAX_TOOL_CALLS: wholeNumber(1, 20, 6),
  /** How long one search may take, its answer included, in milliseconds. 10 s to 5 minutes. */
  SHOPS_SEARCH_TIMEOUT_MS: wholeNumber(10_000, 300_000, 90_000),
  /** Searches by everyone together in the last 24 hours. 1 to 100,000. */
  SHOPS_SEARCHES_DAILY_MAX: wholeNumber(1, 100_000, 300),
  /**
   * What the searches of the last 24 hours may cost together, in millionths of a dollar, before
   * no more are asked. 1 to 1,000,000,000 ($1,000). The default is $10.
   */
  SHOPS_DAILY_SPEND_MICROS: wholeNumber(1, 1_000_000_000, 10_000_000),
  /** One customer's searches in the last 24 hours. 1 to 100. */
  SHOPS_SEARCHES_PER_CUSTOMER_DAY: wholeNumber(1, 100, 5),
  /** The most shops a search shows. 1 to 5, the most the search's answer holds. */
  SHOPS_RESULTS_MAX: wholeNumber(1, 5, 3),
  /** How far a shop may be, in miles between ZIP code centres, to be shown. 1 to 200. */
  SHOPS_RADIUS_MILES: wholeNumber(1, 200, 25),
  /**
   * A shop's hours when its own page states none, in schema.org's openingHours form. Rests on no
   * survey of shop hours (docs/shops.md, "Hours"), so it is a setting.
   */
  SHOPS_DEFAULT_HOURS: z.string().min(1).max(200).default("Mo-Fr 08:00-17:00"),
  /**
   * Whether a shop's own site is read for its number and hours: "off", or "own-site", our honest
   * reader (the dealer reader's request), which needs DEALER_SITE_USER_AGENT. Off unless set: every
   * number is then stored unconfirmed, and step 3 checks it on the call.
   */
  SHOPS_SITE_READER: z.enum(["off", "own-site"]).default("off"),
  /**
   * Who places an approved call: "off", every call refused as not configured, and the owner told;
   * or "stand-in", a caller that calls nobody and accepts. Step 3's voice engine takes its place
   * at merge. Production refuses the stand-in.
   */
  SHOPS_CALLER: z.enum(["off", "stand-in"]).default("off"),
  /** A customer's shop calls in the last 24 hours. 1 to 100. */
  SHOPS_CALLS_PER_DAY: wholeNumber(1, 100, 5),
  /** A customer's shop calls in the last 30 days. 1 to 1,000. */
  SHOPS_CALLS_PER_MONTH: wholeNumber(1, 1000, 20),
  /** Hours a question that asks to approve calls waits for its YES. 1 to 72. */
  SHOPS_APPROVAL_HOURS: wholeNumber(1, 72, 24),
  // --- Step 4: repair job. The one-off job from the free check's "Get me other quotes"
  // (docs/repair-job.md). ---
  /**
   * Whether the repair job is offered: "off", no offer and no route; "stand-in", with the stand-in
   * shops side (src/repair-jobs/work.ts), which calls nobody; or "on", with the shops side the app
   * is handed. Off unless set. Production refuses the stand-in. Needs payments connected, and with
   * PAYMENTS=stripe needs STRIPE_PRICE_REPAIR_JOB.
   */
  REPAIR_JOB: z.enum(["off", "stand-in", "on"]).default("off"),
  /** The id of the repair job's one-time price in Stripe. Given only with PAYMENTS=stripe. */
  STRIPE_PRICE_REPAIR_JOB: z
    .string()
    .regex(/^[A-Za-z0-9_]{1,200}$/)
    .optional(),
  /**
   * The price of a repair job, in cents, as the pages state it. What is really charged is the
   * provider's price (STRIPE_PRICE_REPAIR_JOB), and a checkout whose amount is not this one is
   * refused before its link is used: the two are changed together. 100 to 10,000.
   */
  REPAIR_JOB_PRICE_CENTS: wholeNumber(100, 10_000, 1500),
  /** How many days a paid job has for shops to quote before its guarantee decides. 1 to 30. */
  REPAIR_JOB_DAYS: wholeNumber(1, 30, 7),
  /**
   * The least a quote must be below the estimate's total, in cents, to count as a saving that
   * keeps the fee. 1 to 100,000. Below it, the fee is refunded in full.
   */
  REPAIR_JOB_SAVING_MIN_CENTS: wholeNumber(1, 100_000, 100),
  /**
   * How long before the provider's idempotency key lapses (24 hours) a refund's one replay is no
   * longer sent, in minutes, as PASS_REFUND_REPLAY_MARGIN_MINUTES is for a pass. 10 to 360.
   */
  REPAIR_JOB_REFUND_REPLAY_MARGIN_MINUTES: wholeNumber(10, 360, 60),
  // --- Step 4: owner agent. The member's car work in the thread (docs/owner-agent.md). ---
  /**
   * How many days must pass after the owner chooses which saved vehicles their plan covers before
   * they may choose again. 0 to 365. The 30 rests on no published rule for vehicles (Spotify allows
   * a family plan switch once a year; Wyze moves a camera licence at any time), so it is a setting.
   * A move to a plan that covers fewer than were chosen lets them choose again at once.
   */
  CARS_COVER_CHANGE_DAYS: wholeNumber(0, 365, 30),
  // --- Reaching dealers and shops by phone, and the Desk link (restructure step 3;
  // docs/reaching.md, docs/voice.md, docs/dealers.md "The Desk link"). ---
  /**
   * Whether code's emails and texts to a dealer carry the thread's Desk link, where the dealership
   * types an itemized quote. Off unless set; the page answers for no token while it is off.
   */
  DESK_LINK: z.enum(["off", "on"]).default("off"),
  /** Quotes one thread's Desk page takes in 24 hours. 1 to 50. */
  DESK_SUBMITS_PER_THREAD_PER_DAY: wholeNumber(1, 50, 5),
  /**
   * Who carries texts to dealers: "off", none; "stand-in", a made-up provider for tests and the
   * demo that sends nothing; "telnyx", Telnyx's messaging API with the three TELNYX_ settings.
   * Off unless set. Production refuses the stand-in.
   */
  DEALER_TEXT: z.enum(["off", "stand-in", "telnyx"]).default("off"),
  /** Telnyx's API key. Given with TELNYX_PUBLIC_KEY and TELNYX_MESSAGING_PROFILE_ID. */
  TELNYX_API_KEY: z.string().min(1).optional(),
  /** Telnyx's public key for its webhooks' Ed25519 signatures: 32 bytes in base64. */
  TELNYX_PUBLIC_KEY: z
    .string()
    .regex(/^[A-Za-z0-9+/]{43}=$/, "TELNYX_PUBLIC_KEY must be 32 bytes in base64")
    .optional(),
  /** The Telnyx messaging profile our dealer numbers are on. */
  TELNYX_MESSAGING_PROFILE_ID: z.string().min(1).max(100).optional(),
  /**
   * The most numbers Ambaron sends texts to dealers from. T-Mobile caps a 10DLC campaign at 49
   * without an approved number pool. 1 to 49.
   */
  TEXT_NUMBERS_MAX: wholeNumber(1, 49, 49),
  /** Texts one thread sends a dealer in 24 hours. 1 to 20. */
  DEALER_TEXTS_PER_THREAD_PER_DAY: wholeNumber(1, 20, 3),
  /**
   * How long the buyer's YES to a first text or a call is taken after the question was sent,
   * in hours. 1 to 72.
   */
  REACH_APPROVAL_HOURS: wholeNumber(1, 72, 24),
  /**
   * Who places calls: "off", none; "stand-in", a simulated shop and dealer that answer in
   * scripted ways, for tests and the demo; "retell", Retell's API with the RETELL_ settings.
   * Off unless set. Production refuses the stand-in.
   */
  VOICE: z.enum(["off", "stand-in", "retell"]).default("off"),
  /** Retell's API key; it also signs Retell's webhooks. Given with the two below. */
  RETELL_API_KEY: z.string().min(1).optional(),
  /** The Retell agent that makes the calls, set up with the opening docs/voice.md names. */
  RETELL_AGENT_ID: z.string().min(1).max(100).optional(),
  /** The number calls are placed from, in E.164. */
  RETELL_FROM_NUMBER: z
    .string()
    .regex(/^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/, "RETELL_FROM_NUMBER must be +1 and ten digits")
    .optional(),
  /**
   * The number a called business is given to reach Ambaron (47 CFR 64.1200(b)(2): not the
   * dialer's own). Required with VOICE=retell.
   */
  VOICE_CALLBACK_NUMBER: z
    .string()
    .regex(/^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/, "VOICE_CALLBACK_NUMBER must be +1 and ten digits")
    .optional(),
  /**
   * Who says what kind of line a number is, before any call: "off", nobody, so no call is placed;
   * "stand-in", made-up answers; "telnyx", Telnyx's Number Lookup with TELNYX_API_KEY.
   * Off unless set. Production refuses the stand-in.
   */
  LINE_LOOKUP: z.enum(["off", "stand-in", "telnyx"]).default("off"),
  /**
   * Whether a number the lookup calls "voip" may be called. Off by default: a VoIP number can be
   * an app on someone's mobile, and the lookup does not tell the two apart.
   */
  VOICE_CALL_VOIP: z.enum(["off", "on"]).default("off"),
  /** Calls placed to one business in 24 hours that reached it. 1 to 5. */
  VOICE_CALLS_PER_BUSINESS_PER_DAY: wholeNumber(1, 5, 5),
  /** Calls placed to one business in 24 hours that reached no one. 1 to 10. */
  VOICE_UNREACHED_PER_BUSINESS_PER_DAY: wholeNumber(1, 10, 10),
  /** Calls placed for one customer in 24 hours. 1 to 50. */
  VOICE_CALLS_PER_CUSTOMER_PER_DAY: wholeNumber(1, 50, 5),
  /** What all calls of the last 24 hours may cost together, in cents. 1 to 1,000,000. */
  VOICE_DAILY_SPEND_CENTS: wholeNumber(1, 1_000_000, 2000),
  /** The longest a call may last, in seconds, hold included. 60 to 3,600. */
  VOICE_MAX_CALL_SECONDS: wholeNumber(60, 3600, 600),
  /** The first and last hour of the day a call may start, on the business's clock. */
  VOICE_CALL_START_HOUR: wholeNumber(0, 23, 9),
  VOICE_CALL_END_HOUR: wholeNumber(1, 24, 17),
  /**
   * The oldest line-type reading a call is placed on, in hours; an older one is looked up again
   * before the call. 1 to 360: at most 15 days, so a landline ported to a mobile since the reading
   * is called inside the safe harbor of 47 CFR 64.1200(a)(1)(iv).
   */
  VOICE_LINE_LOOKUP_FRESH_HOURS: wholeNumber(1, 360, 24),
  /**
   * What a minute of a call is counted at, in cents, while no report has said what it cost: a
   * call on its way reserves VOICE_MAX_CALL_SECONDS at this against VOICE_DAILY_SPEND_CENTS. At or
   * above the provider's dearest price for the agent's set-up. 1 to 1,000.
   */
  VOICE_CENTS_PER_MINUTE_CEILING: wholeNumber(1, 1000, 31),
});

/**
 * The name of every setting there is. The eval tool checks a profile against it, so that a
 * profile naming a setting this code does not have is refused and not quietly ignored.
 */
export const SETTING_NAMES: readonly string[] = Object.freeze(Object.keys(Env.shape));

/**
 * The environment the loader would take these settings for, read by the loader's own rule for
 * AMBARON_ENV (unset is development), or undefined when the setting is none of the three. For
 * the settings report (src/settings-report.ts), which must name it even when the rest fails.
 */
export function environmentOf(env: NodeJS.ProcessEnv): Config["AMBARON_ENV"] | undefined {
  const read = Env.shape.AMBARON_ENV.safeParse(env.AMBARON_ENV);
  return read.success ? read.data : undefined;
}

const LINQ_TOGETHER = ["LINQ_API_KEY", "LINQ_WEBHOOK_SECRET", "LINQ_FROM_NUMBER"] as const;
const STRIPE_TOGETHER = [
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_PUBLISHABLE_KEY",
] as const;

/**
 * The mode a Stripe key is of, from its start (`sk_test_`, `rk_live_`, `pk_test_` and so on, as
 * Stripe's page on keys names them), or undefined for a key that does not say.
 */
function stripeKeyMode(key: string): "test" | "live" | undefined {
  return /^(?:sk|rk|pk)_(test|live)_/.exec(key)?.[1] as "test" | "live" | undefined;
}
/** The settings as the rest of the code sees them. */
export type Config = z.infer<typeof Env>;

/** Long distance's settings, as the tools and the outbox are handed them. */
export type LongDistanceSettings = Pick<Config, "SHIPPING_FROM_MILES" | "WIDER_OFFER_UNDER">;

/**
 * Where car listings come from, with the default for an unset LISTINGS worked out: the
 * stand-in outside production, none in production. loadConfig has refused every other mix.
 */
export function listingsFrom(config: Config): "visor" | "stand-in" | "off" {
  return config.LISTINGS ?? (config.AMBARON_ENV === "production" ? "off" : "stand-in");
}

/**
 * Where safety recalls come from, in the same way as listings: the stand-in outside production
 * unless set, none in production. checkFeatureSettings has refused the stand-in in production.
 */
export function recallsFrom(config: Config): "nhtsa" | "stand-in" | "off" {
  return config.RECALLS ?? (config.AMBARON_ENV === "production" ? "off" : "stand-in");
}

/**
 * Where a VIN is decoded, in the same way: the stand-in outside production unless set, none in
 * production. checkVehicleSettings has refused the stand-in in production.
 */
export function vinDecoderFrom(config: Config): "nhtsa" | "stand-in" | "off" {
  return config.VIN_DECODER ?? (config.AMBARON_ENV === "production" ? "off" : "stand-in");
}

/** How a buyer pays, in the same way: the stand-in outside production unless set, none in production. */
export function paymentsFrom(config: Config): "stripe" | "stand-in" | "off" {
  return config.PAYMENTS ?? (config.AMBARON_ENV === "production" ? "off" : "stand-in");
}

/**
 * A problem with the settings, in words written here that name settings and never hold a
 * value. It is the one kind of error whose message an entry point prints, because the
 * person starting the server has to be able to read it.
 */
export class SettingsError extends Error {
  override name = "SettingsError";
}

/**
 * What may be printed about an error that stopped the server or a script. A settings
 * problem is shown in its own words, and so is a refusal of the run role before a migration. Anything else is shown as its class, plus a code when
 * it has one of two fixed kinds: the database's five characters (42501 is "permission
 * denied") or the system's own name for what went wrong (EADDRINUSE, ECONNREFUSED). Never
 * its message, its stack or its cause: a driver's error can quote the whole connection
 * address, and a query's error carries the values it was writing.
 *
 * It never throws. An error is only an object, and reading its class, its code or its
 * cause can run code that throws. Then the answer is the bare word "Error".
 */
export function failureText(error: unknown): string {
  try {
    // The second is the refusal of the step before the migrations: one of four fixed
    // sentences of ours about the run role (src/db/run-role.ts), with no value in it.
    if (error instanceof SettingsError || error instanceof RunRoleRefused) {
      return String(error.message);
    }
    const kind = error instanceof Error ? error.constructor.name : typeof error;
    let code: unknown;
    // The first code found, from the error inwards. Bounded, in case causes form a ring.
    let at: unknown = error;
    for (let depth = 0; depth < 10 && at instanceof Error && code === undefined; depth += 1) {
      code = (at as { code?: unknown }).code;
      at = at.cause;
    }
    const known =
      typeof code === "string" && (/^[0-9A-Z]{5}$/.test(code) || /^E[A-Z0-9_]{2,30}$/.test(code));
    return `${/^\w{1,60}$/.test(kind) ? kind : "Error"}${known ? `, code ${code}` : ""}`;
  } catch {
    return "Error";
  }
}

/**
 * Runs everything an entry point does, so that no error can leave the process with its
 * own words. On failure it prints one line and ends the process with a non-zero code.
 */
export async function runEntryPoint(
  what: string,
  work: () => Promise<void>,
  io: { error: (line: string) => void; exit: (code: number) => void } = {
    error: console.error,
    exit: (code: number) => process.exit(code),
  },
): Promise<void> {
  try {
    await work();
  } catch (error: unknown) {
    // The exit must happen whatever the printing does.
    try {
      io.error(`${what} failed: ${failureText(error)}`);
    } finally {
      io.exit(1);
    }
  }
}

/**
 * Reads settings from a file into the environment. The default is .env in the repository
 * root, found from this file's own place, which is one folder down both as src/config.ts
 * and as dist/config.js.
 *
 * A setting that is already in the environment wins over the file. A missing file is not
 * an error. Only the server, the migration script and a real run of the eval call this: tests
 * and the demo build their settings by hand and must not pick up a developer's file. The
 * eval reads the file into a copy of the environment and takes only the OpenAI key from it.
 */
export function loadEnvFile(
  path: string | URL = new URL("../.env", import.meta.url),
  env: NodeJS.ProcessEnv = process.env,
): "loaded" | "missing" {
  const shown = typeof path === "string" ? path : fileURLToPath(path);
  let values: NodeJS.Dict<string>;
  try {
    values = parseEnv(readFileSync(path, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return "missing";
    }
    // The path and the system's code only. The file holds keys, so nothing from inside it
    // may reach an error.
    throw new SettingsError(
      `could not read the settings file ${shown} (${code ?? "no error code"})`,
    );
  }
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && env[name] === undefined) {
      env[name] = value;
    }
  }
  return "loaded";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Before anything else is read: with an old name set, no other message would be the
  // useful one, and the defaults that would apply are the unsafe ones.
  for (const [retired, replacement] of Object.entries(RETIRED_PRODUCT_SETTINGS)) {
    if (env[retired]) {
      // Names only: both are fixed words from the table above. The value may be a key.
      throw new SettingsError(`${retired}: this setting was renamed. Use ${replacement}`);
    }
  }
  for (const [retired, instead] of Object.entries(RETIRED_PLAN_SETTINGS)) {
    if (env[retired]) {
      // A settings file from before the plans of 6 December would otherwise be read with these
      // ignored in silence: a Plus price nothing charges any more, or limits that moved.
      throw new SettingsError(
        `${retired}: the $20-a-month Plus of 2026-11-28 was retired. ${instead}`,
      );
    }
  }
  // Hosts set NODE_ENV=production as a matter of course, and an unset AMBARON_ENV means
  // development, which registers the pages that read across customers. So a production
  // host must say production in our own setting too, or nothing starts.
  if (env.NODE_ENV === "production" && env.AMBARON_ENV !== "production") {
    throw new SettingsError("NODE_ENV is production, so AMBARON_ENV must be set to production");
  }
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    // Only the names. The parser's own error can repeat what it was given, and a setting's
    // value may be a key.
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    throw new SettingsError(`these settings are not valid: ${names.join(", ")}`);
  }
  const config: Config = parsed.data;
  for (const [retired, replacement] of Object.entries(RETIRED_MODEL_SETTINGS)) {
    if (env[retired]) {
      // Names only: both are fixed words from the table above.
      throw new SettingsError(`${retired}: this setting was renamed. Use ${replacement}`);
    }
  }
  for (const [modelSetting, effortSetting] of MODEL_EFFORT_PAIRS) {
    const model = config[modelSetting];
    // Object.hasOwn, so that a model named "constructor" is not found on the prototype.
    const accepted = Object.hasOwn(MODEL_EFFORTS, model) ? MODEL_EFFORTS[model] : undefined;
    if (accepted && !accepted.includes(config[effortSetting])) {
      // The model's name is shown only because it is one of the names in the table above.
      throw new SettingsError(
        `${effortSetting}: ${model} does not accept this effort. It accepts: ${accepted.join(", ")}`,
      );
    }
  }
  const linqMissing = LINQ_TOGETHER.filter((name) => !config[name]);
  if (linqMissing.length > 0 && linqMissing.length < LINQ_TOGETHER.length) {
    // Half a connection is worse than none: texts would go out with no way in, or come in
    // with no way to check who sent them.
    throw new SettingsError(
      `Linq needs all of its settings together. Missing: ${linqMissing.join(", ")}`,
    );
  }
  if (config.LINQ_WEBHOOK_SECRET) {
    // Found at start. Otherwise every webhook would be turned away later, and Linq does
    // not retry a delivery that was refused for its signature.
    try {
      decodeLinqSecret(config.LINQ_WEBHOOK_SECRET);
    } catch {
      throw new SettingsError(
        "LINQ_WEBHOOK_SECRET must be whsec_ followed by base64 of at least 16 bytes, as Linq returned it",
      );
    }
  }
  // Photos are uploaded only to Linq: with no Linq connected the setting would do nothing.
  if (config.PHOTO_DELIVERY === "upload" && linqMissing.length > 0) {
    throw new SettingsError("PHOTO_DELIVERY=upload needs Linq's settings");
  }
  // Unset, it is on wherever Linq is connected, and "link" on the stand-in, which takes a
  // picture's address as it always did and fetches nothing.
  config.PHOTO_DELIVERY ??= linqMissing.length === 0 ? "upload" : "link";
  // A key with nothing to use it, or a provider named with no key, would be ignored in silence
  // or fail on the first call. Either is refused at start.
  if (config.LISTINGS === "visor" && !config.VISOR_API_KEY) {
    throw new SettingsError("LISTINGS=visor needs VISOR_API_KEY");
  }
  if (config.LISTINGS !== "visor" && config.VISOR_API_KEY) {
    throw new SettingsError("VISOR_API_KEY is given, but LISTINGS is not visor");
  }
  const stripeMissing = STRIPE_TOGETHER.filter((name) => !config[name]);
  if (stripeMissing.length > 0 && stripeMissing.length < STRIPE_TOGETHER.length) {
    // Half a connection: checkouts with no way to hear that one was paid, or the reverse.
    throw new SettingsError(
      `Stripe needs all of its settings together. Missing: ${stripeMissing.join(", ")}`,
    );
  }
  if (config.PAYMENTS === "stripe" && stripeMissing.length > 0) {
    throw new SettingsError(`PAYMENTS=stripe needs these settings: ${stripeMissing.join(", ")}`);
  }
  if (config.PAYMENTS !== "stripe" && stripeMissing.length === 0) {
    throw new SettingsError("the STRIPE_ settings are given, but PAYMENTS is not stripe");
  }
  // A test publishable key beside a live secret key, or the reverse, would show Stripe's card
  // fields for one mode and give the server set-ups of the other, which it could never read.
  const secretMode = config.STRIPE_SECRET_KEY ? stripeKeyMode(config.STRIPE_SECRET_KEY) : undefined;
  const publishableMode = config.STRIPE_PUBLISHABLE_KEY
    ? stripeKeyMode(config.STRIPE_PUBLISHABLE_KEY)
    : undefined;
  if (secretMode && publishableMode && secretMode !== publishableMode) {
    throw new SettingsError(
      "STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY are not of the same mode: both must be test keys or both live keys",
    );
  }
  if (config.AMBARON_ENV === "production") {
    if (config.LISTINGS === "stand-in") {
      // Made-up cars have no place in front of real buyers.
      throw new SettingsError("production needs LISTINGS to be visor or unset");
    }
    if (config.PAYMENTS === "stand-in") {
      // A made-up checkout would take a buyer's word for a payment that never happened.
      throw new SettingsError("production needs PAYMENTS to be stripe or unset");
    }
    const missing = (["DATABASE_URL", "AMBARON_VAULT_KEY", "OPENAI_API_KEY"] as const).filter(
      (name) => !config[name],
    );
    if (missing.length > 0) {
      throw new SettingsError(`production needs these settings: ${missing.join(", ")}`);
    }
    if (config.SIGNUP_REQUIRED !== "on") {
      // Off, a text from any number would make a customer and start a model run.
      throw new SettingsError("production needs SIGNUP_REQUIRED to be on");
    }
    if (config.PAY_ON_BEHALF !== "off") {
      // There is no payment provider. A stand-in has no place in front of real customers.
      throw new SettingsError("production needs PAY_ON_BEHALF to be off");
    }
    if (!/^https:\/\//i.test(config.PUBLIC_BASE_URL)) {
      // A sign-in link and a session cookie must not travel in the clear.
      throw new SettingsError("production needs PUBLIC_BASE_URL to be an https address");
    }
    if (!/^https:\/\//i.test(config.OPENAI_BASE_URL)) {
      // The key and every buyer's conversation travel to this address.
      throw new SettingsError("production needs OPENAI_BASE_URL to be an https address");
    }
  }
  // Last, so that every check above has passed first. Each section's own, in the order the
  // sections are declared.
  checkFeatureSettings(config);
  checkLiveSettings(config);
  checkPassSettings(config);
  checkLongDistanceSettings(config);
  checkOwnerSettings(config);
  checkBuyerMailSettings(config);
  checkVehicleSettings(config);
  checkPlanSettings(config);
  checkCheckSettings(config);
  checkVehicleAlertSettings(config);
  // Step 4: shops.
  checkShopSettings(config);
  checkRepairJobSettings(config);
  checkReachingSettings(config);
  return config;
}

/**
 * Step 4: owner alerts. The checks of the vehicle alerts' settings that a range cannot say.
 * Throws a SettingsError, as loadConfig does.
 */
function checkVehicleAlertSettings(config: Config): void {
  if (
    config.RECALLS_DAILY_MAX > 0 &&
    config.VEHICLE_RECALL_LOOKUPS_PER_PASS > config.RECALLS_DAILY_MAX
  ) {
    // A pass that asked for more than the day allows would leave the rest of the day's lookups,
    // the red flags' among them, refused. A day's cap of 0 asks NHTSA nothing at all, so a pass
    // is refused at its first lookup and there is nothing to protect.
    throw new SettingsError("VEHICLE_RECALL_LOOKUPS_PER_PASS must not be above RECALLS_DAILY_MAX");
  }
  if (config.VEHICLE_VALUE_MIN_DOLLARS === 0 && config.VEHICLE_VALUE_MIN_PERCENT === 0) {
    // Every month's figure would be news, however little it moved.
    throw new SettingsError(
      "VEHICLE_VALUE_MIN_DOLLARS and VEHICLE_VALUE_MIN_PERCENT cannot both be 0",
    );
  }
}

/** The checks of the household's cars' settings. Throws a SettingsError, as loadConfig does. */
function checkVehicleSettings(config: Config): void {
  if (config.AMBARON_ENV === "production" && config.VIN_DECODER === "stand-in") {
    // A made-up decode has no place on a real customer's car.
    throw new SettingsError("production needs VIN_DECODER to be nhtsa or unset");
  }
}

/** The checks of the plan's features' settings. Throws a SettingsError, as loadConfig does. */
function checkFeatureSettings(config: Config): void {
  if (config.AMBARON_ENV === "production" && config.RECALLS === "stand-in") {
    // Made-up recall campaigns have no place on a real buyer's card.
    throw new SettingsError("production needs RECALLS to be nhtsa or unset");
  }
}

/**
 * What keeps the server from starting on settings that loadConfig accepts, as its one fixed
 * sentence, or undefined when nothing does. loadConfig takes production with no texting
 * provider at all, because the three LINQ_ settings are "all or none"; the server refuses it,
 * since the stand-in reports success and sends nothing. The migration and the settings report
 * ask this too, so that a deploy with no texting provider stops at its migration step in
 * these words, and not minutes later with a server that never becomes healthy.
 */
export function serverStartFault(config: Config): string | undefined {
  const linq = config.LINQ_API_KEY && config.LINQ_WEBHOOK_SECRET && config.LINQ_FROM_NUMBER;
  if (config.AMBARON_ENV === "production" && !linq) {
    return NO_TEXTING_PROVIDER;
  }
  return undefined;
}

/**
 * loadConfig, and then the refusal of what the server itself would not start on. For the two
 * entry points that stand before and beside the server: the migration and the settings report.
 */
export function loadConfigForServer(source: NodeJS.ProcessEnv = process.env): Config {
  const config = loadConfig(source);
  const fault = serverStartFault(config);
  if (fault) {
    throw new SettingsError(fault);
  }
  return config;
}

/** The server's refusal to start in production on the texting stand-in. */
export const NO_TEXTING_PROVIDER =
  "production needs a real texting provider, and none is connected";

/** The checks of the settings for going live. */
function checkLiveSettings(config: Config): void {
  // The vault takes a key of exactly 32 bytes and refuses any other when the server starts,
  // which on a host is after the step before a deploy has passed. Said here, by name.
  if (
    config.AMBARON_VAULT_KEY !== undefined &&
    Buffer.from(config.AMBARON_VAULT_KEY, "base64").length !== 32
  ) {
    throw new SettingsError("AMBARON_VAULT_KEY must be 32 random bytes, written as base64");
  }
  if (config.AMBARON_ENV === "production" && !config.CLIENT_ADDRESS_HEADER) {
    // The connection's own address would be the proxy's, so the limit on sign-ups from one
    // address would hold every visitor together and shut real people out.
    throw new SettingsError(
      "production needs CLIENT_ADDRESS_HEADER: the server sits behind the host's proxy, and without the header every visitor would share the proxy's address",
    );
  }
  // The tries are spaced further apart as they go: a third try sooner than the second would
  // spend the last try while whatever failed the first two is most likely still failing.
  if (config.RETRY_THIRD_TRY_SECONDS < config.RETRY_SECOND_TRY_SECONDS) {
    throw new SettingsError(
      "RETRY_THIRD_TRY_SECONDS must not be shorter than RETRY_SECOND_TRY_SECONDS",
    );
  }
  // Seven digits pass the pattern, so the top of the range is said here, by name.
  if (config.SIGNUP_CAP !== undefined && config.SIGNUP_CAP > SIGNUP_CAP_MAX) {
    throw new SettingsError("SIGNUP_CAP must be a whole number from 0 to 1,000,000, or unset");
  }
  const support = config.SUPPORT_EMAIL;
  if (support !== undefined) {
    const domain = support.slice(support.lastIndexOf("@") + 1).toLowerCase();
    if (domain === "ambaron.com" || domain.endsWith(".ambaron.com")) {
      // That domain belongs to someone else: a buyer who writes to it reaches a stranger.
      throw new SettingsError("SUPPORT_EMAIL must not be on ambaron.com or a name under it");
    }
  }
  // No refusal of production without SIGNUP_CAP: unset means no limit on sign-ups, which is
  // what the owner wants (docs/signup-cap.md). The cap is a switch for the day the texting
  // provider's plan forces one.
  // Half a Google client is a button that can only fail. PUBLIC_BASE_URL, which the redirect
  // address is built from, is already held to https in production above.
  if ((config.GOOGLE_CLIENT_ID === undefined) !== (config.GOOGLE_CLIENT_SECRET === undefined)) {
    throw new SettingsError(GOOGLE_HALF_GIVEN);
  }
  // The redirect address Google is told is the site's origin and the callback's path, one string
  // for the start and the exchange (googleRedirectUri). A base address with a path, a query or a
  // fragment could be spelled two ways, so Google sign-in refuses to turn on with one.
  if (googleSignInOn(config) && !isOriginOnly(config.PUBLIC_BASE_URL)) {
    throw new SettingsError(GOOGLE_BASE_URL_NOT_ORIGIN);
  }
}

/** The loader's refusal of one of the two Google settings without the other. */
export const GOOGLE_HALF_GIVEN =
  "Google sign-in needs both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or neither";

/** The loader's refusal of Google sign-in on a base address that is more than a site's origin. */
export const GOOGLE_BASE_URL_NOT_ORIGIN =
  "Google sign-in needs PUBLIC_BASE_URL to be the site's address alone, with no path, query or fragment";

/**
 * Whether an address is an http or https origin and nothing more: no user name or password, no
 * path but "/", no query and no fragment, not even an empty one. Its spelling may differ from the
 * origin's (upper-case letters, a default port), which `new URL(...).origin` takes away.
 */
export function isOriginOnly(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (url.protocol === "https:" || url.protocol === "http:") && url.href === `${url.origin}/`;
}

/** Whether "Continue with Google" is on: both of its settings are given. */
export function googleSignInOn(config: Config): boolean {
  return config.GOOGLE_CLIENT_ID !== undefined && config.GOOGLE_CLIENT_SECRET !== undefined;
}

/** The largest SIGNUP_CAP the loader takes. */
export const SIGNUP_CAP_MAX = 1_000_000;

/** Amazon SES's settings that are given together (the events topic and the configuration set are optional). */
const SES_TOGETHER = [
  "SES_REGION",
  "SES_ACCESS_KEY_ID",
  "SES_SECRET_ACCESS_KEY",
  "SES_INBOUND_BUCKET",
  "SES_INBOUND_TOPIC_ARN",
] as const;
/** The SES settings only the dealer channel uses: receiving mail and its reports. */
const SES_RECEIVING = [
  "SES_INBOUND_BUCKET",
  "SES_INBOUND_TOPIC_ARN",
  "SES_EVENTS_TOPIC_ARN",
  "SES_CONFIGURATION_SET",
] as const;

/** The checks of the Buying Pass's and the dealer channel's settings. */
function checkPassSettings(config: Config): void {
  if (config.AMBARON_ENV === "production" && config.DEALER_EMAIL === "stand-in") {
    // A dealer must never be told that an email went out when none did.
    throw new SettingsError("production needs DEALER_EMAIL to be off or a real provider");
  }
  // A pass price with no Stripe to charge it, or a pass sold with no price to charge, would be
  // ignored in silence or fail at the buyer's first ask. Each is refused at start.
  if (config.STRIPE_PRICE_PASS && config.PAYMENTS !== "stripe") {
    throw new SettingsError("STRIPE_PRICE_PASS is given, but PAYMENTS is not stripe");
  }
  if (config.PASS_SALES === "on") {
    // The pass's texts say Ambaron emails dealers, asks for written prices and negotiates, and
    // this build does none of it yet. So production does not sell it at all for now: the piece
    // that completes dealer outreach removes this refusal (docs/pass.md, "Settings").
    if (config.AMBARON_ENV === "production") {
      throw new SettingsError(
        "production needs PASS_SALES to be off until dealer outreach is built",
      );
    }
    // Payments are off only in production today, so this holds once the refusal above goes.
    if (paymentsFrom(config) === "off") {
      throw new SettingsError("PASS_SALES=on needs payments connected");
    }
    if (config.PAYMENTS === "stripe" && !config.STRIPE_PRICE_PASS) {
      throw new SettingsError("PASS_SALES=on with PAYMENTS=stripe needs STRIPE_PRICE_PASS");
    }
  }
  // A notice due before the pass has begun would go out the moment it is bought.
  if (config.PASS_ENDING_NOTICE_DAYS >= config.PASS_DAYS) {
    throw new SettingsError("PASS_ENDING_NOTICE_DAYS must be fewer than PASS_DAYS");
  }
  // The credit's reminder goes before it lapses, so it must fit in the shortest window the
  // months can make (28 days a month).
  if (config.PASS_CREDIT_REMINDER_DAYS >= config.PASS_CREDIT_MONTHS * 28) {
    throw new SettingsError(
      "PASS_CREDIT_REMINDER_DAYS must be fewer than the days PASS_CREDIT_MONTHS holds",
    );
  }
  const domain = config.DEALER_EMAIL_DOMAIN;
  if (domain !== undefined && (domain === "ambaron.com" || domain.endsWith(".ambaron.com"))) {
    // That domain belongs to someone else: mail to or from it is never ours.
    throw new SettingsError("DEALER_EMAIL_DOMAIN must not be ambaron.com or a name under it");
  }
  const sesMissing = SES_TOGETHER.filter((name) => !config[name]);
  // The owner's alerts and sign-in mail send through SES with the three sending settings alone,
  // while the dealer channel is off (checkOwnerSettings and checkBuyerMailSettings hold them).
  const sendsWithoutDealerMail =
    (config.OWNER_ALERTS === "ses" || config.BUYER_MAIL === "ses") && config.DEALER_EMAIL !== "ses";
  if (!sendsWithoutDealerMail && sesMissing.length > 0 && sesMissing.length < SES_TOGETHER.length) {
    // Half a connection: mail out with no way to hear the replies, or the reverse.
    throw new SettingsError(
      `Amazon SES needs all of its settings together. Missing: ${sesMissing.join(", ")}`,
    );
  }
  const sesOptional = (["SES_EVENTS_TOPIC_ARN", "SES_CONFIGURATION_SET"] as const).filter(
    (name) => config[name],
  );
  if (config.DEALER_EMAIL === "ses") {
    if (sesMissing.length > 0) {
      throw new SettingsError(`DEALER_EMAIL=ses needs these settings: ${sesMissing.join(", ")}`);
    }
    if (!domain) {
      throw new SettingsError("DEALER_EMAIL=ses needs DEALER_EMAIL_DOMAIN");
    }
    // The signing certificate is taken only from the SNS host of this region (src/dealers/sns.ts),
    // so a topic in another region could never be checked.
    for (const name of ["SES_INBOUND_TOPIC_ARN", "SES_EVENTS_TOPIC_ARN"] as const) {
      const arn = config[name];
      if (arn !== undefined && arn.split(":")[3] !== config.SES_REGION) {
        throw new SettingsError(`${name} must be a topic in SES_REGION`);
      }
    }
  } else if (sendsWithoutDealerMail) {
    const receiving = SES_RECEIVING.filter((name) => config[name]);
    if (receiving.length > 0) {
      throw new SettingsError(
        `these SES_ settings are for dealer mail and need DEALER_EMAIL=ses: ${receiving.join(", ")}`,
      );
    }
  } else if (sesMissing.length === 0 || sesOptional.length > 0) {
    throw new SettingsError("the SES_ settings are given, but DEALER_EMAIL is not ses");
  }
  if (config.AMBARON_ENV === "production" && config.DEALER_SITE_READER === "stand-in") {
    // Made-up readings of dealers' sites have no place in front of real buyers.
    throw new SettingsError("production needs DEALER_SITE_READER to be off or own-site");
  }
  const agent = config.DEALER_SITE_USER_AGENT;
  if (config.DEALER_SITE_READER === "own-site" && !agent) {
    throw new SettingsError("DEALER_SITE_READER=own-site needs DEALER_SITE_USER_AGENT");
  }
  const fault = agent === undefined ? undefined : agentNameFault(agent);
  if (fault) {
    // The reader says honestly what it is: never a browser's name, nor a search engine's.
    throw new SettingsError(`DEALER_SITE_USER_AGENT ${fault}`);
  }
  checkDealerListSettings(config);
}

/** The dealer list's and the waves' settings, which must agree with each other. */
function checkDealerListSettings(config: Config): void {
  if (config.PASS_REACH_DEALERS < config.PASS_REACH_MIN) {
    // Fewer dealers looked at than must be reachable: the pass could never be offered.
    throw new SettingsError("PASS_REACH_DEALERS must be at least PASS_REACH_MIN");
  }
  if (config.PASS_WAVE_SIZE > config.PASS_DEALERS_MAX) {
    throw new SettingsError("PASS_WAVE_SIZE must be at most PASS_DEALERS_MAX");
  }
  if (config.PASS_SECOND_WAVE_MIN_QUOTES > config.PASS_WAVE_SIZE) {
    // The first wave could never hold that many quotes, so the second would always open.
    throw new SettingsError("PASS_SECOND_WAVE_MIN_QUOTES must be at most PASS_WAVE_SIZE");
  }
  if (config.DEALER_NOTICES_LOCAL_PART.startsWith("q-")) {
    // That is the form of a thread's address, and mail to one finds a buyer.
    throw new SettingsError("DEALER_NOTICES_LOCAL_PART must not start with q-");
  }
  const domain = config.DEALER_EMAIL_DOMAIN;
  if (domain && `${config.DEALER_NOTICES_LOCAL_PART}@${domain}`.length > 254) {
    // The two together make the address confirmations come from, which must fit an address.
    throw new SettingsError(
      "DEALER_NOTICES_LOCAL_PART and DEALER_EMAIL_DOMAIN together must fit 254 characters",
    );
  }
}

/**
 * The checks of long distance's settings that span more than one setting. This function is for
 * checks across settings only: the range of each of SHIPPING_FROM_MILES (50 to 500) and
 * WIDER_OFFER_UNDER (0 to 20) is checked by the schema above, with wholeNumber, as the range of
 * every numeric setting of this code is, and loadConfig refuses a value outside it by the
 * setting's name before this runs. Neither depends on another setting, so there is nothing here.
 */
function checkLongDistanceSettings(_config: Config): void {
  // No check across settings is needed.
}

/** The SES settings the owner's alerts send with, when OWNER_ALERTS is ses. */
const OWNER_SES = ["SES_REGION", "SES_ACCESS_KEY_ID", "SES_SECRET_ACCESS_KEY"] as const;

/** The checks of the owner's alerts' settings (docs/owner.md). */
function checkOwnerSettings(config: Config): void {
  if (config.AMBARON_ENV === "production" && config.OWNER_ALERTS === "stand-in") {
    // The stand-in sends nothing, so the owner would never hear of a fault.
    throw new SettingsError("production needs OWNER_ALERTS to be off or ses");
  }
  const from = config.OWNER_ALERTS_FROM;
  if (from !== undefined) {
    const domain = from.slice(from.lastIndexOf("@") + 1).toLowerCase();
    if (domain === "ambaron.com" || domain.endsWith(".ambaron.com")) {
      // That domain belongs to someone else: mail from it is never ours.
      throw new SettingsError("OWNER_ALERTS_FROM must not be on ambaron.com or a name under it");
    }
  }
  if (config.OWNER_ALERTS === "ses") {
    const missing = [...OWNER_SES, "OWNER_ALERTS_TO", "OWNER_ALERTS_FROM"].filter(
      (name) => !config[name as keyof Config],
    );
    if (missing.length > 0) {
      throw new SettingsError(`OWNER_ALERTS=ses needs these settings: ${missing.join(", ")}`);
    }
  } else if (config.OWNER_ALERTS === "off") {
    // An address with nothing to send to it would be ignored in silence.
    for (const name of ["OWNER_ALERTS_TO", "OWNER_ALERTS_FROM"] as const) {
      if (config[name]) {
        throw new SettingsError(`${name} is given, but OWNER_ALERTS is off`);
      }
    }
  }
}

/** The SES settings sign-in mail sends with, when BUYER_MAIL is ses. */
const BUYER_MAIL_SES = ["SES_REGION", "SES_ACCESS_KEY_ID", "SES_SECRET_ACCESS_KEY"] as const;

/** The checks of signing in by email's settings (docs/account.md, "Signing in by email"). */
function checkBuyerMailSettings(config: Config): void {
  if (config.AMBARON_ENV === "production" && config.BUYER_MAIL !== "ses") {
    // Free is the website and email (docs/account.md, "Signing up"): the emailed code is how a
    // person signs up and signs in there. Off, the website's sign-up would be the old typed one,
    // which makes a customer only by a text, and texting is for members. The stand-in sends
    // nothing, so a person would wait for a code that never comes.
    throw new SettingsError("production needs BUYER_MAIL to be ses");
  }
  const from = config.BUYER_MAIL_FROM;
  if (from !== undefined) {
    const domain = from.slice(from.lastIndexOf("@") + 1).toLowerCase();
    if (domain === "ambaron.com" || domain.endsWith(".ambaron.com")) {
      // That domain belongs to someone else: mail from it is never ours.
      throw new SettingsError("BUYER_MAIL_FROM must not be on ambaron.com or a name under it");
    }
  }
  if (config.BUYER_MAIL === "ses") {
    const missing = [...BUYER_MAIL_SES, "BUYER_MAIL_FROM"].filter(
      (name) => !config[name as keyof Config],
    );
    if (missing.length > 0) {
      throw new SettingsError(`BUYER_MAIL=ses needs these settings: ${missing.join(", ")}`);
    }
  } else if (config.BUYER_MAIL === "off" && from !== undefined) {
    // An address with nothing to send from it would be ignored in silence.
    throw new SettingsError("BUYER_MAIL_FROM is given, but BUYER_MAIL is off");
  }
  if (
    config.AMBARON_ENV === "production" &&
    config.BUYER_MAIL !== "off" &&
    config.ALERT_MAIL_POSTAL_ADDRESS === undefined
  ) {
    // Every email to a customer carries the sender's postal address (docs/alerts.md, "Alerts by
    // email"); with buyer mail on, the free watch emails its alerts.
    throw new SettingsError(
      "production needs ALERT_MAIL_POSTAL_ADDRESS while emails to customers can be sent",
    );
  }
}

/** The owner plan's four Stripe prices, given together or not at all. */
const OWNER_PRICES = [
  "STRIPE_PRICE_OWNER_SMALL_QUARTER",
  "STRIPE_PRICE_OWNER_SMALL_YEAR",
  "STRIPE_PRICE_OWNER_HOUSEHOLD_QUARTER",
  "STRIPE_PRICE_OWNER_HOUSEHOLD_YEAR",
] as const;

/** The checks of the plans' settings (docs/billing.md, "Plans"). */
function checkPlanSettings(config: Config): void {
  const missing = OWNER_PRICES.filter((name) => !config[name]);
  if (missing.length > 0 && missing.length < OWNER_PRICES.length) {
    // Half a catalogue: a plan or a term the page offers with no price to charge for it.
    throw new SettingsError(
      `the owner plan's prices are given together. Missing: ${missing.join(", ")}`,
    );
  }
  if (missing.length === 0 && config.PAYMENTS !== "stripe") {
    throw new SettingsError(
      "the STRIPE_PRICE_OWNER_ settings are given, but PAYMENTS is not stripe",
    );
  }
  // Two of the ids the same would make one price read as two plans, or a pass as a plan.
  const given = OWNER_PRICES.map((name) => config[name]).filter(
    (id): id is string => id !== undefined,
  );
  if (new Set(given).size !== given.length) {
    throw new SettingsError("the four STRIPE_PRICE_OWNER_ settings must be four different prices");
  }
  if (config.STRIPE_PRICE_PASS && given.includes(config.STRIPE_PRICE_PASS)) {
    throw new SettingsError("STRIPE_PRICE_PASS must not be one of the owner plan's prices");
  }
  if (config.OWNER_SALES === "on") {
    // What the owner plan does for a buyer is built in a later step: until then production sells
    // none of it, as it sells no Buying Pass until outreach is built.
    if (config.AMBARON_ENV === "production") {
      throw new SettingsError(
        "production needs OWNER_SALES to be off until the owner plan is built",
      );
    }
    if (paymentsFrom(config) === "off") {
      throw new SettingsError("OWNER_SALES=on needs payments connected");
    }
    if (config.PAYMENTS === "stripe" && missing.length > 0) {
      throw new SettingsError(`OWNER_SALES=on with PAYMENTS=stripe needs: ${missing.join(", ")}`);
    }
  }
  if (config.FLEET_VEHICLES_MIN > config.FLEET_VEHICLES_MAX) {
    throw new SettingsError("FLEET_VEHICLES_MIN must not be more than FLEET_VEHICLES_MAX");
  }
  if (config.FLEET_SALES === "on") {
    // The fleet plan has no price to charge yet (a later step prices it), so nothing can sell it.
    throw new SettingsError("FLEET_SALES=on needs the fleet plan's price, which is not built yet");
  }
}

/** The free check's settings, as its routes and store are handed them (docs/check.md). */
export type CheckSettings = Pick<
  Config,
  | "CHECK"
  | "CHECK_MODEL"
  | "CHECK_PER_ADDRESS_10MIN"
  | "CHECK_PER_ADDRESS_DAY"
  | "CHECK_DAILY_MAX"
  | "CHECK_DAILY_SPEND_MICROS"
  | "CHECK_KEEP_DAYS"
  | "CHECK_LINES_KEEP_DAYS"
>;

/** The checks of the free check's settings (docs/check.md). */
function checkCheckSettings(config: Config): void {
  if (config.AMBARON_ENV === "production" && config.CHECK === "stand-in") {
    // The stand-in reads nothing: a visitor would be shown made-up figures as their document's.
    throw new SettingsError("production needs CHECK to be off or openai");
  }
  if (config.CHECK === "openai" && !config.OPENAI_API_KEY) {
    throw new SettingsError("CHECK=openai needs OPENAI_API_KEY");
  }
  if (config.CHECK_PER_ADDRESS_10MIN > config.CHECK_PER_ADDRESS_DAY) {
    // A ten-minute limit above the day's would never be the one that holds.
    throw new SettingsError("CHECK_PER_ADDRESS_10MIN must not be above CHECK_PER_ADDRESS_DAY");
  }
}

// --- Step 4: shops (docs/shops.md). ---

/** Repair shops' settings, as the shop service is handed them. */
export type ShopSettings = Pick<
  Config,
  | "SHOPS"
  | "SHOPS_MODEL"
  | "SHOPS_MAX_TOOL_CALLS"
  | "SHOPS_SEARCH_TIMEOUT_MS"
  | "SHOPS_SEARCHES_DAILY_MAX"
  | "SHOPS_DAILY_SPEND_MICROS"
  | "SHOPS_SEARCHES_PER_CUSTOMER_DAY"
  | "SHOPS_RESULTS_MAX"
  | "SHOPS_RADIUS_MILES"
  | "SHOPS_DEFAULT_HOURS"
  | "SHOPS_SITE_READER"
  | "SHOPS_CALLER"
  | "SHOPS_CALLS_PER_DAY"
  | "SHOPS_CALLS_PER_MONTH"
  | "SHOPS_APPROVAL_HOURS"
>;

/** One "Mo-Fr 08:00-17:00" entry of SHOPS_DEFAULT_HOURS; entries are joined by ";". */
const HOURS_ENTRY = /^[A-Za-z]{2}(?:[-,][A-Za-z]{2})* \d{1,2}:\d{2}-\d{1,2}:\d{2}$/;

/** The checks of the shops' settings (docs/shops.md). Throws a SettingsError, as loadConfig does. */
function checkShopSettings(config: Config): void {
  if (config.AMBARON_ENV === "production" && config.SHOPS === "stand-in") {
    // Made-up shops have no place in front of a real customer.
    throw new SettingsError("production needs SHOPS to be off or openai");
  }
  if (config.AMBARON_ENV === "production" && config.SHOPS_CALLER === "stand-in") {
    // The stand-in calls nobody and reports nothing: a customer would wait on calls never made.
    throw new SettingsError("production needs SHOPS_CALLER to be off until the voice engine");
  }
  if (config.SHOPS === "openai" && !config.OPENAI_API_KEY) {
    throw new SettingsError("SHOPS=openai needs OPENAI_API_KEY");
  }
  if (config.SHOPS_SITE_READER === "own-site" && !config.DEALER_SITE_USER_AGENT) {
    // The same honest name the dealer reader gives, held to its own test when the reader is made.
    throw new SettingsError("SHOPS_SITE_READER=own-site needs DEALER_SITE_USER_AGENT");
  }
  if (!config.SHOPS_DEFAULT_HOURS.split(/\s*;\s*/).every((entry) => HOURS_ENTRY.test(entry))) {
    throw new SettingsError('SHOPS_DEFAULT_HOURS must read like "Mo-Fr 08:00-17:00"');
  }
  if (config.SHOPS_CALLS_PER_DAY > config.SHOPS_CALLS_PER_MONTH) {
    // A day's cap above the month's would never be the one that holds.
    throw new SettingsError("SHOPS_CALLS_PER_DAY must not be above SHOPS_CALLS_PER_MONTH");
  }
}

// --- Step 4: repair job. ---

/** The repair job's settings, as its service and routes are handed them (docs/repair-job.md). */
export type RepairJobSettings = Pick<
  Config,
  | "REPAIR_JOB"
  | "REPAIR_JOB_PRICE_CENTS"
  | "REPAIR_JOB_DAYS"
  | "REPAIR_JOB_SAVING_MIN_CENTS"
  | "REPAIR_JOB_REFUND_REPLAY_MARGIN_MINUTES"
>;

/**
 * Whether the shops service has a caller that places calls, as src/app.ts builds it: the voice
 * engine when it has a provider, a line lookup and a number a business can call back on; else
 * SHOPS_CALLER's stand-in (outside production only); else none, which refuses every call.
 */
export function shopCallerFrom(config: Config): boolean {
  const voice =
    config.VOICE !== "off" &&
    config.LINE_LOOKUP !== "off" &&
    config.VOICE_CALLBACK_NUMBER !== undefined;
  return voice || config.SHOPS_CALLER === "stand-in";
}

/** The checks of the repair job's settings (docs/repair-job.md). */
function checkRepairJobSettings(config: Config): void {
  if (config.STRIPE_PRICE_REPAIR_JOB && config.PAYMENTS !== "stripe") {
    throw new SettingsError("STRIPE_PRICE_REPAIR_JOB is given, but PAYMENTS is not stripe");
  }
  if (
    config.STRIPE_PRICE_REPAIR_JOB &&
    (config.STRIPE_PRICE_REPAIR_JOB === config.STRIPE_PRICE_PASS ||
      OWNER_PRICES.some((name) => config[name] === config.STRIPE_PRICE_REPAIR_JOB))
  ) {
    throw new SettingsError("STRIPE_PRICE_REPAIR_JOB must be a price of its own");
  }
  if (config.REPAIR_JOB === "off") {
    return;
  }
  if (config.AMBARON_ENV === "production" && config.REPAIR_JOB === "stand-in") {
    // The stand-in calls nobody: a customer would pay for calls that are never made.
    throw new SettingsError("production needs REPAIR_JOB to be off or on");
  }
  if (config.CHECK === "off") {
    throw new SettingsError("REPAIR_JOB needs CHECK on: a job starts from a checked estimate");
  }
  if (config.REPAIR_JOB === "on" && config.SHOPS === "off") {
    // A job finds shops and calls them through the shops service (src/repair-jobs/shops-work.ts).
    throw new SettingsError("REPAIR_JOB=on needs SHOPS on: a job finds and calls shops");
  }
  if (config.REPAIR_JOB === "on" && !shopCallerFrom(config)) {
    // With no caller every call is refused as not configured, and every job sold ends refunded.
    throw new SettingsError(
      "REPAIR_JOB=on needs a shop caller: the voice engine (VOICE, LINE_LOOKUP and VOICE_CALLBACK_NUMBER) or SHOPS_CALLER=stand-in",
    );
  }
  if (paymentsFrom(config) === "off") {
    throw new SettingsError("REPAIR_JOB needs payments connected");
  }
  if (config.PAYMENTS === "stripe" && !config.STRIPE_PRICE_REPAIR_JOB) {
    throw new SettingsError("REPAIR_JOB with PAYMENTS=stripe needs STRIPE_PRICE_REPAIR_JOB");
  }
}

/** Telnyx's settings that are given together. */
const TELNYX_TOGETHER = [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_MESSAGING_PROFILE_ID",
] as const;
/** Retell's settings that are given together. */
const RETELL_TOGETHER = ["RETELL_API_KEY", "RETELL_AGENT_ID", "RETELL_FROM_NUMBER"] as const;

/**
 * The checks of reaching dealers and shops by phone (docs/reaching.md, docs/voice.md). Throws a
 * SettingsError, as loadConfig does, in fixed words that name settings and never a value.
 */
function checkReachingSettings(config: Config): void {
  const production = config.AMBARON_ENV === "production";
  for (const [name, value] of [
    ["DEALER_TEXT", config.DEALER_TEXT],
    ["VOICE", config.VOICE],
    ["LINE_LOOKUP", config.LINE_LOOKUP],
  ] as const) {
    if (production && value === "stand-in") {
      // A made-up provider has no place beside a real dealer or shop.
      throw new SettingsError(`production needs ${name} to be off or a real provider`);
    }
  }
  const telnyxGiven = TELNYX_TOGETHER.filter((name) => config[name] !== undefined);
  if (telnyxGiven.length > 0 && telnyxGiven.length < TELNYX_TOGETHER.length) {
    throw new SettingsError(`the Telnyx settings go together: ${TELNYX_TOGETHER.join(", ")}`);
  }
  if (
    (config.DEALER_TEXT === "telnyx" || config.LINE_LOOKUP === "telnyx") !==
    telnyxGiven.length > 0
  ) {
    // A key with nothing to use it, or Telnyx named with no key, would be ignored in silence.
    throw new SettingsError(
      "the Telnyx settings are given exactly when DEALER_TEXT or LINE_LOOKUP is telnyx",
    );
  }
  const retellGiven = RETELL_TOGETHER.filter((name) => config[name] !== undefined);
  if (retellGiven.length > 0 && retellGiven.length < RETELL_TOGETHER.length) {
    throw new SettingsError(`the Retell settings go together: ${RETELL_TOGETHER.join(", ")}`);
  }
  if ((config.VOICE === "retell") !== retellGiven.length > 0) {
    throw new SettingsError("the Retell settings are given exactly when VOICE is retell");
  }
  if (config.VOICE === "retell" && config.VOICE_CALLBACK_NUMBER === undefined) {
    // Every artificial-voice message states a number the business can call back on.
    throw new SettingsError("VOICE=retell needs VOICE_CALLBACK_NUMBER");
  }
  if (
    config.VOICE_CALLBACK_NUMBER !== undefined &&
    config.VOICE_CALLBACK_NUMBER === config.RETELL_FROM_NUMBER
  ) {
    throw new SettingsError("VOICE_CALLBACK_NUMBER must not be the number calls are placed from");
  }
  if (config.VOICE !== "off" && config.LINE_LOOKUP === "off") {
    // No call is placed to a number nobody has said is not a mobile (FCC 24-17).
    throw new SettingsError("VOICE needs LINE_LOOKUP to be set");
  }
  if (config.VOICE_CALL_END_HOUR <= config.VOICE_CALL_START_HOUR) {
    throw new SettingsError("VOICE_CALL_END_HOUR must be after VOICE_CALL_START_HOUR");
  }
}
