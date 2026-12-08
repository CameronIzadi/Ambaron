// The private pages of signing up and signing in, as strings, built to the design's sign-in page
// (prototypes/build-17/source/pages/signin/10-signin.html), and the "One step left" a signed-in
// Google account with no phone yet is shown. Every word on them is fixed here, and every value that
// is not (the code, the prepared text, the line's number, the address Google proved, the form
// token) goes through escapeHtml.
// There is no script: the header forbids it (PRIVATE_CSP in src/site/policy.ts), and the pages
// need none. Their stylesheet is the site's own file, site/css/signin.css, after the site's shared
// ones (src/site/layout.ts).
//
// Two frames (site/css/signin.css and site/css/pictures.css say which part of which company's site
// each is built after). The split: the page's column on the left and, from 960px, a panel in the
// right half that holds the page's own picture (src/account/pictures.ts) on its ground, or on
// "One step left" the drawn iPhone (site/css/device.css) with the buyer's own text; a phone gets
// the column alone, with a pale sky behind its top. The notice: one message in one crisp card with
// its one or two actions, in front of the product out of focus, for a dead link, the day's limit
// and every page that only says one thing; the page a texted link opens sets its heading beside
// the card.

import { assetPath } from "../site/assets.js";
import { escapeHtml } from "../site/html.js";
import type { CurrentPage } from "../site/layout.js";
import { sitePage } from "../site/layout.js";
import { ACCOUNT_VIEWS } from "./account-frame.js";
import { GOOGLE_CODE_LIFE_MS } from "./google-store.js";
import { type Picture, picture } from "./pictures.js";
import { qrSvg } from "./qr.js";

export { escapeHtml };

const STYLES = ["css/device.css", "css/pictures.css", "css/signin.css"] as const;

/** The address of the pages' stylesheet. Throws when the file is missing, so the start can check it. */
export function signInStylesheet(): string {
  return assetPath(STYLES[2]);
}

// ---------- The drawn iPhone ----------
// Markup and CSS only, lifted from the design. It is a picture: hidden from screen readers but for
// its one text alternative, and it never moves, so nothing on a page can read as proof that a text
// was sent (the design's NOTES, items 14 and 16).

const STATUS_BAR = `<div class="ip__status">
<span>9:41</span>
<span>
<svg width="16" height="11" viewBox="0 0 18 12"><rect x="0" y="8" width="3" height="4" rx="1" fill="#000000"/><rect x="5" y="5.5" width="3" height="6.5" rx="1" fill="#000000"/><rect x="10" y="3" width="3" height="9" rx="1" fill="#000000"/><rect x="15" y="0" width="3" height="12" rx="1" fill="#000000"/></svg>
<svg width="15" height="11" viewBox="0 0 16 12" fill="none" stroke="#000000" stroke-width="1.8" stroke-linecap="round"><path d="M1.5 4.2a9.5 9.5 0 0 1 13 0" fill="none"/><path d="M4 7a6 6 0 0 1 8 0" fill="none"/><circle cx="8" cy="10" r="1.1" fill="#000000" stroke="none"/></svg>
<svg width="24" height="12" viewBox="0 0 27 13"><rect x=".5" y=".5" width="22" height="12" rx="3.5" fill="none" stroke="#000000" stroke-opacity=".4"/><rect x="2" y="2" width="19" height="9" rx="2.2" fill="#000000"/><rect x="24" y="4.2" width="2" height="4.6" rx="1" fill="#000000" fill-opacity=".45"/></svg>
</span>
</div>
<div class="ip__head">
<span class="ip__btn"><svg width="10" height="17" viewBox="0 0 13 22" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M11 2L2.5 11 11 20" fill="none"/></svg></span>
<div class="ip__who">
<span class="ip__avatar">A</span>
<span class="ip__name">Ambaron <svg width="6" height="10" viewBox="0 0 6 10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M1.2 1.2L4.8 5 1.2 8.8" fill="none"/></svg></span>
</div>
<span class="ip__btn"><svg width="21" height="14" viewBox="0 0 27 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="1" y="2" width="17" height="14" rx="4" fill="none"/><path d="M18 7.5l7-4v11l-7-4z" fill="none"/></svg></span>
</div>`;

