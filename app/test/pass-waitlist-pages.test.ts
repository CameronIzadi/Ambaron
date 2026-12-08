// The Buying Pass's waitlist pages (docs/pass-waitlist.md): /waitlist and /waitlist/leave as the
// app serves them, for a visitor and for a signed-in buyer, with the private class's headers, the
// form token behind a session, the limits, and no typed address in a log line or an answer.
// Every number and address here is invented.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SIGNUPS_PER_ADDRESS } from "../src/account/service.js";
import { US_STATES } from "../src/account/waitlist.js";
import type { Database } from "../src/db/client.js";
import { passWaitlist } from "../src/db/schema/pass.js";
import { customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { sessionCookieName } from "../src/http/account.js";
import { registerPassWaitlist } from "../src/http/pass-waitlist.js";
import { PRIVATE_CSP, registerEveryAnswersHeaders } from "../src/site/policy.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
let h: Harness;
beforeAll(async () => {
  database = await freshDatabase();
  // The harness sells the pass (PASS_SALES=on), so Florida is the one open state here.
  h = harness(database, { script: replyOnce("Hi!") });
});
afterAll(async () => {
  await database.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

let counter = 0;
function address(name: string): string {
  counter += 1;
  return `${name}.${counter}@example.org`;
}

function form(fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  };
}

async function page(
  path: string,
  init?: RequestInit,
  app: Hono = h.ambaron.http,
): Promise<{ status: number; html: string; response: Response }> {
  const response = await app.request(path, init);
  return { status: response.status, html: await response.text(), response };
}

/**
 * What a page holds inside <main>: the site's bar (its Product button, its words on the plans) and
 * its footer are every page's, so what a waitlist page itself says is counted here alone.
 */
function mainOf(html: string): string {
  const start = html.indexOf("<main>");
  const end = html.indexOf("</main>");
  expect(start, "a <main>").toBeGreaterThanOrEqual(0);
  expect(end, "a </main>").toBeGreaterThan(start);
  return html.slice(start, end);
}

function expectPrivate(response: Response, label: string): void {
  expect(response.headers.get("content-security-policy"), label).toBe(PRIVATE_CSP);
  expect(response.headers.get("cache-control"), label).toBe("no-store");
  expect(response.headers.get("referrer-policy"), label).toBe("no-referrer");
  expect(response.headers.get("x-content-type-options"), label).toBe("nosniff");
}

function expectNoScript(html: string, label: string): void {
  expect(html, label).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i);
  expect(html, label).toContain('<meta name="robots" content="noindex">');
}

async function rowsOfEmail(email: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passWaitlist).where(eq(passWaitlist.emailKey, email.toLowerCase())),
  );
}

async function rowsOfBuyer(customerId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx.select().from(passWaitlist).where(eq(passWaitlist.customerId, customerId)),
  );
}

/** A buyer who has texted, signed in by a texted link: their cookie, customer id and form token. */
async function signedInBuyer(): Promise<{ cookie: string; customerId: string; token: string }> {
  const phone = newPhone();
  await h.text(phone, "hi");
  const customerId = (await h.scopeFor(phone)).customerId;
  h.ambaron.account.requestLink(phone);
  await h.ambaron.account.settled();
  const link = /sign-in-link\/([A-Za-z0-9_-]{43})/.exec(h.messaging.bodies(phone).at(-1) ?? "");
  const secret = await h.ambaron.account.redeemLink(link?.[1] ?? "");
  if (!secret) {
    throw new Error("the sign-in link did not work");
  }
  const cookie = `${sessionCookieName(h.ambaron.config.PUBLIC_BASE_URL)}=${secret}`;
  const form = await page("/waitlist", { headers: { cookie } });
  const token = /name="form" value="([0-9a-f]{64})"/.exec(form.html)?.[1];
  if (!token) {
    throw new Error("the signed-in form has no token");
  }
  return { cookie, customerId, token };
}

