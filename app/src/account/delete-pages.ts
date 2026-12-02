// The pages of "Delete my data" (src/http/account.ts; docs/account.md, "Delete my data"): the page
// before the button, and the panels its routes answer with. Every word is fixed here, and the one
// value written into a page that is not (the session's form token) goes through escapeHtml.
//
// Private pages (src/site/policy.ts): no script, no inline style, nothing from another site. The
// page before the button is drawn as the account page is (site/css/account.css); the panels are the
// sign-in pages' panels, with the signed-in nav while the buyer is signed in. The page that says the
// data is deleted is answered to a browser that is signed out from that moment, so its nav is the
// signed-out one and offers no account.
//
// What the page says the deletion does rests on docs/deletion.md, and says nothing that file does
// not support: the account closed at once with one last text unless the buyer said STOP (rules 3
// and 7), the rows deleted once the payment provider has answered, a Plus subscription cancelled
// with no refund (rule 6), and what is not deleted because code cannot.

import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { PAGE_PATHS } from "../site/parts.js";
import { panelPage } from "./pages.js";
import { LINK_LIFE_MINUTES } from "./service.js";

/** The path of the page before the button, and of its form. */
export const DELETE_PATH = "/account/delete";

/** The path the "Sign in again" panel's form posts to. */
export const DELETE_SIGN_IN_PATH = "/account/delete/sign-in";

/** How long ago a session may have been made for the buyer to delete with it, in minutes. */
export const DELETE_FRESH_MINUTES = 15;

/** The one way back to the account page from a panel. */
const BACK = '<a class="btn btn--lg btn--block" href="/account">Back to your account</a>';

/** The account page's block: one sentence and a plain link to the page before the button. */
export const DELETE_BLOCK_SENTENCE =
  "Deletes your account, your searches and your conversations with Ambaron. You confirm on the next page, and it cannot be undone.";

/** The block for the account page, last on it. It deletes nothing: its button is a link. */
export function deleteBlock(): string {
  return `<section class="kt-account__group" id="delete" aria-labelledby="account-delete">
<h2 class="kt-account__label" id="account-delete">Your data</h2>
<div class="kt-account__card">
<div class="kt-account__row kt-account__row--stack">
<div class="kt-account__text">
<p class="kt-account__name">Delete my data</p>
<p class="kt-account__desc">${DELETE_BLOCK_SENTENCE}</p>
</div>
<span><a class="btn btn--sm kt-account__danger" href="${DELETE_PATH}">Delete my data</a></span>
</div>
</div>
</section>`;
}

/** The sentence under the page's heading. */
export const DELETE_LEAD =
  "This deletes your Ambaron account and everything Ambaron keeps about you. It cannot be undone.";

/**
 * What happens, in order, with the line about the plan chosen by the buyer's own plan. Each says
 * what docs/deletion.md establishes and no more: the door closes at once and the last text is the
 * one thing sent after it, never to a buyer who said STOP (rules 3 and 7); the rows go once the
 * payment provider's customer is gone, which waits for the provider when it cannot be reached
 * (rule 5, "The job, in order"); and deleting that customer cancels every subscription it has,
 * so a Plus still open with the provider is cancelled for a buyer stored on Free too (rule 6).
 */
export const DELETE_HAPPENS_CLOSED =
  "Your account is closed at once, and Ambaron stops answering and texting you. It sends one last text to confirm, unless you have texted STOP.";
export const DELETE_HAPPENS_ROWS =
  "Your texts with Ambaron, your searches, the cars it showed you and what it remembered about you are deleted. This usually takes moments. If the payment provider cannot be reached, it finishes as soon as the provider answers, and your account stays closed meanwhile.";
export const DELETE_HAPPENS_PLUS =
  "Your Plus plan is cancelled with your account. Nothing is refunded for the rest of the month you have paid for.";
export const DELETE_HAPPENS_FREE =
  "You are on Free. If a Plus subscription is still open with the payment provider, it is cancelled too.";

/**
 * What is not deleted, from docs/deletion.md ("What is not deleted, because code cannot", and
 * "What is kept"), so that the privacy policy's list holds nothing the page did not say.
 */
export const DELETE_STAYS =
  "Records that others hold are not deleted: the payment provider's record of any payments, your texts as your phone and the texting provider keep them, and what the AI model provider keeps of Ambaron's requests. Ambaron keeps a one-way hash of your phone number for 30 days. Backups and logs can hold your data for up to 30 days.";

/** The link after it, to the privacy policy's section on deleting. */
export const DELETE_STAYS_LINK = "What stays after a deletion";

