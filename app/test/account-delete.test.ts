// "Delete my data" (docs/account.md, "Delete my data"; docs/deletion.md): the block that ends the
// Account view, the page before the button with its fresh sign-in and typed word, every answer of
// the function as the buyer sees it. The page stands in the account's frame under the Account view,
// and every way back goes to /account/details. The texted command is in test/delete-command.test.ts.
//
// The buyer is made by texting and signed in through the texted link, as everywhere else. The real
// deletion runs through the app's own routes; the outcomes a real buyer cannot reach (started, a
// refusal, a throw) run through an app built here with a stand-in of the deletion.

import { and, count, eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DELETE_BLOCK_SENTENCE,
  DELETE_FAILED_SENTENCE,
  DELETE_HAPPENS_CLOSED,
  DELETE_HAPPENS_FREE,
  DELETE_HAPPENS_PAID,
  DELETE_HAPPENS_ROWS,
  DELETE_STAYS,
  DELETE_WRONG_WORD,
  DELETED_SENTENCE,
  DELETING_SENTENCE,
  FRESH_SIGN_IN_SENTENCE,
  LINK_LIMIT_SENTENCE,
  LINK_NOT_SENT_SENTENCE,
  LINK_ON_ITS_WAY_SENTENCE,
} from "../src/account/delete-pages.js";
import { LINKS_PER_HOUR, SESSION_CLOCK_SKEW_MS, SIGNIN_TEXT } from "../src/account/service.js";
import type { Database } from "../src/db/client.js";
import { customers, signinLinks } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { PASS_REFUSAL_TEXT } from "../src/deletion/wording.js";
import { type AccountDeletions, DELETE_FRESH_MS, registerAccount } from "../src/http/account.js";
import { registerSite } from "../src/http/site.js";
import { secretPlaceholder } from "../src/secrets/vault.js";
import { escapeHtml } from "../src/site/html.js";
import { PRIVATE_CSP, registerEveryAnswersHeaders } from "../src/site/policy.js";
import { freshDatabase, type Harness, harness, replyOnce } from "./helpers.js";
import { setPlan } from "./search-helpers.js";

let database: Database;
let h: Harness;
beforeAll(async () => {
  database = await freshDatabase();
  h = harness(database, { script: replyOnce("ok") });
});
afterAll(async () => {
  await database.close();
});

const BASE = "https://ambaron.test";
const COOKIE = "__Host-ambaron_session";
const LINK = /https:\/\/ambaron\.test\/sign-in-link\/([A-Za-z0-9_-]{43})/;

/** Where a sign-in text holds its link before the outbox puts the link in. */
const PLACEHOLDER = secretPlaceholder("signin_link");

/** The sent text in the words it was recorded in, with the link taken back out. */
function withoutLink(body: string | undefined): string {
  return (body ?? "").replace(LINK, PLACEHOLDER);
}

function form(fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  };
}

/** The last sign-in link texted to a number. */
function lastLink(harnessed: Harness, phone: string): string {
  const token = harnessed.messaging
    .bodies(phone)
    .map((body) => LINK.exec(body)?.[1])
    .filter((found): found is string => found !== undefined)
    .at(-1);
  if (!token) {
    throw new Error("no sign-in link was texted");
  }
  return token;
}

/** Taps a texted link through the app, and answers the session's cookie. */
async function tap(token: string): Promise<string> {
  const tapped = await h.ambaron.http.request(`/sign-in-link/${token}`, { method: "POST" });
  const value = new RegExp(`${COOKIE}=([^;]+)`).exec(tapped.headers.get("set-cookie") ?? "")?.[1];
  if (!value) {
    throw new Error("the tap set no cookie");
  }
  return `${COOKIE}=${value}`;
}

interface Buyer {
  phone: string;
  customerId: string;
  cookie: string;
  token: string;
}

let phones = 0;
/** A number the sign-in form takes as a US one: newPhone's 555 area code is not. */
function usPhone(): string {
  phones += 1;
  return `+1202555${String(8000 + phones).padStart(4, "0")}`;
}

/** A buyer who has texted and just signed in through the form's texted link. */
async function buyer(): Promise<Buyer> {
  const phone = usPhone();
  await h.text(phone, "hi");
  await h.ambaron.http.request("/signin", form({ phone }));
  await h.ambaron.account.settled();
  const cookie = await tap(lastLink(h, phone));
  // The session's form token, from the delete page's own form: the Plan view of a free buyer
  // draws no form while no plan is on sale.
  const page = await (
    await h.ambaron.http.request("/account/delete", { headers: { cookie } })
  ).text();
  const token = String(/name="form" value="([0-9a-f]{64})"/.exec(page)?.[1]);
  return { phone, customerId: (await h.scopeFor(phone)).customerId, cookie, token };
}

async function exists(customerId: string): Promise<boolean> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select({ id: customers.id }).from(customers).where(eq(customers.id, customerId)),
  );
  return row !== undefined;
}

