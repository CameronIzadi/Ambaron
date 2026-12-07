// The pages behind the links in an email to a customer (docs/alerts.md, "Alerts by email"): a car
// that is no longer listed, the stop page and what it says after a press, the resume page, and the
// page of a link that does not work. Private pages: no script, nothing loaded from another site, and
// no page holds a link's token: each form posts back to the address it was opened at.
//
// Every word here is fixed. The new sentences are listed for the owner to read
// (output/wording/step-1-C2.md).

import { actions, noticePage } from "../account/pages.js";
import { escapeHtml } from "../site/html.js";

/** The fixed words of the pages. */
export const MAIL_PAGE_WORDS = {
  goneHeading: "This car is no longer listed",
  gone: "The dealer has taken this car down, so its page is gone. Your search keeps looking, and the next new match comes by email.",
  stopHeading: "Stop these emails",
  stopSearch: "Press the button and Ambaron will send no more alert emails for this search.",
  stopSearchButton: "Stop emails for this search",
  stopAllLine: "Or stop every email from Ambaron. A sign-in code you ask for still comes.",
  stopAllButton: "Stop all email from Ambaron",
  stopAllOnly:
    "Press the button and Ambaron will send you no more email. A sign-in code you ask for still comes.",
  searchStoppedHeading: "Emails stopped",
  searchStopped:
    "Ambaron will send no more alert emails for this search. To start them again, save the search on your account page.",
  allStoppedHeading: "All email stopped",
  allStopped:
    "Ambaron will send you no more email. A sign-in code you ask for still comes, and nothing else.",
  resumeHeading: "Resume your search",
  resume: "Press the button and Ambaron starts checking this search again, with alerts by email.",
  resumeButton: "Resume search",
  resumedHeading: "Search resumed",
  resumed: "Ambaron is checking this search again. New matches come by email.",
  notResumedHeading: "This search was not resumed",
  notResumedLimit:
    "Your plan keeps no more searches running. Stop one on your account page, then resume this one.",
  notResumedEnded:
    "This search has ended, so it cannot be resumed. Start a new one on your account page.",
  deadHeading: "This link does not work",
  dead: "Open the link from your email again, or sign in to see your search.",
  refusedHeading: "Nothing was changed",
  refused:
    "That form could not be checked, so nothing was changed. Open the link from your email and try again.",
} as const;

function notice(heading: string, inner: string): string {
  return noticePage(`${escapeHtml(heading)} | Ambaron`, escapeHtml(heading), inner);
}

function lead(words: string): string {
  return `<p class="kt-signin__lead">${escapeHtml(words)}</p>`;
}

function button(words: string, field?: string): string {
  const hidden = field ? `<input type="hidden" name="what" value="${field}">` : "";
  return `<form method="post">${hidden}<button class="btn btn--lg btn--block" type="submit">${escapeHtml(words)}</button></form>`;
}

const ACCOUNT_LINK =
  '<p class="kt-signin__small"><a class="kt-link" href="/account/search">Your search</a></p>';

/** A car's link whose car is no longer listed, or no longer stored. */
export function goneCarPage(): string {
  return notice(
    MAIL_PAGE_WORDS.goneHeading,
    `${lead(MAIL_PAGE_WORDS.gone)}
${ACCOUNT_LINK}`,
  );
}

/**
 * What a stop link opens. Opening it stops nothing, since a mail scanner opens links: only a
 * button's POST does. For a search's link, two buttons: that search's alerts, or all email. For
 * an email that belongs to no search, the one button for all email.
 */
export function mailStopPage(forSearch: boolean): string {
  if (!forSearch) {
    return notice(
      MAIL_PAGE_WORDS.stopHeading,
      `${lead(MAIL_PAGE_WORDS.stopAllOnly)}
${actions(button(MAIL_PAGE_WORDS.stopAllButton, "all"))}`,
    );
  }
  return notice(
    MAIL_PAGE_WORDS.stopHeading,
    `${lead(MAIL_PAGE_WORDS.stopSearch)}
${actions(button(MAIL_PAGE_WORDS.stopSearchButton, "search"))}
<p class="kt-signin__small">${escapeHtml(MAIL_PAGE_WORDS.stopAllLine)}</p>
${actions(button(MAIL_PAGE_WORDS.stopAllButton, "all"))}`,
  );
}

/** After a press that stopped one search's alerts. */
export function searchMailStoppedPage(): string {
  return notice(MAIL_PAGE_WORDS.searchStoppedHeading, lead(MAIL_PAGE_WORDS.searchStopped));
}

/** After a press that stopped all email. */
export function allMailStoppedPage(): string {
  return notice(MAIL_PAGE_WORDS.allStoppedHeading, lead(MAIL_PAGE_WORDS.allStopped));
}

/** What a resume link opens: one button, and nothing resumed by opening it. */
export function resumePage(): string {
  return notice(
    MAIL_PAGE_WORDS.resumeHeading,
    `${lead(MAIL_PAGE_WORDS.resume)}
${actions(button(MAIL_PAGE_WORDS.resumeButton))}`,
  );
}

/** After the resume button. */
export function resumedPage(): string {
  return notice(
    MAIL_PAGE_WORDS.resumedHeading,
    `${lead(MAIL_PAGE_WORDS.resumed)}
${ACCOUNT_LINK}`,
  );
}

/** The resume button refused, in the website's own fixed words (the search limit, say). */
export function notResumedPage(reason: string): string {
  return notice(
    MAIL_PAGE_WORDS.notResumedHeading,
    `${lead(reason)}
${ACCOUNT_LINK}`,
  );
}

/** Any link whose token does not check: the same bytes for all. */
export function deadMailLinkPage(): string {
  return notice(
    MAIL_PAGE_WORDS.deadHeading,
    `${lead(MAIL_PAGE_WORDS.dead)}
<p class="kt-signin__small"><a class="kt-link" href="/signin">Sign in</a></p>`,
  );
}

/** A form posted from another site, on the resume path. */
export function mailRefusedPage(): string {
  return notice(MAIL_PAGE_WORDS.refusedHeading, lead(MAIL_PAGE_WORDS.refused));
}
