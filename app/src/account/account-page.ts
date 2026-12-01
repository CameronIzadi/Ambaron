// The buyer's account page, as the design draws it (prototypes/build-17/account.html): the plan
// and the month's use of it, the searches Ambaron is watching with the cars it has shown, the
// switch for the use of the buyer's conversations, and the account's phone and email.
//
// A private page (src/site/policy.ts): no script, no inline style, nothing from another site.
// Every word is fixed here, and every value that is not (the number, the email, the address of a
// Google link, the searches and the cars, which came from a listings provider) goes through
// escapeHtml. The page is a plain function of its view (src/account/account-view.ts), of what
// billing stored of the buyer's Plus (PlanBilling) and of the buyer's Google link (GoogleLinkView).
// It changes nothing itself: its forms are the switch, signing out, the plan's buttons (Get Plus,
// Cancel Plus, Keep Plus), each a plain POST with the session's form token to a route that asks the
// payment provider (src/http/account.ts), and the Google link's Connect Google, Allow, Remove and
// Disconnect (src/http/google.ts), each naming the link it acts on. "Change card" is a link to the
// card page. The <details> that opens "Cancel Plus" needs no script.

import type { PlanBilling } from "../billing/plan-management.js";
import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { PAGE_PATHS } from "../site/parts.js";
import { DEFAULT_TIMEZONE } from "../timers/settings.js";
import type { AccountFacts, PlanFacts, SearchFacts, ShownCar } from "./account-view.js";
import type { GoogleLinkView } from "./google-types.js";

export interface AccountView extends AccountFacts {
  /** What every form on the page carries back: the session's form token. */
  formToken: string;
  /** What the payment provider said of the buyer's Plus when last asked, as stored. */
  billing: PlanBilling;
  /**
   * The buyer's Google link, for the Sign-in row and the email's tag: "off" while Google sign-in is
   * off, or when the link could not be read.
   */
  google: GoogleLinkView;
  /**
   * True when "Continue with Google" started the session the page is drawn for. Such a session
   * may not allow a Google link, so a pending one is shown with no Allow button.
   */
  googleSession: boolean;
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
 * The provider's words for a subscription whose payment is overdue and which it may still collect.
 * Such a subscription gives no Plus, and is cancelled at once by its own form, which posts to
 * /account/plan/cancel-now (PlanManagement.cancelNow).
 */
const OVERDUE = new Set(["past_due", "unpaid"]);

/**
 * Said under the plan's line while the provider reports a payment for Plus as overdue. It says why
 * the plan above reads Free while "Cancel Plus" is offered under it.
 */
export const PAST_DUE_LINE =
  "Stripe reports that a payment for Plus is overdue, so your account is on Free until it goes through.";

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

function figure(used: number, of: number): string {
  return `<b>${used.toLocaleString("en-US")}</b> of ${of.toLocaleString("en-US")}`;
}

/** A form of one button drawn as the pill beside the plan's name: Get Plus, the design's one pill. */
function pillForm(action: string, words: string, token: string): string {
  return `<form class="kt-account__pillform" method="post" action="${action}">
<input type="hidden" name="form" value="${token}">
<button class="kt-account__pill" type="submit">${words}</button>
</form>`;
}

/** "Keep Plus": a form of one button in the row under the panel, in Change card's style. */
function keepPlusForm(token: string): string {
  return `<form class="kt-account__actform" method="post" action="/account/plan/resume">
<input type="hidden" name="form" value="${token}">
<button class="btn btn--line btn--sm" type="submit">Keep Plus</button>
</form>`;
}

/** A line under the plan's line, and whether it is set in the page's ordinary ink. */
interface PlanLine {
  words: string;
  ink?: boolean;
}

/** The plan's controls: the pill beside its name, its status lines, and the row under the panel. */
interface PlanControls {
  pill: string;
  lines: PlanLine[];
  below: string;
}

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

