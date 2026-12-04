// The website as the running server sends it, for pictures: the real app (the composition
// src/server.ts makes, through createAmbaron) on 127.0.0.1, with an in-memory PGlite database,
// every provider a stand-in and "Continue with Google" on against a stand-in Google. It prepares
// the states a browser cannot reach by itself (a texted sign-in link, a signed-in buyer's
// cookie, a buyer in each state the account's three views draw), writes them as JSON, prints one
// ready line and serves until it is killed.
// prototypes/tools/site_walk.py reads the JSON and takes the pictures.
//
//   npx --no -- tsx scripts/site-walk.ts [--port 4321] [--out <file>]
//
// Nothing leaves this machine from this process. Every provider is the app's own stand-in, the
// settings are built here by hand (no .env is read), the global fetch is replaced by one that
// refuses any host but this machine, the script refuses to start when Node is told to send its
// requests through a proxy from the environment, and the walk's file is written only to a local
// path. A browser is its own process: the card page (GET /account/card) names Stripe's script, so
// a browser that opens it asks Stripe for that file unless it is stopped there, as
// prototypes/tools/site_walk.py stops every request to another host. Google is stood in for in
// this process: its key set and token endpoint
// through the flow's own fetch hook (as test/account-google.test.ts does), and its authorisation
// page by a small endpoint this script serves, `/__walk/google/authorize`, which agrees at once
// and sends the browser straight back to the app's callback. The one change made to the app's
// answers is that one: the start route's redirect to Google's address is pointed at that
// endpoint, with the same query.
//
// Every buyer is made the honest way, over HTTP: the sign-up form, then the first text through
// the development server's stand-in texting route (POST /dev/text) with the code the form's
// answer showed, then the sign-in form, and the link read from what the stand-in texting adapter
// was asked to send. The account's states are reached the same way where a browser can reach them
// (Plus through the page's own "Get Plus" form and the return from checkout, with the stand-in
// payment provider told what the subscription is; Google through the Account view's own link).
// A search is the one thing written straight into the database, as the owner: it is made by the
// model in a text conversation, and the walk asks no model. A texted link lives ten minutes, so `GET /__walk/fresh` answers the walk
// again with a link made in the last five minutes (and writes the file again): the picture-taker
// asks it when the file names it.

import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  randomInt,
  sign,
} from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { and, eq } from "drizzle-orm";
import { GOOGLE_CALLBACK_PATH, GOOGLE_METADATA, googleRedirectUri } from "../src/account/google.js";
import { normaliseUsPhone } from "../src/account/phone.js";
import { SIGNIN_LINK_PATH } from "../src/account/service.js";
import { SIGNUP_CODE_SHAPE, signUpText } from "../src/account/signups.js";
import { createAmbaron } from "../src/app.js";
import { FakePayments, type StandInPresent } from "../src/billing/payments.js";
import { loadConfig } from "../src/config.js";
import { customerIdentities, searches } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";

const HOST = "127.0.0.1";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const AUTHORIZE_PATH = "/__walk/google/authorize";
const FRESH_PATH = "/__walk/fresh";
/** Made up, in the shape the settings loader takes. Google never sees it. */
const CLIENT_ID = "123456789012-sitewalkstandin.apps.googleusercontent.com";
const CLIENT_SECRET = "GOCSPX-site-walk-stand-in-secret";
/** A texted link lives ten minutes; one younger than this is handed out again. */
const LINK_REUSE_MS = 5 * 60_000;
/** The form's own limits on links for one buyer (LINKS_PER_HOUR, LINKS_PER_DAY in the service). */
const LINKS_PER_HOUR = 3;
const LINKS_PER_DAY = 10;
/** Made up, in the shape of Stripe's test key, so the plan card offers "Change card". Stripe never sees it. */
const PUBLISHABLE_KEY = "pk_test_siteWalkStandIn00000000000000";
const DAY_MS = 86_400_000;

// --- Arguments ---

