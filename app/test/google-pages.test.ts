// "Continue with Google": the routes, the pages they answer with, the two forms' buttons and the
// account page's Sign-in row (docs/account.md, "Signing in with Google"). The flow and the account's
// side of it are a hand-made GoogleDoor here: nothing reaches Google, and the door's own tests are
// in test/account-google.test.ts. The account service, its sessions and its form tokens are the
// app's own, with buyers made by texting and signed in through the texted link.

import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type AccountView,
  accountPage,
  BILLING_OFF,
  GOOGLE_ALLOW_WARNING,
} from "../src/account/account-page.js";
import { GOOGLE_COOKIE_LIFE_MS } from "../src/account/google.js";
import {
  googleFailedPage,
  googleNotConnectedPage,
  googlePendingPage,
  googleTakenPage,
} from "../src/account/google-pages.js";
import type {
  GoogleDoor,
  GoogleIntent,
  GoogleLinkView,
  GoogleProof,
  GoogleReturn,
  GoogleSignInAnswer,
} from "../src/account/google-types.js";
import { signInForm, signUpForm } from "../src/account/pages.js";
import type { Account } from "../src/account/service.js";
import { waitlistDocument, waitlistFullPage } from "../src/account/waitlist-pages.js";
import type { PlanManagement } from "../src/billing/plan-management.js";
import type { Database } from "../src/db/client.js";
import { customerCards } from "../src/db/schema.js";
import type { Scope } from "../src/db/scope.js";
import { registerAccount } from "../src/http/account.js";
import { PRIVATE_CSP, registerEveryAnswersHeaders } from "../src/site/policy.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { says } from "./search-helpers.js";

