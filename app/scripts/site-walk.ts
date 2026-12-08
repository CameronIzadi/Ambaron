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
// (a paid plan through the page's own "Get" form and the return from checkout, with the stand-in
// payment provider told what the subscription is; Google through the Account view's own link).
// A search is written straight into the database, as the owner: it is made by the model in a text
// conversation, and the walk asks no model. A texted link lives ten minutes, so `GET /__walk/fresh`
// answers the walk again with a link made in the last five minutes (and writes the file again):
// the picture-taker asks it when the file names it.
//
// "Delete my data" needs a buyer for every press, since the press that deletes leaves none, and a
// session made in the last fifteen minutes, which a walk outlasts. So `GET /__walk/delete?as=<state>`
// makes a new buyer in that state when it is asked and answers with their cookie; the walk's file
// names the states (`delete`). Where a browser cannot bring a state about, it is made in the
// smallest way that leaves the route and its page the app's own, and each is said here:
//   - a session older than fifteen minutes: the session's time is set back, as the owner;
//   - a buyer with a Buying Pass: one row in `passes`, as the owner (no pass is sold);
//   - a text the provider refuses: the texting stand-in's own switch, for that number alone;
//   - a payment provider that does not answer a deletion: the payment stand-in's call fails as
//     one that is down does, for that buyer's customer alone;
//   - the two answers to something of ours failing ("Nothing was deleted", "No link yet"): the
//     app's own deletion, or its sign-in link for the delete page, is made to throw once for that
//     buyer, at the door the route calls it through. Nothing else of the app is changed.
//
// Two more endpoints, for the pages reached from a link. `GET /__walk/dealer-invite` makes a
// dealer on Ambaron's list and an invite for it, as the owner's command does, and sends the
// browser to the invite's own address, so the invite page, its refusals and its answer are the
// app's own routes. `GET /__walk/shown?page=<name>` answers with one page as its own builder
// writes it from made-up values, under the headers its route gives it: the approval page of a plan
// of first emails and its notices (a plan needs a paid Buying Pass, which nothing here sells) and
// a dealer's "Address confirmed" (which needs the confirmation email's link), the sign-up cap's
// pages (no cap is set here) and two answers of the Buying Pass waitlist (past its limits, and a
// state where the pass is on sale). Those pictures show the page and not its route; the routes are
// held by their tests. The waitlist's form, its answer and the way off it are the app's own routes.
//
// The Desk link's page (docs/desk.md) is on, on the first app only (DESK_LINK=on): a dealership
// types its quote there behind a token for one thread. `GET /__walk/desk?as=<state>` makes a new
// buyer the honest way (the sign-up form and the first text), then, as the owner, what nothing a
// browser does can bring about here: a live Buying Pass (one row in `passes`; no pass is sold), a
// made-up dealer on Ambaron's list, a stored car of the buyer's search, and the pass's thread with
// that dealer, opened by the threads' own function as openDealerThread opens one. It sends the
// browser to the thread's own Desk link, so the form, its refusals, its review, its answers and
// the day's limit are the app's own routes. The state `stopped` also records the dealer's own no,
// as a dealer's stop does, so the link shows what a dealership sees once it has stopped Ambaron's
// email. The approval page of a plan whose first email carries the Desk line is a `/__walk/shown`
// page (`approval-plan-desk`), as the other approval pages are.
//
// Signing in by email is off on that server, so its pages are byte for byte what a server with
// BUYER_MAIL off sends. A second app, the same composition with BUYER_MAIL=stand-in, its own
// in-memory database, its own stand-ins and Google stood in for in the same way, is served on the
// next port (`mail` in the walk's file). Its states are made when asked (`GET /__walk/mail?as=`, on
// the first port), since a code lives ten minutes: a code is asked for by the pages' own forms,
// read from what the stand-in mail was given, and typed into the code page; a phone is tied to an
// account by texting the step's code and YES through the development route. One step is not made
// over HTTP, and says so where it is: a buyer whose address nothing has proved is signed up by the
// service's own call, as one who signed up before mail was on. The notices a browser does not reach
// in a walk's time (a spent code, an address another account has, a different address already
// proved, a buyer being deleted) are `/__walk/shown` pages.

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
import { viewPath } from "../src/account/account-frame.js";
import { EMAIL_VERIFY_PATH } from "../src/account/account-page.js";
import {
  EMAIL_CODE_PATH,
  emailClosedPage,
  emailCodeOverPage,
  emailHasOtherPage,
  emailTakenPage,
} from "../src/account/email-code-page.js";
import { GOOGLE_CALLBACK_PATH, GOOGLE_METADATA, googleRedirectUri } from "../src/account/google.js";
import { GOOGLE_CONNECTED_TEXT, googleQuestionText } from "../src/account/google-connect.js";
import { normaliseUsPhone } from "../src/account/phone.js";
import { SIGNIN_LINK_PATH } from "../src/account/service.js";
import { cleanSignUpEmail, SIGNUP_CODE_SHAPE, signUpText } from "../src/account/signups.js";
import {
  joinPage,
  stateSavedPage,
  waitlistDocument,
  waitlistFullPage,
} from "../src/account/waitlist-pages.js";
import { createAmbaron } from "../src/app.js";
import { renderApprovalPage, renderResultPage } from "../src/approvals/page.js";
import { passWaitlistLimitPage, passWaitlistOpenPage } from "../src/billing/pass-waitlist-pages.js";
import { FakePayments, PaymentsError, type StandInPresent } from "../src/billing/payments.js";
import { loadConfig } from "../src/config.js";
import { dealerSuppressions, passCredits, passes } from "../src/db/schema/pass.js";
import { customerIdentities, listings, searches, webSessions } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { deskToken } from "../src/dealers/desk-link.js";
import { ensureDealer, makeInvite } from "../src/dealers/directory.js";
import { confirmedPage } from "../src/dealers/invite-pages.js";
import { approvalSummary, firstEmail } from "../src/dealers/outreach-wording.js";
import { openThread } from "../src/dealers/threads.js";
import { APPROVAL_PAGE_HEADERS } from "../src/http/app.js";
import { failedPage } from "../src/site/lost-page.js";
import { PRIVATE_CSP } from "../src/site/policy.js";

