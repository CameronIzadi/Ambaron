// The renewal dates by text (docs/owner-alerts.md, "The tool"): set_renewal, for a run the
// owner's own message started (trust "customer"). Registered by this list alone (ALL_TOOLS in
// src/agent/tools.ts), and following AGENTS.md, "New tool": this folder imports only types from
// src/agent/tools.ts.
//
// The model proposes and code decides (rule 1), with add_car's care (src/vehicles/tools.ts): the
// model names a vehicle by the id list_cars gave and a date as YYYY-MM-DD, and code keeps the date
// only when one of the owner's own recent messages holds that month and day, and, when that
// message names a year, that year. A date with no year is taken only as the next time that day
// comes. The date's facts are never the model's. Each set is keyed to its text, so a second try
// of the event sets nothing again.
//
// Not marked `acts`: it reaches no one and writes only the owner's own row. It texts nothing: the
// model tells the owner what was set.

import { z } from "zod";
import type { ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { idempotencyKey } from "../core/ids.js";
import type { RenewalKind } from "../db/schema/ownership.js";
import { clearRenewal, customerToday, setRenewal } from "./store.js";

const NOT_THE_OWNERS_WORDS: ToolOutput = {
  ok: false,
  status: "not_in_owners_words",
  error:
    "none of the owner's own messages gives that date with its month and day. Nothing was set. Ask the owner for the date, and pass it as they gave it; never work a date out yourself.",
};

const NEEDS_DATE: ToolOutput = {
  ok: false,
  error: "to set a renewal date, pass the date as YYYY-MM-DD. Nothing was set.",
};

const NOT_ONE_OF_THEIRS: ToolOutput = {
  ok: false,
  error:
    "that is not one of the owner's vehicles, or it was removed. Nothing was changed. Use a car_id from list_cars.",
};

const CLOSING: ToolOutput = {
  ok: false,
  error: "the owner's account is being deleted, so nothing was changed. Do not offer it again.",
};

const DATE_REFUSED: Record<"invalid" | "past" | "too_far", ToolOutput> = {
  invalid: {
    ok: false,
    status: "date_invalid",
    error: "that is not a date of the calendar. Nothing was set. Ask the owner for the date.",
  },
  past: {
    ok: false,
    status: "date_past",
    error:
      "that date has passed. Nothing was set. Ask the owner for the next date it is due for renewal.",
  },
  too_far: {
    ok: false,
    status: "date_too_far",
    error:
      "that date is more than five years away. Nothing was set. Ask the owner to check the date.",
  },
};

const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
] as const;

const MONTH_WORD =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

/** A month, day and maybe year one message gives, as numbers. */
interface SaidDate {
  month: number;
  day: number;
  year?: number;
}

function monthOf(word: string): number {
  return MONTHS.indexOf(word.slice(0, 3) as (typeof MONTHS)[number]) + 1;
}

function yearOf(text: string | undefined): number | undefined {
  if (text === undefined) {
    return undefined;
  }
  const year = Number(text);
  return text.length === 2 ? 2000 + year : year;
}

/**
 * Every date one message gives, in the four ways an owner in the US writes one: "2027-03-15",
 * "3/15" or "3/15/27", "March 15th, 2027" and "15 March" or "the 15th of March". Nothing else is
 * read: "next month" or "in two weeks" gives no date, and the model must ask.
 */
export function datesSaid(said: string): SaidDate[] {
  const text = said.toLowerCase();
  const found: SaidDate[] = [];
  for (const m of text.matchAll(/(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/g)) {
    found.push({ year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) });
  }
  for (const m of text.matchAll(
    /(?<![\d/.-])(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{4}|\d{2}))?(?![\d/])/g,
  )) {
    found.push({ month: Number(m[1]), day: Number(m[2]), year: yearOf(m[3]) });
  }
  const ordinal = "(\\d{1,2})(?:st|nd|rd|th)?";
  const year = "(?:,?\\s+(\\d{4}))?";
  for (const m of text.matchAll(
    new RegExp(`\\b${MONTH_WORD}\\.?\\s+(?:the\\s+)?${ordinal}\\b${year}`, "g"),
  )) {
    found.push({ month: monthOf(m[1] ?? ""), day: Number(m[2]), year: yearOf(m[3]) });
  }
  for (const m of text.matchAll(
    new RegExp(`(?<!\\d)${ordinal}\\s+(?:of\\s+)?${MONTH_WORD}\\b${year}`, "g"),
  )) {
    found.push({ month: monthOf(m[2] ?? ""), day: Number(m[1]), year: yearOf(m[3]) });
  }
  return found;
}

