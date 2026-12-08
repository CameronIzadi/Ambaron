// The household's cars by text (docs/vehicles.md, "The tools"): add_car, remove_car and list_cars,
// for a run the buyer's own message started (trust "customer"). A tool added here is registered by
// this list alone (ALL_TOOLS in src/agent/tools.ts), and follows AGENTS.md, "New tool": this folder
// imports only types from src/agent/tools.ts.
//
// The model proposes and code decides (AGENTS.md, rule 1, and the cars' own rule). The model names
// a VIN, or a year, make and model, and code takes it only when the buyer's own recent messages hold
// it: a car's facts come from the decoder or from the buyer's words, never from the model's. Code
// then checks the VIN, decodes it, checks the limit and writes, through the service
// (src/vehicles/cars.ts), in the run's own scope. No tool takes a customer id, and a car is removed
// by an id list_cars gave, which row security holds to the buyer's own.
//
// None of them texts anyone: the model tells the buyer what happened in its reply. None is marked
// `acts`: they reach no one but the buyer's own rows, and spend nothing but a free lookup.

import { z } from "zod";
import type { ToolDef, ToolKit, ToolOutput } from "../agent/tools.js";
import { idempotencyKey } from "../core/ids.js";
import { type AddOutcome, type Car, carName } from "./cars.js";
import { FIELD_MAX } from "./desk.js";

const NOT_CONNECTED: ToolOutput = {
  ok: false,
  error:
    "the buyer's cars cannot be reached from here. Nothing was changed. Tell the buyer they can add and remove vehicles on the Vehicles page of their account.",
};

const NOT_THE_BUYERS_WORDS: ToolOutput = {
  ok: false,
  status: "not_in_buyers_words",
  error:
    "the buyer's own messages do not hold that VIN, or that year, make and model. Nothing was added. Ask the buyer for it, and pass it as they wrote it; never fill in a VIN, a year, a make or a model yourself.",
};

const NOT_IN_ONE_MESSAGE: ToolOutput = {
  ok: false,
  status: "not_in_one_message",
  error:
    "no one message of the buyer's holds that year, make and model together, as whole words. Nothing was added. Ask the buyer to say the car's year, make and model in one message, and pass them as they wrote them.",
};

const ONE_WAY: ToolOutput = {
  ok: false,
  error:
    "give either the VIN alone, or the year, the make and the model together, as the buyer wrote them. Nothing was added.",
};

const NOT_ONE_OF_THEIRS: ToolOutput = {
  ok: false,
  error:
    "that is not one of the buyer's cars, or it was removed already. Use a car_id from list_cars.",
};

const CLOSING: ToolOutput = {
  ok: false,
  error: "the buyer's account is being deleted, so nothing was changed. Do not offer it again.",
};

/** A car as the model is shown it: its id for remove_car, its name, and its VIN when it has one. */
function shown(car: Car): Record<string, unknown> {
  return { car_id: car.id, name: carName(car), vin: car.vin };
}

