// Signing in by email through the real HTTP app (src/http/email.ts, src/http/account.ts;
// docs/account.md, "Signing in by email"), with the stand-in mail and cookie jars: the whole way
// from the field to a signed-in account page for a new address and a known one, the email cookie's
// attributes and its clearing, a code typed in another browser, each answer a code can have, the
// same answer whether or not a mail went, nothing typed in a log line, the private class's headers
// on every answer, the Account view's Verify and Sign-in rows, and with mail off nothing of it.

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { emailCodeOverPage } from "../src/account/email-code-page.js";
import { GOOGLE_CONNECTED_TEXT, googleQuestionText } from "../src/account/google-connect.js";
import { signInForm, signUpForm } from "../src/account/pages.js";
import { cleanSignUpEmail, signUpText } from "../src/account/signups.js";
import type { Database } from "../src/db/client.js";
import { customers, webAccounts } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import { freshDatabase, type Harness, harness, replyOnce, setCard } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const SESSION = "__Host-ambaron_session";
const EMAIL = "__Host-ambaron_email";
const DETAILS = "/account/details";

/** "One step left": where a buyer who may text and has no phone yet connects one. */
const STEP = "/account/phone";
const SIGNED_IN_NAV = '<a class="kt-nav__login" href="/account" aria-current="page">Account</a>';

/** The app as it is wired for real, with the stand-in mail: sign-up required, welcome and card. */
function site(settings: Record<string, string> = {}): Harness {
  return harness(database, {
    script: replyOnce("Hi!"),
    signUpRequired: true,
    contactCard: true,
    welcome: true,
    settings: { BUYER_MAIL: "stand-in", ...settings },
  });
}

/** The same app with signing in by email off. */
function mailOff(): Harness {
  return harness(database, { script: replyOnce("Hi!"), signUpRequired: true, welcome: true });
}

let ids = 0;
/** An address no other test uses. */
function fresh(local: string): string {
  ids += 1;
  return `${local}.${ids}@example.org`;
}

let phones = 0;
/** A US number no other test uses, in the form the sign-in form takes. */
function usPhone(): string {
  phones += 1;
  return `+1202555${String(7300 + phones).padStart(4, "0")}`;
}

function mailOf(h: Harness) {
  const mail = h.ambaron.fakeBuyerMail;
  if (!mail) {
    throw new Error("the harness has no stand-in mail");
  }
  return mail;
}

/** The code in the last mail to an address. */
function codeFor(h: Harness, email: string): string {
  const code = mailOf(h).lastCode(email);
  if (!code) {
    throw new Error(`no code was mailed to ${email}`);
  }
  return code;
}

/** A code that is not this one. */
function otherCode(code: string): string {
  return code === "000000" ? "000001" : "000000";
}

/** One browser: a cookie jar over the app's own request handler. */
class Browser {
  readonly jar = new Map<string, string>();
  /** Every Set-Cookie line the app answered with, in order. */
  readonly setCookies: string[] = [];

  constructor(private readonly h: Harness) {}

  async go(
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ): Promise<Response> {
    const cookie = [...this.jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await this.h.ambaron.http.request(path, {
      ...init,
      headers: { ...(init.headers ?? {}), ...(cookie ? { cookie } : {}) },
    });
    for (const line of response.headers.getSetCookie()) {
      this.setCookies.push(line);
      const pair = line.split(";")[0] ?? "";
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      if (/;\s*Max-Age=0(;|$)/i.test(line) || value === "") {
        this.jar.delete(name);
      } else {
        this.jar.set(name, value);
      }
    }
    return response;
  }

  post(path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
    return this.go(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(fields).toString(),
    });
  }

  async page(path: string): Promise<{ status: number; html: string; token: string }> {
    const response = await this.go(path);
    const html = await response.text();
    return {
      status: response.status,
      html,
      token: String(/name="form" value="([0-9a-f]{64})"/.exec(html)?.[1]),
    };
  }
}

