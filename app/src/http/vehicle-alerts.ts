// The vehicle alerts' forms on the Vehicles view (docs/owner-alerts.md, "The Vehicles view"),
// registered by registerCars under the account's sessions: every route reads the buyer's session
// first, and every form carries the session's form token back. The customer is the session's and
// nobody else's; nothing in a request names one. What a date or a ZIP code may be is the store's
// (src/owner-alerts/store.ts): these routes only read the form, call it and answer with its
// outcome. The stop link's page (registerVehicleStopPage) is the one page here with no session.

import type { Context, Hono } from "hono";
import { CARS_PATH } from "../account/cars-pages.js";
import { refusedPage } from "../account/pages.js";
import type { Account, Session } from "../account/service.js";
import { allMailStoppedPage, deadMailLinkPage, mailRefusedPage } from "../alerts/mail-pages.js";
import { VEHICLE_MAIL_STOP_PATH } from "../owner-alerts/mail.js";
import {
  renewalPage,
  VEHICLE_EMAILS_PATH,
  VEHICLE_RENEWAL_CLEAR_PATH,
  VEHICLE_RENEWAL_PATH,
  VEHICLE_ZIP_PATH,
  vehicleStopPage,
  vehicleStoppedPage,
} from "../owner-alerts/pages.js";
import { isRenewalKind, readZip } from "../owner-alerts/store.js";
import type { AccountVehicleAlerts } from "../owner-alerts/web.js";
import { registerPagePath } from "../site/policy.js";
import type { CustomerCars } from "../vehicles/cars.js";

interface VehicleAlertForms {
  account: Account;
  cars: CustomerCars;
  alerts: AccountVehicleAlerts;
  buyerOr: (c: Context) => Promise<Session | Response>;
  /** The Vehicles view, with a refused ZIP code's line when there is one. */
  view: (
    c: Context,
    session: Session,
    zipProblem: { zip: string } | undefined,
  ) => Promise<Response>;
}

function postedForm(c: Context): Promise<Record<string, unknown>> {
  return c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
}

function fieldOf(form: Record<string, unknown>, name: string): string | undefined {
  const value = form[name];
  return typeof value === "string" ? value : undefined;
}