const { values: args } = parseArgs({
  options: {
    port: { type: "string", default: "4321" },
    out: { type: "string" },
  },
  strict: true,
});
const port = Number(args.port);
if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 3000) {
  console.error("site-walk: --port must be a whole number from 1024 to 65535, and not 3000");
  process.exit(2);
}
const outFile = resolve(args.out ?? join(tmpdir(), "ambaron-site-walk.json"));
if (/^[\\/]{2}/.test(outFile)) {
  // The file holds the walk's session cookies: never onto another machine's share.
  console.error("site-walk: --out must be a path on this machine, not a network share");
  process.exit(2);
}
// With this set, Node's own fetch would send a request for 127.0.0.1 to a proxy named in the
// environment, past the check on the host below.
const proxied =
  Boolean(process.env.NODE_USE_ENV_PROXY) ||
  [...process.execArgv, process.env.NODE_OPTIONS ?? ""].some((arg) =>
    arg.includes("--use-env-proxy"),
  );
if (proxied) {
  console.error(
    "site-walk: Node is set to use a proxy from the environment, and the walk uses none",
  );
  process.exit(2);
}
const base = `http://${HOST}:${port}`;

// --- Nothing leaves this machine ---

const realFetch = globalThis.fetch;
/** Every fetch in this process, the app's included, may reach this machine and nothing else. */
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = new URL(
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
  );
  if (!LOCAL_HOSTS.has(url.hostname)) {
    throw new Error(`site-walk: refused a request to another host (${url.hostname})`);
  }
  // A redirect is never followed: its destination would not have been looked at. The script's own
  // calls read a redirect as an answer (`manual`); for any other, one is an error.
  return realFetch(input, { ...init, redirect: init?.redirect === "manual" ? "manual" : "error" });
}) as typeof fetch;

// --- Google, stood in for ---

function b64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

/**
 * Google, stood in for, after test/account-google.test.ts's StandInGoogle: a key set at the
 * jwks_uri, a token endpoint that checks the code, the redirect address, the client and the PKCE
 * verifier before it answers with an ID token signed RS256, and an authorisation step that agrees
 * at once for a new Google account each time (so every walk ends on "One step left").
 */
class StandInGoogle {
  private readonly keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  private readonly kid = `kid-${randomBytes(4).toString("hex")}`;
  private readonly codes = new Map<string, { challenge: string; nonce: string; email: string }>();
  private accounts = 0;

  constructor(private readonly redirectUri: string) {}