  // An overdue payment comes first whatever plan is stored: the provider may still collect it, so
  // the buyer can change the card or cancel, and is offered neither Get Plus nor Keep Plus.
  if (live && OVERDUE.has(billing.status)) {
    return {
      pill: "",
      lines: [{ words: PAST_DUE_LINE, ink: true }],
      below: cancelBlock(changeCard, CANCEL_AT_ONCE_SENTENCE, token, "/account/plan/cancel-now"),
    };
  }
  if (plan.plan !== "plus") {
    return {
      pill: billing.connected
        ? pillForm("/account/plus", "Get Plus", token)
        : `<a class="kt-account__pill" href="${PAGE_PATHS.pricing}">See Plus</a>`,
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
      lines: [{ words: endsLine(date) }],
      below: row(`${keepPlusForm(token)}${changeCard === "" ? "" : `\n${changeCard}`}`),
    };
  }
  // Renewing.
  return {
    pill: "",
    lines: date === undefined ? [] : [{ words: renewsLine(date) }],
    below: cancelBlock(changeCard, cancelSentence(date), token, "/account/plan/cancel"),
  };
}

/**
 * The row under the panel with "Change card" (when offered) and "Cancel Plus". "Cancel Plus" is the
 * design's delete block: a <details> whose summary turns into "Not now" when open (it only closes
 * the box; "Keep Plus" is the resume button's alone), with the sentence and the real button shown
 * under the row, so it works with no script. Where a browser cannot read :has() the sentence and
 * the button stay shown. `action` says which cancel the form was shown for: a renewing plan's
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
<summary class="btn btn--sm kt-account__danger"><span class="kt-account__when-closed">Cancel Plus</span><span class="kt-account__when-open">Not now</span></summary>
</details>
</div>
<form class="kt-account__confirm" method="post" action="${action}">
<input type="hidden" name="form" value="${token}">
<p class="kt-account__desc">${escapeHtml(sentence)}</p>
<span><button class="btn btn--sm kt-account__yes" type="submit">Cancel Plus</button></span>
</form>
</div>`;
}

function planGroup(view: AccountView, token: string): string {
  const plan = view.plan;
  const plus = plan.plan === "plus";
  const controls = planControls(view, token);
  // While an ask of the provider is owed, what is stored may be behind, and the page says so.
  const lines: PlanLine[] =
    view.billing.connected && view.billing.checking
      ? [...controls.lines, { words: CHECKING_LINE }]
      : controls.lines;
  const used = plan.textsUsed;
  const allowed = plan.textsAllowed;
  // The plan block is the first thing on the page, so a plan route sends the buyer to /account
  // with no fragment; nothing points at the id. The Buying Pass's block goes after the panel once
  // passForAccount is merged: nothing yet.
  return `<section class="kt-account__group" id="plan" aria-labelledby="account-plan">
<h2 class="kt-account__label" id="account-plan">Plan</h2>
<div class="kt-account__card">
<div class="kt-account__plan">
<div class="kt-account__planhead">
<h3 class="kt-account__planname">${plus ? "Ambaron Plus" : "Ambaron Free"}</h3>
${controls.pill}
</div>
<p class="kt-account__plansub">${escapeHtml(planLine(plan))}</p>
${lines.map((line) => `<p class="kt-account__plansub${line.ink ? " kt-account__plansub--ink" : ""}">${escapeHtml(line.words)}</p>\n`).join("")}<div class="kt-account__panel">
<div class="kt-account__usage">
<div class="kt-account__usehead">
<span>Texts this month</span>
<span class="kt-account__fig">${figure(used, allowed)}</span>
</div>
<div class="kt-account__bar" role="img" aria-label="${used.toLocaleString("en-US")} of ${allowed.toLocaleString("en-US")} texts used this month"><span class="kt-account__w${barStep(used, allowed)}"></span></div>
<p class="kt-account__note">Alerts are not counted, and reaching the limit does not stop them.</p>
</div>
<div class="kt-account__prow">
<span>Running searches</span>
<span class="kt-account__fig">${figure(plan.searchesRunning, plan.searchesMax)}</span>
</div>
<div class="kt-account__prow">
<span>Listing checks</span>
<span class="kt-account__fig kt-account__fig--plain">${checksADay(plan.checksPerDay)}</span>
</div>
</div>
${controls.below}
</div>
</div>
</section>`;
}

function carItem(car: ShownCar): string {
  return `<li class="kt-account__car">
<p class="kt-account__carname">${escapeHtml(car.name)}</p>
${car.priceAndMiles === undefined ? "" : `<p class="kt-account__price">${escapeHtml(car.priceAndMiles)}</p>`}
${car.town === undefined ? "" : `<p class="kt-account__town">${escapeHtml(car.town)}</p>`}
</li>`;
}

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
  return `<div class="kt-account__search">
<div class="kt-account__searchhead">
<p class="kt-account__ask">${escapeHtml(search.title)}</p>
<span class="tagc">${watching ? "Watching" : "Paused"}</span>
</div>
<p class="kt-account__desc">${escapeHtml(search.details)}</p>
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
      ? '<p class="kt-account__none">No searches yet: text Ambaron the car you want, your budget and your ZIP code.</p>'
      : `${searches.map(searchBlock).join("\n")}${more}
<p class="kt-account__foot">To change or stop a search, text Ambaron.</p>`;
  return `<section class="kt-account__group" aria-labelledby="account-cars">
<h2 class="kt-account__label" id="account-cars">Cars you asked Ambaron to find</h2>
<div class="kt-account__card">
${inside}
</div>
</section>`;
}

/**
 * The switch: a form that posts to /account/improve as it always has, with a submit button
 * drawn as the design's switch. A screen reader hears what pressing it does.
 */
