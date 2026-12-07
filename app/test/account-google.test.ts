// "Continue with Google" (docs/account.md, "Signing in with Google"): the flow against a stand-in
// Google that this file makes with node:crypto, the account's side of it, and the whole way through
// the real HTTP app with several browsers' cookie jars. The YES on the phone that ties a phone to a
// Google account is src/account/google-connect.ts's, tested with it: where a test here needs a
// tied account, it ties it in the database directly, as the owner role. No test here reaches the network: every request
// the flow makes goes to the stand-in's fetch, which refuses anything it was not written to answer.

import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GOOGLE_CALLBACK_PATH,
  GOOGLE_METADATA,
  GoogleFlow,
  googleCookieName,
  googleDoor,
  googleRedirectUri,
  proofFrom,
} from "../src/account/google.js";
import { GOOGLE_CODE_LIFE_MS, GOOGLE_CODES_PER_DAY } from "../src/account/google-store.js";
import type { GoogleProof, GoogleReturn } from "../src/account/google-types.js";
import {
  type Account,
  endEverySession,
  removeAccountRows,
  SIGNUPS_PER_ADDRESS,
} from "../src/account/service.js";
import {
  claimSignUpWithTime,
  expireGoogleCodes,
  isSignUpCode,
  signUpText,
} from "../src/account/signups.js";
import { FakePayments } from "../src/billing/payments.js";
import { planName } from "../src/billing/plan-names.js";
import { ManualClock } from "../src/core/clock.js";
import { sha256Hex } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import { passCredits, passes, planGrants } from "../src/db/schema/pass.js";
import {
  customerCards,
  customerIdentities,
  customers,
  signups,
  waitlist,
  webAccounts,
  webSessions,
} from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { DELETE_FRESH_MS } from "../src/http/account.js";
import { Vault } from "../src/secrets/vault.js";
import { freshDatabase, type Harness, harness, newPhone, refusal, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const CLIENT_ID = "123456789012-madeuptestclient.apps.googleusercontent.com";
const OTHER_CLIENT = "999999999999-someoneelse.apps.googleusercontent.com";
const CLIENT_SECRET = "GOCSPX-made-up-test-secret";
const BASE = "https://ambaron.test";
const REDIRECT = `${BASE}${GOOGLE_CALLBACK_PATH}`;
const GOOGLE_SETTINGS = { GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET };
const ACCESS_TOKEN = "ya29.made-up-access-token";

/** Claims as the library hands them over, for proofFrom alone. */
const BASE_CLAIMS = {
  iss: "https://accounts.google.com",
  aud: CLIENT_ID,
  sub: "110169484474386276334",
  iat: 0,
  exp: 0,
  email: "maya.buyer@gmail.com",
  email_verified: true,
};

function b64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

type Claims = Record<string, unknown>;

/**
 * Google, stood in for: its key set at the jwks_uri, and a token endpoint that checks the code,
 * the redirect address, the client's id and secret and the PKCE verifier before it answers with an
 * ID token signed RS256 with the claims a test sets. Anything else asked of it fails the test.
 */
class StandInGoogle {
  readonly keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  readonly kid = `kid-${randomBytes(4).toString("hex")}`;
  private readonly codes = new Map<
    string,
    { challenge: string; nonce: string; claims: Claims; signWith: KeyObject }
  >();
  readonly tokenRequests: URLSearchParams[] = [];
  jwksRequests = 0;
  /** Set to make the token endpoint fail with this status and body. */
  failWith: { status: number; body: string } | undefined;
  readonly idTokens: string[] = [];

  readonly fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GOOGLE_METADATA.jwks_uri && (init?.method ?? "GET") === "GET") {
      this.jwksRequests += 1;
      const jwk = this.keys.publicKey.export({ format: "jwk" });
      return Response.json({ keys: [{ ...jwk, kid: this.kid, alg: "RS256", use: "sig" }] });
    }
    if (url === GOOGLE_METADATA.token_endpoint && init?.method === "POST") {
      const body =
        init.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init.body));
      this.tokenRequests.push(body);
      if (this.failWith) {
        return new Response(this.failWith.body, {
          status: this.failWith.status,
          headers: { "content-type": "application/json" },
        });
      }
      const code = body.get("code") ?? "";
      const granted = this.codes.get(code);
      this.codes.delete(code);
      const verifier = body.get("code_verifier") ?? "";
      if (
        !granted ||
        body.get("grant_type") !== "authorization_code" ||
        body.get("redirect_uri") !== REDIRECT ||
        body.get("client_id") !== CLIENT_ID ||
        body.get("client_secret") !== CLIENT_SECRET ||
        b64url(createHash("sha256").update(verifier).digest()) !== granted.challenge
      ) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const idToken = this.sign({ nonce: granted.nonce, ...granted.claims }, granted.signWith);
      this.idTokens.push(idToken);
      return Response.json({
        access_token: ACCESS_TOKEN,
        token_type: "Bearer",
        expires_in: 3599,
        scope: "openid https://www.googleapis.com/auth/userinfo.email",
        id_token: idToken,
      });
    }
    throw new Error(`the stand-in Google was asked for something it does not answer: ${url}`);
  };

  /** An ID token signed RS256 with this key, or another. */
  sign(claims: Claims, key: KeyObject = this.keys.privateKey): string {
    const header = b64url(JSON.stringify({ alg: "RS256", kid: this.kid, typ: "JWT" }));
    const payload = b64url(JSON.stringify(claims));
    const signature = sign("sha256", Buffer.from(`${header}.${payload}`), key);
    return `${header}.${payload}.${b64url(signature)}`;
  }

  /**
   * The visitor agrees on Google's page: the query Google sends the browser back with. The claims
   * are Google's usual ones for a Gmail account, with the test's on top (a claim set to undefined
   * is left out).
   */
  consent(
    authorizationUrl: string,
    claims: Claims = {},
    options: { nonce?: string; signWith?: KeyObject } = {},
  ): URLSearchParams {
    const asked = new URL(authorizationUrl).searchParams;
    const code = `4/${randomBytes(16).toString("base64url")}`;
    const now = Math.floor(Date.now() / 1000);
    this.codes.set(code, {
      challenge: asked.get("code_challenge") ?? "",
      nonce: options.nonce ?? asked.get("nonce") ?? "",
      signWith: options.signWith ?? this.keys.privateKey,
      claims: {
        iss: "https://accounts.google.com",
        aud: CLIENT_ID,
        azp: CLIENT_ID,
        sub: "110169484474386276334",
        email: "maya.buyer@gmail.com",
        email_verified: true,
        at_hash: "made-up",
        iat: now,
        exp: now + 3600,
        ...claims,
      },
    });
    return new URLSearchParams({
      code,
      state: asked.get("state") ?? "",
      scope: "email openid https://www.googleapis.com/auth/userinfo.email",
      authuser: "0",
      prompt: "none",
    });
  }
}

interface Rig {
  google: StandInGoogle;
  flow: GoogleFlow;
  vault: Vault;
  clock: ManualClock;
  lines: string[];
}

function rig(baseUrl = BASE): Rig {
  const google = new StandInGoogle();
  const vault = Vault.ephemeral();
  const clock = new ManualClock(new Date());
  const lines: string[] = [];
  const flow = new GoogleFlow({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    baseUrl,
    vault,
    clock,
    fetch: google.fetch,
    log: (line) => lines.push(line),
  });
  return { google, flow, vault, clock, lines };
}

/** A whole trip: start, the visitor's consent with these claims, and the return. */
async function roundTrip(
  r: Rig,
  claims: Claims = {},
  options: { nonce?: string; signWith?: KeyObject } = {},
): Promise<GoogleReturn> {
  const started = await r.flow.start("signin");
  const query = r.google.consent(started.redirectTo, claims, options);
  return r.flow.finish({ cookie: started.cookie, query });
}

const FAILED = { kind: "failed", cookie: "clear" } as const;
const FAILED_KEEP = { kind: "failed", cookie: "keep" } as const;

/** Every line the flow logged is the one fixed line, with a reason and at most a class name. */
function expectFixedLines(lines: string[]): void {
  for (const line of lines) {
    expect(line).toMatch(
      /^google: a return from Google was not finished: (no_cookie|cookie|stale|state|provider_error|no_code|iss|exchange|audience|claims)( \(\w+\))?$/,
    );
  }
}

const CONNECT = {
  customerId: "5b0e5b8e-8a3c-4c39-9f7a-3d9f1c2b7e10",
  sessionId: "7c1d5a2e-0f3b-4b8e-9d6a-2c4e8f1a3b5c",
};

describe("the start of the flow", () => {
  it("sends the browser to Google's own address with scope openid email, state, nonce and an S256 challenge, and nothing more", async () => {
    const r = rig();
    const started = await r.flow.start("signup");
    const url = new URL(started.redirectTo);
    expect(`${url.origin}${url.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const params = url.searchParams;
    expect([...params.keys()].sort()).toEqual(
      [
        "client_id",
        "code_challenge",
        "code_challenge_method",
        "nonce",
        "redirect_uri",
        "response_type",
        "scope",
        "state",
      ].sort(),
    );
    expect(params.get("scope")).toBe("openid email");
    expect(params.get("response_type")).toBe("code");
    expect(params.get("client_id")).toBe(CLIENT_ID);
    expect(params.get("redirect_uri")).toBe(REDIRECT);
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("state")?.length).toBeGreaterThanOrEqual(30);
    expect(params.get("nonce")?.length).toBeGreaterThanOrEqual(30);
    // The cookie holds what the return is checked against, sealed by the vault.
    const contents = JSON.parse(r.vault.open(started.cookie)) as Record<string, unknown>;
    expect(contents.state).toBe(params.get("state"));
    expect(contents.nonce).toBe(params.get("nonce"));
    expect(contents.intent).toBe("signup");
    expect(contents.customerId).toBeNull();
    expect(contents.sessionId).toBeNull();
    expect(contents.until).toBe(r.clock.now().getTime() + 10 * 60_000);
    const verifier = String(contents.verifier);
    expect(b64url(createHash("sha256").update(verifier).digest())).toBe(
      params.get("code_challenge"),
    );
    // Neither the verifier nor anything sealed is in the address.
    expect(started.redirectTo).not.toContain(verifier);
    expect(r.google.tokenRequests).toEqual([]);
    expect(r.google.jwksRequests).toBe(0);
  });

  it("binds a connect to the session that started it, and only a connect", async () => {
    const r = rig();
    const started = await r.flow.start("connect", CONNECT);
    const contents = JSON.parse(r.vault.open(started.cookie)) as Record<string, unknown>;
    expect(contents).toMatchObject({ intent: "connect", ...CONNECT });
    await expect(r.flow.start("connect")).rejects.toThrow();
    await expect(r.flow.start("signin", CONNECT)).rejects.toThrow();
    await expect(r.flow.start("signup", CONNECT)).rejects.toThrow();
    // A connect's cookie without its session, or a sign-in's with one, is no cookie of ours.
    const query = r.google.consent(started.redirectTo);
    for (const tampered of [
      { ...contents, sessionId: null },
      { ...contents, customerId: null },
      { ...contents, intent: "signin" },
    ]) {
      expect(
        await r.flow.finish({ cookie: r.vault.seal(JSON.stringify(tampered)), query }),
      ).toEqual(FAILED);
    }
    expect(r.lines.map((line) => line.split(": ").pop())).toEqual(["cookie", "cookie", "cookie"]);
    expect(r.google.tokenRequests).toEqual([]);
  });

  it("builds one redirect address from the setting's origin, for the start and the exchange alike", async () => {
    // The return is read from the query alone: the request's own host, which behind the host's
    // proxy is not the public one, never reaches the exchange. A setting with a trailing slash, in
    // capitals or with the default port gives the same address.
    for (const base of [`${BASE}/`, "https://AMBARON.test:443", "HTTPS://ambaron.TEST"]) {
      expect(googleRedirectUri(base), base).toBe(REDIRECT);
      const r = rig(base);
      const started = await r.flow.start("signin");
      expect(new URL(started.redirectTo).searchParams.get("redirect_uri"), base).toBe(REDIRECT);
      const query = r.google.consent(started.redirectTo);
      const result = await r.flow.finish({ cookie: started.cookie, query });
      expect(result.kind, base).toBe("proved");
      expect(r.google.tokenRequests[0]?.get("redirect_uri"), base).toBe(REDIRECT);
    }
  });

  it("refuses to be made on a base address that is more than an origin", () => {
    for (const base of [
      `${BASE}/app`,
      `${BASE}/?`,
      `${BASE}/?x=1`,
      `${BASE}/#`,
      `${BASE}#top`,
      "https://user:pass@ambaron.test",
    ]) {
      expect(() => rig(base), base).toThrow("Google sign-in needs a base address");
    }
  });

  it("names its cookie for the host prefix on https and plainly on http", () => {
    expect(googleCookieName("https://ambaron.ai")).toBe("__Host-ambaron_google");
    expect(googleCookieName("http://localhost:3000")).toBe("ambaron_google");
  });
});