  readonly fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GOOGLE_METADATA.jwks_uri && (init?.method ?? "GET") === "GET") {
      const jwk = this.keys.publicKey.export({ format: "jwk" });
      return Response.json({ keys: [{ ...jwk, kid: this.kid, alg: "RS256", use: "sig" }] });
    }
    if (url === GOOGLE_METADATA.token_endpoint && init?.method === "POST") {
      const body =
        init.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init.body));
      const code = body.get("code") ?? "";
      const granted = this.codes.get(code);
      this.codes.delete(code);
      const verifier = body.get("code_verifier") ?? "";
      if (
        !granted ||
        body.get("grant_type") !== "authorization_code" ||
        body.get("redirect_uri") !== this.redirectUri ||
        body.get("client_id") !== CLIENT_ID ||
        body.get("client_secret") !== CLIENT_SECRET ||
        b64url(createHash("sha256").update(verifier).digest()) !== granted.challenge
      ) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const now = Math.floor(Date.now() / 1000);
      return Response.json({
        access_token: `ya29.${randomBytes(16).toString("base64url")}`,
        token_type: "Bearer",
        expires_in: 3599,
        scope: "openid https://www.googleapis.com/auth/userinfo.email",
        id_token: this.sign(this.keys.privateKey, {
          iss: GOOGLE_METADATA.issuer,
          aud: CLIENT_ID,
          azp: CLIENT_ID,
          sub: String(randomInt(1e9, 2e9)) + String(randomInt(1e9, 2e9)),
          email: granted.email,
          email_verified: true,
          nonce: granted.nonce,
          iat: now,
          exp: now + 3600,
        }),
      });
    }
    throw new Error("site-walk: the stand-in Google was asked for something it does not answer");
  };

  private sign(key: KeyObject, claims: Record<string, unknown>): string {
    const header = b64url(JSON.stringify({ alg: "RS256", kid: this.kid, typ: "JWT" }));
    const payload = b64url(JSON.stringify(claims));
    return `${header}.${payload}.${b64url(sign("sha256", Buffer.from(`${header}.${payload}`), key))}`;
  }

  /**
   * The visitor agrees on Google's page: the query to send the browser back to the callback with,
   * or undefined when the request is not one our flow makes.
   */
  consent(asked: URLSearchParams): URLSearchParams | undefined {
    if (
      asked.get("client_id") !== CLIENT_ID ||
      asked.get("redirect_uri") !== this.redirectUri ||
      asked.get("response_type") !== "code" ||
      asked.get("code_challenge_method") !== "S256" ||
      !asked.get("code_challenge") ||
      !asked.get("state")
    ) {
      return undefined;
    }
    this.accounts += 1;
    const code = `4/${randomBytes(16).toString("base64url")}`;
    this.codes.set(code, {
      challenge: asked.get("code_challenge") ?? "",
      nonce: asked.get("nonce") ?? "",
      email: `walk.google.${this.accounts}@example.com`,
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

// --- The app ---

/** The number the walk's pages ask a visitor to text: the one before the first made-up buyer's. */
const LINE_NUMBER = "+13055550100";

const google = new StandInGoogle(googleRedirectUri(base));
const config = loadConfig({
  AMBARON_ENV: "development",
  PORT: String(port),
  PUBLIC_BASE_URL: base,
  // As production has it: a first text must carry a live sign-up code.
  SIGNUP_REQUIRED: "on",
  // Production's header, which a browser never sends: every sign-up then has no network address,
  // and only the limit on all sign-ups in a day applies, not the ten from one address, so the
  // walk can be repeated dozens of times against one server.
  CLIENT_ADDRESS_HEADER: "true-client-ip",
  LISTINGS: "stand-in",
  RECALLS: "stand-in",
  PAYMENTS: "stand-in",
  DEALER_EMAIL: "off",
  DEALER_SITE_READER: "off",
  OWNER_ALERTS: "off",
  QUEUE: "inline",
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
} as NodeJS.ProcessEnv);
if (config.OPENAI_API_KEY || config.LINQ_API_KEY || config.DATABASE_URL) {
  throw new Error("site-walk: a live provider or database is named, and the walk uses none");
}

// As src/server.ts makes it: the worker pool and housekeeping in the background.
// A made-up number in the range kept for fiction, so that "One step left" shows the code, the
// button and the written-out text as a visitor sees them. Nothing is sent to it: texting is the
// stand-in.
const ambaron = createAmbaron(config, {
  background: true,
  googleFetch: google.fetch,
  lineNumber: LINE_NUMBER,
  standInPublishableKey: PUBLISHABLE_KEY,
});
if (!ambaron.fakes || !ambaron.fakePayments) {
  throw new Error("site-walk: the stand-in texting adapter or payment provider is not in use");
}
const messaging = ambaron.fakes.messaging;
const payments = ambaron.fakePayments;
await ambaron.migrate();
ambaron.start();

const authorizeOf = GOOGLE_METADATA.authorization_endpoint ?? "";

/** The app's own answer, but for the two things this script adds or points elsewhere. */
async function answer(request: Request, env: unknown): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === AUTHORIZE_PATH && request.method === "GET") {
    const back = google.consent(url.searchParams);
    return back
      ? new Response(null, {
          status: 303,
          headers: { location: `${GOOGLE_CALLBACK_PATH}?${back}` },
        })
      : new Response("The stand-in Google refused this request.", { status: 400 });
  }
  if (url.pathname === FRESH_PATH && request.method === "GET") {
    return Response.json(await walkNow());
  }
  const response = await ambaron.http.fetch(request, env);
  const location = response.headers.get("location") ?? "";
  if (authorizeOf && location.startsWith(`${authorizeOf}?`)) {
    // The start route's redirect to Google, pointed at the stand-in's page with the same query.
    const headers = new Headers(response.headers);
    headers.set("location", `${AUTHORIZE_PATH}${location.slice(authorizeOf.length)}`);
    return new Response(response.body, { status: response.status, headers });
  }
  return response;
}

const server = await new Promise<ReturnType<typeof serve>>((resolveListening, reject) => {
  const started = serve({ fetch: answer, port, hostname: HOST }, () => resolveListening(started));
  started.on("error", reject);
});

// --- Over HTTP, as a browser or the texting provider would ---

/** One request to the server, redirects not followed. */
function call(
  path: string,
  init: { method?: string; form?: Record<string, string>; cookie?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (init.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
  }
  if (init.cookie) {
    headers.cookie = init.cookie;
  }
  return fetch(`${base}${path}`, {
    method: init.method ?? (init.form ? "POST" : "GET"),
    headers,
    redirect: "manual",
    ...(init.form ? { body: new URLSearchParams(init.form).toString() } : {}),
  });
}

/** The made-up number of the walk's buyer `n`: 305-555-0101 onwards, in the range kept for fiction. */
function phoneOf(n: number): { e164: string; typed: string } {
  const last = String(100 + n).padStart(4, "0");
  const e164 = `+1305555${last}`;
  if (normaliseUsPhone(e164) !== e164) {
    throw new Error("site-walk: the made-up number is not taken as a US number");
  }
  return { e164, typed: `(305) 555-${last}` };
}

/** The number typed into the sign-in form for the "Check your texts" picture: no buyer's. */
const ASKED_PHONE = phoneOf(99);
const BUYERS_MAX = 98;

interface Buyer {
  n: number;
  phone: string;
  typed: string;
  email: string;
  /** When each of this buyer's form links was asked for. */
  linksAt: number[];
}
const buyers: Buyer[] = [];

/** Waits until the stand-in texting adapter has been asked to send this number something new. */
async function textsTo(phone: string, after: number, within = 20_000): Promise<string[]> {
  const until = Date.now() + within;
  for (;;) {
    const bodies = messaging.bodies(phone);
    if (bodies.length > after) {
      return bodies;
    }
    if (Date.now() > until) {
      throw new Error("site-walk: no text was sent to the walk's buyer in time");
    }
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** A buyer made the honest way: the sign-up form, then the first text with its code. */
async function newBuyer(): Promise<Buyer> {
  const n = buyers.length + 1;
  if (n > BUYERS_MAX) {
    throw new Error("site-walk: every made-up number has been used; start the server again");
  }
  const { e164, typed } = phoneOf(n);
  const email = `walk.buyer.${n}@example.com`;
  const signedUp = await call("/signup", { form: { email } });
  const page = await signedUp.text();
  const code = SIGNUP_CODE_SHAPE.exec(page)?.[0];
  if (signedUp.status !== 200 || !code) {
    throw new Error(`site-walk: the sign-up form did not answer with a code (${signedUp.status})`);
  }
  const before = messaging.bodies(e164).length;
  const texted = await fetch(`${base}/dev/text`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ from: e164, body: signUpText(code), channel: "imessage" }),
  });
  const result = (await texted.json()) as { status?: string };
  if (result.status !== "accepted") {
    throw new Error(`site-walk: the first text was not taken (${String(result.status)})`);
  }
  // The welcome, sent by the worker pool: the buyer is now a customer whose texts go out.
  await textsTo(e164, before);
  const buyer = { n, phone: e164, typed, email, linksAt: [] };
  buyers.push(buyer);
  return buyer;
}

/** The sign-in form for this buyer, and the token of the link it texted. */
async function textedToken(buyer: Buyer): Promise<string> {
  const before = messaging.bodies(buyer.phone).length;
  const asked = await call("/signin", { form: { phone: buyer.typed } });
  await asked.text();
  buyer.linksAt.push(Date.now());
  await ambaron.account.settled();
  const bodies = await textsTo(buyer.phone, before);
  const pattern = new RegExp(`${SIGNIN_LINK_PATH}/([A-Za-z0-9_-]+)`, "g");
  const token = bodies
    .slice(before)
    .flatMap((body) => [...body.matchAll(pattern)])
    .map((match) => String(match[1]))
    .at(-1);
  if (!token) {
    throw new Error("site-walk: the sign-in form texted no link");
  }
  return token;
}

/** A buyer the form will still text a link to, inside its limits, or a new one. */
async function buyerWithRoom(): Promise<Buyer> {
  const now = Date.now();
  for (const buyer of buyers) {
    const inHour = buyer.linksAt.filter((at) => at > now - 3_600_000).length;
    const inDay = buyer.linksAt.filter((at) => at > now - 86_400_000).length;
    if (inHour < LINKS_PER_HOUR && inDay < LINKS_PER_DAY) {
      return buyer;
    }
  }
  return newBuyer();
}

type Cookie = Walk["buyerCookie"];

/** One buyer of the walk's, signed in, in a state the account's views draw. */
interface AccountState {
  /** What the pictures show of this buyer, in a line. */
  what: string;
  cookie: Cookie;
  phone: string;
  email: string;
}

interface Walk {
  base: string;
  textedLink: string;
  textedLinkMadeAt: string;
  deadLink: string;
  buyerCookie: {
    name: string;
    value: string;
    domain: string;
    path: string;
    httpOnly: boolean;
    secure: boolean;
    sameSite: "Lax" | "Strict" | "None";
  };
  googleStart: { signin: string; signup: string };
  googleFailed: string;
  refresh: string;
  askedPhone: string;
  signUpEmail: string;
  buyer: { phone: string; email: string };
  linkBuyer: { phone: string; email: string };
  /**
   * The account's three views (/account, /account/details, /account/privacy) for a buyer in each
   * state, by a short name. `press` is a renewing Plus buyer kept for pressing things on (Cancel
   * Plus, the switch, Disconnect), so that the pictures of `plus` stay as they are.
   */
  account: Record<string, AccountState>;
}

/** The session cookie a POST to a texted link sets, read from its Set-Cookie line. */
function cookieOf(response: Response): Walk["buyerCookie"] {
  const line = response.headers
    .getSetCookie()
    .find((entry) => /^(__Host-)?ambaron_session=/.test(entry));
  if (response.status !== 303 || !line) {
    throw new Error(`site-walk: the texted link's button signed nobody in (${response.status})`);
  }
  const [pair = "", ...attributes] = line.split(";").map((part) => part.trim());
  const at = pair.indexOf("=");
  const attribute = (name: string) =>
    attributes.find((part) => part.toLowerCase().startsWith(`${name.toLowerCase()}=`));
  const sameSite = attribute("SameSite")?.split("=")[1] ?? "Lax";
  return {
    name: pair.slice(0, at),
    value: pair.slice(at + 1),
    domain: HOST,
    path: attribute("Path")?.split("=")[1] ?? "/",
    httpOnly: attributes.some((part) => part.toLowerCase() === "httponly"),
    secure: attributes.some((part) => part.toLowerCase() === "secure"),
    sameSite: (["Lax", "Strict", "None"].find((v) => v.toLowerCase() === sameSite.toLowerCase()) ??
      "Lax") as "Lax" | "Strict" | "None",
  };
}

/** Follows a start of "Continue with Google" as a browser would, and says where it ended. */
async function googleWalk(
  start: string,
  cookie?: Cookie,
): Promise<{ path: string; status: number; page: string } | undefined> {
  const jar = new Map<string, string>(cookie ? [[cookie.name, cookie.value]] : []);
  const keep = (response: Response) => {
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";")[0] ?? "";
      const at = pair.indexOf("=");
      if (/;\s*Max-Age=0(;|$)/i.test(line) || pair.slice(at + 1) === "") {
        jar.delete(pair.slice(0, at));
      } else {
        jar.set(pair.slice(0, at), pair.slice(at + 1));
      }
    }
  };
  let path = start;
  for (let hop = 0; hop < 6; hop += 1) {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await call(path, cookie ? { cookie } : {});
    keep(response);
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      const next = new URL(location, base);
      if (next.origin !== base) {
        return undefined;
      }
      path = `${next.pathname}${next.search}`;
      continue;
    }
    return { path, status: response.status, page: await response.text() };
  }
  return undefined;
}

