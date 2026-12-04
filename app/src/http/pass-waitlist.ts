// The Buying Pass's waitlist from the website (docs/pass-waitlist.md): the form at /waitlist and
// the way off the list at /waitlist/leave, for a visitor by email address and for a signed-in
// buyer by their session. Pages are from src/billing/pass-waitlist-pages.ts, and everything that
// touches the database is in src/billing/pass-waitlist.ts.
//
// An address typed here is handed on and never logged, never put into an address (URL) and never
// written into an answer. Every path is a private page (src/site/policy.ts). The one redirect is
// to the sign-in page, for a signed-in buyer whose account the store found being deleted or gone.

import type { Context, Hono } from "hono";
import { refusedPage } from "../account/pages.js";
import { signUpAddressHash } from "../account/service.js";
import { cleanSignUpEmail } from "../account/signups.js";
import { isListedState } from "../account/waitlist.js";
import {
  joinPassWaitlist,
  leavePassWaitlist,
  type PassWaitlistSettings,
  passWaitlistOf,
} from "../billing/pass-waitlist.js";
import {
  PASS_WAITLIST_LEAVE_PATH,
  PASS_WAITLIST_PATH,
  passWaitlistForm,
  passWaitlistJoinedPage,
  passWaitlistLeaveForm,
  passWaitlistLeftPage,
  passWaitlistLimitPage,
  passWaitlistOpenPage,
  type WaitlistProblem,
  type WaitlistViewer,
} from "../billing/pass-waitlist-pages.js";
import type { Db } from "../db/client.js";
import type { Vault } from "../secrets/vault.js";
import { registerPagePath } from "../site/policy.js";
import { paymentsOn, type SiteSettings } from "../site/settings.js";
import {
  type AccountHttpDeps,
  clientAddress,
  sessionReader,
  unreadAddressLogger,
} from "./account.js";

export interface PassWaitlistHttpDeps {
  db: Db;
  now: () => Date;
  /**
   * Whether the pass is on sale: a state where it is takes no row (passOpenIn). And whether Plus
   * can be paid for (paymentsOn), read as the pricing page reads it, for what the pages say is open.
   */
  settings: PassWaitlistSettings & Pick<SiteSettings, "PAYMENTS" | "AMBARON_ENV">;
  /** The keyed hash of the network address, made as the sign-up form makes it (signUpAddressHash). */
  vault: Pick<Vault, "keyedHash">;
}

/** One field of a posted form, when it is a plain string. */
function field(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name];
  return typeof value === "string" ? value : undefined;
}

/**
 * Where a signed-in buyer's request goes when the store finds the account being deleted or gone,
 * as every page behind a session sends a request with no session (src/http/account.ts). The
 * address carries nothing of the person.
 */
const SIGN_IN_PATH = "/signin";

async function formOf(c: Context): Promise<Record<string, unknown>> {
  return c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
}

/**
 * Adds the waitlist's routes. The website's own settings are handed in from the account pages'
 * (`site`), so the session is read the one way every page behind a session reads it.
 */
export function registerPassWaitlist(
  app: Hono,
  deps: PassWaitlistHttpDeps & {
    site: Pick<AccountHttpDeps, "account" | "baseUrl" | "clientAddressHeader">;
  },
): void {
  const { site } = deps;
  const payments = paymentsOn(deps.settings);
  const sessionOf = sessionReader(site.account, site.baseUrl);
  const unread = unreadAddressLogger();
  for (const path of [PASS_WAITLIST_PATH, PASS_WAITLIST_LEAVE_PATH]) {
    // No referrer, no-store, no script, and no form from another site.
    registerPagePath(app, path, "private", {
      baseUrl: site.baseUrl,
      refused: () => refusedPage(path),
    });
  }

  app.get(PASS_WAITLIST_PATH, async (c) => {
    const session = await sessionOf(c);
    if (!session) {
      return c.html(passWaitlistForm({ viewer: { kind: "visitor" }, payments }));
    }
    const listed = await passWaitlistOf(deps.db, session.customerId);
    if (listed === undefined) {
      // The account was being deleted or was gone by the time the store looked under its lock.
      return c.redirect(SIGN_IN_PATH, 303);
    }
    return c.html(
      passWaitlistForm({
        viewer: { kind: "buyer", formToken: session.formToken },
        payments,
        listed,
      }),
    );
  });

  app.post(PASS_WAITLIST_PATH, async (c) => {
    const body = await formOf(c);
    const session = await sessionOf(c);
    if (session && !site.account.formTokenMatches(session, field(body, "form"))) {
      return c.html(refusedPage(PASS_WAITLIST_PATH), 403);
    }
    const viewer: WaitlistViewer = session
      ? { kind: "buyer", formToken: session.formToken }
      : { kind: "visitor" };
    const state = field(body, "state");
    // A signed-in buyer's typed address, if a form carried one, is not read: the session says who.
    const typed = session ? undefined : field(body, "email");
    const stateOk = isListedState(state);
    const emailOk = session !== undefined || cleanSignUpEmail(typed) !== undefined;
    if (!stateOk || !emailOk) {
      const problem: WaitlistProblem = !stateOk && !emailOk ? "both" : stateOk ? "email" : "state";
      return c.html(passWaitlistForm({ viewer, payments, problem, chosen: state }), 400);
    }
    const address = clientAddress(c, site.clientAddressHeader, unread);
    const answer = await joinPassWaitlist(deps.db, {
      who: session ? { customerId: session.customerId } : { email: typed },
      state,
      addressHash: address === undefined ? undefined : signUpAddressHash(deps.vault, address),
      now: deps.now(),
      settings: deps.settings,
    });
    switch (answer) {
      case "joined":
        return c.html(passWaitlistJoinedPage(viewer, state, payments));
      case "open":
        return c.html(passWaitlistOpenPage(viewer, state));
      case "limit":
        return c.html(passWaitlistLimitPage(viewer), 429);
      case "invalid":
        return c.html(passWaitlistForm({ viewer, payments, problem: "both", chosen: state }), 400);
      case "no_buyer":
        return c.redirect(SIGN_IN_PATH, 303);
    }
  });

  app.get(PASS_WAITLIST_LEAVE_PATH, async (c) => {
    const session = await sessionOf(c);
    return c.html(
      passWaitlistLeaveForm(
        session ? { kind: "buyer", formToken: session.formToken } : { kind: "visitor" },
      ),
    );
  });

  app.post(PASS_WAITLIST_LEAVE_PATH, async (c) => {
    const body = await formOf(c);
    const session = await sessionOf(c);
    if (session) {
      if (!site.account.formTokenMatches(session, field(body, "form"))) {
        return c.html(refusedPage(PASS_WAITLIST_LEAVE_PATH), 403);
      }
      if (
        (await leavePassWaitlist(deps.db, { customerId: session.customerId }, deps.now())) ===
        "no_buyer"
      ) {
        return c.redirect(SIGN_IN_PATH, 303);
      }
      return c.html(passWaitlistLeftPage({ kind: "buyer", formToken: session.formToken }));
    }
    const typed = field(body, "email");
    if (cleanSignUpEmail(typed) === undefined) {
      return c.html(passWaitlistLeaveForm({ kind: "visitor" }, "email"), 400);
    }
    await leavePassWaitlist(deps.db, { email: typed }, deps.now());
    return c.html(passWaitlistLeftPage({ kind: "visitor" }));
  });
}
