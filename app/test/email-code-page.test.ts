// "Check your email", the page where an emailed six-digit code is typed, and the notices a typed
// code answers with (src/account/email-code-page.ts), as page functions: their fixed words, the
// one field a phone's keyboard can fill, what every private page is held to, and escaping. The
// routes that serve them are tested through HTTP in test/email-pages.test.ts.

import { describe, expect, it } from "vitest";
import { SIGN_IN_MAIL_SUBJECT } from "../src/account/buyer-mail.js";
import {
  EMAIL_CODE_AGAIN_PATH,
  EMAIL_CODE_PATH,
  emailClosedPage,
  emailCodeOverPage,
  emailCodePage,
  emailHasOtherPage,
  emailTakenPage,
} from "../src/account/email-code-page.js";

const SIGNIN = { email: "maya@example.com", intent: "signin" as const };
const VERIFY = { email: "maya@example.com", intent: "verify" as const, formToken: "f".repeat(64) };

function mainOf(html: string): string {
  return html.slice(html.indexOf("<main>"), html.indexOf("</main>"));
}

describe("the page where an emailed code is typed", () => {
  it("says where the code went and takes six digits in one field a phone can fill", () => {
    const main = mainOf(emailCodePage(SIGNIN));
    expect(main).toContain('<h1 class="kt-signin__h1">Check your email.</h1>');
    expect(main).toContain(
      'We sent a 6-digit code to <span class="kt-signin__address">maya@example.com</span>.',
    );
    expect(main).toMatch(
      /<input class="kt-signin__code" type="text" id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="\[0-9\]\{6\}" minlength="6" maxlength="6" required/,
    );
    expect(main).toContain(
      `<form class="kt-signin__form" method="post" action="${EMAIL_CODE_PATH}">`,
    );
    expect(main).toContain(`<form method="post" action="${EMAIL_CODE_AGAIN_PATH}">`);
    expect(main).toContain(">Send a new code</button>");
    expect(main).toContain('href="/signup">Use a different address</a>');
    expect(main).toContain("The code works once and for 10 minutes.");
  });

  it("carries no form token for a sign-in, which has no session, and the session's for Verify", () => {
    const signin = emailCodePage({ ...SIGNIN, formToken: "a".repeat(64) });
    expect(signin).not.toContain('name="form"');
    expect(signin).not.toContain("Back to your account");
    const verify = mainOf(emailCodePage(VERIFY));
    expect(verify.match(/<input type="hidden" name="form" value="f{64}">/g)).toHaveLength(2);
    expect(verify).toContain('href="/account/details">Back to your account</a>');
    expect(verify).not.toContain("Use a different address");
    // A verify's reader is signed in: the nav says so.
    expect(emailCodePage(VERIFY)).toContain('href="/account"');
  });

  it("is a private page: no script, no style of its own, nothing from another host", () => {
    for (const html of [
      emailCodePage(SIGNIN),
      emailCodePage({ ...SIGNIN, problem: "code" }),
      emailCodePage(VERIFY),
      emailCodeOverPage("signin"),
      emailCodeOverPage("verify"),
      emailTakenPage(),
      emailHasOtherPage(),
      emailClosedPage(),
    ]) {
      expect(html).not.toMatch(/<script|<style|<[^>]*\sstyle=|<[^>]*\son[a-z]+=|https?:|@import/i);
      expect(html).toContain('<meta name="robots" content="noindex">');
    }
  });

  it("escapes the address and the token, and names a wrong code beside its field", () => {
    const html = emailCodePage({
      email: `<b>"x"@example.com`,
      intent: "verify",
      formToken: `"><i>`,
    });
    expect(html).toContain("&lt;b&gt;&quot;x&quot;@example.com");
    expect(html).not.toContain('<b>"x"');
    expect(html).toContain('name="form" value="&quot;&gt;&lt;i&gt;"');
    const wrong = mainOf(emailCodePage({ ...SIGNIN, problem: "code" }));
    expect(wrong).toContain(
      '<p class="kt-signin__error" id="code-problem">That code did not work. Check the newest email, or send a new code.</p>',
    );
    expect(wrong).toContain('aria-invalid="true" aria-describedby="code-problem"');
  });

  it("draws the code beside the form as six marks and never as digits, whatever was typed", () => {
    const pictureOf = (html: string) =>
      html.slice(html.indexOf('<div class="pc pc--mail"'), html.indexOf("</section>"));
    const one = pictureOf(emailCodePage(SIGNIN));
    const other = pictureOf(
      emailCodePage({ email: "someone.else@example.org", intent: "signin", problem: "code" }),
    );
    expect(one).toContain(
      '<p class="pc-mail__code"><i></i><i></i><i></i><b></b><i></i><i></i><i></i></p>',
    );
    // The form asks for six digits, so the picture holds none a visitor could type: the only
    // number in its words is how long the code lasts.
    const words = one.replace(/<[^>]*>/g, " ");
    expect(words).toContain("10 minutes");
    expect(words.replace(/10 minutes/g, "")).not.toMatch(/\d/);
    expect(other).toBe(one);
    expect(one).not.toMatch(/maya|example\.com/);
  });

  it("gives the pictured email the real mail's subject, in the drawing and in its alt text", () => {
    const html = emailCodePage(SIGNIN);
    const picture = html.slice(
      html.indexOf('<div class="pc pc--mail"'),
      html.indexOf("</section>"),
    );
    expect(SIGN_IN_MAIL_SUBJECT).toBe("Your Ambaron sign-in code");
    expect(picture).toContain(
      `<p class="pc-mail__row"><b>Ambaron</b><span>${SIGN_IN_MAIL_SUBJECT}</span></p>`,
    );
    expect(picture).toContain(`It reads: ${SIGN_IN_MAIL_SUBJECT}. Enter this code`);
    expect(picture).not.toContain("Your Ambaron code");
  });
});

describe("the notices a typed code answers with", () => {
  it("says a code can no longer be used, with the way back its reader has", () => {
    const signin = mainOf(emailCodeOverPage("signin"));
    expect(signin).toContain(">That code can no longer be used</h1>");
    expect(signin).toContain("Codes work once and for 10 minutes. Ask for a new one.");
    expect(signin).toContain('href="/signin">Start again</a>');
    const verify = mainOf(emailCodeOverPage("verify"));
    expect(verify).toContain('href="/account/details">Back to your account</a>');
    expect(verify).not.toContain("Start again");
  });

  it("says an address that signs in elsewhere was not added", () => {
    const main = mainOf(emailTakenPage());
    expect(main).toContain(">That address already signs in to another account</h1>");
    expect(main).toContain("It was not added to this one.");
    expect(main).toContain('href="/account/details">Back to your account</a>');
  });

  it("says an account with another proved address keeps it", () => {
    const main = mainOf(emailHasOtherPage());
    expect(main).toContain(">That address was not added</h1>");
    expect(main).toContain(
      "Your account already signs in with a code sent to a different address. An account can have only one.",
    );
  });

  it("says a closed account's code signed nobody in", () => {
    const main = mainOf(emailClosedPage());
    expect(main).toContain(">That code did not sign you in</h1>");
    expect(main).toContain("Nobody was signed in with it.");
    expect(main).toContain('href="/">Back to the home page</a>');
  });
});