describe("the return from Google", () => {
  it("proves the account: its id, its address and whether Google is authoritative, and drops the tokens", async () => {
    const r = rig();
    const started = await r.flow.start("connect", CONNECT);
    const query = r.google.consent(started.redirectTo, { email: "Maya.Buyer@GMAIL.com" });
    const result = await r.flow.finish({ cookie: started.cookie, query });
    expect(result).toEqual({
      kind: "proved",
      intent: "connect",
      connect: CONNECT,
      proof: { sub: "110169484474386276334", email: "Maya.Buyer@gmail.com", authoritative: true },
    });
    // The signature was checked against the key set Google publishes.
    expect(r.google.jwksRequests).toBe(1);
    const said = JSON.stringify(result);
    expect(said).not.toContain(ACCESS_TOKEN);
    for (const token of r.google.idTokens) {
      expect(said).not.toContain(token);
    }
    expect(r.lines).toEqual([]);
    // A sign-in's return names no session.
    expect(await roundTrip(rig())).toMatchObject({ kind: "proved", connect: undefined });
  });

  it("calls Google authoritative for a Workspace account by its hd claim, and for nothing else but Gmail", async () => {
    expect(await roundTrip(rig(), { email: "pat@dealer.example", hd: "dealer.example" })).toEqual(
      expect.objectContaining({
        proof: expect.objectContaining({ email: "pat@dealer.example", authoritative: true }),
      }),
    );
    expect(await roundTrip(rig(), { email: "pat@outlook.example" })).toEqual(
      expect.objectContaining({ proof: expect.objectContaining({ authoritative: false }) }),
    );
    expect(await roundTrip(rig(), { email: "pat@outlook.example", hd: "" })).toEqual(
      expect.objectContaining({ proof: expect.objectContaining({ authoritative: false }) }),
    );
    // Gmail's name inside another domain is not Gmail.
    expect(proofFrom({ ...BASE_CLAIMS, email: "pat@gmail.com.example" })?.authoritative).toBe(
      false,
    );
  });

  it("fails with no cookie, a cookie sealed by another key, and a stale one, and clears it", async () => {
    const r = rig();
    const started = await r.flow.start("signin");
    const query = r.google.consent(started.redirectTo);
    expect(await r.flow.finish({ cookie: undefined, query })).toEqual(FAILED);
    expect(await r.flow.finish({ cookie: "", query })).toEqual(FAILED);
    expect(await r.flow.finish({ cookie: "not sealed at all", query })).toEqual(FAILED);
    // Another app's vault: the same settings, another key.
    const other = new GoogleFlow({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      baseUrl: BASE,
      vault: Vault.ephemeral(),
      clock: r.clock,
      fetch: r.google.fetch,
      log: () => {},
    });
    const elsewhere = await other.start("signin");
    const theirQuery = r.google.consent(elsewhere.redirectTo);
    expect(await r.flow.finish({ cookie: elsewhere.cookie, query: theirQuery })).toEqual(FAILED);
    // Something else the vault sealed is not a cookie.
    expect(
      await r.flow.finish({ cookie: r.vault.seal("https://ambaron.test/sign-in-link/x"), query }),
    ).toEqual(FAILED);
    // Ten minutes and a moment later.
    r.clock.advanceMinutes(10);
    expect(await r.flow.finish({ cookie: started.cookie, query })).toEqual(FAILED);
    // None of these reached Google.
    expect(r.google.tokenRequests).toEqual([]);
    expect(r.lines.map((line) => line.split(": ").pop())).toEqual([
      "no_cookie",
      "no_cookie",
      "cookie",
      "cookie",
      "cookie",
      "stale",
    ]);
  });

  it("leaves the cookie for its own flow when the return's state is not the cookie's, and never asks Google", async () => {
    const r = rig();
    const started = await r.flow.start("signin");
    const query = r.google.consent(started.redirectTo);
    const state = query.get("state") ?? "";
    const another = new URLSearchParams(query);
    another.set("state", "a-state-this-browser-never-started");
    expect(await r.flow.finish({ cookie: started.cookie, query: another })).toEqual(FAILED_KEEP);
    const none = new URLSearchParams(query);
    none.delete("state");
    expect(await r.flow.finish({ cookie: started.cookie, query: none })).toEqual(FAILED_KEEP);
    const twice = new URLSearchParams(query);
    twice.append("state", state);
    expect(await r.flow.finish({ cookie: started.cookie, query: twice })).toEqual(FAILED_KEEP);
    // An unrelated return with just an error is not this flow's either.
    expect(
      await r.flow.finish({
        cookie: started.cookie,
        query: new URLSearchParams({ error: "access_denied" }),
      }),
    ).toEqual(FAILED_KEEP);
    expect(r.google.tokenRequests).toEqual([]);
    // The flow the cookie belongs to still finishes.
    expect((await r.flow.finish({ cookie: started.cookie, query })).kind).toBe("proved");
    expect(r.lines.map((line) => line.split(": ").pop())).toEqual([
      "state",
      "state",
      "state",
      "state",
    ]);
  });

  it("fails on Google's error or the visitor's refusal, and on a return with no code, and clears the cookie", async () => {
    const r = rig();
    const started = await r.flow.start("signin");
    const state = new URL(started.redirectTo).searchParams.get("state") ?? "";
    expect(
      await r.flow.finish({
        cookie: started.cookie,
        query: new URLSearchParams({ error: "access_denied", state }),
      }),
    ).toEqual(FAILED);
    expect(
      await r.flow.finish({ cookie: started.cookie, query: new URLSearchParams({ state }) }),
    ).toEqual(FAILED);
    expect(r.google.tokenRequests).toEqual([]);
    expect(r.lines.map((line) => line.split(": ").pop())).toEqual(["provider_error", "no_code"]);
  });

  it("holds an iss in the return to the issuer exactly, an empty one included, before asking Google", async () => {
    for (const [name, values] of [
      ["empty", [""]],
      ["another", ["https://accounts.google.example"]],
      ["the old spelling", ["accounts.google.com"]],
      ["twice", ["https://accounts.google.com", "https://accounts.google.com"]],
    ] as const) {
      const r = rig();
      const started = await r.flow.start("signin");
      const query = r.google.consent(started.redirectTo);
      for (const value of values) {
        query.append("iss", value);
      }
      expect(await r.flow.finish({ cookie: started.cookie, query }), name).toEqual(FAILED);
      expect(r.google.tokenRequests, name).toEqual([]);
      expect(r.lines, name).toEqual(["google: a return from Google was not finished: iss"]);
    }
    // The issuer exactly is taken.
    const r = rig();
    const started = await r.flow.start("signin");
    const query = r.google.consent(started.redirectTo);
    query.append("iss", "https://accounts.google.com");
    expect((await r.flow.finish({ cookie: started.cookie, query })).kind).toBe("proved");
  });

  it("fails on a nonce that does not match, a token signed by another key, a wrong aud or iss, and an expired token", async () => {
    const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const now = Math.floor(Date.now() / 1000);
    const cases: [string, Claims, { nonce?: string; signWith?: KeyObject }][] = [
      ["nonce", {}, { nonce: "a-nonce-this-browser-never-started" }],
      ["another key", {}, { signWith: stranger.privateKey }],
      ["aud", { aud: OTHER_CLIENT }, {}],
      ["aud and azp", { aud: OTHER_CLIENT, azp: "x" }, {}],
      ["iss", { iss: "https://accounts.google.example" }, {}],
      // Google's older issuer value is refused (a known limit: docs/account.md).
      ["iss without its scheme", { iss: "accounts.google.com" }, {}],
      ["expired", { iat: now - 7200, exp: now - 3600 }, {}],
    ];
    for (const [name, claims, options] of cases) {
      const r = rig();
      expect(await roundTrip(r, claims, options), name).toEqual(FAILED);
      // One request to the token endpoint, never repeated.
      expect(r.google.tokenRequests, name).toHaveLength(1);
      expectFixedLines(r.lines);
      expect(r.lines, name).toHaveLength(1);
      expect(r.lines[0], name).toMatch(/: exchange/);
    }
  });

  it("refuses a signed token for this client whose azp names another, or whose aud names a second audience", async () => {
    const cases: [string, Claims][] = [
      ["azp names another client", { azp: OTHER_CLIENT }],
      ["a second audience", { aud: [CLIENT_ID, OTHER_CLIENT], azp: CLIENT_ID }],
      ["a second audience, azp another", { aud: [CLIENT_ID, OTHER_CLIENT], azp: OTHER_CLIENT }],
    ];
    for (const [name, claims] of cases) {
      const r = rig();
      expect(await roundTrip(r, claims), name).toEqual(FAILED);
      expect(r.google.tokenRequests, name).toHaveLength(1);
      expectFixedLines(r.lines);
      expect(r.lines, name).toHaveLength(1);
      expect(r.lines[0], name).toMatch(/: (audience|exchange)( \(\w+\))?$/);
    }
    // The library itself takes the first two: our own check is what refuses them.
    for (const claims of cases.slice(0, 2).map(([, c]) => c)) {
      const r = rig();
      await roundTrip(r, claims);
      expect(r.lines).toEqual(["google: a return from Google was not finished: audience"]);
    }
    // This client alone, as a list of one or with no azp at all, is taken.
    expect((await roundTrip(rig(), { aud: [CLIENT_ID] })).kind).toBe("proved");
    expect((await roundTrip(rig(), { azp: undefined })).kind).toBe("proved");
  });

  it("fails unless email_verified is exactly true, and on a missing or unusable address or id", async () => {
    const cases: [string, Claims][] = [
      ["false", { email_verified: false }],
      ["missing", { email_verified: undefined }],
      ["the string true", { email_verified: "true" }],
      ["no email", { email: undefined }],
      ["not an address", { email: "not-an-address" }],
      ["a space in it", { email: "maya buyer@gmail.com" }],
      ["an empty sub", { sub: "" }],
      ["an overlong sub", { sub: "1".repeat(256) }],
    ];
    for (const [name, claims] of cases) {
      const r = rig();
      expect(await roundTrip(r, claims), name).toEqual(FAILED);
      expect(r.lines, name).toEqual(["google: a return from Google was not finished: claims"]);
    }
  });

  it("fails when the token endpoint fails, and asks it once", async () => {
    for (const failWith of [
      { status: 400, body: JSON.stringify({ error: "invalid_grant" }) },
      { status: 500, body: "<html>an error page</html>" },
      { status: 200, body: "not json" },
    ]) {
      const r = rig();
      r.google.failWith = failWith;
      expect(await roundTrip(r)).toEqual(FAILED);
      expect(r.google.tokenRequests).toHaveLength(1);
      expectFixedLines(r.lines);
    }
    // A code used once is not good again: the second return of the same query is refused by
    // Google, and nothing of ours asks twice.
    const r = rig();
    const started = await r.flow.start("signin");
    const query = r.google.consent(started.redirectTo);
    expect((await r.flow.finish({ cookie: started.cookie, query })).kind).toBe("proved");
    expect(await r.flow.finish({ cookie: started.cookie, query })).toEqual(FAILED);
    expect(r.google.tokenRequests).toHaveLength(2);
  });

  it("logs nothing of a token, a code, the verifier, the state or the cookie", async () => {
    const r = rig();
    const started = await r.flow.start("signin");
    const contents = JSON.parse(r.vault.open(started.cookie)) as Record<string, string>;
    const query = r.google.consent(started.redirectTo, {}, { nonce: "wrong-nonce-on-purpose" });
    expect(await r.flow.finish({ cookie: started.cookie, query })).toEqual(FAILED);
    const stale = await r.flow.start("signin");
    r.clock.advanceMinutes(11);
    await r.flow.finish({ cookie: stale.cookie, query: r.google.consent(stale.redirectTo) });
    expect(r.lines.length).toBe(2);
    expectFixedLines(r.lines);
    const logged = r.lines.join("\n");
    for (const secret of [
      query.get("code") ?? "",
      contents.state ?? "",
      contents.nonce ?? "",
      contents.verifier ?? "",
      started.cookie,
      stale.cookie,
      ACCESS_TOKEN,
      ...r.google.idTokens,
      CLIENT_SECRET,
    ]) {
      expect(secret.length).toBeGreaterThan(0);
      expect(logged).not.toContain(secret);
    }
  });
});

