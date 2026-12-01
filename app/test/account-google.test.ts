// "Continue with Google" (docs/account.md, "Signing in with Google"): the flow against a stand-in
// Google that this file makes with node:crypto, and the account's side of it. No test here reaches
// the network: every request the flow makes goes to the stand-in's fetch, which refuses anything
// it was not written to answer.

import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GOOGLE_CALLBACK_PATH,
  GOOGLE_METADATA,
  GoogleFlow,
  googleCookieName,
  googleDoor,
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
   * are Google's usual ones for a Gmail account, with the test's on top.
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

/** Every line the flow logged is the one fixed line, with a reason and at most a class name. */
function expectFixedLines(lines: string[]): void {
  for (const line of lines) {
    expect(line).toMatch(
      /^google: a return from Google was not finished: (no_cookie|cookie|stale|provider_error|no_code|exchange|claims)( \(\w+\))?$/,
    );
  }
}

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

  it("takes the session's customer for connect and only for connect", async () => {
    const r = rig();
    const customerId = "5b0e5b8e-8a3c-4c39-9f7a-3d9f1c2b7e10";
    const started = await r.flow.start("connect", customerId);
    expect(JSON.parse(r.vault.open(started.cookie))).toMatchObject({
      intent: "connect",
      customerId,
    });
    await expect(r.flow.start("connect")).rejects.toThrow();
    await expect(r.flow.start("signin", customerId)).rejects.toThrow();
    await expect(r.flow.start("signup", customerId)).rejects.toThrow();
  });

  it("builds the redirect address from the setting, whatever host the return comes in on", async () => {
    // The return is read from the query alone: the request's own host, which behind the host's
    // proxy is not the public one, never reaches the exchange. A setting with a trailing slash
    // gives the same address.
    const r = rig(`${BASE}/`);
    const started = await r.flow.start("signin");
    expect(new URL(started.redirectTo).searchParams.get("redirect_uri")).toBe(REDIRECT);
    const query = r.google.consent(started.redirectTo);
    const result = await r.flow.finish({ cookie: started.cookie, query });
    expect(result.kind).toBe("proved");
    expect(r.google.tokenRequests).toHaveLength(1);
    expect(r.google.tokenRequests[0]?.get("redirect_uri")).toBe(REDIRECT);
  });

  it("names its cookie for the host prefix on https and plainly on http", () => {
    expect(googleCookieName("https://ambaron.ai")).toBe("__Host-ambaron_google");
    expect(googleCookieName("http://localhost:3000")).toBe("ambaron_google");
  });
});