const PLUS = `<span class="ip__plus"><svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M7 1.5v11M1.5 7h11" fill="none"/></svg></span>`;

function phone(label: string, thread: string, bar: string, start = false): string {
  return `<div class="ip${start ? " ip--start" : ""}" role="img" aria-label="${escapeHtml(label)}">
<div class="ip__screen" aria-hidden="true">
<span class="ip__island"></span>
${STATUS_BAR}
<div class="ip__thread">
${thread}
</div>
${bar}
${start ? KEYBOARD : '<span class="ip__home"></span>'}
</div>
</div>`;
}

function keys(letters: string): string {
  return [...letters].map((letter) => `<span>${letter}</span>`).join("");
}

/**
 * The keyboard under a text that is typed and not yet sent, on "One step left". The panel's lower
 * edge cuts it. A drawing like the rest of the phone: its letters are inside the screen, which is
 * hidden from screen readers.
 */
const KEYBOARD = `<div class="ip__kb">
<div class="ip__keys">${keys("qwertyuiop")}</div>
<div class="ip__keys">${keys("asdfghjkl")}</div>
<div class="ip__keys"><span class="ip__key--mod ip__key--left">&#8679;</span>${keys("zxcvbnm")}<span class="ip__key--mod ip__key--right">&#9003;</span></div>
<div class="ip__keys"><span class="ip__key--wide">123</span><span class="ip__key--space">space</span><span class="ip__key--wide">return</span></div>
</div>`;

/**
 * On "One step left": a new thread with the buyer's own first text typed and not yet sent. It
 * shows their real text, code and all, so the picture never shows a code that is not theirs.
 */
function startPhone(text: string): string {
  return phone(
    "Example of a new Messages thread to Ambaron, with the first text and its sign-up code typed in and ready to send",
    '<p class="im im--time ip__new"><b>iMessage</b><br>Today 9:41 AM</p>',
    `<div class="ip__bar ip__bar--typed">
${PLUS}
<span class="ip__field ip__field--typed"><span>${escapeHtml(text)}</span><span class="ip__send"><svg width="12" height="14" viewBox="0 0 12 14" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 12.5V1.8M1.5 6L6 1.5 10.5 6" fill="none"/></svg></span></span>
</div>`,
    true,
  );
}

// ---------- The two layouts ----------

/** The skies of the site's own pictures (site/img): one hour of the day to a page of the flow. */
type Sky = "g-01" | "g-02" | "g-03" | "g-04" | "g-05" | "h-ground";

/**
 * A sky, as a ground the stylesheet paints: no image is in the page's own markup, so "One step
 * left" still draws everything it shows in the page itself but its code.
 */
function sky(name: Sky): string {
  return `<span class="kt-signin__sky kt-signin__sky--${name}" aria-hidden="true"></span>`;
}

/**
 * The grounds a panel's picture stands on (site/img/dawn-*): a painted dawn, one cut of an oil study
 * of the sky for each page and none used twice. Generated pictures, the one exception to drawing in
 * code what is not a real thing: their appeal is a painter's hand. The stylesheet chooses each one's
 * file for the screen.
 */
type Ground = "dawn-up" | "dawn-in" | "dawn-code" | "dawn-asked" | "dawn-step";

/**
 * The split: the page's own column and, beside it on a wide screen, a panel that holds the page's
 * own picture on its ground. Under 960px the panel is not shown and a pale sky lies behind the top
 * of the page.
 */