describe("the form, for a visitor", () => {
  it("is a private page with the list of states, one email field, one button and the quiet line", async () => {
    const { status, html, response } = await page("/waitlist");
    expect(status).toBe(200);
    expectPrivate(response, "GET /waitlist");
    expectNoScript(html, "GET /waitlist");
    expect(html).toContain('<form class="kt-ask__form" method="post" action="/waitlist">');
    expect(html).toContain('<select id="state" name="state" required>\n<option value=""></option>');
    for (const [code, name] of US_STATES) {
      expect(html).toContain(`<option value="${code}">${name}</option>`);
    }
    expect(html).toMatch(
      /<input type="email" id="email" name="email" maxlength="254" autocomplete="email" [^>]*required/,
    );
    expect(mainOf(html).match(/<button /g)).toHaveLength(1);
    expect(html).toContain(">Join the waitlist</button>");
    // The pass is stated as a product, in the present tense, with where it is available.
    expect(html).toContain(
      '<p class="kt-ask__text">The Buying Pass is for buyers in Florida, and more states follow. Join the waitlist, and Ambaron will email you when it opens in yours.</p>',
    );
    expect(mainOf(html)).not.toMatch(
      /not on sale|as planned|opens first|one state at a time|would/i,
    );
    expect(html).toContain(
      '<p class="kt-ask__small">Free, Plus and Family are open in every state now. Your email address is used only to email you about the Buying Pass in your state. <a class="kt-link" href="/waitlist/leave">Leave the waitlist</a></p>',
    );
    // No session token on a visitor's form, and the signed-out nav.
    expect(html).not.toContain('name="form"');
    expect(html).toContain(">Log in</a>");
  });
});

describe("joining as a visitor", () => {
  it("lists the address for the state and answers the same bytes for a repeat, kept as a row of its own", async () => {
    const email = address("Rosa");
    const first = await page("/waitlist", form({ state: "CA", email }));
    expect(first.status).toBe(200);
    expectPrivate(first.response, "POST /waitlist");
    expectNoScript(first.html, "POST /waitlist");
    expect(first.html).toContain(">You're on the waitlist</h1>");
    expect(first.html).toContain(
      "Ambaron will email you when the Buying Pass opens in California. Free, Plus and Family are open to you now.",
    );
    // One way onward for a visitor: starting on Free.
    expect(first.html).toContain(
      '<a class="btn btn--lg btn--block" href="/signup">Get started</a>',
    );
    const again = await page("/waitlist", form({ state: "CA", email: email.toUpperCase() }));
    expect(again.status).toBe(200);
    expect(again.html).toBe(first.html);
    expect(await rowsOfEmail(email)).toHaveLength(2);
    // Another state is another row.
    expect((await page("/waitlist", form({ state: "NJ", email }))).status).toBe(200);
    expect((await rowsOfEmail(email)).map((row) => row.state).sort()).toEqual(["CA", "CA", "NJ"]);
  });

  it("stores nothing for a bad address or no state, and writes back only the state chosen", async () => {
    const email = address("typed.back");
    const cases: [Record<string, string>, string][] = [
      [{ state: "GA", email: "not an address" }, "Please enter your email address"],
      [{ state: "", email }, "Please choose your state."],
      [{ state: "XX", email }, "Please choose your state."],
      [{ email: "nope" }, "Please choose your state and enter your email address"],
      [{}, "Please choose your state and enter your email address"],
    ];
    for (const [fields, line] of cases) {
      const answer = await page("/waitlist", form(fields));
      expect(answer.status, JSON.stringify(fields)).toBe(400);
      expectPrivate(answer.response, JSON.stringify(fields));
      expect(answer.html).toContain(line);
      expect(answer.html).not.toContain(email);
      expect(answer.html).not.toContain("not an address");
      expect(answer.html).not.toContain('value="nope"');
    }
    expect(await rowsOfEmail(email)).toEqual([]);
    const chosen = await page("/waitlist", form({ state: "GA", email: "not an address" }));
    expect(chosen.html).toContain('<option value="GA" selected>Georgia</option>');
    expect(chosen.html.match(/ selected>/g)).toHaveLength(1);
  });

  it("answers Florida with the open page and stores nothing, while the pass is sold there", async () => {
    const email = address("florida");
    const answer = await page("/waitlist", form({ state: "FL", email }));
    expect(answer.status).toBe(200);
    expect(answer.html).toContain("The Buying Pass is open in Florida");
    expect(answer.html).toContain(
      'To buy it, <a class="kt-link" href="/signup">get started</a>, then ask Ambaron in a text to contact dealers about a car you are watching.',
    );
    expect(await rowsOfEmail(email)).toEqual([]);
  });

  it("puts the typed address in no log line, no answer and no address", async () => {
    const said: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        said.push(args.map(String).join(" "));
      });
    }
    const email = address("secret.person");
    const answers = [
      await page("/waitlist", form({ state: "OH", email })),
      await page("/waitlist", form({ state: "FL", email })),
      await page("/waitlist", form({ state: "", email })),
      await page("/waitlist/leave", form({ email })),
    ];
    for (const answer of answers) {
      expect(answer.html).not.toContain(email);
      expect(answer.html).not.toContain("secret.person");
      expect(answer.response.headers.get("location")).toBe(null);
    }
    expect(said.join("\n")).not.toContain("secret.person");
  });
});