const HOST = "127.0.0.1";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const AUTHORIZE_PATH = "/__walk/google/authorize";
const FRESH_PATH = "/__walk/fresh";
const DELETE_ASK_PATH = "/__walk/delete";
const DEALER_INVITE_ASK_PATH = "/__walk/dealer-invite";
const DESK_ASK_PATH = "/__walk/desk";
const SHOWN_PATH = "/__walk/shown";
const MAIL_ASK_PATH = "/__walk/mail";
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
// The app with signing in by email on is served on the next port, so neither may be 3000.
if (!Number.isInteger(port) || port < 1024 || port > 65534 || port === 3000 || port === 2999) {
  console.error(
    "site-walk: --port must be a whole number from 1024 to 65534, and neither it nor the next one 3000",
  );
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
/** The second app, with signing in by email on (BUYER_MAIL=stand-in), on the next port. */
const mailPort = port + 1;
const mailBase = `http://${HOST}:${mailPort}`;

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

/**
 * The walk's settings for an app at this address. `mail`: signing in by email on, with the
 * stand-in mail, which sends nothing anywhere and keeps what it was given in memory.
 */
const settingsFor = (at: string, on: number, mail: boolean) =>
  loadConfig({
    AMBARON_ENV: "development",
    PORT: String(on),
    PUBLIC_BASE_URL: at,
    // As production has it: a first text must carry a live sign-up code.
    SIGNUP_REQUIRED: "on",
    // Production's header, which a browser never sends: every sign-up then has no network address,
    // and only the limit on all sign-ups in a day applies, not the ten from one address, so the
    // walk can be repeated dozens of times against one server.
    CLIENT_ADDRESS_HEADER: "true-client-ip",
    LISTINGS: "stand-in",
    RECALLS: "stand-in",
    PAYMENTS: "stand-in",
    // The owner plan's "Get" buttons, so the walk reaches a checkout as a browser would.
    OWNER_SALES: "on",
    // The pricing page's "Contact us" on Business and Enterprise, to a placeholder address.
    SUPPORT_EMAIL: "support@example.org",
    DEALER_EMAIL: "off",
    DEALER_SITE_READER: "off",
    OWNER_ALERTS: "off",
    QUEUE: "inline",
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
    ...(mail ? { BUYER_MAIL: "stand-in" } : { DESK_LINK: "on" }),
  } as NodeJS.ProcessEnv);
const google = new StandInGoogle(googleRedirectUri(base));
const config = settingsFor(base, port, false);
const mailGoogle = new StandInGoogle(googleRedirectUri(mailBase));
const mailConfig = settingsFor(mailBase, mailPort, true);
for (const settings of [config, mailConfig]) {
  if (settings.OPENAI_API_KEY || settings.LINQ_API_KEY || settings.DATABASE_URL) {
    throw new Error("site-walk: a live provider or database is named, and the walk uses none");
  }
}
if (config.BUYER_MAIL !== "off" || mailConfig.BUYER_MAIL !== "stand-in") {
  throw new Error("site-walk: signing in by email is not off and stood in for as the walk needs");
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
  // Every walked buyer may text, so "One step left" is there to picture.
  mayTextFor: async () => true,
});
if (!ambaron.fakes || !ambaron.fakePayments) {
  throw new Error("site-walk: the stand-in texting adapter or payment provider is not in use");
}
const messaging = ambaron.fakes.messaging;
const payments = ambaron.fakePayments;
await ambaron.migrate();
ambaron.start();

// The same app with signing in by email on, a database of its own and its own stand-ins: the
// first app stays as a server with BUYER_MAIL off sends it, byte for byte, for its own pictures.
const mailAmbaron = createAmbaron(mailConfig, {
  background: true,
  googleFetch: mailGoogle.fetch,
  lineNumber: LINE_NUMBER,
  standInPublishableKey: PUBLISHABLE_KEY,
  mayTextFor: async () => true,
});
if (!mailAmbaron.fakes || !mailAmbaron.fakeBuyerMail) {
  throw new Error("site-walk: the second app's stand-in texting adapter or mail is not in use");
}
const mailMessaging = mailAmbaron.fakes.messaging;
const mailBox = mailAmbaron.fakeBuyerMail;
await mailAmbaron.migrate();
mailAmbaron.start();

// --- "Delete my data": what a browser cannot bring about ---

/**
 * The provider customers whose deletion the stand-in payment provider does not answer, as a
 * provider that is down (an error with no status, and nothing deleted): the buyer's deletion then
 * waits on it, and the page says the data is being deleted. Decided inside each call from the
 * customer that call names and from nothing shared, so two deletions at once, or housekeeping
 * carrying one on, cannot take each other's answer.
 */
const providerSilentFor = new Set<string>();
const deleteCustomer = payments.deleteCustomer.bind(payments);
payments.deleteCustomer = (input) =>
  providerSilentFor.has(input.providerCustomerId)
    ? Promise.reject(new PaymentsError("the stand-in payment provider did not answer"))
    : deleteCustomer(input);

/**
 * The buyers for whom the app's next deletion, or its next sign-in link from the delete page,
 * throws once: the two answers to something of ours failing, which no stand-in brings about.
 * Made at the door the route calls each through; the route and its page are the app's own.
 */
const failsOnce = { deletion: new Set<string>(), link: new Set<string>() };
const deleteBuyer = ambaron.deletions.deleteBuyer.bind(ambaron.deletions);
ambaron.deletions.deleteBuyer = (customerId) =>
  failsOnce.deletion.delete(customerId)
    ? Promise.reject(new Error("site-walk: this deletion was made to fail once"))
    : deleteBuyer(customerId);
const deleteSignIn = ambaron.account.deleteSignIn.bind(ambaron.account);
ambaron.account.deleteSignIn = (customerId) =>
  failsOnce.link.delete(customerId)
    ? Promise.reject(new Error("site-walk: this sign-in link was made to fail once"))
    : deleteSignIn(customerId);

// --- A dealer's links, and the pages no browser can reach here ---

let dealersMade = 0;

/**
 * A dealership put on the list as the owner's command puts one, and a live invite for it made by
 * the directory's own function: the path of its link. A new one for each ask, since the form's
 * yes uses an invite up. Every name is made up, on a .example address.
 */
async function dealerInvite(): Promise<string> {
  dealersMade += 1;
  const dealer = await ensureDealer(ambaron.db, {
    provider: "stand-in",
    providerRef: `walk-dealer-${dealersMade}`,
    name: "Bayside Honda of Tampa",
    website: `https://bayside-honda-${dealersMade}.example/`,
  });
  const made = await makeInvite(ambaron.db, {
    dealerId: dealer.id,
    invitedAddress: `internet.sales@bayside-honda-${dealersMade}.example`,
    days: 45,
    baseUrl: base,
  });
  if (made.status !== "made" && made.status !== "replaced") {
    throw new Error("site-walk: the dealer's invite was not made");
  }
  return new URL(made.link).pathname;
}

