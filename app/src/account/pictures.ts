// The picture in the right-hand panel of each split page of signing up and signing in: one of its
// own for each page, about what that page is for (site/css/pictures.css says which part of which
// company's site each is built after). Markup and CSS only, like the pages they stand on: no script,
// no style attribute, and every picture is one image to a screen reader, with its words in the one
// text alternative. Every figure in them is an example, the same for every visitor: nothing here is
// read from a request, so nothing in a picture can be taken as an answer to what was typed.

import { assetPath } from "../site/assets.js";

/** The pictures, by the page each belongs to. */
export type Picture = "watch" | "back" | "mail" | "text";

// On the forms a phone draws no picture (the panel is not displayed there), and a lazy image that
// is not displayed is never fetched: without it a phone downloaded every photograph for nothing.
// Two cases still fetch them, and are meant to or cannot be helped: a notice shows the picture out
// of focus as its ground at every width, so the photographs in view there are fetched; and a
// browser whose owner has turned scripting off ignores lazy loading, as the HTML standard says.
function photo(name: string): string {
  return `<img src="${assetPath(`img/${name}.jpg`)}" alt="" width="960" height="640" loading="lazy" decoding="async">`;
}

const A = '<span class="pc-a">A</span>';

/**
 * Signing up: what the person is signing up for. One car as Ambaron sends it (its photograph, the
 * price against similar cars, the out-the-door estimate) and, over its corner, the search that is
 * being watched.
 */
function watchPicture(): string {
  return `<div class="pc pc--watch" role="img" aria-label="Example of what Ambaron sends about one car: a 2022 Honda CR-V EX at $25,480, about $900 under similar cars, with an out-the-door estimate of about $28,516 to $28,827. Over it, the saved search being watched: 2022 or newer compact SUVs under $28,000, checked today.">
<div class="pc__in" aria-hidden="true">
<div class="pc-win pc-watch__car">
<div class="pc-watch__photo">${photo("p-11")}<span class="pc-tag pc-tag--on">Listed today</span></div>
<div class="pc-watch__body">
<p class="pc-t">2022 Honda CR-V EX</p>
<p class="pc-k">31,204 miles</p>
<p class="pc-watch__price"><b class="pc-n">$25,480</b><span class="pc-tag pc-tag--good">About $900 under similar cars</span></p>
<div class="pc-range"><span class="pc-range__bar"><i></i></span><span class="pc-range__ends"><span>$24,200</span><span>Similar cars</span><span>$28,900</span></span></div>
</div>
</div>
<div class="pc-card pc-watch__search">
<p class="pc-watch__live"><i class="pc-pulse"></i>Watching</p>
<p class="pc-t">2022 or newer compact SUVs</p>
<p class="pc-chips"><span>Under $28,000</span><span>Not white</span></p>
</div>
<div class="pc-card pc-watch__otd">
<p class="pc-k">Out-the-door estimate</p>
<dl class="pc-lines">
<div><dt>Dealer's fee</dt><dd class="pc-n">$1,299</dd></div>
<div><dt>Sales tax</dt><dd class="pc-n">$1,657</dd></div>
<div><dt>Title and registration</dt><dd class="pc-n">$80 to $391</dd></div>
<div class="pc-lines__sum"><dt>Total, about</dt><dd class="pc-n">$28,516 to $28,827</dd></div>
</dl>
</div>
</div>
</div>`;
}

/**
 * Signing in: what a returning buyer comes back to. Their saved search with its newest cars, large
 * and cut by the panel's edges, and what has happened since, as small cards at different depths.
 */
function backPicture(): string {
  const row = (name: string, title: string, price: string, miles: string, tag: string) =>
    `<li><span class="pc-thumb">${photo(name)}</span><span class="pc-back__what"><b>${title}</b><span class="pc-n">${price} &#183; ${miles}</span></span>${tag}</li>`;
  return `<div class="pc pc--back" role="img" aria-label="Example of a saved search with its newest cars: a 2022 Honda CR-V EX at $25,480, new today; a 2022 Toyota RAV4 XLE at $24,990, its price down $600; and a 2022 Mazda CX-5 Select at $25,150.">
<div class="pc__in" aria-hidden="true">
<div class="pc-win pc-back__list">
<div class="pc-back__head">
<p class="pc-k">Your search</p>
<p class="pc-t">2022 or newer compact SUVs</p>
<p class="pc-chips"><span>Under $28,000</span><span>Not white</span><span>Within 50 miles</span></p>
</div>
<ul class="pc-back__rows">
${row("p-11", "2022 Honda CR-V EX", "$25,480", "31,204 mi", '<span class="pc-tag pc-tag--good">New today</span>')}
${row("p-12", "2022 Toyota RAV4 XLE", "$24,990", "38,410 mi", '<span class="pc-tag pc-tag--warm">Down $600</span>')}
${row("p-13", "2022 Mazda CX-5 Select", "$25,150", "22,870 mi", "")}
</ul>
</div>
<div class="pc-card pc-note pc-back__n1">${A}<p><b>Price drop</b><span>The RAV4 XLE is down $600, to $24,990.</span></p></div>
<div class="pc-card pc-note pc-back__n2"><i class="pc-pulse"></i><p><b>Checked today</b><span class="pc-n">9:04 AM</span></p></div>
<div class="pc-card pc-note pc-back__n3">${A}<p><b>New today</b><span>A CR-V EX, about $900 under similar cars.</span></p></div>
</div>
</div>`;
}

