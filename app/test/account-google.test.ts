// "Continue with Google" (docs/account.md, "Signing in with Google"): the flow against a stand-in
// Google that this file makes with node:crypto, the account's side of it, and the whole way through
// the real HTTP app with two browsers' cookie jars. No test here reaches the network: every request
// the flow makes goes to the stand-in's fetch, which refuses anything it was not written to answer.

import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  GOOGLE_CALLBACK_PATH,
  GOOGLE_METADATA,
  GoogleFlow,
  googleCookieName,
  googleDoor,
  googleRedirectUri,
  proofFrom,
} from "../src/account/google.js";
import type { GoogleProof, GoogleReturn } from "../src/account/google-types.js";
import { signUpText } from "../src/account/signups.js";
import { ManualClock } from "../src/core/clock.js";
import type { Database } from "../src/db/client.js";
import {
  customerCards,
  customerIdentities,
  customers,
  googleLinks,
  signups,
  waitlist,
  webSessions,
} from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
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
 * A live session row for a customer, as the texted link's tap makes one (no Google link) or as a
 * Google sign-in does (with one), and its id. The service's checks read the row itself.
 */
async function sessionRow(
  h: Harness,
  customerId: string,
  options: { googleLinkId?: string; ended?: boolean } = {},
): Promise<string> {
  const now = h.clock.now();
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(webSessions)
      .values({
        customerId,
        secretHash: randomBytes(32).toString("hex"),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
        lastUsedAt: now,
        createdAt: now,
        endedAt: options.ended ? now : null,
        googleLinkId: options.googleLinkId ?? null,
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

async function linkOf(h: Harness, customerId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(googleLinks).where(eq(googleLinks.customerId, customerId)),
  );
  return row;
}

async function linksOfSub(h: Harness, sub: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx.select().from(googleLinks).where(eq(googleLinks.sub, sub)),
  );
}

/** Asks from a fresh texted session of the customer's: the connect's return, as the route makes it. */
async function ask(h: Harness, customerId: string, proof: GoogleProof) {
  return h.ambaron.account.googleAsk(
    { customerId, sessionId: await sessionRow(h, customerId) },
    proof,
  );
}

/** Allows the customer's link from a fresh texted session, naming the link's own id. */
async function allow(h: Harness, customerId: string): Promise<boolean> {
  const link = await linkOf(h, customerId);
  return h.ambaron.account.googleAllow({
    customerId,
    sessionId: await sessionRow(h, customerId),
    linkId: link?.id ?? "00000000-0000-4000-8000-000000000000",
  });
}

/** A customer with an allowed link for this proof. Returns the link's id. */
async function allowedLink(h: Harness, customerId: string, proof: GoogleProof): Promise<string> {
  expect(await ask(h, customerId, proof)).toBe("asked");
  expect(await allow(h, customerId)).toBe(true);
  return String((await linkOf(h, customerId))?.id);
}

describe("a sign-up made with Google", () => {
  it("is an ordinary sign-up of the address alone, whose first text signs nobody in and writes no link", async () => {
    const h = siteWith();
    const proof = proofOf("maya.buyer@gmail.com");
    const signedUp = await h.ambaron.account.signUpWithGoogle(proof, undefined);
    if (!signedUp.ok) {
      throw new Error("the sign-up was refused");
    }
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(signups).where(eq(signups.email, "maya.buyer@gmail.com")),
    );
    expect(rows).toHaveLength(1);
    // Nothing of the Google account but the address is on the row.
    expect(JSON.stringify(rows)).not.toContain(proof.sub);
    const phone = newPhone();
    await h.text(phone, signUpText(signedUp.code));
    const customerId = (await h.scopeFor(phone)).customerId;
    expect(await cardOf(h, customerId)).toEqual({
      email: "maya.buyer@gmail.com",
      email_verified: false,
    });
    expect(await linkOf(h, customerId)).toBeUndefined();
    expect(await linksOfSub(h, proof.sub)).toEqual([]);
    // The texter and the person who signed in to Google are not proved to be one person.
    expect(await h.ambaron.account.googleSignIn(proof)).toEqual({ kind: "unknown" });
    expect(await h.ambaron.account.googleLinkOf(customerId)).toEqual({ state: "none" });
  });

  it("touches nobody's link when that Google account is allowed on someone already", async () => {
    const h = siteWith();
    const owner = await typedBuyer(h, "first@example.com");
    const proof = proofOf("shared@gmail.com");
    await allowedLink(h, owner, proof);
    const before = await linksOfSub(h, proof.sub);
    const signedUp = await h.ambaron.account.signUpWithGoogle(proof, undefined);
    if (!signedUp.ok) {
      throw new Error("the sign-up was refused");
    }
    const phone = newPhone();
    expect((await h.text(phone, signUpText(signedUp.code))).status).toBe("accepted");
    const second = (await h.scopeFor(phone)).customerId;
    expect(await linkOf(h, second)).toBeUndefined();
    expect(await linksOfSub(h, proof.sub)).toEqual(before);
  });

  it("does not collide with a typed sign-up of the same address, nor finds or touches it", async () => {
    const h = siteWith();
    const typed = await h.ambaron.account.signUp("same@gmail.com", undefined);
    const proof = proofOf("same@gmail.com");
    const viaGoogle = await h.ambaron.account.signUpWithGoogle(proof, undefined);
    const again = await h.ambaron.account.signUpWithGoogle(proof, undefined);
    expect([typed.ok, viaGoogle.ok, again.ok]).toEqual([true, true, true]);
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(signups).where(eq(signups.email, "same@gmail.com")),
    );
    expect(rows).toHaveLength(3);
    if (!typed.ok || !viaGoogle.ok) {
      throw new Error("refused");
    }
    for (const code of [typed.code, viaGoogle.code]) {
      const phone = newPhone();
      await h.text(phone, signUpText(code));
      expect(await linkOf(h, (await h.scopeFor(phone)).customerId)).toBeUndefined();
    }
  });

  it("goes to the waitlist past the cap like any sign-up, with nothing of Google's kept", async () => {
    const h = siteWith({ SIGNUP_CAP: "0" });
    const proof = proofOf("listed@gmail.com");
    const answer = await h.ambaron.account.signUpWithGoogle(proof, undefined);
    expect(answer).toMatchObject({ ok: false, reason: "full" });
    const listed = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(waitlist).where(eq(waitlist.email, "listed@gmail.com")),
    );
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(proof.sub);
    expect(
      await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(signups).where(eq(signups.email, "listed@gmail.com")),
      ),
    ).toEqual([]);
  });

  it("is held to the sign-up limits and the address check like a typed one", async () => {
    const h = siteWith();
    expect(
      await h.ambaron.account.signUpWithGoogle({ ...proofOf("x"), email: "no-at-sign" }, undefined),
    ).toEqual({ ok: false, reason: "email" });
    expect(
      await h.ambaron.account.signUpWithGoogle({ ...proofOf("a@gmail.com"), sub: "" }, undefined),
    ).toEqual({ ok: false, reason: "email" });
    const address = "203.0.113.77";
    for (let i = 0; i < 10; i += 1) {
      expect((await h.ambaron.account.signUpWithGoogle(proofOf("a@gmail.com"), address)).ok).toBe(
        true,
      );
    }
    expect(await h.ambaron.account.signUpWithGoogle(proofOf("a@gmail.com"), address)).toEqual({
      ok: false,
      reason: "limit",
    });
    // The typed form and Google count together.
    expect(await h.ambaron.account.signUp("b@example.com", address)).toEqual({
      ok: false,
      reason: "limit",
    });
  });
});

