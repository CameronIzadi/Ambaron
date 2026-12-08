// "Continue with Google": the pages it answers with, as plain functions (docs/account.md, "Signing
// in with Google"). The two forms' buttons, the two pages the return from Google answers with when
// it does not send the browser on, and "One step left" for a signed-in Google account with no phone
// yet. The routes that answer with them, and the whole way through the real app with a stand-in
// Google, are tested in test/account-google.test.ts; the account page's Sign-in row is tested in
// test/account-page.test.ts.

import { describe, expect, it } from "vitest";
import * as googlePages from "../src/account/google-pages.js";
import { googleFailedPage, googleTakenPage } from "../src/account/google-pages.js";
import { GOOGLE_CODE_LIFE_MS } from "../src/account/google-store.js";
import {
  CONSENT_LINE,
  GOOGLE_START,
  googleCodeLimitPage,
  googleCodeLine,
  googlePhoneStepPage,
  SIGNIN_NOTICES,
  type SignUpDone,
  signInForm,
  signUpDonePage,
  signUpForm,
} from "../src/account/pages.js";
import { escapeHtml } from "../src/site/html.js";

/** The page's own part, between <main> and </main>: the nav and the footer left out. */
function mainOf(html: string): string {
  return html.slice(html.indexOf("<main>"), html.indexOf("</main>"));
}