/** Asks for a code from a form and types the mailed code: the browser is then signed in. */
async function signInByCode(h: Harness, browser: Browser, email: string, form = "/signup") {
  const asked = await browser.post(form, { email });
  expect(asked.status).toBe(303);
  expect(asked.headers.get("location")).toBe("/signin/code");
  const typed = await browser.post("/signin/code", {
    // A code is mailed to the address folded to lower case.
    code: codeFor(h, String(cleanSignUpEmail(email)).toLowerCase()),
  });
  expect(typed.status).toBe(303);
  expect(typed.headers.get("location")).toBe("/account");
  expect(browser.jar.has(SESSION)).toBe(true);
  expect(browser.jar.has(EMAIL)).toBe(false);
}

/** The code on "One step left", as the prepared text carries it. */
function stepCodeIn(html: string): string {
  return String(/My sign-up code is ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(html)?.[1]);
}

/** Ties a phone to the browser's account: the step's code texted from it, then a YES. */
async function tiePhone(h: Harness, browser: Browser, phone: string, email: string) {
  const step = await browser.page(STEP);
  expect(step.html).toContain("One step left.");
  await h.text(phone, signUpText(stepCodeIn(step.html)));
  expect(h.messaging.bodies(phone)).toContain(googleQuestionText(email));
  h.clock.advanceMinutes(2);
  await h.text(phone, "YES");
  expect(h.messaging.bodies(phone).slice(-1)).toEqual([GOOGLE_CONNECTED_TEXT]);
}

/** Signs a browser in by a link texted to the buyer's phone, from /signin/phone. */
async function textedSignIn(h: Harness, browser: Browser, phone: string): Promise<void> {
  await browser.post("/signin/phone", { phone });
  await h.ambaron.account.settled();
  const token = h.messaging
    .bodies(phone)
    .flatMap((body) => [...body.matchAll(/\/sign-in-link\/([A-Za-z0-9_-]+)/g)])
    .map((m) => String(m[1]))
    .at(-1);
  const tapped = await browser.post(`/sign-in-link/${token}`, {});
  expect(tapped.status).toBe(303);
  expect(browser.jar.has(SESSION)).toBe(true);
}

/** A buyer made the ordinary way (a typed sign-up and the first text), signed in by a texted link. */
async function typedBuyerIn(h: Harness, email: string) {
  const phone = usPhone();
  const signedUp = await h.ambaron.account.signUp(email, undefined);
  if (!signedUp.ok) {
    throw new Error("the sign-up was refused");
  }
  await h.text(phone, signUpText(signedUp.code));
  const customerId = (await h.scopeFor(phone)).customerId;
  const browser = new Browser(h);
  await textedSignIn(h, browser, phone);
  return { phone, customerId, browser };
}

/** A buyer whose account a mailed code opened, with a phone tied by its YES. */
async function codeBuyerIn(h: Harness, email: string) {
  const browser = new Browser(h);
  await signInByCode(h, browser, email);
  const phone = usPhone();
  await tiePhone(h, browser, phone, email);
  const customerId = (await h.scopeFor(phone)).customerId;
  return { phone, customerId, browser };
}

