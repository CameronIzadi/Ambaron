// The pages behind a dealer's links (docs/dealers.md, "The invite and confirmation pages" and "The
// stop link"): the invite page, where a dealership names the address that should get Ambaron's
// price requests, the confirmation page, whose one button confirms that address, and the stop
// link's page, whose one button stops all email to the dealership. All are private pages: no
// script, nothing loaded from another site, and every value from a dealer or a form escaped. No
// page holds the link's token: each form posts back to the address it was opened at.
//
// Every word here is fixed, and goes to the owner and to counsel before a dealer reads it. A
// dealership's name is the list's own, and what a refused form shows is the directory's own words.

import { actions, noticePage } from "../account/pages.js";
import { askPage } from "../site/ask-page.js";
import { escapeHtml } from "../site/html.js";

/** The longest a field may be when it reaches the directory. */
export const DEALER_ADDRESS_MAX = 254;
export const DEALER_PERSON_MAX = 100;

/** What the invite form holds, as the page writes it back after a refusal. */
export interface InviteTyped {
  address: string;
  name: string;
  role: string;
}

const STOP =
  'To stop all requests from Ambaron, reply from your dealership\'s address with "stop" alone on the first line.';

/** Who writes the requests, and that answering each is the store's choice. */
const WHO_WRITES =
  "Ambaron is an AI assistant writing for car buyers. Your dealership chooses whether to answer each request.";

/**
 * A page of a few lines: the site's notice, a card in the foreground, with the brand alone in the
 * nav, since its reader is a dealership and not a buyer. `inner` is what follows the heading.
 */
function notice(heading: string, inner: string): string {
  return noticePage(`${escapeHtml(heading)} | Ambaron`, escapeHtml(heading), inner, {
    brandOnly: true,
  });
}

function input(
  id: string,
  label: string,
  attributes: string,
  value: string,
  describedBy?: string,
): string {
  const described = describedBy ? ` aria-describedby="${describedBy}"` : "";
  return `<div class="kt-field">
<label for="${id}">${escapeHtml(label)}</label>
<input id="${id}" name="${id.replace("dealer-", "")}" ${attributes} value="${escapeHtml(value)}"${described}>
</div>`;
}

/**
 * The invite page for a valid link: which dealership it is for, what the store agrees to, and the
 * one form. `refusal` is the directory's own words when the last try was refused, shown above the
 * form with what was typed written back.
 */
export function invitePage(
  dealershipName: string,
  typed: InviteTyped = { address: "", name: "", role: "" },
  refusal?: string,
): string {
  const problem = refusal
    ? `<p class="kt-ask__problem" id="dealer-problem" role="alert">${escapeHtml(refusal)}</p>\n`
    : "";
  const describedBy = refusal ? "dealer-problem" : undefined;
  return askPage({
    title: "Price requests from Ambaron | Ambaron",
    navLinks: false,
    ground: "asked",
    statement: `<h1 class="kt-ask__h1">Price requests from Ambaron's buyers</h1>
<p class="kt-ask__for">This invitation is for <strong>${escapeHtml(dealershipName)}</strong>.</p>
<div class="kt-ask__text">
<p>Ambaron is the AI advocate for car buyers: an AI assistant writes to dealers for a buyer. By agreeing, your dealership asks to receive, at the address you name below, requests from Ambaron's buyers for an itemized out-the-door price in writing on a specific car, by stock number and VIN.</p>
<p>Ambaron may send one email to that address to confirm it, and does not use it as your dealership's address for requests until it is confirmed. ${STOP}</p>
</div>`,
    card: `<form class="kt-ask__form" method="post">
${problem}${input("dealer-address", "Email address for price requests", `type="email" maxlength="${DEALER_ADDRESS_MAX}" autocomplete="email" autocapitalize="none" spellcheck="false" required`, typed.address, describedBy)}
${input("dealer-name", "Your name", `type="text" maxlength="${DEALER_PERSON_MAX}" autocomplete="name" required`, typed.name)}
${input("dealer-role", "Your role at the dealership", `type="text" maxlength="${DEALER_PERSON_MAX}" autocomplete="organization-title" required`, typed.role)}
<button class="btn" type="submit">Agree</button>
</form>`,
  });
}

