// The buyer's account, as three of its four views (the fourth, Cars, is src/account/cars-pages.ts),
// each a page of its own in the account's frame
// (src/account/account-frame.ts): Plan (the plan, the month's use of it, its card, cancel and keep,
// a failed payment, and one line on how a search is started or changed), Account (the phone and
// email, how the buyer signs in, signing out, and the way to Delete my data once its page is
// served) and Privacy (the switch for the use of the buyer's conversations). The list at
// the left opens one view at a time, as the account pages of Stripe's customer portal, Clerk, Dub
// and Notion do; each part says in its own comment which part of another company's product it is
// drawn after. No view lists the buyer's searches or the cars shown for them: those belong to the
// page where the agent is used on the web.
//
// Private pages (src/site/policy.ts): no script, no inline style, nothing from another site.
// Every word is fixed here, and every value that is not (the number, the email, the address of
// the connected Google account and its id) goes through escapeHtml. The plans' names are
// placeholders until Cameron names them (src/billing/plan-names.ts). Each page is a plain function
// of its view (src/account/account-view.ts), of what billing stored of the buyer's plan
// (PlanBilling) and of the buyer's Google account (GoogleAccountView). It changes nothing itself:
// its forms are the switch, signing out, the plan's buttons (the four "Get" buttons, Cancel plan,
// Keep plan), each a plain POST with the session's form token to a route that asks the payment
// provider (src/http/account.ts), and Disconnect (src/http/google.ts), which names the Google
// account it acts on. "Change card" is a link to the card page, and "Connect Google" a link to the
// start of Google's flow, as the forms' "Continue with Google" is. The <details> that opens
// "Cancel plan" needs no script.

import { CHECKOUT_CREDIT_MIN_MINUTES } from "../billing/pass-credit.js";
import type { PlanBilling } from "../billing/plan-management.js";
import { PLAN_NAMES, planName } from "../billing/plan-names.js";
import { OWNER_PLANS, PLAN_TERMS } from "../billing/prices.js";
import { storedStatusMeaning } from "../billing/status.js";
import type { Plan } from "../db/schema.js";
import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { carsRange } from "../site/settings.js";
import { DEFAULT_TIMEZONE } from "../timers/settings.js";
import { type AccountViewId, accountFrame, identityOf } from "./account-frame.js";
import type { AccountFacts, PlanFacts } from "./account-view.js";
import { deleteBlock } from "./delete-pages.js";
import type { GoogleAccountView } from "./google-types.js";
import { GOOGLE_MARK, GOOGLE_START } from "./pages.js";
import { termWords } from "./plan-pages.js";

export interface AccountView extends AccountFacts {
  /** What every form on the page carries back: the session's form token. */
  formToken: string;
  /** What the payment provider said of the buyer's plan when last asked, as stored. */
  billing: PlanBilling;
  /**
   * Whether the owner plan is on sale (OWNER_SALES on, with payments): the Plan view's four "Get"
   * buttons are drawn only then. Off, nothing on the page offers it, and nothing says why.
   */
  ownerSales?: boolean | undefined;
  /**
   * The buyer's Google account, for the Sign-in row and the email's tag: "off" while Google
   * sign-in is off, or when it could not be read. The row is the same whichever way the session
   * the page is drawn for started.
   */
  google: GoogleAccountView;
  /**
   * True when the session the page is drawn for was opened by "Continue with Google" (the route's
   * `session.via === "google"`). With a connected Google account the heading line then names the
   * Google address the browser is signed in with, not the phone.
   */
  signedInByGoogle: boolean;
  /**
   * Signing in by email, given only while it is on (BUYER_MAIL), from Account.signInWaysOf for the
   * session's customer: the address a mailed code proved on the buyer's account (undefined when
   * none is), and whether a mailed code started the session the page is drawn for. Left out, the
   * view is what it was before email sign-in existed, byte for byte.
   */
  mail?: { provedEmail: string | undefined; signedInByEmail: boolean } | undefined;
  /**
   * Whether the Account view ends with "Your data" and its link to the page where the buyer
   * deletes their account (src/account/delete-pages.ts). The route sets it when the deletion was
   * handed to it, as the app always does. Left out, the block is not drawn: a site built without
   * the deletion serves no such page, and a page must not link to an address nothing answers.
   */
  deleteOffered?: boolean | undefined;
  /**
   * True when the buyer may text Ambaron and has no phone yet (src/http/account.ts asks mayTextFor):
   * the Plan view then opens with one row that links to "One step left" (PHONE_STEP_LINK).
   */
  phoneStep?: true | undefined;
}

/** Where the Plan view's phone row links: "One step left" (src/http/account.ts, PHONE_STEP_PATH). */
export const PHONE_STEP_LINK = "/account/phone";

/** The phone row's words, on the Plan view of a buyer who may text and has no phone yet. */
export const PHONE_STEP_NAME = "Connect your phone";
export const PHONE_STEP_LINE =
  "Text Ambaron from your phone and reply YES to connect your number to this account.";

/** The Plan view's phone row: a mark, its name and line, and the link to "One step left". */
function phoneStepRow(): string {
  return `<div class="kt-account__card">
<div class="kt-account__way">
${wayRow(PHONE_MARK, PHONE_STEP_NAME, PHONE_STEP_LINE, `<a class="btn btn--sm" href="${PHONE_STEP_LINK}">Connect</a>`)}
</div>
</div>
`;
}

/** The answer of planBilling when payments are off: the page offers nothing that needs them. */
export const BILLING_OFF: PlanBilling = {
  connected: false,
  hasProviderCustomer: false,
  status: "none",
  endsAtPeriodEnd: false,
  periodEndsAt: undefined,
  term: null,
  cardForm: false,
  checking: false,
};