function post(path: string, b: Buyer, fields: Record<string, string>, app?: Hono) {
  const init = form(fields, { cookie: b.cookie });
  return app ? app.request(path, init) : h.ambaron.http.request(path, init);
}

function expectPrivate(response: Response, label: string): void {
  expect(response.headers.get("content-security-policy"), label).toBe(PRIVATE_CSP);
  expect(response.headers.get("cache-control"), label).toBe("no-store");
  expect(response.headers.get("referrer-policy"), label).toBe("no-referrer");
}

/** A page answered here: no script, no inline style. */
function expectNoScript(html: string, label: string): void {
  expect(html, label).not.toMatch(/<script/i);
  expect(html, label).not.toMatch(/<style|\sstyle=|\son[a-z]+=/i);
}

/**
 * Whether the answer clears the session's cookie, as a browser on an https site would take it: the
 * __Host- name, with Max-Age=0, Path=/ and Secure, without which the browser refuses the change and
 * keeps the cookie. An answer that sets any other cookie, or this one otherwise, clears nothing.
 */
function clearsCookie(response: Response): boolean {
  const set = response.headers.get("set-cookie") ?? "";
  const parts = set.split(";").map((part) => part.trim());
  return (
    parts[0] === `${COOKIE}=` &&
    parts.some((part) => /^Max-Age=0$/i.test(part)) &&
    parts.some((part) => part === "Path=/") &&
    parts.some((part) => /^Secure$/i.test(part)) &&
    !parts.some((part) => /^Domain=/i.test(part))
  );
}

/** A stand-in of the deletion, for the answers a real buyer cannot reach, with every call kept. */
class StandInDeletions implements AccountDeletions {
  calls: [string, string][] = [];
  standing: Awaited<ReturnType<AccountDeletions["check"]>> = { allowed: true, plan: "free" };
  answer: Awaited<ReturnType<AccountDeletions["deleteBuyer"]>> | "throw" = { status: "deleted" };
  refusedText = PASS_REFUSAL_TEXT;
  async check(customerId: string) {
    this.calls.push(["check", customerId]);
    return this.standing;
  }
  async deleteBuyer(customerId: string) {
    this.calls.push(["deleteBuyer", customerId]);
    if (this.answer === "throw") {
      throw new Error("the door failed for +15551234567 cus_secret");
    }
    return this.answer;
  }
}

/** The website as the app builds it, with the stand-in in place of the deletion. */
function siteWith(deletions: AccountDeletions | undefined): Hono {
  const app = new Hono();
  registerEveryAnswersHeaders(app);
  registerSite(app, { baseUrl: BASE });
  registerAccount(app, {
    account: h.ambaron.account,
    baseUrl: BASE,
    plans: h.ambaron.billing,
    deletions,
  });
  return app;
}

/**
 * The site's bar and its footer as a page carries them, with the mark of the page it is taken out:
 * the terms mark their own item in the footer and a notice marks none.
 */
function part(page: string, shape: RegExp): string | undefined {
  return shape.exec(page)?.[0].replaceAll(' aria-current="page"', "");
}
const barOf = (page: string) => part(page, /<header class="kt-nav"[\s\S]*?<\/header>/);
const footOf = (page: string) => part(page, /<footer class="kt-foot">[\s\S]*?<\/footer>/);

/** A public page as someone with no session gets it, to hold a signed-out answer's bar and footer to. */
async function visitors(): Promise<string> {
  return (await h.ambaron.http.request("/terms")).text();
}

/** A refused form's one way back: the Account view, where "Delete my data" is offered. */
const REFUSAL_BACK =
  '<a class="btn btn--lg btn--block" href="/account/details">Go back and try again</a>';