// --- The account's views, in each state ---

const cookieHeader = (cookie: Cookie): string => `${cookie.name}=${cookie.value}`;

/** A new buyer, signed in by pressing the button of a texted link. */
async function signedInBuyer(): Promise<{ buyer: Buyer; cookie: Cookie }> {
  const buyer = await newBuyer();
  const pressed = await call(`${SIGNIN_LINK_PATH}/${await textedToken(buyer)}`, { form: {} });
  return { buyer, cookie: cookieOf(pressed) };
}

/** The customer a made-up number belongs to, read as the owner. */
async function customerIdOf(buyer: Buyer): Promise<string> {
  const [who] = await systemRun(ambaron.db, (tx) =>
    tx
      .select({ customerId: customerIdentities.customerId })
      .from(customerIdentities)
      .where(and(eq(customerIdentities.kind, "phone"), eq(customerIdentities.value, buyer.phone)))
      .limit(1),
  );
  if (!who) {
    throw new Error("site-walk: the walk's buyer has no phone on file");
  }
  return who.customerId;
}

/**
 * Searches for this buyer, written as the owner. The one state the walk does not reach over HTTP:
 * a search is saved by the model in a text conversation, and no model is asked here.
 */
async function giveSearches(buyer: Buyer, cars: [make: string, model: string][]): Promise<void> {
  const customerId = await customerIdOf(buyer);
  await systemRun(ambaron.db, (tx) =>
    tx.insert(searches).values(
      cars.map(([make, model]) => ({
        customerId,
        status: "active" as const,
        makes: [make],
        models: [model],
        postalCode: "33101",
      })),
    ),
  );
}