/**
 * Said under the plan's line while Stripe retries a failed payment (past_due). The plan stays on;
 * the stored period is the unpaid one, so no renewal date is given. With the card form the line
 * ends by saying what fixes it.
 */
export const RETRYING_LINE =
  "Your last payment failed. Your plan stays on while Stripe retries the card, and ends if the retries fail.";
export const RETRYING_LINE_WITH_CARD = `${RETRYING_LINE} To fix it, change the card.`;

/**
 * Said under the plan's line once Stripe has stopped retrying a payment for a plan (unpaid). It
 * says why the plan above reads Free while "Cancel plan" is offered under it.
 */
export const PAST_DUE_LINE =
  "A payment for your plan failed and Stripe has stopped retrying it, so your account is on Free.";

/**
 * The sentence over "Cancel plan" for a subscription whose payment is overdue. Stripe's page on
 * cancelling says a cancelled subscription's open invoices have their automatic collection paused,
 * so the buyer is told the payment stops being tried.
 */
export const CANCEL_AT_ONCE_SENTENCE =
  "Your plan is canceled right away, and Stripe stops trying the payment.";

/** Said under the plan's lines while an ask of the provider is owed (PlanBilling.checking). */
export const CHECKING_LINE =
  "Ambaron is checking your plan with Stripe, so this page might be a few minutes behind.";

/**
 * The one line under the plan card, which says how a search is started or changed: no page of the
 * account lists a search or edits one, and only the buyer's own text does either. Chosen by a
 * count (AccountFacts.searchesKept): the first for a buyer with no search, the second for a buyer
 * with one or more, running, paused or still on its way.
 */
export const NO_SEARCHES_LINE =
  "No searches yet. Text Ambaron the car you want, your budget, and your ZIP code.";
export const CHANGE_SEARCH_LINE = "To change or stop a search, text Ambaron.";
/**
 * The same two lines for a buyer Ambaron does not text, whose searches are kept on the search page
 * (docs/searches.md, "The search on the website"), and the link to that page every buyer is given.
 */
export const NO_SEARCHES_WEB_LINE = "No searches yet. Save the car you want on your searches page.";
/** The words of NO_SEARCHES_WEB_LINE that are the link to the search page, in place of SEARCHES_LINK. */
export const NO_SEARCHES_WEB_LINK_WORDS = "searches page";
export const CHANGE_SEARCH_WEB_LINE = "To change, pause, or stop a search, open your searches.";
export const SEARCHES_LINK = "Your searches";

/** The plan's dates and the controls' sentences, each with its date or in its words without one. */
export function renewsLine(date: string): string {
  return `Renews on ${date}.`;
}

export function endsLine(date: string | undefined): string {
  return date === undefined
    ? "Your plan ends when this billing period does. Then you're on Free."
    : `Your plan ends on ${date}. Then you're on Free.`;
}

export function cancelSentence(date: string | undefined): string {
  return `You keep your plan until ${date ?? "this billing period ends"}. Then you're on Free. Searches past Free's limit are saved, not deleted.`;
}

/** Under the name of a plan the Buying Pass's free quarter gave, with the day it ends. */
export function grantLine(date: string): string {
  return `90 days of ${planName("owner_small")} from your Buying Pass, until ${date}.`;
}

/**
 * Over the button that starts the Buying Pass's free quarter: on a free account, the quarter
 * itself; for a buyer who pays, what comes off the next payment.
 */
export function creditLine(input: { date: string; paidCents: number | undefined }): string {
  const offer = `Your Buying Pass comes with 90 days of ${planName("owner_small")}.`;
  return input.paidCents === undefined
    ? `${offer} Start them anytime before ${input.date}.`
    : `${offer} Start them anytime until ${input.date}, and ${dollars(input.paidCents)} comes off your next bill.`;
}

/** Cents as the page writes dollars: "$30", "$1,250". */
function dollars(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US")}`;
}

/**
 * Over the "Get" buttons of a Free buyer whose Buying Pass credit a checkout made now would carry
 * (docs/billing.md, "The free quarter with a Buying Pass"): the credit as money off the first bill,
 * and that it is the same 90 days.
 */
export function creditCheckoutLine(cents: number): string {
  return `Or choose a plan and ${dollars(cents)} from your Buying Pass comes off your first bill. That uses your 90 days of ${planName("owner_small")}.`;
}

/** Over the redeem button while the credit is set aside for a checkout the buyer opened. */
export function creditHeldLine(cents: number): string {
  return `Your ${dollars(cents)} from the Buying Pass is set aside for the checkout you opened. If you start your 90 days of ${planName("owner_small")} here instead, that checkout is canceled.`;
}

/** Under the plan once the credit came off its first bill, through that first billing period. */
export function creditUsedLine(cents: number): string {
  return `${dollars(cents)} from your Buying Pass came off your first bill.`;
}

/**
 * For a buyer whose last payment failed (the subscription is `past_due` or `unpaid`): the quarter
 * waits, and the card is changed first. No button.
 */
export function creditCardFirstLine(date: string): string {
  return `Your Buying Pass comes with 90 days of ${planName("owner_small")}, yours to start until ${date}. Your last payment didn't go through, so change your card first, then start them here.`;
}

/** For a buyer who pays and whose plan is set to end: the quarter waits. */
export function creditWaitsLine(date: string): string {
  return `Your Buying Pass comes with 90 days of ${planName("owner_small")}, yours to start until ${date}. Keep your plan and they come off your next bill, or start them here once your plan ends.`;
}

/** While a free quarter for a buyer who pays is being put on their next payment. */
export const CREDIT_PENDING_LINE = `Ambaron is adding your 90 days of ${planName("owner_small")} from the Buying Pass. Once that's confirmed, they come off your next bill.`;

