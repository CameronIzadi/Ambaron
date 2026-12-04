// The buyer's account page: the plan and the month's use of it, the searches Ambaron is watching
// with the cars it has shown, the switch for the use of the buyer's conversations, the account's
// phone and email, and how the buyer signs in. It stands in the account's frame
// (src/account/account-frame.ts), and each part says in its own comment which part of another
// company's product it is drawn after.
//
// A private page (src/site/policy.ts): no script, no inline style, nothing from another site.
// Every word is fixed here, and every value that is not (the number, the email, the address of
// the connected Google account and its id, the searches and the cars, which came from a listings
// provider) goes through escapeHtml. The page is a plain function of its view (src/account/account-view.ts), of what
// billing stored of the buyer's Plus (PlanBilling) and of the buyer's Google account
// (GoogleAccountView). It changes nothing itself: its forms are the switch, signing out, the
// plan's buttons (Get Plus, Cancel Plus, Keep Plus), each a plain POST with the session's form
// token to a route that asks the payment provider (src/http/account.ts), and Disconnect
// (src/http/google.ts), which names the Google account it acts on. "Change card" is a link to the
// card page, and "Connect Google" a link to the start of Google's flow, as the forms' "Continue
// with Google" is. The <details> that opens "Cancel Plus" needs no script.

import type { PlanBilling } from "../billing/plan-management.js";
import { storedStatusMeaning } from "../billing/status.js";
import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { PAGE_PATHS } from "../site/parts.js";
import { DEFAULT_TIMEZONE } from "../timers/settings.js";
import { accountFrame, railIdentity, railLinks } from "./account-frame.js";
import type { AccountFacts, PlanFacts, SearchFacts, ShownCar } from "./account-view.js";
import { deleteBlock } from "./delete-pages.js";
import type { GoogleAccountView } from "./google-types.js";
import { GOOGLE_MARK, GOOGLE_START } from "./pages.js";

export interface AccountView extends AccountFacts {
  /** What every form on the page carries back: the session's form token. */
  formToken: string;
  /** What the payment provider said of the buyer's Plus when last asked, as stored. */
  billing: PlanBilling;
  /**
   * The buyer's Google account, for the Sign-in row and the email's tag: "off" while Google
   * sign-in is off, or when it could not be read. The row is the same whichever way the session
   * the page is drawn for started.
   */
  google: GoogleAccountView;
  /**
   * True when the session the page is drawn for was opened by "Continue with Google" (the route's
   * `!session.byTextedLink`). With a connected Google account the heading line then names the
   * Google address the browser is signed in with, not the phone.
   */
  signedInByGoogle: boolean;
  /**
   * Whether the page ends with "Your data" and its link to the page where the buyer deletes their
   * account. Left out, the block is not drawn: its route is a later piece, and a page must not
   * link to an address nothing answers.
   */
  deleteOffered?: boolean | undefined;
}

/** The answer of planBilling when payments are off: the page offers nothing that needs them. */
export const BILLING_OFF: PlanBilling = {
  connected: false,
  hasProviderCustomer: false,
  status: "none",
  endsAtPeriodEnd: false,
  periodEndsAt: undefined,
  cardForm: false,
  checking: false,
};

/**
 * Said under Plus's line while Stripe retries a failed payment (past_due). The plan stays Plus; the
 * stored period is the unpaid one, so no renewal date is given. With the card form the line ends
 * by saying what fixes it.
 */
export const RETRYING_LINE =
  "Your last payment for Plus failed. Plus stays on while Stripe retries the card, and ends if the retries fail.";
export const RETRYING_LINE_WITH_CARD = `${RETRYING_LINE} To fix it, change the card.`;

/**
 * Said under the plan's line once Stripe has stopped retrying a payment for Plus (unpaid). It says
 * why the plan above reads Free while "Cancel Plus" is offered under it.
 */
export const PAST_DUE_LINE =
  "A payment for Plus failed and Stripe has stopped retrying it, so your account is on Free.";

/**
 * The sentence over "Cancel Plus" for a subscription whose payment is overdue. Stripe's page on
 * cancelling says a cancelled subscription's open invoices have their automatic collection paused,
 * so the buyer is told the payment stops being tried.
 */
export const CANCEL_AT_ONCE_SENTENCE =
  "Plus is cancelled at once, and Stripe stops trying the payment.";

