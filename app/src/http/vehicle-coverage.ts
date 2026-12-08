// Step 4: owner agent. The form that chooses the vehicles a plan covers, on the Vehicles view
// (docs/owner-agent.md, "The Vehicles view"), registered by registerCars under the account's
// sessions: the route reads the buyer's session first and the form carries the session's form token
// back. The customer is the session's and nobody else's; nothing in a request names one. Whether a
// choice may be taken is chooseCovered's (src/owner-agent/coverage.ts): this route only reads the
// checked vehicles, calls it, and answers with its outcome on the view.

import type { Context, Hono } from "hono";
import { CARS_PATH } from "../account/cars-pages.js";
import { refusedPage } from "../account/pages.js";
import type { Account, Session } from "../account/service.js";
import { COVERAGE_ANCHOR, COVERAGE_PATH, type CoverageNote } from "../owner-agent/pages.js";
import type { AccountCoverage } from "../owner-agent/web.js";

interface CoverageForm {
  account: Account;
  coverage: AccountCoverage;
  buyerOr: (c: Context) => Promise<Session | Response>;
  /** The Vehicles view, with the form's answer in the section. */
  view: (
    c: Context,
    session: Session,
    note: CoverageNote,
    status: 200 | 400 | 409,
  ) => Promise<Response>;
}

/** The most vehicles a form may name: more than any plan saves, so a longer list is refused. */
const CHECKED_MAX = 20;

/** The checked vehicles' ids from the posted form, in the order the form lists them. */
function checkedOf(form: Record<string, unknown>): string[] | undefined {
  const value = form.car;
  const list = Array.isArray(value) ? value : value === undefined ? [] : [value];
  if (list.length > CHECKED_MAX || list.some((one) => typeof one !== "string")) {
    return undefined;
  }
  return list as string[];
}

export function registerCoverageForm(app: Hono, web: CoverageForm): void {
  app.post(COVERAGE_PATH, async (c) => {
    const posted = await c.req
      .parseBody({ all: true })
      .catch(() => ({}) as Record<string, unknown>);
    const session = await web.buyerOr(c);
    if (session instanceof Response) {
      return session;
    }
    const token = posted.form;
    if (!web.account.formTokenMatches(session, typeof token === "string" ? token : undefined)) {
      return c.html(refusedPage(CARS_PATH), 403);
    }
    const checked = checkedOf(posted);
    if (checked === undefined) {
      return web.view(c, session, { kind: "not_saved" }, 400);
    }
    const chosen = await web.coverage.choose(session.customerId, checked);
    if (chosen.ok) {
      return c.redirect(`${CARS_PATH}?coverage=saved#${COVERAGE_ANCHOR}`, 303);
    }
    switch (chosen.reason) {
      case "too_soon":
        return web.view(
          c,
          session,
          { kind: "too_soon", day: chosen.nextAt.toISOString().slice(0, 10) },
          409,
        );
      case "too_many": {
        const view = await web.coverage.read(session.customerId);
        return web.view(c, session, { kind: "too_many", covered: view.covered }, 400);
      }
      case "same":
        return web.view(c, session, { kind: "same" }, 200);
      default:
        return web.view(c, session, { kind: chosen.reason }, chosen.reason === "none" ? 400 : 409);
    }
  });
}
