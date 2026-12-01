// The pages the account page's plan routes answer with (src/http/account.ts; docs/account.md, "The
// account page"). Every word is fixed here, and every value that is not (the checkout's address,
// the card set-up's id and secret, the publishable key) goes through escapeHtml.
//
// The panels are private pages built as the sign-in pages' panels are (panelPage), each with one
// button back to the account page. The card page is the one page of the "card" class
// (src/site/policy.ts): it loads Stripe.js from Stripe and site/js/card.js, and shows nothing of
// the buyer's, only what Stripe's fields need and what its form carries back.

import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { STRIPE_JS } from "../site/policy.js";
import { panelPage } from "./pages.js";

/** The one way back from every panel here. */
const BACK = '<a class="btn btn--lg btn--block" href="/account">Back to your account</a>';

function panel(title: string, heading: string, sentence: string): string {
  return panelPage(
    `${title} | Ambaron`,
    heading,
    `<p class="kt-signin__lead">${sentence}</p>
${BACK}`,
  );
}

/**
 * Stripe's checkout page for Plus, offered as a plain link and never as a redirect: Chrome applies
 * the page's form-action to a redirect that follows a form's POST, and the address is Stripe's.
 */
export function checkoutPage(url: string, priceDollars: number): string {
  return panelPage(
    "Ambaron Plus | Ambaron",
    "Ambaron Plus",
    `<p class="kt-signin__lead">$${priceDollars.toLocaleString("en-US")} a month. You pay on Stripe's page, and you can cancel on your account page whenever you like.</p>
<a class="btn btn--lg btn--block" href="${escapeHtml(url)}">Continue to payment</a>
<a class="btn btn--line btn--lg btn--block" href="/account">Back to your account</a>`,
  );
}

export function refusedChangePage(): string {
  return panel(
    "Nothing was changed",
    "Nothing was changed",
    "Stripe, the payment provider, did not accept the change. Your plan is as it was.",
  );
}

export function notReachedPage(): string {
  return panel(
    "Nothing was changed",
    "Nothing was changed",
    "Stripe, the payment provider, could not be reached just now, so your plan is as it was. Please try again in a few minutes.",
  );
}

export function notConfirmedPage(): string {
  return panel(
    "Not confirmed yet",
    "Not confirmed yet",
    "Stripe, the payment provider, has not confirmed the change. Your account page shows your plan as Stripe has it, and it updates by itself once Stripe answers.",
  );
}

export function checkoutFailedPage(): string {
  return panel(
    "Nothing was changed",
    "Nothing was changed",
    "The payment page could not be made just now. Please try again in a few minutes.",
  );
}

export function cardSetupFailedPage(): string {
  return panel(
    "Nothing was changed",
    "Nothing was changed",
    "The card form could not be made just now. Please try again in a few minutes.",
  );
}

export function cardChangedPage(): string {
  return panel("Card changed", "Card changed", "Plus is now charged to the new card.");
}

export function cardNotChangedPage(): string {
  return panel(
    "Nothing was changed",
    "Nothing was changed",
    "The card was not confirmed, so Plus is still charged to the card it was.",
  );
}

export function cardNotConfirmedPage(): string {
  return panel(
    "Not confirmed yet",
    "Not confirmed yet",
    "Ambaron could not confirm the new card with Stripe just now. If Stripe accepted the card, it is applied by itself within a few minutes, and you do not need to enter it again.",
  );
}

/** What the card page is built from: the session's form token and the provider's set-up. */
export interface CardPageInput {
  formToken: string;
  setupId: string;
  clientSecret: string;
  publishableKey: string;
}

/** The sentence the script takes away once Stripe's fields are in the box. */
export const CARD_NEEDS_SCRIPT =
  "The card fields need script, and this is the one page of your account that uses it. If they do not appear, allow script for this page and load it again.";

/**
 * The card page. Stripe's fields are set into #card-fields by card.js, which confirms the set-up
 * with Stripe and then posts this page's own form; the server reads the set-up from Stripe and
 * decides. The page holds nothing of the buyer's: no number, no email, no search, no plan.
 */
export function cardPage(input: CardPageInput): string {
  return sitePage({
    title: "Change your card | Ambaron",
    kind: "card",
    current: "account",
    signedIn: true,
    styles: ["css/account.css"],
    scripts: [STRIPE_JS, "js/card.js"],
    body: `<section class="kt-account" aria-labelledby="card-title">
<div class="wrap">
<div class="kt-account__col">
<header class="kt-account__head">
<h1 class="h2" id="card-title">Change your card</h1>
<p class="kt-account__who">The card fields below are Stripe's. Your card number goes to Stripe and never to Ambaron.</p>
</header>
<div class="kt-account__card">
<div class="kt-account__fieldbox">
<div class="kt-account__fields" id="card-fields" data-key="${escapeHtml(input.publishableKey)}" data-secret="${escapeHtml(input.clientSecret)}">
<p class="kt-account__desc" id="card-needs-script">${CARD_NEEDS_SCRIPT}</p>
</div>
<p class="kt-account__error" id="card-error" role="alert"></p>
</div>
<form class="kt-account__row" id="card-form" method="post" action="/account/card/done">
<input type="hidden" name="form" value="${escapeHtml(input.formToken)}">
<input type="hidden" name="setup" value="${escapeHtml(input.setupId)}">
<span><a class="kt-link" href="/account">Back to your account</a></span>
<span><button class="btn btn--sm" id="card-save" type="submit">Save card</button></span>
</form>
</div>
</div>
</div>
</section>`,
  });
}