describe("with payments off, as in production before Stripe is connected", () => {
  it("says Free alone is open, on the form and on the answer to a join", async () => {
    const app = new Hono();
    registerEveryAnswersHeaders(app);
    registerPassWaitlist(app, {
      db: h.ambaron.db,
      now: () => h.clock.now(),
      settings: { PASS_SALES: "off", AMBARON_ENV: "production", PAYMENTS: undefined },
      vault: h.ambaron.vault,
      site: {
        account: h.ambaron.account,
        baseUrl: "https://ambaron.test",
        clientAddressHeader: undefined,
      },
    });
    const empty = await page("/waitlist", undefined, app);
    expect(empty.html).toContain(
      '<p class="kt-ask__small">Free is open in every state now. Your email address is used only to email you about the Buying Pass in your state.',
    );
    const joined = await page("/waitlist", form({ state: "OR", email: address("free") }), app);
    expect(joined.html).toContain(
      "Ambaron will email you when the Buying Pass opens in Oregon. Free is open to you now.",
    );
    for (const answer of [empty, joined]) {
      expect(mainOf(answer.html)).not.toContain("Plus");
    }
  });
});

describe("the limits", () => {
  /** The waitlist's routes alone, reading the visitor's address from a header. */
  function siteWith(header: string | undefined): Hono {
    const app = new Hono();
    registerEveryAnswersHeaders(app);
    registerPassWaitlist(app, {
      db: h.ambaron.db,
      now: () => h.clock.now(),
      settings: { PASS_SALES: "off", AMBARON_ENV: "test", PAYMENTS: undefined },
      vault: h.ambaron.vault,
      site: {
        account: h.ambaron.account,
        baseUrl: "https://ambaron.test",
        clientAddressHeader: header,
      },
    });
    return app;
  }

  it("holds one network address to the sign-up form's number a day, with a limit page of its own", async () => {
    const app = siteWith("true-client-ip");
    const from = { "true-client-ip": "192.0.2.61" };
    for (let i = 0; i < SIGNUPS_PER_ADDRESS; i += 1) {
      const joined = await page(
        "/waitlist",
        form({ state: "TX", email: address("limit") }, from),
        app,
      );
      expect(joined.status, String(i)).toBe(200);
    }
    const over = address("over");
    const refused = await page("/waitlist", form({ state: "TX", email: over }, from), app);
    expect(refused.status).toBe(429);
    expectPrivate(refused.response, "the limit");
    expect(refused.html).toContain("Try again later");
    expect(refused.html).toContain("Too many requests have been made for now.");
    // Joining the waitlist is not a sign-up, and the page does not call it one.
    expect(refused.html).not.toContain("sign-ups");
    expect(await rowsOfEmail(over)).toEqual([]);
    // Another visitor is not held by it.
    const other = await page(
      "/waitlist",
      form({ state: "TX", email: over }, { "true-client-ip": "192.0.2.62" }),
      app,
    );
    expect(other.status).toBe(200);
    // With PASS_SALES off, Florida is a state to wait for like any other.
    const florida = await page(
      "/waitlist",
      form({ state: "FL", email: over }, { "true-client-ip": "192.0.2.62" }),
      app,
    );
    expect(florida.html).toContain("opens in Florida");
  });
});