/** The buttons a page's own part draws as links, as [address, words]. */
function buttons(html: string): string[][] {
  return [...mainOf(html).matchAll(/class="btn[^"]*" href="([^"]*)">([^<]*)</g)].map((m) => [
    String(m[1]),
    String(m[2]),
  ]);
}

/** Every address the page names in an href, a src or an action, as written. */
function addresses(html: string): string[] {
  return [...html.matchAll(/\s(?:href|src|action)="([^"]*)"/g)].map((m) => String(m[1]));
}

/** What no private page may hold. */
function expectNoScript(html: string, label: string): void {
  expect(html, label).not.toMatch(/<script|<style|<[^>]*\sstyle=|<[^>]*\son[a-z]+=/i);
  expect(html, label).not.toMatch(/google\.com|googleapis|gstatic|googleusercontent/i);
}

const SIGNED_IN_NAV = '<a class="kt-nav__login" href="/account" aria-current="page">Account</a>';
const TOKEN = "f".repeat(64);
const TEXT = "Hi Ambaron! My sign-up code is K7QM-2XHD";
const LINE = {
  number: "(305) 555-0142",
  href: `sms:+13055550142&body=${encodeURIComponent(TEXT)}`,
  scan: `SMSTO:+13055550142:${TEXT}`,
};
const LONG = "a.very.long.name.for.testing.the.wrap@subdomain.example-company.co.uk";

/** A step page's input: on a computer with the line connected, unless the test says otherwise. */
function step(over: Partial<SignUpDone & { email: string; formToken: string }> = {}) {
  return {
    text: TEXT,
    line: LINE,
    onPhone: false,
    email: "maya@gmail.com",
    formToken: TOKEN,
    ...over,
  };
}

const SIGNUP_LEAD =
  '<p class="kt-signin__lead">Send Ambaron your first text. The code in it is how Ambaron matches the number you text from to the sign-up you just made.</p>';
const SIGNUP_CODE_LINE =
  '<p class="kt-signin__small">The code works once and for one day. Sending it does not sign this browser in.</p>';

describe("the pages the return from Google answers with", () => {
  it("are the failed page and the taken page, and no other", () => {
    expect(Object.keys(googlePages).sort()).toEqual(["googleFailedPage", "googleTakenPage"]);
  });

  it("the failed page: its words, Sign in and Sign up, the signed-out nav, no script", () => {
    const html = googleFailedPage();
    expect(html).toContain('<h1 class="kt-signin__cardh1">Google did not sign you in</h1>');
    expect(html).toContain(
      '<p class="kt-signin__lead">Google sign-in was not finished. You can try again.</p>',
    );
    // The sentence offers no texted link: the two buttons are the two forms.
    expect(html).not.toMatch(/texted/);
    expect(buttons(html)).toEqual([
      ["/signin", "Sign in"],
      ["/signup", "Sign up"],
    ]);
    expect(html).not.toContain(SIGNED_IN_NAV);
    expect(html).toContain(">Log in</a>");
    expectNoScript(html, "failed");
    expect(mainOf(html)).not.toMatch(/<form/);
  });

  it("the taken page: its words, the way back to the account, the signed-in nav, no script", () => {
    const html = googleTakenPage();
    expect(html).toContain(
      '<h1 class="kt-signin__cardh1">That Google account is already connected</h1>',
    );
    expect(html).toContain(
      "It signs in to another Ambaron account, so it was not connected to this one.",
    );
    // Back to the view Connect Google is on: the Account view, whose Sign-in card it starts from.
    expect(buttons(html)).toEqual([["/account/details", "Back to your account"]]);
    expect(html).toContain(SIGNED_IN_NAV);
    expect(html).not.toMatch(/>Log in<|>Get started</);
    expectNoScript(html, "taken");
  });

  it("name no address and say nothing of an account being waited for or allowed", () => {
    for (const html of [googleFailedPage(), googleTakenPage()]) {
      expect(mainOf(html)).not.toMatch(/@|allow|pending|waiting|one more step/i);
      expect(addresses(mainOf(html)).filter((a) => !a.startsWith("/"))).toEqual([]);
    }
  });
});

describe("the start links", () => {
  it("are the start route with each intent, Connect Google's among them", () => {
    expect(GOOGLE_START).toEqual({
      signin: "/auth/google/start?for=signin",
      signup: "/auth/google/start?for=signup",
      connect: "/auth/google/start?for=connect",
    });
  });
});

describe("the two forms", () => {
  it("leave each form byte for byte as it was: the on form is the off form with the button, the or and the lead", () => {
    const pairs = [
      {
        off: signInForm(),
        on: signInForm({ google: true }),
        before:
          "Enter the US phone number you text Ambaron from, and Ambaron will try to text it a link that signs you in.",
        after: "Sign in with Google, or with a link texted to the number you text Ambaron from.",
        start: GOOGLE_START.signin,
      },
      {
        off: signUpForm(),
        on: signUpForm(undefined, { google: true }),
        before: "Start with your email address. Then send Ambaron your first text.",
        after: "Continue with Google or your email. Then send Ambaron your first text.",
        start: GOOGLE_START.signup,
      },
      {
        off: signUpForm("email"),
        on: signUpForm("email", { google: true }),
        before: "Start with your email address. Then send Ambaron your first text.",
        after: "Continue with Google or your email. Then send Ambaron your first text.",
        start: GOOGLE_START.signup,
      },
    ];
    for (const { off, on, before, after, start } of pairs) {
      const button = new RegExp(
        `<a class="btn btn--lg kt-signin__google" href="${start.replace(/\?/g, "\\?")}"><svg [^>]*aria-hidden="true">(?:<path fill="#[0-9A-F]{6}" d="[^"]*"/>){4}</svg>Continue with Google</a>\\n<p class="kt-signin__or">or</p>\\n`,
      );
      expect(on).toMatch(button);
      expect(on.replace(button, "").replace(after, before)).toBe(off);
      expect(off).toContain(before);
      expect(off).not.toMatch(/google|kt-signin__or/i);
    }
  });

  it("carry, with Google on, one link to their own start above the field, and no script", () => {
    for (const [html, start, field] of [
      [signInForm({ google: true }), GOOGLE_START.signin, 'id="phone"'],
      [signUpForm(undefined, { google: true }), GOOGLE_START.signup, 'id="email"'],
    ] as const) {
      const links = [...html.matchAll(/href="(\/auth\/google\/[^"]*)"/g)].map((m) => m[1]);
      expect(links, start).toEqual([start]);
      expect(html.indexOf(start)).toBeLessThan(html.indexOf('<p class="kt-signin__or">or</p>'));
      expect(html.indexOf('<p class="kt-signin__or">or</p>')).toBeLessThan(html.indexOf(field));
      expectNoScript(html, start);
      expect(html.match(/Continue with Google</g), start).toHaveLength(1);
    }
  });
});

describe("the sign-in form's notice after a Disconnect", () => {
  const NOTICE =
    '<p class="kt-signin__small kt-signin__notice">Google is disconnected from your account. Sign in with a link texted to your phone.</p>\n';

  it("says one fixed sentence above the form, and is otherwise the form as it was", () => {
    expect(SIGNIN_NOTICES.google_disconnected).toBe(
      "Google is disconnected from your account. Sign in with a link texted to your phone.",
    );
    for (const google of [false, true]) {
      const plain = signInForm({ google });
      const told = signInForm({ google, notice: "google_disconnected" });
      expect(told.split(NOTICE)).toHaveLength(2);
      // Between the lead and the form, and nothing else changed.
      expect(told).toMatch(
        /<p class="kt-signin__lead">[^<]*<\/p>\n<p class="kt-signin__small kt-signin__notice">[^<]*<\/p>\n<form class="kt-signin__form"/,
      );
      expect(told.replace(NOTICE, "")).toBe(plain);
      // With no notice, or one undefined, the form is byte for byte as before.
      expect(signInForm({ google, notice: undefined })).toBe(plain);
      expect(plain).not.toContain("kt-signin__notice");
      expectNoScript(told, `notice, google ${google}`);
    }
  });

  it("draws nothing for a name the code does not know", () => {
    const unknown = { notice: "<b>hi</b>" } as unknown as Parameters<typeof signInForm>[0];
    expect(signInForm(unknown)).toBe(signInForm());
  });
});

describe("the code limit page for a signed-in Google account", () => {
  it("is the step's heading and the address, says to come back tomorrow, and offers Sign out and nothing to send", () => {
    const html = googleCodeLimitPage({ email: "maya@gmail.com", formToken: TOKEN });
    const main = mainOf(html);
    expect(main).toContain(
      '<h1 class="kt-signin__cardh1">One step left.</h1>\n<p class="kt-signin__lead">Signed in with Google as <span class="kt-signin__address">maya@gmail.com</span>.</p>\n<p class="kt-signin__lead kt-signin__lead--next">This account has been shown as many sign-up codes as it can have in one day. Come back tomorrow for a new one.</p>\n<form class="kt-signin__signout" method="post" action="/signout">',
    );
    expect(main).toContain(
      `<input type="hidden" name="form" value="${TOKEN}">\n<button type="submit" class="btn btn--line btn--sm">Sign out</button>`,
    );
    // No code, no way to send one, no consent line.
    expect(main).not.toMatch(
      /sign-up code is|kt-signin__ways|kt-signin__qrbox|sms:|Text Ambaron<|qr/,
    );
    expect(main).not.toContain(CONSENT_LINE);
    expect(main).not.toContain("By texting Ambaron");
    expect([...main.matchAll(/<form /g)]).toHaveLength(1);
    expect(html).toContain(SIGNED_IN_NAV);
    expect(html).not.toMatch(/>Log in<|>Get started</);
    expectNoScript(html, "limit");
    expect(addresses(html).filter((a) => !a.startsWith("/") && !a.startsWith("#"))).toEqual([]);
  });

  it("escapes the address and the token", () => {
    const html = googleCodeLimitPage({ email: `<img src=x>"@example.com`, formToken: `"><b>` });
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("&lt;img src=x&gt;&quot;@example.com");
    expect(html).toContain('name="form" value="&quot;&gt;&lt;b&gt;"');
    expect(googleCodeLimitPage({ email: LONG, formToken: TOKEN })).toContain(
      `<span class="kt-signin__address">${LONG}</span>`,
    );
  });
});

describe('"One step left" for a signed-in Google account', () => {
  it("says who is signed in, what the text does, and how long the code lasts, in fixed words", () => {
    const html = googlePhoneStepPage(step());
    expect(html).toContain('<h1 class="kt-signin__h1">One step left.</h1>');
    expect(html).toContain(
      '<p class="kt-signin__lead">Signed in with Google as <span class="kt-signin__address">maya@gmail.com</span>.</p>\n<p class="kt-signin__lead kt-signin__lead--next">Text Ambaron from your phone. Ambaron will ask you to reply YES, and that connects your number to this account.</p>',
    );
    expect(html).toContain(
      '<p class="kt-signin__small">The code works once and for 15 minutes. Send it only from your own phone: it connects that phone\'s number to this account.</p>',
    );
    expect(html).toContain(
      '<p class="kt-signin__small kt-signin__continue">Replied YES? <a class="kt-link" href="/account">Continue to your account</a></p>',
    );
    // Not the typed sign-up's lead or code line.
    expect(html).not.toContain(SIGNUP_LEAD);
    expect(html).not.toContain(SIGNUP_CODE_LINE);
    expect(html).not.toMatch(/does not sign this browser in|for one day/);
    expect(html).toContain("<title>Text Ambaron to start | Ambaron</title>");
  });

  it("takes the code's minutes from GOOGLE_CODE_LIFE_MS", () => {
    expect(GOOGLE_CODE_LIFE_MS).toBe(15 * 60_000);
    expect(googleCodeLine()).toContain(
      `for ${GOOGLE_CODE_LIFE_MS / 60_000} minutes. Send it only from your own phone`,
    );
    expect(googlePhoneStepPage(step())).toContain(googleCodeLine());
  });

  it("has the three ways in the device's order, the consent line once, the code line once", () => {
    for (const onPhone of [false, true]) {
      const html = googlePhoneStepPage(step({ onPhone }));
      const main = mainOf(html);
      const at = (needle: string) => {
        const index = main.indexOf(needle);
        expect(index, needle).toBeGreaterThan(-1);
        return index;
      };
      const qr = at('<div class="kt-signin__panel kt-signin__qrbox">');
      const button = at(">Text Ambaron</a>");
      const written = at('<div class="kt-signin__manual">');
      expect(onPhone ? button < written && written < qr : qr < button && button < written).toBe(
        true,
      );
      expect(main.split(CONSENT_LINE)).toHaveLength(2);
      expect(main.split(googleCodeLine())).toHaveLength(2);
      expect(main.split("kt-signin__continue")).toHaveLength(2);
      const consent = at(CONSENT_LINE);
      const next = at("kt-signin__continue");
      if (onPhone) {
        // On a phone the continue line follows the button, the written-out text and the consent
        // line at once, before the code meant for a computer: nothing between them.
        expect(main).toContain(
          `${CONSENT_LINE}\n<p class="kt-signin__small kt-signin__continue">Replied YES? <a class="kt-link" href="/account">Continue to your account</a></p>\n<div class="kt-signin__scan">\n<p class="kt-signin__phonenote">On a computer?`,
        );
        expect(next).toBeGreaterThan(Math.max(button, written, consent));
        expect(next).toBeLessThan(qr);
      } else {
        // On a computer it comes after every way to send the text, as before.
        expect(next).toBeGreaterThan(Math.max(qr, button, written, consent));
      }
      // Sign out is last, on either.
      expect(at('<form class="kt-signin__signout"')).toBeGreaterThan(Math.max(next, qr));
    }
    // With texting a stand-in: the written-out text alone, and the same lines.
    const bare = mainOf(googlePhoneStepPage(step({ line: undefined })));
    expect(bare).not.toMatch(/kt-signin__qrbox|>Text Ambaron</);
    expect(bare).toContain(escapeHtml(TEXT));
    expect(bare.split(CONSENT_LINE)).toHaveLength(2);
    expect(bare.split(googleCodeLine())).toHaveLength(2);
  });

  it("signs out with the session's form token, drawn as the account page's Sign out", () => {
    const html = googlePhoneStepPage(step());
    expect(html).toContain(
      `<form class="kt-signin__signout" method="post" action="/signout">\n<input type="hidden" name="form" value="${TOKEN}">\n<button type="submit" class="btn btn--line btn--sm">Sign out</button>\n</form>`,
    );
    expect([...mainOf(html).matchAll(/<form /g)]).toHaveLength(1);
    // The token is escaped like every other value.
    expect(googlePhoneStepPage(step({ formToken: `"><b>` }))).toContain(
      'name="form" value="&quot;&gt;&lt;b&gt;"',
    );
  });

  it("has the signed-in nav, never Log in or Get started", () => {
    const html = googlePhoneStepPage(step());
    expect(html).toContain(SIGNED_IN_NAV);
    expect(html).not.toMatch(/>Log in<|>Get started</);
  });

  it("escapes the address, with markup and quotes in it, and lets a long one wrap in its own span", () => {
    for (const email of [
      `<script>alert(1)</script>@example.com`,
      `"onmouseover="x'@example.com`,
      `<img src=x onerror="alert(1)">'&@gmail.com`,
    ]) {
      const html = googlePhoneStepPage(step({ email }));
      expect(html, email).not.toContain("<script>alert");
      expect(html, email).not.toContain("<img");
      // No handler inside any tag: the address's own "onerror=" is text, escaped.
      expect(html, email).not.toMatch(/<[^>]*\son[a-z]+=/i);
      expectNoScript(html, email);
      expect(html, email).toContain(
        `Signed in with Google as <span class="kt-signin__address">${escapeHtml(email)}</span>.`,
      );
    }
    expect(googlePhoneStepPage(step({ email: LONG }))).toContain(
      `<span class="kt-signin__address">${LONG}</span>`,
    );
  });

  it("is a private page: no script, no style attribute, no handler, and no address of another site but the sms: link", () => {
    for (const onPhone of [false, true]) {
      for (const line of [LINE, undefined]) {
        const html = googlePhoneStepPage(step({ onPhone, line }));
        expectNoScript(html, `onPhone ${onPhone}`);
        const away = addresses(html).filter((a) => !a.startsWith("/") && !a.startsWith("#"));
        expect(away).toEqual(line === undefined ? [] : [escapeHtml(LINE.href)]);
      }
    }
  });

  it("is the typed sign-up's page with its own lead, code line, closing lines and nav, so the two share their code", () => {
    for (const onPhone of [false, true]) {
      for (const line of [LINE, undefined]) {
        const done: SignUpDone = { text: TEXT, line, onPhone };
        const google = mainOf(googlePhoneStepPage(step({ onPhone, line })));
        const typed = mainOf(signUpDonePage(done));
        const asTyped = google
          .replace(
            /<p class="kt-signin__lead">Signed in with Google as [\s\S]*?this account\.<\/p>/,
            SIGNUP_LEAD,
          )
          .replace(googleCodeLine(), SIGNUP_CODE_LINE)
          .replace(/\n<p class="kt-signin__small kt-signin__continue">.*<\/p>/, "")
          .replace(/\n<form class="kt-signin__signout"[\s\S]*<\/form>/, "");
        expect(asTyped).toBe(typed);
      }
    }
  });
});

describe("the typed sign-up's page", () => {
  it("keeps its own lead, its code line, the signed-out nav, and nothing of Google's step", () => {
    for (const onPhone of [false, true]) {
      const html = signUpDonePage({ text: TEXT, line: LINE, onPhone });
      expect(html).toContain(SIGNUP_LEAD);
      expect(html.split(SIGNUP_CODE_LINE)).toHaveLength(2);
      expect(html).toContain(">Log in</a>");
      expect(html).not.toContain(SIGNED_IN_NAV);
      expect(html).not.toMatch(
        /Signed in with Google|Replied YES|kt-signin__signout|kt-signin__continue|15 minutes/,
      );
    }
  });
});