/** The car of every Desk thread: made up, with a VIN in the form a VIN takes. */
const DESK_CAR = {
  year: 2024,
  make: "Toyota",
  model: "RAV4",
  trim: "XLE Premium",
  vin: "2T3A1RFV5RW418526",
  stockNumber: "T24-1187",
};

/** The states of the Desk link a walk asks for: an open thread, and one whose dealer said no. */
const DESK_STATES = new Set(["open", "stopped"]);

/**
 * A new buyer with a live Buying Pass and an open thread of that pass with a made-up dealer about
 * a stored car of theirs, and the path of the thread's own Desk link. `stopped`: the dealer has
 * also said no to Ambaron's email, for every buyer, as a dealer's stop records it.
 */
async function deskLink(state: string): Promise<string> {
  const customerId = await customerIdOf(await newBuyer());
  dealersMade += 1;
  const dealer = await ensureDealer(ambaron.db, {
    provider: "stand-in",
    providerRef: `walk-dealer-${dealersMade}`,
    name: "Lakeshore Toyota of Orlando",
    website: `https://lakeshore-toyota-${dealersMade}.example/`,
  });
  const threadId = await systemRun(ambaron.db, async (tx) => {
    const [pass] = await tx
      .insert(passes)
      .values({
        customerId,
        provider: "stand-in",
        providerSessionId: `cs_test_walk_desk_${dealersMade}`,
        offeredAt: new Date(),
        // A pass that was bought has its payment (passes_bought_has_payment): a made-up id.
        providerPaymentId: `pi_test_walk_desk_${dealersMade}`,
        amountPaidCents: 10_000,
        status: "live",
        boughtAt: new Date(Date.now() - 2 * DAY_MS),
        startsAt: new Date(Date.now() - 2 * DAY_MS),
        endsAt: new Date(Date.now() + 88 * DAY_MS),
      })
      .returning({ id: passes.id });
    const [search] = await tx
      .insert(searches)
      .values({
        customerId,
        status: "active",
        makes: [DESK_CAR.make],
        models: [DESK_CAR.model],
        postalCode: "32801",
      })
      .returning({ id: searches.id });
    const [car] = await tx
      .insert(listings)
      .values({
        customerId,
        searchId: String(search?.id),
        provider: "stand-in",
        providerRef: `walk-desk-car-${dealersMade}`,
        ...DESK_CAR,
        price: 34_995,
        dealerName: "Lakeshore Toyota of Orlando",
        dealerState: "FL",
        expiresAt: new Date(Date.now() + 30 * DAY_MS),
      })
      .returning({ id: listings.id });
    const thread = await openThread(tx, {
      customerId,
      counterparty: "dealer",
      theirAddress: `internet.sales@lakeshore-toyota-${dealersMade}.example`,
      domain: "deals.example.org",
      about: {
        passId: String(pass?.id),
        listingId: String(car?.id),
        dealerId: dealer.id,
        wave: 1,
        reachedBy: "published_sales_address",
      },
    });
    if (state === "stopped") {
      await tx
        .insert(dealerSuppressions)
        .values({ scope: "dealer", dealerId: dealer.id, reason: "opt_out" });
    }
    return thread.id;
  });
  return `/desk/${deskToken(ambaron.vault, threadId)}`;
}

