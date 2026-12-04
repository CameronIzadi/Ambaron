// "Continue with Google": Google's authorisation code flow for a server-side web app, and the door
// the routes reach it and the account's side through (docs/account.md, "Signing in with Google").
//
// What Google proves is kept to three things: its id for the account (`sub`, the key), the address
// it calls verified, and whether it is authoritative for that address. The flow asks Google for an
// ID token and reads its claims; nothing else of the Google account is asked for, read or kept,
// and the tokens are dropped as soon as the claims are read. What a proved Google account opens is
// decided by the account service (src/account/service.ts), by Google's id for it alone: its own
// "One step left" until a phone is tied to it, by that phone's YES (src/account/google-connect.ts)
// or by Connect Google from a buyer's own session, and that buyer's account page after; an address
// is never matched against anyone's to find an account.
//
// No request to Google is ever repeated by this code: an exchange that fails is `failed`, and the
// visitor presses the button again. Every request the library makes goes through the fetch the
// app hands it, so a test stands in for Google completely.
//
// What has met Google: nothing. No request to Google has been made by this code; it has run only
// against the stand-in Google in test/account-google.test.ts. The first real sign-in shows whether
// Google's ID token carries `iss` exactly as `https://accounts.google.com` (the library compares it
// exactly) and whether the redirect address matches (docs/deploy.md, "Google sign-in").

import * as oidc from "openid-client";
import { z } from "zod";
import { isOriginOnly } from "../config.js";
import type { Clock } from "../core/clock.js";
import type { Vault } from "../secrets/vault.js";
import type {
  GoogleConnectSession,
  GoogleDoor,
  GoogleIntent,
  GoogleProof,
  GoogleReturn,
  GoogleStart,
} from "./google-types.js";
import type { Account } from "./service.js";
import { cleanSignUpEmail, isGoogleSub } from "./signups.js";

/**
 * Google's metadata for its OpenID provider, written here so that the process starts with no
 * network: no discovery call is made. Each value was checked against Google's discovery document
 * as published (https://accounts.google.com/.well-known/openid-configuration), read by hand in a
 * web fetch on 2026-12-01: issuer, authorization_endpoint, token_endpoint, jwks_uri and
 * id_token_signing_alg_values_supported ["RS256"] are as written. The document also says
 * authorization_response_iss_parameter_supported is true; it is left out here on purpose, so the
 * library does not demand `iss` on the return (with one provider there is no mix-up to defend
 * against). When the return does carry `iss`, GoogleFlow.finish holds it to the issuer exactly,
 * an empty one included, before the library is asked.
 */
export const GOOGLE_METADATA: oidc.ServerMetadata = {
  issuer: "https://accounts.google.com",
  authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  token_endpoint: "https://oauth2.googleapis.com/token",
  jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
  id_token_signing_alg_values_supported: ["RS256"],
};

/** Where Google sends the browser back. The address Google is told is the site's origin and this. */
export const GOOGLE_CALLBACK_PATH = "/auth/google/callback";

/** How long the cookie that binds a return to the browser that started it is good for. */
export const GOOGLE_COOKIE_LIFE_MS = 10 * 60_000;

/**
 * The cookie's name: `__Host-ambaron_google` when the site is https, which the browser holds to
 * Secure, Path=/ and no domain, and `ambaron_google` on plain http, as the session's cookie is
 * named. HttpOnly, SameSite=Lax, Path=/, ten minutes: the routes set it, and clear it with the
 * same attributes.
 */
export function googleCookieName(baseUrl: string): string {
  return /^https:\/\//i.test(baseUrl) ? "__Host-ambaron_google" : "ambaron_google";
}

/**
 * The redirect address Google is told and must match: the ORIGIN of the setting and the callback's
 * path, built here once and used for the authorisation request and the exchange alike, never from a
 * request. Google sign-in does not turn on unless the setting is an origin alone (isOriginOnly).
 */
export function googleRedirectUri(baseUrl: string): string {
  return `${new URL(baseUrl).origin}${GOOGLE_CALLBACK_PATH}`;
}

/** Ties a sealed value to this cookie, so nothing else the vault sealed can stand in for it. */
const PURPOSE = "ambaron google sign-in";

/** The most of the cookie's value that is opened at all. A real one is a few hundred characters. */
const COOKIE_MAX = 2000;

const CookieContents = z.strictObject({
  p: z.literal(PURPOSE),
  state: z.string().min(1).max(200),
  nonce: z.string().min(1).max(200),
  verifier: z.string().min(43).max(128),
  intent: z.enum(["signin", "signup", "connect"]),
  customerId: z.uuid().nullable(),
  /** The session row that started a connect: only that session may finish it. */
  sessionId: z.uuid().nullable(),
  until: z.number().int(),
});

/** Why a return failed, from a closed list, for the one fixed log line. Never shown to the visitor. */
type FailedWhy =
  | "no_cookie"
  | "cookie"
  | "stale"
  | "state"
  | "provider_error"
  | "no_code"
  | "iss"
  | "exchange"
  | "audience"
  | "claims";