describe("the block that ends the Account view", () => {
  it("is last on the Account view, a plain link to the delete page, and posts nothing", async () => {
    const b = await buyer();
    const response = await h.ambaron.http.request("/account/details", {
      headers: { cookie: b.cookie },
    });
    const html = await response.text();
    // Its heading names the group, not the action: the row's name, its sentence and its button
    // already say "Delete" (the pictures of 2026-12-01).
    expect(html).toContain('<h2 class="kt-account__h" id="account-delete">Your data</h2>');
    expect(html).toContain(DELETE_BLOCK_SENTENCE);
    expect(html).toContain(
      '<a class="btn btn--line btn--sm kt-account__danger" href="/account/delete">Delete my data</a>',
    );
    // No form posts to the delete page from here, and the block is the view's last section.
    expect(html).not.toContain('action="/account/delete"');
    const sections = [
      ...html.matchAll(/<section class="kt-account__sec"[^>]*aria-labelledby="([^"]+)"/g),
    ].map((m) => m[1]);
    expect(sections.at(-1)).toBe("account-delete");
    expect(html.indexOf('action="/signout"')).toBeLessThan(html.indexOf('href="/account/delete"'));
    expect(await exists(b.customerId)).toBe(true);
  });

  it("is on no other view: Plan and Privacy say nothing of it", async () => {
    const b = await buyer();
    for (const path of ["/account", "/account/privacy"]) {
      const html = await (
        await h.ambaron.http.request(path, { headers: { cookie: b.cookie } })
      ).text();
      expect(html, path).not.toContain("Your data");
      expect(html, path).not.toContain("/account/delete");
      expect(html, path).not.toContain("Delete my data");
    }
  });

  it("is not drawn, and its paths are not served, on a site built without the deletion", async () => {
    const app = siteWith(undefined);
    const b = await buyer();
    const response = await app.request("/account/details", { headers: { cookie: b.cookie } });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('action="/signout"');
    expect(html).not.toContain("Your data");
    expect(html).not.toContain("Delete my data");
    expect(html).not.toContain("/account/delete");
    expect(html).not.toContain('id="delete"');
    for (const path of ["/account/delete", "/account/delete/sign-in"]) {
      const got = await app.request(path, { headers: { cookie: b.cookie } });
      expect(got.status, path).toBe(404);
      expectPrivate(got, path);
      const posted = await app.request(
        path,
        form({ form: b.token, confirm: "DELETE" }, { cookie: b.cookie }),
      );
      expect(posted.status, path).toBe(404);
      expectPrivate(posted, path);
    }
    expect(await exists(b.customerId)).toBe(true);
  });
});

describe("without a session", () => {
  it("sends the page, its form and the fresh sign-in to sign in, and deletes nothing", async () => {
    const deletions = new StandInDeletions();
    const app = siteWith(deletions);
    const without: Record<string, string>[] = [{}, { cookie: `${COOKIE}=${"n".repeat(43)}` }];
    for (const headers of without) {
      const page = await app.request("/account/delete", { headers });
      expect(page.status).toBe(303);
      expect(page.headers.get("location")).toBe("/signin");
      expectPrivate(page, "GET");
      for (const path of ["/account/delete", "/account/delete/sign-in"]) {
        const posted = await app.request(path, form({ confirm: "DELETE" }, headers));
        expect(posted.status, path).toBe(303);
        expect(posted.headers.get("location"), path).toBe("/signin");
        expectPrivate(posted, path);
      }
    }
    expect(deletions.calls).toEqual([]);
  });
});