const HTML = "text/html; charset=UTF-8";
/** The private class's headers, as registerPagePath gives them to a dealer's pages. */
const PRIVATE_HEADERS = {
  "Content-Security-Policy": PRIVATE_CSP,
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

/** A plan of first emails as the buyer is shown it: six made-up dealers in two waves. */
const PLAN_CAR = "2023 Honda CR-V EX-L";
const PLAN_SUMMARY = approvalSummary({
  dealers: [
    "Bayside Honda of Tampa",
    "Gulf Coast Honda",
    "Sunshine Honda of Orlando",
    "Palm Honda",
    "Coral Way Honda",
    "Lakeland Honda",
  ].map((name, index) => ({ name, car: PLAN_CAR, wave: index < 5 ? 1 : 2 })),
  email: firstEmail({
    car: PLAN_CAR,
    stockNumber: "H48213",
    vin: "7FARS4H79PE004417",
    zip: "33130",
  }),
  amountPaidCents: 19900,
  settings: config,
});
/** The same plan, with the Desk link's line in its first email, as DESK_LINK=on writes it. */
const PLAN_SUMMARY_DESK = approvalSummary({
  dealers: [
    { name: "Lakeshore Toyota of Orlando", car: "2024 Toyota RAV4 XLE Premium", wave: 1 },
    { name: "Gulf Coast Toyota", car: "2024 Toyota RAV4 XLE Premium", wave: 1 },
  ],
  email: firstEmail(
    {
      car: "2024 Toyota RAV4 XLE Premium",
      stockNumber: DESK_CAR.stockNumber,
      vin: DESK_CAR.vin,
      zip: "32801",
    },
    { deskLink: true },
  ),
  amountPaidCents: 10_000,
  settings: config,
});
const planView = (
  state: "pending" | "used" | "expired" | "no_longer_valid",
  summary = PLAN_SUMMARY,
) => ({
  state,
  summary,
  expiresAt: new Date(Date.now() + DAY_MS),
  kind: "outreach.start" as const,
});

/**
 * The pages a browser cannot bring about in the walk: the approval pages (a plan of first emails
 * needs a paid Buying Pass, stored cars and listed dealers, and no pass is sold here) and the
 * answer to a dealer's confirmation (its link is only ever in an email, and no email is sent).
 * Each is the page's own builder, given made-up values, and sent with the headers its own route
 * sends. Their routes are held by the tests (test/pass-plan.test.ts, test/approvals.test.ts,
 * test/dealer-pages.test.ts); this is for looking at the pages.
 */
const SHOWN: Record<string, { page: () => string; headers: Record<string, string> }> = {
  "approval-plan": {
    page: () => renderApprovalPage(planView("pending")),
    headers: APPROVAL_PAGE_HEADERS,
  },
  "approval-plan-desk": {
    page: () => renderApprovalPage(planView("pending", PLAN_SUMMARY_DESK)),
    headers: APPROVAL_PAGE_HEADERS,
  },
  "approval-used": {
    page: () => renderApprovalPage(planView("used")),
    headers: APPROVAL_PAGE_HEADERS,
  },
  "approval-approved": {
    page: () => renderResultPage("approved", "outreach.start"),
    headers: APPROVAL_PAGE_HEADERS,
  },
  "approval-expired": {
    page: () => renderResultPage("expired", "outreach.start"),
    headers: APPROVAL_PAGE_HEADERS,
  },
  "dealer-confirmed": {
    page: () => confirmedPage("Bayside Honda of Tampa"),
    headers: PRIVATE_HEADERS,
  },
  // The page for a failure of ours while answering a page: nothing here fails on request.
  failed: { page: () => failedPage(), headers: PRIVATE_HEADERS },
  // The sign-up cap's pages: no cap is set here, so no visitor of this server reaches them.
  "cap-full": {
    page: () => waitlistDocument(waitlistFullPage("made-up-state-token")),
    headers: PRIVATE_HEADERS,
  },
  "cap-saved": { page: () => waitlistDocument(stateSavedPage()), headers: PRIVATE_HEADERS },
  "cap-room": { page: () => waitlistDocument(joinPage()), headers: PRIVATE_HEADERS },
  // The waitlist's two answers a walk cannot bring about: past the form's limits, and a state
  // where the pass is on sale (it is sold nowhere here).
  "waitlist-limit": {
    page: () => passWaitlistLimitPage({ kind: "visitor" }),
    headers: PRIVATE_HEADERS,
  },
  "waitlist-open": {
    page: () => passWaitlistOpenPage({ kind: "visitor" }, "FL"),
    headers: PRIVATE_HEADERS,
  },
  // Signing in by email's notices that a walk does not bring about in a browser's time: a code
  // asked for over ten minutes ago or tried five times, for a sign-in and for Verify; an address
  // another account already signs in with; an account that already has a different address; and
  // a code whose buyer was being deleted. Each is the answer to typing a code (POST /signin/code).
  "email-over": { page: () => emailCodeOverPage("signin"), headers: PRIVATE_HEADERS },
  "email-over-verify": { page: () => emailCodeOverPage("verify"), headers: PRIVATE_HEADERS },
  "email-taken": { page: () => emailTakenPage(), headers: PRIVATE_HEADERS },
  "email-has-other": { page: () => emailHasOtherPage(), headers: PRIVATE_HEADERS },
  "email-closed": { page: () => emailClosedPage(), headers: PRIVATE_HEADERS },
};

const authorizeOf = GOOGLE_METADATA.authorization_endpoint ?? "";

/**
 * An app's own answer, but for the stand-in Google's page, which this script serves, and the
 * start route's redirect to Google, which it points there.
 */
async function appAnswer(
  app: typeof ambaron,
  stoodIn: StandInGoogle,
  request: Request,
  env: unknown,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === AUTHORIZE_PATH && request.method === "GET") {
    const back = stoodIn.consent(url.searchParams);
    return back
      ? new Response(null, {
          status: 303,
          headers: { location: `${GOOGLE_CALLBACK_PATH}?${back}` },
        })
      : new Response("The stand-in Google refused this request.", { status: 400 });
  }
  const response = await app.http.fetch(request, env);
  const location = response.headers.get("location") ?? "";
  if (authorizeOf && location.startsWith(`${authorizeOf}?`)) {
    // The start route's redirect to Google, pointed at the stand-in's page with the same query.
    const headers = new Headers(response.headers);
    headers.set("location", `${AUTHORIZE_PATH}${location.slice(authorizeOf.length)}`);
    return new Response(response.body, { status: response.status, headers });
  }
  return response;
}

/** The first app's answer, with the walk's own addresses. */
async function answer(request: Request, env: unknown): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === MAIL_ASK_PATH && request.method === "GET") {
    const state = url.searchParams.get("as") ?? "";
    return Object.hasOwn(MAIL_STATES, state)
      ? Response.json(await inTurn(() => mailState(state)))
      : new Response("The walk has no such state of signing in by email.", { status: 404 });
  }
  if (url.pathname === FRESH_PATH && request.method === "GET") {
    return Response.json(await inTurn(walkNow));
  }
  if (url.pathname === DEALER_INVITE_ASK_PATH && request.method === "GET") {
    return new Response(null, { status: 303, headers: { location: await dealerInvite() } });
  }
  if (url.pathname === DESK_ASK_PATH && request.method === "GET") {
    const state = url.searchParams.get("as") ?? "open";
    return DESK_STATES.has(state)
      ? new Response(null, {
          status: 303,
          headers: { location: await inTurn(() => deskLink(state)) },
        })
      : new Response("The walk has no such state of the Desk link.", { status: 404 });
  }
  if (url.pathname === SHOWN_PATH && request.method === "GET") {
    const name = url.searchParams.get("page") ?? "";
    const shown = Object.hasOwn(SHOWN, name) ? SHOWN[name] : undefined;
    return shown
      ? new Response(shown.page(), { headers: { ...shown.headers, "content-type": HTML } })
      : new Response("The walk shows no such page.", { status: 404 });
  }
  if (url.pathname === DELETE_ASK_PATH && request.method === "GET") {
    const state = url.searchParams.get("as") ?? "";
    return Object.hasOwn(DELETE_STATES, state)
      ? Response.json(await inTurn(() => deleteState(state)))
      : new Response("The walk has no such state of the delete page.", { status: 404 });
  }
  return appAnswer(ambaron, google, request, env);
}

/** Serves one answer on this machine at this port, once it is listening. */
const listen = (fetchFor: typeof answer, on: number) =>
  new Promise<ReturnType<typeof serve>>((resolveListening, reject) => {
    const started = serve({ fetch: fetchFor, port: on, hostname: HOST }, () =>
      resolveListening(started),
    );
    started.on("error", reject);
  });
const server = await listen(answer, port);
const mailServer = await listen(
  (request, env) => appAnswer(mailAmbaron, mailGoogle, request, env),
  mailPort,
);

// --- Over HTTP, as a browser or the texting provider would ---

type CallInit = { method?: string; form?: Record<string, string>; cookie?: string };

/** One request to the first app, redirects not followed. */
function call(path: string, init: CallInit = {}): Promise<Response> {
  return callAt(base, path, init);
}

/** One request to the app at this address, redirects not followed. */
function callAt(origin: string, path: string, init: CallInit = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (init.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
  }
  if (init.cookie) {
    headers.cookie = init.cookie;
  }
  return fetch(`${origin}${path}`, {
    method: init.method ?? (init.form ? "POST" : "GET"),
    headers,
    redirect: "manual",
    ...(init.form ? { body: new URLSearchParams(init.form).toString() } : {}),
  });
}