describe("from the field to a signed-in account page", () => {
  it("makes an account for a new address, signs it in, and ties a phone by the YES", async () => {
    const h = site();
    const email = fresh("new.person");
    const browser = new Browser(h);
    await signInByCode(h, browser, email);

    // The Plan view opens at once, and offers the step to a buyer who may text.
    const first = await browser.page("/account");
    expect(first.html).toContain('<h1 class="kt-account__title" id="account-title">Plan</h1>');
    expect(first.html).toContain(`href="${STEP}"`);
    const step = await browser.page(STEP);
    expect(step.html).toContain(
      `<p class="kt-signin__lead">Signed in as <span class="kt-signin__address">${email}</span>.</p>`,
    );
    expect(step.html).not.toContain("Signed in with Google");

    const phone = usPhone();
    await tiePhone(h, browser, phone, email);
    const plan = await browser.page("/account");
    expect(plan.html).toContain('<h1 class="kt-account__title" id="account-title">Plan</h1>');

    const details = await browser.page(DETAILS);
    expect(details.html).toContain('<span class="tagc tagc--good">Verified</span>');
    expect(details.html).toContain(
      `<p class="kt-account__name">Emailed code</p>\n<p class="kt-account__desc">A code sent to <span class="kt-account__email">${email}</span></p>`,
    );
    expect(details.html).toContain(`Signed in as <span class="kt-account__email">${email}</span>`);
    expect(details.html).not.toContain('action="/account/email/verify"');
  });

  it("signs a known address in to the same account, from the sign-in page", async () => {
    const h = site();
    const email = fresh("known.person");
    const { customerId, browser } = await codeBuyerIn(h, email);
    const { token } = await browser.page(DETAILS);
    expect((await browser.post("/signout", { form: token })).status).toBe(303);
    expect(browser.jar.has(SESSION)).toBe(false);

    const again = new Browser(h);
    // Typed as a person types it: the domain in capitals, and spaces around it.
    await signInByCode(h, again, `  ${email.replace("example.org", "EXAMPLE.ORG")} `, "/signin");
    const plan = await again.page("/account");
    expect(plan.html).toContain('<h1 class="kt-account__title" id="account-title">Plan</h1>');
    const [account] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(webAccounts).where(eq(webAccounts.customerId, customerId)),
    );
    expect(account?.provedEmail).toBe(email);
  });

  it("sets the email cookie HttpOnly, Secure, SameSite=Lax at / for fifteen minutes, and clears it", async () => {
    const h = site();
    const email = fresh("cookie");
    const browser = new Browser(h);
    await browser.post("/signup", { email });
    const set = browser.setCookies.find((line) => line.startsWith(`${EMAIL}=`));
    expect(set).toMatch(/; Max-Age=900(;|$)/);
    expect(set).toMatch(/; Path=\/(;|$)/);
    expect(set).toMatch(/; HttpOnly(;|$)/);
    expect(set).toMatch(/; Secure(;|$)/);
    expect(set).toMatch(/; SameSite=Lax(;|$)/);
    expect(set).not.toMatch(/Domain=/i);

    await browser.post("/signin/code", { code: codeFor(h, email) });
    const cleared = browser.setCookies.filter((line) => line.startsWith(`${EMAIL}=`)).at(-1);
    expect(cleared).toMatch(/; Max-Age=0(;|$)/);
    expect(cleared).toMatch(/; Path=\/(;|$)/);
    expect(cleared).toMatch(/; Secure(;|$)/);
    expect(cleared).toMatch(/; HttpOnly(;|$)/);
    expect(cleared).toMatch(/; SameSite=Lax(;|$)/);
  });

  it("clears the email cookie when the browser signs out", async () => {
    const h = site();
    const { browser } = await codeBuyerIn(h, fresh("signout"));
    const { token } = await browser.page(DETAILS);
    browser.jar.set(EMAIL, "left-over");
    await browser.post("/signout", { form: token });
    expect(browser.jar.has(EMAIL)).toBe(false);
    expect(browser.setCookies.at(-1)).toMatch(
      /^__Host-ambaron_email=; Max-Age=0; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
    );
  });
});