describe("the page before the button", () => {
  it("names the plan and no refund for a buyer who pays, and Free with any open subscription cancelled for a Free one", async () => {
    const free = await buyer();
    const freeHtml = await (
      await h.ambaron.http.request("/account/delete", { headers: { cookie: free.cookie } })
    ).text();
    expect(freeHtml).toContain(DELETE_HAPPENS_FREE);
    expect(freeHtml).not.toContain(DELETE_HAPPENS_PAID);
    // Deleting the provider's customer cancels every subscription it has (docs/deletion.md).
    expect(DELETE_HAPPENS_FREE).toContain("still open with the payment provider");
    expect(freeHtml).not.toMatch(/no plan to cancel/i);

    const paid = await buyer();
    await setPlan(h, await h.scopeFor(paid.phone), "owner_small");
    const paidHtml = await (
      await h.ambaron.http.request("/account/delete", { headers: { cookie: paid.cookie } })
    ).text();
    expect(paidHtml).toContain(DELETE_HAPPENS_PAID);
    expect(paidHtml).not.toContain(DELETE_HAPPENS_FREE);
  });

  it("says only what the deletion does: closed at once, then deleted once the provider answers", async () => {
    const b = await buyer();
    const html = await (
      await h.ambaron.http.request("/account/delete", { headers: { cookie: b.cookie } })
    ).text();
    const listed = [
      ...(/<ul class="kt-account__list">([\s\S]*?)<\/ul>/.exec(html)?.[1] ?? "").matchAll(
        /<li>([^<]*)<\/li>/g,
      ),
    ].map((m) => m[1]);
    // Three lines: the last text is in the first, not a promise of its own.
    expect(listed).toEqual(
      [DELETE_HAPPENS_CLOSED, DELETE_HAPPENS_ROWS, DELETE_HAPPENS_FREE].map(escapeHtml),
    );
    expect(DELETE_HAPPENS_CLOSED).toContain("unless you have texted STOP");
    // The rows wait for the payment provider's customer to be gone (docs/deletion.md, rule 5).
    expect(DELETE_HAPPENS_ROWS).not.toMatch(/at once/);
    expect(DELETE_HAPPENS_ROWS).toContain("finishes as soon as the provider answers");
    expect(html).not.toMatch(/ends now|One last text confirms it/);
    // What is not deleted holds everything the privacy policy's list does.
    expect(html).toContain(escapeHtml(DELETE_STAYS));
    for (const kept of [
      "payment provider",
      "texting provider",
      "AI model provider",
      "one-way hash",
    ]) {
      expect(DELETE_STAYS, kept).toContain(kept);
    }
  });

  it("is matched by the privacy draft: a sign-in asked for, and a provider that cannot be reached", async () => {
    const privacy = await (await h.ambaron.http.request("/privacy")).text();
    const section = /<section[^>]*id="delete"[\s\S]*?<\/section>/.exec(privacy)?.[0] ?? "";
    expect(section).toContain("you are first asked to sign in again");
    expect(section).not.toContain("first texts you a new sign-in link");
    expect(section).toContain(
      "If the payment provider cannot be reached at that moment, your account is closed at once and the deletion finishes as soon as the provider answers.",
    );
  });

  it("stands in the account's frame under the Account view, and holds the form: the word's field, the token, the button and the ways back", async () => {
    const b = await buyer();
    const response = await h.ambaron.http.request("/account/delete", {
      headers: { cookie: b.cookie },
    });
    expect(response.status).toBe(200);
    expectPrivate(response, "the page");
    const html = await response.text();
    expectNoScript(html, "the page");
    // The frame: the list with no item marked, since the page is under a view and is none of them,
    // and "Back" over the heading to the Account view.
    const list = /<nav class="kt-account__nav" aria-label="Your account">[\s\S]*?<\/nav>/.exec(
      html,
    )?.[0];
    expect(list).toContain('<a href="/account/details">');
    expect(list).not.toContain("aria-current");
    expect(html).toMatch(/<a class="kt-account__back" href="\/account\/details">[\s\S]*?Back<\/a>/);
    expect(html.indexOf('class="kt-account__back"')).toBeLessThan(
      html.indexOf('id="delete-title"'),
    );
    expect(html).toContain('<h1 class="kt-account__title" id="delete-title">Delete my data</h1>');
    expect(html).toContain(
      '<form class="kt-account__delform" method="post" action="/account/delete#confirm">',
    );
    // The form lands its answer on its own group, which carries the anchor's id.
    expect(html).toContain(
      '<section class="kt-account__sec kt-account__sec--tight" id="confirm" aria-labelledby="delete-confirm">',
    );
    expect(html).toContain(`<input type="hidden" name="form" value="${b.token}">`);
    expect(html).toContain('<label for="confirm-word">Type DELETE to confirm</label>');
    expect(html).toContain(
      '<input type="text" id="confirm-word" name="confirm" maxlength="40" autocomplete="off" autocapitalize="characters" spellcheck="false" required>',
    );
    // Every id once, so the anchor names one place.
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(html).toContain(
      '<button class="btn btn--lg btn--block kt-account__del" type="submit">Delete everything</button>',
    );
    expect(html).toContain(
      '<a class="kt-account__keep" href="/account/details">Keep my account</a>',
    );
    expect(html).toContain('href="/privacy#delete"');
    // Signed in: the nav shows the account.
    expect(html).toContain(
      '<a class="kt-nav__login" href="/account" aria-current="page">Account</a>',
    );
    // Who is signed in is at the panel's foot, as on every view: the number masked, never whole.
    expect(html).toContain(`+*******${b.phone.slice(-4)}`);
    expect(html).not.toContain(b.phone);
    expect(html).not.toContain(b.phone.slice(2));
  });

  it("shows the function's sentence and no form for a buyer it refuses, and sign-in for one it does not know", async () => {
    const deletions = new StandInDeletions();
    const app = siteWith(deletions);
    const b = await buyer();
    deletions.standing = { allowed: false, reason: "has_pass_rows" };
    const refused = await app.request("/account/delete", { headers: { cookie: b.cookie } });
    expect(refused.status).toBe(200);
    expectPrivate(refused, "refused");
    const html = await refused.text();
    expectNoScript(html, "refused");
    expect(html).toContain(escapeHtml(PASS_REFUSAL_TEXT));
    expect(html).not.toContain("<form");
    expect(html).toContain('href="/account/details">Back to your account</a>');

    deletions.standing = { allowed: false, reason: "not_found" };
    const unknown = await app.request("/account/delete", { headers: { cookie: b.cookie } });
    expect(unknown.status).toBe(303);
    expect(unknown.headers.get("location")).toBe("/signin");
    expect(deletions.calls.map(([call]) => call)).toEqual(["check", "check"]);
  });
});