/**
 * The area codes the walk's made-up numbers are in. Each has 555-0101 to 555-0198 for buyers, in
 * the range kept for fiction; the delete page's walk needs a buyer for every press, so one area
 * code is not enough.
 */
const AREA_CODES = ["305", "786", "954", "561", "813", "407", "727", "941", "239", "904"];
const BUYERS_PER_AREA = 98;

/** The made-up number of the walk's buyer `n`: 305-555-0101 onwards, in the range kept for fiction. */
function phoneOf(n: number): { e164: string; typed: string } {
  const area = AREA_CODES[Math.floor((n - 1) / BUYERS_PER_AREA)];
  const last = String(100 + ((n - 1) % BUYERS_PER_AREA) + 1).padStart(4, "0");
  const e164 = `+1${area}555${last}`;
  if (!area || normaliseUsPhone(e164) !== e164) {
    throw new Error("site-walk: the made-up number is not taken as a US number");
  }
  return { e164, typed: `(${area}) 555-${last}` };
}

/** The number typed into the sign-in form for the "Check your texts" picture: no buyer's. */
const ASKED_PHONE = { e164: "+13055550199", typed: "(305) 555-0199" };
const BUYERS_MAX = AREA_CODES.length * BUYERS_PER_AREA;

interface Buyer {
  n: number;
  phone: string;
  typed: string;
  email: string;
  /** When each of this buyer's form links was asked for. */
  linksAt: number[];
}
const buyers: Buyer[] = [];

/**
 * Waits until a stand-in texting adapter (the first app's, unless another is named) has been asked
 * to send this number something new.
 */
async function textsTo(
  phone: string,
  after: number,
  within = 20_000,
  box: typeof messaging = messaging,
): Promise<string[]> {
  const until = Date.now() + within;
  for (;;) {
    const bodies = box.bodies(phone);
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
   * The account's four views (/account, /account/vehicles, /account/details, /account/privacy) for a
   * buyer in each state, by a short name. `press` is a renewing paid buyer kept for pressing things
   * on (Cancel plan, the switch, Disconnect), so that the pictures of `plus` stay as they are.
   */
  account: Record<string, AccountState>;
  /**
   * "Delete my data": the address that makes a new buyer in a state when it is asked
   * (`<ask>?as=<state>`, answered with that buyer as one of `account`'s is written), and what each
   * state is. Made when asked and not once, because the press that deletes leaves no buyer and a
   * session is fresh enough to delete with for fifteen minutes.
   */
  delete: { ask: string; states: Record<string, string> };
  /**
   * Signing in by email, on the second app (`base`, the next port), which has it on. `pages` are
   * opened with no cookie: the sign-in page with its email field, the texted link's own page (type
   * `askedPhone` there for "Check your texts") and the sign-up page. `ask` (`<ask>?as=<state>`, on
   * the first app's address) makes a state when it is asked, since a code lives ten minutes, and
   * answers with a `MailState`: the cookies to give a fresh browser, the path to open on `base`,
   * and for a wrong code what to type and press there. The cookies are for this host, and a
   * browser does not keep cookies apart by port, so each state goes in a browser of its own.
   */
  mail: {
    base: string;
    pages: Record<string, string>;
    ask: string;
    states: Record<string, string>;
  };
}

/** One state of signing in by email, made when it is asked. */
interface MailState {
  what: string;
  /** The path to open on the second app. */
  path: string;
  cookies: Cookie[];
  /** For a wrong code: type `value` into the field named `field` and press the form's button. */
  press?: { field: string; value: string };
}

/** The session cookie a POST to a texted link sets, read from its Set-Cookie line. */
function cookieOf(response: Response): Walk["buyerCookie"] {
  const line = response.headers
    .getSetCookie()
    .find((entry) => /^(__Host-)?ambaron_session=/.test(entry));
  if (response.status !== 303 || !line) {
    throw new Error(`site-walk: the texted link's button signed nobody in (${response.status})`);
  }
  return cookieFromLine(line);
}

/** A cookie as a browser is given it, read from one Set-Cookie line. */
function cookieFromLine(line: string): Walk["buyerCookie"] {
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
 * A Buying Pass of this buyer's that ended unbought and left its 90 days of Plus, lapsing in six
 * months, written as the owner: a pass is bought through a texted checkout, which the walk does not
 * reach over HTTP.
 */
async function giveCredit(buyer: Buyer): Promise<void> {
  const customerId = await customerIdOf(buyer);
  await systemRun(ambaron.db, async (tx) => {
    const [pass] = await tx
      .insert(passes)
      .values({
        customerId,
        provider: "stand-in",
        providerSessionId: `cs_test_walk_credit_${buyer.n}`,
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
      lapsesAt: new Date(Date.now() + 182 * DAY_MS),
    });
  });
}

/**
 * A subscription for this buyer, the way a browser reaches one: the stand-in provider told it has
 * this customer with no subscription (one it was told nothing of is one it cannot answer for, and
 * nothing is sold then), the plan card's own "Get" form for the plan, which makes the checkout, then the
 * stand-in told what the subscription is now, then the return from checkout, which asks the
 * provider and applies it.
 */
async function subscribe(
  buyer: Buyer,
  cookie: Cookie,
  state: Pick<StandInPresent, "plan" | "status" | "term"> & { endsAtPeriodEnd?: boolean },
): Promise<void> {
  const chosen = state.plan === "owner_household" ? "owner_household" : "owner_small";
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
  const asked = await call("/account/plan/checkout", {
    form: { form: token, plan: chosen, term: state.term ?? "quarter" },
    cookie: sent,
  });
  await asked.text();
  const checkout = payments.checkouts[made];
  if (asked.status !== 200 || !checkout) {
    throw new Error(`site-walk: the "Get" form made no checkout (${asked.status})`);
  }
  payments.checkoutStates.set(checkout.sessionId, "complete");
  payments.present.set(checkout.providerCustomerId, {
    plan: state.plan,
    status: state.status,
    ...(state.term ? { term: state.term } : {}),
    providerSubscriptionId: `sub_walk_${buyer.n}`,
    endsAtPeriodEnd: state.endsAtPeriodEnd ?? false,
    periodEndsAt: new Date(Date.now() + 19 * DAY_MS),
  });
  const back = await call("/account/plan/done", { cookie: sent });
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
    await add(
      name,
      "The owner plan for fewer cars, renewing, with two searches",
      async (buyer, cookie) => {
        await giveSearches(buyer, [
          ["Honda", "CR-V"],
          ["Toyota", "RAV4"],
        ]);
        await subscribe(buyer, cookie, { plan: "owner_small", term: "quarter", status: "active" });
      },
    );
  }
  await add(
    "ending",
    "The owner plan, ending at the end of its paid period",
    async (buyer, cookie) => {
      await giveSearches(buyer, [["Mazda", "CX-5"]]);
      await subscribe(buyer, cookie, {
        plan: "owner_small",
        term: "quarter",
        status: "active",
        endsAtPeriodEnd: true,
      });
    },
  );
  await add(
    "retrying",
    "The owner plan, the last payment failed and is being retried",
    (buyer, cookie) =>
      subscribe(buyer, cookie, { plan: "owner_small", term: "quarter", status: "past_due" }),
  );
  await add("stopped", "Free, where the provider has stopped retrying a payment", (buyer, cookie) =>
    subscribe(buyer, cookie, { plan: "free", status: "unpaid" }),
  );
  await add("credit", "Free, with a Buying Pass's 90 days of Plus not yet used", async (buyer) => {
    await giveCredit(buyer);
    // The stand-in answers for this customer, with no subscription, so a "Get" press makes a checkout.
    payments.present.set(FakePayments.customerIdFor(await customerIdOf(buyer)), {
      plan: "free",
      status: "none",
      providerSubscriptionId: null,
    });
  });
  await add(
    "family",
    "Family every 3 months, its first bill taken off by a Buying Pass's credit",
    async (buyer, cookie) => {
      await giveCredit(buyer);
      await subscribe(buyer, cookie, {
        plan: "owner_household",
        term: "quarter",
        status: "active",
      });
    },
  );
  await add("google", "Free, with a Google account connected", async (_buyer, cookie) => {
    const ended = await googleWalk("/auth/google/start?for=connect", cookie);
    if (ended?.status !== 200 || !ended.page.includes("Disconnect")) {
      throw new Error("site-walk: connecting Google did not end on the Account view");
    }
  });
  for (const [name, state] of Object.entries(states)) {
    for (const view of ["/account", "/account/vehicles", "/account/details", "/account/privacy"]) {
      const answered = await call(view, { cookie: cookieHeader(state.cookie) });
      await answered.text();
      if (answered.status !== 200) {
        throw new Error(`site-walk: ${view} did not open for "${name}" (${answered.status})`);
      }
    }
  }
  return states;
}

// --- "Delete my data", a new buyer for each ask ---

/** One thing after another: a buyer's number is the count of buyers made so far. */
let turn: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const next = turn.catch(() => undefined).then(work);
  turn = next;
  return next;
}

