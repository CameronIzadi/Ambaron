// "Continue with Google": Google's authorisation code flow for a server-side web app, and the door
// the routes reach it and the account's side through (docs/account.md, "Signing in with Google").
//
// What Google proves is kept to three things: its id for the account (`sub`, the key), the address
// it calls verified, and whether it is authoritative for that address. Nothing else of the Google
// account is asked for, read or stored, and the tokens are dropped as soon as the ID token's
// claims are read. Which Ambaron account a Google account may sign in to is decided by the account
// service (src/account/service.ts), only from a link the buyer allowed in a session a texted link
// started; an address is never matched against anyone's to find an account.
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
import type { Clock } from "../core/clock.js";
import type { Vault } from "../secrets/vault.js";
import type {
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
 * against). When Google does send `iss` there, the library still compares it with the issuer.
 */
export const GOOGLE_METADATA: oidc.ServerMetadata = {
  issuer: "https://accounts.google.com",
  authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  token_endpoint: "https://oauth2.googleapis.com/token",
  jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
  id_token_signing_alg_values_supported: ["RS256"],
};

/** Where Google sends the browser back. The address Google is told is PUBLIC_BASE_URL and this. */
export const GOOGLE_CALLBACK_PATH = "/auth/google/callback";

/** How long the cookie that binds a return to the browser that started it is good for. */
export const GOOGLE_COOKIE_LIFE_MS = 10 * 60_000;

/**
 * The cookie's name: `__Host-ambaron_google` when the site is https, which the browser holds to
 * Secure, Path=/ and no domain, and `ambaron_google` on plain http, as the session's cookie is
 * named. HttpOnly, SameSite=Lax, Path=/, ten minutes, and cleared on return: the routes set it.
 */
export function googleCookieName(baseUrl: string): string {
  return /^https:\/\//i.test(baseUrl) ? "__Host-ambaron_google" : "ambaron_google";
}

/** The redirect address Google is told and must match: built from the setting, never a request. */
export function googleRedirectUri(baseUrl: string): string {
  return `${baseUrl.replace(/\/$/, "")}${GOOGLE_CALLBACK_PATH}`;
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
  until: z.number().int(),
});

/** Why a return failed, from a closed list, for the one fixed log line. Never shown to the visitor. */
type FailedWhy =
  | "no_cookie"
  | "cookie"
  | "stale"
  | "provider_error"
  | "no_code"
  | "exchange"
  | "claims";

export interface GoogleFlowDeps {
  clientId: string;
  clientSecret: string;
  /** PUBLIC_BASE_URL. The redirect address is built from it, never from the request. */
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
   * state, nonce, the PKCE verifier, the intent, the customer for "connect", and a time ten
   * minutes ahead. Scope `openid email` and nothing else: no prompt, no login hint, no hosted
   * domain, and access_type left at its default, so no refresh token is issued.
   */
  async start(intent: GoogleIntent, customerId?: string): Promise<GoogleStart> {
    if ((intent === "connect") !== (customerId !== undefined)) {
      throw new Error("connect needs the session's customer, and only connect takes one");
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
      customerId: customerId ?? null,
      until: this.deps.clock.now().getTime() + GOOGLE_COOKIE_LIFE_MS,
    };
    return {
      redirectTo: redirectTo.href,
      cookie: this.deps.vault.seal(JSON.stringify(contents)),
    };
  }

  /**
   * The return from Google: the cookie as the browser sent it and the query Google sent the
   * browser back with. Every way it can fail is the one answer `failed`, logged in one fixed line
   * that names a reason from a closed list and, for the library's refusal, the error's class:
   * never its words, a token, a code, the verifier or the cookie's contents.
   */
  async finish(input: {
    cookie: string | undefined;
    query: URLSearchParams;
  }): Promise<GoogleReturn> {
    const cookie = this.openCookie(input.cookie);
    if (typeof cookie === "string") {
      return this.failed(cookie);
    }
    if (input.query.has("error")) {
      // The visitor's refusal (access_denied) or Google's own error.
      return this.failed("provider_error");
    }
    if (!input.query.get("code")) {
      return this.failed("no_code");
    }
    // The address the exchange is made from is the public one, with the query as received:
    // behind the host's proxy the request's own address is not the public one, and the
    // library sends this address, without its query, as the redirect address, which must match
    // what Google was told exactly.
    const currentUrl = new URL(this.redirectUri);
    for (const [name, value] of input.query) {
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
      return this.failed("exchange", error);
    }
    const proof = proofFrom(claims);
    if (!proof) {
      return this.failed("claims");
    }
    return {
      kind: "proved",
      intent: cookie.intent,
      customerId: cookie.customerId ?? undefined,
      proof,
    };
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
    if ((contents.intent === "connect") !== (contents.customerId !== null)) {
      return "cookie";
    }
    if (contents.until <= this.deps.clock.now().getTime()) {
      return "stale";
    }
    return contents;
  }

  private failed(why: FailedWhy, error?: unknown): GoogleReturn {
    const kind = error instanceof Error ? error.constructor.name : undefined;
    const named = kind !== undefined && /^\w{1,60}$/.test(kind) ? ` (${kind})` : "";
    this.log(`google: a return from Google was not finished: ${why}${named}`);
    return { kind: "failed" };
  }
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
    start: async (intent, customerId) => on().start(intent, customerId),
    finish: async (input) => (flow ? flow.finish(input) : { kind: "failed" }),
    signIn: async (proof) => {
      on();
      return account.googleSignIn(proof);
    },
    ask: async (customerId, proof) => {
      on();
      return account.googleAsk(customerId, proof);
    },
    allow: async (customerId) => {
      on();
      return account.googleAllow(customerId);
    },
    remove: async (customerId) => {
      on();
      return account.googleRemove(customerId);
    },
  };
}
