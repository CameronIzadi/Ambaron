// The Cars view's routes (docs/vehicles.md, "The page"), registered by registerAccount under its
// sessions: every route reads the buyer's session first, and every form carries the session's form
// token back. The customer is the session's and nobody else's; nothing in a request names one.
// What a car is, whether it may be kept and what is written are the service's (src/vehicles/cars.ts):
// these routes only read the form, call it, and answer with its outcome.

import type { Context, Hono } from "hono";
import {
  CARS_ADD_PATH,
  CARS_PATH,
  CARS_REMOVE_PATH,
  CARS_VIN_CONFIRM_PATH,
  CARS_VIN_PATH,
  type CarProblem,
  type CarsPageInput,
  carFoundPage,
  carModelPage,
  carsPage,
} from "../account/cars-pages.js";
import { refusedPage } from "../account/pages.js";
import type { Account, Session } from "../account/service.js";
// Step 4: owner agent: the vehicles a plan covers, and the year's savings.
import { type CoverageNote, coverageSection, savingsSection } from "../owner-agent/pages.js";
import type { AccountCoverage } from "../owner-agent/web.js";
// End of step 4: owner agent.
// Step 4: owner alerts: the alerts' sections and forms on the Vehicles view.
import { vehicleAlertSections } from "../owner-alerts/pages.js";
import type { AccountVehicleAlerts } from "../owner-alerts/web.js";
// End of step 4: owner alerts.
import type { AddOutcome, CustomerCars, LookUpOutcome } from "../vehicles/cars.js";
import { readTypedName } from "../vehicles/cars.js";
import { FIELD_MAX, YEAR_MIN } from "../vehicles/desk.js";
// Step 4: owner alerts.
import { registerVehicleAlertForms } from "./vehicle-alerts.js";
// End of step 4: owner alerts.
// Step 4: owner agent.
import { registerCoverageForm } from "./vehicle-coverage.js";
// End of step 4: owner agent.

/** What the Cars view needs: the household's cars by customer, and whether a bigger plan is sold. */
export interface AccountCars {
  customers: CustomerCars;
  /**
   * Whether the owner plan is on sale (OWNER_SALES, with payments). The limit's line points to
   * the plans only then, and only when a plan holds more than the buyer's limit.
   */
  ownerSales: () => boolean;
  /**
   * The most cars any owner plan holds (CARS_MAX_OWNER_SMALL and CARS_MAX_OWNER_HOUSEHOLD).
   * Unset means the line does not weigh it.
   */
  mostCarsOnAPlan?: number;
  // Step 4: owner alerts.
  /**
   * The vehicle alerts (docs/owner-alerts.md, "The Vehicles view"): each vehicle's recalls,
   * renewal dates and typical price, and the ZIP code. The app always gives it; a test of other
   * pages may leave it out, and then the view shows none of it and its forms are not served.
   */
  alerts?: AccountVehicleAlerts | undefined;
  // End of step 4: owner alerts.
  // Step 4: owner agent.
  /**
   * The vehicles the plan covers and the year's savings (docs/owner-agent.md, "The Vehicles
   * view"). The app always gives it; a test of other pages may leave it out, and then the view
   * shows neither and the form is not served.
   */
  coverage?: AccountCoverage | undefined;
  // End of step 4: owner agent.
}

interface CarsWeb {
  account: Account;
  cars: AccountCars;
  buyerOr: (c: Context) => Promise<Session | Response>;
}

type Refused = Exclude<AddOutcome | LookUpOutcome, { added: unknown } | { found: unknown }>;

/** The posted form, read to its end. A body that cannot be read is an empty form. */
function postedForm(c: Context): Promise<Record<string, unknown>> {
  return c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
}

function fieldOf(form: Record<string, unknown>, name: string): string | undefined {
  const value = form[name];
  return typeof value === "string" ? value : undefined;
}

/** A model year from a query or a form: four digits, from YEAR_MIN to the latest. */
function yearOf(value: string | undefined, latest: number): number | undefined {
  const trimmed = (value ?? "").trim();
  if (!/^\d{4}$/.test(trimmed)) {
    return undefined;
  }
  const year = Number(trimmed);
  return year >= YEAR_MIN && year <= latest ? year : undefined;
}

/** What is typed into a field, kept to fill it again: cut to the field's own length. */
function refill(value: string | undefined, max: number): string {
  return (value ?? "").slice(0, max);
}

/** The line a VIN's refusal shows, or undefined for a refusal the view shows another way. */
function vinProblem(refused: Refused): CarProblem | undefined {
  switch (refused.refused) {
    case "vin_invalid":
      return `vin_${refused.problem}`;
    case "not_decoded":
    case "decoder_unavailable":
    case "already_kept":
      return refused.refused;
    default:
      return undefined;
  }
}