/**
 * A subscription for this buyer, the way a browser reaches one: the stand-in provider told it has
 * this customer with no subscription (one it was told nothing of is one it cannot answer for, and
 * nothing is sold then), the plan card's own "Get Plus" form, which makes the checkout, then the
 * stand-in told what the subscription is now, then the return from checkout, which asks the
 * provider and applies it.
 */
async function subscribe(
  buyer: Buyer,
  cookie: Cookie,
  state: Pick<StandInPresent, "plan" | "status"> & { endsAtPeriodEnd?: boolean },
): Promise<void> {
  const sent = cookieHeader(cookie);
  const plan = await (await call("/account", { cookie: sent })).text();
  const token = /name="form" value="([^"]+)"/.exec(plan)?.[1];
  if (!token) {
    throw new Error("site-walk: the Plan view carries no form");
  }
  payments.present.set(FakePayments.customerIdFor(await customerIdOf(buyer)), {
    plan: "free",
    status: "none",
    providerSubscriptionId: null,
  });
  const made = payments.checkouts.length;
  const asked = await call("/account/plus", { form: { form: token }, cookie: sent });
  await asked.text();
  const checkout = payments.checkouts[made];
  if (asked.status !== 200 || !checkout) {
    throw new Error(`site-walk: "Get Plus" made no checkout (${asked.status})`);
  }
  payments.checkoutStates.set(checkout.sessionId, "complete");
  payments.present.set(checkout.providerCustomerId, {
    plan: state.plan,
    status: state.status,
    providerSubscriptionId: `sub_walk_${buyer.n}`,
    endsAtPeriodEnd: state.endsAtPeriodEnd ?? false,
    periodEndsAt: new Date(Date.now() + 19 * DAY_MS),
  });
  const back = await call("/account/plus/done", { cookie: sent });
  if (back.status !== 303) {
    throw new Error(`site-walk: the return from checkout did not answer (${back.status})`);
  }
}