export function columnPage(options: {
  title: string;
  current?: CurrentPage;
  column: string;
  /** What the panel holds: one of the pictures by name, or the drawn phone's markup. */
  picture: Picture | { phone: string };
  ground: Ground;
  sky: Sky;
  start?: boolean;
  /** Whether the picture shows example listings, which the footer then calls examples. */
  examples?: boolean;
  /** A page answered behind a sign-in: its nav shows Account, as the account page's does. */
  signedIn?: boolean;
}): string {
  const held =
    typeof options.picture === "string" ? picture(options.picture) : options.picture.phone;
  const name = typeof options.picture === "string" ? options.picture : "phone";
  return sitePage({
    title: options.title,
    kind: "private",
    current: options.signedIn ? "account" : options.current,
    signedIn: options.signedIn === true,
    examples: options.examples === true,
    styles: STYLES,
    body: `<section class="kt-signin kt-signin--split">
<div class="kt-signin__a">
<div class="kt-signin__main">
<div class="kt-signin__state${options.start ? " kt-signin__state--start" : ""}">
${options.column}
</div>
</div>
<div class="kt-signin__side kt-signin__side--${name} kt-signin__side--${options.ground}">
${sky(options.sky)}
${held}
</div>
</div>
</section>`,
  });
}

/**
 * What a notice stands in front of: the product (the saved search of the sign-in page's picture),
 * which the stylesheet draws out of focus under a veil. A drawing: hidden from screen readers.
 */
function stage(): string {
  return `<div class="kt-signin__ground" aria-hidden="true">
<span class="kt-signin__sky"></span>
${picture("back")}
</div>`;
}

/**
 * The notice: a card in the foreground with one message and its actions, in front of the product
 * dimmed. `inner` is what follows the heading: a lead, then `actions(...)`, then at most one small
 * line. `signedIn` is for a page answered behind a session: its nav shows Account. `brandOnly` is
 * for a page whose reader is not a buyer (a dealer's links): its nav is the brand alone.
 */
export function noticePage(
  title: string,
  heading: string,
  inner: string,
  options: { signedIn?: boolean; brandOnly?: boolean } = {},
): string {
  return sitePage({
    title,
    kind: "private",
    ...(options.signedIn ? { current: "account" as const, signedIn: true } : {}),
    ...(options.brandOnly ? { navLinks: false } : {}),
    styles: STYLES,
    body: `<section class="kt-signin kt-signin--notice">
<div class="kt-signin__n">
${stage()}
<div class="kt-signin__card">
<span class="ip__avatar" aria-hidden="true">A</span>
<h1 class="kt-signin__cardh1">${heading}</h1>
${inner}
</div>
</div>
</section>`,
  });
}

/** A notice's buttons, one under the other, each as wide as the stack. */
export function actions(...buttons: string[]): string {
  return `<div class="kt-signin__acts">
${buttons.join("\n")}
</div>`;
}

// ---------- Continue with Google ----------

/**
 * Where each "Continue with Google" and the account page's "Connect Google" start the flow. Plain
 * links: the start route answers with the redirect to Google, so no page loads anything from
 * Google (docs/account.md, "Signing in with Google"). Connect is the account page's, and its start
 * needs a buyer's session.
 */
export const GOOGLE_START = {
  signin: "/auth/google/start?for=signin",
  signup: "/auth/google/start?for=signup",
  connect: "/auth/google/start?for=connect",
} as const;

/**
 * Google's mark, as the design draws it (prototypes/build-17/source/pages/signin/10-signin.html):
 * markup only, its colours as presentation attributes, with no style attribute and nothing loaded.
 */
