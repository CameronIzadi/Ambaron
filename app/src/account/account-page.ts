// The buyer's account page, as the design draws it (prototypes/build-17/account.html): the plan
// and the month's use of it, the searches Ambaron is watching with the cars it has shown, the
// switch for the use of the buyer's conversations, and the account's phone and email.
//
// A private page (src/site/policy.ts): no script, no inline style, nothing from another site.
// Every word is fixed here, and every value that is not (the number, the email, the searches and
// the cars, which came from a listings provider) goes through escapeHtml. The page is a plain
// function of its view (src/account/account-view.ts), and it only shows: the forms on it are
// the switch and signing out, which post exactly as they did before the design.

import { escapeHtml } from "../site/html.js";
import { sitePage } from "../site/layout.js";
import { PAGE_PATHS } from "../site/parts.js";
import type { AccountFacts, PlanFacts, SearchFacts, ShownCar } from "./account-view.js";

export interface AccountView extends AccountFacts {
  /** What every form on the page carries back: the session's form token. */
  formToken: string;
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

function planGroup(plan: PlanFacts): string {
  const plus = plan.plan === "plus";
  // Managing Plus on this page (cancel, resume, the card) is the next piece: its button goes
  // beside the name, where the design draws "Manage plan". Until then nothing here suggests the
  // plan can be changed on the page, and the line under the panel says how it is done today.
  const action = plus
    ? ""
    : `<a class="kt-account__pill" href="${PAGE_PATHS.pricing}">See Plus</a>`;
  const used = plan.textsUsed;
  const allowed = plan.textsAllowed;
  // The Buying Pass's block goes after the panel once passForAccount is merged: nothing yet.
  return `<section class="kt-account__group" aria-labelledby="account-plan">
<h2 class="kt-account__label" id="account-plan">Plan</h2>
<div class="kt-account__card">
<div class="kt-account__plan">
<div class="kt-account__planhead">
<h3 class="kt-account__planname">${plus ? "Ambaron Plus" : "Ambaron Free"}</h3>
${action}
</div>
<p class="kt-account__plansub">${escapeHtml(planLine(plan))}</p>
<div class="kt-account__panel">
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
${plus ? '<p class="kt-account__note">To change or cancel Plus, text &quot;manage plan&quot;.</p>' : ""}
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

function accountGroup(view: AccountView, token: string): string {
  const email =
    view.email === undefined
      ? '<span class="kt-account__value">(no email on file)</span>'
      : `<span class="kt-account__right"><span class="kt-account__value kt-account__email">${escapeHtml(view.email)}</span><span class="tagc">Not verified</span></span>`;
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
${planGroup(view.plan)}
${searchesGroup(view.searches, view.searchesKept)}
${privacyGroup(view.improvementOn, token)}
${accountGroup(view, token)}
</div>
</div>
</section>`,
  });
}