/** The status a refused add answers with. */
function statusOf(refused: Refused): 400 | 409 | 503 {
  switch (refused.refused) {
    case "decoder_unavailable":
      return 503;
    case "already_kept":
    case "at_limit":
      return 409;
    default:
      return 400;
  }
}

export function registerCars(app: Hono, web: CarsWeb): void {
  const customers = web.cars.customers;

  /** The view, for the session's customer, with a refused add's line when there is one. */
  const view = async (
    c: Context,
    session: Session,
    problem: CarsPageInput["problem"],
    status: 200 | 400 | 409 | 503 = 200,
    // Step 4: owner alerts: a refused ZIP code, to fill its field again.
    zipProblem?: { zip: string },
    // Step 4: owner agent: the covered vehicles form's answer.
    coverageNote?: CoverageNote,
  ): Promise<Response> => {
    const who = await web.account.settings(session.customerId);
    if (!who) {
      return c.redirect("/signin", 303);
    }
    const [cars, max] = await Promise.all([
      customers.list(session.customerId),
      customers.maxFor(session.customerId),
    ]);
    const makes = cars.length < max ? await customers.makes() : undefined;
    // Step 4: owner alerts.
    const alerts = web.cars.alerts
      ? vehicleAlertSections({
          cars,
          alerts: await web.cars.alerts.read(session.customerId),
          formToken: session.formToken,
          zipProblem,
        })
      : undefined;
    // End of step 4: owner alerts.
    // Step 4: owner agent.
    const coverageView = web.cars.coverage
      ? await web.cars.coverage.read(session.customerId)
      : undefined;
    const coverage = coverageView
      ? coverageSection({
          cars,
          view: coverageView,
          formToken: session.formToken,
          sales: web.cars.ownerSales(),
          note: coverageNote,
        }) + savingsSection(coverageView)
      : undefined;
    // End of step 4: owner agent.
    return c.html(
      carsPage({
        who: { email: who.email, maskedPhone: who.maskedPhone },
        formToken: session.formToken,
        cars,
        max,
        sales:
          web.cars.ownerSales() &&
          (web.cars.mostCarsOnAPlan === undefined || max < web.cars.mostCarsOnAPlan),
        makes,
        problem,
        latestYear: customers.latestYear(),
        // Step 4: owner alerts.
        alerts,
        // End of step 4: owner alerts.
        // Step 4: owner agent.
        coverage,
        // End of step 4: owner agent.
      }),
      zipProblem ? 400 : status,
    );
  };

  // Step 4: owner alerts: the forms of the alerts' sections (src/http/vehicle-alerts.ts).
  if (web.cars.alerts) {
    registerVehicleAlertForms(app, {
      account: web.account,
      cars: customers,
      alerts: web.cars.alerts,
      buyerOr: web.buyerOr,
      view: (c, session, zipProblem) => view(c, session, undefined, 200, zipProblem),
    });
  }
  // End of step 4: owner alerts.

  // Step 4: owner agent: the form that chooses the covered vehicles (src/http/vehicle-coverage.ts).
  if (web.cars.coverage) {
    registerCoverageForm(app, {
      account: web.account,
      coverage: web.cars.coverage,
      buyerOr: web.buyerOr,
      view: (c, session, note, status) => view(c, session, undefined, status, undefined, note),
    });
  }
  // End of step 4: owner agent.

  /** The model step, for the session's customer. */
  const modelStep = async (
    c: Context,
    session: Session,
    step: { year: number; make: string; typed: boolean; refusedModel?: string },
  ): Promise<Response> => {
    const who = await web.account.settings(session.customerId);
    if (!who) {
      return c.redirect("/signin", 303);
    }
    const make = await customers.spelledMake(step.make);
    const models = step.typed ? undefined : await customers.models(make, step.year);
    return c.html(
      carModelPage({
        who: { email: who.email, maskedPhone: who.maskedPhone },
        formToken: session.formToken,
        year: step.year,
        make,
        models,
        problem: step.refusedModel === undefined ? undefined : { model: step.refusedModel },
      }),
      step.refusedModel === undefined ? 200 : 400,
    );
  };

  /** The answer to a refused add by VIN. */
  const vinRefused = (c: Context, session: Session, refused: Refused, vin: string) => {
    if (refused.refused === "closing") {
      return c.redirect("/signin", 303);
    }
    const problem = vinProblem(refused);
    return view(
      c,
      session,
      problem === undefined ? undefined : { way: "vin", problem, vin: refill(vin, 40) },
      statusOf(refused),
    );
  };

  app.get(CARS_PATH, async (c) => {
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    // Step 4: owner agent: the line after the covered vehicles were chosen, from a fixed word.
    const coverageNote: CoverageNote | undefined =
      c.req.query("coverage") === "saved" ? { kind: "saved" } : undefined;
    return view(c, session, undefined, 200, undefined, coverageNote);
  });

  // A typed VIN: checked and looked up, and what it stands for shown. Nothing is kept yet.
  app.post(CARS_VIN_PATH, async (c) => {
    const posted = await postedForm(c);
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!web.account.formTokenMatches(session, fieldOf(posted, "form"))) {
      return c.html(refusedPage(CARS_PATH), 403);
    }
    const vin = fieldOf(posted, "vin") ?? "";
    const looked = await customers.lookUp(session.customerId, vin);
    if (!("found" in looked)) {
      return vinRefused(c, session, looked, vin);
    }
    const who = await web.account.settings(session.customerId);
    if (!who) {
      return c.redirect("/signin", 303);
    }
    return c.html(
      carFoundPage({
        who: { email: who.email, maskedPhone: who.maskedPhone },
        formToken: session.formToken,
        car: looked.found,
      }),
    );
  });

  // The car a VIN stood for, kept: looked up again (a day's answer is cached) and written.
  app.post(CARS_VIN_CONFIRM_PATH, async (c) => {
    const posted = await postedForm(c);
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!web.account.formTokenMatches(session, fieldOf(posted, "form"))) {
      return c.html(refusedPage(CARS_PATH), 403);
    }
    const vin = fieldOf(posted, "vin") ?? "";
    const added = await customers.addByVin(session.customerId, vin);
    return "added" in added ? c.redirect(CARS_PATH, 303) : vinRefused(c, session, added, vin);
  });

  // The model step of a car with no VIN: the year and make from the view's form, by GET, so the
  // step holds nothing of the buyer's and needs no token. The form that keeps the car carries one.
  app.get(CARS_ADD_PATH, async (c) => {
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    const yearTyped = c.req.query("year");
    const makeTyped = c.req.query("make");
    const year = yearOf(yearTyped, customers.latestYear());
    const make = readTypedName(makeTyped, FIELD_MAX.make);
    if (year === undefined || make === undefined) {
      return view(
        c,
        session,
        {
          way: "typed",
          problem: year === undefined ? "year" : "make",
          year: refill(yearTyped, 4),
          make: refill(makeTyped, FIELD_MAX.make),
        },
        400,
      );
    }
    return modelStep(c, session, { year, make, typed: c.req.query("typed") === "1" });
  });

  app.post(CARS_ADD_PATH, async (c) => {
    const posted = await postedForm(c);
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!web.account.formTokenMatches(session, fieldOf(posted, "form"))) {
      return c.html(refusedPage(CARS_PATH), 403);
    }
    const typed = {
      year: fieldOf(posted, "year"),
      make: fieldOf(posted, "make"),
      model: fieldOf(posted, "model"),
    };
    const added = await customers.addTyped(session.customerId, typed);
    if ("added" in added) {
      return c.redirect(CARS_PATH, 303);
    }
    switch (added.refused) {
      case "closing":
        return c.redirect("/signin", 303);
      case "typed_invalid": {
        const year = yearOf(typed.year, customers.latestYear());
        const make = readTypedName(typed.make, FIELD_MAX.make);
        if (added.field === "model" && year !== undefined && make !== undefined) {
          return modelStep(c, session, {
            year,
            make,
            typed: true,
            refusedModel: refill(typed.model, FIELD_MAX.model),
          });
        }
        return view(
          c,
          session,
          {
            way: "typed",
            problem: added.field === "model" ? "year" : added.field,
            year: refill(typed.year, 4),
            make: refill(typed.make, FIELD_MAX.make),
          },
          400,
        );
      }
      default:
        return view(c, session, undefined, statusOf(added));
    }
  });

  app.post(CARS_REMOVE_PATH, async (c) => {
    const posted = await postedForm(c);
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!web.account.formTokenMatches(session, fieldOf(posted, "form"))) {
      return c.html(refusedPage(CARS_PATH), 403);
    }
    const removed = await customers.remove(session.customerId, fieldOf(posted, "car"));
    if ("refused" in removed && removed.refused === "closing") {
      return c.redirect("/signin", 303);
    }
    // A car already gone is the outcome the buyer asked for.
    return c.redirect(CARS_PATH, 303);
  });
}