export function registerVehicleAlertForms(app: Hono, web: VehicleAlertForms): void {
  /** The renewal page for one of the session's customer's vehicles, or undefined when it is not theirs. */
  const renewalOf = async (
    c: Context,
    session: Session,
    carId: string | undefined,
    kind: string | undefined,
    problem: { date: string } | undefined,
  ): Promise<Response | undefined> => {
    if (!isRenewalKind(kind)) {
      return undefined;
    }
    const [who, cars, alerts] = await Promise.all([
      web.account.settings(session.customerId),
      web.cars.list(session.customerId),
      web.alerts.read(session.customerId),
    ]);
    if (!who) {
      return c.redirect("/signin", 303);
    }
    const car = cars.find((one) => one.id === carId);
    if (!car) {
      return undefined;
    }
    return c.html(
      renewalPage({
        who: { email: who.email, maskedPhone: who.maskedPhone },
        formToken: session.formToken,
        car,
        kind,
        dueOn: alerts.cars.get(car.id)?.renewals[kind],
        today: alerts.today,
        problem,
      }),
      problem ? 400 : 200,
    );
  };

  // The form of one renewal date, by GET: the car and the kind, which hold nothing secret. A car
  // that is not the customer's, or a kind that is not one, goes back to the view.
  app.get(VEHICLE_RENEWAL_PATH, async (c) => {
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    const page = await renewalOf(c, session, c.req.query("car"), c.req.query("kind"), undefined);
    return page ?? c.redirect(CARS_PATH, 303);
  });

  app.post(VEHICLE_RENEWAL_PATH, async (c) => {
    const posted = await postedForm(c);
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!web.account.formTokenMatches(session, fieldOf(posted, "form"))) {
      return c.html(refusedPage(CARS_PATH), 403);
    }
    const kind = fieldOf(posted, "kind");
    const carId = fieldOf(posted, "car");
    if (!isRenewalKind(kind)) {
      return c.redirect(CARS_PATH, 303);
    }
    const date = fieldOf(posted, "date") ?? "";
    const outcome = await web.alerts.setRenewal(session.customerId, { carId, kind, dueOn: date });
    if ("set" in outcome) {
      return c.redirect(CARS_PATH, 303);
    }
    switch (outcome.refused) {
      case "closing":
        return c.redirect("/signin", 303);
      case "not_found":
        return c.redirect(CARS_PATH, 303);
      default: {
        const page = await renewalOf(c, session, carId, kind, { date: date.slice(0, 10) });
        return page ?? c.redirect(CARS_PATH, 303);
      }
    }
  });

  app.post(VEHICLE_RENEWAL_CLEAR_PATH, async (c) => {
    const posted = await postedForm(c);
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!web.account.formTokenMatches(session, fieldOf(posted, "form"))) {
      return c.html(refusedPage(CARS_PATH), 403);
    }
    const kind = fieldOf(posted, "kind");
    if (!isRenewalKind(kind)) {
      return c.redirect(CARS_PATH, 303);
    }
    const outcome = await web.alerts.clearRenewal(session.customerId, {
      carId: fieldOf(posted, "car"),
      kind,
    });
    if ("refused" in outcome && outcome.refused === "closing") {
      return c.redirect("/signin", 303);
    }
    // A date already gone, or a car already removed, is the outcome the owner asked for.
    return c.redirect(CARS_PATH, 303);
  });

  // The ZIP code: five digits sets it, an empty field clears it (a search's is used then).
  app.post(VEHICLE_ZIP_PATH, async (c) => {
    const posted = await postedForm(c);
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!web.account.formTokenMatches(session, fieldOf(posted, "form"))) {
      return c.html(refusedPage(CARS_PATH), 403);
    }
    const typed = fieldOf(posted, "zip") ?? "";
    const zip = readZip(typed);
    if (zip === undefined && typed.trim() !== "") {
      return web.view(c, session, { zip: typed.slice(0, 10) });
    }
    const outcome = await web.alerts.setPostal(session.customerId, zip ?? null);
    return outcome === "closing" ? c.redirect("/signin", 303) : c.redirect(CARS_PATH, 303);
  });

  app.post(VEHICLE_EMAILS_PATH, async (c) => {
    const posted = await postedForm(c);
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    if (!web.account.formTokenMatches(session, fieldOf(posted, "form"))) {
      return c.html(refusedPage(CARS_PATH), 403);
    }
    await web.alerts.mailOn(session.customerId);
    return c.redirect(CARS_PATH, 303);
  });
}

/** What the stop link's page calls, bound to the app's vault, database and clock (src/app.ts). */
export interface VehicleStopDeps {
  /** Whether a stop link's token checks. */
  readStop: (token: string) => boolean;
  /** A press of a stop button: vehicle emails, or all email. Undefined for a bad token. */
  stop: (token: string, what: "vehicles" | "all") => Promise<"stopped" | undefined>;
}

/**
 * The page behind a vehicle email's stop link, /vehicle-mail-stop/<token>: a private page whose
 * POST takes a post from any site, since a mail program's one-click POST (RFC 8058) comes from its
 * own servers with no cookie; the token's mac is its authority. A GET changes nothing. The token
 * is in the address alone and is never logged or written into a page.
 */
export function registerVehicleStopPage(
  app: Hono,
  deps: VehicleStopDeps & { baseUrl: string },
): void {
  const dead = deadMailLinkPage();
  registerPagePath(app, `${VEHICLE_MAIL_STOP_PATH}*`, "private", {
    baseUrl: deps.baseUrl,
    refused: mailRefusedPage,
    postsFromAnySite: true,
  });
  const path = `${VEHICLE_MAIL_STOP_PATH}:token`;
  app.get(path, (c) =>
    deps.readStop(c.req.param("token")) ? c.html(vehicleStopPage()) : c.html(dead, 404),
  );
  app.post(path, async (c) => {
    const token = c.req.param("token");
    if (!deps.readStop(token)) {
      return c.html(dead, 404);
    }
    const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    // The page's second button asks for all email. A mail program's one-click POST carries
    // "List-Unsubscribe=One-Click" and stops what the link names, as the page's first button does.
    const what = body.what === "all" ? "all" : "vehicles";
    const outcome = await deps.stop(token, what);
    if (outcome !== "stopped") {
      return c.html(dead, 404);
    }
    return c.html(what === "all" ? allMailStoppedPage() : vehicleStoppedPage());
  });
  app.on(["GET", "HEAD", "POST"], `${VEHICLE_MAIL_STOP_PATH}*`, (c) => c.html(dead, 404));
}