/**
 * After the yes: nothing goes to the address before it is confirmed. It does not say that an email
 * is on its way, because acceptDealerInvite's answer cannot tell: the confirmation is only recorded
 * as pending, and housekeeping may hold it for the owner (DEALER_CONFIRM_OTHER_DOMAIN=hold) or never
 * send it (the dealer channel off).
 */
export function inviteAcceptedPage(address: string): string {
  return notice(
    "Thank you",
    `<p class="kt-signin__lead">Ambaron does not use <strong>${escapeHtml(address)}</strong> as your dealership's address for price requests until that address is confirmed.</p>`,
  );
}

/** What a confirmation link opens. Opening it confirms nothing: only the button does. */
export function confirmPage(): string {
  return notice(
    "Confirm this address",
    `<p class="kt-signin__lead">Press the button to confirm that the address this email was sent to may receive price requests from Ambaron's buyers.</p>
${actions('<form method="post"><button class="btn btn--lg btn--block" type="submit">Confirm</button></form>')}
<p class="kt-signin__small">${WHO_WRITES}</p>`,
  );
}

/** After the button: the address is the dealership's agreed address now. */
export function confirmedPage(dealershipName: string): string {
  return notice(
    "Address confirmed",
    `<p class="kt-signin__lead">Price requests from Ambaron's buyers for <strong>${escapeHtml(dealershipName)}</strong> may now come to this address.</p>
<p class="kt-signin__small">${WHO_WRITES} ${STOP}</p>`,
  );
}

/** The stop link's page, its button, and the page after the press: fixed words, the owner's to read. */
export const DEALER_STOP_WORDS = {
  heading: "Stop email from Ambaron",
  lead: "Ambaron is an AI assistant that emails dealerships for car buyers who asked it to get a written price. Press the button and Ambaron will send your dealership no more email, for any buyer.",
  button: "Stop all email",
  doneHeading: "Email stopped",
  done: "Ambaron will send your dealership no more email, for any buyer.",
} as const;

/**
 * What a stop link opens (docs/dealers.md, "The stop link"). Opening it stops nothing, since a
 * mail scanner opens links: only the button's POST does. The same bytes for every link, and no
 * dealership's name, so the page says nothing of which dealer a link names or whether it works.
 */
export function stopPage(): string {
  return notice(
    DEALER_STOP_WORDS.heading,
    `<p class="kt-signin__lead">${escapeHtml(DEALER_STOP_WORDS.lead)}</p>
${actions(`<form method="post"><button class="btn btn--lg btn--block" type="submit">${escapeHtml(DEALER_STOP_WORDS.button)}</button></form>`)}`,
  );
}

/** After the press, and after every later press: the same bytes, with no dealership's name. */
export function stoppedPage(): string {
  return notice(
    DEALER_STOP_WORDS.doneHeading,
    `<p class="kt-signin__lead">${escapeHtml(DEALER_STOP_WORDS.done)}</p>`,
  );
}

/**
 * The one page for every link that is unknown, used, expired or withdrawn, on both paths: the same
 * bytes for all, so it never says whether a dealership exists or which it was.
 */
export function deadDealerLinkPage(): string {
  return notice(
    "This link does not work",
    `<p class="kt-signin__lead">Each link like this works once and for a limited time, so this one can no longer be used.</p>`,
  );
}

/** For a form posted from another site, on either path. Nothing was changed. */
export function dealerRefusedPage(): string {
  return notice(
    "Nothing was changed",
    `<p class="kt-signin__lead">That form could not be checked, so nothing was changed. Open the link from your email and try again.</p>`,
  );
}