export const GOOGLE_MARK =
  '<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path fill="#4285F4" d="M17.64 9.2045c0-.6381-.0573-1.2518-.1636-1.8409H9v3.4814h4.8436c-.2086 1.125-.8427 2.0782-1.7959 2.7164v2.2581h2.9087c1.7018-1.5668 2.6836-3.874 2.6836-6.615z"/><path fill="#34A853" d="M9 18c2.43 0 4.4673-.8059 5.9564-2.1805l-2.9087-2.2581c-.8059.54-1.8368.8591-3.0477.8591-2.3441 0-4.3282-1.5832-5.036-3.7105H.9574v2.3318C2.4382 15.9832 5.4818 18 9 18z"/><path fill="#FBBC05" d="M3.964 10.71c-.18-.54-.2823-1.1168-.2823-1.71s.1023-1.17.2823-1.71V4.9582H.9574C.3477 6.1732 0 7.5477 0 9s.3477 2.8268.9574 4.0418L3.964 10.71z"/><path fill="#EA4335" d="M9 3.5795c1.3214 0 2.5077.4541 3.4405 1.346l2.5813-2.5814C13.4632.8918 11.4259 0 9 0 5.4818 0 2.4382 2.0168.9574 4.9582L3.964 7.29C4.6718 5.1627 6.6559 3.5795 9 3.5795z"/></svg>';

/**
 * The quiet full-width pill and the "or" under it, at the top of a form above its field, as the
 * design has them. A link, not a button: it goes to the app's own start route.
 */
function continueWithGoogle(href: string): string {
  return `<a class="btn btn--lg kt-signin__google" href="${href}">${GOOGLE_MARK}Continue with Google</a>
<p class="kt-signin__or">or</p>
`;
}

/**
 * What the two forms draw: "Continue with Google" only when Google sign-in is on, and on the
 * sign-in form a notice chosen by name, never words from the request.
 */
export interface FormOptions {
  google?: boolean | undefined;
  /**
   * "google_disconnected": the Google account whose own session pressed Disconnect is gone, and
   * that session with it, so the browser lands here signed out.
   */
  notice?: "google_disconnected" | undefined;
  /**
   * Signing in by email is on (BUYER_MAIL): the sign-in form asks for an email address, which a
   * mailed code then proves, and the texted link moves to its own page at /signin/phone. Off, the
   * sign-in form is the phone's, byte for byte as before.
   */
  mail?: boolean | undefined;
  /** "email": the address typed into the sign-in form was not one. Drawn only with `mail`. */
  problem?: "email" | undefined;
}

/** The sign-in form's notices, by name. */
export const SIGNIN_NOTICES = {
  google_disconnected:
    "Google is disconnected from your account. Sign in with a link texted to your phone.",
} as const;

// ---------- Signing up ----------

/**
 * The email field, with its one error above it when the typed address was not one: the sign-up
 * form's, and the sign-in form's when signing in by email is on.
 */
function emailField(problem: "email" | undefined): string {
  const error =
    problem === "email"
      ? '<p class="kt-signin__error" id="email-problem">Please enter your email address, such as name@example.com.</p>\n'
      : "";
  const described =
    problem === "email" ? ' aria-invalid="true" aria-describedby="email-problem"' : "";
  return `${error}<div class="kt-field">
<label for="email">Email address</label>
<input type="email" id="email" name="email" maxlength="254" autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" required placeholder="name@example.com"${described}>
</div>`;
}

export function signUpForm(problem?: "email", options: FormOptions = {}): string {
  // With Google off the page is what it was before Google sign-in existed, byte for byte.
  const google = options.google === true;
  const lead = google
    ? "Continue with Google or your email. Then send Ambaron your first text."
    : "Start with your email address. Then send Ambaron your first text.";
  return columnPage({
    title: "Sign up | Ambaron",
    picture: "watch",
    ground: "dawn-up",
    sky: "g-02",
    examples: true,
    column: `<h1 class="kt-signin__h1">Get started.</h1>
<p class="kt-signin__lead">${lead}</p>
<form class="kt-signin__form" method="post" action="/signup">
${google ? continueWithGoogle(GOOGLE_START.signup) : ""}${emailField(problem)}
<button class="btn btn--lg btn--block" type="submit">Continue</button>
</form>
<p class="kt-signin__small">Already texting Ambaron? <a class="kt-link" href="/signin">Sign in</a></p>
<p class="kt-signin__small">You do not enter your phone number. Ambaron learns it from your first text.</p>`,
  });
}