/**
 * Over the four "Get" buttons for a buyer whose plan came with a Buying Pass and ends far enough off
 * for the checkout to put the first payment there (CHECKOUT_TRIAL_MIN_HOURS in
 * src/billing/service.ts): what was decided with Stripe's `trial_end`, which only the plan the grant
 * covers is given, and that the larger plan is charged at once.
 */
export function firstPaymentLine(date: string, creditCents?: number): string {
  const small = planName("owner_small");
  const household = planName("owner_household");
  const first = `If you choose ${small} now, your first payment is on ${date}, when your 90 days of ${small} end.`;
  // A second pass's credit, which a checkout for the larger plan carries, and one for the smaller
  // plan beside its trial does not.
  return creditCents === undefined
    ? `${first} ${household} is charged in full when you choose it, and your 90 days of ${small} don't come off it.`
    : `${first} If you choose ${household}, it's charged when you choose it, and ${dollars(creditCents)} from your Buying Pass comes off its first bill.`;
}

/** How far off a grant's end must be for the page to say the first payment falls there, in hours. */
export const FIRST_PAYMENT_AT_GRANT_END_HOURS = 72;

/**
 * A date as the buyer reads it: "December 28", on the buyer's own clock, with the year only when it
 * is not this year there ("January 3, 2028"). A timezone the formatter does not know is read as the
 * default one, as the month's count would be.
 */
export function planDate(at: Date, now: Date, timezone: string): string {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  } catch {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: DEFAULT_TIMEZONE,
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  }
  const parts = (instant: Date) => {
    const all = format.formatToParts(instant);
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      all.find((one) => one.type === type)?.value ?? "";
    return { year: part("year"), monthDay: `${part("month")} ${part("day")}` };
  };
  const when = parts(at);
  return when.year === parts(now).year ? when.monthDay : `${when.monthDay}, ${when.year}`;
}

/** The sentence beside the switch (docs/account.md, rule 8). */
export const IMPROVE_SENTENCE =
  "Your messages are kept either way, because they're your conversation and what Ambaron remembers. Turning this off stops Ambaron from keeping a record of how it worked on them, and keeps your conversations out of anything read to improve Ambaron.";

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight"];

/** "one", "five"; a number past the list in digits. */
function inWords(count: number): string {
  return NUMBER_WORDS[count] ?? count.toLocaleString("en-US");
}

/** "Once a day", "Twice a day", "3 times a day". */
function checksADay(count: number): string {
  if (count === 1) {
    return "Once a day";
  }
  return count === 2 ? "Twice a day" : `${count.toLocaleString("en-US")} times a day`;
}

/**
 * The plan's one line. A plan that covers cars says what it is for and, when it is paid for, its
 * price: "For one or two vehicles. $30 every 3 months." Free keeps its limits: "One saved search,
 * checked once a day", the searches being what Free's card sets apart.
 */
function planLine(plan: PlanFacts, term: PlanBilling["term"]): string {
  if (plan.carsCovered === 0) {
    const searches =
      plan.searchesMax === 1
        ? "One saved search"
        : `Up to ${inWords(plan.searchesMax)} saved searches`;
    return `${searches}, checked ${checksADay(plan.checksPerDay).toLowerCase()}`;
  }
  const forCars = `For ${carsRange(plan.carsFrom, plan.carsCovered)}.`;
  const paidFor = plan.stored === plan.plan && plan.plan !== "free" && plan.plan !== "fleet";
  if (!paidFor || term === null || plan.plan === "free" || plan.plan === "fleet") {
    return forCars;
  }
  return `${forCars} $${plan.prices[plan.plan][term].toLocaleString("en-US")} ${termWords(term)}.`;
}

/** Under the vehicles' count on a plan that covers some: "Plus covers 2 vehicles". None on Free. */
function coveredNote(plan: PlanFacts): string {
  if (plan.carsCovered === 0) {
    return "";
  }
  const cars = `${plan.carsCovered.toLocaleString("en-US")} ${plan.carsCovered === 1 ? "vehicle" : "vehicles"}`;
  return `<p class="kt-account__tnote">${escapeHtml(`${planName(plan.plan)} covers ${cars}`)}</p>\n`;
}

/** The plan's name as the card's heading, bare: "Free", "Plus". */
export function planHeading(plan: Plan): string {
  return planName(plan);
}

/**
 * How full the bar is, in steps of five: the classes in site/css/account.css, since a private
 * page may carry no style attribute. Empty only at none, and full only at the allowance or past
 * it, so the bar never says the month is used up when it is not.
 */
export function barStep(used: number, allowed: number): number {
  if (used <= 0) {
    return 0;
  }
  if (allowed <= 0 || used >= allowed) {
    return 100;
  }
  return Math.min(95, Math.max(5, Math.round((used / allowed) * 20) * 5));
}

/** A tile's figure: the count large, then what it is out of. */
function figure(used: number, of: number): string {
  return `<b>${used.toLocaleString("en-US")}</b> of ${of.toLocaleString("en-US")}`;
}

/**
 * The four "Get" buttons: one form each, which names its plan and term, posted with the session's
 * form token to the route that makes the checkout. Drawn in the row under the tiles, the row the
 * plan's other buttons are in, with a sentence over them when the first payment waits for the end
 * of a plan that came with a Buying Pass.
 */