/** The buyers the account's pictures are of, each made once. */
async function accountStates(first: AccountState): Promise<Walk["account"]> {
  const states: Walk["account"] = { free: first };
  const add = async (
    name: string,
    what: string,
    prepare: (buyer: Buyer, cookie: Cookie) => Promise<void>,
  ): Promise<void> => {
    const { buyer, cookie } = await signedInBuyer();
    await prepare(buyer, cookie);
    states[name] = { what, cookie, phone: buyer.phone, email: buyer.email };
  };
  await add("search", "Free, with the one search Free allows", (buyer) =>
    giveSearches(buyer, [["Honda", "CR-V"]]),
  );
  for (const name of ["plus", "press"]) {
    await add(name, "Plus, renewing, with two searches", async (buyer, cookie) => {
      await giveSearches(buyer, [
        ["Honda", "CR-V"],
        ["Toyota", "RAV4"],
      ]);
      await subscribe(buyer, cookie, { plan: "plus", status: "active" });
    });
  }
  await add("ending", "Plus, ending at the end of its paid period", async (buyer, cookie) => {
    await giveSearches(buyer, [["Mazda", "CX-5"]]);
    await subscribe(buyer, cookie, { plan: "plus", status: "active", endsAtPeriodEnd: true });
  });
  await add("retrying", "Plus, the last payment failed and is being retried", (buyer, cookie) =>
    subscribe(buyer, cookie, { plan: "plus", status: "past_due" }),
  );
  await add("stopped", "Free, where the provider has stopped retrying a payment", (buyer, cookie) =>
    subscribe(buyer, cookie, { plan: "free", status: "unpaid" }),
  );
  await add("google", "Free, with a Google account connected", async (_buyer, cookie) => {
    const ended = await googleWalk("/auth/google/start?for=connect", cookie);
    if (ended?.status !== 200 || !ended.page.includes("Disconnect")) {
      throw new Error("site-walk: connecting Google did not end on the Account view");
    }
  });
  for (const [name, state] of Object.entries(states)) {
    for (const view of ["/account", "/account/details", "/account/privacy"]) {
      const answered = await call(view, { cookie: cookieHeader(state.cookie) });
      await answered.text();
      if (answered.status !== 200) {
        throw new Error(`site-walk: ${view} did not open for "${name}" (${answered.status})`);
      }
    }
  }
  return states;
}

