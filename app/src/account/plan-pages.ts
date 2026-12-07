// The pages the account page's plan routes answer with (src/http/account.ts; docs/account.md, "The
// account page"). Every word is fixed here, and every value that is not (the checkout's address,
// the card set-up's id and secret, the publishable key) goes through escapeHtml.
//
// The answers are private pages drawn as the site's notice is (noticePage in src/account/pages.ts):
// one card in the foreground with a heading, one sentence and its buttons, with the signed-in nav.
// A card that says in large words what happened, one line under it and one button back is what
// Descript shows after a cancellation, seen only in the picture on its help page (2026-12-03).
// The card page is the one page of the "card" class (src/site/policy.ts): it loads Stripe.js from
// Stripe and site/js/card.js, and shows nothing of the buyer's, only what Stripe's fields need and
// what its form carries back. It stands in the account's frame, with its heading, Stripe's fields
// and one wide button in a column, after the "Add payment method" page of Stripe's customer portal
// (its public demo, read 2026-12-03).
//
// A panel says only what the route knows: whether a request to change anything was sent, and what
// the provider answered. It never says the plan is as it was, since billing asks the provider
// again after every request and the account page shows what it last reported.

import { planName } from "../billing/plan-names.js";
import type { PlanTerm } from "../billing/prices.js";
import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { STRIPE_JS } from "../site/policy.js";
import { accountFrame, backTo } from "./account-frame.js";
import { actions, noticePage } from "./pages.js";

/** The one way back from every panel here. */
const BACK = '<a class="btn btn--lg btn--block" href="/account">Back to your account</a>';

/**
 * One answer, a card in the foreground: the site's notice (src/account/pages.ts) for a buyer who
 * is signed in. Every page here is answered behind a session, so the nav shows Account, as the
 * account page and the card page do, and never "Log in" or "Get started". `heading` is fixed
 * words; `inner` is written as given, and its caller escapes every value in it.
 */
function signedInPanel(title: string, heading: string, inner: string): string {
  return noticePage(title, heading, inner, { signedIn: true });
}

/** A panel whose page title follows its heading. */
function panel(heading: string, sentence: string): string {
  return signedInPanel(
    `${heading} | Ambaron`,
    heading,
    `<p class="kt-signin__lead">${sentence}</p>
${actions(BACK)}`,
  );
}

/**
 * What the checkout panel says of the plan and its price: "$30 every 3 months" or "$90 a year",
 * then, for a checkout whose first payment waits for the end of a granted plan, when it is taken;
 * or, for a checkout of a larger plan during a grant (`chargedDuringGrant`), that the grant does not
 * cover it and the first payment is taken at once. A checkout that carries the Buying Pass credit
 * (`creditDollars`) says instead what comes off the first bill and what is paid today and after
 * (docs/billing.md, "The free quarter with a Buying Pass").
 */
export function checkoutLead(input: {
  priceDollars: number;
  term: PlanTerm;
  firstPaymentOn?: string | undefined;
  chargedDuringGrant?: boolean | undefined;
  creditDollars?: number | undefined;
}): string {
  const price = `$${input.priceDollars.toLocaleString("en-US")} ${termWords(input.term)}`;
  if (input.creditDollars !== undefined) {
    const credit = `$${input.creditDollars.toLocaleString("en-US")}`;
    const today = Math.max(0, input.priceDollars - input.creditDollars);
    const cancel = "You can cancel anytime on your account page.";
    // The first bill is all of it: no day is said, since Stripe gives none before the payment.
    if (today === 0) {
      return `${credit} from your Buying Pass covers your first ${input.term === "quarter" ? "3 months" : "year"}. Stripe asks for your card now. You'll pay ${price} after that. ${cancel}`;
    }
    return `${credit} from your Buying Pass comes off your first bill. You'll pay $${today.toLocaleString("en-US")} today, then ${price}. ${cancel}`;
  }
  const first =
    input.firstPaymentOn !== undefined
      ? ` Your first payment is on ${input.firstPaymentOn}, when your 90 days from the Buying Pass end.`
      : input.chargedDuringGrant
        ? ` Your 90 days from the Buying Pass cover ${planName("owner_small")} only, so you pay for this plan now.`
        : "";
  return `${price}.${first} You'll pay on Stripe's page, and you can cancel anytime on your account page.`;
}

/** "every 3 months" or "a year": a quarterly plan renews every 3 calendar months. */
export function termWords(term: PlanTerm): string {
  return term === "quarter" ? "every 3 months" : "a year";
}

/**
 * Stripe's checkout page for a plan, offered as a plain link and never as a redirect: Chrome
 * applies the page's form-action to a redirect that follows a form's POST, and the address is
 * Stripe's.
 */