describe("a signed-in buyer", () => {
  it("sees no email field, the states they are on the list for, and joins by the form token alone", async () => {
    const buyer = await signedInBuyer();
    const empty = await page("/waitlist", { headers: { cookie: buyer.cookie } });
    expect(empty.html).not.toContain('name="email"');
    expect(empty.html).not.toContain("You are on the waitlist for");
    expect(empty.html).toContain(
      '<p class="kt-ask__small">Free, Plus and Family are open in every state now. Ambaron will send that email to the address on your account. <a class="kt-link" href="/waitlist/leave">Leave the waitlist</a></p>',
    );
    expect(empty.html).not.toContain("used only");
    expect(empty.html).toContain('<a class="kt-nav__login" href="/account"');
    const typed = address("ignored");
    for (const state of ["GA", "OH", "GA"]) {
      const joined = await page(
        "/waitlist",
        form({ state, form: buyer.token, email: typed }, { cookie: buyer.cookie }),
      );
      expect(joined.status).toBe(200);
      expect(joined.html).toContain("Ambaron will email you when the Buying Pass opens in");
    }
    const rows = await rowsOfBuyer(buyer.customerId);
    expect(rows.map((row) => [row.state, row.email]).sort()).toEqual([
      ["GA", null],
      ["OH", null],
    ]);
    // The typed address was not read.
    expect(await rowsOfEmail(typed)).toEqual([]);
    const listed = await page("/waitlist", { headers: { cookie: buyer.cookie } });
    expect(listed.html).toContain("You are on the waitlist for Georgia and Ohio.");
  });

  it("is refused without the session's form token, and nothing is stored", async () => {
    const buyer = await signedInBuyer();
    for (const token of [undefined, "0".repeat(64)]) {
      const refused = await page(
        "/waitlist",
        form({ state: "GA", ...(token ? { form: token } : {}) }, { cookie: buyer.cookie }),
      );
      expect(refused.status).toBe(403);
      expectPrivate(refused.response, "a refused buyer's form");
      expect(refused.html).toContain("Nothing was changed");
    }
    expect(await rowsOfBuyer(buyer.customerId)).toEqual([]);
  });

  it("gets the open page for Florida, and stores nothing", async () => {
    const buyer = await signedInBuyer();
    const answer = await page(
      "/waitlist",
      form({ state: "FL", form: buyer.token }, { cookie: buyer.cookie }),
    );
    expect(answer.html).toContain("The Buying Pass is open in Florida");
    expect(answer.html).toContain(
      "To buy it, ask Ambaron in a text to contact dealers about a car you are watching.",
    );
    expect(await rowsOfBuyer(buyer.customerId)).toEqual([]);
  });
});

describe("a signed-in buyer whose account is being deleted or is gone", () => {
  /**
   * The waitlist's routes with a session that was read before the deletion began: the account
   * service's own lookup refuses a closing buyer's session, so this stands for the request whose
   * lookup committed just before the deletion's door closed.
   */
  function siteWithSession(session: { customerId: string; formToken: string }): Hono {
    const account: typeof h.ambaron.account = Object.create(h.ambaron.account);
    // The account's later pieces added these to a session: any values will do here.
    account.session = async () => ({
      ...session,
      id: "00000000-0000-4000-8000-000000000001",
      via: "link",
      byTextedLink: true,
      signedInAt: h.clock.now(),
    });
    const app = new Hono();
    registerEveryAnswersHeaders(app);
    registerPassWaitlist(app, {
      db: h.ambaron.db,
      now: () => h.clock.now(),
      settings: { PASS_SALES: "off", AMBARON_ENV: "test", PAYMENTS: undefined },
      vault: h.ambaron.vault,
      site: { account, baseUrl: "https://ambaron.test", clientAddressHeader: undefined },
    });
    return app;
  }

  async function expectSentToSignIn(app: Hono, customerId: string, token: string): Promise<void> {
    const answers = [
      await page("/waitlist", undefined, app),
      await page("/waitlist", form({ state: "GA", form: token }), app),
      await page("/waitlist/leave", form({ form: token }), app),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(303);
      expect(answer.response.headers.get("location")).toBe("/signin");
      expectPrivate(answer.response, "sent to sign in");
    }
    expect(await rowsOfBuyer(customerId)).toEqual([]);
  }

  it("is sent to the sign-in page and stores nothing when the account is closing", async () => {
    const buyer = await signedInBuyer();
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ closingAt: h.clock.now() })
        .where(eq(customers.id, buyer.customerId)),
    );
    await expectSentToSignIn(
      siteWithSession({ customerId: buyer.customerId, formToken: buyer.token }),
      buyer.customerId,
      buyer.token,
    );
  });

  it("is sent to the sign-in page and stores nothing when the customers row is gone", async () => {
    const gone = randomUUID();
    const token = "a".repeat(64);
    await expectSentToSignIn(siteWithSession({ customerId: gone, formToken: token }), gone, token);
  });
});