describe("the return from Google", () => {
  it("proves the account: its id, its address and whether Google is authoritative, and drops the tokens", async () => {
    const r = rig();
    const started = await r.flow.start("connect", "5b0e5b8e-8a3c-4c39-9f7a-3d9f1c2b7e10");
    const query = r.google.consent(started.redirectTo, { email: "Maya.Buyer@GMAIL.com" });
    const result = await r.flow.finish({ cookie: started.cookie, query });
    expect(result).toEqual({
      kind: "proved",
      intent: "connect",
      customerId: "5b0e5b8e-8a3c-4c39-9f7a-3d9f1c2b7e10",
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

  it("fails with no cookie, a cookie sealed by another key, and a stale one", async () => {
    const r = rig();
    const started = await r.flow.start("signin");
    const query = r.google.consent(started.redirectTo);
    expect(await r.flow.finish({ cookie: undefined, query })).toEqual({ kind: "failed" });
    expect(await r.flow.finish({ cookie: "", query })).toEqual({ kind: "failed" });
    expect(await r.flow.finish({ cookie: "not sealed at all", query })).toEqual({
      kind: "failed",
    });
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
    expect(await r.flow.finish({ cookie: elsewhere.cookie, query: theirQuery })).toEqual({
      kind: "failed",
    });
    // Something else the vault sealed is not a cookie.
    expect(
      await r.flow.finish({ cookie: r.vault.seal("https://ambaron.test/sign-in-link/x"), query }),
    ).toEqual({ kind: "failed" });
    // Ten minutes and a moment later.
    r.clock.advanceMinutes(10);
    expect(await r.flow.finish({ cookie: started.cookie, query })).toEqual({ kind: "failed" });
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

  it("fails on a state that does not match, and never asks Google", async () => {
    const r = rig();
    const started = await r.flow.start("signin");
    const query = r.google.consent(started.redirectTo);
    query.set("state", "a-state-this-browser-never-started");
    expect(await r.flow.finish({ cookie: started.cookie, query })).toEqual({ kind: "failed" });
    query.delete("state");
    expect(await r.flow.finish({ cookie: started.cookie, query })).toEqual({ kind: "failed" });
    expect(r.google.tokenRequests).toEqual([]);
  });

  it("fails on Google's error or the visitor's refusal, and on a return with no code", async () => {
    const r = rig();
    const started = await r.flow.start("signin");
    const state = new URL(started.redirectTo).searchParams.get("state") ?? "";
    expect(
      await r.flow.finish({
        cookie: started.cookie,
        query: new URLSearchParams({ error: "access_denied", state }),
      }),
    ).toEqual({ kind: "failed" });
    expect(
      await r.flow.finish({ cookie: started.cookie, query: new URLSearchParams({ state }) }),
    ).toEqual({ kind: "failed" });
    expect(r.google.tokenRequests).toEqual([]);
    expect(r.lines.map((line) => line.split(": ").pop())).toEqual(["provider_error", "no_code"]);
  });

  it("fails on a nonce that does not match, a token signed by another key, a wrong aud or iss, and an expired token", async () => {
    const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const now = Math.floor(Date.now() / 1000);
    const cases: [string, Claims, { nonce?: string; signWith?: KeyObject }][] = [
      ["nonce", {}, { nonce: "a-nonce-this-browser-never-started" }],
      ["another key", {}, { signWith: stranger.privateKey }],
      ["aud", { aud: "someone-else.apps.googleusercontent.com" }, {}],
      ["aud and azp", { aud: "someone-else.apps.googleusercontent.com", azp: "x" }, {}],
      ["iss", { iss: "https://accounts.google.example" }, {}],
      ["iss without its scheme", { iss: "accounts.google.com" }, {}],
      ["expired", { iat: now - 7200, exp: now - 3600 }, {}],
    ];
    for (const [name, claims, options] of cases) {
      const r = rig();
      expect(await roundTrip(r, claims, options), name).toEqual({ kind: "failed" });
      // One request to the token endpoint, never repeated.
      expect(r.google.tokenRequests, name).toHaveLength(1);
      expectFixedLines(r.lines);
      expect(r.lines, name).toHaveLength(1);
      expect(r.lines[0], name).toMatch(/: exchange/);
    }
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
      expect(await roundTrip(r, claims), name).toEqual({ kind: "failed" });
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
      expect(await roundTrip(r)).toEqual({ kind: "failed" });
      expect(r.google.tokenRequests).toHaveLength(1);
      expectFixedLines(r.lines);
    }
    // A code used once is not good again: the second return of the same query is refused by
    // Google, and nothing of ours asks twice.
    const r = rig();
    const started = await r.flow.start("signin");
    const query = r.google.consent(started.redirectTo);
    expect((await r.flow.finish({ cookie: started.cookie, query })).kind).toBe("proved");
    expect(await r.flow.finish({ cookie: started.cookie, query })).toEqual({ kind: "failed" });
    expect(r.google.tokenRequests).toHaveLength(2);
  });

  it("logs nothing of a token, a code, the verifier, the state or the cookie", async () => {
    const r = rig();
    const started = await r.flow.start("signin");
    const contents = JSON.parse(r.vault.open(started.cookie)) as Record<string, string>;
    const query = r.google.consent(started.redirectTo, {}, { nonce: "wrong-nonce-on-purpose" });
    expect(await r.flow.finish({ cookie: started.cookie, query })).toEqual({ kind: "failed" });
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
/** A Google account's proof as the flow makes one, with an id no other test uses. */
function proofOf(
  email: string,
  authoritative = email.toLowerCase().endsWith("@gmail.com"),
): GoogleProof {
  googleIds += 1;
  return { sub: `10${String(googleIds).padStart(19, "0")}`, email, authoritative };
}

function siteWith(settings: Record<string, string> = {}): Harness {
  return harness(database, {
    script: replyOnce("Hi!"),
    signUpRequired: true,
    settings: { ...GOOGLE_SETTINGS, ...settings },
  });
}

/** A buyer made the ordinary way: a typed sign-up, then the first text with its code. */
async function typedBuyer(h: Harness, email: string): Promise<string> {
  const signedUp = await h.ambaron.account.signUp(email, undefined);
  if (!signedUp.ok) {
    throw new Error("the sign-up was refused");
  }
  const phone = newPhone();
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

describe("a sign-up made with Google", () => {
  it("is an ordinary sign-up that keeps Google's id beside the address, and its first text signs nobody in and leaves a pending link", async () => {
    const h = siteWith();
    const proof = proofOf("maya.buyer@gmail.com");
    const signedUp = await h.ambaron.account.signUpWithGoogle(proof, undefined);
    if (!signedUp.ok) {
      throw new Error("the sign-up was refused");
    }
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(signups).where(eq(signups.googleSub, proof.sub)),
    );
    expect(row).toMatchObject({
      email: "maya.buyer@gmail.com",
      googleSub: proof.sub,
      googleAuthoritative: true,
      usedAt: null,
    });
    // Signed up, and still on no account.
    expect(await h.ambaron.account.googleSignIn(proof)).toEqual({ kind: "unknown" });
    const phone = newPhone();
    await h.text(phone, signUpText(signedUp.code));
    const customerId = (await h.scopeFor(phone)).customerId;
    expect(await cardOf(h, customerId)).toEqual({
      email: "maya.buyer@gmail.com",
      email_verified: false,
    });
    expect(await linkOf(h, customerId)).toMatchObject({
      sub: proof.sub,
      email: "maya.buyer@gmail.com",
      emailAuthoritative: true,
      allowedAt: null,
    });
    // The texter and the person who signed in to Google are not proved to be one person.
    expect(await h.ambaron.account.googleSignIn(proof)).toEqual({ kind: "pending" });
    expect(await h.ambaron.account.googleLinkOf(customerId)).toEqual({
      state: "pending",
      email: "maya.buyer@gmail.com",
    });
  });

  it("leaves nothing and fails nothing when the Google account is on someone already", async () => {
    const h = siteWith();
    const owner = await typedBuyer(h, "first@example.com");
    const proof = proofOf("shared@gmail.com");
    expect(await h.ambaron.account.googleAsk(owner, proof)).toBe("asked");
    expect(await h.ambaron.account.googleAllow(owner)).toBe(true);
    const signedUp = await h.ambaron.account.signUpWithGoogle(proof, undefined);
    if (!signedUp.ok) {
      throw new Error("the sign-up was refused");
    }
    const phone = newPhone();
    expect((await h.text(phone, signUpText(signedUp.code))).status).toBe("accepted");
    const second = (await h.scopeFor(phone)).customerId;
    expect(await linkOf(h, second)).toBeUndefined();
    expect(await linksOfSub(h, proof.sub)).toEqual([
      expect.objectContaining({ customerId: owner, allowedAt: expect.any(Date) }),
    ]);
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
    expect(rows.filter((row) => row.googleSub === null)).toHaveLength(1);
    // The typed one is claimed by its own text, as it would have been, with no Google link.
    if (!typed.ok) {
      throw new Error("refused");
    }
    const phone = newPhone();
    await h.text(phone, signUpText(typed.code));
    expect(await linkOf(h, (await h.scopeFor(phone)).customerId)).toBeUndefined();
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
        tx.select().from(signups).where(eq(signups.googleSub, proof.sub)),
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
  it("signs a Google account in only once it is allowed, with the same session a texted link starts", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "maya@example.com");
    const proof = proofOf("maya.buyer@gmail.com");
    expect(await h.ambaron.account.googleSignIn(proof)).toEqual({ kind: "unknown" });
    await h.ambaron.account.googleAsk(buyer, proof);
    expect(await h.ambaron.account.googleSignIn(proof)).toEqual({ kind: "pending" });
    expect(await h.ambaron.account.googleAllow(buyer)).toBe(true);
    const answer = await h.ambaron.account.googleSignIn(proof);
    if (answer.kind !== "session") {
      throw new Error("no session");
    }
    expect(answer.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const session = await h.ambaron.account.session(answer.secret);
    expect(session?.customerId).toBe(buyer);
    // Looked up by the account's id alone: the same address on another Google account is nobody.
    expect(
      await h.ambaron.account.googleSignIn({
        ...proofOf("maya.buyer@gmail.com"),
        authoritative: true,
      }),
    ).toEqual({ kind: "unknown" });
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
  });
});

describe("asking for a Google link from the account page", () => {
  it("refuses a Google account allowed on another customer, and writes nothing", async () => {
    const h = siteWith();
    const first = await typedBuyer(h, "first@example.com");
    const second = await typedBuyer(h, "second@example.com");
    const proof = proofOf("taken@gmail.com");
    await h.ambaron.account.googleAsk(first, proof);
    await h.ambaron.account.googleAllow(first);
    const before = await linkOf(h, first);
    // The second buyer's own earlier link is left as it was by a refused ask.
    const own = proofOf("second.own@gmail.com");
    await h.ambaron.account.googleAsk(second, own);
    expect(await h.ambaron.account.googleAsk(second, proof)).toBe("taken");
    expect(await linkOf(h, first)).toEqual(before);
    expect(await linkOf(h, second)).toMatchObject({ sub: own.sub, allowedAt: null });
  });

  it("moves a Google account pending on another customer to the session that asks", async () => {
    const h = siteWith();
    const first = await typedBuyer(h, "first@example.com");
    const second = await typedBuyer(h, "second@example.com");
    const proof = proofOf("moves@gmail.com");
    await h.ambaron.account.googleAsk(first, proof);
    expect(await h.ambaron.account.googleAsk(second, proof)).toBe("asked");
    expect(await linkOf(h, first)).toBeUndefined();
    expect(await linkOf(h, second)).toMatchObject({ sub: proof.sub, allowedAt: null });
    // The first can no longer allow what moved.
    expect(await h.ambaron.account.googleAllow(first)).toBe(false);
  });

  it("replaces the buyer's own link for another account, allowed or pending, and unverifies what it verified", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "maya.old@gmail.com");
    const old = proofOf("maya.old@gmail.com");
    await h.ambaron.account.googleAsk(buyer, old);
    await h.ambaron.account.googleAllow(buyer);
    expect((await cardOf(h, buyer)).email_verified).toBe(true);
    const fresh = proofOf("maya.new@gmail.com");
    expect(await h.ambaron.account.googleAsk(buyer, fresh)).toBe("asked");
    expect(await linkOf(h, buyer)).toMatchObject({ sub: fresh.sub, allowedAt: null });
    expect(await h.ambaron.account.googleSignIn(old)).toEqual({ kind: "unknown" });
    expect(await cardOf(h, buyer)).toEqual({ email: "maya.old@gmail.com", email_verified: false });
    // And a pending one is replaced by the next.
    const third = proofOf("maya.third@gmail.com");
    await h.ambaron.account.googleAsk(buyer, third);
    expect(await linkOf(h, buyer)).toMatchObject({ sub: third.sub, allowedAt: null });
  });

  it("keeps the buyer's own allowed link for the same account allowed", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "maya@example.com");
    const proof = proofOf("maya@gmail.com");
    await h.ambaron.account.googleAsk(buyer, proof);
    await h.ambaron.account.googleAllow(buyer);
    const allowed = await linkOf(h, buyer);
    expect(await h.ambaron.account.googleAsk(buyer, proof)).toBe("asked");
    expect(await linkOf(h, buyer)).toEqual(allowed);
    expect((await h.ambaron.account.googleSignIn(proof)).kind).toBe("session");
  });

  it("asks a pending link again for the same account", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "maya@example.com");
    const proof = proofOf("maya@gmail.com");
    await h.ambaron.account.googleAsk(buyer, proof);
    h.clock.advanceMinutes(5);
    expect(await h.ambaron.account.googleAsk(buyer, proof)).toBe("asked");
    expect((await linkOf(h, buyer))?.askedAt).toEqual(h.clock.now());
  });
});

describe("allowing and removing a Google link", () => {
  it("verifies the card's address only when it is the link's and Google is authoritative", async () => {
    const h = siteWith();
    const same = await typedBuyer(h, "Maya.Buyer@GMAIL.com");
    await h.ambaron.account.googleAsk(same, proofOf("maya.buyer@gmail.com"));
    expect(await h.ambaron.account.googleAllow(same)).toBe(true);
    expect(await cardOf(h, same)).toEqual({ email: "Maya.Buyer@gmail.com", email_verified: true });

    const notAuthoritative = await typedBuyer(h, "pat@outlook.example");
    await h.ambaron.account.googleAsk(notAuthoritative, proofOf("pat@outlook.example", false));
    expect(await h.ambaron.account.googleAllow(notAuthoritative)).toBe(true);
    expect(await cardOf(h, notAuthoritative)).toEqual({
      email: "pat@outlook.example",
      email_verified: false,
    });

    const other = await typedBuyer(h, "card@example.com");
    await h.ambaron.account.googleAsk(other, proofOf("someone.else@gmail.com"));
    expect(await h.ambaron.account.googleAllow(other)).toBe(true);
    expect(await cardOf(h, other)).toEqual({ email: "card@example.com", email_verified: false });
  });

  it("gives a card with no address the link's, verified exactly when Google is authoritative", async () => {
    const h = siteWith();
    const gmail = await buyerWithNoEmail(h);
    await h.ambaron.account.googleAsk(gmail, proofOf("new@gmail.com"));
    await h.ambaron.account.googleAllow(gmail);
    expect(await cardOf(h, gmail)).toEqual({ email: "new@gmail.com", email_verified: true });
    const other = await buyerWithNoEmail(h);
    await h.ambaron.account.googleAsk(other, proofOf("new@outlook.example", false));
    await h.ambaron.account.googleAllow(other);
    expect(await cardOf(h, other)).toEqual({ email: "new@outlook.example", email_verified: false });
  });

  it("allows nothing when there is no pending link", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "maya@example.com");
    expect(await h.ambaron.account.googleAllow(buyer)).toBe(false);
    await h.ambaron.account.googleAsk(buyer, proofOf("maya@gmail.com"));
    expect(await h.ambaron.account.googleAllow(buyer)).toBe(true);
    expect(await h.ambaron.account.googleAllow(buyer)).toBe(false);
  });

  it("removes a link, pending or allowed, and unverifies the card's address when it was the link's", async () => {
    const h = siteWith();
    const buyer = await typedBuyer(h, "maya@gmail.com");
    const proof = proofOf("MAYA@gmail.com");
    expect(await h.ambaron.account.googleRemove(buyer)).toBe(false);
    await h.ambaron.account.googleAsk(buyer, proof);
    await h.ambaron.account.googleAllow(buyer);
    expect((await cardOf(h, buyer)).email_verified).toBe(true);
    expect(await h.ambaron.account.googleRemove(buyer)).toBe(true);
    expect(await linkOf(h, buyer)).toBeUndefined();
    expect(await cardOf(h, buyer)).toEqual({ email: "maya@gmail.com", email_verified: false });
    expect(await h.ambaron.account.googleSignIn(proof)).toEqual({ kind: "unknown" });

    const other = await typedBuyer(h, "card@example.com");
    await h.ambaron.account.googleAsk(other, proofOf("someone@gmail.com"));
    expect(await h.ambaron.account.googleRemove(other)).toBe(true);
    expect(await cardOf(h, other)).toEqual({ email: "card@example.com", email_verified: false });
  });

  it("shows the account page's row as off, none, pending or allowed", async () => {
    const off = harness(database, { script: replyOnce("Hi!") });
    const offBuyer = await buyerWithNoEmail(off);
    expect(await off.ambaron.account.googleLinkOf(offBuyer)).toEqual({ state: "off" });
    expect(off.ambaron.google.enabled).toBe(false);
    await expect(off.ambaron.google.start("signin")).rejects.toThrow();

    const h = siteWith();
    expect(h.ambaron.google.enabled).toBe(true);
    const buyer = await typedBuyer(h, "maya@example.com");
    expect(await h.ambaron.account.googleLinkOf(buyer)).toEqual({ state: "none" });
    await h.ambaron.account.googleAsk(buyer, proofOf("maya@gmail.com"));
    expect(await h.ambaron.account.googleLinkOf(buyer)).toEqual({
      state: "pending",
      email: "maya@gmail.com",
    });
    await h.ambaron.account.googleAllow(buyer);
    expect(await h.ambaron.account.googleLinkOf(buyer)).toEqual({
      state: "allowed",
      email: "maya@gmail.com",
    });
  });
});

describe("the door the routes reach", () => {
  it("runs the whole way from the button to a session through the flow and the account", async () => {
    const h = siteWith();
    const r = rig();
    const door = googleDoor(r.flow, h.ambaron.account);
    const buyer = await typedBuyer(h, "maya.buyer@gmail.com");
    // Connect from the account page, in a session.
    const connect = await door.start("connect", buyer);
    const proved = await door.finish({
      cookie: connect.cookie,
      query: r.google.consent(connect.redirectTo),
    });
    if (proved.kind !== "proved") {
      throw new Error("not proved");
    }
    expect(proved.customerId).toBe(buyer);
    expect(await door.ask(buyer, proved.proof)).toBe("asked");
    expect(await door.allow(buyer)).toBe(true);
    // Then "Continue with Google" on the sign-in page.
    const signin = await door.start("signin");
    const back = await door.finish({
      cookie: signin.cookie,
      query: r.google.consent(signin.redirectTo),
    });
    if (back.kind !== "proved") {
      throw new Error("not proved");
    }
    const answer = await door.signIn(back.proof);
    expect(answer.kind).toBe("session");
    expect(await cardOf(h, buyer)).toEqual({ email: "maya.buyer@gmail.com", email_verified: true });
    expect(await door.remove(buyer)).toBe(true);
  });

  it("is off with no flow: no button, and nothing it is asked does anything", async () => {
    const h = siteWith();
    const door = googleDoor(undefined, h.ambaron.account);
    expect(door.enabled).toBe(false);
    await expect(door.start("signin")).rejects.toThrow();
    expect(await door.finish({ cookie: "x", query: new URLSearchParams() })).toEqual({
      kind: "failed",
    });
    await expect(door.signIn(proofOf("a@gmail.com"))).rejects.toThrow();
    const buyer = await typedBuyer(h, "maya@example.com");
    await expect(door.ask(buyer, proofOf("a@gmail.com"))).rejects.toThrow();
    await expect(door.allow(buyer)).rejects.toThrow();
    await expect(door.remove(buyer)).rejects.toThrow();
  });
});

describe("the table behind it", () => {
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
    await h.ambaron.account.googleAsk(buyer, proofOf("maya@gmail.com"));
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

  it("holds one Google account to one customer and one customer to one Google account", async () => {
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
    ).toMatch(/google_links_pkey|duplicate key/);
  });
});
