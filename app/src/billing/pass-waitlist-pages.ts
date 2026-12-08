// The Buying Pass's waitlist pages (docs/pass-waitlist.md): the form, its answers, and the way off
// the list. Every word is fixed here, and every value that is not (the form token, a state's
// name) goes through escapeHtml. No page writes back an address a visitor typed, or says whether
// one was on the list. There is no script: these are private pages (src/site/policy.ts).
//
// The form is the site's page of a statement and a form (askPage in src/site/ask-page.ts): what
// the waitlist is for at the left, the form as a card on a painted panel at the right. Every answer,
// and the way off the list, is the site's notice card (noticePage in src/account/pages.ts).

import { actions, escapeHtml, noticePage } from "../account/pages.js";
import { US_STATES } from "../account/waitlist.js";
import { askPage } from "../site/ask-page.js";
import { ownerPlanNames } from "./plan-names.js";

/** Where the form posts, and where the way off the list is. */
export const PASS_WAITLIST_PATH = "/waitlist";
export const PASS_WAITLIST_LEAVE_PATH = "/waitlist/leave";

/** Who a page is for: a visitor with no session, or a signed-in buyer with the session's form token. */
export type WaitlistViewer = { kind: "visitor" } | { kind: "buyer"; formToken: string };

/** What was wrong with a posted form, each with its one line. */
export type WaitlistProblem = "state" | "email" | "both";

const PROBLEM_LINES: Record<WaitlistProblem, string> = {
  state: "Please choose your state.",
  email: "Please enter your email address, such as name@example.com.",
  both: "Please choose your state and enter your email address, such as name@example.com.",
};

/**
 * What is open to everyone now, as the pages say it: Free and the two owner plans, or Free alone while
 * no plan can be paid for (`paymentsOn` in src/site/settings.ts, which the pricing page reads for
 * the same reason).
 */
function openInEveryState(payments: boolean): string {
  return payments
    ? `Free, ${ownerPlanNames("and")} are open in every state now.`
    : "Free is open in every state now.";
}

function openToYou(payments: boolean): string {
  return payments
    ? `Free, ${ownerPlanNames("and")} are open to you now.`
    : "Free is open to you now.";
}

/** A state's name from its two letters, or undefined when the page does not list it. */
export function stateName(code: string): string | undefined {
  return US_STATES.find(([listed]) => listed === code)?.[1];
}

/** "Georgia", "Georgia and Ohio", "Georgia, Ohio, and Texas". */
function namesInWords(codes: readonly string[]): string {
  const names = codes.map((code) => stateName(code) ?? code);
  if (names.length <= 1) {
    return names.join("");
  }
  if (names.length === 2) {
    return `${names[0]} and ${names[1]}`;
  }
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}

function document(viewer: WaitlistViewer, title: string, heading: string, inner: string): string {
  return noticePage(title, heading, inner, { signedIn: viewer.kind === "buyer" });
}

function tokenField(viewer: WaitlistViewer): string {
  return viewer.kind === "buyer"
    ? `<input type="hidden" name="form" value="${escapeHtml(viewer.formToken)}">\n`
    : "";
}

/**
 * The form. `chosen` is the state a refused form chose, written back when it is a listed one; an
 * address typed is never written back. `listed` is a signed-in buyer's states, shown above the form.
 * `payments` is whether Plus can be paid for.
 */
export function passWaitlistForm(input: {
  viewer: WaitlistViewer;
  payments: boolean;
  listed?: readonly string[];
  problem?: WaitlistProblem;
  chosen?: unknown;
}): string {
  const { viewer } = input;
  const chosen = typeof input.chosen === "string" ? input.chosen : "";
  const options = US_STATES.map(
    ([code, name]) =>
      `<option value="${escapeHtml(code)}"${code === chosen ? " selected" : ""}>${escapeHtml(name)}</option>`,
  ).join("\n");
  const problem = input.problem
    ? `<p class="kt-ask__problem" id="waitlist-problem">${PROBLEM_LINES[input.problem]}</p>\n`
    : "";
  const stateDescribed =
    input.problem === "state" || input.problem === "both"
      ? ' aria-invalid="true" aria-describedby="waitlist-problem"'
      : "";
  const emailDescribed =
    input.problem === "email" || input.problem === "both"
      ? ' aria-invalid="true" aria-describedby="waitlist-problem"'
      : "";
  const listed = input.listed ?? [];
  const already =
    viewer.kind === "buyer" && listed.length > 0
      ? `\n<p class="kt-ask__for">You are on the waitlist for ${escapeHtml(namesInWords(listed))}.</p>`
      : "";
  const email =
    viewer.kind === "visitor"
      ? `<div class="kt-field">
<label for="email">Email address</label>
<input type="email" id="email" name="email" maxlength="254" autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" required placeholder="name@example.com"${emailDescribed}>
</div>
`
      : "";
  // The account's address is used for other things too, so the buyer's line says only where the
  // email goes.
  const used =
    viewer.kind === "visitor"
      ? "Your email address is used only to email you about the Buying Pass in your state."
      : "Ambaron will send that email to the address on your account.";
  return askPage({
    title: "The Buying Pass waitlist | Ambaron",
    ground: "step",
    signedIn: viewer.kind === "buyer",
    statement: `<h1 class="kt-ask__h1">Hear when the Buying Pass opens in your state</h1>
<p class="kt-ask__text">The Buying Pass is for buyers in Florida, and more states follow. Join the waitlist, and Ambaron will email you when it opens in yours.</p>${already}`,
    card: `<form class="kt-ask__form" method="post" action="${PASS_WAITLIST_PATH}">
${tokenField(viewer)}${problem}<div class="kt-field">
<label for="state">Your state</label>
<select id="state" name="state" required${stateDescribed}>
<option value=""></option>
${options}
</select>
</div>
${email}<button class="btn" type="submit">Join the waitlist</button>
</form>
<p class="kt-ask__small">${openInEveryState(input.payments)} ${used} <a class="kt-link" href="${PASS_WAITLIST_LEAVE_PATH}">Leave the waitlist</a></p>`,
  });
}