// --- The account's side. ---

let googleIds = 0;
/** A Google account's id no other test uses. */
function newSub(): string {
  googleIds += 1;
  return `10${String(googleIds).padStart(19, "0")}`;
}

/** A Google account's proof as the flow makes one, with an id no other test uses. */
function proofOf(
  email: string,
  authoritative = email.toLowerCase().endsWith("@gmail.com"),
): GoogleProof {
  return { sub: newSub(), email, authoritative };
}

function siteWith(settings: Record<string, string> = {}): Harness {
  return harness(database, {
    script: replyOnce("Hi!"),
    signUpRequired: true,
    settings: { ...GOOGLE_SETTINGS, ...settings },
  });
}

/** A buyer made the ordinary way: a typed sign-up, then the first text with its code. */
async function typedBuyer(h: Harness, email: string, phone = newPhone()): Promise<string> {
  const signedUp = await h.ambaron.account.signUp(email, undefined);
  if (!signedUp.ok) {
    throw new Error("the sign-up was refused");
  }
  await h.text(phone, signUpText(signedUp.code));
  return (await h.scopeFor(phone)).customerId;
}

/** A buyer whose card has no address, as a customer from before sign-up was required has. */
async function buyerWithNoEmail(h: Harness): Promise<string> {
  return systemRun(h.ambaron.db, async (tx) => {
    const [customer] = await tx.insert(customers).values({}).returning({ id: customers.id });
    if (!customer) {
      throw new Error("no customer");
    }
    await tx.insert(customerIdentities).values({
      customerId: customer.id,
      kind: "phone",
      value: newPhone(),
      verifiedAt: new Date(),
    });
    await tx.insert(customerCards).values({ customerId: customer.id, data: {} });
    return customer.id;
  });
}

/**
 * A live session row, as the texted link's tap makes one (a customer, no Google account) or as a
 * Google sign-in does (a Google account, no customer), and its id. The service reads the row.
 */
async function sessionRow(
  h: Harness,
  owner: { customerId: string } | { accountId: string },
  options: { ended?: boolean } = {},
): Promise<string> {
  const now = h.clock.now();
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(webSessions)
      .values({
        customerId: "customerId" in owner ? owner.customerId : null,
        accountId: "accountId" in owner ? owner.accountId : null,
        secretHash: randomBytes(32).toString("hex"),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
        lastUsedAt: now,
        createdAt: now,
        endedAt: options.ended ? now : null,
      })
      .returning({ id: webSessions.id }),
  );
  if (!row) {
    throw new Error("no session");
  }
  return row.id;
}

async function cardOf(h: Harness, customerId: string): Promise<Record<string, unknown>> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(customerCards).where(eq(customerCards.customerId, customerId)),
  );
  return row?.data ?? {};
}

async function accountOf(h: Harness, customerId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(webAccounts).where(eq(webAccounts.customerId, customerId)),
  );
  return row;
}

async function accountsOfSub(h: Harness, sub: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx.select().from(webAccounts).where(eq(webAccounts.googleSub, sub)),
  );
}

/** Signs a proof in and gives the session's secret. */
async function signedIn(h: Harness, proof: GoogleProof): Promise<string> {
  const answer = await h.ambaron.account.googleSignIn(proof);
  if (answer.kind !== "session") {
    throw new Error(`expected a session, got ${answer.kind}`);
  }
  return answer.secret;
}

/** Connects from a fresh texted session of the customer's: the connect's return, as the route makes it. */
async function connectFromText(h: Harness, customerId: string, proof: GoogleProof) {
  return h.ambaron.account.googleConnect(
    { customerId, sessionId: await sessionRow(h, { customerId }) },
    proof,
  );
}

/**
 * Ties a Google account to a buyer as the phone's YES does (src/account/google-connect.ts, the
 * phone worker's): written here directly, as the owner, so that these tests do not depend on it.
 */
async function tieByPhone(h: Harness, sub: string, customerId: string): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx
      .update(webAccounts)
      .set({ customerId, connectedAt: h.clock.now() })
      .where(eq(webAccounts.googleSub, sub)),
  );
}

/** The unused codes stored for a Google account. */
async function codesOf(h: Harness, accountId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(signups)
      .where(and(eq(signups.accountId, accountId), isNull(signups.usedAt))),
  );
}

describe("signing in with Google", () => {
  it("makes the account on the first press, finds it on every later one, and makes one row", async () => {
    const h = siteWith();
    const proof = proofOf("maya.first@gmail.com");
    const first = await signedIn(h, proof);
    const rows = await accountsOfSub(h, proof.sub);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      googleEmail: "maya.first@gmail.com",
      googleAuthoritative: true,
      customerId: expect.any(String),
      connectedAt: null,
    });
    // The session names the Google account, whose own customer it opens: a buyer with no phone.
    expect(await h.ambaron.account.visitor(first)).toEqual({
      kind: "buyer",
      accountId: rows[0]?.id,
      session: {
        id: expect.any(String),
        customerId: rows[0]?.customerId,
        formToken: expect.stringMatching(/^[0-9a-f]{64}$/),
        via: "google",
        byTextedLink: false,
        signedInAt: h.clock.now(),
      },
    });
    expect(await h.ambaron.account.session(first)).toMatchObject({
      customerId: rows[0]?.customerId,
    });
    // A second press finds it, and makes a second session but no second row.
    const second = await signedIn(h, proof);
    expect(second).not.toBe(first);
    expect(await accountsOfSub(h, proof.sub)).toHaveLength(1);
    expect(await h.ambaron.account.visitor(second)).toMatchObject({
      kind: "buyer",
      accountId: rows[0]?.id,
      session: { customerId: rows[0]?.customerId },
    });
  });

  it("makes one row when two first presses come together", async () => {
    const h = siteWith();
    const proof = proofOf("maya.twice@gmail.com");
    const answers = await Promise.all([
      h.ambaron.account.googleSignIn(proof),
      h.ambaron.account.googleSignIn(proof),
    ]);
    expect(answers.map((answer) => answer.kind)).toEqual(["session", "session"]);
    expect(await accountsOfSub(h, proof.sub)).toHaveLength(1);
  });

  it("brings the address and its authority up to date, and finds the account by its id alone", async () => {
    const h = siteWith();
    const proof = proofOf("pat@dealer.example", true);
    await signedIn(h, proof);
    await signedIn(h, { ...proof, email: "pat.new@outlook.example", authoritative: false });
    expect(await accountsOfSub(h, proof.sub)).toMatchObject([
      { googleEmail: "pat.new@outlook.example", googleAuthoritative: false },
    ]);
  });

  it("finds nobody by an address: a card's, a typed sign-up's or the waitlist's, and changes none of them", async () => {
    const h = siteWith({ SIGNUP_CAP: "1" });
    const email = "shared.address@gmail.com";
    const buyer = await typedBuyer(h, email);
    // The cap is full now: the same address typed again goes on the waitlist.
    const listed = await h.ambaron.account.signUp(email, undefined);
    expect(listed).toMatchObject({ ok: false, reason: "full" });
    const before = await systemRun(h.ambaron.db, async (tx) => ({
      signups: await tx.select().from(signups).where(eq(signups.email, email)),
      waitlist: await tx.select().from(waitlist).where(eq(waitlist.email, email)),
    }));
    const proof = proofOf(email);
    const secret = await signedIn(h, proof);
    // A Google account of its own, with a customer of its own: not the card's buyer.
    const visitor = await h.ambaron.account.visitor(secret);
    expect(visitor).toMatchObject({ kind: "buyer" });
    expect(visitor?.session.customerId).not.toBe(buyer);
    expect(await accountsOfSub(h, proof.sub)).toMatchObject([
      { customerId: visitor?.session.customerId, connectedAt: null },
    ]);
    expect(await cardOf(h, buyer)).toEqual({ email, email_verified: false });
    expect(await h.ambaron.account.googleAccountOf(buyer)).toEqual({ state: "none" });
    expect(
      await systemRun(h.ambaron.db, async (tx) => ({
        signups: await tx.select().from(signups).where(eq(signups.email, email)),
        waitlist: await tx.select().from(waitlist).where(eq(waitlist.email, email)),
      })),
    ).toEqual(before);
  });

  it("signs nobody in for a buyer whose deletion has closed the door, and makes nothing", async () => {
    const h = siteWith();
    const buyer = await buyerWithNoEmail(h);
    const proof = proofOf("closing@gmail.com");
    expect(await connectFromText(h, buyer, proof)).toBe("connected");
    const secret = await signedIn(h, proof);
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(customers).set({ closingAt: h.clock.now() }).where(eq(customers.id, buyer)),
    );
    const sessions = async () =>
      systemRun(h.ambaron.db, (tx) => tx.select({ id: webSessions.id }).from(webSessions));
    const count = (await sessions()).length;
    expect(await h.ambaron.account.googleSignIn(proof)).toEqual({ kind: "closed" });
    expect(await sessions()).toHaveLength(count);
    // Its earlier session opens nothing: not the buyer's, and not a web-only visitor's either.
    expect(await h.ambaron.account.visitor(secret)).toBeUndefined();
  });

  it("refuses a proof the flow would never make", async () => {
    const h = siteWith();
    for (const proof of [
      { sub: "", email: "a@gmail.com", authoritative: true },
      { sub: "x".repeat(256), email: "a@gmail.com", authoritative: true },
      { sub: newSub(), email: "not an address", authoritative: true },
    ]) {
      await expect(h.ambaron.account.googleSignIn(proof)).rejects.toThrow();
    }
  });
});