describe("leaving", () => {
  it("takes a visitor's address off every state, with one answer whether or not it was there", async () => {
    const form0 = await page("/waitlist/leave");
    expect(form0.status).toBe(200);
    expectPrivate(form0.response, "GET /waitlist/leave");
    expectNoScript(form0.html, "GET /waitlist/leave");
    expect(form0.html).toMatch(/<input type="email" id="email" name="email"/);
    const email = address("going");
    await page("/waitlist", form({ state: "GA", email }));
    await page("/waitlist", form({ state: "TX", email }));
    expect(await rowsOfEmail(email)).toHaveLength(2);
    const left = await page("/waitlist/leave", form({ email: email.toUpperCase() }));
    expect(left.status).toBe(200);
    expectPrivate(left.response, "POST /waitlist/leave");
    expect(left.html).toContain(
      "If that address was on the Buying Pass waitlist, it is off it now.",
    );
    expect(await rowsOfEmail(email)).toEqual([]);
    const never = await page("/waitlist/leave", form({ email: address("never.there") }));
    expect(never.status).toBe(200);
    expect(never.html).toBe(left.html);
    // An address that is not one is asked for again, and nothing is said of the list.
    const bad = await page("/waitlist/leave", form({ email: "not an address" }));
    expect(bad.status).toBe(400);
    expect(bad.html).toContain("Please enter your email address");
    expect(bad.html).not.toContain("not an address");
  });

  it("takes a signed-in buyer off by one button with the form token, and refuses it without", async () => {
    const buyer = await signedInBuyer();
    await page("/waitlist", form({ state: "GA", form: buyer.token }, { cookie: buyer.cookie }));
    await page("/waitlist", form({ state: "NY", form: buyer.token }, { cookie: buyer.cookie }));
    const leave = await page("/waitlist/leave", { headers: { cookie: buyer.cookie } });
    expect(leave.html).not.toContain('name="email"');
    expect(leave.html).toContain(`<input type="hidden" name="form" value="${buyer.token}">`);
    expect(mainOf(leave.html).match(/<button /g)).toHaveLength(1);
    const refused = await page("/waitlist/leave", form({}, { cookie: buyer.cookie }));
    expect(refused.status).toBe(403);
    expect(await rowsOfBuyer(buyer.customerId)).toHaveLength(2);
    const left = await page(
      "/waitlist/leave",
      form({ form: buyer.token }, { cookie: buyer.cookie }),
    );
    expect(left.status).toBe(200);
    expect(left.html).toContain("If you were on the Buying Pass waitlist, you are off it now.");
    expect(await rowsOfBuyer(buyer.customerId)).toEqual([]);
    const again = await page(
      "/waitlist/leave",
      form({ form: buyer.token }, { cookie: buyer.cookie }),
    );
    expect(again.html).toBe(left.html);
  });
});

describe("a form from another site", () => {
  it("is refused on both paths, with the way back to its own page", async () => {
    for (const path of ["/waitlist", "/waitlist/leave"]) {
      const refused = await page(
        path,
        form(
          { state: "GA", email: address("cross") },
          { "sec-fetch-site": "cross-site", origin: "https://elsewhere.example" },
        ),
      );
      expect(refused.status, path).toBe(403);
      expectPrivate(refused.response, path);
      expect(refused.html).toContain(`href="${path}">Go back and try again<`);
    }
  });
});