/** Lower case, letters and digits only: "CR-V" and "cr v" both read "crv". */
function squeezed(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Whether a value the model passed is in the buyer's own words, ignoring case, spaces and marks. */
export function inBuyersWords(words: readonly string[], value: string): boolean {
  const wanted = squeezed(value);
  return wanted !== "" && words.some((said) => squeezed(said).includes(wanted));
}

/**
 * Whether a model year is in the buyer's own words: its four digits, or its last two after an
 * apostrophe ("'19").
 */
export function yearInBuyersWords(words: readonly string[], year: number): boolean {
  return words.some((said) => yearInMessage(said, year));
}

function yearInMessage(said: string, year: number): boolean {
  const four = String(year);
  const two = four.slice(2);
  return (
    new RegExp(`(^|\\D)${four}(\\D|$)`).test(said) || new RegExp(`['‘’]${two}(\\D|$)`).test(said)
  );
}

/**
 * Whether a name stands in one message as whole words: its letters and digits, without regard to
 * case, spaces or marks, are those of a run of the message's own words. So "CR-V" stands in "my
 * cr v" and "RAV4" in "rav 4", and "Civ" does not stand in "Civic" nor "Toyota" in "Toyotas".
 */
export function nameInMessage(said: string, value: string): boolean {
  const wanted = squeezed(value);
  if (wanted === "") {
    return false;
  }
  const words = said.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (let start = 0; start < words.length; start += 1) {
    let joined = "";
    for (let at = start; at < words.length && joined.length < wanted.length; at += 1) {
      joined += words[at];
      if (joined === wanted) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether one of the buyer's recent messages holds the whole car: the year, the make and the model
 * together, each as whole words. Facts from different messages are never put together ("I sold my
 * 2019 Toyota" and "my 2024 Honda Civic" do not make a 2019 Honda Civic).
 */
export function carInOneMessage(
  words: readonly string[],
  car: { year: number; make: string; model: string },
): boolean {
  return words.some(
    (said) =>
      yearInMessage(said, car.year) &&
      nameInMessage(said, car.make) &&
      nameInMessage(said, car.model),
  );
}

/**
 * The key a text's add is kept under (household_cars.added_key): the event and the car as the
 * model named it, squeezed, so that a second try of the same event finds the car it added, and
 * two cars named in one text are two keys.
 */
export function carAddedKey(
  eventId: string,
  car: { vin: string } | { year: number; make: string; model: string },
): string {
  return "vin" in car
    ? idempotencyKey("car.added", eventId, "vin", squeezed(car.vin))
    : idempotencyKey(
        "car.added",
        eventId,
        "typed",
        String(car.year),
        squeezed(car.make),
        squeezed(car.model),
      );
}

/** What the model is told of a refused add. Every one says that nothing was added. */
function refusedAdd(outcome: Exclude<AddOutcome, { added: Car }>): ToolOutput {
  switch (outcome.refused) {
    case "at_limit":
      return {
        ok: false,
        status: "at_limit",
        limit: outcome.max,
        error: `the buyer's plan holds ${outcome.max} vehicles and they've added that many. Nothing was added. Tell them to remove one first, by text or on the Vehicles page of their account.`,
      };
    case "vin_invalid":
      return {
        ok: false,
        status: "vin_invalid",
        problem: outcome.problem,
        error:
          "that VIN fails code's own check, so it was not looked up and nothing was added. Ask the buyer to check it: a VIN has 17 letters and numbers, never I, O or Q.",
      };
    case "not_decoded":
      return {
        ok: false,
        status: "not_decoded",
        error:
          "the VIN could not be matched to a car, so nothing was added. Ask the buyer to check it, or for the car's year, make and model.",
      };
    case "decoder_unavailable":
      return {
        ok: false,
        status: "lookup_unavailable",
        error:
          "VINs cannot be looked up right now, so nothing was added. Offer to add the car by its year, make and model instead.",
      };
    case "already_kept":
      return {
        ok: true,
        status: "already_kept",
        note: "That car is already on the buyer's list. Nothing was added.",
      };
    case "typed_invalid":
      return {
        ok: false,
        status: "typed_invalid",
        field: outcome.field,
        error: `that ${outcome.field} cannot be kept (a year from 1900 to next year; a make or model of up to ${FIELD_MAX.make} characters). Nothing was added.`,
      };
    case "closing":
      return CLOSING;
  }
}

type AddArgs = {
  vin?: string | undefined;
  year?: number | undefined;
  make?: string | undefined;
  model?: string | undefined;
};

// biome-ignore lint/suspicious/noExplicitAny: the registry holds tools with different argument types.
export function carTools(_kit: ToolKit): ToolDef<any>[] {
  const addCar: ToolDef<AddArgs> = {
    name: "add_car",
    description:
      "Add a vehicle the buyer owns to their saved vehicles, by its VIN or by its year, make and model, exactly as the buyer wrote them in their own messages. Code checks the VIN and looks it up, or takes the year, make and model as given, checks the buyer's car limit and keeps it. Use it only when the buyer asks to add a car they own; not for a car they want to buy. Tell the buyer the name code answers with, and nothing about the car it does not give.",
    args: z.strictObject({
      vin: z
        .string()
        .max(40)
        .optional()
        .describe(
          "The 17-character VIN as the buyer wrote it. Null when adding by year, make and model.",
        ),
      year: z
        .number()
        .int()
        .optional()
        .describe("The model year as the buyer wrote it, four digits. Null when adding by VIN."),
      make: z
        .string()
        .max(FIELD_MAX.make)
        .optional()
        .describe("The make as the buyer wrote it. Null when adding by VIN."),
      model: z
        .string()
        .max(FIELD_MAX.model)
        .optional()
        .describe("The model as the buyer wrote it. Null when adding by VIN."),
    }),
    trust: ["customer"],
    label: "cars",
    async run(ctx, args) {
      const cars = ctx.cars;
      if (!cars) {
        return NOT_CONNECTED;
      }
      // An empty word or a null is no value: a model in strict mode must fill every argument.
      const given = (value: string | undefined | null) =>
        typeof value === "string" && value.trim() !== "" ? value : undefined;
      const vin = given(args.vin);
      const make = given(args.make);
      const model = given(args.model);
      const year = typeof args.year === "number" ? args.year : undefined;
      if (vin !== undefined) {
        if (year !== undefined || make !== undefined || model !== undefined) {
          return ONE_WAY;
        }
        if (!inBuyersWords(ctx.buyerWords, vin)) {
          return NOT_THE_BUYERS_WORDS;
        }
        return answered(await cars.addByVin(ctx.scope, vin, carAddedKey(ctx.eventId, { vin })));
      }
      if (year === undefined || make === undefined || model === undefined) {
        return ONE_WAY;
      }
      if (!carInOneMessage(ctx.buyerWords, { year, make, model })) {
        return yearInBuyersWords(ctx.buyerWords, year) &&
          ctx.buyerWords.some((said) => nameInMessage(said, make)) &&
          ctx.buyerWords.some((said) => nameInMessage(said, model))
          ? NOT_IN_ONE_MESSAGE
          : NOT_THE_BUYERS_WORDS;
      }
      // Keyed to this text, so a second try of the event adds nothing (household_cars.added_key).
      return answered(
        await cars.addTyped(
          ctx.scope,
          { year: String(year), make, model },
          carAddedKey(ctx.eventId, { year, make, model }),
        ),
      );
    },
  };

  const removeCar: ToolDef<{ car_id: string }> = {
    name: "remove_car",
    description:
      "Remove one vehicle from the buyer's saved vehicles, by the car_id list_cars gave. Use it only when the buyer asks to remove a car they own, or says they sold it or no longer have it. Call list_cars first when you do not have its car_id.",
    args: z.strictObject({
      car_id: z.uuid().describe("The car, from list_cars."),
    }),
    trust: ["customer"],
    label: "cars",
    async run(ctx, args) {
      const cars = ctx.cars;
      if (!cars) {
        return NOT_CONNECTED;
      }
      const removed = await cars.remove(ctx.scope, args.car_id);
      if ("removed" in removed) {
        return {
          ok: true,
          status: "removed",
          name: carName(removed.removed),
          note: "Tell them this vehicle is no longer saved to their vehicles.",
        };
      }
      return removed.refused === "closing" ? CLOSING : NOT_ONE_OF_THEIRS;
    },
  };

  const listCars: ToolDef<Record<string, never>> = {
    name: "list_cars",
    description:
      "The buyer's saved vehicles, the ones they own, each with its car_id, its name and its VIN when it was added by one, and how many their plan holds. Takes no argument. Not the cars shown for a search: those are in cars_shown_recently.",
    args: z.strictObject({}),
    trust: ["customer"],
    label: "cars",
    async run(ctx) {
      const cars = ctx.cars;
      if (!cars) {
        return NOT_CONNECTED;
      }
      const [kept, max] = await Promise.all([cars.list(ctx.scope), cars.maxFor(ctx.scope)]);
      return { ok: true, cars: kept.map(shown), limit: max };
    },
  };

  return [addCar, removeCar, listCars];
}

function answered(outcome: AddOutcome): ToolOutput {
  if ("added" in outcome) {
    return {
      ok: true,
      status: "added",
      car: shown(outcome.added),
      note: "Tell them this vehicle is saved to their vehicles, by this name.",
    };
  }
  return refusedAdd(outcome);
}