/**
 * The id of the page's Confirm group, which the form's action names, as the calculator's form names
 * `#result`: the answer to a wrong word is the page again, and the browser lands on the group with
 * its one red line instead of the top, where on a phone the line would be below the screen.
 */
export const CONFIRM_ANCHOR = "confirm";

/** Said over the field when the word typed was not DELETE. */
export const DELETE_WRONG_WORD = "Nothing was deleted. Type DELETE to confirm.";

export interface DeletePageInput {
  /** The session's form token, which the form carries back. */
  formToken: string;
  /** The buyer's plan as `check` read it, for the line about the plan. */
  plan: "free" | "plus";
  /** Whether the last form came back without the word, so the page says nothing was deleted. */
  wrongWord?: boolean | undefined;
}

/** The page before the button, for a buyer who may be deleted and signed in within the minutes. */
export function deletePage(input: DeletePageInput): string {
  const token = escapeHtml(input.formToken);
  const happens = [
    DELETE_HAPPENS_CLOSED,
    DELETE_HAPPENS_ROWS,
    input.plan === "plus" ? DELETE_HAPPENS_PLUS : DELETE_HAPPENS_FREE,
  ];
  const problem = input.wrongWord
    ? `<p class="kt-account__error" id="confirm-problem">${DELETE_WRONG_WORD}</p>\n`
    : "";
  const described = input.wrongWord
    ? ' aria-invalid="true" aria-describedby="confirm-problem"'
    : "";
  return sitePage({
    title: "Delete my data | Ambaron",
    kind: "private",
    current: "account",
    signedIn: true,
    styles: ["css/account.css"],
    body: `<section class="kt-account" aria-labelledby="delete-title">
<div class="wrap">
<div class="kt-account__col">
<header class="kt-account__head">
<h1 class="h2" id="delete-title">Delete my data</h1>
<p class="kt-account__who">${DELETE_LEAD}</p>
</header>
<section class="kt-account__group" aria-labelledby="delete-happens">
<h2 class="kt-account__label" id="delete-happens">What happens</h2>
<div class="kt-account__card">
<ul class="kt-account__list">
${happens.map((line) => `<li>${escapeHtml(line)}</li>`).join("\n")}
</ul>
</div>
</section>
<section class="kt-account__group" aria-labelledby="delete-stays">
<h2 class="kt-account__label" id="delete-stays">What is not deleted</h2>
<div class="kt-account__card">
<p class="kt-account__foot">${escapeHtml(DELETE_STAYS)} <a class="kt-link" href="${PAGE_PATHS.privacy}#delete">${DELETE_STAYS_LINK}</a></p>
</div>
</section>
<section class="kt-account__group" id="${CONFIRM_ANCHOR}" aria-labelledby="delete-confirm">
<h2 class="kt-account__label" id="delete-confirm">Confirm</h2>
<div class="kt-account__card">
<form class="kt-account__delform" method="post" action="${DELETE_PATH}#${CONFIRM_ANCHOR}">
<input type="hidden" name="form" value="${token}">
${problem}<div class="kt-field">
<label for="confirm-word">Type DELETE to confirm</label>
<input type="text" id="confirm-word" name="confirm" maxlength="40" autocomplete="off" autocapitalize="characters" spellcheck="false" required${described}>
</div>
<div class="kt-account__acts">
<button class="btn btn--sm kt-account__yes" type="submit">Delete everything</button>
<a class="kt-link" href="/account">Keep my account</a>
</div>
</form>
</div>
</section>
</div>
</div>
</section>`,
  });
}

/** One panel for a signed-in buyer, with the signed-in nav. */
function signedInPanel(heading: string, inner: string): string {
  return panelPage(`${heading} | Ambaron`, heading, inner, { signedIn: true });
}

/**
 * The function refused the buyer (`has_pass_rows`): its own sentence (PASS_REFUSAL_TEXT, handed in
 * by the route, which src/app.ts gives it), and the way back.
 */
export function deleteRefusedPage(sentence: string): string {
  return signedInPanel(
    "Delete my data",
    `<p class="kt-signin__lead">${escapeHtml(sentence)}</p>
${BACK}`,
  );
}

/** Said on the panel for a session made too long ago. */
export const FRESH_SIGN_IN_SENTENCE = `Deleting your data needs a sign-in from the last ${DELETE_FRESH_MINUTES} minutes. Ambaron will text a new sign-in link to your phone.`;

/**
 * The session is older than the minutes: one button that asks for a new sign-in link, a POST with
 * the form token, and the way back.
 */