/** The answer to a join, new or repeat: the same bytes for both. */
export function passWaitlistJoinedPage(
  viewer: WaitlistViewer,
  state: string,
  payments: boolean,
): string {
  // One way onward, so the page is not a dead end: a visitor can start on Free now, and a buyer
  // goes back to their account.
  const onward =
    viewer.kind === "visitor"
      ? '<a class="btn btn--lg btn--block" href="/signup">Get started</a>'
      : '<a class="btn btn--lg btn--block" href="/account">Back to your account</a>';
  return document(
    viewer,
    "You're on the waitlist | Ambaron",
    "You're on the waitlist",
    `<p class="kt-signin__lead">Ambaron will email you when the Buying Pass opens in ${escapeHtml(stateName(state) ?? state)}. ${openToYou(payments)}</p>
${actions(onward)}`,
  );
}

/**
 * The answer past the form's limits. The sign-up form's own page says "sign-ups", and joining the
 * waitlist is not one.
 */
export function passWaitlistLimitPage(viewer: WaitlistViewer): string {
  return document(
    viewer,
    "Try again later | Ambaron",
    "Try again later",
    '<p class="kt-signin__lead">Too many requests have been made for now. Please try again later.</p>',
  );
}

/** The answer when the pass is already on sale in the state chosen: nothing was stored. */
export function passWaitlistOpenPage(viewer: WaitlistViewer, state: string): string {
  const name = escapeHtml(stateName(state) ?? state);
  const how =
    viewer.kind === "visitor"
      ? `To buy it, <a class="kt-link" href="/signup">get started</a>, then ask Ambaron in a text to contact dealers about a car you are watching.`
      : "To buy it, ask Ambaron in a text to contact dealers about a car you are watching.";
  return document(
    viewer,
    "The Buying Pass is open | Ambaron",
    `The Buying Pass is open in ${name}`,
    `<p class="kt-signin__lead">${how}</p>`,
  );
}

/** The way off the list: an address for a visitor, one button for a signed-in buyer. */
export function passWaitlistLeaveForm(viewer: WaitlistViewer, problem?: "email"): string {
  if (viewer.kind === "buyer") {
    return document(
      viewer,
      "Leave the waitlist | Ambaron",
      "Leave the waitlist",
      `<p class="kt-signin__lead">This takes you off the Buying Pass waitlist for every state.</p>
${actions(`<form method="post" action="${PASS_WAITLIST_LEAVE_PATH}">
${tokenField(viewer)}<button class="btn btn--lg btn--block" type="submit">Leave the waitlist</button>
</form>`)}`,
    );
  }
  const error =
    problem === "email"
      ? `<p class="kt-signin__error" id="leave-problem">${PROBLEM_LINES.email}</p>\n`
      : "";
  const described =
    problem === "email" ? ' aria-invalid="true" aria-describedby="leave-problem"' : "";
  return document(
    viewer,
    "Leave the waitlist | Ambaron",
    "Leave the waitlist",
    `<p class="kt-signin__lead">Enter the email address you joined with. It comes off the Buying Pass waitlist for every state.</p>
${actions(`<form method="post" action="${PASS_WAITLIST_LEAVE_PATH}">
${error}<div class="kt-field">
<label for="email">Email address</label>
<input type="email" id="email" name="email" maxlength="254" autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" required placeholder="name@example.com"${described}>
</div>
<button class="btn btn--lg btn--block" type="submit">Leave the waitlist</button>
</form>`)}`,
  );
}

/** The one answer to a leave, whatever was found. It never says whether anything was there. */
export function passWaitlistLeftPage(viewer: WaitlistViewer): string {
  const said =
    viewer.kind === "visitor"
      ? "If that address was on the Buying Pass waitlist, it is off it now."
      : "If you were on the Buying Pass waitlist, you are off it now.";
  return document(viewer, "Done | Ambaron", "Done", `<p class="kt-signin__lead">${said}</p>`);
}