export interface SignUpDone {
  /** The text to send, with the code in it. */
  text: string;
  /**
   * The line to text, the address that opens the buyer's messages app, and what the QR code holds.
   * Absent when texting is a stand-in.
   */
  line?: { number: string; href: string; scan: string } | undefined;
  /** Whether the buyer is reading this on a phone, which cannot scan its own screen. */
  onPhone?: boolean | undefined;
}

/**
 * What texting Ambaron agrees to. On "One step left" for every visitor, under the ways to send the
 * first text, and on no other page (docs/account.md, "The texting consent line"). Wording for the
 * owner to approve and for counsel.
 */
export const CONSENT_LINE = `<p class="kt-signin__consent">By texting Ambaron you agree to get texts about your car search, your account, and your plan. Message frequency varies. Message and data rates may apply. Reply STOP to stop alerts, HELP for help. <a class="kt-link" href="/terms">Terms</a> and <a class="kt-link" href="/privacy">Privacy</a>.</p>`;

/** Under a typed sign-up's ways: its code lasts a day, and the browser stays signed out. */
const CODE_LINE =
  '<p class="kt-signin__small">The code works once and for one day. Sending it does not sign this browser in.</p>';

/**
 * Under a signed-in Google account's ways. Its code is short-lived because it ties a phone to an
 * account this browser is already signed in to (GOOGLE_CODE_LIFE_MS says why), and whoever sends
 * it connects their own number, so the page says to send it only from the visitor's own phone.
 */
export function googleCodeLine(): string {
  const minutes = Math.round(GOOGLE_CODE_LIFE_MS / 60_000);
  return `<p class="kt-signin__small">The code works once and for ${minutes} minutes. Send it only from your own phone: it connects that phone's number to this account.</p>`;
}

function writtenOut(number: string | undefined, text: string, intro: string): string {
  return `<div class="kt-signin__manual">
<p>${intro}</p>
<dl class="kt-signin__dl">
${number === undefined ? "" : `<div><dt>To</dt><dd>${escapeHtml(number)}</dd></div>\n`}<div><dt>Message</dt><dd>${escapeHtml(text)}</dd></div>
</dl>
</div>`;
}

/**
 * The three ways to send the first text. All three are on the page for every visitor, because
 * the guess at the buyer's device can be wrong. Only the order changes: a laptop gets the QR code
 * first, and a phone gets the button first. The consent line sits under the ways the device uses,
 * so a phone reads it before the code meant for a computer.
 */
function withLine(
  line: NonNullable<SignUpDone["line"]>,
  text: string,
  onPhone: boolean,
  codeLine: string,
  phoneNext: string,
): string {
  const code = qrSvg(line.scan);
  const written = writtenOut(
    line.number,
    text,
    "If that does not open your messages, send this yourself:",
  );
  const href = escapeHtml(line.href);
  return onPhone
    ? `<div class="kt-signin__ways kt-signin__ways--phone">
<a class="btn btn--lg kt-signin__sms" href="${href}">Text Ambaron</a>
${written}
${CONSENT_LINE}${phoneNext}
<div class="kt-signin__scan">
<p class="kt-signin__phonenote">On a computer? Scan this with your phone's camera instead.</p>
<div class="kt-signin__panel kt-signin__qrbox">
${code}
</div>
</div>
${codeLine}
</div>`
    : `<div class="kt-signin__ways kt-signin__ways--wide">
<div class="kt-signin__scan">
<div class="kt-signin__panel kt-signin__qrbox">
${code}
<p>Scan this with your phone's camera. On most phones it opens your messages with the text to Ambaron ready to send.</p>
</div>
</div>
<div class="kt-signin__already">
<p>Already on your phone?</p>
<a class="btn btn--line btn--lg kt-signin__sms" href="${href}">Text Ambaron</a>
</div>
${written}
${CONSENT_LINE}
${codeLine}
</div>`;
}