/** How long ago the walk dates a session that is too old to delete with. */
const STALE_SESSION_MS = 20 * 60_000;

/**
 * Dates this buyer's sessions twenty minutes back, as the owner: the one way to a session older
 * than the fifteen minutes the delete page allows, short of waiting them out.
 */
async function ageSessions(buyer: Buyer): Promise<void> {
  const customerId = await customerIdOf(buyer);
  await systemRun(ambaron.db, (tx) =>
    tx
      .update(webSessions)
      .set({ createdAt: new Date(Date.now() - STALE_SESSION_MS) })
      .where(eq(webSessions.customerId, customerId)),
  );
}

/** Presses the delete page's "Text me a sign-in link" for this buyer, and says how it answered. */
async function askDeleteLink(cookie: Cookie): Promise<number> {
  const sent = cookieHeader(cookie);
  const panel = await (await call("/account/delete", { cookie: sent })).text();
  const token = /name="form" value="([^"]+)"/.exec(panel)?.[1];
  if (!token) {
    throw new Error('site-walk: "Sign in again to do this" carries no form');
  }
  const asked = await call("/account/delete/sign-in", { form: { form: token }, cookie: sent });
  await asked.text();
  return asked.status;
}

/** What the delete page shows a buyer in a state before anything is pressed. */
const BEFORE = {
  page: "Type DELETE to confirm",
  signInAgain: "Sign in again to do this",
  // The refusal's own sentence: the site's bar names the Buying Pass on every page.
  refused: "because it has a Buying Pass",
} as const;

const DELETE_STATES: Record<
  string,
  {
    what: string;
    shows: (typeof BEFORE)[keyof typeof BEFORE];
    prepare: (buyer: Buyer, cookie: Cookie) => Promise<void>;
  }
> = {
  free: {
    what: "Free, signed in a moment ago",
    shows: BEFORE.page,
    prepare: async () => {},
  },
  plus: {
    what: "The owner plan, renewing, signed in a moment ago",
    shows: BEFORE.page,
    prepare: (buyer, cookie) =>
      subscribe(buyer, cookie, { plan: "owner_small", term: "quarter", status: "active" }),
  },
  retrying: {
    what: "The owner plan, the last payment failed and is being retried, signed in a moment ago",
    shows: BEFORE.page,
    prepare: (buyer, cookie) =>
      subscribe(buyer, cookie, { plan: "owner_small", term: "quarter", status: "past_due" }),
  },
  slow: {
    what: "The owner plan, signed in a moment ago, and the payment provider does not answer the deletion",
    shows: BEFORE.page,
    prepare: async (buyer, cookie) => {
      await subscribe(buyer, cookie, { plan: "owner_small", term: "quarter", status: "active" });
      providerSilentFor.add(FakePayments.customerIdFor(await customerIdOf(buyer)));
    },
  },
  fails: {
    what: "Free, signed in a moment ago, and the deletion fails once with nothing changed",
    shows: BEFORE.page,
    prepare: async (buyer) => {
      failsOnce.deletion.add(await customerIdOf(buyer));
    },
  },
  pass: {
    what: "Free, signed in a moment ago, with a Buying Pass",
    shows: BEFORE.refused,
    prepare: async (buyer) => {
      const customerId = await customerIdOf(buyer);
      await systemRun(ambaron.db, (tx) =>
        tx.insert(passes).values({
          customerId,
          provider: "stand-in",
          providerSessionId: `cs_test_walk_${buyer.n}`,
          offeredAt: new Date(),
        }),
      );
    },
  },
  stale: {
    what: "Free, signed in twenty minutes ago",
    shows: BEFORE.signInAgain,
    prepare: (buyer) => ageSessions(buyer),
  },
  unsent: {
    what: "Free, signed in twenty minutes ago, and the texting provider refuses every text to the number, as it does after STOP",
    shows: BEFORE.signInAgain,
    prepare: async (buyer) => {
      await ageSessions(buyer);
      messaging.optOutAtProvider(buyer.phone);
    },
  },
  limit: {
    what: "Free, signed in twenty minutes ago, with the hour's three sign-in links already asked for from the page",
    shows: BEFORE.signInAgain,
    prepare: async (buyer, cookie) => {
      await ageSessions(buyer);
      for (let asked = 0; asked < LINKS_PER_HOUR; asked += 1) {
        const status = await askDeleteLink(cookie);
        if (status !== 200) {
          throw new Error(`site-walk: the delete page's link was not texted (${status})`);
        }
      }
    },
  },
  nolink: {
    what: "Free, signed in twenty minutes ago, and texting the sign-in link fails once",
    shows: BEFORE.signInAgain,
    prepare: async (buyer) => {
      await ageSessions(buyer);
      failsOnce.link.add(await customerIdOf(buyer));
    },
  },
};