function getPlanForms(view: AccountView, token: string): string {
  const plan = view.plan;
  const grantEnd = plan.grantEndsAt;
  const firstAtGrantEnd =
    grantEnd !== undefined &&
    grantEnd.getTime() - view.now.getTime() > FIRST_PAYMENT_AT_GRANT_END_HOURS * 3_600_000;
  const cents = attachableCreditCents(view);
  const words = firstAtGrantEnd
    ? firstPaymentLine(planDate(grantEnd, view.now, view.timezone), cents)
    : cents === undefined
      ? undefined
      : creditCheckoutLine(cents);
  const sentence =
    words === undefined
      ? ""
      : `<p class="kt-account__desc">${escapeHtml(words)}</p>
`;
  // One row a plan, its two terms side by side from the left, so each row reads as one plan's choice.
  const rows = OWNER_PLANS.map((owner) => {
    const forms = PLAN_TERMS.map(
      (term) => `<form class="kt-account__actform" method="post" action="/account/plan/checkout">
<input type="hidden" name="form" value="${token}">
<input type="hidden" name="plan" value="${owner}">
<input type="hidden" name="term" value="${term}">
<button class="${owner === "owner_small" && term === "quarter" && !startOffered(view) ? "btn btn--sm" : "btn btn--line btn--sm"}" type="submit">${escapeHtml(`Get ${PLAN_NAMES.plans[owner]}, $${plan.prices[owner][term].toLocaleString("en-US")} ${termWords(term)}`)}</button>
</form>`,
    );
    return `<div class="kt-account__acts kt-account__acts--plan">
${forms.join("\n")}
</div>`;
  });
  return `<div class="kt-account__manage">
${sentence}${rows.join("\n")}
</div>`;
}

/**
 * The Buying Pass credit's amount in cents when a checkout made now would carry its coupon, as
 * `creditForCheckout` in src/billing/pass-credit.ts picks it: one open to redeem, set aside for no
 * checkout, and lapsing more than CHECKOUT_CREDIT_MIN_MINUTES from now. Undefined otherwise.
 */
function attachableCreditCents(view: AccountView): number | undefined {
  const credit = view.plan.credit;
  if (
    credit.kind !== "open" ||
    !view.billing.connected ||
    view.billing.creditHeld === true ||
    credit.lapsesAt.getTime() - view.now.getTime() <= CHECKOUT_CREDIT_MIN_MINUTES * 60_000
  ) {
    return undefined;
  }
  return view.plan.prices.owner_small.quarter * 100;
}

/**
 * The Buying Pass's free quarter: a sentence and one button that starts it, posted with the
 * session's form token. A buyer who pays and whose plan is set to end is told the quarter waits,
 * with no button; one being put on the next payment is told so. Nothing when there is none.
 */
/**
 * Whether the Plan view offers "Start 90 days of Plus": an open credit, no failed payment, and not
 * a paid plan set to end (creditBlock's own tests). When it is offered it is the view's one solid
 * button, and every "Get" button is outline.
 */
function startOffered(view: AccountView): boolean {
  if (view.plan.credit.kind !== "open") {
    return false;
  }
  if (
    view.billing.connected &&
    (view.billing.status === "past_due" || view.billing.status === "unpaid")
  ) {
    return false;
  }
  return !(view.plan.stored !== "free" && view.billing.endsAtPeriodEnd);
}

function creditBlock(view: AccountView, token: string): string {
  const credit = view.plan.credit;
  if (credit.kind === "none") {
    return "";
  }
  if (credit.kind === "pending") {
    return `
<div class="kt-account__manage">
<p class="kt-account__desc">${escapeHtml(CREDIT_PENDING_LINE)}</p>
</div>`;
  }
  const date = planDate(credit.lapsesAt, view.now, view.timezone);
  const paying = view.plan.stored !== "free";
  // As the redeem refuses (src/billing/pass-credit.ts): a failed payment comes first.
  if (
    view.billing.connected &&
    (view.billing.status === "past_due" || view.billing.status === "unpaid")
  ) {
    return `
<div class="kt-account__manage">
<p class="kt-account__desc">${escapeHtml(creditCardFirstLine(date))}</p>
</div>`;
  }
  if (paying && view.billing.endsAtPeriodEnd) {
    return `
<div class="kt-account__manage">
<p class="kt-account__desc">${escapeHtml(creditWaitsLine(date))}</p>
</div>`;
  }
  // Set aside for a checkout the buyer opened: said so, and the button still starts the 90 days,
  // expiring that checkout first, so one credit is never used twice (src/billing/pass-credit.ts;
  // test/billing-credit-checkout.test.ts).
  const line = view.billing.creditHeld
    ? creditHeldLine(view.plan.prices.owner_small.quarter * 100)
    : creditLine({
        date,
        paidCents: paying ? view.plan.prices.owner_small.quarter * 100 : undefined,
      });
  return `
<div class="kt-account__manage">
<p class="kt-account__desc">${escapeHtml(line)}</p>
<div class="kt-account__acts">
<form class="kt-account__actform" method="post" action="/account/plan/free-quarter">
<input type="hidden" name="form" value="${token}">
<button class="btn btn--sm" type="submit">Start 90 days of ${escapeHtml(planName("owner_small"))}</button>
</form>
</div>
</div>`;
}

/** "Keep plan": a form of one button in the row under the tiles, the row's one filled button. */
function keepPlanForm(token: string): string {
  return `<form class="kt-account__actform" method="post" action="/account/plan/resume">
<input type="hidden" name="form" value="${token}">
<button class="btn btn--sm" type="submit">Keep plan</button>
</form>`;
}

/** The plan's controls: the button beside its name, its status lines, its banner, and the row under the tiles. */
interface PlanControls {
  pill: string;
  /** Quiet lines under the plan's line: "Renews on", "Your plan ends on". */
  lines: string[];
  /** A failed payment: the sentence said in the band at the head of the card. */
  failed?: string;
  below: string;
}

