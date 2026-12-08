// The Vehicles view of the account (docs/vehicles.md, "The page"; "Cars" in code): the cars a household keeps, each with
// Remove, and the two ways to add one: by its VIN (looked up, shown, then confirmed) and by its year,
// make and model (the year and make, then the model). Every word is fixed here, and every value
// written into a page that is not (a car's facts, the form token, what the visitor typed) goes
// through escapeHtml.
//
// Private pages (src/site/policy.ts): no script, no inline style, nothing from another site. The
// view stands in the account's frame (src/account/account-frame.ts), as Plan, Account and Privacy
// do, and is built from their parts: the card with rows of a name, a line under it and a button at
// the right is the Account view's "ways in" (Clerk's rows, as account.css says); the page that
// shows what a VIN looked up to is a page under a view, with Back over its heading, as the card page
// is (Stripe's "Add payment method"). A field with a select is the Buying Pass waitlist's
// (site/css/ask.css). The order of the view (the list first, then the two ways to add) is ours.
//
// It shows the cars the household keeps and nothing else: never a search, a listing or a car shown
// for one, which belong to the page where the agent is used on the web.

import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { type Car, carName, makeLabel } from "../vehicles/cars.js";
import type { DecodedCar } from "../vehicles/types.js";
import { accountFrame, backTo, identityOf, viewPath } from "./account-frame.js";

/** The view, and where every form of it sends the buyer back. */
export const CARS_PATH = viewPath("cars");
/** Looks a typed VIN up and shows what it stands for. */
export const CARS_VIN_PATH = "/account/vehicles/vin";
/** Keeps the car a VIN stood for, once the buyer has seen it. */
export const CARS_VIN_CONFIRM_PATH = "/account/vehicles/vin/confirm";
/** The model step of a car with no VIN (GET), and the form that keeps it (POST). */
export const CARS_ADD_PATH = "/account/vehicles/add";
/** Removes one car. */
export const CARS_REMOVE_PATH = "/account/vehicles/remove";

/** The anchors the forms land on, so that a refusal's line is on the screen and not below it. */
const VIN_ANCHOR = "add-vin";
const TYPED_ANCHOR = "add-typed";

export const CARS_LEAD =
  "The vehicles you own, so Ambaron can tell you about recalls, renewals, and what each one's worth.";
export const CARS_NONE = "No vehicles yet. Add one by its VIN, or by its year, make, and model.";
export const CARS_VIN_HINT =
  "It's 17 characters, on the driver's side of the dashboard, the driver's door frame, or your registration or insurance card.";
export const CARS_TYPED_HINT = "Don't have the VIN handy?";
export const CARS_TYPED_VIN_LINE =
  "Vehicles added this way don't have a VIN, so Ambaron can't look them up.";
export const CARS_FOUND_LEAD = "This is the car that VIN belongs to. Add it if it's yours.";
export const CARS_MODEL_NOT_LISTED = "My model is not listed";

/** The line under a car's name. */
export function carLine(car: Car): string {
  if (car.vin === null) {
    return "Added by year, make, and model";
  }
  return `VIN ${car.vin}`;
}

/**
 * How many cars the customer has added, of the most they may add. A person reads vehicles as
 * "added" or "saved", never "kept" (Cameron, 2026-12-07); "covers" is only for a paid plan's work.
 */
export function countLine(added: number, max: number): string {
  return `${added} of ${max} ${max === 1 ? "vehicle" : "vehicles"} added.`;
}

/** Said at the limit, in place of the two ways to add. */
export function atLimitLine(max: number, sales: boolean): string {
  const held = `You can add up to ${max} ${max === 1 ? "vehicle" : "vehicles"}.`;
  return sales
    ? `${held} Remove one to add another, or see the plans that let you add more.`
    : `${held} Remove one to add another.`;
}

/** Why an add was refused, as the buyer reads it. */
export type CarProblem =
  | "vin_length"
  | "vin_letters_ioq"
  | "vin_characters"
  | "vin_check_digit"
  | "not_decoded"
  | "decoder_unavailable"
  | "already_kept"
  | "year"
  | "make"
  | "model";

