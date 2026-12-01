// The two pages behind a dealer's links (docs/dealers.md, "The invite and confirmation pages"):
// the invite page, where a dealership names the address that should get Ambaron's price requests,
// and the confirmation page, whose one button confirms that address. Both are private pages: no
// script, nothing loaded from another site, and every value from a dealer or a form escaped. No
// page holds the link's token: each form posts back to the address it was opened at.
//
// Every word here is fixed, and goes to the owner and to counsel before a dealer reads it. A
// dealership's name is the list's own, and what a refused form shows is the directory's own words.

import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";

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
 * The page around a panel. A panel of a few lines is centred, as the design's dead-link state is;
 * the invite's form, with its paragraphs, is set left, as the design's sign-in panel is.
 */
function page(title: string, inner: string, layout: "centred" | "form" = "centred"): string {
  const box = layout === "form" ? "kt-dealer__box kt-dealer__box--form" : "kt-dealer__box";
  return sitePage({
    title: `${escapeHtml(title)} | Ambaron`,
    kind: "private",
    navLinks: false,
    body: `<div class="kt-dealer">
  <div class="kt-dealer__stage">
    <div class="kt-dawn kt-dealer__card">
      <span class="kt-dawn__wash" aria-hidden="true"></span>
      <span class="kt-dawn__sun" aria-hidden="true"></span>
      <div class="${box}">
        <span class="kt-dealer__mark" aria-hidden="true">A</span>
${inner}
      </div>
    </div>
  </div>
</div>`,
    styles: ["css/dealer.css"],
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
    ? `<p class="kt-dealer__problem" id="dealer-problem" role="alert">${escapeHtml(refusal)}</p>`
    : "";
  const describedBy = refusal ? "dealer-problem" : undefined;
  return page(
    "Price requests from Ambaron",
    `        <h1 class="kt-dealer__h1">Price requests from Ambaron's buyers</h1>
        <p class="kt-dealer__for">This invitation is for <strong>${escapeHtml(dealershipName)}</strong>.</p>
        <div class="kt-dealer__text">
          <p>Ambaron is the AI advocate for car buyers: an AI assistant writes to dealers for a buyer. By agreeing, your dealership asks to receive, at the address you name below, requests from Ambaron's buyers for an itemized out-the-door price in writing on a specific car, by stock number and VIN.</p>
          <p>Ambaron may send one email to that address to confirm it, and does not use it as your dealership's address for requests until it is confirmed. ${STOP}</p>
        </div>
        ${problem}
        <form class="kt-dealer__form" method="post">
        ${input("dealer-address", "Email address for price requests", `type="email" maxlength="${DEALER_ADDRESS_MAX}" autocomplete="email" autocapitalize="none" spellcheck="false" required`, typed.address, describedBy)}
        ${input("dealer-name", "Your name", `type="text" maxlength="${DEALER_PERSON_MAX}" autocomplete="name" required`, typed.name)}
        ${input("dealer-role", "Your role at the dealership", `type="text" maxlength="${DEALER_PERSON_MAX}" autocomplete="organization-title" required`, typed.role)}
          <button class="btn btn--lg btn--block" type="submit">Agree</button>
        </form>`,
    "form",
  );
}

/**
 * After the yes: nothing goes to the address before it is confirmed. It does not say that an email
 * is on its way, because acceptDealerInvite's answer cannot tell: the confirmation is only recorded
 * as pending, and housekeeping may hold it for the owner (DEALER_CONFIRM_OTHER_DOMAIN=hold) or never
 * send it (the dealer channel off).
 */
export function inviteAcceptedPage(address: string): string {
  return page(
    "Thank you",
    `        <h1 class="kt-dealer__h1">Thank you</h1>
        <div class="kt-dealer__text">
          <p>Ambaron does not use <strong>${escapeHtml(address)}</strong> as your dealership's address for price requests until that address is confirmed.</p>
        </div>`,
  );
}

/** What a confirmation link opens. Opening it confirms nothing: only the button does. */
export function confirmPage(): string {
  return page(
    "Confirm this address",
    `        <h1 class="kt-dealer__h1">Confirm this address</h1>
        <div class="kt-dealer__text">
          <p>Press the button to confirm that the address this email was sent to may receive price requests from Ambaron's buyers. ${WHO_WRITES}</p>
        </div>
        <form class="kt-dealer__form" method="post">
          <button class="btn btn--lg btn--block" type="submit">Confirm</button>
        </form>`,
  );
}

/** After the button: the address is the dealership's agreed address now. */
export function confirmedPage(dealershipName: string): string {
  return page(
    "Address confirmed",
    `        <h1 class="kt-dealer__h1">Address confirmed</h1>
        <div class="kt-dealer__text">
          <p>Price requests from Ambaron's buyers for <strong>${escapeHtml(dealershipName)}</strong> may now come to this address. ${WHO_WRITES} ${STOP}</p>
        </div>`,
  );
}

/**
 * The one page for every link that is unknown, used, expired or withdrawn, on both paths: the same
 * bytes for all, so it never says whether a dealership exists or which it was.
 */
export function deadDealerLinkPage(): string {
  return page(
    "This link does not work",
    `        <h1 class="kt-dealer__h1">This link does not work</h1>
        <div class="kt-dealer__text">
          <p>Each link like this works once and for a limited time, so this one can no longer be used.</p>
        </div>`,
  );
}

/** For a form posted from another site, on either path. Nothing was changed. */
export function dealerRefusedPage(): string {
  return page(
    "Nothing was changed",
    `        <h1 class="kt-dealer__h1">Nothing was changed</h1>
        <div class="kt-dealer__text">
          <p>That form could not be checked, so nothing was changed. Open the link from your email and try again.</p>
        </div>`,
  );
}
