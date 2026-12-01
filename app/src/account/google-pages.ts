// The pages "Continue with Google" answers with (docs/account.md, "Signing in with Google"). Every
// word is fixed here. None of them names an address, and none says whether any address is known to
// Ambaron: what Google proved is never written into them, and nor is anything of the query Google
// sent the browser back with. The "Continue with Google" link on the two forms is in
// src/account/pages.ts, beside the forms.
//
// Each is the centred panel the texted link's pages use (panelPage in src/account/pages.ts), a
// private page with no script. The connect page is the one that links off the site: to Google's
// authorisation address, which the door made, written escaped into one link, as the checkout page
// links to Stripe's.

import { escapeHtml } from "../site/html.js";
import { panelPage } from "./pages.js";

/**
 * Nothing was proved, or what was proved could not be used: one page for every cause, which never
 * says which. Answered with 400 (500 when something of ours failed).
 */
export function googleFailedPage(): string {
  return panelPage(
    "Google did not sign you in | Ambaron",
    "Google did not sign you in",
    `<p class="kt-signin__lead">Google sign-in was not finished. You can try again, or sign in with a link texted to your phone.</p>
<a class="btn btn--lg btn--block" href="/signin">Try again</a>
<a class="btn btn--line btn--lg btn--block" href="/signup">Sign up</a>`,
  );
}

/** The Google account was asked for on an account and is not yet allowed there. */
export function googlePendingPage(): string {
  return panelPage(
    "One more step | Ambaron",
    "One more step",
    `<p class="kt-signin__lead">This Google account is waiting to be allowed on an Ambaron account. Sign in to that account with a link texted to its phone, then allow it on the account page.</p>
<a class="btn btn--lg btn--block" href="/signin">Sign in with a texted link</a>`,
  );
}

/** From the sign-in page, a Google account that is on no account. */
export function googleNotConnectedPage(): string {
  return panelPage(
    "No account signs in with that Google account yet | Ambaron",
    "No account signs in with that Google account yet",
    `<p class="kt-signin__lead">If you already text Ambaron, sign in with a link texted to your phone and connect Google on your account page. If you are new, sign up first.</p>
<a class="btn btn--lg btn--block" href="/signin">Sign in with a texted link</a>
<a class="btn btn--line btn--lg btn--block" href="/signup">Sign up</a>`,
  );
}

/**
 * Connecting from the account page, a Google account that is allowed on another account. Answered
 * with 409, behind the buyer's session, so its nav is the signed-in one.
 */
export function googleTakenPage(): string {
  return panelPage(
    "That Google account is already connected | Ambaron",
    "That Google account is already connected",
    `<p class="kt-signin__lead">It signs in to another Ambaron account, so it was not connected to this one.</p>
<a class="btn btn--lg btn--block" href="/account">Back to your account</a>`,
    { signedIn: true },
  );
}

/**
 * Connecting from the account page when the buyer already has a link, pending or allowed: a link
 * is never replaced. Answered with 409, behind the buyer's session.
 */
export function googleHasLinkPage(): string {
  return panelPage(
    "A Google account is already connected | Ambaron",
    "A Google account is already connected",
    `<p class="kt-signin__lead">Disconnect it on your account page before you connect another.</p>
<a class="btn btn--lg btn--block" href="/account">Back to your account</a>`,
    { signedIn: true },
  );
}

/**
 * The answer to "Connect Google" (POST /account/google/connect): one plain link to Google's
 * authorisation address, which the door made, escaped. Behind the buyer's session.
 */
export function googleConnectPage(googleAddress: string): string {
  return panelPage(
    "Connect Google | Ambaron",
    "Connect Google",
    `<p class="kt-signin__lead">You sign in at Google, and come back here to allow it. Ambaron asks Google only for your email address.</p>
<a class="btn btn--lg btn--block" href="${escapeHtml(googleAddress)}">Continue to Google</a>
<a class="btn btn--line btn--lg btn--block" href="/account">Back to your account</a>`,
    { signedIn: true },
  );
}