export function problemLine(problem: CarProblem, latestYear: number): string {
  switch (problem) {
    case "vin_length":
      return "A VIN has 17 characters. Check it and try again.";
    case "vin_letters_ioq":
      return "A VIN never has the letters I, O, or Q. Check for a 1 or a 0 instead.";
    case "vin_characters":
      return "A VIN has only letters and numbers. Check it and try again.";
    case "vin_check_digit":
      return "That VIN doesn't add up. Check each character and try again.";
    case "not_decoded":
      return "That VIN doesn't match a car. Check it, or add the car by its year, make, and model.";
    case "decoder_unavailable":
      return "VINs can't be looked up right now. Try again later, or add the car by its year, make, and model.";
    case "already_kept":
      return "That car is already on your list.";
    case "year":
      return `Enter the model year as four digits, from 1900 to ${latestYear}.`;
    case "make":
      return "Enter the make, up to 60 characters.";
    case "model":
      return "Enter the model, up to 60 characters.";
  }
}

/** Who is signed in, for the panel's foot. */
export interface CarsWho {
  email: string | undefined;
  maskedPhone: string | undefined;
}

export interface CarsPageInput {
  who: CarsWho;
  formToken: string;
  cars: readonly Car[];
  max: number;
  /** Whether a plan that holds more is on sale: only then does the limit's line name one. */
  sales: boolean;
  /** The makes the decoder lists, offered as the make field's suggestions; undefined when unread. */
  makes?: readonly string[] | undefined;
  /** A refused add: which way it came by, its line, and what was typed, to fill the field again. */
  problem?:
    | { way: "vin"; problem: CarProblem; vin: string }
    | { way: "typed"; problem: CarProblem; year: string; make: string }
    | undefined;
  latestYear: number;
  // Step 4: owner alerts.
  /**
   * The alerts' sections, made by vehicleAlertSections (src/owner-alerts/pages.ts), shown under
   * the list and before the ways to add; undefined when the app gives no alerts.
   */
  alerts?: string | undefined;
  // End of step 4: owner alerts.
  // Step 4: owner agent.
  /**
   * The covered vehicles' section and the year's savings, made by src/owner-agent/pages.ts, shown
   * under the list and before the alerts; undefined when the app gives none.
   */
  coverage?: string | undefined;
  // End of step 4: owner agent.
}

function page(title: string, who: CarsWho, current: boolean, main: string): string {
  return sitePage({
    title: `${title} | Ambaron`,
    kind: "private",
    current: "account",
    signedIn: true,
    styles: ["css/account.css"],
    body: accountFrame({
      titleId: "account-title",
      head: identityOf(who),
      current: current ? "cars" : undefined,
      main,
    }),
  });
}

function problemOf(id: string, text: string): string {
  return `<p class="kt-account__error" id="${id}" role="alert">${escapeHtml(text)}</p>\n`;
}

function carRow(car: Car, token: string): string {
  return `<div class="kt-account__way kt-account__way--plain">
<div class="kt-account__text">
<p class="kt-account__name">${escapeHtml(carName(car))}</p>
<p class="kt-account__desc${car.vin === null ? "" : " kt-account__mono"}">${escapeHtml(carLine(car))}</p>
</div>
<form class="kt-account__actform" method="post" action="${CARS_REMOVE_PATH}">
<input type="hidden" name="form" value="${token}">
<input type="hidden" name="car" value="${escapeHtml(car.id)}">
<button class="btn btn--line btn--sm" type="submit">Remove<span class="sr"> ${escapeHtml(carName(car))}</span></button>
</form>
</div>`;
}

/** The Vehicles view, at /account/vehicles. */
export function carsPage(input: CarsPageInput): string {
  const token = escapeHtml(input.formToken);
  const full = input.cars.length >= input.max;
  const rows =
    input.cars.length === 0
      ? `<p class="kt-account__stays">${CARS_NONE}</p>`
      : input.cars.map((car) => carRow(car, token)).join("\n");
  const kept = `<section class="kt-account__sec" aria-labelledby="cars-kept">
<h2 class="kt-account__h" id="cars-kept">Your vehicles</h2>
<div class="kt-account__card">
${rows}
<p class="kt-account__note">${escapeHtml(
    full ? atLimitLine(input.max, input.sales) : countLine(input.cars.length, input.max),
  )}${full && input.sales ? ' <a class="kt-link" href="/pricing">See plans</a>' : ""}</p>
</div>
</section>`;
  const ways = full ? "" : `\n${vinWay(input, token)}\n${typedWay(input)}`;
  return page(
    "Your vehicles",
    input.who,
    true,
    `<h1 class="kt-account__title" id="account-title">Vehicles</h1>
<p class="kt-account__lead">${CARS_LEAD}</p>
<div class="kt-account__view">
${kept}${input.coverage ?? ""}${input.alerts ?? ""}${ways}
</div>`,
  );
}