describe("the step a Google account with no phone yet is shown", () => {
  /** A Google account signed in, with its id and the id of the session that signed it in. */
  async function webOnly(h: Harness, email: string) {
    const proof = proofOf(email);
    const secret = await signedIn(h, proof);
    const visitor = await h.ambaron.account.visitor(secret);
    if (!visitor?.accountId) {
      throw new Error("expected a Google account with no phone yet");
    }
    return {
      proof,
      secret,
      id: visitor.accountId,
      customerId: visitor.session.customerId,
      sessionId: visitor.session.id,
    };
  }

  /** The code of a step that made one. */
  function codeOf(step: Awaited<ReturnType<Account["phoneStep"]>>): string {
    if (!step || !("code" in step)) {
      throw new Error("expected a code");
    }
    return step.code;
  }

  it("makes a new code at each load and leaves the earlier one working, each naming its session", async () => {
    const h = siteWith();
    const { id, customerId, sessionId } = await webOnly(h, "step@gmail.com");
    const first = await h.ambaron.account.phoneStep(customerId, sessionId);
    expect(first).toEqual({
      email: "step@gmail.com",
      code: expect.stringMatching(/^\w{4}-\w{4}$/),
    });
    const second = await h.ambaron.account.phoneStep(customerId, sessionId);
    expect(codeOf(second)).not.toBe(codeOf(first));
    // A load, even one another site's link caused, does not end the code on the page before it.
    const codes = await codesOf(h, id);
    expect(codes).toHaveLength(2);
    // The rows: the account's address and the session, no network address, no place held, and
    // fifteen minutes.
    for (const row of codes) {
      expect(row).toMatchObject({
        email: "step@gmail.com",
        addressHash: null,
        holdsPlace: false,
        webSessionId: sessionId,
      });
      expect(row.expiresAt.getTime()).toBe(h.clock.now().getTime() + GOOGLE_CODE_LIFE_MS);
    }
    // Each works once, and hands back its Google account and its session.
    for (const code of [codeOf(first), codeOf(second)]) {
      expect(
        await systemRun(h.ambaron.db, (tx) => claimSignUpWithTime(tx, code, h.clock.now())),
      ).toMatchObject({ email: "step@gmail.com", accountId: id, webSessionId: sessionId });
      expect(
        await systemRun(h.ambaron.db, (tx) => claimSignUpWithTime(tx, code, h.clock.now())),
      ).toBeUndefined();
    }
  });

  it("works fifteen minutes, and its row is kept a day after it was made, so its words stay a code", async () => {
    const h = siteWith();
    const { customerId, sessionId } = await webOnly(h, "minutes@gmail.com");
    const code = codeOf(await h.ambaron.account.phoneStep(customerId, sessionId));
    const typed = await h.ambaron.account.signUp("typed.minutes@example.com", undefined);
    if (!typed.ok) {
      throw new Error("the sign-up was refused");
    }
    h.clock.advanceMinutes(16);
    expect(
      await systemRun(h.ambaron.db, (tx) => claimSignUpWithTime(tx, code, h.clock.now())),
    ).toBeUndefined();
    await h.ambaron.account.sweep();
    expect(await systemRun(h.ambaron.db, (tx) => isSignUpCode(tx, code))).toBe(true);
    // A typed sign-up's row goes at its own expiry, a day after it was made, as before.
    h.clock.advanceMinutes(24 * 60 - 15);
    await h.ambaron.account.sweep();
    expect(await systemRun(h.ambaron.db, (tx) => isSignUpCode(tx, code))).toBe(false);
    expect(await systemRun(h.ambaron.db, (tx) => isSignUpCode(tx, typed.code))).toBe(false);
  });

  it("makes no more than the day's limit of codes for one account, used or not", async () => {
    const h = siteWith();
    const { id, customerId, sessionId } = await webOnly(h, "limit@gmail.com");
    const first = codeOf(await h.ambaron.account.phoneStep(customerId, sessionId));
    await systemRun(h.ambaron.db, (tx) => claimSignUpWithTime(tx, first, h.clock.now()));
    for (let i = 1; i < GOOGLE_CODES_PER_DAY; i += 1) {
      codeOf(await h.ambaron.account.phoneStep(customerId, sessionId));
    }
    expect(await h.ambaron.account.phoneStep(customerId, sessionId)).toEqual({
      email: "limit@gmail.com",
      limit: true,
    });
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: signups.id }).from(signups).where(eq(signups.accountId, id)),
    );
    expect(rows).toHaveLength(GOOGLE_CODES_PER_DAY);
    // A day later, codes again.
    h.clock.advanceMinutes(24 * 60 + 1);
    expect(codeOf(await h.ambaron.account.phoneStep(customerId, sessionId))).toMatch(/-/);
  });

  it("is not counted against the form's limits", async () => {
    const h = siteWith();
    const { customerId, sessionId } = await webOnly(h, "limits@gmail.com");
    // Far more loads than the form's limit for one network address allows sign-ups.
    for (let i = 0; i < SIGNUPS_PER_ADDRESS + 2; i += 1) {
      codeOf(await h.ambaron.account.phoneStep(customerId, sessionId));
    }
    // The form still takes this address's sign-ups as it would have.
    for (let i = 0; i < SIGNUPS_PER_ADDRESS; i += 1) {
      expect(
        await h.ambaron.account.signUp(`limits.${i}@example.com`, "203.0.113.9"),
      ).toMatchObject({ ok: true });
    }
  });

  it("makes none for an account that has a buyer, or one that is gone", async () => {
    const h = siteWith();
    const buyer = await buyerWithNoEmail(h);
    const { proof, id, customerId, sessionId } = await webOnly(h, "tied@gmail.com");
    await tieByPhone(h, proof.sub, buyer);
    expect(await h.ambaron.account.phoneStep(customerId, sessionId)).toBeUndefined();
    expect(await codesOf(h, id)).toEqual([]);
    expect(await h.ambaron.account.phoneStep(randomUUID(), sessionId)).toBeUndefined();
    expect(await h.ambaron.account.phoneStep("not-an-id", sessionId)).toBeUndefined();
  });

  it("ends an account's waiting codes with expireGoogleCodes, and keeps their rows", async () => {
    const h = siteWith();
    const { id, customerId, sessionId } = await webOnly(h, "expire@gmail.com");
    const used = codeOf(await h.ambaron.account.phoneStep(customerId, sessionId));
    await systemRun(h.ambaron.db, (tx) => claimSignUpWithTime(tx, used, h.clock.now()));
    const waiting = codeOf(await h.ambaron.account.phoneStep(customerId, sessionId));
    const other = await webOnly(h, "other.expire@gmail.com");
    const others = codeOf(await h.ambaron.account.phoneStep(other.customerId, other.sessionId));
    await systemRun(h.ambaron.db, (tx) => expireGoogleCodes(tx, id, h.clock.now()));
    expect(
      await systemRun(h.ambaron.db, (tx) => claimSignUpWithTime(tx, waiting, h.clock.now())),
    ).toBeUndefined();
    expect(await systemRun(h.ambaron.db, (tx) => isSignUpCode(tx, waiting))).toBe(true);
    expect(await systemRun(h.ambaron.db, (tx) => isSignUpCode(tx, used))).toBe(true);
    // Another account's code is untouched.
    expect(
      await systemRun(h.ambaron.db, (tx) => claimSignUpWithTime(tx, others, h.clock.now())),
    ).toMatchObject({ accountId: other.id });
  });
});