function privacyGroup(on: boolean, token: string): string {
  // The id is where POST /account/improve sends the buyer back to (IMPROVE_DONE in src/http/account.ts).
  return `<section class="kt-account__group" id="privacy" aria-labelledby="account-privacy">
<h2 class="kt-account__label" id="account-privacy">Privacy</h2>
<div class="kt-account__card">
<form class="kt-account__row kt-account__row--switch" method="post" action="/account/improve">
<input type="hidden" name="form" value="${token}">
<input type="hidden" name="use" value="${on ? "off" : "on"}">
<div class="kt-account__text">
<p class="kt-account__name" id="improve-name">Use my conversations to improve Ambaron</p>
<p class="kt-account__desc" id="improve-desc">${IMPROVE_SENTENCE}</p>
</div>
<button class="kt-account__switch${on ? " kt-account__switch--on" : ""}" type="submit" aria-describedby="improve-name improve-desc"><span class="sr">${on ? "Turn off" : "Turn on"}</span><span class="kt-account__track" aria-hidden="true"><span class="kt-account__thumb"></span></span></button>
</form>
</div>
</section>`;
}

/** The Sign-in row's words while Google sign-in is off or not connected. */
export const SIGNIN_BY_LINK = "A link texted to your phone";

/** The pending link's first sentence, the address escaped by the caller. */
export function googlePendingSentence(email: string): string {
  return `Google sign-in as ${email} is waiting for you to allow it.`;
}
/** The pending link's second sentence, in a session a texted link started. */
export const GOOGLE_ALLOW_WARNING =
  "Allow it only if that Google account is yours. Anyone who can sign in to it will be able to sign in here.";
/** The pending link's second sentence in a session Google started, which may not allow it. */
export const GOOGLE_ALLOW_BY_TEXT = "To allow it, sign in with a link texted to your phone.";

/** The allowed link's words, the address escaped by the caller. */
export function googleAllowedLine(email: string): string {
  return `Google (${email}), or a link texted to your phone`;
}

/**
 * Whether the email is shown "Verified by Google", worked out when the page is read and stored
 * nowhere: exactly when the buyer's Google link is allowed, Google is authoritative for the
 * link's address, and that address is the card's, compared without regard to case. Nothing
 * writes the card's own email_verified for this, and the page does not read it.
 */
export function verifiedByGoogle(email: string | undefined, google: GoogleLinkView): boolean {
  return (
    email !== undefined &&
    google.state === "allowed" &&
    google.authoritative &&
    google.email.toLowerCase() === email.toLowerCase()
  );
}

/**
 * A form of one button for the Sign-in row, posting the session's form token and, for a link's
 * own forms, the link's id, so that a form drawn for one link never acts on another.
 */
function googleForm(
  action: string,
  words: string,
  token: string,
  linkId: string | undefined,
  primary: boolean,
): string {
  const link =
    linkId === undefined ? "" : `\n<input type="hidden" name="link" value="${escapeHtml(linkId)}">`;
  return `<form class="kt-account__actform" method="post" action="${action}">
<input type="hidden" name="form" value="${token}">${link}
<button class="btn${primary ? "" : " btn--line"} btn--sm" type="submit">${words}</button>
</form>`;
}