/** The mark of the failed-payment band, markup only. */
const WARNING_MARK =
  '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.2 17.6 16.4H2.4L10 3.2z"/><path d="M10 8.4v3.6"/><path d="M10 14.2v.1"/></svg>';

/**
 * What the plan block offers, from the stored plan and what the provider said when last asked. The
 * page never decides a plan: every button posts to a route that asks the provider, and the page the
 * buyer comes back to shows what is stored.
 */
function planControls(view: AccountView, token: string): PlanControls {
  const { plan, billing } = view;
  const live = billing.connected && billing.hasProviderCustomer;
  // A stored end that has passed says nothing true about the period now: it is read as no date,
  // until the provider is asked again.
  const date =
    billing.periodEndsAt === undefined || billing.periodEndsAt.getTime() <= view.now.getTime()
      ? undefined
      : planDate(billing.periodEndsAt, view.now, view.timezone);
  const changeCard =
    live && billing.cardForm
      ? '<a class="btn btn--line btn--sm" href="/account/card">Change card</a>'
      : "";
  const row = (inside: string) =>
    inside === ""
      ? ""
      : `<div class="kt-account__manage">
<div class="kt-account__acts">
${inside}
</div>
</div>`;

  // What the stored state means comes first whatever plan is stored (src/billing/status.ts): a
  // payment the provider may still collect is changed by card or cancelled at once, and is offered
  // neither a "Get" button nor Keep plan.
  const block = live ? storedStatusMeaning(billing.status).block : "by_plan";
  switch (block) {
    case "retrying":
      // A plan while Stripe retries the card: no "Renews on" (the stored period is the unpaid one).
      return {
        pill: "",
        lines: [],
        failed: changeCard === "" ? RETRYING_LINE : RETRYING_LINE_WITH_CARD,
        // The row under the tiles is the one every state of a plan has: "Change card", then
        // "Cancel plan". The band's own link is the same way to the card page, beside the sentence.
        below: cancelBlock(changeCard, CANCEL_AT_ONCE_SENTENCE, token, "/account/plan/cancel-now"),
      };
    case "stopped_retrying":
      return {
        pill: "",
        lines: [],
        failed: PAST_DUE_LINE,
        below: cancelBlock(changeCard, CANCEL_AT_ONCE_SENTENCE, token, "/account/plan/cancel-now"),
      };
    case "by_plan":
      break;
    default:
      return unhandledBlock(block);
  }
  // A plan that came with a Buying Pass, and no plan paid for: its end, and the "Get" buttons
  // while the owner plan is on sale.
  const grantLines =
    plan.grantEndsAt === undefined
      ? []
      : [grantLine(planDate(plan.grantEndsAt, view.now, view.timezone))];
  if (plan.stored === "free") {
    return {
      pill: "",
      lines: grantLines,
      below: billing.connected && view.ownerSales ? getPlanForms(view, token) : "",
    };
  }
  if (!live) {
    // A plan with payments off, or with no customer of the provider on record: nothing to press.
    return { pill: "", lines: [], below: "" };
  }
  if (billing.endsAtPeriodEnd) {
    return {
      pill: "",
      lines: [endsLine(date)],
      below: row(`${keepPlanForm(token)}${changeCard === "" ? "" : `\n${changeCard}`}`),
    };
  }
  // Renewing.
  return {
    pill: "",
    lines: date === undefined ? [] : [renewsLine(date)],
    below: cancelBlock(changeCard, cancelSentence(date), token, "/account/plan/cancel"),
  };
}

function unhandledBlock(block: never): never {
  throw new Error(`the account page draws no plan block for ${String(block)}`);
}

/**
 * The row under the tiles with "Change card" (when offered) and "Cancel plan", which opens its
 * confirmation in place, as the row action of Clerk's account component does (read from its public
 * demo and code on 2026-12-03: the section grows in 250 ms and its card fades in over 375 ms).
 * "Cancel plan" is a <details> whose summary turns into "Not now" when open (it only closes the box;
 * "Keep plan" is the resume button's alone), and the card with the sentence and the real button is
 * shown under the row, so it works with no script. Where a browser cannot read :has() the card
 * stays shown. `action` says which cancel the form was shown for: a renewing plan's
 * (/account/plan/cancel, at the period's end) or an overdue one's (/account/plan/cancel-now), so
 * a form sent after the state changed never does the other.
 */
function cancelBlock(
  changeCard: string,
  sentence: string,
  token: string,
  action: "/account/plan/cancel" | "/account/plan/cancel-now",
): string {
  return `<div class="kt-account__manage kt-account__end">
<div class="kt-account__acts">
${changeCard}${changeCard === "" ? "" : "\n"}<details class="kt-account__cancel">
<summary class="kt-account__textact"><span class="kt-account__when-closed">Cancel plan</span><span class="kt-account__when-open">Not now</span></summary>
</details>
</div>
<div class="kt-account__confirm">
<form class="kt-account__confirmin" method="post" action="${action}">
<input type="hidden" name="form" value="${token}">
<div class="kt-account__confirmbox">
<p class="kt-account__name">Cancel plan</p>
<p class="kt-account__desc">${escapeHtml(sentence)}</p>
<span class="kt-account__confirmacts"><button class="btn btn--sm kt-account__yes" type="submit">Cancel plan</button></span>
</div>
</form>
</div>
</div>`;
}

/**
 * The row under the tiles and the Buying Pass's block. On Free the credit's block comes first, so
 * the sentence over the "Get" buttons ("Or choose a plan ...") follows the one that offers the 90
 * days; with a plan, the plan's own row comes first.
 */
function belowAndCredit(view: AccountView, below: string, token: string): string {
  const credit = creditBlock(view, token);
  return view.plan.stored === "free"
    ? `${credit}${credit === "" || below === "" ? "" : "\n"}${below}`
    : `${below}${credit}`;
}

