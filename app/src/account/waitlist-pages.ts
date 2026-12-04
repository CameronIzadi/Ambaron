// The sign-up cap's pages (docs/signup-cap.md): a title, a heading and what follows it. Every word
// is fixed here, and every value that is not (a token) goes through escapeHtml. None of them writes
// an email address back. There is no script. Only a cap that is set ever shows the first of them.
//
// "Waitlist" in the code's names is older than the owner's decision of 2026-12-01: the waitlist is
// the Buying Pass's list by state. So no word a person reads here says waitlist or list.
//
// The design has no page for this, so these take the one-panel manner of its dead-link page, with
// its field for the list of states and its button (panelPage in src/account/pages.ts).

import { escapeHtml, panelPage } from "./pages.js";
import { JOIN_PATH, US_STATES, WAITLIST_STATE_PATH } from "./waitlist.js";

export interface WaitlistPage {
  title: string;
  /** The page's heading, as written: fixed words. */
  heading: string;
  /** The HTML under the heading. */
  body: string;
}

/** The answer to the email field when every place is taken. The token is for the state form. */
export function waitlistFullPage(stateToken: string): WaitlistPage {
  const options = US_STATES.map(
    ([code, name]) => `<option value="${escapeHtml(code)}">${escapeHtml(name)}</option>`,
  ).join("\n");
  return {
    title: "The pilot is full | Ambaron",
    heading: "The pilot is full",
    body: `<p class="kt-signin__lead">Every place in the pilot is taken right now. Your email address is saved, and when a place opens, an invitation may come to it by email.</p>
<form method="post" action="${WAITLIST_STATE_PATH}">
<input type="hidden" name="token" value="${escapeHtml(stateToken)}">
<div class="kt-field">
<label for="state">Which state do you live in?</label>
<select id="state" name="state" required>
<option value=""></option>
${options}
</select>
</div>
<button class="btn btn--lg btn--block" type="submit">Save</button>
</form>
<p class="kt-signin__small">Searches are not limited to one state. Your state tells us where people are waiting.</p>`,
  };
}

/** The answer to a good state form. */
export function stateSavedPage(): WaitlistPage {
  return {
    title: "Thanks, that's saved | Ambaron",
    heading: "Thanks, that's saved",
    body: `<p class="kt-signin__lead">When a place opens, an invitation may come to your email address.</p>`,
  };
}

/**
 * The one answer to a state form that changed nothing: no token, a stale or unknown one, or a
 * state not in the list. It does not say which.
 */
export function stateNotSavedPage(): WaitlistPage {
  return {
    title: "Nothing was saved | Ambaron",
    heading: "Nothing was saved",
    body: `<p class="kt-signin__lead">That form could not be used, so nothing was changed. Anything saved before is as it was.</p>`,
  };
}

/** The page an invitation's link opens. Opening it uses nothing up: only the button does. */
export function joinPage(): WaitlistPage {
  return {
    title: "There's room for you | Ambaron",
    heading: "There's room for you",
    body: `<p class="kt-signin__lead">Tap the button to get your sign-up code and the first text to send Ambaron.</p>
<form method="post"><button class="btn btn--lg btn--block" type="submit">Continue</button></form>`,
  };
}

/** One page for an invitation that was used, has run out or never existed. It does not say which. */
export function deadInvitePage(): WaitlistPage {
  return {
    title: "This link does not work | Ambaron",
    heading: "This link does not work.",
    body: `<p class="kt-signin__lead">An invitation works once and for a limited time. You can put your email address in again on the <a class="kt-link" href="/">home page</a>.</p>`,
  };
}

/** Where an invitation's link points, for the owner's command: the base address and the token. */
export function joinLink(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/$/, "")}${JOIN_PATH}/${token}`;
}

/** A whole document for one of the pages above, in the site's layout. */
export function waitlistDocument(page: WaitlistPage): string {
  return panelPage(page.title, page.heading, page.body);
}