let signedInCookie: Walk["buyerCookie"] | undefined;
let firstBuyer: Buyer | undefined;
let account: Walk["account"] | undefined;
let link: { path: string; madeAt: number; buyer: Buyer } | undefined;
let pending: Promise<Walk> | undefined;

/** The walk as it stands, with a texted link made in the last five minutes. */
function walkNow(): Promise<Walk> {
  pending = (pending ?? Promise.resolve(undefined as unknown as Walk))
    .catch(() => undefined)
    .then(async () => {
      if (!link || Date.now() - link.madeAt > LINK_REUSE_MS) {
        const buyer = await buyerWithRoom();
        link = {
          path: `${SIGNIN_LINK_PATH}/${await textedToken(buyer)}`,
          madeAt: Date.now(),
          buyer,
        };
      }
      if (!signedInCookie || !firstBuyer || !account) {
        throw new Error("site-walk: the walk is not prepared");
      }
      const walk: Walk = {
        base,
        textedLink: link.path,
        textedLinkMadeAt: new Date(link.madeAt).toISOString(),
        deadLink: `${SIGNIN_LINK_PATH}/${randomBytes(32).toString("base64url")}`,
        buyerCookie: signedInCookie,
        googleStart: {
          signin: "/auth/google/start?for=signin",
          signup: "/auth/google/start?for=signup",
        },
        // A return whose state is not this browser's: "Google did not sign you in".
        googleFailed: `${GOOGLE_CALLBACK_PATH}?state=walk-not-this-browsers&code=walk-not-a-code`,
        refresh: FRESH_PATH,
        askedPhone: ASKED_PHONE.typed,
        signUpEmail: "walk.signup@example.com",
        buyer: { phone: firstBuyer.phone, email: firstBuyer.email },
        linkBuyer: { phone: link.buyer.phone, email: link.buyer.email },
        account,
      };
      mkdirSync(dirname(outFile), { recursive: true });
      writeFileSync(outFile, `${JSON.stringify(walk, null, 2)}\n`);
      return walk;
    });
  return pending;
}

// --- Prepare, write, serve ---

const stop = async (code: number) => {
  server.close();
  await ambaron.stop(1000).catch(() => undefined);
  await ambaron.close().catch(() => undefined);
  process.exit(code);
};
process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));

try {
  firstBuyer = await newBuyer();
  // The first link is pressed, for the signed-in buyer's cookie; the walk's link is a second one.
  const pressed = await call(`${SIGNIN_LINK_PATH}/${await textedToken(firstBuyer)}`, {
    form: {},
  });
  signedInCookie = cookieOf(pressed);
  const step = await googleWalk("/auth/google/start?for=signup");
  if (step?.status !== 200 || !step.page.includes("One step left")) {
    throw new Error('site-walk: "Continue with Google" did not end on "One step left"');
  }
  account = await accountStates({
    what: "Free, new, with no search",
    cookie: signedInCookie,
    phone: firstBuyer.phone,
    email: firstBuyer.email,
  });
  const walk = await walkNow();
  console.log(
    `site-walk: ready at ${walk.base} (Google and texting stood in for; walk written to ${outFile})`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : "site-walk: the walk failed");
  await stop(1);
}