let database: Database;
let h: Harness;
beforeAll(async () => {
  database = await freshDatabase();
  h = harness(database);
});
afterAll(async () => {
  await database.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const BASE = "https://ambaron.test";
const SESSION = "__Host-ambaron_session";
const GOOGLE_COOKIE = "__Host-ambaron_google";
/** Where the hand-made door sends the browser: any address, which must come back exactly. */
const GOOGLE_AT = "https://accounts.example/o/oauth2/v2/auth?client_id=c&state=s&nonce=n";
/** What the browser brings back from Google, which must never be written or logged. */
const CODE = "4/0AQSecretCodeFromGoogle77";
const STATE = "StateFromTheStart9931";
const QUERY = `code=${CODE}&state=${STATE}&scope=openid+email`;

const PROOF: GoogleProof = { sub: "109876543210", email: "maya@gmail.com", authoritative: true };

/** The billing the account page reads: payments off, so the page offers nothing of Plus. */
const plans: PlanManagement = {
  planBilling: async () => BILLING_OFF,
  cancelAtPeriodEnd: async () => "off",
  cancelNow: async () => "off",
  resume: async () => "off",
  refresh: async () => true,
  plusCheckout: async () => ({ kind: "off" }),
  cardSetup: async () => ({ kind: "off" }),
  applyCard: async () => "off",
};

/** A hand-made door whose answers a test sets, recording what it was asked. */
interface FakeDoor extends GoogleDoor {
  returns: GoogleReturn;
  signInAnswer: GoogleSignInAnswer;
  askAnswer: "asked" | "taken";
  calls: { method: string; args: unknown[] }[];
}

function fakeDoor(enabled = true): FakeDoor {
  const door: FakeDoor = {
    enabled,
    returns: { kind: "failed" },
    signInAnswer: { kind: "unknown" },
    askAnswer: "asked",
    calls: [],
    async start(intent: GoogleIntent, customerId?: string) {
      door.calls.push({ method: "start", args: [intent, customerId] });
      return { redirectTo: GOOGLE_AT, cookie: `sealed-${intent}` };
    },
    async finish(input) {
      door.calls.push({ method: "finish", args: [input.cookie, input.query.toString()] });
      return door.returns;
    },
    async signIn(proof) {
      door.calls.push({ method: "signIn", args: [proof] });
      return door.signInAnswer;
    },
    async ask(customerId, proof) {
      door.calls.push({ method: "ask", args: [customerId, proof] });
      return door.askAnswer;
    },
    async allow(customerId) {
      door.calls.push({ method: "allow", args: [customerId] });
      return true;
    },
    async remove(customerId) {
      door.calls.push({ method: "remove", args: [customerId] });
      return true;
    },
  };
  return door;
}

/** The website's routes on their own, with the app's account service and the given door. */
function site(
  door: GoogleDoor | undefined,
  options: { baseUrl?: string; clientAddressHeader?: string } = {},
): Hono {
  const app = new Hono();
  registerEveryAnswersHeaders(app);
  registerAccount(app, {
    account: h.ambaron.account,
    baseUrl: options.baseUrl ?? BASE,
    plans,
    clientAddressHeader: options.clientAddressHeader,
    ...(door === undefined ? {} : { google: door }),
  });
  return app;
}

function form(fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  };
}

/** The buttons a page's own part draws (not the nav's), as [address, words]. */
function buttons(html: string): string[][] {
  const main = html.slice(html.indexOf("<main>"), html.indexOf("</main>"));
  return [...main.matchAll(/class="btn[^"]*" href="([^"]*)">([^<]*)</g)].map((m) => [
    String(m[1]),
    String(m[2]),
  ]);
}

let phones = 0;
/** A buyer made by texting and signed in through the texted link: their id, cookie and form token. */
async function signedIn(): Promise<{
  customerId: string;
  cookie: string;
  secret: string;
  token: string;
  tapCookie: string;
  scope: Scope;
}> {
  phones += 1;
  const phone = `+1202555${String(7000 + phones).padStart(4, "0")}`;
  await says(h, phone, "hi");
  const scope = await h.scopeFor(phone);
  await h.ambaron.http.request("/signin", form({ phone }));
  await h.ambaron.account.settled();
  const link = h.messaging
    .bodies(phone)
    .flatMap((body) => [...body.matchAll(/\/sign-in-link\/([A-Za-z0-9_-]+)/g)])
    .map((m) => String(m[1]))
    .at(-1);
  const tapped = await h.ambaron.http.request(`/sign-in-link/${link}`, { method: "POST" });
  const tapCookie = String(tapped.headers.get("set-cookie"));
  const secret = String(new RegExp(`${SESSION}=([^;]+)`).exec(tapCookie)?.[1]);
  const cookie = `${SESSION}=${secret}`;
  const page = await (await h.ambaron.http.request("/account", { headers: { cookie } })).text();
  const token = String(/name="form" value="([0-9a-f]{64})"/.exec(page)?.[1]);
  return { customerId: scope.customerId, cookie, secret, token, tapCookie, scope };
}

/** Replaces the account's Google link reader for one buyer's page, recording whom it was asked about. */
function linkOf(view: GoogleLinkView): string[] {
  const asked: string[] = [];
  vi.spyOn(h.ambaron.account as Account, "googleLinkOf").mockImplementation(async (id) => {
    asked.push(id);
    return view;
  });
  return asked;
}

describe("the start", () => {
  it("starts the sign-in's and the sign-up's flow, sets the cookie, and sends the browser to the door's address exactly", async () => {
    for (const intent of ["signin", "signup"] as const) {
      const door = fakeDoor();
      const response = await site(door).request(`/auth/google/start?for=${intent}`);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(GOOGLE_AT);
      expect(door.calls).toEqual([{ method: "start", args: [intent, undefined] }]);
      expect(response.headers.get("set-cookie")).toBe(
        `${GOOGLE_COOKIE}=sealed-${intent}; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax`,
      );
      // The cookie's life is the sealed value's own, from the one constant.
      expect(GOOGLE_COOKIE_LIFE_MS).toBe(600_000);
      expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("names the cookie without the __Host- prefix and without Secure on plain http", async () => {
    const response = await site(fakeDoor(), { baseUrl: "http://localhost:3000" }).request(
      "/auth/google/start?for=signin",
    );
    expect(response.headers.get("set-cookie")).toBe(
      `ambaron_google=sealed-signin; Max-Age=600; Path=/; HttpOnly; SameSite=Lax`,
    );
  });

  it("puts nothing the request named into the address it sends the browser to", async () => {
    const door = fakeDoor();
    const response = await site(door).request(
      "/auth/google/start?for=signin&redirect_uri=https://elsewhere.example/&login_hint=x@example.com",
    );
    expect(response.headers.get("location")).toBe(GOOGLE_AT);
  });

  it("sends a connect with no session to sign in, and starts nothing", async () => {
    const door = fakeDoor();
    const response = await site(door).request("/auth/google/start?for=connect");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/signin");
    expect(response.headers.get("set-cookie")).toBe(null);
    expect(door.calls).toEqual([]);
  });

  it("starts a connect for the session's customer and no other", async () => {
    const buyer = await signedIn();
    const door = fakeDoor();
    const response = await site(door).request("/auth/google/start?for=connect&customer=someone", {
      headers: { cookie: buyer.cookie },
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(GOOGLE_AT);
    expect(door.calls).toEqual([{ method: "start", args: ["connect", buyer.customerId] }]);
  });

  it("starts nothing and sets no cookie for a HEAD, signed in or not", async () => {
    const buyer = await signedIn();
    const door = fakeDoor();
    const app = site(door);
    for (const intent of ["signin", "signup", "connect"] as const) {
      for (const headers of [{}, { cookie: buyer.cookie }] as Record<string, string>[]) {
        const response = await app.request(`/auth/google/start?for=${intent}`, {
          method: "HEAD",
          headers,
        });
        expect(response.status, intent).toBe(200);
        expect(response.headers.get("location"), intent).toBe(null);
        expect(response.headers.get("set-cookie"), intent).toBe(null);
        expect(response.headers.get("content-security-policy"), intent).toBe(PRIVATE_CSP);
        expect(await response.text(), intent).toBe("");
      }
    }
    expect(door.calls).toEqual([]);
  });

  it("answers 404 for any other intent, or none", async () => {
    const door = fakeDoor();
    for (const path of [
      "/auth/google/start",
      "/auth/google/start?for=",
      "/auth/google/start?for=admin",
      "/auth/google/start?for=SIGNIN",
    ]) {
      const response = await site(door).request(path);
      expect(response.status, path).toBe(404);
      expect(response.headers.get("set-cookie"), path).toBe(null);
      expect(response.headers.get("content-security-policy"), path).toBe(PRIVATE_CSP);
    }
    expect(door.calls).toEqual([]);
  });

  it("answers a start the door cannot make with the failed page, logged in fixed words", async () => {
    const door = fakeDoor();
    door.start = async () => {
      throw new TypeError("the vault is gone");
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await site(door).request("/auth/google/start?for=signin");
    expect(response.status).toBe(500);
    expect(await response.text()).toBe(googleFailedPage());
    expect(logged.mock.calls).toEqual([["google: GET /auth/google/start failed (TypeError)"]]);
  });
});

describe("the return from Google", () => {
  const back = (app: Hono, cookie?: string) =>
    app.request(`/auth/google/callback?${QUERY}`, cookie ? { headers: { cookie } } : {});

  it("hands the door the cookie and the query as they came, and clears the cookie", async () => {
    const door = fakeDoor();
    const response = await back(site(door), `${GOOGLE_COOKIE}=sealed-signin`);
    expect(door.calls[0]).toEqual({
      method: "finish",
      args: ["sealed-signin", new URLSearchParams(QUERY).toString()],
    });
    expect(response.headers.get("set-cookie")).toMatch(
      new RegExp(`^${GOOGLE_COOKIE}=; Max-Age=0; Path=/; Secure`),
    );
  });

  it("finishes nothing for a HEAD: the door is not asked and the cookie is left as it is", async () => {
    const buyer = await signedIn();
    const door = fakeDoor();
    door.returns = { kind: "proved", intent: "signin", customerId: undefined, proof: PROOF };
    door.signInAnswer = { kind: "session", secret: buyer.secret };
    const app = site(door);
    const response = await app.request(`/auth/google/callback?${QUERY}`, {
      method: "HEAD",
      headers: { cookie: `${GOOGLE_COOKIE}=sealed-signin` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBe(null);
    expect(response.headers.get("set-cookie")).toBe(null);
    expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    expect(await response.text()).toBe("");
    expect(door.calls).toEqual([]);
    // The browser's own GET still finishes the flow it started.
    const finished = await back(app, `${GOOGLE_COOKIE}=sealed-signin`);
    expect(finished.status).toBe(303);
    expect(finished.headers.get("location")).toBe("/account");
    expect(door.calls.map((call) => call.method)).toEqual(["finish", "signIn"]);
  });

  it("answers a return that proved nothing with the failed page, 400, whatever the cause", async () => {
    const door = fakeDoor();
    door.returns = { kind: "failed" };
    for (const cookie of [undefined, `${GOOGLE_COOKIE}=sealed-signin`]) {
      const response = await back(site(door), cookie);
      expect(response.status).toBe(400);
      const html = await response.text();
      expect(html).toBe(googleFailedPage());
      expect(html).toContain('<h1 class="kt-signin__boxh1">Google did not sign you in</h1>');
      expect(html).toContain(
        "Nothing was changed. You can try again, or sign in with a link texted to your phone.",
      );
      expect(buttons(html)).toEqual([["/signin", "Try again"]]);
      expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    }
    expect(door.calls.filter((call) => call.method !== "finish")).toEqual([]);
  });

  it("signs an allowed Google account in with the session cookie the texted link sets", async () => {
    const buyer = await signedIn();
    const door = fakeDoor();
    door.returns = { kind: "proved", intent: "signin", customerId: undefined, proof: PROOF };
    door.signInAnswer = { kind: "session", secret: buyer.secret };
    const app = site(door);
    for (const intent of ["signin", "signup"] as const) {
      door.returns = { kind: "proved", intent, customerId: undefined, proof: PROOF };
      const response = await back(app, `${GOOGLE_COOKIE}=sealed-${intent}`);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/account");
      const cookies = response.headers.getSetCookie();
      // The Google cookie cleared, and the session's set exactly as the tap sets it.
      expect(cookies).toHaveLength(2);
      expect(cookies[1]).toBe(buyer.tapCookie);
    }
    expect(door.calls.filter((call) => call.method === "signIn").map((c) => c.args)).toEqual([
      [PROOF],
      [PROOF],
    ]);
    linkOf({ state: "allowed", email: PROOF.email });
    const page = await app.request("/account", { headers: { cookie: buyer.cookie } });
    expect(page.status).toBe(200);
  });

  it("answers a Google account that is only asked for with the one-more-step page", async () => {
    const door = fakeDoor();
    door.signInAnswer = { kind: "pending" };
    for (const intent of ["signin", "signup"] as const) {
      door.returns = { kind: "proved", intent, customerId: undefined, proof: PROOF };
      const response = await back(site(door), `${GOOGLE_COOKIE}=sealed-${intent}`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toBe(googlePendingPage());
      expect(html).toContain('<h1 class="kt-signin__boxh1">One more step</h1>');
      expect(html).toContain(
        "Google sign-in is not on for your Ambaron account yet. Sign in once with a link texted to your phone, then allow Google on your account page.",
      );
      expect(html).toContain(
        '<a class="btn btn--lg btn--block" href="/signin">Sign in with a texted link</a>',
      );
      expect(response.headers.getSetCookie().join("\n")).not.toContain(SESSION);
    }
  });

  it("answers an unknown Google account from the sign-in page with the not-connected page, and signs nobody up", async () => {
    const door = fakeDoor();
    door.returns = { kind: "proved", intent: "signin", customerId: undefined, proof: PROOF };
    door.signInAnswer = { kind: "unknown" };
    const signUp = vi.spyOn(h.ambaron.account, "signUp");
    const withGoogle = vi.spyOn(h.ambaron.account, "signUpWithGoogle");
    const response = await back(site(door), `${GOOGLE_COOKIE}=sealed-signin`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toBe(googleNotConnectedPage());
    expect(html).toContain(
      '<h1 class="kt-signin__boxh1">No account signs in with that Google account yet</h1>',
    );
    expect(html).toContain(
      "If you already text Ambaron, sign in with a link texted to your phone and connect Google on your account page. If you are new, sign up first.",
    );
    expect(buttons(html)).toEqual([
      ["/signin", "Sign in with a texted link"],
      ["/signup", "Sign up"],
    ]);
    expect(signUp).not.toHaveBeenCalled();
    expect(withGoogle).not.toHaveBeenCalled();
  });

  it("makes an unknown Google account from the sign-up page an ordinary sign-up, answered as a typed one", async () => {
    const door = fakeDoor();
    door.returns = { kind: "proved", intent: "signup", customerId: undefined, proof: PROOF };
    const app = site(door, { clientAddressHeader: "true-client-ip" });
    const cookie = `${GOOGLE_COOKIE}=sealed-signup`;
    const headers = { cookie, "true-client-ip": "203.0.113.9" };
    const withGoogle = vi.spyOn(h.ambaron.account, "signUpWithGoogle");
    const typedSignUp = vi.spyOn(h.ambaron.account, "signUp");

    withGoogle.mockResolvedValueOnce({ ok: true, code: "K7QM-2XHD" });
    const done = await app.request(`/auth/google/callback?${QUERY}`, { headers });
    expect(done.status).toBe(200);
    const doneHtml = await done.text();
    expect(doneHtml).toContain("One step left.");
    expect(doneHtml).toContain("Hi Ambaron! My sign-up code is K7QM-2XHD");
    // The proof and the visitor's address, read as the typed sign-up reads it.
    expect(withGoogle.mock.calls[0]).toEqual([PROOF, "203.0.113.9"]);
    // The same page POST /signup answers a typed address with, for the same code.
    typedSignUp.mockResolvedValueOnce({ ok: true, code: "K7QM-2XHD" });
    const typed = await app.request(
      "/signup",
      form({ email: "maya@gmail.com" }, { "true-client-ip": "203.0.113.9" }),
    );
    expect(await typed.text()).toBe(doneHtml);
    // No session: a Google-proved sign-up signs nobody in.
    expect(done.headers.getSetCookie().join("\n")).not.toContain(SESSION);

    // At the cap, the waitlist's page.
    withGoogle.mockResolvedValueOnce({ ok: false, reason: "full", stateToken: "w".repeat(43) });
    const full = await app.request(`/auth/google/callback?${QUERY}`, { headers });
    expect(full.status).toBe(200);
    expect(await full.text()).toBe(waitlistDocument(waitlistFullPage("w".repeat(43))));

    // Past the limits, the limit's page.
    withGoogle.mockResolvedValueOnce({ ok: false, reason: "limit" });
    const limited = await app.request(`/auth/google/callback?${QUERY}`, { headers });
    expect(limited.status).toBe(429);
    expect(await limited.text()).toContain("Too many sign-ups have been made for now.");

    // A proof the sign-up's checks refuse is not asked for again: Google did not sign them in.
    withGoogle.mockResolvedValueOnce({ ok: false, reason: "email" });
    const refused = await app.request(`/auth/google/callback?${QUERY}`, { headers });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toBe(googleFailedPage());
    expect(typedSignUp).toHaveBeenCalledTimes(1);
  });

  it("takes a Google sign-up through the account's own sign-up, and past the cap answers the waitlist's page", async () => {
    const door = fakeDoor();
    const proof: GoogleProof = {
      sub: "1000000000000000000001",
      email: "Lin.Maya@gmail.com",
      authoritative: true,
    };
    door.returns = { kind: "proved", intent: "signup", customerId: undefined, proof };
    const open = await back(site(door), `${GOOGLE_COOKIE}=sealed-signup`);
    expect(open.status).toBe(200);
    const html = await open.text();
    expect(html).toContain("One step left.");
    expect(html).toMatch(/My sign-up code is [A-Z0-9]{4}-[A-Z0-9]{4}</);
    // The page writes no address back.
    expect(html).not.toMatch(/maya@gmail|Lin\.Maya/i);

    // A cap of one, with a customer already texting: every place is taken.
    await signedIn();
    const capped = harness(database, { settings: { SIGNUP_CAP: "1" } });
    const app = new Hono();
    registerEveryAnswersHeaders(app);
    registerAccount(app, { account: capped.ambaron.account, baseUrl: BASE, plans, google: door });
    const full = await app.request(`/auth/google/callback?${QUERY}`, {
      headers: { cookie: `${GOOGLE_COOKIE}=sealed-signup` },
    });
    expect(full.status).toBe(200);
    const fullHtml = await full.text();
    expect(fullHtml).toContain('action="/waitlist/state"');
    expect(fullHtml).not.toMatch(/maya@gmail|Lin\.Maya|sign-up code/i);
  });

  it("asks a connect for the session that started it, and sends the buyer back to the Sign-in row", async () => {
    const buyer = await signedIn();
    const door = fakeDoor();
    door.returns = {
      kind: "proved",
      intent: "connect",
      customerId: buyer.customerId,
      proof: PROOF,
    };
    const response = await back(site(door), `${GOOGLE_COOKIE}=sealed-connect; ${buyer.cookie}`);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/account#signin");
    expect(door.calls.slice(1)).toEqual([{ method: "ask", args: [buyer.customerId, PROOF] }]);
  });

  it("answers a connect of a Google account allowed elsewhere with the taken page, 409", async () => {
    const buyer = await signedIn();
    const door = fakeDoor();
    door.returns = {
      kind: "proved",
      intent: "connect",
      customerId: buyer.customerId,
      proof: PROOF,
    };
    door.askAnswer = "taken";
    const response = await back(site(door), `${GOOGLE_COOKIE}=sealed-connect; ${buyer.cookie}`);
    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toBe(googleTakenPage());
    expect(html).toContain(
      '<h1 class="kt-signin__boxh1">That Google account is already connected</h1>',
    );
    expect(html).toContain(
      "It signs in to another Ambaron account, so it was not connected to this one.",
    );
    expect(html).toContain(
      '<a class="btn btn--lg btn--block" href="/account">Back to your account</a>',
    );
    // Behind a session: the signed-in nav.
    expect(html).toContain(
      '<a class="kt-nav__login" href="/account" aria-current="page">Account</a>',
    );
  });

  it("refuses a connect with no session, or with another customer's, and asks nothing", async () => {
    const buyer = await signedIn();
    const other = await signedIn();
    const door = fakeDoor();
    door.returns = {
      kind: "proved",
      intent: "connect",
      customerId: buyer.customerId,
      proof: PROOF,
    };
    for (const cookie of [
      `${GOOGLE_COOKIE}=sealed-connect`,
      `${GOOGLE_COOKIE}=sealed-connect; ${other.cookie}`,
    ]) {
      const response = await back(site(door), cookie);
      expect(response.status).toBe(400);
      expect(await response.text()).toBe(googleFailedPage());
    }
    // A connect whose return names no customer is refused too.
    door.returns = { kind: "proved", intent: "connect", customerId: undefined, proof: PROOF };
    const nobody = await back(site(door), `${GOOGLE_COOKIE}=sealed-connect; ${buyer.cookie}`);
    expect(nobody.status).toBe(400);
    expect(door.calls.filter((call) => call.method !== "finish")).toEqual([]);
  });

  it("writes the query into no page and no log line, whatever the answer", async () => {
    const buyer = await signedIn();
    const lines: string[] = [];
    for (const name of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, name).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    const answers: GoogleSignInAnswer[] = [
      { kind: "session", secret: buyer.secret },
      { kind: "pending" },
      { kind: "unknown" },
    ];
    const returns: GoogleReturn[] = [
      { kind: "failed" },
      { kind: "proved", intent: "signin", customerId: undefined, proof: PROOF },
      { kind: "proved", intent: "connect", customerId: buyer.customerId, proof: PROOF },
    ];
    const seen: string[] = [];
    for (const returned of returns) {
      for (const answer of answers) {
        for (const ask of ["asked", "taken"] as const) {
          const door = fakeDoor();
          door.returns = returned;
          door.signInAnswer = answer;
          door.askAnswer = ask;
          const response = await back(site(door), `${GOOGLE_COOKIE}=x; ${buyer.cookie}`);
          seen.push(await response.text(), ...response.headers.values());
        }
      }
    }
    // And a door that throws, which is logged.
    const door = fakeDoor();
    door.finish = async () => {
      throw new RangeError(`bad code ${CODE}`);
    };
    const thrown = await back(site(door), `${GOOGLE_COOKIE}=x`);
    expect(thrown.status).toBe(500);
    seen.push(await thrown.text(), ...thrown.headers.values());
    expect(lines).toContain("google: GET /auth/google/callback failed (RangeError)");
    for (const secret of [CODE, STATE, "SecretCode", "code="]) {
      expect(seen.join("\n")).not.toContain(secret);
      expect(lines.join("\n")).not.toContain(secret);
    }
  });
});

describe("allowing and removing a link", () => {
  for (const [path, method] of [
    ["/account/google/allow", "allow"],
    ["/account/google/remove", "remove"],
  ] as const) {
    it(`${path}: the session's customer, with the form token, back to the Sign-in row`, async () => {
      const buyer = await signedIn();
      const door = fakeDoor();
      const response = await site(door).request(
        path,
        form({ form: buyer.token, customer: "someone-else" }, { cookie: buyer.cookie }),
      );
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/account#signin");
      expect(door.calls).toEqual([{ method, args: [buyer.customerId] }]);
    });

    it(`${path}: refused with no session, no form token, a wrong one, or from another site`, async () => {
      const buyer = await signedIn();
      const door = fakeDoor();
      const app = site(door);
      const none = await app.request(path, form({ form: buyer.token }));
      expect(none.status).toBe(303);
      expect(none.headers.get("location")).toBe("/signin");
      for (const fields of [{}, { form: "0".repeat(64) }] as Record<string, string>[]) {
        const refused = await app.request(path, form(fields, { cookie: buyer.cookie }));
        expect(refused.status).toBe(403);
        expect(await refused.text()).toContain("Nothing was changed");
      }
      const crossSite = await app.request(
        path,
        form({ form: buyer.token }, { cookie: buyer.cookie, "sec-fetch-site": "cross-site" }),
      );
      expect(crossSite.status).toBe(403);
      expect(await crossSite.text()).toContain('href="/account">Go back and try again</a>');
      expect(door.calls).toEqual([]);
    });
  }
});

describe("with Google sign-in off", () => {
  it("answers every Google route with the ordinary 404, with or without a door", async () => {
    const buyer = await signedIn();
    for (const door of [undefined, fakeDoor(false)]) {
      const app = site(door);
      for (const [method, path] of [
        ["GET", "/auth/google/start?for=signin"],
        ["GET", "/auth/google/start?for=signup"],
        ["GET", "/auth/google/start?for=connect"],
        ["GET", `/auth/google/callback?${QUERY}`],
        ["POST", "/account/google/allow"],
        ["POST", "/account/google/remove"],
      ] as const) {
        const response = await app.request(
          path,
          method === "POST"
            ? form({ form: buyer.token }, { cookie: buyer.cookie })
            : { headers: { cookie: buyer.cookie } },
        );
        expect(response.status, `${method} ${path}`).toBe(404);
        expect(response.headers.get("set-cookie"), path).toBe(null);
        expect(response.headers.get("content-security-policy"), path).toBe(PRIVATE_CSP);
      }
      if (door !== undefined) {
        expect((door as FakeDoor).calls).toEqual([]);
      }
    }
  });

  it("serves both forms as they were before Google sign-in, and reads no Google link", async () => {
    const asked = linkOf({ state: "allowed", email: PROOF.email });
    const app = site(undefined);
    expect(await (await app.request("/signin")).text()).toBe(signInForm());
    expect(await (await app.request("/signup")).text()).toBe(signUpForm());
    for (const html of [signInForm(), signUpForm(), signUpForm("email")]) {
      expect(html).not.toMatch(/google|kt-signin__or/i);
    }
    const buyer = await signedIn();
    const page = await (
      await app.request("/account", { headers: { cookie: buyer.cookie } })
    ).text();
    expect(page).toContain(
      '<div class="kt-account__row kt-account__row--stack" id="signin">\n<p class="kt-account__name">Sign-in</p>\n<span class="kt-account__value">A link texted to your phone</span>\n</div>',
    );
    expect(page).not.toMatch(/google/i);
    expect(asked).toEqual([]);
  });

  it("leaves each form byte for byte as it was: the on form is the off form with the button, the or and the lead", () => {
    const pairs = [
      {
        off: signInForm(),
        on: signInForm({ google: true }),
        before:
          "Type the US phone number you text Ambaron from, and Ambaron will try to text it a link that signs you in.",
        after: "Sign in with Google, or with a link texted to the number you text Ambaron from.",
        start: "/auth/google/start?for=signin",
      },
      {
        off: signUpForm(),
        on: signUpForm(undefined, { google: true }),
        before: "Start with your email address. Then send Ambaron your first text.",
        after: "Continue with Google or your email. Then send Ambaron your first text.",
        start: "/auth/google/start?for=signup",
      },
      {
        off: signUpForm("email"),
        on: signUpForm("email", { google: true }),
        before: "Start with your email address. Then send Ambaron your first text.",
        after: "Continue with Google or your email. Then send Ambaron your first text.",
        start: "/auth/google/start?for=signup",
      },
    ];
    for (const { off, on, before, after, start } of pairs) {
      const button = new RegExp(
        `<a class="btn btn--lg kt-signin__google" href="${start.replace(/\?/g, "\\?")}"><svg [^>]*aria-hidden="true">(?:<path fill="#[0-9A-F]{6}" d="[^"]*"/>){4}</svg>Continue with Google</a>\\n<p class="kt-signin__or">or</p>\\n`,
      );
      expect(on).toMatch(button);
      expect(on.replace(button, "").replace(after, before)).toBe(off);
      expect(off).toContain(before);
    }
  });
});

describe("the two forms with Google sign-in on", () => {
  it("carry one link to the start route above the field, and no script", async () => {
    const app = site(fakeDoor());
    for (const [path, start, field] of [
      ["/signin", "/auth/google/start?for=signin", 'id="phone"'],
      ["/signup", "/auth/google/start?for=signup", 'id="email"'],
    ] as const) {
      const response = await app.request(path);
      expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
      const html = await response.text();
      const links = [...html.matchAll(/href="(\/auth\/google\/[^"]*)"/g)].map((m) => m[1]);
      expect(links, path).toEqual([start]);
      expect(html.indexOf(start)).toBeLessThan(html.indexOf('<p class="kt-signin__or">or</p>'));
      expect(html.indexOf('<p class="kt-signin__or">or</p>')).toBeLessThan(html.indexOf(field));
      expect(html, path).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i);
      expect(html, path).not.toMatch(/google\.com|googleapis|gstatic|googleusercontent/i);
      expect(html.match(/Continue with Google</g), path).toHaveLength(1);
    }
  });
});

describe("the account page's Sign-in row and the email's tag", () => {
  const view = (over: Partial<AccountView> = {}): AccountView => ({
    maskedPhone: "+*******0142",
    email: "maya@gmail.com",
    emailVerified: false,
    google: { state: "off" },
    improvementOn: true,
    formToken: "f".repeat(64),
    plan: {
      plan: "free",
      plusPriceDollars: 20,
      searchesMax: 1,
      searchesRunning: 0,
      checksPerDay: 1,
      textsUsed: 0,
      textsAllowed: 30,
    },
    searches: [],
    searchesKept: 0,
    timezone: "America/New_York",
    now: new Date("2026-12-01T15:00:00Z"),
    billing: BILLING_OFF,
    ...over,
  });
  /** The Sign-in row as written, from its block to the sign-out form after it. */
  const rowOf = (html: string) =>
    html.slice(
      html.indexOf('id="signin"'),
      html.indexOf('<form class="kt-account__row" method="post" action="/signout">'),
    );

  it("off: the texted link only", () => {
    const row = rowOf(accountPage(view()));
    expect(row).toContain('<span class="kt-account__value">A link texted to your phone</span>');
    expect(row).not.toMatch(/<form|<a /);
  });

  it("none: the texted link, and Connect Google as a link to the start", () => {
    const row = rowOf(accountPage(view({ google: { state: "none" } })));
    expect(row).toContain(
      '<span class="kt-account__right"><span class="kt-account__value">A link texted to your phone</span><a class="btn btn--line btn--sm" href="/auth/google/start?for=connect">Connect Google</a></span>',
    );
    expect(row).not.toContain("<form");
  });

  it("pending: who asked, the warning, and Allow and Remove, each with the form token", () => {
    const row = rowOf(accountPage(view({ google: { state: "pending", email: "maya@gmail.com" } })));
    expect(row).toContain("maya@gmail.com asked to sign in to this account with Google.");
    expect(row).toContain(
      "Allow it only if that Google account is yours. Anyone who can sign in to it will be able to sign in here.",
    );
    expect(GOOGLE_ALLOW_WARNING).toBe(
      "Allow it only if that Google account is yours. Anyone who can sign in to it will be able to sign in here.",
    );
    const forms = [
      ...row.matchAll(
        /<form [^>]*action="([^"]*)">\n<input type="hidden" name="form" value="([^"]*)">\n<button [^>]*>([^<]*)<\/button>/g,
      ),
    ].map((m) => [m[1], m[2], m[3]]);
    expect(forms).toEqual([
      ["/account/google/allow", "f".repeat(64), "Allow"],
      ["/account/google/remove", "f".repeat(64), "Remove"],
    ]);
  });

  it("allowed: Google with its address, or the texted link, and Disconnect", () => {
    const row = rowOf(accountPage(view({ google: { state: "allowed", email: "maya@gmail.com" } })));
    expect(row).toContain("Google (maya@gmail.com), or a link texted to your phone");
    const forms = [
      ...row.matchAll(/<form [^>]*action="([^"]*)">[\s\S]*?<button [^>]*>([^<]*)<\/button>/g),
    ].map((m) => [m[1], m[2]]);
    expect(forms).toEqual([["/account/google/remove", "Disconnect"]]);
  });

  it("escapes an address with markup in it, in both states that show one", () => {
    const nasty = `<img src=x onerror="alert(1)">'&@gmail.com`;
    for (const state of ["pending", "allowed"] as const) {
      const html = accountPage(view({ google: { state, email: nasty } }));
      expect(html).not.toContain("<img");
      expect(html).not.toContain('onerror="');
      expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;&amp;@gmail.com");
    }
  });

  it("tags the email Verified by Google only when the card says it is verified", () => {
    const verified = accountPage(view({ emailVerified: true }));
    expect(verified).toContain(
      '<span class="kt-account__value kt-account__email">maya@gmail.com</span><span class="tagc tagc--good">Verified by Google</span>',
    );
    expect(verified).not.toContain("Not verified");
    const not = accountPage(view({ emailVerified: false }));
    expect(not).toContain(
      '<span class="kt-account__value kt-account__email">maya@gmail.com</span><span class="tagc">Not verified</span>',
    );
    expect(not).not.toContain("Verified by Google");
  });

  it("reads the link through the account for the session's customer, and draws it on the page as served", async () => {
    const buyer = await signedIn();
    const asked = linkOf({ state: "none" });
    const response = await site(fakeDoor()).request("/account", {
      headers: { cookie: buyer.cookie },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    const html = await response.text();
    expect(asked).toEqual([buyer.customerId]);
    expect(html).toContain('href="/auth/google/start?for=connect">Connect Google</a>');
    expect(html).not.toMatch(/<script|\sstyle=/i);
  });

  it("offers only the texted link when the link cannot be read, logged in fixed words", async () => {
    const buyer = await signedIn();
    vi.spyOn(h.ambaron.account as Account, "googleLinkOf").mockRejectedValue(
      new SyntaxError("db gone"),
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await site(fakeDoor()).request("/account", {
      headers: { cookie: buyer.cookie },
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('<span class="kt-account__value">A link texted to your phone</span>');
    expect(html).not.toContain("Connect Google");
    expect(logged.mock.calls).toEqual([["google: GET /account failed (SyntaxError)"]]);
  });
  it("reads the tag from the card's email_verified as stored, strictly true", async () => {
    const buyer = await signedIn();
    const setCard = (data: Record<string, unknown>) =>
      buyer.scope.run(async (tx) => {
        const [card] = await tx
          .select()
          .from(customerCards)
          .where(eq(customerCards.customerId, buyer.customerId))
          .limit(1);
        if (card) {
          await tx
            .update(customerCards)
            .set({ data })
            .where(eq(customerCards.customerId, buyer.customerId));
        } else {
          await tx.insert(customerCards).values({ customerId: buyer.customerId, data });
        }
      });
    const tagOf = async () => {
      const html = await (
        await site(undefined).request("/account", { headers: { cookie: buyer.cookie } })
      ).text();
      return /<span class="(tagc[^"]*)">(Verified by Google|Not verified)<\/span>/
        .exec(html)
        ?.slice(1);
    };
    await setCard({ email: "maya@gmail.com", email_verified: true });
    expect(await tagOf()).toEqual(["tagc tagc--good", "Verified by Google"]);
    for (const verified of [false, "true", 1, null]) {
      await setCard({ email: "maya@gmail.com", email_verified: verified });
      expect(await tagOf(), String(verified)).toEqual(["tagc", "Not verified"]);
    }
    // No address on the card: no tag at all.
    await setCard({ email_verified: true });
    expect(await tagOf()).toBe(undefined);
  });
});