describe("a typed code", () => {
  it("opens nothing in another browser, with no cookie or with its own", async () => {
    const h = site();
    const email = fresh("first.browser");
    const first = new Browser(h);
    await first.post("/signup", { email });
    const code = codeFor(h, email);

    const bare = new Browser(h);
    const none = await bare.post("/signin/code", { code });
    expect(none.status).toBe(410);
    expect(await none.text()).toBe(emailCodeOverPage("signin"));
    expect(bare.jar.has(SESSION)).toBe(false);

    const other = new Browser(h);
    await other.post("/signup", { email: fresh("second.browser") });
    const wrong = await other.post("/signin/code", { code });
    expect(wrong.status).toBe(422);
    expect(other.jar.has(SESSION)).toBe(false);

    // The first browser's code still works in the first browser.
    const right = await first.post("/signin/code", { code });
    expect(right.headers.get("location")).toBe("/account");
  });

  it("answers a wrong code with the same page and its one error, and the fifth with over", async () => {
    const h = site();
    const email = fresh("wrong");
    const browser = new Browser(h);
    await browser.post("/signup", { email });
    const code = codeFor(h, email);
    for (let tries = 1; tries <= 4; tries += 1) {
      const wrong = await browser.post("/signin/code", { code: otherCode(code) });
      expect(wrong.status).toBe(422);
      const html = await wrong.text();
      expect(html).toContain("That code did not work. Check the newest email, or send a new code.");
      expect(html).toContain(`<span class="kt-signin__address">${email}</span>`);
      expect(browser.jar.has(EMAIL)).toBe(true);
    }
    const fifth = await browser.post("/signin/code", { code: otherCode(code) });
    expect(fifth.status).toBe(410);
    expect(await fifth.text()).toBe(emailCodeOverPage("signin"));
    expect(browser.jar.has(EMAIL)).toBe(false);
    // The right code after the fifth try opens nothing.
    expect((await browser.post("/signin/code", { code })).status).toBe(410);
  });

  it("is over after its ten minutes, and the code page then sends the browser to sign in", async () => {
    const h = site();
    const email = fresh("late");
    const browser = new Browser(h);
    await browser.post("/signup", { email });
    expect((await browser.page("/signin/code")).status).toBe(200);
    h.clock.advanceMinutes(11);
    const page = await browser.go("/signin/code");
    expect(page.status).toBe(303);
    expect(page.headers.get("location")).toBe("/signin");
    expect((await browser.post("/signin/code", { code: codeFor(h, email) })).status).toBe(410);
  });

  it("sends a new code from the page after a minute, which works where the first no longer does", async () => {
    const h = site();
    const email = fresh("again");
    const browser = new Browser(h);
    await browser.post("/signup", { email });
    const first = codeFor(h, email);
    h.clock.advanceMinutes(2);
    const again = await browser.post("/signin/code/again", {});
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toBe("/signin/code");
    const second = codeFor(h, email);
    expect(mailOf(h).sent.filter((mail) => mail.to === email)).toHaveLength(2);
    if (first !== second) {
      expect((await browser.post("/signin/code", { code: first })).status).not.toBe(303);
    }
    const typed = await browser.post("/signin/code", { code: second });
    expect(typed.headers.get("location")).toBe("/account");
  });

  it("answers a closed buyer's code with a notice that signs nobody in", async () => {
    const h = site();
    const email = fresh("closing");
    const { customerId } = await codeBuyerIn(h, email);
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(customers).set({ closingAt: h.clock.now() }).where(eq(customers.id, customerId)),
    );
    const browser = new Browser(h);
    await browser.post("/signin", { email });
    const typed = await browser.post("/signin/code", { code: codeFor(h, email) });
    expect(typed.status).toBe(403);
    const html = await typed.text();
    expect(html).toContain(">That code did not sign you in</h1>");
    expect(html).toContain("Nobody was signed in with it.");
    expect(browser.jar.has(SESSION)).toBe(false);
    expect(browser.jar.has(EMAIL)).toBe(false);
  });
});