/**
 * "One step left", for a typed sign-up and for a signed-in Google account alike: the heading, the
 * page's own lead, the three ways with the consent line, the page's own code line, and what the
 * page adds after the ways. `next` is the page's line for after the text is sent: on a phone it
 * comes straight after the ways the phone uses and the consent line, before the code meant for a
 * computer, so that a phone does not scroll past the code to find it; elsewhere it comes after
 * the ways.
 */
function stepPage(
  done: SignUpDone,
  own: { lead: string; codeLine: string; next: string; after: string; signedIn: boolean },
): string {
  const onPhone = done.line !== undefined && done.onPhone === true;
  const next = own.next === "" ? "" : `\n${own.next}`;
  const ways = done.line
    ? withLine(done.line, done.text, onPhone, own.codeLine, onPhone ? next : "")
    : `<div class="kt-signin__ways">
${writtenOut(undefined, done.text, "Texting is not connected on this server, so there is no number to text. This is the message a first text would carry:")}
${CONSENT_LINE}
${own.codeLine}
</div>`;
  return columnPage({
    title: "Text Ambaron to start | Ambaron",
    picture: { phone: startPhone(done.text) },
    ground: "dawn-step",
    sky: "g-01",
    start: true,
    signedIn: own.signedIn,
    column: `<h1 class="kt-signin__h1">One step left.</h1>
${own.lead}
${ways}${onPhone ? "" : next}${own.after}`,
  });
}

export function signUpDonePage(done: SignUpDone): string {
  return stepPage(done, {
    lead: '<p class="kt-signin__lead">Send Ambaron your first text. The code in it is how Ambaron matches the number you text from to the sign-up you just made.</p>',
    codeLine: CODE_LINE,
    next: "",
    after: "",
    signedIn: false,
  });
}

/**
 * The line a signed-in account's lead opens with, the address escaped: "Signed in with Google as"
 * when Google started the session, and "Signed in as" when a mailed code did.
 */
function signedInAs(email: string, via: "google" | "email" = "google"): string {
  const words = via === "email" ? "Signed in as" : "Signed in with Google as";
  return `<p class="kt-signin__lead">${words} <span class="kt-signin__address">${escapeHtml(email)}</span>.</p>`;
}

/** Sign out for a signed-in Google account's pages, drawn as the account page's Sign out. */
function signOutForm(formToken: string): string {
  return `<form class="kt-signin__signout" method="post" action="/signout">
<input type="hidden" name="form" value="${escapeHtml(formToken)}">
<button type="submit" class="btn btn--line btn--sm">Sign out</button>
</form>`;
}

/**
 * "One step left" for an account that is signed in and has no phone yet, opened by Google or by a
 * mailed code: the page GET /account answers it with. Its code is made for this load of the page
 * (Account.phoneStep), and the phone that sends it is asked to reply YES before anything is tied
 * (src/account/google-connect.ts), so the page says so. "Continue to your account" only loads
 * /account again, which shows the account once the phone is tied and this step until then. The
 * address is the one Google or the code proved, written back only to the browser signed in with
 * it. `via` is how this browser's session was started; left out, Google.
 */
export function googlePhoneStepPage(
  done: SignUpDone & { email: string; formToken: string; via?: "google" | "email" | undefined },
): string {
  return stepPage(done, {
    lead: `${signedInAs(done.email, done.via)}
<p class="kt-signin__lead kt-signin__lead--next">Text Ambaron from your phone. Ambaron will ask you to reply YES, and that connects your number to this account.</p>`,
    codeLine: googleCodeLine(),
    next: '<p class="kt-signin__small kt-signin__continue">Replied YES? <a class="kt-link" href="/account">Continue to your account</a></p>',
    after: `\n${signOutForm(done.formToken)}`,
    signedIn: true,
  });
}