describe("Connect Google from a buyer's session", () => {
  it("ties the Google account to the buyer at once, from a texted link's session, and writes only its row", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "maya.connect@example.com");
    const card = await cardOf(h, buyer);
    const proof = proofOf("maya.connect@gmail.com");
    expect(await connectFromText(h, buyer, proof)).toBe("connected");
    const account = await accountOf(h, buyer);
    expect(account).toMatchObject({
      googleSub: proof.sub,
      googleEmail: "maya.connect@gmail.com",
      googleAuthoritative: true,
      customerId: buyer,
      connectedAt: h.clock.now(),
    });
    expect(await cardOf(h, buyer)).toEqual(card);
    expect(await h.ambaron.account.googleAccountOf(buyer)).toEqual({
      state: "connected",
      id: account?.id,
      email: "maya.connect@gmail.com",
      authoritative: true,
      // The buyer has a phone, so Google is not their only way in and Disconnect is offered.
      onlyWayIn: false,
    });
    // From now on "Continue with Google" opens this buyer's page.
    const secret = await signedIn(h, proof);
    expect(await h.ambaron.account.session(secret)).toMatchObject({
      customerId: buyer,
      byTextedLink: false,
    });
  });

  it("answers taken, has_google and no_session, and writes nothing for any of them", async () => {
    const h = siteWith();
    const first = await buyerWithNoEmail(h);
    const second = await buyerWithNoEmail(h);
    const proof = proofOf("taken@gmail.com");
    expect(await connectFromText(h, first, proof)).toBe("connected");
    // Another buyer's Google account.
    expect(await connectFromText(h, second, proof)).toBe("taken");
    expect(await accountOf(h, second)).toBeUndefined();
    // A buyer who has one already.
    expect(await connectFromText(h, first, proofOf("another@gmail.com"))).toBe("has_google");
    // A session that is ended, someone else's, a web-only account's, or no id at all.
    const third = await buyerWithNoEmail(h);
    const fresh = proofOf("fresh@gmail.com");
    const ended = await sessionRow(h, { customerId: third }, { ended: true });
    expect(
      await h.ambaron.account.googleConnect({ customerId: third, sessionId: ended }, fresh),
    ).toBe("no_session");
    const othersSession = await sessionRow(h, { customerId: first });
    expect(
      await h.ambaron.account.googleConnect({ customerId: third, sessionId: othersSession }, fresh),
    ).toBe("no_session");
    await signedIn(h, proofOf("webonly@gmail.com"));
    const webOnly = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: webSessions.id })
        .from(webSessions)
        .where(isNull(webSessions.customerId))
        .limit(1),
    );
    expect(
      await h.ambaron.account.googleConnect(
        { customerId: third, sessionId: String(webOnly[0]?.id) },
        fresh,
      ),
    ).toBe("no_session");
    expect(
      await h.ambaron.account.googleConnect({ customerId: third, sessionId: "x" }, fresh),
    ).toBe("no_session");
    expect(await accountOf(h, third)).toBeUndefined();
    expect(await accountsOfSub(h, fresh.sub)).toEqual([]);
  });

  it("may be finished from a session the buyer's own Google account started", async () => {
    const h = siteWith();
    const buyer = await buyerWithNoEmail(h);
    const proof = proofOf("own.session@gmail.com");
    await connectFromText(h, buyer, proof);
    const account = await accountOf(h, buyer);
    const own = await sessionRow(h, { accountId: String(account?.id) });
    // It has one already, so the answer is has_google: the session counts as the buyer's.
    expect(
      await h.ambaron.account.googleConnect(
        { customerId: buyer, sessionId: own },
        proofOf("second@gmail.com"),
      ),
    ).toBe("has_google");
  });

  it("adopts a Google account that signed in with no phone yet, ends its sessions and its waiting codes", async () => {
    const h = siteWith();
    const buyer = await buyerWithNoEmail(h);
    const proof = proofOf("adopted@gmail.com");
    const webOnly = await signedIn(h, proof);
    const [before] = await accountsOfSub(h, proof.sub);
    const visitor = await h.ambaron.account.visitor(webOnly);
    if (!visitor?.accountId) {
      throw new Error("expected a Google account with no phone yet");
    }
    const step = await h.ambaron.account.phoneStep(visitor.session.customerId, visitor.session.id);
    const code = step && "code" in step ? step.code : "";
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(webAccounts)
        .set({
          askedCustomerId: buyer,
          askedUntil: h.clock.now(),
          askedEventId: randomUUID(),
          askedSessionId: visitor.session.id,
        })
        .where(eq(webAccounts.googleSub, proof.sub)),
    );
    expect(await connectFromText(h, buyer, proof)).toBe("connected");
    const [after] = await accountsOfSub(h, proof.sub);
    expect(after).toMatchObject({
      id: before?.id,
      customerId: buyer,
      connectedAt: h.clock.now(),
      askedCustomerId: null,
      askedUntil: null,
      askedEventId: null,
      askedSessionId: null,
    });
    // The session it started before the tie is ended, not let into the buyer's account: it may be
    // another browser that proved the Google account long ago.
    expect(await h.ambaron.account.visitor(webOnly)).toBeUndefined();
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .select()
          .from(webSessions)
          .where(eq(webSessions.accountId, String(before?.id))),
      ),
    ).toEqual([]);
    // Its code shown before the tie no longer works, and is still known as a code.
    expect(
      await systemRun(h.ambaron.db, (tx) => claimSignUpWithTime(tx, code, h.clock.now())),
    ).toBeUndefined();
    expect(await systemRun(h.ambaron.db, (tx) => isSignUpCode(tx, code))).toBe(true);
    // A press of "Continue with Google" now opens the buyer's page.
    expect(await h.ambaron.account.session(await signedIn(h, proof))).toMatchObject({
      customerId: buyer,
      byTextedLink: false,
    });
  });

  it("refuses a connect whose session was signed out before it, and writes nothing", async () => {
    const h = siteWith();
    const buyer = await buyerWithNoEmail(h);
    const sessionId = await sessionRow(h, { customerId: buyer });
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(webSessions).where(eq(webSessions.id, sessionId)),
    );
    // Signed out as the sign-out route does it: the session's row is ended. The connect reads the
    // row FOR UPDATE, so on a real server a sign-out in flight and a connect take turns; here, on
    // one connection, the sign-out has committed first.
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(webSessions).set({ endedAt: h.clock.now() }).where(eq(webSessions.id, sessionId)),
    );
    const proof = proofOf("late.connect@gmail.com");
    expect(await h.ambaron.account.googleConnect({ customerId: buyer, sessionId }, proof)).toBe(
      "no_session",
    );
    expect(await accountsOfSub(h, proof.sub)).toEqual([]);
    expect(row?.customerId).toBe(buyer);
  });
});

describe("Disconnect", () => {
  it("removes only the account the form names, with every session it started, and leaves the texted link's", async () => {
    const h = siteWith();
    const buyer = await buyerWithNoEmail(h);
    const other = await buyerWithNoEmail(h);
    const proof = proofOf("disconnect@gmail.com");
    await connectFromText(h, buyer, proof);
    const otherProof = proofOf("other.disconnect@gmail.com");
    await connectFromText(h, other, otherProof);
    const account = await accountOf(h, buyer);
    const googleSecret = await signedIn(h, proof);
    const texted = await sessionRow(h, { customerId: buyer });
    // A form that names another buyer's account, or none, changes nothing.
    const othersAccount = await accountOf(h, other);
    expect(
      await h.ambaron.account.googleDisconnect({
        customerId: buyer,
        accountId: String(othersAccount?.id),
      }),
    ).toBe(false);
    expect(await h.ambaron.account.googleDisconnect({ customerId: buyer, accountId: "nope" })).toBe(
      false,
    );
    expect(
      await h.ambaron.account.googleDisconnect({
        customerId: buyer,
        accountId: String(account?.id),
      }),
    ).toBe(true);
    expect(await accountOf(h, buyer)).toBeUndefined();
    expect(await accountOf(h, other)).toBeDefined();
    expect(await h.ambaron.account.visitor(googleSecret)).toBeUndefined();
    const left = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: webSessions.id }).from(webSessions).where(eq(webSessions.id, texted)),
    );
    expect(left).toHaveLength(1);
    expect(await h.ambaron.account.googleAccountOf(buyer)).toEqual({ state: "none" });
  });
});

describe("the sweep", () => {
  it("keeps an account with a customer, and removes a row from before 0062 with none once it has no session, is asked nothing and is a day old", async () => {
    const h = siteWith();
    const buyer = await buyerWithNoEmail(h);
    const abandoned = proofOf("abandoned@gmail.com");
    const live = proofOf("still.signed.in@gmail.com");
    const asked = proofOf("being.asked@gmail.com");
    const tied = proofOf("tied.sweep@gmail.com");
    const young = proofOf("young@gmail.com");
    const free = proofOf("free.account@gmail.com");
    const abandonedSecret = await signedIn(h, abandoned);
    const liveSecret = await signedIn(h, live);
    const askedSecret = await signedIn(h, asked);
    const tiedSecret = await signedIn(h, tied);
    const freeSecret = await signedIn(h, free);
    await tieByPhone(h, tied.sub, buyer);
    // Rows as the version before 0062 left them: an account with no customer.
    for (const proof of [abandoned, live, asked]) {
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .update(webAccounts)
          .set({ customerId: null })
          .where(eq(webAccounts.googleSub, proof.sub)),
      );
    }
    // Every session but the live one's ends: signed out.
    for (const secret of [abandonedSecret, askedSecret, tiedSecret, freeSecret]) {
      await h.ambaron.account.signOut(secret);
    }
    h.clock.advanceMinutes(25 * 60);
    // The live one is used now and then, so it is not idle (its session still names the account).
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(webSessions)
        .set({ lastUsedAt: h.clock.now() })
        .where(eq(webSessions.secretHash, sha256Hex(liveSecret))),
    );
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(webAccounts)
        .set({
          askedCustomerId: buyer,
          askedUntil: new Date(h.clock.now().getTime() + 10 * 60_000),
        })
        .where(eq(webAccounts.googleSub, asked.sub)),
    );
    const youngSecret = await signedIn(h, young);
    await h.ambaron.account.signOut(youngSecret);
    await h.ambaron.account.sweep();
    expect(await accountsOfSub(h, abandoned.sub)).toEqual([]);
    expect(await accountsOfSub(h, live.sub)).toHaveLength(1);
    expect(await accountsOfSub(h, asked.sub)).toHaveLength(1);
    expect(await accountsOfSub(h, tied.sub)).toHaveLength(1);
    expect(await accountsOfSub(h, young.sub)).toHaveLength(1);
    // A free account, signed out a day ago, is kept with its customer until its own deletion.
    expect(await accountsOfSub(h, free.sub)).toMatchObject([{ customerId: expect.any(String) }]);
    // Pressing the button again makes it again, with a customer this time.
    await signedIn(h, abandoned);
    expect(await accountsOfSub(h, abandoned.sub)).toMatchObject([
      { customerId: expect.any(String) },
    ]);
  });
});
describe("a buyer's deletion", () => {
  it("ends the Google account's sessions at the door, and its last step removes the account and its codes", async () => {
    const h = siteWith();
    const buyer = await buyerWithNoEmail(h);
    const proof = proofOf("deleted@gmail.com");
    await connectFromText(h, buyer, proof);
    const account = await accountOf(h, buyer);
    const secret = await signedIn(h, proof);
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(signups).values({
        codeHash: randomBytes(32).toString("hex"),
        email: "deleted@gmail.com",
        accountId: String(account?.id),
        expiresAt: new Date(h.clock.now().getTime() + GOOGLE_CODE_LIFE_MS),
      }),
    );
    await systemRun(h.ambaron.db, (tx) => endEverySession(tx, buyer, h.clock.now()));
    expect(await h.ambaron.account.visitor(secret)).toBeUndefined();
    const open = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: webSessions.id })
        .from(webSessions)
        .where(and(eq(webSessions.accountId, String(account?.id)), isNull(webSessions.endedAt))),
    );
    expect(open).toEqual([]);
    await systemRun(h.ambaron.db, (tx) =>
      removeAccountRows(tx, { customerId: buyer, email: undefined }),
    );
    expect(await accountsOfSub(h, proof.sub)).toEqual([]);
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .select()
          .from(webSessions)
          .where(eq(webSessions.accountId, String(account?.id))),
      ),
    ).toEqual([]);
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx
          .select()
          .from(signups)
          .where(eq(signups.accountId, String(account?.id))),
      ),
    ).toEqual([]);
  });
});