describe("a session made too long ago", () => {
  it("gets the sign-in again panel at the page and at the button, and nothing is deleted", async () => {
    const b = await buyer();
    h.clock.advanceMinutes(DELETE_FRESH_MS / 60_000 + 1);
    const page = await h.ambaron.http.request("/account/delete", { headers: { cookie: b.cookie } });
    expect(page.status).toBe(200);
    expectPrivate(page, "the panel");
    const html = await page.text();
    expectNoScript(html, "the panel");
    expect(html).toContain("Sign in again to do this");
    expect(html).toContain(FRESH_SIGN_IN_SENTENCE);
    expect(html).toContain(
      '<form class="kt-signin__acts" method="post" action="/account/delete/sign-in">',
    );
    expect(html).toContain('href="/account/details">Back to your account</a>');
    expect(html).toContain(`<input type="hidden" name="form" value="${b.token}">`);
    expect(html).not.toContain('name="confirm"');

    const pressed = await post("/account/delete", b, { form: b.token, confirm: "DELETE" });
    expect(pressed.status).toBe(403);
    expect(await pressed.text()).toContain(FRESH_SIGN_IN_SENTENCE);
    expect(clearsCookie(pressed)).toBe(false);
    expect(await exists(b.customerId)).toBe(true);
  });

  it("is fresh again after the texted link: the new session reaches the page", async () => {
    const b = await buyer();
    h.clock.advanceMinutes(DELETE_FRESH_MS / 60_000 + 1);
    const asked = await post("/account/delete/sign-in", b, { form: b.token });
    expect(asked.status).toBe(200);
    expect(await asked.text()).toContain(LINK_ON_ITS_WAY_SENTENCE);
    const cookie = await tap(lastLink(h, b.phone));
    const page = await h.ambaron.http.request("/account/delete", { headers: { cookie } });
    expect(await page.text()).toContain('name="confirm"');
  });
});

describe("a session dated in the future", () => {
  /** Runs `check` with the server's clock set `minutes` before the buyer's sign-in, then puts it back. */
  async function behind<T>(minutes: number, check: () => Promise<T>): Promise<T> {
    h.clock.advanceMinutes(-minutes);
    try {
      return await check();
    } finally {
      h.clock.advanceMinutes(minutes);
    }
  }

  it("is not fresh a minute and a half ahead, at the page or at the button", async () => {
    const b = await buyer();
    await behind(1.5, async () => {
      const page = await h.ambaron.http.request("/account/delete", {
        headers: { cookie: b.cookie },
      });
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain(FRESH_SIGN_IN_SENTENCE);
      expect(html).not.toContain('name="confirm"');
      const pressed = await post("/account/delete", b, { form: b.token, confirm: "DELETE" });
      expect(pressed.status).toBe(403);
      expect(await pressed.text()).toContain(FRESH_SIGN_IN_SENTENCE);
    });
    expect(await exists(b.customerId)).toBe(true);
  });

  it("is fresh thirty seconds ahead, for two servers' clocks", async () => {
    const b = await buyer();
    await behind(0.5, async () => {
      const page = await h.ambaron.http.request("/account/delete", {
        headers: { cookie: b.cookie },
      });
      expect(await page.text()).toContain('name="confirm"');
      const pressed = await post("/account/delete", b, { form: b.token, confirm: "DELETE" });
      expect(pressed.status).toBe(200);
    });
    expect(await exists(b.customerId)).toBe(false);
    expect(SESSION_CLOCK_SKEW_MS).toBe(60_000);
  });
});