/** Said under the plan's lines while an ask of the provider is owed (PlanBilling.checking). */
export const CHECKING_LINE =
  "Ambaron is checking your plan with Stripe, so this page may be a few minutes behind.";

/** The plan's dates and the controls' sentences, each with its date or in its words without one. */
export function renewsLine(date: string): string {
  return `Renews on ${date}.`;
}

export function endsLine(date: string | undefined): string {
  return date === undefined
    ? "Plus ends at the end of the billing period. After that your account is on Free."
    : `Plus ends on ${date}. After that your account is on Free.`;
}

export function cancelSentence(date: string | undefined): string {
  return `Plus stays on until ${date ?? "the end of the billing period"}. After that your account is on Free. Searches past Free's limit are saved, not deleted.`;
}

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
  "Your messages are kept either way, because they are your conversation and what Ambaron remembers. Turning this off stops the record of how Ambaron worked on them from being written, and keeps your conversations out of anything read to improve Ambaron.";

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

/** The plan's one line, from its own limits: "One saved search, checked once a day". */
function planLine(plan: PlanFacts): string {
  const searches =
    plan.searchesMax === 1
      ? "One saved search"
      : `Up to ${inWords(plan.searchesMax)} saved searches`;
  const line = `${searches}, checked ${checksADay(plan.checksPerDay).toLowerCase()}`;
  return plan.plan === "plus" ? `$${plan.plusPriceDollars} a month. ${line}` : line;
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

/** Get Plus: a form of one button beside the plan's name. */
function pillForm(action: string, words: string, token: string): string {
  return `<form class="kt-account__pillform" method="post" action="${action}">
<input type="hidden" name="form" value="${token}">
<button class="btn kt-account__pill" type="submit">${words}</button>
</form>`;
}

/** "Keep Plus": a form of one button in the row under the tiles, in Change card's style. */
function keepPlusForm(token: string): string {
  return `<form class="kt-account__actform" method="post" action="/account/plan/resume">
<input type="hidden" name="form" value="${token}">
<button class="btn btn--sm" type="submit">Keep Plus</button>
</form>`;
}

/** The plan's controls: the button beside its name, its status lines, its banner, and the row under the tiles. */
interface PlanControls {
  pill: string;
  /** Quiet lines under the plan's line: "Renews on", "Plus ends on". */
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
  // neither Get Plus nor Keep Plus.
  const block = live ? storedStatusMeaning(billing.status).block : "by_plan";
  switch (block) {
    case "retrying":
      // Plus while Stripe retries the card: no "Renews on" (the stored period is the unpaid one).
      return {
        pill: "",
        lines: [],
        failed: changeCard === "" ? RETRYING_LINE : RETRYING_LINE_WITH_CARD,
        // "Change card" is the band's own link here, so the row under the tiles does not repeat it.
        below: cancelBlock("", CANCEL_AT_ONCE_SENTENCE, token, "/account/plan/cancel-now"),
      };
    case "stopped_retrying":
      return {
        pill: "",
        lines: [],
        failed: PAST_DUE_LINE,
        below: cancelBlock("", CANCEL_AT_ONCE_SENTENCE, token, "/account/plan/cancel-now"),
      };
    case "by_plan":
      break;
    default:
      return unhandledBlock(block);
  }
  if (plan.plan !== "plus") {
    return {
      pill: billing.connected
        ? pillForm("/account/plus", "Get Plus", token)
        : `<a class="btn kt-account__pill" href="${PAGE_PATHS.pricing}">See Plus</a>`,
      lines: [],
      below: "",
    };
  }
  if (!live) {
    // Plus with payments off, or with no customer of the provider on record: nothing to press.
    return { pill: "", lines: [], below: "" };
  }
  if (billing.endsAtPeriodEnd) {
    return {
      pill: "",
      lines: [endsLine(date)],
      below: row(`${keepPlusForm(token)}${changeCard === "" ? "" : `\n${changeCard}`}`),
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
 * The row under the tiles with "Change card" (when offered) and "Cancel Plus", which opens its
 * confirmation in place, as the row action of Clerk's account component does (read from its public
 * demo and code on 2026-12-03: the section grows in 250 ms and its card fades in over 375 ms).
 * "Cancel Plus" is a <details> whose summary turns into "Not now" when open (it only closes the box;
 * "Keep Plus" is the resume button's alone), and the card with the sentence and the real button is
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
<summary class="kt-account__textact"><span class="kt-account__when-closed">Cancel Plus</span><span class="kt-account__when-open">Not now</span></summary>
</details>
</div>
<div class="kt-account__confirm">
<form class="kt-account__confirmin" method="post" action="${action}">
<input type="hidden" name="form" value="${token}">
<div class="kt-account__confirmbox">
<p class="kt-account__name">Cancel Plus</p>
<p class="kt-account__desc">${escapeHtml(sentence)}</p>
<span class="kt-account__confirmacts"><button class="btn btn--sm kt-account__yes" type="submit">Cancel Plus</button></span>
</div>
</form>
</div>
</div>`;
}

/**
 * The plan and the month's use of it. The block is after the plan card and usage tiles of Dub's
 * billing page (its public code and the picture on its help page, read 2026-12-03): the plan's
 * name and line with its one button at the right, then a row of tiles, each a label, a large
 * figure and a thin bar that slides in. A failed payment is said in a band at the head of the
 * card, after the "Payment failed" banner in Vercel's public design documentation.
 */
function planGroup(view: AccountView, token: string): string {
  const plan = view.plan;
  const plus = plan.plan === "plus";
  const controls = planControls(view, token);
  // While an ask of the provider is owed, what is stored may be behind, and the page says so.
  const lines =
    view.billing.connected && view.billing.checking
      ? [...controls.lines, CHECKING_LINE]
      : controls.lines;
  const used = plan.textsUsed;
  const allowed = plan.textsAllowed;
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
  // The plan block is the first thing on the page, so a plan route sends the buyer to /account
  // with no fragment. The Buying Pass's block goes after this card once passForAccount is merged:
  // nothing yet.
  return `<section class="kt-account__sec" id="plan" aria-labelledby="account-plan">
<h2 class="kt-account__h" id="account-plan">Plan</h2>
<div class="kt-account__card kt-account__plan">
${failed}<div class="kt-account__planhead">
<div class="kt-account__plantext">
<h3 class="kt-account__planname">${plus ? "Ambaron Plus" : "Ambaron Free"}</h3>
<p class="kt-account__plansub">${escapeHtml(planLine(plan))}</p>
${lines.map((line) => `<p class="kt-account__planline">${escapeHtml(line)}</p>\n`).join("")}</div>
${controls.pill}
</div>
<div class="kt-account__tiles">
<div class="kt-account__tile">
<p class="kt-account__tlabel">Texts this month</p>
<p class="kt-account__fig">${figure(used, allowed)}</p>
<div class="kt-account__bar${used >= allowed && allowed > 0 ? " kt-account__bar--full" : ""}" role="img" aria-label="${used.toLocaleString("en-US")} of ${allowed.toLocaleString("en-US")} texts used this month"><span class="kt-account__w${barStep(used, allowed)}"></span></div>
</div>
<div class="kt-account__tile">
<p class="kt-account__tlabel">Running searches</p>
<p class="kt-account__fig">${figure(plan.searchesRunning, plan.searchesMax)}</p>
<div class="kt-account__bar" role="img" aria-label="${plan.searchesRunning.toLocaleString("en-US")} of ${plan.searchesMax.toLocaleString("en-US")} searches running"><span class="kt-account__w${barStep(plan.searchesRunning, plan.searchesMax)}"></span></div>
</div>
<div class="kt-account__tile">
<p class="kt-account__tlabel">Listing checks</p>
<p class="kt-account__fig kt-account__fig--plain"><b>${checksADay(plan.checksPerDay)}</b></p>
</div>
</div>
<p class="kt-account__note">Alerts are not counted, and reaching the limit does not stop them.</p>
${controls.below}
</div>
</section>`;
}

/**
 * The price against similar cars, drawn: a short scale with its middle marked and one dot, then
 * the card's own words. The dot's place is a class in steps of five, since the page may carry no
 * style attribute.
 */
function againstBlock(against: NonNullable<ShownCar["against"]>): string {
  const step = Math.min(100, Math.max(0, Math.round(against.step / 5) * 5));
  const side = step < 45 ? " kt-account__dot--under" : step > 55 ? " kt-account__dot--over" : "";
  return `<div class="kt-account__against">
<span class="kt-account__scale" aria-hidden="true"><span class="kt-account__dot kt-account__p${step}${side}"></span></span>
<p class="kt-account__carline">${escapeHtml(against.words)}</p>
</div>`;
}

function carItem(car: ShownCar): string {
  const facts =
    car.against === undefined && car.outTheDoor === undefined
      ? ""
      : `<div class="kt-account__carfacts">
${car.against === undefined ? "" : againstBlock(car.against)}
${car.outTheDoor === undefined ? "" : `<p class="kt-account__carline kt-account__otd">${escapeHtml(car.outTheDoor)}</p>`}
</div>`;
  return `<li class="kt-account__car">
<div class="kt-account__cartext">
<p class="kt-account__carname">${escapeHtml(car.name)}</p>
${car.priceAndMiles === undefined ? "" : `<p class="kt-account__price">${escapeHtml(car.priceAndMiles)}</p>`}
${car.town === undefined ? "" : `<p class="kt-account__town">${escapeHtml(car.town)}</p>`}
</div>
${facts}
</li>`;
}

/**
 * One search, a card of its own: what is watched and its state at the head, then the cars shown
 * for it as rows divided by rules, after the entity rows of Vercel's public design documentation
 * (a title and a quiet line at the left, what there is to know at the right).
 */
function searchBlock(search: SearchFacts): string {
  const watching = search.state === "watching";
  // The cars are drawn without their photos: a photo is at the dealer's address on another
  // host, and this page loads nothing from another site.
  const cars =
    search.cars.length > 0
      ? `<ul class="kt-account__cars" aria-label="Cars shown so far">
${search.cars.map(carItem).join("\n")}
</ul>`
      : `<p class="kt-account__empty">${watching ? "No cars shown yet. Ambaron texts you when one is worth a look." : "No cars shown yet."}</p>`;
  return `<div class="kt-account__card kt-account__search">
<div class="kt-account__searchhead">
<div class="kt-account__text">
<p class="kt-account__ask">${escapeHtml(search.title)}</p>
<p class="kt-account__desc">${escapeHtml(search.details)}</p>
</div>
<span class="tagc${watching ? " tagc--good" : ""}">${watching ? "Watching" : "Paused"}</span>
</div>
${cars}
</div>`;
}

/** Said under the list when the buyer keeps more searches than the page lists. */
export function moreSearchesSentence(shown: number, kept: number): string {
  return `This page shows ${shown} of your ${kept} searches, the running ones first.`;
}

function searchesGroup(searches: readonly SearchFacts[], kept: number): string {
  // The page shows searches and never changes them: only the buyer's own text does.
  const more =
    kept > searches.length
      ? `\n<p class="kt-account__foot">${escapeHtml(moreSearchesSentence(searches.length, kept))}</p>`
      : "";
  const inside =
    searches.length === 0
      ? '<div class="kt-account__card"><p class="kt-account__none">No searches yet: text Ambaron the car you want, your budget and your ZIP code.</p></div>'
      : `<div class="kt-account__searches">
${searches.map(searchBlock).join("\n")}
</div>${more}
<p class="kt-account__foot">To change or stop a search, text Ambaron.</p>`;
  return `<section class="kt-account__sec" id="searches" aria-labelledby="account-cars">
<h2 class="kt-account__h" id="account-cars">Cars you asked Ambaron to find</h2>
${inside}
</section>`;
}

/**
 * The switch: a form that posts to /account/improve as it always has, with a submit button
 * drawn as a switch that says its state in a word beside it, as the toggle of GitHub's public
 * design system does (64 by 32 there, the word "On" or "Off" at its side, 80 ms). A screen reader
 * hears what pressing it does.
 */
function privacyGroup(on: boolean, token: string): string {
  // The id is where POST /account/improve sends the buyer back to (IMPROVE_DONE in src/http/account.ts).
  return `<section class="kt-account__sec" id="privacy" aria-labelledby="account-privacy">
<h2 class="kt-account__h" id="account-privacy">Privacy</h2>
<div class="kt-account__card">
<form class="kt-account__switchrow" method="post" action="/account/improve">
<input type="hidden" name="form" value="${token}">
<input type="hidden" name="use" value="${on ? "off" : "on"}">
<div class="kt-account__text">
<p class="kt-account__name" id="improve-name">Use my conversations to improve Ambaron</p>
<p class="kt-account__desc" id="improve-desc">${IMPROVE_SENTENCE}</p>
</div>
<button class="kt-account__switch${on ? " kt-account__switch--on" : ""}" type="submit" aria-describedby="improve-name improve-desc"><span class="sr">${on ? "Turn off" : "Turn on"}</span><span class="kt-account__state" aria-hidden="true">${on ? "On" : "Off"}</span><span class="kt-account__track" aria-hidden="true"><span class="kt-account__thumb"></span></span></button>
</form>
</div>
</section>`;
}

/** The Sign-in card's words for the texted link, the way in every buyer has. */
export const SIGNIN_BY_LINK = "A link texted to your phone";

/** The connected Google account's words, the address escaped by the caller. */
export function googleConnectedLine(email: string): string {
  return `Google (${email}), or a link texted to your phone`;
}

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

/** The marks of the Sign-in card's rows, markup only. */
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
  `<form class="kt-account__actform" method="post" action="/account/google/disconnect">
<input type="hidden" name="form" value="${token}">
<input type="hidden" name="account" value="${escapeHtml(google.id)}">
<button class="btn btn--line btn--sm" type="submit">Disconnect</button>
</form>`,
)}
</div>`;
  }
}

/**
 * How this browser is signed in. Google's address only when Google opened the session and the
 * account the row shows is connected; the masked phone otherwise.
 */
function signedInLine(view: AccountView): string {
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
 * send the buyer back to. The email row has no control: the address cannot be changed here.
 */
function accountGroup(view: AccountView, token: string): string {
  const tag = verifiedByGoogle(view.email, view.google)
    ? '<span class="tagc tagc--good">Verified by Google</span>'
    : '<span class="tagc">Not verified</span>';
  const email =
    view.email === undefined
      ? '<span class="kt-account__value">(no email on file)</span>'
      : `<span class="kt-account__right"><span class="kt-account__value kt-account__email">${escapeHtml(view.email)}</span>${tag}</span>`;
  return `<section class="kt-account__sec" id="account" aria-labelledby="account-account">
<h2 class="kt-account__h" id="account-account">Account</h2>
<div class="kt-account__card">
<div class="kt-account__row">
<p class="kt-account__name">Phone</p>
<span class="kt-account__value kt-account__value--mono">${escapeHtml(view.maskedPhone ?? "(no number on file)")}</span>
</div>
<div class="kt-account__row">
<p class="kt-account__name">Email</p>
${email}
</div>
</div>
<h3 class="kt-account__h3" id="account-signin">Sign-in</h3>
<div class="kt-account__card" id="signin">
<div class="kt-account__way">
${wayRow(PHONE_MARK, "Texted link", SIGNIN_BY_LINK, "")}
</div>
${googleRow(view.google, token)}
<form class="kt-account__way" method="post" action="/signout">
<input type="hidden" name="form" value="${token}">
${wayRow(BROWSER_MARK, "This browser", signedInLine(view), '<button type="submit" class="btn btn--line btn--sm">Sign out</button>')}
</form>
</div>
</section>`;
}

/**
 * Who is signed in, at the head of the side panel: the sign-up address with the masked number
 * under it, or the number alone. The initial is the address's first letter or digit.
 */
function identity(view: AccountView): string {
  const phone = escapeHtml(view.maskedPhone ?? "(no number on file)");
  if (view.email === undefined) {
    return railIdentity({ initial: undefined, first: phone });
  }
  const initial = /[a-z0-9]/i.exec(view.email)?.[0]?.toUpperCase();
  return railIdentity({
    initial: initial === undefined ? undefined : escapeHtml(initial),
    first: `<span class="kt-account__email">${escapeHtml(view.email)}</span>`,
    second: `<span class="kt-account__mono">${phone}</span>`,
  });
}

export function accountPage(view: AccountView): string {
  const token = escapeHtml(view.formToken);
  const withData = view.deleteOffered === true;
  return sitePage({
    title: "Your account | Ambaron",
    kind: "private",
    current: "account",
    signedIn: true,
    styles: ["css/account.css"],
    body: accountFrame({
      titleId: "account-title",
      head: identity(view),
      links: railLinks("", withData),
      main: `<h1 class="kt-account__title" id="account-title">Your account</h1>
${planGroup(view, token)}
${searchesGroup(view.searches, view.searchesKept)}
${privacyGroup(view.improvementOn, token)}
${accountGroup(view, token)}
${withData ? deleteBlock() : ""}`,
    }),
  });
}