describe("asking for a code", () => {
  it("gives the same answer whether or not a mail went, for a known and an unknown address", async () => {
    const h = site();
    const known = fresh("known.answer");
    await codeBuyerIn(h, known);
    h.clock.advanceMinutes(5);
    const unknown = fresh("unknown.answer");

    const answers: { status: number; location: string | null; page: string }[] = [];
    for (const email of [known, unknown, unknown]) {
      const browser = new Browser(h);
      const asked = await browser.post("/signin", { email });
      const page = await browser.page("/signin/code");
      answers.push({
        status: asked.status,
        location: asked.headers.get("location"),
        page: page.html.replace(email, "ADDRESS"),
      });
    }
    // The third asked within a minute of the second: no mail went, and the answer is the same.
    expect(mailOf(h).sent.filter((mail) => mail.to === unknown)).toHaveLength(1);
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0]).toMatchObject({ status: 303, location: "/signin/code" });
  });

  it("shows the form again with its error for what is not an address, and mails nothing", async () => {
    const h = site();
    const before = mailOf(h).sent.length;
    const browser = new Browser(h);
    const signup = await browser.post("/signup", { email: "not an address" });
    expect(signup.status).toBe(400);
    expect(await signup.text()).toBe(signUpForm("email"));
    const signin = await browser.post("/signin", { email: "nobody" });
    expect(signin.status).toBe(400);
    expect(await signin.text()).toBe(signInForm({ google: false, mail: true, problem: "email" }));
    expect(mailOf(h).sent.length).toBe(before);
    expect(browser.jar.has(EMAIL)).toBe(false);
  });

  it("logs nothing a visitor typed: no address, no code, no cookie", async () => {
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    const h = site();
    const email = fresh("quiet");
    const browser = new Browser(h);
    await browser.post("/signup", { email });
    await browser.post("/signup", { email }); // withheld by the minute's limit: one fixed line
    const code = codeFor(h, email);
    await browser.post("/signin/code", { code: otherCode(code) });
    await browser.post("/signin/code", { code });
    const cookie = browser.setCookies.find((line) => line.startsWith(`${EMAIL}=`)) ?? "";
    const sealed = cookie.slice(EMAIL.length + 1).split(";")[0] ?? "";
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain(email);
      expect(line).not.toContain(email.split("@")[0] ?? "");
      expect(line).not.toContain(code);
      expect(line).not.toContain(sealed.slice(0, 24));
    }
  });
});

describe("the texted link's own page while mail is on", () => {
  it("asks for an email on /signin, with one line to /signin/phone, which texts the link", async () => {
    const h = site();
    const browser = new Browser(h);
    const signin = await browser.page("/signin");
    expect(signin.html).toBe(signInForm({ google: false, mail: true }));
    expect(signin.html).toContain(
      '<p class="kt-signin__lead">Sign in with your email address.</p>',
    );
    expect(signin.html).toContain(
      'Or sign in with <a class="kt-link" href="/signin/phone">a link texted to your phone</a>.',
    );
    expect(signin.html).toContain('name="email"');
    expect(signin.html).not.toContain('name="phone"');

    const phonePage = await browser.page("/signin/phone");
    expect(phonePage.status).toBe(200);
    expect(phonePage.html).toContain('action="/signin/phone"');
    expect(phonePage.html).toContain('<a class="kt-link" href="/signin">Sign in another way</a>');

    const { customerId, phone } = await typedBuyerIn(h, fresh("by.phone"));
    expect(customerId).toMatch(/-/);
    const asked = await new Browser(h).post("/signin/phone", { phone });
    expect(await asked.text()).toContain('<a class="kt-link" href="/signin/phone">Try again</a>');
  });

  it("leads with Google and email on /signin when Google sign-in is on too", async () => {
    const h = site({
      GOOGLE_CLIENT_ID: "ambaron-test.apps.googleusercontent.com",
      GOOGLE_CLIENT_SECRET: "test-secret-not-real",
    });
    const html = (await new Browser(h).page("/signin")).html;
    expect(html).toContain('<p class="kt-signin__lead">Continue with Google or your email.</p>');
    expect(html).toContain("Continue with Google</a>");
  });
});