/** The next YYYY-MM-DD with this month and day on or after today, or undefined when none is. */
function nextOccurrence(month: number, day: number, today: string): string | undefined {
  const year = Number(today.slice(0, 4));
  for (const candidate of [year, year + 1, year + 2, year + 3, year + 4]) {
    const text = `${candidate}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const at = new Date(`${text}T00:00:00Z`);
    if (!Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === text && text >= today) {
      return text;
    }
  }
  return undefined;
}

/**
 * Whether one of the owner's own messages gives this date: its month and day, and its year when
 * the message names one; with no year, the date must be the next time that day comes.
 */
export function dateInOwnersWords(words: readonly string[], dueOn: string, today: string): boolean {
  const year = Number(dueOn.slice(0, 4));
  const month = Number(dueOn.slice(5, 7));
  const day = Number(dueOn.slice(8, 10));
  return words.some((said) =>
    datesSaid(said).some(
      (date) =>
        date.month === month &&
        date.day === day &&
        (date.year === undefined
          ? nextOccurrence(month, day, today) === dueOn
          : date.year === year),
    ),
  );
}

/** The key a text's set is kept under (vehicle_renewals.set_key). */
export function renewalSetKey(
  eventId: string,
  carId: string,
  kind: RenewalKind,
  dueOn: string,
): string {
  return idempotencyKey("renewal.set", eventId, carId, kind, dueOn);
}

type SetRenewalArgs = {
  car_id: string;
  kind: RenewalKind;
  date?: string | undefined;
};

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function ownerAlertTools(_kit: ToolKit): ToolDef<any>[] {
  const setRenewalTool: ToolDef<SetRenewalArgs> = {
    name: "set_renewal",
    description:
      "Set or clear the date one of the owner's vehicles is due for registration renewal or insurance renewal, so that Ambaron reminds them before it. Pass the date exactly as the owner gave it in their own messages, as YYYY-MM-DD; when they gave no year, the next time that day comes. Pass a null date to clear it. Use it only when the owner gives or asks to remove such a date; call list_cars first when you do not have the vehicle's car_id. Never say what the renewal costs or what is owed.",
    args: z.strictObject({
      car_id: z.uuid().describe("The vehicle, from list_cars."),
      kind: z
        .enum(["registration", "insurance"])
        .describe("Which renewal: the registration or the insurance."),
      date: z
        .string()
        .max(10)
        .optional()
        .describe(
          "The day it is due, YYYY-MM-DD, from the owner's own words. Null to clear the date.",
        ),
    }),
    trust: ["customer"],
    label: "cars",
    async run(ctx, args) {
      const date =
        typeof args.date === "string" && args.date.trim() !== "" ? args.date.trim() : undefined;
      if (date === undefined) {
        const cleared = await clearRenewal(ctx.scope, { carId: args.car_id, kind: args.kind });
        if ("refused" in cleared) {
          return cleared.refused === "closing" ? CLOSING : NOT_ONE_OF_THEIRS;
        }
        return {
          ok: true,
          status: cleared.cleared.had ? "cleared" : "was_not_set",
          kind: args.kind,
          note: cleared.cleared.had
            ? "Tell the owner the date is removed and no reminder will come for it."
            : "No date of that kind was set for this vehicle. Nothing changed.",
        };
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return NEEDS_DATE;
      }
      const now = ctx.clock.now();
      const today = await ctx.scope.run((tx) => customerToday(tx, ctx.scope.customerId, now));
      if (!dateInOwnersWords(ctx.buyerWords, date, today)) {
        return NOT_THE_OWNERS_WORDS;
      }
      const outcome = await setRenewal(
        ctx.scope,
        {
          carId: args.car_id,
          kind: args.kind,
          dueOn: date,
          setKey: renewalSetKey(ctx.eventId, args.car_id, args.kind, date),
        },
        now,
      );
      if ("set" in outcome) {
        return {
          ok: true,
          status: "set",
          kind: outcome.set.kind,
          due_on: outcome.set.dueOn,
          note: "Tell the owner the date is saved and Ambaron will remind them before it. Say nothing of what the renewal costs.",
        };
      }
      switch (outcome.refused) {
        case "closing":
          return CLOSING;
        case "not_found":
          return NOT_ONE_OF_THEIRS;
        default:
          return DATE_REFUSED[outcome.refused];
      }
    },
  };
  return [setRenewalTool];
}
