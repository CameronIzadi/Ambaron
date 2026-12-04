// The pages the return from Google answers with when it does not send the browser on
// (docs/account.md, "Signing in with Google"). A press that Google finished signs the browser in
// and goes to /account, or for Connect Google back to the Account view's Sign-in card: those are
// redirects, and these two pages are what is left. Every word is fixed here. Neither names an
// address or says whether any address is known to Ambaron: what Google proved is never written
// into them, and nor is anything of the query Google sent the browser back with. The "Continue
// with Google" links on the two forms, and the "One step left" a signed-in Google account is
// shown, are in src/account/pages.ts.
//
// Each is the centred panel the texted link's pages use (panelPage in src/account/pages.ts), a
// private page with no script and no link off the site.

import { viewPath } from "./account-frame.js";
import { actions, noticePage } from "./pages.js";

/**
 * Nothing was proved, or what was proved could not be used: one page for every cause, which never
 * says which. Answered with 400 (500 when something of ours failed).
 */
export function googleFailedPage(): string {
  return noticePage(
    "Google did not sign you in | Ambaron",
    "Google did not sign you in",
    `<p class="kt-signin__lead">Google sign-in was not finished. You can try again.</p>
${actions(
  '<a class="btn btn--lg btn--block" href="/signin">Sign in</a>',
  '<a class="btn btn--line btn--lg btn--block" href="/signup">Sign up</a>',
)}`,
  );
}

/**
 * Connecting from the Account view, a Google account that is another buyer's. Answered with 409,
 * behind the buyer's session, so its nav is the signed-in one, and its button goes back to the
 * view Connect Google is on.
 */
export function googleTakenPage(): string {
  return noticePage(
    "That Google account is already connected | Ambaron",
    "That Google account is already connected",
    `<p class="kt-signin__lead">It signs in to another Ambaron account, so it was not connected to this one.</p>
${actions(`<a class="btn btn--lg btn--block" href="${viewPath("details")}">Back to your account</a>`)}`,
    { signedIn: true },
  );
}