/**
 * The emailed code: the email, as one card on the painting. Its code is drawn as six marks, never
 * as digits: the form beside it asks for six digits, and a visitor could take digits in the picture
 * for the code and type them (the owner, 3 December 2026). The real one is only ever in the email.
 * It does not move: the card it is built after does not. Its subject line is the real mail's
 * (SIGN_IN_MAIL_SUBJECT in buyer-mail.ts), which test/email-code-page.test.ts holds it to.
 */
function mailPicture(): string {
  return `<div class="pc pc--mail" role="img" aria-label="Example of the email from Ambaron that carries a sign-in code. It reads: Your Ambaron sign-in code. Enter this code on the page you came from. It works once and for 10 minutes.">
<div class="pc__in" aria-hidden="true">
<div class="pc-win pc-mail__letter">
<p class="pc-mail__row"><b>Ambaron</b><span>Your Ambaron sign-in code</span></p>
<div class="pc-mail__box">
<p class="pc-mail__subject"><b>Sign-in code</b> to you</p>
<p class="pc-mail__say">Enter this code on the page you came from.</p>
<p class="pc-mail__code"><i></i><i></i><i></i><b></b><i></i><i></i><i></i></p>
</div>
<p class="pc-mail__foot"><i></i>It works once and for 10 minutes.</p>
</div>
</div>
</div>`;
}

// The marks of a phone's status bar and of a Messages header, drawn as the drawn iPhone draws them
// (pages.ts), a third larger for this sheet.
const SIGNAL = `<svg width="24" height="16" viewBox="0 0 18 12"><rect x="0" y="8" width="3" height="4" rx="1" fill="#000000"/><rect x="5" y="5.5" width="3" height="6.5" rx="1" fill="#000000"/><rect x="10" y="3" width="3" height="9" rx="1" fill="#000000"/><rect x="15" y="0" width="3" height="12" rx="1" fill="#000000"/></svg>`;
const WIFI = `<svg width="22" height="16" viewBox="0 0 16 12" fill="none" stroke="#000000" stroke-width="1.8" stroke-linecap="round"><path d="M1.5 4.2a9.5 9.5 0 0 1 13 0" fill="none"/><path d="M4 7a6 6 0 0 1 8 0" fill="none"/><circle cx="8" cy="10" r="1.1" fill="#000000" stroke="none"/></svg>`;
const BATTERY = `<svg width="35" height="17" viewBox="0 0 27 13"><rect x=".5" y=".5" width="22" height="12" rx="3.5" fill="none" stroke="#000000" stroke-opacity=".4"/><rect x="2" y="2" width="19" height="9" rx="2.2" fill="#000000"/><rect x="24" y="4.2" width="2" height="4.6" rx="1" fill="#000000" fill-opacity=".45"/></svg>`;
const BACK = `<svg width="13" height="22" viewBox="0 0 13 22" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M11 2L2.5 11 11 20" fill="none"/></svg>`;
const VIDEO = `<svg width="27" height="18" viewBox="0 0 27 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="1" y="2" width="17" height="14" rx="4" fill="none"/><path d="M18 7.5l7-4v11l-7-4z" fill="none"/></svg>`;

/**
 * "Check your texts": what a sign-in text looks like, large, with no device round it. The same for
 * every visitor and in a loop, so it is a picture of such a text and never news of one.
 */
function textPicture(): string {
  return `<div class="pc pc--text" role="img" aria-label="Example of the sign-in text in Messages. It reads: Your Ambaron sign-in link, then a link card titled Sign in to Ambaron, then: It works once and expires in 10 minutes. If you did not ask for it, ignore this text.">
<div class="pc__in" aria-hidden="true">
<div class="pc-text__sheet">
<div class="pc-text__status"><span>9:41</span><span class="pc-text__marks">${SIGNAL}${WIFI}${BATTERY}</span></div>
<div class="pc-text__head"><span class="pc-text__btn pc-text__btn--back">${BACK}</span><div class="pc-text__who">${A}<span class="pc-text__name">Ambaron</span></div><span class="pc-text__btn pc-text__btn--cam">${VIDEO}</span></div>
<div class="pc-text__thread">
<p class="pc-text__time"><b>Today</b> 9:41 AM</p>
<p class="pc-b pc-text__b1">Your Ambaron sign-in link:</p>
<div class="pc-text__slot"><span class="pc-text__dots"><i></i><i></i><i></i></span><div class="pc-b pc-b--link pc-text__b2"><span class="pc-b__band">${A}</span><span class="pc-b__title">Sign in to Ambaron</span></div></div>
<p class="pc-b pc-b--tail pc-text__b3">It works once and expires in 10 minutes. If you did not ask for it, ignore this text.</p>
</div>
</div>
</div>
</div>`;
}

const PICTURES: Record<Picture, () => string> = {
  watch: watchPicture,
  back: backPicture,
  mail: mailPicture,
  text: textPicture,
};

/** A page's picture, as the markup the panel holds. */
export function picture(name: Picture): string {
  return PICTURES[name]();
}