export function freshSignInPage(formToken: string): string {
  return signedInPanel(
    "Sign in again to do this",
    `<p class="kt-signin__lead">${FRESH_SIGN_IN_SENTENCE}</p>
<form method="post" action="${DELETE_SIGN_IN_PATH}">
<input type="hidden" name="form" value="${escapeHtml(formToken)}">
<button class="btn btn--lg btn--block" type="submit">Text me a sign-in link</button>
</form>
<a class="btn btn--line btn--lg btn--block" href="/account">Back to your account</a>`,
  );
}

/**
 * Said once the outbox has recorded the text as sent, or as still on its way or of unknown outcome.
 * It promises nothing of its arrival.
 */
export const LINK_ON_ITS_WAY_SENTENCE = `Ambaron is texting a sign-in link to your phone. It works once and lasts ${LINK_LIFE_MINUTES} minutes. Once it has signed you in, choose Delete my data on your account page again.`;

export function linkOnItsWayPage(): string {
  return signedInPanel(
    "Check your texts",
    `<p class="kt-signin__lead">${LINK_ON_ITS_WAY_SENTENCE}</p>
${BACK}`,
  );
}

/**
 * The texting provider definitely refused the text, or it was ended unsent. The provider refuses
 * every text to a number that has texted STOP until that number texts any other word (AGENTS.md,
 * rule 11), so the panel says how to lift that. Nothing is sent again by itself.
 */
export const LINK_NOT_SENT_SENTENCE =
  "Ambaron could not send the text with your sign-in link. If you have texted STOP to Ambaron, text it any other word first, then try again.";

export function linkNotSentPage(): string {
  return signedInPanel(
    "The text was not sent",
    `<p class="kt-signin__lead">${LINK_NOT_SENT_SENTENCE}</p>
<a class="btn btn--lg btn--block" href="${DELETE_PATH}">Try again</a>
<a class="btn btn--line btn--lg btn--block" href="/account">Back to your account</a>`,
  );
}

/** The chat's limits on links are reached. Its words follow the chat's own line for the same. */
export const LINK_LIMIT_SENTENCE =
  "Ambaron can't send another sign-in link just yet. Use the newest one if it still works, or try again later.";

export function linkLimitPage(): string {
  return signedInPanel(
    "Try again later",
    `<p class="kt-signin__lead">${LINK_LIMIT_SENTENCE}</p>
${BACK}`,
  );
}

/**
 * Asking for the link threw. By then a link may have been recorded, and housekeeping may still send
 * it, so the panel does not say none was sent.
 */
export const LINK_FAILED_SENTENCE =
  "Ambaron could not finish texting a sign-in link just now. If none arrives in a few minutes, try again.";

export function linkFailedPage(): string {
  return signedInPanel(
    "No link yet",
    `<p class="kt-signin__lead">${LINK_FAILED_SENTENCE}</p>
${BACK}`,
  );
}

/** `deleteBuyer` threw: the door's transaction rolled back, and nothing changed. */
export const DELETE_FAILED_SENTENCE =
  "Ambaron could not delete your data just now, and nothing was deleted. Please try again.";

export function deleteFailedPage(): string {
  return signedInPanel(
    "Nothing was deleted",
    `<p class="kt-signin__lead">${DELETE_FAILED_SENTENCE}</p>
<a class="btn btn--lg btn--block" href="${DELETE_PATH}">Try again</a>
<a class="btn btn--line btn--lg btn--block" href="/account">Back to your account</a>`,
  );
}

/** Said when every row of the buyer's is gone, and to a second press in another tab. */
export const DELETED_SENTENCE =
  "Your Ambaron account is closed and your data is deleted. This browser is signed out.";

/** Said when the door is closed and housekeeping finishes the job. */
export const DELETING_SENTENCE =
  "Your Ambaron account is closed, and the rest of your data is being deleted, usually within a few minutes. This browser is signed out.";

/**
 * The page after the button. The browser is signed out from the moment it is answered, so it has
 * the signed-out nav and nothing of the account, and links home. It does not say a last text
 * confirms it: a buyer who said STOP is sent none.
 */
export function deletedPage(state: "deleted" | "under_way"): string {
  const heading = state === "deleted" ? "Your data is deleted" : "Your data is being deleted";
  return panelPage(
    `${heading} | Ambaron`,
    heading,
    `<p class="kt-signin__lead">${state === "deleted" ? DELETED_SENTENCE : DELETING_SENTENCE}</p>
<a class="btn btn--lg btn--block" href="${PAGE_PATHS.home}">Go to the home page</a>`,
  );
}