export function checkoutPage(
  url: string,
  input: {
    name: string;
    priceDollars: number;
    term: PlanTerm;
    firstPaymentOn?: string | undefined;
    chargedDuringGrant?: boolean | undefined;
    creditDollars?: number | undefined;
  },
): string {
  return signedInPanel(
    `${input.name} | Ambaron`,
    input.name,
    `<p class="kt-signin__lead">${escapeHtml(checkoutLead(input))}</p>
${actions(
  `<a class="btn btn--lg btn--block" href="${escapeHtml(url)}">Continue to payment</a>`,
  '<a class="btn btn--line btn--lg btn--block" href="/account">Back to your account</a>',
)}`,
  );
}

/** The provider answered a cancel or a resume and refused it ("refused"). */
export function refusedChangePage(): string {
  return panel(
    "Your plan was not changed",
    "Stripe, the payment provider, did not accept the change. Your account page shows your plan as Stripe last reported it.",
  );
}

/**
 * A cancel or a resume for which no request to change anything was sent ("not_reached"): Stripe
 * could not be asked, its answer was passed by a later ask, or another change was being sent. It
 * says only what is known, that nothing was sent.
 */
export function notReachedPage(): string {
  return panel(
    "Your plan was not changed",
    "No change was sent to Stripe, the payment provider. Check your account page, and try again in a few minutes if it is not as you want it.",
  );
}

/**
 * A cancel or a resume whose request may have gone to the provider and whose outcome is not known:
 * "not_confirmed", and any throw in those two routes, since by then a request may have been sent.
 */
export function notConfirmedPage(): string {
  return panel(
    "Not confirmed yet",
    "Ambaron could not confirm the change with Stripe, the payment provider. Your account page shows your plan as Stripe last reported it, and it is updated when Stripe answers.",
  );
}

/** A plan's checkout made no page the buyer can be sent to. It says nothing of what the provider holds. */
export function checkoutFailedPage(): string {
  return panel(
    "The payment page did not open",
    "Ambaron could not open the payment page just now. Please try again in a few minutes.",
  );
}

/** The card page could not be shown. It says nothing of what the provider holds. */
export function cardSetupFailedPage(): string {
  return panel(
    "The card form did not open",
    "Ambaron could not open the card form just now. Please try again in a few minutes.",
  );
}

/**
 * The provider says the subscription's card is this set-up's: from the card page's form, or from
 * the card page loaded again after Stripe took the card ("saved"). That a charge went through, or
 * that an overdue payment was paid, is not known here, and is not said.
 */
export function cardChangedPage(): string {
  return panel(
    "Card saved",
    "Stripe saved the new card, and your plan is charged to it from now on.",
  );
}

/** The set-up was not finished, or was refused: this request saved nothing for the plan. */
export function cardNotChangedPage(): string {
  return panel(
    "The card was not changed",
    "This card was not saved for your plan. To change the card, open the card page again.",
  );
}

/**
 * Whether the card was applied is not known: the provider could not be read, did not answer, or is
 * still confirming the set-up; another change of the buyer's held the claim; and any throw in the
 * route. Also the card page's answer when it was loaded again while the last set-up is still being
 * confirmed or could not be applied now ("pending"). Stripe's own delivery about the set-up
 * applies it (the webhook), once it reaches the app.
 */
export function cardNotConfirmedPage(): string {
  return panel(
    "Not confirmed yet",
    "Ambaron could not confirm the new card with Stripe just now. If Stripe accepted it, Ambaron applies it when Stripe's confirmation arrives, and you do not need to enter it again.",
  );
}

/** What the card page is built from: the session's form token and the provider's set-up. */
export interface CardPageInput {
  formToken: string;
  setupId: string;
  clientSecret: string;
  publishableKey: string;
}

/**
 * The sentence the script takes away once Stripe's fields say they are ready, or replaces with
 * card.js's own sentence when they could not load.
 */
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
    body: accountFrame({
      titleId: "card-title",
      // Nothing of the buyer's is shown on the card page (docs/site.md), so the panel has no head.
      head: "",
      main: `<div class="kt-account__sub">
${backTo("plan")}
<h1 class="kt-account__title" id="card-title">Change your card</h1>
<p class="kt-account__lead">The card fields below are Stripe's. Your card number goes to Stripe and never to Ambaron.</p>
<div class="kt-account__cardform">
<div class="kt-account__fieldbox">
<div class="kt-account__fields" id="card-fields" data-key="${escapeHtml(input.publishableKey)}" data-secret="${escapeHtml(input.clientSecret)}">
<p class="kt-account__desc" id="card-needs-script">${CARD_NEEDS_SCRIPT}</p>
</div>
<p class="kt-account__error" id="card-error" role="alert"></p>
</div>
<form id="card-form" method="post" action="/account/card/done">
<input type="hidden" name="form" value="${escapeHtml(input.formToken)}">
<input type="hidden" name="setup" value="${escapeHtml(input.setupId)}">
<button class="btn btn--lg btn--block" id="card-save" type="submit" disabled>Save card</button>
</form>
</div>
</div>`,
    }),
  });
}