/**
 * Whether the line that the credit came off the first bill is shown: the buyer pays for a plan, and
 * the credit was used at its checkout less than one term of the plan ago, so the line is read through
 * the first billing period and not after it.
 */
function creditUsedNow(view: AccountView): boolean {
  const usedAt = view.plan.creditUsedAt;
  if (usedAt === undefined || view.plan.stored === "free") {
    return false;
  }
  const until = new Date(usedAt);
  until.setUTCMonth(until.getUTCMonth() + (view.billing.term === "year" ? 12 : 3));
  return until.getTime() > view.now.getTime();
}

/**
 * The plan and the month's use of it. The block is after the plan card and usage tiles of Dub's
 * billing page (its public code and the picture on its help page, read 2026-12-03): the plan's
 * name and line with its one button at the right, then a row of tiles, each a label, a large
 * figure and a thin bar that slides in. The bar is one colour whether or not it is full: in Dub's
 * code nothing recolours a full bar, and a full bar here is often the ordinary state (one search
 * of one on Free). A failed payment is said in a band at the head of the card, after the "Payment
 * failed" banner in Vercel's public design documentation.
 */
function planGroup(view: AccountView, token: string): string {
  const plan = view.plan;
  const controls = planControls(view, token);
  // While an ask of the provider is owed, what is stored may be behind, and the page says so.
  const used = creditUsedNow(view)
    ? [creditUsedLine(view.plan.prices.owner_small.quarter * 100)]
    : [];
  const lines =
    view.billing.connected && view.billing.checking
      ? [...controls.lines, ...used, CHECKING_LINE]
      : [...controls.lines, ...used];
  const textsUsed = plan.textsUsed;
  const allowed = plan.textsAllowed;
  // The texts' tile is for a buyer who may text: the free plan is on the website and by email.
  const texts = plan.texting
    ? `<div class="kt-account__tile">
<p class="kt-account__tlabel">Texts this month</p>
<p class="kt-account__fig">${figure(textsUsed, allowed)}</p>
<div class="kt-account__bar" role="img" aria-label="${textsUsed.toLocaleString("en-US")} of ${allowed.toLocaleString("en-US")} texts used this month"><span class="kt-account__w${barStep(textsUsed, allowed)}"></span></div>
</div>
`
    : "";
  const live = view.billing.connected && view.billing.hasProviderCustomer;
  const failed =
    controls.failed === undefined
      ? ""
      : `<div class="kt-account__alert" role="status">
${WARNING_MARK}
<p>${escapeHtml(controls.failed)}</p>
${live && view.billing.cardForm ? '<a class="kt-account__alertact" href="/account/card">Change card</a>' : ""}
</div>
`;
  // The plan is the first view, at /account itself, so a plan route sends the buyer to /account
  // with no fragment. The Buying Pass's block goes after this card once passForAccount is merged:
  // nothing yet.
  return `<div class="kt-account__card kt-account__plan" id="plan">
${failed}<div class="kt-account__planhead">
<div class="kt-account__plantext">
<h2 class="kt-account__planname">${escapeHtml(planHeading(plan.plan))}</h2>
<p class="kt-account__plansub">${escapeHtml(planLine(plan, view.billing.term))}</p>
${lines.map((line) => `<p class="kt-account__planline">${escapeHtml(line)}</p>\n`).join("")}</div>
${controls.pill}
</div>
<div class="kt-account__tiles${texts === "" ? "" : " kt-account__tiles--four"}">
<div class="kt-account__tile">
<p class="kt-account__tlabel">Vehicles</p>
<p class="kt-account__fig">${figure(plan.carsUsed, plan.carsMax)}</p>
<div class="kt-account__bar" role="img" aria-label="${plan.carsUsed.toLocaleString("en-US")} of ${plan.carsMax.toLocaleString("en-US")} vehicles"><span class="kt-account__w${barStep(plan.carsUsed, plan.carsMax)}"></span></div>
${coveredNote(plan)}</div>
${texts}<div class="kt-account__tile">
<p class="kt-account__tlabel">Running searches</p>
<p class="kt-account__fig">${figure(plan.searchesRunning, plan.searchesMax)}</p>
<div class="kt-account__bar" role="img" aria-label="${plan.searchesRunning.toLocaleString("en-US")} of ${plan.searchesMax.toLocaleString("en-US")} searches running"><span class="kt-account__w${barStep(plan.searchesRunning, plan.searchesMax)}"></span></div>
</div>
<div class="kt-account__tile">
<p class="kt-account__tlabel">Listing checks</p>
<p class="kt-account__fig kt-account__fig--plain"><b>${checksADay(plan.checksPerDay)}</b></p>
</div>
</div>
${plan.texting ? `<p class="kt-account__note">Alerts don't count, and reaching the limit doesn't stop them.</p>\n` : ""}${belowAndCredit(view, controls.below, token)}
</div>
${searchLines(plan.texting, view.searchesKept)}`;
}

/**
 * The lines under the plan card. A buyer Ambaron does not text and who has no search is pointed to
 * the search page inside the sentence, its words the link; every other buyer gets their line and
 * the separate link to that page.
 */
function searchLines(texting: boolean, searchesKept: number): string {
  const link = (words: string) => `<a class="kt-link" href="/account/search">${words}</a>`;
  if (!texting && searchesKept === 0) {
    return `<p class="kt-account__under">${NO_SEARCHES_WEB_LINE.replace(NO_SEARCHES_WEB_LINK_WORDS, link(NO_SEARCHES_WEB_LINK_WORDS))}</p>`;
  }
  const line = texting
    ? searchesKept === 0
      ? NO_SEARCHES_LINE
      : CHANGE_SEARCH_LINE
    : CHANGE_SEARCH_WEB_LINE;
  return `<p class="kt-account__under">${line}</p>
<p class="kt-account__under">${link(SEARCHES_LINK)}</p>`;
}