describe("signing in with Google", () => {
  it("signs a Google account in only once it is allowed, with a session marked with its link", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "maya@example.com");
    const proof = proofOf("maya.buyer@gmail.com");
    expect(await h.ambaron.account.googleSignIn(proof)).toEqual({ kind: "unknown" });
    await ask(h, buyer, proof);
    expect(await h.ambaron.account.googleSignIn(proof)).toEqual({ kind: "pending" });
    expect(await allow(h, buyer)).toBe(true);
    const answer = await h.ambaron.account.googleSignIn(proof);
    if (answer.kind !== "session") {
      throw new Error("no session");
    }
    expect(answer.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const session = await h.ambaron.account.session(answer.secret);
    expect(session).toMatchObject({ customerId: buyer, byTextedLink: false });
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(webSessions)
        .where(eq(webSessions.id, String(session?.id))),
    );
    expect(row?.googleLinkId).toBe((await linkOf(h, buyer))?.id);
    // Looked up by the account's id alone: the same address on another Google account is nobody.
    expect(
      await h.ambaron.account.googleSignIn({
        ...proofOf("maya.buyer@gmail.com"),
        authoritative: true,
      }),
    ).toEqual({ kind: "unknown" });
  });

  it("brings the link's address and authority up to date when Google's differ, and finds it by its id", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "pat@dealer.example");
    const proof = proofOf("pat.old@dealer.example", true);
    await allowedLink(h, buyer, proof);
    const moved = { ...proof, email: "pat@dealer.example", authoritative: false };
    expect((await h.ambaron.account.googleSignIn(moved)).kind).toBe("session");
    expect(await linkOf(h, buyer)).toMatchObject({
      sub: proof.sub,
      email: "pat@dealer.example",
      emailAuthoritative: false,
    });
    expect(await h.ambaron.account.googleLinkOf(buyer)).toMatchObject({
      state: "allowed",
      email: "pat@dealer.example",
      authoritative: false,
    });
    // The card is never written by it.
    expect(await cardOf(h, buyer)).toEqual({ email: "pat@dealer.example", email_verified: false });
  });

  it("finds nobody by an address, even one on a customer's card", async () => {
    const h = siteWith();
    await typedBuyer(h, "card.owner@gmail.com");
    expect(await h.ambaron.account.googleSignIn(proofOf("card.owner@gmail.com"))).toEqual({
      kind: "unknown",
    });
    expect(await h.ambaron.account.googleSignIn(proofOf("CARD.OWNER@gmail.com"))).toEqual({
      kind: "unknown",
    });
  });

  it("refuses a proof the flow would never make", async () => {
    const h = siteWith();
    expect(await h.ambaron.account.googleSignIn({ ...proofOf("a@gmail.com"), sub: "" })).toEqual({
      kind: "unknown",
    });
    expect(
      await h.ambaron.account.googleSignIn({ ...proofOf("a@gmail.com"), email: "no-at-sign" }),
    ).toEqual({ kind: "unknown" });
  });
});