describe("the Account view while mail is on", () => {
  it("offers Verify for an address no code proved, and proves it with a code from that session", async () => {
    const h = site();
    const email = fresh("verify.me");
    const { browser } = await typedBuyerIn(h, email);
    const before = await browser.page(DETAILS);
    expect(before.html).toContain('<span class="tagc">Not verified</span>');
    expect(before.html).toContain(
      `<div class="kt-account__right"><span class="kt-account__value kt-account__email">${email}</span><span class="tagc">Not verified</span><form class="kt-account__actform" method="post" action="/account/email/verify">`,
    );
    expect(before.html).not.toContain(">Verified<");
    expect(before.html).not.toContain("Emailed code");

    // A form without this session's token changes nothing and goes back to the view.
    const refused = await browser.post("/account/email/verify", { form: "0".repeat(64) });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain(`href="${DETAILS}">Go back and try again</a>`);

    const asked = await browser.post("/account/email/verify", { form: before.token });
    expect(asked.status).toBe(303);
    expect(asked.headers.get("location")).toBe("/signin/code");
    const page = await browser.page("/signin/code");
    expect(page.html).toContain(SIGNED_IN_NAV);
    expect(page.html).toContain(`href="${DETAILS}">Back to your account</a>`);
    expect(page.token).toBe(before.token);

    // Without the session's token the code proves nothing.
    const code = codeFor(h, email);
    expect((await browser.post("/signin/code", { code })).status).toBe(410);

    await browser.post("/account/email/verify", { form: before.token });
    h.clock.advanceMinutes(2);
    await browser.post("/signin/code/again", { form: before.token });
    const typed = await browser.post("/signin/code", {
      form: before.token,
      code: codeFor(h, email),
    });
    expect(typed.status).toBe(303);
    expect(typed.headers.get("location")).toBe(DETAILS);

    const after = await browser.page(DETAILS);
    expect(after.html).toContain('<span class="tagc tagc--good">Verified</span>');
    expect(after.html).not.toContain('action="/account/email/verify"');
    expect(after.html).toContain(`A code sent to <span class="kt-account__email">${email}</span>`);
    // The texted link signed this browser in: it still says so.
    expect(after.html).not.toContain(`Signed in as <span class="kt-account__email">`);
  });

  it("refuses a verify code typed after the browser signed in as someone else", async () => {
    const h = site();
    const email = fresh("shared.browser");
    const { browser } = await typedBuyerIn(h, email);
    const { token } = await browser.page(DETAILS);
    await browser.post("/account/email/verify", { form: token });
    browser.jar.delete(SESSION);
    const page = await browser.go("/signin/code");
    expect(page.status).toBe(303);
    expect(page.headers.get("location")).toBe("/signin");
    const typed = await browser.post("/signin/code", { form: token, code: codeFor(h, email) });
    expect(typed.status).toBe(410);
  });

  it("does not add an address another buyer's account signs in with", async () => {
    const h = site();
    const email = fresh("taken");
    await codeBuyerIn(h, email);
    const { browser } = await typedBuyerIn(h, email);
    const { token } = await browser.page(DETAILS);
    await browser.post("/account/email/verify", { form: token });
    const typed = await browser.post("/signin/code", { form: token, code: codeFor(h, email) });
    expect(typed.status).toBe(409);
    const html = await typed.text();
    expect(html).toContain(">That address already signs in to another account</h1>");
    expect(html).toContain("It was not added to this one.");
    expect(html).toContain(SIGNED_IN_NAV);
  });

  it("keeps an account's one proved address, and offers no Verify for another on the card", async () => {
    const h = site();
    const email = fresh("first.proved");
    const { customerId, browser } = await codeBuyerIn(h, email);
    const other = fresh("card.changed");
    await setCard(customerScope(h.ambaron.db, customerId), { email: other });
    const view = await browser.page(DETAILS);
    expect(view.html).toContain('<span class="tagc">Not verified</span>');
    expect(view.html).not.toContain('action="/account/email/verify"');
    // Posted all the same, the code does not replace the account's address.
    await browser.post("/account/email/verify", { form: view.token });
    const typed = await browser.post("/signin/code", { form: view.token, code: codeFor(h, other) });
    expect(typed.status).toBe(409);
    expect(await typed.text()).toContain(">That address was not added</h1>");
  });

  it("sends a buyer with no address on the card back to the view", async () => {
    const h = site();
    const { browser, customerId } = await typedBuyerIn(h, fresh("no.card"));
    await setCard(customerScope(h.ambaron.db, customerId), { email: "" });
    const { token } = await browser.page(DETAILS);
    const asked = await browser.post("/account/email/verify", { form: token });
    expect(asked.status).toBe(303);
    expect(asked.headers.get("location")).toBe(DETAILS);
    expect(browser.jar.has(EMAIL)).toBe(false);
  });
});