/** A new buyer in one state of the delete page, checked to be in it. */
async function deleteState(name: string): Promise<AccountState> {
  const state = DELETE_STATES[name];
  if (!state) {
    throw new Error("site-walk: no such state of the delete page");
  }
  const { buyer, cookie } = await signedInBuyer();
  await state.prepare(buyer, cookie);
  const page = await call("/account/delete", { cookie: cookieHeader(cookie) });
  if (page.status !== 200 || !(await page.text()).includes(state.shows)) {
    throw new Error(`site-walk: the delete page is not in the state "${name}" (${page.status})`);
  }
  return { what: state.what, cookie, phone: buyer.phone, email: buyer.email };
}

// --- Signing in by email, on the second app ---

/**
 * A browser's cookies for the second app, kept from each answer's Set-Cookie lines as a browser
 * keeps them: a cleared one (Max-Age=0, or empty) is dropped.
 */
class MailBrowser {
  private readonly jar = new Map<string, string>();

  async go(path: string, init: { form?: Record<string, string> } = {}): Promise<Response> {
    const cookie = [...this.jar.values()]
      .map((line) => (line.split(";")[0] ?? "").trim())
      .join("; ");
    const response = await callAt(mailBase, path, { ...init, ...(cookie ? { cookie } : {}) });
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";")[0] ?? "";
      const name = pair.slice(0, pair.indexOf("="));
      if (/;\s*Max-Age=0(;|$)/i.test(line) || pair.slice(pair.indexOf("=") + 1) === "") {
        this.jar.delete(name);
      } else {
        this.jar.set(name, line);
      }
    }
    return response;
  }

  async page(path: string): Promise<string> {
    const answered = await this.go(path);
    const html = await answered.text();
    if (answered.status !== 200) {
      throw new Error(`site-walk: ${path} on the second app did not open (${answered.status})`);
    }
    return html;
  }

  cookies(): Cookie[] {
    return [...this.jar.values()].map(cookieFromLine);
  }
}

let mailMade = 0;

/**
 * A made-up address and number no earlier state of the second app has used. The numbers are the
 * first app's range again: the two apps have a database and a texting stand-in each.
 */
function mailPerson(what: string): { email: string; phone: string; typed: string } {
  mailMade += 1;
  const { e164, typed } = phoneOf(mailMade);
  return { email: `walk.${what}.${mailMade}@example.com`, phone: e164, typed };
}

/** The code the stand-in mail was last given for this typed address, mailed to it in lower case. */
function mailedCode(email: string): string {
  const code = mailBox.lastCode(String(cleanSignUpEmail(email)).toLowerCase());
  if (!code) {
    throw new Error("site-walk: no code was mailed");
  }
  return code;
}

/** A browser that typed this address into the sign-in page's field: "Check your email". */
async function askedForCode(email: string): Promise<MailBrowser> {
  const browser = new MailBrowser();
  const asked = await browser.go("/signin", { form: { email } });
  await asked.text();
  if (asked.status !== 303 || asked.headers.get("location") !== EMAIL_CODE_PATH) {
    throw new Error(`site-walk: the sign-in page's field asked for no code (${asked.status})`);
  }
  return browser;
}

/** Texts the second app from a made-up number, through its development route. */
async function mailText(phone: string, body: string): Promise<void> {
  const texted = await fetch(`${mailBase}/dev/text`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ from: phone, body, channel: "imessage" }),
  });
  const result = (await texted.json()) as { status?: string };
  if (result.status !== "accepted") {
    throw new Error(`site-walk: the second app did not take a text (${String(result.status)})`);
  }
}

/** A browser signed in by a mailed code to a new account with no phone: "One step left". */
async function codeSignedIn(email: string): Promise<MailBrowser> {
  const browser = await askedForCode(email);
  const typed = await browser.go(EMAIL_CODE_PATH, { form: { code: mailedCode(email) } });
  await typed.text();
  if (typed.status !== 303 || typed.headers.get("location") !== "/account") {
    throw new Error(`site-walk: the mailed code signed nobody in (${typed.status})`);
  }
  return browser;
}

/**
 * A buyer whose account a mailed code opened, with a phone tied the one way there is: the step's
 * code texted from the phone, then the phone's YES to the question that names the address.
 */
async function codeBuyer(): Promise<MailBrowser> {
  const { email, phone } = mailPerson("code");
  const browser = await codeSignedIn(email);
  const step = await browser.page("/account/phone");
  const code = /My sign-up code is ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(step)?.[1];
  if (!code) {
    throw new Error('site-walk: "One step left" carries no code');
  }
  const question = googleQuestionText(String(cleanSignUpEmail(email)));
  await mailText(phone, signUpText(code));
  await waitForText(phone, question);
  // A YES is taken only after the question is recorded as sent, which follows its delivery.
  await new Promise((done) => setTimeout(done, 500));
  await mailText(phone, "YES");
  await waitForText(phone, GOOGLE_CONNECTED_TEXT);
  return browser;
}

/** Waits until the second app's texting stand-in was asked to send this number these words. */
async function waitForText(phone: string, words: string): Promise<void> {
  const until = Date.now() + 60_000;
  while (!mailMessaging.bodies(phone).includes(words)) {
    if (Date.now() > until) {
      throw new Error("site-walk: the second app did not send the text the walk waited for");
    }
    await new Promise((done) => setTimeout(done, 100));
  }
}