function vinWay(input: CarsPageInput, token: string): string {
  const refused = input.problem?.way === "vin" ? input.problem : undefined;
  const typed = refused ? ` value="${escapeHtml(refused.vin)}"` : "";
  const described = refused
    ? ' aria-invalid="true" aria-describedby="vin-hint vin-problem"'
    : ' aria-describedby="vin-hint"';
  return `<section class="kt-account__sec" id="${VIN_ANCHOR}" aria-labelledby="cars-vin">
<h2 class="kt-account__h" id="cars-vin">Add by VIN</h2>
<div class="kt-account__card">
<form class="kt-account__carform" method="post" action="${CARS_VIN_PATH}#${VIN_ANCHOR}">
<input type="hidden" name="form" value="${token}">
<div class="kt-field${refused ? " kt-account__field--wrong" : ""}">
<label for="car-vin">VIN</label>
<input type="text" id="car-vin" name="vin" maxlength="40" autocomplete="off" autocapitalize="characters" spellcheck="false" required${typed}${described}>
</div>
<p class="kt-account__desc" id="vin-hint">${escapeHtml(CARS_VIN_HINT)}</p>
${refused ? problemOf("vin-problem", problemLine(refused.problem, input.latestYear)) : ""}<button class="btn btn--lg" type="submit">Look up</button>
</form>
</div>
</section>`;
}

function typedWay(input: CarsPageInput): string {
  const refused = input.problem?.way === "typed" ? input.problem : undefined;
  const yearValue = refused ? ` value="${escapeHtml(refused.year)}"` : "";
  const makeValue = refused ? ` value="${escapeHtml(refused.make)}"` : "";
  const wrong = (field: "year" | "make") => refused?.problem === field;
  const list =
    input.makes && input.makes.length > 0
      ? `<datalist id="car-makes">
${input.makes.map((make) => `<option value="${escapeHtml(make)}"></option>`).join("\n")}
</datalist>\n`
      : "";
  return `<section class="kt-account__sec" id="${TYPED_ANCHOR}" aria-labelledby="cars-typed">
<h2 class="kt-account__h" id="cars-typed">Add by year, make, and model</h2>
<div class="kt-account__card">
<form class="kt-account__carform" method="get" action="${CARS_ADD_PATH}">
<p class="kt-account__desc">${escapeHtml(CARS_TYPED_HINT)}</p>
<div class="kt-account__pair">
<div class="kt-field${wrong("year") ? " kt-account__field--wrong" : ""}">
<label for="car-year">Year</label>
<input type="text" id="car-year" name="year" inputmode="numeric" maxlength="4" autocomplete="off" required${yearValue}${wrong("year") ? ' aria-invalid="true" aria-describedby="typed-problem"' : ""}>
</div>
<div class="kt-field${wrong("make") ? " kt-account__field--wrong" : ""}">
<label for="car-make">Make</label>
<input type="text" id="car-make" name="make" maxlength="60" autocomplete="off" required${list === "" ? "" : ' list="car-makes"'}${makeValue}${wrong("make") ? ' aria-invalid="true" aria-describedby="typed-problem"' : ""}>
</div>
</div>
${list}${refused ? problemOf("typed-problem", problemLine(refused.problem, input.latestYear)) : ""}<button class="btn btn--lg" type="submit">Continue</button>
</form>
</div>
</section>`;
}

export interface CarFoundInput {
  who: CarsWho;
  formToken: string;
  car: DecodedCar;
}