describe("the door the routes reach", () => {
  it("is off with no flow: no button, and nothing it is asked does anything", async () => {
    const h = siteWith();
    const door = googleDoor(undefined, h.ambaron.account);
    expect(door.enabled).toBe(false);
    await expect(door.start("signin")).rejects.toThrow();
    expect(await door.finish({ cookie: "x", query: new URLSearchParams() })).toEqual(FAILED);
    const proof = proofOf("a@gmail.com");
    await expect(door.signIn(proof)).rejects.toThrow();
    const buyer = await buyerWithNoEmail(h);
    const session = { customerId: buyer, sessionId: await sessionRow(h, { customerId: buyer }) };
    await expect(door.connect(session, proof)).rejects.toThrow();
    await expect(
      door.disconnect({ customerId: buyer, accountId: session.sessionId }),
    ).rejects.toThrow();
    expect(await accountsOfSub(h, proof.sub)).toEqual([]);
  });

  it("shows the account page's row as off with Google sign-in off", async () => {
    const off = harness(database, { script: replyOnce("Hi!") });
    const buyer = await buyerWithNoEmail(off);
    expect(await off.ambaron.account.googleAccountOf(buyer)).toEqual({ state: "off" });
    expect(off.ambaron.google.enabled).toBe(false);
    await expect(off.ambaron.google.start("signin")).rejects.toThrow();
  });
});

describe("the tables behind it", () => {
  it("gives the run role no right at all on google_accounts", async () => {
    const h = siteWith();
    for (const right of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      const result: unknown = await systemRun(h.ambaron.db, (tx) =>
        tx.execute(
          sql`select has_table_privilege('ambaron_app', 'public.google_accounts', ${right}) as held`,
        ),
      );
      const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
        held: boolean;
      }[];
      expect(rows[0]?.held, right).toBe(false);
    }
    const buyer = await buyerWithNoEmail(h);
    await connectFromText(h, buyer, proofOf("rights@gmail.com"));
    const scope = customerScope(h.ambaron.db, buyer);
    expect(await refusal(scope.run((tx) => tx.select().from(webAccounts)))).toMatch(
      /permission denied/,
    );
    expect(
      await refusal(
        scope.run((tx) =>
          tx.update(webAccounts).set({ customerId: null }).where(eq(webAccounts.customerId, buyer)),
        ),
      ),
    ).toMatch(/permission denied/);
  });

  it("holds one Google account to one buyer and one buyer to one Google account, and connected_at to a buyer", async () => {
    const h = siteWith();
    const first = await buyerWithNoEmail(h);
    const row = (customerId: string | null, sub: string) => ({
      customerId,
      connectedAt: customerId === null ? null : new Date(),
      googleSub: sub,
      googleEmail: "x@gmail.com",
      googleAuthoritative: true,
    });
    const insert = (value: ReturnType<typeof row>) =>
      systemRun(h.ambaron.db, (tx) => tx.insert(webAccounts).values(value));
    const one = newSub();
    await insert(row(first, one));
    expect(await refusal(insert(row(null, one)))).toMatch(/google_accounts_sub/);
    expect(await refusal(insert(row(first, newSub())))).toMatch(/google_accounts_customer/);
    // Any number of accounts with no buyer yet.
    await insert(row(null, newSub()));
    await insert(row(null, newSub()));
    expect(await refusal(insert({ ...row(null, newSub()), connectedAt: new Date() }))).toMatch(
      /google_accounts_connected_check/,
    );
    // Since 0062 an account has its customer before any phone is tied: no connected_at then.
    const second = await buyerWithNoEmail(h);
    await insert({ ...row(second, newSub()), connectedAt: null });
    expect(await refusal(insert(row(null, "")))).toMatch(/google_accounts_values_check/);
  });

  it("holds a session to exactly one of a customer and a Google account", async () => {
    const h = siteWith();
    const buyer = await buyerWithNoEmail(h);
    await signedIn(h, proofOf("owner.check@gmail.com"));
    const [account] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ id: webAccounts.id }).from(webAccounts).limit(1),
    );
    const now = h.clock.now();
    const session = (customerId: string | null, accountId: string | null) =>
      systemRun(h.ambaron.db, (tx) =>
        tx.insert(webSessions).values({
          customerId,
          accountId,
          secretHash: randomBytes(32).toString("hex"),
          expiresAt: now,
          lastUsedAt: now,
        }),
      );
    expect(await refusal(session(null, null))).toMatch(/web_sessions_owner_check/);
    expect(await refusal(session(buyer, String(account?.id)))).toMatch(/web_sessions_owner_check/);
  });
});

// --- The whole way, through the real HTTP app. ---

/** A browser of its own: a cookie jar that keeps what the app sets and drops what it clears. */
class Browser {
  readonly jar = new Map<string, string>();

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

  /**
   * A view of the account as this browser sees it, with its form token: the Plan view at /account
   * unless the test names another (STEP for "One step left").
   */
  async account(path = "/account"): Promise<{ status: number; html: string; token: string }> {
    const response = await this.go(path);
    const html = await response.text();
    return {
      status: response.status,
      html,
      token: String(/name="form" value="([0-9a-f]{64})"/.exec(html)?.[1]),
    };
  }
}

const SESSION = "__Host-ambaron_session";
const FLOW = "__Host-ambaron_google";

/** The Account view, where the Sign-in card, Connect Google, Disconnect and Sign out are. */
const DETAILS = "/account/details";

/** Where connecting and disconnecting send the buyer back: the Account view's Sign-in card. */
const SIGNIN_CARD = "/account/details#signin";

/** "One step left": where a buyer who may text and has no phone yet connects one. */
const STEP = "/account/phone";

/** The nav of a page drawn for a signed-in buyer. */
const SIGNED_IN_NAV = '<a class="kt-nav__login" href="/account" aria-current="page">Account</a>';

/** The Sign-in card's Google row for a connected account: its name, then its address. */
function connectedRow(email: string): string {
  return `<p class="kt-account__name">Google</p>\n<p class="kt-account__desc"><span class="kt-account__email">${email}</span></p>`;
}

/** The addresses of a refusal's "Go back and try again", as written. */
function backLinks(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)">Go back and try again</g)].map((m) => String(m[1]));
}

let httpPhones = 0;
function usPhone(): string {
  httpPhones += 1;
  return `+1202555${String(7100 + httpPhones).padStart(4, "0")}`;
}