export interface GoogleFlowDeps {
  clientId: string;
  clientSecret: string;
  /** PUBLIC_BASE_URL. The redirect address is built from its origin, never from the request. */
  baseUrl: string;
  vault: Vault;
  clock: Clock;
  /**
   * What every request to Google goes through. Tests pass their own, so nothing reaches the
   * network; unset in production, where the library uses the global fetch.
   */
  fetch?: typeof fetch | undefined;
  /** Where the one fixed line about a failed return goes. */
  log?: ((line: string) => void) | undefined;
}

/** The flow alone: the start address and the cookie, and the return read into a proof. */
export class GoogleFlow {
  private readonly config: oidc.Configuration;
  private readonly redirectUri: string;
  private readonly log: (line: string) => void;

  constructor(private readonly deps: GoogleFlowDeps) {
    // The settings loader refuses this first (GOOGLE_BASE_URL_NOT_ORIGIN); said again here, so no
    // other way of making the flow can send Google two spellings of one address.
    if (!isOriginOnly(deps.baseUrl)) {
      throw new Error("Google sign-in needs a base address that is an origin alone");
    }
    this.config = new oidc.Configuration(GOOGLE_METADATA, deps.clientId, deps.clientSecret);
    // The ID token's signature is checked against Google's published keys, though it comes
    // straight from Google over TLS: defence in depth, one line, and the keys are cached.
    oidc.enableNonRepudiationChecks(this.config);
    if (deps.fetch) {
      const given = deps.fetch;
      this.config[oidc.customFetch] = (url, options) => given(url, options as RequestInit);
    }
    this.redirectUri = googleRedirectUri(deps.baseUrl);
    this.log = deps.log ?? ((line) => console.warn(line));
  }