describe("asking for a Google link from the account page", () => {
  it("writes a link only for a live session of the customer's that a texted link started", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "maya@example.com");
    const other = await typedBuyer(h, "other@example.com");
    const otherProof = proofOf("other.own@gmail.com");
    const otherLink = await allowedLink(h, other, otherProof);
    const proof = proofOf("maya@gmail.com");
    const tries = [
      // Another customer's session.
      await sessionRow(h, other),
      // An ended one.
      await sessionRow(h, buyer, { ended: true }),
      // One nobody has.
      "00000000-0000-4000-8000-000000000000",
      // Not a session id at all.
      "not-a-uuid",
    ];
    for (const sessionId of tries) {
      expect(
        await h.ambaron.account.googleAsk({ customerId: buyer, sessionId }, proof),
        sessionId,
      ).toBe("no_session");
    }
    // One a Google sign-in started (the other customer's, on its own link).
    const googleSession = await sessionRow(h, other, { googleLinkId: otherLink });
    expect(
      await h.ambaron.account.googleAsk({ customerId: other, sessionId: googleSession }, proof),
    ).toBe("no_session");
    // A session that has gone idle.
    const idle = await sessionRow(h, buyer);
    h.clock.advanceMinutes(15 * 24 * 60);
    expect(await h.ambaron.account.googleAsk({ customerId: buyer, sessionId: idle }, proof)).toBe(
      "no_session",
    );
    expect(await linkOf(h, buyer)).toBeUndefined();
    expect(await ask(h, buyer, proof)).toBe("asked");
    expect(await linkOf(h, buyer)).toMatchObject({ sub: proof.sub, allowedAt: null });
  });

  it("writes nothing when the customer has a link already, pending or allowed: a link is never replaced", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "maya.old@gmail.com");
    const old = proofOf("maya.old@gmail.com");
    expect(await ask(h, buyer, old)).toBe("asked");
    const pending = await linkOf(h, buyer);
    // Another account, and the same one again, while pending.
    expect(await ask(h, buyer, proofOf("maya.new@gmail.com"))).toBe("has_link");
    h.clock.advanceMinutes(5);
    expect(await ask(h, buyer, old)).toBe("has_link");
    expect(await linkOf(h, buyer)).toEqual(pending);
    // And while allowed.
    expect(await allow(h, buyer)).toBe(true);
    const allowed = await linkOf(h, buyer);
    expect(await ask(h, buyer, proofOf("maya.third@gmail.com"))).toBe("has_link");
    expect(await ask(h, buyer, old)).toBe("has_link");
    expect(await linkOf(h, buyer)).toEqual(allowed);
    expect((await h.ambaron.account.googleSignIn(old)).kind).toBe("session");
  });

  it("refuses a Google account allowed on another customer, and writes nothing", async () => {
    const h = siteWith();
    const first = await typedBuyer(h, "first@example.com");
    const second = await typedBuyer(h, "second@example.com");
    const proof = proofOf("taken@gmail.com");
    await allowedLink(h, first, proof);
    const before = await linkOf(h, first);
    expect(await ask(h, second, proof)).toBe("taken");
    expect(await linkOf(h, first)).toEqual(before);
    expect(await linkOf(h, second)).toBeUndefined();
  });

  it("moves a Google account pending on another customer to the session that asks", async () => {
    const h = siteWith();
    const first = await typedBuyer(h, "first@example.com");
    const second = await typedBuyer(h, "second@example.com");
    const proof = proofOf("moves@gmail.com");
    await ask(h, first, proof);
    const firstLink = String((await linkOf(h, first))?.id);
    expect(await ask(h, second, proof)).toBe("asked");
    expect(await linkOf(h, first)).toBeUndefined();
    expect(await linkOf(h, second)).toMatchObject({ sub: proof.sub, allowedAt: null });
    // The first can no longer allow what moved, by its old id or any.
    expect(
      await h.ambaron.account.googleAllow({
        customerId: first,
        sessionId: await sessionRow(h, first),
        linkId: firstLink,
      }),
    ).toBe(false);
  });
});