/** What a VIN looked up to, under the Cars view, with the one button that keeps it. */
export function carFoundPage(input: CarFoundInput): string {
  const car = input.car;
  const facts: [string, string, boolean][] = [
    ["Car", carName(car), false],
    ...(car.bodyClass ? [["Body", car.bodyClass, false] as [string, string, boolean]] : []),
    ...(car.fuel ? [["Fuel", car.fuel, false] as [string, string, boolean]] : []),
    ["VIN", car.vin, true],
  ];
  return page(
    "Is this your car?",
    input.who,
    false,
    `<div class="kt-account__sub">
${backTo("cars")}
<h1 class="kt-account__title" id="account-title">Is this your car?</h1>
<p class="kt-account__lead">${escapeHtml(CARS_FOUND_LEAD)}</p>
<section class="kt-account__sec kt-account__sec--tight" aria-label="What the VIN stands for">
<div class="kt-account__card">
${facts
  .map(
    ([name, value, mono]) => `<div class="kt-account__row">
<p class="kt-account__name">${name}</p>
<p class="kt-account__value${mono ? " kt-account__value--mono" : ""}">${escapeHtml(value)}</p>
</div>`,
  )
  .join("\n")}
</div>
</section>
<form class="kt-account__carform kt-account__carform--bare" method="post" action="${CARS_VIN_CONFIRM_PATH}">
<input type="hidden" name="form" value="${escapeHtml(input.formToken)}">
<input type="hidden" name="vin" value="${escapeHtml(car.vin)}">
<button class="btn btn--lg" type="submit">Add this car</button>
<a class="kt-account__keep" href="${CARS_PATH}">Not my car</a>
</form>
</div>`,
  );
}

export interface CarModelInput {
  who: CarsWho;
  formToken: string;
  year: number;
  make: string;
  /** The models the decoder lists for the make and year, offered as a select; undefined to type. */
  models?: readonly string[] | undefined;
  /** A refused model, typed or chosen, to fill the field again. */
  problem?: { model: string } | undefined;
}

/** The model step of a car with no VIN, under the Cars view. */
export function carModelPage(input: CarModelInput): string {
  const make = makeLabel(input.make);
  const listed = input.models !== undefined && input.models.length > 0;
  const refused = input.problem;
  const invalid = refused ? ' aria-invalid="true" aria-describedby="model-problem"' : "";
  const field = listed
    ? `<div class="kt-field${refused ? " kt-account__field--wrong" : ""}">
<label for="car-model">Model</label>
<select id="car-model" name="model" required${invalid}>
${(input.models ?? [])
  .map(
    (model) =>
      `<option value="${escapeHtml(model)}"${refused?.model === model ? " selected" : ""}>${escapeHtml(model)}</option>`,
  )
  .join("\n")}
</select>
</div>
<a class="kt-account__keep kt-account__keep--start" href="${CARS_ADD_PATH}?${new URLSearchParams({
        year: String(input.year),
        make: input.make,
        typed: "1",
      })
        .toString()
        .replace(/&/g, "&amp;")}">${CARS_MODEL_NOT_LISTED}</a>`
    : `<div class="kt-field${refused ? " kt-account__field--wrong" : ""}">
<label for="car-model">Model</label>
<input type="text" id="car-model" name="model" maxlength="60" autocomplete="off" required${refused ? ` value="${escapeHtml(refused.model)}"` : ""}${invalid}>
</div>`;
  return page(
    "Add a car",
    input.who,
    false,
    `<div class="kt-account__sub">
${backTo("cars")}
<h1 class="kt-account__title" id="account-title">${escapeHtml(`${input.year} ${make}`)}</h1>
<p class="kt-account__lead">Which model is it? ${escapeHtml(CARS_TYPED_VIN_LINE)}</p>
<div class="kt-account__card kt-account__sec--tight">
<form class="kt-account__carform" method="post" action="${CARS_ADD_PATH}">
<input type="hidden" name="form" value="${escapeHtml(input.formToken)}">
<input type="hidden" name="year" value="${input.year}">
<input type="hidden" name="make" value="${escapeHtml(input.make)}">
${field}
${refused ? problemOf("model-problem", problemLine("model", input.year)) : ""}<button class="btn btn--lg" type="submit">Add this car</button>
</form>
</div>
</div>`,
  );
}
