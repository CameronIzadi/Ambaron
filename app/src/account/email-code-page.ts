// "Check your email": the page where a six-digit code sent by email is typed. DESIGNED AND NOT
// BUILT: no route serves this page and nothing sends a code. It is here so that the family of
// sign-up and sign-in pages is whole in the new look; the piece that builds email sign-in wires it
// (its design is the notes' going-live-email-sign-in-research-and-design.md) and may change the
// form's addresses and field names, which are placeholders of this file.
// Its words are that design's: no company's own page for this step could be read without typing an
// address into it, which the reading tools never do.
// A private page like the rest: no script, so the code is one field that a phone's keyboard offers
// the emailed code to (autocomplete="one-time-code"), not six boxes.

import { columnPage, escapeHtml } from "./pages.js";

export interface EmailCode {
  /** The address the code was sent to, written back only to the browser that typed it. */
  email: string;
  formToken: string;
  /** "code": the code typed was not the one sent, or is past its ten minutes. */
  problem?: "code" | undefined;
}

export function emailCodePage(input: EmailCode): string {
  const token = `<input type="hidden" name="form" value="${escapeHtml(input.formToken)}">`;
  const error =
    input.problem === "code"
      ? '<p class="kt-signin__error" id="code-problem">That code did not work. Check the newest email, or send a new code.</p>\n'
      : "";
  const described =
    input.problem === "code" ? ' aria-invalid="true" aria-describedby="code-problem"' : "";
  return columnPage({
    title: "Check your email | Ambaron",
    picture: "mail",
    ground: "dawn-code",
    sky: "g-02",
    examples: true,
    column: `<h1 class="kt-signin__h1">Check your email.</h1>
<p class="kt-signin__lead">We sent a 6-digit code to <span class="kt-signin__address">${escapeHtml(input.email)}</span>.</p>
<form class="kt-signin__form" method="post" action="/signup/code">
${token}
${error}<div class="kt-field">
<label for="code">Code</label>
<input class="kt-signin__code" type="text" id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" minlength="6" maxlength="6" required placeholder="000000"${described}>
</div>
<button class="btn btn--lg btn--block" type="submit">Continue</button>
</form>
<p class="kt-signin__small">The code works once and for 10 minutes.</p>
<div class="kt-signin__quiet">
<form method="post" action="/signup/code/again">
${token}
<button class="btn btn--line btn--lg btn--block" type="submit">Send a new code</button>
</form>
<a class="btn btn--line btn--lg btn--block" href="/signup">Use a different address</a>
</div>`,
  });
}