  /**
   * The address to send the browser to, and the sealed cookie that binds the return to it:
   * state, nonce, the PKCE verifier, the intent, for "connect" the session that started it, and a
   * time ten minutes ahead. Scope `openid email` and nothing else: no prompt, no login hint, no
   * hosted domain, and access_type left at its default, so no offline access is asked for.
   */
  async start(intent: GoogleIntent, connect?: GoogleConnectSession): Promise<GoogleStart> {
    if ((intent === "connect") !== (connect !== undefined)) {
      throw new Error("connect needs the session that starts it, and only connect takes one");
    }
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    const redirectTo = oidc.buildAuthorizationUrl(this.config, {
      redirect_uri: this.redirectUri,
      scope: "openid email",
      response_type: "code",
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const contents: z.infer<typeof CookieContents> = {
      p: PURPOSE,
      state,
      nonce,
      verifier,
      intent,
      customerId: connect?.customerId ?? null,
      sessionId: connect?.sessionId ?? null,
      until: this.deps.clock.now().getTime() + GOOGLE_COOKIE_LIFE_MS,
    };
    return {
      redirectTo: redirectTo.href,
      cookie: this.deps.vault.seal(JSON.stringify(contents)),
    };
  }

  /**
   * The return from Google: the cookie as the browser sent it and the query Google sent the
   * browser back with. The cookie is opened first; then the query's state must be the cookie's,
   * or the return belongs to another flow and the cookie is kept for it. Every way it can fail
   * is the one answer `failed`, logged in one fixed line that names a reason from a closed list
   * and, for the library's refusal, the error's class: never its words, a token, a code, the
   * verifier or the cookie's contents.
   */
  async finish(input: {
    cookie: string | undefined;
    query: URLSearchParams;
  }): Promise<GoogleReturn> {
    const cookie = this.openCookie(input.cookie);
    if (typeof cookie === "string") {
      return this.failed(cookie, "clear");
    }
    const { query } = input;
    const states = query.getAll("state");
    if (states.length !== 1 || states[0] !== cookie.state) {
      // Not this cookie's flow (or no state at all): this browser may have started another flow
      // since, and that one can still finish.
      return this.failed("state", "keep");
    }
    if (query.has("error")) {
      // The visitor's refusal (access_denied) or Google's own error.
      return this.failed("provider_error", "clear");
    }
    if (!query.get("code")) {
      return this.failed("no_code", "clear");
    }
    if (query.has("iss")) {
      // The library treats an empty iss as absent; here one that is there must be the issuer.
      const issuers = query.getAll("iss");
      if (issuers.length !== 1 || issuers[0] !== GOOGLE_METADATA.issuer) {
        return this.failed("iss", "clear");
      }
    }
    // The address the exchange is made from is the public one, with the query as received:
    // behind the host's proxy the request's own address is not the public one, and the
    // library sends this address, without its query, as the redirect address, which must match
    // what Google was told exactly.
    const currentUrl = new URL(this.redirectUri);
    for (const [name, value] of query) {
      currentUrl.searchParams.append(name, value);
    }
    let claims: oidc.IDToken | undefined;
    try {
      const tokens = await oidc.authorizationCodeGrant(this.config, currentUrl, {
        expectedState: cookie.state,
        expectedNonce: cookie.nonce,
        pkceCodeVerifier: cookie.verifier,
        idTokenExpected: true,
      });
      // The claims alone are read; the tokens go no further than this line.
      claims = tokens.claims();
    } catch (error) {
      return this.failed("exchange", "clear", error);
    }
    if (!audienceIsOurs(claims, this.deps.clientId)) {
      return this.failed("audience", "clear");
    }
    const proof = proofFrom(claims);
    if (!proof) {
      return this.failed("claims", "clear");
    }
    const connect =
      cookie.intent === "connect" && cookie.customerId !== null && cookie.sessionId !== null
        ? { customerId: cookie.customerId, sessionId: cookie.sessionId }
        : undefined;
    return { kind: "proved", intent: cookie.intent, connect, proof };
  }

  /** The cookie's contents, or why it cannot be used. */
  private openCookie(
    sealed: string | undefined,
  ): z.infer<typeof CookieContents> | "no_cookie" | "cookie" | "stale" {
    if (sealed === undefined || sealed.length === 0) {
      return "no_cookie";
    }
    if (sealed.length > COOKIE_MAX) {
      return "cookie";
    }
    let contents: z.infer<typeof CookieContents>;
    try {
      const parsed = CookieContents.safeParse(JSON.parse(this.deps.vault.open(sealed)));
      if (!parsed.success) {
        return "cookie";
      }
      contents = parsed.data;
    } catch {
      return "cookie";
    }
    const connect = contents.intent === "connect";
    if (connect !== (contents.customerId !== null) || connect !== (contents.sessionId !== null)) {
      return "cookie";
    }
    if (contents.until <= this.deps.clock.now().getTime()) {
      return "stale";
    }
    return contents;
  }

  private failed(why: FailedWhy, cookie: "clear" | "keep", error?: unknown): GoogleReturn {
    const kind = error instanceof Error ? error.constructor.name : undefined;
    const named = kind !== undefined && /^\w{1,60}$/.test(kind) ? ` (${kind})` : "";
    this.log(`google: a return from Google was not finished: ${why}${named}`);
    return { kind: "failed", cookie };
  }
}

/**
 * The ID token is for this client alone. The library checks that `aud` holds the client id, and
 * `azp` only when `aud` names more than one; here, after it, `aud` must be exactly the client id
 * (a string, or a list of that one entry), and `azp`, when present, must be the client id too
 * (openid.net/specs/openid-connect-core-1_0.html, "ID Token Validation").
 */
export function audienceIsOurs(claims: oidc.IDToken | undefined, clientId: string): boolean {
  if (!claims) {
    return false;
  }
  const aud: unknown = claims.aud;
  const audOk = aud === clientId || (Array.isArray(aud) && aud.length === 1 && aud[0] === clientId);
  const azp: unknown = claims.azp;
  return audOk && (azp === undefined || azp === clientId);
}

/**
 * What an ID token's claims prove, or undefined. `sub` a non-empty string of at most 255
 * characters; `email_verified` exactly `true`; the address held to a typed sign-up's check and
 * cleaning; Google authoritative for it when it ends in @gmail.com, without regard to case, or
 * the `hd` claim is a non-empty string (developers.google.com/identity/gsi/web/guides/verify-google-id-token).
 */
export function proofFrom(claims: oidc.IDToken | undefined): GoogleProof | undefined {
  if (!claims || !isGoogleSub(claims.sub) || claims.email_verified !== true) {
    return undefined;
  }
  const email = cleanSignUpEmail(claims.email);
  if (!email) {
    return undefined;
  }
  const hd = claims.hd;
  const authoritative =
    email.toLowerCase().endsWith("@gmail.com") || (typeof hd === "string" && hd.length > 0);
  return { sub: claims.sub, email, authoritative };
}

/**
 * The door the routes reach Google sign-in through (src/account/google-types.ts): the flow, when
 * both settings are given, and the account's side. With no flow it is off: `enabled` is false,
 * the routes answer 404 and draw no button, and anything asked of it is refused.
 */
export function googleDoor(flow: GoogleFlow | undefined, account: Account): GoogleDoor {
  const on = (): GoogleFlow => {
    if (!flow) {
      throw new Error("Google sign-in is off");
    }
    return flow;
  };
  return {
    enabled: flow !== undefined,
    start: async (intent, connect) => on().start(intent, connect),
    finish: async (input) => (flow ? flow.finish(input) : { kind: "failed", cookie: "clear" }),
    signIn: async (proof) => {
      on();
      return account.googleSignIn(proof);
    },
    connect: async (session, proof) => {
      on();
      return account.googleConnect(session, proof);
    },
    disconnect: async (input) => {
      on();
      return account.googleDisconnect(input);
    },
  };
}