/**
 * What GET /account shows a signed-in Google account that has been made as many codes in a day as
 * it may have (GOOGLE_CODES_PER_DAY): the step's heading with no code, so no way to send one and no
 * consent line, and Sign out. It is a notice: a card in front of the product, like every page that
 * has one thing to say and nothing to do on it but leave.
 */
export function googleCodeLimitPage(input: {
  email: string;
  formToken: string;
  via?: "google" | "email" | undefined;
}): string {
  return noticePage(
    "Come back tomorrow | Ambaron",
    "One step left.",
    `${signedInAs(input.email, input.via)}
<p class="kt-signin__lead kt-signin__lead--next">This account has been shown as many sign-up codes as it can have in one day. Come back tomorrow for a new one.</p>
${signOutForm(input.formToken)}`,
    { signedIn: true },
  );
}

export function signUpLimitPage(): string {
  return noticePage(
    "Try again later | Ambaron",
    "Try again later",
    `<p class="kt-signin__lead">Too many sign-ups have been made for now. Please try again later.</p>
${actions('<a class="btn btn--line btn--lg btn--block" href="/">Back to the home page</a>')}`,
  );
}

// ---------- Signing in ----------

/** The sign-in page's frame: its column beside the saved search it shows. */
function signInPage(column: string): string {
  return columnPage({
    title: "Sign in | Ambaron",
    current: "signin",
    picture: "back",
    ground: "dawn-in",
    sky: "g-03",
    examples: true,
    column,
  });
}

/** The lead of the phone's form without Google: what /signin says with mail and Google off. */
const PHONE_LEAD =
  "Enter the US phone number you text Ambaron from, and Ambaron will try to text it a link that signs you in.";

/**
 * The phone's form: the number, and a text with a link that signs the buyer in. `/signin` with mail
 * off, and `/signin/phone` with it on. `after` is what the phone's own page adds at its foot.
 */
function phoneColumn(input: {
  action: string;
  lead: string;
  notice: string;
  google: boolean;
  after: string;
}): string {
  return `<h1 class="kt-signin__h1">Welcome back.</h1>
<p class="kt-signin__lead">${input.lead}</p>
${input.notice}<form class="kt-signin__form" method="post" action="${input.action}">
${input.google ? continueWithGoogle(GOOGLE_START.signin) : ""}<div class="kt-field">
<label for="phone">Phone number</label>
<input type="tel" id="phone" name="phone" maxlength="40" autocomplete="tel" inputmode="tel" required placeholder="(305) 555-0142">
</div>
<button class="btn btn--lg btn--block" type="submit">Text me a link</button>
</form>
<p class="kt-signin__small">New to Ambaron? <a class="kt-link" href="/signup">Get started</a></p>
<p class="kt-signin__small">No password to remember.</p>${input.after}`;
}

/**
 * The sign-in page. With mail off it is the phone's form, byte for byte as before email sign-in
 * existed (and with Google off, as before Google sign-in existed). With mail on its field is the
 * email address, which leads to a mailed code (the design's section 2), and the texted link is one
 * line under the form, to its own page.
 */
export function signInForm(options: FormOptions = {}): string {
  const google = options.google === true;
  // Only a name the code knows draws a sentence, whatever a caller hands in.
  const notice =
    options.notice !== undefined && Object.hasOwn(SIGNIN_NOTICES, options.notice)
      ? `<p class="kt-signin__small kt-signin__notice">${escapeHtml(SIGNIN_NOTICES[options.notice])}</p>\n`
      : "";
  if (options.mail === true) {
    const lead = google
      ? "Continue with Google or your email."
      : "Sign in with your email address.";
    return signInPage(`<h1 class="kt-signin__h1">Welcome back.</h1>
<p class="kt-signin__lead">${lead}</p>
${notice}<form class="kt-signin__form" method="post" action="/signin">
${google ? continueWithGoogle(GOOGLE_START.signin) : ""}${emailField(options.problem)}
<button class="btn btn--lg btn--block" type="submit">Continue</button>
</form>
<p class="kt-signin__small">Or sign in with <a class="kt-link" href="/signin/phone">a link texted to your phone</a>.</p>
<p class="kt-signin__small">New to Ambaron? <a class="kt-link" href="/signup">Get started</a></p>
<p class="kt-signin__small">No password to remember.</p>`);
  }
  return signInPage(
    phoneColumn({
      action: "/signin",
      lead: google
        ? "Sign in with Google, or with a link texted to the number you text Ambaron from."
        : PHONE_LEAD,
      notice,
      google,
      after: "",
    }),
  );
}