describe("the private class's headers", () => {
  it("are on every answer of these paths, redirects and refusals included", async () => {
    const h = site();
    const email = fresh("headers");
    const browser = new Browser(h);
    const answers = [
      await browser.go("/signin"),
      await browser.go("/signin/phone"),
      await browser.post("/signin/phone", { phone: usPhone() }),
      await browser.go("/signin/code"),
      await browser.post("/signup", { email }),
      await browser.go("/signin/code"),
      await browser.post("/signin/code", { code: otherCode(codeFor(h, email)) }),
      await browser.post("/signin/code/again", {}),
      await browser.post("/signin/code", { code: "nope" }, { "sec-fetch-site": "cross-site" }),
      await browser.post("/account/email/verify", {}),
      await new Browser(h).post("/signin/code", { code: "123456" }),
    ];
    for (const answer of answers) {
      expect(answer.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(answer.headers.get("referrer-policy")).toBe("no-referrer");
      expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
    }
    // A POST another site sent is refused before the code is tried.
    expect(answers[8]?.status).toBe(403);
  });
});

describe("with mail off", () => {
  it("serves none of the new paths and leaves the forms and the view as they were", async () => {
    const h = mailOff();
    const browser = new Browser(h);
    for (const path of ["/signin/phone", "/signin/code"]) {
      expect((await browser.go(path)).status).toBe(404);
    }
    for (const path of ["/signin/phone", "/signin/code", "/signin/code/again"]) {
      expect((await browser.post(path, {})).status).toBe(404);
    }
    expect((await browser.page("/signin")).html).toBe(signInForm({ google: false }));
    expect((await browser.page("/signup")).html).toBe(signUpForm(undefined, { google: false }));
    // POST /signup is the typed sign-up, as before: "One step left" with its code.
    const signup = await browser.post("/signup", { email: fresh("off") });
    expect(signup.status).toBe(200);
    expect(await signup.text()).toContain("One step left.");

    const { browser: buyer } = await typedBuyerOff(h, fresh("off.buyer"));
    const details = await buyer.page(DETAILS);
    expect(details.html).not.toContain("/account/email/verify");
    expect(details.html).not.toContain("Emailed code");
    expect(details.html).not.toContain(">Verified<");
    expect((await buyer.post("/account/email/verify", { form: details.token })).status).toBe(404);
  });
});

/** A typed buyer on the app with mail off, signed in by a texted link from /signin. */
async function typedBuyerOff(h: Harness, email: string) {
  const phone = usPhone();
  const signedUp = await h.ambaron.account.signUp(email, undefined);
  if (!signedUp.ok) {
    throw new Error("the sign-up was refused");
  }
  await h.text(phone, signUpText(signedUp.code));
  const browser = new Browser(h);
  await browser.post("/signin", { phone });
  await h.ambaron.account.settled();
  const token = h.messaging
    .bodies(phone)
    .flatMap((body) => [...body.matchAll(/\/sign-in-link\/([A-Za-z0-9_-]+)/g)])
    .map((m) => String(m[1]))
    .at(-1);
  await browser.post(`/sign-in-link/${token}`, {});
  return { browser };
}