/**
 * The Sign-in row, by the state of the buyer's Google link (GoogleLinkView, read as the owner
 * through Account.googleLinkOf for the session's customer). Its block carries `id="signin"`, where
 * the Google routes send the buyer back to. The name is on the left and the value, the sentences
 * and the buttons on the right, as in every other row; the address is data, escaped, and wraps
 * inside the value.
 */
function signInRow(google: GoogleLinkView, token: string, googleSession: boolean): string {
  const open = '<div class="kt-account__row kt-account__row--stack" id="signin">';
  const name = '<p class="kt-account__name">Sign-in</p>';
  switch (google.state) {
    case "off":
      return `${open}
${name}
<span class="kt-account__value">${SIGNIN_BY_LINK}</span>
</div>`;
    case "none":
      // Offered only to a session a texted link started: a Google session has a link already.
      return `${open}
${name}
<span class="kt-account__right"><span class="kt-account__value">${SIGNIN_BY_LINK}</span>${googleSession ? "" : googleForm("/account/google/connect", "Connect Google", token, undefined, false)}</span>
</div>`;
    case "pending": {
      const allow = googleSession
        ? ""
        : `${googleForm("/account/google/allow", "Allow", token, google.id, true)}\n`;
      return `${open}
${name}
<div class="kt-account__text">
<p class="kt-account__desc kt-account__email">${escapeHtml(googlePendingSentence(google.email))}</p>
<p class="kt-account__desc">${googleSession ? GOOGLE_ALLOW_BY_TEXT : GOOGLE_ALLOW_WARNING}</p>
<div class="kt-account__acts">
${allow}${googleForm("/account/google/remove", "Remove", token, google.id, false)}
</div>
</div>
</div>`;
    }
    case "allowed":
      return `${open}
${name}
<span class="kt-account__right"><span class="kt-account__value kt-account__email">${escapeHtml(googleAllowedLine(google.email))}</span>${googleForm("/account/google/remove", "Disconnect", token, google.id, false)}</span>
</div>`;
  }
}

function accountGroup(view: AccountView, token: string): string {
  const tag = verifiedByGoogle(view.email, view.google)
    ? '<span class="tagc tagc--good">Verified by Google</span>'
    : '<span class="tagc">Not verified</span>';
  const email =
    view.email === undefined
      ? '<span class="kt-account__value">(no email on file)</span>'
      : `<span class="kt-account__right"><span class="kt-account__value kt-account__email">${escapeHtml(view.email)}</span>${tag}</span>`;
  return `<section class="kt-account__group" aria-labelledby="account-account">
<h2 class="kt-account__label" id="account-account">Account</h2>
<div class="kt-account__card">
<div class="kt-account__row">
<p class="kt-account__name">Phone</p>
<span class="kt-account__value kt-account__value--mono">${escapeHtml(view.maskedPhone ?? "(no number on file)")}</span>
</div>
<div class="kt-account__row kt-account__row--stack">
<p class="kt-account__name">Email</p>
${email}
</div>
${signInRow(view.google, token, view.googleSession)}
<form class="kt-account__row" method="post" action="/signout">
<input type="hidden" name="form" value="${token}">
<span><button type="submit" class="btn btn--line btn--sm">Sign out</button></span>
</form>
</div>
</section>`;
}

export function accountPage(view: AccountView): string {
  const token = escapeHtml(view.formToken);
  // Deleting the buyer's data is a later piece: its group goes last, after the account's.
  return sitePage({
    title: "Your account | Ambaron",
    kind: "private",
    current: "account",
    signedIn: true,
    styles: ["css/account.css"],
    body: `<section class="kt-account" aria-labelledby="account-title">
<div class="wrap">
<div class="kt-account__col">
<header class="kt-account__head">
<h1 class="h2" id="account-title">Your account</h1>
<p class="kt-account__who">Signed in as <span class="kt-account__mono">${escapeHtml(view.maskedPhone ?? "(no number on file)")}</span></p>
</header>
${planGroup(view, token)}
${searchesGroup(view.searches, view.searchesKept)}
${privacyGroup(view.improvementOn, token)}
${accountGroup(view, token)}
</div>
</div>
</section>`,
  });
}
