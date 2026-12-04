// "Check your email": the page where a six-digit code sent by email is typed, and the notices a
// typed code can answer with (docs/account.md, "Signing in by email"). Served by src/http/email.ts
// while signing in by email is on. Its words are the design's (the notes' going-live-email-sign-in-
// research-and-design.md): no company's own page for this step could be read without typing an
// address into it, which the reading tools never do. Where the design has no words for an answer
// (an account that already has another proved address, a closed account), the sentence is the
// plainest that is true, and docs/account.md marks it as ours.
// Private pages like the rest: no script, so the code is one field that a phone's keyboard offers
// the emailed code to (autocomplete="one-time-code"), not six boxes. Its picture draws the code as
// six marks, never digits, so that nothing beside the field looks like the code it asks for.

import { viewPath } from "./account-frame.js";
import { EMAIL_CODE_LIFE_MINUTES } from "./email-codes.js";
import type { EmailIntent } from "./email-types.js";
import { actions, columnPage, escapeHtml, noticePage } from "./pages.js";

/** The Account view, where Verify is and where a verify's pages go back to. */
const ACCOUNT_DETAILS = viewPath("details");

/** Where the code page's forms post: the typed code, and "Send a new code". */
export const EMAIL_CODE_PATH = "/signin/code";
export const EMAIL_CODE_AGAIN_PATH = "/signin/code/again";

export interface EmailCode {
  /** The address the code was sent to, written back only to the browser that asked. */
  email: string;
  /**
   * What the code is for. "signin": the visitor is not signed in, and "Use a different address"
   * goes back to the form. "verify": a signed-in buyer proving the address on their card, so the
   * nav is the signed-in one, both forms carry the session's token, and the way back is the account.
   */
  intent: EmailIntent;
  /** The session's form token: given for "verify", and never for "signin", which has no session. */
  formToken?: string | undefined;
  /** "code": the code typed was not the one sent. */
  problem?: "code" | undefined;
}

export function emailCodePage(input: EmailCode): string {
  const verify = input.intent === "verify";
  const token =
    verify && input.formToken !== undefined
      ? `<input type="hidden" name="form" value="${escapeHtml(input.formToken)}">\n`
      : "";
  const error =
    input.problem === "code"
      ? '<p class="kt-signin__error" id="code-problem">That code did not work. Check the newest email, or send a new code.</p>\n'
      : "";
  const described =
    input.problem === "code" ? ' aria-invalid="true" aria-describedby="code-problem"' : "";
  const back = verify
    ? `<a class="btn btn--line btn--lg btn--block" href="${ACCOUNT_DETAILS}">Back to your account</a>`
    : '<a class="btn btn--line btn--lg btn--block" href="/signup">Use a different address</a>';
  return columnPage({
    title: "Check your email | Ambaron",
    picture: "mail",
    ground: "dawn-code",
    sky: "g-02",
    examples: true,
    signedIn: verify,
    column: `<h1 class="kt-signin__h1">Check your email.</h1>
<p class="kt-signin__lead">We sent a 6-digit code to <span class="kt-signin__address">${escapeHtml(input.email)}</span>.</p>
<form class="kt-signin__form" method="post" action="${EMAIL_CODE_PATH}">
${token}${error}<div class="kt-field">
<label for="code">Code</label>
<input class="kt-signin__code" type="text" id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" minlength="6" maxlength="6" required placeholder="000000"${described}>
</div>
<button class="btn btn--lg btn--block" type="submit">Continue</button>
</form>
<p class="kt-signin__small">The code works once and for ${EMAIL_CODE_LIFE_MINUTES} minutes.</p>
<div class="kt-signin__quiet">
<form method="post" action="${EMAIL_CODE_AGAIN_PATH}">
${token}<button class="btn btn--line btn--lg btn--block" type="submit">Send a new code</button>
</form>
${back}
</div>`,
  });
}

/** The one button back for a signed-in buyer's notice: the Account view, where Verify is. */
function backToAccount(): string {
  return actions(
    `<a class="btn btn--lg btn--block" href="${ACCOUNT_DETAILS}">Back to your account</a>`,
  );
}

/**
 * A code that can no longer be used: expired, used, past its tries, replaced by a newer one, or a
 * cookie that names no request this browser may finish. The design's words. "Start again" goes to
 * the sign-in page; for Verify, whose reader is signed in, the way back is the account.
 */
export function emailCodeOverPage(intent: EmailIntent = "signin"): string {
  const verify = intent === "verify";
  return noticePage(
    "That code can no longer be used | Ambaron",
    "That code can no longer be used",
    `<p class="kt-signin__lead">Codes work once and for ${EMAIL_CODE_LIFE_MINUTES} minutes. Ask for a new one.</p>
${verify ? backToAccount() : actions('<a class="btn btn--lg btn--block" href="/signin">Start again</a>')}`,
    { signedIn: verify },
  );
}

/** Verify: the address already signs in to another buyer's account. The design's words. */
export function emailTakenPage(): string {
  return noticePage(
    "That address already signs in to another account | Ambaron",
    "That address already signs in to another account",
    `<p class="kt-signin__lead">It was not added to this one.</p>
${backToAccount()}`,
    { signedIn: true },
  );
}

/** Verify: the buyer's account already has another proved address, and an account has one. Ours. */
export function emailHasOtherPage(): string {
  return noticePage(
    "That address was not added | Ambaron",
    "That address was not added",
    `<p class="kt-signin__lead">Your account already signs in with a code sent to a different address. An account can have only one.</p>
${backToAccount()}`,
    { signedIn: true },
  );
}

/** The account's buyer is being deleted, so the code signs nobody in. Ours. */
export function emailClosedPage(): string {
  return noticePage(
    "That code did not sign you in | Ambaron",
    "That code did not sign you in",
    `<p class="kt-signin__lead">Nobody was signed in with it.</p>
${actions('<a class="btn btn--lg btn--block" href="/">Back to the home page</a>')}`,
  );
}