describe("the fresh sign-in", () => {
  async function chatLinks(customerId: string): Promise<number> {
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ total: count() })
        .from(signinLinks)
        .where(and(eq(signinLinks.customerId, customerId), eq(signinLinks.via, "chat"))),
    );
    return row?.total ?? 0;
  }

  /** A buyer whose sign-in is too old to delete with, the one case the panel's button is for. */
  async function staleBuyer(): Promise<Buyer> {
    const b = await buyer();
    h.clock.advanceMinutes(DELETE_FRESH_MS / 60_000 + 1);
    return b;
  }

  it("sends a fresh session, and a buyer the deletion does not allow, back to the page, and texts nothing", async () => {
    const fresh = await buyer();
    const count = h.messaging.bodies(fresh.phone).length;
    const asked = await post("/account/delete/sign-in", fresh, { form: fresh.token });
    expect(asked.status).toBe(303);
    expect(asked.headers.get("location")).toBe("/account/delete");
    expect(h.messaging.bodies(fresh.phone)).toHaveLength(count);
    expect(await chatLinks(fresh.customerId)).toBe(0);

    const deletions = new StandInDeletions();
    const app = siteWith(deletions);
    const asking = vi.spyOn(h.ambaron.account, "deleteSignIn");
    for (const reason of ["has_pass_rows", "not_found"] as const) {
      const b = await staleBuyer();
      deletions.standing = { allowed: false, reason };
      const refused = await post("/account/delete/sign-in", b, { form: b.token }, app);
      expect(refused.status, reason).toBe(303);
      expect(refused.headers.get("location"), reason).toBe("/account/delete");
      expect(await chatLinks(b.customerId), reason).toBe(0);
    }
    expect(asking).not.toHaveBeenCalled();
    asking.mockRestore();
  });

  it("says the text was not sent when the texting provider refuses it for STOP, and sends nothing again", async () => {
    const b = await staleBuyer();
    h.messaging.optOutAtProvider(b.phone);
    try {
      const refusedBefore = h.messaging.refusedAsOptedOut.length;
      const answer = await post("/account/delete/sign-in", b, { form: b.token });
      expect(answer.status).toBe(502);
      expectPrivate(answer, "not sent");
      const html = await answer.text();
      expectNoScript(html, "not sent");
      expect(html).toContain("The text was not sent");
      expect(html).toContain(LINK_NOT_SENT_SENTENCE);
      expect(html).not.toContain("Check your texts");
      // One request, refused, and none after it.
      expect(h.messaging.refusedAsOptedOut).toHaveLength(refusedBefore + 1);
    } finally {
      h.messaging.optedOutAtProvider.delete(b.phone);
    }
    // Once the provider takes texts again, the button works as before.
    const again = await post("/account/delete/sign-in", b, { form: b.token });
    expect(await again.text()).toContain("Check your texts");
  });

  it("says Check your texts while the text's outcome is unknown: it may arrive", async () => {
    const b = await staleBuyer();
    h.messaging.mode = "unknown";
    try {
      const answer = await post("/account/delete/sign-in", b, { form: b.token });
      expect(answer.status).toBe(200);
      expect(await answer.text()).toContain(LINK_ON_ITS_WAY_SENTENCE);
    } finally {
      h.messaging.mode = "ok";
    }
  });

  it("texts one sign-in link to the session's buyer, counted with the chat's links and not the form's", async () => {
    const b = await staleBuyer();
    // The public form, which anyone can fill in with the buyer's number, is used up for the hour.
    for (let i = 1; i < LINKS_PER_HOUR; i += 1) {
      await h.ambaron.http.request("/signin", form({ phone: b.phone }));
      await h.ambaron.account.settled();
    }
    const sentBefore = h.messaging.bodies(b.phone).length;
    await h.ambaron.http.request("/signin", form({ phone: b.phone }));
    await h.ambaron.account.settled();
    expect(h.messaging.bodies(b.phone)).toHaveLength(sentBefore);

    // The buyer's own request still goes, as the chat's.
    expect(await chatLinks(b.customerId)).toBe(0);
    const asked = await post("/account/delete/sign-in", b, { form: b.token });
    expect(asked.status).toBe(200);
    expectPrivate(asked, "check your texts");
    const html = await asked.text();
    expectNoScript(html, "check your texts");
    expect(html).toContain("Check your texts");
    expect(await chatLinks(b.customerId)).toBe(1);
    const sent = h.messaging.bodies(b.phone).at(-1) ?? "";
    expect(sent).toMatch(LINK);
    expect(withoutLink(sent)).toBe(SIGNIN_TEXT);
    expect(sent).not.toContain(b.token);

    // The chat's own limit holds: at the hour's limit the panel says so and nothing is sent.
    for (let i = 1; i < LINKS_PER_HOUR; i += 1) {
      expect((await post("/account/delete/sign-in", b, { form: b.token })).status).toBe(200);
    }
    const count = h.messaging.bodies(b.phone).length;
    const limited = await post("/account/delete/sign-in", b, { form: b.token });
    expect(limited.status).toBe(429);
    expect(await limited.text()).toContain(LINK_LIMIT_SENTENCE);
    expect(h.messaging.bodies(b.phone)).toHaveLength(count);
    expect(await chatLinks(b.customerId)).toBe(LINKS_PER_HOUR);
    expect(await exists(b.customerId)).toBe(true);
  });

  it("refuses a wrong form token and a form from another site, and texts nothing", async () => {
    const b = await buyer();
    const count = h.messaging.bodies(b.phone).length;
    const wrong = await post("/account/delete/sign-in", b, { form: "0".repeat(64) });
    expect(wrong.status).toBe(403);
    // The refusal's way back is the Account view, where "Delete my data" is.
    expect(await wrong.text()).toContain(REFUSAL_BACK);
    const elsewhere = await h.ambaron.http.request(
      "/account/delete/sign-in",
      form({ form: b.token }, { cookie: b.cookie, "sec-fetch-site": "cross-site" }),
    );
    expect(elsewhere.status).toBe(403);
    expect(await elsewhere.text()).toContain(REFUSAL_BACK);
    expect(h.messaging.bodies(b.phone)).toHaveLength(count);
    expect(await chatLinks(b.customerId)).toBe(0);
  });

  it("answers a throw with its panel and one fixed line, and never the error's words", async () => {
    const b = await staleBuyer();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrown = vi
      .spyOn(h.ambaron.account, "deleteSignIn")
      .mockRejectedValueOnce(new Error("words of the database with +15551234567"));
    const answer = await post("/account/delete/sign-in", b, { form: b.token });
    expect(answer.status).toBe(503);
    expect(await answer.text()).toContain("No link yet");
    expect(logged.mock.calls).toEqual([["account: POST /account/delete/sign-in failed (Error)"]]);
    thrown.mockRestore();
    logged.mockRestore();
  });
});

/**
 * A form POST whose body is held back until `release` is called, as a slow or hostile sender can
 * hold it: the request reaches the route at once, and the form's bytes come only later.
 */
