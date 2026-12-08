// The routes behind the Desk link (docs/desk.md): GET and POST /desk/<token>, registered only while
// DESK_LINK is on (the app calls registerDeskRoutes then, and not otherwise). They are private
// pages (src/site/policy.ts): no script, no-store, no referrer, noindex, and a form posted from
// another site is refused before anything is read. The token is in the address and nowhere else:
// it is handed to the store's functions and never logged or written into a page, and the app's
// error handler logs the route as registered (":token"), never the path as requested.
//
// GET shows the form and changes nothing. POST carries a step: "review" checks the form on the
// server and shows the quote back, "edit" shows the form again with what was typed, and "send"
// checks it again and stores it. A link that cannot take a quote gets one page, whatever the reason.

import type { Context, Hono } from "hono";
import {
  type DeskQuote,
  type DeskTyped,
  deskFieldNames,
  deskTypedOf,
  readDeskForm,
} from "../dealers/desk-form.js";
import { DESK_PATH } from "../dealers/desk-link.js";
import {
  deskCapPage,
  deskClosedPage,
  deskFormPage,
  deskReviewPage,
  deskSentPage,
} from "../dealers/desk-pages.js";
import type { DeskCar, DeskRead, DeskSubmitAnswer } from "../dealers/desk-store.js";
import { DESK_ERRORS } from "../dealers/desk-wording.js";
import { dealerRefusedPage } from "../dealers/invite-pages.js";
import { registerPagePath } from "../site/policy.js";

/** The two functions the pages call, bound to the app's database and settings (DeskStore). */
export interface DeskDeps {
  readDesk: (token: string) => Promise<DeskRead>;
  submitDesk: (token: string, quote: DeskQuote) => Promise<DeskSubmitAnswer>;
}

/** Sent with every answer of the Desk's paths, beside the page's own robots tag. */
const NOINDEX = { "X-Robots-Tag": "noindex" } as const;

function firstVisit(car: DeskCar): DeskTyped {
  const typed: DeskTyped = Object.fromEntries(deskFieldNames().map((name) => [name, ""]));
  typed.vin = car.vin;
  typed.stock = car.stockNumber ?? "";
  return typed;
}

async function formBody(c: Context): Promise<Record<string, unknown>> {
  return c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
}

/** Adds the Desk link's pages to the app. */
export function registerDeskRoutes(app: Hono, deps: DeskDeps & { baseUrl: string }): void {
  // Built once: the same bytes for every request.
  const closed = deskClosedPage();
  const sent = deskSentPage();
  const cap = deskCapPage();
  const path = `${DESK_PATH}:token`;

  registerPagePath(app, `${DESK_PATH}*`, "private", {
    baseUrl: deps.baseUrl,
    refused: dealerRefusedPage,
  });

  app.get(path, async (c) => {
    const read = await deps.readDesk(c.req.param("token"));
    if (read.status !== "open") {
      return c.html(closed, 404, NOINDEX);
    }
    // A first visit starts with the car's VIN and stock number and no amount; a later one with the
    // newest quote typed on this link.
    const typed = read.current ? deskTypedOf(read.current) : firstVisit(read.car);
    return c.html(deskFormPage(read, typed), 200, NOINDEX);
  });

  app.post(path, async (c) => {
    const token = c.req.param("token");
    const read = await deps.readDesk(token);
    if (read.status !== "open") {
      return c.html(closed, 404, NOINDEX);
    }
    const body = await formBody(c);
    const step = body.step;
    const form = readDeskForm(body, read.car.vin);
    if (step === "edit") {
      return c.html(deskFormPage(read, form.typed), 200, NOINDEX);
    }
    if (!form.ok) {
      return c.html(deskFormPage(read, form.typed, form.errors), 400, NOINDEX);
    }
    if (step !== "send") {
      return c.html(deskReviewPage(read, form.quote, form.typed), 200, NOINDEX);
    }
    const answer = await deps.submitDesk(token, form.quote);
    switch (answer.status) {
      case "stored":
        return c.html(sent, 200, NOINDEX);
      case "cap":
        return c.html(cap, 429, NOINDEX);
      case "wrong_vin":
        return c.html(
          deskFormPage(read, form.typed, [{ field: "vin", message: DESK_ERRORS.vinOther }]),
          400,
          NOINDEX,
        );
      case "not_summed":
        return c.html(deskReviewPage(read, form.quote, form.typed), 400, NOINDEX);
      default:
        return c.html(closed, 404, NOINDEX);
    }
  });

  // Anything else under the path (no token, or more after it) is a link that does not work.
  app.on(["GET", "POST"], `${DESK_PATH}*`, (c) => c.html(closed, 404, NOINDEX));
}
