// The waitlist's pages (docs/waitlist.md), as { title, body }: the body is the HTML inside
// <main>. Every word is fixed here, and every value that is not (a token) goes through escapeHtml.
// None of them writes an email address back. There is no script and no outside file.
//
// waitlistDocument wraps a page in a small shell of its own for now, like the account pages'
// own, with their stylesheet and one of its own for the list of states (site/css/waitlist.css);
// the site's layout takes its place in that one function.

import { assetPath } from "../site/assets.js";
import { escapeHtml, plainStylesheet } from "./pages.js";
import { JOIN_PATH, US_STATES, WAITLIST_STATE_PATH } from "./waitlist.js";

export interface WaitlistPage {
  title: string;
  /** The HTML inside <main>. */
  body: string;
}

/** The answer to the email field when every place is taken. The token is for the state form. */
export function waitlistFullPage(stateToken: string): WaitlistPage {
  const options = US_STATES.map(
    ([code, name]) => `<option value="${escapeHtml(code)}">${escapeHtml(name)}</option>`,
  ).join("\n");
  return {
    title: "You're on the list",
    body: `<h1>You're on the list</h1>
<p>Every place is taken right now. Your email address is saved, and you'll get an email when there is room.</p>
<form method="post" action="${WAITLIST_STATE_PATH}">
<input type="hidden" name="token" value="${escapeHtml(stateToken)}">
<label for="state">Which state do you live in?</label>
<select id="state" name="state" required>
<option value=""></option>
${options}
</select>
<button type="submit">Save</button>
</form>
<p class="small">Ambaron watches listings everywhere in the United States. Your state helps us know where to open next.</p>`,
  };
}

/** The answer to a good state form. */
export function stateSavedPage(): WaitlistPage {
  return {
    title: "Thanks, that's saved",
    body: `<h1>Thanks, that's saved</h1>
<p>You'll get an email when there is room.</p>`,
  };
}

/**
 * The one answer to a state form that changed nothing: no token, a stale or unknown one, or a
 * state not in the list. It does not say which.
 */
export function stateNotSavedPage(): WaitlistPage {
  return {
    title: "Nothing was saved",
    body: `<h1>Nothing was saved</h1>
<p>That form could not be used, so nothing was changed. Your place on the list is not affected.</p>`,
  };
}

/** The page an invitation's link opens. Opening it uses nothing up: only the button does. */
export function joinPage(): WaitlistPage {
  return {
    title: "There's room for you",
    body: `<h1>There's room for you</h1>
<p>Tap the button to start. You'll send Ambaron one text, and that is all it takes.</p>
<form method="post"><button type="submit">Continue</button></form>`,
  };
}

/** One page for an invitation that was used, has run out or never existed. It does not say which. */
export function deadInvitePage(): WaitlistPage {
  return {
    title: "This link does not work",
    body: `<h1>This link does not work</h1>
<p>An invitation works once and for a few days. You can put your email address in again on the <a href="/">home page</a>.</p>`,
  };
}

/** Where an invitation's link points, for the owner's command: the base address and the token. */
export function joinLink(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/$/, "")}${JOIN_PATH}/${token}`;
}

/** A whole document for one of the pages above. The one place the site's layout will go. */
export function waitlistDocument(page: WaitlistPage): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(page.title)}</title>
<link rel="stylesheet" href="${plainStylesheet()}">
<link rel="stylesheet" href="${assetPath("css/waitlist.css")}">
</head>
<body><main>
<p class="brand">Ambaron</p>
${page.body}
</main></body>
</html>`;
}