/**
 * The texted link's own page, `/signin/phone`, while signing in by email is on: the phone's form as
 * the sign-in page drew it with Google off, posting to its own path, with one line back to the
 * sign-in page's other ways.
 */
export function signInPhoneForm(): string {
  return signInPage(
    phoneColumn({
      action: "/signin/phone",
      lead: PHONE_LEAD,
      notice: "",
      google: false,
      after:
        '\n<p class="kt-signin__small"><a class="kt-link" href="/signin">Sign in another way</a></p>',
    }),
  );
}

/**
 * The one answer to every request for a link, whatever was typed: the same bytes every time. Its
 * drawn phone is the sign-in form's, unchanged and still. `again` is the form its "Try again" goes
 * back to: `/signin`, or `/signin/phone` while signing in by email is on.
 */
export function signInAskedPage(again: "/signin" | "/signin/phone" = "/signin"): string {
  return columnPage({
    title: "Check your texts | Ambaron",
    current: "signin",
    picture: "text",
    ground: "dawn-asked",
    sky: "g-03",
    examples: true,
    column: `<h1 class="kt-signin__h1">Check your texts.</h1>
<p class="kt-signin__lead">If that is the number of an Ambaron account, Ambaron will try to text it a sign-in link. The link works once and lasts 10 minutes.</p>
<p class="kt-signin__small">Nothing arrived? Check the number and try again. Only a few links can be sent in an hour or a day. <a class="kt-link" href="${again}">Try again</a></p>`,
  });
}

/** The page a texted link opens. Opening it does nothing: only the button signs the buyer in. */
export function linkPage(): string {
  return sitePage({
    title: "Sign in to Ambaron",
    kind: "private",
    styles: STYLES,
    body: `<section class="kt-signin kt-signin--notice">
<div class="kt-signin__n kt-signin__n--link">
${stage()}
<h1 class="kt-signin__say">Sign in to Ambaron</h1>
<div class="kt-signin__card">
<span class="ip__avatar" aria-hidden="true">A</span>
<p class="kt-signin__lead">Tap the button to sign in on this device.</p>
${actions('<form method="post"><button class="btn btn--lg btn--block" type="submit">Sign in</button></form>')}
<p class="kt-signin__small">The link works once. Anyone who has it can sign in as you, so do not forward it.</p>
</div>
</div>
</section>`,
  });
}

/** One page for a link that was used, has expired or never existed. It does not say which. */
export function deadLinkPage(): string {
  return noticePage(
    "This link does not work | Ambaron",
    "This link does not work.",
    `<p class="kt-signin__lead">A sign-in link works once and lasts 10 minutes.</p>
${actions('<a class="btn btn--lg btn--block" href="/signin">Ask for a new one</a>')}`,
  );
}

/**
 * For a form that came without its token, or from another site. Nothing was changed. `back` is the
 * page the button returns to: the caller's own fixed path, never an address read from the request.
 * Sent back to a view of the account, the visitor is a signed-in buyer, and the nav says so.
 */
export function refusedPage(back = "/"): string {
  return noticePage(
    "Nothing was changed | Ambaron",
    "Nothing was changed",
    `<p class="kt-signin__lead">That request could not be checked, so nothing was changed.</p>
${actions(`<a class="btn btn--lg btn--block" href="${escapeHtml(back)}">Go back and try again</a>`)}`,
    { signedIn: ACCOUNT_VIEWS.some((view) => view.href === back) },
  );
}
