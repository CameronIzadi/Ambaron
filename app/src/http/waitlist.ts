// The sign-up cap's routes (docs/signup-cap.md): the state form on the page for a full sign-up,
// at /pilot/state and not under /waitlist, which is the Buying Pass's waitlist's, and the link of
// an invitation from the cap's list. With no cap set both answer as a link that does not work,
// whatever rows a time with a cap left behind: nobody is held out then, so an invited person
// simply signs up. The answer to a full sign-up is POST /signup's own, in
// src/http/account.ts. Pages are from src/account/waitlist-pages.ts, and everything that touches
// the database is in src/account/waitlist.ts.

import type { Hono } from "hono";
import { refusedPage } from "../account/pages.js";
import {
  type CapSettings,
  invitationIsLive,
  JOIN_PATH,
  joinFromInvitation,
  saveState,
  WAITLIST_STATE_PATH,
} from "../account/waitlist.js";
import {
  deadInvitePage,
  joinPage,
  stateNotSavedPage,
  stateSavedPage,
  waitlistDocument,
} from "../account/waitlist-pages.js";
import type { Db } from "../db/client.js";
import { registerPagePath } from "../site/policy.js";
import { type AccountHttpDeps, answerSignUpDone } from "./account.js";

export interface WaitlistHttpDeps {
  db: Db;
  now: () => Date;
  settings: CapSettings;
  /** The website's own settings: where it is served, and the line the "One step left" page shows. */
  account: Pick<AccountHttpDeps, "baseUrl" | "lineNumber">;
}

/** The paths below. Each is a private page: the invitation's token is in its address. */
const PATHS = [WAITLIST_STATE_PATH, `${JOIN_PATH}/*`];

/** Adds the waitlist's routes to the app. */
export function registerWaitlist(app: Hono, deps: WaitlistHttpDeps): void {
  for (const path of PATHS) {
    // No referrer, no-store, no script, and no form from another site (src/site/policy.ts).
    registerPagePath(app, path, "private", { baseUrl: deps.account.baseUrl, refused: refusedPage });
  }

  // Read on every request from the settings the server started with: unset means no cap.
  const capOff = () => deps.settings.SIGNUP_CAP === undefined;

  app.post(WAITLIST_STATE_PATH, async (c) => {
    if (capOff()) {
      return c.html(waitlistDocument(stateNotSavedPage()), 400);
    }
    const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const saved = await saveState(deps.db, {
      token: body.token,
      state: body.state,
      now: deps.now(),
    });
    return saved
      ? c.html(waitlistDocument(stateSavedPage()))
      : c.html(waitlistDocument(stateNotSavedPage()), 400);
  });

  // Opening the link uses nothing up: a mail scanner may open it before the person does.
  app.get(`${JOIN_PATH}/:token`, async (c) =>
    !capOff() && (await invitationIsLive(deps.db, c.req.param("token"), deps.now()))
      ? c.html(waitlistDocument(joinPage()))
      : c.html(waitlistDocument(deadInvitePage()), 404),
  );

  app.post(`${JOIN_PATH}/:token`, async (c) => {
    if (capOff()) {
      return c.html(waitlistDocument(deadInvitePage()), 404);
    }
    const code = await joinFromInvitation(deps.db, c.req.param("token"), deps.now());
    if (code === undefined) {
      return c.html(waitlistDocument(deadInvitePage()), 404);
    }
    // The same page POST /signup answers a sign-up with.
    return answerSignUpDone(c, deps.account, code);
  });
}