function heldBack(
  path: string,
  b: Buyer,
  fields: Record<string, string>,
): { request: Request; release: () => void } {
  const bytes = new TextEncoder().encode(new URLSearchParams(fields).toString());
  let release: () => void = () => {
    throw new Error("the body's stream has not started");
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      release = () => {
        controller.enqueue(bytes);
        controller.close();
      };
    },
  });
  const init = {
    method: "POST",
    // With its length declared, the limit on a form's size lets the request through before the
    // body has come (src/site/policy.ts), as a server does for any sender.
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "content-length": String(bytes.length),
      cookie: b.cookie,
    },
    body,
    // Node's fetch needs this for a body that is a stream.
    duplex: "half",
  } as RequestInit;
  return { request: new Request(`${BASE}${path}`, init), release: () => release() };
}

describe("a form whose body arrives after the session was ended", () => {
  it("deletes nothing and texts nothing, and is sent to sign in", async () => {
    for (const path of ["/account/delete", "/account/delete/sign-in"]) {
      const b = await buyer();
      if (path === "/account/delete/sign-in") {
        h.clock.advanceMinutes(DELETE_FRESH_MS / 60_000 + 1);
      }
      const texted = h.messaging.bodies(b.phone).length;
      const reads = vi.spyOn(h.ambaron.account, "session");
      const held = heldBack(path, b, { form: b.token, confirm: "DELETE" });
      const answering = h.ambaron.http.request(held.request);
      // Long enough for a route that reads the session before the body to have read it.
      for (let waited = 0; waited < 40 && reads.mock.calls.length === 0; waited += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(reads, `${path}: the session is read only once the form is in`).not.toHaveBeenCalled();
      reads.mockRestore();
      // Signed out in another tab while the form is still on its way.
      const out = await post("/signout", b, { form: b.token });
      expect(out.headers.get("location"), path).toBe("/");
      held.release();
      const answer = await answering;
      expect(answer.status, path).toBe(303);
      expect(answer.headers.get("location"), path).toBe("/signin");
      expect(await exists(b.customerId), path).toBe(true);
      expect(h.messaging.bodies(b.phone), path).toHaveLength(texted);
    }
  });
});

describe("the typed word", () => {
  it("deletes nothing for a wrong word, an empty one, a wrong token or a form from another site", async () => {
    const b = await buyer();
    for (const typed of [
      "",
      "   ",
      "DELET",
      "delete please",
      "DELETE DELETE",
      "yes",
      "D E L E T E",
    ]) {
      const answer = await post("/account/delete", b, { form: b.token, confirm: typed });
      expect(answer.status, typed).toBe(400);
      expectPrivate(answer, typed);
      const html = await answer.text();
      expectNoScript(html, typed);
      expect(html, typed).toContain(DELETE_WRONG_WORD);
      // The field is marked, and the anchor the form was sent to is on this answer, at the group
      // that holds the line, so a phone lands on it.
      expect(html, typed).toContain(
        'id="confirm-word" name="confirm" maxlength="40" autocomplete="off" autocapitalize="characters" spellcheck="false" required aria-invalid="true" aria-describedby="confirm-problem">',
      );
      const group =
        /<section class="kt-account__sec kt-account__sec--tight" id="confirm"[\s\S]*?<\/section>/.exec(
          html,
        )?.[0];
      expect(group, typed).toContain(`id="confirm-problem" role="alert">${DELETE_WRONG_WORD}</p>`);
      expect(html, typed).toContain('action="/account/delete#confirm"');
      // What was typed is never written back.
      if (typed.trim() !== "") {
        expect(html, typed).not.toContain(`value="${typed}"`);
      }
    }
    // No field at all.
    expect((await post("/account/delete", b, { form: b.token })).status).toBe(400);
    const wrongToken = await post("/account/delete", b, {
      form: "0".repeat(64),
      confirm: "DELETE",
    });
    expect(wrongToken.status).toBe(403);
    const refusal = await wrongToken.text();
    expect(refusal).toContain("Nothing was changed");
    expect(refusal).toContain(REFUSAL_BACK);
    const noToken = await post("/account/delete", b, { confirm: "DELETE" });
    expect(noToken.status).toBe(403);
    const elsewhere = await h.ambaron.http.request(
      "/account/delete",
      form(
        { form: b.token, confirm: "DELETE" },
        { cookie: b.cookie, "sec-fetch-site": "cross-site" },
      ),
    );
    expect(elsewhere.status).toBe(403);
    expect(await elsewhere.text()).toContain(REFUSAL_BACK);
    expect(await exists(b.customerId)).toBe(true);
    // Still signed in.
    const account = await h.ambaron.http.request("/account", { headers: { cookie: b.cookie } });
    expect(account.status).toBe(200);
  });

  it("deletes for DELETE, ' delete ' and Delete: rows gone, cookie cleared, the old cookie opens nothing", async () => {
    const visitorsPage = await visitors();
    expect(barOf(visitorsPage)).toContain(">Log in</a>");
    expect(footOf(visitorsPage)).toContain(">Log in</a>");
    for (const typed of ["DELETE", " delete ", "Delete"]) {
      const b = await buyer();
      const answer = await post("/account/delete", b, { form: b.token, confirm: typed });
      expect(answer.status, typed).toBe(200);
      expectPrivate(answer, typed);
      expect(clearsCookie(answer), typed).toBe(true);
      const html = await answer.text();
      expectNoScript(html, typed);
      expect(html, typed).toContain("Your data is deleted");
      expect(html, typed).toContain(DELETED_SENTENCE);
      expect(html, typed).toContain('href="/">Go to the home page</a>');
      // Signed out from this moment: the nav offers no account.
      expect(html, typed).toContain(">Log in</a>");
      expect(html, typed).not.toMatch(/>Account<\/a>|href="\/account/);
      // It says no last text confirms it: a buyer who said STOP is sent none.
      expect(html, typed).not.toMatch(/last text/i);
      // The reader is signed out, so the bar and the footer are a signed-out visitor's on a public
      // page, to the letter: nothing of the account is left in either.
      expect(html, typed).not.toContain("aria-current");
      expect(barOf(html), typed).toBe(barOf(visitorsPage));
      expect(footOf(html), typed).toBe(footOf(visitorsPage));

      expect(await exists(b.customerId), typed).toBe(false);
      const again = await h.ambaron.http.request("/account", { headers: { cookie: b.cookie } });
      expect(again.status, typed).toBe(303);
      expect(again.headers.get("location"), typed).toBe("/signin");
      const page = await h.ambaron.http.request("/account/delete", {
        headers: { cookie: b.cookie },
      });
      expect(page.status, typed).toBe(303);
    }
  });
});

describe("each answer of the function", () => {
  it("is shown from the answer alone, with its status and whether the cookie is cleared", async () => {
    const deletions = new StandInDeletions();
    const app = siteWith(deletions);
    const visitorsPage = await visitors();
    const cases: {
      answer: StandInDeletions["answer"];
      status: number;
      says: string;
      cleared: boolean;
    }[] = [
      { answer: { status: "deleted" }, status: 200, says: DELETED_SENTENCE, cleared: true },
      { answer: { status: "started" }, status: 200, says: DELETING_SENTENCE, cleared: true },
      { answer: { status: "not_found" }, status: 200, says: DELETED_SENTENCE, cleared: true },
      {
        answer: { status: "refused", reason: "has_pass_rows" },
        status: 409,
        says: escapeHtml(PASS_REFUSAL_TEXT),
        cleared: false,
      },
      { answer: "throw", status: 503, says: DELETE_FAILED_SENTENCE, cleared: false },
    ];
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // Every read of a session by the account service is written into the same list as the
    // function's calls, in the order they happen: a page written from anything but the answer
    // would read the session again after the call.
    const account = h.ambaron.account;
    const readSession = account.session.bind(account);
    const reads = vi.spyOn(account, "session").mockImplementation(async (secret) => {
      deletions.calls.push(["session", "read"]);
      return readSession(secret);
    });
    for (const each of cases) {
      const label = each.answer === "throw" ? "throw" : each.answer.status;
      const b = await buyer();
      deletions.answer = each.answer;
      deletions.calls = [];
      const answer = await post("/account/delete", b, { form: b.token, confirm: "DELETE" }, app);
      expect(answer.status, label).toBe(each.status);
      expectPrivate(answer, label);
      expect(clearsCookie(answer), label).toBe(each.cleared);
      if (!each.cleared) {
        expect(answer.headers.get("set-cookie"), label).toBeNull();
      }
      const html = await answer.text();
      expectNoScript(html, label);
      expect(html, label).toContain(each.says);
      // One read of the session, before the call, and nothing after it; the customer the function
      // was asked about is the session's.
      expect(deletions.calls, label).toEqual([
        ["session", "read"],
        ["deleteBuyer", b.customerId],
      ]);
      if (each.cleared) {
        // Signed out from this answer on, whichever of the three it is: the bar and the footer
        // are a signed-out visitor's, to the letter, and nothing links to the account.
        expect(html, label).not.toMatch(/>Account<\/a>|>Your account<\/a>|href="\/account/);
        expect(html, label).not.toContain("aria-current");
        expect(barOf(html), label).toBe(barOf(visitorsPage));
        expect(footOf(html), label).toBe(footOf(visitorsPage));
      } else {
        // Nothing was deleted: still signed in, with the signed-in nav.
        expect(html, label).toContain(
          '<a class="kt-nav__login" href="/account" aria-current="page">Account</a>',
        );
      }
      if (each.answer === "throw") {
        expect(html).toContain('href="/account/delete">Try again</a>');
      }
    }
    reads.mockRestore();
    // The throw is logged as one fixed line with the error's class, never its words.
    expect(logged.mock.calls).toEqual([["account: POST /account/delete failed (Error)"]]);
    logged.mockRestore();
  });
});