/** Signs a browser in by a link texted to the buyer's phone. */
async function textedSignIn(h: Harness, browser: Browser, phone: string): Promise<void> {
  await browser.post("/signin", { phone });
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

/** The address a start's redirect sends the browser to Google with. */
function googleAddressOf(response: Response): string {
  expect(response.status).toBe(303);
  return String(response.headers.get("location"));
}

/** The code on "One step left", as the prepared text carries it. */
function codeIn(html: string): string {
  return String(/My sign-up code is ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(html)?.[1]);
}

/** The Google account's id the Disconnect form names. */
function accountIdIn(html: string): string {
  return String(/name="account" value="([0-9a-f-]{36})"/.exec(html)?.[1]);
}

describe("the whole way through the HTTP app", () => {
  const google = new StandInGoogle();
  const site = () =>
    harness(database, {
      script: replyOnce("Hi!"),
      signUpRequired: true,
      settings: GOOGLE_SETTINGS,
      googleFetch: google.fetch,
    });

  /** A buyer signed up with this address, texted in, and signed in by a texted link. */
  async function buyerIn(h: Harness, email: string) {
    const phone = usPhone();
    const customerId = await typedBuyer(h, email, phone);
    const browser = new Browser(h);
    await textedSignIn(h, browser, phone);
    return { phone, customerId, browser };
  }

  /** "Continue with Google" on a page, Google's consent, and the return, in one browser. */
  async function pressGoogle(
    browser: Browser,
    intent: "signin" | "signup" | "connect",
    claims: Claims,
  ): Promise<Response> {
    const start = await browser.go(`/auth/google/start?for=${intent}`, {
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(browser.jar.has(FLOW)).toBe(true);
    const query = google.consent(googleAddressOf(start), claims);
    return browser.go(`/auth/google/callback?${query}`);
  }

  it("signs a new Google account in from either page, offers the step, and finds it again on a second press", async () => {
    const h = site();
    for (const intent of ["signup", "signin"] as const) {
      const sub = newSub();
      const claims = { sub, email: `new.${intent}@gmail.com` };
      const browser = new Browser(h);
      const back = await pressGoogle(browser, intent, claims);
      expect(back.status, intent).toBe(303);
      expect(back.headers.get("location"), intent).toBe("/account");
      expect(browser.jar.has(SESSION), intent).toBe(true);
      expect(browser.jar.has(FLOW), intent).toBe(false);
      expect(await accountsOfSub(h, sub)).toHaveLength(1);
      // The Plan view opens at once, with the step offered on it to a buyer who may text.
      const plan = await browser.account();
      expect(plan.status, intent).toBe(200);
      expect(plan.html).toContain("Connect your phone");
      expect(plan.html).toContain(`href="${STEP}"`);
      expect(plan.html).not.toContain("One step left.");
      const step = await browser.account(STEP);
      expect(step.status, intent).toBe(200);
      expect(step.html).toContain("One step left.");
      expect(step.html).toContain(`new.${intent}@gmail.com`);
      expect(codeIn(step.html)).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
      // A second press, in another browser, finds the same account.
      const again = new Browser(h);
      expect(
        (await pressGoogle(again, intent === "signin" ? "signup" : "signin", claims)).status,
      ).toBe(303);
      expect(await accountsOfSub(h, sub)).toHaveLength(1);
    }
  });

  it("gives an account with no phone the Plan view's plan choice and its free quarter", async () => {
    // Who may text as the app wires it, and the owner plan on sale with the stand-in payments.
    const h = harness(database, {
      script: replyOnce("Hi!"),
      signUpRequired: true,
      settings: { ...GOOGLE_SETTINGS, OWNER_SALES: "on" },
      googleFetch: google.fetch,
      mayTextFor: "wired",
    });
    const sub = newSub();
    const browser = new Browser(h);
    await pressGoogle(browser, "signup", { sub, email: "no.phone.plan@gmail.com" });
    const customerId = String((await accountsOfSub(h, sub))[0]?.customerId);
    const plan = await browser.account();
    expect(plan.status).toBe(200);
    expect(plan.html).toContain('<h2 class="kt-account__planname">Ambaron Free</h2>');
    expect(plan.html).toContain('action="/account/plan/checkout"');
    // Free does not text, so the step to connect a phone is not offered.
    expect(plan.html).not.toContain("Connect your phone");
    // The stand-in provider told it has this customer, with no subscription, as a browser finds it.
    h.ambaron.fakePayments?.present.set(FakePayments.customerIdFor(customerId), {
      plan: "free",
      status: "none",
      providerSubscriptionId: null,
    });
    const checkout = await browser.post("/account/plan/checkout", {
      form: plan.token,
      plan: "owner_small",
      term: "quarter",
    });
    expect(checkout.status).toBe(200);
    expect(await checkout.text()).toContain(
      `<h1 class="kt-signin__cardh1">${planName("owner_small")}</h1>`,
    );

    // A Buying Pass's free quarter on the account's own customer, started by its button.
    await systemRun(h.ambaron.db, async (tx) => {
      const [pass] = await tx
        .insert(passes)
        .values({
          customerId,
          provider: "stand-in",
          providerSessionId: `cs_no_phone_${randomUUID().replaceAll("-", "")}`,
          offeredAt: new Date(),
          status: "ended",
          endReason: "checkout_expired",
          endedAt: new Date(),
        })
        .returning({ id: passes.id });
      await tx.insert(passCredits).values({
        customerId,
        passId: String(pass?.id),
        grantedAt: new Date(),
        lapsesAt: new Date(Date.now() + 182 * 86_400_000),
      });
    });
    const offered = await browser.account();
    expect(offered.html).toContain('action="/account/plan/free-quarter"');
    const pressed = await browser.post("/account/plan/free-quarter", { form: offered.token });
    expect(pressed.status).toBe(303);
    expect(pressed.headers.get("location")).toBe("/account");
    const grants = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ plan: planGrants.plan })
        .from(planGrants)
        .where(eq(planGrants.customerId, customerId)),
    );
    expect(grants).toEqual([{ plan: "owner_small" }]);
    const granted = await browser.account();
    expect(granted.html).toContain(
      `<h2 class="kt-account__planname">${planName("owner_small")}</h2>`,
    );
    // The grant includes texting, so now the step to connect a phone is offered.
    expect(granted.html).toContain("Connect your phone");
  });

  it("makes a new code at each load of the step, none for a HEAD or a prefetch, and the earlier one still works", async () => {
    const h = site();
    const sub = newSub();
    const browser = new Browser(h);
    await pressGoogle(browser, "signup", { sub, email: "codes@gmail.com" });
    const id = String((await accountsOfSub(h, sub))[0]?.id);
    // The Plan view makes no code: only a load of the step does.
    await browser.account();
    expect(await codesOf(h, id)).toHaveLength(0);
    const first = codeIn((await browser.account(STEP)).html);
    const second = codeIn((await browser.account(STEP)).html);
    expect(second).not.toBe(first);
    const stored = async () => (await codesOf(h, id)).length;
    expect(await stored()).toBe(2);
    const head = await browser.go(STEP, { method: "HEAD" });
    expect(head.status).toBe(200);
    const prefetch = await browser.go(STEP, { headers: { "sec-purpose": "prefetch" } });
    expect(prefetch.status).toBe(204);
    // A load another site's link caused makes a code too, and ends neither of the earlier two.
    const crossSite = codeIn(
      await (await browser.go(STEP, { headers: { "sec-fetch-site": "cross-site" } })).text(),
    );
    expect(await stored()).toBe(3);
    for (const code of [first, second, crossSite]) {
      expect(
        await systemRun(h.ambaron.db, (tx) => claimSignUpWithTime(tx, code, h.clock.now())),
      ).toMatchObject({ accountId: id });
    }
  });

  it("shows the limit's page past the day's codes, with no code on it", async () => {
    const h = site();
    const sub = newSub();
    const browser = new Browser(h);
    await pressGoogle(browser, "signup", { sub, email: "many.loads@gmail.com" });
    for (let i = 0; i < GOOGLE_CODES_PER_DAY; i += 1) {
      expect(codeIn((await browser.account(STEP)).html)).toMatch(/-/);
    }
    const limited = await browser.account(STEP);
    expect(limited.status).toBe(200);
    expect(limited.html).toContain("Come back tomorrow for a new one.");
    expect(limited.html).not.toContain("My sign-up code is");
    expect((await codesOf(h, String((await accountsOfSub(h, sub))[0]?.id))).length).toBe(
      GOOGLE_CODES_PER_DAY,
    );
  });

  it("signs out a browser that proved the Google account before Connect tied it, until it presses Google again", async () => {
    const h = site();
    const sub = newSub();
    const claims = { sub, email: "before.connect@gmail.com" };
    const early = new Browser(h);
    await pressGoogle(early, "signin", claims);
    expect((await early.account(STEP)).html).toContain("One step left.");
    const { customerId, browser } = await buyerIn(h, "before.connect@example.com");
    expect((await pressGoogle(browser, "connect", claims)).headers.get("location")).toBe(
      SIGNIN_CARD,
    );
    // The earlier browser's session is gone: it is sent to sign in, not into the buyer's account.
    const after = await early.go("/account");
    expect(after.status).toBe(303);
    expect(after.headers.get("location")).toBe("/signin");
    // Pressing "Continue with Google" again proves the account now, and opens the buyer's page.
    await pressGoogle(early, "signin", claims);
    const page = await early.account(DETAILS);
    expect(page.status).toBe(200);
    expect(page.html).toContain(connectedRow("before.connect@gmail.com"));
    expect(await accountOf(h, customerId)).toMatchObject({ googleSub: sub });
  });

  it("opens every view to an account with no phone, keeps its only way in, and signs it out with its form token", async () => {
    const h = site();
    const browser = new Browser(h);
    const sub = newSub();
    await pressGoogle(browser, "signin", { sub, email: "web.only@gmail.com" });
    // The Plan view of a free account with the owner plan off sale carries no form: the session's
    // token is read from the Account view, whose Sign out carries it.
    expect((await browser.account()).status).toBe(200);
    const token = (await browser.account(DETAILS)).token;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const id = String((await accountsOfSub(h, sub))[0]?.id);
    // The account's own customer is a buyer for every view.
    for (const path of [DETAILS, "/account/privacy", "/account/delete"]) {
      const view = await browser.account(path);
      expect(view.status, path).toBe(200);
      expect(view.html, path).toContain(SIGNED_IN_NAV);
    }
    // No phone, so no texted link on the Account view, and no Disconnect for its only way in.
    const details = await browser.account(DETAILS);
    expect(details.html).toContain(connectedRow("web.only@gmail.com"));
    expect(details.html).not.toContain('action="/account/google/disconnect"');
    // A Disconnect posted anyway changes nothing, and this browser stays signed in.
    const disconnect = await browser.post("/account/google/disconnect", {
      form: token,
      account: id,
    });
    expect(disconnect.status).toBe(303);
    expect(disconnect.headers.get("location")).toBe(SIGNIN_CARD);
    expect(await accountsOfSub(h, sub)).toMatchObject([{ googleSub: sub }]);
    expect(browser.jar.has(SESSION)).toBe(true);
    // "Delete my data"'s texted sign-in link has no phone to go to: back to the page, nothing sent.
    const link = await browser.post("/account/delete/sign-in", { form: token });
    expect(link.status).toBe(303);
    expect(link.headers.get("location")).toBe("/account/delete");
    // A sign-out with a wrong token is refused, back to the Account view, which is drawn signed
    // in; with its own token it ends the session.
    const refused = await browser.post("/signout", { form: "0".repeat(64) });
    expect(refused.status).toBe(403);
    const refusedHtml = await refused.text();
    expect(backLinks(refusedHtml)).toEqual([DETAILS]);
    expect(refusedHtml).toContain(SIGNED_IN_NAV);
    expect(browser.jar.has(SESSION)).toBe(true);
    const out = await browser.post("/signout", { form: token });
    expect(out.status).toBe(303);
    expect((await browser.account()).status).toBe(303);
  });

  it("deletes an account with no phone by its button, and texts nobody", async () => {
    const h = site();
    const browser = new Browser(h);
    const sub = newSub();
    await pressGoogle(browser, "signup", { sub, email: "no.phone.delete@gmail.com" });
    const customerId = String((await accountsOfSub(h, sub))[0]?.customerId);
    const page = await browser.account("/account/delete");
    expect(page.html).toContain('<label for="confirm-word">Type DELETE to confirm</label>');
    const gone = await browser.post("/account/delete", { form: page.token, confirm: "DELETE" });
    expect(gone.status).toBe(200);
    expect(await gone.text()).toContain("Your data is deleted");
    expect(await accountsOfSub(h, sub)).toEqual([]);
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.select({ id: customers.id }).from(customers).where(eq(customers.id, customerId)),
      ),
    ).toEqual([]);
    expect(h.messaging.sent).toHaveLength(0);
    expect(browser.jar.has(SESSION)).toBe(false);
  });

  it("lets a buyer whose session Google started delete inside the fifteen minutes, and not after them", async () => {
    const h = site();
    const buyer = await typedBuyer(h, "google.delete@example.com", usPhone());
    const sub = newSub();
    const claims = { sub, email: "google.delete@gmail.com" };
    const browser = new Browser(h);
    await pressGoogle(browser, "signup", claims);
    await tieByPhone(h, sub, buyer);
    const stillThere = async () =>
      (
        await systemRun(h.ambaron.db, (tx) =>
          tx.select({ id: customers.id }).from(customers).where(eq(customers.id, buyer)),
        )
      ).length;

    // The session "Continue with Google" started is a sign-in like a texted link's: while it is
    // younger than the fifteen minutes, the page before the button opens for the buyer.
    const page = await browser.account("/account/delete");
    expect(page.status).toBe(200);
    expect(page.html).toContain('<label for="confirm-word">Type DELETE to confirm</label>');

    // Past them, the same session opens only the panel, and its button deletes nothing.
    h.clock.advanceMinutes(DELETE_FRESH_MS / 60_000 + 1);
    const late = await browser.account("/account/delete");
    expect(late.status).toBe(200);
    expect(late.html).toContain("Sign in again to do this");
    expect(late.html).not.toContain('name="confirm"');
    const refused = await browser.post("/account/delete", { form: late.token, confirm: "DELETE" });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("Sign in again to do this");
    expect(await stillThere()).toBe(1);
    expect(browser.jar.has(SESSION)).toBe(true);

    // Pressing "Continue with Google" again is a new sign-in, and with it DELETE deletes: the
    // buyer is gone, and this browser is signed out.
    await pressGoogle(browser, "signin", claims);
    const again = await browser.account("/account/delete");
    expect(again.html).toContain('<label for="confirm-word">Type DELETE to confirm</label>');
    const gone = await browser.post("/account/delete", { form: again.token, confirm: "DELETE" });
    expect(gone.status).toBe(200);
    expect(await gone.text()).toContain("Your data is deleted");
    expect(await stillThere()).toBe(0);
    expect(browser.jar.has(SESSION)).toBe(false);
    const after = await browser.go("/account");
    expect(after.status).toBe(303);
    expect(after.headers.get("location")).toBe("/signin");
  });

  it("opens the buyer's account page and plan routes once the phone has tied the account", async () => {
    const h = site();
    const phone = usPhone();
    const buyer = await typedBuyer(h, "tied.http@example.com", phone);
    const sub = newSub();
    const browser = new Browser(h);
    await pressGoogle(browser, "signup", { sub, email: "tied.http@gmail.com" });
    expect((await browser.account(STEP)).html).toContain("One step left.");
    // The phone's YES, written as the owner (the phone worker's step does it in the app).
    await tieByPhone(h, sub, buyer);
    const plan = await browser.account();
    expect(plan.status).toBe(200);
    expect(plan.html).not.toContain("One step left.");
    expect(plan.html).not.toContain("Connect your phone");
    // With the phone tied, the step is over: it sends the browser to the Plan view.
    const over = await browser.go(STEP);
    expect(over.status).toBe(303);
    expect(over.headers.get("location")).toBe("/account");
    const page = await browser.account(DETAILS);
    expect(page.status).toBe(200);
    expect(page.html).toContain(connectedRow("tied.http@gmail.com"));
    const improve = await browser.post("/account/improve", { form: page.token, use: "off" });
    expect(improve.status).toBe(303);
    expect(improve.headers.get("location")).toBe("/account/privacy");
    const done = await browser.go("/account/plan/done");
    expect(done.headers.get("location")).toBe("/account");
  });

  it("connects by the account page's link in one round trip, and Disconnect ends that account's sessions", async () => {
    const h = site();
    const { phone, customerId, browser } = await buyerIn(h, "maya.whole@example.com");
    const sub = newSub();
    const claims = { sub, email: "maya.whole@gmail.com" };
    const before = await browser.account(DETAILS);
    expect(before.html).toContain('href="/auth/google/start?for=connect"');
    // Connect Google is on the Account view alone.
    expect((await browser.account()).html).not.toContain("/auth/google/start?for=connect");
    const back = await pressGoogle(browser, "connect", claims);
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe(SIGNIN_CARD);
    expect(await accountOf(h, customerId)).toMatchObject({ googleSub: sub, customerId });
    const after = await browser.account(DETAILS);
    expect(after.html).toContain('<div class="kt-account__card" id="signin">');
    expect(after.html).toContain(connectedRow("maya.whole@gmail.com"));
    // A buyer who has one already is sent back to the row, and nothing is started.
    const again = await browser.go("/auth/google/start?for=connect", {
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(again.headers.get("location")).toBe(SIGNIN_CARD);
    expect(browser.jar.has(FLOW)).toBe(false);

    // Another browser signs in with Google, straight to the buyer's page.
    const other = new Browser(h);
    const signedIn = await pressGoogle(other, "signin", claims);
    expect(signedIn.headers.get("location")).toBe("/account");
    const googlePage = await other.account(DETAILS);
    expect(googlePage.status).toBe(200);
    expect(googlePage.html).toContain(connectedRow("maya.whole@gmail.com"));
    // Its heading names the Google account it is signed in with, not the phone.
    expect(googlePage.html).toMatch(/Signed in with Google as <span[^>]*>maya\.whole@gmail\.com</);
    expect(after.html).not.toContain("Signed in with Google as");

    // Disconnect from the texted session: the Google browser is signed out, this one is not.
    const disconnected = await browser.post("/account/google/disconnect", {
      form: after.token,
      account: accountIdIn(after.html),
    });
    expect(disconnected.status).toBe(303);
    expect(disconnected.headers.get("location")).toBe(SIGNIN_CARD);
    expect((await other.account()).status).toBe(303);
    expect((await browser.account()).status).toBe(200);
    expect(await accountOf(h, customerId)).toBeUndefined();

    // Connected again and disconnected from the Google browser itself: it goes to sign in.
    await pressGoogle(browser, "connect", claims);
    const third = new Browser(h);
    await pressGoogle(third, "signin", claims);
    const own = await third.account(DETAILS);
    const self = await third.post("/account/google/disconnect", {
      form: own.token,
      account: accountIdIn(own.html),
    });
    expect(self.headers.get("location")).toBe("/signin?google=disconnected");
    // The sign-in page says so, in one fixed sentence, for that query alone.
    const notice = "Google is disconnected from your account.";
    expect(await (await third.go("/signin?google=disconnected")).text()).toContain(notice);
    expect(await (await third.go("/signin?google=other")).text()).not.toContain(notice);
    expect(await (await third.go("/signin")).text()).not.toContain(notice);
    expect((await browser.account()).status).toBe(200);
    expect(phone).toMatch(/^\+1/);
  });

  it("refuses a Disconnect with a wrong token or from another site, back to the Account view signed in, and disconnects nothing", async () => {
    const h = site();
    const { customerId, browser } = await buyerIn(h, "refused.disconnect@example.com");
    const sub = newSub();
    await pressGoogle(browser, "connect", { sub, email: "refused.disconnect@gmail.com" });
    const page = await browser.account(DETAILS);
    const account = accountIdIn(page.html);
    expect(account).toMatch(/^[0-9a-f-]{36}$/);
    for (const [label, fields, headers] of [
      ["no token", { account }, {}],
      ["wrong token", { form: "0".repeat(64), account }, {}],
      [
        "from another site",
        { form: page.token, account },
        { "sec-fetch-site": "cross-site", origin: "https://elsewhere.example" },
      ],
    ] as const) {
      const response = await browser.post(
        "/account/google/disconnect?back=https://elsewhere.example/x",
        { ...fields, back: "https://elsewhere.example/y" },
        headers,
      );
      expect(response.status, label).toBe(403);
      const html = await response.text();
      expect(html, label).toContain("Nothing was changed");
      expect(backLinks(html), label).toEqual([DETAILS]);
      expect(html, label).toContain(SIGNED_IN_NAV);
      expect(html, label).not.toMatch(/>Log in<|>Get started</);
      expect(html, label).not.toContain("elsewhere");
    }
    expect(await accountOf(h, customerId)).toMatchObject({ googleSub: sub, customerId });
    expect((await browser.account(DETAILS)).html).toContain("refused.disconnect@gmail.com");
  });

  it("answers taken with its page, and refuses a return finished in another session of the same buyer", async () => {
    const h = site();
    const first = await buyerIn(h, "first.taken@example.com");
    const second = await buyerIn(h, "second.taken@example.com");
    const claims = { sub: newSub(), email: "taken.http@gmail.com" };
    expect((await pressGoogle(first.browser, "connect", claims)).status).toBe(303);
    const taken = await pressGoogle(second.browser, "connect", claims);
    expect(taken.status).toBe(409);
    const takenHtml = await taken.text();
    expect(takenHtml).toContain("That Google account is already connected");
    // Its one button goes back to the view Connect Google is on.
    expect(takenHtml).toContain(
      '<a class="btn btn--lg btn--block" href="/account/details">Back to your account</a>',
    );
    expect(await accountOf(h, second.customerId)).toBeUndefined();

    // A connect started, then the same buyer signs in again in this browser: a new session.
    const start = await second.browser.go("/auth/google/start?for=connect", {
      headers: { "sec-fetch-site": "same-origin" },
    });
    const address = googleAddressOf(start);
    await textedSignIn(h, second.browser, second.phone);
    expect(second.browser.jar.has(FLOW)).toBe(true);
    const back = await second.browser.go(
      `/auth/google/callback?${google.consent(address, { sub: newSub(), email: "late@gmail.com" })}`,
    );
    expect(back.status).toBe(400);
    expect(await back.text()).toContain("Google did not sign you in");
    expect(await accountOf(h, second.customerId)).toBeUndefined();
  });

  it("refuses another site's connect, and a connect with no session", async () => {
    const h = site();
    const { browser } = await buyerIn(h, "cross.site@example.com");
    const cross = await browser.go("/auth/google/start?for=connect", {
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(cross.headers.get("location")).toBe("/signin");
    expect(browser.jar.has(FLOW)).toBe(false);
    const nobody = new Browser(h);
    const start = await nobody.go("/auth/google/start?for=connect");
    expect(start.headers.get("location")).toBe("/signin");
    expect(nobody.jar.has(FLOW)).toBe(false);
  });

  it("starts nothing for a cross-site GET or a prefetch of the start, and a callback with another state leaves the cookie", async () => {
    const h = site();
    const browser = new Browser(h);
    for (const headers of [
      { "sec-fetch-site": "cross-site" },
      { "sec-purpose": "prefetch" },
      { purpose: "prefetch" },
    ] as Record<string, string>[]) {
      const response = await browser.go("/auth/google/start?for=signin", { headers });
      expect(response.headers.get("set-cookie"), JSON.stringify(headers)).toBe(null);
      expect(response.headers.get("location") ?? "/signin").toBe("/signin");
      expect(browser.jar.has(FLOW)).toBe(false);
    }
    const asked = google.tokenRequests.length;
    // A real start, then a return that is not its own: the cookie stays for its flow.
    const start = await browser.go("/auth/google/start?for=signin", {
      headers: { "sec-fetch-site": "none" },
    });
    expect(browser.jar.has(FLOW)).toBe(true);
    const sub = newSub();
    const query = google.consent(googleAddressOf(start), { sub });
    const another = new URLSearchParams(query);
    another.set("state", "not-this-browsers-state");
    const wrong = await browser.go(`/auth/google/callback?${another}`);
    expect(wrong.status).toBe(400);
    expect(wrong.headers.get("set-cookie")).toBe(null);
    expect(browser.jar.has(FLOW)).toBe(true);
    // A prefetch of the real return finishes nothing either.
    const prefetched = await browser.go(`/auth/google/callback?${query}`, {
      headers: { "sec-purpose": "prefetch" },
    });
    expect(prefetched.status).toBe(204);
    expect(browser.jar.has(FLOW)).toBe(true);
    expect(google.tokenRequests.length).toBe(asked);
    expect(await accountsOfSub(h, sub)).toEqual([]);
    // The flow the cookie belongs to still finishes, clears it and signs the browser in.
    const right = await browser.go(`/auth/google/callback?${query}`);
    expect(right.status).toBe(303);
    expect(right.headers.get("location")).toBe("/account");
    expect(browser.jar.has(FLOW)).toBe(false);
    expect(await accountsOfSub(h, sub)).toHaveLength(1);
  });

  it("answers a closing buyer's Google account with the failed page and no session", async () => {
    const h = site();
    const { customerId, browser } = await buyerIn(h, "closing.http@example.com");
    const claims = { sub: newSub(), email: "closing.http@gmail.com" };
    await pressGoogle(browser, "connect", claims);
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(customers).set({ closingAt: h.clock.now() }).where(eq(customers.id, customerId)),
    );
    const other = new Browser(h);
    const back = await pressGoogle(other, "signin", claims);
    expect(back.status).toBe(400);
    expect(await back.text()).toContain("Google did not sign you in");
    expect(other.jar.has(SESSION)).toBe(false);
  });
});