describe("allowing and removing a Google link", () => {
  it("allows only the pending link the form names, from a live texted session of the customer's", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "maya@example.com");
    const other = await typedBuyer(h, "other@example.com");
    await ask(h, buyer, proofOf("maya@gmail.com"));
    const link = String((await linkOf(h, buyer))?.id);
    const texted = await sessionRow(h, buyer);
    const allowWith = (input: { customerId?: string; sessionId?: string; linkId?: string }) =>
      h.ambaron.account.googleAllow({
        customerId: input.customerId ?? buyer,
        sessionId: input.sessionId ?? texted,
        linkId: input.linkId ?? link,
      });
    // A session a Google sign-in started, here on the pending link itself (nothing in code makes
    // one; the database would allow it), may not allow.
    expect(await allowWith({ sessionId: await sessionRow(h, buyer, { googleLinkId: link }) })).toBe(
      false,
    );
    // Another customer's session, an ended one, another link's id, and ids that are not ids.
    expect(await allowWith({ sessionId: await sessionRow(h, other) })).toBe(false);
    expect(await allowWith({ sessionId: await sessionRow(h, buyer, { ended: true }) })).toBe(false);
    expect(await allowWith({ linkId: "00000000-0000-4000-8000-000000000000" })).toBe(false);
    expect(await allowWith({ linkId: "not-a-uuid" })).toBe(false);
    expect(await allowWith({ customerId: other })).toBe(false);
    expect((await linkOf(h, buyer))?.allowedAt).toBeNull();
    expect(await allowWith({})).toBe(true);
    expect((await linkOf(h, buyer))?.allowedAt).toEqual(h.clock.now());
    // Allowed once.
    expect(await allowWith({})).toBe(false);
  });

  it("never writes the card: allowing, signing in and removing leave it as the sign-up wrote it", async () => {
    const h = siteWith();
    const same = await typedBuyer(h, "Maya.Buyer@GMAIL.com");
    const proof = proofOf("maya.buyer@gmail.com");
    const before = await cardOf(h, same);
    expect(before).toEqual({ email: "Maya.Buyer@gmail.com", email_verified: false });
    const link = await allowedLink(h, same, proof);
    expect(await cardOf(h, same)).toEqual(before);
    expect((await h.ambaron.account.googleSignIn(proof)).kind).toBe("session");
    expect(await cardOf(h, same)).toEqual(before);
    expect(await h.ambaron.account.googleRemove({ customerId: same, linkId: link })).toBe(true);
    expect(await cardOf(h, same)).toEqual(before);
    // A card with no address stays with none.
    const none = await buyerWithNoEmail(h);
    await allowedLink(h, none, proofOf("new@gmail.com"));
    expect(await cardOf(h, none)).toEqual({});
  });

  it("removes only the link the form names, and every session it started goes with it", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "maya@gmail.com");
    const other = await typedBuyer(h, "other@gmail.com");
    const proof = proofOf("MAYA@gmail.com");
    const link = await allowedLink(h, buyer, proof);
    const otherLink = await allowedLink(h, other, proofOf("other@gmail.com"));
    const signIn = async (p: GoogleProof) => {
      const answer = await h.ambaron.account.googleSignIn(p);
      return answer.kind === "session" ? answer.secret : "";
    };
    const first = await signIn(proof);
    const second = await signIn(proof);
    // A texted session of the same buyer, which is not the link's.
    const texted = await sessionRow(h, buyer);
    // Another link's id, another customer's, and not an id at all, change nothing.
    for (const input of [
      { customerId: buyer, linkId: otherLink },
      { customerId: other, linkId: link },
      { customerId: buyer, linkId: "not-a-uuid" },
    ]) {
      expect(await h.ambaron.account.googleRemove(input)).toBe(false);
    }
    expect(await h.ambaron.account.session(first)).toBeDefined();
    expect(await h.ambaron.account.googleRemove({ customerId: buyer, linkId: link })).toBe(true);
    expect(await linkOf(h, buyer)).toBeUndefined();
    expect(await h.ambaron.account.session(first)).toBeUndefined();
    expect(await h.ambaron.account.session(second)).toBeUndefined();
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(webSessions).where(eq(webSessions.customerId, buyer)),
    );
    expect(rows.map((row) => row.id)).toContain(texted);
    expect(rows.every((row) => row.googleLinkId === null)).toBe(true);
    expect(await h.ambaron.account.googleSignIn(proof)).toEqual({ kind: "unknown" });
    expect(await h.ambaron.account.googleRemove({ customerId: buyer, linkId: link })).toBe(false);
    // The other buyer's link is as it was.
    expect((await linkOf(h, other))?.id).toBe(otherLink);
  });

  it("shows the account page's row as off, none, pending or allowed, with the link's id", async () => {
    const off = harness(database, { script: replyOnce("Hi!") });
    const offBuyer = await buyerWithNoEmail(off);
    expect(await off.ambaron.account.googleLinkOf(offBuyer)).toEqual({ state: "off" });
    expect(off.ambaron.google.enabled).toBe(false);
    await expect(off.ambaron.google.start("signin")).rejects.toThrow();

    const h = siteWith();
    expect(h.ambaron.google.enabled).toBe(true);
    const buyer = await typedBuyer(h, "maya@example.com");
    expect(await h.ambaron.account.googleLinkOf(buyer)).toEqual({ state: "none" });
    await ask(h, buyer, proofOf("maya@gmail.com"));
    const id = String((await linkOf(h, buyer))?.id);
    expect(await h.ambaron.account.googleLinkOf(buyer)).toEqual({
      state: "pending",
      id,
      email: "maya@gmail.com",
    });
    await allow(h, buyer);
    expect(await h.ambaron.account.googleLinkOf(buyer)).toEqual({
      state: "allowed",
      id,
      email: "maya@gmail.com",
      authoritative: true,
    });
  });
});