/**
 * The switch: a form that posts to /account/improve as it always has, with a submit button
 * drawn as a switch that says its state in a word beside it, as the toggle of GitHub's public
 * design system does (64 by 32 there, the word "On" or "Off" at its side, 80 ms). A screen reader
 * hears what pressing it does.
 */
function privacyGroup(on: boolean, token: string): string {
  // POST /account/improve sends the buyer back to this view (IMPROVE_DONE in src/http/account.ts).
  return `<div class="kt-account__card">
<form class="kt-account__switchrow" method="post" action="/account/improve">
<input type="hidden" name="form" value="${token}">
<input type="hidden" name="use" value="${on ? "off" : "on"}">
<div class="kt-account__text">
<p class="kt-account__name" id="improve-name">Use my conversations to improve Ambaron</p>
<p class="kt-account__desc" id="improve-desc">${IMPROVE_SENTENCE}</p>
</div>
<button class="kt-account__switch${on ? " kt-account__switch--on" : ""}" type="submit" aria-describedby="improve-name improve-desc"><span class="sr">${on ? "Turn off" : "Turn on"}</span><span class="kt-account__state" aria-hidden="true">${on ? "On" : "Off"}</span><span class="kt-account__track" aria-hidden="true"><span class="kt-account__thumb"></span></span></button>
</form>
</div>`;
}

/** The Sign-in card's words for the texted link, the way in every buyer has. */
export const SIGNIN_BY_LINK = "A link texted to your phone";

/**
 * Whether the email is shown "Verified by Google", worked out when the page is read and stored
 * nowhere: exactly when the buyer has a connected Google account, Google is authoritative for its
 * address, and that address is the card's, compared without regard to case. Nothing writes the
 * card's own email_verified for this, and the page does not read it.
 */
export function verifiedByGoogle(email: string | undefined, google: GoogleAccountView): boolean {
  return (
    email !== undefined &&
    google.state === "connected" &&
    google.authoritative &&
    google.email.toLowerCase() === email.toLowerCase()
  );
}

/**
 * Whether the email is shown "Verified": exactly when a mailed code proved an address on the
 * buyer's account and it is the card's, compared without regard to case. Worked out when the page
 * is read; nothing writes the card's email_verified for it.
 */
export function verifiedByCode(
  email: string | undefined,
  provedEmail: string | undefined,
): boolean {
  return (
    email !== undefined &&
    provedEmail !== undefined &&
    provedEmail.toLowerCase() === email.toLowerCase()
  );
}

/** Where the Email row's Verify posts (src/http/email.ts). */
export const EMAIL_VERIFY_PATH = "/account/email/verify";

/** The marks of the Sign-in card's rows, markup only. */
const MAIL_MARK =
  '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.6" y="4.4" width="14.8" height="11.2" rx="2.2"/><path d="m3.2 5.4 6.8 5.2 6.8-5.2"/></svg>';
const PHONE_MARK =
  '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.6" y="2.4" width="8.8" height="15.2" rx="2.2"/><path d="M9 14.8h2"/></svg>';
const BROWSER_MARK =
  '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.6" y="4" width="14.8" height="12" rx="2.4"/><path d="M2.6 7.6h14.8"/></svg>';

/** One row of the Sign-in card: a mark, a name with a quiet line under it, and at most one control. */
function wayRow(mark: string, name: string, line: string, control: string): string {
  return `<span class="kt-account__mark" aria-hidden="true">${mark}</span>
<div class="kt-account__text">
<p class="kt-account__name">${name}</p>
<p class="kt-account__desc">${line}</p>
</div>
${control}`;
}

/**
 * The Google row, by the buyer's Google account (GoogleAccountView, read as the owner through
 * Account.googleAccountOf for the session's customer); none while Google sign-in is off. The
 * address is data, escaped, and wraps inside its line. Connect Google is a link, not a form: it
 * only starts Google's flow, and nothing is tied until Google proves the account and the start's
 * own session finishes it. Disconnect names the account the page showed, so a form drawn for one
 * account never acts on another.
 */
function googleRow(google: GoogleAccountView, token: string): string {
  switch (google.state) {
    case "off":
      return "";
    case "none":
      return `<div class="kt-account__way">
${wayRow(GOOGLE_MARK, "Google", "Not connected", `<a class="btn btn--line btn--sm" href="${GOOGLE_START.connect}">Connect Google</a>`)}
</div>`;
    case "connected":
      return `<div class="kt-account__way">
${wayRow(
  GOOGLE_MARK,
  "Google",
  `<span class="kt-account__email">${escapeHtml(google.email)}</span>`,
  // No Disconnect when Google is the only way into the account: no phone, no proved address.
  google.onlyWayIn === true
    ? ""
    : `<form class="kt-account__actform" method="post" action="/account/google/disconnect">
<input type="hidden" name="form" value="${token}">
<input type="hidden" name="account" value="${escapeHtml(google.id)}">
<button class="btn btn--line btn--sm" type="submit">Disconnect</button>
</form>`,
)}
</div>`;
  }
}

/**
 * How this browser is signed in. The proved address when a mailed code opened the session; Google's
 * address when Google opened it and the account the row shows is connected; the masked phone
 * otherwise.
 */