/**
 * A buyer made the ordinary way on the second app, signed in by a link texted from
 * `/signin/phone`: their address is on their card and nothing has proved it, so the Account view
 * offers Verify. The sign-up is the service's own call (`Account.signUp`), the one step not made
 * over HTTP: with signing in by email on, the sign-up page's field mails a code instead, and a
 * buyer like this one is a buyer who signed up before it was turned on.
 */
async function typedBuyer(): Promise<MailBrowser> {
  const { email, phone, typed } = mailPerson("typed");
  const signedUp = await mailAmbaron.account.signUp(email, undefined);
  if (!signedUp.ok) {
    throw new Error("site-walk: the second app refused a sign-up");
  }
  const before = mailMessaging.bodies(phone).length;
  await mailText(phone, signUpText(signedUp.code));
  await textsTo(phone, before, 20_000, mailMessaging);
  const browser = new MailBrowser();
  const sent = mailMessaging.bodies(phone).length;
  const asked = await browser.go("/signin/phone", { form: { phone: typed } });
  await asked.text();
  await mailAmbaron.account.settled();
  const bodies = await textsTo(phone, sent, 20_000, mailMessaging);
  const token = bodies
    .slice(sent)
    .flatMap((body) => [...body.matchAll(new RegExp(`${SIGNIN_LINK_PATH}/([A-Za-z0-9_-]+)`, "g"))])
    .map((match) => String(match[1]))
    .at(-1);
  if (!token) {
    throw new Error("site-walk: /signin/phone texted no link");
  }
  const pressed = await browser.go(`${SIGNIN_LINK_PATH}/${token}`, { form: {} });
  await pressed.text();
  if (pressed.status !== 303) {
    throw new Error(`site-walk: the texted link's button signed nobody in (${pressed.status})`);
  }
  return browser;
}

const DETAILS = viewPath("details");

const MAIL_STATES: Record<
  string,
  {
    what: string;
    make: () => Promise<{ browser: MailBrowser; path: string; press?: MailState["press"] }>;
  }
> = {
  "check-signin": {
    what: '"Check your email" after an address was typed into the sign-in page',
    make: async () => ({
      browser: await askedForCode(mailPerson("signin").email),
      path: EMAIL_CODE_PATH,
    }),
  },
  "wrong-code": {
    what: '"Check your email" with a wrong code typed: press Continue after typing it',
    make: async () => {
      const { email } = mailPerson("wrong");
      const browser = await askedForCode(email);
      const right = mailedCode(email);
      return {
        browser,
        path: EMAIL_CODE_PATH,
        press: { field: "code", value: right === "000000" ? "111111" : "000000" },
      };
    },
  },
  step: {
    what: '"One step left" for an account a mailed code opened, with no phone yet',
    make: async () => ({
      browser: await codeSignedIn(mailPerson("step").email),
      path: "/account/phone",
    }),
  },
  "account-verify": {
    what: "The Account view of a buyer whose address nothing has proved, with Verify",
    make: async () => ({ browser: await typedBuyer(), path: DETAILS }),
  },
  "check-verify": {
    what: '"Check your email" after Verify was pressed on the Account view',
    make: async () => {
      const browser = await typedBuyer();
      const details = await browser.page(DETAILS);
      const token = /name="form" value="([^"]+)"/.exec(details)?.[1];
      if (!token || !details.includes(`action="${EMAIL_VERIFY_PATH}"`)) {
        throw new Error("site-walk: the Account view offers no Verify");
      }
      const asked = await browser.go(EMAIL_VERIFY_PATH, { form: { form: token } });
      await asked.text();
      if (asked.status !== 303 || asked.headers.get("location") !== EMAIL_CODE_PATH) {
        throw new Error(`site-walk: Verify asked for no code (${asked.status})`);
      }
      return { browser, path: EMAIL_CODE_PATH };
    },
  },
  "account-proved": {
    what: "The Account view of a buyer who signed in by a mailed code, the address proved by it",
    make: async () => ({ browser: await codeBuyer(), path: DETAILS }),
  },
};

/** A new state of signing in by email, checked to open. */
async function mailState(name: string): Promise<MailState> {
  const state = MAIL_STATES[name];
  if (!state) {
    throw new Error("site-walk: no such state of signing in by email");
  }
  const made = await state.make();
  // Opened once as the browser will open it: a page that does not open fails the walk here. The
  // code page reads its request and changes nothing, and the Account view writes nothing.
  if (made.path !== "/account/phone") {
    await made.browser.page(made.path);
  }
  return {
    what: state.what,
    path: made.path,
    cookies: made.browser.cookies(),
    ...(made.press ? { press: made.press } : {}),
  };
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
        delete: {
          ask: DELETE_ASK_PATH,
          states: Object.fromEntries(
            Object.entries(DELETE_STATES).map(([name, state]) => [name, state.what]),
          ),
        },
        mail: {
          base: mailBase,
          pages: { signin: "/signin", phone: "/signin/phone", signup: "/signup" },
          ask: MAIL_ASK_PATH,
          states: Object.fromEntries(
            Object.entries(MAIL_STATES).map(([name, state]) => [name, state.what]),
          ),
        },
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
  mailServer.close();
  for (const app of [ambaron, mailAmbaron]) {
    await app.stop(1000).catch(() => undefined);
    await app.close().catch(() => undefined);
  }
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
  // A new Google account lands on its own Plan view: every account has a customer from the start.
  const step = await googleWalk("/auth/google/start?for=signup");
  if (step?.status !== 200 || step.path !== "/account") {
    throw new Error('site-walk: "Continue with Google" did not end on the account page');
  }
  account = await accountStates({
    what: "Free, new, with no search",
    cookie: signedInCookie,
    phone: firstBuyer.phone,
    email: firstBuyer.email,
  });
  // Each state of the delete page, made once before the walk is called ready.
  for (const name of Object.keys(DELETE_STATES)) {
    await inTurn(() => deleteState(name));
  }
  // And each state of signing in by email, on the second app.
  for (const name of Object.keys(MAIL_STATES)) {
    await inTurn(() => mailState(name));
  }
  for (const path of ["/signin", "/signin/phone", "/signup"]) {
    await new MailBrowser().page(path);
  }
  const walk = await inTurn(walkNow);
  console.log(
    `site-walk: ready at ${walk.base}, and with signing in by email at ${walk.mail.base} (Google, texting and mail stood in for; walk written to ${outFile})`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : "site-walk: the walk failed");
  await stop(1);
}