describe("the door the routes reach", () => {
  it("is off with no flow: no button, and nothing it is asked does anything", async () => {
    const h = siteWith();
    const door = googleDoor(undefined, h.ambaron.account);
    expect(door.enabled).toBe(false);
    await expect(door.start("signin")).rejects.toThrow();
    expect(await door.finish({ cookie: "x", query: new URLSearchParams() })).toEqual(FAILED);
    await expect(door.signIn(proofOf("a@gmail.com"))).rejects.toThrow();
    const buyer = await typedBuyer(h, "maya@example.com");
    const session = { customerId: buyer, sessionId: await sessionRow(h, buyer) };
    await expect(door.ask(session, proofOf("a@gmail.com"))).rejects.toThrow();
    await expect(door.allow({ ...session, linkId: session.sessionId })).rejects.toThrow();
    await expect(door.remove({ customerId: buyer, linkId: session.sessionId })).rejects.toThrow();
    expect(await linkOf(h, buyer)).toBeUndefined();
  });
});

describe("the tables behind it", () => {
  it("gives the run role no right at all on google_links", async () => {
    const h = siteWith();
    for (const right of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      const result: unknown = await systemRun(h.ambaron.db, (tx) =>
        tx.execute(
          sql`select has_table_privilege('ambaron_app', 'public.google_links', ${right}) as held`,
        ),
      );
      const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
        held: boolean;
      }[];
      expect(rows[0]?.held, right).toBe(false);
    }
    const buyer = await typedBuyer(h, "maya@example.com");
    await ask(h, buyer, proofOf("maya@gmail.com"));
    const scope = customerScope(h.ambaron.db, buyer);
    expect(await refusal(scope.run((tx) => tx.select().from(googleLinks)))).toMatch(
      /permission denied/,
    );
    expect(
      await refusal(
        scope.run((tx) =>
          tx
            .update(googleLinks)
            .set({ allowedAt: new Date() })
            .where(eq(googleLinks.customerId, buyer)),
        ),
      ),
    ).toMatch(/permission denied/);
  });

  it("holds one Google account to one customer and one customer to one link", async () => {
    const h = siteWith();
    const first = await buyerWithNoEmail(h);
    const second = await buyerWithNoEmail(h);
    const row = (customerId: string, sub: string) => ({
      customerId,
      sub,
      email: "x@gmail.com",
      emailAuthoritative: true,
      askedAt: new Date(),
    });
    await systemRun(h.ambaron.db, (tx) => tx.insert(googleLinks).values(row(first, "sub-one")));
    expect(
      await refusal(
        systemRun(h.ambaron.db, (tx) => tx.insert(googleLinks).values(row(second, "sub-one"))),
      ),
    ).toMatch(/google_links_sub/);
    expect(
      await refusal(
        systemRun(h.ambaron.db, (tx) => tx.insert(googleLinks).values(row(first, "sub-two"))),
      ),
    ).toMatch(/google_links_customer/);
  });

  it("pairs a session's Google link with the session's own customer", async () => {
    const h = siteWith();
    const first = await buyerWithNoEmail(h);
    const second = await buyerWithNoEmail(h);
    const link = await allowedLink(h, first, proofOf("pair@gmail.com"));
    expect(await sessionRow(h, first, { googleLinkId: link })).toMatch(/^[0-9a-f-]{36}$/);
    expect(await refusal(sessionRow(h, second, { googleLinkId: link }))).toMatch(
      /web_sessions_google_link_id_same_customer/,
    );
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

  /** The account page as this browser sees it, with its form token. */
  async account(): Promise<{ status: number; html: string; token: string }> {
    const response = await this.go("/account");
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

let httpPhones = 0;
function usPhone(): string {
  httpPhones += 1;
  return `+1202555${String(7100 + httpPhones).padStart(4, "0")}`;
}

/** Signs a browser in the one way that can allow Google: a link texted to the buyer's phone. */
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

/** The one link a connect page or a start's redirect sends the browser to Google with. */
async function googleAddressOf(response: Response): Promise<string> {
  if (response.status === 303) {
    return String(response.headers.get("location"));
  }
  const html = await response.text();
  const href = /href="(https:\/\/accounts\.google\.com\/[^"]*)">Continue to Google</.exec(
    html,
  )?.[1];
  return String(href).replace(/&amp;/g, "&");
}

/** The pending or allowed link's id, as the account page's forms carry it. */
function linkIdIn(html: string): string {
  return String(/name="link" value="([0-9a-f-]{36})"/.exec(html)?.[1]);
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

  /** Connect from the account page, Google's consent, and the return, in one browser. */
  async function connect(browser: Browser, claims: Claims): Promise<Response> {
    const { token } = await browser.account();
    const page = await browser.post("/account/google/connect", { form: token });
    expect(page.status).toBe(200);
    expect(browser.jar.has(FLOW)).toBe(true);
    const query = google.consent(await googleAddressOf(page), claims);
    return browser.go(`/auth/google/callback?${query}`);
  }

  it("connects by the button, allows on the page, signs in with Google, and Disconnect ends that session", async () => {
    const h = site();
    const { phone, browser } = await buyerIn(h, "maya.whole@gmail.com");
    const sub = newSub();
    const claims = { sub, email: "maya.whole@gmail.com" };

    // Connect Google is a form, not a link, and there is no GET that starts a connect.
    const before = await browser.account();
    expect(before.html).toContain(
      '<form class="kt-account__actform" method="post" action="/account/google/connect">',
    );
    expect(before.html).not.toContain("/auth/google/start");
    expect((await browser.go("/auth/google/start?for=connect")).status).toBe(404);
    expect(before.html).toContain('<span class="tagc">Not verified</span>');

    // The connect page links to Google, and the return asks for the link.
    const back = await connect(browser, claims);
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe("/account#signin");
    expect(browser.jar.has(FLOW)).toBe(false);
    const pending = await browser.account();
    expect(pending.html).toContain(
      "Google sign-in as maya.whole@gmail.com is waiting for you to allow it.",
    );
    expect(pending.html).toContain('action="/account/google/allow"');
    // Asked for, not yet allowed: Google signs nobody in.
    const early = new Browser(h);
    const earlyStart = await early.go("/auth/google/start?for=signin");
    const earlyBack = await early.go(
      `/auth/google/callback?${google.consent(await googleAddressOf(earlyStart), claims)}`,
    );
    expect(await earlyBack.text()).toContain("One more step");
    expect(early.jar.has(SESSION)).toBe(false);

    // Allow, naming the link the page showed.
    const allowed = await browser.post("/account/google/allow", {
      form: pending.token,
      link: linkIdIn(pending.html),
    });
    expect(allowed.status).toBe(303);
    const after = await browser.account();
    expect(after.html).toContain("Google (maya.whole@gmail.com), or a link texted to your phone");
    expect(after.html).toContain('<span class="tagc tagc--good">Verified by Google</span>');

    // Sign out: the session and any Google flow of this browser end.
    const out = await browser.post("/signout", { form: after.token });
    expect(out.status).toBe(303);
    expect(out.headers.getSetCookie().some((line) => line.startsWith(`${FLOW}=;`))).toBe(true);
    expect((await browser.account()).status).toBe(303);

    // Another browser: "Continue with Google" on the sign-in page signs in.
    const other = new Browser(h);
    const start = await other.go("/auth/google/start?for=signin", {
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(start.status).toBe(303);
    const signedIn = await other.go(
      `/auth/google/callback?${google.consent(await googleAddressOf(start), claims)}`,
    );
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.get("location")).toBe("/account");
    const googlePage = await other.account();
    expect(googlePage.status).toBe(200);
    // A session Google started offers no Connect and no Allow.
    expect(googlePage.html).not.toContain('action="/account/google/allow"');
    expect(googlePage.html).not.toContain('action="/account/google/connect"');

    // Back by text in the first browser, Disconnect ends the Google-started session.
    await textedSignIn(h, browser, phone);
    const page = await browser.account();
    const disconnected = await browser.post("/account/google/remove", {
      form: page.token,
      link: linkIdIn(page.html),
    });
    expect(disconnected.status).toBe(303);
    expect((await other.account()).status).toBe(303);
    expect((await browser.account()).status).toBe(200);
    expect((await browser.account()).html).toContain('<span class="tagc">Not verified</span>');
  });

  it("refuses a return finished in another session of the same customer, and writes nothing", async () => {
    const h = site();
    const { phone, customerId, browser } = await buyerIn(h, "two.sessions@gmail.com");
    const { token } = await browser.account();
    const page = await browser.post("/account/google/connect", { form: token });
    const address = await googleAddressOf(page);
    // The same customer signs in again in this browser: a new session, the flow's cookie kept.
    await textedSignIn(h, browser, phone);
    expect(browser.jar.has(FLOW)).toBe(true);
    const back = await browser.go(
      `/auth/google/callback?${google.consent(address, { sub: newSub(), email: "two.sessions@gmail.com" })}`,
    );
    expect(back.status).toBe(400);
    expect(await back.text()).toContain("Google did not sign you in");
    expect(await linkOf(h, customerId)).toBeUndefined();
  });

  it("lets no session Google started allow, and allows nothing on a stale form", async () => {
    const h = site();
    const { customerId, browser } = await buyerIn(h, "stale@gmail.com");
    // A first Google account, asked for and then removed.
    expect((await connect(browser, { sub: newSub(), email: "stale.one@gmail.com" })).status).toBe(
      303,
    );
    const first = await browser.account();
    const firstLink = linkIdIn(first.html);
    await browser.post("/account/google/remove", { form: first.token, link: firstLink });
    // A second one asked for; the old page's Allow names the first.
    expect((await connect(browser, { sub: newSub(), email: "stale.two@gmail.com" })).status).toBe(
      303,
    );
    const stale = await browser.post("/account/google/allow", {
      form: first.token,
      link: firstLink,
    });
    expect(stale.status).toBe(303);
    expect(stale.headers.get("location")).toBe("/account#signin");
    expect(await linkOf(h, customerId)).toMatchObject({
      email: "stale.two@gmail.com",
      allowedAt: null,
    });
    // A session Google started may not allow: the route asks nothing of the account.
    const second = await browser.account();
    await browser.post("/account/google/allow", {
      form: second.token,
      link: linkIdIn(second.html),
    });
    const link = await linkOf(h, customerId);
    expect(link?.allowedAt).not.toBeNull();
    const googleBrowser = new Browser(h);
    const start = await googleBrowser.go("/auth/google/start?for=signin");
    await googleBrowser.go(
      `/auth/google/callback?${google.consent(await googleAddressOf(start), { sub: String(link?.sub), email: "stale.two@gmail.com" })}`,
    );
    const allow = vi.spyOn(h.ambaron.account, "googleAllow");
    const seen = await googleBrowser.account();
    expect(seen.status).toBe(200);
    await googleBrowser.post("/account/google/allow", {
      form: seen.token,
      link: String(link?.id),
    });
    expect(allow).not.toHaveBeenCalled();
    allow.mockRestore();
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
    const query = google.consent(await googleAddressOf(start), { sub: newSub() });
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
    // The flow the cookie belongs to still finishes, and clears it.
    const right = await browser.go(`/auth/google/callback?${query}`);
    expect(await right.text()).toContain("No account signs in with that Google account yet");
    expect(browser.jar.has(FLOW)).toBe(false);
  });

  it("makes a Google sign-up an ordinary one, whose first text leaves no link", async () => {
    const h = site();
    const browser = new Browser(h);
    const sub = newSub();
    const claims = { sub, email: "new.via.google@gmail.com" };
    const start = await browser.go("/auth/google/start?for=signup");
    const back = await browser.go(
      `/auth/google/callback?${google.consent(await googleAddressOf(start), claims)}`,
    );
    expect(back.status).toBe(200);
    const html = await back.text();
    expect(html).toContain("One step left.");
    const code = String(/My sign-up code is ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(html)?.[1]);
    expect(browser.jar.has(SESSION)).toBe(false);
    const phone = usPhone();
    await h.text(phone, signUpText(code));
    const customerId = (await h.scopeFor(phone)).customerId;
    expect(await linkOf(h, customerId)).toBeUndefined();
    expect(await linksOfSub(h, sub)).toEqual([]);
    expect(await cardOf(h, customerId)).toEqual({
      email: "new.via.google@gmail.com",
      email_verified: false,
    });
    // That Google account signs in to nothing.
    const again = new Browser(h);
    const signin = await again.go("/auth/google/start?for=signin");
    const result = await again.go(
      `/auth/google/callback?${google.consent(await googleAddressOf(signin), claims)}`,
    );
    expect(await result.text()).toContain("No account signs in with that Google account yet");
    expect(again.jar.has(SESSION)).toBe(false);
  });
});