function signedInLine(view: AccountView): string {
  if (view.mail?.signedInByEmail === true && view.mail.provedEmail !== undefined) {
    return `Signed in as <span class="kt-account__email">${escapeHtml(view.mail.provedEmail)}</span>`;
  }
  if (view.signedInByGoogle && view.google.state === "connected") {
    return `Signed in with Google as <span class="kt-account__email">${escapeHtml(view.google.email)}</span>`;
  }
  return `Signed in as <span class="kt-account__mono">${escapeHtml(view.maskedPhone ?? "(no number on file)")}</span>`;
}

/**
 * The account's phone and email as rows of a name, a value and its tag, after the rows of Clerk's
 * account component (a fixed column of names, then the value with a small grey tag beside it), and
 * under them the ways in as a card of their own, after the rows of WorkOS's account widgets as its
 * documentation pictures them (a mark, a name with a quiet line, one button at the right; the
 * session's own row with Sign out). The Sign-in card carries `id="signin"`, where the Google routes
 * send the buyer back to on this view. The address cannot be changed here. While signing in by
 * email is on (`view.mail`), an address the app has not proved has one control, Verify, which mails
 * a code to it; "Verified" is said only of an address a code proved, and "Verified by Google" only
 * by verifiedByGoogle's rule.
 */
function accountGroup(view: AccountView, token: string): string {
  const mail = view.mail;
  const byCode = mail !== undefined && verifiedByCode(view.email, mail.provedEmail);
  const byGoogle = !byCode && verifiedByGoogle(view.email, view.google);
  // Not offered when the account already has another proved address: an account holds one, so
  // the code would only answer "has_other".
  const verify = mail !== undefined && mail.provedEmail === undefined && !byGoogle;
  const tag = byCode
    ? '<span class="tagc tagc--good">Verified</span>'
    : byGoogle
      ? '<span class="tagc tagc--good">Verified by Google</span>'
      : '<span class="tagc">Not verified</span>';
  const value = `<span class="kt-account__value kt-account__email">${escapeHtml(view.email ?? "")}</span>${tag}`;
  // A form is not allowed inside a span, so the row's right side is a div when it holds Verify.
  const email =
    view.email === undefined
      ? '<span class="kt-account__value">(no email on file)</span>'
      : verify
        ? `<div class="kt-account__right">${value}<form class="kt-account__actform" method="post" action="${EMAIL_VERIFY_PATH}">
<input type="hidden" name="form" value="${token}">
<button class="btn btn--line btn--sm" type="submit">Verify</button>
</form></div>`
        : `<span class="kt-account__right">${value}</span>`;
  // The way a mailed code signs in, first among the ways, only with an address it proved.
  const byMail =
    mail?.provedEmail === undefined
      ? ""
      : `<div class="kt-account__way">
${wayRow(MAIL_MARK, "Emailed code", `A code sent to <span class="kt-account__email">${escapeHtml(mail.provedEmail)}</span>`, "")}
</div>
`;
  // The texted link is a way in only for a buyer with a phone.
  const texted =
    view.maskedPhone === undefined
      ? ""
      : `<div class="kt-account__way">
${wayRow(PHONE_MARK, "Texted link", SIGNIN_BY_LINK, "")}
</div>
`;
  return `<div class="kt-account__card">
<div class="kt-account__row">
<p class="kt-account__name">Phone</p>
<span class="kt-account__value kt-account__value--mono">${escapeHtml(view.maskedPhone ?? "(no number on file)")}</span>
</div>
<div class="kt-account__row">
<p class="kt-account__name">Email</p>
${email}
</div>
</div>
<section class="kt-account__sec" aria-labelledby="account-signin">
<h2 class="kt-account__h" id="account-signin">Sign-in</h2>
<div class="kt-account__card" id="signin">
${byMail}${texted}${googleRow(view.google, token)}
<form class="kt-account__way" method="post" action="/signout">
<input type="hidden" name="form" value="${token}">
${wayRow(BROWSER_MARK, "This browser", signedInLine(view), '<button type="submit" class="btn btn--line btn--sm">Sign out</button>')}
</form>
</div>
</section>`;
}

/** One view of the account, in the frame, with the list's item for it marked. */
function viewPage(
  view: AccountView,
  current: AccountViewId,
  title: string,
  heading: string,
  main: string,
): string {
  return sitePage({
    title: `${title} | Ambaron`,
    kind: "private",
    current: "account",
    signedIn: true,
    styles: ["css/account.css"],
    body: accountFrame({
      titleId: "account-title",
      head: identityOf(view),
      current,
      main: `<h1 class="kt-account__title" id="account-title">${heading}</h1>
<div class="kt-account__view">
${main}
</div>`,
    }),
  });
}

/**
 * The Plan view, at /account: the first view, where texts and emails send a buyer and where every
 * route of the plan sends them back.
 */
export function accountPage(view: AccountView): string {
  const token = escapeHtml(view.formToken);
  const phone = view.phoneStep === true ? phoneStepRow() : "";
  return viewPage(view, "plan", "Your plan", "Plan", `${phone}${planGroup(view, token)}`);
}

/**
 * The Account view, at /account/details: the phone and email, how the buyer signs in, signing
 * out, and last the way to Delete my data, where the account pages of Clerk, Dub, Notion, Figma
 * and Fireflies each put theirs.
 */
export function accountDetailsPage(view: AccountView): string {
  const token = escapeHtml(view.formToken);
  return viewPage(
    view,
    "details",
    "Your account",
    "Account",
    `${accountGroup(view, token)}${view.deleteOffered === true ? `\n${deleteBlock()}` : ""}`,
  );
}

/** The Privacy view, at /account/privacy: the switch for the use of the buyer's conversations. */
export function accountPrivacyPage(view: AccountView): string {
  const token = escapeHtml(view.formToken);
  return viewPage(
    view,
    "privacy",
    "Privacy settings",
    "Privacy",
    privacyGroup(view.improvementOn, token),
  );
}
