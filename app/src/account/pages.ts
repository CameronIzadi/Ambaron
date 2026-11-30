// The private pages of the website, as strings. Every word on them is fixed here, and every
// value that is not (the buyer's email address, the code, their number) goes through escapeHtml.
// There is no script: the header forbids it (PRIVATE_CSP in src/site/policy.ts), and the pages
// need none. Their one stylesheet is the site's own file, site/css/plain.css.

import { assetPath } from "../site/assets.js";
import { escapeHtml } from "../site/html.js";
import { qrSvg } from "./qr.js";

export { escapeHtml };

/** The address of the pages' stylesheet. Throws when the file is missing. */
export function plainStylesheet(): string {
  return assetPath("css/plain.css");
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="${plainStylesheet()}">
</head>
<body><main>
<p class="brand">Ambaron</p>
${body}
</main></body>
</html>`;
}

/** The one field a sign-up asks for, on the sign-up page. The home page has its own, from the design. */
function emailForm(button: string): string {
  return `<form method="post" action="/signup">
<label for="email">Your email address</label>
<input type="email" id="email" name="email" maxlength="254" autocomplete="email" required>
<button type="submit">${escapeHtml(button)}</button>
</form>`;
}

export function signUpForm(problem?: "email"): string {
  const error =
    problem === "email"
      ? '<p class="error">Please type your email address, such as name@example.com.</p>'
      : "";
  return page(
    "Sign up",
    `<h1>Sign up</h1>
<p>Start with your email address.</p>
${error}${emailForm("Continue")}
<p class="small">That is all we ask here. You do not type your phone number: Ambaron learns it from your first text.</p>`,
  );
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
 * The three ways to send the first text. All three are on the page for every visitor,
 * because the guess at the buyer's device can be wrong. Only the order changes: a laptop gets the
 * QR code first, and a phone gets the button first.
 */
function withLine(line: NonNullable<SignUpDone["line"]>, text: string, onPhone: boolean): string {
  const code = qrSvg(line.scan);
  const button = `<a class="button" href="${escapeHtml(line.href)}">Text Ambaron</a>`;
  const written = `<p>If that does not open your messages, send this yourself:</p>
<div class="box">
<p>To: <span class="value">${escapeHtml(line.number)}</span></p>
<p>Message: <span class="value">${escapeHtml(text)}</span></p>
</div>`;
  return onPhone
    ? `<p>${button}</p>
${written}
<div class="scan">
<p>On a computer? Scan this with your phone's camera instead.</p>
${code}
</div>`
    : `<div class="scan">
${code}
<p>Scan this with your phone's camera. It opens your messages with the text to Ambaron ready to send.</p>
</div>
<p>Already on your phone?</p>
<p>${button}</p>
${written}`;
}

export function signUpDonePage(done: SignUpDone): string {
  const start = done.line
    ? withLine(done.line, done.text, done.onPhone === true)
    : `<div class="box">
<p>Texting is not connected on this server, so there is no number to text. This is the message a first text would carry:</p>
<p><span class="value">${escapeHtml(done.text)}</span></p>
</div>`;
  return page(
    "Text Ambaron to start",
    `<h1>One step left</h1>
<p>Send Ambaron your first text. The code in it joins the number you text from to the sign-up you made here.</p>
${start}
<p class="small">The code works once and for one day. Sending it does not sign this browser in.</p>`,
  );
}

export function signUpLimitPage(): string {
  return page(
    "Try again later",
    `<h1>Try again later</h1>
<p>Too many people have signed up from here for now. Please try again tomorrow.</p>`,
  );
}

export function signInForm(): string {
  return page(
    "Sign in",
    `<h1>Sign in</h1>
<p>Type the phone number you text Ambaron from. Ambaron will text you a link that signs you in.</p>
<form method="post" action="/signin">
<label for="phone">Your phone number</label>
<input type="tel" id="phone" name="phone" maxlength="40" autocomplete="tel" required>
<button type="submit">Text me a link</button>
</form>
<p class="small">There is no password. New here? <a href="/signup">Sign up</a></p>`,
  );
}

/** The one answer to every request for a link, whatever was typed. */
export function signInAskedPage(): string {
  return page(
    "Check your texts",
    `<h1>Check your texts</h1>
<p>If that number has texted Ambaron, a sign-in link is on its way to it. The link works once and for 10 minutes.</p>
<p class="small">Nothing arrived? Check the number, and remember that only a few links can be sent in an hour. <a href="/signin">Try again</a></p>`,
  );
}

/** The page a texted link opens. Opening it does nothing: only the button signs the buyer in. */
export function linkPage(): string {
  return page(
    "Sign in to Ambaron",
    `<h1>Sign in to Ambaron</h1>
<p>Tap the button to sign in on this device.</p>
<form method="post"><button type="submit">Sign in</button></form>
<p class="small">The link works once. Anyone who has it can sign in as you, so do not forward it.</p>`,
  );
}

/** One page for a link that was used, has expired or never existed. It does not say which. */
export function deadLinkPage(): string {
  return page(
    "This link does not work",
    `<h1>This link does not work</h1>
<p>A sign-in link works once and for 10 minutes. <a href="/signin">Ask for a new one</a></p>`,
  );
}

/** For a form that came without its token, or from another site. Nothing was changed. */
export function refusedPage(): string {
  return page(
    "Nothing was changed",
    `<h1>Nothing was changed</h1>
<p>That request could not be checked, so nothing was changed. <a href="/account">Go back and try again</a></p>`,
  );
}

export interface AccountView {
  maskedPhone: string | undefined;
  /** The address from the buyer's sign-up. Never verified, and shown as such. */
  email: string | undefined;
  improvementOn: boolean;
  formToken: string;
}

export function accountPage(view: AccountView): string {
  const token = escapeHtml(view.formToken);
  const state = view.improvementOn
    ? "On: your conversations may be used to improve Ambaron."
    : "Off: your conversations are not used to improve Ambaron.";
  return page(
    "Your settings",
    `<h1>Your settings</h1>
<div class="box">
<p>Signed in as <span class="value">${escapeHtml(view.maskedPhone ?? "(no number on file)")}</span></p>
${
  view.email === undefined
    ? '<p>Email: <span class="value">(no email on file)</span></p>'
    : `<p>Email: <span class="value">${escapeHtml(view.email)}</span> (not verified)</p>`
}
</div>
<div class="box">
<p><span class="value">Using your conversations to improve Ambaron</span></p>
<p>${state}</p>
<p>Your messages are kept either way, because they are your conversation and what Ambaron remembers. Turning this off stops the record of how Ambaron worked on them from being written, and keeps your conversations out of anything read to improve Ambaron.</p>
<form method="post" action="/account/improve">
<input type="hidden" name="form" value="${token}">
<input type="hidden" name="use" value="${view.improvementOn ? "off" : "on"}">
<button type="submit">${view.improvementOn ? "Turn off" : "Turn on"}</button>
</form>
</div>
<form method="post" action="/signout">
<input type="hidden" name="form" value="${token}">
<button type="submit" class="plain">Sign out</button>
</form>`,
  );
}
